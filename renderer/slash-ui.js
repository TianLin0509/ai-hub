'use strict';
// 斜杠命令的界面部分（W-A）：输入「/」弹补全、权限档选择框、自动打开真实终端并代为输入。
// 分流规则在 core/slash-command-route.js；这里只管显示和交互。

// ── 补全弹框 ──
// getList() → [{ name, desc, where }]；onPick(name) 在选中后调用（默认把输入框换成「/name 」）。
function createSlashComplete({ doc = document, inputBox, host, getList, readText, writeText }) {
  const panel = doc.createElement('div');
  panel.className = 'slash-complete';
  panel.hidden = true;
  panel.setAttribute('role', 'listbox');
  panel.setAttribute('aria-label', '斜杠命令');
  host.appendChild(panel);
  let items = [], index = 0, dismissedFor = null;
  const WHERE = { hub: '卡片', engine: '卡片', terminal: '终端', blocked: '不执行' };
  function render() {
    panel.textContent = '';
    items.forEach((item, i) => {
      const row = doc.createElement('div');
      row.className = 'slash-complete-item' + (i === index ? ' active' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === index));
      row.dataset.name = item.name;
      const name = doc.createElement('b'); name.textContent = '/' + item.name;
      const desc = doc.createElement('span'); desc.textContent = item.desc || '';
      const where = doc.createElement('i'); where.textContent = WHERE[item.where] || ''; where.className = 'slash-where-' + item.where;
      row.append(name, desc, where);
      row.addEventListener('mousedown', event => { event.preventDefault(); index = i; pick(); });
      panel.appendChild(row);
    });
    panel.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
  }
  function close() { panel.hidden = true; items = []; }
  function refresh() {
    const text = readText();
    const match = /^\/([^\s/]*)$/.exec(text);
    if (!match || text.includes('\n') || dismissedFor === text) { close(); return; }
    const prefix = match[1].toLowerCase();
    const all = getList() || [];
    const starts = all.filter(item => item.name.startsWith(prefix));
    const contains = prefix ? all.filter(item => !item.name.startsWith(prefix) && (item.name.includes(prefix) || item.desc.includes(prefix))) : [];
    items = [...starts, ...contains].slice(0, 60);
    if (!items.length) { close(); return; }
    index = Math.min(index, items.length - 1);
    if (index < 0) index = 0;
    panel.hidden = false;
    render();
    // 贴在输入框正上方（fixed 定位，不受输入区布局影响）
    const rect = inputBox.getBoundingClientRect();
    const view = doc.defaultView;
    panel.style.left = Math.max(8, rect.left) + 'px';
    panel.style.width = Math.max(320, Math.min(rect.width, 720)) + 'px';
    panel.style.bottom = Math.max(8, view.innerHeight - rect.top + 6) + 'px';
  }
  function pick() {
    const item = items[index];
    if (!item) return;
    writeText('/' + item.name + ' ');
    close();
    inputBox.focus();
  }
  inputBox.addEventListener('input', () => { dismissedFor = null; index = 0; refresh(); });
  inputBox.addEventListener('blur', () => setTimeout(close, 120));
  // 捕获阶段先拿到按键：弹框开着时上下键选、回车 / Tab 选中、Esc 关，不让输入框把回车当发送。
  inputBox.addEventListener('keydown', event => {
    if (panel.hidden || !items.length) return;
    const stop = () => { event.preventDefault(); event.stopImmediatePropagation(); };
    if (event.key === 'ArrowDown') { stop(); index = (index + 1) % items.length; render(); }
    else if (event.key === 'ArrowUp') { stop(); index = (index - 1 + items.length) % items.length; render(); }
    else if ((event.key === 'Enter' && !event.shiftKey && !event.isComposing) || event.key === 'Tab') {
      // 已经打全了（和选中项同名）就不拦回车，直接发送
      if (event.key === 'Enter' && readText().trim().slice(1).toLowerCase() === items[index]?.name) { close(); return; }
      stop(); pick();
    } else if (event.key === 'Escape') { stop(); dismissedFor = readText(); close(); }
  }, true);
  return { element: panel, refresh, close, isOpen: () => !panel.hidden };
}

// ── 选择框（权限档等）：沿用模型选择框的样式 ──
let closeActiveChoiceMenu = null;
function showChoiceMenu({ doc = document, anchor, title, options, current, onPick }) {
  if (closeActiveChoiceMenu) closeActiveChoiceMenu();
  const prevFocus = doc.activeElement;
  doc.querySelectorAll('.slash-choice-menu').forEach(menu => menu.remove());
  const menu = doc.createElement('div');
  menu.className = 'model-picker-menu slash-choice-menu';
  menu.setAttribute('role', 'menu');
  if (title) { const head = doc.createElement('div'); head.className = 'model-picker-note'; head.textContent = title; menu.appendChild(head); }
  for (const option of options) {
    const item = doc.createElement('button');
    item.type = 'button';
    item.className = 'model-picker-item' + (option.value === current ? ' active' : '');
    item.setAttribute('role', 'menuitem');
    item.dataset.value = option.value;
    item.textContent = option.label + (option.value === current ? '  ✓' : '');
    if (option.desc) item.title = option.desc;
    item.addEventListener('click', event => { event.stopPropagation(); close(); onPick(option.value); });
    menu.appendChild(item);
  }
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    menu.remove();
    doc.removeEventListener('mousedown', onOutside, true);
    doc.removeEventListener('keydown', onKey, true);
    if (closeActiveChoiceMenu === close) closeActiveChoiceMenu = null;
    if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') {
      prevFocus.focus({ preventScroll: true });
    }
  }
  function onOutside(event) { if (!menu.contains(event.target)) close(); }
  function onKey(event) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const items = [...menu.querySelectorAll('.model-picker-item')];
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation();
      const cur = items.indexOf(doc.activeElement);
      const next = cur < 0 ? 0 : (cur + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      items[next]?.focus?.();
    }
  }
  doc.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const view = doc.defaultView;
  const height = menu.getBoundingClientRect().height;
  menu.style.position = 'fixed';
  menu.style.left = Math.max(8, Math.min(rect.left, view.innerWidth - menu.getBoundingClientRect().width - 8)) + 'px';
  menu.style.top = Math.max(8, rect.top - height - 6) + 'px';
  menu.querySelector('.model-picker-item.active, .model-picker-item')?.focus?.();
  setTimeout(() => { if (closed) return; doc.addEventListener('mousedown', onOutside, true); }, 0);
  doc.addEventListener('keydown', onKey, true);
  closeActiveChoiceMenu = close;
  return menu;
}

const PERMISSION_OPTIONS = [
  { value: 'default', label: '默认 · 改文件和跑命令前先问你' },
  { value: 'acceptEdits', label: '自动接受修改 · 只有命令要问' },
  { value: 'plan', label: '计划 · 只讨论不改文件' },
  { value: 'auto', label: '自动 · Claude 自己判断风险' },
  { value: 'bypassPermissions', label: '全部放行 · 不再询问' },
];

// ── 自动打开真实终端并代为输入（c 类命令） ──
// 优先用 W-B 的 openTerminalAndType；还没合入时退回：只打开真实终端（已在终端就直接显示），请用户自己输入。
// TODO(W-B)：openTerminalAndType 合入后去掉下面的退回实现。
// W-B（m24）约定：window.openTerminalAndType(sessionId, text, {show}) 由 W-B 负责终端就绪后提交（含回车，走 pty-prompt-submit 闭环），
// 回合进行中自动等本轮结束；终端就绪且已提交后 resolve {ok, typed, error?, sendStatus…}。/login 这类交互命令拿不到语义确认，
// sendStatus 可能是 stuck/unconfirmed，按「已输入、等用户在终端里操作」处理，不重发。
async function openTerminalAndType({ ipcRenderer, sessionId, text, takeover, showTerminal = null, windowFn = null }) {
  if (typeof windowFn === 'function') {
    try { return normalizeTyped(await windowFn(sessionId, text, { show: true })); }
    catch (error) { return { ok: false, error: error.message }; }
  }
  try {
    const direct = await ipcRenderer.invoke('channel:open-terminal-and-type', { sessionId, text });
    if (direct && direct.ok !== undefined) return normalizeTyped(direct);
  } catch (error) {
    if (!/No handler registered/i.test(String(error?.message))) return { ok: false, error: error.message };
  }
  // 依赖说明：自动代输入只走 W-B（m24，分支 feat/wb-terminal-keep-m24）的 openTerminalAndType——它负责终端就绪后按
  // viewOrigin='terminal' 提交。W-B 合入前主进程还不认 viewOrigin，这里代输入可能被交回结构化或进待发箱，所以只打开真实终端、
  // 请用户自己输入（Codex 审查第 5 轮 P1）。
  // 已经在终端里（冷接 pty，或 Codex 热接 pty-attached）：以 channel:get-state 为准，不再发接管（审查第 6 轮 P1-2）
  let state = null;
  try { state = await ipcRenderer.invoke('channel:get-state', { sessionId }); } catch {}
  if (['pty', 'pty-attached'].includes(state?.channel) && state?.phase !== 'handing-off') {
    try { showTerminal?.(sessionId); } catch {}
    return { ok: true, stage: 'opened', deferred: false, already: true };
  }
  const result = await takeover(sessionId, 'pty');
  if (result?.ok === false) return { ok: false, stage: 'not-written', error: result.error || result.reason || '没能打开真实终端' };
  return { ok: true, stage: 'opened', deferred: !!result?.deferred };
}

// 送达结果分三档（Codex 审查 P1）：queued=进了待发箱还没写进终端；pending=写进去了但没拿到终端确认（交互命令常见，不重发）；
// typed=终端已确认收到。明确失败保持失败。
// 送达结果分五档（Codex 审查第 2、3 轮）——只有「明确没写进去」才算失败、才建议手动输入；其余都提醒先看终端，避免重复输入：
//   queued     进了待发箱，还没写进终端（就绪或本轮答完后自动写）
//   typed      终端确认收到
//   filled     已填进终端输入行、还没提交（一次回车都没按）
//   pending    已写进终端、按过回车，但没拿到确认（/login 这类交互命令常见）
//   unknown    不确定有没有写进去（发送过程出错、又没有「明确没写」的标记）
//   not-written 明确没写进去（notSent / rejected / 终端没打开 / 等超时）→ ok:false
// 「明确没写」只认正向证据（审查第 6 轮 P1-3）：notSent / rejected / 终端没打开 / 会话不存在 / W-B 等本轮结束超时（终端没打开，见 handoff-controller openTerminalAndType）。
// CLI 在等确认时退出（cli-exited）不算——退出前正文可能已写进 CLI，按「不确定」提醒先看终端，避免重复执行。
const NOT_WRITTEN_ERRORS = new Set(['open-failed', 'timeout', 'no-session', 'session-not-found']);
function normalizeTyped(result) {
  if (!result) return { ok: false, stage: 'not-written', error: '没有返回结果' };
  if (result.queued || result.sendStatus === 'queued') return { ...result, ok: true, stage: 'queued', pending: false };
  const unconfirmed = ['stuck', 'unconfirmed', 'unknown'].includes(result.sendStatus) || result.unconfirmed;
  if ((result.ok || result.typed) && !unconfirmed) {
    return { ...result, ok: true, stage: 'typed', pending: false };
  }
  const notWritten = result.notSent === true || result.sendStatus === 'rejected' || NOT_WRITTEN_ERRORS.has(result.error) || NOT_WRITTEN_ERRORS.has(result.code);
  if (notWritten && !result.written && !result.typed && !(Number(result.enterAttempts) > 0)) return { ...result, ok: false, stage: 'not-written' };
  const wrote = result.ok || result.written || result.typed || ['stuck', 'unconfirmed'].includes(result.sendStatus) || result.unconfirmed;
  const stage = !wrote ? 'unknown' : Number(result.enterAttempts) === 0 ? 'filled' : 'pending';
  return { ...result, ok: true, stage, pending: true };
}

module.exports = { normalizeTyped, closeChoiceMenu: () => closeActiveChoiceMenu && closeActiveChoiceMenu(), createSlashComplete, showChoiceMenu, PERMISSION_OPTIONS, openTerminalAndType };
