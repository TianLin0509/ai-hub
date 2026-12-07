'use strict';
//
// submit 返回 {ok:true, queued:true, sendStatus:'queued', outboxId}。这不等于「已送达」：
//   - 群聊要等它真正发出后才开始等回答、才开始计超时；
//     万一撞上了排队，就把这一条从待发箱撤回、留在自己的队列里，避免两本账各发一次。
// 合同（与 docs/design/structured-primary-pty-fallback.md#合同 一致）：
//   controller.getState(sid) -> {phase, channel, unknownTool, needsTerminal, undelivered, manual, ...}|null
//   controller 事件 'submission-settled' {sessionId, outboxId, clientSubmissionId, outcome, result}
//     outcome: 'delivered'（真正发出，result 为投递回执）| 'not-sent' | 'dropped'
//   controller.cancelQueued(sid, outboxId) -> boolean（还没发出时撤回）

// 渠道里排队的回执（和 ACP 自己的「当前轮结束后发送」队列区分：后者有原生 submission 记录可等）。
// 控制器对群聊来源会等放行后才返回，那时回执仍带 queued/outboxId 但已是真实投递结果（sendStatus 不再是 queued）：不能再等一次。
function isChannelQueued(result) {
  return !!(result && result.queued === true && result.outboxId && result.sendStatus === 'queued' && result.ok !== false);
}

function controllerOf(manager) {
  try { return typeof manager?.getChannelController === 'function' ? manager.getChannelController() : null; }
  catch { return null; }
}

function channelStateOf(manager, sid) {
  const controller = controllerOf(manager);
  if (!controller || typeof controller.getState !== 'function') return null;
  try { return controller.getState(sid) || null; } catch { return null; }
}

/**
 *
 *
 */
function channelHold(manager, sid) {
  const st = channelStateOf(manager, sid);
  if (!st) return null;
  if (st.phase === 'handing-off') return { reason: 'channel-handoff-pending', message: '会话正在切换通道，切完后再发' };
  if (st.phase === 'failed') return { reason: 'channel-failed', message: '会话通道切换失败，等用户处理后再发' };
  // 交接鲁棒化（2026-12-02）：「结果不明」改为非阻塞小标记，不再扣住组队 / 群聊投递。
  return null;
}

/** 把排进待发箱的那一条撤回（还没发出时）。撤回成功返回 true。 */
function withdrawQueued(manager, sid, result) {
  if (!isChannelQueued(result)) return false;
  const controller = controllerOf(manager);
  if (typeof controller?.cancelQueued !== 'function') return false;
  try { return controller.cancelQueued(sid, result.outboxId) === true; } catch { return false; }
}

/**
 * 等排队的那一条真正发出。返回最终回执：
 *   delivered → 控制器投递时拿到的回执（ok/sendStatus/acknowledgementSource…）；
 *   not-sent / dropped → {ok:false, notSent:true, reason}；
 *   isCancelled() 为真 → 先尝试撤回，撤回成功返回 {ok:false, notSent:true, cancelled:true}；
 *   timeoutMs 到 → {ok:true, queued:true, timedOut:true}（仍在待发箱，调用方按「未确认」处理）。
 * timeoutMs 为 0 表示不限时（群聊一轮必须等到答案；只靠 isCancelled 退出）。
 */
function waitQueuedDelivery(manager, sid, queued, { timeoutMs = 0, isCancelled = null, pollMs = 500 } = {}) {
  if (!isChannelQueued(queued)) return Promise.resolve(queued);
  const controller = controllerOf(manager);
  if (!controller || typeof controller.on !== 'function') {
    return Promise.resolve({ ok: false, notSent: true, reason: 'channel-controller-missing', message: '通道控制器不可用，消息未发送' });
  }
  // 控制器还没实现「结算事件 + 撤回」合同时不能干等（会永远等不到）：原样交回，调用方按排队处理。
  if (typeof controller.cancelQueued !== 'function') return Promise.resolve(queued);
  return new Promise(resolve => {
    let done = false; let timer = null; let poll = null;
    const finish = value => {
      if (done) return; done = true;
      controller.off?.('submission-settled', onSettled);
      clearTimeout(timer); clearInterval(poll);
      resolve(value);
    };
    function onSettled(event) {
      if (!event || event.sessionId !== sid || event.outboxId !== queued.outboxId) return;
      if (event.outcome === 'delivered') finish(event.result || { ok: true, sendStatus: 'ok' });
      else if (event.outcome === 'unknown-settled') finish({ ok: false, notSent: true, uncertain: true, reason: 'channel-unknown-settled',
        message: '这条消息上次结果不明（可能已执行），已核对、不会重发', ...(event.result ? { detail: event.result } : {}) });
      else finish({ ok: false, notSent: true, reason: event.outcome === 'dropped' ? 'channel-dropped' : 'channel-not-sent',
        message: event.outcome === 'dropped' ? '排队的消息已被撤下，未发送' : '通道没能发出这条消息', ...(event.result ? { detail: event.result } : {}) });
    }
    controller.on('submission-settled', onSettled);
    if (typeof isCancelled === 'function') {
      poll = setInterval(() => {
        let cancel = false;
        try { cancel = !!isCancelled(); } catch { cancel = false; }
        if (!cancel) return;
        // 撤不回说明已经在发了：继续等它的结果，不能当成没发。
        if (withdrawQueued(manager, sid, queued)) finish({ ok: false, notSent: true, cancelled: true, reason: 'cancelled-while-queued', message: '排队期间已停止，消息未发送' });
      }, pollMs);
      poll.unref?.();
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => finish({ ...queued, timedOut: true }), timeoutMs);
      timer.unref?.();
    }
  });
}

// 需要用户拍板的三类卡（设计修订 5 B8）：结果不明、可能没送到、需要在终端里做。
const ATTENTION_TEXT = {
  'unknown-tool': name => `上一步「${name || '工具'}」结果不明，需要你核对后选择继续或放弃`,
  undelivered: n => `有 ${n} 条消息可能没送到，需要你确认`,
  'needs-terminal': () => '这一步需要在终端里做，请点「用终端打开」',
};

/** channel-state → 需要用户处理的那一项（按紧急程度取一项），没有返回 null。 */
function attentionFromChannelState(state) {
  if (!state || typeof state !== 'object') return null;
  if (state.unknownTool) {
    return { kind: 'unknown-tool', text: ATTENTION_TEXT['unknown-tool'](state.unknownTool.name), toolName: state.unknownTool.name || null,
      unknownId: state.unknownTool.unknownId || null };
  }
  // 控制器给的是「可能没送到」条目清单（{id,text,source}[]）；兼容只给条数的写法。
  const undelivered = Array.isArray(state.undelivered) ? state.undelivered.length : Math.max(0, Number(state.undelivered) || 0);
  if (undelivered > 0) return { kind: 'undelivered', text: ATTENTION_TEXT.undelivered(undelivered), count: undelivered };
  if (state.needsTerminal) return { kind: 'needs-terminal', text: state.needsTerminal.text || ATTENTION_TEXT['needs-terminal']() };
  return null;
}

function sessionChannelAttention(session) {
  return attentionFromChannelState(session && session.channelState);
}

function attentionKey(att) {
  return att ? `${att.kind}:${att.unknownId || att.toolName || att.count || ''}` : '';
}

module.exports = {
  isChannelQueued, channelStateOf, channelHold, withdrawQueued, waitQueuedDelivery,
  attentionFromChannelState, sessionChannelAttention, attentionKey,
};
