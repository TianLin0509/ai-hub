'use strict';

const SKIP_SELECTOR = 'script,style,button,textarea,[hidden],.turn-meta,.turn-toolbar,.body-fold-toggle,.conversation-long-preview';
// 折叠着的 <details> 里，浏览器不给内容算样式；每读一次 getComputedStyle 都要整页强制重算一遍
// （2026-12-03 实测：刚加载出的 239 张卡里约千个折叠块，一次查找 7.5 秒）。这些元素按标签的默认显示方式判断块与行内。
const INLINE_TAGS = new Set('A ABBR B BDI BDO BR CITE CODE DATA DFN EM I IMG KBD LABEL MARK Q S SAMP SMALL SPAN STRONG SUB SUP TIME U VAR WBR SVG'.split(' '));

// 把 root 下看得见的文字拼成一段（块之间补换行），并记下每个文字节点在其中的位置。
// 长会话性能（2026-12-03 实测：239 张卡、7.8 万节点时，旧写法每个文字节点都往上逐层 getComputedStyle，
// 一次查找 0.4–13 秒）：改成按元素过滤——隐藏或跳过的元素整棵子树一次排除，每个元素只算一次样式。
function collectTextRecords(root) {
  const doc = root.ownerDocument, win = doc.defaultView;
  const display = new Map(), folded = new Map();
  // 是否在一个折叠着的 <details> 的内容里（它自己的 <summary> 照常显示，不算）。
  const inFolded = el => {
    if (el === root || !el.parentElement) return false;
    let f = folded.get(el);
    if (f === undefined) {
      const parent = el.parentElement;
      f = inFolded(parent) || (parent.tagName === 'DETAILS' && !parent.open && !(el.tagName === 'SUMMARY' && parent.querySelector(':scope > summary') === el));
      folded.set(el, f);
    }
    return f;
  };
  const displayOf = el => {
    let d = display.get(el);
    if (d === undefined) {
      d = inFolded(el) ? (el.style.display || (el.classList.contains('hidden') ? 'none' : INLINE_TAGS.has(el.tagName) ? 'inline' : 'block')) : win.getComputedStyle(el).display;
      display.set(el, d);
    }
    return d;
  };
  const records = [];
  let text = '', previousBlock;
  const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_ELEMENT | win.NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 1) {
        return node.matches(SKIP_SELECTOR) || displayOf(node) === 'none' ? win.NodeFilter.FILTER_REJECT : win.NodeFilter.FILTER_SKIP;
      }
      return node.nodeValue && node.parentElement ? win.NodeFilter.FILTER_ACCEPT : win.NodeFilter.FILTER_REJECT;
    },
  });
  let node;
  while ((node = walker.nextNode())) {
    let block = node.parentElement;
    while (block !== root && ['inline', 'contents'].includes(displayOf(block))) block = block.parentElement;
    if (records.length && previousBlock !== block) text += '\n';
    const start = text.length;
    text += node.nodeValue;
    records.push({ node, start, end: text.length });
    previousBlock = block;
  }
  return { text, records };
}

function matchRanges(doc, { text, records }, query) {
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const ranges = [];
  let match, cursor = 0;
  while ((match = pattern.exec(text))) {
    const end = match.index + match[0].length;
    while (cursor < records.length && records[cursor].end <= match.index) cursor++;
    const startNode = records[cursor];
    let last = cursor;
    while (last < records.length && records[last].end < end) last++;
    const endNode = records[last];
    if (!startNode || !endNode) continue;
    const range = doc.createRange();
    range.setStart(startNode.node, match.index - startNode.start);
    range.setEnd(endNode.node, end - endNode.start);
    ranges.push(range);
  }
  return ranges;
}

// DOM ranges preserve Markdown, copy handlers and streaming card identity.
function collectTranscriptMatches(root, query) {
  if (!root || !query) return [];
  return matchRanges(root.ownerDocument, collectTextRecords(root), query);
}

// 连续敲字时复用同一份文字快照：root 内有任何增删、改字、改属性（折叠/展开、流式更新）就作废重建。
function createTextRecordCache(win) {
  let root = null, data = null, observer = null;
  function invalidate() { data = null; }
  function get(nextRoot) {
    if (nextRoot !== root) {
      observer?.disconnect(); observer = null; root = nextRoot; data = null;
      if (root && typeof win.MutationObserver === 'function') {
        observer = new win.MutationObserver(invalidate);
        observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
      }
    }
    if (!data || !observer) data = collectTextRecords(root);
    return data;
  }
  function reset() { observer?.disconnect(); observer = null; root = null; data = null; }
  return { get, reset };
}

function createTranscriptSearch(document) {
  const win = document.defaultView || {};
  const textCache = createTextRecordCache(win);
  let root = null, query = '', matches = [], index = -1;
  function clear() {
    win.CSS?.highlights?.delete('session-find-all');
    win.CSS?.highlights?.delete('session-find-current');
    textCache.reset();
    root = null; query = ''; matches = []; index = -1;
  }
  // within：全会话检索加载出更早的卡片后，定位到这张卡里的第一处命中（没有就按原规则）。
  function find(nextRoot, nextQuery, direction = 1, advance = true, { within = null } = {}) {
    const previous = matches[index];
    const changed = root !== nextRoot || query !== nextQuery;
    root = nextRoot; query = nextQuery;
    matches = root && query ? matchRanges(document, textCache.get(root), query) : [];
    const attachedIndex = changed ? -1 : matches.findIndex(r => previous && r.startContainer === previous.startContainer && r.startOffset === previous.startOffset);
    // History hydration can replace a card between keystrokes. Keep the ordinal
    // when its Range detached instead of jumping back to the first result.
    const priorIndex = changed ? -1 : attachedIndex >= 0 ? attachedIndex : Math.min(index, matches.length - 1);
    const inside = within ? matches.findIndex(r => within.contains(r.startContainer)) : -1;
    index = inside >= 0 ? inside : matches.length ? (priorIndex < 0 ? (direction < 0 ? matches.length - 1 : 0)
      : (priorIndex + (advance ? direction : 0) + matches.length) % matches.length) : -1;
    win.CSS?.highlights?.delete('session-find-all');
    win.CSS?.highlights?.delete('session-find-current');
    if (index >= 0) {
      const current = matches[index];
      let parent = current.startContainer.parentElement;
      const article = parent.closest('.mr-gc-msg.gc-journal-long');
      if (article && article.dataset.journalExpanded !== 'true') article.querySelector('.gc-journal-expand')?.click();
      for (let el = parent; el && el !== root; el = el.parentElement) {
        if (el.tagName === 'DETAILS') el.open = true;
        if (el.classList.contains('folded')) {
          el.closest('.turn-card')?.querySelector('[data-action="body-expand"]')?.click();
        }
      }
      if (win.CSS?.highlights && win.Highlight) {
        win.CSS.highlights.set('session-find-all', new win.Highlight(...matches));
        win.CSS.highlights.set('session-find-current', new win.Highlight(current));
      }
      root._cardFollowController?.pause();
      const rect = current.getBoundingClientRect(), bounds = root.getBoundingClientRect();
      if (rect.top < bounds.top + 8 || rect.bottom > bounds.bottom - 8) root.scrollTop += rect.top - bounds.top - root.clientHeight * .4;
    }
    return { index: index + 1, total: matches.length };
  }
  const position = () => ({ root, query, index, total: matches.length, current: matches[index] || null });
  return { clear, find, position };
}
module.exports = { collectTranscriptMatches, createTranscriptSearch };
