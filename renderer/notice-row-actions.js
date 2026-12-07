'use strict';
// - 点整行任意处展开 / 收起全文（以前只有点摘要文字才行）；展开后的正文、按钮、链接照常各管各的。
// - 点发件人跳到那个会话：会话互发带短编号，按编号前缀找；团队成员按会话标题找，唯一命中才跳。
function resolveSession(sessions, { short = '', title = '' } = {}) {
  const list = sessions && typeof sessions.values === 'function' ? [...sessions.values()] : [];
  if (short) { const hit = list.filter(s => String(s?.id || '').startsWith(short)); if (hit.length === 1) return hit[0].id; }
  if (title) {
    const exact = list.filter(s => String(s?.title || '').trim() === title);
    if (exact.length === 1) return exact[0].id;
    const part = list.filter(s => String(s?.title || '').includes(title));
    if (!exact.length && part.length === 1) return part[0].id;
  }
  return null;
}

const SKIP = 'summary, a, button, input, textarea, select, .team-notice-full, .notice-group-bar, .turn-actions, .chat-process, .assistant-turn-context';

function mount({ document, getSessions, getActiveSessionId = () => null, selectSession }) {
  if (!document || document.__noticeRowActions) return;
  document.__noticeRowActions = true;
  const jump = link => {
    const id = resolveSession(getSessions?.(), { short: link.dataset.jumpShort || '', title: link.dataset.jumpTitle || '' });
    if (!id) {
      link.title = (link.title || '').replace(/ · (?:点击打开这个会话|没找到这个会话（可能已关闭）)$/, '') + ' · 没找到这个会话（可能已关闭）';
      return;
    }
    if (id !== getActiveSessionId()) selectSession?.(id);
  };
  document.addEventListener('click', event => {
    const target = event.target;
    if (!target?.closest) return;
    const link = target.closest('.turn-card.team-notice .notice-sender-link');
    if (link) { event.preventDefault(); jump(link); return; }
    const card = target.closest('.turn-card.team-notice');
    if (!card || !target.closest('.turn-content') || target.closest(SKIP)) return;
    // 收起的合并组：整行交给组摘要条处理。
    if (card.classList.contains('notice-group-head') && !card.classList.contains('notice-group-open')) return;
    // 正在选文字时不当作点击。
    const sel = document.defaultView?.getSelection?.();
    if (sel && !sel.isCollapsed && String(sel).trim()) return;
    const fold = card.querySelector('details.team-notice-fold');
    if (fold) fold.open = !fold.open;
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const link = event.target?.closest?.('.turn-card.team-notice .notice-sender-link');
    if (link) { event.preventDefault(); jump(link); }
  });
}

module.exports = { mount, resolveSession };
