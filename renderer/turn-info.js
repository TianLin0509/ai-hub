'use strict';
// 以及输入框状态行的「停止原因 / 重试第 N 次」。数据只取引擎真实给出的（core/claude-turn-details.js、nativeRuntime），
// 拿不到就不显示该项，绝不编造。浮层内容由纯函数生成（便于单测），install() 负责点击、定位与关闭。

const path = require('path');

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(v));
}
function fmtMs(ms) {
  const v = Math.max(0, Number(ms) || 0);
  if (v < 1000) return Math.round(v) + 'ms';
  const s = v / 1000;
  if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + 's';
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return m < 60 ? `${m}m${String(r).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}
function fmtUsd(v) { return '$' + (v < 0.01 ? v.toFixed(4) : v.toFixed(2)); }
const pct = (part, whole) => whole > 0 ? Math.round(part / whole * 100) : 0;

// ── A. 用量行追加项 ──
function cacheChip(details, esc) {
  const c = details && details.cache;
  if (!c || c.hitPct === null || c.hitPct === undefined) return '';
  const total = c.read + c.write + c.fresh;
  const tip = `缓存命中率 = 缓存读取 / (新输入 + 缓存读取 + 缓存写入)\n缓存读取 ${c.read.toLocaleString()} · 缓存写入 ${c.write.toLocaleString()} · 新输入 ${c.fresh.toLocaleString()}（共 ${total.toLocaleString()} token）`;
  return `<span class="turn-info-cache" title="${esc(tip)}">缓存 ${esc(c.hitPct)}%</span>`;
}
function thinkingChip(details, esc) {
  const t = details && details.thinking;
  if (!t || (!t.ms && !t.tokens)) return '';
  const text = '思考' + (t.ms ? ' ' + fmtMs(t.ms) : '') + (t.tokens ? (t.ms ? ' · ' : ' ') + fmtTokens(t.tokens) : '');
  const tip = [t.ms ? `思考块流式输出合计 ${fmtMs(t.ms)}` : '', t.tokens ? `引擎报告的思考 token ${Number(t.tokens).toLocaleString()}` : ''].filter(Boolean).join('\n');
  return `<span class="turn-info-think" title="${esc(tip)}">${esc(text)}</span>`;
}
function costTitle(model, details) {
  const lines = ['Claude 报告的本轮费用（订阅号为折算值）'];
  if (details && details.sessionCostUsd) lines.push(`本会话累计 ${fmtUsd(details.sessionCostUsd)}（Claude 本次启动以来）`);
  return lines.join('\n');
}

// ── C. 行末小图标按钮 ──
const ICON = {
  context: '<path d="M4 6h16M4 12h10M4 18h6"/>',
  init: '<path d="M12 3v9l6 3"/><circle cx="12" cy="12" r="9"/>',
  web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
  files: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>',
  timing: '<path d="M4 20h16"/><rect x="6" y="11" width="3" height="7"/><rect x="11" y="6" width="3" height="12"/><rect x="16" y="14" width="3" height="4"/>',
  approvals: '<path d="M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z"/><path d="M9 12l2 2 4-4"/>',
  team: '<circle cx="8" cy="8" r="3"/><circle cx="17" cy="9" r="2.5"/><path d="M3 20c0-3 2.5-5 5-5s5 2 5 5M14 20c0-2.5 1.5-4 3-4s3 1.5 3 4"/>',
};
const PANELS = [
  ['context', '上下文构成'], ['init', '启动加载'], ['web', '联网'], ['files', '文件'],
  ['timing', '时间拆分'], ['approvals', '批准记录'], ['team', '协作'],
];
const AGY_PANELS = new Set(['init', 'web', 'files', 'timing']);
// 批准记录与协作两个浮层 Antigravity 补回（P1-5）：有数据（本会话批过权限 / 本轮用了子 Agent）才出按钮，没数据不占位置。
const AGY_DATA_PANELS = new Set(['approvals', 'team']);
function infoPanelsAvailable(turn, session) {
  return { approvals: !!(session && session.nativeRuntime && Array.isArray(session.nativeRuntime.approvals) && session.nativeRuntime.approvals.length),
    team: subAgents(turn).length > 0 };
}
function agyTurnDetails(turn) {
  const u = turn && turn.usage;
  if (!u || typeof u !== 'object') return null;
  const read = Number(u.cache_read_input_tokens) || 0;
  const write = Number(u.cache_creation_input_tokens) || 0;
  const rawIn = Number(u.input_tokens) || 0;
  const fresh = Math.max(0, rawIn - read - write);
  const totalIn = read + write + fresh;
  const cache = (read > 0 || write > 0) && totalIn > 0
    ? { read, write, fresh, hitPct: Math.round(read / totalIn * 100) }
    : null;
  const thinkTokens = Number(u.thinking_tokens ?? u.reasoning_output_tokens) || 0;
  const thinking = thinkTokens > 0 ? { ms: 0, tokens: thinkTokens } : null;
  if (!cache && !thinking) return null;
  return { ...(cache ? { cache } : {}), ...(thinking ? { thinking } : {}) };
}
function infoButtonsHtml(turnId, esc, backend = null, available = null) {
  const list = backend === 'agy-acp'
    ? PANELS.filter(([key]) => AGY_PANELS.has(key) || (AGY_DATA_PANELS.has(key) && !!(available && available[key])))
    : PANELS;
  return `<span class="turn-info-btns" role="toolbar" aria-label="本轮详细信息">${list.map(([key, label]) =>
    `<button type="button" class="turn-info-btn" data-turn-info="${key}" data-turn-id="${esc(turnId || '')}" title="${esc(label)}" aria-label="${esc(label)}" aria-haspopup="dialog"><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[key]}</svg></button>`).join('')}</span>`;
}

// ── B. 输入框状态行 ──
// 负责人 #1569 P2-5：与 core/session-status-summary 同一句（claudeApiRetrySummary：属于本轮才算），
// 输入框状态行要么走实况（这里拼进去）要么走状态摘要（那边拼），同一时刻只出现一次。
function retryText(runtime) {
  if (!runtime || !runtime.apiRetry || !(Number(runtime.apiRetry.attempt) > 0)) return '';
  try { return require('../core/claude-native-runtime').claudeApiRetrySummary(runtime); } catch { return ''; }
}
// 最近一轮非正常结束时的一句话（正常结束不显示）。turns：会话的回合（Map 或数组），取最后一条结构化 Claude 回答。
function lastStopNotice(turns) {
  const list = turns ? [...(typeof turns.values === 'function' ? turns.values() : turns)] : [];
  const last = list.filter(t => t && t.role === 'assistant').at(-1);
  const stop = last && last.claudeDetails && last.claudeDetails.stop;
  return stop ? require('../core/claude-turn-details').abnormalStopText(stop) : null;
}

// ── C. 浮层内容（纯函数：数据 → { title, html }） ──
const empty = (text) => `<div class="turn-info-empty">${text}</div>`;

function contextPanel(session, esc) {
  const b = session && session.nativeRuntime && session.nativeRuntime.contextBreakdown;
  if (!b || !Array.isArray(b.categories) || !b.categories.length) return { title: '上下文构成', html: empty('还没有拿到 Claude 的上下文明细（每轮结束后读取一次）') };
  const max = Number(b.maxTokens) || b.categories.reduce((a, c) => a + c.tokens, 0);
  const shown = b.categories.filter(c => c.kind !== 'deferred' && c.tokens > 0);
  const bar = shown.map(c => `<i class="ctx-${esc(c.kind)}" data-cat="${esc(c.id)}" style="width:${Math.max(0.4, c.tokens / max * 100).toFixed(2)}%" title="${esc(c.name)} ${fmtTokens(c.tokens)}"></i>`).join('');
  const rows = shown.map(c => `<tr><td><i class="sw ctx-${esc(c.kind)}" data-cat="${esc(c.id)}"></i>${esc(c.name)}</td><td>${fmtTokens(c.tokens)}</td><td>${pct(c.tokens, max)}%</td></tr>`).join('');
  const deferred = b.categories.filter(c => c.kind === 'deferred' && c.tokens > 0);
  const room = Number.isFinite(b.autoCompactThreshold) && Number.isFinite(b.totalTokens) ? b.autoCompactThreshold - b.totalTokens : null;
  const head = `已用 ${fmtTokens(b.totalTokens)} / ${fmtTokens(max)}（${esc(b.percentage ?? pct(b.totalTokens, max))}%）`
    + (b.autoCompactEnabled && room !== null ? ` · 距自动压缩还有 ${fmtTokens(Math.max(0, room))}` : b.autoCompactEnabled === false ? ' · 自动压缩已关闭' : '');
  const extra = [
    b.memoryFiles && b.memoryFiles.length ? `<div class="turn-info-sub">记忆文件</div><ul class="turn-info-list">${b.memoryFiles.map(f => `<li title="${esc(f.path)}">${esc(path.basename(f.path.replace(/\\/g, '/')))} <em>${fmtTokens(f.tokens)}</em></li>`).join('')}</ul>` : '',
    b.mcpServers && b.mcpServers.length ? `<div class="turn-info-sub">MCP 工具（按服务器）</div><ul class="turn-info-list">${b.mcpServers.map(m => `<li>${esc(m.name)} <em>${fmtTokens(m.tokens)}</em></li>`).join('')}</ul>` : '',
    deferred.length ? `<div class="turn-info-note">按需加载、暂未占用：${deferred.map(c => `${esc(c.name)} ${fmtTokens(c.tokens)}`).join('，')}</div>` : '',
  ].join('');
  return { title: '上下文构成', html: `<div class="turn-info-head">${head}</div><div class="turn-info-bar">${bar}</div>`
    + `<table class="turn-info-table"><tbody>${rows}</tbody></table>${extra}`
    + `<div class="turn-info-note">数据来自 Claude 的 get_context_usage，${b.observedAt ? new Date(b.observedAt).toLocaleTimeString('zh-CN') : ''} 读取</div>` };
}

function initPanel(session, esc, memory = null) {
  const list = (items, limit = 60) => items.length ? `<div class="turn-info-chips">${items.slice(0, limit).map(x => `<span>${esc(x)}</span>`).join('')}${items.length > limit ? `<span>… 还有 ${items.length - limit} 个</span>` : ''}</div>` : '<div class="turn-info-note">无</div>';
  const memHtml = memory === null ? '<div class="turn-info-note" data-turn-info-memory>读取中…</div>'
    : memory.length ? `<ul class="turn-info-list">${memory.map(m => `<li title="${esc(m.path || '')}">${esc(m.label || path.basename(String(m.path || '').replace(/\\/g, '/')))} <em>${esc(m.status || '')}</em></li>`).join('')}</ul>`
      : '<div class="turn-info-note">没有加载证据</div>';
  if (session?.runtimeBackend === 'agy-acp') {
    const rt = session.nativeRuntime || {};
    const cmds = Array.isArray(session.acpCommands) ? session.acpCommands.map(c => c?.name).filter(Boolean) : [];
    const model = session.currentModel?.displayName || session.currentModel?.id || '';
    const effort = session.effort || '';
    const permLabels = { bypass: '全自动', default: '每步询问', 'accept-edits': '自动改文件', auto: '自动', plan: '计划模式' };
    const perm = permLabels[rt.permissionChoice || session.agyPermissionMode || 'bypass'] || rt.permissionChoice || '全自动';
    const kv = [['引擎', 'Antigravity (ACP)'], ['模型', model], ['思考档', effort], ['权限档', perm], ['通道', '结构化']]
      .filter(([, v]) => v).map(([k, v]) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`).join('');
    return { title: '启动加载', html: `<table class="turn-info-table kv"><tbody>${kv}</tbody></table>`
      + `<details class="turn-info-more"${cmds.length && cmds.length <= 20 ? ' open' : ''}><summary>引擎声明斜杠命令 ${cmds.length}</summary>${list(cmds.map(c => c.startsWith('/') ? c : '/' + c))}</details>`
      + `<div class="turn-info-sub">规则 / 记忆加载证据（Hub 记录）</div>${memHtml}` };
  }
  const caps = session && session.nativeRuntime && session.nativeRuntime.capabilities;
  if (!caps) return { title: '启动加载', html: empty('还没有收到 Claude 的启动帧') };
  const mcp = Array.isArray(caps.mcpServers) ? caps.mcpServers : [];
  const failed = s => /fail|error|needs-auth|disconnected/i.test(String(s || ''));
  const names = arr => (Array.isArray(arr) ? arr : []).map(x => typeof x === 'string' ? x : x && (x.name || x.id) || '').filter(Boolean);
  const kv = [['模型', caps.model || session.nativeRuntime.actualModel || ''], ['权限模式', caps.permissionMode || ''], ['输出风格', caps.outputStyle || ''], ['Claude Code', caps.cliVersion || '']]
    .filter(([, v]) => v).map(([k, v]) => `<tr><td>${k}</td><td>${esc(v)}</td></tr>`).join('');
  const mcpHtml = mcp.length ? `<ul class="turn-info-list">${mcp.map(s => `<li class="${failed(s.status) ? 'bad' : ''}">${esc(s.name || '')} <em>${esc(s.status || '')}</em></li>`).join('')}</ul>` : '<div class="turn-info-note">无</div>';
  return { title: '启动加载', html: `<table class="turn-info-table kv"><tbody>${kv}<tr><td>工具</td><td>${names(caps.tools).length} 个</td></tr></tbody></table>`
    + `<div class="turn-info-sub">MCP 服务器（${mcp.length}）${mcp.some(s => failed(s.status)) ? ' <b class="bad">有失败</b>' : ''}</div>${mcpHtml}`
    + `<details class="turn-info-more"><summary>工具 ${names(caps.tools).length}</summary>${list(names(caps.tools))}</details>`
    + `<details class="turn-info-more"><summary>斜杠命令 ${names(caps.commands).length}</summary>${list(names(caps.commands).map(c => c.startsWith('/') ? c : '/' + c))}</details>`
    + `<div class="turn-info-sub">子 Agent 类型（${names(caps.agents).length}）</div>${list(names(caps.agents))}`
    + `<details class="turn-info-more"><summary>Skills ${names(caps.skills).length}</summary>${list(names(caps.skills))}</details>`
    + `<div class="turn-info-sub">规则 / 记忆加载证据（Hub 记录）</div>${memHtml}` };
}

function topTools(turn) { return (turn && turn.toolCalls || []).filter(t => t && !t.parentToolUseId); }

function webPanel(turn, esc) {
  const tools = topTools(turn);
  const searches = tools.filter(t => /^(?:websearch|search_web|google_web_search)$/i.test(t.name) || (t.input?.kind === 'fetch' && (t.input?.query || t.input?.Query)));
  const fetches = tools.filter(t => /^(?:webfetch|web_fetch|read_url_content)$/i.test(t.name) || (t.input?.kind === 'fetch' && (t.input?.url || t.input?.Url)));
  const web = turn && turn.claudeDetails && turn.claudeDetails.web;
  const count = web ? web.searches : null;
  if (!searches.length && !fetches.length && !count) return { title: '联网', html: empty('本轮没有联网') };
  const q = searches.map(t => t.input && (t.input.query || t.input.Query)).filter(Boolean);
  const urls = fetches.map(t => t.input && (t.input.url || t.input.Url)).filter(Boolean);
  return { title: '联网', html: `<div class="turn-info-head">本轮搜索 ${esc(count ?? searches.length)} 次 · 抓取网页 ${urls.length} 个</div>`
    + (q.length ? `<div class="turn-info-sub">搜索词</div><ul class="turn-info-list">${q.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : '')
    + (urls.length ? `<div class="turn-info-sub">抓取的网址</div><ul class="turn-info-list urls">${urls.map(u => `<li><a href="#" class="turn-info-url" data-url="${esc(u)}" title="${esc(u)}">${esc(u)}</a></li>`).join('')}</ul>` : '')
    + (web ? '<div class="turn-info-note">搜索次数来自 Claude 本轮用量（model_usage_since_last_result）</div>' : '') };
}

const READ_TOOLS = new Set(['Read', 'NotebookRead', 'read_file', 'view_file']);
// 整会话读过 / 改过的文件：按回合顺序汇总，改过的点开看该文件全部差异。
function sessionFiles(turns) {
  const { changedFiles } = require('./turn-live-status');
  const read = new Map(), edited = new Map();
  for (const turn of turns || []) {
    if (!turn || turn.role !== 'assistant') continue;
    for (const t of topTools(turn)) {
      const isRead = READ_TOOLS.has(t.name) || t.input?.kind === 'read';
      const file = isRead && t.input && (t.input.file_path || t.input.notebook_path || t.input.path || t.input.Path || t.input.AbsolutePath || t.input.locations?.[0]?.path);
      if (file) { const key = String(file).replace(/\\/g, '/').toLowerCase(); const e = read.get(key) || { path: String(file), times: 0 }; e.times++; read.set(key, e); }
    }
    for (const f of changedFiles(turn.toolCalls)) {
      const key = String(f.path).replace(/\\/g, '/').toLowerCase();
      const e = edited.get(key) || { path: f.path, name: f.name, added: 0, removed: 0, hunks: [] };
      e.added += f.added; e.removed += f.removed; e.hunks.push(...f.hunks); edited.set(key, e);
    }
  }
  return { read: [...read.values()], edited: [...edited.values()] };
}
function filesPanel(turns, esc) {
  const { read, edited } = sessionFiles(turns);
  if (!read.length && !edited.length) return { title: '文件', html: empty('这个会话还没有读过或改过文件') };
  const diff = f => f.hunks.map(h => `<pre class="turn-diff">${h.lines.map(([sign, text]) => `<span class="d${sign === '+' ? 'a' : sign === '-' ? 'r' : 'c'}">${esc(sign + ' ' + text)}</span>`).join('\n')}${h.clipped ? '\n<span class="dc">… 只显示前 200 行</span>' : ''}</pre>`).join('<hr class="turn-diff-sep">');
  return { title: '文件', html: `<div class="turn-info-head">改过 ${edited.length} 个 · 读过 ${read.length} 个（已加载的回合）</div>`
    + (edited.length ? `<div class="turn-info-sub">改过（点开看全部差异）</div>${edited.map(f => `<details class="turn-info-file"><summary title="${esc(f.path)}">${esc(f.name)} <i>+${f.added}</i> <u>−${f.removed}</u></summary><div class="turn-info-path"><a href="#" class="rt-file-link" data-path="${esc(f.path)}">${esc(f.path)}</a></div>${diff(f)}</details>`).join('')}` : '')
    + (read.length ? `<div class="turn-info-sub">读过</div><ul class="turn-info-list">${read.map(f => `<li title="${esc(f.path)}"><a href="#" class="rt-file-link" data-path="${esc(f.path)}">${esc(path.basename(f.path.replace(/\\/g, '/')))}</a>${f.times > 1 ? ` <em>×${f.times}</em>` : ''}</li>`).join('')}</ul>` : '') };
}

// 工具执行时长：并行工具按区间并集算，不重复计。
function toolBusyMs(turn) {
  const spans = [];
  for (const t of topTools(turn)) {
    const start = Number(t.startedAt), end = Number(t.completedAt) || (Number.isFinite(Number(t.durationMs)) ? start + Number(t.durationMs) : NaN);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) spans.push([start, end]);
  }
  if (!spans.length) return null;
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0, [s, e] = spans[0];
  for (const [a, b] of spans.slice(1)) { if (a > e) { total += e - s; s = a; e = b; } else e = Math.max(e, b); }
  return total + (e - s);
}
function timingPanel(turn, esc) {
  const total = Number.isFinite(turn && turn.durationMs) ? turn.durationMs : (turn && turn.tsEnd > turn.ts ? turn.tsEnd - turn.ts : null);
  const model = turn && turn.claudeDetails && Number.isFinite(turn.claudeDetails.modelMs) ? turn.claudeDetails.modelMs
    : (turn && turn.generation && Number.isFinite(turn.generation.activeMs) ? turn.generation.activeMs : null);
  const tools = toolBusyMs(turn);
  if (!total || (model === null && tools === null)) return { title: '时间拆分', html: empty('本轮没有可拆分的计时数据') };
  const other = Math.max(0, total - (model || 0) - (tools || 0));
  const rows = [['模型生成', model, 'model'], ['工具执行', tools, 'tool'], ['其他（等批准 / 排队 / 网络）', other, 'other']].filter(([, v]) => v !== null);
  return { title: '时间拆分', html: `<div class="turn-info-head">本轮总耗时 ${fmtMs(total)}</div>`
    + `<div class="turn-info-bar">${rows.map(([n, v, k]) => `<i class="tm-${k}" style="width:${Math.max(0.5, pct(v, total))}%" title="${esc(n)} ${fmtMs(v)}"></i>`).join('')}</div>`
    + `<table class="turn-info-table"><tbody>${rows.map(([n, v, k]) => `<tr><td><i class="sw tm-${k}"></i>${esc(n)}</td><td>${fmtMs(v)}</td><td>${pct(v, total)}%</td></tr>`).join('')}</tbody></table>`
    + '<div class="turn-info-note">模型生成按每次调用或扣除工具时长计算；工具执行按工具开始到结束、并行的不重复计。</div>' };
}

function approvalsPanel(session, esc) {
  const list = (session && session.nativeRuntime && Array.isArray(session.nativeRuntime.approvals) ? session.nativeRuntime.approvals : []).slice().reverse();
  if (!list.length) return { title: '批准记录', html: empty('本会话还没有批过权限') };
  const ruleText = a => (a.rules || []).flatMap(r => (r.rules || []).map(x => x.toolName + (x.ruleContent ? `(${x.ruleContent})` : ''))).join('、') || '同类操作';
  const anySession = list.some(a => a.scope === 'session');
  return { title: '批准记录', html: `<ul class="turn-info-list approvals">${list.map(a => `<li class="${a.decision === 'deny' ? 'deny' : 'allow'}"><b>${a.decision === 'deny' ? '拒绝' : a.scope === 'session' ? '本会话都允许' : a.scope === 'auto' ? 'Hub 代批' : '允许一次'}</b> ${esc(a.tool)}${a.detail ? ': ' + esc(a.detail) : ''}`
    + `${a.scope === 'session' ? `<div class="turn-info-note">规则：${esc(ruleText(a))}</div>` : ''}<em>${new Date(a.at).toLocaleTimeString('zh-CN')}</em></li>`).join('')}</ul>`
    + (anySession ? '<div class="turn-info-note">Claude 引擎没有单独撤回「本会话都允许」的接口，这里只列不撤；这些规则只在本次 Claude 进程内有效，会话休眠后再唤醒即失效。</div>' : '') };
}

// D. 待办 / 计划进度：Claude 最近一次 TodoWrite 的 todos，或 ACP/Codex 的 planEntries（三家统一读法）→「待办/计划 3/5 · 当前：xxx」。
// Antigravity 的步骤工具 update_steps（P1-5）：卡片上工具名是标题「Run update_steps」，原始入参 rawInput.steps=[{ title, status }]，
// 完成态叫 done——映射成三家统一的 { content, status:'completed' }。
const STEP_STATUS = { done: 'completed', complete: 'completed', completed: 'completed', in_progress: 'in_progress', inProgress: 'in_progress' };
function agyStepsOf(tool) {
  const input = tool && tool.input && typeof tool.input === 'object' ? tool.input : null;
  if (!input || tool.parentToolUseId) return null;
  const named = input.name === 'update_steps' || tool.name === 'update_steps' || /\bupdate_steps$/.test(String(input.title || tool.name || ''));
  const steps = named ? ((input.rawInput && input.rawInput.steps) || (input.args && input.args.steps) || input.steps) : null;
  if (!Array.isArray(steps) || !steps.length) return null;
  return steps.filter(s => s && typeof s === 'object').map(s => ({
    content: String(s.title ?? s.content ?? s.step ?? ''), status: STEP_STATUS[s.status] || 'pending' }));
}
function todoProgress(toolCalls, planEntries = null) {
  const last = (toolCalls || []).filter(t => t && !t.parentToolUseId && t.name === 'TodoWrite' && t.input && Array.isArray(t.input.todos)).at(-1);
  const steps = last && last.input.todos.length ? null : (toolCalls || []).map(agyStepsOf).filter(s => s && s.length).at(-1) || null;
  const plan = steps || (Array.isArray(planEntries) && planEntries.length > 0 ? planEntries : null);
  const isPlan = !(last && last.input.todos.length) && !!plan;
  const todos = last && last.input.todos.length ? last.input.todos : (isPlan ? plan : null);
  if (!todos || !todos.length) return null;
  const done = todos.filter(x => x && x.status === 'completed').length;
  const doing = todos.find(x => x && (x.status === 'in_progress' || x.status === 'inProgress'));
  const current = doing ? String(doing.activeForm || doing.content || '') : '';
  const short = current.length > 24 ? current.slice(0, 23) + '…' : current;
  const label = isPlan ? '计划' : '待办';
  return { done, total: todos.length, current, text: `${label} ${done}/${todos.length}` + (short ? ` · 当前：${short}` : ''),
    title: todos.map(x => `${x.status === 'completed' ? '✓' : (x.status === 'in_progress' || x.status === 'inProgress') ? '▶' : '○'} ${x.content || x.activeForm || ''}`).join('\n') };
}

// E. 协作：Claude 自己的子 Agent（Task / Agent 工具，parent_tool_use_id 归组；m32 的 toolCalls[].subagent 给状态、进度、用量、摘要）
// + Hub 层的团队成员与 hub 命令建的会话。
function subAgents(turn) {
  const all = (turn && turn.toolCalls) || [];
  // Antigravity 的子 Agent 工具是 invoke_subagent（卡片上工具名是标题「Run invoke_subagent」，原生名在 input.name），一并认（复审 P1-3）。
  const isSubAgent = t => /^(task|agent)$/i.test(t.name) || t.input?.name === 'invoke_subagent' || /\binvoke_subagent$/i.test(String(t.name || ''));
  return all.filter(t => t && !t.parentToolUseId && isSubAgent(t)).map(t => {
    const { normalizeToolActivity } = require('../core/turn-presentation');
    const a = normalizeToolActivity(t);
    const sub = t.subagent && typeof t.subagent === 'object' ? t.subagent : {};
    const children = all.filter(c => c && c.parentToolUseId === t.id);
    const end = a.completedAt || (a.durationMs && a.startedAt ? a.startedAt + a.durationMs : null);
    const usage = sub.usage || null;
    const subStatus = String(sub.status || '');
    const status = /^(completed|done|success)$/i.test(subStatus) ? 'completed' : /fail|error|killed|stopped/i.test(subStatus) ? 'failed'
      : /run|progress|start/i.test(subStatus) ? 'running' : a.status;
    return { id: a.id, what: String(sub.description || t.input && (t.input.description || t.input.prompt) || '').slice(0, 120),
      type: String(sub.subagentType || t.input && t.input.subagent_type || ''), status,
      ms: (usage && usage.durationMs) || a.durationMs || (end && a.startedAt ? end - a.startedAt : null),
      steps: (usage && usage.toolUses) || children.length, tokens: (usage && usage.totalTokens) || null,
      now: status === 'running' ? String(sub.progress || sub.lastToolName || '') : '',
      summary: String(sub.summary || '').slice(0, 300) };
  });
}
function teamPanel(turn, session, esc, { members = [], statusOf = () => null, sessionOf = () => null } = {}) {
  const agents = subAgents(turn);
  const STATUS = { completed: '已完成', failed: '失败', running: '进行中', pending: '进行中' };
  const agentHtml = agents.length ? `<ul class="turn-info-list approvals">${agents.map(a => `<li class="${a.status === 'failed' ? 'bad' : ''}"><b>${esc(a.type || '子 Agent')}</b> ${esc(a.what)}`
    + `<em>${esc(STATUS[a.status] || a.status || '')}${a.ms ? ' · ' + fmtMs(a.ms) : ''}${a.steps ? ` · ${a.steps} 步` : ''}${a.tokens ? ' · ' + fmtTokens(a.tokens) + ' token' : ''}</em>`
    + (a.now ? `<div class="turn-info-note">正在：${esc(a.now)}</div>` : a.summary ? `<div class="turn-info-note" title="${esc(a.summary)}">${esc(a.summary.length > 120 ? a.summary.slice(0, 119) + '…' : a.summary)}</div>` : '')
    + `</li>`).join('')}</ul>`
    : '<div class="turn-info-note">本轮没有用子 Agent</div>';
  const row = m => {
    const s = sessionOf(m.sid) || {};
    const st = statusOf(m.sid) || {};
    return `<li><a href="#" class="turn-info-jump" data-session-jump="${esc(m.sid)}" title="打开这个会话">${esc(s.title || m.title || m.sid)}</a>`
      + `<em>${esc([s.kind || m.kind, m.account || s.claudeProfileLabel || s.claudeProfile || s.codexProfile || '', [st.label, st.detail].filter(Boolean).join(' · ') || (m.status === 'dismissed' ? '已离队' : '')].filter(Boolean).join(' · '))}</em></li>`;
  };
  const team = members.filter(m => m.via !== 'hub'), hub = members.filter(m => m.via === 'hub');
  const hubHtml = (title, list, none) => `<div class="turn-info-sub">${title}（${list.length}）</div>` + (list.length ? `<ul class="turn-info-list">${list.map(row).join('')}</ul>` : `<div class="turn-info-note">${none}</div>`);
  return { title: '协作', html: `<div class="turn-info-sub">Claude 子 Agent（本轮）</div>${agentHtml}`
    + hubHtml('团队成员', team, '这个会话没有招团队成员') + hubHtml('用 hub 命令建的会话', hub, '没有') };
}

// ── D. 卡片内：自动压缩提示 ──
function compactionsHtml(turn, esc) {
  const list = turn && turn.claudeDetails && turn.claudeDetails.compactions || [];
  const e = typeof esc === 'function' ? esc : s => String(s);
  return list.map(c => {
    const head = (c.trigger === 'manual' ? '已压缩上下文' : '上下文快满，已自动压缩')
      + (c.preTokens ? '：' + (c.postTokens ? fmtTokens(c.preTokens) + ' → ' + fmtTokens(c.postTokens) + ' token'
        : c.messageTokens ? '压缩前 ' + fmtTokens(c.preTokens) + ' token，对话内容压到 ' + fmtTokens(c.messageTokens) + ' token'
        : '压缩前 ' + fmtTokens(c.preTokens) + ' token') : '')
      + (c.durationMs ? ` · 用时 ${Math.round(c.durationMs / 100) / 10} 秒` : '');
    const body = c.summary ? `<details class="turn-info-compact-summary"><summary>查看摘要</summary><div class="turn-info-compact-text">${e(c.summary)}</div></details>` : '';
    return `<div class="turn-info-compact" data-copy-exclude><div class="turn-info-compact-head">${e(head)}</div>${body}</div>`;
  }).join('');
}

// 负责人 #1569 P1：网址来自模型的 WebFetch 入参（可能被提示注入），只放行 http / https。
function safeWebUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch { return null; }
}

// ── 交互：点击按钮弹出浮层（挂在 body 上，一屏内、可关闭，不新开页） ──
// cardContext(anchor) → { sessionId, turns }：按钮所在卡片属于哪个会话、该会话的回合表（主屏 / 分屏 / 群聊成员视图都按卡片归属取，
// 负责人 #1684 ②）；openPath(path, sessionId)：浮层里的文件链接用该会话的工作目录打开（#1684 ①，浮层挂在 body 上，
// 对话区的 rt-file-link 统一入口接不到）。
function install({ document: doc, window: win = doc?.defaultView, ipc, getSession, getActiveSessionId, getTurns, cardContext, openPath, selectSession, statusOf, getTeam, notify, escapeHtml }) {
  let open = null;
  const esc = typeof escapeHtml === 'function' ? escapeHtml : s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function close() { if (!open) return; open.el.remove(); open.anchor?.setAttribute?.('aria-expanded', 'false'); open = null; }
  function place(el, anchor) {
    const r = anchor.getBoundingClientRect(), vw = win?.innerWidth || 1440, vh = win?.innerHeight || 900;
    const w = el.offsetWidth, h = el.offsetHeight;
    if (!anchor.isConnected || r.width === 0 || r.bottom <= 0 || r.top >= vh) {
      el.style.left = Math.max(8, (vw - w) / 2) + 'px'; el.style.top = Math.max(8, (vh - h) / 2) + 'px';
      return;
    }
    el.style.left = Math.max(8, Math.min(vw - w - 8, r.right - w)) + 'px';
    el.style.top = (r.top - h - 6 >= 8 ? r.top - h - 6 : Math.min(vh - h - 8, r.bottom + 6)) + 'px';
  }
  function build(kind, turnId, sessionId, turnsMap) {
    const session = getSession(sessionId) || null;
    if (!turnsMap && ['web', 'files', 'timing', 'team'].includes(kind)) return { title: PANELS.find(p => p[0] === kind)?.[1] || '', html: empty('这个会话的回合还没载入，打开会话后再看') };
    const turns = turnsMap ? [...(typeof turnsMap.values === 'function' ? turnsMap.values() : turnsMap)] : [];
    const turn = (turnsMap && typeof turnsMap.get === 'function' ? turnsMap.get(turnId) : null) || turns.find(t => t && t.id === turnId) || null;
    if (kind === 'context') return contextPanel(session, esc);
    if (kind === 'init') return initPanel(session, esc, null);
    if (kind === 'web') return webPanel(turn, esc);
    if (kind === 'files') return filesPanel(turns, esc);
    if (kind === 'timing') return timingPanel(turn, esc);
    if (kind === 'approvals') return approvalsPanel(session, esc);
    if (kind === 'team') {
      const t = (getTeam && getTeam(sessionId)) || { members: [] };
      return teamPanel(turn, session, esc, { members: t.members, statusOf, sessionOf: getSession });
    }
    return { title: '', html: '' };
  }
  function show(anchor) {
    const kind = anchor.dataset.turnInfo, turnId = anchor.dataset.turnId;
    if (open && open.anchor === anchor) { close(); return; }
    close();
    // 按卡片归属取会话与回合（renderer 注入 cardContext；没注入时退回：分屏对话区带 data-session-id，主对话区是活动会话）。
    const ctx = typeof cardContext === 'function' ? cardContext(anchor) : null;
    const sessionId = ctx?.sessionId || anchor.closest('.msg-overlay[data-session-id]')?.dataset.sessionId || getActiveSessionId();
    const turnsMap = ctx ? ctx.turns || null : (typeof getTurns === 'function' ? getTurns(sessionId) : null);
    const panel = build(kind, turnId, sessionId, turnsMap);
    const el = doc.createElement('div');
    el.className = 'turn-info-pop';
    el.dataset.turnInfoPanel = kind;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', panel.title);
    el.innerHTML = `<div class="turn-info-pop-head"><b>${esc(panel.title)}</b><button type="button" class="turn-info-close" aria-label="关闭" title="关闭（Esc）">×</button></div><div class="turn-info-pop-body">${panel.html}</div>`;
    doc.body.appendChild(el);
    anchor.setAttribute('aria-expanded', 'true');
    open = { el, anchor, kind, sessionId };
    place(el, anchor);
    el.addEventListener('click', event => {
      if (event.target.closest('.turn-info-close')) { close(); anchor.focus?.(); return; }
      const file = event.target.closest('a.rt-file-link');
      if (file) {
        event.preventDefault(); event.stopPropagation();
        if (file.dataset.path && typeof openPath === 'function') openPath(file.dataset.path, sessionId);
        return;
      }
      const jump = event.target.closest('[data-session-jump]');
      if (jump) { event.preventDefault(); close(); Promise.resolve(selectSession(jump.dataset.sessionJump)).catch(() => {}); return; }
      const url = event.target.closest('.turn-info-url');
      if (url) {
        event.preventDefault();
        const target = safeWebUrl(url.dataset.url);
        if (!target) { if (typeof notify === 'function') notify('只打开 http / https 网址', 'error'); return; }
        try { require('electron').shell.openExternal(target); } catch {}
      }
    });
    if (kind === 'init' && ipc && typeof ipc.invoke === 'function') {
      ipc.invoke('memory:context', { sessionId }).then(result => {
        if (!open || open.el !== el) return;
        const data = result && result.ok ? result.data : null;
        const entries = data ? [...(data.nativeEntries || []), ...(data.receipts || []).map(r => ({ ...r, label: r.label || 'DREAM_INDEX.md', status: '已发送' }))] : [];
        const slot = el.querySelector('[data-turn-info-memory]');
        if (slot) slot.outerHTML = entries.length ? `<ul class="turn-info-list">${entries.slice(0, 40).map(m => `<li title="${esc(m.path || '')}">${esc(m.label || path.basename(String(m.path || '').replace(/\\/g, '/')))} <em>${esc(m.status || '')}</em></li>`).join('')}</ul>`
          : `<div class="turn-info-note">${result && result.ok ? '没有加载证据' : '读取失败：' + esc(result && result.error || '')}</div>`;
        place(el, anchor);
      }).catch(() => {});
    }
  }
  doc.addEventListener('click', event => {
    const button = event.target?.closest?.('[data-turn-info]');
    if (!button) return;
    event.preventDefault(); event.stopPropagation();
    try { show(button); } catch (error) { if (typeof notify === 'function') notify('打开详细信息失败：' + error.message, 'error'); }
  }, true);
  doc.addEventListener('pointerdown', event => {
    if (open && !open.el.contains(event.target) && !event.target?.closest?.('[data-turn-info]')) close();
  }, true);
  doc.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && open) { close(); }
  });
  const syncAnchorAlive = () => {
    if (!open) return;
    if (open.anchor.isConnected === false) { close(); return; }
    if (typeof open.anchor.getBoundingClientRect === 'function') {
      const rect = open.anchor.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) { close(); return; }
      const host = typeof open.anchor.closest === 'function' ? open.anchor.closest('.msg-overlay') : null;
      if (host && typeof host.getBoundingClientRect === 'function') {
        const hr = host.getBoundingClientRect();
        if (hr.height > 0 && (rect.bottom <= hr.top || rect.top >= hr.bottom)) { close(); return; }
      }
      const winH = win?.innerHeight || doc.defaultView?.innerHeight || 0;
      if (winH > 0 && (rect.bottom <= 0 || rect.top >= winH)) { close(); return; }
      place(open.el, open.anchor);
    }
  };
  doc.addEventListener('scroll', event => {
    if (!open) return;
    if (event.target && typeof open.el.contains === 'function' && open.el.contains(event.target)) return;
    syncAnchorAlive();
  }, true);
  doc.addEventListener('hub-session-surfaces-rendered', syncAnchorAlive);
  win?.addEventListener?.('resize', syncAnchorAlive);
  return { close, isOpen: () => !!open };
}

module.exports = {
  fmtMs, fmtTokens, cacheChip, thinkingChip, costTitle, agyTurnDetails, infoButtonsHtml, retryText, lastStopNotice,
  infoPanelsAvailable, contextPanel, initPanel, webPanel, filesPanel, sessionFiles, timingPanel, toolBusyMs, approvalsPanel, teamPanel, subAgents,
  compactionsHtml, todoProgress, install, PANELS, safeWebUrl,
};
