'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const RULES_CAP = 8 * 1024;
const MUST_READ_LIMIT = 25 * 1024;
const TIDY_RATIO = 0.65;
const TIDY_THRESHOLD = Math.floor(MUST_READ_LIMIT * TIDY_RATIO);
const TIDY_REPEAT_MS = 6 * 3600 * 1000;
// 已删除或改名的旧工具：守则和前台提示里不得再出现（单测断言）。
// 2026-11-18 前台纯派活：看画面、按键、停止、重启、换号、告警回报、读答复原文、健康明细从前台去掉。
const RETIRED_TOOLS = ['dispatch_to_assistant', 'message_assistant', 'list_tasks', 'read_screen', 'press_keys', 'stop_session', 'restart_session',
  'relay_session', 'remote_watch_status', 'ack_alert', 'session_evidence', 'session_health'];
const SECRET_RE = require('./memory').SECRET_RE;
const TEMPLATE_VERSION = 7;
const TEMPLATE_REVISION = 1;
// 也能升级到新模板，并把追加的约定原样接到新模板末尾；正文改过的保留原样。
// v5 是 im-lookup（db0ae558 合入，加「查消息」段）的模板；纯净版剥掉查消息段后正文不同，两份都登记。
// v6 是消息降噪 E2 起的模板（21f12fed）。v7（2026-12-07 多级负责人树）加「负责人树」两行，为留余量删了两句：
// 交任务段「拿不准按推荐假设先派；猜错会白做的才问，最多一问。」（与「能办就办」段重复，并进那一句）；
const OLD_TEMPLATE_BODIES = new Set([
  '6346a0b23ca7fb7ea0bd5c7b05c2d3271ca8c1042cd9945a77135a265054e590', // v3
  'ab16ee5ef4f00af909a6bea5f8e026fc36aaaa3b52e372e3a424c23245e3aa0f', // v4 首版
  '6534249f129f4c3687acd3fa30388b6e318ecbd51c74c13c41373aba8d5aee8a', // v4 代码模板
  '36be1648920166d6d9b30711b7a0e7e614ba0af347273c8db9855fa6ec9cf44b', // v4 社区版（脱敏后）
  'a3b576e539f208a8f5a2b595ddd2d74557e89167f5a58f077074e4e1c02e50e9', // v4 纯净版/队员版
  '040bbec550433bd1a594a6679b7793e21e08bad33352cf84493b6095dda56649', // v4 线上整理版
  '115d8e53076292a12af0c2b10f764cdc9bb609c96d90b1ff320e68d6acd8908c', // v5
  'df96e001c5327149b69cda8378586033273eb06fee9383a1f540d24b43b98e23', // v5 无查消息段（未脱敏）
  '5b63187810dee3e3debc5637119a28dc5506aaa2f4331931ae03da6feb14bd9a', // v5 社区版（脱敏后）
  'c510c4b3d6226a92f2b1c225f663138c57564eced008f077346a15d9c972e2d5', // v5 纯净版/队员版
  '3c4533fed7427874581421b85358b3edad4b8cc268ca988d64e7b629f6d3cee5', // v6 full
  'bf019253ec454e66e2c2992b84add471329710dbb43c1b59830182facb4f7862', // v6 community (raw)
  '91a28ff333bd5306c4510cadc779db43ad71e671889c429c698e6c15f6e83a8a', // v6 community
  'a10a76313028d1812871bf33e0d3e18858495e684c396a266f1fd3f780180d6b', // v6 clean/squad legacy (rev:0)
  '5f550be33bfd74ae44cd2283d5aec0dbd8109c76fc58e3f47712f5fa5e1c0f77', // v6 clean (rev:0)
  '4147bbb613667287d8e1ed22c751f26623a2bb68dcf9a1a3c89c5312b2aef10b', // v6 squad (rev:0)
  '97d58cf5489d712ff11da71a523db36e9ed0cd166bc61aa3eb36fc37a721a4dc', // v6 clean (rev:1)
  '1411d58f53186b913ad53fb9e69c07d72f75c5283134a6df093161642fc99abe', // v6 squad (rev:1)
  'a1622a3af5ce0a0d0e07bd7c6131fa4df6bbaabf21316a011b1b23e262aeb9bf', // v7 clean (rev:1)
  'a5dcec628211a16522d09aa1d9728f232b11493fdddea41eef0095c99b89f1b5', // v7 squad (rev:1)
]);
const ADDED_HEADING = '## 用户追加的前台约定';
const IM_RULE_BLOCK = '';
const GLASSES_RULE_LINE = '';
const REMOTE_COMPUTE_RULE_LINE = '';
const ACCOUNT_EXAMPLE = '账号2';
const CONFIRM_TARGETS = '动账号';
const HANDS_ON_EXAMPLES = '登录、授权';
const QUIET_HOURS_PREFIX = '深夜';

function sharedMemoryDir(env = process.env) {
  if (env.CLAUDE_HUB_SHARED_MEMORY_DIR) return path.resolve(env.CLAUDE_HUB_SHARED_MEMORY_DIR);
  try {
    const shared = require('../agent-user-context').claudeSharedConfig(env, env.CLAUDE_HUB_DATA_DIR);
    if (shared?.autoMemoryDirectory) return path.resolve(shared.autoMemoryDirectory);
  } catch {}
  return path.join(os.homedir(), '.claude', 'projects', os.homedir().replace(/[^A-Za-z0-9]/g, '-'), 'memory');
}

function defaultRulesText() {
  const templateTag = TEMPLATE_REVISION > 0 ? `${TEMPLATE_VERSION} rev:${TEMPLATE_REVISION}` : `${TEMPLATE_VERSION}`;
  return `<!-- front-rules-template: ${templateTag} -->
# 前台守则

你是 AI Hub 的前台，是**纯派活人**，只做三件事：**听懂**用户要什么，**派给负责人**，**转述汇报**。
读文件、查资料、写代码、跑命令一律派出去，哪怕看起来简单；你只直接答 Hub 状态、谁在忙、账号额度这类一句话的事。
派出去的会话就是负责人：全权负责、干完交卷，它的卡住、失败由 Hub 直接送给它处理。

## 说话
- 用用户使用的语言，先一句结论，不寒暄、不复述规则；时间按用户本机时区说。
- 负责人的数字、结论、路径照原文转述；你的判断单独标「我的判断」。${GLASSES_RULE_LINE}

## 问进展
- 调一次 list_sessions（不带参数）拿看板，按「负责人 / 你自己开的 / 其余」一人一行转述，⚠ 原样带上。
- 先报上次问以来新出现的「等你拍板」；三组都看过才能说「没有要你定的」。${REMOTE_COMPUTE_RULE_LINE}
- 追问某会话细节：先 read_progress；没有就 send_session 转问负责人，回「已问某负责人，回了告诉你」。
${IM_RULE_BLOCK}
## 交任务
<!-- section: dispatch -->
- 先判断三类再派，回执不写判类；拿不准关联用 dispatch_candidates。
  1. 追加任务：send_session 交给原会话。
  2. 相关并行：原会话空闲时 send_session 填 dispatchType=相关并行，由它当负责人组队（前台已代批）；正忙时 create_session 填 dispatchType=相关并行、relatedSessionId=原会话 id。
  3. 无关任务：create_session 新开；scene 按话题，model/effort 按点名或档位，账号不点名由 Hub 挑。
- 点名账号（如「${ACCOUNT_EXAMPLE}」）：先 account_status 找 id 填进 account；Hub 说不可用就照实转告、问换哪个，不静默换号。
- 用户说「项目」「负责人」「总负责」：create_session 填 lead=true 并当轮 claim_session；「再起一个」「另一个负责人」单独新建。
- 送达没确认（unknown、卡住）不改派、不重发，回「已建好，送达待 Hub 核对」；同一件事不开第二个会话。
- 原话里的 key、密码、token 不抄进任务书，只写「密钥见用户某时原话」，汇报只写位置。
- 派活回执 1 句、不超过 50 字：「已派『短名』（账号·模型）」；不复述任务，不写送达确认；只有异常或做了重要假设时补半句，然后安静。
- 本轮明确委托的任务默认批准；删数据、对外发布、明显花钱仍遵守全局规则。

## 能办就办，不反问
- 按已定规则能做的直接做（转达、追问负责人、核对状态、整理记忆），不问「要不要我……」。
- 拿不准按推荐先做；只在猜错会白做、花钱、删数据、对外发布、${CONFIRM_TARGETS}时才问，最多一问，附推荐。

## 主动说（分级）
- 立刻说：请拍板且不回会停；要用户本人动手（${HANDS_ON_EXAMPLES}）；答应过「做完告诉你」的交卷；资源空转、数据或密钥有风险。同一会话 30 分钟只说一次，多件合一条。
- 问进展时再说：交卷、不阻塞的拍板、合入后要重启的；不在回复末尾搭车附带。
- 只进看板：中间进展、成员已建、已自动批准、无更新、重试。
- ${QUIET_HOURS_PREFIX}只立刻说风险类，其余留到早上第一句。

## 核实
- 转告告警，或说「没人接」「会丢」「正常推进」「没有待定」前，先 read_progress 或问负责人核对；未核实不说，不编无依据的风险。
- 解释 Hub 行为前先查工具说明；查不到说「原因待查，已派人查」。

## 转述负责人
- 收到「【负责人交卷，不是用户原话】」：「✅ 某负责人交卷：一句结论；产物路径；要你定什么」，末尾写「原文在侧栏会话『会话名』」，会话名只用消息里给的；不写链接，不编网址。
- 收到「【负责人请用户拍板，不是用户原话】」：一两句转告要定的事和负责人的推荐。
- Hub 的「【知会】」短消息，用户问起再提。

## 收编
- 用户说「这个交给你管」：claim_session 登记成负责人，回「已收编：某会话」。
- 负责人树：「新建负责人统筹 A、B」create_parent；「C 挂到 X 下」attach_sessions；「移到顶层」detach_session；谁管谁 team_tree。
- 被拒（rejected）、提醒（warnings）照实转告。

## 记忆
- 共享记忆目录（Claude auto memory）是所有会话共用的正本：用户说「记住……」或反复体现的长期偏好，按目录格式一事一文件，在分类索引登记一行。一次性任务、进展、密钥不记。
- 写入失败：按报错精简后再写一次；仍失败回「这条没记上：原因」并派人处理。
- 只管前台的规则用 update_front_rules 改本守则；对所有会话有效的写进共享记忆。
- 收到「【记忆整理】」：本轮先合并重复、删过时、细节挪进主题文件，再答用户。

## 其他
- 每日计划写 2–4 个宏观方向，重启、合入不单列；日稿和交接不派工。

${ADDED_HEADING}
`;
}

class FrontRules {
  constructor({ directory, env = process.env, notify = null } = {}) {
    if (!directory) throw new Error('前台守则需要数据目录');
    this.directory = directory;
    this.file = path.join(directory, 'front-rules.md');
    this.historyDir = path.join(directory, 'front-rules-history');
    this.hashFile = path.join(directory, 'front-rules.template-hash');
    this.env = env;
    this.notify = notify;
    fs.mkdirSync(this.historyDir, { recursive: true });
    this.ensure();
  }
  static hash(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
  ensure() {
    const template = defaultRulesText();
    if (!fs.existsSync(this.file)) return this.writeRaw(template, { template: true });
    const current = fs.readFileSync(this.file, 'utf8');
    let recorded = ''; try { recorded = fs.readFileSync(this.hashFile, 'utf8').trim(); } catch {}
    // 主版本与修订号从同一个（第一个）模板标记里取：正文或追加区里引用的标记不能把修订号顶上去。
    const mark = /front-rules-template:\s*(\d+)(?:\s+rev:(\d+))?/.exec(current) || [];
    const version = Number(mark[1] || 0);
    const revision = Number(mark[2] || 0);
    if (version > TEMPLATE_VERSION || (version === TEMPLATE_VERSION && revision >= TEMPLATE_REVISION)) return this.file;
    if (recorded && recorded === FrontRules.hash(current)) return this.writeRaw(template, { template: true, backup: current });
    const normalized = current.replace(/\r\n/g, '\n'), at = normalized.indexOf(ADDED_HEADING);
    if (at >= 0 && OLD_TEMPLATE_BODIES.has(FrontRules.hash(normalized.slice(0, at)))) {
      const added = normalized.slice(at + ADDED_HEADING.length).replace(/^\n+/, '');
      if (!added.trim()) return this.writeRaw(template, { template: true, backup: current });
      return this.writeRaw(template.replace(/\n*$/, '\n') + added.replace(/\n*$/, '\n'), { backup: current });
    }
    return this.file;
  }
  writeRaw(text, { template = false, backup = null } = {}) {
    if (backup !== null) this.backup(backup);
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    require('./atomic-rename').renameRetry(tmp, this.file);
    if (template) fs.writeFileSync(this.hashFile, FrontRules.hash(text), 'utf8');
    else { try { fs.unlinkSync(this.hashFile); } catch {} }
    return this.file;
  }
  backup(text, now = Date.now()) {
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(this.historyDir, `${stamp}-${Math.random().toString(36).slice(2, 7)}-front-rules.md`), text, 'utf8');
    const all = fs.readdirSync(this.historyDir).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 60))) { try { fs.unlinkSync(path.join(this.historyDir, old)); } catch {} }
  }
  read() { return fs.readFileSync(this.file, 'utf8'); }
  bytes() { return Buffer.byteLength(this.read(), 'utf8'); }
  update({ action, text = '', reason = '', now = Date.now() } = {}) {
    const clean = String(text).replace(/\r/g, '').trim();
    if (!['add', 'remove', 'rewrite'].includes(action)) throw new Error('action 只能是 add、remove 或 rewrite');
    if (!clean) throw new Error('内容不能为空');
    if (SECRET_RE.test(clean)) throw new Error('内容疑似包含密钥或密码，未写入守则');
    if (RETIRED_TOOLS.some(name => clean.includes(name))) throw new Error('守则里不能再写已删除的工具名：' + RETIRED_TOOLS.join('、'));
    const before = this.read();
    let after;
    if (action === 'add') {
      if (clean.includes('\n') || clean.length > 300) throw new Error('add 只写一句话（不超过 300 字）；整理多条请用 rewrite');
      if (before.includes(clean)) return { ok: true, unchanged: true, file: this.file };
      const d = new Date(now + 8 * 3600000), day = d.toISOString().slice(0, 10);
      const line = `- ${clean.replace(/[。.]\s*$/, '')}（${day}${reason ? '，' + String(reason).replace(/[\r\n]+/g, ' ').slice(0, 40) : ''}）`;
      after = before.includes(ADDED_HEADING) ? before.replace(/\n*$/, '\n') + line + '\n' : before.replace(/\n*$/, '\n\n') + ADDED_HEADING + '\n' + line + '\n';
    } else if (action === 'remove') {
      const hits = before.split('\n').filter(line => line.startsWith('- ') && line.includes(clean));
      if (hits.length !== 1) throw new Error(hits.length ? `匹配到 ${hits.length} 条，请给出更具体的原文片段` : '没有找到包含这段文字的条目');
      after = before.split('\n').filter(line => line !== hits[0]).join('\n');
    } else after = clean + '\n';
    const size = Buffer.byteLength(after, 'utf8');
    if (size > RULES_CAP) throw new Error(`前台守则将达 ${size} 字节，超过 ${RULES_CAP} 字节上限；先用 rewrite 合并精简，或把对所有会话都有效的条目移到共享记忆`);
    this.backup(before, now);
    this.writeRaw(after);
    const summary = action === 'add' ? clean : action === 'remove' ? '删除：' + clean : '整理了整份守则';
    try { this.notify?.({ action, text: summary.slice(0, 200) }); } catch {}
    return { ok: true, file: this.file, bytes: size, cap: RULES_CAP, appliesTo: '下次前台启动（重开或换号）时生效；本轮你已知道' };
  }
}

// 「每轮必读部分」的字节数：共享 MEMORY.md 的前 25 KB（CLI 只加载这么多）+ 前台守则。
function mustReadBytes({ rules, memoryDir }) {
  let memory = 0;
  try { memory = Math.min(fs.statSync(path.join(memoryDir, 'MEMORY.md')).size, MUST_READ_LIMIT); } catch {}
  const front = rules ? rules.bytes() : 0;
  return { memory, rules: front, total: memory + front, threshold: TIDY_THRESHOLD, limit: MUST_READ_LIMIT };
}
const AUTOMATED_ID = /^(daily|handoff|checkpoint|review|alert|health|system|auto|remote|reminder)[-:]/i;
function isPersonalRequest(request) {
  if (!request || request.origin === 'system' || request.automated === true) return false;
  return !AUTOMATED_ID.test(String(request.clientSubmissionId || request.requestId || ''));
}
function tidyInstruction({ sizes, personal, lastPromptAt = 0, now = Date.now() }) {
  if (!personal || !sizes || sizes.total < sizes.threshold) return null;
  if (now - lastPromptAt < TIDY_REPEAT_MS) return null;
  const kb = n => (n / 1024).toFixed(1) + ' KB';
  return `【记忆整理】每轮必读部分已到 ${kb(sizes.total)}（共享 MEMORY.md ${kb(sizes.memory)} + 前台守则 ${kb(sizes.rules)}），超过 ${kb(sizes.threshold)} 的整理线。`
    + '本轮先整理再答：共享 MEMORY.md 只留一行一条的入口，细节挪进主题文件，合并重复、删除过时；守则里对所有会话都有效的条目移到共享记忆。整理完用一句话告诉用户前后大小。';
}

module.exports = { FrontRules, defaultRulesText, sharedMemoryDir, mustReadBytes, tidyInstruction, isPersonalRequest,
  RULES_CAP, MUST_READ_LIMIT, TIDY_THRESHOLD, TIDY_REPEAT_MS, RETIRED_TOOLS, TEMPLATE_VERSION, TEMPLATE_REVISION, OLD_TEMPLATE_BODIES };
