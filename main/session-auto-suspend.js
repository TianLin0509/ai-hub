'use strict';

const AUTO_SUSPEND_IDLE_MS = 60 * 60 * 1000;
const AUTO_SUSPEND_CHECK_MS = 5 * 60 * 1000;
const AUTO_SUSPEND_REASON = 'idle-timeout';
const AUTO_SUSPEND_MAX_ACTIVE = 50;
const AUTO_SUSPEND_CAP_MIN_IDLE_MS = 60 * 60 * 1000;
const AUTO_SUSPEND_CAP_REASON = 'active-cap-lru';
const AUTO_SUSPEND_TOP_IDLE_MS = 3 * 60 * 60 * 1000;

// config.json 的 autoSuspend 段（都可省略）：idleMinutes 成员/子会话时限，topIdleMinutes 负责人与单独会话时限，
// maxActive 活跃上限。写错或超界按默认，读不到也按默认。
function readAutoSuspendSettings(config) {
  const raw = config && typeof config.autoSuspend === 'object' && config.autoSuspend ? config.autoSuspend : {};
  const minutes = (value, fallbackMs, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 60 * 1000) : fallbackMs;
  };
  const idleMs = minutes(raw.idleMinutes, AUTO_SUSPEND_IDLE_MS, 5, 24 * 60);
  const topIdleMs = Math.max(idleMs, minutes(raw.topIdleMinutes, AUTO_SUSPEND_TOP_IDLE_MS, 5, 7 * 24 * 60));
  const maxActive = Number.isInteger(Number(raw.maxActive)) && Number(raw.maxActive) >= 0 && Number(raw.maxActive) <= 500
    ? Number(raw.maxActive) : AUTO_SUSPEND_MAX_ACTIVE;
  return { idleMs, topIdleMs, maxActive };
}

function collectProtectedSessionIds({ agentLeagueBridge, groupChatDispatcher, loopEngine, meetingManager, studyBridge } = {}) {
  const protectedIds = new Set();

  try {
    const watchers = groupChatDispatcher
      && typeof groupChatDispatcher.getActiveWatchers === 'function'
      ? groupChatDispatcher.getActiveWatchers()
      : null;
    if (watchers && typeof watchers[Symbol.iterator] === 'function') {
      for (const [sessionId, watcher] of watchers) {
        const settled = watcher && typeof watcher.isSettled === 'function'
          ? watcher.isSettled()
          : false;
        if (!settled && sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  try {
    const meetings = meetingManager && typeof meetingManager.getAllMeetings === 'function'
      ? meetingManager.getAllMeetings()
      : [];
    for (const meeting of meetings || []) {
      if (!meeting || !meeting.id || !loopEngine || typeof loopEngine.isRunning !== 'function') continue;
      if (!loopEngine.isRunning(meeting.id)) continue;
      for (const sessionId of meeting.subSessions || []) {
        if (sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  try {
    const leagueIds = agentLeagueBridge
      && typeof agentLeagueBridge.getProtectedSessionIds === 'function'
      ? agentLeagueBridge.getProtectedSessionIds()
      : null;
    if (leagueIds && typeof leagueIds[Symbol.iterator] === 'function') {
      for (const sessionId of leagueIds) {
        if (sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  // 学习 Tab：某一棒正在跑时，对应的 Claude / Codex Session 不能被休眠收走，
  // 否则自动 prompt 发出去后会话就没了，这一棒只能等超时失败。
  try {
    const studyIds = studyBridge
      && typeof studyBridge.getProtectedSessionIds === 'function'
      ? studyBridge.getProtectedSessionIds()
      : null;
    if (studyIds && typeof studyIds[Symbol.iterator] === 'function') {
      for (const sessionId of studyIds) {
        if (sessionId) protectedIds.add(String(sessionId));
      }
    }
  } catch {}

  return protectedIds;
}

function createSessionAutoSuspendScheduler(options = {}) {
  const sessionManager = options.sessionManager;
  if (!sessionManager || typeof sessionManager.suspendIdleSessions !== 'function') {
    throw new TypeError('sessionManager.suspendIdleSessions is required');
  }

  const logger = options.logger || console;
  const baseIdleMs = Math.max(60 * 1000, Number(options.idleMs) || AUTO_SUSPEND_IDLE_MS);
  const baseTopIdleMs = Math.max(baseIdleMs, Number(options.topIdleMs) || AUTO_SUSPEND_TOP_IDLE_MS);
  const checkIntervalMs = Math.max(10 * 1000, Number(options.checkIntervalMs) || AUTO_SUSPEND_CHECK_MS);
  const baseMaxActive = Number.isFinite(Number(options.maxActiveSessions))
    ? Math.max(0, Math.floor(Number(options.maxActiveSessions)))
    : AUTO_SUSPEND_MAX_ACTIVE;
  // 每次巡检现读一次（5 分钟一次，开销可忽略）；读不到就用构造时的值。
  const getSettings = typeof options.getSettings === 'function' ? options.getSettings : null;
  const getSubordinateSessionIds = typeof options.getSubordinateSessionIds === 'function'
    ? options.getSubordinateSessionIds
    : null;
  let settings = { idleMs: baseIdleMs, topIdleMs: baseTopIdleMs, maxActive: baseMaxActive };
  function refreshSettings() {
    if (!getSettings) return settings;
    try {
      const next = getSettings() || {};
      const idle = Math.max(60 * 1000, Number(next.idleMs) || baseIdleMs);
      settings = {
        idleMs: idle,
        topIdleMs: Math.max(idle, Number(next.topIdleMs) || baseTopIdleMs),
        maxActive: Number.isFinite(Number(next.maxActive)) ? Math.max(0, Math.floor(Number(next.maxActive))) : baseMaxActive,
      };
    } catch {}
    return settings;
  }
  const capMinIdleMs = Math.max(60 * 1000, Number(options.capMinIdleMs) || AUTO_SUSPEND_CAP_MIN_IDLE_MS);
  const getProtectedSessionIds = typeof options.getProtectedSessionIds === 'function'
    ? options.getProtectedSessionIds
    : () => new Set();
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  let timer = null;

  // sweep 和 preview 必须用同一份参数，否则「预演说会休眠」和「实际会休眠」
  // 会各说各话。这里集中一处产出，两边都从它取。
  function sweepOptions() {
    const { idleMs, topIdleMs } = refreshSettings();
    // 没接层级数据（老调用方、单测）时一律按短时限，行为与以前一致。
    let subordinate = null;
    if (getSubordinateSessionIds && topIdleMs > idleMs) {
      try { subordinate = getSubordinateSessionIds() || new Set(); } catch { subordinate = null; }
    }
    return {
      idleMs,
      minIdleMsFor: subordinate ? (sessionId => (subordinate.has(sessionId) ? idleMs : topIdleMs)) : null,
      now: now(),
      excludePinned: true,
      excludeFocused: true,
      // 2026-09-07：会议室成员一律不参与闲置巡检。
      //
      // 这里原本是 false，理由是「闲置群聊成员也应释放 PTY，真正在工作的由
      // excludeSessionIds 单独保护」。那个理由站不住：excludeSessionIds 保护的是
      // **正在工作的那一个**，而群聊里最典型的形态恰恰是「一号位在跑、二号位在等它
      // 说完」—— 二号位自己既没有输入也没有输出，watcher 也不挂在它头上，5 小时一到
      // 就被单独收走。房间缺一个人，整条流程就断在那里，这正是用户反复遇到的现象。
      //
      // 试过一版「按房间共享最近活动时间」，同样不够：watcher 长时间不吐字时，
      // 全房间的活动时间都是旧的，等待的队友照样被收走（复现见
      // tests/unit-meeting-room-suspend.test.js 里那条 watcher 场景）。
      // 会议室成员的 PTY 由「循环 pass 后整间休眠」和用户手动休眠回收，不靠闲置巡检。
      excludeMeeting: true,
      excludeSessionIds: getProtectedSessionIds() || new Set(),
    };
  }

  // 只报结论、不动任何 PTY。用来回答「我这些会话到底会不会自动休眠、
  // 不会的话是卡在哪一关、还差多久」——在此之前这些信息全被丢掉了。
  function preview() {
    if (typeof sessionManager.previewIdleSuspend !== 'function') {
      return { ok: false, error: 'preview-unsupported' };
    }
    const result = sessionManager.previewIdleSuspend(sweepOptions());
    return result && result.ok ? { ...result, topIdleMs: settings.topIdleMs, maxActive: settings.maxActive } : result;
  }

  function sweep() {
    const baseOpts = sweepOptions();
    const result = sessionManager.suspendIdleSessions({
      ...baseOpts,
      reason: AUTO_SUSPEND_REASON,
    });
    const { idleMs, topIdleMs, maxActive: maxActiveSessions } = settings;
    if (result && result.count > 0 && logger && typeof logger.log === 'function') {
      logger.log(`[session-auto-suspend] requested ${result.count} session(s) after ${idleMs}ms idle (lead/standalone ${topIdleMs}ms): ${(result.requested || []).map(id => String(id).slice(0, 8)).join(',')}`);
    }

    // 活跃会话数超过软上限时，按最冷优先收起已空闲 >= capMinIdleMs 且通过安全闸门的会话。
    let capRequested = [];
    if (
      maxActiveSessions > 0
      && typeof sessionManager.previewIdleSuspend === 'function'
      && typeof sessionManager.suspendSession === 'function'
    ) {
      // 上限兜底不分档：只要闲置满 capMinIdleMs，负责人与单独会话也按最冷优先收起。
      const snap = sessionManager.previewIdleSuspend({ ...baseOpts, minIdleMsFor: null, idleMs: capMinIdleMs });
      if (snap && snap.ok && snap.total > maxActiveSessions) {
        let excess = snap.total - maxActiveSessions;
        const candidates = (snap.items || [])
          .filter(item => item && item.eligible)
          .sort((a, b) => (b.idleMs || 0) - (a.idleMs || 0));
        for (const item of candidates) {
          if (excess <= 0) break;
          const res = sessionManager.suspendSession(item.sessionId, {
            ...baseOpts,
            minIdleMsFor: null,
            minIdleMs: capMinIdleMs,
            reason: AUTO_SUSPEND_CAP_REASON,
          });
          if (res && res.ok) {
            capRequested.push(item.sessionId);
            excess -= 1;
          }
        }
        if (capRequested.length > 0 && logger && typeof logger.log === 'function') {
          logger.log(`[session-auto-suspend] requested ${capRequested.length} cold session(s) above active cap ${maxActiveSessions}: ${capRequested.map(id => String(id).slice(0, 8)).join(',')}`);
        }
      }
    }
    return capRequested.length > 0
      ? { ...result, capRequested, totalRequested: (result?.count || 0) + capRequested.length }
      : result;
  }

  function start() {
    if (timer) return timer;
    timer = setIntervalFn(() => {
      try { sweep(); }
      catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn('[session-auto-suspend] sweep failed:', error && error.message ? error.message : error);
        }
      }
    }, checkIntervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  function stop() {
    if (!timer) return false;
    clearIntervalFn(timer);
    timer = null;
    return true;
  }

  return {
    get idleMs() { return settings.idleMs; },
    get topIdleMs() { return settings.topIdleMs; },
    get maxActiveSessions() { return settings.maxActive; },
    checkIntervalMs,
    capMinIdleMs,
    start,
    stop,
    sweep,
    preview,
    isStarted: () => !!timer,
  };
}

module.exports = {
  AUTO_SUSPEND_CAP_MIN_IDLE_MS,
  AUTO_SUSPEND_CAP_REASON,
  AUTO_SUSPEND_CHECK_MS,
  AUTO_SUSPEND_IDLE_MS,
  AUTO_SUSPEND_MAX_ACTIVE,
  AUTO_SUSPEND_REASON,
  AUTO_SUSPEND_TOP_IDLE_MS,
  collectProtectedSessionIds,
  readAutoSuspendSettings,
  createSessionAutoSuspendScheduler,
};
