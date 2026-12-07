'use strict';
const accountRisk = require('./account-risk-state');
const { autoSwitchItem } = require('./composer-account-auto');
const accountQuota = require('./composer-account-quota');
const { paintAccountMenu } = require('./composer-account-menu');

function eligible(session) {
  return !!session && /^claude(?:-resume)?$/.test(session.kind || '')
    && (session.channelPrimary === 'structured' || (session.agentRuntime === 'pty' && !session.runtimeBackend))
    && !!session.claudeProfile;
}

// Account ownership only comes from session-updated. Selecting a row never
// changes the chip optimistically, nor does this component touch the draft.
function mountClaudeAccountChip({ document: doc, tuningControls, sessionId, getSession, ipcRenderer }) {
  const chip = doc.createElement('button');
  chip.type = 'button';
  chip.className = 'composer-chip composer-claude-account';
  chip.dataset.sessionId = sessionId;
  chip.setAttribute('aria-haspopup', 'menu');
  chip.setAttribute('aria-expanded', 'false');
  tuningControls.append(chip);
  let menu = null, options = null, pendingProfile = null, inFlight = false;
  let disposed = false, request = 0, revision = 0, signature = '', feedback = null;

  function close() {
    request++;
    menu?.remove();
    menu = null;
    chip.setAttribute('aria-expanded', 'false');
  }

  function position() {
    if (!menu) return;
    const rect = chip.getBoundingClientRect();
    const width = doc.defaultView?.innerWidth || 1024;
    const height = doc.defaultView?.innerHeight || 768;
    menu.style.left = Math.max(8, Math.min(rect.left, width - menu.getBoundingClientRect().width - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(rect.top - menu.getBoundingClientRect().height - 6, height - menu.getBoundingClientRect().height - 8)) + 'px';
  }

  function paintMenu() {
    if (!menu) return;
    const session = getSession();
    const status = session?.claudeSwitchStatus;
    const pending = status?.status === 'manual-queued' ? status.targetProfile : pendingProfile;
    // 平时不写说明（标题行已写「工作中会等本轮结束再换」）；排队、失败、不能换号、当前号风控时才显示。
    const noteText = feedback?.message || (!options?.canSwitch && options?.reason) || status?.message || options?.reason || options?.note
      || accountRisk.currentNote('claude', session?.claudeProfile);
    paintAccountMenu({ document: doc, menu, kind: 'claude', state: {
      accounts: options?.accounts || null, currentId: session?.claudeProfile, pendingId: pending,
      canSwitch: !!options?.canSwitch, disabledAll: inFlight || status?.status === 'manual-switching',
      note: { text: noteText, state: feedback?.state || (status?.status === 'manual-failed' ? 'error' : noteText ? 'pending' : 'hint') },
      autoItem: options?.canSwitch && options.accounts?.length > 1
        ? autoSwitchItem({ document: doc, enabled: options.autoSwitch === true, disabled: inFlight, onToggle: () => void toggleAuto() }) : null,
      onSelect: id => void select(id),
      titles: (account, { current }) => [current && pending ? '当前账号，点击取消待切换' : '',
        !options.canSwitch ? options.reason || '此会话暂不能切换账号' : account.reason || '',
        accountRisk.optionNote('claude', account.id) || ''].filter(Boolean).join('\n'),
    } });
    position();
  }

  function update() {
    if (disposed) return;
    const session = getSession();
    const next = JSON.stringify([session?.claudeProfile, session?.claudeProfileLabel,
      session?.claudeAuthGeneration, session?.claudeSwitchStatus]);
    if (signature !== next) {
      signature = next; revision++; feedback = null;
      pendingProfile = session?.claudeSwitchStatus?.status === 'manual-queued'
        ? session.claudeSwitchStatus.targetProfile : null;
    }
    // 分享版单账号会话不进多账号托管，没有可换的号，不显示「账号 1」。
    chip.hidden = !eligible(session) || (require('../core/distribution').sharedBuild && !session.claudeRuntimeHome);
    if (chip.hidden) { close(); return; }
    const label = session.claudeProfileLabel || session.claudeProfile;
    const risky = !!accountRisk.riskShown('claude', session.claudeProfile);
    const html = accountQuota.chipHtml('claude', session.claudeProfile, label, { risk: risky, auto: session.claudeAutoSwitch === true });
    if (chip.dataset.html !== html) { chip.innerHTML = html; chip.dataset.html = html; }
    chip.dataset.accountRisk = accountRisk.riskShown('claude', session.claudeProfile) ? '1' : '';
    chip.setAttribute('aria-label', `Claude 账号：${label}`);
    chip.dataset.profileId = session.claudeProfile;
    chip.dataset.status = session.claudeSwitchStatus?.status || '';
    chip.title = accountQuota.chipTitle('claude', session.claudeProfile, label,
      accountRisk.describe('claude', session.claudeProfile) || accountRisk.shareNote('claude', session.claudeProfile) || feedback?.message || session.claudeSwitchStatus?.message || '');
    paintMenu();
  }

  async function open() {
    if (disposed || !eligible(getSession())) return;
    if (menu) { close(); return; }
    const session = getSession(), ticket = ++request;
    menu = doc.createElement('div');
    menu.className = 'model-picker-menu claude-account-menu cam-menu';
    menu.dataset.sessionId = sessionId;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '选择 Claude 账号');
    doc.body.append(menu);
    chip.setAttribute('aria-expanded', 'true');
    options = null; feedback = null;
    paintMenu();
    try {
      const result = await ipcRenderer.invoke('session:claude-account-options', { sessionId });
      if (disposed || ticket !== request || getSession() !== session) return;
      if (!result?.ok) throw new Error(result?.reason || result?.message || '无法读取账号列表');
      options = result;
      pendingProfile = result.pendingProfile || null;
      paintMenu();
    } catch (error) {
      if (disposed || ticket !== request || getSession() !== session) return;
      feedback = { state: 'error', message: error.message || String(error) };
      paintMenu();
    }
  }

  async function toggleAuto() {
    if (disposed || inFlight || !options) return;
    const enabled = options.autoSwitch !== true, shown = options;
    inFlight = true;
    feedback = null;
    paintMenu();
    try {
      const result = await ipcRenderer.invoke('session:set-claude-auto-switch', { sessionId, enabled });
      if (!result?.ok) throw new Error(result?.message || '自动换号设置失败');
      shown.autoSwitch = result.enabled === true;
      feedback = { state: 'success', message: result.enabled ? '已开启：这个会话额度用完时会自动换号' : '已关闭自动换号' };
    } catch (error) {
      feedback = { state: 'error', message: error.message || String(error) };
    } finally {
      inFlight = false;
      if (!disposed) paintMenu();
    }
  }

  async function select(profileId) {
    const account = options?.accounts?.find(row => row.id === profileId);
    const session = getSession();
    if (disposed || inFlight || !account || !options.canSwitch || !eligible(session)
      || session.claudeSwitchStatus?.status === 'manual-switching'
      || (profileId !== session.claudeProfile && account.available !== true)) return;
    const startedRevision = revision;
    inFlight = true;
    feedback = { state: 'pending', message: options.upgradeFirst ? '先把前台按原对话重开一次，再切换账号…' : '正在申请切换账号…' };
    paintMenu();
    try {
      const result = await ipcRenderer.invoke('session:set-claude-account', { sessionId, profileId });
      if (disposed || getSession() !== session || startedRevision !== revision) return;
      if (!result?.ok) throw new Error(result?.message || result?.reason || '切换账号失败');
      pendingProfile = result.status === 'queued' ? profileId : null;
      feedback = { state: result.status === 'queued' ? 'pending' : 'success',
        message: result.message || ({ queued: '已排队，本轮结束后切换账号', switched: '账号已切换',
          unchanged: '当前已使用此账号', cancelled: '已取消待切换账号' }[result.status] || '请求已处理') };
    } catch (error) {
      if (disposed || getSession() !== session || startedRevision !== revision) return;
      feedback = { state: 'error', message: error.message || String(error) };
    } finally {
      inFlight = false;
      if (!disposed && getSession() === session) update();
    }
  }

  const outside = event => { if (menu && !menu.contains(event.target) && !chip.contains(event.target)) close(); };
  const keydown = event => { if (menu && event.key === 'Escape') { close(); chip.focus(); } };
  chip.addEventListener('click', event => { event.stopPropagation(); void open(); });
  doc.addEventListener('pointerdown', outside, true);
  doc.addEventListener('keydown', keydown);
  const unsubscribe = accountQuota.subscribe(() => update());
  update();
  return { chip, update, open, select, dispose() {
    disposed = true; close(); unsubscribe();
    doc.removeEventListener('pointerdown', outside, true);
    doc.removeEventListener('keydown', keydown);
  } };
}

// 换号要关掉旧进程、用新账号重开（几秒到十几秒）。以前 Claude 走普通休眠：输入框消失、页面跳回主页，
// 重开后还要再点一次会话。现在和 Codex 一样：卡片、输入框、草稿、焦点都留着，这段时间发的消息
// 等新进程就绪后再发出；重开没回来（失败或超时）再按普通休眠处理，用户照常可以唤醒。
const RESTART_FALLBACK_MS = 90_000;
// 等重开回来的发送：按会话对象登记，重开回来（或超时交回）时立即放行。不靠轮询定时器——
// 窗口在后台时 Chromium 会把定时器压到一分钟一次，真机测到过消息因此晚发 40 秒。
const restartWaiters = new WeakMap();
// 结局明确告诉等待者（Codex 审查 P1）：ok 照常发出；failed / timeout 不发，原文放回输入框；gone 会话没了，丢弃。
function releaseRestartWaiters(local, outcome = 'ok') {
  const waiters = local && restartWaiters.get(local);
  if (!waiters) return;
  restartWaiters.delete(local);
  for (const done of [...waiters]) { try { done(outcome); } catch {} }
}

function preserveClaudeAccountRestart(local, patch, { now = Date.now() } = {}) {
  // 只管结构化会话（审查 P1-3）：终端（PTY）会话换号要重建终端、重放画面并按新尺寸通知，仍走原来的休眠→唤醒。
  if (!local || !/^claude(?:-resume)?$/.test(local.kind || '') || local.runtimeBackend !== 'claude-stream-json'
    || patch?.suspendReason !== 'account-switch') return false;
  for (const key of ['claudeProfile', 'claudeProfileLabel', 'claudeUsageScope', 'claudeAuthGeneration', 'claudeSwitchStatus']) {
    if (patch && Object.hasOwn(patch, key)) local[key] = patch[key];
  }
  local._claudeAccountRestart = true;
  local._claudeAccountRestartAt = now;
  local.suspendReason = 'account-switch';
  local._agentWorking = false;
  local.gcWorking = false;
  return true;
}

function resumeClaudeAccountRestart(local, patch) {
  if (!local?._claudeAccountRestart) return false;
  // 账号字段以主进程为准（换号前主进程已写好新账号）；侧栏与阅读状态这类界面字段保留本地。
  const ux = Object.fromEntries(['pinned', 'bottomed', 'unreadCount', 'lastOutputPreview', 'title']
    .map(key => [key, local[key]]));
  Object.assign(local, patch, ux, { status: 'idle', suspendedAt: null, suspendReason: null,
    _claudeAccountRestart: false, _claudeAccountRestartAt: 0, _resumePending: false });
  // 进程重开回来≠换号成功：主进程还要等新进程连上才报「已切换」（或报失败）。按本次换号的最终状态结算（Codex 复核 P1）。
  settleClaudeSwitchWaiters(local);
  return true;
}

// 重开没回来：交回普通休眠处理（返回 true 表示调用方应按休眠收尾）。
function expireClaudeAccountRestart(local, { now = Date.now(), fallbackMs = RESTART_FALLBACK_MS } = {}) {
  if (!local?._claudeAccountRestart) return false;
  if (now - (local._claudeAccountRestartAt || 0) < fallbackMs) return false;
  local._claudeAccountRestart = false;
  local._claudeAccountRestartAt = 0;
  releaseRestartWaiters(local, 'failed');
  return true;
}

// 发消息前：换号重开中就等它回来（最多 fallbackMs），回来后照常发出。
// 换号进行中（主进程已发布 manual-switching，或正在重开）：这时发出的消息会撞上「旧进程正在关」的窗口，
// 主进程会因此取消换号或把会话留在休眠。界面先把消息留住，等换号结束（成功、失败或重开回来）再发。
// 换号进行中的状态：手动换号 manual-switching；撞额度自动换号 checking → switching（Codex 复核 P1：两类同样按最终状态结算）。
const SWITCH_PENDING_STATUSES = new Set(['manual-switching', 'checking', 'switching']);
// 不发出的最终状态：失败、需要核对、没有可用账号（等额度恢复）。
const SWITCH_FAILED_STATUSES = new Set(['attention', 'manual-failed', 'waiting']);
function claudeSwitchPending(local) {
  if (!local) return false;
  if (local._claudeAccountRestart === true) return true;
  // 只留结构化会话的消息（Claude 补审 P2 B-3）：终端（PTY）会话换号走休眠→唤醒，留下的消息会被误报「换号没有成功」，照旧直接发。
  return local.runtimeBackend === 'claude-stream-json' && SWITCH_PENDING_STATUSES.has(local.claudeSwitchStatus?.status);
}

// 换号状态变了（主进程发来的 claudeSwitchStatus 不再是 manual-switching，且没在重开）：放行等待中的发送。
function settleClaudeSwitchWaiters(local) {
  if (!local) return;
  if (claudeSwitchPending(local)) {
    // 还在进行中但主进程报了新进展（大历史连接慢时每分钟一次）：等待中的消息续等，不被 90 秒兜底退回（Claude 补审 P1 B-1）。
    const waiters = restartWaiters.get(local);
    if (waiters) for (const done of [...waiters]) { try { done.rearm?.(local.claudeSwitchStatus?.at); } catch {} }
    return;
  }
  const status = local.claudeSwitchStatus?.status;
  releaseRestartWaiters(local, SWITCH_FAILED_STATUSES.has(status) ? 'failed' : 'ok');
}

// 重开标记一并清掉（Antigravity 审查 P1）：否则落回休眠后点侧栏唤醒，会被当成换号重开原地接上、停在主页，
// 90 秒兜底定时器也会再把它打成「换号超时」休眠。
function dropClaudeAccountRestart(local) {
  if (!local) return;
  local._claudeAccountRestart = false;
  local._claudeAccountRestartAt = 0;
}
// 会话在换号中被关闭或删除：等待中的消息不再发出。
function cancelClaudeSwitchWaiters(local) { dropClaudeAccountRestart(local); releaseRestartWaiters(local, 'gone'); }
// 换号中会话被休眠（用户关闭、重开失败等，非换号重开）：消息不发，原文回草稿。
function failClaudeSwitchWaiters(local) { dropClaudeAccountRestart(local); releaseRestartWaiters(local, 'failed'); }

// 等待结局 → 是否照常发出；不发时给出原因（放回输入框时用）。
function claudeSwitchSendBlocked(outcome) {
  if (outcome === 'failed') return '换号没有成功，这条消息没发出，原文已放回输入框';
  if (outcome === 'timeout') return '换号 90 秒没有新进展，这条消息没发出，原文已放回输入框';
  if (outcome === 'gone') return '会话已关闭，这条消息没发出';
  return '';
}

// 发消息前：换号进行中就等它结束（最多 fallbackMs），之后照常发出。
function waitClaudeAccountRestart(getSession, { fallbackMs = RESTART_FALLBACK_MS, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const local = getSession();
  if (!claudeSwitchPending(local)) return Promise.resolve(false);
  return new Promise(resolve => {
    let waiters = restartWaiters.get(local);
    if (!waiters) { waiters = new Set(); restartWaiters.set(local, waiters); }
    let timer = null;
    let seenAt = local.claudeSwitchStatus?.at;
    const done = (outcome = 'ok') => { if (timer) clearTimer(timer); waiters.delete(done); resolve(outcome); };
    // 兜底计时从「最后一次看到进展」算起：同一条状态重复推送不续等，只有新进展（at 变了）才续。
    done.rearm = (at) => {
      if (at === undefined || at === seenAt) return;
      seenAt = at;
      if (timer) clearTimer(timer);
      timer = setTimer(() => done('timeout'), fallbackMs);
    };
    waiters.add(done);
    timer = setTimer(() => done('timeout'), fallbackMs);
  });
}

module.exports = { eligible, mountClaudeAccountChip, preserveClaudeAccountRestart, resumeClaudeAccountRestart,
  expireClaudeAccountRestart, waitClaudeAccountRestart, claudeSwitchPending, settleClaudeSwitchWaiters, cancelClaudeSwitchWaiters,
  failClaudeSwitchWaiters, claudeSwitchSendBlocked, RESTART_FALLBACK_MS };
