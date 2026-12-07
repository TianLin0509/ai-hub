'use strict';

// 只按协议字段 fromThinking 区分思考与对用户说的进展话：不看文字内容猜，避免把思考误当正文。
// 折叠时被藏起的思考不进 DOM（长思考不卡）；对用户说的进展话永远显示，不参与折叠。

const STORE_KEY = 'hub.thoughtFold.expanded.v1';
const STORE_MAX = 300;
let keep = 3;
let expanded = null;

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}
function load() {
  if (expanded) return expanded;
  expanded = new Set();
  try {
    const list = JSON.parse(storage()?.getItem(STORE_KEY) || '[]');
    if (Array.isArray(list)) for (const id of list.slice(-STORE_MAX)) if (typeof id === 'string') expanded.add(id);
  } catch { /* 记不住展开状态只影响体验，默认折叠即可 */ }
  return expanded;
}
function save() {
  try { storage()?.setItem(STORE_KEY, JSON.stringify([...load()].slice(-STORE_MAX))); } catch { /* 同上 */ }
}
function isExpanded(cardId) { return !!cardId && load().has(String(cardId)); }
function toggle(cardId) {
  if (!cardId) return false;
  const set = load(), id = String(cardId);
  const open = !set.has(id);
  if (open) { set.delete(id); set.add(id); } else set.delete(id);
  save();
  return open;
}
function setKeep(value) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) keep = Math.floor(n);
}
function getKeep() { return keep; }

// 只保留最新 keep 条思考；对用户说的话（非 fromThinking）原样保留、顺序不变。
function foldThoughts(messages, { keep: limit = keep, open = false } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const thoughts = list.filter(m => m?.fromThinking);
  const total = thoughts.length;
  if (open || total <= limit) return { visible: list, hidden: 0, total };
  const kept = new Set(limit > 0 ? thoughts.slice(-limit) : []);
  return { visible: list.filter(m => !m?.fromThinking || kept.has(m)), hidden: total - kept.size, total };
}

function toggleHtml({ hidden, total, open }, limit = keep) {
  if (open && total > limit) {
    return `<button type="button" class="chat-thought-fold" data-action="thought-fold-toggle" data-copy-exclude aria-expanded="true" title="只看最新 ${limit} 条思考">收起思考 · 只看最新 ${limit} 条</button>`;
  }
  if (!open && hidden > 0) {
    return `<button type="button" class="chat-thought-fold" data-action="thought-fold-toggle" data-copy-exclude aria-expanded="false" title="展开本轮全部 ${total} 条思考">展开全部思考 · 已折叠 ${hidden} 条</button>`;
  }
  return '';
}

module.exports = { foldThoughts, toggleHtml, isExpanded, toggle, setKeep, getKeep, _reset() { expanded = null; keep = 3; } };
