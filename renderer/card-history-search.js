'use strict';

// 卡片 Ctrl+F 搜整个会话的界面侧（2026-12-03，负责人 #136）：检索交给主进程读原生记录，
// 命中在还没加载的更早部分时，一次把卡片加载到命中那条附近（再多带几条上下文），然后交回给查找条定位。
const REVEAL_CONTEXT_TURNS = 6;
const BUSY_WAIT_MS = 100, BUSY_WAIT_MAX_MS = 60_000;

function createCardHistorySearch({ activeCardSession, pager, container, invoke, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const sessionKey = () => activeCardSession()?.id || null;
  function hasOlder() {
    const session = activeCardSession();
    return !!(session && pager.get(session.id).more);
  }
  function loadedTurns() {
    const session = activeCardSession();
    if (!session) return Infinity;
    const state = pager.get(session.id);
    return state.more ? state.limit : Infinity;
  }
  async function search(query) {
    const session = activeCardSession();
    if (!session) return null;
    return invoke('search-session-transcript', {
      hubSessionId: session.id,
      ccSessionId: session.ccSessionId || null,
      transcriptPath: session.transcriptPath || null,
      kind: session.kind || null,
      query,
    });
  }
  // 只认 id 完全对得上的卡；对不上（显示层合并过回合）返回 null，由查找条按方向在新加载的命中里定位。
  function cardMatchesId(card, id) {
    if (card.dataset.turnId === id || card.dataset.responseId === id) return true;
    const merged = card.dataset.mergedTurnIds;
    return !!(merged && merged.split(',').includes(id));
  }
  function cardFor(root, sessionId, hit) {
    const id = String(hit.id);
    return [...root.querySelectorAll(':scope > .turn-card')].find(card => cardMatchesId(card, id)
      && (!card.dataset.sessionId || card.dataset.sessionId === String(sessionId))) || null;
  }
  function distinctMountedTurns(cards) {
    const ids = new Set();
    for (const card of cards) {
      const merged = card.dataset.mergedTurnIds;
      if (merged) {
        for (const m of merged.split(',')) if (m) ids.add(m);
      }
      const key = card.dataset.responseId || String(card.dataset.turnId || '').split(':')[0];
      if (key) ids.add(key);
    }
    return ids.size;
  }
  function isUnloadedHit(hit, allHits = null) {
    const session = activeCardSession();
    if (!session || !hit) return false;
    const state = pager.get(session.id);
    if (!state.more) return false;
    const root = container();
    if (root && cardFor(root, session.id, hit)) return false;
    if (hit.fromEnd >= state.limit) return true;
    if (!root) return false;
    const mounted = [...root.querySelectorAll(':scope > .turn-card')].filter(card =>
      !card.dataset.sessionId || card.dataset.sessionId === String(session.id));
    if (mounted.length < state.limit) return false;
    if (hit.fromEnd < distinctMountedTurns(mounted)) return false;
    if (Array.isArray(allHits) && allHits.some(other => other && other.fromEnd >= hit.fromEnd && cardFor(root, session.id, other))) return false;
    return true;
  }
  async function reveal(hit) {
    const session = activeCardSession();
    const root = container();
    if (!session || !root || !hit) return null;
    // 用户正在点「加载更早」时等它这一页加载完，再按命中位置补齐。
    for (let waited = 0; pager.get(session.id).busy && waited < BUSY_WAIT_MAX_MS; waited += BUSY_WAIT_MS) await sleep(BUSY_WAIT_MS);
    let want = hit.fromEnd + 1 + REVEAL_CONTEXT_TURNS;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = cardFor(root, session.id, hit);
      const state = pager.get(session.id);
      if (found || !state.more) return found;
      const mounted = [...root.querySelectorAll(':scope > .turn-card')].filter(card =>
        !card.dataset.sessionId || card.dataset.sessionId === String(session.id));
      if (hit.fromEnd < state.limit && (mounted.length < state.limit || hit.fromEnd < distinctMountedTurns(mounted))) return null;
      const targetLimit = hit.fromEnd >= state.limit ? want : Math.max(want, state.limit + REVEAL_CONTEXT_TURNS);
      await pager.more(session.id, root, targetLimit);
      if (activeCardSession()?.id !== session.id) return null;
      want = Math.max(want, targetLimit) * 2;
    }
    return cardFor(root, session.id, hit);
  }
  return { sessionKey, hasOlder, loadedTurns, isUnloadedHit, search, reveal };
}

module.exports = { createCardHistorySearch, REVEAL_CONTEXT_TURNS };
