'use strict';
const { getSessionRuntimeTruth } = require('./session-runtime-truth');
const { hasStreamDisconnectIssue } = require('./stream-disconnect');

//   规则              亮红                          自动撤下 / 降为灰色
//   patrolStall       巡逻器判疑似停住               开工即不显示；点开看过 → 灰；巡逻器判不再停住 → 撤
//   failed            本轮执行失败                   新一轮成功 → 撤；点开看过 → 灰；之后账号重新登录/换号（登录、额度类）→ 灰；
//                                                    额度报错写的重置时间已过 → 灰
//   connectionIssue   PTY 输出里认出断连             新提交/新回合完成 → 撤（renderer 清 connectionIssue）；点开 → 撤
//   unfinishedTurn    上轮没做完进程就停了           新一轮开工/收工 → 撤；点开看过 → 灰
//   native 断开       结构化进程在回合中途断开       连接恢复 → 撤；点开看过 → 灰。
//   提交/停止待核对   没拿到原生确认                 拿到确认 → 撤；点开看过 → 灰
// 「忽略」只清显示标记（同一条问题不再显示），不改会话内容；问题再次发生（键变了）照常亮红。
// 这是投影，不写运行状态；确认记录只在本模块的显示标记库里（renderer 用 localStorage 持久化）。

const ACK_LIMIT = 1000;
const store = { acks: new Map(), firstSeen: new Map(), accountFixed: new Map(), episodes: new Map(), defaults: {}, defaultsLoaded: {}, save: null, revision: 0 };
// 侧栏分类按会话字段缓存；标记库一变（看过、忽略、换号）就抬修订号，让缓存失效。
// 额度报错写的重置时间到点时，显示会从红变灰，但会话对象没变、分类缓存不知道：到点就抬修订号（审查 P2）。
function runtimeIssueAckRevision(now = Date.now()) {
  if (store.nextFlipAt && now >= store.nextFlipAt) { store.nextFlipAt = 0; store.revision++; }
  return store.revision;
}

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > ACK_LIMIT) map.delete(map.keys().next().value);
}

// renderer 启动时注入：load() 返回 [[key, {mode, at}], …]；save(entries) 落盘。
function configureRuntimeIssueAcks({ load = null, save = null } = {}) {
  store.save = typeof save === 'function' ? save : null;
  if (typeof load === 'function') {
    try {
      for (const [key, value] of load() || []) {
        if (key && value && (value.mode === 'seen' || value.mode === 'ignored')) remember(store.acks, String(key), { mode: value.mode, at: Number(value.at) || 0 });
      }
    } catch {}
    store.revision++;
  }
}
function persistAcks() {
  if (!store.save) return;
  try { store.save([...store.acks.entries()]); } catch {}
}
function resetRuntimeIssueAcks() {
  store.acks.clear(); store.firstSeen.clear(); store.accountFixed.clear(); store.episodes.clear(); openEpisodeSids.clear(); store.defaults = {}; store.defaultsLoaded = {}; store.nextFlipAt = 0; store.save = null; store.revision++;
}
// 账号重新登录成功：只把用这个号（服务商 + 账号 id）的会话里、此前的登录 / 额度类失败降为灰色提示。
// 别的号登录、增删账号、切换启动默认号都不影响（W-G 审查 P1：原来一个全局标记会把所有号的失败一起变灰）。
const FAMILY = { claude: 'claude', 'claude-resume': 'claude', codex: 'codex', 'codex-resume': 'codex', gemini: 'gemini', 'gemini-resume': 'gemini', antigravity: 'gemini' };
function accountKey(provider, profileId) {
  const family = FAMILY[String(provider || '')] || null;
  return family ? `${family}:${String(profileId || 'default')}` : null;
}
// Codex 会话没写账号时跟随全局当前生效的号（W-G 审查第 2 轮 P2）；renderer 读配置后注入并随切换更新。
function setDefaultAccounts(defaults = {}) {
  let changed = false;
  for (const family of ['claude', 'codex', 'gemini']) {
    if (defaults[family] === undefined) continue;
    const value = defaults[family] ? String(defaults[family]) : null;
    if (store.defaults[family] !== value || !store.defaultsLoaded[family]) { store.defaults[family] = value; changed = true; }
    store.defaultsLoaded[family] = true;
  }
  if (changed) store.revision++;
  return changed;
}
function sessionAccountKey(session) {
  const family = FAMILY[String(session && session.kind || '')];
  const own = family === 'claude' ? session.claudeProfile : family === 'codex' ? session.codexProfile
    : family === 'gemini' ? session.antigravityProfile : null;
  // 只有 Codex 没写账号时跟随全局号；Claude 老会话归原来的号、不跟启动默认号走，按 default 算。
  // 全局 Codex 号还没读到（Hub 启动时侧栏先画、配置后到）：说不清用的哪个号，返回 null，不记首次账号、不做比对
  // （W-G 第 5 轮 Claude 方 P1：原来先记成默认号，配置到了对不上就判「换了号」变灰，真失败被藏）。
  if (family === 'codex' && !own && !store.defaultsLoaded.codex) return null;
  return family ? accountKey(family, own || (family === 'codex' ? store.defaults.codex : null) || 'default') : null;
}
// 账号中心的连接编号 → 服务商:账号（claude / claude-<id>、codex-<id>、gemini-cli / gemini-<id>）。
function accountKeyFromConnection(id, profileId = null) {
  const s = String(id || '');
  if (s === 'claude') return accountKey('claude', 'default');
  if (s === 'codex') return accountKey('codex', profileId || 'default');
  if (s.startsWith('claude-')) return accountKey('claude', profileId || s.slice(7));
  if (s.startsWith('codex-')) return accountKey('codex', profileId || s.slice(6));
  if (s === 'gemini-cli') return accountKey('gemini', 'default');
  if (s.startsWith('gemini-')) return accountKey('gemini', profileId || s.slice(7));
  return null;
}
function noteAccountFixed(provider, profileId, at = Date.now()) {
  const key = accountKey(provider, profileId);
  if (!key) return false;
  remember(store.accountFixed, key, Number(at) || Date.now());
  store.revision++;
  return true;
}

const AUTH_RE = /\b401\b|\b403\b|\/login|OAuth|authenticat|token (?:revoked|expired)|登录|授权|凭据/i;
const QUOTA_RE = /hit your .{0,20}limit|usage limit|rate limit|limit · resets|resets \d|quota|额度|限额|\b429\b/i;
function accountClass(text) {
  const s = String(text || '');
  // 先认额度：额度报错常带「/login」「登录」字样（提示换号重登），先认登录会让同号重登误藏额度问题（第 8 轮）。
  if (QUOTA_RE.test(s)) return 'quota';
  if (AUTH_RE.test(s)) return 'auth';
  return null;
}
function quotaResetPassed(text, since, now) {
  let at = null;
  try { at = require('./auto-resume/quota-reset').parseResetAt(text, since); } catch {}
  if (!at) return false;
  if (now >= at) return true;
  // 还没到点：记下最近一次到点时间，到点时让侧栏分类缓存失效。
  if (!store.nextFlipAt || at < store.nextFlipAt) store.nextFlipAt = at;
  return false;
}

// 会话走终端（PTY 冷接/挂接、终端兜底）：Hub 对外把 nativeRuntime.connection 呈现为 disconnected
function onTerminalChannel(session) {
  return (session.agentRuntime === 'pty' && !session.runtimeBackend)
    || (session.channelPrimary === 'structured' && (session.channel === 'pty' || session.channel === 'pty-attached'));
}
const SETTLED = new Set(['completed', 'idle', 'interrupted']);
const EXPECTED_DISCONNECT = /Hub 已重新启动|等待核对|后台活动仍在进行|用户回合已单独结算|空闲|交接|休眠|换号|切换账号|已关闭|正在连接|启动已取消/;

// 写在「失败」里、其实不是故障的原因：后台活动仍在跑（回合已单独结算）、Hub 重启后的归属 / 会话核对。
const BENIGN_FAILURE = /后台活动仍在进行|用户回合已单独结算|Hub 已重新启动|归属核对超时|等待核对/;
function benignFailure(message) {
  const s = String(message || '');
  if (!BENIGN_FAILURE.test(s) || accountClass(s)) return null;
  return /后台活动|单独结算/.test(s) ? '后台活动仍在跑，不是故障' : 'Hub 重启后的核对，重开会话即恢复';
}

function sid(session) { return String(session.id || session.hubId || ''); }
// 报错原文的短指纹：去掉数字（重试计数、倒计时、端口、时间）和多余空白，再做一个 32 位哈希。
function fingerprint(text) {
  const norm = String(text || '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 400);
  let h = 2166136261;
  for (let i = 0; i < norm.length; i++) { h ^= norm.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

// 原始问题（不看确认记录），按显示优先级排好的全部条目。key 标识「这一次」问题：同一问题再算一次键不变；再次发生键就变。
// 一个会话可能同时命中几条（如巡逻「疑似停住」+ 真失败）：逐条确认，未处理的红色条目压过已处理的（W-G 审查第 2 轮 P1：
// 原来只取第一条命中，已看过 / 已忽略的巡逻条目会把后面的真失败、断连整个挡掉）。
// 「这一次失败」的身份：重算不变、再次发生必变（W-G 审查第 5 轮 P1：只用报错指纹时，同一会话恢复后再出同样的错
// 会命中旧的忽略，账号修复时间也可能把新失败降灰）。按能拿到的最稳的身份逐级取：
//   1) 回合编号；2) 结构化会话的进程启动序号（epoch，每次启动 +1）+ 这一轮开始时间；
//   3) 存下来的运行观测时间（renderer 记失败时写入 runtimeTruth，之后不变，每次新失败都是新值）；
//   4) 都没有（兜底推断的失败，观测时间每次取当前）：报错指纹 + 发作序号——中间出现过一次不是失败的状态，再失败就是新一次；
//      序号带本次 Hub 启动时间，重启后旧的确认不会套到新失败上。
const BOOT = Date.now().toString(36);
function failureOccurrence(session, truth, message) {
  const turn = truth.turnId || truth.userMessageId;
  if (turn) return 't:' + turn;
  // 进程序号要配上这一轮的时间才算身份；时间都缺时（e:N:0）同一进程里每次失败键都一样，退到指纹 + 发作序号（第 8 轮 P2）。
  const turnAt = Number(truth.startedAt) || Number(truth.completedAt) || 0;
  const epoch = Number(truth.epoch) > 0 ? Number(truth.epoch) : 0;
  if (epoch && turnAt) return `e:${epoch}:${turnAt}`;
  // 结构化会话的观测时间随每次运行态更新而变，不能当身份；有进程序号就走下面的指纹 + 发作序号（序号仍参与区分，
  // 换了进程即使一直停在失败也算新的一次）。
  if (!epoch && truth.source && !String(truth.source).startsWith('legacy-') && Number(truth.observedAt) > 0) return 'o:' + truth.observedAt;
  const fp = fingerprint(message);
  const ep = epoch ? `e${epoch}:` : '';
  return `${ep}fp:${fp}#${episodeTag(session, 'failed', ep + fp)}`;
}
// 「发作序号」：拿不到回合、进程序号、观测时间、提交编号这类身份时，按规则数「这是第几次」。
// 这条规则在某次计算里没出现（恢复了），就把它合上，下次再出现就是新的一次；序号带本次 Hub 启动时间，
// 重启后旧的确认不会套到新问题上（第 8 轮：断连、待核对缺身份时键固定，忽略一次后该会话以后每次断连都被吞）。
let activeRules = null;
function episodeTag(session, rule, sig = '') {
  const k = sid(session) + '|' + rule;
  let ep = store.episodes.get(k);
  if (!ep || !ep.open || ep.sig !== sig) { ep = { sig, n: (ep ? ep.n : 0) + 1, open: true }; remember(store.episodes, k, ep); }
  openEpisodeSids.add(sid(session));
  if (activeRules) activeRules.add(rule);
  return `${BOOT}.${ep.n}`;
}
const EPISODE_RULES = ['failed', 'conn', 'disc', 'pending'];
// 2026-12-02 卡顿排查：侧栏每次重绘对 3700 个会话各拼 4 个键查表，绝大多数从没开过「发作」；只查开过的会话。
const openEpisodeSids = new Set();
function closeEpisodes(session, active) {
  const id = sid(session);
  if (!openEpisodeSids.has(id)) return;
  let stillOpen = false;
  for (const rule of EPISODE_RULES) {
    const ep = store.episodes.get(id + '|' + rule);
    if (!ep || !ep.open) continue;
    if (active.has(rule)) stillOpen = true; else ep.open = false;
  }
  if (!stillOpen) openEpisodeSids.delete(id);
}

function rawRuntimeIssues(session, truth) {
  if (!session) return [];
  const prev = activeRules;
  activeRules = new Set();
  try {
    const out = collectRuntimeIssues(session, truth);
    closeEpisodes(session, activeRules);
    return out;
  } finally { activeRules = prev; }
}
function collectRuntimeIssues(session, truth) {
  if (session.status === 'dormant' || truth.state === 'dormant') return [];
  const id = sid(session);
  const out = [];
  // 自动续跑巡逻器（P1）：疑似停住，只提醒；在「当前概览 → 续跑」Tab 里一键续跑或忽略。
  // 同为未处理时排在「运行异常」前面：报错后停住正是巡逻的结论，证据里已带报错原文，悬停能看到怎么接上。
  if (session.patrolStall && !(truth && (truth.state === 'running' || truth.state === 'starting'))) {
    const p = session.patrolStall;
    // 等额度且巡逻器确认会到点自动续（读到了重置时间、开着额度自动续、不是结构化会话——它写了「到点后自动续」），
    // 读不到重置时间、不会自动续、或重置后仍停着：照常亮红（审查 P1）。
    const waitingQuota = p.cause === 'quota' && /到点后自动续/.test(String(p.autoNote || ''))
      && Number(p.resetAt) > 0 && Date.now() < Number(p.resetAt) + 10 * 60_000;
    out.push({ rule: 'patrol', key: `${id}|patrol|${p.id || p.label}`, seen: !!p.acked,
      ...(waitingQuota ? { soft: '等额度恢复，到点自动继续' } : {}),
      label: waitingQuota ? '等额度' : '疑似停住', message: `${p.label}：${p.evidence}（已停 ${p.idleText}）。在「当前概览 → 续跑」里续跑或忽略` });
  }
  if (truth.state === 'failed') {
    const message = truth.evidence || truth.reason || session.lastError || '本轮执行失败';
    // 键只用规则 + 回合，不带报错原文：同一回合报错文字里的数字变了（重试计数、倒计时）不算新问题（W-G 审查 P2）。
    // 不用观测时间：终端旧路径的失败（启动失败等）每次计算都取当前时间，键会一直变，「看过/忽略」永远对不上、
    // 还会把确认记录刷满（审查第 2 轮 P1）。拿不到回合标识时用报错原文去掉数字后的短指纹。
    const turn = failureOccurrence(session, truth, message);
    const soft = benignFailure(message);
    out.push({ rule: 'failed', key: `${id}|failed|${turn}`, label: '运行异常', message,
      ...(soft ? { soft } : {}), account: accountClass(message), at: Number(truth.completedAt) || 0 });
  }
  // PTY 断连会同时把运行状态记成失败（证据就是同一段断连原文）：同一件事只算一条，「忽略」点一次就清。
  const sameAsFailed = truth.state === 'failed' && session.connectionIssue
    && String(truth.evidence || '') === String(session.connectionIssue.message || '');
  if (hasStreamDisconnectIssue(session) && !sameAsFailed) {
    const c = session.connectionIssue;
    out.push({ rule: 'connection', key: `${id}|conn|${c.signature || c.message}|${c.occurrenceId || c.observedAt || episodeTag(session, 'conn', String(c.signature || c.message || ''))}`,
      label: '连接异常', message: c.message || '连接已中断', account: accountClass(c.message), at: Number(c.observedAt) || 0 });
  }
  const mark = session.unfinishedTurn;
  if (mark && unfinishedTurnOpen(session, truth)) {
    out.push({ rule: 'unfinished', key: `${id}|unfinished|${mark.lastAt}`, seen: !!mark.acknowledged,
      label: '上轮未完成', message: mark.message || '上轮没做完进程就停了' });
  }
  const native = session.nativeRuntime;
  if (!native || onTerminalChannel(session)) return out;
  const submissionUnknown = native.submission?.status === 'unknown' || native.submission?.sendStatus === 'unknown';
  const cancellationUnknown = native.cancellation?.status === 'unknown';
  if (native.connection === 'disconnected' && native.state !== 'interrupted' && !session._resumePending) {
    // 回合已正常结束后进程才退出（空闲退出、换号重启、交接停）：没有丢任何东西，下次发送会自动重连。
    const settled = SETTLED.has(native.state) || (native.state === 'unknown' && SETTLED.has(native.lastKnownState));
    // 只豁免预期的退出（没写原因，或是 Hub 重启待核对、交接、休眠、换号、空闲退出这类固定说法）；
    // 带错误原因的断开（启动崩溃、ACP 要求登录 -32000 等）即使回合已结束也照样报（W-G 审查 Antigravity 方 P1-1）。
    // 原因属于登录 / 额度类（如要求重新登录、额度用完）的断开即使回合已结束也照常显示（第 5 轮 P2）。
    const expected = !native.reason || (EXPECTED_DISCONNECT.test(String(native.reason)) && !accountClass(native.reason));
    if (!(settled && expected && !submissionUnknown && !cancellationUnknown)) {
      const discTurn = native.turnId || native.userMessageId || '';
      // 没有回合号时一律带发作序号（含本次 Hub 启动标记）：只有进程序号（如 epoch=1）时，Hub 重启后序号从 1 再来，
      // 不带启动标记就会撞上上次的忽略（agy #1979/#1986）。
      const discRef = discTurn ? `${native.epoch || ''}|${discTurn}` : `${native.epoch || ''}|#${episodeTag(session, 'disc')}`;
      // 同一件事已经作为「运行异常」记了一条（失败原因就是断开原因，如额度用完）：不再重复记一条「连接异常」。
      // 原来重复的这条不带账号类别，额度到了重置时间也不会变灰，一直红着（12-02 实测 27 个红点都是它）。
      const dupOfFailed = truth.state === 'failed' && native.reason
        && String(truth.evidence || truth.reason || '') === String(native.reason);
      if (!dupOfFailed) {
        // Hub 重启、交接这类预期断开（没有待核对的提交或停止）：发消息会自动重连，灰色提示即可。
        // 只在不是回合中途时降灰（审查 P2）：回合已结束，或断开前就停在「待核对」（Hub 重启前已是 unknown）。
        const midTurn = ['running', 'starting', 'waiting'].includes(native.state === 'unknown' ? native.lastKnownState : native.state);
        const soft = !midTurn && native.reason && expected && !submissionUnknown && !cancellationUnknown ? '预期断开，发消息会自动重连' : null;
        out.push({ rule: 'disconnected', key: `${id}|disc|${discRef}`, ...(soft ? { soft } : {}),
          label: '连接异常', message: native.reason || '连接已断开，状态待核对',
          account: accountClass(native.reason), at: Number(native.completedAt) || Number(native.observedAt) || 0 });
      }
    }
    return out;
  }
  // Claude 的一条提交没拿到收到证据、连接仍在：下一次发送会自动恢复，输入框只
  // 平静地说一句，侧栏也不再亮「待核对」（2026-09-24 用户决定）。
  const quietClaudeReceipt = session.runtimeBackend === 'claude-stream-json' && native.connection === 'connected'
    && !cancellationUnknown;
  if ((!quietClaudeReceipt && submissionUnknown) || cancellationUnknown) {
    const what = cancellationUnknown ? 'cancel' : 'submit';
    const ref = native.submission?.submissionId || native.submission?.clientSubmissionId || ('#' + episodeTag(session, 'pending', what));
    out.push({ rule: 'pending', key: `${id}|pending|${ref}|${what}`,
      label: '状态待核对', message: native.reason || '提交或停止操作尚未获得原生确认' });
  }
  return out;
}

// 一条带上确认记录：ignored → null（不显示）；seen → 灰色提示（不再红）。
function resolveOne(session, raw, now) {
  const ack = store.acks.get(raw.key);
  if (ack && ack.mode === 'ignored') return null;
  let seen = !!raw.seen || !!(ack && ack.mode === 'seen') || !!raw.soft;
  let why = raw.soft && !raw.seen && !(ack && ack.mode === 'seen') ? raw.soft : (seen ? '已看过' : '');
  if (!seen && raw.account) {
    const account = sessionAccountKey(session);
    if (!store.firstSeen.has(raw.key)) remember(store.firstSeen, raw.key, { at: raw.at || now, account });
    const first = store.firstSeen.get(raw.key);
    // 首次看到时还说不清账号（全局 Codex 号未读到）：读到后补记为首次账号，不当成「换了号」。
    if (!first.account && account) first.account = account;
    const fixedAt = account ? store.accountFixed.get(account) || 0 : 0;
    if (first.account && account && first.account !== account) { seen = true; why = '这个会话之后换了号'; }
    // 重新登录只解决登录类问题；额度类重登同一个满额度的号没用，只认额度重置（审查 P1-3）。
    else if (raw.account === 'auth' && fixedAt > first.at) { seen = true; why = '这个号之后已重新登录'; }
    else if (raw.account === 'quota' && quotaResetPassed(raw.message, raw.at || first.at, now)) { seen = true; why = '额度已到重置时间'; }
  }
  const { account, at, soft, ...issue } = raw;
  return { ...issue, seen, ...(why ? { seenReason: why } : {}) };
}
// 要显示的那一条：第一条未处理（红）的；都处理过了取第一条已看过（灰）的；全被忽略返回 null。
function resolveIssue(session, truth, now = Date.now()) {
  let gray = null;
  for (const raw of rawRuntimeIssues(session, truth)) {
    const issue = resolveOne(session, raw, now);
    if (!issue) continue;
    if (!issue.seen) return issue;
    if (!gray) gray = issue;
  }
  return gray;
}

// 红色提醒：侧栏「出错」分区、雷达「出错」、注意力跳转都用它（已看过 / 已忽略的不算）。
function sessionRuntimeIssue(session, truth = getSessionRuntimeTruth(session)) {
  const issue = resolveIssue(session, truth);
  return issue && !issue.seen ? issue : null;
}
// 灰色提示：问题还在但已看过（或账号已修好），悬停仍能看到原因；已忽略的不返回。
function sessionRuntimeNotice(session, truth = getSessionRuntimeTruth(session)) {
  return resolveIssue(session, truth);
}
// 这一条（按确认键）此刻还在不在：浮层打开后条目可能已换成新的一次，旧浮层的操作不能落到新条目上。
function runtimeIssueStillOpen(session, key, truth = null) {
  if (!session || !key) return false;
  return rawRuntimeIssues(session, truth || getSessionRuntimeTruth(session)).some(item => item.key === key);
}

// 点开会话（mode='seen'）：当前命中的每一条都记已看过。点「忽略」（mode='ignored'）：只忽略侧栏正显示的那一条，
// 后面若还有别的问题会接着显示。只记显示标记，不改会话。
// onlyKey：只确认这一条（侧栏浮层打开时看到的那条）；它已不在当前问题里就什么都不做，不能顺手清掉新出现的别的问题
// （W-G 第 7 轮 Codex 方 P1）。
function acknowledgeRuntimeIssue(session, mode = 'seen', truth = null, { onlyKey = null } = {}) {
  if (!session) return false;
  const t = truth || getSessionRuntimeTruth(session);
  const targets = onlyKey ? rawRuntimeIssues(session, t).filter(item => item.key === onlyKey)
    : mode === 'ignored' ? [resolveIssue(session, t)].filter(Boolean) : rawRuntimeIssues(session, t);
  let changed = false;
  for (const item of targets) {
    const prev = store.acks.get(item.key);
    if (prev && (prev.mode === mode || prev.mode === 'ignored')) continue;
    remember(store.acks, item.key, { mode: mode === 'ignored' ? 'ignored' : 'seen', at: Date.now() });
    changed = true;
  }
  if (!changed) return false;
  store.revision++;
  persistAcks();
  return true;
}

// 「上轮未完成」由 core/unfinished-turn.js 扫原生记录得出，只对没有进程的会话下结论。
// 之后只要出现了新一轮（开工或收工时间晚于记录最后一次写入），就撤掉；点开看过降为灰色。
function unfinishedTurnOpen(session, truth) {
  const mark = session && session.unfinishedTurn;
  if (!mark) return false;
  if (truth && (truth.state === 'running' || truth.state === 'starting' || truth.state === 'waiting')) return false;
  const lastAt = Number(mark.lastAt) || 0;
  if ((Number(session.runStartedAt) || 0) > lastAt) return false;
  if ((Number(session.lastCompletedAt) || 0) > lastAt) return false;
  return true;
}
function unfinishedTurnPending(session, truth) {
  return !!(session && session.unfinishedTurn && !session.unfinishedTurn.acknowledged && unfinishedTurnOpen(session, truth));
}

module.exports = {
  sessionRuntimeIssue, sessionRuntimeNotice, unfinishedTurnPending, runtimeIssueStillOpen,
  acknowledgeRuntimeIssue, configureRuntimeIssueAcks, noteAccountFixed, accountKeyFromConnection, setDefaultAccounts, resetRuntimeIssueAcks, runtimeIssueAckRevision,
};
