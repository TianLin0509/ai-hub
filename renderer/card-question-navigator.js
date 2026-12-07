'use strict';

function normalizeQuestionSummary(value, maxLength = 72) {
  const limit = Math.max(12, Number(maxLength) || 72);
  // 长粘贴的 <pasted_content> 外壳不显示，只显示里面的正文。
  const text = String(require('../core/prompt-submission-receipts').unwrapClaudePasteEnvelope(String(value || '').trim())).replace(/^(?:\s*\[Image #\d+\])+\s*/, '').trimStart()
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/[A-Za-z]:[\\/][^\r\n<>"`]*?\.(?:png|jpe?g|webp|gif)\b/gi, '[图片附件]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]\s)\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '（空问题）';
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function activeQuestionIndexFromTops(tops, anchor, atBottom = false) {
  if (!Array.isArray(tops) || tops.length === 0) return -1;
  if (atBottom) return tops.length - 1;
  let active = 0;
  for (let index = 0; index < tops.length; index += 1) {
    if (Number(tops[index]) <= Number(anchor)) active = index;
    else break;
  }
  return active;
}

// 同上，但卡片自上而下排列、位置单调：二分查找只量 log2(N) 张卡，不再每帧量全部提问卡。
function activeQuestionIndexByProbe(count, topAt, anchor, atBottom = false) {
  if (!(count > 0)) return -1;
  if (atBottom) return count - 1;
  let lo = 0, hi = count - 1, active = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Number(topAt(mid)) <= Number(anchor)) { active = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return active;
}

function answerTargetFromTops(tops, scrollTop, maxScroll, direction) {
  const targets = tops.map(top => Math.max(0, Math.min(maxScroll, top)));
  return direction === 'up'
    ? targets.findLastIndex(top => top < scrollTop - 2)
    : targets.findIndex(top => top > scrollTop + 2);
}

function createCardQuestionNavigator(options = {}) {
  const doc = options.document || document;
  const win = options.window || window;
  const overlay = options.overlay || doc.getElementById('msg-overlay');
  const root = options.root || doc.getElementById('card-question-nav');
  if (root) root.innerHTML = `<header class="question-directory-head"><strong>问题目录 <span class="question-directory-count"></span></strong><button type="button" class="question-directory-toggle" aria-label="折叠问题目录" title="折叠问题目录"></button></header><div class="card-question-nav-track"></div><footer class="question-directory-actions">${[['top','到顶部','M5 4h14M6 15l6-6 6 6M12 9v11'],['up','上一个回答','M6 14l6-6 6 6'],['down','下一个回答','M6 10l6 6 6-6'],['latest','回到最新','M5 20h14M6 9l6 6 6-6M12 4v11']].map(([action,label,d])=>`<button type="button" data-directory-action="${action}" title="${label}" aria-label="${label}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg></button>`).join('')}</footer><div class="card-question-nav-tooltip" role="tooltip" hidden><span class="card-question-nav-tooltip-index"></span><span class="card-question-nav-tooltip-summary"></span></div>`;
  const track = root && root.querySelector('.card-question-nav-track');
  const tooltip = root && root.querySelector('.card-question-nav-tooltip');
  const tooltipIndex = tooltip && tooltip.querySelector('.card-question-nav-tooltip-index');
  const tooltipSummary = tooltip && tooltip.querySelector('.card-question-nav-tooltip-summary');
  const getCurrentView = typeof options.getCurrentView === 'function' ? options.getCurrentView : () => 'card';
  const getActiveSessionId = typeof options.getActiveSessionId === 'function' ? options.getActiveSessionId : () => null;
  const getTurnById = typeof options.getTurnById === 'function' ? options.getTurnById : () => null;
  const raf = typeof options.requestAnimationFrame === 'function'
    ? options.requestAnimationFrame
    : (callback) => setTimeout(callback, 0);
  const cancelRaf = typeof options.cancelAnimationFrame === 'function'
    ? options.cancelAnimationFrame
    : clearTimeout;

  let entries = [];
  let lastSignature = '';
  let activeIndex = -1;
  let refreshFrame = null;
  let scrollFrame = null;
  let observer = null;
  let highlightedCard = null;
  let highlightTimer = null;
  let disposed = false;
  let resizeObserver = null, narrow = false, narrowOverride = null, preferenceKey = '';
  let hovered = false, hoverSuppressed = false, reservedExpanded = null;
  let layoutWidth = null, navigationAnchor = null, anchorFrame = null, pinnedSynced = false, observedWidth = null;
  const layout = options.layoutElement || overlay?.parentElement;
  function rememberNavigation(card) {
    navigationAnchor = card ? {card, sessionId:getActiveSessionId(), epoch:overlay._cardFollowController?.capture().epoch} : null;
  }
  function clearNavigationAnchor() { navigationAnchor = null; }
  function restoreNavigationAfterLayout() {
    if (!navigationAnchor || anchorFrame !== null) return;
    anchorFrame = raf(() => {
      anchorFrame = null;
      const anchor = navigationAnchor, follow = overlay._cardFollowController;
      if (!anchor || !anchor.card.isConnected || anchor.sessionId !== getActiveSessionId()
          || follow?.isFollowing() || anchor.epoch !== follow?.capture().epoch) return;
      const top = overlay.scrollTop + anchor.card.getBoundingClientRect().top - overlay.getBoundingClientRect().top - 10;
      // Browser anchoring may select a descendant of the preceding response.
      // A deliberate answer/question jump keeps its own anchor across reflow,
      // until the reader scrolls or otherwise changes navigation intent.
      overlay.scrollTo({top:Math.max(0, top), behavior:'instant'});
      updateActive();
    });
  }
  function storedExpanded() {
    try { return win.localStorage.getItem(preferenceKey) === 'expanded'; }
    catch { return false; }
  }
  function updateLayout() {
    if (!root || !overlay || !layout) return;
    // The old key stored an open-by-default preference; start the pin mode cleanly.
    const key = 'hub.questionDirectoryPinned.v2.' + String(getActiveSessionId() || '');
    // 宽度取 ResizeObserver 回调里记下的值（回调在排版之后，读它不额外排版）；还没回调过才当场量。
    const width = observedWidth ?? layout.clientWidth;
    const nextNarrow = width < 820;
    if (key !== preferenceKey || narrow !== nextNarrow) narrowOverride = null;
    preferenceKey = key; narrow = nextNarrow;
    const pinnedExpanded = narrow ? (narrowOverride ?? false) : storedExpanded();
    const collapsed = !(pinnedExpanded || hovered);
    const reflow = layoutWidth !== width || reservedExpanded !== pinnedExpanded;
    layoutWidth = width;
    reservedExpanded = pinnedExpanded;
    root.classList.toggle('directory-collapsed', collapsed);
    root.classList.toggle('directory-pinned', pinnedExpanded);
    root.classList.toggle('directory-hover-open', hovered && !pinnedExpanded);
    root.classList.toggle('directory-auto-collapsed', !pinnedExpanded && !hovered);
    overlay.style.setProperty('--question-directory-space', pinnedExpanded ? '252px' : '54px');
    if (options.layoutElement) layout.style.setProperty('--question-directory-space', pinnedExpanded ? '252px' : '54px');
    const toggle = root.querySelector('.question-directory-toggle');
    // 流式时每次卡片重画都会走到这里：按钮状态没变就不重写（原来每次都重设 innerHTML，白白触发样式重算）
    const toggleKey = `${collapsed}|${pinnedExpanded}`;
    if (toggle.dataset.paintKey === toggleKey) { if (reflow) { overlay._cardFollowController?.request(); restoreNavigationAfterLayout(); } return; }
    toggle.dataset.paintKey = toggleKey;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-pressed', String(pinnedExpanded));
    toggle.setAttribute('aria-label', pinnedExpanded ? '取消固定问题目录' : '固定展开问题目录');
    toggle.title = pinnedExpanded ? '取消固定问题目录' : '固定展开问题目录';
    toggle.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16m${collapsed ? '-6-11-3 3 3 3' : '-6-11 3 3-3 3'}"/></svg>`;
    if (reflow) { overlay._cardFollowController?.request(); restoreNavigationAfterLayout(); }
  }
  function toggleDirectory() {
    const pinnedExpanded = !root.classList.contains('directory-pinned');
    if (narrow) narrowOverride = pinnedExpanded;
    else { try { win.localStorage.setItem(preferenceKey, pinnedExpanded ? 'expanded' : 'collapsed'); } catch (e) { console.warn('[question-directory] preference could not be saved:', e.message); } }
    if (!pinnedExpanded) { hovered = false; hoverSuppressed = true; }
    hideTooltip(); updateLayout();
  }
  function onMouseEnter() {
    if (!hoverSuppressed && !root.classList.contains('directory-pinned')) { hovered = true; updateLayout(); }
  }
  function onMouseLeave() {
    hovered = false;
    hoverSuppressed = false;
    hideTooltip();
    updateLayout();
  }
  function navigate(action) {
    hideTooltip();
    clearNavigationAnchor();
    const follow = overlay._cardFollowController;
    if (action === 'latest') { if (follow) follow.follow(); else overlay.scrollTop = overlay.scrollHeight; }
    else {
      follow?.pause();
      if (action === 'top') overlay.scrollTo({top: 0, behavior:'auto'});
      else {
        const {cards, tops, index} = answerTarget(action);
        if (index < 0) return;
        rememberNavigation(cards[index]);
        overlay.scrollTo({top: tops[index], behavior:'auto'});
        flashCard(cards[index]);
      }
    }
    updateActive();
  }

  function answerCards() {
    const sessionId = String(getActiveSessionId() || '');
    const candidates = options.getAnswerCards ? options.getAnswerCards()
      : [...overlay.querySelectorAll(':scope > .turn-card.assistant')].filter(card =>
        !card.dataset.sessionId || card.dataset.sessionId === sessionId);
    const seen = new Set();
    return candidates.filter(card => {
      if (!card.getClientRects().length || card.dataset.phase === 'activity') return false;
      // Progress and result items from one native response share one anchor.
      const key = card.dataset.responseId && JSON.stringify([card.dataset.sessionId,
        card.dataset.responseId, card.dataset.responseAgent, card.dataset.inherited]);
      if (key && seen.has(key)) return false;
      if (key) seen.add(key);
      return true;
    });
  }

  // 滚动时只用来决定「上一个 / 下一个回答」按钮能不能点：回答卡列表在卡片增删前不变，缓存下来，
  // 每帧只量第一张和最后一张（2026-12-03 实测：239 张卡的长会话滚动时，每帧两次全量筛选 + 量位置占约 30% CPU）。
  // 卡片原地变化（流式结束、折叠）不触发 refresh，所以最多复用 500 ms；空列表不复用（审查 P2）。
  let cachedAnswerCards = null, cachedAnswerAt = 0;
  function answerEdgeDisabled() {
    const now = Date.now();
    if (!cachedAnswerCards?.length || now - cachedAnswerAt > 500 || cachedAnswerCards.some(card => !card.isConnected)) {
      cachedAnswerCards = answerCards(); cachedAnswerAt = now;
    }
    const cards = cachedAnswerCards;
    if (!cards.length) return { up: true, down: true };
    const origin = overlay.getBoundingClientRect().top;
    const maxScroll = Math.max(0, overlay.scrollHeight - overlay.clientHeight);
    const target = card => Math.max(0, Math.min(maxScroll, overlay.scrollTop + card.getBoundingClientRect().top - origin - 10));
    return { up: !(target(cards[0]) < overlay.scrollTop - 2), down: !(target(cards[cards.length - 1]) > overlay.scrollTop + 2) };
  }

  function answerTarget(direction) {
    const cards = answerCards();
    const origin = overlay.getBoundingClientRect().top;
    const tops = cards.map(card => overlay.scrollTop + card.getBoundingClientRect().top - origin - 10);
    return {cards, tops, index: answerTargetFromTops(tops, overlay.scrollTop,
      Math.max(0, overlay.scrollHeight - overlay.clientHeight), direction)};
  }

  function prefersReducedMotion() {
    try { return !!win.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
    catch { return false; }
  }

  function hideTooltip() {
    if (tooltip) tooltip.hidden = true;
  }

  function showTooltip(entry, button) {
    if (!tooltip || !entry || !button || !root) return;
    if (tooltipIndex) tooltipIndex.textContent = `问题 ${entry.index + 1} / ${entries.length}`;
    if (tooltipSummary) tooltipSummary.textContent = entry.summary;
    const rootRect = root.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const desired = buttonRect.top - rootRect.top + buttonRect.height / 2;
    tooltip.hidden = false;
    const tooltipHeight = tooltip.getBoundingClientRect().height || 0;
    const half = tooltipHeight / 2;
    const minCenter = Math.max(10, half + 4);
    const maxCenter = Math.max(minCenter, rootRect.height - half - 4);
    tooltip.style.top = `${Math.max(minCenter, Math.min(maxCenter, desired))}px`;
  }

  function setVisible(visible) {
    if (!root || !overlay) return;
    root.hidden = !visible;
    overlay.classList.toggle('question-nav-visible', visible);
    if (!visible) { hovered = false; hoverSuppressed = false; hideTooltip(); }
    // 隐藏时不量布局（2026-10-13：切到后台时这一下强制排版，公司条件下每次约 90 ms）；再显示时照常量。
    if (visible) updateLayout();
  }

  function keepActiveButtonVisible(button) {
    if (!track || !button) return;
    const top = button.offsetTop;
    const bottom = top + button.offsetHeight;
    if (top < track.scrollTop) track.scrollTop = top;
    else if (bottom > track.scrollTop + track.clientHeight) {
      track.scrollTop = Math.max(0, bottom - track.clientHeight);
    }
  }

  function updateActive({ keepMarkerVisible = true, fromScroll = false } = {}) {
    if (!overlay || entries.length === 0 || root?.hidden) return -1;
    // 贴底跟随最新输出时（2026-12-03 负责人 #252）：高亮必然是最后一个问题，「回到最新 / 下一个回答」必然不可点，
    // 卡片重画后（DOM 刚改完、量位置就要当场排版）不再重算；真实滚动触发的照常把「到顶部 / 上一个回答」算一遍——
    // 滚动事件到来时排版已经做完，读位置不贵；首次同步时还没滚到底，按钮状态要靠这一下更新（审查 P1）。
    const pinned = overlay._cardFollowController?.isFollowing?.() === true;
    if (pinned && pinnedSynced && !fromScroll && activeIndex === entries.length - 1 && !entries.some(entry => entry.button.dataset.navSynced !== '1')) return activeIndex;
    const overlayRect = pinned ? null : overlay.getBoundingClientRect();
    const anchor = pinned ? 0 : overlayRect.top + Math.min(180, overlayRect.height * 0.28);
    const atBottom = pinned || overlay.scrollHeight - overlay.scrollTop - overlay.clientHeight < 4;
    // 没加载的早期提问（card 为空）排在最前，高亮只在已加载的那段里找。
    const offset = entries.findIndex(entry => entry.card);
    if (offset < 0) return -1;
    const found = activeQuestionIndexByProbe(entries.length - offset, index => entries[offset + index].card.getBoundingClientRect().top, anchor, atBottom);
    if (found < 0) return found;
    const next = offset + found;
    pinnedSynced = pinned;
    const changed = activeIndex !== next;
    // 长会话性能（2026-10-30 实测：300 轮滚动时这里占 54% CPU）：只在高亮变化或目录刚重建时改按钮，
    // 每帧都重写全部按钮会让下一帧读位置时整页重算样式。
    const rebuilt = entries.some(entry => entry.button.dataset.navSynced !== '1');
    activeIndex = next;
    if (changed || rebuilt) entries.forEach((entry, index) => {
      const active = index === activeIndex;
      entry.button.dataset.navSynced = '1';
      if (entry.button.classList.contains('active') !== active) entry.button.classList.toggle('active', active);
      if (entry.button.tabIndex !== (active ? 0 : -1)) entry.button.tabIndex = active ? 0 : -1;
      if (active) { if (entry.button.getAttribute('aria-current') !== 'true') entry.button.setAttribute('aria-current', 'true'); }
      else if (entry.button.hasAttribute('aria-current')) entry.button.removeAttribute('aria-current');
    });
    const counter = root.querySelector('.question-directory-count');
    const count = `${activeIndex + 1}/${entries.length}`;
    if (counter && counter.textContent !== count) counter.textContent = count;
    const edges = answerEdgeDisabled();
    for (const b of root.querySelectorAll('[data-directory-action]')) {
      const action = b.dataset.directoryAction;
      const disabled = action === 'top' ? overlay.scrollTop < 2 : action === 'latest' ? atBottom : edges[action];
      if (b.disabled !== disabled) b.disabled = disabled;
    }
    if (changed && keepMarkerVisible) keepActiveButtonVisible(entries[activeIndex]?.button);
    return activeIndex;
  }

  function flashCard(card) {
    if (!card) return;
    if (highlightTimer) clearTimeout(highlightTimer);
    if (highlightedCard && highlightedCard !== card) highlightedCard.classList.remove('question-jump-highlight');
    highlightedCard = card;
    card.classList.remove('question-jump-highlight');
    // Restart the short visual confirmation even when clicking the same marker.
    void card.offsetWidth;
    card.classList.add('question-jump-highlight');
    highlightTimer = setTimeout(() => {
      card.classList.remove('question-jump-highlight');
      if (highlightedCard === card) highlightedCard = null;
      highlightTimer = null;
    }, prefersReducedMotion() ? 120 : 700);
  }

  function scrollToQuestion(index, { focusMarker = false } = {}) {
    const entry = entries[index];
    if (!entry || !overlay) return false;
    if (!entry.card) { void revealQuestion(entry, { focusMarker }); return true; }
    overlay._cardFollowController?.pause();
    rememberNavigation(entry.card);
    const overlayRect = overlay.getBoundingClientRect();
    const cardRect = entry.card.getBoundingClientRect();
    const targetTop = Math.max(0, overlay.scrollTop + cardRect.top - overlayRect.top - 10);
    const behavior = prefersReducedMotion() ? 'auto' : 'smooth';
    try { overlay.scrollTo({ top: targetTop, behavior }); }
    catch { overlay.scrollTop = targetTop; }
    activeIndex = index;
    entries.forEach((item, itemIndex) => {
      const active = itemIndex === index;
      item.button.classList.toggle('active', active);
      item.button.tabIndex = active ? 0 : -1;
      if (active) item.button.setAttribute('aria-current', 'true');
      else item.button.removeAttribute('aria-current');
    });
    keepActiveButtonVisible(entry.button);
    flashCard(entry.card);
    if (focusMarker) entry.button.focus();
    return true;
  }

  function markerKeydown(event, index) {
    let target = null;
    if (event.key === 'ArrowUp') target = Math.max(0, index - 1);
    else if (event.key === 'ArrowDown') target = Math.min(entries.length - 1, index + 1);
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = entries.length - 1;
    if (target === null || target === index) return;
    event.preventDefault();
    scrollToQuestion(target, { focusMarker: true });
  }

  function questionTextForCard(card) {
    const turnId = card.dataset.turnId || '';
    const turn = turnId ? getTurnById(turnId) : null;
    if (turn && typeof turn.text === 'string') return turn.assistantContext?.userText ?? turn.text;
    return card.querySelector('.turn-body')?.innerText || '';
  }

  function refresh() {
    if (disposed || !root || !track || !overlay) return { count: 0, activeIndex: -1, visible: false };
    refreshFrame = null;
    const sessionId = String(getActiveSessionId() || '');
    const cardViewVisible = getCurrentView() === 'card' && !!sessionId && !overlay.classList.contains('hidden');
    const customEntries = cardViewVisible && options.getEntries ? options.getEntries() : null;
    const bridgeMessageKind = () => null;
    const { isTeamMessage, promptNoticeOfTurn } = require('./team-notice-identity');
    const systemTurn = card => /^soft-compact-/.test(card.dataset.submissionId || '')
      || !!promptNoticeOfTurn(getTurnById(card.dataset.turnId || '') || { role: 'user', text: questionTextForCard(card) });
    const cards = customEntries ? customEntries.map(entry => entry.card) : cardViewVisible
      ? Array.from(overlay.querySelectorAll(':scope > .turn-card.user')).filter(card => (
        (!card.dataset.sessionId || card.dataset.sessionId === sessionId) && !bridgeMessageKind(questionTextForCard(card))
        && !isTeamMessage(questionTextForCard(card)) && !systemTurn(card)
      ))
      : [];

    // 重启后卡片只挂最近几页：更早的提问从整段索引补在前面（不加载卡片，点到再加载）。
    const virtual = cardViewVisible && !customEntries && typeof options.getUnloadedQuestions === 'function'
      ? (options.getUnloadedQuestions() || []).filter(q => q && String(q.text || '').trim() && !cards.some(card => card.dataset.turnId === String(q.id))
        && !bridgeMessageKind(q.text) && !isTeamMessage(q.text) && !/^soft-compact-/.test(q.clientSubmissionId || '')
        && !promptNoticeOfTurn({ role: 'user', text: q.text, clientSubmissionId: q.clientSubmissionId, source: q.source })) : [];
    // 问题列表没变（同一批提问卡、同样的摘要）就不重建目录：流式时卡片每 150 ms 重画一次，
    // 原来每次都清空重建全部按钮并重新量布局。
    // 签名按「最终显示的内容」算：提问原文 + 说明（群聊的「N 位成员已回复」、时间），任何一样变了都重建。
    const signature = JSON.stringify([sessionId, virtual.map(q => [q.id, q.text, q.ts]), cards.map((card, index) => {
      const turn = getTurnById(card.dataset.turnId || '');
      return [card.dataset.turnId || '', customEntries?.[index]?.text ?? questionTextForCard(card),
        customEntries?.[index]?.meta || '', customEntries?.[index]?.timestamp || turn?.ts || turn?.timestamp || ''];
    })]);
    if (signature === lastSignature && entries.length === virtual.length + cards.length && cards.every((card, i) => entries[virtual.length + i]?.card === card)) {
      if (cards.length) updateActive({ keepMarkerVisible: false });
      return { count: entries.length, activeIndex, visible: cards.length > 0 };
    }
    lastSignature = signature;
    track.replaceChildren();
    entries = [];
    cachedAnswerCards = null;
    activeIndex = -1;
    const total = virtual.length + cards.length;
    root.classList.toggle('dense', total > 12);
    root.classList.toggle('very-dense', total > 28);
    if (total < 1) {
      setVisible(false);
      return { count: total, activeIndex, visible: false };
    }

    const fragment = doc.createDocumentFragment();
    const addButton = (index, summary, meta, entryFields) => {
      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'card-question-nav-item' + (entryFields.card ? '' : ' question-unloaded');
      button.tabIndex = -1;
      button.dataset.questionIndex = String(index);
      button.setAttribute('aria-label', `跳转到问题 ${index + 1}：${summary}`);
      button.title = `问题 ${index + 1}：${summary}` + (entryFields.card ? '' : '（较早的对话，点开会自动加载附近的卡片）');
      const dot = doc.createElement('span'); dot.className = 'card-question-nav-dot'; dot.setAttribute('aria-hidden', 'true');
      const label = doc.createElement('span'); label.className = 'card-question-nav-label'; label.textContent = `Q${index + 1}`;
      const title = doc.createElement('span'); title.className = 'question-directory-title'; title.textContent = summary;
      const detail = doc.createElement('small'); detail.textContent = meta; title.appendChild(detail);
      button.append(dot, label, title);
      const entry = { index, button, summary, ...entryFields };
      button.addEventListener('click', () => scrollToQuestion(index));
      button.addEventListener('keydown', event => markerKeydown(event, index));
      button.addEventListener('mouseenter', () => showTooltip(entry, button));
      button.addEventListener('mouseleave', hideTooltip);
      button.addEventListener('focus', () => showTooltip(entry, button));
      button.addEventListener('blur', hideTooltip);
      entries.push(entry);
      fragment.appendChild(button);
    };
    virtual.forEach((q, index) => {
      const time = q.ts ? require('../core/beijing-time').formatBeijingClock(q.ts) : '';
      addButton(index, normalizeQuestionSummary(q.text), time || '较早的提问', { card: null, virtual: q });
    });
    cards.forEach((card, cardIndex) => {
      const index = virtual.length + cardIndex;
      const raw = customEntries?.[cardIndex]?.text ?? questionTextForCard(card);
      const summary = normalizeQuestionSummary(raw);
      const turn = getTurnById(card.dataset.turnId || '');
      const timestamp = customEntries?.[cardIndex]?.timestamp || turn?.ts || turn?.timestamp;
      const time = timestamp ? require('../core/beijing-time').formatBeijingClock(timestamp) : '';
      addButton(index, summary, customEntries?.[cardIndex]?.meta || time || '用户提问', { card });
    });
    track.appendChild(fragment);
    setVisible(true);
    updateActive({ keepMarkerVisible: false });
    return { count: entries.length, activeIndex, visible: true };
  }

  // 点到还没加载的早期提问：先把卡片加载到那条附近，再跳过去（2026-12-03 走查第 5 条）。
  async function revealQuestion(entry, { focusMarker = false } = {}) {
    if (!options.revealQuestion || entry.revealing) return;
    entry.revealing = true;
    entry.button.classList.add('question-loading');
    const detail = entry.button.querySelector('small');
    const before = detail ? detail.textContent : '';
    if (detail) detail.textContent = '正在加载这段对话…';
    let card = null;
    try { card = await options.revealQuestion(entry.virtual); }
    catch (error) { console.warn('[question-directory] reveal failed:', error); }
    finally { entry.revealing = false; entry.button.classList.remove('question-loading'); if (detail && detail.isConnected) detail.textContent = before; }
    if (disposed) return;
    refresh();
    let target = card ? entries.findIndex(item => item.card === card) : -1;
    // id 对不上（显示层合并过回合）：取时间上不早于它的第一条已加载提问。
    if (target < 0 && entry.virtual.ts) {
      const at = Date.parse(entry.virtual.ts) || Number(entry.virtual.ts);
      target = entries.findIndex(item => item.card && (Date.parse(getTurnById(item.card.dataset.turnId || '')?.ts) || 0) >= at);
    }
    if (target >= 0 && entries[target].card) scrollToQuestion(target, { focusMarker });
  }

  function scheduleRefresh() {
    if (disposed || refreshFrame !== null) return;
    refreshFrame = raf(refresh);
  }

  function onScroll() {
    if (disposed || scrollFrame !== null) return;
    scrollFrame = raf(() => {
      scrollFrame = null;
      updateActive({ fromScroll: true });
    });
  }

  function init() {
    if (!root || !track || !overlay) return false;
    overlay.addEventListener('scroll', onScroll, { passive: true });
    for (const type of ['wheel','touchstart','pointerdown','keydown']) overlay.addEventListener(type, clearNavigationAnchor, {passive:true});
    if (typeof win.MutationObserver === 'function') {
      observer = new win.MutationObserver(records => {
        if (records.some(r=>r.target === overlay || r.target.closest?.('.mr-gc-msg') || r.addedNodes.length || r.removedNodes.length)) scheduleRefresh();
      });
      observer.observe(overlay, { childList: true, subtree: !!options.getEntries });
    }
    root.querySelector('.question-directory-toggle').addEventListener('click', toggleDirectory);
    root.addEventListener('mouseenter', onMouseEnter);
    root.addEventListener('mouseleave', onMouseLeave);
    root.querySelectorAll('[data-directory-action]').forEach(b => b.addEventListener('click', () => navigate(b.dataset.directoryAction)));
    if (typeof win.ResizeObserver === 'function' && layout) { resizeObserver = new win.ResizeObserver(() => { observedWidth = layout.clientWidth; updateLayout(); }); resizeObserver.observe(layout); }
    scheduleRefresh();
    return true;
  }

  function dispose() {
    disposed = true;
    if (refreshFrame !== null) cancelRaf(refreshFrame);
    if (scrollFrame !== null) cancelRaf(scrollFrame);
    if (anchorFrame !== null) cancelRaf(anchorFrame);
    if (highlightTimer) clearTimeout(highlightTimer);
    observer?.disconnect(); resizeObserver?.disconnect();
    root?.removeEventListener('mouseenter', onMouseEnter);
    root?.removeEventListener('mouseleave', onMouseLeave);
    overlay?.removeEventListener('scroll', onScroll);
    for (const type of ['wheel','touchstart','pointerdown','keydown']) overlay?.removeEventListener(type, clearNavigationAnchor);
    if (highlightedCard) highlightedCard.classList.remove('question-jump-highlight');
    entries = [];
    setVisible(false);
  }

  return {
    dispose,
    init,
    refresh,
    scheduleRefresh,
    scrollToQuestion,
    updateActive,
    updateLayout,
    getState: () => ({
      count: entries.length,
      activeIndex,
      visible: !!root && !root.hidden,
      collapsed: root?.classList.contains('directory-collapsed'),
      autoCollapsed: root?.classList.contains('directory-auto-collapsed'),
      summaries: entries.map(entry => entry.summary),
    }),
  };
}

module.exports = {
  answerTargetFromTops,
  activeQuestionIndexFromTops,
  activeQuestionIndexByProbe,
  createCardQuestionNavigator,
  normalizeQuestionSummary,
};
