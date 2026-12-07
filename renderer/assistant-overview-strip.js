'use strict';
// 可收起成一个小圆点按钮（记在本机），点任何一段打开原来的「当前概览」弹窗并切到对应 Tab。
const STORE_KEY = 'ov-strip-collapsed';

function stripHtml(s, collapsed) {
  const total = (s.decide || 0) + (s.resume || 0) + (s.reading || 0);
  const dot = total ? `<i class="ov-strip-dot${s.urgent ? ' urgent' : ''}">${total > 99 ? '99+' : total}</i>` : '';
  if (collapsed) {
    return `<button type="button" class="ov-strip-seg ov-strip-main" data-strip-open="" title="当前概览（已收起，点开弹窗；右边小箭头展开概览条）">概览${dot}</button>`
      + '<button type="button" class="ov-strip-fold" data-strip-fold="0" title="展开概览条" aria-label="展开概览条">›</button>';
  }
  // 是 0 的分段不画（工具栏寸土寸金，1440 宽时会把会话标题挤没）；全是 0 时只剩「当前概览」。
  const seg = (tab, label, n, cls = '', tip = '') => n ? `<button type="button" class="ov-strip-seg on${cls}" data-strip-open="${tab}" title="${tip}">${label}<b>${n}</b></button>` : '';
  const head = s.urgent
    ? `<button type="button" class="ov-strip-seg ov-strip-main" data-strip-open="d" title="有事停着在等你拍板，不回会一直停着">⚠ ${s.urgent} 件停着等你</button>`
    : `<button type="button" class="ov-strip-seg ov-strip-main" data-strip-open="" title="打开当前概览">当前概览</button>`;
  return head
    + seg('d', '待你定', s.decide, s.urgent ? ' hot' : '', '负责人层真要你拍板的事，可在弹窗里直接回复')
    + seg('r', '续跑', s.resume, '', '负责人层疑似停住、或重启后等你决定续不续的会话')
    + seg('n', '待阅读', s.reading, '', '做完了、你还没看过的任务')
    + seg('p', '在动', s.running, ' mute', '正在推进的任务数（每个任务一行）')
    + '<button type="button" class="ov-strip-fold" data-strip-fold="1" title="收起概览条" aria-label="收起概览条">‹</button>';
}

function mountOverviewStrip({ document, window, overview, storage = window?.localStorage }) {
  const toolbar = document.getElementById('app-toolbar');
  if (!toolbar || document.getElementById('ov-strip')) return null;
  const el = document.createElement('div');
  el.id = 'ov-strip'; el.className = 'ov-strip'; el.setAttribute('role', 'group'); el.setAttribute('aria-label', '当前概览');
  // 占位还没画出来时先挂在顶栏里（样式上不显示），下一次会话栏重画就搬过去。
  const slot = document.querySelector('#session-list .ov-strip-slot');
  if (slot) slot.appendChild(el);
  else toolbar.insertBefore(el, document.getElementById('toolbar-actions') || null);
  let collapsed = false; try { collapsed = storage?.getItem(STORE_KEY) === '1'; } catch {}
  let last = { ready: false, decide: 0, urgent: 0, resume: 0, reading: 0, running: 0 };
  function paint() {
    el.classList.toggle('collapsed', collapsed);
    el.classList.toggle('urgent', !!last.urgent);
    el.classList.toggle('loading', !last.ready);
    el.innerHTML = stripHtml(last, collapsed);
  }
  el.addEventListener('click', event => {
    const fold = event.target.closest('[data-strip-fold]');
    if (fold) { collapsed = fold.dataset.stripFold === '1'; try { storage?.setItem(STORE_KEY, collapsed ? '1' : '0'); } catch {} paint(); return; }
    const open = event.target.closest('[data-strip-open]');
    if (open) void overview.open(open.dataset.stripOpen || undefined);
  });
  overview.subscribe(s => { last = s; paint(); });
  paint();
  // 首次数据：启动后取一次，之后跟着弹窗模块的定时刷新（60 秒）、巡逻推送和负责人通知更新。
  void overview.load().catch(() => {});
  return { el, paint, isCollapsed: () => collapsed };
}

module.exports = { mountOverviewStrip, stripHtml };
