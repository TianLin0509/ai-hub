'use strict';
// 1. 已在跑的不算待续：会话现在的侧栏状态是运行中 / 等后台 / 等你授权 / 等额度自动继续 / 定时自动继续，
//    或者这条记录之后它又开工过一轮（runStartedAt / lastRunStartedAt 晚于记录时间 30 秒以上：你手动喊过、或自动续上了）。
//    只认这两类硬证据；就绪、未读、休眠、运行异常、已关闭、状态拿不到的一律留着（宁可多留，别漏掉真要续的）。
// 2. 你点过「跳过」的：只从这里收起、不再计数；不关会话、不删记录，随时可在「已收起」里取消。
// 收起的行仍在卡里，带 hide 字段，界面折叠显示；关掉这道过滤只需让 liveOf 返回 null。
const SKIP_KEY = 'overviewResumeSkips';
const SKIP_KEEP_MS = 7 * 86400_000; // 跳过记录保留 7 天（续跑 Tab 只看近 3 天，留余量）
const NEW_TURN_GRACE_MS = 30_000;
const LIVE = { run: '正在运行', bg: '在等后台结果，会自己接着干', wait: '停在授权或确认窗口，去会话里点一下', quota: '等额度恢复后会自动继续', timer: '定好了时间会自动继续' };
const skipKey = (cardId, sessionId) => `${cardId}|${sessionId}`;

const fmt = at => new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

// 会话此刻是否已经在跑（返回 { code, label } 或 null）。view：侧栏推过来的状态快照；meta：会话元数据。
function liveOf({ row, view, meta }) {
  if (!row || row.action === 'resumed') return null;
  const state = view?.hubState?.state;
  if (LIVE[state]) return { code: 'live-' + state, label: LIVE[state] };
  const at = Number(row.at) || 0;
  const started = Math.max(Number(meta?.runStartedAt) || 0, Number(meta?.lastRunStartedAt) || 0);
  if (at && started > at + NEW_TURN_GRACE_MS) return { code: 'new-turn', label: `${fmt(started)} 又开工过（你手动喊过或已自动续上）` };
  return null;
}

function readSkips(store, now = Date.now()) {
  const raw = (store && store.get(SKIP_KEY)) || {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) if (Number(v) > now - SKIP_KEEP_MS) out[k] = Number(v);
  return out;
}

// keys：[{ cardId, sessionId }]；on=false 为取消跳过。
function setSkips(store, keys, on, now = Date.now()) {
  const skips = readSkips(store, now);
  for (const { cardId, sessionId } of keys || []) {
    if (!cardId || !sessionId) continue;
    if (on) skips[skipKey(cardId, sessionId)] = now; else delete skips[skipKey(cardId, sessionId)];
  }
  store.set(SKIP_KEY, skips);
  return skips;
}

// 给 list 出去的卡逐行标注：row.hide = { code, label }（skip 或 live-*/new-turn），不改原卡。
function annotate(cards, { skips = {}, viewOf = () => null, metaOf = () => null } = {}) {
  return (cards || []).map(card => ({
    ...card,
    rows: (card.rows || []).map(row => {
      const { hide: _old, ...base } = row;
      if (skips[skipKey(card.id, row.id)]) return { ...base, hide: { code: 'skip', label: `你 ${fmt(skips[skipKey(card.id, row.id)])} 点了跳过` } };
      let live = null;
      try { live = liveOf({ row, view: viewOf(row.id), meta: metaOf(row.id) }); } catch { live = null; }
      return live ? { ...base, hide: live } : base;
    }),
  }));
}

module.exports = { SKIP_KEY, LIVE, liveOf, readSkips, setSkips, annotate, skipKey };
