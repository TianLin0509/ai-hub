'use strict';

// Ordinary and group composers share the same presentation.
// 现在一律写已用，和 Claude /context 同一个数，悬停写「已用 X 万 / 共 Y 万 token」。
function createComposerContext(document) {
  const element = document.createElement('span');
  element.className = 'composer-context-budget';
  element.hidden = true;
  const value = document.createElement('span');
  value.className = 'composer-context-value';
  const ring = document.createElement('span');
  ring.className = 'composer-ctx';
  ring.setAttribute('aria-hidden', 'true');
  ring.appendChild(document.createElement('i'));
  element.append(value, ring);
  return {
    element,
    update(context, label = '') {
      element.hidden = !context?.visible || !Number.isFinite(context.percent);
      if (element.hidden) {
        value.textContent = '';
        element.removeAttribute('title');
        element.removeAttribute('aria-label');
        return;
      }
      // 压缩后待刷新：不把压缩前的旧高水位当当前占用念出来，圆环清空、数字换成「已压缩 · 待刷新」。
      const stale = context.stale === true;
      value.textContent = stale ? '已压缩 · 待刷新' : `${context.percent}%`;
      ring.dataset.level = context.level;
      ring.dataset.stale = stale ? '1' : '';
      ring.style.setProperty('--composer-ctx-pct', stale ? '0%' : `${context.percent}%`);
      element.title = `${label ? label + ' · ' : ''}${context.title}`;
      element.setAttribute('aria-label', `${label ? label + '，' : ''}${stale ? '上下文已压缩，占用待刷新' : '上下文已用 ' + context.percent + '%'}`);
    },
  };
}

module.exports = { createComposerContext };
