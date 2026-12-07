'use strict';
// 版本化全局状态公告（2026-11-30 W4，hub notice）。
// 起因：16 小时 500 条跨会话发送里 93 条是「全员停机 / 恢复开工 / 切换环境」群发；先发停机再发恢复时旧令还在队列里，
// 后醒来的会话可能按过期旧令行事。改成按主题（topic）只存一份最新状态，每次 set 递增 rev，新版本自动覆盖旧版本。
// 本模块只管公告的存取、过期与「谁看过哪一版」；投递给负责人、随唤醒附送、作废旧版排队项由 service.js 负责。
// 落盘：${dataDir}/hub-cli/notices.json（临时文件 + rename 原子写，同 state.json）。
const fs = require('node:fs');
const path = require('node:path');

const HOUR = 3600 * 1000;
const TOPIC_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LIMITS = Object.freeze({ topics: 20, chars: 4000, topicChars: 40, ttlDefault: 24, ttlMin: 1, ttlMax: 72, seenSessions: 300, revHistory: 200, receipts: 500, acked: 200 });
const RECEIPT_TTL = 24 * HOUR;

function normalizeTopic(raw) {
  const topic = raw === undefined || raw === null || raw === '' || raw === true ? 'global' : String(raw).trim();
  if (topic.length > LIMITS.topicChars || !TOPIC_RE.test(topic)) throw Error(`公告主题「${oneLine(topic, 50)}」不合法：只能用小写字母、数字和短横线（如 compute-pause、master-freeze），最长 ${LIMITS.topicChars} 字`);
  return topic;
}
function normalizeTtl(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === true) return LIMITS.ttlDefault;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < LIMITS.ttlMin || n > LIMITS.ttlMax) throw Error(`--ttl-hours 只能是 ${LIMITS.ttlMin}~${LIMITS.ttlMax} 小时（默认 ${LIMITS.ttlDefault}）`);
  return n;
}
// ---- 公告范围（2026-11-30 W8，--scope）：默认 global 匹配所有会话；路径前缀只匹配该目录本身或其子目录 ----
// 路径统一成正斜杠、小写、去尾斜杠（盘符根 c:/ 保留），比较与前缀匹配都用这一口径。
function normalizePath(p) {
  const r = path.resolve(String(p)).replace(/\\/g, '/').toLowerCase();
  return r.length > 1 && r.endsWith('/') && !/^[a-z]:\/$/.test(r) ? r.slice(0, -1) : r;
}
// child 是 parent 本身或其子目录；边界必须是末尾或 /，/proj 不匹配 /proj2。
function pathUnder(child, parent) {
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/');
}
const SCOPE_MAX = 260;
function normalizeScope(raw) {
  if (raw === undefined || raw === null) return 'global';
  if (raw === true) throw Error('--scope 后面要写路径前缀或 global');
  const s = String(raw).trim();
  if (!s) throw Error('--scope 不能为空：写路径前缀（如 C:/Users/you/claude-session-hub）或 global');
  if (s.toLowerCase() === 'global') return 'global';
  if (s.length > SCOPE_MAX) throw Error(`--scope 路径超过 ${SCOPE_MAX} 字`);
  // 相对路径会按 Hub 进程的当前目录解析、指到意想不到的地方（返工 P2-3）：只收绝对路径。
  if (!path.isAbsolute(s)) throw Error(`--scope 要写绝对路径（如 C:/Users/you/claude-session-hub）或 global，「${oneLine(s, 60)}」不是绝对路径`);
  return normalizePath(s);
}
// paths：目标会话的 cwd、项目根（同仓 worktree 指回主仓）等；任一落在范围内即匹配。没有 cwd 的目标不匹配特定路径范围。
function scopeMatches(scope, ...paths) {
  if (!scope || scope === 'global') return true;
  return paths.filter(Boolean).some(p => pathUnder(normalizePath(p), scope));
}
const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Windows 上杀毒或索引短暂占住目标文件时 rename 报 EPERM/EBUSY（本机连续写入时实测出现）：等 20ms 再试，最多 3 次。
function renameRetry(tmp, file) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (error) { if (i >= 2 || !TRANSIENT.includes(error.code)) throw error; pause(20); }
  }
}
const oneLine = (t, n = 60) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
const short = id => String(id || '').slice(0, 8);

function createNoticeStore({ dataDir, now = Date.now } = {}) {
  const file = path.join(dataDir, 'hub-cli', 'notices.json');
  let state = null;
  // 字典一律无原型（审查 P2）：主题名 constructor / tostring 这类合法小写词不会命中原型属性、绕过主题上限。
  const dict = v => Object.assign(Object.create(null), v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // 读盘（审查 m16 P1-②）：只有文件不存在才当空库；Windows 杀毒/索引短暂占用（EPERM/EBUSY/EACCES）先等 20ms 重试，最多 3 次；
  // 仍读不了就返回不缓存的只读空视图（查询照常、零附送），写入一律拒绝，绝不用空库覆盖原文件。
  // JSON 损坏：原文件另存一份 .corrupt-时间戳 备查，按空库继续；seq 从当前秒数起，避免与损坏前发出的编号相撞。
  function readRaw() {
    for (let i = 0; ; i++) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; }
      catch (error) {
        if (error.code === 'ENOENT') return {};
        if (error instanceof SyntaxError) {
          try { fs.copyFileSync(file, `${file}.corrupt-${now()}`); } catch {}
          return { seq: Math.floor(now() / 1000) };
        }
        if (TRANSIENT.includes(error.code) && i < 2) { pause(20); continue; }
        return null;
      }
    }
  }
  function load() {
    if (state) return state;
    const raw = readRaw();
    if (!raw) return { unreadable: true, seq: 0, topics: Object.create(null), lastRev: Object.create(null), seenBy: Object.create(null), opReceipts: Object.create(null) };
    // seq：永不归零的发布编号（审查 m16 P1）。lastRev 只留最近 200 个历史主题，久未用的主题清掉后再发 rev 会从 1 重来；
    // 判定「是不是同一版、看没看过、通知编号」一律用 pubId，给人看的仍是 topic#rev。
    state = { seq: Number(raw.seq) || 0, topics: dict(raw.topics), lastRev: dict(raw.lastRev), seenBy: dict(raw.seenBy), opReceipts: dict(raw.opReceipts) };
    for (const sid of Object.keys(state.seenBy)) state.seenBy[sid] = dict(state.seenBy[sid]);
    for (const n of Object.values(state.topics)) if (!(Number(n.pubId) > 0)) n.pubId = ++state.seq;
    return state;
  }
  function save() {
    if (!state) throw Error('公告文件暂时读不了（被占用或无权限），为免覆盖原有公告，这次不写入；稍后重试');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1), 'utf8');
    renameRetry(tmp, file);
  }
  // 惰性过期：读取时顺手清掉过期主题与过期操作回执。
  function sweep() {
    const s = load(), t = now(), removed = [];
    for (const [topic, n] of Object.entries(s.topics)) if (!(n.expiresAt > t)) { delete s.topics[topic]; removed.push(topic); }
    let receipts = false;
    for (const [k, r] of Object.entries(s.opReceipts)) if (!(t - r.at < RECEIPT_TTL)) { delete s.opReceipts[k]; receipts = true; }
    if (removed.length) prune();
    if (removed.length || receipts) save();
    return removed;
  }
  // 文件封顶：看过记录只留仍有效的主题、最近活跃的 300 个会话；版本计数留有效主题 + 最近 200 个历史主题；操作回执最多 500 条。
  // 「最近」靠插入顺序：每次更新先删再插，排到最后（会话编号、主题都不是整数形式的键，顺序稳定）。
  function prune() {
    const s = load(), live = new Set(Object.keys(s.topics));
    for (const [sid, map] of Object.entries(s.seenBy)) {
      for (const topic of Object.keys(map)) if (!live.has(topic)) delete map[topic];
      if (!Object.keys(map).length) delete s.seenBy[sid];
    }
    const sids = Object.keys(s.seenBy);
    for (const sid of sids.slice(0, Math.max(0, sids.length - LIMITS.seenSessions))) delete s.seenBy[sid];
    const old = Object.keys(s.lastRev).filter(t => !live.has(t));
    for (const t of old.slice(0, Math.max(0, old.length - LIMITS.revHistory))) delete s.lastRev[t];
    const ops = Object.keys(s.opReceipts);
    for (const k of ops.slice(0, Math.max(0, ops.length - LIMITS.receipts))) delete s.opReceipts[k];
  }
  const touch = (obj, key, value) => { delete obj[key]; obj[key] = value; };
  const current = topic => { sweep(); const s = load(); return has(s.topics, topic) ? s.topics[topic] : null; };
  // 同一个操作键的原回执（审查 P1-③）：重放旧的 --key 只回当初那次的结果，绝不再生成新版本覆盖别人后发的新令。
  const receipt = opKey => { if (!opKey) return null; sweep(); const s = load(); return has(s.opReceipts, opKey) ? s.opReceipts[opKey] : null; };
  function saveReceipt(opKey, result) {
    const s = load();
    if (!opKey || !has(s.opReceipts, opKey)) return;
    s.opReceipts[opKey] = { ...s.opReceipts[opKey], ...result };
    save();
  }
  // 同主题新版本覆盖旧版本；rev 按主题单调递增（清除后再发也接着涨，旧的「已看过」记录不会误挡新版）。
  function set({ topic, text, urgent = false, by = null, byTitle = '', ttlHours, opKey = null, scope } = {}) {
    topic = normalizeTopic(topic);
    scope = normalizeScope(scope);
    const body = String(text ?? '').trim();
    if (!body) throw Error('请用 --message 或 --message-file 写公告正文');
    if (body.length > LIMITS.chars) throw Error(`公告正文 ${body.length} 字，超过 ${LIMITS.chars} 字上限；长内容写成文件、公告里只给路径`);
    const ttl = normalizeTtl(ttlHours);
    if (load().unreadable) save(); // 读不了原文件：在改动任何东西之前就拒绝
    sweep();
    const s = load(), old = has(s.topics, topic) ? s.topics[topic] : null;
    if (!old && Object.keys(s.topics).length >= LIMITS.topics) throw Error(`有效公告已有 ${LIMITS.topics} 个主题（上限），请先 hub notice clear --topic <主题> 清掉过时的，或复用已有主题`);
    const rev = Math.max(has(s.lastRev, topic) ? Number(s.lastRev[topic]) || 0 : 0, Number(old?.rev) || 0) + 1, at = now();
    const notice = { topic, rev, pubId: ++s.seq, text: body, severity: urgent ? 'urgent' : 'normal', scope, by, byTitle: oneLine(byTitle, 40), at, expiresAt: at + ttl * HOUR, ackedBy: [] };
    s.topics[topic] = notice; touch(s.lastRev, topic, rev);
    // 回执与新版本同一次落盘：同键重试哪怕在通知负责人的途中到达，也只拿到这一版。
    if (opKey) touch(s.opReceipts, opKey, { topic, rev, pubId: notice.pubId, severity: notice.severity, scope, replacedRev: old ? old.rev : null, expiresAt: new Date(notice.expiresAt).toISOString(), at });
    prune(); save();
    return { notice, replacedRev: old ? old.rev : null };
  }
  // scope（W8）：global 只列全局公告；路径前缀列作用于该路径的公告（全局的 + 范围覆盖该路径的）。不写列全部。
  // scopePaths：调用方补充的等价路径（如 worktree 的主仓根），任一落在公告范围内即算。
  function list({ topic, scope, scopePaths = [] } = {}) {
    sweep();
    let all = Object.values(load().topics).sort((a, b) => b.at - a.at);
    if (scope !== undefined && scope !== null) {
      const sc = normalizeScope(scope);
      all = all.filter(n => sc === 'global' ? scopeOf(n) === 'global' : scopeMatches(scopeOf(n), sc, ...scopePaths));
    }
    if (topic === undefined || topic === null || topic === '' || topic === true) return all;
    const t = normalizeTopic(topic);
    return all.filter(n => n.topic === t);
  }
  function clear({ topic, all = false } = {}) {
    if (load().unreadable) save(); // 读不了原文件：直接报读盘错，绝不假报「已清除」
    sweep();
    const s = load();
    const topics = all ? Object.keys(s.topics) : [normalizeTopic(topic)].filter(t => has(s.topics, t));
    for (const t of topics) delete s.topics[t];
    if (topics.length) { prune(); save(); }
    return topics;
  }
  const seenPub = (sid, topic) => { const s = load(); return has(s.seenBy, sid) && has(s.seenBy[sid], topic) ? Number(s.seenBy[sid][topic]) || 0 : 0; };
  // 某会话还没看过的有效公告（同 rev 只算一次；升到新 rev 再算）。
  function unseen(sid) {
    sweep();
    return Object.values(load().topics).filter(n => seenPub(sid, n.topic) < n.pubId);
  }
  // pairs：[{ topic, pub }]；只记仍是当前版本的（旧版送达不算看过新版）。看过记录存 pubId。
  function markSeen(sid, pairs = []) {
    if (!sid || !pairs.length) return 0;
    const s = load();
    let n = 0;
    for (const { topic, pub } of pairs) {
      const cur = has(s.topics, topic) ? s.topics[topic] : null;
      if (!cur || cur.pubId !== pub || seenPub(sid, topic) >= pub) continue;
      const map = has(s.seenBy, sid) ? s.seenBy[sid] : Object.create(null);
      map[topic] = pub; touch(s.seenBy, sid, map); n++;
      if (!cur.ackedBy.includes(sid)) cur.ackedBy = [...cur.ackedBy, sid].slice(-LIMITS.acked);
    }
    if (n) { prune(); save(); }
    return n;
  }
  const isLive = (topic, pub) => current(topic)?.pubId === pub;
  // 冻结的附送是否仍然成立：公告仍是这一版、没过期，收件方也还没看过。
  const stillUnseen = (sid, topic, pub) => isLive(topic, pub) && seenPub(sid, topic) < pub;
  // 能否读到真实公告状态：暂态读盘失败时为 false，调用方据此「暂缓」而不是把公告当成已失效。
  const isReadable = () => !load().unreadable;
  return { set, list, clear, unseen, markSeen, current, isLive, stillUnseen, isReadable, receipt, saveReceipt, sweep, file, _state: () => load() };
}

// 投递给负责人的公告正文（带 [公告 topic#rev] 标识，界面与收件方据此识别同主题新旧版本）。
function noticeHeader(n) { return `[公告 ${n.topic}#${n.rev}]${n.severity === 'urgent' ? '（紧急）' : ''}`; }
function noticeMessage(n) {
  return `${noticeHeader(n)} ${n.text}\n\n（这是版本化全局公告：同主题新版本自动覆盖本条，旧版作废；${clock(n.expiresAt)} 前有效。看全部有效公告：hub notice list）`;
}
function clock(at) {
  const d = new Date(at), p = v => String(v).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// 随跨会话唤醒附送的摘要块；紧急在前。
// W8：紧急公告保留全文（停机、冻结这类关键指令一眼看全）；普通公告只给 ≤80 字单行摘要和查看命令，不把长文塞进收件方上下文。
const NOTICE_SUMMARY = 80;
function noticeSummaryLine(n) { return `- [公告 ${n.topic}#${n.rev}] ${oneLine(n.text, NOTICE_SUMMARY)}（完整查看：hub notice list --topic ${n.topic}）`; }
function noticesBlock(list) {
  if (!list.length) return '';
  return `\n\n—— 【当前有效全局公告】${list.length} 条（你还没看过的版本；同主题以最新版为准，旧令作废）——\n` +
    list.map(n => n.severity === 'urgent' ? `${noticeHeader(n)} ${clock(n.at)} 由 ${n.byTitle || '未命名会话'}（${short(n.by)}）发布：\n${n.text}` : noticeSummaryLine(n)).join('\n\n');
}
const sortForAttach = list => list.slice().sort((a, b) => (a.severity === 'urgent' ? 0 : 1) - (b.severity === 'urgent' ? 0 : 1) || b.at - a.at);
// W4 之前落盘的公告没有 scope：按 global 处理，行为不变。
const scopeOf = n => n?.scope || 'global';

module.exports = { createNoticeStore, renameRetry, normalizeTopic, normalizeTtl, noticeHeader, noticeMessage, noticesBlock, noticeSummaryLine, sortForAttach,
  normalizePath, pathUnder, normalizeScope, scopeMatches, scopeOf, NOTICE_LIMITS: LIMITS };
