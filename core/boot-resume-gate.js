'use strict';
// 组队负责人/成员的重启拉起、后台任务自动续跑、「重启并续作」的会话恢复——先在这里排队，不再一开机就一起拉起一堆 CLI。
//   - 不操作 → 启动满 delayMs（默认 10 分钟）自动放行，兼顾夜里无人值守的重启。
// 起因：12-02 15:45 重启后 3 分钟内后台拉起 10 多个 Claude CLI，电脑和 Hub 都卡住，远程操作几乎不能用。

const DEFAULT_DELAY_MS = 10 * 60_000;

class BootResumeGate {
  constructor({ delayMs = DEFAULT_DELAY_MS, now = Date.now, onChange = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.now = now; this.onChange = onChange; this.setTimer = setTimer; this.clearTimer = clearTimer;
    this.bootAt = now();
    this.delayMs = Math.max(0, Number(delayMs) || 0);
    this.deadline = this.bootAt + this.delayMs;
    this.state = this.delayMs > 0 ? 'pending' : 'open';
    this.decidedBy = this.state === 'open' ? 'no-delay' : null;
    this.decidedAt = this.state === 'open' ? this.bootAt : 0;
    this.sources = new Map(); // source -> [{ id, title, reason }]
    this.waiters = [];
    this.timer = null;
    if (this.state === 'pending') {
      this.timer = this.setTimer(() => this.decide('resume', 'timeout'), this.delayMs);
      this.timer?.unref?.();
    }
  }

  isOpen() { return this.state === 'open'; }
  isCancelled() { return this.state === 'cancelled'; }
  isPending() { return this.state === 'pending'; }
  // 这条消息、这次动作是不是重启前遗留下来的（重启之后才产生的不归闸门管）。
  isLegacy(at) { return !(Number(at) > this.bootAt); }

  // 各来源报上「放行后要接着干的会话」，界面据此列清单。同一来源再报一次就整体替换。
  register(source, items = []) {
    const rows = (Array.isArray(items) ? items : []).filter(r => r && r.id).map(r => ({ id: String(r.id), title: String(r.title || '未命名会话').slice(0, 80), reason: String(r.reason || '').slice(0, 80) }));
    if (rows.length) this.sources.set(source, rows); else this.sources.delete(source);
    this.emit();
    return this.state;
  }
  unregister(source) { if (this.sources.delete(source)) this.emit(); }

  wait() {
    if (this.state === 'open') return Promise.resolve(true);
    if (this.state === 'cancelled') return Promise.resolve(false);
    return new Promise(resolve => this.waiters.push(resolve));
  }

  decide(action, by = 'user') {
    if (this.state !== 'pending') return this.snapshot();
    if (action !== 'resume' && action !== 'cancel') throw new Error('未知操作');
    this.state = action === 'resume' ? 'open' : 'cancelled';
    this.decidedBy = by; this.decidedAt = this.now();
    this.clearTimer(this.timer); this.timer = null;
    const ok = this.state === 'open', waiters = this.waiters.splice(0);
    for (const resolve of waiters) { try { resolve(ok); } catch {} }
    this.emit();
    return this.snapshot();
  }

  items() {
    const seen = new Map();
    for (const [source, rows] of this.sources) for (const row of rows) {
      const old = seen.get(row.id);
      if (old) { if (row.reason && !old.reasons.includes(row.reason)) old.reasons.push(row.reason); continue; }
      seen.set(row.id, { id: row.id, title: row.title, source, reasons: row.reason ? [row.reason] : [] });
    }
    return [...seen.values()].map(({ reasons, ...rest }) => ({ ...rest, reason: reasons.join('；') }));
  }

  snapshot() {
    return { state: this.state, bootAt: this.bootAt, deadline: this.deadline, delayMs: this.delayMs, now: this.now(),
      decidedBy: this.decidedBy, decidedAt: this.decidedAt, items: this.items() };
  }
  emit() { try { this.onChange(this.snapshot()); } catch {} }
  dispose() { this.clearTimer(this.timer); this.timer = null; }
}

// 环境变量 HUB_BOOT_RESUME_GATE_MS 覆盖等待时长（毫秒；0 = 不等，直接放行，隔离测试用）。
function gateDelayFromEnv(env = process.env, fallback = DEFAULT_DELAY_MS) {
  const raw = env.HUB_BOOT_RESUME_GATE_MS;
  return /^\d+$/.test(String(raw || '')) ? Number(raw) : fallback;
}

module.exports = { BootResumeGate, DEFAULT_DELAY_MS, gateDelayFromEnv };
