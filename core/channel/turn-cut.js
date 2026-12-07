'use strict';
// 结构化断线时，这一回合算不算「被掐断」（#5/#8 断线续跑的入口判定）。纯函数，单测直接测。
// 只有：之前连上过、断线前回合在进行（starting/running/waiting），且用户没在停止它（断线前后都没有停止请求）。
// 用户点了停止、3 秒内进程退出（停止超时被强制结束等）是用户自己要停，不算掐断、不自动续（负责人 #234 必改 2）。
const TURN_LIVE_STATES = new Set(['starting', 'running', 'waiting']);

function turnCutOnDisconnect({ wasConnected = false, stateBefore = null, stoppingBefore = false, stoppingNow = false } = {}) {
  return !!wasConnected && TURN_LIVE_STATES.has(stateBefore) && !stoppingBefore && !stoppingNow;
}

module.exports = { turnCutOnDisconnect, TURN_LIVE_STATES };
