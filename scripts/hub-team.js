'use strict';
// 负责人组队的命令行入口（2026-11-01）。在 Hub 会话里运行：身份、端口、令牌都从会话环境变量读，
// 不需要额外配置。用法：
//   hub-team status
//   hub-team accounts
//   accounts 返回 claude.rows / codex.rows / gemini.rows，以及 otherKinds（其余后端的默认模型，不点名账号）。
//   kind 可写 Hub 全部后端：claude / codex / gemini（Antigravity，也可写 antigravity 或 agy）/ qwen / glm / kimi / deepseek-acp / deepseek-claude / deepseek；codeagent 仅公司版。
//   account 只对 claude / codex / gemini 有效：留空跟随 Hub 默认账号，也可写「账号2」；其余后端写 account 会报错，沿用 Hub 新建会话的默认配置。
//   自动批准没成时计划当场作废（侧栏不留待批单），命令非零退出并给原因与下一步；10 分钟内重交成员完全相同的计划只回原结果、不重复招人。
//   hub-team propose --plan-file 计划.json        计划：{"goal":"…","members":[{"role":"…","task":"…","kind":"claude","account":"…","cwd":"…","title":"…"}]}
//   赛马：{"goal":"…","race":true,"task":"所有参赛者做的同一道题","members":[{"kind":"claude","account":"账号2","model":"claude-opus-5-5","effort":"high"},{"kind":"gemini","account":"账号2","model":"gemini-4-neon-high"},{"kind":"codex"}]}（每位都是侧栏成员会话；交齐后 Hub 出成绩单，只叫醒负责人一次）
//   hub-team send --to lead|m1 --message "…" [--wake] [--interrupt]
//   hub-team send --to lead --deliver --message "…"   成员交付：负责人收到并处理完后 Hub 让成员离队休眠
//   hub-team send --to m1 --message-file 消息.md
//   hub-team send --to m1 --note --message "…"      负责人只知会、不返工：不叫醒成员、不清它的交卷状态，随下一条正式消息送达
//   hub-team read --id 12（短号只写数字；或 msg-xxx 长编号） 读取完整原文；仅本队负责人和消息参与者可读
//   hub-team cancel --id 12（短号只写数字；或 msg-xxx 长编号） 撤回还在排队、没送出的消息（原发件人或负责人可撤，抄送副本一并撤；
//     撤 --deliver 交付会清掉「已交付」标记；正在送出、已送达、赛马暂存交付不能撤）。send 回执里的 seq 就是短号
//   hub-team allow --a m1 --b m2 [--off] [--reason "…"] [--wake]（默认通知不单独叫醒两人；要他们立刻对话加 --wake）
//   hub-team pass --to m1     负责人放行该成员最近被权限守卫拦下的那一条命令（30 分钟内原样重试一次有效）
//   hub-team pass --to m1 --scope del|git [--ttl 30]   范围放行：TTL 内（默认 30、上限 120 分钟）同类不再逐条拦；
//     git 只覆盖推非 master/main 分支，del 只覆盖工作根第 2 层以下与临时目录；推/改主干、merge_task.py、杀进程、改生产配置、API 密钥仍逐条批
//   hub-team restart --member m1
//   hub-team dismiss --member m1
//   hub-team replace --member m1   换人换号：原成员离队，同一任务交给新成员，账号由 Hub 按额度重挑（避开原账号）
const fs = require('node:fs');
const http = require('node:http');

function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2), next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}
const readUtf8 = file => fs.readFileSync(file, 'utf8').replace(/^﻿/, '');

function buildRequest(argv) {
  const opt = parse(argv), action = opt._[0];
  require('./cmd-argv-guard').rejectStrayArgs(opt._.slice(1));
  switch (action) {
    case 'status': case 'accounts': return { action, args: {} };
    case 'propose': {
      if (!opt['plan-file']) throw Error('用法：propose --plan-file 计划.json');
      return { action, args: JSON.parse(readUtf8(opt['plan-file'])) };
    }
    case 'send': {
      const message = opt['message-file'] ? readUtf8(opt['message-file']) : opt.message;
      if (!opt.to || typeof message !== 'string') throw Error('用法：send --to lead|m1 --message "…"（或 --message-file 文件）[--wake] [--note] [--interrupt] [--deliver]');
      if (opt.note && (opt.wake || opt.deliver || opt.interrupt)) throw Error('--note 只用于负责人给成员留言，不能和 --wake / --deliver / --interrupt 同用');
      return { action, args: { to: String(opt.to), message, ...(opt.wake ? { wake: true } : opt['no-wake'] ? { wake: false } : {}), ...(opt.note ? { note: true } : {}), interrupt: !!opt.interrupt, ...(opt.deliver ? { deliver: true } : {}) } };
    }
    case 'read': {
      if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：read --id <#短号或 msg- 长编号>');
      return { action, args: { messageId: opt.id } };
    }
    case 'cancel': {
      if (typeof opt.id !== 'string' || !opt.id.trim()) throw Error('用法：cancel --id <短号数字或 msg- 长编号>（撤回还在排队、没送出的消息）');
      return { action, args: { messageId: opt.id.trim() } };
    }
    case 'allow': return { action, args: { memberA: String(opt.a || ''), memberB: String(opt.b || ''), allow: !opt.off, reason: opt.reason ? String(opt.reason) : '', ...(opt.wake ? { wake: true } : {}) } };
    case 'pass': {
      if (typeof opt.to !== 'string' || !opt.to.trim()) throw Error('用法：pass --to <成员编号> [--scope del|git] [--ttl 分钟]（不带 --scope：放行该成员最近被拦的那一条，30 分钟内原样重试一次有效）');
      if (opt.scope !== undefined && (typeof opt.scope !== 'string' || !/^(del|git)$/i.test(opt.scope.trim())))
        throw Error('--scope 只能是 del 或 git；杀进程、改 Hub 生产配置、计费 API 密钥必须逐条放行');
      if (opt.ttl !== undefined && opt.scope === undefined) throw Error('--ttl 只配合 --scope 使用（逐条放行固定 30 分钟）');
      if (opt.ttl === true || (typeof opt.ttl === 'string' && !opt.ttl.trim())) throw Error('--ttl 需要填 1–120 的分钟数');
      if (opt.ttl !== undefined && !(Number(opt.ttl) > 0)) throw Error('--ttl 写分钟数（默认 30，上限 120）');
      return { action, args: { to: opt.to.trim(), ...(opt.scope !== undefined ? { scope: opt.scope.trim().toLowerCase() } : {}), ...(opt.ttl !== undefined ? { ttl: Number(opt.ttl) } : {}) } };
    }
    case 'restart': case 'dismiss': case 'replace': return { action, args: { memberId: String(opt.member || '') } };
    default: throw Error('动作：status / accounts / propose / send / cancel / read / allow / pass / restart / dismiss / replace');
  }
}

// 预热池复用的结构化会话不把上一会话的身份留在子进程 env 里，而是经独占槽位身份文件注入：
// 一旦设置了 AI_HUB_SESSION_IDENTITY_FILE，只认该文件内容，读不到/无效直接拒绝，绝不回退读环境变量。
function resolveSessionIdentity(env = process.env) {
  const identityFile = typeof env?.AI_HUB_SESSION_IDENTITY_FILE === 'string' ? env.AI_HUB_SESSION_IDENTITY_FILE.trim() : '';
  if (identityFile) {
    let parsed;
    try {
      parsed = JSON.parse(readUtf8(identityFile));
    } catch (error) {
      throw Error('Hub 会话身份文件不可用（预热槽位尚未绑定或已释放）：' + (error?.message || error));
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Error('Hub 会话身份文件格式无效');
    }
    return {
      port: Number(parsed.port),
      token: typeof parsed.token === 'string' ? parsed.token : '',
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
      teamToken: typeof parsed.teamToken === 'string' ? parsed.teamToken : '',
    };
  }
  return {
    port: Number(env.CLAUDE_HUB_PORT),
    token: env.CLAUDE_HUB_TOKEN,
    sessionId: env.CLAUDE_HUB_SESSION_ID || env.AI_HUB_SESSION_ID, // 原生 Codex 只带后者（core/session-manager.js）
    teamToken: env.CLAUDE_HUB_TEAM_TOKEN,
  };
}

// options 供 hub 命令（scripts/hub.js）复用：换路径 /api/hub、放宽超时、超时提示带重试键。
function post(body, env = process.env, { path = '/api/team', timeoutMs = 30000, timeoutHint = '' } = {}) {
  let identity;
  try { identity = resolveSessionIdentity(env); }
  catch (error) { return Promise.reject(error); }
  const { port, token, sessionId, teamToken } = identity;
  if (!port || !token || !sessionId) return Promise.reject(Error('没找到 Hub 会话环境变量（CLAUDE_HUB_PORT / CLAUDE_HUB_TOKEN / CLAUDE_HUB_SESSION_ID）；这个命令只能在 Hub 里的会话中运行'));
  if (!teamToken) return Promise.reject(Error('当前会话启动于旧版 Hub，重启该会话后可用'));
  const data = Buffer.from(JSON.stringify({ ...body, token, sessionId, teamToken }), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        clearTimeout(deadline);
        let parsed = {};
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
        if (res.statusCode === 200) resolve(parsed.result);
        else reject(Error(parsed.error || `Hub 返回 ${res.statusCode}`));
      });
    });
    const deadline = setTimeout(() => {
      const error = Error(`Hub 没在 ${Math.round(timeoutMs / 1000)} 秒内回应，` + (timeoutHint || '结果未知：先用 status 核对，别直接重发'));
      reject(error);
      req.destroy(error);
    }, timeoutMs);
    req.on('error', error => { clearTimeout(deadline); reject(Error('连不上 Hub：' + error.message)); });
    req.end(data);
  });
}

async function main(argv) {
  const cmdGuard = require('./cmd-argv-guard');
  const req = buildRequest(argv);
  const result = await post(req);
  const warning = cmdGuard.annotateReceipt(result, req.args?.message);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (warning) process.stderr.write(cmdGuard.red(warning) + '\n');
}

if (require.main === module) Promise.resolve().then(() => main(require('./cmd-argv-guard').guardCmdArgv(process.argv.slice(2), process.env, 'hub-team').argv)).catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
module.exports = { buildRequest, post, parse, resolveSessionIdentity };
