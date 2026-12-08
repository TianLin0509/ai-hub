'use strict';
// hub 命令（2026-11-22）：任意 Hub 会话都能开会话、点名模型账号、跨会话发话、读进展、等回复。
// 身份、端口、令牌从会话环境变量读（同 hub-team）。组队子命令原样转给 hub-team：hub team status 等同 hub-team status。
// 服务端在 core/hub-cli/service.js，走本机 /api/hub。
const fs = require('node:fs');
const crypto = require('node:crypto');
const teamCli = require('./hub-team');
const cmdGuard = require('./cmd-argv-guard');

const STRIKE_HELP = '';

const JOBS_HELP = '';

const HELP = `hub —— Hub 会话命令（任何 Hub 会话可用；PowerShell 里前面加 &，macOS/Linux 直接运行 hub）
【多行消息】首选 --message-file / --task-file 文件。hub.cmd 是批处理，cmd 只读命令行第一行：
  直接把多行内容写进 --message "…" 时，Hub 会按原始命令行还原整条；还原不了就报错拦下、什么也不发，不会只送第一行。
  回执的 receivedChars（Hub 收到的字数）和 sentChars（你的原文字数）对不上时，回执带 charsWarning 并红字提示。
  hub sessions [--query 关键词] [--status running|idle|waiting|closed] [--all]
      列会话：编号、标题、后端、模型、状态、目录、负责人/成员。
  hub session new --kind <后端> --task "…"|--task-file 路径
      后端：claude / codex / gemini（Antigravity，也可写 antigravity 或 agy）/ qwen 千问 / glm 智谱 / kimi / deepseek-acp（DSH）/ deepseek-claude / deepseek；codeagent 仅公司版。--account 只对 claude / codex / gemini 有效，且只在用户亲自点名时写（同时加 --user-named）；不加 Hub 忽略它、按额度挑号。
      [--model id] [--effort 档] [--account 账号2 --user-named] [--cwd 绝对目录] [--scene 场景] [--title 标题] [--watch] [--key 操作键]
      新建会话并下任务，自动挂到你名下（你是成员时它挂在你下面、你成为中层；不发组队说明、不占同时干活名额）；回执给会话编号和实际生效的后端、模型、账号。
  hub session send --to <编号|编号前8位|唯一标题|front> --note|--wake --message "…"|--message-file 路径 [--reason "跨项目唤醒原因"] [--watch] [--key 操作键]
      给别的会话发话。跨队发给普通会话或别队负责人必须二选一：
        --note  只留言入箱，不单独叫醒；原文存成文件，对方下一次收到唤醒消息时只附一行摘要和原文路径（不把长文塞进对方上下文），
                hub session read 也看得到（24 小时内有效）。纯知会、进展同步用它。
        --wake  需要对方立即处理、拍板或回答：对方正忙就排队，空闲后送达，不打断；休眠的会话会被恢复。
                对方忙期间发给它的多条叫醒（含不同发件人）和 Hub 系统通知，空闲时按先后合成一条送达（回执 foldedInto 指向带它送达的那条）。
                送达结果不明（verifying=true）时 Hub 先核实最多 5 分钟：对方开工、结束回合、回你消息或迟到回显即判送达，仍无证据才通知你，别急着重发。
      跨项目直醒：对方在另一个项目（按 git 仓库判定，同仓多 worktree 算同一项目）且与你无同队、派生关系时，--wake 必须加
        --reason "简明说明关联原因"（6–200 字），对方收到的首行会标明「跨项目唤醒 · 来自项目 X · 原因」；只是知会请改用 --note。
      同队（负责人↔成员、成员↔成员）自动转走组队通道（等同 hub-team send，成员互发仍需负责人 allow），不必二选一；发给 front 也不必。
      外队的在队成员不能越级直发：会被拦下，回执给出它现任负责人的编号，改发给负责人。
      消息开头自动带你的会话标记；回执里 receivedChars 是 Hub 实际收到的字数，可核对有没有被截断。
  hub session cancel --id <消息编号> | --key <操作键> [--to <收件人>]
      撤回你发出、还在排队没送出的消息（send 回执里的 messageId，或发送时用的 --key）：对方不会再收到；原本随它附送的留言回到对方收件箱，
      这条消息的 --watch 一并撤掉。--note 留言还在对方收件箱里也能撤（已被某条排队唤醒冻结待附的暂不能撤）。
      同队转走组队通道的会级联撤回组队队列。正在送出或可能已落账的、已送达的、发给前台的、全局公告与外部常驻通知不能撤。
      撤回后同一个 --key 再发只会拿回「已撤回」的原结果，要重发请换一个新的 --key。
      消息编号按「发件人 + --key + 收件人」区分：同一个 --key 群发给多人互不影响；按 --key 撤回群发中的某一条时加 --to 指明收件人。
      排队回执会附 targetActivity（对方此刻在干什么）、aheadOfYou（前面还排着几条）、expiresAt；对方卡在等审批时 targetWaiting=true，
      它不会自己空闲，请提醒用户或负责人处理，或撤回这条消息。
  hub session read --id <编号|标题> [--tail N]
      读它的进展卡（给用户看 / 当前状态）、最近 N 条回复，以及别人给它的待附留言（pendingNotesCount，最多预览 5 条）。
      读到即送达：它发给你、还在排队没送出的叫醒原文放在 queuedFromTarget（长的给落盘路径），记为已送达、之后不再推送给你；
      与它有关、还没送出的「送达未确认 / 回复提醒」通知一并撤掉。
  hub stats [--hours 24]
      近 N 小时（最多 48）跨会话消息统计：真正叫醒数、留言入箱与搭便车数、同队转组队、越级拦截、送达未确认、防双醒、跨项目直醒（crossProjectWake），
      会话外本机常驻程序（总台、计划任务）经落盘投递口放行的留言 externalNoted、叫醒 externalWaked 与拒收 externalRejected，
      回合结束事件踢动推进 eventKicks、--watch 用完成事件直接送回的回复 watchEventHits 与读盘兜底送回的 watchPollHits、撤回数 sendCancelled，
      排队合并 queueFolded、读到即送达 readConsumed、送达未确认核实后改判送达 unknownResolved，附每小时叫醒趋势。
  hub notice set [--topic 主题] --message "…"|--message-file 路径 [--scope 路径前缀|global] [--urgent] [--notify-leads] [--ttl-hours 1~72] [--key 操作键]
      版本化全局状态公告（停机、恢复开工、切换环境、主干冻结这类全员通知用它，别逐个 session send 群发）。
      主题只用小写字母/数字/短横线（默认 global，如 compute-pause、master-freeze）；同主题每次 set 版本号 rev 自动 +1，
      新版本覆盖旧版本，还没送出的旧版通知自动作废，后醒来的会话不会按过期旧令行事。正文最多 4000 字，默认 24 小时后过期，最多 20 个主题。
        不加开关：零唤醒，只更新公告；各会话下次被跨会话唤醒时顺带附上没看过的有效公告，也可 hub notice list 查看。
        --notify-leads  按实时团队名册给每位活跃负责人留言（不单独叫醒，随它下次唤醒附上）；--urgent 改为立即叫醒（忙就排队）。
        只通知负责人，不发给任何成员、不发给你自己、不叫醒已关闭/休眠的会话；成员由各自负责人统筹转达。
        --scope  只针对某个项目时写它的目录（如 C:/Users/you/claude-session-hub）：只通知工作目录在该目录下（含同仓 worktree）的负责人，
                 也只随唤醒附送给这些会话；默认 global 全员。随唤醒附送时普通公告只给一行摘要，紧急公告给全文。
  hub notice list [--topic 主题] [--scope 路径|global]   列出有效公告（新的在前，每条带 scope），看过即记为已读，不再随唤醒重复附送；
      --scope 路径只列作用于该路径的（全局 + 范围覆盖它的），--scope global 只列全局公告。
  hub notice clear --topic 主题 | --all  清除公告（同时撤下还没送出的相关通知）。
  hub session close --id <编号>[,<编号>…] [--reason "原因"] [--dry-run] [--yes] [--force]
      负责人关闭自己名下的成员会话（同侧栏「关闭」：可恢复休眠，进程退出、释放内存和账号并发名额，卡片和历史都保留；
      要叫回就 hub session send --to <编号> --wake --message-file 文件 给它，或请用户点开卡片）。成员交卷、你验收完后用它收尾。
      只能关你名下的成员：不能关负责人、前台、非本组会话、用户自己开的会话；成员不能关任何会话。
      用户手动加进队的、正在跑回合的、用户正看着或置顶的默认不关，确认要关加 --force --reason。
      关之前会查：没交卷、回执没收到、消息没送达、目录有没提交的改动，写进回执提醒（不拦）。
      一次最多 5 个；多个编号先只列清单，核对后加 --yes 才真关；--dry-run 只预览。每次关闭记审计日志。
${STRIKE_HELP}  hub session close-log [--tail N]   看关闭审计日志（谁关了谁、何时、原因、结果）。
  hub session resolve --id <编号> --action continue|discard [--card <卡号>]   成员卡在「结果不明」时由派它的会话或组队负责人代为处置（continue=已核对继续，discard=放弃这一步）。
  --watch  对方下一次回复后，Hub 把摘要作为一条消息送回你这个会话（24 小时内有效）。只认你这条消息真正送达之后的回复（对方正忙时上一轮的回复不算）；
           对方回合一结束即送回（直接用回合结束事件的正文），事件丢失时最迟约 1 分钟读盘补上。
${JOBS_HELP}  hub tree show [--id 根会话] [--json]
      负责人树（三三制，最多 3 级：顶层负责人 → 中层负责人 → 成员）：每会话一行，缩进表示层级，[工作/等待/决策/卡住/完结] 五态、
      一句话、最后动静；负责人行尾［卡住 N · 决策 N］是它下级里要处理的。--id 只看某棵子树。
  hub tree attach --parent <上级> --sessions a,b
      把会话挂到上级下面（已在别处的就移过来，它带着自己的下级一起走）。规则：不能成环；上级所在级数 + 被挂会话连同下级的级数 ≤ 3；
      直属超过 4 个只提醒。上级收到一份接管简报（叫醒），被挂的会话收到一条「你的上级现在是谁」的留言（不叫醒）。
  hub tree detach --id <会话>
      把会话移到顶层独立（带着它的下级），不休眠它；它和原上级之间还排着的消息照常处理。
  hub tree new-parent --title 标题 --goal-file 目标.md（或 --goal "…"）--sessions a,b [--parent 上级] [--kind claude]
      新建一个会话当负责人统筹所选会话（Hub 默认配置、按额度挑号，算你的每小时建会话名额）；首条任务 = 目标 + 角色说明 + 接管简报。
      你是负责人时新负责人默认挂在你下面、成为你的中层（--parent 可另指你子树里的会话）。
      权限：你只能动自己子树里的会话（自己的下级和下级的下级）；成员动不了别人的树。用户在侧栏拖拽、前台工具不受此限。
      中层发消息：send --to lead 是你的上级，send --to m1… 是你自己的成员（hub team status 的 upstream 写着你在上级队里的编号）。
  hub models [--kind claude]   各后端可选模型与思考深度（别凭记忆猜）。
  hub accounts                 各后端账号与额度。
  hub team <子命令…>            组队命令，等同 hub-team（status / propose / send / cancel / read / allow / pass / restart / dismiss）。
      成员权限：计划里成员写 "access":"read" 即只读档。5 类危险动作（推送/改写主干、成批杀进程或动生产 Hub、删任务目录外文件、改 Hub 生产配置、读用计费 API Key）
      只对 Claude 成员硬拦（拦下叫醒负责人）；Codex、Antigravity 等其余后端 Hub 拦不了，只靠任务书约束。负责人放行：hub team pass --to m1（最近被拦的一条，30 分钟内原样重试一次）。
护栏：
  - 防繁殖：按负责人树算级数，顶层第 1 级，最多 3 级（第 3 级的会话不能再建会话或招人；hubCli.maxDepth 可调）；挂接、移动、移到顶层后立即按新位置算。
    每个会话每小时最多建 8 个（config hubCli 可调，按调用方各自计数）；成员也能招人，招了就成为中层，Hub 给它的上级留一行抄送。
  - 发送方标记自动加；不能发给自己；Hub 内部会话（拍图助理、造梦等）不收。
  - 建会话、发消息都记进前台派工账本。
  - 关闭只开放给负责人关自己名下的成员（hub session close）；关别的会话、切换账号、改 Hub 设置——这些找用户。
缺能力时：先看 hub help；确实没有，就向用户说明「Hub 缺 X 能力」，不要用后台命令行绕路起会话。
多行任务或消息写成文件用 --task-file / --message-file（最稳）；
  或改用同目录的 hub.sh（Git Bash，macOS/Linux 直接运行）/ hub.ps1（PowerShell），它们原样传多行参数。
结果不明（超时）时用同一个 --key 重试，不会重复建会话或重复发消息。`;

const readUtf8 = file => fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
const text = (opt, inline, fileKey) => opt[fileKey] ? readUtf8(String(opt[fileKey])) : typeof opt[inline] === 'string' ? opt[inline] : undefined;


function buildRequest(argv) {
  const opt = teamCli.parse(argv), [a, b] = opt._;
  const key = typeof opt.key === 'string' ? opt.key : crypto.randomUUID();
  if (!a || a === 'help' || opt.help) return { help: true };
  if (a === 'team') return { team: teamCli.buildRequest(argv.slice(1)) };
  cmdGuard.rejectStrayArgs(opt._.slice(2));
  if (a === 'sessions') return { action: 'sessions', args: { query: typeof opt.query === 'string' ? opt.query : '', status: typeof opt.status === 'string' ? opt.status : '', all: !!opt.all } };
  if (a === 'models') return { action: 'models', args: { kind: typeof opt.kind === 'string' ? opt.kind : '' } };
  if (a === 'accounts') return { action: 'accounts', args: {} };
  if (a === 'session' && b === 'new') {
    const task = text(opt, 'task', 'task-file');
    if (typeof opt.kind !== 'string' || typeof task !== 'string' || !task.trim()) throw Error('用法：hub session new --kind claude|codex|gemini(antigravity/agy)|qwen|glm|kimi|deepseek-acp|… --task "…"（或 --task-file 文件）[--model] [--effort] [--account] [--cwd] [--scene] [--title] [--watch]');
    const args = { kind: opt.kind, task, operationKey: key, watch: !!opt.watch, ...(opt['user-named'] === true ? { userNamed: true } : {}) };
    for (const k of ['model', 'effort', 'account', 'cwd', 'scene', 'title']) if (typeof opt[k] === 'string') args[k] = opt[k];
    return { action: 'session-new', args, timeoutMs: 180000 };
  }
  if (a === 'tree') {
    const usage = '用法：hub tree show [--id 根] | hub tree attach --parent <上级> --sessions a,b | hub tree detach --id <会话> | hub tree new-parent --title 标题 --goal-file 文件 --sessions a,b [--parent 上级] [--kind claude]';
    for (const k of ['id', 'parent', 'sessions', 'title', 'goal', 'goal-file', 'kind']) if (opt[k] === true) throw Error(`--${k} 后面要写值。${usage}`);
    if (!b || b === 'show') return { action: 'tree-show', args: { ...(typeof opt.id === 'string' ? { id: opt.id } : {}) }, json: !!opt.json };
    if (b === 'attach') { if (typeof opt.parent !== 'string' || typeof opt.sessions !== 'string') throw Error(usage); return { action: 'tree-attach', args: { parent: opt.parent, sessions: opt.sessions } }; }
    if (b === 'detach') { if (typeof opt.id !== 'string') throw Error(usage); return { action: 'tree-detach', args: { id: opt.id } }; }
    if (b === 'new-parent') {
      const goal = text(opt, 'goal', 'goal-file');
      if (typeof opt.title !== 'string' || typeof goal !== 'string' || !goal.trim() || typeof opt.sessions !== 'string') throw Error(usage);
      return { action: 'tree-new-parent', args: { title: opt.title, goal, sessions: opt.sessions, ...(typeof opt.parent === 'string' ? { parent: opt.parent } : {}), ...(typeof opt.kind === 'string' ? { kind: opt.kind } : {}) }, timeoutMs: 180000 };
    }
    throw Error(usage);
  }
  if (a === 'stats') return { action: 'stats', args: { hours: Number(opt.hours) || 24 } };
  if (a === 'session' && b === 'send') {
    // --note / --wake 是开关；写成「--note "正文"」时把后面那段当正文（没另给 --message 才这样），不吞掉内容。
    const flag = k => opt[k] !== undefined && opt[k] !== false;
    const loose = ['note', 'wake'].find(k => typeof opt[k] === 'string');
    const message = text(opt, 'message', 'message-file') ?? (loose ? opt[loose] : undefined);
    const usage = '用法：hub session send --to <编号|唯一标题|front> --note|--wake --message "…"（或 --message-file 文件）[--watch]';
    if (typeof opt.to !== 'string' || typeof message !== 'string' || !message.trim()) throw Error(usage);
    if (flag('note') && flag('wake')) throw Error(`--note 和 --wake 只能二选一。${usage}`);
    if (opt.reason === true) throw Error('--reason 后面要写跨项目唤醒的原因（6–200 字）');
    const mode = flag('note') ? 'note' : flag('wake') ? 'wake' : undefined;
    return { action: 'session-send', args: { to: opt.to, message, operationKey: key, watch: !!opt.watch, ...(mode ? { mode } : {}), ...(typeof opt.reason === 'string' ? { reason: opt.reason } : {}) }, timeoutMs: 180000 };
  }
  if (a === 'notice') {
    const sub = b || 'list';
    const topic = typeof opt.topic === 'string' ? opt.topic : undefined;
    if (opt.scope === true) throw Error('--scope 后面要写路径前缀或 global');
    const scope = typeof opt.scope === 'string' ? { scope: opt.scope } : {};
    if (sub === 'list') return { action: 'notice-list', args: { ...(topic ? { topic } : {}), ...scope } };
    if (sub === 'clear') {
      if (!topic && !opt.all) throw Error('用法：hub notice clear --topic <主题> | --all');
      return { action: 'notice-clear', args: opt.all ? { all: true } : { topic } };
    }
    if (sub === 'set') {
      const message = text(opt, 'message', 'message-file');
      if (typeof message !== 'string' || !message.trim()) throw Error('用法：hub notice set [--topic 主题] --message "…"（或 --message-file 文件）[--urgent] [--notify-leads] [--ttl-hours 1~72]');
      const args = { message, operationKey: key, urgent: !!opt.urgent, notifyLeads: !!opt['notify-leads'], ...scope };
      if (topic) args.topic = topic;
      if (opt['ttl-hours'] === true) throw Error('--ttl-hours 后面要写小时数（1~72）');
      if (opt['ttl-hours'] !== undefined) args.ttlHours = Number(opt['ttl-hours']);
      return { action: 'notice-set', args, timeoutMs: 180000 };
    }
    throw Error('用法：hub notice set | list | clear（hub help 看详情）');
  }
  if (a === 'session' && b === 'close') {
    const ids = typeof opt.id === 'string' ? opt.id : typeof opt.to === 'string' ? opt.to : '';
    if (!ids.trim()) throw Error('用法：hub session close --id <编号>[,<编号>…] [--reason "原因"] [--dry-run] [--yes] [--force]');
    return { action: 'session-close', args: { ids, reason: typeof opt.reason === 'string' ? opt.reason : '', force: !!opt.force, yes: !!opt.yes, dryRun: !!opt['dry-run'] }, timeoutMs: 60000 };
  }
  if (a === 'session' && b === 'resolve') {
    if (typeof opt.id !== 'string' || !opt.id.trim() || !['continue', 'discard'].includes(opt.action)) throw Error('用法：hub session resolve --id <编号> --action continue|discard（结果不明时：continue=已核对继续，discard=放弃这一步）');
    return { action: 'session-resolve', args: { id: opt.id, action: opt.action, ...(typeof opt.card === 'string' ? { card: opt.card } : {}) }, timeoutMs: 60000 };
  }
  if (a === 'session' && b === 'cancel') {
    const id = typeof opt.id === 'string' ? opt.id.trim() : '', k = typeof opt.key === 'string' ? opt.key.trim() : '';
    if (!id && !k) throw Error('用法：hub session cancel --id <消息编号> | --key <操作键> [--to <收件人>]（撤回还在排队、没送出的消息或留言）');
    return { action: 'session-cancel', args: id ? { id } : { key: k, ...(typeof opt.to === 'string' && opt.to.trim() ? { to: opt.to.trim() } : {}) }, timeoutMs: 60000 };
  }
  if (a === 'session' && b === 'close-log') return { action: 'session-close-log', args: { tail: Number(opt.tail) || 20 } };
  if (a === 'session' && b === 'read') {
    if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：hub session read --id <编号|标题> [--tail N]');
    return { action: 'session-read', args: { id: opt.id, tail: Number(opt.tail) || 1 } };
  }
  throw Error('未知子命令。hub help 看全部用法');
}

async function main(argv, { env = process.env, out = s => process.stdout.write(s), err = s => process.stderr.write(s), post = teamCli.post } = {}) {
  const req = buildRequest(argv);
  if (req.help) { out(HELP + '\n'); return; }
  const result = req.team ? await post(req.team, env) : await post({ action: req.action, args: req.args }, env, { path: '/api/hub', timeoutMs: req.timeoutMs,
    timeoutHint: req.args?.operationKey ? `结果未知：用同一个 --key ${req.args.operationKey} 重试，不会重复执行` : undefined });
  const sent = req.team ? req.team.args?.message : req.args?.message;
  const warning = cmdGuard.annotateReceipt(result, sent);
  // hub tree show 默认打印成缩进的树（--json 看完整字段）。
  if (req.action === 'tree-show' && !req.json && typeof result?.text === 'string') { out(result.text + '\n'); return; }
  out(JSON.stringify(result, null, 2) + '\n');
  if (warning) err(cmdGuard.red(warning) + '\n');
}

if (require.main === module) Promise.resolve().then(() => main(cmdGuard.guardCmdArgv(process.argv.slice(2), process.env, 'hub').argv)).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
module.exports = { buildRequest, main, HELP };
