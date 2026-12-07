'use strict';

// Reactive subscription-account selection. Unlike proactive cswap thresholds,
// plain quota failure text needs corroboration from a freshly observed window.
// Nothing here reads credentials or changes the native conversation.
const MAX_USAGE_AGE_MS = 60_000;
// Neutral on purpose (2026-10-28): this text is sent by the new account, so it
// must not announce that another account's quota ran out.
const CONTINUE_AFTER_SWITCH = '继续刚才中断的任务。保留已经完成的工作，先核对上一项工具操作的结果，只继续尚未完成的部分。';

function windowsForModel(usage, model = '') {
  if (!usage || typeof usage !== 'object') return [];
  const windows = ['five_hour', 'seven_day'].map(key => ({ key, value: usage[key] }));
  const name = String(model).toLowerCase();
  for (const [key, value] of Object.entries(usage)) {
    if (!key.startsWith('seven_day_') || !value) continue;
    const family = key.slice('seven_day_'.length);
    const display = String(value.display_name || '').toLowerCase();
    if (name.includes(family) || (display && name.includes(display))) windows.push({ key, value });
  }
  return windows;
}

function quotaReading(snapshot, model, now = Date.now()) {
  if (!snapshot || !Number.isFinite(snapshot.observedAt) || snapshot.observedAt > now
      || now - snapshot.observedAt > MAX_USAGE_AGE_MS) return null;
  const windows = windowsForModel(snapshot.usage, model);
  // Unknown is not spare quota. A missing account-wide cycle cannot qualify a
  // candidate. Enterprise-specific window schemes need their own adapter.
  if (windows.length < 2 || windows.some(({ value }) => !value
      || typeof value.utilization !== 'number' || !Number.isFinite(value.utilization)
      || value.utilization < 0 || value.utilization > 100)) return null;
  return { exhausted: windows.some(w => w.value.utilization >= 100),
    headroom: Math.min(...windows.map(w => 100 - w.value.utilization)) };
}

// is past due · Pay or re…」。这个号每一轮都会失败、等多久都不会好，和额度墙一样该换号；额度读数看不出来（读数仍显示有余量）。
// 只认 Claude Code 这句原话的两个关键片段，不认泛泛的「subscription expired」，免得超时等报错里引用到也误换号（Codex 复审 #3）。
const SUBSCRIPTION_DEAD_RE = /can(?:'|’)?t use your Claude subscription|a payment is past due/i;
// 同一条报错若是超时 / 网络类（详情里引用了这句话），不算订阅失效（Codex 复审 r2 #3）。
const TRANSPORT_RE = /timed? ?out|timeout|ETIMEDOUT|ECONN\w*|ENOTFOUND|EAI_AGAIN|socket hang up|network|fetch failed|stream (?:disconnected|error|closed)/i;
function isSubscriptionUnusable(text) { const s = String(text || ''); return SUBSCRIPTION_DEAD_RE.test(s) && !TRANSPORT_RE.test(s); }

function isConfirmedQuotaWall({ error, errorDetails, snapshot, model, now = Date.now() }) {
  const text = [error, typeof errorDetails === 'string' ? errorDetails : JSON.stringify(errorDetails || {})].join(' ');
  // 只看引擎给的错误本体（error），不在 errorDetails 等任意详情里匹配（复审 r2 #3）。
  if (isSubscriptionUnusable(error)) return true;
  // A rejected credential, safety/verification prompt or transport fault must
  // never turn into account rotation, even when the account is also exhausted.
  if (/invalid_grant|authentication|unauthorized|\b401\b|\b403\b|verification|suspend|banned|overloaded|ECONN|timeout|network/i.test(text)) return false;
  if (errorDetails?.api_error === 'usage_limit_reached') return true;
  // 2026-11-30 真机：结构化 Claude 撞周额度时 result 文案是「You've hit your weekly limit · resets 7pm」，
  // 不含 usage limit；认的是 result 里的 api_error=usage_limit_reached（经 quotaErrorDetails 传进 errorDetails），不按文案猜。
  const quotaError = /rate[_ -]?limit|usage[_ -]?limit|quota|额度|用量.*上限/i.test(text);
  return quotaError && quotaReading(snapshot, model, now)?.exhausted === true;
}

const PREFERRED_MIN_HEADROOM = 10;
function preferredPlan(row) {
  const plan = Number(row.planMultiplier) || 1;
  return plan > 1 && row.reading.headroom > PREFERRED_MIN_HEADROOM ? plan : 1;
}

function selectQuotaAccount({ currentId, candidates, model, attempted = [], now = Date.now() }) {
  const excluded = new Set([currentId, ...attempted]);
  return (candidates || []).filter(row => row && !excluded.has(row.id) && row.ready === true)
    .map(row => ({ ...row, reading: quotaReading(row, model, now) }))
    .filter(row => row.reading && !row.reading.exhausted)
    .sort((a, b) => preferredPlan(b) - preferredPlan(a) || b.reading.headroom - a.reading.headroom || a.id.localeCompare(b.id))[0] || null;
}

// 结构化（stream-json）result 帧里引擎给的结构化错误码：只取错误类型与 HTTP 状态，供 isConfirmedQuotaWall 的 errorDetails。
function quotaErrorDetails(result) {
  if (!result || typeof result !== 'object' || (result.is_error !== true && (!result.subtype || result.subtype === 'success'))) return null;
  const details = {};
  if (typeof result.api_error === 'string' && result.api_error) details.api_error = result.api_error;
  if (Number.isInteger(result.api_error_status)) details.api_error_status = result.api_error_status;
  return Object.keys(details).length ? details : null;
}

module.exports = { MAX_USAGE_AGE_MS, CONTINUE_AFTER_SWITCH, windowsForModel, quotaReading, isConfirmedQuotaWall, isSubscriptionUnusable, selectQuotaAccount, quotaErrorDetails };
