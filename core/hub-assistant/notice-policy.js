'use strict';
// 前台通知与推送的降噪规则（2026-12-06 消息降噪 E1，裁定书 front/20261206-裁定-前台精简.md）。
const MIN = 60000;
// 在桌判定（第 8 条）：任意会话输入、窗口焦点、点开概览，30 分钟内都算在电脑前。
const DESK_ACTIVE_MS = 30 * MIN;
// 正在看某个会话（第 7 条，返工 R1）：窗口有焦点、5 分钟内有键鼠，并且这个会话是当前激活的或 5 分钟内在里面输入过。
const VIEWING_INPUT_MS = 5 * MIN, VIEWING_IDLE_MS = 5 * MIN;
// 交卷合并（第 7 条）：同一负责人 30 分钟内只发一条，后续更新同一张卡。
const HANDOFF_MERGE_MS = 30 * MIN;
// 深夜静默（第 8 条）：北京时间 03:00–08:30 除高危外不推手机。
const QUIET_FROM = 3 * 60, QUIET_TO = 8 * 60 + 30;

// 返工 R1：补派活失败；记忆写入被拦且未回滚、Hub 直通未确认这类要人核对的，带 needsUser 才推（普通记忆更新不推）。
const PHONE_KINDS = new Set(['lead-decide', 'lead-handoff', 'front-relay', 'hub-alert', 'endpoint-health', 'patrol', 'patrol-brief', 'front-stuck', 'decision-receipt', 'dispatch-failed']);
const NEEDS_USER_KINDS = new Set(['memory-update']);
const SCHEDULED = kind => kind === 'reminder' || kind === 'memo-digest' || (typeof kind === 'string' && kind.startsWith('daily-'));
const ON_TIME_MS = 10 * MIN;
// 高危：额度用尽、登录失效、请拍板、派活失败、入口链路断了、凭据疑似泄露——深夜也推。
const HIGH_RISK = n => n?.severity === 'high' || n?.kind === 'endpoint-health' || n?.kind === 'lead-decide' || n?.kind === 'dispatch-failed';
// 从正文认出高危（前台转告、告警正文里写到额度用尽、登录失效这类）。
const HIGH_TEXT = /额度(?:已)?(?:用尽|用完|耗尽|见底|不足)|(?:登录|登陆|授权|鉴权|凭据|token|Token|cookie)\s*(?:已)?(?:失效|过期|被拒)|重新登录|(?<!\d)401(?!\d)|疑似(?:含)?密钥|凭据(?:泄露|外泄)|usage limit|rate limit|hit your limit|please run \/login/i;
const severityOf = text => (HIGH_TEXT.test(String(text || '')) ? 'high' : undefined);

function bjMinutes(at) { const d = new Date(Number(at) + 8 * 3600000); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
function isQuietHour(at) { const m = bjMinutes(at); return m >= QUIET_FROM && m < QUIET_TO; }

// 推不推手机：'push' 推；'skip' 不该推；'quiet' 本该推、因深夜静默暂缓（08:30 后对仍未读的补一条摘要）。
// 静默按「发送时刻」now 判，不看生成时刻。
function phoneDecision(n, { now = Date.now() } = {}) {
  if (!n) return 'skip';
  const explicit = Array.isArray(n.pushTo);
  if (explicit && !n.pushTo.includes('phone')) return 'skip';
  if (SCHEDULED(n.kind)) return !isQuietHour(now) || now - (Number(n.createdAt) || now) < ON_TIME_MS ? 'push' : 'quiet';
  if (NEEDS_USER_KINDS.has(n.kind)) { if (!n.needsUser || !explicit) return 'skip'; }
  else if (!PHONE_KINDS.has(n.kind) || !explicit) return 'skip';
  if (isQuietHour(now) && !HIGH_RISK(n)) return 'quiet';
  return 'push';
}
function phoneAllowed(n, opts) { return phoneDecision(n, opts) === 'push'; }

// windowFocused + 系统空闲不到 30 分钟：此刻就在电脑前。
function deskAt({ activity = {}, inputAt = 0, presenceAt = 0, windowFocused = false, idleMs = Infinity, now = Date.now() } = {}) {
  const at = Math.max(Number(activity.desktop) || 0, Number(inputAt) || 0, Number(presenceAt) || 0);
  return windowFocused && Number(idleMs) < DESK_ACTIVE_MS ? Math.max(at, now) : at;
}

function isViewing({ sessionId, focusedSessionId = null, windowFocused = false, idleMs = Infinity, inputAt = 0, now = Date.now() } = {}) {
  if (!windowFocused || !(Number(idleMs) < VIEWING_IDLE_MS)) return false;
  return focusedSessionId === sessionId || now - (Number(inputAt) || 0) < VIEWING_INPUT_MS;
}

// 关键词前后的否定、已决、引号说法（第 1、5 条）：先把这些片段抹掉，剩下的再看有没有真信号。
const DONE_WORDS = '(?:已解决|已查清|已修复|已修好|已恢复|已排除|已绕过|已消除|已经解决|解决了|修好了|恢复了)';
function stripQuoted(text) { return String(text || '').replace(/「[^」]{0,40}」|“[^”]{0,40}”|"[^"]{0,40}"|『[^』]{0,40}』/g, ' '); }

const STUCK_WORDS = '(?:卡住|受阻|中断|失败|没法继续|无法继续)';
const STUCK = new RegExp(STUCK_WORDS);
const STUCK_NEG = new RegExp([
  `(?:零|无|没有|没|未|不再|不会)(?:出现|发生|再)?${STUCK_WORDS}`,
  `${STUCK_WORDS}(?:的原因|原因)?${DONE_WORDS}`,                      // 失败原因已查清
  `${STUCK_WORDS}\\s*[:：]?\\s*0\\s*(?:个|次|条)`, // 失败 0 个
].join('|'), 'g');
// 会话进展「卡住」：排除「零中断」「无失败」「失败已查清」「失败 0 个」这类说法。
function isStuckLine(line) { return STUCK.test(String(line || '').replace(STUCK_NEG, ' ')); }

const DECIDE_WORDS = '(?:等你|要你定|请你定|你来定|需要你|拍板|请用户)';
const DECIDE = new RegExp(DECIDE_WORDS);
const DECIDE_NEG = new RegExp([
  // 没有要你拍板的事、无需你拍板、不用等你、不需要你拍板
  `(?:无需|无须|不需要|不用|不必|没有|并不需要|暂不需要)(?:再|要|让|你|用户){0,3}${DECIDE_WORDS}(?:拍板|定夺|决定|确认|定)?`,
  // 现在不需要你做什么
  `(?:不|并不|暂不)需要你(?:拍板|定夺|决定|确认|定|做什么|操作|动手|处理)?`,
  // 我已拍板让它续跑
  `(?:我已|已经|已)(?:替你|帮你)?拍板`,
  // 拍板弹窗（说的是界面）
  `拍板(?:弹窗|按钮|卡片|卡|流程|记录|编号|入口|界面|页面)`,
].join('|'), 'g');
// 待拍板信号：引号里的说法、否定、已决、界面名词都不算。
function decideSignal(line) { return DECIDE.test(stripQuoted(line).replace(DECIDE_NEG, ' ')); }
// 明确问句：问号、「吗」「是否」「要不要」「还是」「选哪」「哪个」。关键词命中但没有问句的只进看板「待核实」，不推送。
function hasQuestion(text) { return /[?？]|吗|是否|能否|要不要|还是|选哪|哪个|行不行|可不可以|能不能/.test(stripQuoted(text)); }
// 只有关键词、没有指向他的决定动作（如「等你重启 Hub 后自动补上」）才降为看板「待核实」。
function directedAsk(text) { return /(?:你|用户)(?:来|先|帮忙)?(?:定|决定|拍板|确认|选|批|拿主意|看一下|过目)|请(?:你|用户)/.test(stripQuoted(text)); }

module.exports = { DESK_ACTIVE_MS, VIEWING_INPUT_MS, VIEWING_IDLE_MS, HANDOFF_MERGE_MS, PHONE_KINDS, SCHEDULED, HIGH_RISK, severityOf,
  isQuietHour, phoneAllowed, phoneDecision, isViewing, deskAt, isStuckLine, decideSignal, hasQuestion, directedAsk, stripQuoted };
