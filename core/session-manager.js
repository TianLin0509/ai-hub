const pty = require('node-pty');
const LT = require('./latency-trace'); // HUB_LATENCY_TRACE=1 才打点（默认关，零开销）
const PARENT_CLAUDE_MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH'];
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuid } = require('uuid');
const { EventEmitter } = require('events');
const { getConfig } = require('./hub-config.js');
const { getHubDataDir } = require('./data-dir');
const { isAcpKind, buildAcpOptions, LABELS: ACP_LABELS } = require('./acp-profiles');
const { isClaudeFamily, isCodexCliKind, isKimiCliKind, isCodeAgentKind } = require('./ai-kinds.js');
const {
  nativeSessionIdentity,
  supportsRecoverableSession,
} = require('./session-capabilities.js');
const {
  normalizeDeepSeekModel,
  normalizeCodexSessionModel,
  isCodexConversationModelId,
  deepseekDisplayName,
  normalizeLegacyDeepSeekClaudeModel,
  legacyDeepSeekClaudeDisplayName,
  DEFAULT_MODEL_BY_KIND,
} = require('./model-options.js');
const {
  ensureDeepSeekCodexProfile,
} = require('./deepseek-codex-profile.js');
const { ensureMemoryLink } = require('./claude-memory-link.js');
const deepseekClaude = require('./deepseek-claude-profile.js');
const { isSyntheticUserEntry, textFromContent } = require('./synthetic-user-filter.js');
const { TerminalSnapshot } = require('./terminal-snapshot.js');
const { CodexXtermScrollbackRewriter } = require('./codex-xterm-scrollback-rewriter.js');
const { PtyOutputDelivery } = require('./pty-output-delivery.js');
const { compareLatestReplyDesc } = require('./session-recency.js');
const { detectHostShellTakeover, detectCodexThreadEnded } = require('./host-shell-detector.js');
const {
  DEFAULT_CLAUDE_MCP_PROFILE,
  WIRELESS_MCP_NAMES,
  buildClaudeMcpProfileArgs,
  normalizeClaudeMcpProfile,
} = require('./claude-mcp-profile.js');
const {
  CODEX_SPEED_TIERS,
  buildCodexSpeedTierArg,
  normalizeCodexSpeedTier,
} = require('./codex-speed-tier.js');
const {
  buildCodexContextWindowArg,
  normalizeCodexContextWindow,
  resolveCodexContextWindow,
} = require('./codex-context-window.js');

// Renderer 首次懒挂载、reload 或 surface 丢失后的降级恢复会用这个环形缓冲的
// 终端数据重建 xterm。16KB 装不下 Codex/Kimi 这类 TUI 的一整帧全屏重绘
// （带色彩的一帧几十 KB 很常见），尾切之后 `\x1b[2J` 和大部分绘制字节被丢掉、
// 只剩若干条 `\x1b[<行>;1H` 绝对定位序列 —— 重放出来就是"内容落在指定行、
// 上方全是空行"。实测（tests/e2e-terminal-rehydrate-cdp.js）：16KB 下重建时，
// 400 行内容只剩 227 行（保全率 56.8%）；256KB 下 400 行和 2000 行都是 100%。
// 取 1MB 是给带 ANSI 色彩的 TUI 输出留余量（同样内容字节数可达纯文本数倍）。
// 代价很小：每会话一个字符串，远低于多留一个 xterm + WebGL 实例。
const RING_BUFFER_BYTES = 1024 * 1024;
const { TerminalRingBuffer } = require('./terminal-ring-buffer');
const TERMINAL_RING = Symbol('terminalRing');
// Swap a session entry's `ringBuffer` string for an accessor backed by a
// TerminalRingBuffer, keeping its current contents. Readers and assignments
// keep working on plain strings.
function attachTerminalRing(entry) {
  if (entry[TERMINAL_RING]) return entry[TERMINAL_RING];
  const ring = new TerminalRingBuffer(entry.ringBuffer || '');
  Object.defineProperty(entry, TERMINAL_RING, { value: ring, enumerable: false });
  Object.defineProperty(entry, 'ringBuffer', {
    configurable: true,
    enumerable: true,
    get: () => ring.toString(),
    set: value => ring.reset(value),
  });
  return ring;
}

// 试过两种"起点对齐"，都已放弃，记在这里免得有人再走一遍：
//   1) 对齐到最后一次 \x1b[2J 全屏清屏 —— 实测是**倒退**。Codex/Kimi 每次重绘都清屏，
//      最后一次清屏往往就在缓冲末尾，对齐过去等于把整个滚动回缓冲丢光。
//   2) 剥掉开头被切剩的 CSI 参数残尾（形如 "38;5;196m"）—— 无法与正常文本可靠区分，
//      正文以数字开头时会吃掉真实内容，风险大于收益。
// 2026-07-30 根治：正常路径改由 TerminalSnapshot 在主进程持续解析完整 xterm 状态；
// 这个 1MB 原始尾部只保留为 snapshot 初始化失败时的降级兜底，不再承担长会话恢复。
// Claude CLI `--effort` 的合法枚举；弹窗传入的值必须在此集合内才会被拼进命令行。
const CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// DeepSeek on Claude Code：沿用 Claude Code 的 --effort 机制，默认 high，不额外加参数。
const DEEPSEEK_CLAUDE_DEFAULT_EFFORT = 'high';
const CODEX_MCP_PROFILES = new Set(['none', 'lean', 'browser', 'wireless', 'full']);
const DEFAULT_IDLE_SUSPEND_MS = 5 * 60 * 60 * 1000;
// 「释放内存」面板休眠会话的闸门：正在回答、10 分钟内有活动、当前聚焦、群聊成员都不动。
// 群聊成员由群聊整体休眠管理，单独休眠一个成员会打断群聊派发。
// E2E 不能真等 10 分钟：仅在 CLAUDE_HUB_E2E=1 时允许用环境变量缩短（至少 1 ms，保留「正在回答不休眠」）。
const MEMORY_RELEASE_MIN_IDLE_MS = process.env.CLAUDE_HUB_E2E === '1'
  && Number.isFinite(Number(process.env.CLAUDE_HUB_E2E_MEMORY_RELEASE_IDLE_MS))
  ? Math.max(1, Number(process.env.CLAUDE_HUB_E2E_MEMORY_RELEASE_IDLE_MS))
  : 10 * 60 * 1000;
const MEMORY_RELEASE_SUSPEND_OPTIONS = Object.freeze({
  reason: 'memory-release',
  minIdleMs: MEMORY_RELEASE_MIN_IDLE_MS,
  excludeFocused: true,
  excludeMeeting: true,
});
// One default for ordinary/group Codex sessions and every new/resume/fork/relaunch path.
const CODEX_REASONING_EFFORT = 'max';
// Codex 的思考深度档位。2026-08-16 查 ~/.codex/models_cache.json 实测：
// gpt-5.6-sol/terra 支持 low/medium/high/xhigh/max/ultra，5.5/5.4 只到 xhigh。
// （早先以为 xhigh 是 Claude --effort 专属、Codex 会报错 —— 错的，每个模型都支持；
//   而且还有比 max 更高的 ultra："最大推理 + 自动任务分派"。）
// 这里是"语法层"白名单，真正按模型过滤在 core/codex-model-catalog.js，
// UI 也据此动态出选项；这一层只保证不会把乱字符串拼进命令行。
const CODEX_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const BARE_CODEX_COMMAND_RE = /^codex(?:\.cmd|\.exe)?$/i;
function normalizeCodexEffort(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return CODEX_EFFORT_LEVELS.has(normalized) ? normalized : CODEX_REASONING_EFFORT;
}
function buildCodexReasoningConfigArg(effort = CODEX_REASONING_EFFORT) {
  return [
    ` -c 'model_reasoning_effort="${effort}"'`,
    ` -c 'approval_policy="never"'`,
    ` -c 'sandbox_mode="danger-full-access"'`,
    ` -c 'windows.sandbox="unelevated"'`,
    ` -c 'notice.hide_full_access_warning=true'`,
  ].join('');
}
const CODEX_REASONING_CONFIG_ARG = buildCodexReasoningConfigArg(CODEX_REASONING_EFFORT);
// 只读成员（组队计划 access:"read"，2026-11-23）：免审批照旧，但命令只能在只读沙箱里跑，不能写文件。
function codexReadOnlyCommand(cmd) {
  return String(cmd)
    .replace(/--dangerously-bypass-approvals-and-sandbox/g, '--sandbox read-only --ask-for-approval never')
    .replace(/sandbox_mode="danger-full-access"/g, 'sandbox_mode="read-only"');
}

// 打包后 __dirname 指向 app.asar 内部，外部进程（claude/codex CLI）读不到。
// 用 asarUnpack 解压副本 + 路径替换，源码模式 __dirname 不含 app.asar，noop。
function resolveAsarUnpacked(filename) {
  const baseDir = __dirname.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2');
  return path.join(baseDir, filename);
}

// 配置从 hub-config.js 加载（优先级：env > config.json > secrets.toml）
// 老用户无感知：如果 config.json 不存在，自动 fallback 到 secrets.toml
function _loadConfigValues() {
  const config = getConfig();
  return {
    CLAUDE_PROXY: config.proxy,
    CLAUDE_BACKEND: config.claudeBackend,
    CLAUDE_API_KEY: config.claudeApiKey,
    CLAUDE_API_BASE_URL: config.claudeApiBaseUrl,
    CLAUDE_API_MODEL: config.claudeApiModel,
    DEEPSEEK_API_KEY: config.deepseekApiKey,
    CODEX_BACKEND: config.codexBackend,
    CODEX_SUBSCRIPTION_PROFILE: config.codexSubscriptionProfile,
    CODEX_SUBSCRIPTION_PROFILES: config.codexSubscriptionProfiles,
    CODEX_API_KEY: config.codexApiKey,
    CODEX_API_BASE_URL: config.codexApiBaseUrl,
    CODEX_API_MODEL: config.codexApiModel,
    CODEX_API_PROVIDER: config.codexApiProvider || 'openai-api',
  };
}
// 惰性求值：首次使用时加载，之后缓存
let _configValues = null;
function getConfigValues() {
  if (!_configValues) _configValues = _loadConfigValues();
  return _configValues;
}
function clearSessionManagerConfigCache() {
  _configValues = null;
}

/**
 * 清空所有代理 env，让子进程对 DeepSeek 等国内/中转端点直连。
 * 必须清干净大小写两套——Hub 进程继承的可能是 Clash/Mihomo 设的 7890，
 * 走代理时长流式请求可能被 60s idle TCP 切断。
 */
function windowsPowerShellPath() {
  const candidate = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(candidate) ? candidate : 'powershell.exe';
}
function clearProxyEnv(env) {
  delete env.HTTP_PROXY;
  delete env.HTTPS_PROXY;
  delete env.ALL_PROXY;
  delete env.NO_PROXY;
  delete env.http_proxy;
  delete env.https_proxy;
  delete env.all_proxy;
  delete env.no_proxy;
}

/**
 * 海外订阅 CLI 的唯一代理出口。先清掉 Hub 父进程可能继承的
 * ALL_PROXY / 小写 proxy 变量，再同时写入大小写 HTTP(S)_PROXY。
 * 否则不同 CLI / HTTP 库的变量优先级不同，界面看着是 7890，
 * 实际仍可能拾取父进程的另一个代理。
 */
function applyProxyEnv(env, proxy) {
  if (!String(proxy || '').trim()) return false;
  clearProxyEnv(env);
  const value = String(proxy || '').trim();
  if (!value) return false;
  env.HTTP_PROXY = value;
  env.HTTPS_PROXY = value;
  env.http_proxy = value;
  env.https_proxy = value;
  env.NO_PROXY = 'localhost,127.0.0.1';
  env.no_proxy = 'localhost,127.0.0.1';
  return true;
}

/**
 * Every Hub child runs inside a real xterm-compatible ConPTY.  A Hub launched
 * from CI/Codex can nevertheless inherit TERM=dumb from its parent shell.
 * Codex 0.151 treats that contradictory value as an interactive startup gate,
 * so normalize the child environment to the terminal we actually provide.
 */
function applyInteractiveTerminalEnv(env, { truecolor = false } = {}) {
  if (!env || typeof env !== 'object') return null;
  const term = String(env.TERM || '').trim().toLowerCase();
  if (!term || term === 'dumb') env.TERM = 'xterm-256color';
  if (!truecolor) return env.TERM;
  // xterm.js renders 24-bit RGB. Without this, Codex's diff palette falls back
  // to saturated indexed colors (or loses its backgrounds on newer versions).
  env.COLORTERM = 'truecolor';
  // supports-color on Windows classifies the console as ANSI-16 before it
  // consults COLORTERM. FORCE_COLOR=3 is its explicit truecolor declaration.
  // Preserve intentional user overrides, including monochrome output.
  if (process.platform === 'win32' && env.FORCE_COLOR === undefined && env.NO_COLOR === undefined) {
    env.FORCE_COLOR = '3';
  }
  return env.TERM;
}

function quotePowerShellLiteral(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

// PTY 里键入命令时的字面量引用与回车。macOS 的 agent 壳是 zsh（core/platform-shell.js）：'\r' 就是一次 Enter；
// 多出的 '\n' 会残留在输入缓冲里，被随后启动的 CLI TUI 当成第二次回车。
const IS_WIN_PTY = process.platform === 'win32';
const PTY_ENTER = IS_WIN_PTY ? '\r\n' : '\r';
function quotePtyLiteral(value) {
  return IS_WIN_PTY ? quotePowerShellLiteral(value) : require('./platform-shell').quotePosixLiteral(value);
}
// 键入 PTY 的一个参数：安全字符原样，其余按当前壳引用。zsh 里反斜杠是转义、行首 = 会被展开，都要引起来。
function ptyWord(value) {
  const text = String(value);
  const plain = IS_WIN_PTY ? /^[A-Za-z0-9_.:=\/\\-]+$/ : /^[A-Za-z0-9_.:\/-][A-Za-z0-9_.:=\/-]*$/;
  return plain.test(text) ? text : quotePtyLiteral(text);
}

function resolveKimiExecutable(env = process.env) {
  const configured = env.KIMI_CODE_BIN || env.KIMI_BIN;
  const candidates = [
    configured,
    process.platform === 'win32' ? path.join(os.homedir(), '.kimi-code', 'bin', 'kimi.exe') : null,
    process.platform !== 'win32' ? path.join(os.homedir(), '.kimi-code', 'bin', 'kimi') : null,
    process.platform !== 'win32' ? path.join(os.homedir(), '.local', 'bin', 'kimi') : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return 'kimi';
}

function kimiCommandPrefix(env = process.env) {
  const executable = resolveKimiExecutable(env);
  if (executable === 'kimi') return ' kimi';
  return IS_WIN_PTY ? ` & ${quotePowerShellLiteral(executable)}` : ` ${quotePtyLiteral(executable)}`;
}

function isKimiModelConfigured(modelAlias, env = process.env) {
  const homeDir = env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  const configPath = path.join(homeDir, 'config.toml');
  let configText;
  try { configText = fs.readFileSync(configPath, 'utf8'); } catch { return false; }
  const escaped = String(modelAlias || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*\\[models\\.(?:"${escaped}"|'${escaped}')\\]\\s*$`, 'm').test(configText);
}

function kimiModelArg(modelAlias, env = process.env) {
  return isKimiModelConfigured(modelAlias, env)
    ? ` --model ${quotePtyLiteral(modelAlias)}`
    : '';
}

function isClaudeApiBackend(cv) {
  return cv.CLAUDE_BACKEND === 'api' && !!cv.CLAUDE_API_KEY;
}

// fast 默认开（保持历史行为），但新建会话弹窗可以显式关掉。
// 关的理由是真实存在的：2026-06-11 实测 fastMode 交互式会话不落盘 transcript jsonl，
// transcript-tap 拿不到 turn 文本 → 卡片视图收不到回复。以前只能靠全局环境变量
// CLAUDE_HUB_NO_FAST=1 一刀切，现在可以按会话选。
function shouldUseClaudeFastSettings(cv, opts = {}) {
  if (opts && opts.fastMode === false) return false;
  // autonomous 会话（Agent 联赛的自动赛程）没有人盯着终端：fast 一旦不落
  // transcript jsonl，transcript-tap 就永远收不到 turn-complete，整轮只能等
  // 30 分钟硬超时后判 failed。这里必须硬关，不给"默认开"留下沉默失败面。
  if (opts && opts.autonomous === true) return false;
  return process.env.CLAUDE_HUB_NO_FAST !== '1' && !isClaudeApiBackend(cv || getConfigValues());
}

// Claude CLI 的自动化档位。人类会话由用户逐条批准工具调用；autonomous 会话没有
// 人在场，任何一次权限询问都会把 PTY 停在弹窗上直到超时，所以必须显式旁路。
// 只接受白名单值，避免非法 IPC 字符串被拼进 PowerShell 命令行。
const CLAUDE_PERMISSION_MODES = new Set(['bypassPermissions', 'acceptEdits', 'plan', 'default']);

function claudePermissionModeArg(opts = {}) {
  const requested = opts.permissionMode || (opts.autonomous === true ? 'bypassPermissions' : '');
  return CLAUDE_PERMISSION_MODES.has(requested) ? ` --permission-mode ${requested}` : '';
}

// Hub 的聊天记录目录始终作为附加目录：「引用会话」让 Claude 读别的会话的记录 md，
// 它在工作目录之外，默认权限模式下每次都会弹 Read 审批（2026-09-26 真实 haiku 实测）。
// --add-dir 只让读取免审批，写入仍按原权限模式；恢复时会带回已持久化的 addDirs，所以去重。
// PTY（默认）、原生（回退）和 PTY 内重启三条启动路径都要带上。
// Hub 把 700 字左右的 `claude --resume …` 一次写进 PowerShell。PSReadLine 的「按历史预测」每进一个字都扫一遍
// 历史，而 Hub 每次启动都把这条长命令追加进用户的历史文件（实测已攒到 3 万行 / 11 MB），回显逐字爬行：
// 同一条 578 字命令 19.7 秒，加上 CPU 繁忙时超过 60 秒，CLI 起不来，卡片和终端里发的话都卡在「启动未完成」。
// 关掉预测、不往用户历史里写：同机实测 0.12 秒回显完，也不再污染用户自己的 PowerShell 历史。
// 用户自己开的 PowerShell 会话（kind=powershell）不走这里，保持他的配置原样。
// 负责人 #1958：两个选项分开设——PowerShell 5.1 自带的 PSReadLine 2.0.0 不认 -PredictionSource，写在一条里会整条抛错，
// 连 HistorySaveStyle 也不生效；PredictionSource 只在当前 PSReadLine 支持时才设。
const AGENT_SHELL_SETUP = 'try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch {}; '
  + "try { if ((Get-Command Set-PSReadLineOption).Parameters.ContainsKey('PredictionSource')) { Set-PSReadLineOption -PredictionSource None } } catch {}";
const AGENT_SHELL_ARGS = Object.freeze(['-NoProfile', '-NoLogo', '-NoExit', '-Command', AGENT_SHELL_SETUP]);
// A'（2026-12-03 负责人 #132）：Claude 终端把启动命令直接放进 PowerShell 的启动参数，PowerShell 一起来就跑 claude，
// 省掉「等提示符 → 稳定 → 粘贴 600 多字 → 核对回显 → 回车」（实测命令写进去要 1.4–2.2 秒）。-NoExit 保留这个壳：
// claude 退出后照旧回到 PowerShell 提示符，relaunchCli 往壳里敲命令、isHostShellActive 认提示符都不变。
// 用 -EncodedCommand（UTF-16LE base64）传，中文 / 空格 / 引号路径都不经命令行转义。
const CLAUDE_EXIT_HINT = 'Claude 已退出 · 点「后台」切回卡片可继续这段对话；也可以在这里直接输入命令';
function claudeInlineShellArgs(cmd) {
  const script = AGENT_SHELL_SETUP + '\n' + String(cmd).trim() + '\n'
    + "Write-Host ''; Write-Host " + quotePowerShellLiteral(CLAUDE_EXIT_HINT) + ' -ForegroundColor DarkGray\n';
  return ['-NoProfile', '-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function claudeNativeAddDirs(requested) {
  const dirs = Array.isArray(requested) ? requested.filter(Boolean).map(String) : [];
  const transcriptDir = require('./data-dir').getHubTranscriptDir();
  // 负责人群的项目档案（2026-10-23）同在工作目录之外，负责人与成员都要读。
  const briefDir = path.join(require('./data-dir').getHubDataDir(), 'orchestration', 'project-briefs');
  const seen = new Set(dirs.map(dir => path.resolve(dir).toLowerCase()));
  for (const dir of [transcriptDir, briefDir]) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    if (!seen.has(path.resolve(dir).toLowerCase())) { dirs.push(dir); seen.add(path.resolve(dir).toLowerCase()); }
  }
  return dirs;
}

function createNativeClaudeDriver(id, kind, opts, cwd, env, legacy) {
  const { ClaudeNativeSession } = require('./claude-native-session');
  const { NativeAgentJournal } = require('./native-agent-journal');
  const { buildClaudeNativeArgs, prepareClaudeSettingsOverlay } = require('./claude-native-launch');
  if ((opts.useContinue || opts.resumePicker || kind === 'claude-resume')
      && !opts.resumeCCSessionId && !opts.forkCCSessionId) {
    throw new Error('请选择要恢复的 Claude 历史会话；原生连接需要明确的会话 ID');
  }
  // 从终端接管交回结构化：终端里用 /model、Shift+Tab 改过的模型与权限模式按会话记录带回来，不退回建会话时的值。
  if (opts.channelRuntime === 'structured' && opts.resumeCCSessionId && !opts.forkCCSessionId && !legacy) {
    try {
      const file = require('./claude-native-history').findNativeClaudeHistory(opts.resumeCCSessionId, { cwd, env });
      if (file) {
        const tail = require('./claude-native-tail');
        const seen = tail.latestRuntime(tail.readTail(file, 256 * 1024));
        opts = { ...opts, model: tail.resumeModel(opts.model, seen.model),
          ...(seen.permissionMode && !opts.permissionMode ? { permissionMode: seen.permissionMode } : {}) };
      }
    } catch (error) { console.warn('[channel] 读取终端里的模型与权限失败，按会话设置启动：' + error.message); }
  }
  const cv = getConfigValues();
  const hubDataDir = getHubDataDir();
  const mcp = buildClaudeMeetingMcpArgs({ cwd, hubDataDir, mcpConfigFile: opts.mcpConfigFile,
    mcpProfile: opts.mcpProfile || (legacy ? 'lean' : 'full') });
  const settings = [];
  if (opts.meetingId || opts.autonomous === true) settings.push(ensureGroupChatSettings(hubDataDir));
  if (!legacy && shouldUseClaudeFastSettings(cv, opts)) settings.push(resolveAsarUnpacked('claude-subscription-fast-settings.json'));
  const settingsFile = prepareClaudeSettingsOverlay(settings, {
    directory: path.join(hubDataDir, 'native-agent-settings'), sessionId: id + '-' + require('crypto').randomUUID(),
    // 前台助理的记忆目录与写保护钩子（claudeSettingsOverlay，见 hub-assistant/backends.js）叠在最后，钩子按事件拼接。
    overrides: require('./hub-assistant/backends').withSettingsOverlay({ ...require('./agent-user-context').claudeSharedConfig(env,hubDataDir),fastMode: !legacy && shouldUseClaudeFastSettings(cv, opts),
      // 出口与 PTY 启动一致：专用出口账号只走自己的出口（2026-10-26 红线），其余走共享出口
      ...(opts.claudeNetworkEnv ? { env: opts.claudeNetworkEnv } : opts.claudeSharedNetworkEnv ? { env: opts.claudeSharedNetworkEnv } : {}),
      ...(opts.claudeOutputStyle ? { outputStyle: String(opts.claudeOutputStyle) } : {}),
      ...(['hub-assistant','hub-photo-assistant'].includes(opts.purpose) && opts.autonomous === true ? {skipDangerousModePermissionPrompt:true} : {}),
      // 关掉全部钩子每问省 0.2–6 秒（提问前钩子）、答完少 1.5–4 秒忙态。HUB_GLASSES_HOOKS=1 恢复。
    }, opts.claudeSettingsOverlay),
  });
  const launchArgs = buildClaudeNativeArgs({ model: legacy ? normalizeLegacyDeepSeekClaudeModel(opts.model) : opts.model,
    effort: legacy || process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' ? null
      : (opts.effort || 'max'),
    permissionMode: opts.permissionMode || 'bypassPermissions',
    appendSystemPromptFile: opts.appendSystemPromptFile, systemPromptFile: opts.systemPromptFile,
    disableSlashCommands: opts.disableSlashCommands === true, noChrome: opts.claudeNoChrome === true, tools: opts.claudeTools, settingsFile,
    addDirs: claudeNativeAddDirs(opts.addDirs), settingSources: opts.settingSources,
    mcpConfigPaths: mcp.configPaths || [], strictMcpConfig: mcp.profile !== 'full' });
  const journal = new NativeAgentJournal({ directory: path.join(hubDataDir, 'native-agent-submissions'), sessionId: id });
  const fixture = process.env.CLAUDE_HUB_CLAUDE_STREAM_FIXTURE;
  if (fixture && !process.env.CLAUDE_HUB_DATA_DIR) throw new Error('Claude protocol fixtures require isolated Hub data');
  // A seat that never started has a Hub-assigned session ID but no conversation
  // behind it. Resuming that ID would fail ("no conversation found"), so it is
  // relaunched under the same identity instead -- provided the engine really
  // never wrote a history for it.
  const records = journal.list();
  const unstarted = opts.nativeRuntime?.connection === 'unstarted' && opts.nativeRuntime?.lazyStart === true
    && !records.length && !opts.forkCCSessionId && !!opts.resumeCCSessionId
    && !require('./claude-native-history').findNativeClaudeHistory(opts.resumeCCSessionId, { cwd, env });
  return new ClaudeNativeSession({ id, kind, cwd, env, launchArgs, settingsFile, hubDataDir, journalSessionId:id,
    sameIdFallback: !!(opts.channelRuntime || opts.channelPrimary),
    hubPid:process.pid,hubVersion:require('../package.json').version,
    fastMode: !legacy && shouldUseClaudeFastSettings(cv, opts),
    ownership: true, exclusiveSession:true, nativeProvider: 'claude', lazyStart: opts.lazyStart === true,
    historyTitle: opts.userRenamed ? opts.title : null,
    ...(unstarted ? { sessionId: opts.resumeCCSessionId } : {}),
    resumeSessionId: unstarted ? null : (opts.forkCCSessionId || opts.resumeCCSessionId), fork: !!opts.forkCCSessionId,
    ...(opts.forkCCSessionId && opts.forkAtMessageId ? { resumeSessionAt: opts.forkAtMessageId } : {}),
    restoredRuntime: opts.nativeRuntime,
    restoredRecords: records,
    loadSubmissionFrames: submissionId => journal.loadTranscript(submissionId), evictSubmissionFrames: submissionId => journal.evict(submissionId),
    restoredActivities: journal.listActivities(), persistActivity: data => journal.saveActivity(data),
    persistSubmission: data => journal.saveSubmission(data), persistLifecycle: event => journal.saveLifecycle(event),
    ...(fixture ? { executable: process.execPath,
      commandArgs: [fixture, '--fixture=' + (process.env.CLAUDE_HUB_CLAUDE_FIXTURE_MODE || 'normal')],
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' } } : {}),
  });
}

// PTY 模式下 Claude 的启动命令。参数与原生驱动共用 buildClaudeNativeArgs，
// 保证两条后端的模型、思考档、权限、MCP、fast、群聊隔离完全一致。
//
// 会话身份尽量在启动前就确定下来，而不是事后按 cwd + 时间去猜 transcript：
//   新会话      → Hub 生成 uuid，--session-id
//   fork        → --resume <源> --fork-session --session-id <新 uuid>
//   已有历史    → --resume <id>
//   id 已分配但从未开聊（原生时代的懒启动席位）→ --session-id <同一个 id>
//   --continue / 选择器 → 身份未知，等第一个 hook 上报
// 终端 Claude 才要的 Hub 钩子（core/claude-hook-integration.js PTY_ONLY_HOOKS：逐工具、发话、权限请求、会话结束，2026-12-03 轻量化）：
// 不再写在账号 settings.json 里（那样结构化会话每调一次工具、每轮发话也要白起进程链），改为叠进终端会话自己的 --settings 覆盖。
// 账号目录跟 Hub 部署钩子时一致：会话环境里的 CLAUDE_CONFIG_DIR，没有就是我的账号 ~/.claude。
function claudeSessionConfigDir(env) {
  return (env && env.CLAUDE_CONFIG_DIR) || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.claude');
}
function withClaudePtyHooks(overrides, env) {
  const hooks = require('./claude-hook-integration').ptyHookOverlay(claudeSessionConfigDir(env));
  return hooks ? require('./hub-assistant/backends').withSettingsOverlay(overrides || {}, { hooks }) : overrides;
}
// 终端 Claude 原地重拉：几份设置（fast / 标准、群聊隔离、免确认）与终端钩子叠成一份 --settings。
// CLI 只认最后一个 --settings，分开传会让后一份顶掉前一份。
function claudeRelaunchSettingsFlag(sessionId, env, files, overrides = {}) {
  const settingsFile = require('./claude-native-launch').prepareClaudeSettingsOverlay(files.filter(Boolean), {
    directory: path.join(getHubDataDir(), 'native-agent-settings'), sessionId: sessionId + '-' + require('crypto').randomUUID(),
    overrides: withClaudePtyHooks(overrides, env) });
  return settingsFile ? ` --settings "${settingsFile.replace(/\\/g, '\\\\')}"` : '';
}
// Hub 以 bypassPermissions 启动终端 Claude 时，本会话的 --settings 覆盖里写 skipDangerousModePermissionPrompt。
// 账号里缺这个标记（新号、新同事）时，Claude Code 会弹旁路确认框且默认选中「No, exit」：会话停在提示页，
// 首条消息的回车还会选中它、让 Claude 退回 PowerShell（2026-12-02 隔离实测 2 次里 2 次）。只写会话覆盖，不改账号文件。
function buildClaudePtyLaunch(id, kind, opts, cwd, env, cv) {
  const hubDataDir = getHubDataDir();
  const mcp = buildClaudeMeetingMcpArgs({ cwd, hubDataDir, mcpConfigFile: opts.mcpConfigFile,
    mcpProfile: opts.mcpProfile || 'full' });
  const fast = shouldUseClaudeFastSettings(cv, opts);
  const settings = [];
  if (opts.meetingId || opts.autonomous === true) settings.push(ensureGroupChatSettings(hubDataDir));
  if (fast) settings.push(resolveAsarUnpacked('claude-subscription-fast-settings.json'));
  const { buildClaudeNativeArgs, prepareClaudeSettingsOverlay } = require('./claude-native-launch');
  let cliTheme = null;
  try { cliTheme = require('./cli-coldwhite-theme').ensureClaudeTheme(env, opts.hubUiTheme); }
  catch (error) { console.warn('[CLI theme] Claude:', error.message); }
  const settingsFile = prepareClaudeSettingsOverlay(settings, {
    directory: path.join(hubDataDir, 'native-agent-settings'), sessionId: id + '-' + require('crypto').randomUUID(),
    overrides: withClaudePtyHooks({ fastMode: fast, skipDangerousModePermissionPrompt: true, ...(cliTheme ? { theme: cliTheme } : {}), ...(opts.claudeNetworkEnv ? { env: opts.claudeNetworkEnv } : {}) }, env),
  });
  const args = buildClaudeNativeArgs({ model: opts.model,
    effort: process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' ? null
      : (CLAUDE_EFFORT_LEVELS.has(opts.effort) ? opts.effort : 'max'),
    permissionMode: opts.permissionMode || 'bypassPermissions',
    appendSystemPromptFile: opts.appendSystemPromptFile, systemPromptFile: opts.systemPromptFile,
    disableSlashCommands: opts.disableSlashCommands === true, noChrome: opts.claudeNoChrome === true, tools: opts.claudeTools, settingsFile,
    addDirs: claudeNativeAddDirs(opts.addDirs), settingSources: opts.settingSources,
    mcpConfigPaths: mcp.configPaths || [], strictMcpConfig: mcp.profile !== 'full' });
  const { findNativeClaudeHistory } = require('./claude-native-history');
  const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
  let sessionId = null;
  let identity;
  // 分支会生成新 id，两边各写各的（研究实测 B3：双写 3 次里 3 次分叉丢话）。
  if (opts.channelHandoffId !== undefined) {
    if (!isUuid(opts.channelHandoffId)) throw new Error('通道交接需要明确的 Claude 会话 ID');
    sessionId = opts.channelHandoffId;
    identity = findNativeClaudeHistory(sessionId, { cwd, env }) ? ['--resume', sessionId] : ['--session-id', sessionId];
  } else if (opts.forkCCSessionId) {
    sessionId = require('crypto').randomUUID();
    // PTY Claude 启动前就预分配了 id，「一轮都没聊过」的源会话也带着 ccSessionId。没有可分支的
    // 对话时 `--resume <源> --fork-session` 报 No conversation found 并退回 shell（2026-09-26 实测），
    // Hub 却显示分支已建好。分支一个空对话就是新开一个。
    identity = findNativeClaudeHistory(opts.forkCCSessionId, { cwd, env })
      ? ['--resume', opts.forkCCSessionId, '--fork-session', '--session-id', sessionId, ...(opts.forkAtMessageId ? ['--resume-session-at', opts.forkAtMessageId] : [])]
      : ['--session-id', sessionId];
  } else if (opts.resumeCCSessionId && isUuid(opts.resumeCCSessionId)) {
    sessionId = opts.resumeCCSessionId;
    identity = findNativeClaudeHistory(sessionId, { cwd, env })
      ? ['--resume', sessionId]
      : ['--session-id', sessionId];
  } else if (opts.resumeCCSessionId) {
    identity = ['--resume', opts.resumeCCSessionId];
  } else if (opts.useContinue) {
    identity = ['--continue'];
  } else if (kind === 'claude-resume' || opts.resumePicker) {
    identity = ['--resume'];
  } else {
    sessionId = require('crypto').randomUUID();
    identity = ['--session-id', sessionId];
  }
  const executable = require('./btw-test-launch').btwTestLaunch() || ' claude';
  const cmd = executable + ' ' + [...identity, ...args].map(ptyWord).join(' ') + PTY_ENTER;
  return { cmd, sessionId, fast };
}

// 与 buildClaudePtyLaunch 的区别：
//   - 它不认 --session-id：新会话和分支都不带身份参数，sessionId 留空，等第一个 hook 上报后绑定；
//     预先写一个它不会用的 id，会让后续每个 hook 都被当成外来会话丢弃，卡片永远不更新。
//   - 它不认 --settings：群聊插件隔离、fast、CLI 主题这些靠 overlay 的设置都不传；hook 写在配置目录。
//   - 必须带 --disable-update（否则弹阻塞的升级框）与 --skip-safe-check（信任框）。
//   - 没有 Claude 的模型目录与 fast 档；思考档只有 low/medium/high/max。
// 公司版助理会话（purpose=company-assistant，2026-10-16）同样处理：不挂 Hub 的 MCP，用默认模型。
// 公司版论坛的摘要会话（purpose=company-forum，2026-10-18）同样处理。
// 个人号读到它（优先级高于账号自己的 settings.json，--model 也压不过）就报「模型不存在」，再把 deepseek 回写进 ~/.cac。
// 用户自己开的会话不加，可能依赖项目级配置。
function codeAgentReadOnly(opts) { return !!opts && ['company-assistant', 'company-forum', 'company-ai'].includes(opts.purpose); }
// 靠号的配置目录 settings.json 定模型（号池同步配置时写；个人账号只在默认就是它时才用），开起来后再在 /model 菜单里选中它（2026-10-20）。
function codeAgentRouteModel(opts) {
  return '';
  const id = opts.codeagentRouteModel.trim();
  return require('./codeagent-models').isSafeModelId(id) ? id : '';
}
// CodeAgent 会话第一轮回答前的「预计模型」（只作显示名）：恢复的会话 → 上一轮回答里的实际模型；
// 号池号 → 这次同步配置定下的模型；个人账号 → 纠正后的默认模型（core/codeagent-model-route.js personalModels）。
// single：自动会话选型用，探测过的清单只有一个模型时就是它（见 codeagent-pool.js strictDefaultModel 的例外）。
function codeAgentExpectedModel(opts, { pool = null, configDir = '', single = false } = {}) {
  const models = require('./codeagent-models');
  const actual = opts && typeof opts.codeagentActualModel === 'string' ? opts.codeagentActualModel.trim() : '';
  if (actual && models.isSafeModelId(actual)) return actual;
  if (pool) return pool.model || '';
  try { return require('./codeagent-model-route').personalModels({ dataDir: getHubDataDir(), personalDir: configDir, single }).defaultModel || ''; }
  catch { return ''; }
}
//   --model 会改写两处文件（工作目录 .cac/settings.local.json、账号 settings.json），而会话每次请求都重读配置，
//   同目录的群聊成员、后开的会话就把别人的模型改掉了；6 个模型环境变量全都不生效；
//   --settings <文件> 只对本进程生效、一个文件都不写，优先级压过上面所有配置（含 --setting-sources user），并发不串，
//   交互界面实测钉得住（别处配置改成 DeepSeek 后下一问仍是 GLM）。内联 JSON 不认，必须是文件；带不带 BOM 都行。
// 模型名换成这个号经 serve 读到的写法（不分大小写匹配；DeepSeek-V4.1-Flash-1017 这种显示名会报「模型不存在」）；
function codeagentLaunchModel(model, { pool = null, dataDir } = {}) {
  if (!model) return '';
  try {
    if (!require('./codeagent-serve').serveEnabled(dataDir)) return '';
    const known = pool && pool.account
      ? { models: pool.account.models || [], source: pool.account.modelsSource }
      : require('./codeagent-model-probe').readProbed(require('./codeagent-pool').personalModelsFile(dataDir)) || {};
    if (known.source !== 'serve') return '';
    return (known.models || []).find(m => String(m).toLowerCase() === String(model).toLowerCase()) || '';
  } catch { return ''; }
}
// 每个会话一份只写模型的设置文件（Hub 数据目录 codeagent-launch/<会话>.json）；顺手删掉 7 天没动过的旧文件。
const LAUNCH_SETTINGS_DIR = 'codeagent-launch';
function writeCodeAgentLaunchSettings(dataDir, id, model) {
  const dir = path.join(dataDir, LAUNCH_SETTINGS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${String(id || 'session').replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ model }), 'utf8');
  fs.renameSync(file + '.tmp', file);
  try {
    const cutoff = Date.now() - 7 * 86400000;
    for (const name of fs.readdirSync(dir)) {
      const f = path.join(dir, name);
      if (f !== file && fs.statSync(f).mtimeMs < cutoff) fs.rmSync(f, { force: true });
    }
  } catch { /* 清理失败不影响启动 */ }
  return file;
}
function shouldPickCodeAgentModel(opts) {
  // model 也来自分支、历史恢复和场景元数据；只有本次操作的明确意图才能打开菜单。
  if (!opts || !opts.model || opts.codeagentModelPick !== true) return false;
  // 自动会话只认 _createSession 按号定下的模型（codeagentAccountModel），调用方带来的模型名和选型标记不认。
  return !codeAgentReadOnly(opts) || opts.codeagentAccountModel === opts.model;
}
// 工具整份丢失（2026-10-25 定位）。所以只传一份：空配置去掉；有内容的不止一份时按 Claude 的语义合并（后者同名覆盖）。
// 有文件读不出时原样按多份传入，交给 CLI 报错，不静默丢掉。
function singleCodeAgentMcpConfig(id, paths, hubDataDir) {
  if (paths.length < 2) return paths;
  try {
    const loaded = paths.map(file => ({ file, servers: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).mcpServers || {} }));
    const filled = loaded.filter(x => Object.keys(x.servers).length);
    if (filled.length <= 1) return [(filled[0] || loaded[loaded.length - 1]).file];
    const dir = path.join(hubDataDir, 'extra-mcp');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `codeagent-launch-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ mcpServers: Object.assign({}, ...filled.map(x => x.servers)) }), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    return [file];
  } catch (error) {
    console.warn('[codeagent] 合并 MCP 配置失败，按多份传入：', error.message);
    return paths;
  }
}
// 交互式 CodeAgent 的插件由它派生的 serve 子进程启动，serve 只收 --host/--port/--config-dir，接不到 --mcp-config
// 所以 Hub 给的工具（助理的会话工具、会议回查工具）再写一份到工作目录的 .mcp.json。只写 Hub 数据目录里的工作目录，
// 不碰用户自己的项目；旁边留标记文件，没有 Hub 工具时只删自己写过的那份。--mcp-config 照传，无头运行仍认它。
const PROJECT_MCP_MARK = '.mcp.json.hub-owned';
function syncCodeAgentProjectMcp(cwd, hubConfigFile, hubDataDir) {
  try {
    if (!cwd || !hubDataDir) return;
    const rel = path.relative(path.resolve(hubDataDir), path.resolve(cwd));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const file = path.join(cwd, '.mcp.json'), mark = path.join(cwd, PROJECT_MCP_MARK);
    let mcpServers = {};
    if (hubConfigFile) {
      try { mcpServers = JSON.parse(fs.readFileSync(hubConfigFile, 'utf8').replace(/^\uFEFF/, '')).mcpServers || {}; } catch { mcpServers = {}; }
    }
    if (Object.keys(mcpServers).length) {
      if (fs.existsSync(file) && !fs.existsSync(mark)) { console.warn('[codeagent] 工作目录已有别人的 .mcp.json，不覆盖：', file); return; }
      fs.writeFileSync(file + '.tmp', JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
      fs.writeFileSync(mark, 'AI Hub 写的 .mcp.json；没有 Hub 工具时 Hub 会删掉它\n');
    } else if (fs.existsSync(mark)) {
      fs.rmSync(file, { force: true });
      fs.rmSync(mark, { force: true });
    }
  } catch (error) { console.warn('[codeagent] 写工作目录 .mcp.json 失败：', error.message); }
}
function buildCodeAgentPtyLaunch(id, kind, opts, cwd, env, config, auth = null, pool = null) {
  const { normalizeCodeAgentModel, EFFORTS, commandHead } = require('./codeagent-config');
  const hubDataDir = getHubDataDir();
  const bridge = codeAgentReadOnly(opts);
  const extraOnly = bridge && opts.purpose === 'company-assistant';
  const mcp = buildClaudeMeetingMcpArgs({ cwd, hubDataDir, mcpConfigFile: bridge && !extraOnly ? undefined : opts.mcpConfigFile,
    mcpProfile: bridge ? 'none' : (opts.mcpProfile || 'full') });
  const args = ['--disable-update', '--skip-safe-check'];
  if (bridge) args.push('--setting-sources', 'user');
  const inheritModel = !shouldPickCodeAgentModel(opts);
  const requestedModel = inheritModel ? null : normalizeCodeAgentModel(opts.model);
  // 模型用 --settings 文件指定（见 codeagentLaunchModel）；写法拿不准就不传，照旧由 /model 菜单选。
  const settingsModel = requestedModel ? codeagentLaunchModel(requestedModel, { pool, dataDir: hubDataDir }) : '';
  let settingsFile = '';
  if (settingsModel) {
    try { settingsFile = writeCodeAgentLaunchSettings(hubDataDir, id, settingsModel); args.push('--settings', settingsFile); }
    catch (error) { console.warn('[codeagent] 写启动设置文件失败，改用 /model 菜单：' + error.message); }
  }
  if (EFFORTS.includes(opts.effort)) args.push('--effort', opts.effort);
  args.push('--permission-mode', CLAUDE_PERMISSION_MODES.has(opts.permissionMode) ? opts.permissionMode : 'bypassPermissions');
  if (opts.appendSystemPromptFile) args.push('--append-system-prompt-file', String(opts.appendSystemPromptFile));
  // ~/.cac.json、工作目录 .mcp.json、local 作用域里登记的，只读收集后写一份到 Hub 数据目录交给 --mcp-config，不改成员的配置文件。
  // 用户目录取会话环境（真实启动时由 process.env 来）；环境里没有用户目录（单测夹具）就不扫。
  let memberMcp = null;
  let bridgeTrim = null;
  let bridgeSettings = null;
  const mcpPaths = singleCodeAgentMcpConfig(id, [...(mcp.configPaths || []), ...(memberMcp && memberMcp.file ? [memberMcp.file] : [])], hubDataDir);
  if (mcpPaths.length) args.push('--mcp-config', ...mcpPaths);
  if (mcp.profile !== 'full') args.push('--strict-mcp-config');
  syncCodeAgentProjectMcp(cwd, bridge && !extraOnly ? null : opts.mcpConfigFile, hubDataDir);
  for (const dir of claudeNativeAddDirs(bridgeSettings ? [...claudeNativeAddDirs(opts.addDirs), ...(bridgeSettings.codeRoots || [])] : opts.addDirs)) args.push('--add-dir', dir);
  const { findNativeClaudeHistory } = require('./claude-native-history');
  const historyEnv = { ...env, CLAUDE_CONFIG_DIR: config.configDir };
  const isUuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || ''));
  const hasHistory = value => isUuid(value) && !!findNativeClaudeHistory(value, { cwd, env: historyEnv });
  let sessionId = null;
  let identity = [];
  if (opts.forkCCSessionId) {
    // 分支一个从未聊过的源会话就是新开一个（同 Claude 的处理）。
    identity = hasHistory(opts.forkCCSessionId) ? ['--resume', opts.forkCCSessionId, '--fork-session'] : [];
  } else if (opts.resumeCCSessionId && hasHistory(opts.resumeCCSessionId)) {
    sessionId = opts.resumeCCSessionId;
    identity = ['--resume', sessionId];
  } else if (opts.resumeCCSessionId && !isUuid(opts.resumeCCSessionId)) {
    identity = ['--resume', opts.resumeCCSessionId];
  } else if (kind === 'codeagent-resume' || opts.resumePicker) {
    identity = ['--resume'];
  }
  // 其余情况（含「有 id 但没有落盘记录」）都是全新会话：不能用 --continue，它会接上这个目录里最近的别人的对话。
  // 老版本 CodeAgent（如 1.2605）不认的启动参数不传；读不到 --help 时原样（core/codeagent-capabilities.js）。
  let launchArgs = [...identity, ...args];
  let droppedFlags = [];
  try {
    const caps = require('./codeagent-capabilities');
    ({ args: launchArgs, dropped: droppedFlags } = caps.filterArgs(launchArgs, caps.readHelp(config.command)));
    if (droppedFlags.length) console.warn(`[codeagent] ${String(id || '').slice(0, 8)} 本机 CodeAgent 不认这些参数，已不传：${droppedFlags.join(' ')}`);
  } catch (error) { console.warn('[codeagent] 参数兼容检查出错，原样启动：' + error.message); launchArgs = [...identity, ...args]; droppedFlags = []; }
  const cmd = ' ' + commandHead(config.command) + ' ' + launchArgs.map(ptyWord).join(' ') + PTY_ENTER;
  // 账号代称（个人 / 号N）：默认模型看护按启动记录找「改写前后启动了哪些会话」（core/codeagent-default-model-guard.js）。
  let account = '个人';
  try {
    const match = require('./codeagent-pool').poolDirMatch(hubDataDir, config.configDir);
    if (match) account = match.id ? require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: match.id }, hubDataDir).alias : '号池';
  } catch { /* 只影响日志 */ }
  require('./codeagent-models').appendModelLog(hubDataDir, {
    event: 'launch', session: String(id || '').slice(0, 8), account: account.replace(/\s+/g, ''), kind,
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
    requested: inheritModel ? '(inherit)' : opts.model || '(default)', model: requestedModel || '(inherit)', settings: settingsFile && launchArgs.includes('--settings') ? settingsModel : '-', resume: identity.length ? identity[0] : '',
    ...(bridge ? { settingSources: 'user' } : {}),
    ...(memberMcp ? { memberMcp: memberMcp.names.join(',') || '(none)', ...(memberMcp.error ? { memberMcpError: memberMcp.error } : {}),
    ...(memberMcp.skipped && memberMcp.skipped.length ? { nativeMcpSkipped: memberMcp.skipped.join(',') } : {}) } : {}),
    ...(auth ? { auth: auth.source, inheritedAuthIgnored: auth.ignoredForNewSessions } : {}),
    ...(codeAgentRouteModel(opts) ? { route: codeAgentRouteModel(opts) } : {}),
    ...(droppedFlags.length ? { droppedFlags: droppedFlags.join(' ') } : {}),
  });
  // 学习去重要用（core/codeagent-member-mcp.js learnNativeMcp）：这次写进去的、按记录跳过的
  const memberMcpLearn = bridgeTrim || (memberMcp && !memberMcp.error && (memberMcp.file || (memberMcp.skipped && memberMcp.skipped.length)))
    ? { accountDir: config.configDir, command: config.command, written: memberMcp?.file ? memberMcp.servers || {} : {}, skipped: memberMcp?.skippedServers || {}, bridgeTrim } : null;
  return { cmd, sessionId, model: requestedModel, settingsModel: settingsFile && launchArgs.includes('--settings') ? settingsModel : '', ...(memberMcpLearn ? { memberMcpLearn } : {}) };
}

// 只记录、写一行日志，不结束任何进程；这一会话里已经起的重复由膨胀回收兜底。失败只影响学习，不影响会话。
const NATIVE_MCP_LEARN_DELAY_MS = 75_000;
let nativeMcpInspector = null;
function scheduleNativeMcpLearn(manager, id, rootPid, learn, delayMs = NATIVE_MCP_LEARN_DELAY_MS) {
  return null;
}

function applyClaudeSessionEnv(sessionEnv, cv) {
  if (isClaudeApiBackend(cv)) {
    // Custom Claude-compatible endpoints must be reached directly. Do not
    clearProxyEnv(sessionEnv);
    if (cv.CLAUDE_API_BASE_URL) {
      sessionEnv.ANTHROPIC_BASE_URL = cv.CLAUDE_API_BASE_URL;
    } else {
      delete sessionEnv.ANTHROPIC_BASE_URL;
    }
    sessionEnv.ANTHROPIC_AUTH_TOKEN = cv.CLAUDE_API_KEY;
    sessionEnv.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    sessionEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    sessionEnv.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = '1';
    // Claude.ai account connectors cannot authenticate while an API token is
    // active. Disable that connector source explicitly so Claude Code does not
    // emit the expected-but-noisy auth-precedence warning on every Fable start.
    sessionEnv.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    delete sessionEnv.ANTHROPIC_API_BASE_URL;
    delete sessionEnv.ANTHROPIC_API_KEY;
    delete sessionEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete sessionEnv.ANTHROPIC_MODEL;
    return 'api';
  }

  // Subscription OAuth (Claude Max): strip custom-endpoint env vars that would
  // otherwise route Claude Code to cc-switch / CCR, then use the configured
  // local proxy chain for claude.ai/Anthropic.
  delete sessionEnv.ANTHROPIC_BASE_URL;
  delete sessionEnv.ANTHROPIC_API_BASE_URL;
  delete sessionEnv.ANTHROPIC_AUTH_TOKEN;
  delete sessionEnv.ANTHROPIC_API_KEY;
  delete sessionEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
  delete sessionEnv.ANTHROPIC_MODEL;
  applyProxyEnv(sessionEnv, cv.CLAUDE_PROXY);
  return 'subscription';
}

function resolveClaudeLaunchModel(cv, requestedModel) {
  // The meeting creator always submits the subscription default model even
  // when the user never touched its model picker. Treat that value as an
  // implicit default so switching the global backend really does make Fable
  // the default for both 1:1 and group-chat Claude sessions. A genuinely
  // different per-session selection still wins.
  if (isClaudeApiBackend(cv) && cv.CLAUDE_API_MODEL
      && (!requestedModel || requestedModel === DEFAULT_MODEL_BY_KIND.claude)) {
    return cv.CLAUDE_API_MODEL;
  }
  if (requestedModel) return requestedModel;
  return DEFAULT_MODEL_BY_KIND.claude;
}

function toClaudeProjectKey(projectDir) {
  return path.resolve(projectDir || os.homedir()).replace(/\\/g, '/');
}

function ensureClaudeBypassAndTrust(claudeDir, projectDir) {
  if (!claudeDir) return;
  try {
    fs.mkdirSync(claudeDir, { recursive: true });

    const settingsPath = path.join(claudeDir, 'settings.json');
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch {}
    if (settings.permissionMode !== 'bypassPermissions') {
      settings.permissionMode = 'bypassPermissions';
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    }

    const statePath = path.join(claudeDir, '.claude.json');
    let state = {};
    try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch {}
    if (!state || typeof state !== 'object' || Array.isArray(state)) state = {};
    if (!state.projects || typeof state.projects !== 'object' || Array.isArray(state.projects)) {
      state.projects = {};
    }

    // 顶级 state：跳过 BypassPermissions 全屏警告菜单 + onboarding。
    // 缺这些字段时 claude CLI 首次启动会弹 "WARNING: Bypass Permissions mode" 全屏菜单
    // 要求按 2+Enter 通过 — conpty alt-screen 下方向键模拟不靠谱，普通用户体感"卡住"。
    // 字段名参考主 ~/.claude.json（生产 Claude 长期 accept 后的实际状态）。
    state.bypassPermissionsModeAccepted = true;
    state.skipDangerousModePermissionPrompt = true;
    state.hasCompletedOnboarding = true;

    const projectKey = toClaudeProjectKey(projectDir);
    const existing = state.projects[projectKey] && typeof state.projects[projectKey] === 'object'
      ? state.projects[projectKey]
      : {};
    state.projects[projectKey] = {
      allowedTools: Array.isArray(existing.allowedTools) ? existing.allowedTools : [],
      mcpContextUris: Array.isArray(existing.mcpContextUris) ? existing.mcpContextUris : [],
      mcpServers: existing.mcpServers && typeof existing.mcpServers === 'object' ? existing.mcpServers : {},
      enabledMcpjsonServers: Array.isArray(existing.enabledMcpjsonServers) ? existing.enabledMcpjsonServers : [],
      disabledMcpjsonServers: Array.isArray(existing.disabledMcpjsonServers) ? existing.disabledMcpjsonServers : [],
      ...existing,
      hasTrustDialogAccepted: true,
      hasCompletedProjectOnboarding: true,
    };
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('[hub] failed to pretrust Claude config:', err.message);
  }
}

// 群聊 CLI 隔离 — 软隔离方案 (2026-05-02 / v2 白名单优化 2026-05-04 maintainer)
// 目的：群聊成员的 Claude/DeepSeek CLI 启动时,
//   `--settings <path>`  merge 一份"全 plugin disabled"的 settings.json
//   （只覆盖 enabledPlugins 字段，不动主目录的 hooks/permissions/statusLine 等）。
// 不动 CLAUDE_CONFIG_DIR — auto-memory / CLAUDE.md / OAuth 凭证全部继续共享。
// 仅当 opts.meetingId 存在（即群聊成员）时启用,主桌 Claude 会话不受影响。
//
// ⚠ settings 兜底盲区 (v2 修订 · 2026-05-04 maintainer):
//   `enabledPlugins` 仅对 **plugin 内的 skill** 生效。
//     ✅ 兜得住: superpowers 全家 (plan/brainstorming/TDD/debugging/SDD/post-refactor-verify/
//        simplify/review/security-review)、code-review/security-guidance/codex/
//        feature-dev/skill-creator/claude-md-management 等 23 个 plugin。
//     ❌ 兜不住: 用户自定义 skill (位于 ~/.claude/skills/),如 init / loop /
//        schedule / design-review。它们不属于任何 plugin,settings 完全无法禁用。
//   这部分必须靠 BASE_RULES (core/group-chat-scenes.js) 软约束兜底,详见该文件
//   "AI 禁止主动调用" 段。
//
// 历史 (v1 · 2026-05-02):
//   原方案另加 `--disable-slash-commands` (CLI 参数) 一刀切禁用所有斜杠命令,
//   误杀 /model /compact /help /clear /config 等用户基本操作 (用户反馈痛点)。
//   v2 删除该参数,改靠 settings 禁 plugin + BASE_RULES 软约束自定义 skill 双层兜底。
const _GROUP_CHAT_DISABLE_PLUGINS = {
  'hookify@claude-plugins-official': false,
  'code-review@claude-plugins-official': false,
  'security-guidance@claude-plugins-official': false,
  'commit-commands@claude-plugins-official': false,
  'pyright-lsp@claude-plugins-official': false,
  'feature-dev@claude-plugins-official': false,
  'claude-md-management@claude-plugins-official': false,
  'skill-creator@claude-plugins-official': false,
  'frontend-design@claude-plugins-official': false,
  'codex@openai-codex': false,
  'superpowers@claude-plugins-official': false,
  'harness@harness-marketplace': false,
  'differential-review@trailofbits-skills': false,
  'property-based-testing@trailofbits-skills': false,
  'supply-chain-risk-auditor@trailofbits-skills': false,
  'sharp-edges@trailofbits-skills': false,
  'variant-analysis@trailofbits-skills': false,
  'modern-python@trailofbits-skills': false,
  'second-opinion@trailofbits-skills': false,
  'git-cleanup@trailofbits-skills': false,
  'gh-cli@trailofbits-skills': false,
  'context7@context7': false,
  'ui-ux-pro-max@ui-ux-pro-max-skill': false,
};

function ensureGroupChatSettings(hubDataDir) {
  const fp = path.join(hubDataDir, 'group-chat-claude-settings.json');
  const content = JSON.stringify({ enabledPlugins: _GROUP_CHAT_DISABLE_PLUGINS }, null, 2);
  try {
    let cur = '';
    try { cur = fs.readFileSync(fp, 'utf8'); } catch {}
    if (cur !== content) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, content, 'utf8');
    }
  } catch (err) {
    console.warn('[hub] failed to write group chat settings:', err.message);
  }
  return fp;
}

// enabled 早期只是 meetingId（群聊成员），现在 Agent 联赛的 autonomous 会话也
// 复用同一份"全 plugin disabled"settings：自动跑批的 Agent 不该把 23 个 plugin
// 的 skill 拉进上下文，更不该在赛程里被 /loop、/schedule 这类命令带偏。
function buildGroupChatIsolationFlags(enabled) {
  if (!enabled) return '';
  const settingsPath = ensureGroupChatSettings(getHubDataDir());
  // settings 路径含反斜杠 — Claude CLI 在 PowerShell 下接受双反斜杠转义
  const escaped = settingsPath.replace(/\\/g, '\\\\');
  // 这里只隔离群聊里的 skill / plugin。MCP 是否 strict 现在由每位成员自己的
  // mcpProfile 决定，不能再在这里无条件覆盖用户在创建弹窗里的选择。
  return ` --settings "${escaped}"`;
}

function buildClaudeMeetingMcpArgs({
  mcpConfigFile,
  mcpProfile,
  cwd,
  hubDataDir,
  homeDir,
  fsModule,
} = {}) {
  const profile = normalizeClaudeMcpProfile(mcpProfile);
  const mandatoryFiles = typeof mcpConfigFile === 'string' && mcpConfigFile
    ? [mcpConfigFile]
    : [];
  const quoteConfig = value => `"${String(value).replace(/\\/g, '\\\\')}"`;

  // Full = 继承全部用户 MCP。research/群聊通信配置仍以额外 config 合并进去，
  // 但不加 strict，否则所谓 Full 实际会把全局 MCP 全部挡掉。
  if (profile === 'full') {
    const webPlan = buildClaudeMcpProfileArgs({ mcpProfile:profile, cwd, hubDataDir, homeDir, ...(fsModule ? { fsModule } : {}) });
    if (webPlan.configPath) mandatoryFiles.push(webPlan.configPath);
    return {
      args: mandatoryFiles.length ? ` --mcp-config ${mandatoryFiles.map(quoteConfig).join(' ')}` : '',
      profile,
      keptServers: [],
      configPaths: mandatoryFiles,
    };
  }

  const profilePlan = buildClaudeMcpProfileArgs({
    mcpProfile: profile,
    cwd,
    hubDataDir,
    homeDir,
    ...(fsModule ? { fsModule } : {}),
  });
  // 生成过滤配置失败时沿用 buildClaudeMcpProfileArgs 的 fail-open 语义：宁可 Full，
  // 也不能只剩群聊 MCP 却静默丢掉用户工具。
  if (!profilePlan.configPath) {
    return {
      args: mandatoryFiles.length ? ` --mcp-config ${mandatoryFiles.map(quoteConfig).join(' ')}` : '',
      profile: 'full',
      keptServers: [],
      configPaths: mandatoryFiles,
    };
  }
  const configPaths = [...mandatoryFiles, profilePlan.configPath];
  return {
    args: ` --mcp-config ${configPaths.map(quoteConfig).join(' ')} --strict-mcp-config`,
    profile,
    keptServers: profilePlan.keptServers,
    configPaths,
  };
}

// dismissCodexUpdatePrompt — 阻止 codex CLI 启动时弹 "Update available! X -> Y" 提示。
//
// 历史 bug：codex 在 alt-screen TUI 弹 update prompt 阻塞主循环，AI 群聊发 prompt 时
// 字符进 update 选择菜单 → codex 选 "1.Update now" 自动跑 npm install -g → 升级完
// codex 自退、PowerShell 接管 PTY → Hub 的 prompt 被 PowerShell 当命令执行 + 解析失败。
//
// 修：写 dismissed_version = latest_version 到 codex 的 version.json，让 prompt 静默。
//
// 默认对订阅模式 ~/.codex/version.json；API 模式（isolated CODEX_HOME）必须显式传
// configDir 指向 <hubDataDir>/codex-api-profile，否则 dismiss 写到错误位置不生效。
function dismissCodexUpdatePrompt(homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), configDir = null) {
  const versionPath = configDir
    ? path.join(configDir, 'version.json')
    : path.join(homeDir, '.codex', 'version.json');
  try {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(versionPath, 'utf8')); } catch {}
    if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
    if (!state.latest_version || state.dismissed_version === state.latest_version) return false;

    state.dismissed_version = state.latest_version;
    fs.mkdirSync(path.dirname(versionPath), { recursive: true });
    fs.writeFileSync(versionPath, JSON.stringify(state), 'utf8');
    console.log(`[hub] dismissed Codex update prompt for ${state.latest_version} at ${versionPath}`);
    return true;
  } catch (err) {
    console.warn('[hub] failed to dismiss Codex update prompt:', err.message);
    return false;
  }
}

// dismissCodexRateLimitDialog — 阻止 codex CLI 启动后弹 rate-limit / model-switch
// dialog（"Press enter to confirm or esc to go back" / "never show again"）。
//
// 历史 bug（2026-05-05 maintainer 实测确认）：codex 启动后某些条件（rate-limit 接近 / 模型
//   配额计数）会弹一个 TUI dialog 拦住 alt-screen 输入。Hub 主路径 sendToPty 的字符
//   写到 dialog 而不是输入框 → \r 被 dialog 当确认按钮 → prompt 留输入框未提交 →
//   用户看到"输入框卡 prompt"现象，需手动点 [📤 发送]。
//
// 修：写 hide_rate_limit_model_nudge = true 到 config.toml 的 [notice] 段，永久关闭
//   该 dialog（OpenAI 官方 opt-out 机制，见 developers.openai.com/codex/config-reference）。
//
// 行为：幂等。若 key 已是 true 直接返回 false（无需写盘）。文件不存在则创建。
//   有 [notice] section 时在 section 内追加 key；没有时文件末尾追加完整 section。
//
// 默认对订阅模式 ~/.codex/config.toml；API 模式（isolated CODEX_HOME）必须显式传
//   configDir，否则 dismiss 写到错误位置不生效（同 dismissCodexUpdatePrompt 约定）。
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ensureTomlSectionKey(content, sectionName, key, value) {
  const src = String(content || '');
  const desiredLine = `${key} = ${value}`;
  const headerRe = new RegExp(`^\\s*\\[${escapeRegExp(sectionName)}\\]\\s*$`, 'im');
  const headerMatch = src.match(headerRe);

  if (!headerMatch) {
    const sep = src ? (src.endsWith('\n') ? '\n' : '\n\n') : '';
    return {
      content: src + sep + `[${sectionName}]\n${desiredLine}\n`,
      changed: true,
    };
  }

  const sectionStart = headerMatch.index + headerMatch[0].length;
  const tail = src.slice(sectionStart);
  const nextHeaderMatch = tail.match(/\n\s*\[[^\]]+\]\s*$/m);
  const sectionEnd = nextHeaderMatch ? sectionStart + nextHeaderMatch.index : src.length;
  const section = src.slice(sectionStart, sectionEnd);
  const desiredRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*${escapeRegExp(value)}\\s*$`, 'im');
  if (desiredRe.test(section)) {
    return { content: src, changed: false };
  }

  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=.*$`, 'im');
  if (keyRe.test(section)) {
    const nextSection = section.replace(keyRe, desiredLine);
    return {
      content: src.slice(0, sectionStart) + nextSection + src.slice(sectionEnd),
      changed: true,
    };
  }

  return {
    content: src.slice(0, sectionStart) + `\n${desiredLine}` + src.slice(sectionStart),
    changed: true,
  };
}

function dismissCodexRateLimitDialog(homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir(), configDir = null) {
  const configPath = configDir
    ? path.join(configDir, 'config.toml')
    : path.join(homeDir, '.codex', 'config.toml');
  try {
    let content = '';
    try { content = fs.readFileSync(configPath, 'utf8'); } catch { /* 文件不存在 → 视作空 */ }

    // 幂等：key 已存在且为 true → 跳过写盘
    let newContent = content;
    // 已有 [notice] section（任意大小写 / 前后空格）→ 在 section 头之后插入 key
    const noticeMatch = content.match(/^\s*\[notice\]\s*$/m);
    if (noticeMatch && !/^\s*hide_rate_limit_model_nudge\s*=\s*true\b/m.test(content)) {
      const insertPos = noticeMatch.index + noticeMatch[0].length;
      newContent = content.slice(0, insertPos) + '\nhide_rate_limit_model_nudge = true' + content.slice(insertPos);
    } else if (!noticeMatch && !/^\s*hide_rate_limit_model_nudge\s*=\s*true\b/m.test(content)) {
      // 没 [notice] → 文件末尾追加完整 section
      const sep = (content && !content.endsWith('\n')) ? '\n' : '';
      newContent = content + sep + '\n[notice]\nhide_rate_limit_model_nudge = true\n';
    }

    const requiredKeys = [
      ['notice', 'hide_rate_limit_model_nudge', 'true'],
      ['notice', 'hide_full_access_warning', 'true'],
      ['windows', 'sandbox', '"unelevated"'],
    ];
    let changed = false;
    for (const [section, key, value] of requiredKeys) {
      const next = ensureTomlSectionKey(newContent, section, key, value);
      newContent = next.content;
      changed = changed || next.changed;
    }
    if (!changed) return false;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, newContent, 'utf8');
    console.log(`[hub] ensured Codex silent full-access config at ${configPath}`);
    return true;
  } catch (err) {
    console.warn('[hub] failed to ensure Codex silent full-access config:', err.message);
    return false;
  }
}

function tomlString(value) {
  return JSON.stringify(String(value || ''));
}

function tomlArray(values) {
  return '[' + (Array.isArray(values) ? values : []).map(tomlString).join(', ') + ']';
}

function getCodexApiHome() {
  return path.join(getHubDataDir(), 'codex-api-profile');
}

function ensureCodexApiProfile(cv, projectDir) {
  const codexHome = getCodexApiHome();
  const provider = cv.CODEX_API_PROVIDER || 'openai-api';
  const baseUrl = cv.CODEX_API_BASE_URL || 'https://api.openai.com/v1';
  const model = cv.CODEX_API_MODEL || DEFAULT_MODEL_BY_KIND.codex;
  const projectKey = path.resolve(projectDir || os.homedir());

  fs.mkdirSync(codexHome, { recursive: true });
  // 只接管 Hub 生成的顶层键，Codex 写下的 [hooks.state.*]、[tui] 等保留（同 DeepSeek profile）。
  require('./codex-managed-config').writeHubManagedCodexConfig(path.join(codexHome, 'config.toml'), [
    'disable_response_storage = true',
    `model = ${tomlString(model)}`,
    `model_provider = ${tomlString(provider)}`,
    `model_reasoning_effort = ${tomlString(CODEX_REASONING_EFFORT)}`,
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    '',
    '[notice]',
    'hide_rate_limit_model_nudge = true',
    'hide_full_access_warning = true',
    '',
    '[windows]',
    'sandbox = "unelevated"',
    '',
    `[model_providers.${provider}]`,
    `base_url = ${tomlString(baseUrl)}`,
    `name = ${tomlString(provider)}`,
    'requires_openai_auth = true',
    'wire_api = "responses"',
    '',
    `[projects.${tomlString(projectKey)}]`,
    'trust_level = "trusted"',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    OPENAI_API_KEY: cv.CODEX_API_KEY || '',
  }), 'utf8');
  return codexHome;
}

function isCodexApiBackend(cv) {
  return cv.CODEX_BACKEND === 'api' && !!cv.CODEX_API_KEY;
}

function resolveDefaultCodexModel(cv) {
  return isCodexApiBackend(cv) && cv.CODEX_API_MODEL
    ? cv.CODEX_API_MODEL
    : DEFAULT_MODEL_BY_KIND.codex;
}

function expandHomePath(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function resolveCodexSubscriptionProfile(cv, requestedId) {
  const profiles = Array.isArray(cv.CODEX_SUBSCRIPTION_PROFILES) ? cv.CODEX_SUBSCRIPTION_PROFILES : [];
  const fallback = profiles.find(p => p && p.id === 'default') || { id: 'default', label: '我的账号', home: '' };
  const wanted = String(requestedId || cv.CODEX_SUBSCRIPTION_PROFILE || fallback.id || 'default').trim();
  const selected = profiles.find(p => p && p.id === wanted) || fallback;
  const home = expandHomePath(selected.home);
  return {
    id: selected.id || 'default',
    label: selected.label || selected.id || 'Codex',
    home: home ? path.resolve(home) : '',
  };
}

// 订阅模式 codex CLI 0.125.0 对未 trust 的 cwd 启动时会弹
// "Do you trust the contents of this directory? 1.Yes 2.No" 阻塞 TUI 主循环，
// 永远不写 ~/.codex/sessions/.../rollout-*.jsonl → CodexTap _bound 永远空。
// 修：spawn 前幂等追加 [projects.'<cwd>'] trust_level = "trusted" 到主 config.toml。
function ensureCodexCwdTrusted(projectDir, configDir = null) {
  if (!projectDir) return;
  try {
    const codexHome = configDir || path.join(os.homedir(), '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const cfgPath = path.join(codexHome, 'config.toml');
    const projectKey = path.resolve(projectDir);
    // Codex CLI 0.137-0.144 normalizes Windows cwd to lower-case before the
    // trust lookup. Store one normalized key instead of appending both cases.
    const trustKey = projectKey.toLowerCase();
    let cfg = '';
    try { cfg = fs.readFileSync(cfgPath, 'utf8'); } catch {}
    const existingKeys = Array.from(cfg.matchAll(/^\[projects\.'([^']+)'\]\s*$/gm), match => match[1]);
    if (existingKeys.includes(trustKey)) return;
    const append = (cfg && !cfg.endsWith('\n') ? '\n' : '')
      + `\n[projects.'${trustKey}']\ntrust_level = "trusted"\n`;
    fs.appendFileSync(cfgPath, append, 'utf8');
  } catch (err) {
    console.warn('[hub] failed to pretrust codex cwd:', err.message);
  }
}

// These servers are room-scoped. Never leave a persistent copy in the user's
// global Codex config: an ordinary Codex session must not discover room tools.
// xresearch_knowledge is a legacy standalone registration removed during launch.
const CODEX_MANAGED_MCP_NAMES = ['ai-team', 'arena_research', 'xresearch_knowledge'];

function listCodexMcpServerNames(configDir) {
  try {
    const codexHome = configDir || path.join(os.homedir(), '.codex');
    const cfg = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const names = new Set();
    for (const line of cfg.split(/\r?\n/)) {
      const match = line.trim().match(/^\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.|\])/);
      const name = match && (match[1] || match[2] || match[3]);
      if (name && /^[A-Za-z0-9_-]+$/.test(name)) names.add(name);
    }
    return [...names];
  } catch {
    return [];
  }
}

function normalizeCodexMcpProfile(value) {
  const normalized = String(value || 'lean').trim().toLowerCase();
  return CODEX_MCP_PROFILES.has(normalized) ? normalized : 'lean';
}

function resolveCodexMcpProfile(kind, value) {
  // 2026-08-29 起 deepseek 也跟着默认 none（原来是 lean）。用户要求新建会话一律
  const fallback = 'none';
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  return CODEX_MCP_PROFILES.has(normalized) ? normalized : fallback;
}

function resolveCodexSpeedTier(kind, value) {
  const fallback = String(kind || '').replace(/-resume$/, '') === 'deepseek' ? 'inherit' : 'fast';
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  return CODEX_SPEED_TIERS.has(normalized) ? normalized : fallback;
}

function isPathInside(candidate, root) {
  if (!candidate || !root) return false;
  const resolvedCandidate = path.resolve(String(candidate)).toLowerCase();
  const resolvedRoot = path.resolve(String(root)).toLowerCase();
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + path.sep);
}

function isWirelessWorkspace(cwd) {
  const wirelessRoot = process.env.AI_HUB_WIRELESS_ROOT || '';
  return isPathInside(cwd, wirelessRoot);
}

// None disables every configured server, including workspace and room-scoped
// entries. Other profiles retain the existing selective behavior.
function buildCodexMcpIsolationArgs(configDir, options = {}) {
  const names = listCodexMcpServerNames(configDir);
  const allowed = new Set((options.allowedNames || [])
    .map(name => String(name || '').trim())
    .filter(Boolean));

  const profile = normalizeCodexMcpProfile(options.mcpProfile);
  if (profile === 'full') return '';
  if (profile === 'none') allowed.clear();
  if (profile === 'browser') allowed.add('playwright');
  if (profile !== 'none' && (profile === 'wireless' || isWirelessWorkspace(options.cwd))) {
    WIRELESS_MCP_NAMES.forEach(name => allowed.add(name));
  }
  return names
    .filter(name => !allowed.has(name))
    .map(name => ` -c 'mcp_servers.${name}.enabled=false'`)
    .join('');
}

function buildCodexGroupMcpIsolationArgs(configDir, meetingId, allowedNames = CODEX_MANAGED_MCP_NAMES) {
  if (!meetingId) return '';
  return buildCodexMcpIsolationArgs(configDir, { meetingId, allowedNames });
}

function getSessionResumeIdentity(info) {
  const identity = nativeSessionIdentity(info);
  return identity ? identity.value : null;
}

function supportsRecoverableSuspend(info) {
  return supportsRecoverableSession(info);
}

function buildCodexEphemeralMcpArgs(entries) {
  const out = [];
  const seen = new Set();
  const literal = (value) => `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
  const literalArray = (values) => `[${(Array.isArray(values) ? values : []).map(literal).join(', ')}]`;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = String(entry && entry.name || '').trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name) || seen.has(name)) continue;
    seen.add(name);
    // Codex is launched through PowerShell's npm shim. Outer double quotes +
    // TOML literal strings survive both parsing layers; JSON-style arrays do
    // not and are silently interpreted as a scalar string.
    // macOS zsh: backticks would be command substitution there; quote the whole
    // expression as one POSIX literal instead (TOML single quotes inside survive).
    const add = (expression) => {
      if (!IS_WIN_PTY) { out.push(` -c ${quotePtyLiteral(expression)}`); return; }
      const escaped = String(expression).replace(/`/g, '``').replace(/\$/g, '`$').replace(/"/g, '`"');
      out.push(` -c "${escaped}"`);
    };
    add(`mcp_servers.${name}.command=${literal(entry.command || '')}`);
    add(`mcp_servers.${name}.args=${literalArray(entry.args || [])}`);
    const env = entry.env && typeof entry.env === 'object' ? entry.env : {};
    for (const key of Object.keys(env).sort()) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      add(`mcp_servers.${name}.env.${key}=${literal(env[key])}`);
    }
    for (const [tool, policy] of require('./codex-mcp-tool-policy').toolPolicyEntries(entry)) {
      for (const [key, value] of Object.entries(policy)) add(`mcp_servers.${name}.tools.${tool}.${key}=${typeof value === 'number' ? value : literal(value)}`);
    }
  }
  return out.join('');
}

function stripCodexMcpEntries(cfg, names) {
  const managed = new Set((names || []).map(name => String(name || '').trim()).filter(Boolean));
  if (managed.size === 0 || !cfg) return cfg || '';
  const lines = cfg.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const section = line.trim().match(/^\[([^\]]+)\]$/);
    if (section) {
      const name = section[1].match(/^mcp_servers\.([^.]+)(?:\.|$)/)?.[1] || '';
      skipping = managed.has(name);
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').replace(/\s+$/u, '');
}

function ensureCodexMcpEntries(configDir, entries, managedNames = []) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  if (safeEntries.length === 0 && (!Array.isArray(managedNames) || managedNames.length === 0)) return;
  try {
    const codexHome = configDir || path.join(os.homedir(), '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    const cfgPath = path.join(codexHome, 'config.toml');
    let cfg = '';
    try { cfg = fs.readFileSync(cfgPath, 'utf8'); } catch {}
    cfg = stripCodexMcpEntries(cfg, managedNames);

    for (const entry of safeEntries) {
      const name = String(entry && entry.name || '').trim();
      if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
      cfg = stripCodexMcpEntries(cfg, [name]);

      const env = entry.env && typeof entry.env === 'object' ? entry.env : {};
      const block = [
        '',
        `[mcp_servers.${name}]`,
        `command = ${tomlString(entry.command || '')}`,
        `args = ${tomlArray(entry.args || [])}`,
      ];
      const envKeys = Object.keys(env).sort();
      if (envKeys.length > 0) {
        block.push('', `[mcp_servers.${name}.env]`);
        for (const key of envKeys) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
          block.push(`${key} = ${tomlString(env[key])}`);
        }
      }
      for (const [tool, policy] of require('./codex-mcp-tool-policy').toolPolicyEntries(entry)) {
        block.push('', `[mcp_servers.${name}.tools.${tool}]`);
        for (const [key, value] of Object.entries(policy)) block.push(`${key} = ${typeof value === 'number' ? value : tomlString(value)}`);
      }
      cfg += (cfg ? '\n' : '') + block.join('\n') + '\n';
    }
    fs.writeFileSync(cfgPath, cfg, 'utf8');
  } catch (err) {
    console.warn('[hub] failed to configure Codex MCP entries:', err.message);
  }
}

function buildNativeCodexOptions(info, opts, env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const profile = info.mcpProfile;
  const sharedConfig = require('./agent-user-context').codexSharedConfig(env,getHubDataDir());
  const configuredNames = [...new Set([...listCodexMcpServerNames(home),...Object.keys(sharedConfig.mcp_servers||{})])];
  const allowed = new Set(profile === 'full' ? configuredNames.filter(name=>!CODEX_MANAGED_MCP_NAMES.includes(name)) : []);
  if (profile === 'browser') allowed.add('playwright');
  if (profile !== 'none' && (profile === 'wireless' || isWirelessWorkspace(info.cwd))) {
    WIRELESS_MCP_NAMES.forEach(name => allowed.add(name));
  }
  const entries = [...(profile === 'none' ? [] : require('./web-roundtable/integration').entries(opts.codexMcpEntries, profile, getHubDataDir())),
    ...(Array.isArray(opts.codexPinnedMcpEntries) ? opts.codexPinnedMcpEntries : [])];
  entries.forEach(entry => allowed.add(entry.name));
  const config = {...sharedConfig};
  if (require('./chatgpt-web-models').isChatgptWebModel(info.currentModel?.id)) {
    const web = require('./chatgpt-web-integration').requireWebTools(info.currentModel.id);
    config.model_provider = 'openai';
    config.openai_base_url = `http://127.0.0.1:${web.port}/v1`;
  }
  // Even a disabled MCP table must contain a valid transport in Codex. Never
  // synthesize incomplete tables for room servers absent from this profile.
  for (const name of new Set([...configuredNames, ...entries.map(entry=>entry.name)])) {
    config['mcp_servers.' + name + '.enabled'] = allowed.has(name);
  }
  for (const entry of entries) {
    if (!/^[A-Za-z0-9_-]+$/.test(entry.name)) throw new Error('Codex MCP 名称无效');
    config['mcp_servers.' + entry.name + '.command'] = entry.command;
    config['mcp_servers.' + entry.name + '.args'] = entry.args || [];
    for (const [key,value] of Object.entries(entry.env || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Codex MCP 环境字段无效');
      config['mcp_servers.' + entry.name + '.env.' + key] = String(value);
    }
    for (const [tool, policy] of require('./codex-mcp-tool-policy').toolPolicyEntries(entry)) {
      for (const [key, value] of Object.entries(policy)) config['mcp_servers.' + entry.name + '.tools.' + tool + '.' + key] = value;
    }
  }
  const tier = info.codexSpeedTier;
  if (tier !== 'inherit') {
    // Keep the native server capable of honoring per-turn speed changes.
    // The service tier below controls billing; false here silently drops Fast.
    config['features.fast_mode'] = true;
    config.service_tier = tier === 'standard' ? 'default' : tier;
  }
  const threadConfig = { project_root_markers:['.git','.vibe-root'],
    model_reasoning_effort:normalizeCodexEffort(info.effort),
    'windows.sandbox':'unelevated', 'notice.hide_full_access_warning':true };
  if (info.contextMax) threadConfig.model_context_window = info.contextMax;
  if (opts.codexInstructionFile) threadConfig.model_instructions_file = opts.codexInstructionFile;
  const approvalPolicy = opts.approvalPolicy || 'never';
  const sandbox = opts.sandbox || 'danger-full-access';
  return {
    mcpProfile:profile,
    processArgs:Object.entries(config).flatMap(([key,value]) => ['-c',key+'='+require('./agent-user-context').codexTomlValue(value)]),
    threadParams:{cwd:info.cwd,model:info.currentModel.id,approvalPolicy,sandbox,config:threadConfig},
    turnParams:{model:info.currentModel.id,effort:normalizeCodexEffort(info.effort),
      ...(tier && tier !== 'inherit' ? {serviceTier:tier === 'standard' ? 'default' : tier} : {})},
    resumeId:(opts.useResume || info.kind === 'codex-resume') ? opts.codexSid : null,
    resumePath:opts.resumeTranscriptPath || null,
    forkId:opts.codexForkSid || null,
    picker:!opts.lazyStart && !opts.codexSid && (info.kind === 'codex-resume' || opts.codexResumePicker),
    resumeLatest:!opts.lazyStart && opts.useResume && !opts.codexSid,
  };
}

function sharedCodexRuntimeEnabled() { return false; }

// 对外（界面 _toPublic、主进程 getSession）一律呈现为终端会话：agentRuntime='pty'、runtimeBackend/nativeConfig 空、
// nativeRuntime.connection='disconnected'；交回结构化后 channel 变回 'structured'，自动按会话本身的结构化后端呈现。
function channelMetaView(info) {
  if (!info || !info.channelPrimary || !['pty', 'pty-attached'].includes(info.channel)) return {};
  const view = { agentRuntime: 'pty', runtimeBackend: null, nativeConfig: null, nativeRuntime: { connection: 'disconnected' }, attachedApprovals: null };
  // W-B（agy 第 15 轮 P1-1）：Codex 热附着时卡片（app-server）发起的回合，审批照常在卡片批。终端发起的回合的审批不进
  // requests（只标 terminalApprovalPending、在终端批），所以这里的 requests 只有卡片自己的。
  const r = info.nativeRuntime;
  if (info.channel === 'pty-attached' && r && r.connection === 'connected' && Array.isArray(r.requests) && r.requests.length) {
    view.attachedApprovals = { epoch: r.epoch, requests: r.requests };
  }
  return view;
}

// Antigravity 结构化（agy acp）绑定回执写进会话 info。
// agy acp 的 sessionId 就是 Antigravity 的 conversation id：PTY 兜底用 --conversation <同 id> 接上。
// 思考档仍按 Antigravity 合写模型 id 展示与切换（状态摘要走 kind === 'gemini' 分支，不走 acp 分支）：
// 显示 agy 实时配置里的 thought_level，没有时按型号后缀；配置项照 acp 会话一样存一份。
function applyAgyBound(info, bound, env) {
  const agy = require('./antigravity-config');
  if (bound.threadId) {
    info.geminiChatId = bound.threadId;
    if (agy.UUID.test(String(bound.threadId))) {
      info.geminiProjectHash = agy.ENGINE;
      if (!Object.hasOwn(bound, 'path')) {
        const baseEnv = env || process.env;
        info.transcriptPath = path.join(agy.configRoot(baseEnv), 'brain', String(bound.threadId), '.system_generated', 'logs', 'transcript.jsonl');
      }
    }
  }
  if (bound.capabilities) info.acpCapabilities = bound.capabilities;
  if (bound.configOptions) {
    info.acpConfigOptions = bound.configOptions;
    // 以 agy 实际生效的思考档为准（界面与实际一致）。型号值本身带档位的（gpt-oss-120b-medium 是 agy 的模型配置值），
    // 档位就是型号里那个；agy 没报思考档时再按合写模型 id 的后缀。
    const model = bound.model || info.currentModel?.id || '';
    const suffix = agy.parseModelEffort(model).effort;
    const modelValue = bound.configOptions.find(o => o.category === 'model')?.currentValue;
    info.effort = (suffix && modelValue === model ? suffix : null)
      || bound.configOptions.find(o => o.category === 'thought_level')?.currentValue || suffix || null;
  }
  return info;
}

// 额外挂载提供者（main.js setExtraMcpProvider 串起来的几家）会给出的 MCP 名字。
// 新增提供者时把名字加进来，否则恢复会话时清不掉它的旧项。
const EXTRA_MCP_NAMES = ['hub_sessions', 'meeting'];
function isExtraMcpFile(file) {
  if (typeof file !== 'string' || !file) return false;
  return path.resolve(path.dirname(file)).toLowerCase() === path.resolve(getHubDataDir(), 'extra-mcp').toLowerCase();
}

class SessionManager extends EventEmitter {
  async _syncCodexAccount(driver,info) {
    if (!driver.options.resolveAccount || driver.closed) return null;
    if (driver.accountSyncRequest) return driver.accountSyncRequest;
    driver.accountSyncRequest = driver.enqueueSend(intent=>driver.followGlobalAccount(intent));
    try {
      await driver.accountSyncRequest;
      const target=driver.options.resolveAccount();
      return {sessionId:info.id,profile:driver.options.accountId,pending:target.id!==driver.options.accountId};
    } finally { driver.accountSyncRequest=null; }
  }
  async syncCodexAccounts() {
    if (require('./codex-global-account').currentConfig().codexAccountSwitchScope === 'launch') return [];
    const entries=[...this.sessions.values()].filter(s=>s.pty?.options?.resolveAccount && !s.pty.closed);
    return Promise.all(entries.map(async ({pty,info})=>{
      try { return await this._syncCodexAccount(pty,info); }
      catch(error){pty.emit('action-error','账号切换未完成：'+error.message);return {sessionId:info.id,error:error.message};}
    }));
  }
  sessions = new Map();
  focusedSessionId = null;
  claudeCounter = 0;
  resumeCounter = 0;
  psCounter = 0;
  _outputSeq = 0;
  _lastWrite = null;
  _managedLaunchAudit = [];
  _isShuttingDown = false;
  _shutdownDrainPromise = null;
  _shutdownExitWaiters = new Map();
  _shutdownDrainedSessions = new Map();
  _ptyTerminationRequests = new WeakSet();
  _ptyTerminationOwners = new WeakMap();
  _shutdownTimedOutPtys = new WeakSet();

  // Injected by main: the chosen hook HTTP port + per-launch auth token.
  hookPort = null;
  hookToken = null;
  teamTokenFor = null;

  _applyHubSessionEnv(sessionEnv, id) {
    sessionEnv.CLAUDE_HUB_SESSION_ID = id;
    const teamToken = this.teamTokenFor?.(id);
    if (teamToken) sessionEnv.CLAUDE_HUB_TEAM_TOKEN = teamToken;
    else delete sessionEnv.CLAUDE_HUB_TEAM_TOKEN;
    if (this.hookPort) sessionEnv.CLAUDE_HUB_PORT = String(this.hookPort);
    if (this.hookToken) sessionEnv.CLAUDE_HUB_TOKEN = this.hookToken;
    this._applyHubCliEnv?.(sessionEnv);
  }
  _applyHubCliEnv(sessionEnv) {
    const hubCli = path.join(getHubDataDir(), 'team', process.platform === 'win32' ? 'hub.cmd' : 'hub.sh');
    if (fs.existsSync(hubCli)) sessionEnv.CLAUDE_HUB_CLI = hubCli; else delete sessionEnv.CLAUDE_HUB_CLI;
    // 2026-12-03：会话 shell 里直接敲 hub 就能用（结构化与 PTY 同走这里）。bin 由 main.js 写好才加，已在 PATH 里不重复加。
    const bin = path.join(getHubDataDir(), 'team', 'bin');
    if (!sessionEnv.CLAUDE_HUB_CLI || !fs.existsSync(path.join(bin, 'hub'))) return;
    const key = Object.keys(sessionEnv).find(k => k.toUpperCase() === 'PATH') || (process.platform === 'win32' ? 'Path' : 'PATH');
    const parts = String(sessionEnv[key] || '').split(path.delimiter).filter(Boolean);
    const norm = p => path.resolve(p).toLowerCase();
    if (!parts.some(p => norm(p) === norm(bin))) sessionEnv[key] = [bin, ...parts].join(path.delimiter);
  }

  constructor() {
    super();
    this.presentationTheme = require('./theme-config').DEFAULT_THEME;
  }

  setPresentationTheme(theme) {
    if (require('./theme-config').THEME_IDS.includes(theme)) this.presentationTheme = theme;
  }

  // 2026-11-07：没有 renderer 终端应答 ESC[6n 时，ConPTY 继承光标会把 PowerShell 卡住、CLI 不启动。
  // 组队负责人/成员等后台会话由外部登记（main.js 接组队服务），新建、唤醒、重启、恢复统一在这里兜底。
  setBackgroundTerminalPredicate(fn) { this._backgroundTerminal = typeof fn === 'function' ? fn : null; }
  // 组队成员由外部登记（main.js 接组队服务）：新建时 opts.memberGuard，唤醒、恢复时按成员名册。
  setMemberGuardPredicate(fn) { this._memberGuardPredicate = typeof fn === 'function' ? fn : null; }
  _isGuardedMember(id, opts = {}) {
    if (opts.memberGuard) return true;
    return !!this._memberRecord(id, opts);
  }
  // 名册里的成员记录（{ access }）；恢复、唤醒、重启时 memberAccess 按名册兜底，不依赖会话元数据。
  _memberRecord(id, opts = {}) {
    try { const r = this._memberGuardPredicate?.(id, opts); return r ? (typeof r === 'object' ? r : {}) : null; } catch { return null; }
  }
  _launchesWithoutTerminal(id, opts) {
    if (opts.noInheritCursor || opts.openInBackground) return true;
    try { return !!this._backgroundTerminal?.(id, opts); } catch { return false; }
  }

  // Callbacks
  onData = (sessionId, data) => {};
  onSessionClosed = (sessionId) => {};
  onSessionSuspended = (sessionId) => {};

  // opts: { id?, title?, cwd?, resumeCCSessionId?, forkCCSessionId?, useContinue? }
  //   id:                 reuse a previous hub session id (dormant wake)
  //   title:              override default title (dormant wake preserves name)
  //   cwd:                launch cwd; defaults to user home
  //   resumeCCSessionId:  when set, runs `claude --resume <id>`
  //   forkCCSessionId:    when set, runs `claude --resume <id> --fork-session`
  //   useContinue:        when set, runs `claude --continue` (Claude fallback)
  //   useResume:          generic resume flag for codex/gemini → uses sid/index if provided, else --last/latest
  //   codexSid:           when set + kind=='codex' + useResume, runs `codex resume <sid>` precisely (T8 new)
  //   codexForkSid:       when set + kind=='codex', runs `codex fork <sid>` into a fresh task
  //   geminiChatId:       Gemini 8charId from chats/session-*.json (T8 new, used for index lookup)
  //   geminiProjectRoot:  required for Gemini resume (T8 new, used as cwd for correct project scoping)
  _openOwners() {
    // Plain Node unit fixtures never write the user's session library.
    if (!process.versions.electron && !process.env.CLAUDE_HUB_DATA_DIR) return null;
    return this.openOwners ||= new (require('./session-open-ownership').SessionOpenOwnership)();
  }

  _claimNativeOpenIdentity(id, kind, opts, env) {
    const lease = this.openLeases?.get(id);
    if (!lease) return;
    this.openOwners.add(lease, require('./session-open-ownership').nativeKeys(kind, opts, env));
    lease.env = env;
    if (opts.codexForkSid || opts.forkCCSessionId) lease.forkSource = opts.codexForkSid || opts.forkCCSessionId;
  }

  _refreshOpenIdentity(id) {
    const lease = this.openLeases?.get(id), entry = this.sessions.get(id);
    if (!lease || !entry) return;
    const info = entry.info;
    this._claimNativeOpenIdentity(id, info.kind, {...info,
      codexSid:info.codexSid === lease.forkSource ? null : info.codexSid,
      resumeCCSessionId:info.ccSessionId === lease.forkSource ? null : info.ccSessionId}, lease.env);
    this.openOwners.bindPid(lease, entry.pty?.pid);
  }

  _releaseOpenSession(id, info) {
    const lease = this.openLeases?.get(id);
    if (!lease) return;
    // Commit the last authoritative identity/history settings before another
    // Hub can acquire the session. A persistence failure keeps it unavailable.
    if (info) {
      const store = require('./session-store');
      store.cancelDirty(id);
      store.saveSessionFile(id, {...info, updatedAt:Date.now()});
    }
    this.openOwners.release(lease);
    this.openLeases.delete(id);
  }

  reserveSessionOpen(id) {
    if (this.sessions.get(id)?.channelDetached) return this.openLeases?.get(id)?.nonce;
    if (this.sessions.has(id)) throw new Error('该会话已在本 Hub 打开，请返回原会话');
    const owners = this._openOwners();
    const lease = owners?.claim(id);
    if (lease) { this.openLeases ||= new Map(); this.openLeases.set(id, lease); }
    return lease?.nonce;
  }

  cancelReservedOpen(id, nonce) {
    if (nonce && this.openLeases?.get(id)?.nonce===nonce && !this.sessions.has(id)) this._releaseOpenSession(id);
  }

  createSession(kind = 'powershell', opts = {}) {
    require('./company-ai-policy').assertKind(kind);
    const id = opts.id || uuid();
    const swapping = !!this.sessions?.get(id)?.channelDetached;
    if (opts._openLeaseNonce) {
      if ((this.sessions?.has(id) && !swapping) || this.openLeases?.get(id)?.nonce!==opts._openLeaseNonce) throw new Error('会话打开预约已失效');
    } else if (!swapping) this.reserveSessionOpen(id);
    const lease = this.openLeases?.get(id);
    try {
      if (lease) require('./session-store').resumeSessionWrites(id);
      require('./community-provider').assertProviderAvailable(kind);
      // 只读成员（组队计划 access:"read"，main/team/member-guard.js）：Codex 原生运行时用只读沙箱。
      const access = opts.memberAccess || this._memberRecord(id, opts)?.access;
      const readOnly = access === 'read' ? { memberAccess: 'read', sandbox: 'read-only' } : {};
      return this._createSession(kind, this._withExtraMcp(kind, {...opts, ...readOnly, id, hubUiTheme: this.presentationTheme}));
    }
    catch (error) {
      const current = this.sessions.get(id);
      if (!current) this._releaseOpenSession(id);
      else if (current.channelDetached) {}
      else if (swapping) { current.channelSwitch = { at: Date.now() }; try { this._terminatePty(current); } catch {} }
      else this.closeSession(id);
      throw error;
    }
  }

  // Codex 走固定挂载（不受 MCP 档位影响）；Claude 把它并进 --mcp-config 的那份配置。
  setExtraMcpProvider(provider) { this.extraMcpProvider = typeof provider === 'function' ? provider : null; }
  _withExtraMcp(kind, opts) {
    if (!this.extraMcpProvider) return opts;
    let plan = null;
    try { plan = this.extraMcpProvider({ kind, opts, id: opts.id }); } catch (error) { console.warn('[extra-mcp]', error.message); }
    // 提供者返回 { mcp, env }：env 给会话里的命令行工具用（例如凭会话通行证调用 Hub 的本机接口）。
    if (plan && plan.env && typeof plan.env === 'object') opts = { ...opts, extraEnv: { ...(opts.extraEnv || {}), ...plan.env } };
    // plan.mcp 可以是一项或多项（2026-11-28：几个提供者的 MCP 并列挂载）。
    const entries = (Array.isArray(plan && plan.mcp) ? plan.mcp : [plan && plan.mcp]).filter(e => e && e.name);
    // 恢复会话时 opts.mcpConfigFile 是上次启动写的 extra-mcp 文件（nativeConfig 原样带回）。照旧合并的话，
    // 提供者这次不再给的项（例如已改为按需 hub 命令或按会话类型挂载的项）也会一直留着，
    // 而且通行证和端点还是旧 Hub 进程的：每个会话白起一个连不上的 MCP 进程（2026-12-03 普查，m7）。
    // 所以读回自己写的文件时，先去掉提供者管的项，再按这次的结果重新挂。
    const ownFile = isExtraMcpFile(opts.mcpConfigFile);
    if (!entries.length && !ownFile) return opts;
    const names = new Set(entries.map(e => e.name));
    const base = String(kind || '').replace(/-resume$/, '');
    if (isCodexCliKind(base)) {
      if (!entries.length) return opts;
      return { ...opts, codexPinnedMcpEntries: [...(opts.codexPinnedMcpEntries || []).filter(e => e && !names.has(e.name)), ...entries] };
    }
    // 跑在 Claude Code 上的 DeepSeek（deepseek-claude、旧的 deepseek-legacy）同样认 --mcp-config（2026-10-20 补漏）。
    const claudeCli = base === 'claude' || base === 'deepseek-legacy' || deepseekClaude.isDeepSeekClaudeKind(base);
    if (claudeCli || isCodeAgentKind(base)) {
      let config = { mcpServers: {} };
      if (typeof opts.mcpConfigFile === 'string' && opts.mcpConfigFile) {
        try { const parsed = JSON.parse(fs.readFileSync(opts.mcpConfigFile, 'utf8')); if (parsed && typeof parsed === 'object') config = { ...parsed, mcpServers: { ...(parsed.mcpServers || {}) } }; } catch {}
      }
      if (ownFile) for (const name of EXTRA_MCP_NAMES) delete config.mcpServers[name];
      for (const entry of entries) config.mcpServers[entry.name] = { command: entry.command, args: entry.args || [], env: entry.env || {} };
      const dir = path.join(getHubDataDir(), 'extra-mcp');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${base === 'claude' ? 'claude' : claudeCli ? base : 'codeagent'}-${opts.id}.json`);
      fs.writeFileSync(file + '.tmp', JSON.stringify(config), { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
      return { ...opts, mcpConfigFile: file };
    }
    return opts;
  }

  // 号池里各号此刻有几个进行中的会话（休眠的不算），挑号时优先没有会话的号。
  codeagentPoolActiveCounts() {
    const counts = {};
    for (const s of this.sessions.values()) {
      const id = s && s.info && s.info.codeagentPoolAccount;
      if (!id || s.info.status === 'dormant' || s.info.status === 'closed') continue;
      counts[id] = (counts[id] || 0) + 1;
    }
    return counts;
  }

  _resolveCodeAgentPool(opts, personalConfig) {
    const pool = require('./codeagent-pool');
    const dataDir = getHubDataDir();
    const personal = pool.readCredentials(personalConfig.configDir);
    const accounts = pool.listAccounts(dataDir, { activeCounts: this.codeagentPoolActiveCounts(), personalAccountId: personal.accountId });
    let account;
    const bridge = codeAgentReadOnly(opts);
    const who = a => (bridge ? '号池里的一个号' : `号池账号 ${pool.label(a)}`);
    if (opts.codeagentPoolAccount) {
      account = accounts.find(a => a.id === opts.codeagentPoolAccount);
      if (!account) throw new Error('这个会话用的号池账号已移出号池，接不上原来的对话；请新建会话');
      if (account.state !== 'ready') throw new Error(`${who(account)} 需要号主重新登录，登录后再打开这个会话`);
    } else if (opts.codeagentPoolPick) {
      // 手动选择：用户在启动中心点名的号
      account = accounts.find(a => a.id === opts.codeagentPoolPick);
      if (!account) throw new Error('选的号池账号已不在号池里，请重新选择');
      if (account.state !== 'ready') throw new Error(`${who(account)} 需要号主重新登录，未启动会话`);
      if (account.sameAsPersonal || account.duplicateOf) throw new Error(`${who(account)} 和别的号重复，不能单独使用`);
    } else {
      if (!accounts.length) throw new Error('号池里还没有账号');
      account = pool.pickAccount(accounts, { model: opts.codeagentModelPick === true ? opts.model : '' });
      if (!account) throw new Error('号池里暂时没有可用的号（需要号主重新登录，或没有所选模型的权限），未启动会话');
    }
    const cwd = opts.cwd || process.env.USERPROFILE || process.env.HOME || '';
    const override = pool.projectCredentialsOverride(cwd);
    if (override) throw new Error(`工作目录里有 ${override}，CodeAgent 会优先用它登录，号池选的号不会生效；请换一个工作目录`);
    const routeModel = codeAgentRouteModel(opts);
    // 账号即模型（2026-10-19，开关见 core/codeagent-model-route.js routeSwitchEnabled，默认关）：不切号的默认模型；
    const routeSwitch = require('./codeagent-model-route').routeSwitchEnabled();
    if (routeModel && !routeSwitch && !opts.codeagentPoolAccount) {
      // 和号表同一口径：号自己写了、且在清单里的才算默认模型（pool.strictDefaultModel），不按清单猜。
      const current = pool.strictDefaultModel(pool.readSettingsModel(account.dir), account.models, { authoritative: !!account.modelsAuthoritative }).model;
      if (current.toLowerCase() !== routeModel.toLowerCase()) throw new Error(`${who(account)} 的默认模型是 ${current || '未知'}，不是 ${routeModel}；不改号的默认模型，未启动会话`);
    } else if (routeModel && routeSwitch) {
      if (!account.models.some(m => m.toLowerCase() === routeModel.toLowerCase())) throw new Error(`${who(account)} 没有 ${routeModel} 的权限，未启动会话`);
      const current = pool.effectiveModel(account.dir);
      if (current.toLowerCase() !== routeModel.toLowerCase() && account.activeSessions > 0) {
        throw new Error(`${who(account)} 正在用 ${current || '别的模型'} 跑会话，不能切到 ${routeModel}；等它们结束后再试`);
      }
    }
    const sync = pool.syncSharedConfig(personalConfig.configDir, account.dir, undefined, { routeModel: routeSwitch ? routeModel : '', routeSwitch,
      idle: !(routeSwitch && routeModel) && account.activeSessions === 0,
      onRouteRestore: ({ before, after, original, restored, reason }) => {
        const alias = require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: account.id }, dataDir).alias;
        if (restored) require('./codeagent-default-model-guard').recordChange(dataDir, { account: alias, before, after,
          source: 'route-marker-restore', extra: { note: '账号即模型：按 hub-route-model.json 记下的原值写回一次并删除记录' } }, { persist: false });
        // 不满足写回条件：只删了记录，记一行原因（原值为空 / 号的 model 切过之后又被改过 / 原值不在权限清单里）
        else require('./codeagent-models').appendModelLog(dataDir, { event: 'route-marker-drop', account: alias.replace(/\s+/g, ''), model: before || '(空)', original: original || '(空)', reason });
      } });
    if (sync.errors.length) console.warn(`[codeagent-pool] ${account.id} 同步配置：${sync.errors.join('；')}`);
    // 记一行，直查和模型日志里能看出「这个号什么时候被改对过」，不再靠 /model 菜单兜。
    if (sync.modelFix) {
      const alias = require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: account.id }, dataDir).alias.replace(/\s+/g, '');
      require('./codeagent-models').appendModelLog(dataDir, { event: 'pool-model-fix', account: alias, before: sync.modelFix.from, after: sync.modelFix.to,
        note: '号写的默认模型不在权限清单里，启动前改成清单里的模型' });
    }
    if (typeof this.deployCodeAgentHooks === 'function') {
      try { this.deployCodeAgentHooks(account.dir); } catch (error) { console.warn(`[codeagent-pool] ${account.id} hook：${error.message}`); }
    }
    if (!opts.codeagentPoolAccount) pool.markAssigned(dataDir, account.id);
    const switched = !routeModel && fs.existsSync(path.join(account.dir, pool.ROUTE_MARKER));
    // model：这次启动号目录里定下的模型（syncSharedConfig 算出），新会话第一轮回答前拿它作显示名（预计模型）。
    return { account, label: pool.label(account), launchModel: switched ? sync.model || '' : '', model: sync.model || '' };
  }

  _createSession(kind = 'powershell', opts = {}) {
    if (this._isShuttingDown || this.restartPending) {
      throw new Error('Hub is shutting down; refusing to create a new PTY');
    }
    let antigravityProfile = null;
    if (kind === 'gemini' || kind === 'gemini-resume') {
      const profileTools = require('./antigravity-subscription-profiles');
      const cleanPurpose = require('./session-scenes').isCleanPurpose(opts);
      // Resolve account ownership before writing members replace HOME for their
      // clean context. The primary keyring supports that old path; file accounts
      // do not have an independent auth path and must not silently borrow it.
      const accountOpts = cleanPurpose ? {...opts, transcriptPath:undefined, resumeTranscriptPath:undefined} : opts;
      antigravityProfile = profileTools.profileForSession(accountOpts, getConfig(), process.env);
      if (cleanPurpose && antigravityProfile.id !== 'default')
        throw new Error('Antigravity 独立账号暂不支持写作等专用上下文；请使用我的账号，普通会话可选此账号');
      opts = {...opts, antigravityProfile:antigravityProfile.id, antigravityProfileLabel:antigravityProfile.label,
        antigravityProfileHome:antigravityProfile.home};
    }
    // 会话场景（core/session-scenes.js）：非编程场景换上场景自己的系统提示，关掉编程助手的上下文。
    // 新建、恢复、重启都会走到这里，按 purpose（scene-<id>）或独立 scene 字段重新拼。
    opts = require('./session-scenes').applySceneLaunch(kind, opts, { dataDir: getHubDataDir(), hub: { port: this.hookPort, token: this.hookToken } });
    // 「规则」页的通用规则：Claude 在启动时写进系统提示。随消息粘贴进去会被 CLI 包成
    // <pasted_content> 并标注「未必是用户本人写的」，约束力打折扣（2026-10-12 真实 Haiku 实测）。
    // 已带其他系统提示文件的会话（DeepSeek 记忆等）不改，仍随第一条消息送。
    const hubRulesSystem = (kind === 'claude' || kind === 'claude-resume' || isCodeAgentKind(kind) || deepseekClaude.isDeepSeekClaudeKind(kind)) ? this.hubRulesSystemPrompt(opts) : null;
    if (hubRulesSystem) opts = { ...opts, appendSystemPromptFile: hubRulesSystem.file };
    else if (this.memoryService?.hubRules?.isSystemPromptFile(opts.appendSystemPromptFile)) opts = { ...opts, appendSystemPromptFile: undefined };
    const id = opts.id || uuid();
    const freshLaunch = require('./session-history-state').isFreshLaunch(kind, opts);
    const isAcp = isAcpKind(kind);
    const isDshCli = kind.replace(/-resume$/, '') === 'deepseek-acp';
    const isProviderCli = isDshCli || (['qwen','glm'].includes(kind.replace(/-resume$/, '')) && require('./agent-runtime-mode').agentRuntimeMode() !== 'native');
    const isClaude = kind === 'claude' || kind === 'claude-resume';
    const isGemini = kind === 'gemini' || kind === 'gemini-resume';
    // Antigravity 失效模型（已下线 / MODEL_PLACEHOLDER_* / 本机 agy 清单里没有）：启动时静默回落 Hub 默认档，
    // 状态行提示一次（2026-12-02 问题清单 #14），不让会话一开口就报「unknown model key」。
    let agyModelNotice = null;
    if (isGemini && opts.model) {
      const fallback = require('./agy-error-recovery').launchModelFallback(opts.model);
      if (fallback) { opts = { ...opts, model: fallback.model }; agyModelNotice = fallback.notice; }
    }
    const isDeepSeek = kind === 'deepseek' || kind === 'deepseek-resume';
    // New DeepSeek sessions use Codex. Persisted pre-migration sessions carry a
    // Claude ccSessionId and opt into this compatibility runtime so their history
    // remains resumable instead of being silently discarded.
    const isDeepSeekLegacy = isDeepSeek && !!opts.deepseekLegacyClaude;
    // 2026-10-11 起新建的 DeepSeek 会话：PTY 里的 Claude Code，接入方式 Token Plan / 官方 API。
    const isDeepSeekClaude = deepseekClaude.isDeepSeekClaudeKind(kind);
    let deepseekClaudeLaunch = null;
    const isCodex = kind === 'codex' || kind === 'codex-resume';
    const isCodeAgent = isCodeAgentKind(kind);
    // Claude / Codex 默认跑 PTY 里的真实 CLI；原生后端只在回退开关打开时使用。
    const webRoute = isCodex && require('./chatgpt-web-models').chatgptWebRoute(opts.model);
    const channelPlan = this._channelPlan(kind, opts, freshLaunch, { webRoute });
    const nativeAgentRuntime = channelPlan.runtime === 'structured' ? (isClaude || isCodex)
      : channelPlan.runtime === 'pty' ? false : require('./agent-runtime-mode').usesNativeAgentRuntime(kind);
    const agyStructuredFactory = isGemini && channelPlan.runtime === 'structured'
      ? require('./channel/registry').structuredFactory(kind) : null;
    if (isGemini && channelPlan.runtime === 'structured' && !agyStructuredFactory) {
      channelPlan.runtime = 'pty';
      channelPlan.reason = 'Antigravity 结构化通道尚未就绪，先用终端';
    }
    const isAgyStructured = !!agyStructuredFactory;
    const isNativeCodex = isCodex && nativeAgentRuntime;
    const isPtyAgent = isProviderCli || isCodeAgent || isDeepSeekClaude || (isGemini && !isAgyStructured) || ((isClaude || isCodex) && !nativeAgentRuntime) || (isDeepSeek && !isDeepSeekLegacy);
    const followsGlobalAccount = isCodex && !webRoute && !isCodexApiBackend(getConfigValues());
    let globalAccount = null;
    let codexExitEnv = null;
    if (followsGlobalAccount) {
      const accounts=require('./codex-global-account');
      const launch = accounts.prepareLaunch(opts,accounts.currentConfig());
      clearSessionManagerConfigCache();
      opts = launch.opts;
      globalAccount = launch.account;
      codexExitEnv = require('./codex-exit-network').checkedEnvironmentSync(globalAccount);
    }
    if (webRoute) {
      require('./chatgpt-web-integration').requireWebTools(opts.model);
      if (opts.effort && opts.effort !== webRoute.effort) throw new Error('ChatGPT 模型与思考档不匹配');
      opts = { ...opts, effort: webRoute.effort, codexSpeedTier: 'inherit' };
    }
    if (isCodex) {
      if (opts.model && !isCodexConversationModelId(opts.model)) throw new Error('Codex 模型名称无效，未替换成默认模型');
      if (opts.effort && !CODEX_EFFORT_LEVELS.has(opts.effort)) throw new Error('Codex 思考档无效，未降低精度');
      if (opts.mcpProfile && !CODEX_MCP_PROFILES.has(opts.mcpProfile)) throw new Error('Codex MCP 配置档无效');
      if (opts.codexSpeedTier && !CODEX_SPEED_TIERS.has(opts.codexSpeedTier)) throw new Error('Codex 服务通道无效');
      if (opts.contextMax != null && !normalizeCodexContextWindow(opts.contextMax)) throw new Error('Codex 上下文配置无效');
      const nativeConfig=getConfigValues();
      if(!webRoute && nativeConfig.CODEX_BACKEND==='api' && !nativeConfig.CODEX_API_KEY) throw new Error('Codex API 账号未配置密钥，未切换到订阅账号');
      if(!webRoute && opts.codexProfile && resolveCodexSubscriptionProfile(nativeConfig,opts.codexProfile).id!==opts.codexProfile) throw new Error('Codex 账号配置不存在，未切换到默认账号');
    }
    if ((isCodex || isClaude || isCodeAgent || isDeepSeekLegacy || isDeepSeekClaude || isGemini) && this.sessions.has(id)
        && !this.sessions.get(id).channelDetached) throw new Error('该 Hub 会话仍然存在，请返回原会话；不能重复接管');
    if (isCodex && opts.codexSid && opts.useResume) {
      for (const live of this.sessions.values()) {
        if (live.info?.codexSid === opts.codexSid && live.info.status !== 'dormant' && !live.channelDetached) {
          throw new Error('该 Codex 原生会话仍在另一个窗口中，请等待原会话关闭后恢复');
        }
      }
    }
    if (isGemini && opts.geminiChatId && opts.useResume) {
      const targetHome = String(antigravityProfile?.home || opts.antigravityProfileHome || '').toLowerCase();
      for (const live of this.sessions.values()) {
        if (live.info?.geminiChatId === opts.geminiChatId && live.info.status !== 'dormant' && !live.channelDetached
            && String(live.info.antigravityProfileHome || '').toLowerCase() === targetHome) {
          throw new Error('该 Antigravity 原生会话仍在另一个窗口中，请等待原会话关闭后恢复');
        }
      }
    }
    const isCodexRuntime = isCodex || (isDeepSeek && !isDeepSeekLegacy);
    const isKimi = isKimiCliKind(kind);
    const isAgent = isClaude || isGemini || isCodexRuntime || isDeepSeekLegacy || isDeepSeekClaude || isKimi || isAcp || isCodeAgent;
    let title;
    if (opts.title) title = opts.title;
    else if (isAcp) title = ACP_LABELS[kind.replace(/-resume$/, '')];
    else if (kind === 'claude') title = `Claude ${++this.claudeCounter}`;
    else if (kind === 'claude-resume') title = `Claude Resume ${++this.resumeCounter}`;
    else if (kind === 'gemini') { this.geminiCounter = (this.geminiCounter || 0) + 1; title = `Antigravity ${this.geminiCounter}`; }
    else if (webRoute) { this.codexCounter = (this.codexCounter || 0) + 1; title = `${webRoute.label} ${this.codexCounter}`; }
    else if (kind === 'codex') { this.codexCounter = (this.codexCounter || 0) + 1; title = `Codex ${this.codexCounter}`; }
    else if (kind === 'deepseek' || kind === 'deepseek-claude') { this.deepseekCounter = (this.deepseekCounter || 0) + 1; title = `DeepSeek ${this.deepseekCounter}`; }
    else if (kind === 'kimi') { this.kimiCounter = (this.kimiCounter || 0) + 1; title = `Kimi ${this.kimiCounter}`; }
    else if (kind === 'codeagent') { this.codeagentCounter = (this.codeagentCounter || 0) + 1; title = `CodeAgent ${this.codeagentCounter}`; }
    else if (kind === 'gemini-resume') title = `Antigravity Resume ${++this.resumeCounter}`;
    else if (kind === 'codex-resume') title = `Codex Resume ${++this.resumeCounter}`;
    else if (kind === 'deepseek-resume' || kind === 'deepseek-claude-resume') title = `DeepSeek Resume ${++this.resumeCounter}`;
    else if (kind === 'kimi-resume') title = `Kimi Resume ${++this.resumeCounter}`;
    else if (kind === 'codeagent-resume') title = `CodeAgent Resume ${++this.resumeCounter}`;
    else title = `PowerShell ${++this.psCounter}`;

    const sessionEnv = { ...process.env };
    // Handoff environment is local to this spawn. Merge before stripping
    // parent-session markers and before recomputing the account namespace.
    for (const [key, value] of Object.entries(opts.channelLaunchEnv || {})) {
      const prior=process.platform==='win32' ? Object.keys(sessionEnv).find(k=>k.toLowerCase()===key.toLowerCase()) : null;
      sessionEnv[prior || key]=value;
    }
    delete sessionEnv.CLAUDE_HUB_CLAUDE_PROFILE;
    delete sessionEnv.CLAUDE_HUB_CLAUDE_SCOPE;
    // 上一层 Hub 会话的账号运行目录（2026-11-30 实测）：Hub 若从某个受管 Claude 会话里被拉起，继承的
    // CLAUDE_SECURESTORAGE_CONFIG_DIR 会让本 Hub 的非受管会话全用那个会话的登录凭据，两个号的会话实际跑在同一个号上、
    // 额度也记串。受管会话由 applyRuntimeEnv 重新设置，其余会话按 CLAUDE_CONFIG_DIR 读自己账号的凭据。
    delete sessionEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR;
    delete sessionEnv.CLAUDE_HUB_ACCOUNT_STATE;
    // Hub 自己的进程环境里若带着（例如从某个会话里启动了测试 Hub），不能原样传给每个新会话，否则新会话会顶着别人的身份（2026-10-20）。
    for (const key of Object.keys(sessionEnv)) if (/^HUB_BRIDGE_/i.test(key)) delete sessionEnv[key];
    // Claude Code 父会话的进程标记（2026-11-27 事故）：Hub 若是从某个 Claude 会话的进程树里被拉起的，带着
    // CLAUDE_CODE_CHILD_SESSION 起的 Claude 会话会提示「Transcript saving is off」、不写对话记录，卡片随之不再更新。
    // 这些标记只属于启动 Hub 的那个 Claude 进程，任何会话都不该继承；用户自己设的 CLAUDE_CODE_* 选项不在此列。
    for (const key of PARENT_CLAUDE_MARKERS) delete sessionEnv[key];
    applyInteractiveTerminalEnv(sessionEnv, { truecolor: isPtyAgent && (isClaude || isDeepSeekClaude || isCodexRuntime || isCodeAgent || isGemini) });
    // 自动派活的 CodeAgent 会话：给 ask-gate hook 的标记（拒绝提问工具，core/auto-dispatch-rules.js）；其余会话去掉继承来的标记。
    require('./auto-dispatch-rules').applySessionEnv(sessionEnv, isCodeAgent ? opts.purpose : null);
    // 成员工具权限轻量版（main/team/member-guard.js）：只有组队成员带这个标记，hook 才去问 Hub；
    if (this._isGuardedMember(id, opts)) sessionEnv.AI_HUB_MEMBER_GUARD = '1'; else delete sessionEnv.AI_HUB_MEMBER_GUARD;
    // 运行中才入队的会话（hub 子会话、手动挂的成员）靠 Hub 写的标记文件生效：每个会话都带上目录。
    sessionEnv.AI_HUB_MEMBER_GUARD_DIR = require('./member-guard-rules').memberFlagDir(getHubDataDir()).replace(/\\/g, '/');
    let codexProfile = null;
    let codeagentConfig = isCodeAgent ? require('./codeagent-config').resolveCodeAgentConfig(process.env) : null;
    // 自动会话的模型由号定（2026-10-19 账号即模型）：调用方带来的模型名和选型标记一律不认，挑号也不按它；选哪个模型见下方。
    if (isCodeAgent && codeAgentReadOnly(opts)) opts = { ...opts, model: undefined, codeagentModelPick: false, codeagentAccountModel: undefined };
    // 号池（core/codeagent-pool.js）：新建时挑一个号，恢复/分支时回到原来那个号；换的只是配置目录。
    let codeagentPool = null;
    if (isCodeAgent && (opts.codeagentAccount === 'pool' || opts.codeagentPoolAccount)) {
      codeagentPool = this._resolveCodeAgentPool(opts, codeagentConfig);
      codeagentConfig = { ...codeagentConfig, configDir: codeagentPool.account.dir };
    } else if (isCodeAgent && codeAgentRouteModel(opts) && freshLaunch) {
      // 个人账号不切默认模型（号主自己日常用的配置）：此刻的默认就是指定模型才开，否则明确报错，不静默换模型。
      // 恢复的会话不核对：按个人账号此刻的默认模型照常起，不「选回」当初的模型（2026-10-19 账号即模型）。
      const routeModel = codeAgentRouteModel(opts);
      const personal = require('./codeagent-model-route').personalAccount({ dataDir: getHubDataDir(), personalDir: codeagentConfig.configDir });
      if (!personal) throw new Error('个人账号没有有效的登录，未启动会话');
      if (!personal.models.some(m => m.toLowerCase() === routeModel.toLowerCase())) throw new Error(`个人账号没有 ${routeModel} 的权限，未启动会话`);
      if (String(personal.defaultModel).toLowerCase() !== routeModel.toLowerCase()) {
        throw new Error(`个人账号此刻的默认模型是 ${personal.defaultModel || '未知'}，不改个人账号的默认模型；${routeModel} 请用号池里有它权限的号`);
      }
    }
    // 选中这个号该用的模型（指定的模型 → 号池号同步定下的模型 → 个人账号纠正后的默认模型），第一条消息等选完再发。
    if (isCodeAgent && codeAgentReadOnly(opts)) {
      // 个人账号一律选它纠正后的默认模型：新开时它就是指定模型（上面已核对），恢复时按此刻的默认照常起，不选回当初的模型。
      const pool = require('./codeagent-pool');
      const target = codeagentPool ? codeAgentRouteModel(opts) || codeagentPool.model
          || pool.strictDefaultModel(pool.readSettingsModel(codeagentPool.account.dir), codeagentPool.account.models, { authoritative: !!codeagentPool.account.modelsAuthoritative }).model || ''
        : codeAgentExpectedModel({}, { configDir: codeagentConfig.configDir, single: true });
      // 恢复的会话上一轮就是目标模型作答、这个号连续 3 次没选成（4 小时熔断）。见 core/codeagent-auto-pick.js。
      let skip = null;
      try {
        skip = require('./codeagent-auto-pick').skipReason({ dataDir: getHubDataDir(), account: codeagentPool ? codeagentPool.account.id : 'personal',
          isPool: !!codeagentPool, target, freshLaunch, actualModel: opts.codeagentActualModel || '' });
      } catch (error) { console.warn('[codeagent] 自动选模型的跳过判断出错，照常选：' + error.message); }
      if (skip) {
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8),
          account: require('./codeagent-default-model-guard').accountOf({ codeagentPoolAccount: codeagentPool ? codeagentPool.account.id : undefined }, getHubDataDir()).alias.replace(/\s+/g, ''), purpose: opts.purpose, model: target, reason: skip.reason, note: skip.note }); } catch { /* 只是日志 */ }
        console.log(`[codeagent] ${String(id).slice(0, 8)} 不开模型菜单（${skip.reason}）：${skip.note}`);
      }
      opts = skip ? { ...opts, model: undefined, codeagentModelPick: false, codeagentAccountModel: undefined }
        : { ...opts, model: target || undefined, codeagentModelPick: !!target, codeagentAccountModel: target || undefined };
    }
    // 手动 /model 之后才回来）：启动中心给 codeagent 收起了模型下拉，不带 --model、也不开菜单，CLI 就按自己 settings.json 里写的模型起——
    // 于是每次新建都撞一遍同一个错。这里沿用自动会话那把尺（个人账号同一把 personalDefaultModel + single）：
    // 只在「配置里的值定不下权限内的模型（personalDefaultModel 不传 single 读出来是空），而权限清单能说出唯一一个模型」时替它选一次；
    // 其余一律不猜、保持原样（清单未知、清单有多个模型、配置写的值本来就在清单里或能归进清单——GLM-5.2-WX 这种分档名也算，
    // 那四种能确定的情形都轮不到这里）。选之前先看这个号的熔断，跳过了在模型日志里写清楚原因。
    // 号池号的手动会话不走这里：启动前 syncSharedConfig 已按号写好自己的模型（_resolveCodeAgentPool），没有这个问题。
    if (isCodeAgent && freshLaunch && !codeAgentReadOnly(opts) && !codeagentPool) {
      const route = require('./codeagent-model-route');
      const readPersonal = single => {
        try { return route.personalModels({ dataDir: getHubDataDir(), personalDir: codeagentConfig.configDir, single }); }
        catch (error) { console.warn('[codeagent] 手动会话核对模型权限读不到清单，保持原样：' + error.message); return null; }
      };
      const known = readPersonal(false);
      const target = known && !known.defaultModel ? readPersonal(true)?.defaultModel || '' : '';
      if (target) {
        let skip = null;
        try {
          skip = require('./codeagent-auto-pick').skipReason({ dataDir: getHubDataDir(), account: 'personal', isPool: false, target, freshLaunch, actualModel: opts.codeagentActualModel || '' });
        } catch (error) { console.warn('[codeagent] 手动会话的选模型跳过判断出错，照常选：' + error.message); }
        try {
          require('./codeagent-models').appendModelLog(getHubDataDir(), skip
            ? { event: 'pick-skipped', session: String(id).slice(0, 8), account: '个人', model: target, reason: skip.reason, note: skip.note }
            : { event: 'launch-model', session: String(id).slice(0, 8), account: '个人', written: known.written || '(空)', use: target, reason: 'off-permission',
                note: '手动新建的会话：配置里写的模型不在这个号的权限清单里（清单权威且只有这一个模型），启动时在菜单里改选清单里那个' });
        } catch { /* 只是日志 */ }
        if (skip) console.log(`[codeagent] ${String(id).slice(0, 8)} 手动会话不开模型菜单（${skip.reason}）：${skip.note}`);
        opts = skip ? opts : { ...opts, model: target, codeagentModelPick: true, codeagentAccountModel: target };
      }
    }
    // 启动后打开 /model 选菜单里的第一个（core/codeagent-model-picker.js FIRST_MENU_MODEL），个人号和号池号都一样。
    // 明确选了模型、上面已按权限清单定了模型的，照原来的走；恢复、分支、自动会话不动。
    // 这个号连续选模型没成功（熔断中，core/codeagent-auto-pick.js）就不开菜单，免得每个新会话都卡在同一个菜单上。
    let codeagentPickFirst = isCodeAgent && freshLaunch && !codeAgentReadOnly(opts) && !shouldPickCodeAgentModel(opts);
    let codeagentPickTarget = require('./codeagent-model-picker').FIRST_MENU_MODEL;
    if (codeagentPickFirst) {
      try {
        const launchModel = require('./codeagent-launch-model');
        const known = codeagentPool
          ? { models: codeagentPool.account.models || [], authoritative: !!codeagentPool.account.modelsAuthoritative }
          : require('./codeagent-pool').accountModels(codeagentConfig.configDir, undefined, require('./codeagent-pool').personalModelsFile(getHubDataDir()));
        // CodeAgent 这次启动会用的模型：号池号是启动前同步定下的，个人号是它配置目录里记着的。
        const current = (codeagentPool && codeagentPool.model) || require('./codeagent-pool').readSettingsModel(codeagentConfig.configDir);
        const last = launchModel.lastEntry(getHubDataDir(), codeagentPool ? codeagentPool.account.id : 'personal');
        let settingsAt = 0;
        try { settingsAt = fs.statSync(path.join(codeagentConfig.configDir, 'settings.json')).mtimeMs; } catch { settingsAt = 0; }
        const choice = launchModel.chooseLaunchModel({ models: known.models, authoritative: known.authoritative, current, currentNewer: settingsAt > last.at,
          last: last.model, first: codeagentPickTarget });
        if (!choice.open) {
          codeagentPickFirst = false;
          const note = choice.reason === 'cli-remembered' ? `CodeAgent 记着的默认模型 ${choice.model} 在这个号的清单里，新会话直接用它，不开模型菜单` : '这个号只有一个模型，新会话不开模型菜单';
          try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人', model: choice.model, reason: choice.reason, note }); } catch { /* 只是日志 */ }
        } else codeagentPickTarget = choice.model;
      } catch (error) { console.warn('[codeagent] 新会话选模型判断出错，照旧选菜单第一个：' + error.message); }
    }
    if (codeagentPickFirst) {
      const first = codeagentPickTarget;
      let skip = null;
      try {
        skip = require('./codeagent-auto-pick').skipReason({ dataDir: getHubDataDir(), account: codeagentPool ? codeagentPool.account.id : 'personal', isPool: !!codeagentPool, target: first, freshLaunch });
      } catch (error) { console.warn('[codeagent] 选菜单第一个的跳过判断出错，照常选：' + error.message); }
      if (skip) {
        codeagentPickFirst = false;
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人', model: first, reason: skip.reason, note: skip.note }); } catch { /* 只是日志 */ }
      }
    }

    if (isClaude) {
      const cv = getConfigValues();
      applyClaudeSessionEnv(sessionEnv, cv);
      // Attribution + auth for the Stop/UserPromptSubmit hook script (both modes)
      this._applyHubSessionEnv(sessionEnv, id);
      // 软压缩：用户目录的提醒钩子看到它，才让 AI 在断点结束本轮留标记（main/soft-compact-controller.js 只管 PTY）。
      if (require('./agent-runtime-mode').agentRuntimeMode() !== 'native') sessionEnv.CLAUDE_HUB_SOFT_COMPACT = '1';
      // Propagate data-dir override so the statusline script writes its cache
      // into the isolated test dir instead of the production ~/.ai-hub-community.
      if (process.env.CLAUDE_HUB_DATA_DIR) {
        sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
      }
    } else if (isCodeAgent) {
      // 配置目录（相当于 CLAUDE_CONFIG_DIR）显式交给 CLI；证书与代理由它自己的 .bat 包装处理，这里不动代理。
      sessionEnv[codeagentConfig.configDirEnv] = codeagentConfig.configDir;
      for (const key of Object.keys(sessionEnv)) {
        if (/^CODEAGENT_HUB_/.test(key) || key === 'CODEAGENT3_LAUNCHER_PID') delete sessionEnv[key];
      }
      this._applyHubSessionEnv(sessionEnv, id);
      if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
      // 它的界面框架（opentui）只看 WT_SESSION 是否非空来判断「推荐终端」，空就一直挂一条
      // 只给 Code Agent，其他 CLI 可能据此假设 Windows Terminal 的专有能力。
      if (process.platform === 'win32' && !sessionEnv.WT_SESSION) sessionEnv.WT_SESSION = 'ai-hub';
    } else if (isDeepSeekClaude) {
      // 接入方式缺 Key 时这里直接报错，不静默换另一条；配置目录里有 Claude 登录信息也拒绝启动。
      // 唯一的例外与 DeepSeek 旧 Harness 一致（core/token-plan-fallback.js）：选了 Token Plan、本月额度
      // 已用完、且配了 DeepSeek API Key 时，这次启动改走官方 API，并在界面上明说；额度重置后下一条消息切回。
      const requestedRoute = deepseekClaude.normalizeRoute(opts.deepseekRoute) || deepseekClaude.DEFAULT_ROUTE;
      if (opts.deepseekRoute && !deepseekClaude.normalizeRoute(opts.deepseekRoute)) throw new Error('DeepSeek 接入方式无效，未启动会话');
      const planRoute = requestedRoute === 'tokenplan'
        ? require('./token-plan-fallback').resolveRoute({ config: getConfig(), dataDir: getHubDataDir(), kind })
        : null;
      const activeRoute = planRoute && planRoute.route === 'deepseek' ? 'api' : requestedRoute;
      deepseekClaudeLaunch = deepseekClaude.applyLaunchEnv(sessionEnv, {
        route: activeRoute, model: opts.model, config: getConfig(), baseEnv: process.env,
      });
      deepseekClaudeLaunch.requestedRoute = requestedRoute;
      if (activeRoute !== requestedRoute) {
        deepseekClaudeLaunch.notice = require('./token-plan-fallback').deepseekRouteNotice(
          deepseekClaude.displayName(opts.model, 'api'), getHubDataDir());
      } else if (planRoute && planRoute.waitForReset) {
        deepseekClaudeLaunch.notice = require('./token-plan-fallback').waitNotice(getHubDataDir(), { missingKey: planRoute.missingKey });
      }
      this._applyHubSessionEnv(sessionEnv, id);
      if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
    } else if (isDeepSeekLegacy) {
      const cv = getConfigValues();
      clearProxyEnv(sessionEnv);
      sessionEnv.ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
      sessionEnv.ANTHROPIC_AUTH_TOKEN = cv.DEEPSEEK_API_KEY;
      delete sessionEnv.ANTHROPIC_API_KEY;
      delete sessionEnv.ANTHROPIC_API_BASE_URL;
      sessionEnv.CLAUDE_CONFIG_DIR = path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.claude-deepseek');
      this._applyHubSessionEnv(sessionEnv, id);
      if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
    } else if (webRoute) {
      clearProxyEnv(sessionEnv);
      const isolation = require('./chatgpt-isolation').isolatedPaths();
      sessionEnv.CODEX_HOME = isolation.codexHome;
      sessionEnv.CODEX_CHATGPT_WEB_HOME = isolation.runtime;
      delete sessionEnv.OPENAI_BASE_URL;
      delete sessionEnv.OPENAI_API_KEY;
      delete sessionEnv.CODEX_API_KEY;
    } else if (isGemini || isCodex) {
      const cv = getConfigValues();
      if (isCodex && isCodexApiBackend(cv)) {
          // Codex API 模式必须直连，否则代理 60s idle 切长任务
        clearProxyEnv(sessionEnv);
        sessionEnv.CODEX_HOME = getCodexApiHome();
      } else {
        if (isCodex) {
          if (opts.meetingId && !opts.codexProfile) {
            // 群聊 Codex 统一用默认 ~/.codex/，记忆汇合到一处方便管理
            // 跟 Hub 直开 Codex 共享 1.9MB 历史记忆库
            delete sessionEnv.CODEX_HOME;
          } else {
            // 非群聊（Hub 直开 Codex）保留原有 profile 逻辑
            codexProfile = resolveCodexSubscriptionProfile(cv, opts.codexProfile);
            if (codexProfile.home) {
              sessionEnv.CODEX_HOME = codexProfile.home;
            } else {
              delete sessionEnv.CODEX_HOME;
            }
          }
        }
        // Gemini 走 google.com / Codex 订阅走 openai.com，需走代理过 GFW
        applyProxyEnv(sessionEnv, cv.CLAUDE_PROXY);
      }
      // Antigravity 会话也带 Hub 会话身份：组队成员要在终端里调 hub-team 汇报、交付（2026-11-22，赛马参赛者进侧栏）。
      // 只加 CLAUDE_HUB_* 变量；Antigravity 自己的 hook 仍按 installHooks 写入的会话编号回报。
      if (isGemini) this._applyHubSessionEnv(sessionEnv, id);
    } else if (isDeepSeek) {
      const cv = getConfigValues();
      // V4.1 Flash / V4 Pro 的 Responses API 国内直连。Key 只走 env_key，不落进
      // config.toml / auth.json；CODEX_HOME 在拿到真实 cwd 后再生成。
      clearProxyEnv(sessionEnv);
      sessionEnv.DEEPSEEK_API_KEY = cv.DEEPSEEK_API_KEY;
      delete sessionEnv.ANTHROPIC_API_KEY;
      delete sessionEnv.ANTHROPIC_API_BASE_URL;
      delete sessionEnv.ANTHROPIC_BASE_URL;
      delete sessionEnv.ANTHROPIC_AUTH_TOKEN;
      delete sessionEnv.CLAUDE_CONFIG_DIR;
    } else if (isKimi) {
      // Kimi Code 会员登录与会话目录由官方 CLI 管理；国内端点默认直连，
      // 避免继承 Hub 的 Gemini/Codex 海外代理后让长流式请求被中途切断。
      clearProxyEnv(sessionEnv);
    }

    // Merge extra env vars (used by TeamSessionManager for MCP config etc.)
    if (opts.extraEnv) {
      Object.assign(sessionEnv, opts.extraEnv);
    }
    if (antigravityProfile) {
      const accountEnv = require('./antigravity-subscription-profiles').applyProfileEnv(sessionEnv, antigravityProfile);
      for (const key of Object.keys(sessionEnv)) if (!Object.hasOwn(accountEnv, key)) delete sessionEnv[key];
      Object.assign(sessionEnv, accountEnv);
    }

    let claudeProfile = null;
    if (isClaude && getConfig().claudeBackend !== 'api') {
      const profileTools = require('./claude-subscription-profiles');
      // 这台电脑还没有任何 Claude 账号登录过、用的是默认账号：按普通 Claude 启动，让 CLI 自己走登录流程（自动换号此时无号可换）
      // （2026-10-28：新装用户的第一个会话在准备独立运行目录时就报「Claude 登录或配置文件无法读取」，建不出来）。专用账号、自动换号照旧。
      const defaultNeverLoggedIn = profileTools.firstLoginExempt(opts, getConfig());
      // macOS 不建换号运行目录（accountRuntimeSupported）：已有运行目录（opts.claudeRuntimeHome）仍按原路径打开。
      const managedAccount = !defaultNeverLoggedIn
        && ((require('./claude-account-runtime').accountRuntimeSupported()
          && (opts.claudeAutoSwitch === true || opts.claudeAccountSwitchable === true))
          || !!opts.claudeRuntimeHome);
      // 拦截只留给旧的全局原生模式（runtime.agent=native）。
      const legacyNativeMode = !channelPlan.primary && require('./agent-runtime-mode').agentRuntimeMode() !== 'pty';
      if (managedAccount && legacyNativeMode) {
        throw new Error('Claude 自动换号会话需要原生 PTY 模式，未切换后端');
      }
      claudeProfile = profileTools.profileForSession(managedAccount && opts.claudeRuntimeHome
        ? { ...opts, claudeProfile: opts.claudeContextProfile, claudeConfigDir: undefined } : opts, getConfig());
      if (claudeProfile.configDir) sessionEnv.CLAUDE_CONFIG_DIR = claudeProfile.home;
      else delete sessionEnv.CLAUDE_CONFIG_DIR;
      let runtimeHome = claudeProfile.home;
      if (managedAccount) {
        // Acquire the source native identity before reading/copying its history.
        // Keep this claim in addition to the runtime-directory identity below.
        this._claimNativeOpenIdentity(id, kind, opts, { ...sessionEnv, CLAUDE_CONFIG_DIR: claudeProfile.home });
        const contextProfile = claudeProfile;
        const currentProfile = profileTools.resolveProfile(getConfig(), opts.claudeProfile || contextProfile.id);
        const runtimeStartedAt = Date.now();
        // 2026-12-03 轻量化：长期不用的会话运行目录可能被归档（core/claude-runtime-archive.js，原文留原地），恢复前先搬回；搬不回就停止启动。
        try { require('./claude-runtime-archive').restoreRuntime(require('./claude-account-runtime').runtimeHome(getHubDataDir(), id)); }
        catch (error) { throw new Error('会话运行目录从归档搬回失败，已停止启动：' + error.message); }
        const runtime = require('./claude-account-runtime').prepareRuntime({ root: getHubDataDir(), sessionId: id,
          profile: contextProfile, currentProfile, opts, cwd: opts.cwd || process.cwd(), env: sessionEnv });
        this.lastCreateStages = { runtimeMs: Date.now() - runtimeStartedAt };
        runtimeHome = runtime.home;
        claudeProfile = profileTools.resolveProfile(getConfig(), runtime.marker.profile);
        // The CLI must start with the device id of the account it is logged in as.
        require('./claude-account-runtime').ensureRuntimeIdentitySync(runtime.home, claudeProfile);
        require('./claude-account-runtime').applyRuntimeEnv(sessionEnv, runtime.home);
        opts = { ...opts, claudeContextProfile: contextProfile.id, claudeRuntimeHome: runtime.home,
          claudeAuthGeneration: runtime.marker.generation,
          // 默认开，只有明确关过（false）才不换。
          claudeAutoSwitch: opts.claudeAutoSwitch !== false };
      }
      // 独立账号目录也要有 Hub 的 hook 与额度上报 statusLine（2026-10-24：账号 2一直没装，额度和状态都收不到）。
      if ((managedAccount || claudeProfile.configDir) && typeof this.deployClaudeProfileHooks === 'function') {
        const hooksStartedAt = Date.now();
        try {
          this.deployClaudeProfileHooks(runtimeHome, { managed: managedAccount });
          this.lastCreateStages = { ...(managedAccount ? this.lastCreateStages : {}), hooksMs: Date.now() - hooksStartedAt };
        }
        catch (error) {
          if (managedAccount) throw new Error('自动换号所需的 Claude 状态 hook 部署失败：' + error.message);
          console.warn(`[claude-profile] ${claudeProfile.id} hook：${error.message}`);
        }
      }
      sessionEnv.CLAUDE_HUB_CLAUDE_PROFILE = claudeProfile.id;
      sessionEnv.CLAUDE_HUB_CLAUDE_SCOPE = require('./claude-subscription-profiles').usageScope(getConfig(),claudeProfile.id);
      require('./claude-subscription-profiles').applyNetworkEnv(sessionEnv,getConfig());
      let claudeNetworkEnv = require('./claude-account-network').environment(claudeProfile);
      if (claudeNetworkEnv && legacyNativeMode) {
        throw new Error('绑定专用出口的 Claude 账号需要原生 PTY 模式，已停止启动');
      }
      if (claudeNetworkEnv) {
        // 2026-10-26 红线：账号目录的 settings.json env 优先于继承的环境变量。不写死专线，
        // 任何不带 Hub 覆盖层启动的 Claude（Python 嵌套调用、手开终端）都会带着该账号从共享出口出去。
        // 写不进去就不启动。
        for (const home of new Set([claudeProfile.home, runtimeHome].filter(Boolean))) {
          try { require('./claude-account-network').pinSettingsEgress(home, claudeNetworkEnv); }
          catch (error) { throw new Error(`无法把 ${claudeProfile.label || claudeProfile.id} 的配置固定到专用出口，已停止启动：${error.message}`); }
        }
        // 2026-10-26：专用出口的代理与私有 CA 只给 Claude 本体；否则 git/gh/curl/pip 全部失败，Node 工具的杂流量也跑进账号专线。
        // 只影响命令行工具：准备失败时照常启动（Claude 本体仍走专线），不因它挡住会话。
        try {
          let normalEnv = {};
          try { normalEnv = require('./claude-subscription-profiles').sharedNetworkEnv(getConfig()); }
          catch (error) { console.warn('[claude-egress] 我的账号网络设置不可读，命令行工具不设代理：' + error.message); }
          const childEnvFile = require('./claude-account-network').prepareChildShellEnv({
            directory: path.join(getHubDataDir(), 'account-network-settings'), sessionId: id, strictEnv: claudeNetworkEnv, normalEnv });
          sessionEnv.CLAUDE_ENV_FILE = childEnvFile;
          claudeNetworkEnv = { ...claudeNetworkEnv, CLAUDE_ENV_FILE: childEnvFile };
        } catch (error) { console.warn('[claude-egress] 命令行工具环境未准备：' + error.message); }
      }
      // 2026-10-29 起可跨出口换号：从专线号换到共享号后，会话目录 settings.json 里还留着专线。
      // 不经 Hub 覆盖层启动的 Claude 会用共享号的登录走专线出去，所以启动前先改回共享出口；确定不了就不启动。
      if (!claudeNetworkEnv && managedAccount) {
        const tools = require('./claude-subscription-profiles'), config = getConfig();
        try {
          require('./claude-account-network').alignRuntimeEgress({ home: runtimeHome, profile: claudeProfile,
            profiles: tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => { try { return tools.resolveProfile(config, p.id); } catch { return p; } }),
            sharedEnv: tools.sharedNetworkEnv(config) });
        } catch (error) { throw new Error(`无法确认 ${claudeProfile.label || claudeProfile.id} 的网络出口，已停止启动：${error.message}`); }
      }
      // 共享出口账号（我的账号、账号 2）：把代理也写进 Hub 的 --settings 覆盖层。
      // 它的优先级高于项目里的 .claude/settings*.json，项目配置改不动这两个号的出口。
      let claudeSharedNetworkEnv = null;
      if (!claudeNetworkEnv) {
        const shared = require('./claude-subscription-profiles').sharedNetworkEnv(getConfig());
        if (shared.HTTPS_PROXY) claudeSharedNetworkEnv = Object.fromEntries(Object.entries(shared)
          .filter(([key]) => [...require('./claude-account-network').PROXY_KEYS, 'NO_PROXY', 'no_proxy'].includes(key)));
      }
      opts = {...opts, claudeProfile:claudeProfile.id, claudeConfigDir:runtimeHome, claudeNetworkEnv, claudeSharedNetworkEnv};
    }

    const accountLogin = kind === 'powershell' && opts[require('./account-login-terminal').AUTH_TERMINAL];
    // 负责人组队的界面验收（tests/e2e-team-lead-ui-cdp.js）用 PowerShell 当负责人 / 成员：只在隐藏窗口的隔离测试实例里给它们 Hub 会话身份。
    // 真实使用中不给 PowerShell 注入：用户在里面手动开的 Claude 会被钩子算到这个终端头上。
    if (kind === 'powershell' && !accountLogin && process.env.CLAUDE_HUB_E2E === '1') this._applyHubSessionEnv(sessionEnv, id);
    const shellArgs = accountLogin ? accountLogin.args : isAgent ? AGENT_SHELL_ARGS : [];
    // macOS：agent 壳是 `zsh -f`（对应 -NoProfile -NoLogo，不读 rc），终端会话用用户的登录 shell。
    const ptyShell = process.platform === 'win32'
      ? { file: windowsPowerShellPath(), args: shellArgs }
      : require('./platform-shell').resolvePtyShell({ agent: isAgent, env: sessionEnv });
    if (accountLogin) {
      // Replace, not merge: a subscription login must never inherit another account or API key.
      for (const key of Object.keys(sessionEnv)) delete sessionEnv[key];
      Object.assign(sessionEnv, accountLogin.env);
    }
    // cwd fallback order: opts.cwd (if exists) -> user home. We stat-check to
    // avoid node-pty failing if the stored cwd was later deleted/moved.
    //
    // 悄悄落回 Home 起 PTY——UI 零提示、session 记录还显示旧路径，于是「规则没注入 / 记忆
    // 是空的 / 产物写错地方」在 Home 这个聚合根上同时发生，而现场没有任何线索指向 cwd。
    // fallback 本身要保留（否则 node-pty 直接抛错更难用），但必须留痕：日志 + 会话上标记，
    // 让 UI 能把「这个会话已回落到 Home」显示出来。
    let spawnCwd = opts.cwd;
    // dormant 会话若上一轮已经回落，后续 resume 的 cwd=Home 本身是有效目录，必须把
    // 原始失败路径继续带着，否则警告会在第二次唤醒时凭空消失。
    let cwdFellBack = opts.cwdFellBackFrom ? String(opts.cwdFellBackFrom) : null;
    if (spawnCwd) {
      try {
        if (!fs.statSync(spawnCwd).isDirectory()) throw new Error('cwd is not a directory');
      } catch {
        cwdFellBack = spawnCwd;
        spawnCwd = null;
      }
    }
    if (!spawnCwd) {
      spawnCwd = process.env.USERPROFILE || process.env.HOME || '.';
      if (cwdFellBack) {
        console.warn(`[cwd] 会话 ${id} 的 cwd 已失效，回落到 ${spawnCwd}：${cwdFellBack}`);
      }
    }

    if (isCodex && cwdFellBack) throw new Error('Codex 工作目录不存在，未启动：' + cwdFellBack);

    // Claude 与旧 DeepSeek-Claude 的入口从这里把 cwd 的
    // memory 桶链到规范记忆库，否则每个 _scratch\inbox-* 都是零记忆开局。
    // 不能让 Codex / Kimi / PowerShell 的启动顺带迁移 Claude 的记忆目录：这段逻辑现在
    // 可能合并真实目录并换 junction，必须只由真正消费该机制的 CLI 触发。
    // 隔离 Hub / E2E 不碰用户主目录的记忆库。
    let memoryLinkWarning = null;
    if (!process.env.CLAUDE_HUB_DATA_DIR) {
      if (isClaude || isDeepSeekLegacy || isDeepSeekClaude) {
        // ensureMemoryLink **从不 throw** —— 四种保护（错链 / 非普通文件 / memory 是文件 /
        // 锁竞争）全部收进 result.errors 返回。原先这里只写了个 catch 就把返回值丢了，
        // 于是那些保护一条都到不了用户：会话照常起，记忆却接在错误的库上或压根没接，
        // 现场没有任何线索。而同一轮里 cwd 回落已经有了完整的留痕链路，标准不该不一致。
        try {
          const memResult = ensureMemoryLink(spawnCwd, {
            projectRootDirs: [isDeepSeekLegacy || isDeepSeekClaude ? '.claude-deepseek' : '.claude'],
          });
          if (memResult && memResult.errors.length) {
            memoryLinkWarning = memResult.errors.join('；');
            console.warn('[memory] link 未完成：', memoryLinkWarning);
          }
          if (memResult && (memResult.merged.length || memResult.conflicts.length)) {
            console.log(`[memory] 回收孤岛：并入 ${memResult.merged.length} 条，冲突另存 ${memResult.conflicts.length} 条`);
          }
        } catch (error) {
          memoryLinkWarning = error && error.message ? error.message : String(error);
          console.warn('[memory] ensureMemoryLink failed:', memoryLinkWarning);
        }
      }
      // Missing workspace rules are supplied by the shared submission path;
      // launching Kimi must not manufacture another AGENTS.md in its cwd.
    }

    if (isClaude) {
      const cv = getConfigValues();
      opts.model = resolveClaudeLaunchModel(cv, opts.model);
    }

    let codexSessionsRoot = null;
    let codexPtySqliteHome = null;
    if (webRoute) {
      codexSessionsRoot = path.join(sessionEnv.CODEX_HOME, 'sessions');
    } else if (isDeepSeek && !isDeepSeekLegacy) {
      const profile = ensureDeepSeekCodexProfile(spawnCwd);
      sessionEnv.CODEX_HOME = profile.codexHome;
      codexSessionsRoot = path.join(profile.codexHome, 'sessions');
      codexProfile = { id: 'deepseek-api', label: 'DeepSeek API · Codex' };
    } else if (isCodex) {
      const cv = getConfigValues();
      const selectedSubscriptionProfile = globalAccount ? { ...globalAccount,home:globalAccount.home } : codexProfile
        || (!opts.meetingId ? resolveCodexSubscriptionProfile(cv, opts.codexProfile) : null);
      const isolatedDataDir = process.env.CLAUDE_HUB_DATA_DIR || '';
      const selectedProfileHome = selectedSubscriptionProfile && selectedSubscriptionProfile.home;
      let selectedProfileHomeAllowed = !!selectedProfileHome;
      if (selectedProfileHomeAllowed && isolatedDataDir) {
        const testRoot = path.dirname(path.resolve(isolatedDataDir));
        const relative = path.relative(testRoot, path.resolve(selectedProfileHome));
        selectedProfileHomeAllowed = relative === ''
          || (!relative.startsWith('..') && !path.isAbsolute(relative));
        if(!selectedProfileHomeAllowed && opts.codexProfile) throw new Error('选定 Codex 账号不在隔离目录内，未替换账号或启动会话');
      }
      if (isCodexApiBackend(cv)) {
        sessionEnv.CODEX_HOME = ensureCodexApiProfile(cv, spawnCwd);
        // API 模式 codex 把 rollout 写到 isolated home（不写 ~/.codex/sessions）。
        // 记到 info 让 transcript-tap 注册时把这个 root 加进 CodexTap 的扫描列表。
        codexSessionsRoot = path.join(sessionEnv.CODEX_HOME, 'sessions');
      } else if (selectedProfileHomeAllowed) {
        codexProfile = selectedSubscriptionProfile;
        sessionEnv.CODEX_HOME = selectedProfileHome;
        ensureCodexCwdTrusted(spawnCwd, selectedProfileHome);
        codexSessionsRoot = path.join(selectedProfileHome, 'sessions');
      } else if (process.env.CLAUDE_HUB_DATA_DIR && process.env.CODEX_HOME) {
        // A test Hub's isolation boundary applies to ordinary Codex sessions
        // too, not only meeting members. Falling through to the default
        // subscription profile silently writes credential-backed diagnostics
        // into the real ~/.codex session store.
        sessionEnv.CODEX_HOME = process.env.CODEX_HOME;
        ensureCodexCwdTrusted(spawnCwd, process.env.CODEX_HOME);
        codexSessionsRoot = path.join(process.env.CODEX_HOME, 'sessions');
        if (selectedProfileHome && !selectedProfileHomeAllowed) {
          console.warn(`[codex] isolated Hub ignored external profile home: ${selectedProfileHome}`);
        }
      } else if (opts.meetingId) {
        delete sessionEnv.CODEX_HOME;
        ensureCodexCwdTrusted(spawnCwd);
        // codexSessionsRoot 保持 null，让 CodexTap 扫默认 ~/.codex/sessions
      } else {
        codexProfile = selectedSubscriptionProfile || resolveCodexSubscriptionProfile(cv, opts.codexProfile);
        if (codexProfile.home) {
          sessionEnv.CODEX_HOME = codexProfile.home;
          ensureCodexCwdTrusted(spawnCwd, codexProfile.home);
          // 非默认订阅账号也有独立 rollout root，否则 CodexTap 只扫 ~/.codex/sessions。
          codexSessionsRoot = path.join(codexProfile.home, 'sessions');
        } else {
          delete sessionEnv.CODEX_HOME;
          ensureCodexCwdTrusted(spawnCwd);
        }
      }
      // 换账号后恢复/分叉旧会话：凭据跟新账号，线程索引留在原历史所在的账号，
      // 否则 `codex resume <sid>` 在新账号里报 "No saved session found"。
      // 只作用于这一条 resume/fork 命令（-c sqlite_home），不写进 PTY 的 shell 环境：
      // CLI 退出后在同一终端里新开的 codex 必须回到当前账号自己的索引。
      const historyHome = opts.codexHistoryStorageHome;
      const liveHome = sessionEnv.CODEX_HOME || path.join(os.homedir(),'.codex');
      if (isPtyAgent && followsGlobalAccount && historyHome && (opts.codexForkSid || (opts.useResume && opts.codexSid))
          && path.toNamespacedPath(path.resolve(historyHome)).toLowerCase() !== path.toNamespacedPath(path.resolve(liveHome)).toLowerCase()) {
        codexPtySqliteHome = require('./codex-global-account')
          .historySqliteHomeSync(historyHome, opts.nativeRuntime && opts.nativeRuntime.sqliteHome, sessionEnv);
        // 以 PowerShell 双引号包 TOML 字面量字符串传参；这些字符无法无歧义地穿过两层引用。
        if (/['"`$\r\n]/.test(codexPtySqliteHome)) throw new Error('旧 Codex 历史目录含引号或 $，无法安全传给 CLI，未恢复');
      }
    }

    // 写作成员换到只为写作准备的 Codex 配置目录：没有全局个人规则、记忆、技能清单与插件
    //   - 升级前建的写作会话，记录还在原账号目录里：恢复它时留在原目录，免得按 id 找不到
    //   - 换账号后恢复写作会话：原历史在另一个账号的写作目录里，沿用 Hub 的跨账号恢复（-c sqlite_home）
    //   - 原生回退后端会按全局账号把 CODEX_HOME 换回账号目录，写作目录在那里接不住，原生模式不换
    // 准备失败时会话照常启动，但在状态栏写明「写作上下文降级」，不静默。
    let writingCodexHome = null;
    let writingContextWarning = opts.sceneWarning || null;

    let codexAccountRuntime = null;
    // Every ordinary subscription PTY owns its credential runtime, including
    // kind-only quick launches. Pinning selects an account; it is not isolation.
    if (followsGlobalAccount && isPtyAgent
        && !require('./session-scenes').isCleanPurpose(opts)) {
      const accounts = require('./codex-global-account');
      const config = accounts.currentConfig();
      const contextProfile = accounts.resolveAccount({...config,
        codexSubscriptionProfile:opts.codexContextProfile || globalAccount.id});
      const resumeId = opts.codexForkSid || (opts.useResume && opts.codexSid);
      const historyHome = resumeId ? opts.codexHistoryStorageHome || path.dirname(opts.codexSessionsRoot) : undefined;
      const sqliteHome = opts.channelSqliteHome || (resumeId ? accounts.historySqliteHomeSync(historyHome,
        opts.codexHistorySqliteHome || opts.nativeRuntime?.sqliteHome,sessionEnv) : undefined);
      codexAccountRuntime = require('./codex-account-runtime').prepareRuntime({dataDir:getHubDataDir(),
        sessionId:id,profile:globalAccount,contextProfile,runtimeHome:opts.codexRuntimeHome,historyHome,sqliteHome});
      const accountEnv = require('../main/codex-account-namespace').cleanCodexAccountEnv(sessionEnv);
      for (const key of Object.keys(sessionEnv)) if (!Object.hasOwn(accountEnv,key)) delete sessionEnv[key];
      sessionEnv.CODEX_HOME = codexAccountRuntime.home;
      codexPtySqliteHome = sqliteHome || codexAccountRuntime.home;
      sessionEnv.CODEX_SQLITE_HOME = codexPtySqliteHome;
      if (/['"`$\r\n]/.test(codexPtySqliteHome)) throw new Error('Codex 历史目录含无法安全传递的字符，未启动');
      opts = {...opts,codexRuntimeHome:codexAccountRuntime.home,
        codexContextProfile:codexAccountRuntime.contextProfile,codexAuthGeneration:codexAccountRuntime.generation,
        codexHistoryStorageHome:historyHome || codexAccountRuntime.home,codexHistorySqliteHome:codexPtySqliteHome,
        codexSessionsRoot:resumeId ? opts.codexSessionsRoot : path.join(codexAccountRuntime.home,'sessions')};
      ensureCodexCwdTrusted(spawnCwd,codexAccountRuntime.home);
    }
    const isNativeClaude = (isClaude && nativeAgentRuntime) || isDeepSeekLegacy;
    const codexSharedEnv = Object.fromEntries(Object.entries(sessionEnv).filter(([key]) => /^(https?_proxy|all_proxy|no_proxy|codex_ca_certificate)$/i.test(key)));
    if (codexExitEnv) require('./codex-exit-network').applyEnvironment(sessionEnv, codexExitEnv);
    // 个人规则同步与运行时无关：PTY 与原生的 Claude 都读同一个 CLAUDE_CONFIG_DIR。
    const contextKind = isCodexRuntime ? 'codex' : (isClaude || isDeepSeekLegacy || isDeepSeekClaude) ? 'claude' : isKimi ? 'kimi' : isGemini ? 'gemini' : null;
    let userContextWarning = null;
    if(opts.assistantMcpEntry) require('./hub-assistant/project-tools').configureProjectTools(kind,{...opts,id},spawnCwd);
    // 写作成员不加载个人规则（Claude 关了 CLAUDE.md，Codex 用写作专用目录），不必往原配置目录同步规则；
    // Codex 写作目录仍要同步个人守卫 hooks（instructions:false 只同步守卫）。
    if (contextKind && !(require('./session-scenes').isCleanPurpose(opts) && contextKind !== 'codex')) {
      const contextHome = contextKind === 'codex' ? sessionEnv.CODEX_HOME || path.join(os.homedir(),'.codex')
        : contextKind === 'claude' ? sessionEnv.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude')
        : contextKind === 'kimi' ? sessionEnv.KIMI_CODE_HOME || path.join(os.homedir(),'.kimi-code')
        : path.join(sessionEnv.GEMINI_CLI_HOME || require('./antigravity-config').home(sessionEnv),'.gemini');
      const contextEnv = contextKind === 'gemini' && sessionEnv.AI_HUB_ANTIGRAVITY_PROFILE && sessionEnv.AI_HUB_ANTIGRAVITY_PROFILE !== 'default'
        ? process.env : sessionEnv;
      const context = require('./agent-user-context').syncNativeUserContext({kind:contextKind,nativeHome:contextHome,env:contextEnv,dataDir:getHubDataDir(),
        instructions: !writingCodexHome});
      userContextWarning = context?.warning || null;
    }
    if (followsGlobalAccount) codexSessionsRoot = opts.codexSessionsRoot;
    if (writingCodexHome) codexSessionsRoot = path.join(writingCodexHome, 'sessions');
    if (isCodexRuntime) {

      for (const key of ['CODEX_THREAD_ID','CODEX_SESSION_ID','CLAUDE_HUB_SESSION_ID',
        'CLAUDE_HUB_PORT','CLAUDE_HUB_TOKEN','CLAUDE_HUB_TEAM_TOKEN','AI_TEAM_HUB_CALLBACK_URL','AI_HUB_SESSION_ID']) delete sessionEnv[key];
      if (!isNativeCodex) {
        // PTY Codex 的状态与卡片绑定都靠 hook：session-hub-hook.py 只认这三个变量。
        this._applyHubSessionEnv(sessionEnv, id);
        if (process.env.CLAUDE_HUB_DATA_DIR) sessionEnv.CLAUDE_HUB_DATA_DIR = process.env.CLAUDE_HUB_DATA_DIR;
      } else {
        // 原生 Codex 的状态只认 App Server，所以上面删了 hook 身份（CLAUDE_HUB_SESSION_ID 一有，hook 就会把事件记到这张卡上）。
        // hub / hub-team 命令改认 AI_HUB_SESSION_ID，hook 不认它；端口、令牌没有会话编号时 hook 也不动（2026-11-26 组队指路）。
        this._applyHubSessionEnv(sessionEnv, id);
        sessionEnv.AI_HUB_SESSION_ID = sessionEnv.CLAUDE_HUB_SESSION_ID;
        delete sessionEnv.CLAUDE_HUB_SESSION_ID;
      }
    }
    // Kimi、千问、智谱、DeepSeek ACP 也带 Hub 会话身份，终端里能调 hub / hub-team 组队（2026-11-26）。
    // 它们没有 Hub hook，状态绑定不受影响。
    if (isKimi || isAcp) this._applyHubSessionEnv(sessionEnv, id);
    let claudePtyLaunch = null;
    if (isClaude && isPtyAgent) {
      // 与 PTY 时代（8c5c6928）相同：spawn 前预写 projects[cwd].hasTrustDialogAccepted，
      // 信任框根本不出现；写在 CLI 起来之前，没有与运行中 CLI 的竞态。
      require('./claude-project-trust.js').ensureClaudeProjectTrusted(spawnCwd,
        { configDir: sessionEnv.CLAUDE_CONFIG_DIR || null });
      claudePtyLaunch = buildClaudePtyLaunch(id, kind, opts, spawnCwd, sessionEnv, getConfigValues());
      // 身份在启动前就定下来：独占声明和卡片都立即可用，不等第一个 hook。
      if (claudePtyLaunch.sessionId && !opts.forkCCSessionId) opts = { ...opts, resumeCCSessionId: claudePtyLaunch.sessionId };
    }
    if (isDeepSeekClaude) {
      // 与 PTY Claude 同一条启动：同一套身份预分配、hook、--settings 覆盖与 MCP 档位。
      // 只换模型名（按接入方式映射）、思考档默认 high、不叠 Claude 的 fast。
      require('./claude-project-trust.js').ensureClaudeProjectTrusted(spawnCwd,
        { configDir: deepseekClaudeLaunch.configDir });
      // 独立配置目录钉住 bypass、关掉 auto，免得 Claude Code 升级后在新会话里弹「改默认为 auto」并被一次回车改掉。
      deepseekClaude.ensurePermissionDefaults(deepseekClaudeLaunch.configDir);
      // 新建默认不加载 MCP（与新建面板一致）；落盘的 mcpProfile 与启动参数用同一个值。
      if (!opts.mcpProfile) opts = { ...opts, mcpProfile: 'none' };
      // Claude 的 fast 档是 Claude 订阅专属，DeepSeek 不叠；落盘为 false，状态栏也不显示 fast。
      opts = { ...opts, fastMode: false };
      claudePtyLaunch = buildClaudePtyLaunch(id, kind, {
        ...opts,
        model: deepseekClaudeLaunch.wireModel,
        effort: CLAUDE_EFFORT_LEVELS.has(opts.effort) ? opts.effort : DEEPSEEK_CLAUDE_DEFAULT_EFFORT,
        fastMode: false,
        // 独立配置目录 ~/.claude-deepseek 不继承主 Claude 的 permissions.defaultMode；不带参数时
        // Claude Code 2.1.296 起默认进 auto 模式（每次工具调用多一次分类器请求，也走 Token Plan 计费），
        // 还会弹一次性公告停在「Enter to continue」（2026-10-13 群聊实测）。与旧 DeepSeek 一样显式旁路。
        permissionMode: opts.permissionMode || 'bypassPermissions',
      }, spawnCwd, sessionEnv, getConfigValues());
      if (claudePtyLaunch.sessionId && !opts.forkCCSessionId) opts = { ...opts, resumeCCSessionId: claudePtyLaunch.sessionId };
    }
    // A'：只对 Claude 订阅会话（CodeAgent、DeepSeek-Claude、Antigravity 不变）；runtime.claudePtyLaunch=paste 回到粘贴式。
    // A'（PowerShell -EncodedCommand）只在 Windows 生效：macOS 的 agent 壳是 zsh，不认 -EncodedCommand。
    const claudeInlineArgs = process.platform === 'win32' && isClaude && claudePtyLaunch && shellArgs === AGENT_SHELL_ARGS
      && getConfigValues().claudePtyLaunch !== 'paste' ? claudeInlineShellArgs(claudePtyLaunch.cmd) : null;
    let codeagentLaunch = null;
    if (isCodeAgent) {
      // .cac.json 的 projects 也预写信任（--skip-safe-check 之外的第二道保险）。
      require('./claude-project-trust.js').ensureClaudeProjectTrusted(spawnCwd,
        { configDir: codeagentConfig.configDir, stateFileName: codeagentConfig.stateFile });
      // Only a newly created child environment is changed. relaunchCli reuses
      // the existing shell; its command builder must never mutate process.env.
      const auth = require('./codeagent-launch-env').applyAccountEnv(sessionEnv, codeagentConfig);
      codeagentLaunch = buildCodeAgentPtyLaunch(id, kind, opts, spawnCwd, sessionEnv, codeagentConfig, auth, codeagentPool);
      // 只有真正 --resume 已有记录时身份才已知；其余一律清空，等第一个 hook 绑定。
      // 留着一个 CLI 不会用的旧 id，后面每个 hook 都会被当成外来会话丢弃。
      opts = { ...opts, resumeCCSessionId: codeagentLaunch.sessionId || undefined,
        resumeTranscriptPath: codeagentLaunch.sessionId ? opts.resumeTranscriptPath : undefined };
    }
    let antigravityLaunch = null;
    let antigravityDirect = null;
    let antigravityForkCleanup = typeof opts.acpFork?.dispose === 'function' ? opts.acpFork.dispose : null;
    const disposeAgyFork = () => { const fn = antigravityForkCleanup; antigravityForkCleanup = null; try { fn?.(); } catch {} };
    try {
      if (isGemini) {
        const agy = require('./antigravity-config');
        // agy finds hooks.json, trust list and brain under USERPROFILE; an isolated Hub
        // installs them under its own home, so the CLI must look there too. Primary
        // login uses keyring; additional profiles already carry the native SSH file env.
        if (sessionEnv.CLAUDE_HUB_HOME_DIR) sessionEnv.USERPROFILE = sessionEnv.HOME = agy.home(sessionEnv);
        if (opts.acpFork?.sessionId && !opts.geminiChatId) {
          // 结构化 Antigravity 分支在开关关闭、群聊成员强制终端或模型不兼容时落回 PTY：
          // 直接接手已克隆的原生会话，避免开出空白对话并由 antigravityForkCleanup 在失败时清理。
          opts = { ...opts, geminiChatId: opts.acpFork.sessionId, geminiProjectHash: agy.ENGINE,
            ...(opts.acpFork.transcriptPath ? { resumeTranscriptPath: opts.acpFork.transcriptPath } : {}),
            useResume: true };
        }
        if (!opts.geminiChatId && (opts.useResume || kind === 'gemini-resume')) {
          // agy --continue does not reliably pick this folder's conversation (live check
          // 2026-10-12). "Continue latest" opens the newest native conversation by exact
          // id; a woken session that never bound an id starts fresh rather than guessing.
          const latest = kind === 'gemini-resume' ? agy.latestConversation(sessionEnv) : null;
          opts = latest
            ? {...opts, geminiChatId: latest.conversationId, geminiProjectHash: agy.ENGINE,
              resumeTranscriptPath: latest.transcriptPath, useResume: true}
            : {...opts, useResume: false};
        }
        agy.installHooks(sessionEnv, getHubDataDir(), id);
        // Pre-trust only saves a prompt; an unreadable settings.json must not block sessions.
        try { agy.ensureWorkspaceTrusted(spawnCwd, sessionEnv); }
        catch (error) { console.warn('[antigravity] workspace pre-trust skipped:', error.message); }
        if (opts.antigravityForkFrom && !opts.geminiChatId) {
          // Branch = a cloned native conversation resumed under its own id. Cloned
          // last among the throwing steps; antigravityForkCleanup undoes it if spawn fails.
          agy.launchArgs({...opts, geminiChatId: undefined, useResume: false});
          const fork = require('./antigravity-fork').forkConversation(opts.antigravityForkFrom, {env: sessionEnv});
          antigravityForkCleanup = fork.dispose;
          opts = {...opts, geminiChatId: fork.conversationId, geminiProjectHash: agy.ENGINE,
            resumeTranscriptPath: fork.transcriptPath, useResume: true};
        }
        // 权限档统一走 terminalPermission（#2070 P1）：恢复 / 新建时带回的 agyPermissionMode 映射成启动参数，AI 驱动的终端照旧全自动。
        opts = { ...opts, permissionMode: require('./channel/adapters/agy.js').terminalPermission({ info: {
          agyPermissionMode: opts.agyPermissionMode, aiTerminalOnly: !!(opts.aiTerminalOnly || opts.aiDispatched) } }) };
        const configuredAntigravityLaunch = agy.launchCommand(opts, sessionEnv);
        antigravityLaunch = opts.channelPtyCommand?.trim()
          || (Array.isArray(opts.channelPtyArgs) ? ' & '+[agy.resolveCommand(sessionEnv), ...opts.channelPtyArgs]
            .map(value=>"'"+String(value).replace(/'/g,"''")+"'").join(' ') : configuredAntigravityLaunch);
        if (antigravityLaunch === configuredAntigravityLaunch) require('./channel/adapters/agy.js').noteTerminalLaunch(id, opts.permissionMode);
        if (!antigravityLaunch.endsWith('\r\n')) antigravityLaunch += '\r\n';
        // 第二轮 B（#7①）：直接起 agy，不再往 PowerShell 里敲整行命令。参数与上面那一行同源：
        // 只给了命令行字符串（旧调用方）或命令不能直接起（.ps1、cmd 解释字符）时，仍走 PowerShell 老路径。
        // AI_HUB_AGY_PTY_VIA_SHELL=1 可整体退回老路径（排查用）。
        if (process.env.AI_HUB_AGY_PTY_VIA_SHELL !== '1') {
          const directArgs = Array.isArray(opts.channelPtyArgs) && opts.channelPtyArgs.length ? opts.channelPtyArgs.map(String)
            : opts.channelPtyCommand?.trim() ? null : agy.launchArgsFor(opts, sessionEnv);
          antigravityDirect = directArgs && require('./agy-pty-launch').directSpawnSpec(agy.resolveCommand(sessionEnv), directArgs);
        }
        opts = {...opts,geminiProjectHash:agy.ENGINE,geminiProjectRoot:spawnCwd};
      }
      this._claimNativeOpenIdentity(id, kind, opts, sessionEnv);
    } catch (error) { disposeAgyFork(); throw error; }
    // Every native driver is owned directly by this Hub; no cross-Hub broker.
    const CodexSessionClass = require('./codex-native-session').CodexNativeSession;
    let codexEditorInput = null;
    if (isCodexRuntime && !isNativeCodex && !isAcp) {
      // 只装了官方原生 Codex、它的目录还没进入本进程 PATH 时，给这个会话补上，终端里输入 codex 才找得到。
      if (process.platform === 'win32') {
        try { require('../main/codex-windows-command').ensureCodexOnSessionPath(sessionEnv); }
        catch (error) { console.warn('[codex-path] could not check the Codex install folder:', error.message); }
      }
      try {
        codexEditorInput = require('./codex-editor-input').configureCodexEditorInput(sessionEnv,
          { dataDir: getHubDataDir(), cwd: spawnCwd });
      } catch (error) { console.warn('[codex-editor-input] unavailable, retaining PTY paste:', error.message); }
    }
    if (isCodex && opts.codexAccountAttempt) sessionEnv.CLAUDE_HUB_CODEX_ACCOUNT_ATTEMPT = opts.codexAccountAttempt;
    const pendingTimers = [];
    let ptyProcess;
    const scheduleAgyShell = () => require('./pty-shell-launch').scheduleShellLaunch({
      pty: ptyProcess, command: antigravityLaunch, pendingTimers, bracketedPaste: true,
      isCurrent: () => this.sessions.get(id)?.pty === ptyProcess,
      onDiagnostic: event => console.log('[pty-shell-launch]', id, JSON.stringify(event)),
    });
    const agyExitNetwork = antigravityProfile?.network;
    const checkedAgyShell = agyExitNetwork && !isAgyStructured && !antigravityDirect;
    try { ptyProcess = isDshCli
      ? new (require('./dsh-cli-session').DshCliSession)(require('./dsh-cli-profile').buildDshCliOptions(kind,
        {...opts,id,cwd:spawnCwd},getConfig(),getHubDataDir(),sessionEnv))
      : isAcp
      ? new (isProviderCli ? (kind.replace(/-resume$/, '') === 'qwen' ? require('./qwen-cli-session').QwenCliSession : require('./martty-cli-session').MarttyCliSession) : require('./acp-session').AcpSession)(buildAcpOptions(kind,
        {...opts,id,cwd:spawnCwd},getConfig(),getHubDataDir(),sessionEnv))
      : isAgyStructured
      ? agyStructuredFactory({id,kind,opts:{...opts,id,cwd:spawnCwd,exitNetwork:agyExitNetwork},cwd:spawnCwd,env:sessionEnv,
        resumeId:opts.acpFork?.sessionId || opts.geminiChatId || null,hubDataDir:getHubDataDir()})
      : isNativeCodex
      ? new CodexSessionClass({id,cwd:spawnCwd,env:sessionEnv,exclusiveSession:true,restoredRuntime:opts.nativeRuntime,
        ...(followsGlobalAccount ? {accountId:globalAccount.id,ownershipHome:opts.codexHistoryHome,
          historyStorageHome:opts.codexHistoryStorageHome,
          resolveAccount:()=>{
            const accounts=require('./codex-global-account');
            return accounts.resolveRunningAccount(accounts.currentConfig(),{
              id:ptyProcess.options.accountId,label:info.codexProfileLabel,
              home:ptyProcess.options.env.CODEX_HOME});
          },resolveLaunchAccount:()=>{
            const accounts=require('./codex-global-account');
            return accounts.resolveAccount(accounts.currentConfig());
          }} : {}),
        hubDataDir:getHubDataDir(),hubPid:process.pid,hubVersion:require('../package.json').version,
        lazyStart:opts.lazyStart === true, resumeId:opts.useResume ? opts.codexSid : null, forkId:opts.codexForkSid})
      : isNativeClaude ? createNativeClaudeDriver(id, kind, opts, spawnCwd, sessionEnv, isDeepSeekLegacy)
      : antigravityDirect ? this._spawnAgyDirect(id, antigravityDirect, { cwd: spawnCwd, env: sessionEnv, network: agyExitNetwork })
      : checkedAgyShell ? this._spawnAgyDirect(id, { file: ptyShell.file, args: ptyShell.args, via: process.platform === 'win32' ? 'powershell' : 'shell' }, {
        cwd: spawnCwd, env: sessionEnv, network: agyExitNetwork, onShellSpawn: scheduleAgyShell,
      })
      : require('./pty-host').spawnPty(pty, ptyShell.file, claudeInlineArgs || ptyShell.args, {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: spawnCwd,
      env: sessionEnv,
      useConpty: true,
      // With no renderer terminal, cursor inheritance stalls ConPTY at ESC[6n.
      // Background/team sessions are covered by _launchesWithoutTerminal.
      // CodeAgent cards/resumes also start without xterm; enforce this here so
      // resume/restart paths need not remember a transient creation option.
      // Keep other providers' existing noInheritCursor policy.
      // Codex's TUI does dense cursor-addressed redraws; inheriting the host
      // cursor makes Windows ConPTY more prone to transient cursor ghosts.
      conptyInheritCursor: (isCodexRuntime || isKimi || isCodeAgent || isGemini) ? false : !this._launchesWithoutTerminal(id, opts),
    });
    } catch (error) { codexEditorInput?.dispose(); disposeAgyFork(); throw error; }
    if (!isAcp && !isNativeCodex && !isNativeClaude && !isAgyStructured) require('./pty-process-owner').recordPtySpawn(ptyProcess);
    if (codeagentLaunch && codeagentLaunch.memberMcpLearn) {
      try { scheduleNativeMcpLearn(this, id, Number(ptyProcess && ptyProcess.pid), codeagentLaunch.memberMcpLearn); } catch { /* 只影响学习 */ }
    }

    let currentModel = null;
    if (isClaude) {
      // 默认走 DEFAULT_MODEL_BY_KIND.claude（当前 Opus 5 1M）；
      // AI 群聊 Modal 选 sonnet-4.5 等时透传 opts.model。
      const mid = opts.model || DEFAULT_MODEL_BY_KIND.claude;
      currentModel = { id: mid, displayName: mid };
    } else if (isGemini) {
      const mid = opts.model || require('./antigravity-config').DEFAULT_MODEL;
      currentModel = { id: mid, displayName: SessionManager.geminiDisplayName(mid) };
    } else if (isCodex) {
      const cv = getConfigValues();
      // opts.model（modal/picker 用户选择）必须最高优先级；只有未传时才落到 backend 默认 / DEFAULT_MODEL_BY_KIND.codex。
      // 强制覆盖用户选择，AI 群聊选 5.4/5.3 实际跑出来都是 5.5。
      const cmid = normalizeCodexSessionModel(opts.model || resolveDefaultCodexModel(cv));
      currentModel = { id: cmid, displayName: webRoute ? webRoute.label : cmid.toUpperCase() };
    } else if (isDeepSeekClaude) {
      const mid = deepseekClaude.normalizeModel(opts.model);
      currentModel = { id: mid, displayName: deepseekClaude.displayName(mid, deepseekClaudeLaunch.route) };
    } else if (isDeepSeek) {
      const mid = isDeepSeekLegacy
        ? normalizeLegacyDeepSeekClaudeModel(opts.model)
        : normalizeDeepSeekModel(opts.model);
      currentModel = {
        id: mid,
        displayName: isDeepSeekLegacy
          ? legacyDeepSeekClaudeDisplayName(mid)
          : deepseekDisplayName(mid),
      };
    } else if (isKimi) {
      const mid = opts.model || DEFAULT_MODEL_BY_KIND.kimi;
      currentModel = { id: mid, displayName: mid === 'kimi-code/k3' || mid === 'k3' ? 'Kimi K3' : mid };
    } else if (isCodeAgent) {
      const mid = require('./codeagent-config').normalizeCodeAgentModel(opts.model);
      const routeModel = codeAgentRouteModel(opts);
      // 沿用 CodeAgent 当前模型的会话：内部 currentModel.id 仍记为空（main.js observeCodeAgentModel 按第一条回答的实际模型补上），
      // 恢复的会话用上一轮实际模型；号池号用这次同步配置定下的模型；个人账号用纠正后的默认模型。都不知道才写占位。
      const expected = !routeModel && !shouldPickCodeAgentModel(opts)
        ? codeAgentExpectedModel(opts, { pool: codeagentPool, configDir: codeagentConfig.configDir }) : '';
      currentModel = shouldPickCodeAgentModel(opts) ? { id: mid, displayName: require('./codeagent-models').modelLabel(mid) }
        : routeModel ? { id: routeModel, displayName: require('./codeagent-models').modelLabel(routeModel) }
        : !shouldPickCodeAgentModel(opts)
        ? { id: '', displayName: expected ? require('./codeagent-models').modelLabel(expected) : require('./codeagent-models').PLACEHOLDER_LABEL }
        : { id: mid, displayName: require('./codeagent-models').modelLabel(mid) };
    }

    const effectiveCodexMcpProfile = isCodexRuntime
      ? resolveCodexMcpProfile(kind, opts.mcpProfile)
      : null;
    const effectiveCodexSpeedTier = isCodexRuntime
      ? resolveCodexSpeedTier(kind, opts.codexSpeedTier)
      : null;
    const normalizedContextMax = normalizeCodexContextWindow(opts.contextMax);
    const effectiveContextMax = isCodexRuntime
      ? resolveCodexContextWindow(currentModel && currentModel.id, normalizedContextMax, { configDir: sessionEnv.CODEX_HOME })
      : (typeof opts.contextMax === 'number' ? opts.contextMax : null);

    const now = Date.now();
    // 分支的 resumeTranscriptPath 是「源会话」的记录，只给原生 thread/fork 当参数用；终端里的
    // `codex fork` 会开新线程，不能预先挂上源路径（见下方 transcriptPath）。
    const ptyCodexForkLaunch = !!opts.codexForkSid && !isNativeCodex;
    const info = {
      id,
      kind,
      freshLaunch,
      ...(opts.memberAccess === 'read' ? { memberAccess: 'read' } : {}),
      ...(isNativeClaude ? { runtimeBackend: 'claude-stream-json', nativeRuntime: ptyProcess.runtime,
        ccSessionId: ptyProcess.sessionId,
        nativeConfig: require('./claude-native-launch').claudeNativeResumeConfig({ ...opts,
          permissionMode: opts.permissionMode || (opts.autonomous === true || isDeepSeekLegacy ? 'bypassPermissions' : undefined) }) } : {}),
      title,
      status: 'idle',
      ...(isNativeCodex ? {runtimeBackend:'codex-app-server',nativeRuntime:ptyProcess.runtime,
        codexApprovalPolicy:opts.approvalPolicy || 'never',codexSandbox:opts.sandbox || 'danger-full-access'} : {}),
      ...(isAgyStructured ? {runtimeBackend:ptyProcess.runtimeBackend || 'agy-acp',nativeRuntime:ptyProcess.runtime,
        geminiChatId:opts.geminiChatId || null} : {}),
      ...(agyModelNotice ? { agyRecovery: { status: 'notice', message: agyModelNotice, at: Date.now() } } : {}),
      ...(channelPlan.primary ? {channelPrimary:channelPlan.primary,channel:channelPlan.runtime || 'pty',
        ...(channelPlan.reason ? {channelReason:channelPlan.reason} : {})} : {}),
      ...(isAcp ? {runtimeBackend:'acp',nativeRuntime:ptyProcess.runtime,acpSid:opts.acpSid || null,
        cliRuntime:isProviderCli?{...ptyProcess.runtime,source:'provider-cli',observedAt:Date.now()}:null,
        acpProfileId:ptyProcess.options.profileId,acpCapabilities:{},acpConfigOptions:[]} : {}),
      ...(String(kind).replace(/-resume$/, '') === 'deepseek-acp' && opts.deepseekRoute ? {deepseekRoute:opts.deepseekRoute} : {}),
      // Token Plan 额度用完期间新开或恢复的套餐会话：DeepSeek 旧 Harness 直接走 DeepSeek API，卡片上说清楚在花哪份钱；
      // 千问 / GLM 不改道，卡片上写明等重置。
      ...(isAcp && opts.deepseekRoute !== 'api' && ptyProcess.options.tokenPlanRoute === 'deepseek' ? {nativeActionError:require('./token-plan-fallback').deepseekRouteNotice(ptyProcess.options.model,getHubDataDir())}
        : isAcp && ptyProcess.options.tokenPlanWait ? {nativeActionError:require('./token-plan-fallback').waitNotice(getHubDataDir(),ptyProcess.options.tokenPlanWait)} : {}),
      connectionIssue: null,
      lastMessageTime: opts.lastMessageTime || now,
      lastOutputPreview: opts.lastOutputPreview || '',
      unreadCount: 0,
      ...(opts.pinned ? { pinned: true } : {}),
      ...(opts.bottomed && !opts.pinned ? { bottomed: true } : {}),
      createdAt: now,
      cwd: spawnCwd,
      // 原 cwd 失效被迫回落时留痕，UI 据此提示「这个会话没跑在它原来的目录里」。
      ...(cwdFellBack ? { cwdFellBackFrom: cwdFellBack } : {}),
      // 必须显式携带 null：resume 时 renderer 会用 {...旧会话, ...新会话} 合并；若成功
      // 场景省略字段，旧的 warning 会继续粘在 UI 上，即使本轮检测已经恢复正常。
      memoryLinkWarning: memoryLinkWarning || null,
      userContextWarning: userContextWarning || ptyProcess.options?.userContextWarning || null,
      ...(opts.workspaceLabel ? { workspaceLabel: String(opts.workspaceLabel) } : {}),
      meetingId: opts.meetingId || null,
      // Delivery is opt-in per conversation. Never inherit the former global
      // switch into a newly-created session.
      completionNotificationEnabled: opts.completionNotificationEnabled === true,
      ...(opts.purpose ? { purpose: String(opts.purpose) } : {}),
      ...(opts.aiDispatched || opts.aiTerminalOnly ? { aiTerminalOnly: true } : {}),
      // Antigravity 权限档（W-E）：恢复会话时随 opts 带回，终端启动参数与结构化会话都按它来。
      ...(typeof opts.agyPermissionMode === 'string' && opts.agyPermissionMode ? { agyPermissionMode: opts.agyPermissionMode } : {}),
      ...(typeof opts.scene === 'string' && opts.scene ? { scene: opts.scene } : {}),
      ...(writingContextWarning ? { writingContextWarning } : {}),
      ...(hubRulesSystem ? { hubRulesSystem: SessionManager.hubRulesRecord(hubRulesSystem) } : {}),
      ...(opts.researchSessionId ? { researchSessionId: String(opts.researchSessionId) } : {}),
      ...(opts.hiddenFromSidebar ? { hiddenFromSidebar: true } : {}),
      // 后台建的会话（组队成员等）：界面只加进侧栏，不切走用户正在看的画面。
      ...(opts.openInBackground ? { openInBackground: true } : {}),
      currentModel,
      ...(typeof opts.contextPct === 'number' ? { contextPct: opts.contextPct } : {}),
      ...(typeof opts.contextUsed === 'number' ? { contextUsed: opts.contextUsed } : {}),
      ...(opts.sessionUsage ? { sessionUsage: opts.sessionUsage } : {}),
      ...(typeof effectiveContextMax === 'number' ? { contextMax: effectiveContextMax } : {}),
      // contextMax is the launch request and must remain stable for
      // resume/fork/relaunch. Codex reports the clamped effective value later
      // through token_count; keep that observation in a separate field.
      ...(typeof opts.contextEffectiveMax === 'number' ? { contextEffectiveMax: opts.contextEffectiveMax } : {}),
      ...(typeof opts.contextEffectiveObservedAt === 'number'
        ? { contextEffectiveObservedAt: opts.contextEffectiveObservedAt }
        : {}),
      codexSessionsRoot,
      ...(codexAccountRuntime ? {codexAccountProcessOwned:true} : {}),
      ...(opts.codexAccountAttempt ? {codexAccountAttempt:opts.codexAccountAttempt} : {}),
      ...(opts.codexAccountExpectedTranscript ? {codexAccountExpectedTranscript:opts.codexAccountExpectedTranscript} : {}),
      ...(opts.codexSwitchStatus ? {codexSwitchStatus:opts.codexSwitchStatus} : {}),
      // registerSessionForTap uses this internal routing hint while the public
      // kind remains "deepseek" for branding and family identity.
      ...(isDeepSeekLegacy ? { transcriptKind: kind === 'deepseek-resume' ? 'deepseek-legacy-resume' : 'deepseek-legacy' } : {}),
      // 接入方式落盘：恢复、分支、重启都沿用用户选的那条，不因默认值变化而换线；
      // deepseekActiveRoute 是这次启动实际走的（Token Plan 用完时临时改走官方 API）。
      ...(isDeepSeekClaude ? { deepseekRoute: deepseekClaudeLaunch.requestedRoute,
        deepseekActiveRoute: deepseekClaudeLaunch.route } : {}),
      ...(isCodexRuntime && codexProfile ? { ...require('./session-capabilities').codexSessionAccountMeta(opts),
        codexProfile: codexProfile.id, codexProfileLabel: codexProfile.label } : {}),
      ...(claudeProfile ? {...require('./session-capabilities').claudeSessionAccountMeta(opts),
        claudeProfile:claudeProfile.id,claudeProfileLabel:claudeProfile.label,claudeConfigDir:opts.claudeConfigDir,claudeUsageScope:sessionEnv.CLAUDE_HUB_CLAUDE_SCOPE} : {}),
      ...(isCodexRuntime ? { mcpProfile: effectiveCodexMcpProfile } : {}),
      // resume/relaunch 后会被 Codex 新默认 Fast 覆盖。
      ...(isCodexRuntime ? { codexSpeedTier: effectiveCodexSpeedTier } : {}),
      // Claude 家族的 MCP 档位默认 full（全量继承，与改动前一致），与 Codex 的
      // none 默认各走各的。落到 info 是为了 resume/fork/relaunch 能沿用。
      ...(isClaudeFamily(kind) && !isDeepSeekLegacy
        ? { mcpProfile: normalizeClaudeMcpProfile(opts.mcpProfile) } : {}),
      // 迁移前的 DeepSeek 仍跑 Claude CLI。旧群聊没有 profile 字段时按历史的
      // strict/空全局 MCP 语义回落 Lean；恢复与原地 relaunch 都据此重建。
      ...(isDeepSeekLegacy
        ? { mcpProfile: normalizeClaudeMcpProfile(opts.mcpProfile || 'lean') } : {}),
      // fast 只对 Claude 家族有意义；显式关掉才落盘，避免给老会话凭空加字段。
      ...(opts.fastMode === false ? { fastMode: false } : {}),
      // autonomous = 由自动赛程驱动、没有人在终端前的会话。落盘是为了 relaunch /
      // resume 能重建同一套旁路（权限、plugin 隔离、strict MCP、关 fast）；漏掉任何
      // 一项，重启后的 Agent 都会在下一次自动 prompt 时静默卡住。
      ...(opts.autonomous === true ? { autonomous: true } : {}),
      // 会话级关闭自动续跑（core/auto-resume），恢复后照样生效。
      ...(opts.autoResumeDisabled === true ? { autoResumeDisabled: true } : {}),
      // 记录经过 runtime 白名单归一化的 effort，让 resume / fork / relaunch
      // 沿用同一档位。不要直接存 opts.effort：否则非法 IPC 值虽然首次启动会
      // 回落，却会污染元数据并在后续恢复时再次扩散。
      ...(isClaude && CLAUDE_EFFORT_LEVELS.has(opts.effort) ? { effort: opts.effort } : {}),
      ...(isDeepSeekClaude ? { effort: CLAUDE_EFFORT_LEVELS.has(opts.effort) ? opts.effort : DEEPSEEK_CLAUDE_DEFAULT_EFFORT } : {}),
      ...(isCodeAgent && require('./codeagent-config').EFFORTS.includes(opts.effort) ? { effort: opts.effort } : {}),
      // 身份待绑定：main.js 的 hook 路由据此接受第一个 hook 上报的原生 id（见 codeagentIdentityPending）。
      ...(codeagentPool ? { codeagentPoolAccount: codeagentPool.account.id, codeagentPoolLabel: codeagentPool.label } : {}),
      ...(codeagentPool && codeagentPool.launchModel ? { codeagentLaunchModel: codeagentPool.launchModel } : {}),
      // 恢复的会话保留上一轮回答里的实际模型（resume-session-handlers 传入）：显示名、侧栏图标在新一轮回答前就对。
      ...(isCodeAgent && typeof opts.codeagentActualModel === 'string' && require('./codeagent-models').isSafeModelId(opts.codeagentActualModel)
        ? { codeagentActualModel: opts.codeagentActualModel.trim() } : {}),
      ...(isCodeAgent ? { codeagentConfigDir: codeagentConfig.configDir, codeagentIdentityPending: !codeagentLaunch.sessionId,
        codeagentForkSourceSessionId: opts.forkCCSessionId || opts.codeagentForkSourceSessionId || undefined,
        codeagentModelPick: shouldPickCodeAgentModel(opts) } : {}),
      ...(isCodeAgent && codeAgentRouteModel(opts) ? { codeagentRouteModel: codeAgentRouteModel(opts) } : {}),
      ...(isCodexRuntime && opts.effort ? { effort: normalizeCodexEffort(opts.effort) } : {}),
      ...(isGemini ? (() => {
        const parsedEffort = require('./antigravity-config').parseModelEffort(currentModel?.id || opts.model).effort;
        const agyEffort = parsedEffort || (['low', 'medium', 'high', 'xhigh', 'max'].includes(opts.effort) ? opts.effort : '');
        return agyEffort ? { effort: agyEffort } : {};
      })() : {}),
      ...(opts.codexSid ? { codexSid: opts.codexSid } : {}),
      ...(opts.geminiChatId ? { geminiChatId: opts.geminiChatId } : {}),
      ...(opts.geminiProjectHash ? { geminiProjectHash: opts.geminiProjectHash } : {}),
      ...(opts.geminiProjectRoot ? { geminiProjectRoot: opts.geminiProjectRoot } : {}),
      ...(antigravityProfile ? {antigravityProfile:antigravityProfile.id,
        antigravityProfileLabel:antigravityProfile.label, antigravityProfileHome:antigravityProfile.home} : {}),
      ...(opts.kimiSid ? { kimiSid: opts.kimiSid } : {}),
      ...(opts.kimiSessionDir ? { kimiSessionDir: opts.kimiSessionDir } : {}),
      ...(isCodexRuntime && (kind.endsWith('-resume') || opts.codexResumePicker || (opts.useResume && !opts.codexSid)) ? { codexAllowMtimeFallback: true } : {}),
      ...(opts.userRenamed ? { userRenamed: true } : {}),
      ...(opts.autoTitleGenerated ? { autoTitleGenerated: true } : {}),
      ...(opts.branchSourceSessionId ? { branchSourceSessionId: String(opts.branchSourceSessionId) } : {}),
      ...(Number.isInteger(Number(opts.branchIndex)) && Number(opts.branchIndex) > 0
        ? { branchIndex: Number(opts.branchIndex) }
        : {}),
      ...(typeof opts.branchAutoTitlePending === 'boolean'
        ? { branchAutoTitlePending: opts.branchAutoTitlePending }
        : {}),
      // Spec 3 · W3 resume bug fix (a)：resume 启动时立即写入已知 ccSessionId，
      // 不等 Stop hook 第一次回调。否则 spawn 到第一次 Stop 之间 (~数秒) 卡片视图
      // 拿不到 ccSessionId → IPC parse-session-transcript 返 'transcript not found' → 空白。
      // 普通新建（非 resume）opts.resumeCCSessionId 为 undefined，info.ccSessionId 也为 undefined，
      // _toPublic 的 `info.ccSessionId !== undefined` 检查会跳过该字段，行为不变。
      ...(opts.resumeCCSessionId ? { ccSessionId: opts.resumeCCSessionId } : {}),
      ...(claudePtyLaunch && claudePtyLaunch.sessionId ? { ccSessionId: claudePtyLaunch.sessionId } : {}),
      // 分支的 resumeTranscriptPath 是「源会话」的记录，只给原生 thread/fork 当参数用。
      // 终端里的 `codex fork` 会开一条新线程：预先写上源路径，CodexTap 就把分支绑到
      // 源 rollout、登记源的线程 id，新线程的 hook 全被当成外来会话丢弃（2026-09-26 实测）。
      ...(opts.resumeTranscriptPath && !ptyCodexForkLaunch ? { transcriptPath: opts.resumeTranscriptPath } : {}),
      // 恢复时 renderer 会把旧会话元数据与新会话合并；原生时代留下的后端与
      // 快照必须显式清空，否则 PTY 会话会被当成原生会话去读状态。
      // 非 PTY 会话显式写空：agentRuntime 会落盘，原生回退模式下恢复时不能从休眠卡片上继承 'pty'。
      ...(isPtyAgent ? { runtimeBackend: null, nativeRuntime: null, agentRuntime: 'pty' } : { agentRuntime: null }),
    };

    // groupChatReady：群聊"快路径"缓存，CLI 首次 ready 后置 true，
    //   后续 groupChatWatcher.sendToPty 跳过 8s/8s/5s 硬 sleep；活性兜底失败时重置 false。
    // groupChatLastActivity：PTY 最近一次产出输出的 ms 时间戳，用于活性兜底判断。
    let terminalSnapshot = null;
    try {
      terminalSnapshot = new TerminalSnapshot({ cols: 120, rows: 30, scrollback: 10000 });
    } catch (error) {
      // Dependency/init failure must not prevent the CLI from starting. The old
      // The terminal ring remains available as an explicit degraded fallback.
      console.warn('[terminal-snapshot] init failed, using terminal ring fallback:', error && error.message);
    }
    const replaced = this.sessions.get(id);
    // 修订 6 K3（m10）：每个真实 PTY 一块当前屏幕，首个输出前登记；遮挡识别只读它，不读历史 ring。
    require('./channel/screen').trackPty(ptyProcess, { cols: 120, rows: 30 });
    // 负责人 #1448 ②：受管会话起终端留痕（谁在交接中途另起了终端）。
    if (this._channelController?.has(id)) {
      const cs = this._channelController.getState(id) || {};
      console.warn(`[channel] pty spawn ${String(id).slice(0, 8)} pid=${ptyProcess?.pid} channel=${cs.channel} phase=${cs.phase} step=${cs.step} caller=${String(new Error().stack || '').split('\n').slice(2, 8).map(l => l.trim().replace(/^at /, '').replace(/\(?[A-Za-z]:[\\/][^()]*[\\/]([^\\/()]+:\d+)(?::\d+)?\)?$/, '($1)')).join(' < ').slice(0, 600)}`);   // 审查 #1771 P2-1：只留文件名:行号，不打本机全路径
    }
    // 负责人 #1367：记下这个终端的启动时刻，首条投递前判断「刚启动、启动画面还没稳」（agy 公告横幅会清空输入框）。
    try { ptyProcess.hubStartedAt = Date.now(); } catch {}
    // 评审 m20 P2：Claude 终端句柄带上这次启动实际用的会话 id，交接核对同 id 只认它，不退回会话信息里的旧 id。
    if (claudePtyLaunch?.sessionId) { try { ptyProcess.channelLaunchSessionId = claudePtyLaunch.sessionId; } catch {} }
    if (channelPlan.primary === 'structured') {
      this._captureChannelProcessTree(ptyProcess);
      if (isNativeCodex || isNativeClaude || isAcp || isAgyStructured) {
        ptyProcess.on('state', () => this._captureChannelProcessTree(ptyProcess));
      }
    }
    if (replaced?.channelDetached) { try { replaced.terminalSnapshot?.dispose(); } catch {} }
    this.sessions.set(id, {
      info,
      pty: ptyProcess,
      ...(isGemini ? {antigravityEnv:{...sessionEnv}} : {}),
      codexEditorInput,
      nativeRuleCoverage: require('./native-rule-coverage').captureNativeRuleCoverage({
        kind:isNativeClaude||isDeepSeekClaude?'claude':isCodexRuntime?'codex':kind.replace(/-resume$/,''),cwd:spawnCwd,
        env:isAcp?ptyProcess.options.launch.env:isAgyStructured?(ptyProcess.options?.launch?.env || sessionEnv):sessionEnv,
        claudeSettingsFile:isNativeClaude?ptyProcess.options.settingsFile:null,settingSources:opts.settingSources,
        codeagentConfigDir:codeagentConfig?codeagentConfig.configDir:null}),
      codexMcpEntries: effectiveCodexMcpProfile !== 'none' && Array.isArray(opts.codexMcpEntries)
        ? opts.codexMcpEntries.map((entry) => ({ ...entry, env: { ...(entry.env || {}) } }))
        : [],
      codexPinnedMcpEntries: Array.isArray(opts.codexPinnedMcpEntries)
        ? opts.codexPinnedMcpEntries.map((entry) => ({ ...entry, env: { ...(entry.env || {}) } }))
        : [],
      // Claude 群聊的 research / 通信 MCP 在 CLI 原地 relaunch 时也要继续存在。
      claudeMcpConfigFile: typeof opts.mcpConfigFile === 'string' ? opts.mcpConfigFile : null,
      pendingTimers,
      ringBuffer: replaced?.channelDetached ? String(replaced.ringBuffer || '') : '',
      terminalSnapshot,
      // Codex's inline TUI uses partial-region scrolls that xterm.js drops
      // instead of committing to scrollback. Transform once at the shared PTY
      // boundary so the renderer, terminal-ring fallback, and TerminalSnapshot all see
      // the same lossless terminal stream. Legacy DeepSeek runs Claude and is
      // deliberately excluded; new DeepSeek uses the Codex runtime.
      terminalOutputRewriter: isCodexRuntime && !isNativeCodex ? new CodexXtermScrollbackRewriter({
        cols: 120,
        rows: 30,
        // On Windows, ConPTY consumes Codex's original region-scroll command
        // before node-pty sees it and emits a synchronized home-based repaint.
        // The rewriter handles that serialized form as well as raw VT streams.
        conptySerialized: process.platform === 'win32',
      }) : null,
      outputDelivery: null,
      lastOutputSeq: 0,
      groupChatReady: false,
      groupChatLastActivity: 0,
      // Monotonic PTY output counter for group-chat transport watchdogs.
      // `groupChatLastActivity` is a timestamp and must not be used as a byte
      // delta (a long-standing mismatch that made a continuously repainting
      // Codex input box look "active" forever while the prompt was still
      // waiting for Enter).
      groupChatOutputBytes: 0,
      // Main-process semantic lifecycle cursor shared by ordinary-session
      // status and group-chat submit acknowledgement.  PTY repaint is not
      // enough to prove that an agent actually started a turn.
      agentTurnStartSeq: 0,
      agentTurnStartedAt: 0,
      agentTurnStartSource: null,
      startedAt: now,
      lastInputAt: 0,
      lastOutputAt: 0,
      suspendRequestedAt: 0,
      suspendReason: null,
    });
    // 直接起的 agy：把启动进度挂上会话（之后的变化由 _spawnAgyDirect 推送）。
    if (ptyProcess.lastLaunchProgress) {
      const progress = ptyProcess.lastLaunchProgress;
      info.launchProgress = progress && ['starting', 'slow'].includes(progress.state) ? progress : null;
    }

    const deliverTerminalData = (terminalData) => {
      if (!terminalData) return;
      const current = this.sessions.get(id);
      if (!current || current.pty !== ptyProcess) return;
      this._appendToRingBuffer(id, terminalData);
      this._outputSeq += 1;
      const seq = this._outputSeq;
      current.lastOutputSeq = seq;
      if (current.terminalSnapshot) current.terminalSnapshot.write(terminalData, seq);
      this.onData(id, terminalData, seq);
      this.emit('output', { sessionId: id, seq, data: terminalData });
      this._channelController?.noteOutput(id);
    };

    this.sessions.get(id).outputDelivery = new PtyOutputDelivery({
      emit: deliverTerminalData,
      rewriter: this.sessions.get(id).terminalOutputRewriter,
      onError: error => console.warn('[pty-output] terminal adapter failed:', error.message),
    });

    ptyProcess.onData((data) => {
      const entry = this.sessions.get(id);
      // 留痕（负责人 #1451）：PTY 发出的终端查询与收到的应答计数，核对交接中新终端是否等不到 ESC[c / ESC[6n 的回答
      if (typeof data === 'string' && data.includes('\x1b[')) {
        const q = ptyProcess.hubProto ||= { c: 0, n6: 0, r: 0, firstAt: Date.now() };
        q.c += data.split('\x1b[c').length - 1; q.n6 += data.split('\x1b[6n').length - 1;
      }
      // 负责人 #1597/#1692：真实 PTY 的 ConPTY 启动 DA1、PSReadLine 光标位置查询没人答时主进程代答（见 core/channel/da-fallback.js）。
      // 不限受管会话：卡片视图里的普通 PTY 会话（如 Claude 负责人）也没人答（abc 真机 Claude 启动卡住）。原生 / ACP 只显示不代答。
      if (!isNativeClaude && !isNativeCodex && !isAcp && !isAgyStructured) require('./channel/da-fallback').onPtyOutput(ptyProcess, data, { onAnswer: kind => { const q = ptyProcess.hubProto; if (q) { const k = kind === 'dsr' ? 'hubDsr' : 'hubDa'; q[k] = (q[k] || 0) + 1; } } });
      if (isNativeClaude || isNativeCodex) {
        // Display only, the same backstage contract Codex native sessions get.
        // Native items remain the single source of runtime state, so these
        // bytes must not feed activity counters, the CLI-ready detector or the
        // scrollback rewriter -- only the terminal pane.
        if (entry && entry.pty === ptyProcess) deliverTerminalData(data);
        return;
      }
      // Match the exit-path id-reuse guard: late bytes from an old PTY must
      // never mutate the replacement session's rewriter or terminal state.
      if (!entry || entry.pty !== ptyProcess) return;
      entry.codexEditorInput?.onOutput(data);
      entry.groupChatLastActivity = Date.now();
      entry.groupChatOutputBytes += Buffer.byteLength(String(data || ''), 'utf8');
      entry.lastOutputAt = entry.groupChatLastActivity;
      entry.outputDelivery.write(data);
    });

    ptyProcess.onExit((exitInfo) => {
      codexEditorInput?.dispose();
      if (isNativeClaude && !ptyProcess.closed) {
        // Keep the managed session and its unknown receipt available for explicit recovery.
        return;
      }
      const entry = this.sessions.get(id);
      if (entry && entry.pty === ptyProcess) entry.outputDelivery?.close();
      Promise.resolve(this._handlePtyExit(id, ptyProcess, exitInfo)).catch(error => {
        console.error('[session-release] history flush failed; ownership retained:', error);
        ptyProcess.emit?.('action-error', '历史保存失败，尚未释放会话：' + error.message);
      });
    });

    if (isNativeCodex || isAcp || isAgyStructured) {
      if (isNativeCodex) Object.assign(ptyProcess.options, buildNativeCodexOptions(info, opts, sessionEnv));
      if (followsGlobalAccount) ptyProcess.options.accountOptions = (_target,env) => {
        const network = require('./codex-exit-network');
        network.applyEnvironment(env, network.checkedEnvironmentSync(_target) || codexSharedEnv);
        const context = require('./agent-user-context').syncNativeUserContext({kind:'codex',nativeHome:env.CODEX_HOME,env,dataDir:getHubDataDir()});
        info.userContextWarning = context?.warning || null;
        ensureCodexCwdTrusted(info.cwd,env.CODEX_HOME);
        const next=buildNativeCodexOptions(info,opts,env);
        return {processArgs:next.processArgs,threadParams:next.threadParams,turnParams:next.turnParams};
      };
      const publish = () => {
        if (this.sessions.get(id)?.pty !== ptyProcess) return;
        this.emit('codex-session-updated', this._toPublic(info));
      };
      // Provider CLIs (DSH today) report their own per-request usage: the sum is
      // the session's consumption, the newest request is the live context fill.
      ptyProcess.on('usage', usage => {
        if (!isProviderCli || !usage?.context || this.sessions.get(id)?.pty !== ptyProcess) return;
        const window = Number(usage?.context?.window), used = Number(usage?.context?.used);
        if (window > 0) info.contextEffectiveMax = window;
        if (Number.isFinite(used) && used >= 0) info.contextUsed = used;
        if (window > 0 && Number.isFinite(info.contextUsed)) info.contextPct = info.contextUsed / window * 100;
        if (usage?.total) this.emit('session-token-usage', { sessionId: id, total: usage.total, source: 'dsh-native' });
        publish();
      });
      // Background jobs are outside the visible tool row: a long silence is
      // work in progress, so the composer needs their count and labels.
      ptyProcess.on('jobs', jobs => {
        if (!isProviderCli || this.sessions.get(id)?.pty !== ptyProcess) return;
        info.backgroundJobs = jobs; publish();
      });
      ptyProcess.on('state', (runtime) => {
        require('./native-state-info').applyRuntimeState(info, runtime, isProviderCli);
        info.status = ['starting','running','waiting'].includes(runtime.state) ? 'running' : 'idle';
        info.connectionIssue = null;
        const entry = this.sessions.get(id);
        if (entry) entry.groupChatReady = runtime.connection === 'connected';
        if (runtime.completedAt) info.lastCompletedAt = runtime.completedAt;
        publish();
        if (followsGlobalAccount && !ptyProcess.accountSwitch && (runtime.state === 'idle' || ['completed','failed','interrupted'].includes(runtime.state))) {
          setImmediate(() => {
            if (!ptyProcess.closed) this._syncCodexAccount(ptyProcess,info).catch(error=>ptyProcess.emit('action-error',error.message));
          });
        }
      });
      ptyProcess.on('account-changed', account => {
        info.codexProfile=account.id;info.codexProfileLabel=account.label;info.nativeActionError=null;
        if (!info.codexSid && !info.transcriptPath) info.codexSessionsRoot=path.join(account.home,'sessions');
        publish();
      });
      // W-A：Antigravity 引擎声明的斜杠命令（available_commands_update）
      ptyProcess.on('commands', list => { info.acpCommands = Array.isArray(list) ? list : []; publish(); });
      ptyProcess.on('bound', bound => {
        if (isAgyStructured) applyAgyBound(info, bound, ptyProcess.options?.launch?.env || sessionEnv);
        else if (isAcp) {
          info.acpSid = bound.threadId;
          if (bound.capabilities) info.acpCapabilities = bound.capabilities;
          if (bound.configOptions) {
            info.acpConfigOptions = bound.configOptions;
            info.effort = bound.configOptions.find(o => o.category === 'thought_level')?.currentValue || null;
          }
        } else info.codexSid = bound.threadId;
        this._refreshOpenIdentity(id);
        if (bound.cwd) info.cwd = bound.cwd;
        if (Object.hasOwn(bound, 'path')) info.transcriptPath = bound.path;
        if (bound.model) info.currentModel = {id:bound.model,displayName:bound.model};
        if (bound.reasoningEffort) info.effort = bound.reasoningEffort;
        if (bound.codexSpeedTier) info.codexSpeedTier = bound.codexSpeedTier;
        publish();
      });
      ptyProcess.on('thread-reset', () => { info.codexSid=null; info.transcriptPath=null; publish(); });
      ptyProcess.on('choices', choices => { info.nativeThreadChoices = choices; publish(); });
      ptyProcess.on('migration-draft', text => { info.nativeMigrationDraft=text; publish(); });
      ptyProcess.on('renamed', name => { info.title = name; publish(); });
      // ACP 原生自动标题（session_info_update）：只替换 Hub 的通用默认名，用户或 Hub 自动起过的名字不覆盖。
      ptyProcess.on('native-title', ({ title } = {}) => {
        // 与其他外部标题同一套判断：用户改过名、Hub 自动起过名、群聊成员、占位标题都不覆盖。
        if (!require('./session-title-guards').shouldAcceptExternalSessionTitle(info, title)) return;
        info.title = title; publish();
      });
      ptyProcess.on('lifecycle', event => {
        if (info.runtimeBackend === 'agy-acp' && this.sessions.get(id)?.pty === ptyProcess) {
          const controller = this._channelController;
          if (event.type === 'prompt-submitted') controller?.confirmSubmitted(id, event.clientSubmissionId, {
            ok: true, sendStatus: 'ok', mode: 'acp', acknowledgementSource: 'agy-acp',
            threadId: event.threadId, turnId: event.turnId, clientSubmissionId: event.clientSubmissionId,
          });
          else if (event.type === 'turn-error' && event.confirmedRejected) controller?.withdrawSubmitted(id, event.clientSubmissionId, {
            ok: true, sendStatus: 'recovery-owned', recoveryOwned: true, confirmedRejected: true,
            uncertain: false, message: event.message,
          });
        }
        this.emit('codex-lifecycle',event);
      });
      ptyProcess.on('submission-queue', (stage, submissionId) => {
        if (info.runtimeBackend !== 'agy-acp' || this.sessions.get(id)?.pty !== ptyProcess) return;
        const controller = this._channelController;
        if (stage === 'accepted') controller?.confirmSubmitted(id, submissionId);
        else if (stage === 'withdrawn') controller?.withdrawSubmitted(id, submissionId);
        else controller?.noteNativeQueue(id, submissionId, stage === 'queued');
      });
      // 内容更新通知渲染层：两次之间至少隔 80 ms（合批不变），但空闲后的第一块立刻发（前沿触发）。
      // Antigravity 正文约 300 ms 来一块，固定等 80 ms 等于每块都白等（2026-12-02 实测主进程段 p50 107 ms）。
      let contentTimer=null,contentSentAt=0;
      ptyProcess.on('items',()=>{
        if(contentTimer)return;
        contentTimer=setTimeout(()=>{
          contentTimer=null;
          contentSentAt=Date.now();
          if (LT.enabled) LT.trace('main-content-updated', { sid: id, rev: ptyProcess.contentRevision });
          if(this.sessions.get(id)?.pty===ptyProcess)this.emit('codex-content-updated',
            {sessionId:id,threadId:ptyProcess.threadId,turnId:ptyProcess.runtime.turnId,
              epoch:ptyProcess.runtime.epoch,revision:ptyProcess.contentRevision});
        },Math.max(0,80-(Date.now()-contentSentAt)));
        contentTimer.unref?.();
      });
      ptyProcess.once('exit',()=>{if(contentTimer)clearTimeout(contentTimer);contentTimer=null;});
      ptyProcess.on('action-error', message => {
        info.nativeActionError = message; publish();
      });
      ptyProcess.on('diagnostic', message => console.warn('[codex-native]',id,message));
      ptyProcess.on('account-quota', event => {
        if(isNativeCodex && this.sessions.get(id)?.pty===ptyProcess)
          this.emit('codex-account-quota',{sessionId:id,...event});
      });
      ptyProcess.on('backstage-updated', event => {
        if (this.sessions.get(id)?.pty === ptyProcess) this.emit('codex-backstage-updated', {sessionId:id,...event});
      });
      ptyProcess.on('usage', usage => {
        // their own (see the dsh-native listener above) and must not be
        // re-published here as codex-app-server usage.
        if (isNativeCodex) this.emit('session-token-usage', { sessionId: id, total: usage && usage.total });
        const total = usage && usage.last;
        if (total && typeof total.totalTokens === 'number') info.contextUsed = total.totalTokens;
        if (usage && usage.modelContextWindow) {
          info.contextEffectiveMax = usage.modelContextWindow;
          info.contextPct = info.contextUsed / usage.modelContextWindow * 100;
        }
        publish();
      });
      // Deferral lets the normal session-created IPC finish before native updates.
      if (ptyProcess.sharedRuntime || ptyProcess.runtime.connection !== 'unstarted') queueMicrotask(() => ptyProcess.start().catch(error => {
        console.warn('[codex-native] start failed:',id,error.message);
      }));
      if (channelPlan.primary === 'structured') this._registerChannel(id, kind, info, ptyProcess, channelPlan, { opts, cwd: spawnCwd, env: sessionEnv });
      return this._toPublic(info);
    }

    if (kind === 'powershell' && IS_WIN_PTY && !accountLogin) {
      ptyProcess.write('Set-PSReadLineOption -PredictionViewStyle ListView 2>$null; clear' + PTY_ENTER);
    }

    if (isNativeClaude) require('./claude-native-binding').bindClaudeNativeSession(this, id, ptyProcess);
    if (deepseekClaudeLaunch && deepseekClaudeLaunch.notice) {
      const message = deepseekClaudeLaunch.notice;
      setTimeout(() => this.emit('session-notice', { sessionId: id, message, level: 'warning' }), 0);
    }

    const agentPtyLaunch = claudePtyLaunch || codeagentLaunch;
    if (agentPtyLaunch) {
      // 信任框兜底（照搬 8c5c6928）：预写没生效时（.claude.json 损坏 / 只读）才会出现。
      // 绝不盲按回车——Claude Code 默认高亮 "No, exit"。detectClaudeTrustDialog 定位到
      // 「Yes, I trust this folder」那一行给出按键；定位不出来就一个键都不发。
      // 首帧时 ink 还没切 raw 模式，先等 1.2s 再用最新缓冲确认框还在。
      const { detectClaudeTrustDialog, detectTrustDialogInLines, createTrustScreen } = require('./claude-trust-dialog.js');
      let trustDone = false;
      let trustBuf = '';
      let trustTimer = null;
      const pressTrustKeys = (dialog) => {
        trustDone = true;
        console.log(`[trust-dialog] ${id} 自动确认信任框（${kind}，光标行 ${dialog.cursorRow} → 信任行 ${dialog.trustRow}）`);
        dialog.keys.forEach((key, index) => {
          setTimeout(() => { try { ptyProcess.write(key); } catch {} }, index * 80);
        });
      };
      // Code Agent：交给终端模拟器还原屏幕再判断（它的界面框架逐格重画，字节流里拼不出整行字）。
      // 判断节流到 0.4 秒一次，信任框画完后同样再等 1.2 秒、用最新屏幕确认一遍才按键。
      const trustScreen = codeagentLaunch ? createTrustScreen() : null;
      let trustSeenAt = 0;
      const checkTrustScreen = async () => {
        trustTimer = null;
        if (trustDone || !trustScreen) return;
        const dialog = detectTrustDialogInLines(await trustScreen.lines());
        if (trustDone) return;
        if (!dialog) { trustSeenAt = 0; return; }
        if (!trustSeenAt) trustSeenAt = Date.now();
        if (Date.now() - trustSeenAt < 1200) { trustTimer = setTimeout(checkTrustScreen, 400); return; }
        pressTrustKeys(dialog);
        try { trustSub.dispose(); } catch {}
        trustScreen.dispose();
      };
      const trustSub = ptyProcess.onData((d) => {
        if (trustDone) return;
        if (trustScreen) {
          trustScreen.write(d);
          if (!trustTimer) trustTimer = setTimeout(checkTrustScreen, 400);
          return;
        }
        trustBuf = (trustBuf + d).slice(-16000);
        if (trustTimer || !detectClaudeTrustDialog(trustBuf)) return;
        trustTimer = setTimeout(() => {
          trustTimer = null;
          const dialog = detectClaudeTrustDialog(trustBuf);
          if (!dialog) return;
          pressTrustKeys(dialog);
          try { trustSub.dispose(); } catch {}
        }, 1200);
      });
      pendingTimers.push(setTimeout(() => {
        if (trustScreen) trustScreen.dispose();
        if (trustDone) return;
        if (trustTimer) { clearTimeout(trustTimer); trustTimer = null; }
        try { trustSub.dispose(); } catch {}
      }, codeagentLaunch ? 90000 : 45000));

      // 启动横幅安静不代表 PowerShell 已能接收输入；新 PTY 提示符出现后再写，
      // 仍停在空提示符且没有命令回显时最多补一次，重起终端有独立预算。
      if (claudeInlineArgs) console.log('[pty-shell-launch]', id, JSON.stringify({ event: 'inline-launch', at: Date.now() }));
      else require('./pty-shell-launch').scheduleShellLaunch({
        pty: ptyProcess, command: agentPtyLaunch.cmd, pendingTimers,
        // Retry once after the startup input-mode window.
        // 负责人 #1611（m24 #1603）：Claude 启动命令也整段 bracketed paste（与 agy 8665555f 一致）——
        // PSReadLine 2.4.5 逐键输入 598 字符在负载下要几十秒、预测补全污染屏幕致回显误判、补写追加成坏命令。
        retryMs: 6000, bracketedPaste: !codeagentLaunch,
        isCurrent: () => this.sessions.get(id)?.pty === ptyProcess,
        onDiagnostic: event => console.log('[pty-shell-launch]', id, JSON.stringify(event)),
      });
      if (agentPtyLaunch.sessionId) queueMicrotask(() => this._refreshOpenIdentity(id));
      // 同步发出：监听方马上登记闸门，渲染进程随后发来的第一条消息会等它做完。
      if (codeagentLaunch) require('./codeagent-model-picker').resetFailure(id);
      if (codeagentLaunch && shouldPickCodeAgentModel(opts) && codeagentLaunch.settingsModel) {
        try { require('./codeagent-models').appendModelLog(getHubDataDir(), { event: 'pick-skipped', session: String(id).slice(0, 8), account: codeagentPool ? '号池' : '个人',
          model: codeagentLaunch.settingsModel, reason: 'cli-settings', note: '启动参数 --settings 已指定模型（只对这个会话生效、不写配置文件），不开模型菜单' }); } catch { /* 只是日志 */ }
      } else if (codeagentLaunch && shouldPickCodeAgentModel(opts)) this.emit('codeagent-model-pick', { sessionId: id, modelId: codeagentLaunch.model, reason: 'launch' });
      else if (codeagentLaunch && codeagentPickFirst) this.emit('codeagent-model-pick', { sessionId: id, modelId: codeagentPickTarget, reason: 'launch' });
    }

    if (isGemini && !isAgyStructured && !antigravityDirect && !checkedAgyShell) scheduleAgyShell();

    if (isCodexRuntime) {
      // Remove legacy room MCP blocks left by older Hub versions. Current room
      // entries are injected only into this CLI command below.
      ensureCodexMcpEntries(sessionEnv.CODEX_HOME || null, [], CODEX_MANAGED_MCP_NAMES);
      dismissCodexUpdatePrompt(undefined, sessionEnv.CODEX_HOME || null);
      dismissCodexRateLimitDialog(undefined, sessionEnv.CODEX_HOME || null);
      const cv = getConfigValues();
      const codexModel = isDeepSeek
        ? normalizeDeepSeekModel(opts.model)
        : normalizeCodexSessionModel(opts.model || resolveDefaultCodexModel(cv));
      // Codex 的 model_reasoning_effort 是推理深度；fast 则由下面独立的
      // service_tier 控制，两者都不能和 Claude fastMode 混为一谈。
      // 非法值一律回落 max；群聊与普通 Session 一样尊重逐成员的 effort / service_tier。
      const codexReasoningArg = buildCodexReasoningConfigArg(normalizeCodexEffort(opts.effort))
        + buildCodexSpeedTierArg(effectiveCodexSpeedTier)
        + buildCodexContextWindowArg(effectiveContextMax);
      const codexInstructionFile = opts.codexInstructionFile || null;
      let cmd;
      if (opts.channelPtyCommand?.trim() || Array.isArray(opts.channelPtyArgs)) {
        cmd = ' '+(opts.channelPtyCommand?.trim() || 'codex '+opts.channelPtyArgs
          .map(value=>"'"+String(value).replace(/'/g,"''")+"'").join(' '));
        // Preserve the existing unattended PTY permission default unless the
        // adapter supplied an explicit approval/sandbox selection.
        if (!/--(?:dangerously-bypass-approvals-and-sandbox|ask-for-approval|sandbox)|(?:^|\s)-[as](?:\s|$)/.test(cmd)) {
          cmd += ' --dangerously-bypass-approvals-and-sandbox';
        }
      } else if (opts.codexForkSid) {
        cmd = ` codex fork ${opts.codexForkSid} --dangerously-bypass-approvals-and-sandbox --model ${codexModel}${codexReasoningArg}`;
      } else if (opts.useResume && opts.codexSid) {
        // Level 1: precise resume by sid
        cmd = ` codex resume ${opts.codexSid} --dangerously-bypass-approvals-and-sandbox --model ${codexModel}${codexReasoningArg}`;
      } else if (kind.endsWith('-resume') || opts.codexResumePicker) {
        // Native id is unknown: show the picker.  Exact ids must win even when
        // the persisted public kind is "codex-resume" or "deepseek-resume".
        cmd = ` codex resume --dangerously-bypass-approvals-and-sandbox --model ${codexModel}${codexReasoningArg}`;
      } else if (opts.useResume) {
        // Level 2 degradation: no sid recorded → use --last
        cmd = ` codex resume --last --dangerously-bypass-approvals-and-sandbox --model ${codexModel}${codexReasoningArg}`;
      } else {
        // Research mode：完全 bypass approvals + sandbox（含 MCP 工具调用、shell 命令、文件写）
        // 安全约束完全靠 prompt/covenant 软约束（已强化"不要改代码 / 不要 git / 不要删除"）
        // opts.model 让 meeting-create-modal 选定的非默认 model（如 gpt-5.4）生效。
        if (opts.codexBypassApprovals) {
          cmd = ` codex --dangerously-bypass-approvals-and-sandbox --model ${codexModel}${codexReasoningArg}`;
        } else {
          cmd = ` codex --dangerously-bypass-approvals-and-sandbox --model ${codexModel}${codexReasoningArg}`;
        }
        // 注：曾尝试 --no-alt-screen 改善观感，实测无明显改善 + Enter 提交失效 → 撤回。
        // 渲染观感问题改由"持久化 AI 群聊面板"（直接展示干净回答预览）绕过。
      }
      if (opts.memberAccess === 'read') cmd = codexReadOnlyCommand(cmd);
      if (followsGlobalAccount) cmd += ' --no-daemon';
      if (codexAccountRuntime) cmd += ` -c "cli_auth_credentials_store='file'" -c "forced_login_method='chatgpt'"`;
      if (codexPtySqliteHome) cmd += ` -c "sqlite_home='${codexPtySqliteHome}'"`;
      if (codexInstructionFile) {
        cmd += ` -c "model_instructions_file=${codexInstructionFile.replace(/\\/g, '\\\\')}"`;
      }
      const effectiveCodexMcpEntries = effectiveCodexMcpProfile === 'none' ? [] : opts.codexMcpEntries;
      cmd += buildCodexEphemeralMcpArgs([...(effectiveCodexMcpEntries || []), ...(opts.codexPinnedMcpEntries || [])]);
      const allowedGroupMcpNames = [
        ...(effectiveCodexMcpProfile === 'none' ? [] : CODEX_MANAGED_MCP_NAMES),
        ...(Array.isArray(effectiveCodexMcpEntries) ? effectiveCodexMcpEntries.map(entry => entry && entry.name) : []),
      ];
      cmd += buildCodexMcpIsolationArgs(sessionEnv.CODEX_HOME || null, {
        meetingId: opts.meetingId,
        cwd: spawnCwd,
        mcpProfile: effectiveCodexMcpProfile,
        allowedNames: allowedGroupMcpNames,
      });
      if (isCodexRuntime) {
        // hook 是 PTY Codex 的身份与状态来源；部署失败不拦启动，但要在会话上留痕。
        // 个人策略同步进 hooks.json 的守卫一并信任，否则 Codex 0.159 起启动即停在 hook 审核页。
        let trustedHooks = null;
        try { trustedHooks = require('./agent-user-context').codexPolicyHooks(sessionEnv, getHubDataDir()); }
        catch (error) { console.warn('[codex-hooks] 个人策略读取失败，仅信任 Hub hook:', error.message); }
        const hookResult = require('./codex-hook-integration').ensureCodexHookIntegration({
          codexHome: sessionEnv.CODEX_HOME || null,
          trustedHooks,
        });
        info.hookIntegrationWarning = hookResult.errors.length ? hookResult.errors.join('；') : null;
        cmd += ` -c features.hooks=true`;
        try {
          const cliTheme = require('./cli-coldwhite-theme').ensureCodexTheme(sessionEnv, opts.hubUiTheme);
          cmd += ` -c tui.theme=${cliTheme}`;
        } catch (error) { console.warn('[CLI theme] Codex:', error.message); }
      }
      cmd += PTY_ENTER;
      // m10 #1810 / 负责人 #1611：原来「任意输出后 200 ms」就写启动命令——第一块输出是 ConPTY 的 ESC[c 查询，
      // PowerShell 还没出提示符，命令被吞或打乱握手（Codex 冷接 30 s 卡在等待就绪）。改走与 Claude / agy 同一套
      // 认提示符再写、无回显清行重写一次、8 s 兜底的启动调度；写入仍经 _writeManagedCodexLaunch 记启动审计。
      require('./pty-shell-launch').scheduleShellLaunch({
        pty: ptyProcess, command: cmd, pendingTimers, bracketedPaste: true,
        isCurrent: () => this.sessions.get(id)?.pty === ptyProcess,
        write: (command, { trigger }) => this._writeManagedCodexLaunch(id, command, trigger),
        onDiagnostic: event => console.log('[pty-shell-launch]', id, JSON.stringify(event)),
      });

      // picker 模式下把 Filter 从 Cwd 切到 All，让所有目录的历史会话都列出来
      if (kind.endsWith('-resume') || opts.codexResumePicker) {
        this._autoExpandResumePicker(id, ptyProcess, {
          marker: /Resume a previous session|Filter:\s*\[?Cwd\]?/i,
          key: '\x1b[C',   // Right
        });
      }
    }

    if (isKimi) {
      const model = opts.model || DEFAULT_MODEL_BY_KIND.kimi;
      // 首次 OAuth 前，官方 CLI 尚未把 managed K3 alias 写入 config.toml；此时强传
      // `--model kimi-code/k3` 会在 TUI 出现前直接退出，用户反而无法输入 /login。
      // 未配置时先启动原生登录 TUI；OAuth 完成后官方刷新会写入该 alias，后续启动再显式锁 K3。
      let cmd = `${kimiCommandPrefix(sessionEnv)} --yolo${kimiModelArg(model, sessionEnv)}`;
      if (opts.useResume && opts.kimiSid) {
        cmd += ` --session ${quotePtyLiteral(opts.kimiSid)}`;
      } else if (kind === 'kimi-resume' || opts.kimiResumePicker) {
        cmd += ' --session';
      } else if (opts.useContinue) {
        cmd += ' --continue';
      }
      cmd += PTY_ENTER;
      let sent = false;
      let debounceTimer = null;
      const watcher = ptyProcess.onData(() => {
        if (sent) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (sent) return;
          sent = true;
          watcher.dispose();
          const s = this.sessions.get(id);
          if (s) s.pty.write(cmd);
        }, 200);
      });
      const safetyTimer = setTimeout(() => {
        if (sent) return;
        sent = true;
        watcher.dispose();
        if (debounceTimer) clearTimeout(debounceTimer);
        const s = this.sessions.get(id);
        if (s) s.pty.write(cmd);
      }, 3000);
      pendingTimers.push(safetyTimer);

      // picker 模式下按 Ctrl+A 展开全部会话（默认只列当前目录）。
      // marker 必须够窄：这两条只在 picker 的页脚/空态里出现。曾经把 `Sessions\b`
      // 也算作命中，但那个词在正常输出里也可能出现，一旦误判就会往用户的实时会话里
      // 打进一个 Ctrl+A（TUI 里通常是行首/全选），属于可见的干扰。
      if (kind === 'kimi-resume' || opts.kimiResumePicker) {
        this._autoExpandResumePicker(id, ptyProcess, {
          marker: /Ctrl\+A\s+all|No sessions found/i,
          key: '\x01',   // Ctrl+A
        });
      }
    }

    this._refreshOpenIdentity(id);
    if (channelPlan.primary === 'structured') this._registerChannel(id, kind, info, ptyProcess, channelPlan, { opts, cwd: spawnCwd, env: sessionEnv });
    return { ...info };
  }

  _channelPlan(kind, opts = {}, freshLaunch = false, { webRoute = false } = {}) {
    const registry = require('./channel/registry');
    if (!registry.supportsStructured(kind) || webRoute || opts.channelPrimary === 'none') return { primary: null, runtime: null };
    let primary = ['structured', 'pty'].includes(opts.channelPrimary) ? opts.channelPrimary : null;
    let enabled = false;
    try { enabled = registry.structuredEnabledFor(kind, getConfig().structuredPrimary); } catch {}
    // 真实 agy 实测结构化用量不高于终端（0.99 倍），成员、AI 派活、已存盘 aiTerminalOnly 的会话与本人会话同样按开关走结构化。
    if (!primary && freshLaunch) primary = enabled ? 'structured' : null;
    if (!primary) return { primary: null, runtime: null };
    if (primary === 'structured' && !enabled && !opts.channelRuntime) {
      const plan = this._channelPlan(kind, { ...opts, channelRuntime: 'pty', channelManual: false }, freshLaunch);
      return { ...plan, reason: 'switch-off' };
    }
    // 自动兜底到终端的回结构化再试一次（修订 2 第 8 条）。
    const restoredPty = opts.channel === 'pty' && opts.channelManual === true;
    const runtime = ['structured', 'pty'].includes(opts.channelRuntime) ? opts.channelRuntime
      : primary === 'structured' && !restoredPty ? 'structured' : 'pty';
    // m11 #177（修订 5 B6）：适配器建会话前判断这次能不能走结构化（Antigravity：旧 Gemini 历史、终端分支、目录里没有的模型等），
    if (runtime === 'structured' && !opts.channelRuntime) {
      const verdict = registry.structuredEligibility(kind, opts, {});
      if (verdict.ok === false) {
        const plan = this._channelPlan(kind, { ...opts, channelRuntime: 'pty', channelManual: false }, freshLaunch);
        return { ...plan, reason: verdict.reason || 'not-eligible' };
      }
    }
    return { primary, runtime, reason: opts.channelReason || null,
      epoch: Number.isSafeInteger(opts.channelEpoch) ? opts.channelEpoch : 0,
      handoff: opts.channelHandoff && typeof opts.channelHandoff === 'object' ? opts.channelHandoff : null,
      fence: Number.isSafeInteger(opts.channelFence) ? opts.channelFence : 0,
      manual: runtime === 'pty' && (opts.channelRuntime ? opts.channelManual === true : restoredPty) };
  }

  // 写锁键：沿用 session-open-ownership.nativeKeys 的格式；还没有原生 id 时用 hub:<id>，绑定后换绑。
  _channelKey(id, kind, info) {
    try {
      const keys = require('./session-open-ownership').nativeKeys(String(kind || '').replace(/-resume$/, ''), {
        resumeCCSessionId: info.ccSessionId || undefined, codexSid: info.codexSid || undefined,
        codexSessionsRoot: info.codexSessionsRoot || undefined, geminiChatId: info.geminiChatId || undefined,
        antigravityProfileHome: info.antigravityProfileHome || undefined,
      }, { ...process.env, ...(info.claudeConfigDir ? { CLAUDE_CONFIG_DIR: info.claudeConfigDir } : {}) });
      if (keys[0]) return keys[0];
    } catch {}
    return 'hub:' + id;
  }

  // 随句柄生命周期走；不放 ctx）。已拍过的 PID 不重拍；三家共用这一处，适配器不各自加定时器。
  _captureChannelSnapshots(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    const tree = require('./channel/process-tree');
    s.channelSnapshots ||= new Map();
    for (const pid of this.channelPids(sessionId).all) {
      if (s.channelSnapshots.has(pid)) continue;
      s.channelSnapshots.set(pid, tree.snapshot(pid).catch(() => null));
    }
  }

  _registerChannel(id, kind, info, ptyProcess, plan, launch = {}) {
    try { setImmediate(() => { try { this._captureChannelSnapshots(id); } catch {} }); } catch {}
    const controller = this.getChannelController();
    // 适配器 ctx.options：构建结构化 session 用的启动参数。
    const entry = this.sessions.get(id);
    if (entry) entry.channelLaunch = { kind, opts: launch.opts || {}, cwd: launch.cwd, env: launch.env };
    const existing = controller.getState(id);
    try {
      if (existing) {
        // 交接 / 重连换上了新进程：控制器的状态保留，只补登持有进程并刷新键。
        controller.bindHolder(id, this._channelHolder(ptyProcess));
        controller.onIdChange(id, this._channelKey(id, kind, info));
        info.channel = existing.channel; info.channelFence = existing.fence;
      } else {
        controller.register(id, { kind, channel: plan.runtime || 'pty', channelPrimary: plan.primary, key: this._channelKey(id, kind, info),
          fence: Number(plan.fence) || 0, manual: plan.manual === true, epoch: Number(plan.epoch) || 0, handoff: plan.handoff || null });
        controller.bindHolder(id, this._channelHolder(ptyProcess));
      }
    } catch (error) {
      // 写锁拿不到（上次的写入方还没核对清楚）：会话照常打开，输入进待发箱，状态行提示原因。
      info.channelReason = error.code === 'LEASE_UNRECONCILED' || error.code === 'LEASE_HELD'
        ? '上次的写入方还没核对清楚，暂不发送' : '通道登记失败：' + error.message;
      console.warn('[channel] register failed:', id, error.message);
    }
    if (plan.runtime === 'structured' && typeof ptyProcess.on === 'function') {
      const note = () => { if (this.sessions.get(id)?.pty === ptyProcess) this._channelController?.noteOutput(id); };
      for (const event of ['item', 'items', 'data', 'usage']) ptyProcess.on(event, note);
    }
    // m9：适配器在建会话时登记原生 id 换绑回调（/clear、conversation_reset）。
    try { const adapter = require('./channel/registry').adapterFor(kind); adapter?.bindIdChange?.(controller._ctx(controller.states.get(id)), ptyProcess); }
    catch (error) { console.warn('[channel] bindIdChange failed:', id, error.message); }
    // 结构化进程意外断开：交给兜底策略（重连 1 次，10 分钟内第 2 次转终端），不再让发送方直接报错。
    if (plan.runtime === 'structured' && typeof ptyProcess.on === 'function') {
      let wasConnected = false;
      // 启动阶段失败（connecting → disconnected，从没连上过）：适配器声明 startupFailureFallback 的（Antigravity）同样交给兜底，
      // 不再停在红字空卡片。Claude / Codex 启动失败多是「原 Hub 仍持有会话」这类必须由用户处理的原因，保持原样。
      let startupFallback = false;
      try { startupFallback = require('./channel/registry').adapterFor(kind)?.startupFailureFallback === true; } catch {}
      let lastConnection = ptyProcess.runtime?.connection || null;
      let lastState = ptyProcess.runtime?.state || null;
      let lastStopping = !!ptyProcess.runtime?.cancellation;
      let pendingEpoch = null;
      // AcpSession 在会话建好（snapshot）时就报 connected，之后还要设模型 / 思考档 / 模式（bootstrapping）：
      // 这段失败仍算启动失败。启动完成的标志是 bootstrapping 结束后的 bound 回执。
      const markConnected = () => { if (ptyProcess.runtime?.connection === 'connected' && !ptyProcess.bootstrapping) wasConnected = true; };
      ptyProcess.on('bound', markConnected);
      // 打开即可输入：Antigravity 在 bootstrapping 结束的 bound 回执才算就绪，放行启动期间排的话。
      ptyProcess.on('bound', () => {
        if (ptyProcess.runtime?.connection === 'connected' && !ptyProcess.bootstrapping && this.sessions.get(id)?.pty === ptyProcess) {
          this._channelController?.noteStructuredState?.(id, { connected: true });
        }
      });
      ptyProcess.on('state', (runtime, previous) => {
        if (!runtime) return;
        const before = previous?.connection || lastConnection;
        const stateBefore = previous?.state || lastState;
        const stoppingBefore = lastStopping;
        lastConnection = runtime.connection; lastState = runtime.state; lastStopping = !!runtime.cancellation;
        // 打开即可输入：连上就放行启动期间排进待发箱的话；从没连上就断了（启动失败）推一次状态，卡片显示「重试」。
        const ctl = this._channelController;
        if (runtime.connection === 'connected') {
          markConnected();
          if (before !== 'connected' && this.sessions.get(id)?.pty === ptyProcess) ctl?.noteStructuredState?.(id, { connected: true });
          return;
        }
        if (runtime.connection !== 'disconnected') return;
        if (!wasConnected && before === 'connecting' && this.sessions.get(id)?.pty === ptyProcess) {
          ctl?.noteStructuredState?.(id, { connected: false, reason: runtime.reason || null });
        }
        // 用户正在停止它（停止请求还在）时进程退出不算掐断（#234 必改 2）。
        if (!ptyProcess._turnCutAt && require('./channel/turn-cut').turnCutOnDisconnect({ wasConnected, stateBefore, stoppingBefore,
          stoppingNow: !!runtime.cancellation || !!ptyProcess.cancellation })) ptyProcess._turnCutAt = Date.now();
        if (wasConnected) {
          wasConnected = false;
          this._notifyStructuredExit(id, ptyProcess, runtime.reason || '结构化进程断开');
        } else if (startupFallback && ['connecting', 'connected'].includes(before)) {
          // 启动失败时 AcpSession 先关子进程（一条笼统的「连接已关闭」），随后才写入真实原因：等这一拍再读原因。
          // 锁定失败那一代：这一拍里已经重连（代次变了或又连上）就不再通知。
          const failedEpoch = runtime.epoch;
          if (pendingEpoch === failedEpoch) return;
          pendingEpoch = failedEpoch;
          setImmediate(() => {
            if (pendingEpoch === failedEpoch) pendingEpoch = null;
            const now = ptyProcess.runtime;
            if (now?.epoch !== failedEpoch || now?.connection !== 'disconnected') return;
            this._notifyStructuredExit(id, ptyProcess, now.reason || runtime.reason || '结构化启动失败');
          });
        }
      });
      ptyProcess.on('exit', () => this._notifyStructuredExit(id, ptyProcess, '结构化进程退出'));
    }
  }

  _notifyStructuredExit(id, ptyProcess, reason) {
    const turnCutAt = ptyProcess._turnCutAt || null;
    ptyProcess._turnCutAt = null; // 同一个驱动对象重连后复用：这次断线只用一次
    // 停止超时强杀（acp-session 记下的）：预期内断开，重连但不计入 10 分钟自动降级配额。只用一次。
    const stopTimeout = !!ptyProcess._stopTimeoutAt && Date.now() - ptyProcess._stopTimeoutAt < 60_000;
    ptyProcess._stopTimeoutAt = null;
    const entry = this.sessions.get(id);
    // 进程已退出：随它进行的回合也结束了。结构化的回合结束信号随进程一起丢了，不清会一直「工作中」，
    // 断线续跑也会误以为「重连后已经在干活」而不续（12-02 真机 3/3 复现）。
    if (entry && entry.pty === ptyProcess && turnCutAt && entry.agentTurnActive) { entry.agentTurnActive = false; entry.agentTurnId = null; }
    if (!entry || entry.pty !== ptyProcess || ptyProcess.closed || entry.suspendRequestedAt || entry.closeRequestedAt || entry.channelSwitch) return;
    if (ptyProcess.runtime?.connection === 'unstarted') return;  // 懒启动还没开始，谈不上失败
    const controller = this._channelController;
    if (!controller?.has(id)) return;
    // 同一个子进程的 exit 与 disconnected 两个通知只算一次失败。控制器忙时也不丢：排队后按 PID 判断是不是当前写入方。
    // 启动失败时子进程可能根本没起来（PID 为空）：按连接代次去重，同一次启动只通知一次。
    const pid = Number(ptyProcess.runtime?.childPid || ptyProcess.pid) || 0;
    const key = pid ? 'pid:' + pid : 'epoch:' + (ptyProcess.runtime?.epoch ?? 0);
    if (ptyProcess._channelExitNotifiedKey === key) return;
    ptyProcess._channelExitNotifiedKey = key;
    controller.onStructuredExit(id, { reason, dead: true, pid: pid || null, turnCutAt, ...(stopTimeout ? { expected: 'stop-timeout' } : {}) }).catch(error => console.warn('[channel] fallback failed:', id, error.message));
  }

  _channelForget(sessionId, entry) {
    if (!this._channelController?.has(sessionId)) return;
    if (entry?.suspendReason === 'channel-switch') return;
    this._channelController.unregister(sessionId);
  }

  _channelHolder(ptyProcess) {
    const pid = Number(ptyProcess?.runtime?.childPid || ptyProcess?.pid);
    return pid > 0 ? { pid, birth: Date.now() } : {};
  }

  _handlePtyExit(sessionId, ptyProcess, exitInfo) {
    const shutdownWaiter = this._shutdownExitWaiters.get(sessionId);
    const isShutdownExit = !!(shutdownWaiter && shutdownWaiter.pty === ptyProcess);
    const entry = this.sessions.get(sessionId);
    // Guard against id reuse: if a fresh session has already taken this id
    // (e.g., via restart-session reusing old.id), the entry's pty will be the
    // new one. Never delete that replacement when the old PTY exits late.
    if (!entry || entry.pty !== ptyProcess) {
      if (isShutdownExit) {
        this._shutdownExitWaiters.delete(sessionId);
        shutdownWaiter.resolve(exitInfo || null);
      }
      return false;
    }
    if (this._channelController?.has(sessionId)) {
      const cs = this._channelController.getState(sessionId) || {};
      console.warn(`[channel] pty exit ${String(sessionId).slice(0, 8)} pid=${ptyProcess?.pid} code=${exitInfo?.exitCode ?? '?'} sig=${exitInfo?.signal ?? '?'} channel=${cs.channel} phase=${cs.phase} step=${cs.step} switch=${!!entry.channelSwitch} close=${!!entry.closeRequestedAt} suspend=${entry.suspendReason || ''} proto=${JSON.stringify(ptyProcess?.hubProto || null)}`);
    }
    if (entry.channelSwitch && !entry.closeRequestedAt) { this._detachForChannel(sessionId, entry, exitInfo); return false; }
    if (entry.attachedPty) this._endAttachedPty(sessionId, entry); // 主进程已退，挂接终端失去服务端
    entry.confirmedExit = exitInfo || {};
    if (this.openLeases?.has(sessionId) && !entry.openReleaseReady) {
      return require('./session-store').flushSessionForRelease(sessionId, entry.info).then(() => {
        entry.openReleaseReady = true;
        return this._handlePtyExit(sessionId, ptyProcess, exitInfo);
      });
    }
    const meetingId = entry.info ? entry.info.meetingId : null;
    // A CLI can exit before Hub enters graceful shutdown (for example when
    // Windows closes the launcher console). That is not a request to remove
    // the logical group member or its native conversation identity.
    const unexpectedMemberExit = !!meetingId && !entry.closeRequestedAt && supportsRecoverableSession(entry.info);
    const wasSuspended = !!entry.suspendRequestedAt || unexpectedMemberExit;
    const dormantInfo = wasSuspended
      ? {
        ...entry.info,
        status: 'dormant',
        suspendedAt: entry.suspendRequestedAt || Date.now(),
        suspendReason: entry.suspendReason || (unexpectedMemberExit ? 'process-exit' : 'manual'),
      }
      : null;
    if (entry.terminalSnapshot) entry.terminalSnapshot.dispose();
    this._releaseOpenSession(sessionId);
    this.sessions.delete(sessionId);
    this._channelForget(sessionId, entry);
    // App shutdown is process cleanup, not a user request to delete or suspend
    // a logical session. Preserve meeting membership and persisted cards; the
    // final shutdown flush writes the same logical state that existed before
    // PTY drainage began.
    if (isShutdownExit) {
      this._shutdownExitWaiters.delete(sessionId);
      shutdownWaiter.resolve(exitInfo || null);
      const shutdownDormantInfo = {
        ...entry.info,
        status: 'dormant',
        suspendedAt: Date.now(),
        suspendReason: 'shutdown-cancelled',
      };
      if (shutdownWaiter.timedOut) {
        this.onSessionSuspended(sessionId, meetingId, shutdownDormantInfo, exitInfo || null);
      } else {
        this._shutdownDrainedSessions.set(sessionId, {
          meetingId,
          session: shutdownDormantInfo,
          exitInfo: exitInfo || null,
        });
      }
      return true;
    }
    if (wasSuspended) {
      // unexpectedExit：组队成员进程自己退出（不是 Hub 要它休眠），派活失败降权据此判「启动即退出」（2026-11-29）。
      this.onSessionSuspended(sessionId, meetingId, dormantInfo, exitInfo || unexpectedMemberExit ? { ...(exitInfo || {}), unexpectedExit: !entry.suspendRequestedAt && unexpectedMemberExit } : null);
    } else {
      this.onSessionClosed(sessionId, meetingId, { ...(exitInfo || {}), requested: !!entry.closeRequestedAt });
    }
    return true;
  }

  _isNativeApiBackend(session) {
    const backend = session?.info?.runtimeBackend;
    return ['codex-app-server', 'claude-stream-json'].includes(backend)
      || (require('./agent-runtime-mode').isAcpFamily(backend) && !session?.pty?.isCliProvider);
  }

  _terminatePty(session, options = {}) {
    // 停主进程（关闭、休眠、换号重开）时挂接的终端一起结束：它只是挂在结构化进程上的客户端。
    if (session?.attachedPty) this._endAttachedPty(session.info?.id, session);
    const pty = session.pty;
    if (!pty || session.confirmedExit) return false;
    // API-backed drivers own their asynchronous close/retry state. In
    // particular, Codex can report a failed close after kill() has returned.
    // CLI providers share the ACP routing label but contain a real PTY.
    if (this._isNativeApiBackend(session)) {
      if (options.force) pty.kill({ force: true });
      else pty.kill();
      return true;
    }
    if (this._ptyTerminationRequests.has(pty)) return false;
    // node-pty's Windows kill is not idempotent while native onExit is pending:
    // a second request can close the same pseudoconsole handle twice. Track the
    // PTY object (not a reusable session id), before calling into native code.
    this._ptyTerminationRequests.add(pty);
    const owner = require('./pty-process-owner').ptyProcessOwner(pty);
    if (owner) this._ptyTerminationOwners.set(pty, owner);
    try {
      pty.kill();
      return true;
    } catch (error) {
      this._ptyTerminationRequests.delete(pty);
      this._ptyTerminationOwners.delete(pty);
      throw error;
    }
  }

  async _readPtyProcessBirth(pid) {
    if (process.platform !== 'win32') {
      // POSIX：ps 的 lstart 给出启动时刻（秒精度），转成 epoch 毫秒；LC_ALL=C 保证日期可解析。
      return new Promise((resolve, reject) => {
        require('child_process').execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)],
          { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 5000 },
          (error, stdout) => {
            if (error) return reject(error);
            const started = Date.parse(String(stdout).trim());
            resolve(Number.isFinite(started) ? started : 0);
          });
      });
    }
    const script = `$ErrorActionPreference='Stop'; $p=Get-Process -Id ${pid}; try { [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } finally { $p.Dispose() }`;
    return new Promise((resolve, reject) => {
      require('child_process').execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 5000, encoding: 'utf8' },
        (error, stdout) => error ? reject(error) : resolve(Number(String(stdout).trim())));
    });
  }

  async _forceTerminatePty(sessionId, session) {
    // A late exit or replacement must never redirect this retry to another
    // session. The PID comes only from the still-owned PTY, not user input.
    if (this.sessions.get(sessionId) !== session || session.confirmedExit) return null;
    const pid = Number(session.pty?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
      throw new Error('无法确认待关闭会话的进程号，未强制结束进程');
    }
    const owner = this._ptyTerminationOwners.get(session.pty);
    if (!owner || owner.pid !== pid || !Number.isSafeInteger(owner.observedAt)) {
      throw new Error('会话进程归属已变化，未强制结束进程');
    }
    // A process born after native spawn returned is a reused PID. The anchor
    // predates the first kill; never synthesize it during shutdown. Probe only
    // on timeout retry, without the process inspector's cache.
    const birth = await this._readPtyProcessBirth(pid);
    if (!Number.isSafeInteger(birth) || birth <= 0 || birth > owner.observedAt) {
      throw new Error('会话进程号已复用或启动时间无法核对，未强制结束进程');
    }
    if (this.sessions.get(sessionId) !== session || session.confirmedExit) return null;
    if (Number(session.pty?.pid) !== pid
        || require('./pty-process-owner').ptyProcessOwner(session.pty) !== owner) {
      throw new Error('会话进程已替换，未强制结束进程');
    }
    // Recheck the exact generation inside the terminating process, holding an
    // OS handle throughout taskkill so Windows cannot recycle the PID in between.
    if (process.platform !== 'win32') {
      // POSIX：node-pty 把 shell 放在独立进程组（pgid == pid），SIGKILL 进程组即整棵会话树；
      // 进程组已不存在时退回直接 SIGKILL 该 PID。
      try { process.kill(-pid, 'SIGKILL'); }
      catch (error) {
        if (error.code !== 'ESRCH') throw error;
        try { process.kill(pid, 'SIGKILL'); } catch (error2) { if (error2.code !== 'ESRCH') throw error2; }
      }
      return pid;
    }
    const script = String.raw`$ErrorActionPreference='Stop'
$p=Get-Process -Id ${pid}
try {
  $heldHandle=$p.Handle
  $birth=[DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
  if ($birth -ne ${birth}) { throw 'PTY process identity changed; termination refused' }
  $killer=Start-Process -FilePath "$env:SystemRoot\System32\taskkill.exe" -ArgumentList '/pid ${pid} /t /f' -PassThru -WindowStyle Hidden
  try {
    if (-not $killer.WaitForExit(5000)) { $killer.Kill(); throw 'taskkill timed out' }
    if ($killer.ExitCode -ne 0) { throw "taskkill failed with exit code $($killer.ExitCode)" }
  } finally {
    $killer.WaitForExit()
    $killer.Dispose()
  }
} finally { $p.Dispose() }`;
    await new Promise((resolve, reject) => {
      require('child_process').execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        // The holder must outlive taskkill, including its timeout cleanup.
        // Killing the PowerShell parent on an outer timeout could release the
        // identity handle while its taskkill child was still running.
        { windowsHide: true }, error => error ? reject(error) : resolve());
    });
    // Successful taskkill is still not the native onExit acknowledgement.
    return pid;
  }

  closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // An explicit close wins over an in-flight suspend request.
    session.suspendRequestedAt = 0;
    // 删除 / 重启 / 工作区迁移都走这里，CLI 自己崩掉不会。没这个标记时，
    // 渲染层收到的“会话关闭了”在这四种情况下一模一样，只能把崩掉的会话
    // 当成用户主动删的一起抹掉——用户看到的就是界面凭空回到空状态。
    session.closeRequestedAt = Date.now();
    for (const t of session.pendingTimers) clearTimeout(t);
    if (session.attachedPty) this._endAttachedPty(sessionId, session);
    if (!session.pty) {
      if (session.terminalSnapshot) session.terminalSnapshot.dispose();
      this._releaseOpenSession(sessionId, session.info);
      this.sessions.delete(sessionId);
      this._channelForget(sessionId, session);
      this.onSessionClosed(sessionId, null, { noPty: true, requested: true });
      return;
    }
    if (session.confirmedExit) return this._handlePtyExit(sessionId, session.pty, session.confirmedExit);
    this._terminatePty(session);
    // Do NOT delete from this.sessions here — the onExit handler does it.
    // The guard in onExit (entry.pty !== ptyProcess) requires the entry to
    // still be present so it can confirm the dying pty owns the entry.
    // Deleting early makes onExit see entry=undefined and return early, so
    // onSessionClosed never fires and the renderer never receives
    // `session-closed` — which is exactly the "X button does nothing" bug.
  }

  closeSessionRecoverably(sessionId, options = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠' };
    }
    if (session.confirmedExit) {
      session.suspendRequestedAt ||= Date.now();
      session.suspendReason = options.reason || 'user-close';
      return Promise.resolve(this._handlePtyExit(sessionId,session.pty,session.confirmedExit))
        .then(()=>({ok:true,sessionId,action:'suspended',recoverable:true}),error=>({ok:false,error:'history-save-failed',message:error.message}));
    }
    if (!supportsRecoverableSuspend(session.info)) {
      this.closeSession(sessionId);
      return { ok: true, sessionId, action: 'closed', recoverable: false };
    }
    const result = this.suspendSession(sessionId, {
      ...options,
      reason: options.reason || 'user-close',
      allowSharedViewerDetach: session.pty?.control?.shared && session.pty.control.role === 'viewer',
    });
    return result && result.ok
      ? { ...result, action: 'suspended', recoverable: true }
      : result;
  }

  // 休眠闸门的唯一判定处。suspendSession（真执行）和 previewIdleSuspend（预演）
  // 都走这里，保证「预演说会休眠」和「实际会休眠」永远是同一套判据——
  // 两边各写一份迟早会漂移，那样预演就失去意义了。
  //
  // 返回 { ok:false, error, message } 表示不休眠；{ ok:true, ... } 表示可以。
  _pendingBackgroundTasks(info) {
    if (!info || !String(info.kind || '').startsWith('claude') || !info.transcriptPath) return 0;
    try {
      const ts = require('./auto-resume/transcript-state');
      const st = ts.summarize(ts.readTailEntries(info.transcriptPath));
      return st.bgPending > 0 && st.lastAt && Date.now() - st.lastAt < 6 * 3600 * 1000 ? st.bgPending : 0;
    } catch { return 0; }
  }

  canSuspendForClaudeAccountSwitch(sessionId) {
    const { ok, error, message } = this._evaluateSuspendEligibility(sessionId, { reason: 'account-switch' });
    return { ok, error, message };
  }

  _evaluateSuspendEligibility(sessionId, options = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'session-not-found', message: '会话不存在或已经休眠' };
    }
    if (session.info.agentRuntime === 'pty' && session.agentTurnActive
        && (options.reason === 'meeting-room-complete' || Number(options.minIdleMs) > 0)) {
      return { ok:false, error:'pty-turn-unfinished', message:'CLI 仍在执行或等待操作，已跳过自动休眠' };
    }
    if (require('./agent-runtime-mode').isStructuredBackend(session.info.runtimeBackend) && options.reason !== 'channel-switch' && options.force !== true) {
      const runtime = session.info.nativeRuntime;
      const sharedViewerDetach = options.allowSharedViewerDetach === true
        && session.pty?.control?.shared && session.pty.control.role === 'viewer';
      const claudeSwitch = options.reason === 'account-switch' && session.info.runtimeBackend === 'claude-stream-json';
      const available = runtime?.connection === 'connected' || (claudeSwitch
        && ['disconnected', 'unstarted'].includes(runtime?.connection));
      const backgroundActivity = claudeSwitch
        ? runtime?.backgroundActivities?.some(activity => activity.state !== 'unknown')
        : runtime?.backgroundActivities?.length;
      const settled = ['idle', 'completed', 'interrupted', 'failed'];
      const detachedIdle = claudeSwitch && runtime?.connection === 'disconnected' && runtime.state === 'unknown'
        && (!runtime.submission || settled.includes(runtime.submission.sendStatus));
      if (!sharedViewerDetach && (!available
          || !(settled.includes(runtime.state) || detachedIdle)
          || runtime.backgroundTasks?.length || backgroundActivity
          || (claudeSwitch && (runtime.queued?.length || runtime.steering?.length)))) {
        return {ok:false,error:'native-turn-unfinished',message:'会话仍在执行、等待操作或状态待核对'};
      }
    }
    // 自动休眠不收还挂着后台命令的 Claude 会话（2026-11-27：负责人等合入闸门时被「超出 15 个活跃上限」收走，
    // 后台合入跑到一半被杀，留下半合并的生产目录）。只看 6 小时内启动、还没等到完成通知的后台任务。
    if (Number(options.minIdleMs) > 0 || options.reason === 'idle-timeout') {
      const bg = this._pendingBackgroundTasks(session.info);
      if (bg > 0) return { ok: false, error: 'background-task', message: `还有 ${bg} 个后台命令没跑完，已跳过自动休眠` };
    }
    if (session.suspendRequestedAt) {
      return { ok: false, error: 'suspend-pending', message: '会话正在进入休眠' };
    }
    if (session.info && session.info.purpose === 'xresearch-research') {
      return { ok: false, error: 'protected-session', message: '扩展研究任务不能从这里休眠' };
    }
    // 助理常驻（2026-11-27）：main 注入的闸门，自动类休眠一律不收前台助理；手动休眠、重启、换号放行。
    const guarded = typeof this.suspendGuard === 'function' ? this.suspendGuard(sessionId, session.info, options) : null;
    if (guarded) return { ok: false, error: 'protected-session', message: guarded };
    if (!getSessionResumeIdentity(session.info)) {
      return {
        ok: false,
        error: 'native-session-id-missing',
        message: '尚未绑定原生会话 ID，请等待本轮完成后再休眠',
      };
    }
    if (options.excludePinned && session.info && session.info.pinned) {
      return { ok: false, error: 'pinned', message: '置顶会话不会被批量休眠' };
    }
    if (options.excludeMeeting && session.info && session.info.meetingId) {
      return { ok: false, error: 'meeting-member', message: '群聊成员不会被批量休眠' };
    }
    if (options.excludeFocused && this.focusedSessionId === sessionId) {
      return { ok: false, error: 'focused', message: '当前会话不会被批量休眠' };
    }
    const excludedSessionIds = options.excludeSessionIds;
    const isExplicitlyExcluded = excludedSessionIds instanceof Set
      ? excludedSessionIds.has(sessionId)
      : Array.isArray(excludedSessionIds) && excludedSessionIds.includes(sessionId);
    if (isExplicitlyExcluded) {
      return { ok: false, error: 'active-task', message: '会话仍有后台任务，已跳过休眠' };
    }

    const now = Number(options.now) || Date.now();
    const lastActivityAt = Math.max(
      Number(session.startedAt) || 0,
      Number(session.lastInputAt) || 0,
      Number(session.lastOutputAt) || 0,
      Number(session.lastViewedAt) || 0,
    );
    let minIdleMs = Math.max(0, Number(options.minIdleMs) || 0);
    // 分档时限（2026-11-30）：调度器按会话层级给出各自的闲置时限，只会放宽不会收紧。
    if (minIdleMs > 0 && typeof options.minIdleMsFor === 'function') {
      const tier = Number(options.minIdleMsFor(sessionId, session.info));
      if (Number.isFinite(tier) && tier > minIdleMs) minIdleMs = tier;
    }
    const idleMs = Math.max(0, now - lastActivityAt);
    if (minIdleMs > 0 && idleMs < minIdleMs) {
      return {
        ok: false,
        error: 'recently-active',
        message: '会话最近仍有活动，已跳过',
        lastActivityAt,
        idleMs,
        // 还差多久够钟。界面上把「为什么没休眠」说清楚，全靠这个数。
        remainingMs: minIdleMs - idleMs,
        thresholdMs: minIdleMs,
      };
    }

    return { ok: true, session, now, lastActivityAt, idleMs, remainingMs: 0, thresholdMs: minIdleMs };
  }

  // 预演：按自动巡检那套参数逐个会话跑一遍闸门，只报结论不动任何 PTY。
  // 这是为了回答「我的 claude 会话到底会不会自动休眠、不会的话卡在哪一关」——
  // 在此之前 suspendIdleSessions 只回一个 skipped 计数，看不出是哪个会话、差多久。
  previewIdleSuspend(options = {}) {
    const idleMs = Math.max(60 * 1000, Number(options.idleMs) || DEFAULT_IDLE_SUSPEND_MS);
    const now = Number(options.now) || Date.now();
    const items = [];
    for (const sessionId of [...this.sessions.keys()]) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      const verdict = this._evaluateSuspendEligibility(sessionId, {
        now,
        minIdleMs: idleMs,
        excludePinned: options.excludePinned !== false,
        excludeMeeting: options.excludeMeeting === true,
        excludeFocused: options.excludeFocused !== false,
        excludeSessionIds: options.excludeSessionIds,
        minIdleMsFor: options.minIdleMsFor,
      });
      const info = session.info || {};
      items.push({
        sessionId,
        kind: info.kind || '',
        title: info.title || '',
        eligible: verdict.ok === true,
        reason: verdict.ok ? null : (verdict.error || 'unknown'),
        message: verdict.ok ? null : (verdict.message || ''),
        idleMs: Number(verdict.idleMs) || 0,
        remainingMs: Number(verdict.remainingMs) || 0,
        lastActivityAt: Number(verdict.lastActivityAt) || 0,
        thresholdMs: Number(verdict.thresholdMs) || 0,
      });
    }
    items.sort((a, b) => (b.eligible - a.eligible) || (b.idleMs - a.idleMs));

    const byReason = {};
    const byKind = {};
    for (const item of items) {
      const base = String(item.kind || '?').replace(/-resume$/, '');
      byKind[base] = byKind[base] || { total: 0, eligible: 0 };
      byKind[base].total += 1;
      if (item.eligible) byKind[base].eligible += 1;
      else byReason[item.reason] = (byReason[item.reason] || 0) + 1;
    }
    return {
      ok: true,
      idleMs,
      now,
      total: items.length,
      eligibleCount: items.filter(item => item.eligible).length,
      byReason,
      byKind,
      items,
    };
  }

  // 「释放内存」面板用：每个活会话的终端进程 PID、身份与能否休眠。
  // 能否休眠直接走 _evaluateSuspendEligibility，和真执行用同一套判据。
  describeSessionsForMemory(options = {}) {
    const now = Number(options.now) || Date.now();
    const suspendOptions = { ...MEMORY_RELEASE_SUSPEND_OPTIONS, now };
    const rows = [];
    for (const [sessionId, session] of this.sessions) {
      const info = session.info || {};
      const verdict = this._evaluateSuspendEligibility(sessionId, suspendOptions);
      const lastActivityAt = Math.max(
        Number(session.startedAt) || 0, Number(session.lastInputAt) || 0, Number(session.lastOutputAt) || 0,
        Number(session.lastViewedAt) || 0,
      );
      const ptyPid = Number(session.pty && session.pty.pid);
      rows.push({
        id: sessionId,
        title: info.title || '',
        kind: info.kind || '',
        meetingId: info.meetingId || null,
        pinned: info.pinned === true,
        focused: this.focusedSessionId === sessionId,
        running: session.agentTurnActive === true || info.status === 'running',
        status: info.status || '',
        nativeId: getSessionResumeIdentity(info) || null,
        ptyPid: Number.isFinite(ptyPid) && ptyPid > 0 ? ptyPid : null,
        lastActivityAt,
        idleMs: Math.max(0, now - lastActivityAt),
        suspendable: verdict.ok === true,
        blockReason: verdict.ok ? null : (verdict.error || 'unknown'),
        blockMessage: verdict.ok ? null : (verdict.message || ''),
      });
    }
    return rows;
  }

  suspendSession(sessionId, options = {}) {
    // 用户再点一次「休眠」而上一次还在收尾：不弹「正在进入休眠」，收尾超过 10 秒就再催一次停进程。
    const pending = options.force === true && this.sessions.get(sessionId);
    if (pending?.suspendRequestedAt) {
      if (Date.now() - pending.suspendRequestedAt > 10000) { try { this._terminatePty(pending); } catch {} }
      return { ok: true, sessionId, pending: true, reason: pending.suspendReason };
    }
    const verdict = this._evaluateSuspendEligibility(sessionId, options);
    if (!verdict.ok) return { ok: false, error: verdict.error, message: verdict.message };

    const { session, now, lastActivityAt } = verdict;

    for (const timer of session.pendingTimers || []) clearTimeout(timer);
    session.suspendRequestedAt = now;
    session.suspendReason = typeof options.reason === 'string' && options.reason.trim()
      ? options.reason.trim()
      : 'manual';
    session.info.status = 'suspending';
    try {
      if (session.attachedPty) this._endAttachedPty(sessionId, session);
      if (!session.pty) {
        const dormantInfo = {
          ...session.info,
          status: 'dormant',
          suspendedAt: now,
          suspendReason: session.suspendReason,
        };
        if (session.terminalSnapshot) session.terminalSnapshot.dispose();
        this.sessions.delete(sessionId);
        this._channelForget(sessionId, session);
        this.onSessionSuspended(sessionId, session.info.meetingId || null, dormantInfo, { noPty: true });
      } else {
        const force = session.info.runtimeBackend === 'claude-stream-json' && session.suspendReason === 'account-switch';
        this._terminatePty(session, { force });
      }
      return { ok: true, sessionId, lastActivityAt, reason: session.suspendReason };
    } catch (error) {
      session.suspendRequestedAt = 0;
      session.suspendReason = null;
      session.info.status = 'idle';
      return { ok: false, error: 'kill-failed', message: error && error.message ? error.message : String(error) };
    }
  }

  retrySuspendTerminate(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session?.suspendRequestedAt || session.confirmedExit || !this._isNativeApiBackend(session)) return false;
    return this._terminatePty(session, { force: true });
  }

  suspendIdleSessions(options = {}) {
    const idleMs = Math.max(60 * 1000, Number(options.idleMs) || DEFAULT_IDLE_SUSPEND_MS);
    const now = Number(options.now) || Date.now();
    const requested = [];
    const skipped = {};
    for (const sessionId of [...this.sessions.keys()]) {
      const result = this.suspendSession(sessionId, {
        now,
        minIdleMs: idleMs,
        excludePinned: options.excludePinned !== false,
        excludeMeeting: options.excludeMeeting !== false,
        excludeFocused: options.excludeFocused !== false,
        excludeSessionIds: options.excludeSessionIds,
        minIdleMsFor: options.minIdleMsFor,
        reason: options.reason || 'bulk-idle',
      });
      if (result.ok) requested.push(sessionId);
      else skipped[result.error || 'unknown'] = (skipped[result.error || 'unknown'] || 0) + 1;
    }
    return { ok: true, requested, count: requested.length, idleMs, skipped };
  }

  renameSession(sessionId, title, opts = {}) {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    session.info.title = title;
    if (opts.userRenamed === true) session.info.userRenamed = true;
    return { ...session.info };
  }

  updateSessionMeta(sessionId, fields = {}) {
    const session = this.sessions.get(sessionId);
    if (!session || !fields || typeof fields !== 'object') return undefined;
    // 身份租约冲突/I/O 失败不能留下“已绑定”的元数据。同步校验候选值，
    // 成功后才提交；保留原 info 对象，PTY 事件闭包仍引用它。
    const originalInfo = session.info;
    const candidateInfo = { ...originalInfo, ...fields };
    session.info = candidateInfo;
    try { this._refreshOpenIdentity(sessionId); }
    finally { session.info = originalInfo; }
    Object.assign(originalInfo, candidateInfo);
    this.emit('session-updated', this._toPublic(session.info));
    return { ...session.info };
  }

  // Record proof that Hub actually wrote a managed Codex command. Never retain
  // the command itself: ephemeral MCP arguments can contain paths or env values.
  // A SHA-256 plus the normalized policy fields is enough to distinguish a Hub
  // launch from a later bare `codex` while keeping the audit safe to persist.
  _recordManagedCodexLaunch(sessionId, command, trigger) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.info) return null;
    const runtimeKind = session.info.transcriptKind || session.info.kind;
    if (!isCodexCliKind(runtimeKind)) return null;
    const now = Date.now();
    const info = session.info;
    const record = {
      schemaVersion: 1,
      ts: new Date(now).toISOString(),
      epochMs: now,
      sessionId,
      kind: info.kind,
      runtimeKind,
      trigger: String(trigger || 'managed-launch'),
      model: info.currentModel && info.currentModel.id ? info.currentModel.id : null,
      effort: info.effort || CODEX_REASONING_EFFORT,
      speedTier: info.codexSpeedTier || resolveCodexSpeedTier(runtimeKind, null),
      contextRequested: typeof info.contextMax === 'number' ? info.contextMax : null,
      mcpProfile: info.mcpProfile || resolveCodexMcpProfile(runtimeKind, null),
      mcpDisabled: (info.mcpProfile || resolveCodexMcpProfile(runtimeKind, null)) === 'none',
      commandSha256: crypto.createHash('sha256').update(String(command || ''), 'utf8').digest('hex'),
    };
    this._managedLaunchAudit.push(record);
    if (this._managedLaunchAudit.length > 100) this._managedLaunchAudit.splice(0, this._managedLaunchAudit.length - 100);
    this.emit('managed-launch', { ...record });
    return record;
  }

  _writeManagedCodexLaunch(sessionId, command, trigger) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.pty) return false;
    // 负责人 #1611：Codex 启动命令整段 bracketed paste + 单独回车（与 Claude / agy 一致，不逐键预测）
    require('./pty-shell-launch').writeShellCommand(session.pty, command, { bracketedPaste: true });
    this._recordManagedCodexLaunch(sessionId, command, trigger);
    return true;
  }

  getManagedLaunchAudit(sessionId = null) {
    return this._managedLaunchAudit
      .filter(record => !sessionId || record.sessionId === sessionId)
      .map(record => ({ ...record }));
  }

  // A managed Codex card owns more than a PowerShell process: its model,
  // reasoning, speed tier, context request and MCP isolation all live on the
  // Hub-built launch command. If Codex exits and the PTY falls back to the host
  // shell, typing a bare `codex` used to silently discard that entire contract.
  // Track only the current host-shell line and replace that exact command with
  // relaunchCli(); normal shell commands and all input inside the Codex TUI pass
  // through untouched.
  _interceptBareCodexHostLaunch(sessionId, s, data) {
    const runtimeKind = (s.info && s.info.transcriptKind) || (s.info && s.info.kind);
    if (!isCodexCliKind(runtimeKind)) return false;

    const chunk = String(data || '').replace(/\x1b\[(?:200|201)~/g, '');
    if (!chunk) return false;

    let line = s.hostShellInputLine;
    if (typeof line !== 'string') {
      if (!detectHostShellTakeover(s.ringBuffer)) return false;
      line = '';
    }

    for (let i = 0; i < chunk.length; i += 1) {
      const ch = chunk[i];
      if (ch === '\x03' || ch === '\x15') { // Ctrl+C / Ctrl+U
        line = '';
        continue;
      }
      if (ch === '\x08' || ch === '\x7f') {
        line = line.slice(0, -1);
        continue;
      }
      if (ch === '\x1b') {
        s.hostShellInputLine = null;
        return false;
      }
      if (ch === '\r' || ch === '\n') {
        const trailing = chunk.slice(i + 1).replace(/[\r\n]/g, '');
        const isBareCodex = BARE_CODEX_COMMAND_RE.test(line.trim()) && trailing.length === 0;
        s.hostShellInputLine = null;
        if (!isBareCodex) return false;

        // Earlier character-by-character input may already be echoed at the
        // prompt. Clear it before sending the full managed launch command.
        s.pty.write('\x15');
        const relaunched = this.relaunchCli(sessionId, { trigger: 'bare-codex-guard' });
        if (relaunched) {
          this._lastWrite = {
            sessionId,
            data: '<managed-codex-relaunch>',
            target: 'managed-relaunch',
            ts: Date.now(),
          };
          return true;
        }
        if (s.info?.codexRuntimeHome) return true;
        return false;
      }
      if (ch >= ' ') line += ch;
    }

    s.hostShellInputLine = line;
    return false;
  }

  writeToSession(sessionId, data, { protocolReply = false } = {}) {
    if (LT.enabled) LT.trace('pty-write', { sid: sessionId, len: String(data).length, text: LT.plain(data).slice(0, 60) });
    const s = this.sessions.get(sessionId);
    // 负责人 #1451/#1692：终端协议应答是 PTY 自己发问等的回答。主进程已代答过的 DA1 / 光标位置，renderer 迟到的那份
    // 从数据里剔掉（与别的应答拼在一块也只剔它）；没有对应 ESC[6n 查询的「光标位置回答」与带修饰的 F3 同形，按普通按键处理。
    // 负责人 #1704：只有对得上本 PTY 已发查询（DA / DSR / OSC 计数）的应答才旁路写权闸门，对不上的按普通按键。
    // 负责人 #1968：来源绑定——只有调用方标明是 xterm 自动应答（renderer 刚收到过查询）的才当协议应答；键盘 / Hub 内部写入一律不算
    let protoReply = protocolReply === true && require('./terminal-protocol-reply').isTerminalProtocolReply(data);
    // 审查 #1771 P1-1：稳态结构化后端（没有真实 TUI）收到的协议应答静默丢弃——不抛错、不弹只读红条
    if (protoReply && s?.info?.runtimeBackend && !s.attachedPty) return true;
    // 热接的 TUI（attachedPty）不记查询，它的应答不旁路闸门
    if (protoReply && s?.attachedPty) protoReply = false;
    if (protoReply && s?.pty) {
      const q = s.pty.hubProto ||= { c: 0, n6: 0, r: 0, firstAt: Date.now() }; q.r++;
      const f = require('./channel/da-fallback').filterReply(s.pty, data);
      if (f.unmatched) protoReply = false;
      data = f.data;
      if (!data) return true;
    }
    // 修订 4 第 3 条：受管会话的原始按键也校验写权；交接进行中直接丢弃并提示（不当成 prompt 排队）。
    if (this._channelController?.has(sessionId)) {
      // 焦点进出（ESC[I / ESC[O）、SGR 鼠标上报和协议应答是终端自己发的，不算用户在终端里打字。
      const typed = !protoReply && !/^(?:\x1b\[[IO]|\x1b\[<[\d;]+[Mm])+$/.test(String(data));
      const gate = this._channelController.inputGate(sessionId, s?.attachedPty ? 'pty' : null, { typed });
      // 负责人 #1451：协议应答不受交接闸门（否则 ConPTY/PSReadLine 卡在 ESC[c / ESC[6n）；#1966 P2：只限交接进行中
      if (protoReply && !gate.ok && this._channelController.getState?.(sessionId)?.phase !== 'handing-off') protoReply = false;
      if (protoReply && !gate.ok && s?.pty?.hubProto) s.pty.hubProto.rGated = (s.pty.hubProto.rGated || 0) + 1;
      if (!gate.ok && !protoReply) {
        // #1384：留痕，便于核对 Hub 自己的写入（粘贴 / 回车 / Esc）是不是被交接闸门挡掉。
        console.warn(`[channel] input dropped ${String(sessionId).slice(0, 8)}: ${gate.reason} (${JSON.stringify(String(data).slice(0, 24))}, ${String(data).length} chars)`);
        this.emit('channel-input-dropped', { sessionId, reason: gate.reason });
        return false;
      }
      if (s?.channelDetached) return false;
    }
    // 热接（Codex --remote）期间终端里看到的是挂接的 TUI：按键写给它，不写结构化进程。
    if (s?.attachedPty) { s.lastInputAt = Date.now(); s.attachedPty.write(data); return; }
    if (s?.info.runtimeBackend === 'claude-stream-json') {
      if (data === '\u0003') {
        s.pty.interrupt().catch(error => s.pty.emit('action-error', error.message));
        return;
      }
      throw new Error('Claude 原生会话必须通过结构化消息入口发送');
    }
    if (s && s.pty) {
      const inputAt = Date.now();
      s.lastInputAt = inputAt;
      if (this._interceptBareCodexHostLaunch(sessionId, s, data)) return;
      this._lastWrite = { sessionId, data, target: 'pty', ts: inputAt };
      s.pty.write(data);
    }
  }

  getLastWrite() {
    return this._lastWrite ? { ...this._lastWrite } : null;
  }

  resizeSession(sessionId, cols, rows) {
    const s = this.sessions.get(sessionId);
    if (s?.attachedPty) { try { s.attachedPty.resize(Math.max(cols, 60), rows); } catch {} }
    if (s && s.pty) {
      const safeCols = Math.max(cols, 60);
      // 交接鲁棒化（m5 压测 P0：交接 / 强制打开中终端已退出，界面的 resize 抛「Cannot resize a pty that has already exited」，
      // 未捕获异常带崩整个 Hub）：已退出的终端忽略这次 resize。
      try { s.pty.resize(safeCols, rows); }
      catch (error) { console.warn(`[session] resize skipped for ${String(sessionId).slice(0, 8)}: ${error.message}`); return; }
      // 与输出共用单调序号：观察者从快照接到实时事件时，resize 也不能漏放或重放。
      const seq = ++this._outputSeq;
      s.lastOutputSeq = seq;
      if (s.terminalSnapshot) s.terminalSnapshot.resize(safeCols, rows, seq);
      if (s.terminalOutputRewriter) s.terminalOutputRewriter.resize(safeCols, rows);
      this.emit('terminal-resized', { sessionId, seq, cols: safeCols, rows });
    }
  }

  // 「恢复历史会话」picker 默认只列当前目录的会话。会话以前都在用户主目录下时
  // Codex 和 Kimi 的 picker 各自内置了"看全部"的开关，这里在 picker 画出来之后
  // 替用户按一下，恢复"凭记忆挑会话、不用先想路径"的用法。
  //   Codex：顶部 `Filter: [Cwd] All`，右方向键切到 All
  //   Kimi ：底部 `Ctrl+A all`
  // Claude CLI 没有对应开关（footer 只有 Ctrl+B 切 git 分支），只能靠 Hub 侧栏。
  _autoExpandResumePicker(id, ptyProcess, { marker, key, timeoutMs = 20000 }) {
    let done = false;
    let buf = '';
    const finish = (send) => {
      if (done) return;
      done = true;
      try { watcher.dispose(); } catch {}
      clearTimeout(timer);
      if (!send) return;
      const s = this.sessions.get(id);
      if (s && s.pty) s.pty.write(key);
    };
    const watcher = ptyProcess.onData((d) => {
      if (done) return;
      buf = (buf + d).slice(-8000);
      if (marker.test(buf)) setTimeout(() => finish(true), 350);
    });
    // picker 没出现（比如直接恢复了某个会话）就安静放弃，绝不乱按键
    const timer = setTimeout(() => finish(false), timeoutMs);
    return () => finish(false);
  }

  setFocusedSession(sessionId) {
    // 以前只保护「正在看」的那一个，切走后按最后一次 CLI 输入输出算闲置，可能 5 分钟内就被收走。
    const at = Date.now();
    const prev = this.focusedSessionId;
    if (prev && prev !== sessionId && this.sessions.has(prev)) this.sessions.get(prev).lastViewedAt = at;
    if (sessionId && this.sessions.has(sessionId)) this.sessions.get(sessionId).lastViewedAt = at;
    this.focusedSessionId = sessionId;
  }

  markRead(sessionId) {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.info.unreadCount = 0;
      this.emit('session-updated', this._toPublic(session.info));
    }
  }

  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? { ...s.info, ...channelMetaView(s.info) } : undefined;
  }

  async tryLoadCodexEditorInput(sessionId, text, options = {}) {
    const entry = this.sessions.get(sessionId);
    if (!entry?.codexEditorInput) return false;
    return entry.codexEditorInput.load(text, data => {
      if (this.sessions.get(sessionId) !== entry) throw Object.assign(new Error('会话已变化，未提交'), {notSent:true});
      this.writeToSession(sessionId, data);
    }, {...options,preservePunctuation:['hub-assistant','hub-photo-assistant'].includes(entry.info.purpose)&&/[‘’“”]/.test(String(text))});
  }

  getNativeCodex(sessionId) {
    const session = this.sessions.get(sessionId);
    return session && session.info.runtimeBackend === 'codex-app-server' ? session.pty : null;
  }

  getNativeClaude(sessionId) {
    const session = this.sessions.get(sessionId);
    return session?.info.runtimeBackend === 'claude-stream-json' ? session.pty : null;
  }

  // 控制器是全 Hub 单例：写锁库 <HubData>/channel-leases.sqlite，待发箱与诊断日志也在 HubData 下。
  getChannelController() {
    if (this._channelController) return this._channelController;
    // 修订 2：同一 Hub 内用进程内 mutex + fence（持久化在 info.channelFence）；跨 Hub 互斥仍由 open-owners 负责，
    // Hub 重启的孤儿对账也沿用 open-owners 现有逻辑，这里不另建库。
    const { ChannelController } = require('./channel/handoff-controller');
    this._channelController = new ChannelController({
      dataDir: getHubDataDir(), host: require('./session-channel-host').createChannelHost(this),
    });
    return this._channelController;
  }
  hasChannelController() { return !!this._channelController; }
  isChannelManaged(sessionId) { return !!this._channelController?.has(sessionId); }

  // fn(meta, channel, opts) -> Promise<publicSession|{ok:false,message}>
  setChannelRelauncher(fn) { this._channelRelauncher = typeof fn === 'function' ? fn : null; }

  // #539: one asynchronous startup snapshot per owned OS handle. A native
  // driver can reconnect with another child; retain the latest capture on the
  // driver too, so an already exited/detached child still has its old identity.
  // Antigravity 终端直接起 agy（第二轮 B，core/agy-pty-launch.js）：启动选项与 PowerShell 宿主一致；
  // 20 秒 0 字节结束旧进程树后重开一次；启动进度写进 info.launchProgress，卡片状态行显示「在做哪一步 · 已 N 秒」。
  _spawnAgyDirect(id, spec, { cwd, env, network, onShellSpawn }) {
    const { AgyLaunchPty } = require('./agy-pty-launch');
    const detector = require('./group-chat-cli-ready-detector');
    const readyKey = `agy-launch:${id}:${Date.now()}`;
    const tag = String(id).slice(0, 8);
    let handle = null;
    const publish = (progress) => {
      if (!handle) return;
      handle.lastLaunchProgress = progress;
      const entry = this.sessions.get(id);
      if (!entry || entry.pty !== handle) return;
      // failed 也保留到会话断开：结束进程那几秒说「启动失败，正在结束终端…」，不闪「已就绪」（复审 #182 P1-3）。
      entry.info.launchProgress = ['starting', 'slow', 'failed'].includes(progress.state) ? progress : null;
      this.emit('session-updated', this._toPublic(entry.info));
    };
    handle = new AgyLaunchPty({
      cols: 120, rows: 30,
      ...(network ? { beforeSpawn: () => require('./antigravity-exit').checkedNetwork(network) } : {}),
      ...(onShellSpawn ? { direct: false, zeroOutputMs: 0, maxRespawns: 0 } : {}),
      spawn: ({ cols, rows }) => require('./pty-host').spawnPty(pty, spec.file, spec.args, {
        name: 'xterm-256color', cols, rows, cwd, env, useConpty: true, conptyInheritCursor: false,
      }),
      onSpawn: (inner, attempt) => {
        console.log(`[agy-pty] ${tag} spawn attempt=${attempt} via=${spec.via}`);
        onShellSpawn?.();
        if (attempt > 1 && handle) {
          // 重开：句柄上跟着上一个进程的状态全部清掉（复审 #182 P1-2）——启动时刻（公告横幅等待按它算）、
          // DA/DSR 代答计数与残尾、当前屏（发 RIS 整屏复位）。
          try { handle.hubStartedAt = Date.now(); } catch {}
          try { delete handle.hubDa; delete handle.hubDaTail; delete handle.hubProto; } catch {}
          try { require('./channel/screen').trackPty(handle)?.write?.('\x1bc'); } catch {}
        }
      },
      // 真实 PID 到了才登记归属、拍进程树（node-pty 同步返回时 pid=0，复审 #182 P1-2）。
      onPidReady: (inner, attempt) => {
        require('./pty-process-owner').recordPtySpawn(inner);
        console.log(`[agy-pty] ${tag} pid-ready attempt=${attempt} pid=${inner?.pid}`);
        if (!handle) return;
        try { this._captureChannelProcessTree(handle); } catch {}
        const entry = this.sessions.get(id);
        if (!entry || entry.pty !== handle) return;
        try { this._captureChannelSnapshots(id); } catch {}
        try { if (this._channelController?.has?.(id)) this._channelController.bindHolder(id, this._channelHolder(handle)); } catch {}
      },
      readyCheck: (buf, { lastOutputAt }) => detector.isReady(readyKey, 'gemini', buf, { lastOutputAt }),
      onProgress: (progress) => {
        if (progress.state === 'ready' || progress.state === 'failed') detector.cleanup(readyKey);
        if (progress.state === 'failed') console.warn(`[agy-pty] ${tag} launch failed: ${progress.step}`);
        publish(progress);
      },
    });
    handle.lastLaunchProgress = { state: handle.launchState, step: network ? '正在验证出口专线…' : '正在启动 Antigravity 程序',
      attempt: 1, startedAt: handle.launchStartedAt };
    handle.on('launch-respawn', ({ attempt, pid, waitedMs }) => console.warn(`[agy-pty] ${tag} ${Math.round((waitedMs || 0) / 1000)} 秒 0 字节，旧进程已结束，重开（上一次 attempt=${attempt} pid=${pid}）`));
    handle.on('exit', () => detector.cleanup(readyKey));
    return handle;
  }

  _captureChannelProcessTree(handle) {
    if (!handle || typeof handle !== 'object') return null;
    this._channelStartupTrees ||= new WeakMap();
    const saved = this._channelStartupTrees.get(handle);
    const owner = handle.entry?.client?.proc || handle.client?.proc || handle;
    const rootPid = Number(owner.pid);
    if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid === process.pid) return saved || null;
    if (owner.exitCode != null || owner.signalCode != null) return saved || null;
    if (saved?.owner === owner && saved.rootPid === rootPid) return saved;
    const capture = { owner, rootPid,
      snapshot: require('./channel/process-tree').snapshot(rootPid).catch(error => {
        console.warn('[channel] startup snapshot failed:', rootPid, error.message); return [];
      }) };
    this._channelStartupTrees.set(handle, capture);
    return capture;
  }

  _cleanupChannelProcessTree(sessionId, capture) {
    if (!capture) return;
    return Promise.resolve(capture.snapshot).then(snap => require('./channel/process-tree').killFromSnapshot(snap,
      { rootPid: capture.rootPid })).then(result => {
      if (result.killed.length || result.failed.length) console.warn('[channel] orphan cleanup:', sessionId,
        JSON.stringify({ killed: result.killed, failed: result.failed }));
      return result;
    }).catch(error => console.warn('[channel] orphan cleanup failed:', sessionId, error.message));
  }

  // 交接第 3 步：停掉当前写入方。修订 4 第 1 条：走「移交专用退出分支」——sessions 条目、open-owners 租约、
  // 群成员身份、输出订阅都保留，只换句柄；这条分支在停来源之前登记，exit 回调与 _handlePtyExit 据此不删卡、不放锁。
  // 之后按进程树核实全部退出；超时按树结束本会话记录的 PID。
  async stopSessionForChannel(sessionId, { timeoutMs = 8000 } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s || s.channelDetached) return true;
    const capture = s.confirmedExit ? this._channelStartupTrees?.get(s.pty) || null : this._captureChannelProcessTree(s.pty);
    const pids = [...new Set([...this.channelPids(sessionId).all, ...(capture ? [capture.rootPid] : [])])];
    this._channelResumeMeta ||= new Map();
    // 用内部原始信息（不经 channelMetaView）：重开要原结构化后端的 nativeRuntime（sqliteHome 等）。
    this._channelResumeMeta.set(sessionId, require('./session-capabilities').buildSessionResumeMeta({ ...s.info }));
    for (const timer of s.pendingTimers || []) clearTimeout(timer);
    const tree = require('./channel/process-tree');
    // 负责人 #538：句柄建好时已在后台拍过一次（_captureChannelSnapshots，跟会话条目同生命周期）；
    // 停的时候不等快照，前台照常结束自有句柄，后台再拍一次，与旧快照取并集后按出生时间核对结束。
    // m10 #547：有启动快照的 PID 交 killFromSnapshot(startup, {rootPid})，由它按原根出生时间补拍并取并集（根已退出 / PID 复用不并入新树）；
    // 懒启动、登记时还没有的 PID 没有启动身份，只在根还归我们持有的此刻拍一次。
    const bound = s.channelSnapshots || new Map();
    // 已确认退出：这些 PID 可能已被系统回收给别的程序，没有启动快照的不再补拍（否则会把无关进程树当孤儿结束）。
    const exitedBeforeStop = !!s.confirmedExit;
    const snapshots = pids.map(pid => (bound.has(pid)
      ? Promise.resolve(bound.get(pid)).then(snap => ({ pid, snap, startup: true }))
      : exitedBeforeStop ? Promise.resolve(null)
      : tree.snapshot(pid).then(snap => ({ pid, snap, startup: false })))
      .catch(error => { console.warn('[channel] snapshot failed:', pid, error.message); return null; }));
    let exitedCleanly = false;
    const exited = new Promise(resolve => { s.channelSwitch = { at: Date.now(), resolve: () => { exitedCleanly = true; resolve(); } }; });
    s.outputDelivery?.flush?.();
    if (s.confirmedExit) this._detachForChannel(sessionId, s);
    else {
      try { this._terminatePty(s); }
      catch (error) { delete s.channelSwitch; throw Object.assign(new Error('停止原通道失败：' + error.message), { code: 'channel-stop-failed' }); }
      // Native kill() also does asynchronous RPC cleanup. End its held child
      // directly, without enumerating machine processes or sending Ctrl-C.
      if (capture?.owner !== s.pty) capture?.owner?.kill?.();
    }
    // m9 #321 真机：原来先等满 exit、再逐个 killTree（每个 3 秒）串行累加，停一次要 10 秒以上。
    // 改为总耗时守 timeoutMs：正常退出最多等一半（≤3 秒），之后对全部 PID 并行结束（process-tree 0.8 秒后直接结束根）。
    const started = Date.now();
    let timer;
    await Promise.race([exited, new Promise(r => { timer = setTimeout(r, Math.min(3000, Math.floor(timeoutMs / 2))); timer.unref?.(); })]);
    clearTimeout(timer);
    const left = Math.max(1000, timeoutMs - (Date.now() - started));
    // 评审 N5：已按退出事件确认退出的不再按 PID 结束（PID 可能已被系统回收给别的程序）；子进程由快照按出生时间核对后清理。
    const results = exitedCleanly ? pids.map(pid => ({ pid, ok: true }))
      : await Promise.all(pids.map(pid => tree.killTree(pid, { timeoutMs: left }).then(ok => ({ pid, ok }))));
    // 根先退出时启动快照里没有之后才起的子进程（Bash 拉起的 node 等），killFromSnapshot 按根补拍也找不到它们——
    // 再从已知身份顺着父 PID 找一遍后代并入（集成真机 T 项：孤儿副作用 1 次）。
    Promise.all(snapshots).then(list => Promise.all(list.map(x => (x && Array.isArray(x.snap) && x.snap.length && tree.descendantsOf
      ? tree.descendantsOf(x.snap).catch(() => []).then(more => ({ ...x, snap: [...x.snap, ...more.filter(r => !x.snap.some(k => k.pid === r.pid))] }))
      : x)))).then(list => Promise.all(list.filter(x => x && Array.isArray(x.snap) && x.snap.length).map(x =>
      tree.killFromSnapshot(x.snap, { ...(x.startup ? { rootPid: x.pid } : {}), log: (...a) => console.warn('[channel] orphan cleanup', sessionId, ...a) })
        .then(r => { if (r?.killed?.length || r?.failed?.length) console.warn('[channel] orphan cleanup:', sessionId, JSON.stringify({ killed: r.killed, failed: r.failed })); })
        .catch(error => console.warn('[channel] orphan cleanup failed:', sessionId, x.pid, error.message)))))
      .catch(error => console.warn('[channel] orphan cleanup failed:', sessionId, error.message));
    const stuck = results.filter(r => !r.ok).map(r => r.pid);
    if (stuck.length) {
      throw Object.assign(new Error(`原通道进程 ${stuck.join('、')} 未在 ${Math.round(timeoutMs / 1000)} 秒内退出`), { code: 'channel-stop-timeout' });
    }
    // 进程树已确认退出，但退出回调没来（例如句柄早已关闭）：按已退出处理。
    if (!s.channelDetached) this._detachForChannel(sessionId, s);
    return true;
  }

  _detachForChannel(sessionId, entry, exitInfo = null) {
    entry.confirmedExit = exitInfo || entry.confirmedExit || {};
    entry.channelDetached = true;
    try { require('./session-store').saveSessionFile(sessionId, { ...entry.info, updatedAt: Date.now() }); }
    catch (error) { console.warn('[channel] save before switch failed:', sessionId, error.message); }
    try { entry.channelSwitch?.resolve?.(); } catch {}
  }

  // 本会话当前写入方的进程（结构化子进程、PTY、挂接的 TUI），带出生时间供重启核对。
  channelPids(sessionId) {
    const s = this.sessions.get(sessionId);
    const ok = pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid;
    // Codex 复审 A（P0）：句柄已确认退出 / 已为移交摘下时，登记的 PID 可能已被系统回收给无关进程——不再交出去按 PID 拍快照、结束。
    // 已退出句柄的后代清理只走启动时拍下的快照（stopSessionForChannel / killFromSnapshot 按出生时间核对）。
    // 身份字段（structured / main）照旧给出——currentPid 据此判断「退出的是不是当前写入方」；只把要结束的清单 all 清空。
    const exited = !!(s && (s.confirmedExit || s.channelDetached));
    const structured = [Number(s?.info?.nativeRuntime?.childPid), Number(s?.pty?.runtime?.childPid)].find(ok) || null;
    const main = ok(Number(s?.pty?.pid)) ? Number(s.pty.pid) : null;
    const attached = ok(Number(s?.attachedPty?.pid)) ? Number(s.attachedPty.pid) : null;
    return { structured, main, attached, at: Date.now(), all: exited ? [] : [...new Set([structured, main].filter(Boolean))], ...(exited ? { exited: true } : {}) };
  }

  // opts.channelToken() 为假表示这次交接已被作废：spawn 前不再启动，spawn 后立刻按移交分支停掉自己起的进程。
  switchSessionChannel(sessionId, channel, opts = {}) {
    this._channelSwitchChains ||= new Map();
    const prev = this._channelSwitchChains.get(sessionId) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => this._switchSessionChannel(sessionId, channel, opts));
    const tail = run.catch(() => {});
    this._channelSwitchChains.set(sessionId, tail);
    tail.then(() => { if (this._channelSwitchChains.get(sessionId) === tail) this._channelSwitchChains.delete(sessionId); });
    return run;
  }

  async _switchSessionChannel(sessionId, channel, opts = {}) {
    if (!['structured', 'pty'].includes(channel)) throw new Error('未知通道：' + channel);
    if (!this._channelRelauncher) throw Object.assign(new Error('通道切换服务尚未就绪'), { code: 'CHANNEL_RELAUNCHER_MISSING' });
    const stale = () => typeof opts.channelToken === 'function' && !opts.channelToken();
    const superseded = () => Object.assign(new Error('这次交接已被取代'), { code: 'SUPERSEDED' });
    const current = this.sessions.get(sessionId);
    // 评审 N3：交接进行中会话被关闭——不再按同一 id 重新拉起。
    if (!current || current.closeRequestedAt) throw Object.assign(new Error('会话已关闭，不再切换通道'), { code: 'CHANNEL_SESSION_CLOSED' });
    if (stale()) throw superseded();
    // Codex 热接收尾：结构化句柄一直没停，原样交回。
    // m10 合同：带 restoreHandle 时原样放回原 NativeSession，不新建 app-server、不重启。
    if (opts.restoreHandle) {
      if (current && !current.channelDetached && current.pty === opts.restoreHandle) return current.pty;
      throw Object.assign(new Error('原结构化句柄已不在，不能原样放回'), { code: 'CHANNEL_RESTORE_MISSING' });
    }
    if (current && !current.channelDetached) await this.stopSessionForChannel(sessionId);
    if (stale()) throw superseded();
    if (this.sessions.get(sessionId)?.closeRequestedAt) throw Object.assign(new Error('会话已关闭，不再切换通道'), { code: 'CHANNEL_SESSION_CLOSED' });
    const meta = this._channelResumeMeta?.get(sessionId)
      || require('./session-capabilities').buildSessionResumeMeta(require('./session-store').loadSessionFile(sessionId) || { id: sessionId });
    if (!meta) throw new Error('找不到会话记录，无法交接');
    // m9 #195 第 1 条：Claude 换到终端必须接回同一段对话——缺省把交接 id 设为本会话的原生 id（buildClaudePtyLaunch 据此强制同 id）。
    if (channel === 'pty' && opts.channelHandoffId === undefined
        && require('./channel/registry').channelFamily(meta.kind || current?.info?.kind) === 'claude') {
      const handoffId = opts.resumeId || meta.ccSessionId || current?.info?.ccSessionId;
      if (handoffId) opts = { ...opts, channelHandoffId: handoffId };
    }
    const { channelToken: _token, ...launchOpts } = opts;
    const fresh = await this._channelRelauncher(meta, channel, launchOpts);
    if (stale() && fresh && fresh.ok !== false && this.sessions.has(sessionId) && !this.sessions.get(sessionId).channelDetached) {
      // 启动途中被作废：自己刚起的进程按移交分支停掉（条目保留给接手的那一路），不留第二个写入方。
      try { await this.stopSessionForChannel(sessionId); } catch (error) { console.warn('[channel] stop superseded start failed:', sessionId, error.message); }
      throw superseded();
    }
    if (!fresh || fresh.ok === false || !this.sessions.has(sessionId) || this.sessions.get(sessionId).channelDetached) {
      throw Object.assign(new Error('目标通道启动失败：' + (fresh?.message || fresh?.error || '会话未打开')), { code: 'channel-start-failed' });
    }
    this._channelResumeMeta?.delete(sessionId);
    return this.sessions.get(sessionId).pty;
  }

  // PTY 屏幕末尾文本（适配器 prelude 识别信任提示、横幅、🔒 用）。
  getChannelScreenText(sessionId, o = {}) {
    try { return require('./channel/screen').readSession(this.sessions.get(sessionId), o.lastLines ? { lastLines: o.lastLines } : undefined); }
    catch { return ''; }
  }

  // 热接：在同一会话上挂第二个终端（如 codex --remote ws://… resume <id>），输出进这个会话的终端视图，
  // 按键写给它。结构化进程不停。command 是交给 PowerShell 执行的一整行命令。
  spawnAttachedPty(sessionId, { command, cwd, env } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error('会话不存在');
    if (s.attachedPty) throw new Error('已经有一个挂接的终端');
    if (typeof command !== 'string' || !command.trim()) throw new Error('挂接命令为空');
    const p = require('./pty-host').spawnPty(pty, 'powershell.exe', ['-NoLogo', '-NoProfile', '-Command', command], {
      name: 'xterm-256color', cols: s.lastCols || 120, rows: s.lastRows || 30, cwd: cwd || s.info.cwd,
      env: env || s.pty?.options?.env || process.env, useConpty: true, conptyInheritCursor: false,
    });
    // 终审 P0-3②：挂接终端也登记进程归属（spawn 后立即记，PID 被回收前），关闭 / 强杀时按它核对。
    require('./pty-process-owner').recordPtySpawn(p);
    s.attachedPty = p;
    require('./channel/screen').trackPty(p, { cols: s.lastCols || 120, rows: s.lastRows || 30 });
    this._captureChannelProcessTree(p);
    p.onData(data => {
      if (this.sessions.get(sessionId)?.attachedPty !== p || !data) return;
      this._appendToRingBuffer(sessionId, data);
      const seq = ++this._outputSeq;
      s.lastOutputSeq = seq;
      if (s.terminalSnapshot) s.terminalSnapshot.write(data, seq);
      this.onData(sessionId, data, seq);
      this.emit('output', { sessionId, seq, data });
      this._channelController?.noteOutput(sessionId);
    });
    p.onExit(() => {
      if (s.attachedPty === p) s.attachedPty = null;
      this.emit('channel-attached-exit', { sessionId, pid: p.pid });
    });
    return p;
  }

  // 终审 P0-3②：会话关闭 / 休眠 / 主进程退出时，挂接的终端（PowerShell + codex --remote）一并结束，不留孤儿。
  // 与 stopAttachedPty 同一套幂等保护（ConPTY.kill 在 onExit 前不可重入）；不等退出，按启动快照收尾子进程。
  _endAttachedPty(sessionId, session) {
    const p = session?.attachedPty;
    if (!p) return false;
    const capture = this._captureChannelProcessTree(p);
    if (!this._ptyTerminationRequests.has(p)) {
      this._ptyTerminationRequests.add(p);
      const owner = require('./pty-process-owner').ptyProcessOwner(p);
      if (owner) this._ptyTerminationOwners.set(p, owner);
      try { p.kill(); }
      catch (error) {
        this._ptyTerminationRequests.delete(p); this._ptyTerminationOwners.delete(p);
        console.warn('[channel] end attached pty failed:', sessionId, error.message);
        return false;
      }
    }
    this._cleanupChannelProcessTree(sessionId, capture);
    session.attachedPty = null;
    return true;
  }

  async stopAttachedPty(sessionId, { timeoutMs = 8000 } = {}) {
    const s = this.sessions.get(sessionId);
    const p = s?.attachedPty;
    if (!p) return true;
    const capture = this._captureChannelProcessTree(p);
    // ConPTY.kill is not idempotent before onExit. Reuse the same held-handle
    // guard as main-PTY termination when close/return requests overlap.
    if (!this._ptyTerminationRequests.has(p)) {
      this._ptyTerminationRequests.add(p);
      try { p.kill(); }
      catch (error) { this._ptyTerminationRequests.delete(p); throw error; }
    }
    this._cleanupChannelProcessTree(sessionId, capture);
    const tree = require('./channel/process-tree'), deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && s.attachedPty === p && (capture ? tree.alive(capture.rootPid) : true)) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const ok = s.attachedPty !== p || (!!capture && !tree.alive(capture.rootPid));
    if (ok && s.attachedPty === p) s.attachedPty = null;
    // 负责人 #1359 P2-2：适配器不再按裸 PID 二次强杀，这里超时不能只回 false 让调用方当成已停——
    // 抛错走控制器失败路径（句柄留着待查，不另起写入方），避免留下孤儿终端。
    if (!ok) throw Object.assign(new Error('挂接的终端 ' + Math.round(timeoutMs / 1000) + ' 秒内没有退出'), { code: 'ATTACHED_PTY_STOP_TIMEOUT', pid: capture?.rootPid || p.pid || null });
    return ok;
  }

  killChannelProcessTree(sessionId, pid, opts = {}) {
    void sessionId;
    return require('./channel/process-tree').killTree(pid, opts);
  }

  getNativeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    return session && (session.pty?.isCliProvider || require('./agent-runtime-mode').isEventStreamBackend(session.info.runtimeBackend)) ? session.pty : null;
  }

  // 群聊快路径缓存：首次 groupChatWatcher.waitCliReady 通过后置 true，后续 groupChatWatcher.sendToPty 跳过冷启动 sleep。
  getGroupChatReady(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? !!s.groupChatReady : false;
  }

  setGroupChatReady(sessionId, ready) {
    const s = this.sessions.get(sessionId);
    if (s) s.groupChatReady = !!ready;
  }

  // 返回 PTY 最近一次产出输出的 ms 时间戳，用于 groupChatWatcher.sendToPty 活性兜底（write 后 300ms 内有无 echo）。
  getGroupChatLastActivity(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.groupChatLastActivity || 0) : 0;
  }

  // Monotonic PTY bytes received for a session.  Unlike the last-activity
  // timestamp this can safely answer "did the screen only repaint a little, or
  // did real streaming output arrive?" across watchdog samples.
  getGroupChatOutputBytes(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.groupChatOutputBytes || 0) : 0;
  }

  getAgentTurnStartSeq(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? (s.agentTurnStartSeq || 0) : 0;
  }

  // Record an authoritative provider lifecycle signal in the main process.
  // Claude UserPromptSubmit and Codex task_started both flow through here, so
  // group-chat delivery can use the same semantic truth as ordinary-session
  // runtime status instead of guessing from terminal bytes.
  // CLI 已退出、终端回到宿主 PowerShell 提示符。用来判断 SessionStart(startup)
  // 是用户重新拉起了 CLI，还是 CLI 里嵌套跑的另一个 codex 进程。
  isHostShellActive(sessionId) {
    const s = this.sessions.get(sessionId);
    return !!(s && detectHostShellTakeover(s.ringBuffer));
  }

  // TUI 里的 /new 结束了这条已绑定的线程（屏幕上有带它 id 的「To continue this session」）。
  // Codex 要等新线程第一次提问才报 SessionStart，那时这句可能早已滚远：Hub 自己提交的
  // /new 在确认时就把结论记在会话上；用户直接在终端里敲的，扫最近一次改绑之后的输出。
  noteCodexThreadEnded(sessionId, threadSid) {
    const s = this.sessions.get(sessionId);
    if (s && threadSid) s.codexEndedThreadSid = String(threadSid);
  }
  getSessionOutputMark(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? Number(s.outputChars) || 0 : 0;
  }
  // 标记之后产生、且仍在缓冲区里的输出（缓冲区已截断掉一部分时，取剩下的那段）。
  getSessionOutputSince(sessionId, mark) {
    const s = this.sessions.get(sessionId);
    if (!s) return '';
    const buffer = s.ringBuffer || '';
    const fresh = Math.max(0, (Number(s.outputChars) || 0) - (Number(mark) || 0));
    return fresh >= buffer.length ? buffer : buffer.slice(buffer.length - fresh);
  }
  // 改绑到新线程后旧证据作废：/resume 回到那条线程时，它已不再是「已结束」。
  noteCodexThreadBound(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.codexEndedThreadSid = null;
    s.codexBoundOutputMark = Number(s.outputChars) || 0;
  }
  isCodexThreadEnded(sessionId, boundSid) {
    const s = this.sessions.get(sessionId);
    if (!s || !boundSid) return false;
    if (s.codexEndedThreadSid === String(boundSid)) return true;
    // 用户直接在终端里敲的 /new：只看最近一次改绑之后的输出。
    return detectCodexThreadEnded(this.getSessionOutputSince(sessionId, s.codexBoundOutputMark || 0), boundSid);
  }


  noteAgentTurnStarted(sessionId, event = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (s.info.runtimeBackend === 'claude-stream-json' && event.signalSource !== 'claude-stream-json') return null;
    s.info.freshLaunch = false;
    const observedAt = Number(event.observedAt || event.startedAt) || Date.now();
    s.agentTurnStartSeq = (s.agentTurnStartSeq || 0) + 1;
    s.agentTurnStartedAt = observedAt;
    s.agentTurnActive = true;
    s.agentTurnId = event.turnId || null;
    s.agentTurnStartSource = event.signalSource || event.source || 'provider_lifecycle';
    const runtimeChanged = require('./codex-pty-runtime').observeCodexPtyRuntime(s, {
      state: 'running', source: s.agentTurnStartSource, startedAt: observedAt,
      turnId: s.agentTurnId,
    });
    if (runtimeChanged) this.emit('session-updated', this._toPublic(s.info));
    const payload = {
      sessionId,
      seq: s.agentTurnStartSeq,
      observedAt,
      signalSource: s.agentTurnStartSource,
      ...(typeof event.prompt === 'string' ? { prompt: event.prompt } : {}),
      turnId: event.turnId || null,
    };
    this.emit('agent-turn-started', payload);
    return payload;
  }

  prepareCodexFork(opts) {
    return require('./codex-cross-account-fork').prepareCrossAccountCodexFork(opts, {
      config: require('./codex-global-account').currentConfig(),
    });
  }

  // 只读：CLI hook 报告的本轮是否仍在进行（AI 编排模式据此决定何时投递通知）。
  isAgentTurnActive(sessionId) {
    const s = this.sessions.get(sessionId);
    return !!(s && s.agentTurnActive);
  }

  // 只读：本轮开工时刻（毫秒），没有进行中的回合返回 0。
  getAgentTurnStartedAt(sessionId) {
    const s = this.sessions.get(sessionId);
    return s && s.agentTurnActive ? Number(s.agentTurnStartedAt) || 0 : 0;
  }

  noteAgentTurnFinished(sessionId, event = {}) {
    const s = this.sessions.get(sessionId);
    if (!s || !s.agentTurnActive) return false;
    if (s.agentTurnId && event.turnId && s.agentTurnId !== event.turnId) return false;
    const at = Number(event.completedAt || event.abortedAt || event.failedAt) || Date.now();
    if (at < s.agentTurnStartedAt) return false;
    s.agentTurnActive = false;
    const runtimeChanged = require('./codex-pty-runtime').observeCodexPtyRuntime(s, {
      state: event.failedAt ? 'failed' : event.abortedAt ? 'interrupted' : 'completed',
      source: event.failedAt ? 'codex-turn-failed' : event.abortedAt ? 'codex-turn-aborted' : 'codex-turn-complete',
      completedAt: at, turnId: event.turnId || s.agentTurnId,
      evidence: event.message || null,
    });
    if (runtimeChanged) this.emit('session-updated', this._toPublic(s.info));
    return true;
  }

  noteCodexHookActivity(sessionId, event, parsed, observedAt = Date.now()) {
    const entry = this.sessions.get(sessionId);
    const changed = require('./codex-pty-runtime').observeCodexHookActivity(entry, event, parsed, observedAt);
    if (changed) this.emit('session-updated', this._toPublic(entry.info));
    return changed;
  }

  // FIX-F（2026-05-01）：在已存在的 PTY 上重新启动 CLI 进程（不重 spawn PTY）。
  //   场景：CLI 自我退出（Codex 自动更新 / Gemini OAuth refresh / Claude panic），
  //   PTY 控制权回到宿主 shell（PowerShell / bash），ring buffer 末尾是 host prompt。
  //   往 PTY 写启动命令重新拉起 CLI；不带 resume，启动新 session（context 干净）。
  //   命令前导空格抑制 shell 历史记录，避免污染。
  // 返回 true 已写命令，false 找不到 session 或 kind 不支持。
  // 返回要写进 Claude 系统提示的规则文件；不适用时返回 null（见 _createSession 的说明）。
  // version 仍是通用规则那一版（随消息补送靠它判断「系统提示里已有同一版」），文件本身的版本另记 fileVersion。
  hubRulesSystemPrompt(opts = {}, purpose = opts.purpose) {
    const store = this.memoryService?.hubRules;
    if (!store) return null;
    if (require('./hub-rules').skipsHubRules(purpose) || require('./session-scenes').isCleanPurpose({...opts,purpose})) return null;
    if (opts.appendSystemPromptFile && !store.isSystemPromptFile(opts.appendSystemPromptFile)) return null;
    const extra = require('./auto-dispatch-rules').autoRuleFor(purpose);
    let rules = null;
    try { rules = store.injection(); }
    catch (error) { console.warn('[hub-rules] 读取规则失败：', error && error.message); }
    if (!rules && !extra) return null;
    try {
      const file = store.systemPromptFile(rules, { extra });
      const label = [rules && rules.label, extra && extra.label].filter(Boolean).join(' + ');
      const fileVersion = (/rules-([0-9a-f]{16})\.md$/.exec(file) || [])[1];
      return { file, version: rules ? rules.version : undefined, label, ...(extra && fileVersion ? { fileVersion, autoRule: extra.version } : {}) };
    } catch (error) {
      console.warn('[hub-rules] 规则写入系统提示失败，改为随第一条消息送达：', error && error.message);
      return null;
    }
  }
  // 会话记录里的「启动时写进系统提示的规则」
  static hubRulesRecord(r) {
    return r ? { version: r.version, label: r.label, ...(r.fileVersion ? { fileVersion: r.fileVersion, autoRule: r.autoRule } : {}) } : undefined;
  }

  // CLI 自己退出后原地重拉：场景会话照样换上场景的系统提示（环境变量在 PTY 建立时已写进 shell，沿用）。
  _sceneRelaunchFlags(s, family) {
    const scenes = require('./session-scenes');
    if (!scenes.isCleanPurpose(s.info)) return '';
    const launch = scenes.applySceneLaunch(family === 'codex' ? 'codex' : 'claude', { purpose: s.info.purpose, scene: s.info.scene }, { dataDir: getHubDataDir(), hub: { port: this.hookPort, token: this.hookToken } });
    if (family === 'codex') {
      return launch.codexInstructionFile ? ` -c "model_instructions_file=${launch.codexInstructionFile.replace(/\\/g, '\\\\')}"` : '';
    }
    if (!launch.systemPromptFile) return '';
    return ` --system-prompt-file "${launch.systemPromptFile}" --disable-slash-commands --no-chrome --tools ${launch.claudeTools.join(',')}`
      + launch.addDirs.map(dir => ` --add-dir "${dir}"`).join('')
      + (launch.mcpConfigFile ? ` --mcp-config "${launch.mcpConfigFile}" --strict-mcp-config` : '');
  }

  beginChannelRestart(sessionId, reason = 'restart') {
    try { return this._channelController?.beginRestart(sessionId, reason) || { ok: true }; }
    catch (error) { return { ok: true, warning: error.message }; }
  }
  endChannelRestart(sessionId) { try { this._channelController?.endRestart?.(sessionId); } catch {} }
  isChannelRestarting(sessionId) { try { return !!this._channelController?.isRestarting?.(sessionId); } catch { return false; } }

  relaunchCli(sessionId, options = {}) {
    // 负责人 #966（终审 P1-A）：重启锁只在真要重拉时登记（所有提前返回都在登记之前），且重拉结束必释放；
    // 否则 restarting 永不清，isBusy 永真，自动兜底与手动切换永久被拒。
    const reason = options.reason || 'relaunch';
    const s = this.sessions.get(sessionId);
    if (s && require('./agent-runtime-mode').isEventStreamBackend(s.info.runtimeBackend)) {
      const runtime = s.info.nativeRuntime;
      if (runtime && ['starting','running','waiting'].includes(runtime.state)) return false;
      if (!SessionManager.prototype.beginChannelRestart.call(this, sessionId, reason).ok) return false;
      let reconnecting;
      try { reconnecting = Promise.resolve(s.pty.reconnect()); }
      catch (error) { reconnecting = Promise.reject(error); }
      reconnecting.catch(error => {
        s.info.nativeActionError = error.message;
        this.emit('codex-session-updated', this._toPublic(s.info));
      }).finally(() => SessionManager.prototype.endChannelRestart.call(this, sessionId));
      return true;
    }
    if (!s || !s.pty) return false;
    if (s.info.runtimeBackend === 'claude-stream-json') return false;
    if (s.info.codexRuntimeHome) {
      s.info.codexSwitchStatus = {status:'attention',message:'Codex 已退出，请休眠后恢复此会话，以保留原会话历史和账号',at:Date.now()};
      this.emit('session-updated',this._toPublic(s.info));
      return false;
    }
    if (!SessionManager.prototype.beginChannelRestart.call(this, sessionId, reason).ok) return false;
    const end = () => SessionManager.prototype.endChannelRestart.call(this, sessionId);
    let pending = false;
    try {
      const result = SessionManager.prototype._relaunchPtyCli.call(this, s, sessionId, options);
      pending = typeof result?.then === 'function';
      if (!pending) return result;
      void result.then(end, end);
      return true;
    } finally {
      if (!pending) end();
    }
  }

  _relaunchPtyCli(s, sessionId, options = {}) {
    const kind = s.info && s.info.kind;
    const modelId = s.info && s.info.currentModel && s.info.currentModel.id;
    const meetingId = s.info && s.info.meetingId;
    // 群聊成员：复用 buildGroupChatIsolationFlags 输出 (v2 后仅 --settings,不含
    //   --disable-slash-commands;详见该函数注释)。
    // 用 isClaudeFamily 同时覆盖主 kind 与 *-resume 形态。
    const runtimeKind = (s.info && s.info.transcriptKind) || kind;
    const baseKind = (typeof runtimeKind === 'string') ? runtimeKind.replace(/-resume$/, '') : runtimeKind;
    const isClaudeCli = isClaudeFamily(baseKind);
    const autonomous = !!(s.info && s.info.autonomous);
    // Code Agent 不认 --settings，群聊隔离 overlay 对它无效，不传。
    const isolation = isClaudeCli && !isCodeAgentKind(baseKind) ? buildGroupChatIsolationFlags(meetingId || autonomous) : '';
    let cmd;
    if (isCodeAgentKind(runtimeKind)) {
      // 原地重拉开一个新的 CLI 进程（同 Claude）。它不认 --session-id，新身份要等 hook 上报：
      // 先清掉旧绑定并标记待绑定，否则新进程的 hook 会因 id 不同被当成外来会话丢弃。
      // 号池会话的配置目录是它那个号的目录（环境变量随 PTY 选项保留，这里的 config 也要一致）。
      const config = { ...require('./codeagent-config').resolveCodeAgentConfig(process.env),
        ...(s.info && s.info.codeagentConfigDir ? { configDir: s.info.codeagentConfigDir } : {}) };
      // 原地重拉是一个全新的 CodeAgent 进程，按当前规则重新写进系统提示（同 Claude）。
      const relaunchRules = this.hubRulesSystemPrompt(s.info || {});
      if (s.info) s.info.hubRulesSystem = SessionManager.hubRulesRecord(relaunchRules);
      const launch = buildCodeAgentPtyLaunch(sessionId, 'codeagent', {
        model: modelId, effort: s.info && s.info.effort, mcpConfigFile: s.claudeMcpConfigFile,
        mcpProfile: s.info && s.info.mcpProfile, appendSystemPromptFile: relaunchRules ? relaunchRules.file : undefined,
        purpose: s.info && s.info.purpose,
        codeagentModelPick: false,
      }, s.info && s.info.cwd, s.pty.options?.env || process.env, config);
      if (launch.memberMcpLearn) scheduleNativeMcpLearn(this, sessionId, Number(s.pty?.pid), launch.memberMcpLearn);
      Object.assign(s.info, { ccSessionId: undefined, transcriptPath: undefined, codeagentIdentityPending: true, codeagentModelPick: false });
      cmd = launch.cmd;
    } else if (isCodexCliKind(runtimeKind)) {
      // relaunch：API 模式时 codex 用 isolated CODEX_HOME，从 info.codexSessionsRoot 反推
      const codexConfigDir = s.info?.codexRuntimeHome || (s.info && s.info.codexSessionsRoot ? path.dirname(s.info.codexSessionsRoot) : null);
      dismissCodexUpdatePrompt(undefined, codexConfigDir);
      dismissCodexRateLimitDialog(undefined, codexConfigDir);
      // relaunch 要沿用会话自己选过的档位；群聊成员也不例外。
      const codexRelaunchModel = modelId || DEFAULT_MODEL_BY_KIND.codex;
      const codexReasoningArg = buildCodexReasoningConfigArg(normalizeCodexEffort(s.info && s.info.effort))
        + buildCodexSpeedTierArg(resolveCodexSpeedTier(runtimeKind, s.info && s.info.codexSpeedTier))
        + buildCodexContextWindowArg(resolveCodexContextWindow(codexRelaunchModel, s.info && s.info.contextMax, { configDir: codexConfigDir }));
      ensureCodexMcpEntries(codexConfigDir, [], CODEX_MANAGED_MCP_NAMES);
      cmd = ` codex --dangerously-bypass-approvals-and-sandbox --model ${codexRelaunchModel}${codexReasoningArg}${this._sceneRelaunchFlags(s, 'codex')}`;
      const relaunchMcpProfile = resolveCodexMcpProfile(runtimeKind, s.info && s.info.mcpProfile);
      const relaunchMcpEntries = relaunchMcpProfile === 'none' ? [] : s.codexMcpEntries;
      cmd += buildCodexEphemeralMcpArgs([...(relaunchMcpEntries || []), ...(s.codexPinnedMcpEntries || [])]);
      if (s.info && s.info.memberAccess === 'read') cmd = codexReadOnlyCommand(cmd);
      cmd += buildCodexMcpIsolationArgs(codexConfigDir, {
        meetingId,
        cwd: s.info && s.info.cwd,
        mcpProfile: relaunchMcpProfile,
        allowedNames: relaunchMcpProfile === 'none'
          ? []
          : [...CODEX_MANAGED_MCP_NAMES, ...(relaunchMcpEntries || []).map((entry) => entry && entry.name)],
      });
      cmd += PTY_ENTER;
    } else if (kind === 'gemini' || kind === 'gemini-resume') {
      // 直接起的 agy 没有 PowerShell 宿主：往里写启动命令会被当成一条消息发给 agy。改由「重连」整体重开。
      if (s.pty?.hubAgyDirect) {
        s.info.nativeActionError = 'Antigravity 未原地重启：这个终端没有 PowerShell 宿主，请点「重连」或休眠后恢复';
        this.emit('session-updated', this._toPublic(s.info));
        return false;
      }
      try {
        const profileTools = require('./antigravity-subscription-profiles');
        const cleanPurpose = require('./session-scenes').isCleanPurpose(s.info);
        const accountOpts = {...s.info, useResume:true,
          ...(cleanPurpose ? {transcriptPath:undefined, resumeTranscriptPath:undefined} : {})};
        const profile = profileTools.profileForSession(accountOpts, getConfig(), process.env);
        const boundEnv = s.antigravityEnv || s.pty.options?.env;
        if (profile.id !== 'default' && (!boundEnv || boundEnv.AI_HUB_ANTIGRAVITY_PROFILE !== profile.id))
          throw new Error('独立账号的原终端环境不可用，请休眠后恢复此会话');
        if (profile.id !== 'default' && path.resolve(boundEnv.AI_HUB_ANTIGRAVITY_HOME || '').toLowerCase() !== profile.home.toLowerCase())
          throw new Error('独立账号的原终端目录已改变，请休眠后恢复此会话');
        if (cleanPurpose && profile.id !== 'default') throw new Error('独立账号暂不支持写作等专用上下文');
        // 终端里原地换模型重拉：沿用卡片选的权限档（AI 驱动的终端轮次照旧全自动），不静默升权（W-E，agy 第 10 轮 P1-2）。
        const permissionMode = require('./channel/adapters/agy.js').terminalPermission({ info: s.info });
        cmd = require('./antigravity-config').launchCommand({...s.info,model:modelId,useResume:!!s.info.geminiChatId,
          ...(permissionMode ? { permissionMode } : {})},boundEnv || process.env);
        if (profile.network) {
          if (boundEnv?.AI_HUB_ANTIGRAVITY_PROXY !== profile.network.proxy)
            throw new Error('此终端的专线配置已改变，请休眠后恢复此会话');
          const ptyProcess = s.pty;
          const current = () => this.sessions.get(sessionId) === s && s.pty === ptyProcess
            && !s.closeRequestedAt && !s.suspendRequestedAt && !s.confirmedExit;
          s.info.launchProgress = { state: 'starting', step: '正在验证出口专线…', startedAt: Date.now() };
          s.info.nativeActionError = null;
          this.emit('session-updated', this._toPublic(s.info));
          return require('./antigravity-exit').checkedNetwork(profile.network).then(() => {
            if (!current()) return;
            ptyProcess.write(cmd);
            require('./channel/adapters/agy.js').noteTerminalLaunch(sessionId, permissionMode);
            s.groupChatReady = false;
          }).catch(error => {
            if (current()) s.info.nativeActionError = 'Antigravity 未重启：' + error.message;
          }).finally(() => {
            if (!current()) return;
            s.info.launchProgress = null;
            this.emit('session-updated', this._toPublic(s.info));
          });
        }
        require('./channel/adapters/agy.js').noteTerminalLaunch(sessionId, permissionMode); // 重拉后的档位（#2067 P2）
      } catch (error) {
        s.info.nativeActionError = 'Antigravity 未重启：' + error.message;
        this.emit('session-updated', this._toPublic(s.info));
        return false;
      }
    } else if (kind === 'claude' || kind === 'claude-resume') {
      // 默认 --effort max（CLAUDE_HUB_NO_EFFORT_MAX=1 可关），但会话显式
      // 选过档位时必须沿用，不能在 CLI 原地重拉后静默回到 max。
      // 默认 model 跟随 DEFAULT_MODEL_BY_KIND.claude（当前 Opus 4.8 1M）。
      // 默认叠 fast 模式 settings（CLAUDE_HUB_NO_FAST=1 可关）—— 与 createSession
      //   spawn block 对齐，防止 relaunch 后丢 fast 状态。
      //   会话自己关过 fast（info.fastMode === false）时也要沿用，否则 relaunch
      //   会把用户显式关掉的开关又打开。
      const effort = CLAUDE_EFFORT_LEVELS.has(s.info && s.info.effort) ? s.info.effort : 'max';
      const effortFlag = process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' ? '' : ` --effort ${effort}`;
      const cv = getConfigValues();
      const fast = shouldUseClaudeFastSettings(cv, { fastMode: s.info && s.info.fastMode, autonomous });
      const assistantAuto = ['hub-assistant','hub-photo-assistant'].includes(s.info?.purpose) && autonomous;
      // 所有设置叠成一份 --settings（claudeRelaunchSettingsFlag）：群聊隔离（群聊成员与自动执行会话）、fast / 标准档、
      // 自动执行会话的免确认（重拉带 bypassPermissions，账号缺标记时不弹「No, exit」确认框，2026-12-02 P0），以及终端钩子。
      const fastFlag = claudeRelaunchSettingsFlag(sessionId, s.pty.options?.env, [
        isolation ? ensureGroupChatSettings(getHubDataDir()) : null,
        fast ? resolveAsarUnpacked('claude-subscription-fast-settings.json')
          : (s.info?.fastMode === false || assistantAuto) ? resolveAsarUnpacked('claude-subscription-standard-settings.json') : null,
      ], autonomous ? { skipDangerousModePermissionPrompt: true } : {});
      // 单人和群聊都沿用自己的 MCP 档位；群聊与 autonomous 额外恢复 research config。
      const mcpPlan = (meetingId || (autonomous && s.claudeMcpConfigFile))
        ? buildClaudeMeetingMcpArgs({
          mcpConfigFile: s.claudeMcpConfigFile,
          mcpProfile: s.info && s.info.mcpProfile,
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        })
        : buildClaudeMcpProfileArgs({
          mcpProfile: s.info && s.info.mcpProfile,
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        });
      const mcpFlag = mcpPlan && mcpPlan.args ? mcpPlan.args : '';
      const relaunchPermissionFlag = claudePermissionModeArg({ autonomous });
      // 原地重拉是一个全新的 Claude 进程，按当前规则重新写进系统提示。
      const relaunchRules = this.hubRulesSystemPrompt(s.info || {});
      if (s.info) s.info.hubRulesSystem = SessionManager.hubRulesRecord(relaunchRules);
      const rulesFlag = relaunchRules ? ` --append-system-prompt-file "${relaunchRules.file}"` : '';
      const addDirFlag = claudeNativeAddDirs([]).map(dir => ` --add-dir "${dir}"`).join('');
      cmd = ` claude --model ${modelId || DEFAULT_MODEL_BY_KIND.claude}${effortFlag}${relaunchPermissionFlag}${fastFlag}${mcpFlag}${addDirFlag}${rulesFlag}${this._sceneRelaunchFlags(s, 'claude')}${PTY_ENTER}`;
    } else if (deepseekClaude.isDeepSeekClaudeKind(kind)) {
      // PTY 的环境变量（接入端点、Key、模型名、配置目录）在会话创建时已经写好，原地重拉只需同一套参数。
      const route = s.info && (s.info.deepseekActiveRoute || s.info.deepseekRoute);
      const relaunchRules = this.hubRulesSystemPrompt(s.info || {});
      if (s.info) s.info.hubRulesSystem = SessionManager.hubRulesRecord(relaunchRules);
      const rulesFlag = relaunchRules ? ` --append-system-prompt-file "${relaunchRules.file}"` : '';
      const wire = deepseekClaude.wireModel(modelId, route);
      const effort = CLAUDE_EFFORT_LEVELS.has(s.info && s.info.effort) ? s.info.effort : DEEPSEEK_CLAUDE_DEFAULT_EFFORT;
      const effortFlag = process.env.CLAUDE_HUB_NO_EFFORT_MAX === '1' ? '' : ` --effort ${effort}`;
      const mcpPlan = (meetingId || (autonomous && s.claudeMcpConfigFile))
        ? buildClaudeMeetingMcpArgs({
          mcpConfigFile: s.claudeMcpConfigFile,
          mcpProfile: (s.info && s.info.mcpProfile) || 'none',
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        })
        : buildClaudeMcpProfileArgs({
          mcpProfile: (s.info && s.info.mcpProfile) || 'none',
          cwd: s.info && s.info.cwd,
          hubDataDir: getHubDataDir(),
        });
      const mcpFlag = mcpPlan && mcpPlan.args ? mcpPlan.args : '';
      const addDirFlag = claudeNativeAddDirs([]).map(dir => ` --add-dir "${dir}"`).join('');
      // 群聊隔离与终端钩子叠成一份 --settings；钩子脚本在会话自己的配置目录（~/.claude-deepseek）。
      const settingsFlag = claudeRelaunchSettingsFlag(sessionId, s.pty.options?.env, [isolation ? ensureGroupChatSettings(getHubDataDir()) : null]);
      cmd = ` claude --model ${wire}${effortFlag}${claudePermissionModeArg({ permissionMode: 'bypassPermissions' })}${mcpFlag}${addDirFlag}${rulesFlag}${this._sceneRelaunchFlags(s, 'claude')}${settingsFlag}${PTY_ENTER}`;
    } else if (kind === 'deepseek' || kind === 'deepseek-resume') {
      const mcpPlan = meetingId ? buildClaudeMeetingMcpArgs({
        mcpConfigFile: s.claudeMcpConfigFile,
        mcpProfile: (s.info && s.info.mcpProfile) || 'lean',
        cwd: s.info && s.info.cwd,
        hubDataDir: getHubDataDir(),
      }) : null;
      const mcpFlag = mcpPlan && mcpPlan.args ? mcpPlan.args : '';
      cmd = ` claude --model ${normalizeLegacyDeepSeekClaudeModel(modelId)} --permission-mode bypassPermissions${mcpFlag}${isolation}${PTY_ENTER}`;
    } else if (isKimiCliKind(kind)) {
      cmd = `${kimiCommandPrefix(process.env)} --yolo${kimiModelArg(modelId || DEFAULT_MODEL_BY_KIND.kimi, process.env)}${PTY_ENTER}`;
    } else {
      return false;
    }
    s.pty.write(cmd);
    if (isCodexCliKind(runtimeKind)) {
      this._recordManagedCodexLaunch(sessionId, cmd, options.trigger || 'relaunch');
    }
    // 重置 group-chat 快路径缓存：CLI 是新启动，必须重新走冷启动流程
    s.groupChatReady = false;
    if (isCodeAgentKind(runtimeKind)) {
      require('./codeagent-model-picker').resetFailure(sessionId);
      // CodeAgent 交互模式不认 --model，选模型后菜单又会把全局默认恢复原样，所以重拉出来的新进程回到 CLI 默认模型。
      // 只有用户明确选中过、且当前显示的仍是那个模型时，才再走一次 /model 菜单（随后的第一条消息会等它做完）；
      // 历史选型标记（codeagentModelPick）和从记录里观察到的默认模型都不会触发。
      const userModel = s.info && s.info.codeagentUserModel;
      if (userModel && modelId === userModel && !codeAgentReadOnly(s.info)) {
        this.emit('codeagent-model-pick', { sessionId, modelId: userModel, reason: 'relaunch' });
      }
    }
    return true;
  }

  getAllSessions() {
    const { liveTurnSnapshot } = require('./renderer-reload-restore');
    // liveTurn：终端会话这一轮还在进行。界面重新载入后据此接回「运行中」（core/renderer-reload-restore.js）。
    return Array.from(this.sessions.values())
      .map(s => { const live = liveTurnSnapshot(s); return live ? { ...s.info, liveTurn: live } : { ...s.info }; })
      .sort(compareLatestReplyDesc);
  }

  // Returns the public shape used by renderer IPC and 'session-updated' events.
  _toPublic(info) {
    return {
      // 千问 / GLM 走终端时没有 runtimeBackend，卡片提示（如 Token Plan 改道说明）也要随更新送到界面。
      ...(isAcpKind(info.kind) ? {cliRuntime:info.cliRuntime||null,nativeActionError:info.nativeActionError || null} : {}),
      // Antigravity 结构化（kind=gemini、runtimeBackend=agy-acp）同样要下发：否则渲染层每轮把能力与思考档清成空，
      // 「可恢复会话」判不出、思考档读不到引擎实时值（P0-1）。PTY 态 runtimeBackend 为空，不受影响。
      ...(isAcpKind(info.kind) || info.runtimeBackend === 'agy-acp' ? {acpSid:info.acpSid,acpProfileId:info.acpProfileId,
        acpCapabilities:info.acpCapabilities,acpConfigOptions:info.acpConfigOptions} : {}),
      ...(info.acpCommands ? {acpCommands:info.acpCommands} : {}),
      ...(info.runtimeBackend ? {runtimeBackend:info.runtimeBackend,nativeRuntime:info.nativeRuntime,
        nativeConfig:info.nativeConfig,
        ...(info.nativeMigrationDraft ? {nativeMigrationDraft:info.nativeMigrationDraft} : {}),
        codexApprovalPolicy:info.codexApprovalPolicy,codexSandbox:info.codexSandbox,
        nativeThreadChoices:info.nativeThreadChoices || [],nativeActionError:info.nativeActionError || null,
        ...(info.codexSharedControl ? {codexSharedControl:info.codexSharedControl} : {}),
        ...(info.nativeSharedControl ? {nativeSharedControl:info.nativeSharedControl} : {})} : {}),
      // PTY 会话显式带空值：renderer 按 {...旧, ...新} 合并，缺字段会让原生时代的后端残留下来。
      ...(info.agentRuntime === 'pty' ? {agentRuntime:'pty',runtimeBackend:null,nativeRuntime:null,
        ...(info.runtimeTruth ? {runtimeTruth:info.runtimeTruth} : {}),
        ...(info.nativeActionError ? {nativeActionError:info.nativeActionError} : {}),
        hookIntegrationWarning:info.hookIntegrationWarning || null} : {agentRuntime:null}),
      channelPrimary: info.channelPrimary || null, channel: info.channel || null, channelFence: info.channelFence || null,
      ...(info.aiTerminalOnly ? { aiTerminalOnly: true } : {}),
      ...(info.agyPermissionMode ? { agyPermissionMode: info.agyPermissionMode } : {}),
      ...(info.channelState ? { channelState: info.channelState } : {}),
      id: info.id,
      meetingId: info.meetingId || null,
      title: info.title,
      kind: info.kind,
      freshLaunch: info.freshLaunch === true,
      // Antigravity 终端启动进度（第二轮 B）：清掉时显式发 null，renderer 合并时才会覆盖旧值。
      ...(info.launchProgress !== undefined || /^gemini(?:-resume)?$/.test(info.kind) ? { launchProgress: info.launchProgress ?? null } : {}),
      ...(info.agyRecovery !== undefined ? { agyRecovery: info.agyRecovery } : {}),
      cwd: info.cwd,
      unreadCount: info.unreadCount,
      lastMessageTime: info.lastMessageTime,
      // 本次进程启动（新建或恢复）的时刻；文件面板据此列出「本会话改动」。
      ...(Number.isFinite(info.createdAt) ? { spawnedAt: info.createdAt } : {}),
      ...(typeof info.lastCompletedAt === 'number' ? { lastCompletedAt: info.lastCompletedAt } : {}),
      lastOutputPreview: info.lastOutputPreview,
      ...(info.pinned !== undefined ? { pinned: info.pinned } : {}),
      ...(info.bottomed !== undefined ? { bottomed: info.bottomed } : {}),
      ...(info.ccSessionId !== undefined ? { ccSessionId: info.ccSessionId } : {}),
      ...(info.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: info.codeagentForkSourceSessionId } : {}),
      ...(info.codeagentPoolAccount ? { codeagentPoolAccount: info.codeagentPoolAccount, codeagentPoolLabel: info.codeagentPoolLabel || '' } : {}),
      ...(info.transcriptPath !== undefined ? { transcriptPath: info.transcriptPath } : {}),
      ...(info.codexSid !== undefined ? { codexSid: info.codexSid } : {}),
      ...(info.codexSessionsRoot !== undefined ? { codexSessionsRoot: info.codexSessionsRoot } : {}),
      ...(info.codexAllowMtimeFallback ? { codexAllowMtimeFallback: true } : {}),
      ...(info.codexProfile !== undefined ? { codexProfile: info.codexProfile } : {}),
      ...(info.codexProfileLabel !== undefined ? { codexProfileLabel: info.codexProfileLabel } : {}),
      ...require('./session-capabilities').codexSessionAccountMeta(info),
      ...(info.codexSwitchStatus !== undefined ? {codexSwitchStatus:info.codexSwitchStatus} : {}),
      ...(info.codexAccountProcessOwned !== undefined ? {codexAccountProcessOwned:info.codexAccountProcessOwned} : {}),
      ...(info.codexAccountUncertain !== undefined ? {codexAccountUncertain:info.codexAccountUncertain} : {}),
      ...require('./session-capabilities').claudeSessionAccountMeta(info),
      ...(info.claudeSwitchStatus ? { claudeSwitchStatus: info.claudeSwitchStatus } : {}),
      ...(info.deepseekRoute ? { deepseekRoute: info.deepseekRoute } : {}),
      ...(info.deepseekActiveRoute ? { deepseekActiveRoute: info.deepseekActiveRoute } : {}),
      ...(info.mcpProfile !== undefined ? { mcpProfile: info.mcpProfile } : {}),
      ...(info.fastMode !== undefined ? { fastMode: info.fastMode } : {}),
      ...(info.autonomous !== undefined ? { autonomous: info.autonomous } : {}),
      ...(info.autoResumeDisabled === true ? { autoResumeDisabled: true } : {}),
      ...(info.effort !== undefined ? { effort: info.effort } : {}),
      ...(info.codexSpeedTier !== undefined ? { codexSpeedTier: info.codexSpeedTier } : {}),
      ...(info.geminiChatId !== undefined ? { geminiChatId: info.geminiChatId } : {}),
      ...(info.geminiProjectHash !== undefined ? { geminiProjectHash: info.geminiProjectHash } : {}),
      ...(info.geminiProjectRoot !== undefined ? { geminiProjectRoot: info.geminiProjectRoot } : {}),
      ...(info.antigravityProfile !== undefined ? {antigravityProfile:info.antigravityProfile} : {}),
      ...(info.antigravityProfileLabel !== undefined ? {antigravityProfileLabel:info.antigravityProfileLabel} : {}),
      ...(info.antigravityProfileHome !== undefined ? {antigravityProfileHome:info.antigravityProfileHome} : {}),
      ...(info.kimiSid !== undefined ? { kimiSid: info.kimiSid } : {}),
      ...(info.kimiSessionDir !== undefined ? { kimiSessionDir: info.kimiSessionDir } : {}),
      ...(info.currentModel ? { model: info.currentModel.id } : {}),
      ...(info.currentModel ? { currentModel: info.currentModel } : {}),
      ...(info.codeagentActualModel ? { codeagentActualModel: info.codeagentActualModel } : {}),
      ...(info.codeagentLaunchModel ? { codeagentLaunchModel: info.codeagentLaunchModel } : {}),
      ...(info.codeagentRequestedModel ? { codeagentRequestedModel: info.codeagentRequestedModel } : {}),
      ...(typeof info.codeagentModelPick === 'boolean' ? { codeagentModelPick: info.codeagentModelPick } : {}),
      ...(info.codeagentRouteModel ? { codeagentRouteModel: info.codeagentRouteModel } : {}),
      ...(info.effort ? { effort: info.effort } : {}),
      ...(typeof info.contextPct === 'number' ? { contextPct: info.contextPct } : {}),
      ...(typeof info.contextUsed === 'number' ? { contextUsed: info.contextUsed } : {}),
      ...(info.sessionUsage ? { sessionUsage: info.sessionUsage } : {}),
      ...(typeof info.contextMax === 'number' ? { contextMax: info.contextMax } : {}),
      ...(typeof info.contextEffectiveMax === 'number' ? { contextEffectiveMax: info.contextEffectiveMax } : {}),
      ...(info.backgroundJobs ? { backgroundJobs: info.backgroundJobs } : {}),
      ...(typeof info.contextEffectiveObservedAt === 'number'
        ? { contextEffectiveObservedAt: info.contextEffectiveObservedAt }
        : {}),
      ...(info.userRenamed ? { userRenamed: true } : {}),
      ...(info.autoTitleGenerated ? { autoTitleGenerated: true } : {}),
      ...(info.autoTitleControlRechecked ? { autoTitleControlRechecked: true } : {}),
      ...(info.branchSourceSessionId ? { branchSourceSessionId: info.branchSourceSessionId } : {}),
      ...(Number.isInteger(Number(info.branchIndex)) && Number(info.branchIndex) > 0
        ? { branchIndex: Number(info.branchIndex) }
        : {}),
      ...(typeof info.branchAutoTitlePending === 'boolean'
        ? { branchAutoTitlePending: info.branchAutoTitlePending }
        : {}),
      ...(info.status !== undefined ? { status: info.status } : {}),
      connectionIssue: info.connectionIssue || null,
      ...(info.readOnly ? { readOnly: true } : {}),
      ...(info.provider ? { provider: info.provider } : {}),
      ...(info.nativeSession ? { nativeSession: info.nativeSession } : {}),
      ...(info.purpose ? { purpose: info.purpose } : {}),
      ...(typeof info.scene === 'string' && info.scene ? { scene: info.scene } : {}),
      writingContextWarning: info.writingContextWarning || null,
      userContextWarning: info.userContextWarning || null,
      ...(info.researchSessionId ? { researchSessionId: info.researchSessionId } : {}),
      ...(info.hiddenFromSidebar ? { hiddenFromSidebar: true } : {}),
      ...(info.openInBackground ? { openInBackground: true } : {}),
      completionNotificationEnabled: info.completionNotificationEnabled === true,
      ...channelMetaView(info),
    };
  }

  // Returns array of public session objects for renderer IPC.
  listSessions() {
    return Array.from(this.sessions.values())
      .map(s => this._toPublic(s.info))
      .sort(compareLatestReplyDesc);
  }

  // 每个活跃会话 pty 顶层进程的 PID。全机残留回收（core/process-reclaim.js）
  // 靠它把「正在用的会话外壳」和「会话结束后没退干净的空壳」区分开——两者在
  // 系统里长得一模一样（都是 powershell.exe -NoProfile -NoLogo，见 :1008），
  // 光看进程信息无法分辨，只有 Hub 自己知道哪些还在用。
  //
  // node-pty 一直暴露着 ptyProcess.pid（ConPTY 下是 _innerPid），此前从未被读取过。
  listLivePtyPids() {
    const pids = [];
    for (const s of this.sessions.values()) {
      const pid = Number(s && s.pty && s.pty.pid);
      if (Number.isFinite(pid) && pid > 0) pids.push(pid);
    }
    return pids;
  }

  // Appends terminal-facing PTY data to the session's ring buffer, capping at
  // RING_BUFFER_BYTES (tail-slice). Codex data has already passed through the
  // xterm scrollback-safety rewrite; other runtimes remain byte-for-byte.
  // After truncation, trims any lone low-surrogate left at the start of the buffer
  // that could result from cutting a UTF-16 surrogate pair at the boundary.
  // Extracted as a named method so tests can drive it without spawning a real PTY.
  _appendToRingBuffer(id, data) {
    const s = this.sessions.get(id);
    if (!s) return;
    // 累计输出字符数：缓冲区截断后长度不再增长，「某时刻之后的新输出」只能靠它来定位。
    s.outputChars = (Number(s.outputChars) || 0) + String(data || '').length;
    // Chunked tail buffer: appending no longer copies the whole 1 MB string per
    // chunk (core/terminal-ring-buffer.js). `s.ringBuffer` stays a plain string
    // to every reader; it is assembled lazily on read.
    attachTerminalRing(s).append(data, Number(s.ringBufferLimit || RING_BUFFER_BYTES));
  }

  // Returns the ring-buffer string for a session, '' if exists but empty,
  // null if session not found.
  getSessionBuffer(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return s.ringBuffer || '';
  }
  getSessionOutputRevision(sessionId) { return this.sessions.get(sessionId)?.lastOutputSeq ?? null; }

  // Renderer 可以先拿一个带序号的原子尾部快照，再只接收更大的 seq，
  // 避免终端按需创建时既丢启动输出又把并发到达的 chunk 重复写入。
  getSessionBufferSnapshot(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (s.terminalSnapshot) {
      return s.terminalSnapshot.snapshot().then((snapshot) => (
        snapshot || { text: s.ringBuffer || '', seq: s.lastOutputSeq || this._outputSeq }
      )).catch((error) => {
        console.warn('[terminal-snapshot] serialize failed, using terminal ring fallback:', error && error.message);
        return { text: s.ringBuffer || '', seq: s.lastOutputSeq || this._outputSeq };
      });
    }
    return { text: s.ringBuffer || '', seq: s.lastOutputSeq || this._outputSeq };
  }

  dispose() {
    for (const s of this.sessions.values()) {
      for (const t of s.pendingTimers) clearTimeout(t);
      s.outputDelivery?.close();
      if (s.terminalSnapshot) s.terminalSnapshot.dispose();
      if (s.pty) {
        this._terminatePty(s);
      }
    }
    this.sessions.clear();
  }

  // Electron must not tear down Node while node-pty still has a
  // ThreadSafeFunction exit callback in flight. On Windows that race aborts the
  // process with 0xc0000409 / FAST_FAIL_FATAL_APP_EXIT. Register every waiter
  // before killing any PTY, then keep the JS environment alive until the
  // existing onExit path has completed for all of them.
  disposeGracefully(options = {}) {
    if (this._shutdownDrainPromise) return this._shutdownDrainPromise;

    this._isShuttingDown = true;
    try { require('./agy-acp-pool').beginDefaultPoolShutdown('session-manager-shutdown'); } catch {}
    const logger = options.logger || console;
    const configuredWarnAfterMs = Number(options.warnAfterMs);
    const warnAfterMs = Number.isFinite(configuredWarnAfterMs)
      ? Math.max(0, configuredWarnAfterMs)
      : 5000;
    const configuredDrainTimeoutMs = Number(options.drainTimeoutMs);
    const drainTimeoutMs = Number.isFinite(configuredDrainTimeoutMs)
      ? Math.max(100, configuredDrainTimeoutMs)
      : 15_000;
    const configuredForceAfterMs = Number(options.forceAfterMs);
    const forceAfterMs = Number.isFinite(configuredForceAfterMs) && configuredForceAfterMs > 0
      ? configuredForceAfterMs
      : 0;
    const startedAt = Date.now();
    const entries = [...this.sessions.entries()];

    this._shutdownDrainPromise = (async () => {
      const waits = [];
      const killErrors = [];
      const forceRequestedPids = [];
      const escalatedPtys = new WeakSet();

      // Set up all waiters first. A native exit callback cannot run JS until
      // this synchronous setup yields, so no PTY can escape between snapshot
      // and waiter registration.
      for (const [sessionId, session] of entries) {
        for (const timer of session.pendingTimers || []) clearTimeout(timer);
        session.outputDelivery?.flush();
        if (!session.pty) {
          if (session.terminalSnapshot) session.terminalSnapshot.dispose();
          this._releaseOpenSession(sessionId, session.info);
          this.sessions.delete(sessionId);
          this._shutdownDrainedSessions.set(sessionId, {
            meetingId: session.info && session.info.meetingId || null,
            session: {
              ...session.info,
              status: 'dormant',
              suspendedAt: Date.now(),
              suspendReason: 'shutdown-cancelled',
            },
            exitInfo: { noPty: true },
          });
          continue;
        }
        waits.push(new Promise((resolve) => {
          this._shutdownExitWaiters.set(sessionId, { pty: session.pty, resolve });
        }));
      }

      const escalatePending = async () => {
        const pending = [...this._shutdownExitWaiters.entries()];
        await Promise.all(pending.map(async ([sessionId, waiter]) => {
          const session = this.sessions.get(sessionId);
          if (!session || session.pty !== waiter.pty || session.confirmedExit || escalatedPtys.has(waiter.pty)) return;
          escalatedPtys.add(waiter.pty);
          try {
            if (this._isNativeApiBackend(session)) {
              logger.warn?.('[shutdown] escalating stalled native session:', sessionId);
              session.pty.kill?.({ force: true });
            } else if (this._ptyTerminationRequests.has(session.pty)) {
              this._shutdownTimedOutPtys.add(session.pty);
              logger.warn?.('[shutdown] escalating stalled PTY via its owned process tree:', sessionId);
              const pid = await this._forceTerminatePty(sessionId, session);
              if (pid !== null) forceRequestedPids.push(pid);
            }
          } catch (error) {
            killErrors.push({ sessionId, message: error && error.message ? error.message : String(error) });
            logger.warn?.('[shutdown] forced termination failed; still waiting for exit:', sessionId, error && error.message);
          }
        }));
      };
      this._escalateShutdown = () => { void escalatePending(); };

      await Promise.all(entries.map(async ([sessionId, session]) => {
        if (!session.pty) return;
        try {
          if (session.confirmedExit) await this._handlePtyExit(sessionId, session.pty, session.confirmedExit);
          else if (this._shutdownTimedOutPtys.has(session.pty)) {
            escalatedPtys.add(session.pty);
            if (this._isNativeApiBackend(session)) {
              logger.warn('[shutdown] retrying timed-out native session with forced close:', sessionId);
              session.pty.kill({ force: true });
            } else if (this._ptyTerminationRequests.has(session.pty)) {
              logger.warn('[shutdown] retrying timed-out PTY via its owned process tree:', sessionId);
              const pid = await this._forceTerminatePty(sessionId, session);
              if (pid !== null) forceRequestedPids.push(pid);
            } else this._terminatePty(session);
          } else this._terminatePty(session);
        } catch (error) {
          // Do not pretend this PTY is drained. Its already-registered onExit
          // waiter remains authoritative and prevents unsafe teardown.
          killErrors.push({ sessionId, message: error && error.message ? error.message : String(error) });
          logger.warn('[shutdown] PTY kill failed; waiting for native exit callback:', sessionId, error && error.message);
        }
      }));

      let warningTimer = null;
      if (waits.length > 0 && warnAfterMs > 0) {
        warningTimer = setTimeout(() => {
          const pendingIds = [...this._shutdownExitWaiters.keys()];
          logger.warn(`[shutdown] still draining ${pendingIds.length} PTY session(s): ${pendingIds.join(', ')}`);
        }, warnAfterMs);
        if (typeof warningTimer.unref === 'function') warningTimer.unref();
      }

      let forceTimer = null;
      if (waits.length > 0 && forceAfterMs > 0 && forceAfterMs < drainTimeoutMs) {
        forceTimer = setTimeout(() => { void escalatePending(); }, forceAfterMs);
        if (typeof forceTimer.unref === 'function') forceTimer.unref();
      }

      let timeoutTimer = null;
      const drained = waits.length === 0
        ? true
        : await Promise.race([
          Promise.all(waits).then(() => true),
          new Promise(resolve => {
            timeoutTimer = setTimeout(() => resolve(false), drainTimeoutMs);
          }),
        ]);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (warningTimer) clearTimeout(warningTimer);
      if (forceTimer) clearTimeout(forceTimer);
      this._escalateShutdown = null;
      if (!drained) {
        const pendingSessionIds = [...this._shutdownExitWaiters.keys()];
        let hasPendingRealPty = false;
        for (const sessionId of pendingSessionIds) {
          const waiter = this._shutdownExitWaiters.get(sessionId);
          if (waiter) {
            waiter.timedOut = true;
            this._shutdownTimedOutPtys.add(waiter.pty);
          }
          const session = this.sessions.get(sessionId);
          if (session && session.pty && !this._isNativeApiBackend(session)) hasPendingRealPty = true;
        }
        for (const [sessionId, drainedSession] of this._shutdownDrainedSessions) {
          this.onSessionSuspended(
            sessionId,
            drainedSession.meetingId,
            drainedSession.session,
            drainedSession.exitInfo,
          );
        }
        this._shutdownDrainedSessions.clear();
        logger.error?.(`[shutdown] PTY drain timed out after ${drainTimeoutMs}ms: ${pendingSessionIds.join(', ')}`);
        this._isShuttingDown = false;
        try { require('./agy-acp-pool').resumeDefaultPool(); } catch {}
        return {
          safeToQuit: false,
          drainedPtyCount: waits.length - pendingSessionIds.length,
          pendingSessionIds,
          hasPendingRealPty,
          killErrors,
          forceRequestedPids,
          durationMs: Date.now() - startedAt,
          error: 'pty_drain_timeout',
        };
      }
      this._shutdownExitWaiters.clear();
      this._shutdownDrainedSessions.clear();
      this.sessions.clear();

      return {
        safeToQuit: true,
        drainedPtyCount: waits.length,
        killErrors,
        forceRequestedPids,
        durationMs: Date.now() - startedAt,
      };
    })();

    const activeDrain = this._shutdownDrainPromise;
    void activeDrain.then((result) => {
      if (result && result.safeToQuit === false && this._shutdownDrainPromise === activeDrain) {
        this._shutdownDrainPromise = null;
      }
    });
    return activeDrain;
  }

  escalateShutdown() {
    this._escalateShutdown?.();
  }

  forceReleasePendingForShutdown(pendingSessionIds = null) {
    const ids = Array.isArray(pendingSessionIds) && pendingSessionIds.length
      ? pendingSessionIds
      : [...this.sessions.keys()];
    for (const sessionId of ids) {
      const session = this.sessions.get(sessionId);
      if (session) {
        for (const timer of session.pendingTimers || []) clearTimeout(timer);
        try { session.outputDelivery?.close?.(); } catch {}
        try { session.terminalSnapshot?.dispose?.(); } catch {}
        try { this._releaseOpenSession(sessionId, session.info); } catch {}
        this.sessions.delete(sessionId);
      }
      this._shutdownExitWaiters.delete(sessionId);
    }
    this._shutdownDrainedSessions.clear();
    try { require('./agy-acp-pool').disposeDefaultPool({ sync: true }); } catch {}
  }

  static geminiDisplayName(id) {
    if (!id) return 'Antigravity';
    const raw = String(id).trim();
    const { base, effort } = require('./antigravity-config').parseModelEffort(raw);
    const effortLabels = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
    const stem = base || raw;
    let fmt;
    const oss = /^gpt-oss-(\d+b)$/i.exec(stem);
    const claude = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)$/i.exec(stem);
    const orch = /^gemini-pro-orchestrator(?:-([a-z0-9]+))?$/i.exec(stem);
    if (oss) fmt = `GPT-OSS ${oss[1].toUpperCase()}`;
    else if (claude) fmt = `Claude ${claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase()} ${claude[2]}.${claude[3]}`;
    else if (orch) fmt = orch[1] ? `Orchestrator (${orch[1][0].toUpperCase() + orch[1].slice(1)})` : 'Orchestrator';
    else fmt = stem.replace(/^gemini-/i, 'Gemini ').replace(/-/g, ' ').replace(/\b[a-z]/g, c => c.toUpperCase());
    return effort ? `${fmt} (${effortLabels[effort] || effort})` : fmt;
  }

  // Strip ANSI escape codes from terminal output for pattern matching.
  static stripAnsi(str) {
    return str.replace(/\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-Za-z]|\x1b\[[\?]?[0-9;]*[a-zA-Z]/g, '');
  }
}

// Read tail N turns from a CLI transcript file and format into a prompt-injectable
// context block. Returns null if file unavailable or no usable turns.
//   kind:    'claude' | 'deepseek-legacy' | 'deepseek' | 'codex' | 'gemini'
//   sourcePath: kind-specific transcript file path
//
// DeepSeek now uses the Codex rollout shape. Only the internal deepseek-legacy
// runtime retains Claude's JSONL shape for pre-migration transcript recovery.
async function readTranscriptTail(kind, sourcePath, n = 10, opts = {}) {
  if (!sourcePath) return null;
  // Prompt injection has a real transport/context budget. Keep that explicit,
  // but never use raw rollout size as a reason to drop Codex history.
  const MAX_INJECT = 50 * 1024;
  if (isCodexCliKind(kind)) {
    try {
      const parsed = opts.parserService && typeof opts.parserService.parse === 'function'
        ? await opts.parserService.parse('codex', sourcePath, { limit: n, fromTail: true })
        : { turns: require('./codex-transcript-parser.js').parseCodexRolloutToTurns(
          sourcePath,
          { limit: n, fromTail: true },
        ) };
      const joined = (parsed.turns || []).map(turn => (
        turn.role === 'user' ? `USER: ${turn.text}` : `ASSISTANT: ${turn.text}`
      )).join('\n\n');
      return joined.length > MAX_INJECT ? joined.slice(0, MAX_INJECT) + '\n[CONTEXT TRUNCATED]' : joined;
    } catch (e) {
      console.warn(`[hub] readTranscriptTail(${kind}) failed:`, e.message);
      return null;
    }
  }
  // T13 fix: refuse oversized transcripts (>5MB) to avoid main-process memory spike
  // (readFileSync + split allocates ~2x file size in RAM).
  try {
    const stat = await fs.promises.stat(sourcePath);
    if (stat.size > 5 * 1024 * 1024) {
      console.warn(`[hub] readTranscriptTail skipping ${sourcePath} (${(stat.size/1024/1024).toFixed(1)}MB > 5MB cap)`);
      return null;
    }
  } catch { return null; }
  try {
    if (/^gemini(?:-resume)?$/.test(kind) && require('./antigravity-config').isAntigravity({transcriptPath:sourcePath})) {
      const turns=require('./antigravity-transcript-parser').parseAntigravityTranscriptToTurns(sourcePath,{limit:n});
      const joined=turns.map(t=>`${t.role.toUpperCase()}: ${t.text}`).join('\n\n');
      return joined.length>MAX_INJECT?joined.slice(0,MAX_INJECT)+'\n[CONTEXT TRUNCATED]':joined;
    }
    if (kind === 'gemini' && sourcePath.endsWith('.json') && !sourcePath.endsWith('.jsonl')) {
      // Gemini old format: single JSON file
      const obj = JSON.parse(await fs.promises.readFile(sourcePath, 'utf-8'));
      const msgs = Array.isArray(obj.messages) ? obj.messages.slice(-n) : [];
      const joined = msgs.map(m => {
        if (m.type === 'user') return `USER: ${(m.content||[]).map(c=>c.text).filter(Boolean).join('')}`;
        if (m.type === 'gemini') return `ASSISTANT: ${typeof m.content==='string'?m.content:''}`;
        return null;
      }).filter(Boolean).join('\n\n');
      return joined.length > MAX_INJECT ? joined.slice(0, MAX_INJECT) + '\n[CONTEXT TRUNCATED]' : joined;
    }
    // JSONL: tail N lines
    const lines = (await fs.promises.readFile(sourcePath, 'utf-8')).trim().split('\n').slice(-n*2);
    const out = [];
    for (const line of lines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (isClaudeFamily(kind)) {
        // Claude and migration-only deepseek-legacy share one JSONL shape.
        if (obj.type === 'user' && obj.message?.content) {
          const userText = typeof obj.message.content === 'string' ? obj.message.content : textFromContent(obj.message.content);
          if (!isSyntheticUserEntry(obj, userText)) out.push(`USER: ${userText}`);
        }
        if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
          const txt = obj.message.content.filter(c => c.type === 'text').map(c => c.text).join('');
          if (txt) out.push(`ASSISTANT: ${txt}`);
        }
      } else if (isCodexCliKind(kind)) {
        if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete' && obj.payload?.last_agent_message) {
          out.push(`ASSISTANT: ${obj.payload.last_agent_message}`);
        } else if (obj.type === 'response_item' && obj.payload?.role === 'user' && obj.payload?.content) {
          const userText = textFromContent(obj.payload.content);
          if (!isSyntheticUserEntry(obj, userText)) out.push(`USER: ${userText}`);
        }
      } else if (kind === 'gemini') {
        if (obj.type === 'user') {
          out.push(`USER: ${(obj.content||[]).map(c => c.text).filter(Boolean).join('')}`);
        }
        if (obj.type === 'gemini') {
          out.push(`ASSISTANT: ${typeof obj.content === 'string' ? obj.content : ''}`);
        }
      }
    }
    const joined = out.slice(-n).join('\n\n');
    return joined.length > MAX_INJECT ? joined.slice(0, MAX_INJECT) + '\n[CONTEXT TRUNCATED]' : joined;
  } catch (e) {
    console.warn(`[hub] readTranscriptTail(${kind}) failed:`, e.message);
    return null;
  }
}

module.exports = {
  SessionManager,
  codexReadOnlyCommand,
  MEMORY_RELEASE_SUSPEND_OPTIONS,
  readTranscriptTail,
  dismissCodexUpdatePrompt,
  dismissCodexRateLimitDialog,
  clearSessionManagerConfigCache,
  _private: {
    applyAgyBound,
    AGENT_SHELL_ARGS,
    claudeInlineShellArgs,
    buildNativeCodexOptions,
    sharedCodexRuntimeEnabled,
    ensureCodexCwdTrusted,
    clearProxyEnv,
    applyProxyEnv,
    applyInteractiveTerminalEnv,
    isClaudeApiBackend,
    isCodexApiBackend,
    shouldUseClaudeFastSettings,
    claudePermissionModeArg,
    buildClaudePtyLaunch,
    createNativeClaudeDriver,
    buildCodeAgentPtyLaunch,
    syncCodeAgentProjectMcp,
    singleCodeAgentMcpConfig,
    scheduleNativeMcpLearn,
    shouldPickCodeAgentModel,
    codeagentLaunchModel,
    writeCodeAgentLaunchSettings,
    codeAgentRouteModel,
    applyClaudeSessionEnv,
    resolveClaudeLaunchModel,
    quotePowerShellLiteral,
    resolveKimiExecutable,
    kimiCommandPrefix,
    isKimiModelConfigured,
    kimiModelArg,
    buildGroupChatIsolationFlags,
    buildClaudeMeetingMcpArgs,
    listCodexMcpServerNames,
    normalizeCodexMcpProfile,
    resolveCodexMcpProfile,
    normalizeCodexEffort,
    normalizeCodexSpeedTier,
    resolveCodexSpeedTier,
    buildCodexSpeedTierArg,
    buildCodexContextWindowArg,
    normalizeClaudeMcpProfile,
    buildClaudeMcpProfileArgs,
    isWirelessWorkspace,
    buildCodexMcpIsolationArgs,
    buildCodexGroupMcpIsolationArgs,
    buildCodexEphemeralMcpArgs,
    stripCodexMcpEntries,
    getSessionResumeIdentity,
    supportsRecoverableSuspend,
    DEFAULT_IDLE_SUSPEND_MS,
  },
};
