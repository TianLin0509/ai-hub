'use strict';

// Only renderer-owned keyed nodes are reused. Their handlers use stable IDs;
// the sidebar's delegated navigation continues reading current session data.
function syncAttributes(target, source) {
  for (const attr of [...target.attributes]) {
    if (!source.hasAttribute(attr.name)) target.removeAttribute(attr.name);
  }
  for (const attr of [...source.attributes]) {
    if (target.getAttribute(attr.name) !== attr.value) target.setAttribute(attr.name, attr.value);
  }
}
// 占位（data-sidebar-render-same）只在按 key 找得到旧行时才能原样保留；其余情况换成渲染端给的兜底副本。
function fallbackOf(placeholder) {
  return typeof placeholder._sidebarFallback === 'function' ? placeholder._sidebarFallback() : placeholder;
}
function resolvePlaceholders(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  for (const el of [...root.querySelectorAll('[data-sidebar-render-same="true"]')]) {
    const copy = fallbackOf(el);
    if (copy !== el) el.replaceWith(copy);
  }
}
function reconcileSidebarDom(parent, fresh) {
  if (!parent.children || !parent.insertBefore) {
    resolvePlaceholders(fresh);
    parent.replaceChildren(fresh);
    return;
  }
  const previous = new Map([...parent.children]
    .filter(n => n.dataset.sidebarRenderKey)
    .map(n => [n.dataset.sidebarRenderKey, n]));
  const keep = new Set();
  let cursor = parent.firstElementChild;
  for (const next of [...fresh.children]) {
    const old = previous.get(next.dataset.sidebarRenderKey);
    let node = next;
    // 行级增量（2026-12-03）：渲染端判定这一行输入没变，给的是占位——界面上那一行原样保留，不比属性、不比内容；
    // 本层找不到旧行（换了父节点）时按渲染端给的兜底复制一份。
    if (next.dataset.sidebarRenderSame === 'true') {
      const fresh = typeof next._sidebarExpectClass !== 'string' || (old && old.className === next._sidebarExpectClass);
      node = old && fresh ? old : fallbackOf(next); // 旧行被别处直接改过样式（如点选时的 selected）：换成兜底副本
    } else if (old && old.tagName === next.tagName) {
      node = old;
      syncAttributes(old, next);
      // 别的模块挂进来的节点（如前台下方的概览条占位）：只同步属性，不动里面的内容。
      if (next.dataset.sidebarRenderForeign === 'true') { /* keep foreign content */ }
      else if (next.dataset.sidebarRenderTree === 'true') reconcileSidebarDom(old, next);
      else { resolvePlaceholders(next); if (old.innerHTML !== next.innerHTML) old.innerHTML = next.innerHTML; }
    } else resolvePlaceholders(next); // 整块新插进界面的分组：里面的占位换成实际的行

    keep.add(node);
    if (node !== cursor) parent.insertBefore(node, cursor);
    cursor = node.nextElementSibling;
  }
  for (const node of [...parent.childNodes]) {
    if (!keep.has(node)) node.remove();
  }
}
module.exports = { reconcileSidebarDom };
