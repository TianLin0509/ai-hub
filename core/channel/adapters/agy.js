'use strict';
// `agy --conversation <同 id>`。只能冷接：两边同时写同一会话 2 次里 2 次错乱（m3 实测），所以先停一方、
// 核实进程树退出，再起另一方。本文件不 require session-manager；ctx 按设计修订 1 的合同由 core 提供：
//   ctx.options    建会话参数（id、cwd、model、effort、antigravityProfile…；旧名 ctx.opts 兼容）
//   ctx.info       会话 info（acpSid / geminiChatId 即原生会话 id）
//   ctx.env        会话环境（已套好账号 home 与专线出口）；ctx.dataDir Hub 数据目录
//   ctx.structured / ctx.pty   当前句柄，不存在为 null
//   ctx.startPty({resumeId, args, command}) / ctx.stopPty(handle)   由 core 起停终端（node-pty、隐藏窗口、进程树结束）
//   ctx.screenText()  终端屏幕文本；ctx.waitPtyReady({timeoutMs, prelude, isReady})  core 循环调 prelude 直到就绪
//   ctx.writeKeys(keys)  core 没给 waitPtyReady 时，由本适配器自己轮询并按键
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const agy = require('../../antigravity-config');
const { createAgyAcpSession, hasNativeHistory, hasCompletedHistory } = require('../../agy-acp-session');
const detector = require('../../group-chat-cli-ready-detector');
const { splitHubEnvelopes } = require('../../synthetic-user-filter');
const { normalizeText } = require('../outbox');

const kind = 'gemini';
const TAIL_USER_TEXTS = 20;
// 结构化就绪时限（控制器重连 / 交回卡片时用）：`agy acp` 冷启动 session/new 正常 25 秒、抖动时 30 秒以上，
// 单次请求时限已放宽到 90 秒（agy-acp-session ACP_REQUEST_TIMEOUT_MS），这里多留 5 秒给进程拉起。
const STRUCTURED_READY_TIMEOUT_MS = 95000;
const STOP_VERIFY_MS = 8000;
// 停来源核实退出的时限：默认 8 秒（设计 2.2 第 3 步）；ctx.stopTimeoutMs 可改（测试机满载时 taskkill 本身就要好几秒）。
const stopMs = ctx => Number(ctx?.stopTimeoutMs) > 0 ? Number(ctx.stopTimeoutMs) : STOP_VERIFY_MS;

// 终端里出现、会挡住输入或需要判断的画面。顺序即优先级。
const SCREENS = [
  // 真掉登录是终态：交给用户在终端里登录，不自动按键。
  { reason: 'login', re: /Select login method|sign in to continue/i, blocked: '需要在终端里登录 Antigravity' },
  // 首次启动的「选主题」引导页（[Next] · ↑/↓ Navigate · enter Confirm）：默认项 terminal，回车即确认进入下一页。
  // 只认屏幕末尾的那一页（tail），翻过去之后旧画面不再算；服务条款页涉及同意，仍交给用户在终端里完成。
  // 负责人 #973（m19 #957 真机 0/5）：TUI 刚画出引导页时还不收键，早按的回车被吞；引导可能多页且画面相似。
  // 所以每次画面有变化、仍停在引导页就再按一次回车（同一画面只按一次，间隔 ≥1.5 秒），本次交接合计最多 6 次；
  // 匹配前先把 92 列折行接回（底栏「a↵ccept-edits」）；引导页之后若已出现服务条款页，绝不代按。
  { reason: 'theme', re: /Choose your color scheme[\s\S]*?\[Next\][\s\S]*?enter Confirm/i, keys: '\r', tail: 4000,
    unwrap: true, perChange: true, notAfter: /Terms of Service/i, delayMs: 1500, budgetMax: 6 },
  { reason: 'onboarding', re: /Choose your color scheme|Terms of Service & Data Use/i, blocked: 'Antigravity 首次启动设置需要在终端里完成' },
  // 新目录信任提示：默认项是「Yes, I trust this folder」，回车即确认（会话工作目录本就由 Hub 预先信任）。
  { reason: 'trust', re: /Do you trust the contents of this project/i, keys: '\r', requireAfter: /> ?Yes, I trust this folder/i },
  // 每次启动刷新 Google 令牌时先画「not signed in / Signing in…」，1–6 秒内自己进输入框：过渡，不判失败。
  { reason: 'signing-in', re: /not signed in|Signing in\.\.\./i, wait: true },
  // 新模型上线横幅（esc to dismiss）挡住输入框：按一次 Esc（负责人 #1367：本次交接最多 1 次）。
  { reason: 'banner', re: /esc to dismiss/i, keys: '\x1b', tail: 1500, maxRetries: 1, budgetMax: 1 },
];
// 终审 m21 P2-1：引导页（选主题）有 30 多行，标题「Choose your color scheme」在上半；控制器默认只读末尾 12 行会认不出。
const SCREEN_LINES = 40;
const READY = /(?:^|\n)[─━]{5,}\n>(?:\s*|[^\n]*\(shift\+tab to cycle\)\s*)\n[─━]{5,}\n\? for shortcuts/;

function lastIndex(text, re) {
  const scan = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let last = -1, hit, count = 0;
  while ((hit = scan.exec(text)) !== null) { last = hit.index; count++; if (hit.index === scan.lastIndex) scan.lastIndex++; }
  return { last, count };
}

// screenText 是终端原始缓冲（追加流）。返回 {reason, keys?, wait?, blocked?, id} 或 null（没有遮挡）。
// id = 原因 + 第几次出现，调用方对同一 id 只按一次键（缓冲里旧画面不会被重复处理）。
// 终端按固定列宽折行：写满一行（最长行宽）的行与下一行接回，避免词被拆开后匹配不上。
function unwrapLines(text) {
  const lines = text.split('\n');
  const width = lines.reduce((m, l) => Math.max(m, l.length), 0);
  if (width < 60) return text;
  let out = '';
  lines.forEach((line, i) => { out += line + (i < lines.length - 1 && line.length < width - 1 ? '\n' : ''); });
  return out;
}

// 画面指纹：同一页面只按一次，画面变了（TUI 补画、翻到相似的下一页）才再按。
function fingerprint(text) {
  let h = 5381;
  const s = text.replace(/\s+/g, ' ');
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

function prelude(screenText) {
  const raw = detector.terminalText(screenText);
  const readyRaw = lastIndex(raw, READY).last;
  for (const screen of SCREENS) {
    const text = screen.unwrap ? unwrapLines(raw) : raw;
    const readyAt = screen.unwrap ? lastIndex(text, READY).last : readyRaw;
    const { last, count } = lastIndex(text, screen.re);
    if (last < 0) continue;
    if (screen.tail ? last < text.length - screen.tail : last < readyAt) continue;  // 已被之后的输入框画面盖掉
    if (screen.blocked) return { reason: screen.reason, blocked: screen.blocked, id: screen.reason + '#' + count };
    if (screen.wait) return { reason: screen.reason, wait: true, id: screen.reason + '#' + count };
    if (screen.requireAfter && !screen.requireAfter.test(text.slice(last))) {
      return { reason: screen.reason, blocked: '终端里的确认项不在默认位置，请在终端里选择', id: screen.reason + '#' + count };
    }
    if (screen.perChange) {
      const after = text.slice(last);
      // 负责人 #1359 P2-3：屏幕上任何位置出现服务条款就不再当主题页（不只看主题页之后），交给后面的 onboarding 判阻断。
      if (screen.notAfter && screen.notAfter.test(text)) continue;
      return { reason: screen.reason, keys: screen.keys, id: screen.reason + '#' + count + '#' + fingerprint(after),
        maxRetries: 1, delayMs: screen.delayMs, budgetKey: screen.reason, budgetMax: screen.budgetMax };
    }
    return { reason: screen.reason, keys: screen.keys, id: screen.reason + '#' + count,
      ...(screen.maxRetries ? { maxRetries: screen.maxRetries } : {}), ...(screen.budgetMax ? { budgetKey: screen.reason, budgetMax: screen.budgetMax } : {}) };
  }
  return null;
}

// 负责人 #1367（真机 2026-11-30 13:40 起）：agy 启动后约 5–10 秒会异步弹服务端推送的公告横幅
// （「Introducing Gemini 4 Neon … esc to dismiss」），弹出时把输入框里已贴入的内容清掉。
// 刚启动就投第一条消息前先等启动画面稳定：横幅出现 → 由按键方按一次 Esc，横幅消失、输入框静 1 秒即可；
// 没有横幅 → 启动满 STARTUP_SETTLE_MS 且画面 STARTUP_QUIET_MS 不变。只判断，不按键；总上限由调用方按自己的预算封顶。
const STARTUP_SETTLE_MS = 15000;
const STARTUP_QUIET_MS = 2000;
function startupSettle(screenText, { sinceLaunchMs = 0, quietMs = 0, bannerDismissed = false } = {}) {
  // 输入框原样认一次、接回折行再认一次：主进程屏幕分隔线正好占满一行，只认接回版会把它和下一行「>」粘在一起而永远认不出
  // （真机 c-fresh：why=no-input-box 等满上限）；窄窗口里分隔线折成两段，只认原样版又认不出。
  const raw = detector.terminalText(String(screenText || ''));
  const text = unwrapLines(raw);
  if (/esc to dismiss/i.test(raw) || /esc to dismiss/i.test(text)) return { state: 'banner' };
  if (lastIndex(raw, READY).last < 0 && lastIndex(text, READY).last < 0) return { state: 'wait', why: 'no-input-box' };
  if (bannerDismissed && quietMs >= 1000) return { state: 'done', why: 'banner-dismissed' };
  if (sinceLaunchMs >= STARTUP_SETTLE_MS && quietMs >= STARTUP_QUIET_MS) return { state: 'done', why: 'quiet' };
  return { state: 'wait', why: 'settling' };
}

// 空输入框已画出，且没有未处理的遮挡（已按过键的横幅、信任提示不再算）。
function inputReady(screenText, handled = new Set()) {
  if (lastIndex(detector.terminalText(screenText), READY).last < 0) return false;
  const blocker = prelude(screenText);
  return !blocker || (!!blocker.keys && handled.has(blocker.id));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// 交给 core 轮询时也保证同一遮挡（同一 id）只按一次键：横幅文字按掉后仍留在缓冲里，重复按会多发 Esc / 回车。
function onceKeys(fn) {
  const done = new Set();
  return text => { const a = fn(text); if (!a?.keys) return a; if (done.has(a.id)) return { ...a, keys: undefined }; done.add(a.id); return a; };
}
// 两种 ctx 写法都接：骨架（handle / relaunchStructured / relaunchPty / stopCurrent / writeRaw / killTree）
// 与修订 4 第 9 条（options / structured / pty / startPty / stopPty / waitPtyReady）。
const isStructured = h => !!h && typeof h.send === 'function' && 'threadId' in h;
const structuredOf = ctx => ctx.structured || (isStructured(ctx.handle) ? ctx.handle : null);
const ptyOf = ctx => ctx.pty || (ctx.handle && !isStructured(ctx.handle) ? ctx.handle : null);
const writeKeysOf = ctx => ctx.writeKeys || ctx.writeRaw || null;
// 终端：自己轮询屏幕，按 prelude 处理遮挡（同一 id 只按一次），「登录刷新」只等不判失败，直到出现空输入框。
async function ready(ctx, channel, more = {}) {
  const opt = typeof channel === 'string' ? { ...more, to: channel } : { ...(channel || {}) };
  const { timeoutMs = 45000, pollMs = 200 } = opt;
  const to = opt.to || ctx.to || (ptyOf(ctx) ? 'pty' : 'structured');
  if (to === 'structured') {
    const session = structuredOf(ctx);
    if (!session) throw new Error('Antigravity 结构化通道未启动');
    await session.start();
    if (session.runtime.connection !== 'connected') throw new Error('Antigravity 结构化通道未连接');
    return { ok: true };
  }
  const write = writeKeysOf(ctx);
  // 修订 6 K3：控制器托管按键（ctx.preludeManaged）时，这里只判就绪与不可代按的阻断，不自己按键（评审 P1-9：双重按键）。
  // 取消：托管期间进来、托管结束（总时限到 / 回滚 / 完成）就停；终端句柄换了也停；或显式 ctx.signal。
  const managedAtStart = !!ctx.preludeManaged;
  const handleAtStart = ptyOf(ctx);
  const cancelled = () => (managedAtStart && !ctx.preludeManaged) || !!ctx.signal?.aborted
    || (handleAtStart && ptyOf(ctx) && ptyOf(ctx) !== handleAtStart);
  if (managedAtStart && typeof ctx.screenText === 'function') {
    // 控制器按过的遮挡：同一 id 出现超过 1.5 秒（控制器 0.5 秒内就按）就当作已交给控制器处理，不再挡就绪判断。
    const firstSeen = new Map();
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      if (cancelled()) throw Object.assign(new Error('Antigravity 终端就绪等待已取消'), { code: 'AGY_READY_CANCELLED' });
      const screen = String(ctx.screenText({ lastLines: SCREEN_LINES }) || '');
      const blocker = prelude(screen);
      if (blocker?.blocked) throw Object.assign(new Error(blocker.blocked), { code: 'AGY_SCREEN_BLOCKED', reason: blocker.reason, userAction: true });
      const handled = new Set();
      if (blocker?.keys) {
        if (!firstSeen.has(blocker.id)) firstSeen.set(blocker.id, Date.now());
        if (Date.now() - firstSeen.get(blocker.id) > 1500) handled.add(blocker.id);
      }
      if (inputReady(screen, handled)) return { ok: true, handled: [] };
      last = blocker;
      await sleep(pollMs);
    }
    throw Object.assign(new Error(last?.reason === 'signing-in' ? 'Antigravity 终端登录刷新超时' : 'Antigravity 终端未在期限内就绪'),
      { code: 'AGY_PTY_NOT_READY', reason: last?.reason || null });
  }
  if ((!write || typeof ctx.screenText !== 'function') && typeof ctx.waitPtyReady === 'function') {
    // core 的 waitPtyReady({timeoutMs, prelude, isReady})；修订 4 写法 waitPtyReady(handle, opts)。
    const waitOpts = { prelude: onceKeys(prelude), isReady: inputReady, timeoutMs, maxRetries: 3, retryDelayMs: 500 };
    return ctx.waitPtyReady.length >= 2 ? ctx.waitPtyReady(ptyOf(ctx), waitOpts) : ctx.waitPtyReady(waitOpts);
  }
  if (!write || typeof ctx.screenText !== 'function') throw new Error('接线缺少终端屏幕或按键入口');
  const handled = new Set();
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (cancelled()) throw Object.assign(new Error('Antigravity 终端就绪等待已取消'), { code: 'AGY_READY_CANCELLED' });
    const screen = String(ctx.screenText({ lastLines: SCREEN_LINES }) || '');
    const blocker = prelude(screen);
    if (blocker?.blocked) throw Object.assign(new Error(blocker.blocked), { code: 'AGY_SCREEN_BLOCKED', reason: blocker.reason, userAction: true });
    if (blocker?.keys && !handled.has(blocker.id)) {
      handled.add(blocker.id);
      await write(blocker.keys);
    } else if (inputReady(screen, handled)) return { ok: true, handled: [...handled] };
    last = blocker;
    await sleep(pollMs);
  }
  throw Object.assign(new Error(last?.reason === 'signing-in' ? 'Antigravity 终端登录刷新超时' : 'Antigravity 终端未在期限内就绪'),
    { code: 'AGY_PTY_NOT_READY', reason: last?.reason || null });
}

function nativeId(info = {}) {
  const id = info?.acpSid || info?.geminiChatId || null;
  return id && agy.UUID.test(id) ? id : null;
}
// 参数可以是句柄，也可以是 ctx（骨架写法）。
const pidOf = handle => Number.isInteger(handle?.pid) && handle.pid > 0 ? [handle.pid] : [];
const isCtx = x => !!x && typeof x === 'object' && ('handle' in x || 'structured' in x || 'pty' in x || 'options' in x);
const structuredPids = x => pidOf(isCtx(x) ? structuredOf(x) : x);
const ptyPids = x => pidOf(isCtx(x) ? ptyOf(x) : x);

function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }
function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 7000 });
  else try { process.kill(pid, 'SIGKILL'); } catch {}
}
// 只结束本会话记录的进程树，然后核实全部退出（超时 8 秒）。
async function stopTree(pids, timeoutMs = STOP_VERIFY_MS, ctx = {}) {
  for (const pid of pids) {
    if (typeof ctx.killTree === 'function') { if (alive(pid)) await ctx.killTree(pid, { timeoutMs }); continue; }
    if (alive(pid)) killTree(pid);
  }
  const deadline = Date.now() + timeoutMs;
  while (pids.some(alive)) {
    if (Date.now() > deadline) throw Object.assign(new Error('Antigravity 进程未在 8 秒内退出，未启动另一通道'), { code: 'AGY_STOP_TIMEOUT' });
    await sleep(100);
  }
}

// ctx.options 是 core 的启动参数 {kind, opts, cwd, env}；旧写法 ctx.opts / 直接给 opts 也接。
const optionsOf = ctx => {
  const o = ctx.options || ctx.opts || {};
  return o.opts && typeof o.opts === 'object' ? { ...o.opts, ...(o.cwd ? { cwd: o.cwd } : {}) } : o;
};
const envOf = ctx => ctx.env || ctx.options?.env || process.env;
// 冷接到终端时用「当前」模型（结构化里换过的也算），不是建会话时的那个（兼容必修 A02）。
function currentModel(ctx) {
  const live = structuredOf(ctx)?.currentModel;
  const info = ctx.info?.currentModel?.id || ctx.info?.model;
  const model = live || info || optionsOf(ctx).model;
  return model && /^[\w.-]+$/.test(model) ? model : optionsOf(ctx).model;
}
// 终端权限档（W-E）：用户在卡片里选过询问类档、且这个会话不是 AI 驱动的终端轮次（aiTerminalOnly）时，
// 本人进终端沿用所选档，不静默升成全自动；其余照旧全自动。
function terminalPermission(ctx) {
  // 兜底读结构化会话恢复出来的档位（agy 第 10 轮 P1-2）：info 上没写时，重启后也不静默升成全自动。
  const choice = ctx?.info?.agyPermissionMode || ctx?.info?.nativeRuntime?.permissionChoice;
  return choice && choice !== 'bypass' && !ctx?.info?.aiTerminalOnly ? choice : undefined;
}
// permission 由调用方算一次传进来：生成启动参数与登记 launchedPermission 用同一份，不在 await 之后重读（#2070 P1）。
const ptyOptions = (ctx, permission = terminalPermission(ctx)) => ({ ...optionsOf(ctx), model: currentModel(ctx), permissionMode: permission });
// 每个会话当前这个终端是按哪一档启动的；AI 消息要进一个按询问档开着的终端时，控制器先按全自动重开终端（不然会卡在没人批）。
const launchedPermission = new Map();
// 没有启动记录（不是经 Hub 已知入口启动的终端）= 档位未知，按需要确认处理：AI 消息先按全自动重开一次再发（#2067 P2）。
function terminalNeedsRelaunch(ctx) {
  const id = ctx?.sessionId;
  if (!id) return false;
  const launched = launchedPermission.get(id);
  if (!launched) return true;
  return launched !== 'bypass' && (terminalPermission(ctx) || 'bypass') !== launched;
}
// 终端由 session-manager 直接启动（建会话、原地换模型重拉）时登记这次的档位；permissionMode 为空即全自动。
const ASK_MODES = new Set(['default', 'accept-edits', 'auto', 'plan']);
function noteTerminalLaunch(sessionId, permissionMode) {
  if (sessionId) launchedPermission.set(sessionId, ASK_MODES.has(permissionMode) ? permissionMode : 'bypass');
}
function sessionOpts(ctx, resumeId) {
  const id = resumeId || nativeId(ctx.info) || null;
  return { ...optionsOf(ctx), acpSid: id, geminiChatId: id, useResume: !!id,
    ...(ctx?.info?.agyPermissionMode ? { agyPermissionMode: ctx.info.agyPermissionMode } : {}) };
}
// 宿主（core/session-channel-host.js）给的 ctx.structured / ctx.pty 是只读取值器：严格模式下直接赋值会抛 TypeError。
// 只在属性可写或有 setter 时回写（单测的普通对象照常记下），真实宿主里由取值器读当前句柄。
function remember(ctx, key, value) {
  const d = Object.getOwnPropertyDescriptor(ctx, key);
  if (!d || d.writable || d.set) ctx[key] = value;
}
async function startStructured(ctx, { resumeId } = {}) {
  let session;
  if (typeof ctx.relaunchStructured === 'function') session = await ctx.relaunchStructured({ resumeId });
  else session = (ctx.createStructured || createAgyAcpSession)(sessionOpts(ctx, resumeId), envOf(ctx), { dataDir: ctx.dataDir });
  remember(ctx, 'structured', session);
  await session.start();
  return session;
}
async function stopStructured(ctx) {
  const session = structuredOf(ctx);
  const pids = structuredPids(session);
  // 骨架：stopCurrent 停掉写入方并核实进程树退出，卡片和记录保留（直接 kill 会被 Hub 当成会话关闭）。
  // 终审 m21 P1-3：宿主的 stopCurrent 已带 birth 校验核实进程树退出；之后再按裸 PID 强杀，PID 被复用时会误杀别的进程。
  if (typeof ctx.stopCurrent === 'function') await ctx.stopCurrent({ timeoutMs: stopMs(ctx) });
  else { if (session) session.kill(); await stopTree(pids, stopMs(ctx), ctx); }
  remember(ctx, 'structured', null);
}
// 终端冷接：与新建终端会话同一条启动命令（bypass、accept-edits、settings、model），强制 --conversation <同 id>。
// 已分配 id 但还没有原生历史（第一句还没发出就转终端）：起新会话，不加 --conversation，id 由终端的 hook 绑定（修订 4 第 6 条）。
function ptyEnv(ctx) {
  const env = { ...envOf(ctx) };
  if (env.CLAUDE_HUB_HOME_DIR) env.USERPROFILE = env.HOME = agy.home(env);
  return env;
}
function ptyResume(ctx, resumeId, env) {
  const id = resumeId || nativeId(ctx.info);
  // 原生文件暂时读不到，但结构化会话里已有完成的轮次：一定聊过，照原 id 接上，不静默新开把老历史丢掉。
  return id && (hasNativeHistory(env, id) || hasCompletedHistory(structuredOf(ctx)?.history))
    ? { geminiChatId: id, geminiProjectHash: agy.ENGINE, useResume: true }
    : { geminiChatId: undefined, useResume: false };
}
function ptyLaunchCommand(ctx, resumeId, permission = terminalPermission(ctx)) {
  const env = ptyEnv(ctx);
  return agy.launchCommand({ ...ptyOptions(ctx, permission), ...ptyResume(ctx, resumeId, env), antigravityForkFrom: undefined }, env);
}
// 终端参数（不含可执行文件），给 core 的 ctx.startPty；command 是 Hub PowerShell 终端里输入的整行（与新建终端会话同一条）。
function ptyArgs(ctx, resumeId, permission = terminalPermission(ctx)) {
  const env = ptyEnv(ctx);
  let settingsFile = '';
  try { settingsFile = agy.ensureBypassSettingsFile(env); } catch {}
  return agy.launchArgs({ ...ptyOptions(ctx, permission), ...ptyResume(ctx, resumeId, env), antigravityForkFrom: undefined,
    ...(settingsFile ? { settingsFile } : {}) });
}
async function startPty(ctx, { resumeId } = {}) {
  const id = ptyResume(ctx, resumeId, ptyEnv(ctx)).geminiChatId || null;
  const permission = terminalPermission(ctx);
  const command = ptyLaunchCommand(ctx, id, permission);
  let handle;
  if (typeof ctx.startPty === 'function') handle = await ctx.startPty({ resumeId: id, attach: false, args: ptyArgs(ctx, id, permission), command, env: ptyEnv(ctx) });
  // 骨架：relaunchPty 用 Hub 现有终端启动参数；这里传的 resumeId 已按「有原生历史才接」筛过。
  else if (typeof ctx.relaunchPty === 'function') handle = await ctx.relaunchPty({ resumeId: id, attach: false });
  else if (typeof ctx.spawnPty === 'function') handle = await ctx.spawnPty(command);
  else throw new Error('接线缺少终端启动入口');
  remember(ctx, 'pty', handle);
  if (ctx?.sessionId) launchedPermission.set(ctx.sessionId, permission || 'bypass');
  return handle;
}
async function stopPty(ctx) {
  const handle = ptyOf(ctx), pids = ptyPids(handle);
  // 终审 m21 P1-3：宿主 stopPty / stopCurrent 已核实退出（带 birth），不再按裸 PID 二次强杀；只有无宿主路径自己结束进程树。
  if (typeof ctx.stopPty === 'function') await ctx.stopPty(handle);
  else if (typeof ctx.stopCurrent === 'function') await ctx.stopCurrent({ timeoutMs: stopMs(ctx) });
  else { if (typeof ctx.killPty === 'function') await ctx.killPty(); await stopTree(pids, stopMs(ctx), ctx); }
  remember(ctx, 'pty', null);
}

const userText = turn => ((turn.items || []).find(i => i.type === 'userMessage')?.content || [])
  .filter(c => c.type === 'text').map(c => c.text).join('\n');
// 结构化来源：Hub 自己的 ACP 历史；最后一轮没有终态、且有工具没收到结果，就是「结果不明」。
// 只读工具被打断可以安全重做，不标「结果不明」（修订 5 B8）。ACP 工具带 kind；brain 记录只有工具名。
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think']);
const READ_ONLY_NAMES = /^(?:view_|read_|list_|grep|find_|search|codebase_search|read_url)/i;
const writesSomething = tool => !(READ_ONLY_KINDS.has(String(tool.kind || '').toLowerCase()) || READ_ONLY_NAMES.test(String(tool.name || tool.title || '')));
function structuredTail(session) {
  const turns = [...(session?.history?.values?.() || [])];
  const live = session?.active ? { ...session.history.get(session.active.turnId), items: [...session.items.values()] } : null;
  if (live) turns[turns.length - 1] = live;
  const userTexts = turns.map(userText).filter(Boolean).slice(-TAIL_USER_TEXTS);
  const lastTurn = turns[turns.length - 1];
  let danglingTool = null;
  if (lastTurn && !['completed', 'failed', 'interrupted'].includes(lastTurn.status)) {
    const tool = (lastTurn.items || []).filter(i => i.type === 'acpTool' && !['completed', 'failed'].includes(i.status) && writesSomething({ kind: i.kind })).pop();
    if (tool) danglingTool = { id: tool.toolCallId || tool.id, name: tool.title || tool.kind || '工具' };
  }
  return { userTexts, danglingTool };
}
function transcriptPathFor(ctx, id) {
  if (ctx.transcriptPath) return ctx.transcriptPath;
  return path.join(agy.configRoot(ctx.env || process.env), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
}
// 待发箱对账（统一合同，形状同 Codex 适配器）：agy 的结构化和终端都写同一份 brain 记录，游标 = 最后一个步骤序号。
// transcriptTail(ctx, {cursor}) 只取游标之后；记录缺失、游标对不上或中间有坏行，标 complete:false 交人判断。
function readBrain(ctx, id, { cursorOnly = false } = {}) {
  const file = transcriptPathFor(ctx, id);
  const dir = path.dirname(file);
  const short = path.basename(file) === 'transcript_full.jsonl' ? path.join(dir, 'transcript.jsonl') : file;
  // 每次发送都会取游标。完整记录只在对账时合并，避免大文件同步读堵塞主进程。
  const candidates = cursorOnly ? [short] : [path.join(dir, 'transcript_full.jsonl'), short];
  const files = candidates.flatMap(candidate => {
    try { return [{ candidate, mtime: fs.statSync(candidate).mtimeMs }]; }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }).sort((a, b) => a.mtime - b.mtime);
  const rows = new Map();
  let valid = true;
  for (const { candidate } of files) {
    let raw;
    try { raw = fs.readFileSync(candidate, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; valid = false; continue; }
    const lines = raw.replace(/^\uFEFF/, '').split('\n');
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      try {
        const row = JSON.parse(line), key = row.step_index ?? index;
        const old = rows.get(key);
        if (row.truncated_fields?.includes('content') && old?.content != null && !old.truncated_fields?.includes('content')
          && (!old.created_at || old.created_at === row.created_at) && old.status === row.status && old.type === row.type) {
          row.content = old.content;
          row.truncated_fields = row.truncated_fields.filter(field => field !== 'content');
        }
        rows.set(key, row);
      } catch { if (index !== lines.length - 1) valid = false; }
    });
  }
  return { rows: [...rows.values()].sort((a, b) => stepOf(a) - stepOf(b)), exists: files.length > 0, valid };
}
const stepOf = row => Number(row.step_index);
const idOf = ctx => nativeId(ctx.info) || (agy.UUID.test(ctx.nativeId || '') ? ctx.nativeId : null) || structuredOf(ctx)?.threadId || null;
function transcriptCursor(ctx) {
  const id = idOf(ctx);
  if (!id) return { type: 'agy-brain', threadId: null, step: -1, at: Date.now(), unbound: true };
  const steps = readBrain(ctx, id, { cursorOnly: true }).rows.map(stepOf).filter(Number.isFinite);
  return { type: 'agy-brain', threadId: id, step: steps.length ? Math.max(...steps) : -1, at: Date.now() };
}
const requestText = content => (/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content || '')?.[1] ?? String(content || '')).trim();
const comparisonText = text => normalizeText(splitHubEnvelopes(text).text);
function clientIdsByText(session) {
  const pool = new Map();
  for (const turn of session?.history?.values?.() || []) {
    const item = (turn.items || []).find(i => i.type === 'userMessage');
    if (!item?.clientId) continue;
    const text = comparisonText(userText(turn));
    if (!pool.has(text)) pool.set(text, []);
    pool.get(text).push(item.clientId);
  }
  return pool;
}
function brainDangling(rows) {
  // 与卡片解析同一口径：PLANNER_RESPONSE.tool_calls 是调用，其后 source=MODEL 的其他步骤是工具结果（antigravity-transcript-parser）。
  const lastUser = rows.map(r => r.type).lastIndexOf('USER_INPUT');
  const pending = [];
  for (const row of rows.slice(lastUser + 1)) {
    if (row.type === 'PLANNER_RESPONSE') for (const call of row.tool_calls || []) pending.push({ id: 'agy-' + stepOf(row) + '-' + pending.length, name: call.name || '工具' });
    else if (row.source === 'MODEL' && row.type !== 'PLANNER_RESPONSE' && pending.length) pending.shift();
  }
  return pending.filter(writesSomething).at(-1) || null;
}
// 建会话前判断能不能走结构化（修订 5 B6：不兼容就在建会话时走终端并写明原因，不建成后再降级）。
// catalog 是 `agy models` 的清单（Hub 已缓存，core/antigravity-model-catalog.js），里面的合写 id 与 agy acp 的
// 「型号 + 思考档」一一对应（2026-11-29 实测）。拿不到清单时不拦，启动时仍会严格校验。
function structuredEligibility(opts = {}, { catalog } = {}) {
  // 终审 m21 P1-3：调用方（session-manager._channelPlan）不传清单时，回落到 Hub 已缓存的清单，模型准入不再是死代码。
  if (catalog === undefined) { try { catalog = require('../../antigravity-model-catalog').cachedModelIds(); } catch { catalog = null; } }
  if (opts.useResume && opts.geminiChatId && !agy.isAntigravity(opts)) return { ok: false, reason: '旧 Gemini CLI 历史只能在终端里查看' };
  if (opts.antigravityForkFrom && opts.channelPrimary !== 'structured') return { ok: false, reason: '从终端会话分出的分支先在终端里打开' };
  const model = opts.model || agy.DEFAULT_MODEL;
  const ids = Array.isArray(catalog) ? catalog.map(m => (typeof m === 'string' ? m : m?.id)).filter(Boolean) : null;
  // 已下线的历史默认（gemini-3.1-pro-*）不拦：结构化启动后回落到 agy 当前模型（AgyAcpSession.resolveModel）。
  if (ids && ids.length && !ids.includes(model) && !agy.isRetiredModel(model)) return { ok: false, reason: 'Antigravity 结构化通道没有这个模型：' + model };
  if (opts.purpose === 'writing' && opts.extraEnv?.USERPROFILE && opts.antigravityProfile && opts.antigravityProfile !== 'default')
    return { ok: false, reason: '写作成员用独立账号时，写作专用目录只能在终端里生效' };
  return { ok: true };
}
function transcriptTail(ctx, { cursor, since } = {}) {
  if (cursor === undefined && since !== undefined) cursor = since;
  const id = idOf(ctx);
  if (cursor?.threadId && id && cursor.threadId !== id) throw new Error('Antigravity 游标属于另一会话');
  // m5 压测 s5：发出时终端还没绑上原生会话 id（游标 threadId 为空），交回时结构化开了另一个会话——
  // 新会话的记录里当然没有这句，不能据此判「没送到」去自动补发（会重复发），只能交人判断。
  const crossThread = !!cursor && cursor.type === 'agy-brain' && !cursor.threadId && !!id && cursor.step >= -1 && Number.isFinite(cursor.at)
    && cursor.unbound === true;
  const session = structuredOf(ctx);
  if (!id) return { userTexts: [], userEntries: [], messages: [], complete: !cursor, danglingTool: null };
  const { rows, exists, valid } = readBrain(ctx, id);
  let complete = !crossThread && valid && (exists || !cursor || cursor.step < 0);
  let after = rows;
  if (cursor && cursor.type === 'agy-brain') {
    const top = rows.reduce((max, r) => Math.max(max, Number.isFinite(stepOf(r)) ? stepOf(r) : -1), -1);
    if (cursor.step > top) complete = false;  // 记录比游标还短：被截断或换了文件
    after = rows.filter(r => stepOf(r) > cursor.step);
  } else if (cursor) { after = []; complete = false; }
  const notBefore = Number.isFinite(cursor?.at) ? cursor.at - 2000 : -Infinity;  // 记录时间精确到秒，留 2 秒余量
  const owners = clientIdsByText(session);
  if (after.some(r => r.type === 'USER_INPUT' && r.truncated_fields?.includes('content'))) complete = false;
  const messages = after.filter(r => r.type === 'USER_INPUT').map(r => {
    const text = requestText(r.content), ts = Date.parse(r.created_at) || null;
    return { id: `${id}:brain:${stepOf(r)}`, text, ts, clientSubmissionId: owners.get(comparisonText(text))?.shift() || null, sourceIndex: stepOf(r) };
  }).filter(m => m.text && (m.ts == null || m.ts >= notBefore));
  // 结果不明：结构化在跑时以 Hub 自己的实时状态为准（工具结果还没落盘）；否则看 brain 记录尾部。
  const live = session ? structuredTail(session).danglingTool : null;
  const danglingTool = live || (!session || !session.active ? brainDangling(rows) : null);
  return { userTexts: messages.map(m => m.text), userEntries: !complete ? null : messages.map(m => ({ id: m.id, text: m.text, at: m.ts, ...(m.clientSubmissionId ? { clientSubmissionId: m.clientSubmissionId } : {}) })),
    messages, complete, danglingTool };
}

// 结构化下做不了、要到终端里做的命令：登录相关（ACP 不开浏览器登录）。
// /new /clear /fork /resume 由 Hub 会话菜单管理（AcpSession 直接提示），不算在这里。
// 2026-11-29 实测（agy 1.5.14）：`agy acp` 在 available_commands_update 里声明 goal、compact、schedule、browser、plan
// 以及已装的技能；登录类命令不在其中。拿到声明清单后：既不在清单里、也不是 Hub 自己回答的命令，一律到终端里做，
// 不当成普通文字发给模型。清单还没到（新会话第一句前）只拦登录类。
const TERMINAL_ONLY = new Set(['login', 'logout', 'auth']);
const HUB_HANDLED = new Set(['model', 'status', 'help', 'quota', 'new', 'clear', 'fork', 'resume']);
function unsupportedInStructured(cmd, ctx = {}, { source } = {}) {
  const text = String(cmd || '').trim();
  // 「!命令」是终端的 shell 模式，ACP 没有对应能力：转真实终端照原样输入（W-E；判定与 Claude 共用，只认用户亲手输入的 ASCII 命令）。
  if (require('./claude').bangCommand(text, source)) return true;
  if (!text.startsWith('/')) return false;
  const name = text.slice(1).split(/\s+/)[0].toLowerCase();
  if (TERMINAL_ONLY.has(name)) return true;
  if (HUB_HANDLED.has(name)) return false;
  const declared = (ctx && structuredOf(ctx)?.commands) || null;
  return Array.isArray(declared) && declared.length > 0 && !declared.some(c => String(c?.name || '').toLowerCase() === name);
}

module.exports = {
  kind, hotAttach: false,
  structuredReadyTimeoutMs: STRUCTURED_READY_TIMEOUT_MS,
  // 启动阶段（还没连上过）失败也交给兜底策略：重连 1 次，再失败转终端（session-manager._registerChannel）。
  startupFailureFallback: true,
  structuredFactory: createAgyAcpSession,
  nativeId, structuredPids, ptyPids,
  startStructured, stopStructured, startPty, stopPty, ptyLaunchCommand,
  prelude, startupSettle, ready, inputReady, transcriptTail, transcriptCursor, structuredEligibility, ptyArgs, structuredTail, unsupportedInStructured,
  _stopTree: stopTree, screenLines: SCREEN_LINES, terminalPermission, terminalNeedsRelaunch, noteTerminalLaunch, _launchedPermission: launchedPermission,
};
