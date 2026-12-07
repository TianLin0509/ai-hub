'use strict';
//
// 设计：docs/design/structured-primary-pty-fallback.md（含修订 1、修订 2）。
//
//   active(structured|pty) --takeover(to)--> handing-off --ok--> active(to)
//                                        \--fail--> active(from)；from 已死且拉不起来则 failed
//
// 冷接 10 步：冻结输入 → (用户主动时)interrupt → 停来源并核实进程树退出 → 读记录尾部标「结果不明」
//   → fence+1 → 启动目标（同一原生 id）→ prelude 处理遮挡 → ready → 核对并放行待发箱 → 解冻。
// 热接（只有 Codex，adapter.hotAttach=true）：来源不停，fence 交给 pty-attached 后启动 TUI 挂上去；
//   挂接期间卡片与群聊提交全部进待发箱；detach 结束 TUI，远端回合还在跑就等它收尾，再放行待发箱。
// 「结果不明」是阻塞态：确认前禁止一切自动提交（待发箱放行、群聊 / 组队投递、兜底后的续发）。
//
// 每一步都发 'channel-state' 事件并写 <HubData>/diagnostics/channel-handoff.jsonl。
// 本文件不 require session-manager：宿主能力经构造参数 host 注入。
const fs = require('fs');
const path = require('path');
const { appendRotating } = require('../log-rotate.js');
const { EventEmitter } = require('events');
const { AsyncLocalStorage } = require('async_hooks');
const callerHint = () => String(new Error().stack || '').split('\n').slice(3, 9)
  .map(l => l.trim().replace(/^at /, '').replace(/\(?[A-Za-z]:[\\/][^()]*[\\/]([^\\/()]+:\d+)(?::\d+)?\)?$/, '($1)')).join(' < ');   // 不打本机全路径（含无括号的匿名帧）
// 负责人 #1384（真机 e-takeover 实证）：放行待发箱时 Hub 自己往终端写的粘贴 / 回车 / Esc 也走 writeToSession，
// 被下面「重放期间拒收原始按键」的闸门一并挡掉，接管投递 0/N。放行投递包在这个上下文里，闸门只放它，用户按键照旧挡。
const hubDeliveries = new AsyncLocalStorage();
const { Outbox, MAX_REPLAYS } = require('./outbox');
const { FallbackPolicy } = require('./fallback-policy');
const { ChannelLease } = require('./channel-lease');
const registry = require('./registry');

const COLD_STEPS = 10;
const HOT_STEPS = 3;
// m9 实测：带工具的结构化进程停下最长约 17 秒（机器满载时列进程表 1.5–4 秒），9 秒上限偏紧。
const STOP_TIMEOUT_MS = 15000;
// 修订 6 K6：交接总时限。Claude / Antigravity 冷接 20 秒，Codex 热接 10 秒、冷接 30 秒；超时回到来源，入口保留。
// 负责人 #723：Claude 冷接放宽到 30 秒（m9 实测带工具停止最长约 17 秒，20 秒只剩约 3 秒给启动）。
// 负责人 #1850：Claude 冷接去终端的就绪等待改为「60 秒无任何输出才回滚」，总时限放到 95 秒（一直在输出时最多等 90 秒）。
// 去结构化时仍按适配器声明的结构化就绪时限（agy acp 冷启动正常 25–30 秒）。到点不再停在 failed / 说不清：
// 去终端时终端进程起来了就算可用（就绪没认出来也不回滚）；其余一律粗暴收口——结束本会话全部子进程树，同一原生 id 用终端冷启动。
const HANDOFF_BUDGET_MS = Object.freeze({ cold: 20000, coldClaude: 20000, coldCodex: 20000, coldGeminiPty: 30000, hot: 10000 });
const ROLLBACK_START_MS = 20000;
// 看门狗：任何原因停在「交接中」超过（总时限 + 这段余量）就强制用终端收口；强制出口本身各步都有上限。
const WATCHDOG_GRACE_MS = 25000;
const FORCE_STOP_MS = 5000;
// 直接切换：结束旧进程后最多等这么久确认它们都退出；「已中断当前回合」提示在状态行停留的时间。
const DIRECT_EXIT_WAIT_MS = 5000;
const DIRECT_NOTICE_MS = 15000;
const DIRECT_LOCK_WAIT_MS = 3000;
const DIRECT_QUICK_EXIT_MS = 1000;
const DIRECT_READY_MS = 8000;
const CONTINUE_INTERRUPTED_TEXT = '继续刚才被中断的工作。';
const STOP_SETTLE_AFTER_TIMEOUT_MS = 2000;
// 修订 6 K2：回合进行中的接管 / 交回默认登记延后，回合结束后再冷接；这里是轮询回合状态的间隔。
const DEFER_POLL_MS = 500;
// 修订 6 K4：Codex 挂在终端时，终端连续 5 分钟没有按键、也没有终端发起的回合 → 自动归还卡片并发出排队的话。
// （Codex 热附着：结束 TUI 客户端）。只切视图永远不收终端、不打断回合。
const TERMINAL_KEEP_MS = 3 * 60 * 1000;
const TERMINAL_KEEP_CHECK_MS = 10 * 1000;
// AI 消息等终端这一轮结束再按全自动重开：等满这么久只提示，不强开、不停终端（W-E，负责人 #1902/#1904）。
const AI_RELAUNCH_NOTICE_MS = 10 * 60 * 1000;
const PRELUDE_TRIES = 3;
// 本人的话标成没确认后，隔这几段时间再按会话记录核一次，对上了就静默确认、卡片消失。
const UNSURE_RECHECK_MS = Object.freeze([5000, 30000, 120000]);
// 旧版本留下、超过这么久的 AI 消息不再补发（对方早已往下走了），静默了结、记日志。
const AI_STALE_MS = 30 * 60 * 1000;
const QUIET_NOTE_MS = 2 * 60 * 1000;
const AGENT_NAMES = Object.freeze({ claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', agy: 'Antigravity' });
const PRELUDE_GAP_MS = 500;
const PRELUDE_POLL_MS = 250;
// ready-soft 之后后台再等就绪的上限：认不出就留在待发箱、回卡片时发（负责人 #242）
const SOFT_READY_HOLD_MS = 60000;
const SOFT_READY_RECHECK_MS = 10000;
const SOFT_READY_PROBE_MS = 5000;
const PRELUDE_AFTER_READY_MS = 2000;
const ETA_SEC = { cold: 2, hot: 3 };
const EXPECTED_RESTART_MS = 90 * 1000;
const OUTPUT_EMIT_GAP_MS = 2000;
const SETTLE_MS = 3000;
const STEP_NAMES = ['', '冻结输入', '中断当前回合', '停止来源通道', '核对会话记录', '取得写权',
  '启动目标通道', '处理启动提示', '等待就绪', '核对待发消息', '恢复输入'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
// 修订 5 B8：只读工具停在半路不算「结果不明」——判断只在 ./tool-readonly.js 一处（三家共用）。
const { isReadOnlyTool } = require('./tool-readonly');
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message), { code: 'TIMEOUT' })), ms); timer.unref?.(); }),
  ]);
}
// 负责人 #1384：AI 消息转到 Antigravity 终端放行后，投递迟迟不返回时最晚多久按会话记录核对一次（投递本身含启动画面等待最多 20 秒）。
const AI_NOT_STARTED_MS = 45000;
// 审查必改 3：对不上记录时直接了结的只有这些控制类斜杠命令（CLI 不把它们写成普通用户消息）；
// 自定义斜杠命令、以「/」开头的路径等照旧按普通话对账、交人判断。
const CONTROL_SLASH = /^\s*\/(?:compact|clear|context|cost|status|usage|model|effort|config|memory|help|stats|doctor)(?:\s|$)/i;
const okResult = r => !!r && r.ok !== false && !r.unconfirmed && (r.sendStatus || 'ok') === 'ok';

class ChannelController extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir           HubData 目录（待发箱与诊断日志在这下面）
   * @param {object} o.host               宿主能力，见下方 HOST 合同
   * @param {ChannelLease} [o.lease]      进程内写锁（默认新建）
   * @param {FallbackPolicy} [o.policy]
   * @param {object} [o.registry]
   *
   * HOST 合同：
   *   context(sessionId) -> ctx                       给适配器用的上下文（registry.js 顶部说明）
   *   deliver(sessionId, text, {source, options, replay}) -> Promise<result>
   *                                                    走现有闭环发送（结构化 native / PTY sendToPty）
   *   setChannel(sessionId, {channel, fence, channelPrimary, manual})   写回会话 info 并持久化
   *   isTurnActive(sessionId) -> boolean
   *   interrupt(sessionId) -> Promise
   *   holderOf(sessionId) -> {pid, birth}|null          当前写入方进程
   *   isChannelDead(sessionId) -> boolean
   *   isStructuredStarting(sessionId) -> boolean        结构化进程还在启动（打开即可输入：这段时间发的话进待发箱，连上后按序发出）
   *   rebindOwner(sessionId)                            把新写入方 PID 重新绑定到 open-owners
   */
  constructor({ lease = new ChannelLease(), dataDir, host, policy = new FallbackPolicy(), registry: reg = registry, now = Date.now, logger = console, budgets = HANDOFF_BUDGET_MS, processTree = null } = {}) {
    super();
    if (!host || !dataDir) throw new Error('ChannelController 需要 host、dataDir');
    this.lease = lease; this.host = host; this.policy = policy; this.registry = reg; this.now = now; this.logger = logger;
    this.budgets = { ...HANDOFF_BUDGET_MS, ...(budgets || {}) };
    // 进程树快照与按快照结束（core/channel/process-tree，B3）；测试可替换。
    const tree = require('./process-tree');
    this.snapshotTree = processTree?.snapshot || tree.snapshot;
    this.killFromSnapshot = processTree?.killFromSnapshot || tree.killFromSnapshot;
    this.terminalKeepMs = TERMINAL_KEEP_MS;
    this.terminalKeepCheckMs = TERMINAL_KEEP_CHECK_MS;
    this.outboxDir = path.join(dataDir, 'channel-outbox');
    this.diagFile = path.join(dataDir, 'diagnostics', 'channel-handoff.jsonl');
    this.states = new Map();
    // 唤醒误报（2026-12-02 生产统计：3 天 66 条「可能没送到」在唤醒后 0.6 秒内弹出）：本次 Hub 运行里亲眼看着写入方退出（unregister）
    // 的会话，下次 register 时上一个进程确定已死——对账缺的那条按「来源已死」规则自动补发，不再交人。跨 Hub 重启的没有这份证据，照旧交人。
    this._exitedSources = new Map();
    this.locks = new Map();
    this.pendingOps = new Map();
    this.abandoners = new Map();
  }

  // 看门狗专用：放弃这个会话正在串行段里执行的操作（让出锁）。
  _abandonSerial(sessionId) {
    const set = this.abandoners.get(sessionId);
    if (!set) return 0;
    const n = set.size;
    for (const drop of [...set]) { try { drop(); } catch {} }
    return n;
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────────

  /**
   *
   * @param {string} sessionId
   * @param {{kind:string, channel:'structured'|'pty', channelPrimary?:string, key:string, fence?:number, manual?:boolean}} o
   *   fence：会话记录里持久化的上一个 fence（新授权一定更大）；manual：用户上次主动接管到终端
   */
  register(sessionId, { kind, channel, channelPrimary = channel, key, fence = 0, manual = false, epoch = 0, handoff = null } = {}) {
    if (!registry.supportsStructured(kind)) return null;
    if (this.states.has(sessionId)) return this.getState(sessionId);
    const adapter = this.registry.adapterFor(kind);
    const st = { sessionId, kind, adapter, key: key || 'hub:' + sessionId, channel, channelPrimary,
      fence: 0, phase: 'active', step: 0, stepTotal: 0, etaSec: 0, reason: null, stepDetail: null, unknownTool: null,
      manual: channel === 'pty' && !!manual, lastOutputAt: null, lastOutputEmit: 0, expectedRestart: null, epoch: Number(epoch) || 0,
      outbox: new Outbox({ directory: this.outboxDir, sessionId }) };
    this.states.set(sessionId, st);
    const sourceExited = this._exitedSources.has(sessionId);
    this._exitedSources.delete(sessionId);
    this._diag(st, 'register', { channel, epoch: st.epoch, handoff: !!handoff, sourceExited, caller: callerHint() });
    this.lease.seed(st.key, fence);
    try {
      st.fence = this.lease.acquire(st.key, channel, this.host.holderOf?.(sessionId) || {}).fence;
    } catch (error) {
      st.reason = '会话正由另一个写入方使用，消息暂存待发箱';
      this._diag(st, 'lease-denied', { code: error.code, error: error.message });
      this._emit(st);
      throw error;
    }
    this._setChannel(st, { channelPrimary });
    if (st.outbox.loadError) this._diag(st, 'outbox-corrupt', { error: st.outbox.loadError });
    // 旧版本留下的斜杠控制命令「可能没送到」（如成批的 /compact）：对不上记录是常态，不再挂着让人处理。
    for (const e of st.outbox.unsure().filter(x => CONTROL_SLASH.test(String(x.text || '')))) { st.outbox.markConfirmed(e.id); this._diag(st, 'slash-settled', { id: e.id, legacy: true }); }
    // 2026-12-03：旧版本挂着的 AI 消息「可能没送到」不再交人——过时的静默了结，近期的退回对账（对上即确认，缺了补发 1 次）。
    for (const e of st.outbox.unsure().filter(x => this._isAiEntry(x))) {
      if (this.now() - (Number(e.createdAt) || 0) > AI_STALE_MS) { st.outbox.remove(e.id); this._diag(st, 'ai-stale-settled', { id: e.id, source: e.source }); }
      else st.outbox.reopen(e.id);
    }
    // 本人的话先静默核一次（交接 / 唤醒刚完成时记录常晚一拍），第一次复核仍对不上才出卡。
    st.verifying = new Set(st.outbox.unsure().map(e => e.id));
    if (st.verifying.size) this._scheduleUnsureRecheck(st);
    // 上次没核对完的发出记录（Hub 崩溃、重启）：先按会话记录静默核对，对上的直接确认（不弹提示）；
    // 核对不出的才交给人判断——来源进程状态不明，不自动重发。
    const recover = st.outbox.pendingCount() > 0;
    // 状态行说明；交接中收下的输入仍在待发箱里，按序放行；未确认的结果不明保留为阻塞。
    if (handoff && ['handing-off', 'attached'].includes(handoff.phase)) {
      st.reason = handoff.to === 'pty-attached' ? '上次的终端挂接没有收尾，已回到结构化' : '上次交接没有完成，已按当前通道恢复';
      if (handoff.unknownTool) st.unknownTool = { ...handoff.unknownTool };
      this._diag(st, 'handoff-recovered', { from: handoff.from, to: handoff.to, epoch: handoff.epoch });
      this.host.persistHandoff?.(sessionId, null);
    }
    if (recover || handoff) queueMicrotask(() => this._serial(sessionId, () => this._flush(st, { sourceExited })).catch(() => {}));
    this._emit(st);
    return this.getState(sessionId);
  }

  /** 会话关闭：释放写权。待发箱文件保留（下次打开同一会话仍可处理）。 */
  unregister(sessionId) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    this.states.delete(sessionId);
    // 调用方（session-manager._channelForget）只在写入进程已退出 / 没有进程时注销；交接用的休眠（channel-switch）不走这里。
    this._exitedSources.set(sessionId, Date.now());
    if (this._exitedSources.size > 500) this._exitedSources.delete(this._exitedSources.keys().next().value);
    this._diag(st, 'unregister', { phase: st.phase, step: st.step, channel: st.channel, pending: st.outbox.pendingCount(), caller: callerHint() });
    if (st.watchdogTimer) { clearTimeout(st.watchdogTimer); st.watchdogTimer = null; }
    for (const t of st.unsureTimers || []) clearTimeout(t);
    st.unsureTimers = [];
    st.epoch += 1; st.closed = true; // 评审 N3：在途交接醒来后看到会话已关闭，就此停手，不再重新拉起
    this._clearDeferred(st, 'closed');
    this._stopAttachedRelease(st);
    this._stopTerminalKeep(st);
    this.lease.release(st.key, st.fence);
    for (const e of st.outbox.list().filter(x => x.state === 'pending')) this._settled(st, e, 'dropped', { ok: false, error: 'session-closed' });
    for (const id of [...(st.waiters?.keys() || [])]) this._settleWaiter(st, id, { ok: false, notSent: true, error: 'session-closed', message: '会话已关闭，未发送' });
    this.policy.forget(sessionId);
    return true;
  }

  bindHolder(sessionId, holder) {
    const st = this.states.get(sessionId);
    return st ? this.lease.bindHolder(st.key, st.fence, holder || {}) : false;
  }

  /** 原生 id 换绑（/clear、conversation_reset、首次绑定）：同步写锁键。 */
  onIdChange(sessionId, newKey) {
    const st = this.states.get(sessionId);
    if (!st || !newKey || newKey === st.key) return false;
    let ok = false;
    try { ok = this.lease.rekey(st.key, newKey, st.fence); } catch (error) { this._diag(st, 'rekey-failed', { error: error.message }); }
    if (ok) { this._diag(st, 'rekey', { from: st.key, to: newKey }); st.key = newKey; }
    return ok;
  }

  has(sessionId) { return this.states.has(sessionId); }

  /** 正在交接 / 重连（事件来自交接自己停掉的进程时不当成故障）。 */
  isBusy(sessionId) { const st = this.states.get(sessionId); return !!st && (this.pendingOps.has(sessionId) || st.phase === 'handing-off' || !!st.restarting || !!st.forcing); }

  /**
   * 非用户发起的重启（账号切换、额度用完改道、token-plan 兜底、原地 reconnect）先登记：
   * 期间的进程退出 / 断开不算意外，兜底策略不计数。
   */
  expectedRestart(sessionId, reason = 'restart', ms = EXPECTED_RESTART_MS) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    st.expectedRestart = { reason, until: this.now() + ms };
    this._diag(st, 'expected-restart', { reason });
    return true;
  }

  /**
   * 修订 5 B9：原地重启（换号、额度改道、token-plan 兜底、reconnect、relaunch）的唯一入口。
   *
   * @returns {{ok:boolean, busy?:boolean, message?:string}}
   */
  beginRestart(sessionId, reason = 'restart') {
    const st = this.states.get(sessionId);
    if (!st) return { ok: true };
    if (this.isBusy(sessionId) || st.forcing) {
      this._diag(st, 'restart-refused', { reason });
      return { ok: false, busy: true, error: 'channel-busy', message: '正在切换通道，稍后再重启' };
    }
    this.expectedRestart(sessionId, reason);
    st.restarting = { reason, at: this.now() };
    return { ok: true };
  }

  /** 是否正在原地重启（换号、额度改道等）：自动换号 / 自动续跑据此避免重复触发。 */
  isRestarting(sessionId) { return !!this.states.get(sessionId)?.restarting; }

  endRestart(sessionId) {
    const st = this.states.get(sessionId);
    if (!st?.restarting) return false;
    st.restarting = null;
    // 交接鲁棒化（生产 999bcbe5：重启 16:23:05 已结束，30 秒后结构化真死了却仍按「预期内重启」忽略，组队消息每 5 秒排入又撤回 109 次）：
    // 重启收尾后只留 5 秒给旧进程迟到的退出事件，之后的断开按真实故障走兜底（重连 / 转终端）。
    if (st.expectedRestart) st.expectedRestart.until = Math.min(st.expectedRestart.until, this.now() + 5000);
    this._diag(st, 'restart-done', {});
    return true;
  }

  /** 真实输出（结构化事件或 PTY 字节）到达：更新 lastOutputAt，限频推送。 */
  noteOutput(sessionId, at = this.now()) {
    const st = this.states.get(sessionId);
    if (!st) return;
    st.lastOutputAt = at;
    if (at - st.lastOutputEmit >= OUTPUT_EMIT_GAP_MS) { st.lastOutputEmit = at; this._emit(st); }
  }

  /** m22：状态变了（工具开始/结束）立即推一次 channel-state，不受输出限频影响。 */
  refresh(sessionId) { const st = this.states.get(sessionId); if (st) this._emit(st); }

  getState(sessionId) {
    const st = this.states.get(sessionId);
    if (!st) return null;
    // 2026-12-03：只把本人亲手发的话交给用户；AI 消息由 Hub 自己处置，不出卡。
    const uncertain = st.outbox.unsure().filter(e => !this._isAiEntry(e) && !st.verifying?.has(e.id)).map(e => ({ id: e.id, text: String(e.text).slice(0, 120), source: e.source,
      ...(e.unsureWhy ? { why: e.unsureWhy } : {}), at: Number(e.unsureAt || e.sentAt || e.createdAt) || 0, channel: e.unsureChannel || null }));
    return { sessionId, channel: st.channel, phase: st.phase, step: st.step, stepTotal: st.stepTotal,
      etaSec: st.etaSec, reason: st.reason, stepDetail: st.stepDetail, fence: st.fence, unknownTool: st.unknownTool,
      blocked: false, outboxPending: st.outbox.pendingCount(), outboxQueued: st.outbox.queuedCount(),
      // m19 #1076：组队等投递方自己扣着、没交给待发箱的条数（只记一本账），界面并进「待发 N 条」显示。
      heldElsewhere: Object.values(st.heldElsewhere || {}).reduce((a, n) => a + n, 0),
      // 「这句话可能没送到」：uncertainSends 是 UI 合同名（m8），undelivered 为同一份数据的旧名。
      // m18 合同：undelivered 为条数（「可能没送到」的条目数），明细看 uncertainSends。
      uncertainSends: uncertain, undelivered: uncertain.length, agentName: AGENT_NAMES[st.kind] || 'AI',
      // Hub 自己处置掉的事（AI 消息已补发 / 已退回、没确认的话因你继续对话已收起），状态行只留一行灰字。
      quietNote: st.quietNote && this.now() - st.quietNote.at < QUIET_NOTE_MS ? { ...st.quietNote } : null,
      // m18 合同：需要在终端里做的命令（结构化不支持），用户接管终端或下一条正常提交后清空。
      needsTerminal: st.needsTerminal || null,
      // 切到终端时中断了回合（直接切换）：终端状态行给一键「继续被中断的这一轮」；之后在终端里打过字或发过话就不再显示。
      interruptedTurn: this._interruptedVisible(st) ? { at: st.interruptedTurn.at } : null,
      auto: !!st.auto,
      deferredTo: st.deferred?.to || null,
      // 'turn'：等本轮结束；'terminal-approval'：终端里有待确认的审批，确认且回合结束后自动交回（负责人 #486）。
      deferReason: st.deferred?.why || null,
      // W-B：卡片里发、等终端这一轮结束后发送的条数（气泡标「排队中」）。
      cardQueued: this._cardQueued(st).length,
      // m8 #521：挂接中终端里有没有待确认的审批（适配器 terminalApprovalPending），延后轮询中变化会推送。
      approvalPending: st.channel === 'pty-attached' && this._approvalPending(st),
      // W-B（负责人 #1808 P2-3）：Claude 真实终端里在等你确认（权限 / 选择）——卡片排队提示「终端在等你确认」。
      terminalNeedsInput: this._terminalNeedsInput(st),
      // m8 合同（可提升 2）：交接完成时带过去的模型与思考档；toolRunning 为宿主报告的「工具正在跑」。
      carried: st.carried || null,
      // 打开即可输入（2026-12-02）：'connecting' 结构化进程还在启动，排着的话连上后自动发；'failed' 启动没成，话还在待发箱，等「重试」。
      structuredStart: this._startState(st),
      startReason: st.startFailReason || null,
      toolRunning: (() => { try { return !!this.host.isToolRunning?.(sessionId); } catch { return false; } })(),
      // m22：正在跑的工具 {name, startedAt}（结构化事件判断），状态行写「正在执行 Bash」。
      activeTool: (() => { try { return this.host.activeTool?.(sessionId) || null; } catch { return null; } })(),
      // 修订 6 K5：回合进行中热接失败，等用户选「本轮结束后冷接 / 立即冷接」。
      hotAttachFailed: st.hotAttachFailed || null,
      lastOutputAt: st.lastOutputAt, channelPrimary: st.channelPrimary, manual: st.manual, epoch: st.epoch };
  }

  // ── 输入 ───────────────────────────────────────────────────────────────────

  /**
   * 所有发往会话的输入都经这里：fence 校验、待发箱、交接 / 挂接 / 结果不明期间排队。
   * @param {string} sessionId
   * @param {string} text
   * @param {'user'|'group'|'auto'} source
   * @param {object} [options]  原样交给投递
   * @param {(text, options)=>Promise} [deliver]  覆盖默认投递（sendToPty 用它回到原有闭环）
   */
  async submit(sessionId, text, source = 'user', options = {}, deliver = null) {
    { const it = this.states.get(sessionId); if (it?.interruptedTurn && source === 'user' && text !== CONTINUE_INTERRUPTED_TEXT) { it.interruptedTurn = null; this._emit(it); } }
    const send = deliver || ((t, o) => this.host.deliver(sessionId, t, { source, options: o }));
    const st = this.states.get(sessionId);
    if (!st) return send(text, options);
    // W-A + W-B 闭环（负责人 #1942 ②）：破坏性 / 换线程斜杠命令（/logout /exit /resume 等）在控制器提交边界统一拦下——
    // 卡片、真实终端视图、代输入（openTerminalAndType）、组队投递都经这里。判定用 W-A 的 blockedForSession（宿主可选加载，W-A 未合入时不拦）。
    const blocked = this._slashBlocked(st, text);
    if (blocked) return { ok: false, notSent: true, blocked: true, error: 'slash-blocked', message: blocked };
    // 结构化里收到非本人消息（组队 / 群聊 / hub send / 助理 / 造梦等，source≠user）→ 存盘标记此后走终端，先转终端再投递。
    // 正在跑本人的回合时不打断：按 K2 等本轮结束再转；这条先进待发箱，转完从终端发出（转不成就留在待发箱，见 _flushInner）。
    // 重启续跑（restartContinuation）是本人原回合的延续，不算 AI 驱动（#1362 P2）。
    // 真机 k-policy2b：AI 消息正好落在终端里时也要记标记，否则随后一次「交回结构化」就把 AI 回合带回 acp。
    // 这样随后起的终端按全自动启动；已按询问档起好的终端在回放前由 _flushInner 的档位闸门按 AI 规则重开。
    let aiMsg = false;
    if (source !== 'user' && !options?.restartContinuation) {
      try { aiMsg = !!this.host.aiTurnsUseTerminal?.(sessionId); } catch {}
      if (aiMsg) { try { this.host.markAiTerminalOnly?.(sessionId); } catch {} }
    }
    if (source !== 'user' && !options?.restartContinuation && st.channel !== 'structured') {
      const ai = aiMsg;
      // W-E：终端是用户按询问 / 计划档开的，AI 消息直接打进去会卡在没人批 —— 先排进待发箱，等终端这一轮结束后按全自动重开终端再发出。
      if (ai && this._aiTerminalNotReady(st, source, options)) {
        this._diag(st, 'ai-terminal-relaunch', { source });
        const queued = this._queue(st, text, source, options, 'ai-terminal-mode');
        void this._relaunchTerminalForAi(st).catch(error => this._diag(st, 'ai-terminal-relaunch-failed', { error: error.message }));
        if (source === 'group' && options?.channelWait !== false) return this._waitRelease(st, queued);
        return queued;
      }
    }
    if (st.phase === 'active' && this._aiNeedsTerminal(st, source, options)) {
      if (!aiMsg) { try { this.host.markAiTerminalOnly?.(sessionId); } catch {} } // 上面已记过的不重复记
      this._diag(st, 'ai-turn-to-terminal', { source });
      const queued = this._queue(st, text, source, options, 'ai-to-terminal');
      if (queued?.outboxId) (st.aiHoldTried ||= new Set()).add(queued.outboxId); // 这次转终端就算试过；转不成留待发箱，不再自动重试
      void Promise.resolve(this.takeover(sessionId, 'pty', { reason: '收到 AI 派来的消息，Antigravity 改在终端里跑' })).catch(() => {});
      if (source === 'group' && options?.channelWait !== false) return this._waitRelease(st, queued);
      return queued;
    }
    // 结构化 / Codex 热附着（卡片经 app-server 发）照旧报「需要在终端里做」；真实终端（冷接）开着时卡片里发的直接送进终端，
    // 不先交回结构化（交回后结构化不认这条）。
    if (this._unsupportedInStructured(st, text, source)) {
      if (st.channel === 'structured' || (st.channel === 'pty-attached' && options?.viewOrigin !== 'terminal')) return this._needsTerminalResult(st, text);
      if (st.channel === 'pty' && options?.viewOrigin === 'card') options = { ...(options || {}), viewOrigin: 'terminal' };
    }
    // 卡片视图里亲手发的话：终端没有回合在跑 → 先自动交回结构化（约 1 秒）再发；终端回合在跑 → 排队，
    // 登记「本轮结束后交回」，交回后由 _flush 发出。终端视图里发的（viewOrigin=terminal）照旧送进终端。
    if (source === 'user' && options?.viewOrigin === 'card' && st.phase === 'active' && this._cardHandback(st)) {
      if (this._terminalTurnActive(st)) {
        const queued = this._queue(st, text, source, options, 'terminal-turn');
        (st.cardDeferTried ||= new Set()).add(queued.outboxId);
        this._defer(st, 'structured', null, { why: 'card-queued' });
        return queued;
      }
      // 负责人 #1852：这一句先进待发箱再交回——交回期间又进来的卡片话排在它后面；交回成功由结构化按先后顺序发出，
      // 交回没成（极少）则连同之前排队的卡片话一并改送进终端（#1851 ④），同样按先后顺序，不丢、不扣留。
      const queued = this._queue(st, text, source, options, 'card-handback');
      (st.cardDeferTried ||= new Set()).add(queued.outboxId);
      (st.cardHandbackIds ||= new Set()).add(queued.outboxId);
      const done = new Promise(resolve => { st.waiters ||= new Map(); st.waiters.set(queued.outboxId, resolve); });
      const back = await this.takeover(sessionId, 'structured', { reason: null, when: 'now' });
      if (!back?.ok) {
        this._diag(st, 'card-handback-failed', { error: back?.error || null });
        this._releaseCardQueue(st, back);
      }
      await this._serial(sessionId, () => null).catch(() => {});
      const left = st.outbox.get(queued.outboxId);
      if (left && left.state === 'pending' && st.waiters?.has(queued.outboxId)) {
        // 还没发出（例如交接失败停在 failed）：如实回「排队中」，气泡带撤回 / 打断并立即发送；放行后照常结算。
        st.waiters?.delete(queued.outboxId);
        return { ...queued, holdReason: 'terminal-turn', message: '排队中 · 稍后发送' };
      }
      return done.finally(() => st.cardHandbackIds?.delete(queued.outboxId));
    }
    // W-B：Codex 热附着时卡片发的话直接走 app-server（不再先交回）；终端那边回合在跑时由 _holdReason 排到本轮结束。
    const hold = this._holdReason(st, source, options);
    const reject = hold ? null : this._rejectReason(st);
    if (reject) return { ok: false, notSent: true, ...reject };
    if (hold) {
      const queued = this._queue(st, text, source, options, hold);
      if (hold === 'attached-turn') this._watchAttachedRelease(st);
      // 修订 2 第 10 条：群聊 / 组队投递排队时「暂停投递超时计时」——等这条真正放行发出后再返回，
      // 调用方的回答计时从真实送达开始。界面输入立即返回 queued，由输入框提示。
      if (source === 'group' && options?.channelWait !== false) return this._waitRelease(st, queued);
      return queued;
    }
    if (st.needsTerminal) { st.needsTerminal = null; this._emit(st); }
    const entry = st.outbox.add(text, source, { clientSubmissionId: options?.clientSubmissionId, payload: options,
      assignSubmissionId: st.channel === 'structured' && registry.channelFamily(st.kind) === 'gemini' });
    st.outbox.markSent(entry.id, { cursor: await this._cursor(st) });
    let result;
    // 负责人 #873：提交在途（已进 send、回合开始事件还没到）也算忙——这时点「后台」按 K2 延后，等它落定再交接，不能把这一句打掉。
    st.inflightSends = (st.inflightSends || 0) + 1;
    try { result = await send(text, entry.clientSubmissionId && !options?.clientSubmissionId
      ? { ...options, clientSubmissionId: entry.clientSubmissionId } : options); }
    catch (error) { result = { ok: false, error: error.code || 'send-threw', message: error.message, notSent: !!error.notSent,
      ...(error?.unconfirmed || error?.uncertain === true ? { unconfirmed: true } : {}),
      ...(error?.confirmedRejected ? { confirmedRejected: true, uncertain: false } : {}) }; }
    finally { st.inflightSends = Math.max(0, (st.inflightSends || 1) - 1); }
    return this._afterSend(st, entry, result);
  }

  /**
   * 评审 N7：受管会话发送前的原生恢复（断线重连 + 核对历史）也进串行锁，和交接 / 兜底重连不并发。
   * 交接或兜底进行中、写入方不是结构化、或排队期间换了代（epoch）时不做恢复，抛 channel-busy，
   * 调用方据此 queueForRecovery 进待发箱——断线后的恢复只由控制器做。不受管的会话照旧直接 prepare。
   */
  async prepareStructuredSend(sessionId, prepare) {
    const st = this.states.get(sessionId);
    if (!st) return prepare();
    const busy = () => Object.assign(new Error('正在切换通道，消息会在恢复后发出'), { code: 'channel-busy' });
    // W-B：Codex 热附着时 app-server 仍是活的写入方，卡片发话照常准备、直接发。
    const live = () => st.channel === 'structured' || st.channel === 'pty-attached';
    // 这时用户再发的话不必排在放行后面：待发箱已空就直接准备、直接发（顺序不乱），不再多等 15 秒。
    const flushingOnly = () => st.replaying && st.phase === 'active' && st.channel === 'structured' && !st.forcing && !st.restarting
      && st.outbox.pendingCount() === 0;
    if (flushingOnly()) return prepare();
    if (this.isBusy(sessionId) || st.forcing || !live()) throw busy();
    const epoch = st.epoch;
    return this._serial(sessionId, async () => {
      if (st.forcing || !live() || st.epoch !== epoch || st.phase === 'handing-off') throw busy();
      // 恢复期间算忙（pendingOps）：reconnect 让旧进程退出时兜底不会当成故障；不另登记预期重启，免得掩盖随后的真实崩溃
      return prepare();
    });
  }

  /**
   * 写入方已断开、发送前的准备就失败了：不报错，收进待发箱并交给兜底策略。
   * 供 session:send-prompt 的原生准备步骤（prepareForNewPrompt）失败时调用。
   */
  /** W-B Codex 热附着：一边回合在跑时，另一边（卡片）发的话排到这一轮结束再经 app-server 发。 */
  queueWhileAttachedTurn(sessionId, text, source = 'user', options = {}) {
    const st = this.states.get(sessionId);
    if (!st) return null;
    const r = this._queue(st, text, source, options, 'attached-turn');
    this._watchAttachedRelease(st);
    return r;
  }

  attachedTurnActive(sessionId) {
    const st = this.states.get(sessionId);
    return !!st && st.channel === 'pty-attached' && this._attachedTurnActive(st);
  }

  queueForRecovery(sessionId, text, source = 'user', options = {}, reason = '结构化进程已断开') {
    const st = this.states.get(sessionId);
    if (!st) return null;
    const r = this._queue(st, text, source, options, 'structured-dead');
    if (st.channel === 'structured' && !this.isBusy(sessionId)) {
      queueMicrotask(() => this.onStructuredExit(sessionId, { reason }).catch(() => {}));
    }
    return { ...r, message: '结构化通道断开，正在恢复，消息会在恢复后发出' };
  }

  // 修订 3 A：待发箱只在「交接进行中」和「结果不明阻塞」时使用；PTY 是写入方时卡片 / 群聊直接送进 PTY。
  // 例外是 Codex 热接：写入方仍是 app-server，远端有回合在跑时进待发箱，等 turn/completed 后发出。
  _holdReason(st, source, options = null, { inFlush = false } = {}) {
    if (st.phase === 'handing-off') return 'handing-off';
    // 连上后由 noteStructuredState 按先后顺序发出；连上后待发箱还没放完时新来的也排在后面，不插队。
    if (inFlush ? this._structuredConnecting(st) : this._startHeld(st, source)) return 'connecting';
    // 交接鲁棒化（2026-12-02）：「结果不明」改成非阻塞的小标记，不再扣住群聊 / 组队 / 自动续发（原本防工具被自动重复执行；
    // 待发箱补发本来就按会话记录核对，拿不准的标「可能没送到」交人，不会盲目重发）。
    // W-B：卡片里发、正在等终端这一轮结束的话，终端还是写入方时不放行（交回结构化后才发）。
    if (options?.viewOrigin === 'card' && source === 'user' && this._cardHandback(st)) return 'terminal-turn';
    // W-B（取代修订 6 K4 的「挂接期间一律排队」）：Codex 热附着时 app-server 与终端同时活着，
    // 两边谁的回合在跑，另一边发来的话就排到这一轮结束；都空闲时直接走 app-server（终端里也看得到）。
    if (st.channel === 'pty-attached') return this._attachedTurnActive(st) ? 'attached-turn' : null;
    return null;
  }

  _structuredConnecting(st) {
    if (st.channel !== 'structured' || st.phase !== 'active') return false;
    try { return !!this.host.isStructuredStarting?.(st.sessionId); } catch { return false; }
  }

  // 只数还没发出的（state=pending）：已发未确认 / 可能没送到的条目不该把后面的话一直扣住（审查 #1）。
  _startPending(st) {
    return st.outbox.list().filter(e => e.state === 'pending').length;
  }

  // 非本人来源（群聊 / 组队 / 自动续发）在启动中照旧直接投递、等连上（它们自己有送达等待，排队会被 45 秒等待上限误判超时，审查 #3）；
  // 只有前面已经排着本人的话时才跟着排队，保证不插队。
  _startHeld(st, source = 'user') {
    if (st.channel !== 'structured') return false;
    // 正在放行启动期间排的话（replaying）：新来的排在后面，下一轮放行一起发，不抢在前面直发。
    const pending = st.startHold ? (st.replaying ? 1 : 0) + this._startPending(st) : 0;
    if (this._structuredConnecting(st)) return source === 'user' || pending > 0;
    if (pending === 0) return false;
    let dead = false;
    try { dead = !!this.host.isChannelDead?.(st.sessionId); } catch {}
    return !dead;
  }

  _startState(st) {
    if (this._structuredConnecting(st)) return 'connecting';
    if (!st.startHold || st.channel !== 'structured' || this._startPending(st) === 0) return null;
    let dead = false;
    try { dead = !!this.host.isChannelDead?.(st.sessionId); } catch {}
    return dead ? 'failed' : 'connecting';
  }

  /**
   * 宿主在结构化进程连接状态变化时调用（连上 / 启动失败）。
   * 连上：把启动期间排进待发箱的话按顺序发出；启动失败：话留在待发箱，状态推给界面显示「重试」。
   */
  noteStructuredState(sessionId, { connected = false, reason = null } = {}) {
    const st = this.states.get(sessionId);
    if (!st) return;
    if (!connected) {
      if (st.startHold && this._startPending(st) > 0) {
        st.startFailReason = reason || '结构化进程没有启动成功';
        this._diag(st, 'start-failed-held', { pending: st.outbox.pendingCount(), reason: st.startFailReason });
      }
      this._emit(st);
      return;
    }
    st.startFailReason = null;
    if (!st.startHold) { this._emit(st); return; }
    this._diag(st, 'start-release', { pending: st.outbox.pendingCount() });
    void this._serial(sessionId, async () => {
      if (this.states.get(sessionId) !== st || st.channel !== 'structured' || st.phase !== 'active') return;
      // 放行期间又排进来的话（列表在冲刷开始时取的）再冲一轮；条数不再减少就停（留给失败态 / 重试）。
      try {
        // 先把唤醒前留下的「已发未确认」对一次账（来源已死的缺条会退回待发、在下面按序补发）。
        if (st.outbox.list().some(e => e.state === 'sent')) {
          const sourceExited = !!st.heldSourceExited;
          st.heldSourceExited = false;
          await this._flush(st, { sourceExited });
        }
        for (let i = 0, left = Infinity; i < 5 && this._startPending(st) > 0 && this._startPending(st) < left; i++) {
          left = this._startPending(st);
          await this._flush(st, { sourceExited: false });
        }
      }
      // 放行做完就收起启动排队（还剩的由通用的待发箱规则处理），不长期扣住后面的话（审查 #1）。
      finally { st.startHold = false; this._emit(st); }
    }).catch(error => this._diag(st, 'start-release-failed', { error: error.message }));
  }

  // 自动兜底开的终端（结构化坏了才转过去）、只跑终端的会话（AI 只走终端的 Antigravity 等），卡片发的话直接送进终端（负责人 #1808 P1-2）。
  _cardHandback(st) {
    return st.channel === 'pty' && st.channelPrimary === 'structured' && !st.auto && !this._aiTerminalOnly(st);
  }

  _slashBlocked(st, text) {
    try { return this.host.slashBlocked?.(st.sessionId, text) || null; } catch { return null; }
  }

  // source 交给适配器：「!命令」只对用户亲手输入转终端，组队等派来的照常发（W-E）。
  _unsupportedInStructured(st, text, source = 'user') {
    try { return !!st.adapter.unsupportedInStructured?.(text, this._ctx(st), { source }); } catch { return false; }
  }

  _needsTerminalResult(st, text) {
    const command = String(text).trim().split(/\s+/)[0];
    st.needsTerminal = { text: command, at: this.now() };
    this._emit(st);
    return { ok: false, needsTerminal: true, command, notSent: true, error: 'needs-terminal', message: '这条需要在终端里做' };
  }

  // Claude 终端里在等用户确认（权限 / 选择），宿主按 CLI hook 的 needs-input 报告（负责人 #1808 P2-3）。
  _terminalNeedsInput(st) {
    if (st.channel !== 'pty') return false;
    try { return !!this.host.terminalNeedsInput?.(st.sessionId); } catch { return false; }
  }

  // 终端（PTY 写入方）这一轮是否还在跑；在途提交没落定也算在跑。
  _terminalTurnActive(st) {
    if (st.inflightSends > 0) return true;
    try { return !!this.host.isTurnActive?.(st.sessionId); } catch { return false; }
  }

  // Codex 热附着：app-server 或终端任一边有回合在跑。
  _attachedTurnActive(st) {
    let busy = false;
    try { busy = !!this.host.isTurnActive?.(st.sessionId); } catch {}
    if (!busy) { try { busy = !!st.adapter.remoteTurnActive?.(this._ctx(st)); } catch { busy = true; } }
    return busy;
  }

  // 卡片里发、排着等终端这一轮结束的条目。
  _cardQueued(st) {
    return st.outbox.list().filter(e => e.state === 'pending' && e.source === 'user' && e.payload?.viewOrigin === 'card' && st.channel !== 'structured');
  }

  _rejectReason(st) {
    if (st.phase === 'failed') return { error: 'channel-failed', message: st.reason || '通道交接失败，请重试或用另一方式打开' };
    if (!this.lease.check(st.key, st.channel, st.fence)) return { error: 'channel-fence', message: '写权已经交给另一个通道，本条未发送' };
    return null;
  }

  _waitRelease(st, queued) {
    return new Promise(resolve => {
      st.waiters ||= new Map();
      st.waiters.set(queued.outboxId, r => resolve({ ...r, queued: true, outboxId: queued.outboxId, holdReason: queued.holdReason }));
    });
  }

  _settleWaiter(st, id, result) {
    const done = st.waiters?.get(id);
    if (!done) return;
    st.waiters.delete(id);
    try { done(result); } catch {}
  }

  _queue(st, text, source, options, why) {
    const entry = st.outbox.add(text, source, { clientSubmissionId: options?.clientSubmissionId, payload: options,
      assignSubmissionId: registry.channelFamily(st.kind) === 'gemini' });
    if (this.isBusy(st.sessionId)) st.flushAfterBusy = true;
    if (why === 'connecting') st.startHold = true;
    this._diag(st, 'queued', { why, id: entry.id, source });
    this._emit(st);
    const waiting = why === 'attached' ? st.outbox.list().filter(e => e.state === 'pending').length : 0;
    const message = why === 'attached' ? `待发 ${waiting} 条 · 交回后发出`
      : why === 'terminal-turn' ? '排队中 · 终端这一轮结束后发送'
      : why === 'attached-turn' ? '排队中 · 这一轮结束后发送'
      : why === 'unknown-tool' ? '等你确认上一步，确认后再发出'
      : why === 'connecting' ? '排队中 · 连接后自动发送'
      : why === 'ai-to-terminal' ? 'AI 派来的消息改在终端里跑，转到终端后发出'
      : why === 'ai-terminal-mode' ? 'AI 派来的消息要全自动档：终端这一轮结束后按全自动重开终端再发出'
        : '正在交接，消息会在交接完成后发出';
    return { ok: true, queued: true, sendStatus: 'queued', outboxId: entry.id, holdReason: why, message };
  }

  _afterSend(st, entry, result) {
    const r = result || { ok: false };
    if (r.confirmedRejected) { st.outbox.remove(entry.id); this._emit(st); return r; }
    if (okResult(r)) { st.outbox.markConfirmed(entry.id); this._clearUnknownMarker(st, 'sent'); this._supersedeUnsure(st, entry); this._emit(st); return r; }
    // W-E 回合中插话：已写进引擎但引擎还没读到（要等当前工具结束）。条目保持「已发未确认」，
    // 等会话回显后由宿主调 confirmSubmitted() 确认；回显前断线则按会话记录对账、必要时补发。
    if (r.ok !== false && r.sendStatus === 'steered') {
      if (r.userMessageId) st.outbox.note(entry.id, { userMessageId: r.userMessageId });
      this._emit(st);
      return r;
    }
    if (r.userMessageId) st.outbox.note(entry.id, { userMessageId: r.userMessageId });
    if (r.notSent) {
      // 写入方已经死了：不报错，留在待发箱交给兜底策略。
      if (st.channel === 'structured' && this.host.isChannelDead?.(st.sessionId)) {
        st.outbox.markNotSent(entry.id);
        this._diag(st, 'queued', { why: 'structured-dead', id: entry.id });
        if (!this.isBusy(st.sessionId)) queueMicrotask(() => this.onStructuredExit(st.sessionId, { reason: '结构化进程已断开' }).catch(() => {}));
        this._emit(st);
        return { ok: true, queued: true, sendStatus: 'queued', outboxId: entry.id, holdReason: 'structured-dead',
          message: '结构化通道断开，正在恢复，消息会在恢复后发出' };
      }
      // 被挂接拒收（Codex 原生侧 notSent）：条目不删，退回待发，交回后发出。
      if (st.channel === 'pty-attached') {
        st.outbox.markNotSent(entry.id);
        this._diag(st, 'queued', { why: 'attached-rejected', id: entry.id });
        this._emit(st);
        const waiting = st.outbox.list().filter(e => e.state === 'pending').length;
        return { ok: true, queued: true, sendStatus: 'queued', outboxId: entry.id, holdReason: 'attached', message: `待发 ${waiting} 条 · 交回后发出` };
      }
      st.outbox.remove(entry.id);
      return r;
    }
    // 结果不明（stuck / unconfirmed）：保持 sent，等下次交接时按游标核对。
    this._emit(st);
    return r;
  }

  /**
   * 会话自己确认某次提交已被引擎收到（目前用于回合中插话的回显，W-E）：把待发箱里同一提交号、仍是「已发」的条目记为已确认。
   */
  confirmSubmitted(sessionId, clientSubmissionId, receipt) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId) return false;
    const e = st.outbox.list().find(x => x.clientSubmissionId === clientSubmissionId && x.state === 'sent');
    if (!e) return false;
    st.outbox.markConfirmed(e.id);
    if (st.nativeQueueWaiters?.delete(e.id)) this._settleDelivery(st, e, receipt || { ok: true, sendStatus: 'ok' });
    this._emit(st);
    return true;
  }

  noteNativeQueue(sessionId, clientSubmissionId, queued) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId) return;
    const entry = st.outbox.list().find(e => e.clientSubmissionId === clientSubmissionId && e.state === 'sent');
    if (entry && !!entry.nativeQueued !== queued) st.outbox.note(entry.id, { nativeQueued: queued });
  }

  /** 会话确认某次已写出的提交其实没发出（如停止时撤回的插话）：从待发箱拿掉，不再补发（W-E）。 */
  withdrawSubmitted(sessionId, clientSubmissionId, rejection) {
    const st = this.states.get(sessionId);
    if (!st || !clientSubmissionId) return false;
    const e = st.outbox.list().find(x => x.clientSubmissionId === clientSubmissionId && x.state === 'sent');
    if (!e) return false;
    st.outbox.remove(e.id);
    if (st.nativeQueueWaiters?.delete(e.id)) {
      if (rejection) this._settleDelivery(st, e, rejection);
      else {
        const result = { ok: false, notSent: true, error: 'cancelled', message: '已撤回，未发送' };
        this._settleWaiter(st, e.id, result);
        this._settled(st, e, 'dropped', result);
      }
    }
    this._emit(st);
    return true;
  }

  /** 终端是不是还没切到能跑 AI 消息的档位（agy 适配器按启动档与 aiTerminalOnly 判断）。本人的消息、本人回合的续跑不受限。 */
  _aiTerminalNotReady(st, source, options) {
    if (source === 'user' || options?.restartContinuation || st.phase !== 'active' || st.channel !== 'pty') return false;
    try { return !!st.adapter.terminalNeedsRelaunch?.(this._ctx(st)); } catch { return false; }
  }

  // 按全自动重开终端（W-E）：等终端这一轮结束（不打断用户在跑的回合），再冷接一次终端（新参数按 aiTerminalOnly 走全自动），
  // 冷接完成时 _cold 会把待发箱里排着的 AI 消息发出去（发之前 _flushInner 的 _aiTerminalNotReady 再核对一次档位）。同一时刻只排一次。
  // 这一轮迟迟不结束（多半卡在等人批准）：一直等，10 分钟到点只提示，绝不停终端 —— 强开会把那条待批的回合杀掉（负责人 #1902/#1904）。
  _relaunchTerminalForAi(st) {
    if (st.aiRelaunch) return st.aiRelaunch;
    if (st.aiRelaunchFailed) return Promise.resolve(); // 重开过一次档位还不对：不反复重开（每次都会打断终端），等人处理
    st.reason = 'AI 派来的消息要在全自动档的终端里跑：等这一轮结束后按全自动重开终端，再发出';
    this._emit(st);
    st.aiRelaunch = (async () => {
      const notifyAt = this.now() + AI_RELAUNCH_NOTICE_MS;
      let notified = false;
      const alive = () => this.states.get(st.sessionId) === st && st.phase === 'active' && st.channel === 'pty';
      for (;;) {
        while (st.inflightSends > 0 || this.host.isTurnActive?.(st.sessionId)) {
          if (!alive()) return;
          if (!notified && this.now() >= notifyAt) {
            notified = true;
            st.reason = '终端这一轮已超过 10 分钟没结束（可能在等你批准）：AI 派来的消息仍留在待发箱，不会打断这一轮；这一轮结束后自动按全自动重开终端再发出';
            this._diag(st, 'ai-terminal-relaunch-waiting', {});
            this._emit(st);
          }
          await new Promise(r => setTimeout(r, 1000));
        }
        if (this.states.get(st.sessionId) !== st) return;
        // 锁内复核：拿到交接锁时终端又忙了（用户刚在终端里发了一句）→ 不停终端，回去接着等。
        // 复核到 _cold 停终端之间没有 await（auto 冷接跳过 interrupt），中间插不进新回合。
        const outcome = await this._serial(st.sessionId, async () => {
          if (st.phase !== 'active' || st.channel !== 'pty' || !st.adapter.terminalNeedsRelaunch?.(this._ctx(st))) return 'flush';
          if (st.inflightSends > 0 || this.host.isTurnActive?.(st.sessionId)) return 'busy';
          await this._cold(st, 'pty', { reason: 'AI 消息需要全自动档，按全自动重开终端', auto: true });
          return 'relaunched';
        });
        // 忙（回合在跑或有在途发送）：先让出 1 秒再回去等 —— 在途发送未必让 isTurnActive 变真，不等就会成纯微任务死循环挂住主进程（#2067 P1）。
        if (outcome === 'busy') { await new Promise(r => setTimeout(r, 1000)); continue; }
        if (outcome === 'relaunched' && this._aiTerminalNotReady(st, 'group')) {
          st.aiRelaunchFailed = true;
          st.reason = '按全自动重开终端后档位仍未切过来：AI 派来的消息留在待发箱没发；可在终端里接管或重开会话后再发';
          this._diag(st, 'ai-terminal-relaunch-unconfirmed', {});
          this._emit(st);
        }
        if (outcome === 'flush') await this._flush(st);
        return;
      }
    })().finally(() => { st.aiRelaunch = null; });
    return st.aiRelaunch;
  }

  async _cursor(st) {
    if (typeof st.adapter.transcriptCursor !== 'function') return undefined;
    try { return await withTimeout(st.adapter.transcriptCursor(this._ctx(st)), 1000, 'cursor'); }
    catch { return undefined; }
  }

  // ── 交接 ───────────────────────────────────────────────────────────────────

  _serial(sessionId, fn) {
    const prev = this.locks.get(sessionId) || Promise.resolve();
    // 排队与执行中的交接数：isBusy 据此判断（locks 的收尾在微任务里，不能直接拿来判断）。
    this.pendingOps.set(sessionId, (this.pendingOps.get(sessionId) || 0) + 1);
    const done = () => {
      const n = (this.pendingOps.get(sessionId) || 1) - 1;
      if (n > 0) { this.pendingOps.set(sessionId, n); return; }
      this.pendingOps.delete(sessionId);
      // m5 真实 Claude 压测（场景 12，5 次里 3 次）：交回收尾时（第 9 步放行之后、操作结束之前）又排进来一条，
      // 之后没人再冲待发箱，消息一直不发。忙时排进来的条目记一笔，最后一个串行操作结束后补冲一次。
      const st = this.states.get(sessionId);
      if (st?.flushAfterBusy) {
        st.flushAfterBusy = false;
        setTimeout(() => {
          if (this.states.get(sessionId) !== st || st.phase !== 'active' || !st.outbox.pendingCount()) return;
          this._diag(st, 'flush-after-busy', { pending: st.outbox.pendingCount() });
          this._serial(sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
        }, 0);
      }
    };
    // 交接鲁棒化：看门狗判定某次操作卡死时会「放弃」它（_abandonSerial）——锁立即让出，卡住的操作醒来后按 epoch 自行作废。
    const next = prev.then(() => {
      let drop;
      const abandoned = new Promise(resolve => { drop = () => resolve({ ok: false, superseded: true, abandoned: true, quiet: true }); });
      const set = this.abandoners.get(sessionId) || new Set();
      set.add(drop); this.abandoners.set(sessionId, set);
      return Promise.race([Promise.resolve().then(fn), abandoned]).finally(() => {
        set.delete(drop); if (!set.size && this.abandoners.get(sessionId) === set) this.abandoners.delete(sessionId);
      });
    }).finally(done);
    const tail = next.catch(() => {});
    this.locks.set(sessionId, tail);
    tail.then(() => { if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId); });
    return next;
  }

  /**
   * @param {string} sessionId
   * @param {'pty'|'structured'} to
   * @param {{reason?:string, auto?:boolean}} [o]
   * @returns {Promise<{ok:boolean, error?:string, channel?:string}>}
   */
  takeover(sessionId, to, { reason = null, auto = false, when = null, immediate = undefined, cols = null, rows = null, cold = false, keep = false } = {}) {
    const st = this.states.get(sessionId);
    if (st && (cols || rows)) st.dims = { cols: cols || null, rows: rows || null };
    // 修订 6 K2：用户点「接管 / 交回」时回合在跑，默认等本轮结束（when='after-turn'）；immediate / when='now' 才打断。
    const now = when === 'now' || immediate === true;
    // #1359/#1362：收到过 AI 派来消息的 Antigravity 会话此后只走终端，不再交回结构化（含手动点「交回」）。
    if (st && to === 'structured' && st.channel !== 'structured' && this._aiTerminalOnly(st)) {
      st.reason = '这个 Antigravity 会话收到过 AI 派来的消息，此后只在终端里跑，不再交回卡片';
      this._diag(st, 'handback-refused', { why: 'ai-terminal-only' });
      this._emit(st);
      // quiet：原因写在状态行（一句人话），不弹带内部代号的错误提示（m5 压测 s5：toast「收起真实终端没有完成：ai-terminal-only」）。
      return Promise.resolve({ ok: false, error: 'ai-terminal-only', message: st.reason, quiet: true });
    }
    // 在跑的回合直接中断，结束旧进程、确认退出，同一原生 id 起目标进程。离开终端 3 分钟的静默收起（keep）和自动兜底照旧。
    if (st && !auto && !keep && this._directMode(st, to)) return this.directSwitch(sessionId, to, st.dims || {});
    if (st && !auto && !now && this._shouldDefer(st, to, { cold })) {
      const r = this._defer(st, to, reason, { cold });
      // 负责人 #1808 P2-2：由「离开终端 3 分钟」发起的延后收起，用户回到终端视图就撤销（noteView）。
      if (keep && st.deferred && st.deferred.why !== 'card-queued') st.deferred.byKeep = true;
      return Promise.resolve(r);
    }
    if (st?.deferred) this._clearDeferred(st, 'superseded');
    if (st?.hotAttachFailed) { st.hotAttachFailed = null; this._emit(st); }
    return this._serial(sessionId, () => this._takeover(sessionId, to, { reason, auto, cold, interrupt: now, keep }));
  }

  // 直接切换只给 Claude（结构化 ↔ 终端都是同一原生 id 冷启动）；配置 runtime.channelSwitch=handoff 退回原交接流程。
  _directMode(st, to) {
    if (!['pty', 'structured'].includes(to) || st.channel === 'pty-attached') return false;
    if (registry.channelFamily?.(st.kind) !== 'claude') return false;
    // 宿主没提供这个开关（旧宿主、单测替身）按原交接流程；生产宿主 core/session-channel-host.js 默认 direct。
    if (typeof this.host.channelSwitchMode !== 'function') return false;
    let mode = 'direct';
    try { mode = this.host.channelSwitchMode() || 'direct'; } catch {}
    return mode !== 'handoff';
  }

  /**
   * 直接切换：不排队、不等回合结束、不核对记录。作废在途交接（epoch+1）→ 回合在跑就记一句「已中断当前回合」
   *
   * → 就绪后放行待发箱（待发的话不丢）。
   * @returns {Promise<{ok:boolean, channel?:string, interrupted?:boolean, ms?:number, error?:string}>}
   */
  directSwitch(sessionId, to, { cols = null, rows = null } = {}) {
    const st = this.states.get(sessionId);
    if (!st) return Promise.resolve({ ok: false, error: '会话不在通道控制下' });
    // 审查 1：原地重启（换模型 / 换号）自己会拉起进程，这时再切就会出现两个写入方。
    if (st.restarting) return Promise.resolve({ ok: false, busy: true, error: '会话正在重启（' + st.restarting.reason + '），稍后再切换' });
    if (st.closed) return Promise.resolve({ ok: false, superseded: true, quiet: true });
    if (st.channel === to && st.phase === 'active') {
      if (to === 'pty' && !st.manual) { st.manual = true; this._setChannel(st); }
      this._emit(st);
      return Promise.resolve({ ok: true, channel: to });
    }
    // 上一次切换 / 强制出口还在跑：同方向直接复用，反方向等它落定再切（不并跑，免得先后拉起两个进程）。
    if (st.forcing) {
      if (st.forcingTo === to) return st.forcing;
      const prev = st.forcing;
      return Promise.resolve(prev).catch(() => {}).then(() => (this.states.get(sessionId) === st && !st.closed
        ? this.directSwitch(sessionId, to, { cols, rows }) : { ok: false, superseded: true, quiet: true }));
    }
    this._clearDeferred(st, 'direct');
    st.forcingTo = to;
    const run = this._directSwitch(st, to, { cols, rows }).finally(() => { if (st.forcing === run) { st.forcing = null; st.forcingTo = null; } });
    st.forcing = run;
    return run;
  }

  async _directSwitch(st, to, { cols, rows }) {
    const started = this.now();
    const ctx = this._ctx(st);
    const from = st.channel;
    let turnWasActive = false;
    try { turnWasActive = !!this.host.isTurnActive?.(st.sessionId) || st.inflightSends > 0; } catch {}
    st.epoch += 1;
    const live = this._token(st, ctx);
    st.phase = 'handing-off';
    st.handoffTo = to;
    const label = to === 'pty' ? '正在打开真实终端' : '正在回到卡片';
    this._step(st, 1, 3, 2, label);
    this._diag(st, 'direct-switch', { from, to, turnWasActive });
    // 审查 2：上面 epoch+1 已作废在途的交接 / 回滚；再有界等它们让出串行锁（含正在发的补发），
    // 免得它们收尾时清掉下面要写的交接标记，或往刚被结束的进程里发话。
    const busyTail = this.locks.get(st.sessionId);
    if (busyTail) await Promise.race([Promise.resolve(busyTail).catch(() => {}), sleep(DIRECT_LOCK_WAIT_MS)]);
    if (!live()) return { ok: false, superseded: true, quiet: true };
    const pids = await this._killAll(st, ctx, from, to, { deferTree: true });
    // 用户亲手点的切换，中断是他要的：不报「回合被切断」（那会触发自动续跑，自己往终端里续一句）。
    // 要不要接着做由他点状态行的「继续被中断的这一轮」决定（2026-12-03 负责人 #124：不自动发）。
    if (turnWasActive) this._diag(st, 'direct-switch-turn-interrupted', { to });
    // 底线：旧进程确认退出后才起新进程。等不到就停下，不冒两个进程同时写记录的险。
    // 根进程通常在适配器停止后就已退出：先短等；没退干净再等按快照收进程树做完，然后照常等满上限。
    let gone = await this._waitSourceGone(st, from, pids, DIRECT_QUICK_EXIT_MS);
    if (!gone.ok) { await Promise.resolve(st.treeKill).catch(() => {}); gone = await this._waitSourceGone(st, from, pids, DIRECT_EXIT_WAIT_MS); }
    if (!live()) return { ok: false, superseded: true, quiet: true };
    if (!gone.ok) {
      st.phase = 'failed'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      st.reason = '旧进程没能退出，为免两个进程同时写记录，没有打开新的。可以再点一次，或在「⋯」里点「强制用终端打开」';
      this._diag(st, 'direct-old-alive', { alive: gone.alive, ms: this.now() - started });
      this._emit(st);
      return { ok: false, error: st.reason, channel: st.channel };
    }
    st.fence = this.lease.acquire(st.key, to, {}, { force: true }).fence;
    st.channel = to;
    st.manual = to === 'pty'; st.auto = false;
    this._setChannel(st);
    this._persistHandoff(st, from, to, 'handing-off', { force: true, pids: [...new Set(pids)] });
    this._step(st, 2, 3, 2, label);
    let userAction = null, soft = false;
    try {
      const resumeId = st.adapter.nativeId(ctx.info);
      if (to === 'pty') {
        await withTimeout(st.adapter.startPty(ctx, { resumeId, attach: false, cols, rows, force: true }), 30000, '终端 30 秒内没起来');
      } else {
        const cap = Math.max(ROLLBACK_START_MS, Number(st.adapter.structuredReadyTimeoutMs) || 0);
        await withTimeout(st.adapter.startStructured(ctx, { resumeId }), cap, '卡片通道没能拉起');
      }
      if (!live()) return { ok: false, superseded: true, quiet: true };
      this._bindAfterStart(st);
      this._step(st, 3, 3, 1, label);
      if (to === 'pty') {
        // 认出就绪就算可打字：就绪后再观察 2 秒启动遮挡只在有待发的话要送进终端时才做（免得把排队的话打进弹窗），
        // 没有待发的话不让用户多等这 2 秒。
        const observe = st.outbox.pendingCount() > 0;
        // 认不出就绪最多等 DIRECT_READY_MS 就把终端交给用户（真机 20 次里 2 次就绪画面没认出、干等满 20 秒）：
        // 终端本身已在眼前，按「还在启动中」处理，待发的话留到认出就绪再放行。
        // 屏幕上还一个字都没有（机器满载时 Claude 起得慢）就接着等满 20 秒，不在 8 秒处把正在启动的终端判死重开
        // （真机 40 次里 8 次在 8 秒处空屏被重开，反而更慢）。
        const readyOnce = ms => this._readyWithPrelude(st, ctx, 'pty', ms, '终端启动提示没认出来', observe ? {} : { deadline: 0 });
        try {
          try { await readyOnce(DIRECT_READY_MS); }
          catch (first) {
            if (first?.code === 'SUPERSEDED' || first?.userAction || !this._screenBlank(ctx)) throw first;
            this._diag(st, 'direct-ready-wait-more', { ms: DIRECT_READY_MS });
            await readyOnce(20000 - DIRECT_READY_MS);
          }
        }
        catch (readyError) {
          if (readyError?.code === 'SUPERSEDED') throw readyError;
          if (readyError?.userAction) userAction = readyError;
          else if (this._screenBlank(ctx)) throw Object.assign(new Error('终端没有任何输出，可能没能启动'), { code: 'PTY_SILENT' });
          else soft = true;
        }
      } else {
        const cap = Math.max(ROLLBACK_START_MS, Number(st.adapter.structuredReadyTimeoutMs) || 0);
        await withTimeout(st.adapter.ready(ctx, 'structured'), cap, '卡片通道没能就绪');
      }
      if (!live()) return { ok: false, superseded: true, quiet: true };
    } catch (error) {
      if (error?.code === 'SUPERSEDED' || !live()) return { ok: false, superseded: true, quiet: true };
      this._diag(st, 'direct-switch-failed', { to, error: error.message, ms: this.now() - started });
      // 起不来：沿用粗暴收口（卡片再试一次，仍不行退终端；终端也不行停在 failed 并给重试入口）。
      // 收口自己会登记 forcing：先把这次切换的登记让出来，否则收口会等到自己身上。
      st.forcing = null; st.forcingTo = null;
      const r = await this._converge(st, to, error, 'direct-failed');
      // 审查 3：本想回卡片、最后落在终端——卡片里排着的话改送进终端，不滞留。
      if (to === 'structured' && st.channel === 'pty' && this.states.get(st.sessionId) === st) this._releaseCardQueue(st, r);
      return r;
    }
    st.phase = 'active'; st.needsTerminal = null; st.readyPending = false;
    st.userActionPending = !!userAction;
    st.reason = userAction ? `${userAction.message}（就在下方终端）。完成后点「后台」交回卡片`
      : turnWasActive ? (to === 'pty' ? '已中断当前回合，切到终端' : '已中断当前回合，回到卡片')
        : soft ? '终端已打开，还在启动中' : null;
    st.carried = this._carried(ctx);
    st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
    if (to === 'pty') this._watchTerminalKeep(st);
    else { this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null; this.policy.reset(st.sessionId); }
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    st.interruptedTurn = turnWasActive && to === 'pty' && !userAction ? { at: this.now(), epoch: st.epoch } : null;
    const ms = this.now() - started;
    this._diag(st, 'direct-switch-done', { from, to, ms, interrupted: turnWasActive, soft, userAction: !!userAction });
    this._emit(st);
    // 「已中断」提示留一会儿就收起，不常驻状态行。
    if (turnWasActive && !userAction) {
      const said = st.reason, epoch = st.epoch;
      const t = setTimeout(() => { if (this.states.get(st.sessionId) === st && st.epoch === epoch && st.reason === said) { st.reason = null; this._emit(st); } }, DIRECT_NOTICE_MS);
      t.unref?.();
    }
    // 切换结果先回给界面（按钮立刻恢复可点），待发的话在串行段里接着放行，不让界面等补发。
    if (to === 'pty' && soft && !userAction) this._holdUntilReady(st, ctx);
    else if (!userAction) this._serial(st.sessionId, () => this._flush(st, { sourceExited: true })).catch(error => this._diag(st, 'direct-flush-failed', { error: error.message }));
    return { ok: true, channel: to, interrupted: turnWasActive, ms, ...(userAction ? { userAction: true } : {}) };
  }

  async _waitSourceGone(st, from, pids, ms) {
    const gone = await this._waitPidsGone(pids, ms);
    if (!gone.ok || (pids || []).length || from !== 'structured' || typeof this.host.isChannelDead !== 'function') return gone;
    const deadline = Date.now() + ms;
    const dead = () => { try { return !!this.host.isChannelDead(st.sessionId); } catch { return true; } };
    while (!dead() && Date.now() < deadline) await sleep(100);
    return dead() ? gone : { ok: false, alive: ['structured-unconfirmed'] };
  }

  _interruptedVisible(st) {
    const it = st.interruptedTurn;
    if (!it || st.channel !== 'pty' || st.phase !== 'active' || st.epoch !== it.epoch) return false;
    if (Number(st.lastTerminalTypedAt) > it.at) return false;
    try { if (this.host.isTurnActive?.(st.sessionId)) return false; } catch {}
    return true;
  }

  /**
   *
   * @returns {Promise<object>} submit 的结果；没有可继续的回合时 {ok:false}
   */
  async continueInterrupted(sessionId) {
    const st = this.states.get(sessionId);
    if (!st || !this._interruptedVisible(st)) return { ok: false, error: '没有可继续的被中断回合' };
    // 先同步收起（防双击双发）；没发出去就把按钮还回来，让用户能再点（审查 12-03 第 2 条）。
    const marker = st.interruptedTurn;
    st.interruptedTurn = null;
    this._diag(st, 'continue-interrupted', {});
    this._emit(st);
    let r;
    try { r = await this.submit(sessionId, CONTINUE_INTERRUPTED_TEXT, 'user', { viewOrigin: 'terminal', clientSubmissionId: 'continue-' + this.now().toString(36) }); }
    catch (error) { r = { ok: false, error: error.message }; }
    if (r && r.ok === false && this.states.get(sessionId) === st && st.epoch === marker.epoch && !st.interruptedTurn
      && !(Number(st.lastTerminalTypedAt) > marker.at)) {
      st.interruptedTurn = marker;
      this._diag(st, 'continue-interrupted-failed', { error: String(r.error || r.message || '').slice(0, 120) });
      this._emit(st);
    }
    return r;
  }

  // 有界等待这些进程都退出（Windows 上 process.kill(pid, 0) 查存在；查不到权限按仍在处理）。
  async _waitPidsGone(pids, ms) {
    const list = [...new Set((pids || []).filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid))];
    const exists = typeof this.pidAlive === 'function' ? this.pidAlive
      : pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
    const alive = () => list.filter(pid => { try { return !!exists(pid); } catch { return true; } });
    const deadline = Date.now() + ms;
    let left = alive();
    while (left.length && Date.now() < deadline) { await sleep(100); left = alive(); }
    return { ok: !left.length, alive: left };
  }

  // 延后只用于冷接（会停掉正在跑的进程）；Codex 热接、挂接后的交回都不打断回合，不延后。
  _shouldDefer(st, to, { cold = false } = {}) {
    if (!['pty', 'structured'].includes(to) || st.phase !== 'active' || st.channel === to) return false;
    // 负责人 #486：Codex 挂接中终端里有待确认的审批 → 交回不迁移审批、不杀 TUI，按 K2 延后：确认且该回合结束后自动交回。
    if (st.channel === 'pty-attached') return to === 'structured' && this._approvalPending(st);
    if (to === 'pty' && st.adapter.hotAttach && st.channel === 'structured' && !cold) return false;
    if (st.inflightSends > 0) return true;
    try { return !!this.host.isTurnActive?.(st.sessionId); } catch { return false; }
  }

  _defer(st, to, reason, { cold = false, why: forced = null } = {}) {
    const why = forced || (st.channel === 'pty-attached' && this._approvalPending(st) ? 'terminal-approval' : 'turn');
    if (st.deferred && st.deferred.to === to) {
      if (why === 'card-queued' && st.deferred.why !== 'card-queued') { st.deferred.why = 'card-queued'; st.deferred.byKeep = false; this._emit(st); }
      return { ok: true, deferred: true, deferredTo: to, deferReason: st.deferred.why };
    }
    this._clearDeferred(st, 'replaced');
    if (st.hotAttachFailed) st.hotAttachFailed = null;
    st.deferred = { to, reason, cold, why, at: this.now() };
    st.deferTimer = setInterval(() => this._checkDeferred(st), DEFER_POLL_MS);
    st.deferTimer.unref?.();
    this._diag(st, 'deferred', { to, why });
    this._emit(st);
    return { ok: true, deferred: true, deferredTo: to, deferReason: why };
  }

  // 适配器（Codex）报告终端里是否有待确认的审批；没实现按没有。
  _approvalPending(st) {
    try { return !!st.adapter.terminalApprovalPending?.(this._ctx(st)); } catch { return false; }
  }

  _checkDeferred(st) {
    const d = st.deferred;
    if (!d || this.states.get(st.sessionId) !== st) return this._clearDeferred(st, 'gone');
    let active = true;
    try { active = !!this.host.isTurnActive?.(st.sessionId); } catch { active = false; }
    if (st.inflightSends > 0 && st.channel !== 'pty-attached') active = true; // 在途提交没落定前不交接
    // 挂接中的延后交回：审批确认了、且终端那一轮也结束了才交回。
    if (st.channel === 'pty-attached') {
      const pending = this._approvalPending(st);
      if (pending !== !!st.lastApprovalPending) { st.lastApprovalPending = pending; this._emit(st); }
    }
    // #1808 P2-3：Claude 终端里等你确认的变化推给界面（卡片排队提示「终端在等你确认」）。
    if (st.channel === 'pty') {
      const needs = this._terminalNeedsInput(st);
      if (needs !== !!st.lastNeedsInput) { st.lastNeedsInput = needs; this._emit(st); }
    }
    if (!active && st.channel === 'pty-attached') {
      active = this._approvalPending(st);
      if (!active) { try { active = !!st.adapter.remoteTurnActive?.(this._ctx(st)); } catch { active = true; } }
    }
    if (active || st.phase !== 'active' || st.restarting || st.forcing) return;
    this._clearDeferred(st, 'turn-ended');
    this._diag(st, 'deferred-run', { to: d.to });
    this._serial(st.sessionId, () => this._takeover(st.sessionId, d.to, { reason: d.reason, auto: false, cold: !!d.cold, keep: !!d.byKeep }))
      .then(r => { if (d.to === 'structured' && (!r || r.ok === false)) this._releaseCardQueue(st, r); })
      .catch(error => { if (d.to === 'structured') this._releaseCardQueue(st, { error: error?.message }); });
  }

  // 负责人 #1799 ③：卡片里排队等「本轮结束交回」的话，交回没成、仍在真实终端时不再扣着——改为送进终端（不丢、不重复），
  // 状态行写明原因。
  _releaseCardQueue(st, result = null) {
    if (!this._cardQueueToTerminal(st, result)) return false;
    this._serial(st.sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
    return true;
  }

  // 负责人 #1852：交回没成、仍在真实终端——所有卡片来源、还没发的话一律改为送进终端（不论是交回前排的还是交回期间进来的），
  // 并撤掉为它们登记的「本轮结束后交回」（否则会无谓地再交回一次）。只改来源，发出由调用方的冲刷负责。
  _cardQueueToTerminal(st, result = null) {
    if (this.states.get(st.sessionId) !== st || st.channel !== 'pty') return false;
    // agy #1914 P1-4：只在健康的真实终端里改送——交接中 / 失败 / 重启中 / 正在强制打开时不动（等它落定后由冲刷处理）。
    if (st.phase !== 'active' || st.restarting || st.forcing) return false;
    const ids = this._cardQueued(st).map(e => e.id);
    if (!ids.length) return false;
    for (const id of ids) { st.outbox.note(id, { payload: { viewOrigin: 'terminal' } }); (st.cardDeferTried ||= new Set()).add(id); }
    if (st.deferred?.why === 'card-queued') this._clearDeferred(st, 'card-queue-to-terminal');
    const why = result?.error || result?.message || null;
    st.reason = `没能回到卡片${why ? `（${String(why).slice(0, 80)}）` : ''}：排队的话已改送进真实终端`;
    this._diag(st, 'card-queue-to-terminal', { count: ids.length, error: result?.error || null });
    this._emit(st);
    return true;
  }

  _clearDeferred(st, why) {
    if (st.deferTimer) { clearInterval(st.deferTimer); st.deferTimer = null; }
    if (!st.deferred) return false;
    this._diag(st, 'deferred-cleared', { to: st.deferred.to, why });
    st.deferred = null;
    this._emit(st);
    return true;
  }

  /** 宿主看到回合结束事件时调用：延后的接管立即执行（不必等下一次轮询）。 */
  noteTurnEnded(sessionId) { const st = this.states.get(sessionId); if (st?.deferred) this._checkDeferred(st); }

  /**
   *
   * 只用于状态行显示「待发 N 条 · 交回后发出」，不参与放行。n=0 清掉。
   */
  setHeldElsewhere(sessionId, key, n) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    const count = Math.max(0, Number(n) || 0);
    st.heldElsewhere ||= {};
    if ((st.heldElsewhere[key] || 0) === count) return true;
    if (count) st.heldElsewhere[key] = count; else delete st.heldElsewhere[key];
    this._emit(st);
    return true;
  }

  /**
   * W-B：排队气泡上的「打断并立即发送」。Claude / Antigravity：打断终端这一轮并立即交回，交回后发出排队的话；
   * Codex 热附着：打断正在跑的那一轮，结束后由放行发出。
   */
  async sendQueuedNow(sessionId) {
    const st = this.states.get(sessionId);
    if (!st) return { ok: false, error: '会话不在通道控制下' };
    this._diag(st, 'send-now', { channel: st.channel });
    if (st.phase === 'handing-off') {
      await this._serial(sessionId, () => null).catch(() => {});
      if (this.states.get(sessionId) !== st || st.phase === 'handing-off') return { ok: false, error: '正在切换通道，稍后再试' };
    }
    if (st.channel === 'pty') {
      const r = await this.takeover(sessionId, 'structured', { when: 'now' });
      if ((!r || r.ok === false) && st.channel === 'pty') this._releaseCardQueue(st, r);
      return r;
    }
    if (st.channel === 'pty-attached') {
      try { await this.host.interrupt?.(sessionId); } catch {}
      try { await st.adapter.interruptRemote?.(this._ctx(st)); } catch {}
      this._watchAttachedRelease(st);
      return { ok: true };
    }
    // 启动失败后点「重试」：按兜底策略重连（再失败转终端），连上后待发箱按序发出。
    let dead = false;
    try { dead = st.channel === 'structured' && !!this.host.isChannelDead?.(sessionId); } catch {}
    if (dead) {
      this._diag(st, 'start-retry', { pending: st.outbox.pendingCount() });
      const reason = st.startFailReason || '重试连接';
      st.startFailReason = null; this._emit(st);
      const r = await this.onStructuredExit(sessionId, { reason, dead: true }).catch(error => ({ ok: false, error: error.message }));
      return r && r.ignored ? { ok: true } : (r || { ok: false });
    }
    await this._serial(sessionId, () => this._flush(st, { sourceExited: false })).catch(() => {});
    return { ok: true };
  }

  /**
   * W-B：界面报告用户是不是正看着这个会话的真实终端。离开后满 TERMINAL_KEEP_MS、没有回合在跑、没有排队
   * → 静默交回结构化（Codex 热附着：结束 TUI 客户端）。只切视图永远不收终端、不打断回合。
   */
  noteView(sessionId, viewing) {
    const st = this.states.get(sessionId);
    if (!st) return false;
    const now = this.now();
    if (viewing) {
      st.viewingTerminal = true; st.terminalLeftAt = null;
      // 负责人 #1808 P2-2：3 分钟收起碰上回合被登记成「本轮结束后收起」，用户回到终端视图就撤销它。
      if (st.deferred?.byKeep && st.deferred.to === 'structured') this._clearDeferred(st, 'viewing-terminal');
    }
    else if (st.viewingTerminal !== false) { st.viewingTerminal = false; st.terminalLeftAt = now; }
    this._diag(st, 'view', { viewing: !!viewing });
    if (['pty', 'pty-attached'].includes(st.channel)) this._watchTerminalKeep(st);
    return true;
  }

  _watchTerminalKeep(st) {
    if (st.terminalKeepTimer) return;
    if (st.terminalLeftAt == null && st.viewingTerminal !== true) st.terminalLeftAt = this.now();
    st.terminalKeepTimer = setInterval(() => this._checkTerminalKeep(st), this.terminalKeepCheckMs || TERMINAL_KEEP_CHECK_MS);
    st.terminalKeepTimer.unref?.();
  }

  _stopTerminalKeep(st) {
    if (st.terminalKeepTimer) { clearInterval(st.terminalKeepTimer); st.terminalKeepTimer = null; }
  }

  _stopAttachedRelease(st) {
    if (st.attachedReleaseTimer) { clearInterval(st.attachedReleaseTimer); st.attachedReleaseTimer = null; }
  }

  _checkTerminalKeep(st) {
    if (this.states.get(st.sessionId) !== st || !['pty', 'pty-attached'].includes(st.channel)) return this._stopTerminalKeep(st);
    this._syncTerminalSignals(st);
    if (st.channelPrimary !== 'structured' || this._aiTerminalOnly(st)) return;
    // 自动兜底 / 粗暴收口开的终端留在终端，直到用户自己「回到卡片」（设计 2.5）；避免每 3 分钟交回失败再收口一次。
    if (st.auto) return;
    // 真机 K2：离开终端后一直没收起时，诊断里要看得出卡在哪一条（变化时记一次）。
    const wait = why => { if (st.keepWaitWhy !== why) { st.keepWaitWhy = why; if (why) this._diag(st, 'terminal-keep-wait', { why }); } };
    const blockedBy = st.viewingTerminal ? 'viewing' : st.phase !== 'active' ? 'phase' : st.restarting ? 'restarting'
      : st.forcing ? 'forcing' : st.deferred ? 'deferred' : null;
    if (blockedBy) return wait(blockedBy);
    const now = this.now();
    // agy #1880 P1-4：先判忙——回合在跑的每一刻都刷新离开时刻，3 分钟从这一轮结束才开始算（不会结束 5 秒就收起）。
    const busy = st.channel === 'pty' ? this._terminalTurnActive(st) : this._attachedTurnActive(st);
    if (busy) { if (st.terminalLeftAt != null) st.terminalLeftAt = now; return wait(st.inflightSends > 0 ? 'inflight-send' : 'turn'); }
    const last = Math.max(st.terminalLeftAt || 0, st.lastTerminalInputAt || 0);
    if (!last || now - last < (this.terminalKeepMs ?? TERMINAL_KEEP_MS)) return wait(st.lastTerminalInputAt > (st.terminalLeftAt || 0) ? 'recent-input' : 'counting');
    // 只等还没发出的排队条目；已发出待核对的（sent / unsure）交回时由冲刷按会话记录核对，不挡收起。
    if (this._queuedCount(st) > 0) return wait('outbox');
    wait(null);
    this._stopTerminalKeep(st);
    this._diag(st, 'terminal-keep-return', { idleMs: now - last, channel: st.channel });
    this.takeover(st.sessionId, 'structured', { reason: null, keep: true }).catch(() => {});
  }

  // 待发箱里还没发出的条数（pending）；已发出待核对的不算。
  _queuedCount(st) { return st.outbox.list().filter(e => e.state === 'pending').length; }

  // agy #1880 P1-5：终端里待确认（Codex 挂接的终端审批、Claude 终端等你确认）有变化就推给界面——不只在登记了延后时同步。
  _syncTerminalSignals(st) {
    if (st.channel === 'pty-attached') {
      const pending = this._approvalPending(st);
      if (pending !== !!st.lastApprovalPending) { st.lastApprovalPending = pending; this._emit(st); }
    } else if (st.channel === 'pty') {
      const needs = this._terminalNeedsInput(st);
      if (needs !== !!st.lastNeedsInput) { st.lastNeedsInput = needs; this._emit(st); }
    }
  }

  // 静默交回的条件（串行段内复核用）：不满足时返回原因。
  _keepAbortReason(st) {
    if (!['pty', 'pty-attached'].includes(st.channel)) return 'channel';
    if (st.phase !== 'active' || st.forcing) return 'phase';
    if (st.viewingTerminal) return 'viewing';
    if (st.deferred) return 'deferred';
    if (st.channel === 'pty' ? this._terminalTurnActive(st) : this._attachedTurnActive(st)) return 'turn';
    if (this._queuedCount(st) > 0) return 'outbox';
    const last = Math.max(st.terminalLeftAt || 0, st.lastTerminalInputAt || 0);
    if (!last || this.now() - last < (this.terminalKeepMs ?? TERMINAL_KEEP_MS)) return 'recent';
    return null;
  }

  // 负责人 #1808 P2-1：交回没成、回到（或留在）真实终端——3 分钟计时从现在重新开始。
  _restartTerminalKeep(st) {
    if (!['pty', 'pty-attached'].includes(st.channel)) return;
    st.terminalLeftAt = st.viewingTerminal ? null : this.now();
    this._watchTerminalKeep(st);
  }

  // Codex 热附着：「这一轮结束后发送」的放行——轮询到两边都空闲就冲刷待发箱（只发 attached-turn 排的）。
  _watchAttachedRelease(st) {
    if (st.attachedReleaseTimer) return;
    st.attachedReleaseTimer = setInterval(() => {
      if (this.states.get(st.sessionId) !== st || st.channel !== 'pty-attached' || !st.outbox.list().some(e => e.state === 'pending')) {
        clearInterval(st.attachedReleaseTimer); st.attachedReleaseTimer = null; return;
      }
      if (st.phase !== 'active' || this._attachedTurnActive(st) || st.attachedReleasing) return;
      // 负责人 #1799 ②：放行一条会开新回合，后面的又被忙态挡住——不停表，直到待发箱清空或离开挂接。
      st.attachedReleasing = true;
      this._serial(st.sessionId, () => this._flush(st, { sourceExited: false }))
        .catch(() => {}).finally(() => { st.attachedReleasing = false; });
    }, DEFER_POLL_MS);
    st.attachedReleaseTimer.unref?.();
  }

  /**
   * W-B → W-A：打开真实终端并把 text 送进终端（text 为空只打开）。结构化时：空闲冷接；回合进行中自动等本轮结束再开。
   * 已在真实终端：直接送进终端。等待上限 10 分钟。
   */
  async openTerminalAndType(sessionId, text = '', { cols = null, rows = null, timeoutMs = 10 * 60 * 1000 } = {}) {
    const st = this.states.get(sessionId);
    // #1942 ②：要拦的命令不先打开终端。
    const blocked = st && text ? this._slashBlocked(st, text) : null;
    if (blocked) return { ok: false, notSent: true, blocked: true, typed: false, error: 'slash-blocked', message: blocked };
    if (!st) return text ? { ok: true, typed: true, ...(await this.host.deliver(sessionId, text, { source: 'user', options: { viewOrigin: 'terminal' } })) } : { ok: true };
    if (st.channel === 'structured') {
      const r = await this.takeover(sessionId, 'pty', { cols, rows });
      if (r && r.ok === false && !r.deferred) return { ok: false, error: r.error || 'open-failed', message: r.message || r.error || '真实终端没打开' };
      const deadline = this.now() + timeoutMs;
      while (!(['pty', 'pty-attached'].includes(st.channel) && st.phase === 'active')) {
        if (this.states.get(sessionId) !== st) return { ok: false, error: 'session-closed', message: '会话已关闭' };
        if (this.now() > deadline) return { ok: false, error: 'timeout', message: '等这一轮结束超过 10 分钟，真实终端没打开' };
        if (!st.deferred && st.phase === 'active' && st.channel === 'structured') return { ok: false, error: 'open-failed', message: st.reason || '真实终端没打开' };
        await sleep(300);
      }
    }
    if (!text) return { ok: true, typed: false };
    const sent = await this.submit(sessionId, text, 'user', { viewOrigin: 'terminal', waitForCliReady: true });
    if (sent?.blocked) return { ...sent, typed: false };
    return { ...(sent || {}), ok: sent?.ok !== false, typed: sent?.ok !== false };
  }

  /** 取消「本轮结束后接管 / 交回」。 */
  cancelDeferred(sessionId) {
    const st = this.states.get(sessionId);
    return !!st && this._clearDeferred(st, 'cancelled');
  }

  async _takeover(sessionId, to, { reason, auto, cold = false, interrupt = false, keep = false }) {
    const st = this.states.get(sessionId);
    if (!st) return { ok: false, error: '会话不在通道控制下' };
    if (!['pty', 'structured'].includes(to)) return { ok: false, error: '未知目标通道：' + to };
    if (st.restarting) return { ok: false, busy: true, error: '会话正在重启（' + st.restarting.reason + '），稍后再切换' };
    // 绝不与它并跑（否则 fence+1 作废强制出口、先后拉起两个进程）。
    if (st.forcing) {
      await Promise.resolve(st.forcing).catch(() => {});
      if (this.states.get(sessionId) !== st || st.closed) return { ok: false, superseded: true, quiet: true };
      if (st.forcing) return { ok: false, busy: true, quiet: true, channel: st.channel };
    }
    // 负责人 #1825 ②：静默交回（离开终端满 3 分钟）进了串行段再复核一次——排队等锁期间用户回到终端、
    // 终端开始了一轮、或有话待发，就放弃这次交回，绝不打断、关终端；3 分钟从现在重新计。
    if (keep) {
      const why = this._keepAbortReason(st);
      if (why) {
        this._diag(st, 'terminal-keep-skip', { why });
        this._restartTerminalKeep(st);
        return { ok: false, skipped: true, why, channel: st.channel };
      }
    }
    if (to === 'structured' && st.channel !== 'structured' && this._aiTerminalOnly(st)) {
      this._diag(st, 'handback-refused', { why: 'ai-terminal-only', inner: true });
      st.reason = '这个 Antigravity 会话收到过 AI 派来的消息，此后只在终端里跑，不再交回卡片';
      this._emit(st);
      return { ok: false, error: 'ai-terminal-only', message: st.reason, quiet: true };
    }
    if (to === 'structured') { this.policy.reset(sessionId); st.auto = false; }
    if (st.channel === to && st.phase === 'active') {
      if (to === 'pty' && !auto && !st.manual) { st.manual = true; this._setChannel(st); }
      this._emit(st);
      return { ok: true, channel: to };
    }
    if (to === 'structured' && st.channel === 'pty-attached') return this._detach(st, { interrupt });
    if (to === 'pty' && st.adapter.hotAttach && !auto && !cold && st.channel === 'structured') {
      const hot = await this._hotAttach(st, reason);
      if (hot.ok || hot.superseded) return hot;
      // 修订 6 K5：回合进行中热接失败 → 不静默改冷接（冷接会打断回合），停下给两个选择；空闲时直接退到冷接。
      let busy = hot.turnActive;
      if (busy == null) { try { busy = !!(this.host.isTurnActive?.(sessionId) || await st.adapter.remoteTurnActive?.(this._ctx(st))); } catch { busy = true; } }
      const allowCold = hot.coldFallbackAllowed ?? !busy;
      this._diag(st, 'hot-attach-failed', { error: hot.error, busy: !!busy, allowCold });
      if (!allowCold) {
        st.hotAttachFailed = { error: hot.error, at: this.now(), choices: ['cold-after-turn', 'cold-now'] };
        st.reason = `终端没挂上（${hot.error}）。可以选「本轮结束后冷接」或「立即冷接（会打断）」`;
        this._emit(st);
        return { ok: false, hotAttachFailed: true, turnActive: true, coldFallbackAllowed: false,
          choices: ['cold-after-turn', 'cold-now'], error: hot.error, channel: st.channel };
      }
    }
    return this._cold(st, to, { reason, auto, idleOnly: keep });
  }

  // idleOnly（负责人 #1851 ②）：静默交回只在空闲时做，这里绝不打断回合（锁内复核已保证空闲，这是第二道保险）。
  async _cold(st, to, { reason, auto, idleOnly = false }) {
    const from = st.channel === 'pty-attached' ? 'structured' : st.channel;
    const started = this.now();
    const ctx = this._ctx(st);
    const family = registry.channelFamily?.(st.kind);
    const budgetMs = this._coldBudget(st, family, to);
    let bounded = (p, capMs, msg) => withTimeout(p, capMs, msg);
    // 交接完成（phase 回到 active）后状态行的原因改由结果决定，后续步骤不再覆盖。
    const step = (n, extra) => this._step(st, n, COLD_STEPS, ETA_SEC.cold, st.phase === 'active' && n > 8 ? undefined : reason, extra);
    let sourceStopped = false;
    let stopping = null;
    try {
      st.phase = 'handing-off';
      st.handoffTo = to;
      st.epoch += 1;
      this._token(st, ctx);
      bounded = this._budgeted(st, started + budgetMs, budgetMs);
      // 退出前 Hub 记录的回合状态（自动兜底时进程已死，记录的是死前最后一次状态）。
      const turnWasActive = !!(this.host.isTurnActive?.(st.sessionId) || this.host.wasTurnActive?.(st.sessionId));
      // 修订 4 第 2 条：停来源之前先把移交状态落盘（重启后能核对）。
      this._persistHandoff(st, from, to);
      step(1);
      step(2);
      // 负责人 #2008 ①：静默交回（idleOnly）到这里发现终端刚起了新一轮——直接放弃，不停终端、不收起，3 分钟重新计。
      if (idleOnly && (st.inflightSends > 0 || this.host.isTurnActive?.(st.sessionId))) {
        throw Object.assign(new Error('终端开始了新的一轮，这次不收起'), { code: 'KEEP_ABORT' });
      }
      if (!auto && !idleOnly && this.host.isTurnActive?.(st.sessionId)) {
        try { await bounded(this.host.interrupt?.(st.sessionId), 3000, 'interrupt 超时'); }
        catch (error) { if (error.code === 'HANDOFF_TIMEOUT' || error.code === 'SUPERSEDED') throw error; this._diag(st, 'interrupt-failed', { error: error.message }); }
        // 修订 3 B3：interrupt 之后有界等待来源落盘收尾（≤3 秒），再按进程树结束。
        await bounded(this._waitSettled(st, SETTLE_MS), SETTLE_MS + 1000, '等待收尾超时');
      }
      step(3);
      const stopSec = Math.round(STOP_TIMEOUT_MS / 1000);
      stopping = Promise.resolve(from === 'structured' ? st.adapter.stopStructured(ctx) : st.adapter.stopPty(ctx));
      await bounded(stopping, STOP_TIMEOUT_MS, `${from === 'structured' ? '结构化' : '终端'}进程未在 ${stopSec} 秒内退出`);
      sourceStopped = true;
      step(4);
      const tail = await bounded(this._tail(st, ctx), 6000, '读取会话记录超时');
      this._markUnknown(st, tail.danglingTool, turnWasActive);
      step(5);
      st.fence = this.lease.acquire(st.key, to, {}, { fromFence: st.fence }).fence;
      st.channel = to;
      // 持久化 fence 必须先于任何新的写入。
      this._setChannel(st);
      this._persistHandoff(st, from, to);
      step(6);
      const resumeId = st.adapter.nativeId(ctx.info);
      if (to === 'structured') await bounded(st.adapter.startStructured(ctx, { resumeId }), budgetMs, '目标通道启动超时');
      else await bounded(st.adapter.startPty(ctx, { resumeId, attach: false, ...(st.dims || {}) }), budgetMs, '目标通道启动超时');
      this._bindAfterStart(st);
      step(7);
      step(8);
      // 负责人 #1358（D2 遗留②）：去终端时目标 CLI 停在只能由用户本人处理的画面（首次设置 / 登录，适配器标 userAction），
      // 不再回退卡片——交接完成、停在终端，状态行告诉用户在下方终端做完再交回。有排队待发的消息时仍回退（不能把消息打进设置页）。
      let userAction = null;
      // 负责人 #1850：Claude 去终端时状态行显示「正在启动真实终端 · 已 N 秒」，60 秒无任何输出（适配器判）才回滚
      const showPtyTimer = to === 'pty' && (family === 'claude' || family === 'gemini');
      const readyCap = budgetMs;
      const readyMsg = to === 'pty' ? '终端启动提示没认出来' : `目标通道 ${Math.round(budgetMs / 1000)} 秒内未就绪`;
      let readyTick = null, readyEpoch = null;
      if (showPtyTimer) {
        const t0 = this.now(); readyEpoch = st.epoch;
        // 负责人 #1981 P2：只刷这次交接自己的状态——会话被注销 / 换了状态对象 / 被新交接取代就停
        const live = () => this.states.get(st.sessionId) === st && st.phase === 'handing-off' && st.epoch === readyEpoch;
        const show = () => { if (!live()) { clearInterval(readyTick); return; } st.stepDetail = `正在启动真实终端 · 已 ${Math.round((this.now() - t0) / 1000)} 秒`; this._emit(st); };
        show(); readyTick = setInterval(show, 1000); readyTick.unref?.();
      }
      let softReady = null;
      try { await bounded(this._readyWithPrelude(st, ctx, to, readyCap, readyMsg), readyCap, readyMsg); }
      catch (error) {
        // 交接鲁棒化：去终端时终端进程已经起来（第 6 步成功），就绪没认出来不再回滚——终端就是兜底的稳定态，
        // 用户看得见、能直接操作。停在只能本人处理的画面（登录 / 条款，userAction）时不放行待发箱。
        if (to !== 'pty' || error?.code === 'SUPERSEDED') throw error;
        if (error?.userAction) {
          userAction = error;
          this._diag(st, 'ready-needs-user', { code: error.code || null, reason: error.reason || null });
        } else if (this._screenBlank(ctx)) {
          // m5 压测 s5#6（满载）：终端进程根本没起来 / 启动命令丢了，屏幕一个字都没有——不按可用收口、不往空终端里放行，
          // 交给粗暴收口：结束全部进程、同一原生 id 重开一次终端。
          this._diag(st, 'ready-silent', { code: error.code || null, error: error.message });
          throw Object.assign(new Error('终端没有任何输出'), { code: 'PTY_SILENT' });
        } else {
          softReady = error;
          this._diag(st, 'ready-soft', { code: error.code || null, error: error.message });
        }
      } finally { if (readyTick) { clearInterval(readyTick); if (st.epoch === readyEpoch) st.stepDetail = null; } }
      st.phase = 'active';
      st.manual = to === 'pty' && !auto;
      st.auto = to === 'pty' && !!auto;
      if (to === 'pty') st.needsTerminal = null;
      st.carried = this._carried(ctx);
      if (to === 'pty') this._watchTerminalKeep(st); else { this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null; }
      st.userActionPending = !!userAction;
      st.readyPending = false;
      st.reason = userAction ? `${userAction.message}（就在下方终端）。完成后点「后台」交回卡片`
        : auto && to === 'pty' ? `已转到终端继续 · 原因：${reason || '结构化通道失败'}`
          : softReady ? '终端已打开，还在启动中' : null;
      this._setChannel(st);
      step(9);
      if (softReady && to === 'pty' && !userAction) this._holdUntilReady(st, ctx);
      else if (!userAction) await this._flush(st, { sourceExited: true });
      step(10);
      st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._diag(st, 'done', { from, to, ms: this.now() - started });
      this._emit(st);
      return { ok: true, channel: to };
    } catch (error) {
      if (error.code === 'SUPERSEDED') return this._superseded(st, error, to);
      if (error.code === 'PTY_SILENT') { this._diag(st, 'failed', { from, to, step: st.step, error: error.message, code: error.code, ms: this.now() - started }); return this._converge(st, 'pty', error, 'pty-silent'); }
      if (error.code === 'KEEP_ABORT' && !sourceStopped && !stopping) {
        st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null; st.reason = null;
        this.host.persistHandoff?.(st.sessionId, null);
        this._diag(st, 'terminal-keep-skip', { why: 'turn-started', inner: true });
        this._restartTerminalKeep(st);
        this._emit(st);
        return { ok: false, skipped: true, why: 'turn', channel: st.channel };
      }
      // 负责人 #634 N2：超时即真取消——作废这次交接的代号，还在后台跑的启动 / 停止迟到完成时由宿主自己停掉，不留第二个写入方。
      if (error.code === 'HANDOFF_TIMEOUT' || error.code === 'TIMEOUT') { st.epoch += 1; this._diag(st, 'timeout-cancel', { to, step: st.step }); }
      // 评审 N2：停来源超时不等于来源还活着——停止还在后台进行。先把这次停止有上限地等完，按真实结果决定回到哪。
      if (!sourceStopped && stopping) {
        const settled = await Promise.race([stopping.then(() => true, () => false), sleep(STOP_SETTLE_AFTER_TIMEOUT_MS).then(() => null)]);
        if (settled === true) sourceStopped = true;
        this._diag(st, 'stop-after-timeout', { settled });
        if (settled === null) {
          // 停止仍在后台进行、来源是死是活说不清：不停在「说不清」——粗暴收口，结束全部子进程树、用终端冷启动。
          this._diag(st, 'failed', { from, to, step: st.step, error: error.message, code: error.code || null, ms: this.now() - started, stopUnsettled: true });
          return this._converge(st, to, error, 'stop-unsettled');
        }
      }
      this._diag(st, 'failed', { from, to, step: st.step, error: error.message, code: error.code || null, ms: this.now() - started });
      return this._rollback(st, from, to, sourceStopped, error);
    }
  }

  /**
   * 每一步的等待都与「剩余总时限」取小：总时限到了抛 HANDOFF_TIMEOUT（回来源，人话说明）；
   * 等待期间被 forceTerminal 作废（epoch 变了）抛 SUPERSEDED，后续步骤一步都不再做。
   */
  _budgeted(st, deadline, budgetMs) {
    const epoch = st.epoch;
    const sec = Math.max(1, Math.round(budgetMs / 1000));
    return async (p, capMs, msg) => {
      const remaining = deadline - this.now();
      const useBudget = remaining <= capMs;
      let value;
      try {
        value = await withTimeout(p, Math.max(1, useBudget ? remaining : capMs), useBudget ? `交接超过 ${sec} 秒没完成` : msg);
      } catch (error) {
        if (st.epoch !== epoch) throw Object.assign(new Error('已被「强制用终端打开」取代'), { code: 'SUPERSEDED' });
        if (error.code === 'TIMEOUT' && useBudget) error.code = 'HANDOFF_TIMEOUT';
        throw error;
      }
      if (st.epoch !== epoch || this.states.get(st.sessionId) !== st) throw Object.assign(new Error('已被「强制用终端打开」取代'), { code: 'SUPERSEDED' });
      return value;
    };
  }

  _superseded(st, error, to) {
    this._diag(st, 'superseded', { to, step: st.step, error: error.message });
    if (to === 'structured' && st.channel === 'pty' && !st.forcing && this.host.isChannelDead && !this.host.isChannelDead(st.sessionId)) {
      // 宿主仍认为结构化活着：迟到的启动可能顶掉了强制出口起的终端。
      queueMicrotask(() => this.forceTerminal(st.sessionId, st.lastForce || {}).catch(() => {}));
    }
    // quiet：被用户自己的「强制用终端打开」取代不是失败，不弹错误提示（m5 压测 s8 20/20）。
    return { ok: false, superseded: true, quiet: true, error: error.message, channel: st.channel };
  }

  /**
   * 修订 6 K6（落实 B1）：「强制用终端打开」——不排队、不等当前交接：作废当前交接（epoch+1），
   *
   * 交接卡死、来源停不下、反复失败时的最后出口，入口常驻。
   * @param {string} sessionId
   * @param {{cols?:number, rows?:number}} [o]
   */
  forceTerminal(sessionId, { cols = null, rows = null } = {}) {
    const st = this.states.get(sessionId);
    if (!st) return Promise.resolve({ ok: false, error: '会话不在通道控制下' });
    if (st.forcing && st.forcingTo !== 'structured') return st.forcing;
    if (st.forcing) {
      // Codex 终审 P1：正在跑的是「强制结构化」（回卡片收口），用户点了「强制用终端打开」——等它落定，再按终端执行。
      const prev = st.forcing;
      return Promise.resolve(prev).catch(() => {}).then(() => (this.states.get(sessionId) === st && !st.closed
        ? this.forceTerminal(sessionId, { cols, rows }) : { ok: false, superseded: true, quiet: true }));
    }
    st.lastForce = { cols, rows };
    this._clearDeferred(st, 'forced');
    st.forcingTo = 'pty';
    st.forcing = this._forceTerminal(st, { cols, rows }).finally(() => { st.forcing = null; st.forcingTo = null; });
    return st.forcing;
  }

  async _forceTerminal(st, { cols, rows }) {
    const started = this.now();
    const ctx = this._ctx(st);
    const from = st.channel;
    st.epoch += 1;
    this._token(st, ctx);
    st.phase = 'handing-off';
    st.handoffTo = 'pty';
    this._step(st, 1, 3, 3, '正在强制用终端打开');
    this._diag(st, 'force-terminal', { from });
    let userAction = null, softForced = false;
    // 1. 停当前一切：先在根进程还活着时记进程树快照，再让适配器停止（短时限），最后按快照收尾。
    const pids = await this._killAll(st, ctx, from, 'pty');
    // 2. 写权直接交给终端（force：不论当前持有方是谁，同一 Hub 内）。
    st.fence = this.lease.acquire(st.key, 'pty', {}, { force: true }).fence;
    st.channel = 'pty';
    this._setChannel(st);
    this._persistHandoff(st, from, 'pty', 'handing-off', { force: true, pids: [...new Set(pids)] }); // 写权已换代：标记带上新 fence
    this._step(st, 2, 3, 3, '正在强制用终端打开');
    try {
      await withTimeout(st.adapter.startPty(ctx, { resumeId: st.adapter.nativeId(ctx.info), attach: false, cols, rows, force: true }), 30000, '终端 30 秒内没起来');
      this._bindAfterStart(st);
      this._step(st, 3, 3, 0, '正在强制用终端打开');
      // 交接鲁棒化：终端进程已起来就算打开成功；就绪画面没认出来（生产 de37c517「终端 30 秒内未就绪」）不再判失败。
      try { await this._readyWithPrelude(st, ctx, 'pty', 20000, '终端启动提示没认出来'); }
      catch (readyError) {
        if (readyError?.code === 'SUPERSEDED') throw readyError;
        // Codex 复审 D：停在只能本人处理的画面（Antigravity 登录 / 条款页）——终端照样算打开，但不往里下发待发箱。
        if (readyError?.userAction) { userAction = readyError; this._diag(st, 'ready-needs-user', { force: true, code: readyError.code || null, reason: readyError.reason || null }); }
        else if (this._screenBlank(ctx)) throw Object.assign(new Error('终端没有任何输出，可能没能启动'), { code: 'PTY_SILENT' });
        else { this._diag(st, 'ready-soft', { force: true, error: readyError.message }); softForced = true; }
      }
    } catch (error) {
      st.phase = 'failed'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      st.reason = `强制用终端打开没有成功：${error.message}。可以再点一次「强制用终端打开」`;
      // 失败时保留交接标记：Hub 若在这之后重启，register 会按「上次交接没有完成」恢复。
      this._diag(st, 'force-terminal-failed', { error: error.message, ms: this.now() - started });
      this._emit(st);
      return { ok: false, error: st.reason, channel: 'pty' };
    }
    st.phase = 'active'; st.manual = true; st.auto = false; st.needsTerminal = null;
    st.reason = userAction ? `${userAction.message}（就在下方终端）。完成后点「后台」交回卡片` : null;
    st.userActionPending = !!userAction;
    st.readyPending = false;
    if (softForced && !userAction) st.reason = '终端已打开，还在启动中';
    st.carried = this._carried(ctx);
    st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    this._diag(st, 'force-terminal-done', { from, ms: this.now() - started, userAction: !!userAction });
    this._emit(st);
    if (softForced && !userAction) this._holdUntilReady(st, ctx);
    else if (!userAction) await this._flush(st, { sourceExited: true });
    return { ok: true, channel: 'pty', ...(userAction ? { userAction: true } : {}) };
  }

  // ready-soft 之后：后台再等一次就绪（最多 SOFT_READY_HOLD_MS），认出来就放行待发箱；一直认不出就留在待发箱，
  _holdUntilReady(st, ctx) {
    st.readyPending = true;
    const epoch = st.epoch, since = this.now();
    const live = () => this.states.get(st.sessionId) === st && !st.closed && st.channel === 'pty' && st.epoch === epoch && st.readyPending;
    // 绝不没有响应（负责人 #252 必改）：卡着的每一刻状态行都说清楚为什么、多久了、怎么立刻发出。
    const say = () => {
      if (!live()) return;
      const n = st.outbox.pendingCount(), sec = Math.round((this.now() - since) / 1000);
      st.reason = n ? `终端还没认出就绪（已 ${sec} 秒），${n} 条消息留在待发箱，认出就绪后自动发出；点「后台」回到卡片可立即发出`
        : `终端还没认出就绪（已 ${sec} 秒），新来的消息会先留在待发箱，认出就绪后自动发出`;
      this._emit(st);
    };
    st.readyHoldSay = say;
    void (async () => {
      let cap = this.softReadyHoldMs || SOFT_READY_HOLD_MS, round = 0;
      for (;;) {
        try { await this._readyWithPrelude(st, ctx, 'pty', cap, '终端还没就绪'); break; }
        catch (error) {
          if (!live()) return;
          if (round++ === 0) this._diag(st, 'flush-held-not-ready', { pending: st.outbox.pendingCount(), error: error.message, recheck: true });
          say();
          await new Promise(r => { const t = setTimeout(r, this.softReadyRecheckMs || SOFT_READY_RECHECK_MS); t.unref?.(); });  // 不让这个等待单独拖住进程退出
          if (!live()) return;
          cap = this.softReadyProbeMs || SOFT_READY_PROBE_MS;
        }
      }
      if (!live()) return;
      st.readyPending = false; st.readyHoldSay = null;
      if (st.reason === '终端已打开，还在启动中' || /^终端还没认出就绪/.test(st.reason || '')) st.reason = null;
      this._diag(st, 'terminal-ready-late', { pending: st.outbox.pendingCount(), ms: this.now() - since });
      this._emit(st);
      // 建议 2：补发放进会话串行锁，不和别的补发并发（免得同一条发两次）
      await this._serial(st.sessionId, () => this._flush(st, { sourceExited: true }));
    })().catch(error => this._diag(st, 'hold-ready-error', { error: error.message }));
  }

  // 终端屏幕是否一个字都没有（拿不到屏幕时按「不知道」处理，返回 false，维持原来的宽松判断）。
  _screenBlank(ctx) {
    if (typeof ctx?.screenText !== 'function') return false;
    try { return !String(ctx.screenText({ lastLines: 40 }) || '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').trim(); } catch { return false; }
  }

  // deferTree（直接切换用）：根进程按适配器停掉后就返回，按快照收子进程树放到后台做（写记录的只有根进程），
  // 收树的 Promise 挂在 st.treeKill 上，根进程没停掉时调用方再等它。
  async _killAll(st, ctx, from, to, { deferTree = false } = {}) {
    let pids = [];
    try { const p = this.host.channelPids?.(st.sessionId); pids = Array.isArray(p?.all) ? p.all : Object.values(p || {}).filter(Number.isInteger); } catch {}
    // m20 终审 P1：与正常冷接一致，开始即落盘交接标记（含要停的 PID），中途崩溃后重启能识别「上次强制没走完」。
    this._persistHandoff(st, from, to, 'handing-off', { force: true, pids: [...new Set(pids)] });
    // Codex 终审 P0：拍快照期间旧进程退出、PID 被复用时，快照拍到的是出生更晚的无关进程。只收出生早于这次收口开始的进程，
    // 查不到出生时间的不收（漏杀可接受，误杀不可接受）。
    const killStart = Date.now();
    const snapshotsP = Promise.all([...new Set(pids)].map(pid => Promise.resolve(this.snapshotTree(pid))
      .then(snap => (Array.isArray(snap) ? snap.filter(row => Number.isFinite(Number(row?.birth)) && Number(row.birth) > 0 && Number(row.birth) <= killStart) : snap))
      .catch(() => null)));
    const stops = [];
    if (from === 'pty-attached') stops.push(() => st.adapter.stopPty(ctx, { attach: true }), () => st.adapter.stopStructured(ctx));
    else if (from === 'structured') stops.push(() => st.adapter.stopStructured(ctx));
    else stops.push(() => st.adapter.stopPty(ctx));
    for (const stop of stops) {
      try { await withTimeout(stop(), FORCE_STOP_MS, '停止超时'); }
      catch (error) { this._diag(st, 'force-stop-failed', { error: error.message }); }
    }
    // 评审 N5/N6：按停之前记下的进程树快照（PID + 真实出生时间）核对后结束，不按可能已被回收的旧 PID 盲杀。
    const tree = (async () => {
      try {
        const snaps = await withTimeout(snapshotsP, FORCE_STOP_MS, '进程树快照超时');
        for (const snap of snaps) {
          if (!snap?.length) continue;
          const r = await withTimeout(Promise.resolve(this.killFromSnapshot(snap)), FORCE_STOP_MS, '按快照结束超时');
          if (r?.failed?.length) this._diag(st, 'force-kill-failed', { failed: r.failed });
        }
      } catch (error) { this._diag(st, 'force-kill-failed', { error: error.message }); }
    })();
    if (deferTree) st.treeKill = tree; else await tree;
    return pids;
  }

  // 审查必改 2：收口目标是结构化（用户点「回到卡片」卡住）时，先按结构化粗暴重来一次——结束全部进程、同一原生 id 冷启动。
  async _forceStructured(st) {
    const started = this.now();
    const ctx = this._ctx(st);
    const from = st.channel;
    st.epoch += 1;
    const live = this._token(st, ctx);
    st.phase = 'handing-off';
    st.handoffTo = 'structured';
    this._step(st, 1, 2, 0, '正在重新连接卡片');
    this._diag(st, 'force-structured', { from });
    await this._killAll(st, ctx, from, 'structured');
    if (!live()) return { ok: false, superseded: true, quiet: true };
    try {
      st.fence = this.lease.acquire(st.key, 'structured', {}, { force: true }).fence;
      st.channel = 'structured';
      this._setChannel(st);
      const cap = Math.max(ROLLBACK_START_MS, Number(st.adapter.structuredReadyTimeoutMs) || 0);
      this._step(st, 2, 2, 0, '正在重新连接卡片');
      await withTimeout(st.adapter.startStructured(ctx, { resumeId: st.adapter.nativeId(ctx.info) }), cap, '卡片通道没能重新拉起');
      if (!live()) return { ok: false, superseded: true, quiet: true };
      await withTimeout(st.adapter.ready(ctx, 'structured'), cap, '卡片通道没能就绪');
      if (!live()) return { ok: false, superseded: true, quiet: true };
    } catch (error) {
      this._diag(st, 'force-structured-failed', { error: error.message, ms: this.now() - started });
      return { ok: false, error: error.message };
    }
    this._bindAfterStart(st);
    st.phase = 'active'; st.manual = false; st.auto = false; st.reason = null; st.userActionPending = false; st.readyPending = false;
    st.step = 0; st.stepTotal = 0; st.etaSec = 0; st.stepDetail = null;
    this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null;
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    this._diag(st, 'force-structured-done', { from, ms: this.now() - started });
    this._emit(st);
    await this._flush(st, { sourceExited: true });
    return { ok: true, channel: 'structured' };
  }

  async _rollback(st, from, to, sourceStopped, error) {
    st.step = 0; st.stepTotal = 0; st.stepDetail = null;
    try { return await this._rollbackInner(st, from, to, sourceStopped, error); }
    finally { this.host.persistHandoff?.(st.sessionId, null); }
  }

  async _rollbackInner(st, from, to, sourceStopped, error) {
    const hint = error.code === 'HANDOFF_TIMEOUT' ? '。可以在「后台」菜单里点「强制用终端打开」' : '';
    if (!sourceStopped) {
      st.phase = 'active'; st.channel = from;
      st.reason = (error.code === 'HANDOFF_TIMEOUT' ? `${error.message}，已留在原通道` : '交接失败：' + error.message) + hint;
      this._restartTerminalKeep(st);
      this._emit(st);
      // #1808 P1-1：留在真实终端，卡片排队的话不再扣着——改送进终端。
      if (from === 'pty') this._releaseCardQueue(st, { error: error.message });
      return { ok: false, error: error.message, channel: from, quiet: true };
    }
    const ctx = this._ctx(st);
    const live = this._token(st, ctx);
    const check = () => { if (!live()) throw Object.assign(new Error('回滚已被取代'), { code: 'SUPERSEDED' }); };
    try {
      if (st.channel === to) { try { if (to === 'structured') await st.adapter.stopStructured(ctx); else await st.adapter.stopPty(ctx); } catch {} }
      check();
      st.fence = this.lease.acquire(st.key, from, {}, { fromFence: st.fence }).fence;
      st.channel = from;
      const resumeId = st.adapter.nativeId(ctx.info);
      const startCap = from === 'structured' ? Math.max(ROLLBACK_START_MS, Number(st.adapter.structuredReadyTimeoutMs) || 0) : ROLLBACK_START_MS;
      if (from === 'structured') await withTimeout(st.adapter.startStructured(ctx, { resumeId }), startCap, '来源通道没能重新拉起');
      else await withTimeout(st.adapter.startPty(ctx, { resumeId, attach: false, ...(st.dims || {}) }), startCap, '终端没能重新拉起');
      check();
      try { await this._readyWithPrelude(st, ctx, from, startCap, `来源通道 ${Math.round(startCap / 1000)} 秒内未就绪`); }
      catch (readyError) { if (from !== 'pty' || readyError?.code === 'SUPERSEDED') throw readyError; this._diag(st, 'ready-soft', { rollback: true, error: readyError.message }); }
      check();
      this._bindAfterStart(st);
      st.phase = 'active';
      st.reason = (error.code === 'HANDOFF_TIMEOUT' ? `${error.message}，已回到原通道` : '交接失败，已回到原通道：' + error.message) + hint;
      this._setChannel(st);
      this._restartTerminalKeep(st);
      // 负责人 #1852：交回结构化没成、回到真实终端——交回前后进队的卡片话统一改送进终端，下面的冲刷按先后顺序发出。
      if (from === 'pty' && to === 'structured') this._cardQueueToTerminal(st, { error: error.message });
      this._emit(st);
      await this._flush(st, { sourceExited: true });
      return { ok: false, error: error.message, channel: from, quiet: true };
    } catch (again) {
      if (again.code === 'SUPERSEDED' || !live()) return this._superseded(st, again, from);
      this._diag(st, 'failed-hard', { error: again.message });
      return this._converge(st, to, error, 'rollback-failed');
    }
  }

  /**
   * 交接鲁棒化（2026-12-02）：粗暴收口。中间态到点、或回滚也失败时调用——结束本 Hub 名下这个会话的全部子进程树，
   * 用同一原生会话 id 冷启动终端（终端是永远可用的兜底）。终端也起不来才停在 failed：状态行一句人话 + 重试（强制用终端打开）。
   * 返回给界面的结果带 quiet:true：结果只更新状态小字，不弹错误提示。
   */
  async _converge(st, to, error, why) {
    this._diag(st, 'converge', { to, why, error: error?.message || null });
    if (this.states.get(st.sessionId) !== st || st.closed) return { ok: false, superseded: true, quiet: true, channel: st.channel };
    st.step = 0; st.stepTotal = 0; st.stepDetail = null;
    if (to === 'structured' && !st.forcing) {
      // 目标是卡片：先按卡片粗暴重来一次；起不来再退终端（下面），状态行给人话，「⋯ → 收起真实终端」即重试。
      st.forcingTo = 'structured';
      st.forcing = this._forceStructured(st).finally(() => { st.forcing = null; st.forcingTo = null; });
      const back = await st.forcing;
      if (back?.ok || back?.superseded) return { ...back, converged: true, quiet: true };
      if (this.states.get(st.sessionId) !== st || st.closed) return { ok: false, superseded: true, quiet: true };
    }
    const r = await this.forceTerminal(st.sessionId, st.dims || {});
    if (r?.ok) {
      // 停在登录 / 条款页时保留强制出口写的那句人话（「需要在下方终端里登录」），不覆盖。
      if (!r.userAction) st.reason = to === 'pty' ? null : '没能回到卡片，已用终端继续（同一会话，历史不变）；可在「⋯」里点「收起真实终端」再试';
      // 收口来的终端不是用户主动接管：卡片里发的话直接送进终端，不再反复尝试交回。
      st.auto = to !== 'pty'; st.manual = to === 'pty';
      this._setChannel(st);
      this._emit(st);
      return { ok: to === 'pty', converged: true, quiet: true, channel: 'pty', ...(to === 'pty' ? {} : { error: error?.message || why }) };
    }
    return { ...(r || { ok: false }), converged: true, quiet: true };
  }

  async _hotAttach(st, reason) {
    const ctx = this._ctx(st);
    const started = this.now();
    const prevFence = st.fence;
    try {
      st.phase = 'handing-off';
      st.handoffTo = 'pty-attached';
      st.epoch += 1;
      this._token(st, ctx);
      const bounded = this._budgeted(st, started + this.budgets.hot, this.budgets.hot);
      this._persistHandoff(st, 'structured', 'pty-attached');
      this._diag(st, 'hot-started', { budgetMs: this.budgets.hot });
      this._step(st, 1, HOT_STEPS, ETA_SEC.hot, reason);
      st.fence = this.lease.acquire(st.key, 'pty-attached', {}, { fromFence: st.fence }).fence;
      st.channel = 'pty-attached';
      this._setChannel(st);
      this._step(st, 2, HOT_STEPS, ETA_SEC.hot, reason);
      await bounded(st.adapter.startPty(ctx, { resumeId: st.adapter.nativeId(ctx.info), attach: true }), this.budgets.hot, '终端没挂上');
      this._diag(st, 'hot-launch-returned', { elapsedMs: this.now() - started });
      this._step(st, 3, HOT_STEPS, ETA_SEC.hot, reason);
      await bounded(this._readyWithPrelude(st, ctx, 'pty-attached', 15000, '终端 15 秒内未挂上', { deadline: started + this.budgets.hot, startedAt: started }), 15000, '终端 15 秒内未挂上');
      st.phase = 'active'; st.manual = true; st.reason = null; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      // W-B：挂接的收起改由「离开终端满 3 分钟」决定（_watchTerminalKeep），不再按 5 分钟无按键。
      this._watchTerminalKeep(st);
      st.needsTerminal = null;
      this._setChannel(st);
      // 挂接期间重启 Hub 要能核对：记下 app-server 与 TUI 的 PID / 出生时间（phase=attached）。
      this.host.persistHandoff?.(st.sessionId, { phase: 'attached', from: 'structured', to: 'pty-attached', epoch: st.epoch,
        fence: st.fence, pids: this.host.channelPids?.(st.sessionId) || null });
      this._diag(st, 'done', { from: 'structured', to: 'pty-attached', ms: this.now() - started });
      // 负责人 #1478（m27 r7 #1456）：交接期间进了待发箱的话（含 structured-dead），挂上后立即核对放行——
      // W-B 下终端开着时卡片的话照常经 app-server 发，不等下次交回；这一轮在跑则排到本轮结束。
      if (st.outbox.pendingCount() > 0) {
        await this._flush(st, { sourceExited: false });
        if (st.outbox.pendingCount() > 0) this._watchAttachedRelease(st);
      }
      this._emit(st);
      return { ok: true, channel: 'pty-attached' };
    } catch (error) {
      if (error.code === 'SUPERSEDED') return this._superseded(st, error, 'pty-attached');
      // 负责人 #634 N2：挂接超时也真取消——迟到挂上的终端由宿主按作废的代号自己摘掉。
      if (error.code === 'HANDOFF_TIMEOUT' || error.code === 'TIMEOUT') { st.epoch += 1; this._diag(st, 'timeout-cancel', { to: 'pty-attached', step: st.step }); }
      try { await st.adapter.stopPty(ctx, { attach: true }); } catch {}
      try { st.fence = this.lease.acquire(st.key, 'structured', {}, { fromFence: st.fence }).fence; }
      catch { st.fence = prevFence; }
      st.channel = 'structured'; st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this._setChannel(st);
      this.host.persistHandoff?.(st.sessionId, null);
      this._emit(st);
      return { ok: false, error: error.message, hotAttachFailed: true,
        ...(typeof error.turnActive === 'boolean' ? { turnActive: error.turnActive } : {}),
        ...(typeof error.coldFallbackAllowed === 'boolean' ? { coldFallbackAllowed: error.coldFallbackAllowed } : {}) };
    }
  }

  // m10 #490：「立即交回」才 interrupt:true（适配器先打断远端回合、清掉终端审批再销毁 TUI）；默认交回不打断。
  async _detach(st, { interrupt = false } = {}) {
    const ctx = this._ctx(st);
    let live = () => true;
    try {
      st.phase = 'handing-off';
      st.epoch += 1;
      live = this._token(st, ctx);
      this._persistHandoff(st, 'pty-attached', 'structured');
      this._step(st, 1, 2, 0, null);
      const stopped = await withTimeout(st.adapter.stopPty(ctx, interrupt ? { attach: true, interrupt: true } : { attach: true }), STOP_TIMEOUT_MS, `终端进程未在 ${Math.round(STOP_TIMEOUT_MS / 1000)} 秒内退出`);
      if (!live()) throw Object.assign(new Error('交回已被取代'), { code: 'SUPERSEDED' }); // 评审 N1
      // m10 #503：适配器发现终端里有待确认审批时不杀 TUI，回 {notSent, deferUntilTurnEnd}（返回或抛出都认）→ 改走 K2 延后。
      if (stopped?.deferUntilTurnEnd) throw Object.assign(new Error(stopped.error || stopped.message || '终端里有待确认的审批'), { deferUntilTurnEnd: true });
      st.fence = this.lease.acquire(st.key, 'structured', {}, { fromFence: st.fence }).fence;
      st.channel = 'structured'; st.manual = false;
      this._stopAttachedRelease(st);
      this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null;
      this._setChannel(st);
      // 远端（app-server）回合还在跑：等它收尾再放行待发箱，免得卡片侧的话并进终端那一轮。
      if (typeof st.adapter.remoteTurnActive === 'function' && await st.adapter.remoteTurnActive(ctx)) {
        this._step(st, 2, 2, 0, '终端那一轮还在收尾');
        if (typeof st.adapter.waitRemoteTurnDone === 'function') await st.adapter.waitRemoteTurnDone(ctx);
      } else this._step(st, 2, 2, 0, null);
      // 终审 m21 P1-4：等远端回合收尾期间可能被「强制用终端打开」取代（epoch 已变），不能再改写它的状态。
      if (!live()) throw Object.assign(new Error('交回已被取代'), { code: 'SUPERSEDED' });
      st.phase = 'active'; st.reason = null;
      // 热接时来源进程从没停过：判断不了的条目交给人，不自动补发。
      await this._flush(st, { sourceExited: false });
      st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._diag(st, 'done', { from: 'pty-attached', to: 'structured' });
      this._emit(st);
      return { ok: true, channel: 'structured' };
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !live()) return this._superseded(st, error, 'structured');
      if (error.deferUntilTurnEnd && !interrupt) {
        st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
        this._persistHandoff(st, 'pty-attached', 'structured', 'attached');
        return this._defer(st, 'structured', null, { why: 'terminal-approval' });
      }
      const forced = await this._detachAfterError(st, ctx, error, live);
      if (forced) return forced;
      st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null; st.reason = '回到卡片失败：' + error.message;
      this._persistHandoff(st, 'pty-attached', 'structured', 'attached');
      this._emit(st);
      return { ok: false, error: error.message };
    }
  }

  // 负责人 #1478（m27 r8 #1465）：热附着的终端只是挂在 app-server 上的客户端。收起时出错（如新建还没发过话的 Codex
  // 会话没有 rollout，回查报 list_turns 不支持）不留在半挂 / 交接中：尽力结束 TUI、解除挂接标记，TUI 确实没了就照样
  // 回到结构化（app-server 一直活着）。TUI 还活着才保留原来的失败提示。
  async _detachAfterError(st, ctx, error, live) {
    const pidsNow = () => { try { return this.host.channelPids?.(st.sessionId) || null; } catch { return null; } };
    // 负责人 #1799 ①：只停仍挂着的 TUI（attachedOnly：宿主找不到挂接句柄就什么都不停，绝不落到停 app-server）。
    if (pidsNow()?.attached) {
      try { await withTimeout(Promise.resolve(ctx.stopPty?.(null, { attachedOnly: true })), FORCE_STOP_MS, 'TUI 未退出'); } catch {}
    }
    if (!live() || this.states.get(st.sessionId) !== st) return null;
    if (pidsNow()?.attached) return null;
    // 主服务（app-server）必须仍在线才算回到结构化；否则保留失败，交给原有兜底。
    let dead = false;
    try { dead = !!this.host.isChannelDead?.(st.sessionId); } catch { dead = true; }
    if (dead) return null;
    try { (ctx.structured || ctx.handle)?.setTerminalAttached?.(false); } catch {}
    try { st.fence = this.lease.acquire(st.key, 'structured', {}, { fromFence: st.fence }).fence; } catch { return null; }
    st.channel = 'structured'; st.manual = false; st.phase = 'active'; st.reason = null;
    st.step = 0; st.stepTotal = 0; st.stepDetail = null;
    this._stopAttachedRelease(st);
    this._stopTerminalKeep(st); st.viewingTerminal = null; st.terminalLeftAt = null;
    this._setChannel(st);
    this.host.persistHandoff?.(st.sessionId, null);
    this._diag(st, 'detach-forced', { error: error.message });
    await this._flush(st, { sourceExited: false }).catch(() => {});
    this._emit(st);
    return { ok: true, channel: 'structured', forced: true, warning: error.message };
  }

  // m10 合同（#92/#1341）：遮挡可能晚出现。ready 期间持续调用 prelude，之后在总预算内最多再监视 2 秒；
  // ctx.preludeAttempts 记累计按键次数；同一种遮挡按 action.maxRetries（缺省 3，Codex 🔒 总计≤3）封顶，间隔 action.delayMs。
  async _readyWithPrelude(st, ctx, channel, timeoutMs, message, { deadline = Infinity, startedAt = this.now() } = {}) {
    if (channel === 'structured') return withTimeout(st.adapter.ready(ctx, channel), timeoutMs, message);
    st.prelude = { counts: new Map(), lastAt: 0 };
    ctx.preludeAttempts = 0;
    // 修订 6 K3：控制器是唯一按键人；适配器的 ready / waitPtyReady 见到这个标记只判就绪。
    const managedBefore = ctx.preludeManaged;
    ctx.preludeManaged = true;
    let stop = false, stopPoll = null;
    const watch = (async () => { while (!stop) {
      this._preludeOnce(st, ctx);
      await new Promise(resolve => {
        const timer = setTimeout(() => { stopPoll = null; resolve(); }, PRELUDE_POLL_MS);
        stopPoll = () => { clearTimeout(timer); stopPoll = null; resolve(); };
      });
    } })();
    const started = this.now();
    try {
      await withTimeout(st.adapter.ready(ctx, channel), timeoutMs, message);
      const readyAt = this.now();
      this._diag(st, 'terminal-ready', { channel, waitMs: readyAt - started, elapsedMs: readyAt - startedAt,
        remainingMs: Number.isFinite(deadline) ? Math.max(0, deadline - readyAt) : null });
      // Extra late-overlay observation must not close a terminal already ready
      // within the hard hot-handoff deadline. Keep the normal two seconds when
      // budget permits, leaving one polling interval for the final handoff.
      const until = Math.min(readyAt + PRELUDE_AFTER_READY_MS, deadline - PRELUDE_POLL_MS);
      while (this.now() < until) await sleep(Math.min(PRELUDE_POLL_MS, Math.max(0, until - this.now())));
      this._preludeOnce(st, ctx);
      this._diag(st, 'prelude-observed', { channel, ms: this.now() - readyAt, elapsedMs: this.now() - startedAt });
    } finally { stop = true; stopPoll?.(); await watch; ctx.preludeManaged = managedBefore; }
  }

  _preludeOnce(st, ctx) {
    let action = null;
    // 终审 m21 P2-1：适配器声明 screenLines 时按它读屏（agy 引导页整页才认得出），否则沿用默认末尾 12 行。
    try { action = st.adapter.prelude(String(ctx.screenText?.(st.adapter.screenLines ? { lastLines: st.adapter.screenLines } : undefined) || '')); } catch { action = null; }
    // 负责人 #1359 P2-3：出现过不可代按的画面（如 agy 服务条款页）后，本次交接剩余按键一律作废，排队的回车不落到条款页上。
    if (action?.blocked && !st.prelude.blockedAt) { st.prelude.blockedAt = this.now(); this._diag(st, 'prelude-blocked', { reason: action.reason || null }); }
    if (st.prelude.blockedAt || !action?.keys) return;
    const now = this.now();
    if (now - st.prelude.lastAt < (action.delayMs ?? PRELUDE_GAP_MS)) return;
    const key = String(action.id || action.keys);
    const used = st.prelude.counts.get(key) || 0;
    const max = action.maxRetries ?? PRELUDE_TRIES;
    // 有屏幕的真实 PTY：次数按句柄记在 screen（同一终端多次 ready 共用预算，新终端清零）；否则用本次的计数表。
    let allowed = null;
    try { allowed = typeof ctx.consumePreludeRetry === 'function' ? ctx.consumePreludeRetry(key, max) : null; } catch { allowed = null; }
    if (allowed === false || (allowed == null && used >= max)) return;
    // 负责人 #973：画面每变一次就换一个 id 的遮挡（agy 引导页），另按 budgetKey 封顶本次交接的总按键数。
    const budget = action.budgetKey ? 'budget:' + action.budgetKey : null;
    if (budget && (st.prelude.counts.get(budget) || 0) >= (action.budgetMax ?? PRELUDE_TRIES)) return;
    try { ctx.writeRaw?.(action.keys); } catch {}
    if (budget) st.prelude.counts.set(budget, (st.prelude.counts.get(budget) || 0) + 1);
    st.prelude.counts.set(key, used + 1);
    st.prelude.lastAt = now;
    ctx.preludeAttempts = (ctx.preludeAttempts || 0) + 1;
    this._diag(st, 'prelude', { key: key.slice(0, 20), try: used + 1, total: ctx.preludeAttempts });
  }

  async _tail(st, ctx, since) {
    try {
      const tail = await withTimeout(st.adapter.transcriptTail(ctx, since === undefined ? {} : { since, cursor: since }), 5000, '读取会话记录超时');
      // 统一形状（#107，m10 定）：messages:[{id,text,ts,clientSubmissionId,sourceIndex}]；也接受 userEntries / userTexts。
      const userEntries = Array.isArray(tail?.messages)
        ? tail.messages.map(m => ({ id: m.id || null, text: m.text, at: Number(m.ts) || null,
          clientSubmissionId: m.clientSubmissionId || null, pos: m.sourceIndex ?? null }))
        : Array.isArray(tail?.userEntries) ? tail.userEntries
          : Array.isArray(tail?.userTexts) ? tail.userTexts.map(text => ({ text })) : null;
      // complete：适配器确认这段记录读全了（没有截断、没有正在写的半行）。缺省视为不完整。
      return { userEntries, danglingTool: tail?.danglingTool || null, complete: tail?.complete === true && !!userEntries };
    } catch (error) {
      this._diag(st, 'tail-failed', { error: error.message });
      return { userEntries: null, danglingTool: null, complete: false };
    }
  }

  // 「结果不明」是非阻塞小标记：对话继续（有一句真正发出）就收起，不留成需要人处理的中间态。
  _clearUnknownMarker(st, why) {
    if (!st.unknownTool) return;
    this._diag(st, 'unknown-tool-cleared', { why, tool: st.unknownTool.name || null });
    st.unknownTool = null;
  }

  // 修订 3 B3：「结果不明」只在三条同时成立时标：退出前回合在跑（running / submitting）、尾部有工具没返回、没有正常终态。
  // 第三条由适配器的 danglingTool 判定（有终态事件就不报 danglingTool）。修订 4 第 5 条：带 unknownId + epoch。
  _markUnknown(st, tool, turnWasActive = true) {
    if (!tool || !turnWasActive) return;
    if (isReadOnlyTool(tool)) { this._diag(st, 'dangling-read-only', { name: tool.name || null }); return; }
    st.unknownTool = { id: tool.id || null, name: tool.name || '工具', unknownId: require('crypto').randomUUID(), epoch: st.epoch };
    this._diag(st, 'unknown-tool', st.unknownTool);
  }

  /**
   * 核对并放行待发箱。
   *   - 结果不明（阻塞态）：只核对，不放行；
   *   - sent：游标之后找到 → confirmed；没找到且来源进程树已确认退出、补发次数没用完 → 补发 1 次；
   *     其余（读不到记录、来源还活着、次数用完）→ unsure，交给人；
   *   - pending：按序发出。
   * @param {{sourceExited:boolean}} o
   */
  async _flush(st, opts = {}) {
    // Codex 终审 P1：终端停在只能本人处理的画面（登录 / 条款）时，补冲等任何冲刷都不往里下发；用户回到卡片或终端正常就绪后再发。
    if (st.userActionPending && st.channel === 'pty') { this._diag(st, 'flush-held-user-action', { pending: st.outbox.pendingCount() }); return; }
    // 负责人 #242（生产 db94d0d8 10:04Z）：强制 / 交接到终端时就绪画面没认出来（ready-soft）——终端还没确认能收字，
    // 待发箱不往里重放（重放进去没落地，之后核对 missing 变成「可能没送到」）；_holdUntilReady 认出就绪后再放行。
    if (st.readyPending && st.channel === 'pty') { this._diag(st, 'flush-held-not-ready', { pending: st.outbox.pendingCount() }); st.readyHoldSay?.(); return; }
    // 结构化进程还在启动：不在这里干等（会把串行锁占住），连上后由 noteStructuredState 放行。
    if (this._structuredConnecting(st)) {
      // 唤醒时的对账（上个进程留下的「已发未确认」）也等连上再做，连上后按 register 时的「来源已死」证据处理（见 noteStructuredState）。
      const sentLeft = st.outbox.list().some(e => e.state === 'sent');
      if (this._startPending(st) > 0 || sentLeft) st.startHold = true;
      if (sentLeft && opts.sourceExited) st.heldSourceExited = true;
      this._diag(st, 'flush-held-connecting', { pending: this._startPending(st), sent: sentLeft });
      return;
    }
    // 负责人 #1048 / #1088（取自 m8 61489a9c）：重放期间终端原始按键一律拒收（inputGate），免得手打的字插进正在分块粘贴的那句中间。
    st.replaying = true;
    try { return await this._flushInner(st, opts); }
    finally { st.replaying = false; }
  }

  _aiTerminalOnly(st) {
    try { return !!this.host.isAiTerminalOnly?.(st.sessionId); } catch { return false; }
  }

  /** 负责人 #1359/#1362：这条非本人消息此刻若投进结构化，就违反「AI 驱动的轮次不跑 agy acp」。 */
  // #1384：按 agy 自己的会话记录核对这条 AI 消息有没有进去。confirmed → 已送达；记录完整且缺这条 → 标未送达；读不到 → 不动（交给原有对账）。
  async _aiDeliveryCheck(st, id, why) {
    const e = st.outbox.get?.(id);
    if (!e || !['sent', 'unsure'].includes(e.state)) return null;
    let verdict = 'unknown', complete = false;
    try {
      const tail = await this._tail(st, this._ctx(st), e.cursor);
      complete = tail?.complete === true;
      verdict = Outbox.judge(e, tail?.userEntries, new Set(), { cleanText: this.host.cleanUserText });
    } catch {}
    if (verdict === 'confirmed') { st.outbox.markConfirmed(id); this._diag(st, 'ai-delivered-by-transcript', { id, why }); this._emit(st); return verdict; }
    if (verdict === 'missing' && complete && st.outbox.get?.(id)?.state === 'sent') {
      this._diag(st, 'ai-not-started', { id, why });
      // 2026-12-03：不再出「未送达，可重发」卡——补发 1 次（排在当前冲刷之后），补过仍没进就退回发件方。
      if (this._settleAiUnconfirmed(st, st.outbox.get(id), verdict) === 'replay') {
        setTimeout(() => { void this._serial(st.sessionId, () => (st.phase === 'active' && this.states.get(st.sessionId) === st ? this._flush(st) : null)).catch(() => {}); }, 0);
      }
      this._emit(st);
    }
    return verdict;
  }

  _aiTerminalFamily(st) {
    try { return !!this.host.aiTurnsUseTerminal?.(st.sessionId); } catch { return false; }
  }

  _aiNeedsTerminal(st, source, options) {
    if (source === 'user' || options?.restartContinuation || st.channel !== 'structured') return false;
    try { return !!this.host.aiTurnsUseTerminal?.(st.sessionId); } catch { return false; }
  }

  async _flushInner(st, { sourceExited = false } = {}) {
    const ctx = this._ctx(st);
    // 复审（12-03）：直接切换不再等补发做完；补发途中又切了一次（epoch 变了）就停下，不往正被结束的进程里写，
    // 没发的留在待发箱，由新进程就绪后的那次放行接着发。
    const epoch = st.epoch;
    const sent = st.outbox.list().filter(e => e.state === 'sent' && !e.nativeQueued);
    if (sent.length) {
      const bySince = new Map();
      for (const e of sent) {
        const k = JSON.stringify(e.cursor ?? null);
        if (!bySince.has(k)) bySince.set(k, e.cursor == null ? { userEntries: null, complete: false } : await this._tail(st, ctx, e.cursor));
      }
      // 修订 4 第 7 条：一条证据只能被一个条目消费，按发出顺序串行对账。
      const used = new Set();
      for (const e of sent.sort((a, b) => (a.sentAt || 0) - (b.sentAt || 0))) {
        const tail = bySince.get(JSON.stringify(e.cursor ?? null));
        const verdict = Outbox.judge(e, tail.userEntries, used, { cleanText: this.host.cleanUserText });
        if (verdict === 'confirmed') {
          if (st.nativeQueueWaiters?.has(e.id)) this.confirmSubmitted(st.sessionId, e.clientSubmissionId, {
            ok: true, sendStatus: 'ok', confirmedBy: 'transcript', acknowledgementSource: 'agy-acp',
          });
          else st.outbox.markConfirmed(e.id);
        }
        // 生产 34221cdf 堆了 32 条 /compact 的「可能没送到」：斜杠控制命令 CLI 不写成普通用户消息，按记录永远对不上。
        // 不补发、不交人，直接了结（补发 /compact 之类只会重复执行控制动作）。
        else if (CONTROL_SLASH.test(String(e.text || ''))) { st.outbox.markConfirmed(e.id); this._diag(st, 'slash-settled', { id: e.id, verdict }); }
        // 自动补发只限「来源确认已死 + 对账完整 + 确实缺这一条」；其余交给人。
        else if (verdict === 'missing' && sourceExited && tail.complete === true && (e.replayCount || 0) < MAX_REPLAYS) {
          st.outbox.markReplayDue(e.id); // 退回 pending，下面按序补发（计一次补发）
        } else if (this._isAiEntry(e)) {
          // 2026-12-03：AI 消息（组队 / hub send / 留言合并 / 系统通知）Hub 自己处置，不交人：交接刚完成时记录常常还没写完，
          // 先挂成内部待核（界面不显示），5 秒后再读记录——进了就静默确认，没进就补发 1 次（按设计可安全补发），补过仍没进退回发件方。
          // 补发过的也一样先静默复核（审查 #2：记录晚写时不误判「没送到」退回发件方）。
          st.outbox.markUnsure(e.id, { why: 'ai-verify', channel: st.channel });
          this._diag(st, 'ai-verify', { id: e.id, verdict, source: e.source, replayCount: e.replayCount || 0 });
          this._scheduleUnsureRecheck(st);
        } else {
          st.outbox.markUnsure(e.id, { channel: st.channel });
          (st.verifying ||= new Set()).add(e.id); // 先静默核一次，第一次复核仍对不上才出卡
          this._diag(st, 'unsure', { id: e.id, verdict, replayCount: e.replayCount || 0, sourceExited, source: e.source });
          this._scheduleUnsureRecheck(st);
        }
      }
    }
    let cardDefer = false;
    for (const e of st.outbox.list().filter(x => x.state === 'pending').sort((a, b) => a.createdAt - b.createdAt)) {
      if (st.epoch !== epoch) { this._diag(st, 'flush-stopped', { why: 'switched', left: st.outbox.pendingCount() }); break; }
      // 负责人 #2034 ②：待发箱回放不经 submit——旧版本排进来的破坏性斜杠命令在这里同样拦下，撤下并如实结算「没执行」。
      const blocked = this._slashBlocked(st, e.text);
      if (blocked) {
        const r = { ok: false, notSent: true, blocked: true, error: 'slash-blocked', message: blocked };
        st.outbox.remove(e.id);
        this._diag(st, 'release-blocked', { id: e.id, source: e.source });
        this._settleWaiter(st, e.id, r);
        this._settled(st, e, 'not-sent', r);
        continue;
      }
      // 真实终端开着：卡片里发的改送进终端；写入方是结构化 / 热附着：不发，撤下并报「需要在终端里做」。
      if (st.phase === 'active' && !this._rejectReason(st) && this._unsupportedInStructured(st, e.text, e.source)) {
        if (st.channel === 'pty' && e.payload?.viewOrigin === 'card') {
          st.outbox.note(e.id, { payload: { viewOrigin: 'terminal' } });
          e.payload = { ...(e.payload || {}), viewOrigin: 'terminal' };
        } else if (st.channel === 'structured' || (st.channel === 'pty-attached' && e.payload?.viewOrigin !== 'terminal')) {
          const r = this._needsTerminalResult(st, e.text);
          st.outbox.remove(e.id);
          this._diag(st, 'release-needs-terminal', { id: e.id, source: e.source });
          this._settleWaiter(st, e.id, r);
          this._settled(st, e, 'not-sent', r);
          continue;
        }
      }
      let why = this._holdReason(st, e.source, e.payload, { inFlush: true }) || (this._rejectReason(st) ? 'rejected' : null);
      if (why === 'attached-turn') this._watchAttachedRelease(st); // #1799 ②：被回合挡住的留着继续盯
      // 负责人 #1808 P1-1：卡片里发、等终端这一轮结束交回再发的话——
      // 没登记「本轮结束后交回」（交接中排进来的）就补登记一次；登记过、交回却没成（回滚 / 被强制打开等）就改送进终端；
      // 不论哪种都不挡后面的消息（跳过它继续冲刷）。
      if (why === 'terminal-turn' && !this._rejectReason(st)) {
        if (st.phase !== 'active' || st.deferred?.to === 'structured') continue;
        st.cardDeferTried ||= new Set();
        if (!st.cardDeferTried.has(e.id)) { st.cardDeferTried.add(e.id); cardDefer = true; continue; }
        st.outbox.note(e.id, { payload: { viewOrigin: 'terminal' } });
        e.payload = { ...(e.payload || {}), viewOrigin: 'terminal' };
        st.reason = '没能回到卡片：排队的话已改送进真实终端';
        this._diag(st, 'card-queue-to-terminal', { count: 1, id: e.id, inFlush: true });
        why = null;
      }
      if (why) break;
      // W-E 闸门：终端还按询问 / 计划档开着时，AI 派来的消息不发（会卡在没人批）；先按全自动重开终端，档位确认后才发。
      // 只跳过这条、不挡后面本人的消息（本人在询问档终端里照常用）。回放前先补记 aiTerminalOnly（#2085：交接窗口里入队的
      // AI 消息、旧版本落盘的条目都可能没记），期望档随之变成全自动，按询问 / 计划档起的终端就会被判为要重开。
      if (e.source !== 'user' && !e.payload?.restartContinuation && st.phase === 'active' && st.channel === 'pty') {
        let ai = false; try { ai = !!this.host.aiTurnsUseTerminal?.(st.sessionId); } catch {}
        if (ai && !this._ctx(st)?.info?.aiTerminalOnly) { try { this.host.markAiTerminalOnly?.(st.sessionId); } catch {} }
      }
      if (this._aiTerminalNotReady(st, e.source, e.payload)) {
        void this._relaunchTerminalForAi(st).catch(error => this._diag(st, 'ai-terminal-relaunch-failed', { error: error.message }));
        continue;
      }
      // #1362 P2：交接中 / 恢复排队 / 转终端失败回退后，AI 消息不投 acp：先转终端；已试过一次转不成就留在待发箱等人接管。
      if (this._aiNeedsTerminal(st, e.source, e.payload)) {
        try { this.host.markAiTerminalOnly?.(st.sessionId); } catch {}
        st.aiHoldTried ||= new Set();
        const first = !st.aiHoldTried.has(e.id);
        st.aiHoldTried.add(e.id);
        this._diag(st, 'ai-held-for-terminal', { id: e.id, source: e.source, retry: !first });
        if (first) queueMicrotask(() => { void Promise.resolve(this.takeover(st.sessionId, 'pty', { reason: '收到 AI 派来的消息，Antigravity 改在终端里跑' })).catch(() => {}); });
        else { st.reason = 'AI 派来的消息只在终端里跑，转终端没成功，消息留在待发箱：点「后台」在终端里接管后自动发出'; this._emit(st); }
        break;
      }
      const replay = !!e.replayDue;
      st.outbox.markSent(e.id, { cursor: await this._cursor(st) });
      this._diag(st, 'release', { id: e.id, replay });
      // 负责人 #1384 兜底：AI 派来的消息转到 Antigravity 终端投递后不静默。终端里 Hub 的「起回合」回执对 agy 常认不出
      // （真机 f-takeover：已回答仍报 not acknowledged），所以以 agy 自己的会话记录为准：投递结束（含启动画面等待、粘贴、补回车，
      // 约为粘贴后 15 秒）或放行满上限时核对——记录里有就算已送达；记录完整且确实没有才标「未送达，可重发」，留在待发箱，不自动补发。
      const aiWatch = e.source !== 'user' && st.channel === 'pty' && this._aiTerminalFamily(st);
      let notStartedTimer = null, settledDeliver = false;
      if (aiWatch) {
        notStartedTimer = setTimeout(() => {
          if (settledDeliver || st.outbox.get?.(e.id)?.state !== 'sent') return;
          void this._aiDeliveryCheck(st, e.id, 'timeout').catch(() => {});
        }, this.aiNotStartedMs || AI_NOT_STARTED_MS);
        notStartedTimer.unref?.();
      }
      let r;
      try { r = await hubDeliveries.run({ sessionId: st.sessionId }, () => this.host.deliver(st.sessionId, e.text, { source: e.source, options: { ...(e.payload || {}), ...(e.clientSubmissionId ? { clientSubmissionId: e.clientSubmissionId } : {}) }, replay: true })); }
      // 校验型拒收（error.rejected：图片超限、不支持图片……重发也不会变好）要带出来，下面据此撤下这条、不堵后面的。
      // 明确没发出（断线等，error.notSent）也要带出来，按「未发送」处理而不是当成已送达结算。
      catch (error) { r = { ok: false, error: error.message, ...(error?.notSent || error?.rejected ? { notSent: true } : {}),
        ...(error?.rejected ? { rejected: true, message: error.message } : {}),
        ...(error?.unknownSettled ? { unknownSettled: true, message: error.message } : {}),
        ...(error?.unconfirmed || error?.uncertain === true ? { unconfirmed: true } : {}),
        ...(error?.confirmedRejected ? { confirmedRejected: true, uncertain: false, message: error.message } : {}) }; }
      finally { settledDeliver = true; if (notStartedTimer) clearTimeout(notStartedTimer); }
      // 放行后仍在 ACP 自己的队列里。等引擎确认或用户撤回，再给等待方最终回执。
      if (r?.ok && r.sendStatus === 'queued' && st.outbox.get(e.id)?.nativeQueued) {
        (st.nativeQueueWaiters ||= new Set()).add(e.id);
        continue;
      }
      if (r?.confirmedRejected) st.outbox.remove(e.id);
      else if (aiWatch && !okResult(r) && !r?.notSent) {
        const verdict = await this._aiDeliveryCheck(st, e.id, r?.sendStatus || r?.error || 'not-ok');
        if (verdict === 'confirmed') r = { ...(r || {}), ok: true, unconfirmed: false, sendStatus: 'ok', confirmedBy: 'transcript' };
      } else if (okResult(r)) { st.outbox.markConfirmed(e.id); this._clearUnknownMarker(st, 'released'); if (!e.userRequeued && !replay) this._supersedeUnsure(st, e, Number(e.createdAt) || this.now()); }
      else if (r?.notSent && r.unknownSettled) {
        // 2026-12-05：上次结果不明的旧消息被重投——ACP 已核对、不重发。跳过它（不退回输入框，避免混进新草稿），继续投后面的。
        st.outbox.remove(e.id);
        this._diag(st, 'release-unknown-settled', { id: e.id, source: e.source });
        const settled = { ...r, ok: false, notSent: true, unknownSettled: true };
        this._settleWaiter(st, e.id, settled);
        this._settled(st, e, 'unknown-settled', settled);
        this._emit(st);
        continue;
      }
      else if (r?.notSent && r.rejected) {
        // P0-1：内容本身被拒收（图片超限等）。不能 markNotSent + break——下次放行还会被拒，后面正常的话永远堵在后面。
        // 撤下这一条，原文（剥掉 Hub 信封）随结算事件交给界面退回输入框并说明原因；继续放行后面的条目。
        st.outbox.remove(e.id);
        this._diag(st, 'release-rejected', { id: e.id, source: e.source, error: r.message || r.error || null });
        let returnText = '';
        if (e.source === 'user') {
          try { returnText = String(require('../synthetic-user-filter').splitHubEnvelopes(e.text).text ?? e.text).trim(); }
          catch { returnText = String(e.text || '').trim(); }
        }
        const rejected = { ...r, ok: false, notSent: true, rejected: true, ...(returnText ? { returnText } : {}) };
        this._settleWaiter(st, e.id, rejected);
        this._settled(st, e, 'not-sent', rejected);
        this._emit(st);
        continue;
      }
      else if (r?.notSent) {
        // m20 P1：放行时被拒收。卡片里亲手打的话留在待发箱，下次放行再发；群聊 / 组队等有人在等结果的，
        // 如实结算「未发送」并撤下（否则 waitQueuedDelivery 永远等不到；撤下防止对方按失败处理后又被补发一遍）。
        if (e.source === 'user' && !st.waiters?.has(e.id)) { st.outbox.markNotSent(e.id, { replay }); break; }
        // 负责人 #2008 ②：卡片发（终端空闲）先交回再发的那一句，交回后被拒收——不撤下、不丢：留在待发箱，
        // 回给界面「排队中」气泡（撤回 / 打断并立即发送可重发），说明没发出的原因。
        if (e.source === 'user' && st.cardHandbackIds?.has(e.id)) {
          st.outbox.markNotSent(e.id, { replay });
          st.cardHandbackIds.delete(e.id);
          this._diag(st, 'card-handback-rejected', { id: e.id, error: r?.error || null });
          this._settleWaiter(st, e.id, { ok: true, queued: true, sendStatus: 'queued', outboxId: e.id, holdReason: 'terminal-turn',
            message: '没发出 · 留在待发区，可撤回或点「打断并立即发送」重发', notSentReason: r?.message || r?.error || null });
          break;
        }
        st.outbox.remove(e.id);
        this._diag(st, 'release-not-sent', { id: e.id, source: e.source });
        this._settleWaiter(st, e.id, r);
        this._settled(st, e, 'not-sent', r);
        break;
      }
      else if (r?.userMessageId) st.outbox.note(e.id, { userMessageId: r.userMessageId });
      this._settleDelivery(st, e, r || { ok: false }, replay);
      this._emit(st);
    }
    if (cardDefer && this.states.get(st.sessionId) === st && this._cardQueued(st).length) this._defer(st, 'structured', null, { why: 'card-queued' });
    this._emit(st);
  }

  /**
   * m18 合同：撤回还没发出的排队条目（组队 / 群聊「停止」用，避免两本账各发一次）。
   * @returns {boolean} 撤下了返回 true；已发出 / 不存在返回 false
   */
  cancelQueued(sessionId, outboxId) {
    const st = this.states.get(sessionId);
    const e = st?.outbox.get(outboxId);
    if (!e || e.state !== 'pending') return false;
    st.outbox.drop(outboxId);
    this._diag(st, 'cancel-queued', { id: outboxId });
    // W-B：卡片排队的话都撤回了，就不再等本轮结束交回（终端照常开着）。
    if (st.deferred?.why === 'card-queued' && !this._cardQueued(st).length) this._clearDeferred(st, 'card-queue-empty');
    this._settleWaiter(st, outboxId, { ok: false, notSent: true, error: 'cancelled', message: '已撤回，未发送' });
    this._settled(st, e, 'dropped', { ok: false, error: 'cancelled' });
    this._emit(st);
    return true;
  }

  // m18 合同：待发箱条目最终结算时发一次 submission-settled。
  _settled(st, e, outcome, result) {
    try {
      this.emit('submission-settled', { sessionId: st.sessionId, outboxId: e.id, clientSubmissionId: e.clientSubmissionId || null,
        outcome, result: result || null });
    } catch (error) { this.logger.warn?.('[channel] submission-settled listener failed:', error.message); }
  }

  _settleDelivery(st, entry, result, replay = false) {
    st.nativeQueueWaiters?.delete(entry.id);
    this._settleWaiter(st, entry.id, result);
    this._settled(st, entry, result.notSent ? 'not-sent' : 'delivered', result);
    try {
      this.emit('outbox-delivered', { sessionId: st.sessionId, outboxId: entry.id, clientSubmissionId: entry.clientSubmissionId || null,
        source: entry.source, replay, result: { ok: result.ok !== false, sendStatus: result.sendStatus || null,
          unconfirmed: !!result.unconfirmed, error: result.error || null } });
    } catch {}
  }

  // ── 需要用户决定的事 ─────────────────────────────────────────────────────────

  /**
   * 结果不明：「已核对，继续」只解除阻塞，不替用户发话（修订 2 第 4 条）；「放弃这一步」同样解除阻塞。
   * 两者都放行待发箱；要不要让模型继续由用户自己打字决定。
   */
  async resolveUnknown(sessionId, action, { unknownId, epoch } = {}) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (!st) return { ok: false, error: '会话不在通道控制下' };
      if (!['continue', 'discard'].includes(action)) return { ok: false, error: '未知操作：' + action };
      if (!st.unknownTool) return { ok: false, stale: true, error: '这张卡已经处理过了' };
      // CAS：旧卡上的按钮一律失效。
      if (unknownId !== st.unknownTool.unknownId || (epoch != null && Number(epoch) !== st.unknownTool.epoch)) {
        return { ok: false, stale: true, error: '这张卡已过期，请看最新的提示' };
      }
      this._diag(st, 'resolve-unknown', { action, tool: st.unknownTool });
      st.unknownTool = null;
      this._emit(st);
      if (st.phase === 'active') await this._flush(st);
      return { ok: true };
    });
  }

  /** 「这句话可能没送到」：resend 回到待发箱按序发出；drop 不再发。 */
  async resolveUndelivered(sessionId, id, action) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (!st) return { ok: false, error: '会话不在通道控制下' };
      if (!['resend', 'drop'].includes(action)) return { ok: false, error: '未知操作：' + action };
      const e = st.outbox.get(id);
      if (!e || e.state !== 'unsure') return { ok: false, error: '这条已经处理过了' };
      this._diag(st, 'resolve-undelivered', { id, action });
      if (action === 'drop') {
        st.outbox.drop(id);
        this._settleWaiter(st, id, { ok: false, notSent: true, error: 'dropped', message: '用户选择不发' });
        this._settled(st, e, 'dropped', { ok: false, error: 'dropped' });
      }
      else st.outbox.requeue(id);
      this._emit(st);
      if (action === 'resend' && st.phase === 'active') await this._flush(st);
      // 「不发」：把原文交回界面放进输入框，改了再发。
      return action === 'drop' ? { ok: true, text: e.text } : { ok: true };
    });
  }

  // ── 自动兜底 ───────────────────────────────────────────────────────────────

  /**
   * 结构化进程意外退出 / 断开。由宿主在 native exit / disconnected 时调用。
   * dead=true：调用方亲眼看到进程退出（状态字段可能还没来得及改），不再核对。
   */
  onStructuredExit(sessionId, { reason = '结构化进程退出', dead = false, pid = null, turnCutAt = null, expected = null } = {}) {
    return this._serial(sessionId, async () => {
      const st = this.states.get(sessionId);
      if (!st || st.channel !== 'structured' || st.phase !== 'active' || st.forcing) return { ok: false, ignored: true };
      if (st.expectedRestart && st.expectedRestart.until > this.now()) {
        this._diag(st, 'structured-exit-expected', { reason, expected: st.expectedRestart.reason });
        return { ok: false, ignored: true, expected: st.expectedRestart.reason };
      }
      // 退出的不是当前写入方（交接 / 重连已经换上了新进程）：不算失败。通知不因控制器忙而丢弃，排队到这里再判断。
      if (pid && typeof this.host.currentPid === 'function' && this.host.currentPid(sessionId) !== pid) return { ok: false, ignored: true, replaced: true };
      // 排队期间已经重连好了（同一次断开触发了多次通知）：不再算一次失败。
      if (!dead && this.host.isChannelDead && !this.host.isChannelDead(sessionId)) return { ok: false, ignored: true, alive: true };
      // 预期内的断开（用户点停止、引擎 15 秒不确认被强杀）：照常重连，但不记失败、不往「转终端」配额里算。
      // 重连失败才按普通失败走策略。
      if (expected) {
        this._diag(st, 'structured-exit-expected', { reason, expected, reconnect: true });
        if (await this._reconnect(st, reason)) return { ok: true, action: 'reconnect', expected };
        // 原地重连没成：记一次失败并直接收口到终端（不再白重连第二轮，也不悬空卡住待发箱）。
        this.policy.onStructuredFailure(sessionId, '重连失败：' + reason);
        this._diag(st, 'structured-exit', { reason, action: 'takeover-pty', expected });
        const taken = await this._takeover(sessionId, 'pty', { reason: '重连失败：' + reason, auto: true });
        if (taken?.ok) this._turnCut(this.states.get(sessionId) || st, turnCutAt, reason);
        return taken;
      }
      const decision = this.policy.onStructuredFailure(sessionId, reason);
      this._diag(st, 'structured-exit', { reason, action: decision.action, attempt: decision.attempt });
      if (decision.action === 'reconnect') {
        if (await this._reconnect(st, reason)) { this._turnCut(st, turnCutAt, reason); return { ok: true, action: 'reconnect' }; }
        const again = this.policy.onStructuredFailure(sessionId, '重连失败：' + reason);
        if (again.action === 'reconnect') return { ok: false, action: 'reconnect' };
      }
      const taken = await this._takeover(sessionId, 'pty', { reason, auto: true });
      if (taken?.ok) this._turnCut(this.states.get(sessionId) || st, turnCutAt, reason);
      return taken;
    });
  }

  // 待发箱里还有没了结的条目（原消息正在补发 / 待核对）时不续——补发本身就是接续，再续会重复。
  _turnCut(st, turnCutAt, reason) {
    if (!turnCutAt || !st) return;
    const open = st.outbox.list().filter(e => e.state !== 'confirmed' && e.state !== 'dropped').length;
    this._diag(st, 'turn-cut', { at: turnCutAt, reason, open, channel: st.channel });
    if (open) return;
    try { this.host.onTurnCut?.(st.sessionId, { at: turnCutAt, reason: '进程中途退出（' + String(reason || '').slice(0, 60) + '）' }); }
    catch (error) { this._diag(st, 'turn-cut-failed', { error: error.message }); }
  }

  async _reconnect(st, reason) {
    const ctx = this._ctx(st);
    let live = () => true;
    const check = () => { if (!live()) throw Object.assign(new Error('重连已被取代'), { code: 'SUPERSEDED' }); };
    try {
      st.phase = 'handing-off';
      st.handoffTo = 'structured';
      st.epoch += 1;
      live = this._token(st, ctx);
      const turnWasActive = !!(this.host.isTurnActive?.(st.sessionId) || this.host.wasTurnActive?.(st.sessionId));
      this._persistHandoff(st, 'structured', 'structured');
      this._step(st, 1, 2, 2, '正在重连 · ' + reason);
      const tail = await this._tail(st, ctx);
      // Codex 复审 B：读记录期间被看门狗 / 强制出口取代（终端已 active），醒来不能再把写权改回结构化。
      check();
      this._markUnknown(st, tail.danglingTool, turnWasActive);
      st.fence = this.lease.acquire(st.key, 'structured', {}, { fromFence: st.fence }).fence;
      const resumeId = st.adapter.nativeId(ctx.info);
      // 起进程（含 session/new|load 与配置）和就绪共用一个截止时间：适配器声明的结构化时限（Antigravity 95 秒），缺省 30 秒。
      const readyMs = Number(st.adapter.structuredReadyTimeoutMs) || 30000;
      const deadline = this.now() + readyMs;
      const left = () => Math.max(1, deadline - this.now());
      const restart = typeof st.adapter.reconnectStructured === 'function' ? st.adapter.reconnectStructured(ctx, { resumeId })
        : (async () => { try { await st.adapter.stopStructured(ctx); } catch {} await st.adapter.startStructured(ctx, { resumeId }); })();
      await withTimeout(restart, left(), '重连后未在期限内就绪');
      check(); // 评审 N1
      await withTimeout(st.adapter.ready(ctx, 'structured'), left(), '重连后未在期限内就绪');
      check();
      this._bindAfterStart(st);
      this._step(st, 2, 2, 0, null);
      st.phase = 'active'; st.reason = null;
      this._setChannel(st);
      await this._flush(st, { sourceExited: true });
      st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      this.host.persistHandoff?.(st.sessionId, null);
      this._diag(st, 'reconnected', {});
      this._emit(st);
      return true;
    } catch (error) {
      if (error.code === 'SUPERSEDED' || !live()) { this._diag(st, 'reconnect-superseded', {}); return true; }
      this._diag(st, 'reconnect-failed', { error: error.message });
      this.host.persistHandoff?.(st.sessionId, null);
      st.phase = 'active'; st.step = 0; st.stepTotal = 0; st.stepDetail = null;
      return false;
    }
  }

  // ── 内部 ───────────────────────────────────────────────────────────────────

  _persistHandoff(st, from, to, phase = 'handing-off', extra = null) {
    try {
      this.host.persistHandoff?.(st.sessionId, { phase, from, to, epoch: st.epoch, fence: st.fence,
        pending: st.outbox.list().map(e => e.id), unknownTool: st.unknownTool || null, at: this.now(), ...(extra || {}) });
    } catch (error) { this._diag(st, 'persist-handoff-failed', { error: error.message }); }
  }

  // 这一次操作的交接代号：给宿主的启动 / 停止带上（ctx.channelToken），作废或会话关闭后迟到的启动自己停掉（评审 N1/N2/N3）。
  _token(st, ctx) {
    const epoch = st.epoch;
    const live = () => this.states.get(st.sessionId) === st && st.epoch === epoch;
    if (ctx) ctx.channelToken = live;
    return live;
  }

  async _waitSettled(st, ms) {
    const deadline = this.now() + ms;
    while (this.now() < deadline) {
      if (!this.host.isTurnActive?.(st.sessionId)) return true;
      await sleep(100);
    }
    return false;
  }

  /** 迟到的回调 / 审批 / 按键核对：句柄所属的 epoch 还是不是当前这一代。 */
  isCurrentEpoch(sessionId, epoch) { const st = this.states.get(sessionId); return !!st && Number(epoch) === st.epoch; }

  /**
   * 原始按键、审批、配置等非 prompt 写入的闸门（修订 4 第 3 条）。
   * 交接进行中一律丢弃并提示（不把按键串当成 prompt 排队）；写权不在 channel 时拒绝。
   * @returns {{ok:boolean, reason?:string}}
   */
  inputGate(sessionId, channel = null, { typed = true } = {}) {
    const st = this.states.get(sessionId);
    if (!st) return { ok: true };
    if ((st.channel === 'pty' || st.channel === 'pty-attached') && channel !== 'structured' && channel !== 'pty-attached') {
      st.lastTerminalInputAt = this.now();
      // 真正按键（不含终端自动发的焦点进出、鼠标、协议应答）：只有它才收起「继续被中断的这一轮」。
      if (typed) st.lastTerminalTypedAt = st.lastTerminalInputAt;
    }
    if (st.phase === 'handing-off') return { ok: false, reason: '正在交接通道，这次按键没有发出' };
    if (st.replaying && st.channel === 'pty' && hubDeliveries.getStore()?.sessionId !== sessionId) return { ok: false, reason: '正在把排队的话送进终端，送完再打字' };
    if (st.phase === 'failed') return { ok: false, reason: '通道交接失败，请先重试' };
    if (channel && channel !== st.channel && !(channel === 'pty' && st.channel === 'pty-attached')) {
      return { ok: false, reason: '写权已经交给另一个通道，这次操作没有发出' };
    }
    return { ok: true };
  }

  // 交接后实际生效的模型与思考档（读会话 info：交接时由适配器 / 建会话写回）。
  _carried(ctx) {
    const info = ctx?.info || {};
    const codex = /^codex(?:-resume)?$/.test(info.kind || ctx?.kind || '');
    const model = info.currentModel?.id || (!codex && info.currentModel?.displayName) || info.model || null;
    const effort = info.effort || info.reasoningEffort || null;
    return model || effort ? { model: model ? String(model) : null, effort: effort ? String(effort) : null } : null;
  }

  _bindAfterStart(st) {
    const holder = this.host.holderOf?.(st.sessionId);
    if (holder) this.lease.bindHolder(st.key, st.fence, holder);
    try { this.host.rebindOwner?.(st.sessionId); } catch (error) { this._diag(st, 'rebind-owner-failed', { error: error.message }); }
  }

  _setChannel(st, extra = {}) {
    if (st.channel !== 'structured') { st.startHold = false; st.startFailReason = null; } // 审查 #2：离开结构化就收起启动排队
    this.host.setChannel?.(st.sessionId, { channel: st.channel, fence: st.fence, manual: st.manual, ...extra });
  }

  _ctx(st) {
    // 不展开宿主给的对象：handle 等是取值器，交接过程中会换成新进程。
    const ctx = (this.host.context && this.host.context(st.sessionId)) || {};
    if (!('sessionId' in ctx)) ctx.sessionId = st.sessionId;
    if (!('kind' in ctx)) ctx.kind = st.kind;
    if (!('info' in ctx)) ctx.info = {};
    const hostIdChange = ctx.onIdChange;
    ctx.onIdChange = key => { this.onIdChange(st.sessionId, key); hostIdChange?.(key); };
    ctx.emitStep = (step, detail) => {
      st.stepDetail = detail == null ? null : String(detail).slice(0, 200);
      this._diag(st, 'adapter-step', { step, detail: st.stepDetail });
      this._emit(st);
    };
    return ctx;
  }

  _step(st, n, total, eta, reason, extra) {
    st.step = n; st.stepTotal = total; st.etaSec = eta;
    if (reason !== undefined) st.reason = reason;
    this._diag(st, 'step', { step: n, total, name: total === COLD_STEPS ? STEP_NAMES[n] : undefined, ...(extra || {}) });
    this._emit(st);
  }


  _isAiEntry(e) { return !!e && e.source !== 'user'; }

  _quietNote(st, kind) {
    const prev = st.quietNote && st.quietNote.kind === kind && this.now() - st.quietNote.at < QUIET_NOTE_MS ? st.quietNote.count : 0;
    st.quietNote = { kind, count: prev + 1, at: this.now() };
  }

  /**
   * AI 消息核对不出（记录里缺、或读不到记录）：补发 1 次；已补过还对不上就放弃——结算「没发出」交回投递方（组队 / 群聊的等待方按失败处理），
   * 发 'ai-undelivered' 事件，状态行留一行灰字。返回 'replay' | 'returned'。
   */
  _settleAiUnconfirmed(st, e, verdict, { noReplay = false } = {}) {
    if (!noReplay && (e.replayCount || 0) < MAX_REPLAYS && st.outbox.markReplayDue(e.id)) {
      this._diag(st, 'ai-auto-replay', { id: e.id, verdict, source: e.source });
      this._quietNote(st, 'ai-replay');
      return 'replay';
    }
    st.outbox.remove(e.id);
    const r = { ok: false, notSent: true, error: 'ai-undelivered', message: '补发后仍没在会话记录里找到这条消息，已退回发件方' };
    this._diag(st, 'ai-undelivered-returned', { id: e.id, verdict, source: e.source, replayCount: e.replayCount || 0 });
    this._settleWaiter(st, e.id, r);
    this._settled(st, e, 'not-sent', r);
    try { this.emit('ai-undelivered', { sessionId: st.sessionId, outboxId: e.id, source: e.source, text: e.text, payload: e.payload || null }); } catch {}
    this._quietNote(st, 'ai-returned');
    return 'returned';
  }

  /** 本人的话标成没确认后，隔 5 秒 / 30 秒 / 2 分钟各按会话记录再核一次（交接刚完成时记录常常还没写完）。 */
  _scheduleUnsureRecheck(st) {
    if (st.closed) return;
    // 每有新条目变成待核就重排一轮（不让新来的只剩最后那次 2 分钟的复核）。
    for (const t of st.unsureTimers || []) clearTimeout(t);
    const plan = this.unsureRecheckMs || UNSURE_RECHECK_MS;
    st.unsureTimers = plan.map((ms, i) => {
      const t = setTimeout(() => {
        const final = i === plan.length - 1;
        if (final) st.unsureTimers = [];
        if (st.closed || this.states.get(st.sessionId) !== st) return;
        void this._serial(st.sessionId, () => this._recheckUnsure(st, { final })).catch(() => {});
      }, ms);
      t.unref?.();
      return t;
    });
  }

  async _recheckUnsure(st, { final = false } = {}) {
    const left = st.outbox.unsure();
    if (!left.length) return;
    const ctx = this._ctx(st);
    let changed = false, replay = false;
    const wasVerifying = st.verifying?.size > 0;
    // 审查 #3：一条证据只抵一个条目（同文本的两句「继续」不能都靠同一条记录确认），按发出顺序对账。
    const used = new Set();
    for (const e of left.sort((a, b) => (a.sentAt || 0) - (b.sentAt || 0))) {
      const tail = e.cursor == null ? { userEntries: null, complete: false } : await this._tail(st, ctx, e.cursor);
      const verdict = Outbox.judge(e, tail.userEntries, used, { cleanText: this.host.cleanUserText });
      if (verdict === 'confirmed') {
        st.outbox.markConfirmed(e.id);
        this._diag(st, 'unsure-confirmed-later', { id: e.id, source: e.source });
        changed = true;
      } else if (this._isAiEntry(e) && verdict === 'missing' && tail.complete === true) {
        // 记录读全了确实没有：AI 消息补发 1 次；补过仍没有就退回发件方。
        if (this._settleAiUnconfirmed(st, e, verdict) === 'replay') replay = true;
        changed = true;
      } else if (this._isAiEntry(e) && final) {
        // 审查 #1：到最后一次复核仍读不出记录——判断不了进没进，不补发（免得重复），退回发件方让它自己决定。
        this._settleAiUnconfirmed(st, e, verdict, { noReplay: true });
        changed = true;
      }
    }
    // 复核过一次仍对不上的本人的话：现在才出卡。
    if (wasVerifying) { st.verifying.clear(); changed = true; }
    if (replay && st.phase === 'active') await this._flush(st);
    else if (changed) this._emit(st);
  }

  _coldBudget(st, family, to) {
    const { cold, coldClaude, coldCodex, coldGeminiPty } = this.budgets;
    const base = family === 'codex' ? coldCodex : family === 'claude' ? coldClaude ?? cold
      : family === 'gemini' && to === 'pty' ? coldGeminiPty : cold;
    return Math.max(base, to === 'structured' ? Number(st.adapter?.structuredReadyTimeoutMs) || 0 : 0);
  }

  /** 本人后来又正常发出了一句：之前没确认的话不再挂着（你已经往下聊了），静默收起，状态行留一行灰字。 */
  // since：这句新话是什么时候说的（直接发出 = 此刻；排队后放行 = 入队时刻）。卡上点「重发」、补发的旧话不算继续对话。
  _supersedeUnsure(st, entry, since = this.now()) {
    if (!entry || entry.source !== 'user') return;
    const sentAt = since;
    for (const e of st.outbox.unsure().filter(x => !this._isAiEntry(x) && (Number(x.sentAt) || 0) < sentAt)) {
      st.outbox.drop(e.id);
      this._settleWaiter(st, e.id, { ok: false, notSent: true, error: 'superseded', message: '你已继续对话，这句没确认送到的话已收起' });
      this._settled(st, e, 'dropped', { ok: false, error: 'superseded' });
      this._diag(st, 'unsure-superseded', { id: e.id, by: entry.id });
      this._quietNote(st, 'superseded');
    }
  }

  _emit(st) {
    this._watchdog(st);
    const payload = this.getState(st.sessionId) || { sessionId: st.sessionId, channel: st.channel, phase: st.phase };
    try { this.emit('channel-state', payload); } catch (error) { this.logger.warn?.('[channel] state listener failed:', error.message); }
  }

  /**
   * 交接鲁棒化（2026-12-02）：看门狗。停在「交接中」超过（这家总时限 + 余量）时，不管卡在哪一步、哪个 await 没有上限，
   * 都强制用终端收口（作废卡住的那次交接，epoch+1）。强制出口自己在跑时不重复触发；它本身各步都有上限。
   */
  _watchdog(st) {
    if (st.phase !== 'handing-off' || st.closed || this.states.get(st.sessionId) !== st) {
      if (st.watchdogTimer) { clearTimeout(st.watchdogTimer); st.watchdogTimer = null; }
      return;
    }
    if (st.watchdogTimer || st.forcing) return;
    const family = registry.channelFamily?.(st.kind);
    // 去结构化（含重连）才按适配器的结构化就绪时限放宽（agy 95 秒），其余按这家的冷接总时限。
    const budget = this._coldBudget(st, family, st.handoffTo);
    const ms = (this.watchdogMs ?? (budget + WATCHDOG_GRACE_MS));
    const epoch = st.epoch;
    st.watchdogTimer = setTimeout(() => {
      st.watchdogTimer = null;
      if (st.phase !== 'handing-off' || st.closed || st.forcing || this.states.get(st.sessionId) !== st) return;
      // 换了一次操作（中途回到过 active 又开始新的交接）：按新的一次重新计时。
      if (st.epoch !== epoch && st.watchdogEpochSeen !== st.epoch) { st.watchdogEpochSeen = st.epoch; return this._watchdog(st); }
      // 先作废卡住的那次（epoch+1 由强制出口做），并让出串行锁：后面排队的操作不被它拖住。
      const dropped = this._abandonSerial(st.sessionId);
      this._diag(st, 'watchdog', { ms, step: st.step, epochAtArm: epoch, epoch: st.epoch, dropped });
      const target = st.handoffTo === 'structured' ? 'structured' : 'pty';
      this._converge(st, target, Object.assign(new Error('交接停在中间态太久'), { code: 'WATCHDOG' }), 'watchdog').catch(() => {});
    }, ms);
    st.watchdogTimer.unref?.();
  }

  _diag(st, event, detail = {}) {
    const line = JSON.stringify({ at: new Date(this.now()).toISOString(), sessionId: st.sessionId, kind: st.kind,
      channel: st.channel, fence: st.fence, phase: st.phase, event, ...detail });
    try { appendRotating(this.diagFile, line + '\n'); }
    catch (error) { this.logger.warn?.('[channel] diagnostics write failed:', error.message); }
  }
}

module.exports = { ChannelController, TERMINAL_KEEP_MS, COLD_STEPS, HOT_STEPS, STEP_NAMES, STOP_TIMEOUT_MS, EXPECTED_RESTART_MS, HANDOFF_BUDGET_MS, isReadOnlyTool };
