'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicJson, readJson, fail } = require('../core/claude-account-credentials');
const { installAccount, mirrorAccess, ensureRuntimeIdentity, MARKER } = require('../core/claude-account-runtime');
const planTier = require('../core/claude-plan-tier');
const { isConfirmedQuotaWall, selectQuotaAccount, quotaReading, windowsForModel, CONTINUE_AFTER_SWITCH } = require('../core/claude-quota-switch-policy');
const { isLow } = require('../core/claude-account-pick');
// 等新进程连上的上限：跟原生层握手预算的上限走（大历史 fork 实测 125 s，按历史大小最多放宽到 10 分钟）。
// 真失败由原生层按自己的预算报 failed，这里只兜底「原生层也没给结论」（Claude 补审 P1 B-1：原先固定 90 s 会把大历史长会话误判失败）。
const { MAX_MS: HANDSHAKE_MAX_MS } = require('../core/claude-handshake-timeout');
// 连接慢时每隔这么久刷新一次进行中状态：界面看得到在等什么，等待中的消息也据此续等（不被 90 s 兜底退回）。
const CONNECT_PROGRESS_FIRST_MS = 10_000;
const CONNECT_PROGRESS_EVERY_MS = 60_000;
// 自动流程只使用被动额度缓存；联网查询只留给手动操作。
// 在到期前 5:00 抢先续期，把 Hub 会话手里的令牌连带作废）。Hub 抢在它前面换：账号在用、且没有别的会话正跑着时，
// 剩 15 分钟就换（发消息前、一轮刚结束时）；有会话一直在跑，最晚剩 7 分钟时换（每 30 秒检查，留足 5 分钟以上）。
// 只在账号正在被使用时检查，闲置账号照旧零请求（11-01 停掉无人值守请求的约定不变）。
const IDLE_LEAD_MS = 15 * 60_000;
const DEADLINE_LEAD_MS = 7 * 60_000;
// 令牌被作废后自动续一次：会话手里的令牌在这一轮里确实换过才算「换令牌撞上」；同一会话 10 分钟内只续一次，防止循环。
const REVOKED_RE = /OAuth (?:access )?token (?:has been )?revoked|OAuth token revoked/i;
// 引擎自己开的回合（后台任务通知、Monitor 事件、定时唤醒）Hub 看不见，没人替它续期就到点 401。
// 账号目录里的刷新凭据其实完好，所以和「被作废」走同一条路：Hub 续期、同步、自动接着做一次；刷新真被拒才提示重新授权。
const EXPIRED_RE = /OAuth access token has expired/i;
const AUTH_CONTINUE_COOLDOWN_MS = 10 * 60_000;
const AUTH_CONTINUE = '刚才登录令牌到期或更新打断了请求，现已续期恢复。' + CONTINUE_AFTER_SWITCH;
const hookTurnKey = event => event.promptId ? `prompt:${event.promptId}` : event.turnId ? `turn:${event.turnId}` : null;
const QUOTA_WALL_TTL_MS = 10 * 60_000;
const failureKey = event => `${event.nativeSessionId}:${event.nativeActivity
  ? `activity:${event.activityId || event.turnId || event.at}` : event.turnId || event.at}`;

function createClaudeAccountSwitch({ claimContinue = null, releaseContinue = null, leaseWaitMs = 4 * 60_000, leaseWaits = 3,
  sleep = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); }), sessionManager, broker, profiles, scopeFor,
  sendToPty, drainSubmission = () => Promise.resolve(), saveSession, now = Date.now, relaunch = null, verifyRoute = null, isRiskFlagged = () => false, manualBlock = () => '', sharedRank = () => 0,
  // 与派工 / 接力同一套选号（dispatch.pickAccount，main.js 注入）：({exclude, model}) → {id, reason}；没注入时按本文件原排序。
  pickAccount = null,
  // 前台换号（2026-11-25）：还没独立账号目录、但允许先升级的会话（前台），换号或开自动换号前先升级一次；onStatus 把换号进展转给前台留痕。
  upgradeable = () => false, upgrade = null, onStatus = null, onRelaunchFailed = null, connectWaitMs = HANDSHAKE_MAX_MS + 30_000, logTiming = (line) => console.log(line) }) {
  const blockReason = id => { try { return manualBlock(id) || ''; } catch { return ''; } };
  const pending = new Map();
  const manualEpoch = new Map();
  const restored = new Set();
  const observedTurns = new Map();
  const manualRequests = new Map();
  const activeTurns = new Map();
  const admissions = new Map();
  const deferredFailures = new Map();
  const backgroundWaits = new Map();
  // 引擎明说「这个号额度用完了」（result.api_error=usage_limit_reached）是号级事实，不随回合失效：
  // 2026-12-02 23:50 0f8be416 撞 5 小时额度那一刻正有一条新消息在发，失败被暂存，随即被新消息的「已接收」清掉，换号一步都没开始。
  // 这里单独记下，直到换成别的号（或登录代次变了）才清；发送名额释放、回合结束、30 秒巡检都会再试。
  const quotaWalls = new Map();
  const skip = (id, why) => console.warn(`[claude-switch] ${String(id || '').slice(0, 8)} 未换号：${why}`);
  // 订阅失效（付款逾期等，2026-12-05）同额度墙：这个号每轮都会失败，直接换号。
  const hardWall = event => event?.errorDetails?.api_error === 'usage_limit_reached'
    || require('../core/claude-quota-switch-policy').isSubscriptionUnusable([event?.error, event?.errorText].filter(Boolean).join(' '));
  const committing = new Map();
  // Sessions being stopped and reopened by an account switch: their suspension is ours.
  const relaunching = new Set();
  // Native id that was running when a session's account changed. That process
  // may still hold the old account's quota, so its status-line readings are
  // never credited to the new account.
  const preSwitchNative = new Map();
  let timer;
  const fileFor = session => path.join(session.claudeRuntimeHome, '.hub-switch.json');
  const managed = session => session?.claudeRuntimeHome
    && /^claude(?:-resume)?$/.test(session.kind)
    && (session.agentRuntime === 'pty' || ['structured', 'pty'].includes(session.channelPrimary));
  const eligible = session => managed(session) && require('../core/seat-structured').autoSwitchAllowed(session);
  function publish(id, status, message, details = {}) {
    sessionManager.updateSessionMeta(id, { claudeSwitchStatus: { status, message, at: now(), ...details } });
    if (typeof onStatus === 'function') { try { onStatus(id, status, message, details); } catch (error) { console.warn('[claude-switch] onStatus', error.message); } }
  }
  // 慢连接进展播报：只在界面上仍是本流程刚写的进行中状态、且没有新的用户操作时才刷新，
  // 不盖掉别的流程写的状态（如并行手动换号的「额度已耗尽」，Claude 补审 P2-1）。
  function progressPublisher(id, status, details = {}, stillMine = () => true) {
    let own = sessionManager.getSession(id)?.claudeSwitchStatus || null;
    return message => {
      const current = sessionManager.getSession(id)?.claudeSwitchStatus;
      // 当前状态为空＝重开时会话被重建（冷重启不带换号状态，Claude 补审 P1），没有别的流程写过，照常播报。
      if (!own || (current && (current.status !== own.status || current.at !== own.at || current.message !== own.message))) return;
      if (!stillMine()) return;
      publish(id, status, message, details);
      own = sessionManager.getSession(id)?.claudeSwitchStatus || null;
    };
  }
  const canUpgrade = session => !managed(session) && typeof upgrade === 'function' && (() => { try { return upgradeable(session) === true; } catch { return false; } })();
  // 先升级成可换号会话；升级不成功原样返回原因，会话保持原账号。
  async function ensureManaged(id) {
    const session = sessionManager.getSession(id);
    if (managed(session)) return { ok: true };
    if (!canUpgrade(session)) return { ok: false, message: '此旧会话未启用独立账号切换，请新建 Claude 订阅会话后使用' };
    let result;
    try { result = await upgrade(id); } catch (error) { result = { ok: false, message: error.message }; }
    if (!result || result.ok === false) return { ok: false, message: result?.message || '升级为可换号会话失败' };
    return managed(sessionManager.getSession(id)) ? { ok: true, upgraded: true } : { ok: false, message: '升级后仍未启用独立账号目录，保持原账号' };
  }
  function record(session, value) { atomicJson(fileFor(session), value); }
  function recordRelaunchFailure(session, intent, error) {
    record(session, { ...intent, phase: 'relaunch-failed',
      lastError: error.restartError || error.code || null,
      lastMessage: String(error.message || '').slice(0, 200), failedAt: now() });
  }
  // 2026-10-28: after the new login is installed, the conversation continues in a
  // new Claude process under a new native session id. A hot swap inside the old
  // process kept its session id, its open connection and whatever it had loaded
  // in memory. Without a relauncher (tests, old wiring) the old behaviour stays.
  async function relaunchUnderNewAccount(id, guard, onConnecting = null, beforeResume = null) {
    if (typeof relaunch !== 'function') return sessionManager.getSession(id);
    const beforeNative = sessionManager.getSession(id)?.ccSessionId;
    const beforeEpoch = Number(sessionManager.getSession(id)?.nativeRuntime?.epoch) || 0;
    let snapshot = sessionManager.getSession(id);
    // 等新进程连上这段也算「换号中」（审查 P1-1）：自动续跑等据 isSwitching 避让。
    relaunching.add(id);
    try {
      return await relaunchAndConnect(id, guard, beforeNative, beforeEpoch, onConnecting, beforeResume && (async () => {
        const patch = await beforeResume();
        snapshot = { ...snapshot, ...patch };
        return patch;
      }));
    } catch (error) {
      // 会话已不在（重开没起来）：publish 写不进去，界面还以为在重开中（审查 P1-2）。照 Codex 发一条休眠，让卡片落成可唤醒。
      // 手动、自动换号同走这里（Antigravity 审查 P1：自动换号重开失败也要通知）。
      if (!sessionManager.getSession(id) && snapshot) {
        // 取消（notSwitched）时会话可能已转入休眠：publish 写不进去，休眠文件和卡片会残留 switching（m7 复审 P1）。
        // 先把休眠文件里的换号状态覆盖成 cancelled，再照常发休眠通知让卡片落定。
        if (error.notSwitched && typeof saveSession === 'function') {
          const cancelledStatus = { status: 'cancelled', message: error.message, at: now() };
          try { saveSession(snapshot, { dormantAccountPatch: { claudeSwitchStatus: cancelledStatus } }); } catch (saveError) { console.warn('[claude-switch] cancelled status save', saveError.message); }
        }
        if (typeof onRelaunchFailed === 'function') {
          try {
            if (error.notSwitched) onRelaunchFailed(id, snapshot, error.message, { status: 'cancelled', suspendReason: 'account-switch' });
            else onRelaunchFailed(id, snapshot, error.message);
          } catch (notifyError) { console.warn('[claude-switch] relaunch-failed notify', notifyError.message); }
        }
      }
      throw error;
    } finally { relaunching.delete(id); }
  }
  async function relaunchAndConnect(id, guard, beforeNative, beforeEpoch, onConnecting, beforeResume) {
    const fresh = await relaunch(id, guard, beforeResume);
    const live = sessionManager.getSession(id);
    if (!fresh || fresh.ok === false || !managed(live) || !live.ccSessionId || live.ccSessionId === beforeNative) {
      const notSwitched = fresh?.notSwitched === true;
      const message = notSwitched ? '检测到新消息或会话变化，已取消本次自动换号'
        : '账号已切换，但会话未能在新进程中重新打开；请从休眠恢复后继续';
      const error = fail('CLAUDE_RELAUNCH_FAILED', fresh?.message || message);
      if (notSwitched) error.notSwitched = true;
      error.restartError = fresh?.error;
      error.sessionGone = !live;
      throw error;
    }
    observedTurns.delete(id); activeTurns.delete(id); restored.add(id);
    // 结构化会话：新进程连上（initialize 完成）才算换好，否则「已切换」会早于可用（2026-11-30 实测早 4–8 s）。
    if (live.runtimeBackend === 'claude-stream-json') {
      const outcome = await waitNativeConnected(id, connectWaitMs, beforeEpoch, onConnecting);
      if (outcome.status !== 'connected') {
        throw fail('CLAUDE_RELAUNCH_NOT_CONNECTED', outcome.status === 'timeout'
          ? '账号已切换，但新进程长时间没有连上；可在卡片里重试，或从休眠恢复'
          : `账号已切换，但新进程没有连上：${outcome.reason || '启动失败'}`);
      }
    }
    return sessionManager.getSession(id) || live;
  }
  // 结构化 Claude 连接的结束态：connected 成功；启动失败是 connection 'disconnected' + state 'failed'/'unknown'/'interrupted'
  // （core/claude-native-binding.js、claude-native-session.js），会话没了也算结束。
  // 只认新进程的快照（epoch 比换号前大）：重开刚完成时可能还挂着旧进程收尾时的 disconnected 快照。
  async function waitNativeConnected(id, budgetMs, beforeEpoch = 0, onProgress = null) {
    const started = now();
    const deadline = started + budgetMs;
    let nextProgress = started + CONNECT_PROGRESS_FIRST_MS;
    for (;;) {
      const current = sessionManager.getSession(id);
      if (!current) return { status: 'gone', reason: '会话已关闭' };
      const runtime = current.nativeRuntime || {};
      const fresh = (Number(runtime.epoch) || 0) > beforeEpoch;
      if (!fresh) { if (now() >= deadline) return { status: 'timeout' }; await sleep(100); continue; }
      // 懒启动的空会话（从没跑过、无历史可续）重开后停在 unstarted：收到消息才起进程，算已就绪（Antigravity 审查 P2）。
      if (runtime.connection === 'connected' || runtime.connection === 'unstarted') return { status: 'connected' };
      if (runtime.state === 'failed' || (runtime.connection === 'disconnected' && runtime.state !== 'starting')) {
        return { status: 'failed', reason: runtime.reason || null };
      }
      if (now() >= deadline) return { status: 'timeout' };
      if (typeof onProgress === 'function' && now() >= nextProgress) {
        nextProgress = now() + CONNECT_PROGRESS_EVERY_MS;
        const waited = Math.round((now() - started) / 1000);
        const what = runtime.reason ? `${String(runtime.reason).replace(/[。…]+$/, '')}` : '正在连接新进程';
        try { onProgress(`账号已切换，${what}，已等 ${waited} 秒…`); } catch (error) { console.warn('[claude-switch] connect progress', error.message); }
      }
      await sleep(100);
    }
  }
  function reconcile(session) {
    if (restored.has(session.id)) return;
    const saved = readJson(fileFor(session), true);
    if (saved && ['switching', 'sending'].includes(saved.phase)) {
      record(session, { ...saved, phase: 'attention' });
      publish(session.id, 'attention', '上次换号或续跑结果未确认，请核对任务后手动继续');
    } else if (saved?.phase === 'relaunching') {
      record(session, { ...saved, phase: 'relaunch-failed' });
      publish(session.id, 'attention', '上次换号重开中断，可恢复会话后继续');
    }
    restored.add(session.id);
  }
  // 每个账号仍只从自己的 IP 出网。前提是有重开进程的能力，且换之前经目标线路实测出口 IP 无误。
  const network = () => require('../core/claude-account-network');
  const crossRouteAllowed = () => typeof relaunch === 'function' && typeof verifyRoute === 'function';
  async function routeReady(from, to) {
    if (network().sameRoute(from, to)) return;
    if (!crossRouteAllowed()) throw fail('CLAUDE_ROUTE_LOCKED', '这两个账号绑定不同网络出口，当前不能跨出口换号；请用目标账号新建会话');
    let result;
    try { result = await verifyRoute(to); } catch (error) { result = { ok: false, reason: error.message }; }
    if (!result?.ok) throw fail('CLAUDE_ROUTE_UNVERIFIED', `${to.label || to.id} 的出口核对未通过（${result?.reason || '原因未知'}），保持原账号`);
  }
  function account(id) {
    const profile = profiles().find(p => p.id === id);
    if (!profile) throw fail('CLAUDE_PROFILE_MISSING', 'Claude 账号配置已移除');
    return profile;
  }
  function othersBusy(profileId, exceptId) {
    return sessionManager.getAllSessions().some(s => s && s.id !== exceptId && /^claude(?:-resume)?$/.test(s.kind)
      && (s.claudeProfile || 'default') === profileId
      && (managed(s) ? busy(s) : sessionManager.isAgentTurnActive?.(s.id) === true
        || require('../core/session-runtime-truth').sessionRuntimeIsActive(s)));
  }
  const leadFor = (profileId, exceptId) => othersBusy(profileId, exceptId) ? DEADLINE_LEAD_MS : IDLE_LEAD_MS;
  // quietSelf：调用时本会话自己不在请求中（发消息前、提示刚提交、一轮刚结束），只看别的会话忙不忙。
  async function refresh(session, { quietSelf = false, reason = 'on-demand' } = {}) {
    const profile = account(session.claudeProfile);
    watchProfile(profile.id, profile.home); // 新会话不等 30 秒巡检，当场挂上监视
    const credentials = await broker.getCredentials(profile, leadFor(profile.id, quietSelf ? session.id : null), reason);
    const live = sessionManager.getSession(session.id);
    if (!managed(live) || live.claudeProfile !== profile.id || live.ccSessionId !== session.ccSessionId) return;
    await mirrorAccess({ home: live.claudeRuntimeHome, profile, credentials });
    const repaired = await ensureRuntimeIdentity({ home: live.claudeRuntimeHome, profile });
    if (repaired) console.warn(`[claude-identity] ${live.id} 的设备号与登录账号不一致，已改回 ${profile.id} 的设备号`);
  }
  // Push a just-rotated login to every live session of the account, not only
  // the one whose request triggered the refresh. Local file writes only.
  async function mirrorProfile(profile, credentials) {
    const targets = sessionManager.getAllSessions().filter(s => managed(s) && s.claudeProfile === profile.id && !relaunching.has(s.id));
    const results = await Promise.allSettled(targets.map(s => mirrorAccess({ home: s.claudeRuntimeHome, profile, credentials })));
    results.forEach((r, i) => { if (r.status === 'rejected') console.warn(`[claude-auth] ${targets[i].id} 未同步到新登录: ${r.reason?.message || r.reason}`); });
    return results.filter(r => r.status === 'fulfilled' && r.value === true).length;
  }
  async function beforeSend(id, options = {}) {
    const commit = committing.get(id);
    if (commit && isUserInput(options)) commit.userInput = true;
    if (!managed(sessionManager.getSession(id)) && !commit) return;
    if (!commit && !relaunching.has(id) && isUserInput(options) && !manualRequests.has(id)) cancelPendingAuto(id);
    if (pending.has(id)) await pending.get(id);
    const live = sessionManager.getSession(id);
    if (!managed(live)) throw fail('CLAUDE_SESSION_CHANGED', '会话已关闭或改变，未发送');
    if (manualRequests.has(id) && !options.claudeSubmissionAdmitted) throw fail('CLAUDE_ACCOUNT_QUEUED', '账号将在当前回合结束后切换，请等切换完成再发送');
    reconcile(live);
    try { await refresh(live, { quietSelf: true, reason: 'before-send' }); }
    catch (error) { publish(id, 'attention', error.message); throw error; }
    noteTurnToken(id);
  }

  function isUserInput(options) {
    return !options.claudeAccountContinuation && (!options.channelSource || options.channelSource === 'user');
  }

  function cancelPendingAuto(id) {
    manualEpoch.set(id, (manualEpoch.get(id) || 0) + 1);
    backgroundWaits.delete(id);
  }

  // 引擎会自己开回合、Hub 却不记为回合进行中的会话。判据与侧栏「等后台 / 定时」同一套（core/session-activity）：
  // 单独一条常驻命令（Vite、watch、tail -f 这类不会结束也不会叫醒会话的）不算，超过 6 小时没结束的后台任务不算。
  const ptyWake = new Map();
  function notePtyWake(event) {
    if (!event?.sessionId || !event.nativeSessionId || (!Array.isArray(event.backgroundTasks) && !Array.isArray(event.sessionCrons))) return;
    const activity = require('../core/session-activity');
    const waking = activity.wakingTasks(event.backgroundTasks || [], now()).length > 0
      || (Array.isArray(event.sessionCrons) && event.sessionCrons.filter(Boolean).length > 0);
    if (waking) ptyWake.set(event.sessionId, { nativeSessionId: event.nativeSessionId, at: now() });
    else ptyWake.delete(event.sessionId);
  }
  function selfWaking(session) {
    if (!session || session.status === 'dormant') return false;
    const rt = session.nativeRuntime;
    if (session.runtimeBackend === 'claude-stream-json' && rt) {
      if (rt.connection !== 'connected') return false;
      const activity = require('../core/session-activity');
      // 引擎回合正在跑（任务通知开的那一轮）或子 Agent / 工作流在跑：state 记 running；等待审批记 waiting。
      return ['running', 'waiting'].includes(rt.state)
        || !!activity.backgroundOf(session, null, now()) || !!activity.timerOf(session, now());
    }
    const wake = ptyWake.get(session.id);
    return !!wake && wake.nativeSessionId === session.ccSessionId && now() - wake.at <= require('../core/session-activity').STALE_TASK_MS;
  }
  function busy(session) {
    if (admissions.get(session.id)?.size) return true;
    const turn = activeTurns.get(session.id);
    // A matching terminal hook outranks the UI's slower running-state update.
    if (turn && turn.nativeSessionId === session.ccSessionId) return turn.active;
    return sessionManager.isAgentTurnActive?.(session.id) === true || session.agentTurnActive === true || session.status === 'running'
      || require('../core/session-runtime-truth').sessionRuntimeIsActive(session);
  }
  async function beginSubmission(id, options = {}) {
    const commit = committing.get(id);
    if (commit || relaunching.has(id) || (!isUserInput(options) && pending.has(id))) {
      if (commit && isUserInput(options)) commit.userInput = true;
      await pending.get(id);
    }
    if (!managed(sessionManager.getSession(id))) return () => {};
    if (manualRequests.has(id)) {
      if (pending.has(id)) await pending.get(id);
      if (manualRequests.has(id)) throw fail('CLAUDE_ACCOUNT_QUEUED', '账号将在当前回合结束后切换，请等切换完成再发送');
    }
    deferredFailures.delete(id);
    const lease = { continuation: options.claudeAccountContinuation === true, started: false };
    const leases = admissions.get(id) || new Set();
    leases.add(lease); admissions.set(id, leases);
    let priorTurn = observedTurns.get(id);
    let released = false;
    const release = receipt => {
      if (released) return;
      released = true; leases.delete(lease);
      if (admissions.get(id) !== leases) return;
      if (!leases.size && admissions.get(id) === leases) admissions.delete(id);
      const session = sessionManager.getSession(id);
      if (!managed(session)) return;
      const unknown = receipt?.ok !== true || (receipt.sendStatus && receipt.sendStatus !== 'ok');
      if ((unknown || observedTurns.get(id) === priorTurn) && !receipt?.notSent && !options.localCommandObserver) {
        // A send receipt can precede the authoritative prompt hook. Keep the
        // account fixed even when that receipt says accepted, or is unknown.
        activeTurns.set(id, { nativeSessionId: session.ccSessionId, active: true });
      }
      const deferred = !admissions.has(id) && deferredFailures.get(id);
      if (deferred) {
        deferredFailures.delete(id);
        if (deferred.epoch === (manualEpoch.get(id) || 0) && deferred.generation === (session.claudeAuthGeneration || 0)
          && deferred.nativeId === session.ccSessionId && (deferred.event.nativeActivity || deferred.turn === observedTurns.get(id)?.turnId)) {
          if (!deferred.event.nativeActivity) activeTurns.set(id, { nativeSessionId: session.ccSessionId, active: false });
          if (!manualRequests.has(id)) void onFailure(deferred.event).catch(error => publish(id, 'attention', error.message));
        }
      }
      if (!admissions.has(id)) replayQuotaWall(id);
      const request = manualRequests.get(id);
      if (request && !busy(session)) void executeManual(id, request).catch(error => publish(id, 'manual-failed', error.message));
    };
    // Several callers may finish authentication before their queue slot opens.
    // Each submission needs the hook baseline from its own actual queue slot.
    release.started = () => { priorTurn = observedTurns.get(id); lease.baseline = priorTurn; lease.started = true; };
    try { await beforeSend(id, { ...options, claudeSubmissionAdmitted: true }); }
    catch (error) { release({ notSent: true }); throw error; }
    return release;
  }
  // 自动换号只由用户在账号下拉里逐个会话开启（2026-10-31）。
  function setAutoSwitch(id, enabled) {
    // 前台还没升级：先升级再设开关（返回 Promise）；普通会话仍同步返回。
    if (canUpgrade(sessionManager.getSession(id))) return ensureManaged(id).then(ready => ready.ok ? setAutoSwitch(id, enabled) : ready);
    const session = sessionManager.getSession(id);
    if (!managed(session)) return { ok: false, message: '此会话不能开启自动换号' };
    const updated = sessionManager.updateSessionMeta(id, { claudeAutoSwitch: enabled === true });
    if (updated) saveSession(updated);
    return { ok: true, enabled: enabled === true };
  }
  function accountOptions(id) {
    const session = sessionManager.getSession(id);
    if (!session || !/^claude(?:-resume)?$/.test(session.kind)) return { ok: false, message: '此会话不是 Claude 订阅会话' };
    const upgradeFirst = canUpgrade(session);
    const canSwitch = !!managed(session) || upgradeFirst;
    const request = manualRequests.get(id);
    const accounts = profiles().map(profile => {
      let available = false, planMultiplier = 1;
      try {
        const oauth = readJson(path.join(profile.home, '.credentials.json')).claudeAiOauth;
        available = !!oauth?.accessToken && (Number(oauth.expiresAt) > now() || !!oauth.refreshToken);
        planMultiplier = planTier.planMultiplier(oauth?.rateLimitTier);
      } catch { /* A missing account is shown explicitly as unavailable. */ }
      const routeCompatible = crossRouteAllowed() || network().sameRoute(account(session.claudeProfile || 'default'), profile);
      // 标了会员到期、风控封禁的号：下拉里置灰并写原因（2026-11-24）。
      const blocked = profile.id === session.claudeProfile ? '' : blockReason(profile.id);
      return { id: profile.id, label: profile.label || profile.id, current: profile.id === session.claudeProfile, planMultiplier,
        available: available && routeCompatible && !blocked,
        reason: blocked || (!routeCompatible ? '绑定不同出口，请用该账号新建会话' : available ? '' : '此账号尚未登录或登录已过期') };
    }).sort(planTier.byPlanDesc); // 5X 号排最前（2026-11-06），同档保持原顺序。
    return { ok: true, currentProfile: session.claudeProfile || 'default', canSwitch, accounts, autoSwitch: session.claudeAutoSwitch === true,
      reason: canSwitch ? '' : '此旧会话未启用独立账号切换；新建 Claude 订阅会话后即可使用',
      ...(upgradeFirst ? { upgradeFirst: true, note: '第一次换号会先把前台按原对话重开一次（约十几秒），之后随时可换' } : {}),
      pendingProfile: request?.profileId || null, pendingLabel: request?.label || null };
  }
  async function executeManual(id, request) {
    if (manualRequests.get(id) !== request) return { ok: true, status: 'cancelled' };
    const prior = pending.get(id);
    if (prior) { try { await prior; } catch { /* Report the manual attempt separately. */ } }
    const initial = sessionManager.getSession(id);
    if (!managed(initial) || manualRequests.get(id) !== request) return { ok: false, message: '会话或账号选择已改变' };
    if (busy(initial)) return { ok: true, status: 'queued', message: '当前回合结束后切换账号' };
    const submissions = drainSubmission(id);
    const nativeId = initial.ccSessionId;
    const generation = initial.claudeAuthGeneration || 0;
    const valid = () => {
      const current = sessionManager.getSession(id);
      return managed(current) && current.ccSessionId === nativeId && manualRequests.get(id) === request
        && (current.claudeAuthGeneration || 0) === generation && !busy(current);
    };
    const interrupted = () => ({ ok: true,
      status: manualRequests.get(id) === request && managed(sessionManager.getSession(id)) ? 'queued' : 'cancelled',
      message: '当前回合结束后切换账号' });
    const task = (async () => {
      // 分段计时（2026-11-30 换号卡顿排查）：写进主进程日志，一行一次换号。
      const timing = { start: now() };
      const mark = name => { timing[name] = now() - timing.start; };
      await submissions;
      mark('drain');
      if (!valid()) return interrupted();
      const profile = account(request.profileId);
      const blocked = blockReason(profile.id);
      if (blocked) throw fail('CLAUDE_ACCOUNT_BLOCKED', blocked);
      // 点下去立刻给反馈（2026-11-30）：出口核对要 1–2.5 s，以前这段界面上什么都不显示。
      // 出口核对仍在读额度之前：额度查询要用目标账号的出口，先确认出口无误再联网（账号只从自己的 IP 出网）。
      publish(id, 'manual-switching', `正在切换到${request.label}…`, { targetProfile: profile.id, targetLabel: request.label });
      await routeReady(account(initial.claudeProfile), profile);
      mark('route');
      const snapshot = await broker.usage(profile, { maxAgeMs: Infinity, cacheOnly: request.cacheOnly, why: request.cacheOnly ? 'precompact-target' : 'manual-target' });
      mark('usage');
      const reading = quotaReading(snapshot, initial.currentModel?.id || initial.model || '', now());
      if (!reading || reading.exhausted) throw fail('CLAUDE_ACCOUNT_NO_QUOTA', reading ? '所选账号当前模型的额度已耗尽，保持原账号' : '暂时无法确认所选账号额度，保持原账号');
      const credentials = await broker.getCredentials(profile);
      mark('credentials');
      if (!valid()) return interrupted();
      const blockedBeforeInstall = blockReason(profile.id);
      if (blockedBeforeInstall) throw fail('CLAUDE_ACCOUNT_BLOCKED', blockedBeforeInstall);
      const intent = { phase: 'switching', mode: 'manual', eventKey: `manual:${request.sequence}`, from: initial.claudeProfile, to: profile.id, at: now() };
      record(initial, intent);
      const marker = await installAccount({ home: initial.claudeRuntimeHome, profile, credentials,
        scope: scopeFor(profile.id), expectedGeneration: generation, shouldInstall: valid });
      if (!marker) {
        record(initial, { ...intent, phase: 'cancelled' });
        return interrupted();
      }
      mark('install');
      preSwitchNative.set(id, nativeId);
      const updated = sessionManager.updateSessionMeta(id, { claudeProfile: profile.id, claudeProfileLabel: profile.label,
        claudeUsageScope: marker.scope, claudeAuthGeneration: marker.generation });
      if (!updated) throw fail('CLAUDE_SESSION_CLOSED', '会话已经关闭');
      saveSession(updated);
      manualRequests.delete(id);
      publish(id, 'manual-switching', `正在用${request.label}重新打开会话…`, { targetProfile: profile.id, targetLabel: request.label });
      let reopened;
      try {
        reopened = await relaunchUnderNewAccount(id, () => !manualRequests.has(id) && !admissions.get(id)?.size,
          progressPublisher(id, 'manual-switching', { targetProfile: profile.id, targetLabel: request.label }, () => !manualRequests.has(id)));
      }
      catch (error) {
        record(updated, { ...intent, phase: 'attention', generation: marker.generation });
        publish(id, 'attention', error.message);
        return { ok: false, message: error.message };
      }
      mark('relaunch');
      try { logTiming(`[claude-switch] manual ${id.slice(0, 8)} ${initial.claudeProfile}->${profile.id} ${JSON.stringify({ ...timing, start: undefined })}`); } catch {}
      record(reopened, { ...intent, phase: 'completed', generation: marker.generation, attempted: [] });
      observedTurns.delete(id); activeTurns.delete(id);
      publish(id, 'manual-switched', `已切换到${request.label}，下一条消息使用该账号额度`);
      return { ok: true, status: 'switched', session: sessionManager.getSession(id) };
    })();
    pending.set(id, task);
    try {
      const result = await task;
      if (result.status === 'queued' && manualRequests.get(id) === request) {
        publish(id, 'manual-queued', `当前回合结束后切换到${request.label}`, { targetProfile: request.profileId, targetLabel: request.label });
      }
      return result;
    } catch (error) {
      if (manualRequests.get(id) !== request) return { ok: true, status: 'cancelled' };
      manualRequests.delete(id);
      const saved = readJson(fileFor(initial), true);
      if (saved?.phase === 'switching') record(initial, { ...saved, phase: 'attention' });
      publish(id, 'manual-failed', error.message || '账号切换失败，保持原账号');
      return { ok: false, message: error.message || '账号切换失败' };
    } finally { if (pending.get(id) === task) pending.delete(id); }
  }
  let requestSequence = 0;
  async function requestAccount(id, profileId, { cacheOnly = false } = {}) {
    if (canUpgrade(sessionManager.getSession(id)) && profileId !== sessionManager.getSession(id)?.claudeProfile) {
      try { const p = account(profileId), blocked = blockReason(p.id); if (blocked) return { ok: false, message: `${p.label || p.id}：${blocked}` }; }
      catch (error) { return { ok: false, message: error.message }; }
      const ready = await ensureManaged(id);
      if (!ready.ok) return ready;
    }
    const session = sessionManager.getSession(id);
    if (!managed(session)) return { ok: false, message: '此旧会话未启用独立账号切换，请新建 Claude 订阅会话后使用' };
    let profile;
    try { profile = account(profileId); } catch (error) { return { ok: false, message: error.message }; }
    const blocked = profile.id === session.claudeProfile ? '' : blockReason(profile.id);
    if (blocked) return { ok: false, message: `${profile.label || profile.id}：${blocked}` };
    if (!crossRouteAllowed() && !network().sameRoute(account(session.claudeProfile), profile)) {
      return { ok: false, message: '这两个账号绑定不同网络出口，当前不能跨出口换号；请用目标账号新建会话' };
    }
    cancelPendingAuto(id);
    if (profile.id === session.claudeProfile) {
      const cancelled = manualRequests.delete(id);
      publish(id, 'manual-cancelled', cancelled ? '已取消待执行的账号切换' : '当前已使用此账号');
      return { ok: true, status: cancelled ? 'cancelled' : 'unchanged' };
    }
    const request = { profileId, cacheOnly, label: profile.label || profile.id, sequence: ++requestSequence };
    manualRequests.set(id, request);
    if (busy(session)) {
      publish(id, 'manual-queued', `当前回合结束后切换到${request.label}`, { targetProfile: profileId, targetLabel: request.label });
      return { ok: true, status: 'queued', message: '当前回合结束后切换账号' };
    }
    return executeManual(id, request);
  }
  function endTurn(event) {
    const turn = observedTurns.get(event.sessionId);
    const session = sessionManager.getSession(event.sessionId);
    if (!managed(session) || !turn || !event.turnId || event.turnId !== turn.turnId
      || event.nativeSessionId !== session.ccSessionId || turn.generation !== (session.claudeAuthGeneration || 0)) return false;
    activeTurns.set(session.id, { nativeSessionId: session.ccSessionId, active: false });
    const request = manualRequests.get(session.id);
    if (request) {
      void executeManual(session.id, request).catch(error => publish(session.id, 'manual-failed', error.message));
      return true;
    }
    return false;
  }

  // 一轮刚结束：本会话不在请求中，账号又正在被使用，是换令牌的好时机（只在剩不到 15 分钟时才真的发请求）。
  // 只认当前原生会话的结束事件；换号排队中、重开中不动（Antigravity 复审 #6）。
  function quietRefresh(event) {
    const id = event.sessionId;
    const session = sessionManager.getSession(id);
    if (!managed(session) || !event.nativeSessionId || event.nativeSessionId !== session.ccSessionId
      || pending.has(id) || relaunching.has(id) || manualRequests.has(id)) return;
    // 迟到的上一轮结束事件：新一轮已开始，不能按「空档」换令牌（第二轮复审 #2）。
    const observed = observedTurns.get(id);
    if (observed && (!event.turnId || event.turnId !== observed.turnId || observed.generation !== (session.claudeAuthGeneration || 0))) return;
    if (busy(session)) return;
    void refresh(session, { quietSelf: true, reason: 'turn-end' })
      .catch(error => console.warn('[claude-auth] 一轮结束时续期未完成:', error?.message || error));
  }

  // 账号目录里的登录被别处改了（别的进程续期、重新授权）：只做本地文件同步，把新令牌立刻交给这个号的全部会话，
  // 包括空闲的；原来要等 30 秒巡检或下次发消息（2026-12-01）。
  const watchers = new Map();
  const syncTimers = new Map();
  const watchWarned = new Set();
  let watching = false;
  async function syncFromAccount(profileId) {
    let profile, credentials;
    try { profile = account(profileId); credentials = readJson(path.join(profile.home, '.credentials.json')); }
    catch { return 0; } // 半截文件或瞬时占用：下一次文件变化或 30 秒巡检会再同步
    const oauth = credentials?.claudeAiOauth;
    if (!oauth?.accessToken || !(Number(oauth.expiresAt) > now())) return 0;
    try { return await mirrorProfile(profile, credentials); }
    catch (error) { console.warn('[claude-auth] 账号登录变化未能同步:', error?.message || error); return 0; }
  }
  function scheduleSync(profileId) {
    if (!watching) return;
    clearTimeout(syncTimers.get(profileId));
    const handle = setTimeout(() => { syncTimers.delete(profileId); if (watching) void syncFromAccount(profileId); }, 300);
    handle.unref?.();
    syncTimers.set(profileId, handle);
  }
  function unwatch(id) {
    const w = watchers.get(id);
    if (w) { try { w.watcher.close(); } catch {} }
    watchers.delete(id);
    clearTimeout(syncTimers.get(id)); syncTimers.delete(id);
  }
  function watchProfile(id, home) {
    if (!watching || !home || watchers.get(id)?.home === home) return;
    unwatch(id);
    try {
      const watcher = fs.watch(home, { persistent: false }, (_type, name) => {
        // 关掉以后迟到的回调（Windows 关闭是异步的）不再排同步（复审 #7）。
        if (!watching || watchers.get(id)?.watcher !== watcher) return;
        if (!name || String(name).toLowerCase() === '.credentials.json') scheduleSync(id);
      });
      watcher.on('error', () => { if (watchers.get(id)?.watcher === watcher) unwatch(id); else { try { watcher.close(); } catch {} } });
      watchers.set(id, { home, watcher });
    } catch (error) {
      if (!watchWarned.has(id)) { watchWarned.add(id); console.warn('[claude-auth] 无法监视账号登录文件:', id, error?.message || error); }
    }
  }
  // 只盯有独立运行目录会话的号；每 30 秒按当前会话增减，会话发消息时也当场补上。
  function watchProfiles() {
    const wanted = new Map();
    for (const s of sessionManager.getAllSessions()) {
      if (!managed(s)) continue;
      try { const p = account(s.claudeProfile); wanted.set(p.id, p.home); } catch {}
    }
    for (const [id, w] of [...watchers]) if (wanted.get(id) !== w.home) unwatch(id);
    for (const [id, home] of wanted) watchProfile(id, home);
  }

  // 「OAuth token revoked」：平台作废了会话手里的令牌。只有证明会话手里的令牌在这一轮里确实换成了新的
  // （刚换令牌造成的），才自动发一次「继续」；号被登出、封禁等情况只提示，不重试（2026-12-01）。
  const authContinued = new Map();
  const authHandled = new Map();
  const authInFlight = new Set();
  // 每轮开始时会话手里令牌的指纹：失败后据此判断令牌是否真的换过（复审 #5）。
  const turnTokens = new Map();
  const tokenHash = value => value ? require('node:crypto').createHash('sha256').update(String(value)).digest('hex').slice(0, 16) : '';
  function runtimeToken(session) {
    try { return readJson(path.join(session.claudeRuntimeHome, '.credentials.json')).claudeAiOauth?.accessToken || ''; } catch { return ''; }
  }
  function noteTurnToken(id) {
    const session = sessionManager.getSession(id);
    if (managed(session)) turnTokens.set(id, { nativeSessionId: session.ccSessionId, hash: tokenHash(runtimeToken(session)) });
  }
  // 终端会话的 StopFailure 只给错误类型（authentication_failed），原文在 errorDetails；结构化会话给引擎原文 errorText。
  const failureText = event => [event.error, event.errorText,
    typeof event.errorDetails === 'string' ? event.errorDetails : JSON.stringify(event.errorDetails || '')].map(v => String(v || '')).join(' ');
  const isRevoked = event => { const text = failureText(event); return REVOKED_RE.test(text) || EXPIRED_RE.test(text); };
  async function onRevokedLogin(event) {
    const session = sessionManager.getSession(event.sessionId);
    if (!managed(session) || !event.nativeSessionId || event.nativeSessionId !== session.ccSessionId) return;
    if (pending.has(session.id) || manualRequests.has(session.id) || relaunching.has(session.id) || authInFlight.has(session.id)) return;
    // 迟到的旧一轮失败不处理（与额度换号同一判据，复审 #4）。
    const generation = session.claudeAuthGeneration || 0;
    const observed = observedTurns.get(session.id);
    if (!event.nativeActivity && observed && (!event.turnId || !observed.turnId || event.turnId !== observed.turnId || observed.generation !== generation)) return;
    const eventKey = failureKey(event);
    if (authHandled.get(session.id) === eventKey) return;
    authHandled.set(session.id, eventKey);
    const failedAt = Number(event.at) || now();
    if (failedAt - (authContinued.get(session.id) || -Infinity) < AUTH_CONTINUE_COOLDOWN_MS) {
      publish(session.id, 'attention', '登录令牌短时间内再次被平台作废，未再自动继续；请到账号页核对这个号的登录');
      return;
    }
    authInFlight.add(session.id);
    // 失败可能早于本轮自己的提交收尾（租约未还）：先等提交队列落定，免得把自己这条当成新的人工消息（第二轮复审 #3）。
    try { await drainSubmission(session.id); } catch {}
    try { await continueAfterRevoke(session, event, failedAt, generation); }
    finally { authInFlight.delete(session.id); }
  }
  async function continueAfterRevoke(session, event, failedAt, generation) {
    const epoch = manualEpoch.get(session.id) || 0;
    let profile;
    try { profile = account(session.claudeProfile); } catch { return; }
    const startRecord = turnTokens.get(session.id);
    const before = startRecord?.nativeSessionId === event.nativeSessionId ? startRecord.hash : tokenHash(runtimeToken(session));
    try { await refresh(session, { quietSelf: true, reason: 'revoked' }); }
    catch (error) { publish(session.id, 'attention', error.message); return; }
    const live = sessionManager.getSession(session.id);
    if (!managed(live) || live.ccSessionId !== event.nativeSessionId || live.claudeProfile !== profile.id
      || (live.claudeAuthGeneration || 0) !== generation) return;
    let accountOauth;
    try { accountOauth = readJson(path.join(profile.home, '.credentials.json')).claudeAiOauth; } catch { return; }
    const current = runtimeToken(live);
    const synced = !!accountOauth?.accessToken && accountOauth.accessToken === current && Number(accountOauth.expiresAt) > now() + 60_000;
    const expired = EXPIRED_RE.test(failureText(event));
    if (!synced || !before || tokenHash(current) === before) {
      publish(session.id, 'attention', expired ? '登录令牌到期后续期没有换出新令牌；请到账号页核对这个号的登录'
        : '登录被平台作废，且不是刚换令牌造成的；请到账号页核对这个号的登录');
      return;
    }
    // 自动发消息只给开着自动换号（默认开）的会话；明确关掉的只提示（审查建议 3）。
    const notice = expired ? '登录令牌到期打断了请求，已续期并同步，可直接发「继续」' : '登录令牌刚更新打断了请求，新令牌已同步，可直接发「继续」';
    if (!eligible(live)) { publish(session.id, 'attention', notice); return; }
    const unchanged = () => {
      const cur = sessionManager.getSession(session.id);
      return managed(cur) && cur.ccSessionId === event.nativeSessionId && cur.claudeProfile === profile.id
        && (cur.claudeAuthGeneration || 0) === generation && (manualEpoch.get(session.id) || 0) === epoch
        && ![...(admissions.get(session.id) || [])].some(lease => !lease.continuation)
        && !pending.has(session.id) && !manualRequests.has(session.id) && !relaunching.has(session.id);
    };
    // 发之前确认这一轮确实停了、没有新的人工消息、没在换号：用户已经接手或换号流程在走，交给它们，不覆写它们的状态（第二轮复审 #3）；
    if (!unchanged() || sessionManager.isAgentTurnActive?.(session.id) === true) return;
    const collab = require('../core/channel-collab');
    if (collab.channelHold(sessionManager, session.id)) { publish(session.id, 'attention', notice); return; }
    const lease = typeof claimContinue === 'function' ? claimContinue(session.id) : null;
    if (lease && !lease.ok) { publish(session.id, 'attention', `${lease.label || '另一条续跑通道'}正在给它发消息；${notice}`); return; }
    const release = () => { if (lease?.token && typeof releaseContinue === 'function') { try { releaseContinue(session.id, lease.token); } catch {} } };
    try {
      let receipt = await sendToPty(session.id, AUTH_CONTINUE, session.kind, {
        claudeAccountContinuation: true, channelSource: 'auto', requireReady: false,
        shouldWrite: unchanged, shouldSubmit: unchanged,
        clientSubmissionId: `claude-auth-${session.id}-${failedAt}`,
      });
      if (collab.isChannelQueued(receipt)) {
        receipt = collab.withdrawQueued(sessionManager, session.id, receipt) ? { ok: false, notSent: true } : receipt;
      }
      const accepted = receipt?.ok === true && !receipt.notSent && !receipt.queued
        && (!receipt.sendStatus || ['ok', 'auto_recovered'].includes(receipt.sendStatus))
        && (!receipt.status || ['accepted', 'ok'].includes(receipt.status));
      if (receipt?.notSent) release();
      // 冷却只在可能已写入时才记：没发出去不占用这一次（审查建议 2）。
      if (!receipt?.notSent) authContinued.set(session.id, failedAt);
      if (accepted) publish(session.id, 'continued', expired ? '登录令牌到期打断了请求，已续期并自动接着做' : '登录令牌刚更新打断了请求，已自动接着做');
      else publish(session.id, 'attention', receipt?.notSent ? notice : '登录令牌更新后自动继续未获确认；请核对任务，不会自动重发');
    } catch (error) {
      if (error?.notSent) release(); else authContinued.set(session.id, failedAt);
      publish(session.id, 'attention', '登录令牌更新后自动继续未成功，请手动发「继续」');
    }
  }

  function suspendVerdict(session) {
    if (session.runtimeBackend !== 'claude-stream-json') return { ok: true };
    return sessionManager.canSuspendForClaudeAccountSwitch?.(session.id)
      || { ok: !session.nativeRuntime?.backgroundTasks?.length
        && !session.nativeRuntime?.backgroundActivities?.some(activity => activity.state !== 'unknown'), error: 'native-turn-unfinished' };
  }

  // 记下的额度墙再试一次：号没换、登录代次没变、没有发送名额占着、没有换号在进行。
  function replayQuotaWall(id) {
    const wall = quotaWalls.get(id);
    if (!wall) return;
    const session = sessionManager.getSession(id);
    // 过期（10 分钟）或已换号 / 换登录代次：这条墙不再代表现在（审查：旧墙不过期会在之后某次读数变化时触发多余换号）。
    if (!eligible(session) || session.claudeProfile !== wall.profile || (session.claudeAuthGeneration || 0) !== wall.generation
      || now() - wall.at > QUOTA_WALL_TTL_MS) {
      quotaWalls.delete(id);
      return;
    }
    if (pending.has(id) || manualRequests.has(id) || admissions.get(id)?.size || backgroundWaits.has(id)) return;
    const event = session.ccSessionId === wall.event.nativeSessionId ? wall.event : { ...wall.event, nativeSessionId: session.ccSessionId };
    void onFailure(event).catch(error => publish(id, 'attention', error.message));
  }

  function retryBackgroundWait(session) {
    const wait = backgroundWaits.get(session.id);
    if (!wait) return;
    if (!eligible(session) || session.ccSessionId !== wait.event.nativeSessionId || session.claudeProfile !== wait.profile
      || (manualEpoch.get(session.id) || 0) !== wait.epoch) {
      backgroundWaits.delete(session.id);
      return;
    }
    if (pending.has(session.id) || manualRequests.has(session.id) || admissions.has(session.id)
      || !suspendVerdict(session).ok) return;
    backgroundWaits.delete(session.id);
    const waiting = session.claudeSwitchStatus;
    void onFailure(wait.event).then(() => {
      if (!pending.has(session.id) && !backgroundWaits.has(session.id) && waiting?.status === 'waiting'
        && sessionManager.getSession(session.id)?.claudeSwitchStatus === waiting) {
        publish(session.id, 'cancelled', '本次自动换号等待已结束');
      }
    }).catch(error => publish(session.id, 'attention', error.message));
  }

  async function onFailure(event) {
    const rawEvent = event;
    event = { ...event, turnId: hookTurnKey(event) };
    if (!event.nativeActivity && endTurn(event)) return;
    if (isRevoked(event)) return onRevokedLogin(event);
    const session = sessionManager.getSession(event.sessionId);
    const wall = hardWall(event);
    if (wall && eligible(session) && event.nativeSessionId === session.ccSessionId) {
      quotaWalls.set(session.id, { event: rawEvent, profile: session.claudeProfile, generation: session.claudeAuthGeneration || 0, at: now() });
    }
    if (!eligible(session) || !event.nativeSessionId || event.nativeSessionId !== session.ccSessionId
      || pending.has(session.id) || manualRequests.has(session.id)) {
      if (wall) skip(event.sessionId, !eligible(session) ? '会话不在自动换号范围' : pending.has(session.id) ? '已有换号在进行'
        : manualRequests.has(session.id) ? '有手动换号排队' : '原生会话编号已变');
      return;
    }
    const leases = admissions.get(session.id);
    if (leases?.size && wall) { skip(session.id, '额度用完时正有消息在发，等发送名额释放后再换号'); return; }
    if (leases?.size) {
      const turn = observedTurns.get(session.id);
      if (event.nativeActivity || (turn && event.turnId && turn.turnId === event.turnId
        && [...leases].every(lease => lease.started) && [...leases].some(lease => lease.baseline !== turn))) {
        deferredFailures.set(session.id, { event: rawEvent, turn: turn?.turnId, nativeId: session.ccSessionId,
          generation: session.claudeAuthGeneration || 0, epoch: manualEpoch.get(session.id) || 0 });
      }
      return;
    }
    reconcile(session);
    const observed = observedTurns.get(session.id);
    if (!wall && !event.nativeActivity && observed && (!event.turnId || !observed.turnId || event.turnId !== observed.turnId
      || observed.generation !== (session.claudeAuthGeneration || 0))) return;
    const previous = readJson(fileFor(session), true);
    if (previous?.phase === 'attention') { if (wall) skip(session.id, '上次换号停在待处理（attention）'); return; }
    const eventKey = failureKey(event);
    if (previous?.eventKey === eventKey || backgroundWaits.get(session.id)?.eventKey === eventKey) return;
    const epoch = manualEpoch.get(session.id) || 0;
    const submittedBeforeFailure = drainSubmission(session.id);
    const activeId = session.claudeProfile;
    const generation = session.claudeAuthGeneration || 0;
    const structuredRelaunch = session.runtimeBackend === 'claude-stream-json' && typeof relaunch === 'function';
    const model = session.currentModel?.id || session.model || '';
    const unchanged = () => {
      const live = sessionManager.getSession(session.id);
      return eligible(live) && live.ccSessionId === event.nativeSessionId && (manualEpoch.get(session.id) || 0) === epoch
        && live.claudeProfile === activeId && (live.claudeAuthGeneration || 0) === generation
        && ![...(admissions.get(session.id) || [])].some(lease => !lease.continuation);
    };
    let switched, nativeAfter = event.nativeSessionId;
    const commit = { userInput: false };
    const deferForBackground = () => {
      backgroundWaits.set(session.id, { event: rawEvent, eventKey, epoch, profile: activeId });
      publish(session.id, 'waiting', '额度已耗尽，等当前后台任务或回合结束后自动换号');
    };
    const readyToStop = () => {
      const verdict = suspendVerdict(sessionManager.getSession(session.id));
      if (verdict.ok) return true;
      if (verdict.error === 'native-turn-unfinished') {
        deferForBackground();
        return false;
      }
      throw fail('CLAUDE_RELAUNCH_FAILED', verdict.message || '当前会话暂时无法换号重开');
    };
    // 本次自动换号发出的「进行中」状态（checking / switching）。中途因新消息或会话变化静默退出时，
    // 界面会一直停在进行中、之后每条消息都被拦到 90 秒超时（Codex、Antigravity 复核 P1）；退出时补发取消。
    let ownStatus = null;
    const publishOwn = (status, message) => {
      publish(session.id, status, message);
      ownStatus = sessionManager.getSession(session.id)?.claudeSwitchStatus || null;
    };
    const stillOwnStatus = () => {
      const current = sessionManager.getSession(session.id)?.claudeSwitchStatus;
      return !!ownStatus && !!current && current.status === ownStatus.status && current.at === ownStatus.at
        && current.message === ownStatus.message;
    };
    const transaction = (async () => {
      await submittedBeforeFailure;
      if (!unchanged()) { if (wall) skip(session.id, '会话状态在确认前变了（新消息在发 / 换了号）'); return; }
      const current = await broker.usage(account(activeId), { cacheOnly: true, why: 'wall-current' });
      if (!isConfirmedQuotaWall({ ...event, error: [event.error, event.errorText].filter(Boolean).join(' '),
        snapshot: current, model, now: now() })) return;
      if (!unchanged() || (structuredRelaunch && !readyToStop())) {
        if (wall && !backgroundWaits.has(session.id)) skip(session.id, '会话状态变了或暂时不能停下重开');
        return;
      }
      publishOwn('checking', '额度已耗尽，正在确认其他账号的可用额度…');
      const attempted = [...new Set([...(previous?.attempted || []), activeId])];
      const candidates = [];
      for (const profile of profiles()) {
        if (attempted.includes(profile.id) || isRiskFlagged(profile.id)) continue;
        // A cached quota does not prove this account is still signed in.
        let oauth;
        try { oauth = readJson(path.join(profile.home, '.credentials.json'), true)?.claudeAiOauth; }
        catch { continue; }
        if (!oauth?.accessToken || !(Number(oauth.expiresAt) > now() || oauth.refreshToken)) continue;
        if (!crossRouteAllowed() && !network().sameRoute(account(activeId), profile)) continue;
        const planMultiplier = planTier.planMultiplier(oauth.rateLimitTier);
        try { const usage = await broker.usage(profile, { cacheOnly: true, why: 'wall-candidate' }); candidates.push(usage && { ...usage, planMultiplier }); }
        catch (error) { candidates.push({ id: profile.id, ready: false, error: error.code }); }
      }
      if (!unchanged()) return;
      // 跨出口的候选先实测出口；核对不过就换下一个候选，不记入 attempted（下次撞墙还能再试）。
      const unverified = [];
      const rankOf = id => { try { return Number(sharedRank(id)) || 0; } catch { return 0; } };
      const lowOf = c => {
        const spare = key => windowsForModel(c.usage, model).filter(w => w.key === key || (key === 'seven_day' && w.key.startsWith('seven_day_')))
          .map(w => w.value?.utilization).filter(Number.isFinite).map(u => 100 - u);
        const s5 = spare('five_hour'), s7 = spare('seven_day');
        return isLow({ spare5h: s5.length ? Math.min(...s5) : null, spare7d: s7.length ? Math.min(...s7) : null }) ? 1 : 0;
      };
      const selectTarget = tried => {
        const live = candidates.filter(Boolean), key = c => lowOf(c) * 1e6 + rankOf(c.id);
        // 先用派工 / 接力同一套选号（余量、在跑数、共享与降权；2026-12-03 与 m8 对齐），只在本处核对过登录、读数未耗尽的候选里挑。
        if (typeof pickAccount === 'function') {
          const usable = new Set(live.filter(c => c.ready === true && !tried.includes(c.id) && c.id !== activeId)
            .filter(c => { const r = quotaReading(c, model, now()); return r && !r.exhausted; }).map(c => c.id));
          if (usable.size) {
            try {
              const others = profiles().map(p => p.id).filter(id => !usable.has(id));
              const hit = pickAccount({ exclude: others, model });
              if (hit?.id && usable.has(hit.id)) return live.find(c => c.id === hit.id);
            } catch (error) { console.warn('[claude-switch] 统一选号失败，按原排序：' + error.message); }
          }
        }
        // 等级 = 共享等级 + 派活失败降级（2026-11-29），从低到高逐档挑；任何档都不排除（挂起的号已由 isRiskFlagged 跳过）。
        for (const tier of [...new Set(live.map(key))].sort((x, y) => x - y)) {
          const hit = selectQuotaAccount({ currentId: activeId, candidates: live.filter(c => key(c) === tier), attempted: tried, model, now: now() });
          if (hit) return hit;
        }
        return null;
      };
      let target = selectTarget(attempted);
      while (target) {
        try { await routeReady(account(activeId), account(target.id)); break; }
        catch (error) {
          console.warn(`[claude-switch] ${target.id} 未通过出口核对：${error.message}`);
          unverified.push(target.id);
          target = selectTarget([...attempted, ...unverified]);
        }
      }
      if (!unchanged()) return;
      if (!target) {
        record(session, { eventKey, phase: 'waiting', attempted, at: now() });
        publish(session.id, 'waiting', unverified.length
          ? '有额度的账号出口核对未通过，没有换号；保持当前会话，可稍后手动继续'
          : '没有已确认可用的账号；保持当前会话，可稍后手动继续');
        return;
      }
      const profile = account(target.id);
      const credentials = await broker.getCredentials(profile);
      if (!unchanged() || (structuredRelaunch && !readyToStop())) return;
      const intent = { eventKey, phase: structuredRelaunch ? 'relaunching' : 'switching',
        attempted, from: activeId, to: target.id, at: now() };
      record(session, intent);
      publishOwn('switching', `正在切换到${profile.label || '可用账号'}，保留当前上下文…`);
      const install = shouldInstall => installAccount({ home: session.claudeRuntimeHome, profile, credentials,
        scope: scopeFor(target.id), expectedGeneration: generation, shouldInstall });
      const accountPatch = marker => ({ claudeProfile: target.id, claudeProfileLabel: profile.label,
        claudeUsageScope: marker.scope, claudeAuthGeneration: marker.generation });
      if (structuredRelaunch) {
        committing.set(session.id, commit);
        try {
          const beforeResume = async () => {
            const marker = await install(() => true);
            const patch = accountPatch(marker);
            preSwitchNative.set(session.id, event.nativeSessionId);
            saveSession({ ...session, ...patch }, { dormantAccountPatch: patch });
            switched = { ...intent, phase: 'switched', generation: marker.generation };
            return patch;
          };
          const guard = ({ allowSuspended } = {}) => allowSuspended || unchanged();
          const reopened = await relaunchUnderNewAccount(session.id, guard, progressPublisher(session.id, 'switching'), beforeResume);
          nativeAfter = reopened.ccSessionId;
          record(reopened, switched);
        } catch (error) {
          if (!switched && error.notSwitched) {
            record(session, { ...intent, phase: 'cancelled' });
            publish(session.id, 'cancelled', error.message);
            return;
          }
          if (!switched && error.restartError === 'native-turn-unfinished') {
            record(session, { ...intent, eventKey: null, phase: 'waiting' });
            deferForBackground();
            return;
          }
          recordRelaunchFailure(session, switched || intent, error);
          publish(session.id, 'attention', error.message);
          switched = null;
        }
        return;
      }
      const marker = await install(() => {
        if (!unchanged()) return false;
        committing.set(session.id, commit);
        return true;
      });
      if (!marker) {
        record(session, { ...intent, phase: 'cancelled' });
        publish(session.id, 'cancelled', '检测到新消息或会话变化，已取消本次自动换号');
        return;
      }
      preSwitchNative.set(session.id, event.nativeSessionId);
      const updated = sessionManager.updateSessionMeta(session.id, accountPatch(marker));
      if (!updated) throw fail('CLAUDE_SESSION_CLOSED', '会话已经关闭，未自动继续');
      saveSession(updated); // Persist ownership before a continuation can leave the Hub.
      switched = { ...intent, phase: 'switched', generation: marker.generation };
      record(updated, switched);
      if (typeof relaunch === 'function') {
        try {
          publishOwn('switching', '账号已切换，正在新进程中重新打开会话…');
          nativeAfter = (await relaunchUnderNewAccount(session.id, () => true,
            progressPublisher(session.id, 'switching'))).ccSessionId;
        } catch (error) {
          recordRelaunchFailure(session, switched, error);
          publish(session.id, 'attention', error.message);
          switched = null;
        }
      }
    })();
    pending.set(session.id, transaction);
    try { await transaction; }
    catch (error) {
      const saved = readJson(fileFor(session), true);
      if (saved?.phase === 'switching') record(session, { ...saved, phase: 'attention' });
      publish(session.id, 'attention', error.message || '账号切换失败，请核对后继续');
      return;
    } finally {
      if (pending.get(session.id) === transaction) pending.delete(session.id);
      if (committing.get(session.id) === commit) committing.delete(session.id);
    }
    if (!switched) {
      // 只在界面上还是本次发出的进行中状态时补发（手动换号等已接手的不覆盖）。
      if (stillOwnStatus()) publish(session.id, 'cancelled', '检测到新消息或会话变化，已取消本次自动换号');
      return;
    }
    const canContinue = () => {
      const live = sessionManager.getSession(session.id);
      return !commit.userInput && eligible(live) && live.ccSessionId === nativeAfter && (manualEpoch.get(session.id) || 0) === epoch
        && ![...(admissions.get(session.id) || [])].some(lease => !lease.continuation)
        && live.claudeAuthGeneration === switched.generation;
    };
    if (!canContinue()) {
      publish(session.id, 'switched', '账号已切换；未追加自动继续');
      return;
    }
    // 会话已开出新回合 → 记「已由它续上」；否则自己发换号后的「继续」。最多等 3 轮。
    let lease = typeof claimContinue === 'function' ? claimContinue(session.id) : null;
    for (let i = 0; lease && !lease.ok && i < leaseWaits; i++) {
      const blockedBy = lease.by || null, label = lease.label || '另一条续跑通道';
      // 账号已换好、新进程已连上：这段等待不算换号进行中，用户此刻发的消息照常发出（Antigravity 复核 P1）。
      publish(session.id, 'switched', `账号已切换；${label}正在给它发消息，等它发完再看要不要继续`);
      const until = Number(lease.until) || 0;
      await sleep(Math.min(leaseWaitMs, Math.max(1000, (until > now() ? until - now() : 30_000) + 1000)));
      if (sessionManager.isAgentTurnActive?.(session.id)) {
        record(session, { ...switched, phase: 'continued', continuedBy: blockedBy });
        publish(session.id, 'continued', `账号已切换，${label}已让它接着做`);
        return;
      }
      if (!canContinue()) {
        publish(session.id, 'switched', '账号已切换；等待期间会话有了变化，未追加自动继续');
        return;
      }
      lease = claimContinue(session.id);
    }
    if (lease && !lease.ok) {
      record(session, { ...switched, phase: 'attention' });
      publish(session.id, 'attention', `账号已切换；${lease.label || '另一条续跑通道'}一直占着这个会话，没有自动继续，请核对`);
      return;
    }
    const release = () => { if (lease?.token && typeof releaseContinue === 'function') { try { releaseContinue(session.id, lease.token); } catch {} } };
    record(session, { ...switched, phase: 'sending' });
    const stillSending = () => {
      const current = readJson(fileFor(session), true);
      return current?.phase === 'sending' && current.eventKey === switched.eventKey
        && current.generation === switched.generation;
    };
    try {
      const receipt = await sendToPty(session.id, CONTINUE_AFTER_SWITCH, session.kind, {
        // A relaunched CLI is still starting: wait for its input box before typing.
        claudeAccountContinuation: true, requireReady: typeof relaunch === 'function', shouldSubmit: canContinue,
        clientSubmissionId: `claude-quota-${session.id}-${switched.generation}`,
      });
      const accepted = receipt?.ok === true && !receipt.notSent
        && (!receipt.sendStatus || receipt.sendStatus === 'ok')
        && (!receipt.status || ['accepted', 'ok'].includes(receipt.status));
      if (receipt?.notSent) release(); // 明确没写入：租约立即还（返工 1 第 5 条）
      if (!stillSending()) return;
      if (structuredRelaunch && receipt?.notSent) {
        record(session, switched);
        publish(session.id, 'switched', receipt.reason || '账号已切换；继续消息未发出，可手动继续');
      } else if (!accepted) {
        record(session, { ...switched, phase: 'attention' });
        publish(session.id, 'attention', receipt?.reason || '账号已切换，继续消息未获确认；请核对任务，不会自动重发');
      } else {
        record(session, { ...switched, phase: 'continued' });
        publish(session.id, 'continued', '账号已切换，已提交继续；正在等待 Claude 响应');
      }
    } catch (error) {
      if (error?.notSent) release();
      if (!stillSending()) return;
      if (structuredRelaunch && error?.notSent) {
        record(session, switched);
        publish(session.id, 'switched', '账号已切换；继续消息未发出，可手动继续');
        return;
      }
      record(session, { ...switched, phase: 'attention' });
      publish(session.id, 'attention', '账号已切换，继续消息未获确认；请核对任务，不会自动重发');
    }
  }
  return {
    setAutoSwitch,
    beforeSend, beginSubmission, onFailure, accountOptions, requestAccount,
    manages: id => committing.has(id) || !!managed(sessionManager.getSession(id)),
    // A status-line quota reading counts for the session's account only when it
    // comes from the current native process, under the current login generation.
    acceptsPassiveUsage({ sessionId, nativeSessionId, generation, scope }) {
      const session = sessionManager.getSession(sessionId);
      if (!session?.claudeRuntimeHome || !nativeSessionId || nativeSessionId !== session.ccSessionId) return false;
      if (Number(generation ?? -1) !== (session.claudeAuthGeneration || 0)) return false;
      if (scope && session.claudeUsageScope && scope !== session.claudeUsageScope) return false;
      return preSwitchNative.get(sessionId) !== nativeSessionId;
    },
    onPrompt(event) {
      event = { ...event, turnId: hookTurnKey(event) };
      const session = sessionManager.getSession(event.sessionId);
      if (managed(session) && session.ccSessionId === event.nativeSessionId) {
        deferredFailures.delete(event.sessionId);
        const saved = readJson(fileFor(session), true);
        const ownContinuation = saved?.phase === 'sending' && String(event.prompt || '').includes(CONTINUE_AFTER_SWITCH);
        // Raw backstage typing bypasses beforeSend, but the authoritative
        // UserPromptSubmit hook still cancels any older automatic action.
        if (!ownContinuation && event.afterSend !== true) cancelPendingAuto(event.sessionId);
        observedTurns.set(event.sessionId, { ...event, generation: session.claudeAuthGeneration || 0 });
        activeTurns.set(event.sessionId, { nativeSessionId: session.ccSessionId, active: true });
        // 结构化会话的「已接收」是消息发出后的异步回调：此刻请求可能已经带着令牌发出，再换令牌会作废这一轮，
        // 也会盖掉 beforeSend 记下的本轮起始令牌（Antigravity 第二轮复审 #1）。它一律先经 beforeSend，这里不再续期。
        if (event.afterSend === true) return;
        // Backstage typing bypasses beforeSend. The prompt hook waits for this
        // refresh before letting the CLI start its model request after an idle gap.
        return refresh(session, { quietSelf: true, reason: 'prompt' }).then(() => noteTurnToken(session.id))
          .catch(error => publish(session.id, 'attention', error.message));
      }
    },
    onCompleted(event) {
      event = { ...event, turnId: hookTurnKey(event) };
      notePtyWake(event);
      if (deferredFailures.get(event.sessionId)?.turn === event.turnId) deferredFailures.delete(event.sessionId);
      // 同一个号又正常答完一轮：额度已恢复（或那次墙不是号级的），记下的墙作废。
      if (event.status === 'completed') quotaWalls.delete(event.sessionId);
      else replayQuotaWall(event.sessionId);
      if (endTurn(event)) return;
      quietRefresh(event);
      const id = event.sessionId;
      const session = sessionManager.getSession(id);
      if (!eligible(session) || pending.has(id)) return;
      const saved = readJson(fileFor(session), true);
      const turn = observedTurns.get(id);
      if (!saved || event.nativeSessionId !== session.ccSessionId) return;
      const recovery = session.runtimeBackend === 'claude-stream-json' && ['attention', 'relaunch-failed'].includes(saved.phase);
      if (recovery) {
        if (event.status !== 'completed' || !event.turnId || event.nativeSessionId === preSwitchNative.get(id)
          || saved.eventKey === failureKey(event)) return;
      } else if (!turn
        || turn.nativeSessionId !== event.nativeSessionId || !(turn.at >= saved.at) || event.at < turn.at
        || !event.turnId || !turn.turnId || event.turnId !== turn.turnId
        || turn.generation !== (session.claudeAuthGeneration || 0)) return;
      backgroundWaits.delete(id);
      record(session, { ...saved, phase: 'completed', attempted: [] });
      publish(id, 'completed', '当前账号任务已完成，上下文继续保留');
    },
    start() {
      if (timer) return;
      watching = true;
      watchProfiles();
      timer = setInterval(() => {
        try { watchProfiles(); } catch (error) { console.warn('[claude-auth] 账号登录监视更新失败:', error?.message || error); }
        for (const session of sessionManager.getAllSessions()) {
          retryBackgroundWait(session);
          replayQuotaWall(session.id);
          if (!managed(session) || pending.has(session.id)) continue;
          // Transcript completion/abort also ends the turn when Stop is lost.
          // Do not let our older prompt marker or a stale UI keep idle tokens alive.
          const active = typeof sessionManager.isAgentTurnActive === 'function'
            ? sessionManager.isAgentTurnActive(session.id) === true : busy(session);
          if (active) {
            void refresh(session, { reason: 'live-turn' }).catch(error => publish(session.id, 'attention', error.message));
            continue;
          }
          // 引擎自己会开回合（后台命令/Monitor/子 Agent 未完、定时唤醒已排、引擎回合正在跑）：Hub 的提示钩子看不见这些回合，
          if (!selfWaking(session)) continue;
          void refresh(session, { quietSelf: true, reason: 'self-waking' })
            .catch(error => console.warn('[claude-auth] 引擎自启回合前续期未完成:', error?.message || error));
        }
      }, 30_000);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer); timer = null;
      watching = false;
      for (const id of [...watchers.keys()]) unwatch(id);
      for (const handle of syncTimers.values()) clearTimeout(handle);
      syncTimers.clear();
    },
    mirrorProfile,
    syncFromAccount,
    isSwitching(id) { return relaunching.has(id); },
    forget(id) { authContinued.delete(id); authHandled.delete(id); turnTokens.delete(id); cancelPendingAuto(id); restored.delete(id); observedTurns.delete(id); activeTurns.delete(id); manualRequests.delete(id); admissions.delete(id); deferredFailures.delete(id); quotaWalls.delete(id); preSwitchNative.delete(id); ptyWake.delete(id); },
  };
}

module.exports = { createClaudeAccountSwitch };
