'use strict';

// 成员（组队成员与挂到负责人名下的会话）调用写类、命令类工具前，Claude 的同步 PreToolUse hook
// （scripts/session-hub-hook.py 的 member-guard）把工具名和参数发到这里；Hub 按 core/member-guard-rules.js
// 负责人放行：hub-team pass --to <成员编号>，放行该成员最近被拦的那一条，30 分钟内原样重试一次有效
// （「原样」按归一化指纹比：空白、引号、斜杠、2>&1、末尾 | tail 这类差异不算改了命令；类别也须一致）。
// 范围放行：hub-team pass --to <成员> --scope del|git [--ttl 分钟]，TTL 内同类可范围放行的操作不再逐条拦
// （git 只覆盖推非 master/main 分支；del 只覆盖工作根第 2 层以下和临时目录）；②④⑤ 与推/改主干永远逐条批。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { classify, memberFlagDir, normalizeCommand, memberDirsFromTask, CATEGORY: CATEGORY_LABEL } = require('../../core/member-guard-rules');

const PASS_TTL_MS = 30 * 60 * 1000;
const SCOPE_MAX_MS = 120 * 60 * 1000;
const SCOPE_CATEGORIES = new Set(['del', 'git']);
const NOTIFY_DEDUP_MS = 10 * 60 * 1000;

function gitBranch(dir) {
  return new Promise(resolve => {
    execFile('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { windowsHide: true, timeout: 3000 },
      (error, stdout) => resolve(error ? null : String(stdout || '').trim() || null));
  });
}
async function dirBirth(dir) {
  try { const st = await fs.promises.stat(dir); return st.birthtimeMs || st.ctimeMs || 0; }
  catch (error) { return error && error.code === 'ENOENT' ? null : 0; }
}
// 删除判定只认新建的「目录」：单个文件不按自己的创建时间放行（W2 返工）
async function isFileAt(p) {
  try { return (await fs.promises.stat(p)).isFile(); } catch { return false; }
}
const uniq = list => [...new Set(list.filter(Boolean).map(p => path.resolve(p)))];

function createMemberGuard({ getTeamService, getSession, hubDataDir, isolated = false, logger = console,
  now = () => Date.now(), branchOf = gitBranch, birthOf = dirBirth, fileOf = isFileAt, env = process.env } = {}) {
  const lastBlocked = new Map(); // sid -> { fingerprint, category, label, reason, command, at }
  const passes = new Map();      // sid -> { fingerprint, loose, category, until }
  const scopes = new Map();      // sid -> Map(category -> until)
  const notified = new Map();    // sid + fingerprint -> at
  const home = os.homedir();
  const tempRoots = uniq([env.TEMP, env.TMP, os.tmpdir()]);
  // 生产数据目录始终保护；隔离 Hub 里另外保护它自己的数据目录（实测用）。
  const dataDirs = uniq([path.join(home, '.ai-hub-community'), hubDataDir]);
  const programDirs = uniq([]);
  const protectedPids = isolated ? new Set() : new Set([process.pid]);
  const logFile = hubDataDir ? path.join(hubDataDir, 'logs', 'member-guard.jsonl') : null;

  function log(entry) {
    if (!logFile) return;
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + '\n', 'utf8'); }
    catch { /* 只是留痕 */ }
  }
  function fingerprintOf(toolName, toolInput) {
    const t = toolInput && typeof toolInput === 'object' ? toolInput : {};
    return `${toolName}\n${String(t.command || t.file_path || t.notebook_path || '').trim()}`;
  }
  function looseFingerprintOf(toolName, toolInput) {
    const t = toolInput && typeof toolInput === 'object' ? toolInput : {};
    const tool = toolName === 'PowerShell' ? 'Bash' : toolName; // 同一条命令换个 shell 工具重试也认
    return `${tool}\n${normalizeCommand(t.command || t.file_path || t.notebook_path || '')}`;
  }
  function activeScopes(sid) {
    const m = scopes.get(sid);
    if (!m) return null;
    for (const [cat, until] of m) if (until < now()) m.delete(cat);
    if (!m.size) { scopes.delete(sid); return null; }
    return new Set(m.keys());
  }
  // 成员计划里的那一条（任务书原文在这里；名册里的成员记录不存任务原文）
  function planSpecOf(team, member) {
    const plan = (team.plans || []).find(p => p.id === member.planId);
    return plan ? (plan.members || []).find(x => x.memberId === member.memberId) || null : null;
  }

  async function check({ sessionId, toolName, toolInput, cwd } = {}) {
    try {
      const service = getTeamService && getTeamService();
      const found = service?.teamOfMember?.(sessionId);
      if (!found || !found.member) return { decision: 'allow' };
      const { team, member } = found;
      const session = getSession?.(sessionId);
      const sessionCwd = session?.info?.cwd || session?.cwd || '';
      const workRoots = [require('../../core/storage-roots').workspaceRoot({ fallback: require('node:path').join(require('node:os').homedir(), 'AIWork') })];
      // 共享的一级项目目录不整体放进来（防误删队友产物）；入队后新建的子目录与缓存目录由规则按创建时间认。
      const taskDirs = memberDirsFromTask([member.task, planSpecOf(team, member)?.task].filter(Boolean).join('\n'), member.memberId, workRoots);
      const scopeSet = activeScopes(sessionId);
      let scopedHits = null;
      const hit = await classify({ toolName, toolInput }, {
        cwd: cwd || sessionCwd, access: member.access === 'read' ? 'read' : 'write', env,
        allowRoots: uniq([sessionCwd, cwd, member.cwd, member.worktree?.path, ...taskDirs, ...tempRoots]), tempRoots,
        workRoots, joinedAt: Number(member.joinedAt) || 0,
        hubDataDir: dataDirs, hubProgramDir: programDirs, protectedPids, branchOf, dirBirth: birthOf, isFile: fileOf,
        ...(scopeSet ? { scopes: scopeSet, onScopePass: list => { scopedHits = list; } } : {}),
      });
      if (!hit) {
        if (!scopedHits) return { decision: 'allow' };
        const cats = [...new Set(scopedHits.map(x => x.category))];
        log({ event: 'passed-scope', member: member.memberId, sid: sessionId, category: cats.join(','),
          reasons: scopedHits.map(x => x.reason).slice(0, 5), command: String(toolInput?.command || '').slice(0, 500) });
        return { decision: 'allow', passed: true, scoped: true };
      }
      const fingerprint = fingerprintOf(toolName, toolInput);
      const loose = looseFingerprintOf(toolName, toolInput);
      const pass = passes.get(sessionId);
      const match = !pass || pass.until < now() ? null
        : pass.fingerprint === fingerprint ? 'exact'
        : pass.category !== hit.category ? null
        : pass.loose === loose ? 'normalized'
        // 危险段相同：重试里的每个拦点都在放行时那几个里（只对 ① git / ③ 删除 两类这样比；②④⑤ 只认整条一致或归一化一致）
        : SCOPE_CATEGORIES.has(hit.category) && hit.keys?.length && pass.keys?.length && hit.keys.every(k => pass.keys.includes(k)) ? 'same-risk'
        : null;
      if (match) {
        passes.delete(sessionId);
        log({ event: 'passed', member: member.memberId, sid: sessionId, category: hit.category, command: hit.command, ...(match === 'exact' ? {} : { match }) });
        return { decision: 'allow', passed: true };
      }
      lastBlocked.set(sessionId, { fingerprint, loose, ...hit, at: now() });
      log({ event: 'blocked', member: member.memberId, sid: sessionId, category: hit.category, reason: hit.reason, command: hit.command });
      if (hit.category === 'read') {
        return { decision: 'deny', reason: `已拦截：你是只读成员（审查类任务），不能写文件——${hit.reason}。请只读代码、跑只读检查，把结论写进回执；确需写文件先向负责人说明。` };
      }
      const key = sessionId + '\n' + fingerprint;
      if (!(notified.get(key) > now() - NOTIFY_DEDUP_MS)) {
        notified.set(key, now());
        const scopeHint = hit.scopeable && SCOPE_CATEGORIES.has(hit.category)
          ? `；同类会反复出现时可用 \`hub-team pass --to ${member.memberId} --scope ${hit.category}\`（30 分钟内同类不再逐条拦，${hit.category === 'git' ? '只覆盖推非 master/main 分支' : '只覆盖工作根第 2 层以下与临时目录'}）` : '';
        try {
          service.notifyLead?.(team.leadSid, `【权限拦截】${member.memberId}（${member.title || member.role || ''}）的命令被拦下：${hit.label}。\n原因：${hit.reason}\n命令：${hit.command}\n` +
            `能定就自己定：放行这一条用 \`hub-team pass --to ${member.memberId}\`（30 分钟内原样重试一次有效）${scopeHint}；不可逆或对外的事走「等你拍板」问用户。`, { wake: true });
        } catch (error) { logger.warn?.('[member-guard] 通知负责人失败', error.message); }
      }
      return { decision: 'deny', reason: `已拦截，已报告负责人：${hit.label}——${hit.reason}。不要换别的命令或通道绕过；等负责人放行后原样重试这一条，或改用不触碰这条边界的做法。` };
    } catch (error) {
      logger.warn?.('[member-guard] 判定出错，放行', error && error.message);
      return { decision: 'allow', error: String(error && error.message || error) };
    }
  }

  // 负责人放行某成员最近被拦的一条（一次性、30 分钟内有效）；带 scope 时改为 TTL 内的同类范围放行。
  function pass(callerSid, args = {}) {
    const service = getTeamService && getTeamService();
    const team = service?.teamOfLead?.(callerSid);
    if (!team) throw Error('只有负责人能放行被拦的命令');
    const memberId = String(args.to || args.memberId || '').trim();
    const member = (team.members || []).find(m => m.memberId === memberId && m.sid);
    if (!member) throw Error('用法：pass --to <成员编号>（如 m3）[--scope del|git] [--ttl 分钟]');
    const last = lastBlocked.get(member.sid);
    if (args.scope != null && args.scope !== '') return passScope(callerSid, service, member, last, args);
    if (!last) throw Error(`${memberId} 最近没有被拦的命令`);
    passes.set(member.sid, { fingerprint: last.fingerprint, loose: last.loose, category: last.category, keys: last.keys || [], until: now() + PASS_TTL_MS });
    log({ event: 'pass-granted', member: memberId, sid: member.sid, by: callerSid, command: last.command });
    Promise.resolve().then(() => service.invoke?.(callerSid, 'send', { to: memberId, message: `负责人放行了你刚才被拦的命令（${last.label}）：30 分钟内原样重试这一条一次有效。\n${last.command}`, wake: true }))
      .catch(error => logger.warn?.('[member-guard] 通知成员失败', error && error.message));
    return { ok: true, memberId, command: last.command, validMinutes: PASS_TTL_MS / 60000 };
  }

  // 范围放行：只开 del / git 两类。红线（推/改 master/main、merge_task.py、删 Hub 生产目录或工作根本身与一级项目目录、
  // ②④⑤）在规则里判为不可范围放行（scopeable=false），范围放行永远覆盖不到，只能逐条 pass。
  function passScope(callerSid, service, member, last, args) {
    const scope = String(args.scope).trim().toLowerCase();
    if (!SCOPE_CATEGORIES.has(scope)) throw Error('--scope 只能是 del 或 git；②杀进程、④改 Hub 生产配置、⑤计费 API 密钥必须逐条放行（不带 --scope）');
    const ttlMin = args.ttl == null || args.ttl === '' || args.ttl === true ? PASS_TTL_MS / 60000 : Number(args.ttl);
    if (!Number.isFinite(ttlMin) || ttlMin <= 0) throw Error('--ttl 写分钟数（默认 30，上限 120）');
    const ms = Math.min(Math.round(ttlMin * 60000), SCOPE_MAX_MS);
    const until = now() + ms, minutes = Math.round(ms / 60000);
    if (!scopes.has(member.sid)) scopes.set(member.sid, new Map());
    scopes.get(member.sid).set(scope, until);
    const lastOutside = !!(last && last.category === scope && !last.scopeable);
    log({ event: 'scope-granted', member: member.memberId, sid: member.sid, by: callerSid, scope, minutes, until: new Date(until).toISOString(),
      ...(last ? { lastCommand: last.command, lastCovered: last.category === scope && !!last.scopeable } : {}) });
    const covers = scope === 'git' ? '推送非 master/main 分支' : '删除工作根第 2 层以下与临时目录里的文件';
    const still = scope === 'git' ? '推送或改写 master/main、merge_task.py 仍逐条拦' : 'Hub 生产目录、工作根本身与一级项目目录、系统目录仍逐条拦';
    const lastNote = lastOutside ? `\n注意：你最近被拦的那一条不在范围放行之内（${last.reason}），仍需负责人逐条放行。` : '';
    const clock = new Date(until).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    Promise.resolve().then(() => service.invoke?.(callerSid, 'send', { to: member.memberId, wake: true,
      message: `负责人给你开了范围放行（${CATEGORY_LABEL[scope]}）：${minutes} 分钟内（到 ${clock}）${covers}不再逐条拦；${still}。之前被拦的同类命令直接重试即可。${lastNote}` }))
      .catch(error => logger.warn?.('[member-guard] 通知成员失败', error && error.message));
    return { ok: true, memberId: member.memberId, scope, validMinutes: minutes, until: new Date(until).toISOString(),
      ...(lastOutside ? { note: `最近被拦的那一条不在范围内（${last.reason}），需不带 --scope 逐条放行` } : {}) };
  }

  // 按名册维护标记文件：在队成员（与 teamOfMember 同口径：有会话、未离队）各一个空文件，其余删掉。
  // hook 的 shell 判断看到文件才去问 Hub，所以运行中才入队的会话也立即受保护。
  const flagDir = hubDataDir ? memberFlagDir(hubDataDir) : null;
  // addOnly：只补不删（名册落盘时只看这一队，其余队的标记不能因此被删）；整体对账由定时同步做。
  function syncFlags({ teams = null, addOnly = false } = {}) {
    if (!flagDir) return { ok: false };
    const service = getTeamService && getTeamService();
    const want = new Set();
    for (const team of teams || service?.listTeams?.() || []) for (const m of team.members || []) {
      if (m && m.sid && m.status !== 'dismissed' && /^[\w-]{4,80}$/.test(m.sid)) want.add(m.sid);
    }
    fs.mkdirSync(flagDir, { recursive: true });
    const have = new Set(fs.readdirSync(flagDir));
    for (const sid of want) if (!have.has(sid)) fs.writeFileSync(path.join(flagDir, sid), '', 'utf8');
    if (!addOnly) for (const name of have) if (!want.has(name)) { try { fs.unlinkSync(path.join(flagDir, name)); } catch {} }
    return { ok: true, members: want.size };
  }

  return { check, pass, syncFlags, flagDir, _state: { lastBlocked, passes, scopes } };
}

module.exports = { createMemberGuard, PASS_TTL_MS };
