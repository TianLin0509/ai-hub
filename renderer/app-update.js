'use strict';
// 一键更新的界面（2026-10-13，公司版）：设置菜单里的「检查更新」、标题栏的新版本提示、更新弹窗。
// 弹窗显示：当前版本 → 新版本、发布说明、包大小与更新方式；下载时显示当前下载源、进度、速度、
// 剩余时间和每个源的结果（成功 / 失败 + 原因）；下载好后「立即重启 / 稍后」。
// 数据与动作都在主进程 main/app-update-controller.js；没有下载源的发行版（主仓库、公开版）什么也不做。
// 2026-11-29（v1.1.2 更新兜底）：弹窗内容移到 app-update-view.js（纯函数、可单测）；下载失败改为「用浏览器下载这个文件」，
// Hub 自动认出 → 校验 → 已就绪，支持拖入 / 选择文件和「退出 Hub 时自动更新」；后台静默检查查到新版本不再弹模态窗。
(() => {
  const distribution = require('../core/distribution');
  if (!distribution.updateConfig) return;
  const { ipcRenderer, shell, webUtils } = require('electron');
  const view = require('./app-update-view');
  const productName = distribution.productName || 'AI Hub';
  let state = null, dialog = null;
  let confirmInfo = null;

  const css = `
  .app-update-dialog { position: fixed; inset: 0; margin: auto; height: fit-content; max-height: calc(100vh - 48px); overflow: hidden; width: min(600px, calc(100vw - 48px)); padding: 0; border: 1px solid var(--border-subtle, #e3e1ea); border-radius: 14px;
    background: var(--surface-raised, #fff); color: var(--fg-default, #1f2330); box-shadow: 0 24px 60px rgba(30, 24, 60, .22); font: inherit; }
  .app-update-dialog::backdrop { background: rgba(24, 20, 40, .38); }
  /* 头和按钮行固定，只有中间内容滚动：「下载更新」等主按钮任何时候都在第一屏（2026-11-29）。 */
  .app-update-dialog[open] { display: flex; flex-direction: column; }
  .app-update-dialog .au-head, .app-update-dialog .au-foot { flex: none; }
  .app-update-dialog .au-body { flex: 1 1 auto; min-height: 0; overflow: auto; }
  .au-head { display: flex; align-items: center; gap: 12px; padding: 18px 20px 12px; }
  .au-head img { width: 34px; height: 34px; border-radius: 8px; }
  .au-title { flex: 1; min-width: 0; }
  .au-title strong { display: block; font-size: 15px; }
  .au-title span { font-size: 12px; color: var(--fg-muted, #6b7080); }
  .au-close { border: 0; background: transparent; color: var(--fg-muted, #6b7080); font-size: 18px; cursor: pointer; padding: 4px 8px; border-radius: 6px; }
  .au-close:hover { background: rgba(0,0,0,.05); }
  .au-body { padding: 0 20px 6px; font-size: 13px; line-height: 1.6; }
  .au-versions { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: 10px; background: var(--surface-sunken, #f6f5fa); margin-bottom: 12px; }
  .au-ver { display: flex; flex-direction: column; }
  .au-ver small { font-size: 11px; color: var(--fg-muted, #6b7080); }
  .au-ver b { font-size: 16px; }
  .au-arrow { color: var(--brand, #8b5cf6); font-size: 18px; }
  .au-plan { margin-left: auto; text-align: right; font-size: 12px; color: var(--fg-muted, #6b7080); }
  .au-plan b { display: block; color: var(--fg-default, #1f2330); font-size: 13px; }
  .au-notes { margin: 0 0 12px; padding-left: 18px; }
  .au-notes li { margin: 2px 0; }
  .au-section { font-size: 12px; font-weight: 600; color: var(--fg-muted, #6b7080); margin: 10px 0 6px; }
  .au-progress { height: 8px; border-radius: 99px; background: var(--surface-sunken, #eeedf4); overflow: hidden; }
  .au-allow { margin: 10px 0 4px; padding: 10px 12px; border-radius: 10px; background: var(--surface-sunken, #f6f5fa); font-size: 12.5px; }
  .au-allow b { display: block; font-size: 13px; margin-bottom: 4px; }
  .au-allow ol { margin: 0 0 6px; padding-left: 18px; }
  .au-allow-url { display: block; padding: 6px 8px; border-radius: 6px; background: var(--surface, #fff); font-family: Consolas, monospace; font-size: 12px; word-break: break-all; user-select: text; }
  .au-allow-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 8px; }
  .au-progress i { display: block; height: 100%; width: 0; background: var(--brand, #8b5cf6); border-radius: 99px; transition: width .2s; }
  .au-progress-meta { display: flex; justify-content: space-between; font-size: 12px; color: var(--fg-muted, #6b7080); margin: 6px 0 10px; }
  .au-sources { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border-subtle, #e3e1ea); border-radius: 10px; }
  .au-sources li { display: flex; gap: 10px; align-items: baseline; padding: 8px 12px; font-size: 12px; }
  .au-sources li + li { border-top: 1px solid var(--border-subtle, #eceaf2); }
  .au-sources .au-src { width: 64px; flex: none; font-weight: 600; }
  .au-sources .au-st { flex: 1; min-width: 0; color: var(--fg-muted, #6b7080); overflow-wrap: anywhere; }
  .au-sources .ok .au-st { color: #2f8a57; }
  .au-sources .failed .au-st { color: #b4472f; }
  .au-sources .downloading .au-st { color: var(--brand, #8b5cf6); }
  .au-msg { padding: 10px 12px; border-radius: 10px; font-size: 12.5px; margin: 8px 0; }
  .au-msg.ok { background: #ecf7f0; color: #24704a; }
  .au-msg.bad { background: #fbefec; color: #9b3a24; }
  .au-msg.info { background: var(--surface-sunken, #f6f5fa); color: var(--fg-muted, #6b7080); }
  .au-msg.warn { background: #fff6e5; color: #8a5a00; }
  .au-wait-list { margin: 4px 0 8px; padding-left: 18px; font-size: 12px; color: var(--fg-muted, #6b7080); }
  .au-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 20px 18px; }
  .au-btn { padding: 7px 16px; border-radius: 8px; border: 1px solid var(--border-subtle, #dcd9e6); background: var(--surface-raised, #fff); color: inherit; font: inherit; font-size: 13px; cursor: pointer; }
  .au-btn:hover { background: var(--surface-sunken, #f6f5fa); }
  .au-btn.primary { background: var(--brand, #8b5cf6); border-color: var(--brand, #8b5cf6); color: #fff; font-weight: 600; }
  .au-btn.primary:hover { filter: brightness(1.06); }
  .au-btn:disabled { opacity: .5; cursor: default; }
  .au-foot { align-items: center; }
  .au-pages { margin-right: auto; font-size: 12px; color: var(--fg-muted, #6b7080); }
  .au-pages a, .au-fb-tip a { color: var(--brand, #8b5cf6); text-decoration: none; }
  .au-pages a:hover, .au-fb-tip a:hover { text-decoration: underline; }
  .au-pages i, .au-fb-tip i { font-style: normal; margin: 0 6px; color: var(--fg-muted, #9a9aa0); }
  .au-more { color: var(--fg-muted, #6b7080); list-style: none; margin-left: -18px; font-size: 12px; }
  .au-fallback { margin: 8px 0 4px; padding: 12px 14px; border-radius: 10px; border: 1px solid var(--border-subtle, #e3e1ea); }
  .au-fb-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }
  .au-fb-head b { font-size: 13.5px; }
  .au-fb-head span { font-size: 12px; color: var(--fg-muted, #6b7080); }
  .au-fb-file { display: flex; align-items: center; gap: 8px; font-size: 12.5px; padding: 6px 10px; border-radius: 8px; background: var(--surface-sunken, #f6f5fa); margin-bottom: 10px; }
  .au-fb-file > span:first-child { color: var(--fg-muted, #6b7080); }
  .au-fb-file code { font-family: Consolas, monospace; user-select: text; overflow-wrap: anywhere; }
  .au-fb-size { margin-left: auto; color: var(--fg-muted, #6b7080); white-space: nowrap; }
  .au-fb-row { display: flex; gap: 12px; align-items: flex-start; }
  .au-btn.au-big { flex: none; padding: 9px 16px; font-size: 13.5px; }
  .au-fb-tip { font-size: 12px; color: var(--fg-muted, #6b7080); line-height: 1.6; }
  .au-fb-tip b { color: var(--fg-default, #1f2330); font-weight: 600; }
  .au-fb-tip code, .au-msg code { font-family: Consolas, monospace; font-size: 11.5px; background: var(--surface-sunken, #f1f0f6); border-radius: 4px; padding: 0 4px; user-select: text; overflow-wrap: anywhere; }
  .au-drop { margin-top: 10px; padding: 10px 12px; border: 1.5px dashed var(--border-subtle, #d6d3e2); border-radius: 10px; font-size: 12.5px; color: var(--fg-muted, #6b7080); display: flex; align-items: center; gap: 8px; justify-content: center; }
  .au-drop.over { border-color: var(--brand, #8b5cf6); background: rgba(139, 92, 246, .06); color: var(--fg-default, #1f2330); }
  .au-drop .au-btn { padding: 4px 12px; font-size: 12.5px; }
  .au-spin { display: inline-block; width: 10px; height: 10px; margin-right: 7px; border: 1.5px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: au-spin 1s linear infinite; vertical-align: -1px; }
  @keyframes au-spin { to { transform: rotate(360deg); } }
  .au-quit { display: flex; align-items: flex-start; gap: 10px; margin: 8px 0; padding: 10px 12px; border-radius: 10px; background: var(--surface-sunken, #f6f5fa); cursor: pointer; }
  .au-quit.disabled { cursor: default; opacity: .75; }
  .au-quit input { position: absolute; opacity: 0; pointer-events: none; }
  .au-switch { flex: none; position: relative; width: 34px; height: 20px; border-radius: 10px; background: #cfccd9; transition: background .15s; margin-top: 1px; }
  .au-switch:after { content: ''; position: absolute; left: 3px; top: 3px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.2); transition: left .15s; }
  .au-quit input:checked + .au-switch { background: var(--brand, #8b5cf6); }
  .au-quit input:checked + .au-switch:after { left: 17px; }
  .au-quit input:focus-visible + .au-switch { outline: 2px solid var(--brand, #8b5cf6); outline-offset: 2px; }
  .au-quit-text b { display: block; font-size: 13px; }
  .au-quit-text small { font-size: 12px; color: var(--fg-muted, #6b7080); }
  #btn-options.update-has-unread .rail-utility-label { position: relative; }
  #btn-options.update-has-unread .rail-utility-label:after { content: ''; position: absolute; top: -1px; right: -8px; width: 6px; height: 6px; background: #ff755c; border-radius: 50%; }
  #options-check-update.update-has-unread:after { content: ''; display: inline-block; width: 6px; height: 6px; background: #ff755c; border-radius: 50%; margin: 0 0 7px 6px; }
  #options-check-update.update-has-unread { font-weight: 600; }
  .au-toast { position: fixed; right: 20px; top: 56px; z-index: 10050; max-width: 420px; padding: 10px 14px; border-radius: 10px; font-size: 13px;
    background: var(--surface-raised, #fff); border: 1px solid var(--border-subtle, #e3e1ea); box-shadow: 0 10px 30px rgba(30,24,60,.16); }
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const esc = view.esc;

  const hhmm = ms => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
  const waitItems = items => (items && items.length ? `<ul class="au-wait-list">${items.slice(0, 8).map(x => `<li>${x.kind === 'bridge'
    ? `后台问题 ${esc(x.thread || '')}${x.round != null ? ` 第 ${esc(x.round)} 轮` : ''}` : `本机会话${x.title ? '「' + esc(x.title) + '」' : ''}`}</li>`).join('')}${items.length > 8 ? `<li>另有 ${items.length - 8} 个</li>` : ''}</ul>` : '');
  function waitBlock(w) {
    return `<div class="au-msg warn" data-au-wait>${esc(w.text)}。期间新问题先排队，答完立即重启；到点还没答完的先记下、重启后自动接着做。</div>${waitItems(w.items)}`;
  }
  function render() {
    if (!dialog || !state) return;
    const w = state.restartWait;
    if (w || confirmInfo) {
      const c = confirmInfo, versions0 = `<div class="au-versions"><div class="au-ver"><small>当前版本</small><b>v${esc(state.current)}</b></div>`
        + (state.latest ? `<span class="au-arrow">→</span><div class="au-ver"><small>新版本</small><b>v${esc((w && w.target) || state.latest.version)}</b></div>` : '') + '</div>';
      let body0, foot0;
      if (w) {
        body0 = versions0 + waitBlock(w);
        foot0 = `<button class="au-btn" data-au="close">关闭</button>${w.local ? '<button class="au-btn" data-au="wait-cancel">不重启了</button>' : ''}`
          + `<button class="au-btn primary" data-au="apply-now">立即重启${w.count ? `（打断 ${w.count} 个问题）` : ''}</button>`;
      } else {
        body0 = versions0 + `<div class="au-msg warn" data-au-confirm>还有 ${esc(c.text)}在答。现在重启会打断这 ${c.count} 个问题（重启后自动恢复会话接着做）。</div>${waitItems(c.items)}`
          + `<div class="au-msg info">「答完再重启」：最多等 ${c.graceMinutes} 分钟（预计最晚 ${hhmm(c.deadline)}），期间新问题先排队${c.queued ? `（现有 ${c.queued} 个排队的重启后接着发）` : ''}，答完立即重启。</div>`;
        foot0 = `<button class="au-btn" data-au="close">稍后</button><button class="au-btn" data-au="apply-now">立即重启（打断 ${c.count} 个问题）</button>`
          + '<button class="au-btn primary" data-au="apply-wait">答完再重启</button>';
      }
      dialog.innerHTML = `<div class="au-head"><img src="../claude-wx.ico" alt=""><div class="au-title"><strong>软件更新</strong><span>${esc(productName)}${distribution.editionBadge ? ' · ' + esc(distribution.editionBadge) : ''}</span></div>`
        + '<button class="au-close" data-au="close" aria-label="关闭">×</button></div>'
        + `<div class="au-body">${body0}</div><div class="au-foot">${foot0}</div>`;
      return;
    }
    const { body, foot } = view.renderMain(state, { productName });
    dialog.innerHTML = `<div class="au-head"><img src="../claude-wx.ico" alt=""><div class="au-title"><strong>软件更新</strong><span>${esc(productName)}${distribution.editionBadge ? ' · ' + esc(distribution.editionBadge) : ''}</span></div>`
      + '<button class="au-close" data-au="close" aria-label="关闭">×</button></div>'
      + `<div class="au-body">${body}</div><div class="au-foot">${foot}</div>`;
  }

  function openDialog() {
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'app-update-dialog';
      dialog.addEventListener('click', onClick);
      dialog.addEventListener('change', onChange);
      // 拖入下载好的文件：只在「用浏览器下载」那一块出现时接收，交给主进程走同一条校验。
      dialog.addEventListener('dragover', event => {
        const zone = dialog.querySelector('[data-au-drop]');
        if (!zone || !event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return;
        event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; zone.classList.add('over');
      });
      dialog.addEventListener('dragleave', event => { if (!dialog.contains(event.relatedTarget)) dialog.querySelector('[data-au-drop]')?.classList.remove('over'); });
      dialog.addEventListener('drop', onDrop);
      dialog.addEventListener('close', () => { dialog.remove(); dialog = null; });
      document.body.appendChild(dialog);
    }
    render();
    if (!dialog.open) dialog.showModal();
  }

  const filePath = file => { try { return (webUtils && webUtils.getPathForFile && webUtils.getPathForFile(file)) || file.path || ''; } catch { return ''; } };
  async function importFile(promise) {
    const next = await promise;
    if (next && next.phase) update(next);
  }
  async function onDrop(event) {
    const zone = dialog && dialog.querySelector('[data-au-drop]');
    if (!zone) return;
    event.preventDefault(); event.stopPropagation(); zone.classList.remove('over');
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    const p = file ? filePath(file) : '';
    if (!p) return;
    try { await importFile(ipcRenderer.invoke('app-update:import-file', { path: p })); }
    catch (error) { failInline(error); }
  }
  async function onChange(event) {
    const input = event.target.closest('[data-au="apply-on-quit"]');
    if (!input) return;
    try { const next = await ipcRenderer.invoke('app-update:set-apply-on-quit', { on: !!input.checked }); if (next && next.phase) update(next); }
    catch (error) { input.checked = !input.checked; failInline(error); }
  }
  // 新增的入口（浏览器下载、选文件、拖入）出错：不把整个弹窗改成「更新失败」，只在当前位置提示一句。
  function failInline(error) {
    if (!dialog) return;
    const body = dialog.querySelector('.au-body');
    if (!body) return;
    let el = body.querySelector('[data-au-inline-error]');
    if (!el) { el = document.createElement('div'); el.className = 'au-msg bad'; el.dataset.auInlineError = '1'; body.appendChild(el); }
    el.textContent = '没办成：' + view.plainReason(error && error.message, '主进程没有响应，请重开 Hub 后再试');
  }

  async function onClick(event) {
    const target = event.target.closest('[data-au]');
    const action = target?.dataset.au;
    if (!action || action === 'apply-on-quit') return;
    if (target.tagName === 'A') event.preventDefault();
    if (action === 'browser-download' || action === 'pick') {
      try {
        if (action === 'browser-download') {
          if (pendingVersion()) { writeKey(SEEN_KEY, pendingVersion()); renderUnread(); }
          const next = await ipcRenderer.invoke('app-update:browser-download', target.dataset.source ? { sourceId: target.dataset.source } : {});
          if (next && next.phase) update(next);
        } else await importFile(ipcRenderer.invoke('app-update:pick-file'));
      } catch (error) { failInline(error); }
      return;
    }
    if (action === 'page') {
      // 只打开界面上列出的两条线的下载页。
      const url = target.dataset.url || '';
      if (state && view.linePages(state).some(p => p.url === url)) shell.openExternal(url);
      return;
    }
    try {
      if (action === 'close') { confirmInfo = null; dialog?.close(); }
      else if (action === 'retry') { await ipcRenderer.invoke('app-update:check'); }
      else if (action === 'download') {
        // 已经动手更新了，设置上的红点就不用再提醒。
        if (pendingVersion()) { writeKey(SEEN_KEY, pendingVersion()); renderUnread(); }
        await ipcRenderer.invoke('app-update:download');
      }
      else if (action === 'cancel') await ipcRenderer.invoke('app-update:cancel');
      else if (['apply', 'apply-wait', 'apply-now', 'wait-cancel'].includes(action)) {
        const mode = { apply: 'auto', 'apply-wait': 'wait', 'apply-now': 'now', 'wait-cancel': 'cancel' }[action];
        const next = await ipcRenderer.invoke('app-update:apply', { mode });
        confirmInfo = next && next.needsConfirm ? next.confirm : null;
        if (next && next.phase) update(next); else render();
      }
      else if (action === 'manual' && state?.releasePage) shell.openExternal(state.releasePage);
      else if (action === 'allow-open' || action === 'allow-copy') {
        const button = event.target.closest('[data-au]');
        const url = button.dataset.url || '';
        // 只放行界面上列出的被拦截网址，不打开别的。
        if (!view.allowUrls(state || {}).includes(url)) return;
        if (action === 'allow-open') shell.openExternal(url);
        else { require('electron').clipboard.writeText(url); button.textContent = '已复制'; }
      }
    } catch (error) {
      state = { ...state, phase: 'error', error: error.message };
      render();
    }
  }

  // 新版本提醒（2026-10-13 用户）：同一个版本只自动弹一次窗；之后「设置」按钮挂红点（同助理的未读红点），
  // 直到用户从设置菜单点开这个版本的更新为止。两个标记按版本号记在本机，换了新版本重新提醒。
  const PROMPTED_KEY = 'hub:appUpdate:promptedVersion';
  const SEEN_KEY = 'hub:appUpdate:seenVersion';
  const readKey = key => { try { return localStorage.getItem(key) || ''; } catch { return ''; } };
  const writeKey = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  // 下载失败、改用浏览器下载这条线时（fallbackActive）也算「有待装的新版本」：关了弹窗，红点和左上角标签还在，点开能接着做。
  function pendingVersion() {
    return state && state.latest && state.plan && state.plan.kind !== 'none'
      && (['available', 'downloading', 'ready'].includes(state.phase) || view.fallbackActive(state)) ? String(state.latest.version) : '';
  }
  // 只改末位的小更新（latest.notify === false）不主动提醒：弹窗、红点、左上角标签都按「没有新版本」处理，
  // 直到用户自己在设置里点「检查更新」看到它（revealed）。x / y 变了的更新照常提醒（2026-10-24 用户）。
  let revealed = '';
  function noticeVersion() {
    const version = pendingVersion();
    return version && state.latest.notify === false && revealed !== version ? '' : version;
  }
  // 2026-11-29（v1.1.2，修 Bug 2）：后台静默检查查到新版本不再自动弹窗——模态窗会抢走焦点，正在打的字全丢。
  // 只亮设置红点和左上角「有新版本」标签；用户自己点「检查更新」或标签时才打开。
  function maybePromptOnce() {
    const version = noticeVersion();
    if (!version || state.phase !== 'available' || readKey(PROMPTED_KEY) === version) return;
    writeKey(PROMPTED_KEY, version);
    // 用户自己从设置里点开、正看着弹窗时查到的新版本，算已看过，不再挂红点。
    if (dialog) { writeKey(SEEN_KEY, version); renderUnread(); }
  }
  function renderUnread() {
    const version = noticeVersion();
    const unread = !!version && readKey(SEEN_KEY) !== version;
    const button = document.getElementById('btn-options');
    if (button) {
      button.classList.toggle('update-has-unread', unread);
      if (unread) button.title = `选项 · 有新版本 v${version}`;
      else if (button.title.startsWith('选项 · 有新版本')) button.title = '选项';
    }
    const item = document.getElementById('options-check-update');
    if (item) {
      item.textContent = version ? `⬆️ 有新版本 v${version}` : '⬆️ 检查更新';
      item.classList.toggle('update-has-unread', unread);
    }
  }

  // 左上角「内测先锋版」标签（2026-10-14 用户）：查到新版本时换成「有新版本 vX」加绿色呼吸圆点，点它打开更新窗。
  // 下载中 / 已就绪由标题栏的进度小标签提示，标签恢复原样。
  // 队员版、满血版没有版本标签（editionBadge）：查到新版本时在同一位置建一个，只用来提示更新，没新版本时藏起来（2026-11-29 返工 1）。
  function renderBadge() {
    const version = state && (state.phase === 'available' || view.fallbackActive(state)) ? noticeVersion() : '';
    let badge = document.getElementById('hub-edition-badge');
    if (!badge) {
      const strong = document.querySelector('#hub-identity strong');
      if (!version || !strong) return;
      badge = document.createElement('span');
      badge.id = 'hub-edition-badge'; badge.className = 'hub-edition-badge'; badge.dataset.updateOnly = '1';
      strong.after(badge);
    }
    const updateOnly = badge.dataset.updateOnly === '1';
    badge.style.display = updateOnly && !version ? 'none' : '';
    badge.classList.toggle('has-update', !!version);
    badge.textContent = version ? `有新版本 v${version}` : (distribution.editionBadge || (updateOnly ? '' : badge.textContent));
    if (version) { badge.title = '点击查看并更新'; badge.setAttribute('role', 'button'); badge.tabIndex = 0; }
    else { badge.removeAttribute('title'); badge.removeAttribute('role'); badge.removeAttribute('tabindex'); }
    if (!badge.dataset.updateBound) {
      badge.dataset.updateBound = '1';
      const open = () => { if (!badge.classList.contains('has-update')) return; const v = pendingVersion(); if (v) { writeKey(SEEN_KEY, v); renderUnread(); } openDialog(); };
      badge.addEventListener('click', open);
      badge.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } });
    }
  }

  function renderPill() {
    let pill = document.getElementById('hub-update-pill');
    // 「有新版本」改由设置红点和左上角标签提醒；标题栏只在下载中、等浏览器下完、核对中、已就绪时提示进度和重启。
    const wait = state && state.restartWait;
    const text = view.pillText(state);
    const show = wait || text;
    if (!show) { pill?.remove(); return; }
    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button'; pill.id = 'hub-update-pill'; pill.className = 'hub-update-pill';
      pill.addEventListener('click', openDialog);
      const anchor = document.getElementById('hub-version');
      if (anchor) anchor.after(pill); else document.getElementById('hub-identity')?.appendChild(pill);
    }
    pill.textContent = wait ? (wait.count ? `等 ${wait.count} 个${wait.bridgeCount === wait.count ? '问题' : '任务'}答完再重启 · 最晚 ${hhmm(wait.deadline)}` : '马上重启')
      : text;
    pill.title = '点击查看更新';
  }

  function toast(html, ms = 8000) {
    const el = document.createElement('div');
    el.className = 'au-toast'; el.innerHTML = html;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  function addMenuEntry() {
    const menu = document.getElementById('options-menu');
    if (!menu || document.getElementById('options-check-update')) return;
    const item = document.createElement('div');
    item.className = 'options-item'; item.id = 'options-check-update'; item.textContent = '⬆️ 检查更新';
    item.addEventListener('click', () => {
      menu.style.display = 'none';
      const version = pendingVersion();
      if (version) { revealed = version; writeKey(SEEN_KEY, version); writeKey(PROMPTED_KEY, version); renderUnread(); }
      openDialog();
      // 已经查到新版本（或正在下载 / 已就绪）就直接看它；否则现查一次。
      if (!version) void ipcRenderer.invoke('app-update:check');
    });
    menu.appendChild(item);
  }

  const update = next => { state = next; render(); renderPill(); renderBadge(); renderUnread(); maybePromptOnce(); };
  ipcRenderer.on('app-update:state', (_e, next) => update(next));
  let refreshTimer = null;
  const refresh = () => { if (refreshTimer) return; refreshTimer = setTimeout(() => { refreshTimer = null; ipcRenderer.invoke('app-update:get-state').then(next => { if (next) update(next); }).catch(() => {}); }, 1500); };
  ipcRenderer.on('bridge:changed', refresh);
  setInterval(() => { if (state && state.restartWait) refresh(); }, 30000);
  addMenuEntry();
  ipcRenderer.invoke('app-update:get-state').then(initial => {
    update(initial);
    const r = initial && initial.lastResult;
    if (r) {
      void ipcRenderer.invoke('app-update:dismiss-result');
      if (r.ok) toast(`✅ 已更新到 <b>v${esc(r.version)}</b>`);
      else toast(`⚠️ 更新到 v${esc(r.version)} 没有完成${r.rolledBack ? '，已恢复原来的版本' : ''}：${esc(r.reason)}`, 15000);
    }
  }).catch(() => {});
  window.__appUpdate = { open: openDialog, state: () => state };
})();
