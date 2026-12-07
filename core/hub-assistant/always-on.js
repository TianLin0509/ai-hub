'use strict';
//
// 根因（生产 logs/session-suspend.log，10-17 起）：通用的「闲置 30 分钟自动休眠」和「活跃会话超 15 个按最冷收起」
// 都没有放过前台助理，助理会话 83b5878e 被自动休眠 13 次、9807a58f 2 次；休眠后第一条消息要等 CLI 冷启动（实测送达 10.3 秒）。
//
// 本模块两件事，都由「助理常驻」开关控制（助理 ⋯ 菜单里，默认开）：
//   2. 看护心跳：每 20 秒查一次（只看进程在不在，不发消息、不花 token）。助理进程不在了就立刻在后台拉起，
//
// 上面两件事照旧；30 分钟没人用就停掉心跳、闸门放行，助理和普通会话一样按闲置规则休眠，不再一直占一个 Claude 进程（0.3–0.65 GB）。
const USER_REASONS = new Set(['user-suspend', 'user-close', 'user-bulk-idle', 'account-switch', 'restart']);
const USER_STOPPED = new Set(['user-suspend', 'user-close', 'user-bulk-idle']);
// 重启/换号是「先停旧进程、再恢复」两步，中间有一段会话不在的窗口：这段时间内看护不抢着恢复（审查 P1）。
const OPERATION_REASONS = new Set(['account-switch', 'restart']);
const OPERATION_GRACE_MS = 2 * 60_000;
// 拉起后要健康存活这么久才把失败次数清零；期间又退出就算一次失败、进入退避（审查 P2）。
const HEALTHY_RESET_MS = 3 * 60_000;
const BACKOFF_MS = [0, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
const DEFAULT_INTERVAL_MS = 20_000;
// 内存提示：常驻的代价是助理进程一直占内存。每 30 分钟量一次，超过 2.5 GB 每天最多提醒一次（不自动重启，免得打断对话）。
const MEMORY_CHECK_MS = 30 * 60_000;
const MEMORY_HINT_BYTES = 2.5 * 1024 ** 3;

function enabled(store) { return store?.get?.('alwaysOn') !== false; }
// 在用：开关开着、且最近 30 分钟有入口被用过。服务没有在用记录（旧调用方、单测桩）时按在用算，行为与改前一致。
function inUse(service, sources = null) {
  if (!service || !enabled(service.store)) return false;
  const usage = service.usage;
  if (!usage || typeof usage.active !== 'function') return true;
  try { return usage.active(sources); } catch { return true; }
}
function userStopped(meta) { return !!meta && meta.status === 'dormant' && USER_STOPPED.has(meta.suspendReason); }
function operationInFlight(meta, now) {
  return !!meta && meta.status === 'dormant' && OPERATION_REASONS.has(meta.suspendReason)
    && now - (Number(meta.suspendedAt) || 0) < OPERATION_GRACE_MS;
}

// 交给 SessionManager 的休眠闸门：返回拒绝理由（字符串）或 null（放行）。
// extraIds：同样常驻的固定席位（2026-11-28 起），也受「助理常驻」开关控制；助理服务未就绪时开关按默认开算。
function createSuspendGuard(getService, { extraIds = () => [], extraInUse = null } = {}) {
  return (sessionId, _info, options = {}) => {
    const service = getService();
    if (USER_REASONS.has(options.reason)) return null;
    if (!service || enabled(service.store)) {
      let extra = [];
      try { extra = extraIds() || []; } catch { extra = []; }
      if (extra.includes(sessionId)) {
        let busy = true;
        try { busy = !service || (typeof extraInUse === 'function' ? extraInUse() !== false : inUse(service)); } catch { busy = true; }
        return busy ? '助理常驻：常驻席位最近在用，不参与自动休眠' : null;
      }
    }
    if (!inUse(service)) return null;
    let ids = [];
    try { ids = service.assistantIds(); } catch { return null; }
    return ids.includes(sessionId) ? '助理常驻：前台助理最近在用，不参与自动休眠' : null;
  };
}

class AssistantKeepAlive {
  constructor(service, { intervalMs = DEFAULT_INTERVAL_MS, now = Date.now } = {}) {
    this.service = service; this.intervalMs = intervalMs; this.now = now;
    this.failures = 0; this.lastAttemptAt = 0; this.running = null; this.timer = null;
  }
  // 只在「在用」时挂心跳；闲置时 tick 自己摘掉定时器，入口再被用到由 wake() 重新挂上并立即查一次。
  start() {
    if (this.timer || this.intervalMs <= 0) return;
    if (!inUse(this.service)) return;
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    this.timer.unref?.();
  }
  // 已在心跳里就不额外查（手机回执等会频繁触发）；从闲置恢复时立即查一次，助理不在就马上拉起。
  wake() {
    if (this.intervalMs <= 0 || this.timer || !inUse(this.service)) return null;
    this.start();
    return this.tick();
  }
  async checkMemory(id) {
    const s = this.service, at = this.now();
    if (typeof s.deps.measureAssistantMemory !== 'function' || this.memoryBusy || at - (this.lastMemoryAt || 0) < MEMORY_CHECK_MS) return null;
    this.memoryBusy = true; this.lastMemoryAt = at;
    try {
      const m = await s.deps.measureAssistantMemory(id);
      if (!m || !(m.bytes > 0)) return null;
      const gb = Math.round(m.bytes / 1024 ** 3 * 10) / 10;
      if (m.bytes > MEMORY_HINT_BYTES) {
        s.timing({ step: 'memory-high', sessionId: id, gb, processes: m.processes });
        const day = new Date(at).toISOString().slice(0, 10);
        if (s.store.get('alwaysOnMemoryHintDay') !== day) {
          s.store.set('alwaysOnMemoryHintDay', day);
          s.watches?.addNotice?.({ id: 'assistant-memory-' + day, title: '助理内存偏高', kind: 'assistant-memory', label: '助理常驻',
            text: `助理进程现在占用约 ${gb} GB 内存（提示线 2.5 GB）。不影响使用；想释放可在助理 ⋯ 菜单点「新开助理」，换一个干净会话。` });
        }
      }
      return m;
    } catch (error) { console.warn('[assistant] keepalive memory', error.message); return null; }
    finally { this.memoryBusy = false; }
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
  // 不拉起的情形返回原因字符串，便于单测和排查；拉起时返回结果对象。
  async tick() {
    const s = this.service;
    if (this.running) return 'busy';
    if (!enabled(s.store)) { this.stop(); return 'disabled'; }
    if (!inUse(s)) { this.stop(); return 'idle'; }
    if (!s.ownsTimers()) return 'not-owner';
    if (s.switching || s.creating || s._leanRotating) return 'switching';
    const kind = s.activeKind();
    const id = require('./backends').bindings(s.store)[kind];
    if (!id) return 'no-assistant';
    if (s.deps.sessionOperationBusy?.(id)) return 'operation-busy';
    const at = this.now();
    if (s.deps.getSession(id)) {
      // CLI 进程被杀或崩溃时，Hub 会话和外层终端还在，只是退回了系统命令行：连续两次看到才算（约 40 秒内），按「重启会话」拉起。
      const exited = typeof s.deps.cliExited === 'function' && typeof s.deps.restartSession === 'function' && s.deps.cliExited(id);
      if (!exited) {
        this.exitHits = 0;
        if (this.failures && at - this.lastAttemptAt >= HEALTHY_RESET_MS) this.failures = 0;
        void this.checkMemory(id); return 'alive';
      }
      this.exitHits = (this.exitHits || 0) + 1;
      if (this.exitHits === 1) this.exitSeenAt = Date.now();
      if (this.exitHits < 2) return 'cli-exit-suspected';
      // 停进程前最后一刻再核一次（重启入口在登录核验之后调用）：仍是当前助理、仍退在命令行、没在跑、没有待发消息。
      const bound = () => require('./backends').bindings(s.store)[s.activeKind()] === id && s.activeKind() === kind && !s.switching && !s.creating && !s._leanRotating;
      // allowSuspended：旧进程已停、准备恢复前的那次复核——此时只核前台仍是这个助理（中途切了后端/换班就不恢复旧的）。
      // 判「后来又开工」看开工时刻是否晚于第一次看到退出：CLI 被杀在回合中途时旧的开工标记会一直留着，不能据此永远不拉；
      // 界面 status 会被命令行输出推成运行/等待，也不作数。真正决定性的是停进程那一刻仍退在命令行。
      const exitSeenAt = this.exitSeenAt || 0;
      const guard = ({ allowSuspended } = {}) => {
        let why = null;
        if (!bound()) why = 'binding-changed';
        else if (!allowSuspended) {
          if (!s.deps.getSession(id)) why = 'session-gone';
          else if ((Number(s.deps.turnStartedAt?.(id)) || 0) > exitSeenAt) why = 'new-turn-started';
          else if (s.deps.sessionOperationBusy?.(id)) why = 'operation-busy';
          else if (s.deps.hasPendingPrompt?.(id)) why = 'pending-prompt';
          else if (s.deps.cliExited(id) !== true) why = 'cli-back';
        }
        if (why) this.guardRefused = why;
        return !why;
      };
      return this.relaunch(id, 'restart', () => s.deps.restartSession(id, null, { guard }));
    }
    const meta = s.sessionMetadata(id);
    if (userStopped(meta)) return 'user-stopped';
    if (operationInFlight(meta, at)) return 'operation-busy';
    return this.relaunch(id, 'resume', async () => { s._ensureTrigger = 'keepalive'; try { return await s.ensureSession(); } finally { s._ensureTrigger = null; } });
  }
  async relaunch(id, how, run) {
    const s = this.service, at = this.now();
    if (this.failures && at - this.lastAttemptAt < BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)]) return 'backoff';
    this.lastAttemptAt = at; this.exitHits = 0;
    const started = Date.now();
    this.running = (async () => {
      let result;
      try {
        result = await run();
        // restartSession 成功时返回会话对象（没有 ok 字段）；守卫拦下时返回 notSwitched，不算失败也不记账。
        if (how === 'restart') result = result && result.ok !== false ? { ...result, ok: true } : (result || { ok: false, error: 'restart-failed' });
      } catch (error) { result = { ok: false, error: error.message }; }
      if (result?.notSwitched) { s.timing({ step: 'keepalive', how, ok: false, skipped: this.guardRefused || 'guard', sessionId: id }); this.guardRefused = null; return result; }
      // 失败次数只在「拉起后健康存活 3 分钟」时清零（见 tick）；拉起这一下本身一律记一次，短时间内反复退出就会进入退避。
      this.failures += 1;
      s.timing({ step: 'keepalive', how, ok: !!result?.ok, sessionId: id, attempt: this.failures, totalMs: Date.now() - started, ...(result?.ok ? {} : { error: String(result?.error || result?.message || '').slice(0, 200) }) });
      return result;
    })();
    try { return await this.running; } finally { this.running = null; }
  }
}

module.exports = { enabled, inUse, userStopped, operationInFlight, createSuspendGuard, AssistantKeepAlive, USER_REASONS, BACKOFF_MS, HEALTHY_RESET_MS, DEFAULT_INTERVAL_MS };
