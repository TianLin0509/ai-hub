'use strict';
// 只使用本机被动额度读数，不发网络请求，不调整账号环境或出口。
const { rankClaudeAccounts } = require('./claude-launch-recommend');
const STALE_MS = 30 * 60 * 1000;
const LOW_7D = 20;
const known = row => row.spare5h !== null && row.spare7d !== null;
const plenty = row => row.planMultiplier === 1 && row.spare5h > 50 && row.spare7d > 30;
// 额度告急（2026-11-30 W5）：5h <15% 或 7d <10%，与 namedWarnings、main/team/service.js LOW_QUOTA_5H/7D 同口径。
// 02:30 实盘：账号22（5X，7d 只剩 1%，0 会话）靠会话数少排到第 1，压过 7d 剩 82% 的账号26，5 天 414 次撞限流。
const LOW_5H = 15, LOW_7D_WARN = 10;
const isLow = row => (row.spare5h != null && row.spare5h < LOW_5H) || (row.spare7d != null && row.spare7d < LOW_7D_WARN);
// 档位：0 Pro 充足 → 1 健康 5X → 2 健康 Pro → 3 额度未知 → 4 告急 5X → 5 告急 Pro。
// 先判告急：任一已知窗口告急（如 5h 剩 5%、7d 没读数）也进告急档，不混进「额度未知」（W5 返工 P2-A）。
// 未知排在告急之前只影响 order；recommendedId 仍只在已知号里挑（全未知返回 null），所以全池只剩已知告急号时照样能选到告急号。
const tier = row => plenty(row) ? 0 : isLow(row) ? (row.planMultiplier > 1 ? 4 : 5) : !known(row) ? 3 : row.planMultiplier > 1 ? 1 : 2;
function resetAt(value) {
  if (value === null || value === undefined || value === '') return null;
  const at = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(at) && at > 0 ? at : null;
}
// flagged 可以是 Set（旧调用）或 Map(id → 原因)：Map 时写出具体状态，如「会员到期（11-24 标记）」（2026-11-24）。
function excludedReason(row, account, flagReason) {
  if (row.flagged) return typeof flagReason === 'string' && flagReason ? flagReason : '风控观察中';
  if (account?.error) return '账号异常：' + String(account.error).slice(0, 60);
  if ([row.spare5h, row.spare7d].some(v => v !== null && v <= 0)) return '额度用完';
  return null;
}
const shareRank = row => (Number(row.sharedRank) || 0) + (Number(row.penaltyLevel) || 0);
// 0 已知健康 → 1 额度未知 → 2 额度告急；7d 剩 5% 的非共享号不再压过 7d 剩 80% 的共享号。
const healthRank = row => isLow(row) ? 2 : known(row) ? 0 : 1;
// 新成员只在 23、27 两个号之间来回落，各落 3 个、一起撞 5 小时额度。现在：
// ① siblingCount：同一负责人名下已在这个号上的成员数，同组先分到不同号，号不够分才同号（强约束，排在档位之前）；
// ② 同档内按「余量 × 档位倍数 ÷ (在跑会话 + 1)」挑最空的号；空闲会话不烧额度，只按 1/3 计；
// ③ Pro 充足档要求在跑会话 ≤1（与看板绿框 11-01 口径一致），挂满在跑会话的 Pro 号降回普通 Pro 档。
const siblings = row => Number(row.siblingCount) || 0;
const load = row => { const running = Number(row.running) || 0; return running + Math.max(0, (Number(row.activeSessions) || 0) - running) / 3; };
// 读数过期（>30 分钟没读到）时的保守估计：号上没有在跑会话，旧读数只会偏低（额度只回不减），照用；
// 有在跑会话，余量可能已被烧掉，按一半算。既不会因为旧的满额读数排到最前，也不会永远排在最后。
const STALE_RUNNING_FACTOR = 0.5;
function capacity(row) {
  if (!known(row)) return -1;
  const spare = Math.min(row.spare5h, row.spare7d) * (Number(row.planMultiplier) || 1);
  const factor = row.stale && (Number(row.running) || 0) > 0 ? STALE_RUNNING_FACTOR : 1;
  return spare * factor / (load(row) + 1);
}
const loadTier = row => { const t = tier(row); return t === 0 && (Number(row.running) || 0) > 1 ? 2 : t; };
// 12-03 起虽有「余量 ÷ 负载」，但它排在共享等级之后：12-04 00:45 账号30 挂着 8 个会话照样被派入，同刻共享号 25、26、28 新派 0 个；
// 现在负载也折成等级，和共享等级、失败降级相加：每 3 个在跑会话（空闲按 1/3 计）降 1 级。
// 号都闲时与 11-29 规则一致（非共享 → 共享 → 尽量避开）；非共享号挂到 3 个在跑就与空闲共享号同级、再比余量 ÷ 负载，
// 挂到 6 个排到空闲共享号之后。忙的号只是靠后，号不够时照样能派；额度健康档（W7）仍先比。
const LOAD_STEP = 3;
const loadRank = row => Math.floor(load(row) / LOAD_STEP);
const effRank = row => shareRank(row) + loadRank(row);
function compare(a, b) {
  return healthRank(a) - healthRank(b) || effRank(a) - effRank(b) || siblings(a) - siblings(b) || loadTier(a) - loadTier(b)
    || capacity(b) - capacity(a) || shareRank(a) - shareRank(b) || a.activeSessions - b.activeSessions
    || (a.resets7dAt ?? Infinity) - (b.resets7dAt ?? Infinity)
    || String(a.id).localeCompare(String(b.id));
}
// 点名回执写明余量和重置时间（2026-12-05：账号22 被点名 4 次 3 次撞墙，回执没有任何额度提示）。
const hhmm = at => new Date(at).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
function quotaBrief(row, now = Date.now()) {
  if (row.spare5h == null && row.spare7d == null) return '额度读数缺失';
  const reset5 = row.resets5hAt && row.resets5hAt > now ? `，${hhmm(row.resets5hAt)} 重置` : '';
  const age = row.readAt ? Math.round((now - row.readAt) / 60000) : null;
  return `5h 剩 ${row.spare5h ?? '?'}%${reset5}；7d 剩 ${row.spare7d ?? '?'}%${row.stale ? (age != null ? `；读数 ${age} 分钟前，可能已变` : '；没有读数时间') : ''}`;
}
function reason(row, explicit = false, now = Date.now()) {
  if (explicit) return reasonBase(row, true) + `（${quotaBrief(row, now)}）`;
  return reasonBase(row, false);
}
function reasonBase(row, explicit = false) {
  const shared = (row.shared ? `，${typeof row.shared === 'string' ? row.shared : '共享号'}` : '') + (row.penalty?.label && !row.penalty.suspended ? '，' + row.penalty.label : '');
  return `${row.label || row.id}：${explicit ? '点名账号，' : ''}${plenty(row) ? 'Pro 充足' : row.planMultiplier > 1 ? row.planMultiplier + 'X 可用' : known(row) ? 'Pro 可用' : '额度未知'}${!explicit && isLow(row) ? `，额度偏低（5h 剩 ${row.spare5h ?? '?'}%，7d 剩 ${row.spare7d ?? '?'}%）` : ''}，${row.activeSessions} 个会话${!explicit && loadRank(row) ? `（在跑会话多，排序降 ${loadRank(row)} 级）` : ''}${row.stale && row.readAt && !explicit ? '（额度读数已过期，按保守估计排）' : ''}${!explicit && row.siblingCount ? `；同组已有 ${row.siblingCount} 位成员在这个号上（同等条件的号同组都已占了，号不够分才同号）` : ''}${shared}`;
}
function namedWarnings(row) {
  const out = [];
  if (row.flagged) out.push(typeof row.flagged === 'string' ? row.flagged : '风控观察中');
  if (row.shared) out.push(typeof row.shared === 'string' ? row.shared : '共享号');
  if (row.penalty?.label) out.push(row.penalty.label);
  if (typeof row.excluded === 'string' && row.excluded.startsWith('账号异常')) out.push(row.excluded);
  if ([row.spare5h, row.spare7d].some(v => v !== null && v !== undefined && v <= 0)) out.push('额度已用完，发出去可能要等重置');
  else if (isLow(row)) out.push(`额度偏低（5h 剩 ${row.spare5h ?? '?'}%，7d 剩 ${row.spare7d ?? '?'}%）`);
  return out;
}
// shared：Map(id → { label, rank })，共享号属性；blocked：Map(id → 原因)，号本身用不了（会员到期、封禁、登录过期），点名也拦。
// penalty：Map(id → core/account-failure-penalty.js 的 view)，派活失败降权；挂起的号自动选号排除，点名照用只提示。
function accountStatus({ accounts = [], sessions = [], flagged = new Set(), shared = new Map(), blocked = new Map(), penalty = new Map(), now = Date.now(), account } = {}) {
  const byId = new Map(accounts.map(a => [a.profileId, a]));
  const normalized=accounts.map(a=>({...a,usage5h:a.usage5h?{...a.usage5h,resetsAt:resetAt(a.usage5h.resetsAt)}:null,
    usage7d:a.usage7d?{...a.usage7d,resetsAt:resetAt(a.usage7d.resetsAt)}:null}));
  const ranking = rankClaudeAccounts({ accounts:normalized, sessions, flagged, shared, now });
  const rows = ranking.rows.map(r => {
    const source = byId.get(r.id) || {}, readAt = Number(source.lastSeen) || 0;
    const row = { id: r.id, label: source.profileLabel || r.id, planMultiplier: r.planMultiplier || 1,
      spare5h: r.spare5h, spare7d: r.spare7d, readAt, stale: !readAt || now - readAt > STALE_MS,
      activeSessions: r.running + r.idle, running: r.running, resets7dAt: resetAt(source.usage7d?.resetsAt), resets5hAt: resetAt(source.usage5h?.resetsAt),
      excluded: excludedReason(r, source, flagged.get?.(r.id)),
      ...(r.flagged ? { flagged: flagged.get?.(r.id) || '风控观察中' } : {}),
      ...(shared.has?.(r.id) ? { shared: shared.get(r.id)?.label || '共享号', sharedRank: shared.get(r.id)?.rank || 1 } : {}),
      ...(blocked.get?.(r.id) ? { blocked: blocked.get(r.id) } : {}),
      ...require('./account-failure-penalty').rowFields(penalty.get?.(r.id)) };
    if (!row.excluded && row.penalty?.suspended) row.excluded = row.penalty.label;
    // 号本身用不了（会员到期、封禁、登录过期）：自动选号同样排除，不进 rank / order（2026-11-30 W3：账号9 登录过期仍被排进选号，建出空 worktree 才失败）。
    if (!row.excluded && row.blocked) row.excluded = row.blocked;
    row.reason = reason(row); return row;
  });
  const eligible = rows.filter(r => !r.excluded).sort(compare);
  eligible.forEach((r, i) => { r.rank = i + 1; });
  const named = account ? rows.find(r => r.id === account) : null;
  if (account && !named) throw new Error('点名账号不在 Hub 账号列表里');
  if (named?.blocked) throw new Error(`点名账号用不了：${named.blocked}`);
  const chosen = named || eligible.find(known) || null;
  const lowQuota = !eligible.length || (!eligible.some(plenty) && eligible.filter(known).length > 0 && eligible.filter(known).every(r => r.spare7d < LOW_7D));
  const warn = named ? namedWarnings(named) : [];
  return { recommendedId: chosen?.id || null, reason: chosen ? reason(chosen, !!named, now) + (warn.length ? '；提示：' + warn.join('；') : '') : '没有可确认额度的账号，沿用 Hub 默认账号',
    order: eligible.map(r => r.id), lowQuota, rows: [...eligible, ...rows.filter(r => r.excluded)] };
}
function assignAccounts(status, n) {
  if (!status?.recommendedId) return [];
  const pool = status.rows.filter(r => !r.excluded && known(r)).map(r => ({ ...r })), out = [];
  for (let i = 0; i < n && pool.length; i++) {
    pool.sort(compare); const pick = pool[0]; out.push(pick.id); pick.activeSessions++; pick.running++; pick.siblingCount = (Number(pick.siblingCount) || 0) + 1;
  }
  return out;
}
function describeStatus(status) {
  const clock = at => at ? new Date(at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '没有读数';
  return { recommendedId: status.recommendedId, reason: status.reason, order: status.order, lowQuota: status.lowQuota,
    accounts: status.rows.map(r => ({ id: r.id, label: r.label, plan: r.planMultiplier > 1 ? r.planMultiplier + 'X' : 'Pro',
      spare5h: r.spare5h, spare7d: r.spare7d, reading: (r.stale && r.readAt ? '上次读数 ' : '读数 ') + clock(r.readAt),
      resets7dAt: r.resets7dAt, activeSessions: r.activeSessions, rank: r.rank || null, reason: r.reason,
      ...(r.shared ? { shared: r.shared } : {}), ...(r.blocked ? { blocked: r.blocked } : {}), ...(r.penalty ? { penalty: r.penalty } : {}),
      ...(r.excluded ? { excluded: r.excluded } : {}) })),
    note: '自动选号排除风控、暂停、异常、耗尽账号；先看额度健康：额度偏低（5h <15% 或 7d <10%）的号排在所有健康号（含健康共享号）之后，只剩它们时才选，额度未知的排在健康号之后、偏低号之前；同等健康时，共享号排在非共享号之后，标了尽量避开的再往后；派活失败一次降一级（与共享等级相加），成功清零、随时间回升，连续 3 次登录失败暂时挂起 12 小时；再按 Pro 充足（5h >50%、7d >30%）优先，其次 5X，再次 Pro；在跑会话每 3 个降 1 级（空闲按 1/3 计，与共享、失败等级相加，忙的号靠后但不排除）；同等先比余量 ÷ 负载，再会话少，再 7d 重置近；自动推荐与批量分配只挑 5h、7d 双窗都有读数的号；全缺读数时这里不推荐，由派工按健康与共享等级兜底。点名账号只在会员到期、封禁、登录过期时拦下，风控观察、暂停、共享、额度低、失败降级或挂起只提示不拦。' };
}
module.exports = { quotaBrief, LOAD_STEP, loadRank, effRank, capacity, STALE_RUNNING_FACTOR, STALE_MS, LOW_7D, LOW_5H, LOW_7D_WARN, isLow, healthRank, accountStatus, assignAccounts, describeStatus, compare, namedWarnings, reason, resetAt };
