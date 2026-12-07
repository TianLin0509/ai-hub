'use strict';

// 延后交接的翻页（复审 P1-1，2026-12-04）：回合进行中点「在真实终端打开」/「回到卡片」会被登记延后（deferred），
function channelMatches(channel, target) {
  return target === 'pty' ? channel === 'pty' || channel === 'pty-attached' : channel === 'structured';
}

function createDeferredViewTracker({ now = Date.now, graceMs = 5000 } = {}) {
  const pending = new Map(); // sessionId -> { target, seen, handedOff, clearedAt }
  return {
    // target：'pty' | 'structured'；state：登记时 channel-state 的当前快照（延后事件可能先于 invoke 结果到达）。
    note(sessionId, target, state = null) {
      if (!sessionId || !['pty', 'structured'].includes(target)) return;
      pending.set(sessionId, { target, seen: !!state && state.deferredTo === target, handedOff: state?.phase === 'handing-off', clearedAt: 0 });
    },
    clear(sessionId) { pending.delete(sessionId); },
    has(sessionId) { return pending.has(sessionId); },
    // 每次 channel-state 变化调用；该翻页时返回视图名（'pty' | 'card'），否则 null。
    onState(sessionId, state) {
      const entry = pending.get(sessionId);
      if (!entry || !state) return null;
      if (state.deferredTo === entry.target) { entry.seen = true; entry.clearedAt = 0; return null; }
      if (state.phase === 'handing-off') { entry.handedOff = true; entry.clearedAt = 0; return null; }
      if (state.phase === 'failed') { pending.delete(sessionId); return null; }
      if (state.phase !== 'active') return null;
      if (channelMatches(state.channel, entry.target)) {
        pending.delete(sessionId);
        return entry.target === 'pty' ? 'pty' : 'card';
      }
      // handoff-controller.js:1154 在回合结束正式启动交接前会先发一次 deferredTo=null、phase=active 的过渡帧，
      if (entry.handedOff) { pending.delete(sessionId); return null; }
      if (entry.seen) {
        const ts = now();
        if (!entry.clearedAt) entry.clearedAt = ts;
        else if (ts - entry.clearedAt >= graceMs) pending.delete(sessionId);
      }
      return null;
    },
  };
}

module.exports = { createDeferredViewTracker, channelMatches };
