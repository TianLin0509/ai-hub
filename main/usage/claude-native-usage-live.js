'use strict';

//
// PTY 会话靠状态栏：每次回复都顺带账号额度，右栏跟着走。结构化会话没有状态栏，
// 以前只在手动刷新时才读，右栏明显滞后。这里补两路，都按「本会话自己的账号」记账：
//   1. 引擎流里的 rate_limit_event：读的是同一份响应头，不多发请求；但引擎只在数字变化时才发；
//   2. 每轮正常结束后，用本会话自己的连接读一次 get_usage。同一账号 30 秒内只读一次；
//      窗口内结束的回合在窗口到期时补读一次，一串快速回合后的最终读数也能上屏。
//      回合结束前几秒刚收到 rate_limit_event 的，这一轮已经是最新读数，不再读。
// 回合失败（可能撞了额度墙）或会话正在等额度恢复时不读：main/claude-quota-resume.js
// 要求额度墙和重置计时都不能用 get_usage 制造新鲜度，换号与续跑只认被动读数。

const MIN_INTERVAL_MS = 30_000;
// rate_limit_event 紧挨着 result 帧到达（实测同一毫秒级）；这段时间内的读数算这一轮的。
const EVENT_COVERS_TURN_MS = 5_000;

function createClaudeNativeUsageLive({ getSession, getNative, scopeOf, parseEvent, accept, listSessions = () => [],
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  minIntervalMs = MIN_INTERVAL_MS, logger = console }) {
  const scopes = new Map();
  let stopped = false;
  const stateOf = scope => {
    if (!scopes.has(scope)) scopes.set(scope, { readAt: -Infinity, eventAt: -Infinity, pendingAt: 0, flight: null, timer: null, sessionId: null });
    return scopes.get(scope);
  };
  function sessionScope(sessionId) {
    const session = getSession(sessionId);
    if (!session || session.runtimeBackend !== 'claude-stream-json' || !/^claude(?:-resume)?$/.test(session.kind)) return null;
    return scopeOf(session) || null;
  }
  function liveNative(sessionId) {
    const native = getNative(sessionId);
    return native && !native.closed && native.runtime?.connection === 'connected' ? native : null;
  }

  // 同一账号只要有一个会话在等额度恢复，整个账号都不读 get_usage：否则 B 会话的新读数
  // 会被 A 会话的续跑判据当成「额度已恢复」（审查 #1571）。被动的 rate_limit_event 不受限。
  function accountWaiting(scope) {
    return (listSessions() || []).some(session => {
      const id = session?.id;
      // 只有还在等（armed）或正在续跑（resuming）才算；stale 是已经放弃的旧记录，不该一直挡住整个号。
      return id && sessionScope(id) === scope && ['armed', 'resuming'].includes(getNative(id)?.runtime?.quotaWait?.status);
    });
  }

  function onRateLimit(sessionId, info) {
    if (stopped) return null;
    const scope = sessionScope(sessionId);
    if (!scope) return null;
    const snapshot = parseEvent(info, now());
    if (!snapshot) return null;
    const state = stateOf(scope);
    state.eventAt = state.readAt = snapshot.observedAt;
    return accept(scope, snapshot, sessionId, 'rate-limit-event');
  }

  // 唯一的读取入口：直接读和到期补读都走这里，在这里复验 30 秒窗口。
  function read(scope, sessionId) {
    const state = stateOf(scope);
    if (state.flight) return state.flight;
    if (now() - state.readAt < minIntervalMs) return Promise.resolve(null);
    const native = liveNative(sessionId);
    if (stopped || !native || accountWaiting(scope)) return Promise.resolve(null);
    // 这次读覆盖此前结束的所有回合：排着的补读作废。
    if (state.timer) { clearTimer(state.timer); state.timer = null; }
    // 先占住窗口：同一账号几个会话同时结束，也只读一次。
    state.readAt = now();
    state.flight = Promise.resolve()
      .then(() => native.readAccountUsage())
      .then(snapshot => {
        // 读的过程中换了号：这份读数属于旧账号，不记到新账号头上。
        if (!snapshot || stopped || sessionScope(sessionId) !== scope) return null;
        // 读的过程中同号有会话撞墙开始等额度：这份读数不能进缓存，否则会被续跑判据当成恢复的证据。
        if (accountWaiting(scope)) return null;
        return accept(scope, snapshot, sessionId, 'get-usage');
      })
      .catch(error => { logger.warn('[claude-usage] turn-end read failed:', error && error.message); return null; })
      .finally(() => { state.flight = null; });
    return state.flight;
  }

  // 补读：按最新读数时间排，到点再判一次——
  //   已有读数（主动读或引擎事件）晚于最后一个待补回合 → 已覆盖，不读；
  //   窗口被期间的读数推后 → 按新的窗口重排；正在读 → 读完再判；否则读。
  // 直到覆盖所有待补回合为止（审查 #1683）。
  function scheduleTrailing(scope) {
    const state = stateOf(scope);
    if (stopped || state.timer) return;
    const wait = state.readAt + minIntervalMs - now();
    state.timer = setTimer(() => {
      state.timer = null;
      if (stopped || state.readAt >= state.pendingAt) return;
      if (state.flight) { state.flight.finally(() => scheduleTrailing(scope)); return; }
      if (now() - state.readAt < minIntervalMs) { scheduleTrailing(scope); return; }
      // 末次结束的会话若已休眠或断开，改用同号其他在线的结构化会话来读，补读不丢。
      const id = sessionScope(state.sessionId) === scope && liveNative(state.sessionId) ? state.sessionId
        : (listSessions() || []).map(session => session?.id).find(other => other && sessionScope(other) === scope && liveNative(other));
      if (id) void read(scope, id);
    }, Math.max(wait, 0) + 50);
    state.timer?.unref?.();
  }

  function onTurnComplete(sessionId, event = {}) {
    if (stopped || !['completed', 'interrupted'].includes(event.status)) return null;
    const scope = sessionScope(sessionId);
    if (!scope) return null;
    const state = stateOf(scope);
    const at = now();
    if (at - state.eventAt < EVENT_COVERS_TURN_MS) return null;
    state.sessionId = sessionId;
    state.pendingAt = at;
    const wait = state.readAt + minIntervalMs - at;
    if (wait <= 0 && !state.flight) return read(scope, sessionId); // 内部会清掉排着的补读
    scheduleTrailing(scope);
    return null;
  }

  function stop() {
    stopped = true;
    for (const state of scopes.values()) if (state.timer) { clearTimer(state.timer); state.timer = null; }
  }

  return { onRateLimit, onTurnComplete, stop, _state: scope => scopes.get(scope) || null };
}

module.exports = { createClaudeNativeUsageLive, MIN_INTERVAL_MS };
