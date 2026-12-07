'use strict';

const screen = require('./channel/screen');
const { detectHostShellTakeover } = require('./host-shell-detector');

// Shell startup commands are already complete, locally constructed commands,
// not user prompts. One body write and one Enter: never per-character/chunked
// prompt submission. PSReadLine can treat a paste atomically instead of
// re-rendering/syntax-highlighting a long agy command for every input key.
// 负责人 #1704：粘贴标记由自带 ConPTY 转成整段输入（PSReadLine 本身不处理）；系统 ConPTY（旧宿主）上回落逐键。
function pasteSupported(pty) { return pty?.hubBundledConpty !== false; }
// shell 进程下有没有「启动命令起出来的」子进程。控制台宿主（conhost / OpenConsole）是 shell 天生带的，不算。
// 查不出（非 Windows 走进程快照、Windows 走 CIM）由调用方按「可能有」处理。
async function defaultHasChild(pty) {
  const pid = Number(pty?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (process.platform !== 'win32') {
    const snap = await require('./channel/process-tree').snapshot(pid);
    return Array.isArray(snap) && snap.some(r => Number(r.pid) !== pid);
  }
  const script = `@(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${pid}' -Property ProcessId,Name | Where-Object { $_.Name -notin @('conhost.exe','OpenConsole.exe') }).Count`;
  const out = await new Promise((resolve, reject) => require('child_process').execFile('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000, encoding: 'utf8' },
    (error, stdout) => error ? reject(error) : resolve(stdout)));
  const n = Number(String(out).trim());
  if (!Number.isFinite(n)) throw new Error('child count unreadable');
  return n > 0;
}
function writeShellCommand(pty, command, { bracketedPaste = false } = {}) {
  const body = String(command).replace(/[\r\n]+$/, '');
  if (!body) return;
  if (bracketedPaste && !pasteSupported(pty)) bracketedPaste = false;
  pty.write(bracketedPaste ? '\x1b[200~' + body + '\x1b[201~' : body);
  pty.write('\r');
}

// 最后一行非空内容若是「PS 盘符:\…>」开头、后面跟着残字（被搅乱的启动命令），返回这一行；否则 null。
function garbledPromptLine(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/\s+$/, '')).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  return /^PS [A-Za-z]:\\[^>]*>/.test(last) ? last : null;
}

// 屏上最后一个「PS 盘符:\…>」提示符行起到屏尾的残字（去空白）与启动命令比：
// none 没有提示符行 / empty 空 / typing 是命令的前缀（还在吐字）/ echoed 以整条命令开头 / garbled 两者都不是（被搅乱）。
function promptResidueState(text, commandStripped) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/\s+$/, '')).filter(Boolean);
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^PS [A-Za-z]:\\[^>]*>/.test(lines[i])) { at = i; break; }
  if (at < 0) return 'none';
  const first = lines[at];
  const residue = (first.slice(first.indexOf('>') + 1) + lines.slice(at + 1).join('')).replace(/\s+/g, '');
  if (!residue) return 'empty';
  if (commandStripped.startsWith(residue)) return 'typing';
  if (residue.startsWith(commandStripped)) return 'echoed';
  return 'garbled';
}

// PowerShell can print its banner seconds before PSReadLine accepts input.
// Prefer a ready prompt over an arbitrary quiet banner. An unrecognized prompt
// must still launch: preserve a delayed unconditional first-write fallback.
// Keep this state and the one bounded retry on the real PTY, never a Hub id.
const ECHO_PREFIX_CHARS = 12;
function scheduleShellLaunch({ pty, command, isCurrent, onDiagnostic = () => {},
  pendingTimers = [], settleMs = 200, retryMs = 2000, fallbackMs = 8000, timeoutMs = 30000,
  retryQuietMs = 1500, clearDelayMs = 250,
  bracketedPaste = false,
  // 可选：调用方自己的写入（如 Codex 记启动审计）；签名 (command, { trigger }) ，内部须照 writeShellCommand 写
  write = null,
  // 负责人 #1966（审查 P1）：补写前查这个 shell 下有没有子进程（命令已被接受、CLI 在起）——有就绝不补写。
  // 返回 Promise<boolean>；查不出（抛错）按「可能有」处理，不补写。
  hasChild = defaultHasChild, now = Date.now, emptyRetryAfterMs = 10000,
  readScreen = () => screen.readPty(pty), flushScreen = () => screen.flush(pty),
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let disposed = false, attempts = 0, settleTimer = null;
  // 负责人 #1981（三方审查合并）：补写只有一个调度器——一个定时器、一个「最近输出时刻」，所有触发（首写后 retryMs、
  // 空屏盲写后提示符出现）都只改这一处，不再两路互相短路静默窗口。
  let retryTimer = null, retryAt = Infinity, retrying = false;
  let lastDataAt = now(), firstWriteAt = 0, blindWrite = false, dataSeq = 0;
  let dataSub, exitSub;
  const startedAt = Date.now();
  const diagnostic = event => onDiagnostic({ ...event, elapsedMs: Date.now() - startedAt,
    pid: Number(pty.pid) || null });
  // 负责人 #1611（m24 #1603）：见到命令开头 12 个非空白字符即算已在输入——逐键慢吐 / 预测补全时 40 字符等不齐，
  // 误判「没回显」再补写会追加成坏命令。
  const commandStripped = String(command).trim().replace(/\s+/g, '');
  const echoPrefix = commandStripped.slice(0, ECHO_PREFIX_CHARS);
  // 负责人 #1692（审查 P1）：先看提示符行上的残字——12 字符比 agy 固定开头（&'D:\DevTool）还短，
  const hasEcho = text => {
    const state = promptResidueState(text, commandStripped);
    if (state === 'echoed') return true;
    if (state === 'garbled') return false;
    return !!echoPrefix && text.replace(/\s+/g, '').includes(echoPrefix);
  };
  // 还停在 shell 提示符（干净提示符 / 提示符行带残字）——不是信任对话框、不是已起的 CLI
  const atPrompt = text => detectHostShellTakeover(text) || !!garbledPromptLine(text);
  const timers = new Set();
  const later = (fn, ms) => {
    const timer = setTimer(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer); pendingTimers.push(timer); return timer;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const timer of timers) clearTimer(timer);
    timers.clear(); dataSub?.dispose(); exitSub?.dispose();
  };
  const current = () => {
    if (!disposed && isCurrent()) return true;
    dispose(); return false;
  };
  // 单一调度：要求的时刻比已排的早才改排（去重）
  const scheduleRetry = ms => {
    if (disposed || attempts !== 1) return;
    const at = now() + Math.max(0, ms);
    if (retryTimer && at >= retryAt) return;
    if (retryTimer) { clearTimer(retryTimer); timers.delete(retryTimer); }
    retryAt = at;
    retryTimer = later(() => { retryTimer = null; retryAt = Infinity; void retryCheck(); }, Math.max(0, ms));
  };
  const inspect = async () => {
    await flushScreen();
    if (!current()) return;
    const text = readScreen();
    // Once any command echo is present, never replay the launch after a CLI
    // exit or a later shell prompt. Partial echo also leaves a nonempty line.
    if (attempts && hasEcho(text)) {
      diagnostic({ event: 'echo', attempts }); dispose(); return;
    }
    if (!detectHostShellTakeover(text)) return;
    // m10 #1923：8 s 兜底写入时屏幕还全空，这一下多半丢了；提示符一出来就尽快复核（仍走同一调度和全部条件）
    if (blindWrite && attempts === 1) { if (blindWrite === true) { blindWrite = 'prompt-seen'; diagnostic({ event: 'prompt-after-blind-write', attempts }); } scheduleRetry(settleMs); }
    if (!attempts && settleTimer == null) {
      settleTimer = later(() => { settleTimer = null; void firstWrite(false); }, settleMs);
    }
  };
  // 三条全满足才补写：无回显、仍在提示符 / 残字行、shell 下没有 CLI 子进程
  // Codex #2003 P1：查子进程要几百毫秒，期间 PTY 可能又出了字（命令回显、CLI 启动画面）。
  // 用输出序号判断：查完后序号变了就重读屏幕、重查三条；只有「查子进程前后序号没变」那一次的屏幕才拿来决定写不写。
  const stillNeeded = async () => {
    for (let round = 0; round < 3; round++) {
      const seq = dataSeq;
      await flushScreen();
      if (!current()) return { ok: false };
      const text = readScreen();
      if (hasEcho(text)) { diagnostic({ event: 'echo', attempts }); dispose(); return { ok: false }; }
      if (!atPrompt(text)) return { ok: false, notPrompt: true, text };
      let child = true;
      try { child = await hasChild(pty); } catch { child = true; }
      if (!current()) return { ok: false };
      if (child) { diagnostic({ event: 'retry-skipped-child', attempts }); dispose(); return { ok: false }; }
      if (dataSeq === seq) return { ok: true, text };
    }
    // 一直在出字：不写，按「暂不在提示符」处理，等安静后再查
    return { ok: false, notPrompt: true, moving: true };
  };
  const retryCheck = async () => {
    if (retrying || attempts !== 1 || !current()) return;
    // 负责人 #2005 P2：检查一开始就同步占位（await 之前），同一时刻只有一次检查在跑
    retrying = true;
    try {
      // 所有补写都先等画面静满 retryQuietMs：PSReadLine 2.0 逐键处理整段粘贴，负载下 400 多字符要好几秒，
      // 还在吐字时按 Esc 重写会拼成坏命令（m10 #1843）。
      const quietFor = now() - lastDataAt;
      if (quietFor < retryQuietMs) { scheduleRetry(retryQuietMs - quietFor); return; }
      await flushScreen();
      if (!current()) return;
      const text = readScreen();
      if (hasEcho(text)) { diagnostic({ event: 'echo', attempts }); dispose(); return; }
      // 屏幕还没到提示符（空屏盲写后）：等提示符出来由 inspect 触发；别的画面（信任框 / 已起的 CLI）不碰
      if (!atPrompt(text)) return;
      // 负责人 #1966：只有提示符行残字乱序，或提示符行空 / 半截前缀且距首写满 emptyRetryAfterMs 才考虑
      const state = promptResidueState(text, commandStripped);
      const waited = now() - firstWriteAt;
      if (state !== 'garbled' && waited < emptyRetryAfterMs) { scheduleRetry(emptyRetryAfterMs - waited); return; }
      const before = await stillNeeded();
      if (!before.ok) { if (before.moving && !disposed) scheduleRetry(retryQuietMs); return; }
      const residue = garbledPromptLine(before.text) || '';
      // 负责人 #1704：屏上残行可能含敏感文本，日志只记长度与短哈希
      diagnostic({ event: 'retry-clear', attempts: 2, residueChars: residue.length,
        residueHash: residue ? require('crypto').createHash('sha256').update(residue).digest('hex').slice(0, 12) : '' });
      pty.write('\x1b');
      await new Promise(resolve => later(resolve, clearDelayMs));
      // 负责人 #1968/#1981：Esc 后、真正写之前再复核一次三条（这 250 ms 里首条命令可能已经把 CLI 起来了）
      const after = await stillNeeded();
      if (!after.ok) {
        // 负责人 #2005 P2：只是暂时不在提示符（没回显、没子进程、没被放弃）——稍后再排一次检查，仍最多补 1 次
        if (after.notPrompt) { diagnostic({ event: 'retry-aborted', attempts }); if (!disposed) scheduleRetry(retryQuietMs); }
        return;
      }
      attempts = 2;
      diagnostic({ event: 'retry-no-echo', attempts, input: bracketedPaste && pasteSupported(pty) ? 'paste' : 'plain',
        chars: String(command).replace(/[\r\n]+$/, '').length, screen: detectHostShellTakeover(after.text) ? 'prompt' : 'other' });
      if (write) write(command, { trigger: 'create-retry' });
      else writeShellCommand(pty, command, { bracketedPaste });
    } catch (error) { diagnostic({ event: 'write-error', attempts, message: error.message }); }
    finally { retrying = false; }
  };
  const firstWrite = async (fallback) => {
    await flushScreen();
    if (!current() || attempts) return;
    const text = readScreen();
    if (!fallback && !detectHostShellTakeover(text)) return;
    attempts = 1; firstWriteAt = now();
    diagnostic({ event: fallback ? 'timeout-write' : 'write', attempts,
      input: bracketedPaste && pasteSupported(pty) ? 'paste' : 'plain', chars: String(command).replace(/[\r\n]+$/, '').length,
      screen: !text ? 'empty' : detectHostShellTakeover(text) ? 'prompt' : 'other' });
    if (fallback && !String(text || '').trim()) blindWrite = true;
    try {
      if (write) write(command, { trigger: fallback ? 'create-safety-timeout' : 'create-pty-ready' });
      else writeShellCommand(pty, command, { bracketedPaste });
    } catch (error) { diagnostic({ event: 'write-error', attempts, message: error.message }); }
    if (!disposed) scheduleRetry(retryMs);
  };
  dataSub = pty.onData(() => { dataSeq++; lastDataAt = now(); void inspect(); });
  exitSub = pty.onExit?.(dispose);
  later(() => {
    if (!attempts) void firstWrite(true);
  }, fallbackMs);
  later(() => {
    if (current()) diagnostic({ event: 'timeout', attempts });
    dispose();
  }, timeoutMs);
  // The first prompt may have arrived before the caller finished registering
  // the logical session. Read this PTY's framebuffer once as well as events.
  void inspect();
  return { dispose };
}

module.exports = { scheduleShellLaunch, writeShellCommand, pasteSupported, _defaultHasChild: defaultHasChild, garbledPromptLine, promptResidueState, ECHO_PREFIX_CHARS };
