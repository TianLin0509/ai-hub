'use strict';
const { EventEmitter } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AcpClient } = require('../main/acp-client');
const { createNativeRuntime, reduceNativeRuntime, TERMINAL } = require('./codex-native-runtime');
const BACKEND = 'acp';
const LT = require('./latency-trace'); // HUB_LATENCY_TRACE=1 才打点（默认关，零开销）

// ACP 约定 -32000 为 Authentication required；也认常见的登录失效文字（不同 Harness 用词不一）。
function isAuthError(error) {
  if (!error) return false;
  if (error.code === -32000 || error.code === 'ACP_AUTH_REQUIRED') return true;
  return /auth(entication)? required|not (logged|signed) in|please (log|sign) ?in|login required|unauthenticated|需要登录|未登录/i
    .test(String(error.message || ''));
}
const { isQuestionRequest } = require('./acp-elicitation');
// Output tokens for the turn speed. DSH and ZCode return them with the prompt
// result. Qwen does not; its own usage log in the isolated home records each
// call's output and API duration, which is exactly the generation time.
function acpTurnUsage(options, threadId, nativeResult, startedAt, completedAt) {
  const reported = nativeResult?.usage;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  // 缓存命中与思考 token 原样保留（差距清单 #24），字段名与 Claude 用量一致，卡片用量行算缓存命中率直接用。
  const extra = reported ? Object.fromEntries([
    ['cache_read_input_tokens', count(reported.cachedReadTokens)],
    ['cache_creation_input_tokens', count(reported.cachedWriteTokens)],
    ['thinking_tokens', count(reported.thoughtTokens)],
  ].filter(([, value]) => value !== null)) : {};
  if (Number.isSafeInteger(reported?.outputTokens) && reported.outputTokens >= 0)
    return { hubUsage: { input_tokens: Number.isSafeInteger(reported.inputTokens) ? reported.inputTokens : 0,
      output_tokens: reported.outputTokens, ...extra } };
  if (options.kind !== 'qwen' || !options.home || !threadId) return {};
  let inputTokens = 0, outputTokens = 0, activeMs = 0, calls = 0;
  // Qwen names the log by local month.
  const months = new Set([startedAt, completedAt].map(at => { const d = new Date(at);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }));
  for (const month of months) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(options.home, '.qwen', 'usage', `token-usage-${month}.jsonl`), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      const at = Date.parse(row.timestamp);
      if (row.sessionId !== threadId || (row.source && row.source !== 'main') || !(at >= startedAt && at <= completedAt + 1000)) continue;
      if (!Number.isSafeInteger(row.outputTokens) || !Number.isFinite(row.apiDurationMs)) return {};
      inputTokens += Number.isSafeInteger(row.inputTokens) ? row.inputTokens : 0;
      outputTokens += row.outputTokens; activeMs += row.apiDurationMs; calls++;
    }
  }
  return calls ? { hubUsage: { input_tokens: inputTokens, output_tokens: outputTokens },
    hubGeneration: { outputTokens, activeMs, calls, method: 'api-duration' } } : {};
}

class AcpSession extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.label = require('./native-ui-labels').nativeUiLabel({runtimeBackend:BACKEND,kind:options.kind});
    this.runtime = { ...createNativeRuntime(), epoch: (options.restoredRuntime?.epoch || 0) + 1, reason: '正在连接原生 Harness' };
    this.threadId = null;
    this.items = new Map();
    this.history = new Map((options.forkHistory || []).map(turn=>[turn.id,structuredClone(turn)]));
    this.completed = new Map();
    this.receipts = new Map();
    this.requestSeq = 0;
    this.contentRevision = 0;
    this.closed = false;
    this.storePath = options.storeDir && path.join(options.storeDir,
      createHash('sha256').update(options.id).digest('hex') + '.json');
    this.backstage = new (require('./acp-backstage').AcpBackstage)(this);
    this.promptQueue = new (require('./acp-prompt-queue').AcpPromptQueue)(this);
    this.steeredTools = new Map();
  }
  get pid() { return this.client?.proc?.pid || null; }
  onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
  onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
  resize() {}
  readBackstage(options) { return this.backstage.read(options); }
  async prepareBackstageExport() {
    let page;do {page=this.readBackstage({history:true,limit:1});await new Promise(resolve=>setImmediate(resolve));}while(page.historyMore);
  }
  print(text) { this.emit('data', String(text).replace(/\x1b|[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/\r?\n/g, '\r\n')); }
  apply(event) {
    let next = reduceNativeRuntime(this.runtime, { epoch: this.runtime.epoch, ...event }, this.label);
    if (event.awaitingFirstUpdate && next.state === 'running') next = { ...next, state: 'starting' };
    if (next === this.runtime) return;
    const previous = this.runtime;
    this.runtime = next;
    this.emit('state', next, previous);
  }
  lifecycle(type, extra = {}) {
    this.emit('lifecycle', { type, hubSessionId: this.options.id, kind: this.options.kind,
      threadId: this.threadId, turnId: this.runtime.turnId, signalSource: BACKEND, ...extra });
  }
  async start() { if (!this.ready) this.ready = this._start(); return this.ready; }
  historyStore() {
    if (!this.storePath) return null;
    return this._historyStore ||= new (require('./acp-history-store').AcpHistoryStore)(this.storePath);
  }
  loadHistory() {
    const saved = this.historyStore()?.read(saved => {
      // 套餐线路与 DeepSeek 备用线路是同一个会话换计费来源，视为同一配置域（core/token-plan-fallback.js）。
      if (saved.backend !== BACKEND || saved.kind !== this.options.kind
          // 换号续跑（Antigravity 出错自愈）是同一个 Hub 会话换了账号：卡片历史照旧沿用，只放行这一种账号变化。
          || (!require('./token-plan-fallback').sameProfileDomain(saved.profileId, this.options.profileId)
            && !(this.options.accountSwitchedFrom && saved.profileId === this.options.accountSwitchedFrom))
          || path.resolve(saved.cwd) !== path.resolve(this.options.cwd)) throw new Error('ACP 历史配置域不匹配');
    });
    if (!saved) return;
    this.saved = saved;
    this.history = new Map(saved.turns.map(turn => [turn.id, turn]));
    this.receipts = new Map(saved.receipts || []);
    if (saved.submission) this.runtime.submission = saved.submission;
    this.promptQueue.restore(saved.pendingPrompts);
  }
  persist() {
    if (!this.storePath || !this.threadId) return;
    if (LT.enabled) { const t0 = performance.now(); try { return this._persist(); } finally { LT.trace('acp-persist', { sid: this.options.id, ms: +(performance.now() - t0).toFixed(2), turns: this.history.size, active: !!this.active }); } }
    return this._persist();
  }
  _persist() {
    const current = this.history.get(this.runtime.turnId);
    if (current) current.items = [...this.items.values()];
    try { this.historyStore().sync({ backend: BACKEND, kind: this.options.kind,
      profileId: this.options.profileId, cwd: this.options.cwd, sessionId: this.threadId,
      submission: this.runtime.submission, configOptions:this.configOptions,
      pendingPrompts:this.promptQueue.records,
      receipts: [...this.receipts], turns: [...this.history.values()], ...(this.persistExtra?.() || {}) }); }
    catch (error) { this.storageError = error; throw error; }
  }
  async createClient() {
    if (this.options.clientFactory) return { client: this.options.clientFactory(), initialized: null };
    return {
      client: new AcpClient({ ...this.options.launch, capabilities: { elicitation: { form: {} } } }),
      initialized: null,
    };
  }
  async _start() {
    const epoch = this.runtime.epoch;
    let ownClient = null;
    this.bootstrapping = true;
    const T0 = LT.enabled ? Date.now() : 0;
    try {
      if (LT.enabled) LT.trace('acp-start-begin', { sid: this.options.id, kind: this.options.kind });
      this.loadHistory();
      if (LT.enabled) LT.trace('acp-loadhistory', { sid: this.options.id, ms: Date.now() - T0, turns: this.history.size });
      const created = await this.createClient(epoch);
      if (LT.enabled) LT.trace('acp-client-created', { sid: this.options.id, ms: Date.now() - T0, pooled: !!created?.initialized });
      ownClient = created?.client || null;
      if (this.closed || this.runtime.epoch !== epoch) {
        ownClient?.close?.();
        throw new Error('ACP 初始化期间连接已变化');
      }
      this.client = ownClient;
      const client = ownClient;
      const current = () => this.client === client && this.runtime.epoch === epoch && !this.closed;
      client.on('notification', message => {
        if (!current()) return;
        try { this.notification(message); } catch (error) { client.fail(error); }
      });
      client.on('request', message => {
        if (!current()) return;
        this.request(message).catch(error => client.fail(error));
      });
      client.on('diagnostic', text => {
        if (!current()) return;
        this.backstage.note(this.label+' stderr',text);
        this.emit('diagnostic', text);
      });
      client.on('disconnect', error => {
        if (!current()) return;
        this.apply({ type: 'disconnect', reason: error.message });
        this.clearBackground?.();
        try {this.promptQueue.hold('连接已断开，消息未发送');}
        catch(storageError){this.emit('action-error','待发送消息保存失败：'+storageError.message);}
        if (this.active) {
          clearTimeout(this.active.timer);
          clearTimeout(this.active.cancelTimer);
          this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
          this.active.reject(error);
          try { this.persist(); }
          catch (storageError) { this.emit('action-error', 'ACP 历史保存失败：' + storageError.message); }
        }
      });
      this.initialized = created.initialized || await client.start();
      if (LT.enabled) LT.trace('acp-initialized', { sid: this.options.id, ms: Date.now() - T0, cpid: client.proc?.pid });
      if (!current()) throw new Error('ACP 初始化期间连接已变化');
      this.capabilities = this.initialized.agentCapabilities || {};
      for(const server of this.options.mcpServers || []) {
        if(server.type && server.type!=='stdio' && !this.capabilities.mcpCapabilities?.[server.type])
          throw new Error('当前 Harness 不支持 MCP 传输：'+server.type+'（'+server.name+'）');
      }
      if (this.options.authMethod) await client.request('authenticate', { methodId: this.options.authMethod,
        ...(this.options.authMeta ? {_meta:this.options.authMeta} : {}) });
      const resumeId = this.options.resumeId || this.saved?.sessionId;
      // 换号续跑：原生会话是从原账号克隆到新账号名下的新 id，内容与显示历史一致，改认新 id、沿用卡片历史。
      const accountSwitch = this.options.accountSwitchedFrom && this.saved?.profileId === this.options.accountSwitchedFrom;
      if (accountSwitch && this.options.resumeId && this.saved?.sessionId && this.options.resumeId !== this.saved.sessionId) {
        this.saved = { ...this.saved, sessionId: this.options.resumeId, profileId: this.options.profileId };
      } else if (this.options.resumeId && this.saved?.sessionId && this.options.resumeId !== this.saved.sessionId) {
        // 交接鲁棒化（m5 压测 s5 4/4，真 agy 同样会走到）：新建后还没说过话的结构化会话（本地只存了一个空会话 Y），
        // 打开真实终端时因 Y 没有历史而新开了会话 X，在终端里聊过后交回卡片——此时以终端的 X 为准，丢掉空的 Y，不报错。
        // 本地历史里已有用户消息时身份对不上仍是真问题，照旧拒绝。
        const hasUserTurns = (this.saved.turns || []).some(turn => (turn.items || []).some(item => item.type === 'userMessage'));
        if (hasUserTurns) throw new Error('ACP 原生会话与显示历史身份不匹配');
        this.saved = null;
        this.history = new Map();
        this.receipts = new Map();
      }
      const method = resumeId ? this.capabilities.loadSession ? 'session/load'
        : this.capabilities.sessionCapabilities?.resume ? 'session/resume' : null : 'session/new';
      if (!method) throw new Error('该 Harness 未提供跨进程恢复，未新建会话替代');
      this.restoring = true;
      this.threadId = resumeId || null;
      const TM = LT.enabled ? Date.now() : 0;
      const result = await client.request(method, { cwd: path.resolve(this.options.cwd),
        mcpServers: this.options.mcpServers || [], ...(resumeId ? { sessionId: resumeId } : {}) });
      if (LT.enabled) LT.trace('acp-session-method', { sid: this.options.id, method, ms: Date.now() - TM, at: Date.now() - T0 });
      if (!current()) throw new Error('ACP 初始化期间连接已变化');
      const sessionId = result.sessionId || resumeId;
      if (!sessionId || (resumeId && sessionId !== resumeId)) throw new Error('ACP 恢复返回了不同的会话 ID');
      this.threadId = sessionId;
      this.restoring = false;
      for(const message of this.prebound || [])this.notification(message);
      this.prebound=[];
      this.configOptions = result.configOptions || [];
      this.models = result.models || null;
      this.modes = result.modes || null;
      // 启动期先完成全部配置确认，再统一广播 snapshot/bound 并只落盘一次：
      // 消除 session/new 返回后因同步状态广播与多次 SQLite synchronous=FULL 刷盘导致的 0.6–3.1s 额外延迟。
      const TC = LT.enabled ? Date.now() : 0;
      if (this.options.model) await this.configure({ model: this.options.model, effort: this.options.effort }, true);
      // DSH 恢复会话时，提问用的是会话里「上次选定」的模型，只有设思考强度才会改写这条记录；
      // 换了计费线路（Token Plan ↔ DeepSeek API）后旧模型名在新线路上不存在，所以按新线路的模型补设一次思考强度。
      if (resumeId && this.options.kind === 'deepseek-acp' && this.saved?.profileId && this.saved.profileId !== this.options.profileId) {
        const thought = this.configOptions.find(o => o.category === 'thought_level');
        const offered = (thought?.options || []).flatMap(o => o.options || [o]).map(o => o.value);
        const effort = offered.includes(this.options.effort) ? this.options.effort : offered.includes('high') ? 'high' : offered[0];
        if (effort) await this.configure({ effort }, true);
      }
      if(resumeId)for(const saved of this.saved?.configOptions || []) {
        if(!(saved.category==='thought_level' || (saved.category==='mode' && this.options.permissionPolicy!=='bypass')))continue;
        // 换线路后（如 Token Plan → DeepSeek API）原档位可能不再提供：跳过并记一笔，不让旧档位卡住整个会话。
        const offered=this.configOptions.find(o=>o.id===saved.id)?.options?.flatMap(o=>o.options || [o]).some(o=>o.value===saved.currentValue);
        if(saved.category==='thought_level' && !offered){this.backstage.note(this.label,'未恢复思考强度 '+saved.currentValue+'：当前线路不提供');continue;}
        await this.configure({configId:saved.id,value:saved.currentValue},true);
      }
      if ((!resumeId || this.options.permissionPolicy==='bypass') && this.options.defaultMode) {
        const mode=this.configOptions.find(o=>o.category==='mode');
        if(!mode && this.options.permissionPolicy==='bypass')throw new Error('原生 Harness 未提供可确认的完全权限模式');
        if(mode)await this.configure({configId:mode.id,value:this.options.defaultMode},true);
      }
      if (LT.enabled) LT.trace('acp-configured', { sid: this.options.id, ms: Date.now() - TC, at: Date.now() - T0 });
      if (!current()) throw new Error('ACP 初始化期间连接已变化');
      // Resume recovers engine context; Hub's own event log recovers display.
      // An interrupted process's unfinished turn remains unresolved, never replayed.
      const uncertain = [...this.history.values()].some(turn => turn.status === 'inProgress');
      this.apply({ type: 'snapshot', thread: { id: sessionId, status: { type: 'idle' }, turns: [] } });
      if (uncertain) {
        const submission = this.runtime.submission || {};
        this.apply({ type: 'submission', submission: { ...submission, status: 'unknown', error: '进程中断前轮次无终态，请核对原生会话' } });
      }
      this.bootstrapping = false;
      this.emit('bound', { threadId: sessionId, cwd: this.options.cwd, model: this.currentModel,
        capabilities: this.capabilities, configOptions: this.configOptions });
      const context=[...this.history.values()].findLast(turn=>turn.contextUsage)?.contextUsage;
      if(context)this.emit('usage',{last:{totalTokens:context.used},modelContextWindow:context.size});
      this.persist();
      this.print('\n'+require('./native-ui-labels').nativeOpeningBanner({runtimeBackend:BACKEND,kind:this.options.kind})+'\n');
      if (LT.enabled) LT.trace('acp-start-end', { sid: this.options.id, ms: Date.now() - T0 });
      return result;
    } catch (error) {
      // 重连/关闭换代后旧 _start() 滞后抛错：只关闭本次启动自己持有的 ownClient，
      // 绝不碰新代次的 this.client、this.bootstrapping 或发 disconnect，防止误杀已建好的新连接。
      if (this.closed || this.runtime.epoch !== epoch) {
        if (ownClient && ownClient !== this.client) {
          try { ownClient.close(); } catch {}
        }
        throw error;
      }
      this.bootstrapping = false;
      if (ownClient) {
        try { ownClient.close(); } catch {}
      } else {
        try { this.client?.close(); } catch {}
      }
      // Intentional cleanup emits its own generic disconnect; retain the
      // actual startup failure after closing the child process.
      const authRequired = isAuthError(error);
      if (authRequired) error.code = 'ACP_AUTH_REQUIRED';
      this.apply({ type: 'disconnect', authRequired,
        reason: authRequired ? this.label + ' 需要重新登录：' + error.message + '（在终端里完成登录后重新连接）' : error.message });
      throw error;
    }
  }
  acknowledge() {
    const active = this.active;
    if (!active || active.accepted) return;
    active.accepted = true;
    clearTimeout(active.timer);
    this.apply({ type: 'started', threadId: this.threadId, turn: { id: active.turnId } });
    this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'accepted', turnId: active.turnId } });
    const result = { ok: true, sendStatus: 'ok', mode: BACKEND, acknowledgementSource: BACKEND,
      threadId: this.threadId, turnId: active.turnId, acknowledgementTurnId: active.turnId, clientSubmissionId: active.id, enterAttempts: 0 };
    this.receipts.set(active.id, { digest: active.digest, result });
    this.persist();
    this.lifecycle('prompt-submitted', { text: active.text, clientSubmissionId: active.id, submittedAt: active.at });
    this.lifecycle('turn-started', { startedAt: active.at });
    active.resolve(result);
  }
  changed(item) {
    this.contentRevision++;
    const TS = LT.enabled ? performance.now() : 0;
    try {
      if (item) this.historyStore()?.saveItem(this.active.turnId, item);
      else this.persist();
    } catch (error) { this.storageError = error; throw error; }
    if (LT.enabled && item) LT.trace('acp-save-item', { sid: this.options.id, ms: +(performance.now() - TS).toFixed(2), type: item.type, bytes: (item.text || '').length });
    // Consumers request the latest content on their existing coalesced path.
    this.emit('items');
  }
  notification(message) {
    // 取证用：设了 AI_HUB_ACP_TRACE_FILE 才把原始通知逐行追加写进去（只在隔离测试里设；不设时零开销）。
    if (process.env.AI_HUB_ACP_TRACE_FILE) {
      try { require('fs').appendFileSync(process.env.AI_HUB_ACP_TRACE_FILE, JSON.stringify({ at: Date.now(), message }).slice(0, 4000) + String.fromCharCode(10)); } catch {}
    }
    if(this.restoring && !this.threadId && message.method==='session/update') {
      (this.prebound ||= []).push(message);return;
    }
    if (message.method !== 'session/update' || message.params?.sessionId !== this.threadId) return;
    const update = message.params.update;
    if (!update || this.restoring) return; // Replay must not create a second live turn.
    if (update.sessionUpdate === 'config_option_update') {
      this.configOptions = update.configOptions || [];
      if(!this.bootstrapping && !this.configuring)this.emit('bound',{threadId:this.threadId,configOptions:this.configOptions});
      return;
    }
    if (update.sessionUpdate === 'available_commands_update') {
      this.commands = update.availableCommands || [];
      // W-A：引擎声明的命令清单送到界面（输入「/」补全、分流判断「有没有这个命令」）
      this.emit('commands', this.commands.map(c => ({ name: c.name, description: c.description || '' })));
      return;
    }
    // 原生自动标题与模式切换（差距清单 #24）：记下来并通知上层，不进轮次内容。
    if (update.sessionUpdate === 'session_info_update') {
      if (typeof update.title === 'string' && update.title.trim() && update.title !== this.nativeTitle) {
        this.nativeTitle = update.title.trim().slice(0, 200);
        this.emit('native-title', { threadId: this.threadId, title: this.nativeTitle });
      }
      return;
    }
    if (update.sessionUpdate === 'current_mode_update') {
      const modeId = update.currentModeId || update.modeId;
      if (typeof modeId === 'string' && modeId) {
        this.currentModeId = modeId;
        this.configOptions = this.configOptions.map(option => option.category === 'mode' ? { ...option, currentValue: modeId } : option);
        if (!this.bootstrapping && !this.configuring) this.emit('bound', { threadId: this.threadId, configOptions: this.configOptions });
      }
      return;
    }
    // 上下文用量是会话级的：轮后异步推来的、/compact 重算后的也要记下（P0-8），不受下面「迟到帧不进下一轮」的闸门拦。
    if (update.sessionUpdate === 'usage_update') return this.usageUpdate(update);
    const lateTool = ['tool_call', 'tool_call_update'].includes(update.sessionUpdate) && this.steeredTools.has(update.toolCallId)
      && (this.steeredToolUpdate(update) || 'idle');
    if (lateTool === 'idle') return;
    if (!this.active) return this.idleUpdate?.(update); // Never feed idle events into a user turn.
    if (LT.enabled && !this.active.firstUpdateAt) { this.active.firstUpdateAt = Date.now(); LT.trace('acp-first-update', { sid: this.options.id, upd: update.sessionUpdate, sinceSend: this.active.firstUpdateAt - this.active.at }); }
    if (LT.enabled && !this.active.firstTextAt && update.sessionUpdate === 'agent_message_chunk') { this.active.firstTextAt = Date.now(); LT.trace('acp-first-text', { sid: this.options.id, sinceSend: this.active.firstTextAt - this.active.at }); }
    // 插话交接中（旧回合的结束响应还没到）收到的帧可能属于旧回合，不能当新话的送达证据。
    if (!lateTool && this.active.steerHandoff) this.active.framesDuringHandoff = true;
    else if (!lateTool) this.acknowledge();
    let changedItem;
    if ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk')
        && update.content?.type !== 'text') {
      // 图片、资源链接等非文字块（差距清单 #1）：单独成一行可展开的内容，绝不抛错断连。
      changedItem = this.contentItem(update);
    } else if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      const thought = update.sessionUpdate === 'agent_thought_chunk';
      const curTurn = this.history.get(this.active.turnId);
      if (curTurn) curTurn.hubLiveStream = thought ? 'thinking' : 'text';
      // 不带 messageId 的引擎（agy）只靠工具调用分段。正文之后又来思考，说明模型开了新一步
      // （如后台任务完成后自己接着答）：另起一段，否则最终回答会接在上一句过程话后面、排在思考之前，
      // 卡片误判「没有回答正文」（2026-12-01 共享心跳会话实测）。
      if (!update.messageId && thought && this.chunkKind?.segment === this.segment && this.chunkKind.kind === 'message') this.segment++;
      if (!update.messageId) this.chunkKind = { segment: this.segment, kind: thought ? 'thought' : 'message' };
      const key = update.messageId || (thought ? 'thought' : 'message') + ':' + this.segment;
      const id = this.active.turnId + ':' + (thought ? 'thought:' : 'message:') + key;
      const item = this.items.get(id) || { id, type: thought ? 'reasoning' : 'agentMessage', text: '', hubStartedAt: Date.now() };
      item.text += update.content.text;
      if (thought) item.summary = [item.text];
      this.backstage.chunk(this.active.turnId,item,update.content.text);
      this.items.set(id, item);
      changedItem = item;
      this.print(update.content.text);
    } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      if (!update.toolCallId) throw new Error('ACP 工具更新缺少 ID');
      const curTurn = this.history.get(this.active.turnId);
      // liveStream='tool_use' 只表示「工具参数还在写」（与 Claude 同义）。ACP 没有参数增量帧：pending 的工具才可能还在生成参数，
      // in_progress / 完成的工具参数已整段到齐（agy 1.5.20 实测 tool_call 一帧给全 rawInput），这时不再标「正在写」。
      if (curTurn) curTurn.hubLiveStream = update.status === 'pending' ? 'tool_use' : null;
      const id = this.active.turnId + ':tool:' + update.toolCallId;
      const prior = this.items.get(id) || { id, type: 'acpTool', hubStartedAt: Date.now() };
      const now = Date.now(), ended = ['completed', 'failed'].includes(update.status);
      const nextContent = Array.isArray(update.content)
        ? (update.content.length ? update.content : prior.result)
        : (update.content != null ? update.content : prior.result);
      const nextLocations = Array.isArray(update.locations) && update.locations.length ? update.locations : prior.locations;
      const nextRawInput = update.rawInput != null && (typeof update.rawInput !== 'object' || Object.keys(update.rawInput).length > 0)
        ? update.rawInput : prior.rawInput;
      this.items.set(id, { ...prior, ...update, id, type: 'acpTool',
        title: update.title || prior.title,
        kind: update.kind || prior.kind,
        rawInput: nextRawInput,
        locations: nextLocations,
        content: nextContent,
        status: update.status === 'in_progress' || update.status === 'pending' ? 'inProgress' : update.status || prior.status,
        result: nextContent, isError: update.status === 'failed',
        // Speed timing: a pending tool may still be streaming its arguments.
        hubRunningAt: prior.hubRunningAt ?? (update.status === 'in_progress' ? now : ended ? prior.hubStartedAt : undefined),
        ...(ended ? { hubCompletedAt: prior.hubCompletedAt ?? now } : {}) });
      if (update.sessionUpdate === 'tool_call') this.segment++;
      changedItem = this.items.get(id);
      this.backstage.item(this.active.turnId,changedItem,false);
      if (!this.active.cancelling) this.backgroundToolUpdate?.(update);
    } else if (update.sessionUpdate === 'plan') {
      const id = this.active.turnId + ':plan';
      changedItem = { id, type: 'acpPlan', entries: update.entries, status: 'completed',
        hubStartedAt: this.items.get(id)?.hubStartedAt ?? Date.now() };
      this.items.set(id, changedItem);
      this.backstage.item(this.active.turnId,changedItem,false);
    }
    if (changedItem) this.changed(changedItem);
  }
  // 进行中记到这一轮；空闲时记到最近一轮（轮后补报、/compact 后刷新），圆环和卡片用量行跟着变。
  usageUpdate(update) {
    // 不当作执行回执：上一轮迟到的用量帧不能把刚发出的新一轮误判成「已开始」。
    if (Number.isFinite(update.used) && update.used >= 0 && Number.isFinite(update.size) && update.size > 0) {
      const turn = this.active ? this.history.get(this.active.turnId) : [...this.history.values()].pop();
      if (turn) { turn.contextUsage = { used: update.used, size: update.size }; this.persist(); }
    }
    this.emit('usage', { last: { totalTokens: update.used }, modelContextWindow: update.size });
  }
  // 非文字输出块变成一条 acpContent 条目：卡片按工具行展示（图片出缩略图，资源给链接与正文预览），
  // 后续文字另起一段，顺序与原生一致。未知类型保留原块的类型名并写诊断，方便以后补渲染。
  contentItem(update) {
    const content = update.content && typeof update.content === 'object' ? update.content : { type: String(update.content) };
    const type = String(content.type || 'unknown');
    const id = this.active.turnId + ':content:' + (this.contentSeq = (this.contentSeq || 0) + 1);
    const at = Date.now();
    const MAX_DATA = 12 * 1024 * 1024, MAX_TEXT = 20000;
    let title, result;
    if (type === 'image') {
      title = '原生输出 · 图片';
      const tooLarge = typeof content.data === 'string' && content.data.length > MAX_DATA;
      result = [tooLarge ? { type: 'text', text: '图片过大（' + Math.round(content.data.length * 3 / 4 / 1048576) + ' MB），未保存到卡片' }
        : { type: 'image', mimeType: content.mimeType, ...(content.data ? { data: content.data } : {}), ...(content.uri ? { uri: content.uri } : {}) }];
    } else if (type === 'resource_link') {
      title = '资源链接 · ' + String(content.title || content.name || content.uri || '').slice(0, 120);
      result = [{ type: 'text', text: [content.uri, content.description, content.mimeType, content.size ? content.size + ' 字节' : '']
        .filter(Boolean).join('\n') }];
      if (/^image\//.test(content.mimeType || '') && content.uri) result.push({ type: 'image', mimeType: content.mimeType, uri: content.uri });
    } else if (type === 'resource') {
      const resource = content.resource || {};
      title = '资源 · ' + String(resource.uri || '').slice(0, 120);
      if (typeof resource.text === 'string') {
        result = [{ type: 'text', text: resource.text.length > MAX_TEXT ? resource.text.slice(0, MAX_TEXT) + '\n…（共 ' + resource.text.length + ' 字，卡片只保留开头）' : resource.text }];
      } else if (typeof resource.blob === 'string' && /^image\//.test(resource.mimeType || '') && resource.blob.length <= MAX_DATA) {
        result = [{ type: 'image', mimeType: resource.mimeType, data: resource.blob }];
      } else result = [{ type: 'text', text: (resource.mimeType || '二进制') + ' 资源，卡片不展开内容' }];
    } else {
      title = type === 'audio' ? '原生输出 · 音频（卡片不播放）' : '原生输出 · 未支持的类型 ' + type.slice(0, 40);
      result = [{ type: 'text', text: '这段原生输出是 ' + type + ' 类型，卡片暂不展开；会话照常继续。' }];
      const note = 'ACP 输出了卡片暂不支持的内容类型：' + type;
      this.backstage.note(this.label, note);
      this.emit('diagnostic', note);
    }
    const item = { id, type: 'acpContent', title, kind: 'other', contentType: type,
      thought: update.sessionUpdate === 'agent_thought_chunk', status: 'completed', result,
      hubStartedAt: at, hubCompletedAt: at };
    this.items.set(id, item);
    this.segment++;
    this.backstage.item(this.active.turnId, item, false);
    return item;
  }
  async request(message) {
    const p = message.params || {};
    if (p.sessionId !== this.threadId || !this.active || this.restoring) {
      return this.client.respond(message.id, null, { code: -32602, message: 'No active session turn' });
    }
    if (!['session/request_permission','elicitation/create'].includes(message.method)) {
      return this.client.respond(message.id, null, { code: -32601, message: 'Unsupported ACP client method: ' + message.method });
    }
    if (this.active.cancelling) return this.client.respond(message.id, this.cancelResponse(message));
    if (!this.active.steerHandoff) this.acknowledge();
    // Explicit user-selected full access. Real questions still need user input.
    if(this.options.permissionPolicy==='bypass' && message.method==='session/request_permission'
        && !isQuestionRequest(p)) {
      const allow=(p.options || []).find(o=>o.kind==='allow_once') || (p.options || []).find(o=>o.kind==='allow_always');
      if(!allow)throw new Error('原生权限请求没有允许选项，无法按完全权限执行');
      const active=this.active,client=this.client,epoch=this.runtime.epoch;
      return client.respond(message.id,{outcome:{outcome:'selected',optionId:allow.optionId}},null,response =>
        this.active!==active || active.cancelling || this.client!==client || this.runtime.epoch!==epoch || this.closed
          ? this.cancelResponse(message) : response);
    }
    this.apply({ type: 'request', threadId: this.threadId, request: { ...message,
      hubRequestUid: `acp-req-${this.runtime.epoch}-${++this.requestSeq}`,
      params: { ...p, threadId: this.threadId, turnId: this.active.turnId, reason: p.toolCall?.title || '原生工具请求权限' } } });
  }
  async send(text, options = {}) {
    try {
    if(this.storageError)throw new Error('ACP 历史保存失败：'+this.storageError.message);
    if(typeof text!=='string' || !text.trim())throw Object.assign(new Error('消息不能为空'),{rejected:true});
    await this.start();
    // 停止刚发出、引擎还在收尾：等这一轮落定（最多到停止期限）再发，不报「正在停止」（2026-12-03，与 Claude 一致）。
    if(this.active?.cancelling)await this.waitStopSettled();
    options={...options,attachments:options.attachments || require('./acp-attachments').imagePaths(text)};
    // 图片校验失败是内容本身的问题（重试不会变好）：标 rejected，待发箱撤下这条并退回输入框，不堵后面的话。
    try { require('./acp-attachments').validateImages(options.attachments,this.currentModel,this.capabilities); }
    catch(error){error.rejected=true;throw error;}
    if(this.closed || this.runtime.connection!=='connected')throw new Error('ACP 未连接');
    if(this.storageError)throw new Error('ACP 历史保存失败：'+this.storageError.message);
    if(this.active?.cancelling)throw new Error('正在停止，请等待原生会话确认');
    if(this.configuring || this.runtime.configurationError)throw new Error('原生配置尚未确认');
    this.releaseUnknownForNewPrompt(options.clientSubmissionId);
    if(this.runtime.submission?.status==='unknown' && !this.active)this.settleUnknownRetry(options.clientSubmissionId);
    }catch(error){error.notSent=true;throw error;}
    // 空闲时命令照原样立刻执行；回合进行中，Hub 自己回答的命令（/status、/help、/model 查询等）照样立刻答，
    // 要交给原生 Harness 的命令进同一个看得见的待发队列（输入框上方的「待发送」细条，可撤回），不再报错。
    if(text.trimStart().startsWith('/') && (!this.active || this.answersLocally(text)))return this._send(text,options);
    if(this.active && this.canSteer(text,options))return this.steer(text,options);
    return this.promptQueue.submit(text,options);
  }
  // 插话（2026-12-06）：引擎在回合进行中收到新的 session/prompt 时会当场收尾当前回合、带着上下文接着处理新话
  // （agy 实测：正在跑的命令照常跑完，不重做）。默认关，只有实测过的子类按来源打开。
  canSteer() { return false; }
  steer(text, options) {
    const old=this.active;
    old.steered=true;
    // 还在跑的工具：完成帧会晚到、落在新回合。旧卡写明去向，晚到帧按原标题在新回合里实时显示（界面只刷新当前回合）。
    for(const item of this.items.values()) if(item.type==='acpTool' && item.status==='inProgress' && item.toolCallId) {
      this.steeredTools.set(item.toolCallId,{title:item.title,kind:item.kind,rawInput:item.rawInput});
      Object.assign(item,{status:'completed',hubSteeredHandoff:true,hubCompletedAt:Date.now(),
        content:[{type:'content',content:{type:'text',text:'插话时仍在执行，结果见下一轮'}}]});
      item.result=item.content;
    }
    const turn=this.history.get(old.turnId);if(turn)turn.hubSteered=true;
    this.acknowledge(); // 原话已在引擎手里：放行旧提交的回执，不让它的调用方空等。
    let durable=false,sent;
    // 被插话截断的半成品不发回合结束事件（--watch、交卷判定等到续接回合真正完成）。
    try { this.finish(old,'completed',null,null);
      sent=this._send(text,{...options,steerFrom:old,onDurable:()=>{durable=true;options.onDurable?.();}}); }
    catch (error) { sent=Promise.reject(error); }
    // 新话没能发出（如历史写盘失败）：旧回合在引擎里还在跑而 Hub 已不再跟踪它，让引擎停下，原文退回输入框。
    return sent.catch(error=>{
      if(!durable) {
        try { this.client?.notify('session/cancel',{sessionId:this.threadId})?.catch?.(()=>{}); } catch {}
        error.notSent=true;
      }
      throw error;
    });
  }
  // 旧回合工具的晚到帧：放进当前回合，沿用原标题；不算新话的送达证据。
  steeredToolUpdate(update) {
    const seed=this.steeredTools.get(update.toolCallId);
    const ended=['completed','failed'].includes(update.status);
    if(ended)this.steeredTools.delete(update.toolCallId);
    if(!this.active) {
      // 续接回合已先结束：结果记到最近一轮（卡片当前显示的那轮）并刷新，不丢。
      // 落盘时最近一轮的条目以 this.items 为准（_persist），所以写进 this.items。
      const turn=this.history.get(this.runtime.turnId);if(!turn)return;
      const id=turn.id+':tool:'+update.toolCallId;
      let item=this.items.get(id);
      if(!item)this.items.set(id,item={id,type:'acpTool',hubStartedAt:Date.now(),hubSteeredHandoff:true,toolCallId:update.toolCallId,...seed});
      const content=Array.isArray(update.content) && update.content.length ? update.content : null;
      Object.assign(item,{status:ended ? update.status : 'inProgress',isError:update.status==='failed',
        ...(content ? {content,result:content} : {}),...(ended ? {hubCompletedAt:Date.now()} : {})});
      // sync 只按回合字段变化重写条目：已结束的回合要按条目单独落盘，重开后才在。
      turn.items=[...this.items.values()];
      try { this.historyStore()?.saveItem(turn.id,item); } catch (error) { this.storageError=error;this.emit('action-error',error.message); }
      this.contentRevision++;this.emit('items');
      return;
    }
    const id=this.active.turnId+':tool:'+update.toolCallId;
    if(!this.items.has(id))this.items.set(id,{id,type:'acpTool',hubStartedAt:Date.now(),hubSteeredHandoff:true,...seed});
    return 'continue';
  }
  // 不经原生 Harness、由 Hub 当场回答的命令（与 _send 里的本地分支一致）；子类可扩充。
  answersLocally(text) {
    const parts=String(text).trim().split(/\s+/), command=parts[0].slice(1).toLowerCase();
    if(command==='model')return parts.length===1;
    return ['new','clear','fork','resume','login','logout','quota','status','help'].includes(command);
  }
  async _send(text, options = {}) {
    if (this.storageError) throw new Error('ACP 历史保存失败，请处理存储问题后恢复：' + this.storageError.message);
    await this.start();
    options={...options,attachments:options.attachments || require('./acp-attachments').imagePaths(text)};
    require('./acp-attachments').validateImages(options.attachments,this.currentModel,this.capabilities);
    if (typeof text === 'string' && text.trimStart().startsWith('/')) {
      const command=text.trim().split(/\s+/)[0].slice(1).toLowerCase();
      if(['new','clear','fork','resume','login','logout'].includes(command)) throw new Error('请使用 Hub 会话菜单管理上下文与账号');
      if(command==='model') {
        // 回合中排队的 /model <名> 由待发队列派发：先把它移出队列，再按命令执行。
        options.beforeStart?.();
        const model=text.trim().split(/\s+/)[1];if(model)await this.configure({model});
        const commandOutput=this.modelCommandOutput();
        return {ok:true,mode:'acp-command',sendStatus:'ok',commandOutput};
      }
      if(command==='quota')return {ok:true,mode:'acp-command',sendStatus:'ok',
        commandOutput:require('./token-plan-fallback').isDeepSeekRouteProfile(this.options.profileId)
          ? '阿里云百炼 Token Plan 额度已用完，本会话临时改用 DeepSeek API（按量计费）；额度重置后发下一条消息时自动切回套餐。'
          : this.options.kind === 'deepseek-acp'
            ? '当前使用阿里云百炼 Token Plan。套餐余量见侧栏用量；用完后本会话会自动改用 DeepSeek API（需在设置里配置 DeepSeek Key）。'
            : '当前使用阿里云百炼 Token Plan。套餐余量见侧栏用量；用完后等重置，本会话不改走 API。'};
      if(command==='status' || command==='help') {
        const commandOutput=command==='status' ? `${this.options.kind} · ${this.currentModel}\n原生会话：${this.threadId}\n套餐：${this.options.profileId}`
          : '原生命令：'+(this.commands || []).map(c=>'/'+c.name+' '+(c.description || '')).join('\n');
        this.print(commandOutput+'\n');return {ok:true,mode:'acp-command',sendStatus:'ok',commandOutput};
      }
    }
    const id = options.clientSubmissionId || randomUUID();
    const digest = createHash('sha256').update(JSON.stringify([text, options.attachments || []])).digest('hex');
    if (this.receipts.has(id)) {
      const previous = this.receipts.get(id);
      if (previous.digest !== digest) throw new Error('同一提交 ID 的正文或附件已变化');
      return previous.result;
    }
    if (this.active) {
      if (this.active.id === id && this.active.digest === digest) return this.active.ack;
      throw new Error('原生 Harness 当前轮次尚未结束');
    }
    if (this.closed || this.runtime.connection !== 'connected') throw new Error('ACP 未连接');
    if(this.configuring)throw new Error('原生配置正在确认，请稍后发送');
    if(this.runtime.configurationError)throw new Error(this.runtime.configurationError);
    // 旧消息绝不重发（与 Codex prepareForNewPrompt 一致）。上面已保证 !active 且 connected。
    this.releaseUnknownForNewPrompt(id);
    if (this.runtime.submission?.status === 'unknown') this.settleUnknownRetry(id);
    if (typeof text !== 'string' || !text.trim()) throw new Error('消息不能为空');
    const prompt = [{ type: 'text', text }];
    for (const attachment of options.attachments || []) {
      if (!this.capabilities.promptCapabilities?.image || /^(deepseek-v4|deepseek-flash|glm-5\.2|qwen3\.7-max)/.test(this.currentModel)) throw new Error('当前模型或 Harness 不支持图片，未发送消息');
      if (attachment.type === 'localImage') {
        const ext = path.extname(attachment.path).toLowerCase();
        const mimeType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[ext];
        if (!mimeType) throw new Error('不支持的图片类型');
        prompt.push({ type: 'image', mimeType, data: fs.readFileSync(attachment.path).toString('base64') });
      } else if (attachment.type === 'image' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(attachment.url || '')) {
        const [header, data] = attachment.url.split(',');
        prompt.push({ type: 'image', mimeType: header.slice(5, header.indexOf(';')), data });
      } else throw new Error('不支持的 ACP 附件，未发送消息');
    }
    const turnId = randomUUID(), at = Date.now();
    const beforeRuntime=this.runtime;
    options.beforeStart?.();
    this.items = new Map([[turnId + ':user', { id: turnId + ':user', type: 'userMessage', clientId: id,
      content: [{ type: 'text', text },...(options.attachments || [])], hubStartedAt: at }]]);
    this.segment = 0;
    this.history.set(turnId, { id: turnId, status: 'inProgress', model:this.currentModel, hubStartedAt: at, items: [...this.items.values()] });
    if (options.steerFrom) { const prev = this.history.get(options.steerFrom.turnId); if (prev) prev.hubSteeredTo = turnId; }
    this.apply({ type: 'submission', submission: { id, digest, submittedAt: at, status: 'submitting' } });
    let resolve, reject;
    const ack = new Promise((yes, no) => { resolve = yes; reject = no; });
    const active = { id, digest, text, turnId, at, ack, resolve, reject,
      ...(options.steerFrom ? { steerFrom: options.steerFrom, steerHandoff: true } : {}) };
    this.active = active;
    this.apply({ type:'started',threadId:this.threadId,turn:{id:turnId},awaitingFirstUpdate:true });
    try {this.persist();}
    catch(error) {
      error.notSent=true;
      this.active=null;this.history.delete(turnId);
      this.runtime={...beforeRuntime,revision:this.runtime.revision+1,submission:{id,digest,status:'rejected',error:error.message}};
      this.emit('state',this.runtime);throw error;
    }
    this.clearBackground?.();
    options.onDurable?.();
    this.backstage.item(turnId,this.items.get(turnId+':user'),true);
    active.timer = setTimeout(() => {
      if (this.active !== active || active.accepted) return;
      const error = new Error('ACP 未在期限内返回执行证据；消息结果待核对');
      // 话可能已经在执行：标「结果不明」，界面不把原文塞回输入框诱导重发（P0-2）。
      error.unconfirmed = true;
      this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
      reject(error);
      try { this.promptQueue.hold('提交结果待核对，消息未发送');this.persist(); }
      catch (storageError) { this.client.fail(storageError); this.emit('action-error', storageError.message); }
    }, options.ackTimeoutMs || this.options.ackTimeoutMs || 60000);
    if (LT.enabled) LT.trace('acp-prompt-request', { sid: this.options.id, sinceSubmit: Date.now() - at });
    const handoff = options.steerFrom?.request;
    // 引擎先回旧回合的结束响应、再开始新回合：旧响应到了，之后的帧才算新话的。
    // 同一批 stdout 里旧响应排在新回合首帧之前，但 Promise 回调晚于帧处理：解除时补认交接期间收到的帧。
    const release = () => {
      if (!active.steerHandoff) return;
      active.steerHandoff = false;
      // 补认回执写盘失败：交给连接失败流程进入核对，不悄悄吞掉让发送永远等回执。
      try { if (active.framesDuringHandoff && this.active === active && !this.closed) this.acknowledge(); }
      catch (error) { this.client?.fail(error); this.emit('action-error', error.message); }
    };
    handoff?.then(release, release);
    active.request = this.client.request('session/prompt', { sessionId: this.threadId, prompt }, 0);
    active.request.then(result => {
      if (LT.enabled) LT.trace('acp-prompt-result', { sid: this.options.id, sinceSend: Date.now() - at, stop: result?.stopReason });
      if (this.active !== active || this.closed) return;
      active.steerHandoff = false;
      this.acknowledge();
      const status = result.stopReason === 'end_turn' ? 'completed' : result.stopReason === 'cancelled' ? 'interrupted' : 'failed';
      this.finish(active, status, status === 'failed' ? '原生执行停止：' + result.stopReason : null,result);
    }, error => {
      if (this.active !== active || this.closed) return;
      if (error.uncertain) {
        clearTimeout(active.cancelTimer);
        this.apply({ type: 'disconnect', reason: error.message });
        this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
        active.reject(error);
        clearTimeout(active.timer);
        this.persist();
      } else {
        if (!active.accepted && error.uncertain === false && !error.notSent) error.confirmedRejected = true;
        active.reject(error);
        this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'rejected', error: error.message } });
        this.finish(active, 'failed', error.message, null, error.confirmedRejected ? {
          confirmedRejected: true, clientSubmissionId: active.id, submittedAt: active.at, promptText: active.text,
        } : {});
      }
    }).catch(error => { this.client.fail(error); this.emit('action-error', error.message); });
    return ack;
  }
  modelCommandOutput() { return '当前套餐模型：' + this.currentModel; }
  finish(active, status, error, nativeResult, failure = {}) {
    if (process.env.AI_HUB_ACP_TRACE_FILE) { try { fs.appendFileSync(process.env.AI_HUB_ACP_TRACE_FILE, JSON.stringify({ at: Date.now(), finish: { text: String(active?.text || '').slice(0, 80), status, error, stopReason: nativeResult?.stopReason || null } }) + String.fromCharCode(10)); } catch {} }
    clearTimeout(active.timer);
    clearTimeout(active.cancelTimer);
    if (this.runtime.turnId !== active.turnId) this.apply({ type: 'started', threadId: this.threadId, turn: { id: active.turnId } });
    const completedAt = Date.now();
    const prevTurn = this.history.get(active.turnId) || {};
    const { hubLiveStream: _dropLiveStream, ...cleanPrevTurn } = prevTurn;
    const turn = { ...cleanPrevTurn, status, items: [...this.items.values()], hubCompletedAt: completedAt, error,
      ...acpTurnUsage(this.options, this.threadId, nativeResult, active.at, completedAt) };
    this.history.set(active.turnId, turn);
    try { this.persist(); }
    catch (storageError) {
      // Recovery must keep the unfinished turn visible; never publish completion
      // before its durable record exists.
      this.history.set(active.turnId, { ...turn, status:'inProgress', hubCompletedAt:undefined, error:undefined });
      throw storageError;
    }
    this.completed.set(active.turnId, { text: this.finalText(), status, completedAt, error });
    if (status !== 'completed') this.clearBackground?.();
    this.backstage.completed(turn,nativeResult);
    this.apply({ type: 'completed', threadId: this.threadId, turn: { id: active.turnId, status, ...(error ? { error: { message: error } } : {}) } });
    if (!active.steered) this.lifecycle(status === 'completed' ? 'turn-complete' : status === 'interrupted' ? 'turn-aborted' : 'turn-error',
      { text: this.finalText(), completedAt, finality: 'provider_final', message: error, durationMs: completedAt - active.at, ...failure });
    this.active = null;
    this.changed();
    if (LT.enabled) LT.trace('acp-finish', { sid: this.options.id, status, turnMs: Date.now() - active.at, finishMs: Date.now() - completedAt });
    if(status!=='completed')this.promptQueue.hold('上一轮未正常完成，请确认后发送');
    else this.promptQueue.schedule();
  }
  finalText() { return this.blocks().map(block => block.text).join('\n\n'); }
  async readOutcome(turnId) {
    if (!turnId) return null;
    const requestedTurnId = turnId;
    let turn = this.history.get(turnId);
    // 被插话截断的回合不是最终结果：跟到续接回合，续接回合没结束就算还在进行。
    for (let hops = 0; turn?.hubSteered && hops < 50; hops++) {
      if (!turn.hubSteeredTo) return null;
      turnId = turn.hubSteeredTo; turn = this.history.get(turnId);
    }
    const result = this.completed.get(turnId) || (turn && TERMINAL.has(turn.status) ? {
      text: (turn.items || []).filter(i=>i.type==='agentMessage' && !i.hubSynthetic).map(i=>i.text || '').join('\n\n'),
      status: turn.status, completedAt: turn.hubCompletedAt, error: turn.error,
    } : null);
    if (!result) return null;
    // 保留调用方派发时的回合 ID（群聊按它匹配），实际完成的续接回合另给 completedTurnId。
    return {hubSessionId:this.options.id,threadId:this.threadId,turnId:requestedTurnId,
      ...(requestedTurnId !== turnId ? { completedTurnId:turnId } : {}),signalSource:BACKEND,
      ...result,abortedAt:result.completedAt,message:result.error,errorInfo:result.error,finality:'provider_final'};
  }
  blocks() { return [...this.items.values()].filter(item => item.type === 'agentMessage' && !item.hubSynthetic).map(item => ({
    type: 'text', text: item.text, id: item.id, itemId: item.id, threadId: this.threadId,
    turnId: this.active?.turnId || this.runtime.turnId, phase: 'message', ts: item.hubStartedAt })); }
  readTranscript(options = {}) {
    const limit = Number.isFinite(options.limit) ? Math.trunc(options.limit) : options.limit;
    if (limit === 0) return [];
    let turns = options.turnId ? [this.history.get(options.turnId)].filter(Boolean)
      : options.latestTurn ? [...this.history.values()].slice(-1) : [...this.history.values()];
    // Each ACP turn has at least its user card. Select candidate turns before
    // converting large tool histories; slicing cards afterwards is too late.
    if(Number.isFinite(limit) && limit>0) turns = options.fromTail===false
      ? turns.slice(0,limit) : turns.slice(-limit);
    const cards = require('./codex-native-transcript').nativeTranscriptTurns(this.threadId,
      turns.map(turn => turn.id === this.active?.turnId ? { ...turn, items: [...this.items.values()] } : turn))
      .map(card => ({ ...card, source: BACKEND, kind: this.options.kind,
        ...(card.role==='assistant' ? (()=>{
          const turn=this.history.get(card.providerTurnId),context=turn?.contextUsage;
          return {...(turn?.model ? {model:turn.model}:{}),...(context ? {usage:{...card.usage,context_tokens:context.used,context_window:context.size}}:{}),
            ...(card.providerTurnId===this.active?.turnId && !card.nativeOutcome ? this.liveCard(card) : {})};
        })():{}),
        ...(card.toolCalls ? {toolCalls:card.toolCalls.map(tool=>({
          ...(options.toolPreviews && ['acpTool','acpContent'].includes(tool.input.type)
            ? require('./acp-tool-preview').toolPreview(tool,{hubSessionId:this.options.id,threadId:this.threadId,turnId:card.providerTurnId}) : tool),
          name:tool.input.title || (tool.input.type==='acpPlan' ? '执行计划' : tool.input.kind || tool.name)}))} : {}) }));
    if (!Number.isFinite(limit) || limit < 0 || cards.length <= limit) return cards;
    if (options.fromTail === false) {
      const last = cards[limit - 1];
      const nextTurn = cards.findIndex((card, index) => index >= limit && card.displayTurnKey !== last.displayTurnKey);
      return nextTurn < 0 ? cards : cards.slice(0, nextTurn);
    }
    let first = cards.length - limit;
    while (first > 0 && cards[first - 1].displayTurnKey === cards[first].displayTurnKey) first--;
    return cards.slice(first);
  }
  // 进行中这一轮的流式字段（与 Claude 投影同一个构造函数，见 20261202-流式字段约定.md v0.2）：思考末尾一段只在
  // liveStream==='thinking' 时给；ACP 中途不报输出用量，token 按字数估（liveOutputTokensEstimated）。
  // 正在流的那条思考 / 正文进展行标 streaming，卡片把它放进思考框或打字机，不重复进时间线。
  liveCard(card) {
    const items = [...this.items.values()], stream = card.liveStream || null;
    const parts = [];
    for (const item of items) {
      if (item.type === 'agentMessage' || item.type === 'reasoning') parts.push(item.text || '');
      else if (item.type === 'acpTool' && item.rawInput != null) parts.push(typeof item.rawInput === 'string' ? item.rawInput : JSON.stringify(item.rawInput));
    }
    const thought = stream === 'thinking' ? items.findLast(item => item.type === 'reasoning') : null;
    const flowing = stream === 'thinking' ? thought : stream === 'text' ? items.findLast(item => item.type === 'agentMessage') : null;
    return { ...require('./stream-live-fields').liveStreamFields({ outputParts: parts,
        thinkingText: thought ? thought.text || '' : null, thinkingStartedAt: thought?.hubStartedAt ?? null }),
      ...(flowing && Array.isArray(card.displayMessages) ? { displayMessages: card.displayMessages.map(m =>
        m.itemId === flowing.id ? { ...m, streaming: true } : m) } : {}) };
  }
  // 交接鲁棒化（2026-12-02）：只看、不连。交接中 / 进程没起来 / 连接失败时，卡片照样显示最后已知的历史：
  // 内存里有就用内存；还没加载过就只读一次本地历史库（不启动进程、不改会话状态）。
  peekTranscript(options = {}) {
    if (this.history.size) return this.readTranscript(options);
    let saved = null;
    try { saved = this.historyStore()?.read(); } catch { saved = null; }
    if (!saved?.turns?.length) return [];
    const real = this.history;
    this.history = new Map(saved.turns.map(turn => [turn.id, turn]));
    try { return this.readTranscript(options); } finally { this.history = real; }
  }
  readToolResult({threadId,turnId,itemId}) {
    if(threadId!==this.threadId)throw new Error('工具详情不属于当前原生会话');
    const item=turnId===this.active?.turnId ? this.items.get(itemId)
      : this.history.get(turnId)?.items.find(item=>item.id===itemId);
    if(!item || !['acpTool','acpContent'].includes(item.type))throw new Error('工具详情不存在，请重新载入会话');
    const result=item.result ?? item.content ?? item.error;
    return typeof result==='string' ? result : result==null ? '' : JSON.stringify(result,null,2);
  }
  async reply(requestId, result, epoch, requestUid = null) {
    if (epoch !== this.runtime.epoch || this.runtime.connection !== 'connected') throw new Error('ACP 权限来自旧连接');
    const request = this.runtime.requests.find(r => r.id === requestId);
    if (!request || request.params.turnId !== this.active?.turnId || this.active.cancelling) throw new Error('ACP 权限请求已失效');
    if (requestUid != null && request.hubRequestUid !== requestUid) throw new Error('ACP 权限请求已失效：已换成新请求');
    const active = this.active, client = this.client;
    let revoked = false;
    const respond = async response => {
      await client.respond(requestId, response, null, value => {
        revoked = this.active !== active || active.cancelling || this.runtime.epoch !== epoch || this.closed;
        return revoked ? this.cancelResponse(request) : value;
      });
      if (revoked) throw new Error('ACP 权限请求已失效：轮次已停止');
    };
    if (request.method === 'elicitation/create') {
      const response = require('./acp-elicitation').validateElicitation(result, request.params.requestedSchema);
      await respond(response);
      this.apply({ type: 'resolved', threadId: this.threadId, requestId });
      return { ok: true };
    }
    const outcome = result?.outcome;
    if (!outcome || (outcome.outcome !== 'cancelled' && !(outcome.outcome === 'selected'
      && request.params.options?.some(option => option.optionId === outcome.optionId)))) throw new Error('ACP 权限选择无效');
    const questions = this.options.kind === 'qwen' && request.params.toolCall?._meta?.qwenQuestions;
    let answers;
    if (questions && outcome.outcome === 'selected' && request.params.options.find(o=>o.optionId===outcome.optionId)?.kind.startsWith('allow')) {
      answers = result.answers;
      if (!answers || questions.some((q,index)=>typeof answers[String(index)]!=='string' || !answers[String(index)].trim())) throw new Error('请填写每个问题的回答');
      if (Object.keys(answers).some(key=>!/^\d+$/.test(key) || Number(key)>=questions.length)) throw new Error('未知提问字段');
    }
    await respond({ outcome, ...(answers ? {answers} : {}) });
    this.apply({ type: 'resolved', threadId: this.threadId, requestId });
    return { ok: true };
  }
  cancelResponse(request) {
    return request.method === 'elicitation/create' ? { action:'cancel' } : { outcome:{ outcome:'cancelled' } };
  }
  waitStopSettled() {
    const active = this.active;
    if (!active?.cancelling) return Promise.resolve();
    const limit = Math.max(1, (Number(this.runtime.cancellation?.deadlineAt) || Date.now() + 15000) - Date.now()) + 50;
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); this.off('state', check); resolve(); };
      const check = () => { if (this.active !== active || this.closed) done(); };
      const timer = setTimeout(done, limit);
      timer.unref?.();
      this.on('state', check);
    });
  }
  async interrupt({ userStop = false } = {}) {
    if (!this.active || this.runtime.connection !== 'connected') throw new Error('没有可确认的 ACP 活跃轮次');
    const active = this.active, client = this.client;
    if (active.cancelling) return { ok:true, pending:true };
    const requests = [...this.runtime.requests];
    // Fence both incoming requests and approvals already queued for writing
    // before any await or state callback can yield control to another action.
    active.cancelling = true;
    this.clearBackground?.();
    clearTimeout(active.timer);
    const timeoutMs = this.options.cancelTimeoutMs || 15000;
    active.cancelTimer = setTimeout(() => {
      if (this.active !== active || this.client !== client || this.closed) return;
      // 用户要的就是停：这次强杀是预期内的，宿主据此重连但不计入自动降级终端的失败次数（P0-2）。
      this._stopTimeoutAt = Date.now();
      client.fail(new Error('ACP 停止未在期限内得到确认；结果未知，请核对原生记录，不会自动重发'));
    }, timeoutMs);
    this.apply({ type:'cancelling', threadId:this.threadId, turnId:active.turnId, deadlineAt:Date.now() + timeoutMs });
    // 用户点停止（2026-12-03 f45b04a8 定，与 Claude 一致）：点停止之前排着的话撤回、原文按顺序放回输入框；
    // 其他停止（内部调用）仍按原样保留待确认。点停止之后才发的话不在队列里（send 等停稳后再发）。
    if (userStop && this.promptQueue.records.length) {
      const { splitHubEnvelopes } = require('./synthetic-user-filter');
      const records = this.promptQueue.records;
      const texts = records.map(record => {
        const raw = String(record.text || '');
        let clean = raw;
        try { clean = splitHubEnvelopes(raw).text ?? raw; } catch {}
        return String(clean).trim();
      }).filter(Boolean);
      this.promptQueue.records = [];
      try { this.promptQueue.save(); }
      catch (error) { this.promptQueue.records = records; throw error; }
      for (const record of records) this.emit('submission-queue', 'withdrawn', record.id);
      if (texts.length) this.runtime = { ...this.runtime, returnedToInput: { at: Date.now(), texts }, revision: this.runtime.revision + 1 };
      this.emit('state', this.runtime);
    } else this.promptQueue.hold('已停止，待发送消息保留供你确认');
    this.persist();
    try {
      const cancel = client.notify('session/cancel', { sessionId:this.threadId });
      // An already queued reply owns its incoming ID and has a write-time
      // revocation guard. Do not send a duplicate response for that ID.
      const replies = requests.filter(request => client.incoming.has(request.id))
        .map(request => client.respond(request.id, this.cancelResponse(request)));
      await Promise.all([cancel, ...replies]);
    } catch (error) { client.fail(error); throw error; }
    return { ok: true, pending: true };
  }
  async configure({ model, effort, configId, value:configValue }, starting = false) {
    if (!starting) await this.start();
    if(model && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(model))throw new Error('套餐 profile 不允许切到其他供应商命名空间');
    if (this.active) throw new Error('请等待当前轮次结束后修改模型');
    if(this.configuring)throw new Error('正在确认上一项配置');
    this.configuring=true;
    try {
    if(configId) {
      const option=this.configOptions.find(o=>o.id===configId && ['mode','thought_level'].includes(o.category));
      const choice=option?.options?.flatMap(o=>o.options || [o]).find(o=>o.value===configValue);
      if(!choice)throw new Error('原生配置选项已失效');
      if(!(starting && option.currentValue===configValue)) {
        const result=await this.client.request('session/set_config_option',{sessionId:this.threadId,configId,value:configValue});
        if(result.configOptions?.find(o=>o.id===configId)?.currentValue!==configValue)throw new Error('原生 Harness 未确认设置');
        this.configOptions=result.configOptions;
      }
    }
    for (const [category, value] of [['model', model], ['thought_level', effort]]) {
      if (!value) continue;
      const option = this.configOptions.find(o => o.category === category || o.id === (category === 'thought_level' ? 'reasoning_effort' : category));
      if (option) {
        const flat = (option.options || []).flatMap(o => o.options || [o]);
        const choice = flat.find(o => o.value === value || (category === 'model' && (
          (this.options.kind === 'qwen' && o.name === value)
          || (this.options.kind === 'glm' && o.value === 'hub-token-plan\\' + value)
          || (this.options.kind === 'deepseek-acp' && o.value === JSON.stringify(['bailian-tpp', value])))));
        if (!choice) throw new Error('Harness 未提供配置值：' + value);
        const response = await this.client.request('session/set_config_option', { sessionId: this.threadId, configId: option.id, value: choice.value });
        const confirmed = response.configOptions?.find(o => o.id === option.id);
        if (confirmed?.currentValue !== choice.value) throw new Error('Harness 未确认配置变更：' + value);
        this.configOptions = response.configOptions;
      } else if (category === 'model' && this.models?.currentModelId === value) {
        // Older ACP model capability already reports the requested model.
      } else if (category === 'model' && this.models?.availableModels?.some(m => m.modelId === value)) {
        await this.client.request('session/set_model', { sessionId: this.threadId, modelId: value });
      } else throw new Error('Harness 未声明可确认的配置：' + category);
      if (category === 'model') this.currentModel = value;
      if (category === 'thought_level') this.currentEffort = value;
    }
    this.currentEffort=this.configOptions.find(o=>o.category==='thought_level')?.currentValue || null;
    if(!this.bootstrapping)this.emit('bound', { threadId: this.threadId, model: this.currentModel, configOptions: this.configOptions });
    if(!starting || this.runtime.configurationError)this.apply({type:'configuration',error:null});
    if(!starting)this.persist();
    return { ok: true, modelId:this.currentModel,displayName:this.currentModel,effort:this.currentEffort || null,appliesOn:'next-turn' };
    } catch(error) {
      if(error.uncertain)this.apply({type:'configuration',error:'原生配置结果不明，请重新连接核对后再发送'});
      throw error;
    } finally {this.configuring=false;}
  }
  async idle(timeoutMs = 0, signal) {
    await this.start();
    if (this.runtime.connection !== 'connected') throw new Error('ACP 连接异常');
    if (!this.active && this.runtime.submission?.status !== 'unknown') return;
    return new Promise((resolve, reject) => {
      let timer;
      const clean = () => { clearTimeout(timer); this.off('state', changed); signal?.removeEventListener('abort', abort); };
      const abort = () => { clean(); reject(signal.reason); };
      const changed = r => {
        if (r.connection !== 'connected') { clean(); reject(new Error('ACP 连接异常')); }
        else if (TERMINAL.has(r.state)) { clean(); resolve(); }
      };
      this.on('state', changed);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      if (timeoutMs) timer = setTimeout(() => { clean(); reject(new Error('ACP 尚未确认结束')); }, timeoutMs);
    });
  }
  async reconcile() { if (this.runtime.connection !== 'connected') throw new Error('ACP 需恢复连接'); return this.runtime; }
  async fork() {
    await this.start();
    if(this.active || this.runtime.connection!=='connected' || this.runtime.submission?.status==='unknown')throw new Error('请先确认当前轮次结束再分叉');
    let result;
    if(this.options.kind==='qwen') result=await this.client.request('qwen/control/session/branch',{sessionId:this.threadId});
    else if(this.capabilities.sessionCapabilities?.fork) result=await this.client.request('session/fork',{sessionId:this.threadId,cwd:this.options.cwd,modelId:this.currentModel,
      ...(this.options.kind==='glm'?{target:{kind:'turn',turnIndex:Math.max(0,this.history.size-1)}}:{})});
    else throw new Error('当前原生 Harness 不支持分叉');
    const sessionId=result.sessionId || result.newSessionId || result.forkedSessionId;
    if(!sessionId || sessionId===this.threadId)throw new Error('原生分叉未返回独立会话');
    this.persist();
    return {sessionId,home:this.options.home,history:[...this.history.values()]};
  }
  async reconnect() {
    if (this.active && this.runtime.connection === 'connected') throw new Error('当前 ACP 仍在执行，不重复启动');
    this.promptQueue.hold('连接已恢复，请确认后发送');
    this.persist();
    this.client?.close();
    this.client = null;
    this.runtime = { ...createNativeRuntime(this.runtime.epoch + 1), submission: this.runtime.submission };
    this.active = null;
    this.options.resumeId = this.threadId;
    this.ready = null;
    return this.start();
  }
  // 新消息到来时的统一核对入口（直接发送、待发箱、群聊、队列放行共用）：只在已连接、没有在跑的回合时生效，
  // 只把旧回执记为 reviewed，不重发旧正文。返回是否做了核对。
  // newId 与旧回执同一个提交 ID（同一条消息的重试）时不放行，仍按「结果不明、不自动重发」处理。
  // 放行时给旧 ID 落一条持久回执「结果不明 · 已核对 · 未重发」，之后用同 ID 重试只会拿回这条回执，不会再发一遍。
  releaseUnknownForNewPrompt(newId = null) {
    const sub = this.runtime.submission;
    if (sub?.status !== 'unknown' || !sub.id || this.active || this.closed || this.runtime.connection !== 'connected') return false;
    if (newId && newId === sub.id) return false;
    this.reviewUnknownSubmission(sub.id, this.runtime.epoch);
    return true;
  }
  // 同一条结果不明的旧消息被重投（如重连后待发箱队首）：就地核对并落防重发回执，按「内容被拒收」结算——
  // 待发箱跳过这一条（不退回输入框），继续投后面的新消息；旧消息绝不重发。
  settleUnknownRetry(id) {
    const sub = this.runtime.submission;
    if (sub?.status === 'unknown' && sub.id === id && !this.active && this.runtime.connection === 'connected') this.reviewUnknownSubmission(sub.id, this.runtime.epoch);
    // 复核第 5 轮：旧消息可能已执行，不能当「明确未发出」退回输入框（会混进新草稿、换新 ID 再发）；单独结算 unknownSettled。
    throw Object.assign(new Error('这条消息上次结果不明，已核对，不会自动重发'), { notSent: true, unknownSettled: true });
  }
  reviewUnknownSubmission(id, epoch) {
    if (this.active || this.runtime.connection !== 'connected' || this.runtime.epoch !== epoch
        || this.runtime.submission?.id !== id || this.runtime.submission?.status !== 'unknown') throw new Error('先恢复并核对原生会话');
    const sub = this.runtime.submission;
    // 所有核对入口（卡片发话、待发箱、队列、按钮）共用：核对状态与防重发回执一起落盘，之后同 ID 重试只拿回这条回执。
    if (sub.digest && !this.receipts.has(sub.id)) this.receipts.set(sub.id, { digest: sub.digest, result: { ok: false, sendStatus: 'unknown',
      resent: false, clientSubmissionId: sub.id, message: '这条消息当时结果不明，已核对，不会重发' } });
    this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'reviewed' } });
    this.persist();
    return { ok: true, resent: false };
  }
  write(data) {
    if (data === '\x03') this.interrupt().catch(error => this.emit('action-error',error.message));
    else this.emit('action-error','ACP 不接收终端按键，请使用 Hub 提交入口');
  }
  kill() {
    if (this.closed) return;
    try { this.promptQueue.hold('会话已关闭，消息未发送');this.persist(); }
    finally {
      this.closed = true;
      this.clearBackground?.();
      if (this.active) { clearTimeout(this.active.timer); clearTimeout(this.active.cancelTimer); this.active.reject(new Error('ACP 会话已关闭')); }
      this.client?.close();
      clearImmediate(this.promptQueue.scheduled);
      this.backstage.close();
      this._historyStore?.close();
      this._historyStore = null;
      this.emit('exit', { exitCode: 0 });
    }
  }
}
module.exports = { AcpSession, BACKEND, acpTurnUsage, isAuthError, isQuestionRequest };
