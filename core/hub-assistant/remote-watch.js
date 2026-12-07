'use strict';
//
// 顺序（总纲第 9 条）：
//   2. 只有作业账里有「还可能在跑」的远端作业时，才查远端，每个后端每 30 分钟最多 1 次；
//      单条超过 50 KB 直接截断不再细看（只取文本摘要）。
// 报三种情况：资源空着（有排队却没用上卡 / 本机在跑重任务而远端空闲）、作业卡住、作业失败。同一作业同一种情况由 alerts.js 限频。
// 订阅直通（2026-11-18）：作业账 submit 行带 hub_session（提交它的 Hub 会话，fastlane.journal 取 CLAUDE_HUB_SESSION_ID）时，
// 旧记录没有 hub_session 的照旧走前台。
// 告警去重（2026-12-05 消息降噪 B-1；起因：zr-20261203-8f8a39 失败从 12-04 01:16 报到 12-05 00:42，zr-20261203-d3586c 每 30 分钟报一次）：
//   - 每条异常带 dedupeKey `后端:票号@提交代次:异常状态`（代次取作业账 submit 的时间，同一票号重新提交后可再报），同一键只报一次；alerts.js 在真正送达后才落盘（remote-alerted.json），重启不丢、送不出去不吞；
//   - 失败的票号送达后才写进 remote-closed.json；已在 remote-closed 里的（含以前报过的）不再报；
//   - 作业只按后端 + 准确票号归属（回执没有票号时才按同名、且同名只有一张），用户取消优先于失败；
//   - 卡住分排队 / 运行两种，按 1 倍、4 倍阈值退避各报一次；运行中进度变了算新的一段，之后再卡住可以再报。
const fs = require('node:fs');
const crypto = require('node:crypto');

const DEFAULTS = {
  intervalMs: 30 * 60_000,      // 远端查询间隔
  activeWindowMs: 48 * 3600_000,
  pendingStuckMs: 60 * 60_000,  // 排队超过 1 小时算卡住
  runningStuckMs: 3 * 3600_000, // 运行中但进度行 3 小时没变算卡住
  localHeavyMs: 10 * 60_000,    // 本机重任务跑超过 10 分钟才提示可迁远端
  maxReplyBytes: 50 * 1024,
  openGraceMs: 6 * 3600_000,    // 交卷判断：提交后多久没有任何状态更新就不再算「还在跑」
  stuckBackoff: [1, 4],         // 卡住告警退避：阈值的 1 倍、4 倍各报一次
};
const FAILED = /^(failed|error|killed|cancelled_by_system|timeout|notfound|rejected)$/i;
const DONE = /^(succeeded|success|finished|completed|done|cancelled|canceled)$/i;
const RUNNING = /^(running|executing)$/i;
const PENDING = /^(pending|queued|queuing|waiting|submitted|submitunknown)$/i;
// 用户主动取消（cancelled_by_system 属于失败，不在这里）。
const isUserCancelled = s => /^cancel/i.test(s) && !FAILED.test(s);
const shortHash = text => crypto.createHash('sha1').update(String(text ?? '')).digest('hex').slice(0, 8);

function readLedger(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// 每张票带 submits：整本作业账里这张 后端:票号 一共几代，判断旧的裸票号记录能不能唯一归到这一代。
function activeFromLedger(rows, now, windowMs) {
  const byBackend = new Map();
  const subs = [];
  for (const sub of subs) {
    const at = sub.at;
    if (sub.cancelAt != null || !Number.isFinite(at) || now - at > windowMs || at - now > 3600_000) continue;
    if (!byBackend.has(sub.backend)) byBackend.set(sub.backend, []);
    // hubSession = 通知该发给谁（返工 r5 P1-3：查询回抄连不回提交人时是批次启动人，没有就 null → 前台；绝不是查询者）。
    byBackend.get(sub.backend).push({ ticket: sub.ticket, name: sub.row.name || '', submittedAt: at, hubSession: sub.notifyTo || null, submits: sub.gens, taskId: sub.taskId || null });
  }
  return byBackend;
}

// 远端回执归一：接受 {jobs:[{ticket,status|last_status,name,progress,result_exit}], quota_remain, cards_in_use} 等写法
function normalizeReply(reply) {
  const obj = typeof reply === 'string' ? (() => { try { return JSON.parse(reply); } catch { return {}; } })() : (reply || {});
  const list = obj.jobs || obj.items || obj.tasks || obj.result?.jobs || [];
  const jobs = (Array.isArray(list) ? list : []).map(j => ({
    ticket: j.ticket || j.id || j.task_id || null, taskId: j.task_id != null ? String(j.task_id) : j.job_id != null ? String(j.job_id) : null, name: j.name || '', status: String(j.status || j.last_status || j.state || ''),
    progress: j.progress || j.last_line || j.progress_line || null,
    exit: j.result_exit ?? j.exit_code ?? null, startedAt: Date.parse(j.started_at || j.start_time || '') || null,
  }));
  const quota = Number(obj.quota_remain ?? obj.status?.quota_remain ?? obj.quotaRemain);
  const inUse = Number(obj.cards_in_use ?? obj.in_use ?? obj.status?.cards_in_use ?? obj.cardsInUse);
  return { jobs, quotaRemain: Number.isFinite(quota) ? quota : null, cardsInUse: Number.isFinite(inUse) ? inUse : null };
}

class RemoteWatch {
  constructor(deps = {}, options = {}) {
    this.deps = deps;
    this.opts = { ...DEFAULTS, ...options };
    this.lastQueryAt = new Map();
    this.progress = new Map(); // ticket -> {progress, since}
    this.failed = new Set(); // 查到已失败或已取消的 backend:ticket（交卷判断「还在跑」时排除；deps.closedSeen 落盘，重启后仍记得）
    this.openConfirmed = new Map(); // backend -> 最近一次成功查询里仍在排队/运行的票号
    this.lastResultAt = new Map(); // backend -> 最近一次成功查询的时间
    this.idleSince = new Map(); // backend -> 上次查到第 1 页没有在跑/排队作业的时间；之后没有新提交就不再查远端
    this.timer = null;
    this.history = [];
  }
  now() { return this.deps.now ? this.deps.now() : Date.now(); }
  start(periodMs = 5 * 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch(error => console.warn('[remote-watch]', error.message)), periodMs);
    this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  markClosed(key) { this.failed.add(key); try { this.deps.closedSeen?.add(key); } catch (error) { console.warn('[remote-watch] closed', error.message); } }
  // 关闭 / 完成 / 交卷统一用「后端:票号@提交毫秒」（返工 r3 P1-2）。以前写下的裸「后端:票号」记录只在能确定属于这一代时才认：
  // 整本作业账这张票只提交过一次，或记录有时刻（*-at.json）且不早于这一代的提交时刻；歧义时不认，宁可多报一次也不压掉新事件。
  static genKey(backend, t) { return `${backend}:${t.ticket}@${t.submittedAt ?? 0}`; }
  // 只认精确的「后端:票号@提交毫秒」；旧的裸键只在整本账这张票只有一代时才认（返工 r4：不再按时刻近似归属）。
  seenFor(set, backend, t) { return !!(set && set.has && set.has(RemoteWatch.genKey(backend, t))); }
  isClosedFor(backend, t) { return this.failed.has(RemoteWatch.genKey(backend, t)) || this.seenFor(this.deps.closedSeen, backend, t); }
  // 交卷判断用：这张票还算不算「可能在跑」（2026-11-18 复审）。
  //   完成 / 失败 / 取消过的不算；最近一次成功查询确认仍在排队或运行的算；
  //   提交后还没有成功查询过、且提交不到 openGraceMs（6 小时）的算；其余（查询结果里没它、比如被挤出第一页，或 6 小时没任何状态）不算。
  ticketOpen(backend, t, isDone = null) {
    const done = this.seenFor(typeof isDone === 'function' ? { has: isDone } : this.deps.doneSeen, backend, t);
    if (done || this.isClosedFor(backend, t)) return false;
    if (this.openConfirmed.get(backend)?.has(String(t.ticket))) return true;
    return !((this.lastResultAt.get(backend) || 0) > t.submittedAt) && this.now() - t.submittedAt < this.opts.openGraceMs;
  }

  async tick() {
    const now = this.now();
        const rows = await Promise.resolve(this.deps.readLedger ? this.deps.readLedger() : readLedger(this.opts.ledgerFile || require('path').join(require('os').homedir(), '.ai-hub-remote-jobs.jsonl')));
    const active = activeFromLedger(rows, now, this.opts.activeWindowMs);
    const slots = await Promise.resolve(this.deps.machineSlots?.()).catch(() => null);
    const report = { at: now, active: Object.fromEntries([...active].map(([k, v]) => [k, v.length])), queried: [], alerts: [] };

    // 本机在跑重任务、而远端一个作业都没有：提示可以迁到远端（合入闸门本来就只能在本机跑，不算）。
    const heavy = (slots?.entries || []).filter(e => e.state === 'running' && !e.gate && Number(e.cores) >= 2
      && now - Number(e.started || 0) * 1000 >= this.opts.localHeavyMs);
    if (heavy.length && !active.size) {
      report.alerts.push(this.raise({ key: 'remote:idle:local-heavy', type: 'resource-idle',
                conclusion: `本机在跑 ${heavy.length} 个重任务（${heavy.map(e => e.label).slice(0, 3).join('、')}），远端都空着`,
                tried: '只读了本机算力账本和远端作业账，没查远端', ask: '能离开本机的重任务下次派到远端' }));
    }

    for (const [backend, tickets] of active) {
      const query = this.deps.query?.[backend];
      if (!query) continue;
      if (now - (this.lastQueryAt.get(backend) || 0) < this.opts.intervalMs) continue;
      const idle = this.idleSince.get(backend);
      if (idle && tickets.every(t => t.submittedAt <= idle)) continue;
      this.lastQueryAt.set(backend, now);
      let raw;
      try { raw = await query({ tickets }); }
      catch (error) { report.queried.push({ backend, ok: false, error: error.message }); continue; }
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
      if (Buffer.byteLength(text, 'utf8') > this.opts.maxReplyBytes) { report.queried.push({ backend, ok: false, error: '远端回执超过 50 KB，不细看' }); continue; }
      const snap = normalizeReply(raw);
      report.queried.push({ backend, ok: true, jobs: snap.jobs.length });
      // 归属只认准确票号（复审：旧单取消、同名新单在跑时，旧单失败按同名会报给新单负责人）；回执没票号时才按同名，且同名只有一张。
      // 同票多代同时在查时（返工 r5 P1-2）：回执带原生作业号（task_id / job_id）就按原生号归代，对不上任何一代就不归；
      // 回执没有原生号、这张票又有多代在查时，不归任何一代：不记取消、不判完成，失败照报（按最新一代的键去重），
      // 通知只在各代提交人相同时发给他，否则发前台。
      const byTicket = new Map(); for (const t of tickets) { const k = String(t.ticket); if (!byTicket.has(k)) byTicket.set(k, []); byTicket.get(k).push(t); }
      const byName = j => { if (!j.name) return null; const hit = tickets.filter(t => t.name && t.name === j.name); return hit.length === 1 ? hit[0] : null; };
      const pickGen = j => {
        const gens = byTicket.get(String(j.ticket)) || [];
        if (j.taskId && gens.some(t => t.taskId)) return gens.find(t => t.taskId === j.taskId) || null;
        if (gens.length <= 1) return gens[0] || null;
        const latest = gens.reduce((a, b) => ((b.submittedAt ?? 0) > (a.submittedAt ?? 0) ? b : a));
        const sids = new Set(gens.map(t => t.hubSession || null));
        return { ...latest, ambiguous: true, hubSession: sids.size === 1 ? [...sids][0] : null };
      };
      const ownerOf = j => (j.ticket != null && j.ticket !== '' ? pickGen(j) : byName(j)) || null;
      // 提交代次（R1，Claude 复审 P2-3）：同一票号在作业账里重新提交过，旧代次的报过记录不挡新代次。
      const genOf = j => `${backend}:${j.ticket}@${ownerOf(j)?.submittedAt ?? 0}`;
      const jobs = snap.jobs.filter(j => ownerOf(j)).map(j => ({ ...j, ticket: ownerOf(j).ticket }));
      const pending = jobs.filter(j => PENDING.test(j.status));
      const running = jobs.filter(j => RUNNING.test(j.status));
      this.openConfirmed.set(backend, new Set(pending.concat(running).map(j => String(j.ticket))));
      this.lastResultAt.set(backend, now);
      if (!pending.length && !running.length) this.idleSince.set(backend, now); else this.idleSince.delete(backend);
      const to = j => { const sid = ownerOf(j)?.hubSession; return sid ? { deliverTo: sid } : {}; };
      for (const j of jobs) {
        const owner = ownerOf(j);
        const closeKey = RemoteWatch.genKey(backend, owner); // 后端:票号@提交毫秒
        if (isUserCancelled(j.status)) {
          // 取消优先于失败：用户取消的单即便带非零退出码也不报失败。分不清是哪一代的取消不记（返工 r5 P1-2）。
          if (!owner.ambiguous) this.markClosed(closeKey);
        } else if (FAILED.test(j.status) || (j.exit != null && Number(j.exit) !== 0 && !RUNNING.test(j.status))) {
          // 已在 remote-closed 里（以前报过或取消过）的这一代不再报；本轮只记内存，送达后由 alerts 的 onDelivered 落盘（键带代次）。
          const reported = this.seenFor(this.deps.closedSeen, backend, owner);
          this.failed.add(closeKey);
          if (reported) continue;
          // 作业黑板（2026-12-05）：已有人标「已取回 / 已确认」的（如验收单诊断完 ack 过）不再报，记成已关闭。
          // 按「后端:票号@提交代次」查（返工 r2 P1-1）：旧代次的确认不挡重提后新代次的失败。
          const board = await this.boardOf(backend, j.ticket, owner.submittedAt);
          if (board?.handled) { this.markClosed(closeKey); report.claimed = (report.claimed || []).concat({ backend, ticket: j.ticket, state: board.state }); continue; }
          report.alerts.push(this.raise({ key: `remote:failed:${closeKey}`, dedupeKey: `${closeKey}:failed`, closeKey, type: 'job-failed', ticket: j.ticket, ...to(j),
            conclusion: `${label(backend)}作业 ${j.name || j.ticket} 失败（${j.status || 'exit ' + j.exit}）`,
            tried: '已从远端取回状态', ask: `${to(j).deliverTo ? '请你取日志看原因，决定是否重提' : '让负责这批作业的会话取日志看原因'}${this.boardHint('ack', board, backend, j.ticket, ownerOf(j)?.submittedAt)}` }));
        } else if (DONE.test(j.status) && !owner.ambiguous) { // 分不清是哪一代的完成不判（返工 r5 P1-2）
          // 完成记录一律按「后端:票号@提交毫秒」写；旧裸记录只在这张票只有一代时才认（seenFor）。
          const gen = owner.submittedAt;
          const sid = owner.hubSession, seenKey = closeKey;
          if (sid && this.deps.onJobDone && !this.seenFor(this.deps.doneSeen, backend, owner)) {
            // 作业黑板：结果已有人取回或确认过的，不再报「完成待取」，直接记已报过。
            const board = await this.boardOf(backend, j.ticket, gen);
            if (board?.handled) { this.deps.doneSeen?.add(seenKey); report.claimed = (report.claimed || []).concat({ backend, ticket: j.ticket, state: board.state }); continue; }
            // 投递成功（含已排队，排队后会话被关由投递口兜底）才记「已报过」；送不出去下一轮再报（2026-11-18 独立审查：先记后投会永久丢）。
            let r = null;
            try { r = await this.deps.onJobDone({ backend, ticket: j.ticket, name: j.name, status: j.status, sessionId: sid, text: `${label(backend)}作业 ${j.name || j.ticket}（票号 ${j.ticket}）已成功完成（${j.status}${j.exit != null ? '，exit ' + j.exit : ''}），可以取结果接着干${this.boardHint('fetched', board, backend, j.ticket, gen)}。` }); }
            catch (error) { r = { ok: false, error: error.message }; }
            if (r?.ok) { this.deps.doneSeen?.add(seenKey); report.done = (report.done || []).concat({ backend, ticket: j.ticket, sessionId: sid, via: r.via || null }); }
            else { console.warn('[remote-watch] done 没送出去，下一轮再报', seenKey, r?.error || ''); report.doneFailed = (report.doneFailed || []).concat({ backend, ticket: j.ticket, sessionId: sid, error: r?.error || null }); }
          }
        }
      }
      // 有完成没送出去的：不进「空闲不再查」状态，下一轮（intervalMs 后）照常再查再报。
      if ((report.doneFailed || []).some(d => d.backend === backend)) this.idleSince.delete(backend);
      // 卡住：排队太久，或运行中进度行长时间不变。
      // 排队与运行分开记，按退避档位（阈值 1 倍、4 倍）各报一次；同一档位送达后落盘，重启不重报。
      for (const j of pending) {
        const sub = ownerOf(j)?.submittedAt;
        const level = sub ? this.stuckLevel(now - sub, this.opts.pendingStuckMs) : -1;
        if (level < 0) continue;
        const base = `${genOf(j)}:stuck-pending:L${level}`;
        report.alerts.push(this.raise({ key: `remote:${base}`, dedupeKey: base, type: 'job-stuck', ticket: j.ticket, ...to(j),
          conclusion: `${label(backend)}作业 ${j.name || j.ticket} 排队 ${Math.round((now - sub) / 60000)} 分钟还没开跑`,
          tried: '已查远端状态', ask: '' }));
      }
      for (const j of running) {
        const key = `${backend}:${j.ticket}`;
        const prev = this.progress.get(key);
        if (!prev || prev.progress !== j.progress) { this.progress.set(key, { progress: j.progress, since: now }); continue; }
        if (j.progress == null) continue;
        const level = this.stuckLevel(now - prev.since, this.opts.runningStuckMs);
        if (level < 0) continue;
        // 进度行进键：进度恢复后又卡在新的进度上，是新的一段，可以再报。
        const base = `${genOf(j)}:stuck-running:${shortHash(j.progress)}:L${level}`;
        report.alerts.push(this.raise({ key: `remote:${base}`, dedupeKey: base, type: 'job-stuck', ticket: j.ticket, ...to(j),
          conclusion: `${label(backend)}作业 ${j.name || j.ticket} 进度 ${Math.round((now - prev.since) / 60000)} 分钟没变`,
          tried: '连续两次查远端，进度行相同', ask: '让负责的会话看一下日志，必要时取消重提' }));
      }
      // 资源空着：有排队、卡却没用上（团队还有配额）。
      if (pending.length && !running.length && (snap.cardsInUse === 0 || (snap.quotaRemain != null && snap.quotaRemain > 0))) {
        report.alerts.push(this.raise({ key: `remote:idle:${backend}`, type: 'resource-idle',
          conclusion: `${label(backend)}有 ${pending.length} 个作业在排队，但卡没用上${snap.quotaRemain != null ? `（团队剩余配额 ${snap.quotaRemain}）` : ''}`,
          tried: '已查远端状态', ask: '' }));
      }
    }
    this.history.push(report); if (this.history.length > 50) this.history.shift();
    return report;
  }

  // 卡了 age 毫秒、阈值 base：返回已到的最高退避档位（0 起），没到阈值返回 -1。
  stuckLevel(age, base) {
    let level = -1;
    (this.opts.stuckBackoff || [1]).forEach((k, i) => { if (age >= base * k) level = i; });
    return level;
  }
  // 作业黑板里这张票（按提交代次）的状态（deps.boardState(backend, ticket, gen) → { id, state, handled } | null，可以是 Promise）；
  // 没接黑板或读不出时返回 null，照旧报。
  async boardOf(backend, ticket, gen) {
    if (typeof this.deps.boardState !== 'function') return null;
    try { return (await this.deps.boardState(backend, ticket, gen)) || null; } catch (error) { console.warn('[remote-watch] 作业黑板', error.message); return null; }
  }
  // 告警末尾附一行可执行的黑板命令（只在接了黑板时；纯净版等没有 hub jobs 的不加）。
  boardHint(verb, board, backend, ticket, gen) {
    if (typeof this.deps.boardState !== 'function') return '';
    const id = boardId(board, backend, ticket, gen);
    return verb === 'ack' ? `；看过、不用再报就运行 hub jobs ack --id ${id} --note "原因"` : `；取回后运行 hub jobs fetched --id ${id}`;
  }
  raise(item) {
    const r = this.deps.alert?.({ category: 'remote-watch', ...item });
    return { key: item.key, type: item.type, ...(r && typeof r === 'object' ? r : {}) };
  }
}
const label = backend => backend;

// 告警文案里给的黑板编号：黑板查到就用它合并后的编号，否则用快车道账的原生编号（hub jobs 按别名都认）。
const boardId = (board, backend, ticket, gen) => board?.id || `remote:${backend}:${ticket}${Number.isFinite(gen) && gen > 0 ? '@' + gen : ''}`;

module.exports = { RemoteWatch, readLedger, activeFromLedger, normalizeReply, DEFAULTS };
