'use strict';
// 只读 Hub 现有状态，四个来源：
//   1. hub session send --watch 发出、还没等到回复的（主进程 hub-cli 推 hub-cli:waits）；
//   2. 本会话是负责人，名下成员还没交卷的（team:changed 已推到 window.__teamUi）；
//   3. 本会话发出、还在排队没送达或送达未确认的消息（同 1，kind=pending）；
//   4. Claude 后台任务还在跑（nativeRuntime.background，随 session-updated 推）。
// 状态变化时由推送触发重画；「已等多久」与 30 分钟提醒色借卡片已有的每秒计时器，不另加定时器。

const WARN_AFTER_MS = 30 * 60_000;
// 2026-12-06 白等消除（裁定书 C1–C3）：负责人 24 小时没有任何回合的旧队，名下成员不再显示等待 / 待验收。
const STALE_TEAM_MS = 24 * 3600_000;
const RUNNING_STATES = new Set(['run', 'start', 'bg', 'wait']);
let hubWaits = {};
let deps = { getSession: () => null, statusOf: () => null, teamUi: () => null };

function setHubWaits(map) { hubWaits = map && typeof map === 'object' ? map : {}; }
function configure(next = {}) { deps = { ...deps, ...next }; }
function hubWaitsOf(sid) { return Array.isArray(hubWaits[sid]) ? hubWaits[sid] : []; }

const PHASE_TEXT = { armed: '已送达，等回复', waiting: '消息还在排队', inflight: '正在送达', queued: '消息还在排队', routing: '正在送达', folded: '正在送达', unknown: '送达未确认' };

// 在等的会话（去重）+ 后台任务。没有任何等待返回 null。
function waitsFor(session, { now = Date.now() } = {}) {
  if (!session || !session.id) return null;
  const byTarget = new Map();
  const titleOf = (sid, fallback) => { const s = deps.getSession(sid); return (s && (s.title || s.name)) || fallback || sid; };
  const doingOf = sid => { const st = deps.statusOf(sid); return st ? [st.label, st.detail].filter(Boolean).join(' · ') : ''; };
  for (const w of hubWaitsOf(session.id)) {
    if (!w || !w.target || byTarget.has(w.target)) continue;
    byTarget.set(w.target, { sid: w.target, title: titleOf(w.target, w.title), kind: w.kind === 'pending' ? 'pending' : 'reply',
      phase: PHASE_TEXT[w.phase] || '', since: Number(w.since) || 0 });
  }
  const ui = deps.teamUi();
  const reviews = [];
  let protocol = 'legacy';
  if (ui && typeof ui.isLead === 'function' && ui.isLead(session.id)) {
    const roster = (typeof ui.rosterOf === 'function' ? ui.rosterOf(session.id) : []).filter(Boolean);
    // 主进程新版（D1）给每个成员带 lastAskAt 等字段；同队任一成员带了就按新口径，全都没有（旧主进程）退回原来的判法。
    if (roster.some(hasProtocolFields)) {
      protocol = 'ask';
      if (!staleTeam(session, now)) {
        for (const m of roster) {
          if (!m.sid || byTarget.has(m.sid)) continue;
          const c = classifyMember(m);
          if (!c) continue;
          if (c.review) reviews.push({ sid: m.sid, title: titleOf(m.sid, m.title), kind: 'review', formal: c.formal, since: c.since });
          else byTarget.set(m.sid, { sid: m.sid, title: titleOf(m.sid, m.title), kind: 'member', phase: c.phase, since: c.since });
        }
      }
    } else {
      for (const m of roster) {
        if (!m.sid || m.delivered || m.deliveredAt || m.status === 'dismissed' || byTarget.has(m.sid)) continue;
        byTarget.set(m.sid, { sid: m.sid, title: titleOf(m.sid, m.title), kind: 'member',
          phase: m.status === 'queued' ? '排队等开工' : m.status === 'creating' ? '正在建会话' : '还没交卷', since: Number(m.joinedAt) || 0 });
      }
    }
  }
  const items = [...byTarget.values()].map(x => ({ ...x, doing: doingOf(x.sid) }));
  const review = reviews.map(x => ({ ...x, doing: doingOf(x.sid) }));
  let background = null;
  try {
    const bg = require('../core/session-activity').backgroundOf(session, null, now);
    if (bg) background = { label: bg.label || '后台任务', since: Number(bg.since) || 0, count: Number(bg.count) || (bg.tasks ? bg.tasks.length : 1) || 1 };
  } catch {}
  if (!items.length && !review.length && !background) return null;
  return { items, reviews: review, background, protocol };
}

function hasProtocolFields(m) { return !!m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, 'lastAskAt'); }
// 负责人最近一次活动（答完 / 发消息 / 开跑 / 新建）超过 24 小时：旧队，名单不再挂到它头上。拿不到时间不算旧。
function staleTeam(session, now) {
  let at = 0;
  try { at = require('../core/session-recency').latestActivityTime(session); } catch {}
  return at > 0 && now - at > STALE_TEAM_MS;
}
function memberRunning(sid) {
  const st = deps.statusOf(sid);
  return !!st && (RUNNING_STATES.has(st.state) || ['run', 'bg', 'wait'].includes(st.bucket));
}
// 新口径下一个成员归哪类（裁定原则）：
//   球在成员手里（负责人最近一次派活之后成员还没回报，或成员正在跑）→ 等回执，从派活时刻计时；
//   成员已回报（普通消息也算）且空闲 → 待验收，从回报时刻计时，注明是否正式交卷；
//   已离队、会话已关 / 已删、hub session 建的子会话 → 不显示。
function classifyMember(m) {
  if (m.status === 'dismissed' || m.sessionGone || m.viaHub || m.via === 'hub') return null;
  const ask = Number(m.lastAskAt) || 0, reply = Number(m.lastReplyAt) || 0, deliveredAt = Number(m.deliveredAt) || 0;
  const delivered = !!(m.delivered || deliveredAt);
  if (m.status === 'queued' || m.status === 'creating') {
    return { phase: m.status === 'queued' ? '排队等开工' : '正在建会话', since: ask || Number(m.joinedAt) || 0 };
  }
  const answered = delivered ? Math.max(reply, deliveredAt) : reply;
  // R1：手动加入、没带任务（noAsk）且负责人从没派过活的成员——没人在等它，不算等回执；回报过且空闲的仍可待验收。
  if (m.noAsk && !ask) return answered && !memberRunning(m.sid) ? { review: true, formal: delivered || !!m.lastReplyDeliver, since: answered } : null;
  if (ask > answered || !answered || (memberRunning(m.sid) && !delivered)) {
    return { phase: answered && ask <= answered ? '回报后还在干' : answered ? '返工中' : '还没回报', since: ask || Number(m.joinedAt) || 0 };
  }
  return { review: true, formal: delivered || !!m.lastReplyDeliver, since: answered };
}

// 「已等多久」的起点（C3：卡片头与侧栏同一个时钟）。新口径：最早一个仍在等的派活时刻；没有派活时刻再退到本轮结束 / 现在。
// 旧主进程（没带 lastAskAt）保持原样：卡片按本轮结束、侧栏按最早一项（成员入队时刻）。
function waitClock(w, { turnEnd = 0, now = Date.now(), place = 'card' } = {}) {
  const starts = w.items.map(x => Number(x.since) || 0).filter(x => x > 0 && x <= now);
  if (w.protocol === 'ask') return starts.length ? Math.min(...starts) : (turnEnd || now);
  if (place === 'card') return turnEnd || Math.max(0, ...starts) || now;
  return Math.min(...w.items.map(x => x.since || now));
}
function reviewClock(w, now) { const at = w.reviews.map(x => Number(x.since) || 0).filter(x => x > 0); return at.length ? Math.min(...at) : now; }
const NEVER = Number.MAX_SAFE_INTEGER;

// 卡片头用的等待模型：只给「这一轮已结束、且是会话当前这一轮」的卡。
// 有人在等 → 「等待回执」（30 分钟后提醒色）；只剩待验收 → 「待验收」（不转圈、不变色）。
function waitChipModel(session, turn, { now = Date.now() } = {}) {
  const w = waitsFor(session, { now });
  if (!w) return null;
  const reviews = w.reviews || [];
  if (w.items.length) {
    const since = waitClock(w, { turnEnd: Number(turn && turn.tsEnd) || 0, now, place: 'card' });
    return { count: w.items.length, since, warnAt: since + WARN_AFTER_MS, items: w.items, reviews, background: w.background };
  }
  if (!reviews.length) return null;
  return { count: 0, since: reviewClock(w, now), warnAt: NEVER, items: [], reviews, background: w.background };
}

// 名单里的一句状态：成员写「成员 · 还没交卷」，其余直接写阶段（已送达，等回复 / 送达未确认 …）。
function stateText(x) { return x.kind === 'member' ? ['成员', x.phase].filter(Boolean).join(' · ') : (x.phase || (x.kind === 'pending' ? '未送达' : '等回复')); }
function fmtAgo(ms) {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m < 1 ? '不到 1 分钟' : m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`;
}
function clockOf(at) { const d = new Date(Number(at) || 0); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
// 待验收一行：回报时间 + 是否正式交卷（显示放宽不改协议：普通回报仍要负责人验收或叫它补交卷）。
function reviewText(x, now) {
  return [x.formal ? '已正式交卷' : '已回报（普通消息，未交卷）', x.since ? `回报于 ${clockOf(x.since)}（${fmtAgo(now - x.since)}前）` : ''].filter(Boolean).join(' · ');
}
function tooltip(model, now = Date.now()) {
  const reviews = model.reviews || [];
  const parts = [];
  if (model.items.length) {
    const lines = model.items.map(x => `· ${x.title}（${stateText(x)}${x.since ? ' · 已等 ' + fmtAgo(now - x.since) : ''}）${x.doing ? '\n   正在：' + x.doing : ''}`);
    if (model.background) lines.push(`· 后台任务：${model.background.label}`);
    parts.push(`在等 ${model.items.length} 个会话回执：\n${lines.join('\n')}\n收到回执会自动接着干；点会话名可跳过去看进展`);
  }
  if (reviews.length) {
    parts.push(`待验收 ${reviews.length} 个成员（已回报、空闲，等负责人验收或返工）：\n${reviews.map(x => `· ${x.title}（${reviewText(x, now)}）`).join('\n')}`);
  }
  return parts.join('\n');
}
function chipText(model, now = Date.now()) {
  if (!model.count) return `📋 待验收 · ${model.review} 个成员已回报 · ${fmtAgo(now - model.since)}前`;
  const waited = now - model.since;
  const tail = model.review ? ` · 待验收 ${model.review}` : '';
  return waited >= WARN_AFTER_MS ? `⏳ 已等 ${Math.floor(waited / 60_000)} 分钟无回执 · ${model.count} 个会话${tail}`
    : `⏳ 等待回执 · ${model.count} 个会话 · 已等 ${fmtAgo(waited)}${tail}`;
}
// 卡片头徽标 + 悬停名单 + 超时后的「看进展」（跳到最早在等的那个会话）。
function renderWaitChip(model, esc, now = Date.now()) {
  if (!model) return '';
  const reviews = model.reviews || [];
  const warn = now >= model.warnAt;
  const row = (x, text) => `<a href="#" class="turn-wait-item${x.kind === 'review' ? ' review' : ''}" data-session-jump="${esc(x.sid)}" title="打开这个会话看进展">`
    + `<b>${esc(x.title)}</b><em>${esc(text)}</em>` + (x.doing ? `<span>正在：${esc(x.doing)}</span>` : '') + `</a>`;
  const rows = model.items.map(x => row(x, [stateText(x), x.since ? '已等 ' + fmtAgo(now - x.since) : ''].filter(Boolean).join(' · '))).join('');
  const reviewRows = reviews.length ? `<span class="turn-wait-pop-head">待验收（已回报、空闲，等负责人验收或返工）</span>${reviews.map(x => row(x, reviewText(x, now))).join('')}` : '';
  const bg = model.background ? `<div class="turn-wait-bg">另有后台任务：${esc(model.background.label)}</div>` : '';
  const head = model.items.length ? `<span class="turn-wait-pop-head">在等这些会话回执（收到会自动接着干）</span>${rows}` : '';
  const first = (model.items.length ? model.items : reviews).slice().sort((a, b) => (a.since || 0) - (b.since || 0))[0];
  // 悬停 / 键盘聚焦展开名单（纯 CSS，不加计时器）；名单里点会话名跳过去。
  return `<span class="turn-wait" data-copy-exclude><span class="turn-wait-chip${warn ? ' warn' : ''}${model.count ? '' : ' review'}" role="status" tabindex="0" data-wait-since="${esc(model.since)}" data-wait-warn-at="${esc(model.warnAt)}" data-wait-count="${esc(model.count)}" data-wait-review="${esc(reviews.length)}" aria-label="${esc(tooltip(model, now))}">`
    + `<span class="turn-wait-text">${esc(chipText({ ...model, review: reviews.length }, now))}</span></span>`
    + `<span class="turn-wait-pop" role="list">${head}${reviewRows}${bg}</span>`
    + (model.count ? `<button type="button" class="turn-wait-progress" data-session-jump="${esc(first.sid)}"${warn ? '' : ' hidden'} title="打开最早在等的会话「${esc(first.title)}」看进展">看进展</button>` : '') + `</span>`;
}
// 卡片计时器每秒调用：原地刷新文字，过 30 分钟换提醒色、露出「看进展」。
function tickWaitChip(el, now = Date.now()) {
  const since = Number(el.dataset.waitSince), warnAt = Number(el.dataset.waitWarnAt), count = Number(el.dataset.waitCount), review = Number(el.dataset.waitReview) || 0;
  if (!since) return;
  const text = chipText({ since, count, review }, now);
  const span = el.querySelector('.turn-wait-text');
  if (span && span.textContent !== text) span.textContent = text;
  const warn = now >= warnAt;
  if (el.classList.contains('warn') !== warn) {
    el.classList.toggle('warn', warn);
    const btn = el.parentElement && el.parentElement.querySelector('.turn-wait-progress');
    if (btn) btn.hidden = !warn;
  }
}
function waitSignature(model) {
  if (!model) return null;
  // 不含时间：时间由计时器原地走（审查 P3：结束时间缺失时 since 每次不同会导致反复重画）。
  return [model.count, model.items.map(x => [x.sid, x.title, x.kind, x.phase, x.doing]), model.background && model.background.label,
    (model.reviews || []).map(x => [x.sid, x.title, x.formal, x.since])];
}

// 侧栏：一轮结束、在等别的会话回执——给雷达一个「等回执」标识；只剩已回报的成员——「待验收 N」（不转圈）。
// 时钟与卡片头同一个（waitClock）。
function sidebarWait(session, now = Date.now()) {
  const w = waitsFor(session, { now });
  if (!w) return null;
  const reviews = w.reviews || [];
  if (!w.items.length && !reviews.length) return null;
  const title = tooltip({ items: w.items, reviews, background: w.background }, now);
  if (!w.items.length) return { count: 0, review: reviews.length, since: reviewClock(w, now), label: `待验收 · ${reviews.length} 个成员`, title };
  return { count: w.items.length, review: reviews.length, since: waitClock(w, { now, place: 'sidebar' }), label: `等回执 · ${w.items.length} 个会话`, title };
}

// 当前会话的等待摘要（谁、什么阶段、在干什么）：渲染层据此判断要不要重载卡片。
function summarySig(session) {
  const w = waitsFor(session);
  return w ? JSON.stringify([w.items.map(x => [x.sid, x.kind, x.phase, x.doing]), w.background && w.background.label,
    (w.reviews || []).map(x => [x.sid, x.formal, x.since, x.doing])]) : '';
}
// 这个会话的状态变化会不会改负责人的等待名单：新口径下成员跑起来 / 停下会在「等回执」和「待验收」之间切换，名册里显示的都算。
function isWaitingOn(session, sid) {
  if (!session || !sid) return false;
  if (hubWaitsOf(session.id).some(w => w && w.target === sid)) return true;
  const ui = deps.teamUi();
  if (!(ui && typeof ui.isLead === 'function' && ui.isLead(session.id) && typeof ui.rosterOf === 'function')) return false;
  const roster = ui.rosterOf(session.id).filter(Boolean);
  if (roster.some(hasProtocolFields)) return roster.some(m => m.sid === sid && classifyMember(m) !== null);
  return roster.some(m => m.sid === sid && !m.delivered && !m.deliveredAt && m.status !== 'dismissed');
}

module.exports = { summarySig, isWaitingOn,  setHubWaits, configure, waitsFor, waitChipModel, renderWaitChip, tickWaitChip, waitSignature, sidebarWait, hubWaitsOf, classifyMember, WARN_AFTER_MS, STALE_TEAM_MS };
