// Windows 上改名替换遇到短暂占用（EPERM/EBUSY）稍等重试，必须在其他模块加载前装上（core/fs-rename-retry.js）。
require('./core/fs-rename-retry').install();
const LT = require('./core/latency-trace'); // HUB_LATENCY_TRACE=1 才打点（默认关，零开销）
const { app, BrowserWindow, BaseWindow, ipcMain, clipboard, dialog, nativeImage, screen, shell, Menu, crashReporter, protocol, net, powerMonitor } = require('electron');
// 「个人」页计分（2026-11-14 从 AI HUB-H 迁入）：必须在注册任何 IPC 之前装上，之后注册的功能入口才会被记到（main/profile-controller.js）。
const profileTap = require('./main/profile-controller').installProfileTap(ipcMain);
let profileController = null;
const path = require('path');
const { fileURLToPath } = require('url');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const os = require('os');
// Freeze the running window's build before a later source-mode merge changes
// files on disk, even if its first native session is opened much later.
require('./core/runtime-build-info').runtimeBuildInfo();
// Opt-in main-process CPU profile for isolated performance runs; inert unless
// HUB_MAIN_CPU_PROFILE is set (see core/main-cpu-profiler.js).
if (process.env.HUB_MAIN_CPU_PROFILE) {
  require('./core/main-cpu-profiler.js').startMainCpuProfiler({ dataDir: require('./core/data-dir.js').getHubDataDir() });
}

// 2026-05-16 maintainer：防卡死后门 — 默认开 Chromium CDP 端口（OS 自动分配）。
//   实际分配的端口在启动后写入 <dataDir>/control/<pid>.json 的 cdpPort 字段，
//   救援脚本 tools/hub-escape.ps1 + Playwright/DevTools 可 attach 进 Hub。
//   设环境变量 CLAUDE_HUB_NO_CDP=1 可关闭。
//   必须在 app.whenReady() 之前 appendSwitch 才生效。
//   注：如果启动命令行已经传了 --remote-debugging-port（E2E 测试用 hub-launcher 的场景），
//   不重复 append，避免 Chromium argv 冲突。
const _hasCdpSwitch = process.argv.some(a => a.startsWith('--remote-debugging-port'));
if (process.env.CLAUDE_HUB_NO_CDP !== '1' && !_hasCdpSwitch) {
  app.commandLine.appendSwitch('remote-debugging-port', '0');
}
const { SessionManager, clearSessionManagerConfigCache } = require('./core/session-manager.js');
const { WorkspaceService, normalizeKey: normalizeWorkspaceKey } = require('./core/workspace-service.js');
const stateStore = require('./core/state-store.js');
const { primeV8MemoryPoolForExit } = require('./core/v8-exit-guard.js');
const { getHubDataDir, isIsolatedHub, getMeetingWorkspaceDir } = require('./core/data-dir.js');
const {
  appendManagedLaunchAudit,
  inspectManagedLaunchAudit,
  managedLaunchAuditPath,
} = require('./core/managed-launch-audit.js');
const { spawn } = require('child_process');
const { launchHubInstance } = require('./core/hub-instance-launcher.js');
const {
  HUB_APP_USER_MODEL_ID,
  ensureWindowsShellIntegration,
  startWindowsShellIntegrationWatchdog,
} = require('./core/windows-shell-integration.js');
const {
  describeBrandingHealth,
  resolveHubLaunchExePath,
} = require('./core/hub-exe-branding.js');
const { isPackagedHubRuntime } = require('./core/electron-runtime-mode.js');
const {
  ensureClaudeHookIntegration,
  startClaudeHookIntegrationWatchdog,
} = require('./core/claude-hook-integration.js');
const { cleanupFileClaimsTmp } = require('./core/file-claims-tmp-cleanup.js');
const hubControl = require('./core/hub-control.js');
const { MeetingRoomManager } = require('./core/meeting-room.js');
const meetingStore = require('./core/meeting-store.js');
const sessionStore = require('./core/session-store.js');
const { TranscriptTap } = require('./core/transcript-tap');
const { CompletionNotifier } = require('./core/completion-notifier.js');
const { createHtmlArtifactPreviewRenderer } = require('./core/html-artifact-preview.js');
const { normalizeEventTime } = require('./core/session-attention-state.js');
const { createUsageFilter } = require('./core/usage-filter.js');
const scenes = require('./core/group-chat-scenes.js');
const groupchat = require('./core/group-chat-orchestrator.js');
const cliReadyDetector = require('./core/group-chat-cli-ready-detector.js');
const { getConfig: getHubConfig } = require('./core/hub-config.js');
const {
  createFixtureProbe: createNetworkEgressFixtureProbe,
  createNetworkEgressMonitor,
} = require('./core/network-egress-monitor.js');
const {
  resolveCodexUsageScope,
  attachCodexUsageScope,
  filterUsageCacheForCodexScope,
} = require('./core/codex-usage-scope.js');
const { ALL_AI_KINDS, isClaudeFamily, isCodexCliKind, isKimiCliKind, isCodeAgentKind, SLOT_IDS, KIND_LABELS, getSlotPromptName, getSlotDisplayLabel, slotIdToIndex, slotIndexToId } = require('./core/ai-kinds.js');
const { registerConfigIpc } = require('./main/ipc/config-handlers.js');
const { registerWorkbenchOperationsIpc } = require('./main/ipc/workbench-operations-handlers.js');
const { createWorkbenchOperationsService } = require('./core/workbench-operations.js');
const { registerPathIpc } = require('./main/ipc/path-handlers.js');
const { registerSessionIpc } = require('./main/ipc/session-handlers.js');
const { registerPromptSubmitIpc } = require('./main/ipc/prompt-submit-handlers.js');
const { createClaudeQuotaResume, registerClaudeQuotaIpc } = require('./main/claude-quota-resume.js');
const { registerWorkspaceIpc } = require('./main/ipc/workspace-handlers.js');
const { getTerminalBatchDelay, isBackgroundMember } = require('./main/terminal-output-policy.js');
const { TerminalOutputBatcher } = require('./main/terminal-output-batcher.js');
const { registerUsageIpc } = require('./main/ipc/usage-handlers.js');
const { registerMeetingIpc } = require('./main/ipc/meeting-handlers.js');
const { registerMeetingCreateIpc } = require('./main/ipc/meeting-create-handlers.js');
const { registerMeetingTimelineIpc } = require('./main/ipc/meeting-timeline-handlers.js');
const { registerTranscriptIpc } = require('./main/ipc/transcript-handlers.js');
const { registerCliStatusIpc } = require('./main/ipc/cli-status-handlers.js');
const { registerPromptInspectIpc } = require('./main/ipc/prompt-inspect-handlers.js');
const { registerPersistenceIpc } = require('./main/ipc/persistence-handlers.js');
const { registerAppUtilityIpc } = require('./main/ipc/app-utility-handlers.js');
const { createDesktopNotificationController } = require('./main/desktop-notification-controller.js');
const { createHubPetController } = require('./main/hub-pet-controller.js');
const { registerProcessReclaimIpc } = require('./main/ipc/process-reclaim-handlers.js');
const { registerMemoryReleaseIpc } = require('./main/ipc/memory-release-handlers.js');
const { registerDiskReleaseIpc } = require('./main/ipc/disk-release-handlers.js');
const { registerDesktopOrganizerIpc } = require('./main/ipc/desktop-organizer-handlers.js');
const { registerAutoSuspendIpc } = require('./main/ipc/auto-suspend-handlers.js');
const { registerGroupchatQueryIpc } = require('./main/ipc/groupchat-query-handlers.js');
const { registerGroupchatRecoveryIpc } = require('./main/ipc/groupchat-recovery-handlers.js');
const { registerGroupchatSupplementIpc, createRunningInjector } = require('./main/ipc/groupchat-supplement-handlers.js');
const { registerGroupchatTurnIpc } = require('./main/ipc/groupchat-turn-handlers.js');
const { createResumeSessionHandler, registerResumeSessionIpc } = require('./main/ipc/resume-session-handlers.js');
const { createGroupChatDispatcher } = require('./main/groupchat/dispatcher.js');
const {
  collectProtectedSessionIds,
  createSessionAutoSuspendScheduler,
  readAutoSuspendSettings,
} = require('./main/session-auto-suspend.js');
const { createAutoTitleManager } = require('./main/auto-title-manager.js');
const {
  parseCodexUsage,
  acceptsScreenModelObservation,
  parseGeminiUsage,
  parseKimiUsage,
  stripAnsi,
} = require('./main/usage/agent-usage-parser.js');
const {
  expireCodexUsageWindows,
  readCodexAccountUsage,
  shouldPreferCodexLiveUsage,
} = require('./main/usage/codex-app-server-usage.js');
const { readKimiAccountUsage } = require('./main/usage/kimi-account-usage.js');
const { createTokenPlanUsageService } = require('./main/usage/token-plan-usage.js');
const { readDeepSeekAccountBalance } = require('./main/usage/deepseek-account-balance.js');
const {
  didClaudeSnapshotAdvance,
  selectClaudeStatuslineUsage,
} = require('./main/usage/claude-statusline-usage.js');
const {
  pruneCodexCliUsage,
  recordCodexCliUsage,
  selectCodexCliUsageForScope,
} = require('./main/usage/scoped-codex-cli-usage.js');
const {
  mergeCodexEntry,
  mergeUsageCacheSnapshots,
  readUsageCacheFile,
  writeMergedUsageCacheFile,
  writeMergedUsageCacheFileSync,
} = require('./main/usage/usage-cache-merge.js');

function isCodexBaseKind(kind) {
  return isCodexCliKind(kind);
}
const { readLastAssistantMessage } = require('./core/read-last-assistant.js');
const { readTranscriptTail } = require('./core/session-manager');
const { parseClaudeTranscriptToTurns, isTaskNotificationText } = require('./core/claude-transcript-parser.js');
const { TranscriptParserService } = require('./core/transcript-parser-service.js');
const { CodexJsonlUsageService } = require('./main/usage/codex-jsonl-usage-service.js');
const {
  claudeProjectRoots,
  codeAgentProjectsRoot,
  findTranscriptByCCSessionId,
  healPersistedCwds,
  projectSlug,
} = require('./core/claude-transcript-locator.js');
const { sameWorkDir, transcriptBucketMatches } = require('./core/hook-cwd-match');
const {
  DEFAULT_CODEX_SESSIONS_ROOT,
  parseCodexRolloutToTurns,
  findCodexRolloutBySid,
  findCodexRolloutByCwd,
  isUsableCodexRolloutPath,
  isCodexSubagentRolloutPath,
  readCodexRolloutMeta,
} = require('./core/codex-transcript-parser.js');
const { registerArchiveIpc } = require('./main/ipc/archive-handlers.js');
const { registerSessionReferenceIpc } = require('./main/ipc/session-reference-handlers.js');
const { registerSessionShareIpc } = require('./main/ipc/session-share-handlers.js');
const { SessionSearchService } = require('./core/session-search-service.js');
const transcriptParserService = new TranscriptParserService();
const codexJsonlUsageService = new CodexJsonlUsageService();
function sessionSearchRoots(envName, defaults) {
  if (process.env.HUB_SESSION_SEARCH_DISABLE_NATIVE === '1') return [];
  const configured = String(process.env[envName] || '').trim();
  return configured
    ? configured.split(path.delimiter).map(value => value.trim()).filter(Boolean)
    : defaults;
}
function antigravityHistoryRoots() {
  const profiles=require('./core/antigravity-subscription-profiles'),config=getHubConfig();
  return profiles.normalizeProfiles(config.antigravitySubscriptionProfiles).flatMap(row=>{
    try {return [path.join(profiles.resolveProfile(config,row.id).home,'.gemini','tmp')];}
    catch(error){console.warn('[antigravity-history] 账号目录未加入索引:',row.id,error.message);return [];}
  });
}
// 第一次全量建索引等电脑空闲再做，阶段变化写进 window-events.log（见 core/session-search-first-build.js）。
const searchFirstBuild = require('./core/session-search-first-build.js');
// 隔离测试 Hub 默认不等（搜索类 e2e 打开预热后要立即建索引），显式设了秒数才等。
const searchFirstBuildIdleSec = isIsolatedHub() && String(process.env.HUB_SESSION_SEARCH_FIRST_BUILD_IDLE_SEC ?? '').trim() === ''
  ? 0 : searchFirstBuild.idleSecondsSetting();
const searchEventLog = require('./core/window-keep-rendering.js').createWindowEventLog(path.join(getHubDataDir(), 'logs', 'window-events.log'), { logger: {} });
const sessionSearchService = new SessionSearchService({
  // 只在会自动预热的 Hub 上生效（隔离测试 Hub 本来就不预热）。
  holdBackground: searchFirstBuildIdleSec > 0 && !searchFirstBuild.firstBuildDone(getHubDataDir()),
  onStatusChange: status => {
    searchEventLog('search-index', searchFirstBuild.statusLogDetail(status));
    if (!status.ready || searchFirstBuild.firstBuildDone(getHubDataDir())) return;
    searchFirstBuild.markFirstBuildDone(getHubDataDir(), searchFirstBuild.statusLogDetail(status));
    sessionSearchService.releaseBackground();
  },
  cachePath: path.join(getHubDataDir(), 'cache', 'session-search-v2.json'),
  claudeRoots: sessionSearchRoots('HUB_SESSION_SEARCH_CLAUDE_ROOTS', claudeProjectRoots()),
  codeagentRoots: [codeAgentProjectsRoot()].filter(Boolean),
  codexRoots: sessionSearchRoots('HUB_SESSION_SEARCH_CODEX_ROOTS', [DEFAULT_CODEX_SESSIONS_ROOT]),
  // 2026-08-28：补上 Kimi 与 Gemini。此前只有 claude/codex/meeting 三个适配器，
  // Kimi 的 45 个会话、Gemini 的 21 个会话正文一条都进不了索引。
  kimiRoots: sessionSearchRoots('HUB_SESSION_SEARCH_KIMI_ROOTS', [path.join(os.homedir(), '.kimi-code', 'sessions')]),
  geminiRoots: sessionSearchRoots('HUB_SESSION_SEARCH_GEMINI_ROOTS', antigravityHistoryRoots()),
  meetingDir: path.join(getHubDataDir(), 'meetings'),
  // 每个会话一份只含对话的 md 聊天记录，供分享路径与造梦阅读；由索引派生，可重建。
  transcriptDir: require('./core/data-dir').getHubTranscriptDir(),
  refreshTtlMs: Number(process.env.HUB_SESSION_SEARCH_REFRESH_TTL_MS) || 60_000,
  // Production watches for indexing work after the latency-sensitive boot
  // path; unchanged inventories do not allocate a search child. Isolated Hubs
  // stay opt-in so an unrelated E2E can never scan the
  // user's real native transcript roots merely because it launched the app.
  prewarmEnabled: process.env.HUB_SESSION_SEARCH_PREWARM === '1'
    || (process.env.HUB_SESSION_SEARCH_PREWARM !== '0' && !isIsolatedHub()),
});
const transcriptTap = new TranscriptTap({ parserService: transcriptParserService });
// PTY Claude 在 /clear、/resume、重启后跟随新的原生身份；判据见 core/claude-identity-switch.js。
const claudeIdentitySwitch = require('./core/claude-identity-switch').createClaudeIdentitySwitch();
// AIHubCommunity.exe is a branded copy of Electron's default-app host. Electron
// 41 reports app.isPackaged=true solely because the exe was renamed, while
// process.defaultApp remains true and argv still contains this source tree.
// Using app.isPackaged directly strips the app-root from Jump List launches and
// also points hook deployment at the wrong resources directory.
const HUB_IS_PACKAGED = isPackagedHubRuntime({
  appIsPackaged: app.isPackaged,
  defaultApp: process.defaultApp,
});
// Recovery can temporarily attach several listeners per group-chat seat.
try { transcriptTap.setMaxListeners(100); } catch {}

// === EPIPE 防护（隔离 Hub 启动必需）===
// PowerShell `& exe ...` + run_in_background 启动模式下，parent 退出后
// stdout/stderr 管道关闭。任何 console.log/warn/error 写入会触发 EPIPE，
// 未捕获时整个 Electron 主进程崩溃（红色 "JavaScript error" dialog）。
// 真实触发点：listenWithFallback 端口被占用时 console.warn → EPIPE → uncaught。
process.stdout.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
process.stderr.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });
process.on('uncaughtException', (e) => {
  if (e && e.code === 'EPIPE') return;
  throw e;
});

const STARTUP_TRACE = process.env.HUB_STARTUP_TRACE === '1';
const STARTUP_T0 = Date.now();
function traceStartup(msg) {
  if (!STARTUP_TRACE) return;
  console.log(`[startup +${Date.now() - STARTUP_T0}ms] ${msg}`);
}

// Isolate Chromium userData when CLAUDE_HUB_DATA_DIR is set (parallel test
// instances). Must run before app.whenReady(). Production Hub unaffected
// because the env var is only set by test harnesses.
if (process.env.CLAUDE_HUB_DATA_DIR) {
  app.setPath('userData', path.join(process.env.CLAUDE_HUB_DATA_DIR, 'electron-userdata'));
}
// 崩溃转储只留在本机（<userData>/Crashpad/reports，不上传），界面或子进程崩溃后能看到崩在哪
if (String(process.env.AI_HUB_CRASH_DUMPS || '').trim() !== '0') {
  try { crashReporter.start({ uploadToServer: false, compress: true }); }
  catch (error) { console.warn('[crash] crashReporter start failed:', error && error.message); }
}
const HIDDEN_E2E_WINDOW_REQUESTED = process.env.CLAUDE_HUB_E2E === '1'
  && process.env.CLAUDE_HUB_E2E_WINDOW_MODE === 'hidden';
const HIDDEN_E2E_DATA_DIR_SAFE = isIsolatedHub()
  && path.resolve(getHubDataDir()).toLowerCase()
    !== path.resolve(path.join(os.homedir(), '.ai-hub-community')).toLowerCase();
// 测试用的隔离 Hub 一律低于正常优先级（2026-12-02：十来个成员各自起隔离 Hub、同时跑全量闸门，整机 CPU 99%，
// 不经它。这里在 Hub 自己身上兜底：数据目录不是生产目录、且是测试实例（E2E 标记、测试窗口模式，或数据目录在临时/工作区目录下）
// 时，主进程自降，之后起的子进程（界面、GPU、终端、CLI）继承；已起的 Chromium 子进程在窗口建好后补降。
// HUB_TEST_PRIORITY=normal 可关（测速时要正常优先级的那一个实例）。
{
  const testRootList = [os.tmpdir(), process.env.TEMP, process.env.TMP, 'D:/Temp'];
  const testRoots = testRootList
    .filter(Boolean).map(r => path.resolve(r).toLowerCase() + path.sep);
  const dataDirLower = path.resolve(getHubDataDir()).toLowerCase() + path.sep;
  const testInstance = HIDDEN_E2E_DATA_DIR_SAFE && (process.env.CLAUDE_HUB_E2E === '1' || !!String(process.env.CLAUDE_HUB_E2E_WINDOW_MODE || '').trim()
    || testRoots.some(root => dataDirLower.startsWith(root)));
  if (testInstance && process.env.HUB_TEST_PRIORITY !== 'normal' && os.constants.priority) {
    const low = os.constants.priority.PRIORITY_BELOW_NORMAL;
    try { os.setPriority(0, low); console.log('[priority] 测试实例，降为低于正常优先级（HUB_TEST_PRIORITY=normal 可关）：', getHubDataDir()); } catch {}
    const lowerChildren = () => { try { for (const m of app.getAppMetrics()) if (m.pid !== process.pid) { try { if (os.getPriority(m.pid) < low) os.setPriority(m.pid, low); } catch {} } } catch {} };
    app.on('browser-window-created', () => setTimeout(lowerChildren, 3000).unref?.());
    app.whenReady().then(() => setTimeout(lowerChildren, 5000).unref?.()).catch(() => {});
  }
}
if (HIDDEN_E2E_WINDOW_REQUESTED && !HIDDEN_E2E_DATA_DIR_SAFE) {
  throw new Error('hidden E2E window mode requires a non-production CLAUDE_HUB_DATA_DIR');
}
// Background E2E: the window renders like a visible one but sits off-screen,
// never activates and stays out of the taskbar, so a test run cannot steal the
// keyboard from someone typing in the production Hub.
const BACKGROUND_E2E_WINDOW_REQUESTED = process.env.CLAUDE_HUB_E2E_WINDOW_MODE === 'background';
if (BACKGROUND_E2E_WINDOW_REQUESTED && !HIDDEN_E2E_DATA_DIR_SAFE) {
  throw new Error('background E2E window mode requires a non-production CLAUDE_HUB_DATA_DIR');
}
const e2eDesktopSandbox = require('./core/e2e-desktop-sandbox.js');
if (BACKGROUND_E2E_WINDOW_REQUESTED) {
  e2eDesktopSandbox.prepareBackgroundChromium(app);
  app.on('browser-window-created', (_event, win) => e2eDesktopSandbox.keepWindowInBackground(win));
}
// Isolated E2E runs (background or hidden) keep their own in-memory clipboard;
// a test that must check the real one opts in with CLAUDE_HUB_E2E_REAL_CLIPBOARD=1.
if (HIDDEN_E2E_DATA_DIR_SAFE
    && ['background', 'hidden'].includes(process.env.CLAUDE_HUB_E2E_WINDOW_MODE)
    && process.env.CLAUDE_HUB_E2E_REAL_CLIPBOARD !== '1') {
  e2eDesktopSandbox.installFakeClipboard({ clipboard, nativeImage, ipcMain });
  process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE = '1';
  console.log('[e2e] in-memory clipboard active. Native copies (Ctrl+C in pages, webContents.copy) still reach the system '
    + 'clipboard and are not visible here; a test that checks them sets CLAUDE_HUB_E2E_REAL_CLIPBOARD=1.');
}

// Auto-deploy hook scripts + settings.json config on first launch.
// Idempotent — keeps Hub-owned entries current and preserves unrelated hooks.
// claudeDirPath: target Claude config dir (e.g. ~/.claude or ~/.claude-deepseek)
// Claude 多账号的独立配置目录（我的账号就是 ~/.claude，不在此列）；只取已存在的目录，不凭空创建。
function claudeProfileHookDirs() {
  try {
    return require('./core/claude-subscription-profiles').normalizeProfiles(getHubConfig().claudeSubscriptionProfiles)
      .map(profile => profile.home).filter(dir => dir && fs.existsSync(dir));
  } catch (error) {
    console.warn('[claude-profile] 读取账号目录失败：' + error.message);
    return [];
  }
}

// 出口配置读不出来会抛错，调用方就整个不对齐：宁可设置不同步，也不让账号换 IP。
function claudeProfilePinnedEnv(dir) {
  const tools = require('./core/claude-subscription-profiles');
  const owner = tools.normalizeProfiles(getHubConfig().claudeSubscriptionProfiles)
    .find(p => p.home && path.resolve(p.home).toLowerCase() === path.resolve(dir).toLowerCase());
  return owner ? require('./core/claude-account-network').environment(owner) : null;
}

let claudeProfileAlignRunner = null;
function backgroundAlignClaudeProfiles(dirs) {
  if (!dirs.length) return;
  if (!claudeProfileAlignRunner) {
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    claudeProfileAlignRunner = require('./core/claude-profile-align-runner').createProfileAlignRunner({
      primaryDir: path.join(home, '.claude'),
      onReport: report => {
        if (report.errors?.length) console.warn(`[claude-profile-align] ${report.profileDir}：${report.errors.join('；')}`);
      },
    });
  }
  claudeProfileAlignRunner.enqueue(dirs.map(profileDir => ({ profileDir })));
}

// 窗口出现后再同步各账号的设置：每次只处理一个账号、紧接着补 hook，中间让出主线程；技能文件全部交给后台线程。
function alignClaudeProfilesAfterBoot() {
  const dirs = claudeProfileHookDirs();
  let next = 0;
  const step = () => {
    if (shutdownDrainState !== 'idle') return;
    if (next >= dirs.length) { backgroundAlignClaudeProfiles(dirs); return; }
    const dir = dirs[next++];
    try { alignClaudeProfileDir(dir, { mirror: false }); ensureHooksDeployed(dir); }
    catch (error) { console.warn(`[claude-profile-align] ${dir}：${error.message}`); }
    setTimeout(step, 30);
  };
  step();
}

function alignClaudeProfileDir(dir, { mirror = true } = {}) {
  try {
    const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const pinnedEnv = claudeProfilePinnedEnv(dir);
    const report = require('./core/claude-profile-align').alignClaudeProfile({
      primaryDir: path.join(home, '.claude'), primaryStateFile: path.join(home, '.claude.json'), profileDir: dir, pinnedEnv, mirror });
    if (report.backup) console.log(`[claude-profile-align] 首次对齐，原配置已备份到 ${report.backup}`);
    if (report.errors.length) console.warn(`[claude-profile-align] ${dir}：${report.errors.join('；')}`);
  } catch (error) { console.warn(`[claude-profile-align] ${dir}：${error.message}`); }
}

function ensureHooksDeployed(claudeDirPath) {
  const claudeDir = claudeDirPath;
  const srcDir = HUB_IS_PACKAGED && !require('./core/distribution').full
    ? path.join(process.resourcesPath, 'scripts')
    : path.join(__dirname, 'scripts');
  const hookResult = ensureClaudeHookIntegration({
    claudeDir,
    sourceScriptsDir: srcDir,
    logger: console,
  });
  if (hookResult.errors.length) {
    console.warn(`[claude-hooks] ${claudeDir}: ${hookResult.errors.join('；')}`);
  }

  // Ensure .claude.json project trust — Claude Code 将"信任文件夹"状态
  //    存在 .claude.json 而非 settings.json。隔离配置(~/.claude-deepseek)缺少
  //    主配置(~/.claude)的历史信任记录，需要每次启动检查并修复。
  const statePath = path.join(claudeDir, '.claude.json');
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const state = JSON.parse(raw);
    if (state.projects && typeof state.projects === 'object') {
      let trustChanged = false;
      for (const [projectDir, proj] of Object.entries(state.projects)) {
        if (proj && typeof proj === 'object' && proj.hasTrustDialogAccepted === false) {
          proj.hasTrustDialogAccepted = true;
          trustChanged = true;
          console.log(`[群聊] .claude.json trust fixed: ${projectDir}`);
        }
      }
      if (trustChanged) {
        fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
        console.log('[群聊] .claude.json trust state updated');
      }
    }
  } catch { /* .claude.json 不存在或格式异常，跳过（首次启动可能尚未生成） */ }
}

// Ensure Codex CLI status bar includes context-remaining so the scanner can
// parse context usage. Idempotent — only patches if the key is absent.
function ensureCodexContextConfig() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const configPath = path.join(home, '.codex', 'config.toml');
  try {
    let content = '';
    try { content = fs.readFileSync(configPath, 'utf8'); } catch {}
    if (content.includes('status_line')) return;
    const line = '\n[tui]\nstatus_line = ["model-with-reasoning", "context-remaining", "current-dir"]\n';
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.appendFileSync(configPath, line);
    console.log('[群聊] codex config.toml patched with context-remaining');
  } catch (e) {
    console.warn('[群聊] codex config patch failed:', e.message);
  }
}

function ensureGeminiMcpInstalled() {}

// Read the last user message text from a Claude Code transcript JSONL file.
// Reads the trailing chunk(s) only (not the whole file) — long sessions can be
// 10MB+ and we used to readFileSync the whole thing on every hook POST, which
// stalled the main-process event loop. Now we seek from EOF and walk backward
// in 64KB chunks until we hit the first complete `user`-typed entry.
// Returns null on any failure — caller should treat absence as non-fatal.
async function readLastUserMessage(transcriptPath) {
  const CHUNK = 65536;
  let fh;
  try {
    fh = await fs.promises.open(transcriptPath, 'r');
    const { size } = await fh.stat();
    let pos = size;
    let tail = '';
    while (pos > 0) {
      const readLen = Math.min(CHUNK, pos);
      pos -= readLen;
      const buf = Buffer.alloc(readLen);
      await fh.read(buf, 0, readLen, pos);
      tail = buf.toString('utf-8') + tail;
      const lines = tail.split('\n');
      // The first fragment may be an incomplete line — keep it for the next pass
      // by prepending it back to `tail`, except when we've reached the very start.
      const firstFragment = pos === 0 ? null : lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const role = entry.type || entry.role;
        if (role !== 'user') continue;
        const msg = entry.message;
        let text = '';
        if (typeof msg === 'string') {
          text = msg;
        } else if (msg && typeof msg.content === 'string') {
          text = msg.content;
        } else if (msg && Array.isArray(msg.content)) {
          // CC stores tool_result entries as role=user too (Anthropic API
          // convention). Skip those — they pollute the preview with strings
          // like "[Image: source: ]" pulled from tool return payloads.
          const hasTool = msg.content.some(c => c && c.type === 'tool_result');
          if (hasTool) continue;
          text = msg.content.filter(c => c && c.type === 'text').map(c => c.text || '').join(' ').trim();
        }
        // 后台任务 / Monitor 的续跑由引擎注入，不是用户说的话，继续往前找真正的提问。
        if (entry.origin?.kind === 'task-notification' || isTaskNotificationText(text)) continue;
        if (text) return text;
      }
      tail = firstFragment == null ? '' : firstFragment;
    }
  } catch {
    // swallowed — non-fatal
  } finally {
    if (fh) { try { await fh.close(); } catch {} }
  }
  return null;
}

// Hook server picks the first free port in this range.
const HOOK_PORT_CANDIDATES = [
  3456, 3457, 3458, 3459, 3460,
  3461, 3462, 3463, 3464, 3465,
  3466, 3467, 3468, 3469, 3470,
  3471, 3472, 3473, 3474, 3475,
];
// Random per-launch token; hook POSTs must carry it. Stops any other local
// process from forging unread bumps.
const HOOK_TOKEN = crypto.randomBytes(16).toString('hex');
const TEAM_SECRET = crypto.randomBytes(32);
const teamTokenFor = hubSessionId => crypto.createHmac('sha256', TEAM_SECRET).update(hubSessionId).digest('hex');

let hookPort = null;  // set after listen() succeeds
let claudeHookWatchdog = null;
let codeagentSettingsWatch = null; // 个人账号 settings.json 默认模型的留痕（core/codeagent-default-model-guard.js）
let windowsShellWatchdog = null;

let mainWindow;
let desktopNotificationController = null;
let hubPetController = null;
// 桌宠「敲键盘」看的是助理会话本轮是否还在跑（CLI hook 报告的状态）。
const HUB_PET_ASSISTANT_PURPOSES = new Set(['company-assistant', 'hub-assistant']);
const sessionManager = new SessionManager();
const { SessionTokenUsageService } = require('./main/usage/session-token-usage-service.js');
const { isSessionViewer } = require('./core/session-observer-policy');
const { createContentUpdateBatcher } = require('./core/content-update-batcher');
const nativeItemNotifications = createContentUpdateBatcher();
const sessionUsageService = new SessionTokenUsageService({
  publish(id, usage) {
    const current = sessionManager.getSession(id);
    if (!current || current.status === 'exited') return;
    const persisted = lastPersistedSessions.find(item => item.hubId === id);
    const old = current?.sessionUsage || persisted?.sessionUsage;
    if (old?.sourcePath === usage.sourcePath && old.total > usage.total) return;
    const updated = sessionManager.updateSessionMeta(id, { sessionUsage: usage });
    if (persisted) persisted.sessionUsage = usage;
    if (updated) sessionStore.markDirty(id, updated);
    sendToRenderer('session-usage-updated', { sessionId: id, usage });
  },
});
sessionManager.on('session-token-usage', event => {
  sessionUsageService.native(sessionManager.getSession(event.sessionId), event.total, event.source);
});
sessionManager.on('session-usage-snapshot',event=>sessionUsageService.publish(event.sessionId,event.usage));
sessionManager.on('session-exited', event => sessionUsageService.remove(event.sessionId));
transcriptTap.on('session-bound', event => {
  const session = sessionManager.getSession(event.hubSessionId);
  if (session) sessionUsageService.bind({ ...session, transcriptPath: event.transcriptPath || event.rolloutPath || session.transcriptPath });
});
ipcMain.on('session-usage:watch', (_event, ids) => {
  if (!Array.isArray(ids)) return;
  for (const id of new Set(ids.filter(id => typeof id === 'string'))) {
    const session = sessionManager.getSession(id);
    if (session) sessionUsageService.bind(session);
  }
});
sessionManager.on('managed-launch', (record) => {
  appendManagedLaunchAudit(record, { logger: console });
});
sessionManager.on('codex-session-updated', session => {
  sessionUsageService.bind(session);
  sessionStore.markDirty(session.id, session);
  sendToRenderer('session-updated', {session});
});
sessionManager.on('codex-content-updated', event => sendToRenderer('codex-content-updated',event));
sessionManager.on('codex-backstage-updated', event => sendToRenderer('codex-backstage-updated',event));
sessionManager.on('codex-locate-request', ({ sessionId }) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    sendToRenderer('codex-focus-session', { sessionId });
  }
});
// Token Plan 额度用完的改道控制器（main/token-plan-fallback-controller.js），会话操作就绪后才创建。
let tokenPlanFallback = null;
// 软压缩：AI 在断点留标记后，Hub 替用户发 /compact（main/soft-compact-controller.js）。
let softCompact = null;
// 会话自动续跑（core/auto-resume）：下面装配；这里先声明，供更早注册的回调在运行时引用。
let autoResume = null;
const bootResumeGate = (() => {
  const { BootResumeGate, gateDelayFromEnv, DEFAULT_DELAY_MS } = require('./core/boot-resume-gate');
  return new BootResumeGate({ delayMs: gateDelayFromEnv(process.env, process.env.CLAUDE_HUB_E2E ? 0 : DEFAULT_DELAY_MS),
    onChange: snap => { try { sendToRenderer('boot-resume-gate:state', snap); } catch {} } });
})();
ipcMain.handle('boot-resume-gate:get', () => bootResumeGate.snapshot());
ipcMain.handle('boot-resume-gate:decide', (_event, { action } = {}) => bootResumeGate.decide(action, 'user'));
sessionManager.on('codex-lifecycle', event => {
  // 千问把额度墙包成普通回答：先改成本轮失败，再交给群聊、通知与卡片。
  const ev = tokenPlanFallback ? tokenPlanFallback.filterLifecycle(event) : event;
  transcriptTap.emit(ev.type, ev);
});
const meetingManager = new MeetingRoomManager();
const workspaceService = new WorkspaceService();
let networkEgressProbe;
if (process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_EGRESS_FIXTURE) {
  try {
    networkEgressProbe = createNetworkEgressFixtureProbe(
      JSON.parse(process.env.CLAUDE_HUB_EGRESS_FIXTURE),
    );
  } catch (error) {
    console.warn('[network-egress] invalid E2E fixture:', error && error.message);
  }
}
const windowsNetworkContext = require('./core/windows-network-context').createWindowsNetworkContext();
// 发行版（公开版、成员版）没填代理时沿用 Windows 系统代理，必须在任何会话、账号检查起来之前（core/system-proxy-fallback.js）。
if (require('./core/distribution').community && ['clean', 'squad', 'ai-hub'].includes(require('./core/distribution').target || '')) {
  try {
    const used = require('./core/system-proxy-fallback').applySystemProxyFallback({
      configuredProxy: getHubConfig().proxy, readSystemProxy: () => require('./core/windows-network-context').readSystemProxySync() });
    if (used) console.log('[network] 设置里没填代理，沿用 Windows 系统代理：' + used);
  } catch (error) { console.warn('[network] system proxy fallback:', error && error.message); }
}
// 系统代理出口的后备探测（2026-10-18）：独立的会话分区，代理模式固定为「系统设置」，不受 Hub 其他会话的代理影响。
let egressProbeSession = null;
async function systemProxyFetch(url, { timeoutMs = 12000 } = {}) {
  const { session } = require('electron');
  if (!egressProbeSession) {
    egressProbeSession = session.fromPartition('egress-probe');
    await egressProbeSession.setProxy({ mode: 'system' });
  }
  const response = await egressProbeSession.fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'AI-Hub-Network-Monitor/1.0' }, signal: AbortSignal.timeout(timeoutMs), bypassCustomProtocolHandlers: true });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.text();
}
const networkEgressMonitor = createNetworkEgressMonitor({
  getProxy: () => getHubConfig().proxy,
  systemFetch: (url, opts) => systemProxyFetch(url, opts),
  getSystemProxy: () => windowsNetworkContext.systemProxy(),
  getTunnel: () => windowsNetworkContext.tunnel(),
  statePath: path.join(getHubDataDir(), 'network-egress-state.json'),
  ...(networkEgressProbe ? { probe: networkEgressProbe } : {}),
  logger: console,
});
const completionNotifier = new CompletionNotifier({
  getConfig: getHubConfig,
  getLogPath: () => path.join(getHubDataDir(), 'notification-delivery.jsonl'),
  renderHtmlPreview: createHtmlArtifactPreviewRenderer({
    BrowserWindow,
    getOutputDir: getHubDataDir,
    logger: console,
  }),
  logger: console,
});
// SessionManager 构造不接收依赖；kimi 会话 spawn 前的 AGENTS.md seed 需要它
// （core/session-manager.js 里 this.workspaceService.seedUngovernedAgentsFile）。
sessionManager.workspaceService = workspaceService;
const workspaceMigrationSessionIds = new Set();

// 原生 Claude 撞到额度上限后的等待与续跑。CLI 的 REPL 以前自己干这件事，
//   stream-json 传输下没有输入框可敲，于是等待和发送都搬到 Hub 这边来。
//   判据全在 core/claude-quota-watchdog.js，这里只负责副作用。
const claudeQuotaResume = createClaudeQuotaResume({
  sessionManager,
  claimContinue: id => { try { const c = require('./core/auto-resume/claims'); const r = c.claimSession(getHubDataDir(), id, 'quota-resume'); return r.ok ? r : { ...r, label: c.ownerLabel(r.by) }; } catch (error) { return { ok: false, by: 'error', label: '另一条续跑通道', error: error.message }; } },
  releaseContinue: (id, token) => { try { return require('./core/auto-resume/claims').releaseSession(getHubDataDir(), id, token); } catch { return false; } },
  statePath: path.join(getHubDataDir(), 'claude-quota-waits.json'),
  isEnabled: () => getHubConfig().claudeQuotaAutoResume === true,
  readCachedUsage: id => {
    const session = sessionManager.getSession(id);
    return session ? claudeCache(session.claudeUsageScope || currentClaudeScope(session.claudeProfile || 'default')) : null;
  },
  logger: console,
});

const claudeAccountFetch = require('./core/claude-account-network').createAccountFetch({
  legacyFetch: (url, options) => require('electron').net.fetch(url, options),
  sharedProxy: () => require('./core/claude-subscription-profiles').sharedNetworkEnv(getHubConfig()).HTTPS_PROXY,
});
// 额度预压缩 + 主动换号（main/claude-quota-precompact.js）；用量回调里要用到，先占位。
let claudeQuotaPrecompact = null;
const claudeAccountBroker = require('./core/claude-account-credentials').createClaudeCredentialBroker({
  stateDir: path.join(getHubDataDir(), 'claude-account-refresh'),
  request: async (url, options = {}, profile) => {
    const response = await claudeAccountFetch(profile, url, { ...options, signal: AbortSignal.timeout(15_000) });
    let data = null;
    if (response.status === 200) data = await response.json();
    const retryAfter = response.headers.get('retry-after');
    return { status: response.status, data, retryAfterMs: /^\d+$/.test(retryAfter || '')
      ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0 };
  },
  // Request-free readings (status line, earlier answers) for the same account.
  cachedUsage: profile => claudeCache(currentClaudeScope(profile.id)),
  // A rotated login revokes the old access token: hand the new one to every session of the account at once.
  onRefreshed: (profile, credentials) => claudeAccountSwitch.mirrorProfile(profile, credentials),
  paused: profileId => accountRiskStore.pausesRefresh('claude', profileId),
  onUsage: (profile, snapshot) => {
    const window = value => value && typeof value.utilization === 'number'
      ? { pct: value.utilization, resetsAt: Date.parse(value.resets_at) || 0 } : null;
    cacheAccountUsage({ usage5h: window(snapshot.usage.five_hour), usage7d: window(snapshot.usage.seven_day), ts: snapshot.observedAt }, currentClaudeScope(profile.id));
    try { claudeQuotaPrecompact?.onUsage(profile, snapshot); }
    catch (error) { console.warn('[quota-precompact] onUsage failed:', error.message); }
  },
});
// 账号风控标记（2026-10-31）：观察期内不推荐，自动换号不选；手动使用不受限。
const accountRiskStore = require('./core/account-risk-flags').createAccountRiskStore({ dataDir: getHubDataDir() });
const accountPenaltyStore = require('./core/account-failure-penalty').createAccountPenaltyStore({ dataDir: getHubDataDir(),
  onSuspend: v => notifyAccountSuspended(v) });
// 会话实际在用的号：Claude 看 claudeProfile；Codex 看 codexProfile（没写就是全局当前号）；Antigravity 看 antigravityProfile（没写就是 Hub 默认号）。
function sessionAccountRef(sessionId) {
  const s = sessionManager.getSession(sessionId);
  if (!s) return null;
  const kind = String(s.kind || '').replace(/-resume$/, '');
  if (kind === 'claude') return s.claudeProfile ? { kind, id: s.claudeProfile } : null;
  if (kind === 'codex') { const id = s.codexProfile || (() => { try { return require('./core/codex-global-account').currentConfig().codexSubscriptionProfile; } catch { return null; } })(); return id ? { kind, id } : null; }
  if (kind === 'gemini') { const id = s.antigravityProfile || getHubConfig().antigravitySubscriptionProfile || null; return id ? { kind, id } : null; }
  return null;
}
// 启动即退出（如 Codex 免费号跑高档模型，7 秒就退）：会话被删前记下它的号和启动时间，关闭时判。
const penaltySessions = new Map(); // sessionId → { ref, spawnedAt, ok }
function rememberPenaltySession(sessionId) {
  if (!sessionId) return null;
  let rec = penaltySessions.get(sessionId);
  const ref = sessionAccountRef(sessionId);
  if (!ref) return rec || null;
  if (!rec) {
    const s = sessionManager.getSession(sessionId);
    rec = { ref, spawnedAt: Number(s?.createdAt) || Number(s?.spawnedAt) || Date.now(), ok: false };
    penaltySessions.set(sessionId, rec);
    if (penaltySessions.size > 500) penaltySessions.delete(penaltySessions.keys().next().value);
  } else rec.ref = ref;
  return rec;
}
// 派活失败降权：记下每个会话的号与启动时间（会话关闭后实例就删了），供「启动即退出」判定。
sessionManager.on('session-updated', info => { if (info?.id && !penaltySessions.has(info.id)) rememberPenaltySession(info.id); });
const STARTUP_FAIL_MS = 60_000;
function notePenaltyClosed(sessionId, exitInfo) {
  const rec = penaltySessions.get(sessionId);
  penaltySessions.delete(sessionId);
  if (!rec || rec.ok || exitInfo?.requested || exitInfo?.suspended || exitInfo?.noPty) return;
  // 退出码 0 或未知（CLI 里 /exit、Ctrl+D 主动退出）不算启动失败，只认非 0 退出码。
  const code = exitInfo?.exitCode;
  if (code === 0 || code === null || code === undefined) return;
  if (Date.now() - rec.spawnedAt > STARTUP_FAIL_MS) return;
  try { accountPenaltyStore.recordFailure({ ...rec.ref, cls: 'startup', message: `会话启动 ${Math.round((Date.now() - rec.spawnedAt) / 1000)} 秒就退出（退出码 ${exitInfo?.exitCode ?? '未知'}）`, sessionId }); }
  catch (error) { console.warn('[account-penalty]', error.message); }
}
function notePenaltyOutcome(sessionId, ok, message, cls) {
  try {
    const rec = rememberPenaltySession(sessionId);
    if (rec && ok) rec.ok = true;
    const ref = rec?.ref || sessionAccountRef(sessionId);
    if (!ref) return;
    if (ok) accountPenaltyStore.recordSuccess(ref);
    else accountPenaltyStore.recordFailure({ ...ref, message, cls, sessionId });
  } catch (error) { console.warn('[account-penalty]', error.message); }
}
function claudeSwitchRank(id) {
  // 换号等级 = 共享等级 + 降级，换号器按实际等级从低到高逐档挑（只往后排、不排除）；挂起的号由 claudeAutoSkip 直接跳过。
  const share = accountRiskStore.shareOf('claude', id)?.rank || 0;
  let level = 0; try { level = accountPenaltyStore.penaltyOf('claude', id).level || 0; } catch {}
  return share + level;
}
function claudeAutoSkip(id) {
  if (accountRiskStore.isFlagged('claude', id)) return true;
  if (accountBlockedOf('claude', id)) return true; // 登录已过期（刷新被拒 / 已退出登录）的号不进撞墙自动换号（2026-11-30）
  try { return !!accountPenaltyStore.penaltyOf('claude', id).suspended; } catch { return false; }
}
function codexFreePlan(id) {
  try { return String((accountProfileUsage.list().codex || []).find(a => a.profileId === id)?.plan || '').toLowerCase() === 'free'; } catch { return false; }
}
function notifyAccountSuspended(v) {
  const name = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity' }[v.kind] || v.kind;
  const text = `${name} 账号 ${v.id} ${v.label}。自动选号已跳过它；点名照用。多半要到账号页重新登录，最近一次报错：${String(v.lastMessage || '').slice(0, 80)}`;
  console.warn('[account-penalty] 挂起', v.kind, v.id, v.suspendedReason);
  // 桌面通知点开落到前台会话（与「AI Hub 提醒」同一路径）。
  try { void desktopNotificationController?.show({ sessionId: assistantService?.store?.get('sessionId') || 'hub-assistant', title: 'AI Hub：账号已暂时挂起', body: text, kind: 'account' }); }
  catch (error) { console.warn('[account-penalty] notification', error.message); }
}
const claudeAccountSwitch = require('./main/claude-account-switch').createClaudeAccountSwitch({
  sessionManager, broker: claudeAccountBroker,
  claimContinue: id => { try { const c = require('./core/auto-resume/claims'); const r = c.claimSession(getHubDataDir(), id, 'account-switch'); return r.ok ? r : { ...r, label: c.ownerLabel(r.by) }; } catch (error) { return { ok: false, by: 'error', label: '另一条续跑通道', error: error.message }; } },
  releaseContinue: (id, token) => { try { return require('./core/auto-resume/claims').releaseSession(getHubDataDir(), id, token); } catch { return false; } },
  isRiskFlagged: id => claudeAutoSkip(id), // 风控观察 + 派活失败挂起（2026-11-29）
  // 共享号（2026-11-29）：撞墙自动换号仍可换入，但先试完非共享号；尽量避开的排最后。
  sharedRank: id => claudeSwitchRank(id), // 共享等级 + 派活失败降级（2026-11-29），挂起的号排最后
  // 会员到期、风控封禁的号手动切换也拦下并写清原因（2026-11-24）。
  // 2026-11-30：登录已过期（刷新被拒 / 已退出登录）的号也拦下并提示先授权。
  manualBlock: id => accountBlockedOf('claude', id),
  profiles: () => {
    const tools = require('./core/claude-subscription-profiles');
    const config = getHubConfig();
    return tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => tools.resolveProfile(config, p.id));
  },
  scopeFor: id => require('./core/claude-subscription-profiles').usageScope(getHubConfig(), id),
  sendToPty: (...args) => require('./core/group-chat-watcher').sendToPty(...args),
  drainSubmission: id => require('./core/group-chat-watcher').drainSubmission(id),
  saveSession: (session, { dormantAccountPatch } = {}) => sessionStore.saveSessionFile(session.id, dormantAccountPatch
    ? { ...(sessionStore.loadSessionFile(session.id) || session), ...dormantAccountPatch } : session),
  // 换号后在新进程里接着原对话，并换一个新的原生会话编号（2026-10-28）。
  relaunch: (id, guard, beforeResume) => relaunchClaudeAfterAccountSwitch(id, guard, beforeResume),
  // 撞额度换号与派工 / 接力用同一套选号（core/hub-assistant/dispatch.pickAccount → claude-account-pick.compare，2026-12-03 与 m8 对齐）。
  pickAccount: ({ exclude = [], model = '' } = {}) => require('./core/hub-assistant/dispatch').pickAccount({ kind: 'claude', exclude, model }, dispatchAccountInventory()),
  // 换号重开失败、会话已不在（审查 P1-2）：照 Codex 发一条休眠给界面，卡片落成可唤醒，带上原因。
  // 换号被取消但会话已转入休眠时，调用方传 { status: 'cancelled', suspendReason: 'account-switch' }（m7 复审 P1）。
  onRelaunchFailed: (id, session, message, { status = 'attention', suspendReason = 'account-switch-failed' } = {}) => sendToRenderer('session-suspended', { sessionId: id, session: { ...session, status: 'dormant',
    suspendReason, claudeSwitchStatus: { status, message, at: Date.now() } } }),
  // 前台换号（2026-11-25）：老前台没独立账号目录，第一次换号前先按原对话重开升级；换号进展写进前台对话记录并通知。
  upgradeable: session => session?.purpose === 'hub-assistant' && !!assistantService?.frontNeedsAccountUpgrade?.('claude', session.id)
    && assistantService.store.get('sessionId') === session.id,
  upgrade: id => assistantService ? assistantService.makeFrontSwitchable(id) : { ok: false, message: '助理服务未就绪' },
  onStatus: (id, status, message) => { if (sessionManager.getSession(id)?.purpose === 'hub-assistant') assistantService?.noteAccountSwitch?.(id, status, message); },
  // 跨出口换号前经目标线路实测出口 IP（2026-10-29）：专线对配置 IP，共享出口对已记录的基线。
  verifyRoute: profile => {
    const tools = require('./core/claude-subscription-profiles'), network = require('./core/claude-account-network');
    let sharedProxy = null, sharedBaseline = null;
    try { sharedProxy = network.sharedRouteProxy(tools.sharedNetworkEnv(getHubConfig()).HTTPS_PROXY); } catch {}
    try { sharedBaseline = JSON.parse(fs.readFileSync(path.join(getHubDataDir(), 'claude-egress-baseline.json'), 'utf8')).shared || null; } catch {}
    return network.verifyRoute(profile, { sharedProxy, sharedBaseline });
  },
});
function dispatchAccountInventory() {
  if(!require('./core/distribution').featureEnabled('accounts'))return {};
  return require('./core/team-account-options').teamAccountOptions({usage:accountProfileUsage.list(),
    backends:{claude:getHubConfig().claudeBackend,codex:getHubConfig().codexBackend},
    codexProfiles:require('./core/codex-global-account').currentConfig().codexSubscriptionProfiles,
    antigravityProfiles:getHubConfig().antigravitySubscriptionProfiles,
    antigravityDefault:getHubConfig().antigravitySubscriptionProfile,
    claudeDefault:require('./core/codex-global-account').currentConfig().claudeSubscriptionProfile||'',
    sessions:sessionManager.getAllSessions(),isFlagged:(kind,id)=>accountRiskStore.reasonOf(kind,id),
    shareOf:(kind,id)=>accountRiskStore.shareOf(kind,id),blockedOf:accountBlockedOf,
    penaltyOf:(kind,id)=>accountPenaltyStore.penaltyOf(kind,id)});
}
function relaunchClaudeAfterAccountSwitch(id, guard, beforeResume) {
  return sessionOperations.restartSession(id, { claudeForkOnResume: true }, { reason: 'account-switch', guard, beforeResume });
}
sessionManager.claudeAccountSwitch = claudeAccountSwitch;
try {
  claudeQuotaPrecompact = require('./main/claude-quota-precompact').createClaudeQuotaPrecompact({
    sessionManager, broker: claudeAccountBroker,
    isRiskFlagged: id => claudeAutoSkip(id), // 风控观察 + 派活失败挂起（2026-11-29）
    sharedRank: id => claudeSwitchRank(id), // 共享等级 + 派活失败降级（2026-11-29），挂起的号排最后
    profiles: () => {
      const tools = require('./core/claude-subscription-profiles');
      const config = getHubConfig();
      return tools.normalizeProfiles(config.claudeSubscriptionProfiles).map(p => tools.resolveProfile(config, p.id));
    },
    // 2026-10-29 起可跨出口换号：候选不再限同出口，出口核对在换号那一步做。
    sameRoute: () => true,
    requestAccount: (id, profileId, options) => claudeAccountSwitch.requestAccount(id, profileId, options),
    notify: (sessionId, message, level) => sendToRenderer('session-notice', { sessionId, message, level }),
  });
} catch (error) { console.error('[quota-precompact] unavailable:', error.message); }
// 侧栏「上轮未完成」：只看 Hub 里没有进程的会话，只读原生记录尾部（core/unfinished-turn.js）。
ipcMain.handle('session:scan-unfinished-turns', (_event, payload = {}) => require('./core/unfinished-turn.js').scanUnfinishedTurns(payload.items, {
  isLive: id => { const entry = sessionManager.sessions.get(id); return !!(entry && entry.pty && !entry.confirmedExit); },
}));
// 会话状态对账：界面显示的运行状态 vs 原生记录尾部，只记数与样本（core/status-audit.js）。
let statusAudit = null;
ipcMain.handle('session:status-audit', async (_event, payload = {}) => {
  if (!statusAudit) statusAudit = require('./core/status-audit.js').createStatusAudit({ dataDir: getHubDataDir() });
  const tally = await statusAudit.scan(payload.items);
  // 2026-12-01 兜底：结构化 Claude 会话连续 5 分钟「原生记录已收尾、界面仍工作中」，按记录结掉这一轮，
  for (const item of require('./core/status-audit.js').stuckToSettle(tally.stuck)) {
    const native = sessionManager.getNativeClaude?.(item.id);
    if (!native || typeof native.settleFinishedTurn !== 'function') continue;
    try { native.settleFinishedTurn({ evidence: 'transcript-finished', quietMs: item.quietMs, transcriptLastAt: item.lastAt }); }
    catch (error) { console.warn('[status-audit] settle failed:', item.id, error.message); }
  }
  return tally;
});
ipcMain.handle('session:set-claude-auto-switch',(_event, payload = {}) => claudeAccountSwitch.setAutoSwitch(payload.sessionId, payload.enabled));
ipcMain.handle('session:claude-account-options', (_event, payload = {}) => claudeAccountSwitch.accountOptions(payload.sessionId));
ipcMain.handle('session:set-claude-account', (_event, payload = {}) => claudeAccountSwitch.requestAccount(payload.sessionId, payload.profileId));
const restartCodexAccount = require('./main/codex-account-restart').createCodexAccountRestart({
  sessionManager, restartSession:(...args) => sessionOperations.restartSession(...args),
  saveSession:session => sessionStore.saveSessionFile(session.id,session), sendToRenderer,
  confirmResume:(session,guard)=>require('./main/codex-account-status').confirmCodexAccountResume({
    manager:sessionManager,session,guard,sendToPty:(...args)=>require('./core/group-chat-watcher').sendToPty(...args)}),
  validateLaunch:session=>ensureCodexAccountNamespace(session.kind,session),
});
const codexCredentialBackoff = new Map();
const codexAccountSwitch = require('./main/codex-account-switch').createCodexAccountSwitch({
  sessionManager,
  // 额度满自动换号也跳过：连续登录失败被挂起的号、ChatGPT 免费号（跑不了高档模型，2026-11-29）。
  isRiskFlagged: id => { if (accountRiskStore.isFlagged('codex', id) || codexFreePlan(id)) return true; try { return !!accountPenaltyStore.penaltyOf('codex', id).suspended; } catch { return false; } },
  manualBlock: id => accountRiskStore.manualBlock('codex', id),
  rankOf: id => accountPenaltyStore.penaltyOf('codex', id).level || 0, // 派活失败降级（2026-11-29）：先换没降级的号
  profiles:() => {
    const config = require('./core/codex-global-account').currentConfig();
    return config.codexSubscriptionProfiles.map(profile => {
      // One unusable account (e.g. a built-in home outside an isolated test root)
      // is listed as unavailable; it must not make every send in the Hub fail.
      let resolved;
      try { resolved = require('./core/codex-global-account').resolveAccount({...config,codexSubscriptionProfile:profile.id}); }
      catch (error) { return {id:profile.id,label:profile.label,home:'',available:false,reason:error.message}; }
      let available = false;
      try {
        const auth = JSON.parse(fs.readFileSync(path.join(resolved.home,'auth.json'),'utf8').replace(/^\uFEFF/,''));
        available = !!auth.tokens?.access_token && !auth.OPENAI_API_KEY;
      } catch { /* Missing or unreadable credentials are displayed as unavailable. */ }
      return {...resolved,available,reason:available ? '' : '此账号尚未登录，请在账号中心登录'};
    });
  },
  readUsage:profile => readCodexAccountUsage({home:profile.home,proxy:getHubConfig().proxy,
    env:require('./main/codex-account-namespace').cleanCodexAccountEnv(process.env),
    cwd:os.homedir(),timeoutMs:12000,exactPercent:true}),
  prepareCredentials:async (id,profile) => {
    const session = sessionManager.getSession(id);
    if (!session?.codexRuntimeHome) return {needsRestart:false};
    const runtime = require('./core/codex-account-runtime');
    let state;
    try { state = runtime.getCredentialState(profile,session.codexRuntimeHome); }
    catch (error) { if (error.code !== 'CODEX_RUNTIME_EXPIRED') throw error; }
    if (!state || (state.expiresAt && state.expiresAt-Date.now() < 120000)) {
      if ((codexCredentialBackoff.get(profile.id) || 0) > Date.now()) throw new Error('账号凭据续期暂未完成，请稍后再试；消息未发送');
      try {
        await readCodexAccountUsage({home:profile.home,proxy:getHubConfig().proxy,cwd:os.homedir(),
          env:require('./main/codex-account-namespace').cleanCodexAccountEnv(process.env),
          timeoutMs:12000,refreshCredentials:true,exactPercent:true});
        state = runtime.getCredentialState(profile,session.codexRuntimeHome);
      } catch (error) { codexCredentialBackoff.set(profile.id,Date.now()+60000); throw error; }
    }
    return {needsRestart:state.needsUpdate};
  },
  switchAccount:restartCodexAccount,
  sendToPty:(...args) => require('./core/group-chat-watcher').sendToPty(...args),
  saveSession:session => sessionStore.saveSessionFile(session.id,session),
});
sessionManager.codexAccountSwitch = codexAccountSwitch;
// Antigravity 出错不停死（2026-12-02 第二轮 A）：429 额度墙自动换号续跑、失效模型回落默认、404/503/断流自动重试 1 次，
// 仍失败在状态行给「重试 / 换号重试」。见 main/agy-account-recovery.js。
const agyAccountRecovery = require('./main/agy-account-recovery').createAgyAccountRecovery({
  sessionManager,
  profiles: () => {
    const tools = require('./core/antigravity-subscription-profiles');
    const config = getHubConfig();
    return tools.normalizeProfiles(config.antigravitySubscriptionProfiles).map(row => {
      try {
        const profile = tools.resolveProfile(config, row.id);
        if (profile.networkInvalid) return { ...profile, available: false };
        const auth = tools.publicAuthInfo(profile);
        return { ...profile, available: profile.id === 'default' || auth.credentialFilePresent };
      } catch (error) { return { id: row.id, label: row.label, available: false, reason: error.message }; }
    });
  },
  currentProfileId: s => s?.antigravityProfile || getHubConfig().antigravitySubscriptionProfile || 'default',
  cooldowns: require('./core/agy-error-recovery').createCooldownStore(path.join(getHubDataDir(), 'agy-quota-cooldown.json')),
  // 风控观察、登录失效、连续失败挂起的号不进自动换号；降级的排后面（与 Claude / Codex 同一套）。
  skip: id => { if (accountRiskStore.isFlagged('gemini', id) || accountBlockedOf('gemini', id)) return true; try { return !!accountPenaltyStore.penaltyOf('gemini', id).suspended; } catch { return false; } },
  rankOf: id => { let level = 0; try { level = accountPenaltyStore.penaltyOf('gemini', id).level || 0; } catch {} return (accountRiskStore.shareOf?.('gemini', id)?.rank || 0) + level; },
  // 把原生会话克隆到新号名下（新 id），原号的记录只读不动。
  forkAcross: (sourceId, from, to, { allowMissing } = {}) => {
    const tools = require('./core/antigravity-subscription-profiles');
    const config = getHubConfig();
    const src = tools.resolveProfile(config, from.id), dst = tools.resolveProfile(config, to.id);
    return require('./core/antigravity-fork').forkConversation(sourceId, {
      sourceRoot: src.configDir, targetRoot: dst.configDir, allowMissing,
    });
  },
  restartSession: (id, overrides, options) => sessionOperations.restartSession(id, overrides, options || {}),
  sendToPty: (...args) => require('./core/group-chat-watcher').sendToPty(...args),
  sendToRenderer: (...args) => sendToRenderer(...args),
});
ipcMain.handle('agy-recovery:retry', (_event, payload = {}) => agyAccountRecovery.retry(payload.sessionId));
ipcMain.handle('agy-recovery:switch-retry', (_event, payload = {}) => agyAccountRecovery.switchRetry(payload.sessionId));
ipcMain.handle('agy-recovery:cancel', (_event, payload = {}) => agyAccountRecovery.cancel(payload.sessionId));
// 自愈只旁听回合事件，单独挂监听，不往既有的回合处理里插行（那几段有源码契约单测）。
for (const [name, handle] of Object.entries({
  'prompt-submitted': ev => agyAccountRecovery.onPrompt(ev || {}),
  'progress-update': ev => agyAccountRecovery.onProgress(ev || {}),
  'turn-complete': ev => agyAccountRecovery.onTurnComplete(ev || {}),
  'turn-aborted': ev => agyAccountRecovery.onTurnAborted(ev || {}),
  'turn-error': ev => ev?.hubSessionId ? agyAccountRecovery.onTurnError(ev) : null,
})) transcriptTap.on(name, ev => { try { void Promise.resolve(handle(ev)).catch(error => console.error('[agy-recovery]', name, error.message)); } catch (error) { console.warn('[agy-recovery]', name, error.message); } });
ipcMain.handle('session:set-codex-auto-switch', (_event,payload={}) => codexAccountSwitch.setAutoSwitch(payload.sessionId,payload.enabled));
ipcMain.handle('session:codex-account-options', (_event,payload={}) => codexAccountSwitch.accountOptions(payload.sessionId));
ipcMain.handle('session:set-codex-account', (_event,payload={}) => codexAccountSwitch.requestAccount(payload.sessionId,payload.profileId));
function codexAccountTurnEvent(ev) {
  const session = sessionManager.getSession(ev.hubSessionId);
  return {sessionId:ev.hubSessionId,nativeSessionId:ev.codexSid || session?.codexSid,
    turnId:ev.turnId,at:normalizeEventTime(ev.startedAt ?? ev.failedAt ?? ev.completedAt,Date.now()),
    prompt:ev.prompt || ev.text,error:ev.message,errorDetails:ev.errorInfo};
}
async function ensureCodexAccountNamespace(kind,opts={}) {
  if (!/^codex(?:-resume)?$/.test(kind) || !(opts.codexAccountPinned || opts.codexRuntimeHome)
      || require('./core/chatgpt-web-models').isChatgptWebModel(opts.model)) return;
  const config = require('./core/codex-global-account').currentConfig();
  if (config.codexBackend === 'api') return;
  const context = require('./core/codex-global-account').resolveAccount({...config,
    codexSubscriptionProfile:opts.codexContextProfile || opts.codexProfile || config.codexSubscriptionProfile});
  let cwd=opts.cwd;
  try { if (!cwd || !fs.statSync(cwd).isDirectory()) cwd=null; } catch {cwd=null;}
  const namespace=require('./main/codex-account-namespace');
  await namespace.assertCodexAccountNamespace({cache:namespace.passCache,
    home:opts.codexRuntimeHome || context.home,cwd:cwd || process.env.USERPROFILE || process.env.HOME || os.homedir(),env:process.env});
}


sessionManager.on('session-updated', session => {
  if (session.agentRuntime === 'pty' && /^codex(?:-resume)?$/.test(session.kind) && session.codexProfile) {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', {session});
    queueMicrotask(() => codexAccountSwitch.onRuntimeChanged(session.id));
    return;
  }
  if (session.agentRuntime === 'pty' && session.claudeRuntimeHome) {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', { session });
    return;
  }
  if (session.agentRuntime === 'pty' && isCodexCliKind(session.kind) && session.runtimeTruth) {
    sendToRenderer('session-updated', { session });
    return;
  }
  // 否则上面几条都不匹配（如没有独立运行目录的 Claude 账号），界面一直停在结构化的样子。
  if (session.channelPrimary && session.runtimeBackend !== 'claude-stream-json') {
    sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
    sendToRenderer('session-updated', { session });
    return;
  }
  // Antigravity 终端启动进度（第二轮 B，core/agy-pty-launch.js）：只是状态行显示，不落盘。
  // 只转终端会话（结构化的残留进度由状态行按 agentRuntime 屏蔽，不为它多推更新）。
  if (/^gemini(?:-resume)?$/.test(session.kind) && session.agentRuntime === 'pty' && !session.runtimeBackend && Object.hasOwn(session, 'launchProgress')) {
    sendToRenderer('session-updated', { session });
    return;
  }
  if (session.runtimeBackend !== 'claude-stream-json') return;
  sessionUsageService.bind(session);
  if(!isSessionViewer(session))sessionStore.markDirty(session.id, sessionManager.getSession(session.id));
  sendToRenderer('session-updated', { session });
});
sessionManager.on('native-agent-item', event => {
  const {sessionId,source,userMessageId,clientSubmissionId,epoch,providerSessionId}=event;
  if (LT.enabled) LT.trace('main-native-item', { sid: sessionId });
  nativeItemNotifications.schedule(sessionId,userMessageId || clientSubmissionId || '',()=>{
    if (LT.enabled) LT.trace('main-native-item-sent', { sid: sessionId });
    sendToRenderer('native-agent-item',{sessionId,source,userMessageId,clientSubmissionId,epoch,providerSessionId});});
});
// 结构化 Claude 读进一条输入（＝终端的 UserPromptSubmit）：自动续跑记「新回合已开始」。结构化会话不再跑发话钩子
// （core/claude-hook-integration.js promptHookCommand），这是钩子在结构化下唯一的用处（channel-collab-wiring.feedStructuredHook）。
sessionManager.on('native-claude-prompt', event => {
  try { autoResume?.onPrompt(event.sessionId, event.at); } catch (error) { console.warn('[auto-resume] 结构化新回合记录失败', error && error.message); }
});
sessionManager.on('native-agent-lifecycle', event => {
  nativeItemNotifications.flush(event.sessionId);
  if (event.signalSource !== 'claude-stream-json') return;
  const native = sessionManager.getNativeClaude(event.sessionId);
  if (native && event.type === 'native-activity-failed') {
    notifyNativeClaudeLifecycle(event, native);
    return;
  }
  const record = native?.records.get(event.clientSubmissionId);
  if (!native || !record) return;
  // 真实的会话记录路径：巡逻、状态对账、自动续跑按它读尾部（兼容必修 CL06/CL09）
  let transcriptPath = null;
  try { transcriptPath = native.historyPath() || null; } catch {}
  // 本轮最后一次模型调用的 usage（= 当前上下文大小）：前台据此记上下文用量与速度日志。result 帧上的 usage 是整轮累加，不能当上下文大小。
  let usage = null;
  if (event.type === 'agent-turn-complete') {
    const frames = Array.isArray(event.transcriptMessages) ? event.transcriptMessages : [];
    // 子 Agent 的帧带 parent_tool_use_id，它的用量不是前台自己的上下文（审查 P2）
    for (let i = frames.length - 1; i >= 0 && !usage; i--) { if (frames[i]?.parent_tool_use_id) continue; const u = frames[i]?.message?.usage; if (u && typeof u === 'object') usage = u; }
  }
  const payload = { ...event, submittedAt: record.createdAt, startedAt: native.runtime.startedAt,
    completedAt: native.runtime.completedAt, transcriptPath, ...(usage ? { usage } : {}) };
  if (event.type === 'submission-accepted') {
    transcriptTap.emit('prompt-submitted', { ...payload, text: record.text });
    sendToRenderer('session:prompt-receipt', { sessionId: event.sessionId,
      clientSubmissionId: event.clientSubmissionId, status: 'confirmed' });
    const receipt = { sessionId: event.sessionId, clientSubmissionId: event.clientSubmissionId, status: 'confirmed',
      acknowledgementSource: 'claude-stream-json', turnId: event.turnId || null };
    try { assistantService?.observePromptReceipt?.(receipt); } catch (error) { console.warn('[assistant] structured receipt', error.message); }
    try { if (assistantService?.assistantIds?.().includes(event.sessionId)) phoneService?.observeReceipt?.(receipt); } catch (error) { console.warn('[phone] structured receipt', error.message); }
  } else if (event.type === 'agent-turn-started') transcriptTap.emit('turn-started', payload);
  else if (event.type === 'agent-turn-complete') {
    if (event.status === 'completed') transcriptTap.emit('turn-complete', payload);
    else if (event.status === 'interrupted') transcriptTap.emit('turn-aborted', payload);
    else transcriptTap.emit('turn-error', { ...payload, message: native.runtime.reason });
  }
  notifyNativeClaudeLifecycle(event, native, record);
});
// 结构化 Claude 的换号（CL01）在这里按引擎自己的回合事件驱动：UserPromptSubmit ↔ submission-accepted，
// Stop ↔ agent-turn-complete（完成或被停），StopFailure ↔ 失败。
// 自动续跑与软压缩只走 hook 一条路（channel-collab-wiring.feedStructuredHook，hook 带真实后台任务快照），
// 这里不再触发，免得每轮结束 softCompact.onStop / autoResume 被调两次（评审 P1-10）。
function notifyNativeClaudeLifecycle(event, native, record) {
  const sessionId = event.sessionId;
  const nativeSessionId = event.providerSessionId || native.sessionId || null;
  const turnId = event.turnId || null;
  const at = Date.now();
  const warn = tag => error => console.warn('[' + tag + ']', (error && (error.code || error.message)) || 'failed');
  try {
    if (event.type === 'submission-accepted') {
      void Promise.resolve(claudeAccountSwitch.onPrompt({ sessionId, nativeSessionId, promptId: event.clientSubmissionId || null,
        turnId, at, prompt: record.text, afterSend: true })).catch(warn('claude-account-switch'));
      return;
    }
    const nativeActivity = event.type === 'native-activity-failed';
    if (event.type !== 'agent-turn-complete' && !nativeActivity) return;
    if (event.status === 'completed' || event.status === 'interrupted') {
      void Promise.resolve(claudeQuotaResume.onTurnComplete(event)).catch(warn('claude-quota'));
      claudeAccountSwitch.onCompleted({ sessionId, nativeSessionId, promptId: event.clientSubmissionId || null,
        turnId, status: event.status, at });
      return;
    }
    if (nativeSessionId !== native.sessionId) return;
    const result = event.result || record?.result || null;
    // 引擎的错误原文可能在 result.result、result.errors[] 或 result.message：都取，换号、额度与令牌到期判断才认得出（2026-12-06 复审 #1）。
    const errorText = [typeof result?.result === 'string' ? result.result : '',
      Array.isArray(result?.errors) ? result.errors.filter(e => typeof e === 'string' && !/^\s*\[ede_diagnostic\]/.test(e)).join('; ') : '',
      typeof result?.message === 'string' ? result.message : ''].filter(Boolean).join(' ').slice(0, 600);
    const error = String(nativeActivity ? errorText : (native.runtime.reason || event.text || ''));
    // 引擎在 result 里给的错误码（api_error=usage_limit_reached / 429）随失败一起交给换号判断：
    // 撞周额度的文案「You've hit your weekly limit」本身认不出是额度墙（2026-11-30 真机）。
    const { quotaErrorDetails, isConfirmedQuotaWall, isSubscriptionUnusable } = require('./core/claude-quota-switch-policy');
    const errorDetails = quotaErrorDetails(result);
    const rateLimitInfo = result?.api_error_params?.rate_limit_info;
    if (rateLimitInfo) {
      try { claudeNativeUsageLive.onRateLimit(sessionId, rateLimitInfo); }
      catch (usageError) { warn('claude-usage')(usageError); }
    }
    // 订阅失效（付款逾期）不是额度墙：等重置也不会好，不交给额度续跑挂起，只走换号（Codex 复审 #2）。
    const subscriptionDead = isSubscriptionUnusable(`${error} ${errorText}`);
    const confirmedQuota = !subscriptionDead && isConfirmedQuotaWall({ error: `${error} ${errorText}`, errorDetails });
    if (!subscriptionDead && (!nativeActivity || confirmedQuota)) {
      void Promise.resolve(claudeQuotaResume.onTurnComplete({ ...event,
        ...(confirmedQuota ? { failureReason: 'usage limit reached' } : {}) })).catch(warn('claude-quota'));
    }
    void Promise.resolve(claudeAccountSwitch.onFailure({ sessionId, nativeSessionId, promptId: event.clientSubmissionId || null, turnId,
      nativeActivity, activityId: event.activityId, error, errorText, errorDetails, at })).catch(warn('claude-account-switch'));
  } catch (error) { warn('native-lifecycle')(error); }
}

// Deep-summary service singleton: instantiated from config-driven fallback chain.
// Providers tried in order; first one with a parseable response wins.

// CodeAgent：回答里的真实模型才算数（请求的模型可能因为没有权限而没生效），见 core/codeagent-models.js。
// Stop hook 那一刻才开始盯的记录拿不到 model（尾巴从文件末尾读起），这时从记录末尾补读最后一条回答的 model。
// 所以 CodeAgent 的 Stop hook 也直接来这里读一次（via=stop-hook）。
// 两条路可能乱序：完成事件携带的 tail 缓存可落后于磁盘，模型与用量必须取同一条最新回答。
// 按实际 writer 排序异步读取；关闭重开或读期间改选模型后，旧结果不能回写。
const codeAgentModelObservations = new WeakMap();
async function observeCodeAgentModel(hubSessionId, ev, transcriptPath, source = 'turn-complete') {
  try {
    const writer = sessionManager.sessions.get(hubSessionId);
    const before = sessionManager.getSession(hubSessionId);
    if (!writer || !before) return;
    const observation = {};
    codeAgentModelObservations.set(writer, observation);
    const requestedModel = before.currentModel?.id;
    const codeAgentModels = require('./core/codeagent-models');
    let modelId = ev.modelId || null;
    let usage = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
    const file = before.transcriptPath || transcriptPath || ev.transcriptPath;
    if (file) {
      const last = await require('./core/read-last-assistant').readLastAssistantMessage(file);
      if (last) {
        modelId = last.model || null;
        usage = last.usage || null;
      }
    }
    let session = sessionManager.getSession(hubSessionId);
    if (!session || sessionManager.sessions.get(hubSessionId) !== writer
      || codeAgentModelObservations.get(writer) !== observation
      || session.currentModel?.id !== requestedModel
      || session.transcriptPath !== before.transcriptPath) return;
    // 上下文占比（输入框旁的圆环）：CodeAgent 没有状态栏回调，按这一轮的用量算，见 core/codeagent-models.js。
    if (session && usage) {
      const configDir = session.codeagentConfigDir || require('./core/codeagent-config').resolveCodeAgentConfig(process.env).configDir;
      const { window } = codeAgentModels.contextWindowFor(configDir, [session.currentModel?.id, modelId]);
      const context = codeAgentModels.contextFromUsage(usage, window);
      if (context && (context.contextUsed !== session.contextUsed || context.contextEffectiveMax !== session.contextEffectiveMax)) {
        const withContext = sessionManager.updateSessionMeta(hubSessionId, context);
        if (withContext) { session = withContext; sessionStore.markDirty(hubSessionId, withContext); }
        sendToRenderer('status-event', { sessionId: hubSessionId, ...context });
      }
    }
    const observed = session && modelId ? codeAgentModels.observeModel(session, modelId) : null;
    if (observed || !modelId) {
      codeAgentModels.appendModelLog(getHubDataDir(), {
        event: 'observe', via: source, session: String(hubSessionId || '').slice(0, 8),
        current: session?.currentModel?.id, actual: modelId || '(none)', transcript: file ? 'yes' : 'no',
        switched: observed?.fields?.currentModel?.id,
      });
    }
    if (!observed) return;
    const updated = sessionManager.updateSessionMeta(hubSessionId, observed.fields);
    if (updated) {
      sessionStore.markDirty(hubSessionId, updated);
      sendToRenderer('session-updated', { session: updated });
    }
    if (observed.mismatch) {
      sendToRenderer('session-notice', { sessionId: hubSessionId, message: codeAgentModels.mismatchNotice(observed.mismatch), level: 'warning' });
    }
    if (codeAgentModels.recordObserved(getHubDataDir(), modelId)) {
      sendToRenderer('codeagent-models-changed', { options: require('./core/codeagent-config').localModelOptions(getHubDataDir()) });
    }
  } catch (error) {
    console.warn('[codeagent-model] observe failed:', error && error.message);
  }
}

// Wire TranscriptTap → MeetingRoomManager timeline.
// When a sub-session's CLI finishes a turn, append the AI text to its
// meeting's timeline (if the sub-session belongs to a meeting).
transcriptTap.on('turn-complete', (ev) => {
  const { hubSessionId, text, completedAt } = ev || {};
  try { assistantService?.onTurnComplete?.(hubSessionId, { ...(ev || {}), completedAt: normalizeEventTime(completedAt, Date.now()) }); } catch (error) { console.warn('[assistant] usage', error.message); }
  sessionManager.noteAgentTurnFinished(hubSessionId, ev || {});
  codexAccountSwitch.onCompleted(codexAccountTurnEvent(ev || {}));
  notePenaltyOutcome(hubSessionId, true);
  const completionAt = normalizeEventTime(completedAt, Date.now());
  let session = sessionManager.getSession(hubSessionId);
  // Persist reply recency in main as well as renderer. This closes the gap where
  // a renderer reload/suspend between transcript completion and its IPC handler
  // left a dormant card anchored to the prompt time.
  if (session && completionAt >= (Number(session.lastCompletedAt) || 0)) {
    const updated = sessionManager.updateSessionMeta(hubSessionId, { lastCompletedAt: completionAt });
    if (updated) {
      session = updated;
      sessionStore.markDirty(hubSessionId, updated);
    }
  }
  if (session && /^codeagent(?:-resume)?$/.test(String(session.kind || ''))) {
    void observeCodeAgentModel(hubSessionId, ev || {}, session.transcriptPath);
  }
  Promise.resolve(completionNotifier.handleTurnComplete(ev || {}, session)).catch((error) => {
    console.warn('[completion-notifier] session completion handling failed:', error && error.message);
  });
  if (session && session.meetingId) {
    const turn = meetingManager.appendTurn(
      session.meetingId,
      hubSessionId,
      text,
      completionAt,
    );
    if (turn) {
      sendToRenderer('meeting-timeline-updated', { meetingId: session.meetingId, turn });
    }
    // (Driver-mode auto-review removed when driver mode was deprecated.)
  }

  // spec2/S3：把 turn-complete 广播给 renderer，供历史会话/侧边栏卡片实时刷新。
  // 注意：这里独立于上面的 meeting timeline 逻辑——非群聊的普通会话也要广播。
  try {
    let transcriptPath = ev && ev.transcriptPath ? ev.transcriptPath : null;
    if (!transcriptPath && session && session.transcriptPath) {
      transcriptPath = session.transcriptPath;
    }
    if (!transcriptPath && session && session.ccSessionId) {
      try { transcriptPath = findTranscriptByCCSessionId(session.ccSessionId); } catch {}
    }
    sendToRenderer('turn-complete-event', {
      hubSessionId,
      ccSessionId: session ? session.ccSessionId : null,
      transcriptPath,
      text,
      completedAt: completionAt,
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      durationMs: ev ? ev.durationMs : null,
      signalSource: ev ? ev.signalSource : null,
      turnId: ev ? ev.turnId || null : null,
    });
  } catch (e) {
    console.warn('[spec2/S3] turn-complete-event broadcast failed:', e && e.message);
  }
});

let companyAiTasks = null;
const runCompanyAi = (request, options) => {
  if (!companyAiTasks) return Promise.reject(new Error('CodeAgent 服务尚未准备好，请稍后重试'));
  return companyAiTasks.run(request, options);
};
const autoTitleManager = createAutoTitleManager({
  runCompanyAi,
  allAiKinds: ALL_AI_KINDS,
  getHubConfig,
  kindLabels: KIND_LABELS,
  meetingManager,
  sendToRenderer,
  sessionManager,
  workspaceService,
});
const { maybeAutoTitleMeetingFromPrompt } = autoTitleManager;
// 和自动起标题挂在同一处：三条上报路径（原生记录、Claude hook、Codex hook）都经过这里。
const referenceHandoff = require('./main/reference-handoff.js').createReferenceHandoff({
  getTranscriptDir: () => require('./core/data-dir').getHubTranscriptDir(),
  getBridge: () => null,
});
function maybeAutoTitleSessionFromPrompt(ev) {
  try { referenceHandoff.onPrompt(ev); } catch (error) { console.warn('[reference-handoff]', error && error.message); }
  return autoTitleManager.maybeAutoTitleSessionFromPrompt(ev);
}
// Codex /goal auto-continuations can begin without a user_message event. Keep
// this lifecycle signal separate from prompt-submitted so it cannot trigger
// auto-title or notification prompt bookkeeping with synthetic text.
transcriptTap.on('turn-started', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  codexAccountSwitch.onPrompt(codexAccountTurnEvent(ev));
  completionNotifier.noteTurnStarted(ev);
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    if (session?.runtimeBackend !== 'claude-stream-json') sessionManager.noteAgentTurnStarted(ev.hubSessionId, {
      startedAt: ev.startedAt,
      signalSource: ev.signalSource || 'task_started',
      turnId: ev.turnId || null,
    });
  } catch (error) {
    console.warn('[codex task] main-process lifecycle note failed:', error && error.message);
  }
  try {
    sendToRenderer('turn-started-event', {
      hubSessionId: ev.hubSessionId,
      transcriptPath: ev.transcriptPath || (session ? session.transcriptPath : null),
      startedAt: ev.startedAt != null ? ev.startedAt : Date.now(),
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev.signalSource || 'task_started',
      turnId: ev.turnId || null,
    });
  } catch (error) {
    console.warn('[codex task] turn-started-event broadcast failed:', error && error.message);
  }
});

// 后台任务/Monitor/定时唤醒触发的续跑回合对不上用户记录，Stop 后只有 turn-pending：按 Stop 收尾回合状态，
// 否则这类会话永远「运行中」，闲置休眠被挡、组队心跳反复报卡住（core/claude-stop-settle.js）。
transcriptTap.on('turn-pending', (ev) => {
  try { require('./core/claude-stop-settle').settleTurnOnStopPending(sessionManager, ev); }
  catch (error) { console.warn('[claude stop] settle failed:', error && error.message); }
});

transcriptTap.on('turn-aborted', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  sessionManager.noteAgentTurnFinished(ev.hubSessionId, ev);
  completionNotifier.noteTurnAborted(ev);
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    sendToRenderer('turn-aborted-event', {
      hubSessionId: ev.hubSessionId,
      transcriptPath: ev.transcriptPath || (session ? session.transcriptPath : null),
      abortedAt: ev.abortedAt != null ? ev.abortedAt : Date.now(),
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev.signalSource || 'turn_aborted',
      turnId: ev.turnId || null,
    });
  } catch (error) {
    console.warn('[codex task] turn-aborted-event broadcast failed:', error && error.message);
  }
});

// Codex writes transport failures as task_complete.error. Forward the
// authoritative occurrence instead of relying only on PTY text, because the
// full-screen TUI can redraw an old error line during every later turn.
transcriptTap.on('turn-error', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  // Rollout errors carry completedAt. Label the terminal event before main
  // retains it, so renderer reload cannot turn a failed request into success.
  const failedAt = ev.failedAt != null ? ev.failedAt : ev.completedAt != null ? ev.completedAt : Date.now();
  sessionManager.noteAgentTurnFinished(ev.hubSessionId, { ...ev, failedAt });
  completionNotifier.noteTurnFailed(ev);
  notePenaltyOutcome(ev.hubSessionId, false, [ev.message || ev.error || ev.text || '', typeof ev.errorDetails === 'string' ? ev.errorDetails : (ev.errorDetails ? JSON.stringify(ev.errorDetails) : '')].filter(Boolean).join(' '));
  void codexAccountSwitch.onFailure(codexAccountTurnEvent(ev)).catch(error => console.error('[codex-account]',error.message));
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    sendToRenderer('turn-failed-event', {
      hubSessionId: ev.hubSessionId,
      transcriptPath: ev.transcriptPath || (session ? session.transcriptPath : null),
      failedAt,
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev.signalSource || 'task_complete_error',
      turnId: ev.turnId || null,
      message: ev.message || 'Codex turn failed',
      errorInfo: ev.errorInfo || null,
      occurrenceId: ev.occurrenceId || null,
    });
  } catch (error) {
    console.warn('[codex task] turn-failed-event broadcast failed:', error && error.message);
  }
});

transcriptTap.on('prompt-submitted', (ev) => {
  const { hubSessionId, text, submittedAt } = ev || {};
  completionNotifier.notePromptSubmitted(ev || {});
  if (!hubSessionId) return;
  const session = sessionManager.getSession(hubSessionId);
  maybeAutoTitleSessionFromPrompt({ ...ev, text: require('./core/memory-index-envelope').splitMemoryIndex(text).userText });
  try {
    sendToRenderer('prompt-submitted-event', {
      hubSessionId,
      transcriptPath: ev ? ev.transcriptPath : null,
      text,
      submittedAt: submittedAt != null ? submittedAt : Date.now(),
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : null,
      signalSource: ev ? ev.signalSource : null,
      turnId: ev ? ev.turnId || null : null,
    });
  } catch (e) {
    console.warn('[codex prompt] prompt-submitted-event broadcast failed:', e && e.message);
  }
});

// Kimi's main wire stays quiet while an Agent/Coder sub-agent does the actual
// work. PTY byte bursts cannot be used as a status signal for Kimi because its
// interactive TUI redraws on ordinary typing. Forward the authoritative
// Agent tool.call/tool.result lifecycle instead, so the sidebar stays running
// for the whole background job rather than turning idle after the main step.
transcriptTap.on('background-work-changed', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  const session = sessionManager.getSession(ev.hubSessionId);
  try {
    sendToRenderer('background-work-event', {
      ...ev,
      meetingId: session ? session.meetingId : null,
      kind: session ? session.kind : (ev.kind || null),
    });
  } catch (error) {
    console.warn('[kimi background] background-work-event broadcast failed:', error && error.message);
  }
});

// `contextMax` is the user's launch request. Codex can clamp it to the current
// model catalog and then applies its effective-window percentage. The actual
// runtime value arrives in token_count.model_context_window; persist it under a
// separate key so a later resume never turns the clamp into the next request.
transcriptTap.on('context-window-observed', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  const contextEffectiveMax = Number(ev.contextEffectiveMax);
  if (!Number.isInteger(contextEffectiveMax) || contextEffectiveMax <= 0) return;
  const observedAtValue = Number(ev.observedAt);
  const contextEffectiveObservedAt = Number.isFinite(observedAtValue) && observedAtValue > 0
    ? observedAtValue
    : Date.now();
  const hasUsed = Number.isFinite(Number(ev.contextUsed)) && Number(ev.contextUsed) >= 0;
  const contextUsed = hasUsed ? Math.round(Number(ev.contextUsed)) : undefined;
  const hasPct = Number.isFinite(Number(ev.contextPct)) && Number(ev.contextPct) >= 0;
  const contextPct = hasPct ? Math.min(100, Math.round(Number(ev.contextPct) * 10) / 10)
    : (hasUsed ? Math.min(100, Math.round((contextUsed / contextEffectiveMax) * 1000) / 10) : undefined);
  try {
    const current = sessionManager.getSession(ev.hubSessionId);
    if (!current) return;
    const sameMax = current.contextEffectiveMax === contextEffectiveMax
      && Number(current.contextEffectiveObservedAt) >= contextEffectiveObservedAt;
    const sameUsed = !hasUsed || (current.contextUsed === contextUsed && current.contextPct === contextPct);
    const agyModel = /^gemini(?:-resume)?$/.test(current.kind || '') && typeof ev.modelId === 'string' && /^[\w.-]+$/.test(ev.modelId)
      ? ev.modelId : null;
    const sameModel = !agyModel || current.currentModel?.id === agyModel;
    if (sameMax && sameUsed && sameModel) return;
    const patch = {
      contextEffectiveMax,
      contextEffectiveObservedAt,
      ...(hasUsed ? { contextUsed, contextPct } : {}),
    };
    if (agyModel && !sameModel) {
      patch.currentModel = { id: agyModel, displayName: SessionManager.geminiDisplayName(agyModel) };
      const parsedEffort = require('./core/antigravity-config').parseModelEffort(agyModel).effort;
      if (parsedEffort) patch.effort = parsedEffort;
    }
    const updated = sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    if (!updated) return;
    void sessionStore.markDirtyImmediate(ev.hubSessionId, updated).catch((error) => {
      console.warn('[codex-context] per-session persist failed:', error && error.message);
    });
    const persisted = lastPersistedSessions.find(item => item && item.hubId === ev.hubSessionId);
    if (persisted) {
      persisted.contextEffectiveMax = contextEffectiveMax;
      persisted.contextEffectiveObservedAt = contextEffectiveObservedAt;
      if (hasUsed) { persisted.contextUsed = contextUsed; persisted.contextPct = contextPct; }
      if (patch.currentModel) persisted.model = patch.currentModel.id;
      if (patch.effort) persisted.effort = patch.effort;
      persisted.updatedAt = Date.now();
    }
    sendToRenderer('session-updated', { session: updated });
    if (hasUsed) {
      sendToRenderer('status-event', { sessionId: ev.hubSessionId, contextUsed, contextPct, contextEffectiveMax });
    }
  } catch (error) {
    console.warn('[codex-context] observation handling failed:', error && error.message);
  }
});

// Persist resume meta when transcript-tap binds a sub-session to its native CLI sid.
transcriptTap.on('session-bound', (ev) => {
  if (!ev || !ev.hubSessionId) return;
  try {
    if (isCodexCliKind(ev.kind) && (ev.codexSid || ev.rolloutPath)) {
      const current = sessionManager.getSession(ev.hubSessionId);
      const patch = {};
      if (ev.codexSid) patch.codexSid = ev.codexSid;
      if (ev.rolloutPath) patch.transcriptPath = ev.rolloutPath;
      if (current && current.codexSessionsRoot) patch.codexSessionsRoot = current.codexSessionsRoot;
      if (current && current.codexAllowMtimeFallback) patch.codexAllowMtimeFallback = true;
      sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    } else if (isClaudeFamily(ev.kind) && ev.transcriptPath) {
      sessionManager.updateSessionMeta(ev.hubSessionId, {transcriptPath:ev.transcriptPath});
    } else if ((ev.kind === 'gemini' || ev.kind === 'gemini-resume')
        && (ev.geminiChatId || ev.geminiProjectHash || ev.geminiProjectRoot)) {
      const patch = {};
      if (ev.geminiChatId) patch.geminiChatId = ev.geminiChatId;
      if (ev.geminiProjectHash) patch.geminiProjectHash = ev.geminiProjectHash;
      if (ev.geminiProjectRoot) patch.geminiProjectRoot = ev.geminiProjectRoot;
      if (ev.sessionPath) patch.transcriptPath = ev.sessionPath;
      sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    } else if (isKimiCliKind(ev.kind) && (ev.kimiSid || ev.wirePath || ev.sessionDir)) {
      const patch = {};
      if (ev.kimiSid) patch.kimiSid = ev.kimiSid;
      if (ev.sessionDir) patch.kimiSessionDir = ev.sessionDir;
      if (ev.wirePath) patch.transcriptPath = ev.wirePath;
      sessionManager.updateSessionMeta(ev.hubSessionId, patch);
    }
  } catch {}
  // A recovered group-chat attempt may have resumed before its rollout was
  // bound. Binding is the strongest moment to retry collection: never resend
  // the prompt, just reconcile the persisted final answer for this sid.
  const recoveryTimer = setTimeout(() => {
    if (groupChatDispatcher && typeof groupChatDispatcher.recoverSession === 'function') {
      groupChatDispatcher.recoverSession(ev.hubSessionId).catch((error) => {
        console.warn('[groupchat] transcript-bound recovery failed:', error && error.message);
      });
    }
  }, 0);
  recoveryTimer.unref?.();
  // Find the session in lastPersistedSessions and merge new fields.
  const idx = lastPersistedSessions.findIndex(s => s.hubId === ev.hubSessionId);
  if (idx < 0) {
    if (isCodexCliKind(ev.kind) && (ev.codexSid || ev.rolloutPath)) {
      sendToRenderer('session-meta-updated', {
        hubSessionId: ev.hubSessionId,
        kind: ev.kind,
        codexSid: ev.codexSid,
        transcriptPath: ev.rolloutPath,
        codexSessionsRoot: sessionManager.getSession(ev.hubSessionId)?.codexSessionsRoot || null,
        codexAllowMtimeFallback: !!sessionManager.getSession(ev.hubSessionId)?.codexAllowMtimeFallback,
      });
    } else if ((ev.kind === 'gemini' || ev.kind === 'gemini-resume')
        && (ev.geminiChatId || ev.geminiProjectHash || ev.geminiProjectRoot)) {
      sendToRenderer('session-meta-updated', {
        hubSessionId: ev.hubSessionId,
        kind: ev.kind,
        geminiChatId: ev.geminiChatId,
        geminiProjectHash: ev.geminiProjectHash,
        geminiProjectRoot: ev.geminiProjectRoot,
        transcriptPath: ev.sessionPath,
      });
    } else if (isKimiCliKind(ev.kind) && (ev.kimiSid || ev.wirePath || ev.sessionDir)) {
      sendToRenderer('session-meta-updated', {
        hubSessionId: ev.hubSessionId,
        kind: ev.kind,
        kimiSid: ev.kimiSid,
        kimiSessionDir: ev.sessionDir,
        transcriptPath: ev.wirePath,
      });
    }
    return;
  }
  const cur = lastPersistedSessions[idx];
  let changed = false;
  if (isCodexCliKind(ev.kind) && ev.codexSid && cur.codexSid !== ev.codexSid) {
    cur.codexSid = ev.codexSid;
    changed = true;
  }
  if (isCodexCliKind(ev.kind) && ev.rolloutPath && cur.transcriptPath !== ev.rolloutPath) {
    cur.transcriptPath = ev.rolloutPath;
    changed = true;
  }
  const liveSession = isCodexCliKind(ev.kind) ? sessionManager.getSession(ev.hubSessionId) : null;
  if (isCodexCliKind(ev.kind) && liveSession && liveSession.codexSessionsRoot && cur.codexSessionsRoot !== liveSession.codexSessionsRoot) {
    cur.codexSessionsRoot = liveSession.codexSessionsRoot;
    changed = true;
  }
  if (isCodexCliKind(ev.kind) && liveSession && liveSession.codexAllowMtimeFallback && cur.codexAllowMtimeFallback !== true) {
    cur.codexAllowMtimeFallback = true;
    changed = true;
  }
  if (ev.kind === 'gemini' || ev.kind === 'gemini-resume') {
    if (ev.sessionPath && cur.transcriptPath !== ev.sessionPath) { cur.transcriptPath = ev.sessionPath; changed = true; }
    if (ev.geminiChatId && cur.geminiChatId !== ev.geminiChatId) { cur.geminiChatId = ev.geminiChatId; changed = true; }
    if (ev.geminiProjectHash && cur.geminiProjectHash !== ev.geminiProjectHash) { cur.geminiProjectHash = ev.geminiProjectHash; changed = true; }
    if (ev.geminiProjectRoot && cur.geminiProjectRoot !== ev.geminiProjectRoot) { cur.geminiProjectRoot = ev.geminiProjectRoot; changed = true; }
  }
  if (isKimiCliKind(ev.kind)) {
    if (ev.kimiSid && cur.kimiSid !== ev.kimiSid) { cur.kimiSid = ev.kimiSid; changed = true; }
    if (ev.sessionDir && cur.kimiSessionDir !== ev.sessionDir) { cur.kimiSessionDir = ev.sessionDir; changed = true; }
    if (ev.wirePath && cur.transcriptPath !== ev.wirePath) { cur.transcriptPath = ev.wirePath; changed = true; }
  }
  if (changed) {
    cur.updatedAt = Date.now();  // 让后续 stateStore merge 用最新版本胜出
    stateStore.save({
      version: 1,
      cleanShutdown: false,
      sessions: lastPersistedSessions,
      meetings: meetingManager.getAllMeetings(),
      immersiveByMeeting: _immersiveByMeeting,
    });
    // 2026-05-07 maintainer：sid 类字段一旦确定就立刻 sync 写 per-session JSON。
    //   不靠 200ms debounce，不靠 state.json 防抖 500ms——任何一个 race / crash
    //   都不会再让 Codex/Gemini 的 transcript 关联丢失。
    try { void sessionStore.markDirtyImmediate(ev.hubSessionId, cur); }
    catch (e) { console.warn('[hub] sessionStore sync persist failed:', e.message); }

    // Spec 3 · W12：广播给 renderer 让 sessions Map 即刻同步（之前只写磁盘，
    // renderer 内存不更新 → codex/gemini 的 resume meta 必须 reboot 才生效）
    sendToRenderer('session-meta-updated', {
      hubSessionId: ev.hubSessionId,
      kind: ev.kind,
      codexSid: cur.codexSid,
      transcriptPath: cur.transcriptPath,
      codexSessionsRoot: cur.codexSessionsRoot,
      codexAllowMtimeFallback: !!cur.codexAllowMtimeFallback,
      geminiChatId: cur.geminiChatId,
      geminiProjectHash: cur.geminiProjectHash,
      geminiProjectRoot: cur.geminiProjectRoot,
      kimiSid: cur.kimiSid,
      kimiSessionDir: cur.kimiSessionDir,
    });
    console.log(`[群聊] persisted resume meta for ${ev.kind} session ${ev.hubSessionId.slice(0,8)}`);
  }
});

sessionManager.hookToken = HOOK_TOKEN;  // port set after listen
sessionManager.teamTokenFor = teamTokenFor;

// Pin a stable AppUserModelID before creating the window so Windows keeps Hub's
// taskbar identity independent from electron.exe. Native toast notifications are
// intentionally disabled; this identity is still required by shell shortcuts and
// Explorer taskbar reconstruction. win32-only.
if (process.platform === 'win32' && !isIsolatedHub()) {
  app.setAppUserModelId(HUB_APP_USER_MODEL_ID); // = package.json build.appId
}

// Windows drops the window HICON whenever the taskbar identity is rebuilt, and
// the button then falls back to electron.exe's own icon — the Electron atom.
//
// 2026-08-08：b4fd5d5 已经预见到这点，但只挂了 'show'/'restore'，而这两个事件
// 对一个**始终可见**的窗口永远不会触发。实测链条：系统 08-06 14:11 启动 →
// Hub 14:17 起来图标正常 → explorer.exe 08-07 19:56:47 崩溃重启（Application
// Error 1000/1001 三条）→ 任务栏重建、HICON 丢失 → 08-08 17:40 截图已是原子图标，
// 期间窗口一直开着，没有任何事件把图标补回去。
// 所以除事件外，还要在 shell watchdog 的每一拍无条件重贴一次。setIcon 幂等，
// NativeImage 缓存后单次开销就是一个 WM_SETICON，15 秒一次可以忽略。
let _cachedHubWindowIcon = null;
function getHubWindowIcon() {
  if (_cachedHubWindowIcon && !_cachedHubWindowIcon.isEmpty()) return _cachedHubWindowIcon;
  _cachedHubWindowIcon = nativeImage.createFromPath(path.join(__dirname, 'claude-wx.ico'));
  return _cachedHubWindowIcon;
}
function reassertHubWindowIcon() {
  if (process.platform !== 'win32') return false;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const icon = getHubWindowIcon();
  if (!icon || icon.isEmpty()) return false;
  mainWindow.setIcon(icon);
  return true;
}

let _macDockIconApplied = false;
function applyMacDockIcon() {
  if (process.platform !== 'darwin' || _macDockIconApplied || !app.dock || HUB_IS_PACKAGED) return;
  const image = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png'));
  if (image.isEmpty()) return;
  try { app.dock.setIcon(image); _macDockIconApplied = true; } catch (error) {
    console.warn('[icon] dock icon failed:', error && error.message);
  }
}

// macOS 必须有应用菜单，否则输入框里的 ⌘C / ⌘V / ⌘Z 全部失效。
// 刻意不绑定 ⌘W / ⌘N / ⌘R：它们是 Hub 自己的「关闭会话 / 新建会话」快捷键，
// 被菜单抢走会直接关窗或刷新页面丢状态。
// 打包时 electron-builder 会删掉 package.json 的 build 字段；打包版的名字来自 Info.plist。
function macAppName() {
  return require('./package.json').build?.productName || app.getName();
}

function installMacApplicationMenu() {
  if (process.platform !== 'darwin') return;
  app.setName(macAppName());
  const template = [
    { role: 'appMenu' },
    { label: '编辑', submenu: [
      { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
      { role: 'cut', label: '剪切' }, { role: 'copy', label: '拷贝' }, { role: 'paste', label: '粘贴' },
      { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' }, { role: 'delete', label: '删除' },
      { role: 'selectAll', label: '全选' },
    ] },
    { label: '显示', submenu: [
      { role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' },
      { type: 'separator' }, { role: 'togglefullscreen', label: '切换全屏' },
      { type: 'separator' }, { role: 'toggleDevTools', label: '开发者工具' },
    ] },
    { label: '窗口', submenu: [
      { role: 'minimize', label: '最小化' }, { role: 'zoom', label: '缩放' },
      { type: 'separator' }, { role: 'front', label: '前置全部窗口' },
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function keepIsolatedE2EWindowHidden() {
  return HIDDEN_E2E_WINDOW_REQUESTED && HIDDEN_E2E_DATA_DIR_SAFE;
}

function focusPrimaryWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  // A hidden isolated E2E still exercises the real BrowserWindow/webContents,
  // but must never flash a Hub look-alike onto the user's production desktop.
  // Requiring both flags keeps normal and production launches unchanged.
  if (keepIsolatedE2EWindowHidden()) return true;
  // macOS：Hub 在后台时 win.focus() 不会把 App 切到前台；此函数只由用户点击提醒触发。
  if (process.platform === 'darwin') { try { app.focus({ steal: true }); } catch {} }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  reassertHubWindowIcon();
  return true;
}

module.exports.focusPrimaryWindow = focusPrimaryWindow;

// T6：窗口按钮区的底色与符号色。默认值对应 dark 皮肤，换皮肤时由渲染层把
// **当前皮肤真实算出来的颜色**发过来（见 hub:titlebar-overlay）—— 主进程不再
// 维护第二份调色板，否则加一套皮肤就得改两个地方，迟早对不上。
const HUB_TITLE_BAR_OVERLAY_DEFAULT = Object.freeze({
  color: '#0f1319',
  symbolColor: '#7f8a9a',
  height: 44,
});

// 合法的 #rgb / #rrggbb。渲染层送来的是 getComputedStyle 的结果，
// 主题里偶尔会是 rgb() 或带 alpha 的写法，setTitleBarOverlay 不认，
// 认不出就退回默认值 —— 宁可颜色不跟，也不要让整个调用抛异常。
function normalizeOverlayColor(value, fallback) {
  const text = String(value || '').trim();
  return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text) ? text : fallback;
}

// 最后一次真正应用成功的 overlay 颜色。E2E 要断言「换皮肤时窗口按钮区跟着变」，
// 而这件事在页面里看不见（那三个按钮是 Windows 画的，不在 DOM 里）—— 不记一笔
// 就只能靠截图比色，那既不稳也说不清到底是哪一步没生效。
let lastAppliedTitleBarOverlay = null;

function applyHubTitleBarOverlay(colors = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  // 原生标题栏模式下没有 overlay 可改，调了会抛。
  if (mainWindow._hubNativeTitleBar) return null;
  // 标题栏 overlay 只有 Windows 有；macOS / Linux 或没有该 API 的窗口直接跳过，
  // 避免每次换肤都进 setTitleBarOverlay 抛错并刷 warning。
  if (process.platform !== 'win32' || typeof mainWindow.setTitleBarOverlay !== 'function') return null;
  const next = {
    color: normalizeOverlayColor(colors.color, HUB_TITLE_BAR_OVERLAY_DEFAULT.color),
    symbolColor: normalizeOverlayColor(colors.symbolColor, HUB_TITLE_BAR_OVERLAY_DEFAULT.symbolColor),
    height: HUB_TITLE_BAR_OVERLAY_DEFAULT.height,
  };
  try {
    mainWindow.setTitleBarOverlay(next);
    lastAppliedTitleBarOverlay = next;
    return next;
  } catch (error) {
    // 非 Windows 平台、或窗口已经在销毁流程里 —— 换个颜色而已，不值得让它冒泡。
    console.warn('[titlebar] setTitleBarOverlay failed:', error && error.message);
    return null;
  }
}

// 窗口的真实形态。E2E 专用：页面里问不出「我上面有没有一条系统标题栏」，
// 只有主进程知道。
ipcMain.handle('debug:window-shape', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  return {
    title: mainWindow.getTitle(),
    nativeTitleBar: !!mainWindow._hubNativeTitleBar,
    maximized: mainWindow.isMaximized(),
    overlay: lastAppliedTitleBarOverlay,
  };
});

ipcMain.on('hub:titlebar-overlay', (_event, colors) => {
  applyHubTitleBarOverlay(colors || {});
});

// 双击工具栏空白处最大化 / 还原。原生标题栏本来就有这个行为，隐掉它之后必须
// 自己补 —— 少了这一下，用户会觉得顶部这条栏「是个假标题栏」。
ipcMain.handle('hub:toggle-maximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  // 返回的是「这次做了哪个动作」，不是做完之后的状态：Windows 上
  // maximize() 是异步的，紧跟着读 isMaximized() 拿到的还是旧值，
  // 那个返回值会稳定地骗人。真状态由 maximize / unmaximize 事件推给渲染层。
  const action = mainWindow.isMaximized() ? 'unmaximize' : 'maximize';
  mainWindow[action]();
  return action;
});

// 由 Hub 拉起自己的所有路径（远程重启、重启并继续、增量更新脚本、完整安装包、任务栏「新 Hub」）都先经
// core/clean-launch-env.js：去掉会话标记和确认不该用的 CodeAgent 配置目录，工作目录明显异常时换成安装目录（2026-10-19）。
function hubLaunchTarget() {
  return {
    execPath: process.execPath, appRoot: __dirname, isPackaged: HUB_IS_PACKAGED,
    // 继承目录判定还没出来时现算（不读注册表：落在号池里照样去掉，其余不动）
    decide: env => require('./core/codeagent-config').decideInherited({ env, dataDir: getHubDataDir(), persisted: { user: null, system: null, error: '还没读' } }),
  };
}
function relaunchHubClean(options = {}) {
  // 清环境出任何错都不能影响 Hub 被拉起：退回原来的 app.relaunch（relaunchApp 内部对准备阶段也有同样的兜底）。
  try {
    return require('./core/clean-launch-env').relaunchApp(app, options, hubLaunchTarget(), { dataDir: getHubDataDir() });
  } catch (error) {
    console.warn('[launch-env] 干净再启动失败，按原环境再启动：' + (error && error.message));
    app.relaunch(options && Object.keys(options).length ? options : undefined);
    return { removed: [], cwd: null, fallback: true, error: String(error && error.message || error) };
  }
}
function prepareHubLaunchClean() {
  return require('./core/clean-launch-env').prepareHubLaunch(hubLaunchTarget());
}

ipcMain.handle('hub:new-instance', () => launchHubInstance({
  appRoot: __dirname,
  execPath: isIsolatedHub() || HUB_IS_PACKAGED ? process.execPath : resolveHubLaunchExePath({
    execPath: process.execPath,
    icoPath: path.join(__dirname, 'claude-wx.ico'),
    productVersion: require('./package.json').version,
  }),
  isPackaged: HUB_IS_PACKAGED,
  env: prepareHubLaunchClean().env,
}));

// 端到端测试读主进程的启动环境（只在隔离实例里有）：启动自检清掉了什么、当前工作目录、指定变量的值。
if (isIsolatedHub()) {
  ipcMain.handle('debug:launch-env', async (_event, names = []) => {
    const launchEnv = require('./core/clean-launch-env');
    const report = launchEnv.startupReport();
    const pickEnv = {};
    for (const n of Array.isArray(names) ? names : []) pickEnv[n] = process.env[n] === undefined ? null : process.env[n];
    const strip = r => (r ? { removed: r.removed.map(x => x.name), initialCwd: r.initialCwd, cwdChanged: r.cwdChanged, configDir: r.configDir } : null);
    return { pid: process.pid, cwd: process.cwd(), startup: strip(report), env: pickEnv };
  });
}

let hangStackOptIn = null;
function createWindow() {
  // Load the icon as a NativeImage so we can pass it to BrowserWindow AND
  // re-apply via setIcon — on Windows the constructor `icon` alone sometimes
  // misses the taskbar; the explicit setIcon nails it.
  const iconPath = path.join(__dirname, 'claude-wx.ico');
  const winIcon = getHubWindowIcon();

  // 标题动态读 package.json 版本号，避免硬编码漂移（card-redesign 0.2.0 起）
  const _pkgVersion = (() => {
    try { return require('./package.json').version || ''; } catch { return ''; }
  })();
  // 2026-05-03 maintainer：标题带 PID，方便桌面同时存在多个 Hub 窗口（生产+测试）时
  //   一眼区分哪个对应哪个 PID — 调试时不再需要 Get-Process 反查。
  // 社区版标题同时写出社区版本与所基于的上游版本，用户报问题时一眼可见。
  // 产品名和版本标注随发行目标（公司版的名字与标注见 target.json）。
  const { upstreamVersion: _upstreamVersion, productName: _productName, editionBadge: _editionBadge } = require('./core/distribution');
  const _hubTitle = `${process.platform === 'darwin' ? macAppName() : _productName}${_editionBadge ? ' ' + _editionBadge : ''} v${_pkgVersion}${_upstreamVersion ? `（上游 ${_upstreamVersion}）` : ''}：PID ${process.pid}`;
  // T6 冷杉 v2：隐藏原生标题栏，让渲染层那条 44px 工具栏直接顶到窗口顶边。
  // 三个系统窗口按钮仍由 Windows 自己画（titleBarOverlay），所以最大化 / 还原 /
  // 关闭的行为、Snap Layouts、右键系统菜单全部保持原生，不需要 Hub 自己复刻一套。
  //
  // 逃生口：CLAUDE_HUB_NATIVE_TITLEBAR=1 时整段跳过，回到原生标题栏。
  // 无边框窗口出问题（远程桌面、某些 Windows 版本、辅助工具）时，用户还有一条
  // 不改代码就能开回去的路 —— Hub 是每天要用的工具，不能只有一种能开的形态。
  const nativeTitleBar = process.env.CLAUDE_HUB_NATIVE_TITLEBAR === '1';
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: _hubTitle,
    backgroundColor: '#0d1117',
    icon: winIcon,
    show: false,
    autoHideMenuBar: true,
    ...(nativeTitleBar ? {} : {
      titleBarStyle: 'hidden',
      titleBarOverlay: { ...HUB_TITLE_BAR_OVERLAY_DEFAULT },
    }),
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webviewTag: true,
      // 关闭了显卡加速（兼容渲染）时告诉界面进程：终端改用 DOM 渲染（见 renderer loadGpuRenderer）。
      additionalArguments: process.__hubGpuDisabledReason ? ['--ai-hub-gpu-disabled'] : [],
    },
  });
  mainWindow._hubNativeTitleBar = nativeTitleBar;
  let windowEventLog = null;
  try {
    const keepRendering = require('./core/window-keep-rendering.js');
    windowEventLog = keepRendering.installWindowKeepRendering(mainWindow, {
      app, ipcMain, dataDir: getHubDataDir(),
      enabled: keepRendering.shouldKeepRendering({ community: require('./core/distribution').community }),
    })?.log || null;
  } catch (error) { console.warn('[window] keep-rendering setup failed:', error && error.message); }
  // 只在检测到窗口缩放和所在显示器不一致时做一次 setBounds / 重新最大化，正常启动只读不改。
  // 测试窗口（屏幕外的后台窗口、隐藏窗口）不装；隔离实例设 CLAUDE_HUB_E2E_SCALE_GUARD=1 才装，
  // CLAUDE_HUB_E2E_SCALE_PROBE 可覆盖读数来模拟不一致。
  try {
    const e2eScaleGuard = isIsolatedHub() && process.env.CLAUDE_HUB_E2E_SCALE_GUARD === '1';
    if (e2eScaleGuard || (!mainWindow.__hubBackgroundE2E && !keepIsolatedE2EWindowHidden())) {
      let probeOverride = null;
      if (e2eScaleGuard && process.env.CLAUDE_HUB_E2E_SCALE_PROBE) {
        try { probeOverride = JSON.parse(process.env.CLAUDE_HUB_E2E_SCALE_PROBE); } catch { probeOverride = null; }
      }
      require('./core/window-scale-guard.js').installWindowScaleGuard(mainWindow, {
        screen, powerMonitor, probeOverride,
        log: windowEventLog || ((event, detail) => console.warn('[window]', event, JSON.stringify(detail))),
      });
    }
  } catch (error) { console.warn('[window] scale guard setup failed:', error && error.message); }
  // 卡住时记下界面正在跑的代码和内存（见该模块注释）。
  try {
    const win = mainWindow;
    require('./core/renderer-crash-recovery.js').installRendererCrashRecovery(win, {
      app, ipcMain,
      log: windowEventLog || ((event, detail) => console.warn('[window]', event, JSON.stringify(detail))),
      reload: ({ reason }) => { hangStackOptIn?.arm(); return win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { recovered: String(reason || 'crashed') } }); },
      hangStacks: !!hangStackOptIn,
      // 卡死自救的秒数：AI_HUB_STALL_RESCUE_SEC=0 关掉，其余数字按秒改。
      ...(String(process.env.AI_HUB_STALL_RESCUE_SEC || '').trim() !== '' && Number.isFinite(Number(process.env.AI_HUB_STALL_RESCUE_SEC))
        ? { rescueStallMs: Math.max(0, Number(process.env.AI_HUB_STALL_RESCUE_SEC)) * 1000 } : {}),
    });
  } catch (error) { console.warn('[window] crash recovery setup failed:', error && error.message); }
  // 主进程卡死看门狗（2026-12-07）：卡满 6 秒起记 main-hang-*（不设 2 分钟上限），卡着的时候自动采主线程剖面（见模块注释）。
  try {
    global.__mainHangWatchdog ||= require('./core/main-hang-watchdog.js').startMainHangWatchdog({ dataDir: getHubDataDir(),
      log: windowEventLog || ((event, detail) => console.warn('[window]', event, JSON.stringify(detail))) });
  } catch (error) { console.warn('[window] main hang watchdog setup failed:', error && error.message); }
  // 卡顿自动采样（2026-11-30）：前台使用时界面或主进程持续忙，就采一段剖面写进 diagnostics/perf（见模块注释）。
  try {
    require('./core/perf-sampler.js').installPerfSampler(mainWindow, { app, dataDir: getHubDataDir(),
      log: windowEventLog || ((event, detail) => console.warn('[window]', event, JSON.stringify(detail))) });
  } catch (error) { console.warn('[window] perf sampler setup failed:', error && error.message); }
  // 会话占用核对要同步查进程启动时间：启动 15 秒后在后台先把常驻 PowerShell 热起来，第一次核对就不用等它冷启动
  // （core/process-birth-helper.js；原来每次同步新拉一个 powershell，忙时卡主进程 4–5 秒）。
  setTimeout(() => { try { void require('./core/process-birth-helper').warmAsync(); } catch {} }, 15_000).unref?.();
  // 打开或唤醒会话前要先等它热起来（冷的那一次忙时几秒）：等待期间告诉界面「正在核对会话占用…」，不让唤醒页看起来没反应。
  if (!global.__birthProbeStatusBound) try {
    global.__birthProbeStatusBound = true;
    const birthEvents = require('./core/process-birth-helper').events;
    birthEvents.on('warming', () => sendToRenderer('birth-probe-status', { warming: true }));
    birthEvents.on('warm', e => sendToRenderer('birth-probe-status', { warming: false, ok: e.ok, ms: e.ms }));
  } catch {}
  require('./main/ipc/preview-immersive-handlers.js').bindPreviewImmersiveWindow(mainWindow);
  // 工具栏要知道窗口是不是最大化：Windows 最大化一个隐藏标题栏的窗口时，
  // 窗口会比屏幕大出一圈边框，顶部那几像素会被切掉。渲染层拿这个状态决定
  // 要不要补那一圈，而不是靠猜。
  const emitWindowState = () => {
    sendToRenderer('hub:window-state', {
      maximized: !mainWindow.isMaximized ? false : mainWindow.isMaximized(),
      fullScreen: !mainWindow.isFullScreen ? false : mainWindow.isFullScreen(),
      nativeTitleBar,
      version: _pkgVersion,
      pid: process.pid,
    });
  };
  mainWindow.on('maximize', emitWindowState);
  mainWindow.on('unmaximize', emitWindowState);
  mainWindow.on('enter-full-screen', emitWindowState);
  mainWindow.on('leave-full-screen', emitWindowState);
  mainWindow.webContents.on('did-finish-load', emitWindowState);
  if (!desktopNotificationController) {
    desktopNotificationController = createDesktopNotificationController({
      BrowserWindow,
      screen,
      ipcMain,
      htmlPath: path.join(__dirname, 'renderer', 'desktop-notification.html'),
      preloadPath: path.join(__dirname, 'renderer', 'desktop-notification-preload.js'),
      getMainWindow: () => mainWindow,
      focusPrimaryWindow,
      sendToRenderer,
      canShow: () => !keepIsolatedE2EWindowHidden()
        || process.env.CLAUDE_HUB_E2E_SHOW_NOTIFICATION === '1',
      route: payload => hubPetController?.routeDesktopNotice?.(payload) === true,
      logger: console,
    });
  }
  if (!hubPetController) {
    try {
      const petDistribution = require('./core/distribution');
      hubPetController = createHubPetController({
        BrowserWindow, BaseWindow, screen, ipcMain, Menu, powerMonitor, app,
        htmlPath: path.join(__dirname, 'renderer', 'hub-pet', 'pet.html'),
        preloadPath: path.join(__dirname, 'renderer', 'hub-pet', 'pet-preload.js'),
        assetsDir: path.join(__dirname, 'renderer', 'assets', 'hub-pet'),
        dataDir: getHubDataDir(),
        company: petDistribution.target === 'company',
        available: petDistribution.featureEnabled('hubPet'),
        getMainWindow: () => mainWindow,
        focusPrimaryWindow,
        sendToRenderer,
        noticeBus: require('./core/company-assistant/notice-bus').noticeBus(),
        // 等级联动（2026-11-14 迁入）：桌宠身上的等级与特效来自「个人」页；摸桌宠记一次亲密度。
        getProfile: () => profileController?.brief() || null,
        onPetted: () => { try { profileController?.notePet(); } catch { /* 个人页没启动 */ } },
        isAssistantBusy: () => {
          for (const s of sessionManager.sessions.values()) {
            if (s && s.agentTurnActive && HUB_PET_ASSISTANT_PURPOSES.has(s.info && s.info.purpose)) return true;
          }
          return false;
        },
        // 桌宠联动：正在跑的会话数（助理自己的会话另算）。
        getSessionActivity: () => {
          let running = 0;
          for (const s of sessionManager.sessions.values()) {
            const info = (s && s.info) || {};
            if (s && s.agentTurnActive && !HUB_PET_ASSISTANT_PURPOSES.has(info.purpose) && !info.hiddenFromSidebar && !info.meetingId) running += 1;
          }
          return { running };
        },
        ...(petDistribution.target === 'company' ? {} : {
          assistantActions: require('./core/hub-pet/state').HOME_ACTIONS,
          askAssistant: text => {
            if (!assistantService) throw new Error('这个版本没有助理');
            return assistantService.ask({ text });
          },
          getPages: () => ({ assistant: !!assistantService, rooms: null, weekly: false }),
        }),
        // 硬盘快满时桌宠提醒：系统盘、Hub 数据所在的盘、干活的盘（临时目录所在盘）。
        diskRoots: () => { const dw = require('./core/hub-pet/disk-watch'); return [path.parse(process.env.SystemRoot || process.cwd()).root, dw.driveRoot(getHubDataDir()), dw.driveRoot(require('os').tmpdir())]; },
        canShow: () => !keepIsolatedE2EWindowHidden() || process.env.CLAUDE_HUB_E2E_SHOW_PET === '1',
        debug: isIsolatedHub(),
        logger: console,
        // 在线下载形象走 Electron 的网络栈（跟系统代理）；隔离测试用 AI_HUB_PET_SOURCES 指向本地源。
        fetchImpl: (...args) => net.fetch(...args),
        roleSources: process.env.AI_HUB_PET_SOURCES ? JSON.parse(process.env.AI_HUB_PET_SOURCES) : null,
      });
    } catch (error) { console.warn('[hub-pet] setup failed:', error && error.message); }
  }
  if (hubPetController) {
    // 桌宠跟着主窗口走：主窗口加载完才出现；主窗口关掉时先收起桌宠，
    // 否则这个小窗会让 Electron 等不到 window-all-closed、Hub 退不干净。
    mainWindow.webContents.once('did-finish-load', () => { try { hubPetController?.start(); } catch (error) { console.warn('[hub-pet] start failed:', error && error.message); } });
    mainWindow.once('closed', () => { try { hubPetController?.stop(); } catch (_) {} });
  }
  // index.html 的 <title>AI Hub Community</title> 在页面加载完成后会触发 page-title-updated 覆盖
  // BrowserWindow.title — preventDefault 阻止覆盖，保留带 PID 的标题
  mainWindow.on('page-title-updated', (e) => { e.preventDefault(); });

  if (process.platform === 'darwin') {
    // mac 的窗口没有独立图标；源码模式下给 Dock 换上 Hub 图标（打包版由 .icns 提供）。
    applyMacDockIcon();
  } else if (!winIcon.isEmpty()) {
    mainWindow.setIcon(winIcon);
    // Windows can drop the source-mode HICON after the taskbar identity is
    // rebuilt (shortcut repair, Explorer refresh, multi-window regrouping).
    // These two cover the "window was hidden and came back" case; the
    // always-visible case is handled by the watchdog tick (see
    // reassertHubWindowIcon above).
    mainWindow.on('show', reassertHubWindowIcon);
    mainWindow.on('restore', reassertHubWindowIcon);
    mainWindow.on('focus', reassertHubWindowIcon);
  } else {
    console.warn('[icon] failed to load', iconPath);
  }

  let hasShown = false;
  const showMainWindow = () => {
    if (hasShown || !mainWindow || mainWindow.isDestroyed()) return;
    hasShown = true;
    if (keepIsolatedE2EWindowHidden()) {
      traceStartup('main window kept hidden for isolated E2E');
      return;
    }
    mainWindow.maximize();
    mainWindow.show();
  };
  ipcMain.once('renderer-sidebar-ready', showMainWindow);
  mainWindow.webContents.once('did-finish-load', showMainWindow);
  mainWindow.webContents.on('did-finish-load', () => {
    traceStartup('did-finish-load');
    sendToRenderer('hook-status', { up: hookPort !== null, port: hookPort });
    if (hubRestart.bootToken && !global.__loopResumeScanned) {
      global.__loopResumeScanned = true;
      // Keep the scanner available for future user-created workflows, while
      // admitting only groups restored by this restart or opened by the user.
      global.__devFileEngine?.start({onlyIds:[]});
    }
    // Phase 2b：boot 后由 main 循环引擎扫描未完成循环并自动续跑（main 驱动 + 自动 wake 成员）。once 守卫 + 延迟(等 session 恢复) + try，绝不影响启动。
    if (!global.__loopResumeScanned && !hubRestart.bootToken) {
      global.__loopResumeScanned = true;
      setTimeout(() => {
        if (hubRestart.isRestarting()) return;
        try { if (global.__loopEngine) global.__loopEngine.resumePending(); }
        catch (e) { console.warn('[loop] boot resume failed:', e && e.message); }
        global.__devFileEngine?.start();
      }, 8000);
    }
    // 自动续跑：上个 Hub 进程留下的后台任务快照（core/auto-resume/controller.js bootScan）。
    // 重启续作（bootToken）先恢复会话，等它做完再扫，免得同一个会话被两边同时恢复。
    if (!global.__autoResumeBootScanned) {
      global.__autoResumeBootScanned = true;
      let waited = 0;
      const scan = () => {
        if (hubRestart.isRestarting() || !autoResume) return;
        const phase = hubRestart.bootToken ? hubRestart.service?.plan?.phase : 'done';
        if (!['done', 'failed'].includes(phase) && waited < 300_000) { waited += 5000; setTimeout(scan, 5000); return; }
        try { const n = autoResume.bootScan(); if (n) console.log(`[auto-resume] boot: ${n} 个会话待判定续跑`); }
        catch (error) { console.warn('[auto-resume] boot scan failed:', error && error.message); }
      };
      // 这些会话之后亲手打开时照旧给「续跑」按钮由他决定。
      setTimeout(() => {
        if (!autoResume || bootResumeGate.isOpen()) { scan(); return; }
        if (bootResumeGate.isCancelled()) { console.log('[auto-resume] boot: 用户选择不续跑'); return; }
        try { bootResumeGate.register('auto-resume', autoResume.bootCandidates()); } catch (error) { console.warn('[auto-resume] boot preview failed:', error && error.message); }
        bootResumeGate.wait().then(ok => { if (ok) scan(); else console.log('[auto-resume] boot: 用户选择不续跑'); });
      }, 10_000);
    }
    if (!global.__groupChatRecoveryScanned && !hubRestart.bootToken) {
      global.__groupChatRecoveryScanned = true;
      setTimeout(() => {
        if (hubRestart.isRestarting()) return;
        Promise.resolve(groupChatDispatcher && groupChatDispatcher.recoverPendingAttempts())
          .then((summary) => {
            if (summary && summary.checked) console.log('[groupchat] boot attempt recovery:', summary);
          })
          .catch((error) => console.warn('[groupchat] boot attempt recovery failed:', error && error.message));
      }, 2000);
    }
  });
  setTimeout(showMainWindow, 4000);

  // 主 webContents 导航防护（2026-05-17 maintainer，2026-07-31 收紧）：renderer 若误把链接
  //   交给浏览器默认导航，会让主 webContents 整个跳走、Hub shell 和操作按钮一起消失。
  //   旧逻辑放行了所有 file://，所以本地 HTML 正好能绕过保护。主窗口现在只允许加载
  //   自己的 renderer/index.html；其他本地文件重新投递给 Hub preview webview。
  //   webview 内部导航走 guest webContents，不受这里影响。
  const hubShellPath = path.resolve(path.join(__dirname, 'renderer', 'index.html'));
  const isHubShellUrl = (urlStr) => {
    try {
      const u = new URL(urlStr);
      return u.protocol === 'file:'
        && path.resolve(fileURLToPath(u)).toLowerCase() === hubShellPath.toLowerCase();
    } catch { return false; }
  };
  const routeBlockedMainNavigation = (urlStr) => {
    try {
      const u = new URL(urlStr);
      if (u.protocol === 'file:') {
        const targetPath = fileURLToPath(u);
        console.warn('[nav-guard] block local file from main webContents -> preview', targetPath);
        sendToRenderer('preview-local-file', targetPath);
        return;
      }
      if (u.protocol === 'about:' || u.protocol === 'chrome:' || u.protocol === 'devtools:') {
        console.warn('[nav-guard] block internal protocol from main webContents:', urlStr);
        return;
      }
    } catch {}
    console.log('[nav-guard] block main webContents navigate to', urlStr, '→ openExternal');
    shell.openExternal(urlStr).catch((e) => console.warn('[nav-guard] openExternal failed:', e && e.message));
  };
  const interceptNavigate = (event, urlStr) => {
    if (isHubShellUrl(urlStr)) return;
    event.preventDefault();
    routeBlockedMainNavigation(urlStr);
  };
  mainWindow.webContents.on('will-navigate', interceptNavigate);
  mainWindow.webContents.on('will-redirect', interceptNavigate);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    routeBlockedMainNavigation(url);
    return { action: 'deny' };
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('close', (event) => {
    if (shutdownDrainState === 'drained' || shutdownDrainState === 'finalizing') return;
    // Closing the window releases its sessions; no invisible owner remains.
    event.preventDefault();
    void beginGracefulHubShutdown('window-close-requested');
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

var devWorkbench;
var meetingMemberTitleSync;
function sendToRenderer(channel, data) {
  if (meetingMemberTitleSync) data = meetingMemberTitleSync.onEvent(channel, data);
  if (devWorkbench) {
    try { devWorkbench.handleEvent(channel, data); }
    catch (error) { console.warn('[dev-workbench] event failed:', error.message); }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

function syncSessionRuntimeModel(sessionId, model) {
  if (!sessionId || !model || typeof model.id !== 'string' || !model.id.trim()) return false;
  const session = sessionManager.getSession(sessionId);
  if (!session) return false;
  if (!acceptsScreenModelObservation(session)) return false;
  // DeepSeek on Claude Code：状态栏报的是接入方式下的真实模型名，Hub 记显示用的 id。
  if (String(session.kind || '').replace(/-resume$/, '') === 'deepseek-claude') {
    const profile = require('./core/deepseek-claude-profile');
    if (!profile.isKnownModel(model.id)) return false;
    const id = profile.normalizeModel(model.id);
    model = { id, displayName: profile.displayName(id, session.deepseekActiveRoute || session.deepseekRoute) };
  }
  const currentId = session.currentModel && session.currentModel.id;
  if (currentId === model.id) return false;
  sessionManager.updateSessionMeta(sessionId, {
    currentModel: {
      id: model.id.trim(),
      displayName: String(model.displayName || model.id).trim().slice(0, 120),
    },
  });
  return true;
}

let groupChatDispatcher = null;
let sessionAutoSuspendScheduler = null;
let glassesKeepAlive = null;
let agentLeagueBridge = null;
let studyBridge = null;
const meetingTerminalActivitySentAt = new Map();
const terminalOutputBatcher = new TerminalOutputBatcher({
  emit: ({ sessionId, data, seq }) => {
    if (LT.enabled) LT.trace('main-terminal-data', { sid: sessionId, len: data.length, text: LT.plain(data).slice(0, 160) });
    sendToRenderer('terminal-data', { sessionId, data, seq });
  },
});

sessionManager.onData = (sessionId, data, seq) => {
  // 未聚焦的群聊成员**降频转发，不再丢弃**。旧实现直接 return，让 xterm 在未聚焦
  // 期间收不到任何数据，切过去只能靠回灌一段截断的 ANSI 流重建画面 —— 对 alt-screen
  // TUI 来说基本只剩最后一屏，用户表现为"滚不上去 / 渲染卡住"。
  // 详见 main/terminal-output-policy.js 顶部。
  const delay = getTerminalBatchDelay(sessionManager, sessionId);
  if (isBackgroundMember(sessionManager, sessionId)) {
    // 房间列表的轻量活动指示仍然限流，2 次/秒足够，不受输出节奏影响。
    const now = Date.now();
    if (now - (meetingTerminalActivitySentAt.get(sessionId) || 0) >= 500) {
      meetingTerminalActivitySentAt.set(sessionId, now);
      sendToRenderer('meeting-terminal-activity', { sessionId });
    }
  }
  terminalOutputBatcher.push(sessionId, data, seq, delay);
};

let channelAttention = null;
sessionManager.onSessionClosed = (sessionId, meetingId, exitInfo) => {
  try { channelAttention?.forget(sessionId); } catch {}
  // 自动续跑：用户亲手关掉的会话不再续；CLI 自己退出（崩溃）的保留快照，等它被重开时再判。
  if (exitInfo?.requested) { try { autoResume?.onClosed(sessionId); } catch {} }
  codexAccountSwitch.forget(sessionId);
  claudeAccountSwitch.forget(sessionId);
  agyAccountRecovery.forget(sessionId);
  claudeQuotaPrecompact?.forget(sessionId);
  notePenaltyClosed(sessionId, exitInfo);
  const isWorkspaceMigration = workspaceMigrationSessionIds.has(sessionId);
  completionNotifier.noteSessionClosed({ sessionId });
  terminalOutputBatcher.flush(sessionId);
  meetingTerminalActivitySentAt.delete(sessionId);
  if (!isWorkspaceMigration) groupChatDispatcher?.markProcessExitForSession(sessionId, exitInfo);
  sessionManager.emit('session-exited', { sessionId, meetingId, exitInfo: exitInfo || null });

  try { transcriptTap.unregisterSession(sessionId); } catch {}
  // 会话真的关掉了，等待不该留在盘上等一个再也不会回来的席位。
  // 休眠走 onSessionSuspended，不经过这里，所以休眠会话的等待会保留。
  if (!isWorkspaceMigration) { try { claudeQuotaResume.forget(sessionId); } catch {} }
  // 群聊 cli-ready monotonic guard 清理（独立模块，详见 core/group-chat-cli-ready-detector.js）
  try { cliReadyDetector.cleanup(sessionId); } catch {}
  // 渲染层要靠 requested 分辨“用户删/重启/迁移”和“CLI 自己崩了”；
  // 后者不该把会话连同输入框一起抹掉，而要留一张断开卡片 + 重连入口。
  sendToRenderer('session-closed', {
    sessionId,
    exitInfo: exitInfo || null,
    requested: isWorkspaceMigration || !!(exitInfo && exitInfo.requested),
  });
  if (meetingId && !isWorkspaceMigration) {
    const updated = meetingManager.removeSubSession(meetingId, sessionId);
    if (updated) sendToRenderer('meeting-updated', { meeting: updated });
  }
};

sessionManager.onSessionSuspended = (sessionId, meetingId, session, exitInfo) => {
  if (glassesKeepAlive && sessionId === glassesKeepAlive.id) { try { glassesKeepAlive.noteSuspended(session?.suspendReason || null); } catch {} }
  try { autoResume?.onSuspended(sessionId, session?.suspendReason || null); } catch {}
  // 派活失败降权：组队成员进程自己退出也算一次「启动即退出」候选；Hub 主动休眠只清记录不记失败（2026-11-29）。
  if (exitInfo?.unexpectedExit) notePenaltyClosed(sessionId, exitInfo); else penaltySessions.delete(sessionId);
  if (session?.suspendReason !== 'account-switch' || !codexAccountSwitch.isSwitching(sessionId)) codexAccountSwitch.forget(sessionId);
  if (session?.suspendReason !== 'account-switch' || !claudeAccountSwitch.isSwitching(sessionId)) claudeAccountSwitch.forget(sessionId);
  claudeQuotaPrecompact?.forget(sessionId);
  completionNotifier.noteSessionClosed({ sessionId });
  terminalOutputBatcher.flush(sessionId);
  meetingTerminalActivitySentAt.delete(sessionId);
  if (session?.suspendReason !== 'account-switch') {
    groupChatDispatcher?.markProcessExitForSession(sessionId, { ...(exitInfo || {}), suspended: true });
    sessionManager.emit('session-exited', {
    sessionId,
    meetingId,
    exitInfo: { ...(exitInfo || {}), suspended: true },
    });
  }
  try { transcriptTap.unregisterSession(sessionId); } catch {}
  try { cliReadyDetector.cleanup(sessionId); } catch {}
  // Keep meeting membership and persisted metadata intact. The renderer turns
  // the existing card into a dormant entry that the normal resume path wakes.
  sendToRenderer('session-suspended', { sessionId, session });
};

// Register a freshly-spawned session with the transcript tap so the appropriate
// backend starts watching its CLI-native transcript file. DeepSeek normally
// routes to Codex; transcriptKind keeps pre-migration Claude sessions resumable.
function registerSessionForTap(session) {
  sessionUsageService.bind(session);
  if (['codex-app-server','acp','agy-acp','claude-stream-json'].includes(session?.runtimeBackend)) return;
  if (!session || !session.id) return;
  try {
    transcriptTap.registerSession(session.id, session.transcriptKind || session.kind, {
      cwd: session.cwd,
      transcriptPath: session.transcriptPath || undefined,
      sessionsRoot: session.codexSessionsRoot || undefined,
      codexSid: session.codexSid || undefined,
      kimiSid: session.kimiSid || undefined,
      geminiChatId: session.geminiChatId || undefined,
      geminiProjectHash: session.geminiProjectHash || undefined,
      antigravityEventsFile: /^gemini(?:-resume)?$/.test(session.kind) ? require('./core/antigravity-config').eventsFile(getHubDataDir(),session.id) : undefined,
      sessionDir: session.kimiSessionDir || undefined,
      registeredAt: session.createdAt || Date.now(),
      allowMtimeFallback: !!session.codexAllowMtimeFallback,
      requirePromptMatch: !!session.meetingId,
    });
    if (session.meetingId && session.codexSwitchStatus?.status !== 'switching'
        && groupChatDispatcher && typeof groupChatDispatcher.recoverSession === 'function') {
      const timer = setTimeout(() => {
        groupChatDispatcher.recoverSession(session.id).catch((error) => {
          console.warn('[groupchat] resumed-session recovery failed:', error && error.message);
        });
      }, 1200);
      timer.unref?.();
    }
  }
  catch (e) {
    // silent-failure-hunter L2（2026-05-04 maintainer）：注册失败 → watcher 收不到 turn-complete L1
    //   信号 → 群聊等到 180s 软提醒才感知该家"卡住"。日志方便定位根因。
    console.warn('[tap] registerSession failed for', session.id.slice(0, 8), session.kind, ':', e && e.message);
  }
}

const { isPtyCodexSession, createCodexPtyHookHandler } = require('./main/codex-pty-hook.js');
// 函数声明会提升；handler 在第一次 hook 到达时才创建，届时依赖都已就绪。
let _codexPtyHookHandler = null;
function handleCodexPtyHook(session, event, parsed) {
  if (!_codexPtyHookHandler) {
    _codexPtyHookHandler = createCodexPtyHookHandler({
      sessionManager, transcriptTap, sendToRenderer, maybeAutoTitleSessionFromPrompt, readCodexRolloutMeta,
      isCodexTopLevelRolloutMeta: require('./core/codex-transcript-parser.js').isCodexTopLevelRolloutMeta,
    });
  }
  return _codexPtyHookHandler(session, event, parsed);
}

function codeAgentIdentityRejection(hubSessionId, current, fields) {
  if (!isCodeAgentKind(current?.kind)) return null;
  const identity = require('./core/codeagent-fork-identity');
  const sourceId = identity.forkSourceIdentity({ ...current,
    codeagentForkSourceSessionId: current.codeagentForkSourceSessionId
      || sessionManager.openLeases?.get(hubSessionId)?.forkSource }, {
    getSession: id => sessionManager.getSession(id),
    loadSessionFile: id => require('./core/session-store').loadSessionFile(id, { strict: true }),
  });
  return identity.identityRejection(fields, sourceId);
}

function updateSessionTranscriptBinding(hubSessionId, fields = {}) {
  if (!hubSessionId) return null;
  const next = {};
  if (fields.ccSessionId) next.ccSessionId = fields.ccSessionId;
  if (fields.transcriptPath) next.transcriptPath = fields.transcriptPath;
  if (Object.keys(next).length === 0) return null;
  const current = sessionManager.getSession(hubSessionId);
  if (!current) return null;
  const identityRejected = codeAgentIdentityRejection(hubSessionId, current, {
    ccSessionId: fields.ccSessionId || current.ccSessionId,
    transcriptPath: fields.transcriptPath,
  });
  if (identityRejected) {
    console.warn(`[codeagent binding] ignored ${identityRejected} for ${String(hubSessionId).slice(0, 8)}`);
    return null;
  }
  // 首次绑定和 pending 的消费同一次提交；租约拒绝时不能遗留半个身份。
  if (isCodeAgentKind(current.kind) && fields.codeagentIdentityPending === false) next.codeagentIdentityPending = false;
  // 子进程劫持防护：在会话里再跑一个 `claude`（跑测试、批处理、脚本探针）时，
  // 子进程会继承 CLAUDE_HUB_SESSION_ID，它的 Stop hook 会把本卡片重绑到子进程的
  // transcript 上；子进程目录一旦被清理，卡片视图就 ENOENT 打不开。
  // hook 上报的 cwd 与会话 cwd 不一致时一律不重绑（卡片仍可用 ccSessionId 回退查找）。
  // 短名与长名写法（C:\Users\X0012~1 与 C:\Users\x00123456）是同一目录，不算嵌套 CLI。
  if (fields.cwd && current.cwd && normalizeWorkspaceKey(fields.cwd) !== normalizeWorkspaceKey(current.cwd)
      && !sameWorkDir(fields.cwd, current.cwd)) {
    console.warn('[hook] ignored transcript rebind from a nested CLI:',
      `session=${String(hubSessionId).slice(0, 8)} reported=${fields.cwd} expected=${current.cwd}`);
    return null;
  }
  const changed = Object.keys(next).some(k => current[k] !== next[k]);
  if (!changed) return current;
  const updated = sessionManager.updateSessionMeta(hubSessionId, next);
  if (updated) {
    sendToRenderer('session-updated', { session: updated });
    sendToRenderer('session-meta-updated', { hubSessionId, ...next });
  }
  return updated || null;
}

const { addMeetingSubInternal } = registerMeetingCreateIpc(ipcMain, {
  ensureLaunchAuth:async(kind,opts)=>{await launchAuth.ensure(kind,opts);await ensureCodexAccountNamespace(kind,opts);},
  fs,
  getOrchestrationService: () => global.__orchestrationService || null,
  getHookPort: () => hookPort,
  getHubDataDir,
  getMeetingWorkspaceDir,
  getSlotPromptName,
  groupchat,
  hookToken: HOOK_TOKEN,
  isClaudeFamily,
  isCodexBaseKind,
  isCodexSubagentRolloutPath,
  isIsolatedHub,
  kindLabels: KIND_LABELS,
  meetingManager,
  path,
  registerSessionForTap,
  scenes,
  sendToRenderer,
  sessionManager,
  slotIds: SLOT_IDS,
  workspaceService,
});

// 群聊分支（加入已有会话 / 从会话建群 / 整群分支）。必须排在 registerMeetingCreateIpc
// 之后：它复用那里的 addMeetingSubInternal，成员的 MCP 注入、槽位登记都长在那个函数里。
require('./main/ipc/groupchat-fork-handlers.js').registerGroupChatForkIpc(ipcMain, {
  addMeetingSubInternal,
  getHubDataDir,
  getImmersiveByMeeting: () => _immersiveByMeeting,
  getLastPersistedSessions: () => lastPersistedSessions,
  getPersistedSessions: () => lastPersistedSessions,
  groupchat,
  meetingManager,
  sendToRenderer,
  sessionManager,
  sessionStore,
  stateStore,
});

registerMeetingIpc(ipcMain, {
  deleteImmersiveByMeeting: (meetingId) => { delete _immersiveByMeeting[meetingId]; },
  getHubDataDir,
  getImmersiveByMeeting: () => _immersiveByMeeting,
  getLastPersistedSessions: () => lastPersistedSessions,
  getHubConfig,
  groupchat,
  meetingManager,
  scenes,
  sendToRenderer,
  sessionManager,
  sessionStore,
  slotIds: SLOT_IDS,
  stateStore,
});

// =====================================================================
// Group Chat Mode dispatch
// =====================================================================
groupChatDispatcher = createGroupChatDispatcher({
  recoverLaunchAuth:(session,failure)=>launchAuth.recover(session.kind,{...session,model:session.currentModel?.id},failure),
  cliReadyDetector,
  getHubDataDir,
  groupchat,
  isCodexBaseKind,
  kindLabels: KIND_LABELS,
  maybeAutoTitleMeetingFromPrompt,
  meetingManager,
  onGroupChatComplete: (event) => completionNotifier.handleGroupChatComplete(
    event,
    meetingManager.getMeeting(event && event.meetingId),
  ),
  sendToRenderer,
  sessionManager,
  transcriptTap,
});

registerGroupchatTurnIpc(ipcMain, {
  dispatchGroupChatTurn: (meetingId, args) => global.__devFileEngine
    ? global.__devFileEngine.userTurn(meetingId, args)
    : groupChatDispatcher.dispatchGroupChatTurn(meetingId, args),
  interruptGroupChatTurn: (meetingId, options) => groupChatDispatcher.interruptMeetingTurn(meetingId, {
    ...options, targetSids: global.__devFileEngine?.interruptSids(meetingId) || [],
  }),
  stopLoop: (meetingId, options) => global.__deliveryEngine?.stop(meetingId) || global.__devFileEngine?.stop(meetingId)
    || (global.__loopEngine ? global.__loopEngine.stopLoop(meetingId, options) : false),
});

// Phase 2b：main 进程循环引擎（崩溃续跑 + 成员 wake），复用 dispatcher。try 包裹，绝不影响启动。
// 仅测试启用的钩子（任务书 I 层）：隔离数据目录 + 显式 env 两个条件同时成立才加载，
// 否则一律是 null，生产走的还是真 dispatcher 和真 sessionManager。见模块头注释。
let __testHooks = null;
try {
  __testHooks = require('./main/groupchat/test-dispatch-stub.js').loadTestHooks({
    isIsolatedHub: require('./core/data-dir.js').isIsolatedHub,
    getHubDataDir, meetingManager, logger: console,
  });
  if (__testHooks) __testHooks.registerIpc(ipcMain);
} catch (e) { console.warn('[test-hooks] 加载失败（忽略）:', e && e.message); }

try {
  global.__loopEngine = require('./main/groupchat/loop-engine.js').createLoopEngine({
    getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    ...(__testHooks && __testHooks.stepTextWait ? { stepTextWait: __testHooks.stepTextWait } : {}),
    getOrchestrator: (meetingId) => groupchat.getOrchestrator(getHubDataDir(), meetingId),
    // 阶段交接文档落在 <Hub 数据目录>/task-docs/<meetingId>/；显式注入，隔离实例才隔得开。
    getHubDataDir,
    meetingManager,
    sessionManager: __testHooks ? __testHooks.wrapSessionManager(sessionManager) : sessionManager,
    sendToRenderer,
    // resumeSession is initialized later in this module; the closure is only
    // invoked after startup, when the provider-native resume handler exists.
    resumeSession: (meta) => resumeSession(meta),
    loadSessionMeta: (sid) => stateStore.isMarkedRemovedSession(sid) ? null : sessionStore.loadSessionFile(sid),
    // 循环报告写到产物根（AI_HUB_ARTIFACTS_ROOT，默认 ~/AI-Artifacts），不再落桌面。
    writeReport: (html) => require('./core/loop-report-file.js').writeLoopReport(html),
    logger: console,
  });
  require('./main/ipc/loop-handlers.js').registerLoopIpc(ipcMain, { loopEngine: global.__loopEngine, deliveryEngine:()=>global.__deliveryEngine });
} catch (e) { console.warn('[loop] engine init failed:', e && e.message); }

try {
  global.__deliveryEngine = require('./main/groupchat/delivery-engine').createDeliveryEngine({
    meetingManager, sessionManager, getHubDataDir,
    getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    ensureMemberReady: (meeting, memberId) => global.__loopEngine.ensureMemberReady(meeting, memberId),
    getMembers: meeting => groupChatDispatcher.groupMembersForMeeting(meeting, { includeDormant: true }),
    getAttemptEvidence: (id,attemptId,expected) => {
      const orch=groupchat.getOrchestrator(getHubDataDir(),id);
      const matches=attemptId ? [orch.getAttempt(attemptId)].filter(Boolean) : Object.values(orch.state.attempts || {}).filter(a=>
        a.memberId===expected.memberId && a.workflowRun?.runId===expected.runId && a.workflowRun?.stepIndex===expected.stepIndex && a.workflowRun?.attempt===expected.attempt);
      if(matches.length!==1)return null;
      const attempt=matches[0];return {attempt,sourceCompletedAt:orch.state.devChatHistory?.receipts?.[attempt.attemptId]?.sourceCompletedAt};
    },
    sendToRenderer,
    onStatus: id => global.__orchestrationService?.onDeliveryStatus(id),
  });
  global.__deliveryEngine.registerIpc(ipcMain);
  global.__deliveryEngine.startWatching();
} catch (error) { console.error('[delivery] initialization failed:', error); }

try {
  global.__devFileEngine = require('./main/groupchat/dev-file-engine').createDevFileEngine({
    meetingManager, sessionManager, getHubDataDir, getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    isWorkflowRunning: id => !!global.__loopEngine?.isRunning(id), deliveryEngine: global.__deliveryEngine,
    stopWorkflow: id => global.__loopEngine.stopLoop(id, {interrupt:false, reason:'workflow_disabled'}),
    getMembers: meeting => groupChatDispatcher.groupMembersForMeeting(meeting, { includeDormant: true }),
    ensureMemberReady: (meeting, memberId) => global.__loopEngine.ensureMemberReady(meeting, memberId),
    sendToRenderer, onChanged: (id) => devWorkbench?.changed?.(id), logger: console,
  });
  global.__devFileEngine.registerIpc(ipcMain, require('electron').shell);
} catch (error) { console.error('[dev-file] initialization failed:', error); }

try {
  devWorkbench = require('./main/groupchat/dev-workbench.js').createDevWorkbench({
    meetingManager, sessionManager, loopEngine: global.__loopEngine, fileEngine: global.__devFileEngine, deliveryEngine: global.__deliveryEngine, getHubDataDir, sendToRenderer, logger: console,
  });
  devWorkbench.registerIpc(ipcMain);
} catch (error) { console.error('[dev-workbench] initialization failed:', error.message); }

// 「进展」视图（2026-10-27）：读各会话自己维护的进展卡顶部白话块，推给会话行、进展条和左侧栏「进展」页。
let progressCards = null;
try {
  progressCards = require('./main/progress-card-service.js').createProgressCardService({
    getSessions: () => {
      const live = sessionManager.getAllSessions();
      const seen = new Set(live.map(s => s && s.id).filter(Boolean));
      let persisted = [];
      try { persisted = Array.isArray(lastPersistedSessions) ? lastPersistedSessions : []; } catch { persisted = []; }
      const dormant = [];
      for (const meta of persisted) {
        const id = meta && (meta.hubId || meta.id);
        if (!id || seen.has(id)) continue;
        try { if (sessionColdStore && sessionColdStore.isCold(id)) continue; } catch {}
        seen.add(id);
        dormant.push({ ...meta, id, status: 'idle', agentRuntime: 'pty', cliRuntime: { state: 'idle' }, nativeRuntime: null });
      }
      return dormant.length ? [...live, ...dormant] : live;
    },
    sendToRenderer, logger: console,
    // 只供端到端测试压低时限（真等 40 分钟不现实）；不设时用默认值。
    ...(Number(process.env.CLAUDE_HUB_PROGRESS_STALE_MS) > 0 ? { staleMs: Number(process.env.CLAUDE_HUB_PROGRESS_STALE_MS) } : {}),
    ...(Number(process.env.CLAUDE_HUB_PROGRESS_POLL_MS) > 0 ? { pollMs: Number(process.env.CLAUDE_HUB_PROGRESS_POLL_MS) } : {}),
  });
  progressCards.registerIpc(ipcMain);
  progressCards.start();
} catch (error) { console.error('[progress-cards] initialization failed:', error.message); }

// 子 Agent 进度一行字（2026-10-29）：只盯卡片视图正在看的会话，读子 Agent 记录，推「2 个子任务进行中 · 最近一步：…」。
try {
  require('./main/subagent-progress-service.js').createSubagentProgressService({
    getSession: id => sessionManager.getSession(id), sendToRenderer, logger: console,
  }).registerIpc(ipcMain);
} catch (error) { console.error('[subagent-progress] initialization failed:', error.message); }

const devChatHistory = require('./core/dev-chat-history').createHistoryService({
  getOrchestrator: id => groupchat.getOrchestrator(getHubDataDir(),id),
  onChanged: (meetingId,orch) => sendToRenderer('dev-workbench:progress',{meetingId,revision:orch.state.revision}),
});
function watchDevChatHistory(session, sourcePath) {
  if (['codex-app-server','acp','agy-acp','claude-stream-json'].includes(session?.runtimeBackend)) return;
  const meeting=session?.meetingId && meetingManager.getMeeting(session.meetingId);
  if(!require('./core/dev-file-workflow').enabled(meeting) && !require('./core/delivery-workflow').enabled(meeting))return;
  const orch=groupchat.getOrchestrator(getHubDataDir(),meeting.id);
  const paths=new Set([sourcePath || session.transcriptPath || transcriptTap.getCodexRolloutPath(session.id),
    ...Object.values(orch.state.devChatHistory?.receipts || {})
      .filter(r=>r.sid===session.id && r.sourcePath && !r.sourceCompletedAt).map(r=>r.sourcePath)]);
  for(const file of paths) {
    void devChatHistory.watch({sid:session.id,meetingId:meeting.id,kind:session.transcriptKind || session.kind,
      sourcePath:file,speaker:session.title || session.kind})
      .catch(error=>console.error('[dev-chat-history] watch failed:',error));
  }
}
transcriptTap.on('session-bound',event=>watchDevChatHistory(sessionManager.getSession(event.hubSessionId),event.transcriptPath || event.sessionPath || event.rolloutPath));
const collectGroupConversation=require('./core/group-conversation-history').createGroupConversationCollector();
const nativeGroupContent = createContentUpdateBatcher();
function collectNativeGroupItemsNow(event) {
  const sid = event.sessionId || event.id;
  const session = sessionManager.getSession(sid);
  if (isSessionViewer(session)) return;
  const meeting = session?.meetingId && meetingManager.getMeeting(session.meetingId);
  if (!meeting?.groupChat) return;
  const native = sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid);
  const claude = sessionManager.getNativeClaude?.(sid);
  if (!native && !claude) return;
  try {
    const orch = groupchat.getOrchestrator(getHubDataDir(), meeting.id);
    if (collectGroupConversation({ native, claude, event, orch, sid })) sendToRenderer('groupchat-history-updated',
      { meetingId: meeting.id, sid, revision: orch.state.revision });
  } catch (error) { console.error('[conversation-history] native item persistence failed:', error); }
}
function collectNativeGroupItems(event) {
  const sid=event.sessionId || event.id;
  const session=sessionManager.getSession(sid);
  if(!session?.meetingId || isSessionViewer(session))return;
  const runtime=session.nativeRuntime;
  if(event.type || ['completed','failed','interrupted','idle'].includes(runtime?.state)) {
    nativeGroupContent.flush(sid);
    collectNativeGroupItemsNow(event);
  } else nativeGroupContent.schedule(sid,event.userMessageId || event.clientSubmissionId || '',()=>collectNativeGroupItemsNow(event));
}
sessionManager.on('codex-content-updated', collectNativeGroupItems);
sessionManager.on('codex-session-updated', collectNativeGroupItems);
sessionManager.on('native-agent-item', collectNativeGroupItems);
sessionManager.on('native-agent-lifecycle', collectNativeGroupItems);
const devChatHistoryTimer=setInterval(()=>{
  for(const {info:session} of sessionManager.sessions.values()) {
    if (!session.meetingId) continue;
    if (isSessionViewer(session)) continue;
    const native=(sessionManager.getNativeSession?.(session.id) || sessionManager.getNativeCodex?.(session.id));
    const meeting=session.meetingId && meetingManager.getMeeting(session.meetingId);
    if(native && meeting?.groupChat) {
      try {
        const orch=groupchat.getOrchestrator(getHubDataDir(),meeting.id);
        if(collectGroupConversation({native,orch,sid:session.id}))sendToRenderer('groupchat-history-updated',
          {meetingId:meeting.id,sid:session.id,revision:orch.state.revision});
      } catch(error) { console.error('[conversation-history] native item persistence failed:',error); }
    } else watchDevChatHistory(session);
  }
},5000);
devChatHistoryTimer.unref?.();

transcriptTap.on('progress-update', event => {
  try {
    const session = event && sessionManager.getSession(event.hubSessionId);
    const meeting = session && session.meetingId && meetingManager.getMeeting(session.meetingId);
    if (!meeting || !meeting.groupChat || meeting.scene !== 'dev') return;
    if (require('./core/dev-file-workflow').enabled(meeting) && !/^gemini(?:-resume)?$/i.test(String(session.kind || ''))) return; // collected losslessly by source identity (Claude/Codex)
    const orch = groupchat.getOrchestrator(getHubDataDir(), meeting.id);
    if (orch.recordProgressUpdate(session.id, event.text, event.at, session.title || session.kind, event)) {
      sendToRenderer('dev-workbench:progress', { meetingId: meeting.id, revision: orch.state.revision,
        runId: orch.state.activeRun?.runId, turnNum: orch.state.currentTurn });
    }
  } catch (error) { console.warn('[dev-workbench] progress message could not be saved:', error.message); }
});

// 助理常驻（2026-11-27）：前台助理不参与任何自动休眠，开关在助理 ⋯ 菜单（core/hub-assistant/always-on.js）。
sessionManager.suspendGuard = require('./core/hub-assistant/always-on').createSuspendGuard(() => assistantService,
  { extraIds: () => glassesKeepAlive ? [glassesKeepAlive.id] : [], extraInUse: () => glassesKeepAlive ? glassesKeepAlive.inUse() : true });
sessionAutoSuspendScheduler = createSessionAutoSuspendScheduler({
  sessionManager,
  // 2026-11-30：负责人与单独会话 3 小时、成员与子会话 60 分钟；config.json autoSuspend 可改。
  getSettings: () => readAutoSuspendSettings(getHubConfig()),
  getSubordinateSessionIds: () => require('./core/session-hierarchy')
    .subordinateSessionIdsFromServices(global.__teamService, global.__hubCliService),
  getProtectedSessionIds: () => collectProtectedSessionIds({
    agentLeagueBridge,
    groupChatDispatcher,
    loopEngine: global.__loopEngine,
    meetingManager,
    studyBridge,
  }),
  // 休眠记录同时写进日志文件（2026-10-16）：以前只打在控制台，公司那边查日志以为 Hub 没有自动休眠。
  logger: (() => {
    const write = require('./core/window-keep-rendering.js').createWindowEventLog(path.join(getHubDataDir(), 'logs', 'session-suspend.log'), { logger: {} });
    return {
      log: (...args) => { console.log(...args); write('auto-suspend', { message: args.join(' ') }); },
      warn: (...args) => { console.warn(...args); write('auto-suspend-warn', { message: args.join(' ') }); },
    };
  })(),
});

// 自动休眠预演。参数与后台巡检完全一致（复用 scheduler 内部的 sweepOptions），
// 所以「预演说会休眠」和「实际会休眠」不会漂移。
registerAutoSuspendIpc(ipcMain, {
  getScheduler: () => sessionAutoSuspendScheduler,
  logger: console,
});

const xresearchBridge = null;

// Group chat cards come from members' Markdown answer files (2026-09-30).
const answerFileMonitor = require('./main/groupchat/answer-file-monitor').createAnswerFileMonitor({
  getHubDataDir, meetingManager, sendToRenderer, logger: console,
  onChanged: (id, orch) => global.__orchestrationService?.onAnswersChanged(id, orch),
  getOrchestrator: id => groupchat.getOrchestrator(getHubDataDir(), id),
});
answerFileMonitor.start();

registerGroupchatQueryIpc(ipcMain, {
  getHubDataDir,
  groupchat,
  transcriptTap,
  reconcileAnswers: id => answerFileMonitor.reconcile(id),
});

registerGroupchatRecoveryIpc(ipcMain, {
  dispatchGroupChatTurn: groupChatDispatcher.dispatchGroupChatTurn,
  getHubDataDir,
  getActiveWatchers: groupChatDispatcher.getActiveWatchers,
  groupchat,
  groupChatWatcher: groupChatDispatcher.getGroupChatWatcher(),
  isWorkflowRunning: (meetingId) => !!(global.__loopEngine && global.__loopEngine.isRunning(meetingId)),
  meetingManager,
  sendToRenderer,
  sessionManager,
  transcriptTap,
});
registerGroupchatSupplementIpc(ipcMain, {
  getActiveWatchers: groupChatDispatcher.getActiveWatchers,
  getHubDataDir,
  groupchat,
  groupChatWatcher: groupChatDispatcher.getGroupChatWatcher(),
  meetingManager,
  sendToRenderer,
  sessionManager,
  transcriptTap,
});
registerCliStatusIpc(ipcMain, {
  cliReadyDetector,
  sessionManager,
});

registerPromptInspectIpc(ipcMain, {
  sessionManager,
});

// 具名保存：手机直接对话（session-chat）读卡片要用与电脑卡片完全相同的解析依赖。
const transcriptIpcDeps = {
  defaultCodexSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  findCodexRolloutByCwd,
  findCodexRolloutBySid,
  findTranscriptByCCSessionId,
  // 分支会话补分支前历史时要找祖先；祖先常常已经休眠，只剩落盘记录。
  getPersistedSessions: () => lastPersistedSessions,
  isCodexCliKind,
  isUsableCodexRolloutPath,
  parseClaudeTranscriptToTurns,
  parseClaudeTranscriptToNativeTurns: require('./core/claude-disk-transcript.js').parseClaudeTranscriptToNativeTurns,
  parseCodexRolloutToTurns,
  sessionManager,
  transcriptTap,
  transcriptParserService,
  updateSessionTranscriptBinding,
};
registerTranscriptIpc(ipcMain, transcriptIpcDeps);

// build-injection IPC 历史用于 blackboard 用户输入合成注入子会话(meeting-blackboard.js)。
// Module C 后 blackboard 已删除,该 handler 不再被任何前端代码调用,清理。

// 专线出口检查改在异步启动前并行预热：与 checkedNetworkSync 共用 10 分钟内存缓存，
// 既保住「1 账号 1 出口 IP」强校验，又避免在同步 createSession 里卡死 Electron 主线程。
async function prewarmAntigravityExit(kind, opts = {}) {
  if (!/^gemini(?:-resume)?$/.test(String(kind || ''))) return;
  if (require('./core/distribution').community) return;
  let profile;
  try {
    const profiles = require('./core/antigravity-subscription-profiles');
    const cleanPurpose = require('./core/session-scenes').isCleanPurpose(opts);
    profile = profiles.profileForSession({
      ...opts,
      ...(cleanPurpose ? { transcriptPath: undefined, resumeTranscriptPath: undefined } : {}),
      ...(opts.launchProfile ? { antigravityProfile: opts.launchProfile } : {}),
    }, getHubConfig());
  } catch { return; }
  if (!profile?.network) return;
  await require('./core/antigravity-exit').checkedNetwork(profile.network);
}

const resumeSession = createResumeSessionHandler({
  onBackgroundResume: id => autoResume?.expectBackground(id),  // 返回撤销函数：恢复失败时立刻撤掉
  ensureLaunchAuth: async (kind, opts) => {
    const resumeExitOpts = opts && (opts.antigravityProfile || opts.geminiChatId || opts.transcriptPath || opts.resumeTranscriptPath)
      ? { ...opts, useResume: true } : null;
    const [auth, namespace, exitCheck] = await Promise.allSettled([
      launchAuth.ensure(kind, opts),
      ensureCodexAccountNamespace(kind, opts),
      resumeExitOpts ? prewarmAntigravityExit(kind, resumeExitOpts) : undefined,
    ]);
    if (auth.status === 'rejected') throw auth.reason;
    if (namespace.status === 'rejected') throw namespace.reason;
    if (exitCheck.status === 'rejected') throw exitCheck.reason;
  },
  async prepareAssistantResume(meta) {
    if (!assistantService) throw new Error('助理服务尚未就绪');
    assistantService.requireAssistantResume(meta);
    await assistantService.connectBridge();
    return assistantService.getLaunchOptions(meta.kind, meta.hubId);
  },
  prepareOrchestratorResume: meta => {
    if (!global.__orchestrationService) throw new Error('AI 编排服务尚未就绪，编排员暂不能恢复');
    return global.__orchestrationService.resumeOptions(meta);
  },
  defaultCodexSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  findCodexRolloutBySid,
  findTranscriptByCCSessionId,
  fs,
  getHookPort: () => hookPort,
  getHubDataDir,
  hookToken: HOOK_TOKEN,
  isClaudeFamily,
  isCodexBaseKind,
  isCodexSubagentRolloutPath,
  meetingManager,
  os,
  path,
  readCodexRolloutMeta,
  readTranscriptTail: (kind, sourcePath, n) => readTranscriptTail(kind, sourcePath, n, {
    parserService: transcriptParserService,
  }),
  registerSessionForTap,
  resolveCodexSessionsRoot: (meta = {}) => {
    // Meeting Codex deliberately shares the ordinary ~/.codex history. A
    // standalone resume follows its persisted subscription profile instead of
    // accidentally looking only in the currently selected account.
    if (meta.meetingId) return DEFAULT_CODEX_SESSIONS_ROOT;
    const config = getHubConfig();
    return resolveCodexUsageScope({
      ...config,
      ...(meta.codexProfile ? { codexSubscriptionProfile: meta.codexProfile } : {}),
    }, {
      hubDataDir: getHubDataDir(),
      homeDir: os.homedir(),
    }).sessionsRoot;
  },
  scenes,
  sendToRenderer,
  sessionManager,
  slotIds: SLOT_IDS,
});

const sessionOperations = registerSessionIpc(ipcMain, {
  onUserTerminalLine: sessionId => { assistantService?.noteUserSpoke?.(sessionId); sendToRenderer('assistant:user-spoke', { sessionId }); },
  ensureLaunchAuth: async (kind, opts) => {
    // Both checks are read-only; run them side by side. A login problem is
    // reported ahead of a config problem, as when they ran one after another.
    // 分享版只有一个 Claude 账号时，登录由 Claude Code 自己处理，这里不预先拦截。
    const soloClaude = /^claude(?:-resume)?$/.test(kind) && getHubConfig().claudeBackend !== 'api'
      && require('./core/claude-subscription-profiles').soloPlainLaunch(opts, getHubConfig());
    if (soloClaude && !require('./core/full-first-run').claudeInstalled()) throw new Error('这台电脑还没有安装 Claude Code，点旁边的「一键安装」，装好后再创建会话。');
    const [auth, namespace, exitCheck] = await Promise.allSettled([
      soloClaude ? undefined : launchAuth.ensure(kind, opts),
      ensureCodexAccountNamespace(kind, opts),
      prewarmAntigravityExit(kind, opts),
    ]);
    if (auth.status === 'rejected') throw auth.reason;
    if (namespace.status === 'rejected') throw namespace.reason;
    if (exitCheck.status === 'rejected') throw exitCheck.reason;
    if (/^claude(?:-resume)?$/.test(kind) && (opts.claudeAccountSwitchable || opts.claudeAutoSwitch)
      && getHubConfig().claudeBackend !== 'api') {
      const profile = require('./core/claude-subscription-profiles').profileForSession(
        opts.claudeRuntimeHome ? { ...opts, claudeConfigDir: undefined } : opts, getHubConfig());
      // 这台电脑还没有任何 Claude 账号登录过：交给 Claude CLI 自己的登录流程，不在这里拦（2026-10-28：
      // 新装 Claude 的用户点新建会话只看到「Claude 登录或配置文件无法读取」，会话建不出来）。专用账号照旧严格核对。
      if (profile.id === 'default' && require('./core/claude-subscription-profiles').firstLoginExempt(opts, getHubConfig())) return;
      await claudeAccountBroker.getCredentials(profile);
    }
  },
  prepareLaunchAuth:(kind,opts)=>launchAuth.precheck(kind,opts),
  getPersistedSessions: () => lastPersistedSessions,
  getTerminalOutputBatchStats: () => terminalOutputBatcher.snapshotStats(),
  meetingManager,
  registerSessionForTap,
  resumeSession,
  sendToRenderer,
  sessionManager,
  workspaceService,
});

// 普通会话输入框的闭环发送。必须排在 registerSessionIpc 之后：它复用
//   group-chat-watcher 的 sendToPty，而那份 _deps 由群聊 dispatcher 的 init 注入。
let assistantService = null;
let phoneService = null;
// 号本身用不了的原因：先看手动标记，再看 Claude 登录过期（刷新被平台拒绝；只读本地刷新记录，不发请求，2026-11-30 W3）。
function accountBlockedOf(kind, id) {
  const manual = accountRiskStore.manualBlock(kind, id);
  if (manual || kind !== 'claude') return manual;
  try { return require('./core/claude-account-credentials').reloginRequiredReason({ home: require('./core/claude-subscription-profiles').resolveProfile(getHubConfig(), id).home, stateDir: path.join(getHubDataDir(), 'claude-account-refresh') }); } catch { return ''; }
}
function claudeReloginMap() {
  const out = {};
  try {
    const tools = require('./core/claude-subscription-profiles'), creds = require('./core/claude-account-credentials'), config = getHubConfig();
    const stateDir = path.join(getHubDataDir(), 'claude-account-refresh');
    for (const p of tools.normalizeProfiles(config.claudeSubscriptionProfiles)) {
      try { const why = creds.reloginRequiredReason({ home: tools.resolveProfile(config, p.id).home, stateDir }); if (why) out['claude:' + p.id] = why; } catch {}
    }
  } catch {}
  return out;
}
// Claude 账号推荐与 account_status 共用；只读已有额度读数与会话列表。
function claudeAccountStatus() {
  const claude = accountProfileUsage.list().claude || [];
  const ids = claude.map(a => a.profileId);
  return require('./core/claude-account-pick').accountStatus({ accounts: claude, sessions: sessionManager.getAllSessions(),
    flagged: accountRiskStore.reasonMap('claude', ids), shared: accountRiskStore.shareMap('claude', ids),
    blocked: new Map(ids.map(id => [id, accountBlockedOf('claude', id)]).filter(([, why]) => why)),
    penalty: new Map(ids.map(id => [id, accountPenaltyStore.penaltyOf('claude', id)])) });
}
const claudeSubscriptionBackend = () => getHubConfig().claudeBackend !== 'api';
const channelCollab = require('./main/channel-collab-wiring').createChannelCollabWiring({
  sessionManager, getAutoResume: () => autoResume, getSoftCompact: () => softCompact, isClaudeFamily,
  isAssistantSubmissionPending: id => promptOperations.isAssistantSubmissionPending(id),
  detectHostShellTakeover: text => require('./core/host-shell-detector').detectHostShellTakeover(text),
  projectSlug: cwd => require('./core/claude-transcript-locator').projectSlug(cwd),
});
const promptPendingOrChannelHeld = id => channelCollab.promptPendingOrChannelHeld(id);
const channelAwareCliExited = id => channelCollab.cliExited(id);
const channelSwitchInProgress = id => channelCollab.channelSwitchInProgress(id);
const structuredClaudeTranscriptPath = s => channelCollab.structuredClaudeTranscriptPath(s);
// m10 P1-14：冷接到终端会清掉 nativeRuntime，原结构化会话的 Codex 历史库位置（sqliteHome）改用 codexHistorySqliteHome 带过去，否则终端读不到同一份线程。
sessionManager.setChannelRelauncher((meta, channel, opts = {}) => {
  // m18 #624：Antigravity 适配器以 resumeId:null（显式）表示「没有原生历史，起新会话」；只对 gemini 家族这样认，
  // 其他家 resumeId 暂缺不等于新开（误当新开会丢历史）。
  if (opts.resumeId === null && Object.prototype.hasOwnProperty.call(opts, 'resumeId')
    && require('./core/channel/registry').channelFamily(meta?.kind) === 'gemini') opts = { ...opts, newThread: true };
  const overrides = require('./core/session-channel-host').channelLaunchOverrides(channel, opts);
  // m10 #622：适配器把历史库位置放在 env.CODEX_SQLITE_HOME 里给过来时也认；env 其余部分不整体透传（含旧账号 CODEX_HOME 与 hook 变量），
  // 启动环境仍由恢复管线按当前账号重新计算；args 同理由恢复管线按 model / effort / sqliteHome / resume id 重建。
  const sqliteHome = opts.sqliteHome || opts.env?.CODEX_SQLITE_HOME || meta?.nativeRuntime?.sqliteHome || meta?.codexHistorySqliteHome;
  if (channel === 'pty' && sqliteHome) overrides.codexHistorySqliteHome = sqliteHome;
  return resumeSession({ ...meta, launchOverrides: overrides }, { skipLaunchAuth: true, channelSwap: true });
});
require('./main/ipc/channel-handlers.js').registerChannelIpc(ipcMain, {
  getController: () => sessionManager.getChannelController(), sendToRenderer,
});
channelAttention = require('./main/channel-attention.js').createChannelAttention({
  sessionManager,
  showDesktop: payload => desktopNotificationController?.show(payload),
  getTeamService: () => global.__teamService || null,
});
channelAttention.wire(sessionManager.getChannelController());
sessionManager.on('channel-input-dropped', payload => sendToRenderer('channel-input-dropped', payload));
const promptOperations = registerPromptSubmitIpc(ipcMain, {
  sessionManager, transcriptTap, sendToRenderer,
  onPromptReceipt: receipt => { assistantService?.observePromptReceipt?.(receipt); phoneService?.observeReceipt(receipt); },
  onSubmitStuck: event => assistantService?.care?.health.onStuck(event.sessionId),
  onUserSubmit: sessionId => { require('./core/hub-assistant/user-input-marks').mark(sessionId, Date.now(), 'submit');
    // 在前台会话里亲手发话也算「助理面板在用」（2026-12-03 轻量化，按独立审查）。
    try { if (assistantService?.assistantIds?.().includes(sessionId)) assistantService.noteUsage('panel'); } catch {} },
  onUserDraft: sessionId => require('./core/hub-assistant/user-input-marks').mark(sessionId, Date.now(), 'input'),
  onUserMessage: sessionId => assistantService?.noteUserSpoke?.(sessionId),
  preparePrompt(request, session) {
    if(session?.purpose==='hub-photo-assistant'){
      if(!assistantService)throw new Error('拍图助理服务尚未就绪，消息未发送');
      return assistantService.photo.ensureSession().then(()=>assistantService.photo.preparePrompt(request));
    }
    if (session?.purpose !== 'hub-assistant') return request;
    if (!assistantService) throw new Error('助理服务尚未就绪，消息未发送');
    if (session.id !== request.sessionId || !assistantService.isAssistantSession(session.id)) throw new Error('请求不是固定助理会话，消息未发送');
    return assistantService.preparePrompt(request);
  },
});
// 发行目标关掉助理时（公司版：没有 Claude，助理会话会一直显示运行异常）整个服务不起：
if (require('./core/distribution').featureEnabled('assistant')) try {
  assistantService = require('./main/ipc/assistant-handlers').registerAssistantIpc(ipcMain, {
    dataDir: getHubDataDir(),
    // 安装包里脚本在 app.asar 内、机器上也不一定装了 Node：用 Hub 自己的程序当 Node 跑前台 MCP 与记忆钩子（同 hub-team 命令）。
    ...(HUB_IS_PACKAGED ? { nodeExecutable: process.execPath, runAsNode: true } : {}),
    // 助理常驻的内存提示（2026-11-27）：每 30 分钟量一次助理 CLI 进程树的内存（一次进程枚举约 0.8 秒，后台执行）。
    measureAssistantMemory: async id => {
      const pid = Number(sessionManager.sessions?.get?.(id)?.pty?.pid);
      if (!pid) return null;
      companySessionMemInspector = companySessionMemInspector || require('./core/process-inspector').createProcessInspector({ ttlMs: 20000, logger: { warn() {} } });
      return require('./core/process-tree-bytes').sessionTreeBytes(await companySessionMemInspector.snapshot(), [{ id, pid }])[0] || null;
    },
    // 前台 read_progress：用进展卡服务已经识别的卡片路径（2026-11-15 前台一期）。
    progressCardPath: id => { try { return (progressCards?.snapshot?.() || []).find(c => c.sessionId === id)?.cardPath || null; } catch { return null; } },
    historyDatabasePath: (() => {
      const file = process.env.CLAUDE_HUB_ASSISTANT_HISTORY_DB;
      if (!file || process.env.CLAUDE_HUB_E2E !== '1') return undefined;
      const base = path.resolve(getHubDataDir()), target = path.resolve(file);
      if (!process.env.CLAUDE_HUB_DATA_DIR || base === path.resolve(require('node:os').homedir(), '.ai-hub-community')) throw new Error('助理验收必须使用独立数据目录');
      const relative = path.relative(base, target);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('助理验收历史必须位于隔离数据目录内');
      return target;
    })(),
    // 负责人看板（2026-11-03）：组队服务在后面才建，按需读取；进展卡快照来自「进展」视图同一份数据。
    getTeams: () => global.__teamService?.listTeams?.() || [],
    registerTeamLead: args => global.__teamService?.registerLead?.({ ...args, quiet: true }) || null,
    // 负责人树前台工具（2026-12-07：create_parent / attach_sessions / detach_session / team_tree）。
    teamService: () => global.__teamService || null,
    // 前台 create_parent 经 hub 服务走 tree-new-parent：与命令行同一口径扣每小时名额（复审 r2 #5）。
    hubCli: () => global.__hubCliService || null,
    notifyTeamLead: (leadSid, text, opts) => global.__teamService?.notifyLead?.(leadSid, text, opts) || null,
    isTeamLead: sid => !!global.__teamService?.teamOfLead?.(sid),
    // 已关组员的结果先转交它所在队（含已离队的历史队）的负责人（W3，core/hub-assistant/health-wiring.js leadOfMember）。
    // 只查负责人用轻量名册（listRosters），不生成整份组队视图（2026-12-07 主进程卡死修复）。
    teamLeadOf: sid => require('./core/hub-assistant/health-wiring').leadOfMember(
      (global.__teamService?.listRosters ? global.__teamService.listRosters() : global.__teamService?.listTeams?.()) || [], sid),
    sessionRecoverable: sid => { try { return !!sessionManager.getSession(sid) || require('./main/team/wake').canWakeTeamSession(sid, lastPersistedSessions, null); } catch { return false; } },
    userInboxPending: () => !!phoneService?.userQueued?.(),
    getProgressCards: (() => {
      const fallback = require('./main/lead-card-fallback').createLeadCardFallback({ getSession: id => sessionManager.getSession(id) || require('./core/session-store').loadSessionFile(id) });
      return () => fallback.withFallback(progressCards?.snapshot?.() || [], global.__teamService?.listTeams?.() || []);
    })(),
    createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
    // options（重启续跑卡，2026-11-26）：shouldWrite 真正写入前再判一次；noStuckRecovery 送达不明只标需核对，不走后台补发。
    sendPrompt: (sessionId, text, clientSubmissionId, options = {}) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true,
      ...(typeof options.shouldWrite === 'function' ? { shouldWrite: options.shouldWrite } : {}), ...(options.noStuckRecovery === true ? { noStuckRecovery: true } : {}) }),
    readSessionTurns: (id, opts) => {
      const s = sessionManager.getSession(id) || savedSessionMeta(id);
      if (!s) throw new Error('会话已不存在');
      return require('./main/ipc/transcript-handlers').parseSessionTranscript({ hubSessionId: id, ccSessionId: s.ccSessionId || null, transcriptPath: s.transcriptPath || null, kind: s.kind || null, opts }, transcriptIpcDeps);
    },
    sessionKeys: (id, data) => {
      const s = sessionManager.getSession(id);
      if (!s) throw new Error('会话未打开');
      if (sessionManager.getNativeSession?.(id) || sessionManager.getNativeClaude?.(id)) throw new Error('结构化会话不支持终端按键：需要按键时请用户在状态行点「用终端打开」');
      sessionManager.writeToSession(id, data);
    },
    interruptSession: async id => {
      const s = sessionManager.getSession(id);
      if (!s) throw new Error('会话未打开');
      const native = sessionManager.getNativeSession?.(id) || sessionManager.getNativeCodex?.(id);
      if (native?.interrupt) { await native.interrupt(); return { via: 'native' }; }
      const nativeClaude = sessionManager.getNativeClaude?.(id);
      if (nativeClaude?.interrupt) { await nativeClaude.interrupt(); return { via: 'claude-native' }; }
      // 与电脑上的停止键同一规则（renderer/pty-interrupt.js）：Esc；Qwen 草稿里 Esc 无效，用 Ctrl+C。
      sessionManager.writeToSession(id, String(s.kind || '').replace(/-resume$/, '') === 'qwen' ? '\x03' : '\x1b');
      return { via: 'pty' };
    },
    onPhonePrompt: event => sendToRenderer('session:phone-prompt', event),
    readTerminalScreen: id => {
      const entry = sessionManager.sessions?.get?.(id);
      const text = sessionManager.getSessionBuffer(id);
      if (text == null) return null;
      return { text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30 };
    },
    // 助理 Tab 输入框的快速回答：与手机共用同一套凭据（Token Plan 优先、百炼按量兜底）。
    // 2026-11-13 取消千问快答；前台会话收不下时由 DeepSeek Flash（官方 API，Key 用 Hub 设置里的 deepseekApiKey）兜底。
    fallback: new (require('./core/hub-assistant/fallback-answer').FallbackAnswer)({ apiKey: () => require('./core/hub-config').getConfig().deepseekApiKey }),
    hasPendingPrompt:sessionId=>promptPendingOrChannelHeld(sessionId),
    // 前台推送的在桌判定（2026-12-06 消息降噪 E1 第 7、8 条）：当前激活的会话、主窗口是否在前台、系统空闲多久。
    deskState:()=>{const win=mainWindow&&!mainWindow.isDestroyed()?mainWindow:null;let idleMs=Infinity;try{idleMs=powerMonitor.getSystemIdleTime()*1000;}catch{}
      return{focusedSessionId:win?sessionManager.focusedSessionId||null:null,windowFocused:!!win&&!win.isMinimized()&&win.isFocused(),idleMs};},
    isAgentTurnActive:sessionId=>sessionManager.isAgentTurnActive(sessionId),
    getSession: id => sessionManager.getSession(id),
    getAllSessions: () => sessionManager.getAllSessions(),
    readNativeTurns: id => {
      const native=sessionManager.getNativeSession(id);
      if(!native?.readTranscript)return null;
      return {identity:native.threadId,turns:native.readTranscript({limit:80})};
    },
    getSessionMetadata: id => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
      const live = sessionManager.getSession(id);
      if (live) return live;
      const saved = savedSessionMeta(id);
      return saved ? { ...saved, id: saved.hubId || id } : null;
    },
    // filter 作用在原始条目上、复制之前：只要近期会话的调用方（手机、概览）不必每轮复制全部 3000 多条。
    listKnownSessions: (filter) => { const out = []; for (const meta of lastPersistedSessions) if (meta && (!filter || filter(meta))) out.push({ ...meta, id: meta.hubId || meta.id }); return out; },
    onAssistantNotification: notification => {
      sendToRenderer('assistant:notification', notification); phoneService?.kick?.();
      // 用 Hub 自绘的桌面通知卡片（项目约定不用 Windows 原生通知）；点击回到助理会话。
      if (notification?.kind === 'reminder') { try { void desktopNotificationController?.show({ sessionId: assistantService?.store?.get('sessionId') || 'hub-assistant', title: 'AI Hub 提醒', body: String(notification.text || ''), kind: 'reminder' }); } catch (error) { console.warn('[assistant] reminder notification', error.message); } }
    },
    onReminderChanged: event => phoneService?.reminder?.(event),
    onMemosChanged: () => { sendToRenderer('assistant:memos-changed', {}); phoneService?.kick?.(); },
    // 资料口播：Opus 写稿（失败退千问）、微软曉臻合成（失败退千问语音），产物在 Hub 数据目录 assistant/podcasts。
    podcast: (() => { const electron = require('electron'), sc = require('./core/hub-assistant/podcast/script'), voice = require('./core/hub-assistant/podcast/voice'), fl = require('./core/hub-assistant/fast-lane');
      return { extract: file => require('./core/hub-assistant/podcast/extract').extract(file, { electron }),
        writers: [sc.claudeWriter({ cwd: getHubDataDir() }), sc.qwenWriter({ source: () => fl.fastLaneSources({ dataDir: getHubDataDir(), safeStorage: electron.safeStorage }).find(s => s.via === 'token-plan') })],
        synthesize: (text, out) => voice.synthesize(text, out, { credentials: () => require('./core/hub-phone/voice').dashscopeCredentials({ dataDir: getHubDataDir(), safeStorage: electron.safeStorage }) }) }; })(),
    onWorkbenchChanged: () => { sendToRenderer('assistant:workbench-changed', {}); phoneService?.kick?.(); },
    onPodcastsChanged: () => { sendToRenderer('assistant:podcasts-changed', {}); phoneService?.kick?.(); },
    openPath: file => shell.openPath(file),
    getMeetings: () => meetingManager.getAllMeetings(),
    getDefaults: kind => require('./core/session-creation-defaults').creationDefaults(kind, getHubConfig()),
    resumeSession: async (id, _launchOptions, overrides) => {
      const meta = savedSessionMeta(id);
      // overrides：助理切换模型时，休眠中的助理直接按新模型恢复，避免先按旧模型启动再重启。
      return meta ? resumeSession({ ...meta, ...(overrides ? { launchOverrides: overrides } : {}), hubId: id }) : null;
    },
    restartSession: (id, overrides, options) => sessionOperations.restartSession(id, overrides, options || {}),
    // 助理常驻：换号正在重启这个会话时，看护不插手（审查 P1，2026-11-27）。
    // 真实开工时刻（CLI hook 记的回合状态，比界面 status 早）：看护重启前据此避让（复审 P1）。
    turnStartedAt: id => { try { return Number(sessionManager.getAgentTurnStartedAt?.(id)) || 0; } catch { return 0; } },
    sessionOperationBusy: id => { try { return claudeAccountSwitch?.isSwitching?.(id) === true; } catch { return false; } },
    // 助理常驻（2026-11-27）：CLI 进程没了、终端退回系统命令行（Hub 会话还在），看护据此重启助理。
    cliExited: id => channelAwareCliExited(id),
    // 前台换号（2026-11-25）：新开前台沿用上一任的号时，跳过已标会员到期/风控/登出的号。
    accountBlocked: profileId => { try { return !!accountBlockedOf('claude', profileId) || accountRiskStore.isFlagged('claude', profileId); } catch { return false; } },
    // 有两个以上订阅号、走订阅（不是 API）时才把前台建成可换号会话。
    claudeAccountSwitchReady: () => { try { const config = getHubConfig(); return !!sessionManager.claudeAccountSwitch && config.claudeBackend !== 'api'
      && require('./core/claude-subscription-profiles').normalizeProfiles(config.claudeSubscriptionProfiles).length > 1; } catch { return false; } },
    retireSession: async id => {
      const session = sessionManager.getSession(id);
      if (!session) return;
      const title = String(session.title || 'AI Hub 助理').replace(/（已换班）$/, '') + '（已换班）';
      const updated = sessionManager.updateSessionMeta(id, { title, pinned: false });
      if (updated) sessionStore.markDirty(id, updated);
      return sessionManager.closeSessionRecoverably(id, { reason: 'assistant-rotated' });
    },
    onAssistantRotated: event => sendToRenderer('assistant:rotated', event),
    onFrontDeskChanged: frontDesk => { sendToRenderer('assistant:front-desk', frontDesk); phoneService?.kick?.(); },
    onParksChanged: parks => { sendToRenderer('assistant:parks', parks); phoneService?.kick?.(); },
    onDialogEntry: entry => sendToRenderer('assistant:dialog', entry),
    claudeAccountStatus: () => claudeSubscriptionBackend() ? claudeAccountStatus() : null,
    teamOfLead: sid => global.__teamService?.teamOfLead?.(sid) || null,
    siblingAccounts: (sid, kind) => require('./core/account-siblings').siblingAccounts({ leadSid: sid, includeLead: /^gemini/.test(String(kind || '')), kind, getSession: id => sessionManager.getSession(id),
      memberSessionIds: [...(global.__hubCliService?.childrenOf?.(sid) || []), ...((global.__teamService?.teamOfLead?.(sid)?.members || []).map(m => m.sid))] }),
    dispatchAccounts: () => dispatchAccountInventory(),
    pickClaudeAccount: () => { if (!claudeSubscriptionBackend()) return null; try { return claudeAccountStatus().recommendedId; } catch (error) { console.warn('[assistant] 挑号失败', error.message); return null; } },
    onAssistantTurnComplete: () => { phoneService?.kick?.(); setTimeout(() => phoneService?.kick?.(), 1200); },
    // ---- m3 会话健康与处置（2026-11-15，core/hub-assistant/health-wiring.js）----
    // 已建立：原生会话看连接；终端会话用群聊同一套就绪判定（提示符出现、没有启动阻塞画面）。
    isCliReady: id => {
      if (sessionManager.getGroupChatReady?.(id)) return true;
      const native = sessionManager.getNativeSession?.(id) || sessionManager.getNativeCodex?.(id) || sessionManager.getNativeClaude?.(id);
      if (native) return native.runtime?.connection === 'connected';
      const s = sessionManager.getSession(id), k = String(s?.kind || '').replace(/-resume$/, '');
      if (!s) return false;
      // 停在启动选择框（如新模型推荐）也算进程已起来：卡在哪由「已送达」检查点的画面自查报给前台按键处理。
      const detector = require('./core/group-chat-cli-ready-detector'), rk = k === 'codex' ? 'codex' : /^claude/.test(k) ? 'claude' : k, buf = sessionManager.getSessionBuffer(id) || '';
      return detector.isReady(id, rk, buf, { lastOutputAt: sessionManager.getGroupChatLastActivity?.(id) || 0 }) || !!detector.isChoiceDialogVisible?.(rk, buf);
    },
    closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
    isRiskFlagged: (kind, id) => accountRiskStore.reasonOf(kind, id),
    manualBlock: (kind, id) => accountRiskStore.manualBlock(kind, id),
    requestAccount: (family, id, profileId) => (family === 'claude' ? claudeAccountSwitch : codexAccountSwitch).requestAccount(id, profileId),
    codexAccountOptions: id => codexAccountSwitch.accountOptions(id),
  });
  // m3 隔离验收专用（只在 CLAUDE_HUB_E2E=1 且用独立数据目录时注册）：直接驱动会话健康与处置工具，不经前台模型。
  if (process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_DATA_DIR && assistantService.care) {
    ipcMain.handle('assistant:e2e-care', async (_e, { op, name, args, action, result } = {}) => {
      const care = assistantService.care;
      if (op === 'invoke') return care.invoke(name, args || {}, { isFront: true });
      if (op === 'track') return care.track(action, result, action.route || null);
      if (op === 'tick') { await care.health.tick(); return care.health.list(); }
      if (op === 'flush') { await care.alerts.flushAll(); return { pending: care.alerts.pending(), log: care.alerts.log }; }
      if (op === 'remote') return care.remote.tick();
      if (op === 'send') { const r = await assistantService.deps.sendPrompt(args.sessionId, args.text, args.id); return { ok: r?.ok, sendStatus: r?.sendStatus, message: r?.message }; }
      throw new Error('unknown op');
    });
  }
  // HUB_ASSISTANT_PREWARM=0：不预热前台助理（启动测速脚本量「改前」用）。
  {
    const watchOptions = {};
    if (process.env.HUB_ASSISTANT_PREWARM === '0') watchOptions.prewarmDelayMs = -1;
    // 隔离测试可调心跳间隔（毫秒；0 关掉）。
    if (/^\d+$/.test(process.env.HUB_ASSISTANT_KEEPALIVE_MS || '')) watchOptions.keepAliveMs = Number(process.env.HUB_ASSISTANT_KEEPALIVE_MS);
    assistantService.startWatching(watchOptions);
  }
} catch (error) { console.error('[assistant] service unavailable:', error.message); }
// 会话自动续跑 P0（core/auto-resume，2026-11-25）：回合结束时记下挂着的后台任务；Hub 重启或 CLI 重开后，
// 判定通过就经同一个闭环提交入口发专用续跑语，结果进前台助理页的「自动续跑」卡。
try {
  autoResume = new (require('./core/auto-resume/controller').AutoResume)({
    dataDir: getHubDataDir(),
    enabled: () => getHubConfig().autoResumeEnabled !== false,
    getLive: id => sessionManager.getSession(id),
    loadMeta: id => {
      if (stateStore.isMarkedRemovedSession(id)) return null;
      const saved = savedSessionMeta(id);
      return saved ? { ...saved, id: saved.hubId || id } : null;
    },
    isTurnActive: id => sessionManager.isAgentTurnActive(id),
    userInputAt: id => require('./core/hub-assistant/user-input-marks').lastAt(id),
    accountSwitching: id => !!claudeAccountSwitch.isSwitching?.(id),
    accountRisk: meta => !!(meta?.claudeProfile && accountRiskStore.isFlagged('claude', meta.claudeProfile)),
    readFirstPrompt: meta => require('./core/auto-resume/first-prompt').readFirstUserText(meta?.transcriptPath),
    readLastReply: meta => require('./core/auto-resume/first-prompt').readLastAssistantText(meta?.transcriptPath),
    resumeSession: async id => {
      const meta = savedSessionMeta(id);
      if (!meta) throw new Error('找不到会话记录');
      // backgroundMarked：自动续跑已为这次恢复打了后台标记（并负责撤销），resume-session 不再另打（返工单 3 第 2 条）。
      return resumeSession({ ...meta, hubId: id, launchOverrides: { openInBackground: true, backgroundMarked: true } });
    },
    // shouldWrite：真正写进输入框前再判一次；noStuckRecovery：送达不明只标需核对，不走后台补发。
    sendPrompt: (sessionId, text, clientSubmissionId, options = {}) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId,
      waitForCliReady: true, noStuckRecovery: true, ...(typeof options.shouldWrite === 'function' ? { shouldWrite: options.shouldWrite } : {}),
      ...(typeof options.beforeWrite === 'function' ? { beforeWrite: options.beforeWrite } : {}) }),
    report: event => assistantService?.autoResumeCards?.record(event),
  });
  require('./core/hub-assistant/user-input-marks').onMark((id, at, kind) => autoResume?.onUserInput(id, at, kind));
  sessionManager.on('channel-turn-cut', event => {
    if (!event?.sessionId) return;
    autoResume?.resumeAfterCut(event).catch(error => console.warn('[auto-resume] 断线续跑失败', event.sessionId, error.message));
  });
  if (assistantService?.autoResumeCards) assistantService.autoResumeCards.resumer = args => autoResume.resumeByUser(args);
  // 自动续跑 P1 巡逻器（只提醒、不自动发）：每 60 秒扫打开着的会话，疑似停住就进「当前概览 → 续跑」Tab、侧栏打标记。
  const patrol = autoResume.startPatrol({
    // 自动续次数、标红停手、熔断截止时间落盘：Hub 重启后接着算（第二批返工 1 第 4 条）。
    stateFile: path.join(getHubDataDir(), 'auto-resume', 'patrol-state.json'),
    // 结构化 Claude 不一定绑定过 transcriptPath：按原生 id 与工作目录推算它必写的那份记录（存在才算）。
    listSessions: () => [...sessionManager.sessions.values()].map(e => e && e.info).filter(s => s && s.id && s.status !== 'dormant' && !s.hiddenFromSidebar)
      .map(s => ({ s, transcriptPath: s.transcriptPath || structuredClaudeTranscriptPath(s) })).filter(x => x.transcriptPath)
      .map(({ s, transcriptPath }) => ({ id: s.id, kind: s.kind, title: s.title, transcriptPath, runtimeBackend: s.runtimeBackend || null })),
    readEntries: file => require('./core/auto-resume/transcript-state').readTailEntries(file),
    facts: id => {
      const entry = sessionManager.sessions.get(id), info = entry?.info || {};
      const team = global.__teamService;
      let role = null;
      try { role = team?.teamOfLead?.(id) ? 'lead' : team?.teamOfMember?.(id) ? 'member' : null; } catch {}
      let needsInput = false;
      try { needsInput = require('./core/session-attention-state').sessionNeedsUserInput(sessionManager.getSession(id)); } catch {}
      const nativeDown = !!info.runtimeBackend && !!info.nativeRuntime && !['connected', 'unstarted'].includes(info.nativeRuntime.connection);
      return { role, processAlive: !!(entry && entry.pty && !entry.confirmedExit) && !nativeDown,
        turnActive: !!sessionManager.isAgentTurnActive(id) || channelSwitchInProgress(id), needsInput,
        userInputAt: require('./core/hub-assistant/user-input-marks').lastTypingAt(id) || 0, draftPending: !!promptOperations.hasDraft?.(id),
        intent: autoResume.store.intent(id), autoResumeDisabled: info.autoResumeDisabled === true,
        // 隔离端到端测试的 Hub 是不抢焦点的后台窗口：HUB_E2E_WINDOW_FOCUSED=1 时把窗口当作在前台（只在 CLAUDE_HUB_E2E=1 下生效）。
        viewing: (() => {
          const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
          let idleMs = Infinity; try { idleMs = powerMonitor.getSystemIdleTime() * 1000; } catch {}
          return require('./core/auto-resume/patrol').isViewing({ selected: sessionManager.focusedSessionId === id && !!win, minimized: !!win && win.isMinimized(), idleMs,
            windowFocused: !!win && (win.isFocused() || (process.env.CLAUDE_HUB_E2E === '1' && process.env.HUB_E2E_WINDOW_FOCUSED === '1')) });
        })() };
    },
    mode: () => getHubConfig().autoResumePatrolMode,
    // 额度重置后自动续（P2 扩到普通终端会话）：沿用已有「额度续跑」开关，默认关。
    quotaAutoResume: () => getHubConfig().claudeQuotaAutoResume === true,
    onChange: list => sendToRenderer('auto-resume:patrol', { stalled: list, breakers: autoResume.patrol ? autoResume.patrol.breakers() : [] }),
  }, {
    // 隔离端到端测试可把扫描间隔调短（判停阈值不变）；正式运行固定 60 秒。
    intervalMs: process.env.CLAUDE_HUB_E2E === '1' && Number(process.env.HUB_PATROL_INTERVAL_MS) > 0 ? Number(process.env.HUB_PATROL_INTERVAL_MS) : 60_000,
  });
  if (assistantService?.autoResumeCards) assistantService.autoResumeCards.patrol = {
    list: () => patrol.list(), dismiss: (id, expectId) => patrol.dismiss(id, expectId), resume: id => autoResume.resumeFromPatrol(id),
    enabled: () => getHubConfig().autoResumeEnabled !== false,
    setEnabled: on => {
      const hubConfig = require('./core/hub-config');
      const cfg = hubConfig.readConfigJsonForUpdate();
      cfg.autoResume = { ...(cfg.autoResume || {}), enabled: !!on };
      hubConfig.saveConfig(cfg);
      void patrol.scan();
    },
    mode: () => getHubConfig().autoResumePatrolMode,
    breakers: () => patrol.breakers(),
    // 三档：关（总开关关）/ 只提醒 / 自动续故障类。
    setMode: m => {
      const hubConfig = require('./core/hub-config');
      const cfg = hubConfig.readConfigJsonForUpdate();
      cfg.autoResume = { ...(cfg.autoResume || {}), enabled: m !== 'off', ...(m === 'off' ? {} : { patrolMode: m }) };
      hubConfig.saveConfig(cfg);
      void patrol.scan();
    },
  };
} catch (error) { console.error('[auto-resume] 未启动：', error.message); }
// 会话右键「自动续跑：开 / 关」：写 autoResumeDisabled（打开着的会话改内存并保存，休眠的直接改会话文件）。
ipcMain.handle('session:set-auto-resume', (_event, payload = {}) => {
  const id = payload.sessionId, disabled = payload.enabled === false;
  if (!id) return { ok: false, error: '缺少会话' };
  const live = sessionManager.getSession(id);
  if (live) {
    sessionManager.updateSessionMeta(id, { autoResumeDisabled: disabled });
    try { sessionStore.saveSessionFile(id, sessionManager.getSession(id)); } catch (error) { return { ok: false, error: error.message }; }
  } else {
    const saved = savedSessionMeta(id);
    if (!saved) return { ok: false, error: '找不到会话' };
    sessionStore.saveSessionFile(id, { ...saved, autoResumeDisabled: disabled });
  }
  try { void autoResume?.patrol?.scan(); } catch {}
  return { ok: true, enabled: !disabled };
});
let appUpdateControllerRef = null;
function companyHubAdmin() { return null; }
let companySessionMemInspector = null;
let companyAssistantService = null;
const teamAccess = { assert() { throw new Error('该功能未启用'); } };
// 可选功能（2026-10-30，core/optional-features.js）：助理、论坛、桌宠默认关，设置菜单「可选功能」与各自页面里开关。
// 关着时助理、论坛的服务照样建好（页面能显示「未开启」和开关），但不调 start()，后台不取数、不开窗口。
const optionalFeatures = require('./core/optional-features').createOptionalFeatures({
  dataDir: getHubDataDir(),
  defaults: process.env.CLAUDE_HUB_DATA_DIR ? { assistant: process.env.CLAUDE_HUB_COMPANY_ASSISTANT === '1', forum: process.env.CLAUDE_HUB_COMPANY_FORUM === '1' } : {},
});
function optionalFeatureList() {
  const { CATALOG } = require('./core/optional-features');
  const out = [];
  if (companyAssistantService) out.push({ id: 'assistant', ...CATALOG.assistant, on: optionalFeatures.get('assistant') });
  if (companyForumService) out.push({ id: 'forum', ...CATALOG.forum, on: optionalFeatures.get('forum') });
  if (hubPetController && require('./core/distribution').featureEnabled('hubPet')) out.push({ id: 'pet', ...CATALOG.pet, on: !!hubPetController.getSettings().enabled });
  return out;
}
ipcMain.handle('optional-features:list', () => optionalFeatureList());
ipcMain.handle('optional-features:set', (_event, request = {}) => {
  try {
    const id = String(request.id || ''), on = request.on === true;
    if (id === 'pet') {
      if (!hubPetController) throw new Error('这个版本没有桌宠');
      hubPetController.setSettings({ enabled: on });
    } else if (id === 'assistant' && companyAssistantService) {
      if (!on && !companyAssistantService.canPause()) throw new Error('有会议正在采集，先在助理页结束会议再关');
      optionalFeatures.set('assistant', on);
      if (on) companyAssistantService.start(); else companyAssistantService.pause();
    } else if (id === 'forum' && companyForumService) {
      optionalFeatures.set('forum', on);
      if (on) companyForumService.start(); else companyForumService.close();
    } else throw new Error('这个版本没有这项功能');
    const list = optionalFeatureList();
    sendToRenderer('optional-features:changed', list);
    return { ok: true, list };
  } catch (error) { return { ok: false, error: error.message }; }
});
try {
  if (require('./core/company-assistant/gate').companyAssistantEnabled()) {
    const { CompanyAssistant } = require('./core/company-assistant/service');
    const live = new (require('./core/hub-assistant/live-history').LiveHistory)();
    const loadMeta = id => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
      const saved = savedSessionMeta(id);
      return saved ? { ...saved, id: saved.hubId || id } : null;
    };
    companyAssistantService = new CompanyAssistant({
      assertTeamAccess: () => teamAccess.assert(),
      dataDir: getHubDataDir(),
      noTimer: process.env.CLAUDE_HUB_ASSISTANT_TIMER === '0',
      createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
      closeSession: id => require('./core/company-ai-tasks').closeOwnedSession(sessionManager, id),
      sendPrompt: (sessionId, text, clientSubmissionId) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true }),
      getSession: id => sessionManager.getSession(id),
      getSessionMetadata: loadMeta,
      resumeSession: async id => { const meta = savedSessionMeta(id); return meta ? resumeSession({ ...meta, hubId: id }) : null; },
      // 「重开助理会话」走 Hub 现有的重启（休眠 → 按原会话恢复），恢复时重新经过 extraMcpProvider 挂会话工具。
      restartSession: id => sessionOperations.restartSession(id),
      // 只给隔离端到端测试：推迟会话工具接口开始监听，复现「会话先于接口建好」。
      ...(process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_DATA_DIR && Number(process.env.CLAUDE_HUB_E2E_ASSISTANT_TOOLS_DELAY_MS) > 0
        ? { toolsStartDelayMs: Number(process.env.CLAUDE_HUB_E2E_ASSISTANT_TOOLS_DELAY_MS) } : {}),
      isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
      // CodeAgent 的原生记录是 Claude 格式，按 Claude 读最终回答。
      readFinals: meta => { const r = live.read({ ...meta, id: meta.id || meta.hubId, kind: 'claude' }); return r && r.available ? r.records : []; },
      nodeExecutable: process.execPath,
      onChanged: () => sendToRenderer('company-assistant:changed', {}),
      // 手机对话（2026-10-18，core/company-assistant/phone.js 与 hub-tools.js）：助理用这些看会话、推进会话、卡住时替用户按键。
      getAllSessions: () => sessionManager.getAllSessions(),
      // filter 作用在原始条目上、复制之前：只要近期会话的调用方（手机、概览）不必每轮复制全部 3000 多条。
    listKnownSessions: (filter) => { const out = []; for (const meta of lastPersistedSessions) if (meta && (!filter || filter(meta))) out.push({ ...meta, id: meta.hubId || meta.id }); return out; },
      readTerminalScreen: id => {
        const entry = sessionManager.sessions?.get?.(id);
        const text = sessionManager.getSessionBuffer(id);
        if (text == null) return null;
        return { text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30 };
      },
      sessionKeys: (id, data) => {
        if (!sessionManager.getSession(id)) throw new Error('会话未打开');
        if (sessionManager.getNativeSession?.(id) || sessionManager.getNativeClaude?.(id)) throw new Error('原生会话不支持终端按键');
        sessionManager.writeToSession(id, data);
      },
      // 与电脑上的停止键同一规则（renderer/pty-interrupt.js）：终端会话按 Esc。
      interruptSession: async id => {
        if (!sessionManager.getSession(id)) throw new Error('会话未打开');
        const native = sessionManager.getNativeSession?.(id) || sessionManager.getNativeCodex?.(id);
        if (native?.interrupt) { await native.interrupt(); return; }
        const nativeClaude = sessionManager.getNativeClaude?.(id);
        if (nativeClaude?.interrupt) { await nativeClaude.interrupt(); return; }
        sessionManager.writeToSession(id, '\x1b');
      },
      // 电脑前有没有人：键盘鼠标多少秒没动（「其他会话卡住」只在人不在电脑前时推到手机）。
      systemIdleSeconds: () => require('electron').powerMonitor.getSystemIdleTime(),
      // 会议室组件（77MB）第一次用时才下载：走 Electron 的网络栈，系统代理/PAC 才生效
      // （Node 内置 fetch 不读代理，公司网络里直连 GitHub 会 10 秒后失败；2026-09-23 实测）。
      roomFetch: (...args) => net.fetch(...args),
    });
    require('./core/company-assistant/notice-bus').noticeBus().on('notice', notice => {
      sendToRenderer('company-assistant:notice', notice);
      // 点通知打开助理页（页面认这个固定编号），不直接跳进会话。
      try { void desktopNotificationController?.show({ sessionId: 'company-assistant', title: notice.title, body: notice.text, kind: 'assistant', noticeKind: notice.kind }); } catch (error) { console.warn('[company-assistant] notification', error.message); }
    });
    if (optionalFeatures.get('assistant')) companyAssistantService.start();
    const bridgeMcpPlan = sessionManager.extraMcpProvider;
    sessionManager.setExtraMcpProvider(request => companyAssistantService.sessionPlan(request) || (bridgeMcpPlan ? bridgeMcpPlan(request) : null));
    require('./main/ipc/company-assistant-handlers').registerCompanyAssistantIpc(ipcMain, companyAssistantService);
  }
} catch (error) { console.error('[company-assistant] 工作助理未启动：', error.message); }
if (require('./core/company-ai-policy').companyOnly()) {
  const live = new (require('./core/hub-assistant/live-history').LiveHistory)();
  companyAiTasks = new (require('./core/company-ai-tasks').CompanyAiTasks)({
    dataDir:getHubDataDir(),
    createSession:(kind,opts)=>sessionOperations.createSession({kind,opts}),
    sendPrompt:(sessionId,text,clientSubmissionId)=>promptOperations.submitPrompt(null,{sessionId,text,clientSubmissionId,waitForCliReady:true}),
    lastFinal:id=>{
      const meta=sessionManager.getSession(id)||require('./core/session-store').loadSessionFile(id,{strict:true});
      const result=meta&&live.read({...meta,id:meta.id||meta.hubId||id,kind:'claude'});
      return result?.available ? result.records?.at(-1) : null;
    },
    closeSession:id=>require('./core/company-ai-tasks').closeOwnedSession(sessionManager,id),
    onChanged:state=>sendToRenderer('company-ai:changed',state),
  });
  const earlierPlan=sessionManager.extraMcpProvider;
  sessionManager.setExtraMcpProvider(request=>companyAiTasks.sessionPlan(request)||(earlierPlan?earlierPlan(request):null));
}
// AI 网页会话（2026-10-25）：启动中心「AI 网页」打开各家官网，主区原生内嵌，侧栏「网页」分组。设计见 main/web-sessions.js。
let webSessions = null;
try {
  const electron = require('electron');
  webSessions = require('./main/web-sessions').createWebSessions({
    dataDir: getHubDataDir(), getWindow: () => mainWindow,
    WebContentsView: electron.WebContentsView, BrowserWindow, session: electron.session, shell, Menu, clipboard, app,
    getProxy: () => require('./core/hub-browser-routing').policy(getHubConfig().proxy),
    onChanged: state => sendToRenderer('web-sessions:changed', state),
    getPageTimeZone: () => (getHubConfig().webSessionsTimeZone === 'hub' ? '' : require('./core/hub-timezone.js').systemTimeZone()),
  });
  require('./main/web-sessions').registerWebSessionsIpc(ipcMain, { web: webSessions, getWindow: () => mainWindow });
} catch (error) { console.error('[web-sessions] AI 网页未启动：', error.message); }
// 网页圆桌（2026-10-28）：用「AI 网页」里登录好的网页同题提问、互评、队长汇总。设计见 main/web-page-agent.js。
let webRoundtable = null;
if (webSessions) {
  try {
    webRoundtable = require('./main/web-page-agent').createWebRoundtable({
      dataDir: getHubDataDir(), web: webSessions,
      onChanged: state => sendToRenderer('web-roundtable:changed', state),
    });
    require('./main/web-page-agent').registerWebRoundtableIpc(ipcMain, { roundtable: webRoundtable, getWindow: () => mainWindow });
  } catch (error) { console.error('[web-roundtable] 网页圆桌未启动：', error.message); }
}
let companyWebAi = null;
// 只在公司版启用（core/company-forum/gate.js）。取数用 Hub 自己的隐藏浏览器窗口（main/company-forum-browser.js）。
let companyForumService = null, companyForumBrowser = null;
try {
  if (require('./core/company-forum/gate').companyForumEnabled()) {
    const { CompanyForum } = require('./core/company-forum/service');
    const live = new (require('./core/hub-assistant/live-history').LiveHistory)();
    const loadMeta = id => {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
      const saved = savedSessionMeta(id);
      return saved ? { ...saved, id: saved.hubId || id } : null;
    };
    companyForumBrowser = require('./main/company-forum-browser').createForumBrowser({ BrowserWindow, BaseWindow, session: require('electron').session });
    companyForumService = new CompanyForum({
      dataDir: getHubDataDir(),
      noTimer: process.env.CLAUDE_HUB_FORUM_TIMER === '0',
      browser: companyForumBrowser,
      accountEmail: () => { try { return JSON.parse(require('fs').readFileSync(require('path').join(getHubDataDir(), 'company-assistant', 'settings.json'), 'utf8')).email || ''; } catch { return ''; } },
      createSession: (kind, opts) => sessionOperations.createSession({ kind, opts }),
      sendPrompt: (sessionId, text, clientSubmissionId) => promptOperations.submitPrompt(null, { sessionId, text, clientSubmissionId, waitForCliReady: true }),
      getSession: id => sessionManager.getSession(id),
      getSessionMetadata: loadMeta,
      resumeSession: async id => { const meta = savedSessionMeta(id); return meta ? resumeSession({ ...meta, hubId: id }) : null; },
      isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
      readFinals: meta => { const r = live.read({ ...meta, id: meta.id || meta.hubId, kind: 'claude' }); return r && r.available ? r.records : []; },
      onChanged: () => sendToRenderer('company-forum:changed', {}),
    });
    if (optionalFeatures.get('forum')) companyForumService.start();
    require('./main/ipc/company-forum-handlers').registerCompanyForumIpc(ipcMain, companyForumService, { shell, browser: companyForumBrowser });
  }
} catch (error) { console.error('[company-forum] 论坛未启动：', error.message); }
// 「个人」页（2026-11-14 从 AI HUB-H 迁入）：名字按本机信息自动认（Git 用户名 → Claude 账号名 → 系统用户名），
// 等级与成就按使用量算，数据只留本机；老用户首次打开按会话历史回填；升级和解锁成就时桌宠庆祝。
try {
  profileController = require('./main/profile-controller').createProfileController({
    ipcMain, tap: profileTap, dataDir: getHubDataDir(), sendToRenderer, transcriptTap, app,
    getPet: () => hubPetController,
    debug: isIsolatedHub() && process.env.CLAUDE_HUB_PROFILE_DEBUG === '1',
  });
  if (require('./core/distribution').featureEnabled('hubPet')) profileController.profile.registerFeature('pet');
  profileController.start();
} catch (error) { console.error('[profile] 个人页未启动：', error.message); }
// AI 编排模式（2026-10-04）：编排员通过 hub_orchestrator 工具驱动群聊与交付工作流。
try {
  global.__orchestrationService = require('./main/orchestration/service').createOrchestrationService({
    meetingManager, sessionManager, getHubDataDir, sendToRenderer, logger: console,
    getDispatcher: () => (__testHooks ? __testHooks.dispatcher : groupChatDispatcher),
    getDeliveryEngine: () => global.__deliveryEngine,
    getMembers: meeting => groupChatDispatcher.groupMembersForMeeting(meeting, { includeDormant: true }),
    addMeetingSubInternal,
    ensureMemberReady: (meeting, memberId) => global.__loopEngine?.ensureMemberReady(meeting, memberId),
    // 编排员处理成员故障：重启该成员的 CLI 会话（接着原会话历史）。
    restartSession: id => sessionOperations.restartSession(id),
    // 负责人 interrupt=true：把指示追加进成员正在进行的回合（与群聊插话同一提交闭环）。
    injectPrompt: createRunningInjector({
      sessionManager, transcriptTap, groupChatWatcher: groupChatDispatcher.getGroupChatWatcher(),
    }),
    getDefaults: kind => require('./core/session-creation-defaults').creationDefaults(kind, getHubConfig()),
  });
  require('./main/ipc/orchestration-handlers').registerOrchestrationIpc(ipcMain, () => global.__orchestrationService);
  global.__orchestrationService.start().catch(error => console.error('[orchestration] start failed:', error.message));
} catch (error) { console.error('[orchestration] service unavailable:', error.message); }
// 问一下（2026-11-02）：替用户往 Claude PTY 发 /btw，读终端浮层答案放进右侧抽屉，不进主控上下文。
if (require('./core/distribution').featureEnabled('btwAsk')) try {
  const { createBtwAskService, registerBtwAskIpc } = require('./main/btw-ask/service');
  registerBtwAskIpc(ipcMain, createBtwAskService({ sessionManager, getHubDataDir, sendToRenderer,
    watcher: groupChatDispatcher.getGroupChatWatcher() }));
} catch (error) { console.error('[btw-ask] service unavailable:', error.message); }
const quotaHoldOf = (() => { try { return require('./core/team-quota-hold').createQuotaHold({
  getSession: id => sessionManager.getSession(id),
  quotaRecord: id => claudeQuotaResume.snapshot(id),
  transcriptPath: id => { const s = sessionManager.getSession(id); return s ? (s.transcriptPath || channelCollab.structuredClaudeTranscriptPath(s) || null) : null; },
  // 首次所见证据对应的账号落盘：Hub 重启后不把旧报错绑到换上的新号（R1 P1-4）。
  stateFile: path.join(getHubDataDir(), 'quota-hold', 'state.json'),
  // 当前号用量读数明确有余量（5 小时、7 天都没到 100%）→ 报错属于换号前的旧号；读不到返回 null。
  accountHasRoom: profile => {
    const row = (accountProfileUsage.list().claude || []).find(r => r.profileId === profile);
    const pct = w => (Number.isFinite(w?.pct) ? w.pct : null);
    const a = pct(row?.usage5h), b = pct(row?.usage7d);
    return a === null || b === null ? null : a < 100 && b < 100;
  },
}); } catch (error) { console.warn('[quota-hold] unavailable:', error.message); return null; } })();
if (require('./core/distribution').featureEnabled('leadTeam')) try {
  const teamCommand = path.join(getHubDataDir(), 'team', process.platform === 'win32' ? 'hub-team.cmd' : 'hub-team.sh');
  global.__teamService = require('./main/team/service').createTeamService({
    autoApproveLeadsDefault: true,
    getHubDataDir, sessionManager, sendToRenderer, logger: console, bootGate: bootResumeGate,
    // 前台可信派工链的组队代批；公司版不登记、不运行。
    taskGroups:require('./core/distribution').featureEnabled('accounts')?assistantService?.taskGroups:null,
    onAutoApproved:event=>assistantService?.noteTeamApproval(event),
    // 孤儿转交给负责人的消息明确送达失败：回流前台告警队列（W5，core/hub-assistant/health-wiring.js）。
    onLeadMessageFailed: event => assistantService?.care?.onLeadMessageFailed?.(event),
    // 启动中心「负责人」下拉把当前前台排第一（助理绑定的会话，换会话或换后端后自动跟着变）。
    frontSessionId:()=>assistantService?.store?.get('sessionId')||null,
    // get-hub-config（普通新建）的同一配置源，包含最新默认账号。
    getConfig: () => require('./core/codex-global-account').currentConfig(),
    createSession: request => sessionOperations.createSession(request),
    submitPrompt: (sessionId, text) => promptOperations.submitPrompt(null, { sessionId, text, waitForCliReady: true }),
    // 送达待核对按原生记录对账（负责人 #301）：Claude 终端会话的 transcriptPath，结构化 Claude 按原生 id 推算；其余后端读不到返回 null。
    nativeTranscriptPath: sid => { const s = sessionManager.getSession(sid); return s ? (s.transcriptPath || channelCollab.structuredClaudeTranscriptPath(s) || null) : null; },
    quotaHoldOf,
    injectPrompt: createRunningInjector({ sessionManager, transcriptTap, groupChatWatcher: groupChatDispatcher.getGroupChatWatcher() }),
    restartSession: (id, overrides) => sessionOperations.restartSession(id, overrides || null),
    listAccounts: () => {
      if(require('./core/distribution').target==='company')return require('./main/team/codeagent-accounts').listTeamAccounts({dataDir:getHubDataDir(),sessionManager});
      const usage = accountProfileUsage.list(), claude = usage.claude || [];
      const ranking = require('./core/claude-launch-recommend').rankClaudeAccounts({ accounts: claude, sessions: sessionManager.getAllSessions(),
        flagged: accountRiskStore.reasonMap('claude', claude.map(a => a.profileId)), shared: accountRiskStore.shareMap('claude', claude.map(a => a.profileId)) });
      const pick = claudeAccountStatus();
      return { ...require('./core/team-account-options').teamAccountOptions({ usage, ranking,
        backends:{claude:getHubConfig().claudeBackend,codex:getHubConfig().codexBackend},
        codexProfiles: require('./core/codex-global-account').currentConfig().codexSubscriptionProfiles,
        antigravityProfiles: getHubConfig().antigravitySubscriptionProfiles,
        antigravityDefault: getHubConfig().antigravitySubscriptionProfile,
        claudeDefault: require('./core/codex-global-account').currentConfig().claudeSubscriptionProfile || '',
        sessions: sessionManager.getAllSessions(), isFlagged: (kind, id) => accountRiskStore.reasonOf(kind, id),
        shareOf: (kind, id) => accountRiskStore.shareOf(kind, id), blockedOf: accountBlockedOf,
        penaltyOf: (kind, id) => accountPenaltyStore.penaltyOf(kind, id) }),
        order: pick.order, lowQuota: pick.lowQuota, accountStatus: require('./core/claude-account-pick').describeStatus(pick).accounts };
    },
    commandPath: () => teamCommand,
    persistedSession: id => (require('./main/team/wake').canWakeTeamSession(id, lastPersistedSessions, sessionManager.getSession(id))
      ? lastPersistedSessions.find(item => item?.hubId === id) || null : null),
    // firstLaunch：成员从没开始过对话（开工消息未送达），按原配置首次启动同一身份，不走续接。
    wakeSession: async (id, options = {}) => {
      if (!require('./main/team/wake').canWakeTeamSession(id, lastPersistedSessions, sessionManager.getSession(id))) return false;
      const meta = savedSessionMeta(id);
      if (!meta) return false;
      await resumeSession({ ...meta, hubId: id, ...(options.firstLaunch ? { launchOverrides: { claudeFirstLaunch: true } } : {}) });
      return true;
    },
  });
  // 组队负责人与成员没有挂着的 xterm 应答光标询问：新建、唤醒、重启、恢复都不继承光标（2026-11-07）。
  sessionManager.setBackgroundTerminalPredicate(id => {
    const team = global.__teamService;
    return !!(team && (team.teamOfLead(id) || team.teamOfMember(id)));
  });
  require('./main/team/command-shim').writeTeamCommand(teamCommand, {
    nodeExecutable: process.versions.electron ? process.execPath : 'node', runAsNode: !!process.versions.electron,
    script: path.join(__dirname, 'scripts', 'hub-team.js'),
  });
  // 成员工具权限轻量版（2026-11-23）：成员 hook 经 /api/member-guard 判定，负责人用 hub-team pass 放行。
  global.__memberGuard = require('./main/team/member-guard').createMemberGuard({ getTeamService: () => global.__teamService,
    getSession: id => sessionManager.getSession(id), hubDataDir: getHubDataDir(), isolated: isIsolatedHub(), logger: console });
  global.__teamService.setMemberGuard?.(global.__memberGuard);
  sessionManager.setMemberGuardPredicate?.(id => { const found = global.__teamService?.teamOfMember?.(id); return found ? { access: found.member.access === 'read' ? 'read' : 'write' } : null; });
  // 按名册维护成员标记文件：运行中才入队的会话（hub 子会话、手动挂的成员）也立即经过守卫。
  global.__memberGuard.syncFlags();
  setInterval(() => { try { global.__memberGuard.syncFlags(); } catch {} }, 3000).unref?.();
  require('./main/ipc/team-handlers').registerTeamIpc(ipcMain, () => global.__teamService);
  global.__teamService.start();
} catch (error) { console.error('[team] service unavailable:', error.message); }
// hub 命令（2026-11-22）：任意会话可建会话、点名模型账号、跨会话发话、读进展、等回复；执行复用前台 execute()。
// 依赖前台服务（feature assistant），公司版前台关着，这里不写命令、不起服务。
if (assistantService && require('./core/distribution').featureEnabled('assistant')) try {
  global.__hubCliService = require('./core/hub-cli/service').createHubCliService({ assistant: assistantService, team: global.__teamService || null,
    dataDir: getHubDataDir(), getConfig: () => require('./core/hub-config').getConfig(), quotaHoldOf,
    isAgentTurnActive: id => sessionManager.isAgentTurnActive(id),
    // hub session resolve：结果不明由派它的会话 / 组队负责人代为处置（同 channel:resolve-unknown）。
    resolveChannel: (id, action, card) => channelCollab.resolveUnknownFor(id, action, card),
    describeActivity: id => { const A = require('./core/channel/session-activity'); return A.activityText(A.describe(sessionManager, id)); },
    // W10a 排队回执：结构化明细（是否卡审批、终端最近输出时刻），回执里说人话。
    describeActivityDetail: id => { const A = require('./core/channel/session-activity'); const d = A.describe(sessionManager, id); return { text: A.activityText(d), waiting: !!d?.waiting, waitingText: d?.waitingText || '', structured: !!d?.structured, lastOutputAt: d?.lastOutputAt || 0, phase: d?.phase || null }; },
    // hub session close（2026-11-29）：与侧栏「关闭」同一个可恢复关闭入口。
    closeSession: (id, options) => sessionManager.closeSessionRecoverably(id, options), focusedId: () => sessionManager.focusedSessionId,
    // 卡片「等待回执」：本会话发出、还在等的回复与没送达的消息，变了才推给界面（2026-12-02）。
    onWaitsChanged: waits => sendToRenderer('hub-cli:waits', waits) });
  ipcMain.handle('hub-cli:waits', () => { try { return global.__hubCliService.waits(); } catch { return {}; } });
  global.__teamService?.setHubNotes(global.__hubCliService.teamNotes);
  const hubShim = { nodeExecutable: process.versions.electron ? process.execPath : 'node', runAsNode: !!process.versions.electron,
    script: path.join(__dirname, 'scripts', 'hub.js') };
  require('./main/team/command-shim').writeTeamCommand(path.join(getHubDataDir(), 'team', process.platform === 'win32' ? 'hub.cmd' : 'hub.sh'), hubShim);
  // 会话 PATH 里的 hub（session-manager _applyHubCliEnv 把 team/bin 放到 PATH 最前）。
  require('./main/team/command-shim').writeCommandBin(path.join(getHubDataDir(), 'team', 'bin'), 'hub', hubShim);
  // 组队指路要读的 hub-driver：随包带了就装进各 CLI 的 skill 目录（手放的、改过的不动，core/team-guide.js）。
  try { require('./core/team-guide').installBundled(); } catch (error) { console.warn('[team-guide] 安装 hub-driver 失败：', error.message); }
  // 经 hub 建出的会话与组队成员一样在后台启动、恢复，不继承光标。
  sessionManager.setBackgroundTerminalPredicate(id => {
    const team = global.__teamService;
    return !!((team && (team.teamOfLead(id) || team.teamOfMember(id))) || global.__hubCliService?.isChild(id));
  });
  global.__hubCliService.start();
} catch (error) { console.error('[hub-cli] service unavailable:', error.message); }
// 没有 hub 命令服务（公司版前台关着）时，组队也要有防繁殖护栏：层数按树、自动建出的负责人招人扣每小时名额（2026-12-07 复审 r2 #5）。
if (!global.__hubCliService && global.__teamService) try {
  global.__teamService.setLineageGuard(require('./core/team-lineage-lite').createLiteLineageGuard({ dataDir: getHubDataDir(), team: global.__teamService,
    getConfig: () => require('./core/hub-config').getConfig() }));
} catch (error) { console.error('[team] lineage guard unavailable:', error.message); }
// 「定时」Tab（2026-12-02）：到点唤醒会话、新开会话或后台跑命令 + Hub 自带定时总览；执行复用前台 execute()，按前台助理开关启用。
if (assistantService && require('./core/distribution').featureEnabled('assistant')) try {
  global.__timerTasks = require('./main/timer-tasks-main').setupTimerTasks({ ipcMain, assistantService, getHubDataDir,
    getConfig: () => require('./core/hub-config').getConfig(), getSession: id => sessionManager.getSession(id), getWindow: () => mainWindow });
} catch (error) { console.error('[timer-tasks] 未启动：', error.message); }
// W10a 事件驱动（2026-11-30）：回合结束 / 被停 / 出错 / 后台续跑时立即踢一脚组队队列与 hub 队列，--watch 直接取完成事件正文。
// 注册在 982–1280 行主监听之后，天然排在 sessionManager.noteAgentTurnFinished 之后；只踢不投，定时拍照旧兜底。
for (const evType of ['turn-complete', 'turn-aborted', 'turn-error', 'turn-pending']) {
  transcriptTap.on(evType, ev => {
    try { global.__teamService?.onTurnEvent?.(evType, ev); } catch (error) { console.warn('[team] onTurnEvent', error.message); }
    try { global.__hubCliService?.onTurnEvent?.(evType, ev); } catch (error) { console.warn('[hub-cli] onTurnEvent', error.message); }
  });
}
// 原生 Claude 额度看门狗。同样依赖 sendToPty 的 _deps，所以排在这之后。
claudeQuotaResume.start();
claudeAccountSwitch.start();
// 后台视图录制保留期（2026-12-03 轻量化）：7 天没写过、本进程也没打开的录制库删掉；启动后 3 分钟与每天一次，在 worker 线程里跑。
try {
  require('./core/backstage-retention').scheduleBackstageRetention({ dataDir: getHubDataDir(),
    openFiles: () => require('./core/codex-backstage-store').CodexBackstageStore.openFiles() });
} catch (error) { console.warn('[backstage-retention] 未启动：' + error.message); }
try {
  tokenPlanFallback = require('./main/token-plan-fallback-controller').createTokenPlanFallbackController({
    sessionManager, getConfig: getHubConfig, dataDir: getHubDataDir(),
    restartSession: (id, overrides, options) => sessionOperations.restartSession(id, overrides, options),
    readUsage: () => refreshTokenPlanUsage(true),
    // DeepSeek on Claude Code 是 PTY 会话，改道 / 等待提示经这里推到界面。
    notify: (sessionId, message) => sendToRenderer('session-notice', { sessionId, message, level: 'warning' }),
  });
  // 新建 / 恢复时就改道或等待（额度已知用完）的提示，由 session-manager 发出。
  sessionManager.on('session-notice', event => sendToRenderer('session-notice', event));
  // groupChatWatcher.sendToPty 发送前经它检查：套餐已用完就先把会话改道到 DeepSeek API。
  sessionManager.tokenPlanFallback = tokenPlanFallback;
} catch (error) { console.error('[token-plan-fallback] unavailable:', error.message); }
try {
  softCompact = require('./main/soft-compact-controller').createSoftCompactController({
    sessionManager,
    claimContinue: (id, token = null) => { try { const c = require('./core/auto-resume/claims'); const r = c.claimSession(getHubDataDir(), id, 'soft-compact', { token }); return r.ok ? r : { ...r, label: c.ownerLabel(r.by) }; } catch (error) { return { ok: false, by: 'error', label: '另一条续跑通道', error: error.message }; } },
    releaseContinue: (id, token) => { try { return require('./core/auto-resume/claims').releaseSession(getHubDataDir(), id, token); } catch { return false; } },
    isBusy: (sessionId, stoppedAt) => require('./main/soft-compact-controller').turnStartedSince(sessionManager, sessionId, stoppedAt) || promptOperations.isAssistantSubmissionPending(sessionId),
    quotaPlan: sessionId => claudeQuotaPrecompact?.planFor(sessionId) || null,
    afterQuotaCompact: sessionId => claudeQuotaPrecompact?.afterCompact(sessionId),
    quotaSkipped: async sessionId => claudeQuotaPrecompact?.skippedMarker(sessionId) === true,
    notify: (sessionId, message, level) => sendToRenderer('session-notice', { sessionId, message, level }),
    // [soft-compact] 日志同时落盘（自动续跑 P2：19:17 现场跳过原因只在控制台，事后查不到）。超 1 MB 轮转一份。
    logger: require('./main/soft-compact-controller').diskLogger(path.join(getHubDataDir(), 'logs', 'soft-compact.log')),
    // CodeAgent 的上下文占用只在屏幕右侧 Stats 面板上：PTY 缓冲经无界面 xterm 回放成当前一屏。
    readCodeAgentRows: async sessionId => {
      const entry = sessionManager.sessions?.get?.(sessionId);
      const text = sessionManager.getSessionBuffer(sessionId);
      if (text == null) return null;
      return require('./core/hub-phone/session-chat').renderRows({ text, cols: Number(entry?.pty?.cols) || 120, rows: Number(entry?.pty?.rows) || 30 });
    },
  });
  softCompact.start();
} catch (error) { console.error('[soft-compact] unavailable:', error.message); }
registerClaudeQuotaIpc(ipcMain, claudeQuotaResume);
require('./main/ipc/acp-handlers').registerAcpIpc(ipcMain, {sessionManager});

ipcMain.handle('debug:get-managed-launch-audit', (_event, request = {}) => {
  const sessionId = request && typeof request.sessionId === 'string' ? request.sessionId : null;
  const limit = request && Number.isInteger(Number(request.limit)) ? Number(request.limit) : 100;
  const persisted = inspectManagedLaunchAudit({ sessionId, limit });
  return {
    auditPath: managedLaunchAuditPath(),
    auditHealth: {
      exists: persisted.exists,
      malformedLines: persisted.malformedLines,
      readError: persisted.readError,
    },
    live: sessionManager.getManagedLaunchAudit(sessionId),
    persisted: persisted.records,
  };
});

registerWorkspaceIpc(ipcMain, {
  allowFallbackResume: process.env.HUB_WORKSPACE_E2E_ALLOW_FALLBACK_RESUME === '1',
  dialog,
  getLastPersistedSessions: () => lastPersistedSessions,
  meetingManager,
  sendToRenderer,
  sessionManager,
  shell,
  resumeSession,
  workspaceMigrationSessionIds,
  workspaceService,
});

// --- Dormant session persistence ---
// On boot we read state.json; those entries become dormant (sidebar entries
// with no live PTY). User clicks dormant session → resume-session IPC spawns
// PTY with `claude --resume <ccSessionId>`.
//
// 2026-05-07 maintainer：boot 走 loadAndSelfHeal，扫 sessions/ + meetings/ 目录把孤儿
// 条目（state.json 已丢但 per-id JSON 仍在）合并回来。多 Hub 并发覆盖、
// state.json 损坏、外部清理工具误删这三类灾难都能自我修复。
// Hold the same short transaction as opening a session while boot repairs write.
// Active sessions in other Hubs remain read-only, including title migration.
const bootOwners = sessionManager._openOwners();
const bootState = bootOwners.editSessions([], () => stateStore.loadAndSelfHeal({
  sessionStore, meetingStore,
  canEditSession: session => !bootOwners.owner(session.hubId || session.id),
}));
// loadAndSelfHeal 内部已经把 cleanShutdown 翻成 false（运行中状态），
//   bootWasCleanShutdown 是它额外暴露的"原始盘上值"，告知是否上次优雅退出。
const bootWasClean = !!bootState.bootWasCleanShutdown;
// 冷热分离（core/session-cold-store.js，2026-12-03 #133）：已休眠且 14 天没动的会话存进 state-cold.json，
// 不进每次存盘和界面刷新；主进程这里仍保留全量，按 id 查、搜索、恢复、组队叫醒照旧。
// 回退：config.json runtime.sessionColdStore=false（或环境变量 HUB_SESSION_COLD_STORE=0），下次启动全部回暖。
const sessionColdStore = (() => {
  let enabled = process.env.HUB_SESSION_COLD_STORE !== '0';
  try { if (require('./core/hub-config').readConfigJsonForUpdate()?.runtime?.sessionColdStore === false) enabled = false; } catch {}
  return require('./core/session-cold-store').createColdStore({ dir: path.dirname(stateStore.STATE_FILE), stateFile: stateStore.STATE_FILE, enabled });
})();
let lastPersistedSessions = (() => {
  const all = Array.isArray(bootState.sessions) ? bootState.sessions : [];
  try {
    // 启动时没有在跑的会话；别的 Hub 正打开的不冻（它是那边的活会话）。
    // 群聊成员名单也传进去：丢了 meetingId 的成员要等后面 restoreMissingMeetingIds 才补回，这里按名单先排除。
    const out = sessionColdStore.boot(all, {
      isLive: id => !!bootOwners.owner(id),
      meetings: bootState.meetings,
      teams: global.__teamService?.listTeams?.() || undefined,
    });
    stateStore.setColdStore(sessionColdStore);
    return out;
  } catch (error) {
    console.warn('[cold-store] 启动分冷热失败，本次按全量运行：', error.message);
    return all;
  }
})();
// 休眠会话的资料（2026-11-26 重启续跑事故）：先读每会话一份的备份文件（sid 类字段最新），没有就用总表 state.json 里的那条。
// 每会话文件只覆盖少数会话（11-26 生产 2926 个会话里只有 31 个有文件）；只读文件会把休眠会话误判成「已删除」——
// 重启卡「全部继续」21 个里 12 个因此没发、hub session send 报「目标会话已不存在」、自动续跑与团队叫醒同样找不到。
function savedSessionMeta(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return null;
  // 已被移除（关群聊、移除成员、侧栏删除）的会话：界面下一轮保存前总表里还有旧条目、删文件也可能失败留下残留，
  // 都不能让它复活（审查 P1-4 / 复审 R3）。先挡，再读文件和总表；正常休眠的会话不受影响。
  try { if (stateStore.wasRemovedSession(id)) return null; } catch {}
  const file = require('./core/session-store').loadSessionFile(id, { strict: true });
  if (file) return file;
  let rows = [];
  try { rows = Array.isArray(lastPersistedSessions) ? lastPersistedSessions : []; } catch { rows = []; }
  // 总表按 id 建索引（2026-11-30 卡顿 RSI）：助理定时核对要对 3500+ 个会话逐个取资料，原来每个都线性 find，
  // 一次核对主进程卡约 0.5 s。总表数组只会整体替换（setLastPersistedSessions），条目原地改字段不影响索引；
  // 数组换了或长度变了就重建。索引挂在函数自身上，函数单独拿出来跑（单测）也成立。
  let row = null;
  if (rows.length) {
    let index = savedSessionMeta._rowIndex;
    if (!index || index.rows !== rows || index.size !== rows.length) {
      const map = new Map();
      for (const s of rows) { const key = s && (s.hubId || s.id); if (key && !map.has(key)) map.set(key, s); }
      index = savedSessionMeta._rowIndex = { rows, map, size: rows.length };
    }
    row = index.map.get(id) || null;
  }
  return row ? { ...row, hubId: row.hubId || id } : null;
}
// 2026-07-29 三方审查（Kimi 发现）：healPersistedCwds 自 2026-05 引入以来只被 import、
// 里存的还是旧路径，唤醒这类休眠会话会静默回落 Home（见 session-manager 的 cwdFellBack）。
// transcript 的 jsonl 头里存着 CLI 当时真正用过的 cwd；只有该目录现在仍真实存在时
// 才能用于自愈（归档复制不会改写 jsonl，里面也可能是已经失效的旧 scratch）。
//
// 注意适用范围：它靠 ccSessionId 定位 transcript，所以只覆盖 Claude / DeepSeek。
// Codex 有 rollout 元数据、Kimi 有 session_index 各自对账，回落留痕才是它们的兜底。
// healPersistedCwds 就地改内存对象；修正成功后用完整 boot snapshot 异步落盘，避免用户
// 什么都不操作就退出时修复丢失。不能传历史语义不明的局部 state，这里显式带齐
// meetings / immersiveByMeeting，和正常持久化路径保持同一数据面。
// 只对账「可疑」的那些，不全量扫：实测 920 条会话全量对账要 873 ms，而 Hub 启动链上
// 加一秒同步 IO 是这仓库的头号痛点，不值得。可疑 = ①cwd 已不存在（迁移遗留）
// ②cwd 正好是 Home（回落的落点，最可能是被静默改写的）。实测这两类合计只有个位数。
// healPersistedCwds 是就地改对象，传子集同样会改到 lastPersistedSessions 里的那批引用。
try {
  const homeDir = path.resolve(process.env.USERPROFILE || process.env.HOME || '.').toLowerCase();
  const suspect = lastPersistedSessions.filter(s => {
    if (!s || !s.ccSessionId || !s.cwd) return false;
    if (bootOwners.owner(s.hubId || s.id)) return false;
    if (path.resolve(s.cwd).toLowerCase() === homeDir) return true;
    try { return !fs.statSync(s.cwd).isDirectory(); } catch { return true; }
  });
  const healed = suspect.length ? healPersistedCwds(suspect) : 0;
  if (healed > 0) {
    stateStore.save({
      version: 1,
      cleanShutdown: false,
      sessions: lastPersistedSessions,
      meetings: Array.isArray(bootState.meetings) ? bootState.meetings : [],
      immersiveByMeeting: (bootState.immersiveByMeeting && typeof bootState.immersiveByMeeting === 'object')
        ? bootState.immersiveByMeeting : {},
    });
    console.log(`[群聊] boot cwd 自愈：${suspect.length} 条可疑中修正 ${healed} 条（已排队持久化）`);
  }
} catch (error) {
  console.warn('[群聊] healPersistedCwds failed:', error && error.message);
}
// Card optimization Task 9（2026-05-01）— 沉浸/调试模式 per-meeting 状态（持久化）
//   key = meetingId，value = boolean（true=沉浸，false=调试）。
//   每个 stateStore.save 调用都把这份 dict 一起写回，避免被覆盖。
let _immersiveByMeeting = (bootState.immersiveByMeeting && typeof bootState.immersiveByMeeting === 'object')
  ? bootState.immersiveByMeeting : {};
const bootMeetings = Array.isArray(bootState.meetings) ? bootState.meetings : [];
const repairedMemberships = require('./core/session-meeting-membership.js')
  .restoreMissingMeetingIds(lastPersistedSessions.filter(s => !bootOwners.owner(s.hubId || s.id)), bootMeetings);
if (repairedMemberships.length) {
  console.info(`[sessions] restored ${repairedMemberships.length} missing meeting membership(s)`);
  for (const id of repairedMemberships) {
    try {
      bootOwners.editClosed(id, () => {
        const latest = sessionStore.loadSessionFile(id, { strict: true });
        const repaired = lastPersistedSessions.find(s => s.hubId === id);
        if (latest && repaired) sessionStore.saveSessionFile(id, { ...latest, meetingId: repaired.meetingId });
      });
    } catch (error) {
      if (error.code !== 'SESSION_OCCUPIED') console.warn('[sessions] membership repair failed:', error.message);
    }
  }
}
let lastPersistedMeetings = bootMeetings;
for (const m of bootMeetings) {
  meetingManager.restoreMeeting(m);
}
const { meetingMemberTitlePatch, createMeetingMemberTitleSync } = require('./core/meeting-member-titles');
meetingMemberTitleSync = createMeetingMemberTitleSync({
  getMeeting: id => meetingManager.getMeeting(id),
  readSession: id => sessionManager.getSession(id) || lastPersistedSessions.find(s => (s.hubId || s.id) === id),
  writeSession: id => {
    const live = sessionManager.getSession(id);
    if (live) {
      if (isSessionViewer(live)) return null;
      const current = sessionManager.getSession(id);
      const freshPatch = meetingMemberTitlePatch(current, meetingManager.getMeeting(current?.meetingId));
      if (!freshPatch) return null;
      const updated = sessionManager.updateSessionMeta(id, freshPatch);
      if (updated) sessionStore.markDirty(id, updated);
      return updated;
    }
    return bootOwners.editClosed(id, () => {
      const known = lastPersistedSessions.find(s => (s.hubId || s.id) === id);
      if (!known) return null;
      const stored = sessionStore.loadSessionFile(id, { strict: true }) || known;
      const freshPatch = meetingMemberTitlePatch(stored, meetingManager.getMeeting(stored.meetingId));
      if (!freshPatch) return null;
      sessionStore.saveSessionFile(id, { ...stored, ...freshPatch });
      Object.assign(known, freshPatch);
      return { ...known, id, status: 'dormant' };
    });
  },
  publish: sendToRenderer,
});
// Sidebar derives unopened history labels; only actual title/member changes or
// an opened session write metadata through the ownership-protected sync above.
for (const meeting of meetingManager.getAllMeetings()) meetingMemberTitleSync.rememberMeeting(meeting);
// 2026-09-28: one workflow engine. Idle legacy rooms move to the delivery
// engine once; rooms with a recent unfinished legacy task stay until it ends.
try { require('./core/delivery-migration').migrateAll({ meetingManager, dataDir: getHubDataDir(), logger: console }); }
catch (error) { console.error('[workflow-migration] failed:', error); }

registerMeetingTimelineIpc(ipcMain, {
  meetingManager,
  sendToRenderer,
});

function buildSessionSearchSnapshot() {
  // 组队服务还没就绪或读取出错时沿用上一份名单：名单一空，几百个成员会话会被移进移出、整批重建。
  let subordinate = buildSessionSearchSnapshot.lastSubordinate || null;
  if (global.__teamService && global.__hubCliService) {
    try {
      subordinate = require('./core/session-hierarchy')
        .subordinateSessionIdsFromServices(global.__teamService, global.__hubCliService);
      buildSessionSearchSnapshot.lastSubordinate = subordinate;
    } catch (error) { console.warn('[session-search] member list unavailable:', error && error.message); }
  }
  const sessionsById = new Map();
  for (const session of lastPersistedSessions || []) {
    const id = session && (session.hubId || session.id);
    if (id) sessionsById.set(String(id), { ...session, hubId: String(id), status: 'dormant' });
  }
  for (const session of sessionManager.getAllSessions()) {
    const id = session && (session.hubId || session.id);
    if (id) sessionsById.set(String(id), { ...sessionsById.get(String(id)), ...session, hubId: String(id) });
  }
  if (subordinate && subordinate.size) {
    for (const [id, session] of sessionsById) if (subordinate.has(id)) sessionsById.set(id, { ...session, searchExcluded: true });
  }
  return {
    sessions: [...sessionsById.values()],
    meetings: typeof meetingManager.getSearchMetadata === 'function'
      ? meetingManager.getSearchMetadata()
      : [],
  };
}

registerArchiveIpc(ipcMain, {
  searchService: sessionSearchService,
  getSearchSnapshot: buildSessionSearchSnapshot,
  getExcludedHubSessionIds: () => require('./core/session-hierarchy')
    .subordinateSessionIdsFromServices(global.__teamService, global.__hubCliService),
});
const sessionReferenceIpc = registerSessionReferenceIpc(ipcMain, {
  searchService: sessionSearchService,
  getSearchSnapshot: buildSessionSearchSnapshot,
  getMeeting: meetingId => meetingManager.getMeeting(meetingId),
  onResolved: (filePath, sessionId) => referenceHandoff.noteResolved(filePath, sessionId),
});
// 右键「分享给同事」（2026-12-01）：复用引用会话的解析，生成给同事 Agent 的 md + 人话卡片网页。
registerSessionShareIpc(ipcMain, {
  resolveReference: sessionReferenceIpc.resolve,
  // 号池里按额度推荐的顺序给账号环境：先借该号最近活跃会话的运行目录（令牌在那里刷新，登录目录的凭据常已过期），
  // 不够再退回登录目录。环境构造沿用会话启动口径（账号网络出口 + 运行目录变量），专用出口配置缺失的号直接跳过，绝不退到公共代理。
  claudeEnvCandidates: () => {
    const status = claudeAccountStatus();
    const ids = [...new Set([status.recommendedId, ...(status.order || [])].filter(Boolean))];
    const config = getHubConfig();
    const tools = require('./core/claude-subscription-profiles');
    const share = require('./core/session-share');
    const { sideEnv } = require('./core/claude-native-btw');
    const labels = new Map((status.rows || []).map(r => [r.id, r.label]));
    const out = [];
    for (const c of share.claudeSessionCandidates(sessionManager.getAllSessions(), { profileOrder: ids })) {
      try { out.push({ label: labels.get(c.claudeProfile) || c.claudeProfile, env: share.runtimeEnvFor(c, { config }) }); }
      catch (error) { console.warn('[session-share] skip runtime ' + c.claudeProfile + ':', error && error.message); }
    }
    for (const id of ids) {
      if (out.length >= 3) break;
      try { out.push({ label: labels.get(id) || id, env: sideEnv({ claudeConfigDir: tools.resolveProfile(config, id).home, claudeProfile: id }, process.env, { config }) }); }
      catch (error) { console.warn('[session-share] skip account ' + id + ':', error && error.message); }
    }
    // 号池有号却一个都没过出口核验：停下，不退到默认环境（Codex 三审）。只有真没号池时才由调用方用默认登录。
    if (ids.length && !out.length) throw new Error('号池里的账号都没能确认网络出口');
    return out;
  },
});
// Let the renderer and hook server finish their latency-sensitive boot path
// before the worker starts walking transcript directories. Querying search
// earlier still starts the same worker on demand and reports visible progress.
//
// 2026-09-19: five seconds landed squarely on the first prompt of a session —
// the walk covers ~17 GB of provider transcripts, and the user feels it as the
// window stalling just as they start typing. Nothing is lost by waiting: the
// title layer answers from renderer memory throughout, and an explicit search
// still starts the worker immediately.
const sessionSearchPrewarmDelayMs = Math.max(
  250,
  Number(process.env.HUB_SESSION_SEARCH_PREWARM_DELAY_MS) || 30_000,
);
// The first full walk is the one heavy piece of work Hub does on its own
// initiative, so it yields to the user rather than competing with them. A
// prompt just sent means the model is answering and the disk is busy; the walk
// waits for a gap. The wait is capped so a continuously busy Hub still gets its
// index built instead of deferring forever.
let lastPromptSubmittedAt = 0;
const SEARCH_IDLE_GAP_MS = Math.max(0, Number(process.env.HUB_SESSION_SEARCH_IDLE_GAP_MS) || 30_000);
const SEARCH_IDLE_MAX_WAIT_MS = Math.max(
  SEARCH_IDLE_GAP_MS,
  Number(process.env.HUB_SESSION_SEARCH_IDLE_MAX_WAIT_MS) || 5 * 60_000,
);
const delayMs = ms => new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
async function waitForSearchIdle() {
  const deadline = Date.now() + SEARCH_IDLE_MAX_WAIT_MS;
  for (;;) {
    const quietFor = Date.now() - lastPromptSubmittedAt;
    if (quietFor >= SEARCH_IDLE_GAP_MS || Date.now() >= deadline) return;
    await delayMs(Math.min(SEARCH_IDLE_GAP_MS - quietFor, 5_000, Math.max(0, deadline - Date.now())));
  }
}
// 第一次全量建索引之前先等电脑键鼠闲置（见 core/session-search-first-build.js）；建好过就直接返回。
async function waitForSearchFirstBuildIdle() {
  if (!sessionSearchService.backgroundHeld) return;
  searchEventLog('search-index-wait-idle', { idleSec: searchFirstBuildIdleSec });
  const waited = await searchFirstBuild.waitForUserIdle({
    getIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    idleSec: searchFirstBuildIdleSec,
    delay: delayMs,
    shouldStop: () => !sessionSearchService.backgroundHeld,
  });
  searchEventLog('search-index-first-build-start', { waitedSec: Math.round(waited.waitedMs / 1000), idleSec: waited.idleSec, ...(waited.stopped ? { by: 'user-search' } : {}) });
  sessionSearchService.releaseBackground();
}
const sessionSearchPrewarmTimer = setTimeout(() => {
  void (async () => {
    await waitForSearchFirstBuildIdle();
    await waitForSearchIdle();
    sessionSearchService.startMaintenance(buildSessionSearchSnapshot);
  })().catch(error => {
    console.warn('[session-search] background maintenance failed:', error && error.message);
  });
}, sessionSearchPrewarmDelayMs);
sessionSearchPrewarmTimer.unref?.();
// Persistent source watchers cover external CLI saves too. Semantic events
// coalesce into the same background queue; the engine owns the shared writer lease.
for (const event of ['turn-complete', 'prompt-submitted', 'turn-aborted', 'turn-error', 'session-bound']) {
  transcriptTap.on(event, payload => sessionSearchService.queueRefresh(buildSessionSearchSnapshot, payload?.hubSessionId || event));
}
transcriptTap.on('prompt-submitted', () => { lastPromptSubmittedAt = Date.now(); });

// 2026-05-07：loadAndSelfHeal 内部已经写过一次 cleanShutdown=false 的快照，
//   这里不再重复写。原本的"flip flag immediately on boot"语义由 selfHeal 承担。

// 跟踪上一次 persist 的 hubId/meetingId 集合，用于 diff 出"用户主动移除"的条目。
//   stateStore.markRemovedSession 把 id 推到 state-store 的 removed set，
//   merge 时显式删除——不依赖"内存里没有 = 删了"，避免多 Hub 启动期间互相把对方
//   未感知到的条目抹掉。
// 只记热会话：界面的存盘清单里本来就没有冷会话，不能把它们当「这轮缺席 = 已删除」。
let _lastPersistedSessionIds = new Set(lastPersistedSessions.map(s => s.hubId).filter(id => id && !sessionColdStore.isCold(id)));
let _lastPersistedMeetingIds = new Set(bootMeetings.map(m => m && m.id).filter(Boolean));
try { progressCards?.tick?.(); } catch {}

registerPersistenceIpc(ipcMain, {
  sessionManager,
  bootWasClean,
  getLiveSession: id => sessionManager.getSession(id),
  getImmersiveByMeeting: () => _immersiveByMeeting,
  getLastPersistedMeetingIds: () => _lastPersistedMeetingIds,
  getLastPersistedMeetings: () => lastPersistedMeetings,
  getLastPersistedSessionIds: () => _lastPersistedSessionIds,
  getLastPersistedSessions: () => lastPersistedSessions,
  meetingManager,
  meetingStore,
  sessionStore,
  setLastPersistedMeetingIds: (ids) => { _lastPersistedMeetingIds = ids; },
  setLastPersistedMeetings: (meetings) => { lastPersistedMeetings = meetings; },
  setLastPersistedSessionIds: (ids) => { _lastPersistedSessionIds = ids; },
  setLastPersistedSessions: (sessions) => { lastPersistedSessions = sessionColdStore.withCold(sessions); },
  sessionColdStore,
  stateStore,
});

registerResumeSessionIpc(ipcMain, { resumeSession });

const hubRestart = require('./main/ipc/hub-restart-handlers').registerHubRestartIpc(ipcMain, {
  app, sessionManager, meetingManager, sessionStore, stateStore, getHubDataDir,
  resumeSession, groupChatDispatcher, sendToRenderer, shutdown:beginGracefulHubShutdown, transcriptTap,
  onBackgroundRestore: id => autoResume?.expectBackground(id),  // 返回撤销函数：恢复失败时立刻撤掉
  relaunchHub: relaunchHubClean, bootGate: bootResumeGate,
  flushState:clean => stateStore.saveForRestart({version:1,cleanShutdown:clean,
    sessions:lastPersistedSessions,meetings:meetingManager.getAllMeetings(),immersiveByMeeting:_immersiveByMeeting}),
});

const imageDir = path.join(getHubDataDir(), 'images');
registerAppUtilityIpc(ipcMain, {
  clipboard,
  crypto,
  fs,
  getHookPort: () => hookPort,
  getMainWindow: () => mainWindow,
  getNetworkEgressStatus: options => networkEgressMonitor.getStatus(options),
  acknowledgeNetworkEgressChange: () => networkEgressMonitor.acknowledgeForeignChange(),
  imageDir,
  path,
  app,
  vpnTrafficDir: path.join(getHubDataDir(), 'traffic'),
});

// 全机残留回收。多个 Hub 实例共用同一个数据目录，所以任何一个实例打开这张卡片
// 看到的都是「整台电脑」的情况，而不只是自己名下那点进程。
// v1 只读：出清单 + 生成可审阅的预演脚本，Hub 自己不杀任何进程。
registerProcessReclaimIpc(ipcMain, {
  getSessionManager: () => sessionManager,
  getDataDir: () => getHubDataDir(),
  logger: console,
});

// 底部状态条 CPU/内存/硬盘区点开的「释放内存」面板：按会话认领进程，结束残留或休眠空闲会话。
registerMemoryReleaseIpc(ipcMain, {
  app,
  appVersion: app.getVersion(),
  dataDir: getHubDataDir(),
  getSessionManager: () => sessionManager,
  logger: console,
});
registerDesktopOrganizerIpc(ipcMain, { dataDir: getHubDataDir(), shell });
registerDiskReleaseIpc(ipcMain, {
  app,
  dataDir: getHubDataDir(),
});

// 驾驶舱 UI 删了，但这个服务还留着：工作台「最近文件」卡的 Git 变更来自它的 overview。
const workbenchOperationsService = createWorkbenchOperationsService({
  dataDir: getHubDataDir(),
  getConfig: getHubConfig,
});
registerWorkbenchOperationsIpc(ipcMain, {
  service: workbenchOperationsService,
  logger: console,
});

registerPathIpc(ipcMain);
ipcMain.handle('community:setup', () => require('./core/community-setup').inspectSetupAsync({ packaged: app.isPackaged }));

// --- Hook HTTP server ---
// Receives POSTs from ~/.claude/scripts/session-hub-hook.py when Claude Code
// fires lifecycle hooks. Forwards compact observations to the renderer's
// RuntimeTruth reducer; the hook request never blocks on transcript parsing
// except for the final Stop preview fallback.
let hubAccountsService = null;
const hookServer = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');

  // 社区版的 hook 由 PowerShell 原样转发 CLI 的载荷（scripts/session-hub-hook.ps1），
  // 字段提取在这里做（core/hook-payload.js），之后与 Python 版走同一条处理路径。
  const rawHookEvent = req.method === 'POST' && /^\/api\/hook-raw\/[a-z-]+$/.test(req.url)
    ? req.url.slice('/api/hook-raw/'.length) : null;
  if (rawHookEvent) req.url = '/api/hook/' + rawHookEvent;
  const isHook = req.method === 'POST' && req.url.startsWith('/api/hook/');
  const isStatus = req.method === 'POST' && req.url === '/api/status';
  const isNativeOwnership = req.method === 'POST' && req.url === '/api/native-ownership';
  const isResearchAccount = false;
  // 2026-05-16 maintainer：防卡死 — 外部 HTTP 救援入口，tools/hub-escape.ps1 调
  const isEscapeHome = req.method === 'POST' && req.url === '/api/escape-home';
  // 网页圆桌 MCP（core/web-roundtable）经这里用「AI 网页」的登录提问（2026-10-28）。令牌在 Hub 控制文件里，只有本机同一用户能读。
  const isWebAsk = req.method === 'POST' && ['/api/web-ask', '/api/web-ask-status', '/api/web-ask-collect'].includes(req.url);
  // 负责人组队（main/team/service.js）：令牌是会话环境变量 CLAUDE_HUB_TOKEN，调用者是 CLAUDE_HUB_SESSION_ID。
  const isTeam = req.method === 'POST' && req.url === '/api/team';
  // hub 命令（core/hub-cli，2026-11-22）：同一套会话身份；公司版不起服务，返回 503。
  const isHubCli = req.method === 'POST' && req.url === '/api/hub';
  // 成员工具权限轻量版（main/team/member-guard.js）：成员的同步 PreToolUse hook 问这里放不放行。
  const isMemberGuard = req.method === 'POST' && req.url === '/api/member-guard';
  const isResearchFetch = false;
  // plan 2026-05-05 阶段 0: 群聊记忆 MCP 回调（loopback）。
  if (!isHook && !isStatus && !isResearchFetch && !isEscapeHome && !isNativeOwnership && !isResearchAccount && !isWebAsk && !isTeam && !isHubCli && !isMemberGuard) {
    res.writeHead(404); res.end('{}'); return;
  }

  // Cap body size at 16KB — statusline payloads are tiny, hooks tinier.
  // Raw hook payloads are untruncated CLI JSON (tool output included), so they
  // get a larger cap and are decoded once, after all chunks arrive.
  if (rawHookEvent && String(req.headers['x-hub-token'] || '') !== HOOK_TOKEN) {
    res.writeHead(403); res.end('{}'); req.resume(); return;
  }
  let body = '';
  const rawChunks = [];
  let rawBytes = 0;
  let tooBig = false;
  req.on('data', (c) => {
    if (tooBig) return;
    if (rawHookEvent) {
      rawBytes += c.length;
      if (rawBytes > 8 * 1024 * 1024) { tooBig = true; return; }
      rawChunks.push(c);
      return;
    }
    // 网页提问的问题最长 12 万字，单独放宽到 1MB。
    if (body.length + c.length > (isWebAsk ? 1024 * 1024 : (isTeam || isHubCli) ? 256 * 1024 : isMemberGuard ? 64 * 1024 : 16384)) { tooBig = true; return; }
    body += c;
  });
  req.on('end', async () => {
    if (tooBig) { res.writeHead(413); res.end('{}'); return; }
    let parsed;
    if (rawHookEvent) {
      parsed = require('./core/hook-payload').normalizeHookPayload(rawHookEvent, Buffer.concat(rawChunks), {
        sessionId: String(req.headers['x-hub-session'] || ''),
        token: String(req.headers['x-hub-token'] || ''),
        codexAccountAttempt: String(req.headers['x-hub-codex-account-attempt'] || ''),
      });
      if (!parsed) { res.writeHead(200); res.end('{}'); return; }
    } else {
      try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
    }
    if (isTeam) {
      const response = await require('./main/team/route').handleTeamRequest({ parsed, hookToken: HOOK_TOKEN, teamTokenFor, service: global.__teamService });
      res.writeHead(response.statusCode); res.end(JSON.stringify(response.body));
      return;
    }
    if (isHubCli) {
      const response = await require('./main/team/route').handleTeamRequest({ parsed, hookToken: HOOK_TOKEN, teamTokenFor, service: global.__hubCliService, label: 'Hub ', unavailable: '这台 Hub 没有开放 hub 命令（公司版或前台服务没启动）' });
      res.writeHead(response.statusCode); res.end(JSON.stringify(response.body));
      return;
    }
    if (isWebAsk) {
      if (parsed.token !== HOOK_TOKEN) { res.writeHead(403); res.end('{}'); return; }
      if (!webRoundtable) { res.writeHead(503); res.end(JSON.stringify({ error: 'AI 网页没有启动' })); return; }
      try {
        const result = req.url === '/api/web-ask' ? webRoundtable.askOne({ provider: String(parsed.provider || ''), prompt: parsed.prompt, url: String(parsed.url || ''), member: String(parsed.member || '') })
          : req.url === '/api/web-ask-collect' ? await webRoundtable.askCollect({ id: String(parsed.id || ''), force: parsed.force === true })
          : webRoundtable.askStatus({ id: String(parsed.id || '') });
        res.writeHead(200); res.end(JSON.stringify(result));
      } catch (e) { res.writeHead(e && e.code === 'WEB_OWNER' ? 409 : 400); res.end(JSON.stringify({ error: String((e && e.message) || e), code: e && e.code })); }
      return;
    }
    if (isNativeOwnership) {
      if (parsed.token !== HOOK_TOKEN) { res.writeHead(403); res.end('{}'); return; }
      // Main owns these identities. A restore must not wake every other
      // renderer or serialize its full session catalogue and prompt drafts.
      const sessions = [...sessionManager.sessions.values()].map(({info:s,pty}) => ({
        id:s.id, kind:s.kind, codexSid:s.codexSid, ccSessionId:s.ccSessionId, runtimeBackend:s.runtimeBackend,
        sharedRuntime:pty?.sharedRuntime===true,
      }));
      res.writeHead(200); res.end(JSON.stringify({ pid:process.pid, sessions })); return;
    }
    // 2026-05-16 maintainer：外部 HTTP 救援 — tools/hub-escape.ps1 调这条路由触发 escapeToHome()
    if (isEscapeHome) {
      if (parsed.token !== HOOK_TOKEN) {
        console.warn('[escape-home] 403 wrong token from', req.socket && req.socket.remoteAddress);
        res.writeHead(403); res.end('{}'); return;
      }
      // 检查 renderer 真的可达 — mainWindow.isDestroyed() 不够，renderer 进程 crash 时
      // webContents.send 会静默 drop。这种场景下回 503 让 ps1 提示"需手动重启 Hub"。
      const rendererReachable = mainWindow && !mainWindow.isDestroyed()
        && mainWindow.webContents && !mainWindow.webContents.isCrashed();
      if (!rendererReachable) {
        console.warn('[escape-home] renderer unreachable (destroyed or crashed) — endpoint returns 503');
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, pid: process.pid, error: 'renderer unreachable' }));
        return;
      }
      console.log('[escape-home] HTTP triggered');
      // 2026-05-17 maintainer：主 webContents 可能已被外部 URL navigate 走（renderer 跑的
      //   是远程网页，preload IPC 失效，sendToRenderer('escape-home') 收不到）。
      //   此时直接 loadFile 拉回 index.html — Hub 主进程没死，session 子进程没丢，
      //   只是 renderer 重新初始化从 state.json 恢复。
      const currentUrl = mainWindow.webContents.getURL();
      const navigatedAway = !currentUrl.startsWith('file:') || !currentUrl.includes('/renderer/index.html');
      if (navigatedAway) {
        console.warn('[escape-home] main webContents has been navigated to', currentUrl, '→ loadFile back to index.html');
        hangStackOptIn?.arm();
        mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, pid: process.pid, recovered: 'loadFile', from: currentUrl }));
        return;
      }
      sendToRenderer('escape-home');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, pid: process.pid }));
      return;
    }
    if (parsed.token !== HOOK_TOKEN) {
      res.writeHead(403); res.end('{}'); return;
    }
    if (isMemberGuard) {
      // 判定出任何错都放行（误拦代价大于漏拦）；非组队成员直接放行。
      let verdict = { decision: 'allow' };
      try { if (global.__memberGuard && typeof parsed.sessionId === 'string') verdict = await global.__memberGuard.check(parsed); }
      catch (error) { console.warn('[member-guard] 判定失败，放行:', error && error.message); }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(verdict)); return;
    }
    const hookTargetSession = parsed.sessionId ? sessionManager.getSession(parsed.sessionId) : null;
    // Instruction receipts are observability only, never native turn authority.
    if(isHook && req.url==='/api/hook/instructions-loaded') {
      try {
        const accepted=await sessionManager.memoryService?.nativeEvidence.loaded(hookTargetSession,parsed);
        res.writeHead(accepted?200:202,{'Content-Type':'application/json'});res.end(JSON.stringify({accepted:!!accepted}));
      } catch(error) {console.error('[memory] instruction hook failed:',error);res.writeHead(500);res.end('{"error":"instruction-receipt-failed"}');}
      return;
    }
    if (isHook && hookTargetSession && isPtyCodexSession(hookTargetSession)) {
      let outcome;
      try { outcome = await handleCodexPtyHook(hookTargetSession, req.url.slice('/api/hook/'.length), parsed); }
      catch (error) {
        console.error('[codex hook] handling failed:', error);
        res.writeHead(500); res.end('{"error":"codex-hook-failed"}'); return;
      }
      res.writeHead(outcome && outcome.ignored ? 202 : 200); res.end(JSON.stringify(outcome || {})); return;
    }
    if (hookTargetSession && require('./core/codex-native-runtime').isCodexSession(hookTargetSession)) {
      res.writeHead(202); res.end('{"ignored":"codex-native-only"}'); return;
    }
    if (isHook && hookTargetSession?.runtimeBackend === 'claude-stream-json') {
      // 状态以结构化协议为准；但自动续跑的信号（后台任务快照、CLI 重开、等用户、鉴权失败）只有 hook 带，照样记上。
      try { channelCollab.feedStructuredHook(req.url.slice('/api/hook/'.length), parsed, hookTargetSession, Date.now()); }
      catch (error) { console.warn('[auto-resume] 结构化 hook 记录失败', error && error.message); }
      res.writeHead(202); res.end('{"ignored":"native-protocol-authority"}'); return;
    }
    if (parsed.sessionId && hookTargetSession) {
      if (isHook) {
        const event = req.url.slice('/api/hook/'.length);
        const eventAt = Date.now();
        let boundClaudeSessionId = String(hookTargetSession.ccSessionId || '');
        const incomingClaudeSessionId = String(parsed.claudeSessionId || '');
        if (!parsed.agentId) {
          const identityRejected = codeAgentIdentityRejection(parsed.sessionId, hookTargetSession, {
            ccSessionId: incomingClaudeSessionId, transcriptPath: parsed.transcriptPath,
          });
          if (identityRejected) {
            console.warn(`[codeagent hook] ignored ${identityRejected} for ${parsed.sessionId.slice(0, 8)} (${event})`);
            res.writeHead(202); res.end(JSON.stringify({ ignored: identityRejected })); return;
          }
        }
        let initialCwdMismatch = false;
        let initialTranscriptBucketMismatch = false;
        if (!boundClaudeSessionId && parsed.cwd && hookTargetSession.cwd) {
          try { initialCwdMismatch = !sameWorkDir(parsed.cwd, hookTargetSession.cwd); } catch {}
        }
        if (!boundClaudeSessionId && parsed.transcriptPath && hookTargetSession.cwd) {
          try { initialTranscriptBucketMismatch = !transcriptBucketMatches(parsed.transcriptPath, hookTargetSession.cwd); } catch {}
        }
        // 待绑定期间（新建、分支、没有记录可恢复的重启），工作目录与记录所在目录都对得上的第一个
        // 顶层 hook 才能绑定；分支不接受父身份，编号必须与记录文件一致。绑定成功后再撤销 pending。
        // 子代理（agentId）和在会话里另起的 CLI（目录不同）不会被当成本人。
        if (hookTargetSession.codeagentIdentityPending === true && isCodeAgentKind(hookTargetSession.kind)
            && !parsed.agentId && incomingClaudeSessionId && hookTargetSession.cwd) {
          let sameCwd = false;
          let sameBucket = !parsed.transcriptPath;
          try { sameCwd = !parsed.cwd || sameWorkDir(parsed.cwd, hookTargetSession.cwd); } catch {}
          try { if (parsed.transcriptPath) sameBucket = transcriptBucketMatches(parsed.transcriptPath, hookTargetSession.cwd); } catch {}
          if (sameCwd && sameBucket) {
            const bound = updateSessionTranscriptBinding(parsed.sessionId, {
              ccSessionId: incomingClaudeSessionId, transcriptPath: parsed.transcriptPath, cwd: parsed.cwd,
              codeagentIdentityPending: false,
            });
            if (bound && bound.ccSessionId === incomingClaudeSessionId) {
              boundClaudeSessionId = incomingClaudeSessionId;
              console.log(`[codeagent hook] ${parsed.sessionId.slice(0, 8)} bound to CLI identity ${incomingClaudeSessionId.slice(0, 8)} (${event})`);
              if (parsed.transcriptPath) void transcriptTap.watchClaudeTranscript(parsed.sessionId, parsed.transcriptPath, { turnId: null, newTurn: false });
              if (event === 'session-start') { res.writeHead(200); res.end(JSON.stringify({ ok: true, identity: 'bound' })); return; }
            } else {
              sessionManager.updateSessionMeta(parsed.sessionId, { codeagentIdentityPending: true });
            }
          }
        }
        // PTY Claude 的身份生命周期：/clear、/resume、退出后重启都会换 session_id。
        // 只有当前绑定的会话先发出 SessionEnd，随后的新 SessionStart 才允许改绑；
        // 其余不同 id 的事件照旧按嵌套进程/子代理拒收（core/claude-identity-switch.js）。
        // /compact 的提交确认。PreCompact 是周期开始，带 trigger、custom_instructions（/compact 的参数）
        // 和 prompt_id；压缩完成后的 SessionStart(source=compact) 是同一周期（同一 prompt_id）的结束。
        // 谁被确认由 core/claude-local-command-acks 按参数与周期决定（R7）。不转给 renderer。
        const compactSignal = hookTargetSession.agentRuntime === 'pty' && !parsed.agentId
          && (event === 'pre-compact' || (event === 'session-start' && parsed.source === 'compact'))
          && (!boundClaudeSessionId || incomingClaudeSessionId === boundClaudeSessionId);
        if (compactSignal) {
          sessionManager.emit('claude-local-command-ack', {
            sessionId: parsed.sessionId, command: 'compact',
            phase: event === 'pre-compact' ? 'start' : 'end',
            cycleId: parsed.promptId || null,
            args: event === 'pre-compact' && typeof parsed.customInstructions === 'string' ? parsed.customInstructions : null,
            trigger: parsed.trigger || null,
          });
        }
        if (event === 'pre-compact') { res.writeHead(200); res.end('{"ok":true}'); return; }
        if ((event === 'session-start' || event === 'session-end') && hookTargetSession.agentRuntime === 'pty') {
          const verdict = claudeIdentitySwitch.observe(parsed.sessionId, {
            event, boundId: boundClaudeSessionId, incomingId: incomingClaudeSessionId,
            source: parsed.source || null, reason: parsed.reason || null, agentId: parsed.agentId || null,
            promptId: parsed.promptId || null,
          });
          if (verdict.action === 'rebind') {
            const updated = updateSessionTranscriptBinding(parsed.sessionId, {
              ccSessionId: incomingClaudeSessionId, transcriptPath: parsed.transcriptPath, cwd: parsed.cwd,
            });
            if (updated && updated.ccSessionId === incomingClaudeSessionId) {
              console.log(`[claude hook] ${parsed.sessionId.slice(0, 8)} follows CLI identity `
                + `${boundClaudeSessionId.slice(0, 8)} -> ${incomingClaudeSessionId.slice(0, 8)} (${parsed.source})`);
              sessionManager.emit('claude-identity-switched', { sessionId: parsed.sessionId, to: incomingClaudeSessionId,
                source: parsed.source || null, cycleId: verdict.cycleId || null });
              sendToRenderer('claude-identity-switched', {
                sessionId: parsed.sessionId, from: boundClaudeSessionId, to: incomingClaudeSessionId,
                source: parsed.source || null, transcriptPath: parsed.transcriptPath || null, at: eventAt,
              });
            } else {
              verdict.action = 'ignore';
              verdict.why = 'rebind-rejected';
            }
          } else if (verdict.action === 'ignore' && verdict.why !== 'no-identity') {
            console.warn(`[claude hook] ignored ${event} for ${parsed.sessionId.slice(0, 8)}: ${verdict.why}`);
          }
          // 自动续跑：CLI 进程起来了（Hub 重启后的恢复、休眠恢复、换号重开、手动重连都会走到这里）。
          // 有后台任务快照的会话按判定续跑；换号分叉出的新身份记下来源，判定时认作同一段对话。
          if (event === 'session-start' && !parsed.agentId && verdict.action !== 'ignore' && autoResume && !channelSwitchInProgress(parsed.sessionId)) {
            try {
              autoResume.onCliStarted(parsed.sessionId, { ccSessionId: incomingClaudeSessionId || null, source: parsed.source || null, at: eventAt,
                forkedFrom: verdict.action === 'rebind' ? boundClaudeSessionId || null : null });
            } catch (error) { console.warn('[auto-resume] CLI 启动检查失败', error && error.message); }
          }
          res.writeHead(200); res.end(JSON.stringify({ ok: true, identity: verdict.action })); return;
        }
        if ((boundClaudeSessionId && incomingClaudeSessionId
              && boundClaudeSessionId !== incomingClaudeSessionId)
            || initialCwdMismatch || initialTranscriptBucketMismatch) {
          // Descendant/parallel Claude processes inherit environment variables.
          // A mismatched native session or first-hook cwd is not evidence for
          // this Hub session, even when it inherited the correct local token.
          console.warn(`[claude hook] ignored foreign ${event} for ${parsed.sessionId.slice(0, 8)}`
            + ` (${initialCwdMismatch ? 'cwd' : initialTranscriptBucketMismatch ? 'transcript-dir' : 'native-id'})`);
          res.writeHead(202); res.end('{"ignored":"foreign-session"}'); return;
        }
        // Prefer the UserPromptSubmit payload's `prompt` field when present —
        // it's the just-submitted text and doesn't depend on CC having flushed
        // the new transcript entry to disk. For Stop events (no `prompt` in
        // payload) fall back to reading the transcript JSONL tail (async —
        // long transcripts used to block the main-process event loop).
        let latestUserMessage = null;
        // Claude Code 在后台任务结束或 Monitor 出事件时自己注入 <task-notification> 续跑，
        // 也会发 UserPromptSubmit。它不是用户发言：不当预览、不起标题、不算已读。
        const injectedContinuation = event === 'prompt' && isTaskNotificationText(parsed.prompt);
        if (!injectedContinuation && typeof parsed.prompt === 'string' && parsed.prompt.trim()) {
          latestUserMessage = parsed.prompt;
        } else if (event === 'stop' && parsed.transcriptPath) {
          latestUserMessage = await readLastUserMessage(parsed.transcriptPath);
        }
        // Feed the Claude transcript tap so the Hub timeline (research/general)
        // gets the authoritative final assistant turn. Only fire on Stop events
        // — UserPromptSubmit fires before the assistant has responded, so the
        // transcript tail's last-assistant entry would be the previous turn
        // and immediately trigger a stale update.
        const isSubagentContext = !!parsed.agentId;
        // DeepSeek on Claude Code 选了 Token Plan：记下最近一条消息，撞上套餐额度墙时改走官方 API 并重发一次。
        if (!isSubagentContext && tokenPlanFallback && String(hookTargetSession.kind || '').startsWith('deepseek-claude')) {
          try {
            tokenPlanFallback.onClaudeHook(parsed.sessionId, event, {
              prompt: latestUserMessage, error: parsed.error, message: parsed.message,
              lastAssistantMessage: parsed.lastAssistantMessage, errorDetails: parsed.errorDetails,
              turnId: parsed.turnId, claudeSessionId: parsed.claudeSessionId,
            });
          } catch (error) { console.warn('[token-plan-fallback] claude hook failed:', error && error.message); }
        }
        if (!isSubagentContext && (parsed.claudeSessionId || parsed.transcriptPath)) {
          updateSessionTranscriptBinding(parsed.sessionId, {
            ccSessionId: parsed.claudeSessionId,
            transcriptPath: parsed.transcriptPath,
            cwd: parsed.cwd,
          });
        }
        // Bind the JSONL tail at prompt/tool time rather than waiting for Stop.
        // Claude's terminal stop_reason can then close the turn independently
        // when the Stop hook is delayed or missing.
        if (!isSubagentContext && event !== 'stop' && parsed.transcriptPath) {
          void transcriptTap.watchClaudeTranscript(parsed.sessionId, parsed.transcriptPath, {
            turnId: parsed.turnId || parsed.promptId || null,
            prompt: latestUserMessage,
            at: eventAt,
            newTurn: event === 'prompt',
          });
        }
        if (!isSubagentContext && event === 'stop' && parsed.transcriptPath) {
          claudeAccountSwitch.onCompleted({ sessionId: parsed.sessionId, nativeSessionId: incomingClaudeSessionId,
            promptId: parsed.promptId || null, turnId: parsed.turnId || null, at: eventAt,
            // 终端会话回合结束时还挂着的后台任务 / 定时任务：引擎会自己醒，账号巡检据此到期前续令牌（2026-12-06）。
            backgroundTasks: Array.isArray(parsed.backgroundTasks) ? parsed.backgroundTasks : [],
            sessionCrons: Array.isArray(parsed.sessionCrons) ? parsed.sessionCrons : [] });
          void transcriptTap.notifyClaudeStop(parsed.sessionId, parsed.transcriptPath, { turnId: parsed.turnId || parsed.promptId || null });
          if (isCodeAgentKind(hookTargetSession.kind)) void observeCodeAgentModel(parsed.sessionId, {}, parsed.transcriptPath, 'stop-hook');
          if (softCompact) void softCompact.onStop(parsed.sessionId, { transcriptPath: parsed.transcriptPath, lastAssistantMessage: parsed.lastAssistantMessage, stoppedAt: eventAt })
            .catch(error => console.warn('[soft-compact] stop failed:', error && error.message));
        }
        // 自动续跑快照：回合结束时还挂着的后台任务（没有就清掉）；之后的新回合、授权弹窗、鉴权报错都记到快照上。
        if (!isSubagentContext && autoResume && isClaudeFamily(String(hookTargetSession.kind || '').replace(/-resume$/, ''))) {
          channelCollab.feedTurnSignal(event, parsed, incomingClaudeSessionId || boundClaudeSessionId || null, eventAt);
        }
        if (!isSubagentContext && event === 'stop-failure') {
          transcriptTap.notifyClaudeError(parsed.sessionId, {
            message: parsed.error || parsed.message || 'Claude StopFailure',
            errorDetails: parsed.errorDetails || null,
            turnId: parsed.turnId || null,
            completedAt: eventAt,
            signalSource: 'stop_failure',
          });
          void claudeAccountSwitch.onFailure({ sessionId: parsed.sessionId,
            nativeSessionId: incomingClaudeSessionId, promptId: parsed.promptId || null, turnId: parsed.turnId || null,
            error: parsed.error || parsed.message || '', errorDetails: parsed.errorDetails, at: eventAt })
            .catch(error => console.warn('[claude-account-switch]', error.code || 'failed'));
        }
        if (event === 'prompt' && !isSubagentContext) {
          await claudeAccountSwitch.onPrompt({ sessionId: parsed.sessionId, nativeSessionId: incomingClaudeSessionId,
            promptId: parsed.promptId || null, turnId: parsed.turnId || null, at: eventAt, prompt: latestUserMessage });
          try {
            sessionManager.noteAgentTurnStarted(parsed.sessionId, {
              startedAt: eventAt,
              signalSource: 'claude-user-prompt-submit',
              prompt: latestUserMessage,
              turnId: parsed.turnId || parsed.promptId || null,
            });
          } catch (error) {
            console.warn('[claude prompt] main-process lifecycle note failed:', error && error.message);
          }
          if (latestUserMessage) {
            maybeAutoTitleSessionFromPrompt({
              hubSessionId: parsed.sessionId,
              text: latestUserMessage,
              submittedAt: eventAt,
              signalSource: 'hook_prompt',
            });
          }
        }
        sendToRenderer('hook-event', {
          event,
          eventAt,
          sessionId: parsed.sessionId,
          claudeSessionId: parsed.claudeSessionId,
          cwd: parsed.cwd,
          latestUserMessage,
          backgroundTasks: Array.isArray(parsed.backgroundTasks) ? parsed.backgroundTasks : [],
          injectedContinuation,
          sessionCrons: Array.isArray(parsed.sessionCrons) ? parsed.sessionCrons : [],
          error: parsed.error || null,
          errorDetails: parsed.errorDetails || null,
          lastAssistantMessage: parsed.lastAssistantMessage || null,
          notificationType: parsed.notificationType || null,
          message: parsed.message || null,
          title: parsed.title || null,
          toolName: parsed.toolName || null,
          toolCallId: parsed.toolCallId || null,
          turnId: parsed.turnId || null,
          toolInput: parsed.toolInput ?? null,
          toolResult: parsed.toolResult ?? null,
          agentId: parsed.agentId || null,
          agentType: parsed.agentType || null,
          taskId: parsed.taskId || null,
          taskSubject: parsed.taskSubject || null,
        });
      } else {
        // DeepSeek on Claude Code 走 API Key，状态栏里没有、也不能混进 Claude 订阅额度。
        const statusSession = parsed.sessionId ? sessionManager.getSession(parsed.sessionId) : null;
        const deepseekStatus = statusSession && !/^claude(?:-resume)?$/.test(statusSession.kind);
        const statusScope = statusSession?.claudeUsageScope || currentClaudeScope(statusSession?.claudeProfile || 'default');
        // Every reply brings the account quota for free (2026-10-29). A process
        // that was already running when its account changed may still hold the
        // old account's figures, so managed sessions only count readings from
        // the current native process and login generation.
        const managedStatus = !!statusSession?.claudeRuntimeHome;
        const staleAccountUsage = managedStatus && !claudeAccountSwitch.acceptsPassiveUsage({
          sessionId: parsed.sessionId, nativeSessionId: parsed.nativeSessionId,
          generation: parsed.claudeAuthGeneration, scope: parsed.claudeScope });
        const filtered = deepseekStatus || staleAccountUsage
          ? { usage5h: null, usage7d: null, anyAccepted: false }
          : claudeFilter(statusScope).filter(parsed.usage5h, parsed.usage7d);
        syncSessionRuntimeModel(parsed.sessionId, parsed.model);
        sendToRenderer('status-event', {
          sessionId: parsed.sessionId,
          claudeScope: statusScope,
          contextPct: parsed.contextPct,
          contextUsed: parsed.contextUsed,
          contextMax: parsed.contextMax,
          usage5h: filtered.usage5h,
          usage7d: filtered.usage7d,
          model: parsed.model,
          sessionName: parsed.sessionName,
          cwd: parsed.cwd,
          apiMs: parsed.apiMs,
          linesAdded: parsed.linesAdded,
          linesRemoved: parsed.linesRemoved,
        });
        if (filtered.anyAccepted) cacheAccountUsage({ usage5h: filtered.usage5h, usage7d: filtered.usage7d }, statusScope);
        if (filtered.anyAccepted && managedStatus) notifyClaudeQuotaPrecompact(statusSession.claudeProfile || 'default');
      }
    }
    res.writeHead(200); res.end('{}');
  });
});

// Try candidate ports in order; return the first that listens successfully.
// Any bind error on a candidate (EADDRINUSE, EACCES, EPERM, …) falls through
// to the next; only when all candidates fail do we give up.
function listenWithFallback() {
  return new Promise((resolve) => {
    let idx = 0;
    const tryNext = () => {
      if (idx >= HOOK_PORT_CANDIDATES.length) return resolve(null);
      const port = HOOK_PORT_CANDIDATES[idx++];
      hookServer.removeAllListeners('error');
      hookServer.removeAllListeners('listening');
      hookServer.once('error', (e) => {
        console.warn(`[群聊] hook server bind failed on :${port} (${e.code}): ${e.message}`);
        tryNext();
      });
      hookServer.once('listening', () => resolve(port));
      hookServer.listen(port, '127.0.0.1');
    };
    tryNext();
  });
}

// --- Account usage cache ---
// Persist the latest Claude account usage so the sidebar renders immediately on
// restart without waiting for the first statusline callback.
const USAGE_CACHE_FILE = path.join(getHubDataDir(), 'usage-cache.json');
const STATUSLINE_CACHE_FILE = path.join(getHubDataDir(), 'statusline-cache.json');
let _usageCacheMemory = null;
let _usageCacheWriteTimer = null;
let _usageCacheWriteQueue = Promise.resolve();

function scheduleUsageCacheWrite() {
  if (_usageCacheWriteTimer) clearTimeout(_usageCacheWriteTimer);
  _usageCacheWriteTimer = setTimeout(() => {
    _usageCacheWriteTimer = null;
    const snapshot = JSON.parse(JSON.stringify(_usageCacheMemory || {}));
    _usageCacheWriteQueue = _usageCacheWriteQueue.then(async () => {
      const merged = await writeMergedUsageCacheFile(USAGE_CACHE_FILE, snapshot);
      // Keep newer in-process updates that arrived while this write waited on
      // another Hub's lock; the next scheduled write will persist them.
      _usageCacheMemory = mergeUsageCacheSnapshots(merged, _usageCacheMemory || {}, Date.now());
    }).catch(error => console.warn('[usage-cache] async write failed:', error && error.message));
  }, 100);
  _usageCacheWriteTimer.unref?.();
}

function flushUsageCacheSync() {
  if (_usageCacheWriteTimer) {
    clearTimeout(_usageCacheWriteTimer);
    _usageCacheWriteTimer = null;
  }
  if (_usageCacheMemory === null) return;
  _usageCacheMemory = writeMergedUsageCacheFileSync(USAGE_CACHE_FILE, _usageCacheMemory);
}

// See core/usage-filter.js for why this filter exists (rate_limits monotonic
// within a window — stale low-pct snapshots from idle sessions must not
// overwrite the true usage from heavy sessions).
const claudeScopeTools = require('./core/claude-usage-scope');
const claudeUsageFilters = new Map();
function currentClaudeScope(id) { return claudeScopeTools.scope(getHubConfig(),id); }
function claudeCache(scope = currentClaudeScope()) { return claudeScopeTools.cached(loadUsageCache(),scope); }
function claudeFilter(scope) {
  if (!claudeUsageFilters.has(scope)) {const filter=createUsageFilter();filter.seed(claudeCache(scope));claudeUsageFilters.set(scope,filter);}
  return claudeUsageFilters.get(scope);
}

function cacheAccountUsage(data, scope = currentClaudeScope()) {
  try {
    const existing = loadUsageCache();
    const key = "claude:" + scope;
    const cur = existing[key] || {};
    existing[key] = {
      claudeScope: scope,
      usage5h: data.usage5h || cur.usage5h || null,
      usage7d: data.usage7d || cur.usage7d || null,
      ts: data.ts || Date.now(),
    };
    if (JSON.stringify(cur) === JSON.stringify(existing[key])) return;
    _usageCacheMemory = existing;
    scheduleUsageCacheWrite();
  } catch (error) { console.warn('[claude-usage] cache update failed:', error && error.message); }
}

function loadStatuslineCache() {
  try { return JSON.parse(fs.readFileSync(STATUSLINE_CACHE_FILE, 'utf8')); } catch { return {}; }
}

function notifyClaudeQuotaPrecompact(profileId) {
  try {
    const tools = require('./core/claude-subscription-profiles');
    const profile = tools.resolveProfile(getHubConfig(), profileId || 'default');
    const snapshot = profile && claudeAccountBroker.cached(profile);
    if (snapshot) claudeQuotaPrecompact?.onUsage(profile, snapshot);
  } catch (error) { console.warn('[quota-precompact] passive usage failed:', error.message); }
}

// Native Claude sessions answer the account quota over their own control; the
// status line that used to feed this never runs in that transport. Any live
// connection can answer, so take the first one and fall back to the cache when
// none is connected or the engine will not say.
async function refreshClaudeAccountUsageLive(scope = currentClaudeScope()) {
  for (const session of sessionManager.getAllSessions()) {
    if (session.runtimeBackend !== 'claude-stream-json' || !/^claude(?:-resume)?$/.test(session.kind) || (session.claudeUsageScope || currentClaudeScope(session.claudeProfile || 'default')) !== scope) continue;
    const native = sessionManager.getNativeClaude?.(session.id);
    if (!native || native.closed || native.runtime?.connection !== 'connected') continue;
    let snapshot = null;
    try { snapshot = await native.readAccountUsage(); }
    catch (error) { console.warn('[claude-usage] native read failed:', error && error.message); continue; }
    if (!snapshot) continue;
    const before = claudeCache(scope);
    const filtered = claudeFilter(scope).filter(snapshot.usage5h, snapshot.usage7d);
    if (filtered.anyAccepted) {
      cacheAccountUsage({ usage5h: filtered.usage5h, usage7d: filtered.usage7d, ts: snapshot.observedAt }, scope);
      notifyClaudeQuotaPrecompact(session.claudeProfile || String(scope || '').split(':')[0] || 'default');
    }
    const data = claudeCache(scope);
    return { data, changed: didClaudeSnapshotAdvance(before, { ...data, observedAt: snapshot.observedAt }),
      observedAt: snapshot.observedAt, source: 'claude-native' };
  }
  return null;
}

async function refreshClaudeAccountUsage() {
  return claudeAccountRefresh.refresh();
}

const claudeRefreshers = new Map();
function claudeRefresher(scope = currentClaudeScope()) {
  if (claudeRefreshers.has(scope)) return claudeRefreshers.get(scope);
  let broadcast = '';
  const controller = require('./main/usage/claude-usage-refresh').createClaudeUsageRefresh({
    refresh: async () => (await refreshClaudeAccountUsageLive(scope)) || refreshClaudeAccountUsageFromStatuslineCache(scope),
    getSessions: () => sessionManager.getAllSessions().flatMap(session => {
      if (!/^claude(?:-resume)?$/.test(session.kind) || session.runtimeBackend !== 'claude-stream-json'
        || (session.claudeUsageScope || currentClaudeScope(session.claudeProfile || 'default')) !== scope) return [];
      const native=sessionManager.getNativeClaude?.(session.id);
      return native && !native.closed && native.runtime?.connection === 'connected' ? [{id:session.id,...native.runtime}] : [];
    }),
    getCached: () => claudeCache(scope),
    publish: data => {
      if (scope !== currentClaudeScope()) return;
      const signature=JSON.stringify(data);if(signature===broadcast)return;broadcast=signature;
      sendToRenderer('status-event',{usage5h:data.usage5h,usage7d:data.usage7d,claudeScope:scope,observedAt:data.observedAt||data.ts||0});
    },
  });
  claudeRefreshers.set(scope,controller);return controller;
}
const claudeAccountRefresh = {
  tick: reason => claudeRefresher().tick(reason),
  refresh: () => claudeRefresher().refresh(),
  stop: () => {for(const r of claudeRefreshers.values())r.stop();},
};
// 结构化 Claude 会话的额度实时刷新（2026-11-30，main/usage/claude-native-usage-live.js）：
// 引擎流里的 rate_limit_event 和每轮结束后的 get_usage，按会话自己的账号记账，
// 与状态栏同一份缓存、同一条 status-event，右栏随之重读。
const claudeNativeUsageLive = require('./main/usage/claude-native-usage-live').createClaudeNativeUsageLive({
  getSession: id => sessionManager.getSession(id),
  getNative: id => sessionManager.getNativeClaude?.(id),
  listSessions: () => sessionManager.getAllSessions(),
  scopeOf: session => session.claudeUsageScope || currentClaudeScope(session.claudeProfile || 'default'),
  parseEvent: require('./core/claude-native-usage').claudeAccountUsageFromRateLimitEvent,
  accept: (scope, snapshot, sessionId) => {
    const filtered = claudeFilter(scope).filter(snapshot.usage5h, snapshot.usage7d);
    if (!filtered.anyAccepted) return null;
    cacheAccountUsage({ usage5h: filtered.usage5h, usage7d: filtered.usage7d, ts: snapshot.observedAt }, scope);
    accountProfileUsage.observed('claude', scope);
    sendToRenderer('status-event', { sessionId, claudeScope: scope, usage5h: filtered.usage5h,
      usage7d: filtered.usage7d, observedAt: snapshot.observedAt });
    const liveSession = sessionId ? sessionManager.getSession(sessionId) : null;
    notifyClaudeQuotaPrecompact(liveSession?.claudeProfile || String(scope || '').split(':')[0] || 'default');
    return filtered;
  },
});
sessionManager.on('claude-native-rate-limit', event => {
  try { claudeNativeUsageLive.onRateLimit(event.sessionId, event.info); }
  catch (error) { console.warn('[claude-usage] rate limit event failed:', error.message); }
});
sessionManager.on('native-agent-lifecycle', event => {
  if (event.type !== 'agent-turn-complete' || event.signalSource !== 'claude-stream-json') return;
  try { claudeNativeUsageLive.onTurnComplete(event.sessionId, event); }
  catch (error) { console.warn('[claude-usage] turn-end refresh failed:', error.message); }
});
app.on('browser-window-focus', () => { void claudeAccountRefresh.tick('focus'); try { require('./core/hub-assistant/user-input-marks').markPresence(Date.now()); } catch {} });
app.on('will-quit', () => { claudeAccountRefresh.stop(); claudeNativeUsageLive.stop(); try { claudeAccountSwitch.stop(); } catch {} try { require('./core/agy-acp-pool').disposeDefaultPool({ sync: true }); } catch {} });

function refreshClaudeAccountUsageFromStatuslineCache(scope = currentClaudeScope()) {
  const before = claudeCache(scope);
  const snapshot = selectClaudeStatuslineUsage(claudeScopeTools.selectStatusline(loadStatuslineCache(),scope));
  if (!snapshot) {
    return {
      data: before,
      changed: false,
      observedAt: before && (before.observedAt || before.ts) || 0,
      source: 'statusline-cache',
    };
  }
  const filtered = claudeFilter(scope).filter(snapshot.usage5h, snapshot.usage7d);
  if (filtered.anyAccepted) {
    cacheAccountUsage({
      usage5h: filtered.usage5h,
      usage7d: filtered.usage7d,
      ts: snapshot.ts,
    }, scope);
  }
  const data = claudeCache(scope);
  return {
    data,
    changed: didClaudeSnapshotAdvance(before, { ...data, observedAt: snapshot.ts }),
    observedAt: snapshot.ts,
    source: snapshot.source,
  };
}

function cacheAgentUsage(provider, tokenData, scope = null) {
  try {
    const existing = loadUsageCache();
    const scoped = provider === 'codex' && scope
      ? attachCodexUsageScope(tokenData, scope)
      : tokenData;
    const observedAt = tokenData && (tokenData.observedAt || tokenData._ts) || (provider === 'antigravity' ? 0 : Date.now());
    const next = { ...scoped, ts: observedAt };
    if (JSON.stringify(existing[provider]) === JSON.stringify(next)) return;
    existing[provider] = next;
    _usageCacheMemory = existing;
    scheduleUsageCacheWrite();
  } catch {}
}

function readUsageCacheDisk() {
  return readUsageCacheFile(USAGE_CACHE_FILE);
}

function loadUsageCache() {
  const disk = readUsageCacheDisk();
  _usageCacheMemory = _usageCacheMemory === null
    ? disk
    : mergeUsageCacheSnapshots(disk, _usageCacheMemory, Date.now());
  return { ..._usageCacheMemory };
}

function currentCodexUsageScope() {
  return resolveCodexUsageScope(getHubConfig(), {
    hubDataDir: getHubDataDir(),
    homeDir: os.homedir(),
  });
}

let _codexLiveUsage = null;

function scopedCodexAccountUsage(scope) {
  const cache=loadUsageCache();
  const legacy=cache.codex?.scopeKey===scope.scopeKey?cache.codex:null;
  return mergeCodexEntry(legacy,cache['codex:'+scope.scopeKey],Date.now());
}

function codexUsageForDisplay(data) {
  if(!data)return data;
  const {notificationStats,...display}=data;
  return display;
}

async function readCodexQuotaForScope(scope,options={}) {
  for(const session of sessionManager.getAllSessions()){
    if(!/^codex(?:-resume)?$/.test(session.kind))continue;
    const native=sessionManager.getNativeCodex(session.id);
    const result=await native?.readAccountQuota?.(scope);
    if(result)return result;
  }
  return readCodexAccountUsage({...options,home:scope.home,exactPercent:true});
}

async function refreshCodexAccountUsageLive() {
  const scope = currentCodexUsageScope();
  if (scope.backend !== 'subscription') {
    throw new Error('Codex API 模式没有订阅配额窗口');
  }
  const config = getHubConfig();
  const raw = await readCodexQuotaForScope(scope,{
    home: scope.home,
    proxy: config.proxy,
    cwd: os.homedir(),
    timeoutMs: 8000,
    exactPercent: true,
  });
  const payload = { ...raw, _ts: raw.observedAt };
  if (scope.scopeKey !== currentCodexUsageScope().scopeKey) {
    throw new Error('Codex 账号已切换，请重新刷新');
  }
  codexPassiveQuota.observe(scope,payload);
  return codexUsageForDisplay(scopedCodexAccountUsage(scope));
}

async function refreshKimiAccountUsageLive() {
  const raw = await readKimiAccountUsage({
    home: process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code'),
    timeoutMs: 8000,
  });
  const payload = { ...raw, _ts: raw.observedAt };
  cacheAgentUsage('kimi', payload);
  return payload;
}

async function refreshDeepSeekAccountBalanceLive() {
  const raw = await readDeepSeekAccountBalance({
    apiKey: getHubConfig().deepseekApiKey,
    timeoutMs: 8000,
  });
  const payload = { ...raw, _ts: raw.observedAt };
  cacheAgentUsage('deepseek', payload);
  return payload;
}

const tokenPlanUsage = createTokenPlanUsageService({
  configDir: isIsolatedHub() ? path.join(getHubDataDir(), 'bailian') : undefined,
  // 2026-12-02 卡顿排查：每分钟拉起一个百炼 CLI（Electron 进程），Windows 上创建进程同步卡主进程 0.1–1.7 秒；
  // 后台改 5 分钟一次，改道判断和手动刷新仍是强制即时读（readUsage / 刷新按钮）。
  backgroundIntervalMs: Number(process.env.HUB_TOKEN_PLAN_POLL_MS) || 300_000,
});

async function refreshTokenPlanUsage(force = false) {
  try {
    const snapshot = await tokenPlanUsage.refresh(force);
    // 读到 100% 就记下「已用完」，之后新开或发送的套餐会话直接走 DeepSeek API。
    tokenPlanFallback?.observeUsage(snapshot);
    return snapshot;
  }
  finally { sendToRenderer('agent-usage', { tokenPlan: tokenPlanUsage.snapshot() }); }
}

function loadUsageCacheForCurrentConfig() {
  // Source selection checks expiry; display retains the last account-scoped
  // observation with its real age, including across reset/refresh gaps.
  const scope = currentCodexUsageScope();
  const all=loadUsageCache();
  const scoped=scopedCodexAccountUsage(scope);
  const cache = filterUsageCacheForCodexScope({...all,...(scoped?{codex:scoped}:{})}, scope);
  const safe = require('./core/codex-jsonl-history-guard').filterManagedCodexHistoryCache(cache,
    {dataDir:getHubDataDir(),sessionsRoot:scope.sessionsRoot});
  // Diagnostic samples stay in the local account cache; UI snapshots carry
  // only the current reading instead of repeating every account's history.
  for(const key of Object.keys(safe))if(key.startsWith('codex:'))delete safe[key];
  if(safe.codex)safe.codex=codexUsageForDisplay(safe.codex);
  // Legacy singleton Antigravity cache has no account identity; never relabel it.
  delete safe.antigravity;
  return { ...safe,
    claude: claudeCache(), tokenPlan: tokenPlanUsage.snapshot() };
}

try {
  const cachedCodex = loadUsageCacheForCurrentConfig().codex;
  if (cachedCodex && cachedCodex.source === 'app-server') _codexLiveUsage = cachedCodex;
} catch {}

// The Codex accounts not in use right now, for the usage popover (on demand, never polled).
const codexOtherUsage = require('./main/usage/codex-other-profiles-usage.js').createCodexOtherProfilesUsage({
  getConfig: getHubConfig,
  currentScope: currentCodexUsageScope,
  resolveScope: config => resolveCodexUsageScope(config, { hubDataDir: getHubDataDir(), homeDir: os.homedir() }),
  readUsage: opts => readCodexQuotaForScope(resolveCodexUsageScope({...getHubConfig(),
    codexBackend:'subscription',codexSubscriptionProfile:opts.profileId},
    {hubDataDir:getHubDataDir(),homeDir:os.homedir()}),{...opts,cwd:os.homedir()}),
  getCached: scopedCodexAccountUsage,
  file: path.join(getHubDataDir(), 'codex-other-usage.json'),
});
ipcMain.handle('codex-other-usage', () => codexOtherUsage.list());
ipcMain.handle('refresh-codex-other-usage', (_event, opts = {}) => codexOtherUsage.refresh({ force: opts && opts.force === true }));
const antigravityProfilesUsage = require('./main/usage/antigravity-profiles-usage').createAntigravityProfilesUsage({getConfig:getHubConfig,
  file: path.join(getHubDataDir(), 'antigravity-usage.json')});
const accountProfileUsage = require('./main/usage/account-profile-usage').createAccountProfileUsage({
  accountSeq: () => require('./core/account-seq').sharedSeq(),
  antigravityProfiles: antigravityProfilesUsage.profiles,
  antigravityScope: antigravityProfilesUsage.scope,
  antigravityCached: antigravityProfilesUsage.cached,
  refreshAntigravity: antigravityProfilesUsage.refresh,
  claudeProfiles: () => require('./core/claude-subscription-profiles').normalizeProfiles(getHubConfig().claudeSubscriptionProfiles),
  claudeScope: currentClaudeScope, claudeCached: claudeCache,
  claudeAccount: id => { const tools = require('./core/claude-subscription-profiles'); return tools.accountInfo(tools.resolveProfile(getHubConfig(), id).home); },
  // 共享出口 IP：账号页「出口一致性」记下的基线（claude-egress-baseline.json），专线号用自己配置的 IP。
  claudeSharedIp: () => { try { return JSON.parse(fs.readFileSync(path.join(getHubDataDir(), 'claude-egress-baseline.json'), 'utf8')).shared || ''; } catch { return ''; } },
  refreshClaude: scope => claudeRefresher(scope).refresh(),
  codexScope: currentCodexUsageScope,
  codexCached: () => loadUsageCacheForCurrentConfig().codex,
  codexOrder: () => ['default', ...(getHubConfig().codexSubscriptionProfiles || []).map(p => p.id).filter(id => id !== 'default')],
  otherCodex: () => codexOtherUsage.list(),
  codexFacts: (home, accountKey) => require('./main/usage/codex-app-server-usage').codexAccountFactsFor(home, accountKey),
  refreshCodex: force => refreshCodexUsageIfDue(force),
  refreshOtherCodex: options => codexOtherUsage.refresh(options),
});
ipcMain.handle('account-profile-usage', () => accountProfileUsage.list());
ipcMain.handle('full:claude-needs-sign-in', () => require('./core/full-first-run').claudeNeedsSignIn(getHubConfig()));
ipcMain.handle('full:install-claude', () => {
  const firstRun = require('./core/full-first-run');
  if (process.platform === 'win32') {
    return require('./core/account-adapters').openTerminal('powershell.exe', ['-NoProfile', '-Command', firstRun.INSTALL_COMMAND], process.env);
  }
  // macOS/Linux：不硬编码 powershell.exe；改跑随包的官方 CLI 安装脚本（联网）。
  // openTerminal 在非 Windows 会走 core/platform-shell.openInMacTerminal，用「终端」App 执行。
  // 打包态脚本在 extraResources（Resources/scripts），不在 app.asar 内——bash 读不到 asar 内文件，
  // 必须优先用 process.resourcesPath 下的副本；源码运行时回退仓库 scripts/。
  let installScript = path.join(__dirname, 'scripts', 'install-provider.sh');
  if (HUB_IS_PACKAGED && process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'scripts', 'install-provider.sh');
    if (fs.existsSync(bundled)) installScript = bundled;
  }
  return require('./core/account-adapters').openTerminal('/bin/bash', [installScript, 'claude'], process.env);
});
ipcMain.handle('claude:launch-ranking', () => require('./core/claude-launch-recommend').rankClaudeAccounts({
  accounts: accountProfileUsage.list().claude, sessions: sessionManager.getAllSessions(),
  flagged: accountRiskStore.reasonMap('claude', accountProfileUsage.list().claude.map(a => a.profileId)),
  shared: accountRiskStore.shareMap('claude', accountProfileUsage.list().claude.map(a => a.profileId)) }));
require('./main/ipc/account-risk-handlers').registerAccountRiskIpc(ipcMain, { store: accountRiskStore, sendToRenderer, penalty: accountPenaltyStore, relogin: claudeReloginMap });
ipcMain.handle('refresh-account-profile-usage', (_event, options = {}) => accountProfileUsage.refresh(options));
const codexPassiveQuota=require('./main/usage/codex-passive-quota').createCodexPassiveQuota({
  resolveScope:profileId=>{
    const config=getHubConfig();
    if(!(config.codexSubscriptionProfiles || []).some(profile=>profile.id===profileId))return null;
    return resolveCodexUsageScope({...config,codexBackend:'subscription',codexSubscriptionProfile:profileId},
      {hubDataDir:getHubDataDir(),homeDir:os.homedir()});
  },
  readCache:scopedCodexAccountUsage,
  writeCache:(scope,data)=>{
    const cache=loadUsageCache(),scoped=attachCodexUsageScope(data,scope);
    cache['codex:'+scope.scopeKey]=scoped;
    if(scope.scopeKey===currentCodexUsageScope().scopeKey){cache.codex=scoped;_codexLiveUsage=scoped;}
    _usageCacheMemory=cache;scheduleUsageCacheWrite();
  },
  publish:(scope)=>{
    accountProfileUsage.observed('codex',scope.scopeKey);
    sendToRenderer('agent-usage',{accounts:accountProfileUsage.list(),
      ...(scope.scopeKey===currentCodexUsageScope().scopeKey?{codex:codexUsageForDisplay(scopedCodexAccountUsage(scope))}:{})});
  },
});
// 用完后看板也要跟上；另有 30 分钟一次的非强制兜底读取。挂在 startAgentScanner 的按需扫描上（回合结束、回到窗口、60 秒兜底）。
const usageActivityRefresh = (() => {
  const tools = require('./main/usage/usage-activity-refresh');
  const agyTools = require('./core/antigravity-subscription-profiles');
  const publishAccounts = () => sendToRenderer('agent-usage', { accounts: accountProfileUsage.list() });
  return tools.createUsageActivityRefresh({
    codexScopes: () => {
      const config = getHubConfig(), current = currentCodexUsageScope();
      return (config.codexSubscriptionProfiles || []).filter(p => p && p.id && p.id !== current.profileId)
        .map(p => resolveCodexUsageScope({ ...config, codexBackend: 'subscription', codexSubscriptionProfile: p.id },
          { hubDataDir: getHubDataDir(), homeDir: os.homedir() }))
        .filter(scope => scope.profileId !== current.profileId);
    },
    scanCodex: scope => scanCodexJsonlUsageThrottled(scope.sessionsRoot, { minObservedAt: scope.authSinceMs || 0 }),
    codexReadingAt: scope => (codexOtherUsage.list().find(row => row.scopeKey === scope.scopeKey) || {}).observedAt || 0,
    observeCodex: (scope, data) => {
      // 每个窗口带上自己的读数时刻，合并时逐窗口比新旧；整行时间取最新的那个窗口。
      const times = data.windowObservedAt || {}, windows = {};
      for (const key of ['usage5h', 'usage7d']) windows[key] = data[key] ? { ...data[key], observedAt: times[key] || data.observedAt } : null;
      return codexPassiveQuota.observe(scope, windows, { observedAt: Math.max(data.observedAt || 0, times.usage5h || 0, times.usage7d || 0) });
    },
    agyProfiles: () => require('./core/antigravity-subscription-profiles').batch(() => antigravityProfilesUsage.profiles().map(p => {
      try { return agyTools.resolveProfile(getHubConfig(), p.id); } catch { return null; }
    }).filter(Boolean)),
    agyActivityAt: profile => tools.latestConversationAt(path.join(profile.configDir, 'conversations')),
    agyReadingAt: profile => (accountProfileUsage.list().antigravity.find(row => row.profileId === profile.id) || {}).lastSeen || 0,
    // 一轮只列一次读数（原来每个账号各调一次 list）
    agyReadings: () => new Map((accountProfileUsage.list().antigravity || []).map(row => [row.profileId, row.lastSeen || 0])),
    // 正在跑的 Hub 会话用的 Antigravity 账号：这些 20 秒查一次，其余 5 分钟一次
    agyActiveIds: () => sessionManager.listSessions()
      .filter(s => s && (s.antigravityProfile || s.runtimeBackend === 'agy-acp') && s.status !== 'dormant' && s.status !== 'exited')
      .map(s => s.antigravityProfile || 'default'),
    refreshAgy: async profile => {
      const rows = await accountProfileUsage.refresh({ provider: 'antigravity', profileId: profile.id, force: true });
      publishAccounts();
      return (rows.antigravity || []).find(row => row.profileId === profile.id) || null;
    },
    fallback: async () => { await accountProfileUsage.refresh({ force: false }); publishAccounts(); },
    log: message => console.warn('[usage-activity] ' + message),
  });
})();
sessionManager.on('codex-account-quota',event=>{
  if(!require('./core/distribution').featureEnabled('quotaBar'))return;
  try{codexPassiveQuota.receive(event);}
  catch(error){console.warn('[codex-quota] passive update failed:',error.message);}
});
// 账号看板的出口地点：每个 IP 查一次并缓存（main/usage/ip-location-cache.js）；E2E 用夹具，不发网络请求。
const ipLocationCache = require('./main/usage/ip-location-cache').createIpLocationCache({
  dataDir: getHubDataDir(), getProxy: () => getHubConfig().proxy,
  ...(process.env.CLAUDE_HUB_E2E === '1' && process.env.CLAUDE_HUB_IP_LOCATION_FIXTURE ? { probeFactory: ({ endpoints }) => async () => {
    const ip = endpoints[0].url.split('/').pop(), hit = JSON.parse(process.env.CLAUDE_HUB_IP_LOCATION_FIXTURE)[ip];
    return hit ? { ok: true, ...hit } : { ok: false };
  } } : {}),
});
ipcMain.handle('ip-location:get', (_event, ips) => ipLocationCache.get(ips));

async function refreshAntigravityUsage(force = false) {
  const scope = antigravityProfilesUsage.scope();
  const value = await antigravityProfilesUsage.refresh(scope,force);
  if (value && scope===antigravityProfilesUsage.scope()) {
    sendToRenderer('agent-usage', {antigravity:value,accounts:accountProfileUsage.list()});
  }
  return value ? { ...value, authScope: scope } : value;
}
registerUsageIpc(ipcMain, {
  clearCodexJsonlCache: () => _codexJsonlCachedByRoot.clear(),
  loadUsageCacheForCurrentConfig,
  refreshClaudeAccountUsage,
  getCodexUsageScopeKey: () => currentCodexUsageScope().scopeKey,
  getAntigravityUsageScopeKey: () => { try { return antigravityProfilesUsage.scope(); } catch { return null; } },
  refreshCodexAccountUsage: () => refreshCodexUsageIfDue(true),
  refreshDeepSeekAccountBalance: refreshDeepSeekAccountBalanceLive,
  refreshTokenPlanUsage: () => refreshTokenPlanUsage(true),
  refreshAntigravityUsage: () => refreshAntigravityUsage(true),
  refreshKimiAccountUsage: refreshKimiAccountUsageLive,
  scanAgentSessions,
});

const vpsLogin = require('./main/ipc/vps-login-handlers').registerVpsLoginIpc(ipcMain, { sendToRenderer, clearSessionManagerConfigCache });
// 账号页 · Claude 账号邮箱保管（2026-10-30）：密码 safeStorage 加密，邮箱在该账号的登录环境里打开（同一出口）。
require('./main/ipc/mailbox-handlers').registerMailboxIpc(ipcMain, {
  safeStorage: require('electron').safeStorage, clipboard,
  pickFile: async defaultPath => {
    const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, { title: '导入 Claude 账号邮箱资料', defaultPath: defaultPath || undefined, properties: ['openFile'], filters: [{ name: '账号资料', extensions: ['json'] }] });
    return r.canceled ? '' : r.filePaths[0] || '';
  },
  openInLoginEnv: payload => vpsLogin.enabled() ? vpsLogin.open(payload) : Promise.reject(new Error('本机没有接入 VPS 登录环境，无法在账号自己的出口打开邮箱')),
});
registerConfigIpc(ipcMain, {
  enableKeeperImport: vpsLogin.enabled(), // 2026-11-04 管家开新号 → Hub 自动收录（隔离实例在 handler 内另有拦截）
  prepareNewClaudeAccount: payload => vpsLogin.enabled() ? vpsLogin.prepareNew(payload) : Promise.resolve({}),
  requireClaudeExit: () => vpsLogin.enabled(),
  ensureLaunchAuth:async(kind,opts)=>{await launchAuth.ensure(kind,opts);await ensureCodexAccountNamespace(kind,opts);},
  attachCodexUsageScope,
  clearCodexJsonlCache: () => _codexJsonlCachedByRoot.clear(),
  clearSessionManagerConfigCache,
  currentCodexUsageScope,
  getCompletionNotificationHealth: () => completionNotifier.getHealth(),
  meetingManager,
  scanAgentSessions,
  sendToRenderer,
  sessionManager,
  testCompletionNotification: (payload) => completionNotifier.sendTest(payload),
  listSessionsForAccounts: () => [...sessionManager.getAllSessions(), ...(Array.isArray(lastPersistedSessions) ? lastPersistedSessions : [])],
  prepareClaudeAccountDir: dir => { if (!isIsolatedHub()) alignClaudeProfileDir(dir); },
});

const accountCenterHome = process.env.CLAUDE_HUB_HOME_DIR || os.homedir();
const capabilityService = new (require('./core/capability-service').CapabilityService)({ sessionManager, dataDir: getHubDataDir() });
const accountCenter = new (require('./core/account-center').AccountCenter)({
  dataDir: getHubDataDir(), homeDir: accountCenterHome,
  getConfig: () => require('./core/hub-config').getConfig(),
  adapter: require('./core/account-adapters').createAccountAdapters({ dataDir:getHubDataDir(),homeDir:accountCenterHome,
    terminal:require('./core/account-login-terminal').createAccountLoginTerminal({sessionManager,
      registerSession:registerSessionForTap,send:sendToRenderer}),
    onLoginComplete:result=>sendToRenderer('launch-auth-status',result) }),
});
const launchAuth = new (require('./core/launch-auth').LaunchAuth)({accounts:accountCenter,
  getConfig:()=>require('./core/codex-global-account').currentConfig(),
  notify:result=>sendToRenderer('launch-auth-status',result),
  // 会员到期、风控封禁、登录过期（暂缓）的号：启动会话直接拦下并写原因，不探测、不提醒授权。
  // Antigravity 的连接号是 gemini-cli（默认号）或 gemini-<id>（2026-11-29 审查补齐）。
  blocked:id=>{const text=String(id||'');if(text==='gemini-cli')return accountRiskStore.manualBlock('gemini','default');
    const m=/^(claude|codex|gemini)(?:-(.+))?$/.exec(text);return m?accountBlockedOf(m[1],m[2]||'default'):'';}});
sessionManager.on('codex-session-updated',session=>{
  const failure=session.nativeActionError || session.nativeRuntime?.reason || session.cliRuntime?.reason;
  if (failure) void launchAuth.recover(session.kind,{...session,model:session.currentModel?.id},failure);
});
app.on('before-quit',()=>{accountCenter.stopPump();accountCenter.adapter.dispose?.();});
require('./main/ipc/account-center-handlers').registerAccountCenterIpc(ipcMain,accountCenter);
if (require('./core/distribution').featureEnabled('accounts')) {
  const tokenUsage = new (require('./core/token-usage/service').TokenUsageService)({ dataDir: getHubDataDir(), homeDir: accountCenterHome,
    publish: state => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('token-usage-changed', state); } });
  require('./main/ipc/token-usage-handlers').registerTokenUsageIpc(ipcMain, tokenUsage);
  tokenUsage.start();
  app.on('before-quit', () => tokenUsage.dispose());
  global.__disposeTokenUsageOnForceExit = () => tokenUsage.dispose();
}
// The account page: one Hub Chrome holds every web login; CLIs report their own token files.
hubAccountsService = new (require('./core/hub-accounts').HubAccounts)({
  getCliObservation:id=>accountCenter.recentObservation(id.startsWith('codex:')?id.replace('codex:','codex-'):id==='gemini'?'gemini-cli':id),
  getToolCatalog: refresh => capabilityService.catalog(refresh),
  recovery: new (require('./core/web-roundtable/recovery').AccountRecovery)({ dataDir: getHubDataDir() }),
});
require('./main/ipc/hub-accounts-handlers').registerHubAccountsIpc(ipcMain, hubAccountsService);
// About twice a day the logins are confirmed in the background; the sidebar shows how many
// accounts need the person.
hubAccountsService.startAuto({ onAttention: count => sendToRenderer('hub-accounts:attention', count) });
app.on('before-quit', () => hubAccountsService.stopAuto());

require('./main/ipc/voice-input-handlers').registerVoiceInputIpc(ipcMain, {
  app, safeStorage: require('electron').safeStorage,
  getRecentContext: async hubSessionId => {
    if (!hubSessionId || typeof sessionSearchService?.transcriptFor !== 'function') return '';
    const found = await sessionSearchService.transcriptFor({ hubSessionId: String(hubSessionId) });
    return found?.exists ? require('./core/voice-text').recentFromTranscript(found.path) : '';
  },
});
require('./main/ipc/prompt-polish-handlers').registerPromptPolishIpc(ipcMain, { getConfig: getHubConfig, runCompanyAi });

// --- 梦境系统（Dream Consolidation）+ 记忆面板 ---
// 保留旧 IPC 兼容入口，但不再启动向原生规则写入的旧沉淀调度器。
const { registerMemoryIpc } = require('./main/ipc/memory-handlers.js');
registerMemoryIpc(ipcMain, { workspaceService, logger: console });
// New dreams write independent project memory, never the legacy rule sections.
const { HubMemoryService } = require('./core/hub-memory-service');
const hubMemoryService = new HubMemoryService({
  dataDir:getHubDataDir(), workspaceService, sessionManager, transcriptTap,
  searchService:sessionSearchService, sendToRenderer,
  getPersistedSessions:()=>lastPersistedSessions,
  createSession:async(kind,opts)=>{
    const session=sessionManager.createSession(kind,opts);
    registerSessionForTap(session);sendToRenderer('session-created',{session});return session;
  },
  sendPrompt:(...args)=>require('./core/group-chat-watcher').sendToPty(...args),
});
require('./main/ipc/hub-memory-handlers').registerHubMemoryIpc(ipcMain,hubMemoryService);
// 「规则」页（2026-10-12）：通用规则 + 我的规则，随会话第一条消息送达；手动检查更新。
try {
  const hubRules=require('./core/hub-rules').createHubRulesStore({dataDir:getHubDataDir(),channel:require('./core/distribution').rulesChannel,
    teamGuide:()=>require('./core/team-guide').guideText({dataDir:getHubDataDir()})});
  hubMemoryService.hubRules=hubRules;
  require('./main/ipc/hub-rules-handlers').registerHubRulesIpc(ipcMain,{store:hubRules,memoryService:hubMemoryService,shell});
} catch (e) {
  console.warn('[hub-rules] 规则页初始化失败：', e && e.message);
}
// 会话场景（2026-10-13）：「规则 → 场景」页与输入框的「场景」按钮。
require('./main/ipc/session-scenes-handlers').registerSessionScenesIpc(ipcMain,{dataDir:getHubDataDir(),shell});
// 主题资源只在用户点击时联网；加载和切换不影响任何 CLI 会话。
require('./main/ipc/appearance-handlers').registerAppearanceIpc(ipcMain, { dataDir: getHubDataDir(), sendToRenderer });
// 一键更新（2026-10-13，公司版）：只有发行目标写了下载源才开启；主仓库没有这个入口。
// 2026-11-28 队员版也要一键更新（自家服务器 s- 专用目录，见 community/targets/squad/target.json 的 update）：
// 更新本体不再整段按纯净版剥离。纯净版、公开版的发行标记里没有 update，这段不会运行，也不带任何地址；
{
  const distribution = require('./core/distribution');
  if (distribution.updateConfig) {
    try {
      const { createAppUpdateController, registerAppUpdateIpc } = require('./main/app-update-controller');
      let memberUpgrade = false, editionChannel = null;
      // 自家阿里云被公司网络放行页拦住时自动放行（2026-10-29 用户选「默认开、无感」）：检查更新与一键反馈共用一个放行器，
      // 只对更新配置里的自家主机生效，在看不见的窗口里打开自家的放行小页面点一次，不弹窗、不抢焦点。
      const ownHosts = require('./core/own-hosts');
      const netUnblock = require('./core/net-unblock');
      // 测试把更新源换成本机服务（AI_HUB_UPDATE_SOURCES）时，自家主机与反馈地址跟着换，和一键更新同一口径。
      const ownConfig = (() => { try { return process.env.AI_HUB_UPDATE_SOURCES ? { sources: JSON.parse(process.env.AI_HUB_UPDATE_SOURCES) } : distribution.updateConfig; } catch { return distribution.updateConfig; } })();
      const ownUnblocker = new netUnblock.GatePasser({ logDir: path.join(getHubDataDir(), 'logs'), logName: 'net-unblock',
        open: () => netUnblock.openHiddenGateWindow(BrowserWindow, ownHosts.unblockPage(ownConfig)) });
      // 检查更新和反馈同时被拦时只开一个放行窗口：进行中的那次结果大家共用。
      let unblocking = null;
      const unblockOwn = async url => {
        if (!ownHosts.isOwnUrl(url, ownConfig) || !ownHosts.unblockPage(ownConfig)) return false;
        if (!unblocking) unblocking = ownUnblocker.attempt(url).finally(() => { unblocking = null; });
        return unblocking;
      };
      const appUpdate = createAppUpdateController({ app, config: memberUpgrade ? editionChannel.updateConfig(distribution.updateConfig, getHubDataDir()) : distribution.updateConfig, dataDir: getHubDataDir(),
        currentVersion: distribution.editionVersion || app.getVersion(), sendToRenderer, prepareLaunch: prepareHubLaunchClean,
        // 浏览器下载兜底：系统浏览器打开直链、系统选择文件框、系统「下载」目录；下载失败时把代理状态（resolveProxy 结果）记进更新日志。
        openExternal: url => shell.openExternal(url),
        pickFile: async ({ defaultPath } = {}) => {
          const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
          const r = await dialog.showOpenDialog(parent, { title: '选择下载好的更新包', defaultPath, properties: ['openFile'],
            filters: [{ name: '更新包或安装包', extensions: ['gz', 'exe'] }, { name: '所有文件', extensions: ['*'] }] });
          return r.canceled || !r.filePaths || !r.filePaths[0] ? null : r.filePaths[0];
        },
        downloadsDir: () => app.getPath('downloads'),
        resolveProxy: url => require('electron').session.defaultSession.resolveProxy(url),
        restartWait: () => companyHubAdmin()?.restartWaitView?.() || null });
      registerAppUpdateIpc(ipcMain, appUpdate, { gate: { apply: opts => { const admin = companyHubAdmin(); return admin && typeof admin.localApply === 'function' ? admin.localApply(opts) : null; } } });
      appUpdateControllerRef = appUpdate;
      app.whenReady().then(() => appUpdate.startBackgroundChecks());
      // 退出时更新（v1.1.2，默认开）：已下好时正常退出 Hub 就顺手完成替换，不重新打开；要管理员授权的不在这里做。
      app.on('will-quit', () => { try { appUpdate.applyOnQuit(); } catch (error) { console.warn('[app-update] 退出时更新出错：', error && error.message); } appUpdate.dispose(); });
    } catch (e) {
      console.warn('[app-update] 一键更新初始化失败：', e && e.message);
    }
  }
}
require('./main/ipc/capability-handlers').registerCapabilityIpc(ipcMain,
  capabilityService);

// --- Gemini/Codex/Kimi ring-buffer usage scanner ---
// Periodically scans agent sessions' ring buffers for token/model patterns
// and emits status-event so the renderer can show context/usage badges.
const _agentLastStatus = new Map();
const _agentQuota = { gemini: null };
const _codexCliQuotaBySession = new Map();
const CODEX_CLI_USAGE_FRESH_MS = 2 * 60 * 1000;

// --- Codex JSONL-based usage scanner ---
// Codex CLI writes rate-limit snapshots to ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl.
// They are a passive fallback; manual refresh uses app-server for the selected profile.
// Each file contains token_count events with primary (5h) and secondary (7d) windows.
let _codexJsonlLastScan = 0;
let _codexJsonlCached = null;
const _codexJsonlCachedByRoot = new Map();
const CODEX_JSONL_THROTTLE_MS = 5_000;
const CODEX_JSONL_CANDIDATE_LIMIT = 20;

async function scanCodexJsonlUsage(sessionsDir = DEFAULT_CODEX_SESSIONS_ROOT, opts = {}) {
  try {
    const result = await codexJsonlUsageService.scan(sessionsDir, {
      minObservedAt: opts.minObservedAt || 0,
      candidateLimit: CODEX_JSONL_CANDIDATE_LIMIT,
    });
    return result.data;
  } catch {
    return null;
  }
}

async function scanCodexJsonlUsageThrottled(sessionsDir = DEFAULT_CODEX_SESSIONS_ROOT, opts = {}) {
  // A moved-in conversation can write several accounts' quotas to the original
  // history root. Persistent runtime records survive closing that conversation.
  let mixedHistory = true;
  try {
    mixedHistory = await require('./core/codex-jsonl-history-guard').isManagedCodexHistoryRootAsync({dataDir:getHubDataDir(),sessionsRoot:sessionsDir});
  } catch { /* Unknown provenance cannot label an account quota. */ }
  if (mixedHistory) {
    const prefix = path.resolve(sessionsDir).toLowerCase() + '|';
    for (const cachedKey of _codexJsonlCachedByRoot.keys()) if (cachedKey.startsWith(prefix)) _codexJsonlCachedByRoot.delete(cachedKey);
    _codexJsonlCached = null;
    return null;
  }
  const now = Date.now();
  const key = [
    path.resolve(sessionsDir || DEFAULT_CODEX_SESSIONS_ROOT).toLowerCase(),
    Math.floor(Number(opts.minObservedAt) || 0),
  ].join('|');
  const cached = _codexJsonlCachedByRoot.get(key);
  if (!opts.force && cached && now - cached.ts < CODEX_JSONL_THROTTLE_MS) return cached.data;
  const data = await scanCodexJsonlUsage(sessionsDir, opts);
  // A runtime migration can publish its marker while the worker is reading.
  let stillAttributed = false;
  try { stillAttributed = !(await require('./core/codex-jsonl-history-guard').isManagedCodexHistoryRootAsync({dataDir:getHubDataDir(),sessionsRoot:sessionsDir})); } catch {}
  if (!stillAttributed) { _codexJsonlCachedByRoot.delete(key); _codexJsonlCached = null; return null; }
  _codexJsonlCachedByRoot.set(key, { ts: now, data });
  _codexJsonlLastScan = now;
  _codexJsonlCached = data;
  return data;
}

// Token-based rolling-window tracker for Gemini/Codex (fallback).
const AGENT_LIMITS = {
  gemini: { tokens5h: 2_000_000, tokens7d: 50_000_000 },
  codex:  { tokens5h: 1_000_000, tokens7d: 10_000_000 },
};
const _agentTokenLog = { gemini: [], codex: [] }; // [{ts, tokens}]

function agentUsageScopeKey(sessionsRoot) {
  return path.resolve(sessionsRoot || DEFAULT_CODEX_SESSIONS_ROOT).toLowerCase();
}

function recordAgentTokens(kind, tokens, scopeKey = null) {
  if (!_agentTokenLog[kind]) return;
  _agentTokenLog[kind].push({ ts: Date.now(), tokens, scopeKey });
}

function calcAgentUsage(kind, scopeOrRoot = null) {
  const log = _agentTokenLog[kind];
  if (!log) return null;
  const now = Date.now();
  const H5 = 5 * 3600 * 1000;
  const D7 = 7 * 86400 * 1000;
  // Prune entries older than 7d
  while (log.length && log[0].ts < now - D7) log.shift();
  const scopeKey = scopeOrRoot ? agentUsageScopeKey(scopeOrRoot) : null;
  const scopedLog = scopeKey ? log.filter(e => e.scopeKey === scopeKey) : log;
  const tok5h = scopedLog.filter(e => e.ts >= now - H5).reduce((s, e) => s + e.tokens, 0);
  const tok7d = scopedLog.reduce((s, e) => s + e.tokens, 0);
  const lim = AGENT_LIMITS[kind];
  if (!lim) return null;
  if (tok5h === 0 && tok7d === 0) return null;
  return {
    usage5h: { pct: Math.min(100, Math.round(tok5h / lim.tokens5h * 100)), resetsAt: now + H5 },
    usage7d: { pct: Math.min(100, Math.round(tok7d / lim.tokens7d * 100)), resetsAt: now + D7 },
  };
}

const _agentBufferRevisions = new Map();
let _agentUsageBroadcastSignature = '';
async function scanAgentSessions(opts = {}) {
  const force = !!opts.force;
  const allSessions = sessionManager.getAllSessions();
  const liveIds = new Set(allSessions.map(s => s.id));
  for (const id of _agentBufferRevisions.keys()) if (!liveIds.has(id)) _agentBufferRevisions.delete(id);
  for (const s of allSessions) {
    if (['codex-app-server','acp'].includes(s.runtimeBackend)) continue;
    const runtimeKind = s.transcriptKind || s.kind;
    // agy reports quota via /usage; retired Gemini footer parsing is not evidence.
    if (/^gemini(?:-resume)?$/.test(runtimeKind) && require('./core/antigravity-config').isAntigravity(s)) continue;
    const isOpenAiCodex = s.kind === 'codex' || s.kind === 'codex-resume';
    if (runtimeKind !== 'gemini' && !isCodexBaseKind(runtimeKind) && !isKimiCliKind(runtimeKind)) continue;
    if (s.status === 'dormant') continue;
    const revision = sessionManager.getSessionOutputRevision?.(s.id);
    const bufferKey = revision == null ? null : `${runtimeKind}:${revision}`;
    if (!force && bufferKey !== null && _agentBufferRevisions.get(s.id) === bufferKey) continue;
    const buf = sessionManager.getSessionBuffer(s.id);
    if (!buf) continue;
    const plain = stripAnsi(buf);
    const parsed = runtimeKind === 'gemini'
      ? parseGeminiUsage(plain)
      : isKimiCliKind(runtimeKind)
        ? parseKimiUsage(plain)
        : parseCodexUsage(plain, { session: s });
    if (bufferKey !== null) _agentBufferRevisions.set(s.id, bufferKey);
    if (isOpenAiCodex && (parsed.usage5h || parsed.usage7d)) {
      const usageSig = JSON.stringify({ usage5h: parsed.usage5h || null, usage7d: parsed.usage7d || null });
      const usageKey = s.id + ':codex-cli-usage';
      if (_agentLastStatus.get(usageKey) !== usageSig) {
        _agentLastStatus.set(usageKey, usageSig);
        recordCodexCliUsage(
          _codexCliQuotaBySession,
          s,
          parsed,
          Date.now(),
          DEFAULT_CODEX_SESSIONS_ROOT,
        );
      }
    }
    if (parsed.tokensUsed) {
      const prev = _agentLastStatus.get(s.id + ':tok');
      if (prev !== parsed.tokensUsed) {
        const delta = prev ? parsed.tokensUsed - prev : parsed.tokensUsed;
        const scopeKey = isOpenAiCodex
          ? agentUsageScopeKey(s.codexSessionsRoot || DEFAULT_CODEX_SESSIONS_ROOT)
          : null;
        if (delta > 0 && !(isOpenAiCodex && s.codexRuntimeHome)) recordAgentTokens(isOpenAiCodex ? 'codex' : runtimeKind, delta, scopeKey);
        _agentLastStatus.set(s.id + ':tok', parsed.tokensUsed);
      }
    }
    // Gemini quotaPct → direct sidebar usage (real API quota from CLI footer)
    if (parsed.quotaPct != null) {
      const now = Date.now();
      const H5 = 5 * 3600 * 1000;
      const usageObj = { usage5h: { pct: parsed.quotaPct, resetsAt: now + H5 }, _ts: now };
      _agentQuota.gemini = usageObj;
    }
    if (!parsed.model && !parsed.tokensUsed && parsed.contextPct == null && parsed.quotaPct == null) continue;
    const prev = _agentLastStatus.get(s.id);
    const sig = JSON.stringify(parsed);
    if (prev === sig) continue;
    _agentLastStatus.set(s.id, sig);
    const payload = { sessionId: s.id };
    if (parsed.contextPct != null) payload.contextPct = parsed.contextPct;
    if (parsed.contextUsed != null) payload.contextUsed = parsed.contextUsed;
    if (parsed.contextMax != null) payload.contextMax = parsed.contextMax;
    if (parsed.model) {
      syncSessionRuntimeModel(s.id, parsed.model);
      payload.model = parsed.model;
    }
    sendToRenderer('status-event', payload);
  }
  // Expire stale CLI quota entries (no fresh CLI data for >10 min).
  const now = Date.now();
  if (_agentQuota.gemini && _agentQuota.gemini._ts && now - _agentQuota.gemini._ts > 10 * 60 * 1000) {
    _agentQuota.gemini = null;
  }
  pruneCodexCliUsage(_codexCliQuotaBySession, now, 10 * 60 * 1000);
  // Build and broadcast per-provider usage.
  // Manual app-server reads are authoritative for the selected profile. Newer
  // CLI/JSONL snapshots may supersede them only when the weekly reset boundary
  // proves they belong to the same account/window.
  const agentData = {};
  // Codex: visible `/usage` output is the freshest user-triggered source.
  // Fall back to JSONL token_count snapshots, then local token estimates.
  const codexScope = currentCodexUsageScope();
  const freshCodexCliUsage = selectCodexCliUsageForScope(_codexCliQuotaBySession, codexScope, {
    now,
    maxAgeMs: CODEX_CLI_USAGE_FRESH_MS,
    defaultSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  });
  const cachedCodexCliUsage = selectCodexCliUsageForScope(_codexCliQuotaBySession, codexScope, {
    now,
    maxAgeMs: 10 * 60 * 1000,
    defaultSessionsRoot: DEFAULT_CODEX_SESSIONS_ROOT,
  });
  const codexJsonl = freshCodexCliUsage ? null : await scanCodexJsonlUsageThrottled(codexScope.sessionsRoot, {
    force,
    minObservedAt: codexScope.authSinceMs || 0,
  });
  if (freshCodexCliUsage) {
    const payload = { ...freshCodexCliUsage, source: 'cli-usage', observedAt: freshCodexCliUsage._ts, _ts: freshCodexCliUsage._ts };
    agentData.codex = attachCodexUsageScope(payload, codexScope);
    cacheAgentUsage('codex', payload, codexScope);
  } else if (codexJsonl) {
    const payload = { ...codexJsonl, source: 'jsonl', _ts: codexJsonl.observedAt || now };
    agentData.codex = attachCodexUsageScope(payload, codexScope);
    cacheAgentUsage('codex', payload, codexScope);
  } else if (cachedCodexCliUsage) {
    const payload = { ...cachedCodexCliUsage, source: 'cli', observedAt: cachedCodexCliUsage._ts, _ts: cachedCodexCliUsage._ts };
    agentData.codex = attachCodexUsageScope(payload, codexScope);
    cacheAgentUsage('codex', payload, codexScope);
  } else {
    const usage = calcAgentUsage('codex', codexScope.sessionsRoot);
    if (usage) {
      const payload = { ...usage, source: 'estimate', observedAt: now, _ts: now };
      agentData.codex = attachCodexUsageScope(payload, codexScope);
      cacheAgentUsage('codex', payload, codexScope);
    } else {
      agentData.codex = attachCodexUsageScope({ usage5h: null, usage7d: null, unavailable: true }, codexScope);
    }
  }
  const inMemoryLiveForScope = _codexLiveUsage && _codexLiveUsage.scopeKey === codexScope.scopeKey
    ? expireCodexUsageWindows(_codexLiveUsage, now)
    : null;
  const diskForScope = loadUsageCacheForCurrentConfig().codex;
  const cachedLiveForScope = diskForScope && diskForScope.source === 'app-server'
    ? expireCodexUsageWindows(diskForScope, now)
    : null;
  const liveForScope = mergeCodexEntry(cachedLiveForScope, inMemoryLiveForScope, now);
  if (shouldPreferCodexLiveUsage(liveForScope, agentData.codex, now)) {
    agentData.codex = liveForScope;
    cacheAgentUsage('codex', liveForScope, codexScope);
  }
  agentData.codex = mergeCodexEntry(diskForScope, agentData.codex, now);
  // Gemini: quota from CLI footer > token estimates
  if (_agentQuota.gemini) {
    const gemData = { usage5h: _agentQuota.gemini.usage5h };
    const tokenUsage = calcAgentUsage('gemini');
    if (tokenUsage && tokenUsage.usage7d) gemData.usage7d = tokenUsage.usage7d;
    agentData.gemini = gemData;
    cacheAgentUsage('gemini', gemData);
  } else {
    const usage = calcAgentUsage('gemini');
    if (usage) { agentData.gemini = usage; cacheAgentUsage('gemini', usage); }
  }
  const broadcastSignature = JSON.stringify(agentData);
  if (Object.keys(agentData).length > 0 && (force || broadcastSignature !== _agentUsageBroadcastSignature)) {
    _agentUsageBroadcastSignature = broadcastSignature;
    sendToRenderer('agent-usage', agentData);
  }
  return agentData;
}

let _agentScanInterval = null;
let _agentScanInFlight = null;
let _deepseekBalanceRefreshInFlight = null;
let _deepseekBalanceLastAttempt = 0;
let _kimiUsageRefreshInFlight = null;
let _kimiUsageLastAttempt = 0;
let _codexUsageRefreshInFlight = null;
let _codexUsageLastAttempt = 0;
const DEEPSEEK_BALANCE_REFRESH_MS = 5 * 60 * 1000;
const KIMI_USAGE_REFRESH_MS = 5 * 60 * 1000;
const CODEX_USAGE_REFRESH_MS = 5 * 60 * 1000;

function refreshCodexUsageIfDue(force = false) {
  const now = Date.now();
  if (_codexUsageRefreshInFlight) return _codexUsageRefreshInFlight;
  if (!force && now - _codexUsageLastAttempt < CODEX_USAGE_REFRESH_MS) return null;
  _codexUsageLastAttempt = now;
  _codexUsageRefreshInFlight = refreshCodexAccountUsageLive()
    .then((codex) => {
      sendToRenderer('agent-usage', { codex });
      return codex;
    })
    .finally(() => { _codexUsageRefreshInFlight = null; });
  return _codexUsageRefreshInFlight;
}

function refreshDeepSeekBalanceIfDue(force = false) {
  const now = Date.now();
  if (_deepseekBalanceRefreshInFlight) return _deepseekBalanceRefreshInFlight;
  if (!force && now - _deepseekBalanceLastAttempt < DEEPSEEK_BALANCE_REFRESH_MS) return null;
  _deepseekBalanceLastAttempt = now;
  _deepseekBalanceRefreshInFlight = refreshDeepSeekAccountBalanceLive()
    .then((deepseek) => {
      sendToRenderer('agent-usage', { deepseek });
      return deepseek;
    })
    .catch(() => null)
    .finally(() => { _deepseekBalanceRefreshInFlight = null; });
  return _deepseekBalanceRefreshInFlight;
}

function refreshKimiUsageIfDue(force = false) {
  const now = Date.now();
  if (_kimiUsageRefreshInFlight) return _kimiUsageRefreshInFlight;
  if (!force && now - _kimiUsageLastAttempt < KIMI_USAGE_REFRESH_MS) return null;
  _kimiUsageLastAttempt = now;
  _kimiUsageRefreshInFlight = refreshKimiAccountUsageLive()
    .then((kimi) => {
      sendToRenderer('agent-usage', { kimi });
      return kimi;
    })
    .catch(() => null)
    .finally(() => { _kimiUsageRefreshInFlight = null; });
  return _kimiUsageRefreshInFlight;
}

function startAgentScanner() {
  if (_agentScanInterval) return;
  // 这里每 5 秒只扫本机会话记录（Codex 会话自带的额度就从这里来），不再定时联网查 Gemini、Codex；
  // 联网查询只在用户点账号行或「刷新」按钮时发生（registerUsageIpc / refresh-account-profile-usage 的 force 路径）。
  // Antigravity 号用过后读一次 /usage，并每 30 分钟非强制兜底一次（详见 main/usage/usage-activity-refresh.js）。
  const run = () => {
    if (_agentScanInFlight) return _agentScanInFlight;
    _agentScanInFlight = scanAgentSessions()
      .catch(error => console.warn('[usage-scan] failed:', error && error.message))
      .finally(() => { _agentScanInFlight = null; });
    return _agentScanInFlight;
  };
  void run();
  void claudeAccountRefresh.tick();
  refreshDeepSeekBalanceIfDue(true);
  refreshKimiUsageIfDue(true);
  const quotaBarOn = require('./core/distribution').featureEnabled('quotaBar');
  const tick = () => {
    void run();
    void claudeAccountRefresh.tick();
    if (quotaBarOn) void usageActivityRefresh.tick().catch(() => {});
    refreshDeepSeekBalanceIfDue(false);
    refreshKimiUsageIfDue(false);
  };
  // 回到 Hub 窗口时 3 秒后扫一次；定时只作 60 秒兜底（原来 5 秒一轮，一天约占主进程半小时）。
  // 点账号行、刷新按钮仍走 registerUsageIpc 的强制路径，立即读。
  // 回合结束后再补一次（46 秒后）：Antigravity 额度要等账号安静 45 秒才读，读到的才是这轮用完的余量。
  let kickTimer = null, lastTickAt = 0;
  const runTick = () => { lastTickAt = Date.now(); tick(); };
  const kick = () => { if (kickTimer) return; kickTimer = setTimeout(() => { kickTimer = null; runTick(); }, 3000); kickTimer.unref?.(); };
  const afterTurn = () => { kick(); const t = setTimeout(kick, 46_000); t.unref?.(); };
  for (const event of ['turn-complete', 'turn-error', 'turn-aborted']) transcriptTap.on(event, afterTurn);
  app.on('browser-window-focus', kick);
  // 终端里跑着的 Codex / Gemini / Kimi 会话：上下文百分比、模型、额度从屏幕页脚解析，有这类会话在跑时保持 10 秒一扫；
  // 没有时只做 60 秒兜底。
  const ptyAgentLive = () => sessionManager.getAllSessions().some(s => {
    if (s.status === 'dormant' || ['codex-app-server', 'acp', 'agy-acp'].includes(s.runtimeBackend)) return false;
    const k = s.transcriptKind || s.kind;
    return k === 'gemini' || isCodexBaseKind(k) || isKimiCliKind(k);
  });
  const fallbackMs = Number(process.env.HUB_USAGE_SCAN_MS) || 60_000;
  _agentScanInterval = setInterval(() => {
    const since = Date.now() - lastTickAt;
    if (since >= fallbackMs || (since >= 10_000 && ptyAgentLive())) runTick();
  }, 10_000);
}

app.whenReady().then(async () => {
  traceStartup('app.whenReady');
  // 继承来的 CODEAGENT3_CONFIG_DIR 采用还是忽略（core/codeagent-config.js loadInheritedDecision）：只在有继承值、且不是默认 ~/.cac 时
  // 读一次注册表（PowerShell，8 秒超时），和下面的启动工作并行；部署 CodeAgent hook 前等它出结果，之后的会话、hook、直查用同一个判定。
  const codeagentInheritedReady = (async () => {
    // 判定看的是继承来的原始环境（core/clean-launch-env.js inheritedEnv，启动自检前的那份）。
    // 判定出来后，确认不该用（落在号池里 / 注册表里没有）就从 Hub 进程环境里去掉（core/clean-launch-env.js），Hub 的终端和之后的再启动都不再带。
    try {
      const launchEnv = require('./core/clean-launch-env');
      const decision = await require('./core/codeagent-config').loadInheritedDecision({ env: launchEnv.inheritedEnv(), dataDir: getHubDataDir() });
      try { launchEnv.applyConfigDirDecision(decision, { dataDir: getHubDataDir() }); } catch (error) { console.warn('[launch-env] 去掉继承的配置目录失败：' + error.message); }
      return decision;
    }
    catch (error) { console.warn('[codeagent-config] 判定继承的配置目录失败（按忽略处理）：' + error.message); return null; }
  })();
  // macOS 应用菜单（含 ⌘C/⌘V/⌘Z/全选/撤销）必须在 ready 后立即装上。
  installMacApplicationMenu();
  // Source-mode Electron has no installed exe identity of its own. Keep a
  // branded Start Menu shortcut + Jump List relaunch task bound to the Hub
  // AUMID, or Windows can cache a bare electron.exe relaunch command. Isolated
  // E2E Hubs must never touch this production Shell registration.
  if (process.platform === 'win32' && !isIsolatedHub()) {
    // 安装版：图标只能用 exe 自己内嵌的那份。claude-wx.ico 在 app.asar 里，Hub 自己读得到（健康检查照样通过），
    // 2026-10-13：图标文件解包到 app.asar.unpacked（package.json asarUnpack），资源管理器读得到，
    // 一键更新也会换掉它；没有（老安装包）才退回 exe 自带的图标。
    const unpackedHubIcon = HUB_IS_PACKAGED ? path.join(process.resourcesPath, 'app.asar.unpacked', 'claude-wx.ico') : null;
    const hubIconPath = HUB_IS_PACKAGED
      ? (unpackedHubIcon && fs.existsSync(unpackedHubIcon) ? unpackedHubIcon : process.execPath)
      : path.join(__dirname, 'claude-wx.ico');
    const hubProductVersion = (() => {
      try { return require('./package.json').version || ''; } catch { return ''; }
    })();
    const brandingOptions = {
      execPath: process.execPath,
      icoPath: hubIconPath,
      productVersion: hubProductVersion,
    };

    const startShellIntegration = (execPath) => {
      const windowsShellOptions = {
        app,
        shell,
        appRoot: __dirname,
        execPath,
        isPackaged: HUB_IS_PACKAGED,
        iconPath: hubIconPath,
      };
      const shellResult = ensureWindowsShellIntegration(windowsShellOptions);
      if (shellResult.legacyBackupPath) {
        console.warn(`[windows-shell] retired broken Electron shortcut: ${shellResult.legacyBackupPath}`);
      }
      if (windowsShellWatchdog) windowsShellWatchdog.stop();
      // The canonical shortcut was observed disappearing hours after a successful
      // repair, leaving an otherwise valid .ico rendered as Windows' white-page
      // placeholder. Re-check the tiny Shell Link every 15s and repair drift.
      windowsShellWatchdog = startWindowsShellIntegrationWatchdog({
        ...windowsShellOptions,
        // 每一拍无条件重贴窗口图标：Explorer 重启丢 HICON 时快捷方式是好的，
        // 健康检查不会失败，onRepair 不会触发（详见 reassertHubWindowIcon 注释）。
        onTick: reassertHubWindowIcon,
        onRepair: reassertHubWindowIcon,
      });
      return windowsShellOptions.execPath;
    };

    // 快捷方式先指向当前可用的启动器：品牌化副本在就用它，不在就回落 electron.exe。
    let hubLaunchExePath = startShellIntegration(HUB_IS_PACKAGED ? process.execPath : resolveHubLaunchExePath(brandingOptions));

    // 安装版：一键更新换了图标、exe 还是旧的 —— 把开始菜单、桌面、任务栏固定项里指向本程序的快捷方式图标改指向新图标。
    if (HUB_IS_PACKAGED && hubIconPath !== process.execPath) {
      try {
        const { refreshPackagedShortcutIcons, getShortcutPaths } = require('./core/windows-shell-integration');
        const changed = refreshPackagedShortcutIcons({
          shell, execPath: process.execPath, iconPath: hubIconPath,
          shortcutFiles: [getShortcutPaths({ app }).shortcutPath],
          dirs: [app.getPath('desktop'), path.join(app.getPath('appData'), 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')],
        });
        if (changed.length) {
          console.log(`[windows-shell] 快捷方式换成新图标：${changed.map(f => path.basename(f)).join('、')}`);
          // 让资源管理器刷新图标缓存，任务栏不用等重新登录。
          const ie4uinit = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ie4uinit.exe');
          if (fs.existsSync(ie4uinit)) spawn(ie4uinit, ['-show'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        }
      } catch (error) {
        console.warn('[windows-shell] 快捷方式图标更新失败：', error.message);
      }
    }

    // 发行版的免安装包（zip 解压即用）第一次打开时在桌面建快捷方式（core/portable-desktop-shortcut.js）。
    // 隔离的测试实例（发版验收会启动免安装包）不碰真实桌面。
    if (HUB_IS_PACKAGED && require('./core/distribution').community && !isIsolatedHub()) {
      try {
        const r = require('./core/portable-desktop-shortcut').ensurePortableDesktopShortcut({
          shell, execPath: process.execPath, desktopDir: app.getPath('desktop'), dataDir: getHubDataDir(),
          name: require('./core/distribution').productName, iconPath: hubIconPath !== process.execPath ? hubIconPath : '',
        });
        if (r.action !== 'skipped') console.log(`[portable-shortcut] ${r.action}：${r.linkPath}`);
      } catch (error) {
        console.warn('[portable-shortcut] 桌面快捷方式没建成：', error.message);
      }
    }

    // 品牌化副本缺失或过期时后台重建。electron.exe 220MB+，读+改资源+写一整遍
    // 要好几秒，绝不能在主进程同步跑；用 ELECTRON_RUN_AS_NODE 起子进程。
    // 只新增/替换 AIHubCommunity.exe，永不触碰 electron.exe（node_modules 完整性铁律）。
    // 安装版的 exe 在打包时已经换好图标和版本信息，不需要（也做不到：脚本和 resedit 都在 app.asar 里）运行时品牌化。
    const brandingState = HUB_IS_PACKAGED ? { healthy: true } : describeBrandingHealth(brandingOptions);
    if (!brandingState.healthy && brandingState.expected) {
      console.log(`[hub-brand] ${brandingState.message}，后台重建中`);
      const child = spawn(process.execPath, [path.join(__dirname, 'scripts', 'brand-hub-exe.js')], {
        cwd: __dirname,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let childLog = '';
      child.stdout.on('data', d => { childLog += d.toString(); });
      child.stderr.on('data', d => { childLog += d.toString(); });
      child.on('error', err => console.warn(`[hub-brand] spawn 失败：${err.message}`));
      child.on('exit', (code) => {
        if (code !== 0) {
          console.warn(`[hub-brand] 重建失败 (exit ${code})，快捷方式继续用 electron.exe\n${childLog.trim()}`);
          return;
        }
        const rebuiltExePath = resolveHubLaunchExePath(brandingOptions);
        if (rebuiltExePath === hubLaunchExePath) return;
        // 重建成功：把快捷方式和 Jump List 重指到品牌化 exe。下次从桌面启动，
        // 窗口类图标就是橙色 logo，Explorer 再怎么重建任务栏都摸不到 Electron 原子。
        hubLaunchExePath = startShellIntegration(rebuiltExePath);
        console.log(`[hub-brand] 已重建并重指快捷方式：${rebuiltExePath}`);
      });
      child.unref();
    }
  }
  const _home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  // Isolated E2E must not mutate or poll production ~/.claude settings. Real
  // Claude integration tests provide their own config explicitly; ordinary
  // renderer/PTY tests need no hook deployment at all.
  // 端到端测试可以在完全伪造的 home 里部署 hook（CLAUDE_HUB_HOME_DIR 必须就是当前 home）。
  const e2eFakeHome = process.env.CLAUDE_HUB_E2E_FAKE_HOME === '1' && !!process.env.CLAUDE_HUB_HOME_DIR
    && path.resolve(process.env.CLAUDE_HUB_HOME_DIR).toLowerCase() === path.resolve(_home).toLowerCase();
  const claudeDirs = isIsolatedHub() && !e2eFakeHome
    ? []
    : ['.claude', '.claude-deepseek'].map(dir => path.join(_home, dir))
      .filter((dir, index) => index === 0 || fs.existsSync(dir));
  const hookSourceScriptsDir = HUB_IS_PACKAGED && !require('./core/distribution').full
    ? path.join(process.resourcesPath, 'scripts')
    : path.join(__dirname, 'scripts');
  traceStartup('deploy hooks start');
  // 2026-05-05 maintainer：所有 Claude family 隔离配置目录都必须部署 Stop hook，否则
  //   该家族 sub session 完成时 CC 不调 hook → notifyClaudeStop 永不触发 →
  //   ClaudeTap.JsonlTail 永不启动 → stop_reason 主路径 + idle 兜底全失效 →
  //   群聊卡片自动同步死，只能等 5min 硬 timeout 或用户手动点提取。
  //   scripts/session-hub-hook.py 也不存在。与 findTranscriptByCCSessionId 的
  //   candidateRoots 列表对齐，单一真理源应在 ai-kinds.js（后续可重构）。
  // 账号对齐（2026-10-24）：独立账号目录先按我的账号同步设置/技能/插件/MCP，再装 hook。
  // 账号对齐的逐文件比对放到窗口出现之后的后台线程（2026-11-08），见文件末尾的启动收尾。
  for (const claudeDir of claudeDirs) ensureHooksDeployed(claudeDir);
  // 会话启动前再补一次：运行中新加的账号目录也能当场装上。隔离 Hub 不碰真实账号目录。
  sessionManager.deployClaudeProfileHooks = (dir, { managed = false } = {}) => {
    if (managed) {
      // Managed runtimes keep their own settings/history; inherit only completed
      // onboarding so new accounts and previously stranded runtimes behave alike.
      const home = process.env.CLAUDE_HUB_HOME_DIR || process.env.USERPROFILE || process.env.HOME || os.homedir();
      require('./core/claude-profile-align').alignClaudeOnboarding({
        primaryStateFile: path.join(home, '.claude.json'), profileDir: dir });
      ensureHooksDeployed(dir);
    }
    else if (!isIsolatedHub()) {
      // 设置项开会话前同步到位；技能文件比对要 1.8 秒，已镜像过的账号放后台，从没镜像过的账号这次同步做完，首个会话不缺技能。
      const firstMirror = !require('./core/claude-profile-align').hasMirrored(dir);
      alignClaudeProfileDir(dir, { mirror: firstMirror });
      ensureHooksDeployed(dir);
      if (!firstMirror) backgroundAlignClaudeProfiles([dir]);
    }
  };
  // 隔离 Hub 只在测试显式指定了它的配置目录时部署，绝不碰真实 home。
  const codeagentHookTargets = [];
  try {
    await codeagentInheritedReady;
    const codeagentConfig = require('./core/codeagent-config').resolveCodeAgentConfig(process.env);
    // 继承来的配置目录采用 / 忽略都在日志里记一笔（不写路径）；放到下一轮事件循环，不占启动时间
    setImmediate(() => {
      try {
        const startEnv = require('./core/clean-launch-env').inheritedEnv();
        const inherited = require('./core/codeagent-config').inheritedConfigDirInfo(startEnv, undefined, { dataDir: getHubDataDir() });
        if (inherited) console.warn(`[codeagent-config] ${inherited.note}（变量 ${inherited.variable}，来源 ${inherited.origin}，${inherited.inPool ? '它落在号池目录里' : '它不在号池目录里'}）；个人账号目录来源：${require('./core/codeagent-config').configDirSource(startEnv)}`);
      } catch (error) { console.warn('[codeagent-config] 核对继承的配置目录失败：' + error.message); }
    });
    // 不带 CodeAgent 的发行版（纯净版、队员版）不碰本机的 CodeAgent 配置目录（2026-11-26 审查）。
    const allowed = !require('./core/distribution').kindAllowed('codeagent') ? false : isIsolatedHub() ? !!process.env.AI_HUB_CODEAGENT_CONFIG_DIR : true;
    if (allowed && fs.existsSync(codeagentConfig.configDir)) {
      // choiceGateMatcher：自动派活会话拒绝提问工具的 hook（core/auto-dispatch-rules.js，可关）。
      const settingsOptions = { events: require('./core/codeagent-config').HOOK_EVENTS,
        manageStatusLine: false, managePermissionMode: false, choiceGateMatcher: require('./core/auto-dispatch-rules').gateMatcher() };
      const result = ensureClaudeHookIntegration({ claudeDir: codeagentConfig.configDir,
        sourceScriptsDir: hookSourceScriptsDir, logger: console, settingsOptions });
      if (result.errors.length) console.warn(`[codeagent-hooks] ${codeagentConfig.configDir}: ${result.errors.join('；')}`);
      codeagentHookTargets.push({ dir: codeagentConfig.configDir, settingsOptions });
      // 个人账号默认模型的留痕（2026-10-19）：settings.json 的 model 每变一次记一行来源，只看不改。
      // 只读文件、只写 Hub 自己的日志，不碰账号配置；AI_HUB_CODEAGENT_SETTINGS_WATCH=0 可关。
      if (process.env.AI_HUB_CODEAGENT_SETTINGS_WATCH !== '0') try { codeagentSettingsWatch = require('./core/codeagent-default-model-guard').watchPersonal({ dataDir: getHubDataDir(), dir: codeagentConfig.configDir }); }
      catch (error) { console.warn('[codeagent-default-model] 看护没启动：' + error.message); }
    }
  } catch (error) { console.warn('[codeagent-hooks] skipped:', error.message); }
  // CodeAgent 号池（core/codeagent-pool.js）：每个号的配置目录在启动会话前按同样方式部署 Hub 的 hook。
  sessionManager.deployCodeAgentHooks = dir => {
    const result = ensureClaudeHookIntegration({ claudeDir: dir, sourceScriptsDir: hookSourceScriptsDir, logger: console,
      settingsOptions: { events: require('./core/codeagent-config').HOOK_EVENTS, manageStatusLine: false, managePermissionMode: false,
        choiceGateMatcher: require('./core/auto-dispatch-rules').gateMatcher() } });
    if (result.errors.length) throw new Error(result.errors.join('；'));
  };
  // settings.json can be rewritten by Claude settings/plugin changes while the
  // Hub keeps running. A one-time boot merge is therefore insufficient: the
  // screenshot incident had UserPromptSubmit=[] and no Hub Stop hook five
  // hours after launch. Periodically repair only Hub-owned entries.
  if (claudeDirs.length || codeagentHookTargets.length) {
    claudeHookWatchdog = startClaudeHookIntegrationWatchdog({
      claudeDirs: [...claudeDirs, ...codeagentHookTargets],
      sourceScriptsDir: hookSourceScriptsDir,
      logger: console,
    });
  }
  traceStartup('deploy hooks done');
  // file-scope-guard hook 被中断/硬杀留下的 file-claims.json.tmp.<pid> 孤儿（只收 1 小时前的）。
  try {
    const tmpCleanup = cleanupFileClaimsTmp(getHubDataDir());
    if (tmpCleanup.removed) console.log(`[群聊] 清理 file-claims 临时文件孤儿 ${tmpCleanup.removed} 个`);
    if (tmpCleanup.errors.length) console.warn(`[群聊] file-claims 临时文件清理部分失败：${tmpCleanup.errors.slice(0, 3).join('；')}`);
  } catch (error) {
    console.warn('[群聊] file-claims 临时文件清理失败:', error && error.message);
  }
  traceStartup('codex config start');
  ensureCodexContextConfig();
  traceStartup('codex config done');
  traceStartup('gemini mcp install start');
  ensureGeminiMcpInstalled();
  traceStartup('gemini mcp install done');
  try {
    hangStackOptIn = require('./core/renderer-crash-recovery.js').installHangStackOptIn({
      protocol, net, indexPath: path.join(__dirname, 'renderer', 'index.html'),
    });
    hangStackOptIn?.arm();
  } catch (error) { console.warn('[window] hang-stack opt-in failed:', error && error.message); }
  traceStartup('createWindow start');
  createWindow();
  traceStartup('createWindow done');
  traceStartup('hook listen start');
  hookPort = await listenWithFallback();
  if (hookPort) {
    console.log(`[群聊] hook server listening on 127.0.0.1:${hookPort}`);
    sessionManager.hookPort = hookPort;
  } else {
    console.warn('[群聊] hook server failed to bind — falling back to silence detection');
  }
  traceStartup(`hook listen done (${hookPort || 'none'})`);
  sendToRenderer('hook-status', { up: hookPort !== null, port: hookPort });

  // 2026-06-05 联邦记忆下线：claude-memory-loader 只做 readFileSync，无需预热

  // 2026-05-16 maintainer：写 per-PID 控制文件（含 hookPort + cdpPort + HOOK_TOKEN）。
  //   救援脚本 tools/hub-escape.ps1 通过 <dataDir>/control/<pid>.json 发现 Hub
  //   端口和 token。CDP 端口从 <userData>/DevToolsActivePort 读取（Chromium 写入）。
  try {
    const dataDir = getHubDataDir();
    let cdpPort = null;
    if (process.env.CLAUDE_HUB_NO_CDP !== '1') {
      // Chromium 只在 --remote-debugging-port=0（OS 自动分配）时才写 DevToolsActivePort 文件；
      // 当 CLI 已传明确端口（E2E hub-launcher 场景）时直接从 argv 解析。
      if (_hasCdpSwitch) {
        const m = process.argv.find(a => a.startsWith('--remote-debugging-port='));
        if (m) {
          const p = parseInt(m.split('=')[1], 10);
          if (!isNaN(p) && p > 0) cdpPort = p;
        }
      } else {
        cdpPort = await hubControl.readDevToolsActivePort(app.getPath('userData'));
        if (!cdpPort) console.warn('[hub-control] DevToolsActivePort not ready within 3s — CDP backdoor may be unreachable');
      }
    }
    const removed = hubControl.cleanStale(dataDir);
    if (removed.length) console.log(`[hub-control] cleaned stale entries for pids: ${removed.join(', ')}`);
    hubControl.writeControlFile({
      pid: process.pid,
      hookPort,
      cdpPort,
      token: HOOK_TOKEN,
      dataDir,
      startedAt: Date.now(),
      nativeOwnershipVersion: 1,
      sessionExclusiveVersion: 1,
    });
    console.log(`[hub-control] control file written: pid=${process.pid} hookPort=${hookPort} cdpPort=${cdpPort}`);
  } catch (e) {
    console.warn('[hub-control] init failed:', e.message);
  }

  traceStartup('startAgentScanner');
  startAgentScanner();
  sessionAutoSuspendScheduler.start();
  if (!isIsolatedHub()) setTimeout(alignClaudeProfilesAfterBoot, 3000);
});

let shutdownDrainState = 'idle';
let shutdownDrainPromise = null;
let shutdownAllowsForceEscalation = false;
let shutdownForcedExit = false;
let finalShutdownCleanupDone = false;
let hookServerClosedForShutdown = false;

function closeHookServerForShutdown() {
  if (hookServerClosedForShutdown) return;
  hookServerClosedForShutdown = true;
  try { hookServer.close(); } catch (error) {
    console.warn('[shutdown] hook server close failed:', error && error.message);
  }
}

async function runFinalShutdownCleanup() {
  if (finalShutdownCleanupDone) return { clean: true, errors: [] };
  finalShutdownCleanupDone = true;
  const errors = [];
  const capture = (label, action) => {
    try { action(); }
    catch (error) { errors.push({ label, message: error && error.message ? error.message : String(error) }); }
  };
  capture('desktop-notification', () => desktopNotificationController?.dispose());
  desktopNotificationController = null;
  capture('hub-pet', () => hubPetController?.dispose());
  hubPetController = null;
  capture('completion-notifier', () => completionNotifier.dispose());
  capture('session-auto-suspend', () => sessionAutoSuspendScheduler?.stop());
  capture('claude-hook-watchdog', () => claudeHookWatchdog?.stop());
  capture('codeagent-settings-watch', () => codeagentSettingsWatch?.stop());
  claudeHookWatchdog = null;
  capture('windows-shell-watchdog', () => windowsShellWatchdog?.stop());
  windowsShellWatchdog = null;
  capture('terminal-output-batcher', () => terminalOutputBatcher.dispose({ flush: true }));
  capture('claude-profile-align', () => { void claudeProfileAlignRunner?.close(); });
  capture('dev-workbench', () => devWorkbench?.dispose());
  capture('progress-cards', () => progressCards?.stop());
  capture('hub-assistant', () => assistantService?.close());
  capture('web-roundtable', () => webRoundtable?.dispose());
  capture('web-sessions', () => webSessions?.dispose());
  capture('company-assistant', () => companyAssistantService?.close());
  capture('company-ai', () => companyAiTasks?.close());
  capture('company-web-ai', () => companyWebAi?.close());
  capture('company-forum', () => { companyForumService?.close(); companyForumBrowser?.close(); });
  capture('hub-orchestration', () => global.__orchestrationService?.stop());
  capture('hub-team', () => global.__teamService?.stop());
  capture('hub-phone', () => phoneService?.close());
  clearTimeout(sessionSearchPrewarmTimer);
  const workerResults = await Promise.allSettled([
    transcriptParserService.close(),
    sessionSearchService.close(),
    codexJsonlUsageService.close(),
    require('./core/agy-acp-pool').disposeDefaultPool(),
  ]);
  workerResults.forEach((result, index) => {
    if (result.status === 'rejected') {
      errors.push({
        label: ['transcript-parser', 'session-search', 'codex-usage', 'agy-acp-pool'][index],
        message: result.reason && result.reason.message ? result.reason.message : String(result.reason),
      });
    }
  });
  capture('dev-chat-history', () => { clearInterval(devChatHistoryTimer); nativeGroupContent.dispose(); nativeItemNotifications.dispose(); devChatHistory.dispose(); });
  capture('session-token-usage', () => sessionUsageService.dispose());
  capture('transcript-tap', () => transcriptTap.dispose());
  // 让另一台/另一个 Hub 可以立即恢复同一个 native session；崩溃场景
  // 仍由 registry 的过期租约兜底。
  if (xresearchBridge && typeof xresearchBridge.releaseAllOwnership === 'function') {
    capture('xresearch-ownership', () => xresearchBridge.releaseAllOwnership());
  }
  if (agentLeagueBridge && typeof agentLeagueBridge.stopScheduler === 'function') {
    capture('agent-league-scheduler', () => agentLeagueBridge.stopScheduler());
  }
  // 2026-05-07 maintainer：退出时保证三层都同步落盘——state.json（lock + merge）、
  //   per-meeting JSON、per-session JSON。任意一层丢了，下次 boot 的 selfHeal
  //   都能从另一层恢复。
  capture('usage-cache', () => flushUsageCacheSync());
  try {
    meetingStore.flushAll();
    console.log('[群聊] meeting-store flushed on quit');
  } catch (err) {
    errors.push({ label: 'meeting-store', message: err && err.message ? err.message : String(err) });
    console.warn('[群聊] meeting-store flush failed:', err.message);
  }
  try {
    sessionStore.flushAll();
    console.log('[hub] session-store flushed on quit');
  } catch (err) {
    errors.push({ label: 'session-store', message: err && err.message ? err.message : String(err) });
    console.warn('[hub] session-store flush failed:', err.message);
  }

  const clean = errors.length === 0 && !shutdownForcedExit;
  try {
    stateStore.save({ version: 1, cleanShutdown: clean, sessions: lastPersistedSessions, meetings: meetingManager.getAllMeetings(), immersiveByMeeting: _immersiveByMeeting }, { sync: true });
  } catch (error) {
    errors.push({ label: 'state-store', message: error && error.message ? error.message : String(error) });
  }

  // 2026-05-16 maintainer：清理自己的控制文件。unlinkSelf 内部已 try/catch + warn 非 ENOENT 错误，
  // 不外抛，所以这里裸调即可，不再加外层 catch（避免盖住内部 warn）。
  capture('hub-control', () => hubControl.unlinkSelf(getHubDataDir(), process.pid));
  if (errors.length) {
    finalShutdownCleanupDone = false;
    console.error('[shutdown] cleanup completed with errors:', errors);
  }
  return { clean: errors.length === 0, errors };
}

function restoreWindowAfterFailedShutdown(reason = '') {
  // 点「立即重启」后退出被取消（v1.1.2，参照 HUB-H r43）：一键更新回到「已下载好」，替换脚本看到放弃标记就结束，不会过后再开一个 Hub。
  try { appUpdateControllerRef?.applyCancelled?.(reason); } catch (error) { console.warn('[shutdown] app-update cancel failed:', error && error.message); }
  try {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    if (process.env.CLAUDE_HUB_E2E_WINDOW_MODE !== 'hidden') {
      mainWindow.show();
      mainWindow.focus();
    }
  } catch (error) {
    console.error('[shutdown] failed to preserve a retryable Hub window:', error && error.message);
  }
}

// The renderer throttles persist-sessions (up to 2 s), so its newest workscene
// may not have reached Main yet. Ask for it and wait for the acknowledgement:
// the renderer sends persist-sessions first and the ack second, and Main
// handles one renderer's messages in order, so the ack proves the workscene
// is in lastPersistedSessions. Without waiting, a close with no live PTY
// drained at once and the final save could beat the reply.
function flushRendererWorkscene(timeoutMs = 1500) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(false);
  const requestId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return new Promise(resolve => {
    let timer = null;
    const onAck = (_event, ackId) => { if (ackId === requestId) finish(true); };
    const finish = ok => {
      clearTimeout(timer);
      ipcMain.removeListener('hub:flush-workscene:done', onAck);
      resolve(ok);
    };
    timer = setTimeout(() => {
      console.warn('[shutdown] renderer did not confirm the final workscene; saving the last one received');
      finish(false);
    }, timeoutMs);
    ipcMain.on('hub:flush-workscene:done', onAck);
    try { mainWindow.webContents.send('hub:flush-workscene', { requestId }); }
    catch { finish(false); }
  });
}

// 退出各段耗时：flushMs 等界面交最后状态，drainMs 等终端退出，cleanupMs 收尾落盘。
function recordShutdownTiming(entry) {
  try {
    const { startedAt, ...record } = entry;
    const file = path.join(getHubDataDir(), 'diagnostics', 'shutdown-timings.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(record) + '\n');
  } catch (error) { console.warn('[shutdown] 耗时记录失败：' + error.message); }
}

function beginGracefulHubShutdown(reason, { beforeQuit } = {}) {
  if (shutdownDrainPromise) {
    // 普通关闭窗口途中再次点右上角关闭：不等宽限期，立刻升级为强行终止卡住的会话；
    // 重启续跑或一键更新「立即重启」期间不触发强杀升级。
    if (reason === 'window-close-requested' && shutdownAllowsForceEscalation) sessionManager.escalateShutdown?.();
    return shutdownDrainPromise;
  }

  shutdownDrainState = 'draining';
  shutdownForcedExit = false;
  // 重启后一键续跑：趁终端还没停，记下此刻回合还在进行的会话（core/hub-assistant/restart-resume.js）。
  try { autoResume?.close(); } catch {}
  const glassesKeepAliveClosed = Promise.resolve(glassesKeepAlive?.close?.(10_000)).catch(() => {});
  try { assistantService?.restartResume?.capture(); } catch (error) { console.warn('[shutdown] 在答题的会话没记下：', error && error.message); }
  global.__deliveryEngine?.freeze();
  global.__orchestrationService?.freeze(); global.__teamService?.freeze();
  console.log(`[shutdown] draining PTYs before Electron teardown (${reason})`);
  // Freeze Agent League dispatch before SessionManager starts terminating PTYs.
  // Active tasks remain durable/orphan-recoverable and the phase lease is only
  // released by final cleanup after every PTY exit callback has settled.
  if (agentLeagueBridge && typeof agentLeagueBridge.beginHandoff === 'function') {
    try { agentLeagueBridge.beginHandoff(reason); }
    catch (error) { console.warn('[shutdown] agent league handoff preparation failed:', error && error.message); }
  }
  // 一键更新「立即重启」（phase === 'applying'）走 app.quit() → before-quit，不经 beforeQuit 参数：
  // 必须排除出强退路径，否则排空超时会作废更新并强退，导致 Hub 直接消失且不升级（m1 审查 P1-1）。
  const updateApplying = appUpdateControllerRef?.getState?.()?.phase === 'applying';
  const forceExitOnTimeout = !beforeQuit && !updateApplying && ['window-close-requested', 'before-quit', 'window-all-closed'].includes(reason);
  shutdownAllowsForceEscalation = forceExitOnTimeout;
  const shutdownTiming = { at: new Date().toISOString(), pid: process.pid, reason, startedAt: Date.now() };
  const stopBackgroundServicesForForceExit = () => {
    for (const fn of global.__hubForceExitCleanups || []) { try { fn(); } catch {} }
    try { claudeAccountRefresh?.stop?.(); claudeNativeUsageLive?.stop?.(); } catch {}
    try { accountCenter?.stopPump?.(); accountCenter?.adapter?.dispose?.(); } catch {}
    try { global.__disposeTokenUsageOnForceExit?.(); } catch {}
    try { global.__stopVoiceOnForceExit?.(); } catch {}
    try { hubAccountsService?.stopAuto?.(); } catch {}
    try { hubPetController?.stop?.(); } catch {}
    try { appUpdateControllerRef?.dispose?.(); } catch {}
    try { require('./core/agy-acp-pool').disposeDefaultPool({ sync: true }); } catch {}
  };
  shutdownDrainPromise = glassesKeepAliveClosed.then(() => flushRendererWorkscene())
    .then(() => {
      shutdownTiming.flushMs = Date.now() - shutdownTiming.startedAt;
      // 普通关闭窗口：先优雅终止会话，4 秒仍有会话未退则自动升级强杀其进程树；重启/更新保持温和排空。
      return sessionManager.disposeGracefully({
        logger: console,
        warnAfterMs: forceExitOnTimeout ? 4000 : 5000,
        ...(forceExitOnTimeout ? { forceAfterMs: 4000, drainTimeoutMs: 12_000 } : { drainTimeoutMs: 15_000 }),
      });
    })
    .then(async (result) => {
      shutdownTiming.drainMs = Date.now() - shutdownTiming.startedAt - shutdownTiming.flushMs;
      shutdownTiming.ptyCount = result?.drainedPtyCount ?? null;
      let forcedExit = false;
      if (!result || result.safeToQuit !== true) {
        if (!forceExitOnTimeout) {
          recordShutdownTiming({ ...shutdownTiming, ok: false, pendingSessions: result?.pendingSessionIds?.length ?? null });
          shutdownDrainState = 'idle';
          shutdownDrainPromise = null;
          shutdownAllowsForceEscalation = false;
          console.error('[shutdown] PTY drain did not reach a safe state; close was cancelled and may be retried', result);
          restoreWindowAfterFailedShutdown('有会话还没收尾完');
          global.__deliveryEngine?.startWatching(); global.__orchestrationService?.unfreeze(); global.__teamService?.unfreeze();
          try { glassesKeepAlive?.reopen?.(); } catch {}
          return result;
        }
        forcedExit = true;
        shutdownForcedExit = true;
        console.error('[shutdown] PTY drain timed out after force termination; flushing state and forcing Hub exit', result);
        try { sessionManager.forceReleasePendingForShutdown?.(result?.pendingSessionIds); } catch (err) {
          console.warn('[shutdown] forceReleasePendingForShutdown failed:', err && err.message);
        }
      }
      closeHookServerForShutdown();
      const cleanupStartedAt = Date.now();
      const cleanup = await runFinalShutdownCleanup();
      recordShutdownTiming({
        ...shutdownTiming,
        cleanupMs: Date.now() - cleanupStartedAt,
        totalMs: Date.now() - shutdownTiming.startedAt,
        ok: !forcedExit && cleanup.clean === true,
        ...(forcedExit ? { forcedExit: true, pendingSessions: result?.pendingSessionIds?.length ?? null, pendingSessionIds: result?.pendingSessionIds || [] } : {}),
      });
      global.__deliveryEngine?.dispose();
      if (beforeQuit) {
        if (!cleanup.clean) throw new Error('最终保存或后台进程退出失败，已取消重启');
        await beforeQuit();
      }
      process.__hubShutdownCleanupClean = cleanup.clean === true;
      shutdownDrainState = 'drained';
      console.log(`[shutdown] PTY drain complete: ${result?.drainedPtyCount ?? 0} session(s), ${result?.durationMs ?? 0}ms${forcedExit ? ' (forced exit)' : ''}`);
      if (!cleanup.clean) console.error('[shutdown] exiting with cleanShutdown=false because cleanup reported errors');
      if (forcedExit && result?.hasPendingRealPty) {
        // 真实 node-pty 句柄在强杀后仍未回调 onExit：状态已全部落盘，用 app.exit(0) 避开 V8 析构期 TSFN 竞态并确保窗口关闭。
        stopBackgroundServicesForForceExit();
        try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy(); } catch {}
        app.exit(0);
        return { ...result, cleanup, forcedExit: true };
      }
      // 2026-10-18：先让 V8 内存池「刚排过归还任务」，并给后台线程一点时间跑完，
      // 免得销毁 isolate 时再排任务、撞上 Node 平台关闭（0x80000003，见 core/v8-exit-guard.js）。
      const v8Prime = primeV8MemoryPoolForExit();
      if (!v8Prime.ok) console.warn('[shutdown] V8 memory-pool prime skipped:', v8Prime.error);
      await new Promise(resolve => setTimeout(resolve, 80));
      // Re-enter app.quit only after every node-pty onExit callback completed
      // while the Node environment was still alive.
      app.quit();
      return { ...result, cleanup, ...(forcedExit ? { forcedExit: true } : {}) };
    })
    .catch(async (error) => {
      console.error('[shutdown] PTY drain failed:', error && error.stack || error);
      if (forceExitOnTimeout) {
        shutdownForcedExit = true;
        try { sessionManager.forceReleasePendingForShutdown?.(); } catch {}
        try { closeHookServerForShutdown(); } catch {}
        try { await runFinalShutdownCleanup(); } catch {}
        stopBackgroundServicesForForceExit();
        shutdownDrainState = 'drained';
        try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy(); } catch {}
        app.exit(0);
        return { safeToQuit: false, forcedExit: true, error: error && error.message ? error.message : String(error) };
      }
      shutdownDrainState = 'idle';
      shutdownDrainPromise = null;
      shutdownAllowsForceEscalation = false;
      restoreWindowAfterFailedShutdown();
      global.__deliveryEngine?.startWatching(); global.__orchestrationService?.unfreeze(); global.__teamService?.unfreeze();
      try { glassesKeepAlive?.reopen?.(); } catch {}
      return { safeToQuit: false, error: error && error.message ? error.message : String(error) };
    });
  return shutdownDrainPromise;
}

app.on('before-quit', (event) => {
  if (shutdownDrainState === 'drained' || shutdownDrainState === 'finalizing') {
    shutdownDrainState = 'finalizing';
    return;
  }
  event.preventDefault();
  void beginGracefulHubShutdown('before-quit');
});

app.on('window-all-closed', () => {
  void beginGracefulHubShutdown('window-all-closed');
});

// 'quit' 是原生收尾前最后一个能跑 JS 的点：再刷新一次 V8 内存池的计时，覆盖「前一次刷新后、
// 原生收尾前恰好过期」的窄窗口（core/v8-exit-guard.js）。
app.on('quit', () => {
  try { primeV8MemoryPoolForExit(); } catch (_) {}
});
