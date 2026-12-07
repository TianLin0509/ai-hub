'use strict';

// PTY 跑的 Claude / Codex 在等人操作（工具授权、提问、选项）时，卡片视图里
// 给出一条提示和「到终端处理」按钮。
//
// 第一版刻意不在卡片上直接作答：答案必须由 CLI 自己的界面接收。Hub 往 TUI 里
// 模拟方向键 / 回车去替用户选，就是回到「盲发按键」的老路，选错了还没有回执。
// 提示内容来自 hook（PermissionRequest、AskUserQuestion 的 PreToolUse、
// Notification）或终端画面识别，只是把「卡在哪」告诉用户。
//
// 而是一行细条（外观同 renderer/native-strip.js）：「等你操作」+ 卡在哪的第一句 +「到终端处理」+ ×；
// 内容多于一行时点这一行展开全文。焦点在提示里时 ESC 等同 ×。

const { RUNTIME_WAITING } = require('../core/session-runtime-truth.js');
const { toggleClass } = require('./native-strip');

function createPtyAttentionControls({ onOpenTerminal } = {}) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };
  const element = el('section', 'pty-attention-controls codex-native-controls');
  element.hidden = true;
  element.setAttribute('aria-label', '终端等待操作');
  const row = el('div', 'native-strip is-warn pty-attention-row');
  const tag = el('span', 'native-strip-tag');
  tag.append(el('span', null, '等你操作'));
  const main = el('button', 'native-strip-main pty-attention-collapse');
  main.type = 'button';
  const summary = el('span', 'native-strip-text pty-attention-summary');
  main.append(summary, el('span', 'native-strip-chevron'));
  const actions = el('span', 'native-strip-actions');
  const open = el('button', 'native-strip-btn is-primary pty-attention-open', '到终端处理');
  open.type = 'button';
  open.title = '切到终端视图，在 CLI 原生界面里回答或授权';
  open.addEventListener('click', () => { if (typeof onOpenTerminal === 'function') onOpenTerminal(); });
  const close = el('button', 'native-strip-x pty-attention-close', '×');
  close.type = 'button';
  close.title = '关闭此提示，不会取消终端正在等待的操作';
  close.setAttribute('aria-label', '关闭提示');
  actions.append(open, close);
  const detail = el('div', 'native-strip-full pty-attention-detail');
  const detailText = el('pre');
  detail.append(detailText);
  row.append(tag, main, actions, detail);
  element.append(row);
  let currentKey = null;
  let dismissed = false;
  let expanded = false;
  let expandable = false;
  function paint() {
    const openNow = expandable && expanded;
    detail.hidden = !openNow;
    toggleClass(row, 'is-open', openNow);
    toggleClass(row, 'is-expandable', expandable);
    main.setAttribute('aria-expanded', String(openNow));
    main.title = expandable ? (openNow ? '收起' : '点开看全文') : summary.textContent;
  }
  const dismiss = () => { dismissed = true; element.hidden = true; };
  main.addEventListener('click', () => { if (!expandable) return; expanded = !expanded; paint(); });
  close.addEventListener('click', dismiss);
  element.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault(); event.stopPropagation(); dismiss();
  });

  function update(session, runtime) {
    const waiting = !!session && session.agentRuntime === 'pty' && !session.runtimeBackend
      && runtime && runtime.state === RUNTIME_WAITING;
    if (!waiting) {
      element.hidden = true;
      currentKey = null;
      dismissed = false;
      return;
    }
    const text = String(runtime.detail || '').trim() || '需要授权或回答问题';
    // Repeated status heartbeats must not undo a user's dismissal. A new
    // question/turn, or leaving and re-entering waiting, can notify again.
    const key = JSON.stringify([session.id || session.hubId, runtime.turnId, runtime.reason, text]);
    if (key !== currentKey) {
      currentKey = key;
      dismissed = false;
      expanded = false;
    }
    element.hidden = dismissed;
    const first = (text.split('\n').find(line => line.trim()) || text).trim();
    if (summary.textContent !== first) summary.textContent = first;
    if (detailText.textContent !== text) detailText.textContent = text;
    expandable = text !== first || first.length > 90;
    paint();
  }

  return { element, update };
}

module.exports = { createPtyAttentionControls };
