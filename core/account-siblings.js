'use strict';
// 12-02 晚实况：m3、m4、m6 都落在账号27，m1、m5、m7 都落在账号23，23:51 一起撞 5 小时额度。
// 这里数出某个负责人名下「还活着的」成员各占了哪个号，挑号时同组成员已占的号往后排，号不够分才同号。
// 成员来源两路：hub session new 建的子会话（hub-cli 谱系），hub-team 招的成员（组队名单）。

const DEAD = new Set(['dormant', 'closed', 'exited']);
const accountField = kind => kind === 'codex' ? 'codexProfile' : /^gemini/.test(String(kind || '')) ? 'antigravityProfile' : 'claudeProfile';
const sameFamily = (kind, sessionKind) => {
  const k = String(sessionKind || '');
  if (kind === 'codex') return /^codex(?:-resume)?$/.test(k);
  if (/^gemini/.test(String(kind || ''))) return /^gemini(?:-resume)?$/.test(k);
  return /^claude(?:-resume)?$/.test(k);
};

// memberSessionIds：负责人名下成员的会话编号（可重复，去重）；getSession(id) → 运行中的会话或 null。
// 返回 Map(账号 id → 同组占用数)。组队挑号时也可计入同家族的负责人。
function siblingAccounts({ leadSid = null, memberSessionIds = [], getSession = () => null, kind = 'claude', includeLead = false } = {}) {
  const field = accountField(kind), out = new Map(), seen = new Set();
  const ids = includeLead ? [leadSid, ...memberSessionIds] : memberSessionIds;
  for (const id of ids) {
    if (!id || (!includeLead && id === leadSid) || seen.has(id)) continue;
    seen.add(id);
    let s = null;
    try { s = getSession(id); } catch {}
    if (!s || DEAD.has(s.status) || !sameFamily(kind, s.kind)) continue;
    const account = s[field] || (field === 'antigravityProfile' ? 'default' : null);
    if (account) out.set(account, (out.get(account) || 0) + 1);
  }
  return out;
}

module.exports = { siblingAccounts, accountField };
