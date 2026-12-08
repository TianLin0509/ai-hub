'use strict';
// 输入框 `!命令`（bash 模式，2026-12-02 结构化 vs PTY 差异表第 4 项）。
// 真实终端里 Claude Code / Codex 输入 `!ls` 会直接在本机跑 shell、不问模型，命令和输出记进对话，
// 下一条消息模型就能看到。结构化会话没有这一层：`!ls` 原样发给模型当普通消息。
// 这里在 Hub 本地跑命令（与 Claude 的 Bash 工具同一个 Git Bash，工作目录 = 会话目录），
// 结果显示在输入框上方；命令与输出按 Claude Code 自己的标签格式挂在下一条消息后面送给模型。

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_OUTPUT = 30000;
const DEFAULT_TIMEOUT_MS = 120000;

// `!命令`：首个非空字符是 `!`，后面有内容。`!` 单独一个或 `!!` 开头（常见的感叹）不算。
function parseBangCommand(text) {
  const t = String(text || '').trimStart();
  if (!t.startsWith('!') || t.startsWith('!!')) return null;
  const command = t.slice(1).trim();
  return command ? command : null;
}

// 超长输出保留开头和结尾各一半（构建、测试的报错通常在末尾）。total 是原始总长度（边收边截时传入）。
function clip(text, total) {
  const s = String(text || '');
  const n = Math.max(total || 0, s.length);
  if (n <= MAX_OUTPUT) return s;
  const half = Math.floor(MAX_OUTPUT / 2);
  return s.slice(0, half) + `\n…（输出过长，中间已省略，共 ${n} 字符）…\n` + s.slice(-half);
}

// 输出里恰好有 `<ai-hub-…` / `</ai-hub-…` 字样（比如 cat 了 Hub 源码）时，在 `<` 后插零宽空格，
// 免得卡片把它当成 Hub 附带块的边界，把终端输出漏进用户原话或搜索。
function neutralize(text) { return String(text || '').replace(/<(\/?)ai-hub-/gi, '<\u200B$1ai-hub-'); }

// 边收边存：开头存满一半后只滚动保留结尾，内存有上限；截断时开头、结尾都在。
function collector() {
  const half = Math.floor(MAX_OUTPUT / 2);
  let head = '', tail = '', total = 0;
  return {
    push(d) {
      const t = String(d);
      total += t.length;
      if (head.length < half) { const room = half - head.length; head += t.slice(0, room); tail += t.slice(room); } else tail += t;
      if (tail.length > MAX_OUTPUT) tail = tail.slice(-half);
    },
    text() { return total <= MAX_OUTPUT ? head + tail : clip(head + tail.slice(-half), total); },
    get length() { return total; },
  };
}

// Claude Code 在终端 bash 模式下写进对话的格式（transcript 里 user 消息就是这几个标签）。
function formatShellContext(entries = []) {
  return entries.map(e => `<bash-input>${neutralize(e.command)}</bash-input>\n<bash-stdout>${neutralize(clip(e.stdout)).trimEnd()}</bash-stdout><bash-stderr>${neutralize(clip(e.stderr)).trimEnd()}${e.timedOut ? '\n（命令超时被终止）' : ''}${e.code && !e.timedOut ? `\n（退出码 ${e.code}）` : ''}</bash-stderr>`).join('\n');
}

// 用户的话在前，终端上下文包在 <ai-hub-shell> 里挂在后面：卡片只显示用户原话，
// 这一块由卡片的「发送内容」面板展示（core/synthetic-user-filter.js splitHubEnvelopes）。
function attachShellContext(text, entries = []) {
  if (!entries.length) return text;
  return `${text}

<ai-hub-shell>
以下是我刚在本机终端里跑过的命令和输出（Hub 的 ! 命令，供参考）：
${formatShellContext(entries)}
</ai-hub-shell>`;
}

function findGitBash(env = process.env, exists = fs.existsSync) {
  const candidates = [env.CLAUDE_CODE_GIT_BASH_PATH,
    env.ProgramFiles && path.join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')].filter(Boolean);
  return candidates.find(p => { try { return exists(p); } catch { return false; } }) || null;
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else { try { child.kill('SIGKILL'); } catch {} }
}

// 后台无窗口执行；超时整棵进程树结束。返回 { command, cwd, shell, stdout, stderr, code, timedOut, ms }。
function runShell({ command, cwd, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn, platform = process.platform } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    const isWin = platform === 'win32';
    // macOS：`!` 命令走登录 shell /bin/zsh -lc（与终端一致），不用 cmd.exe / powershell。
    const bash = isWin ? findGitBash(env) : '/bin/zsh';
    const [file, args, shell] = bash ? [bash, isWin ? ['-c', command] : ['-lc', command], isWin ? 'bash' : 'zsh']
      // 没有 Git Bash 时退到 PowerShell：先把输出编码切成 UTF-8，和下面的解码一致。
      : ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + command], 'powershell'];
    const out = collector(), err = collector();
    let timedOut = false, done = false, child, timer = null;
    const finish = (code, extraErr = '') => {
      if (done) return; done = true; clearTimeout(timer);
      if (extraErr) err.push((err.length ? '\n' : '') + extraErr);
      resolve({ command, cwd, shell, stdout: out.text(), stderr: err.text(), code, timedOut, ms: Date.now() - started });
    };
    // 会话目录不在了就不跑：否则命令会悄悄落到 Hub 自己的目录里执行。
    if (!cwd || !fs.existsSync(cwd)) return finish(-1, `会话工作目录不存在（${cwd || '未设置'}），命令没有执行`);
    try {
      child = spawnImpl(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) { return finish(-1, error.message); }
    timer = setTimeout(() => { timedOut = true; killTree(child); setTimeout(() => finish(null), 1500); }, timeoutMs);
    // 按 UTF-8 解码，避免中文在数据块边界被切成乱码。
    child.stdout?.setEncoding?.('utf8'); child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', d => out.push(d));
    child.stderr?.on('data', d => err.push(d));
    child.on('error', error => finish(-1, error.message));
    child.on('close', code => finish(code));
  });
}

// 界面侧：每个会话攒着、等下一条消息一起送的终端结果（渲染进程内单例）。
const pending = new Map();
function takePending(sessionId) { const list = pending.get(sessionId) || []; pending.delete(sessionId); return list; }
function addPending(sessionId, entry) { const list = pending.get(sessionId) || []; list.push(entry); pending.set(sessionId, list.slice(-5)); return list.length; }
// 消息没发出去（换号中止、被拦、发送失败）时放回去，用户重发时照样带上。
function restorePending(sessionId, entries = []) {
  if (!entries.length) return;
  pending.set(sessionId, [...entries, ...(pending.get(sessionId) || [])].slice(-5));
}

module.exports = { pending, takePending, addPending, restorePending, parseBangCommand, formatShellContext, attachShellContext, neutralize, findGitBash, runShell, MAX_OUTPUT };
