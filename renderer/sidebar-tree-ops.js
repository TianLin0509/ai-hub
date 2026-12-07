/* 三三制多级负责人树 · 侧栏操作（2026-12-07，规格第 5 节）：
 *   ① Ctrl / Shift 点会话行多选（不打开会话）；普通单击照旧打开并清空多选；Esc 清空。
 *   ② 按住会话行拖动（多选时拖整组）：落到另一个会话行上 = 挂到它下面（team:attach-sessions）；
 *      落到列表空白处或分组标题 = 移到顶层（team:detach-session）。
 *   ③ 右键三项：挂到…下面（列可挂的负责人）、移到顶层、新建负责人统筹所选（就地填标题和一句目标 → team:create-parent）。
 *   ④ 成功 / 被拒都只用右下角小提示（ui-feedback.showHubNotice）：成功带「撤销」（逐个移回原上级），被拒写原因。
 * 不弹模态框、不抢焦点（AGENTS.md「提示与弹窗」）；校验以主进程为准，这里只做预筛和展示。
 * 纯逻辑（选择、撤销计划、结果文案）放在 createTreeOps 里导出，单测不需要 DOM。 */
'use strict';

const DRAG_START_PX = 10; // 大于侧栏导航的 8px 移动阈值：拖动时不会顺手打开会话

function shortTitle(t) { const s = String(t || '会话').replace(/\s+/g, ' ').trim(); return s.length > 18 ? s.slice(0, 18) + '…' : s; }

// 纯逻辑：不碰 DOM，便于单测。
function createTreeOps({ invoke, teamUi, titleOf, notify, now = () => Date.now() }) {
  const picked = new Set();
  let anchor = null;
  const api = {
    picked,
    clear() { const had = picked.size > 0; picked.clear(); anchor = null; return had; },
    toggle(id) { if (picked.has(id)) picked.delete(id); else picked.add(id); anchor = id; },
    // visible：当前侧栏按顺序可见的会话 id；Shift 从上次点的行连选到这一行（含两端）。
    range(id, visible) {
      const a = anchor && visible.includes(anchor) ? visible.indexOf(anchor) : visible.indexOf(id);
      const b = visible.indexOf(id);
      if (b < 0) return;
      for (const k of visible.slice(Math.min(a, b), Math.max(a, b) + 1)) picked.add(k);
      if (!anchor) anchor = id;
    },
    // 拖 / 右键一行：它在多选里就操作整组，否则只操作它自己（并把多选换成它）。
    selectionFor(id) {
      if (!picked.has(id)) { picked.clear(); picked.add(id); anchor = id; }
      return [...picked];
    },
    // 右键「挂到…下面」的候选：现有负责人里，不在所选里、不在所选的子树里、挂上去不超过 3 级的。最终以主进程校验为准。
    attachCandidates(ids, allIds) {
      const sub = new Set(ids.flatMap(id => [id, ...(teamUi.descendantsOf?.(id) || [])]));
      const h = Math.max(1, ...ids.map(id => teamUi.heightOf?.(id) || 1));
      return allIds.filter(id => teamUi.isLead?.(id) && !sub.has(id) && (teamUi.depthOf?.(id) || 1) + h <= 3);
    },
    async attach(parentSid, ids) {
      ids = ids.filter(id => id && id !== parentSid);
      if (!ids.length) return null;
      const before = new Map(ids.map(id => [id, teamUi.parentOf?.(id) || null]));
      const r = await invoke('team:attach-sessions', { parentSid, sids: ids });
      if (!r || !r.ok) { notify({ level: 'error', title: '没挂上', text: (r && r.error) || '组队服务没有回应，稍后再试' }); return r; }
      const res = r.result || {};
      const attached = res.attached || [], rejected = res.rejected || [], warnings = res.warnings || [];
      const reasons = rejected.map(x => `「${shortTitle(titleOf(x.sid))}」${x.reason || '不能挂'}`);
      if (!attached.length) {
        notify({ level: 'error', title: '没挂上', text: reasons.join('\n') || '这些会话已经在它下面了' });
        return r;
      }
      // 挂上后展开目标文件夹（同原型）：刚拖进去的会话马上看得见。
      try { if (teamUi.isCollapsed?.(parentSid)) teamUi.setCollapsed?.(parentSid, false); } catch {}
      const undo = api.undoPlan(attached, before);
      notify({ title: `已把 ${attached.length} 个会话挂到「${shortTitle(titleOf(parentSid))}」下`,
        text: [...warnings, ...(reasons.length ? ['另有 ' + reasons.length + ' 个没挂上：' + reasons.join('；')] : [])].join('\n'),
        undo });
      return r;
    },
    async detach(ids) {
      const moving = ids.filter(id => teamUi.parentOf?.(id));
      if (!moving.length) { notify({ title: '已经在顶层', text: '所选会话本来就是独立的顶层会话' }); return null; }
      const before = new Map(moving.map(id => [id, teamUi.parentOf(id)]));
      const done = [], failed = [];
      for (const sid of moving) {
        const r = await invoke('team:detach-session', { sid });
        if (r && r.ok) done.push(sid); else failed.push(`「${shortTitle(titleOf(sid))}」${(r && r.error) || '没移动'}`);
      }
      if (!done.length) { notify({ level: 'error', title: '没移到顶层', text: failed.join('\n') }); return null; }
      notify({ title: `已把 ${done.length} 个会话移到顶层，恢复独立`, text: failed.length ? '另有 ' + failed.length + ' 个没移动：' + failed.join('；') : '', undo: api.undoPlan(done, before) });
      return done;
    },
    async createParent({ title, goal, ids, kind = 'claude' }) {
      const r = await invoke('team:create-parent', { title, goal, sids: ids, kind });
      if (!r || !r.ok) { notify({ level: 'error', title: '没建成负责人', text: (r && r.error) || '组队服务没有回应，稍后再试' }); return r; }
      const res = r.result || {};
      const newSid = res.sid || res.parentSid || res.sessionId || null;
      try { if (newSid && teamUi.isCollapsed?.(newSid)) teamUi.setCollapsed?.(newSid, false); } catch {}
      const rejected = (res.rejected || []).map(x => `「${shortTitle(titleOf(x.sid))}」${x.reason || '不能挂'}`);
      notify({ title: `已新建负责人「${shortTitle(title)}」，统筹 ${(res.attached || ids).length} 个会话`,
        text: [...(res.warnings || []), ...(rejected.length ? ['另有 ' + rejected.length + ' 个没挂上：' + rejected.join('；')] : []), '接管简报已发给它'].join('\n') });
      return r;
    },
    // 撤销 = 逐个移回原上级（原来在顶层的就移回顶层），按原上级分组调用。
    undoPlan(ids, before) {
      const groups = new Map();
      for (const id of ids) { const p = before.get(id) || null; if (!groups.has(p)) groups.set(p, []); groups.get(p).push(id); }
      return async () => {
        const bad = [];
        for (const [p, list] of groups) {
          if (p) { const r = await invoke('team:attach-sessions', { parentSid: p, sids: list }); if (!r || !r.ok || (r.result?.rejected || []).length) bad.push(...list); }
          else for (const sid of list) { const r = await invoke('team:detach-session', { sid }); if (!r || !r.ok) bad.push(sid); }
        }
        notify(bad.length ? { level: 'error', title: '撤销没有全部完成', text: bad.map(id => '「' + shortTitle(titleOf(id)) + '」').join('、') + ' 没移回原处' }
          : { title: '已撤销，移回原处' });
      };
    },
  };
  return api;
}

function mountSidebarTree(win) {
  const doc = win.document;
  const listEl = doc.getElementById('session-list');
  if (!listEl || win.__sidebarTree) return win.__sidebarTree || null;
  if (doc.head && !doc.querySelector('link[data-sidebar-tree]')) {
    const link = doc.createElement('link'); link.rel = 'stylesheet'; link.href = 'sidebar-tree.css'; link.dataset.sidebarTree = '1';
    doc.head.appendChild(link);
  }
  const { ipcRenderer } = require('electron');
  const feedback = require('./ui-feedback');
  const teamUi = () => win.__teamUi || {};
  // eslint-disable-next-line no-undef
  const sessionsMap = () => { try { return typeof sessions !== 'undefined' ? sessions : null; } catch { return null; } };
  const titleOf = id => { const s = sessionsMap()?.get?.(id); return (s && s.title) || id; };
  const notify = ({ level, title, text, undo }) => feedback.showHubNotice({ document: doc, key: 'sidebar-tree', level: level || 'info', title, text,
    timeoutMs: level === 'error' ? 12000 : 8000, actions: undo ? [{ label: '撤销', primary: true, onClick: undo }] : [] });
  const proxy = new Proxy({}, { get: (_t, k) => { const v = teamUi()[k]; return typeof v === 'function' ? v.bind(teamUi()) : v; } });
  const ops = createTreeOps({ invoke: (ch, a) => ipcRenderer.invoke(ch, a), teamUi: proxy, titleOf, notify });

  const ROW = '.session-item[data-session-id]:not(.front-pin)';
  const rowOf = el => el?.closest?.(ROW) || null;
  const visibleIds = () => [...listEl.querySelectorAll(ROW)].filter(e => e.getClientRects().length).map(e => e.dataset.sessionId);
  // 组队功能关着的发行版（leadTeam 未开）：不多选、不拖、右键不出这三项。
  const enabled = (() => { try { return require('../core/distribution').featureEnabled('leadTeam') !== false; } catch { return true; } })();
  const treeable = id => { if (!enabled) return false; const s = sessionsMap()?.get?.(id); return !!s && (!!win.__hubE2E || !/powershell|terminal/i.test(String(s.kind || ''))) && !s.meetingId; };
  // 终端会话不进树；隔离测试实例（CLAUDE_HUB_E2E=1，后端同样放行）里用 PowerShell 会话走通真实后端，不登录 AI。
  function paint() {
    for (const el of listEl.querySelectorAll('.tree-picked')) if (!ops.picked.has(el.dataset.sessionId)) el.classList.remove('tree-picked');
    for (const id of ops.picked) for (const el of listEl.querySelectorAll(`.session-item[data-session-id="${CSS.escape(id)}"]`)) el.classList.add('tree-picked');
    listEl.classList.toggle('has-tree-picked', ops.picked.size > 0);
  }
  let paintQueued = false;
  new win.MutationObserver(() => { if (paintQueued || !ops.picked.size) return; paintQueued = true; Promise.resolve().then(() => { paintQueued = false; paint(); }); })
    .observe(listEl, { childList: true, subtree: true });

  // ① 多选：在侧栏自己的导航（冒泡阶段按下即捕获指针）之前截住带 Ctrl / Shift 的点击。
  const modified = e => e.button === 0 && (e.ctrlKey || e.metaKey || e.shiftKey);
  listEl.addEventListener('pointerdown', e => {
    const row = rowOf(e.target);
    if (!row || e.button !== 0) return;
    if (modified(e)) {
      // 进不了树的行（终端、群聊成员、组队功能关着的发行版）：Ctrl / Shift 点击照原来处理，不吞（界面复审 #43）。
      const id = row.dataset.sessionId;
      if (!treeable(id)) return;
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey) ops.range(id, visibleIds().filter(treeable)); else ops.toggle(id);
      paint();
      return;
    }
    if (e.target.closest('button, [data-sub-id], [data-team-toggle]')) return;
    drag = { id: row.dataset.sessionId, x: e.clientX, y: e.clientY, pointerId: e.pointerId, on: false };
  }, true);
  for (const type of ['click', 'mousedown', 'mouseup']) listEl.addEventListener(type, e => { const row = modified(e) && rowOf(e.target); if (row && treeable(row.dataset.sessionId)) { e.preventDefault(); e.stopPropagation(); } }, true);
  doc.addEventListener('keydown', e => { if (e.key === 'Escape' && ops.picked.size && !e.defaultPrevented) { ops.clear(); paint(); } });

  // ② 拖拽（指针事件实现，不用 HTML5 拖放：侧栏按下时已捕获指针，原生拖放会被吞掉）。
  let drag = null, ghost = null, dropOn = null;
  const clearDrop = () => { listEl.querySelectorAll('.tree-drop-target').forEach(el => el.classList.remove('tree-drop-target')); listEl.classList.remove('tree-drop-top'); dropOn = null; };
  function targetAt(x, y) {
    const el = doc.elementFromPoint(x, y);
    if (!el || !listEl.contains(el)) return null;
    const row = rowOf(el);
    if (row) {
      const id = row.dataset.sessionId;
      return drag.ids.includes(id) || !treeable(id) ? { kind: 'none' } : { kind: 'row', id, el: row };
    }
    if (el.closest('.session-item, .front-group, .sidebar-group-children, button')) return { kind: 'none' };
    return { kind: 'top' };
  }
  win.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!drag.on) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) <= DRAG_START_PX || !(e.buttons & 1)) return;
      if (!treeable(drag.id)) { drag = null; return; }
      drag.ids = ops.selectionFor(drag.id); drag.on = true; paint();
      win.getSelection?.()?.removeAllRanges?.();
      listEl.classList.add('tree-dragging');
      ghost = doc.createElement('div'); ghost.className = 'tree-drag-ghost';
      ghost.textContent = drag.ids.length > 1 ? `${drag.ids.length} 个会话` : shortTitle(titleOf(drag.ids[0]));
      doc.body.appendChild(ghost);
    }
    ghost.style.left = (e.clientX + 12) + 'px'; ghost.style.top = (e.clientY + 10) + 'px';
    clearDrop();
    const t = targetAt(e.clientX, e.clientY);
    if (t?.kind === 'row') { t.el.classList.add('tree-drop-target'); dropOn = t; ghost.dataset.hint = '挂到「' + shortTitle(titleOf(t.id)) + '」下'; }
    else if (t?.kind === 'top') { listEl.classList.add('tree-drop-top'); dropOn = t; ghost.dataset.hint = '移到顶层'; }
    else ghost.dataset.hint = '';
  }, true);
  const endDrag = () => { clearDrop(); ghost?.remove(); ghost = null; listEl.classList.remove('tree-dragging'); drag = null; };
  win.addEventListener('pointerup', e => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const was = drag, t = dropOn;
    endDrag();
    // 普通单击（没拖动）：照常打开会话，并清掉多选（同原型）。
    if (!was.on) { if (ops.picked.size && !modified(e)) { ops.clear(); paint(); } return; }
    if (!t) return;
    const ids = was.ids;
    ops.clear(); paint();
    if (t.kind === 'row') void ops.attach(t.id, ids);
    else if (t.kind === 'top') void ops.detach(ids);
  }, true);
  win.addEventListener('pointercancel', e => { if (drag && e.pointerId === drag.pointerId) endDrag(); }, true);
  win.addEventListener('blur', () => { if (drag) endDrag(); });

  // ③ 右键：context-menus.js 打开菜单前问一下要显示哪几项，点了再交回这里。
  let pop = null;
  const closePop = () => { pop?.remove(); pop = null; };
  doc.addEventListener('mousedown', e => { if (pop && !pop.contains(e.target)) closePop(); }, true);
  function placePop(el, x, y) {
    doc.body.appendChild(el);
    const r = el.getBoundingClientRect();
    el.style.left = Math.max(8, Math.min(x, win.innerWidth - r.width - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(y, win.innerHeight - r.height - 8)) + 'px';
  }
  function openAttachPicker(ids, x, y) {
    closePop();
    const all = [...(sessionsMap()?.keys?.() || [])];
    const cands = ops.attachCandidates(ids, all);
    pop = doc.createElement('div'); pop.className = 'tree-pop context-menu'; pop.setAttribute('role', 'menu');
    pop.innerHTML = `<div class="tree-pop-sub">挂到…下面（已选 ${ids.length} 个）</div>`
      + (cands.length ? cands.map(id => `<button type="button" class="context-menu-item" data-tree-parent="${String(id).replace(/"/g, '&quot;')}"></button>`).join('')
        : '<div class="tree-pop-empty">还没有可挂的负责人：把会话拖到另一个会话上，或用「新建负责人统筹所选」</div>');
    pop.querySelectorAll('[data-tree-parent]').forEach(b => { b.textContent = shortTitle(titleOf(b.dataset.treeParent)); b.title = titleOf(b.dataset.treeParent); });
    pop.addEventListener('click', e => { const b = e.target.closest('[data-tree-parent]'); if (!b) return; closePop(); ops.clear(); paint(); void ops.attach(b.dataset.treeParent, ids); });
    pop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); } });
    placePop(pop, x, y);
  }
  function openNewParent(ids, x, y) {
    closePop();
    pop = doc.createElement('form'); pop.className = 'tree-pop tree-new-parent';
    const names = ids.map(id => shortTitle(titleOf(id))).join('、');
    pop.innerHTML = `<div class="tree-pop-sub">新建负责人统筹 ${ids.length} 个会话</div><div class="tree-pop-names" title=""></div>
      <label>标题<input name="title" maxlength="40" placeholder="例如：发版总负责"></label>
      <label>一句目标<input name="goal" maxlength="400" placeholder="它接手后要达成什么"></label>
      <p class="tree-pop-error" role="alert" hidden></p>
      <div class="tree-pop-actions"><button type="button" data-act="cancel">取消</button><button type="submit" class="primary">新建并挂上</button></div>`;
    pop.querySelector('.tree-pop-names').textContent = names; pop.querySelector('.tree-pop-names').title = ids.map(titleOf).join('\n');
    const submit = pop.querySelector('[type=submit]'), err = pop.querySelector('.tree-pop-error');
    pop.querySelector('[data-act=cancel]').addEventListener('click', closePop);
    pop.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closePop(); } });
    const form = pop;
    pop.addEventListener('submit', async e => {
      e.preventDefault();
      const title = form.querySelector('[name=title]').value.trim(), goal = form.querySelector('[name=goal]').value.trim();
      if (!title || !goal) { err.textContent = !title ? '先写个标题' : '写一句目标：新负责人按它开工'; err.hidden = false; return; }
      // 建会话通常 5–15 秒：按钮上读秒，不让人以为没反应。
      const t0 = Date.now(); submit.disabled = true; err.hidden = true;
      const tick = () => { submit.textContent = `正在新建… ${Math.round((Date.now() - t0) / 1000)} 秒（通常 5–15 秒）`; };
      tick(); const timer = setInterval(tick, 1000);
      try {
        const company = (() => { try { return require('../core/distribution').target === 'company'; } catch { return false; } })();
        const r = await ops.createParent({ title, goal, ids, kind: win.__hubE2E?.treeParentKind || (company ? 'codeagent' : 'claude') });
        if (r && r.ok) { if (pop === form) closePop(); ops.clear(); paint(); }
        else { err.textContent = (r && r.error) || '没建成'; err.hidden = false; submit.disabled = false; submit.textContent = '重试'; }
      } finally { clearInterval(timer); if (submit.disabled && pop === form) submit.textContent = '新建并挂上'; }
    });
    placePop(pop, x, y);
    // 用户主动右键选的这一项，输入框就地出现，焦点给标题框（不是自动弹出）。
    pop.querySelector('[name=title]').focus();
  }
  const api = {
    ops, paint,
    picked: () => [...ops.picked],
    // context-menus.js：这一行能不能做树操作、所选几个（右键的行不在多选里时只算它自己）。
    menuState(id) {
      if (!treeable(id)) return { show: false, count: 0 };
      const count = ops.picked.has(id) ? ops.picked.size : 1;
      return { show: true, count, hasParent: (ops.picked.has(id) ? [...ops.picked] : [id]).some(x => teamUi().parentOf?.(x)) };
    },
    menuAction(action, id, point = { x: 0, y: 0 }) {
      const ids = ops.selectionFor(id); paint();
      if (action === 'tree-attach-to') openAttachPicker(ids, point.x, point.y);
      else if (action === 'tree-detach') { ops.clear(); paint(); void ops.detach(ids); }
      else if (action === 'tree-new-parent') openNewParent(ids, point.x, point.y);
    },
  };
  win.__sidebarTree = api;
  return api;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById) {
  const go = () => { try { mountSidebarTree(window); } catch (error) { console.warn('[sidebar-tree] 未加载：', error && error.message); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true }); else go();
}

module.exports = { createTreeOps, mountSidebarTree, shortTitle };
