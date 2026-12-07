'use strict';
// 主动告警：会话健康、远端监督等异常汇总成短消息，按认领表送给该管这件事的人（2026-11-18 订阅直通）。
//
// 去向由调用方注入的 route(item) 决定（health-wiring.js 按 claims.ownerOf 判）：
//   - session：直接送进某个会话（组队成员的负责人、提交远端作业的会话），走 sendToSession；送不进（会话没了）退回前台；
// 防刷屏：
//   - 合并：同一类（category）、同一去向的告警在 mergeMs（默认 2 分钟）窗口内攒成一条发；
//   - 限频：同一个 key 在 repeatMs（默认 30 分钟）内只发一次，期间重复的只计数，下次发时带上「期间又出现 N 次」；
//   - 事件去重（2026-12-05 消息降噪 B-1）：告警可带 dedupeKey（如远端作业 `后端:票号:异常状态`）。同一 dedupeKey 在途（合并桶、前台队列）
//     送不出去的不记，下次照常再报，不会被吞。
const crypto = require('node:crypto');

// frontSettleMs（2026-11-30 W3）：raiseFront 进前台队列后等这么久再送，窗口内连到的几条合成一轮。
// 11-29 实测 26 秒内 5 个远端作业通知拆成 2 次唤醒 19 万 token 的前台。模块默认 0（即时），生产接线（health-wiring.js）设 10 秒。
const DEFAULTS = { mergeMs: 120_000, repeatMs: 30 * 60_000, maxPerHour: 6, frontRetryMs: 30_000, frontQueueMax: 40, frontSettleMs: 0, frontMaxWaitMs: 60_000 };
// raiseFront 的「同 key 只进一次」记录保留这么久（远比任何重报间隔长），之后惰性清掉，长跑不累积。
const FRONT_ALERT_KEEP_MS = 24 * 3600_000;

function formatAlert(items) {
  const one = items.length === 1;
  const head = one ? items[0].conclusion : `${items.length} 条${items[0].categoryLabel || '异常'}：` + items.map(i => i.conclusion).join('；');
  const tried = [...new Set(items.map(i => i.tried).filter(Boolean))].join('；') || '还没有自动处理';
  const ask = items.map(i => i.ask).find(Boolean) || '';
  const repeats = items.reduce((n, i) => n + (i.suppressed || 0), 0);
  return [head + (repeats ? `（期间同类又出现 ${repeats} 次，已合并）` : ''), '已尝试：' + tried, ask ? '需要你：' + ask : '需要你：无'].join('\n');
}

const CATEGORY_LABEL = { 'session-health': '会话异常', 'remote-watch': '远端作业异常', relay: '换号接力' };

class AlertHub {
  constructor(deps = {}, options = {}) {
    // { now, route(item)->{to:'session'|'front'|'user', sid?, prefix?}, sendToSession(sid, alert)->{ok}, sendToFront(batch)->{ok}, notifyUser(notice), setTimeout, clearTimeout,
    //   isDelivered(dedupeKey)->bool, onDelivered([{dedupeKey, closeKey}]) }
    this.deps = deps;
    this.opts = { ...DEFAULTS, ...options };
    this.lastSent = new Map();   // key -> {at, suppressed}
    this.buckets = new Map();    // category|去向 -> {items, timer, route, category}
    this.frontQueue = [];        // 等前台空闲的告警与知会
    this.frontTimer = null;
    this.userSends = [];
    this.log = [];
    // 落盘（2026-11-19）：deps.store 是 FeedStore，只存等前台空闲的告警与知会；重启后照旧等前台空闲再送。
    if (deps.store) {
      this.frontQueue = deps.store.load('alerts').filter(x => x && x.key && typeof x.text === 'string' && ['alert', 'note'].includes(x.kind));
      // 去重记录一并恢复（Codex 复审 P2）：告警按 front-alert:key，知会按 front:key。
      for (const x of this.frontQueue) this.lastSent.set((x.kind === 'alert' ? 'front-alert:' : 'front:') + x.key, { at: x.at || this.now(), suppressed: 0 });
      // 只有知会时不单独叫醒前台，等下一条告警顺带送（W3）。
      if (this.frontQueue.some(x => x.kind === 'alert')) this.frontTimer = this.setTimer(() => this.flushFront(), 5000);
    }
  }
  // 正在送前台的那一批（frontSending）也写进去，送的同时新入队不会把它挤掉；宁可多送一次、不能丢（Codex 复审 P1）。
  persistFront(now = false) { try { this.deps.store?.save('alerts', (this.frontSending || []).concat(this.frontQueue), { now }); } catch (error) { this.log.push({ at: this.now(), action: 'persist-failed', error: error.message }); } }
  now() { return this.deps.now ? this.deps.now() : Date.now(); }
  // dispose 之后不再挂任何定时器（Round 2 P2：在途的 flushFront 失败收尾时不再重挂 30 秒重试）。
  setTimer(fn, ms) { if (this.disposed) return null; const t = (this.deps.setTimeout || setTimeout)(fn, ms); t?.unref?.(); return t; }
  route(item) {
    let r = null;
    try { r = this.deps.route?.(item); } catch (error) { this.log.push({ at: this.now(), key: item.key, action: 'route-failed', error: error.message }); }
    return r && ['session', 'front', 'user'].includes(r.to) ? r : { to: 'front' };
  }

  // 接收一条原始告警：{key, category, conclusion, tried, ask, sessionId?, deliverTo?, ...}
  // 去重记录惰性清理（返工 P2-②）：最多每分钟扫一次；知会和普通告警过了 repeatMs 且没有攒着的重复计数就清，其余一律 24 小时清。
  pruneSent(now = this.now()) {
    if (now - (this.prunedAt || 0) < 60_000) return;
    this.prunedAt = now;
    for (const [key, v] of this.lastSent) {
      const age = now - (Number(v?.at) || 0);
      if (age >= FRONT_ALERT_KEEP_MS || (!key.startsWith('front-alert:') && age >= this.opts.repeatMs && !v?.suppressed)) this.lastSent.delete(key);
    }
  }
  // 关闭时撤掉所有在等的定时器（返工 P2-②）；落盘的队列留着，下次启动接着送。
  dispose() {
    this.disposed = true;
    const clear = this.deps.clearTimeout || clearTimeout;
    if (this.frontTimer) clear(this.frontTimer);
    this.frontTimer = null; this.frontSettleAt = 0;
    for (const b of this.buckets.values()) if (b.timer) clear(b.timer);
    this.buckets.clear();
  }
  // 同一事件（dedupeKey）已送达过，或还在合并桶 / 前台队列里等着送。
  seenEvent(dedupeKey) {
    if (!dedupeKey) return false;
    try { if (this.deps.isDelivered?.(dedupeKey)) return true; } catch (error) { this.log.push({ at: this.now(), action: 'is-delivered-failed', error: error.message }); }
    for (const b of this.buckets.values()) if (b.items.some(i => i.dedupeKey === dedupeKey)) return true;
    return (this.frontSending || []).concat(this.frontQueue).some(e => (e.dedupe || []).some(m => m.dedupeKey === dedupeKey));
  }
  // 送达后落盘「已报过」；落盘出错只记日志（最坏下次再报一次，不会丢）。
  markDelivered(metas) {
    const list = (metas || []).filter(m => m?.dedupeKey);
    if (!list.length) return;
    try { this.deps.onDelivered?.(list); } catch (error) { this.log.push({ at: this.now(), action: 'mark-delivered-failed', error: error.message }); }
  }
  raise(item) {
    this.pruneSent();
    if (!item?.key || !item.conclusion) throw new Error('告警缺少 key 或结论');
    if (item.dedupeKey && this.seenEvent(item.dedupeKey)) { this.log.push({ at: this.now(), key: item.key, action: 'duplicate-event' }); return { queued: false, duplicate: true }; }
    const now = this.now();
    const last = this.lastSent.get(item.key);
    if (last && now - last.at < this.opts.repeatMs) { last.suppressed += 1; this.log.push({ at: now, key: item.key, action: 'suppressed' }); return { queued: false, suppressed: true }; }
    const category = item.category || 'general';
    const route = this.route(item);
    const bucketKey = category + '|' + route.to + (route.sid ? ':' + route.sid : '');
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = { items: [], timer: null, route, category };
      this.buckets.set(bucketKey, bucket);
      bucket.timer = this.setTimer(() => this.flush(bucketKey), this.opts.mergeMs);
    }
    if (bucket.items.some(i => i.key === item.key)) return { queued: true, merged: true, to: route.to };
    const conclusion = route.prefix ? route.prefix + item.conclusion : item.conclusion;
    bucket.items.push({ ...item, conclusion, categoryLabel: CATEGORY_LABEL[category], suppressed: last?.suppressed || 0 });
    this.lastSent.set(item.key, { at: now, suppressed: 0 });
    return { queued: true, to: route.to };
  }

  async flush(bucketKey) {
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return null;
    this.buckets.delete(bucketKey);
    (this.deps.clearTimeout || clearTimeout)(bucket.timer);
    if (!bucket.items.length) return null;
    const { route, category } = bucket;
    const alert = { id: 'alert-' + crypto.randomBytes(5).toString('hex'), category, createdAt: this.now(), items: bucket.items, to: route.to,
      text: formatAlert(bucket.items), sessionIds: bucket.items.map(i => i.sessionId).filter(Boolean) };
    const dedupe = bucket.items.filter(i => i.dedupeKey).map(i => ({ dedupeKey: i.dedupeKey, closeKey: i.closeKey || null }));
    if (route.to === 'session') {
      let r = null;
      try { r = await this.deps.sendToSession?.(route.sid, alert); } catch (error) { r = { ok: false, error: error.message }; }
      if (r?.ok) { this.log.push({ at: this.now(), id: alert.id, action: 'to-session', sid: route.sid }); this.markDelivered(dedupe); return alert; }
      this.log.push({ at: this.now(), id: alert.id, action: 'session-failed', sid: route.sid, error: r?.error || null });
      alert.text += `\n（原本要送给会话 ${String(route.sid).slice(0, 8)}，没送进去：${r?.error || '原因不明'}）`;
    }
    if (route.to === 'user') { const r = await this.toUser(alert); if (r?.ok && r.state === 'user') this.markDelivered(dedupe); return alert; }
    this.enqueueFront({ kind: 'alert', key: alert.id, text: alert.text, at: this.now(), alertId: alert.id, sessionIds: alert.sessionIds, ...(dedupe.length ? { dedupe } : {}) }, false);
    // 没有在等的重试就当场试送；有重试在等就跟着那一拍走。
    if (!this.frontTimer) await this.flushFront();
    return alert;
  }
  async flushAll() { for (const k of [...this.buckets.keys()]) await this.flush(k); if (this.frontQueue.length) await this.flushFront(); }

  // 2026-11-18 起前台不再处置告警、也没有 ack_alert 工具：送达即闭环。保留这个入口只为旧调用不报错。
  async ack({ id } = {}) { this.log.push({ at: this.now(), id, action: 'ack-ignored' }); return { ok: true, state: 'closed', note: '告警送达前台即闭环，不需要 ack' }; }

  async toUser(alert) {
    const now = this.now();
    this.userSends = this.userSends.filter(at => now - at < 3600_000);
    if (this.userSends.length >= this.opts.maxPerHour) {
      // 总闸：本小时推满了，攒进下一条（同一去向重新入队，repeatMs 后再发）。
      const key = alert.category + '|user';
      const bucket = this.buckets.get(key) || { items: [], route: { to: 'user' }, category: alert.category, timer: this.setTimer(() => this.flush(key), this.opts.repeatMs) };
      bucket.items.push(...alert.items); this.buckets.set(key, bucket);
      this.log.push({ at: now, id: alert.id, action: 'deferred-hourly-cap' });
      return { ok: true, state: 'deferred' };
    }
    this.userSends.push(now);
    const needsUser = alert.items.some(i => String(i.ask || '').trim());
    const notice = { id: alert.id, title: alert.items[0].categoryLabel || '异常提醒', text: alert.text, kind: 'hub-alert', label: 'Hub 告警', sessionIds: alert.sessionIds, pushTo: needsUser ? ['desktop', 'phone'] : ['desktop'] };
    // 返工 R1：额度用尽、登录失效这类标高危，深夜也推。
    { const level = require('./notice-policy').severityOf(alert.text); if (level) notice.severity = level; }
    try { await this.deps.notifyUser?.(notice); } catch (error) { this.log.push({ at: now, id: alert.id, action: 'notify-failed', error: error.message }); return { ok: false, error: error.message }; }
    this.log.push({ at: now, id: alert.id, action: 'to-user' });
    return { ok: true, state: 'user' };
  }

  // arm：送前等多久（毫秒）；false 表示调用方自己送。只有告警（kind=alert）会启动送前台的定时器，
  // 知会（note）只入队搭便车，30 分钟内随下一批告警送出（W3：一句「前台已代批」单独叫醒 19 万 token 的前台）。
  enqueueFront(entry, arm = 0) {
    this.frontQueue.push(entry);
    // 队列上限：只丢最老的知会；告警不丢。
    while (this.frontQueue.length > this.opts.frontQueueMax) {
      const i = this.frontQueue.findIndex(x => x.kind === 'note');
      if (i < 0) break;
      this.frontQueue.splice(i, 1);
    }
    this.persistFront();
    if (arm === false || entry.kind !== 'alert') return;
    let delay = Math.max(0, Number(arm) || 0);
    if (this.frontTimer) {
      // 合并窗口正在等：新告警顺延一拍，陆续到达的合成一轮；绝对截止（返工 P2-①）：不晚于首条后 frontMaxWaitMs（默认 60 秒）。重试定时器在等时跟着它走。
      const left = this.frontSettleAt + this.opts.frontMaxWaitMs - this.now();
      if (!this.frontSettleAt || !delay || left <= 0) return;
      (this.deps.clearTimeout || clearTimeout)(this.frontTimer);
      delay = Math.min(delay, left);
    } else this.frontSettleAt = delay ? this.now() : 0;
    this.frontTimer = this.setTimer(() => this.flushFront(), delay);
  }

  notifyFront({ key, text } = {}) {
    this.pruneSent();
    if (!key || !text) throw new Error('知会缺少 key 或正文');
    const now = this.now();
    const last = this.lastSent.get('front:' + key);
    if (last && now - last.at < this.opts.repeatMs) { last.suppressed += 1; return { queued: false, suppressed: true }; }
    this.lastSent.set('front:' + key, { at: now, suppressed: 0 });
    this.enqueueFront({ kind: 'note', key, text: String(text).slice(0, 600), at: now });
    return { queued: true };
  }
  // 同 key 只进一次队列（不按 30 分钟限频，事件本身就只发生一次）。
  // dedupeKey（降噪 B-1）：同一事件已送达或在途就不再进队，送达后落盘，不受 24 小时内存记录清理影响。
  raiseFront({ key, text, sessionIds = [], dedupeKey = null } = {}) {
    this.pruneSent();
    if (!key || !text) throw new Error('告警缺少 key 或正文');
    if (this.lastSent.has('front-alert:' + key)) return { queued: false, duplicate: true };
    if (dedupeKey && this.seenEvent(dedupeKey)) return { queued: false, duplicate: true };
    this.lastSent.set('front-alert:' + key, { at: this.now(), suppressed: 0 });
    // 短窗口合并：frontSettleMs 内连到的几条合成一轮送前台。
    this.enqueueFront({ kind: 'alert', key, text: String(text).slice(0, 1200), at: this.now(), alertId: key, sessionIds, ...(dedupeKey ? { dedupe: [{ dedupeKey, closeKey: null }] } : {}) }, this.opts.frontSettleMs);
    this.log.push({ at: this.now(), key, action: 'raise-front' });
    return { queued: true };
  }
  announce({ key, text, title = '前台已代办' } = {}) {
    if (!key || !text) throw new Error('知会缺少 key 或正文');
    let user = false;
    try { user = !!this.deps.notifyUser?.({ id: 'announce:' + key, title, text: String(text).slice(0, 600), kind: 'hub-announce', label: title, pushTo: ['desktop'] }); }
    catch (error) { this.log.push({ at: this.now(), key, action: 'announce-user-failed', error: error.message }); }
    return { user, front: this.notifyFront({ key, text }) };
  }

  async flushFront() {
    if (this.frontTimer) (this.deps.clearTimeout || clearTimeout)(this.frontTimer); // 显式调用时撤掉还在等的那一拍，免得空跑
    this.frontTimer = null; this.frontSettleAt = 0;
    // 同一时间只送一批（Codex 复审 P1）；在送的那批结束后再送新到的。
    if (this.frontSending) return null;
    const now = this.now();
    const live = this.frontQueue.filter(i => i.kind === 'alert' || now - i.at < this.opts.repeatMs);
    const hasAlerts = live.some(i => i.kind === 'alert');
    const items = hasAlerts ? live.filter(i => i.kind === 'alert') : live;
    this.frontQueue = hasAlerts ? live.filter(i => i.kind !== 'alert') : [];
    if (!items.length) { this.persistFront(); return null; }
    this.frontSending = items;
    const alerts = items.filter(i => i.kind === 'alert'), notes = items.filter(i => i.kind === 'note');
    const batch = { id: (alerts.length ? 'alert-batch-' : 'note-') + crypto.randomBytes(5).toString('hex'), category: alerts.length ? 'front-alert' : 'front-note', createdAt: now,
      noAck: true, items: items.map(i => ({ key: i.key, conclusion: i.text, kind: i.kind })),
      alertsText: alerts.map(i => i.text).join('\n\n'), notesText: notes.map(i => '· ' + i.text).join('\n'),
      text: items.map(i => i.kind === 'note' ? '· ' + i.text : i.text).join('\n'), sessionIds: [...new Set(alerts.flatMap(i => i.sessionIds || []))] };
    let r = null;
    try { r = await this.deps.sendToFront?.(batch); } catch (error) { r = { ok: false, error: error.message }; }
    this.frontSending = null;
    const hasAlert = () => this.frontQueue.some(i => i.kind === 'alert');
    if (r?.ok) { this.log.push({ at: now, id: batch.id, action: alerts.length ? 'to-front' : 'note-to-front', count: items.length }); this.markDelivered(items.flatMap(i => i.dedupe || [])); this.persistFront(true); if (hasAlert() && !this.frontTimer) this.frontTimer = this.setTimer(() => this.flushFront(), 0); return batch; }
    this.log.push({ at: now, id: batch.id, action: 'front-wait', error: r?.error || null });
    this.frontQueue = items.concat(this.frontQueue);
    this.persistFront();
    // 只有知会的一批送不进：不定时重试（不为知会单独叫醒前台），留在队里等下一条告警。
    if (hasAlert() && !this.frontTimer) this.frontTimer = this.setTimer(() => this.flushFront(), this.opts.frontRetryMs);
    return null;
  }

  pending() { return this.frontQueue.map(e => ({ id: e.alertId || e.key, kind: e.kind, state: 'waiting-front', text: e.text, createdAt: e.at })); }
}

module.exports = { AlertHub, formatAlert, DEFAULTS };
