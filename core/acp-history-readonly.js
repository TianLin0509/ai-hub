'use strict';

// ACP（Antigravity 结构化 / 千问等）本地历史库的只读入口：不经会话对象、不启动进程、不写库。
// 降级读卡片（main/ipc/transcript-handlers.js）与休眠 / 断连时「查看全文」（main/ipc/acp-handlers.js）共用（复审 P1-2）。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function savedHistoryFile(hubSessionId) {
  if (!hubSessionId) return null;
  let dataDir;
  try { dataDir = require('./data-dir').getHubDataDir(); } catch { return null; }
  return path.join(dataDir, 'acp-history', crypto.createHash('sha256').update(String(hubSessionId)).digest('hex') + '.json.sqlite');
}

// fn(db, meta)：库不存在 / 打不开时返回 fallback，不抛错。
function withSavedAcpHistory(hubSessionId, fn, fallback = null) {
  const file = savedHistoryFile(hubSessionId);
  if (!file || !fs.existsSync(file)) return fallback;
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=100');
    const metaRow = db.prepare('SELECT value FROM metadata WHERE id=1').get();
    const meta = metaRow ? JSON.parse(metaRow.value) || {} : {};
    return fn(db, meta);
  } catch { return fallback; }
  finally { try { db?.close(); } catch {} }
}

// 工具全文的文字形态：标准 ACP 内容块数组解包成纯文本（与卡片预览同一口径），其余保持原样 / 缩进 JSON。
function toolResultText(result) {
  if (typeof result === 'string') {
    const trimmed = result.trimStart();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try { const text = require('./acp-tool-preview').acpContentText(JSON.parse(result)); if (text != null) return text; } catch {}
    }
    return result;
  }
  if (result == null) return '';
  const text = require('./acp-tool-preview').acpContentText(result);
  return text != null ? text : JSON.stringify(result, null, 2);
}

// reference：{ hubSessionId, threadId, turnId, itemId }（与卡片 resultRef 同形）。找不到返回 null。
function readSavedToolResult(reference = {}) {
  return withSavedAcpHistory(reference.hubSessionId, (db, meta) => {
    if (reference.threadId && meta.sessionId && reference.threadId !== meta.sessionId) return null;
    const row = db.prepare('SELECT value FROM items WHERE turn_id=? AND id=?').get(String(reference.turnId || ''), String(reference.itemId || ''));
    if (!row) return null;
    const item = JSON.parse(row.value);
    if (!item || !['acpTool', 'acpContent'].includes(item.type)) return null;
    return toolResultText(item.result ?? item.content ?? item.error);
  }, null);
}

module.exports = { savedHistoryFile, withSavedAcpHistory, readSavedToolResult, toolResultText };
