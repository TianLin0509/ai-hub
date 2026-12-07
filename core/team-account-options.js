'use strict';
const {accountStatus,resetAt}=require('./claude-account-pick');

// 组队 CLI 和批准弹窗共用现有账号列表与看板额度，不触发登录或额度刷新。
// shareOf(kind, id) → 共享号视图 { label, rank } 或 null；blockedOf(kind, id) → 号本身用不了的原因（会员到期、封禁、登录过期），点名也拦。
function teamAccountOptions({ usage = {}, ranking = {}, codexProfiles = [], antigravityProfiles, antigravityDefault = 'default', claudeDefault = '', sessions = [], isFlagged = () => false,
  shareOf = () => null, blockedOf = () => '', penaltyOf = () => null, backends = {} } = {}) {
  const safe = (fn, ...args) => { try { return fn(...args) || null; } catch { return null; } };
  const extra = (kind, id) => { const share = safe(shareOf, kind, id), blocked = safe(blockedOf, kind, id);
    // 派活失败降权（2026-11-29）：penaltyLevel 计入排序等级，penalty 给 hub accounts / 账号栏展示「近期失败 N 次，当前降 X 级」。
    return { ...(share ? { shared: share.label || '共享号', sharedRank: Number(share.rank) || 1 } : {}), ...(blocked ? { blocked, excluded: blocked } : {}),
      ...require('./account-failure-penalty').rowFields(safe(penaltyOf, kind, id)) }; };
  // isFlagged 可以返回原因文字（2026-11-24 账号状态）：组队与点名时写清「会员到期」等，而不是笼统的风控。
  const flaggedClaude=new Map();
  for(const a of usage.claude||[]){const why=isFlagged('claude',a.profileId);if(why)flaggedClaude.set(a.profileId,typeof why==='string'?why:'风控观察中');}
  const sharedClaude=new Map(),blockedClaude=new Map();
  for(const a of usage.claude||[]){const s=safe(shareOf,'claude',a.profileId),b=safe(blockedOf,'claude',a.profileId);
    if(s)sharedClaude.set(a.profileId,{label:s.label||'共享号',rank:Number(s.rank)||1});if(b)blockedClaude.set(a.profileId,b);}
  const penaltyClaude=new Map();
  for(const a of usage.claude||[]){const p=safe(penaltyOf,'claude',a.profileId);if(p)penaltyClaude.set(a.profileId,p);}
  const pick=accountStatus({accounts:usage.claude||[],sessions,flagged:flaggedClaude,shared:sharedClaude,blocked:blockedClaude,penalty:penaltyClaude});
  // no：右侧栏的固定序号（core/account-seq.js），点名「账号N」与回执都按它认。
  const claudeSeq=new Map((usage.claude||[]).map(a=>[a.profileId,Number(a.seq)||null]));
  // defaultId（W5 返工 P2-B）：Hub 默认 Claude 号；额度全未知、有号被排除时派工优先保持用它（dispatch.chooseAccount）。
  const claude = { recommendedId: pick.recommendedId, order:pick.order, reason:pick.reason, ...(claudeDefault ? { defaultId: claudeDefault } : {}), rows:pick.rows.map(r=>({...r,no:claudeSeq.get(r.id)||null,
    plenty:r.planMultiplier===1&&r.spare5h>50&&r.spare7d>30,usable:!r.excluded,
    flagged:flaggedClaude.get(r.id)||false})) };
  const spare = window => {
    if(!Number.isFinite(window?.pct))return null;
    const reset=resetAt(window.resetsAt);
    return reset!==null&&reset<=Date.now()?100:Math.max(0,Math.min(100,100-window.pct));
  };
  const codexUsage = new Map((usage.codex || []).map(a => [a.profileId, a]));
  const codex = { rows: codexProfiles.map(p => {
    const row = codexUsage.get(p.id);
    return { id: p.id, label: p.label || row?.profileLabel || p.id, no: Number(row?.seq) || null,
      spare5h: spare(row?.usage5h), spare7d: spare(row?.usage7d),
      activeSessions: sessions.filter(s => /^codex(?:-resume)?$/.test(s.kind) && s.codexProfile === p.id
        && !['dormant', 'exited', 'closed'].includes(s.status)).length,
      // plan：OpenAI 官方套餐（free / plus / pro …）。free 号跑不了 Hub 默认的高档模型，自动选号跳过（2026-11-29「codex 3-gujiaqi」7 秒失败）。
      ...(row?.plan ? { plan: String(row.plan).toLowerCase() } : {}),
      flagged: isFlagged('codex', p.id), error: row?.error || '', ...extra('codex', p.id) };
  }) };
  let gemini = { rows: [] };
  try {
    const agyUsage = new Map((usage.antigravity || []).map(a => [a.profileId, a]));
    gemini = { defaultId: antigravityDefault || 'default', rows: require('./antigravity-subscription-profiles').normalizeProfiles(antigravityProfiles).map((p, i) => {
      const row = agyUsage.get(p.id);
      const gemGroup = (row?.groups || []).find(g => g.id === 'gemini') || null;
      const tpGroup = (row?.groups || []).find(g => g.id === 'thirdParty') || null;
      const w5h = gemGroup?.usage5h || row?.usage5h || null;
      const w7d = gemGroup?.usage7d || row?.usage7d || null;
      return {
        id: p.id, label: p.label || row?.profileLabel || p.id, no: Number(row?.seq) || i + 1,
        spare5h: spare(w5h), spare7d: spare(w7d),
        thirdPartySpare5h: spare(tpGroup?.usage5h), thirdPartySpare7d: spare(tpGroup?.usage7d),
        activeSessions: sessions.filter(s => /^gemini(?:-resume)?$/.test(s.kind) && (s.antigravityProfile || 'default') === p.id
          && !['dormant', 'exited', 'closed'].includes(s.status)).length,
        flagged: isFlagged('gemini', p.id), error: row?.error || '', ...extra('gemini', p.id),
      };
    }) };
  } catch {}
  return { ...claude, claude, codex, gemini, backends };
}

module.exports = { teamAccountOptions };
