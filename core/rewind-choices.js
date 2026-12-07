'use strict';
// /rewind 卡片版的选择列表（负责人 #77）：从当前卡片的回合里挑出用户亲手发过、带原生编号的消息，最新的在上。
// 斜杠命令（/compact、/context…）和 Hub 合成的回合不列：从它们之前分支没有意义。
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function oneLine(text, max = 28) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}
function hhmm(ts) {
  const d = new Date(Number(ts));
  return Number.isFinite(d.getTime()) ? String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') : '';
}

function rewindChoices(turns, { limit = 12 } = {}) {
  const list = (Array.isArray(turns) ? turns : [])
    .filter(t => t && t.role === 'user' && t.source === 'claude-stream-json' && UUID.test(String(t.id || ''))
      && String(t.text || '').trim() && !String(t.text).trimStart().startsWith('/'));
  const total = list.length;
  return list.map((t, i) => ({ value: t.id, text: String(t.text), no: i + 1,
    label: `第 ${i + 1} 条${hhmm(t.ts) ? ' · ' + hhmm(t.ts) : ''} · ${oneLine(t.text)}`, desc: String(t.text).slice(0, 400) }))
    .slice(-limit).reverse().map(o => ({ ...o, total }));
}

module.exports = { rewindChoices };
