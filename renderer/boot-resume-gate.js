'use strict';
// 重启续跑提示条（main 侧见 core/boot-resume-gate.js）：Hub 刚重启、有重启前遗留的活要接着跑时，
// 会话清单和「现在续跑 / 不续跑」，「收起」缩回胶囊。胶囊带 ×：只隐藏提示，到点仍按默认自动续跑。
// 不锁界面、不抢焦点，期间照常操作。

function createBootResumeGate({ document, ipcRenderer }) {
  const root = document.createElement('section');
  root.id = 'boot-resume-gate'; root.hidden = true; root.setAttribute('role', 'status'); root.setAttribute('aria-live', 'polite');
  const head = document.createElement('div'); head.className = 'brg-head';
  const title = document.createElement('strong'); title.className = 'brg-title';
  const countdown = document.createElement('span'); countdown.className = 'brg-countdown';
  head.append(title, countdown);
  const note = document.createElement('p'); note.className = 'brg-note';
  const list = document.createElement('ul'); list.className = 'brg-list';
  const actions = document.createElement('div'); actions.className = 'brg-actions';
  const resumeBtn = document.createElement('button'); resumeBtn.type = 'button'; resumeBtn.className = 'brg-primary'; resumeBtn.textContent = '现在续跑';
  const cancelBtn = document.createElement('button'); cancelBtn.type = 'button'; cancelBtn.textContent = '不续跑';
  const foldBtn = document.createElement('button'); foldBtn.type = 'button'; foldBtn.className = 'brg-fold'; foldBtn.textContent = '收起';
  actions.append(resumeBtn, cancelBtn, foldBtn);
  root.append(head, note, list, actions);
  const pillWrap = document.createElement('div');
  pillWrap.id = 'boot-resume-gate-pill-wrap'; pillWrap.hidden = true;
  const pill = document.createElement('button');
  pill.type = 'button'; pill.id = 'boot-resume-gate-pill'; pill.title = '展开重启续跑提示';
  const pillClose = document.createElement('button');
  pillClose.type = 'button'; pillClose.className = 'brg-pill-x'; pillClose.textContent = '×';
  pillClose.title = '隐藏提示（到点仍自动续跑）'; pillClose.setAttribute('aria-label', '隐藏续跑提示');
  pillWrap.append(pill, pillClose);
  document.body.append(root, pillWrap);
  // 兼容旧调用：pill.hidden 读写转给外层胶囊。
  const setPillHidden = value => { pillWrap.hidden = value; };

  let snap = null, skew = 0, folded = true, dismissed = false, announced = false, busy = '', ticker = null, hideTimer = null, error = '';
  const MAX_ROWS = 6;
  const left = () => snap ? Math.max(0, snap.deadline - (Date.now() + skew)) : 0;
  const mmss = ms => { const s = Math.ceil(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

  function stopTicker() { clearInterval(ticker); ticker = null; }
  function hideLater(ms) { clearTimeout(hideTimer); hideTimer = setTimeout(() => { root.hidden = true; setPillHidden(true); }, ms); }

  function renderList(items) {
    list.replaceChildren();
    for (const item of items.slice(0, MAX_ROWS)) {
      const li = document.createElement('li');
      const name = document.createElement('span'); name.className = 'brg-name'; name.textContent = item.title || '未命名会话';
      const why = document.createElement('span'); why.className = 'brg-why'; why.textContent = item.reason || '';
      li.append(name, why); list.append(li);
    }
    if (items.length > MAX_ROWS) {
      const li = document.createElement('li'); li.className = 'brg-more'; li.textContent = `还有 ${items.length - MAX_ROWS} 个会话`; list.append(li);
    }
  }

  function tick() {
    if (!snap || snap.state !== 'pending') return;
    const text = mmss(left());
    countdown.textContent = `${text} 后自动续跑`;
    pill.textContent = `续跑倒计时 ${text}`;
  }

  function render() {
    clearTimeout(hideTimer);
    const items = snap?.items || [];
    if (!snap || (snap.state === 'pending' && !items.length)) { root.hidden = true; setPillHidden(true); stopTicker(); return; }
    if (snap.state === 'pending') {
      title.textContent = `Hub 刚重启：${items.length} 个会话在等你决定要不要接着跑`;
      note.textContent = error || '先不拉起，免得一开机就卡。不操作的话到点自动续跑，会错峰一个个拉起。';
      note.classList.toggle('brg-error', !!error);
      renderList(items);
      resumeBtn.hidden = false; cancelBtn.hidden = false; foldBtn.hidden = false;
      resumeBtn.disabled = !!busy; cancelBtn.disabled = !!busy;
      resumeBtn.textContent = busy === 'resume' ? '正在放行…' : error && !busy ? '重试续跑' : '现在续跑';
      cancelBtn.textContent = busy === 'cancel' ? '正在取消…' : '不续跑';
      root.hidden = folded || dismissed; setPillHidden(!folded || dismissed);
      if (!ticker) ticker = setInterval(tick, 1000);
      tick();
      return;
    }
    // 已决定：收起提示，不再弹结果横幅；到点自动续跑只给一张会自己消失的角落小卡。
    stopTicker(); busy = ''; error = '';
    root.hidden = true; setPillHidden(true); folded = true;
    if (items.length && snap.state === 'open' && snap.decidedBy === 'timeout' && !announced) {
      announced = true;
      try {
        require('./ui-feedback').showHubNotice({ document, key: 'boot-resume-gate', timeoutMs: 6000,
          text: `已自动开始续跑 ${items.length} 个会话，会错峰一个个拉起。` });
      } catch {}
    }
  }

  function apply(next) {
    if (!next) return;
    skew = Number(next.now) ? next.now - Date.now() : skew;
    snap = next;
    render();
  }

  async function decide(action) {
    if (busy || snap?.state !== 'pending') return;
    busy = action; error = ''; render();
    try { apply(await ipcRenderer.invoke('boot-resume-gate:decide', { action })); }
    catch (e) { busy = ''; error = `没成功：${e?.message || e}。可以再点一次。`; render(); }
  }

  resumeBtn.addEventListener('click', () => decide('resume'));
  cancelBtn.addEventListener('click', () => decide('cancel'));
  foldBtn.addEventListener('click', () => {
    if (snap?.state === 'pending') { folded = true; render(); }
    else { root.hidden = true; setPillHidden(true); clearTimeout(hideTimer); }
  });
  pill.addEventListener('click', () => { folded = false; render(); });
  pillClose.addEventListener('click', () => { dismissed = true; render(); });
  ipcRenderer.on('boot-resume-gate:state', (_e, next) => apply(next));
  ipcRenderer.invoke('boot-resume-gate:get').then(apply).catch(() => {});

  return { get snapshot() { return snap; } };
}

module.exports = { createBootResumeGate };
