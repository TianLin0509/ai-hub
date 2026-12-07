'use strict';

// Antigravity 权限档芯片（2026-12-01）：从浮层搬进输入框底栏，常态不再在聊天区上方常驻一整条空白浮卡。
// 常规 5 档都在底栏芯片的弹层里切换；仅在计划模式下浮层才显示醒目提示与「切回全自动」按钮（与 Claude / Codex 一致）。
const AGY_PERMISSION_CHOICES = [
  { value: 'bypass', label: '全自动（默认）', short: '全自动', desc: '自动执行命令与改动，与终端版一致' },
  { value: 'default', label: '每步询问', short: '每步询问', desc: '每次操作前在卡片里请你批准' },
  { value: 'accept-edits', label: '自动改文件，其余询问', short: '自动改文件', desc: '改文件直接放行，执行命令等操作询问' },
  { value: 'auto', label: '自动判断', short: '自动判断', desc: '低风险自动放行，高风险请你批准' },
  { value: 'plan', label: '计划模式', short: '计划模式', desc: '先出计划再动手，改动前请你批准' },
];

function choiceMeta(value) {
  return AGY_PERMISSION_CHOICES.find(c => c.value === value) || AGY_PERMISSION_CHOICES[0];
}

function mountAgyPermissionChip({ document: doc = document, composer, tuningControls, before, sessionId, getSession, invoke, onError }) {
  const chip = doc.createElement('button');
  chip.type = 'button';
  chip.className = 'composer-chip composer-agy-permission';
  chip.hidden = true;
  chip.setAttribute('aria-haspopup', 'menu');
  chip.setAttribute('aria-expanded', 'false');
  chip.setAttribute('aria-label', 'Antigravity 权限档');

  const labelEl = doc.createElement('span');
  labelEl.className = 'composer-chip-label';
  const caretEl = doc.createElement('span');
  caretEl.className = 'composer-chip-caret';
  caretEl.setAttribute('aria-hidden', 'true');
  caretEl.textContent = '▾';
  chip.append(labelEl, caretEl);

  if (before && before.parentNode === tuningControls) tuningControls.insertBefore(chip, before);
  else tuningControls.append(chip);

  let menu = null;
  let switching = false;
  let errorText = '';
  let lastError = '';
  let disposed = false;

  const currentMode = session => session?.nativeRuntime?.permissionChoice || 'bypass';
  const isViewer = session => require('../core/session-observer-policy').isSessionViewer(session);
  const isBusy = session => !['idle', 'completed', 'failed', 'interrupted'].includes(session?.nativeRuntime?.state);

  function close() {
    if (!menu) return;
    menu.remove?.();
    menu = null;
    errorText = '';
    chip.setAttribute('aria-expanded', 'false');
  }

  function positionMenu() {
    if (!menu || typeof chip.getBoundingClientRect !== 'function') return;
    const rect = chip.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect ? menu.getBoundingClientRect() : { width: 280, height: 240 };
    const winW = doc.defaultView?.innerWidth || 1024;
    const winH = doc.defaultView?.innerHeight || 768;
    const left = Math.max(8, Math.min(rect.left, winW - menuRect.width - 8));
    const top = Math.max(8, Math.min(rect.top - menuRect.height - 6, winH - menuRect.height - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function paintMenu(sessionArg) {
    if (!menu) return;
    const session = sessionArg || getSession?.();
    const current = currentMode(session);
    const disabled = switching || isViewer(session) || isBusy(session);
    menu.replaceChildren?.();
    if (!menu.replaceChildren) while (menu.children.length) menu.children[0].remove?.();

    const head = doc.createElement('div');
    head.className = 'cap-head';
    head.textContent = 'Antigravity 权限档';
    menu.append(head);

    for (const choice of AGY_PERMISSION_CHOICES) {
      const item = doc.createElement('button');
      item.type = 'button';
      const active = choice.value === current;
      item.className = 'cap-item' + (active ? ' on' : '');
      item.dataset.mode = choice.value;
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(active));
      item.disabled = disabled;

      const check = doc.createElement('span');
      check.className = 'cap-check';
      check.textContent = active ? '✓' : '';
      const main = doc.createElement('span');
      main.className = 'cap-main';
      const label = doc.createElement('span');
      label.className = 'cap-label';
      label.textContent = choice.label;
      const desc = doc.createElement('span');
      desc.className = 'cap-desc';
      desc.textContent = choice.desc;
      main.append(label, desc);
      item.append(check, main);
      item.addEventListener('click', () => void select(choice.value));
      menu.append(item);
    }

    if (errorText) {
      const err = doc.createElement('div');
      err.className = 'cap-error';
      err.setAttribute('role', 'alert');
      err.textContent = errorText;
      menu.append(err);
    }

    const note = doc.createElement('div');
    note.className = 'cap-note';
    note.textContent = switching
      ? '正在切换权限档，请稍候…'
      : '全自动与询问之间切换会重启 Antigravity（约 3 秒），对话不丢。';
    menu.append(note);
    positionMenu();
  }

  async function select(mode) {
    if (disposed || switching) return;
    const session = getSession?.();
    if (!session || isViewer(session) || isBusy(session)) return;
    if (mode === currentMode(session)) { close(); return; }
    switching = true;
    errorText = '';
    lastError = '';
    update(session);
    paintMenu(session);
    try {
      const result = await invoke('codex:native-action', { sessionId, action: 'permission-mode', mode });
      if (!result || !result.ok || result.result?.ok === false) {
        throw new Error(result?.result?.message || result?.message || '原生会话未确认操作');
      }
      switching = false;
      lastError = '';
      close();
      update();
    } catch (err) {
      switching = false;
      errorText = err && err.message ? err.message : String(err);
      lastError = errorText;
      onError?.(errorText);
      update();
      paintMenu();
    }
  }

  function open() {
    if (disposed || chip.hidden || chip.disabled) return;
    if (menu) { close(); return; }
    menu = doc.createElement('div');
    menu.className = 'composer-agy-permission-popover';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', '选择 Antigravity 权限档');
    (doc.body || composer).append(menu);
    chip.setAttribute('aria-expanded', 'true');
    errorText = lastError;
    paintMenu();
  }

  function update(sessionArg) {
    if (disposed) return;
    const session = sessionArg || getSession?.();
    const runtime = session?.nativeRuntime;
    // 全自动 ↔ 询问冷重启期间连接会短暂断开：保持芯片可见并显示「切换中…」，同时保留弹层与失败提示（m1 审查 P2-1）。
    const visible = Boolean(session && session.runtimeBackend === 'agy-acp' && (runtime?.connection === 'connected' || switching));
    chip.hidden = !visible;
    if (!visible) { close(); return; }
    const current = currentMode(session);
    const meta = choiceMeta(current);
    const viewer = isViewer(session);
    const busy = isBusy(session);
    chip.disabled = switching || viewer || busy;
    chip.dataset.mode = current;
    chip.dataset.nonDefault = current !== 'bypass' ? '1' : '';
    labelEl.textContent = switching ? '权限 · 切换中…' : '权限 · ' + meta.short;
    chip.title = switching
      ? '正在切换权限档，请稍候…'
      : viewer ? '只读观看，不能切换'
      : busy ? '本轮结束后可切换'
      : (lastError ? `上次切换失败：${lastError}\n` : '') + `当前：${meta.label} · 点击切换（全自动与询问之间切换会重启 Antigravity，约 3 秒，对话不丢）`;
    if (chip.disabled && !switching) close();
    else if (menu) paintMenu(session);
  }

  chip.addEventListener('click', event => {
    event?.stopPropagation?.();
    open();
  });

  const onOutside = event => {
    if (!menu) return;
    if (menu.contains?.(event.target) || chip.contains?.(event.target)) return;
    close();
  };
  const onKey = event => {
    if (menu && event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      close();
      chip.focus?.();
    }
  };
  doc.addEventListener?.('pointerdown', onOutside, true);
  doc.addEventListener?.('keydown', onKey, true);

  return {
    chip,
    getMenu: () => menu,
    update,
    close,
    dispose() {
      disposed = true;
      close();
      doc.removeEventListener?.('pointerdown', onOutside, true);
      doc.removeEventListener?.('keydown', onKey, true);
    },
  };
}

module.exports = { AGY_PERMISSION_CHOICES, mountAgyPermissionChip };
