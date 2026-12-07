'use strict';

// 点了交给 onTerminal(to)。老接口 canForcePty / onForcePty（设计修订 6 K6）仍兼容：没给 terminalItems 时用它们。
function createBackstageMenu({ document: doc, isSplit, onSingle, onSplit, onError, canForcePty = () => false, onForcePty = () => {},
  terminalItems = null, onTerminal = null }) {
  const root = doc.getElementById('backstage-control');
  const button = doc.getElementById('btn-backstage');
  const trigger = doc.getElementById('btn-backstage-menu');
  const menu = doc.getElementById('backstage-menu');
  const forceItem = menu.querySelector('[data-backstage-action="force-pty"]');
  const altItem = menu.querySelector('[data-backstage-action="terminal-alt"]');
  const items = [...menu.querySelectorAll('[data-backstage-layout]')];
  let busy = false;
  function currentTerminalItems(visible) {
    if (!visible) return [];
    if (typeof terminalItems === 'function') return terminalItems() || [];
    return canForcePty() ? [{ to: 'force', label: '', desc: '' }] : [];
  }
  function paintItem(node, item) {
    if (!node) return;
    node.hidden = !item;
    if (!item) return;
    node.dataset.to = item.to;
    const strong = node.querySelector?.('strong'), small = node.querySelector?.('small');
    if (item.label && strong && strong.textContent !== item.label) strong.textContent = item.label;
    if (item.desc && small && small.textContent !== item.desc) small.textContent = item.desc;
  }
  function close() { menu.hidden = true; trigger.setAttribute('aria-expanded', 'false'); }
  function sync(visible) {
    root.hidden = !visible;
    const split = isSplit();
    root.dataset.layout = split ? 'split' : 'single';
    if (split) { button.setAttribute('aria-pressed', 'true'); button.title = '收起后台，返回单屏卡片'; }
    items.forEach(item => item.setAttribute('aria-checked', String((item.dataset.backstageLayout === 'split') === split)));
    const terminal = currentTerminalItems(visible);
    paintItem(forceItem, terminal[0] || null);
    paintItem(altItem, terminal[1] || null);
    root.dataset.realTerminal = terminal.length ? '1' : '';
    if (!visible) close();
  }
  // 菜单挂在输入框条的工具行里，工具行横向可滚动（overflow 会裁掉弹出层）：打开时按按钮位置用 fixed 定位，
  // 下半屏向上弹、上半屏向下弹，水平方向不出窗口。
  function place() {
    const win = doc.defaultView;
    if (!win || typeof trigger.getBoundingClientRect !== 'function' || !menu.style) return;
    // 挂到 body 上，不被卡片区的浮动按钮（回到最新等）压住。
    if (doc.body && menu.parentElement !== doc.body) doc.body.append(menu);
    const rect = trigger.getBoundingClientRect();
    const width = menu.offsetWidth || 288;
    const left = Math.max(8, Math.min(rect.right - width, win.innerWidth - width - 8));
    Object.assign(menu.style, { position: 'fixed', left: `${Math.round(left)}px`, right: 'auto' });
    if (rect.top > win.innerHeight / 2) Object.assign(menu.style, { top: 'auto', bottom: `${Math.round(win.innerHeight - rect.top + 6)}px` });
    else Object.assign(menu.style, { bottom: 'auto', top: `${Math.round(rect.bottom + 8)}px` });
  }
  function open(focus = false) {
    sync(!root.hidden); menu.hidden = false; trigger.setAttribute('aria-expanded', 'true'); place();
    if (focus) items.find(item => item.getAttribute('aria-checked') === 'true')?.focus();
  }
  trigger.addEventListener('click', () => { if (menu.hidden) open(); else close(); });
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open(true); }
  });
  menu.addEventListener('keydown', event => {
    const index = items.indexOf(doc.activeElement);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[next].focus();
    }
  });
  for (const item of items) item.addEventListener('click', async () => {
    if (busy) return;
    busy = true; close(); trigger.disabled = true;
    try { await (item.dataset.backstageLayout === 'split' ? onSplit() : onSingle()); }
    catch (error) { onError(error); }
    finally { busy = false; trigger.disabled = false; sync(!root.hidden); trigger.focus(); }
  });
  for (const node of [forceItem, altItem]) node?.addEventListener('click', async () => {
    close();
    try {
      if (typeof onTerminal === 'function' && typeof terminalItems === 'function') await onTerminal(node.dataset.to || 'pty');
      else await onForcePty();
    } catch (error) { onError(error); }
    finally { sync(!root.hidden); }
  });
  // 捕获阶段：菜单挂在输入框条里，输入框条的 stopPropagation 会挡住冒泡，点外部也要能收起。
  doc.addEventListener('click', event => { if ((!root.contains(event.target) && !menu.contains(event.target)) || button.contains(event.target)) close(); }, true);
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); event.stopPropagation(); close(); trigger.focus(); }
    if (event.key === 'Tab') close();
  }, true);
  return { sync };
}
module.exports = { createBackstageMenu };
