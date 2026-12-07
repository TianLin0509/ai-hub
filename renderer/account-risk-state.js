'use strict';
// 风控标记在界面侧的唯一副本：账号页、账号标签、启动中心都从这里读。
const { inForce, keyOf, statusLabel, blocksManual } = require('../core/account-risk-flags');

let snapshot = {};
let shares = {};
let penalties = {}; // 派活失败降权（2026-11-29）：'kind:id' → { level, recentFailures, suspended, label }
const PENALTY_REFRESH_MS = 60_000;
// 额度栏把这些号收进「需重新登录」分组；授权成功后下一次刷新（≤1 分钟，或账号页刷新时）自动回到原位。
let relogins = {};
const listeners = new Set();
const SHARE_REFRESH_MS = 10 * 60_000;

function publish(next) {
  snapshot = next && typeof next === 'object' ? next : {};
  for (const listener of listeners) listener();
}
function publishShares(next) {
  shares = next && typeof next === 'object' ? next : {};
  for (const listener of listeners) listener();
}
function connect(ipcRenderer) {
  ipcRenderer.on?.('account-risk:changed', (_event, next) => publish(next));
  // 共享清单很少变：启动读一次，之后每 10 分钟、以及账号页刷新时再读。
  setInterval(() => void refreshShares(ipcRenderer), SHARE_REFRESH_MS).unref?.();
  setInterval(() => { void refreshPenalties(ipcRenderer); void refreshRelogins(ipcRenderer); }, PENALTY_REFRESH_MS).unref?.();
  return refresh(ipcRenderer);
}
async function refreshShares(ipcRenderer) {
  try {
    const result = await ipcRenderer.invoke('account-shares:list');
    if (result?.ok && JSON.stringify(result.data || {}) !== JSON.stringify(shares)) publishShares(result.data);
  } catch {}
}
async function refreshPenalties(ipcRenderer) {
  try {
    const result = await ipcRenderer.invoke('account-penalty:list');
    if (result?.ok && JSON.stringify(result.data || {}) !== JSON.stringify(penalties)) { penalties = result.data || {}; for (const listener of listeners) listener(); }
  } catch {}
}
async function refreshRelogins(ipcRenderer) {
  try {
    const result = await ipcRenderer.invoke('account-relogin:list');
    if (result?.ok && JSON.stringify(result.data || {}) !== JSON.stringify(relogins)) { relogins = result.data || {}; for (const listener of listeners) listener(); }
  } catch {}
}
function publishRelogins(next) {
  relogins = next && typeof next === 'object' ? next : {};
  for (const listener of listeners) listener();
}
const reloginOf = (kind, profileId) => relogins[keyOf(kind, profileId)] || '';
async function refresh(ipcRenderer) {
  void refreshShares(ipcRenderer);
  void refreshRelogins(ipcRenderer);
  void refreshPenalties(ipcRenderer);
  try {
    const result = await ipcRenderer.invoke('account-risk:list');
    if (result?.ok) publish(result.data);
    return result;
  } catch (error) { return { ok: false, error: error.message }; }
}
function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }

const entry = (kind, profileId) => snapshot[keyOf(kind, profileId)] || null;
function active(kind, profileId, now = Date.now()) {
  const flag = entry(kind, profileId)?.active;
  return inForce(flag, now) ? flag : null;
}
function shortDate(at) {
  const date = new Date(at);
  return `${date.getMonth() + 1}-${date.getDate()}`;
}
const untilText = flag => flag.until == null ? '手动解除前' : `至 ${shortDate(flag.until)}`;
// 账号标签紧凑后缀 / 下拉菜单与启动中心的一行 / 悬停时的完整说明。
// 2026-11-24 账号状态：写具体状态（会员到期 / 风控封禁 / 风控观察 / 暂停使用），旧记录按风控观察。
const labelOf = flag => (flag?.status === 'risk' || !flag?.status ? '风控' : statusLabel(flag));
const chipSuffix = (kind, profileId) => { const flag = riskShown(kind, profileId); return flag ? ' ⚠ ' + labelOf(flag) : ''; };
// 这三处只管显示：共享占位标记（见文件末尾）不当风控显示。
function optionNote(kind, profileId) {
  const flag = riskShown(kind, profileId);
  if (!flag) return '';
  if (blocksManual(flag)) return `⚠ ${statusLabel(flag)}，不可用（恢复正常前）`;
  return `⚠ ${statusLabel(flag)}中（${untilText(flag)}），不推荐`;
}
function describe(kind, profileId) {
  const flag = riskShown(kind, profileId);
  if (!flag) return '';
  const tail = blocksManual(flag) ? '不推荐、不自动选，手动切换也会拦下' : `${untilText(flag)}不推荐使用，自动换号会跳过`;
  return `${shortDate(flag.updatedAt || flag.flaggedAt)} 标记${statusLabel(flag)}${flag.note ? `（${flag.note}）` : ''}，${tail}；右侧额度栏右键可「恢复正常」`;
}

// 界面显示共享标识、不显示 ⚠；推荐与自动选号排在非共享号之后，仍可被选；手动点名一律放行。
const sharedTo = (kind, profileId) => shares[keyOf(kind, profileId)] || null;
// { note, avoid, rank, label }；rank 2 = 尽量避开（自动选号排最后）。
const shareAttr = (kind, profileId) => entry(kind, profileId)?.share || null;
const shareHold = (kind, profileId) => !!shareAttr(kind, profileId);
// 界面要不要按「风控」显示（⚠、隐藏、橙色编号）：只看真实状态，共享号属性不在这里。
const riskShown = (kind, profileId, now = Date.now()) => active(kind, profileId, now);
const statusName = flag => statusLabel(flag) + (flag?.status === 'risk' || !flag?.status ? '中' : '');
const retired = (kind, profileId, now = Date.now()) => ['expired', 'banned'].includes(riskShown(kind, profileId, now)?.status);
// 换号框底部对当前号的一句说明：用不了的号（会员到期等）写清该换号，其余状态提醒少用。
function currentNote(kind, profileId) {
  const flag = riskShown(kind, profileId);
  if (!flag) return '';
  if (blocksManual(flag)) return `当前账号${statusName(flag)}：建议在上面换到其他账号。`;
  return `当前账号${statusName(flag)}：尽量少用，新任务建议用其他账号新建会话。`;
}
function sinceText(since) {
  const at = Date.parse(since);
  return Number.isFinite(at) ? `${shortDate(at)} 起` : '';
}
// 悬停说明：共享给谁、从哪天起、到期（管家没有到期日，吊销前一直有效）。
function shareNote(kind, profileId) {
  const list = sharedTo(kind, profileId), attr = shareAttr(kind, profileId);
  if (!list?.length && !attr) return '';
  const hold = attr ? `${attr.label}：推荐与自动选号排在非共享号之后${attr.avoid ? '（尽量避开，排最后）' : ''}，手动点名照常可用` : '';
  if (!list?.length) return hold + (attr.note ? `（${attr.note}）` : '');
  const devices = list.map(d => d.device + (sinceText(d.since) ? `（${sinceText(d.since)}）` : '')).join('、');
  return `已共享给：${devices}；到期：长期，吊销前一直有效${hold ? '；' + hold : ''}`;
}

const penaltyOf = (kind, profileId) => penalties[keyOf(kind, profileId)] || null;
function penaltyNote(kind, profileId) {
  const p = penaltyOf(kind, profileId);
  return p?.label ? '派活：' + p.label + (p.suspended ? '' : '；成功一次清零，冷却后自动回升，点名照用') : '';
}
// 看板号卡里代替额度显示的一小段：「会员到期 · 11-24」。
function statusText(kind, profileId) {
  const flag = riskShown(kind, profileId);
  return flag ? statusLabel(flag) + ' · ' + shortDate(flag.updatedAt || flag.flaggedAt) : '';
}
module.exports = { statusName, retired, currentNote, reloginOf, refreshRelogins, publishRelogins, penaltyOf, penaltyNote, refreshPenalties, active, chipSuffix, labelOf, statusText, connect, describe, entry, optionNote, publish, publishShares, refresh, refreshShares,
  riskShown, shareAttr, shareHold, shareNote, sharedTo, shortDate, subscribe, untilText };
