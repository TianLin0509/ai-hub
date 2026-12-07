'use strict';

// Async, document-scoped dialogs. Never replace window.confirm with a Promise:
// each destructive caller explicitly awaits its decision before doing work.
const documents = new WeakMap();
const GLYPHS = {
  info: 'M12 8h.01M12 11v6M22 12A10 10 0 1 1 2 12a10 10 0 0 1 20 0',
  lock: 'M5 10h14v11H5ZM8 10V6a4 4 0 0 1 8 0v4',
  warning: 'm12 3 10 18H2ZM12 9v5m0 3h.01',
};
function noticeContent(message, options = {}) {
  const raw = message instanceof Error ? message.message : message && typeof message === 'object'
    ? (() => { try { return JSON.stringify(message, null, 2); } catch { return String(message); } })() : String(message ?? '');
  const occupied = /active writer|原 Hub 仍持有|已有.*写入权/i.test(raw);
  const human = require('../core/human-readable').humanError(message instanceof Error || typeof message !== 'object' || message === null ? raw : message);
  return {
    title: options.title || (occupied ? '这个会话正在另一窗口中使用' : /失败|错误|无法|Error/i.test(raw) ? '操作未完成' : '请留意这条提示'),
    body: occupied ? '请先在原 Hub 窗口结束该会话，再回来恢复。当前窗口没有启动第二个任务。' : human.text,
    detail: occupied ? raw : [options.detail, human.detail].filter(Boolean).join('\n\n'),
    icon: occupied ? 'lock' : options.danger ? 'warning' : 'info',
  };
}
function requestDialog(message, options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  if (!doc?.body) {
    console.error('[ui-feedback] dialog unavailable:', message);
    return Promise.resolve(false); // A confirmation must fail closed.
  }
  let state = documents.get(doc);
  if (!state) { state = { queue: [], active: null }; documents.set(doc, state); }
  const key = JSON.stringify([String(message), options.title, options.confirm, options.danger]);
  // Repeated error events must not bury the user under identical alerts.
  if (!options.confirm) {
    const existing = [state.active, ...state.queue].find(item => item?.key === key);
    if (existing) return existing.promise;
  }
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  state.queue.push({ key, message, options, resolve, promise, trigger: doc.activeElement });
  if (!state.active) presentNext(doc, state);
  return promise;
}
function presentNext(doc, state) {
  const item = state.queue.shift();
  if (!item) return;
  state.active = item;
  const { options } = item;
  const content = noticeContent(item.message, options);
  const make = (tag, cls, text) => {
    const el = doc.createElement(tag); if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const dialog = make('dialog', 'hub-dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'hub-dialog-title');
  dialog.setAttribute('aria-describedby', 'hub-dialog-body');
  const glyph = make('div', 'hub-dialog-icon');
  glyph.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${GLYPHS[content.icon]}"/></svg>`;
  const title = make('h2', '', content.title); title.id = 'hub-dialog-title';
  const body = make('p', 'hub-dialog-body', content.body); body.id = 'hub-dialog-body';
  dialog.append(glyph, title, body);
  if (content.detail) {
    const details = make('details', 'hub-dialog-details');
    details.append(make('summary', '', '查看技术详情'), make('pre', '', content.detail));
    dialog.append(details);
  }
  const footer = make('footer', 'hub-dialog-actions');
  let settled = false;
  const finish = accepted => {
    if (settled) return;
    settled = true;
    if (dialog.open) dialog.close();
    dialog.remove();
    if (item.trigger?.isConnected) item.trigger.focus({ preventScroll: true });
    state.active = null;
    item.resolve(accepted);
    presentNext(doc, state);
  };
  if (options.confirm) {
    const cancel = make('button', 'hub-button', options.cancelLabel || '取消');
    cancel.type = 'button'; cancel.autofocus = true;
    cancel.addEventListener('click', () => finish(false)); footer.append(cancel);
  }
  const accept = make('button', 'hub-button hub-button-primary' + (options.danger ? ' hub-button-danger' : ''), options.acceptLabel || (options.confirm ? '确认继续' : '知道了'));
  accept.type = 'button'; accept.autofocus = !options.confirm;
  accept.addEventListener('click', () => finish(true)); footer.append(accept); dialog.append(footer);
  dialog.addEventListener('cancel', event => { event.preventDefault(); finish(false); });
  dialog.addEventListener('close', () => finish(false));
  doc.body.appendChild(dialog);
  try { dialog.showModal(); }
  catch (error) {
    console.error('[ui-feedback] could not present dialog:', error);
    finish(false);
  }
}
// （有 ×、不抢焦点、不遮罩，12 秒自动消失；options.sticky 时常驻到手动关）。二选一、危险操作确认仍用 confirmHubAction。
function showHubAlert(message, options = {}) {
  try {
    const key = 'hub-alert:' + JSON.stringify([String(message), options.title || '']);
    showHubErrorNotice(message, { ...options, key, level: options.danger ? 'error' : (options.level || 'info'), timeoutMs: options.sticky ? 0 : (options.timeoutMs ?? 12000) });
  } catch (error) { console.error('[ui-feedback] notice unavailable:', message, error); }
  return Promise.resolve(true);
}
function confirmHubAction(message, options) { return requestDialog(message, { ...options, confirm: true }); }

// 不遮罩、不 focus()、不 inert，始终有 ×；同 key 去重；默认 12 秒自动消失（timeoutMs:0 常驻）。
// dismissKey 给了就多一个「不再提示」，持久记在 localStorage。
const NOTICE_MUTE_PREFIX = 'hub-notice-muted:';
function noticeMuted(dismissKey, storage) {
  if (!dismissKey) return false;
  try { return (storage || globalThis.localStorage)?.getItem(NOTICE_MUTE_PREFIX + dismissKey) === '1'; } catch { return false; }
}
function muteNotice(dismissKey, storage) {
  try { (storage || globalThis.localStorage)?.setItem(NOTICE_MUTE_PREFIX + dismissKey, '1'); } catch {}
}
function showHubNotice(options = {}) {
  const opts = typeof options === 'string' ? { text: options } : options;
  const doc = opts.document || (typeof document !== 'undefined' ? document : null);
  if (!doc?.body) { console.warn('[ui-feedback] notice unavailable:', opts.title || '', opts.text || ''); return null; }
  if (noticeMuted(opts.dismissKey, opts.storage)) return null;
  const key = opts.key ? String(opts.key) : '';
  const existing = doc.getElementById('hub-notice-stack');
  if (key && existing) {
    const old = [...existing.children].find(el => el.dataset && el.dataset.noticeKey === key);
    if (old && old._hubNoticeClose) old._hubNoticeClose(true);
  }
  // 去重可能刚把空栈移走，这里再取一次。
  let stack = doc.getElementById('hub-notice-stack');
  if (!stack) {
    stack = doc.createElement('div'); stack.id = 'hub-notice-stack'; stack.className = 'hub-notice-stack';
    stack.setAttribute('aria-live', 'polite');
    doc.body.appendChild(stack);
  }
  const make = (tag, cls, text) => {
    const el = doc.createElement(tag); if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  const card = make('section', 'hub-notice' + (opts.level ? ' hub-notice-' + opts.level : ''));
  card.setAttribute('role', opts.level === 'error' ? 'alert' : 'status');
  if (key) card.dataset.noticeKey = key;
  let timer = null, closed = false;
  const close = (replaced) => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    card.remove();
    if (!stack.children.length) stack.remove();
    if (!replaced && typeof opts.onClose === 'function') { try { opts.onClose(); } catch {} }
  };
  card._hubNoticeClose = close;
  // ESC 只在焦点落在卡片里时关闭：不全局拦 Esc（终端里 Esc 是中断 CLI 的键）。
  card.addEventListener('keydown', event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
  const x = make('button', 'hub-notice-close', '×');
  x.type = 'button'; x.title = '关闭'; x.setAttribute('aria-label', '关闭提示');
  x.addEventListener('click', () => close());
  card.append(x);
  if (opts.title) card.append(make('strong', 'hub-notice-title', opts.title));
  if (opts.text) card.append(make('p', 'hub-notice-text', String(opts.text)));
  if (opts.detail) {
    const details = make('details', 'hub-notice-details');
    details.append(make('summary', '', '查看技术详情'), make('pre', '', String(opts.detail)));
    card.append(details);
  }
  const actions = Array.isArray(opts.actions) ? opts.actions.filter(a => a && a.label) : [];
  if (actions.length || opts.dismissKey) {
    const row = make('div', 'hub-notice-actions');
    for (const action of actions) {
      const btn = make('button', 'hub-button' + (action.primary ? ' hub-button-primary' : ''), action.label);
      btn.type = 'button';
      if (action.disabled) btn.disabled = true;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { if (typeof action.onClick === 'function') await action.onClick(); }
        catch (error) { console.error('[ui-feedback] notice action failed:', error); }
        if (action.keepOpen) btn.disabled = false; else close();
      });
      row.append(btn);
    }
    if (opts.dismissKey) {
      const mute = make('button', 'hub-button hub-button-quiet', opts.dismissLabel || '不再提示');
      mute.type = 'button';
      mute.addEventListener('click', () => { muteNotice(opts.dismissKey, opts.storage); close(); });
      row.append(mute);
    }
    card.append(row);
  }
  stack.appendChild(card);
  const timeoutMs = opts.timeoutMs == null ? 12000 : Number(opts.timeoutMs);
  if (timeoutMs > 0) {
    timer = setTimeout(() => close(), timeoutMs);
    // 鼠标停在卡片上时不让它跑掉。
    card.addEventListener('mouseenter', () => { if (timer) { clearTimeout(timer); timer = null; } });
    card.addEventListener('mouseleave', () => { if (!timer && !closed) timer = setTimeout(() => close(), Math.min(timeoutMs, 4000)); });
  }
  return { element: card, close: () => close() };
}
// 报错改走角落卡片：沿用 noticeContent 的人话正文与技术详情。
function showHubErrorNotice(message, options = {}) {
  const content = noticeContent(message, options);
  return showHubNotice({ ...options, title: options.title || content.title, text: content.body, detail: content.detail, level: options.level || 'error' });
}
module.exports = { showHubAlert, confirmHubAction, noticeContent, showHubNotice, showHubErrorNotice, noticeMuted, muteNotice };
