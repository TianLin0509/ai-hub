'use strict';
// 两边共用 ~/.gemini/antigravity-cli/conversations/<id>.db，所以 ACP 的 sessionId 就是 geminiChatId。
// 2026-11-29 实测（研究报告 m3）：
// - `agy acp` 没有 --model/--mode/--settings，模型、思考档、模式都经 session/set_config_option 设；
// - session/load 之后模型回到默认（gemini-4-neon-high），每次加载都要按会话保存的模型重设；
// - 配置里的模型是「基础型号 + 思考档」两项（gemini-3.8-flash + low），Hub 与 `agy models` 用的是合写 id；
// - 终端接手写过的轮次只存在 agy 自己的会话里，加载时经 user_message_chunk / agent_message_chunk 回放，
//   Hub 的显示历史据此补齐，卡片上才能看到终端里聊过的话。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { AcpSession } = require('./acp-session');
const { splitHubEnvelopes } = require('./synthetic-user-filter');
const agy = require('./antigravity-config');
const LT = require('./latency-trace'); // HUB_LATENCY_TRACE=1 才打点（默认关，零开销）

const KIND = 'gemini';
// 卡片旁的权限档：bypass = 全自动（默认，与终端版一致）；其余四档是 agy 自己的模式，权限请求在卡片里批。
const PERMISSION_CHOICES = ['bypass', 'default', 'accept-edits', 'auto', 'plan'];
// Hub 接受的思考档（与终端版 launchArgs 一致）；max 在 agy 里是 xhigh、minimal 是 low，按 agy 实时声明的档位映射（splitAgyModel）。
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// 2026-11-30 生产实测：`agy acp` 的 session/new 冷启动正常 25 秒（loadCodeAssist + fetchAvailableModels + 建轨迹），
// 专线抖动时超过 30 秒；session/load 约 15 秒。AcpClient 默认 30 秒会把正常启动判超时杀掉，这里放宽到 90 秒。
const ACP_REQUEST_TIMEOUT_MS = 90000;
function requestTimeoutMs(opts, env) {
  for (const value of [opts?.acpRequestTimeoutMs, env?.AI_HUB_AGY_ACP_TIMEOUT_MS, process.env.AI_HUB_AGY_ACP_TIMEOUT_MS]) {
    if (Number(value) > 0) return Number(value);
  }
  return ACP_REQUEST_TIMEOUT_MS;
}
// 提交后等「执行证据」（第一条回放或回答）的期限。agy 冷启动首回合模型首包实测 86–88 秒（m10 真实回归 10 次里 2 次，
// 2026-12-02），通用的 60 秒会在消息其实已送达时报「发送失败、原文放回」，用户照做就重复执行。
// 这段时间里回合已标为进行中，状态行照常走秒，停止键可用；真超过 240 秒才落到「结果待核对」。
const ACP_ACK_TIMEOUT_MS = 240000;
function ackTimeoutMs(opts, env) {
  for (const value of [opts?.acpAckTimeoutMs, env?.AI_HUB_AGY_ACK_TIMEOUT_MS, process.env.AI_HUB_AGY_ACK_TIMEOUT_MS]) {
    if (Number(value) > 0) return Number(value);
  }
  return ACP_ACK_TIMEOUT_MS;
}
const norm = text => String(text || '').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
const replayText = text => norm(splitHubEnvelopes(String(text || '')).text);
const flat = option => (option?.options || []).flatMap(o => o.options || [o]).map(o => o.value);

// Hub 合写 id → ACP 配置两项。gpt-oss-120b-medium 这类本身就是配置值的，原样用。
// 显式思考档只在型号没有自带档位时生效（与终端 launchArgs 的规则一致）；max 映射到 agy 的 xhigh。
function splitAgyModel(model, effort, configOptions = []) {
  const modelOption = configOptions.find(o => o.category === 'model');
  const thought = configOptions.find(o => o.category === 'thought_level');
  const models = flat(modelOption), levels = flat(thought);
  const pick = value => {
    if (!value) return undefined;
    const v = String(value).toLowerCase();
    if (levels.includes(v)) return v;
    if (v === 'max' && levels.includes('xhigh')) return 'xhigh';
    if (v === 'minimal' && levels.includes('low')) return 'low';
    throw new Error('Antigravity 未提供思考档：' + value);
  };
  if (models.includes(model)) return { base: model, effort: agy.EFFORT_SUFFIX.test(model) ? undefined : pick(effort) };
  const parsed = agy.parseModelEffort(model);
  if (parsed.effort && models.includes(parsed.base)) return { base: parsed.base, effort: pick(parsed.effort) };
  throw new Error('Antigravity 结构化通道未提供该模型：' + model);
}
// agy 当前生效的模型（配置两项合写回 Hub id）：gemini-4-neon + high → gemini-4-neon-high；型号本身带档位的原样用。
function liveAgyModel(configOptions = [], models = null) {
  const base = configOptions.find(o => o.category === 'model')?.currentValue || models?.currentModelId || null;
  if (!base) return null;
  const level = configOptions.find(o => o.category === 'thought_level')?.currentValue;
  return { base, id: level && !agy.EFFORT_SUFFIX.test(base) ? base + '-' + level : base };
}

// 加载回放 → 轮次：每条 user_message_chunk 开一轮，之后的回答、思考、工具都归这一轮。
function replayTurns(updates) {
  const turns = [];
  let turn = null, lastKind = null;
  for (const update of updates) {
    const kind = update?.sessionUpdate;
    const text = update?.content?.type === 'text' ? update.content.text : '';
    if (kind === 'user_message_chunk') {
      // agy 1.5.14 每条用户消息回放成一个块；回放偶尔缺一轮回答，两句用户原话相邻也必须分成两轮。
      // 只有带同一 messageId 的块才是同一条消息的续块。
      const id = update.messageId || null;
      if (!turn || lastKind !== 'user' || !id || turn.userMessageId !== id)
        turns.push(turn = { user: '', agent: '', thought: '', tools: new Map(), userMessageId: id });
      turn.user += text;
    } else if (turn && kind === 'agent_message_chunk') turn.agent += text;
    else if (turn && kind === 'agent_thought_chunk') turn.thought += text;
    else if (turn && (kind === 'tool_call' || kind === 'tool_call_update') && update.toolCallId) {
      turn.tools.set(update.toolCallId, { ...(turn.tools.get(update.toolCallId) || {}), ...update });
    }
    if (kind === 'user_message_chunk') lastKind = 'user';
    else if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)) lastKind = 'agent';
  }
  return turns;
}

// Hub 历史里已有的轮次按用户原话顺序匹配回放；匹配不上的回放轮次（终端里写的）按回放顺序补到末尾。
function missingReplayTurns(historyTurns, replay) {
  const known = historyTurns.map(turn => norm((turn.items || []).find(i => i.type === 'userMessage')?.content
    ?.filter(c => c.type === 'text').map(c => c.text).join('\n')));
  const used = new Set();
  let cursor = 0;
  for (const text of known) {
    if (!text) continue;
    const at = replay.findIndex((turn, index) => index >= cursor && !used.has(index) && norm(turn.user) === text);
    if (at >= 0) { used.add(at); cursor = at + 1; }
  }
  return replay.map((turn, index) => ({ turn, index })).filter(({ index, turn }) => !used.has(index) && norm(turn.user));
}
// 比对持久化历史与回放：未匹配的回放轮次新增；已匹配且来源是 native-replay 的允许原地单调续补
// （如上次重连前只落了用户原话或半截工具结果，本次补回完整内容），普通 Hub 轮次绝不覆盖。
function reconcileReplayTurns(historyTurns, replay) {
  const used = new Set();
  const updates = [];
  let cursor = 0;
  for (const h of historyTurns) {
    const text = replayText((h.items || []).find(i => i.type === 'userMessage')?.content
      ?.filter(c => c.type === 'text').map(c => c.text).join('\n'));
    if (!text) continue;
    const at = replay.findIndex((turn, index) => index >= cursor && !used.has(index) && replayText(turn.user) === text);
    if (at >= 0) {
      used.add(at); cursor = at + 1;
      if (h.hubSource === 'native-replay') updates.push({ turn: replay[at], index: at, existingId: h.id });
    }
  }
  const additions = replay.map((turn, index) => ({ turn, index, existingId: null }))
    .filter(({ index, turn }) => !used.has(index) && replayText(turn.user));
  return [...updates, ...additions];
}
function toolContentTextLen(v) {
  if (v === undefined || v === null) return 0;
  if (typeof v === 'string') return v.length;
  if (Array.isArray(v)) return v.reduce((n, x) => n + toolContentTextLen(x), 0);
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text.length;
    if (v.content !== undefined) return toolContentTextLen(v.content);
    return JSON.stringify(v).length;
  }
  return String(v).length;
}
function toolTextLen(item) {
  if (!item) return 0;
  return toolContentTextLen(item.result !== undefined ? item.result : item.content);
}
function isTerminalToolStatus(status) {
  return status === 'completed' || status === 'failed';
}
function mergeToolItem(existing, incoming, id, turnAt) {
  const nextStatus = isTerminalToolStatus(incoming.status) ? incoming.status : 'unknown';
  const nextItem = {
    ...incoming, id: id + ':tool:' + incoming.toolCallId, type: 'acpTool',
    status: nextStatus, result: incoming.content, hubStartedAt: turnAt,
  };
  if (!existing) return nextItem;
  // 按同一工具项单调合并：保留已有的更完整工具结果与终态，绝不被截断回放覆盖。
  const keepResult = toolTextLen(existing) > toolTextLen(nextItem);
  const keepStatus = isTerminalToolStatus(existing.status) && !isTerminalToolStatus(nextItem.status);
  return {
    ...existing, ...nextItem, id: existing.id, hubStartedAt: existing.hubStartedAt || turnAt,
    status: keepStatus ? existing.status : nextItem.status,
    result: keepResult ? existing.result : nextItem.result,
    content: keepResult ? (existing.content !== undefined ? existing.content : existing.result) : nextItem.content,
  };
}
const DISK_TOOL_ID = /^agy-\d+-(?:tool-\d+|result)$/;
const MIN_VALID_TS = Date.UTC(2000, 0, 1);
function validTs(v) {
  return Number.isFinite(v) && v >= MIN_VALID_TS ? v : 0;
}
// 跨命名空间无法按 id 逐一配对：仅当已有工具全无终态且无任何已存输出（例如 ACP 只回放了未完成的 in_progress），
// 且新来源条数不少并带来了终态或输出时，才整组替换为新来源；一旦已有任一终态或已存输出一律不动（不重复、绝不截断、不受两源顺序影响）。
function canUpgradeIncompleteToolList(prev, next) {
  if (!prev.length || next.length < prev.length) return false;
  if (prev.some(t => isTerminalToolStatus(t.status) || toolTextLen(t) > 0)) return false;
  return next.some(t => isTerminalToolStatus(t.status) || toolTextLen(t) > 0);
}
function mergeReplayTurnItems(existing, turn, id, turnAt, { fromDisk = false, forceTs = false } = {}) {
  const prev = existing?.items || [];
  const prevUser = prev.find(i => i.type === 'userMessage');
  const prevThought = prev.find(i => i.type === 'reasoning');
  const prevAgent = prev.find(i => i.type === 'agentMessage');
  const prevTools = prev.filter(i => i.type === 'acpTool');
  const pickTs = v => (forceTs ? turnAt : (validTs(v) || turnAt));
  const userText = (prevUser?.content?.[0]?.text || '').length >= turn.user.length ? (prevUser?.content?.[0]?.text || turn.user) : turn.user;
  const items = [{ id: prevUser?.id || (id + ':user'), type: 'userMessage', content: [{ type: 'text', text: userText }], hubStartedAt: pickTs(prevUser?.hubStartedAt) }];
  const thoughtText = (prevThought?.text || '').length >= turn.thought.length ? (prevThought?.text || '') : turn.thought;
  if (thoughtText) items.push({ id: prevThought?.id || (id + ':thought'), type: 'reasoning', text: thoughtText, summary: [thoughtText], hubStartedAt: pickTs(prevThought?.hubStartedAt) });
  // 对称命名空间隔离：磁盘合成工具 id（agy-N-tool-i / agy-N-result）与 ACP 原生 toolCallId 不同源时不混并；
  // 仅当已有工具全未完成且无任何输出、而新来源条数不少并带来终态或输出时整组替换（不重复、不截断、不受顺序影响）。
  const crossNamespace = prevTools.length > 0 && prevTools.some(t => DISK_TOOL_ID.test(String(t.toolCallId || '')) !== fromDisk);
  let finalTools;
  if (crossNamespace) {
    const incomingTools = [...turn.tools.values()].map(tool => mergeToolItem(null, tool, id, turnAt));
    finalTools = incomingTools.length && canUpgradeIncompleteToolList(prevTools, incomingTools) ? incomingTools : prevTools;
  } else {
    const mergedTools = new Map(prevTools.map(t => [String(t.toolCallId || t.id), t]));
    for (const tool of turn.tools.values()) {
      const key = String(tool.toolCallId);
      mergedTools.set(key, mergeToolItem(mergedTools.get(key), tool, id, turnAt));
    }
    finalTools = [...mergedTools.values()];
  }
  for (const t of finalTools) items.push(forceTs || !validTs(t.hubStartedAt) ? { ...t, hubStartedAt: pickTs(t.hubStartedAt) } : t);
  const agentText = (prevAgent?.text || '').length >= turn.agent.length ? (prevAgent?.text || '') : turn.agent;
  if (agentText) items.push({ id: prevAgent?.id || (id + ':message'), type: 'agentMessage', text: agentText, hubStartedAt: pickTs(prevAgent?.hubStartedAt), hubCompletedAt: pickTs(prevAgent?.hubCompletedAt) });
  return items;
}
// 独立的磁盘回放源：终端退出前 agy 已把完整对话落到 brain/<id>/.system_generated/logs/transcript[_full].jsonl，
// 与 ACP stdio 异步回放彻底解耦；即便 session/load 后台回放 goroutine 晚到（P5 第 2 轮实测晚 591 ms），启动阶段也能当场补全。
function diskReplayTurns(env, id) {
  if (!id || !agy.UUID.test(String(id))) return [];
  const logs = path.join(agy.configRoot(env || process.env), 'brain', String(id), '.system_generated', 'logs');
  const file = ['transcript_full.jsonl', 'transcript.jsonl'].map(n => path.join(logs, n)).find(p => fs.existsSync(p));
  if (!file) return [];
  const parsed = require('./antigravity-transcript-parser').parseAntigravityTranscriptToTurns(file, { expectedSessionId: String(id) });
  const turns = [];
  let cur = null;
  for (const row of parsed) {
    if (row.role === 'user') {
      const user = String(row.rawUserText || row.text || '');
      if (!norm(user)) { cur = null; continue; }
      const startedAt = Number.isFinite(row.ts) && row.ts > 0 ? row.ts : 0;
      turns.push(cur = { user, agent: '', thought: '', tools: new Map(), userMessageId: null, startedAt, completedAt: 0, usage: null, model: null });
    } else if (cur && row.role === 'assistant') {
      if (row.thinking) cur.thought = cur.thought ? cur.thought + '\n' + row.thinking : row.thinking;
      if (row.text) cur.agent = cur.agent ? cur.agent + '\n' + row.text : row.text;
      if (row.model && !cur.model) cur.model = row.model;
      if (row.usage && typeof row.usage === 'object') cur.usage = row.usage;
      const rowEnd = Number.isFinite(row.tsEnd) && row.tsEnd > 0 ? row.tsEnd
        : (Number.isFinite(row.ts) && row.ts > 0 ? row.ts : 0);
      if (rowEnd > cur.completedAt) cur.completedAt = rowEnd;
      for (const tc of row.toolCalls || []) {
        if (!tc?.id) continue;
        cur.tools.set(String(tc.id), {
          toolCallId: String(tc.id), title: tc.name || 'tool', rawInput: tc.input,
          status: tc.status || 'completed',
          ...(Number.isFinite(tc.durationMs) ? { durationMs: tc.durationMs } : {}),
          ...(tc.output !== undefined ? { content: tc.output } : {}),
        });
      }
    }
  }
  return turns;
}

// 独立的运行方式标识（设计修订 3 E1）：不走千问 / 智谱 / DSH 的 acp 分支。
const RUNTIME_BACKEND = 'agy-acp';
// Hub 自己回答、不送给模型的命令。/quota 是百炼套餐专用，这里改成 Antigravity 的说法。
const LOCAL_COMMANDS = new Set(['model', 'status', 'help', 'quota']);

// /compact 完成或失败时给用户看的一句话（卡片与输入框上方提示条共用）
function compactResultText({ ok, seconds, before, error }) {
  if (!ok) return `压缩没有成功：${String(error || '原因不明').replace(/[。.\s]+$/, '')}。对话没有变，可以重试。`;
  const fmt = n => n >= 1000 ? (Math.round(n / 100) / 10) + 'k' : String(n);
  const pre = before && Number.isFinite(before.used) && before.used > 0 ? before : null;
  const pct = pre && pre.size > 0 ? Math.max(1, Math.round(pre.used / pre.size * 100)) : null;
  return `上下文已压缩，用时 ${Math.round(seconds * 10) / 10} 秒`
    + (pre ? `；压缩前 ${fmt(pre.used)} token${pct ? `（占用 ${pct}%）` : ''}` : '')
    + '。压缩后的占用 Antigravity 要到下一条消息才报，发下一条后输入框旁的上下文会刷新；Antigravity 不提供摘要原文。';
}
class AgyAcpSession extends AcpSession {
  constructor(options) {
    super({ ...options, kind: KIND });
    this.runtimeBackend = RUNTIME_BACKEND;
    this.label = 'Antigravity';
    this.replay = [];
    this.backgroundTasks = new Map();
    // /compact 完成说明要用压缩前的占用：记下最近一次 usage_update
    this.lastUsage = null;
    this.on('usage', usage => {
      const used = Number(usage?.last?.totalTokens), size = Number(usage?.modelContextWindow);
      if (Number.isFinite(used) && used >= 0) {
        this.lastUsage = { used, size: Number.isFinite(size) ? size : null, at: Date.now() };
        this._setContextUsagePending(false);
      }
    });
    // 压缩中断线：不会再有结果，清掉「压缩中」并告诉等着的 /compact（不留永远的「压缩中」）
    this.on('state', next => this._compactOnState(next));
    // 关会话（kill 只发 exit，不发断线状态）：同样收尾，等着的 /compact 拿到失败而不是一直挂着
    this.on('exit', () => { if (this._compactWaiter || this.runtime?.compacting) this._compactOnState({ compacting: true, connection: 'closed' }); });
    this.pool = options.poolBypass ? null : (options.pool || null);
    this.lastStartMetrics = null;
    this._cleanupPoolIdentity = null;
    this.bypassLaunch = this.options.launch;
    this.permissionChoice = 'bypass';
    // 落盘的权限档只在切换真正生效（重连成功、模式确认）后才更新，切换途中保存历史不会把未生效的档写进去。
    this.committedPermission = null;
    this.switchingPermission = false;
    // 不强求 mode（修订 3 E1）：`agy acp --dangerously-skip-permissions` 已自动放行；agy 提供模式项时才设 accept-edits。
    Object.defineProperty(this.options, 'defaultMode', { configurable: true, enumerable: true,
      get: () => (this.configOptions || []).some(o => o.category === 'mode') ? this.nativeModeValue() : undefined });
    this.applyPermissionChoice(options.permissionChoice || 'bypass');
    this.committedPermission = this.permissionChoice;
  }
  // 全自动 = 启动带 --dangerously-skip-permissions、模式 accept-edits、Hub 也自动放行（与终端版一致）；
  // 其余档 = 不带该参数启动，模式按所选，权限请求交给卡片旁的授权表单。
  nativeModeValue() { return this.permissionChoice === 'bypass' ? 'accept-edits' : this.permissionChoice; }
  // publish=false：只换启动方式与放行策略，界面上的档位等引擎确认后再改（切换途中失败不会显示错档）。
  applyPermissionChoice(choice, { publish = true } = {}) {
    if (!PERMISSION_CHOICES.includes(choice)) throw new Error('Antigravity 权限档无效：' + choice);
    this.permissionChoice = choice;
    this.options.permissionPolicy = choice === 'bypass' ? 'bypass' : 'ask';
    this.options.launch = choice === 'bypass' ? this.bypassLaunch : (this.options.askLaunch || this.bypassLaunch);
    if (publish) this.apply({ type: 'permission-choice', mode: choice });
  }
  persistExtra() { return { permissionMode: this.committedPermission || this.permissionChoice }; }
  // 卡片旁切换权限档。同一启动方式内（几种询问档之间）只改 agy 的模式；全自动 ↔ 询问要换启动参数，空闲时冷重启 agy（约 3 秒）。
  // 切换期间暂停发送（send 当场拒绝、原文退回输入框）；任何一步失败都退回原档并恢复原进程，档位与进程始终一致。
  async setPermissionMode(choice) {
    if (!PERMISSION_CHOICES.includes(choice)) throw new Error('Antigravity 权限档无效：' + choice);
    if (this.switchingPermission) throw new Error('权限档正在切换，请稍候');
    await this.start();
    if (this.active || this.promptQueue.launching) throw new Error('本轮结束后再切换权限档');
    const previous = this.permissionChoice;
    const restart = (choice === 'bypass') !== (previous === 'bypass');
    // 引擎必须公布权限模式项并确认设成了目标值，否则不算切换成功（回滚，不保存、不显示新档）。
    const applyMode = async () => {
      let mode = (this.configOptions || []).find(o => o.category === 'mode');
      if (!mode) throw new Error('Antigravity 没有提供权限模式选项，无法确认切换');
      if (mode.currentValue !== this.nativeModeValue()) await this.configure({ configId: mode.id, value: this.nativeModeValue() });
      mode = (this.configOptions || []).find(o => o.category === 'mode');
      if (mode?.currentValue !== this.nativeModeValue()) throw new Error('Antigravity 没有确认模式 ' + this.nativeModeValue());
    };
    this.switchingPermission = true;
    let finishSwitch; this.permissionSwitch = new Promise(resolve => { finishSwitch = resolve; });
    try {
      this.applyPermissionChoice(choice, { publish: false });
      try {
        if (restart) await this.reconnect();
        await applyMode();
      } catch (error) {
        this.applyPermissionChoice(previous);
        try { if (restart || this.runtime.connection !== 'connected') await this.reconnect(); await applyMode(); }
        catch (restoreError) { this.backstage.note(this.label, '退回原权限档时重连失败：' + restoreError.message); }
        throw new Error('权限档没有切换成功，仍是原来的档：' + error.message);
      }
      this.committedPermission = choice;
      this.persist();
      this.apply({ type: 'permission-choice', mode: choice });
      return { ok: true, mode: choice, restarted: restart };
    } finally { this.switchingPermission = false; finishSwitch(); }
  }
  // agy 1.5.x 实测：回合中再发 session/prompt，当前回合立即以 end_turn 收尾，正在跑的命令照常跑完，新回合带上下文接着做。
  canSteer(text, options = {}) {
    const active = this.active;
    return options.channelSource === 'user' && !!active && !active.cancelling && !this.closed && !this.storageError
      && this.runtime.connection === 'connected' && !this.configuring && !this.switchingPermission
      && !String(text).trimStart().startsWith('/')
      && !this.promptQueue.records.length && !this.promptQueue.launching
      && !(this.runtime.requests || []).length;
  }
  // 切换权限档期间：用户亲手发的当场退回输入框（看得见、可重发）；组队、续跑等非用户来源等切换结束后照常进待发队列，不丢不报错。
  async send(text, options = {}) {
    if (this.switchingPermission) {
      if (options.channelSource === 'user') throw Object.assign(new Error('Antigravity 正在切换权限档，约 3 秒后再发；这条没有发出'), { notSent: true });
      await this.permissionSwitch?.catch(() => undefined);
    }
    try { return await super.send(text, options); }
    catch (error) {
      // RPC 拒绝后原文已进卡片历史，状态行统一提供续跑或重试入口。
      if (error.confirmedRejected && options.channelSource === 'user' && !text.trimStart().startsWith('/')) {
        return { ok: true, mode: RUNTIME_BACKEND, sendStatus: 'recovery-owned', confirmedRejected: true, message: error.message };
      }
      throw error;
    }
  }
  // 首次启动在 session/new 之后、第一句之前失败：存档里记了会话 id，但 agy 要等第一句才建会话库，按 id 加载必失败。
  // 没有原生历史就按新建处理（与 buildAgyAcpOptions「已分配 id ≠ 已有原生历史」同一规则），不让重连卡在 session/load。
  // Hub 自己的显示历史里已有完成的轮次就一定聊过：不论原生文件判断结果如何，绝不清掉会话 id（防把老会话误判成新会话）。
  // 只有进行中的轮次（第一句刚发出就崩，agy 还没建库）不算，照新建处理，免得卡一次 session/load。
  // 合并时两个 loadHistory 同名，后一个会整个盖掉前一个（b4 合并的单测失败即此）：两件事放在同一个方法里。
  loadHistory() {
    super.loadHistory();
    // 上次在卡片里选过的权限档跟着会话走（W-E）：重连、重启 Hub、终端交回结构化后都按同一档启动。
    const savedMode = this.saved?.permissionMode;
    if (savedMode && PERMISSION_CHOICES.includes(savedMode) && savedMode !== this.permissionChoice && !this.switchingPermission) {
      this.applyPermissionChoice(savedMode);
      this.committedPermission = savedMode;
    }
    const sid = this.saved?.sessionId;
    if (sid && !this.options.resumeId && !hasCompletedHistory(this.history) && !hasNativeHistory(this.options.launch?.env || process.env, sid)) this.saved = { ...this.saved, sessionId: undefined };
  }
  async reconnect() {
    if (this.active && this.runtime.connection === 'connected') throw new Error('当前 ACP 仍在执行，不重复启动');
    if (this.threadId && !hasCompletedHistory(this.history) && !hasNativeHistory(this.options.launch?.env || process.env, this.threadId)) this.threadId = null;
    const cleanup = this._cleanupPoolIdentity;
    this._cleanupPoolIdentity = null;
    try { cleanup?.(); } catch {}
    return super.reconnect();
  }
  async _send(text, options = {}) {
    const command = typeof text === 'string' && text.trimStart().startsWith('/') ? text.trim().split(/\s+/)[0].slice(1).toLowerCase() : null;
    if (command === 'quota') return { ok: true, mode: 'acp-command', sendStatus: 'ok', commandOutput: 'Antigravity 额度见侧栏用量（按所选 Google 账号统计）。' };
    if (command === 'status') {
      const commandOutput = [`Antigravity · ${this.currentModel}`, this.threadId && `原生会话：${this.threadId}`,
        `账号：${this.options.profileId}`].filter(Boolean).join('\n');
      this.print(commandOutput + '\n');
      return { ok: true, mode: 'acp-command', sendStatus: 'ok', commandOutput };
    }
    if (command === 'compact') return this._compact(text, options);
    return super._send(text, options);
  }
  modelCommandOutput() { return 'Antigravity 当前模型：' + this.currentModel; }
  // /compact（负责人 #64，接 Claude 那边的做法）：Antigravity 的 ACP 在压缩期间不发任何进度帧、也不给摘要原文，
  // 只有 session/prompt 在压完时返回（2026-12-02 真机约 29 秒）。Hub 自己计时显示「压缩中 · 已用 N 秒」，
  // 压完在卡片和提示条里写清用时与压缩前占用；压缩后的占用引擎要到下一轮才报，如实说明。
  async _compact(text, options) {
    const before = this.lastUsage;
    const startedAt = Date.now();
    let waiter = null, done = null;
    const beforeStart = () => {
      // 基类已过了回执缓存与「当前轮未结束」检查，这一轮确定会开出来，才开始计时
      done = new Promise(resolve => { waiter = this._compactWaiter = { resolve, startedAt: Date.now(), before, text: String(text).trim() }; });
      this._setCompacting({ startedAt: waiter.startedAt, trigger: 'manual' });
      options.beforeStart?.();
    };
    let receipt;
    // 压缩期间引擎一帧都不发，60 秒没回执会被误判「结果待核对」；压缩给 10 分钟
    try { receipt = await super._send(text, { ...options, beforeStart, ackTimeoutMs: 10 * 60 * 1000 }); }
    catch (error) { if (this._compactWaiter === waiter) this._compactWaiter = null; if (waiter) this._setCompacting(null); throw error; }
    if (!done) return receipt; // 回执缓存命中等：没有新开一轮，不等、不显示「压缩中」
    const outcome = await done;
    if (!outcome.ok) return { ok: false, mode: 'acp-command', sendStatus: 'failed', retryable: true, message: outcome.text, receipt };
    return { ...receipt, ok: true, mode: 'acp-command', sendStatus: 'ok', commandOutput: outcome.text };
  }
  _compactOnState(next) {
    if (!next?.compacting || (next.connection === 'connected' && !this.closed)) return;
    const waiter = this._compactWaiter; this._compactWaiter = null;
    this._setCompacting(null);
    waiter?.resolve({ ok: false, text: compactResultText({ ok: false, error: '连接断开' }) });
  }
  _setCompacting(compacting) {
    const previous = this.runtime;
    if (!compacting && !previous.compacting) return;
    this.runtime = { ...previous, compacting: compacting ? { ...compacting, turnId: previous.turnId || null } : null,
      revision: previous.revision + 1 };
    this.emit('state', this.runtime, previous);
  }
  _setContextUsagePending(pending) {
    const previous = this.runtime;
    if (!!previous.contextUsagePending === pending) return;
    this.runtime = { ...previous, contextUsagePending: pending, revision: previous.revision + 1 };
    this.emit('state', this.runtime, previous);
  }
  finish(active, status, error, nativeResult, failure) {
    const waiter = this._compactWaiter;
    if (!waiter || !active || String(active.text || '').trim() !== waiter.text) return super.finish(active, status, error, nativeResult, failure);
    this._compactWaiter = null;
    const text = compactResultText({ ok: status === 'completed', seconds: (Date.now() - waiter.startedAt) / 1000,
      before: waiter.before, error: error || status });
    // 卡片里这一轮没有模型回答：放一条说明（只进 Hub 的显示记录，不发给模型）
    if (status === 'completed' && this.items && ![...this.items.values()].some(item => item.type === 'agentMessage' && item.text)) {
      const id = active.turnId + ':message:hub-compact';
      this.items.set(id, { id, type: 'agentMessage', text, hubStartedAt: waiter.startedAt, hubSynthetic: 'compact' });
    }
    this._setCompacting(null);
    try {
      super.finish(active, status, error, nativeResult, failure);
      if (status === 'completed' && this.lastUsage === waiter.before) this._setContextUsagePending(true);
    }
    finally { waiter.resolve({ ok: status === 'completed', text }); }
  }
  notification(message) {
    // 加载期间（含 session/load 返回后、configure 结束前的 bootstrapping 阶段）收集 ACP 回放块；
    // 该阶段尚未允许任何真实提问（!this.active）。启动完成后交回基类，不在客户端做无 turnId 的启发式猜包。
    if ((this.restoring || (this.bootstrapping && !this.active))
        && message?.method === 'session/update' && message.params?.update
        && (!this.threadId || message.params.sessionId === this.threadId)) {
      const kind = message.params.update.sessionUpdate;
      if (['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind)) {
        this.replay.push(message.params.update);
        return;
      }
    }
    super.notification(message);
    const update = message?.params?.update;
    if (message?.method === 'session/update' && message.params.sessionId === this.threadId
      && !this.restoring && !this.bootstrapping && !this.configuring && !this.switchingPermission
      && update?.sessionUpdate === 'current_mode_update') {
      const mode = update.currentModeId || update.modeId;
      if (mode !== 'bypass' && PERMISSION_CHOICES.includes(mode) && mode !== this.nativeModeValue()) {
        this.committedPermission = mode;
        this.applyPermissionChoice(mode);
        this.persist();
      }
    }
  }
  publishBackground(summary) {
    const items = [...this.backgroundTasks.values()];
    const previous = this.runtime;
    if (!items.length && !previous.background) return;
    const background = items.length ? {
      count: items.length,
      label: summary || require('./session-activity').summarize(items),
      since: previous.background?.since || items[0].startedAt,
      items,
    } : null;
    this.runtime = { ...previous, background, revision: previous.revision + 1 };
    this.emit('state', this.runtime, previous);
  }
  clearBackground() {
    this.backgroundTasks.clear();
    this.publishBackground();
  }
  backgroundToolUpdate(update, idle = false) {
    const id = update.toolCallId;
    if (!id) return;
    const task = this.backgroundTasks.get(id);
    const status = update.status;
    if (['completed', 'failed', 'cancelled', 'canceled'].includes(status)) {
      if (!task) return;
      this.backgroundTasks.delete(id);
      if (idle) this.backstage.note(task.description, status === 'completed' ? '后台任务已完成' : '后台任务已结束');
      this.publishBackground();
      return;
    }
    if (task || idle || update.sessionUpdate !== 'tool_call' || !['pending', 'in_progress'].includes(status)) return;
    const name = String(update.name || update.title || '').replace(/^Run\s+/i, '').trim();
    const description = name === 'invoke_subagent' ? '子 Agent' : name === 'schedule' ? '定时任务' : '';
    if (!description) return;
    this.backgroundTasks.set(id, { id, description, startedAt: Date.now() });
    this.publishBackground();
  }
  idleUpdate(update) {
    // ACP 普通文本帧没有回合 ID。仅在上一轮正常结束且仍有已登记任务时给摘要，
    // 不写回已经结算的卡片，也不让停止后迟到的普通帧创建活动。
    if (this.bootstrapping || this.runtime.connection !== 'connected'
        || this.runtime.state !== 'completed' || !this.backgroundTasks.size) return;
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return this.backgroundToolUpdate(update, true);
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      const summary = String(update.content.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      if (summary) this.publishBackground(summary);
    }
  }
  _poolSpec() {
    const env = this.options.launch?.env || {};
    return {
      profileId: this.options.profileId,
      permissionPolicy: this.options.permissionPolicy,
      home: this.options.home,
      cwd: this.options.cwd,
      dataDir: this.options.dataDir,
      storeDir: this.options.storeDir,
      poolBypass: !!this.options.poolBypass,
      identity: {
        sessionId: env.CLAUDE_HUB_SESSION_ID || env.AI_HUB_SESSION_ID || this.options.identity?.sessionId || null,
        teamToken: env.CLAUDE_HUB_TEAM_TOKEN || this.options.identity?.teamToken || null,
        port: env.CLAUDE_HUB_PORT ? Number(env.CLAUDE_HUB_PORT) : (this.options.identity?.port || null),
        token: env.CLAUDE_HUB_TOKEN || this.options.identity?.token || null,
        antigravityEventsFile: env.AI_HUB_ANTIGRAVITY_EVENTS_FILE || this.options.identity?.antigravityEventsFile || null,
        antigravitySessionId: env.AI_HUB_ANTIGRAVITY_SESSION_ID || this.options.identity?.antigravitySessionId || null,
      },
      launch: this.options.launch,
    };
  }
  _resolveExitNetwork(proxy) {
    const p = String(proxy || '').trim();
    if (!p) return null;
    const explicit = this.options.exitNetwork;
    if (explicit?.proxy === p && explicit.expectedIp) return explicit;
    const profileId = this.options.profileId;
    if (!profileId || profileId === 'default') return null;
    try {
      const profiles = require('./antigravity-subscription-profiles');
      const profile = profiles.resolveProfile(require('./hub-config').getConfig(), profileId, this.options.launch?.env || process.env);
      if (profile?.network?.proxy === p && profile.network.expectedIp) return profile.network;
    } catch {}
    return null;
  }
  async createClient(epoch = this.runtime.epoch) {
    const env = this.options.launch?.env || {};
    const proxy = String(env.AI_HUB_ANTIGRAVITY_PROXY || '').trim();
    const network = proxy ? this._resolveExitNetwork(proxy) : this.options.exitNetwork;
    if (network) {
      await this._checkExitNetwork(network, epoch);
      if (this.closed || this.runtime.epoch !== epoch) return { client: null, initialized: null };
    }
    if (this.options.clientFactory || this.options.poolBypass || !this.pool) {
      this.lastStartMetrics = { fromPool: null, poolWaitMs: 0 };
      return super.createClient();
    }
    const t0 = performance.now();
    const pooled = await this.pool.acquire(this._poolSpec(), {
      isCancelled: () => this.closed || this.runtime.epoch !== epoch,
    });
    if (pooled) {
      if (this.closed || this.runtime.epoch !== epoch) {
        try { pooled.cleanupIdentity?.(); } catch {}
        try { pooled.client?.close?.(); } catch {}
        return { client: null, initialized: null };
      }
      this._cleanupPoolIdentity = pooled.cleanupIdentity || null;
      this.lastStartMetrics = {
        fromPool: pooled.fromPool,
        poolWaitMs: Math.round(pooled.waitedMs || 0),
        identityFile: pooled.identityFile || null,
      };
      return { client: pooled.client, initialized: pooled.initialized };
    }
    if (this.closed || this.runtime.epoch !== epoch) return { client: null, initialized: null };
    if (proxy && this.pool.isProxyBlocked?.(proxy)) {
      if (!network) throw new Error('Antigravity 专线出口校验已失效，已阻止回退冷启动');
      await this._checkExitNetwork(network, epoch, true);
      if (this.closed || this.runtime.epoch !== epoch) return { client: null, initialized: null };
      this.pool.clearProxyBlocked?.(proxy);
    }
    this.lastStartMetrics = { fromPool: null, poolWaitMs: Math.round(performance.now() - t0) };
    return super.createClient();
  }
  async _checkExitNetwork(network, epoch, force = false) {
    const previous = this.runtime;
    const reason = '正在验证出口专线…';
    this.runtime = { ...previous, reason, revision: previous.revision + 1 };
    this.emit('state', this.runtime, previous);
    try {
      await require('./antigravity-exit').checkedNetwork(network, { ...this.options.exitCheckOptions, force });
    } finally {
      if (!this.closed && this.runtime.epoch === epoch && this.runtime.reason === reason) {
        const checking = this.runtime;
        this.runtime = { ...checking, reason: previous.reason, revision: checking.revision + 1 };
        this.emit('state', this.runtime, checking);
      }
    }
  }
  async _start() {
    const epoch = this.runtime.epoch;
    const t0 = performance.now();
    this.replay = [];
    const result = await super._start();
    if (this.closed || this.runtime.epoch !== epoch) return result;
    const TR = LT.enabled ? performance.now() : 0, replayN = this.replay.length;
    try { this.mergeReplay(); }
    catch (error) { this.backstage.note(this.label, '加载回放未能补齐显示历史：' + error.message); }
    if (LT.enabled) LT.trace('agy-merge-replay', { sid: this.options.id, ms: +(performance.now() - TR).toFixed(1), replayUpdates: replayN, turns: this.history.size });
    this.replay = [];
    // 重连会重建运行态：把权限档重新挂上，卡片旁切换器才显示得对。
    this.apply({ type: 'permission-choice', mode: this.committedPermission || this.permissionChoice });
    this.lastStartMetrics = { ...(this.lastStartMetrics || {}), totalStartMs: Math.round(performance.now() - t0) };
    if (LT.enabled) LT.trace('agy-start-metrics', { sid: this.options.id, ...this.lastStartMetrics });
    // 按需错峰补 1 个同桶热备进程：Hub 未使用时不常驻，且等本次 session/new 完成后再补，避免争抢 SQLite 锁。
    if (this.pool && !this.pool.disposed && !this.pool.paused && !this.options.poolBypass && !this.closed && !this.options.clientFactory) {
      try { this.pool.scheduleReplenish(this._poolSpec()); } catch {}
    }
    return result;
  }
  kill() {
    try { super.kill(); }
    finally {
      const cleanup = this._cleanupPoolIdentity;
      this._cleanupPoolIdentity = null;
      try { cleanup?.(); } catch {}
    }
  }
  _applyReplaySource(turns, { fromDisk = false } = {}, touched = new Map()) {
    if (!turns.length || !this.threadId) return;
    const candidates = reconcileReplayTurns([...this.history.values()], turns);
    if (!candidates.length) return;
    let at = Math.max(0, ...[...this.history.values()].map(t => Math.max(validTs(t.hubCompletedAt), validTs(t.hubStartedAt))));
    // 历史为空（或旧存档残留 1970 假时间戳 < 2000 年）时绝不再用 1 ms；
    // 磁盘真实 created_at 可覆盖未落磁盘时间的 ACP 兜底时刻与旧 1970 卡片，并保证不早于前面轮次。
    const fallbackBase = Math.max(MIN_VALID_TS, Date.now() - candidates.length);
    for (const { turn, index, existingId } of candidates) {
      const id = existingId || ('agy-replay-' + createHash('sha256').update(this.threadId + '\0' + index + '\0' + norm(turn.user)).digest('hex').slice(0, 32));
      const existing = this.history.get(id);
      if (existing && existing.hubSource !== 'native-replay') continue;
      const rawTs = validTs(turn.startedAt);
      const existingTs = validTs(existing?.hubStartedAt);
      let turnAt, forceTs = false, timeFromDisk = !!existing?.hubTimeFromDisk;
      if (fromDisk && rawTs && (!existingTs || !existing?.hubTimeFromDisk)) {
        let beforeMax = 0;
        for (const [hid, h] of this.history) {
          if (hid === id) break;
          beforeMax = Math.max(beforeMax, validTs(h.hubCompletedAt), validTs(h.hubStartedAt));
        }
        turnAt = rawTs > beforeMax ? rawTs : (beforeMax + 1);
        forceTs = !existing || turnAt !== existing.hubStartedAt;
        timeFromDisk = rawTs > beforeMax;
      } else if (existingTs) {
        turnAt = existingTs;
      } else {
        if (!at) at = fallbackBase;
        turnAt = ++at;
        forceTs = !!existing;
        timeFromDisk = false;
      }
      if (turnAt > at) at = turnAt;
      const items = mergeReplayTurnItems(existing, turn, id, turnAt, { fromDisk, forceTs });
      const diskEnd = fromDisk && validTs(turn.completedAt) >= turnAt ? turn.completedAt : 0;
      const completedAt = diskEnd || (!forceTs && validTs(existing?.hubCompletedAt) >= turnAt ? existing.hubCompletedAt : turnAt);
      const hubUsage = existing?.hubUsage || (fromDisk && turn.usage ? turn.usage : undefined);
      const model = existing?.model || (fromDisk && turn.model ? turn.model : undefined);
      const contextUsage = existing?.contextUsage || (fromDisk && Number.isFinite(turn.usage?.context_tokens) && Number.isFinite(turn.usage?.context_window) && turn.usage.context_window > 0
        ? { used: turn.usage.context_tokens, size: turn.usage.context_window } : undefined);
      if (existing && !forceTs && Boolean(existing.hubTimeFromDisk) === timeFromDisk
          && existing.hubCompletedAt === completedAt && existing.model === model
          && JSON.stringify(existing.hubUsage || null) === JSON.stringify(hubUsage || null)
          && JSON.stringify(existing.items) === JSON.stringify(items)) continue;
      if (!touched.has(id)) touched.set(id, { hadTurn: !!existing, prevItems: existing?.items || [] });
      this.history.set(id, { id, status: 'completed', hubSource: 'native-replay', hubStartedAt: turnAt, hubCompletedAt: completedAt,
        ...(timeFromDisk ? { hubTimeFromDisk: true } : {}),
        ...(model ? { model } : {}),
        ...(hubUsage ? { hubUsage } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        items });
    }
  }
  mergeReplay() {
    if (!this.threadId) return 0;
    const touched = new Map();
    if (this.replay.length) this._applyReplaySource(replayTurns(this.replay), { fromDisk: false }, touched);
    let diskTurns = [];
    try { diskTurns = diskReplayTurns(this.options.launch?.env || process.env, this.threadId); }
    catch (error) { this.backstage.note(this.label, '读取磁盘转录失败（已退回 ACP 回放）：' + error.message); }
    if (diskTurns.length) this._applyReplaySource(diskTurns, { fromDisk: true }, touched);
    let changed = 0;
    const updatedItemsForExistingTurns = [];
    for (const [id, entry] of touched) {
      const prevItems = entry.prevItems || [];
      const finalItems = this.history.get(id)?.items || [];
      const prevById = new Map(prevItems.map(i => [i.id, JSON.stringify(i)]));
      const diffs = [];
      for (const item of finalItems) {
        if (prevById.get(item.id) !== JSON.stringify(item)) {
          this.backstage.item(id, item, true, true);
          diffs.push(item);
        }
      }
      if (entry.hadTurn && diffs.length) updatedItemsForExistingTurns.push([id, diffs]);
      changed += 1;
    }
    if (!changed) return 0;
    this.persist();
    // AcpHistoryStore.sync() 仅在首次插入 turn 时写 items 表；原地补齐已有 native-replay 轮次时需逐条 saveItem 落盘。
    if (updatedItemsForExistingTurns.length && this.storePath && this.threadId) {
      try {
        const store = this.historyStore();
        for (const [id, diffs] of updatedItemsForExistingTurns) {
          for (const item of diffs) store.saveItem(id, item);
        }
      } catch (error) {
        this.backstage.note(this.label, '回放条目持久化失败：' + error.message);
      }
    }
    this.contentRevision++;
    this.emit('items');
    return changed;
  }
  // 分叉（兼容必修 A03）：agy acp 不提供 session/fork，克隆原生会话库（与终端版分支同一个 forkConversation），
  // 新会话按新 id 加载；显示历史一并带走。
  async fork() {
    await this.start();
    if (this.active || this.runtime.connection !== 'connected' || this.runtime.submission?.status === 'unknown')
      throw new Error('请先确认当前轮次结束再分叉');
    const forked = require('./antigravity-fork').forkConversation(this.threadId, { env: this.options.launch?.env || process.env });
    this.persist();
    return { sessionId: forked.conversationId, conversationId: forked.conversationId, transcriptPath: forked.transcriptPath,
      home: this.options.home, history: [...this.history.values()], dispose: forked.dispose };
  }
  // 启动阶段目标值已是 agy 的当前值（按实时 currentValue 判断）：不再发 set_config_option，只同步 Hub 记录。
  // session/load 之后模型回到默认时 currentValue 不同，照常重设。
  _alreadyConfigured(starting = false) {
    this.currentEffort = this.configOptions.find(o => o.category === 'thought_level')?.currentValue || null;
    this.skippedConfigRequests = (this.skippedConfigRequests || 0) + 1;
    if (!starting || this.runtime.configurationError) this.apply({ type: 'configuration', error: null });
    return { ok: true, skipped: true, modelId: this.currentModel, displayName: this.currentModel, effort: this.currentEffort, appliesOn: 'next-turn' };
  }
  // 启动用的模型 agy 不提供：历史默认（gemini-3.1-pro-*）或调用方没点名模型时，回落到 agy 当前模型并在后台记一笔；
  // 用户点名的其他模型照常报错，不静默换模型。
  resolveModel(request, starting) {
    try { return splitAgyModel(request.model, request.effort, this.configOptions); }
    catch (error) {
      if (!starting || !(agy.isRetiredModel(request.model) || this.options.modelImplicit)) throw error;
      const live = liveAgyModel(this.configOptions, this.models);
      if (!live) throw error;
      this.backstage.note(this.label, `模型 ${request.model} 当前不可用（${error.message}），已改用 Antigravity 当前模型 ${live.id}`);
      return { base: live.base, effort: undefined, modelId: live.id };
    }
  }
  // 本次启动明确要的思考档（显式 effort，或合写模型 id 自带的档位）。
  startupEffort() {
    return this.options.effort || agy.parseModelEffort(this.options.model || '').effort || null;
  }
  async configure(request = {}, starting = false) {
    const current = category => (this.configOptions || []).find(o => o.category === category)?.currentValue;
    if (!request.model) {
      const option = request.configId && (this.configOptions || []).find(o => o.id === request.configId);
      // 恢复会话时基类会按存档里的旧思考档再设一次（core/acp-session.js 恢复 configOptions 那段）：
      // 本次启动已明确要了思考档（如 gemini-4-neon-high）就不让滞后的旧档（low）把它覆写回去。
      if (starting && option?.category === 'thought_level' && this.startupEffort()) {
        if (option.currentValue !== request.value) this.backstage.note(this.label, `未恢复旧思考档 ${request.value}：本次启动指定 ${option.currentValue || this.startupEffort()}`);
        return this._alreadyConfigured(starting);
      }
      if (starting && option && option.currentValue === request.value) {
        return this._alreadyConfigured(starting);
      }
      if (!starting && request.effort) {
        await this.start();
        const thought = (this.configOptions || []).find(o => o.category === 'thought_level');
        const levels = flat(thought);
        const v = String(request.effort).toLowerCase();
        const mapped = levels.includes(v) ? v : (v === 'max' && levels.includes('xhigh') ? 'xhigh' : v === 'minimal' && levels.includes('low') ? 'low' : request.effort);
        const result = await super.configure({ ...request, effort: mapped }, false);
        const live = liveAgyModel(this.configOptions, this.models);
        if (live?.id) this.currentModel = live.id;
        Object.assign(this.options, { ...(this.currentModel ? { model: this.currentModel } : {}), effort: mapped, modelImplicit: false });
        if (!this.bootstrapping) this.emit('bound', { threadId: this.threadId, model: this.currentModel, configOptions: this.configOptions });
        this.persist();
        return { ...result, modelId: this.currentModel, displayName: this.currentModel, effort: mapped };
      }
      return super.configure(request, starting);
    }
    if (!starting) await this.start();
    const { base, effort, modelId = request.model } = this.resolveModel(request, starting);
    const setModel = !starting || current('model') !== base;
    // 换了模型就把目标思考档也下发一次：agy 换型号时会把思考档重置为新型号的默认，只比当前值会悄悄降档。
    const setEffort = !!effort && (!starting || setModel || current('thought_level') !== effort);
    const result = setModel || setEffort
      ? await super.configure({ model: setModel ? base : undefined, effort: setEffort ? effort : undefined }, starting)
      : this._alreadyConfigured(starting);
    // 对外仍用 Hub 与 `agy models` 的合写 id，卡片、成员信息和终端接手的 --model 才对得上。
    this.currentModel = modelId;
    // 用户中途切换成功：同一进程内重连（reconnect 重跑启动配置）按用户最新的选择恢复，不退回最初的启动型号与思考档。
    if (!starting) Object.assign(this.options, { model: modelId, effort: effort || undefined, modelImplicit: false });
    if (!this.bootstrapping) this.emit('bound', { threadId: this.threadId, model: this.currentModel, configOptions: this.configOptions });
    if (!starting) this.persist();
    return { ...result, modelId: this.currentModel, displayName: this.currentModel };
  }
}

// 与终端版 launchArgs 对齐：跳过权限确认（--dangerously-skip-permissions，Hub 对 bypass 请求也自动放行）、
// 模式 accept-edits（会话就绪后经 set_config_option 设）、模型与思考档同上。
// 终端版的 --settings 文件只为跳过工具确认与关沙箱：ACP 默认不开沙箱，确认由上面两层处理。
// 账号与出口：沿用会话环境（applyProfileEnv 已放好独立账号 home 与专线代理），cliEnv 只在没有专线时补 Hub 代理。
// Windows：从无控制台的 Electron 直接起 agy.exe 会弹出终端窗口（2026-10-29 实测），与后台查询一样经隐藏的
// 已套好账号的环境直接核对归属，未套的环境在这里绑定。出口由驱动启动时异步预检。
// 没套而点名了账号，就按同一套函数补上。环境属于另一账号时拒绝，避免读到别的账号的会话。
function accountEnv(env, profileId) {
  const profiles = require('./antigravity-subscription-profiles');
  const bound = env.AI_HUB_ANTIGRAVITY_PROFILE;
  if (bound && profileId && bound !== profileId) throw new Error('Antigravity 已绑定账号的环境不能用于另一账号，请重新选择启动环境');
  if (bound || !profileId || profileId === 'default') { profiles.assertProfileEnv(env); return { env }; }
  const profile = profiles.resolveProfile(require('./hub-config').getConfig(), profileId, env);
  return { env: profiles.applyProfileEnv(env, profile), network: profile.network };
}
// Hub 显示历史里有完成的轮次（与原生文件无关的独立证据）。
function hasCompletedHistory(history) {
  for (const turn of history?.values?.() || []) if (turn?.status === 'completed') return true;
  return false;
}
// agy 的会话库或 brain 记录里已有这个会话，才算有原生历史。
function hasNativeHistory(env, id) {
  const root = agy.configRoot(env);
  if (['.db', '.pb'].some(ext => fs.existsSync(path.join(root, 'conversations', id + ext)))) return true;
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    try { if (/"type"\s*:\s*"USER_INPUT"/.test(fs.readFileSync(path.join(root, 'brain', id, '.system_generated', 'logs', name), 'utf8'))) return true; }
    catch {}
  }
  return false;
}
function buildAgyAcpOptions(opts, sessionEnv = process.env, { dataDir, platform = process.platform, spawnImpl = spawn } = {}) {
  if (!opts?.id || !opts.cwd) throw new Error('Antigravity 结构化会话缺少 Hub 会话 ID 或工作目录');
  const fork = opts.acpFork && typeof opts.acpFork === 'object' ? opts.acpFork : null;
  const boundId = fork?.sessionId || opts.acpSid || opts.geminiChatId || null;
  if (boundId && !agy.UUID.test(boundId)) throw new Error('Antigravity conversation ID 无效');
  if (opts.useResume && !boundId) throw new Error('请从历史记录选择具体的 Antigravity 会话；缺少会话 ID，无法安全恢复。');
  let base = { ...sessionEnv };
  if (base.CLAUDE_HUB_HOME_DIR) base.USERPROFILE = base.HOME = agy.home(base);
  const account = accountEnv(base, opts.antigravityProfile);
  base = account.env;
  const exitNetwork = account.network || opts.exitNetwork;
  // 写作成员（兼容必修 A07）：写作专用用户目录最后应用，不被隔离 home 或账号环境覆盖，agy 才不会加载个人 GEMINI.md。
  // 独立订阅账号的登录态绑在账号目录上，不能换走；这种情况与终端版一致，按账号目录启动。
  const writingHome = opts.purpose === 'writing' && opts.extraEnv?.USERPROFILE;
  if (writingHome && (!base.AI_HUB_ANTIGRAVITY_PROFILE || base.AI_HUB_ANTIGRAVITY_PROFILE === 'default')) {
    base.USERPROFILE = base.HOME = writingHome;
  }
  // 已分配 id ≠ 已有原生历史（修订 4 第 6 条）：没有历史就新建，绝不猜最新会话；结构化分支自带已克隆的原生库。
  const resumeId = fork?.sessionId || (boundId && hasNativeHistory(base, boundId) ? boundId : null);
  let env = agy.cliEnv(base);
  env = agy.backgroundEnv(env, { platform });
  const model = opts.model || agy.DEFAULT_MODEL;
  if (!/^[\w.-]+$/.test(model)) throw new Error('Antigravity 模型 ID 无效');
  if (opts.effort && !EFFORTS.includes(opts.effort)) throw new Error('Antigravity 思考档无效');
  try { agy.ensureWorkspaceTrusted(opts.cwd, env); } catch {}  // 只为之后终端接手少一道信任提示
  const command = agy.resolveCommand(env);
  const viaCmd = platform === 'win32';
  const launchWith = args => viaCmd
    ? { command: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', agy.windowsCmdLine(command, args)],
      spawn: (file, argv, options) => spawnImpl(file, argv, { ...options, windowsHide: true, windowsVerbatimArguments: true }) }
    : { command, args };
  const launch = launchWith(['acp', '--dangerously-skip-permissions']);
  const askLaunch = launchWith(['acp']);
  // 带自定义 extraEnv（如写作 USERPROFILE、公司桥接、组队 MCP 变量）或写作专用会话，直接绕过预热池走独立冷启。
  const hasCustomExtraEnv = !!(opts.extraEnv && typeof opts.extraEnv === 'object' && Object.keys(opts.extraEnv).length > 0);
  const poolBypass = hasCustomExtraEnv || opts.purpose === 'writing';
  const identity = {
    sessionId: env.CLAUDE_HUB_SESSION_ID || env.AI_HUB_SESSION_ID || null,
    teamToken: env.CLAUDE_HUB_TEAM_TOKEN || null,
    port: env.CLAUDE_HUB_PORT ? Number(env.CLAUDE_HUB_PORT) : null,
    token: env.CLAUDE_HUB_TOKEN || null,
    antigravityEventsFile: env.AI_HUB_ANTIGRAVITY_EVENTS_FILE || null,
    antigravitySessionId: env.AI_HUB_ANTIGRAVITY_SESSION_ID || null,
  };
  return {
    id: opts.id, kind: KIND, cwd: opts.cwd,
    profileId: env.AI_HUB_ANTIGRAVITY_PROFILE || opts.antigravityProfile || 'default',
    home: env.AI_HUB_ANTIGRAVITY_HOME || agy.home(env),
    dataDir: dataDir || undefined,
    poolBypass,
    identity,
    ...(exitNetwork ? { exitNetwork } : {}),
    ...(opts.exitCheckOptions ? { exitCheckOptions: opts.exitCheckOptions } : {}),
    model, modelImplicit: !opts.model, effort: opts.effort || undefined,
    // 换号续跑重开时由 main/agy-account-recovery.js 带上原账号：放行卡片历史从原账号沿用过来（acp-session loadHistory）。
    ...(opts.agyAccountSwitchedFrom ? { accountSwitchedFrom: String(opts.agyAccountSwitchedFrom) } : {}),
    permissionPolicy: 'bypass', defaultMode: 'accept-edits',
    permissionChoice: PERMISSION_CHOICES.includes(opts.agyPermissionMode) ? opts.agyPermissionMode : 'bypass',
    askLaunch: { ...askLaunch, cwd: opts.cwd, env },
    resumeId, restoredRuntime: opts.nativeRuntime,
    ...(Array.isArray(fork?.history) ? { forkHistory: fork.history } : {}),
    storeDir: dataDir ? path.join(dataDir, 'acp-history') : undefined,
    ackTimeoutMs: ackTimeoutMs(opts, sessionEnv),
    launch: { ...launch, cwd: opts.cwd, env, timeoutMs: requestTimeoutMs(opts, sessionEnv) },
  };
}

// 两种调用都接：(opts, sessionEnv, {dataDir}) 与 registry 骨架的单参数 launch = {id, kind, opts, cwd, env, resumeId, info, hubDataDir}。
function createAgyAcpSession(opts, sessionEnv, context = {}) {
  if (opts && opts.opts && sessionEnv === undefined) {
    const launch = opts;
    const id = launch.resumeId !== undefined ? launch.resumeId : (launch.opts.acpSid || launch.opts.geminiChatId || launch.info?.acpSid || launch.info?.geminiChatId || null);
    opts = { ...launch.opts, id: launch.id || launch.opts.id, cwd: launch.cwd || launch.opts.cwd, acpSid: id, geminiChatId: id, useResume: !!id };
    sessionEnv = launch.env || process.env;
    context = { dataDir: launch.dataDir || launch.hubDataDir || require('./data-dir').getHubDataDir() };
  }
  const built = buildAgyAcpOptions(opts, sessionEnv, context);
  const disablePool = built.poolBypass
    || sessionEnv?.HUB_ACP_AGY_FIXTURE === '1'
    || sessionEnv?.AI_HUB_AGY_PREWARM === '0'
    || process.env.AI_HUB_AGY_PREWARM === '0';
  const pool = built.poolBypass ? null : (context.pool !== undefined ? context.pool : (disablePool ? null : require('./agy-acp-pool').getDefaultPool()));
  return new AgyAcpSession({ ...built, pool });
}

module.exports = { PERMISSION_CHOICES, AgyAcpSession, compactResultText, buildAgyAcpOptions, createAgyAcpSession, splitAgyModel, liveAgyModel, ACP_REQUEST_TIMEOUT_MS, ACP_ACK_TIMEOUT_MS, EFFORTS, replayTurns, missingReplayTurns, hasNativeHistory, hasCompletedHistory, KIND, RUNTIME_BACKEND };
