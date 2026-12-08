'use strict';
// macOS / POSIX 平台适配（macOS 移植新增）。
//
// Windows 版依赖 PowerShell、ConPTY、%APPDATA%\npm 这些约定；这里集中放它们在
// macOS 上的对应物，调用方只在 process.platform !== 'win32' 时走进来，
// Windows 行为保持不变。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const isWin = (platform = process.platform) => platform === 'win32';

// 官方安装器与常见包管理器在 macOS 上放 CLI 的位置。Finder / Dock 启动的 App
// 只继承 launchd 的极简 PATH（/usr/bin:/bin:/usr/sbin:/sbin），不补这些目录的话
// Hub 会报「未找到 CLI」，即使终端里 claude / codex 都能用。
// 用户目录下的安装位置：CLI 探测（findCommand）也会直接查这些目录。
function unixHomeCliDirs(env = process.env) {
  const home = env.HOME || os.homedir();
  return [
    env.CODEX_INSTALL_DIR,
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.kimi-code', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.cargo', 'bin'),
  ].filter(Boolean);
}

// 全部目录（含 Homebrew 等系统级位置）：只在启动时并入 PATH，
// 之后所有探测与子进程都经由 PATH 看到它们。
function unixCliSearchDirs(env = process.env) {
  return [...unixHomeCliDirs(env), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin'];
}

function pathKeyOf(env) {
  return Object.keys(env).find(key => key.toLowerCase() === 'path') || 'PATH';
}

// 在 PATH 与用户目录常见安装位置里找可执行的 Unix CLI（claude / codex / kimi …）。
// 找不到返回 null，由调用方决定回退名。
function findUnixCommand(command, env = process.env) {
  const dirs = [...String(env[pathKeyOf(env)] || '').split(path.delimiter), ...unixHomeCliDirs(env)];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir.replace(/^"|"$/g, ''), command);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return null;
}

function mergePathLists(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const dir of String(list || '').split(path.delimiter)) {
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      out.push(dir);
    }
  }
  return out.join(path.delimiter);
}

// 读用户登录 shell 的 PATH（nvm / fnm / asdf / 自定义 export 都在 rc 里）。
// 用标记包住输出，rc 文件里的 echo / banner 不会污染结果；超时则放弃，
// 绝不让一个卡住的 .zshrc 拖住 Hub 启动。
function readLoginShellPath({ env = process.env, timeoutMs = 4000 } = {}) {
  const shell = env.SHELL && fs.existsSync(env.SHELL) ? env.SHELL : '/bin/zsh';
  const marker = '__AI_HUB_PATH__';
  try {
    const result = spawnSync(shell, ['-ilc', `printf '${marker}%s${marker}' "$PATH"`], {
      env: { ...env, DISABLE_AUTO_UPDATE: 'true', ZSH_DISABLE_COMPFIX: 'true' },
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = String(result.stdout || '').match(new RegExp(`${marker}(.*?)${marker}`, 's'));
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

// 启动时调用一次：把登录 shell PATH 与常见 CLI 目录并入 process.env.PATH。
// 登录 shell 的顺序优先（与“终端”里看到的一致），读不到时保留现有 PATH，再追加缺失目录。
function applyGuiShellPath({ env = process.env, platform = process.platform } = {}) {
  if (isWin(platform)) return null;
  if (env.AI_HUB_SKIP_SHELL_PATH === '1') return null;
  const key = pathKeyOf(env);
  const extras = unixCliSearchDirs(env).filter(dir => {
    try { return fs.statSync(dir).isDirectory(); } catch { return false; }
  });
  const merged = mergePathLists(readLoginShellPath({ env }), env[key], extras.join(path.delimiter));
  env[key] = merged;
  return merged;
}

// 系统设置里的 HTTP(S) 代理（`scutil --proxy`）。从 Finder / Dock 启动的 App 拿不到终端里 export 的
// HTTP(S)_PROXY，系统代理是那时唯一的线索。只认开着的 HTTPS / HTTP 代理，读不到就返回空串。
function parseScutilProxy(text) {
  const value = key => (String(text || '').match(new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)\\s*$`, 'm')) || [])[1] || '';
  for (const scheme of ['HTTPS', 'HTTP']) {
    if (value(scheme + 'Enable') !== '1') continue;
    const host = value(scheme + 'Proxy');
    const port = Number(value(scheme + 'Port'));
    if (host && Number.isInteger(port) && port > 0) return `http://${host}:${port}`;
  }
  return '';
}
function macSystemProxy({ run = spawnSync } = {}) {
  try {
    const result = run('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 });
    return result && result.status === 0 ? parseScutilProxy(result.stdout) : '';
  } catch {
    return '';
  }
}
// Hub 给 CLI 会话用的默认代理：终端环境变量优先（与“终端”里跑 CLI 时一致），其次系统代理设置。
function defaultMacProxy(env = process.env, options = {}) {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const value = String(env[key] || '').trim();
    if (value) return value;
  }
  return macSystemProxy(options);
}

// POSIX shell 单引号字面量：'it'\''s'。
function quotePosixLiteral(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, `'\\''`)}'`;
}

// 用户交互终端与 agent 启动壳。agent 壳对应 Windows 的 -NoProfile -NoLogo：
// 不读 rc，启动快且不会被用户的 prompt 主题 / 自动补全插件干扰键入的命令。
function resolvePtyShell({ agent = false, env = process.env } = {}) {
  const userShell = env.SHELL && fs.existsSync(env.SHELL) ? env.SHELL : '/bin/zsh';
  if (!agent) return { file: userShell, args: ['-l'] };
  if (fs.existsSync('/bin/zsh')) return { file: '/bin/zsh', args: ['-f'] };
  return { file: '/bin/bash', args: ['--noprofile', '--norc'] };
}

// 在 Terminal.app 里打开一条官方登录命令。Terminal 新窗口不会继承 Hub 的 env，
// 所以只把 CLI 需要的目录类变量写进一次性脚本；密钥类变量显式 unset，
// 保证 CLI 走官方 OAuth，而不是被用户 shell 里的 API Key 顶替。
const TERMINAL_PASS_KEYS = [
  'AI_HUB_ANTIGRAVITY_PROFILE', 'AI_HUB_ANTIGRAVITY_HOME', 'GEMINI_CLI_HOME', 'SSH_TTY', 'USERPROFILE',
  'PATH', 'HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME', 'BAILIAN_CONFIG_DIR',
  'CODEX_MANAGED_PACKAGE_ROOT', 'CODEX_MANAGED_BY_NPM', 'ELECTRON_RUN_AS_NODE', 'GH_BROWSER', 'BROWSER',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
];
const TERMINAL_UNSET_KEYS = [
  'CLAUDECODE', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
];

function buildTerminalScript(command, args = [], env = {}, message = '', { resetProxy = false } = {}) {
  const lines = ['#!/bin/zsh', '# AI Hub Community：一次性登录脚本，执行后自动删除。', 'rm -f -- "$0"'];
  if (resetProxy) lines.push('unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy');
  for (const key of TERMINAL_PASS_KEYS) {
    if (typeof env[key] === 'string' && env[key]) lines.push(`export ${key}=${quotePosixLiteral(env[key])}`);
  }
  if (!env.CLAUDE_CONFIG_DIR) lines.push('unset CLAUDE_CONFIG_DIR');
  lines.push(`unset ${TERMINAL_UNSET_KEYS.join(' ')}`);
  lines.push([command, ...args].map(quotePosixLiteral).join(' '));
  if (message) lines.push('hub_login_exit_status=$?', 'if [ "$hub_login_exit_status" -eq 0 ]; then',
    `echo; echo ${quotePosixLiteral(message)}`, 'else',
    'echo; echo "登录未完成（退出码 $hub_login_exit_status），请查看上方错误后重新授权。"', 'fi');
  lines.push('exec "${SHELL:-/bin/zsh}" -l');
  return lines.join('\n') + '\n';
}

// 在用户自己的默认浏览器里打开链接。
// Hub 会另起几个 Chrome（专属 Chrome、旧版各网站登录窗口，各自 --user-data-dir）。默认浏览器
// 是 Chrome 时，`open <url>` 会被 macOS 交给其中任意一个 Chrome 进程，官方登录页于是出现在
// 没登录过的 Hub 资料里（2026-10-11 实测：Claude / Codex 授权都落进了 Hub 的 Chrome）。
// 直接运行浏览器程序、不带 --user-data-dir，Chromium 会按默认资料目录的进程单例把链接交给
// 用户自己的窗口；其他浏览器（Safari 等）没有这个问题，照常 open。
// Claude / Gemini 等 CLI 认 $BROWSER，所以登录脚本把它指向这个小脚本。
const MAC_DEFAULT_BROWSER_OPENER = `#!/bin/sh
# AI Hub Community：在用户自己的默认浏览器打开链接（见 core/platform-shell.js）。
url="$1"
[ -n "$url" ] || exit 2
app=$(/usr/bin/osascript -l JavaScript -e 'ObjC.import("AppKit"); function run(argv) { const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString(argv[0])); return (u && !u.isNil()) ? ObjC.unwrap(u.path) : ""; }' "$url" 2>/dev/null)
case "$app" in
  *.app)
    exe=$(/usr/bin/defaults read "$app/Contents/Info" CFBundleExecutable 2>/dev/null)
    case "$exe" in
      "Google Chrome"|"Google Chrome Beta"|"Google Chrome Canary"|"Microsoft Edge"|"Chromium"|"Brave Browser")
        if [ -x "$app/Contents/MacOS/$exe" ]; then
          nohup "$app/Contents/MacOS/$exe" "$url" >/dev/null 2>&1 &
          exit 0
        fi ;;
    esac
    exec /usr/bin/open -a "$app" "$url" ;;
esac
exec /usr/bin/open "$url"
`;
function ensureMacDefaultBrowserOpener(dir = path.join(require('./data-dir').getHubDataDir(), 'bin')) {
  const file = path.join(dir, 'open-default-browser.sh');
  let current = null;
  try { current = fs.readFileSync(file, 'utf8'); } catch {}
  if (current !== MAC_DEFAULT_BROWSER_OPENER) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, MAC_DEFAULT_BROWSER_OPENER, { mode: 0o755 });
  }
  fs.chmodSync(file, 0o755);
  return file;
}
function openInMacDefaultBrowser(url, { opener, spawnImpl = spawn } = {}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') return Promise.reject(new Error('只打开 https 官方页面'));
  const script = opener || ensureMacDefaultBrowserOpener();
  return new Promise((resolve, reject) => {
    const child = spawnImpl('/bin/sh', [script, parsed.href], { stdio: 'ignore', detached: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve({}) : reject(new Error('默认浏览器没有打开（退出码 ' + code + '）')));
    child.unref?.();
  });
}

function openInMacTerminal(command, args = [], env = process.env, { message = '', resetProxy = false, spawnImpl = spawn, tmpDir = os.tmpdir(), browserOpener } = {}) {
  const file = path.join(tmpDir, `ai-hub-login-${process.pid}-${Date.now()}.command`);
  // CLI 自己拉起浏览器做 OAuth 时，送到用户的默认浏览器，而不是 Hub 起的某个 Chrome。
  let loginEnv = env;
  if (!env.BROWSER) {
    try { loginEnv = { ...env, BROWSER: browserOpener || ensureMacDefaultBrowserOpener() }; } catch {}
  }
  fs.writeFileSync(file, buildTerminalScript(command, args, loginEnv, message, { resetProxy }), { mode: 0o700 });
  return new Promise((resolve, reject) => {
    const child = spawnImpl('/usr/bin/open', ['-a', 'Terminal', file], { stdio: 'ignore', detached: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve({}) : reject(new Error('无法打开“终端”App（open 退出码 ' + code + '）')));
  });
}

// Finder 语义的「拷贝文件」（可一次多个）：NSURL 写入剪贴板，访达里 ⌘V 即可粘贴。
// 路径只作为 argv 传给 osascript，不拼进脚本源码。
const MAC_COPY_FILES_SCRIPT = [
  'use framework "AppKit"',
  'on run argv',
  '  set pb to current application\'s NSPasteboard\'s generalPasteboard()',
  '  pb\'s clearContents()',
  '  set urls to current application\'s NSMutableArray\'s array()',
  '  repeat with p in argv',
  '    urls\'s addObject:(current application\'s NSURL\'s fileURLWithPath:(p as text))',
  '  end repeat',
  '  if not ((pb\'s writeObjects:urls) as boolean) then error "剪贴板写入失败"',
  'end run',
].join('\n');
function macCopyFilesArgs(paths) {
  return ['-e', MAC_COPY_FILES_SCRIPT, ...paths.map(String)];
}

module.exports = {
  isWin,
  macCopyFilesArgs,
  MAC_DEFAULT_BROWSER_OPENER,
  ensureMacDefaultBrowserOpener,
  openInMacDefaultBrowser,
  findUnixCommand,
  unixHomeCliDirs,
  unixCliSearchDirs,
  mergePathLists,
  readLoginShellPath,
  applyGuiShellPath,
  parseScutilProxy,
  macSystemProxy,
  defaultMacProxy,
  quotePosixLiteral,
  resolvePtyShell,
  buildTerminalScript,
  openInMacTerminal,
};
