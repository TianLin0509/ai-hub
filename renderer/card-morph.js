'use strict';

// 卡片段落级原地更新（2026-12-03 负责人 #262）：流式输出时每次都会把整轮回答重新渲染成一张新卡。
// 原来用 replaceChildren 把旧卡的子节点整批换新，卡越写越长，每次都整卡重新排版。
// 这里把新卡逐节点对到旧卡上：完全相同的子树原样保留（浏览器复用它们的排版结果），
// 文字变了的只改文字，属性变了的只同步属性，其余才替换、追加或删除。
// 调用方保证新卡已经做完「不依赖排版」的加工（代码块、工具结果、路径链接、公式），
// 所以比较的是最终形态；依赖排版的加工（长文折叠、折叠状态、图片）在对齐之后照常补做。

// 类名变化代价很大：.turn-body.st-typing:not(:has(> *)) 这类规则让正文上一个类名的增减重算整段正文的样式（实测长卡 44 ms）。
// 打字机挂在正在流的正文上的 st-typing：新卡里这个元素仍带 data-stream-typer（还在流）就原样保留，免得每次重画摘了又加。
const STICKY_WHILE_STREAMING = ['st-typing'];
function classValue(target, source) {
  const value = source.getAttribute('class');
  if (!source.hasAttribute('data-stream-typer') || !target.classList) return value;
  const keep = STICKY_WHILE_STREAMING.filter(name => target.classList.contains(name) && !source.classList.contains(name));
  return keep.length ? [value || '', ...keep].join(' ').trim() : value;
}
function syncAttributes(target, source) {
  const names = new Set();
  for (const attribute of Array.from(source.attributes || [])) {
    names.add(attribute.name);
    const value = attribute.name === 'class' ? classValue(target, source) : attribute.value;
    if (target.getAttribute(attribute.name) !== value) target.setAttribute(attribute.name, value);
  }
  for (const attribute of Array.from(target.attributes || [])) {
    if (!names.has(attribute.name)) target.removeAttribute(attribute.name);
  }
}

// 表单控件、媒体等带内部状态的元素不往里递归：直接换新，和原来整卡换新的结果一致。
const OPAQUE = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'SVG', 'svg', 'MATH', 'math', 'IMG']);

function morphNode(old, next, stats, skip = null) {
  if (old === next) return old;
  if (old.nodeType !== next.nodeType) { old.replaceWith(next); stats.replaced++; return next; }
  if (old.nodeType === 3 || old.nodeType === 8) {
    if (old.data !== next.data) { old.data = next.data; stats.text++; }
    else stats.kept++;
    return old;
  }
  if (old.nodeType !== 1) { old.replaceWith(next); stats.replaced++; return next; }
  if (old.isEqualNode(next) || (sameExceptSticky(old, next) && old.isEqualNode(withStickyClass(old, next)))) { stats.kept++; return old; }
  if (old.tagName !== next.tagName || OPAQUE.has(old.tagName)) { old.replaceWith(next); stats.replaced++; return next; }
  syncAttributes(old, next);
  morphChildren(old, next, stats, skip);
  stats.patched++;
  return old;
}

// 子节点按位置对齐（流式只在后面追加或改最后几段，前面的段落位置不变）。
// skip(old)：旧卡里由别处挂进来、新卡里本来就没有的节点（如标题栏里的「工作中」转圈），各层都留在原处不参与对齐。
// 只差保留的 st-typing 时也算相同（否则正在流的整段正文每次都要逐个比下去）。
function sameExceptSticky(old, next) {
  return old.nodeType === 1 && next.hasAttribute?.('data-stream-typer') && old.classList?.contains('st-typing') && !next.classList.contains('st-typing');
}
function withStickyClass(old, next) {
  next.setAttribute('class', classValue(old, next));
  return next;
}

function morphChildren(oldParent, newParent, stats, skip = null) {
  const olds = Array.from(oldParent.childNodes).filter(node => !(skip && skip(node)));
  const nexts = Array.from(newParent.childNodes);
  const count = Math.max(olds.length, nexts.length);
  let anchor = null; // 上一个已就位的节点
  for (let i = 0; i < count; i++) {
    const old = olds[i], next = nexts[i];
    if (!next) { old.remove(); stats.removed++; continue; }
    let placed;
    if (!old) {
      if (anchor && anchor.parentNode === oldParent) anchor.after(next);
      else oldParent.insertBefore(next, firstNonSkipped(oldParent, skip));
      stats.added++;
      placed = next;
    } else placed = morphNode(old, next, stats, skip);
    anchor = placed;
  }
}

function firstNonSkipped(parent, skip) {
  for (const node of Array.from(parent.childNodes)) if (!(skip && skip(node))) return node;
  return null;
}

// 卡片根元素：只改变了的属性。原来先删光再加回，class 一删一加就重算整张卡的样式（实测长卡 46 ms）。
// keep：根上由渲染器自己维护、新卡里没有的属性（会话、重画次数、渲染方式），不删。
function syncRootAttributes(existing, newCard, keep) {
  const names = new Set(keep);
  for (const attribute of Array.from(newCard.attributes || [])) {
    names.add(attribute.name);
    if (existing.getAttribute(attribute.name) !== attribute.value) existing.setAttribute(attribute.name, attribute.value);
  }
  for (const attribute of Array.from(existing.attributes || [])) if (!names.has(attribute.name)) existing.removeAttribute(attribute.name);
}

function morphCardChildren(existing, newCard, skip) {
  const stats = { kept: 0, patched: 0, text: 0, replaced: 0, added: 0, removed: 0 };
  morphChildren(existing, newCard, stats, skip);
  return stats;
}

module.exports = { morphCardChildren, morphNode, syncAttributes, syncRootAttributes };
