'use strict';
// 调用入口：hookServer 的 POST /api/team（共享 token + 与 sessionId 绑定的 CLAUDE_HUB_TEAM_TOKEN），
// 命令行 scripts/hub-team.js 包了一层。投递复用普通会话的提交闭环（submitPrompt），插话复用群聊的 injector。
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { creationDefaults } = require('../../core/session-creation-defaults');
const { delegationGuidance, guardGuidance, RECEIPT_FORMAT } = require('./member-guidance');
const { NO_UPDATE_MARK } = require('../../core/team-silent-reply');
const TeamRace = require('./race');
const NativeDelivery = require('./native-delivery');
const MemberWorktree = require('./member-worktree');
const { formatAbsoluteTime } = require('../../core/beijing-time');
const ChannelCollab = require('../../core/channel-collab');
const SessionActivity = require('../../core/channel/session-activity');
const { backgroundOf } = require('../../core/session-activity');
const TeamTree = require('./tree');
const TreeState = require('../../core/team-tree-state');

// 原来有三道闸：全机同时干活 16、每队同时干活 10、每位负责人名下 10 名（已交付未离队的也算）。现在三道都提到 100，
// 只当失控时的安全阀，正常用不到；config team.maxWorkingTotal / maxWorkingMembers / maxMembers 可改。
// 资源保护改成软提醒（不拦人）：起成员时内存吃紧或所用账号额度告急，Hub 给负责人留言，见 resourceNotice。
const SAFETY_CAP = 100;
const MAX_MEMBERS = SAFETY_CAP;
const MAX_WORKING_MEMBERS = SAFETY_CAP;
const MAX_WORKING_TOTAL = SAFETY_CAP;
// 软提醒门限：可用内存低于 6 GB 或低于总量 10%；账号 5 小时余量低于 15% 或 7 天余量低于 10%。同类提醒 15 分钟内只发一次。
const LOW_MEM_FREE_BYTES = 6 * 1024 ** 3;
const LOW_MEM_FREE_RATIO = 0.1;
const LOW_QUOTA_5H = 15, LOW_QUOTA_7D = 10;
const WATCH_QUOTA_5H = 20; // 干活中巡检的 5h 预警门限，比入组提醒早一档
const QUOTA_WATCH_MS = 5 * 60 * 1000, QUOTA_WATCH_COOLDOWN_MS = 60 * 60 * 1000;
const RESOURCE_ALERT_COOLDOWN_MS = 15 * 60 * 1000;
// 成员用 --deliver 交付后：交付消息送进负责人会话、负责人这一轮处理完（不再运行）且至少过了这么久，
// 又没再给它派活，就让它离队并休眠，不再空占 5 小时（2026-11-09 复盘：一队 5 人干完 5～8.7 小时后才被挂起）。
const RELEASE_AFTER_ACK_MS = 60 * 1000;
const NOTICE_LIMIT = 1800;
const TICK_MS = 3000;
// 消息永远送不到、负责人也不知道。巡检只读 Hub 已有的终端输出时间，不花模型 token；只提醒，不自动重启。
const WATCH_MS = 60 * 1000;
const RECONCILE_MS = 30 * 60 * 1000;     // 送达待核对按原生记录对账的期限（审查 #311 建议 3）
const STALL_MS = 10 * 60 * 1000;          // 运行中却连续这么久没有任何终端输出 → 疑似卡住
const MISSING_ALERT_MS = 3 * 60 * 1000;   // 会话已不在运行、消息排队这么久 → 告诉负责人
// 原生会话以引擎自报状态为准；终端会话除了回合标记，还要近 5 分钟有终端输出（CLI 干活时计时器每秒刷新）。
// 证据不足就按空闲投递：往真在忙的 CLI 里送，最坏是它做完这一轮再看，不丢也不打断。
const QUIET_MS = 5 * 60 * 1000;
// 明确没发出去（notSent，如冷启动超过 60 秒「助理启动尚未完成」）才自动重发，避免重复投递。
const RETRY_BACKOFF_MS = [60 * 1000, 3 * 60 * 1000, 10 * 60 * 1000];
const RESTART_COOLDOWN_MS = 30 * 60 * 1000;
// 前两次间隔 1 分钟，之后最多每 10 分钟一次；拉起都失败才合并提醒负责人。
const WAKE_RETRY_MS = 60 * 1000;
const REVIVE_COOLDOWN_MS = 10 * 60 * 1000;
const REVIVE_ALERT_AFTER = 2;
// Hub 重启后错峰拉起，避免一次起一屏 CLI 冲击内存。
const STARTUP_REVIVE_DELAY_MS = 8000;
// 2026-12-02：5 秒一个时重启后 3 分钟内拉起 10 多个 Claude，电脑卡死；放宽到 20 秒一个，并且整体排在重启续跑闸门之后。
const STARTUP_STAGGER_MS = 20000;
// 全队空转：负责人与在队成员都空闲这么久、没有排队消息，提醒负责人一次（同一段空转只提醒一次）。
const IDLE_TEAM_MS = 20 * 60 * 1000;
// 发给负责人的一批正文超过这么多字：整批原文落盘，对话里只放清单与读法（config.json team.leadInboxChars 可改）。
// 2026-11-15 从 1500 提到 6000：原来超限就让负责人派子 Agent 读，子 Agent 冷启动约 3 万 token，去摘要 73 个平均 6.6 KB 的批次，账算反了。
const LEAD_INBOX_CHARS = 6000;
// 不叫醒的留言也不能无限攒：最老一条超过 20 分钟或攒满 8 条，负责人空闲时一并送达（2026-11-15 默认不叫醒后由 30 分钟缩到 20 分钟）。
const NOWAKE_MAX_AGE_MS = 20 * 60 * 1000;
const NOWAKE_MAX_COUNT = 8;
// 叫醒负责人前等 2 分钟，把陆续到的汇报并成一批（2026-11-09 用 6 个负责人的历史消息回放：
// 叫醒少约 15%，每条平均只多等约 50 秒；config.json team.leadSettleSeconds 可改）。
const LEAD_SETTLE_MS = 2 * 60 * 1000;
// 隐藏窗口的隔离测试实例（CLAUDE_HUB_E2E=1）额外允许 PowerShell 成员：不登录任何 AI 也能验证批准与侧栏挂载；它不收开工任务。
// 可点名订阅账号的只有 Claude / Codex / Antigravity；其余后端沿用前台新建会话的默认配置（creationDefaults）。
const AI_KINDS = require('../../core/ai-kinds');
const KINDS = AI_KINDS.ALL_AI_KINDS.filter(k => k !== 'codeagent').concat(process.env.CLAUDE_HUB_E2E === '1' ? ['powershell'] : []);
const ACCOUNT_KINDS = ['claude', 'codex', 'gemini'];
// 同一提交人 10 分钟内交同样的成员（kind / model / account / task / title 全同）：直接回原计划结果，不重复招人。
// 起因 2026-11-23：自动批准失败后负责人脚本重试，方案 E 被招了 4 位 Codex。
const DEDUPE_MS = 10 * 60 * 1000;
const LEAD = 'lead';
// 明确求助、要拍板、被挡住：直接叫醒。
const URGENT_RE = /卡住|阻塞|受阻|拍板|请示|求助|紧急|blocked|搞不定|解决不了|无法继续|没法继续|进行不下去|必须停下|停下(?:来)?(?:判断|等)|(?<!不|无|不用|不必|无需)等你(?:确认|决定|回复|拍板|放行)|(?<!不|无|不用|不必)需要你|(?<!不|不用|不必|无需|需)(?:要|请|等)(?:用户|负责人|你)(?:定|决定|确认|放行|批准)|请(?:放行|批准|开放)|请(?:你)?帮|帮我(?:开|看|查|处理|申请|找|换|解决|弄)/i;
// 「失败 / 报错 / 崩溃」多是测试结果描述（「修了 3 个失败用例」「报错已修」），本身不算告急（2026-12-05 消息降噪 A3：
// 成员→负责人非交卷叫醒 203 条里 148 条命中旧关键字，失败 91、报错 35，抽查多是正常进展）。
// 只有同一句里还说了「无法 / 未能 / 仍然 / 一直 / 反复」这类做不下去的话，才按告急叫醒。
const FAILURE_RE = /失败|报错|崩溃/;
const STUCK_HINT_RE = /无法|没法|未能|修不好|修不了|仍然|仍旧|依旧|一直|反复|还是|停下|停了|先停|暂停|停派|出不来|用完|用尽|没权限|权限不足|被拒|没落地/;
// 「0 失败」「无报错」「不是被外部卡住」这类说没出事的话不算告急（2026-11-21：11-15 后 29 批关键字叫醒里至少 5 批是这种误判）。
const NEGATED_URGENT_RE = /(?:\b0|零|无|没有|没|未)\s*(?:个|次|项|条|处)?\s*(?:卡住|阻塞|受阻|失败|报错|崩溃)|(?:不是|并非)[^，。；,;\n]{0,6}?(?:卡住|阻塞|受阻|失败|报错|崩溃)|(?:失败|报错|崩溃)\s*[:：=]?\s*0(?!\d)/gi;
const isUrgent = text => {
  const s = String(text || '').replace(NEGATED_URGENT_RE, '');
  if (URGENT_RE.test(s)) return true;
  return s.split(/[。；;！!？?\n]/).some(part => FAILURE_RE.test(part) && STUCK_HINT_RE.test(part));
};

const newId = prefix => `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

// 团队状态原子写盘抗 Windows 文件锁（2026-11-30 W6）：杀毒、索引或另一次落盘短暂锁住目标时 rename 报 EPERM/EBUSY/EACCES，
// 同步退避重试 3 次（20/40/60 ms，Atomics.wait 阻塞不占 CPU）；仍失败就删掉残余 tmp 再抛错，不在 teams/ 留垃圾。
const RENAME_RETRY_MS = [20, 40, 60];
const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
function renameRetry(tmp, file) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (error) {
      if (i < RENAME_RETRY_MS.length && ['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) { sleepSync(RENAME_RETRY_MS[i]); continue; }
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }
}

// 交付自检（2026-11-30 W6）：写权限 worktree 成员 --deliver 时，Hub 只读查一次 git 现状附在交付消息末尾，
// 负责人不用再自己进 worktree 看 git status / log（起因：忘 commit、漏新文件、口述 HEAD 与磁盘不符）。
// 最多 2 条 git（status 一次拿 HEAD、分支与脏文件；有基线再数提交），隐藏窗口、--no-optional-locks 不抢 index.lock。
// 2026-12-03（负责人 #292）：原来每条 1.5 秒、同步执行，忙机器上一超时自检就静默消失；改成异步（不卡主进程）、每条 10 秒，
// 超时记一行日志。目录下没有 .git（不是 worktree 根，免得认成上层父仓）或出错返回 null，绝不阻断交卷。
const WORKTREE_GIT_TIMEOUT_MS = 10_000;
async function inspectWorktreeGit(worktree, { timeoutMs = WORKTREE_GIT_TIMEOUT_MS, logger = console } = {}) {
  const { execFile } = require('node:child_process');
  const git = args => new Promise((resolve, reject) => execFile('git', ['--no-optional-locks', ...args],
    { cwd: worktree.path, windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => {
      if (!error) return resolve(stdout);
      if (error.killed || error.signal) logger.warn?.('[team] 交付自检 git 超时，这次不附自检', worktree.path, args[0], `${timeoutMs} ms`);
      reject(error);
    }));
  try {
    if (!fs.existsSync(path.join(worktree.path, '.git'))) return null;
    const lines = (await git(['status', '--porcelain=v2', '--branch'])).split(/\r?\n/).filter(Boolean);
    const header = key => (lines.find(l => l.startsWith(`# branch.${key} `)) || '').slice(`# branch.${key} `.length).trim();
    const oid = header('oid');
    if (!/^[0-9a-f]{7,}$/i.test(oid)) return null;
    const dirtyCount = lines.filter(l => !l.startsWith('#')).length;
    let ahead = null;
    if (worktree.base) { try { const n = Number((await git(['rev-list', '--count', `${worktree.base}..HEAD`])).trim()); if (Number.isFinite(n)) ahead = n; } catch {} }
    return { head: oid.slice(0, 8), branch: header('head'), dirtyCount, ahead };
  } catch { return null; }
}
// 返回 { line, warnings }：line 附在交付消息末尾，warnings 回给成员本人。
function deliveryCheck(info) {
  if (!info || !info.head) return null;
  const dirty = Number(info.dirtyCount) || 0, ahead = Number.isFinite(info.ahead) ? info.ahead : null;
  const parts = [info.branch || '?'];
  if (ahead !== null) parts.push(`相对基线 +${ahead} 提交`);
  const warnings = [];
  if (dirty > 0) warnings.push(`交付自检：worktree 还有 ${dirty} 项未提交改动（负责人看到的是 HEAD=${info.head}），请立即 git add / git commit，再补发一条说明新 SHA。`);
  if (ahead === 0) warnings.push(`交付自检：相对基线 0 个新提交，确认是否忘了 git commit。`);
  const line = warnings.length
    ? `【交付自检⚠】worktree HEAD=${info.head}（${parts.join('，')}，未提交改动 ${dirty} 项 — 请确认是否漏提交）`
    : `【交付自检】worktree HEAD=${info.head}（${parts.join('，')}，树净）`;
  return { line, warnings };
}
// 正文疑似被 Windows cmd 截断（2026-11-30 实测 2 次：多行 --message 到 %* 只剩首行，断在 <<'EOF' 或冒号处）。
// heredoc 开头结尾的 ≤180 字都报；冒号结尾只报单行且 ≤60 字的（与 hub 的 colonCut 同口径，少误报正常短回复）。
const HEREDOC_TAIL_RE = /<<-?\s*['"]?[A-Za-z_]\w*['"]?\s*$/;
const looksTruncated = text => {
  const t = String(text).trim();
  if (t.length <= 180 && HEREDOC_TAIL_RE.test(t)) return true;
  return t.length <= 60 && !/\n/.test(t) && /[:：]$/.test(t);
};
const TRUNCATED_HINT = '提示：正文疑似被 Windows cmd 截断，多行或含特殊符号请用 --message-file 或 hub-team.sh / hub-team.ps1';

function createTeamService(deps) {
  const company=deps.company ?? require('../../core/distribution').target==='company';
  const allowedKinds=company ? ['codeagent'] : KINDS;
  const approver=company ? '用户' : '用户';
  const {
    getHubDataDir, sessionManager, sendToRenderer = () => {}, logger = console, now = () => Date.now(),
    createSession, submitPrompt, injectPrompt = null, restartSession = null,
    // 发给负责人、带 leadMeta 的消息（notifyLead 入队的孤儿转交等）进入明确失败时回调（W5）；送达不明（unconfirmed）不回调。
    onLeadMessageFailed = null,
    listAccounts = () => ({ rows: [] }), getConfig = () => ({}), commandPath = () => '', wakeSession = null, persistedSession = null,
    // 「送达待核对」对账用：会话的原生记录路径（Claude 终端 / 结构化）；拿不到返回 null，消息保持待核对（负责人 #301）。
    nativeTranscriptPath = () => null,
    schedule = (fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; },
    skillFile = [process.resourcesPath && path.join(process.resourcesPath, 'skills', 'hub-driver', 'SKILL.md'), path.join(__dirname, '..', '..', 'skills', 'hub-driver', 'SKILL.md')].find(f => f && require('node:fs').existsSync(f)) || '',
    memInfo = () => { const os = require('node:os'); return { free: os.freemem(), total: os.totalmem() }; },
    bootGate = null,
    // 额度暂挂（2026-12-05 消息降噪 A4）：收件会话的确切额度耗尽证据 → { resetsAt, source } | null（core/team-quota-hold.js）。
    quotaHoldOf = null,
  } = deps;
  // 防繁殖护栏（core/hub-cli 注入，2026-11-22 审查 P1-3）：招人前查负责人层数，建成员前同步预留编号并登记谱系。
  let lineageGuard = deps.lineageGuard || null;
  let hubNotes = null;
  const prepareWorktree = deps.prepareWorktree || MemberWorktree.prepareMemberWorktree;
  let memberGuard = null; // 成员工具权限守卫（main/team/member-guard.js），main.js 经 setMemberGuard 接上
  const resourceAlerted = new Map(); // 提醒类别 → 上次提醒时间（内存按负责人，额度按账号）
  const teams = new Map();
  const replacingNow = new Set(); // replace 防并发：正在换下的成员（只在内存，不落盘）
  const sending = new Set();
  const decisions = new Map(); // 同一负责人审批串行，不阻塞其他团队。
  const alerted = new Map();     // sid → 已就哪一段静默/离线提醒过负责人（同一段只提醒一次）
  const autoRestarted = new Map(); // sid → 上次因投递反复失败自动重启的时间（尝试即记，守 30 分钟冷却防风暴）
  const autoRestartSucceeded = new Map(); // sid → 上次自动重启成功的时间（W5：只有成功的重启才让紧随的消息捎带重发）
  const revival = new Map();     // sid → { at, failures, error }：自动拉起的冷却与失败次数
  const reviving = new Set();
  // 后台拉起全局限流（2026-11-27：重启后每 3 秒的投递巡检把十几个休眠负责人/成员 2 秒内同时拉起，开机很卡）。
  // 同时最多 2 个、两次至少隔 4 秒；被挡下的不记冷却，消息继续排队，下一拍再试。force（重启错峰、手动）不受限。
  const REVIVE_MAX_PARALLEL = 2, REVIVE_GAP_MS = 4000;
  let lastReviveAt = 0;
  let lastWatch = 0;
  let saveSeq = 0; // 落盘临时文件序号：同一进程连续落盘不撞同名 tmp
  // deps.worktreeGitTimeoutMs 只给测试用：真实 git 在闸门并发时一条要 1.5 秒以上，默认实现会静默跳过自检（12-03）。
  const inspectWorktree = deps.inspectWorktree || (worktree => inspectWorktreeGit(worktree, { timeoutMs: deps.worktreeGitTimeoutMs, logger }));
  let timer = null, loaded = false, frozen = false;
  const gateHolds = team => !!bootGate && !bootGate.isOpen() && !alive(team.leadSid);
  const gateBlocks = (team, items) => gateHolds(team) && !(items || []).some(m => !bootGate.isLegacy(m.at));
  const scoring = new Set(); // 正在出成绩单的赛马计划

  const dir = () => path.join(getHubDataDir(), 'teams');
  const fileOf = leadSid => path.join(dir(), leadSid + '.json');
  const safeSid = sid => typeof sid === 'string' && /^[\w-]{4,80}$/.test(sid);
  // 多级负责人树（2026-12-07）：关系只读 team 文件，见 main/team/tree.js。
  const tree = TeamTree.createTree(() => { load(); return teams.values(); });

  function load() {
    if (loaded) return;
    loaded = true;
    let names = [];
    try { names = fs.readdirSync(dir()).filter(n => n.endsWith('.json')); } catch { return; }
    for (const name of names) {
      try {
        const team = JSON.parse(fs.readFileSync(path.join(dir(), name), 'utf8'));
        if (!team || !safeSid(team.leadSid)) continue;
        // Hub 重启时正在送的消息结果不明：保留内容，交给负责人决定是否重发，不自动重发。
        let changed = false;
        for (const m of team.messages || []) if (m.state === 'sending') { m.state = 'unconfirmed'; m.error = 'Hub 重启前可能已送达，请先核对对方会话再决定是否重发'; changed = true; }
        teams.set(team.leadSid, team);
        for (const m of team.members || []) if (!m.everDelivered && (team.messages || []).some(x => x.to === m.memberId && x.state === 'sent' && x.via !== 'not-ai')) { m.everDelivered = true; changed = true; }
        for (const plan of team.plans || []) {
          if (plan.status === 'pending' && plan.autoDeciding) { delete plan.autoDeciding; plan.status = 'failed'; plan.decidedAt = now(); plan.note = '自动批准途中 Hub 重启，未建任何成员；需要的话重新提交'; changed = true; }
          const interrupted = (plan.members || []).filter(m => m.status === 'creating');
          if (!interrupted.length) continue;
          for (const spec of interrupted) {
            spec.status = 'interrupted';
            const member = team.members?.find(m => m.memberId === spec.memberId);
            if (member?.status === 'creating') member.status = 'interrupted';
          }
          enqueue(team, 'hub', LEAD, `计划 ${plan.id} 有 ${interrupted.length} 人没建完（Hub 中途重启），请重新提交这几人的计划：${interrupted.map(m => m.title).join('、')}`, { wake: true });
          changed = true;
        }
        if (changed) save(team);
      } catch (error) { logger.warn?.('[team] 读取失败', name, error.message); }
    }
    for (const t of teams.values()) for (const m of t.members || []) moveSeqMax = Math.max(moveSeqMax, Number(m.moveSeq) || 0);
    try { resolveDoubleParents(); } catch (error) { logger.warn?.('[team] 消解双亲失败', error.message); }
  }
  function save(team) {
    team.updatedAt = now();
    fs.mkdirSync(dir(), { recursive: true });
    const file = fileOf(team.leadSid), tmp = `${file}.${process.pid}.${++saveSeq}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(team, null, 2), 'utf8');
      renameRetry(tmp, file);
    } catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; } // 写一半（如 ENOSPC）也不留 tmp
    sendToRenderer('team:changed', { leadSid: team.leadSid, team: publicView(team) });
    // 名册一落盘就补成员标记（入队、建成、hub 子会话挂上都会走到这里，早于首条任务发送），不等定时同步。
    try { memberGuard?.syncFlags?.({ teams: [team], addOnly: true }); } catch (error) { logger.warn?.('[team] 成员标记同步失败', error.message); }
  }

  function teamOfLead(sid) { load(); return teams.get(sid) || null; }
  // 同一会话在两队都在队（旧版数据、或移动落盘一半时 Hub 崩溃）：以最近一次挂接（joinedAt）为现任上级，与 main/team/tree.js 同口径。
  // 现任上级的判据（复审 r2 #1）：每次挂接写一个全局单调递增的 moveSeq，大的为准；旧数据没有 moveSeq 的按 0，再比挂接时间。
  const joinedOf = m => Number(m.joinedAt) || Number(m.recalledAt) || Number(m.queuedAt) || 0;
  const newer = (a, b) => (Number(a.moveSeq) || 0) - (Number(b.moveSeq) || 0) || joinedOf(a) - joinedOf(b);
  let moveSeqMax = 0;
  const nextMoveSeq = () => { load(); return ++moveSeqMax; };
  function teamOfMember(sid) {
    load();
    let best = null;
    for (const team of teams.values()) {
      const member = (team.members || []).find(m => m.sid === sid && m.status !== 'dismissed');
      if (member && (!best || newer(member, best.member) > 0)) best = { team, member };
    }
    return best;
  }
  // 重新加载时消解「一个会话同时在两队在队」：保留最近挂接的那队，其余记为已移走（落盘），树里不出现双亲。
  function resolveDoubleParents() {
    const seen = new Map();
    for (const team of teams.values()) for (const m of team.members || [])
      if (m.sid && TeamTree.isLive(m)) { if (!seen.has(m.sid)) seen.set(m.sid, []); seen.get(m.sid).push({ team, m }); }
    for (const [sid, list] of seen) {
      if (list.length < 2) continue;
      list.sort((x, y) => newer(y.m, x.m));
      const keep = list[0];
      for (const { team, m } of list.slice(1)) {
        detachRecord(team, m, { reason: 'moved', toSid: keep.team.leadSid });
        logger.warn?.('[team] 会话同时在两队，按最近挂接保留', sid, '→', keep.team.leadSid);
        save(team);
      }
    }
  }
  function memberBySid(team, sid) {
    if (sid === team.leadSid) return { memberId: LEAD, sid, role: '负责人' };
    return (team.members || []).find(m => m.sid === sid) || null;
  }
  function memberById(team, id) {
    if (id === LEAD) return { memberId: LEAD, sid: team.leadSid, role: '负责人' };
    return (team.members || []).find(m => m.memberId === id && m.sid && m.status === 'active') || null;
  }
  const lockOf = (team, to) => { const sid = memberById(team, to)?.sid; return sid ? 'sid:' + sid : team.leadSid + ':' + to; };
  // 发件方身份（2026-12-07 多级树）：中层既是自己队的负责人、又是上级队的成员。
  // --to lead 指「我的上级」（走上级队，我是成员）；--to mN 指「我的成员」（走本队，我是负责人）。不是中层时与旧口径相同。
  function callerCtx(callerSid, toId = null) {
    const own = teamOfLead(callerSid), up = teamOfMember(callerSid);
    if (own && up && toId === LEAD) return up;
    return own ? { team: own, member: { memberId: LEAD, sid: callerSid } } : up;
  }
  // 查消息类动作（read / cancel）：本队、上级队都可能有，按「本队 → 上级队」顺序找。
  function callerCtxs(callerSid) {
    const own = teamOfLead(callerSid), up = teamOfMember(callerSid);
    return [own ? { team: own, member: { memberId: LEAD, sid: callerSid } } : null, up].filter(Boolean);
  }
  // 离队休眠的成员：suspendSession 会把会话移出运行表，getSession 查不到；侧栏登记（可叫回）的从持久记录取。
  // 2026-11-22 实测：交付后休眠的成员一律报「会话已被关闭」，叫回原作者从没成功过。
  function recallableSession(sid) {
    const live = sessionManager.getSession(sid);
    if (live) return live;
    try { return (typeof persistedSession === 'function' && persistedSession(sid)) || null; } catch { return null; }
  }
  function sessionState(sid) {
    const s = sessionManager.getSession(sid);
    if (!s) return 'missing';
    if (s.status === 'dormant') return 'dormant';
    return isBusy(sid, s) ? 'running' : 'idle';
  }
  // 只给 status 展示用：出错的成员如实报「error」，投递等逻辑仍用 sessionState
  //（2026-11-23：Antigravity 被判地区不支持时 status 一直显示 idle，负责人以为它在正常干活）。
  function runtimeIssue(sid) {
    const s = sessionManager.getSession(sid);
    try { return s ? require('../../core/session-runtime-issue').sessionRuntimeIssue(s) : null; } catch { return null; }
  }
  function displayState(sid) {
    const base = sessionState(sid);
    return base === 'idle' && runtimeIssue(sid) ? 'error' : base;
  }
  function isBusy(sid, s) {
    if (s.runtimeBackend) {
      if (s.status !== 'running') return false;
      // 2026-12-02（负责人 #242，生产样本 db94d0d8 压了 38 分钟）：只看前台回合。前台已答完、只剩委派类后台任务
      //（子 Agent / 工作流 / 后台命令）时引擎把 state 记成 running，但 Claude 结构化本就接受排队输入——照常投递。
      // 判据用引擎快照的 background（前台无回合、无进行中的插话、无待批请求、只剩会叫醒它的后台任务时才有值）。
      const rt = s.nativeRuntime || {};
      const foregroundIdle = s.runtimeBackend !== 'agy-acp' && !!rt.background
        && !(Array.isArray(rt.requests) && rt.requests.length);
      return !foregroundIdle;
    }
    if (!sessionManager.isAgentTurnActive(sid)) return false;
    // 从没收到过终端输出时，以本轮开工时刻起算；两样都没有就是证据不足，按空闲投递
    // （2026-11-05 修：此前 !last 直接判忙，开工标记残留时会一直压着消息）。
    const last = lastOutputAt(sid);
    if (typeof sessionManager.getAgentTurnStartedAt !== 'function') return !last || now() - last < QUIET_MS;
    const evidenceAt = Math.max(last, Number(sessionManager.getAgentTurnStartedAt(sid)) || 0);
    return evidenceAt > 0 && now() - evidenceAt < QUIET_MS;
  }

  // ---- 同时干活的名额 ----
  function maxWorking() {
    const configured = Number(getConfig()?.team?.maxWorkingMembers);
    return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : MAX_WORKING_MEMBERS;
  }
  // 占名额：正在建，或在队、会话醒着、还没交付。交付了就让出名额（负责人收到后再离队休眠）；休眠的不占。
  function occupies(m) {
    if (m.manual) return false;
    if (m.status === 'creating') return true;
    if (m.status !== 'active' || !m.sid || m.deliveredAt) return false;
    const state = sessionState(m.sid);
    return state === 'running' || state === 'idle';
  }
  function maxWorkingTotal() {
    const configured = Number(getConfig()?.team?.maxWorkingTotal);
    return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : Math.max(MAX_WORKING_TOTAL, maxWorking());
  }
  function maxMembers() {
    const configured = Number(getConfig()?.team?.maxMembers);
    return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : MAX_MEMBERS;
  }
  // 资源软提醒：只告诉负责人，不拦、不排队。内存按全机，额度按这位成员用的账号。
  function resourceStatus(kind, account, model = '', invCache = null) {
    const out = {};
    try {
      const { free, total } = memInfo() || {};
      if (free > 0 && total > 0) {
        out.memory = { freeGB: Math.round(free / 1024 ** 3 * 10) / 10, totalGB: Math.round(total / 1024 ** 3),
          low: free < LOW_MEM_FREE_BYTES || free / total < LOW_MEM_FREE_RATIO };
      }
    } catch {}
    try {
      if (account && ACCOUNT_KINDS.includes(kind)) {
        const inv = invCache || listAccounts() || {};
        const row = (inv[kind]?.rows || (kind === 'claude' ? inv.rows : []) || []).find(r => r.id === account);
        const isThirdParty = kind === 'gemini' && /^(?:claude|gpt)/i.test(String(model || '').trim());
        const s5 = isThirdParty && row?.thirdPartySpare5h !== undefined ? row.thirdPartySpare5h : row?.spare5h;
        const s7 = isThirdParty && row?.thirdPartySpare7d !== undefined ? row.thirdPartySpare7d : row?.spare7d;
        if (row) out.quota = { account, label: row.label || account, spare5h: s5 ?? null, spare7d: s7 ?? null,
          low: (s5 != null && s5 < LOW_QUOTA_5H) || (s7 != null && s7 < LOW_QUOTA_7D),
          // 干活中巡检用更早的门限（5h <20%）；读数过期也报，但写明是旧读数（12-05：原先过期不报，48 小时撞墙 56 次只提醒 1 次）。
          watchLow: (s5 != null && s5 < WATCH_QUOTA_5H) || (s7 != null && s7 < LOW_QUOTA_7D),
          stale: !!row.stale, readAt: Number(row.readAt) || null };
      }
    } catch {}
    return out;
  }
  const quotaText = (member, q) => {
    const pct = v => v == null ? '未知' : Math.round(v) + '%';
    const age = q.stale ? (q.readAt ? `（${Math.round((now() - q.readAt) / 60000)} 分钟前的旧读数，实际可能已变）` : '（旧读数，实际可能已变）') : '';
    return `${member.memberId} 用的账号 ${q.label} 5 小时余量 ${pct(q.spare5h)}、7 天余量 ${pct(q.spare7d)}${age}`;
  };
  function resourceNotice(team, member) {
    const st = resourceStatus(member.kind, member.account, member.model), t = now(), parts = [];
    const due = key => { const last = resourceAlerted.get(key); if (last != null && t - last < RESOURCE_ALERT_COOLDOWN_MS) return false; resourceAlerted.set(key, t); return true; };
    if (st.memory?.low && due('mem:' + team.leadSid)) parts.push(`内存告急：本机只剩 ${st.memory.freeGB} GB 可用（共 ${st.memory.totalGB} GB），全机有 ${workingTotal()} 个成员在干活（每个 CLI 成员约占 0.3–0.5 GB）`);
    // 额度与巡检共用一份记录（复审 r2 P2）：同一负责人同一号 60 分钟内或读数没更新都不再报；额度提醒是旁听留言（passive）。
    const quotaDue = st.quota?.low && quotaFresh(team, member.kind, st.quota, t);
    if (quotaDue) parts.push('额度告急：' + quotaText(member, st.quota));
    const onlyQuota = quotaDue && parts.length === 1;
    if (parts.length) enqueue(team, 'hub', LEAD, `【资源提醒，不拦人】${parts.join('；')}。建议让已交付或闲着的成员 dismiss，新成员换余量多的账号（accounts 查看）。`, onlyQuota ? { wake: false, passive: true } : { wake: false });
  }
  const workingIn = team => (team.members || []).filter(occupies);
  // 干活中额度巡检（2026-12-05）：原先只在成员入组时查一次；现在每 5 分钟看一遍在干活成员当前所用的号（换号后按新号），
  // 5h 余量 <20% 或 7d <10% 就给负责人留旁听留言（passive：不叫醒、不拉起休眠负责人，随下一批正式消息送达）。
  // 同一负责人同一号：读数没更新不重复报；读数更新了仍低，60 分钟后再报一次。读不到读数不报。
  const quotaAlerted = new Map();
  const quotaKey = (team, kind, q) => team.leadSid + ':' + kind + ':' + q.account;
  // 该不该报：60 分钟内报过、或读数（readAt）与上次报的一样，就不报；要报就记下。
  function quotaFresh(team, kind, q, t) {
    const key = quotaKey(team, kind, q), last = quotaAlerted.get(key);
    if (last && (t - last.at < QUOTA_WATCH_COOLDOWN_MS || (q.readAt && last.readAt === q.readAt))) return false;
    quotaAlerted.set(key, { at: t, readAt: q.readAt });
    return true;
  }
  const currentAccount = member => {
    const sess = member.sid ? sessionManager.getSession?.(member.sid) : null;
    const live = sess ? (member.kind === 'codex' ? sess.codexProfile : member.kind === 'gemini' ? sess.antigravityProfile : member.kind === 'claude' ? sess.claudeProfile : '') : '';
    return live || member.account || '';
  };
  let quotaWatchAt = 0;
  function quotaWatch() {
    const t = now();
    if (t - quotaWatchAt < QUOTA_WATCH_MS) return;
    quotaWatchAt = t;
    let inv = null; const watched = new Set();
    for (const team of teams.values()) {
      const lines = [];
      for (const member of workingIn(team)) {
        const account = currentAccount(member);
        if (!account || !ACCOUNT_KINDS.includes(member.kind)) continue;
        inv ||= listAccounts() || {};
        const q = resourceStatus(member.kind, account, member.model, inv).quota;
        if (!q) continue;
        watched.add(quotaKey(team, member.kind, q)); // 仍在巡检的号保留已报读数，离开巡检范围才清（复审 r2 P3）
        if (q.watchLow && quotaFresh(team, member.kind, q, t)) lines.push(quotaText(member, q));
      }
      if (lines.length) enqueue(team, 'hub', LEAD, `【额度预警，不拦人】${lines.join('；')}。撞墙后 Hub 会自动换号续跑；长活可考虑先让成员写好进展再换余量多的号（accounts 查看）。`, { wake: false, passive: true });
    }
    for (const [key, v] of quotaAlerted) if (!watched.has(key) && t - v.at > QUOTA_WATCH_COOLDOWN_MS) quotaAlerted.delete(key);
  }
  function workingTotal() { let n = 0; for (const t of teams.values()) n += workingIn(t).length; return n; }
  function canStart(team) { return workingIn(team).length < maxWorking() && workingTotal() < maxWorkingTotal(); }
  // 别的负责人名下占着名额的成员：名额被占满时要能看出是谁占着（没交付也没活的成员，负责人应 dismiss）。
  function workingElsewhere(team) {
    return [...teams.values()].filter(t => t !== team).map(t => ({
      lead: String(sessionManager.getSession(t.leadSid)?.title || t.leadSid.slice(0, 8)).slice(0, 16),
      members: workingIn(t).map(m => m.memberId),
    })).filter(x => x.members.length);
  }
  function capText(team) {
    const cap = maxWorking(), mine = workingIn(team).map(m => m.memberId), total = workingTotal();
    const others = workingElsewhere(team).map(x => `「${x.lead}」队 ${memberList(x.members)}`);
    return `同时干活的成员每队最多 ${cap} 个、全机最多 ${maxWorkingTotal()} 个（安全阀，正常用不到；本队在干活 ${mine.length} 个${mine.length ? '：' + memberList(mine) : ''}；全机 ${total} 个${others.length ? '，另有 ' + others.join('、') : ''}）`;
  }

  // ---- 球在谁手里（2026-12-06 白等消除 D1）----
  // 派活（ask）：负责人发给该成员的正式消息（非 --note/passive、非抄送），以及 Hub 送的开工任务书；
  // 回报（reply）：该成员发给负责人的任何非抄送消息（普通 send 也算）。两者都按「最近一条」记在成员记录上
  //（lastAsk / lastReply），消息列表会被裁剪，不能只靠它；记录指向的消息被撤回、失败、退回时按现存消息重算。
  const DEAD_STATES = new Set(['cancelled', 'failed', 'returned', 'forwarded']); // forwarded：已转到别的队（复审 r2 #2）
  const isAsk = (x, id) => x.to === id && !x.copy && !x.passive && !x.nudgeKey && (x.from === LEAD || (x.from === 'hub' && x.kickoff && !x.noAsk));
  // 有效回报（R1 P2-4）：交卷，或带结果/问题的消息；被催后只回一句「收到 / 待命」不算，免得 20 分钟后叫醒负责人「待验收」。
  const RESULT_HINT_RE = /结论|结果|完成|做完|做好|改好|修好|搞定|通过|失败|报错|已修|已改|提交|SHA|\b[0-9a-f]{7,40}\b|证据|路径|[A-Za-z]:[\\/]|\.(?:md|log|txt|json|html|png|js|py)\b|卡住|阻塞|[?？]/i;
  const substantive = text => { const t = String(text || '').trim(); return t.length >= 30 || RESULT_HINT_RE.test(t); };
  const isReply = (x, id) => x.from === id && x.to === LEAD && !x.copy && (x.deliver || substantive(x.text));
  function trackConvo(team, item) {
    const ask = item.to !== LEAD && isAsk(item, item.to);
    const reply = item.to === LEAD && item.from !== 'hub' && item.from !== LEAD && isReply(item, item.from);
    if (!ask && !reply) return;
    const rec = (team.members || []).find(m => m.memberId === (ask ? item.to : item.from));
    if (!rec) return;
    if (ask) rec.lastAsk = { id: item.id, seq: item.seq, at: item.at };
    else rec.lastReply = { id: item.id, seq: item.seq, at: item.at, ...(item.deliver ? { deliver: true } : {}) };
  }
  function convoPart(team, m, key) {
    const pred = key === 'lastAsk' ? isAsk : isReply;
    const rec = m[key];
    const msgs = team.messages || [];
    const msg = rec && msgs.find(x => x.id === rec.id);
    const view = x => ({ id: x.id, seq: x.seq, at: Number(x.at) || 0, sentAt: Number(x.sentAt) || 0, state: x.state, ...(x.reconcileExpired ? { expired: true } : {}), deliver: !!x.deliver && !(x.state === 'unconfirmed' && x.reconcileExpired) }); // 对账过期的交卷不算已正式交卷（R1 补 B）
    if (rec && !msg) return { ...rec, state: 'sent', sentAt: Number(rec.sentAt) || 0 }; // 已裁剪的只会是送达过的
    if (msg && !DEAD_STATES.has(msg.state)) return view(msg);
    let last = null;
    for (const x of msgs) if (pred(x, m.memberId) && !DEAD_STATES.has(x.state) && (!last || (Number(x.at) || 0) >= (Number(last.at) || 0))) last = x;
    return last ? view(last) : null;
  }
  // 返回 { ask, reply, askAt, replyAt }：askAt 取送达时刻（还没送到取入队时刻），replyAt 取成员发出时刻。
  // 派活算「已送到」：送达，或送达待核对已过对账期限（R2 P2 取「算作已送达」：过期时负责人已收到「请核对」通知，
  // 球按在成员手里算，兜底照常催成员，不因结果不明永久跳过它）。
  const askDelivered = ask => !!ask && (ask.state === 'sent' || (ask.state === 'unconfirmed' && !!ask.expired));
  function convo(team, m) {
    const ask = convoPart(team, m, 'lastAsk'), reply = convoPart(team, m, 'lastReply');
    return { ask, reply, askAt: ask ? (ask.sentAt || ask.at) : 0, replyAt: reply ? reply.at : 0 };
  }
  function sessionGone(m) {
    if (!m.sid) return !!m.releasedSid;
    return !recallableSession(m.sid);
  }

  function publicView(team) {
    return {
      leadSid: team.leadSid, createdAt: team.createdAt, updatedAt: team.updatedAt,
      members: (team.members || []).map(m => ({ memberId: m.memberId, sid: m.sid, role: m.role, kind: m.kind, account: m.account || '', title: m.title, status: m.status,
        // 白等消除契约（D1，renderer/session-waits 依赖，字段名不改）：四个字段总是带；0 表示没有。
        ...(() => { const c = convo(team, m); return { lastAskAt: c.askAt, lastReplyAt: c.replyAt, lastReplyDeliver: !!c.reply?.deliver,
          ...(c.ask?.seq ? { lastAskSeq: c.ask.seq } : {}), ...(c.reply?.seq ? { lastReplySeq: c.reply.seq } : {}) }; })(),
        sessionGone: m.status === 'dismissed' ? false : sessionGone(m), viaHub: m.via === 'hub',
        // 没有任何派活记录（手动加入没带任务等，R1 P2-7）：D 不催它，C 不把它显示成「还没回报」。
        noAsk: !convoPart(team, m, 'lastAsk'),
        ...(m.manual ? { manual: true } : {}),
        ...(m.model ? {model:m.model} : {}), ...(m.access === 'read' ? { access: 'read' } : {}), ...(m.dismissReason ? { dismissReason: m.dismissReason } : {}), ...(m.deliveredAt ? { delivered: true } : {}),
        // 入队 / 交付 / 离队时间（W5）：health-wiring leadOfMember 多历史队按成员自己的离队时间挑最近一队。有值才带。
        ...(m.joinedAt ? { joinedAt: m.joinedAt } : {}), ...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}), ...(m.dismissedAt ? { dismissedAt: m.dismissedAt } : {}) })),
      plans: (team.plans || []).map(p => ({ id: p.id, status: p.status === 'pending' && p.autoDeciding ? 'deciding' : p.status, goal: p.goal, members: p.members, submittedAt: p.submittedAt, decidedAt: p.decidedAt || 0, note: p.note || '' })),
      grants: (team.grants || []).slice(),
      ...(team.registered ? { registered: true } : {}), ...(team.project ? { project: team.project } : {}), ...(team.goal ? { goal: team.goal } : {}),
    };
  }
  function listTeams() { load(); return [...teams.values()].map(publicView); }
  // 只查「谁是谁的负责人」用的轻量名册（2026-12-07 主进程卡死修复）：publicView 每个成员要扫整队消息、查 2496 个侧栏会话，
  // 一次 listTeams 约 10 毫秒；作业黑板曾对 3000 多条作业逐条调用，单次刷新卡主进程 30–70 秒。这里只给负责人反查要的字段。
  function listRosters() {
    load();
    return [...teams.values()].map(team => ({ leadSid: team.leadSid, createdAt: team.createdAt, updatedAt: team.updatedAt,
      members: (team.members || []).map(m => ({ memberId: m.memberId, sid: m.sid, status: m.status, role: m.role,
        ...(m.joinedAt ? { joinedAt: m.joinedAt } : {}), ...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}),
        ...(m.dismissedAt ? { dismissedAt: m.dismissedAt } : {}) })) }));
  }

  // ---- 计划 ----
  function rejectTuning(raw) {
    const fields = (company ? ['effort', 'codexSpeedTier', 'fastMode', 'speed'] : ['codexSpeedTier', 'fastMode', 'speed'])
      .filter(key => Object.hasOwn(raw || {}, key));
    if (company && fields.length) throw Error(`公司组队计划只支持选择账号和模型，不能指定 ${fields.join(' / ')}`);
    if (fields.length) throw Error(`成员速度档与快速模式统一使用 Hub 默认配置，计划不能指定 ${fields.join(' / ')}；模型和思考深度可以写 model / effort`);
  }
  const accountRows = (kind, accounts) => accounts?.[kind]?.rows || (kind === 'claude' ? accounts?.rows : []) || [];
  // 账号可写 id、看板标签或「账号2」这样的口头叫法；唯一命中才用。
  function resolveAccount(kind, account, index, accounts) {
    if (account && !ACCOUNT_KINDS.includes(kind)) throw Error(`第 ${index + 1} 人的 ${AI_KINDS.getKindLabel(kind)}（${kind}）不能点名订阅账号：组队里只有 claude / codex / gemini 可以写 account，这个后端沿用 Hub 新建会话的默认配置；把 account 删掉再提交`);
    if (!account) return account;
    const rows = accountRows(kind, accounts);
    if (!rows.length) return account;
    try { return require('../../core/hub-assistant/dispatch').findAccount(rows, account).id; }
    catch (error) { throw Error(`第 ${index + 1} 人的 ${kind} 账号：${error.message}`); }
  }
  function validateAccount(kind, account, index, accounts) {
    const rows = accountRows(kind, accounts);
    if (account && ACCOUNT_KINDS.includes(kind) && !rows.some(row => row.id === account))
      throw Error(`第 ${index + 1} 人的 ${kind} 账号 ${account} 不在 Hub 账号列表里，先用 accounts 查看`);
  }
  // 点名模型：Antigravity 只读 CLI 已缓存的清单，审批前校验不启动 CLI。
  function namedModel(kind, raw, index) {
    const model = String(raw?.model || '').trim(), effort = String(raw?.effort || '').trim();
    if (!model && !effort) return {};
    if (kind === 'gemini') {
      if (model && !/^[A-Za-z0-9][\w.-]{0,79}$/.test(model)) throw Error(`第 ${index + 1} 人的 Antigravity 模型名称无效`);
      const ids = model ? require('../../core/antigravity-model-catalog').cachedModelIds() : null;
      if (ids?.length && !ids.includes(model))
        throw Error(`第 ${index + 1} 人的 Antigravity 模型 ${model} 不在可用清单中。可用模型：${ids.join(' / ')}`);
      const efforts = ['low', 'medium', 'high', 'xhigh', 'max']; // 与 core/antigravity-config.js launchArgs 同一张表
      if (effort && !efforts.includes(effort)) throw Error(`第 ${index + 1} 人的 Antigravity 思考深度只能是 ${efforts.join(' / ')}`);
      return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    }
    // 千问、智谱、Kimi、DeepSeek 等按 Hub 模型表校验（与 hub models、前台新建同一套），不静默丢掉点名。
    if (kind === 'powershell') return {};
    const defaults = creationDefaults(kind, getConfig());
    try {
      const picked = require('../../core/hub-assistant/profiles').pick(kind, { model: model || undefined, effort: effort || undefined }, defaults);
      // 只点名模型时也带上 pick 归一后的深度：Hub 默认深度未必被新模型支持（Codex 审查 P2）。
      return { ...(model ? { model: picked.model } : {}), ...((effort || model) && picked.effort ? { effort: picked.effort } : {}) };
    } catch (error) { throw Error(`第 ${index + 1} 人：${error.message}`); }
  }
  function normalizePlan(args, team) {
    rejectTuning(args);
    const goal = String(args.goal || '').trim();
    const list = Array.isArray(args.members) ? args.members : [];
    if (!goal) throw Error('计划要写 goal：这批人一起要完成什么');
    if (!list.length) throw Error('计划至少招 1 人：members 是数组，每项写 role、task，可选 kind、account、cwd、title');
    // 赛马计划：race:true + 计划级 task，所有参赛者做同一道题；成员只需写 kind（可选 account、cwd、title）。
    const race = args.race === true, raceTask = String(args.task || '').trim();
    if (race && !raceTask) throw Error('赛马计划要写 task：所有参赛者做的同一道题（长的写任务书路径）');
    if (race && list.length < 2) throw Error('赛马至少 2 位参赛者');
    const active = occupiedSlots(team);
    if (active + list.length > maxMembers()) throw Error(`每位负责人最多 ${maxMembers()} 名成员（安全阀；现有 ${active} 名，已交付不再用的先 dismiss）`);
    const accountList=listAccounts();
    return { goal, ...(race ? { race: true, task: raceTask } : {}), members: list.map((raw, i) => {
      rejectTuning(raw);
      const kind = AI_KINDS.resolveKindAlias(raw?.kind || (company ? 'codeagent' : 'claude'));
      const role = String(raw?.role || (race ? `赛马参赛（${kind}）` : '')).trim(), task = String(raw?.task || (race ? raceTask : '')).trim();
      if (!role || !task) throw Error(`第 ${i + 1} 人要写 role（分工）和 task（开工任务，可写任务书路径）`);
      if (!company && kind === 'codeagent') throw Error(`第 ${i + 1} 人的 kind=codeagent 这个版本不提供；请从 ${allowedKinds.join(' / ')} 里选，antigravity / agy 等同 gemini`);
      if (!allowedKinds.includes(kind) || (!company && kind !== 'powershell' && !require('../../core/distribution').kindAllowed(kind)))
        throw Error(`第 ${i + 1} 人的 kind「${kind}」不可用；可选：${allowedKinds.join(' / ')}${company ? '' : '（antigravity / agy 等同 gemini）'}`);
      let account = String(raw?.account || (company ? accountList.recommendedId : '') || '').trim();
      let leadAccount = '';
      if (!company && account && ACCOUNT_KINDS.includes(kind) && raw?.userNamed !== true) { leadAccount = account; account = ''; }
      if (!company) { account = resolveAccount(kind, account, i, accountList); validateAccount(kind, account, i, accountList); }
      const named = company ? {} : namedModel(kind, raw, i);
      let model='';
      if(company) {
        const row=(accountList.rows || []).find(a=>a.id===account);
        if(!row || !row.usable)throw Error(`第 ${i+1} 人的号池账号不可用，请用 accounts 查看并选择可用账号`);
        model=String(raw?.model || '').trim();
        if(model&&!require('../../core/codeagent-models').isSafeModelId(model))throw Error(`第 ${i+1} 人的模型名称无效`);
        if(model&&row.modelsAuthoritative&&!row.models.some(m=>m.toLowerCase()===model.toLowerCase()))throw Error(`第 ${i+1} 人的账号没有 ${model} 权限，请从该账号的 models 清单选择`);
        if(model)model=row.models.find(m=>m.toLowerCase()===model.toLowerCase()) || model;
      }
      const cwd = String(raw?.cwd || '').trim();
      if (cwd && !fs.existsSync(cwd)) throw Error(`第 ${i + 1} 人的工作目录不存在：${cwd}`);
      // 成员工具权限轻量版（2026-11-23）：审查类任务可声明 access:"read"（只读）；默认 write 即现状。
      const access = raw?.access == null || raw.access === '' ? 'write' : String(raw.access).trim().toLowerCase();
      if (access !== 'read' && access !== 'write') throw Error(`第 ${i + 1} 人的 access 只能写 read 或 write`);
      return { role, task, kind, account, cwd, title: String(raw?.title || role).trim().slice(0, 40), ...(company ? {model} : named), ...(raw?.fresh === true ? { fresh: true } : {}), ...(raw?.userNamed === true && account ? { userNamed: true } : {}), ...(leadAccount ? { leadAccount } : {}), ...(access === 'read' ? { access } : {}), ...(raw?.worktree === false ? { worktree: false } : {}) };
    }) };
  }
  // 招人前的身份与层数关（propose 与开工说明共用，2026-12-08 审查 c3 #5）：只读、不落盘、不扣名额，不通过就抛出与 propose 相同的报错。
  function recruitGate(callerSid) {
    const membership=teamOfMember(callerSid);
    const frontGrant=!company&&deps.taskGroups?.authorityFor(callerSid);
    const parent=membership&&frontGrant?membership:null;
    const midRecruit=membership&&!parent?membership:null;
    const leadSid=parent?parent.team.leadSid:callerSid;
    lineageGuard?.checkDepth(leadSid); // hub 护栏：层数按树（含 config hubCli.maxDepth 调小）
    depthGuard(leadSid, '招人'); // 不论有没有接 hub 护栏，都按树复核一次
    return { frontGrant, parent, midRecruit, leadSid };
  }
  // internal 只给 Hub 内部调用（replace）用，计划 JSON 里写什么都进不来（复审 P2：_avoidAccounts 可被伪造）。
  async function propose(callerSid, args, internal = {}) {
    if(company&&!/^codeagent(?:-resume)?$/.test(sessionManager.getSession(callerSid)?.kind || ''))throw Error('公司组队请从 CodeAgent 会话提交计划');
    // 层数按树实时算：已在最底层就不能再招，第一个 await 之前就拒绝，不建计划。
    const { frontGrant, parent, midRecruit, leadSid } = recruitGate(callerSid);
    let team = parent?.team || teamOfLead(callerSid);
    const plan = normalizePlan(args, team);
    // 去重先于叫回，按成员逐个判（Codex 复审 11-23）：同一提交人 10 分钟内交过内容完全相同的成员，
    // 那位还在队（排队、创建中、在干活）就不重复招；已交付离队的走下面原有的叫回判定；建失败或中断的照常重招。
    const dedupe = internal.replacing ? { hits: [] } : matchDuplicates(team, plan, callerSid, leadSid);
    if (dedupe.whole) return duplicateOutcome(team, dedupe.whole);
    const duplicates = dedupe.hits.map(h => ({ title: h.spec.title, memberId: h.spec.memberId, planId: h.plan.id }));
    if (duplicates.length && duplicates.length === plan.members.length)
      return { ok: true, status: 'duplicate', duplicate: true, duplicates, note: `10 分钟内你已提交过这些成员，他们都还在队，这次没有重复招人：${duplicates.map(d => `${d.memberId}（${d.title}）`).join('、')}。要再加人就改 title 或 task 后重交；用 status 看全队。` };
    if (duplicates.length) plan.members = plan.members.filter((_, i) => !dedupe.hits.some(h => h.index === i));
    // 招人前先找熟人（2026-11-19，main/team/recall-match.js）：返工叫回原作者、审查一律新人、岗位很像的提示负责人可叫回。
    const recalled = [], hints = [];
    // 赛马参赛者必须是绑定本计划的新成员：叫回老成员会把它挪出赛马，汇总永远凑不齐（Codex 审查 P1）。
    if (!company && !parent && team && !plan.race && !internal.replacing) {
      const { planRecalls, recallText } = require('./recall-match');
      const leadCwd = sessionManager.getSession(leadSid)?.cwd;
      const sessionInfo = sid => { const s = recallableSession(sid); return s ? { exists: true, cwd: s.cwd, contextPct: s.contextPct, inOtherTeam: !!(teamOfLead(sid) || teamOfMember(sid)) } : null; };
      const keep = [];
      for (const d of planRecalls(plan.members, team, { now: now(), leadCwd, sessionInfo })) {
        const spec = plan.members[d.index];
        if (d.action === 'recall') {
          const rec = team.members.find(m => m.memberId === d.memberId);
          try { send(leadSid, { to: d.memberId, message: recallText(spec, rec) }); recalled.push({ memberId: d.memberId, insteadOf: spec.title, reason: d.reason }); continue; }
          catch (error) { hints.push({ memberId: d.memberId, for: spec.title, reason: `想叫回但没成（${error.message}），已照常新招` }); }
        } else if (d.action === 'hint') hints.push({ memberId: d.memberId, for: spec.title, reason: d.reason });
        keep.push(spec);
      }
      plan.members = keep;
      // 复用账（2026-11-19）：记下每次叫回和提示，scripts/team-reuse-report.js 据此统计「自动叫回几次、提示后照做几次」。
      if (recalled.length || hints.length) {
        team.reuseLog = (team.reuseLog || []).concat({ at: now(), recalled: recalled.map(r => r.memberId), hints: hints.map(h => h.memberId) }).slice(-200);
        save(team);
      }
    }
    const reuse = r => ({ ...r, ...(duplicates.length ? { duplicates, duplicateNote: `这些成员 10 分钟内已招过、还在队，没有重复招：${duplicates.map(d => d.memberId).join('、')}` } : {}), ...(recalled.length ? { recalled } : {}), ...(hints.length ? { hints, hintNote: '这些老成员做过很像的活、上下文还在：要用它就 send --to 编号 叫回（不占新编号）；确实要新人，计划里给那一项加 "fresh": true' } : {}) });
    if (!plan.members.length) {
      // 全部叫回、没有新计划：同样撤回这位提交人此前的待批单，免得旧单之后被批准、重复招人（Codex 复审 2026-11-19）。
      let withdrew = false;
      for (const p of team.plans) if (p.status === 'pending' && (p.submittedBy || leadSid) === callerSid) { p.status = 'withdrawn'; p.decidedAt = now(); p.note = '提交人改为叫回老成员'; withdrew = true; }
      if (withdrew) save(team);
    }
    if (!plan.members.length) return reuse({ ok: true, status: 'recalled', note: `没有新招人：${recalled.map(r => `${r.memberId} 已叫回接「${r.insteadOf}」`).join('；')}。它们的会话和上下文都还在，新任务已发过去。` });
    if (!team) {
      team = { leadSid, createdAt: now(), updatedAt: now(), plans: [], members: [], grants: [], messages: [] };
      teams.set(leadSid, team);
    }
    // 只撤回同一提交人此前的待批单；可信成员补人不顶掉负责人自己尚未批准的计划，两张并存。
    // replace 换人不算「提交新版计划」，不撤回负责人别的待批单（复审 P1）。
    if (!internal.replacing) for (const p of team.plans) if (p.status === 'pending' && (p.submittedBy || leadSid) === callerSid) { p.status = 'withdrawn'; p.decidedAt = now(); p.note = '提交人提交了新版计划'; }
    const byRule = !frontGrant && !company && !parent && (getConfig()?.team?.autoApproveLeads ?? deps.autoApproveLeadsDefault) === true;
    const avoidAccounts = internal.avoidAccounts && typeof internal.avoidAccounts === 'object' ? internal.avoidAccounts : null;
    const item = { id: newId('plan'), status: 'pending', ...plan, ...(avoidAccounts ? { avoidAccounts } : {}), memberKeys: plan.members.map(m => memberKey(plan, m)), submittedAt: now(), submittedBy:callerSid, ...(frontGrant || byRule ? { autoDeciding: true } : {}) };
    team.plans.push(item);
    save(team);
    // 前台代批 / 按规则自动批准（身份来自 Hub 内部登记簿，不读取计划中自称的授权字段）。
    if (frontGrant || byRule) {
      const run = decide({ leadSid, planId: item.id, approve: true, note: frontGrant ? '前台已代批' : '已按用户规则自动批准', autoApproved: true, ...(byRule ? { byRule: true } : {}) });
      autoInflight.set(item.id, run);
      let result;
      try { result = await run; }
      catch (error) { throw autoApproveFailed(team, item, error); }
      finally { autoInflight.delete(item.id); }
      if (midRecruit) recruitCopy(midRecruit, team, item, result);
      return reuse({ ...result, planId: item.id, note: (frontGrant ? '前台已代批' : '已按用户规则自动批准') + '；账号已按挑号规则校验，超出并发上限的成员排队' });
    }
    if (midRecruit) recruitCopy(midRecruit, team, item, null);
    return reuse({ planId: item.id, status: 'pending', note: `计划已提交，等${approver}在 Hub 侧栏（你这个会话那一行的「待批准」）批准。批准前不会建任何会话；批准或驳回的结果会作为一条消息发给你。` });
  }

  // 成员招人（成为中层）时给它的上级留一行抄送（不叫醒，随上级下一批消息送达）：「X 招了 Y：做什么」。
  function recruitCopy(membership, team, plan, result) {
    try {
      const names = (result?.created || []).concat(result?.queued || []).map(id => { const m = team.members.find(x => x.memberId === id); return m ? `${id} ${m.title}` : id; });
      const who = names.length ? names.join('、') : `${plan.members.length} 人（计划待批准）`;
      enqueue(membership.team, 'hub', LEAD, `${membership.member.memberId}（${membership.member.title || ''}）招了 ${who}：${String(plan.goal || '').replace(/\s+/g, ' ').slice(0, 120)}。它现在是中层，这些人挂在它名下。`, { wake: false, passive: true });
    } catch (error) { logger.warn?.('[team] 招人抄送失败', error.message); }
  }
  const autoInflight = new Map(); // planId → 进行中的自动批准（重交同一份计划时等它的结果）
  // 成员去重键：kind / model / effort / account / task / title / cwd / fresh 全同才算同一位（赛马连同题目）。
  function memberKey(plan, m) {
    return JSON.stringify([plan.race ? plan.task || '' : '', m.kind, m.model || '', m.effort || '', m.account || '', m.task, m.title, m.cwd || '', m.fresh === true, m.userNamed === true]);
  }
  // 返回 { whole: 原计划 }（整单与一张近期计划完全相同、且那张还待批或人都在队——回原计划结果，含等它的自动批准），
  // 或 { hits: [{ index, plan, spec }] }（逐个命中、仍在队的成员）。待批单只参与整单匹配：部分去重后提交新版会撤掉旧待批单，人就丢了。
  function matchDuplicates(team, plan, callerSid, leadSid) {
    const recent = (team?.plans || []).filter(p => Array.isArray(p.memberKeys) && (p.submittedBy || leadSid) === callerSid
      && now() - (p.submittedAt || 0) < DEDUPE_MS && ['pending', 'approved'].includes(p.status)).reverse();
    const keys = plan.members.map(m => memberKey(plan, m));
    const inTeam = spec => !['failed', 'interrupted', 'dismissed'].includes(team.members.find(m => m.memberId === spec.memberId)?.status || spec.status);
    const same = p => p.memberKeys.length === keys.length && p.memberKeys.every((k, i) => k === keys[i]);
    const whole = recent.find(p => same(p) && (p.status === 'pending' || p.members.every(inTeam)));
    if (whole) return { whole, hits: [] };
    if (plan.race) return { hits: [] }; // 赛马参赛者要整组绑定同一计划，不拆
    const used = new Set(), hits = [];
    keys.forEach((key, index) => {
      for (const p of recent) {
        if (p.status !== 'approved') continue;
        const j = p.memberKeys.findIndex((k, jj) => k === key && !used.has(p.id + ':' + jj) && p.members[jj] && inTeam(p.members[jj]));
        if (j >= 0) { used.add(p.id + ':' + j); hits.push({ index, plan: p, spec: p.members[j] }); return; }
      }
    });
    return { hits };
  }
  // 重交同一份计划：回原计划的现状，不新建计划、不招人。
  async function duplicateOutcome(team, plan) {
    const head = `10 分钟内你已提交过成员完全相同的计划 ${plan.id}，这次没有重复招人`;
    if (plan.status === 'pending' && autoInflight.has(plan.id)) { try { await autoInflight.get(plan.id); } catch {} }
    if (plan.status === 'failed') throw Error(`${head}；原计划没有批准成功（${plan.note || '原因未知'}），已作废、没建成员。按原因改计划后再交。`);
    if (plan.status === 'pending') return { planId: plan.id, status: 'pending', duplicate: true, note: `${head}；原计划还在等${approver}在侧栏批准，批准结果会作为消息发给你。` };
    const mine = (plan.members || []).map(spec => team.members.find(m => m.memberId === spec.memberId)).filter(Boolean);
    const pick = s => mine.filter(m => m.status === s).map(m => m.memberId);
    return { ok: true, status: plan.status, duplicate: true, planId: plan.id, created: mine.filter(m => !['queued', 'failed'].includes(m.status)).map(m => m.memberId),
      queued: pick('queued'), failed: mine.filter(m => m.status === 'failed').map(m => `${m.title}：${m.error || '原因未知'}`),
      note: `${head}；原计划已批准，成员 ${mine.map(m => `${m.memberId}（${m.status}）`).join('、') || '无'}。要再加人就改计划内容（如 title 或 task）后重交；用 status 看全队。` };
  }
  // 自动批准没成：计划作废（侧栏不出现待批单），错误改写成「原因 + 下一步」交给负责人。
  function autoApproveFailed(team, plan, error) {
    const reason = String(error?.message || error || '原因未知');
    if (plan.status === 'pending') {
      delete plan.autoDeciding; plan.status = 'failed'; plan.decidedAt = now(); plan.note = '自动批准没成：' + reason;
      save(team);
    }
    const next = /账号|风控|额度|号池/.test(reason) ? '用 accounts 查看可用账号，换号（或把 account 留空让 Hub 自动挑号）后重新 propose'
      : /关闭/.test(reason) ? 'Hub 重新开起来后再 propose' : '按原因改计划后重新 propose';
    return Error(`招人计划 ${plan.id} 没有批准成功，已作废，侧栏不会留待批单，也没有建任何成员。原因：${reason}。下一步：${next}。`);
  }
  // 被风控、明确耗尽（余量 ≤0）、点名不存在的照旧拦。返回改过的账号表和要提醒负责人的账号。
  function softenQuotaErrors(accounts) {
    const soft = [], out = { ...(accounts || {}) };
    for (const kind of ACCOUNT_KINDS) {
      const rows = accountRows(kind, accounts);
      if (!rows.length) continue;
      const fixed = rows.map(r => {
        if (kind === 'claude') {
          if (typeof r.excluded === 'string' && r.excluded.startsWith('账号异常')) { soft.push({ kind, id: r.id, label: r.label || r.id, why: r.excluded.replace(/^账号异常：?/, '额度读取失败：') }); return { ...r, excluded: null, usable: true }; }
          if (r.stale && !r.excluded && r.readAt) soft.push({ kind, id: r.id, label: r.label || r.id, why: '额度读数已过期' });
          return r;
        }
        if (r.error && !r.flagged && !r.excluded) { soft.push({ kind, id: r.id, label: r.label || r.id, why: '额度读取失败：' + String(r.error).slice(0, 80) }); return { ...r, error: '' }; }
        return r;
      });
      out[kind] = { ...(accounts?.[kind] || {}), rows: fixed };
      if (kind === 'claude' && accounts?.rows) out.rows = fixed;
    }
    return { accounts: out, soft };
  }

  // 自动挑号一律落到具体账号（Codex 审查 11-23 P1）：前台挑号在「额度全未知」时返回空、由启动回落到 Hub 默认号，
  // 而默认号可能正被风控或已耗尽。这里从排除了风控 / 异常 / 耗尽后的候选里补一个具体账号（默认号可用就用它）；全被排除照旧报错。
  function chooseConcreteAccount(kind, account, accounts, model, ctx = {}) {
    const picked = require('../../core/hub-assistant/dispatch').chooseAccount(kind, account, accounts, model, ctx);
    // 只有 Claude 会在有候选时返回空（Codex 有候选必选一个；Antigravity 只在全部可用时沿用当前号）。
    if (picked.account || kind !== 'claude' || accounts?.backends?.[kind] === 'api') return picked;
    const rows = accountRows(kind, accounts);
    if (!rows.length) return picked;
    // blocked（会员到期、封禁、登录过期）：softenQuotaErrors 清掉「账号异常」后也绝不兜底选回（W5）。
    const pool = rows.filter(r => !(r.excluded || r.blocked || r.flagged || r.error || r.penalty?.suspended || [r.spare5h, r.spare7d].some(v => v != null && v <= 0)));
    if (!pool.length) throw Error(`没有可用的 ${kind} 账号（都被风控、异常、登录过期或额度用完）`);
    const config = getConfig() || {};
    const defaultId = config.claudeSubscriptionProfile;
    // 派活失败降权（2026-11-29）：失败降级与共享等级相加，默认号被降级时也让位。
    const share = r => (Number(r.sharedRank) || 0) + (Number(r.penaltyLevel) || 0);
    const sib = r => Number(ctx?.siblings?.get?.(r.id)) || 0, minSib = Math.min(...pool.map(sib));
    const row = pool.find(r => r.id === defaultId && !share(r) && sib(r) === minSib) || pool.slice().sort((a, b) => share(a) - share(b) || sib(a) - sib(b) || (a.activeSessions || 0) - (b.activeSessions || 0) || String(a.id).localeCompare(String(b.id)))[0];
    return { account: row.id, reason: `${row.label || row.id}：额度未知，从排除风控/耗尽后的账号里选` };
  }

  // 统计在用成员和 hub session new 子会话，Antigravity 也计入同家族负责人。
  function teamSiblings(team, kind, exceptSid = null) {
    const ids = (team?.members || []).filter(m => m.sid && m.sid !== exceptSid && !['dismissed', 'failed'].includes(m.status)).map(m => m.sid);
    // 离队成员的会话即使还开着也不算同组（审查 P2）：谱系里有它，这里按组队名单剔掉。
    const gone = new Set((team?.members || []).filter(m => m.sid && ['dismissed', 'failed'].includes(m.status)).map(m => m.sid));
    try { for (const id of lineageGuard?.childrenOf?.(team?.leadSid) || []) if (id !== exceptSid && !gone.has(id)) ids.push(id); } catch {}
    return require('../../core/account-siblings').siblingAccounts({ leadSid: team?.leadSid, includeLead: /^gemini/.test(String(kind || '')), memberSessionIds: ids, kind, getSession: id => sessionManager.getSession(id) });
  }
  // 换人换号（replace）：自动挑号时避开原账号；避开后没有别的号可选才退回全池。点名账号不受影响。
  function chooseAvoiding(kind, account, accounts, model, avoid, ctx = {}) {
    if (account || !Array.isArray(avoid) || !avoid.length) return chooseConcreteAccount(kind, account, accounts, model, ctx);
    const rows = accountRows(kind, accounts).filter(r => !avoid.includes(r.id));
    if (!rows.length) return chooseConcreteAccount(kind, account, accounts, model, ctx);
    const pool = { ...accounts, [kind]: { ...(accounts?.[kind] || {}), rows }, ...(kind === 'claude' ? { rows } : {}) };
    let picked;
    try { picked = chooseConcreteAccount(kind, null, pool, model, ctx); }
    catch { return chooseConcreteAccount(kind, null, accounts, model, ctx); }
    // 额度全未知时挑号会返回空号、开工时回落到 Hub 默认号，而默认号可能正是要避开的那个（复审 P1）：
    // 这里落到一个具体的、没被拦的其他号。
    if (picked.account) return picked;
    const row = rows.find(r => !(r.excluded || r.blocked || r.flagged || r.error || r.penalty?.suspended));
    return row ? { account: row.id, reason: `${row.label || row.id}：换人换号，避开原账号` } : picked;
  }
  // 正在被 replace 换下的成员不占名额：新人建成后它就离队（满员时也能换人）。
  function occupiedSlots(team) { return (team?.members || []).filter(m => !m.manual && !replacingNow.has(m.sid || m.memberId) && !['dismissed', 'failed', 'interrupted'].includes(m.status)).length; }
  function decide(request) {
    if (frozen) return Promise.reject(Error('Hub 正在关闭'));
    const previous = decisions.get(request.leadSid);
    const result = previous ? previous.catch(() => {}).then(() => decideNow(request)) : decideNow(request);
    decisions.set(request.leadSid, result);
    const clear = () => { if (decisions.get(request.leadSid) === result) decisions.delete(request.leadSid); };
    result.then(clear, clear);
    return result;
  }
  async function decideNow({ leadSid, planId, approve, note = '', edits = null, autoApproved = false, byRule = false }) {
    if (frozen) throw Error('Hub 正在关闭');
    const team = teamOfLead(leadSid);
    const plan = team?.plans.find(p => p.id === planId);
    if (!plan || plan.status !== 'pending') throw Error('这份计划已经处理过或不存在');
    note = String(note || '').trim();
    if (!approve) {
      plan.status = 'rejected'; plan.decidedAt = now(); plan.note = note;
      save(team);
      enqueue(team, 'hub', LEAD, `${approver}驳回了招人计划 ${plan.id}${note ? '：' + note : ''}。按意见修改后可重新提交。`, { wake: true, immediate: true });
      return { ok: true, status: 'rejected' };
    }
    // 代批凭据按实际提交人查（可信成员补人时负责人本身可能未获授权）。
    const grantSid=plan.submittedBy||leadSid;
    let quotaSoftNote = '';
    if(autoApproved&&(company||(!byRule&&!deps.taskGroups?.authorityFor(grantSid))))throw Error('前台代批授权不存在');
    const occupied = occupiedSlots(team);
    if (occupied + plan.members.length > maxMembers()) throw Error(`每位负责人最多 ${maxMembers()} 名成员（安全阀；已有及创建中 ${occupied} 名，本计划 ${plan.members.length} 名），无法批准`);
    // 批准时核对当前账号状态；公司版还允许修改模型，分工和任务保持计划内容。
    if(company) {
      // Revalidate the edited account/model and current pool state before any
      // member is created. A stale approval must not fall back to another kind.
      const members=plan.members.map((m,i)=>({...m,...(typeof edits?.[i]?.account==='string'?{account:edits[i].account}:{}),
        ...(typeof edits?.[i]?.model==='string'?{model:edits[i].model}:{})}));
      plan.members=normalizePlan({...plan,members},team).members;
    } else {
      // 自动批准时额度读取失败/过期只软提醒：照常挑号批准，提醒随结果回给负责人（2026-11-23）。
      const softened = autoApproved ? softenQuotaErrors(listAccounts()) : null;
      const accounts = softened ? softened.accounts : listAccounts();
      const picks = [];
      const planSiblings = {};
      const namedNotes = [];
      const chosenAccounts = plan.members.map((m, i) => {
        const legacy = m.account && m.userNamed !== true && ACCOUNT_KINDS.includes(m.kind) ? m.account : '';
        if (legacy) { m.leadAccount ||= legacy; m.account = ''; }
        const edit = Array.isArray(edits) && typeof edits[i]?.account === 'string' ? edits[i].account.trim() : null;
        const account = resolveAccount(m.kind, edit !== null && !(legacy && edit === legacy) ? edit : m.account, i, accounts);
        validateAccount(m.kind, account, i, accounts);
        m.accountNamed = !!account;
        if (account && !autoApproved && ACCOUNT_KINDS.includes(m.kind)) {
          const named = require('../../core/hub-assistant/dispatch').chooseAccount(m.kind, account, accounts, m.model || creationDefaults(m.kind, getConfig()).model || '');
          if (named?.reason) namedNotes.push(`${m.title}：${named.reason}`); // 12-05：点名回执带余量与重置时间
        }
        if(autoApproved){
          const effectiveModel=m.model||creationDefaults(m.kind,getConfig()).model||'';
          const siblings=planSiblings[m.kind]||(planSiblings[m.kind]=teamSiblings(team,m.kind));
          const picked=chooseAvoiding(m.kind,account,accounts,effectiveModel,plan.avoidAccounts?.[m.kind],{siblings});
          const row=(accounts[m.kind]?.rows||accounts.rows||[]).find(r=>r.id===picked.account);
          if(row){row.activeSessions=(row.activeSessions||0)+1;row.running=(row.running||0)+1;}
          if(picked.account)siblings.set(picked.account,(siblings.get(picked.account)||0)+1);
          picks[i]={id:picked.account||'',label:row?(row.label||row.id):(picked.account||'Hub 当前默认号')};
          if(account&&picked.reason)namedNotes.push(`${m.title}：${picked.reason}`);
          return picked.account||'';
        }
        return account;
      });
      plan.members.forEach((m, i) => { m.account = chosenAccounts[i]; });
      if (namedNotes.length) quotaSoftNote += `【点名账号】${namedNotes.join('；')}。`;
      // 只提醒这次真用到的账号：点名/挑中的那个，或该后端沿用默认号时同后端读不到额度的号。
      const used = (softened?.soft || []).filter(s => plan.members.some(m => m.kind === s.kind && (m.account ? m.account === s.id : true)));
      const ignoredNote = plan.members.map((m, i) => m.leadAccount && !m.account?.length && !picks[i] ? `${m.title}：你写的「${m.leadAccount}」不作数，开工时由 Hub 按额度挑`
        : m.leadAccount && picks[i] && picks[i].id !== m.leadAccount ? `${m.title}：你写的「${m.leadAccount}」不作数，改用 ${picks[i].label}` : '').filter(Boolean);
      if (ignoredNote.length) quotaSoftNote += `【账号】只有用户亲自点名的账号才指定（转述他的点名请在该成员写 "userNamed": true），其余由 Hub 按额度挑：${ignoredNote.join('；')}。`;
      if (used.length) quotaSoftNote += `【资源提醒，不拦人】${[...new Map(used.map(s => [s.kind + ':' + s.id, s])).values()].map(s => `${s.kind} 账号 ${s.label}${s.why}`).join('；')}。已照常批准，余量未知；成员若撞额度会自动换号，也可 accounts 查看后换号。`;
    }
    delete plan.autoDeciding;
    plan.status = 'approved'; plan.decidedAt = now(); plan.note = note;
    if(autoApproved){plan.autoApproved=true;plan.dispatchAuthority=deps.taskGroups?.authorityFor(grantSid)||null;if(byRule)plan.approvedByRule=true;}
    // 首个 await 前预留本计划全部编号，先全部排队落盘；有名额的随即开工，其余等前面的人交付或休眠后自动补上。
    let nextId = Math.max(0, ...team.members.map(m => Number(m.memberId.slice(1)) || 0));
    for (const spec of plan.members) {
      spec.memberId = 'm' + (++nextId); spec.status = 'queued';
      team.members.push({ memberId: spec.memberId, sid: null, role: spec.role, kind: spec.kind,
        account: spec.account, title: spec.title, planId: plan.id, status: 'queued', queuedAt: now(), ...(company || spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}), ...(spec.access === 'read' ? { access: 'read' } : {}) });
    }
    save(team);
    await fillSlots({ announce: false });
    const mine = plan.members.map(spec => team.members.find(m => m.memberId === spec.memberId)).filter(Boolean);
    const created = mine.filter(m => m.status === 'active'), queued = mine.filter(m => m.status === 'queued');
    const failed = mine.filter(m => m.status === 'failed').map(m => `${m.title}：${m.error || '原因未知'}`);
    const roster = created.map(m => `${m.memberId} ${m.title}`).join('、');

    enqueue(team, 'hub', LEAD, `${autoApproved?(plan.approvedByRule?'已按用户规则自动批准':'前台已代批'):approver+'批准了'}招人计划 ${plan.id}${note && !/自动批准|前台已代批/.test(note) ? '（备注：' + note + '）' : ''}。已建成员：${roster || '无'}。` +
      (queued.length ? `排队：${memberList(queued.map(m => m.memberId))}（${capText(team)}；前面有人交付或休眠后 Hub 自动开工，开工任务照常送达）。` : '') +
      (failed.length ? `未建成：${failed.join('；')}。` : '') + '已创建成员的开工任务已排队；用 status 查看全队状态。' + (quotaSoftNote ? quotaSoftNote : ''),
      // 自动批准/前台代批：负责人提交计划时命令已当场返回结果，这条只作记录，随下次叫醒送达；有成员没建成才叫醒。
      // 2026-11-21 统计：11-15 后 226 批「零工具调用 + 无更新」白叫醒里 116 批是这条通知。
      autoApproved && !failed.length ? { wake: false, passive: true } : { wake: true, immediate: true });
    if(autoApproved&&plan.dispatchAuthority)deps.onAutoApproved?.({leadSid,planId:plan.id,goal:plan.goal,groupId:plan.dispatchAuthority.groupId,created:created.length,queued:queued.length,failed:failed.length});
    return { ok: true, status: 'approved', created: created.map(m => m.memberId), queued: queued.map(m => m.memberId), failed, ...(quotaSoftNote ? { resourceNote: quotaSoftNote } : {}) };
  }

  // 建一位成员的会话并排上开工任务。调用前成员已标 creating 并落盘（占名额）。
  async function startMember(team, plan, spec, member) {
    const lead = sessionManager.getSession(team.leadSid);
    let reservation = null;
    try {
      const config = getConfig();
      const effectiveModel = spec.model || (!company ? creationDefaults(spec.kind, config).model : '') || '';
      // 排队期间账号可能耗尽或被风控：开工前再次核对。点名号只在号本身用不了时明确失败；
      // 批准时自动选出的号（accountNamed=false）开工前重新按自动规则挑，不套用点名放行（11-29 审查 P1）。
      const named = spec.accountNamed !== false && !!spec.account;
      const autoPicked = (!company && (plan.autoApproved || named || spec.kind === 'gemini'))
        ? chooseAvoiding(spec.kind, named ? spec.account : null, softenQuotaErrors(listAccounts()).accounts, effectiveModel, plan.avoidAccounts?.[spec.kind], { siblings: teamSiblings(team, spec.kind, member.sid) })
        : null;
      const effectiveAccount = (named ? spec.account : autoPicked?.account || spec.account) || null;
      // 工作目录是 git 仓库主目录时，Hub 替成员建独立 worktree（main/team/member-worktree.js）；建不出来照常开工、开工消息里说明。
      const baseCwd = spec.cwd || lead?.cwd || undefined;
      const worktree = company || spec.kind === 'powershell' || (!deps.prepareWorktree && !MemberWorktree.mayNeedWorktree({ cwd: baseCwd, access: spec.access, enabled: spec.worktree })) ? null : await prepareWorktree({ cwd: baseCwd, memberId: member.memberId, leadSid: team.leadSid, access: spec.access, enabled: spec.worktree, now: now() }).catch(error => ({ error: error.message, repo: baseCwd }));
      if (worktree) { member.worktree = worktree; spec.worktreeInfo = worktree; }
      const opts = { ...(company ? {} : creationDefaults(spec.kind, config)), cwd: worktree?.path || baseCwd, title: spec.title, workspaceLabel: spec.title, openInBackground: true,
        // 后台建、没挂 xterm：不继承光标，否则 ConPTY 卡在 ESC[6n，CLI 不启动（2026-11-07）。
        noInheritCursor: true };
      // 点名模型 / 思考深度覆盖 Hub 默认（Codex 换模型时按新模型重算上下文上限，与前台新建一致）。
      if (!company && (spec.model || spec.effort)) {
        if (spec.kind === 'gemini') { if (spec.model) opts.model = spec.model; if (spec.effort) opts.effort = spec.effort; }
        else {
          // withModel 会按新模型删掉或重算 contextMax 等字段：整体替换，不能 Object.assign 留下旧值（Codex 审查 P2）。
          const merged = require('../../core/hub-assistant/profiles').withModel(spec.kind, opts, { model: spec.model || opts.model, effort: spec.effort || opts.effort });
          for (const key of Object.keys(opts)) if (!Object.hasOwn(merged, key)) delete opts[key];
          Object.assign(opts, merged);
        }
      }
      if (spec.kind === 'gemini' && effectiveAccount) opts.antigravityProfile = effectiveAccount;
      opts.memberGuard = true; // 成员工具权限轻量版：hook 去问 Hub（main/team/member-guard.js）
      if (spec.access === 'read') opts.memberAccess = 'read'; // Codex 起在只读沙箱里（core/session-manager.js）
      if(company) {opts.codeagentAccount='pool';opts.codeagentPoolPick=spec.account;if(spec.model){opts.model=spec.model;opts.codeagentModelPick=true;}}
      // 与 workspace-controller 的普通新建一致：可手动换号；自动换号默认打开（2026-11-16 起）。
      if (spec.kind === 'claude' && config.claudeBackend !== 'api') {
        opts.claudeProfile = effectiveAccount || config.claudeSubscriptionProfile;
        opts.claudeAccountSwitchable = true;
      }
      if (spec.kind === 'codex' && config.codexBackend !== 'api') {
        opts.codexProfile = effectiveAccount || config.codexSubscriptionProfile || 'default';
        opts.codexAccountPinned = true;
        opts.codexAutoSwitch = true;
      }
      // 建会话前同步预留编号、登记谱系（成员层数永久保存，离队后不归零）；层数或 hub 派生负责人的名额超限就不建。
      // 3 级复核（2026-12-07 复审 r1）：建前查一次；建会话要等，回来入队前再查一次（等待期间负责人可能被移到第 3 级）。
      depthGuard(team.leadSid, '建成员');
      reservation = lineageGuard?.reserveMember(team.leadSid) || null;
      if (reservation) opts.id = reservation.id;
      const session = await createSession({ kind: spec.kind, opts });
      if (!session?.id) throw Error('Hub 没返回新会话');
      reservation = null;
      try { depthGuard(team.leadSid, '新成员入队'); }
      catch (error) { error.message += `；新会话 ${session.id.slice(0, 8)} 已建好但没挂进来，作为独立会话留在侧栏`; throw error; }
      const account = company ? spec.account || session.codeagentPoolAccount : (spec.kind === 'codex' ? session.codexProfile : spec.kind === 'gemini' ? session.antigravityProfile : spec.kind === 'claude' ? session.claudeProfile : '') || spec.account;
      Object.assign(member, { sid: session.id, account: account || '', joinedAt: now(), status: 'active', moveSeq: nextMoveSeq() });
      spec.status = 'created'; spec.sid = session.id;
      if(!company&&plan.autoApproved)deps.taskGroups?.inheritMember(plan.submittedBy||team.leadSid,session.id);
      save(team);
      if (spec.kind !== 'powershell') enqueue(team, LEAD, member.memberId, kickoff(team, member, spec, plan), { kickoff: true });
      try { resourceNotice(team, member); } catch {}
      return true;
    } catch (error) {
      // 会话没建出来：退还预留的名额和谱系。
      try { reservation?.release(); } catch {}
      spec.status = 'failed'; spec.error = String(error.message || error);
      member.status = 'failed'; member.error = spec.error;
      save(team);
      return false;
    }
  }
  // 按排队先后补名额：同一负责人、全机都不超过上限。串行执行，避免两轮同时把同一个人建两遍。
  let fillChain = Promise.resolve();
  function fillSlots(opts = {}) {
    const run = fillChain.then(() => fillOnce(opts));
    fillChain = run.catch(error => logger.warn?.('[team] 补名额失败', error.message));
    return run;
  }
  async function fillOnce({ announce = true } = {}) {
    for (const team of [...teams.values()]) {
      const waiting = (team.members || []).filter(m => m.status === 'queued')
        .sort((a, b) => (Number(a.queuedAt) || 0) - (Number(b.queuedAt) || 0) || Number(a.memberId.slice(1)) - Number(b.memberId.slice(1)));
      if (gateHolds(team)) continue;
      for (const member of waiting) {
        if (frozen || !canStart(team)) break;
        if (member.status !== 'queued') continue;
        const plan = (team.plans || []).find(p => p.id === member.planId);
        const spec = plan?.members.find(s => s.memberId === member.memberId);
        if (!spec) { member.status = 'failed'; member.error = '找不到原招人计划'; save(team); continue; }
        member.status = 'creating'; spec.status = 'creating'; save(team);
        const ok = await startMember(team, plan, spec, member);
        if (!announce) continue;
        // 补上名额只是旁听信息，不单独叫醒负责人；没建成要它处理，叫醒。
        if (ok) enqueue(team, 'hub', LEAD, `${member.memberId} ${member.title} 排到名额已开工。`, { wake: false, passive: true });
        else enqueue(team, 'hub', LEAD, `排队的 ${member.memberId}（${member.title}）没能建起来：${member.error}。可重新提交这一人的计划。`);
      }
    }

  }

  function kickoff(team, member, spec, plan) {
    return [
      `【组队开工 · 来自负责人】你是成员 ${member.memberId}，分工：${spec.role}。`,
      `团队目标：${plan.goal}`,
      `你的任务：${spec.task}`,
      '',
      ...MemberWorktree.kickoffLines(member.worktree),
      ...(plan.race ? TeamRace.kickoffLines({ worktreeReady: !!member.worktree?.path }) : []),
      ...guardGuidance(company ? 'codeagent' : spec.kind, spec.access, { company }),
      ...teamRules(spec.kind, member),
    ].join('\n');
  }
  // 成员要更多人手时能不能自己招（v3 三三制）：开工时用 propose 同一道关试一次（2026-12-08 审查 c3 #5），
  // 层数配置（hubCli.maxDepth）、前台代批链按原负责人查，都与真正招人时一致。过得了：代批链是 lead，其余是 self；过不了是 none。
  function recruitScope(member) {
    if (!member?.sid) return 'none';
    try { return recruitGate(member.sid).parent ? 'lead' : 'self'; } catch { return 'none'; }
  }
  function teamRules(kind, member) {
    const cmd = commandPath();
    return [
      '通信规矩：',
      `- 向负责人汇报：\`"${cmd}" send --to lead --message "结论 + 文件路径"\`。默认是留言、不叫醒负责人：攒到它下次醒来一起看，攒满 8 条或最老一条超过 20 分钟时负责人空闲就会收到。卡住、失败、要负责人拍板，或判断变了、影响别人的发现，加 \`--wake\` 叫醒它。`,
      `- 任务做完、交可验收的结果时加 \`--deliver\`：负责人收到并处理完后，Hub 让你离队休眠、腾出名额和内存；要返工负责人直接发消息，Hub 会叫醒你接着干，返工做完同样要再 --deliver。汇报进度、提问、卡住时不加。交卷命令（结果先写进文件，可直接复制）：\`${deliverCmd()}\`。结果只写在自己会话里负责人看不到，一定要 send 给负责人。`,
      `- 消息写结论和证据路径；超过约 ${NOTICE_LIMIT} 字自动保存完整正文，通知提供原文路径。用 read --id <消息编号> 可取原文。`,
      '- 要和其他成员直接交流，先向负责人说明原因，由负责人开放。',
      `- 看全队：\`"${cmd}" status\`。`,
      process.platform === 'win32'
        ? '- 在 PowerShell 里运行时，命令前加 `&`（例：`& "…hub-team.cmd" status`）。'
        : '- 在 macOS shell 直接运行带引号的命令路径；路径与消息里的引号请正确转义，长消息优先 --message-file。',
      `- ${delegationGuidance(company ? 'codeagent' : kind, recruitScope(member), TeamTree.MAX_LEVELS)}`,
      '- 普通告知无需回执；任务、合同变更、阻塞解除确认一次即可。同一提交已审过时引用原结论。',
      '- 收到、开工确认、纯进度、登记名额或磁盘这类事务消息不发。负责人问你的问题，回复第一句先正面回答（是/否/数字），再给依据。',
      '',
      ...RECEIPT_FORMAT,
    ];
  }

  // 启动中心选了负责人（或右键负责人「创建子会话…」）建的会话，直接挂到该负责人名下：不走招人计划、
  function attachMember(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const leadSid = String(args.leadSid || ''), sid = String(args.sessionId || '');
    const lead = safeSid(leadSid) && sessionManager.getSession(leadSid);
    const session = safeSid(sid) && sessionManager.getSession(sid);
    if (!lead) throw Error('负责人会话已不在 Hub 里');
    if (!session) throw Error('子会话不存在');
    if (leadSid === sid) throw Error('不能把负责人加成自己的成员');
    // 多级树（2026-12-07）：不再拦「本身是负责人 / 已是别队成员」，按树规则判断；已在别处的就移过来。
    const bad = attachCheck(leadSid, sid);
    if (bad) throw Error(`不能挂：${bad.reason}`);
    const task = String(args.task || '').trim().slice(0, 4000);
    const title = String(args.title || session.title || '').trim().slice(0, 40) || '子会话';
    const r = linkChild(leadSid, sid, { role: `${approver}手动加入`, title, by: 'ui' });
    const { team, member } = r;
    if (r.already) return { ok: true, already: true, leadSid, memberId: member.memberId, sessionId: sid, team: publicView(team) };
    const ai = member.kind !== 'powershell';
    if (ai) enqueue(team, 'hub', member.memberId, manualKickoff(team, member, task), { kickoff: true, ...(task ? {} : { noAsk: true }) }); // 没带任务的只是入队说明，不算派活
    enqueue(team, 'hub', LEAD, `${approver}手动加了成员 ${member.memberId}（${title}），任务是：${task || `${approver}会在它的会话里直接布置`}。` +
      `它是${approver}自己开的会话，不占同时干活名额；用 send --to ${member.memberId} 和它沟通，它交付后同样会离队休眠。` +
      (member.subLead ? '它自己也是负责人（带着下级），现在是你的中层。' : '') +
      (ai ? '它已收到组队说明（怎么向你汇报、交付）。' : '它是终端会话，不收团队消息。'), { wake: true, immediate: true });
    return { ok: true, leadSid, memberId: member.memberId, sessionId: sid, team: publicView(team), ...(r.moved ? { movedFrom: r.moved } : {}) };
  }
  function manualKickoff(team, member, task) {
    const leadTitle = String(sessionManager.getSession(team.leadSid)?.title || '负责人').slice(0, 40);
    return [
      `【组队说明 · 来自 Hub】${approver}把你手动加入了负责人「${leadTitle}」的团队，你是成员 ${member.memberId}。`,
      task ? `你的任务：${task}` : `${approver}会在本会话里直接给你布置任务；在那之前只回复一句「已入队，等待任务」，不做别的。`,
      '',
      ...teamRules(member.kind, member),
    ].join('\n');
  }
  // 负责人按 11-22 规则用 `hub session new` 开会话，原先只记谱系、不进团队，侧栏就把它们摊在顶层。
  // （负责人自己建的，自己知道），不占同时干活名额（hub 命令有自己的小时名额和层数护栏）。
  // 归属：调用方是负责人 → 挂它名下；调用方是某队成员 → 挂它自己名下、它成为中层（2026-12-07 多级树；它已在最底层时挂到它的上级名下）；
  // 普通会话 → 以它为负责人建一个未登记的项目（与手动加成员相同）；前台的派工本来就各自独立，不挂。
  // 返回 final=true 表示结论已定、不必重试；会话暂时查不到（重启后还没恢复）返回 final=false，由调用方稍后再试。
  function adoptHubChild(args = {}) {
    if (frozen) return { ok: false, reason: 'frozen' };
    load();
    const parent = String(args.parentSid || ''), sid = String(args.sessionId || '');
    if (!safeSid(parent) || !safeSid(sid) || parent === sid) return { ok: false, reason: 'bad-id', final: true };
    for (const t of teams.values()) if ((t.members || []).some(m => m.sid === sid)) return { ok: true, already: true, leadSid: t.leadSid, final: true };
    // 前台不进树：前台派出的会话各自独立顶层。
    if (isFrontSid(parent)) return { ok: false, reason: 'front', final: true };
    const session = recallableSession(sid);
    if (!session) return { ok: false, reason: 'child-missing' };
    if (!recallableSession(parent)) return { ok: false, reason: 'parent-missing' };
    // 多级树（2026-12-07）：成员用 hub 命令建的会话挂在它自己名下（它成为中层）；它已在最底层放不下时，退回挂到它的上级名下。
    let target = parent, bad = tree.checkAttach(parent, sid);
    if (bad?.code === 'depth') {
      const up = tree.parentOf(parent);
      if (up && !tree.checkAttach(up, sid)) { target = up; bad = null; }
    }
    if (bad) return { ok: false, reason: bad.code, final: true };
    const via = teamOfMember(parent)?.member?.memberId || null;
    const title = String(args.title || session.title || '').trim().slice(0, 40) || 'hub 新建会话';
    let r;
    try { r = linkChild(target, sid, { role: via ? `${via} 用 hub 命令建` : '负责人用 hub 命令建', title, kind: args.kind, via: 'hub', by: 'hub' }); }
    catch (error) { return { ok: false, reason: error.code || 'failed', final: true }; }
    // 成员自己建了下级（成为中层）：给它的上级留一行抄送。
    if (target === parent && via) { const up = teamOfMember(parent); if (up) enqueue(up.team, 'hub', LEAD, `${via}（${up.member.title || ''}）用 hub 命令建了 ${r.member.memberId}「${title}」，挂在它名下；它现在是中层。`, { wake: false, passive: true }); }
    return { ok: true, leadSid: target, memberId: r.member.memberId, final: true };
  }
  // 只建一份空团队记录（项目名、目标），没有成员也进负责人名册，出现在所有「选负责人」的地方。
  function registerLead(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const sid = String(args.sessionId || '');
    const session = safeSid(sid) && sessionManager.getSession(sid);
    if (!session) throw Error('会话已不在 Hub 里');
    // 多级树（2026-12-07）：成员也能登记为负责人，登记后它就是中层（仍在原上级队里）。最底层（第 3 级）不能再带下级。
    if (teamOfMember(sid) && !teamOfLead(sid) && tree.depthOf(sid) >= TeamTree.MAX_LEVELS) throw Error(`这个会话在第 ${tree.depthOf(sid)} 级，最多 ${TeamTree.MAX_LEVELS} 级，不能再当负责人；先把它移到更高一级`);
    let front = '';
    try { front = String(deps.frontSessionId?.() || ''); } catch {}
    if (front && front === sid) throw Error('前台本来就是负责人，不用登记');
    const project = String(args.project || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const goal = String(args.goal || '').trim().slice(0, 2000);
    let team = teamOfLead(sid);
    const fresh = !team;
    if (!team) {
      team = { leadSid: sid, createdAt: now(), updatedAt: now(), plans: [], members: [], grants: [], messages: [] };
      teams.set(sid, team);
    }
    team.registered = true; team.registeredAt = team.registeredAt || now();
    if (project) team.project = project;
    if (goal) team.goal = goal;
    save(team);
    // 多级树起席位不再摘下（保留 sid，在队的就是中层），只清待休眠标记。
    for (const t of teams.values()) {
      if (t === team) continue;
      let dirty = false;
      for (const m of t.members || []) if (m.sid === sid && m.suspendPending) { delete m.suspendPending; delete m.suspendError; dirty = true; }
      if (dirty) save(t);
    }
    const ai = !/powershell|terminal/i.test(String(session.kind || ''));
    // quiet：前台派出或收编的会话已经带着任务书（或正在干活），只登记进名册、不再塞就任说明打断它（2026-11-19 前台行为改进）。
    if (ai && !args.quiet) enqueue(team, 'hub', LEAD, leadKickoff(team, fresh), { wake: true, immediate: true, kickoff: true });
    return { ok: true, leadSid: sid, team: publicView(team) };
  }
  function leadKickoff(team, fresh) {
    const name = team.project || String(sessionManager.getSession(team.leadSid)?.title || '').slice(0, 40) || '本项目';
        const skill = skillFile ? `先读组队 skill：${skillFile}（命令、招人计划、汇报与交付规矩都在里面）。` : '组队命令和规矩见 hub-driver skill（hub help 可看全部命令）。';
    return [
      `【负责人登记 · 来自 Hub】${approver}${fresh ? '把你登记为' : '更新了你的'}项目「${name}」的负责人。`,
      team.goal ? `项目目标：${team.goal}` : '',
      skill,
      '要不要招成员、招几个，你按任务需要自己判断：单人能做完就自己做；要并行再提交招人计划。' + approver + '手动建的会话也可能直接挂到你名下，届时你会收到通知。',
      team.goal ? '现在按目标开工。' : `目标还没定：只回复一句「已就任负责人，等待任务」，等${approver}在本会话布置。`,
    ].filter(Boolean).join('\n');
  }
  // 启动中心「负责人」下拉的选项：前台排第一，其余负责人按最近活动排序；会话已不在 Hub 的不列。
  function leadOptions() {
    load();
    const activity = sid => { const s = sessionManager.getSession(sid); return Math.max(lastOutputAt(sid), Number(s?.lastMessageTime) || 0, Number(s?.createdAt) || 0); };
    const activeMembers = sid => (teams.get(sid)?.members || []).filter(m => m.status === 'active').length;
    let front = '';
    try { front = String(deps.frontSessionId?.() || ''); } catch {}
    if (front && !sessionManager.getSession(front)) front = '';
    const row = (sid, isFront) => ({ sid, title: String((!isFront && teams.get(sid)?.project) || sessionManager.getSession(sid)?.title || sid.slice(0, 8)), front: isFront, lastActive: activity(sid), members: activeMembers(sid) });
    const ix = tree.index(); // 一次建好父子索引，逐个查级数不重复扫全部团队
    const leads = [...teams.keys()].filter(sid => sid !== front && sessionManager.getSession(sid) && tree.depthOf(sid, ix) < TeamTree.MAX_LEVELS)
      .map(sid => row(sid, false)).sort((a, b) => b.lastActive - a.lastActive);
    return (front ? [row(front, true)] : []).concat(leads);
  }

  // 挂接 / 移动 / 移到顶层 / 新建负责人统筹所选 / 整棵树一览。界面（team:* IPC）、前台工具、hub tree 命令共用这一份实现；
  const newTeam = leadSid => { const t = { leadSid, createdAt: now(), updatedAt: now(), plans: [], members: [], grants: [], messages: [] }; teams.set(leadSid, t); return t; };
  const nextMemberId = team => 'm' + (Math.max(0, ...(team.members || []).map(m => Number(String(m.memberId).slice(1)) || 0)) + 1);
  const accountOf = s => s?.codexProfile || s?.claudeProfile || s?.antigravityProfile || s?.codeagentPoolAccount || '';
  const shortId = sid => String(sid || '').slice(0, 8);
  function isFrontSid(sid) { let front = ''; try { front = String(deps.frontSessionId?.() || ''); } catch {} return !!front && front === sid; }
  function titleOf(sid) {
    const t = teams.get(sid), s = recallableSession(sid);
    return String(t?.project || s?.title || s?.name || shortId(sid)).replace(/\s+/g, ' ').trim().slice(0, 40);
  }
  // 能不能把 sid 挂到 parentSid 下面：null 表示可以，否则 { code, reason }。
  function attachCheck(parentSid, sid) {
    if (!safeSid(parentSid) || !safeSid(sid)) return { code: 'bad-id', reason: '会话编号无效' };
    if (isFrontSid(parentSid) || isFrontSid(sid)) return { code: 'front', reason: '前台不进负责人树' };
    if (!recallableSession(parentSid)) return { code: 'parent-missing', reason: '目标会话已不在 Hub 里' };
    if (!recallableSession(sid)) return { code: 'missing', reason: '会话不存在或已关闭' };
    return tree.checkAttach(parentSid, sid);
  }
  // 3 级复核：leadSid 名下再挂一级会不会超过 3 级。所有挂人落盘点（招人、建好入队、叫回）写入前都调它。
  function depthGuard(leadSid, what) {
    const d = tree.depthOf(leadSid);
    if (d >= TeamTree.MAX_LEVELS) throw Object.assign(Error(`${what}被拒：你在负责人树第 ${d} 级，最多 ${TeamTree.MAX_LEVELS} 级，下面不能再挂人；需要人手请向上级提`), { code: 'depth' });
  }
  // 自己还有在队成员、排队中的成员或待批的招人计划：中层交付后不离队休眠（规格第 3 节「休眠保护」）。
  function hasLiveChildren(sid) {
    const t = sid ? teamOfLead(sid) : null;
    if (!t) return false;
    return (t.members || []).some(m => ['active', 'queued', 'creating'].includes(m.status)) || (t.plans || []).some(p => p.status === 'pending');
  }
  // 把 sid 挂到 parentSid 名下。已在别的上级名下就移动过来。返回 { team, member, moved, already }。
  // 复审 r1（2026-12-07 Codex）：
  //  - 3 级复核放在这里（所有挂人落盘点共用），调用方之前查过也再查一次：等待期间树可能变了。
  //  - 移动两边一起写、失败回滚：先在内存里撤旧、挂新，先落旧队再落新队；新队落盘失败就把旧队恢复原样再落一次，不出现两边都 active。
  //  - 移动保留成员的全部字段（kind、access、worktree、model、manual…），只换编号与状态；旧数据没写 access 的按原记录推断，推断不出按只读。
  //  - expectParent：调用方开始时看到的上级（null = 顶层）；落盘时上级已变（等待期间被别人移走）就拒绝。
  const MOVE_DROP = ['memberId', 'status', 'joinedAt', 'dismissedAt', 'dismissReason', 'movedTo', 'suspendPending', 'suspendError', 'suspendedAt', 'deliveredAt', 'deliverMsgId', 'deliverSentAt',
    'deliverSeq', 'lastAsk', 'lastReply', 'silentNoteFor', 'silentSkipFor', 'everDelivered', 'recalledAt', 'replacedBy', 'raceDeliveryPath', 'raceDeliveredAt', 'planId', 'queuedAt', 'releasedSid', 'error'];
  function inferAccess(prev, oldTeam, session) {
    if (prev.access === 'read' || prev.access === 'write') return prev.access;
    if (session?.memberAccess === 'read') return 'read';
    const spec = (oldTeam?.plans || []).find(p => p.id === prev.planId)?.members?.find(x => x.memberId === prev.memberId);
    if (spec) return spec.access === 'read' ? 'read' : 'write'; // 计划里不写 access 即可写（normalizePlan 只存 read）
    if (prev.manual && prev.via !== 'hub') return 'write';
    return 'read';
  }
  function linkChild(parentSid, sid, { role, title, kind, via = null, by = 'ui', expectParent } = {}) {
    const prev = teamOfMember(sid);
    const live = prev && TeamTree.isLive(prev.member) ? prev : null;
    if (live && live.team.leadSid === parentSid) return { team: live.team, member: live.member, already: true, moved: null };
    if (expectParent !== undefined && (live?.team.leadSid || null) !== expectParent) throw Object.assign(Error(`等待期间它已被移到别处（现在的上级：${live ? titleOf(live.team.leadSid) : '无，已在顶层'}），这次不挂`), { code: 'changed' });
    const bad = tree.checkAttach(parentSid, sid);
    if (bad) throw Object.assign(Error(bad.reason), { code: bad.code });
    const team = teamOfLead(parentSid) || newTeam(parentSid);
    const session = recallableSession(sid);
    const member = live
      ? { ...Object.fromEntries(Object.entries(live.member).filter(([k]) => !MOVE_DROP.includes(k))), memberId: nextMemberId(team), status: 'active', joinedAt: now(),
        access: inferAccess(live.member, live.team, session), movedFrom: live.team.leadSid, attachedBy: by, ...(role ? { role } : {}), ...(teamOfLead(sid) ? { subLead: true } : {}) }
      : { memberId: nextMemberId(team), sid, role: role || `${approver}挂接`, kind: String(kind || session?.kind || '').replace(/-resume$/, '') || 'claude',
        title: String(title || session?.title || '').trim().slice(0, 40) || '子会话', status: 'active', joinedAt: now(), manual: true,
        account: accountOf(session), attachedBy: by, ...(via ? { via } : {}), ...(session?.memberAccess === 'read' ? { access: 'read' } : {}), ...(teamOfLead(sid) ? { subLead: true } : {}) };
    member.moveSeq = nextMoveSeq();
    if (!live) { team.members.push(member); save(team); return { team, member, moved: null, already: false }; }
    // 复审 r2 #1：先写新队、再撤旧队。新队写失败就当没发生；写完新队后崩溃或旧队写失败，重启时按 moveSeq 自愈（新的为准），不会没有上级。
    const old = live.team, m = live.member;
    team.members.push(member);
    try { save(team); } catch (error) { team.members.splice(team.members.indexOf(member), 1); throw error; }
    detachRecord(old, m, { reason: 'moved', toSid: parentSid });
    try { save(old); } catch (error) { logger.warn?.('[team] 移动后旧队落盘失败，重启时按 moveSeq 自愈', error.message); }
    afterUnlink(old, m, { toSid: parentSid, toTeam: team, toMemberId: member.memberId });
    return { team, member, moved: old.leadSid, already: false };
  }
  // 只改旧队里的成员记录（不落盘）：离队、记下去向、收回互通授权。
  function detachRecord(team, m, { reason, toSid = null }) {
    Object.assign(m, { status: 'dismissed', dismissedAt: now(), dismissReason: reason, ...(toSid ? { movedTo: toSid } : {}) });
    for (const key of ['suspendPending', 'suspendError', 'deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete m[key];
    team.grants = (team.grants || []).filter(g => !g.split(':').includes(m.memberId));
  }
  // 从原上级队摘下后处理排队消息（移动或移到顶层）：不休眠它（它可能还在干活、还带着下级）。
  // 上行（它发给原上级、还在排队）：照常送达，前面加一行注明（只加一次）。
  // 下行（原上级发给它、还在排队）：移动时转到新上级队照常送达（幂等，见 forwardMoved）；移到顶层时退回原上级。
  function unlinkFrom(team, m, { reason, toSid = null, toTeam = null, toMemberId = null }) {
    detachRecord(team, m, { reason, toSid });
    save(team);
    afterUnlink(team, m, { toSid, toTeam, toMemberId });
  }
  function afterUnlink(team, m, { toSid = null, toTeam = null, toMemberId = null }) {
    const label = toSid ? `上级已变更为「${titleOf(toSid)}」` : '已移到顶层、不再有上级';
    for (const x of team.messages || []) {
      if (x.from !== m.memberId || x.to !== LEAD || !['queued', 'sending'].includes(x.state) || x.treeNote) continue;
      x.text = `（${label}，本条是它发往原上级的）\n${x.text}`; x.treeNote = true;
    }
    if (toTeam && toMemberId) forwardMoved(team, m.memberId, toTeam, toMemberId);
    else bounceQueued(team, m.memberId);
    enqueue(team, 'hub', LEAD, toSid ? `${m.memberId}（${m.title}）已移到「${titleOf(toSid)}」下面，不再归你管；它还没送出的消息照常送达。`
      : `${m.memberId}（${m.title}）已移到顶层独立，不再归你管。`, { wake: false, passive: true });
    save(team);
  }
  // 移走的成员还在原队排着的下行消息，转到它现在的上级队（2026-12-07 复审 r1）：
  // 每条按源头编号（fwdOf，多次移动沿用最初那条的编号）去重，重试或多次移动都不重复；留言（leadNote）、不叫醒等标记原样带过去；
  // 发送中被退回（notSent）的消息回到排队后，经 bounceQueued 也走这里，不会两边都没有。
  function forwardMoved(team, memberId, toTeam, toMemberId) {
    const items = (team.messages || []).filter(y => y.to === memberId && y.state === 'queued');
    const oldTitle = titleOf(team.leadSid), label = `上级已变更为「${titleOf(toTeam.leadSid)}」`;
    for (const x of items) {
      if ((x.passive && !x.leadNote) || x.copy) { Object.assign(x, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub', error: `${memberId} 已移走，旁听通知作废` }); continue; }
      const root = x.fwdOf || x.id;
      // 复审 r2 #2：幂等查所有队（不只目的队）；先把副本写进目标队并落盘，再把源消息标 forwarded、记下新编号（watch 顺着追到新编号）。
      let copy = findLiveCopy(root, x);
      if (!copy) {
        const flags = Object.fromEntries(['wake', 'passive', 'leadNote', 'interrupt', 'noAsk', 'bodyPath'].filter(k => x[k] !== undefined).map(k => [k, x[k]]));
        copy = enqueue(toTeam, 'hub', toMemberId, x.treeNote ? x.text : `（${label}，本条来自原上级「${oldTitle}」）\n${x.text}`, { ...flags, fwdOf: root, movedFrom: team.leadSid, treeNote: true });
      }
      Object.assign(x, { state: 'forwarded', forwardedAt: now(), forwardedId: copy.id, forwardedTeam: toTeam.leadSid });
    }
    save(team);
  }
  // 某条消息（按源头编号）在任何队里还活着的转存副本（不含它自己）。
  function findLiveCopy(root, self) {
    for (const t of teams.values()) for (const y of t.messages || [])
      if (y !== self && y.fwdOf === root && !DEAD_STATES.has(y.state)) return y;
    return null;
  }
  // 给子会话的一次性说明（留言，不叫醒，随它下一次被叫醒时送达）。
  function childNote(team, member) {
    if (member.kind === 'powershell') return;
    const cmd = commandPath();
    enqueue(team, 'hub', member.memberId, `【组队说明 · 来自 Hub】你的上级现在是「${titleOf(team.leadSid)}」（你在它队里是 ${member.memberId}）。交付、卡住、请示发给它：` +
      `\`"${cmd}" send --to lead --message "结论 + 文件路径"\`（卡住或要拍板加 --wake）；做完交卷用 \`${deliverCmd()}\`。你自己的成员照旧归你管（send --to m1…）。`, { wake: false, passive: true, noAsk: true });
  }
  // 挂接后请子会话向新上级自述（2026-12-07 回放：只看简报答不出「卡了多久、哪些是临时闸门、现在能先做什么」）。正式消息，会叫醒它。
  function selfReportAsk(team, member) {
    if (member.kind === 'powershell') return;
    enqueue(team, 'hub', member.memberId, [
      `【请向新上级自述 · 来自 Hub】你刚挂到「${titleOf(team.leadSid)}」下面。请用不超过 8 行回复它（\`"${commandPath()}" send --to lead --message-file <文件>\`），写：`,
      '1. 当前任务和做到哪了；',
      '2. 卡了多久、卡在哪（没卡就写没卡）；',
      '3. 现在受哪些闸门或约束限制，是谁定的，是技术前提还是临时管理要求；',
      '4. 不等别人，现在能先做什么；',
      '5. 需要上级定什么。',
      '发完这一条接着做手头的事。',
    ].join('\n'), { selfReport: true });
  }
  // ---- 接管简报 ----
  // 进展卡与最近回复由 hub 服务注入（setBriefer，与 hub session read 同源）；没注入时只给 Hub 自己知道的部分。
  let briefer = null;
  function originalTask(sid) {
    for (const t of teams.values()) {
      const m = (t.members || []).find(x => x.sid === sid || x.releasedSid === sid);
      if (!m) continue;
      const spec = (t.plans || []).find(p => p.id === m.planId)?.members?.find(x => x.memberId === m.memberId);
      if (spec?.task) return spec.task;
      const kick = (t.messages || []).find(x => x.to === m.memberId && x.kickoff && !x.noAsk);
      if (kick) return String(kick.text).replace(/^【[^】]*】[^\n]*\n?/, '');
    }
    return teams.get(sid)?.goal || '';
  }
  function gitBranchOf(cwd) {
    try {
      let gitDir = path.join(cwd, '.git');
      const st = fs.statSync(gitDir);
      if (st.isFile()) { const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, 'utf8')); if (!m) return ''; gitDir = path.resolve(cwd, m[1].trim()); }
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      return head.startsWith('ref: ') ? head.slice(5).replace(/^refs\/heads\//, '') : head.slice(0, 8);
    } catch { return ''; }
  }
  const clip = (text, n) => { const t = String(text || '').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
  function lastActivityOf(sid) {
    const s = recallableSession(sid);
    return Math.max(lastOutputAt(sid) || 0, Number(s?.lastMessageTime) || 0, Number(s?.lastCompletedAt) || 0, Number(s?.updatedAt) || 0);
  }
  // 只截取、不改写（2026-12-07 回放：压缩数字和句子会丢信息）：原文片段照抄，超长截断并给出读原文的命令。
  const cut = (text, n, sid) => { const t = String(text || '').trim(); return t.length > n ? `${t.slice(0, n)}…（已截断，原文 hub session read --id ${shortId(sid)}）` : t; };
  function briefOne(sid, node) {
    const s = recallableSession(sid) || {};
    let extra = null;
    try { extra = typeof briefer === 'function' ? briefer(sid) : null; } catch (error) { logger.warn?.('[team] 接管简报读进展失败', error.message); }
    const cwd = s.cwd || '';
    const branch = cwd ? gitBranchOf(cwd) : '';
    const last = lastActivityOf(sid);
    const lines = [`■ ${titleOf(sid)}（${shortId(sid)}）· ${TreeState.LABELS[node?.state5] || '未知'}${node?.memberId ? ` · 你队里的 ${node.memberId}` : ''}`];
    const task = originalTask(sid) || extra?.task || ''; // hub session new 建出的会话：任务原文记在 hub 谱系里
    lines.push(`最初任务：${task ? cut(task, 800, sid) : '（Hub 没记下，见它的会话卡片）'}`);
    if (extra?.forYou || extra?.status) {
      if (extra.forYou) lines.push(`进展卡·给用户看：\n${cut(extra.forYou, 1000, sid)}`);
      if (extra.status) lines.push(`进展卡·当前位置：\n${cut(extra.status, 800, sid)}`);
    } else lines.push('无进展卡，下面用最近回复代替。');
    const replies = (extra?.replies || []).filter(Boolean).slice(-3);
    if (replies.length) replies.forEach((r, i) => lines.push(`最近回复 ${i + 1}：\n${cut(r, 400, sid)}`));
    else lines.push(extra ? '最近回复：没有实质回复。' : '最近回复：读不到（hub 服务未接入）。');
    lines.push(`目录：${cwd || '未知'}${branch ? `（分支 ${branch}）` : ''}；最后动静：${last ? formatAbsoluteTime(last, now()) : '未知'}`);
    const r = node?.rollup;
    if (r && (r.stuck || r.decision || r.working || r.waiting || r.done)) lines.push(`它的下级：卡住 ${r.stuck}、决策 ${r.decision}、工作 ${r.working}、等待 ${r.waiting}、完结 ${r.done}`);
    return cut(lines.join('\n'), 4000, sid);
  }
  // 刚从别的负责人那里移过来：返回原负责人编号（最近一次移到 parentSid 下的记录）。
  function movedFromOf(sid, parentSid) {
    let best = null;
    for (const t of teams.values()) for (const m of t.members || [])
      if (m.sid === sid && m.dismissReason === 'moved' && m.movedTo === parentSid && (!best || (m.dismissedAt || 0) > best.at)) best = { leadSid: t.leadSid, at: m.dismissedAt || 0 };
    return best?.leadSid || null;
  }
  function teamAppendix(oldLead) {
    let extra = null;
    try { extra = typeof briefer === 'function' ? briefer(oldLead) : null; } catch {}
    const t = teams.get(oldLead);
    const pending = (t?.plans || []).filter(p => p.status === 'pending' && !p.autoDeciding);
    const lines = [];
    if (extra?.forYou) lines.push(`原负责人进展卡·给用户看：\n${cut(extra.forYou, 1200, oldLead)}`);
    if (extra?.status) lines.push(`原负责人进展卡·当前位置：\n${cut(extra.status, 1000, oldLead)}`);
    if (pending.length) lines.push(`原队待${approver}拍板：\n` + pending.map(p => `- 招人计划 ${p.id}（${(p.members || []).length} 人）：${cut(p.goal, 300, oldLead)}`).join('\n'));
    return lines.length ? `【附录 · 原负责人「${titleOf(oldLead)}」（${shortId(oldLead)}）】\n${lines.join('\n')}` : '';
  }
  function briefingText(parentSid, sids, { header = true } = {}) {
    const rows = new Map(teamTree({ rootSid: tree.rootOf(parentSid) }).map(n => [n.sid, n]));
    const parts = sids.map(sid => briefOne(sid, rows.get(sid)));
    const olds = [...new Set(sids.map(sid => movedFromOf(sid, parentSid)).filter(Boolean))];
    const appendix = olds.map(teamAppendix).filter(Boolean);
    const asked = sids.some(sid => recallableSession(sid)?.kind !== 'powershell');
    return [header ? `【接管简报 · 来自 Hub】以下 ${sids.length} 个会话现在挂在你下面，归你统筹。用 \`"${commandPath()}" send --to m编号 --message …\` 给它们派活；它们交付、卡住、请示会发给你。status 看全队编号。` : '',
      asked ? '各子会话的自述（做到哪、卡了多久、受哪些闸门约束及是谁定的、现在能先做什么、要你定什么）会陆续送达。' : '',
      ...parts, ...appendix].filter(Boolean).join('\n\n');
  }
  const sidList = raw => [...new Set((Array.isArray(raw) ? raw : String(raw || '').split(/[,，\s]+/)).map(x => String(x || '').trim()).filter(Boolean))].slice(0, 20);
  // 批量挂接：逐个按当前状态校验，不合法的只拒那几个。
  function attachSessions(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const parentSid = String(args.parentSid || '');
    const sids = sidList(args.sids);
    if (!sids.length) throw Error('sids 至少写一个会话编号');
    const attached = [], moved = [], rejected = [], warnings = [], fresh = [];
    for (const sid of sids) {
      const bad = attachCheck(parentSid, sid);
      if (bad) { rejected.push({ sid, reason: bad.reason, code: bad.code }); continue; }
      // 执行那一刻再校验调用方权限（复审 r1 #4）：allow 由 hub 命令传入，按它此刻的子树判断。
      if (typeof args.allow === 'function' && !args.allow(sid)) { rejected.push({ sid, reason: '不在你的子树里（执行时复核）', code: 'scope' }); continue; }
      let r;
      try { r = linkChild(parentSid, sid, { role: args.role || `${args.by === 'front' ? '前台' : args.by === 'cli' ? '负责人' : approver}挂接`, by: args.by || 'ui',
        ...(args.expect && Object.hasOwn(args.expect, sid) ? { expectParent: args.expect[sid] } : {}) }); }
      catch (error) { rejected.push({ sid, reason: error.message, code: error.code || 'failed' }); continue; }
      attached.push(sid);
      if (r.already) { warnings.push(`${titleOf(sid)} 本来就在它下面`); continue; }
      if (r.moved) moved.push(sid);
      childNote(r.team, r.member);
      selfReportAsk(r.team, r.member);
      fresh.push(sid);
    }
    const team = teamOfLead(parentSid);
    const width = team ? (team.members || []).filter(TeamTree.isLive).length : 0;
    if (width > TeamTree.WIDE_WARN) warnings.push(`「${titleOf(parentSid)}」直属下级已有 ${width} 个（三三制建议不超过 ${TeamTree.WIDE_WARN} 个，可再建一层中层统筹）`);
    if (fresh.length && team && !args.silentParent) enqueue(team, 'hub', LEAD, briefingText(parentSid, fresh), { wake: true, immediate: true });
    return { ok: attached.length > 0, parentSid, attached, moved, rejected, warnings };
  }
  function detachSession(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const sid = String(args.sid || args.sessionId || '');
    if (!safeSid(sid)) throw Error('会话编号无效');
    const up = teamOfMember(sid);
    if (!up || !TeamTree.isLive(up.member)) return { ok: true, sid, already: true, note: '它本来就在顶层' };
    unlinkFrom(up.team, up.member, { reason: 'detached' });
    const own = teamOfLead(sid);
    if (own) enqueue(own, 'hub', LEAD, '【组队说明 · 来自 Hub】你已被移到顶层，不再有上级；你自己的成员照旧归你管。', { wake: false, passive: true });
    return { ok: true, sid, from: up.team.leadSid };
  }
  // 新建一个会话当负责人（同「启动」：Hub 默认配置、按额度挑号），首条任务 = 目标 + 角色说明 + 接管简报，再把所选会话挂到它下面。
  // parentSid（可选）：新负责人自己挂到谁下面（hub 命令由负责人调用时默认挂在调用方下面，成为中层）。id：hub 命令预留的会话编号。
  async function createParent(args = {}) {
    if (frozen) throw Error('Hub 正在关闭');
    const title = String(args.title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const goal = String(args.goal || '').trim().slice(0, 4000);
    const sids = sidList(args.sids);
    if (!title) throw Error('title 写新负责人的标题');
    if (!goal) throw Error('goal 写一句它要统筹完成什么');
    if (!sids.length) throw Error('sids 至少写一个要统筹的会话');
    const kind = AI_KINDS.resolveKindAlias(String(args.kind || (company ? 'codeagent' : 'claude')));
    // 隔离测试实例（CLAUDE_HUB_E2E=1）允许 PowerShell 负责人：不登录 AI 也能走通 hub tree 全流程。
    if (!allowedKinds.includes(kind)) throw Error(`kind「${kind}」不可用；可选：${allowedKinds.filter(k => k !== 'powershell').join(' / ')}`);
    const parentSid = args.parentSid ? String(args.parentSid) : null;
    // 先按「新负责人在第 d 级」预检，全都挂不上就不建会话。
    const depth = parentSid ? tree.depthOf(parentSid) + 1 : 1;
    if (parentSid) {
      if (isFrontSid(parentSid)) throw Error('前台不进负责人树');
      if (!recallableSession(parentSid)) throw Error('上级会话已不在 Hub 里');
      if (depth >= TeamTree.MAX_LEVELS) throw Error(`新负责人会在第 ${depth} 级，下面再挂就超过 ${TeamTree.MAX_LEVELS} 级`);
    }
    const pre = [];
    for (const sid of sids) {
      const why = !safeSid(sid) ? '会话编号无效' : isFrontSid(sid) ? '前台不进负责人树' : !recallableSession(sid) ? '会话不存在或已关闭'
        : parentSid && (sid === parentSid || tree.subtree(sid).has(parentSid)) ? '会成环：上级在它自己的下级里'
          : depth + tree.heightOf(sid) > TeamTree.MAX_LEVELS ? `超过 ${TeamTree.MAX_LEVELS} 级：新负责人在第 ${depth} 级，它连同下级共 ${tree.heightOf(sid)} 级` : '';
      if (why) pre.push({ sid, reason: why });
    }
    if (pre.length === sids.length) return { ok: false, attached: [], moved: [], rejected: pre, warnings: [], note: '所选会话都挂不上，没有新建负责人' };
    const first = recallableSession(sids.find(sid => !pre.some(p => p.sid === sid)));
    // 建会话要等：记下此刻各会话的上级，回来挂接时上级变了（被别人移走）就不接（复审 r1 #4）。
    const expect = Object.fromEntries(sids.filter(sid => !pre.some(p => p.sid === sid)).map(sid => [sid, tree.parentOf(sid)]));
    const config = getConfig() || {};
    const opts = { ...(company || kind === 'powershell' ? {} : creationDefaults(kind, config)), title, workspaceLabel: title, openInBackground: true, noInheritCursor: true };
    const cwd = String(args.cwd || first?.cwd || '');
    if (cwd) opts.cwd = cwd;
    if (args.id) opts.id = String(args.id);
    if (!company && ACCOUNT_KINDS.includes(kind)) {
      let picked = null;
      try { picked = chooseConcreteAccount(kind, null, softenQuotaErrors(listAccounts()).accounts, opts.model || ''); } catch (error) { throw Error(`没有可用账号：${error.message}`); }
      if (kind === 'claude' && config.claudeBackend !== 'api') { opts.claudeProfile = picked?.account || config.claudeSubscriptionProfile; opts.claudeAccountSwitchable = true; }
      if (kind === 'codex' && config.codexBackend !== 'api') { opts.codexProfile = picked?.account || config.codexSubscriptionProfile || 'default'; opts.codexAccountPinned = true; opts.codexAutoSwitch = true; }
      if (kind === 'gemini' && picked?.account) opts.antigravityProfile = picked.account;
    }
    const session = await createSession({ kind, opts });
    if (!session?.id) throw Error('Hub 没返回新会话');
    const leadSid = session.id;
    const team = teamOfLead(leadSid) || newTeam(leadSid);
    Object.assign(team, { registered: true, registeredAt: team.registeredAt || now(), project: title, goal });
    save(team);
    const warnings = [];
    if (parentSid) {
      const bad = typeof args.allow === 'function' && !args.allow(parentSid) ? { reason: '上级已不在你的子树里（执行时复核）' } : attachCheck(parentSid, leadSid);
      if (bad) warnings.push(`新负责人没能挂到上级下面：${bad.reason}`);
      else {
        try {
          const up = linkChild(parentSid, leadSid, { role: '中层负责人', title, by: args.by || 'cli' });
          enqueue(up.team, 'hub', LEAD, `已新建中层负责人 ${up.member.memberId}「${title}」挂在你下面，统筹：${clip(goal.replace(/\s+/g, ' '), 200)}。它交付、请示会发给你。`, { wake: false, passive: true });
        } catch (error) { warnings.push(`新负责人没能挂到上级下面：${error.message}`); }
      }
    }
    const r = attachSessions({ parentSid: leadSid, sids: Object.keys(expect), by: args.by || 'ui', silentParent: true, expect, ...(typeof args.allow === 'function' ? { allow: args.allow } : {}) });
    const kick = [
      `【负责人就任 · 来自 Hub】${approver}新建你来统筹「${title}」。`,
      `目标：${goal}`,
      skillFile ? `组队命令与规矩见 skill：${skillFile}。` : '',
      `你是负责人：下面 ${r.attached.length} 个会话已挂到你名下（编号见 \`"${commandPath()}" status\`），用 send --to m编号 给它们派活、验收它们的交付；不要自己埋头做它们的活。` +
        (parentSid && !warnings.length ? `你自己也有上级「${titleOf(parentSid)}」：进展、请示用 send --to lead，全部完成后用 \`${deliverCmd()}\` 交卷。` : `全部完成后向${approver}汇报。`),
      r.attached.length ? briefingText(leadSid, r.attached, { header: false }) : '',
      '先读接管简报，再给每个下级发下一步安排。',
    ].filter(Boolean).join('\n\n');
    enqueue(team, 'hub', LEAD, kick, { wake: true, immediate: true, kickoff: true });
    return { ok: true, sessionId: leadSid, title, attached: r.attached, moved: r.moved, rejected: pre.concat(r.rejected), warnings: warnings.concat(r.warnings) };
  }
  // ---- 整棵树一览（侧栏、hub tree show、前台 team_tree 共用）----
  // 只列在树上的会话：有在队下级、或登记过且会话开着的负责人，以及他们的全部在队下级。前台不进树。
  function classify(sid) {
    const s = sessionManager.getSession(sid);
    let cls = '';
    if (s) { try { cls = require('../../core/session-sidebar-state').sidebarItemClassification(s, { now: now() }).state; } catch {} }
    // 组队判忙（回合标记 + 近期输出）说它在跑，侧栏分类却还是空闲时，以在跑为准（宁可算工作）。
    if (cls && !(['idle', 'unread', 'dorm'].includes(cls) && sessionState(sid) === 'running')) return cls;
    const st = displayState(sid);
    return st === 'running' ? 'run' : st === 'error' ? 'error' : st === 'idle' ? 'idle' : 'dorm';
  }
  // 卡住只认「回合在跑、没有工具在跑、也不在等你、却 10 分钟没有输出」（界面复审 #43）：
  function stuckReason(sid, d = null, detail = null) {
    try {
      if (['bg', 'timer', 'wait'].includes(detail)) return '';
      if (d && (d.waiting || (d.tools && d.tools.length))) return '';
      if (!sessionManager.isAgentTurnActive?.(sid)) return '';
      const last = lastOutputAt(sid);
      return last && now() - last > STALL_MS ? `运行中却 ${Math.floor((now() - last) / 60000)} 分钟没有输出` : '';
    } catch { return ''; }
  }
  // 等你确认（审批 / 提问）超过 STALL_MS：作为单独原因写给悬停，不改判卡住（决策优先于卡住）。
  function waitNote(sid, d, detail) {
    try {
      if (!(d?.waiting || detail === 'wait')) return '';
      const last = lastOutputAt(sid);
      return last && now() - last > STALL_MS ? `等你确认超过 ${Math.floor((now() - last) / 60000)} 分钟` : '';
    } catch { return ''; }
  }
  function teamTree(args = {}) {
    load();
    const ix = tree.index();
    const front = (() => { try { return String(deps.frontSessionId?.() || ''); } catch { return ''; } })();
    const exists = sid => !!sessionManager.getSession(sid) || !!recallableSession(sid);
    let start = [];
    if (args.rootSid) { const r = String(args.rootSid); if (exists(r)) start = [r]; }
    else for (const [sid, t] of teams) {
      if (sid === front || ix.leadOf.has(sid)) continue;
      if (!((ix.kids.get(sid) || []).length || (t.registered && sessionManager.getSession(sid)))) continue;
      if (exists(sid)) start.push(sid);
    }
    const memberRec = sid => { const up = ix.leadOf.get(sid); return up ? (teams.get(up.leadSid)?.members || []).find(m => m.memberId === up.memberId) : null; };
    // 发给某会话、还在排队的正式消息（任何一队）：算它的待办。
    const pendingFor = new Set();
    for (const tt of teams.values()) for (const x of tt.messages || []) if (x.state === 'queued' && !x.passive) { const sid = memberById(tt, x.to)?.sid; if (sid) pendingFor.add(sid); }
    const out = [];
    const visit = (sid, parentSid, depth, seen) => {
      if (seen.has(sid) || depth > 8) return null;
      seen.add(sid);
      const t = teams.get(sid), rec = memberRec(sid), kidIds = ix.kids.get(sid) || [];
      const node = { sid, parentSid, depth, isLead: kidIds.length > 0 || !!t?.registered, memberId: ix.leadOf.get(sid)?.memberId || null,
        title: titleOf(sid), state5: 'work', rollup: null, oneLine: '', lastActivityAt: lastActivityOf(sid), detail: classify(sid) };
      out.push(node);
      const kids = kidIds.map(k => visit(k, sid, depth + 1, seen)).filter(Boolean);
      const desc = [];
      for (const k of kids) desc.push(k.state5, ...k._desc);
      let act = '', d = null;
      try { d = SessionActivity.describe(sessionManager, sid, now()); act = SessionActivity.activityText(d, now()) || ''; } catch {}
      const stuck = stuckReason(sid, d, node.detail);
      node.waitNote = waitNote(sid, d, node.detail);
      const decision = (t?.plans || []).some(p => p.status === 'pending' && !p.autoDeciding) || !!d?.waiting;
      const childBusy = kids.some(k => k.state5 !== 'done');
      const inflight = (t?.members || []).some(m => ['queued', 'creating'].includes(m.status)) || pendingFor.has(sid);
      node.state5 = TreeState.state5(node.detail, { stuck, decision, childBusy, inflight, delivered: !!rec?.deliveredAt });
      node.rollup = TreeState.rollup(desc);
      node.oneLine = clip(String(stuck || act || (node.isLead && t?.goal ? t.goal : '') || originalTask(sid) || rec?.role || node.title).replace(/\s+/g, ' '), 80);
      node._desc = desc;
      return node;
    };
    const order = start.map(sid => ({ sid, at: lastActivityOf(sid) })).sort((a, b) => b.at - a.at).map(x => x.sid);
    for (const sid of order) visit(sid, args.rootSid ? (ix.leadOf.get(sid)?.leadSid || null) : null, args.rootSid ? tree.depthOf(sid, ix) : 1, new Set());
    return out.map(({ _desc, ...n }) => n);
  }
  function setBriefer(fn) { briefer = typeof fn === 'function' ? fn : null; }

  // ---- 消息 ----
  // 消息短号（2026-11-22）：每队从 1 递增，注入负责人时用 #12 代替 msg-xxxx-xxxxxx 长编号，read --id #12 也能取原文。
  function nextSeq(team) { team.msgSeq = (team.msgSeq || 0) + 1; return team.msgSeq; }
  const ref = m => (m.seq ? `#${m.seq}` : m.id);
  const refOf = ref;
  // 尾注里命令路径只写一次（回放：一条全文尾注里路径出现 3 次，占团队注入 9%）。
  // hub-team 只是简称不是别名：调用时换成完整路径（PowerShell 前加 &）；短号在命令里只写数字，# 在 shell 里是注释符（Codex 复审 + 自查）。
  const shellHint = process.platform === 'win32' ? '调用写完整路径，PowerShell 前加 &' : '在 macOS shell 直接运行带引号的完整路径';
  const cmdLine = (cmd, parts) => `下文 hub-team 指 \`"${cmd}"\`（${shellHint}）：${parts.join('；')}。`;
  // 可直接复制的交卷命令（白等消除 D2/D6）：多行结果用文件，避免 cmd 截断。
  const deliverCmd = () => `"${commandPath()}" send --to lead --deliver --message-file <文件>`;
  const srcRef = m =>(m.sourceSeq ? `#${m.sourceSeq}` : m.sourceId);
  const srcRefOf = srcRef;
  function enqueue(team, from, to, text, extra = {}) {
    team.messages ||= [];
    const item = { id: newId('msg'), from, to, text, state: 'queued', at: now(), ...extra };
    if (!item.seq) item.seq = nextSeq(team);
    team.messages.push(item);
    trackConvo(team, item);
    if (team.messages.length > 500) team.messages = team.messages.filter(m => m.state !== 'sent').concat(team.messages.slice(-300)).filter((m, i, a) => a.indexOf(m) === i);
    save(team);
    setImmediate(() => flush(team).catch(error => logger.warn?.('[team] 投递失败', error.message)));
    return item;
  }
  function send(callerSid, args, precheck = null) {
    const toId = String(args.to || '');
    const found = callerCtx(callerSid, toId);
    if (!found) throw Error('你还不在任何团队里；负责人先用 propose 提交招人计划');
    const { team, member: caller } = found;
    const text = String(args.message || '');
    if (!text.trim()) throw Error('message 不能为空');
    const deliver = args.deliver === true;
    if (deliver && (caller.memberId === LEAD || toId !== LEAD)) throw Error('--deliver 只用于成员向负责人交付结果（send --to lead --deliver）');
    const rec = caller.memberId === LEAD ? (team.members || []).find(m => m.memberId === toId) : null;
    if (rec?.status === 'queued') throw Error(`${toId} 还在排队（${capText(team)}），开工后才能收消息；有补充要求等它开工后再发`);
    // 负责人给成员留言（--note，或经 hub session send --note 转来的 wake:false）：只是知会，不算派活/返工——
    // 不叫醒、不清交卷标记、不叫回已离队的成员，随下一条正式消息一起送（2026-12-06 白等消除 D2：
    // 48 小时 204 次「给已交卷成员发消息就清交卷状态」，其中 42 次之后没再 --deliver，成员永挂「等回执」）。
    // 只有显式 --note 对已离队成员走「留言不叫回」；--no-wake / wake:false 发给已离队成员保持旧行为（叫回送达，R1 P2-6）。
    const leadNote = !!rec && (args.note === true || (args.wake === false && rec.status !== 'dismissed'));
    if (leadNote && rec.status === 'dismissed') throw Error(`${toId} 已离队，留言（--note）不会叫回它；要返工就去掉 --note 正式发送`);
    let recalled = false;
    // 交付后被 Hub 收工的成员：负责人再派活就叫回它（同一会话、上下文还在），不用重新招人。
    if (rec?.status === 'dismissed' && rec.dismissReason === 'delivered' && rec.sid) {
      if (!recallableSession(rec.sid)) throw Error(`${toId} 的会话已被关闭，需要人手请重新提交计划`);
      if (teamOfMember(rec.sid)) throw Error(`${toId} 的会话离队后已挂到别的负责人下面，不能叫回；需要人手请重新提交计划`);
      // 离队后自己当了负责人（带着下级）：按树规则能挂回来就叫回，它成为中层；会成环或超过 3 级就不叫回。
      // 叫回 = 重新挂回本队：不论它现在是不是负责人，都按树规则复核（负责人自己可能已被移到第 3 级）。
      const bad = tree.checkAttach(team.leadSid, rec.sid);
      if (bad) throw Error(`叫回 ${toId} 会${bad.reason}；需要人手请向上级提`);
      if (!rec.manual && occupiedSlots(team) >= maxMembers()) throw Error(`每位负责人最多 ${maxMembers()} 名成员（安全阀），先让用不上的成员离队再叫回 ${toId}`);
      rec.status = 'active'; rec.recalledAt = now(); rec.moveSeq = nextMoveSeq(); recalled = true;
      for (const key of ['dismissedAt', 'dismissReason', 'suspendPending', 'suspendError', 'suspendedAt']) delete rec[key];
    }
    const target = memberById(team, toId);
    if (!target || target.memberId === caller.memberId) throw Error('to 写本队另一位成员编号（负责人是 lead，成员是 m1、m2…）');
    const peer = caller.memberId !== LEAD && target.memberId !== LEAD;
    if (peer && !(team.grants || []).includes(pair(caller.memberId, target.memberId))) throw Error('成员之间直接交流要负责人先开放；请先发给 lead 说明原因');
    // 去重键（2026-11-30 W1，hub session send 同队转发传入）：组队已落盘、调用方还没记下就崩溃时，同键重试回原消息，不发第二条。
    const dedupeKey = typeof args.dedupeKey === 'string' && args.dedupeKey ? args.dedupeKey : null;
    const dup = dedupeKey && (team.messages || []).find(m => m.dedupeKey === dedupeKey && m.from === caller.memberId && m.to === target.memberId);
    if (dup) return { messageId: dup.id, seq: dup.seq, status: dup.state, duplicate: true };
    // 要拍板的才叫醒。起因：近 10 天 5718 次叫醒里 1115 次负责人只回一句签收，每次叫醒都要把它的整段上下文重读一遍。
    // 还在用旧开工说明的成员不会加 --wake，正文里的这几类字眼兜住真要紧的消息。
    const wake = target.memberId === LEAD ? (args.wake === true || (args.wake !== false && isUrgent(text))) : !leadNote;
    if (leadNote && args.interrupt === true) throw Error('--note 是留言，不能和 --interrupt 同用');
    const interrupt = caller.memberId === LEAD && args.interrupt === true;
    // 负责人给已交付的成员正式派新活 = 返工：它重新算「在干活」，要占名额；留言（--note）不算。
    const rework = !!rec && !leadNote && (!!rec.deliveredAt || recalled);
    if (rec && !leadNote && rec.deliveredAt) for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete rec[key];
    // 赛马还没出结果时让参赛者返工：旧交付作废，等它重新交付再出成绩单（Codex 审查 P1）。
    if (rec && !leadNote && rec.raceDeliveryPath && (team.plans || []).some(p => p.race && p.id === rec.planId && p.raceState !== 'done')) for (const key of ['raceDeliveryPath', 'raceDeliveredAt']) delete rec[key];
    // 先完整落盘再排队；不能把只剩前半段的合同当成功投递。
    const id = newId('msg'), at = now(), seq = nextSeq(team);
    save(team); // 短号先落盘再写存档：存档写好后 Hub 崩溃，重启也不会把同一个短号发给别的消息（Codex 审查 P1）
    const archiveDir = path.join(dir(), 'messages', team.leadSid);
    fs.mkdirSync(archiveDir, { recursive: true });
    const bodyPath = text.length > NOTICE_LIMIT ? path.join(archiveDir, id + '.md') : undefined;
    if (bodyPath) fs.writeFileSync(bodyPath, text, { encoding: 'utf8', flag: 'wx' });
    fs.writeFileSync(path.join(archiveDir, id + '.json'), JSON.stringify({ id, seq, from: caller.memberId, to: target.memberId, at, text, bodyPath }), { encoding: 'utf8', flag: 'wx' });
    let notice = bodyPath ? `正文已完整保存（${text.length} 字符），执行前先读：${bodyPath}\n以下仅为预览：${text.slice(0, 240)}…` : text;
    // 返工消息尾部附交卷命令（白等消除 D2）：Claude 返工后漏 --deliver 最多（113 次里 27 次），交卷后又被叫回的成员最容易忘。
    if (rework) notice += `\n（返工）做完用 \`${deliverCmd()}\` 交卷；只汇报进度不加 --deliver。`;
    // 交付自检：只附在送给负责人的那条消息末尾，原文存档不动；自检失败当没查过。
    let check = null;
    if (deliver && caller.worktree?.path && caller.access !== 'read') {
      check = precheck; // 由 invoke 先异步查好（deliveryPrecheck），这里不再同步跑 git
      if (check) notice += `\n${check.line}`;
    }
    const hints = r => {
      if (check?.warnings.length) r.warnings = check.warnings;
      if (looksTruncated(text)) r.note = `${r.note ? r.note + ' ' : ''}${TRUNCATED_HINT}`;
      return r;
    };
    const racePlan = deliver ? (team.plans || []).find(p => p.race && !p.raceState && p.id === (team.members || []).find(m => m.memberId === caller.memberId)?.planId) : null;
    if (racePlan) {
      // 赛马交付先由 Hub 收着，全员交齐后出成绩单、只叫醒负责人一次（见 checkRaces）。
      const self = team.members.find(m => m.memberId === caller.memberId);
      self.raceDeliveryPath = TeamRace.recordDelivery(raceDir(team, racePlan), self, check ? `${text}\n\n${check.line}` : text, id); self.raceDeliveredAt = at;
      self.deliveredAt = at; self.deliverMsgId = id; self.deliverSeq = seq; delete self.deliverSentAt;
      self.lastReply = { id, seq, at, deliver: true }; // 赛马交付不进消息队列，回报时刻直接记
      save(team); setImmediate(() => checkRaces(team));
      const left = TeamRace.planMembers(team, racePlan).filter(m => !m.raceDeliveryPath && !['failed', 'dismissed', 'interrupted'].includes(m.status)).length;
      return hints({ messageId: id, seq, status: 'held', note: left ? `赛马交付已登记，还有 ${left} 位参赛者没交；全员交齐后 Hub 出成绩单统一交给负责人。` : '赛马交付已登记，你是最后一位；Hub 正在出成绩单交给负责人。' });
    }
    if (deliver) {
      // 交付即让出名额（排队的人随即补上）；负责人收到并处理完后再离队休眠，见 releaseDelivered。
      const self = (team.members || []).find(m => m.memberId === caller.memberId);
      if (self) { self.deliveredAt = at; self.deliverMsgId = id; delete self.deliverSentAt; }
    }
    const item = enqueue(team, caller.memberId, target.memberId, notice, { id, seq, at, wake: deliver ? true : wake, interrupt, bodyPath, ...(leadNote ? { passive: true, leadNote: true } : {}), ...(deliver ? { deliver: true } : {}), ...(dedupeKey ? { dedupeKey } : {}) });
    if (peer) enqueue(team, caller.memberId, LEAD, `（抄送）${caller.memberId} → ${target.memberId}：${text.slice(0, 160)}${text.length > 160 ? '…（摘要，原文见消息编号）' : ''}`, { wake: false, copy: true, sourceId: id, sourceSeq: seq, copyTo: target.memberId });
    const asleep = target.memberId !== LEAD && ['missing', 'dormant'].includes(sessionState(target.sid));
    // 排队回执透出（W10a）：对方在跑或卡在等审批时，附它此刻在干什么、前面还排着几条；卡审批不会自己空闲，说人话并给撤回命令。
    const act = asleep ? null : activityInfo(target.sid);
    const busyInfo = act && (act.running || act.waiting || act.text) ? { targetActivity: act.text || '正在处理当前回合', targetWaiting: act.waiting,
      aheadOfYou: (team.messages || []).filter(m => m.to === target.memberId && m.state === 'queued' && m.id !== item.id && m.at <= item.at).length } : {};
    const stuck = busyInfo.targetWaiting ? `对方正卡在等你确认/审批（${act.waitingText || act.text}），不会自己空闲；请提醒${approver}或负责人处理，或用 hub-team cancel --id ${item.seq} 撤回。` : '';
    return hints({ messageId: item.id, seq: item.seq, bodyPath, status: 'queued', ...busyInfo, ...(stuck ? { stuck: true } : {}), note: (stuck ? stuck + ' ' : '') + (target.memberId === LEAD
      ? (deliver ? '已作为交付发给负责人（会叫醒它）。负责人收到并处理完后，Hub 让你离队休眠；要返工它会直接叫醒你。'
        : wake ? '已排队，负责人空闲时送达（会叫醒它）。' : '已留言，负责人下次被叫醒时一起送达。')
      : asleep && !target.manual && !canStart(team) ? `已排队。${target.memberId} 在休眠，${capText(team)}；前面有人交付或休眠后 Hub 自动叫醒它送达。`
      : (interrupt ? '对方忙时直接插进它当前的工作，空闲时作为新任务送达。' : asleep ? `已排队，Hub 会叫醒 ${target.memberId} 送达。` : '已排队，对方空闲时送达。')) });
  }
  function activityInfo(sid) {
    const out = { text: '', waiting: false, waitingText: '', running: false };
    if (!sid) return out;
    try {
      out.running = sessionState(sid) === 'running';
      const d = SessionActivity.describe(sessionManager, sid, now());
      out.text = SessionActivity.activityText(d, now()) || '';
      out.waiting = !!d?.waiting; out.waitingText = String(d?.waitingText || '');
      const last = Number(d?.lastOutputAt) || 0;
      if (!out.text && !d?.structured && out.running && last > 0) { const quiet = now() - last; out.text = quiet >= 60000 ? `终端运行中（最近 ${Math.floor(quiet / 60000)} 分钟无输出）` : '终端运行中'; }
    } catch (error) { logger.warn?.('[team] 读成员活动失败', error.message); }
    return out;
  }
  // 撤回排队中的消息（W10a，hub-team cancel）：原发件人或负责人可撤。判断与改状态之间没有 await——
  // flush 在 await 发送之前就把要发的条目同步改成 sending，所以这里看到 queued 就一定还没交出去，撤回与投递只会有一个赢家。
  // 中层的消息可能在本队，也可能在上级队：按「本队 → 上级队」逐个找，只有「这队没有这条」才换下一队（notHere）。
  const notHere = text => Object.assign(Error(text), { notHere: true });
  function acrossTeams(callerSid, fn) {
    const ctxs = callerCtxs(callerSid);
    if (!ctxs.length) throw Error('你还不在任何团队里');
    let first = null;
    for (const c of ctxs) { try { return fn(c); } catch (error) { if (!error.notHere) throw error; first ||= error; } }
    throw first;
  }
  // 中层收到的上级队消息编号写成「上#12」（formatBatch），read / cancel 写 上12 或 up12 就只在上级队里找。
  const UP_REF_RE = /^(?:上|up)#?(\d{1,7})$/i;
  function upstreamOnly(callerSid, raw, fn) {
    const hit = UP_REF_RE.exec(String(raw || '').trim());
    if (!hit) return null;
    const up = teamOfMember(callerSid);
    if (!up) throw Error('你没有上级队；编号写 #12 这样的短号');
    return { value: fn(up, hit[1]) };
  }
  function cancel(callerSid, args) {
    const up = upstreamOnly(callerSid, args.messageId ?? args.id, (ctx, seq) => cancelIn(ctx, { ...args, messageId: seq, id: seq }));
    return up ? up.value : acrossTeams(callerSid, found => cancelIn(found, args));
  }
  function cancelIn(found, args) {
    const { team, member: caller } = found;
    const raw = String(args.messageId ?? args.id ?? '').trim();
    if (!raw) throw Error('用法：cancel --id <短号数字或 msg- 长编号>');
    const seqHit = /^#?(\d{1,7})$/.exec(raw);
    const item = (team.messages || []).find(m => seqHit ? m.seq === Number(seqHit[1]) : m.id === raw);
    if (!item) {
      // 赛马交付由 Hub 收着、不进消息队列：按交付编号认出来，明确说不支持。
      const raced = (team.members || []).find(m => m.raceDeliveryPath && (seqHit ? m.deliverSeq === Number(seqHit[1]) : m.deliverMsgId === raw));
      if (raced) throw Error('赛马暂存交付不支持撤回');
      throw notHere(seqHit ? `本团队没有排队中的 #${seqHit[1]}（只能撤回近期还在队列里的消息）` : '本团队没有这条消息（写 #12 这样的短号或 msg- 开头的长编号）');
    }
    if (caller.memberId !== LEAD && item.from !== caller.memberId) throw Error('只有原发件人或负责人能撤回这条消息');
    const base = { id: item.id, ...(item.seq ? { seq: item.seq } : {}) };
    if (item.state === 'cancelled') return { ok: true, ...base, state: 'cancelled', alreadyCancelled: true };
    if (item.state === 'held') throw Error('赛马暂存交付不支持撤回');
    if (item.state === 'sending') throw Error('消息正在送出，无法撤回');
    if (item.state === 'sent') throw Error('消息已送达，无法撤回');
    if (item.state !== 'queued') throw Error(`消息当前状态为 ${item.state}，只能撤回还在排队的消息`);
    const at = now();
    Object.assign(item, { state: 'cancelled', cancelledAt: at, cancelledBy: caller.memberId });
    delete item.retryAt; delete item.channelHold;
    let cancelledCopies = 0;
    for (const m of team.messages || []) if (m.sourceId === item.id && m.state === 'queued') { Object.assign(m, { state: 'cancelled', cancelledAt: at, cancelledBy: caller.memberId }); cancelledCopies++; }
    // 撤的是交付：成员身上「已交付」的标记一并清掉，否则它不占名额、又没交付成功，还会被当成交付后离队休眠。
    if (item.deliver) {
      const rec = (team.members || []).find(m => m.memberId === item.from);
      if (rec && rec.deliverMsgId === item.id) for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete rec[key];
    }
    save(team);
    return { ok: true, ...base, state: 'cancelled', cancelledCopies, note: `已撤回${cancelledCopies ? `（连同 ${cancelledCopies} 条抄送）` : ''}，对方不会再收到这条消息${item.deliver ? '；交付已撤回，需要时重新 --deliver' : ''}` };
  }
  // 只读查询（W10a，给 hub --watch 判断同队转发是否真正送达）：按消息编号跨团队找，找不到返回 null。
  function messageState(messageId) {
    if (!messageId) return null;
    load();
    // 移动时被转走的消息（state=forwarded）顺着 forwardedId 追到新编号（复审 r2 #2），最多追 8 跳。
    for (let id = messageId, hops = 0; id && hops < 8; hops++) {
      let m = null;
      for (const team of teams.values()) { m = (team.messages || []).find(x => x.id === id); if (m) break; }
      if (!m) return null;
      if (m.state === 'forwarded' && m.forwardedId) { id = m.forwardedId; continue; }
      return { state: m.state, sendStartedAt: m.sendStartedAt || null, sentAt: m.sentAt || null, ...(id !== messageId ? { forwardedId: id } : {}) };
    }
    return null;
  }
  // 回合事件（W10a，main.js 接线）：负责人或在队成员的回合结束 / 被停 / 出错 / 后台续跑时，立即推进该团队队列；3 秒定时拍照旧作兜底。
  function onTurnEvent(type, ev) {
    const sid = ev?.hubSessionId;
    if (!sid || frozen) return;
    load();
    for (const team of teams.values()) {
      if (team.leadSid !== sid && !(team.members || []).some(m => m.sid === sid && m.status !== 'dismissed')) continue;
      if (type === 'turn-complete') { try { noteSilentTurn(team, sid, ev); } catch (error) { logger.warn?.('[team] 未回报检查失败', error.message); } }
      if (type === 'turn-aborted') { try { markAbortedAsk(team, sid); } catch (error) { logger.warn?.('[team] 中止标记失败', error.message); } }
      if (!(team.messages || []).some(m => m.state === 'queued')) continue;
      setImmediate(() => { flush(team).catch(error => logger.warn?.('[team] 投递失败', error.message)); });
    }
  }
  // 成员这一轮答完了、收到过负责人的活却没给负责人发任何消息（只在自己卡片里答，S1：13 段约 158 小时）：
  // 给负责人留一条 passive 说明（成员编号 + 最后回复前 200 字），同一次派活只留一次（白等消除 D4）。
  // passive 不单独叫醒负责人；真正的催办由 watchIdle 按「欠动作方」处理。
  const timeOf = v => (typeof v === 'number' ? v : Date.parse(v || '') || 0);
  const TEAM_INPUT_RE = /^\s*(?:【团队消息|【组队开工|【组队说明|## 负责人追加指示)/;
  function markAbortedAsk(team, sid) {
    const m = (team.members || []).find(x => x.sid === sid && x.status === 'active');
    if (!m) return;
    const c = convo(team, m);
    if (askDelivered(c.ask) && c.replyAt < c.askAt && m.silentSkipFor !== c.ask.id) { m.silentSkipFor = c.ask.id; save(team); }
  }
  function noteSilentTurn(team, sid, ev) {
    const m = (team.members || []).find(x => x.sid === sid && x.status === 'active');
    if (!m || m.via === 'hub' || m.kind === 'powershell' || m.deliveredAt) return false;
    // 前台答完、后台任务（子 Agent / 后台命令）还在跑：活没干完，不留言（R1 P2-5）。
    try { if (backgroundOf(sessionManager.getSession(sid), null, now())) return false; } catch {}
    const c = convo(team, m);
    if (!askDelivered(c.ask) || !c.askAt) return false;
    if (c.replyAt >= c.askAt) return false; // 已回报（普通消息也算）
    if (m.silentNoteFor === c.ask.id || m.silentSkipFor === c.ask.id) return false;
    let file = null;
    try { file = nativeTranscriptPath(sid); } catch {}
    const lastInput = file ? NativeDelivery.lastUserInput(file) : null;
    if (lastInput && !TEAM_INPUT_RE.test(lastInput)) { m.silentSkipFor = c.ask.id; return false; }
    const endAt = timeOf(ev?.completedAt) || timeOf(ev?.at) || now();
    if (endAt < c.askAt) return false; // 送达之前就结束的回合不算
    // 这一轮里正排着、还没送的回报也算回报了（发出后立刻结束回合）。
    if ((team.messages || []).some(x => isReply(x, m.memberId) && !DEAD_STATES.has(x.state) && (Number(x.at) || 0) >= c.askAt)) return false;
    m.silentNoteFor = c.ask.id;
    const raw = String(ev?.text || '').replace(/\s+/g, ' ').trim();
    const tail = raw ? `最后回复：「${raw.slice(0, 200)}${raw.length > 200 ? '…' : ''}」` : '最后回复读不到，请看它的会话卡片';
    enqueue(team, 'hub', LEAD, `${m.memberId}（${m.title}）这一轮已结束，但没有回报你的 ${c.ask.seq ? '#' + c.ask.seq : '派活'}（只在它自己的会话里答了）。${tail}。请验收或返工；验收通过直接 dismiss --member ${m.memberId}。`, { wake: false, passive: true, silentTurn: m.memberId });
    return true;
  }
  // 程序事件直送负责人（2026-11-18 订阅直通，core/hub-assistant/direct-feed.js）：成员告警等以 Hub 名义进负责人收件箱，默认叫醒。
  // 不是组队负责人返回 ok:false，调用方改走普通提交。
  // meta（W5）：随消息落盘的调用方标记（如孤儿转交的 orphanFallback / eventKey），明确送达失败时原样交给 onLeadMessageFailed。
  function notifyLead(leadSid, text, { wake = true, meta = null } = {}) {
    const team = teamOfLead(leadSid);
    if (!team || !String(text || '').trim()) return { ok: false, error: '不是组队负责人' };
    const item = enqueue(team, 'hub', LEAD, String(text), { wake, ...(meta ? { leadMeta: meta } : {}) });
    return { ok: true, messageId: item.id };
  }
  function read(callerSid, args) {
    const up = upstreamOnly(callerSid, args.messageId, (ctx, seq) => readIn(ctx, { ...args, messageId: seq }));
    return up ? up.value : acrossTeams(callerSid, found => readIn(found, args));
  }
  function readIn(found, args) {
    let id = String(args.messageId || '').trim();
    const { team, member } = found;
    const short = /^#?(\d{1,7})$/.exec(id);
    if (short) id = findBySeq(team, Number(short[1])) || '';
    if (!/^msg-[a-zA-Z0-9-]{1,90}$/.test(id)) throw (short ? notHere : Error)(short ? `本团队没有 #${short[1]} 这条消息` : '消息编号无效（写 #12 这样的短号或 msg- 开头的长编号）');
    let item;
    try { item = JSON.parse(fs.readFileSync(path.join(dir(), 'messages', team.leadSid, id + '.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; item = (team.messages || []).find(m => m.id === id); }
    if (!item) throw notHere('本团队没有这条消息；旧版已清理的记录无法恢复');
    // 换人转交过的（A5 / R1 P1-1）：存档里记着原收件人，接手成员按 forwardedTo 也能读原文。
    const live = (team.messages || []).find(m => m.id === item.id);
    const readers = new Set([item.from, item.to, item.forwardedTo, live?.to].filter(Boolean));
    if (member.memberId !== LEAD && !readers.has(member.memberId)) throw Error('只有负责人或该消息参与者能读取原文');
    return { id: item.id, ...(item.seq ? { seq: item.seq } : {}), from: item.from, to: item.to, at: item.at, text: item.text, bodyPath: item.bodyPath, sourceId: item.sourceId };
  }
  // 短号先在内存里的近期消息找；早已裁掉的去成员消息存档里找（存档 json 带 seq，只有成员发出的消息有存档）。
  function findBySeq(team, seq) {
    const hit = (team.messages || []).find(m => m.seq === seq);
    if (hit) return hit.id;
    const archive = path.join(dir(), 'messages', team.leadSid);
    try {
      for (const f of fs.readdirSync(archive)) {
        if (!f.endsWith('.json')) continue;
        try { const j = JSON.parse(fs.readFileSync(path.join(archive, f), 'utf8')); if (j.seq === seq) return j.id; } catch {}
      }
    } catch {}
    return null;
  }
  const pair = (a, b) => [a, b].sort().join(':');
  function allow(callerSid, args) {
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能开放或收回成员间交流');
    const a = memberById(team, String(args.memberA || '')), b = memberById(team, String(args.memberB || ''));
    if (!a || !b || a.memberId === b.memberId || a.memberId === LEAD || b.memberId === LEAD) throw Error('memberA、memberB 写两位不同的成员编号');
    if (typeof args.allow !== 'boolean') throw Error('allow 写 true 或 false');
    const key = pair(a.memberId, b.memberId), had = team.grants.includes(key);
    if (args.allow && !had) team.grants.push(key);
    if (!args.allow && had) team.grants = team.grants.filter(g => g !== key);
    save(team);
    if (args.allow !== had) {
      const reason = String(args.reason || '').trim();
      const text = args.allow ? `负责人开放了 ${a.memberId} 与 ${b.memberId} 的直接交流${reason ? '：' + reason : ''}。用 send --to <对方编号> 互发，消息会抄送负责人。`
        : `负责人收回了 ${a.memberId} 与 ${b.memberId} 的直接交流。之后经负责人沟通。`;
      // 2026-12-05 消息降噪 A2：开放/收回只是记录（status 的 grants 才是权威），改 passive，随下一批正式消息送达，
      // 不单独叫醒成员（原来 47 次单条叫醒里约 22 次空转）。同一对成员还没送出的旧通知先撤掉，免得先开后收读到旧的。
      // 负责人要对方立刻动起来就紧接着 send 一条正式消息（或 allow 带 wake=true，按旧方式单独叫醒）。
      const quiet = args.wake === true ? {} : { wake: false, passive: true };
      for (const m of team.messages || []) if (m.grantKey === key && m.state === 'queued') Object.assign(m, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub' });
      enqueue(team, LEAD, a.memberId, text, { ...quiet, grantKey: key }); enqueue(team, LEAD, b.memberId, text, { ...quiet, grantKey: key });
    }
    // R1 P2-11：开放/收回通知默认不叫醒，回执当场说清，负责人要两人立刻对话时加 --wake。
    return { ok: true, grants: team.grants.slice(), ...(args.allow !== had ? { note: args.wake === true
      ? '已开放/收回并按旧方式单独叫醒两人送达通知。'
      : '通知不单独叫醒两人，随它们下一批正式消息送达（status 的 grants 即时生效）。要两人立刻开始对话：allow 加 --wake，或紧接着 send 一条正式任务。' } : {}) };
  }

  // 收件人空闲才送；发给负责人的消息只有「要叫醒」的那条到了，才连同攒着的留言一起送。
  async function flush(team) {
    if (frozen) return;
    const ready = m => m.state === 'queued' && !(m.retryAt > now());
    const queued = (team.messages || []).filter(ready);
    const targets = [...new Set(queued.map(m => m.to))];
    for (const to of targets) {
      if (frozen) return;
      const target = memberById(team, to);
      // 收件人已离队（离队前就排着、或离队后才入队）：不静默判失败，退回发件方或转给接手成员（A5）。
      if (!target) { bounceQueued(team, to); save(team); continue; }
      // 按收件会话加锁（2026-12-07 多级树）：中层同时收上级队（作为成员）和本队（作为负责人）的消息，两队不能同时往它里面送。
      const lock = lockOf(team, to);
      if (sending.has(lock)) continue;
      // 重新取一遍：同时进行的另一轮投递可能已经送走了其中几条。
      const items = (team.messages || []).filter(m => ready(m) && m.to === to);
      if (to !== LEAD && dropStaleNudges(team, to, items)) { save(team); continue; } // 下一拍按剩下的重算
      if (!items.length || (to === LEAD ? !leadDue(items) : !memberDue(items))) continue;
      // 开工任务书没送出、正在退避重发（R1 P2-5）：后续补充不得抢在任务书前面，等它先送。
      if (to !== LEAD && (team.messages || []).some(m => m.to === to && m.kickoff && m.state === 'queued' && m.retryAt > now())) continue;
      if (target.kind === 'powershell' || sessionManager.getSession(target.sid)?.kind === 'powershell') {
        // 只在隔离测试里出现的非 AI 成员：消息记为已处理，不往终端里敲字。
        for (const m of items) { m.state = 'sent'; m.via = 'not-ai'; m.sentAt = now(); }
        if (to === LEAD) noteDeliverySent(team, items);
        save(team); continue;
      }
      // 状态行显示「待发 N 条 · 交回后发出」。收得了话时清零。会话在跑（等本轮结束）也照报。
      try { sessionManager.getChannelController?.()?.setHeldElsewhere?.(target.sid, 'team', ChannelCollab.channelHold(sessionManager, target.sid) ? items.length : 0); } catch {}
      const state = sessionState(target.sid);
      // 额度暂挂（A4）：收件方有确切的额度耗尽证据（自动续跑已布防、或原生记录末尾就是带重置时刻的限额报错），
      // 消息留在队里不提交、不为它拉起会话；到重置时刻或换号后证据消失，下一拍照常送。在跑的会话不挂（它显然还能干活）。
      if (state !== 'running') {
        const quota = quotaOf(target.sid);
        if (quota) { holdForQuota(team, items, to, target, quota); continue; }
        if (items.some(m => m.quotaHold)) { items.forEach(m => { delete m.quotaHold; }); save(team); }
      }
      if (state === 'missing' || state === 'dormant') {
        if (gateBlocks(team, items)) continue;
        // 叫醒成员等于多一个干活的会话：名额满了就让消息排着，前面有人交付或休眠后再叫醒（负责人不受限）。
        if (to !== LEAD && !target.manual && !canStart(team)) continue;
        // Hub 会让空闲会话自动休眠：有消息要送时把它拉起（只拉侧栏里登记为休眠的会话，关掉的不复活）；
        // 拉起成功后下一拍照常补送。
        sending.add(lock);
        try { await revive(team, target); } finally { sending.delete(lock); }
        continue;
      }
      if (state === 'running') {
        const urgent = items.find(m => m.interrupt && !m.passive); // 留言不借正式消息插话（R1 补 D）
        if (urgent && typeof injectPrompt === 'function') await interruptNow(team, urgent, target);
        continue;
      }
      const hold = ChannelCollab.channelHold(sessionManager, target.sid);
      if (hold) {
        let held = false;
        for (const m of items) if (m.channelHold !== hold.message) { m.channelHold = hold.message; held = true; }
        if (held) save(team);
        continue;
      }
      sending.add(lock);
      // 成员侧攒批（A1）：原来每次只送队首 1 条，排着的几条变成几次叫醒（48 小时约 165 次）。
      // 开工任务书仍单独、先送（原样正文，送达对账按任务书片段认）；之后就绪的消息一次送完，passive 随批搭车。
      const kick = to === LEAD ? null : items.find(m => m.kickoff);
      const batch = to === LEAD ? items : kick ? [kick] : capBatch(items);
      batch.forEach(m => { m.state = 'sending'; m.sendStartedAt = now(); delete m.channelHold; delete m.quotaHold; });
      save(team);
      const notes = hubNotes;
      let attached, notesDeliveredVia;
      try {
        const skillNote = to === LEAD ? skillUpdateNote(team) : null;
        let text = batch.length === 1 && batch[0].kickoff ? batch[0].text : to === LEAD ? leadBatchText(team, batch) : formatBatch(team, batch, to);
        if (skillNote) { const cut = text.indexOf('\n'); text = cut < 0 ? text + '\n' + skillNote.line : text.slice(0, cut + 1) + skillNote.line + '\n' + text.slice(cut + 1); }
        try { attached = notes?.take(target.sid, text.length); } catch (error) { logger.warn?.('[team] 留言附送失败', error.message); }
        if (attached?.tail) text += attached.tail;
        let result;
        // 明确没发出去的抛错（如 CLI 已退出到系统终端，code=cli-exited）与返回 notSent 同样走自动重发 / 重启自愈（W5：5 天 31 次没自愈）。
        try { result = await submitPrompt(target.sid, text); }
        catch (error) {
          if (error?.notSent !== true || error.unconfirmed || error.written) throw error;
          result = { ok: false, notSent: true, code: error.code || '', message: error.message };
        }
        if (ChannelCollab.isChannelQueued(result) && ChannelCollab.withdrawQueued(sessionManager, target.sid, result)) {
          batch.forEach(m => { m.state = 'queued'; m.retryAt = now() + TICK_MS; m.channelHold = result.message || '会话正在切换通道，切完后再发'; });
          continue;
        }
        if (ChannelCollab.isChannelQueued(result)) result = { ...result, ok: true };
        if (skillNote && !(result?.ok === false && result.notSent === true)) { team.skillVersionSeen = skillNote.version; }
        // 正文已写进输入框、没有提交（Codex 编辑器回填后复核拒绝）：按「送达未确认」处理，不报失败、不提示重发（P2 返工 1 第 2 条）。
        // 已写未提交时组队保留留言，宁可下一批再附；hub-cli 的结果不明按冻结正文已落账结算。
        // 发后退壳（正文写进去后等确认时 CLI 退回命令行，没有 notSent）：正文可能已被收到，按送达不明处理，不重发、不判失败（W5 返工 P1-2）。
        const exitedAfterWrite = result && result.ok === false && result.notSent !== true && (result.sendStatus === 'cli-exited' || result.error === 'cli-exited');
        if (exitedAfterWrite || result?.unconfirmed || (result && result.ok === false && result.written === true)) markUnconfirmed(team, batch, to, result.message || result.error || result.reason);
        // 发送途中收件人被换下或离队（R1 P1-3）：明确没发出的回到队列，按离队规则转给接手成员或退回发件方，不判失败。
        else if (result && result.ok === false && result.notSent === true && to !== LEAD && !memberById(team, to)) {
          batch.forEach(m => { m.state = 'queued'; delete m.sendStartedAt; });
          bounceQueued(team, to);
        }
        else if (result && result.ok === false && result.notSent === true && await retryLater(team, batch, to, target, result)) { /* 已改回排队，稍后重发 */ }
        else {
          if (result && result.ok === false) throw Error(result.message || result.error || '未发送');
          if (result?.ok === true) notesDeliveredVia = batch[0].id;
          batch.forEach(m => { m.state = 'sent'; m.sentAt = now(); });
          if (to !== LEAD && batch.length > 1) metric('memberBatchFolded', batch.length - 1);
          // 持久标记：消息列表会被裁剪，不能只靠它判断成员是否开始过对话。
          if (to !== LEAD && target.memberId !== LEAD) { const rec = (team.members || []).find(x => x.memberId === to); if (rec && !rec.everDelivered) rec.everDelivered = true; }
          if (to === LEAD) noteDeliverySent(team, batch);
        }
      } catch (error) {
        // 提交没得到确认、结果待核对（Claude 60 秒没回显本条输入等）不是「没送到」：记待核对，由原生记录对账，
        // 不落 failed（落 failed 会诱发重发 → 对方重复执行，负责人 #301 / m10 场景 20：85 秒时其实已收到）。
        if (NativeDelivery.isSubmissionUnknown(error)) { markUnconfirmed(team, batch, to, error.message || String(error)); batch.forEach(m => { m.reconcile = true; }); continue; }
        batch.forEach(m => { m.state = 'failed'; m.error = String(error.message || error).slice(0, 300); });
        if (to === LEAD) leadMessagesFailed(team, batch, error);
        // 交卷没送到负责人：撤掉交卷标记并告诉成员重交（白等消除 D3 / S2 P0-5 路径 B：否则界面显示一切正常、双方永久停摆）。
        // 投递明确失败（抛错 / 退避重发用尽）= 确定没送到：不管读不读得到负责人记录，都撤交卷让成员重交（R2 P1）；结果不明的对账过期才走 lostDelivery。
        if (to === LEAD) for (const m of batch.filter(x => x.deliver)) dropDelivery(team, m, String(error.message || error).slice(0, 160));
        if (to !== LEAD) enqueue(team, 'hub', LEAD, `发给 ${to} 的消息没送达：${String(error.message || error).slice(0, 200)}。内容保留，可用 status 查看后重发。`);
      } finally {
        if (attached?.ids.length) {
          try { notes.finish(target.sid, attached.ids, notesDeliveredVia); } catch (error) { logger.warn?.('[team] 留言附送结算失败', error.message); }
        }
        sending.delete(lock);
        save(team);
        if ((team.messages || []).some(m => m.state === 'queued' && m.to === to)) setImmediate(() => flush(team).catch(() => {}));
      }
    }
  }
  // 交付消息进了负责人会话：从这一刻起等负责人处理完，再让该成员离队休眠（见 releaseDelivered）。
  function noteDeliverySent(team, batch) {
    for (const m of batch.filter(x => x.raceMembers)) for (const id of m.raceMembers) {
      const rec = (team.members || []).find(x => x.memberId === id);
      if (rec && rec.deliveredAt) rec.deliverSentAt = m.sentAt;
    }
    for (const m of batch.filter(x => x.deliver)) {
      const rec = (team.members || []).find(x => x.memberId === m.from);
      if (rec && rec.deliverMsgId === m.id) rec.deliverSentAt = m.sentAt;
    }
  }
  // 排队中的催办送出前重判（R1 补 A）：成员已自己回报、或负责人又派了新活（球不再是那次派活），旧催办撤掉不送。
  function dropStaleNudges(team, to, items) {
    const rec = (team.members || []).find(x => x.memberId === to);
    if (!rec) return false;
    let dropped = false;
    for (const x of items) {
      if (!x.nudgeKey) continue;
      const askId = String(x.nudgeKey).split('|')[0];
      const c = convo(team, rec);
      if (c.ask?.id === askId && c.replyAt < c.askAt && !rec.deliveredAt) continue;
      Object.assign(x, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub', error: '成员已回报或已有新派活，催办作废' });
      dropped = true;
    }
    return dropped;
  }
  // 交卷消息送达失败或对账过期（R1 P1-3）：只有确实读到了负责人的原生记录、仍然对不上，才撤交卷让成员重交；
  // 记录里其实有（晚到）就改判送达；读不到记录只给负责人留一条 passive 提示，交卷标记保留。返回 'sent' / 'dropped' / 'unreadable'。
  // 对账探针：正文片段 + 「[发件人] #编号」标记；长批次只把索引送进对话（原文落盘 inboxFile），按文件路径 + 编号认（R1 补 B）。
  function deliveryProbe(m) {
    return { snippet: NativeDelivery.snippetOf(m.text), marker: m.kickoff ? null : ref(m), ...(m.inboxFile && m.seq ? { archive: m.inboxFile, seq: m.seq } : {}) };
  }
  function leadRecord(team) {
    let file = null;
    try { file = nativeTranscriptPath(team.leadSid); } catch {}
    try { return file && fs.statSync(file).isFile() ? file : null; } catch { return null; }
  }
  function lostDelivery(team, item, reason) {
    const file = leadRecord(team);
    if (file) {
      const found = NativeDelivery.findDelivered(file, [deliveryProbe(item)], Number(item.sendStartedAt) || Number(item.at) || 0);
      if (found?.[0]) {
        Object.assign(item, { state: 'sent', sentAt: now(), reconciled: 'native-record' }); delete item.error; delete item.reconcile;
        noteDeliverySent(team, [item]);
        return 'sent';
      }
      if (found) { dropDelivery(team, item, reason); return 'dropped'; }
    }
    const rec = (team.members || []).find(x => x.memberId === item.from);
    if (rec?.deliverMsgId === item.id) enqueue(team, 'hub', LEAD, `${item.from} 的交卷 ${ref(item)} 送达状态不明（${reason}），读不到你的会话记录核对；请用 read --id ${item.seq || item.id} 看原文并验收。`, { wake: false, passive: true });
    return 'unreadable';
  }
  // 交卷确认没送到：清掉成员身上的交卷标记，让它重新算「在干活」，并叫它重交。
  function dropDelivery(team, item, reason) {
    const rec = (team.members || []).find(x => x.memberId === item.from);
    if (!rec || rec.deliverMsgId !== item.id) return false;
    for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete rec[key];
    if (rec.status === 'active' && rec.sid) enqueue(team, 'hub', rec.memberId, `你的交卷 ${ref(item)} 没送到负责人（${reason}）。请重新交卷：\`${deliverCmd()}\`。`);
    return true;
  }
  function leadSettleMs() {
    const configured = Number(getConfig()?.team?.leadSettleSeconds);
    return Number.isFinite(configured) && configured >= 0 ? configured * 1000 : LEAD_SETTLE_MS;
  }
  const oldestAt = items => Math.min(...items.map(m => Number(m.at) || now()));
  // 抄送和 Hub 的旁听通知（passive：成员排到名额、交付后离队）只是记录，自己不叫醒负责人，等下一次叫醒时顺带送达。
  function leadDue(items) {
    if (items.some(m => m.immediate)) return true;
    const wake = items.filter(m => m.wake !== false);
    if (wake.length) return now() - oldestAt(wake) >= leadSettleMs();
    const notes = items.filter(m => !m.copy && !m.passive);
    return notes.length >= NOWAKE_MAX_COUNT || (notes.length > 0 && now() - oldestAt(notes) >= NOWAKE_MAX_AGE_MS);
  }
  // 给成员的一批设上限（R1 P2-9）：最多 8 条、正文合计约 2 万字，超出的下一拍再送；第一条总要送。
  const MEMBER_BATCH_MAX = 8, MEMBER_BATCH_CHARS = 20000;
  function capBatch(items) {
    const out = [];
    let chars = 0;
    for (const m of items) {
      const n = String(m.text || '').length;
      if (out.length && (out.length >= MEMBER_BATCH_MAX || chars + n > MEMBER_BATCH_CHARS)) break;
      out.push(m); chars += n;
    }
    return out;
  }
  // 成员侧（A1）：只剩 passive（开放/收回、额度说明等旁听通知）时不单独叫醒、也不拉起成员，随下一批正式消息送达。
  const memberDue = items => items.some(m => !m.passive);
  // hub stats 计数（A7）：经 hub 服务注入的 teamNotes.bump 记到同一套小时桶；没接 hub 服务（公司版、单测）时不记。
  function metric(key, n = 1) { try { hubNotes?.bump?.(key, n); } catch (error) { logger.warn?.('[team] 计数失败', error.message); } }
  // ---- 额度暂挂（A4） ----
  // quotaHoldOf(sid) 由 main.js 注入（core/team-quota-hold.js）：只认确切证据，返回 { resetsAt, source } 或 null。
  function quotaOf(sid) {
    if (typeof quotaHoldOf !== 'function' || !sid) return null;
    try {
      const q = quotaHoldOf(sid);
      return q && Number(q.resetsAt) > now() ? { resetsAt: Number(q.resetsAt), source: String(q.source || '') } : null;
    } catch (error) { logger.warn?.('[team] 读额度证据失败', error.message); return null; }
  }
  function holdForQuota(team, items, to, target, quota) {
    let changed = false, fresh = 0;
    for (const m of items) {
      if (m.quotaHold?.resetsAt === quota.resetsAt) continue;
      if (!m.quotaHold) fresh++;
      m.quotaHold = { resetsAt: quota.resetsAt, source: quota.source, at: now() };
      changed = true;
    }
    if (fresh) metric('quotaHeld', fresh);
    // 发件方只说一次（按收件会话 + 重置时刻去重，落盘，重启不重复）：成员被挡告诉负责人（留言，不单独叫醒）；
    // 负责人被挡，告诉发汇报的成员（passive，随负责人下一批回复送达）；Hub 自己的通知不回告。
    team.quotaNotified ||= {};
    for (const [k, at] of Object.entries(team.quotaNotified)) if (now() - at > 8 * 24 * 3600 * 1000) delete team.quotaNotified[k];
    const who = new Set(to === LEAD ? [] : [LEAD]);
    for (const m of items) if (m.from !== 'hub' && m.from !== to && m.from !== LEAD && !m.passive) who.add(m.from);
    const when = formatAbsoluteTime(quota.resetsAt, now());
    for (const sender of who) {
      const key = `${target.sid}:${quota.resetsAt}:${sender}`;
      if (team.quotaNotified[key]) continue;
      team.quotaNotified[key] = now(); changed = true;
      const mine = items.filter(m => sender === LEAD || m.from === sender);
      const refs = mine.slice(0, 6).map(ref).join('、') + (mine.length > 6 ? ` 等 ${mine.length} 条` : '');
      const text = to === LEAD
        ? `负责人的账号额度已用尽（约 ${when} 重置），你发给它的 ${refs} 先排着；到点或它换号后 Hub 自动送达，不用重发。`
        : `${to}（${target.title || target.role || ''}）的账号额度已用尽（约 ${when} 重置），发给它的 ${refs} 先排着；到点或换号后 Hub 自动送达，不用重发。急的话可 replace --member ${to} 换号换人。`;
      enqueue(team, 'hub', sender, text, sender === LEAD ? { wake: false } : { wake: false, passive: true });
    }
    if (changed) save(team);
  }
  // ---- 离队退信 / 换人转交（A5） ----
  // 收件人已离队、消息还在排队：passive 旁听通知直接撤掉；replace 换下的转给接手成员（同一条、原编号，接手人先收任务书）；
  // 其余标 returned 并退回发件方一条说明（原编号 + 摘要）。负责人收到的是留言（不单独叫醒），成员收到的是正式消息。
  // 转交后接手成员要能 read --id 原文：存档 json 补记 forwardedTo（存档本是 wx 一次写成，这里只追加一个字段，写坏不影响投递）。
  function noteForward(team, m, heir) {
    const file = path.join(dir(), 'messages', team.leadSid, m.id + '.json');
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      j.forwardedTo = heir; j.forwardedFrom = m.forwardedFrom;
      const tmp = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(j), 'utf8'); renameRetry(tmp, file);
    } catch (error) { if (error.code !== 'ENOENT') logger.warn?.('[team] 转交记录写存档失败', error.message); }
  }
  function bounceQueued(team, memberId) {
    const rec = (team.members || []).find(x => x.memberId === memberId);
    // 移到别的上级下面的成员：排队消息（含发送中被退回的）转到它现在的上级队，不退回、不丢（2026-12-07 复审 r1）。
    if (rec?.dismissReason === 'moved' && rec.sid) {
      const cur = teamOfMember(rec.sid);
      if (cur && cur.team !== team && TeamTree.isLive(cur.member)) {
        const had = (team.messages || []).some(m => m.to === memberId && m.state === 'queued');
        forwardMoved(team, memberId, cur.team, cur.member.memberId);
        return had;
      }
    }
    const heir = rec?.replacedBy && memberById(team, rec.replacedBy) ? rec.replacedBy : null;
    const left = (team.messages || []).filter(m => m.to === memberId && m.state === 'queued');
    if (!left.length) return false;
    const back = new Map();
    for (const m of left) {
      delete m.retryAt; delete m.channelHold; delete m.quotaHold;
      // 负责人的 --note 留言不静默作废：成员交卷离队后退回负责人（R1 P2-6）。
      if ((m.passive && !m.leadNote) || m.copy) { Object.assign(m, { state: 'cancelled', cancelledAt: now(), cancelledBy: 'hub', error: `${memberId} 已离队` }); continue; }
      if (heir && !m.kickoff) { m.forwardedFrom = memberId; m.to = heir; noteForward(team, m, heir); continue; }
      Object.assign(m, { state: 'returned', returnedAt: now(), error: `${memberId} 已离队，已退回发件方` });
      if (m.from === 'hub' || m.kickoff) continue;
      if (!back.has(m.from)) back.set(m.from, []);
      back.get(m.from).push(m);
    }
    for (const [sender, list] of back) {
      if (sender !== LEAD && !memberById(team, sender)) continue;
      const lines = list.slice(0, 5).map(m => `${ref(m)}「${String(m.text).replace(/\s+/g, ' ').slice(0, 60)}${m.text.length > 60 ? '…' : ''}」`).join('；');
      const more = list.length > 5 ? `（另有 ${list.length - 5} 条，原文用 read --id 取）` : '';
      enqueue(team, 'hub', sender, `${memberId} 已离队，你发给它的 ${list.length} 条消息没送出，已退回：${lines}${more}。需要的话改发给其他成员或负责人。`, sender === LEAD ? { wake: false } : {});
    }
    return true;
  }
  function leadMessagesFailed(team, items, error) {
    if (typeof onLeadMessageFailed !== 'function') return;
    for (const message of items.filter(m => m.leadMeta)) {
      try { onLeadMessageFailed({ team: publicView(team), message: { ...message }, error: String(error?.message || error || '') }); }
      catch (e) { logger.warn?.('[team] onLeadMessageFailed', e.message); }
    }
  }
  // 明确没写进对方输入框的消息：按 1/3/10 分钟退避重发；用完仍不行，给成员自动重启一次再重发一轮。
  // CLI 已退出到系统终端（cli-exited）等不回来：成员跳过退避直接重启（仍守 30 分钟一次的冷却）；负责人不自动重启，照常退避。
  async function retryLater(team, items, to, target, result) {
    const reason = String(result.message || result.error || '未发送').slice(0, 160);
    // 成员侧攒批后一批里新旧混排（R1 P1-2）：重试次数与「已重启」按这批里最新的一条算，
    // 旧消息耗尽的重试不连累刚排进来的消息（否则新消息第一次没发出就直接判失败）。负责人侧口径不变。
    const basis = to === LEAD ? items : [items.reduce((a, b) => (Number(b.at) >= Number(a.at) ? b : a))];
    const tries = Math.max(...basis.map(m => m.retries || 0));
    const exited = (result.code === 'cli-exited' || result.error === 'cli-exited') && to !== LEAD;
    if (exited) {
      if (basis.some(m => m.restarted)) return false;
      if (now() - (autoRestarted.get(target.sid) || 0) <= RESTART_COOLDOWN_MS) {
        const last = autoRestartSucceeded.get(target.sid) || 0;
        // 刚重启（2 分钟内、CLI 还在拉起）时排在后面的消息撞上退壳：随那次重启 1 分钟后试一轮，不再调重启（W5 返工 P2-C）；
        // 重启过了 2 分钟又退出，说明重启后还是坏的，判失败告诉负责人。
        // 重启尝试失败（没有成功记录）的，紧随的消息也直接判失败。
        if (!last || now() - last > RETRY_BACKOFF_MS[0] * 2) return false;
        for (const m of items) { m.restarted = true; m.retries = 0; m.state = 'queued'; m.retryAt = last + RETRY_BACKOFF_MS[0]; m.error = `${reason}；${to} 刚自动重启过，随那次重启 1 分钟后重发`; }
        return true;
      }
    }
    if (tries < RETRY_BACKOFF_MS.length && !exited) {
      for (const m of items) {
        m.retries = tries + 1; m.state = 'queued'; m.retryAt = now() + RETRY_BACKOFF_MS[tries];
        m.error = `${reason}；第 ${tries + 1} 次自动重发排在 ${Math.round(RETRY_BACKOFF_MS[tries] / 60000)} 分钟后`;
      }
      return true;
    }
    if (to === LEAD || basis.some(m => m.restarted)) return false;
    // 30 分钟内同一成员只自动重启一次；刚重启过的，排在后面的消息也等重启后再试一轮。
    if (now() - (autoRestarted.get(target.sid) || 0) > RESTART_COOLDOWN_MS) {
      if (typeof restartSession !== 'function') return false;
      autoRestarted.set(target.sid, now());
      let ok = false;
      try { const r = await restartSession(target.sid, restartOverrides(team, target)); ok = r?.ok === true || (r?.id === target.sid && !!sessionManager.getSession(target.sid)); }
      catch (error) { logger.warn?.('[team] 自动重启失败', target.sid, error.message); }
      if (!ok) return false;
      autoRestartSucceeded.set(target.sid, now());
      enqueue(team, 'hub', LEAD, `${to} ${exited ? 'CLI 已退出到系统终端' : `连续 ${RETRY_BACKOFF_MS.length + 1} 次没能接收消息`}（${reason}），Hub 已自动重启它一次（${restartOverrides(team, target) ? '它还没开始过对话，按原配置重新首次启动' : '接着原会话历史'}），消息会在它就绪后重发。`, { wake: false });
    }
    for (const m of items) { m.restarted = true; m.retries = 0; m.state = 'queued'; m.retryAt = now() + RETRY_BACKOFF_MS[0]; m.error = `${reason}；已自动重启 ${to}，1 分钟后重发`; }
    return true;
  }
  function lastOutputAt(sid) {
    return SessionActivity.lastActivityAt(sessionManager, sid);
  }
  // 疑似卡住的静默起点：最近输出、本轮开工时刻（回合标记 / 引擎快照）、最近一次送进它的消息，取最晚的。
  // 从没有过输出时间（证据不足）照旧不判卡住（unit-team-busy-evidence 口径）。
  function silenceSince(team, m) {
    const out = Number(lastOutputAt(m.sid)) || 0;
    if (!out) return 0;
    let turnAt = 0;
    try { turnAt = Number(sessionManager.getAgentTurnStartedAt?.(m.sid)) || 0; } catch {}
    const rt = sessionManager.sessions?.get?.(m.sid)?.info?.nativeRuntime || sessionManager.getSession(m.sid)?.nativeRuntime || null;
    const rtAt = Number(rt?.startedAt) || 0;
    let sentAt = 0;
    for (const x of team.messages || []) if (x.to === m.memberId && Number(x.sentAt) > sentAt) sentAt = Number(x.sentAt);
    return Math.max(out, turnAt, rtAt, sentAt);
  }
  // 从没收到过确认送达的消息（开工消息也没进去）的 Claude 成员：预分配的原生 id 后面没有对话，
  // 重启/唤醒按原配置首次启动，而不是续接一个不存在的历史（续接会报「原生会话记录缺失」并永久起不来）。
  function neverStarted(team, member) {
    if (!member || member.memberId === LEAD) return false;
    const kind = String(sessionManager.getSession(member.sid)?.kind || member.kind || '');
    if (!/^claude(?:-resume)?$/.test(kind)) return false;
    const rec = (team.members || []).find(x => x.memberId === member.memberId);
    if (rec?.everDelivered) return false;
    return !(team.messages || []).some(x => x.to === member.memberId && x.state === 'sent' && x.via !== 'not-ai');
  }
  function restartOverrides(team, member) { return neverStarted(team, member) ? { claudeFirstLaunch: true } : null; }
  const alive = sid => { const st = sessionState(sid); return st !== 'missing' && st !== 'dormant'; };
  // 拉起离线/休眠的会话。冷却：前两次间隔 1 分钟，之后每 10 分钟最多一次；成功清零。
  async function revive(team, target, { force = false } = {}) {
    const sid = target?.sid;
    if (!sid || frozen || reviving.has(sid)) return false;
    if (alive(sid)) { revival.delete(sid); return true; }
    const rec = revival.get(sid) || { at: 0, failures: 0, error: '' };
    const gap = rec.failures >= REVIVE_ALERT_AFTER ? REVIVE_COOLDOWN_MS : WAKE_RETRY_MS;
    if (!force && rec.at && now() - rec.at < gap) return false;
    if (!force && (reviving.size >= REVIVE_MAX_PARALLEL || now() - lastReviveAt < REVIVE_GAP_MS)) return false;
    rec.at = now(); revival.set(sid, rec);
    reviving.add(sid); lastReviveAt = now();
    const firstLaunch = neverStarted(team, target);
    let ok = false, error = '';
    try {
      if (typeof wakeSession !== 'function') error = '当前 Hub 不支持自动拉起';
      else if ((await wakeSession(sid, firstLaunch ? { firstLaunch: true } : {})) === false) error = '侧栏里没有可恢复的记录（可能已被关闭）';
      else if (!alive(sid)) error = '拉起后会话仍未运行';
      else ok = true;
    } catch (e) { error = String(e?.message || e).slice(0, 160); logger.warn?.('[team] 自动拉起失败', sid, error); }
    finally { reviving.delete(sid); }
    if (ok) { revival.delete(sid); return true; }
    rec.failures += 1; rec.error = error;
    return false;
  }
  // Hub 重启后：在队且有排队消息、或上次处于运行中的负责人/成员，错峰自动拉起。
  function reviveAfterRestart() {
    load();
    const jobs = [];
    for (const team of teams.values()) {
      // 附带通知（passive，如「m3 已交付、已离队休眠」）和抄送只跟着下一批正式消息一起送，不单独发出：
      // 不能拿它们当拉起理由，否则旧负责人每次重启都被叫醒、消息又永远送不出（2026-11-19，5 个旧负责人反复复活占侧栏）。
      const queued = id => (team.messages || []).some(x => x.to === id && x.state === 'queued' && !x.passive && !x.copy);
      // 额度暂挂还没到重置时刻的（R1 P2-6）：拉起来也只会撞墙，不拉；到点后由投递循环正常拉起送达。
      const held = id => (team.messages || []).some(x => x.to === id && x.state === 'queued' && Number(x.quotaHold?.resetsAt) > now());
      if (!held(LEAD) && (queued(LEAD) || team.leadLastState === 'running')) jobs.push([team, memberById(team, LEAD)]);
      for (const m of team.members || []) {
        if (m.status !== 'active' || !m.sid || m.kind === 'powershell' || held(m.memberId)) continue;
        if (queued(m.memberId) || m.lastState === 'running') jobs.push([team, m]);
      }
    }
    const run = () => jobs.forEach(([team, m], i) => schedule(() => {
      if (frozen) return;
      // 成员同样受同时干活上限约束；没轮上的，有消息排着就由投递循环在空出名额后叫醒。
      if (m.memberId !== LEAD && !m.manual && !canStart(team)) return;
      revive(team, m, { force: true }).then(ok => { if (ok) return flush(team); })
        .catch(error => logger.warn?.('[team] 重启后拉起失败', m.sid, error.message));
    }, STARTUP_REVIVE_DELAY_MS + i * STARTUP_STAGGER_MS));
    if (!bootGate || bootGate.isOpen() || !jobs.length) { run(); return jobs.length; }
    const titleOf = sid => { try { return sessionManager.getSession(sid)?.title || persistedSession?.(sid)?.title || ''; } catch { return ''; } };
    bootGate.register('team', jobs.map(([team, m]) => ({ id: m.sid,
      title: titleOf(m.sid) || (m.memberId === LEAD ? '负责人' : `${m.memberId} ${m.role || ''}`.trim()),
      reason: m.memberId === LEAD ? '组队负责人' : `组队成员 ${m.memberId}` })));
    bootGate.wait().then(ok => { if (ok) run(); }).catch(() => {});
    return jobs.length;
  }
  const memberList = ids => {
    const nums = ids.map(id => Number(String(id).slice(1))).filter(Number.isFinite).sort((a, b) => a - b);
    if (nums.length !== ids.length) return ids.join('、');
    const parts = [];
    for (let i = 0; i < nums.length;) {
      let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
      parts.push(j - i >= 2 ? `m${nums[i]}–m${nums[j]}` : nums.slice(i, j + 1).map(n => 'm' + n).join('、'));
      i = j + 1;
    }
    return parts.join('、');
  };
  // 心跳巡检：只读、零 token。成员运行中却长时间无输出、离线且自动拉起失败、全队空转，就叫醒负责人说明。
  function watch() {
    const t = now();
    if (t - lastWatch < WATCH_MS) return;
    lastWatch = t;
    for (const team of teams.values()) {
      let changed = false;
      // 送达待核对的消息每轮巡检对一次账（CLI 晚几十秒才把它记进对话的常见情形，下一轮就对上）。
      const pendingUnconfirmed = (team.messages || []).filter(m => m.state === 'unconfirmed');
      if (pendingUnconfirmed.length && reconcileUnconfirmed(team, pendingUnconfirmed)) changed = true;
      const offline = [], stalls = [], errors = [];
      const leadRunning = sessionState(team.leadSid) === 'running';
      if ((team.leadLastState === 'running') !== leadRunning) { team.leadLastState = leadRunning ? 'running' : 'idle'; changed = true; }
      for (const m of team.members || []) {
        if (m.status === 'dismissed' && m.suspendPending) { suspendDismissed(team, m); continue; }
        if (m.status !== 'active' || !m.sid) continue;
        const state = sessionState(m.sid);
        if (state !== 'missing' && state !== 'dormant' && (m.lastState === 'running') !== (state === 'running')) { m.lastState = state === 'running' ? 'running' : 'idle'; changed = true; }
        // 结构化成员按事件判：回合在跑、没有工具在跑、不在等人确认、不在交接，却长时间没有任何事件才算疑似卡住
        //（长命令、长测试跑在工具里时事件流本来就安静，不误报）。PTY 成员口径不变。
        const session = sessionManager.getSession(m.sid);
        const structuredMember = !!session?.runtimeBackend;
        const act = structuredMember ? SessionActivity.describe(sessionManager, m.sid, t) : null;
        const agyBackground = session?.runtimeBackend === 'agy-acp'
          && backgroundOf(session, null, t);
        const flagged = state !== 'missing' && state !== 'dormant' && (structuredMember
          ? state === 'running' && !agyBackground && !act.tools.length && !act.waiting && act.phase !== 'handing-off'
          : sessionManager.isAgentTurnActive(m.sid));
        // 侧栏都显示卡住了负责人却没动作）。同一次出错只提醒一次，恢复后再出错再提醒。
        // 只认真故障（运行异常、连接异常）；「上轮未完成」「状态待核对」多半会自己对上，不叫醒（复审 P2）。
        const raw = state === 'idle' ? runtimeIssue(m.sid) : null;
        const issue = raw && ['运行异常', '连接异常'].includes(raw.label) ? raw : null;
        if (issue) {
          const key = 'error:' + issue.label + ':' + (Number(lastOutputAt(m.sid)) || 0);
          const prev = alerted.get(m.sid);
          if (prev?.key !== key) {
            // 报错类型变了：上一条还没送出的提醒作废，只留最新一条（复审 P2）。
            if (prev?.kind === 'error' && prev.msgId && team.messages?.some(x => x.id === prev.msgId && x.state === 'queued')) { team.messages = team.messages.filter(x => !(x.id === prev.msgId && x.state === 'queued')); changed = true; }
            alerted.set(m.sid, { kind: 'error', key }); errors.push({ m, issue });
          }
          continue;
        }
        if (alerted.get(m.sid)?.kind === 'error') {
          // 已恢复：还没送出的出错提醒撤掉，免得负责人醒来处理一个已经好了的成员（复审 P2）。
          const msgId = alerted.get(m.sid).msgId;
          if (msgId && team.messages?.some(x => x.id === msgId && x.state === 'queued')) { team.messages = team.messages.filter(x => !(x.id === msgId && x.state === 'queued')); changed = true; }
          alerted.delete(m.sid);
        }
        if (flagged) {
          // 静默从「最近一次输出、本轮开工、最近一次给它送消息」三者里最晚的算起：新一轮刚开工（引擎还在想、没出事件），
          // 不能拿上一轮的最后输出时间算成「10 分钟没输出」（m10 场景 20：agy 成员 15:00:01 收到新消息开工，
          // 15:00:16 被报「已 10 分钟没有任何输出，可能卡住」，上一轮 14:49:53 早已答完）。
          const last = silenceSince(team, m);
          if (!last || t - last < STALL_MS) { if (alerted.get(m.sid)?.kind === 'stall') alerted.delete(m.sid); continue; }
          const key = 'stall:' + last;
          if (alerted.get(m.sid)?.key === key) continue;
          alerted.set(m.sid, { kind: 'stall', key });
          stalls.push({ m, minutes: Math.round((t - last) / 60000) });
        } else if (state === 'missing' || state === 'dormant') {
          const waiting = (team.messages || []).filter(x => x.to === m.memberId && x.state === 'queued' && !x.passive && !x.quotaHold);
          if (!waiting.length) continue;
          const oldest = Math.min(...waiting.map(x => Number(x.at) || t));
          // 先由 Hub 自动拉起（投递循环在拉）；拉起失败够次数才提醒负责人。
          const rec = revival.get(m.sid);
          if (t - oldest < MISSING_ALERT_MS || !rec || rec.failures < REVIVE_ALERT_AFTER) continue;
          const key = 'missing:' + oldest;
          if (alerted.get(m.sid)?.key === key) continue;
          offline.push({ m, key, waiting: waiting.length, failures: rec.failures, error: rec.error });
        } else if (alerted.has(m.sid)) alerted.delete(m.sid);
      }
      // 同一次巡检里同类问题合并成一条，不一人一条。
      if (stalls.length === 1) {
        const { m, minutes } = stalls[0];
        enqueue(team, 'hub', LEAD, `${m.memberId}（${m.title}）显示在运行中，但已 ${minutes} 分钟没有任何输出，可能卡住；Hub 会照常把消息送进去。先看一眼它的会话，确认卡住再用 restart --member ${m.memberId}。`);
      } else if (stalls.length > 1) {
        const mins = stalls.map(x => x.minutes), lo = Math.min(...mins), hi = Math.max(...mins);
        enqueue(team, 'hub', LEAD, `${memberList(stalls.map(x => x.m.memberId))} 显示在运行中，但已 ${lo === hi ? lo : lo + '–' + hi} 分钟没有任何输出，可能卡住；Hub 会照常送消息。先看一眼它们的会话，确认卡住再逐个 restart --member <编号>。`);
      }
      for (const { m, issue } of errors) {
        const entry = alerted.get(m.sid);
        const kindLabel = AI_KINDS.getKindLabel(m.kind) || m.kind;
        const row = m.account ? accountRows(m.kind, listAccounts()).find(r => r.id === m.account) : null;
        const accountText = m.account ? `，账号 ${row?.label || m.account}${row?.penalty?.label ? '（' + row.penalty.label + '）' : ''}` : '';
        const item = enqueue(team, 'hub', LEAD, `${m.memberId}（${m.title}，${kindLabel}${accountText}）出错停下了：${issue.label}——${String(issue.message || '').slice(0, 160)}。它不会自己恢复，侧栏你这一行已亮「卡住」。请现在处理：额度、登录、模型类报错或反复出错，用 replace --member ${m.memberId} 换号换人（原成员离队，同一任务交给新成员，Hub 按额度重挑并避开原账号）；只是偶发错误，用 restart --member ${m.memberId} 重启，再 send 一条让它继续；不再需要它就 dismiss。`, { wake: true });
        if (entry && item) entry.msgId = item.id;
      }
      if (offline.length) {
        for (const x of offline) alerted.set(x.m.sid, { kind: 'missing', key: x.key });
        const tries = Math.max(...offline.map(x => x.failures));
        const reason = offline.find(x => x.error)?.error;
        const ids = memberList(offline.map(x => x.m.memberId));
        enqueue(team, 'hub', LEAD, `${ids} 未能启动，Hub 已尝试自动拉起 ${tries} 次失败${reason ? '（' + reason.slice(0, 60) + '）' : ''}，${offline.reduce((n, x) => n + x.waiting, 0)} 条消息待送。可看侧栏或 restart --member <编号> 重试。`);
      }
      if (releaseDelivered(team, t)) changed = true;
      if (watchIdle(team, t)) changed = true;
      if (changed) save(team);
    }
  }
  // 白等兜底（2026-12-06 白等消除 D5，取代「全队空转只提醒负责人一次」）：逐个成员看球在谁手里——
  //   负责人最近一次派活之后成员还没有有效回报 → 欠动作的是成员：给成员投一条带原派活编号的交卷提醒；
  //   成员已有效回报、负责人没再派活也没让它离队 → 欠动作的是负责人：叫醒负责人验收或返工。
  // 前提：负责人醒着空闲、24 小时内有过回合（与侧栏 STALE_TEAM_MS 同口径；负责人休眠、已关、旧队一律不催，免得重启后叫醒一片），
  // 成员空闲或休眠、球停在一方手里超过 20 分钟。按（派活编号|证据编号|动作）落盘去重：同一证据只提醒一次、Hub 重启不重报；
  // 一个队第一次跑（升级后的首轮）只把已有证据登记进去重表、不发提醒（R1 P1-1：否则首轮会把历史欠账全催一遍）。
  // 成员休眠而负责人醒着时照常叫醒负责人；某个成员会话被关掉只跳过它自己，不让整队兜底失效。
  const NUDGE_KEEP = 300;
  const STALE_LEAD_MS = 24 * 60 * 60 * 1000;
  const bootAt = now();
  function watchIdle(team, t) {
    // hub 命令建的一次性会话不参加：它的回复已经由 hub --watch 送回负责人（Codex 审查附带项）。
    const active = (team.members || []).filter(m => m.status === 'active' && m.sid && m.kind !== 'powershell' && m.via !== 'hub' && !m.deliveredAt);
    const msgs = team.messages || [];
    const nudged = new Set(team.idleNudged || []);
    const init = !team.idleNudgeInit;
    if (init) {
      // 升级首轮：本进程启动前就有的证据全部登记为「已处理」，之后新产生的派活 / 回报才会触发提醒。
      for (const m of active) {
        const c = convo(team, m);
        if (!c.ask || c.askAt >= bootAt) continue;
        nudged.add(`${c.ask.id}|${c.ask.id}|member`);
        if (c.reply) nudged.add(`${c.ask.id}|${c.reply.id}|lead`);
      }
      team.idleNudgeInit = t; team.idleNudged = [...nudged].slice(-NUDGE_KEEP);
    }
    if (!active.length || (team.plans || []).some(p => p.status === 'pending')) return init;
    if (sessionState(team.leadSid) !== 'idle') return init;
    const leadTurnAt = Math.max(lastOutputAt(team.leadSid), Number(team.createdAt) || 0, ...msgs.filter(x => x.from === LEAD).map(x => Number(x.at) || 0));
    if (!leadTurnAt || t - leadTurnAt > STALE_LEAD_MS) return init;
    // 真休眠的会话会从运行表移除（sessionState 报 missing），有持久登记就仍算休眠；没有登记的是被关掉了，跳过。
    const sleeping = sid => { const st = sessionState(sid); if (st === 'dormant') return true; if (st !== 'missing') return false; try { return !!persistedSession?.(sid); } catch { return false; } };
    // 在途：还在排队、正在送、送达待核对（已过对账期限的不算，R1 P1-2：否则该成员被永久跳过）。
    const inFlight = x => !x.copy && !x.passive && (['queued', 'sending'].includes(x.state) || (x.state === 'unconfirmed' && !x.reconcileExpired));
    const leadPending = msgs.some(x => x.to === LEAD && inFlight(x) && x.wake !== false);
    const toMember = [], toLead = [];
    for (const m of active) {
      const st = sessionState(m.sid);
      if (!(st === 'idle' || sleeping(m.sid))) continue;
      if (msgs.some(x => (x.to === m.memberId || (x.from === m.memberId && x.to === LEAD)) && inFlight(x))) continue;
      const c = convo(team, m);
      if (!askDelivered(c.ask)) continue;
      if (c.replyAt < c.askAt) {
        const since = Math.max(c.askAt, lastOutputAt(m.sid));
        const key = `${c.ask.id}|${c.ask.id}|member`;
        if (t - since >= IDLE_TEAM_MS && !nudged.has(key)) toMember.push({ m, c, key, minutes: Math.round((t - since) / 60000) });
      } else if (!leadPending) {
        const since = Math.max(c.replyAt, lastOutputAt(team.leadSid));
        const key = `${c.ask.id}|${c.reply.id}|lead`;
        if (t - since >= IDLE_TEAM_MS && !nudged.has(key)) toLead.push({ m, c, key, minutes: Math.round((t - since) / 60000) });
      }
    }
    if (!toMember.length && !toLead.length) return init;
    for (const { m, c, key, minutes } of toMember) {
      nudged.add(key);
      enqueue(team, 'hub', m.memberId, `【Hub 提醒】负责人派的活${c.ask.seq ? `（#${c.ask.seq}）` : ''}你还没有向负责人回报，已空闲 ${minutes} 分钟（只在自己会话里答，负责人看不到）。做完就交卷：\`${deliverCmd()}\`。`, { nudgeKey: key });
    }
    if (toLead.length) {
      for (const x of toLead) nudged.add(x.key);
      const rows = toLead.map(({ m, c, minutes }) => `${m.memberId}（${m.title}）的${c.reply.deliver ? '交卷' : '回报'}${c.reply.seq ? ' #' + c.reply.seq : ''} 已等你 ${minutes} 分钟`);
      enqueue(team, 'hub', LEAD, `【待验收】${rows.join('；')}，成员都停着。验收通过就 dismiss --member <编号>；要返工就 send 具体要求；只知会不返工用 send --note。`, { wake: true, nudgeKey: toLead.map(x => x.key).join(',') });
    }
    team.idleNudged = [...nudged].slice(-NUDGE_KEEP);
    return true;
  }
  function markUnconfirmed(team, items, to, error) {
    const warning = '可能已送达，请先核对对方会话再决定是否重发';
    for (const item of items) { item.state = 'unconfirmed'; item.error = error ? `${String(error).slice(0, 200)}；${warning}` : warning; }
    // 能读原生记录的先对账，对上了就不打扰负责人；对不上（或读不到）才提示。
    if (reconcileUnconfirmed(team, items) === items.length) return;
    if (to !== LEAD) enqueue(team, 'hub', LEAD, `发给 ${to} 的消息${warning}。用 status 查看保留的正文。`);
  }
  // 待核对的消息按原生记录对账：发送之后对方记录里出现了这条正文 → 改判送达（reconciled='native-record'）。返回对上的条数。
  // 待核对最多对账 RECONCILE_MS（审查 #311 建议 3）：过期停止对账，发给负责人的提示一次「请核对」（发给成员的在标记时已提示过）。
  function reconcileUnconfirmed(team, items) {
    let hit = 0;
    const byTarget = new Map(), expired = [];
    for (const m of items) {
      if (m.state !== 'unconfirmed' || m.reconcileExpired) continue;
      if (now() - (Number(m.sendStartedAt) || Number(m.at) || now()) > RECONCILE_MS) { m.reconcileExpired = true; expired.push(m); continue; }
      const target = m.to === LEAD ? team.leadSid : (team.members || []).find(x => x.memberId === m.to)?.sid;
      if (!target) continue;
      if (!byTarget.has(target)) byTarget.set(target, []);
      byTarget.get(target).push(m);
    }
    for (const [sid, list] of byTarget) {
      let file = null;
      try { file = nativeTranscriptPath(sid); } catch {}
      const since = Math.min(...list.map(m => Number(m.sendStartedAt) || Number(m.at) || 0));
      // 每条带上它在投递正文里的编号标记「#123」（原样投递的开工消息没有标记，只按足够长的正文对）。
      const found = file ? NativeDelivery.findDelivered(file, list.map(deliveryProbe), since) : null;
      if (!found) continue;
      list.forEach((m, i) => {
        if (!found[i]) return;
        m.state = 'sent'; m.sentAt = now(); m.reconciled = 'native-record'; delete m.error; delete m.reconcile; hit++;
        // 对账改判送达的交卷也要补记送达时刻（白等消除 D3 / S2 P0-5 路径 A）：不补的话 deliverSentAt 永远缺，成员永不离队。
        if (m.to === LEAD) noteDeliverySent(team, [m]);
      });
    }
    // 交卷过期也没对上（R1 P1-3）：读得到负责人原生记录、确实没有 → 撤交卷并叫成员重交；读不到（Codex / Antigravity 负责人）
    // → 只给负责人留 passive 提示，不打扰成员、不重复交卷。
    const quiet = new Set();
    for (const m of expired) if (m.to === LEAD && m.deliver && lostDelivery(team, m, `${Math.round(RECONCILE_MS / 60000)} 分钟内没在负责人会话记录里对上`) === 'unreadable') quiet.add(m);
    const toLead = expired.filter(m => m.to === LEAD && !quiet.has(m));
    if (toLead.length) enqueue(team, 'hub', LEAD, `有 ${toLead.length} 条发给你的消息（${toLead.map(ref).join('、')}）送达待核对，${Math.round(RECONCILE_MS / 60000)} 分钟内没在你的会话记录里对上，可能没收到；请用 read --id 看原文，需要的话让发件人重发。`);
    return hit;
  }
  // 对话里只放清单、文件路径和读法；原文一字不丢（团队状态照存全文，read --id 照常可用）。
  function leadInboxLimit() {
    const configured = Number(getConfig()?.team?.leadInboxChars);
    return Number.isFinite(configured) && configured > 0 ? configured : LEAD_INBOX_CHARS;
  }
    const leadQuietRule = () => `\n对${approver}：成员消息不逐条转述，只在里程碑、坏消息、要他拍板时汇报，先答他最近的问题或离总目标还差多少。其余处理完只回一行 ${NO_UPDATE_MARK}。`;
  // 每批末尾的固定说明 4 小时内只给一次全文，其余批次给一行（近 10 天这段说明重复了 5787 次，占团队消息的 16%）。
  const FOOTER_FULL_EVERY_MS = 4 * 60 * 60 * 1000;
  function leadFooter(team, full) {
    if (!team.leadFooterAt || now() - team.leadFooterAt >= FOOTER_FULL_EVERY_MS) { team.leadFooterAt = now(); return full; }
    return `（规则同前；无里程碑、坏消息或待拍板只回 ${NO_UPDATE_MARK}）`;
  }
  function leadBatchText(team, batch) {
    const footerBefore = team.leadFooterAt;
    const full = formatBatch(team, batch, LEAD);
    const total = batch.reduce((n, m) => n + String(m.text || '').length, 0);
    if (total <= leadInboxLimit()) return full;
    // 落盘的原文里带了说明不算数：负责人会话里实际收到的是下面这份索引，由它决定给全文还是一行（Codex 复审 2026-11-15）。
    team.leadFooterAt = footerBefore;
    const inbox = path.join(dir(), team.leadSid, 'inbox');
    const file = path.join(inbox, `${new Date(now()).toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}-batch.md`);
    // 落盘失败（磁盘满、权限）就整批直送：宁可多占上下文，也不能让消息丢掉。
    try {
      fs.mkdirSync(inbox, { recursive: true });
      fs.writeFileSync(file, `# 团队消息原文 · ${batch.length} 条 · 共 ${total} 字\n\n${full}\n`, { encoding: 'utf8', flag: 'wx' });
    } catch (error) { logger.warn?.('[team] 长批次落盘失败，改为整批直送', error.message); return full; }
    for (const m of batch) m.inboxFile = file;
    const who = id => (id === 'hub' ? 'Hub' : id === LEAD ? '负责人' : `${id} ${memberById(team, id)?.title || ''}`.trim());
    // 按发送方合并成一行（回放：逐条索引行占团队注入 5%）；没有短号的旧消息照列长编号。
    const bySender = new Map();
    for (const m of batch) { if (!bySender.has(m.from)) bySender.set(m.from, []); bySender.get(m.from).push(m); }
    const indexLines = [...bySender].map(([from, ms]) => {
      const kinds = from === 'hub' ? '' : ['汇报', '留言'].map(k => [k, ms.filter(m => (m.wake === false ? '留言' : '汇报') === k).length]).filter(([, n]) => n).map(([k, n]) => ` · ${k} ${n}`).join('');
      return `- [${who(from)}] ${ms.length} 条${kinds} · ${ms.reduce((n, m) => n + String(m.text || '').length, 0)} 字 · ${ms.map(ref).join('、')}`;
    });
    const codex = /^codex(?:-resume)?$/.test(String(sessionManager.getSession(team.leadSid)?.kind || ''));
    const howTo = codex
      ? `共 ${total} 字。有原生子 Agent 就派它读完只回结论，没有就分段读。`
      : `共 ${total} 字。2 万字以内自己按成员分段读，超过才派原生子 Agent；只看结论和要你处理的事。`;
    const cmd = commandPath();
    return [`【团队消息 · ${batch.length} 条 · 原文已存文件】`,
      ...indexLines,
      `原文：${file}`, howTo,
      leadFooter(team, cmdLine(cmd, ['回复 hub-team send --to <成员编号> --message "…"', '单条原文 hub-team read --id <短号数字>']) + leadQuietRule())].join('\n');
  }
  // 组队 skill 版本提醒：负责人只在开工时读一次 skill，之后改的规则它不知道。版本变了在下一批消息开头提醒一次。
  let skillCache = null;
  function currentSkillVersion() {
    if (!skillFile) return null;
    try {
      const stat = fs.statSync(skillFile);
      if (skillCache?.mtimeMs !== stat.mtimeMs) {
        const match = /^v(\d+(?:\.\d+)+) · (\d{4}-\d{2}-\d{2})：(.+)$/m.exec(fs.readFileSync(skillFile, 'utf8'));
        skillCache = { mtimeMs: stat.mtimeMs, info: match ? { version: 'v' + match[1], date: match[2], summary: match[3].trim().replace(/[。.]$/, '') } : null };
      }
      return skillCache.info;
    } catch { return null; }
  }
  function skillUpdateNote(team) {
    const info = currentSkillVersion();
    if (!info || team.skillVersionSeen === info.version) return null;
    // 首次见到：开工晚于该版本的负责人读的就是它，只记下不提醒。
    if (!team.skillVersionSeen && Date.parse(info.date + 'T23:59:59+08:00') < Number(team.createdAt || 0)) { team.skillVersionSeen = info.version; return null; }
    return { version: info.version, line: `组队 skill 已更新到 ${info.version}：${info.summary.slice(0, 120)}，请重读相关章节。` };
  }
  function formatBatch(team, batch, to) {
    const name = id => (id === 'hub' ? 'Hub' : id === LEAD ? '负责人' : `${id} ${memberById(team, id)?.title || ''}`.trim());
    // 抄送按交流双方合并，原消息编号全部保留；旧版抄送不猜关联，原样展示。
    const groups = new Map(), notices = [];
    for (const m of batch) {
      if (to === LEAD && m.copy && m.sourceId && m.copyTo) {
        const key = `${m.from}:${m.copyTo}`;
        if (!groups.has(key)) { const group = { items: [] }; groups.set(key, group); notices.push(group); }
        groups.get(key).items.push(m);
      } else notices.push({ items: [m] });
    }
    // 收件人是中层（自己也带队）：上级队的编号写成「上#12」，免得和它本队的 #12 混淆（read --id 上12）。
    const mid = to !== LEAD && !!teamOfLead(memberById(team, to)?.sid);
    const ref = m => (mid ? '上' : '') + refOf(m), srcRef = m => (mid ? '上' : '') + srcRefOf(m);
    const named = new Set(); // 同一批里成员标题只在第一次出现时写全（回放：重复标题占团队注入约 6%）
    const tag = id => { if (id === 'hub' || id === LEAD || named.has(id)) return id === 'hub' || id === LEAD ? name(id) : id; named.add(id); return name(id); };
    const lines = notices.map(({ items }) => {
      const m = items[items.length - 1];
      const stamp = `${ref(m)} ${formatAbsoluteTime(m.at, now())}`;
      const text = items.length > 1
        ? `（抄送汇总）${m.from}→${m.copyTo} ${items.length} 条，最新：${m.text.replace(/^（抄送）[^：]*：/, '')}\n（只是最新一条的摘要，判断前读原文 ${items.map(srcRef).join('、')}）`
        : `${m.text}${m.sourceId ? '（原文 ' + srcRef(m) + '）' : ''}`;
      return `- [${tag(m.from)}${m.wake === false ? ' · 留言' : ''}] ${stamp}\n${text}`;
    });
    const cmd = commandPath();
    if (to === LEAD) return [`【团队消息 · ${notices.length} 条】`, ...lines, '',
      leadFooter(team, '普通告知无需回执。' + cmdLine(cmd, ['原文 hub-team read --id <短号数字>', '回复 hub-team send --to <成员编号> --message "…"（只知会、不返工加 --note，不叫醒也不清它的交卷）', '全队 hub-team status']) + leadQuietRule())].join('\n');
    return [`【团队消息 · ${notices.length} 条】`, ...lines, '',
      `普通告知无需回执；处理旧消息先核对编号和当前任务。读完整原文：\`"${cmd}" read --id ${mid ? '上<短号数字>' : '<短号数字>'}\`。`,
      // 成员侧攒批后一批可能来自多位发件人（A1）：回复提示按发件人列出，不只写第一条的。
      `回复：\`"${cmd}" send --to ${[...new Set(batch.map(m => (m.from === 'hub' ? LEAD : m.from)))].join(' 或 ')} --message "…"\`。`,
      // 白等消除 D6：成员批次页脚给出可直接复制的交卷命令（旧页脚只给普通回复，成员照抄后漏 --deliver）。
      `做完交卷：\`${deliverCmd()}\`。`].join('\n');
  }
  async function interruptNow(team, item, target) {
    const lock = lockOf(team, item.to);
    sending.add(lock); item.state = 'sending'; item.sendStartedAt = now(); save(team);
    try {
      const result = await injectPrompt(target.sid, `## 负责人追加指示（${item.id}）\n${item.text}\n\n按这条指示调整当前工作，不重做已完成的部分。`);
      if (result?.uncertain) markUnconfirmed(team, [item], item.to);
      else if (result?.accepted) { item.state = 'sent'; item.sentAt = now(); item.via = 'interrupt'; }
      else {
        item.state = 'failed'; item.error = result?.message || result?.error || '插话未发送';
        enqueue(team, 'hub', LEAD, `发给 ${item.to} 的消息没送达：${item.error}。用 status 查看保留的正文。`);
      }
    } catch (error) { markUnconfirmed(team, [item], item.to, error.message); }
    finally { sending.delete(lock); save(team); }
  }

  // ---- 其他动作 ----
  function status(callerSid) {
    const found = callerCtx(callerSid);
    if (!found) return { team: null, note: `你还不在任何团队里。当负责人：先用 accounts 看可用账号，再用 propose 提交招人计划，等${approver}批准。` };
    const { team, member } = found;
    const mine = (team.messages || []).filter(m => m.to === member.memberId || m.from === member.memberId);
    // 中层（2026-12-07）：下面是你自己这队；upstream 是你在上级队里的身份，send --to lead 发给上级。
    const up = member.memberId === LEAD ? teamOfMember(callerSid) : null;
    const upstream = up ? { leadSid: up.team.leadSid, leadTitle: String(sessionManager.getSession(up.team.leadSid)?.title || up.team.leadSid.slice(0, 8)).slice(0, 40), you: up.member.memberId,
      note: `你是中层：本队成员用 send --to m1… 联系；send --to lead 发给你的上级（你在上级队里是 ${up.member.memberId}），交付同样 --to lead --deliver。` } : null;
    return {
      you: member.memberId, leadSid: team.leadSid, ...(upstream ? { upstream } : {}),
      members: [{ memberId: LEAD, title: sessionManager.getSession(team.leadSid)?.title || '负责人', state: sessionState(team.leadSid) }]
        .concat((team.members || []).map(m => ({ memberId: m.memberId, title: m.title, role: m.role, kind: m.kind, account: m.account, ...(m.model ? { model: m.model } : {}), runtime: runtimeOf(m.sid), status: m.status,
          state: ['dismissed', 'queued'].includes(m.status) ? m.status : displayState(m.sid),
          ...(m.access === 'read' ? { access: 'read' } : {}),
          ...(m.worktree?.path ? { worktree: { path: m.worktree.path, branch: m.worktree.branch, base: m.worktree.base } } : m.worktree?.error ? { worktreeError: m.worktree.error } : {}),
          ...(displayState(m.sid) === 'error' && !['dismissed', 'queued'].includes(m.status) ? { error: `${runtimeIssue(m.sid).label}：${String(runtimeIssue(m.sid).message || '').slice(0, 200)}`, note: '先看 error 和终端最后一屏查原因，再 restart、换号或换后端补派' } : {}),
          ...channelOf(m.sid),
          ...(m.manual ? { manual: true } : {}), ...(m.deliveredAt ? { delivered: true } : {}), ...(m.dismissReason ? { dismissReason: m.dismissReason } : {}) }))),
      working: { cap: maxWorking(), machineCap: maxWorkingTotal(), memberCap: maxMembers(), memory: resourceStatus().memory || null, team: workingIn(team).map(m => m.memberId), machine: workingTotal(),
        queued: (team.members || []).filter(m => m.status === 'queued').map(m => m.memberId),
        ...(workingElsewhere(team).length ? { elsewhere: workingElsewhere(team) } : {}) },
      plans: member.memberId === LEAD ? (team.plans || []).map(p => ({ id: p.id, status: p.status, size: p.members.length, note: p.note || '' })) : undefined,
      grants: team.grants,
      pendingForYou: mine.filter(m => m.to === member.memberId && m.state === 'queued').map(m => ({ id: m.id, ...(m.seq ? { seq: m.seq } : {}), at: m.at, from: m.from, text: m.text, sourceId: m.sourceId, bodyPath: m.bodyPath, wake: m.wake !== false })),
      undelivered: mine.filter(m => m.from === member.memberId && ['queued', 'failed', 'unconfirmed'].includes(m.state)).map(m => {
        const act = m.state === 'queued' ? activityInfo(memberById(team, m.to)?.sid) : null;
        return { id: m.id, ...(m.seq ? { seq: m.seq } : {}), to: m.to, state: m.state, text: m.text.slice(0, 200), error: m.error || m.channelHold || '',
          waitedMin: Math.max(0, Math.floor((now() - (Number(m.at) || now())) / 60000)), ...(act?.text ? { targetActivity: act.text } : {}) };
      }),
    };
  }
  function channelOf(sid) {
    const st = ChannelCollab.channelStateOf(sessionManager, sid);
    if (!st) return {};
    const hold = ChannelCollab.channelHold(sessionManager, sid);
    const activity = SessionActivity.activityText(SessionActivity.describe(sessionManager, sid, now()), now());
    return { channel: st.channel, ...(hold ? { channelHold: hold.message } : {}), ...(activity ? { activity } : {}) };
  }
  function runtimeOf(sid) {
    const s = sessionManager.getSession(sid);
    if (!s) return null;
    return { source: 'Hub 会话登记值，未独立核验 CLI 实际生效配置',
      account: s.codexProfile || s.claudeProfile || s.antigravityProfile || s.codeagentPoolAccount || null, model: s.currentModel?.id || s.model || null,
      effort: s.effort || null, cwd: s.cwd || null,
      lastOutputMinAgo: lastOutputAt(sid) ? Math.floor((now() - lastOutputAt(sid)) / 60000) : null };
  }
  async function restart(callerSid, args) {
    if (frozen) throw Error('Hub 正在关闭');
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能重启成员');
    const m = memberById(team, String(args.memberId || ''));
    if (!m || m.memberId === LEAD) throw Error('memberId 写成员编号');
    const fresh = neverStarted(team, m);
    // 已离线/休眠的成员没有可重启的进程：按自动拉起的同一条路径拉起（从没开始过对话的按首次启动）。
    if (!alive(m.sid)) {
      if (!(await revive(team, m, { force: true }))) throw Error(`没能拉起 ${m.memberId}：${revival.get(m.sid)?.error || '原因未知'}`);
      setImmediate(() => flush(team).catch(() => {}));
      return { ok: true, note: fresh ? '已按原配置首次启动；排队的消息会自动补送。' : '已拉起（接着原会话历史）；排队的消息会自动补送。' };
    }
    if (typeof restartSession !== 'function') throw Error('当前 Hub 不支持重启成员');
    const result = await restartSession(m.sid, restartOverrides(team, m));
    if (result?.ok === false || result?.error) throw Object.assign(Error(result.message || result.error || '重启失败'), { code: result.error });
    if (result?.ok !== true && !(result?.id === m.sid && sessionManager.getSession(m.sid))) throw Error('Hub 未确认会话已重启');
    return { ok: true, note: fresh ? '它还没开始过对话：已按原配置重新首次启动，排队的开工消息会自动补送。' : '已重启（接着原会话历史）；需要的话再 send 一条让它继续。' };
  }
  // 同一分工和任务交给新成员；账号不沿用，由 Hub 按挑号规则重挑并避开原账号。
  async function replace(callerSid, args) {
    if (frozen) throw Error('Hub 正在关闭');
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能换人');
    const m = memberById(team, String(args.memberId || ''));
    if (!m || m.memberId === LEAD) throw Error('memberId 写成员编号');
    const plan = (team.plans || []).find(p => p.id === m.planId);
    const spec = plan?.members?.find(x => x.memberId === m.memberId);
    if (!spec || !spec.task) throw Error(`${m.memberId} 找不到原招人计划（可能是手动加入的），请用 propose 重新招`);
    // 赛马参赛者换人后新人不算原赛马的参赛者，汇总会提前结算（复审 P2）：赛马里用 restart。
    if (plan.race) throw Error(`${m.memberId} 是赛马参赛者，不能 replace（新人不计入这场赛马）；请用 restart --member ${m.memberId}`);
    // 计划里没记账号（沿用了 Hub 默认号）时，按会话实际用的号避开（复审 P1）。
    // 会话里可能已经换过号：以会话实际在用的号为准，名册里的只作兜底（复审 P1）。
    const live = m.sid ? recallableSession(m.sid) : null;
    const oldAccount = (spec.kind === 'codex' ? live?.codexProfile : spec.kind === 'gemini' ? (live?.antigravityProfile || live?.antigravitySubscriptionProfile) : spec.kind === 'claude' ? live?.claudeProfile : '') || m.account || '';
    const next = { role: spec.role, task: spec.task, kind: spec.kind, title: String(spec.title || m.title || spec.role).replace(/·换\d*$/, '') + '·换', fresh: true,
      ...(spec.cwd ? { cwd: spec.cwd } : {}), ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}),
      ...(spec.access === 'read' ? { access: 'read' } : {}), ...(spec.worktree === false ? { worktree: false } : {}) };
    // 先招新人、建成再请离原成员（复审 P1）：新人没建成时原成员原样保留，可以直接重跑 replace。
    // 同一成员并发 replace 只放行一次（复审 P2）。
    const lockKey = m.sid || m.memberId;
    if (replacingNow.has(lockKey)) throw Error(`${m.memberId} 正在换人，等这次结果`);
    if (m.status === 'dismissed') throw Error(`${m.memberId} 已离队，不用 replace；要补人用 propose`);
    // 防并发标记只放内存、不落盘：失败或 Hub 重启后不会把成员永久锁成「正在换人」（复审第三轮 P1）。
    replacingNow.add(lockKey);
    let result;
    try { result = await propose(callerSid, { goal: `接替 ${m.memberId}（${m.title}）`, members: [next] }, { replacing: m.memberId, ...(oldAccount ? { avoidAccounts: { [spec.kind]: [oldAccount] } } : {}) }); }
    finally { replacingNow.delete(lockKey); }
    // 只有新人当场建成才请离原成员（复审 P1）：排队中、待人工批准、建失败都撤掉这次的新单，原成员原样保留。
    const ok = result?.status === 'approved' && !(result.failed || []).length && (result.created || []).length;
    if (!ok) {
      if (result?.planId) {
        const p2 = team.plans.find(p => p.id === result.planId);
        if (p2?.status === 'pending') { p2.status = 'withdrawn'; p2.decidedAt = now(); p2.note = 'replace 未能当场建成新成员'; }
      }
      for (const id of result?.queued || []) { const q = team.members.find(x => x.memberId === id && x.status === 'queued'); if (q) { q.status = 'dismissed'; q.dismissedAt = now(); q.dismissReason = 'queued-cancelled'; } }
      save(team);
      const why = result?.status === 'pending' ? '当前是人工批准模式，replace 不能当场建人，请用 propose 提计划'
        : (result?.queued || []).length ? '开工名额已满，新成员只能排队' : (result?.failed || []).join('；') || '原因未知';
      throw Error(`没能当场招到接替 ${m.memberId} 的新成员（${why}）；${m.memberId} 原样保留，可稍后重试 replace 或用 restart`);
    }
    if (m.status !== 'dismissed') dismiss(callerSid, { memberId: m.memberId }, { replacedBy: result.created[0] });
    const wt = m.worktree?.path || spec.worktreeInfo?.path;
    return { ...result, replaced: m.memberId, note: `${m.memberId} 已离队；${result?.note || ''}${wt ? `。原成员的工作目录保留在 ${wt}，新成员从头开工，需要的话在任务里告诉它先看那里` : ''}` };
  }
  function dismiss(callerSid, args, { replacedBy = null } = {}) {
    const team = teamOfLead(callerSid);
    if (!team) throw Error('只有负责人能让成员离队');
    const id = String(args.memberId || '');
    const waiting = (team.members || []).find(x => x.memberId === id && x.status === 'queued');
    if (waiting) {
      // 还在排队的：没有会话，直接撤掉名额。
      waiting.status = 'dismissed'; waiting.dismissedAt = now(); waiting.dismissReason = 'queued-cancelled';
      save(team);
      return { ok: true, suspended: false, note: `${id} 还没开工，已从排队里撤掉。` };
    }
    const m = memberById(team, id);
    if (!m || m.memberId === LEAD) throw Error('memberId 写成员编号');
    m.status = 'dismissed'; m.dismissedAt = now(); m.suspendPending = true;
    if (replacedBy) m.replacedBy = replacedBy;
    team.grants = team.grants.filter(g => !g.split(':').includes(m.memberId));
    // 还在排队的消息：退回发件方或转给接手成员，不再到 flush 时静默判「收件人已离队」（A5）。
    const bounced = bounceQueued(team, m.memberId);
    const suspended = suspendDismissed(team, m);
    save(team);
    const bounceNote = bounced ? (replacedBy ? `它还没收到的消息已转给 ${replacedBy}。` : '它还没收到的消息已退回发件方。') : '';
    return { ok: true, suspended, note: (suspended
      ? `已离队并休眠：进程已退出、内存已释放，会话保留在侧栏，${approver}点开即可恢复。`
      : `已离队：不再收发团队消息；它手头这一轮结束后 Hub 会自动休眠它，会话保留在侧栏，${approver}可以自己关闭。`) + bounceNote };
  }
  // 由心跳每分钟再试，空下来就休眠；会话本身保留，点开即恢复。
  function suspendDismissed(team, m) {
    // 带着在队下级的会话（中层）离队后不休眠：它还要管下级（2026-12-07 多级树）。
    // 下级都离队后再休眠（复审 r1 #6）：保留 suspendPending，心跳每分钟重试，等它不再带人。
    if (m.sid && hasLiveChildren(m.sid)) { if (m.suspendError !== 'has-live-children') { m.suspendError = 'has-live-children'; save(team); } return false; }
    // 复审 r2 #4：离队后它可能又入队（本队重新挂接成新编号、或挂到别的队）：现任上级不是这条记录，就不再由这里让它休眠。
    if (m.sid) { const cur = teamOfMember(m.sid); if (cur && cur.member !== m && TeamTree.isLive(cur.member)) { delete m.suspendPending; delete m.suspendError; save(team); return false; } }
    if (!m.sid || !sessionManager.getSession(m.sid) || sessionManager.getSession(m.sid).status === 'dormant') { delete m.suspendPending; return false; }
    if (typeof sessionManager.suspendSession !== 'function') { delete m.suspendPending; return false; }
    let result;
    const reason = m.dismissReason === 'delivered' ? 'team-delivered' : 'team-dismissed';
    try { result = sessionManager.suspendSession(m.sid, { reason, excludeFocused: true, excludePinned: true }); }
    catch (error) { logger.warn?.('[team] 离队休眠失败', m.sid, error.message); return false; }
    if (result?.ok) { delete m.suspendPending; delete m.suspendError; m.suspendedAt = now(); save(team); return true; }
    const error = result?.error || 'unknown';
    if (m.suspendError !== error) { m.suspendError = error; save(team); }
    if (!['pty-turn-unfinished', 'native-turn-unfinished', 'native-session-id-missing', 'suspend-pending', 'focused',
      'channel-handoff-pending', 'channel-unknown-tool'].includes(error)) { delete m.suspendPending; save(team); }
    return false;
  }
  // 交付即收工（2026-11-09）：成员 --deliver 的交付消息已送进负责人会话、负责人这一轮处理完（不在运行）且过了
  // RELEASE_AFTER_ACK_MS，又没再给它派活、它自己也停下了 → 离队并休眠。负责人之后再 send 给它，Hub 叫回原会话。
  function raceDir(team, plan) { return path.join(dir(), 'race', team.leadSid, plan.id); }
  // 赛马交齐了就出成绩单（重启后 scoring 状态会重做一次）。
  // 2026-11-25 后台开销：getConfig 每次同步读整份 config.json。先按赛马/状态/出分中筛掉历史计划，
  // 只有仍要判断的赛马才取掉队时限；一轮心跳的所有团队共用一份（raceCtx），下一轮再取最新值。
  function raceStragglerCtx() {
    let ms = null;
    return () => ms ?? (ms = Math.max(1, Number(getConfig()?.team?.raceStragglerMinutes) || TeamRace.STRAGGLER_MS / 60000) * 60000);
  }
  function checkRaces(team, stragglerOf = raceStragglerCtx()) {
    for (const plan of team.plans || []) {
      if (!plan.race || plan.status !== 'approved' || plan.raceState === 'done' || scoring.has(plan.id)) continue;
      const stragglerMs = stragglerOf();
      if (!TeamRace.ready(team, plan, { now: now(), stragglerMs })) continue;
      const late = TeamRace.stragglers(team, plan).map(m => m.memberId);
      scoring.add(plan.id); plan.raceState = 'scoring'; save(team);
      TeamRace.score({ team, plan, dir: raceDir(team, plan) }).then(({ file, rows }) => {
        plan.raceState = 'done'; plan.raceCard = file;
        const racers = TeamRace.planMembers(team, plan).filter(m => m.raceDeliveryPath).map(m => m.memberId);
        enqueue(team, 'hub', LEAD, TeamRace.leadMessage({ plan, file, rows, cmd: commandPath(), late, stragglerMin: stragglerMs / 60000 }), { wake: true, immediate: true, raceMembers: racers });
      }).catch(error => logger.warn?.('[team] 赛马成绩单失败', error.message)).finally(() => scoring.delete(plan.id));
    }
  }
  function releaseDelivered(team, t) {
    const released = [];
    for (const m of team.members || []) {
      if (m.status !== 'active' || !m.deliveredAt || !m.deliverSentAt || t - m.deliverSentAt < RELEASE_AFTER_ACK_MS) continue;
      if (sessionState(team.leadSid) === 'running') continue;
      // 只看正式消息（A6）：passive 旁听通知（开放/收回、额度说明）不挡离队，离队时随退信一并撤掉。
      if ((team.messages || []).some(x => x.to === m.memberId && !x.passive && (x.state === 'queued' || x.state === 'sending'))) continue;
      if (sessionState(m.sid) === 'running') continue;
      // 中层交付后不离队（2026-12-07 多级树）：它自己还有在队、排队的成员或待批计划时，离队休眠会让下级没人管；等它的下级都收尾再说。
      if (hasLiveChildren(m.sid)) continue;
      m.status = 'dismissed'; m.dismissedAt = t; m.dismissReason = 'delivered'; m.suspendPending = true;
      for (const key of ['deliveredAt', 'deliverMsgId', 'deliverSentAt']) delete m[key];
      team.grants = (team.grants || []).filter(g => !g.split(':').includes(m.memberId));
      bounceQueued(team, m.memberId);
      suspendDismissed(team, m);
      released.push(m.memberId);
    }
    if (!released.length) return false;
    enqueue(team, 'hub', LEAD, `${memberList(released)} 已交付，已离队休眠；要返工直接 send 给它，Hub 叫回原会话。`, { wake: false, passive: true });
    return true;
  }

  // 交付自检在发送事务之前异步做完：git 慢也只是这次交卷晚一点回，不卡主进程、不占着团队存档。
  async function deliveryPrecheck(callerSid) {
    const caller = teamOfMember(callerSid)?.member;
    if (!caller?.worktree?.path || caller.access === 'read') return null;
    try { return deliveryCheck(await inspectWorktree(caller.worktree)); } catch { return null; }
  }
  async function invoke(callerSid, action, args = {}) {
    if (!safeSid(callerSid) || !sessionManager.getSession(callerSid)) throw Error('调用者不是本 Hub 的会话（缺 CLAUDE_HUB_SESSION_ID）');
    switch (action) {
      case 'status': return status(callerSid);
      case 'accounts': return accounts();
      case 'propose': return propose(callerSid, args);
      case 'send': {
        // 回执带 Hub 实际收到的字数，发送端（scripts/hub-team.js）拿它和原文核对有没有被截断（2026-12-03）。
        const r = await send(callerSid, args, args.deliver === true ? await deliveryPrecheck(callerSid) : null);
        return r && typeof r === 'object' ? { ...r, receivedChars: String(args.message || '').length } : r;
      }
      case 'cancel': return cancel(callerSid, args);
      case 'read': return read(callerSid, args);
      case 'allow': return allow(callerSid, args);
      case 'restart': return restart(callerSid, args);
      case 'dismiss': return dismiss(callerSid, args);
      case 'replace': return replace(callerSid, args);
      case 'pass': if (!memberGuard) throw Error('成员权限守卫没有启动'); return memberGuard.pass(callerSid, args);
      default: throw Error('未知动作；可用：status / accounts / propose / send / cancel / read / allow / pass / restart / dismiss');
    }
  }

  function tick() {
    if (frozen) return;
    try { watch(); } catch (error) { logger.warn?.('[team] 心跳巡检失败', error.message); }
    try { quotaWatch(); } catch (error) { logger.warn?.('[team] 额度巡检失败', error.message); }
    const stragglerOf = raceStragglerCtx();
    for (const team of teams.values()) { try { checkRaces(team, stragglerOf); } catch (error) { logger.warn?.('[team] 赛马巡检失败', error.message); } }
    if ([...teams.values()].some(t => (t.members || []).some(m => m.status === 'queued'))) fillSlots().catch(() => {});
    for (const team of teams.values()) flush(team).catch(error => logger.warn?.('[team] 投递失败', error.message));
  }
  function start() {
    load();
    if (!timer) { timer = setInterval(tick, TICK_MS); timer.unref?.(); reviveAfterRestart(); }
  }
  function stop() { clearInterval(timer); timer = null; }

  // 不点名账号的后端（千问、智谱、Kimi、DeepSeek 等）：给出 Hub 新建会话的默认模型，供负责人写计划时参考。
  function otherKinds() {
    const config = getConfig();
    return KINDS.filter(k => !ACCOUNT_KINDS.includes(k) && k !== 'powershell' && require('../../core/distribution').kindAllowed(k)).map(kind => {
      let model = null; try { model = creationDefaults(kind, config).model || null; } catch {}
      return { kind, label: AI_KINDS.getKindLabel(kind), defaultModel: model, account: '不点名账号，沿用 Hub 新建会话的默认配置' };
    });
  }
  function accounts() {return company ? {...listAccounts(),note:'id 填进计划 account，model 从该账号 models 清单选择；省略 model 沿用账号设置。用户在批准时可改账号和模型。'} : {...listAccounts(),otherKinds:otherKinds(),note:'kind=claude 用 claude.rows，kind=codex 用 codex.rows，kind=gemini（Antigravity，也可写 antigravity / agy）用 gemini.rows；rows 兼容旧版，仅含 Claude。account 填 id，也可写看板标签或「账号2」；留空跟随 Hub 默认账号；plenty=true 表示余量充足。其余后端见 otherKinds（qwen / glm / kimi / deepseek-acp 等）：不写 account，沿用 Hub 新建会话的默认配置；codeagent 只在公司版可用。不写 model/effort 用 Hub 默认模型与思考深度；用户点名时写进成员的 model（如 claude-opus-5-5、gpt-6.1-sol、gemini-4-neon-high；其他后端的可选模型用 hub models 查）和 effort，速度档仍用默认。负责人计划按用户规则自动批准（额度读不到只提醒不拦；点名号不存在，或号本身用不了——会员到期、封禁、登录过期——当场失败、不留待批单；点名风控观察、暂停、共享号、额度低照常批准并提示），10 分钟内重交相同计划只回原结果。order 使用统一规则：排除风控、暂停、异常、耗尽；共享号（shared）仍可选、排在非共享号之后，尽量避开的排最后；Pro 充足优先，其次 5X；同等先会话少，再 7d 快重置。'};}
  function setLineageGuard(guard) { lineageGuard = guard || null; }
  function setHubNotes(notes) { hubNotes = notes || null; }
  function setMemberGuard(guard) { memberGuard = guard || null; }
  return { start, stop, invoke, decide, accounts, listTeams, listRosters, attachMember, adoptHubChild, attachSessions, detachSession, createParent, teamTree, setBriefer, treeDepthOf: sid => tree.depthOf(sid), treeOf: () => tree, isFrontSid, setLineageGuard, setHubNotes, setMemberGuard, registerLead, leadOptions, teamOfLead, teamOfMember, notifyLead, messageState, onTurnEvent, flush: lead => { const t = teamOfLead(lead); return t ? flush(t) : null; },
    freeze: () => { frozen = true; }, unfreeze: () => { frozen = false; }, watch: () => { lastWatch = 0; watch(); }, tick, reviveAfterRestart, fillSlots };
}

module.exports = { createTeamService, isUrgent, MAX_MEMBERS, MAX_WORKING_MEMBERS, MAX_WORKING_TOTAL, RELEASE_AFTER_ACK_MS, NOTICE_LIMIT, LEAD_INBOX_CHARS };
