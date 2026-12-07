'use strict';
// 把前台才有的会话能力开放给任意 Hub 会话：列会话、建会话（点名模型/账号）、跨会话发话（忙时排队）、读进展、等回复。
// 执行全部复用前台的 AssistantService：建会话走开工排队 dispatchQueue → execute()，发话走 execute()，两者同写派工账本。
// 本模块只加三样前台没有的东西：调用方身份与发送方标记、防繁殖护栏、忙时排队与回调方的「等回复」。
// 2026-11-30 W1 跨会话消息风暴治理：按实时名册路由（同队转 hub-team、外队在队成员拦下指给负责人），跨队 --note/--wake 二选一，
// --note 入被动收件箱随下一次叫醒搭便车，未确认与没送出分开通知，--watch 防回程双醒，hub stats 滚动指标。
// 2026-11-30 W4 版本化全局公告（hub notice，存取见 core/hub-cli/notice.js）：同主题新版本覆盖旧版并作废旧版排队项，
// --notify-leads/--urgent 按实时名册只通知活跃负责人，跨会话唤醒时顺带附送收件方没看过的有效公告。
// 2026-11-30 W8 跨会话去污染与防串线：--note 原文落盘、搭便车只附单行摘要 + 路径；跨项目直发 --wake 须写 --reason（同仓 worktree、
// 同队、有谱系、前台、公告豁免），收件方首行标明跨项目；hub notice --scope 按路径前缀收敛通知与附送，普通公告附送只给单行摘要。
// 2026-11-30 W9 会话外本机常驻程序投递口（core/hub-cli/external-inbox.js）：总台、计划任务落盘请求 → 这里按白名单、过期、幂等、限频放行后，
// note 走 W8 被动收件箱、wake 走 outbox + deliver；外部叫醒豁免同队转发与越级拦截，排队期间目标关闭绝不复活，按 fallbackToLead 转负责人。
// 2026-11-30 W10a 事件驱动：回合结束事件（main.js 接线 onTurnEvent）只「踢一脚」现有 tick，不另开投递路径；--watch「先上膛再认回复」，
// 所等消息真正送达后才认完成事件里的干净正文，读盘降为 60 秒兜底；hub session cancel 撤回未送出的排队消息与留言；排队回执透出对方此刻在干什么。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// maxDepth 按负责人树的级数算（2026-12-07 三三制多级树：顶层负责人第 1 级、中层第 2 级、成员第 3 级，最多 3 级）；
// 旧版按「谁建的」出生链从 0 数、默认 2，同样是三层。出生链现在只用于每小时名额。
const DEFAULTS = Object.freeze({ maxDepth: 3, createsPerHour: 8, closeBatchMax: 5 });
const HOUR = 3600 * 1000;
const QUEUE_TTL_MS = 24 * HOUR;
const WATCH_TTL_MS = 24 * HOUR;
const TICK_MS = 5000;
// --watch 读盘兜底间隔（W10a）：收到过回合事件后，定时读盘从每拍降为每 60 秒一次（事件丢失、Hub 重启后补漏）。
const WATCH_FALLBACK_MS = 60 * 1000;
// 「送达未确认」先核实（W11a）：投递结果不明时最多等这么久找对方已收到的证据，找不到才通知发件方。
const UNKNOWN_VERIFY_MS = 5 * 60 * 1000;
const OUTBOX_VERIFY_MS = 30 * 60 * 1000;
const ADOPT_MAX_TRIES = 60; // 约 5 分钟：Hub 重启后会话恢复需要时间，过后仍查不到就不再挂（下次启动再试）
const REPLY_HEAD = 800;
// 前台之外的 Hub 内部会话：拍图助理、造梦、旧领域助理等。前台本身经它的告警队列送达。
const INTERNAL_PURPOSE = /^(hub-(?!assistant-task$)|memory-dream|daily-)/;
const FRONT_ALIASES = new Set(['front', '前台', 'assistant', '助理']);

const short = id => String(id || '').slice(0, 8);
const oneLine = (t, n = 60) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);
const hash = text => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 24);

function senderTag(caller) {
  return `【来自会话 ${oneLine(caller?.title || caller?.name || '未命名会话', 40)}（${short(caller?.id)}）】`;
}
// 跨项目直醒标注（W8）：与发送方标记同在首行、放在行尾。界面折叠按「发送方标记 + 本行其余说明」整行剥掉后取正文首行
// （renderer/team-notice-identity.js PEER_PREAMBLE），放行尾不影响卡片摘要；收件模型读首行即见来源项目与原因。
const crossTag = cross => cross ? `【跨项目唤醒 · 来自项目 ${oneLine(cross.project || '未知项目', 60)} · 原因：${oneLine(cross.reason, REASON_MAX)}】` : '';
// 2026-11-30 W1 消息风暴治理：去掉无条件劝回，纯收到/知会不回（界面折叠按首行前缀识别，见 renderer/team-notice-identity.js，须保持单行）。
function tagMessage(caller, message, cross = null) {
  return `${senderTag(caller)}这条消息由另一个 Hub 会话经 hub 命令发来，不是用户本人。仅在需要对方决策、确认改动或继续协作时回复（用 hub session send --to ${short(caller?.id)} --wake|--note --message-file <文件>；找不到 hub 命令时用 "$CLAUDE_HUB_CLI"）；纯收到/知会无需回复。${crossTag(cross)}\n\n${message}`;
}
// 跨会话发送的两种意图（2026-11-30 W1）：--note 只入箱搭便车，--wake 才单独叫醒。跨队发给普通会话/负责人必须二选一，不悄悄默认叫醒。
const MODE_REQUIRED = '跨会话发送必须指定 --note（仅留言入箱、不单独叫醒，随对方下一次跨会话唤醒消息一并附上，也可随时用 hub session read 查看）或 --wake（需要对方立即处理或回答，空闲时唤醒）';
const NOTED_NOTE = '已留言入箱（不单独叫醒），将随对方下一次跨会话唤醒消息一并附上（也可随时用 hub session read 查看）';
// 附送留言后的整条正文上限：下游单条 5 万字，留 500 字余量；装不下的留言留在箱里等下一次唤醒。
const NOTE_BUDGET = 49500, NOT_SENT_RETRIES = 5, CONSUMED_MAX = 2000;
const COLON_HINT = '提示：正文以冒号结尾，如原有多行内容可能被 cmd.exe 截断，多行请用 --message-file 或 hub.sh / hub.ps1';
const NOTES_PER_TARGET = 30, NOTE_CHARS_PER_TARGET = 20000, NOTES_MAX = 300, METRIC_HOURS = 48;
const METRIC_KEYS = Object.freeze(['wakeSent', 'noteQueued', 'notePiggybacked', 'noteExpired', 'noteExpiryNotified', 'sameTeamRouted', 'foreignBlocked', 'unknownDelivery', 'watchDeduped', 'noticeSet', 'noticeLeadsNotified', 'crossProjectWake',
  'externalNoted', 'externalWaked', 'externalRejected', 'eventKicks', 'watchEventHits', 'watchPollHits', 'sendCancelled', 'queueFolded', 'readConsumed', 'unknownResolved',
  'quotaHeld', 'memberBatchFolded']);
const noticeLib = require('./notice');
function sendMode(args = {}) {
  const raw = args.mode === undefined || args.mode === null || args.mode === '' ? null : String(args.mode).toLowerCase();
  if (raw && raw !== 'note' && raw !== 'wake') throw Error(`--mode 只能是 note 或 wake。${MODE_REQUIRED}`);
  const note = args.note === true || raw === 'note', wake = args.wake === true || raw === 'wake';
  if (note && wake) throw Error(`--note 和 --wake 只能二选一。${MODE_REQUIRED}`);
  return note ? 'note' : wake ? 'wake' : null;
}
// ---- 项目根识别（W8）：纯本地读文件、零子进程。git worktree 的 .git 是文件，按 gitdir 指回主仓，同仓多 worktree 视为同一项目 ----
// 返回统一成正斜杠、小写、去尾斜杠的路径；cwd 为空返回 ''（未知，不拦）；找不到 .git 时回退为归一化的 cwd。
const { normalizePath: normPath, pathUnder } = noticeLib;
function projectRootOf(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  let dir;
  try { dir = path.resolve(raw); } catch { return ''; }
  for (let i = 0; i < 64; i++) {
    const g = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(g); } catch {}
    if (st?.isDirectory()) return normPath(dir);
    if (st?.isFile()) {
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(g, 'utf8'));
        if (m) { const gd = normPath(path.resolve(dir, m[1])), k = gd.lastIndexOf('/.git/worktrees/'); if (k > 0) return gd.slice(0, k); }
      } catch {}
      return normPath(dir);
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return normPath(raw);
}
// 两个项目根相同或互为父子目录（边界必须是 / 或末尾，/proj 不算 /proj2 的父目录）。
const sameOrNested = (a, b) => pathUnder(a, b) || pathUnder(b, a);
const projectName = root => String(root || '').split('/').filter(Boolean).pop() || '未知项目';
// 留言原文落盘的文件名只认 hub-send-<24 位 hash>，防路径穿越；落盘文件保留 48 小时（24h 投递窗 + 24h 阅读窗）。
const NOTE_ID_RE = /^hub-send-[0-9a-f]{24}$/;
const NOTE_FILE_TTL_MS = QUEUE_TTL_MS * 2;
const REASON_MIN = 6, REASON_MAX = 200;
const CANCELLED_KEY_NOTE = '该操作键对应的原消息已撤回，如需重新发送请换一个新的 --key';
const NOTES_TAIL = '以上为顺带知会，本轮以主消息为准；只挑与当前任务相关的读原文，无需回复。';
// 极短且以冒号结尾：多半是 cmd.exe 把换行后的正文截掉了，只剩开头一句。
const colonCut = message => { const t = String(message || '').trim(); return t.length <= 40 && /[:：]$/.test(t); };

function createHubCliService({ assistant, team = null, strike = null, dataDir, getConfig = () => ({}), now = Date.now, tickMs = TICK_MS, logger = console, isAgentTurnActive = null,
  closeSession = null, focusedId = () => null, gitDirty = undefined, resolveChannel = null, describeActivity = null, describeActivityDetail = null, externalInbox: externalOpts = {},
  watchFallbackMs = WATCH_FALLBACK_MS, unknownVerifyMs = UNKNOWN_VERIFY_MS, outboxVerifyMs = OUTBOX_VERIFY_MS, turnStartedAt = null,
  setTimer = (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; }, clearTimer = t => clearInterval(t), onWaitsChanged = null,
  // 额度暂挂（2026-12-05 消息降噪 A4）：收件会话的确切额度耗尽证据 → { resetsAt, source } | null（core/team-quota-hold.js）。
  quotaHoldOf = null } = {}) {
  if (!assistant) throw Error('hub 命令依赖前台服务');
  const file = path.join(dataDir, 'hub-cli', 'state.json');
  let state = null, timer = null, ticking = false;
  let noteExpiryEnabled = false, noteExpiryTimer = null, noteExpiryAt = Infinity, noteExpiryRetryAt = 0;
  // W10a：kick 撞上正在跑的 tick 时记 rerunPending，跑完补一拍（否则 if (ticking) return 会吞掉事件踢来的这一脚）。
  // eventsSeen：本进程收到过回合事件才把 --watch 读盘降为兜底频率；事件接线没生效时行为与 W9 一致（每拍读盘）。
  let rerunPending = false, kickScheduled = false, lastWatchPollAt = 0, eventsSeen = false;
  const notices = noticeLib.createNoticeStore({ dataDir, now });
  // 只在内存里的运行时标记，绝不落盘（审查 P2-4：sending 落盘后重启，队列永久卡住）。
  const sending = new Set(), inflight = new Set();
  const teamNoteIds = new Set();
  // 同队转发进行中：同 --key 并发后到的请求等同一个结果（先到的成功就一起成功，失败就一起失败）。
  const routing = new Map();
  // 同一预留正被几个请求处理（复审 m7 新 P1）：只有最后一个处理者、且确定没执行时才退名额删谱系。
  const holders = new Map();
  const hold = rid => holders.set(rid, (holders.get(rid) || 0) + 1);
  const unhold = rid => { const n = (holders.get(rid) || 1) - 1; if (n > 0) holders.set(rid, n); else holders.delete(rid); return n; };

  function load() {
    if (state) return state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { state = {}; }
    state.lineage ||= {}; state.creates ||= {}; state.outbox ||= []; state.watches ||= [];
    // notes：--note 被动收件箱；metrics：按小时桶的滚动计数（hub stats）。
    if (!Array.isArray(state.notes)) state.notes = [];
    // 已附送留言的轻量回执：单独存，不受 outbox 500 条上限挤占，24 小时内同 --key 重试都能查到。
    if (!Array.isArray(state.consumedNotes)) state.consumedNotes = [];
    if (!state.metrics || typeof state.metrics !== 'object' || Array.isArray(state.metrics)) state.metrics = {};
    // 旧版本落过盘的 sending 标记：清掉，按发送账本对账（deliver 用同一 requestId，账本有记录就回原结果、不重发）。
    for (const x of state.outbox) delete x.sending;
    return state;
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    // 同队转发的占位（routing）只为挡住同键并发，只在内存里：崩溃后不留半截记录，同键重试照常转发。
    const out = { ...state, outbox: state.outbox.filter(x => x.state !== 'routing') };
    fs.writeFileSync(tmp, JSON.stringify(out, (k, v) => k === 'sending' ? undefined : v, 1), 'utf8');
    noticeLib.renameRetry(tmp, file); // 同公告文件：Windows 短暂占用时稍等重试
    scheduleNoteExpiry();
    publishWaits();
  }
  // 随落盘推一次（内容变了才推），不另起轮询。
  const PENDING_SEND = new Set(['queued', 'routing', 'folded', 'unknown']);
  let lastWaitsSig = null;
  function waits() {
    const s = load(), out = {};
    const add = (caller, item) => { (out[caller] ||= []).push(item); };
    for (const w of s.watches) {
      if (!w || !w.caller || !w.target) continue;
      let phase = 'armed';
      try { phase = watchPhase(s, w); } catch {}
      if (phase === 'aborted') continue;
      add(w.caller, { kind: 'reply', target: w.target, title: w.title || '', since: Number(w.at) || 0, phase });
    }
    for (const o of s.outbox) {
      if (!o || !o.from || !o.to || !PENDING_SEND.has(o.state) || (o.state === 'unknown' && !o.verify)) continue;
      if ((out[o.from] || []).some(x => x.target === o.to)) continue;
      add(o.from, { kind: 'pending', target: o.to, title: oneLine(o.toTitle || '', 40), since: Number(o.at) || 0, phase: o.state });
    }
    return out;
  }
  function publishWaits() {
    if (typeof onWaitsChanged !== 'function') return;
    try {
      const w = waits(), sig = JSON.stringify(w);
      if (sig === lastWaitsSig) return;
      lastWaitsSig = sig; onWaitsChanged(w);
    } catch (error) { logger.warn?.('[hub-cli] 推送等待回执', error.message); }
  }
  function limits() {
    const c = getConfig()?.hubCli || {};
    const n = (v, d) => Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.floor(Number(v)) : d;
    // 级数上限钉死不超过 3（三三制，2026-12-07 复审 r1 #7）：config 只能调小，调大按 3。
    return { maxDepth: Math.min(n(c.maxDepth, DEFAULTS.maxDepth), DEFAULTS.maxDepth), createsPerHour: n(c.createsPerHour, DEFAULTS.createsPerHour), closeBatchMax: n(c.closeBatchMax, DEFAULTS.closeBatchMax) };
  }

  // ---- 会话查找 ----
  const meta = id => assistant.sessionMetadata(id);
  const isFront = id => assistant.assistantIds().includes(id) || meta(id)?.purpose === 'hub-assistant';
  function caller(sid) {
    const m = meta(sid);
    if (!m) throw Error('调用方会话不在 Hub 记录里');
    return { ...m, id: sid };
  }
  function resolveTarget(ref) {
    const key = String(ref || '').trim();
    if (!key) throw Error('请用 --to 写目标会话编号或唯一标题');
    if (FRONT_ALIASES.has(key.toLowerCase())) return { front: true, id: 'front', title: '前台' };
    const all = assistant.sessions();
    const exact = all.find(s => s.id === key);
    if (exact) return exact;
    const byPrefix = key.length >= 6 ? all.filter(s => s.id.startsWith(key)) : [];
    if (byPrefix.length === 1) return byPrefix[0];
    const byTitle = all.filter(s => String(s.title || s.name || '').trim() === key);
    if (byTitle.length === 1) return byTitle[0];
    const fuzzy = byTitle.length ? byTitle : all.filter(s => String(s.title || s.name || '').includes(key));
    if (fuzzy.length === 1 && !byPrefix.length) return fuzzy[0];
    const hits = byPrefix.length ? byPrefix : fuzzy;
    if (!hits.length) {
      if (isFront(key)) return { front: true, id: 'front', title: '前台' };
      throw Error(`找不到会话「${key}」；先用 hub sessions --query 关键词 找编号`);
    }
    throw Error(`「${key}」命中 ${hits.length} 个会话，请写编号：` + hits.slice(0, 8).map(s => `${short(s.id)} ${oneLine(s.title || s.name, 24)}`).join('；'));
  }

  // 只查「谁是谁的负责人」：用组队服务的轻量名册，不生成整份组队视图（2026-12-07 主进程卡死修复）。
  const rosters = () => (team && typeof team.listRosters === 'function' ? team.listRosters() : team?.listTeams?.()) || [];

  // ---- 防繁殖 ----
  // 层数以落盘谱系为准（建会话、招成员时同步登记，离队休眠不消失）；没登记的老成员按组队关系推导，含已离队的（审查 P1-3）。
  function teamLeadOf(sid) {
    const live = team?.teamOfMember?.(sid)?.team?.leadSid;
    if (live) return live;
    try { for (const t of rosters()) if ((t.members || []).some(m => m.sid === sid)) return t.leadSid; } catch {}
    return null;
  }
  function depthOf(sid, seen = new Set()) {
    if (!sid || seen.has(sid)) return 0;
    seen.add(sid);
    const rec = load().lineage[sid];
    if (rec) return rec.depth;
    const lead = teamLeadOf(sid);
    return lead && lead !== sid ? depthOf(lead, seen) + 1 : 0;
  }
  const stamp = x => typeof x === 'number' ? x : Number(x?.at) || 0;
  function recentCreates(sid) { const t = now(); return (load().creates[sid] || []).filter(x => t - stamp(x) < HOUR); }
  // 树上的级数（2026-12-07）：顶层 = 1。在负责人树上按树实时算（挂接、移动、移到顶层后立即生效）；
  // hub 刚建、还没收编进树的子会话按谱系父的级数 +1（防止抢在收编前再建一层）；前台派出的、已移到顶层的、独立会话都是第 1 级。
  // 没接组队服务（公司版未启用、单测）时退回出生链：depthOf + 1。
  function treeDepthOf(sid, seen = new Set()) {
    if (!sid || seen.has(sid) || seen.size > 16) return 1;
    seen.add(sid);
    if (typeof team?.treeDepthOf !== 'function') return depthOf(sid) + 1;
    let depth = 1, root = sid;
    try { if (team.teamOfLead?.(sid) || team.teamOfMember?.(sid)) { depth = team.treeDepthOf(sid); root = team.treeOf?.()?.rootOf?.(sid) || sid; } } catch {}
    // 整棵树的根还没被收编（hub 刚建出来、它就先招了人）：根按谱系父算，整棵树跟着往下数。
    const rec = load().lineage[root];
    if (rec && rec.via === 'hub' && !rec.adopted && rec.parent && rec.parent !== root && !isFront(rec.parent)) return depth + treeDepthOf(rec.parent, seen);
    return depth;
  }
  function checkDepth(sid) {
    const { maxDepth } = limits();
    const depth = treeDepthOf(sid);
    if (depth >= maxDepth) throw Error(`防繁殖：你这个会话在负责人树的第 ${depth} 级（顶层是第 1 级），最多 ${maxDepth} 级，不能再建会话或招人。需要更多人手请向你的上级或用户说明「Hub 缺 X」，由上层来建`);
    return depth;
  }
  function checkQuota(sid) {
    const { createsPerHour } = limits(), recent = recentCreates(sid);
    if (recent.length >= createsPerHour) {
      const wait = Math.max(1, Math.ceil((Math.min(...recent.map(stamp)) + HOUR - now()) / 60000));
      throw Error(`防繁殖：本会话一小时内已建 ${recent.length} 个会话（上限 ${createsPerHour}，config hubCli.createsPerHour 可调；按调用方各自计数，整棵树靠层数封顶），还要等约 ${wait} 分钟才能再建`);
    }
  }
  // 同步预留（审查 P1-1/P1-2）：校验层数和名额、定下子会话编号、扣名额、登记谱系、落盘，全部在第一个 await 之前完成。
  // 并发请求依次看到已扣的名额；子会话还没启动、首条任务还没发，谱系就已在盘上。确定没执行再 release 退还。
  function reserveChild(parentSid, { requestId = null, via = 'hub', quota = true, payload = null, task = '' } = {}) {
    checkDepth(parentSid);
    const depth = depthOf(parentSid); // 谱系记出生链（只用于每小时名额与审计），层数护栏看树
    if (quota) checkQuota(parentSid);
    const s = load(), childId = crypto.randomUUID(), at = now();
    if (quota) s.creates[parentSid] = [...recentCreates(parentSid), { at, requestId, childId }];
    s.lineage[childId] = { parent: parentSid, depth: depth + 1, at, via, ...(requestId ? { requestId, pending: true } : {}), ...(payload ? { payload } : {}), ...(task ? { task: String(task).slice(0, 4000) } : {}) };
    save();
    return { id: childId, depth: depth + 1, release: () => releaseChild(parentSid, childId) };
  }
  function releaseChild(parentSid, childId) {
    const s = load();
    delete s.lineage[childId];
    if (s.creates[parentSid]) s.creates[parentSid] = s.creates[parentSid].filter(x => x?.childId !== childId);
    s.watches = s.watches.filter(w => w.target !== childId);
    save();
  }
  // 组队招人走同一护栏（审查 P1-3）：所有负责人都受层数限制；hub 派生的负责人（第 1 层起）每招一人也扣它的小时名额。
  const autoBorn = sid => !!load().lineage[sid] || meta(sid)?.purpose === 'hub-assistant-task';
  const teamGuard = {
    checkDepth: leadSid => checkDepth(leadSid),
    // 每小时名额（复审 r1 #7，负责人 #28 收窄）：防繁殖针对自动建出的链路。招人时只有「hub 建出的」（谱系里有记录）
    // hub session new、hub tree new-parent 本身就是 hub 命令，一律扣调用方名额。
    reserveMember: leadSid => reserveChild(leadSid, { via: 'team', quota: autoBorn(leadSid) }),
    // 组队挑号时把负责人用 hub session new 建的子会话也算进同组（core/account-siblings.js）。函数声明会提升，这里可直接引用。
    childrenOf: sid => childrenOf(sid),
  };
  try { team?.setLineageGuard?.(teamGuard); } catch (error) { logger.warn?.('[hub-cli] team guard', error.message); }

  // ---- 列会话 ----
  function sessions({ query = '', status = '', all = false } = {}) {
    const teams = (() => { try { return team?.listTeams?.() || []; } catch { return []; } })();
    // 只认当前在队关系（2026-11-30 W1）：离队的历史成员不再标「成员」，也不挂负责人归属。
    const leads = new Set(teams.map(t => t.leadSid)), members = new Map(), former = new Map();
    for (const t of teams) for (const m of t.members || []) {
      if (!m.sid) continue;
      if (m.status === 'dismissed') { if (!members.has(m.sid)) former.set(m.sid, m.memberId); }
      else { members.set(m.sid, { memberId: m.memberId, leadSid: t.leadSid }); former.delete(m.sid); }
    }
    const leadTitle = id => oneLine(meta(id)?.title || meta(id)?.name || '', 40) || null;
    // 中层（2026-12-07 多级树）：自己带队、又在上级队里，标「中层负责人」并给出上级。
    const roleOf = id => leads.has(id) && members.has(id) ? { role: '中层负责人（上级队里是 ' + members.get(id).memberId + '）', leadId: members.get(id).leadSid, leadTitle: leadTitle(members.get(id).leadSid) }
      : leads.has(id) ? { role: '负责人' }
      : members.has(id) ? { role: '成员 ' + members.get(id).memberId, leadId: members.get(id).leadSid, leadTitle: leadTitle(members.get(id).leadSid) }
      : former.has(id) ? { role: '已离队 ' + former.get(id) } : {};
    const word = s => require('../hub-assistant/slim').stateWord(s);
    const statusKey = { running: '在办', busy: '在办', waiting: '等你', idle: '空闲', closed: '已关', dormant: '已关', error: '出错' };
    let rows = assistant.sessions().filter(s => !INTERNAL_PURPOSE.test(String(s.purpose || '')));
    if (query) { const k = String(query).toLowerCase(); rows = rows.filter(s => [s.id, s.title, s.name, s.kind, s.cwd, s.model].some(v => String(v || '').toLowerCase().includes(k))); }
    if (status) { const want = statusKey[String(status).toLowerCase()] || String(status); rows = rows.filter(s => word(s).startsWith(want)); }
    const last = s => Number(s.lastMessageTime || s.lastCompletedAt || s.updatedAt || s.createdAt || 0);
    if (!all && !query && !status) rows = rows.filter(s => s.isOpen || now() - last(s) < 48 * HOUR);
    rows.sort((a, b) => last(b) - last(a));
    const total = rows.length;
    rows = rows.slice(0, all ? 200 : 60);
    const lineage = load().lineage;
    return { total, shown: rows.length, note: total > rows.length ? '只列了最近的，用 --query 或 --all 看更多' : undefined,
      front: '给前台发话：hub session send --to front',
      sessions: rows.map(s => ({ id: s.id, title: oneLine(s.title || s.name, 40), kind: s.kind, model: require('../session-capabilities').sessionModelId(s) || s.model || null,
        status: word(s), cwd: s.cwd || null, ...roleOf(s.id),
        ...(lineage[s.id] ? { createdBy: short(lineage[s.id].parent), depth: lineage[s.id].depth } : {}) })) };
  }

  // ---- 建会话 ----
  const findReservation = (sid, requestId) => Object.entries(load().lineage).find(([, r]) => r.requestId === requestId && r.parent === sid) || null;
  const queued = rid => { const q = assistant.dispatchQueue; return !!(q?.running?.has?.(rid) || q?.jobs?.some?.(j => j.id === rid)); };
  async function sessionNew(sid, args) {
    const me = caller(sid);
    const task = String(args.task || '').trim();
    if (!task) throw Error('请用 --task 或 --task-file 写清任务');
    // 不写 --cwd 时继承调用方会话的工作目录（m5 实测：原先落到 Hub 默认目录）；调用方目录已不存在才用 Hub 默认。
    if ((args.cwd === undefined || args.cwd === '') && me.cwd && path.isAbsolute(String(me.cwd)) && fs.existsSync(String(me.cwd))) args = { ...args, cwd: String(me.cwd) };
    if (task.length > 50000) throw Error('任务书超过 5 万字');
    // antigravity / agy 是 gemini 的口头叫法（2026-11-23），入口处归一。
    const kinds = require('../ai-kinds'), kind = kinds.resolveKindAlias(args.kind);
    const homeKinds = kinds.ALL_AI_KINDS.filter(k => k !== 'codeagent');
    if (!kind) throw Error('请用 --kind 指定后端（claude / codex / gemini(antigravity) …；hub models 看可选）');
    if (kind === 'codeagent') throw Error(`这个版本不提供 codeagent；可选：${homeKinds.join(' / ')}`);
    if (!kinds.ALL_AI_KINDS.includes(kind)) throw Error(`没有后端「${kind}」；可选：${homeKinds.join(' / ')}（antigravity / agy 等同 gemini）`);
    const opKey = String(args.operationKey || crypto.randomUUID());
    const requestId = 'hub-new-' + hash(sid + '\n' + opKey);
    const action = { type: 'create', requestId, kind, title: String(args.title || oneLine(task, 30) || 'hub 新建会话').slice(0, 100), text: task,
      ...Object.fromEntries(['model', 'effort', 'account', 'cwd', 'scene'].filter(k => args[k] !== undefined && args[k] !== '').map(k => [k, String(args[k])])) };
    const ignoredAccount = action.account && args.userNamed !== true ? action.account : '';
    if (ignoredAccount) delete action.account;
    // 幂等先于名额（审查 P2-1）：同 key 重试先找原预留，命中就回原结果，不再扣名额、不被上限拦。
    // 预留绑定任务内容（复审 m7 新 P1）：同一个 key 换了内容当场拒绝，不让一份错误参数的请求「代表」另一份去退额删谱系。
    const payload = hash(JSON.stringify({ ...action, requestId: undefined }));
    const existing = findReservation(sid, requestId);
    if (existing && existing[1].payload && existing[1].payload !== payload) throw Error('这个 operationKey 已用于另一份任务；换一个 key，或按原任务原样重试');
    let childId, depth;
    if (existing) { childId = existing[0]; depth = existing[1].depth; }
    else ({ id: childId, depth } = reserveChild(sid, { requestId, payload, task })); // 记下首条任务原文：日后挂给新负责人时，接管简报的「最初任务」用它
    // 退还只在「没有别的请求在处理这份预留、也没进账本和开工排队」时做。
    const releaseIfSole = () => { if (!holders.get(requestId) && !assistant.store.has(requestId) && !queued(requestId)) releaseChild(sid, childId); };
    // 关注在首条任务发出前建好（审查 P2-2）：新会话没有历史，游标从头读，快速回复不会被当成旧回复吞掉。
    // 重试时也从头读：子会话的历史全是这次任务的，已交卷就把最新一条送回，不当旧回复跳过。
    if (args.watch) { addWatch(sid, childId, { fresh: true }); save(); }
    // desiredSessionId：用预留的编号建会话；frontOwned=false：不登记为前台负责人、不进前台健康处置（审查 P2-5）。
    const options = { issuerSessionId: sid, plainTask: true, taskPurpose: null, desiredSessionId: childId, frontOwned: false };
    inflight.add(requestId); hold(requestId);
    let result;
    let preflightError = null;
    try {
      if (!existing) {
        // 与前台 create_session 同样的预检：型号、深度、场景、账号、目录写错当场报错，并退还刚预留的名额。
        try {
          const profiles = require('../hub-assistant/profiles'), dispatch = require('../hub-assistant/dispatch');
          const route = profiles.resolveTask(action, await assistant.deps.getDefaults?.(kind) || {});
          assistant.validateTaskScene(action.scene, kind, route.opts);
          dispatch.launchOptions(kind, action, assistant.dispatchAccounts());
        } catch (error) { preflightError = error; }
      }
      if (preflightError) throw preflightError;
      // 新任务走前台同一条开工排队（同时启动数有上限）；已入账的重试回账本结果；排队、开工中的重试回原排队回执。
      result = assistant.store.has(requestId) ? await assistant.execute(action, options) : await assistant.dispatchQueue.submit({ id: requestId, action, options });
    } catch (error) {
      if (unhold(requestId) === 0) { inflight.delete(requestId); if (preflightError) releaseIfSole(); }
      throw error;
    }
    if (unhold(requestId) === 0) inflight.delete(requestId);
    // 没进账本、也不在开工排队的失败 = 确定没执行（execute 落账前就拒绝了）：退还名额、撤销谱系。
    if (result?.ok === false && !assistant.store.has(requestId) && !queued(requestId)) {
      releaseIfSole();
      return { ok: false, state: 'rejected', error: result.error || '没建成', operationKey: opKey, note: '没建成，名额已退还' };
    }
    settleReservations();
    save(); arm();
    const newId = assistant.store.get?.('reserved:' + requestId) || result?.sessionId || null;
    // 兜底：实际建出的编号与预留不一致（不应发生），谱系改记到实际编号，层数护栏不失效。
    if (newId && newId !== childId && load().lineage[childId]) {
      const s = load(); s.lineage[newId] = s.lineage[childId]; delete s.lineage[childId];
      for (const w of s.watches) if (w.target === childId) w.target = newId;
      for (const c of s.creates[sid] || []) if (c?.childId === childId) c.childId = newId;
      logger.warn?.('[hub-cli] 预留编号未生效，已改记到实际会话', short(childId), '→', short(newId)); save();
    }
    if (adoptChildren()) save();
    const rt = result?.runtime || {};
    // 会话已建成、首条任务送达暂未确认（Antigravity 等没有即时提交回执的后端常见，确认随后由 hook 补记）：
    // 报建成并说明，不让调用方以为没建成而重试（m5 实测 P2：agy 原生记录里任务和回复都在，回执却是 ok:false）。
    const createdUnconfirmed = result?.state === 'unknown' && !!newId && !!assistant.deps.getSession(newId) && !result?.error;
    if (createdUnconfirmed) return { ok: true, state: 'created-unconfirmed', sessionId: newId, operationKey: opKey, ...(existing ? { duplicate: true } : {}),
      actual: { kind: rt.kind || kind, model: rt.model || null, effort: rt.effort || null, account: rt.account || null, cwd: rt.cwd || null },
      accountReason: accountReasonText(result?.dispatch?.reason, ignoredAccount), depth,
      note: `会话已建成、在侧栏可见；首条任务已发出，送达确认还没回来。别重试，用 hub session read --id ${newId} 看它是否开工${args.watch ? '；它回复后摘要会送回你这个会话' : ''}。` };
    return { ok: result?.ok !== false, state: result?.state || null, sessionId: newId || childId, operationKey: opKey, ...(existing ? { duplicate: true } : {}),
      actual: newId ? { kind: rt.kind || kind, model: rt.model || null, effort: rt.effort || null, account: rt.account || null, cwd: rt.cwd || null } : undefined,
      accountReason: accountReasonText(result?.dispatch?.reason, ignoredAccount), summary: result?.summary, error: result?.error, depth,
      note: (result?.state === 'queued' ? '开工排队中，轮到会自动启动（编号已定）；' : '') + `新会话在侧栏可见。${args.watch ? '它回复后摘要会送回你这个会话。' : '要等它回复可用 hub session send --to <编号> --watch 或 hub session read'}。结果不明时用同一个 --key ${opKey} 重试，不会重复建` };
  }
  // 建成后立即挂；排队开工的、Hub 重启后的老谱系（补挂已散落的）由后台推进补上。会话暂时查不到时最多重试 ADOPT_MAX_TRIES 次。
  const adoptTries = new Map();
  const adoptable = (id, rec) => rec?.via === 'hub' && !rec.pending && !rec.adopted && !id.startsWith('pending:') && (adoptTries.get(id) || 0) < ADOPT_MAX_TRIES;
  function adoptChildren() {
    if (typeof team?.adoptHubChild !== 'function') return false;
    let changed = false;
    const lineage = load().lineage;
    // 由浅到深：父会话先挂好，孙会话才能跟着挂到同一负责人。父会话还在等首条回执（pending）或还没挂上时先不挂孙会话，
    // 否则孙会话会把父会话变成临时负责人，父会话之后永久挂不回原项目（Codex 审查 P2）。
    for (const [id, rec] of Object.entries(lineage).sort((a, b) => (a[1]?.depth || 0) - (b[1]?.depth || 0))) {
      if (!adoptable(id, rec)) continue;
      const up = lineage[rec.parent];
      if (up?.via === 'hub' && !up.adopted && (up.pending || adoptable(rec.parent, up))) continue;
      let r;
      try { r = team.adoptHubChild({ parentSid: rec.parent, sessionId: id }); }
      catch (error) { r = { ok: false, reason: error.message }; }
      if (r?.final) { rec.adopted = r.ok ? (r.leadSid || true) : 'skip:' + (r.reason || '?'); adoptTries.delete(id); changed = true; }
      else adoptTries.set(id, (adoptTries.get(id) || 0) + 1);
    }
    return changed;
  }
  // 预留对账：进了账本的转正；不在账本、不在开工排队、本进程也没在处理的，说明确定没执行（排队开工前被拒、重启前没提交），退还。
  // 旧版本留下的 pending:<requestId> 谱系按账本里的预留编号迁移（审查 P2-6）。
  function settleReservations() {
    const s = load();
    let changed = false;
    for (const [key, rec] of Object.entries(s.lineage)) {
      if (key.startsWith('pending:')) {
        const id = assistant.store.get?.('reserved:' + rec.requestId);
        if (id) {
          const { pending, ...kept } = rec; s.lineage[id] = kept; delete s.lineage[key]; changed = true;
          for (const w of (s.pendingWatch || []).filter(w => w.requestId === rec.requestId)) addWatch(w.caller, id, { fresh: true });
          s.pendingWatch = (s.pendingWatch || []).filter(w => w.requestId !== rec.requestId);
        } else if (now() - rec.at > QUEUE_TTL_MS) { delete s.lineage[key]; changed = true; }
        continue;
      }
      if (!rec.pending || inflight.has(rec.requestId)) continue;
      if (assistant.store.has(rec.requestId)) { delete rec.pending; changed = true; }
      else if (!queued(rec.requestId)) { releaseChild(rec.parent, key); changed = true; }
    }
    return changed;
  }

  // ---- 实时名册（2026-11-30 W1）：只认当前在队关系；已离队、已转队的历史归属一律不算 ----
  // 解析口径与 hub-team send 一致：先看是不是负责人，再看是不是在队成员（teamOfMember 已排除离队的）。
  function liveTeamOf(sid) {
    if (!team || !sid) return null;
    try {
      const asLead = team.teamOfLead?.(sid);
      if (asLead) return asLead;
      const asMember = team.teamOfMember?.(sid);
      if (asMember?.team && asMember.member && asMember.member.status !== 'dismissed') return asMember.team;
    } catch {}
    return null;
  }
  // 收发双方当前同属一个团队：返回 hub-team 的收件编号（负责人是 lead，成员是 m1…）。
  // 中层（2026-12-07 多级树）既是本队负责人、又是上级队成员：发给上级走上级队（--to lead），发给自己的成员走本队（--to mN）。
  function sameTeamRoute(sid, target) {
    if (!team || !sid || typeof team.invoke !== 'function') return null;
    let own = null, up = null;
    try { own = team.teamOfLead?.(sid) || null; const m = team.teamOfMember?.(sid); if (m?.team && m.member && m.member.status !== 'dismissed') up = m.team; } catch {}
    if (up && target.id === up.leadSid) return { to: 'lead', leadSid: up.leadSid };
    const memberIn = t => { const m = (t?.members || []).find(x => x.sid === target.id && x.status !== 'dismissed'); return m ? { to: m.memberId, leadSid: t.leadSid } : null; };
    if (own) return memberIn(own);
    return up ? memberIn(up) : null;
  }
  // 目标是外队的现任在队成员（本身不是任何团队的负责人）：不越级直发，指给它的现任负责人。
  function foreignMemberLead(target) {
    if (!team || target.front) return null;
    try {
      if (team.teamOfLead?.(target.id)) return null;
      const found = team.teamOfMember?.(target.id);
      if (!found?.team?.leadSid || !found.member || found.member.status === 'dismissed') return null;
      return found.team.leadSid;
    } catch { return null; }
  }
  function leadCard(leadSid) {
    const m = meta(leadSid);
    let status = '会话不在';
    try { if (m) status = require('../hub-assistant/slim').stateWord(assistant.sessions().find(x => x.id === leadSid) || { ...m, id: leadSid }); } catch {}
    return { id: leadSid, title: oneLine(m?.title || m?.name || '未命名负责人', 40), status };
  }

  // ---- 轻量指标（hub stats）：按小时桶计数，最多留 48 个桶 ----
  function bump(key, n = 1) {
    if (!n) return;
    const s = load(), h = String(Math.floor(now() / HOUR));
    const b = (s.metrics[h] ||= {});
    b[key] = (b[key] || 0) + n;
    const keys = Object.keys(s.metrics).sort((a, c) => Number(a) - Number(c));
    while (keys.length > METRIC_HOURS) delete s.metrics[keys.shift()];
  }
  function stats({ hours = 24 } = {}) {
    const n = Math.max(1, Math.min(METRIC_HOURS, Math.floor(Number(hours)) || 24));
    trimNotes(); // 先清过期留言再汇总：首次 hub stats 就算上 noteExpired
    const s = load(), cur = Math.floor(now() / HOUR), totals = Object.fromEntries(METRIC_KEYS.map(k => [k, 0])), hourly = [];
    for (let h = cur - n + 1; h <= cur; h++) {
      const b = s.metrics[String(h)] || {};
      const row = Object.fromEntries(METRIC_KEYS.map(k => [k, Number(b[k]) || 0]));
      for (const k of METRIC_KEYS) totals[k] += row[k];
      const d = new Date(h * HOUR), p2 = v => String(v).padStart(2, '0');
      hourly.push({ hour: `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:00`, ...row });
    }
    return { hours: n, totals, pendingNotes: s.notes.length,
      wakeTrend: hourly.map(x => `${x.hour.slice(6)} ${x.wakeSent}`).join(' | '),
      hourly: hourly.filter(x => METRIC_KEYS.some(k => x[k])),
      note: 'wakeSent 真正叫醒的外发；noteQueued 留言入箱；notePiggybacked 搭便车送达的留言；noteExpired 24 小时没等到唤醒而过期清掉的留言；sameTeamRouted 同队转组队通道；foreignBlocked 拦下的越级外队成员；unknownDelivery 送达未确认（W11a 起为核实期满仍无证据的条数）；watchDeduped 防回程双醒撤掉的关注；noticeSet 发布或更新的全局公告版本数；noticeLeadsNotified 公告通知到的活跃负责人人次；crossProjectWake 带 --reason 放行的跨项目直醒；externalNoted / externalWaked 会话外本机常驻程序（总台等）经落盘投递口放行的留言与叫醒；externalRejected 投递口拒收（未登记、过期、限频、目标已关等）；eventKicks 回合结束事件踢动排队推进的次数；watchEventHits --watch 直接用完成事件正文送回的回复提醒；watchPollHits 读盘兜底送回的回复提醒；sendCancelled hub session cancel 撤回的消息与留言；queueFolded 排队期间被并入同一收件人另一条消息一起送达（或一起结果不明）的条数；readConsumed 收件方用 hub session read 读到、记为已送达不再推送的排队消息；unknownResolved 投递结果不明、核实期内找到对方已收到证据而改判送达的条数；quotaHeld 收件方额度已用尽（有确切重置时刻）而暂挂、到点或换号后再送的消息条数（hub send 与组队通道合计）；memberBatchFolded 组队给成员的投递并进同一批、少叫醒的条数。按本机时间整点分桶，wakeTrend 是每小时叫醒数。' };
  }

  // ---- 被动收件箱（--note）：只入箱，随对方下一次跨会话唤醒消息一并送达，绝不单独开回合 ----
  // 已被某条排队中的唤醒消息冻结选中的留言（attachedNoteIds）：别的消息不再重复带，过期也先留着等它送完。
  function reservedNoteIds(exceptId = null) {
    const set = new Set(teamNoteIds);
    for (const o of load().outbox) if ((o.state === 'queued' || (o.state === 'unknown' && o.verify)) && o.id !== exceptId) for (const n of o.attachedNoteIds || []) set.add(n);
    return set;
  }
  // 升级零丢字（W8 返工 P1-1）：W8 前入箱的旧格式留言（正文在 text、没有 rawPath）就地补落盘，转成摘要 + 路径；
  // 写盘失败或编号不是标准格式的保留 text，渲染时附全文（受 NOTE_BUDGET 保护），任何情况下不丢字。
  // persist=false（返工 R2 P1-3）：只改内存，随调用方既有的那次 save() 一起落盘，不单独多写一次 state.json。
  function migrateLegacyNotes({ persist = true } = {}) {
    const s = load();
    let changed = false;
    for (const x of s.notes) {
      if (x.rawPath || x.noticeTopic || typeof x.text !== 'string' || !x.text || !NOTE_ID_RE.test(String(x.id))) continue;
      try { x.rawPath = writeNoteRaw(x.id, x.text); } catch (error) { logger.warn?.('[hub-cli] 旧留言补落盘失败，保留原文', error.message); continue; }
      x.rawChars = x.text.length; x.summary = oneLine(x.text, 60); delete x.text; changed = true;
    }
    if (changed && persist) save();
    return changed;
  }
  function trimNotes() {
    const migrated = migrateLegacyNotes({ persist: false });
    const s = load(), t = now(), reserved = reservedNoteIds();
    const overdue = s.notes.filter(x => !noteLive(x, t) && !reserved.has(x.id));
    const { reports, deferred } = makeExpiryReports(overdue, t);
    for (const id of deferred) reserved.add(id); // 回告写盘失败时，原留言留待重试。
    const expired = overdue.filter(x => !x.expirySourceIds && !deferred.has(x.id)).length;
    const live = s.notes.filter(x => noteLive(x, t) || reserved.has(x.id));
    // 公告留言（W4）：公告已过期、清除或有了新版本的旧版留言作废（已被冻结附送的留着等它送完）。
    // 公告文件暂时读不了：看不出公告是否失效，公告留言一律先留着（审查 m16/m17 R4）。
    const readable = notices.isReadable();
    const fresh = live.filter(x => !x.noticeTopic || reserved.has(x.id) || !readable || notices.stillUnseen(x.to, x.noticeTopic, x.noticePub));
    const voided = live.length - fresh.length;
    fresh.push(...reports);
    // 冻结的留言和未送达的回告先保住，其余按新旧留最近的。
    const protectedNote = x => reserved.has(x.id) || !!x.expirySourceIds;
    const others = fresh.filter(x => !protectedNote(x)), rest = Math.max(0, NOTES_MAX - (fresh.length - others.length));
    const keep = new Set(rest > 0 ? others.slice(-rest) : []);
    s.notes = fresh.filter(x => protectedNote(x) || keep.has(x));
    const receipts = s.consumedNotes.filter(x => t - x.deliveredAt < QUEUE_TTL_MS).slice(-CONSUMED_MAX);
    const receiptsTrimmed = receipts.length !== s.consumedNotes.length;
    s.consumedNotes = receipts;
    let expiryRefsTrimmed = false;
    for (const [id, until] of Object.entries(s.expiryFileRefs || {})) {
      if (until > t) continue;
      delete s.expiryFileRefs[id];
      expiryRefsTrimmed = true;
    }
    if (expired) bump('noteExpired', expired);
    if (reports.length) bump('noteExpiryNotified', reports.length);
    if (overdue.length > deferred.size || receiptsTrimmed || expiryRefsTrimmed || voided || migrated) save(); // 首次 hub stats 即准、重启不丢计数
    sweepNoteFiles();
  }

  function makeExpiryReports(overdue, at) {
    const bySender = new Map(), reports = [], deferred = new Set();
    for (const note of overdue) {
      if (!note.from || note.from === 'hub' || note.system || note.noticeTopic || note.external) continue;
      if (!bySender.has(note.from)) bySender.set(note.from, []);
      bySender.get(note.from).push(note);
    }
    for (const [to, notes] of bySender) {
      if (at >= noteExpiryRetryAt) {
        const byRecipient = new Map();
        for (const note of notes) {
          if (!byRecipient.has(note.to)) byRecipient.set(note.to, []);
          byRecipient.get(note.to).push(note);
        }
        const sections = [...byRecipient].map(([recipient, group]) => [
          `你留给「${group[0].toTitle || '未命名会话'}」（${short(recipient)}）的 ${group.length} 条留言 24 小时没被看到，已过期。`,
          ...group.map(n => `- ${noteSummary(n)}${n.rawPath ? ` · 原文：${n.rawPath}` : ''}`),
        ].join('\n'));
        const text = [...sections, '若对方仍需要知道，请改用 --wake；全员长期有效的信息用 hub notice。'].join('\n\n');
        const expirySourceIds = notes.map(n => n.id);
        const id = 'hub-send-' + hash('note-expiry\n' + to + '\n' + expirySourceIds.join('\n'));
        try {
          const rawPath = writeNoteRaw(id, text);
          reports.push({ id, from: 'hub', fromTitle: 'Hub 留言回告', to, toTitle: notes[0].fromTitle, at,
            summary: byRecipient.size === 1 ? oneLine(sections[0]) : `你留给 ${byRecipient.size} 个会话的 ${notes.length} 条留言 24 小时没被看到，已过期。`,
            rawPath, rawChars: text.length, system: true, expirySourceIds });
          continue;
        } catch (error) { logger.warn?.('[hub-cli] 留言过期回告落盘失败，保留原留言重试', error.message); }
      }
      for (const note of notes) deferred.add(note.id);
    }
    if (deferred.size && at >= noteExpiryRetryAt) noteExpiryRetryAt = at + 60000;
    return { reports, deferred };
  }

  // 只有留言时 hub 轮询会停。按最近的到期时刻唤起清理，无需为了留言维持投递轮询。
  function scheduleNoteExpiry() {
    if (!noteExpiryEnabled) return;
    const s = load(), reserved = reservedNoteIds();
    let next = Infinity;
    for (const note of s.notes) {
      if (!reserved.has(note.id)) next = Math.min(next, Math.max((Number(note.at) || 0) + QUEUE_TTL_MS, Number(note.keepUntil) || 0));
    }
    for (const until of Object.values(s.expiryFileRefs || {})) next = Math.min(next, until);
    next = Math.max(next, noteExpiryRetryAt);
    if (next === noteExpiryAt) return;
    clearTimeout(noteExpiryTimer);
    noteExpiryAt = next;
    noteExpiryTimer = !Number.isFinite(next) ? null : setTimeout(() => {
      noteExpiryAt = Infinity;
      noteExpiryTimer = null;
      try { trimNotes(); }
      catch (error) { noteExpiryRetryAt = now() + 60000; logger.warn?.('[hub-cli] 留言过期清理失败', error.message); }
      scheduleNoteExpiry();
    }, Math.max(0, next - now()));
    noteExpiryTimer?.unref?.();
  }
  // ---- 留言原文落盘（W8）：${dataDir}/hub-cli/notes/<id>.md，临时文件 + rename 原子写；写盘失败抛错，调用方不入箱 ----
  const notesDir = path.join(dataDir, 'hub-cli', 'notes');
  function writeNoteRaw(id, message, re = NOTE_ID_RE) {
    if (!re.test(id)) throw Error('留言编号不合法，拒绝落盘');
    const file = path.join(notesDir, id + '.md');
    if (path.dirname(path.resolve(file)) !== path.resolve(notesDir)) throw Error('留言落盘路径越界，拒绝落盘');
    fs.mkdirSync(notesDir, { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    try { fs.writeFileSync(tmp, message, 'utf8'); noticeLib.renameRetry(tmp, file); }
    catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
    return file;
  }
  // 孤儿原文清理：超过 48 小时且没有收件箱、附送回执、回告或冻结投递引用才删（含残留临时文件）。
  // 随 trimNotes 顺手做，不另开定时器；目录不存在或单个文件出错都跳过。
  function sweepNoteFiles() {
    let names;
    try { names = fs.readdirSync(notesDir); } catch { return 0; }
    const s = load(), refs = new Set([...s.notes.map(x => x.id), ...s.consumedNotes.map(x => x.id)]);
    for (const note of s.notes) for (const id of note.expirySourceIds || []) refs.add(id);
    for (const id of Object.keys(s.expiryFileRefs || {})) refs.add(id);
    for (const o of s.outbox) { for (const id of o.attachedNoteIds || []) refs.add(id); if (o.foldRawPath || o.readRawPath) refs.add(o.id); }
    let removed = 0;
    for (const name of names) {
      const m = /^(hub-(?:send|note|watch|reply)-[0-9a-f]{24})\.md(?:\.\d+\.tmp)?$/.exec(name);
      if (!m || (refs.has(m[1]) && !name.endsWith('.tmp'))) continue;
      const file = path.join(notesDir, name);
      try { if (now() - fs.statSync(file).mtimeMs > NOTE_FILE_TTL_MS) { fs.unlinkSync(file); removed++; } } catch {}
    }
    return removed;
  }
  // 原文字数：新格式记 rawChars，旧格式（W8 前落盘、正文存在 text 里）按 text 长度。
  const noteChars = x => Number(x.rawChars) || String(x.text || '').length;
  const noteSummary = x => x.summary || oneLine(x.text, 60);
  // 公告留言（W4）：公告仍是这一版、收件方也还没看过（如已 hub notice list 看过）、且仍在公告范围内（W8）才算待附。
  // keepIds（返工 R2 P1-1）：解冻重拼时原本已冻结的留言，靠冻结豁免过了 24 小时也照样附上，不漏附。
  // keepUntil（R3 P1-2）：重拼时被预算挤出的超龄冻结留言给一次 24 小时宽限，原 at 不变、只续一次。
  const noteLive = (x, t) => t - x.at < QUEUE_TTL_MS || Number(x.keepUntil) > t;
  const notesFor = (to, keepIds = null) => load().notes.filter(x => x.to === to && (noteLive(x, now()) || !!keepIds?.has(x.id)) && (!x.noticeTopic || noticeStillApplies(to, x.noticeTopic, x.noticePub)));
  // W4 旧版公告留言的 text 是整条 noticeMessage（带「[公告 topic#rev]」头）：去掉头再取摘要，免得拼出双头。
  const stripNoticeHeader = t => String(t || '').replace(/^\[公告 [^\]\n]+\](?:（紧急）)?\s*/, '');
  // W8：每条留言只附一行摘要和原文路径，绝不把长文贴进收件方正文；首行结构不变，末尾固定收口句。
  // 公告留言复用公告摘要行；没能落盘的旧格式长留言附全文（升级零丢字，篇幅由 NOTE_BUDGET 管）。
  function notesBlock(notes) {
    const clock = at => { const d = new Date(at); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const line = x => {
      if (x.noticeTopic) return noticeLib.noticeSummaryLine({ topic: x.noticeTopic, rev: x.noticeRev, text: x.summary || stripNoticeHeader(x.text) });
      const head = `- [${x.fromTitle || '未命名会话'} (${short(x.from)}) ${clock(x.at)}] `;
      if (x.rawPath) return `${head}${noteSummary(x)}（完整原文 ${noteChars(x)} 字：${x.rawPath}）`;
      // 没能落盘的旧留言：超过 60 字或含换行（短的多行代码、清单）都原样给全文，不经 oneLine 折叠（R2 P2）。
      if (typeof x.text === 'string') return (x.text.length > 60 || /[\r\n]/.test(x.text)) ? `${head}（旧版留言，原文未能落盘，全文 ${x.text.length} 字如下）\n${x.text}` : `${head}${x.text}`;
      return `${head}${noteSummary(x)}`;
    };
    return `\n\n—— 以下是期间别的会话留给你的 ${notes.length} 条留言（当时未单独叫醒你，按先后附上）——\n` +
      notes.map(line).join('\n') + '\n' + NOTES_TAIL;
  }
  // 按先后逐条装进本次唤醒，整条正文不超过 NOTE_BUDGET；第一条装不下的及其后的都留在箱里等下一次。
  function pickNotes(item, baseLen = item.text.length, keepIds = null) {
    const reserved = reservedNoteIds(item.id), picked = [];
    for (const n of notesFor(item.to, keepIds).filter(x => !reserved.has(x.id))) {
      if (baseLen + notesBlock([...picked, n]).length > NOTE_BUDGET) break;
      picked.push(n);
    }
    return picked;
  }

  function takeTeamNotes(to, baseLen) {
    const picked = pickNotes({ to }, baseLen);
    const ids = picked.map(n => n.id);
    for (const id of ids) teamNoteIds.add(id);
    return { ids, tail: picked.length ? notesBlock(picked) : '' };
  }

  function finishTeamNotes(to, ids, deliveredVia) {
    const reserved = new Set(ids.filter(id => teamNoteIds.delete(id)));
    if (!deliveredVia || !reserved.size) { scheduleNoteExpiry(); return; }
    const attachedNoteIds = load().notes.filter(n => n.to === to && reserved.has(n.id)).map(n => n.id);
    if (!attachedNoteIds.length) { scheduleNoteExpiry(); return; }
    consumeAttached({ id: deliveredVia, to, attachedNoteIds });
    save();
  }
  // ---- 全局公告随唤醒附送（W4）：收件方没看过的有效公告，紧急优先；同 rev 只附一次，升到新 rev 再附 ----
  const noticeKey = p => `${p.topic}@${p.pub ?? p.pubId}`;
  // 公告范围（W8）：按目标会话的 cwd 和项目根（同仓 worktree 指回主仓）匹配；global 匹配所有，目标没有 cwd 时不匹配特定路径范围。
  function noticeFits(n, sid) {
    const scope = noticeLib.scopeOf(n);
    if (scope === 'global') return true;
    const cwd = cwdOf(sid);
    return !!cwd && noticeLib.scopeMatches(scope, cwd, projectRootOf(cwd));
  }
  // 公告对这个收件方仍然成立（W8 返工 P1-2）：仍是这一版、没看过，且按收件方此刻的 cwd 仍在范围内（排队期间换了目录要复核）。
  function noticeStillApplies(sid, topic, pub) {
    if (!notices.stillUnseen(sid, topic, pub)) return false;
    const cur = notices.current(topic);
    return !!cur && noticeFits(cur, sid);
  }
  // 记已阅失败（写盘出错）只告警：已送达的消息绝不因此被判成失败（审查 m17）。
  function markSeenSafe(sid, pairs) { try { notices.markSeen(sid, pairs); } catch (error) { logger.warn?.('[hub-cli] notice markSeen', error.message); } }
  // 别的排队唤醒已冻结带上的公告：不重复带给同一个收件方。
  function reservedNotices(item) {
    const set = new Set();
    for (const o of load().outbox) if ((o.state === 'queued' || (o.state === 'unknown' && o.verify)) && o.id !== item.id && o.to === item.to) for (const p of o.attachedNotices || []) set.add(noticeKey(p));
    return set;
  }
  // 冻结格式版本（W8 返工 P1-3）：2 = 留言单行摘要 + 路径。升级前冻结、带了留言或公告的旧正文（可能含长文）一律解冻重拼。
  const FROZEN_VER = 2;
  function frozenStillValid(item) {
    if ((item.attachedNoteIds?.length || item.attachedNotices?.length) && item.frozenVer !== FROZEN_VER) return false;
    if ([...(item.attachedNotices || []), ...(item.attachedNotePubs || [])].some(p => !noticeStillApplies(item.to, p.topic, p.pub))) return false;
    const ids = new Set(item.attachedNoteIds || []);
    return !load().notes.some(n => ids.has(n.id) && n.noticeTopic && !noticeStillApplies(item.to, n.noticeTopic, n.noticePub));
  }
  // 冻结本次唤醒要带的留言和公告。没有可附公告时与 W1 完全一致（零开销、正文不变）。
  // 预算顺序：主正文 → 紧急公告 → 留言 → 普通公告，整条不超过 NOTE_BUDGET；装不下的公告保持未读，下一次唤醒再附。
  // baseLen（W11a 返工 R1 P2-6）：主消息要并入别的排队项时，按合并后的正文长度算留言/公告预算。
  function composeAttachments(item, keepIds = null, baseLen = item.text.length) {
    migrateLegacyNotes({ persist: false }); // 随投递前冻结那次 save() 一起落盘
    const reserved = reservedNotices(item);
    // 收件方箱里已有某主题的公告留言：由留言送达，摘要里不重复。
    const viaNote = new Set(notesFor(item.to, keepIds).filter(x => x.noticeTopic).map(x => x.noticeTopic));
    // W8：只附送范围覆盖收件方的公告（global 照旧全附）。
    const candidates = noticeLib.sortForAttach(notices.unseen(item.to)).filter(n => n.topic !== item.noticeTopic && !viaNote.has(n.topic) && !reserved.has(noticeKey(n)) && noticeFits(n, item.to));
    if (!candidates.length) { const picked = pickNotes(item, baseLen, keepIds); return { picked, attached: [], tail: picked.length ? notesBlock(picked) : '' }; }
    const size = (ns, ps) => baseLen + noticeLib.noticesBlock(ns).length + (ps.length ? notesBlock(ps).length : 0);
    const chosen = [];
    for (const n of candidates.filter(x => x.severity === 'urgent')) if (size([...chosen, n], []) <= NOTE_BUDGET) chosen.push(n);
    const picked = pickNotes(item, size(chosen, []), keepIds);
    for (const n of candidates.filter(x => x.severity !== 'urgent')) if (size([...chosen, n], picked) <= NOTE_BUDGET) chosen.push(n);
    return { picked, attached: chosen, tail: noticeLib.noticesBlock(chosen) + (picked.length ? notesBlock(picked) : '') };
  }
  // 附送成功（含结果不明、账本重复）：按冻结的编号清掉留言，并留一条轻量回执，同一个 --key 重试回原结果、不再入箱。
  // 带上的公告（及公告通知本身、公告留言）记为收件方已看过这一版。
  function consumeAttached(item) {
    const ids = item.attachedNoteIds || [], pairs = [...(item.attachedNotices || [])];
    if (pairs.length) item.noticesAttached = pairs.length;
    pairs.push(...(item.attachedNotePubs || []));
    if (item.noticeTopic) pairs.push({ topic: item.noticeTopic, pub: item.noticePub });
    delete item.attachedNoteIds; delete item.finalText; delete item.attachedNotices; delete item.attachedNotePubs; delete item.frozenVer;
    if (ids.length) {
      const s = load(), set = new Set(ids), at = now();
      for (const n of s.notes.filter(x => set.has(x.id))) {
        s.consumedNotes.push({ id: n.id, ...(n.keyHash ? { keyHash: n.keyHash } : {}), from: n.from, to: n.to, toTitle: n.toTitle, at: n.at, deliveredAt: at, via: item.id });
        if (n.expirySourceIds?.length) {
          // 回告送达后给发件人留 24 小时打开原文，独立于轻量回执的容量上限。
          const refs = (s.expiryFileRefs ||= {});
          for (const id of n.expirySourceIds) refs[id] = at + QUEUE_TTL_MS;
        }
        if (n.noticeTopic) pairs.push({ topic: n.noticeTopic, pub: n.noticePub });
      }
      s.consumedNotes = s.consumedNotes.slice(-CONSUMED_MAX);
      s.notes = s.notes.filter(x => !set.has(x.id));
      item.notesAttached = ids.length;
      bump('notePiggybacked', ids.length);
    }
    if (pairs.length) markSeenSafe(item.to, pairs);
  }
  // 确定没发出（失败、过期、改判越级）：解除冻结，留言回到箱里、公告保持未读，等下一次。
  function releaseAttached(item) { delete item.attachedNoteIds; delete item.finalText; delete item.attachedNotices; delete item.attachedNotePubs; delete item.frozenVer; }
  // 防回程双醒：对方正在 watch 我（等我的回复），我又主动发回一条会叫醒它的消息，撤掉那条关注，免得 Hub 再推一条回复提醒。
  // repliedSince（W11a 返工 R3-2）：结果不明事后改判送达时用，按绑定精确撤——只撤「它等的那条消息在被改判消息开始发送之前
  // 就已交给对方」的关注，即被改判的消息正是对它的回复；绑定的消息还在排队、还没交出去、或在被改判消息之后才发出的，都不撤。
  // 旧格式没绑定消息编号的关注，按登记时刻早于开始发送判断。
  function answeredBy(w, since) {
    if (!w.waitMessageId && !w.waitTeamMessageId) return Number(w.at) < since;
    if (watchArmed(w) !== 'armed') return false;
    const sent = watchCutoff(w);
    return sent > 0 && sent < since;
  }
  function dedupeWatch(from, to, { repliedSince = 0 } = {}) {
    const s = load(), before = s.watches.length;
    s.watches = s.watches.filter(w => !(w.caller === to && w.target === from && (!repliedSince || answeredBy(w, repliedSince))));
    bump('watchDeduped', before - s.watches.length);
    return before - s.watches.length;
  }

  // ---- 发话 ----
  function busy(target) {
    const live = assistant.deps.getSession(target.id);
    if (!live) return false;
    // PTY 会话在工具执行中 status 仍可能是 idle：以 hook 记的回合进行中为准（m5 实测：90 秒命令跑着，消息 13 秒就打了进去）。
    try { if (typeof isAgentTurnActive === 'function' && isAgentTurnActive(target.id)) return true; } catch {}
    return require('../session-runtime-truth').sessionRuntimeIsActive(live) || ['running', 'waiting'].includes(live.status);
  }

  function quietRecipientHint(target) {
    if (busy(target) || liveTeamOf(target.id)) return '';
    const lastMessage = timeOf(target.lastMessageTime);
    const lastTurn = Math.max(timeOf(target.lastCompletedAt) || 0, lastMessage === timeOf(target.spawnedAt) ? 0 : lastMessage || 0);
    const idleHours = lastTurn ? Math.floor((now() - lastTurn) / HOUR) : 0;
    return idleHours >= 2 ? `对方近 ${idleHours} 小时没有回合活动，留言可能长时间没人看到。需要对方知道时请用 --wake，全员长期有效的信息用 hub notice。` : '';
  }
  // ---- 跨项目判定（W8） ----
  // 谱系：本会话及其经 hub/组队登记的全部上层（含组队负责人链）。
  function ancestry(sid) {
    const chain = new Set(), lineage = load().lineage;
    for (let cur = sid, i = 0; cur && !chain.has(cur) && i < 32; i++) { chain.add(cur); cur = lineage[cur]?.parent || teamLeadOf(cur); }
    return chain;
  }
  const relatedByLineage = (a, b) => { const up = ancestry(a); return [...ancestry(b)].some(x => up.has(x)); };
  const cwdOf = (sid, fallback = null) => String(fallback?.cwd || meta(sid)?.cwd || '');
  // 返回 null 表示豁免（同项目、项目未知、有谱系、目标是前台）；否则返回双方项目名。同队、发件方是前台、公告由调用方先行排除。
  function crossProjectOf(sid, me, target) {
    if (!target || target.front || isFront(target.id)) return null;
    const a = projectRootOf(cwdOf(sid, me)), b = projectRootOf(cwdOf(target.id, target));
    if (!a || !b || sameOrNested(a, b)) return null;
    if (relatedByLineage(sid, target.id)) return null;
    // 两个项目同名（如都叫 app）时显示完整根路径，免得看成同一个。
    const dup = projectName(a) === projectName(b);
    return { fromRoot: a, toRoot: b, fromProject: dup ? a : projectName(a), toProject: dup ? b : projectName(b) };
  }
  function foreignError(prefix, lead) {
    const error = Error(`${prefix}，不能越级直发；请改发给其现任负责人「${lead.title}」（${short(lead.id)}，当前状态：${lead.status}），由负责人统筹转达`);
    error.code = 'foreign-member'; error.lead = lead;
    return error;
  }
  // 防重发编号（W11a）：收件人也算进哈希（前台用固定字样 front）。升级兼容：W11a 之前按旧编号（只含发件人 + --key）记下、
  // 且收件人相同的记录照旧认作同一条，同 --key 重试不重发；旧编号记录的收件人不同（当初撞号那种），不认。
  function sendIdFor(sid, opKey, toKey) {
    const keyHash = hash(sid + '\n' + opKey), legacy = 'hub-send-' + keyHash, s = load();
    const legacyHit = [s.outbox, s.notes, s.consumedNotes].some(list => list.some(x => x.id === legacy && x.to === toKey));
    return { id: legacyHit ? legacy : 'hub-send-' + hash(sid + '\n' + opKey + '\n' + toKey), keyHash };
  }
  // 2026-11-30 W1：路由顺序——前台 → 同队转 hub-team → 外队在队成员拦下 → 跨队必须 --note/--wake。
  // 第一个 await 之前全部同步：同一个 --key 并发到达时，后到的一定看到先到的占位，不会产生第二条。
  // 收件人给发件人的回信被 Hub 接受（入箱、排队、送达、转组队）后，那条结果不明的消息它多半已收到，改判送达（W11a）。
  // 只认已接受的回信（返工 R1 P1-5）：缺 --note/--wake、被拦、报错的不算；同 --key 重试拿回原结果的也不再算一次。
  async function sessionSend(sid, args) {
    const r = await sessionSendInner(sid, args);
    if (r?.ok && !r.duplicate && r.to && r.to !== 'front' && r.state !== 'cancelled' && resolveVerifyByReply(sid, r.to)) { try { save(); } catch (error) { logger.warn?.('[hub-cli] 回信改判落盘失败', error.message); } }
    return r;
  }
  async function sessionSendInner(sid, args) {
    const me = caller(sid);
    const message = String(args.message || '');
    if (!message.trim()) throw Error('请用 --message 或 --message-file 写消息');
    if (message.length > 50000) throw Error('消息超过 5 万字');
    const fromFront = isFront(sid);
    const mode = sendMode(args);
    const target = resolveTarget(args.to);
    if (!target.front && target.id === sid) throw Error('不能给自己发消息');
    if (target.front && fromFront) throw Error('不能给自己发消息');
    if (!target.front) {
      if (INTERNAL_PURPOSE.test(String(target.purpose || ''))) throw Error('这是 Hub 内部会话，不接受 hub 消息');
      if (!require('../ai-kinds').ALL_AI_KINDS.includes(String(target.kind || '').replace(/-resume$/, ''))) throw Error('目标不是 AI 会话（终端等不收消息）');
    }
    const receivedChars = message.length;
    const hint = colonCut(message) ? COLON_HINT : '';
    const withHint = note => [note, hint].filter(Boolean).join('；') || undefined;
    const opKey = String((typeof args.operationKey === 'string' ? args.operationKey.trim() : args.operationKey) || crypto.randomUUID());
    const s = load();
    // W11a：消息编号 = hash(发件人 + --key + 收件人)。群发共用一个 --key 时各收件人互不撞号；同一收件人重试仍回原结果。
    const toKey = target.front ? 'front' : target.id;
    const { id, keyHash } = sendIdFor(sid, opKey, toKey);
    const text = tagMessage(me, message);
    // 同一个 --key 重试或并发：回原结果，不重复发、不重复入箱、不重复转组队。
    // 同队转发还在进行：等同一个结果，先到的失败就一起失败，不误报成功。
    if (routing.has(id)) return { ...(await routing.get(id)), receivedChars, duplicate: true };
    const consumed = s.consumedNotes.find(x => x.id === id);
    if (consumed?.cancelled) return { ok: false, messageId: id, to: consumed.to, toTitle: consumed.toTitle, state: 'cancelled', mode: 'note', receivedChars, duplicate: true, note: CANCELLED_KEY_NOTE };
    if (consumed) return { ok: true, messageId: id, to: consumed.to, toTitle: consumed.toTitle, state: 'noted-consumed', deliveredAt: new Date(consumed.deliveredAt).toISOString(),
      mode: 'note', receivedChars, duplicate: true, note: `这条留言已随对方的唤醒消息附送（${consumed.via}），不再重复入箱` };
    const old = s.outbox.find(x => x.id === id);
    // 同队转发后被对方直接 hub-team cancel 撤了（R1 P2-2）：同步成已撤回，不再报成功。
    if (old?.state === 'routed-team' && old.teamMessageId && teamStateOf(old.teamMessageId)?.state === 'cancelled') { old.state = 'cancelled'; old.cancelledAt ||= now(); save(); }
    if (old) return { ...view(old), receivedChars, ...(['routed-team', 'routing'].includes(old.state) || old.teamMessageId ? { routedVia: 'team' } : {}), duplicate: true,
      ...(old.state === 'cancelled' ? { note: CANCELLED_KEY_NOTE } : {}) };
    const oldNote = s.notes.find(x => x.id === id);
    if (oldNote) return { ok: true, state: 'noted', mode: 'note', messageId: id, to: oldNote.to, toTitle: oldNote.toTitle, receivedChars, duplicate: true, note: NOTED_NOTE };
    if (target.front) {
      const alerts = assistant.care?.alerts;
      if (!alerts?.raiseFront) throw Error('前台消息队列不可用（会话健康模块没启动）');
      alerts.raiseFront({ key: id, text, sessionIds: [sid] });
      const item = { id, keyHash, from: sid, to: 'front', toTitle: '前台', at: now(), state: 'queued-front', deliveredAt: null };
      s.outbox.push(item); trim(); save();
      return { ...view(item), receivedChars, note: withHint('已进前台消息队列，前台空闲时送达（不打断用户）') };
    }
    const toTitle = oneLine(target.title || target.name, 40);
    // ① 同队：转走 hub-team（成员间 allow 授权、抄送负责人、默认不叫醒负责人攒批、长文落盘都由它负责；报错原样透传）。
    const route = sameTeamRoute(sid, target);
    if (route) {
      // hub-team send 不收去重键：靠同步占位 + 同键共享同一个转发承诺 + 成功后立即落盘，保证同键只转一次。
      const item = { id, keyHash, from: sid, to: target.id, toTitle, at: now(), state: 'routing', deliveredAt: null, teamTo: route.to };
      s.outbox.push(item); // 同步占位，挡住同键并发
      const job = (async () => {
        let r;
        try { r = await team.invoke(sid, 'send', { to: route.to, message, ...(mode ? { wake: mode === 'wake' } : {}), dedupeKey: id }); }
        catch (error) { const o = load().outbox, i = o.indexOf(item); if (i >= 0) o.splice(i, 1); throw error; }
        Object.assign(item, { state: 'routed-team', teamMessageId: r?.messageId || null });
        bump('sameTeamRouted');
        // 发给负责人且不叫醒时只是留言：负责人等我回复的 watch 留着，等我真正的回复。
        if (route.to !== 'lead' || mode === 'wake') dedupeWatch(sid, target.id);
        // 先上膛再认回复（W10a 修 1.3）：记下组队消息编号，它真正送达之前对方的回合结束都不算这条的回复。
        if (args.watch) addWatch(sid, target.id, { waitTeamMessageId: r?.messageId || null });
        trim(); save(); if (args.watch) arm();
        return { ...view(item), routedVia: 'team', teamTo: route.to, teamMessageId: r?.messageId || null, teamStatus: r?.status || null, receivedChars,
          note: withHint(`你们同在一个团队，已自动转走组队通道（等同 hub-team send --to ${route.to}）${r?.note ? '：' + r.note : ''}`) };
      })();
      routing.set(id, job);
      try { return await job; } finally { routing.delete(id); }
    }
    // ② 外队的在队组员：拦下，不入队、不叫醒，指给它的现任负责人。
    const foreignLead = fromFront ? null : foreignMemberLead(target);
    if (foreignLead) {
      bump('foreignBlocked'); save();
      throw foreignError(`目标「${toTitle}」是外队成员`, leadCard(foreignLead));
    }
    // ③ 跨队发给普通会话或别队负责人：必须说清是留言还是叫醒（前台不写按叫醒）。
    const how = mode || (fromFront ? 'wake' : null);
    if (!how) throw Error(MODE_REQUIRED);
    if (how === 'note') {
      trimNotes();
      const mine = notesFor(target.id);
      if (mine.length >= NOTES_PER_TARGET) throw Error(`「${toTitle}」待附留言已有 ${mine.length} 条（上限 ${NOTES_PER_TARGET}），请合并后再留，或确需对方处理时改用 --wake`);
      if (mine.reduce((n, x) => n + noteChars(x), 0) + message.length > NOTE_CHARS_PER_TARGET) throw Error(`「${toTitle}」待附留言合计将超过 ${NOTE_CHARS_PER_TARGET} 字；长内容写成文件、留言里只给路径，或改用 --wake`);
      // W8：原文先落盘，成功后才入箱（写盘失败直接报错，不留半截记录）；state.json 只存单行摘要与路径。
      let rawPath;
      try { rawPath = writeNoteRaw(id, message); }
      catch (error) { throw Error(`留言原文落盘失败，未入箱：${error.message}`); }
      const item = { id, keyHash, from: sid, fromTitle: oneLine(me.title || me.name, 40), to: target.id, toTitle, at: now(), summary: oneLine(message, 60), rawPath, rawChars: message.length };
      s.notes.push(item); trimNotes();
      bump('noteQueued');
      save();
      const noteHint = quietRecipientHint(target);
      return { ok: true, state: 'noted', mode: 'note', messageId: id, to: target.id, toTitle, receivedChars,
        expiresAt: new Date(item.at + QUEUE_TTL_MS).toISOString(), note: withHint(NOTED_NOTE), ...(noteHint ? { noteHint } : {}) };
    }
    // ④ 跨项目直醒软闸门（W8）：双方项目根明确不同、又无谱系时必须写 --reason，收件方首行标明跨项目与原因。
    const cross = fromFront ? null : crossProjectOf(sid, me, target);
    let reason = null;
    if (cross) {
      // 先清控制字符（C0/C1、零宽与双向控制符）、折叠空白再计字数（返工 P2-1 / R2 P2）：防止一串空格凑够字数，也防转义符、响铃符、方向覆盖符进收件方首行。
      reason = String(args.reason || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\u061c\u2060]/g, ' ').replace(/\s+/g, ' ').trim();
      if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
        const error = Error(`目标「${toTitle}」属于不同项目（你在 ${cross.fromProject}，对方在 ${cross.toProject}）。如只是知会背景请改用 --note（0 叫醒、仅附单行摘要）；确需立刻叫醒请加 --reason "简明说明关联原因（${REASON_MIN}–${REASON_MAX} 字）" 重试` +
          (reason ? `（当前 --reason 共 ${reason.length} 字）` : ''));
        error.code = 'cross-project-reason-required'; error.fromProject = cross.fromProject; error.toProject = cross.toProject;
        throw error;
      }
    }
    const wakeText = cross ? tagMessage(me, message, { project: cross.fromProject, reason }) : text;
    // 前台账本单条上限 5 万字：加上发送方标记后超了，当场说清，不让它排队后才失败。
    if (wakeText.length > 50000) throw Error(`消息加上发送方标记共 ${wakeText.length} 字，超过单条 50000 字上限；请精简，或把长内容写成文件、消息里只给路径`);
    // body 是原文：排队期间双方变成同队时改走 hub-team，用原文转（不带跨会话标记）。
    const item = { id, keyHash, from: sid, to: target.id, toTitle, text: wakeText, body: message, at: now(), state: 'queued', watch: !!args.watch, mode: 'wake',
      ...(cross ? { crossProject: true, reason } : {}) };
    s.outbox.push(item);
    if (cross) bump('crossProjectWake');
    save();
    if (args.watch) addWatch(sid, target.id, { waitMessageId: item.id });
    item.quotaInline = true; // 发送当场就额度暂挂的：说明直接写进回执，不再另留言
    try { await deliver(item); } finally { delete item.quotaInline; }
    trim(); save(); arm();
    if (item.state !== 'queued') { const v = view(item); return { ...v, mode: 'wake', receivedChars, note: withHint(v.note || '') }; }
    if (item.quotaHold) {
      const d = new Date(item.quotaHold.resetsAt), p2 = v => String(v).padStart(2, '0');
      return { ...view(item), mode: 'wake', receivedChars, targetQuotaHold: true, resetsAt: d.toISOString(),
        note: withHint(`对方账号额度已用尽，约 ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} 重置；消息已排队，到点或对方换号后自动送达，不用重发；不想等了可用 hub session cancel --id ${item.id} 撤回`) };
    }
    // 排队回执透出（W10a）：对方此刻在干什么、前面还排着几条、何时过期；卡在等审批时说人话，并给撤回命令。
    const act = targetActivityInfo(item.to);
    const aheadOfYou = load().outbox.filter(o => o.state === 'queued' && o.to === item.to && o.id !== item.id && o.at <= item.at).length;
    const busyNote = act.waiting
      ? `对方正卡在等你确认/审批（${act.waitingText || act.text}），不会自己空闲；请提醒用户或负责人处理，或用 hub session cancel --id ${item.id} 撤回`
      : '目标正忙，已排队；它空闲后自动送达，不打断它' + (args.watch ? '；它回复后摘要会送回你' : '') + `；不想等了可用 hub session cancel --id ${item.id} 撤回`;
    return { ...view(item), mode: 'wake', receivedChars, targetActivity: act.text || '正在处理当前回合', targetWaiting: act.waiting, aheadOfYou,
      expiresAt: new Date(item.at + QUEUE_TTL_MS).toISOString(), note: withHint(busyNote) };
  }
  // 目标此刻在干什么（W10a）：优先结构化明细（main.js 注入 describeActivityDetail），兼容只注入旧 describeActivity 文本的调用方。
  // 终端会话没有结构化文本：按最近一次终端输出补一句「终端运行中（最近 N 分钟无输出）」。
  function targetActivityInfo(id) {
    let d = null;
    try {
      if (typeof describeActivityDetail === 'function') d = describeActivityDetail(id) || null;
      else if (typeof describeActivity === 'function') { const text = String(describeActivity(id) || ''); d = { text, waiting: text.startsWith('等你确认'), structured: !!text }; }
    } catch (error) { logger.warn?.('[hub-cli] 读目标活动', error.message); }
    let text = String(d?.text || '');
    const waiting = !!d?.waiting, last = Number(d?.lastOutputAt) || 0;
    if (!text && !d?.structured && last > 0) { const quiet = now() - last; text = quiet >= 60000 ? `终端运行中（最近 ${Math.floor(quiet / 60000)} 分钟无输出）` : '终端运行中'; }
    return { text, waiting, waitingText: String(d?.waitingText || (waiting ? text.replace(/^等你确认[:：]?/, '') : '')) };
  }
  function view(item) {
    return { ok: !['failed', 'expired', 'cancelled'].includes(item.state), messageId: item.id, to: item.to, toTitle: item.toTitle, state: item.state,
      ...(item.deliveredAt ? { deliveredAt: new Date(item.deliveredAt).toISOString() } : {}), ...(item.error ? { error: item.error } : {}),
      ...(item.notesAttached ? { notesAttached: item.notesAttached } : {}), ...(item.noticesAttached ? { noticesAttached: item.noticesAttached } : {}),
      ...(item.noticeTopic ? { notice: `${item.noticeTopic}#${item.noticeRev}` } : {}),
      ...(item.foldedInto ? { foldedInto: item.foldedInto } : {}), ...(item.foldedCount ? { foldedCount: item.foldedCount } : {}),
      ...(item.deliveredVia ? { deliveredVia: item.deliveredVia } : {}),
      ...(item.state === 'unknown' && item.verify ? { verifying: true, verifyUntil: new Date(item.verify.until).toISOString(),
        note: (item.verify.outbox ? '已进对方待发箱（对方通道断线时暂存，交回后补发），尚未确认送达：' : '送达结果暂未确认：') +
          `${Math.round((item.verify.until - now()) / 60000)} 分钟内对方开工、结束回合、回你消息或迟到回显即判送达；仍无证据才通知你核对，别急着重发` } : {}) };
  }
  const targetBusy = e => e?.code === 'target-busy' || /(正在|仍在)运行或等待输入/.test(String(e?.message || e || ''));
  function giveUp(item, state, error) { item.state = state; item.error = error; delete item.inFlightId; releaseAttached(item); unfold(item); notifyFailure(item); }
  // 排队期间双方成了同队：改走 hub-team（allow 授权、抄送负责人照旧；被拒就判未送出并把原因告诉发件方）。
  async function routeQueuedToTeam(item, route) {
    sending.add(item.id);
    try {
      const r = await team.invoke(item.from, 'send', { to: route.to, message: item.body ?? item.text, wake: true, dedupeKey: item.id });
      Object.assign(item, { state: 'routed-team', teamTo: route.to, teamMessageId: r?.messageId || null, deliveredAt: null });
      delete item.text; delete item.body; releaseAttached(item);
      bump('sameTeamRouted');
      dedupeWatch(item.from, item.to);
    } catch (error) { giveUp(item, 'failed', `排队期间你们成了同队，改走组队通道时被拒：${error.message}`); }
    finally { sending.delete(item.id); }
  }
  // inFlightId：真正调用 execute 前记下本次请求编号并落盘，说明「这个编号可能已经落账」。
  // 入口见到它（多半是 Hub 重启，上次没结算完），先拿它去账本对账：即使已过 24 小时、名册已变，也不先判过期或改判。
  // 明确没发出（notSent、落账前被拒的忙）立即清掉它；下一次按正常顺序查过期、目标、最新名册，再写新编号发。
  // 外部投递（W9）的叫醒结算：状态或投递目标变了就同步更新回执（首次投递当场结算时回执还没写，由投递口写最终结果）。
  // 每次投递尝试结束（送达、退回排队、失败）都结算在途期间暂存的完成事件（R1 P1-2）。
  async function deliver(item) {
    try {
      if (!item.external) return await deliverCore(item);
      const before = `${item.state}|${item.to}`;
      try { await deliverCore(item); }
      finally { if (`${item.state}|${item.to}` !== before) settleExternal(item); }
    } finally { if (load().watches.some(w => w.pendingEvent && w.target === item.to)) settlePendingEvents(item.to); }
  }
  async function deliverCore(item) {
    if (item.state !== 'queued' || sending.has(item.id)) return;
    // 在途编号已落盘、账本里却没有这条：上次停在「记编号」和「落账」之间，根本没发出。清掉它，照常查过期、目标与最新名册。
    if (item.inFlightId && typeof assistant.store?.has === 'function' && !assistant.store.has(item.inFlightId)) { delete item.inFlightId; save(); }
    const settling = typeof item.inFlightId === 'string';
    let recompose = false;
    if (!settling) {
      // 额度暂挂过的消息从重置时刻起再算 24 小时（周限额可能要等好几天，不能挂着挂着就过期丢了）。
      if (now() - Math.max(item.at, Number(item.quotaHeldUntil) || 0) > QUEUE_TTL_MS) return giveUp(item, 'expired', '目标 24 小时内一直忙，消息未送出');
      // 公告文件暂时读不了（被占用）：公告通知和冻结了公告的唤醒本拍先不发也不作废，留在队里等下一拍重判。
      if ((item.noticeTopic || item.attachedNotices?.length || item.attachedNotePubs?.length) && !notices.isReadable()) return;
      // 公告通知排队期间公告已过期、清除或出了新版本：作废不送，也不发失败通知（新版本另有通知）。
      if (item.noticeTopic && !notices.isLive(item.noticeTopic, item.noticePub)) { voidNoticeItem(item); return; }
      // 排队期间负责人不再是活跃负责人（团队成员全离队、会话关闭或休眠、已不是负责人）：不直投、不为公告把它叫醒恢复。
      if (item.noticeTopic) { const why = leadSkipReason(item.to, item.from); if (why) { voidNoticeItem(item, `目标${why}，公告通知不再投递`); return; } }
      // 排队期间目标换到公告范围外的目录（W8 返工 P1-2）：按此刻的 cwd 复核，范围外作废不投、不记已阅。
      // 排队期间目标换到公告范围外的目录（W8 返工 P1-2 / R2 P1-2）：按此刻的 cwd 复核，范围外本拍暂缓（不投、不记已阅）；
      // 移回范围内且公告仍有效时照常投递；公告过期、清除、换版或负责人离队由上面两条作废。
      if (item.noticeTopic) { const live = notices.current(item.noticeTopic); if (live && !noticeFits(live, item.to)) return; }
      // 外部叫醒（W9）排队期间目标关闭：绝不 execute 复活；按 fallbackToLead 转交存活负责人（只转一次），否则判 target_closed。
      // 请求自带的 expiresAt 同样约束排队（返工 P1-5）：过了就不再叫醒目标，回执改为 expired。
      if (item.external && Number.isFinite(item.externalExpiresAt) && now() > item.externalExpiresAt) return giveUp(item, 'expired', '外部通知排队期间已过 expiresAt，未投递');
      // defer：负责人一侧叫醒限频未开窗（返工 P1-4），本拍留在队里，下一拍再改投。
      if (item.external && !assistant.deps.getSession(item.to)) { const how = externalForward(item); if (how !== 'forwarded') return; return deliverCore(item); }
      if (!meta(item.to)) return giveUp(item, 'failed', '目标会话已不存在');
      // 排队期间（含 notSent 待重试期间）名册可能变了：成了外队在队成员就拦下，双方成了同队就改走 hub-team（不绕过成员间 allow）。
      // 公告通知只给负责人、始终留在本队列直投（审查 P1-②）：不转走 hub-team（那边入队后无法作废），新版本或清除时随时可撤。
      // 外部常驻程序不属于任何团队：豁免同队转发与越级拦截（总台要能直接通知提交作业的活跃组员）。
      if (!isFront(item.from) && !item.noticeTopic && !item.external) {
        const route = sameTeamRoute(item.from, { id: item.to });
        if (route) return routeQueuedToTeam(item, route);
        const lead = foreignMemberLead({ id: item.to });
        if (lead) { bump('foreignBlocked'); return giveUp(item, 'failed', foreignError('排队期间目标已成为外队成员', leadCard(lead)).message); }
      }
      if (busy({ id: item.to })) return;
      // 额度暂挂（A4）：对方额度已用尽且知道几点重置，留在队里不提交（提交了也只会撞墙）；到点或换号后下一拍照常送。
      // 只在确定没发出过时判（对账中的照旧按原编号核对，不重投）。
      // 外部常驻程序（总台）的投递不暂挂（R1 P2-7）：它带自己的 expiresAt，暂挂可能等到过期、一次没提交就结案；
      // 按原路径提交，撞墙的失败由总台已有的「失败转交负责人」兜底，比静默过期好。
      const quota = item.external ? null : quotaOf(item.to);
      if (quota) return holdForQuota(item, quota);
      if (item.quotaHold) { delete item.quotaHold; save(); }
      // 已冻结的正文里带着的公告摘要或公告留言（审查 P1-①）：只要有一条已被覆盖、清除、过期，或收件方已看过，就解冻按最新状态重拼。
      // 只在确定没发出过时做（非对账）；对账中的照原正文核对账本，不改正文。
      // 不在这里提前解冻落盘（R2 P1-1）：记下要重拼，进 try 后保留原冻结编号的 TTL 豁免再重拼。
      recompose = typeof item.finalText === 'string' && !frozenStillValid(item);
      // 同一收件人合并（W11a）：最早那条为主消息。还有更早的可合并叫醒排着时改投那条，由它把本条一起带上。
      if (!item.noticeTopic && !item.external) {
        const earlier = load().outbox.filter(o => !o.system && o.at < item.at && foldable(o, item)).sort((a, b) => a.at - b.at)[0];
        if (earlier) return deliverCore(earlier);
      }
    }
    sending.add(item.id);
    try {
      // 同一收件人合并（W11a）：先选出此刻可并入的排队项，把它们原冻结的留言退回收件箱（返工 R1 P2-6），再给主消息冻结附件，
      // 退回的留言随这一次一起附送。对账中的沿用上次冻结的正文与合并（账本按原编号、原正文核对）。
      let candidates = [];
      if (!settling) { unfold(item); if (!item.noticeTopic && !item.external) candidates = foldCandidates(item); }
      const released = new Set();
      for (const o of candidates) { for (const id of o.attachedNoteIds || []) released.add(id); releaseWithGrace(o); }
      // 首次真正投递前冻结：选中的留言编号与拼好的正文一起落盘；重启、重试都原样复用，不再拼进新到的留言（账本按同一请求编号对账）。
      const refresh = recompose || released.size > 0;
      if (typeof item.finalText !== 'string' || refresh) {
        const keepNoteIds = refresh ? new Set([...(item.attachedNoteIds || []), ...released]) : null;
        if (refresh) releaseAttached(item);
        const { picked, attached, tail } = composeAttachments(item, keepNoteIds, item.text.length + foldEstimate(candidates));
        item.attachedNoteIds = picked.map(x => x.id);
        if (attached.length) item.attachedNotices = attached.map(n => ({ topic: n.topic, rev: n.rev, pub: n.pubId }));
        // 带上的公告留言也记下凭证：即便留言本身之后被清掉，发前复核仍能发现它已失效（审查 m16 P1-①）。
        const notePubs = picked.filter(x => x.noticeTopic).map(x => ({ topic: x.noticeTopic, pub: x.noticePub }));
        if (notePubs.length) item.attachedNotePubs = notePubs;
        item.finalText = item.text + tail;
        item.frozenVer = FROZEN_VER;
        // 原冻结的超龄留言这次被预算挤出（如新到的大紧急公告占满）：给一次宽限，留待下次唤醒附送，不被立刻当过期清掉（R3 P1-2）。
        if (keepNoteIds?.size) { const got = new Set(item.attachedNoteIds), t = now();
          for (const n of load().notes) if (keepNoteIds.has(n.id) && !got.has(n.id) && !n.noticeTopic && !n.keepUntil && t - n.at >= QUEUE_TTL_MS) n.keepUntil = t + QUEUE_TTL_MS; }
      }
      if (candidates.length) foldInto(item, candidates);
      // 确定没写进对方输入框（notSent）后换一个请求编号重发同一正文，否则账本会把重试当重复。
      const requestId = settling ? item.inFlightId : item.attempt ? `${item.id}~${item.attempt}` : item.id;
      // 真正交给对方前：记下开始发送的时刻，并把关注这条消息的基线游标刷新到此刻（R1 P1-1）。对账中的不动（上次已记）。
      // 被并入的各条同样记下开始发送时刻、刷新各自关注的基线，--watch 不把它们排队期间对方的旧回复当回复。
      if (!settling) {
        item.sendStartedAt = now(); snapshotWatchBaseline(item.to, item.id, item.sendStartedAt);
        for (const o of foldedOf(item)) { o.sendStartedAt = item.sendStartedAt; snapshotWatchBaseline(o.to, o.id, o.sendStartedAt); }
      }
      item.inFlightId = requestId;
      // 投递前落盘失败（R2 P1-3，如 state.json 被短暂占用）：execute 还没调用，确定没发出；撤掉本次新写的在途编号，留在队里下一拍重试，不判失败。
      // 对账中（settling）的在途编号是上次留下、可能已落账的，绝不删（R3 P1-1），下一拍仍按原编号、原正文对账。
      try { save(); } catch (error) { if (!settling) { delete item.inFlightId; unfold(item); } logger.warn?.('[hub-cli] 投递前落盘失败，保留排队重试', error.message); return; }
      const sendText = typeof item.foldedText === 'string' ? item.foldedText : item.finalText;
      const r = await assistant.execute({ type: 'send', requestId, targetSessionId: item.to, text: sendText }, { issuerSessionId: item.from, plainTask: true, frontOwned: false });
      // 账本重复时（重启后对账）结果在 r.result 里：原请求编号明确记为没发出的，同样按没发处理。
      const notSent = !r?.ok && [r?.notSent, r?.receipt?.notSent, r?.result?.notSent, r?.result?.receipt?.notSent].includes(true);
      delete item.inFlightId;
      if (notSent) {
        // 确定没发：留在队里、留言不动、不记结果不明；换编号的次数立即落盘，重启后接着往下换，连续多次才放弃。
        item.attempt = (item.attempt || 0) + 1;
        unfold(item); // 主消息确定没发出：并入的各条回到队列、解除合并
        if (item.attempt > NOT_SENT_RETRIES) giveUp(item, 'failed', r?.error || r?.result?.error || `连续 ${NOT_SENT_RETRIES} 次没能写进对方输入框`);
        save();
        return;
      }
      if (r?.ok || (r?.duplicate && r.state === 'acknowledged')) {
        item.state = 'delivered'; item.deliveredAt = now(); delete item.text; delete item.body;
        consumeAttached(item);
        if (!r.duplicate) bump('wakeSent');
        // 真的叫醒送达了才撤对方等我的关注（排队、失败、--note 都不撤）。
        dedupeWatch(item.from, item.to);
        settleFolded(item);
        return;
      }
      // 已落账但没确认送达（含账本重复）：标「结果不明」并提示核对，不盲目重发；正文已带着冻结的留言落账，按编号清掉。
      if (r?.duplicate || r?.state === 'unknown') {
        item.state = 'unknown';
        if (!r?.duplicate) bump('wakeSent');
        // 外部投递的回执由投递口写，不走核实（结果不明当场结算）。
        if (item.external) { item.error = r?.error || '送达未确认'; consumeAttached(item); bump('unknownDelivery'); settleFolded(item); return; }
        // 其余先核实（W11a ④）：期间不通知、不计 unknownDelivery、--watch 关注与冻结的留言都留着，确认后才结算，期满仍无证据才通知。
        // 已进对方待发箱（结构化断线暂存，W11a A）：首发回执与重启对账的账本结果同一个判法，窗口放长；不当成已送达（返工 R1 P1-4）。
        const outbox = queuedAtTargetOf(r);
        item.error = outbox ? '已进对方待发箱，等对方通道交回后补发；尚未确认送达' : r?.error || '送达未确认，请用 hub session read 核对对方是否收到';
        item.verify = { since: Number(item.sendStartedAt) || now(), until: now() + (outbox ? outboxVerifyMs : unknownVerifyMs), requestId, ...(outbox ? { outbox: true } : {}) };
        settleFolded(item);
        return;
      }
      giveUp(item, 'failed', r?.error || null);
    } catch (error) {
      // 忙（含休眠目标恢复后仍忙，审查 P2-3）：execute 在落账前就拒绝，确定没发，留在队里等空闲再送（冻结的正文留着复用）。
      delete item.inFlightId;
      if (targetBusy(error)) { unfold(item); save(); }
      else giveUp(item, 'failed', error.message);
    } finally { sending.delete(item.id); }
  }
  // ---- 同一收件人的排队消息合并（W11a） ----
  // 收件人从忙变空闲、要送某条排队叫醒时，把同一收件人此刻其余可合并的排队项拼进这一条：普通跨会话叫醒（含不同发件人）
  // 和发给它的 Hub 系统通知。不合并：公告通知、外部常驻程序投递、在途对账中（有在途编号）的、正在发送的、已过期或此刻该改走组队/被拦的。
  // 被并入的记 state=folded、foldedInto=主消息编号，与主消息同生同死：主消息送达或结果不明，它们随之结算；确定没发出就回到队列。
  const FOLD_RAW_RE = /^hub-(?:send|note|watch|reply)-[0-9a-f]{24}$/;
  function foldable(o, main) {
    if (o === main || o.state !== 'queued' || o.to !== main.to || o.foldedInto) return false;
    // 已尝试投递过的（在途编号、或自己正当着合并主消息）一律不并（返工 R1 P1-1）：可能已落账，再拼一次会重复送达或留孤儿。
    if (sending.has(o.id) || typeof o.inFlightId === 'string' || o.foldedIds?.length || o.noticeTopic || o.external) return false;
    if (typeof o.text !== 'string' || !o.text || now() - o.at > QUEUE_TTL_MS) return false;
    if (o.system) return true;
    if ((o.attachedNotices?.length || o.attachedNotePubs?.length) && !notices.isReadable()) return false;
    if (!isFront(o.from) && (sameTeamRoute(o.from, { id: o.to }) || foreignMemberLead({ id: o.to }))) return false;
    return true;
  }
  const foldedOf = main => (main.foldedIds?.length ? load().outbox.filter(o => o.foldedInto === main.id && o.state === 'folded' && main.foldedIds.includes(o.id)) : []);
  const clockOf = at => { const d = new Date(at); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const foldSep = at => `\n\n—— 排队期间陆续到达的下一条（${clockOf(at)} 到达）——\n`;
  const foldFooter = n => `\n\n（以上 ${n} 条是排队期间陆续到达的，按先后合并送达。）`;
  // 超出预算的只附一行：保留原发件人标记头（及跨项目标注）+ 单行摘要 + 原文落盘路径（复用留言落盘）。
  function foldBrief(o, raw) {
    const first = String(o.text).split('\n')[0];
    const tag = (/^【[^】\n]{1,160}】/.exec(first) || [''])[0], cross = (/【跨项目唤醒[^】\n]*】/.exec(first) || [''])[0];
    const body = typeof o.body === 'string' ? o.body : String(o.text).slice(tag.length);
    return `${tag}${cross}${oneLine(body, 80)}（超出单条篇幅只附摘要；完整原文 ${o.text.length} 字：${raw}）`;
  }
  // 主消息正文 → 按时间附上的各条 → 主消息原有的留言/公告附送 → 末尾说明。整条不超过 NOTE_BUDGET；摘要都放不下的留在队里等下一次。
  function composeFold(head, tail, others) {
    const parts = [], folded = [];
    let len = head.length + tail.length + foldFooter(others.length + 1).length, brief = false;
    for (const o of others) {
      const sep = foldSep(o.at);
      let piece = sep + o.text;
      if (brief || len + piece.length > NOTE_BUDGET) {
        brief = true;
        let raw = o.foldRawPath;
        if (!raw) { try { raw = writeNoteRaw(o.id, o.text, FOLD_RAW_RE); } catch (error) { logger.warn?.('[hub-cli] 合并超预算原文落盘失败，该条留在队里', error.message); break; } }
        piece = sep + foldBrief(o, raw);
        if (len + piece.length > NOTE_BUDGET) break;
        o.foldRawPath = raw;
      }
      parts.push(piece); folded.push(o); len += piece.length;
    }
    return folded.length ? { folded, text: head + parts.join('') + tail + foldFooter(folded.length + 1) } : null;
  }
  // 解冻被并入项自带的留言：回到收件箱，由主消息或下一次唤醒附送；超龄的给一次 24 小时宽限（同 R3 P1-2），不当场过期。
  function releaseWithGrace(o) {
    const ids = new Set(o.attachedNoteIds || []), t = now();
    if (ids.size) for (const n of load().notes) if (ids.has(n.id) && !n.noticeTopic && !n.keepUntil && t - n.at >= QUEUE_TTL_MS) n.keepUntil = t + QUEUE_TTL_MS;
    releaseAttached(o);
  }
  // onlySystem：系统通知当主消息时只并其他系统通知（普通叫醒同一拍先走，由它们带系统通知）。
  const foldCandidates = (main, { onlySystem = false } = {}) => load().outbox.filter(o => (!onlySystem || o.system) && foldable(o, main)).sort((a, b) => a.at - b.at);
  // 给主消息冻结附件前预估合并后的正文长度（封顶 NOTE_BUDGET），留言/公告按剩余篇幅装。
  const foldEstimate = others => others.length ? Math.min(NOTE_BUDGET, others.reduce((n, o) => n + foldSep(o.at).length + o.text.length, 0) + foldFooter(others.length + 1).length) : 0;
  function foldInto(main, others) {
    if (!others?.length) return;
    const base = typeof main.finalText === 'string' ? main.finalText : main.text;
    const cut = base.startsWith(main.text) ? main.text.length : base.length;
    const f = composeFold(base.slice(0, cut), base.slice(cut), others);
    if (!f) return;
    main.foldedIds = f.folded.map(o => o.id); main.foldedText = f.text;
    for (const o of f.folded) { releaseWithGrace(o); o.state = 'folded'; o.foldedInto = main.id; }
  }
  // 主消息确定没发出（notSent、忙、失败、过期、落盘失败）：并入的各条回到队列、解除合并，下次按当时情况重新合并。
  function unfold(main) {
    const ids = new Set(main.foldedIds || []);
    delete main.foldedIds; delete main.foldedText;
    if (!ids.size) return;
    for (const o of load().outbox) if (ids.has(o.id) && o.state === 'folded' && o.foldedInto === main.id) { o.state = 'queued'; delete o.foldedInto; }
  }
  // 主消息送达或结果不明：并入的各条随之结算（记下并入的主消息编号），照常走防回程双醒；被并入的条数计 queueFolded。
  function settleFolded(main) {
    const list = foldedOf(main);
    delete main.foldedText;
    if (!list.length) { delete main.foldedIds; return; }
    for (const o of list) {
      o.state = main.state;
      if (main.state === 'delivered') o.deliveredAt = main.deliveredAt;
      else o.error = main.error;
      if (main.deliveredVia) o.deliveredVia = main.deliveredVia;
      if (main.state === 'unknown' && main.verify) o.verify = { since: main.verify.since, until: main.verify.until, ...(main.verify.outbox ? { outbox: true } : {}) };
      delete o.text; delete o.body; delete o.finalText;
      if (main.state === 'delivered' && !o.system) dedupeWatch(o.from, o.to);
    }
    main.foldedCount = list.length;
    bump('queueFolded', list.length);
  }
  // 重启或异常后自愈：主消息已结案而并入项还挂着、或主消息已不在合并状态（没有在途编号、也不在发送）的，按主消息结果结算或放回队列。
  function repairFolds() {
    const s = load();
    let changed = false;
    for (const o of s.outbox) {
      if (o.state !== 'folded') continue;
      const main = s.outbox.find(x => x.id === o.foldedInto);
      if (main && (main.state === 'delivered' || main.state === 'unknown')) { o.state = main.state; if (main.deliveredAt) o.deliveredAt = main.deliveredAt; delete o.text; delete o.body; changed = true; continue; }
      const linked = main?.state === 'queued' && (main.foldedIds || []).includes(o.id);
      if (linked && (sending.has(main.id) || typeof main.inFlightId === 'string')) continue;
      if (linked) unfold(main); else { o.state = 'queued'; delete o.foldedInto; }
      changed = true;
    }
    return changed;
  }
  // 系统通知（失败、回复提醒）的投递：送回调用方；调用方忙就等，24 小时后丢弃。同一收件人的其他系统通知一并合成一条（W11a）。
  // 返工 R1 P1-1：与普通叫醒同一套——发送前把在途编号与冻结的合并正文落盘、发送中进 sending（别的主消息不能再并它），
  // 重启后按同一编号与账本状态对账；账本里没有该编号说明根本没发出，解除合并重来；确定没发出（notSent）换编号重试。
  async function deliverSystem(item) {
    if (item.state !== 'queued' || sending.has(item.id)) return false;
    let changed = false;
    if (item.inFlightId && typeof assistant.store?.has === 'function' && !assistant.store.has(item.inFlightId)) { delete item.inFlightId; unfold(item); changed = true; }
    const settling = typeof item.inFlightId === 'string';
    if (!settling) {
      if (now() - item.at > QUEUE_TTL_MS) { item.state = 'expired'; unfold(item); return true; }
      if (isFront(item.to)) { assistant.care?.alerts?.raiseFront?.({ key: item.id, text: item.text }); item.state = 'delivered'; item.deliveredAt = now(); delete item.text; unfold(item); return true; }
      if (!meta(item.to) || busy({ id: item.to })) { if (item.foldedIds) { unfold(item); changed = true; } return changed; }
    }
    sending.add(item.id);
    try {
      if (!settling) { unfold(item); foldInto(item, foldCandidates(item, { onlySystem: true })); }
      const requestId = settling ? item.inFlightId : item.attempt ? `${item.id}~${item.attempt}` : item.id;
      item.inFlightId = requestId;
      try { save(); } catch (error) { if (!settling) { delete item.inFlightId; unfold(item); } logger.warn?.('[hub-cli] 系统通知投递前落盘失败，保留排队重试', error.message); return changed; }
      if (!settling) item.sendStartedAt = now();
      const r = await assistant.execute({ type: 'send', requestId, targetSessionId: item.to, text: item.foldedText ?? item.text }, { plainTask: true, frontOwned: false });
      delete item.inFlightId;
      const notSent = !r?.ok && [r?.notSent, r?.receipt?.notSent, r?.result?.notSent, r?.result?.receipt?.notSent].includes(true);
      if (notSent) {
        item.attempt = (item.attempt || 0) + 1;
        unfold(item);
        if (item.attempt > NOT_SENT_RETRIES) { item.state = 'failed'; item.error = r?.error || r?.result?.error || `连续 ${NOT_SENT_RETRIES} 次没能写进对方输入框`; }
        return true;
      }
      // 已落账：都不再重发。只有确认送达（或账本重复且账本状态为 acknowledged）才算送达（返工 R2-2）；
      // 其余进核实（同普通叫醒，期满系统通知不再另发通知，防循环），并入项随之一起核实，不一起误结案。
      if (r?.ok || (r?.duplicate && r.state === 'acknowledged')) { item.state = 'delivered'; item.deliveredAt = now(); }
      else {
        item.state = 'unknown'; item.error = r?.error || '送达未确认';
        const outbox = queuedAtTargetOf(r);
        item.verify = { since: Number(item.sendStartedAt) || now(), until: now() + (outbox ? outboxVerifyMs : unknownVerifyMs), requestId, ...(outbox ? { outbox: true } : {}) };
      }
      delete item.text;
      settleFolded(item);
      return true;
    } catch (error) {
      delete item.inFlightId;
      unfold(item);
      if (!targetBusy(error)) { item.state = 'failed'; item.error = error.message; }
      return true;
    } finally { sending.delete(item.id); }
  }
  // ---- 「送达未确认」先核实再通知（W11a ④） ----
  // 结果不明的消息带 verify = { since: 开始发送时刻, until: 核实截止, requestId }，落盘，Hub 重启后按落盘时刻续判。
  // 证据（任一即改判送达，记 unknownResolved）：收件人在 since 之后开始或结束了一个回合（回合事件、此刻正在跑、lastCompletedAt、
  // 在途时暂存的完成事件）；收件人在 since 之后给发件人发了消息；助理账本里同一请求编号已被迟到回显改判 acknowledged。
  // 截止仍无证据才计 unknownDelivery 并通知发件方（同一次合并投递按发件人各发一条）。并入项随主消息一起改判或结案。
  const verifyMains = () => load().outbox.filter(o => o.state === 'unknown' && o.verify && !(o.foldedInto && load().outbox.some(m => m.id === o.foldedInto && m.verify)));
  const verifyGroup = main => [main, ...load().outbox.filter(o => o !== main && o.foldedInto === main.id && o.state === 'unknown')];
  function ledgerAcked(requestId) {
    if (!requestId) return false;
    try { return assistant.store?.db?.prepare?.('SELECT state FROM actions WHERE id=?').get(requestId)?.state === 'acknowledged'; } catch { return false; }
  }
  // 「已进对方待发箱」的判法（首发回执与重启对账的账本结果同一个口径）：发送状态为 queued 且没有明确没发出。
  function queuedAtTargetOf(r) {
    if (r?.queuedAtTarget) return true;
    return [r?.receipt, r?.result?.receipt].some(x => x && x.sendStatus === 'queued' && x.notSent !== true);
  }
  // 证据只认（返工 R1 P1-5 / R2-1 / R2-3）：同请求编号账本改判 acknowledged（任何核实都认）；已被 Hub 接受的回信（见 sessionSend）；
  // 普通结果不明另认回合类证据——本轮开工时刻 ≥ 开始发送（拿不到开工时刻就不算，「此刻在忙」本身不作数），
  // 或带有效时间、不早于开始发送的回合完成/出错（lastCompletedAt、在途期间暂存且带真实时间戳的完成事件）。
  // 待发箱（verify.outbox）跳过一切回合类证据：进待发箱时对方往往正挂在终端干自己的活，它的回合与本消息无关。
  // 没注入时用助理服务已接好的 deps.turnStartedAt（main.js 给前台助理接的 sessionManager.getAgentTurnStartedAt，返工 R3-1）。
  function turnStartedAtOf(id) {
    const fn = typeof turnStartedAt === 'function' ? turnStartedAt : assistant.deps?.turnStartedAt;
    try { return typeof fn === 'function' ? Number(fn(id)) || 0 : 0; } catch { return 0; }
  }
  function verifyEvidence(o) {
    const since = Number(o.verify.since) || 0;
    if (ledgerAcked(o.verify.requestId)) return 'ledger';
    if (o.verify.outbox || !since) return null;
    const live = assistant.deps.getSession(o.to);
    if (live) {
      if (turnStartedAtOf(o.to) >= since) return 'turn';
      if (Math.max(Number(live.lastCompletedAt) || 0, Number(meta(o.to)?.lastCompletedAt) || 0) >= since) return 'turn';
    }
    if (load().watches.some(w => w.target === o.to && w.pendingEvent?.stamped && Number(w.pendingEvent.completedAt) >= since)) return 'turn';
    return null;
  }
  function resolveVerified(main, via) {
    const t = now();
    let n = 0;
    for (const o of verifyGroup(main)) {
      const outbox = o.verify?.outbox, since = Number(o.verify?.since) || 0;
      delete o.verify; delete o.error;
      o.state = 'delivered'; o.deliveredAt = t; o.deliveredVia = (outbox ? 'target-outbox+' : 'verified:') + via; delete o.text; delete o.body;
      consumeAttached(o); // 确认送达才结算冻结随它附送的留言与公告
      // 防回程双醒只撤与这条消息对得上的关注（返工 R2-5 / R3-2）：收件人在等发件人回复、所等的消息在这条发出前已交给对方。
      // 收件人之后为追问新登记的、或所等消息还在排队没送出的关注，与被改判的这条无关，绝不撤。
      if (!o.system && !o.external) { dedupeWatch(o.from, o.to, { repliedSince: since }); n++; }
    }
    bump('unknownResolved', n);
    return n;
  }
  function resolveVerifyByTurn(sid, at) {
    let n = 0;
    for (const m of verifyMains()) if (m.to === sid && !m.verify.outbox && at >= (Number(m.verify.since) || 0)) n += resolveVerified(m, 'turn') || 1;
    return n > 0;
  }
  // 收件人 sid 给原发件人 to 发消息：含该发件人消息的合并组整组改判。
  function resolveVerifyByReply(sid, to) {
    let n = 0;
    for (const m of verifyMains()) {
      if (m.to !== sid) continue;
      if (!verifyGroup(m).some(o => o.from === to && !o.system)) continue;
      n += resolveVerified(m, 'reply') || 1;
    }
    return n > 0;
  }
  function checkVerifies() {
    let changed = false;
    for (const m of verifyMains()) {
      const ev = verifyEvidence(m);
      if (ev) { resolveVerified(m, ev); changed = true; continue; }
      if (now() < Number(m.verify.until)) continue;
      const group = verifyGroup(m);
      const outbox = !!m.verify.outbox;
      // 随附留言按发件人分别计（返工 R3-3）：留言冻结在谁的消息上就算谁的（合并时都挂在主消息上），先记下再结清。
      const notesOf = new Map(group.map(o => [o, o.attachedNoteIds?.length || 0]));
      for (const o of group) {
        delete o.verify;
        // 期满：正文连同冻结的留言都已落账（普通结果不明）或已在对方待发箱里（返工 R2-4），留言按已随原消息附送结清，
        // 绝不退回收件箱（否则对方补发后会再收一遍）；通知里写明怎么补救。
        if (outbox) o.error = '已进对方待发箱，但核实期内一直没确认送达（对方会话可能已关闭或交接失败）';
        consumeAttached(o);
      }
      const mine = group.filter(o => !o.system && !o.external);
      bump('unknownDelivery', mine.length);
      const bySender = new Map();
      for (const o of mine) { if (!bySender.has(o.from)) bySender.set(o.from, []); bySender.get(o.from).push(o); }
      for (const list of bySender.values()) notifyFailure(list[0], list.slice(1).map(o => o.id), { outbox, notesWithIt: list.reduce((n, o) => n + notesOf.get(o), 0) });
      changed = true;
    }
    return changed;
  }
  // 系统通知只回给发送方一次；通知本身失败不再通知（防循环）。
  // 「结果不明」与「没送出」分开说（2026-11-30 W1）：前者对方可能已收到，误报成没送出会招来重复派单。
  // ---- 额度暂挂（A4） ----
  function quotaOf(id) {
    if (typeof quotaHoldOf !== 'function' || !id) return null;
    try { const q = quotaHoldOf(id); return q && Number(q.resetsAt) > now() ? { resetsAt: Number(q.resetsAt), source: String(q.source || '') } : null; }
    catch (error) { logger.warn?.('[hub-cli] 读额度证据失败', error.message); return null; }
  }
  // 标记暂挂；发件方按「收件会话 + 重置时刻」只说一次：发送当场就挂上的，说明写在回执里；排队中才挂上的，
  // 给发件方留一条留言（不叫醒，随它下一次被叫醒附上），免得为一条状态说明再叫醒一个会话。
  function holdForQuota(item, quota) {
    const s = load();
    if (item.quotaHold?.resetsAt !== quota.resetsAt) {
      if (!item.quotaHold) bump('quotaHeld');
      item.quotaHold = { resetsAt: quota.resetsAt, source: quota.source, at: now() };
      item.quotaHeldUntil = Math.max(Number(item.quotaHeldUntil) || 0, quota.resetsAt);
      save();
    }
    if (item.system || item.external || item.quotaNotified) return;
    s.quotaNotified ||= {};
    for (const [k, at] of Object.entries(s.quotaNotified)) if (now() - at > 8 * 24 * HOUR) delete s.quotaNotified[k];
    const key = hash(`quota
${item.to}
${quota.resetsAt}
${item.from}`);
    item.quotaNotified = true;
    if (s.quotaNotified[key]) { save(); return; }
    s.quotaNotified[key] = now();
    if (!item.quotaInline && !isFront(item.from)) {
      const d = new Date(quota.resetsAt), p2 = v => String(v).padStart(2, '0');
      const when = `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
      const text = `【Hub 通知】你发给「${item.toTitle}」（${short(item.to)}）的消息（编号 ${item.id}）先排着：对方账号额度已用尽，约 ${when} 重置；到点或对方换号后自动送达，不用重发。`;
      const id = 'hub-send-' + key;
      try {
        const rawPath = writeNoteRaw(id, text);
        if (!s.notes.some(n => n.id === id)) { s.notes.push({ id, from: 'hub', fromTitle: 'Hub', to: item.from, toTitle: titleOf(item.from), at: now(), summary: oneLine(text, 60), rawPath, rawChars: text.length }); trimNotes(); }
      } catch (error) { logger.warn?.('[hub-cli] 额度暂挂说明落盘失败', error.message); }
    }
    save();
  }
  function notifyFailure(item, alsoIds = [], { outbox = false, notesWithIt = 0 } = {}) {
    if (item.system || item.external) return; // 外部发件方 ext:* 不是会话，结果只写回执
    const s = load();
    const also = alsoIds.length ? `（同一次投递还合并了你的另外 ${alsoIds.length} 条：${alsoIds.join('、')}）` : '';
    const text = item.state === 'unknown' && outbox
      ? `【Hub 通知】你发给「${item.toTitle}」（${short(item.to)}）的消息（编号 ${item.id}）当时进了对方的待发箱，但 ${Math.round(outboxVerifyMs / 60000)} 分钟内一直没确认送达${also}，送达结果尚未确认（对方会话可能已关闭或交接失败）。${notesWithIt ? `随它附送的 ${notesWithIt} 条留言也已随原消息在对方待发箱，若对方没收到请重发主消息并重附这些留言。` : ''}请先用 hub session read --id ${short(item.to)} 核对，确认未收到再重发，不要直接重复派单。`
      : item.state === 'unknown'
      ? `【Hub 通知】你发给「${item.toTitle}」（${short(item.to)}）的消息（编号 ${item.id}）送达结果尚未确认（对方可能已经收到）${also}。请先用 hub session read --id ${short(item.to)} 核对，确认未收到再重发，不要直接重复派单。`
      : `【Hub 通知】你发给「${item.toTitle}」（${short(item.to)}）的消息未送出：${item.error || item.state}（编号 ${item.id}）。`;
    s.outbox.push({ id: 'hub-note-' + hash(item.id + ':fail'), from: 'hub', to: item.from, toTitle: '', system: true, at: now(), state: 'queued', text,
      kind: item.state === 'unknown' ? 'unknown' : 'failed', about: item.to });
  }

  // ---- 会话外本机常驻程序投递口（2026-11-30 W9，落盘与校验见 core/hub-cli/external-inbox.js） ----
  const extLib = require('./external-inbox');
  const extId = (sender, reqId) => 'hub-send-' + hash('ext\n' + sender + '\n' + reqId);
  const alive = id => !!id && !!assistant.deps.getSession(id);
  // 合法收件方：非前台、非 Hub 内部会话、AI 会话（查不到记录的不判，由「是否打开」决定）。
  function externalIllegal(id, m) {
    if (isFront(id)) return { code: 'front-target', error: '外部投递口不接受发给前台' };
    if (m && INTERNAL_PURPOSE.test(String(m.purpose || ''))) return { code: 'internal-target', error: '这是 Hub 内部会话，不接受外部投递' };
    if (m && m.kind && !require('../ai-kinds').ALL_AI_KINDS.includes(String(m.kind).replace(/-resume$/, ''))) return { code: 'not-ai-target', error: '目标不是 AI 会话（终端等不收消息）' };
    return null;
  }
  // 已关目标的负责人候选：组队名册（在队优先、离队按最近时间倒序，同前台健康转交口径）→ hub 谱系父会话。
  function leadCandidates(id) {
    let teams = [];
    try { teams = rosters(); } catch {}
    const { leadOfMember } = require('../hub-assistant/health-wiring');
    return [leadOfMember(teams, id), load().lineage[id]?.parent];
  }
  // 只认本 Hub 当前打开且合法的负责人（排队期间改投用）。
  function liveLeadFor(id) {
    for (const c of leadCandidates(id)) {
      if (!c || c === id || !alive(c)) continue;
      const m = meta(c);
      if (!m || externalIllegal(c, m)) continue;
      return c;
    }
    return null;
  }
  const titleOf = id => oneLine(meta(id)?.title || meta(id)?.name, 40);
  // 多开 Hub 归属（W9.1）：同一数据目录下另一个存活 Hub 实例是否正打开着这个会话。
  // 只读查 session-open-owners.sqlite（用完即关）；库不存在 → null；暂态读锁 → { busy: true }（绝不当成已关闭）；
  // 前缀命中多条 → { ambiguous: true }；本进程或已死进程的记录不算。可经 externalInbox.otherHubOwner 注入（单测）。
  const extOpts = externalOpts || {};
  const selfPid = Number.isInteger(extOpts.selfPid) ? extOpts.selfPid : process.pid;
  const pidAlive = typeof extOpts.isPidAlive === 'function' ? extOpts.isPidAlive : pid => require('../session-open-ownership').alive(pid);
  const OWNER_PREFIX_RE = /^[a-zA-Z0-9_-]{6,120}$/;
  function defaultOtherHubOwner(idOrPrefix) {
    const key = String(idOrPrefix || '').trim();
    if (!key) return null;
    const dbFile = path.join(dataDir, 'session-open-owners.sqlite');
    if (!fs.existsSync(dbFile)) return null;
    const live = row => !!row && Number(row.pid) !== selfPid && pidAlive(Number(row.pid));
    const pick = row => ({ pid: Number(row.pid), version: row.version || null, session: row.session });
    let db = null;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(dbFile, { readOnly: true });
      const exact = db.prepare('SELECT session, pid, version FROM open_owners WHERE key = ?').get('hub:' + key);
      if (exact) return live(exact) ? pick(exact) : null;
      if (!OWNER_PREFIX_RE.test(key)) return null;
      // LIKE 里 _ 是通配符、且对 ASCII 不分大小写：转义后再按原样 startsWith 复核。
      const pattern = 'hub:' + key.replace(/[!%_]/g, c => '!' + c) + '%';
      const rows = db.prepare("SELECT key, session, pid, version FROM open_owners WHERE key LIKE ? ESCAPE '!'").all(pattern)
        .filter(r => String(r.key).startsWith('hub:' + key) && live(r));
      if (rows.length > 1) return { ambiguous: true, count: rows.length };
      return rows.length ? pick(rows[0]) : null;
    } catch (error) {
      const code = Number(error?.errcode) & 255;
      // 读锁（BUSY/LOCKED）与库文件存在时的暂态打不开（CANTOPEN，Windows 句柄或 WAL 冲突）都按暂缓处理，绝不当成已关闭（返工 P1-4）。
      if (code === 5 || code === 6 || code === 14 || /database is locked|SQLITE_BUSY|SQLITE_CANTOPEN|unable to open/i.test(String(error?.message))) return { busy: true };
      if (/no such table/i.test(String(error?.message))) return null;
      logger.warn?.('[hub-cli] 外部投递口读多开归属失败，按未被其他 Hub 打开处理', error?.message);
      return null;
    } finally { try { db?.close(); } catch {} }
  }
  const otherHubOwner = typeof extOpts.otherHubOwner === 'function' ? extOpts.otherHubOwner : defaultOtherHubOwner;
  // 目标只认完整编号或唯一 ≥6 位前缀；只有当前打开的才算存活，已关的绝不复活。
  // W9.1 顺序：本 Hub 打开 → 另一个存活 Hub 打开（礼让，绝不报已关、绝不误转负责人）→ 启动恢复宽限 → fallbackToLead → target_closed。
  function resolveExternal(rawTo, fallbackToLead, { withinStartupGrace = false } = {}) {
    const key = String(rawTo || '').trim();
    const invalid = (code, error) => ({ status: 'invalid', code, error });
    if (!key) return invalid('invalid-target', 'to 必填');
    if (FRONT_ALIASES.has(key.toLowerCase()) || assistant.assistantIds().some(a => a === key || (key.length >= 6 && String(a).startsWith(key)))) return invalid('front-target', '外部投递口不接受发给前台');
    const all = assistant.sessions();
    let hit = all.find(s => s.id === key) || null;
    if (!hit && key.length >= 6) {
      const byPrefix = all.filter(s => String(s.id).startsWith(key));
      if (byPrefix.length > 1) return invalid('ambiguous-target', `前缀「${key}」命中 ${byPrefix.length} 个会话，请写完整编号`);
      hit = byPrefix[0] || null;
    }
    const id = hit?.id || (meta(key) ? key : null);
    const m = id ? (meta(id) || hit) : null;
    if (id) { const bad = externalIllegal(id, m); if (bad) return { status: 'invalid', ...bad }; }
    if (alive(id)) return { ok: true, deliveredTo: id, toTitle: titleOf(id) };
    const target = id || key;
    let other = otherHubOwner(target);
    // 按前缀命中的是本地一条已关旧会话时，前缀可能另指另一个 Hub 刚新建打开的会话：拿原始前缀再查一次（返工 P1-3）。
    if (!other && hit && hit.id !== key) other = otherHubOwner(key);
    if (other?.busy) return { status: 'defer', reason: 'ownership-busy' };
    if (other?.ambiguous) return invalid('ambiguous-target', `前缀「${key}」在另一个 AI Hub 实例里命中多个打开的会话，请写完整编号`);
    if (other?.pid) return { status: 'defer-other-hub', ownerPid: other.pid, ownerVersion: other.version || null, targetId: other.session || id || key };
    // 启动恢复宽限：有持久元数据（不是凭空的假编号）的目标可能正在自动恢复，先不下「已关闭」结论。
    if (withinStartupGrace && meta(target)) return { status: 'defer-startup', targetId: target };
    const closed = { status: 'target_closed', code: 'target-closed', deliveredTo: null, error: '目标会话已关闭或不存在，未投递（不会复活已关会话）' };
    if (!fallbackToLead) return closed;
    for (const c of leadCandidates(target)) {
      if (!c || c === target || isFront(c)) continue;
      const cm = meta(c);
      if (cm && externalIllegal(c, cm)) continue;
      if (alive(c)) { if (!cm) continue; return { ok: true, deliveredTo: c, toTitle: titleOf(c), fallback: true, originalTo: target }; }
      // 负责人打开在另一个存活 Hub：礼让给那个 Hub 转交。
      const o = otherHubOwner(c);
      if (o?.busy) return { status: 'defer', reason: 'ownership-busy' };
      if (o?.pid) return { status: 'defer-other-hub', ownerPid: o.pid, ownerVersion: o.version || null, targetId: c, fallbackFrom: target };
      if (withinStartupGrace && cm) return { status: 'defer-startup', targetId: c, fallbackFrom: target };
    }
    return { ...closed, fallbackAttempted: true, error: '目标会话已关闭，也找不到仍打开的团队负责人，未投递' };
  }
  // 投递前认回已有结果（投递后、写回执前崩溃）：按确定性的消息编号查 outbox 与收件箱。
  function peekExternal(sender, reqId) {
    const id = extId(sender, reqId), s = load();
    const o = s.outbox.find(x => x.id === id);
    if (o) { if (o.state === 'queued') arm(); return externalReceiptOf(o); } // 认回排队项时确保推进定时器在跑（返工 P1-2）
    const n = s.notes.find(x => x.id === id) || s.consumedNotes.find(x => x.id === id);
    if (n) return { status: 'delivered', mode: 'note', deliveryState: 'noted', messageId: id, rawPath: n.rawPath || path.join(notesDir, id + '.md'), deliveredTo: n.to };
    return null;
  }
  function externalReceiptOf(item) {
    const base = { mode: 'wake', messageId: item.id, deliveredTo: item.to,
      ...(item.externalForwardedFrom ? { fallbackToLead: true, originalTo: item.externalForwardedFrom } : {}) };
    if (item.externalClosed) return { ...base, status: 'target_closed', code: 'target-closed', deliveredTo: null, finalState: 'target_closed', ...(item.externalFallbackToLead ? { fallbackAttempted: true } : {}), finalError: item.error || null };
    if (item.state === 'queued') return { ...base, status: 'queued', deliveryState: 'queued' };
    if (item.state === 'delivered') return { ...base, status: 'delivered', deliveryState: 'delivered', deliveredAt: new Date(item.deliveredAt).toISOString() };
    if (item.state === 'unknown') return { ...base, status: 'delivered', deliveryState: 'unknown', finalError: item.error || null };
    if (item.state === 'expired') return { ...base, status: 'expired', code: 'expired', deliveryState: 'expired', finalState: 'expired', finalError: item.error || null };
    return { ...base, status: 'failed', code: 'delivery-failed', deliveryState: item.state, finalError: item.error || null };
  }
  // 排队期间目标关闭：能转就改投负责人（'forwarded'，调用方接着投）；负责人一侧限频未开窗时 'defer'（留在队里下一拍再试）；
  // 找不到存活负责人或没开 fallbackToLead 时结案为 target_closed（'closed'）。
  function externalForward(item) {
    const lead = item.externalFallbackToLead && !item.externalForwardedFrom ? liveLeadFor(item.to) : null;
    const slot = lead && externalInbox ? externalInbox.reserveForward({ sender: item.externalSender, to: lead, reqId: item.externalReqId }) : { ok: true };
    if (lead && !slot.disabled) {
      if (!slot.ok) { item.externalDeferred = slot.limited || true; return 'defer'; }
      delete item.externalDeferred;
      const from = item.to;
      releaseAttached(item); // 原冻结正文是给原目标拼的，换人后重拼
      Object.assign(item, { to: lead, toTitle: titleOf(lead), externalForwardedFrom: from,
        text: extLib.externalText({ sender: item.externalSender, message: item.externalMessage, detailPath: item.externalDetailPath, forwardedFrom: from }) });
      save();
      return 'forwarded';
    }
    item.externalClosed = true;
    item.state = 'failed'; item.error = item.externalFallbackToLead ? '排队期间目标会话已关闭，也找不到仍打开的团队负责人，未投递' : '排队期间目标会话已关闭，未投递（不会复活已关会话）';
    delete item.text; delete item.inFlightId; releaseAttached(item);
    save();
    return 'closed';
  }
  // 回执写盘失败（返工 P1-3）：打 externalReceiptPending，tick 下一拍重试，不让回执永久停在 queued。
  function settleExternal(item) {
    const r = externalReceiptOf(item);
    if (item.state !== 'queued') { delete item.externalMessage; delete item.externalDetailPath; }
    // 终态未送达（目标关闭、排队过期、投递失败）把回执的 status 一并改掉，发送方一眼看到结果；送达的保留原受理状态 queued。
    const terminal = ['target_closed', 'expired', 'failed'].includes(r.status);
    const patch = { finalState: r.finalState || item.state, deliveredTo: r.deliveredTo,
      ...(r.deliveredAt ? { deliveredAt: r.deliveredAt } : {}), ...(r.finalError ? { finalError: r.finalError } : {}),
      ...(r.fallbackToLead ? { fallbackToLead: true, originalTo: r.originalTo } : {}),
      ...(terminal ? { status: r.status, code: r.code, ...(r.fallbackAttempted ? { fallbackAttempted: true } : {}) } : {}) };
    let res = 'error';
    try { res = externalInbox ? externalInbox.updateReceipt(item.externalReqId, patch) : 'missing'; } catch (error) { logger.warn?.('[hub-cli] 外部投递回执结算', error.message); }
    // 从结算失败时刻起算重试窗口（返工 R2 P1-5）
    if (res === 'error') { item.externalReceiptPending = true; item.externalReceiptPendingAt ||= now(); }
    else { delete item.externalReceiptPending; delete item.externalReceiptPendingAt; }
    return res;
  }
  async function deliverExternal({ reqId, sender, mode, message, detailPath, to: rawTo, fallbackToLead, target, expiresAtMs }) {
    const id = extId(sender, reqId), forwardedFrom = target.fallback ? target.originalTo : null;
    const text = extLib.externalText({ sender, message, detailPath, forwardedFrom });
    const s = load(), to = target.deliveredTo, toTitle = target.toTitle || titleOf(to);
    if (mode === 'note') {
      trimNotes();
      const mine = notesFor(to);
      if (mine.length >= NOTES_PER_TARGET || mine.reduce((n, x) => n + noteChars(x), 0) + text.length > NOTE_CHARS_PER_TARGET)
        return { status: 'rate_limited', code: 'inbox-full', limitScope: 'target-inbox', retryAfterSec: 60, deliveredTo: to, error: `「${toTitle}」待附留言已满（${NOTES_PER_TARGET} 条或 ${NOTE_CHARS_PER_TARGET} 字），稍后重试` };
      const rawPath = writeNoteRaw(id, text); // 写盘失败抛错：请求留在入站目录，下次扫盘重试
      const entry = { id, from: 'ext:' + sender, fromTitle: '外部常驻·' + sender, to, toTitle, at: now(), summary: oneLine(message, 60), rawPath, rawChars: text.length, external: true };
      // 没落盘的留言绝不留在内存（返工 P1-2）：否则下次扫盘会被认回成已送达，重启后丢件。
      try { s.notes.push(entry); trimNotes(); save(); }
      catch (error) { const i = s.notes.indexOf(entry); if (i >= 0) s.notes.splice(i, 1); throw error; }
      bump('externalNoted');
      try { save(); } catch (error) { logger.warn?.('[hub-cli] 外部留言计数落盘失败', error.message); }
      return { status: 'delivered', mode: 'note', deliveryState: 'noted', messageId: id, rawPath, deliveredTo: to };
    }
    const item = { id, from: 'ext:' + sender, to, toTitle, text, at: now(), state: 'queued', watch: false, mode: 'wake',
      external: true, externalSender: sender, externalReqId: reqId, externalFallbackToLead: !!fallbackToLead, externalOriginalTo: rawTo,
      externalMessage: message, externalDetailPath: detailPath || null, ...(Number.isFinite(expiresAtMs) ? { externalExpiresAt: expiresAtMs } : {}),
      ...(forwardedFrom ? { externalForwardedFrom: forwardedFrom } : {}) };
    // 首次落盘失败：撤回内存里的排队项（返工 P1-2），请求留在入站目录下次重试，不被认回成「已排队却无人推进」。
    s.outbox.push(item);
    try { save(); } catch (error) { const i = s.outbox.indexOf(item); if (i >= 0) s.outbox.splice(i, 1); throw error; }
    await deliver(item);
    if (item.state === 'queued') arm(); // 之后落盘出错也已挂上推进定时器
    trim(); save(); arm();
    const r = externalReceiptOf(item);
    if (r.status === 'delivered' || r.status === 'queued') bump('externalWaked');
    save();
    return r;
  }
  const externalInbox = externalOpts === false ? null : extLib.createExternalInbox({ dataDir, getConfig, now, logger,
    resolve: resolveExternal, peek: peekExternal, deliver: deliverExternal, metric: key => { bump(key); try { save(); } catch {} },
    // 多开时由定时任务主导 Hub（timerOwner）处理无主请求的拒绝与归档，其他 Hub 礼让后再兜底（W9.1）；读不了按非主导处理（宁晚勿抢）。
    ownsNonLocal: () => { try { return typeof assistant.ownsTimers === 'function' ? !!assistant.ownsTimers() : true; } catch { return false; } },
    ...externalOpts });

  // ---- 版本化全局公告（2026-11-30 W4，hub notice） ----
  // 已并入另一条正在送出的消息（W11a folded）同样算在途：与主消息同生同死，不能作废、撤回或另行投递。
  const isLiveSend = o => sending.has(o.id) || typeof o.inFlightId === 'string' || o.state === 'folded';
  function voidNoticeItem(item, why = null) {
    item.state = 'superseded'; item.error = why || `公告 ${item.noticeTopic}#${item.noticeRev} 已有新版本、被清除或已过期，旧版作废未送出`;
    delete item.text; delete item.body; releaseAttached(item);
  }
  // 同主题出了新版本或被清除：作废还没送出的旧版通知与旧版公告留言；已冻结带着旧版公告/留言的排队唤醒解冻，投递时按最新版重拼。
  // 正在投递、或在途编号已落盘（可能已落账）的不动：无法确定没发出，宁可多一条也不丢。
  function supersedeTopic(topic) {
    const s = load(), topicNotes = new Set(s.notes.filter(x => x.noticeTopic === topic).map(x => x.id));
    let voided = 0;
    for (const o of s.outbox) {
      if (o.state !== 'queued' || o.system || isLiveSend(o)) continue;
      if (o.noticeTopic === topic) { voidNoticeItem(o); voided++; continue; }
      if ([...(o.attachedNotices || []), ...(o.attachedNotePubs || [])].some(p => p.topic === topic) || (o.attachedNoteIds || []).some(id => topicNotes.has(id))) releaseAttached(o);
    }
    const reserved = reservedNoteIds(), before = s.notes.length;
    s.notes = s.notes.filter(x => x.noticeTopic !== topic || reserved.has(x.id));
    return voided + before - s.notes.length;
  }
  // 按实时团队名册找当前活跃的负责人：只看各团队的负责人，绝不碰任何成员；按会话编号认人，与标题无关（乱码标题照样认得）。
  // 跳过：发布者本人、内部会话、非 AI 会话、已关闭或休眠（不为公告把它叫醒恢复）、团队当前没有在队成员也没有待批计划。
  // notice（W8）：带范围的公告只通知范围覆盖其工作目录的负责人，其余记为跳过（不在公告范围）。
  function activeLeads(sid, notice = null) {
    const leads = [], skipped = [], seen = new Set();
    let teams = [];
    try { teams = team?.listTeams?.() || []; } catch (error) { logger.warn?.('[hub-cli] notice roster', error.message); }
    for (const t of teams) {
      const id = t?.leadSid;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const m = meta(id), title = oneLine(m?.title || m?.name || '', 40) || '未命名负责人';
      const reason = leadSkipReason(id, sid, t) || (notice && !noticeFits(notice, id) ? '不在公告范围' : null);
      (reason ? skipped : leads).push({ id, title, ...(reason ? { reason } : {}) });
    }
    return { leads, skipped };
  }
  function leadSkipReason(id, sid, t = null) {
    try { t ||= team?.teamOfLead?.(id) || null; } catch { t = null; }
    if (!t) return '已不是团队负责人';
    const m = meta(id), kinds = require('../ai-kinds').ALL_AI_KINDS;
    const working = (t.members || []).some(x => x.sid && x.status !== 'dismissed') || (t.plans || []).some(p => ['pending', 'deciding'].includes(p.status));
    return id === sid ? '发布者本人' : !m ? '会话不在' : INTERNAL_PURPOSE.test(String(m.purpose || '')) ? '内部会话'
      : !kinds.includes(String(m.kind || '').replace(/-resume$/, '')) ? '非 AI 会话' : !assistant.deps.getSession(id) ? '已关闭或休眠'
      : !working ? '团队当前没有在队成员' : null;
  }
  async function noticeSet(sid, args) {
    const me = caller(sid);
    const text = String(args.message ?? '');
    const urgent = args.urgent === true, notify = urgent || args.notifyLeads === true;
    const topic = noticeLib.normalizeTopic(args.topic);
    const opKey = 'hub-notice-op-' + hash(sid + '\n' + String(args.operationKey || crypto.randomUUID()));
    // 同一个 --key 重试或重放（审查 P1-③）：按操作回执原样回当初那次的结果，不涨 rev、不重复通知，
    // 绝不因为重放旧的停机令而覆盖别人之后发的恢复令。
    const prior = notices.receipt(opKey);
    if (prior) {
      const live = notices.current(prior.topic);
      const { at, ...rest } = prior;
      return { ok: true, duplicate: true, ...rest, notifiedLeads: prior.notifiedLeads || [], skippedCount: prior.skippedCount || 0,
        ...(live && live.rev !== prior.rev ? { currentRev: live.rev } : {}),
        note: `同一个 --key 的重试：这次操作已发布为 ${prior.topic}#${prior.rev}，未重复发布或通知` + (live ? (live.rev !== prior.rev ? `；该主题现行版本已是 #${live.rev}，以现行版本为准` : '') : '；该主题现已清除或过期') };
    }
    const { notice, replacedRev } = notices.set({ topic, text, urgent, by: sid, byTitle: me.title || me.name, ttlHours: args.ttlHours, opKey, scope: args.scope });
    // 发布者自己看过这一版：别人之后叫醒它时不再把它自己发的公告附回来。
    markSeenSafe(sid, [{ topic, pub: notice.pubId }]);
    bump('noticeSet');
    const superseded = supersedeTopic(topic);
    const notifiedLeads = [];
    let skipped = [];
    if (notify) {
      const roster = activeLeads(sid, notice);
      skipped = roster.skipped;
      const s = load(), body = noticeLib.noticeMessage(notice), fromTitle = oneLine(me.title || me.name, 40);
      const jobs = [];
      for (const lead of roster.leads) {
        const id = 'hub-notice-' + hash(`${topic}@${notice.pubId}\n${lead.id}`);
        if (urgent) {
          const item = { id, from: sid, to: lead.id, toTitle: lead.title, text: tagMessage(me, body), body, at: now(), state: 'queued', watch: false, mode: 'wake', noticeTopic: topic, noticeRev: notice.rev, noticePub: notice.pubId };
          s.outbox.push(item);
          notifiedLeads.push({ id: lead.id, title: lead.title, mode: 'wake', item });
        } else {
          // W8 返工 P2-3：公告留言不再把整条正文存进 state，只存摘要；全文随时 hub notice list --topic 可查。
          s.notes.push({ id, from: sid, fromTitle, to: lead.id, toTitle: lead.title, summary: oneLine(notice.text, 80), rawChars: notice.text.length, at: now(), noticeTopic: topic, noticeRev: notice.rev, noticePub: notice.pubId });
          notifiedLeads.push({ id: lead.id, title: lead.title, mode: 'note', state: 'noted' });
        }
      }
      bump('noticeLeadsNotified', notifiedLeads.length);
      save();
      // 紧急：并行投递（对方忙就排队，空闲后送达，不打断；同 W1 --wake）。
      for (const x of notifiedLeads) if (x.item) jobs.push(deliver(x.item).catch(error => logger.warn?.('[hub-cli] notice deliver', error.message)));
      await Promise.all(jobs);
      for (const x of notifiedLeads) if (x.item) { x.state = x.item.state; delete x.item; }
    }
    trim(); save(); arm();
    notices.saveReceipt(opKey, { notifiedLeads: notifiedLeads.map(({ id, title, mode, state }) => ({ id, title, mode, state })), skippedCount: skipped.length, supersededQueued: superseded });
    const expiresAt = new Date(notice.expiresAt).toISOString();
    const scoped = notice.scope && notice.scope !== 'global';
    return { ok: true, topic, rev: notice.rev, severity: notice.severity, scope: notice.scope || 'global', replacedRev, expiresAt, supersededQueued: superseded,
      notifiedLeads, skippedCount: skipped.length, ...(skipped.length ? { skipped: skipped.slice(0, 20) } : {}),
      note: (replacedRev ? `已覆盖 ${topic}#${replacedRev}（旧版作废${superseded ? `，撤下 ${superseded} 条未送出的旧版通知` : ''}）；` : '') +
        (notify ? `已按实时名册${urgent ? '叫醒' : '留言通知（不单独叫醒）'} ${notifiedLeads.length} 位${scoped ? '范围内的' : ''}活跃负责人，未发给任何成员` : `零唤醒：只更新公告，${scoped ? '范围内的' : '各'}会话下次被跨会话唤醒或 hub notice list 时看到`) +
        (scoped ? `（范围：${notice.scope}）` : '') };
  }
  function noticeList(sid, args = {}) {
    // --scope 写的是同仓 worktree 目录时也认主仓（返工 P2-4）：顺带按它的项目根匹配，能看到范围设在主仓的公告。
    const scoped = args.scope !== undefined && noticeLib.normalizeScope(args.scope) !== 'global';
    const rows = notices.list({ topic: args.topic, ...(args.scope !== undefined ? { scope: args.scope } : {}), ...(scoped ? { scopePaths: [projectRootOf(args.scope)] } : {}) });
    // 调用方亲眼看过：记为已看过这一版，之后不再随唤醒重复附送。
    if (sid && meta(sid)) markSeenSafe(sid, rows.map(n => ({ topic: n.topic, pub: n.pubId })));
    return { total: rows.length,
      notices: rows.map(n => ({ topic: n.topic, rev: n.rev, severity: n.severity, scope: noticeLib.scopeOf(n), text: n.text, by: short(n.by), byTitle: n.byTitle || null,
        at: new Date(n.at).toISOString(), expiresAt: new Date(n.expiresAt).toISOString(), ackedCount: (n.ackedBy || []).length })),
      note: rows.length ? '按更新时间倒序；同主题只保留最新一版，旧版已作废。紧急（urgent）优先执行。' : '当前没有有效的全局公告' };
  }
  function noticeClear(sid, args = {}) {
    caller(sid);
    if (args.all !== true && (args.topic === undefined || args.topic === '' || args.topic === true)) throw Error('请写 --topic <主题> 或 --all');
    const cleared = notices.clear({ topic: args.topic, all: args.all === true });
    let superseded = 0;
    for (const topic of cleared) superseded += supersedeTopic(topic);
    trimNotes(); save();
    return { ok: true, cleared, supersededQueued: superseded,
      note: cleared.length ? `已清除 ${cleared.length} 个主题${superseded ? `，撤下 ${superseded} 条未送出的通知` : ''}` : '没有匹配的有效公告' };
  }

  // ---- 等回复（复用前台关注用的原生最终回复读取器 liveHistory） ----
  // fresh：目标是刚预留、还没开工的新会话，没有历史要跳过，游标从头读。
  // waitMessageId / waitTeamMessageId（W10a「先上膛再认回复」）：本次所等的 hub 消息或同队转发的组队消息编号；
  // 同一对调用方与目标已有关注时改绑到最新这条（只认最新这条送达之后的回复，与原「有排队消息就暂缓」口径一致）。
  function addWatch(callerSid, targetId, { fresh = false, waitMessageId = null, waitTeamMessageId = null } = {}) {
    const s = load(), m = meta(targetId);
    const bind = w => {
      // 改绑到新消息（R2 P1-1）：上一条消息的开始发送时刻、暂存事件作废，按新消息重新起算。
      // 尚未消费的旧指纹留着（R3）：它们对应还没落盘的上一轮回复，下面按此刻重读基线时已落盘的会自动抵消，没落盘的继续挡住迟到的旧记录。
      delete w.waitMessageId; delete w.waitTeamMessageId; delete w.sendStartedAt; delete w.pendingEvent;
      if (waitMessageId) w.waitMessageId = waitMessageId;
      if (waitTeamMessageId) w.waitTeamMessageId = waitTeamMessageId;
    };
    const existing = s.watches.find(w => w.caller === callerSid && w.target === targetId);
    if (existing) {
      if (waitMessageId || waitTeamMessageId) { bind(existing); existing.at = now(); const r = readTarget(existing); if (r) absorb(existing, r); }
      return;
    }
    let cursor = null, seen = [];
    if (!fresh) try { const r = assistant.liveHistory.read(m || { id: targetId }); cursor = r.cursor; seen = (r.records || []).map(x => x.notificationKey || x.id); } catch {}
    const w = { caller: callerSid, target: targetId, title: oneLine(m?.title || m?.name, 40), at: now(), cursor, seen };
    bind(w);
    s.watches.push(w);
  }
  // 关注是否已上膛：'armed' 可认回复；'waiting' 所等消息还在排队、没交出去（对方此刻的回合结束是上一轮的，不算）；
  // 'inflight' 所等消息正在交给对方（发送中、在途编号未结算）：这时到来的回合结束先暂存（pendingEvent），送达结算后再认；
  // 'aborted' 所等消息已撤回、没送出或送达结果不明，可删关注。找不到所等消息（已裁掉）或旧格式关注没绑编号：按已上膛（旧行为）。
  // unknown（直投结果不明）与 unconfirmed（组队结果不明）同口径（R2 P1-2）：之前的回答都不能当成它的回复，删关注、作废暂存事件。
  const DEAD = new Set(['cancelled', 'failed', 'expired', 'superseded', 'unknown', 'unconfirmed']);
  function teamStateOf(teamMessageId) {
    try { return team?.messageState?.(teamMessageId) || null; } catch (error) { logger.warn?.('[hub-cli] 查组队消息状态', error.message); return { state: 'sending' }; }
  }
  function teamArmed(teamMessageId) {
    const st = teamStateOf(teamMessageId);
    if (!st) return 'armed';
    // held：赛马交付还在 Hub 手里没发出；unconfirmed：送达结果不明、组队不会再重发，之前的回答都不能当成它的回复（R1 P1-3）。
    if (st.state === 'queued' || st.state === 'held') return 'waiting';
    if (st.state === 'sending') return 'inflight';
    if (DEAD.has(st.state)) return 'aborted';
    return 'armed';
  }
  function watchArmed(w) {
    if (w.waitMessageId) {
      const o = load().outbox.find(x => x.id === w.waitMessageId);
      if (o) {
        if (o.state === 'routing' || o.state === 'folded' || (o.state === 'queued' && isLiveSend(o))) return 'inflight';
        // 结果不明、还在核实期（W11a C）：既不删关注也不认回复，回合结束先暂存；改判送达后照常认，核实期满仍无证据才删。
        if (o.state === 'unknown' && o.verify) return 'inflight';
        if (o.state === 'queued') return 'waiting';
        if (DEAD.has(o.state)) return 'aborted';
        if (o.state === 'routed-team') return o.teamMessageId ? teamArmed(o.teamMessageId) : 'inflight';
      }
    }
    if (w.waitTeamMessageId) return teamArmed(w.waitTeamMessageId);
    return 'armed';
  }
  // 绑定了所等消息的关注只看那条消息（R1 P2-4：同一对之后又排了别的消息，不把已送达那条的回复压成旧回复）；
  // 旧格式关注没绑编号，才叠加「调用方还有别的发给目标、没送达的消息」（原 pending 口径）：在途的算 inflight，排队的算 waiting。
  function watchPhase(s, w) {
    const armed = watchArmed(w);
    if (armed !== 'armed' || w.waitMessageId || w.waitTeamMessageId) return armed;
    const mine = s.outbox.filter(o => o.to === w.target && o.from === w.caller && (o.state === 'queued' || o.state === 'folded'));
    return mine.some(isLiveSend) ? 'inflight' : mine.length ? 'waiting' : 'armed';
  }
  // 所等消息开始交给对方的时刻：严格早于它的盘上记录、完成事件都是上一轮的（R1 P1-1）。没有记录时为 0（不按时间过滤）。
  function watchCutoff(w) {
    if (w.sendStartedAt) return w.sendStartedAt;
    const o = w.waitMessageId ? load().outbox.find(x => x.id === w.waitMessageId) : null;
    if (o?.sendStartedAt) return o.sendStartedAt;
    const tid = w.waitTeamMessageId || o?.teamMessageId;
    return (tid && Number(teamStateOf(tid)?.sendStartedAt)) || 0;
  }
  const timeOf = v => { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) && n > 0 ? n : null; };
  const replyText = (w, body) => `【Hub 回复提醒】你关注的会话「${w.title}」（${short(w.target)}）回复了：\n${body.slice(0, REPLY_HEAD)}${body.length > REPLY_HEAD ? `\n…（共 ${body.length} 字，全文：hub session read --id ${short(w.target)}）` : ''}`;
  // 未上膛时到来的回合正文（上一轮的回复）记指纹：一条指纹只抵消一条不带时间戳、且还没吸收的盘上旧记录，抵消即删（R1 P1-1：
  // 绝不跨轮永久拉黑同样的正文）；带时间戳的记录按时间判断，不看指纹。
  const staleKey = text => hash(String(text || '').trim());
  const recKey = x => x.notificationKey || x.id;
  // 把盘上记录吸收为「已看过」并推进游标；吸收一条就顺手抵消一枚同正文的旧指纹。
  function absorb(w, r) {
    const seen = new Set(w.seen || []), stale = [...(w.stale || [])];
    for (const x of r.records || []) {
      if (seen.has(recKey(x))) continue;
      seen.add(recKey(x));
      const i = stale.indexOf(staleKey(x.text));
      if (i >= 0) stale.splice(i, 1);
    }
    w.seen = [...seen].slice(-200);
    if (stale.length) w.stale = stale; else delete w.stale;
    if (r.cursor !== undefined) w.cursor = r.cursor;
  }
  function readTarget(w) {
    const m = meta(w.target);
    if (!m || !assistant.liveHistory?.read) return null;
    try { const r = assistant.liveHistory.read(m, { cursor: w.cursor }); return r?.available ? r : null; } catch { return null; }
  }
  // 真正交给对方前（deliverCore 写在途编号之前）刷新基线：盘上已有记录全部吸收，记下开始发送的时刻（R1 P1-1）。
  // 即使上一轮的完成事件丢了、60 秒兜底又还没扫过盘，送达后也不会把上一轮记录当回复。
  function snapshotWatchBaseline(targetId, waitId, at) {
    for (const w of load().watches) {
      if (w.target !== targetId || w.waitMessageId !== waitId) continue;
      const r = readTarget(w);
      if (r) absorb(w, r);
      w.sendStartedAt = at;
      delete w.pendingEvent;
    }
  }
  function pushEventReminder(s, w, text, key) {
    const id = 'hub-watch-' + hash(w.caller + '\n' + w.target + '\n' + key);
    if (!s.outbox.some(o => o.id === id)) s.outbox.push({ id, from: 'hub', to: w.caller, toTitle: '', system: true, at: now(), state: 'queued', text: replyText(w, text), kind: 'reply', about: w.target });
    s.watches.splice(s.watches.indexOf(w), 1);
    bump('watchEventHits');
  }
  // 在途期间暂存的完成事件（R1 P1-2）：所等消息送达后直接用它的正文送回（Antigravity 等读不了原生记录的后端也不漏答）；
  // 消息退回排队（notSent）就作废，撤回、失败随关注一起删；早于开始发送时刻的作废。
  function settlePendingEvents(targetSid = null) {
    const s = load();
    let changed = false;
    for (const w of [...s.watches]) {
      if (!w.pendingEvent || (targetSid && w.target !== targetSid)) continue;
      const phase = watchPhase(s, w);
      if (phase === 'inflight') continue;
      if (phase === 'aborted') { s.watches.splice(s.watches.indexOf(w), 1); changed = true; continue; }
      if (phase === 'waiting') { delete w.pendingEvent; changed = true; continue; }
      if (replyQueued(s, w)) continue;
      const p = w.pendingEvent, cutoff = watchCutoff(w);
      delete w.pendingEvent; changed = true;
      if (cutoff && p.completedAt < cutoff) continue;
      pushEventReminder(s, w, p.text, p.key);
    }
    if (changed) { try { save(); } catch (error) { logger.warn?.('[hub-cli] 暂存回复结算落盘失败', error.message); } kick({ count: false }); }
    return changed;
  }
  // 被关注方已经显式回信、回信还在排队：暂缓提醒（不删、不推、游标不动）。回信送达时由 dedupeWatch 撤掉；
  // 回信最终失败或过期，下一轮照常推回复提醒（防回程双醒，又不吞掉真正的回复）。
  const replyQueued = (s, w) => s.outbox.some(o => (o.state === 'queued' || o.state === 'folded') && !o.system && o.from === w.target && o.to === w.caller);
  // targetSid：事件兜底（正文为空、后台续跑）时只扫这一个目标、不受兜底间隔限制。
  // 定时调用：收到过回合事件后每 watchFallbackMs 才扫一次盘；本进程没收到过事件（接线没生效）每拍都扫，与 W9 一致。
  function pollWatches(targetSid = null) {
    if (!targetSid) {
      if (eventsSeen && now() - lastWatchPollAt < watchFallbackMs) return false;
      lastWatchPollAt = now();
    }
    const s = load();
    let changed = false;
    for (const w of [...s.watches]) {
      if (targetSid && w.target !== targetSid) continue;
      if (now() - w.at > WATCH_TTL_MS) { s.watches.splice(s.watches.indexOf(w), 1); changed = true; continue; }
      const phase = watchPhase(s, w);
      if (phase === 'aborted') { s.watches.splice(s.watches.indexOf(w), 1); changed = true; continue; }
      // 正在交给对方：游标不动、不推，等送达结算后再读（不把这时落盘的回复当旧回复跳过）。
      if (phase === 'inflight') continue;
      if (w.pendingEvent) continue; // 暂存的完成事件由 settlePendingEvents 结算
      const m = assistant.deps.getSession(w.target) ? meta(w.target) : null;
      if (!m) continue;
      if (replyQueued(s, w)) continue;
      let r; try { r = assistant.liveHistory.read(m, { cursor: w.cursor }); } catch { continue; }
      if (!r?.available) continue;
      const cutoff = phase === 'armed' ? watchCutoff(w) : 0;
      const seen = new Set(w.seen || []), staleLeft = [...(w.stale || [])];
      const fresh = (r.records || []).filter(x => {
        if (seen.has(recKey(x)) || require('../team-silent-reply').isNoUpdateReply(x.text)) return false;
        const ts = timeOf(x.timestamp);
        if (ts !== null) return !(cutoff && ts < cutoff); // 带时间戳：严格早于开始发送的是上一轮，不看指纹
        const i = staleLeft.indexOf(staleKey(x.text));
        if (i >= 0) { staleLeft.splice(i, 1); return false; } // 不带时间戳：一枚旧指纹只抵消一条
        return true;
      });
      if (!fresh.length || phase === 'waiting') { const before = JSON.stringify([w.cursor, w.seen, w.stale]); absorb(w, r); if (JSON.stringify([w.cursor, w.seen, w.stale]) !== before) changed = true; continue; }
      const reply = fresh.at(-1), body = String(reply.text || '');
      s.outbox.push({ id: 'hub-reply-' + hash(w.caller + w.target + recKey(reply)), from: 'hub', to: w.caller, toTitle: '', system: true, at: now(), state: 'queued', text: replyText(w, body), kind: 'reply', about: w.target });
      s.watches.splice(s.watches.indexOf(w), 1); changed = true;
      bump('watchPollHits');
    }
    return changed;
  }
  // ---- 回合事件（W10a，main.js 在 transcriptTap 上接线，排在会话管理器记下「回合结束」之后） ----
  // 只做两件事：① 已上膛的关注直接用完成事件的干净正文拼回复提醒（不读盘）；② 踢一脚 tick，由它按原有判忙、去重、冻结、对账逻辑推进。
  function onTurnEvent(type, ev) {
    const sid = ev?.hubSessionId;
    if (!sid) return;
    eventsSeen = true;
    const s = load();
    let changed = false, pollTarget = false;
    // 收件人在开始发送之后开始或结束了一个回合：结果不明的消息改判送达（W11a）。
    // 只认带有效时间的回合完成或出错（返工 R1 P1-5）：后台续跑、没时间戳的事件不算；回合开始靠核实时看对方是否正在跑。
    const evAt = timeOf(ev?.completedAt) || timeOf(ev?.at);
    if ((type === 'turn-complete' || type === 'turn-error') && evAt && resolveVerifyByTurn(sid, evAt)) changed = true;
    for (const w of s.watches.filter(x => x.target === sid)) {
      if (type === 'turn-pending') { pollTarget = true; continue; }
      if (type !== 'turn-complete') continue;
      const raw = typeof ev?.text === 'string' ? ev.text.trim() : '';
      const key = ev.turnId || ev.completedAt || hash(raw);
      const completedAt = timeOf(ev.completedAt) || now();
      const silent = require('../team-silent-reply').isNoUpdateReply(raw);
      const phase = watchPhase(s, w);
      if (phase === 'aborted') { s.watches.splice(s.watches.indexOf(w), 1); changed = true; continue; }
      if (phase === 'inflight') {
        // 说不清是不是回复：暂存最新一条，送达结算后再认（R1 P1-2）；不记成旧回复。
        if (raw && !silent) { w.pendingEvent = { text: raw, key, completedAt, ...(timeOf(ev.completedAt) ? { stamped: true } : {}) }; changed = true; }
        continue;
      }
      const cutoff = phase === 'armed' ? watchCutoff(w) : 0;
      if (phase === 'waiting' || (cutoff && completedAt < cutoff)) {
        // 所等消息还没交出去（或事件早于开始发送）：这是上一轮的回复。盘上已有的按记录编号吸收，没落盘的记一枚一次性指纹。
        if (w.pendingEvent) delete w.pendingEvent;
        const r = readTarget(w);
        if (r) absorb(w, r);
        if (raw && !(r?.records || []).some(x => staleKey(x.text) === staleKey(raw))) w.stale = [...(w.stale || []), staleKey(raw)].slice(-20);
        changed = true;
        continue;
      }
      if (replyQueued(s, w)) continue;
      if (!raw) { pollTarget = true; continue; }
      if (silent) continue; // 静默回复不推，关注留着等真正的回复
      pushEventReminder(s, w, raw, key);
      changed = true;
    }
    if (pollTarget && pollWatches(sid)) changed = true;
    if (changed || s.outbox.some(x => x.state === 'queued' && x.to === sid)) {
      kick();
      try { save(); } catch (error) { logger.warn?.('[hub-cli] 回合事件落盘失败', error.message); }
      arm();
    }
  }
  // 立即推进一拍；tick 正在跑就记一笔，跑完补一拍（不吞事件）。同一轮事件循环内多次 kick 合并成一次。
  // eventKicks 只在真正排上新的一拍、或第一次记下补跑时 +1（合并的不重复计）；内部补跑与结算不计（count: false）。
  function kick({ count = true } = {}) {
    if (ticking) { if (!rerunPending && count) bump('eventKicks'); rerunPending = true; return; }
    if (kickScheduled) return;
    kickScheduled = true;
    if (count) bump('eventKicks');
    setImmediate(() => {
      kickScheduled = false;
      if (ticking) { rerunPending = true; return; }
      void tick();
    });
  }

  // ---- 关闭成员会话（2026-11-29，规则见 close.js 文件头） ----
  const closer = require('./close').createCloser({ assistant, team, dataDir, meta, busy, resolveTarget, isFront, internal: INTERNAL_PURPOSE,
    lineage: () => load().lineage, outbox: () => load().outbox, limits, closeSession, focusedId, now, ...(gitDirty ? { gitDirty } : {}) });

  // ---- 撤回未送出的消息（W10a，hub session cancel） ----
  // 只有原发件会话可撤。判断与改状态之间没有 await：deliverCore 在第一个 await 之前就把消息放进 sending 并写好在途编号，
  // 所以这里同步看到「queued、不在发送中、没有在途编号」就一定还没交给对方，撤回与投递只会有一个赢家。
  // 同队转发的（routed-team）校验完后转调组队撤回，组队那边同样同步判断。
  // 按 --key 找要撤的消息（W11a 编号含收件人后）：认同一发件人、同 --key 的全部记录（含 W11a 前的旧编号）；
  // 群发给多个收件人时须加 --to 或改用 --id，不替调用方猜撤哪一条。
  function idForCancelKey(sid, key, to) {
    const keyHash = hash(sid + '\n' + key), legacy = 'hub-send-' + keyHash, s = load();
    // 指定 --to 时精确匹配收件人（返工 R1 P1-3）：解析成完整编号后只认 to 完全相同的；解析不了（会话已不在名单）才按 ≥6 位前缀认。
    let toKey = null, prefix = false;
    if (typeof to === 'string' && to.trim()) { try { const t = resolveTarget(to); toKey = t.front ? 'front' : t.id; } catch { toKey = to.trim(); prefix = toKey.length >= 6; } }
    const hits = [...s.outbox, ...s.notes, ...s.consumedNotes].filter(x => x.from === sid && (x.keyHash === keyHash || x.id === legacy)
      && (!toKey || x.to === toKey || (prefix && String(x.to).startsWith(toKey))));
    const ids = [...new Set(hits.map(x => x.id))];
    // 指定了收件人却没命中：报错，绝不回退到旧编号撤到别的收件人。
    if (toKey && !ids.length) throw Error(`找不到你用 --key ${key} 发给「${to}」的消息或留言（只能撤回 24 小时内、你自己发出且还在排队的）`);
    if (ids.length > 1) {
      const rows = ids.map(i => hits.find(x => x.id === i)).map(x => `${x.id} → ${oneLine(x.toTitle, 20) || short(x.to)}（${short(x.to)}）`);
      throw Error(`--key ${key} 对应 ${ids.length} 条（发给不同收件人），请加 --to <收件人> 或改用 --id：` + rows.join('；'));
    }
    return ids[0] || legacy;
  }
  async function sessionCancel(sid, args = {}) {
    caller(sid);
    const rawId = typeof args.id === 'string' ? args.id.trim() : '', key = typeof args.key === 'string' ? args.key.trim() : '';
    if (!rawId && !key) throw Error('用法：hub session cancel --id <消息编号> | --key <操作键> [--to <收件人>]');
    const s = load();
    const id = rawId || idForCancelKey(sid, key, args.to);
    const item = s.outbox.find(x => x.id === id);
    if (item) {
      if (item.from !== sid) throw Error('只有原发件会话能撤回这条消息');
      if (item.state === 'queued-front' || item.noticeTopic || item.external) throw Error('前台队列、全局公告与外部常驻通知暂不支持撤回');
      if (item.state === 'cancelled') return { ok: true, messageId: item.id, state: 'cancelled', alreadyCancelled: true };
      if (item.state === 'folded') throw Error(`这条消息已并入发给同一收件人的另一条消息（${item.foldedInto}）一起送出，无法撤回；请用 hub session read --id ${short(item.to)} 核对对方是否收到`);
      if (sending.has(item.id) || typeof item.inFlightId === 'string' || item.state === 'routing')
        throw Error(`消息正在送出或可能已落账，无法撤回；请用 hub session read --id ${short(item.to)} 核对对方是否收到`);
      if (item.state === 'queued') {
        const attachedIds = [...(item.attachedNoteIds || [])];
        item.state = 'cancelled'; item.cancelledAt = now();
        releaseAttached(item); // 冻结进去的留言回到收件箱、公告保持未读，等下一次唤醒
        delete item.text; delete item.body;
        s.watches = s.watches.filter(w => w.waitMessageId !== item.id);
        bump('sendCancelled');
        // 解冻后立即按 24 小时清一遍：回执只报收件箱里真正还在的条数（R1 P1-4），超龄的如实说明已过期清除。
        trimNotes();
        const live = load().notes, releasedNotes = attachedIds.filter(nid => live.some(n => n.id === nid)).length, expiredNotes = attachedIds.length - releasedNotes;
        save();
        return { ok: true, messageId: item.id, to: item.to, toTitle: item.toTitle, state: 'cancelled', releasedNotes, ...(expiredNotes ? { expiredNotes } : {}),
          note: '已撤回，对方不会再收到这条消息' + (releasedNotes ? `；原本随它附送的 ${releasedNotes} 条留言已回到对方收件箱，随下一次唤醒附送` : '') +
            (expiredNotes ? `；原有 ${expiredNotes} 条附送留言已超 24 小时，随撤回过期清除` : '') };
      }
      if (item.state === 'routed-team') {
        if (!item.teamMessageId || typeof team?.invoke !== 'function') throw Error('这条消息已转组队通道，但缺组队消息编号，无法撤回；请用 hub team status 查看');
        const r = await team.invoke(sid, 'cancel', { messageId: item.teamMessageId });
        if (item.state !== 'cancelled') { item.state = 'cancelled'; item.cancelledAt = now(); bump('sendCancelled'); }
        s.watches = s.watches.filter(w => w.waitTeamMessageId !== item.teamMessageId && w.waitMessageId !== item.id);
        save();
        return { ok: true, messageId: item.id, to: item.to, toTitle: item.toTitle, state: 'cancelled', routedVia: 'team', teamMessageId: item.teamMessageId,
          ...(r?.seq ? { teamSeq: r.seq } : {}), ...(r?.cancelledCopies ? { cancelledCopies: r.cancelledCopies } : {}), ...(r?.alreadyCancelled ? { alreadyCancelled: true } : {}),
          note: '已从组队队列撤回，对方不会再收到这条消息' };
      }
      const word = { delivered: item.foldedInto ? `已送达（并入 ${item.foldedInto} 一起送达）` : item.deliveredVia === 'read' ? '已送达（对方已用 hub session read 读到）' : '已送达', unknown: '送达结果不明（对方可能已收到）', failed: '已判定未送出', expired: '已过期未送出', superseded: '已作废' }[item.state] || item.state;
      throw Error(`消息当前状态为「${word}」，只能撤回还在排队的消息`);
    }
    const note = s.notes.find(x => x.id === id);
    if (note) {
      if (note.from !== sid) throw Error('只有原发件会话能撤回这条留言');
      if (note.noticeTopic || note.external) throw Error('全局公告与外部常驻通知暂不支持撤回');
      if (reservedNoteIds().has(note.id)) throw Error('该留言已被排队唤醒冻结待附，暂不可撤回');
      s.notes = s.notes.filter(x => x !== note);
      // 留墓碑：同一个 --key 重试不会把撤回的留言再放回收件箱（随附送回执一起 24 小时后清掉）。
      s.consumedNotes.push({ id: note.id, ...(note.keyHash ? { keyHash: note.keyHash } : {}), from: note.from, to: note.to, toTitle: note.toTitle, at: note.at, deliveredAt: now(), cancelled: true });
      s.consumedNotes = s.consumedNotes.slice(-CONSUMED_MAX);
      bump('sendCancelled');
      save();
      return { ok: true, messageId: note.id, mode: 'note', to: note.to, toTitle: note.toTitle, state: 'cancelled', note: '留言已撤出收件箱，不会再随下次唤醒附送' };
    }
    const done = s.consumedNotes.find(x => x.id === id);
    if (done?.cancelled) { if (done.from !== sid) throw Error('只有原发件会话能撤回这条留言'); return { ok: true, messageId: id, mode: 'note', state: 'cancelled', alreadyCancelled: true }; }
    if (done) { if (done.from !== sid) throw Error('只有原发件会话能撤回这条留言'); throw Error(`这条留言已随对方的唤醒消息附送（${done.via}），无法撤回`); }
    throw Error(`找不到消息 ${id}（只能撤回 24 小时内、你自己发出且还在排队的消息或留言）`);
  }

  // ---- 读到即送达（W11a）：会话 C 读 X 时，X 发给 C、还在排队没送出的叫醒原文随读取结果给出，记为已送达、之后不再推送 ----
  // 只认普通跨会话叫醒：前台、外部常驻程序发件的、公告通知、正在送出或已并入在途消息的不动。
  // 原文合计超过 READ_INLINE_MAX 字的改给落盘路径（复用留言落盘），读取结果不撑爆调用方上下文。
  const READ_INLINE_MAX = 20000;
  const legacyKind = o => o.kind || (/^【Hub 回复提醒】/.test(String(o.text || '')) ? 'reply' : /送达结果尚未确认/.test(String(o.text || '')) ? 'unknown' : null);
  const aboutOf = (o, x) => o.about ? o.about === x : String(o.text || '').includes('（' + short(x) + '）');
  // 只消费还没交出去的（返工 R1 P1-2）：不在发送中、没有在途编号、没并入或带着合并、本次请求编号也不在账本里（账本有就可能已落账），
  // 且没超过排队 24 小时（过期的照常走过期通知）。
  const reqIdOf = o => o.attempt ? `${o.id}~${o.attempt}` : o.id;
  const consumable = (o, reader, from) => o.state === 'queued' && o.from === from && o.to === reader && !o.system && !o.external && !o.noticeTopic
    && !isLiveSend(o) && !o.foldedIds?.length && typeof o.text === 'string' && now() - o.at <= QUEUE_TTL_MS
    && !(typeof assistant.store?.has === 'function' && assistant.store.has(reqIdOf(o)));
  // 先在副本上记下改动前的样子，改完立即落盘；落盘失败就整体退回（返工 R1 P1-2：不出现「读命令报错、队列却记已送达」），下次读可重试。
  function consumeQueuedFrom(reader, from) {
    if (!reader || !from || reader === from || isFront(reader) || isFront(from) || !meta(reader)) return { rows: [], withdrawn: 0 };
    const s = load();
    if (!s.outbox.some(o => consumable(o, reader, from))) return { rows: [], withdrawn: 0 };
    const before = { watches: s.watches, metrics: JSON.stringify(s.metrics), objs: [...s.outbox, ...s.notes, ...s.watches].map(o => [o, JSON.stringify(o)]) };
    const rollback = () => {
      for (const [o, json] of before.objs) { for (const k of Object.keys(o)) delete o[k]; Object.assign(o, JSON.parse(json)); }
      s.watches = before.watches; s.metrics = JSON.parse(before.metrics);
    };
    try {
      const r = applyConsume(s, reader, from);
      if (r.rows.length) save();
      return r;
    } catch (error) {
      rollback();
      logger.warn?.('[hub-cli] 读到即送达落盘失败，已退回，排队消息照常推送', error.message);
      return { rows: [], withdrawn: 0, error: `排队消息没能记为已读（${error.message}），它们会在你空闲时照常推送；也可稍后重读` };
    }
  }
  function applyConsume(s, reader, from) {
    const t = now(), rows = [];
    let room = READ_INLINE_MAX;
    for (const o of s.outbox) {
      if (!consumable(o, reader, from)) continue;
      const body = typeof o.body === 'string' ? o.body : o.text;
      const row = { messageId: o.id, at: new Date(o.at).toISOString() };
      if (body.length <= room) { row.text = body; room -= body.length; }
      else {
        // 落盘失败就留在队里照常推送，不丢字
        try { o.readRawPath = writeNoteRaw(o.id, body, FOLD_RAW_RE); } catch (error) { logger.warn?.('[hub-cli] 读到即送达原文落盘失败，留队照常推送', error.message); continue; }
        Object.assign(row, { rawPath: o.readRawPath, rawChars: body.length, summary: oneLine(body, 80) });
      }
      releaseWithGrace(o); // 冻结随它附送的留言回到收件箱，等下一次唤醒
      o.state = 'delivered'; o.deliveredAt = t; o.deliveredVia = 'read'; o.sendStartedAt = t;
      snapshotWatchBaseline(reader, o.id, t); // 发件方 --watch 只认此刻之后的回复
      delete o.text; delete o.body; delete o.attempt;
      rows.push(row);
    }
    if (!rows.length) return { rows, withdrawn: 0 };
    // 读到了 X 的回信：C 等 X 回复的关注撤掉（防回程双醒），还没送出的「送达未确认 / 回复提醒」类系统通知里与 X 有关的一并撤掉。
    dedupeWatch(from, reader);
    let withdrawn = 0;
    for (const o of s.outbox) {
      if (o.state !== 'queued' || !o.system || o.to !== reader || isLiveSend(o) || o.foldedIds?.length) continue;
      if (!['unknown', 'reply'].includes(legacyKind(o)) || !aboutOf(o, from)) continue;
      o.state = 'superseded'; o.error = '收件方已用 hub session read 读到对方，撤回这条通知'; delete o.text; withdrawn++;
    }
    bump('readConsumed', rows.length);
    return { rows, withdrawn };
  }

  // ---- 读进展 ----
  function sessionRead(sid, args) {
    const target = resolveTarget(args.id);
    if (target.front) throw Error('前台的进展不开放读取');
    const s = { ...(meta(target.id) || {}), ...target, id: target.id };
    const slim = require('../hub-assistant/slim');
    const { isNoUpdateReply } = require('../team-silent-reply');
    const tail = Math.max(1, Math.min(5, Number(args.tail) || 1));
    let substantiveRecords = [];
    try {
      const r = assistant.liveHistory.read(s);
      substantiveRecords = (r.records || []).filter(x => x && !isNoUpdateReply(x.text));
    } catch {}
    const replies = substantiveRecords.slice(-tail).map(x => ({
      at: x.timestamp ? new Date(x.timestamp).toISOString() : null,
      text: slim.clip(String(x.text || ''), Math.floor(6000 / tail)),
    }));
    const latestSubstantiveReply = checkSid => {
      let best = null;
      try {
        const direct = assistant.lastReplyOf?.(checkSid) || null;
        if (direct && !isNoUpdateReply(direct.text)) best = direct;
        else {
          for (const e of assistant.ledger?.entries?.() || []) {
            if (e && e.sessionId === checkSid && !isNoUpdateReply(e.text) && (!best || e.at > best.at)) best = e;
          }
        }
      } catch {}
      const liveLast = checkSid === target.id ? substantiveRecords.at(-1) : null;
      if (liveLast && liveLast.text && (!best || (liveLast.timestamp || 0) > (best.at || 0))) {
        best = { at: liveLast.timestamp || Date.now(), text: liveLast.text };
      }
      return best;
    };
    const progress = slim.readProgress(s, { cardPathFor: assistant.deps.progressCardPath, lastReply: latestSubstantiveReply });
    let activity = '';
    try { activity = typeof describeActivity === 'function' ? String(describeActivity(target.id) || '') : ''; } catch {}
    // 待附留言（2026-11-30 W1）：任何会话查进展时顺带看到，零成本、不叫醒。
    const notes = notesFor(target.id);
    const consumed = consumeQueuedFrom(sid, target.id);
    return { ...progress, status: progress.status, state: slim.stateWord(assistant.sessions().find(x => x.id === target.id) || s), ...(activity ? { activity } : {}), lastReplies: replies,
      pendingNotesCount: notes.length,
      ...(notes.length ? { pendingNotes: notes.slice(0, 5).map(x => ({ from: short(x.from), fromTitle: x.fromTitle || null, at: new Date(x.at).toISOString(),
        preview: x.summary || oneLine(x.text, 120), ...(x.rawPath ? { rawPath: x.rawPath, rawChars: noteChars(x) } : {}) })) } : {}),
      ...(consumed.error ? { queuedFromTargetError: consumed.error } : {}),
      ...(consumed.rows.length ? { queuedFromTarget: consumed.rows, queuedFromTargetNote: `以上 ${consumed.rows.length} 条是对方发给你、还在排队的消息，已在此读到并记为已送达，之后不会再推送给你` +
        (consumed.withdrawn ? `；另撤回 ${consumed.withdrawn} 条与对方有关、还没送出的送达未确认 / 回复提醒通知` : '') } : {}) };
  }

  async function sessionResolve(sid, args = {}) {
    const target = resolveTarget(args.id);
    if (target.front) throw Error('前台会话不在通道控制下');
    const action = String(args.action || '');
    if (!['continue', 'discard'].includes(action)) throw Error('用法：hub session resolve --id <编号> --action continue|discard');
    const parent = load().lineage[target.id]?.parent || null;
    const lead = team?.teamOfMember?.(target.id)?.team?.leadSid || null;
    if (sid !== parent && sid !== lead) throw Error('只有派它的会话或它的组队负责人能代为处置；其他情况请用户在状态行点按钮');
    if (typeof resolveChannel !== 'function') throw Error('当前 Hub 不支持通道处置');
    const r = await resolveChannel(target.id, action, typeof args.card === 'string' && args.card ? args.card : null);
    if (!r?.ok) throw Error(r?.error || '处置失败');
    return { ok: true, sessionId: target.id, action, ...(r.noop ? { note: '这个会话没有待处置的结果不明，未做任何事' } : { note: action === 'continue' ? '已发「已核对，继续」，排队的消息随后补发' : '已放弃这一步，排队的消息随后补发' }) };
  }

  // ---- 模型、账号 ----
  function models({ kind = '' } = {}) {
    const { modelOptionsFor } = require('../model-options'), profiles = require('../hub-assistant/profiles'), kinds = require('../ai-kinds');
    const list = (kind ? [kinds.resolveKindAlias(kind)] : kinds.ALL_AI_KINDS).filter(k => kinds.ALL_AI_KINDS.includes(k));
    if (!list.length) throw Error(`没有后端「${kind}」；可选：${kinds.ALL_AI_KINDS.join(' / ')}`);
    return { note: 'model 写 id；effort 只能从该模型的 efforts 里选，空表示该模型不收深度参数。不写 model/effort 用 Hub 默认。Antigravity（gemini）清单随 Hub 读到的动态列表变化。',
      kinds: list.map(k => ({ kind: k, label: kinds.getKindLabel(k), models: modelOptionsFor(k).map(o => ({ id: o.id, label: o.label, efforts: profiles.effortsFor(k, o.id) })) })) };
  }
  function accounts() {
    if (team?.accounts) return team.accounts();
    return assistant.accountStatus();
  }

  // ---- 后台推进：排队消息、补记谱系、等回复 ----
  function trim() {
    const s = load(), t = now();
    // 排队中与回执待补写的外部投递优先保留，不被 24 小时 TTL 与 500 条容量挤掉（返工 R2 P1-5）；其余已结案项按新旧留最近的。
    const keep = x => x.state === 'queued' || x.state === 'queued-front' || x.state === 'folded' || x.externalReceiptPending || (x.state === 'unknown' && x.verify);
    const live = s.outbox.filter(x => keep(x) || t - x.at < QUEUE_TTL_MS);
    const others = live.filter(x => !keep(x)), room = Math.max(0, 500 - (live.length - others.length));
    const kept = new Set(room ? others.slice(-room) : []);
    s.outbox = live.filter(x => keep(x) || kept.has(x));
    trimNotes();
  }
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const s = load();
      let changed = settleReservations();
      if (adoptChildren()) changed = true;
      if (checkVerifies()) changed = true;
      if (settlePendingEvents()) changed = true;
      if (pollWatches()) changed = true;
      // 外部投递回执上次写盘失败的：重试；超过 24 小时放弃（返工 P1-3）。
      for (const item of s.outbox.filter(x => x.externalReceiptPending)) {
        if (now() - (item.externalReceiptPendingAt || item.at) > QUEUE_TTL_MS) { delete item.externalReceiptPending; delete item.externalReceiptPendingAt; } else settleExternal(item);
        if (!item.externalReceiptPending) changed = true;
      }
      if (repairFolds()) changed = true;
      // 先投普通叫醒（W11a：它们顺带把同一收件人的系统通知并进去），再投还剩下的系统通知。
      const queuedNow = s.outbox.filter(x => x.state === 'queued');
      for (const item of queuedNow.filter(x => !x.system)) {
        if (item.state !== 'queued') continue; // 已被前面的主消息并走
        const before = item.state;
        await deliver(item);
        if (item.state !== before) changed = true;
      }
      for (const item of queuedNow.filter(x => x.system)) if (await deliverSystem(item)) changed = true;
      if (changed) { trim(); save(); }
      if (!active()) disarm();
    } catch (error) { logger.warn?.('[hub-cli] tick', error.message); }
    finally {
      ticking = false;
      if (rerunPending) { rerunPending = false; kick({ count: false }); } // 补跑那一拍已在记 rerunPending 时计过（R2 P2）
    }
  }
  function arm() { if (!timer && tickMs > 0) timer = setTimer(() => { void tick(); }, tickMs); }
  function disarm() { if (timer) { clearTimer(timer); timer = null; } }

  // ---- hub tree（2026-12-07 三三制多级负责人树）----
  // 挂接 / 移到顶层 / 新建负责人统筹所选 / 看整棵树。实现都在组队服务（main/team/service.js），这里只管身份和权限：
  // 前台不限；其余会话只能动自己子树里的会话（自己的下级、下级的下级），成员没有子树也就动不了别人。
  const treeLabel = s => require('../team-tree-state').LABELS[s] || s;
  function treeService() {
    if (typeof team?.attachSessions !== 'function') throw Error('这个 Hub 没有接入负责人树（组队服务未启用）');
    return team;
  }
  function resolveIds(raw) {
    const out = [], bad = [];
    for (const ref of String(raw || '').split(/[,，\s]+/).map(x => x.trim()).filter(Boolean).slice(0, 20)) {
      try { const t = resolveTarget(ref); if (t.front) bad.push({ sid: ref, reason: '前台不进负责人树' }); else out.push(t.id); }
      catch (error) { bad.push({ sid: ref, reason: error.message }); }
    }
    return { ids: [...new Set(out)], bad };
  }
  // 返回调用方能动的范围：front=true 不限；否则是它的子树（含自己）。
  function treeScope(sid) {
    if (isFront(sid)) return { front: true, has: () => true };
    const mine = treeService().treeOf().subtree(sid);
    return { front: false, has: id => mine.has(id) };
  }
  const outOfScope = '不在你的子树里（只能动你自己的下级和下级的下级）';
  // 执行那一刻的权限（复审 r1 #4）：按调用方此刻的子树判断，组队服务在真正挂接每个会话前调用。
  const allowNow = sid => (isFront(sid) ? () => true : id => { try { return treeService().treeOf().subtree(sid).has(id); } catch { return false; } });
  function treeAttach(sid, args) {
    const t = treeService(), scope = treeScope(sid);
    const parent = resolveIds(args.parent).ids[0];
    if (!parent) throw Error('用法：hub tree attach --parent <上级编号> --sessions a,b');
    if (!scope.has(parent)) throw Error(`上级 ${short(parent)} ${outOfScope}`);
    const { ids, bad } = resolveIds(args.sessions);
    const allowed = ids.filter(id => scope.front || (id !== sid && scope.has(id)));
    const denied = ids.filter(id => !allowed.includes(id)).map(id => ({ sid: id, reason: id === sid ? '不能挪动你自己' : outOfScope }));
    if (!allowed.length) return { ok: false, attached: [], moved: [], rejected: bad.concat(denied), warnings: [] };
    const r = t.attachSessions({ parentSid: parent, sids: allowed, by: scope.front ? 'front' : 'cli', allow: id => id !== sid && allowNow(sid)(id) });
    return { ...r, rejected: bad.concat(denied, r.rejected || []) };
  }
  function treeDetach(sid, args) {
    const t = treeService(), scope = treeScope(sid);
    const id = resolveIds(args.id).ids[0];
    if (!id) throw Error('用法：hub tree detach --id <会话编号>');
    if (!scope.front && (id === sid || !scope.has(id))) throw Error(id === sid ? '不能把自己移到顶层；请你的上级或用户来移' : `会话 ${short(id)} ${outOfScope}`);
    return t.detachSession({ sid: id });
  }
  async function treeNewParent(sid, args) {
    const t = treeService(), scope = treeScope(sid);
    const goal = String(args.goal || '').trim();
    if (!String(args.title || '').trim() || !goal) throw Error('用法：hub tree new-parent --title 标题 --goal-file 目标.md（或 --goal "…"）--sessions a,b [--parent 上级] [--kind claude]');
    const { ids, bad } = resolveIds(args.sessions);
    const allowed = ids.filter(id => scope.front || (id !== sid && scope.has(id)));
    const denied = ids.filter(id => !allowed.includes(id)).map(id => ({ sid: id, reason: id === sid ? '不能把你自己交给新负责人' : outOfScope }));
    if (!allowed.length) throw Error(`没有可统筹的会话：${bad.concat(denied).map(x => `${short(x.sid)} ${x.reason}`).join('；') || '请写 --sessions'}`);
    // 新负责人挂在哪：写了 --parent 用它；没写时，负责人调用默认挂在自己下面（成为你的中层），前台调用默认独立顶层。
    let parentSid = args.parent ? resolveIds(args.parent).ids[0] : (scope.front ? null : sid);
    if (args.parent && !parentSid) throw Error(`找不到上级「${args.parent}」`);
    if (parentSid && !scope.has(parentSid)) throw Error(`上级 ${short(parentSid)} ${outOfScope}`);
    // 新建会话算调用方每小时名额（与招人、session new 同一口径），层数在组队服务里按树预检。
    const reservation = reserveChild(sid, { via: 'tree' });
    try {
      const r = await t.createParent({ title: args.title, goal, sids: allowed, kind: args.kind || 'claude', parentSid, by: scope.front ? 'front' : 'cli', id: reservation.id, allow: allowNow(sid) });
      if (!r?.ok || !r.sessionId) reservation?.release();
      return { ...r, rejected: bad.concat(denied, r?.rejected || []) };
    } catch (error) { reservation?.release(); throw error; }
  }
  function treeShow(sid, args) {
    const t = treeService();
    const root = args.id ? resolveIds(args.id).ids[0] : null;
    if (args.id && !root) throw Error(`找不到会话「${args.id}」`);
    const nodes = t.teamTree(root ? { rootSid: root } : {});
    const ago = at => { if (!at) return '无动静'; const m = Math.max(0, Math.floor((now() - at) / 60000)); return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`; };
    const badge = n => { const b = require('../team-tree-state').badgeText(n.rollup); return b ? `［${b}］` : ''; };
    const base = root ? Math.min(...nodes.map(n => n.depth)) : 1;
    const lines = nodes.map(n => `${'  '.repeat(Math.max(0, n.depth - base))}${n.isLead ? '▸' : '·'} [${treeLabel(n.state5)}] ${n.title}（${short(n.sid)}${n.memberId ? ' ' + n.memberId : ''}）${badge(n)} · ${n.oneLine} · ${ago(n.lastActivityAt)}`);
    return { ok: true, count: nodes.length, text: lines.join('\n') || '（没有负责人树：还没有会话挂在任何负责人下面）', nodes };
  }
  // 接管简报的进展部分（与 hub session read 同源，但只读、不消费任何留言或排队消息）。
  function briefOf(sid) {
    const s = { ...(meta(sid) || {}), id: sid };
    const slim = require('../hub-assistant/slim');
    const { isNoUpdateReply } = require('../team-silent-reply');
    let records = [];
    try { records = (assistant.liveHistory.read(s).records || []).filter(x => x && x.text && !isNoUpdateReply(x.text)); } catch {}
    let card = null;
    try { card = slim.readProgress(s, { cardPathFor: assistant.deps?.progressCardPath }); } catch {}
    return { forYou: card?.ok ? card.forYou : '', status: card?.ok ? card.status : '', replies: records.slice(-3).map(x => String(x.text)), task: load().lineage[sid]?.task || '' };
  }
  try { team?.setBriefer?.(briefOf); } catch (error) { logger.warn?.('[hub-cli] tree briefer', error.message); }

  async function invoke(sid, action, args = {}) {
    switch (action) {
      case 'sessions': return sessions(args);
      case 'session-new': return sessionNew(sid, args);
      case 'session-send': return sessionSend(sid, args);
      case 'session-cancel': return sessionCancel(sid, args);
      case 'session-read': return sessionRead(sid, args);
      case 'session-close': return closer.close(sid, args);
      case 'session-close-log': return closer.log(args);
      case 'session-resolve': return sessionResolve(sid, args);
      case 'models': return models(args);
      case 'accounts': return accounts();
      case 'stats': return stats(args);
      case 'notice-set': return noticeSet(sid, args);
      case 'notice-list': return noticeList(sid, args);
      case 'notice-clear': return noticeClear(sid, args);
      case 'tree-attach': return treeAttach(sid, args);
      case 'tree-detach': return treeDetach(sid, args);
      case 'tree-new-parent': return treeNewParent(sid, args);
      case 'tree-show': return treeShow(sid, args);
      default: throw Error('未知动作；可用：sessions / session-new / session-send / session-cancel / session-read / session-close / session-close-log / session-resolve / models / accounts / stats / notice-set / notice-list / notice-clear / tree-attach / tree-detach / tree-new-parent / tree-show / jobs');
    }
  }
  // start 与 tick 用同一个「还有活」判据（审查 P2-6）：排队消息、关注、未转正的预留、旧版 pending 谱系都要轮询。
  function active() { const s = load(); return s.outbox.some(x => x.state === 'queued' || x.externalReceiptPending || (x.state === 'unknown' && x.verify)) || s.watches.length > 0 || Object.entries(s.lineage).some(([k, r]) => k.startsWith('pending:') || r.pending || (typeof team?.adoptHubChild === 'function' && adoptable(k, r))); }
  function start() {
    let changed = settleReservations(); if (adoptChildren()) changed = true; if (changed) save(); if (active()) arm();
    noteExpiryEnabled = true;
    scheduleNoteExpiry();
    // 外部投递口：补扫积压、挂监听与兜底扫盘（独立 unref 定时器，不占 hub 推进定时器）。
    if (externalInbox) externalInbox.start().catch(error => logger.warn?.('[hub-cli] 外部投递口启动', error.message));
  }
  function stop() {
    disarm(); externalInbox?.stop();
    noteExpiryEnabled = false;
    clearTimeout(noteExpiryTimer); noteExpiryTimer = null; noteExpiryAt = Infinity;
  }
  // 经 hub 建出的会话在后台启动/恢复，不等界面终端回应光标查询（同前台派出的会话）。
  function isChild(id) { return !!load().lineage[id]; }
  // 某会话直接派生的子会话编号（挑号时同组成员分到不同号用，core/account-siblings.js）。
  function childrenOf(sid) { return sid ? Object.entries(load().lineage).filter(([id, rec]) => rec?.parent === sid && !id.startsWith('pending:')).map(([id]) => id) : []; }

  return { invoke, start, stop, tick, kick, onTurnEvent, externalInbox, isChild, childrenOf, depthOf, treeDepthOf, briefOf, limits, teamGuard, waits,
    teamNotes: { take: takeTeamNotes, finish: finishTeamNotes,
      bump: (key, n = 1) => { if (!METRIC_KEYS.includes(key)) return; bump(key, n); try { save(); } catch (error) { logger.warn?.('[hub-cli] 计数落盘失败', error.message); } } }, _state: () => load(), _notices: () => notices._state() };
}

// 调用方写了账号却不作数时，在回执里说清楚换成了谁、为什么（2026-11-30）。
function accountReasonText(reason, ignored) {
  if (!ignored) return reason;
  return `你写的账号「${ignored}」不作数：只有用户亲自点名的账号才指定（转述他的点名请加 --user-named）；Hub 已按额度挑号${reason ? '——' + reason : ''}`;
}

module.exports = { createHubCliService, senderTag, tagMessage, sendMode, projectRootOf, DEFAULTS, INTERNAL_PURPOSE, MODE_REQUIRED, NOTED_NOTE, COLON_HINT, METRIC_KEYS, NOTES_TAIL };
