'use strict';
// 「定时」Tab 的主进程接线（2026-12-02）：定时任务服务 + Hub 自带定时的汇总 + IPC。
// 执行复用前台助理的 execute()（与 hub 命令同一条路径）：发给已有会话会自动恢复休眠会话，忙时按 target-busy 退回由服务稍后重试。
const S = require('../core/timer-tasks/schedule');

function hmToday(now, hm) {
  const m = S.parseHm(hm);
  return m == null ? null : S.dayStart(S.bjDay(now)) + m * 60000;
}

// Hub 自带的定时：读各模块此刻的真实设置，给出今天的触发时刻。读不到的模块跳过，不影响页面。
function collectBuiltins({ assistantService, getConfig, personalModules = require('../core/distribution').personalModules, featureEnabled = require('../core/distribution').featureEnabled }) {
  return now => {
    const out = [];
    const add = (id, name, rule, on, times, extra = {}) => out.push({ id, name, rule, on, today: on ? times.filter(Boolean) : [], ...extra });
    if (featureEnabled('accounts')) {
      add('token-usage', 'Token 开销统计', '每天 12:30、23:30', true, [hmToday(now, '12:30'), hmToday(now, '23:30')]);
    }
    try {
      const cfg = require('../core/dream-consolidation').normalizeConsolidationConfig(getConfig()?.consolidation);
      add('dream', '记忆整理', `每天 ${cfg.schedule}（错过开机补跑）`, cfg.enabled, [hmToday(now, cfg.schedule)]);
    } catch {}
    try {
      const rows = assistantService?.reminders?.upcoming?.() || [];
      const end = S.dayStart(S.bjDay(now) + 1);
      const todayRows = rows.filter(r => r.at < end);
      add('reminders', '到点提醒', rows.length ? `${rows.length} 条待提醒` : '暂无待提醒', rows.length > 0, todayRows.map(r => r.at),
        { detail: rows.slice(0, 5).map(r => `${S.whenText(r.at, now)} ${String(r.text || '').slice(0, 40)}`).join('；') });
    } catch {}
    return out;
  };
}

// 前台 execute 的报错换成用户看得懂的一句话（target-busy 原样保留，服务据它稍后重试）。
function humanError(error) {
  const m = String(error?.message || error);
  if (error?.code === 'target-busy') return error;
  if (/未打开或缺少原生身份/.test(m)) return Object.assign(new Error('要唤醒的会话已不在（被关闭或删除），这次没发出；请编辑换一个会话'), { cause: error });
  if (/恢复身份未确认/.test(m)) return Object.assign(new Error('会话恢复后身份对不上，为安全没发出；打开会话看一眼再点重试'), { cause: error });
  if (/助理不能向自身/.test(m)) return Object.assign(new Error('不能定时唤醒 Hub 助理自己，请换一个普通会话'), { cause: error });
  return error;
}

function setupTimerTasks({ ipcMain, assistantService, getHubDataDir, getConfig, getSession, getWindow, logger = console }) {
  const { TimerTaskService } = require('../core/timer-tasks/service');
  const plain = { plainTask: true, taskPurpose: null, frontOwned: false };
  const asResult = r => {
    if (r?.error) return { ok: false, state: 'failed', note: r.error, sessionId: r.sessionId };
    if (r?.state === 'queued' || r?.state === 'dispatching') return { ok: true, state: 'queued', note: '开工排队中，轮到会自动启动', sessionId: r.sessionId };
    if (r?.ok) return { ok: true, state: 'delivered', note: '已送达', sessionId: r.sessionId };
    return { ok: true, state: 'sent', note: '已发出，会话还没确认收到', sessionId: r?.sessionId };
  };
  const service = new TimerTaskService({
    dataDir: getHubDataDir(), logger,
    owns: () => !assistantService || assistantService.ownsTimers(),
    getSession: id => { const s = getSession(id); if (s) return { title: s.title || s.name || null }; const m = assistantService?.deps?.getSessionMetadata?.(id); return m ? { title: m.title || null, dormant: true } : null; },
    sendToSession: async (sessionId, text, requestId, task) => {
      try { return asResult(await assistantService.execute({ type: 'send', requestId, targetSessionId: sessionId, title: task.name, text }, plain)); }
      catch (error) { throw humanError(error); }
    },
    createSession: async (action, text, requestId, task) => {
      const a = { type: 'create', requestId, kind: action.kind || 'claude', title: task.name, text, ...Object.fromEntries(['model', 'account', 'cwd'].filter(k => action[k]).map(k => [k, action[k]])) };
      const r = assistantService.dispatchQueue && !assistantService.store.has(requestId)
        ? await assistantService.dispatchQueue.submit({ id: requestId, action: a, options: plain })
        : await assistantService.execute(a, plain);
      return asResult(r);
    },
    builtins: collectBuiltins({ assistantService, getConfig }),
    publish: state => { const w = getWindow(); if (w && !w.isDestroyed()) w.webContents.send('timer-tasks:changed', state); },
  });
  const wrap = fn => async (_e, ...args) => { try { return { ok: true, ...(await fn(...args)) }; } catch (error) { return { ok: false, error: error.message }; } };
  ipcMain.handle('timer-tasks:state', wrap(() => ({ state: service.state() })));
  ipcMain.handle('timer-tasks:save', wrap(input => ({ task: service.saveTask(input) })));
  ipcMain.handle('timer-tasks:remove', wrap(id => ({ removed: service.remove(id) })));
  ipcMain.handle('timer-tasks:enable', wrap((id, on) => ({ task: service.setEnabled(id, on) })));
  // 立即运行不等结果：按钮马上变「运行中」（服务推送），跑完再推一次结果。
  ipcMain.handle('timer-tasks:run-now', wrap(id => {
    if (service.running.has(id)) throw Error('这个任务正在运行');
    void service.runNow(id).catch(error => logger.warn?.('[timer-tasks] run-now', error.message));
    return { started: true };
  }));
  service.start();
  return service;
}

module.exports = { setupTimerTasks, collectBuiltins, humanError };
