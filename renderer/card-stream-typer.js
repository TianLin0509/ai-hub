'use strict';
// 卡片每 150 ms 左右整卡重画一次，新到的 30–100 个字会一下子跳出来。这里在两次重画之间按帧把新字匀速补出：
//   - 重画后（同一任务、绘制前）把还没「打」出来的文字先藏起，再每帧放出几个字，末尾一个闪烁光标；
//   - 速度按积压量自适应：大约在下一批字到之前刚好打完；积压过多（重新打开会话、长段一次到达）直接追平到最后一小段；
//   - 只处理正在流的那一块（回答正文气泡 .is-streaming、思考实况框），已结束的卡片一律原样显示，回合结束立即全文。
// 目标元素：带 data-stream-typer="<种类>" 的元素；data-stream-total="<绝对字数>" 可选（思考框只显示末尾一段时，
// 用它对齐「已打到第几个字」，避免窗口滑动时重打）。光标只给 data-stream-cursor 的目标。

const DRAIN_MS = 380;       // 积压大约在这么久内打完（略大于卡片刷新间隔，字流不断档）
const MIN_RATE = 0.035;     // 至少每秒 35 字，积压很少时也在动
const MAX_BACKLOG = 1200;   // 积压超过这么多字：直接追平，只留最后一段打
const KEEP_TAIL = 160;
const FIRST_SEEN_TAIL = 240; // 中途第一次看到一段长正文（切回会话）：只把最后这一段打出来

// isPaused：用户正在输入框打字时为真（typing-activity.js）。这期间不逐帧补字：每次重画直接显示全文，
// 省下每帧的文本改写和重排，把主线程让给按键；停手后下一次重画恢复打字机。
function createStreamTyper({ win = window, doc = document, isPaused = () => require('./typing-activity').isTyping() } = {}) {
  const states = new Map(); // key -> { shown, head, lastSeen }
  const targets = new Set();
  let raf = 0, last = 0;

  // 一次文档序遍历：收集文本节点及其起点，并给每个块级元素（段落、列表项、代码块、表格行……）记下它开始处的字数。
  // 起点还没打到的块整块藏起，免得空的列表点、代码框、表格先冒出来（嵌套列表的列表项也算）。
  const BLOCK = /^(?:P|LI|UL|OL|PRE|TABLE|THEAD|TBODY|TR|BLOCKQUOTE|H[1-6]|HR|DIV|DETAILS|FIGURE|IMG)$/;
  function walk(el) {
    const nodes = [], texts = [], starts = [], blocks = [];
    let total = 0;
    const walker = doc.createTreeWalker(el, 1 | 4 /* SHOW_ELEMENT | SHOW_TEXT */);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 1) {
        if (n.classList?.contains('stream-cursor')) continue;
        if (BLOCK.test(n.tagName)) blocks.push({ el: n, start: total });
        continue;
      }
      if (n.parentElement?.closest?.('.stream-cursor')) continue;
      nodes.push(n); texts.push(n.nodeValue); starts.push(total); total += n.nodeValue.length;
    }
    return { nodes, texts, starts, blocks, total };
  }

  // 记下目标的原文（重画后 DOM 是全文）。
  function capture(host, kind, key) {
    // 进展行形态的正文：只打内容区，时间与按钮不动。
    const el = host.querySelector(':scope > .conversation-progress-content') || host;
    const { nodes, texts, starts, blocks, total } = walk(el);
    const abs = Number(host.dataset.streamTotal);
    const offset = Number.isFinite(abs) && abs >= total ? abs - total : 0;
    const full = texts.join('');
    let st = states.get(key);
    if (!st) {
      st = { shown: Math.max(offset, offset + total - FIRST_SEEN_TAIL), head: '' };
      states.set(key, st);
    } else if (!offset && st.head && !full.startsWith(st.head)) {
      st.shown = 0; // 同一张卡换了一段新正文（上一段已归入进展）：从头打
    } else if (offset && st.shown < offset) {
      st.shown = Math.max(st.shown, offset); // 思考框窗口前移，窗口之前的字早已打过
    }
    st.lastSeen = Date.now();
    const t = { host, el, kind, key, nodes, texts, full, starts, total, offset, blocks, rendered: -1,
      cursor: host.hasAttribute('data-stream-cursor') ? makeCursor() : null };
    host.__streamTyper = t;
    host.classList.add('st-typing');
    return t;
  }

  function makeCursor() {
    const c = doc.createElement('span');
    c.className = 'stream-cursor';
    c.setAttribute('aria-hidden', 'true');
    c.setAttribute('data-copy-exclude', '');
    return c;
  }

  function render(t, shownAbs) {
    const n = Math.max(0, Math.min(t.total, Math.floor(shownAbs - t.offset)));
    if (n === t.rendered) return;
    t.rendered = n;
    let anchor = null;
    for (let i = 0; i < t.nodes.length; i++) {
      const start = t.starts[i], full = t.texts[i];
      const value = start + full.length <= n ? full : start >= n ? '' : full.slice(0, n - start);
      if (t.nodes[i].nodeValue !== value) t.nodes[i].nodeValue = value;
      if (value && start < n) anchor = t.nodes[i];
    }
    const done = n >= t.total;
    for (const b of t.blocks) {
      const hide = !done && b.start >= n && b.start > 0;
      if (b.el.classList.contains('st-hide') !== hide) b.el.classList.toggle('st-hide', hide);
    }
    if (t.cursor) {
      if (anchor?.parentNode) anchor.parentNode.insertBefore(t.cursor, anchor.nextSibling);
      else if (t.cursor.parentNode !== t.el) t.el.appendChild(t.cursor);
    }
  }

  function step(now) {
    raf = 0;
    const dt = Math.min(100, Math.max(0, now - (last || now)));
    last = now;
    let busy = false;
    let paused = false;
    try { paused = !!isPaused(); } catch { paused = false; }
    for (const t of [...targets]) {
      if (!t.host.isConnected || t.host.__streamTyper !== t) { targets.delete(t); continue; }
      // 公式等异步后处理换掉了文本节点：这块不再打字（下一次重画会重新接管），也不拿半截内容当原文重记。
      if (t.nodes.length && (!t.nodes[0].isConnected || !t.nodes[t.nodes.length - 1].isConnected)) { if (t.cursor) t.cursor.remove(); targets.delete(t); continue; }
      const st = states.get(t.key);
      const end = t.offset + t.total;
      let backlog = end - st.shown;
      if (backlog > MAX_BACKLOG) { st.shown = end - KEEP_TAIL; backlog = KEEP_TAIL; }
      if (paused) { st.shown = end; backlog = 0; }
      if (backlog > 0) {
        st.shown = Math.min(end, st.shown + Math.max(MIN_RATE, backlog / DRAIN_MS) * dt);
        busy = true;
      }
      st.head = t.offset ? '' : t.full.slice(0, Math.min(64, Math.floor(st.shown)));
      render(t, st.shown);
    }
    if (busy) schedule(); else last = 0;
  }
  function schedule() { if (!raf) raf = win.requestAnimationFrame(step); }

  // 卡片刚画完（或原位重画完）时调用：找出这张卡里正在流的目标，藏起没打出的字。
  function attach(card) {
    if (!card?.querySelectorAll) return;
    const id = card.dataset?.turnId || '';
    // 窗口隐藏时 requestAnimationFrame 不跑，step() 清不掉被换下的旧目标；每次接管前先清，免得隐藏期间攒下整棵旧卡片 DOM。
    for (const t of targets) if (!t.host.isConnected || t.host.__streamTyper !== t) targets.delete(t);
    for (const el of card.querySelectorAll('[data-stream-typer]')) {
      if (el.__streamTyper) continue; // DOM 没换（签名相同），沿用当前进度
      const key = id + ':' + el.dataset.streamTyper;
      const t = capture(el, el.dataset.streamTyper, key);
      targets.add(t);
      render(t, states.get(key).shown);
    }
    // 不再流的目标（回合结束、正文块写完）：进度作废，下次从头算；当前 DOM 已是全文，不需要处理。
    for (const key of [...states.keys()]) {
      if (key.startsWith(id + ':') && !card.querySelector(`[data-stream-typer="${key.slice(id.length + 1)}"]`)) states.delete(key);
    }
    if (states.size > 40) for (const [k, v] of states) if (Date.now() - (v.lastSeen || 0) > 600000) states.delete(k);
    schedule();
  }

  // 段落级原地更新前调用（2026-12-03 #262）：把这张卡里打字机藏起的字、隐藏的段落和光标都还原成全文，并解除接管，
  // 这样旧卡和新渲染的全文能逐节点比；进度（states）保留，重画后 attach 重新接管、接着上次的位置打。
  function release(card) {
    if (!card?.querySelectorAll) return;
    for (const el of card.querySelectorAll('[data-stream-typer]')) {
      const t = el.__streamTyper;
      if (!t) continue;
      t.rendered = -1;
      render(t, t.offset + t.total);
      if (t.cursor) t.cursor.remove();
      targets.delete(t);
      delete el.__streamTyper;
      // st-typing 不摘：摘了再加会重算整段正文的样式；还在流就由段落级对齐保留，流完随新卡自然去掉。
    }
  }

  function stats() { return { targets: targets.size, states: states.size }; }
  return { attach, release, stats };
}

module.exports = { createStreamTyper, DRAIN_MS, MIN_RATE, MAX_BACKLOG };
