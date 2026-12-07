function createTerminalMinimapFactory(options = {}) {
  const doc = options.document || document;
  const getTerminalCache = typeof options.getTerminalCache === 'function' ? options.getTerminalCache : () => null;
  const ownsTranscript = options.ownsTranscript || (() => false);
  const navigateTranscript = options.navigateTranscript || (() => false);

// 刻度条和它的缓冲扫描是「没有响应」时界面进程栈抽样的第一名。这里只留 ▲▼ 按钮和 Ctrl+↑↓ 要的跳转接口：
// 会话自己管翻页的（卡片视图 / 全屏 Codex，navigateTranscript）照常翻；普通 PTY 终端不再扫描问题位置，按钮置灰。
// 审查后补（2026-12-02）：▲▼ 只挂在终端面板里，卡片视图不走这里；普通终端的 ▲▼ 改为上下翻一页（不扫缓冲），
// Ctrl+↑↓ 仍只给会话自管翻页的（全屏 Codex）用，普通终端交还给 xterm。
function mountMinimap(sessionId, termContainer, terminal) {
  const owns = () => ownsTranscript(sessionId, terminal);
  const navTo = direction => owns() && navigateTranscript(sessionId, terminal, direction);
  const buffer = () => terminal?.buffer?.active;
  const page = delta => { try { terminal.scrollPages(delta); return true; } catch { return false; } };
  return {
    invalidate() {},
    navPrev() { return navTo('up'); },
    navNext() { return navTo('down'); },
    pagePrev() { return owns() ? navTo('up') : page(-1); },
    pageNext() { return owns() ? navTo('down') : page(1); },
    ownsTranscript: owns,
    canNavPrev() { const b = buffer(); return owns() || !!(b && b.viewportY > 0); },
    canNavNext() { const b = buffer(); return owns() || !!(b && b.viewportY < b.baseY); },
    dispose() {},
  };
}

// Floating ▲▼ buttons at the terminal's lower-right edge. Shares lifecycle
// with mountMinimap: created by attachTerminalToPanel after mountMinimap,
// disposed when the terminalCache entry's _minimap is disposed (we attach
// our dispose to the same chain via the returned object).
//
// `sessionId` is reserved for symmetry with mountMinimap and potential future
// use (e.g., per-session button state); not currently used in the body.
function mountPromptNavButtons(sessionId, termContainer, minimap) {
  const wrap = doc.createElement('div');
  wrap.className = 'prompt-nav-buttons';

  const btnUp = doc.createElement('button');
  btnUp.className = 'prompt-nav-btn';
  btnUp.setAttribute('data-dir', 'up');
  btnUp.title = '上翻一页';
  btnUp.textContent = '▲';

  const btnDown = doc.createElement('button');
  btnDown.className = 'prompt-nav-btn';
  btnDown.setAttribute('data-dir', 'down');
  btnDown.title = '下翻一页';
  btnDown.textContent = '▼';

  wrap.appendChild(btnUp);
  wrap.appendChild(btnDown);
  termContainer.appendChild(wrap);

  const latest = doc.createElement('button');
  latest.type = 'button';
  latest.className = 'pty-jump-latest';
  latest.textContent = '↓ 回到最新';
  latest.setAttribute('aria-label', '回到最新输出并继续跟随');
  termContainer.appendChild(latest);
  latest.addEventListener('click', (event) => {
    event.stopPropagation();
    const cached = getTerminalCache(sessionId);
    if (!cached?.terminal) return;
    // The explicit click supersedes delayed events from the previous wheel.
    cached._codexUserScrollIntentUntil = 0;
    cached._codexUserScrollCanAttach = true;
    cached._codexFollowBottom = true;
    if (!navigateTranscript(sessionId, cached.terminal, 'bottom')) {
      cached.terminal.scrollToBottom();
    }
    refreshState();
  });

  function refreshState() {
    btnUp.title = '上翻一页';
    btnDown.title = '下翻一页';
    btnUp.disabled = !minimap.canNavPrev();
    btnDown.disabled = !minimap.canNavNext();
    const buffer = getTerminalCache(sessionId)?.terminal?.buffer?.active;
    // Full-screen Codex owns its history and exposes no xterm scroll offset;
    // keep its escape-to-latest action available even when baseY is zero.
    latest.hidden = !minimap.ownsTranscript?.() && !(buffer && buffer.viewportY < buffer.baseY);
  }

  btnUp.addEventListener('click', (e) => {
    // stopPropagation: prevent termContainer's focus-on-click listener from firing
    e.stopPropagation();
    (minimap.pagePrev || minimap.navPrev)();
    refreshState();
    const c = getTerminalCache(sessionId);
    if (c && c.terminal) c.terminal.focus();
  });
  btnDown.addEventListener('click', (e) => {
    e.stopPropagation();
    (minimap.pageNext || minimap.navNext)();
    refreshState();
    const c = getTerminalCache(sessionId);
    if (c && c.terminal) c.terminal.focus();
  });

  refreshState();
  // 原来靠刻度条每次重绘顺带刷新按钮和「回到最新」；刻度条删了，改成滚动后最多每 200ms 刷新一次（只改几个属性）。
  let refreshTimer = null;
  let scrollSub = null;
  try {
    scrollSub = getTerminalCache(sessionId)?.terminal?.onScroll?.(() => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => { refreshTimer = null; refreshState(); }, 200);
    }) || null;
  } catch {}

  return {
    refreshState,
    dispose() {
      if (refreshTimer) clearTimeout(refreshTimer);
      try { scrollSub?.dispose(); } catch {}
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      latest.remove();
    },
  };
}



  return { mountMinimap, mountPromptNavButtons };
}

module.exports = { createTerminalMinimapFactory };
