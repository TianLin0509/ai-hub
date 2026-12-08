'use strict';
// First-run diagnostic for the community edition: which official CLIs are on
// this machine, and whether the runtime pieces the Hub itself needs are here.
// It never reads credentials; "installed" is not proof of login or model access.
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROVIDERS = Object.freeze([
  { id: 'claude', name: 'Claude Code', command: 'claude', login: 'claude auth login', docs: 'https://code.claude.com/docs/en/setup' },
  { id: 'codex', name: 'Codex', command: 'codex', login: 'codex login', docs: 'https://developers.openai.com/codex/cli/' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', login: 'gemini', docs: 'https://github.com/google-gemini/gemini-cli' },
  { id: 'kimi', name: 'Kimi Code', command: 'kimi', login: 'kimi login', docs: 'https://github.com/MoonshotAI/kimi-cli' },
  // 可选的 Code Agent CLI（Claude 形态）；只有装了它的电脑才会被检测到。
  { id: 'codeagent', name: 'CodeAgent', command: 'codeagent', login: 'codeagent auth login', docs: 'https://code.claude.com/docs/en/setup' },
]);

const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin']);

// macOS / POSIX 要求可执行位；Windows 只看文件是否存在。
function isExecutable(candidate, platform) {
  if (!fs.statSync(candidate).isFile()) return false;
  if (platform === 'win32') return true;
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
}

function searchDirs(command, env, platform) {
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path');
  const dirs = String(env[pathKey] || '').split(path.delimiter).filter(Boolean);
  if (platform === 'win32') {
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
    dirs.push(path.join(env.USERPROFILE || os.homedir(), '.local', 'bin'));
  } else {
    // macOS：官方安装器常把 CLI 放在 ~/.local/bin 等用户目录，不一定已在 PATH 上。
    // Homebrew 等系统目录由 main-bootstrap 启动时并入 PATH。
    dirs.push(...require('./platform-shell').unixHomeCliDirs(env));
  }
  return dirs;
}

function findCommand(command, env = process.env, platform = process.platform) {
  if (platform === 'darwin' && command === 'gemini') command = require('./antigravity-config').resolveCommand(env);
  // Code Agent 的命令可以配置成完整路径（例如没有这个 CLI 的电脑上的测试替身）。
  if (command === 'codeagent') {
    const configured = require('./codeagent-config').resolveCodeAgentConfig(env, {}).command;
    if (path.isAbsolute(configured)) { try { return fs.statSync(configured).isFile() ? configured : null; } catch { return null; } }
    command = configured;
  }
  // Codex: the same lookup that actually starts it (account check, login, sessions, App Server),
  // so the first-run panel can never report an install the Hub then fails to launch.
  if (command === 'codex' && platform === 'win32') {
    const found = require('../main/codex-windows-command').locateWindowsCodex(env);
    return found ? (found.command || found.shim) : null;
  }
  if (platform === 'darwin' && path.isAbsolute(command)) { try { return isExecutable(command, platform) ? command : null; } catch { return null; } }
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of searchDirs(command, env, platform)) for (const extension of extensions) {
    const candidate = path.join(dir.replace(/^"|"$/g, ''), command + extension);
    try { if (isExecutable(candidate, platform)) return candidate; } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(e.code)) throw e; }
  }
  return null;
}

// Claude Code on Windows runs its tools and hooks through Git Bash.
function findGitBash(env = process.env) {
  const candidates = [
    env.CLAUDE_CODE_GIT_BASH_PATH,
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ].filter(Boolean);
  const git = findCommand('git', env);
  if (git) candidates.push(path.join(path.dirname(path.dirname(git)), 'bin', 'bash.exe'));
  return candidates.find(candidate => { try { return fs.statSync(candidate).isFile(); } catch { return false; } }) || null;
}

// Managed machines can block the hook script: a Group Policy execution policy
// overrides -ExecutionPolicy Bypass, and Constrained Language Mode blocks the
// .NET calls it needs. Either way the CLI would run but cards never complete.
const POLICY_SCRIPT = '$ExecutionContext.SessionState.LanguageMode; Get-ExecutionPolicy -Scope MachinePolicy; Get-ExecutionPolicy -Scope UserPolicy';

function parsePolicy(error, stdout, stderr) {
  if (error) return { ok: false, detail: String(error.message || stderr || '').trim() };
  const [languageMode, machine, user] = String(stdout).trim().split(/\r?\n/).map(s => s.trim());
  const blocked = ['Restricted', 'AllSigned'];
  return { ok: languageMode === 'FullLanguage' && !blocked.includes(machine) && !blocked.includes(user), languageMode, machine, user };
}

function probePowerShellPolicy(env = process.env) {
  const result = require('child_process').spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', POLICY_SCRIPT],
    { env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return parsePolicy(result.error || (result.status !== 0 ? new Error('exit ' + result.status) : null), result.stdout, result.stderr);
}

function electronBinary(root, platform) {
  const dist = path.join(root, 'node_modules', 'electron', 'dist');
  if (platform === 'win32') return path.join(dist, 'electron.exe');
  if (platform === 'darwin') return path.join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  return path.join(dist, 'electron');
}

function executablePresent(file) {
  try { return isExecutable(file, 'darwin'); } catch { return false; }
}
function macPtyPresent(root) {
  const base = path.join(root, 'node_modules', 'node-pty');
  return ['build/Release', 'build/Debug', `prebuilds/darwin-${process.arch}`].some(dir =>
    fs.existsSync(path.join(base, dir, 'pty.node')) && executablePresent(path.join(base, dir, 'spawn-helper')));
}

function inspectSetup({ root = path.resolve(__dirname, '..'), env = process.env, platform = process.platform,
  version = process.versions.node, packaged = false, probePolicy = false, knownPolicy = undefined } = {}) {
  const electron = electronBinary(root, platform);
  // 只保留部分 AI 的发行版（公司纯净版只留 CodeAgent）只检查这些。
  const { kindAllowed } = require('./distribution');
  const providers = PROVIDERS.filter(p => kindAllowed(p.id))
    .map(p => ({ ...p, ...(platform === 'darwin' && p.id === 'gemini' ? { name: 'Antigravity CLI', command: 'agy', login: 'agy', docs: 'https://github.com/TianLin0509/ai-hub/blob/main/docs/MACOS.md' } : {}), installed: !!findCommand(p.command, env, platform), auth: 'not_checked' }));
  // CLI status hooks run through Windows PowerShell (macOS: /bin/sh + curl), so no Python or Node is needed for them.
  const requirements = {
    platform: SUPPORTED_PLATFORMS.has(platform),
    ...(platform === 'darwin' ? {
      shell: executablePresent('/bin/sh'), curl: executablePresent('/usr/bin/curl'), zsh: executablePresent('/bin/zsh'),
      nodePty: packaged || macPtyPresent(root),
    } : { powershell: platform !== 'win32' || !!findCommand('powershell', env, platform) }),
    electron: packaged || (platform === 'darwin' ? executablePresent(electron) : fs.existsSync(electron)),
    ...(packaged ? {} : { node22: Number(String(version).split('.')[0]) >= 22 }),
  };
  const advisories = [];
  if (providers.find(p => p.id === 'claude')?.installed && platform === 'win32' && !findGitBash(env)) {
    advisories.push('Claude Code 在 Windows 上需要 Git for Windows（Git Bash）；未找到时 Claude 会话无法执行工具。');
  }
  const policy = knownPolicy !== undefined ? knownPolicy : probePolicy && platform === 'win32' ? probePowerShellPolicy(env) : null;
  if (policy && !policy.ok) {
    advisories.push('这台电脑的 PowerShell 策略会拦截 Hub 的状态回报脚本（' + [policy.languageMode, policy.machine, policy.user].filter(Boolean).join(' / ')
      + '），会话能运行但卡片可能一直不显示完成。请联系管理员放行，或在 INSTALL.md 查看说明。');
  }
  return { schemaVersion: 2, edition: 'community', runtime: packaged ? 'bundled' : 'source', hookRunner: platform === 'win32' ? 'powershell' : 'sh',
    requirements, ready: Object.values(requirements).every(Boolean), providers, advisories, powershellPolicy: policy,
    next: providers.some(p => p.installed) ? 'Open Accounts, check login, then create a session.' : 'Install one provider with scripts/install-provider.' + (platform === 'win32' ? 'ps1' : 'sh') + ', then sign in.',
    note: 'Command discovery is not proof of login or model access. No credentials are read by this diagnostic.' };
}

// The Hub's first-run panel: probe the PowerShell policy once, off the main
// thread's critical path, and reuse the answer for later refreshes.
let policyProbe = null;
async function inspectSetupAsync(options = {}) {
  if (process.platform === 'win32' && !policyProbe) {
    policyProbe = new Promise(resolve => {
      require('child_process').execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', POLICY_SCRIPT],
        { encoding: 'utf8', windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => resolve(parsePolicy(error, stdout, stderr)));
    });
  }
  const knownPolicy = policyProbe ? await policyProbe : null;
  return inspectSetup({ ...options, knownPolicy });
}

module.exports = { PROVIDERS, findCommand, findGitBash, inspectSetup, inspectSetupAsync, probePowerShellPolicy, electronBinary };
