'use strict';
// macOS：把界面提示里的 Ctrl 快捷键显示为 ⌘（所有快捷键处理器都同时接受 metaKey），
// 并把 Windows 的「资源管理器」说成「访达」。
// 只改 title / aria-label 属性、<kbd> 和少数固定提示容器，绝不碰会话正文与终端内容。
(() => {
  if (typeof process === 'undefined' || process.platform !== 'darwin') return;
  const HINT_SELECTOR = 'kbd, .launch-center-shortcuts, #preview-quick-open-mode-hint, .shortcut-hint, .sh-title span, .hub-cmdk-item .sub, #file-manager-status, #preview-notice, .ov-send';
  const CONTENT_SELECTOR = '.xterm, .card-body, .mr-ft, .turn-card, .markdown-body, [contenteditable="true"], textarea, input';
  // Ctrl+Shift+F / Ctrl Shift F → ⇧⌘F；Ctrl+Enter → ⌘Enter；Ctrl++ → ⌘+（按 macOS 惯例修饰键在前）。
  // ⌘Tab 是系统切换 App，到不了 Hub；Ctrl+Tab 在 mac 上保持 ⌃Tab（处理器接受 ctrlKey）。
  const toMac = text => text.replace(/\bCtrl(\s*[+ ]\s*Shift)?\s*[+ ]\s*Tab\b/g, (_, shift) => (shift ? '⌃⇧' : '⌃') + 'Tab').replace(/\bCtrl((?:\s*[+ ]\s*(?:Shift|Alt))*)\s*[+ ]\s*/g,
    (_, mods) => mods.replace(/\s*[+ ]\s*Alt/g, '⌥').replace(/\s*[+ ]\s*Shift/g, '⇧') + '⌘')
    // 单独出现的 Alt（例如账号页的 Alt+1）在 Mac 上是 Option，写成 ⌥1 而不是 ⌥+1。
    .replace(/\bAlt\b/g, '⌥').replace(/⌥\s*\+\s*/g, '⌥')
    // 快捷键表把每个键拆成独立 <kbd>，"Ctrl" 可能后面没有 +，也要变成 ⌘。
    .replace(/\bCtrl\b/g, '⌘');
  function fixElement(el) {
    if (!el || el.nodeType !== 1 || (el.closest && el.closest(CONTENT_SELECTOR))) return;
    for (const attr of ['title', 'aria-label']) {
      const value = el.getAttribute(attr);
      if (value && (value.includes('Ctrl') || value.includes('资源管理器'))) el.setAttribute(attr, toMac(value).replace(/资源管理器/g, '访达'));
    }
    if (el.matches && el.matches(HINT_SELECTOR)) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeValue.includes('Ctrl') || node.nodeValue.includes('资源管理器')) {
          node.nodeValue = toMac(node.nodeValue).replace(/资源管理器/g, '访达');
        }
      }
    }
    // 「新建 PowerShell 终端」在 Mac 上就是本机终端，别让用户以为要装 PowerShell。
    if (el.matches && el.matches('[data-kind="powershell"]')) {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.nodeValue.trim() === 'PowerShell') node.nodeValue = node.nodeValue.replace('PowerShell', '终端');
      }
    }
  }
  function fixTree(root) {
    fixElement(root);
    if (root.querySelectorAll) root.querySelectorAll('[title*="Ctrl"], [aria-label*="Ctrl"], [title*="资源管理器"], [aria-label*="资源管理器"], [data-kind="powershell"], ' + HINT_SELECTOR).forEach(fixElement);
  }
  function start() {
    fixTree(document.body);
    new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') fixElement(record.target);
        else if (record.type === 'characterData') fixElement(record.target.parentElement);
        else for (const node of record.addedNodes) {
          if (node.nodeType === 1) fixTree(node);
          else if (node.nodeType === 3) fixElement(node.parentElement);
        }
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'aria-label'] });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();
})();

// macOS 顶栏、窗口标题和新建实例入口使用 package.json 的社区版应用名称。
(() => {
  if (typeof process === 'undefined' || process.platform !== 'darwin') return;
  // 打包时 build 字段会被 electron-builder 删掉。
  const name = require('../package.json').build?.productName || 'AI Hub Community';
  if (!name) return;
  function apply() {
    const identity = document.getElementById('hub-identity');
    const strong = identity && identity.querySelector('strong');
    if (strong) strong.textContent = name;
    if (identity) identity.setAttribute('aria-label', `${name} 运行实例`);
    const button = document.getElementById('btn-new-hub');
    if (button) {
      button.title = `新建 ${name} 实例`;
      button.setAttribute('aria-label', `新建 ${name} 实例`);
      const img = button.querySelector('img');
      if (img) img.alt = name;
    }
    const brand = document.querySelector('.home-welcome-brand');
    if (brand && brand.lastChild && brand.lastChild.nodeType === 3 && /AI Hub/.test(brand.lastChild.nodeValue)) brand.lastChild.nodeValue = ' ' + name;
    document.title = name;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true }); else apply();
})();
