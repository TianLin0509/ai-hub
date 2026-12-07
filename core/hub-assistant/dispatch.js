'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { compare, reason, namedWarnings, isLow, loadRank } = require('../claude-account-pick');
const TYPES = ['追加任务', '相关并行', '无关新建'];
const GRANT_TTL_MS = 24 * 3600 * 1000;
const key = value => String(value || '').replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
function candidates(sessions, taskGroups, { cwd, group, relatedSessionId } = {}) {
  const sameGroup = new Set(taskGroups.filterSessions(sessions, group).map(s => s.id));
  return sessions.map(s => {
    const reasons = [];
    if (relatedSessionId === s.id) reasons.push('指定原会话');
    if (group && sameGroup.has(s.id)) reasons.push('同一任务组');
    if (cwd && key(cwd) === key(s.cwd)) reasons.push('同一工作目录');
    return { sessionId: s.id, title: s.title || s.name, cwd: s.cwd, status: s.status,
      groupIds: taskGroups.groupsForSession(s.id), reasons, score: reasons.length,
      lastActiveAt: Math.max(0,...['lastOutputTime','lastOutputAt','updatedAt','createdAt','lastMessageTime','lastCompletedAt','spawnedAt'].map(k=>Number(s[k])||Date.parse(s[k])||0)) };
  }).sort((a, b) => b.score - a.score || b.lastActiveAt - a.lastActiveAt).slice(0, 8);
}
function findAccount(rows, account) {
  const ref = String(account).trim(), byId = rows.find(r => r.id === ref);
  if (byId) return byId;
  const num = (/^(?:账号|帐号)?\s*(\d+)$/.exec(ref) || [])[1];
  const label = r => String(r.label || '').trim();
  const hits = rows.filter(r => label(r) === ref || (num && Number(r.no) === Number(num)) || (num && new RegExp('^(?:账号|帐号)\\s*' + num + '(?!\\d)').test(label(r))));
  if (hits.length === 1) return hits[0];
  const list = rows.slice(0, 30).map(r => r.label ? `${r.label}（${r.id}）` : r.id).join('、');
  throw Error(hits.length ? `「${ref}」命中 ${hits.length} 个账号，请填 id：` + hits.map(r => `${r.label}（${r.id}）`).join('、')
    : `点名账号「${ref}」不在 Hub 账号列表里；可选：${list}`);
}
// 账号-模型匹配（2026-11-30 W3）：Fable 5.2 只有 5X/Max 号能直接跑，Pro 号启动 2 秒就 429 credits_required（账号16 实测）。
const FABLE_RE = /^(?:fable|claude-fable)(?:$|[-_\[])/i;
function fableRequiresMultiX(kind, model) { return kind === 'claude' && FABLE_RE.test(String(model || '').trim()); }
const FABLE_NO_MULTI_X = 'Fable 模型需要 5X/Max 账号（Pro 账号会报 credits_required），当前没有可用 5X 账号；可换用 Opus/Sonnet 或指定可用 5X 号';
const FABLE_PRO_WARN = 'Pro 账号通常无法直接跑 Fable（需 5X 或 usage credits），可能几秒报错';
const proPlan = r => (Number(r.planMultiplier) || 1) <= 1;
// ctx.siblings：Map(账号 id → 同一负责人名下已在这个号上的成员数)，见 core/account-siblings.js；同组先分到不同号（2026-12-03）。
function chooseAccount(kind, account, inventory, model = '', ctx = {}) {
  if(inventory?.backends?.[kind]==='api'){
    if(account)throw Error('当前使用 API 后端，不能指定订阅账号');
    return{account:null,reason:'沿用 Hub API 后端配置'};
  }
  const rows = (inventory?.[kind]?.rows || (kind === 'claude' ? inventory?.rows : []) || []).map(r => ({
    planMultiplier:1,activeSessions:0,resets7dAt:null,spare5h:null,spare7d:null,...r,
    siblingCount: Number(ctx?.siblings?.get?.(r.id)) || 0 }));
  const isThirdPartyModel = kind === 'gemini' && /^(?:claude|gpt)/i.test(String(model || '').trim());
  const bucket5h = r => (isThirdPartyModel && r.thirdPartySpare5h !== undefined) ? r.thirdPartySpare5h : r.spare5h;
  const bucket7d = r => (isThirdPartyModel && r.thirdPartySpare7d !== undefined) ? r.thirdPartySpare7d : r.spare7d;
  // Codex 免费号（plan=free）跑不了 Hub 默认高档模型（「codex 3-gujiaqi」7 秒失败），自动选号同样跳过。点名照用、只提示。
  const freeCodex = r => kind === 'codex' && r.plan === 'free';
  // Fable 自动选号只在 5X/Max 号里挑（与 Codex 免费号对称）；点名 Pro 号不拦，只提示。
  const fable = fableRequiresMultiX(kind, model);
  const unavailable = r => r.excluded || r.blocked || r.flagged || r.error || r.penalty?.suspended || freeCodex(r) || [bucket5h(r), bucket7d(r)].some(v => v != null && v <= 0);
  // 风控观察、暂停、共享号、额度低或用完、额度读取失败一律放行，只在回执里提示。
  const namedRow = ref => {
    const row = findAccount(rows, ref);
    if (row.blocked) throw Error(`点名账号「${row.label || row.id}」用不了：${row.blocked}`);
    const warn = namedWarnings({ ...row, spare5h: bucket5h(row), spare7d: bucket7d(row) });
    if (row.error && !warn.some(w => w.startsWith('账号异常'))) warn.push('额度读取失败：' + String(row.error).slice(0, 60));
    if (freeCodex(row)) warn.push('ChatGPT 免费号，多数 Codex 模型不支持，作业可能几秒就失败');
    if (fable && proPlan(row)) warn.push(FABLE_PRO_WARN);
    return { row, tail: warn.length ? '；提示：' + warn.join('；') : '' };
  };
  // 自动挑号：共享号排在非共享号之后（sharedRank），不排除。
  // 排序等级 = 共享等级 + 失败降级（失败 1 次降 1 级，成功清零、随时间回升）。
  const byShare = (a, b) => (Number(a.sharedRank) || 0) + (Number(a.penaltyLevel) || 0) - (Number(b.sharedRank) || 0) - (Number(b.penaltyLevel) || 0);
  // 0 已知健康 → 1 额度未知 → 2 额度告急（5h <15% 或 7d <10%，只剩它们时才选）；耗尽（≤0）已在 unavailable 里排除。
  // knownFn：Codex 两个窗口都有读数才算已知；Antigravity 任一窗口有读数即算已知（沿用原排序口径）。
  const health = (r, knownFn) => isLow({ spare5h: bucket5h(r), spare7d: bucket7d(r) }) ? 2 : knownFn(r) ? 0 : 1;
  const byHealth = knownFn => (a, b) => health(a, knownFn) - health(b, knownFn);
  const geminiKnown = r => bucket7d(r) != null || bucket5h(r) != null;
  // Antigravity（gemini）：点名账号检查可用性（拦风控/额度用完/报错）；不点名时绝不静默回落到不可用的默认号。
  if (kind === 'gemini' && rows.length) {
    if (account) {
      const { row, tail } = namedRow(account);
      return { account: row.id, reason: `${row.label || row.id}：点名账号${tail}` };
    }
    const pool = rows.filter(r => !unavailable(r));
    if (!pool.length) throw Error('没有可用的 Antigravity 账号');
    const allUnknown = !pool.some(geminiKnown);
    const defaultId = inventory?.gemini?.defaultId || 'default';
    const defaultRow = pool.find(r => r.id === defaultId);
    const byTier = (a, b) => byHealth(geminiKnown)(a, b) || byShare(a, b);
    const hasSiblings = pool.some(r => r.siblingCount > 0);
    if (allUnknown && !hasSiblings) {
      // 共享号（11-29）：池里有共享号时不沿用「当前号」（它可能正是共享号），按共享等级挑具体号。
      if (rows.some(r => r.sharedRank || r.penaltyLevel)) {
        const lv = r => (Number(r.sharedRank) || 0) + (Number(r.penaltyLevel) || 0), minRank = Math.min(...pool.map(lv));
        const tierPool = pool.filter(r => lv(r) === minRank);
        const preferred = tierPool.find(r => r.id === defaultId) || tierPool[0];
        return { account: preferred.id, reason: `${preferred.label || preferred.id}：额度未知，按共享等级挑的 Antigravity 账号${minRank ? '（只剩共享号）' : ''}` };
      }
      if (pool.length === rows.length) {
        return { account: null, reason: '沿用 Hub 当前 Antigravity 账号' };
      }
      const preferred = defaultRow || pool[0];
      return { account: preferred.id, reason: `${preferred.label || preferred.id}：排除不可用账号后的可用 Antigravity 账号` };
    }
    // 单开优先用健康的默认号。同档有更少同组占用时按号池分流。
    if (defaultRow && health(defaultRow, geminiKnown) === 0 && !defaultRow.sharedRank && !defaultRow.penaltyLevel
      && !pool.some(r => byTier(r, defaultRow) === 0 && r.siblingCount < defaultRow.siblingCount))
      return { account: defaultRow.id, reason: `${defaultRow.label || defaultRow.id}：Hub 默认 Antigravity 账号` };
    pool.sort((a, b) => byTier(a, b) || a.siblingCount - b.siblingCount
      || (a.activeSessions || 0) - (b.activeSessions || 0)
      || (bucket7d(b) ?? bucket5h(b) ?? -1) - (bucket7d(a) ?? bucket5h(a) ?? -1)
      || (bucket5h(b) ?? -1) - (bucket5h(a) ?? -1)
      || String(a.id).localeCompare(String(b.id)));
    const row = pool[0];
    return { account: row.id, reason: `${row.label || row.id}：Antigravity 号池，${row.activeSessions || 0} 个会话${allUnknown ? '，额度未知' : ''}${row.penalty?.label ? '，' + row.penalty.label : ''}` };
  }
  if (!['claude', 'codex'].includes(kind)) {
    if (account) throw Error('这个后端不支持指定订阅账号');
    return { account: null, reason: '沿用该后端默认配置' };
  }
  if (account) {
    const { row, tail } = namedRow(account);
    account = row.id;
    return { account, reason: (kind === 'claude' ? reason(row, true) : `${row.label || account}：点名账号，${row.activeSessions || 0} 个会话`) + tail };
  }
  const pool = rows.filter(r => !unavailable(r) && !(fable && proPlan(r)));
  // 没有号池读数的场合（公司版、旧调用）照旧沿用默认配置。
  if (fable && !pool.length && (rows.length || inventory?.backends)) throw Error(FABLE_NO_MULTI_X);
  if (kind === 'claude') {
    if(pool.length&&!pool.some(r=>r.spare5h!==null&&r.spare7d!==null)){
      // 共享号（11-29）：沿用 Hub 默认号可能越过非共享号落到共享号上；池里有共享号时挑一个具体的非共享号（或最低共享等级）。
      // 看原始 rows：默认号若是共享号且已被过滤（暂停、风控、报错），沿用默认号就会落回它（复审 P2）。
      // Fable 不沿用默认号（默认号可能是 Pro），在 5X 池里挑具体的号。
      // 有号被排除（登录过期、封禁、风控、耗尽……）时也落具体号（返工 P1-③）：默认号可能正是被排除的那个，沿用会落回过期号。
      // 有号只读到一个窗口且已告急（如 5h 剩 5%）时也落具体号（W7 返工 P2）：沿用默认号可能正落在告急号上。
      const lowKnown=pool.some(r=>health(r,()=>false)===2);
      // 同组已有成员在用某个号时不再笼统沿用默认号（审查 P1）：默认号可能正是同组已占的那个，落到具体号上分开。
      const hasSiblings=pool.some(r=>r.siblingCount>0);
      if(!fable&&!lowKnown&&!hasSiblings&&pool.length===rows.length&&!rows.some(r=>r.sharedRank||r.penaltyLevel||loadRank(r)))return{account:null,reason:'没有可确认额度的账号，沿用 Hub 默认账号'};
      // 先按健康（未知 → 告急）再按共享等级分档；默认号在最好那档、且不在共享或降级档才保持用它，不随字母序跳走（W3 Opus P2-1）。
      // 12-05 软排序：缺窗兜底同样把在跑负载折成等级（每 3 个在跑降 1 级），与共享、降级相加；默认号只在同等条件下优先（Codex 复审 P2-3）。
      const eff=r=>(Number(r.sharedRank)||0)+(Number(r.penaltyLevel)||0)+loadRank(r);
      const ordered=pool.slice().sort((a,b)=>byHealth(()=>false)(a,b)||eff(a)-eff(b)||a.siblingCount-b.siblingCount||(a.running||0)-(b.running||0)||(a.activeSessions||0)-(b.activeSessions||0)||String(a.id).localeCompare(String(b.id)));
      const sameTier=r=>health(r,()=>false)===health(ordered[0],()=>false)&&eff(r)===eff(ordered[0])&&r.siblingCount===ordered[0].siblingCount;
      const defaultRow=pool.find(r=>r.id===inventory?.[kind]?.defaultId&&!r.sharedRank&&!r.penaltyLevel&&!loadRank(r)&&sameTier(r));
      const pick=defaultRow||ordered[0];
      return{account:pick.id,reason:`${pick.label||pick.id}：${isLow(pick)?`额度偏低（5h 剩 ${pick.spare5h??'?'}%，7d 剩 ${pick.spare7d??'?'}%）`:'额度未知'}，${defaultRow?'Hub 默认账号可用，保持用它':rows.some(r=>r.sharedRank||r.penaltyLevel)?'按共享等级挑的号':'避开不可用账号挑的号'}${pick.sharedRank?'（只剩共享号）':''}`};
    }
    pool.sort(compare);
  }
  else pool.sort((a, b) => byHealth(r => r.spare5h != null && r.spare7d != null)(a, b) || byShare(a, b) || a.siblingCount - b.siblingCount
    || (a.activeSessions || 0) - (b.activeSessions || 0) || (b.spare7d ?? -1) - (a.spare7d ?? -1) || String(a.id).localeCompare(String(b.id)));
  const row = pool[0];
  if (!row && rows.length) throw Error('没有可用的 ' + kind + ' 账号');
  return { account: row?.id || null, reason: row ? kind === 'claude' ? reason(row) : `${row.label || row.id}：Codex 号池，${row.activeSessions || 0} 个会话${row.siblingCount ? `，同组已有 ${row.siblingCount} 位成员在这个号上（号不够分才同号）` : ''}${row.penalty?.label ? '，' + row.penalty.label : ''}` : '没有号池读数，沿用 Hub 默认账号' };
}
function launchOptions(kind, action, inventory, ctx = {}) {
  const picked = chooseAccount(kind, action.account, inventory, action.model, ctx), opts = {};
  if (action.cwd !== undefined) {
    if (typeof action.cwd !== 'string' || !path.isAbsolute(action.cwd) || !fs.statSync(action.cwd, { throwIfNoEntry: false })?.isDirectory()) throw Error('工作目录必须是已存在的绝对目录');
    opts.cwd = action.cwd;
  }
  if (picked.account && kind === 'claude') Object.assign(opts, { claudeProfile: picked.account, claudeAccountSwitchable: true });
  if (picked.account && kind === 'codex') Object.assign(opts, { codexProfile: picked.account, codexAccountPinned: true, codexAutoSwitch: true });
  if (picked.account && kind === 'gemini') opts.antigravityProfile = picked.account;
  return { opts, ...picked };
}
function pickAccount({kind,exclude=[],model=''}={},inventory={}){
  if(!['claude','codex','gemini'].includes(kind))throw Error('挑号只支持 Claude / Codex / Antigravity');
  const excluded=new Set(exclude),rows=(inventory[kind]?.rows||(kind==='claude'?inventory.rows:[])||[]).filter(r=>!excluded.has(r.id));
  // 接力不能回落至可能正被排除的默认号；返回 null 由健康模块报告无号可用。
  if(!rows.length)return{id:null,reason:'没有符合规则的接力账号'};
  try{
    const picked=chooseAccount(kind,null,{...inventory,[kind]:{...inventory[kind],rows}},model);
    return{id:picked.account,reason:picked.account?picked.reason:'没有可确认额度的接力账号'};
  }catch(error){return{id:null,reason:error.message};}
}
function teamPrompt(text) {
    return `【前台相关并行派工】前台已代批。请由你担任原任务负责人，按 hub-driver skill 提交组队计划；Hub 会根据可信派工记录代批，成员人数不设常规上限（只有 100 的安全阀）。请先明确原任务与新增任务的分工边界。\n${text}`;
}
// 2026-11-18 前台纯派活：前台 create_session 新开的会话就是这件活的负责人，任务正文后面追加这段负责人守则。
const LEAD_RULES = '【负责人守则】你是这件活的负责人，对它全权负责：小活自己干，大活可以按 hub-driver skill 组队。'
  + '干完交卷时，第一段写结论；附上证据（产物路径、作业卡数或提交号）；要用户定的事单独写一行，并给出你的推荐。'
  + '中途没有结果变化时，这一轮只输出 [[hub:no-update]]。';
// 2026-11-22 hub 命令：负责人要另开会话、点名模型账号、给别的会话发话时用它，缺能力就说「Hub 缺 X」，不绕路。
function hubHint() {
  const file = require('node:path').join(require('../data-dir').getHubDataDir(), 'team', process.platform === 'win32' ? 'hub.cmd' : 'hub.sh');
  return require('node:fs').existsSync(file) ? `另开会话、点名模型账号、给别的会话发话用 \`"${file}" help\` 查用法；成员交卷、你验收后用 \`hub session close --id <编号>\` 关掉它，回收内存和账号并发额度（可恢复）；没有的能力直接告诉用户「Hub 缺 X」，不用后台命令行绕路。` : '';
}
function leadPrompt(text) {
  return `${text}

${LEAD_RULES}${hubHint()}`;
}
function runtime(session) {
  return { account: (session?.kind === 'codex' ? session.codexProfile : /^gemini/.test(session?.kind || '') ? session.antigravityProfile : session?.claudeProfile) || null,
    kind: session?.kind || null, model: require('../session-capabilities').sessionModelId(session) || null, effort: session?.effort || null, cwd: session?.cwd || null };
}
module.exports = { TYPES, GRANT_TTL_MS, fableRequiresMultiX, candidates, findAccount, chooseAccount, pickAccount, launchOptions, teamPrompt, leadPrompt, LEAD_RULES, runtime };
