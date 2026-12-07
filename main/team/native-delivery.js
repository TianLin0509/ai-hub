'use strict';
// 组队消息「送达待核对」的原生记录对账（2026-12-03，负责人 #301 / 审查 #311）。
// 结构化 Claude 60 秒内没回显本条输入（CLI 收尾 Stop 钩子、排队慢）时，提交记为待核对；其实它常常已经进了对话
//（m10 场景 20：负责人 15:53:53 收到投递，CLI 15:54:38 才把它记进对话）。以原生记录为准改判送达，规则从严：
//   - 团队投递正文里每条消息带「[发件人] #编号」标记：同一条用户消息里既有这条的编号标记、又有它的正文片段，才算这一条送达
//     （重复正文靠编号区分，前一条没送到不会被后一条顶掉）；
//   - 没有编号标记的（开工消息等原样投递）：正文去空白后至少 MIN_PLAIN 字才对账，短正文（「继续」「收到」）一律保持待核对；
//     每条用户消息只抵一条，相同正文的两条各要各的证据；
//   - 只认发送之后的用户消息；读不到记录返回 null（保持待核对，不猜）。
const fs = require('fs');
const path = require('path');

const TAIL_BYTES = 4 * 1024 * 1024;
const MIN_PLAIN = 12;
const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 一条队列消息用来对账的片段：正文去空白后的前 120 字。
function snippetOf(text) {
  const t = norm(text);
  return t.length > 120 ? t.slice(0, 120) : t;
}

function userTextOf(entry) {
  if (!entry || entry.type !== 'user' || entry.isMeta || entry.isCompactSummary || entry.isSidechain) return '';
  const c = entry.message && entry.message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter(p => p && p.type === 'text').map(p => p.text || '').join('\n');
  return '';
}

function readTail(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const count = fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8', 0, count).split('\n');
  } finally { fs.closeSync(fd); }
}

const AGY_LIVE = 'transcript.jsonl';
const AGY_FULL = 'transcript_full.jsonl';
const agyUser = entry => entry.type === 'USER_INPUT' || entry.source === 'USER_EXPLICIT';
const contentTruncated = entry => Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes('content');
function snapshotsOf(transcriptPath, agy) {
  const files = agy ? [AGY_FULL, AGY_LIVE].map(name => path.join(path.dirname(transcriptPath), name)) : [transcriptPath];
  return files.flatMap(file => {
    try { return [{ file, stat: fs.statSync(file) }]; } catch { return []; }
  }).sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
}

function agyUserTextOf(entry) {
  if (typeof entry.content !== 'string') return '';
  return /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(entry.content)?.[1]
    ?? (contentTruncated(entry) ? '' : entry.content);
}

// 与 Antigravity 卡片解析一致：新快照覆盖旧行，mtime 同值时实时快照优先，
// 同一步的时间和状态都一致时，只补显式标为截断的字段。对账只保留用户正文与时间。
function mergeAgyRow(entries, entry) {
  const key = entry.step_index ?? JSON.stringify([
    entry.created_at, entry.status, typeof entry.content === 'string' ? entry.content.slice(0, 120) : '',
  ]);
  const old = entries.get(key);
  if (old && old.created_at === entry.created_at && old.status === entry.status
    && contentTruncated(entry) && !contentTruncated(old)
    && typeof old.content === 'string') {
    entry.content = old.content;
    entry.truncated_fields = entry.truncated_fields.filter(field => field !== 'content');
  }
  entries.set(key, entry);
}

// mtime 和大小都没变就不重读；对账只检查每份快照的尾部。
const cache = new Map(); // file → { key, rows }
function readRows(transcriptPath) {
  const agy = [AGY_LIVE, AGY_FULL].includes(path.basename(transcriptPath));
  const snapshots = snapshotsOf(transcriptPath, agy);
  if (!snapshots.length) return null;
  const key = snapshots.map(({ file, stat }) => [file, stat.size, stat.mtimeMs].join(':')).join('|');
  const hit = cache.get(transcriptPath);
  if (hit && hit.key === key) return hit.rows;
  const rows = [], entries = new Map();
  try {
    for (const { file, stat } of snapshots) {
      for (const line of readTail(file, stat.size)) {
        if (agy && !line.includes('USER_INPUT') && !line.includes('USER_EXPLICIT')) continue;
        if (!agy && !line.includes('"user"')) continue;
        let entry;
        try { entry = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { continue; }
        if (!entry || typeof entry !== 'object') continue;
        if (agy) {
          if (agyUser(entry)) mergeAgyRow(entries, entry);
        } else {
          const body = userTextOf(entry);
          if (body) rows.push({ at: Date.parse(entry.timestamp), raw: body, flat: norm(body) });
        }
      }
    }
  } catch { return null; }
  for (const entry of entries.values()) {
    const body = agyUserTextOf(entry);
    if (body) rows.push({ at: Date.parse(entry.created_at), raw: body, flat: norm(body) });
  }
  cache.set(transcriptPath, { key, rows });
  if (cache.size > 64) cache.delete(cache.keys().next().value);
  return rows;
}

// items: [{ snippet, marker? }]（marker 形如「#123」）。返回与 items 等长的布尔数组；读不到记录返回 null。
function findDelivered(transcriptPath, items, sinceMs = 0) {
  if (!transcriptPath || !Array.isArray(items) || !items.length) return null;
  const rows = readRows(transcriptPath);
  if (!rows) return null;
  // 记录时间与 Hub 时钟同机，留 10 秒余量（发送开始时刻早于 CLI 记下这条消息）。
  const floor = Number(sinceMs) ? Number(sinceMs) - 10_000 : 0;
  const recent = rows.filter(r => !floor || r.at >= floor);
  const used = new Set();
  return items.map(item => {
    const snippet = norm(item && item.snippet);
    if (!snippet) return false;
    if (item.marker) {
      const mark = new RegExp('\\] ' + escapeRe(item.marker) + '(?=\\s)');
      if (recent.some(r => mark.test(r.raw) && r.flat.includes(snippet))) return true;
      // 长批次只把索引送进对话（原文落盘）：同一条用户消息里出现原文文件路径和本条编号就算送达（白等消除 D R1 补 B）。
      if (item.archive && item.seq) {
        const seq = new RegExp('#' + Number(item.seq) + '(?!\\d)');
        const file = String(item.archive), alt = file.replace(/\\/g, '/');
        return recent.some(r => (r.raw.includes(file) || r.raw.includes(alt)) && seq.test(r.raw));
      }
      return false;
    }
    if (snippet.length < MIN_PLAIN) return false;
    const i = recent.findIndex((r, k) => !used.has(k) && r.flat.includes(snippet));
    if (i < 0) return false;
    used.add(i);
    return true;
  });
}

// 提交没得到确认、正文可能已写进去（结果待核对）：Claude 回显超时、写出后重连待核对，Codex turn 超时，ACP 未在期限内返回证据。
// 不含「会话还有未核对的提交、这条根本没写出去」（CLAUDE_SUBMISSION_UNKNOWN + requires reconciliation）——那是明确没发，按原逻辑处理。
const WRITTEN_UNKNOWN = /CLAUDE_SUBMISSION_TIMEOUT|Claude 未确认本条输入.*提交状态待核对|Claude 已重连；旧提交须核对|Codex 请求超时：turn\/(?:start|steer).*结果待核对|ACP 未在期限内返回执行证据.*消息结果待核对/;
const NOT_WRITTEN = /requires reconciliation/i;
function isSubmissionUnknown(error) {
  if (!error || error.notSent === true) return false;
  const message = String(error.message || error);
  if (NOT_WRITTEN.test(message)) return false;
  return WRITTEN_UNKNOWN.test(String(error.code || '')) || WRITTEN_UNKNOWN.test(message);
}

function lastUserInput(transcriptPath) {
  if (!transcriptPath) return null;
  const rows = readRows(transcriptPath);
  if (!rows || !rows.length) return null;
  return rows.reduce((a, b) => (b.at >= a.at ? b : a)).raw;
}

module.exports = { findDelivered, snippetOf, isSubmissionUnknown, lastUserInput, MIN_PLAIN };
