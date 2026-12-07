'use strict';
// 收件会话有「确切」的额度耗尽证据时，发给它的消息留在队里不提交，到重置时刻或换号后再送。
// 只认两种确切证据，不用 session-runtime-issue 那种泛 429 / rate limit 匹配：
//   1. 原生 Claude 自动续跑已布防（main/claude-quota-resume.js 的记录 status=armed，带账号用量读出的 resetsAt）；
//   2. 原生记录末尾就是 CLI 的限额报错（auto-resume/transcript-state 判为 api-error / quota），且报错里写了几点重置
//     （auto-resume/quota-reset.parseResetAt 读得出、晚于此刻）。
// 换号：同一重置时刻下，会话当前账号与第一次见到证据时不同，就当已换号、不再挂（首次所见落盘，重启不丢）；
// 第一次见到证据时当前账号用量还有余量，也当已换号（报错属于旧号）。
// 超过 8 天的重置时刻不信（读错的钟点不能把消息压一周）。
const { summarize, readTailEntries } = require('./auto-resume/transcript-state');
const { parseResetAt } = require('./auto-resume/quota-reset');

const HORIZON_MS = 8 * 24 * 3600 * 1000;
// 限额报错原文（不含泛泛的 API Error / 429）：必须是「撞了额度上限」的句式。
const LIMIT_TEXT_RE = /hit your .{0,24}limit|usage limit reached|reached your .{0,24}limit|limit · resets/i;

function evidenceFrom({ record = null, entries = null, now }) {
  if (record && record.status === 'armed' && Number(record.resetsAt) > now) return { resetsAt: Number(record.resetsAt), source: 'quota-resume' };
  if (!Array.isArray(entries) || !entries.length) return null;
  let st;
  try { st = summarize(entries); } catch { return null; }
  if (st.lastKind !== 'api-error' || st.errorClass !== 'quota' || !LIMIT_TEXT_RE.test(st.errorText || '')) return null;
  const at = parseResetAt(st.errorText, Number(st.lastAt) || now);
  if (!at || at <= now) return null;
  return { resetsAt: at, source: 'transcript' };
}

// deps：getSession(sid)、quotaRecord(sid)（自动续跑记录，可无）、transcriptPath(sid)、now()；
// stateFile：首次所见证据对应的账号落盘（R1 P1-4：只放内存时 Hub 重启后会把旧报错绑到新号上，夹具里新号误挂 6 天）；
// accountHasRoom(profile)：该账号用量读数显示还有余量 → true（换号后首次才看到旧报错时据此放行）；读不到返回 null。
// cacheMs：同一会话的判定缓存（R1 P2-10：hub-cli 每拍都问，不能每拍读一次原生记录末尾）。
function createQuotaHold({ getSession, quotaRecord = () => null, transcriptPath = () => null, now = Date.now, readTail = readTailEntries,
  stateFile = null, accountHasRoom = () => null, cacheMs = 3000, fsModule = require('node:fs') } = {}) {
  let seen = null; // sid → { resetsAt, account }
  const cache = new Map();
  const accountOf = s => String(s?.claudeProfile || '');
  function loadSeen() {
    if (seen) return seen;
    seen = new Map();
    if (!stateFile) return seen;
    try { for (const [k, v] of Object.entries(JSON.parse(fsModule.readFileSync(stateFile, 'utf8')) || {})) if (v && Number(v.resetsAt) > now()) seen.set(k, { resetsAt: Number(v.resetsAt), account: String(v.account || '') }); } catch {}
    return seen;
  }
  function saveSeen() {
    if (!stateFile) return;
    try {
      const path = require('node:path');
      fsModule.mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = stateFile + '.' + process.pid + '.tmp';
      fsModule.writeFileSync(tmp, JSON.stringify(Object.fromEntries(seen)), 'utf8');
      fsModule.renameSync(tmp, stateFile);
    } catch {}
  }
  function judge(sid) {
    const s = getSession?.(sid);
    if (!s) return null;
    const kind = String(s.kind || '');
    if (kind && !/^claude/.test(kind)) return null; // 目前只有 Claude 有确切的重置时刻证据
    const t = now();
    let record = null, entries = null;
    try { record = quotaRecord(sid); } catch {}
    let ev = evidenceFrom({ record, now: t });
    if (!ev) {
      try { const file = transcriptPath(sid); if (file) entries = readTail(file); } catch { entries = null; }
      ev = evidenceFrom({ entries, now: t });
    }
    const map = loadSeen();
    if (!ev || ev.resetsAt - t > HORIZON_MS) { if (map.delete(sid)) saveSeen(); return null; }
    const account = accountOf(s), prev = map.get(sid);
    if (prev && prev.resetsAt === ev.resetsAt) return prev.account !== account ? null : { ...ev, account }; // 换号：新号不受这次额度限制
    // 第一次见到这条证据：当前账号用量明确还有余量，说明报错属于换号前的旧号，不挂（也不记，下一次再判）。
    let room = null;
    try { room = account ? accountHasRoom(account) : null; } catch {}
    if (room === true) return null;
    map.set(sid, { resetsAt: ev.resetsAt, account }); saveSeen();
    return { ...ev, account };
  }
  return function quotaHoldOf(sid) {
    const t = now(), hit = cache.get(sid);
    if (hit && t - hit.at < cacheMs) return hit.value && hit.value.resetsAt > t ? hit.value : null;
    const value = judge(sid);
    cache.set(sid, { at: t, value });
    if (cache.size > 256) cache.delete(cache.keys().next().value);
    return value;
  };
}

module.exports = { createQuotaHold, evidenceFrom, LIMIT_TEXT_RE };
