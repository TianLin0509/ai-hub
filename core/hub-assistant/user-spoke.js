'use strict';
// 来源只认两条亲手入口：输入框发送（session:send-prompt 带 memoryIndex，只有 renderer 输入框会带）和真实终端里打字后回车。
// 团队消息、会话互发转达、Hub 注入与续跑都走 submitPrompt(null)/sendToPty，到不了这里——按来源判定，不看文本前缀。
// 落盘 <数据目录>/assistant/user-spoke.json：{ sessionId: { at, asks: [问句身份…] } }，Hub 重启后照样作数。
// asks：发话那一刻已在等的问句身份；负责人之后只是改了进展卡别处、同一问还挂着，也不再复活（问句变了才是新的一问）。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../atomic-write');

const KEEP_SESSIONS = 500;
const KEEP_ASKS = 20;

class UserSpokeStore {
  constructor({ dir, now = () => Date.now() }) {
    this.file = path.join(dir, 'user-spoke.json'); this.now = now; this.map = {};
    try { const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (raw && typeof raw.sessions === 'object') this.map = raw.sessions; }
    catch (error) { if (error.code !== 'ENOENT') console.warn('[user-spoke] 读取失败，从空开始：', error.message); }
  }
  save() {
    const ids = Object.keys(this.map);
    if (ids.length > KEEP_SESSIONS) for (const id of ids.sort((a, b) => (this.map[a].at || 0) - (this.map[b].at || 0)).slice(0, ids.length - KEEP_SESSIONS)) delete this.map[id];
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); writeFileAtomic(fs, this.file, JSON.stringify({ version: 1, sessions: this.map })); }
    catch (error) { console.warn('[user-spoke] 落盘失败', error.message); }
  }
  note(sessionId, at = this.now()) {
    if (!sessionId) return false;
    const prev = this.map[sessionId];
    this.map[sessionId] = { at: Math.max(at, prev?.at || 0), asks: prev?.asks || [] };
    this.save();
    return true;
  }
  remember(sessionId, keys) {
    const rec = this.map[sessionId];
    if (!rec || !keys?.length) return false;
    const next = [...new Set([...(rec.asks || []), ...keys])].slice(-KEEP_ASKS);
    if (next.length === (rec.asks || []).length) return false;
    rec.asks = next; this.save();
    return true;
  }
  all() { return this.map; }
}

// 真实终端逐键送来（xterm 一次一个字符）：这一行还留着可见字符时回车，才算发了一句话。
// 方向键等控制序列不算；退格删光再回车不算；括号粘贴（ESC[200~ … ESC[201~）剥掉标记后按粘贴的内容算（复审 2026-12-03）。
const PASTE_MARKS = /\x1b\[20[01]~/g;
function createTerminalLineTracker(onLine) {
  const typed = new Map();
  return function feed(sessionId, data) {
    let s = String(data || '');
    if (!sessionId || !s) return;
    if (s.includes('\x1b[200~')) s = s.replace(PASTE_MARKS, '');
    else if (s.startsWith('\x1b')) return;
    for (const ch of s) {
      const n = typed.get(sessionId) || 0;
      if (ch === '\r' || ch === '\n') { typed.delete(sessionId); if (n > 0) onLine(sessionId); }
      else if (ch === '\x03' || ch === '\x15') typed.delete(sessionId); // Ctrl+C / Ctrl+U 清掉这一行
      else if (ch === '\x7f' || ch === '\b') { if (n > 1) typed.set(sessionId, n - 1); else typed.delete(sessionId); }
      else if (ch >= ' ') typed.set(sessionId, n + 1);
    }
  };
}

module.exports = { UserSpokeStore, createTerminalLineTracker };
