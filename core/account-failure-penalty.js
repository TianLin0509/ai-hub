'use strict';
//
// 规则（一句话）：每次失败按错误类型记一笔「惩罚分」，分数按半衰期衰减，四舍五入就是当前降了几级；任意一次成功清零；
//
// 错误类型与权重（权重 = 这一次失败值几级；半衰期 = 多久后惩罚减半）：
//   auth        登录过期、401/403、token 失效、账号停用      权重 1，半衰期 6 小时；连续 3 次挂起
//   capability  套餐不支持这个模型（如 ChatGPT 免费号跑高档模型） 权重 1，半衰期 24 小时
//   startup     会话刚起来不到 60 秒就退出                   权重 1，半衰期 2 小时
//   unknown     其他报错                                     权重 1，半衰期 2 小时
//   quota       额度用完（额度读数本身已管排序，这里轻罚）   权重 0.5，半衰期 1 小时
//   network     网络抖动、超时、5xx、服务过载                 权重 0.2，半衰期 20 分钟（连续 3 次才降 1 级）
//   neutral     与账号无关（请求无效、输出/上下文超长、用户中断） 不记
//
// 数据存在 Hub 数据目录 account-failure-penalty.json，只记账号 id、时间、类型和 ≤120 字的报错摘要，不记任务内容。
const fs = require('node:fs');
const path = require('node:path');

const HOUR = 3600_000, MIN = 60_000;
const CLASSES = {
  auth: { weight: 1, halfLifeMs: 6 * HOUR, label: '登录/授权失败' },
  capability: { weight: 1, halfLifeMs: 24 * HOUR, label: '套餐不支持该模型' },
  startup: { weight: 1, halfLifeMs: 2 * HOUR, label: '启动即退出' },
  unknown: { weight: 1, halfLifeMs: 2 * HOUR, label: '其他报错' },
  quota: { weight: 0.5, halfLifeMs: HOUR, label: '额度用完' },
  network: { weight: 0.2, halfLifeMs: 20 * MIN, label: '网络抖动' },
};
const SUSPEND_AFTER = 3;            // 连续几次 auth 失败挂起
const SUSPEND_MS = 12 * HOUR;       // 挂起多久（到期自动解除，成功也解除）
const KEEP_MS = 7 * 24 * HOUR;      // 事件最多留 7 天
const MAX_EVENTS = 20;              // 每个号最多留 20 条
const DEDUPE_MS = 30_000;           // 同一会话 30 秒内的重复报错只记一次
const KINDS = new Set(['claude', 'codex', 'gemini']);

const AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|forbidden|\/login|please (?:run )?(?:\/)?login|log ?in again|re-?authenticat|authenticat|oauth|token (?:has been )?(?:revoked|expired|invalid)|invalid[_ ]grant|refresh token|account (?:has been )?(?:disabled|suspended|deactivated|banned)|登录|授权|凭证|重新登录/i;
const CAPABILITY_RE = /model[^.\n]{0,60}(?:not (?:supported|available|found)|does not exist|unsupported|not have access|no access)|(?:not supported|unsupported|unavailable)[^.\n]{0,40}model|model_not_found|unsupported_model|plan[^.\n]{0,40}(?:does not|doesn't) (?:support|include)|upgrade (?:your|to) (?:plan|plus|pro)|不支持(?:该|此|这个)?模型|模型不可用/i;
const QUOTA_RE = /usage limit|rate[ _-]?limit|hit your (?:session |5-hour |weekly )?limit|reached your .{0,20}limit|limit · resets|quota|insufficient[_ ]credits|billing[_ ]error|resource[_ ]exhausted|too many requests|\b429\b|额度/i;
// 与账号无关的失败（请求本身的问题、输出超长、上下文太长、用户中断）不记惩罚。
// 刷新真被平台拒绝时由 claude-account-credentials 记 rejectedHash，账号页与选号照样标「登录已过期」。
const NEUTRAL_RE = /OAuth access token has expired|\binvalid_request(?:_error)?\b|^\s*(?:max_output_tokens|context_(?:length|window)[_a-z]*|prompt_too_long|aborted|cancell?ed|interrupted)\b|prompt is too long|context (?:length|window) exceeded|max_output_tokens|request (?:was )?(?:aborted|cancell?ed)|interrupted by user/i;
const NETWORK_RE = /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network|stream (?:disconnected|error|closed)|disconnected|fetch failed|\b5\d\d\b|overloaded|server[_ ]error|internal[_ ]error|bad gateway|service unavailable|temporarily|try again|连接|超时|网络/i;

// 先认最确定的：模型不支持 > 与账号无关（neutral，不记） > 登录授权 > 额度 > 网络 > 其他。
function classify(message) {
  const s = String(message || '');
  if (!s.trim()) return 'unknown';
  if (CAPABILITY_RE.test(s)) return 'capability';
  if (NEUTRAL_RE.test(s)) return 'neutral';
  // 订阅失效（付款逾期）记登录类；与换号同一判定，超时 / 网络报错里引用原话的不算（Codex 复审 r3 #2）。
  if (require('./claude-quota-switch-policy').isSubscriptionUnusable(s)) return 'auth';
  if (AUTH_RE.test(s)) return 'auth';
  if (QUOTA_RE.test(s)) return 'quota';
  if (NETWORK_RE.test(s)) return 'network';
  return 'unknown';
}

const keyOf = (kind, id) => `${kind}:${id}`;
const normKind = kind => { const k = String(kind || '').replace(/-resume$/, ''); return k === 'antigravity' || k === 'agy' ? 'gemini' : k; };

function score(events, now) {
  let total = 0;
  for (const e of events) {
    const cls = CLASSES[e.class] || CLASSES.unknown;
    const age = Math.max(0, now - e.at);
    total += cls.weight * Math.pow(0.5, age / cls.halfLifeMs);
  }
  return total;
}

// 一个号的当前状态：给排序（level）、给展示（recentFailures、label）、给拦截（suspended）。
function view(entry, now = Date.now()) {
  const events = (Array.isArray(entry?.events) ? entry.events : []).filter(e => e && Number.isFinite(e.at) && now - e.at < KEEP_MS);
  const s = score(events, now);
  const suspended = !!(entry?.suspendedUntil && entry.suspendedUntil > now);
  const last = events[events.length - 1] || null;
  const recent = events.filter(e => now - e.at < 24 * HOUR).length;
  const level = Math.round(s * 100) / 100 >= 0.5 ? Math.round(s) : 0;
  const out = { level, score: Math.round(s * 100) / 100, recentFailures: recent, consecutiveAuth: Number(entry?.consecutiveAuth) || 0,
    suspended, suspendedUntil: suspended ? entry.suspendedUntil : null, suspendedReason: suspended ? entry.suspendedReason || '' : '',
    lastClass: last?.class || null, lastAt: last?.at || null, lastMessage: last?.message || '', lastSuccessAt: entry?.lastSuccessAt || null };
  out.label = describe(out);
  return out;
}

function describe(v) {
  if (!v) return '';
  if (v.suspended) {
    const until = new Date(v.suspendedUntil).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
    return `已暂时挂起（${v.suspendedReason || '连续登录失败'}，${until} 自动解除，成功一次也解除）`;
  }
  if (!v.recentFailures && !v.level) return '';
  const last = v.lastClass ? `，最近一次：${(CLASSES[v.lastClass] || CLASSES.unknown).label}` : '';
  return `近期失败 ${v.recentFailures} 次，当前降 ${v.level} 级${last}`;
}

function createAccountPenaltyStore({ dataDir, file, now = () => Date.now(), onSuspend = null, logger = console } = {}) {
  const target = file || path.join(dataDir, 'account-failure-penalty.json');
  let cache = null, cacheMtime = -1;
  const lastBySession = new Map();
  const mtimeOf = () => { try { return fs.statSync(target).mtimeMs; } catch { return 0; } };
  function load() {
    // 别的实例（或手动清理）改过文件就重读，避免整表覆盖丢掉对方的记录。
    const m = mtimeOf();
    if (cache && m === cacheMtime) return cache;
    cacheMtime = m;
    try { const raw = JSON.parse(fs.readFileSync(target, 'utf8')); cache = raw && raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts) ? raw : { accounts: {} }; }
    catch { cache = { accounts: {} }; }
    return cache;
  }
  // 只把本次改动的那个号合并进磁盘上的最新内容再写回：别的实例在这期间记下的其他号不会被整表覆盖，
  // 本次改动也不会被重读冲掉（同步 fs，读—合并—改名之间本进程不会穿插别的写）。
  function readDisk() {
    try { const raw = JSON.parse(fs.readFileSync(target, 'utf8')); return raw && raw.accounts && typeof raw.accounts === 'object' && !Array.isArray(raw.accounts) ? raw.accounts : {}; }
    catch { return {}; }
  }
  function save(key) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const mine = cache || { accounts: {} };
      const merged = key ? readDisk() : { ...mine.accounts };
      if (key) { if (mine.accounts[key]) merged[key] = mine.accounts[key]; else delete merged[key]; }
      cache = { ...mine, accounts: merged };
      const tmp = target + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, accounts: merged }, null, 1), 'utf8');
      fs.renameSync(tmp, target);
      cacheMtime = mtimeOf();
    } catch (error) { logger?.warn?.('[account-penalty] 保存失败', error.message); }
  }
  function recordFailure({ kind, id, message = '', cls, sessionId = null, at } = {}) {
    kind = normKind(kind);
    if (!KINDS.has(kind) || !id) return null;
    const t = Number(at) || now();
    const klass = CLASSES[cls] ? cls : classify(message);
    if (!CLASSES[klass]) return null; // neutral：与账号无关，不记
    if (sessionId) {
      const prev = lastBySession.get(sessionId);
      if (prev && prev.id === id && t - prev.at < DEDUPE_MS) return view(load().accounts[keyOf(kind, id)], t);
      lastBySession.set(sessionId, { id, at: t });
      if (lastBySession.size > 500) lastBySession.delete(lastBySession.keys().next().value);
    }
    const data = load(), k = keyOf(kind, id);
    const entry = data.accounts[k] || (data.accounts[k] = { kind, id, events: [] });
    entry.events = [...(Array.isArray(entry.events) ? entry.events : []).filter(e => e && Number.isFinite(e.at)).filter(e => t - e.at < KEEP_MS), { at: t, class: klass, message: String(message || '').replace(/\s+/g, ' ').slice(0, 120), ...(sessionId ? { sessionId: String(sessionId).slice(0, 8) } : {}) }].slice(-MAX_EVENTS);
    // 挂起到期后重新数「连续 3 次」，不因到期后的第一次登录失败立刻再挂 12 小时。
    if (entry.suspendedUntil && entry.suspendedUntil <= t) { entry.suspendedUntil = null; entry.suspendedReason = ''; entry.consecutiveAuth = 0; }
    entry.consecutiveAuth = klass === 'auth' ? (Number(entry.consecutiveAuth) || 0) + 1 : entry.consecutiveAuth || 0;
    let newlySuspended = false;
    if (klass === 'auth' && entry.consecutiveAuth >= SUSPEND_AFTER && !(entry.suspendedUntil > t)) {
      entry.suspendedUntil = t + SUSPEND_MS;
      entry.suspendedReason = `连续 ${entry.consecutiveAuth} 次登录/授权失败`;
      newlySuspended = true;
    }
    save(k);
    const v = view(entry, t);
    if (newlySuspended) { try { onSuspend?.({ kind, id, ...v }); } catch (error) { logger?.warn?.('[account-penalty] 挂起提醒失败', error.message); } }
    return v;
  }
  function recordSuccess({ kind, id, at } = {}) {
    kind = normKind(kind);
    if (!KINDS.has(kind) || !id) return false;
    for (const [sid, v] of lastBySession) if (v.id === id) lastBySession.delete(sid); // 成功后下一次失败照常计数
    const data = load(), k = keyOf(kind, id), entry = data.accounts[k];
    if (!entry || (!entry.events?.length && !entry.suspendedUntil && !entry.consecutiveAuth)) return false;
    data.accounts[k] = { kind, id, events: [], consecutiveAuth: 0, lastSuccessAt: Number(at) || now() };
    save(k);
    return true;
  }
  function penaltyOf(kind, id) { return view(load().accounts[keyOf(normKind(kind), id)], now()); }
  function clear(kind, id) { const data = load(), k = keyOf(normKind(kind), id); delete data.accounts[k]; save(k); return true; }
  function list() { const t = now(); return Object.values(load().accounts).map(e => ({ kind: e.kind, id: e.id, ...view(e, t) })).filter(v => v.level || v.suspended || v.recentFailures); }
  return { recordFailure, recordSuccess, penaltyOf, clear, list, file: target, reload: () => { cache = null; } };
}

// 给排序用的附加字段：level 计入排序等级（与共享等级相加），suspended 让自动选号跳过。
function rowFields(p) {
  if (!p || (!p.level && !p.suspended && !p.recentFailures)) return {};
  return { penaltyLevel: p.level || 0, penalty: { level: p.level || 0, recentFailures: p.recentFailures || 0, suspended: !!p.suspended,
    ...(p.suspendedUntil ? { suspendedUntil: p.suspendedUntil } : {}), lastClass: p.lastClass, label: p.label } };
}

module.exports = { CLASSES, SUSPEND_AFTER, SUSPEND_MS, classify, view, describe, createAccountPenaltyStore, rowFields, normKind };
