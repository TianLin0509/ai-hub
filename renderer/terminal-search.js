'use strict';

const { isBlockingModalOpen, isElementOpen } = require('./modal-layer-guard');

const SEARCH_OPTS = {
  decorations: {
    matchBackground: '#58a6ff66',
    matchBorder: '#58a6ff',
    matchOverviewRuler: '#58a6ff',
    activeMatchBackground: '#f0883e88',
    activeMatchBorder: '#f0883e',
    activeMatchColorOverviewRuler: '#f0883e',
  },
};

function createTerminalSearch(deps) {
  const {
    document,
    getActiveSessionId,
    getTerminalCache,
    getTranscriptRoot = () => null,
    // 卡片全会话检索（可选）：hasOlder() 还有没加载的更早卡片；loadedTurns() 已加载的最近回合数；
    // search(q) 后台检索整个会话；reveal(hit) 加载到命中那张卡并返回它。
    historySearch = null,
    setTimeout: later = setTimeout,
    clearTimeout: cancel = clearTimeout,
  } = deps;
  const HISTORY_DEBOUNCE_MS = 300;
  // sessionKey：检索结果属于哪个会话；切了会话就不再用旧结果（审查 P1）。
  const freshHistory = seq => ({ query: '', sessionKey: null, result: null, busy: false, revealing: false, timer: null, seq, error: '' });
  let history = freshHistory(0);
  const sessionKey = () => (historySearch && historySearch.sessionKey ? historySearch.sessionKey() : null);
  const transcript = require('./transcript-search').createTranscriptSearch(document);

  const el = document.getElementById('terminal-search');
  const input = document.getElementById('terminal-search-input');
  const count = document.getElementById('terminal-search-count');
  const prev = document.getElementById('terminal-search-prev');
  const next = document.getElementById('terminal-search-next');
  const closeBtn = document.getElementById('terminal-search-close');

  function getCached() {
    const cache = getTerminalCache();
    return cache && cache.get(getActiveSessionId());
  }

  function open() {
    if (!el || !input) return;
    el.style.display = 'flex';
    input.placeholder = getTranscriptRoot() ? (historySearch ? '查找整个对话…' : '查找当前已加载的对话…') : '查找终端…';
    input.focus();
    input.select();
    run(1, false);
    scheduleHistorySearch();
  }

  // 还没加载的命中（都比已加载的卡片早），按从早到晚排列。
  function olderHits() {
    if (!historySearch || !history.result || history.query !== input.value || history.sessionKey !== sessionKey()) return [];
    const hits = history.result.hits || [];
    if (typeof historySearch.isUnloadedHit === 'function') return hits.filter(hit => historySearch.isUnloadedHit(hit, hits));
    const loaded = Number(historySearch.loadedTurns()) || 0;
    return hits.filter(hit => hit.fromEnd >= loaded);
  }

  function showCount() {
    if (!count) return;
    const q = input.value;
    if (!q) { count.textContent = ''; return; }
    const pos = transcript.position();
    const local = pos.query === q ? `${pos.index + 1} / ${pos.total}` : '0 / 0';
    const older = olderHits();
    const olderCount = older.reduce((sum, hit) => sum + (hit.count || 1), 0);
    const parts = [local];
    if (history.revealing) parts.push('正在加载更早的卡片…');
    else if (history.busy) parts.push('正在搜更早的对话…');
    else if (history.error && history.query === q) parts.push('更早部分没搜成');
    else if (olderCount) parts.push(`更早还有 ${olderCount} 处 · 按 ↑`);
    count.textContent = parts.join(' · ');
    count.title = olderCount ? '这些命中在还没加载的更早对话里；按 Shift+Enter 或 ↑ 跳过去，会自动加载那附近的卡片' : '';
  }

  function scheduleHistorySearch() {
    if (!historySearch) return;
    if (history.timer) cancel(history.timer);
    history.timer = null;
    const q = input.value;
    const seq = ++history.seq;
    if (!q || !getTranscriptRoot() || !historySearch.hasOlder()) {
      history.busy = false; history.query = ''; history.result = null; history.error = ''; history.sessionKey = null;
      return;
    }
    const key = sessionKey();
    history.busy = true; showCount();
    history.timer = later(async () => {
      history.timer = null;
      let result = null, error = '';
      try { result = await historySearch.search(q); }
      catch (err) { error = (err && err.message) || String(err); }
      if (seq !== history.seq || input.value !== q) return;
      if (key !== sessionKey()) { scheduleHistorySearch(); return; }
      history.busy = false; history.query = q; history.sessionKey = key; history.result = result && !result.error ? result : null;
      history.error = error || (result && result.error) || '';
      showCount();
      // 已加载的卡片里一处都没有、更早的有：直接跳到离现在最近的那一处。
      const pos = transcript.position();
      if (pos.query === q && pos.total === 0) { const older = olderHits(); if (older.length) void revealHit(older[older.length - 1], q, -1); }
    }, HISTORY_DEBOUNCE_MS);
  }

  // direction：-1 往更早走（取刚加载出来的最新一处），+1 绕回整段最早一处。
  async function revealHit(hit, q, direction) {
    const own = history;
    if (own.revealing) return;
    own.revealing = true; showCount();
    let card = null;
    try { card = await historySearch.reveal(hit); }
    catch (err) { console.warn('[card-search] reveal failed:', err); }
    finally { own.revealing = false; }
    const root = getTranscriptRoot();
    if (own !== history || input.value !== q || !root) { showCount(); return; }
    // 卡片 id 对得上就定位到那张卡里；对不上（显示层合并过回合）就按方向在新加载的命中里接着走。
    if (card) transcript.find(root, q, 1, false, { within: card });
    else transcript.find(root, q, direction, true);
    // 命中在卡片里没渲染出来的部分（如思考）时，至少把这张卡带到眼前。
    const current = transcript.position().current;
    if (card && !(current && card.contains(current.startContainer))) { root._cardFollowController?.pause(); card.scrollIntoView({ block: 'center' }); }
    showCount();
  }

  function close() {
    if (!el) return;
    el.style.display = 'none';
    if (history.timer) cancel(history.timer);
    history = freshHistory(history.seq + 1);
    transcript.clear();
    const cached = getCached();
    if (cached && cached.searchAddon) cached.searchAddon.clearDecorations();
    if (cached && !getTranscriptRoot()) cached.terminal.focus();
  }

  function run(direction, advance = true) {
    if (!input || !count) return;
    const root = getTranscriptRoot();
    if (root) {
      const q = input.value;
      const pos = transcript.position();
      if (historySearch && history.sessionKey !== sessionKey() && q && !history.busy) scheduleHistorySearch();
      const older = advance ? olderHits() : [];
      // 往前翻过已加载的第一处（或往后绕回开头）时，接着走更早还没加载的命中。
      if (older.length && pos.query === q && pos.root === root
          && (pos.total === 0 || (direction < 0 && pos.index <= 0) || (direction > 0 && pos.index >= pos.total - 1))) {
        // 已加载部分一处都没有时，不论方向都先去离现在最近的那一处。
        const toNewest = direction < 0 || pos.total === 0;
        void revealHit(toNewest ? older[older.length - 1] : older[0], q, toNewest ? -1 : 1);
        return;
      }
      transcript.find(root, q, direction, advance);
      showCount();
      return;
    }
    transcript.clear();
    const cached = getCached();
    if (!cached || !cached.searchAddon || !input || !count) return;
    const q = input.value;
    if (!q) {
      cached.searchAddon.clearDecorations();
      count.textContent = '';
      return;
    }
    const found = direction >= 0
      ? cached.searchAddon.findNext(q, SEARCH_OPTS)
      : cached.searchAddon.findPrevious(q, SEARCH_OPTS);
    count.textContent = found ? '' : 'no match';
  }

  function init() {
    if (!el || !input || !count || !prev || !next || !closeBtn) return;
    input.addEventListener('input', () => { run(1, false); scheduleHistorySearch(); });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); run(e.shiftKey ? -1 : 1); }
      else if (e.key === 'Escape') { e.preventDefault(); close(); }
    });
    prev.addEventListener('click', () => run(-1));
    next.addEventListener('click', () => run(1));
    closeBtn.addEventListener('click', close);
    if (document && typeof document.addEventListener === 'function') {
      const hasHigherLayerOpen = (target) => {
        if (target && typeof target.closest === 'function' && target.closest('dialog[open]')) return true;
        if (isBlockingModalOpen(document)) return true;
        if (typeof document.querySelector === 'function' && document.querySelector('dialog[open]')) return true;
        if (typeof document.getElementById === 'function') {
          for (const id of ['context-menu', 'options-menu']) {
            const menu = document.getElementById(id);
            if (menu && isElementOpen(menu)) return true;
          }
        }
        return false;
      };
      document.addEventListener('keydown', (e) => {
        if (
          e.key !== 'Escape'
          || !el
          || el.style.display === 'none'
          || e.defaultPrevented
          || e.isComposing
          || e.keyCode === 229
          || hasHigherLayerOpen(e.target)
        ) return;
        e.preventDefault();
        close();
      });
    }
  }

  return {
    close,
    init,
    open,
    run,
  };
}

module.exports = {
  SEARCH_OPTS,
  createTerminalSearch,
};
