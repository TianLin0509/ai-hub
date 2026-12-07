'use strict';
// Antigravity 出错自愈的状态行（2026-12-02 第二轮 A）：主进程写在会话元数据 agyRecovery 里
// （{status, message, actions, quietRetry}，见 main/agy-account-recovery.js），这里只决定状态行显示哪句话、亮哪两个按钮。
// 绝不没有响应：进行中（换号、重试）的提示带「已用 N 秒」，换号中给「取消」；点下去按钮立刻变「…中」并走秒。
const LABELS = { retry: '重试', 'switch-retry': '换号重试', cancel: '取消' };
const BUSY_LABELS = { retry: '重试中', 'switch-retry': '换号中', cancel: '取消中' };
const KINDS = { retry: 'agy-retry', 'switch-retry': 'agy-switch-retry', cancel: 'agy-cancel' };
const IPC = { 'agy-retry': 'agy-recovery:retry', 'agy-switch-retry': 'agy-recovery:switch-retry', 'agy-cancel': 'agy-recovery:cancel' };
const KIND_TO_ACTION = Object.fromEntries(Object.entries(KINDS).map(([a, k]) => [k, a]));
const IN_PROGRESS = new Set(['switching', 'retrying']);

function isAgy(session) { return /^gemini(?:-resume)?$/.test(String(session?.kind || '')); }
const seconds = (since, now) => Math.max(0, Math.round(((Number(now) || Date.now()) - (Number(since) || 0)) / 1000));

// 状态行补充说明：一句人话（进行中、已换号、失败原因、各号恢复时间），进行中的带已用秒数。
function detailText(session, now = Date.now()) {
  const rec = isAgy(session) ? session.agyRecovery : null;
  if (!rec?.message) return '';
  return IN_PROGRESS.has(rec.status) && rec.at ? `${rec.message} · 已用 ${seconds(rec.at, now)} 秒` : String(rec.message);
}

// 进行中的点击（会话 id → {kind, at}）：每秒重画状态行时按它显示「…中 N 秒」并保持禁用，直到主进程回话。
const busy = new Map();

// 按钮：第一个是主按钮、第二个是次按钮。结果待核对（quietRetry）时不给主按钮，只给不显眼的「仍要重试」，免得一点就重复执行。
function actionsFor(session, now = Date.now()) {
  const rec = isAgy(session) ? session.agyRecovery : null;
  const actions = Array.isArray(rec?.actions) ? rec.actions.filter(a => LABELS[a]) : [];
  const running = busy.get(session?.id);
  const model = (a, quiet = false) => a ? {
    kind: KINDS[a],
    label: running?.kind === KINDS[a] ? `${BUSY_LABELS[a]} ${seconds(running.at, now)} 秒` : (quiet && a === 'retry' ? '仍要重试' : LABELS[a]),
    disabled: !!running, quiet,
    title: a === 'retry' ? (quiet ? '上一条可能仍在运行；确认它没在跑再点，否则会重复执行' : '用当前账号接着刚才那条继续')
      : a === 'cancel' ? '不再自动续跑（正在进行的重开会先收尾）' : '换到下一个有额度的 Antigravity 账号，接着刚才那条继续',
  } : null;
  if (rec?.quietRetry) return { primary: null, secondary: model(actions[0], true) };
  return { primary: model(actions[0]), secondary: model(actions[1]) };
}

// 点击：按钮立刻变「…中」并禁用，主进程回来后（成功或失败）恢复；失败弹一句原因。
function run(button, sessionId, { ipcRenderer, showToast, repaint } = {}) {
  const kind = button?.dataset?.actionKind || '';
  const channel = IPC[kind];
  if (!channel || busy.has(sessionId)) return !!channel;
  busy.set(sessionId, { kind, at: Date.now() });
  button.disabled = true;
  button.textContent = `${BUSY_LABELS[KIND_TO_ACTION[kind]]} 0 秒`;
  Promise.resolve(ipcRenderer.invoke(channel, { sessionId }))
    .then(result => { if (result && result.ok === false && !result.exhausted && !result.cancelled) showToast?.('没有成功：' + (result.message || '未确认'), 'error'); })
    .catch(error => showToast?.('没有成功：' + error.message, 'error'))
    .finally(() => { busy.delete(sessionId); try { repaint?.(); } catch {} });
  return true;
}

module.exports = { detailText, actionsFor, run, KINDS, _busy: busy };
