'use strict';
// Antigravity 出错不停死（2026-12-02 第二轮 A）：把 agy 回合失败的报错归成四类，供 main/agy-account-recovery.js 决定怎么自愈。
// 生产 antigravity-events 近 3 天 71 次 Stop 报错实测（N 次里几次）：
//   额度   RESOURCE_EXHAUSTED (code 429) Individual / Third-party quota reached … Resets in 1h27m20s   50 次
//   临时   transport error (NotFound, HTTP 404) / NOT_FOUND (404) / request failed … Bad Gateway / EOF / 503   11 次
//   模型   unknown model key MODEL_PLACEHOLDER_M535: model not found                                  3 次
//   其他   INVALID_ARGUMENT 媒体为空、FAILED_PRECONDITION User location（出口地区）                       6 次
// 本文件只做判断与计算，不碰进程、不写盘（冷却表的读写由调用方给路径）。
const fs = require('node:fs');
const path = require('node:path');
const agy = require('./antigravity-config');

const QUOTA_RE = /RESOURCE_EXHAUSTED|\bcode 429\b|\bHTTP 429\b|(?:individual|third-party) quota reached|quota (?:reached|exceeded|exhausted)/i;
const THIRD_PARTY_RE = /third-party quota/i;
const MODEL_RE = /unknown model key|MODEL_PLACEHOLDER_\w+|model not found|未提供该模型/i;
// 临时故障：上游 404/5xx、流断开、专线抖动。重试 1 次多半能过。
const TRANSIENT_RE = /\b(?:HTTP |code )?40[48]\b|NOT_FOUND|NotFound|\b50[0234]\b|UNAVAILABLE|Bad Gateway|Service Unavailable|Gateway Timeout|streamGenerateContent|request failed|transport error|\bEOF\b|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|stream (?:disconnected|closed|error|ended)|DEADLINE_EXCEEDED|INTERNAL \(code 500\)|断流|连接断开/i;

function classify(message) {
  const text = String(message || '');
  if (!text.trim()) return 'other';
  if (QUOTA_RE.test(text)) return 'quota';
  if (MODEL_RE.test(text)) return 'model';
  if (TRANSIENT_RE.test(text)) return 'transient';
  return 'other';
}
// 额度的作用范围：Third-party（Claude / GPT 这类非 Gemini 型号）与 Individual（整号）分开冷却。
const quotaScope = message => THIRD_PARTY_RE.test(String(message || '')) ? 'third-party' : 'individual';

// 「Resets in 1h27m20s」「Resets in 16m17s」「Resets in 166h17m1s」→ 毫秒；认不出返回 null。
function parseResetMs(message) {
  const m = /Resets in\s+((?:\d+\s*[hms]\s*)+)/i.exec(String(message || ''));
  if (!m) return null;
  let ms = 0;
  for (const [, n, unit] of m[1].matchAll(/(\d+)\s*([hms])/gi)) ms += Number(n) * { h: 3600000, m: 60000, s: 1000 }[unit.toLowerCase()];
  return ms > 0 ? ms : null;
}
const DEFAULT_COOLDOWN_MS = 30 * 60000; // 报错里没写恢复时间时按 30 分钟冷却（问题清单 #9 的建议）

// 模型是否属于第三方额度（agy 里的 claude-* / gpt-oss-*）。
const isThirdPartyModel = model => /^(?:claude|gpt)/i.test(String(model || ''));

// 冷却表：{ "<profileId>|<scope>": { until, at, message } }。到期的条目读时丢掉。
function createCooldownStore(file, now = Date.now) {
  let data = null;
  const load = () => {
    if (data) return data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { data = {}; }
    if (typeof data !== 'object' || Array.isArray(data)) data = {};
    return data;
  };
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8'); fs.renameSync(tmp, file);
    } catch { /* 内存里仍有，本次运行照样生效 */ }
  };
  const live = () => {
    const d = load(), t = now();
    for (const key of Object.keys(d)) if (!(Number(d[key]?.until) > t)) delete d[key];
    return d;
  };
  return {
    mark(profileId, scope, until, message = '') {
      if (!profileId) return;
      const d = live();
      d[profileId + '|' + scope] = { until: Number(until) || now() + DEFAULT_COOLDOWN_MS, at: now(), message: String(message).slice(0, 160) };
      save();
    },
    // 该号此刻用不了的冷却（整号冷却总算；第三方额度只在要跑第三方型号时算），返回最晚的恢复时刻，没有返回 0。
    blockedUntil(profileId, { thirdParty = false } = {}) {
      const d = live();
      const rows = [d[profileId + '|individual'], thirdParty ? d[profileId + '|third-party'] : null].filter(Boolean);
      return rows.reduce((max, row) => Math.max(max, Number(row.until) || 0), 0);
    },
    clear(profileId) { const d = live(); let hit = false; for (const key of Object.keys(d)) if (key.startsWith(profileId + '|')) { delete d[key]; hit = true; } if (hit) save(); },
    snapshot() { return { ...live() }; },
  };
}

// 启动或选模型时的失效模型回落：已下线、占位型号、或本进程缓存的 agy 型号清单里没有它 → 回落 Hub 默认档。
// catalog 为 null（还没查过清单）时只认明确失效的；回落目标优先 DEFAULT_MODEL，清单里没有它就用清单第一个。
function launchModelFallback(model, { catalog } = {}) {
  const id = String(model || '').trim();
  if (!id) return null;
  if (catalog === undefined) { try { catalog = require('./antigravity-model-catalog').cachedModelIds(); } catch { catalog = null; } }
  const list = Array.isArray(catalog) && catalog.length ? catalog : null;
  const retired = agy.isRetiredModel(id) || /^MODEL_PLACEHOLDER_/i.test(id);
  const missing = !!list && !list.includes(id) && !list.includes(agy.parseModelEffort(id).base);
  if (!retired && !missing) return null;
  const target = !list || list.includes(agy.DEFAULT_MODEL) ? agy.DEFAULT_MODEL : list[0];
  if (!target || target === id) return null;
  return { model: target, from: id, notice: `模型 ${id} 已失效，已改用默认的 ${target}` };
}

// 要续跑的那句话：去掉 Hub 附带的规则块与 agy 的 <USER_REQUEST> 外壳，只留用户原话。
function userTextOf(text) {
  let out = String(text || '');
  try { out = require('./synthetic-user-filter').stripInjectedBlocks(out); } catch {}
  out = out.replace(/^\s*<USER_REQUEST>\s*/i, '').replace(/\s*<\/USER_REQUEST>\s*$/i, '');
  return out.trim();
}

// nowMs：判「是不是今天」用的当前时刻，调用方传注入的时钟（单测跨日也稳定）。
function clock(ms, nowMs = Date.now()) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  const sameDay = new Date(nowMs).toDateString() === d.toDateString();
  return (sameDay ? '' : `${d.getMonth() + 1}-${d.getDate()} `) + `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 状态行用的一句话报错摘要（不把整段英文堆上去）。
function shortError(message) {
  const text = String(message || '').replace(/^generating and executing:\s*/i, '').replace(/\s+/g, ' ').trim();
  if (/HTTP 404|NOT_FOUND|NotFound/i.test(text)) return '上游返回 404';
  if (/\b503\b|UNAVAILABLE|Service Unavailable/i.test(text)) return '上游暂时不可用（503）';
  if (/Bad Gateway|\b502\b/i.test(text)) return '上游网关出错（502）';
  if (/\bEOF\b|stream|socket hang up|ECONNRESET/i.test(text)) return '回答流中途断开';
  if (MODEL_RE.test(text)) return '模型已失效';
  if (/User location is not supported/i.test(text)) return '出口地区不受支持';
  if (/INVALID_ARGUMENT/i.test(text)) return '请求内容无效（附件可能为空或损坏）';
  return text.length > 40 ? text.slice(0, 39) + '…' : text;
}

module.exports = { classify, quotaScope, parseResetMs, DEFAULT_COOLDOWN_MS, isThirdPartyModel, createCooldownStore,
  launchModelFallback, userTextOf, clock, shortError };
