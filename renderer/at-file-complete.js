'use strict';
// 输入框「@ 引用文件」补全（2026-12-02）：光标前是「@词」时，列出会话目录里匹配的文件 / 目录，
// 上下键选、回车或 Tab 填入「@相对路径 」，Esc 关。样式沿用斜杠补全弹框。
// 前台会话的「@ 点名直连」名单开着、而且查询不像路径（不含 / \ .）时让给它：像路径出文件，像会话名出会话。
const { atTokenBeforeCaret, looksLikePath, referenceText } = require('../core/at-file-index');

function textBeforeCaret(inputBox, doc) {
  const sel = doc.getSelection?.();
  if (!sel || !sel.rangeCount || !inputBox.contains(sel.anchorNode)) return null;
  const range = doc.createRange();
  range.selectNodeContents(inputBox);
  range.setEnd(sel.anchorNode, sel.anchorOffset);
  return range.toString();
}

function closedQuotedTail(query, restLine, knownItems = []) {
  if (restLine.startsWith('"')) return '"';
  const m = /^([^"\r\n]+)"(?=$|[\s,.;:!?，。；：！？)\]}>])/.exec(restLine);
  if (!m) return null;
  const tail = m[1];
  if (/\s$/.test(tail)) return null;
  const full = String(query || '') + tail;
  if (knownItems.some(f => f === full || f === full + '/')) return m[0];
  if (/(?:^\s|\s\S+\s+)(?:\d+-)?\d+\/\d+$/.test(tail)) return null;
  const segs = full.split('/');
  const lastSeg = segs[segs.length - 1] || '';
  if (/\s\S*[^\x00-\x7f](?!19\d{2}$|20\d{2}$)\d+(?:\.\d+)?$/.test(lastSeg)) return null;
  if (/\s(?!19\d{2}$|20\d{2}$)\d+(?:\.\d+)?$/.test(lastSeg)) return null;
  if (!/\.[A-Za-z0-9]{1,12}$/.test(lastSeg) && (lastSeg.match(/\s+/g) || []).length >= 3) return null;
  return m[0];
}

function createAtFileComplete({ doc = document, inputBox, host, sessionId, enabled = () => true, invoke, readText, writeText, onInserted }) {
  const panel = doc.createElement('div');
  panel.className = 'slash-complete at-file-complete';
  panel.hidden = true;
  panel.setAttribute('role', 'listbox');
  panel.setAttribute('aria-label', '引用文件');
  host.appendChild(panel);
  let items = [], index = 0, token = null, seq = 0, timer = null, dismissedFor = null;
  const close = () => { panel.hidden = true; items = []; token = null; };
  // 光标处当前的 @ 词；和弹框打开时的不一样，说明用户又打了字或挪了光标。
  const currentQuery = () => atTokenBeforeCaret(textBeforeCaret(inputBox, doc) ?? readText())?.query;
  function render() {
    panel.textContent = '';
    items.forEach((p, i) => {
      const row = doc.createElement('div');
      row.className = 'slash-complete-item' + (i === index ? ' active' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(i === index));
      row.dataset.path = p;
      const name = doc.createElement('b'); name.textContent = '@' + (p.replace(/\/$/, '').split('/').pop() + (p.endsWith('/') ? '/' : ''));
      const desc = doc.createElement('span'); desc.textContent = p;
      const where = doc.createElement('i'); where.textContent = p.endsWith('/') ? '目录' : '文件';
      row.append(name, desc, where);
      row.addEventListener('mousedown', event => {
        event.preventDefault();
        if (currentQuery() !== token?.query) { refresh(); return; }
        index = i;
        pick();
      });
      panel.appendChild(row);
    });
    panel.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
    const rect = inputBox.getBoundingClientRect();
    const view = doc.defaultView;
    panel.style.left = Math.max(8, rect.left) + 'px';
    panel.style.width = Math.max(320, Math.min(rect.width, 720)) + 'px';
    panel.style.bottom = Math.max(8, view.innerHeight - rect.top + 6) + 'px';
  }
  // 直接在光标所在的文字节点里把「@词」换成引用：前面有粘贴块、换行都不影响位置，
  // 光标停在插入内容后面，也进撤销栈。光标不在单个文字节点里时返回 false 走兜底。
  function replaceAtCaret(insert) {
    const sel = doc.getSelection?.();
    const node = sel && sel.rangeCount ? sel.anchorNode : null;
    if (!node || node.nodeType !== 3 || !inputBox.contains(node)) return false;
    const content = node.textContent || '', caret = sel.anchorOffset;
    const word = token.rawPrefix || ((token.quoted ? '@"' : '@') + token.query);
    if (!content.slice(0, caret).endsWith(word)) return false;
    const restLine = content.slice(caret).split(/\r?\n/)[0];
    const tailWord = token.quoted && !token.closedBeforeCaret
      ? (closedQuotedTail(token.query, restLine, items) ?? /^[^\s"\r\n]*/.exec(restLine)[0])
      : /^\S*/.exec(restLine)[0];
    // 后面紧跟一个空格而插入内容自带空格时，把它一并换掉：不出双空格，光标落在空格后面接着打字
    const eatSpace = insert.endsWith(' ') && content.charAt(caret + tailWord.length) === ' ' ? 1 : 0;
    const range = doc.createRange();
    range.setStart(node, caret - word.length);
    range.setEnd(node, caret + tailWord.length + eatSpace);
    sel.removeAllRanges();
    sel.addRange(range);
    const ok = doc.execCommand?.('insertText', false, insert) === true;
    // 带空格目录 @"my docs/" 闭合插入后把光标退进右引号内侧（@"my docs/|"），紧接着打字不产生悬空单引号
    if (ok && insert.endsWith('/"') && sel.anchorNode?.nodeType === 3 && sel.anchorOffset >= 1) {
      const inner = doc.createRange();
      inner.setStart(sel.anchorNode, sel.anchorOffset - 1);
      inner.setEnd(sel.anchorNode, sel.anchorOffset - 1);
      sel.removeAllRanges();
      sel.addRange(inner);
    }
    return ok;
  }
  function pick() {
    const p = items[index];
    if (!p || !token) return;
    const insert = referenceText(p);
    if (!replaceAtCaret(insert)) {
      // 兜底：按纯文本整段重写，只认光标在末尾的 @ 词（光标落到末尾）。
      const text = readText();
      const hit = atTokenBeforeCaret(text);
      if (!hit) return close();
      writeText(text.slice(0, hit.start) + insert);
    }
    onInserted?.();
    close();
    inputBox.focus();
  }
  function refresh() {
    if (!enabled()) return close();
    const before = textBeforeCaret(inputBox, doc) ?? readText();
    const hit = atTokenBeforeCaret(before);
    if (!hit || dismissedFor === before) return close();
    // 前台会话：点名直连名单开着且查询不像路径，让给会话名单
    if (host.querySelector('.front-direct-menu') && !looksLikePath(hit.query)) return close();
    const my = ++seq;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      let result;
      try { result = await invoke('session:list-files', { sessionId, query: hit.query }); } catch { result = null; }
      if (my !== seq || currentQuery() !== hit.query) return;
      if (doc.activeElement && doc.activeElement !== inputBox && !inputBox.contains?.(doc.activeElement)) return close();
      items = result?.files || [];
      if (!items.length) return close();
      token = {
        query: hit.query,
        quoted: !!hit.quoted,
        ...(hit.closedBeforeCaret ? { closedBeforeCaret: true } : {}),
        ...(hit.rawPrefix ? { rawPrefix: hit.rawPrefix } : {}),
      };
      index = Math.min(index, items.length - 1);
      panel.hidden = false;
      render();
    }, 120);
  }
  inputBox.addEventListener('input', () => { dismissedFor = null; index = 0; refresh(); });
  inputBox.addEventListener('blur', () => setTimeout(close, 150));
  // 方向键、Home/End 或鼠标挪了光标：按新位置重算（离开 @ 词就关）。
  inputBox.addEventListener('keyup', event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) refresh(); });
  inputBox.addEventListener('mouseup', () => { if (!panel.hidden) refresh(); });
  inputBox.addEventListener('keydown', event => {
    if (panel.hidden || !items.length || event.isComposing) return;
    const stop = () => { event.preventDefault(); event.stopImmediatePropagation(); };
    if (event.key === 'ArrowDown') { stop(); index = (index + 1) % items.length; render(); }
    else if (event.key === 'ArrowUp') { stop(); index = (index - 1 + items.length) % items.length; render(); }
    else if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      stop();
      // 列表还是旧词的结果（刚打完字、新结果没回来）：先刷新，不拿旧结果去替换
      if (currentQuery() !== token?.query) refresh(); else pick();
    }
    else if (event.key === 'Escape') { stop(); ++seq; clearTimeout(timer); dismissedFor = textBeforeCaret(inputBox, doc) ?? readText(); close(); }
  }, true);
  return { element: panel, refresh, close, isOpen: () => !panel.hidden };
}

module.exports = { createAtFileComplete, textBeforeCaret };
