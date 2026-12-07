'use strict';
const { EventEmitter } = require('events');
const { randomUUID, createHash } = require('crypto');
const { ClaudeStreamClient, protocolError } = require('../main/claude-stream-client');
const { resolveHandshakeBudget } = require('./claude-handshake-timeout.js');
const { CONTINUATION_ORIGINS, claudeTranscriptTurns, tailClaudeRecords, groupClaudeRecords, hubSystemFrame } = require('./claude-native-transcript');
const { findNativeClaudeHistory, processExists, renameNativeClaudeHistory } = require('./claude-native-history');
const ownership = require('./native-session-ownership');
const { ClaudeNativeActivities } = require('./claude-native-activities');
const { NATIVE_CONFIRMATION_MS } = require('./native-confirmation-policy');
const { probeSubmissionReceipt } = require('./claude-receipt-probe');
const { noteSessionStart } = require('./claude-model-discovery');
const { wakingTasks } = require('./session-activity');

const BACKEND = 'claude-stream-json';
const TERMINAL = new Set(['completed', 'failed', 'interrupted']);
const DELEGATED = new Set(['local_agent', 'local_workflow']);
// 点停止后，拒绝待批请求、停后台任务、撤回插话这些附带动作总共最多等 3 秒（负责人 #1853/#1902）。
const STOP_BUDGET_MS = 3000;
// 消息帧按需读回（2026-12-03 主进程内存）：每次提交的完整消息帧（含工具结果）以前全部常驻，生产 24 个活跃会话约 200MB。
// 没结束的提交和最近 KEEP_RESIDENT 条已结束提交常驻；更早的只留帧编号（排除表要用），messages 变成取值器：
// 任何地方读到它都从提交日志按字节位置读回、恢复常驻，不会拿到残缺历史；之后每轮结束或空闲一分钟再清掉。
// CLAUDE_HUB_NATIVE_KEEP_RESIDENT 只给端到端测试调低（几轮就触发清理）；生产不设。
const KEEP_RESIDENT = Number.isFinite(Number(process.env.CLAUDE_HUB_NATIVE_KEEP_RESIDENT)) && process.env.CLAUDE_HUB_NATIVE_KEEP_RESIDENT !== "" ? Math.max(0, Number(process.env.CLAUDE_HUB_NATIVE_KEEP_RESIDENT)) : 8;
const EVICT_DELAY_MS = Number(process.env.CLAUDE_HUB_NATIVE_EVICT_DELAY_MS) > 0 ? Number(process.env.CLAUDE_HUB_NATIVE_EVICT_DELAY_MS) : 60_000;
const FRAME_OWNER = Symbol('frameOwner');
// 只改了内存、还没写进日志的帧（后台子 Agent 进度、「运行中」Hook）：有这类帧的提交不清出内存，否则读回会丢掉它们。
const UNPERSISTED = Symbol('unpersistedFrames');
function evictedMessagesGetter() { return this[FRAME_OWNER]._hydrate(this); }
function evictedMessagesSetter(value) {
  Object.defineProperty(this, 'messages', { value, writable: true, enumerable: true, configurable: true });
  delete this.evictedFrameIds;
}
const TASK_TERMINAL = new Set(['completed', 'failed', 'stopped', 'killed', 'cancelled']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Measured against Claude Code 2.1.269: `/effort banana` answers "Valid options
// are: low, medium, high, xhigh, max, ultracode, auto". The --effort launch flag
// accepts only the first five, so only those are written back to the args.
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'auto']);
const EFFORT_LAUNCH_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function contentBlocks(text, attachments = []) {
  if (typeof text !== 'string') throw new TypeError('Claude prompt must be one string');
  const content = [{ type: 'text', text }];
  for (const item of attachments) {
    if (item.type !== 'image' || !item.source || !['base64', 'url'].includes(item.source.type)) {
      throw new Error('Unsupported Claude attachment; expected an SDK image source');
    }
    content.push({ type: 'image', source: { ...item.source } });
  }
  return content;
}
function canonicalContent(content) {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
const sameRule = (a, b) => JSON.stringify(stable({ ...a, destination: null })) === JSON.stringify(stable({ ...b, destination: null }));
function allowedPermissionUpdates(request, updates) {
  if (!Array.isArray(updates)) throw protocolError('权限规则格式无效', 'CLAUDE_PERMISSION_INVALID');
  const suggestions = Array.isArray(request.params?.suggestions) ? request.params.suggestions : [];
  const planEdits = request.params?.toolName === 'ExitPlanMode' ? [{ type: 'setMode', mode: 'acceptEdits' }] : [];
  return updates.map(update => {
    if (!update || typeof update !== 'object' || ![...suggestions, ...planEdits].some(allowed => sameRule(allowed, update))) {
      throw protocolError('这条权限规则不是 Claude 为本次请求建议的，未采用', 'CLAUDE_PERMISSION_INVALID');
    }
    return { ...update, destination: 'session' };
  });
}
function digest(content) { return createHash('sha256').update(JSON.stringify(stable(canonicalContent(content)))).digest('hex'); }
function textOf(content) {
  if (typeof content === 'string') return content;
  return (content || []).filter(block => block.type === 'text').map(block => block.text).join('');
}
// 压缩后引擎合成的摘要帧（2.1.322 实测开头固定）。返回摘要正文（去掉固定前言），不是摘要帧返回 null。
const COMPACT_SUMMARY_RE = /^This session is being continued from a previous conversation/;
const COMPACT_SUMMARY_MAX = 6000;
function compactSummaryText(message) {
  if (message?.isSynthetic === false) return null;
  const text = textOf(message?.message?.content);
  if (!COMPACT_SUMMARY_RE.test(String(text || '').trimStart())) return null;
  const at = text.indexOf('Summary:');
  return (at >= 0 ? text.slice(at + 'Summary:'.length) : text).trim();
}
// 引擎压缩失败原因：常见的几条翻成白话，原文附在后面；其余原样给出（去掉句末标点，后面接「。」）。
function compactErrorText(error) {
  const raw = String(error || '').trim().replace(/[。.!！\s]+$/, '');
  if (/not enough messages/i.test(raw)) return `对话里还没有可压缩的内容（${raw}）`;
  if (/prompt is too long|context.*(too long|exceed)/i.test(raw)) return `上下文已经超过模型上限，压缩请求本身也放不下（${raw}）；可以先 /clear 或新开会话`;
  if (/abort|interrupt|cancel/i.test(raw)) return `压缩被中断（${raw}）`;
  return raw || '引擎没有给出原因';
}
function fmtTokens(n) { return n >= 1000 ? (Math.round(n / 100) / 10) + 'k' : String(n); }
// /compact 完成后输入框上方的结果：「上下文已压缩：31.2k → 3.8k token（占用 4% → 0.5%），用时 7.6 秒。」
function compactDoneText(entry, maxTokens) {
  const max = Number(maxTokens) > 0 ? Number(maxTokens) : null;
  const pct = n => max && Number.isFinite(n) ? (n / max * 100 < 1 ? (Math.round(n / max * 1000) / 10) : Math.round(n / max * 100)) + '%' : null;
  const pre = entry.preTokens, post = Number.isFinite(entry.contextAfter) ? entry.contextAfter : entry.postTokens;
  let text = '上下文已压缩';
  if (Number.isFinite(pre) && !Number.isFinite(entry.contextAfter) && Number.isFinite(entry.postTokens)) {
    // 整份占用没刷新回来：引擎的 post_tokens 只算对话消息，不和压缩前的整份占用放在一起比，免得看着像压掉了九成
    text += `：压缩前 ${fmtTokens(pre)} token，对话内容压到 ${fmtTokens(entry.postTokens)} token（另有系统提示和工具定义不参与压缩）`;
  } else if (Number.isFinite(pre) && Number.isFinite(post)) {
    text += `：${fmtTokens(pre)} → ${fmtTokens(post)} token`;
    if (pct(pre) && pct(post)) text += `（占用 ${pct(pre)} → ${pct(post)}）`;
  } else if (Number.isFinite(pre)) text += `：压缩前 ${fmtTokens(pre)} token`;
  if (Number.isFinite(entry.durationMs)) text += `，用时 ${Math.round(entry.durationMs / 100) / 10} 秒`;
  return text + '。可以接着聊，摘要在卡片里「查看摘要」。';
}
// The backstage pane is a terminal: model text arrives as plain newlines and an
// escape sequence from a tool result must never be able to drive the emulator.
// Same contract the Codex native session uses for its own backstage output.
function sanitizeTerminal(text) {
  return String(text || '').replace(/\x1b/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

function initialRuntime(sessionId, previous) {
  return { state: 'unknown', connection: 'connecting', epoch: (previous?.epoch || 0) + 1, revision: 0,
    providerSessionId: sessionId, turnId: null, userMessageId: null, ownerPid: process.pid, childPid: null,
    startedAt: 0, completedAt: 0, requests: [], waitingFlags: [], submission: null, queued: [],
    reason: previous && !TERMINAL.has(previous.state) && previous.state !== 'idle'
      ? '上次 Claude 提交状态需要核对' : '正在连接 Claude' };
}

class ClaudeNativeSession extends EventEmitter {
  constructor(options = {}) {
    super();
    // 自己的一份浅拷贝：构造完要放开恢复用的整份记录，不能改调用方传进来的对象。
    options = { ...options };
    this.options = options;
    this.sessionId = options.resumeSessionId && !options.fork ? options.resumeSessionId : options.sessionId || randomUUID();
    if (!UUID.test(this.sessionId) || (options.resumeSessionId && !UUID.test(options.resumeSessionId))) {
      throw new Error('Claude resume/new session requires an exact UUID');
    }
    const forked = !!options.fork && !!options.resumeSessionId && options.resumeSessionId !== this.sessionId;
    const previousRuntime = forked ? { epoch: options.restoredRuntime?.epoch, state: 'idle' } : options.restoredRuntime;
    this.runtime = initialRuntime(this.sessionId, previousRuntime);
    this.unreconciled = !!previousRuntime && !TERMINAL.has(previousRuntime.state) && previousRuntime.state !== 'idle';
    this.records = new Map();
    for (const saved of options.restoredRecords || []) {
      // /clear 换绑 id 后，旧 id 下已结束的提交仍留在本会话的提交日志里；它们属于旧对话，跳过即可。
      // 没结束的旧提交仍按原规则拒绝，避免把另一段对话的悬空提交认到新对话上。
      if (saved.providerSessionId !== this.sessionId && (TERMINAL.has(saved.status || saved.sendStatus) || saved.reconciliation)) {
        // 不属于本段对话的旧提交本会话不读：它在日志里的帧也不必常驻（2026-12-03 主进程内存）。
        try { options.evictSubmissionFrames?.(saved.submissionId); } catch {}
        continue;
      }
      if (saved.providerSessionId !== this.sessionId) throw new Error('Stored submission belongs to a different Claude session');
      if (digest(saved.content) !== saved.promptFingerprint) throw new Error('Stored Claude submission content is corrupted');
      const savedStatus = saved.status || saved.sendStatus;
      const terminal = TERMINAL.has(savedStatus);
      const status = terminal ? savedStatus : 'unknown';
      // 帧只放进 messages，不在记录上再留一份 transcriptMessages 数组（否则清掉 messages 也释放不了，2026-12-03）。
      const { transcriptMessages: _frames, ...savedFields } = saved;
      this.records.set(saved.submissionId, { ...savedFields, fingerprint: saved.promptFingerprint, status,
        accepted: saved.accepted === true || (saved.accepted == null && terminal), started: terminal, durable: true,
        messages: new Map((saved.transcriptMessages || []).map(frame => [frame.uuid || frame.message?.id, frame])),
        resolve() {}, reject() {}, ack: Promise.resolve(null) });
      if (!terminal && !saved.reconciliation) this.unreconciled = true;
    }
    if (this.records.size && [...this.records.values()].every(record => TERMINAL.has(record.status) || record.reconciliation)) {
      this.unreconciled = false;
    }
    // A dev-group seat holds its identity without spawning an engine until it is
    // actually given work. Claude owns its session UUID from the start, so an
    // unstarted seat is simply one whose engine has never run -- there is no
    // thread to reconcile and nothing to recover.
    this.lazyStart = options.lazyStart === true || options.restoredRuntime?.lazyStart === true;
    if (this.lazyStart && !this.records.size && !options.resumeSessionId && !this.unreconciled) {
      Object.assign(this.runtime, { state: 'idle', connection: 'unstarted', lazyStart: true,
        reason: '尚未开始，收到消息后启动' });
    }
    this.queue = [];
    this.active = null;
    // 已写进引擎、还没被读到的插话（见 steer()）。
    this.steering = [];
    this.seen = new Set();
    this.tasks = new Map();
    // A fork copies conversation history, not the old engine's activity or task ownership.
    this.activities = new ClaudeNativeActivities(forked ? { ...options, restoredActivities: [] } : options);
    this.activities.recoverTasks(previousRuntime?.backgroundTasks || [], this.runtime.epoch - 1, false);
    this.activities.settleUnknown('hub', { persist: false });
    for (const record of this.records.values()) this.activities.rememberTools(record);
    if (this.activities.pending().length) this.unreconciled = true;
    this.completedResultIds = new Set([...this.records.values(), ...this.activities.records.values()]
      .map(record => record.providerResultId || record.resultId).filter(Boolean));
    this.foregroundState = 'idle';
    this.closed = false;
    this.closePromise = null;
    this._exitEmitted = false;
    this._closedClientExit = null;
    this._closeEpoch = 0;
    this.ready = null;
    this.client = null;
    this.configurationChange = null;
    this.reconnecting = false;
    this.reconnectPending = false;
    this.recoveryReady = false;
    this.backstage = new (require('./claude-backstage').ClaudeBackstage)(this);
    this.on('item', event => this.backstage.frame(event.message, event.userMessageId));
    this.on('lifecycle', event => {
      if (event.type === 'agent-turn-complete') this.backstage.frame(event.result, event.userMessageId);
      if (event.type === 'submission-accepted') {
        const record = this.records.get(event.clientSubmissionId);
        if (record) this.backstage.frame({type:'user', uuid:record.userMessageId, message:{content:record.content}}, record.userMessageId);
      }
    });
    this.on('action-error', message => this.backstage.note('操作失败', message, 'error'));
    if (this.unreconciled) this.runtime.reason = '上次 Claude 提交状态需要核对；不会自动重发';
    // 恢复用的整份记录只在构造时用：放开引用，旧帧才能随清理释放。
    delete this.options.restoredRecords; delete this.options.restoredActivities;
    this.evictSettled();
  }

  evictSettled({ keep = KEEP_RESIDENT } = {}) {
    clearTimeout(this._evictTimer); this._evictTimer = null;
    if (typeof this.options.loadSubmissionFrames !== 'function' || typeof this.options.evictSubmissionFrames !== 'function') return 0;
    const busy = new Set([this.active, ...(this.queue || []), ...(this.steering || [])].map(r => r?.submissionId).filter(Boolean));
    const settled = [...this.records.values()].filter(record => TERMINAL.has(record.status) && !record.reconciliation && !busy.has(record.submissionId)
      && !record[UNPERSISTED]?.size && Object.getOwnPropertyDescriptor(record, 'messages')?.value instanceof Map).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    let evicted = 0;
    for (const record of settled.slice(0, Math.max(0, settled.length - keep))) {
      // 日志确认这份帧在磁盘上有位置、已从它那边拿掉，才把会话里的也换成按需读回。
      let released = false;
      try { released = this.options.evictSubmissionFrames(record.submissionId) === true; } catch {}
      if (!released) continue;
      record.evictedFrameIds = [...record.messages.values()].map(frame => [frame?.uuid || null, frame?.message?.id || null]);
      Object.defineProperty(record, FRAME_OWNER, { value: this, enumerable: false, configurable: true });
      Object.defineProperty(record, 'messages', { get: evictedMessagesGetter, set: evictedMessagesSetter, enumerable: true, configurable: true });
      evicted++;
    }
    return evicted;
  }
  // 读回失败直接抛错：调用方看到的是错误，不是悄悄少了几轮的历史。
  _hydrate(record) {
    const frames = this.options.loadSubmissionFrames(record.submissionId);
    if (!Array.isArray(frames)) throw new Error('Native history frames missing on disk for submission ' + record.submissionId);
    const map = new Map(frames.map(frame => [frame.uuid || frame.message?.id, frame]));
    Object.defineProperty(record, 'messages', { value: map, writable: true, enumerable: true, configurable: true });
    delete record.evictedFrameIds;
    this._scheduleEvict();
    return map;
  }
  _scheduleEvict(ms = EVICT_DELAY_MS) {
    // 去抖：最后一次读回或回合结束 60 秒后才清，正在看、正在上翻的会话不会刚清完又被界面刷新读回。
    clearTimeout(this._evictTimer); this._evictTimer = null;
    if (this.closed) return;
    this._evictTimer = setTimeout(() => { this._evictTimer = null; try { this.evictSettled(); } catch {} }, ms);
    this._evictTimer.unref?.();
  }
  // 只投影某一轮所在的那一组（群聊收答复用）：分组只看元信息，结果与全量投影里这一组的卡片相同，不必把全部历史读回来。
  turnsFor(userMessageId) {
    const records = [...this.records.values(), ...this.activities.records.values()].sort((a, b) => a.createdAt - b.createdAt);
    const group = groupClaudeRecords(records).find(g => [g.record, ...(g.supplements || []), ...g.continuations].some(r => r.userMessageId === userMessageId));
    return group ? claudeTranscriptTurns([group.record, ...(group.supplements || []), ...group.continuations]) : [];
  }

  get pid() { return this.client?.proc?.pid || null; }
  readBackstage(options) { return this.backstage.read(options); }
  async prepareBackstageExport() {
    let page;
    do { page = this.backstage.read({history:true, limit:1}); await new Promise(resolve => setImmediate(resolve)); } while (page.historyMore);
  }
  onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
  print(text) { this.emit('data', sanitizeTerminal(text).replace(/\r?\n/g, '\r\n')); }
  onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
  resize() {}
  kill(options) {
    this.close(options).catch(error => this.emit('action-error', error.message));
  }
  write() { throw new Error('Claude native sessions accept structured prompts, not terminal input'); }
  transcript(options = {}) {
    const records = [...this.records.values(), ...this.activities.records.values()].sort((a, b) => a.createdAt - b.createdAt);
    return claudeTranscriptTurns(options.tailRecords ? tailClaudeRecords(records, options.tailRecords) : records);
  }

  historyExclusions() {
    const excludeEntryIds = []; const excludeMessageIds = [];
    for (const record of [...this.records.values(), ...this.activities.records.values()]) {
      excludeEntryIds.push(record.userMessageId);
      // 已清掉帧的旧提交用留下的编号，不触发读回。
      if (record.evictedFrameIds) for (const [uuid, messageId] of record.evictedFrameIds) { if (uuid) excludeEntryIds.push(uuid); if (messageId) excludeMessageIds.push(messageId); }
      for (const frame of [...(record.evictedFrameIds ? [] : record.messages?.values() || []), ...(record.streams?.values() || [])]) {
        if (frame.uuid) excludeEntryIds.push(frame.uuid);
        if (frame.message?.id) excludeMessageIds.push(frame.message.id);
      }
    }
    return { excludeEntryIds, excludeMessageIds };
  }

  // The echo proves the engine received exactly this submission. A slash command
  // is the one case where it legitimately differs: the engine answers with its
  // own <command-name> envelope, so verify the command identity instead of the
  // bytes rather than weakening the check for ordinary prompts.
  echoMatches(message, record) {
    if (digest(message.message.content) === record.fingerprint) return true;
    if (!record.commandName) return false;
    const echoed = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(textOf(message.message.content));
    if (!echoed) return false;
    const normalize = value => String(value).trim().replace(/^\//, '').toLowerCase();
    // 别名命令：引擎回显的是正式名（2026-11-30 真机：/cost 回显 /usage）。不认别名会判「回显正文不同」断开连接，
    // 后面排队的命令全卡在待核对。只认已知别名，别的命令名不同仍按不符处理。
    const ALIASES = { cost: 'usage' };
    const sent = normalize(record.commandName);
    return normalize(echoed[1]) === (ALIASES[sent] || sent) || normalize(echoed[1]) === sent;
  }

  update(patch) {
    // 这里清的是一次**还在期限内**的停止，所以判据必须是正面证据：所有活儿都
    // 拿到了终局回执。判成 unknown 不是证据 —— 用它清停止等于替 Claude 说「停好了」。
    // 超时之后那条另有出路（clearUnresolvedStop），不靠这里放宽。
    if (this.cancellation?.hadWork && !this.active && !this.activities.pending().length && !this.tasks.size) {
      clearTimeout(this.cancellation.timer); this.cancellation = null;
      patch = { ...patch, cancellation:null };
    }
    const backgroundTasks = [...this.tasks.values()];
    // 唤醒时刻已过、且有回合在跑（唤醒开的那一轮，不论引擎以哪种来源注入）：这个定时已经兑现，清掉。
    // 时刻未到的不清（用户在唤醒前插话开的一轮不动它）。
    const wake = patch.scheduledWakeup !== undefined ? patch.scheduledWakeup : this.runtime.scheduledWakeup;
    if (wake && Number(wake.at) <= Date.now() && (this.active?.started || this.activities?.live().length)) {
      patch = { ...patch, scheduledWakeup: null };
    }
    const backgroundActivities = this.activities?.pending().map(r => ({ id: r.userMessageId, origin: r.origin, state: r.status })) || [];
    if (['completed', 'failed', 'interrupted', 'idle'].includes(patch.state)) this.foregroundState = patch.state;
    if (!this.active && !this.unreconciled && this.runtime.connection === 'connected'
        && patch.connection !== 'disconnected') {
      const busy = backgroundTasks.some(task => DELEGATED.has(task.type)) || this.activities.live().length;
      const requests = patch.requests || this.runtime.requests;
      // 一次没得到确认的停止推翻的正是「它还在跑」这个判断本身，所以它压过
      // busy。继续报「工作中」会把核对按钮挡掉，用户就没有任何出口了 —— 这正是
      // 2026-09-23 那个会话被锁死两个多小时的那一步。
      const unresolvedStop = !!this.cancellation?.unresolved;
      // 没有活儿在跑、却还留着一条没有结局的后台活动：同样是待核对，不是工作中。
      const staleActivity = !busy && !requests.length
        && backgroundActivities.some(activity => activity.state === 'unknown');
      patch = unresolvedStop
        ? { ...patch, state: 'unknown',
          reason: patch.reason || this.runtime.reason || 'Claude 停止结果待核对；不会自动重发' }
        : staleActivity
          ? { ...patch, state: 'unknown', reason: patch.reason || 'Claude 后台活动没有结果，需要核对；不会自动重发' }
          : { ...patch, state: requests.length ? 'waiting' : busy ? 'running' : this.foregroundState,
            ...(busy && !requests.length ? { reason: 'Claude 后台活动仍在进行；用户回合已单独结算' } : {}) };
    }
    // 前台空闲（这一轮已答完、没有待批）而后台还有会把会话叫醒的工作：侧栏显示「等后台」，不改上面的 state。
    const connected = (patch.connection || this.runtime.connection) === 'connected';
    // 引擎自己开的回合（任务通知、Monitor 事件、定时唤醒）正在跑，也是「自己在干活」，不算等后台。
    const waking = connected && !this.active && !this.activities?.live().length
      && !(patch.requests || this.runtime.requests || []).length ? wakingTasks(backgroundTasks) : [];
    if (!waking.length) this.backgroundSince = 0;
    else if (!this.backgroundSince) this.backgroundSince = Date.now();
    const background = waking.length ? { since: this.backgroundSince,
      tasks: waking.slice(0, 8).map(task => ({ id: task.id, type: task.type || '', description: task.description || '', startedAt: task.startedAt || 0 })) } : null;
    this.runtime = { ...this.runtime, ...patch, recoveryReady: this.recoveryReady,
      backgroundTasks, backgroundActivities, background,
      revision: this.runtime.revision + 1, observedAt: Date.now(),
      queued: this.queue.map(record => ({ submissionId: record.submissionId, userMessageId: record.userMessageId })),
      steering: (this.steering || []).map(record => ({ submissionId: record.submissionId, userMessageId: record.userMessageId, steerOf: record.steerOf })) };
    this.emit('state', this.runtime);
  }

  receipt(record) {
    return { ok: !['rejected', 'unknown', 'content-mismatch'].includes(record.status),
      sendStatus: record.status, source: BACKEND, submissionId: record.submissionId,
      clientSubmissionId: record.submissionId, providerSessionId: this.sessionId,
      userMessageId: record.userMessageId, providerTurnId: null, promptFingerprint: record.fingerprint,
      ...(record.submittedAt ? {submittedAt:record.submittedAt} : {}) };
  }

  lifecycle(type, record, extra = {}, beforeEmit = null) {
    const event = { type, hubSessionId: this.options.id, kind: this.options.kind || 'claude',
      signalSource: BACKEND, providerSessionId: this.sessionId, ccSessionId: this.sessionId,
      // Hub's turn key is explicitly the input UUID, not an invented provider turn ID.
      turnId: record?.userMessageId || null, providerTurnId: null,
      userMessageId: record?.userMessageId || null, clientSubmissionId: record?.submissionId || null,
      promptFingerprint: record?.fingerprint || null, ...extra };
    // Activity results are already durable in the activity journal, with no submission identity.
    if (this.options.persistLifecycle && !event.nativeActivity) {
      const saved = this.options.persistLifecycle(event);
      if (saved && typeof saved.then === 'function') throw new Error('persistLifecycle must durably save synchronously before emitting');
    }
    if (beforeEmit) beforeEmit();
    this.emit('lifecycle', event);
  }

  finishActivity(message, origin) {
    const activity = this.activities.finish(message);
    if (message.uuid) this.completedResultIds.add(message.uuid);
    this.update({ requests: this.runtime.requests.filter(r => r.activityId !== activity.userMessageId) });
    this.emit('item', { message, userMessageId: activity.userMessageId });
    this.emit('diagnostic', { type: 'background-result', resultId: message.uuid, origin });
    if (message.is_error === true || message.subtype !== 'success') {
      this.lifecycle('native-activity-failed', activity, {
        nativeActivity: true, activityId: activity.userMessageId, status: 'failed', result: message,
      });
    }
    this.pump().catch(error => this.disconnect(error));
  }

  start() {
    if (!this.ready) this.ready = this._start();
    return this.ready;
  }

  async _start() {
    if (this.runtime.connection === 'unstarted') {
      this.update({ connection: 'connecting', state: 'unknown', reason: '正在连接 Claude' });
    }
    const previous = this.options.restoredRuntime;
    const oldHubAlive = previous && previous.ownerPid !== process.pid && require('./owned-process').matches(previous.ownerPid, previous.observedAt);
    const oldChildAlive = previous && previous.ownerPid !== process.pid && require('./owned-process').matches(previous.childPid, previous.observedAt);
    if (oldChildAlive || (!this.options.ownership && oldHubAlive)) {
      throw protocolError('旧 Claude 写入进程仍存活，请先在原 Hub 结束该会话再恢复', 'CLAUDE_WRITER_ACTIVE');
    }
    const launchArgs = [...(this.options.launchArgs || [])];
    if (this.options.ownership === true) {
      let proof;
      try { proof = await ownership.assertNoOtherHubOwner(this.options, this.sessionId); }
      catch (error) { if (error.nativeDraft) this.emit('migration-draft', error.nativeDraft); throw error; }
      if (oldHubAlive && !proof?.checkedPids.includes(previous.ownerPid)) {
        throw protocolError('无法核对旧 Hub 是否已释放此 Claude 会话', 'CLAUDE_WRITER_ACTIVE');
      }
      if (this.closed) throw protocolError('Claude startup was cancelled before ownership', 'CLAUDE_CLOSED');
      this.lease = await ownership.claimThreadAsync(this.options, this.sessionId, null);
      if (this.lease?.evicted) {
        const old = this.lease.evicted.serverPid;
        console.log(`[claude-native] own stale writer record taken over (${this.sessionId}${old ? `, old pid ${old} terminated` : ''})`);
      }
    }
    // 终端接管回到卡片时按同一个 id 恢复；那段对话若一轮都没聊过（磁盘上还没有记录），
    // --resume 会报 No conversation found，改用 --session-id 原样沿用这个 id。
    if (this.options.resumeSessionId && !this.options.fork && this.options.sameIdFallback === true
        && !findNativeClaudeHistory(this.options.resumeSessionId, this.options)) {
      launchArgs.push('--session-id', this.options.resumeSessionId);
    } else if (this.options.resumeSessionId) {
      launchArgs.push('--resume', this.options.resumeSessionId);
      if (this.options.fork) launchArgs.push('--fork-session', '--session-id', this.sessionId);
      // /rewind 卡片版：只恢复到分支点（含）为止，之后的对话不进新分支
      if (this.options.fork && this.options.resumeSessionAt) launchArgs.push('--resume-session-at', this.options.resumeSessionAt);
    } else launchArgs.push('--session-id', this.sessionId);
    // 保留 resume / fork 的容错预算；历史体积不能证明初始化的实际耗时或阶段。
    const handshake = resolveHandshakeBudget({
      resumeSessionId: this.options.resumeSessionId,
      homeDir: this.options.homeDir,
    });
    if (handshake.reason) {
      this.update({ connection: 'connecting', state: 'unknown', reason: handshake.reason });
      // 放宽过的预算要留痕：出问题时第一个要回答的问题就是「当时到底等了多久」。
      this.backstage.note('连接 Claude', `${handshake.reason}；握手超时上限 ${Math.round(handshake.timeoutMs / 1000)} 秒（非预计耗时）`);
      console.log(`[claude-native] handshake budget ${Math.round(handshake.timeoutMs / 1000)}s for ${handshake.bytes} bytes of history (${this.sessionId})`);
    }
    const clientOptions = {
      ...this.options,
      launchArgs,
      initializeTimeoutMs: Number(this.options.initializeTimeoutMs) > 0
        ? Number(this.options.initializeTimeoutMs)
        : handshake.timeoutMs,
    };
    try {
      this.client = this.options.clientFactory
        ? this.options.clientFactory(clientOptions)
        : new ClaudeStreamClient(clientOptions);
    } catch (error) {
      if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      throw error;
    }
    const client = this.client;
    const current = () => this.client === client && !this.reconnecting;
    client.on('disconnect', error => { if (current()) this.disconnect(error); });
    client.on('diagnostic', event => {
      if (!current()) return;
      if (event.type === 'stderr') this.backstage.note('Claude stderr', event.message, 'warning');
      this.emit('diagnostic', event);
    });
    // Unexpected child exits keep the logical session recoverable. Explicit
    // closure publishes its own single exit after the child and lease drain.
    client.on('exit', event => {
      if (this.client !== client) return;
      if (!this.closed) {
        if (current()) this.emit('exit', event);
        return;
      }
      this._closedClientExit = event?.code ?? 0;
      if (!this.closePromise) this._finalizeLateClosedExit();
    });
    client.on('message', message => {
      if (!current()) return;
      try { this.message(message); }
      catch (error) { this.disconnect(protocolError('Claude message handler: ' + error.message)); }
    });
    client.on('request', request => { if (current()) this.request(request); });
    client.on('request-cancelled', id => {
      if (!current()) return;
      const requests = this.runtime.requests.filter(r => r.id !== id);
      this.update({ requests, state: this.unreconciled ? 'unknown' : requests.length ? 'waiting'
        : this.active?.accepted ? 'running' : this.runtime.state });
    });
    const handshakeStarted = performance.now();
    try {
      const starting = this.client.start();
      // Bind the exact spawned child before awaiting the protocol handshake.
      starting.catch(() => undefined);
      if (this.lease && this.pid) ownership.bindServerPid(this.lease, this.pid);
      await starting;
      if (this.options.resumeSessionId) {
        const elapsedMs = Math.round(performance.now() - handshakeStarted);
        this.backstage.note('Claude 连接完成', `initialize 已确认，耗时 ${elapsedMs} ms；历史 ${handshake.bytes} bytes`);
        console.log(`[claude-native] initialize completed in ${elapsedMs}ms (${this.sessionId})`);
      }
    } catch (error) {
      await this.client.close();
      if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      throw error;
    }
    if (this.closed) throw protocolError('Claude session closed during startup', 'CLAUDE_CLOSED');
    for (const activity of this.activities.pending()) this.activities.save(activity);
    this.activities.saveUnsavedSettlements();
    // The engine reports whether Fast is actually serving this session and why
    // not. That is the only honest source for the speed chip: the launch
    // overlay is a request, and a subscription or model can refuse it.
    const initialization = this.client.initialization || {};
    this.update({ connection: 'connected', childPid: this.pid,
      fastMode: initialization.fast_mode_state === 'on',
      fastModeBlocked: initialization.fast_mode_disabled_reason || null,
      permissionMode: initialization.current_permission_mode || this.runtime.permissionMode || null,
      state: this.unreconciled ? 'unknown' : this.runtime.requests.length ? 'waiting' : 'idle',
      reason: this.unreconciled ? '上次 Claude 提交状态需要核对；不会自动重发' : null });
    this.print('\nClaude 已连接。请使用 Hub 输入框发送消息；本页显示引擎原始输出。\n');
    // 连上之后立刻把上一轮的悬空提交核对掉。Codex 有 thread/read 可以直接问
    // App Server「上一轮到底结束了没」，stream-json 没有对应的协议调用，所以
    // 这里读原生 transcript —— 这是 Hub 手上唯一的证据来源。
    // 不这么做的后果实测过：2026-09-20 17:04 那一轮被打断后，会话每次打开都
    // 连上（2388 ms），却永远停在 unknown，只有用户亲手发一条消息才会解开。
    // 群聊和无人值守席位不在这条路上：那里「停下来等人看一眼」是有意的关卡。
    // 普通会话用的是和「核对上次任务」按钮完全相同的语义（2026-09-24 用户决定：
    // 不要再弹这个提示）。此刻 start() 已确认旧 writer 退出、新进程刚起，旧提交
    // 不可能还在跑；按钮能做的也只是登记「不重发、不追认成功」，让人去点毫无增益。
    // 无人值守会话（autonomous，非群聊）没人会来点核对：会话记录尾部没有悬空的工具（上一步不是做到一半）时，
    // 同样自动核对放行（只登记「不重发、不追认成功」）；有悬空工具才停下等人确认。
    let autonomousClear = false;
    if (this.unreconciled && !this.options.meetingId && this.options.autonomous === true) {
      try {
        const tail = require('./claude-native-tail').readClaudeTranscriptTail(this.historyPath());
        autonomousClear = !tail.danglingTool;
        if (tail.danglingTool) this.update({ reason: `上一步结果不明：${tail.danglingTool.name} 可能执行了一半；不会自动重发` });
      } catch (error) { this.emit('action-error', '无人值守会话核对上一步失败：' + error.message); }
    }
    if (this.unreconciled && !this.options.meetingId && (this.options.autonomous !== true || autonomousClear)) {
      try { await this.reconcileFromHistory({ source: autonomousClear ? 'hub-autonomous' : 'hub' }); }
      // 失败就让它看得见：状态留在「待核对」，界面上的核对按钮仍然可用。
      catch (error) { this.emit('action-error', '上次任务自动核对未完成：' + error.message); }
    }
    this.refreshContext().catch(error => this.emit('action-error', '上下文用量读取失败：' + error.message));
    return this.runtime;
  }

  async submit(text, options = {}) {
    // 停止刚发出、引擎还在收尾时发的话：等这次停止落定（最多到停止期限）再发，不让人看到「正在停止，请稍后」报错（2026-12-02 停后立刻再发）。
    if (this.cancellation && !this.cancellation.unresolved) await this.waitCancellationSettled();
    if (this.cancellation) throw protocolError('正在停止，请等待原生会话确认后发送', 'CLAUDE_CANCELLING');
    const content = contentBlocks(text, options.attachments);
    await this.start();
    if (this.runtime.configurationChange?.status === 'unknown') {
      throw protocolError('Claude 设置结果待核对，请等待原生回执或重连后再发送', 'CLAUDE_CONFIGURATION_UNKNOWN');
    }
    if (this.configurationChange) await this.configurationChange;
    if (this.reconnectPending || this.reconnecting) throw protocolError('Claude 正在重连', 'CLAUDE_RECONNECTING');
    if (this.closed || this.client.failure) throw this.client.failure || protocolError('Claude session closed', 'CLAUDE_CLOSED');
    if (this.unreconciled) throw protocolError('Claude submission requires reconciliation', 'CLAUDE_SUBMISSION_UNKNOWN');
    const submissionId = options.clientSubmissionId || options.submissionId || randomUUID();
    const fingerprint = digest(content);
    const existing = this.records.get(submissionId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw protocolError('Submission ID reused with different content', 'CLAUDE_CONTENT_MISMATCH');
      return this.receipt(existing);
    }
    const record = { submissionId, userMessageId: randomUUID(), fingerprint, content, text,
      status: 'queued', createdAt: Date.now(), accepted: false, started: false, finalText: '',
      metadata: options.metadata || null, delegated: false,
      // 自动续跑的写入前复核：排队、start()、保存提交记录等等待之后，写进引擎前最后再问一次（返工单 3 第 1 条）。
      shouldWrite: typeof options.shouldWrite === 'function' ? options.shouldWrite : null,
      // 自动续跑错峰（P2 返工 1 第 8 条）：排队、保存提交记录之后等一次，等完紧接着复核和写入，中间没有别的等待。
      beforeWrite: typeof options.beforeWrite === 'function' ? options.beforeWrite : null,
      // The engine rewrites a command echo into its own envelope, so the echo
      // check below verifies the command name instead of the exact bytes.
      commandName: options.localCommand === true ? String(text).trim().split(/\s/)[0] : null,
      // 本人在界面亲手发的：停止时若还排着没发，原文放回输入框（2026-12-03 f45b04a8 定）。
      userInput: options.channelSource === 'user' };
    record.ack = new Promise((resolve, reject) => { record.resolve = resolve; record.reject = reject; });
    // Queued callers get a visible queued receipt; eventual errors are also emitted.
    record.ack.catch(() => undefined);
    this.records.set(submissionId, record);
    this.queue.push(record);
    this.update({});
    try {
      if (this.options.persistSubmission) await this.options.persistSubmission({ ...this.receipt(record),
        text, content, metadata: record.metadata, createdAt: record.createdAt });
      record.durable = true;
    } catch (error) {
      this.queue = this.queue.filter(item => item !== record);
      record.status = 'rejected'; record.reject(error);
      this.update(this.active ? {} : { state: 'failed', reason: '无法保存 Claude 提交记录：' + error.message,
        submission: this.receipt(record) });
      this.emit('action-error', error.message);
      throw error;
    }
    if (this.closed) throw protocolError('Claude session closed while saving submission', 'CLAUDE_CLOSED');
    if (record.cancelled) {
      this.cancelBeforeSend(record);
      return record.ack;
    }
    if (this.canSteer(record, options)) return this.steer(record);
    // 宿主这一轮刚写进引擎、还没回显（约 1–3 秒）：先记下「等确认后插话」，宿主一确认就插，不退回排到下一轮。
    if (this.canSteer(record, options, { beforeAccept: true })) {
      record.steerWhenAccepted = true; record.steerOf = this.active.userMessageId;
      this.update({});
      return { ...this.receipt(record), sendStatus: 'steer-pending', steer: true };
    }
    const busy = !!this.active || this.activities.live().length > 0 || this.queue[0] !== record;
    this.pump().catch(error => this.disconnect(error));
    return busy ? this.receipt(record) : record.ack;
  }

  // 回合中途插话（2.1.322 实测）：回合在跑时再写一条 user 帧，CLI 会在当前工具结束后把它并进这一轮，
  // 回显带 isReplay、整轮只出一个 result，回答会照顾到插话内容 —— 与终端里边跑边打字一致。
  // 只对用户在界面亲手发的普通消息这样做；自动续跑、组队派话、斜杠命令仍排到下一轮。
  canSteer(record, options = {}, { beforeAccept = false } = {}) {
    const host = this.active;
    const hostReady = beforeAccept ? !!host && !host.accepted && host.writeStarted === true : !!host && host.accepted;
    return options.channelSource === 'user' && options.steer !== false && !record.commandName
      && !record.shouldWrite && !record.beforeWrite && hostReady && !TERMINAL.has(host.status)
      && this.queue[0] === record && !this.cancellation && !this.unreconciled && !this.reconnectPending
      && !this.reconnecting && !this.closed && !this.client?.failure && this.runtime.connection === 'connected';
  }

  steer(record) {
    const host = this.active;
    this.queue = this.queue.filter(item => item !== record);
    record.status = 'submitting'; record.submittedAt = Date.now(); record.writeStarted = true;
    record.steerOf = host.userMessageId;
    this.steering.push(record);
    this.update({});
    this.client.write({ type: 'user', uuid: record.userMessageId, session_id: this.sessionId,
      parent_tool_use_id: null, message: { role: 'user', content: record.content }, origin: { kind: 'human' } })
      .catch(error => this.disconnect(error));
    this.backstage.note('插话', 'Claude 在当前步骤结束后读到这条消息，并入本轮回答');
    return { ...this.receipt(record), sendStatus: 'steered', steer: true };
  }

  // 停止时撤回还没被引擎读到的插话（cancel_async_message，2.1.322 协议），与 interrupt 并行、总时限 3 秒。三种结果（负责人 #1904/#2052）：
  //   引擎明确答「已撤回」→ 没发出：卡片标「插话未发出」、从待发箱拿掉，退回输入框可重发；
  //   引擎答撤不回（已读到）→ 它属于被停的这一轮，随本轮中断结束（settleStoppedSteer）；
  //   3 秒没答复 → 结果不明，标「插话待核对」：不从待发箱删、不提示重发、不提成新一轮；之后回显到了照样对上（见 message() 的 lateSteer）。
  // 三种都不由 Hub 提成新一轮。
  async withdrawSteering(client, budgetMs = STOP_BUDGET_MS, { returnToInput = false } = {}) {
    const pending = [...this.steering];
    if (!pending.length) return;
    const returned = new Map();
    this.withdrawingSteer = true;
    const timeout = new Promise(resolve => { const t = setTimeout(() => resolve('timeout'), budgetMs); t.unref?.(); });
    try {
      await Promise.all(pending.map(async record => {
        let result;
        try { result = await Promise.race([client.control({ subtype: 'cancel_async_message', message_uuid: record.userMessageId }), timeout]); }
        catch (error) { this.emit('diagnostic', { type: 'steer-withdraw-failed', message: error.message }); result = 'timeout'; }
        if (!this.steering.includes(record)) return;
        if (result === 'timeout') { this.markSteerUnverified(record); return; }
        if (result?.cancelled !== true) { record.readByEngine = true; return; } // 引擎已读到：属于本轮
        this.steering = this.steering.filter(item => item !== record);
        clearTimeout(record.timer);
        this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false, steerOf: record.steerOf, withdrawn: true }, () => {
          record.status = 'interrupted';
          this.update({});
        });
        record.reject(Object.assign(protocolError('已停止：这条插话没有发出' + (returnToInput ? '，原文放回输入框' : '，可在卡片上重发'), 'CLAUDE_STEER_WITHDRAWN'), { notSent: true }));
        this.backstage.note('插话', '已停止本轮，这条插话已撤回、没有发出' + (returnToInput ? '，原文放回输入框' : '，可重发'));
        if (returnToInput) returned.set(record, this.inputTextOf(record));
      }));
      // 用户点停止：引擎确认撤回的插话（本轮跑着时发的话，Claude 默认把它们当插话排着）同样按发出顺序放回输入框（2026-12-03 f45b04a8）。
      const texts = pending.filter(record => returned.has(record)).map(record => returned.get(record)).filter(Boolean);
      if (texts.length) this.update({ returnedToInput: { at: Date.now(), texts } });
    } finally {
      this.withdrawingSteer = false;
      this.pump().catch(error => this.disconnect(error));
    }
  }

  // 插话的回显：本轮还在跑 → 这条并入本轮（卡片上作为本轮的补充消息显示，不单开一轮）；
  // 本轮已先结束 → pump() 已把它提升成下一轮的正式提交，走普通回显确认。
  steerEcho(record, message) {
    if (!this.echoMatches(message, record)) {
      this.disconnect(protocolError('Claude 回显正文与本次提交不同', 'CLAUDE_CONTENT_MISMATCH'));
      record.status = 'content-mismatch';
      this.update({ submission: this.receipt(record) });
      return;
    }
    const host = this.active;
    this.steering = this.steering.filter(item => item !== record);
    const at = Date.now();
    record.accepted = true; record.status = 'completed'; record.acceptedAt = at; record.completedAt = at; record.receiptSource = 'echo';
    this.lifecycle('submission-accepted', record, { status: 'completed', accepted: true, acceptedAt: at, completedAt: at,
      steerOf: record.steerOf }, () => this.update({}));
    record.resolve(this.receipt(record));
    this.emit('item', { message, userMessageId: host?.userMessageId || record.userMessageId });
  }

  // 撤回没答复：结果不明，记「待核对」。不发 withdrawn（待发箱条目留着，按会话记录对账），不带 notSent（界面不提示重发），
  // 不留在插话列表（pump 不会提升它）；回显晚到时 message() 按 lateSteer 对上。
  markSteerUnverified(record) {
    this.steering = this.steering.filter(item => item !== record);
    clearTimeout(record.timer);
    (this.lateSteer ||= new Map()).set(record.userMessageId, record);
    // 走 lifecycle 落盘（#2067 P2）：重启后这条仍是「待核对」，不会被当成已发或未发。
    this.lifecycle('submission-unverified', record, { status: 'unknown', accepted: false, steerOf: record.steerOf, unverified: true }, () => {
      record.status = 'unknown';
      this.update({});
    });
    record.reject(protocolError('已停止：这条插话是否送达待核对，不会自动重发', 'CLAUDE_SUBMISSION_UNKNOWN'));
    this.backstage.note('插话', '已停止本轮；这条插话引擎没答复撤回结果，记为待核对，不自动重发');
  }

  // 停止那一刻排着的插话，本轮结束后的收尾：引擎已读到的随本轮中断结束（算已送达，不再单开一轮）；
  // 其余（理论上撤回已全部有结论）按待核对处理。都不提成新一轮。
  settleStoppedSteer(record) {
    this.steering = this.steering.filter(item => item !== record);
    clearTimeout(record.timer);
    if (record.readByEngine) {
      const at = Date.now();
      record.accepted = true; record.status = 'interrupted'; record.acceptedAt = at; record.completedAt = at; record.receiptSource = 'withdraw-refused';
      this.lifecycle('submission-accepted', record, { status: 'interrupted', accepted: true, acceptedAt: at, completedAt: at, steerOf: record.steerOf },
        () => this.update({}));
      record.resolve(this.receipt(record));
      this.backstage.note('插话', '已停止本轮；这条插话引擎已读到，随本轮一起结束，不再单独跑');
      return;
    }
    this.markSteerUnverified(record);
  }

  async pump() {
    if (!this.active && this.steering.some(record => record.stopped)) {
      if (this.withdrawingSteer) return; // 撤回答复还没回来：先不动，答复或 3 秒到点后再收尾
      for (const record of this.steering.filter(item => item.stopped)) this.settleStoppedSteer(record);
    }
    // 只有「本轮自然先结束、没点停止」时才把排着的插话按下一轮接上（引擎本来就会这么跑）；停止中 / 停止后一律不提升。
    if (!this.active && this.steering.length && !this.cancellation && !this.closed && !this.unreconciled && !this.client?.failure) {
      // 本轮在插话被读到之前就结束了：CLI 会把它当成下一轮来跑。按正式提交等它的回显，不再写一遍。
      const record = this.steering.shift();
      record.steerOf = null;
      // 后面还排着的插话改挂到新的这一轮：CLI 若把几条排着的输入并成一轮，它们的回显会在这一轮里到达。
      for (const rest of this.steering) rest.steerOf = record.userMessageId;
      this.active = record;
      this.update({ state: 'starting', reason: '正在提交给 Claude', turnId: record.userMessageId, apiRetry: null,
        userMessageId: record.userMessageId, submission: this.receipt(record), requests: [], startedAt: 0, completedAt: 0 });
      record.timer = setTimeout(() => {
        this.receiptDeadline(record).catch(error => this.disconnect(error));
      }, this.options.submissionTimeoutMs || NATIVE_CONFIRMATION_MS);
      return;
    }
    if (this.active || this.steering.length || this.activities.live().length || this.closed || this.unreconciled || this.reconnectPending || this.client.failure || !this.queue[0]?.durable) return;
    const record = this.queue.shift();
    // 等着插话的那一轮已经结束（宿主没确认就失败等）：这条按普通的下一轮发。
    if (record.steerWhenAccepted) { record.steerWhenAccepted = false; record.steerOf = null; }
    this.active = record;
    record.status = 'submitting';
    record.submittedAt = Date.now();
    record.speedTier = typeof this.runtime?.fastMode === 'boolean'
      ? (this.runtime.fastMode ? 'fast' : 'standard') : null;
    // Writing a submission is ordinary work in flight, not an uncertain result.
    // Publishing it as "unknown" made every send flash "本条提交待核对" and a
    // reconnect button. A crash here still leaves a non-idle snapshot, so a
    // restore continues to demand reconciliation; disconnect() still marks the
    // record unknown when the outcome really is unknown.
    this.update({ state: 'starting', reason: '正在提交给 Claude', turnId: record.userMessageId, apiRetry: null,
      userMessageId: record.userMessageId, submission: this.receipt(record), requests: [], startedAt: 0, completedAt: 0 });
    // Integration must persist this identity before handing bytes to the engine.
    try {
      if (this.options.persistSubmission) await this.options.persistSubmission({ ...this.receipt(record),
        text: record.text, content: record.content, metadata: record.metadata, createdAt: record.createdAt });
    } catch (error) {
      record.status = 'rejected'; record.reject(error); this.active = null;
      this.update({ state: 'failed', reason: '无法保存 Claude 提交记录：' + error.message, submission: this.receipt(record) });
      this.emit('action-error', error.message);
      // Do not advance following work across a failed persistence boundary.
      this.unreconciled = true;
      return;
    }
    if (this.closed) { record.reject(protocolError('Session closed before submission', 'CLAUDE_CLOSED')); return; }
    if (record.cancelled) {
      this.cancelBeforeSend(record);
      this.pump().catch(error => this.disconnect(error));
      return;
    }
    if (record.beforeWrite) {
      try { await record.beforeWrite(); } catch {}
      if (this.closed) { record.reject(protocolError('Session closed before submission', 'CLAUDE_CLOSED')); return; }
      if (record.cancelled) { this.cancelBeforeSend(record); this.pump().catch(error => this.disconnect(error)); return; }
    }
    let declined = false;
    try { declined = !!record.shouldWrite && !record.shouldWrite(); } catch { declined = true; }
    if (declined) {
      this.cancelBeforeSend(record, Object.assign(protocolError('发送条件已变化，本条未发送', 'CLAUDE_WRITE_DECLINED'), { notSent: true }), '发送条件已变化，消息未发送');
      this.pump().catch(error => this.disconnect(error));
      return;
    }
    record.timer = setTimeout(() => {
      this.receiptDeadline(record).catch(error => this.disconnect(error));
    }, this.options.submissionTimeoutMs || NATIVE_CONFIRMATION_MS);
    try {
      record.writeStarted = true;
      await this.client.write({ type: 'user', uuid: record.userMessageId, session_id: this.sessionId,
        parent_tool_use_id: null, message: { role: 'user', content: record.content }, origin: { kind: 'human' } });
    } catch (error) { this.disconnect(error); }
  }

  // The deadline asks the engine's own transcript before calling the input
  // unknown: an API outage delays the echo, not the receipt.
  async receiptDeadline(record) {
    if (record.accepted || this.active !== record) return;
    if (await this.confirmFromHistory(record)) return;
    if (record.accepted || this.active !== record || this.closed) return;
    this.disconnect(protocolError('Claude 未确认本条输入，提交状态待核对', 'CLAUDE_SUBMISSION_TIMEOUT'));
  }

  // Receipt from the transcript row the engine wrote under this exact UUID and
  // content (see claude-receipt-probe). Only the same live writer and epoch may
  // use it; it never replays and never settles the turn's outcome.
  confirmFromHistory(record) {
    if (record.accepted) return Promise.resolve(true);
    if (this.active !== record || !record.writeStarted || this.closed) return Promise.resolve(false);
    if (record.historyProbe) return record.historyProbe;
    const client = this.client, epoch = this.runtime.epoch;
    record.historyProbe = (async () => {
      let verdict;
      try {
        verdict = await probeSubmissionReceipt(this.historyPath(), { sessionId: this.sessionId,
          userMessageId: record.userMessageId, matches: row => this.echoMatches(row, record) });
      } catch (error) {
        this.emit('diagnostic', { type: 'receipt-probe-failed', message: error.message });
        return false;
      }
      if (record.accepted) return true;
      if (verdict !== 'received' || this.closed || this.active !== record || this.client !== client
          || this.runtime.epoch !== epoch || client?.failure || this.reconnecting || this.reconnectPending) return false;
      this.acceptSubmission(record, 'history');
      return true;
    })().finally(() => { record.historyProbe = null; record.historyProbedAt = Date.now(); });
    return record.historyProbe;
  }

  acceptSubmission(record, source) {
    clearTimeout(record.timer);
    const recovery=this.lateAckRecovery;
    const confirmedLateAck=recovery?.record === record && recovery.client === this.client
      && recovery.epoch === this.runtime.epoch && this.runtime.connection === 'connected'
      && !this.client.failure && !this.reconnecting && !this.reconnectPending;
    record.accepted = true; record.status = 'accepted'; record.acceptedAt = Date.now(); record.receiptSource = source;
    this.lifecycle('submission-accepted', record, { status: 'accepted', accepted: true, acceptedAt: record.acceptedAt }, () => {
      // Exact receipt from the same live writer proves delivery even after the
      // local acknowledgement deadline. It cannot clear other failures.
      if (confirmedLateAck) {this.unreconciled=false;this.lateAckRecovery=null;}
      this.update({ state: this.unreconciled ? 'unknown' : 'starting', submission: this.receipt(record),
        reason: this.unreconciled ? 'Claude 已确认收到输入，但连接或历史状态仍需核对' : 'Claude 已收到输入，等待执行' });
    });
    if (source === 'history') this.backstage.note('提交确认', 'Claude 原生历史已记录这条输入；等待模型开始输出');
    record.resolve(this.receipt(record));
    if (record === this.active) this.flushPendingSteers();
  }

  // 宿主确认收到后，把排在最前面、等着插话的消息按顺序插进这一轮（条件不满足时留在队里，按下一轮正常发）。
  flushPendingSteers() {
    while (this.queue[0]?.steerWhenAccepted && this.queue[0].durable) {
      const record = this.queue[0];
      record.steerWhenAccepted = false;
      if (!this.canSteer(record, { channelSource: 'user' })) { record.steerOf = null; break; }
      this.steer(record);
    }
  }

  cancelBeforeSend(record, error = protocolError('Claude submission cancelled before transmission', 'CLAUDE_SUBMISSION_CANCELLED'), reason = '消息在发送前已取消') {
    this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false }, () => {
      this.queue = this.queue.filter(item => item !== record);
      if (this.active === record) this.active = null;
      record.status = 'interrupted';
      this.update({ state: 'interrupted', reason, completedAt: Date.now(), submission: this.receipt(record) });
    });
    record.reject(error);
  }

  disconnect(error) {
    if (this.closed) return;
    if (this.cancellation) { clearTimeout(this.cancellation.timer); this.cancellation = null; }
    this.lateSteer?.clear(); // 旧连接上的待核对插话不再等这条流的回显，交给重连后的核对（#2070 P2）
    // 压缩中断线：不会再有 compact_result，清掉，免得状态行一直「压缩中」、命令等待一直按 10 分钟算（独立审查 P2）
    if (this.runtime.compacting) this.update({ compacting: null });
    // 等宿主确认后再插话的那条：连接断了就不会再插，卡片不再挂在宿主下显示「将在下一步插入」。
    for (const queued of this.queue) if (queued.steerWhenAccepted) { queued.steerWhenAccepted = false; queued.steerOf = null; }
    this.print('\n[连接中断] ' + (error && error.message || '') + '\n');
    this.unreconciled = true;
    const record = this.active;
    for (const steered of this.steering.splice(0)) {
      if (!TERMINAL.has(steered.status)) steered.status = 'unknown';
      steered.reject(error);
    }
    this.lateAckRecovery = error.code === 'CLAUDE_SUBMISSION_TIMEOUT' && record
      ? {record,client:this.client,epoch:this.runtime.epoch} : null;
    if (record) {
      clearTimeout(record.timer);
      if (!TERMINAL.has(record.status)) record.status = 'unknown';
      record.reject(error);
    }
    this.update({ connection: this.client?.failure ? 'disconnected' : this.runtime.connection,
      state: 'unknown', requests: [], reason: error.message,
      ...(this.runtime.cancellation ? {cancellation:{...this.runtime.cancellation,status:'unknown'}} : {}),
      submission: record ? this.receipt(record) : this.runtime.submission });
    // A missing receipt is a state, already shown by the composer, and a late
    // echo or transcript row may still clear it. As an action error it lingered
    // in red after that recovery -- only a reconnect cleared it.
    if (error.code === 'CLAUDE_SUBMISSION_TIMEOUT') this.backstage.note('提交确认', error.message, 'warning');
    else this.emit('action-error', error.message);
  }

  message(message) {
    if (this.closed) return;
    // /clear 会让引擎换一个新会话 id 继续跑（实测 2.1.322：先发 conversation_reset，之后的帧都带新 id；
    // reset 帧里的 new_conversation_id 与之后帧的 session_id 不一定相同，以之后帧为准）。
    // 不跟着换 id，后续输出全被当成外来会话丢掉，卡片变哑；兜底接管也会 resume 回旧对话。
    if (message.type === 'conversation_reset') {
      this.resetPending = { from: this.sessionId, hint: message.new_conversation_id || null,
        trigger: message.trigger || 'clear', at: Date.now() };
      this.emit('diagnostic', { type: 'conversation-reset', from: this.sessionId, hint: this.resetPending.hint });
      return;
    }
    if (message.session_id && message.session_id !== this.sessionId) {
      if (this.resetPending && UUID.test(message.session_id)) this.rebindSessionId(message.session_id, this.resetPending.trigger);
      else { this.emit('diagnostic', { type: 'foreign-session', sessionId: message.session_id }); return; }
    }
    this.lastFrameAt = Date.now();
    if (message.type === 'result' && message.uuid && this.completedResultIds.has(message.uuid)) return;
    const identity = message.uuid && message.type + ':' + message.uuid;
    if (identity && this.seen.has(identity)) return;
    if (identity) {
      this.seen.add(identity);
      if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value);
    }
    // Account-level quota, not part of any turn: hand it to the account panel.
    if (message.type === 'rate_limit_event') { this.emit('rate-limit', message.rate_limit_info || null); return; }
    const record = this.active;
    let outputOwner = this.activities.owner(message, record);
    const isToolResult = message.type === 'user' && Array.isArray(message.message?.content)
      && message.message.content.some(block => block.type === 'tool_result');
    if (isToolResult) {
      if (!message.parent_tool_use_id) this.confirmScheduledWakeup(message.message.content);
      if (outputOwner && !this.unreconciled) {
        this.activities.capture(outputOwner, message);
        this.persistLateOutput(outputOwner, message);
        this.emit('item', { message, userMessageId: outputOwner.userMessageId });
      }
      else this.emit('diagnostic', { type: 'unassociated-tool-result', messageId: message.uuid });
      return;
    }
    if (message.type === 'user' && !message.parent_tool_use_id && message.message?.role === 'user') {
      // 压缩摘要（2.1.322 实测：compact_boundary 之后紧跟一条引擎合成的 user 帧，正文以固定开头写出摘要）：
      // 记到刚才那次压缩上，卡片的「查看摘要」用；它不是用户输入，不进回合匹配。
      // 用户自己贴的同样开头的文字是正常输入，按 uuid 认出来，不当摘要吞掉（独立审查 P3）
      const ownInput = message.uuid && (message.uuid === record?.userMessageId || this.steering.some(item => item.userMessageId === message.uuid)
        || this.lateSteer?.has?.(message.uuid));
      const summary = ownInput ? null : compactSummaryText(message);
      if (summary !== null) {
        const last = this.lastCompactOwner?.compactions?.at(-1);
        if (last && !last.summary) { last.summary = summary.slice(0, COMPACT_SUMMARY_MAX); this.update({}); }
        this.lastCompactOwner = null;
        return;
      }
      // 引擎读进一条输入（人类消息、插话、后台任务通知续跑）＝终端里的 UserPromptSubmit。结构化会话不再跑那个
      // Python 钩子（每轮 0.8–3.7 秒，见 core/claude-hook-integration.js promptHookCommand），钩子唯一的用处
      // （自动续跑记「新回合已开始」）改由这里进程内通知。
      // 只认真正的输入：Hub 发出的消息 / 插话（uuid 对得上），或引擎自带来源的续跑通知；压缩摘要、中断提示这类合成帧不算新回合。
      const originKind = message.origin?.kind || null;
      const ours = [this.active, ...this.steering, ...this.queue].some(r => r && r.userMessageId === message.uuid);
      if (!message.isSynthetic && !message.isMeta && (ours || (originKind && originKind !== 'human'))) {
        this.emit('engine-prompt', { origin: originKind || 'human', at: Date.now() });
      }
      if (message.origin?.kind && message.origin.kind !== 'human') {
        // 后台任务通知只有在引擎空闲时才会被取出来单独跑一轮；主回合还在跑的
        // 时候 CLI 直接把它并进当前这一轮（原生 transcript 里记作
        // queue-operation remove / reason=absorbed_mid_turn），**不会**再回一条
        // 属于它自己的 result。为这种通知开一条后台活动就等于开一条永远等不到
        // 结局的记录 —— 2026-09-23 实测积了 77 条，把会话锁死在假的「工作中」，
        // 输出还因为归属歧义整轮不渲染。判据用引擎自己的判据：主回合在不在跑。
        //
        // 只对「续跑」类来源成立。channel 这种远端输入是另一场对话，它自己会有
        // result，并进主回合等于把别人的话算成这一轮的回答。
        const host = this.active;
        if (CONTINUATION_ORIGINS.has(message.origin.kind) && host && !TERMINAL.has(host.status) && !this.unreconciled) {
          // 不把通知正文塞进卡片：原生历史侧同样把 <task-notification> 过滤掉，
          // 这里只是让后续输出继续归主回合，不新增一行看不懂的用户消息。
          // 记下证据：这一轮里并进过续跑通知。之后若 result 带的是通知来源，它就是这一轮（含人类输入）的结局。
          host.absorbedContinuation = true;
          this.emit('item', { message, userMessageId: host.userMessageId });
          this.emit('diagnostic', { type: 'absorbed-continuation', origin: message.origin.kind,
            userMessageId: host.userMessageId });
          return;
        }
        // 引擎一次只跑一轮：新的注入回合开始，上一条还没结局的注入回合就不会
        // 再有结局。判它 unknown 并让状态变成「待核对」，卡片上立刻出现核对按钮，
        // 而不是无声无息地攒成一串永远清不掉的「工作中」。
        const abandoned = this.activities.abandonStale();
        const activity = this.activities.inject(message);
        if (abandoned.length) {
          this.activities.settleUnknown();
          this.backstage.note('后台活动', `${abandoned.length} 条后台活动没有收到结果，已记为结果未知；不会重发`);
        }
        this.update({});
        this.emit('item', { message, userMessageId: activity.userMessageId });
        return;
      }
      // 插话按 uuid 认：有在跑的一轮就并进这一轮（steerOf 跟着改成当前轮，避免挂在已结束的旧轮上对不上号）。
      const steered = this.steering.find(item => item.userMessageId === message.uuid);
      if (steered && record && !TERMINAL.has(record.status)) { steered.steerOf = record.userMessageId; this.steerEcho(steered, message); return; }
      if (steered && !record && this.echoMatches(message, steered)) {
        // 没有在跑的一轮（如停止后撤回还没答复时）引擎就读到了这条插话：它就是下一轮，按正式提交接上。
        this.steering = this.steering.filter(item => item !== steered);
        steered.steerOf = null; steered.status = 'submitting';
        for (const rest of this.steering) rest.steerOf = steered.userMessageId;
        this.active = steered;
        this.update({ state: 'starting', turnId: steered.userMessageId, userMessageId: steered.userMessageId, submission: this.receipt(steered),
          requests: [], startedAt: 0, completedAt: 0 });
        this.acceptSubmission(steered, 'echo');
        return;
      }
      const late = this.lateSteer?.get(message.uuid);
      if (late && this.echoMatches(message, late)) {
        // 停止时记为待核对的插话，回显晚到 = 引擎确实收到了：对上它，输出不丢。
        this.lateSteer.delete(message.uuid);
        late.cancelled = false;
        late.ack = new Promise((resolve, reject) => { late.resolve = resolve; late.reject = reject; }); late.ack.catch(() => undefined);
        if (record && !TERMINAL.has(record.status)) {
          // 这时另一轮在跑：按 uuid 精确对上这条插话本身（结清待核对与待发箱），仍挂在它原来那一轮上，不挂到正在跑的这一轮（#2067 P2）。
          const at = Date.now();
          late.accepted = true; late.status = 'completed'; late.acceptedAt = at; late.completedAt = at; late.receiptSource = 'echo';
          this.lifecycle('submission-accepted', late, { status: 'completed', accepted: true, acceptedAt: at, completedAt: at,
            steerOf: late.steerOf }, () => this.update({}));
          late.resolve(this.receipt(late));
          this.emit('item', { message, userMessageId: late.steerOf || late.userMessageId });
          this.backstage.note('插话', '停止时待核对的插话引擎已收到，已对上');
          return;
        }
        late.steerOf = null; late.status = 'submitting';
        this.active = late;
        this.update({ state: 'starting', turnId: late.userMessageId, userMessageId: late.userMessageId, submission: this.receipt(late),
          requests: [], startedAt: 0, completedAt: 0 });
        this.acceptSubmission(late, 'echo');
        this.backstage.note('插话', '停止时待核对的插话引擎已收到，按引擎开的这一轮接上');
        return;
      }
      if (!record || message.uuid !== record.userMessageId) {
        this.emit('diagnostic', { type: 'unmatched-user', userMessageId: message.uuid }); return;
      }
      if (!this.echoMatches(message, record)) {
        this.disconnect(protocolError('Claude 回显正文与本次提交不同', 'CLAUDE_CONTENT_MISMATCH'));
        record.status = 'content-mismatch';
        this.update({ submission: this.receipt(record) }); return;
      }
      // Already accepted from the transcript: the echo only confirms it again.
      if (record.accepted) { clearTimeout(record.timer); return; }
      this.acceptSubmission(record, 'echo');
      return;
    }
    if (message.type === 'system') {
      // Every engine frame while the input is unconfirmed is a cheap moment to
      // look for the transcript row -- the first ones (init, status=requesting)
      // arrive within half a second, long before a slow API lets the echo out.
      if (record && !record.accepted && record.writeStarted && !record.historyProbe
          && Date.now() - (record.historyProbedAt || 0) >= 2000) {
        this.confirmFromHistory(record).catch(error => this.emit('diagnostic', { type: 'receipt-probe-failed', message: error.message }));
      }
      if (message.subtype === 'api_retry' && record) {
        this.update({ apiRetry: { attempt: Number(message.attempt) || 0, maxRetries: Number(message.max_retries) || 0,
          status: Number(message.error_status) || null, error: message.error || null,
          delayMs: Number(message.retry_delay_ms) || 0, at: Date.now(), userMessageId: record.userMessageId } });
      }
      // 引擎自己改了权限模式（2.1.322 实测：批准 ExitPlanMode 后发 status 帧 permissionMode=default）：
      // 跟着改，否则卡片旁「计划模式」横幅一直挂着、下一轮还以为在计划模式。
      if (message.subtype === 'status' && typeof message.permissionMode === 'string' && message.permissionMode
          && message.permissionMode !== this.runtime.permissionMode) {
        this.update({ permissionMode: message.permissionMode });
      }
      if (message.subtype === 'init') {
        this.update({ actualModel: message.model, capabilities: {
          tools: message.tools || [], commands: message.slash_commands || [], mcpServers: message.mcp_servers || [],
          skills: message.skills || [], plugins: message.plugins || [],
          // W-C「启动加载」浮层：子 Agent 类型、模型、权限模式、输出风格（init 帧原样，拿不到就空）。
          agents: Array.isArray(message.agents) ? message.agents.map(String) : [],
          model: typeof message.model === 'string' ? message.model : '',
          permissionMode: typeof message.permissionMode === 'string' ? message.permissionMode : '',
          outputStyle: typeof message.output_style === 'string' ? message.output_style : '',
          cliVersion: message.claude_code_version || '',
          epoch: this.runtime.epoch, sessionId: this.sessionId, observedAt: Date.now() } });
        // init 帧是本地 CLI 版本唯一可靠的来源，模型下拉靠它判断哪些新模型被
        // 版本挡住；顺带在缓存过期时后台刷新官方模型目录，这样「开一个新会话」
        // 就足以发现当天发布的新模型。内部不抛、不等网络。
        noteSessionStart(message.claude_code_version);
      }
      // W-C：自动 / 手动压缩记在这一轮上（卡片插一行「已自动压缩：180k → 40k」，压缩后 token 取下一次模型调用的输入）。
      // （success / failed，失败带 compact_error），成功再跟 compact_boundary（压缩前后 token、用时）。
      // 状态行据 runtime.compacting 显示「正在压缩上下文 · 已用 N 秒」；结束后 runtime.lastCompaction 给完成摘要或失败原因。
      const staleCompacting = this.runtime.compacting
        && Date.now() - Number(this.runtime.compacting.startedAt || 0) > (this.options.compactTimeoutMs || 600000);
      if (message.subtype === 'status' && message.status === 'compacting' && (!this.runtime.compacting || staleCompacting)) {
        const owner = record || outputOwner;
        const manual = /^\/compact$/i.test(String(owner?.commandName || ''));
        this.update({ compacting: { startedAt: Date.now(), trigger: manual ? 'manual' : 'auto',
          userMessageId: owner?.userMessageId || null } });
      }
      if (message.subtype === 'status' && typeof message.compact_result === 'string') {
        const started = this.runtime.compacting;
        const failed = message.compact_result === 'failed';
        const owner = record || outputOwner;
        const error = failed ? String(message.compact_error || '').slice(0, 500) || '引擎没有给出原因' : null;
        if (failed && owner) owner.compactFailure = { error, at: Date.now() };
        this.update({ compacting: null, ...(failed ? { lastCompaction: { ok: false, error, trigger: started?.trigger || null,
          durationMs: started ? Date.now() - started.startedAt : null, at: Date.now(), userMessageId: owner?.userMessageId || null } } : {}) });
      }
      if (message.subtype === 'compact_boundary') {
        const owner = record || outputOwner;
        const meta = message.compact_metadata || {};
        const tokens = value => Number.isFinite(Number(value)) && value !== null ? Number(value) : null;
        const entry = { trigger: typeof meta.trigger === 'string' ? meta.trigger : null, preTokens: tokens(meta.pre_tokens),
          postTokens: tokens(meta.post_tokens), durationMs: tokens(meta.duration_ms), at: Date.now() };
        if (owner) {
          if (!Array.isArray(owner.compactions)) owner.compactions = [];
          owner.compactions.push(entry);
          this.lastCompactOwner = owner;
        }
        const max = Number(this.runtime.contextBreakdown?.maxTokens) || null;
        this.update({ compacting: null, lastCompaction: { ok: true, ...entry, maxTokens: max, userMessageId: owner?.userMessageId || null } });
        // 压缩后占用立刻刷新（不等下一轮）：上下文小条、侧栏百分比跟着降。
        // 引擎的 post_tokens 只算对话消息，不含系统提示和工具定义（真机 31.2k → 3.1k，而实际占用是 20.6k）；
        // 压缩前的 pre_tokens 却是整份上下文。前后口径要一致，所以「压缩后」用刷新得到的整份占用，拿不到才退回 post_tokens。
        this.compactRefresh = this.refreshContext({ anyTurn: true }).then(usage => {
          if (!usage || !Number.isFinite(usage.totalTokens)) return null;
          entry.contextAfter = usage.totalTokens;
          if (Number(usage.maxTokens) > 0) entry.maxTokens = Number(usage.maxTokens);
          if (this.runtime.lastCompaction?.at === entry.at) this.update({ lastCompaction: { ...this.runtime.lastCompaction, contextAfter: usage.totalTokens, maxTokens: entry.maxTokens || max } });
          return usage;
        }).catch(error => { this.emit('diagnostic', { type: 'compact-context-refresh-failed', message: error.message }); return null; });
      }
      if (message.subtype === 'task_started' && message.task_id) {
        const owner = this.activities.toolOwners.get(message.tool_use_id) || outputOwner;
        // 描述和起始时间给侧栏「等后台」用：常驻命令（监听、开发服务器）靠描述排除，悬停写出在等什么。
        this.tasks.set(message.task_id, { id: message.task_id, type: message.task_type,
          ...(typeof message.description === 'string' && message.description ? { description: message.description.slice(0, 160) } : {}),
          startedAt: Date.now(),
          submissionId: owner?.submissionId || null, userMessageId: owner?.userMessageId || null });
      } else if (message.subtype === 'task_notification'
          || (message.subtype === 'task_updated' && TASK_TERMINAL.has(message.patch?.status))) {
        this.tasks.delete(message.task_id);
      }
      this.captureSystemFrame(message, outputOwner);
      this.update({});
      this.emit('item', { message, userMessageId: record?.userMessageId || null });
      return;
    }
    if (message.type === 'result') {
      const origin = message.origin?.kind || 'human';
      // 引擎一次只跑一轮，一个 result 收的是整轮。人类输入一旦被引擎收下（回显或历史确认），
      // 它就在这一轮里：要么自己开的这一轮，要么在别的轮中途被吸收（queue-operation remove）。
      const humanInTurn = !!record && record.accepted && !TERMINAL.has(record.status);
      if (origin !== 'human') {
        if (!message.session_id || this.unreconciled) return;
        // 2026-12-01：通知开的一轮中途吸收了人类消息，result 带的是通知来源。这一轮是人类消息唯一的结局；
        // 通知的 user 帧在收尾前回放、已并进人类回合（absorbed-continuation，留下 absorbedContinuation 证据），
        // 没有自己的活动可结。记成独立后台活动会让人类回合永远等不到 result —— 6 个会话因此假「工作中」1.5~4 小时。
        // 只凭证据收养：没见到通知并进来，就不把这个 result 判给人类回合（那种少见情况交给状态对账兜底）。
        // 首选引擎自己的归属：result.user_message_uuids 列出这一轮收下的用户消息（2.1.322 实测，cce0aa21 现场即列着
        // 那条团队消息；Antigravity 复审指出）。老 CLI 没有这个字段时，才退回「通知已并进」的证据。
        const covered = Array.isArray(message.user_message_uuids) ? message.user_message_uuids : null;
        const claimed = humanInTurn && (covered
          ? covered.includes(record.userMessageId)
          : record.absorbedContinuation && CONTINUATION_ORIGINS.has(origin) && !this.activities.hasLive(message.origin));
        if (claimed) {
          this.emit('diagnostic', { type: 'continuation-result-adopted', resultId: message.uuid, origin,
            userMessageId: record.userMessageId });
          this.activities.resolveSegment(record);
          this.finish(record, message); return;
        }
        this.finishActivity(message, origin);
        return;
      }
      // 引擎点名了这一轮收下的用户消息，却不含当前这条：不是它的结局（例如兜底放行后迟到的旧 result）。
      // 1037/1037 个生产人类 result 都点名了 Hub 的 userMessageId（2026-12-01 账本核对）。
      const covers = Array.isArray(message.user_message_uuids) ? message.user_message_uuids : null;
      const notOurs = !!covers && !!record && !covers.includes(record.userMessageId);
      if (!record || !record.accepted || this.unreconciled || !message.session_id || notOurs) {
        // 2026-12-01：CLI 自己的定时续跑（ScheduleWakeup 一类）开的一轮，user 帧和 result 都不带 origin，
        // 被默认成 human。没有被收下的人类输入时，这一轮就是先到帧开出的临时活动：由它收尾，
        // 不能当 unmatched 丢掉，否则临时活动永远 running。
        if (!humanInTurn && !this.unreconciled && message.session_id && !message.origin
            && !(covers && [...this.records.values()].some(r => covers.includes(r.userMessageId)))
            && this.activities.live().some(r => r.provisional)) {
          this.finishActivity({ ...message, origin: { kind: 'engine' } }, 'engine');
          return;
        }
        this.emit('diagnostic', { type: 'unmatched-result', resultId: message.uuid }); return;
      }
      this.activities.resolveSegment(record);
      this.finish(record, message); return;
    }
    // A root assistant frame with no owner is the start of an engine-initiated
    // turn whose injected input has not been replayed yet (see beginProvisional).
    if (!outputOwner && !record && !this.unreconciled && !message.parent_tool_use_id
        && (message.type === 'assistant' || message.type === 'stream_event')) {
      outputOwner = this.activities.beginProvisional();
      this.update({});
    }
    if (!outputOwner || (!outputOwner.nativeActivity && !outputOwner.accepted) || this.unreconciled) {
      this.emit('diagnostic', { type: 'unassociated-event', messageType: message.type }); return;
    }
    if (message.type === 'assistant' || message.type === 'stream_event') {
      if (this.runtime.apiRetry) this.update({ apiRetry: null });
      this.activities.capture(outputOwner, message);
      if (message.type === 'assistant') this.persistLateOutput(outputOwner, message);
      if (outputOwner === record && !record.started && !message.parent_tool_use_id && !this.activities.ambiguous) {
        record.started = true;
        record.startedAt = Date.now();
        this.update({ state: this.runtime.requests.length ? 'waiting' : 'running', startedAt: record.startedAt, reason: null });
        this.lifecycle('agent-turn-started', record, { status: 'running', accepted: true, startedAt: record.startedAt });
      }
      if (message.type === 'assistant') {
        if (!message.parent_tool_use_id) this.noteScheduledWakeup(message.message?.content);
        if (typeof message.message?.model === 'string' && message.message.model) outputOwner.model = message.message.model;
        // A slash command is executed by the engine itself and answered with a
        // local_command_source frame instead of a model reply. Keep that output
        // separate so the composer can report it as a command result.
        if (typeof message.local_command_source === 'string') {
          outputOwner.localCommand = true;
          const rendered = textOf(message.message?.content) || message.local_command_source;
          outputOwner.commandOutput = outputOwner.commandOutput ? outputOwner.commandOutput + '\n' + rendered : rendered;
        }
        if (!message.parent_tool_use_id && !this.activities.ambiguous) outputOwner.finalText = textOf(message.message?.content);
      }
      const delta = message.type === 'stream_event' && message.event?.delta?.type === 'text_delta'
        ? message.event.delta.text : null;
      if (delta) this.print(delta);
      this.emit('item', { message, userMessageId: outputOwner.userMessageId });
    } else this.emit('diagnostic', { type: 'unsupported-event', messageType: message.type });
  }

  // 模型排了定时唤醒（ScheduleWakeup，/loop 自定节奏）：记下预计唤醒时刻，侧栏显示「定时 21:30」。
  // 唤醒时刻过了且没再排，显示端按 TIMER_GRACE_MS 自然消失；stop:true 立即清掉。
  // 调用先记下，工具回执成功才落标（调用被拒或出错时不显示一个不会发生的定时）。
  noteScheduledWakeup(content) {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || block.name !== 'ScheduleWakeup' || !block.id) continue;
      const input = block.input || {};
      if (!this.pendingWakeups) this.pendingWakeups = new Map();
      if (this.pendingWakeups.size > 16) this.pendingWakeups.clear();
      if (input.stop === true) { this.pendingWakeups.set(block.id, null); continue; }
      const delay = Number(input.delaySeconds);
      if (!Number.isFinite(delay) || delay <= 0) continue;
      const seconds = Math.min(3600, Math.max(60, delay));
      this.pendingWakeups.set(block.id, { seconds, reason: typeof input.reason === 'string' ? input.reason.slice(0, 120) : '' });
    }
  }
  confirmScheduledWakeup(content) {
    if (!this.pendingWakeups?.size || !Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_result' || !this.pendingWakeups.has(block.tool_use_id)) continue;
      const value = this.pendingWakeups.get(block.tool_use_id);
      this.pendingWakeups.delete(block.tool_use_id);
      if (block.is_error) continue;
      // 引擎在工具执行时排定：从回执时刻起算。
      this.update({ scheduledWakeup: value ? { at: Date.now() + value.seconds * 1000, setAt: Date.now(), reason: value.reason } : null });
    }
  }

  // Hook 起止与子 Agent 任务进度进本轮记录，卡片和其他 Hub 窗口都从记录里读（差距清单 #3）。
  // 任务帧按发起它的工具调用归属；task_updated 不带工具编号，按 task_started 记下的归属找。
  captureSystemFrame(message, outputOwner) {
    if (this.unreconciled) return;
    const frame = hubSystemFrame(message);
    if (!frame) return;
    if (!this.taskRecords) this.taskRecords = new Map();
    if (!this.hookRecords) this.hookRecords = new Map();
    let owner = outputOwner;
    // Hook 结果帧可能在回合结束后才到：按开始时记下的归属找回那一轮，保证「运行中」能被结果覆盖。
    if (frame.subtype === 'hub_hook') {
      owner = this.hookRecords.get(frame.hookId) || outputOwner;
      if (message.subtype === 'hook_response') this.hookRecords.delete(frame.hookId);
      else if (owner) {
        this.hookRecords.set(frame.hookId, owner);
        if (this.hookRecords.size > 256) this.hookRecords.delete(this.hookRecords.keys().next().value);
      }
    }
    if (frame.subtype === 'hub_task') {
      owner = this.activities.toolOwners.get(message.tool_use_id) || this.taskRecords.get(frame.taskId) || outputOwner;
      if (message.subtype === 'task_notification') this.taskRecords.delete(frame.taskId);
      else if (owner) {
        this.taskRecords.set(frame.taskId, owner);
        if (this.taskRecords.size > 256) this.taskRecords.delete(this.taskRecords.keys().next().value);
      }
    }
    if (!owner) return;
    this.activities.capture(owner, frame);
    // 回合已结束的后台子 Agent 会持续发 task_progress：只更新内存，不逐帧写盘；
    // 开始、状态变化和完成通知照常落盘，完成帧合并了之前的进度字段。
    const pending = owner[UNPERSISTED] || (owner[UNPERSISTED] = new Set());
    if (message.subtype === 'task_progress') { pending.add(frame.uuid); return; }
    const stored = owner.messages?.get(frame.uuid);
    // 回合结束后才开始的 Hook：「运行中」不落盘，等结果帧（拦截 / 出错 / 有输出 / 覆盖先前的运行中）再写一次。
    if (stored && !(stored.subtype === 'hub_hook' && stored.status === 'running')) { this.persistLateOutput(owner, stored); pending.delete(frame.uuid); }
    else if (stored) pending.add(frame.uuid);
  }

  finish(record, message) {
    clearTimeout(record.timer);
    const interrupted = ['aborted_streaming', 'aborted_tools'].includes(message.terminal_reason);
    const failed = message.is_error === true || message.subtype !== 'success';
    const status = interrupted ? 'interrupted' : failed ? 'failed' : 'completed';
    const completedAt = Date.now();
    record.resultId = message.uuid;
    record.finalText = typeof message.result === 'string' ? message.result : record.finalText;
    // The engine reports this turn's tokens on the result frame; the cards
    // showed them for every Claude turn before the native transport.
    if (message.usage && typeof message.usage === 'object') record.usage = message.usage;
    record.result = message;
    // 停止得到的结局不是故障：不把引擎的诊断原文（[ede_diagnostic] …）露给人（2026-12-02 实测 10 次里 6 次露出）。
    const rawReason = failed ? (message.errors || []).filter(e => !/^\s*\[ede_diagnostic\]/.test(String(e))).join('; ') || (typeof message.result === 'string' ? message.result : '') || message.subtype : null;
    const reason = interrupted ? null : rawReason; // 状态行已有「上轮已中断」，不再重复
    this.lifecycle('agent-turn-complete', record, { status, text: record.finalText,
      accepted: true, completedAt, transcriptMessages: [...(record.messages?.values() || [])],
      providerResultId: message.uuid, result: message }, () => {
      record.status = status;
      record.completedAt = completedAt;
      if (message.uuid) this.completedResultIds.add(message.uuid);
      this.active = null;
      this.update({ state: status, completedAt, apiRetry: null, compacting: null,
        requests: this.runtime.requests.filter(r => r.submissionId !== record.submissionId), reason,
        submission: this.receipt(record), resultId: message.uuid });
    });
    if (this.options.historyTitle) {
      try { this.rename(this.options.historyTitle); }
      catch (error) { this.emit('action-error', 'Hub 名称已保存；Claude 历史同步失败：' + error.message); }
    }
    // anyTurn：下一轮已经开始（团队会话常见：回执、续跑紧接着来）也照样更新会话占用，否则圆环一直停在旧数
    // （生产 12-03：一个会话圆环 13.5 万、实际已 24.7 万）；只有还没开新一轮时，这个数才记到刚结束的这一轮上。
    const endedTurn = this.runtime.userMessageId;
    this.refreshContext({ anyTurn: true }).then(usage => {
      if (usage && Number(usage.maxTokens) > 0 && this.runtime.userMessageId === endedTurn && !this.active) {
        record.contextAtEnd = { totalTokens: usage.totalTokens, maxTokens: usage.maxTokens }; this.update({});
      }
    }).catch(error => this.emit('action-error', '上下文用量读取失败：' + error.message));
    this.pump().catch(error => this.disconnect(error));
    // 每轮结束：把超出最近几轮的旧提交帧清出内存（迟到的帧仍会落到这条最近的记录上，它保持常驻）。
    this._scheduleEvict();
  }

  // Only frames that arrive after the record settled need their own durable
  // write; frames of a running record are covered by its terminal snapshot.
  // Each late frame is appended alone -- re-saving the whole transcript per
  // frame grew one session's journal to 378 MB (measured 2026-09-13).
  persistLateOutput(record, frame) {
    if (!TERMINAL.has(record.status)) return;
    if (record.nativeActivity) this.activities.saveAppended(record, frame);
    else this.lifecycle('transcript-appended', record, { status: record.status, text: record.finalText,
      transcriptAppend: [frame] });
  }

  request(message) {
    if (this.cancellation) {
      this.client.respond(message.request_id, message.request?.subtype === 'elicitation' ? { action: 'cancel' }
        : {behavior:'deny',message:'该轮正在停止，旧请求已取消'})
        .catch(error=>this.disconnect(error));
      return;
    }
    const r = message.request;
    if (r.subtype === 'elicitation') {
      // MCP 服务要用户填表或去浏览器登录（2.1.322 实测经 control_request 下发，回 {action, content}）。
      // 与工具审批同一条请求列表：卡片旁表单作答，状态行显示「等你回答」。
      const owner = this.activities.current || this.active;
      const request = { id: message.request_id, submissionId: owner?.submissionId || null,
        activityId: owner?.nativeActivity ? owner.userMessageId : null, epoch: this.runtime.epoch,
        method: 'claude/elicitation', params: { serverName: r.mcp_server_name || '', message: r.message || '',
          mode: r.mode === 'url' ? 'url' : 'form', url: r.url || '', elicitationId: r.elicitation_id || null,
          requestedSchema: r.requested_schema || null, propertyOrder: Array.isArray(r.property_order) ? r.property_order : null,
          title: r.title || r.display_name || '', description: r.description || '' }, raw: r };
      this.update({ state: 'waiting', requests: [...this.runtime.requests, request], reason: null });
      return;
    }
    if (r.subtype !== 'can_use_tool') {
      const reason = 'Hub 尚未支持 Claude 控制请求：' + r.subtype;
      this.emit('action-error', reason);
      this.client.respond(message.request_id, null, reason).catch(error => this.disconnect(error));
      return;
    }
    const owner = this.activities.toolOwners.get(r.tool_use_id) || this.activities.current || this.active;
    if (this.autoApproveSafety(message, r)) return;
    const request = { id: message.request_id, submissionId: owner?.submissionId || null,
      activityId: owner?.nativeActivity ? owner.userMessageId : null,
      epoch: this.runtime.epoch, method: r.tool_name === 'AskUserQuestion'
      ? 'claude/requestUserInput' : 'claude/requestApproval', params: { ...r.input,
        toolName: r.tool_name, toolUseId: r.tool_use_id, suggestions: r.permission_suggestions }, raw: r };
    this.update({ state: 'waiting', requests: [...this.runtime.requests, request], reason: null });
  }

  // 记进本会话「批准记录」（scope=auto）。判定见 core/claude-safety-autoapprove.js；不满足就走原来的弹卡。
  autoApproveSafety(message, r) {
    let verdict;
    try {
      const gate = require('./claude-safety-autoapprove');
      const enabled = typeof this.options.autoApproveSafety === 'boolean' ? this.options.autoApproveSafety : gate.enabledFromConfig();
      // 相对路径按会话工作目录解析（命令里的 cd 由判定逐条跟踪）；拿不到工作目录时相对目标一律弹卡。
      verdict = gate.decide(r, { permissionMode: this.runtime.permissionMode, enabled, cwd: this.options.cwd || null,
        env: process.env }); // Hub 自身进程的 CLAUDE_HUB_DATA_DIR 即运行时实际数据目录
    } catch { return false; }
    if (!verdict.auto) return false;
    this.client.respond(message.request_id, { behavior: 'allow', updatedInput: r.input }).catch(error => this.disconnect(error));
    const toolName = String(r.tool_name || '工具');
    let detail = '';
    try { detail = require('./channel/tool-activity').toolDetail(toolName, r.input || {}); } catch {}
    const approval = { id: String(message.request_id), tool: toolName, detail, decision: 'allow', scope: 'auto',
      reason: String(r.decision_reason || '').slice(0, 200), by: 'hub', rules: [], at: Date.now() };
    this.update({ approvals: [...(Array.isArray(this.runtime.approvals) ? this.runtime.approvals : []), approval].slice(-40) });
    this.emit('safety-auto-approved', approval);
    return true;
  }

  async respond(requestId, decision, identity = null) {
    if (this.cancellation) throw protocolError('该轮正在停止，审批已失效', 'CLAUDE_STALE_REQUEST');
    const request = this.runtime.requests.find(r => r.id === requestId);
    if (!request) throw protocolError('Claude request no longer active', 'CLAUDE_STALE_REQUEST');
    if (identity && (identity.epoch !== request.epoch || identity.submissionId !== request.submissionId)) {
      throw protocolError('Claude request belongs to a different turn or connection', 'CLAUDE_STALE_REQUEST');
    }
    let response, stale;
    if (request.method === 'claude/elicitation') {
      // 表单按 MCP 给的字段表校验后原样交回；登录（url）类只有「已完成 / 不登录」，没有字段。
      response = request.params.mode === 'url' && decision?.action === 'accept' ? { action: 'accept' }
        : require('./acp-elicitation').validateElicitation(decision, request.params.requestedSchema || { type: 'object', properties: {} });
      stale = { action: 'cancel' };
    } else {
      if (!decision || !['allow', 'deny'].includes(decision.behavior)) throw new Error('Explicit allow/deny decision required');
      response = decision.behavior === 'deny' ? { behavior: 'deny', message: decision.message || '用户拒绝' }
        : { behavior: 'allow', updatedInput: decision.updatedInput || request.raw.input };
      // 规则只随「允许」交回，且只能是 Claude 随这条请求给的建议规则（或计划审批的「自动改文件」），落点一律本会话：
      // 渲染层或其他 IPC 调用方都不能借此提权或往项目 / 用户设置里写永久规则。
      if (decision.behavior === 'allow' && decision.updatedPermissions) response.updatedPermissions = allowedPermissionUpdates(request, decision.updatedPermissions);
      stale = {behavior:'deny',message:'原操作已失效，未继续执行'};
    }
    let revoked = false;
    await this.client.respond(requestId, response, null, value => {
      revoked = !!this.cancellation || this.closed || request.epoch !== this.runtime.epoch
        || this.runtime.connection !== 'connected' || !this.runtime.requests.includes(request);
      return revoked ? stale : value;
    });
    if (revoked) throw protocolError('该轮操作已失效，未继续执行', 'CLAUDE_STALE_REQUEST');
    const requests = this.runtime.requests.filter(r => r.id !== requestId);
    // W-C「批准记录」：本会话批过 / 拒过的权限（最近 40 条，只留工具、参数摘要、范围与规则，不留原始参数）。
    const toolName = String(request.params?.toolName || request.raw?.tool_name || '工具');
    const rules = Array.isArray(response.updatedPermissions) ? response.updatedPermissions.map(rule => ({ type: String(rule?.type || ''),
      behavior: String(rule?.behavior || ''), destination: String(rule?.destination || ''),
      rules: (Array.isArray(rule?.rules) ? rule.rules : []).map(r => ({ toolName: String(r?.toolName || ''), ruleContent: r?.ruleContent == null ? '' : String(r.ruleContent).slice(0, 200) })),
      mode: rule?.mode ? String(rule.mode) : '' })) : [];
    const approval = { id: String(requestId), tool: toolName, detail: require('./channel/tool-activity').toolDetail(toolName, request.raw?.input || {}),
      decision: response.behavior, scope: rules.length ? 'session' : 'once', rules, at: Date.now() };
    const approvals = [...(Array.isArray(this.runtime.approvals) ? this.runtime.approvals : []), approval].slice(-40);
    const stillOwnsTurn = request.epoch === this.runtime.epoch && request.submissionId === (this.active?.submissionId || null);
    this.update({ requests, approvals, ...(stillOwnsTurn ? { state: this.unreconciled ? 'unknown'
      : requests.length ? 'waiting' : this.active?.accepted ? 'running' : this.runtime.state } : {}) });
  }

  // 剥掉 Hub 自己附的规则 / 梦境索引外壳，只还用户亲手打的字。
  inputTextOf(record) {
    if (typeof record?.text !== 'string' || !record.text.trim()) return '';
    let clean = record.text;
    try { clean = require('./synthetic-user-filter').splitHubEnvelopes(record.text).text || record.text; } catch {}
    return clean.trim();
  }

  withdrawQueuedForStop() {
    const queued = this.queue.filter(record => record !== this.active && !record.writeStarted && record.userInput);
    const texts = [];
    for (const record of queued) {
      this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false, withdrawn: true, returnedToInput: true }, () => {
        this.queue = this.queue.filter(item => item !== record);
        record.status = 'interrupted';
      });
      record.reject(Object.assign(protocolError('已停止：这条排队的话没有发出，原文放回输入框', 'CLAUDE_SUBMISSION_CANCELLED'), { notSent: true }));
      const clean = this.inputTextOf(record);
      if (clean) texts.push(clean);
    }
    return texts;
  }

  waitCancellationSettled() {
    const cancellation = this.cancellation;
    if (!cancellation) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.off('state', check); resolve(); };
      const check = () => { if (this.cancellation !== cancellation || cancellation.unresolved || this.closed) done(); };
      const timer = setTimeout(done, Math.max(1, (cancellation.deadlineAt || Date.now()) - Date.now()) + 50);
      timer.unref?.();
      this.on('state', check);
    });
  }

  // 超时的停止只剩一个「结果待核对」的标记，它不该继续冒充「正在停止」去挡住
  // 核对和后续操作。清掉它不等于认定 Claude 已停 —— 状态仍然是 unknown。
  clearUnresolvedStop() {
    if (!this.cancellation?.unresolved) return false;
    clearTimeout(this.cancellation.timer);
    this.cancellation = null;
    this.update({ cancellation: null });
    return true;
  }

  async interrupt({ userStop = false } = {}) {
    if (this.cancellation) return {requested:true};
    if (this.runtime.connection === 'connecting' && this.client) {
      await this.close();
      this.update({ state: 'interrupted', connection: 'disconnected', requests: [], reason: 'Claude 启动已取消' });
      return { requested: true, cancelledStartup: true };
    }
    if (this.runtime.connection !== 'connected') await this.start();
    if (this.cancellation) return {requested:true};
    const pending = this.active || this.queue[0];
    if (pending && !pending.writeStarted) {
      pending.cancelled = true;
      return { requested: true, cancelledBeforeSend: true };
    }
    if (!this.active && !this.runtime.requests.length && !this.activities.live().length && !this.tasks.size) {
      return { interrupted: false, reason: 'idle' };
    }
    const client=this.client, epoch=this.runtime.epoch, requestedAt=Date.now();
    const cancellation={epoch,requestedAt,deadlineAt:requestedAt+(this.options.cancelTimeoutMs || NATIVE_CONFIRMATION_MS),
      hadWork:!!(this.active || this.activities.pending().length || this.tasks.size)};
    this.cancellation=cancellation;
    const requests=this.runtime.requests;
    // 点停止之前就排在本轮后面、还没写进引擎的话：停止时一并撤回，不在停下后照发（取消契约，2026-12-03 f45b04a8 定）。
    // 本人亲手发的原文放回输入框（多条按顺序拼回），与 Claude CLI 按 Esc 把排队内容还给输入框一致；点停止之后才发的话不在这里（submit 等停稳后照发）。
    // 只在用户点停止时撤回（换号 / 重连内部调用的停止不动排队，按原合同交给重连核对）；只撤本人亲手发的。
    const returned=userStop?this.withdrawQueuedForStop():[];
    this.update({requests:[],cancellation:{status:'pending',userMessageId:this.active?.userMessageId || null,
      requestedAt,deadlineAt:cancellation.deadlineAt},
      ...(returned.length ? {returnedToInput:{at:requestedAt,texts:returned}} : {})});
    const failCancellation = error => {
      if (this.cancellation !== cancellation || this.client !== client || this.runtime.epoch !== epoch) return;
      if (cancellation.unresolved) return; // 并行动作与外层 catch 可能各报一次：只记一次（#2070 P2）
      // Elapsed time cannot prove that the writer stopped. Keep consuming the
      // same stream so its terminal receipt can still settle this cancellation.
      // 但从这一刻起它不再是「正在停止」，而是「停止结果待核对」：写入闸门照旧
      // 关着，核对这条出路必须打开，否则会话再也回不来。
      cancellation.unresolved = true;
      this.update({state:'unknown',reason:error.message,
        cancellation:{...this.runtime.cancellation,status:'unknown'}});
      this.emit('action-error', error.message);
    };
    cancellation.timer=setTimeout(()=>failCancellation(protocolError('Claude 停止未在期限内确认，结果待核对；不会自动重发','CLAUDE_CANCEL_TIMEOUT')),
      Math.max(1,cancellation.deadlineAt-Date.now()));
    try {
      // 停止第一个写出（写队列按调用顺序）：interrupt 不排在拒绝待批请求、stop_task、撤回插话后面。
      const interrupting = client.control({ subtype: 'interrupt' });
      // 停止那一刻排着的插话一律不再提成新一轮（见 pump / settleStoppedSteer）。
      for (const record of this.steering) record.stopped = true;
      // 其余并行：待批请求拒绝 / 表单取消（写入时再核对一次停止状态）、后台任务 stop_task、撤回还没被读到的插话。
      const others = [
        ...requests.filter(request => client.requests?.has(request.id)).map(request => client.respond(request.id,
          request.method === 'claude/elicitation' ? { action: 'cancel' } : {behavior:'deny',message:'用户已停止本轮'})),
        ...[...this.tasks.values()].map(task => client.control({ subtype: 'stop_task', task_id: task.id })),
        this.withdrawSteering(client, STOP_BUDGET_MS, { returnToInput: userStop }),
      ];
      const all = Promise.all([interrupting, ...others]);
      all.catch(failCancellation); // 3 秒后才失败的照样记为「停止结果待核对」
      // 总共最多等 3 秒；停止是否生效只认引擎的 terminal_reason，超时由 cancellation.timer 兜底。
      let budget;
      try { await Promise.race([all, new Promise(resolve => { budget = setTimeout(resolve, STOP_BUDGET_MS); budget.unref?.(); })]); }
      finally { clearTimeout(budget); }
    } catch (error) { failCancellation(error); throw error; }
    return { requested: true }; // Only the terminal_reason confirms interruption.
  }

  async changeConfiguration(request, apply) {
    const client = this.client, epoch = this.runtime.epoch;
    const response = client.control(request, undefined, {reconcileLate:true});
    let reportedUnknown = false;
    const confirmation = (response.confirmation || response).then(value => {
      if (this.closed || this.client !== client || this.runtime.epoch !== epoch) {
        throw protocolError('旧连接的设置回执已失效', 'CLAUDE_STALE_CONFIGURATION');
      }
      return apply(value);
    });
    const pending = confirmation.finally(() => {
      if (this.configurationChange !== pending) return;
      this.configurationChange = null;
      if (!this.closed && this.client === client && this.runtime.epoch === epoch) this.update({configurationChange:null});
    });
    pending.catch(error => { if (reportedUnknown) this.emit('action-error', '设置核对结束：' + error.message); });
    this.configurationChange = pending;
    this.update({configurationChange:{status:'pending',operation:request.subtype,requestedAt:Date.now()}});
    try { await response; return await pending; }
    catch (error) {
      if (error.uncertain && this.configurationChange === pending && this.client === client && this.runtime.epoch === epoch) {
        reportedUnknown = true;
        this.update({configurationChange:{...this.runtime.configurationChange,status:'unknown',reason:error.message}});
      }
      throw error;
    }
  }

  async setModel(model) {
    await this.start();
    if (this.active || this.queue.length || this.activities.pending().length || [...this.tasks.values()].some(task => DELEGATED.has(task.type))
        || this.unreconciled || this.configurationChange || this.reconnectPending) {
      throw new Error('请等待当前任务和模型设置结束并核对提交状态后切换模型');
    }
    return this.changeConfiguration({ subtype: 'set_model', model }, () => {
      const args = [...(this.options.launchArgs || [])];
      const index = args.indexOf('--model');
      if (index >= 0) args[index + 1] = model; else args.push('--model', model);
      this.options = { ...this.options, launchArgs: args };
      this.update({ actualModel: model });
      // 换模型后窗口可能变（1M ↔ 200k）：立刻重读 /context，圆环不等下一轮
      this.refreshContext({ anyTurn: true }).catch(error => this.emit('diagnostic', { type: 'model-context-refresh-failed', message: error.message }));
    });
  }

  // Fast is Claude's equivalent of the Codex speed tier.  apply_flag_settings
  // merges it into the engine's flag-settings layer, which is exactly the layer
  // --settings populates, so the switch stays scoped to this session instead of
  // writing the user's settings files the way /fast and update_settings do.
  // Only the control response confirms it; a rejection is surfaced, never
  // reported as a successful switch.
  // Slash commands. Measured on Claude Code 2.1.269: the engine executes its own
  // commands when they arrive as ordinary user text and answers with a
  // local_command_source frame, no model call. So the Hub forwards them instead
  // of hand-mapping a short list, and only intercepts the three whose result it
  // also displays -- model, speed and working mode would otherwise drift out of
  // sync with the chips.
  async slash(text, options = {}) {
    const line = String(text).trim();
    const space = line.search(/\s/);
    const command = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const value = space < 0 ? '' : line.slice(space).trim();
    const done = output => ({ ok: true, sendStatus: 'ok', mode: 'native-command',
      commandOutput: String(output || ''), enterAttempts: 0, acknowledgementSource: BACKEND });
    if (command === '/plan' && (!value || value === 'off')) {
      const mode = value === 'off' ? 'default' : 'plan';
      const applied = await this.setPermissionMode(mode);
      return done('工作方式：' + (applied.permissionMode === 'plan' ? '计划（只讨论不改文件）' : '默认') + '。');
    }
    if (command === '/model' && value) {
      await this.setModel(value);
      return done('模型已切换：' + value);
    }
    if (command === '/fast' && ['on', 'off'].includes(value)) {
      const applied = await this.setFastMode(value === 'on');
      return done('速度：' + (applied.fastMode ? 'Fast' : '标准') + (applied.warning ? ' · ' + applied.warning : ''));
    }
    // Everything else is the engine's own command. Wait for its result so the
    // composer reports the real output rather than "sent".
    const receipt = await this.submit(line, { ...options, localCommand: true });
    const record = this.records.get(receipt.clientSubmissionId);
    if (!record) throw new Error('命令提交记录缺失，执行结果无法确认');
    await record.ack;
    const startedAt = Date.now();
    const limit = this.options.commandTimeoutMs || 120000;
    // 压缩可能超过 2 分钟（大上下文、慢模型）：引擎还在报 compacting 就接着等，最长 10 分钟，不误报「没返回结果」。
    const compactLimit = Math.max(limit, this.options.compactTimeoutMs || 600000);
    while (!TERMINAL.has(record.status) && !this.closed
      && Date.now() - startedAt < (this.runtime.compacting ? compactLimit : limit)) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!TERMINAL.has(record.status)) {
      // Never claim an unconfirmed command succeeded; the card still shows it.
      return { ok: false, sendStatus: 'stuck', mode: 'native-command', enterAttempts: 0,
        message: '命令已发出，但引擎尚未返回结果；请看卡片或后台' };
    }
    if (record.status !== 'completed') {
      throw new Error('命令未完成：' + record.status);
    }
    if (command === '/compact') {
      if (record.compactFailure) {
        return { ok: false, sendStatus: 'failed', mode: 'native-command', enterAttempts: 0, retryable: true,
          message: '压缩没有成功：' + compactErrorText(record.compactFailure.error) + '。对话没有变，可以重试。' };
      }
      const entry = record.compactions?.at(-1);
      if (entry) {
        // 等压缩后的占用刷新回来（最多 8 秒；真机 3 次里有 1 次超过 3 秒），结果里的「压缩后」与上下文小条同一口径
        if (this.compactRefresh) await Promise.race([this.compactRefresh, new Promise(resolve => setTimeout(resolve, 8000))]);
        return done(compactDoneText(entry, entry.maxTokens || this.runtime.contextBreakdown?.maxTokens));
      }
    }
    if (command === '/clear' && !record.finalText) {
      record.localNote = '已清空对话：模型从这里开始不记得之前的内容，上下文占用已重置。上面的旧记录仍保留，可以往上翻。';
      this.update({});
      return done(record.localNote);
    }
    return done(record.commandOutput || record.finalText || '命令已执行。');
  }

  // Thinking effort. The engine owns this as its own command, and answers an
  // unsupported level with an ordinary command message rather than an error --
  // so the reply is checked before the chip is allowed to move.
  async setEffort(level) {
    const normalized = String(level || '').trim().toLowerCase();
    if (!EFFORT_LEVELS.has(normalized)) throw new Error('思考档无效：' + level);
    const result = await this.slash('/effort ' + normalized);
    const output = String(result.commandOutput || '');
    if (!new RegExp('set effort level to ' + normalized + '(?![a-z])', 'i').test(output)) {
      throw new Error(output.trim().slice(0, 200) || '引擎未确认思考档切换');
    }
    this.noteEffort(normalized);
    return { effort: normalized, output };
  }

  // 引擎已确认的思考档：记进运行态，并让重连沿用（启动参数 --effort）。输入框里直接打的 /effort 也经这里（2026-12-03）。
  noteEffort(level) {
    const normalized = String(level || '').trim().toLowerCase();
    if (!EFFORT_LEVELS.has(normalized)) return;
    if (EFFORT_LAUNCH_LEVELS.has(normalized)) {
      const args = [...(this.options.launchArgs || [])];
      const index = args.indexOf('--effort');
      if (index >= 0) args[index + 1] = normalized; else args.push('--effort', normalized);
      this.options = { ...this.options, launchArgs: args };
    }
    this.update({ effort: normalized });
  }

  // Codex exposes plan mode as a collaboration mode; Claude's equivalent is the
  // permission mode, which the engine accepts mid-session and echoes back. The
  // echoed value is what gets stored -- a requested mode is not a confirmed one.
  async setPermissionMode(mode) {
    await this.start();
    if (this.active || this.queue.length || this.configurationChange || this.reconnectPending || this.unreconciled) {
      throw new Error('请等当前任务结束并核对提交状态后再切换工作方式');
    }
    return this.changeConfiguration({ subtype: 'set_permission_mode', mode }, value => {
      const applied = value?.mode || mode;
      const args = [...(this.options.launchArgs || [])];
      const index = args.indexOf('--permission-mode');
      if (index >= 0) args[index + 1] = applied; else args.push('--permission-mode', applied);
      this.options = { ...this.options, launchArgs: args };
      this.update({ permissionMode: applied });
      return { permissionMode: applied };
    });
  }

  async setFastMode(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('速度设置无效');
    await this.start();
    if (this.active || this.queue.length || this.configurationChange || this.reconnectPending || this.unreconciled) {
      throw new Error('请等当前任务和配置切换结束并核对提交状态后再切换速度');
    }
    return this.changeConfiguration({ subtype: 'apply_flag_settings', settings: { fastMode: enabled } }, () => {
      // Durability is best effort and must not claim the engine failed: the
      // tier is already live.  A failed overlay write is reported as a warning
      // so the next relaunch is not silently different from what the UI shows.
      let overlayWarning = null;
      if (this.options.settingsFile) {
        try { require('./claude-native-launch').mergeClaudeSettingsFile(this.options.settingsFile, { fastMode: enabled }); }
        catch (error) { overlayWarning = '速度已生效，但重连后可能回到启动时的设置：' + error.message; }
      }
      this.options = { ...this.options, fastMode: enabled };
      this.update({ fastMode: enabled, fastModeBlocked: null });
      return { fastMode: enabled, ...(overlayWarning ? { warning: overlayWarning } : {}) };
    });
  }

  // Account quota, read from the engine rather than the status line (see
  // core/claude-native-usage.js). Returns null when this connection cannot
  // answer, so a caller falls back instead of publishing an invented figure.
  async readAccountUsage() {
    if (this.closed || this.runtime.connection !== 'connected' || !this.client) return null;
    const client = this.client;
    // skip_behaviors: only the plan limits are wanted; without it the engine
    // rescans every transcript of the last seven days on each call.
    const response = await client.control({ subtype: 'get_usage', skip_behaviors: true });
    if (this.client !== client || this.closed) return null;
    return require('./claude-native-usage').claudeAccountUsageFromControl(response);
  }

  // The quota watchdog's wait rides on the runtime snapshot rather than a
  // channel of its own, so the composer reads "等额度恢复" from the same place
  // it reads every other state of this session (main/claude-quota-resume.js).
  setQuotaWait(wait) {
    if (this.closed) return;
    const current = this.runtime.quotaWait || null;
    if (JSON.stringify(current) === JSON.stringify(wait || null)) return;
    this.update({ quotaWait: wait || null });
  }

  historyPath() { return findNativeClaudeHistory(this.sessionId, this.options); }
  // 卡片显示用的历史（2026-11-30 换号卡顿）：见 claude-native-history.displayHistoryFile。只用于显示，historyPath 语义不变。
  displayHistoryPath() {
    let own = null;
    try { own = this.historyPath(); } catch { own = null; }
    const turnActive = ['starting', 'running', 'waiting'].includes(this.runtime?.state);
    return require('./claude-native-history').displayHistoryFile(own, this.options, this.sessionId, this, { turnActive });
  }

  // anyTurn：压缩完成后的刷新不因下一轮已开始（压缩中排队的消息紧接着发出）而作废——占用只增不减，结果仍是「压缩后」的真实值。
  async refreshContext({ anyTurn = false } = {}) {
    const client = this.client;
    const epoch = this.runtime.epoch;
    const userMessageId = this.runtime.userMessageId;
    try {
      const usage = await client.control({ subtype: 'get_context_usage' });
      if (this.closed || this.client !== client || this.runtime.epoch !== epoch || (!anyTurn && this.runtime.userMessageId !== userMessageId)) return;
      if (![usage.totalTokens, usage.maxTokens, usage.percentage].every(Number.isFinite)
          || usage.totalTokens < 0 || usage.maxTokens <= 0) throw new Error('Claude 返回的上下文用量无效');
      this.emit('usage', usage);
      // W-C「上下文构成」浮层：分类明细 + 距自动压缩余量（精简后随 nativeRuntime 到界面）。
      try { this.update({ contextBreakdown: require('./claude-turn-details').compactContextUsage(usage) }); } catch {}
      return usage;
    } catch (error) {
      if (this.closed || this.client !== client || this.runtime.epoch !== epoch || this.runtime.userMessageId !== userMessageId) return;
      throw error;
    }
  }

  rename(title) {
    const result = renameNativeClaudeHistory(this.sessionId, title, this.options);
    this.options.historyTitle = result.status === 'deferred' ? title : null;
    return result;
  }

  recoveryRecords() {
    const submissions = [...this.records.values()].filter(record => !TERMINAL.has(record.status) && !record.reconciliation)
      .map(record => ({ submissionId: record.submissionId, userMessageId: record.userMessageId,
        promptFingerprint: record.fingerprint, text: record.text, content: record.content,
        status: record.status, accepted: record.accepted, epoch: this.runtime.epoch }));
    return submissions.concat(this.activities.pending().map(record => ({ activityId: record.userMessageId,
      userMessageId: record.userMessageId, promptFingerprint: digest(record.content || ''),
      nativeActivity: true, text: 'Claude 后台活动，原状态：' + record.status,
      status: record.status, epoch: this.runtime.epoch })));
  }

  async reconnect({ stopActive = false } = {}) {
    if (this.reconnectPending) throw new Error('Claude 正在重连');
    // A seat that never started has no connection to rebuild and no submission
    // to reconcile; going through the reconnect path would mark it unreconciled
    // and block its first dispatch.
    if (this.runtime.connection === 'unstarted') return this.runtime;
    this.reconnectPending = true;
    try { return await this._reconnect({ stopActive }); }
    finally { this.reconnectPending = false; }
  }

  async _reconnect({ stopActive = false } = {}) {
    if (this.reconnecting) throw new Error('Claude 正在重连');
    const priorClose = this.closePromise;
    const priorCloseEpoch = this._closeEpoch;
    if (priorClose) await priorClose;
    const busy = this.active || this.activities.live().length || this.tasks.size;
    if (stopActive && busy && !this.unreconciled) await this.interrupt();
    if (!stopActive && !this.unreconciled && busy) throw new Error('请先停止当前任务，再重连');
    this.reconnecting = true; this.recoveryReady = false;
    this.unreconciled = true;
    const old = this.client;
    try {
      // End only this owned writer before a new connection may send anything.
      if (old) await old.close({ graceMs: this.closeGraceMs(busy) });
      if (this._closeEpoch !== priorCloseEpoch || this.closePromise !== priorClose) throw protocolError('Claude session closed during reconnect', 'CLAUDE_CLOSED');
      if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      for (const record of this.records.values()) {
        clearTimeout(record.timer);
        if (!TERMINAL.has(record.status) && !record.reconciliation) {
          record.status = 'unknown';
          record.reject(protocolError('Claude 已重连；旧提交须核对，不会自动重发', 'CLAUDE_SUBMISSION_UNKNOWN'));
        }
      }
      this.activities.recoverTasks(this.tasks.values(), this.runtime.epoch);
      // 已写进旧引擎、没等到回显的插话：上面按 records 统一记为待核对并 reject（它们都在 records 里），这里只清引用；
      for (const steered of this.steering) if (!TERMINAL.has(steered.status) && steered.status !== 'unknown') { steered.status = 'unknown'; steered.reject(protocolError('Claude 已重连；插话须核对，不会自动重发', 'CLAUDE_SUBMISSION_UNKNOWN')); }
      this.queue = []; this.active = null; this.steering = []; this.seen.clear(); this.tasks.clear();
      this.activities.reset();
      this.activities.settleUnknown();
      this.runtime = initialRuntime(this.sessionId, this.runtime);
      this.options = { ...this.options, restoredRuntime: null, fork: false,
        resumeSessionId: this.historyPath() ? this.sessionId : undefined };
      this.client = null; this.ready = null; this.closed = false; this.closePromise = null;
      this._exitEmitted = false; this._closedClientExit = null;
      if (this.backstage.closed) this.backstage = new (require('./claude-backstage').ClaudeBackstage)(this);
      this.unreconciled = this.recoveryRecords().length > 0;
      this.reconnecting = false;
      await this.start();
      this.recoveryReady = true;
      this.update({});
      return this.runtime;
    } catch (error) {
      this.reconnecting = false;
      this.update({ state: 'unknown', connection: 'disconnected', reason: error.message });
      throw error;
    }
  }

  // Only the explicit composer send calls this. Background/group dispatch keeps
  // its unknown-attempt gate; a quiet recovery never completes or replays it.
  prepareForNewPrompt() {
    if (this.promptRecovery) return this.promptRecovery;
    this.promptRecovery = this._prepareForNewPrompt().finally(() => { this.promptRecovery = null; });
    return this.promptRecovery;
  }

  async _prepareForNewPrompt() {
    if (this.closed) throw new Error('会话正在关闭，未发送');
    if (!this.unreconciled && this.runtime.connection !== 'disconnected') return;
    if (this.configurationChange) throw new Error('正在更新设置，请稍后发送');
    if (this.cancellation) throw new Error('正在停止，请等待结束后发送');
    // A timed-out input the live writer did record is still being worked on
    // (2026-09-24: 529 retries). Reconnecting here killed it mid-retry and the
    // engine resumed with "No response requested."; confirm it instead and let
    // the new prompt queue behind it.
    const late = this.lateAckRecovery;
    if (late?.client === this.client && late.record === this.active && this.runtime.connection === 'connected'
        && await this.confirmFromHistory(late.record) && !this.unreconciled) return;
    // reconnect waits for this owned writer to exit before resuming the UUID.
    await this.reconnect();
    await this.reconcileFromHistory({ source: 'hub' });
  }

  // 唯一的「拿原生历史核对上一轮」入口：连上时的自动核对、手点核对、发送前恢复都走它。
  //
  // 它只读 transcript，只登记 do-not-replay，既不重发旧消息，也不把旧任务改写成
  // 成功 —— 记录状态留在 unknown，reconciliation 里存下看到的证据字串
  // （received / not-found / history-missing）。
  //
  // 前置条件是这个 writer 刚由 start() 建立：start() 会先确认旧 writer 已退出
  // （CLAUDE_WRITER_ACTIVE）并抢到归属，所以此刻没有别的进程在追加这份历史，
  // 旧提交也不可能还在跑。
  //
  // 2026-09-24 以前，连上时的自动路径更严：找不到历史、或只剩后台活动时停下来
  // 等人点「核对上次任务」。那个按钮能做的也只是同样的登记，用户明确说这种提示
  // 很蠢、不要再弹，所以普通会话自动走完整语义。群聊 / 无人值守席位在 _start 里
  // 根本不自动核对，那里停下来防重复派工的关卡不变。
  async reconcileFromHistory({ source = 'hub' } = {}) {
    if (this.closed) throw new Error('会话正在关闭，未核对');
    if (this.configurationChange) throw new Error('正在更新设置，请稍后核对');
    // 停止还在期限内就等它确认；已经超时的那一条本身就是「结果待核对」，
    // 再用它去挡核对，就是用问题挡住问题唯一的出路。
    if (this.cancellation && !this.cancellation.unresolved) throw new Error('正在停止，请等待结束后核对');
    if (this.reconnecting || this.runtime.connection !== 'connected') throw new Error('连接尚未就绪，未核对');
    if (!this.unreconciled && !(this.recoveryRecords().length || this.cancellation)) {
      return { reconciled: 0, pending: 0, skipped: 0 };
    }
    const epoch = this.runtime.epoch;
    const records = this.recoveryRecords();
    if (!records.length) {
      // 没有待核对的记录（例如只剩一个持久化的「上一轮没结论」）就是没有东西要核对。
      this.recoveryReady = true;
      this.unreconciled = false;
      this.clearUnresolvedStop();
      this.update({ state: this.runtime.requests.length ? 'waiting' : 'idle', reason: null });
      return { reconciled: 0, pending: 0, skipped: 0 };
    }
    const evidence = await require('./claude-recovery-history').inspect(this, records);
    if (this.closed || this.runtime.epoch !== epoch || this.runtime.connection !== 'connected') {
      throw new Error('恢复期间连接已变化，未核对；本次没有发送任何消息');
    }
    this.recoveryReady = true;
    // 核对就是这次没确认的停止的结论：不重发、也不追认成功。先解掉它，
    // 后面每一次 update 才能发布真实状态而不是继续念「停止结果待核对」。
    this.clearUnresolvedStop();
    for (const record of records) {
      const history = evidence.get(record.userMessageId) || 'no-user-message';
      this.reconcile({ ...record, resolution: 'do-not-replay' }, { source, history });
    }
    this.backstage.note('会话恢复', '旧任务结果保留原状；未重发旧消息，可以接收新消息。');
    return { reconciled: records.length, pending: this.recoveryRecords().length, skipped: 0 };
  }

  // 兜底（2026-12-01）：状态对账连续几分钟看到「原生记录这一轮已经收尾（end_turn + stop hook），
  // 界面还挂着工作中」，说明某个 result 没对上号。只放行，不编结局：已被引擎收下的人类回合、挂着的
  // 注入活动都记为结果未知 + do-not-replay（不重发、不要人核对），排队的消息随之送出。
  // 时间锚点（Antigravity 复审）：原生记录的收尾必须晚于这一轮被收下 / 开始，且引擎流本身也静了
  // 同样久、没有 API 重试在进行 —— 防止旧的「已收尾」误杀刚开的新一轮或长时间重试。
  // 没被引擎收下的输入、真在跑的后台子 Agent、停止 / 改设置 / 重连进行中，一概不碰。
  settleFinishedTurn({ evidence = 'transcript-finished', quietMs = 0, transcriptLastAt = 0, now = Date.now(),
    streamQuietMs = 5 * 60 * 1000 } = {}) {
    if (this.closed || this.unreconciled || this.cancellation || this.configurationChange || this.reconnecting
        || this.runtime.connection !== 'connected' || this.client?.failure) return { settled: 0, skipped: 'not-ready' };
    if ([...this.tasks.values()].some(task => DELEGATED.has(task.type))) return { settled: 0, skipped: 'background-task' };
    if (this.runtime.requests.length) return { settled: 0, skipped: 'waiting-user' };
    if (this.runtime.apiRetry) return { settled: 0, skipped: 'api-retry' };
    if (!transcriptLastAt || !quietMs) return { settled: 0, skipped: 'no-evidence' };
    // 流静止按固定门槛比：最后一帧（result 等）总是比原生记录落盘晚几百毫秒，拿 quietMs 比会永远判「还在动」（Antigravity 二审）。
    if (now - (this.lastFrameAt || 0) < streamQuietMs) return { settled: 0, skipped: 'stream-active' };
    const record = this.active && !TERMINAL.has(this.active.status) ? this.active : null;
    if (record && !record.accepted) return { settled: 0, skipped: 'not-accepted' };
    if (record && !(transcriptLastAt >= (record.acceptedAt || Infinity))) return { settled: 0, skipped: 'transcript-older' };
    const live = this.activities.live();
    if (live.some(activity => !(transcriptLastAt >= (activity.createdAt || Infinity)))) return { settled: 0, skipped: 'transcript-older' };
    if (!record && !live.length) return { settled: 0 };
    if (live.length) {
      this.activities.settleSegment();
      for (const activity of live) { activity.status = 'unknown'; this.activities.save(activity); }
      this.activities.current = null;
      this.activities.settleUnknown('hub-watchdog');
    }
    const reason = '原生记录显示这一轮已收尾，引擎的结束信号没对上；已放行，结果未经确认，未重发任何消息';
    if (record) {
      this.activities.resolveSegment(record);
      clearTimeout(record.timer);
      const reconciliation = { source: 'hub-watchdog', resolution: 'do-not-replay', at: now,
        epoch: this.runtime.epoch, history: evidence };
      this.lifecycle('submission-reconciled', record, { status: 'unknown', reconciliation }, () => {
        record.status = 'unknown'; record.reconciliation = reconciliation;
        this.active = null;
        this.update({ state: 'idle', reason, submission: this.receipt(record),
          requests: this.runtime.requests.filter(r => r.submissionId !== record.submissionId) });
      });
    } else this.update({ state: 'idle', reason });
    this.pump().catch(error => this.disconnect(error));
    const settled = live.length + (record ? 1 : 0);
    this.emit('diagnostic', { type: 'finished-turn-settled', evidence, quietMs, settled });
    this.backstage.note('状态纠正', `原生记录显示这一轮已在 ${Math.round(quietMs / 60000)} 分钟前收尾，界面仍显示工作中；已放行 ${settled} 项（结果记为未确认），不重发任何消息`);
    return { settled };
  }

  reconcile(identity, { source = 'user', history } = {}) {
    const record = identity.activityId ? this.activities.records.get(identity.activityId) : this.records.get(identity.submissionId);
    const fingerprint = record?.nativeActivity ? digest(record.content || '') : record?.fingerprint;
    if (!this.recoveryReady || this.runtime.connection !== 'connected' || this.reconnecting
        || !record || TERMINAL.has(record.status) || record.reconciliation
        || identity.epoch !== this.runtime.epoch || identity.userMessageId !== record.userMessageId
        || identity.promptFingerprint !== fingerprint || identity.resolution !== 'do-not-replay') {
      throw protocolError('核对信息已变化，请重新查看本条记录', 'CLAUDE_STALE_RECONCILIATION');
    }
    const reconciliation = { source, resolution: identity.resolution, at: Date.now(), epoch: identity.epoch,
      ...(history ? { history } : {}) };
    if (record.nativeActivity) {
      this.activities.save({ ...record, status: 'unknown', reconciliation });
      Object.assign(record, { status: 'unknown', reconciliation });
      this.unreconciled = this.recoveryRecords().length > 0;
      this.update({ state: this.unreconciled ? 'unknown' : 'idle', reason: this.unreconciled ? '还有旧活动需要核对' : null });
      return { ok: true, activityId: record.userMessageId, sendStatus: 'unknown' };
    }
    // Administrative acknowledgement never invents a successful engine result.
    this.lifecycle('submission-reconciled', record, { status: 'unknown', reconciliation }, () => {
      record.reconciliation = reconciliation;
      this.unreconciled = this.recoveryRecords().length > 0;
      this.update({ state: this.unreconciled ? 'unknown' : 'idle',
        reason: this.unreconciled ? '还有旧提交需要核对' : '已核对旧提交，不会自动重发', submission: null });
    });
    return this.receipt(record);
  }

  // conversation_reset 之后换绑到引擎的新会话 id：重连、兜底 resume 都用新 id；写权登记跟着换。
  // 旧 id 的历史仍在磁盘上，换绑只影响之后的写入。
  rebindSessionId(next, trigger = 'clear') {
    const from = this.sessionId;
    if (!UUID.test(next) || next === from) return;
    this.sessionId = next;
    this.resetPending = null;
    this.options = { ...this.options, resumeSessionId: next, fork: false };
    if (this.lease) {
      const old = this.lease;
      try {
        this.lease = ownership.claimThread(this.options, next, this.pid);
        ownership.releaseThread(old);
      } catch (error) { this.emit('action-error', '新会话 id 写权登记失败：' + error.message); }
    }
    this.update({ providerSessionId: next });
    this.backstage.note('会话已换新', `/${trigger} 后引擎换到新会话 ${next}（原 ${from}）`);
    this.emit('session-id-changed', { from, to: next, trigger });
  }

  // 结束引擎前给它收尾的时间：空闲（没有在途回合、后台活动、后台任务）立刻结束，休眠 / 重启 / 关闭不再白等 3 秒；
  // 还在干活（含刚被打断、还没写完终态的回合）保留原来的 3 秒宽限，让引擎把记录写完、自己收掉子进程（2026-12-01）。
  closeGraceMs(busy = this.active || this.activities.live().length || this.tasks.size) {
    return busy ? (Number(this.options.busyCloseGraceMs) || 3000) : undefined;
  }

  _finalizeClosedExit(exitCode = 0) {
    if (this._exitEmitted) return;
    this.backstage.close();
    if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
    this._exitEmitted = true;
    this.emit('exit', { exitCode, expected: true });
  }

  _finalizeLateClosedExit() {
    try { this._finalizeClosedExit(this._closedClientExit); }
    catch (error) { this.emit('action-error', error.message); }
  }

  close(options = {}) {
    if (this._exitEmitted) return this.closePromise || Promise.resolve();
    if (this.closePromise) {
      if (options?.force && this.client) this.client.close({ force: true }).catch(() => {});
      return this.closePromise;
    }
    if (this.cancellation) { clearTimeout(this.cancellation.timer); this.cancellation=null; }
    this.lateSteer?.clear();
    this.closed = true;
    this._closeEpoch = (this._closeEpoch || 0) + 1;
    // 宽限按发起关闭这一刻是否在干活算定（在途记录被清掉之前）；强杀（force）时客户端忽略宽限直接结束。
    const graceMs = this.closeGraceMs();
    const promise = Promise.resolve().then(async () => {
      for (const record of this.records.values()) {
        clearTimeout(record.timer);
        if (record.status === 'queued' || record.status === 'submitting') record.reject(protocolError('Claude session closed', 'CLAUDE_CLOSED'));
      }
      if (this.client) await this.client.close({ ...options, graceMs });
      // A shutdown waiter may attach after the child already crashed (or
      // before startup). Do not wait for another impossible OS exit event.
      // This is resource closure only; unknown submissions retain their state.
      this._finalizeClosedExit();
    });
    this.closePromise = promise;
    // 子进程退出超时等关闭失败不永久缓存失败 Promise，确保后续重试或退出能够重新收尾并触发 exit。
    promise.catch(() => {
      if (this.closePromise !== promise) return;
      this.closePromise = null;
      if (this._closedClientExit !== null) this._finalizeLateClosedExit();
    });
    return promise;
  }
}

module.exports = { ClaudeNativeSession, BACKEND, contentBlocks, digest, compactDoneText };
