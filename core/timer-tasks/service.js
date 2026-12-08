'use strict';
// 定时任务（2026-12-02 「定时」Tab）：到点给已有会话发话、新开会话或在后台跑一条命令。
// - 存在 Hub 数据目录 timer-tasks/：tasks.json（任务与下次时间）+ runs.jsonl（运行记录，保留最近 300 条）。
// - 多开 Hub 时只有「定时任务负责人」（core/hub-assistant/timer-owner.js）触发，别的 Hub 只显示。
// - Hub 没开机错过的点：6 小时内的开机后补跑一次，更早的记一条「错过」，不连环补跑。
// - 目标会话正在忙：每 3 分钟再试，60 分钟内一直忙就记失败并写清原因。
// 界面形态：今日时间轴。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const S = require('./schedule');

const TICK_MS = 30 * 1000;
const CATCHUP_MS = 6 * 3600000;
const RETRY_MS = 3 * 60000;
const BUSY_GIVEUP_MS = 60 * 60000;
const COMMAND_TIMEOUT_MS = 15 * 60000;
const MAX_RUNS = 300;
const FIRING_STALE_MS = 20 * 60000;
const ACTIONS = ['send', 'create', 'command'];
const CONFIRM_LINE = '本次如涉及对外发送（回复 issue、发群消息、发邮件等），只起草、不发送：把草稿列出来，等我确认后再发。';

const oneLine = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

function normalizeAction(raw = {}) {
  const type = ACTIONS.includes(raw.type) ? raw.type : null;
  if (!type) throw Error('请选择做什么：发给已有会话 / 新开会话 / 运行命令');
  const a = { type, confirmExternal: raw.confirmExternal === true };
  if (type === 'command') {
    a.command = String(raw.command || '').trim();
    if (!a.command) throw Error('请填要运行的命令');
    if (a.command.length > 4000) throw Error('命令太长（上限 4000 字）');
    if (raw.cwd) a.cwd = String(raw.cwd).trim();
    return a;
  }
  a.text = String(raw.text || '').trim();
  if (a.text.length < 2) throw Error('请写清到点要发给它的话');
  if (a.text.length > 20000) throw Error('内容太长（上限 2 万字）');
  if (type === 'send') {
    a.sessionId = String(raw.sessionId || '').trim();
    if (!a.sessionId) throw Error('请选择要唤醒的会话');
    if (raw.sessionTitle) a.sessionTitle = oneLine(raw.sessionTitle, 60);
  } else {
    a.kind = String(raw.kind || 'claude').trim();
    for (const k of ['model', 'account', 'cwd']) if (raw[k]) a[k] = String(raw[k]).trim();
  }
  return a;
}

class TimerTaskService {
  constructor({ dataDir, owns = () => true, sendToSession, createSession, runCommand = defaultRunCommand, getSession = () => null,
    builtins = () => [], publish = () => {}, now = Date.now, logger = console, tickMs = TICK_MS }) {
    this.dir = path.join(dataDir, 'timer-tasks');
    this.file = path.join(this.dir, 'tasks.json');
    this.runsFile = path.join(this.dir, 'runs.jsonl');
    Object.assign(this, { owns, sendToSession, createSession, runCommand, getSession, builtins, publish, now, logger, tickMs });
    this.running = new Set();
    this.timer = null;
  }

  // ---------- 存取 ----------
  load() {
    try { const j = JSON.parse(fs.readFileSync(this.file, 'utf8')); return Array.isArray(j.tasks) ? j.tasks : []; }
    catch { return []; }
  }
  save(tasks) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }
  runs(limit = MAX_RUNS) {
    try {
      return fs.readFileSync(this.runsFile, 'utf8').split('\n').filter(Boolean).slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }
  addRun(run) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.runsFile, JSON.stringify(run) + '\n', 'utf8');
    const all = this.runs(MAX_RUNS + 100);
    if (all.length > MAX_RUNS + 50) fs.writeFileSync(this.runsFile, all.slice(-MAX_RUNS).map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  update(id, fn) {
    const tasks = this.load(), t = tasks.find(x => x.id === id);
    if (!t) throw Error('这个定时任务已不存在');
    fn(t); t.updatedAt = this.now(); this.save(tasks); return t;
  }

  // ---------- 给界面的状态 ----------
  state() {
    const now = this.now(), runs = this.runs();
    const tasks = this.load().map(t => {
      const own = runs.filter(r => r.taskId === t.id).slice(-5).reverse();
      const target = t.action.type === 'send' ? this.getSession(t.action.sessionId) : null;
      return { ...t, rule: S.describe(t.schedule), nextText: t.enabled ? S.whenText(t.nextAt, now) : '已关', runs: own, running: this.running.has(t.id),
        targetTitle: target?.title || t.action.sessionTitle || null, targetMissing: t.action.type === 'send' && !target,
        today: S.slotsOfDay(t.schedule, S.bjDay(now)) };
    });
    let builtins = [];
    try { builtins = this.builtins(now) || []; } catch (error) { this.logger.warn?.('[timer-tasks] builtins', error.message); }
    return { now, owner: this.isOwner(), tasks, builtins };
  }
  isOwner() { try { return !!this.owns(); } catch { return false; } }
  isAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
  changed() { try { this.publish(this.state()); } catch (error) { this.logger.warn?.('[timer-tasks] publish', error.message); } }

  // ---------- 增删改 ----------
  saveTask(input = {}) {
    const name = oneLine(input.name, 40);
    if (!name) throw Error('请给定时任务起个名字');
    const schedule = S.normalizeSchedule(input.schedule);
    const action = normalizeAction(input.action);
    const tasks = this.load(), now = this.now();
    let t = input.id ? tasks.find(x => x.id === input.id) : null;
    if (input.id && !t) throw Error('这个定时任务已不存在');
    if (!t) { t = { id: 'tt-' + crypto.randomUUID().slice(0, 8), createdAt: now, enabled: true }; tasks.push(t); }
    Object.assign(t, { name, schedule, action, updatedAt: now, nextAt: S.nextAt(schedule, now) });
    if (input.enabled !== undefined) t.enabled = input.enabled !== false;
    delete t.pending;
    this.save(tasks); this.changed();
    return t;
  }
  remove(id) {
    const tasks = this.load(), next = tasks.filter(t => t.id !== id);
    if (next.length === tasks.length) throw Error('这个定时任务已不存在');
    this.save(next); this.changed(); return true;
  }
  setEnabled(id, enabled) {
    const t = this.update(id, x => { x.enabled = !!enabled; x.nextAt = S.nextAt(x.schedule, this.now()); if (!enabled) delete x.pending; });
    this.changed(); return t;
  }

  // ---------- 调度 ----------
  start() {
    if (this.timer) return;
    const run = () => { void this.tick().catch(e => this.logger.warn?.('[timer-tasks] tick', e.message)); };
    this.timer = setInterval(run, this.tickMs); this.timer.unref?.();
    this.kick = setTimeout(run, 5000); this.kick.unref?.();
  }
  stop() { clearInterval(this.timer); clearTimeout(this.kick); this.timer = null; }

  // 每拍：同步挑出到点的任务并各自启动（互不等待，慢命令不拖别人），返回全部执行结果供测试等待。
  // 同一任务正在跑（running）就不再启动，下一拍再看。
  async tick() {
    if (this.ticking) return [];
    this.ticking = true;
    let jobs = [];
    try { jobs = this.collectDue().map(d => this.fire(d.id, d).catch(e => this.logger.warn?.('[timer-tasks] fire', e.message))); }
    finally { this.ticking = false; }
    return Promise.allSettled(jobs);
  }
  // [from, now] 之间的全部触发点（from 本身是一个触发点），最多 2000 个。
  slotsSince(schedule, from, now) {
    const out = [];
    for (let t = from; t != null && t <= now && out.length < 2000; t = S.nextAt(schedule, t)) out.push(t);
    return out;
  }
  collectDue() {
    if (!this.isOwner()) return [];
    const now = this.now(), due = [], tasks = this.load();
    let dirty = false;
    const missed = (t, slots, why) => {
      const last = slots[slots.length - 1];
      const note = slots.length === 1 ? `错过 ${S.whenText(last, now)}（${why}）` : `错过 ${slots.length} 次（${S.whenText(slots[0], now)} 到 ${S.whenText(last, now)}，${why}）`;
      this.addRun({ taskId: t.id, name: t.name, slot: last, at: now, ok: false, state: 'missed', note });
      t.lastRun = { at: now, slot: last, ok: false, state: 'missed', note };
    };
    for (const t of tasks) {
      if (!t.enabled || this.running.has(t.id)) continue;
      // 上次执行到一半：别的 Hub 还活着且 20 分钟内就让它跑完；执行它的进程已退出（或标记过期）就把那一次补回来。
      if (t.firing) {
        const f = t.firing, mine = f.pid === process.pid, fresh = now - f.at < FIRING_STALE_MS;
        if (!mine && fresh && this.isAlive(f.pid)) continue;
        delete t.firing; dirty = true;
        const done = t.lastRun && t.lastRun.slot >= f.slot && t.lastRun.state !== 'waiting';
        if (!done && !t.pending) {
          if (now - f.slot <= CATCHUP_MS) { due.push({ id: t.id, slot: f.slot, catchup: true }); continue; }
          this.addRun({ taskId: t.id, name: t.name, slot: f.slot, at: now, ok: false, state: 'missed', note: `${S.whenText(f.slot, now)} 那次执行到一半 Hub 退出了，已超过补跑时限` });
        }
      }
      if (!t.nextAt) {
        const n = S.nextAt(t.schedule, now);
        if (n) t.nextAt = n; else if (t.schedule.kind === 'once') t.enabled = false;
        dirty = true; continue;
      }
      const slots = t.nextAt <= now ? this.slotsSince(t.schedule, t.nextAt, now) : [];
      if (slots.length) { t.nextAt = S.nextAt(t.schedule, now); dirty = true; }
      // 上一个点还在等会话空闲：新到的点跳过并记下，到重试时间再处理那一次。
      if (t.pending) {
        if (slots.length) missed(t, slots, '上一次还在等会话空闲');
        if (t.pending.nextTry <= now) due.push({ id: t.id, slot: t.pending.slot, retry: true });
        continue;
      }
      if (!slots.length) continue;
      // 只认最近一个点：间隔类晚于一个间隔、整点类晚于 6 小时就不补跑；更早的点一并记错过。
      const latest = slots[slots.length - 1];
      const window = t.schedule.kind === 'interval' ? Math.max(t.schedule.everyMin * 60000, 2 * this.tickMs) : CATCHUP_MS;
      const late = now - latest > window;
      const skipped = late ? slots : slots.slice(0, -1);
      if (skipped.length) missed(t, skipped, 'Hub 没开');
      if (!late) due.push({ id: t.id, slot: latest, catchup: now - latest > 2 * this.tickMs });
      else if (t.schedule.kind === 'once') t.enabled = false;
    }
    if (dirty || due.length) { this.save(tasks); this.changed(); }
    return due;
  }

  // 立即运行（界面按钮）：不改下次时间、不动在等的重试，单独记一条。
  async runNow(id) {
    if (this.running.has(id)) throw Error('这个任务正在运行');
    return this.fire(id, { slot: this.now(), manual: true });
  }

  composeText(t, slot, { manual, catchup } = {}) {
    const head = `【定时任务「${t.name}」· ${S.whenText(slot, this.now())}${manual ? ' · 手动立即运行' : catchup ? ' · Hub 刚开机补跑' : ''}】`;
    return [head, '', t.action.text, ...(t.action.confirmExternal ? ['', CONFIRM_LINE] : [])].join('\n');
  }

  async fire(id, { slot, manual = false, catchup = false, retry = false } = {}) {
    if (this.running.has(id)) return { ok: false, state: 'skipped', note: '正在运行' };
    const t = this.load().find(x => x.id === id);
    if (!t) return { ok: false, state: 'skipped', note: '这个定时任务已不存在' };
    // 挑出到点后、真正执行前被关掉的，不再执行（立即运行除外）。
    if (!manual && !t.enabled) return { ok: false, state: 'skipped', note: '已关闭' };
    this.running.add(id);
    if (!manual) { try { this.update(id, x => { x.firing = { slot, pid: process.pid, at: this.now() }; }); } catch {} }
    try {
      this.changed();
      const startedAt = this.now();
      // 同一个触发点用同一个编号：重试不会重复送达（execute 按编号去重）。
      const requestId = `timer-${t.id}-${manual ? 'm' + startedAt : slot}`;
      let run;
      try {
        let r;
        if (t.action.type === 'send') r = await this.sendToSession(t.action.sessionId, this.composeText(t, slot, { manual, catchup }), requestId, t);
        else if (t.action.type === 'create') r = await this.createSession(t.action, this.composeText(t, slot, { manual, catchup }), requestId, t);
        else r = await this.runCommand(t.action, { timeoutMs: COMMAND_TIMEOUT_MS });
        run = { ok: r?.ok !== false, state: r?.state || (r?.ok === false ? 'failed' : 'sent'), note: oneLine(r?.note || r?.error || '', 300), sessionId: r?.sessionId || null };
      } catch (error) {
        const busy = error?.code === 'target-busy' || /正在运行或等待输入|仍在运行/.test(String(error?.message));
        const first = (retry && t.pending?.firstAt) || startedAt;
        if (busy && !manual && this.now() - first < BUSY_GIVEUP_MS) {
          const note = '目标会话正在忙，3 分钟后再试';
          this.update(id, x => { delete x.firing; x.pending = { slot, firstAt: first, tries: (x.pending?.tries || 0) + 1, nextTry: this.now() + RETRY_MS }; x.lastRun = { at: this.now(), slot, ok: true, state: 'waiting', note }; });
          return { ok: true, state: 'waiting', note };
        }
        const busyNote = manual ? '目标会话正在忙，这次没发出；等它空闲再点立即运行' : '目标会话一直在忙（等了 60 分钟），这次没发出';
        run = { ok: false, state: 'failed', note: oneLine(busy ? busyNote : (error?.message || String(error)), 300) };
      }
      const finishedAt = this.now();
      const record = { taskId: t.id, name: t.name, slot, at: finishedAt, ms: finishedAt - startedAt, manual, catchup, ...run };
      try {
        this.addRun(record);
        this.update(id, x => { if (!manual) { delete x.pending; delete x.firing; } x.lastRun = { at: finishedAt, slot, ok: run.ok, state: run.state, note: run.note, manual }; if (x.schedule.kind === 'once' && !manual) x.enabled = false; });
      } catch (error) { this.logger.warn?.('[timer-tasks] record', error.message); }
      return record;
    } finally {
      this.running.delete(id);
      this.changed();
    }
  }
}

// 后台隐藏运行一条命令（不弹窗）：退出码 0 算成功，带回最后 600 字输出。
function defaultRunCommand(action, { timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  const { spawn } = require('node:child_process');
  return new Promise(resolve => {
    let out = '', done = false;
    if (action.cwd && !fs.existsSync(action.cwd)) return resolve({ ok: false, state: 'failed', note: `工作目录不存在：${action.cwd}` });
    // macOS：定时任务命令走登录 shell /bin/zsh -lc（与终端一致，PATH/别名跟用户在终端里跑命令一致）；
    // Windows 保持 shell:true（cmd.exe）。其余 POSIX 平台沿用 shell:true（/bin/sh -c）。
    const child = process.platform === 'darwin'
      ? spawn('/bin/zsh', ['-lc', action.command], { windowsHide: true, cwd: action.cwd || undefined, env: process.env })
      : spawn(action.command, { shell: true, windowsHide: true, cwd: action.cwd || undefined, env: process.env });
    // shell:true 时 child 是 cmd.exe；超时要连子孙进程一起结束。
    const killTree = () => { try { if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill(); } catch {} };
    const keep = b => { out = (out + b.toString('utf8')).slice(-4000); };
    child.stdout?.on('data', keep); child.stderr?.on('data', keep);
    const timer = setTimeout(() => { if (done) return; done = true; killTree(); resolve({ ok: false, state: 'failed', note: `超过 ${Math.round(timeoutMs / 60000)} 分钟没跑完，已停止` }); }, timeoutMs);
    child.on('error', error => { if (done) return; done = true; clearTimeout(timer); resolve({ ok: false, state: 'failed', note: '启动失败：' + error.message }); });
    child.on('close', code => {
      if (done) return; done = true; clearTimeout(timer);
      const tail = out.trim().split('\n').slice(-6).join(' / ').slice(-600);
      resolve(code === 0 ? { ok: true, state: 'done', note: tail || '已完成' } : { ok: false, state: 'failed', note: `退出码 ${code}${tail ? '：' + tail : ''}` });
    });
  });
}

module.exports = { TimerTaskService, normalizeAction, defaultRunCommand, CONFIRM_LINE, CATCHUP_MS, RETRY_MS, BUSY_GIVEUP_MS };
