'use strict';
//   bg    等后台任务：这一轮已答完，后台命令 / 子 Agent / Monitor 还在跑，跑完引擎自己续跑；
//   timer 定时待唤醒：现在什么都没跑，排了定时唤醒（ScheduleWakeup / 会话定时任务），到点自己继续；
//   quota 等额度恢复：账号额度用完，Hub 已排好到点自动继续。
// 这里只读会话上已有的事实，不改运行状态本身：运行真相（running / completed …）的所有消费方

// 常驻型后台命令（监听、开发服务器、tail -f）不会自己结束，也不会把会话叫醒：只挂着它不算在等后台
// （2026-11-01：build watcher 让会话永远留在「活跃」）。与 renderer.js 的终端方式同一条规则
// （tests/unit-session-activity.test.js 校验两处一致）。
const RESIDENT_BACKGROUND_SHELL_RE = /\b(watch(?:er|ing)?|serv(?:e|er|ing)|daemon|listen(?:er|ing)?|nodemon|vite|webpack|live[- ]?reload)\b|--watch|tail\s+-f|http\.server|常驻|监听|守护|服务器|开发服务|热更新/i;
const DONE = new Set(['completed', 'complete', 'done', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'killed']);
const SHELL_TYPES = new Set(['shell', 'local_bash']);
// 计划唤醒时间过了这么久还没开新一轮，就不再显示「定时」（引擎可能已退出或唤醒被取消）。
const TIMER_GRACE_MS = 2 * 60 * 1000;
// 后台任务跑了这么久仍没有结束通知，按丢了通知处理：不再显示「等后台」（只影响显示，任务本身照旧由引擎管）。
const STALE_TASK_MS = 6 * 3600 * 1000;

function liveTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter(task => task && !DONE.has(String(task.status || '').toLowerCase()));
}
function isResidentShell(task) {
  return SHELL_TYPES.has(String(task && task.type || '').toLowerCase())
    && RESIDENT_BACKGROUND_SHELL_RE.test(String(task.description || ''));
}
// 会把会话叫醒的后台工作：除单独一条常驻命令外都算（多条时常驻命令也一起算，和终端方式一致）。
function wakingTasks(tasks, now = Date.now()) {
  const live = liveTasks(tasks).filter(task => !(Number(task.startedAt) > 0 && now - Number(task.startedAt) > STALE_TASK_MS));
  if (live.length > 1) return live;
  return live.filter(task => !isResidentShell(task));
}

const TYPE_LABEL = { local_bash: '后台命令', shell: '后台命令', local_agent: '子 Agent', local_workflow: '工作流',
  monitor: '监听', kimi_background_agent: '后台 Agent' };
function taskLabel(task) {
  const desc = String(task && task.description || '').replace(/\s+/g, ' ').trim();
  return desc || TYPE_LABEL[String(task && task.type || '')] || '后台任务';
}
function summarize(tasks) {
  const labels = tasks.map(taskLabel);
  if (!labels.length) return '后台任务';
  return labels.length === 1 ? labels[0] : `${labels[0]} 等 ${labels.length} 项`;
}

// 后台工作：
// - 结构化（stream-json）：claude-native-session 在前台空闲时写 nativeRuntime.background；
// - 终端（PTY）：Stop hook 带来的后台任务让运行真相记为 running、来源 claude-background-tasks。
function backgroundOf(session, truth, now = Date.now()) {
  if (!session || session.status === 'dormant') return null;
  const native = session.nativeRuntime;
  if (['claude-stream-json', 'agy-acp'].includes(session.runtimeBackend) && native) {
    const bg = native.background;
    // 待核对（停止没确认、后台活动没结局）和正在停止时，不说「等后台」：要用户看到的是核对 / 停止。
    if (!bg || native.connection !== 'connected' || (native.requests || []).length || native.state === 'unknown'
        || native.cancellation?.status === 'pending' || native.cancellation?.unresolved) return null;
    const agy = session.runtimeBackend === 'agy-acp';
    if (agy && !(Number(bg.count) > 0)) return null;
    const items = agy ? bg.items : bg.tasks;
    const tasks = (Array.isArray(items) ? items : [])
      .filter(task => !(Number(task.startedAt) > 0 && now - Number(task.startedAt) > STALE_TASK_MS));
    const since = Number(bg.since) || 0;
    if (!tasks.length && (items?.length || (agy && since && now - since > STALE_TASK_MS))) return null;
    return { kind: 'bg', since, tasks, label: (agy && tasks.length === (items?.length || 0) && bg.label) || summarize(tasks) };
  }
  const state = truth && truth.state;
  if (state !== 'running') return null;
  if (truth.source === 'claude-background-tasks') {
    const tasks = wakingTasks(session._claudeBackgroundTasks, now);
    return { kind: 'bg', since: Number(session.lastCompletedAt) || Number(truth.observedAt) || 0, tasks,
      label: tasks.length ? summarize(tasks) : (truth.evidence || '后台任务') };
  }
  // Kimi 的「后台 Agent」仍在本轮内，按在干活算。
  // 只认这次运行里开始的等待：上一次运行留下的（进程退出、会话切换时没收到结束）不算。
  if (session._agyBackground && String(session.kind || '').startsWith('gemini')
      && Number(session._agyBackground.since) >= (Number(session.runStartedAt) || 0) - 1000) {
    return { kind: 'bg', since: Number(session._agyBackground.since) || 0, tasks: [], label: '后台任务' };
  }
  return null;
}

function timerOf(session, now = Date.now()) {
  if (!session || session.status === 'dormant') return null;
  const native = session.nativeRuntime;
  if (session.runtimeBackend === 'claude-stream-json' && native) {
    const w = native.scheduledWakeup;
    if (!w || native.connection !== 'connected') return null;
    const at = Number(w.at) || 0;
    if (!at || now > at + TIMER_GRACE_MS) return null;
    return { kind: 'timer', at, label: w.reason || '定时唤醒' };
  }
  const crons = Array.isArray(session._claudeSessionCrons) ? session._claudeSessionCrons.filter(Boolean) : [];
  if (crons.length) {
    return { kind: 'timer', at: 0, label: crons.length === 1 ? `定时任务 ${crons[0].schedule || ''}`.trim() : `${crons.length} 个定时任务` };
  }
  return null;
}

function quotaOf(session) {
  if (!session || session.status === 'dormant') return null;
  const wait = session.nativeRuntime && session.nativeRuntime.quotaWait;
  if (!wait || !['armed', 'resuming'].includes(wait.status)) return null;
  return { kind: 'quota', at: Number(wait.resetsAt) || 0, resuming: wait.status === 'resuming',
    label: wait.status === 'resuming' ? '额度已恢复，正在继续' : `等${wait.windowLabel || ''}额度恢复` };
}

// 侧栏归类缓存键用：有多少条后台任务已过 6 小时（过线那一刻归类要变，缓存不能沿用）。
function staleTaskCount(session, now = Date.now()) {
  const bg = session?.nativeRuntime?.background;
  const items = bg?.tasks || bg?.items;
  const tasks = [...(items?.length ? items : (bg?.count > 0 ? [{ startedAt: bg.since }] : [])),
    ...((session && Array.isArray(session._claudeBackgroundTasks)) ? session._claudeBackgroundTasks : [])];
  let n = 0;
  for (const task of tasks) if (task && Number(task.startedAt) > 0 && now - Number(task.startedAt) > STALE_TASK_MS) n += 1;
  return n;
}

module.exports = { RESIDENT_BACKGROUND_SHELL_RE, TIMER_GRACE_MS, STALE_TASK_MS, staleTaskCount, liveTasks, isResidentShell, wakingTasks, taskLabel,
  summarize, backgroundOf, timerOf, quotaOf };
