'use strict';

// 卡片 Ctrl+F 的全会话检索（2026-12-03，负责人 #136）：卡片只挂最近几页，更早的部分在主进程
// 读原生记录后按正文检索，只把命中的回合 id 和它离最新一条有多远交回界面，由界面按需加载那附近的卡片。
// 只索引卡片上看得到的正文（回答、提问、思考），不含工具原始输出。

function turnSearchText(turn) {
  if (!turn || typeof turn !== 'object') return '';
  const parts = [];
  if (typeof turn.text === 'string') parts.push(turn.text);
  if (typeof turn.thinking === 'string') parts.push(turn.thinking);
  return parts.join('\n');
}

// 用户回合另留原文开头与来源标记：问题目录重启后按它列出没加载的早期提问（2026-12-03 走查第 5 条）。
function buildSearchIndex(turns) {
  const list = Array.isArray(turns) ? turns : [];
  return list.map(turn => ({ id: String(turn?.id || ''), role: turn?.role || '', text: turnSearchText(turn).toLocaleLowerCase(),
    ...(turn?.role === 'user' ? { question: {
      text: String(turn.assistantContext?.userText ?? turn.text ?? '').slice(0, 400),
      rawText: String(turn.text ?? '').slice(0, 400),
      ts: turn.ts || turn.timestamp || null,
      clientSubmissionId: turn.clientSubmissionId || null,
      source: turn.source || null } } : {}) }));
}

// 全部用户回合（从早到晚），fromEnd 与 searchIndex 同口径（0 = 最新一条回合）。
function questionList(index) {
  const total = Array.isArray(index) ? index.length : 0;
  const out = [];
  for (let i = 0; i < total; i += 1) if (index[i].question) out.push({ id: index[i].id, fromEnd: total - 1 - i, ...index[i].question });
  return { totalTurns: total, questions: out };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

// fromEnd：0 表示最新一条回合；界面按「最近 N 条」分页，fromEnd < N 即已加载。
function searchIndex(index, query, { maxHits = 500 } = {}) {
  const needle = String(query || '').toLocaleLowerCase();
  const total = Array.isArray(index) ? index.length : 0;
  if (!needle || !total) return { totalTurns: total, totalMatches: 0, hits: [], truncated: false };
  const hits = [];
  let totalMatches = 0;
  for (let i = 0; i < total; i += 1) {
    const count = countOccurrences(index[i].text, needle);
    if (!count) continue;
    totalMatches += count;
    hits.push({ id: index[i].id, role: index[i].role, fromEnd: total - 1 - i, count });
  }
  // 命中太多时保留最新的那部分（离已加载区最近，最可能被翻到）。
  const truncated = hits.length > maxHits;
  return { totalTurns: total, totalMatches, hits: truncated ? hits.slice(-maxHits) : hits, truncated };
}

// 同一会话连续敲字时只解析一次：记录文件大小和修改时间没变就复用上次的索引。
// maxAgeMs：命令回合存在 Hub 自己的库里、不改原生记录文件，指纹看不出来；只在一次连续查找里复用。
function createTranscriptSearchCache({ stat = file => require('fs').statSync(file), max = 4, maxAgeMs = 30_000, now = Date.now } = {}) {
  const entries = new Map();
  function fingerprint(file) {
    if (!file) return null;
    try { const s = stat(file); return `${s.size}:${s.mtimeMs}`; } catch { return null; }
  }
  function get(key, file) {
    const entry = entries.get(key);
    if (!entry || !file || entry.file !== file || now() - entry.at > maxAgeMs) return null;
    const print = fingerprint(file);
    if (!print || print !== entry.print) return null;
    entries.delete(key); entries.set(key, entry);
    return entry.index;
  }
  // print：解析之前取的指纹（审查 P2：解析期间文件又追加了内容时，不能把旧索引记成新指纹）。
  function set(key, file, index, print = fingerprint(file)) {
    if (!print) return;
    entries.delete(key);
    entries.set(key, { file, print, index, at: now() });
    while (entries.size > max) entries.delete(entries.keys().next().value);
  }
  return { get, set, fingerprint, clear: () => entries.clear() };
}

module.exports = { buildSearchIndex, questionList, searchIndex, createTranscriptSearchCache, turnSearchText };
