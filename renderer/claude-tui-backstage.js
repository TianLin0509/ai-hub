'use strict';

// 画成 Claude Code 终端的样子——⏺ 工具名(参数)、⎿ 输出摘要、✻ 思考、待办 ☐/☒、回答前 ⏺。
// 这里只放纯函数（条目 → 要显示的文字），DOM 由 renderer/codex-backstage.js 负责；不读写任何状态。

const clip = (text, max) => { const flat = String(text ?? '').replace(/\s+/g, ' ').trim(); return flat.length > max ? flat.slice(0, max - 1) + '…' : flat; };

function fieldText(entry, name) {
  const field = entry && entry.fields && entry.fields[name];
  return field ? String(field.preview ?? '') : '';
}
function fieldCut(entry, name) {
  const field = entry && entry.fields && entry.fields[name];
  return !!field && Number(field.length) > String(field.preview ?? '').length;
}

// 工具入参在记录里是 JSON 文本（core/claude-backstage.js 的 json()）；读不出来时退回空对象，用正则兜底取常见字段。
function toolInput(entry) {
  const raw = fieldText(entry, 'details');
  if (!raw) return {};
  try { const value = JSON.parse(raw); return value && typeof value === 'object' ? value : {}; } catch {}
  const out = {};
  for (const key of ['file_path', 'path', 'command', 'pattern', 'url', 'query', 'description', 'prompt']) {
    const hit = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
    if (hit) { try { out[key] = JSON.parse(`"${hit[1]}"`); } catch { out[key] = hit[1]; } }
  }
  return out;
}

function shortPath(file, cwd) {
  const text = String(file || '');
  if (!text) return '';
  const norm = s => s.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = cwd ? norm(String(cwd)) : '';
  const full = norm(text);
  if (base && full.toLowerCase().startsWith(base.toLowerCase() + '/')) return full.slice(base.length + 1);
  return full;
}

// ⏺ 后面那一行：工具名(关键参数)。按 Claude 终端的习惯挑参数：文件看路径、Bash 看命令、搜索看模式。
function toolHeader(entry, { cwd = '' } = {}) {
  const name = String(entry.title || entry.itemId || '工具').trim() || '工具';
  const input = toolInput(entry);
  let arg = '';
  if (input.file_path || input.notebook_path) arg = shortPath(input.file_path || input.notebook_path, cwd);
  else if (name === 'Bash' || input.command) arg = clip(String(input.command || fieldText(entry, 'command')).split(/\r?\n/)[0], 120);
  else if (input.pattern) arg = `"${clip(input.pattern, 80)}"${input.path ? ' · ' + shortPath(input.path, cwd) : ''}`;
  else if (input.url) arg = clip(input.url, 100);
  else if (input.query) arg = clip(input.query, 80);
  else if (input.description) arg = clip(input.description, 80);
  else if (input.prompt) arg = clip(input.prompt, 80);
  else {
    const first = Object.values(input).find(value => typeof value === 'string' && value.trim());
    if (first) arg = clip(first, 80);
  }
  return { name, arg };
}

// 工具结果在记录里可能是字符串，也可能是 [{type:'text',text}] 的 JSON 文本。
function toolOutputText(entry) {
  const raw = fieldText(entry, 'output') || fieldText(entry, 'error');
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const value = JSON.parse(trimmed);
      const list = Array.isArray(value) ? value : [value];
      const texts = list.map(item => typeof item === 'string' ? item : item && typeof item.text === 'string' ? item.text : '').filter(Boolean);
      if (texts.length) return texts.join('\n');
    } catch {}
  }
  return raw;
}

const RUNNING = new Set(['running', 'inProgress']);
// ⎿ 那一行：一句话摘要。运行中写「运行中…」，回合结束都没拿到结果写「结果未记录」，读文件写行数，其余取第一行。
function toolOutputSummary(entry) {
  if (RUNNING.has(entry.status)) return { text: '运行中…', tone: 'running' };
  const failed = entry.status === 'failed' || Number(entry.exitCode) > 0 || !!fieldText(entry, 'error');
  const text = toolOutputText(entry);
  if (!text.trim()) {
    if (entry.status === 'unknown') return { text: '结果未记录', tone: 'muted' };
    if (entry.status === 'interrupted') return { text: '已中断', tone: 'warn' };
    return { text: failed ? '失败' : '完成', tone: failed ? 'error' : 'muted' };
  }
  const lines = text.replace(/\r/g, '').split('\n').filter(line => line.trim());
  const cut = fieldCut(entry, 'output');
  if (!failed && /^(Read|NotebookRead)$/.test(String(entry.title || ''))) {
    return { text: `读取 ${lines.length}${cut ? '+' : ''} 行`, tone: 'muted' };
  }
  const first = clip(lines[0] || '', 110);
  const more = lines.length > 1 ? ` … +${lines.length - 1}${cut ? '+' : ''} 行` : cut ? ' …' : '';
  return { text: first + more, tone: failed ? 'error' : 'muted' };
}

// TodoWrite：入参里的 todos 画成 ☐ / ☒ 清单；进行中的那项加粗（与 Claude 终端一致）。
function todoItems(entry) {
  const input = toolInput(entry);
  const todos = Array.isArray(input.todos) ? input.todos : [];
  return todos.filter(item => item && (item.content || item.activeForm)).map(item => ({
    mark: item.status === 'completed' ? '☒' : '☐',
    text: String(item.content || item.activeForm),
    state: item.status === 'completed' ? 'done' : item.status === 'in_progress' ? 'active' : 'pending',
  }));
}
const isTodoTool = entry => /^TodoWrite$/i.test(String(entry.title || '')) || todoItems(entry).length > 0 && /todo/i.test(String(entry.title || ''));

function formatTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
}
function formatSeconds(ms) {
  const s = Number(ms) / 1000;
  if (!Number.isFinite(s) || s <= 0) return '';
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

// 本轮结束那一行：用 result 帧里真实的耗时与 token（读不出来就不写数，不估）。
function turnSummary(entry) {
  const label = entry.status === 'failed' ? '本轮失败' : entry.status === 'interrupted' ? '本轮已中断' : entry.status === 'running' ? '本轮进行中' : '本轮完成';
  let result = null;
  try { result = JSON.parse(fieldText(entry, 'result')); } catch {}
  const usage = result && result.usage || {};
  const input = (Number(usage.input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
  const bits = [formatSeconds(result && result.duration_ms),
    input || usage.output_tokens ? `↑ ${formatTokens(input) || 0} ↓ ${formatTokens(usage.output_tokens) || 0} tokens` : ''].filter(Boolean);
  return { text: [label, ...bits].join(' · '), tone: entry.status === 'failed' ? 'error' : entry.status === 'interrupted' ? 'warn' : 'muted' };
}

// 底栏：会话累计 token、上下文、模型（都是会话上已有的真实读数；没有就不写）。
function footerText(session) {
  if (!session) return '';
  const usage = session.sessionUsage || {};
  const bits = [];
  if (Number(usage.input) > 0 || Number(usage.output) > 0) bits.push(`⇡ ${formatTokens(usage.input) || 0} ⇣ ${formatTokens(usage.output) || 0}`);
  if (typeof session.contextPct === 'number' && Number.isFinite(session.contextPct)) {
    const used = formatTokens(session.contextUsed);
    bits.push(`上下文 ${Math.max(0, Math.min(100, Math.round(session.contextPct)))}%${used ? `（${used}）` : ''}`);
  }
  const model = session.currentModel && (session.currentModel.displayName || session.currentModel.id) || session.model;
  if (model) bits.push(`模型 ${model}`);
  return bits.join(' · ');
}

// 运行中那一行：✶ Working…（计时 · 上下文 token · esc 中断）。计时取 backstageStatus 的 elapsed，不自己起表。
const SPINNER = ['✶', '✻', '✽', '✢', '·', '✢', '✽', '✻'];
function workingLine({ elapsed = '', thinking = false, session = null, tick = 0 } = {}) {
  const ctx = formatTokens(session && session.contextUsed);
  const bits = [elapsed, ctx ? `上下文 ${ctx} tokens` : '', 'esc 中断'].filter(Boolean);
  return `${SPINNER[Math.abs(tick) % SPINNER.length]} ${thinking ? 'Thinking' : 'Working'}… (${bits.join(' · ')})`;
}

const isClaudeSession = session => session?.runtimeBackend === 'claude-stream-json' || /^claude/.test(String(session?.kind || ''));

module.exports = { toolInput, toolHeader, toolOutputText, toolOutputSummary, todoItems, isTodoTool, turnSummary, footerText,
  workingLine, formatTokens, shortPath, isClaudeSession };
