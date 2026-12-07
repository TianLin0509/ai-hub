'use strict';
// 纯函数：只读会话的 nativeRuntime 与已投影好的回合，不发请求、不改状态。
//   进行中：回答上方一行实况条（状态徽标 · 当前动作 · 已完成计数 · 计时），点开看每一步；
//           等批准时在卡片里直接批；改过的文件做成小标签，点开看那次修改的差异；
//   结束后：头部「✓ 已完成 · 22s」，底部一行 token · 上下文 · 改了几个文件 · 测试结果 · 费用。
// 输入框状态行也可以用 composerLiveStatus() 取同一份「阶段 + 当前动作 + 计时 + 上下文」。
const path = require('path');
const { normalizeToolActivity } = require('../core/turn-presentation.js');

const LIVE_STATES = new Set(['starting', 'running', 'waiting']);
const END = new Set(['completed', 'failed', 'interrupted']);
const KIND_VERB = { read: '读取', search: '搜索', edit: '修改', delete: '删除', move: '移动', execute: '运行', fetch: '获取', think: '计划' };
const KIND_SHORT = { read: '读', search: '搜', edit: '改', delete: '删', move: '移', execute: '跑', fetch: '取', think: '计划', other: '工具' };

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ':' + String(s % 60).padStart(2, '0');
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
}
function fmtTokens(n) {
  n = Number(n) || 0;
  return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}
// 进行中「约 N token」：后端给了 liveOutputTokens 就用（Estimated 时标「约」），否则按已收字数粗估。
function liveTokens(turn) {
  const real = Number(turn?.liveOutputTokens);
  if (Number.isFinite(real) && real > 0) return { n: real, approx: turn.liveOutputTokensEstimated === true };
  const chars = Number(turn?.liveOutputChars);
  return Number.isFinite(chars) && chars > 0 ? { n: Math.max(1, Math.round(chars / 3)), approx: true } : null;
}
// 正在流的思考：取末尾一段（空白压成一个空格），卡片只露最近一两行。
const THINK_SHOWN = 280;
function liveThinking(turn) {
  if (turn?.liveStream !== 'thinking' || typeof turn.liveThinking !== 'string') return null;
  const flat = turn.liveThinking.replace(/\s+/g, ' ').trim();
  const chars = Number(turn.liveThinkingChars) || turn.liveThinking.length;
  const tail = flat.length > THINK_SHOWN ? flat.slice(-THINK_SHOWN) : flat;
  return { tail, chars, since: Number(turn.liveThinkingStartedAt) || null };
}
function fmtChars(n) { n = Number(n) || 0; return n >= 10000 ? (n / 10000).toFixed(1) + ' 万' : String(n); }
function shortDetail(activity, max = 60) {
  const raw = String(activity?.detail || '').split('\n')[0].trim();
  // 参数还在流式拼（半截 JSON）或只有工具名时，不显示半截内容。
  if (!raw || raw === activity.name || raw.startsWith('{')) return '';
  // 文件只留文件名：状态条要一眼读完，完整路径在展开的步骤里。
  const isPath = ['read', 'edit', 'delete', 'move'].includes(activity.kind) && !/\s/.test(raw);
  // 命令开头的「cd 某目录 &&」只是定位工作目录，状态条上省掉，留真正要跑的命令。
  const text = isPath ? path.basename(raw.replace(/\\/g, '/'))
    : activity.kind === 'execute' ? raw.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/i, '') || raw : raw;
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
function actionText(activity) {
  const verb = KIND_VERB[activity.kind];
  const detail = shortDetail(activity);
  if (!verb) return '正在调用 ' + activity.name + (detail ? ' ' + detail : '');
  return '正在' + verb + (detail ? ' ' + detail : '');
}

// 要用户回答（而不是批准工具）的请求：AskUserQuestion 提问、MCP 填表或登录、ACP elicitation。
const APPROVAL_METHODS = new Set(['claude/requestApproval', 'session/request_permission']);
const ASK_METHODS = new Set(['claude/requestUserInput', 'claude/elicitation', 'elicitation/create']);
function askText(request) {
  if (request.method === 'claude/elicitation') {
    const server = request.params?.serverName ? request.params.serverName + ' ' : '';
    return '等你回答 · ' + server + (request.params?.mode === 'url' ? '需要登录验证' : '需要填写信息');
  }
  if (request.method === 'elicitation/create') {
    const msg = String(request.params?.message || '').split('\n')[0].trim();
    return '等你回答' + (msg ? ' · ' + (msg.length > 40 ? msg.slice(0, 39) + '…' : msg) : ' · 需要填写信息');
  }
  const first = (request.params?.questions || [])[0];
  const q = String(first?.question || first?.header || '').split('\n')[0].trim();
  return '等你回答' + (q ? ' · ' + (q.length > 40 ? q.slice(0, 39) + '…' : q) : '');
}
function approvalTarget(request, activities = []) {
  if (request.method === 'session/request_permission') {
    const tc = request.params?.toolCall || {};
    const raw = (tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : null)
      || (tc.args && typeof tc.args === 'object' ? tc.args : null) || {};
    const matched = tc.toolCallId && activities.find(a => a.id === tc.toolCallId || String(a.id || '').endsWith(':tool:' + tc.toolCallId));
    return matched || normalizeToolActivity({
      name: tc.title || tc.name || tc.kind || '工具',
      input: { ...raw, ...(tc.kind ? { kind: tc.kind } : {}), ...(Array.isArray(tc.locations) ? { locations: tc.locations } : {}) },
    });
  }
  return activities.find(a => a.id === request.params?.toolUseId)
    || normalizeToolActivity({ name: request.params?.toolName, input: request.raw?.input || {} });
}

// 这一轮是不是结构化会话里正在跑的那一轮。
function isLiveTurn(turn, session) {
  const runtime = session?.nativeRuntime;
  if (!runtime || !LIVE_STATES.has(runtime.state)) return false;
  if (END.has(turn?.stopReason) || END.has(turn?.deliveryContext?.stopReason)) return false;
  if (session?.runtimeBackend === 'agy-acp') {
    return !!(runtime.turnId && (turn?.providerTurnId === runtime.turnId || turn?.userMessageId === runtime.turnId));
  }
  if (!turn?.userMessageId) return false;
  if (turn.userMessageId === runtime.turnId) return true;
  // 后台活动回合（任务通知、定时唤起等 Claude 自行开的回合，还没并进用户回合时是单独一张「后台」卡）：
  // runtime.turnId 仍是上一条用户提问，按正在跑的后台活动认（W-H）。
  return !!turn.nativeActivity && (runtime.backgroundActivities || [])
    .some(a => a && a.id === turn.userMessageId && a.state === 'running');
}

const { EDIT_TOOLS, hunk, editDiff } = require('../core/claude-edit-diff.js');
// 差异按工具调用 id 缓存：同一次修改在每 150 ms 的刷新里不重复解析、不重复算（大 Write 也只算一次）。
const diffCache = new Map();
function cachedDiff(tool) {
  if (tool.editDiff) return tool.editDiff;
  let input = tool.input;
  const key = tool.id && typeof input !== 'string' ? tool.id : null;
  if (key && diffCache.has(key)) return diffCache.get(key);
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { return null; } } // 参数还没流完整
  const diff = editDiff(tool.name, input);
  if (key) {
    diffCache.set(key, diff);
    if (diffCache.size > 300) diffCache.delete(diffCache.keys().next().value);
  }
  return diff;
}
// 改过的文件：同一文件多次修改合成一个标签，点开按次序看每次的差异。
function changedFiles(toolCalls) {
  const files = new Map();
  for (const tool of toolCalls || []) {
    // 认 Claude 改文件工具，也认已带结构化差异的工具（ACP 的 diff 内容由 core/acp-tool-preview.js 算成 editDiff）。
    if ((!EDIT_TOOLS.has(tool?.name) && !tool?.editDiff) || tool.parentToolUseId) continue;
    const diff = cachedDiff(tool);
    if (!diff) continue;
    const status = normalizeToolActivity(tool).status;
    // 一次调用改多个文件时（ACP），每个文件各成一个标签。
    for (const part of Array.isArray(diff.files) && diff.files.length ? diff.files : [diff]) {
      const key = String(part.file_path).replace(/\\/g, '/').toLowerCase();
      const entry = files.get(key) || { path: String(part.file_path), name: path.basename(String(part.file_path).replace(/\\/g, '/')),
        added: 0, removed: 0, hunks: [], failed: false, running: false };
      if (status === 'failed') { entry.failed = true; files.set(key, entry); continue; }
      if (status === 'running' || status === 'pending') entry.running = true;
      entry.added += part.added; entry.removed += part.removed;
      for (const h of part.hunks || []) entry.hunks.push({ tool: tool.name, lines: h.lines, clipped: h.clipped });
      files.set(key, entry);
    }
  }
  return [...files.values()].filter(f => f.hunks.length);
}

// 测试结果：只认「像测试的命令」的输出里明确写出的通过/失败数；认不出就只说跑了几次测试。
const TEST_CMD = /(?:^|[;&|\s])(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test\b|(?:^|[;&|\s])(?:pytest|jest|vitest|mocha|cargo\s+test|go\s+test|dotnet\s+test)\b|node\s+(?:--test\b|[^\r\n]*\btests?[\\/])/i;
function testSummary(toolCalls) {
  let passed = 0, failed = 0, runs = 0, parsed = 0, broke = 0;
  for (const tool of toolCalls || []) {
    if (!tool || tool.parentToolUseId) continue;
    const isExec = tool.name === 'Bash' || tool.input?.kind === 'execute'
      || /^(?:run_command|run_shell_command|commandexecution)$/i.test(String(tool.name || ''));
    if (!isExec) continue;
    const command = String(tool.input?.command || tool.input?.CommandLine || '');
    if (!TEST_CMD.test(command)) continue;
    const activity = normalizeToolActivity(tool);
    if (activity.status === 'running' || activity.status === 'pending') continue;
    runs++;
    const out = activity.result;
    const num = re => { const m = out.match(re); return m ? Number(m[1]) : null; };
    const p = num(/(?:^|\n)#\s*pass\s+(\d+)/i) ?? num(/ℹ\s*pass\s+(\d+)/i) ?? num(/(\d+)\s+(?:passed|passing)\b/i) ?? num(/(\d+)\s*(?:个)?通过/);
    const f = num(/(?:^|\n)#\s*fail\s+(\d+)/i) ?? num(/ℹ\s*fail\s+(\d+)/i) ?? num(/(\d+)\s+(?:failed|failing)\b/i) ?? num(/(\d+)\s*(?:个)?失败/);
    if (p !== null || f !== null) { parsed++; passed += p || 0; failed += f || 0; }
    else if (activity.isError || activity.status === 'failed') broke++;
  }
  if (!runs) return null;
  if (parsed) return { text: `测试 ${passed} 通过 · ${failed + broke} 失败`, failed: failed + broke > 0 };
  return broke ? { text: `测试失败 ${broke} 次`, failed: true } : { text: `跑了 ${runs} 次测试`, failed: false };
}

function contextPct(turn, session) {
  const m = require('../core/context-meter').turnContext(turn, session);
  return m ? m.pct : null;
}
function contextTitle(turn, session) {
  const m = require('../core/context-meter').turnContext(turn, session);
  return m ? m.title : '';
}

// 卡片用的整份模型；signature 不含计时（计时由卡片渲染器每秒原地刷新，不重画整卡）。
// 结构化 Claude 与 Antigravity（agy-acp）共用完整实况条、执行计划/待办进度、改动文件标签与结束用量行；
// 其余 ACP（千问/智谱/DSH）暂保留「改过的文件」标签。
const LIVE_BACKENDS = new Set(['claude-stream-json', 'agy-acp']);
const FILES_ONLY_BACKENDS = new Set(['acp']);
function liveCardModel(turn, session, now = Date.now()) {
  if (turn?.role === 'assistant' && FILES_ONLY_BACKENDS.has(session?.runtimeBackend)) {
    const files = changedFiles(turn.toolCalls);
    return files.length ? { live: false, files } : null;
  }
  if (!turn || turn.role !== 'assistant' || !LIVE_BACKENDS.has(session?.runtimeBackend)) return null;
  const isAgy = session.runtimeBackend === 'agy-acp';
  const tools = (turn.toolCalls || []).filter(t => t && !t.parentToolUseId && t.input?.type !== 'acpPlan');
  const activities = tools.map((t, i) => normalizeToolActivity(t, i));
  const files = changedFiles(turn.toolCalls);
  if (isLiveTurn(turn, session)) {
    const runtime = session.nativeRuntime;
    const pendingRequests = runtime.cancellation?.status === 'pending' ? [] : runtime.requests || [];
    // Claude 的工具审批画在卡片内；Antigravity 的 session/request_permission 在输入框上方原生面板答（带 Diff 预览），
    // 卡片实况条同样标「等你批准」，不重复画第二套审批按钮。
    const requests = pendingRequests.filter(r => APPROVAL_METHODS.has(r.method));
    const asking = pendingRequests.find(r => ASK_METHODS.has(r.method));
    // 并行发出的几个工具按顺序执行：最早那个没结束的才是正在做的事。
    const running = activities.find(a => a.status === 'running' || a.status === 'pending');
    const runningTool = running ? tools[activities.indexOf(running)] : null;
    const thinking = liveThinking(turn);
    let phase, action, actionSince = null, actionTyping = false;
    // 点了停止、引擎还没交回本轮结局（在收尾工具 / 停止钩子）：明说「正在停止」，不让人以为没点上（绝不「没有响应」，2026-12-02）。
    // phase 用 think：'wait' 在卡片 / 侧栏上读作「等你」，而停止收尾不需要人操作（复测发现）。
    if (runtime.cancellation?.status === 'pending') { phase = 'think'; action = '正在停止'; actionSince = Number(runtime.cancellation.requestedAt) || null; }
    else if (requests.length) {
      const target = approvalTarget(requests[0], activities);
      phase = 'wait'; action = '等你批准 · ' + actionText(target).replace(/^正在/, '');
    } else if (asking) { phase = 'wait'; action = askText(asking); }
    else if (running && turn.liveStream !== 'text') {
      phase = 'run'; action = actionText(running);
      // 参数还在写：动作行末尾一个小光标；参数写完开始执行：动作后面挂这一步自己的计时。
      if (runningTool?.inputStreaming) actionTyping = true;
      else if (Number(running.startedAt || runningTool?.startedAt) > 0) actionSince = Number(running.startedAt || runningTool.startedAt);
    }
    else if (turn.liveStream === 'text') { phase = 'out'; action = '正在写回答'; }
    else if (runtime.state === 'starting') { phase = 'think'; action = isAgy ? '正在提交给 Antigravity' : '正在提交给 Claude'; }
    else {
      phase = 'think'; action = turn.liveStream === 'thinking' ? '正在思考' : '在想下一步';
      if (thinking?.chars) action += ' · 已 ' + fmtChars(thinking.chars) + ' 字';
      if (thinking?.since) actionSince = thinking.since;
      // 工具刚做完、模型还没开口（实测常有 5–10 秒）：「在想下一步」后面挂从上一步结束算起的计时，不是一行静止的字。
      else if (turn.liveStream !== 'thinking') {
        const lastDone = Math.max(0, ...tools.map(t => Number(t.completedAt) || 0));
        if (lastDone > 0) actionSince = lastDone;
      }
    }
    const counts = {};
    for (const a of activities) if (a.status === 'completed' || a.status === 'failed') {
      const k = KIND_SHORT[a.kind] || KIND_SHORT.other; counts[k] = (counts[k] || 0) + 1;
    }
    const since = Number(runtime.startedAt) || Number(turn.ts) || now;
    return { live: true, phase, badge: runtime.cancellation?.status === 'pending' ? '停止中'
      : phase === 'wait' && !requests.length ? '等你回答' : { think: '思考中', run: '工作中', wait: '等你批准', out: '输出中' }[phase], action,
      counts: Object.entries(counts).map(([k, v]) => k + ' ' + v).join(' · '), since,
      // W-C：待办 / ACP 计划进度并入实况条（Claude TodoWrite 与 Antigravity planEntries 共用读法）。
      todo: require('./turn-info').todoProgress(turn.toolCalls, turn.planEntries),
      streaming: turn.liveStream === 'text', requests: isAgy ? [] : requests, files, ctx: contextPct(turn, session),
      // 流式观感（2026-12-02）：思考实况、本轮已输出 token、当前这一步的计时、参数正在写。
      thinking: phase === 'think' ? thinking : null, tokens: liveTokens(turn), actionSince, actionTyping,
      backend: session.runtimeBackend,
      viewer: require('../core/session-observer-policy').isSessionViewer(session) };
  }
  const outcome = turn.deliveryContext?.stopReason || turn.stopReason || turn.nativeOutcome;
  if (!END.has(outcome)) return files.length ? { live: false, files } : null;
  // 方案 A：这张卡是当前这一轮、前台已答完而后台还在跑——卡片底部写「等后台：…」，免得看着像已经交付完。
  const rt = session.nativeRuntime;
  // Antigravity 的轮次按 providerTurnId（没有时 userMessageId）对上运行态，与下面「等待回执」同一口径；
  // 它的后台状态由 nativeRuntime.background 投影（P0-8），不再整类跳过。
  const turnKey = isAgy ? turn.providerTurnId || turn.userMessageId : turn.userMessageId;
  const bgInfo = rt?.background && rt.connection === 'connected' && !(rt.requests || []).length && turnKey
    && (turnKey === rt.turnId || turnKey === rt.userMessageId)
    ? require('../core/session-activity').backgroundOf(session, null) : null;
  const background = bgInfo ? { label: bgInfo.label, since: bgInfo.since || now } : null;
  const current = rt && turnKey && (turnKey === rt.turnId || turnKey === rt.userMessageId)
    && !['running', 'starting', 'waiting'].includes(rt.state);
  const wait = current && outcome === 'completed' ? require('./session-waits').waitChipModel(session, turn, { now }) : null;
  const durationMs = Number.isFinite(turn.durationMs) ? turn.durationMs
    : (turn.tsEnd > turn.ts ? turn.tsEnd - turn.ts : null);
  const details = turn.claudeDetails || (isAgy ? require('./turn-info').agyTurnDetails(turn) : null);
  return { live: false, outcome, durationMs, files, tests: testSummary(turn.toolCalls), ctx: contextPct(turn, session), ctxTitle: contextTitle(turn, session),
    usage: turn.usage || null, costUsd: Number(turn.costUsd) > 0 ? Number(turn.costUsd) : null,
    // W-C（renderer/turn-info.js）：缓存命中、思考、会话累计费用与行末详细信息按钮。
    details, turnId: turn.id || '', backend: session.runtimeBackend, ...(background ? { background } : {}), ...(wait ? { wait } : {}),
    // Antigravity 的「批准记录 / 协作」按钮有数据才出（P1-5）。
    ...(isAgy ? { infoAvailable: require('./turn-info').infoPanelsAvailable(turn, session) } : {}) };
}

function liveCardSignature(model) {
  if (!model) return '';
  return JSON.stringify([model.live, model.phase, model.action, model.counts, model.streaming, model.viewer,
    model.thinking ? [model.thinking.chars, model.thinking.tail.length] : null, model.tokens ? model.tokens.n : null, model.actionSince, model.actionTyping,
    (model.requests || []).map(r => [r.id, r.epoch]), (model.files || []).map(f => [f.path, f.added, f.removed, f.running]),
    model.outcome, model.durationMs, model.tests?.text, model.ctx, model.ctxTitle, model.costUsd, model.details ? JSON.stringify(model.details) : null,
    model.todo ? [model.todo.done, model.todo.total, model.todo.current] : null,
    model.background ? [model.background.label, model.background.since] : null,
    model.wait ? require('./session-waits').waitSignature(model.wait) : null]);
}

// 会话运行态里影响卡片实况的部分（阶段、批准请求、当前轮）；变了就要重画那张卡。
function runtimeLiveSignature(runtime) {
  if (!runtime) return '';
  return JSON.stringify([runtime.state, runtime.turnId || null, runtime.cancellation?.status || null,
    (runtime.requests || []).map(r => r.id), (runtime.backgroundActivities || []).map(a => a && [a.id, a.state]),
    // 后台标签、条数与条目内容变化都要重画（Antigravity 的后台快照是 { count, label, since, items }，复审 P2-1）。
    runtime.background ? [(runtime.background.tasks || []).map(t => t && t.id), runtime.background.label || null,
      Number(runtime.background.count) || 0,
      (runtime.background.items || []).map(i => i && [i.id || i.toolCallId || null, i.label || i.title || null, i.kind || null]),
      runtime.background.since || 0] : null]);
}

// 停止已发出、等引擎收尾：超过 2 秒说明在等什么。
function stoppingText(runtime, now = Date.now(), engine = 'Claude') {
  const at = Number(runtime.cancellation?.requestedAt) || 0;
  const waited = at ? now - at : 0;
  return waited >= 2000 ? `正在停止 · 等 ${engine} 收尾 ${Math.round(waited / 1000)} 秒` : '正在停止…';
}

// 输入框状态行：状态点 + 当前动作 + 计时 + 上下文；给结构化 Claude / Antigravity 正在跑的回合用，其他情况返回 null。
function composerLiveStatus(session, { activeTool = null, turn = null, now = Date.now() } = {}) {
  // 与侧栏雷达同一份），不从回合记录另算；turn 只用来判断「输出中 / 思考中」和取上下文占用，可不传。
  const runtime = session?.nativeRuntime;
  if (!LIVE_BACKENDS.has(session?.runtimeBackend) || !runtime || !LIVE_STATES.has(runtime.state)) return null;
  const isAgy = session.runtimeBackend === 'agy-acp';
  // 前台已答完、只剩后台子 Agent / 命令在跑（runtime.background）：不是「在想下一步」，交给状态行说「等后台任务」。
  if (runtime.background && !(runtime.requests || []).length) return null;
  const liveTurn = turn && isLiveTurn(turn, session) ? turn : null;
  const pendingRequests = runtime.cancellation?.status === 'pending' ? [] : runtime.requests || [];
  const requests = pendingRequests.filter(r => APPROVAL_METHODS.has(r.method));
  const asking = pendingRequests.find(r => ASK_METHODS.has(r.method));
  let phase, text;
  const compacting = runtime.compacting && Number(runtime.compacting.startedAt) > 0 ? runtime.compacting : null;
  if (runtime.cancellation?.status === 'pending') { phase = 'think'; text = stoppingText(runtime, now, isAgy ? 'Antigravity' : 'Claude'); }
  else if (compacting && !requests.length && !asking) {
    phase = 'think';
    text = compacting.trigger === 'auto' ? '上下文快满 · 自动压缩中' : '压缩中';
  } else if (requests.length) {
    const target = approvalTarget(requests[0]);
    phase = 'wait'; text = '等你批准 · ' + actionText(target).replace(/^正在/, '');
  } else if (asking) { phase = 'wait'; text = askText(asking); }
  else if (activeTool?.name && liveTurn?.liveStream !== 'text') {
    const kind = normalizeToolActivity({ name: activeTool.name, input: activeTool.kind ? { kind: activeTool.kind } : {} }).kind;
    const verb = KIND_VERB[kind];
    const detail = String(activeTool.detail || '').trim();
    phase = 'run'; text = verb ? '正在' + verb + (detail ? ' ' + detail : '') : '正在调用 ' + activeTool.name + (detail ? ' ' + detail : '');
  } else if (liveTurn?.liveStream === 'text') { phase = 'out'; text = '正在写回答'; }
  else if (runtime.state === 'starting') { phase = 'think'; text = isAgy ? '正在提交给 Antigravity' : '正在提交给 Claude'; }
  else { phase = 'think'; text = liveTurn?.liveStream === 'thinking' ? '正在思考' : '在想下一步'; }
  // W-C：限流 / 过载重试（system api_retry，下一帧输出到来时引擎侧自动清掉）。
  const retry = require('./turn-info').retryText(runtime);
  if (retry) text += ' · ' + retry;
  // 提交后、回合开始前 startedAt 被清成 0：从提交时刻算，不让「正在提交给 Claude · 0s」原地不动（复测发现）。
  const since = compacting ? Number(compacting.startedAt)
    : Number(runtime.startedAt) || Number(runtime.submission?.submittedAt) || Number(runtime.cancellation?.requestedAt) || now;
  const ctx = (liveTurn && contextPct(liveTurn, session)) ?? (Number.isFinite(session?.contextPct) ? Math.round(session.contextPct) : null);
  const elapsed = compacting ? '已用 ' + Math.max(0, Math.floor((now - since) / 1000)) + ' 秒' : fmtElapsed(now - since);
  return { phase, tone: phase === 'wait' ? 'wait' : 'run', text, elapsed, since, ctx, ...(compacting ? { compacting: true } : {}), ...(retry ? { retry } : {}) };
}

// ── 渲染（HTML 字符串，和卡片渲染器同一风格） ──
function permText(request) {
  const input = request.raw?.input || {};
  const tool = request.params?.toolName || request.raw?.tool_name || '工具';
  if (tool === 'Bash') return ['想运行', String(input.command || '').split('\n')[0]];
  if (EDIT_TOOLS.has(tool)) return ['想修改', path.basename(String(input.file_path || input.notebook_path || '').replace(/\\/g, '/'))];
  if (tool === 'WebFetch') return ['想打开', input.url || ''];
  const detail = normalizeToolActivity({ name: tool, input }).detail;
  return ['想使用 ' + tool, detail || ''];
}
// 拒绝时附的一句意见：卡片每次重画都会重建批准框，打了一半的字按请求 id 记在这里，重画后原样填回。
const permNotes = new Map();
function setPermNote(requestId, text) {
  const key = String(requestId);
  if (text) permNotes.set(key, String(text)); else permNotes.delete(key);
  if (permNotes.size > 50) permNotes.delete(permNotes.keys().next().value);
}
function permNote(requestId) { return permNotes.get(String(requestId)) || ''; }
function diffPre(h, esc) {
  return `<pre class="turn-diff" data-copy-exclude>${h.lines.map(([sign, text]) => `<span class="d${sign === '+' ? 'a' : sign === '-' ? 'r' : 'c'}">${esc(sign + ' ' + text)}</span>`).join('\n')}${h.clipped ? '\n<span class="dc">… 只显示前 200 行</span>' : ''}</pre>`;
}
// 批准框里「要做什么」的完整内容：多行命令给全文、改文件给差异、其余工具给参数，都可折叠。
function permDetail(request, esc) {
  const input = request.raw?.input || {};
  const tool = request.params?.toolName || request.raw?.tool_name || '';
  if (tool === 'Bash') {
    const command = String(input.command || '');
    const lines = command.split('\n').length;
    if (lines < 2 && command.length <= 120) return '';
    return `<details class="turn-perm-full"${lines <= 12 ? ' open' : ''}><summary>完整命令${lines > 1 ? '（' + lines + ' 行）' : ''}</summary><pre class="turn-perm-pre" data-copy-exclude>${esc(command)}</pre></details>`;
  }
  if (EDIT_TOOLS.has(tool)) {
    const diff = editDiff(tool, input);
    if (!diff || !diff.hunks.length) return '';
    const shown = diff.hunks.reduce((n, h) => n + h.lines.length, 0);
    return `<details class="turn-perm-full turn-perm-diff"${shown <= 40 ? ' open' : ''}><summary>改动预览 <i>+${esc(diff.added)}</i> <u>−${esc(diff.removed)}</u> · ${esc(diff.file_path)}</summary>${diff.hunks.map(h => diffPre(h, esc)).join('<hr class="turn-diff-sep">')}${diff.moreHunks ? `<div class="turn-perm-desc">另有 ${esc(diff.moreHunks)} 处改动未显示</div>` : ''}</details>`;
  }
  const keys = Object.keys(input).filter(k => k !== 'description');
  if (!keys.length) return '';
  return `<details class="turn-perm-full"><summary>查看参数</summary><pre class="turn-perm-pre" data-copy-exclude>${esc(JSON.stringify(input, null, 2))}</pre></details>`;
}
function isPlanApproval(request) {
  return (request.params?.toolName || request.raw?.tool_name) === 'ExitPlanMode';
}
// options.renderMarkdown：卡片渲染器传入的 Markdown 渲染（计划正文用）；不传时按纯文本显示。
function renderPermBoxes(model, esc, options = {}) {
  if (!model?.requests?.length) return '';
  return model.requests.map(request => {
    const disabled = model.viewer ? ' disabled' : '';
    const attrs = `data-request-id="${esc(request.id)}" data-epoch="${esc(request.epoch)}" data-submission-id="${esc(request.submissionId || '')}"`;
    const note = esc(permNote(request.id));
    const error = '<span class="turn-perm-error" role="alert"></span>';
    if (isPlanApproval(request)) {
      // 计划审批（ExitPlanMode）：给计划正文与终端同样的三个选择；批准后 Claude 自己退出计划模式（2.1.322 实测）。
      const plan = String(request.raw?.input?.plan || '');
      const body = plan ? (typeof options.renderMarkdown === 'function' ? options.renderMarkdown(plan) : `<pre class="turn-perm-pre">${esc(plan)}</pre>`)
        : '<div class="turn-perm-desc">Claude 没有附上计划正文</div>';
      return `<div class="turn-perm turn-perm-plan" role="group" aria-label="Claude 计划待批准" ${attrs}>
      <div class="turn-perm-line">Claude 拟好了计划，请你审阅</div>
      <div class="turn-perm-plan-body">${body}</div>
      <textarea class="turn-perm-note" rows="2" placeholder="修改意见（点「带意见打回」时发给 Claude，可不填）" aria-label="计划修改意见"${disabled}>${note}</textarea>
      <div class="turn-perm-acts"><button type="button" class="turn-perm-btn primary" data-action="perm-allow"${disabled} title="退出计划模式开始执行，改文件前仍逐个询问">批准并执行</button><button type="button" class="turn-perm-btn" data-action="perm-allow-edits"${disabled} title="退出计划模式开始执行，本会话内改文件不再询问">批准并自动改文件</button><button type="button" class="turn-perm-btn" data-action="perm-deny"${disabled} title="留在计划模式，把意见发给 Claude 重新规划">带意见打回</button>${error}</div>
    </div>`;
    }
    const [verb, what] = permText(request);
    const suggestions = Array.isArray(request.params?.suggestions) && request.params.suggestions.length;
    const desc = request.raw?.input?.description ? `<div class="turn-perm-desc">${esc(request.raw.input.description)}</div>` : '';
    return `<div class="turn-perm" role="group" aria-label="Claude 请求权限" ${attrs}>
      <div class="turn-perm-line">Claude ${esc(verb)} <code title="${esc(JSON.stringify(request.raw?.input || {}, null, 2))}">${esc(what || '（无参数）')}</code></div>${desc}${permDetail(request, esc)}
      <div class="turn-perm-acts"><button type="button" class="turn-perm-btn primary" data-action="perm-allow"${disabled}>允许</button>${suggestions ? `<button type="button" class="turn-perm-btn" data-action="perm-allow-session"${disabled} title="按 Claude 建议的规则，本会话内同类操作不再询问">本会话都允许</button>` : ''}<button type="button" class="turn-perm-btn" data-action="perm-deny"${disabled}>拒绝</button><input type="text" class="turn-perm-note" placeholder="拒绝理由（可选，发给 Claude）" aria-label="拒绝理由" value="${note}"${disabled}>${error}</div>
    </div>`;
  }).join('');
}
function renderLiveStrip(model, esc, stepsHtml) {
  if (!model?.live) return '';
  const icon = model.phase === 'wait' ? '<span class="turn-live-pause">⏸</span>' : '<span class="turn-live-spin" aria-hidden="true"></span>';
  const stepTimer = model.actionSince ? ` <span class="turn-live-step-timer">· <span class="turn-live-timer" data-live-since="${esc(model.actionSince)}">${esc(fmtElapsed(Date.now() - model.actionSince))}</span></span>` : '';
  const tokens = model.tokens ? `<span class="turn-live-tok" title="${model.tokens.approx ? '本轮已输出 token（按已收字数估算）' : '本轮已输出 token'}">${model.tokens.approx ? '约 ' : ''}${esc(fmtTokens(model.tokens.n))} token</span> · ` : '';
  // 正在流的思考：浅色小字，只露最近一两行，新字由卡片打字机逐字补出（renderer/card-stream-typer.js）。
  const think = model.thinking?.tail ? `<div class="turn-live-think" aria-live="off"><div class="turn-live-think-text" data-stream-typer="think" data-stream-total="${esc(model.thinking.chars)}">${esc(model.thinking.tail)}</div></div>` : '';
  return `<details class="turn-live" data-live-phase="${esc(model.phase)}">
    <summary class="turn-live-line" title="点开看每一步"><span class="turn-live-badge ${esc(model.phase)}">${icon}${esc(model.badge)}</span><span class="turn-live-now${model.actionTyping ? ' typing' : ''}">${esc(model.action)}${stepTimer}</span>${model.todo ? `<span class="turn-live-todo" title="${esc(model.todo.title)}">${esc(model.todo.text)}</span>` : ''}<span class="turn-live-done">${esc(model.counts || '刚开始')} · ${tokens}<span class="turn-live-timer" data-live-since="${esc(model.since)}">${esc(fmtElapsed(Date.now() - model.since))}</span></span></summary>
    <div class="turn-live-steps">${stepsHtml || '<div class="turn-live-empty">还没有工具步骤</div>'}</div>
  </details>${think}`;
}
// 卡片底部「等后台」一行：慢转的虚线圈 + 在等什么 + 已等多久（计时由卡片的实况计时器原地走）。
function renderBackgroundWait(model, esc) {
  const bg = model && !model.live ? model.background : null;
  if (!bg) return '';
  return `<div class="turn-bg-wait" role="status"><i class="turn-bg-ring" aria-hidden="true"></i><b>等后台：</b><span class="turn-bg-what" title="${esc(bg.label)}">${esc(bg.label)}</span>`
    + `<span class="turn-bg-meta">· 已等 <span class="turn-live-timer" data-live-since="${esc(bg.since)}">${esc(fmtElapsed(Date.now() - bg.since))}</span> · 跑完会自动接着汇报</span></div>`;
}
function renderFileChips(model, esc) {
  if (!model?.files?.length) return '';
  return `<div class="turn-files" aria-label="本轮改过的文件">${model.files.map(file => `<details class="turn-file${file.running ? ' running' : ''}"><summary class="turn-file-chip" title="${esc(file.path)}">${esc(file.name)} <i>+${esc(file.added)}</i> <u>−${esc(file.removed)}</u></summary>
    <div class="turn-file-diff"><div class="turn-file-path"><a href="#" class="rt-file-link" data-path="${esc(file.path)}">${esc(file.path)}</a></div>${file.hunks.map((h, i) => `<pre class="turn-diff" data-copy-exclude>${h.lines.map(([sign, text]) => `<span class="d${sign === '+' ? 'a' : sign === '-' ? 'r' : 'c'}">${esc(sign + ' ' + text)}</span>`).join('\n')}${h.clipped ? '\n<span class="dc">… 只显示前 200 行</span>' : ''}</pre>${i < file.hunks.length - 1 ? '<hr class="turn-diff-sep">' : ''}`).join('')}</div></details>`).join('')}</div>`;
}
function renderDoneChip(model, esc) {
  if (!model || model.live || !model.outcome) return '';
  if (model.wait) return require('./session-waits').renderWaitChip(model.wait, esc);
  // 前台答完、后台还在跑：不写「已完成」，免得和卡片底部的「等后台」打架。
  const label = model.background && model.outcome === 'completed' ? '✓ 已答完 · 后台在跑'
    : { completed: '✓ 已完成', interrupted: '■ 已中断', failed: '✗ 失败' }[model.outcome];
  const time = Number.isFinite(model.durationMs) ? ' · ' + fmtElapsed(model.durationMs) : '';
  return `<span class="turn-done-chip ${esc(model.outcome)}">${esc(label + time)}</span>`;
}
// lead 打头（等回执胶囊 + 看进展），其余按优先级排成一行：上下文 → 用量 → 思考 → 费用 → tail（速度、工具、时间）。
// 放不下时从末尾整项隐去（不截成「1…」这种半截字），等回执与上下文始终在。
function footStatusRow(lead, items, iconsHtml = '') {
  const span = ([cls, inner]) => `<span class="foot-item${cls ? ' ' + cls : ''}">${inner}</span>`;
  const list = items.filter(Boolean);
  // 上下文钉在等回执后面、不参与折行，窄到只剩一两项时也在。
  const pinned = list.filter(([cls]) => cls === 'foot-ctx').map(span).join('');
  const rest = list.filter(([cls]) => cls !== 'foot-ctx').map(span).join('');
  return `<div class="turn-foot-meta has-status" data-copy-exclude>${lead || ''}${pinned}<span class="foot-items">${rest}</span>${iconsHtml}</div>`;
}
function renderFootMeta(model, esc, status = null) {
  if (!model || model.live || !model.outcome) return '';
  const parts = [];
  const info = require('./turn-info');
  if (status) {
    const items = [];
    if (model.ctx !== null && model.ctx !== undefined) items.push(['foot-ctx', `<span title="${esc('本轮结束时上下文已用' + (model.ctxTitle ? '：' + model.ctxTitle : ''))}">上下文 ${esc(model.ctx)}%</span>`]);
    if (model.usage && (model.usage.input_tokens || model.usage.output_tokens)) {
      const cache = info.cacheChip(model.details, esc);
      items.push(['', `<span title="本轮输入 / 输出 token">⇡ ${esc(fmtTokens(model.usage.input_tokens))} ⇣ ${esc(fmtTokens(model.usage.output_tokens))}</span>` + (cache ? ' ' + cache : '')]);
    }
    const think = info.thinkingChip(model.details, esc);
    if (think) items.push(['', think]);
    if (model.files?.length) items.push(['', `改 ${esc(model.files.length)} 个文件`]);
    if (model.tests) items.push([model.tests.failed ? 'bad' : 'good', esc(model.tests.text)]);
    if (model.costUsd) items.push(['', `<span class="turn-info-cost" title="${esc(info.costTitle(model, model.details))}">$${esc(model.costUsd < 0.01 ? model.costUsd.toFixed(4) : model.costUsd.toFixed(2))}</span>`]);
    for (const item of status.tail || []) if (item) items.push(item);
    return footStatusRow(status.lead, items, info.infoButtonsHtml(model.turnId, esc, model.backend, model.infoAvailable));
  }
  if (model.usage && (model.usage.input_tokens || model.usage.output_tokens)) {
    const cache = info.cacheChip(model.details, esc);
    parts.push(`<span title="本轮输入 / 输出 token">⇡ ${esc(fmtTokens(model.usage.input_tokens))} ⇣ ${esc(fmtTokens(model.usage.output_tokens))} token</span>` + (cache ? ' ' + cache : ''));
  }
  const thinking = info.thinkingChip(model.details, esc);
  if (thinking) parts.push(thinking);
  if (model.ctx !== null && model.ctx !== undefined) parts.push(`<span title="${esc('本轮结束时上下文已用' + (model.ctxTitle ? '：' + model.ctxTitle : ''))}">上下文 ${esc(model.ctx)}%</span>`);
  if (model.files?.length) parts.push(`<span>改 ${esc(model.files.length)} 个文件</span>`);
  if (model.tests) parts.push(`<span class="${model.tests.failed ? 'bad' : 'good'}">${esc(model.tests.text)}</span>`);
  if (model.costUsd) parts.push(`<span class="turn-info-cost" title="${esc(info.costTitle(model, model.details))}">$${esc(model.costUsd < 0.01 ? model.costUsd.toFixed(4) : model.costUsd.toFixed(2))}</span>`);
  // W-C：行末小图标按钮（Claude 7 项；Antigravity 4 项：启动加载 / 联网 / 文件 / 时间拆分），点开浮层。
  // 2026-12-03：图标平时不显示，悬停卡片或键盘聚焦时出现在行末（见 turn-info.css）。
  return `<div class="turn-foot-meta" data-copy-exclude>${parts.join('<span class="sep">·</span>')}${info.infoButtonsHtml(model.turnId, esc, model.backend, model.infoAvailable)}</div>`;
}

// 批准请求的唯一回应入口（卡片权限卡、侧栏「允许」共用）：按点击当下会话里的同一条请求回应，
// 走 claude-native:respond（与输入框旁旧表单同一 IPC）。action: 'allow' | 'allow-session' | 'allow-edits' | 'deny'。
// 「本会话都允许」= 采用 Claude 随请求给出的 permission_suggestions；没有建议时退回本次允许。
// note：拒绝时附给 Claude 的一句意见（计划审批里就是修改意见），空则按默认「用户拒绝」。
// 拒绝附言按终端同款措辞交回：引擎把 message 原样放进工具结果，光秃秃一句话会被模型当成工具输出里的指令而不予理会
// （2026-12-01 Haiku 真机：「That text came from the tool result, not from you, so I'm ignoring it」）。
const DENY_WITH_NOTE = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, "
  + 'the new_string was NOT written to the file). To tell you how to proceed, the user said:\n';
function claudePermissionDecision(request, action, note = '') {
  if (action === 'deny') {
    const message = String(note || '').trim();
    return message ? { behavior: 'deny', message: DENY_WITH_NOTE + message } : { behavior: 'deny' };
  }
  if (action === 'allow-edits') {
    // 计划审批的「批准并自动改文件」：与终端同一选项，切到 acceptEdits，只在本会话生效。
    return { behavior: 'allow', updatedInput: request.raw?.input,
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] };
  }
  return { behavior: 'allow', updatedInput: request.raw?.input,
    ...(action === 'allow-session' && Array.isArray(request.params?.suggestions) && request.params.suggestions.length
      // Claude 给的建议规则常带 destination: localSettings / projectSettings，原样回传会把规则永久写进项目
      // .claude/settings*.json。「本会话都允许」只在本会话生效：每条建议的落点一律改写成 session。
      ? { updatedPermissions: request.params.suggestions.map(rule => ({ ...rule, destination: 'session' })) } : {}) };
}
async function respondClaudePermission(ipc, session, requestId, action, note = '') {
  const request = (session?.nativeRuntime?.requests || []).find(r => String(r.id) === String(requestId));
  if (!request || !ipc) throw new Error('这条请求已结束');
  const result = await ipc.invoke('claude-native:respond', { sessionId: session.id, requestId: request.id,
    epoch: request.epoch, submissionId: request.submissionId, decision: claudePermissionDecision(request, action, note) });
  if (!result?.ok) throw new Error(result?.error || '操作未确认');
  setPermNote(requestId, '');
  return result;
}

module.exports = { liveTokens, liveThinking, DENY_WITH_NOTE, claudePermissionDecision, respondClaudePermission, setPermNote, permNote, isPlanApproval, permDetail, liveCardModel, liveCardSignature, runtimeLiveSignature, composerLiveStatus, isLiveTurn, changedFiles, testSummary, hunk, fmtElapsed,
  renderLiveStrip, renderPermBoxes, renderFileChips, renderDoneChip, renderFootMeta, footStatusRow, renderBackgroundWait };
