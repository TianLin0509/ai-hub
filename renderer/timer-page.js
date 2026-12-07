'use strict';
// 「定时」Tab（2026-12-02，今日时间轴）：一屏看到今天所有定时——你配的、会话自己排的、Hub 自带的；
// 到点唤醒会话 / 新开会话 / 后台跑命令。主进程见 main/timer-tasks-main.js，调度见 core/timer-tasks/service.js。
const S = require('../core/timer-tasks/schedule');
const activity = require('../core/session-activity');
const hasHubPet = (() => { try { return require('../core/distribution').featureEnabled('hubPet'); } catch { return true; } })();

const AI_KINDS = ['claude', 'codex', 'gemini', 'kimi', 'qwen', 'glm', 'deepseek', 'codeagent'];
const WEEK = ['一', '二', '三', '四', '五', '六', '日'];
const RULES = [['daily', '每天'], ['weekdays', '工作日'], ['weekly', '每周'], ['interval', '间隔'], ['once', '一次']];
const ACTS = [['send', '发给已有会话'], ['create', '新开会话'], ['command', '运行命令']];
const TEMPLATES = [
  { label: '每天唤醒一个会话', name: '早上唤醒', schedule: { kind: 'weekdays', times: ['08:30'] }, action: { type: 'send', text: '早上好，新的一天开始了：先读进展卡，把今天要做的列出来，然后接着做。' } },
  { label: '定时读 issue 并整理', name: 'issue 巡检', schedule: { kind: 'interval', everyMin: 120, from: '09:00', to: '21:00', days: [1, 2, 3, 4, 5] }, action: { type: 'send', text: '读一下新增和有新回复的 issue，整理成要点：谁提的、什么现象、是不是已知问题、建议谁来处理。没有新内容就只回一句「无新增」。' } },
  { label: '起草 issue 回复（发前确认）', name: 'issue 回复', schedule: { kind: 'weekdays', times: ['20:00'] }, action: { type: 'send', confirmExternal: true, text: '为今天新增、还没人回的 issue 逐条起草回复。' } },
];
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clock = t => new Date(t + S.BJ).toISOString().slice(11, 16);
const DAY_NAMES = d => `${S.dateOf(d).slice(5)} 周${WEEK[S.weekdayOf(d) - 1]}`;

function createTimerPage({ document, window, ipcRenderer, closeOtherPanels = () => {}, showMessage = () => {}, openSession = () => {}, getSessions = () => [] }) {
  let page = null, state = null, sel = null, edit = null, saving = false, editError = '', starting = new Set(), tick = null;
  const nav = () => document.getElementById('btn-timer');
  const isOpen = () => !!page && !page.hidden;

  // ---------- 数据整理 ----------
  const sessionTimers = now => {
    const out = [];
    for (const s of getSessions()) {
      let t = null; try { t = activity.timerOf(s, now); } catch {}
      if (!t) continue;
      out.push({ key: 'session:' + s.id, sessionId: s.id, name: s.title || s.name || '未命名会话', label: t.label, at: t.at || 0 });
    }
    return out;
  };
  const failedRecently = (t, now) => t.lastRun && t.lastRun.ok === false && now - t.lastRun.at < 24 * 3600000;
  const needsYou = (t, now) => t.enabled && (failedRecently(t, now) || t.targetMissing || t.lastRun?.state === 'waiting');
  const dense = t => t.schedule.kind === 'interval' && t.schedule.everyMin < 30;
  function model() {
    const now = Date.now();
    const tasks = state?.tasks || [], builtins = state?.builtins || [], sess = sessionTimers(now);
    const rows = [];
    for (const t of tasks.filter(x => x.enabled).sort((a, b) => (a.nextAt || 9e15) - (b.nextAt || 9e15)))
      rows.push({ key: t.id, kind: 'mine', name: t.name, points: dense(t) ? [] : t.today, freq: dense(t) ? S.describe(t.schedule) : '', task: t, notToday: !t.today.length });
    for (const s of sess) rows.push({ key: s.key, kind: 'session', name: s.name, points: s.at ? [s.at] : [], freq: s.at ? '' : s.label, sess: s });
    for (const b of builtins.filter(x => x.on)) rows.push({ key: 'builtin:' + b.id, kind: 'hub', name: b.name, points: b.today || [], freq: b.freq || '', builtin: b, notToday: !b.freq && !(b.today || []).length });
    const off = [...tasks.filter(x => !x.enabled).map(t => ({ key: t.id, name: t.name, rule: t.rule, task: t })), ...builtins.filter(x => !x.on).map(b => ({ key: 'builtin:' + b.id, name: b.name, rule: b.rule, builtin: b }))];
    const future = rows.reduce((n, r) => n + r.points.filter(p => p > now).length, 0);
    const steady = rows.filter(r => r.freq).length;
    const mineNext = tasks.filter(t => t.enabled && t.nextAt).sort((a, b) => a.nextAt - b.nextAt)[0];
    const allNext = rows.flatMap(r => r.points.filter(p => p > now).map(p => ({ p, name: r.name }))).sort((a, b) => a.p - b.p)[0];
    const need = tasks.filter(t => needsYou(t, now));
    return { now, rows, off, future, steady, mineNext, allNext, need, counts: { mine: tasks.filter(t => t.enabled).length, session: sess.length, hub: builtins.filter(b => b.on).length } };
  }

  // ---------- 画面 ----------
  function stateTag(t) {
    if (t.running || starting.has(t.id)) return '<span class="tp-tag tp-acc"><i class="tp-spin"></i>运行中…</span>';
    if (!t.enabled) return '<span class="tp-tag">已关</span>';
    if (t.lastRun?.state === 'waiting') return '<span class="tp-tag tp-warn">等会话空闲</span>';
    if (t.targetMissing) return '<span class="tp-tag tp-bad">会话不在了</span>';
    if (failedRecently(t, Date.now())) return `<span class="tp-tag tp-bad">${t.lastRun.state === 'missed' ? '上次错过' : '上次失败'}</span>`;
    if (t.lastRun) return '<span class="tp-tag tp-ok">正常</span>';
    return '<span class="tp-tag tp-acc">待运行</span>';
  }
  const runBtn = (t, primary) => (t.running || starting.has(t.id))
    ? '<button class="tp-btn" disabled><i class="tp-spin"></i>运行中…</button>'
    : `<button class="tp-btn${primary ? ' tp-pri' : ''}" data-tp="run" data-id="${esc(t.id)}">${failedRecently(t, Date.now()) ? '重试' : '立即运行'}</button>`;
  const sw = t => `<button class="tp-switch" role="switch" aria-checked="${!!t.enabled}" data-tp="toggle" data-id="${esc(t.id)}" title="${t.enabled ? '点击关闭' : '点击开启'}"></button>`;
  function target(t) {
    const a = t.action;
    if (a.type === 'send') return `唤醒会话「${esc(t.targetTitle || a.sessionTitle || a.sessionId.slice(0, 8))}」${t.targetMissing ? '<b class="tp-badtext">（这个会话已不在，请编辑换一个）</b>' : ''}`;
    if (a.type === 'create') return `新开 ${esc(a.kind)} 会话${a.model ? ' · ' + esc(a.model) : ''}${a.cwd ? ' · ' + esc(a.cwd) : ''}`;
    return `后台运行命令${a.cwd ? '（目录 ' + esc(a.cwd) + '）' : ''}`;
  }
  const lastText = t => t.lastRun ? `${S.whenText(t.lastRun.at, Date.now())} · ${esc(t.lastRun.note || (t.lastRun.ok ? '完成' : '失败'))}` : '还没运行过';

  function timeline(m) {
    const rows = m.rows, W = 1000, L = 210, RH = Math.max(26, Math.min(40, Math.floor(420 / Math.max(1, rows.length)))), H = 30 + RH * Math.max(1, rows.length);
    const x = h => L + (h / 24) * (W - L - 16);
    const hourOf = t => (t - S.dayStart(S.bjDay(m.now))) / 3600000;
    let svg = `<svg class="tp-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMinYMin meet" role="img" aria-label="今天的触发时刻">`;
    for (let h = 0; h <= 24; h += 3) svg += `<line x1="${x(h)}" y1="18" x2="${x(h)}" y2="${H}" class="tp-grid"/><text x="${x(h)}" y="12" class="tp-axis" text-anchor="middle">${String(h).padStart(2, '0')}:00</text>`;
    rows.forEach((r, i) => {
      const y = 32 + i * RH, on = sel === r.key;
      svg += `<g class="tp-row${on ? ' tp-on' : ''}" data-tp="pick" data-key="${esc(r.key)}"><rect x="0" y="${y - 12}" width="${W}" height="${RH - 2}" rx="6" class="tp-rowbg"/>`;
      svg += `<text x="10" y="${y + 4}" class="tp-rname tp-k-${r.kind}">${esc(r.name.length > 14 ? r.name.slice(0, 13) + '…' : r.name)}</text>`;
      if (r.freq) svg += `<line x1="${x(0)}" y1="${y}" x2="${x(24)}" y2="${y}" class="tp-dash tp-k-${r.kind}"/><text x="${x(24) - 2}" y="${y - 5}" class="tp-freq" text-anchor="end">${esc(r.freq)}</text>`;
      else if (r.notToday) svg += `<text x="${L + 6}" y="${y + 4}" class="tp-freq">今天不跑 · 下次 ${esc(r.task ? r.task.nextText : r.builtin?.rule || '')}</text>`;
      for (const p of r.points) {
        const past = p <= m.now, failed = past && r.task?.runs?.some(run => run.slot === p && run.ok === false);
        svg += `<circle cx="${x(hourOf(p))}" cy="${y}" r="5.5" class="tp-pt ${failed ? 'tp-pt-bad' : past ? 'tp-pt-past' : 'tp-pt-next tp-k-' + r.kind}"><title>${clock(p)} ${esc(r.name)}</title></circle>`;
      }
      svg += '</g>';
    });
    svg += `<line x1="${x(hourOf(m.now))}" y1="16" x2="${x(hourOf(m.now))}" y2="${H}" class="tp-now"/><text x="${x(hourOf(m.now))}" y="${H - 2}" class="tp-nowtext" text-anchor="middle"></text></svg>`;
    if (!rows.length) return '<div class="tp-empty">还没有任何定时。点右上角「＋ 新建定时」，或从模板开始。</div>';
    // 接下来：按时间排的最近几次触发，补在时间轴下面，一眼看到顺序。
    const next = rows.flatMap(r => r.points.filter(p => p > m.now).map(p => ({ p, r }))).sort((a, b) => a.p - b.p).slice(0, 8);
    const list = next.length ? `<div class="tp-next"><h4>接下来</h4><ol>${next.map(n => `<li data-tp="pick" data-key="${esc(n.r.key)}"><b>${clock(n.p)}</b><span class="tp-k-${n.r.kind}">${esc(n.r.name)}</span><small>${n.r.kind === 'mine' ? target(n.r.task).replace(/<[^>]+>/g, '') : n.r.kind === 'session' ? '会话自排' : 'Hub 自带'}</small></li>`).join('')}</ol></div>` : '<div class="tp-next"><h4>接下来</h4><p class="tp-muted">今天没有待触发的了。</p></div>';
    return svg + list;
  }

  function detail(m) {
    const row = m.rows.find(r => r.key === sel) || m.off.find(r => r.key === sel) || m.rows[0];
    if (!row) return '<div class="tp-empty">选中时间轴上的一行，这里显示它的详情。</div>';
    if (row.task) {
      const t = row.task;
      return `<div class="tp-dh"><h3>${esc(t.name)}</h3>${stateTag(t)}<span class="tp-sp"></span>${sw(t)}</div>
        <dl class="tp-kv"><dt>何时</dt><dd><b>${esc(t.rule)}</b> · 下次 ${esc(t.nextText)} <span class="tp-muted">（北京时间 UTC+8）</span></dd><dt>对谁</dt><dd>${target(t)}</dd>
        <dt>做什么</dt><dd class="tp-clip">${esc(t.action.type === 'command' ? t.action.command : t.action.text)}${t.action.confirmExternal ? '<span class="tp-tag tp-warn tp-inl">对外发送先给你确认</span>' : ''}</dd>
        <dt>上次</dt><dd class="${failedRecently(t, m.now) ? 'tp-badtext' : ''}">${lastText(t)}</dd></dl>
        <div class="tp-acts">${runBtn(t, true)}<button class="tp-btn" data-tp="edit" data-id="${esc(t.id)}">编辑</button>${t.lastRun?.sessionId || t.action.sessionId ? `<button class="tp-btn" data-tp="open" data-sid="${esc(t.lastRun?.sessionId || t.action.sessionId)}">打开会话</button>` : ''}<span class="tp-sp"></span><button class="tp-btn tp-ghost" data-tp="remove" data-id="${esc(t.id)}">删除</button></div>
        ${t.runs?.length ? `<div class="tp-runs">${t.runs.slice(0, 3).map(r => `<div><span>${esc(S.whenText(r.at, m.now))}${r.manual ? ' · 手动' : r.catchup ? ' · 补跑' : ''}</span><span class="${r.ok ? '' : 'tp-badtext'}">${esc(r.note || (r.ok ? '完成' : '失败'))}</span></div>`).join('')}</div>` : ''}`;
    }
    if (row.sess) return `<div class="tp-dh"><h3>${esc(row.name)}</h3><span class="tp-tag">会话自排</span></div>
      <dl class="tp-kv"><dt>何时</dt><dd>${row.sess.at ? esc(S.whenText(row.sess.at, m.now)) + ' 自动继续 <span class="tp-muted">（北京时间 UTC+8）</span>' : esc(row.sess.label)}</dd><dt>说明</dt><dd>会话里 AI 自己排的唤醒；关掉这个会话就没了。</dd></dl>
      <div class="tp-acts"><button class="tp-btn tp-pri" data-tp="open" data-sid="${esc(row.sess.sessionId)}">打开会话</button></div>`;
    const b = row.builtin;
    return `<div class="tp-dh"><h3>${esc(b.name)}</h3><span class="tp-tag${b.on ? ' tp-ok' : ''}">${b.on ? 'Hub 自带 · 开' : 'Hub 自带 · 关'}</span></div>
      <dl class="tp-kv"><dt>何时</dt><dd>${esc(b.rule)} <span class="tp-muted">（北京时间 UTC+8）</span></dd>${b.detail ? `<dt>明细</dt><dd>${esc(b.detail)}</dd>` : ''}<dt>说明</dt><dd>Hub 自带的定时，开关在各自的设置里（${hasHubPet ? '助理、记忆、桌宠' : '助理、记忆'}）。</dd></dl>`;
  }

  function render() {
    if (!isOpen()) return;
    const m = model();
    if (!sel || (!m.rows.some(r => r.key === sel) && !m.off.some(r => r.key === sel))) sel = m.need[0]?.id || m.rows[0]?.key || null;
    const today = S.bjDay(m.now);
    page.innerHTML = `<div class="tp-wrap">
      <header class="tp-head"><h1>定时</h1><span class="tp-sub">${esc(DAY_NAMES(today))} · 现在 ${clock(m.now)} · 北京时间（UTC+8）</span>
        ${state && !state.owner ? '<span class="tp-tag tp-warn" title="多开 Hub 时只有一个负责触发，避免重复">这个窗口只显示，到点由另一个 Hub 触发</span>' : ''}
        <span class="tp-sp"></span><button class="tp-btn tp-pri" data-tp="new">＋ 新建定时</button></header>
      <section class="tp-stats">
        <div class="tp-stat"><span>在跑的定时</span><b class="tp-accnum">${m.rows.length}</b><small>你配的 ${m.counts.mine} · 会话自排 ${m.counts.session} · Hub 自带 ${m.counts.hub}</small></div>
        <div class="tp-stat"><span>今天还要触发</span><b>${m.future} 次</b><small>${m.steady ? `另有 ${m.steady} 个持续轮询不计入` : '不含持续轮询'}</small></div>
        <div class="tp-stat"><span>你配的下一个</span><b class="tp-small">${m.mineNext ? esc(clock(m.mineNext.nextAt) + ' ' + m.mineNext.name) : '—'}</b><small>${m.mineNext ? esc(S.whenText(m.mineNext.nextAt, m.now)) + ' · ' : ''}全局下一个：${m.allNext ? esc(clock(m.allNext.p) + ' ' + m.allNext.name) : '今天没有了'}</small></div>
        <div class="tp-stat"><span>需要你</span><b class="${m.need.length ? 'tp-warnnum' : ''}">${m.need.length}</b><small>${m.need.length ? '失败、错过或会话不在了' : '一切正常'}</small></div>
      </section>
      <section class="tp-body">
        <div class="tp-card tp-tl"><h2>今天的触发时刻<small>按北京时间（UTC+8）计算 · 实心＝待触发，空心＝已过，红＝失败，虚线＝持续轮询，红竖线＝现在；点一行看详情</small></h2>${timeline(m)}</div>
        <div class="tp-side">
          ${m.need.length ? `<div class="tp-card"><h2>需要你</h2>${m.need.map(t => `<div class="tp-need" data-tp="pick" data-key="${esc(t.id)}"><div><b>${esc(t.name)}</b><small>${t.targetMissing ? '要唤醒的会话已不在，请编辑换一个' : lastText(t)}</small></div>${t.targetMissing ? `<button class="tp-btn" data-tp="edit" data-id="${esc(t.id)}">编辑</button>` : runBtn(t)}</div>`).join('')}</div>` : ''}
          <div class="tp-card tp-detail">${detail(m)}</div>
          ${m.off.length ? `<div class="tp-card tp-off"><h2>已关<small>${m.off.length} 个</small></h2><div class="tp-offlist">${m.off.map(o => `<button data-tp="pick" data-key="${esc(o.key)}" class="${sel === o.key ? 'tp-on' : ''}">${esc(o.name)}<small>${esc(o.rule)}</small></button>`).join('')}</div></div>` : ''}
        </div>
      </section></div>${edit ? editor() : ''}`;
  }

  // ---------- 新建 / 编辑 ----------
  function blank() { return { name: '', enabled: true, schedule: { kind: 'weekdays', times: ['08:30'], days: [1, 2, 3, 4, 5], everyMin: 60, from: '09:00', to: '21:00', date: S.dateOf(S.bjDay(Date.now()) + 1) }, action: { type: 'send', text: '', confirmExternal: false, kind: 'claude' } }; }
  function sessionOptions(cur) {
    const list = getSessions().filter(s => AI_KINDS.includes(String(s.kind || '').replace(/-resume$/, '')) && s.purpose !== 'hub-assistant');
    const opts = list.map(s => `<option value="${esc(s.id)}"${s.id === cur ? ' selected' : ''}>${esc((s.title || s.name || '未命名') + ' · ' + s.kind + (s.status === 'dormant' ? '（休眠，到点会自动恢复）' : ''))}</option>`);
    if (cur && !list.some(s => s.id === cur)) opts.unshift(`<option value="${esc(cur)}" selected>${esc(edit.action.sessionTitle || cur)}（已不在侧栏）</option>`);
    return `<option value="">选择一个会话…</option>${opts.join('')}`;
  }
  function preview() {
    try { const s = S.normalizeSchedule(edit.schedule); const n = S.nextAt(s, Date.now()); return `${S.describe(s)}（北京时间 UTC+8） · 下次 ${n ? S.whenText(n, Date.now()) : '没有了（一次性时间已过）'}`; }
    catch (e) { return e.message; }
  }
  function editor() {
    const s = edit.schedule, a = edit.action, seg = (name, items, cur) => `<div class="tp-seg">${items.map(([v, l]) => `<button type="button" data-tp="${name}" data-v="${v}" aria-pressed="${cur === v}">${l}</button>`).join('')}</div>`;
    const when = s.kind === 'interval'
      ? `<label>每隔<select data-f="everyMin">${[10, 15, 30, 60, 120, 180, 240].map(v => `<option value="${v}"${+s.everyMin === v ? ' selected' : ''}>${v < 60 ? v + ' 分钟' : v / 60 + ' 小时'}</option>`).join('')}</select></label><label>从<input data-f="from" value="${esc(s.from)}" placeholder="09:00"></label><label>到<input data-f="to" value="${esc(s.to)}" placeholder="21:00"></label>`
      : `<label>时间（北京时间 UTC+8）<input data-f="times" value="${esc((s.times || []).join('、'))}" placeholder="08:30，多个用顿号隔开"></label>${s.kind === 'once' ? `<label>日期<input data-f="date" type="date" value="${esc(s.date)}"></label>` : ''}`;
    const days = s.kind === 'weekly' || s.kind === 'interval' ? `<div class="tp-days">${WEEK.map((w, i) => `<button type="button" data-tp="day" data-v="${i + 1}" aria-pressed="${(s.days || []).includes(i + 1)}">${w}</button>`).join('')}</div>` : '';
    const what = a.type === 'send' ? `<label class="tp-wide">唤醒哪个会话<select data-f="sessionId">${sessionOptions(a.sessionId)}</select></label>`
      : a.type === 'create' ? `<label>后端<select data-f="kind">${['claude', 'codex', 'gemini', 'kimi'].map(k => `<option${a.kind === k ? ' selected' : ''}>${k}</option>`).join('')}</select></label><label>模型（可空）<input data-f="model" value="${esc(a.model || '')}" placeholder="按 Hub 默认"></label><label class="tp-wide">工作目录（可空）<input data-f="cwd" value="${esc(a.cwd || '')}" placeholder="留空＝按 Hub 默认目录"></label>`
      : `<label class="tp-wide">命令（后台隐藏运行，不弹窗；退出码 0 算成功）<textarea data-f="command" rows="3" placeholder="python D:\\scripts\\daily.py">${esc(a.command || '')}</textarea></label><label class="tp-wide">工作目录（可空）<input data-f="cwd" value="${esc(a.cwd || '')}"></label>`;
    return `<div class="tp-mask"><div class="tp-dialog" role="dialog" aria-modal="true" aria-label="${edit.id ? '编辑定时' : '新建定时'}">
      <div class="tp-dh"><h3>${edit.id ? '编辑定时' : '新建定时'}</h3><span class="tp-sp"></span>${edit.id ? '' : `<span class="tp-tpls">模板：${TEMPLATES.map((t, i) => `<button type="button" data-tp="tpl" data-v="${i}">${esc(t.label)}</button>`).join('')}</span>`}</div>
      <label class="tp-wide">名称<input data-f="name" value="${esc(edit.name)}" placeholder="例如：早上唤醒分身" maxlength="40"></label>
      <div class="tp-group"><span class="tp-gl">何时（北京时间 UTC+8）</span>${seg('rule', RULES, s.kind)}</div>
      <div class="tp-row2">${when}</div>${days}
      <div class="tp-group"><span class="tp-gl">做什么</span>${seg('act', ACTS, a.type)}</div>
      <div class="tp-row2">${what}</div>
      ${a.type === 'command' ? '' : `<label class="tp-wide">到点发给它的话<textarea data-f="text" rows="4" placeholder="写清到点要它做的事">${esc(a.text || '')}</textarea></label>
      <label class="tp-check"><input type="checkbox" data-f="confirmExternal"${a.confirmExternal ? ' checked' : ''}>涉及对外发送（回 issue、发群消息）时只起草，等我确认再发</label>`}
      <div class="tp-foot"><span class="${editError ? 'tp-badtext' : 'tp-muted'}">${esc(editError || preview())}</span><span class="tp-sp"></span>
        <button class="tp-btn" data-tp="cancel">取消</button><button class="tp-btn tp-pri" data-tp="save"${saving ? ' disabled' : ''}>${saving ? '保存中…' : '保存'}</button></div>
    </div></div>`;
  }
  function readForm() {
    if (!edit || !page) return;
    page.querySelectorAll('.tp-dialog [data-f]').forEach(el => {
      const f = el.dataset.f, v = el.type === 'checkbox' ? el.checked : el.value;
      if (f === 'name') edit.name = v;
      else if (f === 'times') edit.schedule.times = String(v).split(/[、,，\s]+/).filter(Boolean);
      else if (['everyMin', 'from', 'to', 'date'].includes(f)) edit.schedule[f] = f === 'everyMin' ? +v : v;
      else { edit.action[f] = v; if (f === 'sessionId') edit.action.sessionTitle = el.selectedOptions?.[0]?.textContent?.replace(/ · [^·]+$/, '') || ''; }
    });
  }
  function payload() {
    const { schedule: s, action: a } = edit;
    const schedule = { kind: s.kind, ...(s.kind === 'interval' ? { everyMin: s.everyMin, from: s.from, to: s.to, days: s.days } : { times: s.times }), ...(s.kind === 'weekly' ? { days: s.days } : {}), ...(s.kind === 'once' ? { date: s.date } : {}) };
    const action = a.type === 'command' ? { type: 'command', command: a.command, cwd: a.cwd } : a.type === 'create' ? { type: 'create', text: a.text, kind: a.kind, model: a.model, cwd: a.cwd, confirmExternal: !!a.confirmExternal } : { type: 'send', text: a.text, sessionId: a.sessionId, sessionTitle: a.sessionTitle, confirmExternal: !!a.confirmExternal };
    return { id: edit.id, name: edit.name, enabled: edit.enabled, schedule, action };
  }

  // ---------- 交互 ----------
  const invoke = async (ch, ...args) => { const r = await ipcRenderer.invoke(ch, ...args); if (!r?.ok) throw Error(r?.error || '操作失败'); return r; };
  async function load() { try { state = (await invoke('timer-tasks:state')).state; } catch (e) { showMessage('定时读取失败：' + e.message); } render(); }
  async function onClick(e) {
    const b = e.target.closest('[data-tp]'); if (!b) return;
    const act = b.dataset.tp, id = b.dataset.id;
    if (act === 'pick') { sel = b.dataset.key; render(); return; }
    if (act === 'new') { edit = blank(); editError = ''; render(); return; }
    if (act === 'edit') { const t = state.tasks.find(x => x.id === id); if (!t) return; edit = JSON.parse(JSON.stringify({ ...blank(), id: t.id, name: t.name, enabled: t.enabled, schedule: { ...blank().schedule, ...t.schedule }, action: { ...blank().action, ...t.action } })); editError = ''; render(); return; }
    if (act === 'open') { closePage(); openSession(b.dataset.sid); return; }
    if (edit && ['rule', 'act', 'day', 'tpl', 'cancel', 'save'].includes(act)) {
      readForm();
      if (act === 'rule') { edit.schedule.kind = b.dataset.v; if (b.dataset.v === 'weekly' && !(edit.schedule.days || []).length) edit.schedule.days = [1]; }
      if (act === 'act') edit.action.type = b.dataset.v;
      if (act === 'day') { const d = +b.dataset.v, ds = new Set(edit.schedule.days || []); ds.has(d) ? ds.delete(d) : ds.add(d); edit.schedule.days = [...ds].sort(); }
      if (act === 'tpl') { const t = TEMPLATES[+b.dataset.v]; edit.name = t.name; edit.schedule = { ...blank().schedule, ...t.schedule }; edit.action = { ...blank().action, ...edit.action, ...t.action }; }
      if (act === 'cancel') { edit = null; render(); return; }
      if (act === 'save') {
        saving = true; editError = ''; render();
        try { const r = await invoke('timer-tasks:save', payload()); sel = r.task.id; edit = null; showMessage(`已保存「${r.task.name}」`); }
        catch (err) { editError = err.message; }
        saving = false; await load(); return;
      }
      editError = ''; render(); return;
    }
    if (act === 'run') {
      starting.add(id); render();
      try { await invoke('timer-tasks:run-now', id); } catch (err) { showMessage(err.message); }
      setTimeout(() => { starting.delete(id); if (!edit) render(); }, 1500);
      return;
    }
    if (act === 'toggle') { const t = state.tasks.find(x => x.id === id); try { await invoke('timer-tasks:enable', id, !t.enabled); } catch (err) { showMessage(err.message); } await load(); return; }
    if (act === 'remove') {
      const t = state.tasks.find(x => x.id === id);
      if (!window.confirm(`删除定时「${t?.name || ''}」？运行记录会保留。`)) return;
      try { await invoke('timer-tasks:remove', id); sel = null; } catch (err) { showMessage(err.message); }
      await load();
    }
  }
  function place() {
    if (!isOpen()) return;
    const rail = document.getElementById('scene-rail'), bar = document.getElementById('app-toolbar'), footer = document.getElementById('hub-system-footer');
    const left = rail && rail.offsetParent !== null ? rail.getBoundingClientRect().right : 0;
    Object.assign(page.style, { left: left + 'px', top: (bar ? bar.getBoundingClientRect().bottom : 44) + 'px', bottom: Math.max(0, footer ? footer.getBoundingClientRect().height : 0) + 'px' });
  }
  function syncEditorPreview() {
    if (!edit || !page) return;
    readForm();
    const footHint = page.querySelector('.tp-dialog .tp-foot > span:first-child');
    if (footHint && !editError) {
      footHint.className = 'tp-muted';
      footHint.textContent = preview();
    }
  }
  function build() {
    if (page) return;
    page = document.createElement('section');
    page.id = 'timer-page'; page.className = 'timer-page'; page.hidden = true; page.setAttribute('aria-label', '定时');
    document.body.appendChild(page);
    page.addEventListener('click', e => { void onClick(e).catch(err => showMessage(err.message)); });
    page.addEventListener('input', e => { if (e.target?.closest?.('.tp-dialog')) syncEditorPreview(); });
    page.addEventListener('change', e => { if (e.target?.closest?.('.tp-dialog')) syncEditorPreview(); });
    page.addEventListener('keydown', e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && edit) {
        e.preventDefault();
        e.stopPropagation();
        edit = null;
        render();
      }
    });
  }
  async function openPage() {
    build(); closeOtherPanels();
    const hidePages = ['__assistantHide', '__wirelessHide', '__squadLinkHide', '__cloudHide', '__teamHide', '__webSessionHide', '__webRoundtableHide', '__companyAssistantHide', '__companyMeetingHide', '__companyForumHide', '__rulesHide', '__writingHide', '__xresearchHide', '__xresearchHide', '__studyHide', '__ranHide', '__profileHide', '__remoteHide', '__connHide'];
    for (const name of hidePages) { try { window[name]?.(); } catch {} }
    page.hidden = false; document.body.classList.add('timer-page-open'); nav()?.classList.add('active');
    for (const other of document.querySelectorAll('#scene-rail .btn-shell-nav.active')) if (other !== nav()) other.classList.remove('active');
    place(); render();
    await load();
    clearInterval(tick); tick = setInterval(() => { if (!edit) void load(); }, 30000);
  }
  function closePage() {
    if (!isOpen()) return;
    page.hidden = true; edit = null; document.body.classList.remove('timer-page-open'); nav()?.classList.remove('active');
    clearInterval(tick); tick = null;
  }
  ipcRenderer.on('timer-tasks:changed', (_e, next) => { if (next) state = next; if (isOpen() && !edit) render(); });
  nav()?.addEventListener('click', () => { void openPage().catch(e => showMessage(e.message)); });
  document.addEventListener('click', e => { if (isOpen() && e.target.closest?.('#scene-rail button:not(#btn-timer):not(#btn-theme):not(#btn-options):not(#rail-pin):not(.rail-group-trigger)')) closePage(); }, true);
  window.addEventListener('resize', () => { if (isOpen()) place(); });
  return { open: openPage, close: closePage, isOpen };
}

module.exports = { createTimerPage };
