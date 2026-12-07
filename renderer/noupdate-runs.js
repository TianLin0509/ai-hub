'use strict';
// - 单张「无新进展 · N 步」卡（turn-card-renderer 里的 no-update-compact）本身由 CSS 收成一行灰字、不带头像，贴在上一条回复下面。
// - 相邻的几张再并成一行：「无新进展 ×4 · 08:58–09:08 · 共 4 步」，点开逐条看（每条仍有自己的「工具 N 条」）。
// - 中间只隔着被藏起来的卡（整张藏掉的无新进展、简洁视图藏掉的、收在团队消息组里的）不算断开；正常对话就断开。
// - 和 notice-groups 一样不改卡片本身，只加减 class、在组首插一条摘要；每次重算前先清旧标记，可重复执行。
const HEAD = 'noupdate-run-head', MEMBER = 'noupdate-run-member', BAR = 'noupdate-run-bar', OPEN = 'noupdate-run-open';
const expanded = new Map();

function keyOf(card) { return JSON.stringify([card.dataset.sessionId || '', card.dataset.turnId || '']); }
function conciseHiddenSelector(doc) {
  try { return doc?.getElementById?.('concise-view-rules')?.sheet?.cssRules?.[0]?.selectorText || ''; } catch { return ''; }
}
// 'nu' = 可并的无新进展行；'skip' = 本来就看不见的卡，不打断；'break' = 看得见的正常卡片。
function roleOf(card, hiddenSel) {
  if (card.classList.contains('notice-group-member') && !card.classList.contains('notice-group-open')) return 'skip';
  if (card.classList.contains('no-update-compact')) return 'nu';
  if (card.classList.contains('no-update')) return 'skip';
  // 简洁视图只藏团队消息这类卡，先按 class 筛，普通卡不做选择器匹配（流式每个增量都走这里）。
  if (hiddenSel && card.classList.contains('team-notice')) { try { if (card.matches(hiddenSel)) return 'skip'; } catch {} }
  return 'break';
}
function stepsOf(card) { const n = Number(card.dataset.noupdateSteps); return Number.isFinite(n) ? n : 0; }
function timeOf(card) { return (card.querySelector('.turn-head .turn-meta')?.textContent || '').trim(); }

function firstVisibleAnchor(container, willHide) {
  if (!container.getBoundingClientRect) return null;
  const top = container.getBoundingClientRect().top;
  for (const card of container.querySelectorAll(':scope > .turn-card')) {
    if (willHide.has(card) || !card.getBoundingClientRect) continue;
    const r = card.getBoundingClientRect();
    if (r.height > 0 && r.bottom > top) return { card, offset: r.top - top };
  }
  return null;
}

function summarize(cards) {
  const steps = cards.reduce((sum, c) => sum + stepsOf(c), 0);
  const first = timeOf(cards[0]), last = timeOf(cards[cards.length - 1]);
  const span = first && last && first !== last ? `${first}–${last}` : (last || first);
  return `无新进展 ×${cards.length}${span ? ' · ' + span : ''} · 共 ${steps} 步`;
}

function collectRuns(container, hiddenSel) {
  const runs = [];
  let run = null;
  const close = () => { if (run && run.length > 1) runs.push(run); run = null; };
  for (const card of container.querySelectorAll(':scope > .turn-card')) {
    const role = roleOf(card, hiddenSel);
    if (role === 'skip') continue;
    if (role === 'break') { close(); continue; }
    const sid = card.dataset.sessionId || '';
    if (run && (run[0].dataset.sessionId || '') !== sid) close();
    (run || (run = [])).push(card);
  }
  close();
  return runs;
}

function clear(container) {
  for (const el of container.querySelectorAll(':scope > .turn-card .' + BAR)) el.remove();
  for (const el of container.querySelectorAll(':scope > .' + HEAD + ', :scope > .' + MEMBER)) el.classList.remove(HEAD, MEMBER, OPEN);
}

function apply(container, { doc = container?.ownerDocument, escapeHtml = s => String(s) } = {}) {
  if (!container || !container.querySelectorAll) return 0;
  const runs = collectRuns(container, conciseHiddenSelector(doc));
  // 流式输出每个增量都会走到这里：分组、展开状态、标记都没变就什么都不动。
  const sig = runs.map(run => [expanded.get(keyOf(run[0])) === true, ...run.map(c => [c.dataset.sessionId, c.dataset.turnId, stepsOf(c), timeOf(c)].join(':'))].join(',')).join('|');
  const intact = runs.every(run => run[0].classList.contains(HEAD) && run[0].querySelector('.' + BAR) && run.slice(1).every(c => c.classList.contains(MEMBER)))
    && container.querySelectorAll(':scope > .' + HEAD).length === runs.length;
  if (sig === container.__noupdateRunSig && intact) return runs.length;
  container.__noupdateRunSig = sig;
  // 合并会让组员消失：按视口里第一张合并后仍可见的卡校正滚动，位置不跳（同 notice-groups）。
  const willHide = new Set();
  for (const run of runs) if (expanded.get(keyOf(run[0])) !== true) for (const card of run.slice(1)) willHide.add(card);
  // 贴底跟随最新输出时不量锚点（2026-12-03 负责人 #252）：跟随控制器下一帧会把位置钉回底部，这里量了只是多逼一次排版。
  const anchor = container._cardFollowController?.isFollowing?.() === true ? null : firstVisibleAnchor(container, willHide);
  clear(container);
  for (const run of runs) {
    const head = run[0], open = expanded.get(keyOf(head)) === true;
    const bar = doc.createElement('span');
    bar.className = BAR; bar.setAttribute('role', 'button'); bar.tabIndex = 0;
    bar.title = open ? '点击收起' : `连续 ${run.length} 轮都没有新结论，点击逐条展开`;
    bar.innerHTML = `<span class="noupdate-run-caret">${open ? '▾' : '▸'}</span>${escapeHtml(summarize(run))}`;
    const line = head.querySelector('.turn-noupdate-line');
    if (line) line.after(bar); else (head.querySelector('.turn-head') || head).append(bar);
    head.classList.add(HEAD);
    for (const card of run.slice(1)) card.classList.add(MEMBER);
    for (const card of run) card.classList.toggle(OPEN, open);
  }
  if (anchor && anchor.card.isConnected) {
    const delta = anchor.card.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
    if (Math.abs(delta) > 1) container.scrollTop += delta;
  }
  return runs.length;
}

function toggle(bar, opts) {
  const head = bar.closest('.' + HEAD);
  const container = head?.parentElement;
  if (!head || !container) return;
  const key = keyOf(head);
  expanded.set(key, !(expanded.get(key) === true));
  const top = head.getBoundingClientRect().top;
  apply(container, opts);
  // 点的这一行留在原位，展开的内容往下长。
  const shift = head.getBoundingClientRect().top - top;
  if (Math.abs(shift) > 1) container.scrollTop += shift;
}

function bind(doc, opts) {
  if (!doc || doc.__noupdateRunsBound) return;
  doc.__noupdateRunsBound = true;
  const onActivate = event => {
    const bar = event.target.closest?.('.' + BAR);
    if (!bar) return;
    if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggle(bar, opts);
  };
  doc.addEventListener('click', onActivate, true);
  doc.addEventListener('keydown', onActivate, true);
}

module.exports = { apply, bind, summarize, collectRuns, _expanded: expanded };
