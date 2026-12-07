'use strict';
//
//   phone   —— 手机 App 主动发来的消息（文字、语音、开始录音的 voice_prepare、看会话、任务操作等；回执、hello、口播/视频分块拉取不算）
//   panel   —— 电脑上打开助理面板 / 前台、在前台会话里亲手发话、「交给助理」
// 判据只看时刻，不发请求、不读文件；最近时刻每分钟最多落盘一次（Hub 重启后仍认得「刚用过」，启动时才决定要不要预热）。
const SOURCES = ['phone', 'glasses', 'panel'];
const ACTIVE_MS = 30 * 60_000;
const PERSIST_MS = 60_000;
const STORE_KEY = 'usageSignal';

class UsageSignal {
  constructor({ store = null, now = () => Date.now() } = {}) {
    this.store = store; this.now = now; this.listeners = new Set();
    let saved = null;
    try { saved = store?.get?.(STORE_KEY) || null; } catch { saved = null; }
    this.last = {};
    for (const s of SOURCES) this.last[s] = Number(saved?.[s]) || 0;
    this.savedAt = 0;
  }
  // 记一次使用；返回本次是否「从闲置变成在用」（之前 activeMs 内没有任何入口被用过），调用方据此立即拉起要服务的东西。
  touch(source, at = this.now()) {
    if (!SOURCES.includes(source)) return false;
    const wasActive = this.active(null, ACTIVE_MS, at);
    const wasSourceActive = this.active([source], ACTIVE_MS, at);
    this.last[source] = Math.max(this.last[source] || 0, at);
    if (this.store && at - this.savedAt >= PERSIST_MS) {
      this.savedAt = at;
      try { this.store.set(STORE_KEY, { ...this.last }); } catch {}
    }
    for (const fn of this.listeners) { try { fn({ source, at, wasActive, wasSourceActive }); } catch (error) { console.warn('[assistant] usage listener', error?.message || error); } }
    return !wasActive;
  }
  lastAt(sources = SOURCES) { return Math.max(0, ...(sources || SOURCES).map(s => this.last[s] || 0)); }
  active(sources = null, windowMs = ACTIVE_MS, at = this.now()) { const t = this.lastAt(sources || SOURCES); return t > 0 && at - t < windowMs; }
  onTouch(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
}

module.exports = { UsageSignal, SOURCES, ACTIVE_MS };
