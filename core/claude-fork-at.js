'use strict';
// 用户在列表里选一条自己发过的消息，表示「回到这条之前」。Claude Code 的
// `--resume <源> --fork-session --resume-session-at <消息 id>` 只恢复到「这条 id（含）」为止并另开分支。
// 分支点取选中这条用户消息之前最近的一条对话行：沿 parentUuid 往上走，跳过 system（stop_hook_summary、
// turn_duration 等）、attachment、meta、侧链和工具结果这类非对话行（独立审查 P1：用过工具或有 hook 的回合，
// 下一条用户消息的父行常常是 system 行）。只读原生 jsonl，不改任何文件；找不到就返回原因，不猜。
const fs = require('fs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isToolResult(row) {
  const content = row?.message?.content;
  return Array.isArray(content) && content.some(block => block && block.type === 'tool_result');
}
// 能当分支点的对话行：模型的回答，或用户亲手发的一条话
function isConversationRow(row) {
  if (!row || row.isMeta || row.isSidechain || row.isCompactSummary) return false;
  if (row.type === 'assistant') return true;
  return row.type === 'user' && !isToolResult(row);
}

function forkPointBefore(transcriptPath, userMessageId) {
  if (!UUID.test(String(userMessageId || ''))) return { ok: false, error: 'bad-message-id', message: '这条消息没有原生编号，不能从它之前分支' };
  let text;
  try { text = fs.readFileSync(transcriptPath, 'utf8'); }
  catch { return { ok: false, error: 'no-transcript', message: '找不到这个会话的原生记录，不能分支（会话至少要完成过一轮）' }; }
  const rows = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row && typeof row.uuid === 'string') rows.set(row.uuid, row);
  }
  const chosen = rows.get(userMessageId);
  if (!chosen) return { ok: false, error: 'not-found', message: '原生记录里没找到这条消息（可能还没写盘或已被压缩），请选更早的一条' };
  if (chosen.type !== 'user' || isToolResult(chosen)) return { ok: false, error: 'not-user', message: '选中的不是你发的消息' };
  const seen = new Set();
  for (let id = chosen.parentUuid; id && !seen.has(id); id = rows.get(id)?.parentUuid) {
    seen.add(id);
    const row = rows.get(id);
    if (!row) return { ok: false, error: 'broken-chain', message: '原生记录在这条消息之前断开了（可能被压缩过），请选压缩之后的消息' };
    if (row.type === 'system' && row.subtype === 'compact_boundary') {
      return { ok: false, error: 'after-compact', message: '这条消息紧挨在一次压缩之后，前面的对话已被压成摘要，不能从这里分支；请选更晚的一条' };
    }
    if (isConversationRow(row)) return { ok: true, atMessageId: row.uuid };
  }
  return { ok: false, error: 'first-message', message: '这是这段对话的第一条消息，之前没有内容；要从头开始请直接新建会话' };
}

module.exports = { forkPointBefore, isConversationRow };
