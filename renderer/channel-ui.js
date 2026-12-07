'use strict';

// 对话流里的决策卡（结果不明 / 可能没送到 / 需要在终端里做）；接管与回到卡片的 IPC。
// 只依赖传入的 document / ipcRenderer，方便单测用假对象驱动。

const { createChannelStateStore, deriveChannelStatus, deriveChannelDecisions, UNSURE_CARD_MS } = require('./channel-status.js');

const STACK_CLASS = 'channel-decisions';

function createChannelUi({ document: doc, ipcRenderer, getSession = () => null, getActiveSessionId = () => null,
  terminalSize = () => ({}), onWithdrawn = null, onRestoreDraft = null,
  getOverlay = () => null, onChange = () => {}, showToast = () => {}, store = createChannelStateStore() } = {}) {
  const takeoverBusy = new Set();
  // U06：交接期间发出的话被主进程排进待发箱（{ok:true, queued:true}），气泡标「排队中」，交接完成、待发箱清空后去掉。
  const queuedCards = new Map();
  let observer = null;
  let observedOverlay = null;
  let positioning = false;

  store.onChange(sessionId => {
    releaseQueued(sessionId);
    if (sessionId === getActiveSessionId()) paintDecisions(sessionId);
    onChange(sessionId);
  });

  if (ipcRenderer && typeof ipcRenderer.on === 'function') {
    ipcRenderer.on('channel-state', (_event, payload) => { store.apply(payload); });
  }

  function statusFor(session, { now = Date.now(), runtime = null } = {}) {
    if (!session) return deriveChannelStatus(null, null, { now, runtime });
    return deriveChannelStatus(session, store.get(session.id), { now, runtime });
  }

  async function invoke(channel, payload, failText) {
    try {
      const result = await ipcRenderer.invoke(channel, payload);
      // 热接失败由对话流里的两选卡说明（K5），不再弹错误提示。
      if (result && result.ok === false && result.hotAttachFailed) return result;
      // 交接鲁棒化：粗暴收口（quiet）的结果只更新状态小字，不弹错误提示。
      if (result && result.ok === false && (result.quiet || result.superseded)) return result;
      if (result && result.ok === false) {
        showToast(`${failText}：${result.error || result.message || '未确认'}`, 'error');
        return result;
      }
      return result || { ok: true };
    } catch (error) {
      showToast(`${failText}：${error && error.message || error}`, 'error');
      return { ok: false, error: String(error && error.message || error) };
    }
  }

  // to：'pty'（默认本轮结束后切）、'pty-now'（立即切，会打断）、'structured'（交回结构化）、
  // 'force'（强制用终端打开：不排队，交接卡住时用）。extra 里带渲染端终端尺寸 cols/rows（U09）。
  async function takeover(sessionId, to, extra = {}) {
    const key = `${sessionId}:${to}`;
    if (!sessionId || !to || takeoverBusy.has(key)) return { ok: false, error: 'busy' };
    takeoverBusy.add(key);
    onChange(sessionId);
    try {
      if (to === 'force') return await invoke('channel:force-pty', { sessionId, ...extra }, '强制用终端打开没有完成');
      if (to === 'cancel') return await invoke('channel:cancel-deferred', { sessionId }, '取消没有完成');
      if (to === 'send-now') return await invoke('channel:send-queued-now', { sessionId }, '立即发送没有完成');
      if (to === 'cold-after-turn' || to === 'cold-now') {
        return await invoke('channel:takeover', { sessionId, to: 'pty', cold: true, ...(to === 'cold-now' ? { immediate: true } : {}), ...extra },
          '用终端打开没有完成');
      }
      const payload = to === 'pty-now' ? { sessionId, to: 'pty', immediate: true, ...extra }
        : to === 'structured-now' ? { sessionId, to: 'structured', immediate: true }
        : to === 'structured' ? { sessionId, to } : { sessionId, to, ...extra };
      return await invoke('channel:takeover', payload, /^structured/.test(to) ? '收起真实终端没有完成' : '打开真实终端没有完成');
    } finally {
      takeoverBusy.delete(key);
      onChange(sessionId);
    }
  }

  const isTakeoverBusy = (sessionId, to) => takeoverBusy.has(`${sessionId}:${to}`);

  // 只对卡片画出时的那一次「结果不明」生效：带 unknownId + epoch，主进程 CAS 不符就拒绝（旧卡按钮失效）。
  async function resolveUnknown(sessionId, action, card = null) {
    const tool = store.get(sessionId)?.unknownTool;
    const unknownId = card ? card.unknownId : tool?.unknownId;
    const epoch = card ? card.epoch : tool?.epoch;
    if (!tool || tool.unknownId !== unknownId || (tool.epoch ?? null) !== (epoch ?? null)) {
      showToast('这张卡已过期：上一步的状态已经变了，请看最新的卡片', 'error');
      return { ok: false, error: 'stale-unknown' };
    }
    const result = await invoke('channel:resolve-unknown', { sessionId, unknownId, epoch, action }, '这一步没有处理成功');
    if (result && result.ok !== false) store.markUnknownResolved(sessionId, action);
    return result;
  }

  async function resolveOutbox(sessionId, id, action) {
    const result = await invoke('channel:resolve-outbox', { sessionId, id, action }, action === 'resend' ? '重发没有完成' : '没有处理成功');
    if (result && result.ok !== false) {
      store.markSendHandled(sessionId, id, action);
      // 「不发，放回输入框」：主进程交回原文，放进这个会话的输入框（2026-12-03）。
      if (action === 'drop' && result.text && typeof onRestoreDraft === 'function') {
        try { onRestoreDraft(sessionId, String(result.text), id); } catch {}
      }
    }
    return result;
  }

  // 「没确认送到」卡 10 分钟没人处理就收进状态行：到点重画一次卡片与状态行。
  let foldTimer = null;
  function scheduleFold(sessionId, now) {
    if (foldTimer) { clearTimeout(foldTimer); foldTimer = null; }
    const state = sessionId ? store.get(sessionId) : null;
    if (!state) return;
    const handled = state.sendsHandled || {};
    const expanded = state.sendsExpanded || {};
    const due = (state.uncertainSends || []).filter(item => item.at && !handled[item.id] && !expanded[item.id])
      .map(item => item.at + UNSURE_CARD_MS - now).filter(ms => ms > 0);
    if (!due.length) return;
    foldTimer = setTimeout(() => { foldTimer = null; paintDecisions(sessionId); onChange(sessionId); }, Math.min(...due) + 50);
    if (foldTimer && foldTimer.unref) foldTimer.unref();
  }

  function expandSends(sessionId) {
    const state = store.expandSends(sessionId);
    // 审查 P2-4：用户从状态行「点开处理」时，之前 × 掉的「没确认收到」卡重新显示。
    for (const key of [...closedCards]) if (key.startsWith(sessionId + '|uncertain-send:')) closedCards.delete(key);
    if (state && sessionId === getActiveSessionId()) paintDecisions(sessionId);
    return !!state;
  }

  // W-B：result 为 send-prompt 的返回。终端这一轮在跑时排的队（holdReason terminal-turn / attached-turn）
  // 气泡写「排队中 · 终端这一轮结束后发送」，带「撤回」「打断并立即发送」。
  function markQueued(sessionId, card, result = null) {
    if (!card || !sessionId) return false;
    const head = card.querySelector ? card.querySelector('.turn-head') : null;
    let chip = card.querySelector ? card.querySelector('.channel-queued-chip') : null;
    const turnQueued = !!result && ['terminal-turn', 'attached-turn'].includes(result.holdReason) && !!result.outboxId;
    // 负责人 #1808 P1-1：交接中排进来的（如正在打开真实终端时在卡片发的）也总有「撤回」「打断并立即发送」。
    const withActions = turnQueued || (!!result && result.holdReason === 'handing-off' && !!result.outboxId);
    // 打开即可输入（2026-12-02）：结构化进程还在启动时发的话，连上后自动按顺序发出；启动没成就留着，给「重试」。
    const connectQueued = !!result && result.holdReason === 'connecting' && !!result.outboxId;
    if (!chip) {
      chip = doc.createElement('span');
      chip.className = 'turn-branch-chip channel-queued-chip';
      chip.textContent = turnQueued ? String(result.message || '排队中 · 这一轮结束后发送')
        : connectQueued ? '排队中 · 连接后自动发送' : '排队中 · 稍后自动发出';
      chip.title = turnQueued ? '这一轮结束后自动发出，不会重复发；也可以撤回或打断这一轮立即发送'
        : connectQueued ? `${queuedAgentName(store.get(sessionId))} 正在启动；这句话已存进待发箱，连上后按顺序自动发出，不会丢、不会重复发`
        : '这句话先放进待发箱，准备好后按顺序发出，不会重复发';
      if (turnQueued && chip.dataset) { chip.dataset.turnQueued = 'true'; chip.dataset.baseText = chip.textContent; }
      if (connectQueued && chip.dataset) { chip.dataset.connectQueued = 'true'; chip.dataset.baseText = chip.textContent; }
      (head || card).appendChild(chip);
      if (withActions) {
        const act = (label, cls, fn) => {
          const b = doc.createElement('button');
          b.type = 'button';
          b.className = `channel-queued-action ${cls}`;
          b.textContent = label;
          b.addEventListener('click', async event => {
            event.stopPropagation?.();
            b.disabled = true;
            try { await fn(); } finally { if (b.isConnected !== false) b.disabled = false; }
          });
          (head || card).appendChild(b);
          return b;
        };
        act('撤回', 'channel-queued-withdraw', async () => {
          const r = await invoke('channel:cancel-queued', { sessionId, outboxId: result.outboxId }, '撤回没有完成');
          if (!r || r.ok === false) return;
          clearQueuedMarks(card);
          if (typeof onWithdrawn === 'function') onWithdrawn(sessionId, card, result);
          else if (card.remove) card.remove();
        });
        act('打断并立即发送', 'channel-queued-now', () => invoke('channel:send-queued-now', { sessionId }, '立即发送没有完成'));
      } else if (connectQueued) {
        const act = (label, cls, fn) => {
          const b = doc.createElement('button');
          b.type = 'button';
          b.className = `channel-queued-action ${cls}`;
          b.textContent = label;
          b.addEventListener('click', async event => {
            event.stopPropagation?.();
            b.disabled = true;
            const before = b.textContent;
            if (cls === 'channel-queued-retry') b.textContent = '重试中…';
            try { await fn(); } finally { if (b.isConnected !== false) { b.disabled = false; b.textContent = before; } }
          });
          (head || card).appendChild(b);
          return b;
        };
        act('撤回', 'channel-queued-withdraw', async () => {
          const r = await invoke('channel:cancel-queued', { sessionId, outboxId: result.outboxId }, '撤回没有完成');
          if (!r || r.ok === false) return;
          clearQueuedMarks(card);
          if (typeof onWithdrawn === 'function') onWithdrawn(sessionId, card, result);
          else if (card.remove) card.remove();
        });
        const retry = act('重试', 'channel-queued-retry', () => invoke('channel:send-queued-now', { sessionId }, '重试没有完成'));
        retry.hidden = true;
      }
    }
    if (connectQueued) syncConnectChip(card, store.get(sessionId));
    card.dataset.channelQueued = 'true';
    if (!queuedCards.has(sessionId)) queuedCards.set(sessionId, new Set());
    queuedCards.get(sessionId).add(card);
    return true;
  }

  function queuedAgentName(state) {
    const name = String(state && state.agentName || '').trim();
    return name || '代理';
  }

  // 启动中 / 启动失败两种状态切换气泡文字与「重试」按钮。
  function syncConnectChip(card, state) {
    const chip = card && card.querySelector ? card.querySelector('.channel-queued-chip') : null;
    if (!chip || !chip.dataset || chip.dataset.connectQueued !== 'true') return;
    const failed = !!state && state.structuredStart === 'failed';
    const text = failed ? '连接没成功 · 这句已保留，点「重试」' : chip.dataset.baseText;
    if (text && chip.textContent !== text) chip.textContent = text;
    const agent = queuedAgentName(state);
    chip.title = failed ? (agent + ' 没有启动成功' + (state.startReason ? '：' + state.startReason : '') + '。这句话还在待发箱里，重试连上后自动发出；重试仍不行会改用终端打开')
      : agent + ' 正在启动；这句话已存进待发箱，连上后按顺序自动发出，不会丢、不会重复发';
    if (chip.classList) chip.classList.toggle('channel-queued-failed', failed);
    const retry = card.querySelector('.channel-queued-retry');
    if (retry) retry.hidden = !failed;
  }

  function releaseQueued(sessionId) {
    const cards = queuedCards.get(sessionId);
    if (!cards || !cards.size) return;
    const state = store.get(sessionId);
    for (const card of cards) syncConnectChip(card, state);
    // 负责人 #1808 P2-3：终端这一轮停在等你确认时，排队气泡写明原因。
    for (const card of cards) {
      const chip = card.querySelector ? card.querySelector('.channel-queued-chip') : null;
      if (!chip || !chip.dataset || chip.dataset.turnQueued !== 'true') continue;
      const text = state && state.terminalNeedsInput ? '排队中 · 终端在等你确认' : chip.dataset.baseText;
      if (text && chip.textContent !== text) chip.textContent = text;
    }
    if (!state || state.phase === 'handing-off' || state.outboxPending > 0) return;
    for (const card of cards) clearQueuedMarks(card);
    queuedCards.delete(sessionId);
  }

  function clearQueuedMarks(card) {
    if (!card) return;
    for (const selector of ['.channel-queued-chip', '.channel-queued-action']) {
      for (let i = 0; i < 4 && card.querySelector; i++) {
        const el = card.querySelector(selector);
        if (!el) break;
        el.remove();
      }
    }
    if (card.dataset) delete card.dataset.channelQueued;
  }

  // 发送结果里带 needsTerminal：这条命令只能在终端里做，原话没有发出。
  function handleSubmitResult(sessionId, result, text = '') {
    if (!result || result.needsTerminal !== true) return false;
    const command = String(result.command || String(text).trim().split(/\s+/)[0] || '').trim();
    store.markNeedsTerminal(sessionId, command);
    return true;
  }

  async function refreshState(sessionId) {
    if (!sessionId || !ipcRenderer) return null;
    try {
      const state = await ipcRenderer.invoke('channel:get-state', { sessionId });
      if (state && typeof state === 'object' && (state.sessionId || state.channel)) {
        return store.apply({ sessionId, ...state });
      }
    } catch {}
    return null;
  }

  async function onDecision(sessionId, card, actionId, button) {
    if (button) button.disabled = true;
    try {
      if (card.kind === 'unknown-result') await resolveUnknown(sessionId, actionId, card);
      else if (card.kind === 'uncertain-send') await resolveOutbox(sessionId, card.sendId, actionId);
      else if (card.kind === 'hot-attach-failed') await takeover(sessionId, actionId, terminalSize(sessionId));
      else if (card.kind === 'needs-terminal') {
        if (actionId === 'takeover') {
          const result = await takeover(sessionId, 'pty', terminalSize(sessionId));
          if (result && result.ok !== false) store.resolveNeedsTerminal(sessionId, '已在真实终端打开');
        } else store.resolveNeedsTerminal(sessionId, '');
        // U10：卡片处理完通知主进程清掉侧栏「等你」（主进程没有这个处理器时静默，不打扰用户）。
        try { await ipcRenderer.invoke('channel:resolve-needs-terminal', { sessionId, action: actionId }); } catch {}
      }
    } finally {
      if (button && button.isConnected !== false) button.disabled = false;
    }
  }

  const closedCards = new Set();
  function buildCard(sessionId, card) {
    const el = doc.createElement('div');
    el.className = `channel-decision${card.done ? ' done' : ''}`;
    el.dataset.kind = card.kind;
    el.dataset.key = card.key;
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', card.title);
    const title = doc.createElement('div');
    title.className = 'channel-decision-title';
    title.textContent = card.title;
    const desc = doc.createElement('div');
    desc.className = 'channel-decision-desc';
    desc.textContent = card.desc;
    if (!card.done) {
      const close = doc.createElement('button');
      close.type = 'button'; close.className = 'channel-decision-close native-notice-x';
      close.textContent = '×'; close.title = '关闭'; close.setAttribute('aria-label', '关闭');
      close.addEventListener('click', event => {
        if (event && event.stopPropagation) event.stopPropagation();
        closedCards.add(sessionId + '|' + card.key); paintDecisions(sessionId);
      });
      el.append(close);
      // 焦点在卡片里时 ESC 等同 ×（只隐藏，不替你选「重发」或「不发」）。
      el.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing) return;
        if (event.preventDefault) event.preventDefault();
        if (event.stopPropagation) event.stopPropagation();
        close.click();
      });
    }
    el.append(title, desc);
    if (card.done) {
      const done = doc.createElement('div');
      done.className = 'channel-decision-done';
      done.textContent = `✓ ${card.done}`;
      el.append(done);
    } else {
      const acts = doc.createElement('div');
      acts.className = 'channel-decision-actions';
      for (const action of card.actions) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = action.primary ? 'primary' : '';
        btn.dataset.action = action.id;
        btn.textContent = action.label;
        if (action.title) btn.title = action.title;
        btn.addEventListener('click', event => {
          if (event && event.stopPropagation) event.stopPropagation();
          void onDecision(sessionId, card, action.id, btn);
        });
        acts.append(btn);
      }
      el.append(acts);
    }
    return el;
  }

  // 决策卡堆放在对话流最下方：在「工作中」指示之前，其他卡片之后。
  function placeStack(overlay, stack) {
    const indicator = overlay.querySelector(':scope > .streaming-indicator');
    if (indicator) {
      if (stack.nextElementSibling !== indicator || stack.parentNode !== overlay) overlay.insertBefore(stack, indicator);
    } else if (overlay.lastElementChild !== stack) {
      overlay.appendChild(stack);
    }
  }

  function paintDecisions(sessionId = getActiveSessionId()) {
    const overlay = getOverlay();
    if (!overlay) return null;
    ensureObserver(overlay);
    for (const stale of Array.from(overlay.querySelectorAll(`:scope > .${STACK_CLASS}`))) {
      if (stale.dataset.sessionId !== String(sessionId)) stale.remove();
    }
    const now = Date.now();
    const cards = sessionId ? deriveChannelDecisions(store.get(sessionId), { now }).filter(card => !closedCards.has(sessionId + '|' + card.key)) : [];
    scheduleFold(sessionId, now);
    let stack = overlay.querySelector(`:scope > .${STACK_CLASS}`);
    if (!cards.length) { if (stack) stack.remove(); return null; }
    if (!stack) {
      stack = doc.createElement('div');
      stack.className = STACK_CLASS;
      stack.dataset.sessionId = String(sessionId);
    }
    const signature = JSON.stringify(cards.map(card => [card.key, card.done, card.desc]));
    if (stack.dataset.signature !== signature) {
      stack.dataset.signature = signature;
      stack.replaceChildren(...cards.map(card => buildCard(sessionId, card)));
    }
    positioning = true;
    try { placeStack(overlay, stack); } finally { positioning = false; }
    return stack;
  }

  // 卡片列表会增量插入、整页重载；决策卡要始终留在最下方，被清掉时补画。
  function ensureObserver(overlay) {
    if (observedOverlay === overlay || typeof globalThis.MutationObserver !== 'function') return;
    if (observer) observer.disconnect();
    observedOverlay = overlay;
    observer = new globalThis.MutationObserver(() => {
      if (positioning) return;
      const sessionId = getActiveSessionId();
      if (!sessionId || !deriveChannelDecisions(store.get(sessionId)).length) return;
      const stack = overlay.querySelector(`:scope > .${STACK_CLASS}`);
      const indicator = overlay.querySelector(':scope > .streaming-indicator');
      const inPlace = stack && (indicator ? stack.nextElementSibling === indicator : overlay.lastElementChild === stack);
      if (!inPlace) paintDecisions(sessionId);
    });
    observer.observe(overlay, { childList: true });
  }

  return {
    store,
    statusFor,
    takeover,
    isTakeoverBusy,
    resolveUnknown,
    resolveOutbox,
    expandSends,
    handleSubmitResult,
    markQueued,
    refreshState,
    paintDecisions,
    getSession,
  };
}

module.exports = { createChannelUi, STACK_CLASS };
