'use strict';
// Antigravity 结构化（`agy acp`）按桶后台预热池（2026-12-02 实测选型 + Round 1 安全加固）：
// - `agy acp` 在 `initialize` 时仅启动 RPC 循环，真正的冷启瓶颈（boot.go：内置 language server、
//   reconcile_summaries、loadCodeAssist、fetchAvailableModels、Mendel）在首个 session/* 请求时才触发（4–35s）。
// - 实测 `session/load` 一个全零不存在 UUID 会完整触发 boot.go 并在查找会话时立刻返回 Session not found，
//   既跳过后续 session/new 的全部冷启（降到 ~0.7–2.1s），又不在 conversations/ 与 brain/ 残留任何空会话文件（0 KB 垃圾）。
// - 身份隔离（P0 双层防线）：
//   1. 热备进程启动前彻底剥离每会话专属变量（CLAUDE_HUB_SESSION_ID / AI_HUB_SESSION_ID / CLAUDE_HUB_TEAM_TOKEN /
//      AI_HUB_ANTIGRAVITY_EVENTS_FILE / AI_HUB_ANTIGRAVITY_SESSION_ID），只挂独占槽位路径 AI_HUB_SESSION_IDENTITY_FILE
//      （预热期间文件不存在）；新会话认领移交前才原子写入该会话专属身份，进程断开/关闭/失效时立即删除；
//   2. 带自定义 extraEnv 或 purpose==='writing' 的会话直接绕过预热池走独立冷启；
//   3. 分桶键纳入 profileId / permissionPolicy / home / proxy / NO_PROXY / NODE_EXTRA_CA_CERTS / Hub 实例信息 / 凭据指纹。
// - 专线与退出安全：
//   - pendingClaims 持续追踪已认领但仍在 warming 的条目，invalidate / disposeAll 同步清零不留孤儿；
//   - 专线失效通知自动阻断该代理的在途交接与再补池，直到下次专线验通才恢复；
//   - 关停期通过 defaultPoolShuttingDown 锁阻止滞后会话复活新预热进程。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { AcpClient } = require('../main/acp-client');
const { isAuthError } = require('./acp-session');
const profiles = require('./antigravity-subscription-profiles');

const PREWARM_NIL_SESSION_ID = '00000000-0000-0000-0000-000000000000';
const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REPLENISH_DELAY_MS = 300;
const DEFAULT_FAIL_BACKOFF_MS = 30 * 1000;
const DEFAULT_MAX_BUCKETS = 2;

const SESSION_IDENTITY_ENV_RE = /^(?:CLAUDE_HUB_SESSION_ID|AI_HUB_SESSION_ID|CLAUDE_HUB_TEAM_TOKEN|AI_HUB_ANTIGRAVITY_EVENTS_FILE|AI_HUB_ANTIGRAVITY_SESSION_ID|AI_HUB_SESSION_IDENTITY_FILE)$/i;
const SESSION_NOT_FOUND_RE = /session not found|trajectory\b[^\n]*\bnot found|conversation\b[^\n]*\bnot found|not found in any store|does not exist|no such (?:session|conversation|trajectory)|unknown session/i;
const PREWARM_HARD_ERROR_RE = /database is locked|sqlite_busy|\bdb busy\b|busy_timeout|timed?\s*out|econnrefused|econnreset|enotfound|proxy|network|eligibility|region|unavailable|rate\s*limit|quota/i;

function normPath(value) {
  if (!value) return '';
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function authFingerprintFor(profileId, home) {
  if (!profileId || profileId === 'default') return 'keyring';
  if (!home) return 'no-home';
  const file = profiles.tokenFile({ id: profileId, home });
  if (!file) return 'keyring';
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return 'invalid-token';
    return profiles.credentialIdentity(fs.readFileSync(file));
  } catch (error) {
    return error?.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

function resolveWarmCwd(spec) {
  for (const candidate of [spec?.warmCwd, spec?.home, spec?.cwd, os.tmpdir()]) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return path.resolve(candidate);
    } catch {}
  }
  return os.tmpdir();
}

function resolveIdentityDir(spec = {}) {
  const env = spec?.launch?.env || {};
  const base = spec.dataDir || env.CLAUDE_HUB_DATA_DIR || (spec.storeDir ? path.dirname(spec.storeDir) : '') || os.tmpdir();
  return path.join(path.resolve(String(base)), 'agy-acp-identity');
}

function stripSessionIdentityEnv(env = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (SESSION_IDENTITY_ENV_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function extractSessionIdentity(env = {}, explicit = null) {
  if (explicit && typeof explicit === 'object') {
    return {
      sessionId: explicit.sessionId || null,
      teamToken: explicit.teamToken || null,
      port: explicit.port ? Number(explicit.port) : null,
      token: explicit.token || null,
      antigravityEventsFile: explicit.antigravityEventsFile || null,
      antigravitySessionId: explicit.antigravitySessionId || null,
    };
  }
  return {
    sessionId: env.CLAUDE_HUB_SESSION_ID || env.AI_HUB_SESSION_ID || null,
    teamToken: env.CLAUDE_HUB_TEAM_TOKEN || null,
    port: env.CLAUDE_HUB_PORT ? Number(env.CLAUDE_HUB_PORT) : null,
    token: env.CLAUDE_HUB_TOKEN || null,
    antigravityEventsFile: env.AI_HUB_ANTIGRAVITY_EVENTS_FILE || null,
    antigravitySessionId: env.AI_HUB_ANTIGRAVITY_SESSION_ID || null,
  };
}

function writeIdentityAtomic(identityFile, identity) {
  if (!identityFile) return;
  const dir = path.dirname(identityFile);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${identityFile}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const body = JSON.stringify(identity || {}, null, 0) + '\n';
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, identityFile);
}

function removeIdentityFile(identityFile) {
  if (!identityFile) return;
  try { fs.unlinkSync(identityFile); } catch {}
}

function isExpectedPrewarmNotFoundError(error) {
  if (!error || error.uncertain || isAuthError(error)) return false;
  const combined = `${error.message || ''}\n${error.details || ''}`;
  if (PREWARM_HARD_ERROR_RE.test(combined)) return false;
  return SESSION_NOT_FOUND_RE.test(combined);
}

function bucketInfo(spec = {}) {
  const launch = spec.launch || {};
  const env = launch.env || {};
  const profileId = String(spec.profileId || env.AI_HUB_ANTIGRAVITY_PROFILE || 'default');
  const permissionPolicy = spec.permissionPolicy === 'bypass' ? 'bypass' : 'ask';
  const home = normPath(env.AI_HUB_ANTIGRAVITY_HOME || env.USERPROFILE || env.HOME || spec.home || '');
  const proxy = String(env.AI_HUB_ANTIGRAVITY_PROXY || env.HTTPS_PROXY || env.HTTP_PROXY || '').trim();
  const noProxy = String(env.NO_PROXY || env.no_proxy || '').trim();
  const extraCaCerts = String(env.NODE_EXTRA_CA_CERTS || '').trim();
  const hubDataDir = normPath(spec.dataDir || env.CLAUDE_HUB_DATA_DIR || (spec.storeDir ? path.dirname(spec.storeDir) : ''));
  const hubPort = String(env.CLAUDE_HUB_PORT || '').trim();
  const hubToken = String(env.CLAUDE_HUB_TOKEN || '').trim();
  const hubCli = String(env.CLAUDE_HUB_CLI || '').trim();
  const memberGuard = String(env.AI_HUB_MEMBER_GUARD || '').trim();
  const memberGuardDir = normPath(env.AI_HUB_MEMBER_GUARD_DIR || '');
  const command = String(launch.command || '');
  const args = Array.isArray(launch.args) ? launch.args.map(String) : [];
  const authFingerprint = spec.authFingerprint ?? authFingerprintFor(profileId, env.AI_HUB_ANTIGRAVITY_HOME || spec.home || env.USERPROFILE || env.HOME || '');
  const raw = JSON.stringify([
    profileId, permissionPolicy, home, proxy, noProxy, extraCaCerts,
    hubDataDir, hubPort, hubToken, hubCli, memberGuard, memberGuardDir,
    command, args, authFingerprint,
  ]);
  const key = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return { key, profileId, permissionPolicy, home, proxy, memberGuard, authFingerprint };
}

function alivePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function killPidTreeSync(pid) {
  if (!alivePid(pid)) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 3000 }); } catch {}
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}

class AgyAcpPool {
  constructor(options = {}) {
    this.idleTtlMs = Number(options.idleTtlMs) > 0 ? Number(options.idleTtlMs) : DEFAULT_IDLE_TTL_MS;
    this.replenishDelayMs = Number(options.replenishDelayMs) >= 0 ? Number(options.replenishDelayMs) : DEFAULT_REPLENISH_DELAY_MS;
    this.failBackoffMs = Number(options.failBackoffMs) >= 0 ? Number(options.failBackoffMs) : DEFAULT_FAIL_BACKOFF_MS;
    this.maxBuckets = Number(options.maxBuckets) > 0 ? Number(options.maxBuckets) : DEFAULT_MAX_BUCKETS;
    this.now = options.now || Date.now;
    this.clientFactory = options.clientFactory || null;
    this.logger = options.logger || console;
    this.entries = new Map();         // key -> entry
    this.pendingClaims = new Set();   // 已认领但仍在 await warmPromise / 交接中的 entry
    this.replenishTimers = new Map(); // key -> { timer, profileId, proxy, permissionPolicy }
    this.authBlocked = new Map();     // key -> { authFingerprint, profileId, proxy, permissionPolicy }
    this.failBackoff = new Map();     // key -> { until, profileId, proxy, permissionPolicy }
    this.blockedProxies = new Set();  // 专线验活失败的代理：禁止交接与再补池，直到下次验通才恢复
    this.paused = false;
    this.disposed = false;
    this.stats = { hitsReady: 0, hitsWarming: 0, misses: 0, warmed: 0, warmErrors: 0, evicted: 0, expired: 0, invalidated: 0 };
  }

  size() { return this.entries.size; }
  pendingClaimCount() { return this.pendingClaims.size; }

  snapshot() {
    return [...this.entries.values()].map(e => ({
      key: e.key,
      profileId: e.profileId,
      permissionPolicy: e.permissionPolicy,
      proxy: e.proxy,
      state: e.state,
      pid: e.client?.proc?.pid || null,
      identityFile: e.identityFile,
      createdAt: e.createdAt,
      readyAt: e.readyAt,
    }));
  }

  _clearReplenishTimer(key) {
    const item = this.replenishTimers.get(key);
    if (item) { clearTimeout(item.timer); this.replenishTimers.delete(key); }
  }

  _detachPoolHandlers(entry) {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    if (entry.onDisconnect && entry.client) {
      entry.client.off('disconnect', entry.onDisconnect);
      entry.onDisconnect = null;
    }
  }

  _disposeEntry(entry, reason = 'dispose') {
    if (!entry || entry.disposed) return;
    entry.disposed = true;
    entry.state = 'dead';
    this._detachPoolHandlers(entry);
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    removeIdentityFile(entry.identityFile);
    try { entry.client?.close(); } catch {}
    if (reason === 'evicted') this.stats.evicted++;
    else if (reason === 'expired') this.stats.expired++;
    else if (reason === 'invalidated') this.stats.invalidated++;
  }

  _evictIfFull(keepKey) {
    while (this.entries.size >= this.maxBuckets) {
      let oldest = null;
      for (const entry of this.entries.values()) {
        if (entry.key === keepKey) continue;
        if (!oldest || (entry.readyAt || entry.createdAt) < (oldest.readyAt || oldest.createdAt)) oldest = entry;
      }
      if (!oldest) break;
      this._disposeEntry(oldest, 'evicted');
    }
  }

  // 清除同一账号+权限档+受护域下指纹已经过时（换专线/改代理/重登录/改目录/改 Hub 实例）的陈旧预热进程。
  _evictStaleForBucket(info) {
    for (const entry of [...this.entries.values()]) {
      if (entry.key !== info.key
          && entry.profileId === info.profileId
          && entry.permissionPolicy === info.permissionPolicy
          && (entry.memberGuard || '') === (info.memberGuard || '')) {
        this._clearReplenishTimer(entry.key);
        this._disposeEntry(entry, 'invalidated');
      }
    }
  }

  isProxyBlocked(proxy) {
    const p = String(proxy || '').trim();
    return !!(p && this.blockedProxies.has(p));
  }

  pause(reason = 'paused') {
    this.paused = true;
    return this.invalidate({ reason });
  }

  resume() {
    if (this.disposed) return;
    this.paused = false;
  }

  markProxyBlocked(proxy, reason = 'exit-check-failed') {
    const p = String(proxy || '').trim();
    if (!p) return 0;
    this.blockedProxies.add(p);
    return this.invalidate({ proxy: p, reason });
  }

  clearProxyBlocked(proxy) {
    const p = String(proxy || '').trim();
    if (!p) return false;
    return this.blockedProxies.delete(p);
  }

  warm(spec) {
    if (this.disposed || this.paused || spec?.poolBypass || !spec?.launch?.command) return null;
    const info = bucketInfo(spec);
    if (info.proxy && this.blockedProxies.has(info.proxy)) return null;
    this._evictStaleForBucket(info);
    const existing = this.entries.get(info.key);
    if (existing && !existing.disposed && !existing.client?.closed) return existing.warmPromise;
    if (this.authBlocked.get(info.key)?.authFingerprint === info.authFingerprint) return null;
    const backoff = this.failBackoff.get(info.key);
    if (backoff && backoff.until > this.now()) return null;

    this._evictIfFull(info.key);
    const warmCwd = resolveWarmCwd(spec);
    const identityFile = path.join(resolveIdentityDir(spec), randomUUID() + '.json');
    // P0 双层防线：彻底剥离上一会话的所有专属身份环境变量，只给热备进程分配尚未创建的独占身份文件路径。
    const warmEnv = stripSessionIdentityEnv(spec.launch.env || {});
    warmEnv.AI_HUB_SESSION_IDENTITY_FILE = identityFile;
    const launch = { ...spec.launch, cwd: warmCwd, env: warmEnv };
    const client = this.clientFactory
      ? this.clientFactory(launch, info)
      : new AcpClient({ ...launch, capabilities: { elicitation: { form: {} } } });

    const entry = {
      ...info,
      client,
      initialized: null,
      identityFile,
      state: 'warming',
      createdAt: this.now(),
      readyAt: null,
      idleTimer: null,
      claimed: false,
      invalidated: false,
      disposed: false,
      onDisconnect: null,
      warmPromise: null,
    };

    entry.onDisconnect = () => {
      if (!entry.claimed) this._disposeEntry(entry, 'disconnect');
    };
    client.once('disconnect', entry.onDisconnect);
    this.entries.set(info.key, entry);

    entry.warmPromise = (async () => {
      try {
        const initialized = await client.start();
        if (entry.disposed || entry.invalidated || client.closed || this.disposed) throw new Error('预热连接已取消');
        entry.initialized = initialized;
        const caps = initialized?.agentCapabilities || {};
        if (caps.loadSession || caps.sessionCapabilities?.load) {
          try {
            const unexpected = await client.request('session/load', {
              sessionId: PREWARM_NIL_SESSION_ID,
              cwd: warmCwd,
              mcpServers: [],
            }, launch.timeoutMs);
            if (unexpected?.sessionId && caps.sessionCapabilities?.close && !client.closed) {
              await client.request('session/close', { sessionId: unexpected.sessionId }, 5000).catch(() => {});
            }
          } catch (error) {
            if (entry.disposed || entry.invalidated || client.closed || this.disposed) throw error;
            if (isAuthError(error)) {
              this.authBlocked.set(info.key, {
                authFingerprint: info.authFingerprint,
                profileId: info.profileId,
                proxy: info.proxy,
                permissionPolicy: info.permissionPolicy,
              });
              throw error;
            }
            // P2 严格判据：只有明确的「占位会话不存在」业务拒绝才判热身就绪；
            // DB busy / database is locked / 网络代理异常等一律判热身失败并进 backoff。
            if (!isExpectedPrewarmNotFoundError(error)) throw error;
          }
        }
        if (entry.disposed || entry.invalidated || client.closed || this.disposed || this.paused || (info.proxy && this.blockedProxies.has(info.proxy))) {
          throw new Error('预热连接已失效');
        }
        entry.state = 'ready';
        entry.readyAt = this.now();
        this.failBackoff.delete(info.key);
        this.stats.warmed++;
        if (!entry.claimed) {
          entry.idleTimer = setTimeout(() => {
            if (!entry.claimed) this._disposeEntry(entry, 'expired');
          }, this.idleTtlMs);
          entry.idleTimer.unref?.();
        }
        return entry;
      } catch (error) {
        this.stats.warmErrors++;
        if (!isAuthError(error) && !this.disposed && !entry.disposed && !entry.invalidated) {
          this.failBackoff.set(info.key, {
            until: this.now() + this.failBackoffMs,
            profileId: info.profileId,
            proxy: info.proxy,
            permissionPolicy: info.permissionPolicy,
          });
        }
        if (!entry.claimed) this._disposeEntry(entry, 'error');
        return null;
      }
    })();

    return entry.warmPromise;
  }

  async acquire(spec, { isCancelled } = {}) {
    if (this.disposed || this.paused || spec?.poolBypass || !spec?.launch?.command) { this.stats.misses++; return null; }
    const info = bucketInfo(spec);
    if (info.proxy && this.blockedProxies.has(info.proxy)) { this.stats.misses++; return null; }
    this._evictStaleForBucket(info);
    const entry = this.entries.get(info.key);
    if (!entry || entry.disposed || entry.invalidated || entry.client?.closed) {
      if (entry) this._disposeEntry(entry, 'dead');
      this.stats.misses++;
      return null;
    }

    // 独占认领并加入 pendingClaims：确保 await warmPromise 期间也能被 invalidate / disposeAll 追踪并清理。
    this.entries.delete(info.key);
    entry.claimed = true;
    this._detachPoolHandlers(entry);
    this.pendingClaims.add(entry);

    const abortClaim = () => {
      removeIdentityFile(entry.identityFile);
      try { entry.client?.close(); } catch {}
      return null;
    };

    try {
      let fromPool = 'ready';
      let waitedMs = 0;
      if (entry.state !== 'ready') {
        fromPool = 'warming';
        const waitStart = this.now();
        const ready = await entry.warmPromise;
        waitedMs = Math.max(0, this.now() - waitStart);
        if (!ready) {
          this.stats.misses++;
          return abortClaim();
        }
      }

      if (entry.disposed || entry.invalidated || this.disposed || this.paused
          || (info.proxy && this.blockedProxies.has(info.proxy))
          || isCancelled?.() || entry.client.closed) {
        this.stats.misses++;
        return abortClaim();
      }

      // 移交前最后一刻原子写入当前会话专属身份文件，并在进程断开时自动清理。
      const identity = extractSessionIdentity(spec.launch?.env || {}, spec.identity);
      try {
        writeIdentityAtomic(entry.identityFile, identity);
      } catch {
        this.stats.misses++;
        return abortClaim();
      }

      let cleaned = false;
      const cleanupIdentity = () => {
        if (cleaned) return;
        cleaned = true;
        removeIdentityFile(entry.identityFile);
      };
      entry.client.once('disconnect', cleanupIdentity);

      if (fromPool === 'ready') this.stats.hitsReady++;
      else this.stats.hitsWarming++;
      return {
        client: entry.client,
        initialized: entry.initialized,
        fromPool,
        waitedMs,
        identityFile: entry.identityFile,
        cleanupIdentity,
      };
    } finally {
      this.pendingClaims.delete(entry);
    }
  }

  scheduleReplenish(spec, { delayMs = this.replenishDelayMs } = {}) {
    if (this.disposed || this.paused || spec?.poolBypass || !spec?.launch?.command) return false;
    const info = bucketInfo(spec);
    if (info.proxy && this.blockedProxies.has(info.proxy)) return false;
    this._evictStaleForBucket(info);
    const existing = this.entries.get(info.key);
    if (existing && !existing.disposed && !existing.client?.closed) return false;
    if (this.replenishTimers.has(info.key)) return false;
    if (this.authBlocked.get(info.key)?.authFingerprint === info.authFingerprint) return false;
    const backoff = this.failBackoff.get(info.key);
    if (backoff && backoff.until > this.now()) return false;

    const trigger = () => {
      this.replenishTimers.delete(info.key);
      if (this.disposed || this.paused) return;
      void this.warm(spec);
    };
    if (delayMs <= 0) {
      trigger();
      return true;
    }
    const timer = setTimeout(trigger, delayMs);
    timer.unref?.();
    this.replenishTimers.set(info.key, {
      timer,
      profileId: info.profileId,
      proxy: info.proxy,
      permissionPolicy: info.permissionPolicy,
    });
    return true;
  }

  invalidate({ profileId, proxy, permissionPolicy, reason = 'invalidated' } = {}) {
    const match = (item) => {
      if (profileId && item.profileId !== profileId) return false;
      if (proxy && item.proxy !== proxy) return false;
      if (permissionPolicy && item.permissionPolicy !== permissionPolicy) return false;
      return true;
    };
    let count = 0;
    for (const [key, item] of [...this.replenishTimers.entries()]) {
      if (!match(item)) continue;
      clearTimeout(item.timer);
      this.replenishTimers.delete(key);
      this.authBlocked.delete(key);
      this.failBackoff.delete(key);
    }
    for (const entry of [...this.entries.values()]) {
      if (!match(entry)) continue;
      entry.invalidated = true;
      this._clearReplenishTimer(entry.key);
      this.authBlocked.delete(entry.key);
      this.failBackoff.delete(entry.key);
      this._disposeEntry(entry, 'invalidated');
      count++;
    }
    for (const entry of [...this.pendingClaims]) {
      if (!match(entry)) continue;
      entry.invalidated = true;
      this._disposeEntry(entry, 'invalidated');
      count++;
    }
    for (const [key, item] of [...this.authBlocked.entries()]) {
      if (match(item)) this.authBlocked.delete(key);
    }
    for (const [key, item] of [...this.failBackoff.entries()]) {
      if (match(item)) this.failBackoff.delete(key);
    }
    if (!profileId && !proxy && !permissionPolicy) {
      this.authBlocked.clear();
      this.failBackoff.clear();
    }
    if (count > 0) this.logger?.log?.(`[agy-acp-pool] invalidated ${count} warm process(es) (${reason})`);
    return count;
  }

  disposeAll({ sync = false, waitTimeoutMs = 3000 } = {}) {
    this.disposed = true;
    for (const item of this.replenishTimers.values()) clearTimeout(item.timer);
    this.replenishTimers.clear();
    const pidSet = new Set();
    const allEntries = [...this.entries.values(), ...this.pendingClaims];
    for (const entry of allEntries) {
      entry.invalidated = true;
      const pid = entry.client?.proc?.pid;
      if (Number.isInteger(pid) && pid > 0) pidSet.add(pid);
      this._disposeEntry(entry, 'dispose');
    }
    this.entries.clear();
    this.pendingClaims.clear();
    this.authBlocked.clear();
    this.failBackoff.clear();
    this.blockedProxies.clear();
    const pids = [...pidSet];
    if (sync) {
      for (const pid of pids) killPidTreeSync(pid);
      return { disposed: pids.length, pids };
    }
    return (async () => {
      if (!pids.length) return { disposed: 0, pids: [] };
      const deadline = Date.now() + waitTimeoutMs;
      while (pids.some(alivePid) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      for (const pid of pids) if (alivePid(pid)) killPidTreeSync(pid);
      return { disposed: pids.length, pids };
    })();
  }
}

let defaultPool = null;
let defaultPoolShuttingDown = false;
let exitUnsubscribe = null;
let exitValidatedUnsubscribe = null;

function getDefaultPool() {
  if (defaultPoolShuttingDown) return null;
  if (!defaultPool || defaultPool.disposed) {
    defaultPool = new AgyAcpPool();
    if (!exitUnsubscribe) {
      try {
        const exitNet = require('./antigravity-exit');
        exitUnsubscribe = exitNet.onInvalidate((network) => {
          if (defaultPool && !defaultPool.disposed && network?.proxy) {
            defaultPool.markProxyBlocked(network.proxy, 'exit-check-failed');
          }
        });
        exitValidatedUnsubscribe = exitNet.onValidated((network) => {
          if (defaultPool && !defaultPool.disposed && network?.proxy) {
            defaultPool.clearProxyBlocked(network.proxy);
          }
        });
      } catch {}
    }
  }
  return defaultPool;
}

function beginDefaultPoolShutdown(reason = 'shutdown') {
  defaultPoolShuttingDown = true;
  if (!defaultPool) return 0;
  return defaultPool.pause(reason);
}

function resumeDefaultPool() {
  defaultPoolShuttingDown = false;
  defaultPool?.resume();
}

function invalidateDefaultPool(filter = {}) {
  if (!defaultPool) return 0;
  return defaultPool.invalidate(filter);
}

function disposeDefaultPool(options = {}) {
  defaultPoolShuttingDown = options.resetShutdown === true ? false : true;
  const pool = defaultPool;
  defaultPool = null;
  if (!pool) return options.sync ? { disposed: 0, pids: [] } : Promise.resolve({ disposed: 0, pids: [] });
  return pool.disposeAll(options);
}

function resetDefaultPoolForTest() {
  const pool = defaultPool;
  defaultPool = null;
  defaultPoolShuttingDown = false;
  if (pool) return pool.disposeAll({ sync: true });
  return { disposed: 0, pids: [] };
}

module.exports = {
  AgyAcpPool,
  PREWARM_NIL_SESSION_ID,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_REPLENISH_DELAY_MS,
  DEFAULT_FAIL_BACKOFF_MS,
  DEFAULT_MAX_BUCKETS,
  SESSION_IDENTITY_ENV_RE,
  stripSessionIdentityEnv,
  extractSessionIdentity,
  isExpectedPrewarmNotFoundError,
  bucketInfo,
  getDefaultPool,
  beginDefaultPoolShutdown,
  resumeDefaultPool,
  invalidateDefaultPool,
  disposeDefaultPool,
  resetDefaultPoolForTest,
};
