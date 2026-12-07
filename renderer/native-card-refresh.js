'use strict';

// Existing native reads are current-turn memory projections, not disk history.
// Keep a bounded cadence and backpressure: a slow paint lowers the frequency.
function refreshDelay(session, state, now, force = false) {
  const native = require('./runtime-backend').isStructuredBackend(session);
  // 结构化 Claude / Antigravity 流式：两次卡片刷新最多隔 150 ms（u-02），慢绘制仍靠 inProgress 排队不叠加。
  const cap = ['claude-stream-json', 'agy-acp'].includes(session?.runtimeBackend) ? 150 : 1200;
  let interval = native ? Math.min(cap, Math.max(100, (state.lastDurationMs || 0) * 2)) : 1200;
  // 用户正在输入框打字：整卡重画降到 400 ms 一次，把主线程让给按键（停手 1 秒后恢复）。
  if (native && !force) {
    const typing = require('./typing-activity');
    if (typing.isTyping()) interval = Math.max(interval, typing.TYPING_REFRESH_MS);
  }
  return force ? 0 : Math.max(native ? 16 : 200, interval - (now - state.lastReloadAt));
}

module.exports = { refreshDelay };
