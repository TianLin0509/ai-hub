// webUtils.getPathForFile 是 Electron 32+ 取代 File.path 的唯一入口（41 里 File.path
// 已经是 undefined）。粘贴剪贴板文件要靠它拿绝对路径。
try { require('../core/require-fast-path').installRequireFastPath(); } catch (error) { console.warn('[require-fast-path]', error && error.message); }
const { ipcRenderer, clipboard, nativeImage, shell, webFrame, webUtils } = require('electron');
const IS_DARWIN = process.platform === 'darwin';
const accountRisk = require('./account-risk-state');
accountRisk.subscribe(() => {
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    bar._paintClaudeAccount?.(); bar._paintCodexAccount?.(); bar._paintAntigravityAccount?.();
  }
});
void accountRisk.connect(ipcRenderer);
// Isolated E2E only: keep test copies/pastes off the user's system clipboard.
if (process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE === '1') {
  require('./e2e-fake-clipboard.js').installRendererFakeClipboard({ electron: require('electron'), navigator });
}
const fs = require('fs');
const { isCodexSession, isNativeSession, acceptNativeSnapshot } = require('../core/codex-native-runtime.js');
const { isNativeAgent } = require('../core/native-agent-runtime.js');
const { isPtyAgentSession } = require('../core/agent-runtime-mode.js');
const { installHiddenRenderGuard } = require('./xterm-hidden-render-guard.js');
const { setBehindCardsPaused } = require('./xterm-card-pause.js');
const { installSharedWidthCache } = require('./xterm-shared-width-cache.js');
require('./typing-activity.js').install(document); // 流式时打字让路：见 typing-activity.js
// 无限循环动画只动一小会儿就停（整窗按刷新率重画的根源，见 animation-budget.js）。
try { require('./animation-budget.js').installAnimationBudget(); } catch (error) { console.warn('[animation-budget]', error && error.message); }
// 公司版默认回到 9 月的「后台」路径：终端按实际尺寸常驻在卡片下面，点后台只藏卡片层（见 core/backstage-path.js）。
const BACKSTAGE_KEEPS_TERMINAL = require('../core/backstage-path.js').keepsTerminalBehindCards();
// 主面板的终端此刻是否「收起」：10 月路径下卡片视图里终端不显示、不调尺寸；9 月路径下它一直在卡片下面活着。
function primaryTerminalDormant() { return currentView !== 'pty' && !sessionSplit?.isBackstage() && !BACKSTAGE_KEEPS_TERMINAL; }
// 草稿写进 Main 的草稿库：原生会话和 PTY 的 Claude/Codex 会话都算（同一个 Hub 会话 id）。
// 草稿自动保存覆盖所有带输入框的会话（2026-12-03 #227：原来只有结构化与 PTY 版 Claude/Codex，其余会话的草稿只在内存里）。
const hasDurableDraft = session => !!session && session.kind !== 'powershell';
const { recordNativeContent, promptReceipt, receiptBadge } = require('../core/native-feedback.js');
const { createCodexNativeControls } = require('./codex-native-controls.js');
const pasteChips = require('./composer-paste-chips.js');
const { createCodexBackstage } = require('./codex-backstage.js');
const path = require('path');
const { isClaudeFamily, isAiKind, isPasteSensitive, isCodexSessionKind: isCodexKind, isKimiCliKind } = require('../core/ai-kinds.js');
const {
  buildSessionResumeMeta,
  claudeSessionAccountMeta,
  sessionModelId,
  supportsForkSession,
  supportsRecoverableSession,
} = require('../core/session-capabilities.js');
const {
  buildComposerRailModel,
  buildComposerStatusModel,
} = require('../core/session-status-summary.js');
const {
  formatAbsoluteTime,
  formatBeijingMonthDay,
} = require('./format-time.js');
const { marked } = require('marked');
const DOMPurify = require('dompurify');
const { fileURLToPath } = require('url');
const { extractVisibleCardText } = require('./visible-card-text.js');
const cardQuote = require('./card-quote.js');
const { applyCardDisplaySettings } = require('./card-display-settings.js');
const {
  GC_WORKING_FRESH_MS,
  isGroupChatMemberRunning,
} = require('../core/groupchat-running-state.js');
const { acceptGroupChatEvent } = require('./groupchat-event-revision.js');
const applyHubCardDisplaySettings = (config) => applyCardDisplaySettings(document, config);
applyHubCardDisplaySettings();
ipcRenderer.invoke('get-hub-config-raw')
  .then(applyHubCardDisplaySettings)
  .catch(() => {});
// ── Bug 修复（2026-06-21 maintainer）：marked 默认透传裸 HTML，AI/用户消息正文里的字面
//    <script>/<style>/未闭合 <tag>（含数学 a<b、泛型 List<String>）会被浏览器 HTML
//    解析器当成元素、把后续内容当作其文本吞掉，再被 DOMPurify 整段删除 → 消息正文
//    静默截断/丢失（群聊真实消息 u4 实测 615 字只剩 152 字，丢 75%）。
//    这里把裸 HTML token 统一转义为可见文本：代码块/粗体/链接/列表等正常 markdown 不受
//    影响，DOMPurify 仍作安全兜底。marked 单例被群聊(meeting-room)、会话卡片
//    (turn-card-renderer)、文件预览共用，一处配置即全覆盖。已用真实 marked+DOMPurify
//    管线做 before/after 实测（tools/_gc_render_test）：修复后内容零丢失。
marked.use({
  renderer: {
    html(token) {
      const raw = typeof token === 'string' ? token : (token && (token.text ?? token.raw)) || '';
      return String(raw)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
  },
});
// 中文旁的 **加粗：** 能闭合（卡片、群聊、文件预览共用这个 marked 单例）。
require('./markdown-cjk-emphasis.js').installCjkEmphasis(marked);
const { installScrollDebug } = require('./scroll-debug.js');
const { createMemoPanel } = require('./memo-panel.js');
const { installSessionFirstNavigation } = require('./session-first-navigation.js');
installSessionFirstNavigation();
require('./coldwhite-shell.js').installColdwhiteShell();
{ const strip = document.getElementById('sidebar-strip'), wc = document.getElementById('toolbar-window-controls'); if (strip && wc) wc.before(strip); }
const { createTerminalSearch } = require('./terminal-search.js');
const { mountTerminalPresentation } = require('./terminal-presentation.js');
const {
  createSessionContextMenuController,
  createTerminalContextMenuController,
  supportsRecoverableSessionKind,
} = require('./context-menus.js');
const { createPathLinkContextMenuController } = require('./path-link-context-menu.js');
const { createCardSelectionContextMenuController } = require('./card-selection-context-menu.js');
// 中转工具不随社区版发行；保留同一接口，状态提示改走普通 toast。
const createChatgptBridgeController = () => ({
  init() {},
  pushText: async () => ({ ok: false }),
  pullForInput: async () => false,
  showStatus: (message, tone) => showToast(message, tone),
});
const { resolveXtermOptions, createThemeController } = require('./theme-controller.js');
const {
  forgetViewMode,
  readCardViewSessions,
  rememberViewMode,
  selectionViewModeFor,
  writeCardViewSessions,
} = require('../core/session-view-mode.js');
const {
  createTerminalInputController,
  formatPastedFilePaths,
  isTerminalProtocolReply,
  isCodexOwnedTranscript,
  navigateCodexTranscript,
} = require('./terminal-input-controller.js');
const { createAccountUsageController } = require('./account-usage-controller.js');
const { createMemoryPanel } = require('./memory-panel.js');
const { createCapabilityPanel } = require('./capability-panel.js');
const { createFileManagerPanel } = require('./file-manager-panel.js');
const { modelClass, modelShort, createModelUiController } = require('./model-ui.js');
const { speedControl } = require('../core/session-speed.js');
const { describeCodexModelTuning } = require('../core/codex-model-catalog.js');
const { createTerminalLinkRegistrar } = require('./terminal-link-provider.js');
const { createPreviewPanelController } = require('./preview-panel-controller.js');
const { createClipboardController } = require('./clipboard-controller.js');
const { createSessionReadyNotifier } = require('./session-ready-notifier.js');
const { createTerminalActivityMonitor } = require('./terminal-activity-monitor.js');
const { deriveSessionRuntimeStatus } = require('./session-runtime-status.js');
const { isTurnComplete, normalizeToolActivity } = require('../core/turn-presentation.js');
const {
  advanceRunningAnimationCandidate,
  classifyTerminalRuntime,
} = require('../core/terminal-runtime-state.js');
const {
  appendStreamDisconnectChunk,
  detectStreamDisconnect,
  markStreamDisconnectAcknowledged,
  shouldRaiseStreamDisconnect,
} = require('../core/stream-disconnect.js');
const { createPastSessionModals, collapseDormantNativeDuplicates } = require('./past-session-modals.js');
const { createKeyboardShortcuts } = require('./keyboard-shortcuts.js');
const { createShellController } = require('./shell-controller.js');
const { createHomeWorkbench } = require('./home-workbench.js');
const { createRenderCoalescer } = require('./render-coalescer.js');
const { createLaunchCenterController } = require('./launch-center-controller.js');
const {
  applyPromptSubmitted,
  applyReplyCompleted,
  applyTurnAborted,
  clearSessionAttention,
  clearSessionCompletedUnread,
  markSessionNeedsUserInput,
  normalizeEventTime,
  sessionNeedsUserInput,
} = require('../core/session-attention-state.js');
const {
  RUNTIME_STARTING,
  RUNTIME_RUNNING,
  RUNTIME_WAITING,
  RUNTIME_COMPLETED,
  RUNTIME_IDLE,
  RUNTIME_FAILED,
  RUNTIME_DORMANT,
  RUNTIME_UNKNOWN,
  CONFIDENCE_AUTHORITATIVE,
  CONFIDENCE_STRONG,
  CONFIDENCE_SEMANTIC,
  CONFIDENCE_FALLBACK,
  CONFIDENCE_INFERRED,
  CONFIDENCE_NONE,
  applySessionRuntimeObservation,
  getSessionRuntimeTruth,
  runtimeTruthSummary,
  sessionRuntimeIsActive,
} = require('../core/session-runtime-truth.js');
const {
  PREVIEW_PATH_RE,
  HUB_IMG_PATH_RE,
  collectPathCandidates,
  classifyLocalPathHref,
  _cleanPathCandidate,
  _normalizeLocalPathForOpen,
  _isDirectoryPathAsync,
  onNetworkPathResolved,
} = require('./path-candidates.js');
const frontDirect = require('./front-direct.js');
// Elements that mentioned a share path not known yet. Re-wrapping only adds
// links to text that is still plain; existing links are skipped.
const _networkPendingWraps = new Map();
// 只记还在页面上的元素：群聊面板整面重画后旧卡片已脱离页面，留在表里会拖住整块旧面板，
// 共享盘连不上时表永远不清空，渲染进程内存只涨不降（2026-12-02 同事反馈 1.9 GB）。
function _rememberNetworkPendingWrap(rootEl, opts) {
  if (_networkPendingWraps.size >= 64) {
    for (const el of _networkPendingWraps.keys()) if (!el.isConnected) _networkPendingWraps.delete(el);
  }
  if (rootEl && rootEl.isConnected !== false) _networkPendingWraps.set(rootEl, opts);
}
const { isCodexConversationModelId, modelOptionsFor } = require('../core/model-options.js');
const {
  isStableSessionTitle,
  migrateLegacyBranchSessionMeta,
  normalizeLegacyBranchSessionTitle,
  shouldAcceptExternalSessionTitle,
} = require('../core/session-title-guards.js');
const RENDER_STARTUP_TRACE = process.env.HUB_STARTUP_TRACE === '1';
const RENDER_STARTUP_T0 = performance.now();
function traceRendererStartup(msg) {
  if (!RENDER_STARTUP_TRACE) return;
  console.log(`[renderer-startup +${Math.round(performance.now() - RENDER_STARTUP_T0)}ms] ${msg}`);
}
traceRendererStartup('renderer.js start');
const { Terminal } = require('@xterm/xterm');

// DEBUG ONLY. Toggle in DevTools: __scrollDebug.on() / .off().
installScrollDebug(window, __dirname);

const { FitAddon } = require('@xterm/addon-fit');
const { Unicode11Addon } = require('@xterm/addon-unicode11');
const { SearchAddon } = require('@xterm/addon-search');
const { WebglAddon } = require('@xterm/addon-webgl');
const { CanvasAddon } = require('@xterm/addon-canvas');

// --- Shared transcript patterns ---
// Just the prompt prefix — no capture group. Used when we only need to skip
// prompt lines rather than parse them.
const PROMPT_PREFIX_RE = /^[\s│╭─╮╰╯]*[❯›>]\s+/;
// --- State ---
const sessions = new Map();
const nativeSessionBootstrap = require('./native-session-bootstrap').createNativeSessionBootstrap();
const _runtimeTruthExpiryTimers = new Map();
let activeSessionId = null;
// 右侧账号看板（renderer/account-quota-panel.js：Claude / Codex / Gemini），在 accountUsageController 之后创建。
let claudeQuotaPanel = null;
let sessionSplit = null;
function getFocusedSessionId() { return sessionSplit?.focusedId() || activeSessionId; }
let completionNotificationToggle = null;
let systemResourceUsage = null;
let homeWorkbench = null;
let fileManagerPanel = null;
// 2026-05-24 maintainer：DeepSeek 自动命名启用标志。启用时让 DeepSeek 中文标题独占 Claude family
//   session，OSC title（"Greeting in Chinese" 这种 Claude 自带英文摘要）仅作影子记录、不落地。
//   在启动 get-hub-config-raw 回调里根据 cfg.deepseekApiKey 设置。
let _deepseekAutoTitleEnabled = false;
let _cardHistoryHydratedSid = null; // 已完成全量历史卡片加载的 sessionId
const cardHistoryViews = require('./card-history-views').createCardHistoryViews({
  document, getTurns: () => window._sessionTurns,
  setTurns: turns => { window._sessionTurns = turns; },
  clearSignatures: () => turnCardRenderer.clearTurnRenderSignatures(),
});
const _turnCompleteBackfillTimers = new Map(); // sid -> Promise; in-flight guard 防止并发 backfill (2026-05-24 maintainer：原 timer-debounce 改为立即 trigger)
const terminalCache = new Map();
// 控制器自己的兜底写入用未改道的原始 writeText，避免下面改道后绕回自身。
const directClipboard = Object.create(clipboard);
directClipboard.writeText = clipboard.writeText.bind(clipboard);
const clipboardController = createClipboardController({ document, window, clipboard: directClipboard,
  writeTextVerified: (text, formats) => ipcRenderer.invoke('clipboard:write-text', text, formats),
  expandText: pasteChips.expandPasteMarkers });
clipboardController.init();
require('./clipboard-routing').routeClipboardWrites({ clipboard, navigator,
  copyText: (text, options) => clipboardController.copyText(text, options) });
require('./touch-tools').initTouchTools({ document, window, ipcRenderer,
  copyText: (text, options) => clipboardController.copyText(text, options),
  expandText: pasteChips.expandPasteMarkers,
  getTerminal: target => [...terminalCache.values()].find(entry => entry.container?.contains(target))?.terminal,
  pasteTerminal: terminal => {
    const entry = [...terminalCache.entries()].find(([, value]) => value.terminal === terminal);
    if (!entry) throw new Error('原终端已关闭，请重新选择输入位置');
    return handlePasteForSession(entry[0]);
  },
});
// xterms are created lazily, then live for exactly as long as their live Hub
// sessions. Switching sessions must not dispose a still-running CLI: doing so
// turns ordinary navigation into a snapshot-replay path and can lose the
// authoritative full-screen TUI frame. Dormant/closed sessions already call
// disposeCachedTerminal, so automatic suspend remains the resource boundary.
const TERMINAL_CACHE_POLICY = 'session-lifecycle';
const MAX_PENDING_TERMINAL_BYTES = 64 * 1024;
const terminalInputController = createTerminalInputController({
  document,
  window,
  ipcRenderer,
  clipboard,
  terminalCache,
  webUtils,
});
const handlePasteForSession = terminalInputController.handlePasteForSession;
const attachContenteditablePasteImage = terminalInputController.attachContenteditablePasteImage;
const setupImageHover = terminalInputController.setupImageHover;
const getTerminalCoords = terminalInputController.getTerminalCoords;
const getInputLineSelection = terminalInputController.getInputLineSelection;
const deleteInputSelection = terminalInputController.deleteInputSelection;
const floatingInputDrafts = new Map();
// sessionId -> { raw, text }：含粘贴块标记的原始草稿。重挂输入框时若草稿没变，按原样把块还原回来，
// 而不是把几千行原文重新铺进 DOM。持久化的草稿仍是展开后的原文（标记跨重启无意义）。
const rawComposerDrafts = new Map();
const nativeDraftControllers = new Map();
const codexAccountUi = require('./composer-codex-account');
const claudeAccountUi = require('./composer-claude-account');
// 唤醒即可读、可打字（2026-12-02）：点开休眠会话立刻画历史和输入框，唤醒期间发的话排队，状态行写当前步骤。
const wakeSurface = require('./wake-surface').createWakeSurface({
  document,
  getSession: id => sessions.get(id),
  getActiveSessionId: () => activeSessionId,
  onRetry: id => { if (sessions.get(id)?.status === 'dormant') void wakeDormantChecked(id); },
  // 唤醒进度写在输入框状态行（paintComposer 读 wakeSurface.lineFor），状态一变就重画（按帧合并）。
  onChange: () => scheduleFloatingBarState(),
});
const CODEX_BOTTOM_LOCK_EPSILON = 24;
const CODEX_SCROLL_INTENT_MS = 1500;
const CODEX_PROGRAMMATIC_SCROLL_SUPPRESS_MS = 120;
const AI_PTY_FALLBACK_ARM_MS = 45 * 60 * 1000;
const AI_PTY_FALLBACK_COOLDOWN_MS = 5 * 1000;
const PTY_RUNTIME_SUBMIT_PENDING_MS = 15 * 1000;
// Codex briefly exposes its persistent prompt/context footer between commentary
// and the next tool call. A single such frame is not proof of completion. Hold
// input-ready for a second current-screen observation before closing a turn.
const PTY_INPUT_READY_STABLE_MS = 2 * 1000;

function isTranscriptCliKind(kind) {
  const base = String(kind || '').replace(/-resume$/i, '').toLowerCase();
  return isCodexKind(kind) || isKimiCliKind(kind) || require('../core/acp-profiles').isAcpKind(kind) || base === 'gemini';
}

// DSH 走真实 CLI + PTY：占位气泡和原生记录共用同一个提交编号，权威卡到达时
//   才能按编号认领占位卡（否则每条消息都会留下一张重复气泡）。
function isDshCliSession(session) {
  return session?.agentRuntime === 'pty'
    && String(session?.kind || '').replace(/-resume$/i, '') === 'deepseek-acp';
}

function isLegacyDeepSeekSession(session) {
  return !!(session && session.kind === 'deepseek' && session.ccSessionId && !session.codexSid);
}

function isClaudeRuntimeSession(session) {
  return !!(session && (isClaudeFamily(session.kind) || isLegacyDeepSeekSession(session)));
}

function isAiRuntimeSession(session) {
  return !!(session && (
    isAiKind(session.kind)
    || isPasteSensitive(session.kind)
    || isClaudeRuntimeSession(session)
  ));
}

function clearPtyInputReadyCandidate(session) {
  if (!session) return;
  if (session._ptyInputReadyTimer) {
    clearTimeout(session._ptyInputReadyTimer);
    session._ptyInputReadyTimer = null;
  }
  session._ptyInputReadyCandidate = null;
}

function clearPtyRunningAnimationCandidate(session) {
  if (session) session._ptyRunningAnimationCandidate = null;
}

function schedulePtyInputReadyConfirmation(session, candidate, observedAt) {
  if (!session || !candidate || session._ptyInputReadyTimer) return;
  const delay = Math.max(25, candidate.confirmAt - (Number(observedAt) || Date.now()));
  session._ptyInputReadyTimer = setTimeout(() => {
    session._ptyInputReadyTimer = null;
    const latest = sessions.get(session.id);
    if (!latest || latest !== session || latest._ptyInputReadyCandidate !== candidate) return;
    if (typeof terminalActivityMonitor !== 'undefined') {
      terminalActivityMonitor.observeRuntimeState(session.id, Date.now());
    }
  }, delay);
}

function ptyInputReadyIsStable(session, runtime, observedAt) {
  const at = Number(observedAt) || Date.now();
  const outputAt = Number(session && session._lastOutputTs) || 0;
  const key = `${runtime.reason || 'idle'}\n${runtime.evidence || ''}`;
  let candidate = session._ptyInputReadyCandidate;
  if (!candidate || candidate.key !== key || candidate.outputAt !== outputAt) {
    clearPtyInputReadyCandidate(session);
    candidate = {
      key,
      outputAt,
      firstObservedAt: at,
      confirmAt: at + PTY_INPUT_READY_STABLE_MS,
    };
    session._ptyInputReadyCandidate = candidate;
    schedulePtyInputReadyConfirmation(session, candidate, at);
    return false;
  }
  if (at < candidate.confirmAt) {
    schedulePtyInputReadyConfirmation(session, candidate, at);
    return false;
  }
  clearPtyInputReadyCandidate(session);
  return true;
}

// PTY bytes are a last-resort running signal for AI CLIs. Arm that fallback
// only when Hub has evidence that the user really submitted a prompt; idle TUI
// animations and layout repaints otherwise cannot move a session to 运行中.
function armPtyBurstFallback(sessionId, submittedAt = Date.now()) {
  if (isNativeSession(sessions.get(sessionId))) return;
  const session = sessions.get(sessionId);
  if (session?.runtimeBackend === 'claude-stream-json') return;
  if (!isAiRuntimeSession(session)) return;
  const at = Number(submittedAt) || Date.now();
  session._ptyFallbackArmedAt = at;
  session._ptyFallbackArmedUntil = at + AI_PTY_FALLBACK_ARM_MS;
  session._ptyBurstCooldownUntil = 0;
  session._ptyRuntimeSawRunning = false;
  session._ptyRuntimeState = null;
  session._ptyRuntimeReason = null;
  session._ptyRuntimeEvidence = null;
  clearPtyInputReadyCandidate(session);
  clearPtyRunningAnimationCandidate(session);
  if (session._ptyRuntimePendingTimer) clearTimeout(session._ptyRuntimePendingTimer);
  session._ptyRuntimePendingTimer = setTimeout(() => {
    session._ptyRuntimePendingTimer = null;
    const latest = sessions.get(sessionId);
    if (!latest || latest !== session || latest.status !== 'running' || latest._ptyRuntimeSawRunning) return;
    if (typeof terminalActivityMonitor !== 'undefined') {
      terminalActivityMonitor.observeRuntimeState(sessionId, Date.now());
    }
  }, PTY_RUNTIME_SUBMIT_PENDING_MS);
}

function disarmPtyBurstFallback(sessionOrId, settledAt = Date.now()) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!isAiRuntimeSession(session)) return;
  clearPtyInputReadyCandidate(session);
  clearPtyRunningAnimationCandidate(session);
  // Delayed transcript/hook delivery may carry an older completion timestamp;
  // cooldown starts when Hub actually observes the transition, not in the past.
  const at = Math.max(Number(settledAt) || 0, Date.now());
  if (session._ptyRuntimePendingTimer) {
    clearTimeout(session._ptyRuntimePendingTimer);
    session._ptyRuntimePendingTimer = null;
  }
  session._ptyFallbackArmedUntil = 0;
  session._ptyFallbackArmedAt = 0;
  session._ptyBurstCooldownUntil = at + AI_PTY_FALLBACK_COOLDOWN_MS;
  session._ptyRuntimeSawRunning = false;
  if (session._ptyRuntimeState === 'running') {
    session._ptyRuntimeState = null;
    session._ptyRuntimeReason = null;
    session._ptyRuntimeEvidence = null;
  }
}

function canUsePtyBurstFallback(session, now = Date.now()) {
  if (isNativeSession(session)) return false;
  if (!isAiRuntimeSession(session)) return true;
  const at = Number(now) || Date.now();
  return at >= (Number(session._ptyBurstCooldownUntil) || 0)
    && at <= (Number(session._ptyFallbackArmedUntil) || 0);
}

function trackPtyPromptInput(sessionId, data) {
  const session = sessions.get(sessionId);
  if (isNativeSession(session)) return;
  if (!isAiRuntimeSession(session)) return;
  const chunk = String(data || '');
  const printable = chunk
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
  if (printable.trim()) session._ptyDraftInputSeen = true;
  // Newlines inside a bracketed/multiline paste are draft content, not the
  // user's submit key. xterm emits the actual Enter key as its own CR/LF chunk.
  if (/^(?:\r|\n|\r\n)$/.test(chunk)) {
    if (session._ptyDraftInputSeen) armPtyBurstFallback(sessionId);
    session._ptyDraftInputSeen = false;
  }
}

// 原始内容：粘贴块在这里是 id 标记（见 composer-paste-chips.js）。
function readContenteditableRawText(el) {
  if (!el) return '';
  return typeof el.innerText === 'string' ? el.innerText : (el.textContent || '');
}

// 输入框里「用户真正要发的文字」：粘贴块展开成原文。发送、草稿、历史都读这个。
function readContenteditablePlainText(el) {
  return pasteChips.expandPasteMarkers(readContenteditableRawText(el));
}

// Emptiness only. innerText is layout-dependent, so reading it forces a
// synchronous style+layout pass over the whole window; textContent does not.
// paintComposer runs on every session update and keydown runs per keystroke,
// so these checks used to force layout while cards were streaming.
function contenteditableHasText(el) {
  return !!el && /\S/.test(el.textContent || '');
}

// contenteditable 的撤销栈只认 execCommand / 用户输入这类"编辑动作"。
// 以前发送后直接 `inputBox.textContent = ''`，那是纯 DOM 赋值，浏览器不记账，
// 撤销栈当场清空 —— 按 Ctrl+Z 什么也回不来。误发 / 发完想改的时候只能重打一遍。
// 走 selectAll + insertText/delete 就能让原生 Ctrl+Z / Ctrl+Y 正常工作，
// 不用自己维护一套 undo 栈（自己写的那套还得处理 IME、粘贴、拼写纠正）。
function replaceContenteditableText(el, text) {
  if (!el) return;
  const next = String(text == null ? '' : text);
  let applied = false;
  try {
    el.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    // 大文本（历史召回、恢复未发送的长消息）逐行进 DOM 会卡几十秒，收成一个粘贴块。
    if (next && el.dataset.pasteChipsBound === '1' && pasteChips.shouldCollapseReplace(next)) {
      document.execCommand('delete');
      pasteChips.insertPasteChip(el, next, { document, window });
      applied = true;
    } else {
      applied = next
        ? document.execCommand('insertText', false, next)
        : document.execCommand('delete');
    }
  } catch {
    applied = false;
  }
  // 兜底比撤销栈重要得多：清空失败会让下一次回车把同一条消息再发一遍。
  const after = readContenteditablePlainText(el);
  const wrong = next === '' ? after !== '' : after.trim() !== next.trim();
  if (!applied || wrong) el.textContent = next;
}

// 在输入框末尾另起一段追加文字。只追加、不整框替换：已有的粘贴块保持原样（整框替换会先把它们
// 展开成原文再写回），撤销栈也保留。追加的内容本身够长时同样收成粘贴块。
function appendToContenteditable(el, text) {
  const incoming = String(text || '');
  if (!el || !incoming) return;
  const current = readContenteditablePlainText(el);
  const separator = current.trim() ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
  el.focus();
  placeCaretAtContenteditableEnd(el);
  if (el.dataset.pasteChipsBound === '1' && pasteChips.shouldCollapsePaste(incoming)) {
    if (separator) document.execCommand('insertText', false, separator);
    pasteChips.insertPasteChip(el, incoming, { document, window });
    return;
  }
  if (!document.execCommand('insertText', false, separator + incoming)) {
    el.appendChild(document.createTextNode(separator + incoming));
  }
}

function placeCaretAtContenteditableEnd(el) {
  if (!el) return;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {}
}

// ↑ 是"召回上一条"还是"在多行里上移一行"，取决于光标是不是已经在最开头。
function isCaretAtContenteditableStart(el) {
  if (!el) return true;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return true;
  const caret = selection.getRangeAt(0);
  if (!selection.isCollapsed) return false;
  if (!el.contains(caret.startContainer)) return false;
  try {
    const before = document.createRange();
    before.selectNodeContents(el);
    before.setEnd(caret.startContainer, caret.startOffset);
    return before.toString().length === 0;
  } catch {
    return false;
  }
}

function draftProblemText(error) {
  const conflict = error?.code === 'NATIVE_DRAFT_CONFLICT' || /另一份已保存草稿|与已保存版本不同|其他窗口修改/.test(String(error?.message || ''));
  return conflict
    ? '另一个窗口也改过这条草稿，这里的字没有覆盖它。框里的字照常能发送；想留着就先复制一份。'
    : '草稿这次没能自动存下，框里的字还在，照常能发送；要关 Hub 的话先复制一份。';
}

function attachNativeDraft(sessionId, inputBox) {
  if (!hasDurableDraft(sessions.get(sessionId))) return null;
  if (inputBox._nativeDraftController) return inputBox._nativeDraftController;
  const view = {
    onRestore(text) {
      restoreComposerText(sessionId, inputBox, text);
      if (text) floatingInputDrafts.set(sessionId, text); else floatingInputDrafts.delete(sessionId);
      if (document.activeElement === inputBox) placeCaretAtContenteditableEnd(inputBox);
    },
    onStatus(error, state) {
      inputBox.dataset.draftState = error ? 'failed' : state.saving ? 'saving' : 'saved';
      let message = inputBox.parentElement?.querySelector('.native-draft-error');
      if (error && !message && inputBox.parentElement) {
        message = document.createElement('div'); message.className = 'native-draft-error'; message.setAttribute('role', 'status');
        inputBox.parentElement.append(message);
      }
      if (message) {
        // 平静说明发生了什么、字在哪、要做什么（2026-12-03 #227：原来的红字「草稿未保存，请先复制保留：…」吓人且不说怎么办）。
        message.textContent = error ? draftProblemText(error) : '';
        message.title = error ? String(error.message || '') : '';
        message.hidden = !error;
      }
    },
  };
  let controller = nativeDraftControllers.get(sessionId);
  if (controller) controller.attach(view);
  else {
    controller = require('./native-draft-controller').createNativeDraftController({
      sessionId, initialText: readContenteditablePlainText(inputBox),
      invoke: (channel, request) => ipcRenderer.invoke(channel, request), ...view,
    });
    nativeDraftControllers.set(sessionId, controller);
  }
  inputBox._nativeDraftController = controller;
  return controller;
}

// 把草稿放回输入框。框里已经是这份内容就不动（别把粘贴块冲成原文、也别挪光标）；
// 草稿与上次记下的原始内容一致时按原样还原粘贴块。
function restoreComposerText(sessionId, inputBox, text) {
  if (readContenteditablePlainText(inputBox) === text) return;
  const raw = rawComposerDrafts.get(sessionId);
  // 没有原始记录（例如重启后）且草稿够大时，整段收成一个块，别把几千行铺回 DOM。
  pasteChips.renderComposerValue(inputBox, raw && raw.text === text ? raw.raw : text, { document });
}

// 没发出去的原文放回该会话的输入框（Codex 复核 P1）：输入框已换（切走后重建）就找当前那个；
// 框里已有字就接在后面，不覆盖；输入框不在界面上就记进草稿，回到该会话时出现。同一段不重复追加。
const restoredUnsentKeys = new Map();
const pendingUnreadAppends = new Map();
function restoreUnsentComposerText(sessionId, inputBox, text, key = null) {
  if (!sessionId || !text) return;
  // 同一条提交只放回一次：按提交 ID 去重（Codex 复核 P1：不按子串判重，草稿里恰好含这句话也照样放回）。
  if (key) {
    let keys = restoredUnsentKeys.get(sessionId);
    if (!keys) { keys = new Set(); restoredUnsentKeys.set(sessionId, keys); }
    if (keys.has(key)) return;
    keys.add(key);
    if (keys.size > 50) keys.delete(keys.values().next().value);
  }
  const live = inputBox && inputBox.isConnected ? inputBox
    : [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === sessionId)?.querySelector('.floating-input-box') || null;
  const existing = live ? readContenteditablePlainText(live) : (floatingInputDrafts.get(sessionId) || '');
  const merged = !existing || !existing.trim() ? text : `${existing}\n\n${text}`;
  if (live) { replaceContenteditableText(live, merged); saveFloatingInputDraft(sessionId, live); }
  else {
    const ctrl = nativeDraftControllers.get(sessionId);
    if (ctrl && !ctrl.state?.current && ctrl.ready) {
      let queued = pendingUnreadAppends.get(sessionId);
      if (!queued) {
        queued = [];
        pendingUnreadAppends.set(sessionId, queued);
        void ctrl.ready.then(() => {
          const items = pendingUnreadAppends.get(sessionId) || [];
          pendingUnreadAppends.delete(sessionId);
          if (!items.length) return;
          const batch = items.join('\n\n');
          const mounted = [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === sessionId)?.querySelector('.floating-input-box') || null;
          if (mounted) {
            appendToContenteditable(mounted, batch);
            saveFloatingInputDraft(sessionId, mounted);
            return;
          }
          if (ctrl.state?.failure) {
            const fallbackBase = floatingInputDrafts.get(sessionId) || '';
            floatingInputDrafts.set(sessionId, !fallbackBase || !fallbackBase.trim() ? batch : `${fallbackBase}\n\n${batch}`);
            return;
          }
          const base = ctrl.state?.current?.text ?? floatingInputDrafts.get(sessionId) ?? '';
          const next = !base || !base.trim() ? batch : `${base}\n\n${batch}`;
          floatingInputDrafts.set(sessionId, next);
          ctrl.change(next);
        });
      }
      queued.push(text);
    } else {
      floatingInputDrafts.set(sessionId, merged);
      if (ctrl && !ctrl.state?.failure) ctrl.change(merged);
    }
  }
}

// 停止时撤回的排队原文（2026-12-03 f45b04a8 定）：按顺序拼回输入框，提示一句；同一次停止只放回一次。Claude / ACP 共用。
function restoreStopReturnedText(sessionId, oldRuntime, nextRuntime) {
  const returned = nextRuntime?.returnedToInput;
  if (!returned?.at || returned.at === oldRuntime?.returnedToInput?.at || !Array.isArray(returned.texts) || !returned.texts.length) return;
  restoreUnsentComposerText(sessionId, null, returned.texts.join('\n\n'), 'stop-returned:' + returned.at);
  showToast(`已停止，排队的 ${returned.texts.length} 条话放回输入框了`, 'info');
}

// 待发箱里排着的话放行时内容被拒收（图片超限、模型不支持图片等，重发也不会变好，P0-1）：
// 主进程已把它撤下、后面的话照常发；这里把原文放回输入框并说清原因。同一条只放回一次。
ipcRenderer.on('channel-submission-settled', (_event, payload = {}) => {
  const result = payload.result || {};
  if (payload.sessionId && payload.outcome === 'unknown-settled') { showToast('排队的一条消息上次结果不明，已核对，不会重发'); return; }
  if (!payload.sessionId || payload.outcome !== 'not-sent' || !result.rejected) return;
  const reason = String(result.message || result.error || '内容未通过校验');
  if (result.returnText) {
    restoreUnsentComposerText(payload.sessionId, null, result.returnText, 'outbox-rejected:' + (payload.outboxId || payload.clientSubmissionId || ''));
    showToast('这条没发出：' + reason + '。原文已放回输入框，改好后再发。', 'error');
  } else showToast('排队的一条消息没发出：' + reason, 'error');
});

function saveFloatingInputDraft(sessionId, inputBox) {
  if (!sessionId || !inputBox) return;
  const raw = readContenteditableRawText(inputBox);
  const text = pasteChips.expandPasteMarkers(raw);
  if (pasteChips.hasPasteMarkers(raw)) rawComposerDrafts.set(sessionId, { raw, text });
  else rawComposerDrafts.delete(sessionId);
  if (text) floatingInputDrafts.set(sessionId, text);
  else floatingInputDrafts.delete(sessionId);
  attachNativeDraft(sessionId, inputBox)?.change(text);
}

function clearFloatingInputDraft(sessionId) {
  if (sessionId) floatingInputDrafts.delete(sessionId);
  if (sessionId) rawComposerDrafts.delete(sessionId);
  nativeDraftControllers.get(sessionId)?.change('');
  if (sessionId && (isNativeSession(sessions.get(sessionId)) || isPtyAgentSession(sessions.get(sessionId)))) {
    try { localStorage.removeItem('codex-native-draft:'+sessionId); }
    catch(error){console.warn('[codex-draft] clear failed:',error.message);}
  }
  if (sessionId) {
    try { localStorage.removeItem('hub.claude-native.draft.v1:' + sessionId); }
    catch (error) { showToast('草稿清理失败：' + error.message, 'error'); }
  }
}

function getTerminalViewport(cached) {
  return cached && cached.container ? cached.container.querySelector('.xterm-viewport') : null;
}

function isTerminalViewportAtBottom(cached, epsilon = CODEX_BOTTOM_LOCK_EPSILON) {
  const vp = getTerminalViewport(cached);
  if (!vp) return true;
  return (vp.scrollHeight - vp.scrollTop - vp.clientHeight) <= epsilon;
}

function shouldAutoPinCodexTerminal(sessionId, cached) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached || !cached.opened) return false;
  if (!cached.container || !cached.container.offsetWidth) return false;
  if (cached._codexUserScrollIntentUntil && performance.now() < cached._codexUserScrollIntentUntil && cached._codexFollowBottom === false) return false;
  return cached._codexFollowBottom !== false;
}

function pinTerminalViewportToBottom(cached) {
  if (!cached || !cached.terminal) return;
  cached._codexProgrammaticScrollUntil = performance.now() + CODEX_PROGRAMMATIC_SCROLL_SUPPRESS_MS;
  try { cached.terminal.scrollToBottom(); } catch {}
  const vp = getTerminalViewport(cached);
  if (vp) vp.scrollTop = vp.scrollHeight;
}

function scheduleCodexBottomPin(sessionId, cached) {
  if (!shouldAutoPinCodexTerminal(sessionId, cached)) return;
  if (cached._codexBottomPinRaf) return;
  pinTerminalViewportToBottom(cached);
  cached._codexBottomPinRaf = requestAnimationFrame(() => {
    cached._codexBottomPinRaf = 0;
    if (shouldAutoPinCodexTerminal(sessionId, cached)) pinTerminalViewportToBottom(cached);
  });
}

function updateCodexFollowBottomFromUserScroll(sessionId, cached) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached) return;
  requestAnimationFrame(() => {
    const now = performance.now();
    // This helper is only scheduled from a real wheel gesture. User intent
    // must win even if an automatic pin happened in the preceding 120 ms;
    // otherwise a streaming Codex TUI can keep the suppression window alive
    // and make upward scrolling feel as if it hits an invisible wall.
    if (!cached._codexUserScrollIntentUntil || now > cached._codexUserScrollIntentUntil) return;
    // The compositor may not have applied an upward wheel yet. A stale
    // bottom position must not reattach a reader during snapshot replay.
    cached._codexFollowBottom = cached._codexUserScrollCanAttach !== false && isTerminalViewportAtBottom(cached);
  });
}

function markCodexUserScrollIntent(sessionId, cached, opts = {}) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached) return;
  cached._codexUserScrollIntentUntil = performance.now() + CODEX_SCROLL_INTENT_MS;
  cached._codexUserScrollCanAttach = opts.detachFromBottom !== true;
  if (opts.detachFromBottom) cached._codexFollowBottom = false;
  if (opts.attachToBottom) cached._codexFollowBottom = true;
}

function setupCodexViewportScrollTracker(sessionId, cached) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached) return;
  const vp = getTerminalViewport(cached);
  if (!vp || cached._codexTrackedViewport === vp) return;
  if (cached._codexTrackedViewport && cached._codexViewportScrollHandler) {
    try { cached._codexTrackedViewport.removeEventListener('scroll', cached._codexViewportScrollHandler); } catch {}
  }
  cached._codexTrackedViewport = vp;
  cached._codexViewportScrollHandler = () => {
    const now = performance.now();
    if (!cached._codexUserScrollIntentUntil || now > cached._codexUserScrollIntentUntil) return;
    // A pointer-down followed by a viewport scroll is a real scrollbar drag.
    // Do not discard it merely because a streaming write just performed an
    // automatic scrollToBottom. The user's resulting viewport position is the
    // source of truth; subsequent writes stay detached until they return to
    // the bottom or explicitly click the sidebar item again.
    cached._codexFollowBottom = cached._codexUserScrollCanAttach !== false && isTerminalViewportAtBottom(cached);
  };
  vp.addEventListener('scroll', cached._codexViewportScrollHandler, { passive: true });
}

function fitAndResizeTerminal(sessionId, cached, opts = {}) {
  if (!sessionId || !cached || !cached.opened || !cached.container) return false;
  // The primary terminal can have nonzero geometry behind the opaque card
  // overlay. Geometry alone is not evidence that the user opened backstage.
  if (cached.container.closest('.terminal-panel') === terminalPanelEl && primaryTerminalDormant()) return false;
  const rect = cached.container.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4 || !cached.container.offsetWidth) return false;
  // 之前只有 Codex 会话在 fit 之后回到底部（shouldAutoPinCodexTerminal 里就写死了
  // isCodexKind），而 showTerminal 的 pinOnShow 又恰好把 Codex 排除掉 —— 两条置底路径
  // 互补但都不覆盖"Claude 会话被 resize"。结果是：只要终端行数变过，xterm 重排后
  // 视口可能停在旧位置，正文上方留一大片空白，而且再也不会自己回正。
  // 这里补上与 CLI 无关的通用规则：fit 之前贴着底的终端，fit 之后必须还贴着底。
  const wasAtBottom = isTerminalViewportAtBottom(cached);
  const pinAfterFit = shouldAutoPinCodexTerminal(sessionId, cached);
  const boxSig = [
    Math.round(rect.width),
    Math.round(rect.height),
    cached.terminal.options.fontSize,
    currentZoom,
  ].join('x');
  if (!opts.force && cached._lastFitBoxSig === boxSig) return false;
  cached._lastFitBoxSig = boxSig;
  try { cached.fitAddon.fit(); } catch (_) { return false; }
  // 注意：这里曾试过对 PTY resize 做防抖（拖窗口时 rAF 节流后仍是每秒 ~60 次
  // terminal-resize，每次都让 TUI 收到 SIGWINCH 并 \x1b[2J 清屏重画）。改动已回退——
  // Windows 上无法用合成 TUI 验证：经 .cmd 包一层的 node 子进程收不到 PTY 的
  // SIGWINCH，process.stdout.on('resize') 从不触发，对照组和实验组读数都是 0。
  // 未经验证就上防抖的风险是吞掉收尾那次 resize，让 CLI 永久停在错误宽度，
  // 比现状更糟。要动这里必须先有能真正接收 SIGWINCH 的验证手段。
  const resizeSig = `${cached.terminal.cols}x${cached.terminal.rows}`;
  const forcePtyResize = opts.forcePtyResize === true;
  // A newly created xterm is empty while its main-process snapshot is being
  // replayed. Sending PTY resizes during that window makes a full-screen CLI
  // redraw concurrently with the old ANSI stream; the two streams can be
  // interleaved/deduplicated into a half frame or a completely blank surface.
  // Fit the local xterm now, but defer the live PTY resize until hydration has
  // reached its exact sequence barrier. hydrateTerminalFromSnapshot then sends
  // one forced final-size resize so Codex/Kimi/Claude paints a fresh frame.
  if (cached._hydrating && !forcePtyResize) {
    cached._deferredResizeSig = resizeSig;
  } else if (forcePtyResize || cached._lastResizeSig !== resizeSig) {
    cached._lastResizeSig = resizeSig;
    cached._deferredResizeSig = null;
    // Full-screen CLIs repaint after SIGWINCH. Mark renderer-originated resize
    // output so the activity monitor does not mistake that repaint for a new
    // AI turn (for example when a multiline floating draft changes height).
    cached._lastPtyResizeAt = Date.now();
    ipcRenderer.send('terminal-resize', {
      sessionId,
      cols: cached.terminal.cols,
      rows: cached.terminal.rows,
      force: forcePtyResize,
    });
  }
  if (cached._minimap) cached._minimap.invalidate();
  if (pinAfterFit) scheduleCodexBottomPin(sessionId, cached);
  else if (wasAtBottom && !(isNativeAgent(sessions.get(sessionId)) || isCodexKind(sessions.get(sessionId)?.kind))) {
    // xterm 的 reflow 在下一帧才落定，隔一帧再贴一次才稳。
    pinTerminalViewportToBottom(cached);
    requestAnimationFrame(() => {
      if (cached.opened && cached.container && cached.container.offsetWidth) {
        pinTerminalViewportToBottom(cached);
      }
    });
  }
  return true;
}

function scheduleFitAndResizeTerminal(sessionId, cached, opts = {}) {
  if (!sessionId || !cached) return;
  if (cached._fitRaf) cancelAnimationFrame(cached._fitRaf);
  cached._fitRaf = requestAnimationFrame(() => {
    cached._fitRaf = 0;
    fitAndResizeTerminal(sessionId, cached, opts);
  });
}

function refreshTerminalRendererSurface(cached) {
  if (!cached || !cached.opened || !cached.terminal) return false;
  const lastRow = Math.max(0, Number(cached.terminal.rows || 1) - 1);
  try {
    // Moving a cached xterm through display:none or into a new parent does not
    // necessarily resize it. In that case FitAddon is a no-op and Canvas/WebGL
    // keeps the old (or partially evicted) frame. Force a complete repaint so
    // a restored PTY cannot come back as a black surface with scattered glyphs.
    cached.terminal.refresh(0, lastRow);
    cached._surfaceRefreshCount = (cached._surfaceRefreshCount || 0) + 1;
    return true;
  } catch (_) {
    return false;
  }
}

// A cached xterm can keep a complete logical buffer while Chromium discards
// its Canvas/WebGL pixels after card view, display:none, DOM re-parenting, or a
// resumed session being opened behind another surface. FitAddon only renders
// when geometry changes, so an unchanged grid can remain black forever.
// Recover on two visible animation frames: the first restores geometry and
// paints, the second covers delayed layout/compositor attachment.
function scheduleVisibleTerminalRecovery(sessionId, cached, opts = {}) {
  if (!sessionId || !cached) return;
  if (cached._surfaceRecoveryRaf) cancelAnimationFrame(cached._surfaceRecoveryRaf);
  const recover = (secondPass = false) => {
    cached._surfaceRecoveryRaf = 0;
    if (terminalCache.get(sessionId) !== cached || !cached.opened || !cached.container) return;
    if (!cached.container.isConnected) return;
    if (cached.container.closest('.terminal-panel') === terminalPanelEl && primaryTerminalDormant()) return;
    if (!cached.container.offsetWidth || !cached.container.offsetHeight) {
      if (!secondPass) {
        cached._surfaceRecoveryRaf = requestAnimationFrame(() => recover(true));
      }
      return;
    }
    const forcePtyResize = cached._hydrated && cached._needsPtyRedraw;
    if (fitAndResizeTerminal(sessionId, cached, { force: true, forcePtyResize }) && forcePtyResize) cached._needsPtyRedraw = false;
    refreshTerminalRendererSurface(cached);
    if (opts.pinBottom) {
      try { cached.terminal.scrollToBottom(); } catch {}
      const viewport = getTerminalViewport(cached);
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    }
    if (!secondPass) {
      cached._surfaceRecoveryRaf = requestAnimationFrame(() => recover(true));
    }
  };
  cached._surfaceRecoveryRaf = requestAnimationFrame(() => recover(false));
}

// --- DOM refs ---
const sessionListEl = document.getElementById('session-list');
const terminalPanelEl = document.getElementById('terminal-panel');
const emptyStateEl = document.getElementById('empty-state');
const operationsReviewModalEl = document.getElementById('operations-review-modal');

// The review cockpit is a viewport-level modal, not terminal content. Keep it
// outside #terminal-panel so fullscreen previews can hide the source surface
// without also hiding the modal or letting its shortcuts fall through.
if (operationsReviewModalEl && operationsReviewModalEl.parentElement === terminalPanelEl) {
  document.body.appendChild(operationsReviewModalEl);
}


// Spec 2 preserve helper — both showTerminal AND session-closed handler clear
// terminalPanelEl.innerHTML, which would obliterate spec 1/2 elements (view-toggle,
// notification toggle, msg-overlay) declared statically in index.html. Without preserve they vanish forever
// after the first session close → no card view + no view toggle button.
function preserveAndClearTerminalPanel() {
  const preserved = [
    document.getElementById('msg-overlay'),
    document.getElementById('card-session-status'),
    document.getElementById('card-question-nav'),
    document.getElementById('completion-notification-toggle'),
    document.getElementById('card-multi-select-bar'),
  ].filter(Boolean);
  terminalPanelEl.innerHTML = '';
  // Detached composers no longer own the replacement panel's layout.
  terminalPanelEl.style.setProperty('--fi-bar-h', '0px');
  terminalPanelEl.style.setProperty('--term-header-h', '0px');
  preserved.forEach(el => terminalPanelEl.appendChild(el));
  // 输入栏随面板一起清掉了：右下角提示的避让也归零，不悬在半空。（单测会把本函数单独抽出来跑，那里没有它。）
  if (typeof syncCornerNoticeLift === 'function') syncCornerNoticeLift();
}
const btnNew = document.getElementById('btn-new');
const menuEl = document.getElementById('new-session-menu');
const wrapperEl = document.getElementById('new-session-wrapper');
const btnHome = document.getElementById('btn-home');
const btnResearch = document.getElementById('btn-research');
const contextMenuEl = document.getElementById('context-menu');
const termCtxMenuEl = document.getElementById('terminal-context-menu');
const appContainerEl = document.getElementById('app-container');
// btn-collapse-sidebar 已删除 (v0.8.4) — 用 Ctrl+B 折叠;展开按钮 btn-expand-sidebar 在折叠态仍提供
const btnExpandEl = document.getElementById('btn-expand-sidebar');

const modelUi = createModelUiController({
  document,
  ipcRenderer,
  sessions,
  terminalPanelEl,
  getActiveSessionId: () => activeSessionId,
  escapeHtml,
  refreshModelCatalog: (kind, session, options = {}) => window.WorkspaceController.loadModelCatalog(kind, {
    ...options,
    codexProfile: session && session.codexProfile,
    claudeProfile: session && session.claudeProfile,
    claudeProfileLabel: session && session.claudeProfileLabel,
    claudeConfigDir: session && session.claudeConfigDir,
    antigravityProfile: session && session.antigravityProfile,
  }),
  getTerminalScreenText: sessionId => terminalActivityMonitor.extractLiveScreenLines(sessionId).join('\n'),
  openCommandScreen: sessionId => require('./command-screen').openCommandScreen(ipcRenderer, sessionId),
  isSessionBusy: session => sessionRuntimeIsActive(session),
  // 头部徽章 T2 删了，模型名只剩 composer 底栏那个 chip。模型切换的每一步
  // （发起 / 确认 / 超时回滚）都要让它重画一次，否则会停在切换前的名字上。
  repaintActiveComposer: () => updateFloatingBarState(),
});
const attachModelPickerHandler = modelUi.attachModelPickerHandler;
const updateActiveModelChip = modelUi.updateActiveModelChip;

// Font size — shared across all terminals, persisted
const FONT_SIZE_KEY = 'claude-hub-font-size';
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 28;
let displayPresets = null;
let currentFontSize = parseInt(localStorage.getItem(FONT_SIZE_KEY), 10);
if (!currentFontSize || isNaN(currentFontSize)) currentFontSize = 16;
let currentTerminalFontSize = currentFontSize;

function setFontSize(size) {
  size = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, size));
  if (size === currentFontSize) return;
  currentFontSize = size;
  if (!displayPresets || displayPresets.mode === 'desktop') localStorage.setItem(FONT_SIZE_KEY, String(size));
  displayPresets?.record('fontSize',size);
  // 2026-05-09 主区 zoom 联动：卡片视图 / 启动器 / AI 群聊 fullscreen 等通过 CSS calc(... * --main-zoom) 跟随
  // 写到 :root（documentElement），让 AI 群聊（#meeting-room-panel，#terminal-panel 的兄弟节点）也能继承
  document.documentElement.style.setProperty('--main-zoom', (size / 16).toFixed(3));
}

function setTerminalFontSize(size) {
  size = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, size));
  currentTerminalFontSize = size;
  displayPresets?.record('terminalFontSize',size);
  for (const [sid, c] of terminalCache) {
    c.terminal.options.fontSize = size;
    if (c.opened) {
      scheduleFitAndResizeTerminal(sid, c, { force: true });
    }
  }
}

// 启动时初始化 --main-zoom（首次 setFontSize 才设变量，启动时手动设一次到 :root）
document.documentElement.style.setProperty('--main-zoom', (currentFontSize / 16).toFixed(3));

// --- Global UI zoom (Electron webFrame) ---
// Scales the entire renderer: sidebar, buttons, xterm cells, modals. Used
// mainly to bump everything up for dense displays vs. shrink for
// desktop. Distinct from setFontSize, which only touches the xterm font.
// Level is an integer; each step is ~20% per Electron's zoom curve. 0 = 100%.
const ZOOM_KEY = 'claude-hub-zoom-level';
const ZOOM_MIN = -3;
const ZOOM_MAX = 5;
let currentZoom = parseInt(localStorage.getItem(ZOOM_KEY), 10);
if (isNaN(currentZoom)) currentZoom = 0;

function applyZoom(level) {
  level = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, level));
  currentZoom = level;
  webFrame.setZoomLevel(level);
  if (!displayPresets || displayPresets.mode === 'desktop') localStorage.setItem(ZOOM_KEY, String(level));
  displayPresets?.record('zoomLevel',level);
  // Re-fit the active xterm so terminal cols/rows match the new render size.
  const active = activeSessionId && terminalCache.get(activeSessionId);
  if (active && active.opened) {
    scheduleFitAndResizeTerminal(activeSessionId, active, { force: true });
  }
}

// Restore persisted zoom on boot.
applyZoom(currentZoom);

displayPresets = require('./display-presets').createDisplayPresets({
  document,storage:localStorage,fontSize:currentFontSize,zoomLevel:currentZoom,
  applyFont:setFontSize,applyTerminalFont:setTerminalFontSize,applyZoom,
  onLayoutChange:()=>{
    for (const [sid,c] of terminalCache) if (c.opened) scheduleFitAndResizeTerminal(sid,c,{force:true});
  },
});
displayPresets.init();

function refitOpenTerminals() {
  for (const [sid,c] of terminalCache) if (c.opened) scheduleFitAndResizeTerminal(sid,c,{force:true});
}
{
  const sidebarEl = document.getElementById('session-sidebar');
  require('./edge-resize').attachEdgeResizer({
    document, window, panel: sidebarEl, edge: 'right', label: '会话栏',
    min: 152, max: () => Math.max(152, Math.min(560, window.innerWidth - 640)),
    getWidth: () => sidebarEl.getBoundingClientRect().width,
    preview: (w) => document.documentElement.style.setProperty('--display-session-width', `${w}px`),
    commit: (w) => { displayPresets.record('sessionWidth', w); refitOpenTerminals(); },
    // 恢复默认：电脑模式交回主题的响应式默认宽，手机模式回到手机预设的宽度。
    reset: () => { displayPresets.record('sessionWidth', displayPresets.mode === 'phone' ? require('./display-presets').PHONE.sessionWidth : null); refitOpenTerminals(); },
  });
}

// --- Global Memo Panel ---
const memoPanel = createMemoPanel({
  baseDir: __dirname,
  clipboard,
  document,
  getActiveSessionId: getFocusedSessionId,
  getActiveTerminal: () => terminalCache.get(getFocusedSessionId()),
  localStorage,
  scheduleRefit: scheduleFitAndResizeTerminal,
});
memoPanel.init();
// --- Helpers ---
// 侧栏统一按活动距今显示；不影响历史正文与其他面板的绝对时间。
function formatTime(ts) {
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '—';
  const diff = Date.now() - ts;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
  if (diff < 24 * 3600000) return `${Math.floor(diff / 3600000)}小时前`;
  return `${Math.floor(diff / 86400000)}天前`;
}

// Output is used in both text and quoted attributes, so quotes must be escaped too.
function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function normalizeMarkdownPathBreaks(text) {
  if (typeof window !== 'undefined' && typeof window.normalizeWrappedPathBreaks === 'function') {
    return window.normalizeWrappedPathBreaks(text);
  }
  return String(text || '');
}

const { createSessionListRenderer } = require('./session-list-renderer.js');
// 一次侧栏重绘里每行都要账号快照；同一轮同步代码里只拼一次，跑完就丢（2026-11-25 后台开销修复）。
let renderAccountSnapshot = null;
let lastSidebarAccountKey = null;
function accountSnapshotForRender() {
  if (!renderAccountSnapshot) {
    renderAccountSnapshot = accountUsageController.getSnapshot();
    queueMicrotask(() => { renderAccountSnapshot = null; });
  }
  return renderAccountSnapshot;
}
const meetingUnread = require('./meeting-unread.js');
const sessionListRenderer = createSessionListRenderer({
  // 会话 logo 右下角的订阅账号序号：与底栏额度的 1/2 同一顺序；只有一个账号时不显示。
  subscriptionAccount: s => {
    try {
      const kind = String(s?.kind || '').replace(/-resume$/, '');
      if (kind !== 'claude' && kind !== 'codex' && kind !== 'gemini') return null;
      const rows = accountSnapshotForRender().accounts?.[kind === 'gemini' ? 'antigravity' : kind];
      if (!Array.isArray(rows) || rows.length < 2) return null;
      const id = kind === 'gemini' ? s.antigravityProfile : kind === 'claude' ? (s.claudeProfile || 'default') : (s.codexProfile || rows.find(r => r.selected)?.profileId);
      const index = rows.findIndex(r => r.profileId === id);
      // 固定序号（core/account-seq.js）：与右侧栏同一个数，删号后不前移。
      return index < 0 ? null : { no: Number(rows[index].seq) > 0 ? Number(rows[index].seq) : index + 1,
        label: (kind === 'gemini' && s.antigravityProfileLabel) || (kind === 'claude' && s.claudeProfileLabel) || rows[index].profileLabel || id };
    } catch { return null; }
  },
  requestSessionUsage: ids => ipcRenderer.send('session-usage:watch', ids),
  document,
  localStorage,
  sessionListEl,
  getSessions: () => sessions,
  getMeetings: () => meetings,
  getActiveSessionId: () => activeSessionId,
  getActiveMeetingId: () => activeMeetingId,
  // 用户每次切会话、进群聊、回主页都加一（coldJumpSeq）：前台按需启动等它进表时，据此判断用户是不是已经去了别处。
  getNavigationSeq: () => coldJumpSeq,
  isAiKind,
  modelShort,
  modelClass,
  escapeHtml,
  formatTime,
  pctClass: (pct) => pctClass(pct),
  getResourceUsage: () => systemResourceUsage,
  selectSession: (id, opts) => selectSession(id, opts),
  selectMeeting: (id, opts) => selectMeeting(id, opts),
  openContextMenu: (id, x, y) => openContextMenu(id, x, y),
  markAllSessionsRead: () => markAllSessionsRead(),
  markMeetingRead: id => markMeetingRead(id),
  // The sidebar DOM was just rebuilt; painting the composer here read layout
  // sidebar render. In the next frame that layout is shared with the paint.
  afterRender: () => { scheduleFloatingBarState(); },
  channelStateFor: id => { try { return channelUi.store.get(id); } catch { return null; } },
  // 负责人 #1425：侧栏雷达的阶段与输入框状态行同一个函数（composerLiveFor → turn-live-status.composerLiveStatus）。
  liveStatusFor: (s, now) => { try { return composerLiveFor(s, channelUi.statusFor(s), now); } catch { return null; } },
  notify: message => showToast(message, 'error'),
});
const renderSessionListNow = sessionListRenderer.renderSessionList;
const renderSidebarStrip = sessionListRenderer.renderSidebarStrip;
const sidebarInsights = require('./sidebar-insights').createSidebarInsights({
  document, storage: localStorage,
  onExpand: () => { void refreshSystemResourceUsage(true); },
});
require('./resource-process-tooltip').attachResourceProcessTooltip({
  document, escapeHtml,
  request: () => ipcRenderer.invoke('get-resource-top-processes'),
});
require('./desktop-organizer-panel').attachDesktopOrganizerPanel({ document, escapeHtml, invoke: (channel, options) => ipcRenderer.invoke(channel, options) });
let diskReleasePanel = null;
const memoryReleasePanel = require('./memory-release-panel').attachMemoryReleasePanel({
  document, escapeHtml,
  onOpen: () => diskReleasePanel?.close(),
  request: () => ipcRenderer.invoke('get-memory-release-plan'),
  execute: keys => ipcRenderer.invoke('execute-memory-release', { keys }),
});
diskReleasePanel = require('./disk-release-panel').attachDiskReleasePanel({
  document, escapeHtml,
  onOpen: () => memoryReleasePanel?.close(),
  onComplete: () => { void refreshSystemResourceUsage(true); },
  request: () => ipcRenderer.invoke('get-disk-release-plan'),
  analyzeUsage: () => ipcRenderer.invoke('get-disk-usage-analysis'),
  execute: options => ipcRenderer.invoke('execute-disk-release', options),
  getStatus: () => ipcRenderer.invoke('get-disk-release-status'),
  cancelScan: () => ipcRenderer.invoke('cancel-disk-release-scan'),
  subscribeProgress: callback => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('disk-release-progress', listener);
    return () => ipcRenderer.removeListener('disk-release-progress', listener);
  },
});

// 「已完成未读」组头上的「全部已读」：一次把所有会话和群聊的"答完了还没看"清掉。
// 三层都要落，少一层就会复活：
//   渲染层内存 → 侧栏立刻消失；state.json → 重启后不再回来；
//   主进程 sessionManager → 活会话的下一次 session-updated 广播不会把 unreadCount 推回来。
// 刻意不碰 needs-input：CLI 真卡在等用户输入时把它标成已读，等于替用户撒谎。
function markMeetingMemberRead(meetingId, sid, readContext = null) {
  const meeting = meetings[meetingId];
  const result = meetingUnread.readMeetingMember(meeting, sid, sessions, readContext);
  if (!result.changed) return false;
  if (result.sessionRead) {
    ipcRenderer.send('mark-sessions-read', { sessionIds: [sid] });
    schedulePersist();
  }
  scheduleSessionListRender();
  return true;
}
window.markMeetingMemberRead = markMeetingMemberRead;

function markMeetingRead(meetingId) {
  const result = meetingUnread.readMeeting(meetings[meetingId], sessions);
  if (!result.changed) return false;
  if (result.sessionIds.length) ipcRenderer.send('mark-sessions-read', { sessionIds: result.sessionIds });
  schedulePersist();
  scheduleSessionListRender();
  return true;
}

function markAllSessionsRead() {
  const clearedSessionIds = [];
  for (const session of sessions.values()) {
    if (session && clearSessionCompletedUnread(session)) clearedSessionIds.push(session.id);
  }
  let clearedMeeting = false;
  for (const meeting of Object.values(meetings || {})) {
    if (!meeting) continue;
    if (Math.max(0, Number(meeting.unreadCount) || 0) > 0) {
      meeting.unreadCount = 0;
      clearedMeeting = true;
    }
    if (meeting.unreadAnswered instanceof Set && meeting.unreadAnswered.size > 0) {
      meeting.unreadAnswered.clear();
      clearedMeeting = true;
    }
  }
  if (!clearedSessionIds.length && !clearedMeeting) return { ok: true, cleared: 0 };
  if (clearedSessionIds.length) {
    ipcRenderer.send('mark-sessions-read', { sessionIds: clearedSessionIds });
    schedulePersist();
  }
  scheduleSessionListRender();
  if (homeWorkbench) homeWorkbench.render();
  return { ok: true, cleared: clearedSessionIds.length };
}
const sessionReadyNotifier = createSessionReadyNotifier({
  ipcRenderer,
  getSessions: () => sessions,
  isChannelEcho: session => channelSwitchEcho(session),
});
const CHANNEL_ECHO_MS = 15_000;
function channelSwitchEcho(session) {
  const at = globalThis.__hubChannelSwitchAt?.get(String(session?.id));
  return !!at && Date.now() - at < CHANNEL_ECHO_MS;
}
function renderSessionSurfacesNow() {
  sessionReadyNotifier.scan();
  renderSessionListNow();
  if (homeWorkbench) homeWorkbench.render();
  if (claudeQuotaPanel) claudeQuotaPanel.render();
  // 助理页右侧会话窗口上方那一行状态跟着侧栏走（renderer/assistant-page.js）。
  document.dispatchEvent(new CustomEvent('hub-session-surfaces-rendered'));
}
// 150 ms still reads as live, and halves full sidebar rebuilds while many
// agents stream status at once.
// 打字优先（2026-11-25 卡顿修复）：输入框、终端里按键或中文输入法选字后 600 ms 内，后台状态引起的侧栏重绘先等一等；
// 一直在打字也最多推迟 1.5 秒。实测侧栏整表重绘一次约 70 ms、忙时每秒 2–3 次，正好压在按键上。
let lastTypingAt = 0;
for (const type of ['keydown', 'compositionupdate', 'input']) {
  document.addEventListener(type, () => { lastTypingAt = Date.now(); }, { capture: true, passive: true });
}
// 改为一直在打字时最多推迟 4 秒：侧栏状态晚几秒更新，换打字不顿；停手 600 ms 内照常补画。
const sidebarRenderCoalescer = createRenderCoalescer(renderSessionSurfacesNow, {
  delayMs: 150,
  deferWhile: () => Date.now() - lastTypingAt < 600,
  maxDeferMs: 4000,
});
function renderSessionList() {
  sidebarRenderCoalescer.cancel();
  renderSessionSurfacesNow();
}
const decisionTerminalLines = require('../core/hub-assistant/user-spoke').createTerminalLineTracker(sid => { try { window.__decisionSpoke?.(sid); } catch {} });
function scheduleSessionListRender() {
  sidebarRenderCoalescer.schedule();
}

// 画面停刷的现场记录（写进 <数据目录>/logs/window-events.log，见 core/window-keep-rendering.js）：
// 页面被判成可见/不可见时记一笔；页面可见却超过 3 秒没出一帧，也记一笔（带当前视图与会话数），
// 用来区分「窗口被当成看不见」和「真的画不动」。每秒只排一次 requestAnimationFrame，开销可忽略。
(() => {
  const report = (event, extra = {}) => {
    try { ipcRenderer.send('hub:page-window-event', { event, view: typeof currentView === 'string' ? currentView : null, sessions: typeof sessions !== 'undefined' ? sessions.size : null, ...extra }); } catch {}
  };
  document.addEventListener('visibilitychange', () => report('visibility', { state: document.visibilityState }));
  // 心跳：主进程据此判断界面线程是不是卡住了，卡住就记下正在跑的代码（core/renderer-crash-recovery.js）。
  setInterval(() => { try { ipcRenderer.send('hub:renderer-heartbeat', document.visibilityState); } catch {} }, 1000);
  let pendingSince = 0;
  let stalled = false;
  setInterval(() => {
    if (document.visibilityState !== 'visible') { pendingSince = 0; return; }
    const now = performance.now();
    if (pendingSince) {
      if (!stalled && now - pendingSince > 3000) { stalled = true; report('frame-stall', { ms: Math.round(now - pendingSince) }); }
      return;
    }
    pendingSince = now;
    requestAnimationFrame(() => {
      if (stalled) report('frame-resume', { ms: Math.round(performance.now() - pendingSince) });
      stalled = false;
      pendingSince = 0;
    });
  }, 1000);
})();

ipcRenderer.on('desktop-notification:open-session', (_event, payload = {}) => {
  const sessionId = String(payload.sessionId || '');
  if (sessionId === 'wireless') { try { window.__wirelessOpen?.(); } catch (_) {} return; }
  if (!sessionId || !sessions.has(sessionId)) return;
  void selectSession(sessionId, { forceScrollBottom: true });
});

async function refreshSystemResourceUsage(force = false) {
  if (document.hidden && force !== true) return;
  try {
    const next = await ipcRenderer.invoke('get-system-resource-usage', { force: force === true, extended: false });
    if (!next || (!Number.isFinite(next.cpuPct) && !Number.isFinite(next.memoryPct))) return;
    systemResourceUsage = { ...systemResourceUsage, ...next };
    renderSidebarStrip();
    if (homeWorkbench) homeWorkbench.render();
  } catch {}
}

let activeMeetingId = null;
let meetings = {};

function formatRelativeTime(ts) {
  if (!ts) return '';
  const now = Math.floor(Date.now() / 1000);
  const diff = now - parseInt(ts);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return Math.floor(diff / 60) + '分钟前';
  if (diff < 86400) return Math.floor(diff / 3600) + '小时前';
  if (diff < 604800) return Math.floor(diff / 86400) + '天前';
  return formatBeijingMonthDay(parseInt(ts) * 1000);
}

function paintSidebarActiveTarget({ sessionId = null, meetingId = null } = {}) {
  if (!sessionListEl) return;
  sessionListEl.querySelectorAll('.session-item.selected').forEach(row => row.classList.remove('selected'));
  const selector = sessionId
    ? `[data-session-id="${CSS.escape(String(sessionId))}"]`
    : (meetingId ? `[data-meeting-id="${CSS.escape(String(meetingId))}"]` : '');
  if (!selector) return;
  const row = sessionListEl.querySelector(selector);
  if (row) row.classList.add('selected');
}

function paintSidebarResumePending(sessionId, pending) {
  if (!sessionListEl || !sessionId) return;
  const row = sessionListEl.querySelector(`[data-session-id="${CSS.escape(String(sessionId))}"]`);
  if (!row) return;
  row.classList.toggle('resuming', pending === true);
  if (pending === true) {
    row.title = '正在唤醒会话';
    const time = row.querySelector('.sl-time');
    if (time) time.textContent = '唤醒中…';
  }
}

let _dormantResumeTimer = null;
// 主进程在等进程出生时间查询热起来（main.js birth-probe-status）：唤醒页据此显示「正在核对会话占用…」并立即刷新一次。
let _birthProbeWarming = false, _resumeOverlayRepaint = null;
ipcRenderer.on('birth-probe-status', (_event, s) => { _birthProbeWarming = !!(s && s.warming); try { _resumeOverlayRepaint?.(); } catch {} });
function showDormantResumePlaceholder(session, error = null, { checking = false } = {}) {
  if (_dormantResumeTimer) { clearInterval(_dormantResumeTimer); _dormantResumeTimer = null; }
  _resumeOverlayRepaint = null;
  if (!terminalPanelEl || !session) return;
  suspendInactiveTerminalRenderers(null);
  terminalPanelEl.classList.remove('home-active');
  preserveAndClearTerminalPanel();
  const overlay = document.getElementById('msg-overlay');
  if (overlay) overlay.classList.add('hidden');
  if (emptyStateEl) emptyStateEl.style.display = 'none';
  const panel = document.createElement('div');
  panel.className = `session-resume-pending${error ? ' failed' : ''}`;

  const hero = document.createElement('div');
  hero.className = 'session-resume-hero';

  const orbit = document.createElement('div');
  orbit.className = 'session-resume-orbit';
  orbit.setAttribute('aria-hidden', 'true');
  const spinner = document.createElement('span');
  spinner.className = 'session-resume-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const coreDot = document.createElement('span');
  coreDot.className = 'session-resume-core';
  orbit.append(spinner, coreDot);

  const copy = document.createElement('div');
  copy.className = 'session-resume-copy';
  const titleRow = document.createElement('div');
  titleRow.className = 'session-resume-title-row';
  const title = document.createElement('strong');
  title.textContent = error ? '会话唤醒失败' : checking ? '正在检查会话…' : '正在唤醒会话…';
  titleRow.appendChild(title);
  const kindLabel = typeof getKindLabel === 'function' ? getKindLabel(session.kind) : '';
  if (!error && kindLabel) {
    const badge = document.createElement('span');
    badge.className = 'session-resume-badge';
    badge.textContent = kindLabel;
    titleRow.appendChild(badge);
  }
  const detail = document.createElement('span');
  detail.className = 'session-resume-detail';
  const baseTitle = session.title || 'Session';
  detail.textContent = error
    ? `${String(error && error.message || error)}。再次点击左侧会话可重试。`
    : `${baseTitle} · ${checking ? '正在确认会话可用' : '正在恢复原生 CLI 与历史上下文'}`;
  copy.append(titleRow, detail);

  if (!error) {
    const track = document.createElement('div');
    track.className = 'session-resume-track';
    track.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('span');
    bar.className = 'session-resume-bar';
    track.appendChild(bar);
    copy.appendChild(track);
  }

  hero.append(orbit, copy);
  panel.appendChild(hero);

  if (!error) {
    const skeleton = document.createElement('div');
    skeleton.className = 'session-resume-skeleton';
    skeleton.setAttribute('aria-hidden', 'true');
    skeleton.innerHTML =
      '<div class="sr-skel-row sr-skel-user"><span class="sr-skel-line w-40"></span></div>' +
      '<div class="sr-skel-card">' +
        '<div class="sr-skel-head"><span class="sr-skel-dot"></span><span class="sr-skel-line w-28"></span></div>' +
        '<span class="sr-skel-line w-92"></span>' +
        '<span class="sr-skel-line w-76"></span>' +
        '<span class="sr-skel-line w-54"></span>' +
      '</div>';
    panel.appendChild(skeleton);

    const startedAt = Date.now();
    const stages = checking
      ? ['正在确认会话可用']
      : ['正在恢复原生 CLI 与历史上下文', '正在核对账号环境并拉起进程', '正在同步历史记录与上下文'];
    const paint = () => {
      if (!panel.isConnected) { clearInterval(_dormantResumeTimer); _dormantResumeTimer = null; _resumeOverlayRepaint = null; return; }
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      // 占用核对要等后台查询程序启动（空闲 10 分钟后它会退出，忙时冷启动要几秒）：这段时间明说在做什么（2026-12-03）。
      if (_birthProbeWarming) { detail.textContent = `${baseTitle} · 正在核对会话占用（后台查询程序启动中，${sec}s）`; return; }
      if (sec < 2) return;
      const stageIdx = Math.min(stages.length - 1, Math.floor(sec / 3));
      detail.textContent = `${baseTitle} · ${stages[stageIdx]}（${sec}s）`;
    };
    _resumeOverlayRepaint = paint;
    _dormantResumeTimer = setInterval(paint, 1000);
  }

  terminalPanelEl.appendChild(panel);
  _resumeOverlayRepaint?.();
}


const wakeDormantMeetingMembers = require('./meeting-member-wake.js').createMeetingMemberWake({
  getSession: id => sessions.get(id),
  resumeSession: id => resumeDormantSession(id),
});

async function selectMeeting(meetingId, opts = {}) {
  window.hubWorkspaces?.close();
  void savePreviewState({ nonBlocking: true });
  activeSessionId = null;
  suspendInactiveTerminalRenderers(null);
  if (typeof cardMultiSelectController !== 'undefined') cardMultiSelectController.setVisible(false);
  activeMeetingId = meetingId;
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  // Stop background meeting PTY redraws at the main-process boundary. The room
  // renders transcript/card state, not xterm output; an individual member shell
  // will set focus again via selectSession when the user explicitly opens it.
  ipcRenderer.send('focus-session', { sessionId: null });

  if (terminalPanelEl) terminalPanelEl.style.display = 'none';
  if (terminalPanelEl) terminalPanelEl.classList.remove('home-active');
  if (typeof coldJumpSeq === 'number') coldJumpSeq += 1;
  if (window.__xresearchHide) window.__xresearchHide();
  if (window.__studyHide) window.__studyHide(); // 2026-09-01 学习面板互斥
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__squadLinkHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__rulesHide?.(); // 2026-10-12 规则面板互斥
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
    window.__profileHide?.(); window.__timerHide?.();
  setShellNavActive(null);
  if (emptyStateEl) emptyStateEl.style.display = 'none';
  // 会话分屏的左右窗格要跟着终端面板一起收起，不能等下一帧刷新工具栏：那一帧
  // 晚到（窗口在后台、主线程忙）时群聊只占右半边，成员双屏按半宽恢复阅读位置，
  // 铺满后就错位了（2026-10-14 e2e-group-member-split 复现）。
  sessionSplit?.sync();
  clearPreviewUI();

  let meeting = meetings[meetingId];
  // Explicit room navigation acknowledges the room and all current members.
  // Completion keys remain intact so old answer events cannot revive unread.
  if (meeting) {
    markMeetingRead(meetingId);
    let acknowledgedFailure = false;
    for (const sid of meeting.subSessions || []) {
      acknowledgedFailure = acknowledgeSessionFailureState(sid, { render: false }) || acknowledgedFailure;
    }
    if (acknowledgedFailure) schedulePersist();
  }
  paintSidebarActiveTarget({ meetingId });
  scheduleSessionListRender();
  // Opening a large room rebuilds the complete meeting surface and can take a
  // noticeable frame after a long run of terminal switches. Yield once after
  // painting the selected row so the first click always produces visible
  // feedback. The bounded timer keeps programmatic/background navigation from
  // waiting on Chromium's throttled rAF.
  await new Promise(resolve => {
    let settled = false;
    let paintTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      if (paintTimer) clearTimeout(paintTimer);
      resolve();
    };
    const fallbackTimer = setTimeout(done, 50);
    // A promise resolved directly inside rAF continues in a microtask before
    // Chromium paints. Hop through a zero-delay task so the selected row is
    // actually composited before room construction starts.
    requestAnimationFrame(() => { paintTimer = setTimeout(done, 0); });
  });
  if (activeMeetingId !== meetingId || activeSessionId !== null) return;
  // Creation/member updates can finish while the paint yield is pending.
  // Opening the captured partial snapshot would overwrite the completed room.
  meeting = meetings[meetingId];
  if (meeting && typeof MeetingRoom !== 'undefined') {
    let shouldWakeMembers = opts.wakeDormantMembers === true;
    if (meeting.status === 'dormant') {
      meeting.status = 'idle';
      // 2026-07-20 maintainer [修#2]：唤醒状态同步落后端——否则下一次 meeting-updated
      //   （发消息/auto-title 必触发）又把 dormant 覆盖回来，侧栏"等你 N"与
      //   respond pill 对该会议永久失声。后端 updateMeeting 的 allowed 字段含 status。
      ipcRenderer.send('update-meeting', { meetingId: meeting.id, fields: { status: 'idle' } });
      const workflow = meeting.serialWorkflow;
      const usesLazySerialWake = !!(
        workflow && workflow.enabled && !workflow.loop?.enabled
        && Array.isArray(workflow.steps) && workflow.steps.length
      );
      // Background navigation retains lazy serial wake. Explicit sidebar opening
      // wakes every dormant member, including unselected workflow participants.
      shouldWakeMembers ||= !usesLazySerialWake;
    }
    if (shouldWakeMembers) {
      void wakeDormantMeetingMembers(meeting).catch(error => {
        require('./ui-feedback').showHubErrorNotice(`群聊“${meeting.title || meeting.id}”部分成员唤醒失败：\n${error.message}`, { key: 'gc-wake-failed:' + meeting.id });
      });
    }
    MeetingRoom.openMeeting(meetingId, meeting, {
      // 原样透传三态：true 侧栏置底、false 搜索命中不动、不传＝其他入口打开（定位到最新提问）。
      forceScrollBottom: opts.forceScrollBottom,
    });
  }

  await restorePreviewForContext(`meeting:${meetingId}`);
}

// --- Terminal management ---
// Load GPU renderer. Default is Canvas (stable + GPU-accelerated 2D). WebGL
// is faster but on some GPU/driver combos it leaves cursor ghosting artifacts
// in Claude Code's TUI redraw, so it's opt-in only.
// Override via localStorage: setItem('hub.renderer', 'canvas' | 'webgl' | 'dom')
function _loadCanvasRenderer(cached) {
  try {
    const canvas = new CanvasAddon();
    cached.terminal.loadAddon(canvas);
    cached._rendererAddon = canvas;
    cached._rendererMode = 'canvas';
    cached._gpuLoaded = true;
    return true;
  } catch (_) {
    cached._rendererAddon = null;
    cached._rendererMode = null;
    cached._gpuLoaded = false;
    return false;
  }
}

function loadGpuRenderer(cached) {
  if (cached._backstageReadable) return;
  if (cached._gpuLoaded) return;
  // 点「后台」后界面卡死、切回卡片也不恢复；DOM 渲染不依赖显卡。手动设置的 hub.renderer 仍然优先。
  const gpuDisabled = Array.isArray(process.argv) && process.argv.includes('--ai-hub-gpu-disabled');
  const pref = localStorage.getItem('hub.renderer') || (gpuDisabled ? 'dom' : 'canvas');
  if (pref === 'dom') {
    cached._rendererAddon = null;
    cached._rendererMode = 'dom';
    cached._gpuLoaded = true;
    return;
  }
  if (pref === 'webgl') {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        if (cached._rendererAddon !== webgl) return;
        try { webgl.dispose(); } catch {}
        cached._rendererAddon = null;
        cached._rendererMode = null;
        cached._gpuLoaded = false;
        // Only recreate a surface for the visible terminal. Hidden xterms keep
        // parsing into their buffers without holding compositor resources.
        if (cached.container && cached.container.style.display !== 'none') {
          _loadCanvasRenderer(cached);
        }
      });
      cached.terminal.loadAddon(webgl);
      cached._rendererAddon = webgl;
      cached._rendererMode = 'webgl';
      cached._gpuLoaded = true;
      return;
    } catch (_) { /* fall through to canvas */ }
  }
  _loadCanvasRenderer(cached);
}

function unloadGpuRenderer(cached) {
  if (!cached) return false;
  const addon = cached._rendererAddon;
  if (addon) {
    try { addon.dispose(); } catch {}
  }
  const changed = !!addon || !!cached._gpuLoaded;
  cached._rendererAddon = null;
  cached._rendererMode = null;
  cached._gpuLoaded = false;
  return changed;
}

// The primary panel's terminal is covered by the card overlay in card view.
function setCardHiddenTerminal(cached, hidden) {
  if (!cached || !cached.container || cached.container.closest('.terminal-panel') !== terminalPanelEl) return;
  cached.container.style.display = hidden ? 'none' : 'block';
}

function suspendInactiveTerminalRenderers(activeId) {
  for (const [sessionId, cached] of terminalCache) {
    if (activeId && sessionId === activeId) continue;
    if (sessionSplit?.isVisible(sessionId)) continue;
    if (cached && cached.container) cached.container.style.display = 'none';
    if (cached._ptyPresentation) { cached._ptyPresentation.dispose(); cached._ptyPresentation = null; }
    unloadGpuRenderer(cached);
  }
}

function disposeCachedTerminal(sessionId) {
  const cached = terminalCache.get(sessionId);
  if (!cached) return false;
  cached._codexBackstage?.dispose();
  if (cached._ptyPresentation) { cached._ptyPresentation.dispose(); cached._ptyPresentation = null; }
  if (cached._ro) cached._ro.disconnect();
  if (cached._resizeHandler) window.removeEventListener('resize', cached._resizeHandler);
  if (cached._fitRaf) cancelAnimationFrame(cached._fitRaf);
  if (cached._surfaceRecoveryRaf) cancelAnimationFrame(cached._surfaceRecoveryRaf);
  if (cached._codexBottomPinRaf) cancelAnimationFrame(cached._codexBottomPinRaf);
  if (cached._minimap) { try { cached._minimap.dispose(); } catch {} cached._minimap = null; }
  if (cached._codexAnswerAccent) { cached._codexAnswerAccent.dispose(); cached._codexAnswerAccent = null; }
  if (cached._navButtons) { try { cached._navButtons.dispose(); } catch {} cached._navButtons = null; }
  if (cached._floatingInput) { try { cached._floatingInput.dispose(); } catch {} cached._floatingInput = null; }
  if (cached._localPathLinkProvider) {
    try { cached._localPathLinkProvider.dispose(); } catch {}
    cached._localPathLinkProvider = null;
  }
  unloadGpuRenderer(cached);
  try { cached.terminal.dispose(); } catch {}
  try { cached.container.remove(); } catch {}
  terminalCache.delete(sessionId);
  return true;
}

async function closeSessionAsSleep(sessionId) {
  try {
    await nativeDraftControllers.get(sessionId)?.flush();
    const result = await ipcRenderer.invoke('close-session', sessionId);
    if (!result || !result.ok) {
      require('./ui-feedback').showHubAlert((result && result.message) || '关闭休眠失败，请稍后重试。');
    }
    return result || null;
  } catch (error) {
    require('./ui-feedback').showHubAlert(`关闭休眠失败：${error && error.message ? error.message : String(error)}`);
    return null;
  }
}

function getOrCreateTerminal(sessionId) {
  if (terminalCache.has(sessionId)) {
    return terminalCache.get(sessionId);
  }
  const terminal = new Terminal({
    // 主题从 DOM 上现读，避免和 themeController 的构造顺序耦合。
    ...resolveXtermOptions(document.documentElement.getAttribute('data-theme'), sessions.get(sessionId)?.kind),
    fontSize: currentTerminalFontSize,
    lineHeight: isNativeAgent(sessions.get(sessionId)) ? 1.16 : 1.04,
    fontFamily: IS_DARWIN
      ? "'SF Mono', 'Menlo', 'Monaco', 'Courier New', monospace"
      : "'Cascadia Code', 'Consolas', 'Courier New', monospace",
    fontWeight: isCodexKind(sessions.get(sessionId)?.kind) ? '500' : 'normal',
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true,
    // Tells xterm the PTY backend is conpty so it parses native wrap sequences
    // (Windows 11 build >= 21376) and sets isWrapped correctly. Without this
    // xterm sees conpty's already-laid-out lines as separate explicit lines
    // and our path-link wrap-stitching breaks on long paths.
    ...(process.platform === 'win32' ? {
      windowsPty: {
        backend: 'conpty',
        buildNumber: parseInt(require('os').release().split('.').pop(), 10) || 0,
      },
    } : {}),
  });

  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new Unicode11Addon());
  terminal.loadAddon(searchAddon);
  // HTTP(S), file:// and local paths deliberately share one Hub link provider.
  // A separate xterm URL provider used to race this provider and made PTY clicks
  // behave differently from identical links in card view.
  const localPathLinkProvider = registerLocalPathLinks(terminal, sessionId);
  terminal.unicode.activeVersion = '11';

  // Codex #2003 P1：协议应答按来源打标，不再按字节形状 + 时间窗推断。xterm 的键盘、粘贴、输入法、鼠标、选区
  // 都走 triggerDataEvent(…, wasUserInput=true)，它会先同步触发 coreService.onUserInput 再触发 onData；
  // DA/DSR/OSC 颜色等解析器自动应答走 wasUserInput=false。所以紧跟 onUserInput 的那次 onData 是用户输入，永不标记。
  // 拿不到这个钩子（xterm 内部改名）就一律不标——交接中由主进程兜底代答 DA1/DSR。
  let xtermUserInputPending = false;
  let xtermReplySourceKnown = false;
  try {
    const coreService = terminal._core?.coreService;
    if (coreService && typeof coreService.onUserInput === 'function') {
      coreService.onUserInput(() => { xtermUserInputPending = true; });
      xtermReplySourceKnown = true;
    }
  } catch {}
  terminal.onData((data) => {
    const fromUser = xtermUserInputPending;
    xtermUserInputPending = false;
    // 负责人 #1451：协议应答（ESC[c / ESC[6n 的回答等）不是按键，交接中也照送——否则新开的 PowerShell 卡住不启动
    // 审查 #1771 P1-1：只在交接进行中放行协议应答；稳态结构化会话的应答不发（否则 Claude 报错、Codex/agy 弹只读红条）
    const autoReply = xtermReplySourceKnown && !fromUser && isTerminalProtocolReply(data);
    if (!channelTerminalWritable(sessionId) && !(autoReply && channelUi.store.get(sessionId)?.phase === 'handing-off')) return;
    if (autoReply) { ipcRenderer.send('terminal-input', { sessionId, data, protocolReply: true }); return; }
    if (!isTerminalProtocolReply(data)) {
      if (data) clearSessionWaitingState(sessionId);
      trackPtyPromptInput(sessionId, data);
      decisionTerminalLines(sessionId, data);
    }
    ipcRenderer.send('terminal-input', { sessionId, data });
  });
  terminal.onBinary((data) => {
    if (!channelTerminalWritable(sessionId)) return;
    ipcRenderer.send('terminal-input', { sessionId, data });
  });

  // Claude Code emits an OSC set-title escape sequence once near the start of a
  // conversation with an AI-generated short summary (e.g. "Greeting in Chinese").
  // xterm fires onTitleChange for it. We capture that as the session title
  // unless the user already renamed in Hub (userRenamed wins). Only for Claude
  // kinds — PowerShell emits title sequences on every prompt, which we don't want.
  // Migration-only DeepSeek sessions still run on Claude CLI. New DeepSeek
  // sessions use Codex and are titled by Hub's transcript-based auto-title path.
  const session = sessions.get(sessionId);
  const isClaudeKind = isClaudeRuntimeSession(session);
  if (isClaudeKind) {
    terminal.onTitleChange((newTitle) => {
      const s = sessions.get(sessionId);
      if (!s) return;
      if (s.userRenamed || s.autoTitleGenerated) return; // user's Hub rename / Hub auto-title is authoritative
      // 交给 Hub 自己的自动起名（2026-10-08 公司实测录屏）。
      if (String(s.kind || '').startsWith('codeagent')) return;
      // slot 化（2026-05-03 maintainer）：AI 群聊 sub session title 永久绑定 slot 名
      //   （Pikachu/Charmander/Squirtle），不接受 OSC 自动覆盖。
      //   主桌单 session（meetingId === null）仍走 OSC 自动命名（Claude 给的简短摘要）。
      if (s.meetingId) return;
      const clean = String(newTitle || '').trim();
      if (!shouldAcceptExternalSessionTitle(s, clean)) return;
      // 2026-05-24 maintainer：DeepSeek 中文自动命名启用时，OSC 是抢跑赛道（PTY 同步、~ms 内到达），
      //   会先于 DeepSeek HTTP（~数百 ms—秒）落地 s.title，导致 auto-title-manager 的
      //   isGenericAutoSessionTitle 检查失败、DeepSeek 中文结果被丢弃 → 用户全英文。
      //   解决：DeepSeek 启用时 OSC 仅记影子字段不动 s.title；让 DeepSeek 独占主标题。
      //   DeepSeek API 失败时 auto-title-manager 自己有 fallbackSessionTitleFromPrompt 兜底（中文）。
      if (_deepseekAutoTitleEnabled && s.kind === 'deepseek') {
        s.claudeAutoTitle = clean;
        return;
      }
      if (clean === s.title) return;
      s.title = clean;
      s.claudeAutoTitle = clean;
      // Persist server-side so reloads / session-updated echoes stay consistent.
      ipcRenderer.invoke('rename-session', { sessionId, title: clean, userRenamed: false });
    });
  }

  // Intercept Ctrl/Cmd+V ourselves (both text and image) — Electron's Chromium
  // doesn't fire paste events on xterm's helper textarea for real keystrokes.
  terminal.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    if (['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
      markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId), {
        detachFromBottom: e.key === 'PageUp' || e.key === 'Home',
        attachToBottom: e.key === 'End',
      });
    }

    // --- Word-like selection editing on the input line ---
    if (terminal.hasSelection()) {
      const inputSel = getInputLineSelection(terminal);
      if (inputSel && inputSel.text.length > 0) {
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          deleteInputSelection(terminal, sessionId);
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'x' || e.key === 'X')) {
          e.preventDefault();
          void clipboardController.copyText(inputSel.text,{source:'terminal-cut'}).then(result=>{
            if (result.ok && getInputLineSelection(terminal)?.text === inputSel.text) deleteInputSelection(terminal, sessionId);
          });
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'v' || e.key === 'V')) {
          e.preventDefault();
          handlePasteForSession(sessionId,{beforePaste:()=>deleteInputSelection(terminal,sessionId)});
          return false;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          deleteInputSelection(terminal, sessionId, e.key);
          return false;
        }
      }
    }

    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey) return true;

    // Ctrl+Up / Ctrl+Down — jump between user prompts
    if (!e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const c = terminalCache.get(sessionId);
      if (!c || !c._minimap) return true;
      if (isCodexOwnedTranscript(sessions.get(sessionId), terminal)) return true;
      const moved = e.key === 'ArrowUp' ? c._minimap.navPrev() : c._minimap.navNext();
      if (moved) {
        e.preventDefault();
        return false;
      }
      return true;
    }

    // Ctrl+V — paste (text or image)
    if (!e.shiftKey && (e.key === 'v' || e.key === 'V')) {
      e.preventDefault();
      handlePasteForSession(sessionId);
      return false;
    }
    // Ctrl+Shift+C — always copy selection (VSCode/Windows Terminal style)
    if (e.shiftKey && (e.key === 'C' || e.key === 'c')) {
      if (terminal.hasSelection()) {
        void clipboardController.copyText(terminal.getSelection(), { source: 'terminal' });
        e.preventDefault();
        return false;
      }
      return true;
    }
    // Ctrl+C — copy if there's a selection, else interrupt the current turn.
    // macOS 的 ⌘C 只在有选中时复制；没选中时什么都不做，不能像 Ctrl+C 那样中断
    // 正在跑的会话。Ctrl+C 保留终端惯例（SIGINT / 停止）。
    if (!e.shiftKey && (e.key === 'c' || e.key === 'C')) {
      if (terminal.hasSelection()) {
        void clipboardController.copyText(terminal.getSelection(), { source: 'terminal' });
        e.preventDefault();
        return false;
      }
      if (IS_DARWIN && e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        return false;
      }
      // Native Claude has no PTY to send \x03 down: terminal.onData returns
      // early for this backend, so before this branch the key was swallowed in
      // the renderer and Ctrl+C did nothing at all -- no interrupt, no error.
      // Route it to the same control the ■ button uses. Codex native already
      // does the equivalent inside its own session (codex-native-session.js).
      if (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json') {
        e.preventDefault();
        void interruptNativeClaudeSession(sessionId);
        return false;
      }
      return true; // PTY sessions: xterm still sends it as SIGINT.
    }
    return true;
  });

  const container = document.createElement('div');
  container.style.cssText = 'width:100%;height:100%;display:none';

  const routeCodexTranscriptWheel = require('./codex-transcript-wheel').createCodexTranscriptWheelRouter({
    terminal,
    ownsTranscript: () => isCodexOwnedTranscript(sessions.get(sessionId), terminal),
    WheelEvent: window.WheelEvent,
  });
  require('./codex-transcript-touch').attachCodexTranscriptTouch({
    container, terminal,
    ownsTranscript: () => isCodexOwnedTranscript(sessions.get(sessionId), terminal),
    WheelEvent: window.WheelEvent,
  });
  terminal.attachCustomWheelEventHandler((event) => {
    if (routeCodexTranscriptWheel(event)) return false;
    if (!terminalShowsNativeLog(sessionId) || event.ctrlKey || event.metaKey) return true;
    const viewport = terminal._core?.viewport;
    if (!viewport?.getLinesScrolled) return true;
    // Native backends display a plain output log. Scroll its logical buffer
    // directly: xterm's deferred DOM scroll event can be swallowed by a
    // concurrent replay/viewport sync and leave the reader pinned at the end.
    const lines = viewport.getLinesScrolled(event);
    if (!lines) return true;
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId), { detachFromBottom: lines < 0 });
    terminal.scrollLines(lines);
    event.preventDefault();
    return false;
  });

  // Drag-and-drop: dropping a file/folder into the terminal inserts its path(s).
  container.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  container.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    // Electron 32+ 已经没有 File.path，统一走 droppedFilePath（webUtils）。
    const paths = files.map(droppedFilePath).filter(Boolean);
    if (!paths.length) return;
    // Windows 用双引号交给 cmd/PowerShell；macOS/Linux 用单引号，避免 $、空格、
    // 反引号被 shell 展开。文件是 Finder / 资源管理器直接拖进来的绝对路径。
    const quoted = paths.map(p => {
      if (IS_DARWIN) return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
      return /\s/.test(p) ? `"${p}"` : p;
    }).join(' ');
    terminal.paste(quoted);
  });

  // Ctrl+wheel zoom — passive so xterm's own wheel-scroll stays on the
  // compositor thread. Chromium still lets us observe the event; we just
  // can't preventDefault. The browser's page-zoom on Ctrl+wheel is already
  // disabled globally in Electron for non-text areas.
  container.addEventListener('wheel', (e) => {
    if (window.__scrollDebug && window.__scrollDebug.isOn()) {
      window.__scrollDebug.log('wheel:before', { deltaY: e.deltaY, mode: e.deltaMode, ctrl: !!e.ctrlKey, ...window.__scrollDebug.snap(terminal, sessionId) });
      requestAnimationFrame(() => {
        window.__scrollDebug.log('wheel:after-raf', window.__scrollDebug.snap(terminal, sessionId));
      });
    }
    if (!e.ctrlKey && !e.metaKey) {
      const c = terminalCache.get(sessionId);
      markCodexUserScrollIntent(sessionId, c, { detachFromBottom: e.deltaY < 0 });
      updateCodexFollowBottomFromUserScroll(sessionId, c);
      return;
    }
    const delta = e.deltaY < 0 ? 1 : -1;
    setTerminalFontSize(currentTerminalFontSize + delta);
  }, { passive: true });

  container.addEventListener('pointerdown', () => {
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId));
  }, { passive: true });

  container.addEventListener('mousedown', () => {
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId));
  }, { passive: true });

  container.addEventListener('touchstart', () => {
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId));
  }, { passive: true });

  // Click-to-position: clicking on the cursor's row sends arrow-key
  // sequences so the PTY moves the cursor to the clicked column.
  // We track where we last sent the cursor so rapid successive clicks
  // don't misfire when the PTY is still redrawing the input line
  // (cursorX briefly passes through 0 during redraws).
  let sentCursorCol = null;
  let sentCursorTimer = null;

  container.addEventListener('click', (e) => {
    if (terminal.hasSelection()) return;
    const coords = getTerminalCoords(terminal, container, e);
    if (!coords) return;

    const buf = terminal.buffer.active;
    const cursorAbsRow = buf.baseY + buf.cursorY;
    if (coords.row !== cursorAbsRow) return;

    const cursorCol = sentCursorCol ?? buf.cursorX;
    const diff = coords.col - cursorCol;
    if (diff === 0) { sentCursorCol = null; return; }

    sentCursorCol = coords.col;
    clearTimeout(sentCursorTimer);
    sentCursorTimer = setTimeout(() => { sentCursorCol = null; }, 300);

    const arrow = diff > 0 ? '\x1b[C' : '\x1b[D';
    const seq = arrow.repeat(Math.abs(diff));
    ipcRenderer.send('terminal-input', { sessionId, data: seq });
  });

  // Right-click: preserve the exact selection for copy; preview trims its own path.
  container.addEventListener('contextmenu', (e) => {
    const sel = terminal.getSelection();
    if (!sel.trim()) return;
    e.preventDefault();
    openTerminalContextMenu(sel, e.clientX, e.clientY);
  });

  const cached = {
    terminal, fitAddon, searchAddon, container, opened: false,
    // 换主题时按会话种类重选终端配色（见 theme-controller.resolveXtermOptions）。
    kind: sessions.get(sessionId)?.kind || '',
    _codexFollowBottom: true,
    _hydrated: false,
    _hydrating: false,
    _hydratedSeq: 0,
    _pendingOutput: [],
    _pendingOutputBytes: 0,
    _localPathLinkProvider: localPathLinkProvider,
    _deferredResizeSig: null,
    _needsPtyRedraw: false,
  };
  terminalCache.set(sessionId, cached);
  return cached;
}

// ── T6 冷杉 v2 · 统一工具栏 ────────────────────────────────────────────────
// 原生标题栏隐掉之后，#app-toolbar 就是窗口最顶上那 44px：它既是标题栏
// （可拖动、双击最大化），也是 T2 那条舞台头部的常驻版。舞台从此没有头部，
// 终端直接顶到卡片顶边。
//
// 进展 / 群聊的切换分散在 shell-controller、study.js、progress-view.js、xresearch.js、
// meeting-room.js 好几处。逐个插一行刷新调用，只要将来有人新增一个视图忘了插，
// 工具栏就会停在上一个会话上 —— 那种 bug 不会有人报，只会让人觉得界面「有点不对」。
// 所以这里只认一件事实：现在屏幕上哪块主面板是可见的。
const toolbarCrumbEl = document.getElementById('toolbar-crumb');
const toolbarActionsEl = document.getElementById('toolbar-actions');
require('./toolbar-more').initToolbarMore({
  document,
  zoom: delta => applyZoom(delta === 0 ? 0 : currentZoom + delta),
  // 回迁自 AI HUB-H（11-06）：「⋯」菜单里导出这段对话为 Markdown。
  exportConversation: {
    available: () => !currentAppToolbarView() && !!activeSessionId && sessions.has(activeSessionId),
    run: () => require('./session-export').createSessionExporter({
      invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
      getSession: id => sessions.get(id), toast: showToast,
    }).run(activeSessionId),
  },
});
const backstageButton = document.getElementById('btn-backstage');
const channelUi = require('./channel-ui').createChannelUi({ document, ipcRenderer,
  getSession: id => sessions.get(id),
  getActiveSessionId: () => activeSessionId,
  getOverlay: () => document.getElementById('msg-overlay'),
  terminalSize: sessionId => channelTerminalSize(sessionId),
  showToast: (message, level) => showToast(message, level),
  // W-B：排队气泡「撤回」成功——气泡去掉，原文在输入历史里（按 ↑ 找回）。
  onWithdrawn: (_sessionId, card) => { card?.remove?.(); showToast('已撤回，这句没有发出；按 ↑ 可找回原文', 'info'); },
  // 「没确认送到」卡点「不发，放回输入框」：原文放回这个会话的输入框（已有字就接在后面），改了再发。
  onRestoreDraft: (sessionId, text, id) => restoreUnsentComposerText(sessionId, null, text, `undelivered:${id}`),
  onChange: sessionId => {
    const session = sessions.get(sessionId);
    if (session) terminalCache.get(sessionId)?._codexBackstage?.setChannel(channelBackstageModel(session));
    syncChannelTerminalStdin(sessionId);
    noteChannelSwitch(sessionId);
    // 延后交接真正完成：翻到登记的视图（只翻当前看着的会话）。
    const deferredView = deferredTakeoverViews.onState(sessionId, channelUi.store.get(sessionId));
    if (deferredView && sessionId === activeSessionId && currentView !== deferredView) applyViewMode(deferredView);
    if (sessionId === activeSessionId) { scheduleFloatingBarState(); syncBackstageButton(); }
    sessionListRenderer.queueRadarRefresh(sessionId);
  },
});
function channelBackstageModel(session) {
  const ch = channelUi.statusFor(session);
  return { ...ch, pending: !!ch.takeoverTo && channelUi.isTakeoverBusy(session.id, ch.takeoverTo) };
}
function channelActionTarget(button) { return button?.dataset.to || 'pty-now'; }
// U09：起终端时用渲染端最后一次 fit 的尺寸，终端一出来就是对的宽高。
function channelTerminalSize(sessionId) {
  const terminal = terminalCache.get(sessionId)?.terminal;
  return terminal && terminal.cols > 0 && terminal.rows > 0 ? { cols: terminal.cols, rows: terminal.rows } : {};
}
// 接管 / 交回结构化：接管后留在后台看真实终端；交回后切回卡片视图。
// 去终端也一样（P1-2）：回合进行中会被登记延后（deferred），这时提前翻进后台页就看不到流式回复、也打不了字；
// 所以先留在卡片页（状态行有「正在交接 · 约 N 秒」/延后提示），主进程确认真的换过去了再翻页。
const deferredTakeoverViews = require('./channel-deferred-view').createDeferredViewTracker();
function channelTakeover(sessionId, to) {
  // 取消延后：之前登记的「切好后翻页」作废。
  if (/^cancel/.test(to)) deferredTakeoverViews.clear(sessionId);
  return channelUi.takeover(sessionId, to, channelTerminalSize(sessionId)).then(result => {
    // 延后交接：登记目标视图，等 channel-state 报告真的换过去再自动翻页（复审 P1-1）。
    if (result?.ok !== false && result?.deferred && !/^cancel|^send-now/.test(to)) {
      deferredTakeoverViews.note(sessionId, /^structured/.test(to) ? 'structured' : 'pty', channelUi.store.get(sessionId));
    }
    const landed = result?.ok !== false && !result?.deferred && activeSessionId === sessionId;
    // 交回结构化：只有真的交回了（不是登记延后）才切回卡片视图。
    if (/^structured/.test(to)) { if (landed && currentView === 'pty') applyViewMode('card'); }
    else if (!/^cancel|^send-now/.test(to) && landed && currentView !== 'pty') applyViewMode('pty');
    if (result?.deferred && !/^structured/.test(to) && activeSessionId === sessionId) showToast('本轮回复还在进行，结束后自动切到终端；先留在卡片页看回复', 'info');
    return result;
  });
}
const _channelStateFetched = new Set();
// 终端键盘放不放行（m19 #399 / 评审 P0-1）：写入方是终端（接管 pty、Codex 挂接 pty-attached）时一律放行；
function channelTerminalWritable(sessionId) {
  const session = sessions.get(sessionId);
  const channel = channelUi.statusFor(session).channel;
  // m19 #856 / 负责人 #874：交接中、或刚接管到终端还在送排队的话（分块粘贴 + 回车）时暂停按键，
  // 否则手打的字会插进正在粘贴的那句中间，两句拼成一句。送完（outboxPending 归零）自动恢复。
  const st = channelUi.store.get(sessionId);
  if (st && st.phase === 'handing-off') return false;
  if (channel === 'pty' && st && st.outboxPending > 0) return false;
  if (channel === 'pty' || channel === 'pty-attached') return true;
  if (channel === 'structured') return false;
  return session?.runtimeBackend !== 'claude-stream-json';
}
// 终端里显示的是原生记录（只读日志）还是真实 TUI：结构化会话被接管到终端（pty / pty-attached）后就是真实 TUI，
// 滚轮、Esc 交回焦点都按真实终端处理（评审 P0-1 连带 :1905、:6047）。
function terminalShowsNativeLog(sessionId) {
  const session = sessions.get(sessionId);
  const channel = channelUi.statusFor(session).channel;
  if (channel === 'pty' || channel === 'pty-attached') return false;
  return isNativeAgent(session);
}
function syncChannelTerminalStdin(sessionId) {
  const terminal = terminalCache.get(sessionId)?.terminal;
  if (!terminal) return;
  const session = sessions.get(sessionId);
  const channel = channelUi.statusFor(session).channel;
  const disable = channel ? !channelTerminalWritable(sessionId) : isNativeAgent(session);
  if (terminal.options.disableStdin !== disable) terminal.options.disableStdin = disable;
}
// 终端里说的话才能回到卡片；卡片不在前台时记下，回到卡片视图再补。
const _channelLastActive = new Map();
const _channelFullRefreshPending = new Set();
function noteChannelSwitch(sessionId) {
  const state = channelUi.store.get(sessionId);
  if (!state || state.phase !== 'active' || !state.channel) return;
  const kind = state.channel === 'structured' ? 'structured' : 'pty';
  const before = _channelLastActive.get(sessionId);
  _channelLastActive.set(sessionId, kind);
  if (!before || before === kind) return;
  (globalThis.__hubChannelSwitchAt ||= new Map()).set(String(sessionId), Date.now());
  _channelFullRefreshPending.add(sessionId);
  const secondary = sessionSplit?.secondary?.();
  if (secondary?.sessionId === sessionId) secondary.refreshFull?.();
  flushChannelFullRefresh();
}
function flushChannelFullRefresh() {
  const sid = activeSessionId;
  if (!sid || !_channelFullRefreshPending.has(sid) || currentView !== 'card' || document.hidden) return;
  _channelFullRefreshPending.delete(sid);
  void loadSessionHistoryToOverlay(sid, { incremental: true, reason: 'channel-switch' })
    .catch(error => console.warn('[channel] 通道切换后整页刷新失败：', error));
}
const backstageMenu = require('./backstage-menu').createBackstageMenu({ document,
  isSplit: () => !!sessionSplit?.isBackstage(),
  onSingle: () => { sessionSplit?.leaveBackstage(); syncBackstageButton(); },
  onSplit: async () => { await sessionSplit.showBackstage(); syncBackstageButton(); noteBackstageOpen(activeSessionId); },
  onError: error => require('./ui-feedback').showHubAlert(error.message),
  // U1：真实终端入口只在「⋯」菜单（结构化会话）；后台按钮本身只是视图开关。
  terminalItems: () => require('./channel-status').realTerminalMenuItems(channelUi.statusFor(sessions.get(activeSessionId))),
  onTerminal: to => openRealTerminalFromMenu(activeSessionId, to),
});
// turn-live-status.js 由 u-02 交付；本分支单独跑时模块还不在，返回 null 照旧显示原状态行。
let _turnLiveStatusModule;
function composerLiveFor(session, channel, now = Date.now()) {
  if (_turnLiveStatusModule === undefined) {
    try { _turnLiveStatusModule = require('./turn-live-status.js'); } catch { _turnLiveStatusModule = null; }
  }
  if (!_turnLiveStatusModule?.composerLiveStatus || !session) return null;
  if (channel?.channel && (channel.channel !== 'structured' || channel.busy || channel.tone === 'warn')) return null;
  const runtime = session.nativeRuntime;
  let turn = null;
  if (session.id === activeSessionId && runtime?.turnId && window._sessionTurns) {
    for (const t of window._sessionTurns.values()) if (t?.role === 'assistant' && (t.userMessageId === runtime.turnId || t.providerTurnId === runtime.turnId)) turn = t;
  }
  try {
    return _turnLiveStatusModule.composerLiveStatus(session, { activeTool: channelUi.store.get(session.id)?.activeTool || null, turn, now });
  } catch (error) { console.warn('[composer-live] 实况计算失败：', error.message); return null; }
}

// W-A：结构化会话的斜杠命令分流与补全清单。Claude 以 init 帧的 slash_commands 为准（nativeRuntime.capabilities.commands），
// Antigravity 以引擎声明的命令为准（acpCommands）；Codex 由 Hub 原生命令表与引擎自己判断。
function slashFamilyOf(session) {
  if (session?.runtimeBackend === 'claude-stream-json') return 'claude';
  if (session?.runtimeBackend === 'codex-app-server') return 'codex';
  // agy 走 agy-acp；千问 / 智谱 / DeepSeek 等走 acp，文案按各自的名字（Claude 审查 P2）
  if (session?.runtimeBackend === 'agy-acp') return 'agy';
  if (session?.runtimeBackend === 'acp') return 'acp';
  return null;
}
function slashEngineCommands(session) {
  const family = slashFamilyOf(session);
  if (family === 'claude') return session?.nativeRuntime?.capabilities?.commands || [];
  if (family === 'agy' || family === 'acp') return session?.acpCommands || [];
  return [];
}
function slashRouteFor(session, text) {
  const family = slashFamilyOf(session);
  if (!family) return null;
  const engineCommands = slashEngineCommands(session);
  return require('../core/slash-command-route').routeSlash({ kind: family, text, engineCommands,
    engineKnown: family !== 'codex' && engineCommands.length > 0 });
}
function slashFamilyLabel(session) {
  const family = slashFamilyOf(session);
  if (family === 'acp') { try { return require('../core/ai-kinds').getKindLabel(session.kind) || '这个引擎'; } catch { return '这个引擎'; } }
  return { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' }[family] || '这个引擎';
}

// 「⋯ → 在真实终端打开」：走现有的接管 / 冷接 / 热接链路（不删），回合进行中由主进程登记为本轮结束后打开。
async function openRealTerminalFromMenu(sessionId, to) {
  if (!sessionId) return null;
  if (to === 'cancel') {
    const result = await channelUi.takeover(sessionId, 'cancel');
    if (result?.ok !== false) showToast('已取消：本轮结束后不再打开真实终端', 'info');
    syncBackstageButton();
    return result;
  }
  const result = await channelTakeover(sessionId, to);
  if (result?.deferred) showToast('这一轮答完后在真实终端打开；不想等可在「⋯」里选「立即在真实终端打开」或取消', 'info');
  syncBackstageButton();
  return result;
}
// 只在「看着的会话 / 看没看真实终端」变化时上报；只切视图从不收终端、不打断回合。
let _channelViewReported = { sessionId: null, viewing: false };
function realTerminalShown(sessionId) {
  if (!sessionId || sessionId !== activeSessionId || currentView !== 'pty' || sessionSplit?.isSecondaryFocused?.()) return false;
  const channel = channelUi.store.get(sessionId)?.channel;
  return channel === 'pty' || channel === 'pty-attached';
}
function reportChannelView() {
  const sessionId = activeSessionId || null;
  const viewing = realTerminalShown(sessionId);
  const last = _channelViewReported;
  if (last.sessionId === sessionId && last.viewing === viewing) return;
  _channelViewReported = { sessionId, viewing };
  const send = (id, v) => { if (id && channelUi.store.get(id)?.channel) void ipcRenderer.invoke('channel:view', { sessionId: id, viewing: v }).catch(() => {}); };
  if (last.sessionId && last.sessionId !== sessionId && last.viewing) send(last.sessionId, false);
  send(sessionId, viewing);
}
// W-B → W-A（m25）：打开真实终端并把 text 送进终端（text 为空只打开）。回合进行中主进程自动等本轮结束再开，
// 这期间画面停在后台、状态行显示进度；失败只在会话不存在 / 打不开 / 等超过 10 分钟时。
async function openTerminalAndType(sessionId, text = '', { show = true } = {}) {
  if (!sessionId) return { ok: false, error: 'no-session', message: '没有指定会话' };
  const switched = show && activeSessionId === sessionId && currentView !== 'pty';
  if (switched) applyViewMode('pty');
  const st = channelUi.store.get(sessionId);
  if (show && st?.channel === 'structured' && channelUi.statusFor(sessions.get(sessionId)).working) {
    showToast('这一轮答完后在真实终端打开并输入，不用等着', 'info');
  }
  try {
    const result = await ipcRenderer.invoke('channel:open-terminal-and-type', { sessionId, text: String(text || ''), ...channelTerminalSize(sessionId) });
    // W-A：破坏性命令被主进程拦下（没打开、没写入）：退回卡片视图，原样说明。
    if (result?.blocked) {
      if (switched && activeSessionId === sessionId && currentView === 'pty') applyViewMode('card');
      showToast(result.message || '这条命令没有执行', 'warning');
    } else if (result?.ok === false) showToast(`真实终端没有打开：${result.message || result.error || '未确认'}`, 'error');
    syncBackstageButton();
    return result || { ok: false, error: 'no-result' };
  } catch (error) {
    showToast(`真实终端没有打开：${error.message || error}`, 'error');
    return { ok: false, error: String(error.message || error), message: String(error.message || error) };
  }
}
window.openTerminalAndType = openTerminalAndType;
const turnSpeedDisplay = require('./turn-speed-display').createTurnSpeedDisplay(document,
  id => sessions.get(id), () => sessionSplit?.focusedId() || activeSessionId);
let sessionImmersive = null;
function activeChannelRuntime() {
  const session = activeSessionId && sessions.get(activeSessionId);
  return session ? deriveSessionRuntimeStatus(session, { isRunning: isSessionCardWorking(session) }) : null;
}
function backstageChannelPlan(sessionId) {
  const session = sessionId ? sessions.get(sessionId) : null;
  if (!session) return { action: 'toggle', title: currentView === 'pty' ? '返回卡片视图' : '查看后台输出', pressed: currentView === 'pty' };
  return require('./channel-status').backstageClickAction(channelUi.statusFor(session), { inBackstage: currentView === 'pty' });
}
function syncBackstageButton(visible = !currentAppToolbarView() && !!activeSessionId) {
  sessionImmersive?.sync(!!getReadingSurface());
  if (!backstageButton) return;
  const mode = sessionSplit?.isSecondaryFocused() ? sessionSplit.secondary().mode() : currentView;
  backstageButton.hidden = !visible;
  const channelPlan = sessionSplit?.isSecondaryFocused() ? null : backstageChannelPlan(activeSessionId);
  backstageButton.setAttribute('aria-pressed', String(channelPlan ? channelPlan.pressed : mode === 'pty'));
  const backstageTip = channelPlan ? channelPlan.title : mode === 'pty' ? '返回卡片视图' : '查看后台输出';
  // 鼠标悬停时 hub-tooltip 已把 title 搬进 data-hub-tip；这时改那里，提示跟着按钮当前行为走。
  if (backstageButton.hasAttribute('data-hub-tip') && !backstageButton.hasAttribute('title')) backstageButton.setAttribute('data-hub-tip', backstageTip);
  else backstageButton.title = backstageTip;
  backstageButton.dataset.channelAction = channelPlan && channelPlan.action !== 'toggle' ? channelPlan.action : '';
  // U1：结构化会话在后台时按钮写「卡片」，在真实终端里写「回到卡片」；纯终端会话保持「后台」。
  const backstageLabel = backstageButton.querySelector('span');
  const wantLabel = (channelPlan && channelPlan.label) || '后台';
  if (backstageLabel && backstageLabel.textContent !== wantLabel) backstageLabel.textContent = wantLabel;
  // 第 2 层：90 秒没有真实输出时后台按钮带小圆点；已经在看后台或有新输出就去掉。
  const channelDot = visible && mode !== 'pty' && !!activeSessionId
    && channelUi.statusFor(sessions.get(activeSessionId), { runtime: activeChannelRuntime() }).backstageDot;
  backstageButton.classList.toggle('has-channel-dot', channelDot);
  backstageMenu.sync(visible);
  turnSpeedDisplay.paint(visible);
  reportChannelView();
}

const appToolbarEl = document.getElementById('app-toolbar');

// 面板 → 视图名。预览面板之类的附属层不参与，只看主区那几块。
const APP_TOOLBAR_VIEWS = [
  { id: 'progress-panel', label: '进展' },
  { id: 'writing-panel', label: '写作' },
  { id: 'rules-panel', label: '规则' },
  { id: 'meeting-room-panel', label: '群聊' },
];

const STRIKE_PANEL_IDS = [];
function getReadingSurface() {
  // Detached full-page tabs are above the session stage. Keep their mounted
  // controls and content instead of copying them into a fullscreen shell.
  for (const id of [...STRIKE_PANEL_IDS, 'team-page', 'cloud-page', 'assistant-page', 'wireless-page', 'squad-link-page', 'account-page', 'hub-workspace', 'memo-panel', ...APP_TOOLBAR_VIEWS.map(v => v.id)]) {
    const panel = document.getElementById(id);
    if (panelIsVisible(panel)) return panel;
  }
  return sessionSplit?.isSecondaryFocused() ? document.querySelector('.split-secondary') : terminalPanelEl;
}
function getReadingIdentity() {
  const surface = getReadingSurface();
  return surface === terminalPanelEl || surface?.classList.contains('split-secondary')
    ? getFocusedSessionId() || 'home' : surface?.id;
}

// 面板是否在屏幕上：hidden / display:none 直接判否，其余按实际排版判断
// （study / ran 的骨架是脚本自建的空 div）。面板和上层元素的属性都没变时沿用
// 上次结论，切换会话时不再反复强制重算样式。函数声明保留提升，启动早期也能调用。
function panelIsVisible(el) {
  panelIsVisible.check ||= require('./panel-visibility').createPanelVisibility({ win: window });
  return panelIsVisible.check(el);
}

// 非会话视图：面包屑只写视图名，动作区整块收起来 —— 文件 / 记忆 / ⋯ / 关闭会话
// 这四个动作全都是对「某一个会话」做的，主页上没有会话可做。
function paintAppToolbarForView(label) {
  // 助理页刚打开、前台会话还没就位时中间是主页（home-active）：这时顶栏按「主页」画，但不能把助理页收掉
  // （全新 Hub 第一次点「助理」就是这样，2026-11-13 返工实测）。离开助理页由导航栏点击负责。
  if (label !== '助理' && !(label === '主页' && document.body.classList.contains('assistant-page-open'))) window.__assistantHide?.();
  if (label !== '云端') window.__cloudHide?.();
  if (label !== '团队') window.__teamHide?.();
  if (label !== 'AI 网页') window.__webSessionHide?.();
  if (label !== '网页圆桌') window.__webRoundtableHide?.();
  if (label !== '个人') window.__profileHide?.();
  if (label !== '定时') window.__timerHide?.();
  if (!toolbarCrumbEl || !toolbarActionsEl) return;
  toolbarCrumbEl.dataset.mode = 'view';
  toolbarCrumbEl.title = '';
  toolbarActionsEl.replaceChildren();
  toolbarActionsEl.hidden = true;
  syncBackstageButton(false);
  const researchVersion = null;
  const signature = 'view:' + label + (researchVersion ? JSON.stringify(researchVersion) : '');
  if (toolbarCrumbEl.dataset.signature === signature) return;
  toolbarCrumbEl.dataset.signature = signature;
  toolbarCrumbEl.replaceChildren();
  const name = document.createElement('span');
  name.className = 'crumb-view-name';
  name.textContent = label;
  toolbarCrumbEl.appendChild(name);
  if (researchVersion) {
    const version = document.createElement('button');
    version.type = 'button';
    version.className = 'cx-ui-version';
    version.textContent = researchVersion.loaded ? 'UI ' + researchVersion.loaded : '版本待确认';
    if (researchVersion.available && researchVersion.available !== researchVersion.loaded) {
      version.textContent += ' · 更新至 ' + researchVersion.available;
    }
    version.addEventListener('click', () => window.__xresearchRefresh?.());
    toolbarCrumbEl.appendChild(version);
  }
}

// 会话视图。下面这一整段就是 T2 的舞台头部原样搬上来的：面包屑三段 + 状态点、
// ⋯ 溢出菜单、文件 / 记忆 / ⋯ / 关闭四个动作。改的只是「填进哪两个常驻节点」。
function paintSessionToolbarCrumb(crumb, sessionId, session, sameSession) {
  const activeRename = sameSession ? crumb.querySelector(':scope > .terminal-title-input') : null;
  crumb.dataset.mode = 'session';
  crumb.title = session.cwd || '';
  if (activeRename) {
    const existingWs = crumb.querySelector(':scope > .crumb-workspace');
    if (existingWs) paintCrumbWorkspace(existingWs, session);
    const existingDot = crumb.querySelector(':scope > .terminal-crumb-dot');
    if (existingDot) paintTerminalRuntimeStatus(existingDot, session);
    paintCrumbBridge(sessionId);
    return;
  }
  crumb.replaceChildren();

  const workspaceBtn = document.createElement('button');
  workspaceBtn.type = 'button';
  workspaceBtn.className = 'crumb-workspace';
  paintCrumbWorkspace(workspaceBtn, session);

  const crumbSep = document.createElement('span');
  crumbSep.className = 'crumb-sep';
  crumbSep.textContent = '›';
  crumbSep.setAttribute('aria-hidden', 'true');

  const titleSpan = document.createElement('span');
  titleSpan.className = 'terminal-title';
  titleSpan.textContent = session.title;
  // title 属性刻意留空：HTML tooltip 会往上找祖先，空着才轮得到 .terminal-crumb
  // 那条「完整 cwd」。重命名这件事改用 aria-label + hover 虚下划线表达。
  const titleReadOnly = session.readOnly;
  titleSpan.setAttribute('aria-label', titleReadOnly ? '同步查看会话' : `${session.title} · 点击重命名`);
  if (titleReadOnly) titleSpan.classList.add('is-readonly');
  if (!titleReadOnly) titleSpan.addEventListener('click', () => startRename(sessionId, titleSpan));

  // 状态点：runtime truth 的四色（绿 / 琥珀 / 红 / 灰），title 给 runtimeLabel。
  const statusDot = document.createElement('span');
  statusDot.className = 'terminal-crumb-dot';
  statusDot.setAttribute('role', 'status');
  statusDot.setAttribute('aria-live', 'polite');
  statusDot.setAttribute('aria-atomic', 'false');
  paintTerminalRuntimeStatus(statusDot, session);

  crumb.append(workspaceBtn, crumbSep, titleSpan, statusDot);
  paintCrumbBridge(sessionId);
}

function paintAppToolbarForSession(sessionId, session, cached) {
  if (!toolbarCrumbEl || !toolbarActionsEl) return;
  syncBackstageButton(true);
  const sameSession = toolbarCrumbEl.dataset.signature === 'session:' + sessionId;
  toolbarCrumbEl.dataset.signature = 'session:' + sessionId;
  // T2 冷杉 v2 · 面包屑：头部只回答「我在哪、看什么、能做什么」。
  // 工作区 › 会话标题 + 6px 状态点，整条 hover 给完整 cwd。
  const crumb = toolbarCrumbEl;
  paintSessionToolbarCrumb(crumb, sessionId, session, sameSession);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn-close-session';
  const closeLabel = supportsRecoverableSessionKind(session) ? '关闭并休眠' : '关闭';
  closeBtn.title = `${closeLabel}（Ctrl+W）`;
  closeBtn.setAttribute('aria-label', closeLabel);
  closeBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>';
  closeBtn.addEventListener('click', () => { void closeSessionAsSleep(sessionId); });

  const headerActions = toolbarActionsEl;
  // 「问一下」按钮由 btw-ask-ui 自己维护。回合进行中工具栏会频繁重画，若每次都摘下再挂回，
  // 用户按下与松开鼠标之间按钮被换掉，这一下点击就被吞了（2026-11-07 用户反馈「点了没反应」）。
  const persistent = headerActions.querySelector(':scope > .btw-ask-open');
  // 前台的「当前概览」「⋯」同理常驻（2026-11-25 隔离实测：重画吞掉点击，菜单偶发打不开）；离开前台时由 assistant-panel 摘掉。
  const keep = new Set(headerActions.querySelectorAll(':scope > .btw-ask-open, :scope > .assistant-overview-btn, :scope > .assistant-more'));
  for (const child of [...headerActions.children]) if (!keep.has(child)) child.remove();
  headerActions.hidden = false;

  const filesBtn = document.createElement('button');
  filesBtn.className = 'btn-zoom btn-header-tool btn-file-manager-toggle';
  filesBtn.dataset.root = session.cwd || '';
  filesBtn.disabled = !session.cwd;
  filesBtn.setAttribute('aria-pressed', String(!!(fileManagerPanel && fileManagerPanel.isOpenFor(session.cwd))));
  filesBtn.setAttribute('aria-label', '打开当前工作目录的文件管理');
  filesBtn.title = session.cwd ? `文件管理 · ${session.cwd}` : '当前会话没有工作目录';
  // 图标按钮：文字标签 T2 去掉（面包屑已经把「在哪」说清楚了），只留 28px 图标。
  filesBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.4A1.4 1.4 0 0 1 3.2 3h3l1.3 1.4h5.3a1.4 1.4 0 0 1 1.4 1.4v6a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4Z"/><path d="M5 7.2h6M5 9.5h4"/></svg>';
  filesBtn.addEventListener('click', () => openSessionFilePanel(session));

  if (persistent) persistent.before(filesBtn, closeBtn); else headerActions.append(filesBtn, closeBtn);
  window.__assistantSync?.(session);
  dockSessionControls(sessionId);
}

function shortModelLabel(label) {
  const raw = String(label || '').trim();
  const m = /^claude[-\s]+([a-z]+)[-\s]+(\d+)(?:[-.](\d+))?(?:[-\s].*)?$/i.exec(raw);
  if (m && !/^\d{6,}$/.test(m[3] || '')) return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase() + ' ' + m[2] + (m[3] ? '.' + m[3] : '');
  return raw.replace(/^claude\s+/i, '');
}
// 生成速度挪到输入框上方状态行的最右边。这几个按钮全局各只有一个，切会话时搬到当前会话的输入框里，行为不变。
const composerSessionActions = document.createElement('div');
composerSessionActions.className = 'composer-session-actions';
// 在输入框工具行「后台」后面补一个「文件」，点开这个会话的工作目录（各后端都用会话自己的 cwd，群聊成员即群聊工作目录）。
// 带 btn-file-manager-toggle 类和 data-root，文件管理开着这个目录时按钮自动显示按下态（file-manager-panel 的 syncToggleButtons）。
const composerFilesBtn = document.createElement('button');
composerFilesBtn.type = 'button';
composerFilesBtn.className = 'btn-zoom composer-files-btn btn-file-manager-toggle';
composerFilesBtn.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.4A1.4 1.4 0 0 1 3.2 3h3l1.3 1.4h5.3a1.4 1.4 0 0 1 1.4 1.4v6a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4Z"/></svg>';
function shortWorkspacePath(cwd) {
  const full = String(cwd || '');
  const home = require('os').homedir();
  const tilde = home && full.toLowerCase().startsWith(home.toLowerCase()) ? '~' + full.slice(home.length) : full;
  const sep = require('path').sep;
  const parts = tilde.split(/[\\/]+/).filter(Boolean);
  return parts.length > 3 ? '…' + sep + parts.slice(-2).join(sep) : tilde;
}
function paintComposerFilesBtn(session) {
  const cwd = String(session && session.cwd || '');
  composerFilesBtn.dataset.sessionId = session ? session.id : '';
  composerFilesBtn.dataset.root = cwd;
  composerFilesBtn.disabled = !cwd;
  composerFilesBtn.title = cwd ? `文件：${shortWorkspacePath(cwd)}` : '这个会话没有工作目录';
  composerFilesBtn.setAttribute('aria-label', composerFilesBtn.title);
  const open = !!(cwd && fileManagerPanel && fileManagerPanel.isOpenFor(cwd));
  composerFilesBtn.classList.toggle('active', open);
  composerFilesBtn.setAttribute('aria-pressed', String(open));
}
// 工具行放不下时（如文件管理一开主区变窄），「问一下」「后台」收成只有图标，免得右端的按钮被挤进横向滚动区、压到发送键下面。
// 判断时先摘掉收起态量一次（同一帧内同步量，不会闪），放不下再收起。
function fitComposerSessionActions() {
  const row = composerSessionActions.parentNode;
  if (!row || !row.isConnected) return;
  const was = composerSessionActions.classList.contains('is-compact');
  if (was) composerSessionActions.classList.remove('is-compact');
  const overflow = row.scrollWidth > row.clientWidth + 1;
  if (overflow) {
    composerSessionActions.classList.add('is-compact');
    const ask = composerSessionActions.querySelector('.btw-ask-open');
    if (ask && !ask.title) ask.title = '问一下';
  }
}
// 侧栏开合带过渡动画：动画中途量到的宽度可能偏窄，停下后再量一次，免得一直收着文字、或在用户手底下突然展开。
let composerFitSettle = 0;
const composerRowObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
  fitComposerSessionActions();
  clearTimeout(composerFitSettle);
  composerFitSettle = setTimeout(fitComposerSessionActions, 350);
}) : null;
let composerObservedRow = null;
// 看整条输入框、工具行所在的那一栏和工具行本身：哪一层先变宽变窄不一定，三层都盯着。
function watchComposerRow() {
  const row = composerSessionActions.parentNode;
  const targets = [composerSessionActions.closest('.floating-input-bar'), row && row.parentNode, row].filter(Boolean);
  const key = targets;
  if (!composerRowObserver) { fitComposerSessionActions(); return; }
  if (composerObservedRow && composerObservedRow.length === key.length && composerObservedRow.every((el, i) => el === key[i])) { fitComposerSessionActions(); return; }
  composerRowObserver.disconnect();
  composerObservedRow = key;
  for (const el of key) composerRowObserver.observe(el);
}
// 提示挂在 body 上、按按钮位置浮在它正上方：工具行自己横向可滚、纵向裁切，挂在里面会被裁掉看不见。
function composerFilesHint(text) {
  document.querySelector('.composer-files-hint')?.remove();
  const hint = document.createElement('div');
  hint.className = 'composer-files-hint';
  hint.setAttribute('role', 'status');
  hint.textContent = text;
  const r = composerFilesBtn.getBoundingClientRect();
  hint.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 440))}px`;
  hint.style.top = `${r.top - 6}px`;
  document.body.append(hint);
  setTimeout(() => hint.remove(), 5000);
}
composerFilesBtn.addEventListener('click', () => {
  const session = sessions.get(composerFilesBtn.dataset.sessionId || '');
  const cwd = String(session && session.cwd || '');
  if (!session || !cwd) return;
  let exists = false;
  try { exists = fs.statSync(cwd).isDirectory(); } catch { exists = false; }
  if (!exists) { composerFilesHint(`工作目录不在了：${cwd}（可能已移动或删除）`); return; }
  // 点下去先有可见变化；面板打开或收起后由 syncToggleButtons 落到最终按下态。
  composerFilesBtn.classList.add('is-busy');
  Promise.resolve(openSessionFilePanel(session))
    .catch(error => composerFilesHint(`文件管理打开失败：${String(error && error.message || error)}`))
    .finally(() => { composerFilesBtn.classList.remove('is-busy'); paintComposerFilesBtn(session); });
});
function dockSessionControls(sessionId) {
  const bar = [...document.querySelectorAll('.floating-input-bar')].find(el => el.dataset.sessionId === sessionId);
  const tuning = bar && bar.querySelector('.composer-tuning-controls');
  if (!tuning) return;
  if (composerSessionActions.parentNode !== tuning) tuning.append(composerSessionActions);
  // 记住元素本身：切会话时旧输入框整块被清掉，元素跟着脱离文档，再用 querySelector 就找不到了。
  const controls = [dockedRef('btw', '.btw-ask-open'), dockedRef('concise', '.concise-toggle'),
    dockedRef('backstage', '#backstage-control'), dockedRef('immersive', '#btn-session-immersive'), composerFilesBtn].filter(Boolean);
  paintComposerFilesBtn(sessions.get(sessionId));
  watchComposerRow();
  controls.forEach((el, i) => { if (composerSessionActions.children[i] !== el) composerSessionActions.insertBefore(el, composerSessionActions.children[i] || null); });
  const status = bar.querySelector('.composer-status');
  const speed = dockedRef('speed', '.session-turn-speed');
  if (status && speed && speed.parentNode !== status) status.append(speed);
}
const dockedRefs = new Map();
function dockedRef(key, selector) {
  const found = document.querySelector(selector);
  if (found) dockedRefs.set(key, found);
  return dockedRefs.get(key) || null;
}
// 「问一下」「简洁」各自的模块在离开主页等时机会把按钮重新挂回旧的顶栏动作区（晚一帧），这里看到就再搬回输入框。
if (toolbarActionsEl && typeof MutationObserver === 'function') {
  new MutationObserver(() => {
    if (!toolbarActionsEl.querySelector(':scope > .btw-ask-open, :scope > .concise-toggle')) return;
    const id = sessionSplit?.focusedId() || activeSessionId;
    if (id && !currentAppToolbarView()) dockSessionControls(id);
  }).observe(toolbarActionsEl, { childList: true });
}

function paintCrumbBridge(sessionId) {
  if (!toolbarCrumbEl || toolbarCrumbEl.dataset.signature !== 'session:' + sessionId) return;
  window._bridgeThreads?.ensureHistory?.(sessionId);
  let badge = null;
  try { badge = window._bridgeThreads?.badge(sessionId) || null; } catch { badge = null; }
  let chip = toolbarCrumbEl.querySelector('.crumb-bridge');
  let peer = toolbarCrumbEl.querySelector('.crumb-bridge-peer');
  if (!badge) { chip?.remove(); peer?.remove(); return; }
  if (!chip) {
    chip = document.createElement('button');
    chip.type = 'button';
    chip.addEventListener('click', () => window._bridgeThreads?.openHistory?.(sessionId));
    chip.className = 'bt-badge crumb-bridge';
    toolbarCrumbEl.appendChild(chip);
  }
  chip.dataset.state = badge.state || '';
  chip.dataset.role = badge.role || '';
  chip.textContent = badge.chip;
  const lines = Array.isArray(badge.lines) && badge.lines.length ? '\n' + badge.lines.join('\n') : '';
  chip.title = badge.sub + (badge.pin ? ' · ' + badge.pin : '') + lines + '\n点击查看交互历史';
  chip.setAttribute('aria-label', badge.chip + '，查看交互历史');
  if (!badge.peer) { peer?.remove(); return; }
  if (!peer) {
    peer = document.createElement('span');
    peer.className = 'crumb-bridge-peer';
    chip.after(peer);
  }
  peer.textContent = badge.peer;
  peer.title = (badge.lines || [badge.peer]).join('\n');
}
document.addEventListener('bridge-threads-updated', () => {
  const id = (toolbarCrumbEl?.dataset.signature || '').replace(/^session:/, '');
  if (id && toolbarCrumbEl.dataset.signature.startsWith('session:')) paintCrumbBridge(id);
});

function currentAppToolbarView() {
  if (panelIsVisible(document.getElementById('timer-page'))) return '定时';
    for (const [id, label] of [['web-session-panel', 'AI 网页'], ['web-roundtable-panel', '网页圆桌'], ['team-page', '团队'], ['cloud-page', '云端'], ['assistant-page', '助理'], ['profile-page', '个人'], ['account-page', '账号'], ['hub-workspace', '资源与回顾'], ['memo-panel', '速记']]) {
    // 助理页选中某位助理、右边露出它的会话窗口时，顶栏按会话画（后台、问一下等会话工具才会出现）。
    if (id === 'assistant-page' && document.body.classList.contains('assistant-embed')) continue;
    if (panelIsVisible(document.getElementById(id))) return label;
  }
  for (const view of APP_TOOLBAR_VIEWS) {
    if (panelIsVisible(document.getElementById(view.id))) return view.label;
  }
  if (terminalPanelEl && terminalPanelEl.classList.contains('home-active')) return '主页';
  return null;
}

// 工具栏的唯一入口：先看是不是某个非会话视图，不是才当会话视图画。
require('./assistant-auto-tasks').mountAssistantAutoTasks({ document, window });
document.addEventListener('assistant-embed-change', () => refreshAppToolbar());
function refreshAppToolbar() {
  if (!toolbarCrumbEl) return;
  sessionSplit?.sync();
  const viewLabel = currentAppToolbarView();
  if (viewLabel) { paintAppToolbarForView(viewLabel); return; }
  const focusedId = sessionSplit?.focusedId() || activeSessionId;
  const session = focusedId ? sessions.get(focusedId) : null;
  const cached = focusedId ? terminalCache.get(focusedId) : null;
  // 会话还没建好终端时不硬画一个半成品头部，按主页处理，等 showTerminal 补上。
  if (!session || !cached) { paintAppToolbarForView('主页'); return; }
  paintAppToolbarForSession(focusedId, session, cached);
}

let _appToolbarRefreshRaf = null;
window.addEventListener('xresearch-version-changed', scheduleAppToolbarRefresh);
function scheduleAppToolbarRefresh() {
  if (_appToolbarRefreshRaf) return;
  _appToolbarRefreshRaf = requestAnimationFrame(() => {
    _appToolbarRefreshRaf = null;
    try { refreshAppToolbar(); } catch (error) {
      console.warn('[app-toolbar] refresh failed:', error && error.message);
    }
  });
}

// 面板的 display / class 一变就重算。合并到一帧里：切视图那一瞬间几块面板会
// 连着改好几次属性，不合并等于同一帧内重画七八遍。
if (typeof MutationObserver === 'function') {
  const _appToolbarObserver = new MutationObserver(scheduleAppToolbarRefresh);
  for (const el of [terminalPanelEl, ...APP_TOOLBAR_VIEWS.map(v => document.getElementById(v.id))]) {
    if (el) _appToolbarObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }
  // These tabs mount outside app-body. Watch only their own visibility, never
  // streamed text or every descendant mutation.
  const watchReadingTabs = () => {
    for (const id of [...STRIKE_PANEL_IDS, 'team-page', 'cloud-page', 'assistant-page', 'wireless-page', 'squad-link-page', 'profile-page', 'account-page', 'hub-workspace', 'memo-panel']) {
      const el = document.getElementById(id);
      if (el) _appToolbarObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    }
    const timerEl = document.getElementById('timer-page');
    if (timerEl) _appToolbarObserver.observe(timerEl, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    scheduleAppToolbarRefresh();
  };
  new MutationObserver(watchReadingTabs).observe(document.body, { childList: true });
  watchReadingTabs();
}

// Header logo opens another independent Hub process, like the taskbar task.
const btnNewHub = document.getElementById('btn-new-hub');
btnNewHub.addEventListener('click', async (event) => {
  if (btnNewHub.disabled || event.detail > 1) return;
  btnNewHub.disabled = true;
  btnNewHub.setAttribute('aria-busy', 'true');
  try {
    await ipcRenderer.invoke('hub:new-instance');
  } catch (error) {
    console.error('[hub-instance] launch failed:', error);
    require('./ui-feedback').showHubAlert(`新建 AI Hub 失败：${error.message || error}`);
  } finally {
    btnNewHub.disabled = false;
    btnNewHub.removeAttribute('aria-busy');
  }
});

// 双击工具栏空白处最大化 / 还原。控件上的双击不改变窗口大小。
if (appToolbarEl) {
  appToolbarEl.addEventListener('dblclick', (event) => {
    if (event.target.closest('button, a, input, select, .terminal-crumb, .view-toggle')) return;
    void ipcRenderer.invoke('hub:toggle-maximize').catch(() => {});
  });
}

// 窗口按钮区的底色 / 符号色跟着皮肤走。颜色在这里读**当前皮肤真实算出来的值**
// 再发给主进程，主进程不另存一份调色板 —— 否则加一套皮肤要改两个地方，
// 而那两个地方没有任何机制保证它们一致。
function syncTitleBarOverlayColors() {
  try {
    const probe = getComputedStyle(document.documentElement);
    const pick = (...names) => {
      for (const name of names) {
        const value = String(probe.getPropertyValue(name) || '').trim();
        if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return value;
      }
      return '';
    };
    ipcRenderer.send('hub:titlebar-overlay', {
      color: pick('--surface-raised', '--bg-secondary'),
      symbolColor: pick('--fg-muted', '--text-secondary'),
    });
  } catch (error) {
    console.warn('[app-toolbar] titlebar overlay sync failed:', error && error.message);
  }
}

if (typeof MutationObserver === 'function') {
  // theme-controller.js 只负责把 data-theme 写到 <html> 上（本轮不能改它），
  // 所以这里盯那个属性，而不是去它内部挂回调。
  new MutationObserver(syncTitleBarOverlayColors)
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

// 原生标题栏逃生口：渲染进程开着 nodeIntegration，直接读同一个 env 就够了，
// 不必为一个布尔值再走一趟 IPC。
if (process && process.env && process.env.CLAUDE_HUB_NATIVE_TITLEBAR === '1') {
  appContainerEl.classList.add('native-titlebar');
}

// 最大化状态由主进程给（渲染层自己量不准：窗口比屏幕大出的那一圈在页面坐标里
// 是看不见的）。补偿量落在 CSS 变量上，量出来不需要补时它就是 0。
ipcRenderer.on('hub:window-state', (_event, state) => {
  const maximized = !!(state && state.maximized);
  appContainerEl.classList.toggle('window-maximized', maximized);
  const versionEl = document.getElementById('hub-version');
  versionEl.textContent = state?.version ? 'v' + state.version : '';
  versionEl.title = Number.isInteger(state?.pid) ? 'PID ' + state.pid : '';
});
ipcRenderer.on('codex-focus-session', (_event, payload = {}) => {
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
  if (sessionId && sessions.has(sessionId)) void selectSession(sessionId, { forceScrollBottom:true });
});

// 系统窗口按钮到底占多宽，Windows 自己最清楚：WCO 报得出就用真值，
// 用户改过系统缩放或将来按钮数量变了都不用回来改常量。
// 但只认「像那么回事」的数：CDP 改过设备尺寸时窗口坐标和页面坐标不是一回事，
// 算出来会是 376 这种离谱值 —— 宁可用回默认的 138px，也不要一条测出来的布局
// 和用户看到的不是同一个。
function syncWindowControlsWidth() {
  const wco = typeof navigator !== 'undefined' ? navigator.windowControlsOverlay : null;
  if (!wco || !wco.visible || typeof wco.getTitlebarAreaRect !== 'function') return;
  const rect = wco.getTitlebarAreaRect();
  const width = Math.round(window.innerWidth - rect.width - rect.x);
  if (!Number.isFinite(width) || width < 100 || width > 220) return;
  appContainerEl.style.setProperty('--app-window-controls-w', `${width}px`);
}
if (typeof navigator !== 'undefined' && navigator.windowControlsOverlay
    && typeof navigator.windowControlsOverlay.addEventListener === 'function') {
  navigator.windowControlsOverlay.addEventListener('geometrychange', syncWindowControlsWidth);
}
syncWindowControlsWidth();
// 右边的会话名正好从主区左边缘开始（参照公司版标题栏方案 B）。只观察这两栏，不观察标题栏自身，免得互相触发。
if (typeof ResizeObserver === 'function') {
  const toolbar = document.getElementById('app-toolbar');
  const syncMainLeft = () => {
    const side = document.getElementById('session-sidebar'), rail = document.getElementById('scene-rail');
    const sideRect = side && side.offsetParent ? side.getBoundingClientRect() : null;
    const railRect = rail && rail.offsetParent ? rail.getBoundingClientRect() : null;
    const edge = sideRect && sideRect.width ? sideRect.right : railRect ? railRect.right : 0;
    // 从品牌区自己的左边起算（标题栏有左内边距），品牌区右缘正好落在会话栏右缘。
    const left = Math.max(0, Math.round(edge - (document.getElementById('hub-identity')?.getBoundingClientRect().left || 0)));
    if (toolbar) toolbar.style.setProperty('--hub-main-left', left + 'px');
  };
  const ro = new ResizeObserver(syncMainLeft);
  for (const id of ['session-sidebar', 'scene-rail']) { const el = document.getElementById(id); if (el) ro.observe(el); }
  syncMainLeft();
}
syncTitleBarOverlayColors();
scheduleAppToolbarRefresh();

function showTerminal(sessionId, opts = { focus: true }) {
  for (const [sid, entry] of terminalCache) if (sid !== sessionId && !sessionSplit?.isVisible(sid)) entry._codexBackstage?.setVisible(false);
  suspendInactiveTerminalRenderers(sessionId);

  const session = sessions.get(sessionId);
  if (!session) return;
  const existingInput = terminalPanelEl.querySelector('.floating-input-bar');
  if (opts.reuseCardHistory && !opts.mountTarget && currentView === 'card'
      && existingInput?.dataset.sessionId === sessionId && cardHistoryViews.ready(session)) {
    if (opts.forceScrollBottom) { cardFollowScroll.openLatest(); continueLandingWithOlderCards(sessionId, document.getElementById('msg-overlay')); }
    if (opts.focus) existingInput.querySelector('.floating-input-box')?.focus();
    return;
  }

  const cached = getOrCreateTerminal(sessionId);
  const mountTarget = opts && opts.mountTarget ? opts.mountTarget : terminalPanelEl;
  const embedded = mountTarget !== terminalPanelEl;
  if (embedded) { cached._codexBackstage?.setVisible(false);cached._backstageReadable=false; }
  if (cached._ptyPresentation) { cached._ptyPresentation.dispose(); cached._ptyPresentation = null; }
  if (!embedded) terminalPanelEl.classList.remove('home-active');
  if (!embedded) cardFollowScroll.activate(sessionId, { force: !!opts.forceScrollBottom });
  // Save the outgoing cards before rebuilding the composer. Keeping thousands
  // of old Markdown nodes attached makes every chrome measurement lay out the
  // old conversation again. The history cache retains their DOM/disclosures;
  // the normal history load restores the selected view after chrome is ready.
  if (!embedded && !cardHistoryViews.ready(session)) cardHistoryViews.suspend();

  // Preserve spec 1/2 elements that live inside #terminal-panel (view-toggle, msg-overlay)
  // before innerHTML clear obliterates them; re-attach after.
  if (embedded) mountTarget.replaceChildren();
  else preserveAndClearTerminalPanel();

  // T6：舞台不再自己画头部 —— 面包屑和四个动作都在窗口顶部那条常驻工具栏上。
  if (!embedded) paintAppToolbarForSession(sessionId, session, cached);

  if (embedded) {
    const metricsOverlay = document.createElement('div');
    metricsOverlay.className = 'terminal-metrics';
    renderMetricsRow(metricsOverlay, session);
    mountTarget.append(metricsOverlay);
  }

  const termContainer = document.createElement('div');
  termContainer.className = 'terminal-container';
  termContainer.addEventListener('click', () => cached.terminal.focus());

  mountTarget.append(termContainer);
  if (!embedded && fileManagerPanel) {
    void fileManagerPanel.syncContext({ cwd: session.cwd, label: session.workspaceLabel, sessionStartedAt: Number(session.spawnedAt) || 0 });
  }
  if (!embedded) emptyStateEl.style.display = 'none';

  if (!termContainer.contains(cached.container)) {
    termContainer.appendChild(cached.container);
  }
  cached.container.style.display = 'block';

  if (!cached.opened) {
    cached.terminal.open(cached.container);
    cached.opened = true;
    installHiddenRenderGuard(cached.terminal);
    installSharedWidthCache(cached.terminal);
    setupImageHover(cached.terminal, cached.container);
    void hydrateTerminalFromSnapshot(sessionId, cached);
  }
  // Card navigation does not display xterm. Recreating its Canvas/WebGL
  // surface here costs a frame and can stall Windows compositor commits.
  if (embedded || !primaryTerminalDormant()) loadGpuRenderer(cached);
  else unloadGpuRenderer(cached);
  // Behind the opaque cards a visible xterm still paints with its DOM fallback
  // renderer and measures every new glyph: on 2026-10-08 one click on a
  // CJK-heavy Claude session froze the window for 993 ms in xterm _measure.
  // Hide it exactly like inactive terminals; it keeps parsing output into its
  // buffer, and applyViewMode('pty') shows it and runs the visible recovery.
  // It is opened (and measured) above while still displayed.
  if (!embedded) setCardHiddenTerminal(cached, primaryTerminalDormant());
  // 9 月做法下终端常驻卡片后面：卡片视图里暂停它的绘制，进后台时补画（renderer/xterm-card-pause.js）。
  if (!embedded && BACKSTAGE_KEEPS_TERMINAL) setBehindCardsPaused(cached.terminal, currentView === 'card');
  if (isCodexKind(session.kind) && !isNativeAgent(session)) {
    cached._codexAnswerAccent ||= require('./codex-answer-accent').mountCodexAnswerAccent(cached.terminal, document);
    cached._codexAnswerAccent.refresh();
  }
  setupCodexViewportScrollTracker(sessionId, cached);

  if (!embedded) {
    cached._ptyPresentation = mountTerminalPresentation({
      document, host: termContainer, cached, native: isNativeAgent(session), readOnly: session.readOnly,
      openingBanner: require('../core/native-ui-labels').nativeOpeningBanner(session),
      engine: require('../core/native-ui-labels').nativeUiLabel(session),
      focusComposer: () => mountTarget.querySelector('.floating-input-box')?.focus(),
    });
    if ((isNativeSession(session) && ['codex','codex-resume'].includes(session.kind)) || session.runtimeBackend === 'claude-stream-json'
      || require('./runtime-backend').isAcpFamily(session)
      || session.channelPrimary === 'structured') {
      cached._codexBackstage ||= createCodexBackstage({ document, ipcRenderer, sessionId,
        getSession:() => sessions.get(sessionId),
        onTakeover:to => { void channelTakeover(sessionId, to); },
        renderProse:text => DOMPurify.sanitize(marked.parse(text, {async:false}), {FORBID_TAGS:['img','video','audio','iframe']}),
        onModeChange:mode => { cached._backstageReadable=mode!=='legacy';if(cached._backstageReadable || primaryTerminalDormant())unloadGpuRenderer(cached);else loadGpuRenderer(cached); },
        focusComposer:() => mountTarget.querySelector('.floating-input-box')?.focus(),
        // U1 方案 E：后台底部输入框——回车走卡片输入框同一发送路径，Esc 走同一个停止按钮，「回到卡片」只切视图。
        onSend:(text, report) => { const bar = mountTarget.querySelector('.floating-input-bar'); return typeof bar?._sendText === 'function' ? bar._sendText(text, report) : false; },
        onInterrupt:() => { const stop = mountTarget.querySelector('.floating-input-stop'); if (stop && stop.classList.contains('visible') && !stop.disabled) { stop.click(); return true; } return false; },
        // 审查 P2-3：后台顶栏也有同一个「⋯」（真实终端 / 取消延后 / 强制打开），与输入框旁的「⋯」同一份条目、同一个入口。
        terminalItems:() => require('./channel-status').realTerminalMenuItems(channelUi.statusFor(sessions.get(sessionId))),
        onTerminal:to => openRealTerminalFromMenu(sessionId, to),
        onBackToCard:() => { if (activeSessionId === sessionId && currentView === 'pty') { applyViewMode('card'); syncBackstageButton(); } } });
      cached._codexBackstage.mount(termContainer);
      cached._codexBackstage.setChannel(channelBackstageModel(session));
      cached._codexBackstage.setVisible(currentView === 'pty', {force:!!opts.forceScrollBottom});
    }
  }

  requestAnimationFrame(() => {
    // Card navigation must not fit/redraw an invisible CLI, or resize a
    // session which a later click has already unmounted. Entering backstage
    // runs scheduleVisibleTerminalRecovery with the final visible geometry.
    if (!termContainer.isConnected || (!embedded && (activeSessionId !== sessionId || primaryTerminalDormant()))) return;
    const dbg = window.__scrollDebug;
    if (dbg && dbg.isOn()) dbg.log('show:raf-enter', { focus: opts.focus, ...dbg.snap(cached.terminal, sessionId) });
    const forcePtyResize = cached._hydrated && cached._needsPtyRedraw;
    fitAndResizeTerminal(sessionId, cached, { force: true, forcePtyResize });
    if (forcePtyResize) cached._needsPtyRedraw = false;
    refreshTerminalRendererSurface(cached);
    if (dbg && dbg.isOn()) dbg.log('show:after-fit', dbg.snap(cached.terminal, sessionId));
    const nativeKind = isNativeAgent(session) || isCodexKind(session.kind);
    const pinOnShow = !!opts.forceScrollBottom || (!nativeKind && !!opts.focus);
    if (pinOnShow || opts.focus) {
      if (opts.forceScrollBottom) cached._codexFollowBottom = true;
      if (pinOnShow) cached.terminal.scrollToBottom();
      if (dbg && dbg.isOn()) dbg.log('show:after-stb', dbg.snap(cached.terminal, sessionId));
      // A delayed layout frame must not take focus from a card selection or
      // its composer after the user has switched away from the PTY surface.
      if (opts.focus && (embedded || currentView === 'pty')) cached.terminal.focus();
      const vp = cached.container.querySelector('.xterm-viewport');
      if (pinOnShow && vp) vp.scrollTop = vp.scrollHeight;
      if (dbg && dbg.isOn()) dbg.log('show:after-vp1', dbg.snap(cached.terminal, sessionId));

      // Ask xterm's Viewport to sync its inner .xterm-scroll-area height with
      // the buffer length. Without this, a session that grew while display:none
      // can have a stale (short) scrollHeight, causing wheel to max out before
      // the real buffer tail. The instance lives at `_core.viewport` in xterm
      // 5.5 (the previous attempt used `_viewport` which doesn't exist).
      // Do NOT manually set .xterm-scroll-area's height — _charSizeService.height
      // is character height, not line height (line-height multiplier missing),
      // so manual recomputation undershoots and breaks scrollHeight further.
      try {
        // 走 syncViewportNow：终端还没收到「已可见」通知时，隐藏终端的滚动区守卫也不拦这一次（2026-12-03）。
        require('./xterm-hidden-render-guard.js').syncViewportNow(cached.terminal);
      } catch {}
      if (dbg && dbg.isOn()) dbg.log('show:after-refresh', dbg.snap(cached.terminal, sessionId));
      requestAnimationFrame(() => {
        if (pinOnShow && vp) vp.scrollTop = vp.scrollHeight;
        // Re-pin xterm's logical viewport too (scrollToBottom may have been
        // a no-op the first time when scrollArea was still stale).
        if (pinOnShow) {
          try { cached.terminal.scrollToBottom(); } catch {}
        }
        if (dbg && dbg.isOn()) dbg.log('show:raf2-final', dbg.snap(cached.terminal, sessionId));
      });
    }
  });
  scheduleVisibleTerminalRecovery(sessionId, cached, {
    pinBottom: !!opts.forceScrollBottom,
  });

  if (cached._ro) cached._ro.disconnect();
  if (cached._resizeHandler) window.removeEventListener('resize', cached._resizeHandler);
  const handleResize = () => {
    // Guard: ResizeObserver/resize can fire while the terminal's parent panel
    // is display:none (e.g. another workspace panel is active). Fitting against a zero-width
    // container collapses xterm to the minimum 1 col and the canvas stays
    // squeezed even after the panel re-opens.
    scheduleFitAndResizeTerminal(sessionId, cached);
  };
  cached._resizeHandler = handleResize;
  window.addEventListener('resize', handleResize);
  cached._ro = new ResizeObserver(handleResize);
  cached._ro.observe(cached.container);

  // Previous minimap (from a prior showTerminal call on any session) gets
  // disposed so xterm onScroll/onRender listeners don't pile up. The new
  // minimap's DOM was already removed when terminalPanelEl.innerHTML cleared.
  if (cached._minimap) { try { cached._minimap.dispose(); } catch {} cached._minimap = null; }
  if (cached._navButtons) { try { cached._navButtons.dispose(); } catch {} cached._navButtons = null; }
  cached._minimap = mountMinimap(sessionId, termContainer, cached.terminal);
  cached._navButtons = mountPromptNavButtons(sessionId, termContainer, cached._minimap);
  if (cached._floatingInput) { try { cached._floatingInput.dispose(); } catch {} cached._floatingInput = null; }
  cached._floatingInput = session.readOnly
    ? null
    : mountFloatingInput(sessionId, termContainer, cached.terminal);
  updateFloatingBarState();

  // === Spec 2 · S7: 切换 session 时加载真实历史卡片 ===
  if (!embedded && currentView === 'card') {
    // loadSessionHistoryToOverlay handles its own clear + Map.clear + placeholder
    // for empty/error/non-Claude cases. Don't pre-clear here.
    if (!cardHistoryViews.ready(session)) _cardHistoryHydratedSid = null;
    if (typeof loadSessionHistoryToOverlay === 'function'
        && (!opts.reuseCardHistory || !cardHistoryViews.ready(session))) {
      // 卡片视图切换 session 时也跳到最新对话，与上方 PTY 的 pinOnShow focus 兜底对称：
      // 切到不同 session 时靠 opts.focus；重复点击当前侧栏项时靠显式 forceScrollBottom。
      // view 切换（PTY↔卡片）走 applyViewMode 不经此处、不传 forceScrollBottom，保持阅读位置不受影响。
      // 唤醒即可读：唤醒完成换成活会话时，保留唤醒期间排队的气泡。
      (opts.keepOptimistic ? loadSessionHistoryToOverlay(sessionId, { forceScrollBottom: !!opts.forceScrollBottom, keepOptimistic: true })
        : loadSessionHistoryToOverlay(sessionId, { forceScrollBottom: !!opts.forceScrollBottom })).catch(err => {
        console.warn('[showTerminal] loadSessionHistoryToOverlay failed:', err);
      });
    }
  } else if (!embedded) {
    // PTY view: just clear msg-overlay (don't load cards user can't see)
    const overlay = document.getElementById('msg-overlay');
    if (overlay) {
      cardHistoryViews.suspend();
      overlay.innerHTML = '';
      if (window._sessionTurns) window._sessionTurns.clear();
    }
    _cardHistoryHydratedSid = null;
  }
  // Spec 3 · W15：切 session 时清旧 indicator + 按新 active session 状态重建
  if (typeof _updateStreamingIndicator === 'function') {
    _updateStreamingIndicator(sessionId);
  }
}

// 生命周期、输入、工具调用与 transcript 仍由 Hub 原生 SessionManager 管理。
const _xresearchRequestedSessionViews = new Map();
window.__xresearchSessionBridge = {
  async open(sessionId, view = 'card', preparedSession = null) {
    const requestedView = view === 'pty' ? 'pty' : 'card';
    _xresearchRequestedSessionViews.set(sessionId, requestedView);
    setTimeout(() => {
      if (_xresearchRequestedSessionViews.get(sessionId) === requestedView) {
        _xresearchRequestedSessionViews.delete(sessionId);
      }
    }, 5000);
    let session = sessions.get(sessionId);
    // Agent League ensures the live process in main before opening a surface.
    // The IPC reply and session-created push are independent messages, so the
    // local Map can briefly retain the old dormant shell. Adopt the authoritative
    // reply immediately and never race into a second generic dormant resume/picker.
    if (preparedSession && preparedSession.id === sessionId && preparedSession.status !== 'dormant') {
      const previous = session || {};
      sessions.set(sessionId, {
        ...previous,
        ...preparedSession,
        pinned: previous.pinned || preparedSession.pinned || false,
        bottomed: !(previous.pinned || preparedSession.pinned)
          && !!(previous.bottomed || preparedSession.bottomed),
        unreadCount: previous.unreadCount || 0,
        suspendedAt: null,
        suspendReason: null,
      });
      session = sessions.get(sessionId);
      scheduleSessionListRender();
    }
    if (!session) {
      _xresearchRequestedSessionViews.delete(sessionId);
      return { ok: false, error: 'session-missing' };
    }
    if (session.status === 'dormant') {
      await resumeDormantSession(sessionId, { forceScrollBottom: true });
      session = sessions.get(sessionId) || session;
    }
    await selectSession(sessionId, { forceScrollBottom: true });
    applyViewMode(requestedView);
    return { ok: true, session: sessions.get(sessionId) || session, view: requestedView };
  },
  async mount(sessionId, hostEl) {
    if (!hostEl) return { ok: false, error: 'host-missing' };
    const session = sessions.get(sessionId);
    if (!session) return { ok: false, error: 'session-missing' };
    activeMeetingId = null;
    activeSessionId = sessionId;
    clearSessionAttention(session, { clearUnread: true });
    ipcRenderer.send('focus-session', { sessionId });
    hostEl.classList.add('terminal-panel', 'cx-native-terminal-mounted');
    showTerminal(sessionId, { focus: false, forceScrollBottom: true, mountTarget: hostEl });
    renderSessionList();
    return { ok: true, session };
  },
  clear(hostEl) {
    if (!hostEl) return;
    hostEl.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'cx-terminal-empty';
    empty.textContent = '选择已有 Session，或发起任务后在这里查看原生 CLI。';
    hostEl.appendChild(empty);
  },
  list() {
    return Array.from(sessions.values()).filter((row) => row && ['xresearch-research', 'agent-league', 'agent-league-virtual'].includes(row.purpose));
  },
  get(sessionId) {
    return sessions.get(sessionId) || null;
  },
};

const { createTerminalMinimapFactory } = require('./terminal-minimap.js');
const terminalMinimapFactory = createTerminalMinimapFactory({
  document,
  getTerminalCache: (sessionId) => terminalCache.get(sessionId),
  ownsTranscript: (sessionId, terminal) => isCodexOwnedTranscript(sessions.get(sessionId), terminal),
  navigateTranscript: (sessionId, terminal, direction) => navigateCodexTranscript(sessions.get(sessionId), terminal, direction),
});
const { mountMinimap, mountPromptNavButtons } = terminalMinimapFactory;
const { createTurnCardRenderer } = require('./turn-card-renderer.js');
function syncTurnPresentationToSession(sessionId, presentation, turn) {
  turnSpeedDisplay.observe(sessionId, turn);
  const session = sessions.get(sessionId);
  if (!session || !presentation || !turn || turn.role !== 'assistant') return;
  if (isNativeSession(session)) {
    if (!sessionRuntimeIsActive(session)) { session.currentCardActivity=null; return; }
    if (!turn.id?.includes(':'+session.nativeRuntime?.turnId+':')) return;
  }
  if (session.runtimeBackend === 'claude-stream-json') {
    if (!sessionRuntimeIsActive(session)) { session.currentCardActivity=null; return; }
    const runtime = session.nativeRuntime || {};
    if (turn.userMessageId !== runtime.userMessageId
        && !(runtime.backgroundActivities || []).some(activity => activity.id === turn.userMessageId)) return;
  }
  const current = presentation.currentActivity;
  const activities = Array.isArray(presentation.activities) ? presentation.activities : [];
  const lastActivity = activities.length ? activities[activities.length - 1] : null;
  let adoptedLiveActivities = false;
  if (!session.livePresentationCardId && Array.isArray(session.liveToolActivities) && session.liveToolActivities.length
      && sessionRuntimeIsActive(session)
      && !(presentation.delivery && presentation.delivery.complete)) {
    session.livePresentationCardId = turn.id || null;
    adoptedLiveActivities = !!session.livePresentationCardId;
  }
  if (current) {
    session.currentCardActivity = {
      turnId: turn.id || null,
      activityId: current.id || null,
      status: current.status,
      label: [current.title, current.detail].filter(Boolean).join('：'),
      observedAt: Date.now(),
    };
  } else if (presentation.delivery && presentation.delivery.complete) {
    const runtimeActive = sessionRuntimeIsActive(session);
    const ownsLivePresentation = !!turn.id && session.livePresentationCardId === turn.id;
    // A full-history refresh also visits old completed turns. Do not let one of
    // those cards erase the in-flight activity that belongs to the new turn.
    if (!runtimeActive || ownsLivePresentation) {
      if (!session.currentCardActivity || !session.currentCardActivity.turnId
          || session.currentCardActivity.turnId === turn.id) session.currentCardActivity = null;
      session.liveToolActivities = [];
      session.livePresentationCardId = null;
    }
  } else if (sessionRuntimeIsActive(session) && lastActivity) {
    session.currentCardActivity = {
      turnId: turn.id || null,
      activityId: lastActivity.id || null,
      status: lastActivity.status,
      label: `刚完成：${[lastActivity.title, lastActivity.detail].filter(Boolean).join('：')}`,
      observedAt: Date.now(),
    };
  }
  if (sessionId !== activeSessionId) return;
  const target = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
  if (target) paintTerminalRuntimeStatus(target, session);
  if (adoptedLiveActivities) queueMicrotask(() => rerenderTurn(turn.id));
}
const { createCardFollowScroll } = require('./card-follow-scroll');
// 卡片刚挂好时目录还没刷新（它等下一帧），所以这里当场现找，不读目录的缓存。设置里关掉后照旧滚到底。
function latestRealQuestionCard() {
  const overlay = document.getElementById('msg-overlay');
  if (!overlay || currentView !== 'card' || !activeSessionId) return null;
  const bridgeMessageKind = () => null;
  const { isTeamMessage, promptNoticeOfTurn } = require('./team-notice-identity');
  const cards = overlay.querySelectorAll(':scope > .turn-card.user');
  for (let i = cards.length - 1; i >= 0; i--) {
    const card = cards[i];
    if (card.dataset.sessionId && card.dataset.sessionId !== String(activeSessionId)) continue;
    const turn = card.dataset.turnId && window._sessionTurns ? window._sessionTurns.get(card.dataset.turnId) : null;
    const text = turn && typeof turn.text === 'string' ? (turn.assistantContext?.userText ?? turn.text)
      : (card.querySelector('.turn-body')?.textContent || '');
    // 与问题目录同一套：斜杠命令、Hub 续跑提示不算「最新提问」（2026-12-03）
    if (!bridgeMessageKind(text) && !isTeamMessage(text) && !/^soft-compact-/.test(card.dataset.submissionId || '')
      && !promptNoticeOfTurn(turn || { role: 'user', text })) return card;
  }
  return null;
}
const cardFollowScroll = createCardFollowScroll({ element: document.getElementById('msg-overlay'), window, document,
  landingTarget: () => { try { return latestRealQuestionCard(); } catch { return null; } },
  landOnOpen: () => document.documentElement.dataset.cardOpenAt !== 'bottom' });
// 最新提问不在首屏已加载的卡片里（回答的进展卡很多）时，再往前加载至多 2 页去找；找不到就照旧停在最新处。
const _landingOlderTries = new Map();
function continueLandingWithOlderCards(sessionId, container) {
  if (sessionId !== activeSessionId || !cardFollowScroll.landingMissing()) { _landingOlderTries.delete(sessionId); return; }
  const tries = _landingOlderTries.get(sessionId) || 0;
  if (!cardHistoryPager.get(sessionId).more || tries >= 2) { _landingOlderTries.delete(sessionId); cardFollowScroll.giveUpLanding(); return; }
  _landingOlderTries.set(sessionId, tries + 1);
  // 本函数常在上一页加载的收尾里被调到，那时翻页器还标着「加载中」：延后执行，
  // 等它复位再翻下一页；到时再确认一次还在等。定位最多等 8 秒，过时自然放弃。
  const go = left => setTimeout(() => {
    if (sessionId !== activeSessionId || !cardFollowScroll.landingMissing()) return;
    if (cardHistoryPager.get(sessionId).busy) { if (left > 0) go(left - 1); return; }
    void cardHistoryPager.more(sessionId, container);
  }, 30);
  go(100);
}
const turnCardRenderer = createTurnCardRenderer({
  document,
  window,
  navigator,
  copyText: (text, options) => clipboardController.copyText(text, options),
  CSS,
  marked,
  DOMPurify,
  formatAbsoluteTime,
  normalizeMarkdownPathBreaks,
  escapeHtml,
  wrapPathLinksInElement: (rootEl, opts) => wrapPathLinksInElement(rootEl, opts),
  getActiveSessionId: () => activeSessionId,
  getSessionContext: (sessionId) => sessions.get(sessionId) || null,
  openAttachment: (target, opts) => openPathInHub(target, opts),
  readToolResult: reference => ipcRenderer.invoke(reference.source==='claude-stream-json'?'claude-native:tool-result':reference.source==='claude-transcript-file'?'claude-transcript:tool-result':reference.source==='codex-app-server'?'codex-native:tool-result':'acp:tool-result', reference),
  readToolInput: reference => reference.source==='claude-stream-json' ? ipcRenderer.invoke('claude-native:tool-input', reference) : null,
  onTurnPresentation: syncTurnPresentationToSession,
  updateStreamingIndicator: (sessionId) => _updateStreamingIndicator(sessionId),
  renderMathInElement: window.renderMathInElement,
  notify: (message, level) => showPreviewNotice(message, level),
});
const {
  renderTurnCard,
  rerenderTurn,
  mountTurnCard,
  mountOptimisticUserCard,
  turnRenderSignature,
  mountSessionTurnCard,
  isCardOverlayAtBottom: _isCardOverlayAtBottom,
} = turnCardRenderer;
// W-C：结构化 Claude 卡片用量行末尾的详细信息按钮（上下文构成 / 启动加载 / 联网 / 文件 / 时间拆分 / 批准记录 / 协作）。
require('./turn-info').install({
  document, window, ipc: ipcRenderer, escapeHtml,
  getSession: id => sessions.get(id) || null,
  getActiveSessionId: () => activeSessionId,
  // 负责人 #1684 ②：按卡片归属取会话与回合，与 getTurnFromCard / getCardSessionId 同一套（群聊成员视图 / 分屏副窗 / 主屏）。
  cardContext: anchor => {
    // 负责人 #1732：按钮自己也带 data-turn-id，必须用 .turn-card 定位卡片（否则把按钮当卡片、拿不到会话号、退回活动会话）。
    const card = anchor?.closest?.('.turn-card') || null;
    const host = card || anchor;
    const memberPanel = host?.closest?.('[data-group-member]');
    const memberView = memberPanel?._memberView;
    const split = host?.closest?.('[data-split-secondary]') ? sessionSplit?.secondary?.() : null;
    // 会话号优先级：群聊成员面板记的成员会话 → 分屏副窗的会话 → 卡片自身记录 → 活动会话。
    const sessionId = memberPanel?.dataset.groupMember || split?.sessionId || (card && card.dataset.sessionId) || activeSessionId;
    const turns = memberView ? memberView.turns : split ? split.turns
      : String(sessionId) === String(activeSessionId) ? window._sessionTurns || null : null;
    return { sessionId, turns };
  },
  // 负责人 #1684 ①：浮层里的文件链接走同一个路径打开入口，相对路径按卡片所属会话的工作目录解析。
  openPath: (filePath, sessionId) => openPathInHub(filePath, { cwd: getSessionCwd(sessionId || activeSessionId), requireExistsForRel: false }),
  selectSession: id => selectSession(id, { forceScrollBottom: true }),
  // 成员状态与侧栏雷达同一口径（session-list-renderer.radarStatusOf）。
  statusOf: id => { try { return sessionListRenderer.radarStatusOf(id); } catch { return null; } },
  getTeam: leadId => {
    const ui = window.__teamUi;
    if (!ui) return { members: [] };
    return { members: ui.membersOf(leadId, sessions, meetings).map(sid => ({ sid, ...(ui.memberInfo(sid) || {}) })) };
  },
  notify: (message, level) => showPreviewNotice(message, level),
});
const sessionWaits = require('./session-waits.js');
sessionWaits.configure({
  getSession: id => sessions.get(id) || null,
  statusOf: id => { try { return sessionListRenderer.radarStatusOf(id); } catch { return null; } },
  teamUi: () => window.__teamUi || null,
});
// 只在当前会话的等待名单（谁、什么阶段、在干什么）真变了才重载卡片（审查 P1：成员流式输出时每条更新都强刷会放大成重载历史）。
let lastActiveWaitSig = null;
function refreshActiveWaitCard() {
  if (!activeSessionId) return;
  const sig = sessionWaits.summarySig(sessions.get(activeSessionId));
  const key = activeSessionId + '|' + sig;
  if (key === lastActiveWaitSig) return;
  lastActiveWaitSig = key;
  requestCardIncrementalRefresh(activeSessionId, { reason: 'waits' });
}
function refreshWaitViews() {
  refreshActiveWaitCard();
  scheduleSessionListRender();
}
ipcRenderer.on('hub-cli:waits', (_e, waits) => { sessionWaits.setHubWaits(waits); refreshWaitViews(); });
ipcRenderer.on('team:changed', () => { Promise.resolve().then(refreshWaitViews); });
ipcRenderer.invoke('hub-cli:waits').then(waits => { sessionWaits.setHubWaits(waits); refreshWaitViews(); }).catch(() => {});
window.addEventListener('hub:session-jump', e => {
  const id = e.detail && e.detail.sessionId;
  if (id && sessions.has(id)) Promise.resolve(selectSession(id, { forceScrollBottom: true })).catch(() => {});
  else if (id) showPreviewNotice('这个会话不在侧栏里（可能已关闭）', 'info');
});
const { formatRecentConversation } = require('./recent-turn-copy.js');
const { createCardMultiSelectController } = require('./card-multi-select.js');
// 微信式多选：卡片头部「多选」按钮进入，逐条勾选后一次性复制。
// 剪贴板走同一个写入方（clipboardController），不碰 navigator.clipboard。
const cardMultiSelectController = createCardMultiSelectController({
  document,
  window,
  navigator,
  copyText: (text, options) => clipboardController.copyText(text, options),
  getActiveSessionId: () => activeSessionId,
  getTurnById: (turnId) => window._sessionTurns && window._sessionTurns.get(turnId),
  extractVisibleCardText,
});
// init 失败（index.html 漂移、操作条节点没了）必须出声：否则圆圈画得出来、
// 点了没反应，用户只会觉得"卡了"。
if (!cardMultiSelectController.init()) {
  console.warn('[card-multi-select] 操作条节点缺失，多选功能未接线');
}
const chatgptBridgeController = createChatgptBridgeController({
  document,
  window,
  ipcRenderer,
  getActiveSessionId: getFocusedSessionId,
  getLatestAssistantText: async () => {
    const sessionId = getFocusedSessionId();
    const overlay = sessionSplit?.isSecondaryFocused() ? sessionSplit.secondary().overlay : document.getElementById('msg-overlay');
    const cards = [...overlay.querySelectorAll(':scope > .turn-card:not(.user)')];
    const card = cards[cards.length - 1];
    const visibleText = card ? extractVisibleCardText(card.querySelector('.turn-body')) : '';
    if (visibleText.trim()) return visibleText;
    if (!sessionId) return '';
    const transcriptText = await ipcRenderer.invoke('get-last-assistant-text', sessionId);
    return typeof transcriptText === 'string' ? transcriptText : '';
  },
});
chatgptBridgeController.init();

async function copyRecentTurnsForSession(sessionId, count = 3) {
  const session = sessions.get(sessionId);
  if (!session) return { text: '', copiedRounds: 0, availableRounds: 0, requestedRounds: count };
  const result = await ipcRenderer.invoke('parse-session-transcript', {
    hubSessionId: sessionId,
    ccSessionId: session.ccSessionId || null,
    transcriptPath: session.transcriptPath || null,
    kind: session.kind || null,
    opts: { limit: 30, fromTail: true },
  });
  const entries = result && Array.isArray(result.turns)
    ? result.turns.map(turn => ({
      role: turn.role,
      text: turn.text,
      kind: turn.kind || session.kind,
      model: turn.model,
    }))
    : [];
  const formatted = formatRecentConversation(entries, count);
  if (!formatted.text) return formatted;
  const copied = await clipboardController.copyText(formatted.text,{source:'recent-conversation',silent:true});
  if (!copied.ok) throw new Error(copied.reason || '复制失败');
  return formatted;
}

function recordSessionArtifacts(session, text, timestamp = Date.now()) {
  if (!session || !text) return false;
  const existing = Array.isArray(session.recentArtifacts) ? session.recentArtifacts.slice(-8) : [];
  const additions = [];
  const normalized = normalizeMarkdownPathBreaks(String(text).slice(-120_000));
  const pathCandidates = collectPathCandidates(normalized, session.cwd || null, { includeDirectories: false }).slice(-24);
  for (const candidate of pathCandidates) {
    if (!candidate || candidate.isUrl || !candidate.openPath) continue;
    try {
      if (!fs.statSync(candidate.openPath).isFile()) continue;
    } catch {
      continue;
    }
    additions.push({ path: candidate.openPath, timestamp: Number(timestamp) || Date.now() });
  }
  if (!additions.length) return false;
  const byPath = new Map();
  for (const artifact of existing.concat(additions)) {
    if (!artifact || !artifact.path) continue;
    let key;
    try { key = path.resolve(artifact.path).toLowerCase(); }
    catch { key = String(artifact.path).toLowerCase(); }
    byPath.set(key, artifact);
  }
  session.recentArtifacts = Array.from(byPath.values())
    .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0))
    .slice(-8);
  return true;
}
// 交接鲁棒化（2026-12-02）：历史区只出一行灰色人话，不出 channel-busy / ACP 超时这类内部原因。
function softHistoryNote(message, hasTurns = false) {
  const raw = String(message || '');
  const connecting = !raw || /channel-busy|交接|切换通道|连接|connect|ACP|超时|timeout|transport|进程|closed|disconnected|持有|绑定|启动|not started|unavailable/i.test(raw);
  if (hasTurns) return connecting ? '正在连接 · 显示的是最近保存的内容' : '显示的是最近保存的内容 · 稍后自动刷新';
  return connecting ? '正在连接，历史稍后自动显示…' : '历史暂时没读到，稍后自动再试';
}
// 最后已知内容显示期间，每 2 秒（逐步放慢到 10 秒）增量再读一次，读到正式历史就停；最多 30 次。
// 返回 false 表示 30 次已用尽（不再自动重读），由调用方显示真实原因 + 「重试」。
function scheduleLastKnownHistoryRetry(sessionId) {
  if (!window._lastKnownHistoryRetry) window._lastKnownHistoryRetry = new Map();
  const map = window._lastKnownHistoryRetry;
  const state = map.get(sessionId) || { attempt: 0, timer: null };
  if (state.attempt >= 30) { map.set(sessionId, state); return false; }
  if (state.timer) return true;
  const delay = Math.min(10000, 2000 + state.attempt * 500);
  state.timer = setTimeout(() => {
    state.timer = null; state.attempt += 1;
    if (sessionId !== activeSessionId || currentView !== 'card') { map.delete(sessionId); return; }
    loadSessionHistoryToOverlay(sessionId, { incremental: true }).catch(() => {});
  }, delay);
  map.set(sessionId, state);
  return true;
}
// 审查建议 5：自动重读用尽后不再说「稍后自动显示」——历史顶部一行写真实原因，旁边「重试」（清零后重读）。不整屏替换。
function showLastKnownExhausted(container, sessionId, reason) {
  let note = container.querySelector(':scope > .card-history-status');
  if (!note) { note = document.createElement('div'); note.className = 'card-history-status card-history-soft'; note.setAttribute('role', 'status'); container.prepend(note); }
  const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重试';
  retry.addEventListener('click', () => {
    clearLastKnownHistoryRetry(sessionId);
    retry.disabled = true;
    loadSessionHistoryToOverlay(sessionId, { incremental: true }).catch(() => {});
  });
  const why = String(reason || '没有连上').replace(/\s+/g, ' ').slice(0, 80);
  note.replaceChildren(document.createTextNode('历史暂时读不到（' + why + '） '), retry);
}
function clearLastKnownHistoryRetry(sessionId) {
  const state = window._lastKnownHistoryRetry?.get(sessionId);
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  window._lastKnownHistoryRetry.delete(sessionId);
}

function scheduleCodexHistoryRetry(sessionId, attempt = 0, opts = {}) {
  if (!sessionId || attempt >= 6) return;
  if (!window._codexHistoryRetryState) window._codexHistoryRetryState = new Map();
  const prev = window._codexHistoryRetryState.get(sessionId);
  if (prev && prev.timer) {
    try { clearTimeout(prev.timer); } catch {}
  }
  const delay = Math.min(1000 + attempt * 500, 3000);
  const timer = setTimeout(() => {
    window._codexHistoryRetryState.delete(sessionId);
    if (sessionId !== activeSessionId || currentView !== 'card') return;
    loadSessionHistoryToOverlay(sessionId, {
      codexRetryAttempt: attempt + 1,
      incremental: opts.incremental === true,
    }).catch(err => {
      console.warn('[codex-history-retry] reload failed:', err);
    });
  }, delay);
  window._codexHistoryRetryState.set(sessionId, { timer, attempt });
}

// === Spec 2 v1.0.0 · S5 loadSessionHistoryToOverlay ===
// Load historical turns for a session and mount them as cards into #msg-overlay.
//
// Used by:
//   - showTerminal (S7) when switching to a Claude/Codex/Kimi session in card view
//   - User explicit "reload history" action (future)
//
// Workflow:
//   1. Resolve container = #msg-overlay; missing → warn + bail
//   2. Clear container + clear _sessionTurns Map (multi-session safety)
//   3. Look up session via existing `sessions` Map (showTerminal pattern, line ~1080)
//   4. unsupported kind (outside Claude/Codex/Kimi families) → friendly placeholder, skip IPC
//   5. invoke('parse-session-transcript', { hubSessionId, ccSessionId, opts })
//   6. Handle result:
//      - turns.length === 0 → placeholder ("会话尚未产生历史" or error text)
//      - turns.length > 0   → loop mountSessionTurnCard, then ONE bottom-scroll
//        (don't autoScroll per mount — would jitter and force N reflows)
//   7. Return { mounted, error }
//
// Boundary notes:
//   * Does NOT touch showTerminal — S7 will integrate
//   * Does NOT register IPC listeners for turn-complete-event — that's S6
//   * Falls back to ipcRenderer.invoke even if `sessions.get` returns null;
//     main.js handler does its own session lookup and returns
//     'transcript not found' for unknown ids — we display that as the error.
// 2026-09-26：全量加载先把卡片挂进离屏 staging（分批让出主线程），最后才整体插入；
// 增量刷新只在页面容器里查重，看不到 staging。PTY 会话一打开，CLI 恢复时的终端输出
// 就会触发增量刷新，把最新一整轮再挂一遍 → 同一批卡两份、结果夹在进展中间。
// 同一会话的增量 / 更早页一律排在进行中的全量之后，与全量互斥。
async function loadSessionHistoryToOverlay(sessionId, opts = {}) {
  if (!window._cardFullLoadBySid) window._cardFullLoadBySid = new Map();
  const fullLoads = window._cardFullLoadBySid;
  if (opts.incremental === true || opts.older) {
    let pending;
    while ((pending = fullLoads.get(sessionId))) await pending.catch(() => {});
  }
  const viewSession = typeof sessions !== 'undefined' && sessions?.get ? sessions.get(sessionId) : null;
  const catchUpGen = !opts.older && typeof isNativeSession === 'function' && isNativeSession(viewSession)
    && sessionId === activeSessionId && currentView === 'card' ? pendingNativeCatchUp().get(sessionId) : 0;
  if ((opts.incremental === true || opts.older) && !catchUpGen) {
    return loadSessionHistoryToOverlayUnserialized(sessionId, opts);
  }
  const finish = res => {
    if (catchUpGen && res && !res.error && !res.pending && pendingNativeCatchUp().get(sessionId) === catchUpGen) {
      pendingNativeCatchUp().delete(sessionId);
    }
    return res;
  };
  const run = loadSessionHistoryToOverlayUnserialized(sessionId, catchUpGen ? { ...opts, parseOpts: { limit: Infinity } } : opts).then(finish);
  fullLoads.set(sessionId, run);
  try { return await run; }
  finally { if (fullLoads.get(sessionId) === run) fullLoads.delete(sessionId); }
}

async function loadSessionHistoryToOverlayUnserialized(sessionId, opts = {}) {
  // Spec 3 · B1 增量 mount：opts.incremental=true 时不清 container/Map，
  // 依赖 mountSessionTurnCard 内的 turnId dedup 自动跳过已 mount 的 turn。
  // 用于 throttle reload（同 sessionId 反复）— 把"全清重建"压成"只 append 新增"。
  // 切 session 时调用方传默认（incremental=false）走全量。
  const forceScrollBottom = opts.forceScrollBottom === true;

  // 1. resolve container
  const container = document.getElementById('msg-overlay');
  if (!container) {
    console.warn('[loadSessionHistoryToOverlay] container not found (msg-overlay missing)');
    return { mounted: 0, error: 'container missing' };
  }
  if (sessionId !== activeSessionId || currentView !== 'card') return {mounted: 0, error: 'stale load'};
  const viewSession = sessions.get(sessionId) || {id: sessionId};
  // keepOptimistic：还没发出的临时气泡原样放回，按「加载期间新挂的卡」保留在最新位置。
  // 先于 activate 采集：换号分叉换了原生 id，activate 会把容器清空或换成缓存（m1 复核 P1）。
  const ownOptimistic = Array.from(container.querySelectorAll(':scope > .turn-card[data-optimistic="true"]'))
    .filter(card => card.dataset.sessionId === String(sessionId));
  const keptOptimistic = opts.keepOptimistic === true ? ownOptimistic : [];
  const view = cardHistoryViews.activate(viewSession);
  // 增量刷新撞上历史身份变化（换号分叉换了原生 id、记录文件换了）：activate 已清空容器，增量只补回最新一轮，
  // 旧卡要等下一次整页重载才回来，待发气泡也没了（2026-12-01 真机：换号时整页空 2–8 s）。改走一次整页重载，待发气泡放回。
  if (opts.incremental === true && !opts.older && view.changed && !view.hydrated) {
    for (const card of ownOptimistic) container.appendChild(card);
    return loadSessionHistoryToOverlay(sessionId, { keepOptimistic: true });
  }
  const incremental = opts.incremental === true || view.hydrated;
  // keepWindow：换源整页重载时沿用用户已经展开的条数，不收回首屏 8 条（c2 审查）。
  const keepWindow = Number(opts.keepWindow) || 0;
  if (view.changed && !view.hydrated && !opts.older && !keepWindow) cardHistoryPager.reset(sessionId);
  const pageState = cardHistoryPager.get(sessionId);
  const paged = !opts.parseOpts || opts.older;
  const pageLimit = opts.older ? Math.max(pageState.limit + cardHistoryPager.PAGE_CARDS, Number(opts.limitTo) || 0)
    : Math.max(cardHistoryPager.INITIAL_CARDS, keepWindow);
  if (view.hydrated) _cardHistoryHydratedSid = sessionId;
  const overlayScrollBeforeLoad = {
    top: container.scrollTop,
    wasAtBottom: forceScrollBottom || _isCardOverlayAtBottom(container),
  };
  // 卡片马上要重新加载：只做标记，等新卡挂好（restore）再定位，不在旧卡上提前定位。
  if (forceScrollBottom) cardFollowScroll.openLatest({ defer: true });
  const followSnapshot = cardFollowScroll.capture();

  // 2. clear container + Map (avoid stale turns from previous session)
  if (!incremental) {
    container.innerHTML = '';
    for (const card of keptOptimistic) container.appendChild(card);
    if (!window._sessionTurns) window._sessionTurns = new Map();
    window._sessionTurns.clear();
    turnCardRenderer.clearTurnRenderSignatures();
  } else if (!window._sessionTurns) {
    window._sessionTurns = new Map();
  }
  // 增量（activate 换上了缓存）：不清容器，被换下的待发气泡放回末尾。
  if (incremental) for (const card of keptOptimistic) if (card.parentNode !== container) container.appendChild(card);

  // helper: render a placeholder line inside the cleared container.
  // Incremental refreshes must never call this: a transient empty/error result
  // is not evidence that already-rendered authoritative turns disappeared.
  const showPlaceholder = (html, { keepOptimistic = false } = {}) => {
    // keepOptimistic：按此刻页面上本会话的待发气泡放回（Claude 补审 P2-3；m2 复核：用此刻而非请求发起时的快照，
    // 等待期间新挂的不丢、已撤回的不复现）。
    const live = keepOptimistic
      ? Array.from(container.querySelectorAll(':scope > .turn-card[data-optimistic="true"]'))
        .filter(card => card.dataset.sessionId === String(sessionId)) : [];
    container.innerHTML =
      '<div class="msg-overlay-placeholder">' + html + '</div>';
    for (const card of live) container.appendChild(card);
  };

  // 3. look up session info — same pattern as showTerminal (line ~1080)
  let session = null;
  try {
    if (typeof sessions !== 'undefined' && sessions && typeof sessions.get === 'function') {
      session = sessions.get(sessionId) || null;
    }
  } catch (err) {
    console.warn('[loadSessionHistoryToOverlay] sessions.get threw:', err);
  }
  const ccSessionId = session ? (session.ccSessionId || null) : null;
  const transcriptPath = session ? (session.transcriptPath || null) : null;
  const kind = session ? (session.kind || null) : null;

  // 4. kind gate — all transcript-backed coding CLIs share the card experience.
  const supportsCardHistory = kind && (isNativeSession(session) || isClaudeFamily(kind) || isTranscriptCliKind(kind));
  if (kind && !supportsCardHistory) {
    showPlaceholder(
      '该会话没有结构化历史 — '
      + '<a href="#" data-action="switch-to-pty">切到 PTY 视图</a>'
    );
    return { mounted: 0, error: null };
  }

  // Full hydration and streaming incremental refreshes are independent lanes.
  // A terminal-data refresh can start while the initial full-history parse is
  // still running. If both lanes share one generation, the cheap limit:1
  // refresh invalidates the authoritative full result and leaves the overlay
  // stuck at "loading" with only the newest assistant card. Keep newest-wins
  // semantics within each lane while preserving the session/view ownership
  // guards shared by both.
  const loadLane = opts.older ? 'older' : incremental ? 'incremental' : 'full';
  const loadSeq = Date.now() + ':' + Math.random().toString(36).slice(2);
  if (!window._cardLoadSeqBySid) window._cardLoadSeqBySid = new Map();
  const previousLoadSeqs = window._cardLoadSeqBySid.get(sessionId);
  const loadSeqs = previousLoadSeqs && typeof previousLoadSeqs === 'object'
    ? { ...previousLoadSeqs }
    : {};
  // 在本次之后开始的全量加载会清空容器、重建权威快照；在它之前发出的增量 /
  // 更早页结果已经过期，再挂就会落在它的 staging 之外，成为重复卡。
  const fullSeqAtStart = loadSeqs.full;
  loadSeqs[loadLane] = loadSeq;
  window._cardLoadSeqBySid.set(sessionId, loadSeqs);
  const isStaleLoad = () => (
    sessionId !== activeSessionId
    || currentView !== 'card'
    || !window._cardLoadSeqBySid.get(sessionId)
    || window._cardLoadSeqBySid.get(sessionId)[loadLane] !== loadSeq
    || (loadLane !== 'full' && window._cardLoadSeqBySid.get(sessionId).full !== fullSeqAtStart)
  );
  if (!incremental) {
    container.innerHTML = require('./card-history-views').loadingMarkup();
    // 读取占位会整体覆盖容器：保留的待发气泡再放回一次，后面按「加载期间新挂的卡」并入（m1/m2 复核 P1）。
    for (const card of keptOptimistic) container.appendChild(card);
  }

  const showRefreshError = message => {
    let status = container.querySelector(':scope > .card-history-status');
    if (!status) {
      status = document.createElement('div'); status.className = 'card-history-status';
      status.setAttribute('role', 'status'); container.appendChild(status);
    }
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重试';
    retry.addEventListener('click', () => {
      if (sessionId !== activeSessionId || currentView !== 'card') return;
      retry.disabled = true;
      loadSessionHistoryToOverlay(sessionId).catch(error => console.warn('[card-history retry]', error));
    });
    status.replaceChildren(document.createTextNode(softHistoryNote(message) + ' '), retry);
  };

  // 手机发过话的会话：先取回 Hub 记下的手机原文，用户卡片才能标「手机」（每个会话只取一次，之后靠推送）。
  // 纯净版不带手机端（main.js 里 registerPhoneIpc 在纯净版剥离段里），这里也一起剥掉，免得每开一个会话都报「没有处理函数」。

  // 5. invoke IPC (let main.js apply default opts: limit:50, fromTail:true)
  const refreshTurnIds=view.changed && view.hydrated && session?.runtimeBackend==='codex-app-server'
    ? [...new Set([...window._sessionTurns.values()].map(turn=>turn.providerTurnId
      || (turn.displayTurnKey?.startsWith(session.codexSid+':')?turn.displayTurnKey.slice((session.codexSid+':').length):null)).filter(Boolean))] : [];
  let result;
  try {
    result = await ipcRenderer.invoke('parse-session-transcript', {
      hubSessionId: sessionId,
      ccSessionId,
      transcriptPath,
      kind,
      opts: paged ? { limit: pageLimit + 1, fromTail: true, includeBranchHistory: true,refreshTurnIds,
        refreshDisplayIds:refreshTurnIds.length?[...window._sessionTurns.keys()]:[] } : opts.parseOpts,
    });
  } catch (err) {
    if (isStaleLoad()) return { mounted: 0, error: 'stale load' };
    const msg = (err && err.message) ? err.message : String(err);
    console.warn('[loadSessionHistoryToOverlay] IPC invoke threw:', err);
    // 交接鲁棒化：不让错误文案顶替历史——显示灰色小字，稍后自动再读一次。
    if (!incremental) {
      showPlaceholder('<span class="card-history-soft">' + escapeHtml(softHistoryNote(msg)) + '</span>', { keepOptimistic: true });
    } else showRefreshError(msg);
    scheduleLastKnownHistoryRetry(sessionId);
    return { mounted: 0, error: msg };
  }
  if (isStaleLoad()) return { mounted: 0, error: 'stale load' };
  container.querySelector(':scope > .card-history-status')?.remove();
  // 交接鲁棒化（2026-12-02）：结构化会话暂时连不上时主进程给的是「最后已知内容」（lastKnown）。
  // 有内容照常显示 + 一行灰色小字；没有内容也不报错、不显示欢迎页，稍后自动再读。
  const lastKnown = !!(result && result.lastKnown);
  const retryExhausted = lastKnown && !scheduleLastKnownHistoryRetry(sessionId);
  if (lastKnown) {
    const lkTurns = Array.isArray(result.turns) ? result.turns.length : 0;
    if (!lkTurns) {
      if (retryExhausted) showLastKnownExhausted(container, sessionId, result.connectionError);
      else if (!incremental && !container.querySelector(':scope > .turn-card')) {
        showPlaceholder('<span class="card-history-soft">' + escapeHtml(softHistoryNote(result.connectionError)) + '</span>', { keepOptimistic: true });
      }
      return { mounted: 0, error: null, pending: true, lastKnown: true };
    }
  } else clearLastKnownHistoryRetry(sessionId);
  // 历史来源族换了（Antigravity 卡片 ↔ 终端交接、连不上时读磁盘）：两套轮次编号不能混挂——增量刷新和翻更早页都一样，
  // 丢掉缓存整页重载一次，沿用用户已展开的条数。常规休眠 / 唤醒主进程已统一读轮次库，不会走到这里。
  if (cardHistoryViews.sourceChanged(sessionId, result, kind) && (incremental || opts.older) && !opts.sourceReload) {
    cardHistoryViews.drop(sessionId);
    return loadSessionHistoryToOverlay(sessionId, { keepOptimistic: true, sourceReload: true, keepWindow: Math.max(pageState.limit, pageLimit) });
  }
  if (result && result.transcriptPath && session && session.transcriptPath !== result.transcriptPath) {
    session.transcriptPath = result.transcriptPath;
    if (typeof schedulePersist === 'function') schedulePersist();
  }
  if (result && typeof result.parseMs === 'number' && result.parseMs > 150) {
    console.warn('[loadSessionHistoryToOverlay] slow parse', {
      sessionId,
      parseMs: result.parseMs,
      transcriptPath: result.transcriptPath || transcriptPath || null,
      incremental,
    });
  }

  let turns = require('./simple-chat-display').displayChatTurns(
    (result && Array.isArray(result.turns)) ? result.turns : []);
  let nextPageState=null;
  if (paged && !result?.error) {
    // A cached session keeps its already-loaded window. The short tail refresh
    // on returning to it cannot decide whether that earlier window has more.
    if (opts.older || !incremental || (view.changed && !view.hydrated)) {
      nextPageState={more:turns.length > pageLimit || (result?.turns?.length || 0) > pageLimit,limit:pageLimit};
    }
    turns = turns.slice(-pageLimit);
  }
  if(result?.refreshedTurns?.length) {
    const refreshed=require('./simple-chat-display').displayChatTurns(result.refreshedTurns);
    const latestIds=new Set(turns.map(turn=>turn.id));
    turns=refreshed.filter(turn=>!latestIds.has(turn.id)).concat(turns);
  }
  const ipcError = (result && result.error) ? result.error : null;
  // A streaming incremental result can land while this full parse is in
  // flight. Those cards are newer than the full snapshot and must survive the
  // authoritative history rebuild even when that snapshot does not contain
  // them yet.
  const concurrentFullCards = !incremental
    ? Array.from(container.querySelectorAll(':scope > .turn-card'))
    : [];
  const removeLoadingPlaceholder = () => {
    const placeholder = container.querySelector(':scope > .msg-overlay-placeholder');
    if (placeholder) placeholder.remove();
  };

  // 6a. error AND no turns → friendly placeholder (don't silent fail)
  if (turns.length === 0 && ipcError) {
    const transcriptPending = /(?:ENOENT|transcript (?:not found|尚未)|rollout (?:not found|尚未))/i.test(String(ipcError))
      && session && sessionRuntimeIsActive(session);
    if (transcriptPending) {
      // A newly-created Claude/Codex session can publish its transcript path
      // before the first JSONL file is physically created. That is a normal
      // startup state, not a user-actionable history failure. Terminal output
      // and finite settle retries will refresh this projection once the file
      // exists; never expose the temporary absolute path as a scary error.
      if (!incremental && concurrentFullCards.length === 0) {
        const label = isCodexKind(kind) ? 'Codex' : /^gemini(?:-resume)?$/.test(kind || '') ? 'Antigravity' : 'Claude';
        showPlaceholder(`${label} 正在准备首个结构化内容…`);
      } else if (!incremental) {
        removeLoadingPlaceholder();
      }
      return { mounted: concurrentFullCards.length, error: null, pending: true };
    }
    // Spec 3 · W11：transcript not found 通常是 session 创建后从未发过消息（无 ccSessionId 写入）。
    // 不是 bug，是 expected。文案明示让 user 不再误以为"卡片视图坏了"。
    let txt;
    if (ipcError === 'transcript not found') {
      const ccSid = ccSessionId || (session && session.ccSessionId);
      txt = ccSid
        ? `会话尚未产生历史（transcript 文件可能已被移走或删除：${ccSid.slice(0, 8)}…）`
        : '此会话从未发送过消息，无对话历史可显示';
    } else if (isCodexKind(kind) && ipcError === 'codex rollout not found') {
      const attempt = Number.isInteger(opts.codexRetryAttempt) ? opts.codexRetryAttempt : 0;
      if (attempt < 6) {
        scheduleCodexHistoryRetry(sessionId, attempt, { incremental });
        txt = '正在绑定 Codex 历史（resume 后通常需要几秒）';
      } else {
        txt = '加载历史失败：Codex rollout 尚未绑定或已被移动';
      }
    } else {
      txt = '加载历史失败：' + ipcError;
    }
    if (!incremental && concurrentFullCards.length === 0) {
      showPlaceholder(
        txt + ' — '
        + '<a href="#" data-action="switch-to-pty">切到 PTY 视图查看终端</a>'
      );
    } else if (!incremental) {
      removeLoadingPlaceholder();
    }
    if (incremental) showRefreshError(ipcError);
    return { mounted: 0, error: ipcError };
  }

  // 6b. no turns, no error → fresh session
  if (turns.length === 0) {
    if (window._codexHistoryRetryState) {
      const st = window._codexHistoryRetryState.get(sessionId);
      if (st && st.timer) { try { clearTimeout(st.timer); } catch {} }
      window._codexHistoryRetryState.delete(sessionId);
    }
    // A successful empty refresh can recover an earlier startup placeholder.
    // Leave an already-rendered welcome and all optimistic/live cards intact.
    if (!incremental || container.querySelector(':scope > .msg-overlay-placeholder:not(.session-welcome)')) {
      if (!container.querySelector(':scope > .turn-card')) {
        container.innerHTML = require('./session-welcome').renderSessionWelcome(session, escapeHtml);
      } else {
        removeLoadingPlaceholder();
      }
    }
    // 空 session 也算 hydrated:已经确认"历史为空",后续 turn-complete 走增量
    // 挂卡 + 250ms 补全 reload 即可,不必再触发全量。否则首条消息发出后,
    // mountOptimisticUserCard 把 placeholder 隐藏,turn-complete 又看到 hydrated=null
    // 反而触发全量 reload → 闪烁。
    if (!incremental) _cardHistoryHydratedSid = sessionId;
    if (!opts.incremental || view.hydrated) cardHistoryViews.markHydrated(sessions.get(sessionId) || viewSession);
    return { mounted: concurrentFullCards.length, error: null };
  }

  if (lastKnown && retryExhausted) showLastKnownExhausted(container, sessionId, result.connectionError);
  else if (lastKnown) {
    let note = container.querySelector(':scope > .card-history-status');
    if (!note) { note = document.createElement('div'); note.className = 'card-history-status card-history-soft'; note.setAttribute('role', 'status'); container.appendChild(note); }
    note.textContent = softHistoryNote(result.connectionError, true);
  }
  // 6c. mount each turn; pass kind through opts so renderTurnCard picks it up.
  if (window._codexHistoryRetryState) {
    const st = window._codexHistoryRetryState.get(sessionId);
    if (st && st.timer) { try { clearTimeout(st.timer); } catch {} }
    window._codexHistoryRetryState.delete(sessionId);
  }
  // Use a default kind 'claude' if session lookup failed but main.js still
  // returned turns — they came from a Claude transcript by definition.
  const mountKind = kind || 'claude';
  const fullTurnIds = !incremental ? new Set(turns.map(turn => turn && turn.id).filter(Boolean)) : null;
  const concurrentExtraCards = !incremental
    ? concurrentFullCards.filter(card => !fullTurnIds.has(card.dataset.turnId))
    : [];
  if (incremental) removeLoadingPlaceholder();
  // 2026-05-06 maintainer scroll-respect-user (Codex 多方审查发现):
  //   incremental=true 路径(streaming partial-update throttle)反复触发本函数,
  //   末尾的 batch scrollIntoView 没 guard → 用户上翻历史时仍被拍回底部。
  //   incremental=false(切 session): line 2179 已清 container.innerHTML='' →
  //     scrollTop=0/scrollHeight=0 → helper 自然返回 true → 初次加载行为不退化。
  //   incremental=true(throttle reload): container 保留旧内容 → 反映用户真实位置。
  const _batchWasAtBottom = forceScrollBottom || (incremental ? _isCardOverlayAtBottom(container) : overlayScrollBeforeLoad.wasAtBottom);
  let mounted = 0;
  let lastCardEl = null;
  let batchStarted = performance.now();
  const turnsBeforeMount = new Map(window._sessionTurns);
  const cardIdsBeforeMount = incremental && !opts.older
    ? new Set(Array.from(container.querySelectorAll(':scope > .turn-card'), card => card.dataset.turnId))
    : null;
  const staging = !incremental || opts.older ? document.createElement('div') : null;
  const mountTurns = turns;
  // 增量刷新里新出现、但比已显示卡片更早的一张（典型：手机发的话——电脑没有占位卡，
  // 实时刷新又只看最后几张），要插在它后面那张已显示卡片之前，不能落到末尾打乱顺序。
  const insertBeforeById = new Map();
  if (incremental && !opts.older) {
    let laterCard = null;
    for (let i = mountTurns.length - 1; i >= 0; i--) {
      const id = mountTurns[i] && mountTurns[i].id;
      if (!id) continue;
      const shown = container.querySelector(`:scope > .turn-card[data-turn-id="${CSS.escape(id)}"]`);
      if (shown) laterCard = shown;
      else if (laterCard) insertBeforeById.set(id, laterCard);
    }
  }
  for (const turn of mountTurns) {
    // Loading older pages must not overwrite a newer streaming card which
    // arrived while the history request was in flight.
    if(opts.older && window._sessionTurns.has(turn.id))continue;
    if (!incremental && window._sessionTurns.has(turn.id)
        && window._sessionTurns.get(turn.id) !== turnsBeforeMount.get(turn.id)) continue;
    const existing = staging && container.querySelector(`:scope > .turn-card[data-turn-id="${CSS.escape(turn.id)}"]`);
    const cardEl = mountSessionTurnCard(sessionId, turn, { kind: mountKind, container: existing ? container : staging || container,
      before: staging ? null : insertBeforeById.get(turn.id) || null });
    if (cardEl) {
      mounted++;
      lastCardEl = cardEl;
    }
    // Yield between complete cards, preserving all Markdown and tool content.
    // Check ownership after every yield so rapid navigation cannot append an
    // old session's remaining cards into the newly selected conversation.
    if (staging && performance.now() - batchStarted >= 12) {
      await new Promise(resolve => {
        let frame;
        const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 40);
        frame = requestAnimationFrame(() => { clearTimeout(timer); setTimeout(resolve, 0); });
      });
      if (isStaleLoad()) return {mounted, error: 'stale load'};
      batchStarted = performance.now();
    }
  }
  if (staging) {
    const fragment = document.createDocumentFragment(); fragment.append(...staging.children);
    container.insertBefore(fragment, container.querySelector(':scope > .turn-card,:scope > .streaming-indicator'));
    removeLoadingPlaceholder();
  }
  if(nextPageState)Object.assign(pageState,nextPageState);
  cardHistoryPager.render(sessionId, container);

  if (!incremental || opts.older || session?.runtimeBackend === 'claude-stream-json') {
    // Mounting dedups existing concurrent cards but may leave them ahead of old
    // history. Reorder the authoritative full snapshot first, then append only
    // genuinely newer concurrent cards. Cards removed by optimistic/provisional
    // dedup are intentionally skipped here.
    const desiredCards=turns.map(turn=>turn?.id && container.querySelector(
      `:scope > .turn-card[data-turn-id="${CSS.escape(turn.id)}"]`)).filter(Boolean)
      .concat(concurrentExtraCards.filter(card=>card.parentNode===container));
    const currentCards=Array.from(container.querySelectorAll(':scope > .turn-card'));
    const alreadyOrdered=desiredCards.length===currentCards.length && desiredCards.every((card,i)=>card===currentCards[i]);
    const selection=window.getSelection();
    const savedSelection=selection?.rangeCount && container.contains(selection.anchorNode) && container.contains(selection.focusNode)
      ? {anchor:selection.anchorNode,anchorOffset:selection.anchorOffset,focus:selection.focusNode,focusOffset:selection.focusOffset} : null;
    const streamingTail = container.querySelector(':scope > .streaming-indicator');
    const placeBeforeStreamingTail = (card) => {
      if(alreadyOrdered)return;
      if (!card || card.parentNode !== container) return;
      if (streamingTail && streamingTail.parentNode === container) {
        container.insertBefore(card, streamingTail);
      } else {
        container.appendChild(card);
      }
    };
    for (const turn of turns) {
      if (!turn || !turn.id) continue;
      placeBeforeStreamingTail(container.querySelector(
        `:scope > .turn-card[data-turn-id="${CSS.escape(turn.id)}"]`
      ));
    }
    let lastConcurrentCard = null;
    for (const card of concurrentExtraCards) {
      placeBeforeStreamingTail(card);
      if (card.parentNode === container) lastConcurrentCard = card;
    }
    if (lastConcurrentCard) lastCardEl = lastConcurrentCard;
    if(savedSelection && savedSelection.anchor.isConnected && savedSelection.focus.isConnected) {
      selection.setBaseAndExtent(savedSelection.anchor,savedSelection.anchorOffset,savedSelection.focus,savedSelection.focusOffset);
    }
  }

  // 后台活动回合（任务通知唤起）先以单独一张「后台」临时卡显示，引擎补发注入的用户帧后并进上一张用户回合卡
  // （新卡 continuations 里带着它的编号）。并进去了就撤掉临时卡，免得残留一张重复、错位、实况条停在「正在写回答」的卡（W-H 真机发现）。
  // 只认「已并入」的证据；尾部刷新本来就只拿最后几条，没出现不等于消失。
  if (incremental && !opts.older && turns.length) {
    const merged = new Set();
    for (const t of turns) for (const id of (t && t.continuations) || []) merged.add(id + ':assistant');
    if (merged.size) {
      const present = new Set(turns.map(t => t && t.id));
      for (const card of container.querySelectorAll(':scope > .turn-card.assistant')) {
        const id = card.dataset.turnId;
        if (merged.has(id) && !present.has(id)) { card.remove(); window._sessionTurns.delete(id); }
      }
    }
  }

  if(incremental && require('./runtime-backend').isAcpFamily(session) && turns.length) {
    // ACP can acknowledge on its first delta. A full-history hydration may
    // therefore overlap a live user card. Reconcile the native snapshot order
    // instead of leaving the replaced optimistic card behind its answer.
    // 负责人 #101：按回合时间稳定排序（同一时刻用户卡在前）。原来按「这次快照之前 / 之后」两段摆，
    // 命令卡（/compact 等 Hub 命令记录，不在原生快照里）会把后发的问答分到命令和它的结果之间。
    const current=Array.from(container.querySelectorAll(':scope > .turn-card'));
    const snapshot=new Map(turns.map(t=>[t.id,t]));
    const ordered=require('./acp-card-order').orderAcpCards(current,
      card=>(snapshot.get(card.dataset.turnId) || window._sessionTurns?.get(card.dataset.turnId))?.ts,
      card=>card.classList.contains('user') ? 'user' : 'assistant');
    if(ordered.some((card,i)=>card!==current[i])) {
      const selection=window.getSelection();
      const saved=selection?.rangeCount && container.contains(selection.anchorNode) && container.contains(selection.focusNode)
        ? {a:selection.anchorNode,ao:selection.anchorOffset,f:selection.focusNode,fo:selection.focusOffset}:null;
      const tail=container.querySelector(':scope > .streaming-indicator');
      for(const card of ordered)container.insertBefore(card,tail);
      if(saved && saved.a.isConnected && saved.f.isConnected)selection.setBaseAndExtent(saved.a,saved.ao,saved.f,saved.fo);
    }
  }

  // 2026-09-26：首屏只挂一轮的最后几张卡（最近几条进展 + 结果），实时刷新拿回的是
  // 整轮。本轮更早的进展是新卡，一律追加就会落到结果下面。新卡按快照顺序插到
  // 下一张已在页面上的卡之前；只有真正更新的卡才留在末尾。已有卡的位置不动。
  if (cardIdsBeforeMount && cardIdsBeforeMount.size && turns.length) {
    require('./card-snapshot-order').placeNewCardsInSnapshotOrder(container, turns.map(turn => turn && turn.id),
      cardIdsBeforeMount, id => container.querySelector(`:scope > .turn-card[data-turn-id="${CSS.escape(id)}"]`));
  }

  require('./conversation-message-view').syncResponseGroups(container);
  // 相邻同类程序消息先同步分好组，再恢复滚动位置：否则恢复按未分组的高度算，分组后视线会跳（renderer/notice-groups.js）。
  window._noticeGroups?.apply(container);
  // Single bottom-scroll AFTER loop (don't autoScroll per mount — N reflows = jitter)
  // — 仅当 batch 开始前用户在底部才滚(scroll-respect-user)
  if (container._cardFollowController) {
    cardFollowScroll.restore(followSnapshot);
    continueLandingWithOlderCards(sessionId, container);
  } else if (lastCardEl && _batchWasAtBottom) {
    try {
      lastCardEl.scrollIntoView({ behavior: 'auto', block: 'end' });
    } catch {
      container.scrollTop = container.scrollHeight;
    }
    // scrollIntoView(block:end) 会把最后一张卡对齐，却不包含 overlay 的底部 padding，
    // 显式侧栏导航仍会留下约 20px 缝隙。强制请求要贴到真正的 scrollHeight 尾端；
    // 下一帧再钉一次，覆盖 markdown/KaTeX 在首帧完成后的轻微高度变化。
    if (forceScrollBottom) {
      const pinOverlayToBottom = () => { container.scrollTop = container.scrollHeight; };
      pinOverlayToBottom();
      requestAnimationFrame(pinOverlayToBottom);
    }
  } else if (!incremental && !_batchWasAtBottom) {
    container.scrollTop = Math.min(
      overlayScrollBeforeLoad.top,
      Math.max(0, container.scrollHeight - container.clientHeight),
    );
  }

  // Mark history as hydrated for this session (non-incremental full load only)
  if (!incremental && mounted > 0) {
    _cardHistoryHydratedSid = sessionId;
  }
  if (mounted > 0 && (!opts.incremental || view.hydrated)) cardHistoryViews.markHydrated(sessions.get(sessionId) || viewSession);

  _updateStreamingIndicator(sessionId);
  return { mounted, error: null };
}
window._loadSessionHistoryToOverlay = loadSessionHistoryToOverlay;
const cardHistoryPager = require('./card-history-pager').createCardHistoryPager({
  document, activeId: () => activeSessionId, load: loadSessionHistoryToOverlay,
});
cardHistoryPager.bind(document.getElementById('msg-overlay'));

ipcRenderer.on('prompt-submitted-event', (_event, payload) => {
  onPromptSubmittedFromTranscriptEvent(payload);
});

ipcRenderer.on('turn-started-event', (_event, payload) => {
  // Reuse the ordered prompt/completion reducer, but keep the transport event
  // distinct: task_started may represent an automatic /goal continuation and
  // therefore has no user-authored preview text.
  onPromptSubmittedFromTranscriptEvent({
    ...(payload || {}),
    text: '',
    submittedAt: payload && payload.startedAt,
  });
});

ipcRenderer.on('turn-aborted-event', (_event, payload) => {
  const { hubSessionId, abortedAt, turnId, kind } = payload || {};
  const session = sessions.get(hubSessionId);
  // PTY Claude 的 Esc 中断只能从 transcript 的中断标记得知（没有 Stop hook）。
  const ptyClaude = !!session && isClaudeRuntimeSession(session) && session.runtimeBackend !== 'claude-stream-json';
  if (!hubSessionId || (!isTranscriptCliKind(kind) && !ptyClaude)) return;
  if (!session || session.status === 'dormant') return;
  const transition = applyTurnAborted(session, { abortedAt, turnId });
  if (!transition.applied) return;
  clearCodexCardWorking(hubSessionId);
  if (ptyClaude) {
    session._agentWorking = null;
    session._runSource = null;
    session._claudeBackgroundTasks = [];
    session.currentCardActivity = null;
    disarmPtyBurstFallback(session, transition.at);
  }
  observeSessionRuntime(session, {
    state: RUNTIME_IDLE,
    source: 'codex-turn-aborted',
    confidence: CONFIDENCE_AUTHORITATIVE,
    // 观察时刻取收到事件的时间：事件本身的时刻常早于终端输出触发的弱观察，按它算会被判成过期。
    observedAt: Math.max(transition.at, Date.now()),
    turnId,
    reason: 'turn-aborted',
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
});

ipcRenderer.on('turn-failed-event', (_event, payload) => {
  const { hubSessionId, failedAt, turnId, kind, message, occurrenceId } = payload || {};
  if (!hubSessionId || !isTranscriptCliKind(kind)) return;
  const session = sessions.get(hubSessionId);
  if (!session || session.status === 'dormant') return;
  const normalized = detectStreamDisconnect(message);
  if (normalized) {
    raiseStreamDisconnectFailure(hubSessionId, {
      ...normalized,
      occurrenceId: occurrenceId || `${turnId || 'unknown-turn'}:${failedAt || Date.now()}`,
      turnId: turnId || null,
    }, {
      observedAt: failedAt,
      authoritative: true,
    });
    return;
  }

  const failureOccurrenceId = occurrenceId || `${turnId || 'unknown-turn'}:${failedAt || Date.now()}`;
  if (session._lastTranscriptFailureOccurrenceId === failureOccurrenceId) return;
  session._lastTranscriptFailureOccurrenceId = failureOccurrenceId;
  const at = Number(failedAt) || Date.now();
  const runStartedAt = Number(session.runStartedAt) || 0;
  if (runStartedAt > 0 && at >= runStartedAt) {
    session.lastRunStartedAt = runStartedAt;
    session.lastRunDurationMs = at - runStartedAt;
  }
  const isAgyFail = /^gemini(?:-resume)?$/i.test(String(session.kind || ''));
  session.runStartedAt = null;
  session.lastError = String(message || (isAgyFail ? 'Antigravity turn failed' : 'Codex turn failed')).slice(0, 1000);
  clearSessionAttention(session);
  if (isCodexKind(session.kind)) clearCodexCardWorking(hubSessionId);
  else if (isAgyFail) { session.cardWorkingSince = null; session.cardWorkingLabel = null; }
  observeSessionRuntime(session, {
    state: RUNTIME_FAILED,
    source: isAgyFail ? 'antigravity-hook-error' : 'codex-task-complete-error',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: at,
    startedAt: runStartedAt,
    completedAt: at,
    turnId,
    reason: payload.errorInfo || (isAgyFail ? 'antigravity-turn-error' : 'codex-turn-error'),
    evidence: session.lastError,
  });
  _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
});

ipcRenderer.on('background-work-event', (_event, payload) => {
  if (payload && payload.kind === 'gemini') { onAntigravityBackgroundWorkEvent(payload); return; }
  onKimiBackgroundWorkEvent(payload);
});

// 还有后台任务，agy 会在它们结束后自己续跑。这一轮仍在跑（运行真相不动），只记下「在等后台」给侧栏和输入框换说法。
function onAntigravityBackgroundWorkEvent(payload) {
  const { hubSessionId, phase, jobId } = payload || {};
  const session = hubSessionId && sessions.get(hubSessionId);
  if (!session || !jobId) return;
  if (phase === 'started') session._agyBackground = { jobId: String(jobId), since: Number(payload.changedAt) || Date.now() };
  else if (phase === 'finished' && session._agyBackground && session._agyBackground.jobId === String(jobId)) session._agyBackground = null;
  else return;
  scheduleSessionListRender();
}

// === Spec 2 v1.0.0 · S6 turn-complete-event listener ===
// main.js (S3) broadcasts 'turn-complete-event' whenever an assistant turn
// finishes streaming. Append the just-completed turn as a card to #msg-overlay
// for the active Claude/Codex session in card view.
//
// Skip conditions (each is a multi-instance / multi-view safety guard):
//   - meetingId truthy → AI 群聊 has its own card pipeline (renderer/meeting-room.js)
//   - hubSessionId !== activeSessionId → other sessions' new turns shouldn't pop
//     up under the active session's overlay
//   - currentView !== 'card' → PTY view doesn't use the overlay; building DOM
//     nobody sees is wasteful
//
// Why re-invoke parse-session-transcript instead of trusting payload.text:
//   The S3 payload only carries plain text. The structured turn (thinking,
//   toolCalls, model, stopReason, usage, id, ts) lives in the JSONL transcript
//   and is parsed by S1's parse-session-transcript. Calling it with limit:1
//   fromTail:true returns the just-completed turn fully structured. Fallback to
//   payload-only turn on IPC error keeps the user from seeing nothing.
ipcRenderer.on('turn-complete-event', async (_event, payload) => {
  const {
    hubSessionId,
    transcriptPath,
    text,
    completedAt,
    meetingId,
    kind,
    durationMs,
  } = payload || {};

  onReplyCompleteFromTranscriptEvent(payload);

  if (!meetingId && window.WorkspaceController) {
    void window.WorkspaceController.maybePromptSessionArchive(hubSessionId);
  }

  // 1. AI 群聊 path — meeting-room.js handles its own card rendering
  if (meetingId) return;

  // 2. multi-session safety — only render for currently active session
  if (hubSessionId !== activeSessionId) return;

  // 3. only render in card view (PTY view doesn't use msg-overlay)
  if (currentView !== 'card') {
    // The visible CLI still needs the completed turn's measurement. Read
    // one structured reply on this existing event; no timer or card mount.
    try {
      const result = await ipcRenderer.invoke('parse-session-transcript', {
        hubSessionId, transcriptPath, kind: kind || sessions.get(hubSessionId)?.kind,
        opts: { limit: 1, fromTail: true },
      });
      if (!result?.error) for (const turn of result?.turns || []) turnSpeedDisplay.observe(hubSessionId, turn);
    } catch (error) { console.warn('[turn-speed] completed measurement unavailable:', error.message); }
    return;
  }

  // 4. If history was never fully hydrated for this session, trigger backfill
  //    before appending the single new turn. Use explicit state flag instead of
  //    DOM placeholder detection — placeholder can be removed by optimistic card
  //    (mountOptimisticUserCard) before we get here, breaking the old check.
  if (_cardHistoryHydratedSid !== hubSessionId) {
    if (typeof loadSessionHistoryToOverlay === 'function') {
      try {
        const r = await loadSessionHistoryToOverlay(hubSessionId);
        if (r && r.mounted > 0) {
          _cardHistoryHydratedSid = hubSessionId;
          // 全量 reload 已经把最新 turn 也挂上去了(fromTail+limit:50 含末条),
          // 不必再走下面的 limit:1 IPC + mount(dedup 会跳过,但浪费一次 IPC)。
          return;
        }
      } catch (err) {
        console.warn('[turn-complete-event] history backfill failed:', err);
      }
    }
  }

  // 5. 挂完 limit:1 增量卡后,立即 trigger incremental reload 兜底:
  //    2026-05-24 maintainer — 原版 setTimeout 350ms debounce 被 race 失效（隔离 Hub
  //    stress-3 实测：禁用 setTimeout 后 cards 卡在残缺数量持久化）。改成立即
  //    触发 + Promise 级 in-flight guard：每 turn-complete 至多 1 个 backfill
  //    在跑且必定执行，不再被 timer cancel/clear 取消。incremental=true 时
  //    mountSessionTurnCard 内 dedup 保证不重复挂卡,只把增量分支漏掉的旧 turn
  //    补回来。
  const scheduleBackfill = () => {
    if (_turnCompleteBackfillTimers.has(hubSessionId)) return; // in-flight guard
    if (hubSessionId !== activeSessionId || currentView !== 'card') return;
    if (typeof loadSessionHistoryToOverlay !== 'function') return;
    const p = loadSessionHistoryToOverlay(hubSessionId, { incremental: true })
      .catch(err => console.warn('[turn-complete backfill] incremental reload failed:', err))
      .finally(() => _turnCompleteBackfillTimers.delete(hubSessionId));
    _turnCompleteBackfillTimers.set(hubSessionId, p);
  };

  try {
    const r = await ipcRenderer.invoke('parse-session-transcript', {
      hubSessionId,
      transcriptPath,
      opts: { limit: 1, fromTail: true },
    });
    if (hubSessionId !== activeSessionId || currentView !== 'card') return;
    // 全量加载还挂在离屏 staging 里时，直接挂卡看不到它们；交给排队的增量回填。
    if (window._cardFullLoadBySid?.has(hubSessionId)) { scheduleBackfill(); return; }

    if (r && !r.error && Array.isArray(r.turns) && r.turns.length > 0) {
      // got the structured turn from S1 parser
      const turn = r.turns[0];
      // turn-complete should always be assistant; defend against future broadcast scope changes
      if (turn.role !== 'assistant') return;
      // Dedup: skip if turn already mounted (race with loadSessionHistoryToOverlay)
      if (window._sessionTurns && window._sessionTurns.has(turn.id)) {
        scheduleBackfill();
        return;
      }
      if (document.querySelector('.turn-card[data-turn-id="' + CSS.escape(turn.id) + '"]')) {
        scheduleBackfill();
        return;
      }
      mountSessionTurnCard(hubSessionId, turn, { kind, autoScroll: true });
      scheduleBackfill();
      return;
    }

    // transcript 还没落盘（Codex rollout 尤其常见）时的兜底卡。
    // 它的 id 是合成的 `turn-<时间戳>`，与 transcript 里真实 turn 的 id 毫无关系——
    // 紧接着 scheduleBackfill 重新解析、用真实 id 再挂一次，dedup 拦不住，
    // 于是同一条回答出现两遍（用户反馈的"回答卡片重复"）。
    // 解法与 optimistic user card 同款：打上 provisional 标记，真卡到达时顶掉它。
    const fallbackTurn = {
      id: 'turn-' + (completedAt || Date.now()),
      role: 'assistant',
      text: text || '',
      ts: completedAt || Date.now(),
      tsEnd: completedAt || Date.now(),
      kind,
      stopReason: isCodexKind(kind) ? 'task_complete' : 'end_turn',
      durationMs: Number.isFinite(Number(durationMs)) ? Number(durationMs) : undefined,
      toolCalls: (() => {
        const active = sessions.get(hubSessionId);
        return active && Array.isArray(active.liveToolActivities)
          ? active.liveToolActivities.slice(-24)
          : [];
      })(),
    };
    // Dedup: skip if turn already mounted (race with loadSessionHistoryToOverlay)
    if (window._sessionTurns && window._sessionTurns.has(fallbackTurn.id)) {
      scheduleBackfill();
      return;
    }
    if (document.querySelector('.turn-card[data-turn-id="' + CSS.escape(fallbackTurn.id) + '"]')) {
      scheduleBackfill();
      return;
    }
    const fallbackEl = mountSessionTurnCard(hubSessionId, fallbackTurn, { kind, autoScroll: true });
    if (fallbackEl) {
      fallbackEl.dataset.provisional = 'true';
      fallbackEl.dataset.provisionalText = fallbackTurn.text || '';
    }
    scheduleBackfill();
  } catch (err) {
    console.warn('[turn-complete-event] failed to render new turn:', err);
  }
});

function wrapPathLinksInElement(rootEl, opts = {}) {
  if (!rootEl) return;
  const cwd = opts.cwd || getSessionCwd(opts.sessionId || activeSessionId) || null;
  // marked 已经生成的 <a> 过去会被下面的 TreeWalker 故意跳过，因此
  // [报告](C:\path\report.md) 只剩“报告”文字，且点击绕过 Hub。本地 href
  // 先升级成统一 rt-file-link；网页 URL 仍保持标准 Markdown 链接语义。
  for (const a of rootEl.querySelectorAll('a[href]:not(.rt-file-link)')) {
    if (a.closest('button, textarea, input, select')) continue;
    const local = classifyLocalPathHref(a.getAttribute('href') || '', cwd);
    if (!local) continue;
    a.classList.add('rt-file-link');
    a.setAttribute('data-path', local.openPath);
    if (cwd) a.setAttribute('data-cwd', cwd);
    a.setAttribute('href', '#');
    // #L12-L34 行号（P1-6）：挂在链接上，点开时交给打开器跳行。
    if (local.line) a.setAttribute('data-line', String(local.line));
    if (local.endLine) a.setAttribute('data-line-end', String(local.endLine));
    const lineHint = local.line ? `（第 ${local.line}${local.endLine ? '–' + local.endLine : ''} 行）` : '';
    a.title = (local.openPath === local.displayPath
      ? local.openPath
      : `打开 ${local.openPath}（CLI 原文：${local.displayPath}）`) + lineHint;
    // 本地路径不能像网页 URL 那样只显示描述文字，否则卡片会丢失 CLI 中真正的路径信息：
    // 描述性文字照旧换成原始 destination；链接文字本身就是文件名 / 路径片段时保留原文（P1-6）。
    a.textContent = require('./path-candidates.js').localLinkLabel(a.textContent, local);
  }
  const SKIP_TAGS = new Set(['A', 'SCRIPT', 'STYLE', 'BUTTON', 'TEXTAREA', 'INPUT', 'SELECT']);
  if (opts.skipCodeBlocks) SKIP_TAGS.add('PRE');
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentNode;
      while (p && p !== rootEl) {
        if (p.nodeType === 1 && SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  let node;
  // Share paths are resolved in the background (see path-candidates.js); this
  // element is wrapped again once one of them turns out to exist.
  const pathOpts = { onNetworkPending: () => _rememberNetworkPendingWrap(rootEl, opts) };
  while ((node = walker.nextNode())) {
    const text = normalizeMarkdownPathBreaks(node.nodeValue);
    const candidates = collectPathCandidates(text, cwd, pathOpts);
    if (candidates.length > 0) targets.push({ textNode: node, text, candidates });
  }
  for (const { textNode, text, candidates } of targets) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const c of candidates) {
      if (c.start < last) continue;
      if (c.start > last) frag.appendChild(document.createTextNode(text.slice(last, c.start)));
      const a = document.createElement('a');
      a.className = 'rt-file-link';
      a.setAttribute('data-path', c.openPath);
      if (cwd) a.setAttribute('data-cwd', cwd);
      a.title = c.openPath;
      a.textContent = text.slice(c.start, c.end + 1);
      frag.appendChild(a);
      last = c.end + 1;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    textNode.parentNode.replaceChild(frag, textNode);
  }
}
window.wrapPathLinksInElement = wrapPathLinksInElement;
onNetworkPathResolved(() => {
  const pending = [..._networkPendingWraps];
  _networkPendingWraps.clear();
  for (const [element, wrapOpts] of pending) {
    if (element.isConnected) wrapPathLinksInElement(element, wrapOpts);
  }
});

// rt-file-link click → openPreviewPanel (only for cards inside .msg-overlay,
// don't conflict with meeting-room.js handler which targets its own scope)
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a.rt-file-link');
  if (!a) return;
  if (!a.closest('.msg-overlay')) return;
  e.preventDefault();
  e.stopPropagation();
  const path = a.dataset.path;
  const ownerCwd = a.dataset.cwd || getSessionCwd(activeSessionId);
  const line = Number(a.dataset.line) || 0;
  const endLine = Number(a.dataset.lineEnd) || 0;
  if (path) openPathInHub(path, { cwd: ownerCwd, requireExistsForRel: false, ...(line ? { line } : {}), ...(endLine ? { endLine } : {}) });
}, true);

// === Spec 1 v0.9.0 · D5 操作按钮 click ===
function getTurnFromCard(cardEl) {
  const memberView = cardEl?.closest('[data-group-member]')?._memberView;
  if (memberView) return memberView.turns.get(cardEl.dataset.turnId) || null;
  if (cardEl?.closest('[data-split-secondary]')) return sessionSplit?.secondary()?.turns.get(cardEl.dataset.turnId) || null;
  if (!cardEl || !window._sessionTurns) return null;
  return window._sessionTurns.get(cardEl.dataset.turnId);
}

// 卡片上的操作必须作用于「这张卡片所属的会话」，而不是全局激活的那个。
//
// 2026-07-28 串台事故：用户在群聊 A 里单独打开 Kimi 的卡片视图、对着一张历史
// 卡片重发提问，消息却发到了群聊 B 的 Claude —— 因为 resend / regen /
// prompt-inspect 三处都直接取全局 activeSessionId。只要用户上一次交互把焦点
// 落在别的会话上，卡片操作就会打到错误的 CLI，而且两边界面都看不出异常。
//
// turn-card-renderer 早就把 sessionId 存进了 cardEl.dataset.sessionId
// （见该文件 rerenderTurn 附近的注释），这里以它为准；只有实在拿不到才退回
// 全局值。
function getCardSessionId(cardEl) {
  const own = cardEl && cardEl.dataset && cardEl.dataset.sessionId;
  if (own) return own;
  return (typeof activeSessionId !== 'undefined' && activeSessionId)
    || (typeof currentSessionId !== 'undefined' && currentSessionId)
    || null;
}

// 卡片引用（2026-11-20，card-quote.js）：整卡或选中片段放进「这张卡所属会话」的输入框。
// 输入框归属沿用 edit-resend 的判断：卡片不属于当前会话时拒绝，避免引用串到别的会话。
function resolveComposerForCard(card) {
  const groupMember = card.closest('[data-group-member]');
  if (groupMember) return document.getElementById('mr-input-box');
  const cardSid = getCardSessionId(card);
  const liveSid = card.closest('[data-split-secondary]') ? sessionSplit?.secondary()?.sessionId
    : (typeof activeSessionId !== 'undefined' && activeSessionId) || null;
  if (cardSid && liveSid && String(cardSid) !== String(liveSid)) return null;
  return card.closest('.terminal-panel')?.querySelector('.floating-input-box') || null;
}

function quoteCardIntoComposer(card, text, { partial = false } = {}) {
  const inputEl = card && resolveComposerForCard(card);
  if (!inputEl) {
    showPreviewNotice('找不到这张卡片所属会话的输入框，先切到该会话再引用。', 'error');
    return { ok: false };
  }
  const turn = getTurnFromCard(card);
  const source = {
    who: card.querySelector('.turn-who')?.textContent || '',
    role: turn?.role || (card.classList.contains('user') ? 'user' : 'assistant'),
    ts: turn?.ts,
    partial,
  };
  const result = cardQuote.insertQuoteIntoComposer(inputEl, { text, source }, { document, window, pasteChips });
  if (!result.ok) showPreviewNotice(result.error || '没有可引用的文字。', 'error');
  return result;
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.ta-btn');
  if (!btn) return;
  const card = btn.closest('.turn-card');
  if (!card || !card.closest('.msg-overlay')) return;
  // 刚发出、会话还没确认的临时气泡卡不进轮次表；发送卡住时它会一直挂着，
  // 正是用户最想点「重发」的时候，所以查不到时用卡上存的原文顶上（2026-11-12）。
  const turn = getTurnFromCard(card)
    || (card.dataset.optimisticText ? { role: 'user', text: card.dataset.optimisticText } : null);
  if (!turn) {
    showPreviewNotice('这条消息的记录还没加载到，暂时无法操作，请稍后再试。', 'error');
    return;
  }
  const action = btn.dataset.action;

  if (action === 'quote') {
    // 整卡引用用原始 Markdown（列表编号、代码块、表格都在，正是模型当初写的样子）；
    // 拿不到时退回卡片上看到的正文（和「复制」同一口径）。
    const raw = turn.role === 'user' ? (turn.assistantContext?.userText ?? turn.text) : turn.text;
    quoteCardIntoComposer(card, (typeof raw === 'string' && raw.trim()) ? raw
      : extractVisibleCardText(card.querySelector('.turn-body')));
    return;
  }

  if (action === 'copy') {
    // 复制用户实际看到的回答正文，不复制 markdown 围栏、toolCalls 原始块，
    // 也不把 hover 出来的 Copy/Bash/展开按钮混进剪贴板。
    const visibleText = extractVisibleCardText(card.querySelector('.turn-body'));
    if (btn.disabled) return;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '复制中…';
    try {
      const result = await clipboardController.copyText(visibleText, { source: 'card', silent: true });
      btn.textContent = result.ok ? '✓' : '复制失败';
      if (!result.ok) clipboardController.showFeedback(result);
    } catch (error) {
      btn.textContent = '复制失败';
      clipboardController.showFeedback({ ok: false, reason: error.message, source: 'card' });
    } finally {
      btn.disabled = false;
      setTimeout(() => { btn.textContent = orig; }, 1500);
    }
    return;
  }

  if (action === 'copy-image') {
    // 复制为图片（2026-11-28）：整张卡片按界面真实像素截成图；失败退回复制文字。
    if (btn.disabled) return;
    // 下拉菜单点完就收起，进度与结果写在卡片头看得见的「复制」按钮上。
    const shownBtn = card.querySelector('.turn-actions .ta-btn[data-action="copy"]') || btn;
    const orig = shownBtn.textContent;
    btn.disabled = true;
    shownBtn.textContent = '生成中…';
    const imageCopy = require('./message-image-copy');
    const result = await imageCopy.copyElementAsImage(card, { doc: document, win: window,
      fallbackText: extractVisibleCardText(card.querySelector('.turn-body')),
      copyText: text => clipboardController.copyText(text, { source: 'card', silent: true }) });
    const shown = imageCopy.describeResult(result);
    shownBtn.textContent = shown.label;
    if (shown.notice) showPreviewNotice(shown.notice, result.ok ? 'info' : 'error');
    setTimeout(() => { shownBtn.textContent = orig; btn.disabled = false; }, 1500);
    return;
  }

  if (action === 'multi-select') {
    // 微信式多选：以点中的这张卡片为起点进入，随后整片卡片区的点击都变成勾选。
    if (card.closest('[data-group-member]')) card.closest('[data-group-member]')._memberView?.multiSelect.enter(card.dataset.turnId);
    else if (card.closest('[data-split-secondary]')) sessionSplit?.secondary()?.multiSelect.enter(card.dataset.turnId);
    else cardMultiSelectController.enter(card.dataset.turnId);
    return;
  }


  if (action === 'prompt-composition') {
    require('./prompt-composition-view').openPromptComposition({ turn, sessionId: getCardSessionId(card), ipc: ipcRenderer, escapeHtml });
    return;
  }

  if (action === 'prompt-inspect') {
    const sid = getCardSessionId(card);
    if (typeof window.togglePromptInspector === 'function') {
      window.togglePromptInspector(card, sid);
    }
    return;
  }

  if (action === 'resend' || action === 'regen') {
    // Resend = same user prompt; regen = find prior user prompt then resend
    let promptText = null;
    if (action === 'resend') {
      promptText = turn.assistantContext?.userText ?? turn.text;
    } else {
      // regen: walk DOM up looking for prior user .turn-card
      const owner = getCardSessionId(card);
      const cards = [...card.closest('.msg-overlay').querySelectorAll('.turn-card')]
        .filter(item => getCardSessionId(item) === owner);
      const myIdx = cards.indexOf(card);
      for (let i = myIdx - 1; i >= 0; i--) {
        if (cards[i].classList.contains('user')) {
          const userTurn = getTurnFromCard(cards[i]);
          if (userTurn) promptText = userTurn.assistantContext?.userText ?? userTurn.text;
          break;
        }
      }
    }
    if (!promptText) return;
    // 复用 terminal-input IPC，不新增 channel。
    // sid 必须取自这张卡片（getCardSessionId），不能用全局 activeSessionId ——
    // 否则在 A 会话的卡片上点重发，消息会打进当时恰好激活的 B 会话。
    const sid = getCardSessionId(card);
    if (action === 'regen') {
      if (['commentary', 'activity'].includes(turn.phase)) return;
      const target = sessions.get(sid);
      const confirmed = await turnCardRenderer.confirmCardResend({
        text: promptText, sessionLabel: (target?.name || target?.title || target?.kind || '会话') + ' · ' + sid,
      });
      if (!confirmed) return;
      if (!sessions.has(sid)) { showPreviewNotice('目标会话已关闭，未重发。', 'error'); return; }
    }
    if (!sid || !sessions.has(sid)) { showPreviewNotice('目标会话已关闭，未重发。', 'error'); return; }
    const original = btn.textContent;
    let error = card.querySelector('.native-card-send-error');
    if (!error) { error = document.createElement('div'); error.className = 'native-card-send-error'; error.setAttribute('role', 'alert'); card.append(error); }
    error.textContent = ''; btn.disabled = true; btn.textContent = '提交中';
    if (!isNativeSession(sessions.get(sid))) armPtyBurstFallback(sid);
    ipcRenderer.invoke('session:send-prompt', { sessionId: sid, text: promptText, clientSubmissionId: require('node:crypto').randomUUID() })
      .then(result => {
        if (!result?.ok || result?.notSent) throw new Error(result?.message || '消息未能发送，请查看终端后重试');
      })
      .catch(problem => { error.textContent = problem.message; })
      .finally(() => { btn.disabled = false; btn.textContent = original; });
    return;
  }

  if (action === 'rewind') {
    // 回退到此轮（W-E #9）：先就地讲清影响，确认后交给真实终端的 /rewind（W-B 的 openTerminalAndType）。
    require('./rewind-entry').showRewindConfirm({ card, sessionId: getCardSessionId(card),
      openTerminalAndType: typeof window.openTerminalAndType === 'function' ? window.openTerminalAndType : null,
      onError: failure => showToast(failure.message, 'error') });
    return;
  }

  if (action === 'edit-resend') {
    // Hub uses contenteditable div for input (not textarea):
    // - Single session: `<div class="floating-input-box" contenteditable>`
    // - Group chat: `<div id="mr-input-box" contenteditable>`
    // 输入框是按会话挂载的（mountFloatingInput 闭包绑定 sessionId），而这里用
    // document.querySelector 全局取第一个 —— 命中的很可能是另一个会话的框，
    // 文本填进去、用户一回车就发去了错误的 CLI。卡片不属于当前激活会话时直接
    // 拒绝，宁可少一次便利也不要串台（2026-07-28）。
    const cardSid = getCardSessionId(card);
    const groupMember = card.closest('[data-group-member]');
    const liveSid = groupMember ? groupMember.dataset.groupMember : card.closest('[data-split-secondary]') ? sessionSplit?.secondary()?.sessionId
      : (typeof activeSessionId !== 'undefined' && activeSessionId) || null;
    if (cardSid && liveSid && String(cardSid) !== String(liveSid)) {
      console.warn('[edit-resend] 卡片属于会话', cardSid, '，当前激活的是', liveSid,
        '——已跳过填入，避免把内容写进别的会话的输入框');
      return;
    }
    const inputEl = card.closest('.terminal-panel')?.querySelector('.floating-input-box')
      || document.getElementById('mr-input-box');
    if (inputEl) {
      // 2026-05-09 maintainer：用户原则 — 输入框只能由"发送 / 手动编辑"改动；
      // 已有内容时 edit-resend 不再覆盖（避免吞掉用户正在写的内容）。
      const cur = (inputEl.innerText || '').trim();
      if (cur) {
        console.warn('[edit-resend] 输入框已有内容，跳过自动填入历史消息');
        showToast('输入框里已有没发出的草稿，没有覆盖；先发送或清空草稿，再点「编辑重发」', 'info');
        return;
      }
      const group = groupMember ? MeetingRoom.getMeetingData(MeetingRoom.getActiveMeetingId()) : null;
      const memberIndex = group?.subSessions.indexOf(cardSid);
      const mention = group ? '@' + (group.slotSpecs?.[memberIndex]?.memberId || 'm' + (memberIndex + 1)) + ' ' : '';
      inputEl.textContent = mention + (turn.assistantContext?.userText ?? turn.text ?? '');
      inputEl.dispatchEvent(new Event('input', { bubbles:true }));
      inputEl.focus();
      // Place cursor at end (contenteditable doesn't have setSelectionRange)
      try {
        const range = document.createRange();
        range.selectNodeContents(inputEl);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {}
    }
    return;
  }
});

// === Spec 1 v0.9.0 · 视图切换 ===
// AI 会话默认卡片；后台仅由当前查看期间的显式操作打开。
let currentView = 'card'; // 'card' | 'pty'
let _cardViewBottomRestoreRaf = null;
const _cardOverlayFollowBottomBySession = new Map();

// Legacy view choices remain compatible with explicit tools; ordinary navigation
// always starts with cards, independently of the underlying CLI runtime.
const cardViewSessions = readCardViewSessions(localStorage);
function selectionViewModeForSession(sessionId, session) {
  const cardCapable = !!session && session.kind !== 'powershell';
  return selectionViewModeFor(cardViewSessions, sessionId, { cardCapable });
}
function rememberViewModeForSession(sessionId, mode) {
  if (rememberViewMode(cardViewSessions, sessionId, mode)) writeCardViewSessions(localStorage, cardViewSessions);
}
function forgetViewModeForSession(sessionId) {
  if (memberCardDefaults.delete(sessionId)) {
    writeCardViewSessions(localStorage, memberCardDefaults, MEMBER_VIEW_DEFAULTS_KEY);
  }
  _cardOverlayFollowBottomBySession.delete(sessionId);
  if (forgetViewMode(cardViewSessions, sessionId)) writeCardViewSessions(localStorage, cardViewSessions);
}
let _terminalRuntimeStatusTicker = null;
const { createCardQuestionNavigator } = require('./card-question-navigator.js');
const cardQuestionNavigator = createCardQuestionNavigator({
  document,
  window,
  overlay: document.getElementById('msg-overlay'),
  root: document.getElementById('card-question-nav'),
  getCurrentView: () => currentView,
  getActiveSessionId: () => activeSessionId,
  getTurnById: (turnId) => window._sessionTurns && window._sessionTurns.get(turnId),
  requestAnimationFrame: callback => requestAnimationFrame(callback),
  cancelAnimationFrame: handle => cancelAnimationFrame(handle),
  // 重启后卡片只挂最近几页：早期提问从整段索引列出，点到再加载（2026-12-03 走查第 5 条）
  getUnloadedQuestions: () => questionHistoryIndex.unloaded(),
  revealQuestion: question => questionHistoryIndex.reveal(question),
});
const questionHistoryIndex = require('./question-history-index').createQuestionHistoryIndex({
  activeCardSession: () => (activeMeetingId || currentView !== 'card' || !activeSessionId) ? null : sessions.get(activeSessionId) || null,
  pager: cardHistoryPager,
  container: () => document.getElementById('msg-overlay'),
  invoke: (channel, args) => ipcRenderer.invoke(channel, args),
  onChange: () => cardQuestionNavigator.refresh(),
});
cardQuestionNavigator.init();

// === Spec 3 · W15+W16: streaming indicator ===
// RuntimeTruth 的 starting/running 同时驱动 header、侧栏与卡片内提示；原始 PTY
// 字节突发只是最低置信度兜底，不能再单独定义“agent 还在干活”。
//
// W16 改进：
// (1) 防 flash 延迟移除：assistant 一轮完成（end_turn）→ 短暂 silence → status=idle，
//     接着可能又有下一轮 → status=running。中间 gap 让 indicator 闪烁，不友好。
//     status idle 时延迟 1.5s 才移除（gap < 1.5s 时 indicator 视觉上保持显示）。
// (2) 文案动态：0 卡时显示"Claude 正在思考…"（首响应等待）；
//     ≥1 卡时显示"Claude 还在生成更多回复…"（暗示后续还有，user 关心的核心）。
const _W16_DELAYED_REMOVE_MS = 1500;
const _w16RemoveTimers = new Map(); // sessionId → setTimeout id
const _codexSubmitPendingTimers = new Map(); // sessionId -> setTimeout id
const _kimiBackgroundFinishTimers = new Map(); // sessionId -> setTimeout id
const _CODEX_CARD_SUBMIT_PENDING_MS = 15 * 1000;
const _CODEX_CARD_WORK_MAX_MS = 45 * 60 * 1000;
const _KIMI_BACKGROUND_FINISH_GRACE_MS = 30 * 1000;

function markCodexCardWorking(sessionId, source = 'prompt', runtimeOptions = {}) {
  const session = sessions.get(sessionId);
  if (isNativeAgent(session)) return;
  if (!session || !isTranscriptCliKind(session.kind) || session.status === 'dormant') return;
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  if (source === 'floating_input') {
    applyPromptSubmitted(session, { submittedAt: Date.now() });
  } else {
    clearSessionAttention(session);
  }
  const observedAt = Number(runtimeOptions.observedAt) || Date.now();
  const confirmedRunning = source === 'task_started'
    || source === 'rollout_task_started'
    || source === 'kimi_background_agent';
  const runtimeState = confirmedRunning ? RUNTIME_RUNNING : RUNTIME_STARTING;
  const confidence = source === 'task_started' || source === 'rollout_task_started'
    ? CONFIDENCE_AUTHORITATIVE
    : CONFIDENCE_SEMANTIC;
  session.cardWorkingSince = observedAt;
  if (!session.runStartedAt) session.runStartedAt = session.cardWorkingSince;
  session.cardWorkingSource = source;
  session._agentWorking = 'card';
  session._runSource = 'semantic';
  session._lastOutputTs = observedAt;
  const provider = isKimiCliKind(session.kind)
    ? 'kimi'
    : String(session.kind || '').replace(/-resume$/i, '').toLowerCase() === 'gemini'
      ? 'gemini'
      : 'codex';
  observeSessionRuntime(session, {
    state: runtimeState,
    source: `${provider}-${source}`,
    confidence,
    observedAt,
    startedAt: Number(runtimeOptions.startedAt) || session.runStartedAt || observedAt,
    turnId: runtimeOptions.turnId || null,
    evidence: runtimeOptions.evidence || null,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  if (source === 'floating_input') {
    const timer = setTimeout(() => {
      _codexSubmitPendingTimers.delete(sessionId);
      const latest = sessions.get(sessionId);
      if (!latest || latest.cardWorkingSource !== 'floating_input') return;
      latest.cardWorkingSince = null;
      latest.cardWorkingSource = null;
      latest._agentWorking = null;
      latest._runSource = null;
      latest.runStartedAt = null;
      observeSessionRuntime(latest, {
        state: RUNTIME_UNKNOWN,
        source: 'codex-submit-timeout',
        confidence: CONFIDENCE_INFERRED,
        observedAt: Date.now(),
        reason: 'no-task-started-or-pty-running-evidence',
      });
      disarmPtyBurstFallback(latest);
      if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
      scheduleSessionListRender();
    }, _CODEX_CARD_SUBMIT_PENDING_MS);
    _codexSubmitPendingTimers.set(sessionId, timer);
  }
}

function clearCodexCardWorking(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  session.cardWorkingSince = null;
  session.cardWorkingSource = null;
  session._agentWorking = null;
  session._runSource = null;
  disarmPtyBurstFallback(session);
}

function hasKimiBackgroundWork(session) {
  return !!(
    session
    && session._kimiBackgroundJobs instanceof Set
    && session._kimiBackgroundJobs.size > 0
  );
}

function clearKimiBackgroundFinishTimer(sessionId) {
  const timer = _kimiBackgroundFinishTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  _kimiBackgroundFinishTimers.delete(sessionId);
}

function onKimiBackgroundWorkEvent(payload) {
  const { hubSessionId, phase, jobId } = payload || {};
  if (!hubSessionId || !jobId) return;
  const session = sessions.get(hubSessionId);
  if (!session || !isKimiCliKind(session.kind) || session.status === 'dormant') return;
  if (!(session._kimiBackgroundJobs instanceof Set)) session._kimiBackgroundJobs = new Set();

  if (phase === 'started') {
    clearKimiBackgroundFinishTimer(hubSessionId);
    session._kimiBackgroundJobs.add(String(jobId));
    markCodexCardWorking(hubSessionId, 'kimi_background_agent', { observedAt: Date.now() });
    scheduleSessionListRender();
    schedulePersist();
    return;
  }

  if (phase !== 'finished') return;
  session._kimiBackgroundJobs.delete(String(jobId));
  if (hasKimiBackgroundWork(session)) {
    markCodexCardWorking(hubSessionId, 'kimi_background_agent', { observedAt: Date.now() });
    scheduleSessionListRender();
    return;
  }

  // tool.result is normally followed by Kimi's final step.end, which clears the
  // working state through the existing turn-complete path. If that record is
  // missing, stop showing a stale green light after a short grace period.
  clearKimiBackgroundFinishTimer(hubSessionId);
  const timer = setTimeout(() => {
    _kimiBackgroundFinishTimers.delete(hubSessionId);
    const latest = sessions.get(hubSessionId);
    if (!latest || hasKimiBackgroundWork(latest)) return;
    if (latest.cardWorkingSource !== 'kimi_background_agent') return;
    clearCodexCardWorking(hubSessionId);
    observeSessionRuntime(latest, {
      state: RUNTIME_UNKNOWN,
      source: 'kimi-background-finished-no-turn-complete',
      confidence: CONFIDENCE_INFERRED,
      observedAt: Date.now(),
      reason: 'background-finished-without-authoritative-turn-complete',
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
    scheduleSessionListRender();
    schedulePersist();
  }, _KIMI_BACKGROUND_FINISH_GRACE_MS);
  _kimiBackgroundFinishTimers.set(hubSessionId, timer);
}

function hasSemanticCardWorking(session) {
  if (!session) return false;
  if (!isTranscriptCliKind(session.kind) || sessionNeedsUserInput(session) || !session.cardWorkingSince) return false;
  const maxAge = session.cardWorkingSource === 'floating_input'
    ? _CODEX_CARD_SUBMIT_PENDING_MS
    : _CODEX_CARD_WORK_MAX_MS;
  if (Date.now() - session.cardWorkingSince > maxAge) {
    session.cardWorkingSince = null;
    session.cardWorkingSource = null;
    return false;
  }
  return true;
}

function isSessionCardWorking(session) {
  if (!session) return false;
  return sessionRuntimeIsActive(session);
}

function cardWorkingLabel(session) {
  if (!session) return 'AI';
  const raw = String(session.kind || '');
  if (/^gemini(?:-resume)?$/i.test(raw)) return 'Antigravity';
  const base = isCodexKind(raw) ? 'Codex' : isKimiCliKind(raw) ? 'Kimi' : (raw || 'AI');
  return base.charAt(0).toUpperCase() + base.slice(1).replace(/-resume$/i, '');
}

// 本窗口里已经见过跑起来（工作中）的会话：之后再提问不再显示「启动中」。会话休眠或关闭后 CLI 要重新启动，移出。
const _cliWarmSessions = new Set();
// 兜底行（W-H）：每个会话「最近一次出现新可见内容」的时间；当前显示的是哪个会话。
const _silenceVisible = new Map();
let _silenceActiveId = null;
function _updateStreamingIndicator(sessionId) {
  { const s = sessions.get(sessionId);
    if (!s || s.status === 'dormant') _cliWarmSessions.delete(sessionId);
    else { const t = getSessionRuntimeTruth(s); if (t.state === RUNTIME_RUNNING || t.connection === 'connected') _cliWarmSessions.add(sessionId); } }
  if (sessionId !== activeSessionId) return;
  // 切到另一个会话再切回来：兜底行从头算，不沿用切走前的时间（W-H agy 方 P1）。
  if (_silenceActiveId !== sessionId) { _silenceVisible.delete(sessionId); _silenceActiveId = sessionId; }
  const overlay = document.getElementById('msg-overlay');
  if (!overlay) return;
  const sess = sessions.get(sessionId);
  const isRunning = isSessionCardWorking(sess);
  // 多方审查 P1 (DeepSeek + Claude 共识)：querySelector 不带 dataset 过滤会拿到
  // 别 session 残留的 indicator（1.5s 延迟移除期间），快速切 session 时新 session
  // 会"接管"旧 indicator 导致显示错乱或 timer 触发时误删新 session 的 indicator。
  // 加 [data-session-id] 过滤强 session 隔离。
  const sidStr = String(sessionId);
  let indicator = overlay.querySelector(`.streaming-indicator[data-session-id="${CSS.escape(sidStr)}"]`);
  // 任何状态变化先取消 pending 延迟移除（如 idle→running 在 gap 期间，要立刻取消移除）
  if (_w16RemoveTimers.has(sessionId)) {
    clearTimeout(_w16RemoveTimers.get(sessionId));
    _w16RemoveTimers.delete(sessionId);
  }
  if (isRunning && currentView === 'card') {
    // Own the status at the stream tail. Activity cards may be hidden and
    // progress headers may be folded; neither can own live runtime feedback.
    const targetParent = overlay;

    if (!indicator) {
      // 2026-05-06 maintainer scroll-respect-user:append 前记录是否在底部,仅满足条件才滚
      //   (status running↔idle 反复切换时频繁触发的强制 scroll 是历史 bug 主因之一)
      const wasAtBottom = _isCardOverlayAtBottom(overlay);
      indicator = document.createElement('span');
      indicator.className = 'streaming-indicator';
      indicator.dataset.sessionId = String(sessionId);
      indicator.innerHTML = '<span class="spinner-icon" aria-hidden="true"></span>';
      targetParent.appendChild(indicator);
      if (wasAtBottom && targetParent === overlay) cardFollowScroll.request();
    } else if (indicator.parentElement !== targetParent || (overlay.lastElementChild !== indicator
        // 兜底行紧跟在「工作中」后面也算在末尾，不来回挪（W-H）。
        && !(overlay.lastElementChild?.classList?.contains('live-silence-line') && overlay.lastElementChild.previousElementSibling === indicator))) {
      targetParent.appendChild(indicator);
    }
    // 卡片内常驻短文案；完整上下文仍放 title，header 胶囊显示精确持续时长。
    const cardCount = overlay.querySelectorAll('.turn-card[data-turn-id]').length;
    const label = cardWorkingLabel(sess);
    const runtimeTruth = getSessionRuntimeTruth(sess);
    // （前台每轮都是这样）不算「启动」，直接显示工作中；只有进程真的还在启动或恢复（本窗口还没见它跑过一轮、或原生后端没连上）才显示启动中。
    if (runtimeTruth.state === RUNTIME_RUNNING || runtimeTruth.connection === 'connected') _cliWarmSessions.add(sess.id);
    const warm = _cliWarmSessions.has(sess.id);
    const pendingSubmit = sess && sess.cardWorkingSource === 'floating_input' && !warm;
    const starting = runtimeTruth.state === RUNTIME_STARTING && !warm;
    indicator.title = pendingSubmit || starting
      ? `${label} 正在接收输入…`
      : (cardCount === 0 ? `${label} 正在工作…` : `${label} 仍在工作，可能还会更新卡片`);
    indicator.setAttribute('aria-label', indicator.title);
    indicator.dataset.label = cardCount === 0
      ? (pendingSubmit || starting ? `${label} 启动中` : `${label} 工作中`)
      : (pendingSubmit || starting ? '启动中' : '工作中');
    // 结构化 Claude 与 Antigravity（agy-acp）均已持续刷新 _lastStreamEventAt，可准确计算静默时长并给出兜底行。
    if (sess && ['claude-stream-json', 'agy-acp'].includes(sess.runtimeBackend)) paintSilenceLine(sess, indicator, overlay, label);
    else overlay.querySelector(`.live-silence-line[data-session-id="${CSS.escape(sidStr)}"]`)?.remove();
  } else if (!isRunning && indicator) {
    overlay.querySelector(`.live-silence-line[data-session-id="${CSS.escape(sidStr)}"]`)?.remove();
    const runtimeTruth = getSessionRuntimeTruth(sess);
    if (isNativeAgent(sess) || [RUNTIME_WAITING, RUNTIME_COMPLETED, RUNTIME_FAILED, RUNTIME_DORMANT].includes(runtimeTruth.state)) {
      indicator.remove();
      return;
    }
    // 延迟 1.5s 移除（防 silence gap 闪烁）
    const timer = setTimeout(() => {
      _w16RemoveTimers.delete(sessionId);
      const ov = document.getElementById('msg-overlay');
      if (!ov) return;
      // 多方审查 P1：同样按 data-session-id 过滤，只 remove 自己 session 的 indicator
      const cur = ov.querySelector(`.streaming-indicator[data-session-id="${CSS.escape(sidStr)}"]`);
      if (!cur) return;
      // 二次确认：1.5s 后状态仍非 running 才真正移除
      const sess2 = sessions.get(sessionId);
      if (sessionId !== activeSessionId || !sess2 || sess2.status !== 'running' || currentView !== 'card') {
        cur.remove();
      }
    }, _W16_DELAYED_REMOVE_MS);
    _w16RemoveTimers.set(sessionId, timer);
  } else if (currentView !== 'card' && indicator) {
    // 不在卡片视图 → 立即移除（不延迟，因为根本看不见）
    indicator.remove();
  }
  if (!isRunning || currentView !== 'card') overlay.querySelector(`.live-silence-line[data-session-id="${CSS.escape(sidStr)}"]`)?.remove();
  // 回合结束：清掉这个会话的「最近可见内容」时间，下一轮从头算（agy 方 P1 跨轮旧时间）。
  if (!isRunning) _silenceVisible.delete(sessionId);
}

// 「绝不沉默」兜底行（W-H，结构化 Claude）：回合在跑、卡片 15 秒没有新可见内容时，在「工作中」下面写正在做什么、做了多久、
// 最近一步（只认本轮）；没有工具在跑且 3 分钟没有任何流事件、或工具在跑但 30 分钟没有任何流事件，才说「可能卡住」，
// 给「看后台」「停止」。只读卡片已有的回合与流事件时间。

function paintSilenceLine(sess, indicator, overlay, label) {
  const { silenceLine, visibleSignature } = require('./live-silence-line');
  const now = Date.now();
  const turns = window._sessionTurns ? [...window._sessionTurns.values()] : [];
  const sig = visibleSignature(turns);
  const truth = getSessionRuntimeTruth(sess);
  const startedAt = Number(sess.nativeRuntime?.startedAt) || Number(truth.startedAt) || Number(sess.runStartedAt) || 0;
  let seen = _silenceVisible.get(sess.id);
  // 换了一轮（开始时间变了）也从头算；切回这个会话时卡片重画，签名变了同样重算。
  if (!seen || seen.sig !== sig || seen.turn !== startedAt) { seen = { sig, at: now, turn: startedAt }; _silenceVisible.set(sess.id, seen); }
  const model = silenceLine({ now, startedAt, lastVisibleAt: seen.at, lastEventAt: Math.max(Number(sess._lastStreamEventAt) || 0, seen.at), turns, label });
  let line = overlay.querySelector(`.live-silence-line[data-session-id="${CSS.escape(String(sess.id))}"]`);
  if (!model) { line?.remove(); return; }
  if (!line) {
    line = document.createElement('div');
    line.className = 'live-silence-line';
    line.dataset.sessionId = String(sess.id);
    line.setAttribute('role', 'status');
    line.innerHTML = '<span class="live-silence-text"></span><span class="live-silence-acts">'
      + '<button type="button" class="live-silence-btn" data-silence-act="backstage" title="看 CLI 后台的原始输出">看后台</button>'
      + '<button type="button" class="live-silence-btn" data-silence-act="stop" title="中断当前这一轮">停止</button></span>';
    // 按这一行所属的会话操作（W-H 审查 P2：原来取全页第一个停止按钮，分屏时可能停错会话）。
    const owner = String(sess.id);
    line.addEventListener('click', event => {
      const act = event.target?.closest?.('[data-silence-act]')?.dataset.silenceAct;
      if (act === 'backstage') { if (activeSessionId === owner) document.getElementById('btn-backstage')?.click(); }
      else if (act === 'stop') {
        const cur = sessions.get(owner);
        if (cur?.runtimeBackend === 'claude-stream-json') void interruptNativeClaudeSession(owner);
        else ipcRenderer.send('terminal-input', { sessionId: owner, data: '\x03' });
      }
    });
  }
  if (line.previousElementSibling !== indicator) indicator.after(line);
  line.dataset.stuck = model.stuck ? '1' : '';
  const text = line.querySelector('.live-silence-text');
  if (text.textContent !== model.text) text.textContent = model.text;
}
// 卡片静止时也要走时：每 5 秒刷一次当前会话的「工作中」与兜底行（只动这两个元素）。
setInterval(() => {
  if (document.hidden || !activeSessionId || currentView !== 'card') return;
  const s = sessions.get(activeSessionId);
  if (s && isSessionCardWorking(s)) _updateStreamingIndicator(activeSessionId);
}, 5000);

// remember=false 用于「按会话恢复视图」这种回放场景：那不是用户在表达偏好，
// 不该反过来覆盖记忆。用户点切换按钮走默认的 remember=true。
function applyViewMode(mode, { remember = true, skipPreviousCardCapture = false } = {}) {
  sessionSplit?.leaveBackstage();
  // A native Claude session has a read-only backstage like Codex: engine output
  // is delivered to its terminal, input still goes through the composer
  // (terminal.onData ignores it). Forcing card view here made the 后台 button
  // do nothing.
  const previousView = currentView;
  const overlay = document.getElementById('msg-overlay');
  if (mode !== 'card' && _cardViewBottomRestoreRaf) {
    cancelAnimationFrame(_cardViewBottomRestoreRaf);
    _cardViewBottomRestoreRaf = null;
  }
  if (overlay && activeSessionId && !skipPreviousCardCapture
      && previousView === 'card' && mode !== 'card') {
    _cardOverlayFollowBottomBySession.set(activeSessionId, _isCardOverlayAtBottom(overlay));
  }
  currentView = mode;
  terminalCache.get(activeSessionId)?._codexBackstage?.setVisible(mode === 'pty');
  if (remember) rememberViewModeForSession(activeSessionId, mode);
  if (terminalPanelEl) terminalPanelEl.classList.toggle('card-view-active', mode === 'card');
  if (overlay) overlay.classList.toggle('hidden', mode !== 'card');
  // Selection mounts a new history view next. Measuring the outgoing cards
  // under the new session identity forces an unnecessary synchronous layout.
  if (!skipPreviousCardCapture) cardQuestionNavigator.refresh();
  cardMultiSelectController.setVisible(mode === 'card' && !!activeSessionId);
  syncBackstageButton(skipPreviousCardCapture ? !!activeSessionId : undefined);
  // 切到 PTY 时 refit xterm
  if (mode === 'pty' && typeof terminalCache !== 'undefined') {
    const cached = terminalCache.get(activeSessionId);
    if (cached && cached.fitAddon) {
      setCardHiddenTerminal(cached, false);
      setBehindCardsPaused(cached.terminal, false, { refresh: false });
      loadGpuRenderer(cached);
      scheduleVisibleTerminalRecovery(activeSessionId, cached, { pinBottom: false });
    }
  }
  if (mode === 'card' && BACKSTAGE_KEEPS_TERMINAL && typeof terminalCache !== 'undefined') {
    setBehindCardsPaused(terminalCache.get(activeSessionId)?.terminal, true);
  }
  if (mode === 'card' && !BACKSTAGE_KEEPS_TERMINAL && typeof terminalCache !== 'undefined') {
    unloadGpuRenderer(terminalCache.get(activeSessionId));
    setCardHiddenTerminal(terminalCache.get(activeSessionId), true);
  }
  // Spec 3 · W3 resume bug fix (b)：切到卡片时若历史从未全量加载过，
  // 主动 trigger load — 用 _cardHistoryHydratedSid 状态标记而非 DOM 检测，
  // 因为 turn-complete-event 可能已在 overlay 留了单张卡但历史并未 hydrate。
  if (mode === 'card' && overlay && typeof loadSessionHistoryToOverlay === 'function' && activeSessionId && !skipPreviousCardCapture) {
    if (_cardHistoryHydratedSid !== activeSessionId || previousView !== 'card') {
      // PTY output does not update the hidden card DOM. Refresh on return,
      // preserving existing cards and the user's scroll intent.
      loadSessionHistoryToOverlay(activeSessionId, { incremental: _cardHistoryHydratedSid === activeSessionId }).then(r => {
        if (r && r.mounted > 0) _cardHistoryHydratedSid = activeSessionId;
      }).catch(err => {
        console.warn('[applyViewMode card] auto-load failed:', err);
      });
    }
  }
  // Spec 3 · W15：切到 card 立即 sync streaming indicator（active session 可能正在 running）；
  // 切到 PTY 立即移除（_updateStreamingIndicator 内部 currentView !== 'card' 分支处理）。
  if (activeSessionId && typeof _updateStreamingIndicator === 'function') {
    _updateStreamingIndicator(activeSessionId);
  }
  if (!skipPreviousCardCapture) updateFloatingBarState();
  if (overlay && mode === 'card' && previousView !== 'card'
      && _cardOverlayFollowBottomBySession.get(activeSessionId) === true) {
    // updateFloatingBarState re-enables the 31px card footer. That shrinks the
    // message viewport after the old scrollTop was restored and otherwise
    // leaves the newest question partially behind the footer. Preserve user
    // intent: only re-pin when they were already following the bottom before
    // leaving card view; a reader who scrolled up stays exactly where they were.
    const pinBottom = () => cardFollowScroll.request();
    const restoreSessionId = activeSessionId;
    pinBottom();
    if (_cardViewBottomRestoreRaf) cancelAnimationFrame(_cardViewBottomRestoreRaf);
    _cardViewBottomRestoreRaf = requestAnimationFrame(() => {
      _cardViewBottomRestoreRaf = null;
      if (currentView === 'card' && activeSessionId === restoreSessionId) pinBottom();
    });
  }
}

function clearRuntimeTruthExpiryTimer(sessionId) {
  const timer = _runtimeTruthExpiryTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  _runtimeTruthExpiryTimers.delete(sessionId);
}

function observeSessionRuntime(sessionOrId, observation, options = {}) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!session) return { applied: false, reason: 'missing-session' };
  const result = applySessionRuntimeObservation(session, observation, options);
  if (!result.applied) return result;
  clearRuntimeTruthExpiryTimer(session.id);
  if (!result.truth || !result.truth.expiresAt) return result;
  const sequence = result.truth.sequence;
  const delay = Math.max(0, result.truth.expiresAt - Date.now() + 5);
  const timer = setTimeout(() => {
    _runtimeTruthExpiryTimers.delete(session.id);
    const latest = sessions.get(session.id);
    if (!latest || latest !== session || !latest.runtimeTruth || latest.runtimeTruth.sequence !== sequence) return;
    if (Date.now() < Number(latest.runtimeTruth.expiresAt || 0)) return;
    const expiredSource = latest.runtimeTruth.source || 'runtime-observation';
    latest._agentWorking = null;
    latest._runSource = null;
    latest.cardWorkingSince = null;
    latest.cardWorkingSource = null;
    latest.runStartedAt = null;
    applySessionRuntimeObservation(latest, {
      state: RUNTIME_UNKNOWN,
      source: `expired:${expiredSource}`,
      confidence: CONFIDENCE_NONE,
      observedAt: Date.now(),
      reason: 'observation-expired',
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(latest.id);
    scheduleSessionListRender();
  }, delay);
  _runtimeTruthExpiryTimers.set(session.id, timer);
  return result;
}

function recoverVisibleActiveTerminalSurface() {
  // Chromium can evict an xterm Canvas/WebGL surface while the Hub window is
  // hidden without changing the terminal's geometry. ResizeObserver therefore
  // has nothing to report when the window returns, even though the logical
  // buffer is still complete. Repaint only the visible PTY; do not move the
  // user's scroll position.
  if ((currentView !== 'pty' && !sessionSplit?.isBackstage()) || activeMeetingId || !activeSessionId) return false;
  const cached = terminalCache.get(activeSessionId);
  if (!cached || !cached.fitAddon) return false;
  scheduleVisibleTerminalRecovery(activeSessionId, cached, { pinBottom: false });
  return true;
}

// 用捕获阶段：「后台」按钮挂在输入框条里，输入框条自己 stopPropagation 挡住了冒泡（照 composer-tools-menu 的做法）。
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('#btn-backstage');
  if (btn && !btn.hidden && sessionSplit?.isBackstage()) {
    sessionSplit.leaveBackstage(); syncBackstageButton(); return;
  }
  if (btn && !btn.hidden && sessionSplit?.isSecondaryFocused()) {
    sessionSplit.secondary().toggleMode();
    syncBackstageButton();
    return;
  }
  if (btn && !btn.hidden && activeSessionId && !currentAppToolbarView()) {
    const plan = backstageChannelPlan(activeSessionId);
    if (plan.action === 'handback') { void channelTakeover(activeSessionId, 'structured'); syncBackstageButton(); return; }
    // 审查 P1-1：「取消交回」只撤销登记，终端仍是写入方，画面留在真实终端，不切到卡片。
    if (plan.action === 'cancel') { void channelUi.takeover(activeSessionId, 'cancel').then(() => syncBackstageButton()); syncBackstageButton(); return; }
    applyViewMode(currentView === 'pty' ? 'card' : 'pty');
    if (currentView === 'pty') noteBackstageOpen(activeSessionId);
  } else if (btn) {
    noteBackstageOpen(activeSessionId, { ignored: btn.hidden ? 'button-hidden' : !activeSessionId ? 'no-session' : `page:${currentAppToolbarView()}` });
  }
}, true);
// （<数据目录>/logs/window-events.log，远程直查能读到），1.5 秒后记终端层是不是真的在屏幕上、有没有内容。
// 只在用户点「后台」时记，不含终端里的文字。
function noteBackstageOpen(sessionId, { ignored = '' } = {}) {
  const send = detail => { try { ipcRenderer.send('hub:page-window-event', { event: 'backstage', view: currentView, sessions: sessions.size, ...detail }); } catch {} };
  const s = sessionId ? sessions.get(sessionId) : null;
  const base = { session: String(sessionId || '').slice(0, 8), kind: s ? s.kind : null, pool: s && s.codeagentPoolAccount ? 'pool' : s ? 'personal' : null, dpr: window.devicePixelRatio };
  if (ignored) { send({ ...base, ignored }); return; }
  setTimeout(() => {
    try {
      const t = terminalCache.get(sessionId);
      const el = t && t.container;
      const r = el ? el.getBoundingClientRect() : null;
      const hit = r && r.width ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
      let lines = 0;
      try { const b = t.terminal.buffer.active; for (let i = 0; i < b.length; i += 1) if (b.getLine(i)?.translateToString(true).trim()) lines += 1; } catch {}
      send({ ...base, active: activeSessionId === sessionId, nowView: currentView, cached: !!t, display: el ? getComputedStyle(el).display : null,
        size: r ? `${Math.round(r.width)}x${Math.round(r.height)}` : null, hitTerminal: !!(hit && el && el.contains(hit)), hitWhat: hit && !(el && el.contains(hit)) ? String(hit.id || hit.className || hit.tagName).slice(0, 60) : null,
        grid: t && t.terminal ? `${t.terminal.cols}x${t.terminal.rows}` : null, lines, renderer: t ? (t._rendererMode || null) : null, hydrated: t ? !!t._hydrated : null });
    } catch (error) { send({ ...base, error: String(error && error.message || error).slice(0, 120) }); }
  }, 1500);
}

// T10 placeholder: "切到 PTY 视图" link
document.addEventListener('click', (e) => {
  const starter = e.target.closest && e.target.closest('[data-welcome-prompt]');
  if (starter) {
    const box = starter.closest('.terminal-panel')?.querySelector('.floating-input-box');
    if (box) {
      if (!box.textContent.trim() && !box.querySelector('img, [data-file-path]')) {
        box.textContent = starter.dataset.welcomePrompt;
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
      box.focus();
      const range = document.createRange();
      range.selectNodeContents(box); range.collapse(false);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    }
    return;
  }
  const a = e.target.closest && e.target.closest('[data-action="switch-to-pty"]');
  if (!a) return;
  e.preventDefault();
  if (typeof applyViewMode === 'function') applyViewMode('pty');
});

// 卡片层要按 header / 输入栏的**实测**高度让位，不能写死常量。
// 详见 styles/card-view.css 里 .msg-overlay 的注释。
// 输入栏自己的子元素，加上挂在内容栈里、绝对定位浮在输入栏上方的提示带（Claude 操作区、终端「等你操作」）：
// 都算进输入栏占位，对话区和右侧问题目录才会让开，不被提示带盖住最后几行（2026-12-07）。
function floatingBarChromeParts(bar) {
  return [...bar.children, ...bar.querySelectorAll(':scope > .fi-content-stack > .codex-native-controls')];
}

// 右下角小提示（提示栈、重启细条）避开输入栏和它上方的提示带：输入栏伸到右下角时，把提示抬到它们上方 10px。
function syncCornerNoticeLift() {
  let lift = 0;
  for (const bar of document.querySelectorAll('.floating-input-bar.visible')) {
    // 折叠的输入栏高度为 0 但展开按钮和待批卡片还在：按仍然可见的部分算，不整条跳过。
    if (!bar.isConnected || getComputedStyle(bar).display === 'none') continue;
    const rect = bar.getBoundingClientRect();
    // 提示最宽约 440px 贴右边：输入栏右边不进这一段就碰不到，不用抬。
    if (rect.right < window.innerWidth - 440) continue;
    let top = rect.top;
    for (const part of floatingBarChromeParts(bar)) {
      if (getComputedStyle(part).display === 'none') continue;
      const box = part.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) top = Math.min(top, box.top);
    }
    lift = Math.max(lift, Math.ceil(window.innerHeight - top + 10));
  }
  // 上限：提示上方至少留 240px（顶栏 + 一条提示），矮窗口里宁可压住提示带上沿，也不把提示顶出窗口、点不到 ×。
  lift = Math.min(lift, Math.max(0, window.innerHeight - 240));
  document.documentElement.style.setProperty('--hub-corner-lift', `${lift}px`);
}

function measureFloatingBarVisualHeight(bar) {
  if (!bar || bar.classList.contains('composer-is-collapsed')) return 0;
  const barRect = bar.getBoundingClientRect();
  let top = barRect.top;
  let bottom = barRect.bottom;
  for (const child of floatingBarChromeParts(bar)) {
    if (getComputedStyle(child).display === 'none') continue;
    const rect = child.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.bottom);
  }
  return Math.ceil(Math.max(0, bottom - top));
}

// Submission receipts remain internal; receipt uncertainty never creates a banner.
const { beginPromptDelivery, applyPromptReceipt } = require('./prompt-delivery-state.js');
const floatingPromptDeliveries = new Map();

function updateFloatingPromptReceipt(receipt) {
  if (!receipt?.sessionId) return;
  const state = floatingPromptDeliveries.get(receipt.sessionId);
  if (!applyPromptReceipt(state, receipt)) return;
  paintNativePromptReceipts(receipt.sessionId);
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId !== receipt.sessionId) continue;
    clearFloatingInputStuck(bar);
  }
}

ipcRenderer.on('session:prompt-receipt', (_event, receipt) => updateFloatingPromptReceipt(receipt));

ipcRenderer.on('session:command-updated', (_event, event) => {
  requestCardIncrementalRefresh(event.sessionId, { reason: 'command' });
});

ipcRenderer.on('native-agent-item', (_event, event) => {
  // 兜底行「可能卡住」的依据：最近一次收到流事件（任何来源、任何回合，含后台活动）。
  { const s = sessions.get(event.sessionId); if (s) s._lastStreamEventAt = Date.now(); }
  if (event.source === 'claude-stream-json') {
    recordNativeContent(sessions.get(event.sessionId), event);
    requestCardIncrementalRefresh(event.sessionId, { reason: 'native-item' });
  }
});

function paintNativePromptReceipts(sessionId) {
  const session = sessions.get(sessionId);
  if (!['codex-app-server', 'claude-stream-json', 'acp', 'agy-acp'].includes(session?.runtimeBackend)) return;
  const local = floatingPromptDeliveries.get(sessionId);
  for (const card of document.querySelectorAll('.turn-card.user[data-submission-id]')) {
    if (card.dataset.sessionId !== sessionId) continue;
    const id = card.dataset.submissionId;
    const target = card.querySelector('.turn-prompt-receipt');
    if (!target) continue;
    const text = promptReceipt(session, id, { authoritative: card.dataset.receiptAuthoritative === 'true',
      deliveryStatus: card.dataset.deliveryStatus,
      local: local?.clientSubmissionId === id ? local : null });
    // U1 底线 4：时间旁小标——正常送达只画 ✓，悬停看原回执；异常给短小标。
    const badge = receiptBadge(text);
    if (!badge) continue;
    if (target.textContent !== badge.mark) target.textContent = badge.mark;
    if (target.title !== badge.title) { target.title = badge.title; target.setAttribute('aria-label', badge.title); }
    if (target.dataset.tone !== badge.tone) target.dataset.tone = badge.tone;
  }
}

function clearFloatingInputStuck(bar) {
  if (!bar) return;
  const existing = bar.querySelector('.fi-stuck');
  if (existing) existing.remove();
}

function reportFloatingSendFailure(sessionId, inputBox, text, reason) {
  const restored = !!inputBox && !readContenteditablePlainText(inputBox) && !!text;
  if (restored) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
  showToast(`发送失败：${reason}。${restored ? '原文已放回输入框；' : ''}请先在终端核对是否已收到，再决定是否重发`, 'error');
}

function lockFloatingInputBarGeometry(bar) {
  if (!bar) return 0;
  const height = Math.ceil(bar.getBoundingClientRect().height || bar.offsetHeight || 0);
  if (height <= 0) return 0;
  bar.style.setProperty('--fi-layout-h', `${height}px`);
  bar.classList.add('geometry-locked');
  return height;
}

function observeTerminalPanelChrome(panel, bar) {
  if (!panel) return null;
  const header = panel.querySelector('.terminal-header');
  const apply = () => {
    // ResizeObserver can deliver an old session's callback after a switch.
    if (bar && bar.parentNode !== panel) return;
    // offsetHeight 含 border，正是 overlay 需要让开的实际占位。
    // 输入栏 display:none（只读会话）时自然是 0，overlay 就能铺到底。
    panel.style.setProperty('--term-header-h', `${header ? header.offsetHeight : 0}px`);
    panel.style.setProperty('--fi-bar-h', `${measureFloatingBarVisualHeight(bar)}px`);
    if (typeof syncCornerNoticeLift === 'function') syncCornerNoticeLift();
  };
  apply();
  if (typeof ResizeObserver !== 'function') return { disconnect() {} };
  const observer = new ResizeObserver(apply);
  if (header) observer.observe(header);
  if (bar) {
    observer.observe(bar);
    for (const child of floatingBarChromeParts(bar)) observer.observe(child);
  }
  return observer;
}

// ── T1 冷杉 v2 · composer 的几个共用小工具 ──────────────────────────────────

// CLI 的输入框以下全是 TUI 装饰（Codex 会在提示符下面再画一行
// 「<模型> <档位> · Context N% left · <cwd>」，Claude 有快捷键提示），
// 它们不是 AI 说的话。2026-09-07 实测：Codex 真问出「你选择 A 还是 B？」时，
// isWaitingForUser 从末尾往回找到的第一句「有意义的话」是那行状态栏，
// 于是判定 waiting=false —— 检测器本身没错，是喂给它的尾巴里混进了装饰。
// 这里在**输入框那一行**把尾巴切断，只把它上面的输出交给同一个检测器
// （实现搬到 composer-live-question.js 的 tailAboveCliPrompt，2026-11-23）。

// 「等你回答」的第二个证据来源。
//
// 会话级的 attention 信号（sessionNeedsUserInput 读取）目前
// **只有 Claude 的回合结束路径会点亮**：onReplyCompleteFromHook 里跑一次
// isWaitingForUser。Codex 那条 transcript 完成路径不调用它，所以 Codex 真的问了
// 「你选择 A 还是 B？」时，会话状态只是「已完成未读」，composer 只能说「已就绪」
// （2026-09-07 评审实测复现）。
//
// 修 attention 管线要动 Codex 的回合完成路径，那在本车道的文件边界之外；
// 这里在 composer 自己这一层，对**当前终端画面**跑同一个现成检测器
// （terminal-activity-monitor 的 isWaitingForUser，认 y/N 确认、编号选择题、
// 问号结尾三种），只影响 composer 显示，不改会话的全局 attention 状态。
// 侧栏因此仍不会为 Codex 的提问亮灯 —— 那是另一张卡的事。
function detectComposerLiveQuestion(session, runtime) {
  if (isNativeAgent(session)) return null;
  if (!session || !runtime) return null;
  // 已经被权威信号标成「等你输入」的，用不着再猜。
  if (sessionNeedsUserInput(session)) return null;
  // 只在「这一轮已经结束」的状态下探测：跑着的时候屏幕上的问号多半是它自己在思考。
  if (![RUNTIME_COMPLETED, RUNTIME_IDLE, RUNTIME_UNKNOWN].includes(runtime.state)) return null;
  if (!isAiRuntimeSession(session)) return null;
  try {
    // 切尾巴、Antigravity 回显消息与分隔线的处理在 composer-live-question.js（2026-11-23），内部仍调 isWaitingForUser(tail)。
    const probe = require('./composer-live-question').composerQuestionVerdict(session.kind, extractTailLines(session.id, 40));
    if (!probe) return null;
    const { verdict, tail } = probe;
    // An idle, unused CLI can display a suggested question in its welcome
    // screen. Keep real startup confirmations/choices, but don't call that
    // suggestion an assistant reply awaiting an answer.
    if (verdict.reason === 'question'
        && require('../core/session-history-state').isFreshSession(session)) return null;
    return {
      waiting: true,
      reason: verdict.reason || null,
      // Codex 用 • 起句，它不在检测器的 AI 标记集合里，会跟着进摘要。
      text: String(verdict.text || '').replace(/^[•·‣▪◦]+\s*/, ''),
      // 只有检测器自己判定是「选择题」时才去解析编号选项；问号结尾那种情况下
      // 屏幕尾巴上的数字多半是正文，解析出来会变成点了会答错的按钮。
      screen: verdict.reason === 'choice' ? tail.slice(-12).join('\n') : '',
    };
  } catch (error) {
    console.warn('[composer] live question probe failed:', error && error.message);
    return null;
  }
}

// 「查看上一轮 ↑」：卡片视图滚到最后一张卡，PTY 视图回到终端底部。
function scrollToLatestTurn(terminal) {
  const overlay = document.getElementById('msg-overlay');
  if (currentView === 'card' && overlay && !overlay.classList.contains('hidden')) {
    const cards = overlay.querySelectorAll(':scope > .turn-card');
    const last = cards[cards.length - 1];
    if (last) {
      cardFollowScroll.pause();
      const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      last.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
      return true;
    }
  }
  if (terminal && typeof terminal.scrollToBottom === 'function') {
    if (navigateCodexTranscript(sessions.get(activeSessionId), terminal, 'bottom')) return true;
    terminal.scrollToBottom();
    return true;
  }
  return false;
}

// 「重连」：复用右键菜单那条恢复动作，休眠走唤醒、其余走 restart-session。
// 这里不新造第三条恢复路径 —— 多一条就多一处会和主进程对不上的状态机。
const reconnectBusySessions = new Set();
async function reconnectSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  // 绝不弹 alert：模态弹窗会把渲染进程整个冻住，连后续的重试都点不了。
  // 失败信息直接写回状态行，用户就地能看到、也能再点一次。
  const failed = (message) => {
    const base = (session._processLost && session._processLost.reason) || 'CLI 进程已退出';
    session._processLost = { reason: `${base}；重连失败：${message}`, at: Date.now() };
    // 状态行之外再弹一条：用户刚点过按钮，眼睛在找结果，失败原因不能只悄悄写回（P1-1）。
    if (typeof showToast === 'function') showToast('重连失败：' + message, 'error');
    if (typeof updateFloatingBarState === 'function') updateFloatingBarState();
    scheduleSessionListRender();
  };
  try {
    if (session.status === 'dormant') {
      const resumed = await resumeDormantSession(sessionId, { forceScrollBottom: true });
      if (!resumed) { failed('会话唤醒没有返回结果'); return; }
      // 唤醒成功：把“进程丢了”这笔销掉，否则它会随着会话对象一直带着，
      // 下一次真休眠时输入框会拿一条陈年的退出码当原因念出来。
      const revived = sessions.get(sessionId);
      if (revived) delete revived._processLost;
      if (typeof updateFloatingBarState === 'function') updateFloatingBarState();
      return;
    }
    const result = await ipcRenderer.invoke('restart-session', sessionId);
    if (result && result.ok === false) failed(result.message || '会话重启失败');
  } catch (error) {
    failed(error && error.message ? error.message : String(error));
  }
}

// 换场景（输入框「场景」按钮，2026-10-13）：一律新开一个同设置的会话，场景记在 purpose 上（core/session-scenes.js）。
//   还没开聊：草稿带过去，空会话收起；已经聊过：输入框放好对原会话的引用，原会话保留。
// 新会话的 id 由这里先定好，草稿在会话建出来之前就放进去，输入框一挂上就能看到。
async function switchSessionScene(sessionId, sceneId, inputBox, { fresh }) {
  const alertError = message => require('./ui-feedback').showHubAlert(message, { document });
  const s = sessions.get(sessionId);
  if (!s) return;
  let draft = inputBox && inputBox.isConnected ? readContenteditablePlainText(inputBox).trim() : '';
  if (!fresh) {
    let result;
    try { result = await ipcRenderer.invoke('session-reference:resolve', { sessionId }); }
    catch (error) { result = { ok: false, message: error.message }; }
    if (!result?.ok) { alertError('换场景失败：没拿到这段聊天的记录（' + (result?.message || result?.error || '未知原因') + '）'); return; }
    const line = require('../core/session-reference.js').buildReferenceText({ title: s.title || result.title, kind: s.kind, path: result.path, bytes: result.bytes, cardPath: result.cardPath });
    draft = line + '\n' + (draft ? draft + '\n' : '');
  }
  const newId = require('crypto').randomUUID();
  if (draft) floatingInputDrafts.set(newId, draft);
  const purpose = require('../core/session-scenes').scenePurpose(sceneId);
  const opts = {
    id: newId, cwd: s.cwd,
    ...(s.workspaceLabel ? { workspaceLabel: s.workspaceLabel } : {}),
    ...(s.currentModel?.id ? { model: s.currentModel.id } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.codexProfile ? { codexProfile: s.codexProfile } : {}),
    // A new scene is a new conversation: keep its chosen account, never reuse
    // the previous conversation's private runtime/history directory.
    ...(s.claudeProfile ? {claudeProfile:s.claudeProfile, claudeAccountSwitchable:true} : {}),
    ...(typeof s.claudeAutoSwitch === 'boolean' ? {claudeAutoSwitch:s.claudeAutoSwitch} : {}),
    ...(typeof s.fastMode === 'boolean' ? { fastMode: s.fastMode } : {}),
    ...(s.codexSpeedTier ? { codexSpeedTier: s.codexSpeedTier } : {}),
    ...(s.deepseekRoute ? { deepseekRoute: s.deepseekRoute } : {}),
    ...(typeof s.contextMax === 'number' ? { contextMax: s.contextMax } : {}),
    ...(purpose ? { purpose } : {}),
  };
  try {
    await ipcRenderer.invoke('create-session', { kind: String(s.kind || '').replace(/-resume$/, ''), opts });
  } catch (error) {
    floatingInputDrafts.delete(newId);
    alertError('换场景失败：' + String(error && error.message || error).replace(/Error invoking remote method '[^']+': (?:Error: )?/, ''));
    return;
  }
  if (fresh) {
    clearFloatingInputDraft(sessionId);
    // 空会话没有任何历史，直接删掉（「关闭」在 Hub 里是休眠，会留在左侧占一行）
    try {
      const result = await ipcRenderer.invoke('delete-session', sessionId);
      if (!result?.ok) console.warn('[scene] 收起空会话失败：', result?.message || result?.error);
      else {
        // 与右键「永久删除」相同：主进程按进程结束发来的 session-closed 会把它标成「进程已退出」留在左侧，这里一并清掉
        sessions.delete(sessionId);
        scheduleSessionListRender();
        schedulePersist();
      }
    } catch (error) { console.warn('[scene] 收起空会话失败：', error.message); }
  }
}

// 「引用会话」：选会话或群聊 → 主进程返回它的聊天记录 md（落后于原始记录才先刷新）→ 在输入框末尾追加一行引用。
// 失败走 showHubAlert 挡住人，不能静默；成功只给轻提示，且绝不替用户按发送。
async function referenceSessionIntoInput(sessionId, inputBox, button, options = {}) {
  const isCurrent = options.isCurrent || (() => inputBox.isConnected);
  const saveDraft = options.saveDraft || (() => saveFloatingInputDraft(sessionId, inputBox));
  const { openSessionPicker, showForkToast } = require('./groupchat-fork-ui.js');
  const { buildReferenceText } = require('../core/session-reference.js');
  const alertError = message => require('./ui-feedback').showHubAlert(message, { document });
  let rows;
  try {
    rows = await ipcRenderer.invoke('session-reference:list', {
      excludeSessionId: sessionId,
      excludeMeetingId: options.excludeMeetingId || '',
    });
  } catch (error) {
    alertError('读取会话清单失败：' + error.message);
    return;
  }
  if (!isCurrent()) return;
  openSessionPicker({
    document,
    rows: Array.isArray(rows) ? rows : [],
    title: '引用会话 / 群聊',
    hint: '把所选会话或群聊的聊天记录路径插入输入框，接收消息的 AI 会自己去读；可跨 Claude / Codex，不会自动发送。',
    emptyLabel: '没有其他会话或群聊可引用。',
    onPick: async (row) => {
      if (!isCurrent()) return;
      if (button) { button.disabled = true; button.textContent = '引用中…'; }
      try {
        const result = await ipcRenderer.invoke('session-reference:resolve', row.kind === 'meeting'
          ? { meetingId: row.meetingId }
          : { sessionId: row.id });
        if (!result?.ok) { alertError('引用失败：' + (result?.message || result?.error || '未知原因')); return; }
        if (!inputBox.isConnected || !isCurrent()) return;
        const line = buildReferenceText({ title: row.title || result.title, kind: row.kind, path: result.path, bytes: result.bytes, cardPath: result.cardPath });
        appendToContenteditable(inputBox, `${line}\n`);
        saveDraft();
        inputBox.dispatchEvent(new Event('input', { bubbles: true }));
        inputBox.focus();
        showForkToast(document, result.fresh
          ? `已引用「${row.title || result.title || (row.kind === 'meeting' ? '未命名群聊' : '未命名会话')}」，补充你的要求后发送`
          : '已引用；源会话最新的内容可能还没写进记录（例如正在回答中）');
      } catch (error) {
        alertError('引用失败：' + error.message);
      } finally {
        if (button) { button.disabled = false; button.textContent = '引用会话'; }
      }
    },
  });
}

// Single interrupt path for native Claude seats: the ■ button, the terminal's
// Ctrl+C and the group-member stop all have to mean the same thing. Only the
// engine's terminal_reason confirms an interrupt, so a rejected *request* is
// the only thing worth reporting here.
async function interruptNativeClaudeSession(sessionId) {
  try {
    const result = await ipcRenderer.invoke('claude-native:interrupt', { sessionId });
    if (!result?.ok) throw new Error(result?.error || result?.message || '停止请求未确认');
    return true;
  } catch (error) {
    showToast('停止失败：' + error.message, 'error');
    return false;
  }
}

// Electron 41 起 File.path 被删，拖拽也要走 webUtils.getPathForFile。
function droppedFilePath(file) {
  if (!file) return '';
  if (webUtils && typeof webUtils.getPathForFile === 'function') {
    try {
      const resolved = webUtils.getPathForFile(file) || '';
      if (resolved) return resolved;
    } catch { /* 落回 file.path */ }
  }
  return String(file.path || '');
}

// 停止键的可见性判据与改版前一字不差：PTY 字节活动是个有用的状态兜底，
// 但不足以给一个 AI 会话亮出破坏性的 Ctrl+C，必须有权威/强/语义证据。
// Antigravity 结构化会话工作中可直接插话：与 core/agy-acp-session.js canSteer 同一判据（待发队列为空、没有待批的权限请求）。
function agySteerable(session) {
  const rt = session?.nativeRuntime;
  return require('./runtime-backend').isAgyAcp(session) && !(rt?.queued || []).length && !(rt?.requests || []).length
    && rt?.cancellation?.status !== 'pending';
}
function composerStopAllowed(session, runtimeTruth) {
  if (!session) return false;
  const truth = runtimeTruth || getSessionRuntimeTruth(session);
  const confidence = truth && truth.confidence;
  return !isAiRuntimeSession(session)
    || [CONFIDENCE_AUTHORITATIVE, CONFIDENCE_STRONG, CONFIDENCE_SEMANTIC].includes(confidence);
}

// 思考档的可选项按**模型**取，不写死一份：codex 的 models_cache.json 里
// gpt-5.6-sol 到 ultra、gpt-5.5 只到 xhigh。目录几乎不变，按 slug 记一份就够。
const _codexEffortCache = new Map();
// Levels the engine itself accepts for /effort, measured on Claude Code 2.1.269.
const CLAUDE_COMPOSER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'auto'];

function composerSupportedEfforts(session) {
  // Antigravity 结构化：引擎报了思考档配置项就用引擎实时档位（P0-1）；没报或在终端里才回落下面的静态型号表。
  if (session?.runtimeBackend === 'agy-acp' && require('../core/acp-model-catalog').acpThoughtOption(session)) return require('../core/acp-model-catalog').acpThoughtChoices(session).map(o => o.value);
  if (session?.runtimeBackend === 'acp' || (session?.agentRuntime === 'pty' && /^deepseek-acp(?:-resume)?$/.test(session.kind))) return require('../core/acp-model-catalog').acpThoughtChoices(session).map(o => o.value);
  const kind = String((session && session.kind) || '').replace(/-resume$/i, '').toLowerCase();
  // A native Claude session changes effort over its own command channel, so the
  // chip is live there; a PTY session still cannot and stays static.
  if (session?.runtimeBackend === 'claude-stream-json') return CLAUDE_COMPOSER_EFFORTS;
  // PTY Claude：经 /effort 命令切换，以 transcript 确认（core/claude-pty-effort.js）。
  if (kind === 'claude' && require('../core/agent-runtime-mode').isPtyAgentSession(session)) return require('../core/claude-pty-effort').PTY_CLAUDE_EFFORTS;
  if (kind === 'gemini') {
    const { parseModelEffort } = require('../core/antigravity-config');
    const slug = String((session.currentModel && session.currentModel.id) || '').trim();
    const { base } = parseModelEffort(slug);
    if (!base) return null;
    const list = (Array.isArray(session._antigravityModelOptions) && session._antigravityModelOptions.length)
      ? session._antigravityModelOptions
      : require('../core/model-options').modelOptionsFor('gemini');
    const order = ['low', 'medium', 'high', 'xhigh', 'max'];
    const found = new Set();
    for (const opt of list || []) {
      const parsed = parseModelEffort(opt?.id);
      if (parsed.base.toLowerCase() === base.toLowerCase() && parsed.effort) found.add(parsed.effort);
    }
    const sorted = order.filter(level => found.has(level));
    return sorted.length ? sorted : null;
  }
  if (kind !== 'codex') return null;
  const slug = String((session.currentModel && session.currentModel.id) || '').trim();
  if (!slug) return null;
  const webRoute = require('../core/chatgpt-web-models').chatgptWebRoute(slug);
  if (webRoute) return [webRoute.effort];
  if (_codexEffortCache.has(slug)) return _codexEffortCache.get(slug);
  let efforts = null;
  try { efforts = describeCodexModelTuning(slug).efforts || null; }
  catch (error) { console.warn('[composer] codex effort catalog unavailable:', error && error.message); }
  _codexEffortCache.set(slug, efforts);
  return efforts;
}

function mountFloatingInput(sessionId, termContainer, terminal, pane = {}) {
  const bar = document.createElement('div');
  bar.className = 'floating-input-bar';
  const commandFeedback = require('./codex-command-feedback').createCodexCommandFeedback(document, bar);
  let commandFeedbackSequence = 0;
  bar.dataset.sessionId = sessionId;
  const codexControls = createCodexNativeControls({
    sessionId, invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    openExternal: url => shell.openExternal(url), takeover: to => channelTakeover(sessionId, to),
    // 待发送细条的 ×：自己打的话撤回到输入框（已有草稿就接在后面），光标放到末尾，不丢字。
    restoreDraft: text => {
      const current = readContenteditablePlainText(inputBox).trim();
      replaceContenteditableText(inputBox, current ? current + '\n' + text : text);
      placeCaretAtContenteditableEnd(inputBox);
      saveFloatingInputDraft(sessionId, inputBox);
      inputBox.focus();
    },
  });
  bar.append(codexControls.element);
  { const s0 = sessions.get(sessionId); terminal.options.disableStdin = channelUi.statusFor(s0).channel ? !channelTerminalWritable(sessionId) : isNativeAgent(s0); }

  // ↑/↓ 召回发过的消息。模块缺席（脚本没加载）时整块功能静默关闭，
  // 输入框其余行为一字不变 —— 历史是增强，不该成为新的单点故障。
  const historyApi = (typeof window !== 'undefined' && window.FloatingInputHistory) || null;
  const inputHistory = historyApi
    ? historyApi.createFloatingInputHistory({ storage: window.localStorage })
    : null;
  const historyCursor = inputHistory
    ? inputHistory.createCursor(sessionId)
    : { isBrowsing: () => false, older: () => null, newer: () => null, reset() {}, invalidate() {} };
  let applyingHistory = false;
  function applyHistoryText(text) {
    applyingHistory = true;
    try {
      if (pasteChips.hasPasteMarkers(text)) pasteChips.renderComposerValue(inputBox, text, { document });
      else replaceContenteditableText(inputBox, text);
      placeCaretAtContenteditableEnd(inputBox);
      saveFloatingInputDraft(sessionId, inputBox);
    } finally {
      applyingHistory = false;
    }
  }

  const inputBox = document.createElement('div');
  inputBox.className = 'floating-input-box';
  inputBox.contentEditable = 'true';
  inputBox.setAttribute('data-placeholder', '输入消息…');
  if ((isNativeSession(sessions.get(sessionId)) || isPtyAgentSession(sessions.get(sessionId))) && !floatingInputDrafts.has(sessionId)) {
    try { const saved=localStorage.getItem('codex-native-draft:'+sessionId);if(saved)floatingInputDrafts.set(sessionId,saved); }
    catch(error){console.warn('[codex-draft] read failed:',error.message);}
  }
  if (!floatingInputDrafts.has(sessionId) && (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json' || isPtyAgentSession(sessions.get(sessionId)))) {
    try {
      const saved = localStorage.getItem('hub.claude-native.draft.v1:' + sessionId);
      if (saved) floatingInputDrafts.set(sessionId, saved);
    } catch (error) { showToast('草稿读取失败：' + error.message, 'error'); }
  }
  if (floatingInputDrafts.has(sessionId)) {
    restoreComposerText(sessionId, inputBox, floatingInputDrafts.get(sessionId));
  }
  // 输入框一建好就接上草稿库：上次没发的字（含 Hub 重启前的）回到框里，之后每次改动自动保存。
  attachNativeDraft(sessionId, inputBox);

  const bridgeToolbar = document.createElement('div');
  bridgeToolbar.className = 'fi-bridge-toolbar';
  bridgeToolbar.setAttribute('aria-label', '会话工具');
  const toolbarSession = sessions.get(sessionId);
  if (toolbarSession && supportsForkSession(toolbarSession)) {
    const branchBtn = document.createElement('button');
    branchBtn.type = 'button';
    branchBtn.className = 'fi-bridge-fork';
    branchBtn.textContent = '分支';
    branchBtn.title = '创建继承当前上下文的独立会话 (Ctrl+Shift+B)';
    branchBtn.setAttribute('aria-label', '创建当前会话分支');
    branchBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void keyboardShortcuts.forkSession(sessionId);
    });
    bridgeToolbar.appendChild(branchBtn);
  }
  // 引用会话：跨 CLI（Claude ↔ Codex）拿另一个会话的上下文。只往输入框写一行
  // 聊天记录 md 的路径，由目标 agent 自己去读；不自动发送。见 core/session-reference.js。
  const referenceBtn = document.createElement('button');
  referenceBtn.type = 'button';
  referenceBtn.className = 'fi-bridge-reference';
  referenceBtn.textContent = '引用会话';
  referenceBtn.title = '选一个会话或群聊，把它的聊天记录路径插入输入框，让当前 AI 读取其上下文（可跨 Claude / Codex / Antigravity）';
  referenceBtn.setAttribute('aria-label', '引用其他会话或群聊的上下文');
  referenceBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    void referenceSessionIntoInput(sessionId, inputBox, referenceBtn);
  });
  bridgeToolbar.appendChild(referenceBtn);

  // ── T1 冷杉 v2 · composer 状态行 ─────────────────────────────────────────
  // 舞台头部的状态徽章和这一行说的是同一件事，所以两者共用
  // buildComposerStatusModel 的同一个结论（见 session-runtime-status.js）。
  // 复制一份判据 = 两个地方迟早说出互相矛盾的话。
  const statusRow = document.createElement('div');
  statusRow.className = 'composer-status';
  const statusDot = document.createElement('span');
  statusDot.className = 'composer-status-dot';
  statusDot.setAttribute('aria-hidden', 'true');
  const statusText = document.createElement('span');
  statusText.className = 'composer-status-text';
  const statusDetail = document.createElement('span');
  statusDetail.className = 'composer-status-detail';
  statusDetail.hidden = true;
  const statusAction = document.createElement('button');
  statusAction.type = 'button';
  statusAction.className = 'composer-status-action';
  statusAction.hidden = true;
  statusAction.addEventListener('click', (event) => {
    event.stopPropagation();
    const kind = statusAction.dataset.actionKind || '';
    if (kind === 'agy-retry' || kind === 'agy-switch-retry' || kind === 'agy-cancel') {
      require('./agy-recovery-ui').run(statusAction, sessionId, { ipcRenderer, showToast, repaint: () => scheduleFloatingBarState() });
      return;
    }
    if (kind === 'scroll-latest') { if (pane.history) pane.history(); else scrollToLatestTurn(terminal); return; }
    // 唤醒失败的「重试」：点下去状态行立刻变「重试中…」（wakeSurface.retry 负责置灰与恢复）。
    if (kind === 'wake-retry') { wakeSurface.retry(sessionId); return; }
    // 「核对连接 / 重连」：点下去立刻置灰改「核对中…」，结束再还原（P1-1「绝不没有响应」）；失败原因由 reconnectSession 弹 toast。
    if (kind === 'reconnect') {
      if (reconnectBusySessions.has(sessionId)) return;
      reconnectBusySessions.add(sessionId);
      statusAction.disabled = true;
      statusAction.textContent = '核对中…';
      void reconnectSession(sessionId).finally(() => { reconnectBusySessions.delete(sessionId); scheduleFloatingBarState(); });
      return;
    }
    // 收起的「没确认送到」卡：点开重新出现在对话流里。
    if (kind === 'channel-expand-sends') { channelUi.expandSends(sessionId); scheduleFloatingBarState(); return; }
    if (kind === 'channel-open-backstage') {
      if (pane.openTerminal) pane.openTerminal();
      else if (activeSessionId === sessionId) applyViewMode('pty');
      return;
    }
    if (kind === 'channel-takeover') { void channelTakeover(sessionId, 'structured'); return; }
    if (kind === 'channel-takeover-now') { void channelTakeover(sessionId, channelActionTarget(statusAction)); return; }
    if (kind === 'channel-force-pty') { void channelTakeover(sessionId, 'force'); return; }
    if (kind === 'channel-continue-interrupted') {
      statusAction.disabled = true;
      statusAction.textContent = '正在发送…';
      // 成功时保持不可点，等主进程推送的状态把按钮收起；失败才恢复可点（主进程会把按钮还回来），并说明原因。
      const restore = message => { showToast('没能继续：' + message + '，可以再点一次', 'error'); statusAction.disabled = false; scheduleFloatingBarState(); };
      void ipcRenderer.invoke('channel:continue-interrupted', { sessionId })
        .then(result => { if (result?.ok === false) restore(result.message || result.error || '未确认'); else scheduleFloatingBarState(); })
        .catch(error => restore(error.message));
      return;
    }
    if (kind === 'quota-resume-now') {
      statusAction.disabled = true;
      void ipcRenderer.invoke('claude-native:quota-resume-now', { sessionId })
        .then(result => { if (!result?.ok) showToast('继续失败：' + (result?.message || result?.error || '未确认'), 'error'); })
        .catch(error => showToast('继续失败：' + error.message, 'error'))
        .finally(() => { statusAction.disabled = false; });
      return;
    }
    // 「核对上次任务」：只读原生历史，登记「不重发」。旧任务不会被重发，
    // 也不会被说成成功；失败就弹出来，不允许静默。
    if (kind === 'claude-reconcile') {
      statusAction.disabled = true;
      void ipcRenderer.invoke('claude-native:reconcile-history', { sessionId })
        .then(result => { if (!result?.ok) showToast('核对失败：' + (result?.message || result?.error || '未确认'), 'error'); })
        .catch(error => showToast('核对失败：' + error.message, 'error'))
        .finally(() => { statusAction.disabled = false; });
    }
  });
  // 状态行第二个动作（延后接管 / 交回期间的「取消」），只在需要时出现。
  const statusAction2 = document.createElement('button');
  statusAction2.type = 'button';
  statusAction2.className = 'composer-status-action composer-status-action-secondary';
  statusAction2.hidden = true;
  statusAction2.addEventListener('click', event => {
    event.stopPropagation();
    if (['agy-retry', 'agy-switch-retry', 'agy-cancel'].includes(statusAction2.dataset.actionKind)) {
      require('./agy-recovery-ui').run(statusAction2, sessionId, { ipcRenderer, showToast, repaint: () => scheduleFloatingBarState() });
      return;
    }
    if (statusAction2.dataset.actionKind === 'channel-cancel-deferred') void channelUi.takeover(sessionId, 'cancel');
    else if (statusAction2.dataset.actionKind === 'channel-force-pty') void channelTakeover(sessionId, 'force');
  });
  // U1 × u-02（负责人 #1379）：回合进行中右侧一个上下文小条（mock A），数据来自 turn-live-status.composerLiveStatus。
  const statusCtx = document.createElement('span');
  statusCtx.className = 'composer-live-ctx';
  statusCtx.hidden = true;
  statusCtx.innerHTML = '<span class="composer-live-ctx-label">上下文</span><span class="composer-live-ctx-meter" aria-hidden="true"><i></i></span><span class="composer-live-ctx-pct"></span>';
  statusRow.append(statusDot, statusText, statusDetail, statusAction, statusAction2, statusCtx);

  // 快捷答复只把文本填进输入框并聚焦，**绝不自动发送** —— 替用户按下发送
  // 是这个界面最不该做的事：解析错一次就等于替他答错一次。
  const quickReplyRow = document.createElement('div');
  quickReplyRow.className = 'composer-quick-replies';
  quickReplyRow.hidden = true;
  quickReplyRow.addEventListener('click', (event) => {
    const chip = event.target && event.target.closest && event.target.closest('.composer-quick-reply');
    if (!chip) return;
    event.stopPropagation();
    replaceContenteditableText(inputBox, chip.dataset.reply || '');
    placeCaretAtContenteditableEnd(inputBox);
    saveFloatingInputDraft(sessionId, inputBox);
    inputBox.dispatchEvent(new Event('input', { bubbles: true }));
    inputBox.focus();
  });

  // 附件：仓库现有的文件对话框只会选目录（workspace:pick），没有「选文件插入路径」
  // 这条能力，而本卡不许动 main.js。所以按钮先不显示，只保留 composer 的拖拽落区 ——
  // 拖进来的文件沿用粘贴文件那条 formatPastedFilePaths，行为与粘贴完全一致。
  const attachBtn = document.createElement('button');
  attachBtn.type = 'button';
  attachBtn.className = 'composer-chip composer-chip-icon composer-attach';
  attachBtn.title = '添加附件';
  attachBtn.setAttribute('aria-label', '添加附件');
  attachBtn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5 12.5 20a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10.5 18"/></svg>';
  attachBtn.hidden = true;

  // 模型 chip：不重造选择器，直接把现有的挂载函数接到它上面。
  // 头部徽章本卡先保留（T2 才删），两处指向同一个 controller。
  const modelChip = document.createElement('button');
  modelChip.type = 'button';
  modelChip.className = 'composer-chip composer-model';
  modelChip.hidden = true;
  const modelChipLogo = document.createElement('span');
  modelChipLogo.className = 'composer-model-logo';
  modelChipLogo.setAttribute('aria-hidden', 'true');
  const modelChipLabel = document.createElement('span');
  modelChipLabel.className = 'composer-chip-label';
  const modelChipCaret = document.createElement('span');
  modelChipCaret.className = 'composer-chip-caret';
  modelChipCaret.setAttribute('aria-hidden', 'true');
  modelChipCaret.textContent = '▾';
  modelChip.append(modelChipLogo, modelChipLabel, modelChipCaret);
  attachModelPickerHandler(modelChip, sessionId);

  // 思考档 chip：只对**实测**支持的 CLI 渲染，判据在 composerThinkingChip。
  // Codex 的档位和模型在同一个原生面板里选，所以点它复用同一个选择器；
  // 原生 Claude 走 claude-native:set-effort；PTY Claude 没有会话内改档的通路，
  // 只显示不可点，不新造写 PTY 的路径。
  const thinkingChip = document.createElement('button');
  thinkingChip.type = 'button';
  thinkingChip.className = 'composer-chip composer-thinking';
  thinkingChip.hidden = true;
  const thinkingChipLabel = document.createElement('span');
  thinkingChipLabel.className = 'composer-chip-label';
  const thinkingChipCaret = document.createElement('span');
  thinkingChipCaret.className = 'composer-chip-caret';
  thinkingChipCaret.setAttribute('aria-hidden', 'true');
  thinkingChipCaret.textContent = '▾';
  thinkingChip.append(thinkingChipLabel, thinkingChipCaret);
  thinkingChip.addEventListener('click', (event) => {
    event.stopPropagation();
    if (require('../core/chatgpt-web-models').isChatgptWebModel(sessions.get(sessionId)?.currentModel?.id)) {
      void modelUi.showModelPicker(thinkingChip, sessionId);
      return;
    }
    if (thinkingChip.dataset.interactive !== '1') return;
    const efforts = composerSupportedEfforts(sessions.get(sessionId));
    if (!efforts || !efforts.length) return;
    modelUi.showEffortPicker(thinkingChip, sessionId, { efforts });
  });

  // 2026-07-19 maintainer · 方案C：ctx chip（发送前看到成本）+ 运行中红色中断钮（发 \x03=SIGINT）
  const speedChip = document.createElement('button');
  speedChip.type = 'button';
  speedChip.className = 'composer-chip composer-speed';
  speedChip.addEventListener('click',event=>{
    event.stopPropagation(); void modelUi.showSpeedPicker(speedChip,sessionId);
  });
  // Shared remaining percentage + usage ring, using the existing contextPct source.
  const contextBudget = require('./composer-context').createComposerContext(document);

  const sendHint = document.createElement('span');
  sendHint.className = 'composer-hint';
  sendHint.textContent = 'Enter 发送';
  sendHint.title = 'Enter 或 Ctrl+Enter 发送 · Shift+Enter 换行';
  sendHint.hidden = true;

  const stopBtn = document.createElement('button');
  stopBtn.className = 'floating-input-stop';
  stopBtn.title = '中断当前 AI';
  stopBtn.setAttribute('aria-label', '中断当前 AI');
  stopBtn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
  stopBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    // While a quota wait is armed nothing is running, so the stop button means
    // "don't continue on your own" (see buildComposerStatusModel's stopIntent).
    if (stopBtn.dataset.intent === 'quota-cancel') {
      const result = await ipcRenderer.invoke('claude-native:quota-cancel', { sessionId }).catch(error => ({ ok: false, message: error.message }));
      if (!result?.ok && result?.error !== 'no-wait') showToast('取消自动继续失败：' + (result?.message || '未确认'), 'error');
      inputBox.focus();
      return;
    }
    if (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json') {
      await interruptNativeClaudeSession(sessionId);
      inputBox.focus();
      return;
    }
    const stopTarget = sessions.get(sessionId);
    if (stopTarget?.agentRuntime === 'pty' && (isClaudeFamily(stopTarget.kind) || isCodexKind(stopTarget.kind) || /^gemini(?:-resume)?$/.test(stopTarget.kind || '') || require('../core/acp-profiles').isAcpKind(stopTarget.kind))) {
      // Ctrl+C 连点会让 CLI 退出；PTY Claude / Codex 用 Esc，只在运行时发一次（见 pty-interrupt.js）。
      require('./pty-interrupt').sendPtyAgentInterrupt(stopTarget, { state: getSessionRuntimeTruth(stopTarget).state,
        send: data => ipcRenderer.send('terminal-input', { sessionId, data }) });
      terminal.focus();
      return;
    }
    // 结构化原生后端（Antigravity / 千问等 ACP / Codex）：走结构化停止（userStop：排队的话退回输入框），
    if (['agy-acp', 'acp', 'codex-app-server'].includes(stopTarget?.runtimeBackend)) {
      if (stopBtn.dataset.stopping === '1') return;
      stopBtn.dataset.stopping = '1';
      stopBtn.disabled = true;
      stopBtn.classList.add('is-stopping');
      stopBtn.style.opacity = '.5'; stopBtn.style.cursor = 'progress';
      const priorTitle = stopBtn.title;
      stopBtn.title = '停止中…';
      stopBtn.setAttribute('aria-label', '停止中…');
      try {
        const result = await ipcRenderer.invoke('codex:native-action', { sessionId, action: 'interrupt' })
          .catch(error => ({ ok: false, message: error.message }));
        if (result?.channelBlocked || result?.message === '该 Codex 会话尚未接管') ipcRenderer.send('terminal-input', { sessionId, data: '\x03' });
        else if (!result?.ok) showToast('停止失败：' + (result?.message || '未确认'), 'error');
      } finally {
        delete stopBtn.dataset.stopping;
        stopBtn.disabled = false;
        stopBtn.classList.remove('is-stopping');
        stopBtn.style.opacity = ''; stopBtn.style.cursor = '';
        stopBtn.title = priorTitle;
        stopBtn.setAttribute('aria-label', priorTitle);
      }
      if (currentView === 'card') inputBox.focus();
      else terminal.focus();
      return;
    }
    ipcRenderer.send('terminal-input', { sessionId, data: '\x03' });
    if (stopTarget?.runtimeBackend === 'agy-acp' && currentView === 'card') inputBox.focus();
    else terminal.focus();
  });

  const sendBtn = document.createElement('button');
  sendBtn.className = 'floating-input-send';
  sendBtn.title = '发送 (Enter) · Shift+Enter 换行';
  sendBtn.setAttribute('aria-label', '发送');
  sendBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 4l7 7h-4v9h-6v-9H5z"/></svg>';

  const railSpacer = document.createElement('span');
  railSpacer.className = 'composer-rail-spacer';
  const composerRail = document.createElement('div');
  composerRail.className = 'composer-rail';
  composerRail.append(
    attachBtn, modelChip, thinkingChip, speedChip,
    railSpacer, contextBudget.element, sendHint, stopBtn, sendBtn,
  );

  const composerRow = document.createElement('div');
  composerRow.className = 'fi-composer-row';
  composerRow.append(inputBox);
  // 前台输入框的「@ 点名直连」名单（2026-11-19，renderer/front-direct.js）：只在前台会话里生效。
  const isFrontInput = () => { const s = sessions.get(sessionId); return s?.purpose === 'hub-assistant' && !/（已换班）\s*$/.test(String(s.title || '')); };
  frontDirect.attachMenu(inputBox, { isFront: isFrontInput, sessionMap: () => sessions, frontId: () => sessionId,
    getText: () => readContenteditablePlainText(inputBox), setText: t => { replaceContenteditableText(inputBox, t); inputBox.focus(); } });
  if (isFrontInput()) inputBox.setAttribute('data-placeholder', '交给前台派活…　打 @ 可直接发给某个会话（不经前台）');

  const composer = document.createElement('div');
  composer.className = 'composer';
  composer.dataset.state = 'ready';
  const secondaryActions = document.createElement('div');
  secondaryActions.className = 'composer-secondary-actions';
  secondaryActions.append(bridgeToolbar);
  const tuningControls = document.createElement('div');
  tuningControls.className = 'composer-tuning-controls';
  tuningControls.append(attachBtn, secondaryActions, modelChip, thinkingChip, speedChip);
  const claudeAccountChip = require('./composer-claude-account').mountClaudeAccountChip({
    document, tuningControls, sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
  });
  bar._paintClaudeAccount = () => claudeAccountChip.update();
  const codexAccountChip = codexAccountUi.mountCodexAccountChip({
    document, tuningControls, sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
    beforeSwitch: async () => {
      if (inputBox.getClientRects().length) saveFloatingInputDraft(sessionId, inputBox);
      await nativeDraftControllers.get(sessionId)?.flush();
    },
  });
  bar._paintCodexAccount = () => codexAccountChip.update();
  const antigravityAccountChip = document.createElement('span');
  antigravityAccountChip.className = 'composer-chip composer-antigravity-account';
  tuningControls.append(antigravityAccountChip);
  bar._paintAntigravityAccount = () => {
    const current = sessions.get(sessionId);
    antigravityAccountChip.hidden = !/^gemini(?:-resume)?$/.test(current?.kind || '') || !current.antigravityProfile;
    const label = current?.antigravityProfileLabel || current?.antigravityProfile || '';
    const antigravityRisk = accountRisk.describe('gemini', current?.antigravityProfile);
    const agyQuota = typeof require === 'function' ? (() => { try { return require('./composer-account-quota'); } catch { return null; } })() : null;
    if (agyQuota && current?.antigravityProfile) {
      const html = agyQuota.chipHtml('gemini', current.antigravityProfile, label, { risk: !!antigravityRisk, caret: false });
      if (antigravityAccountChip.dataset.html !== html) { antigravityAccountChip.innerHTML = html; antigravityAccountChip.dataset.html = html; }
      antigravityAccountChip.title = agyQuota.chipTitle('gemini', current.antigravityProfile, label, antigravityRisk || '此会话使用的 Antigravity 账号', Date.now(), { interactive: false });
    } else {
      antigravityAccountChip.textContent = '账号 · ' + label + accountRisk.chipSuffix('gemini', current?.antigravityProfile);
      antigravityAccountChip.title = antigravityRisk || '此会话使用的 Antigravity 账号';
    }
    antigravityAccountChip.dataset.accountRisk = antigravityRisk ? '1' : '';
    antigravityAccountChip.dataset.profileId = current?.antigravityProfile || '';
    antigravityAccountChip.setAttribute('aria-label', 'Antigravity 账号：' + label);
  };
  bar._paintAntigravityAccount();
  composerRail.prepend(tuningControls);
  const agyPermissionChip = require('./composer-agy-permission').mountAgyPermissionChip({
    document, composer, tuningControls, before: antigravityAccountChip, sessionId,
    getSession: () => sessions.get(sessionId),
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    onError: msg => showToast('切换权限档失败：' + msg, 'error'),
  });
  if (termContainer.closest('.terminal-panel') === terminalPanelEl) {
    composer.classList.add('has-backend-update-notice');
  }
  composer.append(statusRow, quickReplyRow, composerRow, composerRail);
  const composerTools = require('./composer-tools-menu').mountComposerToolsMenu({composer, tuningControls, bridgeToolbar});
  const composerScene = require('./composer-scene').mountComposerSceneChip({ composer, tuningControls, before: modelChip,
    sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
    onSwitch: (sceneId, { fresh }) => switchSessionScene(sessionId, sceneId, inputBox, { fresh }) });
  const voiceInput = require('./voice-input').attachVoiceInput({
    input: inputBox, rail: composerRail, getStatusHost: () => statusRow,
    getTarget: () => ({ id: sessionId, project: sessions.get(sessionId)?.cwd || '' }),
    isActive: () => (sessionSplit?.focusedId() || activeSessionId) === sessionId,
  });
  const promptPolish = require('./prompt-polish').attachPromptPolish({
    input: inputBox, rail: composerRail, before: sendBtn, ipcRenderer,
    getTarget: () => ({ id: sessionId }),
    isActive: () => (sessionSplit?.focusedId() || activeSessionId) === sessionId && inputBox.getClientRects().length > 0,
    writeText: text => {
      restoreComposerText(sessionId, inputBox, text);
      saveFloatingInputDraft(sessionId, inputBox);
      placeCaretAtContenteditableEnd(inputBox);
    },
  });

  // 拖拽落区：拖进来的文件按绝对路径写进文本框。走的是粘贴文件那条
  // formatPastedFilePaths（多文件换行分隔 —— 路径里可以有空格，空格分隔会被 CLI 拆断）。
  const dragCarriesFiles = (event) => {
    const types = event && event.dataTransfer && event.dataTransfer.types;
    return !!types && Array.from(types).includes('Files');
  };
  composer.addEventListener('dragover', (event) => {
    if (!dragCarriesFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    composer.classList.add('drop-active');
  });
  composer.addEventListener('dragleave', (event) => {
    if (event.target === composer) composer.classList.remove('drop-active');
  });
  composer.addEventListener('drop', (event) => {
    composer.classList.remove('drop-active');
    if (!dragCarriesFiles(event)) return;
    event.preventDefault();
    const paths = Array.from(event.dataTransfer.files || [])
      .map(file => droppedFilePath(file))
      .filter(Boolean);
    if (!paths.length) return;
    appendToContenteditable(inputBox, formatPastedFilePaths(paths));
    placeCaretAtContenteditableEnd(inputBox);
    saveFloatingInputDraft(sessionId, inputBox);
    inputBox.dispatchEvent(new Event('input', { bubbles: true }));
    inputBox.focus();
  });

  const contentStack = document.createElement('div');
  contentStack.className = 'fi-content-stack';
  const nativeControls = require('./claude-native-controls').createClaudeNativeControls({ sessionId, ipcRenderer,
    onHistory: () => pane.history ? pane.history() : loadSessionHistoryToOverlay(sessionId, { forceScrollBottom: true }),
    onRestoreDraft: record => {
      if ((record.content || []).some(block => block.type !== 'text')) throw new Error('本条含附件，请从历史核对附件后重新添加');
      if (readContenteditablePlainText(inputBox)) throw new Error('输入框已有草稿，请先保存或发送');
      replaceContenteditableText(inputBox, record.text);
      saveFloatingInputDraft(sessionId, inputBox); inputBox.focus();
    },
  });
  // PTY 会话等人操作时的提示条：只指路，不代答。
  const ptyAttention = require('./pty-attention-controls').createPtyAttentionControls({
    onOpenTerminal: () => {
      if (pane.openTerminal) pane.openTerminal();
      else if (activeSessionId === sessionId) applyViewMode('pty');
    },
  });
  contentStack.append(nativeControls.element, ptyAttention.element, composer);
  // W-A：结构化会话输入「/」弹本会话可用命令（init 清单 + Hub 内置 + 会自动转终端的），每项一句说明，回车 / Tab 选中。
  const slashComplete = require("./slash-ui").createSlashComplete({ doc: document, inputBox, host: bar,
    readText: () => readContenteditablePlainText(inputBox),
    writeText: text => { replaceContenteditableText(inputBox, text); placeCaretAtContenteditableEnd(inputBox); saveFloatingInputDraft(sessionId, inputBox); },
    getList: () => {
      const session = sessions.get(sessionId);
      const family = slashFamilyOf(session);
      return family ? require('../core/slash-command-route').availableCommands({ kind: family, engineCommands: slashEngineCommands(session) }) : [];
    } });
  bar._slashComplete = slashComplete;
  // 「@ 引用文件」补全：列会话目录里的文件，填入「@相对路径」（Claude / Codex 都按这个写法读文件；终端会话照样能用）。
  bar._atFileComplete = require('./at-file-complete').createAtFileComplete({ doc: document, inputBox, host: bar, sessionId,
    enabled: () => { const s = sessions.get(sessionId); return !!s?.cwd && !/^powershell/.test(String(s.kind || '')); },
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    readText: () => readContenteditablePlainText(inputBox),
    writeText: text => { replaceContenteditableText(inputBox, text); placeCaretAtContenteditableEnd(inputBox); },
    onInserted: () => saveFloatingInputDraft(sessionId, inputBox) });
  bar.append(contentStack);
  // 新输入框一建好就把「问一下 · 简洁 · 后台 · 沉浸」和速度挂进来（当前聚焦的就是它时），不等工具栏下一次重画。
  queueMicrotask(() => { if ((sessionSplit?.focusedId() || activeSessionId) === sessionId && !currentAppToolbarView()) dockSessionControls(sessionId); });
  bar.classList.add('visible');
  require('./composer-collapse').mountComposerCollapse({ document, host: bar, before: sendBtn, input: inputBox,
    onResize: () => { refitActiveTerminalFromPreview(); sessionSplit?.secondary()?.resize(); } });

  // composer 上所有随会话状态变化的东西都在这里画完一遍：状态行、快捷答复、
  // 底栏三个 chip、预算环、发送/停止。updateFloatingBarState 与每秒一次的
  // ticker 都调它，所以「工作中 · 38s」这类计时文案不需要各自再算一遍。
  let composerClockSignature=null;
  function paintComposer(session, now = Date.now(), clockOnly = false) {
    if (!session) return;

    const channelKnown = !!require('./channel-status').channelOf(session, channelUi.store.get(session.id));
    const runtime = deriveSessionRuntimeStatus(session, {
      now,
      isRunning: isSessionCardWorking(session),
      omitContentAge: channelKnown,
    });
    const status = buildComposerStatusModel(session, {
      now,
      runtime,
      liveQuestion: detectComposerLiveQuestion(session, runtime),
    });
    const channel = channelUi.statusFor(session, { now, runtime });
    const inBackstage = pane.isCard ? !pane.isCard() : (sessionId === activeSessionId && currentView === 'pty');
    const live = composerLiveFor(session, channel, now);
    // 「待发 N 条」只数还没开始写的；已写出、等引擎确认的那条（正在提交 / 压缩中的 /compact 本身）不算（2026-12-03 走查第 3 条）。
    const channelState = channelUi.store.get(session.id);
    const queuedCount = channelState ? (channelState.outboxQueued ?? channelState.outboxPending) : 0;
    const outboxNote = live && queuedCount > 0 ? ` · 待发 ${queuedCount} 条` : '';
    // W-C：结构化 Claude 上一轮非正常结束（截断 / 拒答 / 中断 / 出错）时，状态行补一句原因；正常结束不显示。
    const stopNotice = !live && session.runtimeBackend === 'claude-stream-json' && session.id === activeSessionId
      && !['running', 'starting', 'waiting', 'submitting'].includes(session.nativeRuntime?.state)
      ? require('./turn-info').lastStopNotice(window._sessionTurns) : null;
    // 唤醒进行中 / 唤醒失败：状态行就写这一句（原来另浮一条唤醒条，和状态行重复，2026-12-07 去掉）。
    const wakeLine = wakeSurface.lineFor(session.id);
    const statusLine = wakeLine ? wakeLine.text : live ? `${live.text} · ${live.elapsed}${outboxNote}`
      : require('./channel-status').composeStatusText(channel, status.text, { inBackstage }) + (stopNotice ? ' · ' + stopNotice : '');
    const wakeState = wakeLine ? (wakeLine.failed ? 'failed' : 'busy') : '';
    if ((composer.dataset.wake || '') !== wakeState) { if (wakeState) composer.dataset.wake = wakeState; else delete composer.dataset.wake; }
    if ((composer.dataset.liveTone || '') !== (live?.tone || '')) composer.dataset.liveTone = live?.tone || '';
    // 阶段一变（思考 / 运行 / 输出 / 等批准）侧栏雷达跟着重画，与卡片、状态行同一时刻换口径。
    const livePhaseKey = live ? `${live.phase}|${live.text}` : '';
    if (bar._livePhaseKey !== livePhaseKey) { bar._livePhaseKey = livePhaseKey; if (typeof scheduleSessionListRender === 'function') scheduleSessionListRender(); }
    const ctxPct = live && Number.isFinite(live.ctx) ? Math.max(0, Math.min(100, Math.round(live.ctx))) : null;
    statusCtx.hidden = ctxPct === null;
    if (ctxPct !== null) {
      const pctText = ctxPct + '%';
      const pctNode = statusCtx.querySelector('.composer-live-ctx-pct');
      if (pctNode.textContent !== pctText) pctNode.textContent = pctText;
      statusCtx.querySelector('.composer-live-ctx-meter > i').style.width = pctText;
      statusCtx.dataset.level = ctxPct >= 85 ? 'high' : ctxPct >= 60 ? 'mid' : '';
      statusCtx.title = `上下文已用 ${ctxPct}%`;
    }
    // 交接中 / 交接失败 / 延后接管时，「强制用终端打开」「立即接管」优先于其他状态动作（评审 P1-16，修订 5 B1、修订 6 K2/K6）。
    const channelAction = require('./channel-status').channelStatusAction(channel, { inBackstage });
    const agyActions = require('./agy-recovery-ui').actionsFor(session, now);
    const baseStatusAction = channelAction && (channel.deferred || channel.forceAvailable) ? channelAction : status.action || channelAction;
    const plainStatusAction = channelAction && (channel.deferred || channel.forceAvailable) ? baseStatusAction : agyActions.primary || baseStatusAction;
    // 「继续被中断的这一轮」只在刚中断时出现，叠在原有优先级之外：压过「查看上一轮」这类普通动作（真机 12-03：被它挤掉过）。
    let statusActionModel = channelAction && channel.interruptedTurn ? channelAction : plainStatusAction;
    // 唤醒中 / 唤醒失败：状态行只给「重试」（失败时），其他动作等唤醒完再出现。
    if (wakeLine) statusActionModel = wakeLine.failed && wakeLine.canRetry
      ? { kind: 'wake-retry', label: wakeLine.retrying ? '重试中…' : '重试', disabled: wakeLine.retrying, title: '再唤醒一次这个会话' } : null;
    if (composer.dataset.state !== status.state) composer.dataset.state = status.state;
    if ((composer.dataset.channel || '') !== (channel.channel || '')) composer.dataset.channel = channel.channel || '';
    if ((composer.dataset.channelTone || '') !== (channel.tone || '')) composer.dataset.channelTone = channel.tone || '';
    if (statusText.textContent !== statusLine) statusText.textContent = statusLine;
    // 终端接管中 / 交接中：输入框照常可打字，占位提示说明消息何时发出；结束后还原原来的占位文字。
    if (channel.composerHint) {
      if (inputBox.dataset.channelHint !== '1') {
        inputBox.dataset.channelBasePlaceholder = inputBox.getAttribute('data-placeholder') || '';
        inputBox.dataset.channelHint = '1';
      }
      if (inputBox.getAttribute('data-placeholder') !== channel.composerHint) inputBox.setAttribute('data-placeholder', channel.composerHint);
    } else if (inputBox.dataset.channelHint === '1') {
      inputBox.setAttribute('data-placeholder', inputBox.dataset.channelBasePlaceholder || '输入消息…');
      delete inputBox.dataset.channelHint;
      delete inputBox.dataset.channelBasePlaceholder;
    }
    if (sessionId === activeSessionId && backstageButton) {
      backstageButton.classList.toggle('has-channel-dot', channel.backstageDot && currentView !== 'pty' && !backstageButton.hidden);
    }
    const localHealth = ['codex-app-server','claude-stream-json','agy-acp'].includes(session.runtimeBackend)
      && ['starting','running'].includes(session.nativeRuntime?.state)
      ? require('./hub-feedback-health').healthText(now) : '';
    // hook 部署失败时状态只能靠落盘记录和屏幕，必须让用户看见，而不是静默降级。
    const hookWarning = session.hookIntegrationWarning ? '状态信号降级（hook 未部署）：' + session.hookIntegrationWarning : '';
    // 写作成员没能用上写作专用配置时同样要让人看见（core/session-manager.js 的写作目录准备）
    const writingWarning = session.writingContextWarning ? (/^scene-/.test(session.purpose || '') || session.scene ? '场景降级：' : '写作上下文降级：') + session.writingContextWarning : '';
    const userContextWarning = session.userContextWarning || '';
    // 后台任务不在工具行里滚动，只靠 job/registered → job/settled 这对事件说明
    // 「现在还有活没干完」。没有这条，长命令期间的状态行只在走秒，看着像卡住。
    const runningJobs = Array.isArray(session.backgroundJobs?.running) ? session.backgroundJobs.running : [];
    const jobsText = runningJobs.length
      ? `后台 ${runningJobs.length} 个：${runningJobs.map(job => job.label || job.kind || '任务').join('、')}`
      : '';
    // 原生面板里不需要用户决定的提示（尚未开始、正在更新设置、停止未确认、配置报错）放这里，短句显示、完整内容进 hover。
    const nativeNotice = require('./channel-status').nativeStatusNotice(session);
    const nativeNoticeText = nativeNotice ? require('./channel-status').shortReason(nativeNotice.text) : '';
    // 实况行已写明当前动作：本地响应与运行细节不再重复，告警、后台任务、原生提示照常保留。
    const detailText = [nativeNoticeText, live ? '' : localHealth, live ? '' : status.detail, jobsText, hookWarning, writingWarning, userContextWarning, session.claudeSwitchStatus?.message, require('./agy-recovery-ui').detailText(session, now)].filter(Boolean).join(' · ');
    const detail = detailText && !wakeLine ? `· ${detailText}` : '';
    if (statusDetail.textContent !== detail) statusDetail.textContent = detail;
    statusDetail.hidden = !detail;
    if (statusActionModel) {
      statusAction.hidden = false;
      const reconnectBusy = statusActionModel.kind === 'reconnect' && reconnectBusySessions.has(sessionId);
      const actionLabel = reconnectBusy ? '核对中…' : statusActionModel.label;
      if (statusAction.textContent !== actionLabel) statusAction.textContent = actionLabel;
      statusAction.dataset.actionKind = statusActionModel.kind;
      statusAction.disabled = reconnectBusy || statusActionModel.disabled === true || (!!statusActionModel.to && channelUi.isTakeoverBusy(sessionId, statusActionModel.to));
      if (statusAction.title !== (statusActionModel.title || '')) statusAction.title = statusActionModel.title || '';
      statusAction.dataset.to = statusActionModel.to || '';
    } else {
      statusAction.hidden = true;
      statusAction.dataset.actionKind = '';
    }
    const channelSecondary = require('./channel-status').channelSecondaryAction(channel);
    // 结果待核对时没有主按钮，只亮不显眼的「仍要重试」。
    const secondary = wakeLine ? null : channelSecondary || (statusActionModel === agyActions.primary || !agyActions.primary ? agyActions.secondary : null);
    statusAction2.hidden = !secondary;
    statusAction2.dataset.actionKind = secondary ? secondary.kind : '';
    if (secondary && statusAction2.textContent !== secondary.label) statusAction2.textContent = secondary.label;
    statusAction2.classList.toggle('composer-status-action-quiet', !!secondary?.quiet);
    statusAction2.disabled = secondary?.disabled === true;
    if (statusAction2.title !== (secondary?.title || '')) statusAction2.title = secondary?.title || '';
    const statusTitle = [wakeLine?.text, channel.title, nativeNotice?.text, status.runtime.title, userContextWarning].filter(Boolean).join('\n');
    if (statusRow.title !== statusTitle) statusRow.title = statusTitle;
    ptyAttention.update(session, runtime);

    // Keep the exact second-level status/question/connection checks. A clock
    // tick does not need to repaint model/effort/speed/draft controls. Any
    // structural status change falls through to the complete existing paint.
    const signature=JSON.stringify([status.state,status.canStop,status.stopIntent,status.action,status.quickReplies,
      runtime.state,runtime.source,runtime.confidence,runtime.connection,runtime.turnId,runtime.epoch,
      session.nativeRuntime?.cancellation?.status]);
    if(clockOnly&&signature===composerClockSignature)return;
    composerClockSignature=signature;
    paintNativePromptReceipts(sessionId);
    attachNativeDraft(sessionId, inputBox);
    codexControls.update(session);
    nativeControls.update(session);

    const replySignature = status.quickReplies.join('');
    if (quickReplyRow.dataset.signature !== replySignature) {
      quickReplyRow.dataset.signature = replySignature;
      quickReplyRow.replaceChildren();
      for (const reply of status.quickReplies) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'composer-quick-reply';
        chip.dataset.reply = reply;
        chip.textContent = reply;
        quickReplyRow.appendChild(chip);
      }
    }
    quickReplyRow.hidden = status.quickReplies.length === 0;

    // 停止键沿用既有的中断按钮，判据也沿用既有那条：PTY 字节活动不足以
    // 给一个 AI 会话亮出破坏性的 Ctrl+C，必须有权威/强/语义证据。
    // A quota wait is not a running turn, so composerStopAllowed (which demands
    // authoritative evidence of work in flight) must not gate cancelling it.
    const quotaCancel = status.stopIntent === 'quota-cancel' && status.canStop;
    const canStop = quotaCancel || (status.canStop && composerStopAllowed(session, status.runtime));
    stopBtn.classList.toggle('visible', canStop);
    stopBtn.dataset.intent = quotaCancel ? 'quota-cancel' : 'interrupt';
    stopBtn.title = quotaCancel ? '取消额度恢复后自动继续' : '中断当前 AI';
    stopBtn.setAttribute('aria-label', stopBtn.title);
    stopBtn.disabled = !quotaCancel && session.nativeRuntime?.cancellation?.status === 'pending';
    sendBtn.hidden = false;
    // Antigravity 卡片支持插话（2026-12-06）：工作中发出的话立刻送达，当前轮收尾后接着做；千问等其余 ACP 仍排队。
    sendBtn.title = canStop && require('./runtime-backend').isAcpFamily(session) && !agySteerable(session)
      ? '加入待发送队列 · 当前轮结束后发送'
      : canStop ? '补充消息 (Enter) · 工作中也可发送' : '发送 (Enter) · Shift+Enter 换行';
    sendBtn.setAttribute('aria-label', canStop ? '补充消息' : '发送');

    const rail = buildComposerRailModel(session, {
      supportedEfforts: composerSupportedEfforts(session),
    });
    const webRoute = require('../core/chatgpt-web-models').chatgptWebRoute(session?.currentModel?.id);
    modelChip.hidden = !rail.model.visible;
    if (rail.model.visible) {
      const label = rail.model.pending
        ? `${rail.model.label} → ${rail.model.pending}`
        : webRoute ? webRoute.label.replace('ChatGPT ·', 'ChatGPT Web ·') : shortModelLabel(rail.model.label);
      if (modelChipLabel.textContent !== label) modelChipLabel.textContent = label;
      modelChip.classList.toggle('switching', !!rail.model.pending);
      modelChip.title = webRoute
        ? '通过 ChatGPT 网页回答，本地 Codex 执行工具。点击调整网页档位或打开专用设置。'
        : `${rail.model.id || rail.model.label}${session?.codeagentActualModel && session.codeagentActualModel !== (rail.model.id || rail.model.label) ? ` · 最近一轮实际是 ${session.codeagentActualModel}` : ''}${session?.codeagentPoolAccount ? ` · 号池账号 ${session.codeagentPoolLabel || ''}` : ''} — 点击切换模型`;
      modelChip.disabled = false;
      const logoClass = `composer-model-logo ${modelClass(rail.model.id || require('../core/codeagent-models').iconModelId(session))}`.trim();
      if (modelChipLogo.className !== logoClass) modelChipLogo.className = logoClass;
      const initial = (rail.model.label || '?').trim().charAt(0).toUpperCase();
      if (modelChipLogo.textContent !== initial) modelChipLogo.textContent = initial;
    }

    thinkingChip.hidden = !rail.thinking.visible;
    if (rail.thinking.visible) {
      if (thinkingChipLabel.textContent !== '推理 · ' + require('./ui-labels').effortLabel(rail.thinking.label)) {
        thinkingChipLabel.textContent = '推理 · ' + require('./ui-labels').effortLabel(rail.thinking.label);
      }
      thinkingChip.dataset.interactive = rail.thinking.interactive || webRoute ? '1' : '0';
      thinkingChipCaret.hidden = !(rail.thinking.interactive || webRoute);
      thinkingChip.classList.toggle('is-static', !(rail.thinking.interactive || webRoute));
      const isGeminiChip = /^gemini(?:-resume)?$/i.test(String(session?.kind || ''));
      thinkingChip.title = webRoute ? '思考强度随网页档位变化；点击选择 Medium、High、Pro 等档位，下一轮生效。' : rail.thinking.interactive
        ? `思考档 ${rail.thinking.label} · 可选 ${rail.thinking.options.join(' / ')}${isGeminiChip ? '（点击直接切换）' : '（与模型在同一面板里选）'}`
        : `思考档 ${rail.thinking.label} · 该 CLI 不支持会话内改档`;
      thinkingChip.disabled = false;
    }

    const speed = speedControl(session,window.WorkspaceController?.codexModelTuning(session?.currentModel?.id));
    speedChip.hidden = !!webRoute || !speed.visible;
    speedChip.textContent = '速度 · ' + speed.label;
    speedChip.setAttribute('aria-label',`速度：${speed.label}`);
    speedChip.setAttribute('aria-pressed',String(speed.tier === 'fast'));
    speedChip.title = speed.reason || '选择标准 / 快速；快速会增加用量或费用';
    claudeAccountChip.update();
    agyPermissionChip.update(session);
    bar._paintAntigravityAccount();
    codexAccountChip.update();
    if (sessionId === (sessionSplit?.focusedId() || activeSessionId)) turnSpeedDisplay.paint();

    contextBudget.update(rail.context);

    sendBtn.disabled = false;
    sendHint.hidden = canStop || !contenteditableHasText(inputBox);
  }
  bar._paintComposer = paintComposer;
  bar._paintComposerClock = (session,now) => paintComposer(session,now,true);
  // U1 方案 E：后台底部输入框回车走这里——与卡片输入框同一条发送路径（sendInput → session:send-prompt），不另开写入路径。
  // 文字直接交给 sendInput，不经卡片输入框的 DOM（输入框条这时隐身、拿不到焦点，借它中转会写错地方），
  // 卡片输入框里已有的草稿原样保留。没发出去（空、校验未过）时返回 false，原文留在后台输入框。
  // 审查 P1-2：发送结果异步回来若不是成功（需要真实终端、斜杠命令反馈、未发送、失败），经 report 回到后台视图就地显示，
  // 需要时把原文放回后台输入框；卡片输入框不收这段原文（它这时隐身，放回去就成了「打了字消失」）。
  bar._sendText = (text, report = null) => sendInput(String(text ?? ''), report) !== false;
  paintComposer(sessions.get(sessionId));
  inputBox.addEventListener('input', () => {
    sendHint.hidden = bar.dataset.sharedRole === 'viewer' || stopBtn.classList.contains('visible')
      || !contenteditableHasText(inputBox);
  });

  const panel = termContainer.closest('.terminal-panel');
  if (panel) panel.appendChild(bar);
  else termContainer.appendChild(bar);

  // The external composer is not part of the CLI terminal. Lock its flex
  // footprint at the collapsed height, then let multiline/preset content grow
  // upward as a visual overlay. Otherwise every draft line changes xterm rows,
  // sends ConPTY resize, and makes full-screen CLIs clear/repaint from row 1.
  lockFloatingInputBarGeometry(bar);

  // 卡片层（.msg-overlay）是 absolute + z-index:50 + 不透明底色，靠 top/bottom 给
  // header 和输入栏让位。这两个值以前写死 43px/60px，而输入栏随任务预设 chips、
  // 预设预览、输入框增高能长到 220px —— 超出 60px 的部分就被卡片层盖住且点不到，
  // 用户看到的就是"卡片视图下输入框只剩两行"。这里把实测高度写回 CSS 变量。
  const chromeObserver = observeTerminalPanelChrome(panel, bar);

  // paste-sensitive TUI（claude/gemini/codex 等 9 家 AI CLI）会把紧贴到达的字符
  //   当成 paste 事件 — 紧贴的 \r 被当作 paste 内容吞掉，消息卡在输入框不提交
  //   （2026-05-10 用户反馈：按 Enter 后内容进了 shell 输入框但不发送）。
  //   bracketed paste 的写入、settle 与提交确认现在全在主进程
  //   （main/ipc/prompt-submit-handlers.js → core/group-chat-watcher.sendToPty），
  //   与群聊派发同一条实现；渲染进程只负责清 UI 和展示"没提交"这件事。

  // external：后台输入框（U1 方案 E）送来的原文；为空时照旧读卡片输入框。来自后台时不清卡片输入框的草稿、不抢焦点。
  // W-A：Hub 这边就能办完的斜杠命令（选择框 / 本地帮助 / 改权限档 / 自动转真实终端 / 没有这个命令）。
  let slashBypassText = null;
  async function runLocalSlash(route, { report = () => {} } = {}) {
    const session = sessions.get(sessionId);
    const slash = require('../core/slash-command-route');
    const show = (text, failed = false) => { commandFeedback.show(route.raw, text, failed); report(`${route.raw}：${text}`, failed); };
    try {
      if (route.action === 'picker' && route.picker === 'model') { await modelUi.showModelPicker(modelChip, sessionId); return; }
      if (route.action === 'picker' && route.picker === 'effort') {
        if (thinkingChip.dataset.interactive === '1' && !thinkingChip.hidden) { thinkingChip.click(); return; }
        show('当前模型没有可选的思考档。'); return;
      }
      if (route.action === 'picker' && route.picker === 'permission' && session?.runtimeBackend === 'agy-acp') {
        // Antigravity 的权限档就在输入框底栏芯片里，直接打开它的选择弹层（P1-7）。
        if (agyPermissionChip.chip && !agyPermissionChip.chip.hidden && !agyPermissionChip.chip.disabled) { agyPermissionChip.chip.click(); return; }
        show('现在不能切换权限档（连接中或本轮还在执行），稍后在输入框底栏「权限」芯片里切换。'); return;
      }
      if (route.action === 'set-mode' && session?.runtimeBackend === 'agy-acp') {
        const result = await ipcRenderer.invoke('codex:native-action', { sessionId, action: 'permission-mode', mode: route.mode });
        const ok = !!result?.ok && result.result?.ok !== false;
        const label = require('./composer-agy-permission').AGY_PERMISSION_CHOICES.find(o => o.value === route.mode)?.label || route.mode;
        show(ok ? '权限档已切换：' + label : '没切换成功：' + (result?.result?.message || result?.message || result?.error || '引擎未确认'), !ok);
        if (ok) agyPermissionChip.update();
        return;
      }
      if (route.action === 'picker' && route.picker === 'permission') {
        const ui = require('./slash-ui');
        ui.showChoiceMenu({ anchor: modelChip, title: '权限档（本会话）', options: ui.PERMISSION_OPTIONS,
          current: session?.nativeRuntime?.permissionMode || 'default', onPick: mode => runLocalSlash({ ...route, action: 'set-mode', mode }, { report }) });
        return;
      }
      if (route.action === 'set-mode') {
        const result = await ipcRenderer.invoke('claude-native:set-permission-mode', { sessionId, mode: route.mode });
        const label = require('./slash-ui').PERMISSION_OPTIONS.find(o => o.value === route.mode)?.label || route.mode;
        show(result?.ok ? '权限档已切换：' + label : '没切换成功：' + (result?.error || '引擎未确认'), !result?.ok);
        return;
      }
      // Claude 与 Antigravity 共用同一份 Hub 帮助（P1-7）：按本会话的家族列命令，引擎清单没到时也不吐空行。
      if (route.action === 'help') { show(slash.helpText({ kind: slashFamilyOf(session) || 'claude', engineCommands: slashEngineCommands(session) })); return; }
      // 负责人 #29：/status 由 Hub 在卡片里给结果（读数与输入框按钮同一份），/theme /rewind 给说明；都不转终端。
      if (route.action === 'info') { show(route.text || ''); return; }
      // 负责人 #77：/rewind 卡片版——列出你发过的消息，选一条就从它之前另开分支；原会话不动，那条消息放进新分支的输入框可改后再发。
      if (route.action === 'rewind-picker') {
        const turns = sessionId === activeSessionId && window._sessionTurns ? [...window._sessionTurns.values()] : [];
        const options = require('../core/rewind-choices').rewindChoices(turns);
        if (!options.length) { show('这个会话里还没有可以回到的消息（至少要你发过一条、并且已经答完）。'); return; }
        show(`选一条你发过的消息：会从它之前另开一个分支会话（原会话不动），这条消息放进新会话的输入框，可改后再发。共 ${options[0].total} 条，列出最近 ${options.length} 条。`);
        require('./slash-ui').showChoiceMenu({ anchor: modelChip, title: '回到哪条消息之前（最新的在上）', options, current: null, onPick: async id => {
          const picked = options.find(o => o.value === id);
          show('正在从「' + (picked?.label || '') + '」之前另开分支…');
          const source = sessions.get(sessionId);
          let result;
          try { result = await ipcRenderer.invoke('fork-session', { sourceSessionId: sessionId, sourceTitle: source?.title || '', atUserMessageId: id }); }
          catch (error) { result = { ok: false, message: error.message }; }
          if (!result?.ok) { show('没有分支成功：' + (result?.message || result?.error || '原因不明') + '。原会话没有变化，可以再输 /rewind 选一条重试。', true); return; }
          const branchId = result.session?.id;
          if (branchId && picked?.text) restoreUnsentComposerText(branchId, null, picked.text, 'rewind:' + id);
          show(`已从第 ${picked?.no || '?'} 条之前另开分支「${result.session?.title || '分支会话'}」，原会话不动。那条消息已放进新会话的输入框；新分支发出第一条消息后会显示之前的对话。`);
          // 分支建好时用户已经切到别的会话了，就不把他拉走（审查 P3）
          if (branchId && typeof selectSession === 'function' && activeSessionId === sessionId) selectSession(branchId);
          // 切到新分支后原输入框的提示条看不到了：用全局提示再说一次，免得新分支空白页让人以为对话丢了
          if (typeof showToast === 'function') showToast(`新分支已截在第 ${picked?.no || '?'} 条之前；之前的对话在你发出第一条消息后显示。那条消息已在输入框里。`, 'info');
        } });
        return;
      }
      if (route.action === 'hub-status') {
        const rt = session?.nativeRuntime || {}, caps = rt.capabilities || {};
        const chipText = el => (el && !el.hidden ? el.textContent.replace(/[▾\s]+$/, '').replace(/\s+/g, ' ').trim() : '') || null;
        show(require('../core/slash-status-text').statusText({
          title: session?.title, model: chipText(modelChipLabel) || rt.actualModel || caps.model, effort: chipText(thinkingChipLabel),
          account: chipText(bar.querySelector('.cac-name')), permissionMode: rt.permissionMode || caps.permissionMode,
          ctxUsed: Number(session?.contextUsed), ctxMax: Number(session?.contextEffectiveMax), ctxPct: Number(session?.contextPct),
          cwd: session?.cwd, mcpServers: caps.mcpServers, channel: session?.channel || 'structured', cliVersion: caps.cliVersion,
          providerSessionId: rt.providerSessionId || session?.claudeSessionId }));
        return;
      }
      if (route.action === 'unknown') { show(slash.unknownText(route, slashFamilyLabel(session))); return; }
      if (route.action === 'blocked') { show(slash.blockedText(route)); return; }
      if (route.action === 'terminal') {
        show(`正在打开真实终端并代为输入 ${route.raw} …${route.reason ? '（' + route.reason + '）' : ''}`);
        const result = await require('./slash-ui').openTerminalAndType({ ipcRenderer, sessionId, text: route.raw,
          takeover: (id, to) => channelTakeover(id, to),
          showTerminal: id => { if (activeSessionId === id && currentView !== 'pty') applyViewMode('pty'); },
          windowFn: typeof window.openTerminalAndType === 'function' ? window.openTerminalAndType : null });
        if (result?.ok && result.stage === 'opened') show(`${result.deferred ? '这一轮答完后会打开真实终端' : result.already ? '会话已经在真实终端里' : '已打开真实终端'}，请在终端里输入 ${route.raw}（这一版还不能代为输入）。`);
        else if (result?.ok && result.stage === 'queued') show(`已排进真实终端的待发箱：终端就绪（或本轮答完）后自动输入 ${route.raw}，不用再发一次。`);
        else if (result?.ok && result.stage === 'filled') show(`已把 ${route.raw} 填进真实终端的输入行，还没提交；请到终端里确认后按回车，不用再输一遍。`);
        else if (result?.ok && result.stage === 'pending') show(`已把 ${route.raw} 打进真实终端，还没收到终端确认；请在终端里看一下并完成操作，不会自动重发。`);
        else if (result?.ok && result.stage === 'unknown') show(`不确定 ${route.raw} 有没有写进真实终端（${result.error || result.message || '回执不明'}）；请先到终端里看一眼，没有再手动输入，避免重复。`);
        else if (result?.ok) show(`已在真实终端输入 ${route.raw}，请在终端里完成；完成后点「回到卡片」。`);
        else show(`没能在真实终端代为输入 ${route.raw}：${result?.error || '原因不明'}。可以在「⋯ → 在真实终端打开」后手动输入。`, true);
      }
    } catch (error) { show('命令没办成：' + error.message, true); }
  }

  function sendInput(external = null, backstageReport = null) {
    const fromBackstage = typeof external === 'string';
    const userText = fromBackstage ? external : readContenteditablePlainText(inputBox);
    if (!userText || !userText.trim()) return false;
    const reportBackstage = (message, { restore = false, tone = 'error' } = {}) => {
      if (!fromBackstage || typeof backstageReport !== 'function') return;
      try { backstageReport({ message: String(message || ''), restore, tone, text: userText }); } catch (error) { console.warn('[backstage-input] report:', error.message); }
    };
    // @ 点名直连：唯一命中就由程序直接送进那个会话，不经前台模型；没命中整句照常交给前台判断。
    if (isFrontInput() && userText.trimStart().startsWith('@')) {
      const hit = frontDirect.resolve(userText, sessions, sessionId);
      if (hit.ok) {
        if (inputHistory) { inputHistory.push(sessionId, userText); historyCursor.reset(); }
        if (!fromBackstage) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
        const title = hit.session.title;
        showToast(`正在直接发给「${title}」…`, 'info');
        ipcRenderer.invoke('assistant:direct-send', { sessionId: hit.session.id, text: hit.body, raw: userText }).then(r => {
          if (r?.ok) showToast(`已直接发给「${title}」（没经过前台）`, 'success');
          else {
            showToast(`没发给「${title}」：${r?.error || '原因不明'}。原文放回输入框了`, 'error');
            if (!readContenteditablePlainText(inputBox)) replaceContenteditableText(inputBox, userText);
          }
        }).catch(error => { showToast('直连发送异常：' + error.message, 'error'); if (!readContenteditablePlainText(inputBox)) replaceContenteditableText(inputBox, userText); });
        return;
      }
      if (hit.empty) { showToast(hit.message, 'info'); return false; }
      if (hit.parsed && hit.message) showToast(hit.message, 'info');
    }
    // `!命令`（bash 模式）：结构化会话没有终端那一层，Hub 本地跑、不经模型，结果挂到下一条消息（core/bang-shell.js）。
    // 终端会话原样交给 CLI，由 TUI 自己的 bash 模式处理。
    const bangShell = require('../core/bang-shell');
    const bangCommand = isNativeAgent(sessions.get(sessionId)) ? bangShell.parseBangCommand(userText) : null;
    if (bangCommand) {
      if (inputHistory) { inputHistory.push(sessionId, userText); historyCursor.reset(); }
      if (!fromBackstage) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
      const label = '!' + bangCommand;
      commandFeedback.show(label, '正在本机执行…（不经模型；工作目录：' + (sessions.get(sessionId)?.cwd || '会话目录') + '）');
      const started = Date.now();
      const tick = setInterval(() => commandFeedback.show(label, `正在本机执行… 已用 ${Math.round((Date.now() - started) / 1000)} 秒（最长 120 秒）`), 2000);
      ipcRenderer.invoke('session:run-shell', { sessionId, command: bangCommand }).then(r => {
        clearInterval(tick);
        if (!r?.ok) { commandFeedback.show(label, '没执行：' + (r?.error || '原因不明'), true); reportBackstage(label + '：没执行', { restore: true }); return; }
        const n = bangShell.addPending(sessionId, r);
        const out = [r.stdout, r.stderr].filter(x => x && x.trim()).join('\n').trimEnd() || '（没有输出）';
        const tail = r.timedOut ? '\n\n超过 120 秒，已终止。' : (r.code ? `\n\n退出码 ${r.code}` : '');
        commandFeedback.show(label, `${out}${tail}\n\n—— ${r.shell} · ${(r.ms / 1000).toFixed(1)} 秒。命令和输出已记下（${n} 条），会附在你下一条消息后面一起给模型。`, !!(r.code || r.timedOut));
        reportBackstage(label + '：已执行', { tone: 'info' });
      }).catch(error => { clearInterval(tick); commandFeedback.show(label, '没执行：' + error.message, true); });
      return true;
    }
    const acpSession=sessions.get(sessionId);
    // Antigravity 结构化同样发前校验图片（P0-1）；能力还没报上来（刚启动）时交给主进程校验，不误拦。
    if(acpSession?.runtimeBackend==='acp' || (acpSession?.runtimeBackend==='agy-acp' && acpSession.acpCapabilities?.promptCapabilities)) {
      try {const {imagePaths,validateImages}=require('../core/acp-attachments');
        validateImages(imagePaths(userText),acpSession.currentModel?.id,acpSession.acpCapabilities);
      }catch(error){commandFeedback.show('图片未发送',error.message,true);return false;}
    }
    const text = userText;
    // Every native backend answers slash commands on its own command channel.
    // 「没有这个命令」提示后原文没动、再按一次 Enter：当普通消息发出去（如「/tmp 满了怎么办」）。
    // 发给引擎时前面加一个零宽空格，引擎和主进程都不再把它当斜杠命令（Codex 审查第 5 轮 P2）；卡片上看不出差别。
    const slashBypass = slashBypassText !== null && slashBypassText === text;
    slashBypassText = null;
    const nativeCommand = !slashBypass && isNativeAgent(sessions.get(sessionId)) && text.trimStart().startsWith('/');
    // W-A：斜杠命令先分流（core/slash-command-route.js）——选择框、本地帮助、改权限档、自动转真实终端、
    // 「没有这个命令」都在 Hub 这边办完，不发给模型；只有引擎声明过的命令才往下走发送。
    // 多行输入只按首行判拦截（「/logout」下面跟一行字也拦，Claude 审查第 5 轮 P2）；其余多行照旧交给引擎。
    const firstLineRoute = nativeCommand && text.includes('\n') ? slashRouteFor(sessions.get(sessionId), text.trimStart().split(/\r?\n/)[0]) : null;
    const slashRoute = !nativeCommand ? null : text.includes('\n') ? (firstLineRoute?.action === 'blocked' ? firstLineRoute : null)
      : slashRouteFor(sessions.get(sessionId), text);
    if (slashRoute && slashRoute.action !== 'engine') {
      // 没执行的（不认识 / 被拦）原文留在输入框，不进历史
      const keepText = slashRoute.action === 'unknown' || slashRoute.action === 'blocked';
      if (slashRoute.action === 'unknown') slashBypassText = text;
      if (inputHistory && !keepText) { inputHistory.push(sessionId, userText); historyCursor.reset(); }
      if (!fromBackstage && !keepText) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
      ++commandFeedbackSequence;
      void runLocalSlash(slashRoute, { report: (message, failed) => reportBackstage(message, { restore: failed, tone: failed ? 'error' : 'info' }) });
      return true;
    }
    const feedbackSequence = ++commandFeedbackSequence;
    commandFeedback.clear();
    // /compact：进度只在状态行一处（「压缩中 · 已用 N 秒」，期间发的话照常进待发送细条）；不再另弹「压缩中」浮层
    const compactCommand = nativeCommand && ['claude-stream-json', 'agy-acp'].includes(sessions.get(sessionId)?.runtimeBackend) && /^\/compact(\s|$)/i.test(text.trim());
    if (nativeCommand && !compactCommand) commandFeedback.show(text.trim(), '正在执行…');

    // 立即清 UI；原生会话继续在 Hub 输入框接收下一条消息。
    // 清空必须走 replaceContenteditableText（execCommand）：直接赋 textContent 会
    // 清掉原生撤销栈，误发之后 Ctrl+Z 拿不回原文。
    let session, kind, wasRunning, optimisticCard = null;
    const clientSubmissionId = require('node:crypto').randomUUID();
    const discardUnsentOptimisticCard = () => {
      // 只撤回本次尚未落盘的临时卡；权威历史以及送达未知的消息保持原样。
      if (optimisticCard?.dataset.optimistic === 'true'
        && optimisticCard.dataset.sessionId === String(sessionId)) optimisticCard.remove();
    };
    try {
      if (inputHistory) {
        inputHistory.push(sessionId, userText);
        historyCursor.reset();
      }
      if (!fromBackstage) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
      terminal.scrollToBottom();
      session = (typeof sessions !== 'undefined' && sessions && typeof sessions.get === 'function')
        ? sessions.get(sessionId) : null;
      if (fromBackstage) { /* 焦点留在后台输入框 */ }
      else if (isNativeAgent(session)) inputBox.focus();
      else terminal.focus();
      kind = session && session.kind ? session.kind : null;
      wasRunning = session && getSessionRuntimeTruth(session).state === RUNTIME_RUNNING;
      // PTY 会话里的斜杠命令（/compact、/model…）是 CLI 本地命令，不一定开新的一轮，
      // 也就没有完成信号来收尾。乐观地标「运行中」会一直挂着（2026-09-25 真机：Codex /compact
      // 卡运行 3 分钟）。真开了一轮时 hook / rollout 会自己把状态推到运行。
      const ptyCommand = !nativeCommand && session?.agentRuntime === 'pty' && text.trimStart().startsWith('/');
      if (!nativeCommand && !ptyCommand) {
        clearSessionWaitingState(sessionId);
        if (!wasRunning) armPtyBurstFallback(sessionId);
      }
      if (!nativeCommand && !ptyCommand && isTranscriptCliKind(kind) && !wasRunning) markCodexCardWorking(sessionId, 'floating_input');
      // PTY Claude 与 Codex 对齐：点下发送就显示「开始」。首条消息要先等 CLI 就绪才粘贴，
      // 这段时间不能看起来毫无反应；STARTING 有 15s TTL，没有 hook 确认会自行过期。
      else if (!nativeCommand && !ptyCommand && !wasRunning && session?.agentRuntime === 'pty' && isClaudeRuntimeSession(session)) {
        const submittedAt = Date.now();
        notePtyTurnBoundary(session);
        observeSessionRuntime(session, { state: RUNTIME_STARTING, source: 'pty-local-submit',
          confidence: CONFIDENCE_SEMANTIC, observedAt: submittedAt, startedAt: submittedAt });
        scheduleSessionListRender();
      }

      // optimistic user-card：卡片视图下立即弹气泡，不等 transcript 写盘 + 250ms throttle reload。
      //   2026-05-10 用户反馈：在卡片视图按 Enter 后约 5 秒才看到自己的气泡卡。根因是 user 气泡
      //   也走 transcript reload 路径，但 Claude CLI 通常等 LLM call 启动才把 user entry append
      //   到 JSONL（实测 1-3s 滞后）。聊天 app 标准做法是发出即 mount，待权威 entry 到时 dedup。
      // 2026-09-07：这里原来逐家列 claude / codex / kimi，把 Gemini 漏在外面 —— Gemini 同样
      //   有卡片视图（isTranscriptCliKind 包含它），发出去却要等 transcript 落盘才冒出气泡。
      //   凡是卡片视图能渲染的 kind 都该立刻出卡，判据统一走这两个 helper。
      const cardCapableKind = !!kind && (isClaudeFamily(kind) || isTranscriptCliKind(kind));
      const acpQueueing = require('./runtime-backend').isAcpFamily(session) && ['running','waiting'].includes(session.nativeRuntime?.state)
        && !agySteerable(session);
      // 条件对齐 handoff-controller _cardHandback（非自动兜底）；只能在终端做的斜杠命令直接进终端，不算。
      const coldCardHandback = session?.channel === 'pty' && session.channelPrimary === 'structured'
        && !channelUi.store.get(sessionId)?.auto && !ptyCommand;   // 2026-12-02 起 aiTerminalOnly 不再锁终端（负责人 #214）
      const optimisticReceipt = isNativeAgent(session) || isDshCliSession(session)
        // Codex still submits card turns through app-server while attached.
        // Its public PTY projection hides runtimeBackend, so retain the ID
        // explicitly for the native history item to claim this placeholder.
        || (session?.channel === 'pty-attached' && session.channelPrimary === 'structured' && isCodexKind(kind))
        // 交回成功：原生记录带这个 ID，一对一认领（否则重载放回待发气泡时会多出一条）；
        // 交回失败改送终端：终端记录没有 ID，占位标 allowTextClaim，回退按发送时刻 + 文本认领。
        || coldCardHandback
        || (session?.purpose === 'hub-assistant' && !nativeCommand && !ptyCommand)
        ? { clientSubmissionId, ...(coldCardHandback && !isNativeAgent(session) ? { allowTextClaim: true } : {}) } : {};
      if ((pane.isCard ? pane.isCard() : currentView === 'card') && cardCapableKind && !acpQueueing && typeof mountOptimisticUserCard === 'function') {
        try {
          if (pane.optimistic) optimisticCard = pane.optimistic(text, kind, optimisticReceipt);
          else optimisticCard = mountOptimisticUserCard(sessionId, text, kind, optimisticReceipt);
        } catch (err) {
          console.warn('[optimistic user-card] mount failed:', err);
        }
      }

      // 2026-09-03：这里以前是开环的 —— 写完 paste 就按 700/900/1100ms 盲发三次 \r，
      //   发完不管。长 prompt 时 node-pty 的 inSocket 队列还没排空，三个 \r 全被并进
      //   BP_END 那一块当粘贴尾巴吃掉，内容折叠成 [Pasted text +N lines] 躺在输入框里，
      //   没人再按回车、也没有任何提示。现在整条交给主进程闭环：
      //   分块投喂 → 体积自适应 settle → 单发 \r → 等 UserPromptSubmit / task_started
      //   语义确认 → 缺确认才补一次回车 → 仍无确认就亮「补发」按钮。
      clearFloatingInputStuck(bar);
    } catch (error) {
      // History and optimistic UI precede dispatch. A synchronous error here
      // must not leave a cleared composer looking like a completed send.
      discardUnsentOptimisticCard();
      console.warn('[floating-input] preparation failed before dispatch:', error);
      if (!fromBackstage && !readContenteditablePlainText(inputBox)) {
        floatingInputDrafts.set(sessionId, text);
        try { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        catch (restoreError) { inputBox.textContent = text; console.warn('[floating-input] draft restore failed:', restoreError); }
      }
      showToast('消息未发送：' + (error.message || '界面准备异常') + '。原文保留在输入框，可重试', 'error');
      return false;
    }
    const delivery = nativeCommand ? null : beginPromptDelivery(clientSubmissionId);
    if (delivery) floatingPromptDeliveries.set(sessionId, delivery);
    // W-B：在哪发走哪——真实终端视图里发 = 进终端；卡片 / 后台记录里发 = 卡片（终端开着时由主进程决定先收起还是排队）。
    const viewOrigin = !fromBackstage && realTerminalShown(sessionId) ? 'terminal' : 'card';
    // W-A：分流可能改写命令（/cost → /usage）；卡片与历史保留用户原文，发给引擎的是改写后的。
    const baseWire = slashBypass ? '\u200B' + text : (slashRoute?.send || text);
    // 普通消息才附带之前 `!命令` 的结果；斜杠命令不带（引擎要按原样解析）。
    const bangShellMod = require('../core/bang-shell');
    const shellEntries = nativeCommand || !isNativeAgent(sessions.get(sessionId)) ? [] : bangShellMod.takePending(sessionId);
    const wireText = bangShellMod.attachShellContext(baseWire, shellEntries);
    // P1-8：结构化 ACP / Antigravity 的图片由这里从用户原话里识别后显式随 attachments 带过去（含空格路径、.bmp），
    // 主进程不再从拼好规则 / `!命令` 结果的整段文字里猜；识别不到时不带这个字段，仍由主进程兜底。
    let sendAttachments = null;
    if (!nativeCommand && ['acp', 'agy-acp'].includes(sessions.get(sessionId)?.runtimeBackend)) {
      try { const found = require('../core/acp-attachments').imagePaths(text); if (found.length) sendAttachments = found; } catch {}
    }
    try { window.__decisionSpoke?.(sessionId); } catch {}
    // Claude 换号重开中（2026-11-30）：消息先留在卡片上，等新进程就绪再发，不打断换号。
    claudeAccountUi.waitClaudeAccountRestart(() => sessions.get(sessionId)).then((outcome) => {
      const blocked = claudeAccountUi.claudeSwitchSendBlocked(outcome);
      if (blocked) return { ok: false, notSent: true, claudeSwitchAborted: outcome, message: blocked };
      // 唤醒即可打字（2026-12-02）：会话还在唤醒（或唤醒失败）时，气泡先挂「排队中 · 唤醒后自动发送」，唤醒完成再发。
      return awaitDormantWakeForSend(sessionId, optimisticCard).then((wake) => wake !== 'ok'
        ? { ok: false, notSent: true, claudeSwitchAborted: wake === 'gone' ? 'gone' : 'wake-' + wake,
          message: wake === 'gone' ? '会话已关闭，这条没有发出' : `会话没有唤醒成功（${wake === 'timeout' ? '等了太久' : '启动失败'}），这条没有发出，原文已放回输入框` }
        : ipcRenderer.invoke('session:send-prompt', { sessionId, text: wireText, clientSubmissionId, memoryIndex: true, viewOrigin,
          ...(sendAttachments ? { attachments: sendAttachments } : {}) }));
    }).then((result) => {
      // 这条没发出去：附带的 `!命令` 结果放回待发，用户重发时照样带上（审查 P1）。
      if (shellEntries.length && (!result?.ok || result.notSent || result.blocked)) bangShellMod.restorePending(sessionId, shellEntries);
      // 换号失败 / 超时 / 会话已关：这条没发，撤掉临时气泡；没关的把原文放回输入框（Codex 审查 P1：失败保留草稿）。
      if (result?.claudeSwitchAborted) {
        discardUnsentOptimisticCard();
        if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
        if (result.claudeSwitchAborted !== 'gone') {
          if (fromBackstage) reportBackstage(result.message, { restore: true });
          else restoreUnsentComposerText(sessionId, inputBox, text, clientSubmissionId);
        }
        showToast(result.message, result.claudeSwitchAborted === 'gone' ? 'info' : 'error');
        return;
      }
      // acp（千问 / 智谱 / DeepSeek）没有真实终端接管，沿用原来的提示卡
      // 主进程统一拦下的破坏性命令（冷接 / 热接到终端后也走这里）：没发出，原文放回输入框并说明
      if (result?.blocked) {
        discardUnsentOptimisticCard();
        if (!fromBackstage && !readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        commandFeedback.show(text.trim().split(/\r?\n/)[0], result.message || '这条命令没有执行');
        reportBackstage(result.message || '这条命令没有执行', { restore: true, tone: 'info' });
        return;
      }
      if (nativeCommand && result?.needsTerminal && !fromBackstage && slashFamilyOf(sessions.get(sessionId)) !== 'acp') {
        discardUnsentOptimisticCard();
        const again = slashRouteFor(sessions.get(sessionId), text);
        if (again?.action === 'blocked') {
          if (!readContenteditablePlainText(inputBox)) replaceContenteditableText(inputBox, text);
          void runLocalSlash(again, {});
          return;
        }
        if (['hub-status', 'info', 'rewind-picker'].includes(again?.action)) { void runLocalSlash(again, {}); return; }
        void runLocalSlash({ action: 'terminal', raw: text.trim(), name: text.trim().slice(1).split(/\s+/)[0] }, {});
        return;
      }
      if (channelUi.handleSubmitResult(sessionId, result, text)) {
        discardUnsentOptimisticCard();
        if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
        if (fromBackstage) reportBackstage(`${result?.command || text.trim().split(/\s+/)[0]} 需要在真实终端里做，这条没有发出：回到卡片后在「后台」旁的「⋯」里选「在真实终端打开」`, { restore: true });
        else if (!readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        if (nativeCommand && feedbackSequence === commandFeedbackSequence) commandFeedback.clear();
        return;
      }
      if (result?.notSent) discardUnsentOptimisticCard();
      if (result?.ok && result.queued && optimisticCard) channelUi.markQueued(sessionId, optimisticCard, result);
      if (result?.ok && result.queued && fromBackstage && ['terminal-turn', 'attached-turn'].includes(result.holdReason)) {
        reportBackstage(`${result.message || '排队中 · 这一轮结束后发送'}；回到卡片可撤回或打断并立即发送`, { tone: 'info' });
      }
      if (nativeCommand) {
        if (feedbackSequence !== commandFeedbackSequence) return;
        const failed = !result?.ok || result.sendStatus === 'stuck';
        requestCardIncrementalRefresh(sessionId, { reason: 'command-result' });
        reportBackstage(`${text.trim()}：${failed ? (result?.message || result?.error || '命令未执行，请重试')
          : (result.commandOutput || (['native-command','acp-command'].includes(result.mode) ? '命令已执行。' : '已提交给引擎，执行进度见上方记录。'))}`, { restore: failed, tone: failed ? 'error' : 'info' });
        const retryCommand = failed && result?.retryable ? () => {
          // 重试不吃掉用户此后已经打的草稿：先存、发完放回（独立审查 P3）
          const draft = readContenteditablePlainText(inputBox);
          replaceContenteditableText(inputBox, text.trim()); sendInput();
          if (draft && draft.trim()) { replaceContenteditableText(inputBox, draft); saveFloatingInputDraft(sessionId, inputBox); }
        } : null;
        // /compact 压完：结果只在卡片里显示一处（「已压缩上下文：A → B token · 查看摘要」），浮层收起；失败才留浮层和「重试」（2026-12-03 走查第 6 条）。
        if (compactCommand && !failed && !result?.queued) { commandFeedback.clear(); return; }
        commandFeedback.show(text.trim(), failed ? (result?.message || result?.error || '命令未执行，请重试')
          : (result.commandOutput || (['native-command','acp-command'].includes(result.mode) ? '命令已执行。' : '已提交给引擎，执行进度见卡片。')), failed,
          compactCommand ? { title: failed ? '没有成功' : '已完成', retry: retryCommand } : { retry: retryCommand });
        return;
      }
      if (floatingPromptDeliveries.get(sessionId) !== delivery) {
        if (delivery.status !== 'confirmed' && result?.receipt?.status !== 'confirmed' && !result?.ok && !result?.unconfirmed) {
          const excerpt = text.replace(/\s+/g, ' ').slice(0, 32);
          showToast(`较早的消息${result?.notSent ? '未发送' : '发送未完成'}（${excerpt}）：${result?.message || result?.error || '发送失败'}。可按↑找回原文${result?.notSent ? '' : '，请先到后台核对'}`, 'error');
        }
        return;
      }
      if (result?.ok && result.mode === 'native-command') {
        updateFloatingPromptReceipt({sessionId,clientSubmissionId,status:'confirmed'});
        showToast('原生命令已完成', 'success');
        return;
      }
      if (result?.receipt) updateFloatingPromptReceipt(result.receipt);
      if (delivery.status === 'confirmed' || delivery.status === 'content-mismatch') return;
      // DSH 执行中插话：原生 user/message 可能要等当前步骤结束才落盘，不能把
      //   这句话当成「已在执行」的空等。气泡先标「插话」，终端与卡片都如实显示。
      if (result?.sendStatus === 'steered' || result?.sendStatus === 'steer-pending') {
        const head = optimisticCard && optimisticCard.querySelector && optimisticCard.querySelector('.turn-head');
        if (head && !head.querySelector('.turn-steer-chip')) {
          const chip = document.createElement('span');
          chip.className = 'turn-branch-chip turn-steer-chip';
          chip.title = '这条消息是在执行中插话，模型在当前步骤结束后读到并入本轮';
          chip.textContent = '将在下一步插入';
          head.insertBefore(chip, head.querySelector('.turn-meta') || null);
        }
        showToast('将在下一步插入 · 当前步骤结束后 Claude 读到，并入本轮回答', 'success');
        inputBox.focus();
        return;
      }
      if (result && result.ok && result.sendStatus !== 'stuck') return;
      if (result?.sendStatus === 'content-mismatch') return;
      // CLI 还不能接收输入时，恢复明确未发送的原文并说明原因。
      if (!result?.ok && result?.notSent && session?.agentRuntime === 'pty') {
        delivery.dismissed = true;
        updateFloatingPromptReceipt({ sessionId, clientSubmissionId, status: 'failed' });
        if (fromBackstage) reportBackstage('消息未发送：' + (result.message || 'CLI 暂时不能接收输入'), { restore: true });
        else if (!readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        showToast('消息未发送：' + (result.message || 'CLI 暂时不能接收输入'), 'error');
        for (const other of document.querySelectorAll('.floating-input-bar')) {
          if (other.dataset.sessionId === sessionId) clearFloatingInputStuck(other);
        }
        return;
      }
      const reason = result && result.ok ? 'no-ack' : (result && result.error) || 'send-failed';
      console.warn(`[floating-input] prompt not acknowledged for ${sessionId.slice(0, 8)}: ${reason}`);
      // 明确未发送的结果单独处理，不当作送达未知。
      if (result?.notSent && (isNativeAgent(session) || session?.agentRuntime === 'pty')) delivery.dismissed = true;
      updateFloatingPromptReceipt({ sessionId, clientSubmissionId, status: result?.ok || result?.unconfirmed ? 'unconfirmed' : 'failed' });
      // PTY 会话也可能明确「未发送」（例如 CLI 启动选择框还挂着）：原文放回输入框，
      // 提示原因，不亮「补发」——补发会把同一段文字塞进同一个选择框。
      if ((isNativeAgent(session) || session?.agentRuntime === 'pty') && !result?.ok && !result?.unconfirmed) {
        // A failed new send remains actionable, without a manual-reconciliation
        // panel. Only an explicitly unsent prompt can safely return to draft.
        if (result?.notSent && fromBackstage) reportBackstage('消息未发送：' + (result.message || '连接暂不可用'), { restore: true });
        else if (result?.notSent && !readContenteditablePlainText(inputBox)) {
          replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox);
        }
        if (result?.notSent) {
          showToast('消息未发送：' + (result.message || '连接暂不可用'), 'error');
          for (const other of document.querySelectorAll('.floating-input-bar')) {
            if (other.dataset.sessionId === sessionId) clearFloatingInputStuck(other);
          }
          return;
        }
      }
      // 明确失败仍要告知：输入框在发送前已清空，
      // 这里说明原因并把原文放回（可能已部分写进终端，所以提示先核对，不自动重发）。
      if (fromBackstage && !result?.ok && !result?.unconfirmed) {
        reportBackstage('发送失败：' + (result?.message || result?.error || '原因不明') + '。请先在上方记录里核对是否已收到，再决定是否重发', { restore: false });
        return;
      }
      if (!result?.ok && !result?.unconfirmed) {
        reportFloatingSendFailure(sessionId, inputBox, text, result?.message || result?.error || '发送失败');
        return;
      }
    }).catch((err) => {
      if (nativeCommand) {
        if (feedbackSequence === commandFeedbackSequence) commandFeedback.show(text.trim(), err.message || '命令提交失败', true);
        reportBackstage(`${text.trim()}：${err.message || '命令提交失败'}`, { restore: true });
        return;
      }
      if (floatingPromptDeliveries.get(sessionId) !== delivery) {
        if (delivery.status !== 'confirmed') showToast(`较早的消息提交未确认（${text.replace(/\s+/g, ' ').slice(0, 32)}）：${err.message || '发送通道异常'}。请到后台核对，可按↑找回原文`, 'error');
        return;
      }
      if (delivery.status === 'confirmed' || delivery.status === 'content-mismatch') return;
      console.warn('[floating-input] send-prompt IPC failed:', err && err.message);
      reportBackstage('发送未完成：' + (err && err.message || '发送通道异常') + '。请先在上方记录里核对是否已收到');
      if (isNativeAgent(session)) showToast('发送未完成：' + err.message, 'error');
      else reportFloatingSendFailure(sessionId, inputBox, text, err && err.message || '发送通道异常');
      updateFloatingPromptReceipt({ sessionId, clientSubmissionId, status: 'failed' });
    });
  }

  inputBox.addEventListener('keydown', (e) => {
    // IME composition (中/日/韩) 中, 回车是给候选词用的, 不是给应用层。
    // 不放行就会出现:中文按回车选词被当作"发送"+清空输入框,数字纯 ASCII 不受影响。
    // ↑/↓ 同理：候选词翻页也用方向键，抢过来会让中文输入没法选词。
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendInput();
      return;
    }
    if (inputHistory) {
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
      const ctx = {
        key: e.key,
        hasModifier,
        isBrowsing: historyCursor.isBrowsing(),
        isEmpty: !contenteditableHasText(inputBox),
        caretAtStart: isCaretAtContenteditableStart(inputBox),
      };
      const hit = historyApi.shouldRecallOlder(ctx)
        ? historyCursor.older(readContenteditableRawText(inputBox))
        : (historyApi.shouldRecallNewer(ctx) ? historyCursor.newer() : null);
      // hit 为 null（已经翻到底）时什么都不做，让 ↑/↓ 保持原生行为，别把草稿吃掉。
      if (hit) {
        e.preventDefault();
        applyHistoryText(hit.text);
        return;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      // 浏览历史时 Esc 先退出浏览态并还原草稿，第二下才把焦点交回终端。
      if (inputHistory && historyCursor.isBrowsing()) {
        let restored = historyCursor.newer();
        while (restored && !restored.restoredDraft) restored = historyCursor.newer();
        if (restored) applyHistoryText(restored.text);
        historyCursor.reset();
        return;
      }
      if (!terminalShowsNativeLog(sessionId)) terminal.focus();
    }
  });

  inputBox.addEventListener('input', () => {
    // 用户自己动手改了内容就退出浏览态：下一次 ↑ 从最新一条重新开始，
    // 而不是接着上次的下标往上翻（那样会跳过刚改出来的这条）。
    // 历史召回本身也是 execCommand，同样会触发 input —— 用 applyingHistory 挡掉，
    // 否则连按两下 ↑ 只会在第一条上原地打转。
    if (inputHistory && !applyingHistory && historyCursor.isBrowsing()) historyCursor.reset();
    saveFloatingInputDraft(sessionId, inputBox);
  });

  // 卡片优化（2026-05-03）：粘贴图片到浮动输入框 → save-clipboard-image
  //   IPC 取得绝对路径 → execCommand('insertText') 插入到 caret 位置。
  //   语义与 xterm 的 handlePasteForSession 一致（用户粘图后路径文字流到 PTY）。
  attachContenteditablePasteImage(inputBox, { collapseLongText: true });
  // 长文本粘贴块：悬停预览原文，复制/剪切时写出原文。
  pasteChips.attachPasteChipBehaviors(inputBox, { document, window });

  sendBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    sendInput();
  });

  bar.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) return;

    const targetInput = e.target && e.target.closest && e.target.closest('.floating-input-box');
    if (targetInput && targetInput.scrollHeight > targetInput.clientHeight) {
      const maxTop = Math.max(0, targetInput.scrollHeight - targetInput.clientHeight);
      const canScrollInput = (e.deltaY < 0 && targetInput.scrollTop > 0)
        || (e.deltaY > 0 && targetInput.scrollTop < maxTop);
      if (canScrollInput) return;
    }

    const cached = terminalCache.get(sessionId);
    const vp = getTerminalViewport(cached);
    if (!vp) return;

    e.preventDefault();
    markCodexUserScrollIntent(sessionId, cached, { detachFromBottom: e.deltaY < 0 });
    // The floating composer is outside the native screen. Codex fullscreen
    // routes wheel input by coordinates; a synthetic event at (0,0) hits its
    // sticky heading and does nothing. Forward over the transcript instead.
    const screen = cached.terminal.element?.querySelector('.xterm-screen') || vp;
    const rect = screen.getBoundingClientRect();
    vp.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaMode: e.deltaMode,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
    }));
    updateCodexFollowBottomFromUserScroll(sessionId, cached);
  }, { passive: false });

  bar.addEventListener('click', (e) => e.stopPropagation());
  bar.addEventListener('mousedown', (e) => e.stopPropagation());


  return {
    dispose() {
      // A hidden contenteditable's innerText collapses to textContent, losing
      // DIV/BR line breaks. Input events already saved the visible draft.
      if (inputBox.getClientRects().length) saveFloatingInputDraft(sessionId, inputBox);
      voiceInput.dispose();
      composerTools.dispose();
      composerScene.dispose();
      claudeAccountChip.dispose();
      agyPermissionChip.dispose();
      codexAccountChip.dispose();
      promptPolish.dispose();
      if (chromeObserver) chromeObserver.disconnect();
      // 输入栏拆掉后变量必须归零，否则卡片层会一直给一条不存在的栏留空白。
      if (panel && bar.parentNode === panel) panel.style.setProperty('--fi-bar-h', '0px');
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      if (typeof syncCornerNoticeLift === 'function') syncCornerNoticeLift();
    },
  };
}

// T2：头部的状态药丸收成面包屑末尾的一个 6px 点。文案（工作中 / 在等你回答 /
// 已断开）由 composer 的状态行负责念——那里正对着输入框，是用户真正在看的地方；
// 头部只保留「这个会话现在活不活」这一位信息，颜色说完即可。
function paintTerminalRuntimeStatus(element, session, now = Date.now()) {
  if (!element || !session) return null;
  const runtime = deriveSessionRuntimeStatus(session, {
    now,
    isRunning: isSessionCardWorking(session),
  });

  const nextClassName = `terminal-crumb-dot ${runtime.state}`;
  if (element.className !== nextClassName) element.className = nextClassName;
  if (element.dataset.runtimeState !== runtime.state) element.dataset.runtimeState = runtime.state;
  if (element.dataset.provider !== runtime.provider) element.dataset.provider = runtime.provider;
  if (element.title !== runtime.visibleText) element.title = runtime.visibleText;
  if (element.getAttribute('aria-label') !== runtime.ariaLabel) {
    element.setAttribute('aria-label', runtime.ariaLabel);
  }
  return runtime;
}

function stopTerminalRuntimeStatusTicker() {
  if (!_terminalRuntimeStatusTicker) return;
  clearInterval(_terminalRuntimeStatusTicker);
  _terminalRuntimeStatusTicker = null;
}

function composerBarForTicker() {
  const bar = document.querySelector('.terminal-panel .floating-input-bar');
  return bar && typeof bar._paintComposer === 'function' ? bar : null;
}

function syncTerminalRuntimeStatusTicker(session) {
  const statusElement = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
  // composer 的状态行有「正在工作 · 38s」和「N 分钟前完成上一轮」两句会自己走的文案，
  // 所以只要输入栏在，秒表就得走 —— 不再只在卡片视图下跳。
  // 面包屑的状态点 T2 起在两个视图里都挂在头部，所以它也不再按视图分叉。
  const shouldTick = !!session && (!!statusElement || !!composerBarForTicker());
  if (!shouldTick) {
    stopTerminalRuntimeStatusTicker();
    return;
  }
  if (_terminalRuntimeStatusTicker) return;
  _terminalRuntimeStatusTicker = setInterval(() => {
    if (document.hidden) return;
    if (!activeSessionId) {
      stopTerminalRuntimeStatusTicker();
      return;
    }
    const active = sessions.get(activeSessionId);
    const target = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
    const bar = composerBarForTicker();
    if (!active || (!target && !bar)) {
      stopTerminalRuntimeStatusTicker();
      return;
    }
    const now = Date.now();
    if (target) paintTerminalRuntimeStatus(target, sessions.get(sessionSplit?.focusedId()) || active, now);
    if (bar) bar._paintComposerClock(active, now);
    sessionSplit?.secondary()?.updateStatus({clockOnly:true,now});
  }, 1000);
}

// 2026-07-19 maintainer · 方案C：刷新浮动输入栏的 ctx chip 与中断钮（跟随 active session 状态）。
//   调用时机：mountFloatingInput 后 + 每次 renderSessionList（status 事件驱动）。
// session-updated arrives several times a second for every running agent, yet
// only the focused composer is painted, and each paint re-syncs the split
// selector over all sessions. Paint at most once per frame for those events.
let floatingBarStateFrame = null;
function scheduleFloatingBarState() {
  if (floatingBarStateFrame) return;
  floatingBarStateFrame = requestAnimationFrame(() => {
    floatingBarStateFrame = null;
    updateFloatingBarState();
  });
}

function updateFloatingBarState() {
  sessionSplit?.sync();
  if (!activeSessionId) {
    syncTerminalRuntimeStatusTicker(null);
    return;
  }
  const s = sessions.get(activeSessionId);
  if (!s) {
    syncTerminalRuntimeStatusTicker(null);
    return;
  }
  terminalCache.get(activeSessionId)?._codexBackstage?.updateStatus();
  if (!_channelStateFetched.has(activeSessionId) && (s.channelPrimary === 'structured' || s.channel)) {
    _channelStateFetched.add(activeSessionId);
    void channelUi.refreshState(activeSessionId);
  }
  channelUi.paintDecisions(activeSessionId);
  flushChannelFullRefresh();

  // The header used to be a one-time snapshot from showTerminal(), while the
  // sidebar and composer followed live state. Keep all three surfaces aligned.
  const status = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
  if (status) paintTerminalRuntimeStatus(status, sessions.get(sessionSplit?.focusedId()) || s);
  syncTerminalRuntimeStatusTicker(s);

  const bar = document.querySelector('.terminal-panel .floating-input-bar');
  if (!bar) return;
  // ctx 环、模型 / 思考档 chip、状态行、发送与停止全部由 composer 自己那一处画完。
  // 以前这里另算一份 ctx 文案和一份停止键判据，等于同一件事有两个作者。
  if (typeof bar._paintComposer === 'function') bar._paintComposer(s);
}

// 2026-07-21 maintainer [修进行中误判]：周期性兜底回收"卡死的进行中"。
//   此前回收路径都有洞：hook 系（claude）stop hook 丢失/hook server 掉线/事件错过时
//   无任何回收 → 实测卡在运行中 4 小时；card 系的 45min maxAge 只在静默计时器里
//   检查（完全无输出时永远不会触发）；gcWorking 在 watcher 卡死且无 turn-complete 时
//   永久置位。规则：
//   - card 系：hasSemanticCardWorking 的 45min maxAge（每次扫都真正执行）
//   - hook 系：45min 无任何 PTY 输出判卡死（_lastOutputTs 由 onTerminalOutput/语义起点维护）
//   - gcWorking：8s 无任何 partial-update（活着的 watcher 每 1.5s 必有 streaming）
function sweepStaleRunning() {
  const now = Date.now();
  let dirty = false;
  for (const s of sessions.values()) {
    if (isNativeAgent(s)) continue;
    if (s.status === 'running' && (s._runSource === 'semantic' || s._runSource === 'pty-semantic')) {
      if (s._agentWorking === 'card' && !hasSemanticCardWorking(s)) {
        const truth = getSessionRuntimeTruth(s, { now });
        const freshStrongPty = truth.state === RUNTIME_RUNNING
          && truth.confidence === CONFIDENCE_STRONG
          && now - Number(truth.observedAt || 0) <= 10 * 1000;
        if (freshStrongPty) {
          s._runSource = 'pty-semantic';
          s._agentWorking = 'pty';
        } else {
          s._runSource = null;
          s._agentWorking = null;
          observeSessionRuntime(s, {
            state: RUNTIME_UNKNOWN,
            source: 'stale-card-runtime',
            confidence: CONFIDENCE_INFERRED,
            observedAt: now,
            reason: 'missing-turn-complete',
          });
        }
        dirty = true;
      } else if (s._agentWorking === 'hook' && s._lastOutputTs && now - s._lastOutputTs > 45 * 60 * 1000) {
        s._runSource = null;
        s._agentWorking = null;
        observeSessionRuntime(s, {
          state: RUNTIME_UNKNOWN,
          source: 'stale-claude-hook-runtime',
          confidence: CONFIDENCE_INFERRED,
          observedAt: now,
          reason: 'missing-stop-or-pty-evidence',
        });
        dirty = true;
      } else if (s._agentWorking === 'pty' && s._lastOutputTs && now - s._lastOutputTs > 45 * 60 * 1000) {
        s._runSource = null;
        s._agentWorking = null;
        observeSessionRuntime(s, {
          state: RUNTIME_UNKNOWN,
          source: 'stale-pty-runtime',
          confidence: CONFIDENCE_INFERRED,
          observedAt: now,
          reason: 'no-current-runtime-evidence',
        });
        dirty = true;
      }
    }
    if (s.gcWorking && s._gcWorkingLastTs && now - s._gcWorkingLastTs > GC_WORKING_FRESH_MS) {
      s.gcWorking = false;
      dirty = true;
    }
  }
  if (dirty) scheduleSessionListRender();
}
setInterval(sweepStaleRunning, 60 * 1000);

// 「上轮未完成」：Hub 重启或 CLI 被杀时正在干活的会话，重启后没有进程，原生记录停在
// 一轮中间。以前它们和普通空闲长得一样。主进程只读记录尾部判断，这里只挂标记，
// 侧栏经 sessionRuntimeIssue 显示；不续跑、不重发。
const UNFINISHED_TURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
let _unfinishedTurnScanRunning = false;
async function scanUnfinishedTurns() {
  if (_unfinishedTurnScanRunning) return;
  _unfinishedTurnScanRunning = true;
  try {
    const now = Date.now();
    const { familyOf } = require('../core/unfinished-turn.js');
    const items = [];
    for (const s of sessions.values()) {
      if (!s || s.status === 'dormant' || s.hiddenFromSidebar || !s.transcriptPath || !familyOf(s.kind)) continue;
      if (isNativeAgent(s)) continue;
      const activeAt = Math.max(Number(s.updatedAt) || 0, Number(s.lastMessageTime) || 0, Number(s.lastCompletedAt) || 0);
      if (now - activeAt > UNFINISHED_TURN_WINDOW_MS) continue;
      items.push({ id: s.id, kind: s.kind, transcriptPath: s.transcriptPath });
    }
    if (!items.length) return;
    const results = await ipcRenderer.invoke('session:scan-unfinished-turns', { items });
    let dirty = false;
    for (const [id, result] of Object.entries(results || {})) {
      const s = sessions.get(id);
      if (!s || !result) continue;
      if (result.state === 'unfinished') {
        if (s.unfinishedTurn && s.unfinishedTurn.lastAt === result.lastAt) continue;
        s.unfinishedTurn = { lastAt: result.lastAt, reason: result.reason, message: result.message, acknowledged: false };
        dirty = true;
      } else if (result.state === 'finished' && s.unfinishedTurn) {
        delete s.unfinishedTurn;
        dirty = true;
      }
    }
    if (dirty) scheduleSessionListRender();
  } catch (error) {
    console.warn('[unfinished-turn] scan failed:', error && error.message);
  } finally {
    _unfinishedTurnScanRunning = false;
  }
}
setTimeout(scanUnfinishedTurns, 20 * 1000);
// 自动续跑巡逻器（P1）的提醒：挂到会话对象上，侧栏经 sessionRuntimeIssue 显示「疑似停住」，悬停看原因。
// 点开看过的巡逻提醒编号（会话 + 停顿时间，一个停顿一个），只记在本次 Hub 运行内。
const _patrolAckedIds = new Set();
function applyPatrolStalls(list) {
  const byId = new Map((Array.isArray(list) ? list : []).map(r => [r.sessionId, r]));
  let dirty = false;
  for (const s of sessions.values()) {
    const r = byId.get(s.id);
    if (r) {
      if (!s.patrolStall || s.patrolStall.id !== r.id || s.patrolStall.idleText !== r.idleText) {
        // 同一条提醒只是停顿时长在涨：保留「已看过」，不让侧栏 ⚠ 每分钟重新亮起。
        // 按提醒编号记住：提醒被临时撤下（如输入框有草稿）后同一停顿重建，也仍算看过（独立审查发现）。
        const acked = _patrolAckedIds.has(r.id) || !!(s.patrolStall && s.patrolStall.id === r.id && s.patrolStall.acked);
        s.patrolStall = { id: r.id, label: r.label, evidence: r.evidence, idleText: r.idleText, ...(r.cause ? { cause: r.cause } : {}), ...(r.resetAt ? { resetAt: r.resetAt } : {}), ...(r.autoNote ? { autoNote: r.autoNote } : {}), ...(acked ? { acked: true } : {}) };
        dirty = true;
      }
    } else if (s.patrolStall) { delete s.patrolStall; dirty = true; }
  }
  if (dirty) scheduleSessionListRender();
}
ipcRenderer.on('auto-resume:patrol', (_event, payload) => applyPatrolStalls(payload && payload.stalled));
setTimeout(() => { ipcRenderer.invoke('assistant:auto-resume', { action: 'list' }).then(r => applyPatrolStalls(r && r.stalled)).catch(() => {}); }, 15 * 1000);
setInterval(scanUnfinishedTurns, 5 * 60 * 1000);
// 侧栏「出错」的显示标记（W-G）：点开看过 → 灰色提示；「忽略」→ 不再显示。只记标记，不改会话；
// 存 localStorage，Hub 重启后同一条问题不会重新标红。这个号重新登录成功、或会话换了号后，登录与额度类失败降为灰色。
(() => {
  const runtimeIssue = require('../core/session-runtime-issue.js');
  const ACK_KEY = 'hub.runtime-issue-acks.v1';
  runtimeIssue.configureRuntimeIssueAcks({
    load: () => { try { return JSON.parse(localStorage.getItem(ACK_KEY) || '[]'); } catch { return []; } },
    save: entries => { try { localStorage.setItem(ACK_KEY, JSON.stringify(entries)); } catch {} },
  });
  // 只认「某个号登录成功」（账号中心 onLoginComplete → launch-auth-status），按服务商 + 账号 id 只灰这个号的失败；
  // 增删账号、切换启动默认号不算（W-G 审查 P1）。会话自己换了号由核心按失败时的账号比对，不靠事件。
  ipcRenderer.on('launch-auth-status', (_event, result) => {
    if (!result || !result.success) return;
    const key = runtimeIssue.accountKeyFromConnection(result.id, result.profileId);
    if (!key) return;
    const [provider, profileId] = key.split(':');
    if (runtimeIssue.noteAccountFixed(provider, profileId, Date.now())) scheduleSessionListRender();
  });
  // Codex 会话没写账号时跟随全局号：启动读一次配置里的全局 Codex 号，切换时跟着更新（只取账号编号）。
  const setDefaults = defaults => { if (runtimeIssue.setDefaultAccounts(defaults)) scheduleSessionListRender(); };
  // 成功读到才置「已读到」，读到空按默认号算；读失败保持「不知道」，没写账号的 Codex 会话不做账号比对
  // （宁可不灰，不拿猜的号判「换了号」，第 8 轮 / Codex #1908）。
  ipcRenderer.invoke('get-hub-config-raw')
    .then(cfg => { if (cfg && typeof cfg === 'object') setDefaults({ codex: cfg.codexSubscriptionProfile || null }); })
    .catch(() => {});
  // 切换范围是「只管新启动」时，运行中的会话还在用原来的号，不改比对用的默认号；账号编号为空也算切到默认号。
  ipcRenderer.on('codex-global-account-changed', (_event, p) => {
    if (!p || p.scope === 'launch') return;
    setDefaults({ codex: p.profileId || null });
  });
})();
// 状态对账：每分钟把在线会话「界面显示的运行状态」交给主进程，和原生记录尾部核对。
// 只记数与样本（core/status-audit.js），不改任何状态。
async function auditSessionStatus() {
  try {
    const { familyOf } = require('../core/unfinished-turn.js');
    const items = [];
    for (const s of sessions.values()) {
      if (!s || s.status === 'dormant' || !s.transcriptPath || !familyOf(s.kind)) continue;
      const truth = getSessionRuntimeTruth(s);
      items.push({ id: s.id, kind: s.kind, title: s.title, transcriptPath: s.transcriptPath, shown: truth.state, source: truth.source });
    }
    if (items.length) await ipcRenderer.invoke('session:status-audit', { items });
  } catch (error) {
    console.warn('[status-audit] scan failed:', error && error.message);
  }
}
setInterval(auditSessionStatus, 60 * 1000);
// Even fully idle sessions age across minute/day and dormant-window boundaries.
setInterval(scheduleSessionListRender, 60 * 1000);

// Hub → Claude /rename uses the same serialized submission path as the composer.
// A busy session keeps only the latest name; completion rechecks its live state.
function syncRenameToClaude(sessionId, title) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.runtimeBackend === 'claude-stream-json') {
    session._pendingRename = null;
    return;
  }
  const clean = String(title).replace(/[\r\n]/g, ' ').trim().slice(0, 80);
  if (!clean) return;
  session._pendingRename = clean;
  flushRenameToClaude(sessionId);
}

function flushRenameToClaude(sessionId) {
  const session = sessions.get(sessionId);
  if (!session?._pendingRename || session.runtimeBackend || session.status === 'dormant') return;
  if (['running', 'starting', 'waiting'].includes(getSessionRuntimeTruth(session).state)) return;
  const title = session._pendingRename;
  session._pendingRename = null;
  ipcRenderer.invoke('session:send-prompt', { sessionId, text: '/rename ' + title })
    .then(result => {
      if (!result?.ok || result.notSent) throw new Error(result?.message || 'CLI 未接受改名');
    })
    .catch(error => showPreviewNotice('Hub 名称已保存，CLI 名称未同步：' + error.message, 'error'));
}

// --- Inline rename ---
function startRename(sessionId, titleSpan) {
  const session = sessions.get(sessionId);
  if (!session) return;

  const input = document.createElement('input');
  input.className = 'terminal-title-input';
  input.value = session.title;

  let finished = false;
  const finish = async () => {
    if (finished) return;
    finished = true;
    const trimmed = input.value.trim();
    const changed = !!trimmed && trimmed !== session.title;
    if (changed) {
      // 本地必须自己落地，不能等 session-updated 的回声：那个 handler 的守卫是
      // `if (!local.userRenamed && session.title) local.title = session.title`，
      // 用来挡自动改名（OSC / auto-title）覆盖用户手动改的名字。但我们上一行刚把
      // userRenamed 置成 true，回声就被自己的守卫挡掉了 —— 改名于是只落到主进程，
      // 侧栏和顶栏还是旧名字，看起来像「点了没反应」。
      // 只有 dormant 分支原本歪打正着写了本地 title，所以休眠会话改名一直是好的，
      // 活着的会话（codex / codex-resume / 分支都属此列）一直是坏的。
      session.userRenamed = true;
      session.title = trimmed;
      // titleSpan 是进入改名前捕获的那个节点，下面会被放回 DOM。不同步刷新它，
      // 顶栏就会一直显示旧标题，直到切走再切回来触发 showTerminal 重建。
      titleSpan.textContent = trimmed;
      titleSpan.setAttribute('aria-label', `${trimmed} · 点击重命名`);
    }
    if (input.isConnected) input.replaceWith(titleSpan);
    if (!changed) return;
    renderSessionList();
    schedulePersist();
    // 休眠会话没有 PTY，也没有主进程侧的 session 对象要同步，到此为止。
    if (session.status === 'dormant') return;
    const renamed = await ipcRenderer.invoke('rename-session', { sessionId, title: trimmed, userRenamed: true });
    if (renamed?.nativeRename?.status === 'failed') showToast('Hub 名称已保存；Claude 历史同步失败：' + renamed.nativeRename.message, 'warning');
    if (session.kind === 'claude' || session.kind === 'claude-resume') {
      syncRenameToClaude(sessionId, trimmed);
    }
  };

  input.addEventListener('blur', finish);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') { input.value = session.title; input.blur(); }
  });

  titleSpan.replaceWith(input);
  input.focus();
  input.select();
}

// --- Session selection ---
let sessionOpenIntent = 0;
let coldJumpSeq = 0;
ipcRenderer.on('session-persistence-error', (_event, error) => {
  // 2026-12-05：角落卡片常驻到手动关闭，不再弹模态。
  require('./ui-feedback').showHubErrorNotice('会话信息未保存：' + error.message, { key: 'session-persistence-error', timeoutMs: 0 });
});
async function selectSession(id, opts = {}) {
  // 点开了这个会话：桌宠小圆点里它的「已完成」就拿掉。
  try { ipcRenderer.send('hub-pet:session-seen', String(id || '')); } catch (_) {}
  coldJumpSeq += 1;
  window.hubWorkspaces?.close();
  if (!opts.splitBypass && sessionSplit?.routesSelection()) return sessionSplit.route(id, undefined, opts);
  sessionSplit?.usePrimary();
  const intent = ++sessionOpenIntent;
  const reuseCardHistory = activeSessionId === id && !activeMeetingId && currentView === 'card'
    && terminalPanelEl.style.display !== 'none' && !terminalPanelEl.classList.contains('home-active');
  void savePreviewState({ nonBlocking: true });
  activeMeetingId = null;
  // Hiding the meeting DOM alone leaves meeting-room.js believing the room is
  // still active (pollers, draft state, and event guards keep running).  This
  // matters especially for avatar -> child-session navigation, but the same
  // lifecycle cleanup is required for every sidebar session switch.
  if (typeof MeetingRoom !== 'undefined'
      && typeof MeetingRoom.getActiveMeetingId === 'function'
      && MeetingRoom.getActiveMeetingId()
      && typeof MeetingRoom.closeMeetingPanel === 'function') {
    MeetingRoom.closeMeetingPanel();
  }
  if (window.__xresearchHide) window.__xresearchHide();
  if (window.__studyHide) window.__studyHide(); // 2026-09-01 学习面板互斥
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__squadLinkHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__rulesHide?.(); // 2026-10-12 规则面板互斥
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
    window.__profileHide?.(); window.__timerHide?.();
  setShellNavActive(null);
  const mrp = document.getElementById('meeting-room-panel');
  if (mrp) mrp.style.display = 'none';
  clearPreviewUI();
  const tp = document.getElementById('terminal-panel');
  if (tp) tp.style.display = '';

  const session = sessions.get(id);
  if (!session) return;
  const switching = activeSessionId !== id;
  if (switching && activeSessionId && currentView === 'card') {
    const previousOverlay = document.getElementById('msg-overlay');
    if (previousOverlay) {
      _cardOverlayFollowBottomBySession.set(activeSessionId, _isCardOverlayAtBottom(previousOverlay));
    }
  }
  const cachedBeforeSelect = terminalCache.get(id);
  const requestedBottomPin = opts && opts.forceScrollBottom === true;
  // 左侧栏的显式“跳到最新”适用于所有 CLI；Codex 仍保留首次打开自动置底，
  // 修复卡片视图里重复点击当前 Claude/Kimi 会话时请求被 kind 过滤掉的问题。
  const forceScrollBottom = requestedBottomPin
    || !!(isCodexKind(session.kind) && (!cachedBeforeSelect || !cachedBeforeSelect.opened));
  // 视图按会话记忆：先算出这个会话该用哪个视图，再决定要不要把焦点给终端
  // （卡片视图下抢终端焦点是错的）。
  const targetView = opts.inspectOnly ? 'pty' : selectionViewModeForSession(id, session);
  // keepFocus：助理页把这个会话垫在自己下面或放在右侧时，输入焦点留在助理页的输入框，不让会话的输入框接走。
  const shouldFocusTerminal = !opts.keepFocus && (switching || targetView === 'pty');
  activeSessionId = id;
  // showTerminal owns the history request (and the cached-view fast path).
  // Selecting a session must not start a second load through applyViewMode.
  applyViewMode(targetView, { remember: false, skipPreviousCardCapture: true });
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  cardMultiSelectController.setVisible(currentView === 'card' && !!activeSessionId);
  paintSidebarActiveTarget({ sessionId: id });

  // Dormant session: clicking wakes it via resume-session IPC. Don't render
  // terminal now — session-created handler below will take over once PTY is up.
  // Still switch selection and paint a pending surface immediately so a real
  // CLI restart never looks like a dropped click.
  if (session.status === 'dormant') {
    if (opts.inspectOnly) return;
    // 审查 #1：唤醒已在路上（切走再切回、连点）：只把卡片和输入框画回来（保留排队气泡），不再走占位与占用检查。
    if (_pendingDormantResumes.has(id)) {
      ipcRenderer.send('focus-session', { sessionId: null });
      if (!showDormantWakeCard(id, { keepOptimistic: true, focus: !opts.keepFocus })) showDormantResumePlaceholder(session);
      scheduleSessionListRender();
      return;
    }
    // Paint navigation before the main process checks ownership. No CLI is
    // started until that check succeeds (the card only reads history from disk);
    // an occupied session keeps its card with the reason and 重试 on the status
    // strip, and a newer selection cancels this intent.
    session._resumePending = true;
    session._openStatusIntent = intent;
    paintSidebarResumePending(id, true);
    ipcRenderer.send('focus-session', { sessionId: null });
    // 点开即可打字（2026-12-03 #222）：占用检查要等主进程回话（主进程忙时实测 1.3 秒），期间先把历史卡片和输入框画出来、光标进输入框；
    // 检查结果写在状态行，这期间发的话排队（唤醒后按序发出；被占用时撤回、原文放回输入框）。画不了卡片（终端视图偏好、只读）才用整屏占位。
    wakeSurface.begin(id, 'checking');
    const earlyCard = showDormantWakeCard(id, { focus: !opts.keepFocus });
    if (!earlyCard) showDormantResumePlaceholder(session, null, { checking: true });
    scheduleSessionListRender();
    const clearChecking = () => {
      if (session._openStatusIntent !== intent) return;
      delete session._openStatusIntent;
      if (!_pendingDormantResumes.has(id)) session._resumePending = false;
      const current = sessions.get(id);
      if (current?._openStatusIntent === intent) {
        delete current._openStatusIntent;
        if (!_pendingDormantResumes.has(id)) current._resumePending = false;
      }
      paintSidebarResumePending(id, !!current?._resumePending);
      scheduleSessionListRender();
    };
    let opening;
    try { opening = await ipcRenderer.invoke('session:open-status', id); }
    catch (error) { opening = { available: false, message: error.message || String(error) }; }
    if (intent !== sessionOpenIntent || activeSessionId !== id) {
      clearChecking();
      // 没有后继检查或唤醒接手时，收掉这次的「检查中」，免得状态行一直挂着、输入框里发的话一直排队（审查 2026-12-03）。
      if (!_pendingDormantResumes.has(id) && (activeSessionId !== id || !sessions.get(id)?._openStatusIntent)) wakeSurface.clear(id);
      return;
    }
    if (!opening?.available) {
      clearChecking();
      wakeSurface.fail(id, new Error(opening?.message || '会话占用状态暂时无法确认'));
      // 卡片已画出时留在卡片上（状态行写原因并给「重试」，输入框里的字不丢）；否则照旧整屏报错。
      if (!earlyCard) showDormantResumePlaceholder(session, new Error(opening?.message || '会话占用状态暂时无法确认'));
      return;
    }
    // session-created may have completed an existing wake while this check
    // was in flight. Render that live session instead of leaving a placeholder
    // waiting for an event which has already arrived.
    if (sessions.get(id)?.status !== 'dormant') { clearChecking(); return selectSession(id, opts); }
    delete session._openStatusIntent;
    // A dormant row can still carry the last run's disconnect alert. Record it
    // as read before resume replaces the dormant object; otherwise the first
    // full-screen repaint can replay the old error without an acknowledgement
    // signature and put the session straight back under “运行异常”.
    const acknowledgedFailure = acknowledgeSessionFailureState(session, { render: false, onlyIssueKey: opts.ackIssueKey });
    if (acknowledgedFailure) schedulePersist();
    session._resumePending = true;
    paintSidebarResumePending(id, true);
    ipcRenderer.send('focus-session', { sessionId: null });
    // 唤醒即可读、可打字：历史卡片和输入框先画出来，进程在后面起；画不了（终端视图偏好、只读）才退回整屏占位。
    const wakeCard = earlyCard || showDormantWakeCard(id, { focus: !opts.keepFocus });
    if (!wakeCard) showDormantResumePlaceholder(session);
    scheduleSessionListRender();
    void startDormantWake(id, opts, { wakeCard }).catch(() => {});
    return;
  }
  // Reading a reply must not dismiss a still-pending request for input.
  clearSessionCompletedUnread(session);
  // 2026-08-27：「运行异常/断连」是一个**提醒**信号，用户点开看过就算处理过了。
  // 原来 clearSessionConnectionIssue 只在提交提问或回答完成时调用，所以只是点开
  // 看一眼的话，那条断连会一直挂在侧栏「运行异常」组里下不去。
  // 2026-08-28 补齐：只清 connectionIssue 不够 —— 断连同时把 runtimeTruth 打成了
  // RUNTIME_FAILED（终态），且 TUI 重绘会把同一段报错文本再喂一遍。要一起降级
  // 终态 + 记住已确认签名，提醒才真的只提醒一次。
  if (!opts.inspectOnly) acknowledgeSessionFailureState(session, { onlyIssueKey: opts.ackIssueKey });
  ipcRenderer.send('focus-session', { sessionId: id });
  showTerminal(id, { focus: shouldFocusTerminal, forceScrollBottom, reuseCardHistory });
  for (const meeting of Object.values(meetings)) {
    if (meeting.subSessions?.includes(id)) markMeetingMemberRead(meeting.id, id);
  }
  scheduleSessionListRender();
  // Snapshot the current question signature as "read" AFTER showTerminal —
  // on first selection that's when cached.opened flips to true, and
  // getQuestionsSignature needs an opened buffer to read. Calling before
  // showTerminal always returned '' on first click, which then made the very
  // first AI reply after opening the session never bump unread.
  session.readSignature = getQuestionsSignature(id);
  // auto-focus 浮动输入框 — 与群聊 openMeeting (meeting-room.js IF-C2) 对称：
  //   点进 session 后用户可直接键盘输入，无需先点输入框。defer 50ms 让 xterm
  //   open + robustFit 的 rAF 链先跑完，避免被它抢焦点回去。
  setTimeout(() => {
    if (activeSessionId !== id) return; // 50ms 内用户又切走了
    if (opts.keepFocus) return;
    if (sessionSplit && !sessionSplit.isPrimaryFocused()) return;
    if (opts.focusTerminal) { terminalCache.get(id)?.terminal.focus(); return; }
    const inputBox = document.querySelector('.terminal-panel .floating-input-box');
    if (inputBox && document.activeElement !== inputBox) {
      inputBox.focus();
      // caret 移到内容末尾（保留草稿 caret 体验）
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(inputBox);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  }, 50);
  await restorePreviewForContext(`session:${id}`);
}

function setShellNavActive(value) {
  for (const [button, key] of [[btnHome, 'home'], [btnResearch, 'research']]) {
    if (!button) continue;
    const active = value === key;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

const launchCenter = createLaunchCenterController({
  document,
  ipcRenderer,
  openSessionModal: options => window.WorkspaceController.openNewSessionModal(options),
  closeSessionModal: () => window.WorkspaceController.closeNewSessionModal(),
  prepareGroupPanel: () => {
    const host = document.getElementById('launch-center-group-host');
    if (!host) throw new Error('launch-center-group-host missing');
    createMeetingByMode('group', {
      embedded: true,
      host,
      onCreated: () => launchCenter.close(),
    });
  },
  closeGroupPanel: () => {
    if (typeof window.closeMeetingCreateModal === 'function') window.closeMeetingCreateModal();
  },
  // CodeAgent 自带的 /resume 只列当前目录；这里改为 Hub 列出所有目录的记录（past-session-modals.js）。
  resumeSession: kind => kind === 'codeagent-resume'
    ? openResumeModal({ provider: 'codeagent' })
    : ipcRenderer.invoke('create-session', kind),
});
try { require('./launch-select-popover.js').installSelectPopover({ document, window, root: document.getElementById('new-session-menu') }); }
catch (error) { console.warn('[launch-center] 页面内下拉未启用：', error && error.message); }
window.LaunchCenter = launchCenter;
// 启动中心「负责人」下拉（2026-11-15 方案 A）：新建会话可挂到负责人名下当成员。
window.LaunchLeadPicker = require('./launch-center-lead-picker.js').createLaunchLeadPicker({ document, ipcRenderer, notify: (message, level) => showToast(message, level) });

// --- Unified launch center ---
btnNew.addEventListener('click', () => launchCenter.open('session'));
document.getElementById('btn-new-more').addEventListener('click', () => launchCenter.open('session'));
document.getElementById('acp-settings-open')?.addEventListener('click', () => {
  require('./acp-settings').openAcpSettings({ document, invoke:(...args)=>ipcRenderer.invoke(...args) })
    .catch(error => require('./ui-feedback').showHubAlert('ACP 配置未打开：' + error.message));
});

document.addEventListener('mousedown', (e) => {
  if (!wrapperEl.contains(e.target) && menuEl.style.display !== 'none') launchCenter.close();
});

// v1.5.1：弹窗升级为居中 modal 后，遮罩(::before)铺满 viewport，
// 点击遮罩区会落到弹窗元素本身（e.target === menuEl）→ 关闭。
// 点击内部 option/按钮 → e.target 是子元素，不关闭。
menuEl.addEventListener('mousedown', (e) => {
  if (e.target === menuEl) launchCenter.close();
});

// ESC 关闭任意打开的侧栏 modal
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (menuEl && menuEl.style.display !== 'none') launchCenter.close();
});

// --- Launcher (启动面板 v0.8.3 · 三精灵海报) ---
// 主 CTA 召集 AI 群聊;底部超链接 1v1 单聊(走 create-session)。
// 静态 DOM,无最近会话,无磁盘 IO,无 IPC 启动开销。
for (const cta of document.querySelectorAll('.launcher-cta')) {
  cta.addEventListener('click', () => {
    if (cta.dataset.launcherAction === 'group') {
      createMeetingByMode('group');
    }
  });
}
for (const link of document.querySelectorAll('.launcher-link')) {
  link.addEventListener('click', () => {
    const kind = link.dataset.launcherKind;
    if (kind) launchCenter.open('session', { kind });
  });
}

// --- Meeting buttons ---
if (btnHome) {
  btnHome.addEventListener('click', () => escapeToHome());
}
// --- Create Meeting ---
function createMeetingByMode(mode, options = {}) {
  if (typeof window.openMeetingCreateModal === 'function') {
    window.openMeetingCreateModal('group', options);
  } else {
    console.error('[createMeetingByMode] meeting-create-modal not loaded');
  }
}

// --- Resume/search past session modals ---
function normalizeSearchHitPath(value) {
  if (!value) return '';
  try { return path.resolve(String(value)).replace(/\\/g, '/').toLowerCase(); }
  catch { return String(value).replace(/\\/g, '/').toLowerCase(); }
}

function findExistingSessionForSearchHit(hit) {
  if (!hit) return null;
  if (hit.hubSessionId && sessions.has(hit.hubSessionId)) return sessions.get(hit.hubSessionId);
  if (!hit.nativeSessionId) return null;
  const matches = [];
  for (const session of sessions.values()) {
    if (!session || session.meetingId) continue;
    if (hit.nativeFamily === 'claude' && session.ccSessionId === hit.nativeSessionId) matches.push(session);
    if (hit.nativeFamily === 'codex' && session.codexSid === hit.nativeSessionId) {
      const hitRoot = normalizeSearchHitPath(hit.codexSessionsRoot);
      const sessionRoot = normalizeSearchHitPath(session.codexSessionsRoot);
      if (!hitRoot || !sessionRoot || hitRoot === sessionRoot) matches.push(session);
    }
    if ((hit.nativeFamily === 'gemini' || hit.provider === 'gemini') && session.geminiChatId === hit.nativeSessionId) {
      const hitHome = normalizeSearchHitPath(hit.antigravityProfileHome);
      const sessionHome = normalizeSearchHitPath(session.antigravityProfileHome);
      if (!hitHome || !sessionHome || hitHome === sessionHome) matches.push(session);
    }
  }
  matches.sort((a, b) => {
    const aLive = a.status !== 'dormant' ? 1 : 0;
    const bLive = b.status !== 'dormant' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    const bAt = Number(b.lastCompletedAt || b.lastMessageTime || b.updatedAt || 0);
    const aAt = Number(a.lastCompletedAt || a.lastMessageTime || a.updatedAt || 0);
    return bAt - aAt;
  });
  return matches[0] || null;
}

async function waitForRendererSession(sessionId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = sessions.get(sessionId);
    if (session) return session;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return sessions.get(sessionId) || null;
}

function focusOrdinarySearchHit(hit, preview) {
  const overlay = document.getElementById('msg-overlay');
  if (!overlay) return false;
  const eventId = hit && hit.bestMatch && hit.bestMatch.eventId;
  let card = null;
  if (eventId && eventId !== 'title') {
    try { card = overlay.querySelector(`.turn-card[data-turn-id="${CSS.escape(String(eventId))}"]`); }
    catch {}
    // Claude history exposes each assistant message under the parser's display
    // ID, while the search index retains the underlying transcript entry ID.
    if (!card && hit.nativeFamily === 'claude') {
      card = overlay.querySelector(`.turn-card[data-turn-id="${CSS.escape('claude-message-' + String(eventId))}"]`);
    }
  }
  if (card) {
    cardFollowScroll.pause();
    card.classList.add('global-search-focus');
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { if (card.isConnected) card.classList.remove('global-search-focus'); }, 1500);
    return true;
  }

  const match = preview && Array.isArray(preview.context)
    ? (preview.context.find(item => item && item.isMatch) || preview.context[0])
    : null;
  const text = match && match.text || hit && hit.bestMatch && hit.bestMatch.text || '';
  if (!text) return false;
  const existing = overlay.querySelector('.global-search-history-focus');
  if (existing) existing.remove();
  const notice = document.createElement('section');
  notice.className = 'global-search-history-focus';
  const title = document.createElement('strong');
  title.textContent = eventId === 'title'
    ? '搜索历史 · 命中会话标题'
    : '搜索历史 · 命中较早历史（当前卡片窗口之外）';
  const body = document.createElement('p');
  body.textContent = text;
  notice.append(title, body);
  cardFollowScroll.pause();
  overlay.prepend(notice);
  notice.scrollIntoView({ block: 'start', behavior: 'smooth' });
  return true;
}

async function createSessionFromSearchHit(hit) {
  const { resumeRequestForSearchHit } = require('./search-hit-resume');
  let codeagentModel;
  if (hit && hit.provider === 'codeagent') {
    // 与启动中心「恢复会话」→ CodeAgent 相同：用「设为默认」的 CodeAgent 模型，没设就由 Hub 用默认模型。
    try { codeagentModel = ((await ipcRenderer.invoke('get-hub-config')) || {}).defaultModels?.codeagent || undefined; } catch { codeagentModel = undefined; }
  }
  const request = resumeRequestForSearchHit(hit, { codeagentModel });
  if (!request) return null;
  return ipcRenderer.invoke('create-session', request);
}

async function openGlobalSearchHit(hit, opts = {}) {
  if (!hit) return null;
  if (hit.provider === 'meeting' || hit.meetingId) {
    const meetingId = hit.meetingId;
    if (!meetingId || !meetings[meetingId]) throw new Error('群聊记录已不存在');
    await selectMeeting(meetingId, { forceScrollBottom: false });
    const openedAt = Date.now();
    const saved = await ipcRenderer.invoke('update-meeting-sync', { meetingId, fields: { lastMessageTime: openedAt } });
    if (!saved) throw new Error('群聊已打开，但侧栏活动时间保存失败');
    meetings[meetingId].lastMessageTime = openedAt;
    schedulePersist();
    sessionListRenderer.revealSearchItem(meetingId);
    if (opts.focus && typeof MeetingRoom !== 'undefined' && typeof MeetingRoom.focusSearchHit === 'function') {
      const target = opts.preview && Array.isArray(opts.preview.context)
        ? (opts.preview.context.find(item => item && item.isMatch) || opts.preview.context[0])
        : null;
      requestAnimationFrame(() => MeetingRoom.focusSearchHit({
        eventId: hit.bestMatch && hit.bestMatch.eventId,
        text: target && target.text || hit.bestMatch && hit.bestMatch.text || '',
      }));
    }
    return { type: 'meeting', id: meetingId };
  }

  // 冷会话先载入，否则会被当成「界面里没有」而从原生记录另建一个重复会话。
  if (hit.hubSessionId && !sessions.has(hit.hubSessionId)) await ensureColdSessionLoaded(hit.hubSessionId);
  let target = findExistingSessionForSearchHit(hit);
  if (target && target.status === 'dormant') {
    await resumeDormantSession(target.id, { forceScrollBottom: false });
    target = sessions.get(target.id) || target;
  }
  if (!target) {
    const created = await createSessionFromSearchHit(hit);
    if (!created || !created.id) throw new Error('无法恢复这个原生会话');
    target = await waitForRendererSession(created.id) || created;
  }
  if (!target || !target.id) throw new Error('会话记录已不存在');
  await selectSession(target.id, { forceScrollBottom: !opts.focus });
  const recorded = await ipcRenderer.invoke('session:record-history-open', { sessionId: target.id });
  if (!recorded?.ok) throw new Error(recorded?.message || '会话已打开，但侧栏活动时间保存失败');
  const openedSession = sessions.get(target.id);
  if (openedSession) {
    openedSession.lastMessageTime = Math.max(openedSession.lastMessageTime || 0, recorded.at);
    openedSession.hiddenFromSidebar = false;
  }
  // 群聊成员仍从原群聊入口进入，避免复制成一个普通会话。
  const parentId = openedSession?.meetingId || Object.values(meetings).find(m => m.subSessions?.includes(target.id))?.id;
  if (parentId && meetings[parentId]) {
    const saved = await ipcRenderer.invoke('update-meeting-sync', { meetingId: parentId, fields: { lastMessageTime: recorded.at } });
    if (!saved) throw new Error('会话已打开，但所属群聊的活动时间保存失败');
    meetings[parentId].lastMessageTime = recorded.at;
  }
  schedulePersist();
  sessionListRenderer.revealSearchItem(parentId || target.id, target.id);

  if (opts.focus) {
    // 搜索命中要在卡片视图里看，但这是导航副作用而非用户的视图偏好，不写记忆。
    // 停掉「定位到最新提问」：这次要看的是搜索命中，不让定位或补载在命中后把视图拉走。
    cardFollowScroll.pause();
    applyViewMode('card', { remember: false });
    const loaded = await loadSessionHistoryToOverlay(target.id, { forceScrollBottom: false });
    if (loaded && loaded.mounted > 0) _cardHistoryHydratedSid = target.id;
    focusOrdinarySearchHit(hit, opts.preview);
  }
  return { type: 'session', id: target.id };
}

// 侧栏这些标题（会话 + 群聊）本来就在内存里，一共约 10KB。交给搜索弹窗做
// 「输入即出」的即时层，不走 IPC、不等 SQLite 全文索引 —— 见 core/title-index.js。
// hubSessionId / meetingId 必须带上：openGlobalSearchHit 靠它们找回真正的会话。
function collectLocalSearchTitles() {
  const out = [];
  for (const session of sessions.values()) {
    // 渲染层的会话对象用的是 `id`（`hubId` 只是落盘时的字段名，见 :6090 的 hubId: s.id）。
    if (!session || !session.id || session.hiddenFromSidebar) continue;
    if (session.meetingId) continue;              // 群聊子会话挂在群聊下面，不单列
    if (session.purpose === 'xresearch-research') continue;
    const kind = String(session.kind || '');
    const provider = isClaudeFamily(kind) ? 'claude'
      : isCodexKind(kind) ? 'codex'
        : /^gemini(?:-resume)?$/i.test(kind) ? 'gemini'
          : /^kimi(?:-resume)?$/i.test(kind) ? 'kimi'
            : kind.startsWith('deepseek') ? 'deepseek' : 'claude';
    out.push({
      key: `live-session:${session.id}`,
      hubSessionId: session.id,
      title: session.title,
      provider,
      kind,
      cwd: session.cwd || null,
      projectLabel: session.workspaceLabel || null,
      updatedAt: Number(session.lastMessageTime || session.lastCompletedAt || session.updatedAt || 0) || 0,
    });
  }
  for (const meeting of Object.values(meetings || {})) {
    if (!meeting || !meeting.id) continue;
    out.push({
      key: `live-meeting:${meeting.id}`,
      meetingId: meeting.id,
      title: meeting.title,
      provider: 'meeting',
      kind: 'meeting',
      cwd: meeting.workspace || null,
      projectLabel: meeting.workspaceLabel || null,
      updatedAt: Number(meeting.lastMessageTime || meeting.lastCompletedAt || meeting.createdAt || 0) || 0,
    });
  }
  return out;
}

const pastSessionModals = createPastSessionModals({
  document,
  window,
  ipcRenderer,
  clipboard,
  escapeHtml,
  getSessions: () => sessions,
  getLocalTitles: collectLocalSearchTitles,
  selectSession: (sessionId, opts) => selectSession(sessionId, opts),
  openSearchHit: (hit, opts) => openGlobalSearchHit(hit, opts),
  searchCardRenderer: turnCardRenderer,
  openSearchPath: (filePath, opts) => openPathInHub(filePath, { ...opts, throwOnError: true }),
});
const { openResumeModal, openSearchModal } = pastSessionModals;
// One ordinary click opens HTTP(S), file:// and local paths through the same
// Hub provider used by card view. Relative paths are resolved against the
// owning session cwd. Previewable files and directories stay inside Hub;
// unsupported file formats continue to use their system application.
//
async function openPathInHub(filePath, opts = {}) {
  const fail = (message, target, detail) => {
    const error = new Error(detail ? `${message}：${detail}` : message);
    console.warn('[hub] path open failed:', target || filePath, '->', error.message);
    if (typeof showPreviewNotice === 'function') showPreviewNotice(error.message, 'error');
    if (opts.throwOnError) throw error;
    return { ok: false, path: target || null, error: error.message };
  };
  const cwd = opts.cwd || null;
  const previewOptions = {
    pinned: opts.pinned === true,
    preview: opts.pinned === true ? false : opts.preview !== false,
  };
  if (typeof opts.fullscreen === 'boolean') previewOptions.fullscreen = opts.fullscreen;
  // 链接带的行号（#L12-L34）一并交给预览面板（P1-6）。
  if (Number(opts.line) > 0) previewOptions.line = Number(opts.line);
  if (Number(opts.endLine) > 0) previewOptions.endLine = Number(opts.endLine);
  const raw = _cleanPathCandidate(filePath);
  if (!raw) return fail('路径为空或无法识别', null);
  if (/^https?:\/\//i.test(raw)) {
    await openPreviewPanel(raw, previewOptions);
    return { ok: true, path: raw, type: 'preview' };
  }
  const fullPath = _normalizeLocalPathForOpen(raw, cwd, opts.requireExistsForRel !== false);
  if (!fullPath) return fail('路径不存在或无法解析', raw);
  // A share path is checked off the main thread: an unreachable server would
  // otherwise freeze the window until the SMB timeout on a single click.
  if (await _isDirectoryPathAsync(fullPath)) {
    const manager = fileManagerPanel || window.FileManagerPanel;
    if (!manager || typeof manager.openDirectory !== 'function') {
      return fail('文件管理尚未就绪', fullPath);
    }
    const activeContext = typeof getActiveFileManagerContext === 'function'
      ? getActiveFileManagerContext()
      : null;
    const requestedRoot = cwd || (activeContext && activeContext.cwd) || fullPath;
    const context = {
      cwd: requestedRoot,
      label: opts.workspaceLabel
        || (activeContext && normalizeSearchHitPath(activeContext.cwd) === normalizeSearchHitPath(requestedRoot)
          ? activeContext.label
          : ''),
    };
    let opened;
    try { opened = await manager.openDirectory(fullPath, context); }
    catch (error) { return fail('文件管理打开失败', fullPath, String(error && error.message || error)); }
    if (!opened || opened.ok !== true) {
      return fail('文件管理打开失败', fullPath, opened && opened.error);
    }
    return { ok: true, path: fullPath, root: opened.root || fullPath, type: 'file-manager' };
  }
  if (PREVIEW_PATH_RE.test(fullPath)) {
    await openPreviewPanel(fullPath, previewOptions);
    return { ok: true, path: fullPath, type: 'preview' };
  }
  let err;
  try { err = await ipcRenderer.invoke('open-path', fullPath); }
  catch (error) { return fail('文件打开失败', fullPath, String(error && error.message || error)); }
  if (err) return fail('文件打开失败', fullPath, err);
  return { ok: true, path: fullPath, type: 'external' };
}
window.openPathInHub = openPathInHub;

window.collectPathCandidates = collectPathCandidates;

function getSessionCwd(sessionId) {
  try { return (sessions.get(sessionId) || {}).cwd || null; } catch { return null; }
}

function getActivePreviewCwd() {
  const focusedId = getFocusedSessionId();
  if (focusedId) return getSessionCwd(focusedId);
  const meeting = activeMeetingId ? meetings[activeMeetingId] : null;
  const subSessions = meeting && Array.isArray(meeting.subSessions) ? meeting.subSessions : [];
  for (const sessionId of subSessions) {
    const cwd = getSessionCwd(sessionId);
    if (cwd) return cwd;
  }
  return null;
}

const registerLocalPathLinks = createTerminalLinkRegistrar({
  getCwd: getSessionCwd,
  openPathInHub: (target, opts) => openPathInHub(target, { ...opts, throwOnError: true }),
  onError: message => showPreviewNotice(message, 'error'),
  // 终端链接识别超时记进 window-events.log：只记会话、读了几行、耗时，不记终端内容。
  onScanBudgetExceeded: detail => {
    try { ipcRenderer.send('hub:page-window-event', { event: 'terminal-link-budget', ...detail }); } catch {}
  },
  onContextMenu: (rawPath, x, y) => {
    // pathLinkContextMenu is initialized later in this file; callback body
    // runs only when user right-clicks, by then it's been assigned.
    if (typeof pathLinkContextMenu !== 'undefined' && pathLinkContextMenu) {
      pathLinkContextMenu.open(rawPath, x, y);
    }
  },
});

// Strip artifacts we ourselves injected into the user's prompt before
// forming the sidebar preview. Today that's just clipboard-image paths:
// Ctrl+V on an image calls save-clipboard-image and pastes the resulting
// absolute path into the terminal, so CC's transcript records the path
// immediately before the user's typed text. Without this the 60-char
// preview is pure path and the real question is truncated away.
function buildPreviewFromUserMessage(raw) {
  const plain = require('../core/assistant-context-display').assistantContextPlainText(String(raw));
  let clean = String(plain).replace(HUB_IMG_PATH_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 60 ? clean.substring(0, 58) + '…' : clean;
}

// --- File Preview Panel ---
function refitActiveTerminalFromPreview() {
  const sid = activeSessionId;
  if (!sid) return;
  const cached = terminalCache.get(sid);
  if (!cached || !cached.opened) return;
  requestAnimationFrame(() => {
    if (!cached.container.offsetWidth) return;
    fitAndResizeTerminal(sid, cached, { force: true });
  });
}

const previewClipboard = process.env.CLAUDE_HUB_E2E === '1'
    && process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD === '1'
  ? {
      writeText(value) {
        window.__hubE2EPreviewClipboardText = String(value);
      },
    }
  : clipboard;
const previewPanel = createPreviewPanelController({
  document,
  onBeforeOpen: () => sessionImmersive?.exit(),
  ipcRenderer,
  shell,
  clipboard: previewClipboard,
  copyText: previewClipboard === clipboard ? (text, options) => clipboardController.copyText(text, options) : null,
  fs,
  marked,
  DOMPurify,
  getActiveSessionId: getFocusedSessionId,
  getActiveMeetingId: () => activeMeetingId,
  getActiveCwd: getActivePreviewCwd,
  openPath: (filePath, openOptions = {}) => openPathInHub(filePath, {
    cwd: getActivePreviewCwd(),
    requireExistsForRel: false,
    throwOnError: true,
    ...openOptions,
  }),
  refitActiveTerminal: refitActiveTerminalFromPreview,
  onReturnToConversation: (key) => {
    // Resume the existing follow controller after the source becomes visible;
    // it also owns subsequent resize/layout changes and respects manual scrolling.
    if (key.startsWith('meeting:')) {
      document.querySelector('#meeting-room-panel .mr-gc-messages')?._cardFollowController?.follow();
      return;
    }
    if (!key.startsWith('session:')) return;
    const sid = key.slice('session:'.length);
    const overlay = sessionSplit?.isSecondaryFocused()
      ? sessionSplit.secondary().overlay : document.getElementById('msg-overlay');
    overlay?._cardFollowController?.follow();
    const cached = terminalCache.get(sid);
    if (cached) {
      cached._codexFollowBottom = true;
      cached._codexUserScrollIntentUntil = 0;
      pinTerminalViewportToBottom(cached);
      scheduleCodexBottomPin(sid, cached);
    }
  },
  onCopyFeedback: feedback => clipboardController.showFeedback(feedback),
  onSelectionContextMenu: (text, x, y) => cardSelectionContextMenu.open(text, x, y),
});
const {
  openPreviewPanel,
  closePreviewPanel,
  savePreviewState,
  clearPreviewUI,
  restorePreviewForContext,
  openQuickOpen: openPreviewQuickOpen,
  dropPreviewContext,
  showPreviewNotice,
} = previewPanel;
// P0.6+: 暴露给 meeting-room.js 的"📖 记忆"按钮使用
window.openPreviewPanel = openPreviewPanel;
window.openPreviewQuickOpen = openPreviewQuickOpen;

function getActiveFileManagerContext() {
  const focusedId = getFocusedSessionId();
  if (focusedId) {
    const session = sessions.get(focusedId);
    // sessionStartedAt 供文件面板「本会话改动」使用；取不到时为 0，面板不显示该区。
    return session ? {
      cwd: session.cwd || '',
      label: session.workspaceLabel || '',
      sessionStartedAt: Number(session.spawnedAt) || 0,
    } : null;
  }
  const meeting = activeMeetingId ? meetings[activeMeetingId] : null;
  if (!meeting) return null;
  return {
    cwd: meeting.workspace || getActivePreviewCwd() || '',
    label: meeting.workspaceLabel || '',
  };
}

function addFilePathsToConversation(paths, targetId) {
  const id = targetId || getFocusedSessionId();
  if (!id) {
    if (window.MeetingRoom?.appendFilePaths) return window.MeetingRoom.appendFilePaths(paths);
    throw new Error('请先打开一个会话');
  }
  const targetSession = sessions.get(id);
  if (targetSession?.readOnly) throw new Error('目标会话输入框不可用，请先打开会话');
  const bar = [...document.querySelectorAll('.floating-input-bar')].find(node => node.dataset.sessionId === id);
  const box = bar?.querySelector('.floating-input-box');
  const ctrl = nativeDraftControllers.get(id);
  if (!box || box.getAttribute('contenteditable') === 'false') {
    if (targetSession && targetSession.status !== 'dormant' && !box && ctrl?.state?.current && !ctrl?.state?.failure) {
      restoreUnsentComposerText(id, null, paths.join('\n'));
      return true;
    }
    throw new Error('目标会话输入框不可用，请先打开会话');
  }
  appendToContenteditable(box, paths.join('\n'));
  placeCaretAtContenteditableEnd(box);
  saveFloatingInputDraft(id, box);
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.focus();
  return true;
}

// Only consume drags originating from the file manager; native file-drop routing stays intact.
document.addEventListener('dragover', event => {
  if (event.dataTransfer?.types.includes('application/x-hub-files') && event.target.closest('.floating-input-box, #mr-input-box')) {
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy';
  }
}, true);
document.addEventListener('drop', event => {
  const incoming = event.dataTransfer?.getData('application/x-hub-files');
  const box = event.target.closest('.floating-input-box, #mr-input-box');
  if (!incoming || !box) return;
  event.preventDefault(); event.stopImmediatePropagation();
  try {
    const paths = JSON.parse(incoming);
    if (!Array.isArray(paths) || !paths.length || !paths.every(value => typeof value === 'string' && path.isAbsolute(value))) throw new Error('无效的文件路径');
    if (box.id === 'mr-input-box') window.MeetingRoom.appendFilePaths(paths);
    else addFilePathsToConversation(paths, box.closest('.floating-input-bar').dataset.sessionId);
  } catch (error) { chatgptBridgeController.showStatus(error.message, 'error'); }
}, true);

fileManagerPanel = createFileManagerPanel({
  document,
  window,
  ipcRenderer,
  getActiveContext: getActiveFileManagerContext,
  addToConversation: addFilePathsToConversation,
  listConversationTargets: () => {
    const mountedIds = new Set([...document.querySelectorAll('.floating-input-bar')].map(node => node.dataset.sessionId).filter(Boolean));
    const hasReadyDraftCtrl = id => {
      const ctrl = nativeDraftControllers.get(id);
      return Boolean(ctrl?.state?.current && !ctrl?.state?.failure);
    };
    return [...sessions.values()]
      .filter(session => session && !session.readOnly && session.status !== 'dormant' && !session._isMeeting && !session.meetingId && !session.hiddenFromSidebar && (mountedIds.has(session.id) || hasReadyDraftCtrl(session.id)))
      .map(session => ({ id: session.id, label: session.title || session.id }));
  },
  openPathInHub: (filePath, openOptions = {}) => openPathInHub(filePath, {
    cwd: getActivePreviewCwd(),
    requireExistsForRel: false,
    ...openOptions,
  }),
  onLayoutChange: refitActiveTerminalFromPreview,
});
fileManagerPanel.init();
window.FileManagerPanel = fileManagerPanel;

// main.js 的最后一道导航保护：若某个未接线/第三方生成的 file:// 链接试图替换 Hub
// 主页面，main 会阻止整页导航并把本地路径送回这里，仍按统一规则打开预览面板。
ipcRenderer.on('preview-local-file', (_event, filePath) => {
  openPathInHub(filePath, {
    cwd: getActivePreviewCwd(),
    requireExistsForRel: false,
  });
});

// 2026-05-23 maintainer：补全 main.js nav-guard 副作用 — 群聊/会议消息中 marked 渲染
//   出的 <a href="http(s)://..."> 若不在 capture 阶段截走，会触发主 webContents
//   will-navigate / setWindowOpenHandler，被 nav-guard 一律 shell.openExternal
//   弹到系统浏览器，绕过 in-app 预览。preview-body 内由 controller 自己处理，
//   rt-file-link 由 meeting-room.js 处理，其余 http(s) / 原始 file:// 链接统一走预览面板。
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  if (a.closest('#preview-body')) return;
  if (a.classList.contains('rt-file-link')) return;
  const href = a.getAttribute('href') || '';
  const isWebUrl = /^https?:\/\//i.test(href);
  const isLocalFileUrl = /^file:/i.test(href);
  if (!isWebUrl && !isLocalFileUrl) return;
  e.preventDefault();
  e.stopPropagation();
  if (isLocalFileUrl) {
    try {
      openPathInHub(fileURLToPath(href), {
        cwd: getActivePreviewCwd(),
        requireExistsForRel: false,
      });
    } catch (error) {
      console.warn('[hub] invalid local file link blocked:', href, error && error.message);
    }
    return;
  }
  openPreviewPanel(href, { preview: true });
}, true);

// --- Terminal buffer reading and activity monitor ---
function classifySessionRuntimeFrame(session, lines) {
  if (isNativeSession(session)) return { state: 'unknown', confidence: 'none', reason: 'native-only' };
  if (isClaudeRuntimeSession(session)) return classifyTerminalRuntime('claude', lines);
  if (session && isCodexKind(session.kind)) return classifyTerminalRuntime('codex', lines);
  // Antigravity 终端（2026-12-03）：只用画面识别「停止后已中断」这一种（见 applyPtyRuntimeObservation）；其余回合起止仍以会话记录为准。
  // 只往外报「已中断」：其余画面结论一律 unknown，后台输出监视器（terminal-activity-monitor 的静默收尾、兜底回收）保持原样（审查 #1）。
  if (session && /^gemini(?:-resume)?$/.test(session.kind || '')) {
    const frame = classifyTerminalRuntime('gemini', lines);
    return frame.reason === 'antigravity-interrupted' ? frame : { state: 'unknown', confidence: 'none', reason: 'antigravity-frame-not-used', evidence: '' };
  }
  return { state: 'unknown', confidence: 'none', reason: 'unsupported-runtime', evidence: '' };
}

function clearSessionConnectionIssue(sessionOrId, options = {}) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!session || !session.connectionIssue) return false;
  const issueMessage = String(session.connectionIssue.message || '');
  // 记下被清掉的那条签名。TUI（尤其 Codex）会把整屏反复重绘，同一段报错文本会
  // 一次次重新流过 PTY；不记签名的话，用户点进来清掉的下一帧就又被判成断连，
  // 「运行异常」永远下不去 —— 这正是 2026-08-28 用户反馈的现象。
  if (options.acknowledged !== false) markStreamDisconnectAcknowledged(session);
  session.connectionIssue = null;
  session._streamDisconnectTail = '';
  if (issueMessage && session.lastError === issueMessage) session.lastError = null;
  if (options.render !== false) {
    scheduleSessionListRender();
    schedulePersist();
  }
  return true;
}

// 用户点进会话 = 看过这条提醒了。与「等你响应」「已完成未读」同一套语义：
// 提醒只提醒一次，处理过就撤掉，除非它再次发生。
// 除了清 connectionIssue，还必须把 RUNTIME_FAILED 降下来 —— 它是终态，
// session-runtime-truth 的 terminal-state-resurrection 守卫会挡住后续的弱证据，
// 光清 connectionIssue 的话会话照样挂在「⚠ 运行异常」分区里。
function acknowledgeSessionFailureState(sessionOrId, options = {}) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!session) return false;
  // 从出错浮层点「打开会话」：只记浮层那一条已看过，同一会话当时别的、或刚冒出的新问题不跟着变灰（第 8 轮）。
  const onlyKey = options.onlyIssueKey || null;
  // 只记这一条的确认键就返回：不清断连、不改「上轮未完成」与巡逻标记、不把失败态降为空闲——这些会顺带
  // 撤掉同会话别的问题（Codex #1984、agy #1986）。那一条已经不在（换成了新的一次）时确认什么都不做。
  if (onlyKey) {
    const changedOnly = require('../core/session-runtime-issue.js').acknowledgeRuntimeIssue(session, 'seen', null, { onlyKey });
    if (changedOnly && options.render !== false) { scheduleSessionListRender(); schedulePersist(); }
    return changedOnly;
  }
  // 先按当前这条问题记「已看过」：结构化会话的失败、断开、待核对不归 renderer 改状态，只能降为灰色提示（W-G）。
  let changed = require('../core/session-runtime-issue.js').acknowledgeRuntimeIssue(session, 'seen');
  changed = clearSessionConnectionIssue(session, { render: false }) || changed;
  if (session.unfinishedTurn && !session.unfinishedTurn.acknowledged) {
    session.unfinishedTurn.acknowledged = true;
    changed = true;
  }
  // 提醒本身仍留在「当前概览 → 续跑」里，续跑 / 忽略 / 自动续都不受影响；同一停顿换了新提醒（id 变了）会重新亮。
  if (session.patrolStall && !session.patrolStall.acked) {
    session.patrolStall.acked = true;
    _patrolAckedIds.add(session.patrolStall.id);
    if (_patrolAckedIds.size > 500) _patrolAckedIds.delete(_patrolAckedIds.values().next().value);
    changed = true;
  }
  if (getSessionRuntimeTruth(session).state === RUNTIME_FAILED) {
    const applied = observeSessionRuntime(session, {
      state: RUNTIME_IDLE,
      source: 'user-acknowledged-failure',
      // 用户亲眼看过，是这条时间线上最强的证据；低一档会被存量 FAILED 压住。
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Date.now(),
      reason: 'user-opened-session-after-failure',
    });
    if (applied && applied.applied) changed = true;
  }
  if (changed && options.render !== false) {
    scheduleSessionListRender();
    schedulePersist();
  }
  return changed;
}

function raiseStreamDisconnectFailure(sessionId, issue, options = {}) {
  const session = sessions.get(sessionId);
  if (!isAiRuntimeSession(session) || session.status === 'dormant' || !issue) return false;
  const observedAt = Number(options.observedAt) || Date.now();
  issue = { ...issue, observedAt };
  if (!shouldRaiseStreamDisconnect(session, issue)) return false;

  session._connectionIssueAck = null;
  session.connectionIssue = {
    type: issue.type,
    message: issue.message,
    signature: issue.signature,
    observedAt,
    occurrenceId: issue.occurrenceId || null,
    turnId: issue.turnId || null,
  };
  session.lastError = issue.message;
  clearSessionAttention(session);
  const runStartedAt = Number(session.runStartedAt) || 0;
  if (runStartedAt > 0 && observedAt >= runStartedAt) {
    session.lastRunStartedAt = runStartedAt;
    session.lastRunDurationMs = observedAt - runStartedAt;
  }
  session.runStartedAt = null;
  if (isCodexKind(session.kind)) clearCodexCardWorking(sessionId);
  else {
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, observedAt);
  }
  observeSessionRuntime(session, {
    state: RUNTIME_FAILED,
    source: options.authoritative ? 'codex-task-complete-error' : 'pty-stream-disconnected',
    confidence: options.authoritative ? CONFIDENCE_AUTHORITATIVE : CONFIDENCE_STRONG,
    observedAt,
    startedAt: runStartedAt,
    completedAt: observedAt,
    turnId: issue.turnId || null,
    reason: 'network-stream-disconnected',
    evidence: issue.message,
  });
  _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return true;
}

function noteStreamDisconnect(sessionId, data) {
  if (isNativeSession(sessions.get(sessionId))) return false;
  const session = sessions.get(sessionId);
  if (!isAiRuntimeSession(session) || session.status === 'dormant') return false;
  const tracked = appendStreamDisconnectChunk(session._streamDisconnectTail, data);
  session._streamDisconnectTail = tracked.tail;
  if (!tracked.issue) return false;
  return raiseStreamDisconnectFailure(sessionId, tracked.issue);
}

// PTY 跑的 Claude / Codex：这一轮是否已被 hook / transcript / rollout 权威地结束。
// 所有「凭终端画面写运行中」的入口都先问它：结束了的一轮，只能由 UserPromptSubmit、
// task_started 这类新的边界重新开启，屏幕上的旧帧（包括 Stop hook 运行时的状态行）不行。
function ptyTurnClosedAuthoritatively(session, truth = getSessionRuntimeTruth(session)) {
  return !!session && session.agentRuntime === 'pty' && !!truth
    && [RUNTIME_COMPLETED, RUNTIME_IDLE, 'interrupted', RUNTIME_FAILED].includes(truth.state)
    && truth.confidence === CONFIDENCE_AUTHORITATIVE;
}

// hook 子进程是各自独立完成的，到达顺序不保证：一轮已经关闭后，还可能收到它的
// PreToolUse / SubagentStart、提问工具的 PostToolUse、PermissionRequest。这些迟到事件
// 只能留作历史，不能把关闭的一轮重新打开（审查 R5：Codex Esc 中断 0.4s 后被迟到的
// tool-start 改回运行，60s 不收尾）。中断在 renderer 里记为权威 IDLE
// （codex-turn-aborted / claude 中断标记），会话刚建好时的空闲不是权威的，不算关闭。
// 新一轮一定先经过 UserPromptSubmit / 本地提交 / task_started，此后状态不再是关闭态。
function hookTurnClosed(session, truth = session ? getSessionRuntimeTruth(session) : null) {
  if (!session || !truth || sessionRuntimeIsActive(session)) return false;
  if ([RUNTIME_COMPLETED, RUNTIME_FAILED, 'interrupted'].includes(truth.state)) return true;
  return truth.state === RUNTIME_IDLE && truth.confidence === CONFIDENCE_AUTHORITATIVE;
}

// Stop 先于 transcript 终态到达、画面又确实在跑 Stop hook 时，运行状态暂时保留，
// 但必须有能结束它的真实证据（2026-09-25 审查：旧帧让会话 182 秒停在运行中）：
//   · transcript 终态到达 → 权威完成覆盖（不经过这里）；
//   · 画面不再有运行标记，连续两次确认 → 收尾；
//   · 运行标记还在，但那一行文字 30 秒没变 → 那是停住的旧帧（Claude 真在跑 hook 时
//     状态行的秒数每秒都在刷新），收尾。
// 不依赖用户切回这个会话，也不依赖终端再有新输出。
const CLAUDE_STOP_HOOK_RESOLVE_MS = 1000;
// 新一轮的边界：本地提交或 UserPromptSubmit。Stop hook 收尾检查只认挂起时的那一轮。
function notePtyTurnBoundary(session) {
  if (!session) return;
  session._ptyTurnSeq = (session._ptyTurnSeq || 0) + 1;
  session._claudeStopHookHold = null;
}
const CLAUDE_STOP_HOOK_STALE_FRAME_MS = 30 * 1000;
function scheduleClaudeStopHookResolution(sessionId, stopAt) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session._claudeStopHookTimer) clearTimeout(session._claudeStopHookTimer);
  const hold = { stopAt, quietChecks: 0, turnSeq: session._ptyTurnSeq || 0 };
  session._claudeStopHookHold = hold;
  const tick = () => {
    const latest = sessions.get(sessionId);
    if (!latest || latest._claudeStopHookHold !== hold) return;
    latest._claudeStopHookTimer = null;
    const truth = getSessionRuntimeTruth(latest);
    // 已经不在运行、已由语义事件接管，或者 Stop 之后已经开始了新一轮：都不归这里管。
    if (latest.status === 'dormant' || ![RUNTIME_RUNNING, RUNTIME_STARTING].includes(truth.state)
        || !String(truth.source || '').startsWith('pty-')
        || (latest._ptyTurnSeq || 0) !== hold.turnSeq) {
      latest._claudeStopHookHold = null;
      return;
    }
    let frame = null;
    try { frame = classifySessionRuntimeFrame(latest, terminalActivityMonitor.extractLiveScreenLines(sessionId)); } catch {}
    const now = Date.now();
    let finished = null;
    if (frame && frame.state === 'running') {
      hold.quietChecks = 0;
      // 真在跑 hook 时，状态行里的秒数每秒都在变。同一行文字 30 秒纹丝不动，就是停住的
      // 旧帧。不看 _lastOutputTs：周期巡检每次重读同一帧都会把它刷新，旧帧就能无限续命。
      const evidence = String(frame.evidence || '');
      if (evidence !== hold.evidence) { hold.evidence = evidence; hold.evidenceSince = now; }
      if (now - (hold.evidenceSince || now) >= CLAUDE_STOP_HOOK_STALE_FRAME_MS) finished = 'claude-stop-hooks-stale-frame';
    } else {
      hold.quietChecks += 1;
      if (hold.quietChecks >= 2) finished = 'claude-stop-hooks-finished';
    }
    if (!finished) {
      latest._claudeStopHookTimer = setTimeout(tick, CLAUDE_STOP_HOOK_RESOLVE_MS);
      return;
    }
    latest._claudeStopHookHold = null;
    latest._agentWorking = null;
    latest._runSource = null;
    latest.runStartedAt = null;
    disarmPtyBurstFallback(latest, now);
    // Stop 本身就是这一轮的权威结束，这里只是补上当时被 Stop hook 推迟的那一步。
    observeSessionRuntime(latest, {
      state: RUNTIME_COMPLETED,
      source: finished,
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: now,
      completedAt: now,
      startedAt: latest.lastRunStartedAt || 0,
      evidence: frame && frame.evidence || null,
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
    scheduleFloatingBarState(); // 事件驱动、可能一秒多次：并到下一帧画一次（2026-12-03 轻量化）
    scheduleSessionListRender();
    schedulePersist();
  };
  session._claudeStopHookTimer = setTimeout(tick, CLAUDE_STOP_HOOK_RESOLVE_MS);
}

// What a PTY runtime observation can change that the sidebar (or anything it
// re-renders) displays. A running TUI repaints its status line several times a
// second; each repaint renews the truth's observedAt/expiresAt heartbeat but
// usually changes nothing visible. On the live Hub (2026-10-08) 41 of 50
// full sidebar rebuilds in 15 s were such heartbeats. The effective truth at
// `at` is included so a renewal of an expired observation still repaints.
function ptyObservationSidebarSignature(session, at) {
  const truth = session.runtimeTruth || {};
  const effective = getSessionRuntimeTruth(session, { now: at });
  return JSON.stringify([session.status, effective.state, effective.source, effective.confidence, effective.evidence,
    truth.state, truth.source, truth.confidence, truth.evidence, truth.reason, truth.turnId, truth.startedAt, truth.completedAt,
    (truth.corroborations || []).map(item => [item.source, item.state]),
    session.runStartedAt, session.lastRunStartedAt, session.lastRunDurationMs, session.lastCompletedAt, session.lastMessageTime,
    session.unreadCount, session.needsUserInput, session.replyReady, session.isWaiting, session.attentionState,
    session.waitingReason, session.waitingText, session.replyReadyText,
    session._agentWorking, session._runSource, session._ptyRuntimeState, session._ptyRuntimeReason, session._ptyRuntimeEvidence]);
}

function applyPtyRuntimeObservation(session, runtime, observedAt = Date.now()) {
  if (isNativeSession(session)) return false;
  if (!session || !runtime || session.status === 'dormant') return false;
  // Antigravity 终端：画面只用来收「停止后已中断」的回合（会话记录不写完成行，原来要撑到 45 分钟过期），别的画面一律不碰运行态。
  const agyInterrupted = /^gemini(?:-resume)?$/.test(session.kind || '') && runtime.reason === 'antigravity-interrupted';
  if (!isClaudeRuntimeSession(session) && !isCodexKind(session.kind) && !agyInterrupted) return false;

  const at = Number(observedAt) || Date.now();
  const sidebarBefore = ptyObservationSidebarSignature(session, at);
  const truthBefore = getSessionRuntimeTruth(session, { now: at });
  // Codex keeps the composer visible while a task runs, and its fullscreen
  // history view can hide Working entirely. Input-ready pixels do not close a
  // native turn: task_complete / turn_aborted / failure own that transition.
  if (session.agentRuntime === 'pty' && isCodexKind(session.kind)
      && (runtime.state === 'idle' || (runtime.state === 'running'
        && truthBefore.state === RUNTIME_RUNNING && truthBefore.confidence === CONFIDENCE_AUTHORITATIVE))) {
    clearPtyInputReadyCandidate(session);
    return false;
  }
  const wasRunning = [RUNTIME_STARTING, RUNTIME_RUNNING].includes(truthBefore.state)
    || session.status === 'running';
  const fallbackArmed = canUsePtyBurstFallback(session, at);
  let changed = false;

  if (runtime.state === 'running' && ptyTurnClosedAuthoritatively(session, truthBefore)) {
    // PTY 跑的 Claude / Codex 有 hook 与 transcript 作为权威生命周期：一轮由它们判定结束后，
    // 屏幕上残留的旧状态行（Codex 内联界面的旧帧留在缓冲区里）不能把会话拽回「运行中」。
    // 新一轮必须由 UserPromptSubmit / task_started 这类新的边界开启（2026-09-25 真机：
    // 每次完成约一秒后都被 codex-interrupt-footer 改回运行）。
    clearPtyRunningAnimationCandidate(session);
    return false;
  }
  if (runtime.state === 'running') {
    // Do not let an idle TUI animation start a task from nothing. A local Enter
    // arms the PTY fallback, while hook/rollout lifecycle events set running
    // independently. The screen classifier upgrades either weak path once it
    // sees an actual provider running marker.
    // "esc to interrupt" / provider active rows are strong current-screen
    // evidence, not generic byte activity. They must be able to repair a
    // prematurely completed status even after the submit fallback was disarmed.
    const strongCurrentScreen = runtime.confidence === CONFIDENCE_STRONG;
    if (!wasRunning && !fallbackArmed && !strongCurrentScreen) {
      clearPtyRunningAnimationCandidate(session);
      return false;
    }
    // A failed turn can leave its last animated frame on screen. Do not erase
    // an authoritative error merely because that stale frame repainted; a new
    // prompt/task_started boundary will make `wasRunning` or `fallbackArmed`
    // true and legitimately allow the next turn through.
    if (truthBefore.state === RUNTIME_FAILED && !wasRunning && !fallbackArmed) {
      clearPtyRunningAnimationCandidate(session);
      return false;
    }
    if (!wasRunning && !fallbackArmed) {
      const animation = advanceRunningAnimationCandidate(
        session._ptyRunningAnimationCandidate,
        runtime,
        at,
      );
      session._ptyRunningAnimationCandidate = animation.candidate;
      if (!animation.confirmed) return false;
    } else {
      clearPtyRunningAnimationCandidate(session);
    }
    clearPtyInputReadyCandidate(session);
    session._ptyRuntimeSawRunning = true;
    if (session._ptyRuntimePendingTimer) {
      clearTimeout(session._ptyRuntimePendingTimer);
      session._ptyRuntimePendingTimer = null;
    }
    session._ptyRuntimeState = runtime.state;
    session._ptyRuntimeReason = runtime.reason || null;
    session._ptyRuntimeEvidence = runtime.evidence || null;
    session._ptyRuntimeObservedAt = at;
    if (!session.runStartedAt) {
      session.runStartedAt = at;
      changed = true;
    }
    if (!session._runSource || session._runSource === 'burst') {
      session._runSource = 'pty-semantic';
      changed = true;
    }
    if (!session._agentWorking) {
      session._agentWorking = 'pty';
      changed = true;
    }
    if (sessionNeedsUserInput(session)) clearSessionAttention(session);
    session._lastOutputTs = at;
    const transition = observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: `pty-${runtime.reason || 'active-frame'}`,
      confidence: CONFIDENCE_STRONG,
      observedAt: at,
      startedAt: session.runStartedAt || at,
      evidence: runtime.evidence || null,
    });
    if (transition.applied) changed = true;
  } else if (runtime.state === 'idle' || runtime.state === 'waiting') {
    clearPtyRunningAnimationCandidate(session);
    // An input-ready frame is the missing-completion escape hatch. It does not
    // fabricate transcript text or unread counts; a delayed authoritative Stop
    // hook/task_complete can still enrich the card afterwards.
    if (!wasRunning) return false;
    if (runtime.state === 'idle' && claudeBackgroundKeepsRunning(session._claudeBackgroundTasks)) {
      return false;
    }
    if (runtime.state === 'idle' && !ptyInputReadyIsStable(session, runtime, at)) return false;
    if (runtime.state === 'waiting') clearPtyInputReadyCandidate(session);
    const runStartedAt = Number(session.runStartedAt) || Number(session._ptyFallbackArmedAt) || 0;
    // 本轮开始后用户点过停止、画面也确认已中断：不必再等提交后的 15 秒保护期。
    // 最近 60 秒内点过停止、画面也确认已中断：不等提交后 15 秒保护期。不按「本轮开始时刻」比——点停后紧接着发的下一句会把它刷新
    // （实测 3 次里 2 次因此多等 15 秒）；更早的停止记录不算（审查 #2：不让上一轮的停止被当成这一轮的）。
    const stopAt = Number(session._ptyStopSentAt) || 0;
    const stoppedThisTurn = agyInterrupted && stopAt > 0 && at - stopAt <= 60000;
    if (runtime.state === 'idle'
        && !session._ptyRuntimeSawRunning
        && !stoppedThisTurn
        && (!runStartedAt || at - runStartedAt < PTY_RUNTIME_SUBMIT_PENDING_MS)) {
      return false;
    }
    if (runStartedAt > 0 && at >= runStartedAt) {
      session.lastRunStartedAt = runStartedAt;
      session.lastRunDurationMs = at - runStartedAt;
    }
    session.runStartedAt = null;
    if (runtime.state === 'waiting') {
      // A live confirmation overlay is stronger than transcript silence: the
      // provider has stopped generating and is explicitly blocked on the user.
      // Keep this lightweight so a delayed authoritative Stop/task_complete can
      // still record the completed turn and unread notification exactly once.
      markSessionNeedsUserInput(session, {
        reason: runtime.reason || 'pty-interactive-confirmation',
        text: runtime.evidence || null,
      });
    } else if (sessionNeedsUserInput(session)) {
      clearSessionAttention(session);
    }
    if (isCodexKind(session.kind) || agyInterrupted) {
      clearCodexCardWorking(session.id);
      if (agyInterrupted) { session._agentWorking = null; session._runSource = null; disarmPtyBurstFallback(session, at); }
    } else {
      session._agentWorking = null;
      session._runSource = null;
      disarmPtyBurstFallback(session, at);
    }
    const transition = observeSessionRuntime(session, {
      state: runtime.state === 'waiting' ? RUNTIME_WAITING : RUNTIME_COMPLETED,
      source: `pty-${runtime.reason || runtime.state}`,
      confidence: CONFIDENCE_STRONG,
      observedAt: at,
      startedAt: runStartedAt,
      completedAt: runtime.state === 'idle' ? at : 0,
      reason: runtime.reason || null,
      evidence: runtime.evidence || null,
    });
    if (transition.applied) changed = true;
  }

  if (!changed) return false;
  session._ptyRuntimeState = runtime.state;
  session._ptyRuntimeReason = runtime.reason || null;
  session._ptyRuntimeEvidence = runtime.evidence || null;
  session._ptyRuntimeObservedAt = at;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(session.id);
  if (ptyObservationSidebarSignature(session, at) !== sidebarBefore) scheduleSessionListRender();
  schedulePersist();
  return true;
}

const terminalActivityMonitor = createTerminalActivityMonitor({
  sessions,
  terminalCache,
  getActiveSessionId: () => activeSessionId,
  // PTY output can update preview/running/idle several times in one burst.
  // Route those state changes through the same coalescer as semantic events so
  // a classification change never rebuilds the sidebar for every chunk.
  renderSessionList: scheduleSessionListRender,
  schedulePersist,
  updateStreamingIndicator: (sessionId) => {
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  },
  hasSemanticCardWorking,
  // Only suppress PTY fallback while an authoritative semantic signal is
  // actually active. The old predicate returned true merely because the
  // session *kind* was Claude/Codex/Kimi. When settings.json lost the Hub
  // UserPromptSubmit hook, Claude could work for minutes while status stayed
  // idle because its PTY bytes were permanently ignored. The fallback below
  // remains available, but only after an explicit local prompt arms it.
  hasSemanticWorking: (s) => {
    if (!s) return false;
    const truth = getSessionRuntimeTruth(s);
    if (truth.state !== RUNTIME_RUNNING) return false;
    return (isClaudeRuntimeSession(s) && s._agentWorking === 'hook')
      || (isTranscriptCliKind(s.kind) && hasSemanticCardWorking(s))
      || (s._runSource === 'pty-semantic' && s._agentWorking === 'pty');
  },
  needsPtyBurstUpgrade: (s) => {
    const state = getSessionRuntimeTruth(s).state;
    return state === RUNTIME_STARTING || state === RUNTIME_UNKNOWN;
  },
  canUsePtyBurstFallback,
  onPtyBurstStarted: (session, observedAt) => {
    const previousTruth = getSessionRuntimeTruth(session, { now: observedAt });
    const semanticUpgrade = isTranscriptCliKind(session.kind)
      && (previousTruth.state === RUNTIME_STARTING || previousTruth.state === RUNTIME_UNKNOWN);
    const provider = String(session.kind || 'terminal').replace(/-resume$/i, '').toLowerCase();
    observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: semanticUpgrade ? `${provider}-pty-output-after-submit` : 'pty-byte-burst',
      confidence: semanticUpgrade ? CONFIDENCE_SEMANTIC : CONFIDENCE_FALLBACK,
      observedAt,
      startedAt: session.runStartedAt || session._ptyFallbackArmedAt || observedAt,
      expiresAt: semanticUpgrade ? observedAt + _CODEX_CARD_WORK_MAX_MS : 0,
      evidence: `${session.kind || 'terminal'} PTY output burst`,
    });
  },
  onPtyBurstSettled: (session, settledAt) => {
    disarmPtyBurstFallback(session, settledAt);
    const currentTruth = getSessionRuntimeTruth(session, { now: settledAt });
    if (String(currentTruth.source || '').endsWith('-pty-output-after-submit')) {
      // Silence is not completion for transcript-backed agents. Keep the
      // semantic turn alive until task_complete/Stop, a strong input-ready
      // frame, or the long missing-completion expiry.
      session.status = 'running';
      return;
    }
    observeSessionRuntime(session, {
      state: RUNTIME_IDLE,
      source: 'pty-byte-quiet',
      confidence: CONFIDENCE_FALLBACK,
      observedAt: settledAt,
      reason: 'burst-silence-window',
    });
  },
  onSemanticWorkExpired: (session, observedAt) => {
    observeSessionRuntime(session, {
      state: RUNTIME_UNKNOWN,
      source: 'semantic-work-expired',
      confidence: CONFIDENCE_INFERRED,
      observedAt,
      reason: 'missing-authoritative-completion',
    });
  },
  classifyRuntimeState: classifySessionRuntimeFrame,
  onRuntimeState: applyPtyRuntimeObservation,
  canObserveRuntimeState: (session) => isClaudeRuntimeSession(session) || !!(session && (isCodexKind(session.kind) || /^gemini(?:-resume)?$/.test(session.kind || ''))),
});
const {
  getQuestionsSignature,
  readTerminalPreview,
  extractTailLines,
  isWaitingForUser,
  onTerminalOutput,
  clearSession: clearTerminalActivitySession,
} = terminalActivityMonitor;
// --- IPC event handlers ---
function writeTerminalChunk(sessionId, cached, data) {
  if (!cached || !data) return;
  const sess = sessions.get(sessionId);
  if (sess && isCodexKind(sess.kind)) {
    const pinAfterWrite = shouldAutoPinCodexTerminal(sessionId, cached);
    // Preserve native text and cursor visibility, including user text which
    // happens to match a historical placeholder. The CLI owns its TUI frames.
    cached.terminal.write(data);
    if (pinAfterWrite) scheduleCodexBottomPin(sessionId, cached);
  } else {
    cached.terminal.write(data);
  }
}

// Meeting-room used to switch an embedded xterm tab when an AI avatar was
// clicked. Embedded terminals were removed in v1.6.1, so expose the current
// architecture's equivalent: leave the meeting and open that child session in
// top-level function accidentally becoming a Window property.
window.openMeetingMemberSession = function openMeetingMemberSession(sessionId) {
  if (!sessionId || !sessions.has(sessionId)) return false;
  void selectSession(sessionId, { forceScrollBottom: true });
  return true;
};

// This explicit shortcut inspects a live terminal without waking a dormant
// writer, dismissing its runtime failure or sending any input.
window.openMeetingMemberCli = async function openMeetingMemberCli(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, reason: '该成员会话暂不可用' };
  if (session.status === 'dormant') return { ok: false, reason: '该成员 CLI 已关闭；请从会话列表自行恢复后查看' };
  await selectSession(sessionId, { forceScrollBottom: true, inspectOnly: true, splitBypass: true });
  if (activeSessionId !== sessionId) return { ok: false, reason: '当前已切换到其他会话' };
  return { ok: true };
};

const XTERM_REPLAY_CHUNK_CHARS = 64 * 1024;

async function writeXtermAndWait(terminal, data) {
  if (!terminal || !data) return;
  const source = String(data);
  for (let start = 0; start < source.length;) {
    let end = Math.min(source.length, start + XTERM_REPLAY_CHUNK_CHARS);
    if (end < source.length) {
      const last = source.charCodeAt(end - 1);
      if (last >= 0xD800 && last <= 0xDBFF) end += 1;
    }
    await new Promise((resolve) => {
      try { terminal.write(source.slice(start, end), resolve); } catch { resolve(); }
    });
    start = end;
    // Snapshot hydration is recovery work, not a reason to block input/paint.
    // Yield between chunks while preserving the exact byte/order stream.
    if (start < source.length) await new Promise(resolve => setTimeout(resolve, 0));
  }
}

async function replayTerminalSnapshot(cached, snapshot) {
  if (!cached || !cached.terminal || !snapshot) return;
  const operations = Array.isArray(snapshot.operations) ? snapshot.operations : null;
  const snapshotText = typeof snapshot === 'object'
    ? String(snapshot.text || '')
    : (typeof snapshot === 'string' ? snapshot : '');

  if (!operations) {
    await writeXtermAndWait(cached.terminal, snapshotText);
    return;
  }

  // Structured snapshots preserve resize boundaries without making the main
  // process build a headless framebuffer for every opened/resumed session.
  // Start the serialized base at the geometry it was captured with, then apply
  // ordered writes/resizes. The normal fit pass below restores current UI size.
  const baseCols = Math.max(2, Number(snapshot.baseCols) || cached.terminal.cols);
  const baseRows = Math.max(1, Number(snapshot.baseRows) || cached.terminal.rows);
  try {
    if (cached.terminal.cols !== baseCols || cached.terminal.rows !== baseRows) {
      cached.terminal.resize(baseCols, baseRows);
    }
  } catch {}
  await writeXtermAndWait(cached.terminal, snapshotText);
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') continue;
    if (operation.type === 'resize') {
      const cols = Math.max(2, Number(operation.cols) || cached.terminal.cols);
      const rows = Math.max(1, Number(operation.rows) || cached.terminal.rows);
      try {
        if (cached.terminal.cols !== cols || cached.terminal.rows !== rows) {
          cached.terminal.resize(cols, rows);
        }
      } catch {}
    } else if (operation.type === 'write') {
      await writeXtermAndWait(cached.terminal, String(operation.data || ''));
    }
  }
}

async function hydrateTerminalFromSnapshot(sessionId, cached) {
  if (!cached || cached._hydrated || cached._hydrating) return;
  cached._hydrating = true;
  let snapshot = null;
  try {
    snapshot = await ipcRenderer.invoke('get-session-buffer-snapshot', sessionId);
  } catch (err) {
    console.warn('[terminal] snapshot hydrate failed:', err && err.message);
  }
  if (terminalCache.get(sessionId) !== cached) return;
  const snapshotSeq = snapshot && Number.isFinite(Number(snapshot.seq)) ? Number(snapshot.seq) : 0;
  await replayTerminalSnapshot(cached, snapshot);
  if (terminalCache.get(sessionId) !== cached) return;
  cached._hydratedSeq = snapshotSeq;

  // Keep live IPC output queued until the snapshot parser has really finished,
  // then drain until stable. Previously `_hydrated` flipped immediately after
  // terminal.write(), while xterm was still parsing a megabyte-scale snapshot;
  // fit/refresh ran against an empty buffer and some Canvas surfaces stayed
  // visually blank even though later data existed.
  while (cached._pendingOutput.length) {
    const pending = cached._pendingOutput.splice(0);
    cached._pendingOutputBytes = 0;
    for (const item of pending) {
      const itemSeq = Number(item.seq);
      if (Number.isFinite(itemSeq) && itemSeq <= cached._hydratedSeq) continue;
      const data = String(item.data || '');
      await writeXtermAndWait(cached.terminal, data);
      if (Number.isFinite(itemSeq)) cached._hydratedSeq = Math.max(cached._hydratedSeq, itemSeq);
      onTerminalOutput(sessionId, String(item.data || '').length);
      noteCardTerminalOutput(sessionId);
    }
  }
  cached._hydrated = true;
  cached._hydrating = false;
  // Snapshot replay reconstructs history, but the live CLI remains the
  // authority for its current full-screen frame. Force one final-size redraw
  // after the replay barrier. This also self-heals any partial ANSI frame that
  // was captured while a long Codex session was actively painting.
  cached._needsPtyRedraw = true;
  // showTerminal 里 hydrate 是 void 调用，紧跟其后的 rAF 会在快照还没回来时就
  // fitAndResizeTerminal —— 也就是说那次 fit 作用在一个空终端上，而真正的内容是之后
  // 才写进来的，此后再没有任何一次 fit/pin。内容量一变（尤其带绝对定位的 TUI 帧），
  // 布局就可能停在按空终端算出来的状态。回灌完成后补一次 fit + 置底。
  if (sessionId === activeSessionId
      && (!primaryTerminalDormant() || cached.container.closest('.terminal-panel') !== terminalPanelEl)) {
    fitAndResizeTerminal(sessionId, cached, { force: true, forcePtyResize: true });
    cached._needsPtyRedraw = false;
    refreshTerminalRendererSurface(cached);
    const native = isNativeAgent(sessions.get(sessionId)) || isCodexKind(sessions.get(sessionId)?.kind);
    if (!native || shouldAutoPinCodexTerminal(sessionId, cached)) pinTerminalViewportToBottom(cached);
    requestAnimationFrame(() => {
      if (terminalCache.get(sessionId) !== cached) return;
      if (!cached.opened || !cached.container || !cached.container.offsetWidth) return;
      fitAndResizeTerminal(sessionId, cached, { force: true });
      refreshTerminalRendererSurface(cached);
      if (!native || shouldAutoPinCodexTerminal(sessionId, cached)) pinTerminalViewportToBottom(cached);
    });
  }
}

// Tool block folding 已废弃（2026-04-28）：之前 Claude session 的 ● tool 块下方
// 非 tool 行被改写成 "⋯ N lines" + xterm decoration 弹窗，长会话 buffer 滚动 +
// Codex/Gemini 路径不一致会渲染叠字错位。所有 kind 的 terminal-data 现在统一直写。

const CARD_STREAM_SETTLE_RETRY_MS = [1000, 2500, 6000];
const nativeLocalHealth = require('./hub-feedback-health').start({
  ping: () => ipcRenderer.invoke('hub:feedback-ping'),
  enabled: () => !document.hidden && [...sessions.values()].some(session => session.status !== 'dormant'
    && ['codex-app-server','claude-stream-json'].includes(session.runtimeBackend)
    && ['starting','running'].includes(session.nativeRuntime?.state)),
});
window.addEventListener('unload', () => nativeLocalHealth.dispose(), {once:true});

function cardSessionSupportsLiveRefresh(session) {
  if (!session) return false;
  return isNativeSession(session) || isClaudeFamily(session.kind) || isCodexKind(session.kind) || isKimiCliKind(session.kind) || /^gemini(?:-resume)?$/.test(session.kind || '');
}

function clearCardSettleRefresh(sessionId) {
  if (!window._cardStopFallbackBySid) return;
  const state = window._cardStopFallbackBySid.get(sessionId);
  if (state && state.timer) {
    try { clearTimeout(state.timer); } catch {}
  } else if (state) {
    // Compatibility with the previous single-timeout map shape.
    try { clearTimeout(state); } catch {}
  }
  window._cardStopFallbackBySid.delete(sessionId);
}

// 交回结构化后待按整段补齐卡片的会话（R4）：按代数记在 Map，由 loadSessionHistoryToOverlay 串行执行且成功后再清。
function pendingNativeCatchUp() { return window._pendingNativeCatchUp ||= new Map(); }

function clearCardLiveRefreshState(sessionId) {
  clearCardSettleRefresh(sessionId);
  pendingNativeCatchUp().delete(sessionId);
  if (!window._cardReloadState || !window._cardReloadState.has(sessionId)) return;
  const state = window._cardReloadState.get(sessionId);
  if (state && state.pendingTimer) {
    try { clearTimeout(state.pendingTimer); } catch {}
  }
  window._cardReloadState.delete(sessionId);
}

function requestCardIncrementalRefresh(sessionId, options = {}) {
  if (document.hidden || sessionId !== activeSessionId || currentView !== 'card'
      || typeof loadSessionHistoryToOverlay !== 'function') return false;
  const session = sessions.get(sessionId);
  if (!cardSessionSupportsLiveRefresh(session)) return false;

  if (!window._cardReloadState) window._cardReloadState = new Map();
  let state = window._cardReloadState.get(sessionId);
  if (!state) {
    state = {
      lastReloadAt: 0,
      pendingTimer: null,
      inProgress: false,
      queued: false,
      lastReason: null,
    };
    window._cardReloadState.set(sessionId, state);
  }
  state.lastReason = options.reason || 'terminal-output';
  if (options.catchUp) state.catchUp = true;

  if (state.inProgress) {
    state.queued = true;
    return true;
  }
  if (state.pendingTimer) {
    if (!options.force) return true;
    try { clearTimeout(state.pendingTimer); } catch {}
    state.pendingTimer = null;
  }

  const delay = require('./native-card-refresh').refreshDelay(session, state, Date.now(), options.force);
  state.pendingTimer = setTimeout(() => {
    state.pendingTimer = null;
    if (document.hidden || sessionId !== activeSessionId || currentView !== 'card') return;
    if (!cardSessionSupportsLiveRefresh(sessions.get(sessionId))) return;
    if (state.inProgress) {
      state.queued = true;
      return;
    }
    state.inProgress = true;
    state.lastReloadAt = Date.now();
    const refreshStarted = performance.now();
    // 终端会话取最后 4 张而不是 1 张：两次刷新之间可能落了不止一张（手机发的话没有电脑占位卡，
    // 只取最后一张就永远漏掉它）。catchUp（窗口重新可见、手机刚发话）按整页补齐。
    const refreshOptions = {
      incremental: true,
      parseOpts: isNativeSession(sessions.get(sessionId))
        ? { limit: Infinity, latestTurn: true, turnId: sessions.get(sessionId)?.nativeRuntime?.turnId }
        : state.catchUp ? undefined : { limit: 4, fromTail: true },
    };
    state.catchUp = false;
    if (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json') refreshOptions.parseOpts = { nativeLive: true };
    loadSessionHistoryToOverlay(sessionId, refreshOptions)
      .catch(error => console.warn('[card live-refresh:' + state.lastReason + '] failed:', error))
      .finally(() => {
        state.lastDurationMs = performance.now() - refreshStarted;
        state.inProgress = false;
        if (!state.queued) return;
        state.queued = false;
        requestCardIncrementalRefresh(sessionId, {
          reason: 'queued-after-inflight',
        });
      });
  }, delay);
  return true;
}

function scheduleCardSettleRefresh(sessionId) {
  clearCardSettleRefresh(sessionId);
  if (sessionId !== activeSessionId || currentView !== 'card'
      || !cardSessionSupportsLiveRefresh(sessions.get(sessionId))) return false;
  if (!window._cardStopFallbackBySid) window._cardStopFallbackBySid = new Map();

  const state = { index: 0, timer: null };
  const scheduleNext = () => {
    const index = state.index;
    const previousDelay = index > 0 ? CARD_STREAM_SETTLE_RETRY_MS[index - 1] : 0;
    const delay = CARD_STREAM_SETTLE_RETRY_MS[index] - previousDelay;
    state.timer = setTimeout(() => {
      if (window._cardStopFallbackBySid.get(sessionId) !== state) return;
      if (!requestCardIncrementalRefresh(sessionId, {
        force: true,
        reason: 'stream-settle-' + CARD_STREAM_SETTLE_RETRY_MS[index] + 'ms',
      })) {
        window._cardStopFallbackBySid.delete(sessionId);
        return;
      }
      state.index += 1;
      if (state.index >= CARD_STREAM_SETTLE_RETRY_MS.length) {
        window._cardStopFallbackBySid.delete(sessionId);
        return;
      }
      scheduleNext();
    }, delay);
  };
  window._cardStopFallbackBySid.set(sessionId, state);
  scheduleNext();
  return true;
}

// 手机 App 刚把一句话送进会话：记下原文（卡片标「手机」），正在看这个会话时立刻按整页补齐卡片。
ipcRenderer.on('session:phone-prompt', (_e, payload) => {
  if (!payload || !payload.sessionId) return;
  require('../core/phone-prompt-origin').remember(payload.sessionId, [payload]);
  requestCardIncrementalRefresh(payload.sessionId, { force: true, catchUp: true, reason: 'phone-prompt' });
});

function noteCardTerminalOutput(sessionId) {
  if(isNativeAgent(sessions.get(sessionId)))return false;
  if (!requestCardIncrementalRefresh(sessionId, { reason: 'terminal-output' })) return false;
  if (isNativeSession(sessions.get(sessionId))) return true;
  scheduleCardSettleRefresh(sessionId);
  return true;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && activeSessionId) requestCardIncrementalRefresh(activeSessionId, { force: true, catchUp: true, reason: 'visible-again' });
});

ipcRenderer.on('codex-content-updated', (_e, event) => {
  const {sessionId} = event;
  const target = sessions.get(sessionId);
  if (target) target._lastStreamEventAt = Date.now();
  recordNativeContent(target, event);
  // 交回结构化：先按代数记下待补齐，界面此刻在终端 / 隐藏时刷新会被跳过，进卡片后由 loadSessionHistoryToOverlay 串行整段补。
  if (event?.catchUp === true) {
    const pending = pendingNativeCatchUp();
    pending.set(sessionId, (pending.get(sessionId) || 0) + 1);
  }
  requestCardIncrementalRefresh(sessionId,{reason:event?.catchUp === true ? 'channel-structured' : 'app-server-item'});
});

ipcRenderer.on('codex-backstage-updated', (_event, event) => {
  terminalCache.get(event.sessionId)?._codexBackstage?.notify(event);
});
ipcRenderer.on('terminal-data', (_e, { sessionId, data, seq }) => {
  noteStreamDisconnect(sessionId, data);
  const cached = terminalCache.get(sessionId);
  if (!cached) return;
  if (!cached._hydrated) {
    const item = { data: String(data || ''), seq };
    cached._pendingOutput.push(item);
    cached._pendingOutputBytes += item.data.length;
    while (cached._pendingOutputBytes > MAX_PENDING_TERMINAL_BYTES && cached._pendingOutput.length > 1) {
      const dropped = cached._pendingOutput.shift();
      cached._pendingOutputBytes -= dropped.data.length;
    }
    return;
  }
  const numericSeq = Number(seq);
  if (Number.isFinite(numericSeq) && numericSeq <= cached._hydratedSeq) return;
  if (Number.isFinite(numericSeq)) cached._hydratedSeq = numericSeq;
  writeTerminalChunk(sessionId, cached, data);
  onTerminalOutput(sessionId, data.length);
  // PTY output is only a wake-up signal. The refresh parses the bounded
  // transcript tail off the renderer thread, so card mode stays live without
  // duplicating ANSI/TUI text. One leading refresh plus three finite settle
  // retries cover late transcript writeback without permanent polling.
  noteCardTerminalOutput(sessionId);
});

// Status updates from our custom statusline script.
// Carries contextPct / cwd / api time / session_name per session + account-wide usage5h/usage7d.
const providerModes = {
  claude: 'subscription',
  gemini: 'subscription',
  codex: 'subscription',
  kimi: 'subscription',
  deepseek: 'api',
};
const accountUsageController = createAccountUsageController({
  document,
  ipcRenderer,
  sessions,
  escapeHtml,
  isMemoOpen: () => memoPanel.isOpen(),
  onAccountsChanged: () => renderSessionList(),
  onRender: () => {
    if (claudeQuotaPanel) claudeQuotaPanel.render();
    // 侧栏 logo 角上的账号序号只取决于账号列表（顺序与名字）；列表变了才重绘侧栏。
    // 以前靠每条 status-event 顺带整表重绘捎上，现在 status-event 只为看得见的变化重绘（2026-11-25）。
    try {
      const accounts = accountSnapshotForRender().accounts || {};
      const key = JSON.stringify(['claude', 'codex', 'antigravity'].map(p => (accounts[p] || []).map(r => [r.profileId, r.profileLabel, !!r.selected])));
      if (key !== lastSidebarAccountKey) { lastSidebarAccountKey = key; scheduleSessionListRender(); }
    } catch { /* 账号快照拿不到时等下次重绘 */ }
  },
});
const renderAccountUsage = accountUsageController.render;
{
  const panelRoot = document.getElementById('account-quota-panel');
  const quotaKinds = ['claude', 'codex', 'gemini'].filter(require('../core/distribution').kindAllowed);
  if (panelRoot && quotaKinds.length) {
    claudeQuotaPanel = require('./account-quota-panel.js').createAccountQuotaPanel({
      document, root: panelRoot, footerRoot: document.getElementById('rail-usage'), escapeHtml, storage: window.localStorage,
      getSnapshot: () => accountUsageController.getSnapshot(),
      // 当前会话是这家 AI 时高亮它的号；否则高亮这家新会话默认的号（快照里 selected）。
      getCurrentProfileId: provider => {
        const s = activeSessionId ? sessions.get(activeSessionId) : null;
        const kind = String(s?.kind || '').replace(/-resume$/, '');
        if (provider === 'claude' && kind === 'claude') return s.claudeProfile || 'default';
        if (provider === 'codex' && kind === 'codex') return s.codexProfile || '';
        if (provider === 'antigravity' && kind === 'gemini') return s.antigravityProfile || 'default';
        return '';
      },
      refresh: (provider, profileId) => accountUsageController.refreshUsageNow(provider, profileId),
      lookupLocations: ips => ipcRenderer.invoke('ip-location:get', ips),
    });
    claudeQuotaPanel.render();
    // 右侧账号看板左边界可拖（2026-12-01）：宽度记在本机，双击恢复默认 264px；收起成细栏时不能拖。
    const QUOTA_WIDTH_KEY = 'hub.accountQuotaPanel.width';
    const setQuotaWidth = (w) => {
      if (w == null) panelRoot.style.removeProperty('--cq-panel-width');
      else panelRoot.style.setProperty('--cq-panel-width', `${w}px`);
    };
    const savedQuotaWidth = Number(window.localStorage.getItem(QUOTA_WIDTH_KEY));
    if (savedQuotaWidth >= 200 && savedQuotaWidth <= 520) setQuotaWidth(Math.round(savedQuotaWidth));
    require('./edge-resize').attachEdgeResizer({
      document, window, panel: panelRoot, edge: 'left', label: '账号看板',
      min: 200, max: () => Math.max(200, Math.min(520, window.innerWidth - 760)),
      enabled: () => !panelRoot.classList.contains('is-collapsed'),
      getWidth: () => panelRoot.getBoundingClientRect().width,
      preview: setQuotaWidth,
      commit: (w) => { window.localStorage.setItem(QUOTA_WIDTH_KEY, String(w)); refitOpenTerminals(); },
      reset: () => { window.localStorage.removeItem(QUOTA_WIDTH_KEY); setQuotaWidth(null); refitOpenTerminals(); },
    });
  }
}
// CodeAgent 额度条：每轮回答结束读屏幕 Stats 面板的 Credit（applyCodeAgentScreenContext），每个账号一行。
const codeagentQuotaBar = require('./codeagent-quota-bar.js').createCodeAgentQuotaBar({ document, storage: window.localStorage, escapeHtml });
codeagentQuotaBar.render();
window.codeagentQuotaBar = codeagentQuotaBar;
// /model 菜单里读到的用量（Credit 三档 + 每个模型的 Token 用量，core/codeagent-usage-menu.js）：启动取一次，主进程记了新快照再取。
function refreshCodeAgentUsage() {
  if (typeof ipcRenderer.invoke !== 'function') return;
  ipcRenderer.invoke('codeagent:usage').then(r => { if (r && r.accounts) codeagentQuotaBar.setUsage(r.accounts); }).catch(() => {});
}
refreshCodeAgentUsage();
ipcRenderer.on('codeagent-usage-changed', () => refreshCodeAgentUsage());
// 欢迎页只提供创建入口；项目数据按需由现有创建面板加载。
homeWorkbench = createHomeWorkbench({
  document,
  onCreate: intent => launchCenter.open(intent),
});
homeWorkbench.render();
// 记忆页由左侧第六个功能按钮打开，当前上下文跟随当前聚焦的 session。
const memoryPanel = createMemoryPanel({
  document,
  ipcRenderer,
  escapeHtml,
  openSession: (id) => selectSession(id, { forceScrollBottom: true }),
  getActiveSessionInfo: () => {
    if (window.MeetingRoom?.getActiveMeetingId()) return null;
    const s = sessions.get(getFocusedSessionId());
    return s ? {
      id: s.id,
      cwd: s.cwd,
      kind: s.kind,
      runtimeKind: s.transcriptKind || s.kind,
      title: s.title,
      codexSessionsRoot: s.codexSessionsRoot || null,
      codexProfile: s.codexProfile || null,
      ...claudeSessionAccountMeta(s),
      meetingId: s.meetingId || null,
    } : null;
  },
});
const capabilityPanel = createCapabilityPanel({document,ipcRenderer,escapeHtml,
  getActiveSessionId:()=>getFocusedSessionId()});
function pctClass(pct) { return accountUsageController.pctClass(pct); }
// 侧栏 / 首页只为看得见的变化重绘（renderer/surface-change-gate.js，2026-11-25 后台开销修复）。
const { surfaceSignature, persistSignature, telemetrySignature, sameSurface, createSessionUpdateGate } = require('./surface-change-gate.js');
function sessionSurfaceSignature(session) {
  return surfaceSignature(session, { details: !!sessionListRenderer.isDetailsEnabled?.() });
}
const sessionUpdateGate = createSessionUpdateGate({
  isDetailsEnabled: () => !!sessionListRenderer.isDetailsEnabled?.(),
  render: () => scheduleSessionListRender(),
  persist: () => schedulePersist(),
  telemetryPersist: () => scheduleTelemetryPersist(),
});
if (typeof window !== 'undefined') window.pctClass = pctClass;

// 会话累计用量只在侧栏「会话详情」打开时显示；主进程自己记账并写单会话文件（main.js 的 sessionUsageService），
// 界面再发起保存会被主进程用自己的值覆盖，等于白写一份 8 MB 的 state.json，所以这里不再保存（2026-11-25）。
ipcRenderer.on('session-usage-updated', (_e, { sessionId, usage }) => {
  const session = sessions.get(sessionId);
  if (!session) return;
  const details = !!sessionListRenderer.isDetailsEnabled?.();
  const changed = details && !sameSurface(surfaceSignature({ sessionUsage: session.sessionUsage }, { details }),
    surfaceSignature({ sessionUsage: usage }, { details }));
  session.sessionUsage = usage;
  if (changed) scheduleSessionListRender();
});

ipcRenderer.on('status-event', (_e, payload) => {
  const session = sessions.get(payload.sessionId);
  let surfaceChanged = !session;
  if (session) {
    const beforeSurface = sessionSurfaceSignature(session);
    const beforePersist = persistSignature(session);
    const beforeTelemetry = telemetrySignature(session);
    let persistModel = false;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextPct')) session.contextPct = payload.contextPct;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextUsed')) session.contextUsed = payload.contextUsed;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextMax')) session.contextMax = payload.contextMax;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextEffectiveMax')) {
      session.contextEffectiveMax = payload.contextEffectiveMax;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'contextEffectiveObservedAt')) {
      session.contextEffectiveObservedAt = payload.contextEffectiveObservedAt;
    }
    if (typeof payload.contextUsed === 'number') {
      accountUsageController.recordSessionContextSample(session, payload.contextUsed);
    }
    // cwd is write-once: only record it if we don't have one yet. Statusline
    // fires repeatedly and the user's `cd` during the session would otherwise
    // corrupt the saved cwd, breaking future `claude --resume` (CC scopes
    // resume to the transcript's original project slug = original cwd).
    if (payload.cwd && !session.cwd) session.cwd = payload.cwd;
    if (typeof payload.apiMs === 'number') session.apiMs = payload.apiMs;
    if (typeof payload.linesAdded === 'number') session.linesAdded = payload.linesAdded;
    if (typeof payload.linesRemoved === 'number') session.linesRemoved = payload.linesRemoved;
    if (payload.model && payload.model.id) {
      const baseKind = String(session.kind || '').replace(/-resume$/i, '').toLowerCase();
      const allowed = baseKind === 'codex'
        ? isCodexConversationModelId(payload.model.id)
        : baseKind === 'deepseek'
          ? /^deepseek-(?:v4-pro|flash)$/i.test(String(payload.model.id))
          : baseKind === 'deepseek-claude'
            ? require('../core/deepseek-claude-profile').isKnownModel(payload.model.id)
          : true;
      if (allowed && baseKind === 'deepseek-claude') {
        // 状态栏回报的是接入方式下的真实模型名（如 deepseek-flash），Hub 记显示用的 id。
        const profile = require('../core/deepseek-claude-profile');
        const id = profile.normalizeModel(payload.model.id);
        payload = { ...payload, model: { id, displayName: profile.displayName(id, session.deepseekActiveRoute || session.deepseekRoute) } };
      }
      if (allowed) {
        const previousModelId = session.currentModel && session.currentModel.id;
        session.currentModel = payload.model;
        persistModel = previousModelId !== payload.model.id;
        if (payload.sessionId === activeSessionId) updateActiveModelChip();
      }
    }
    // Claude → Hub title sync: only overlay if user hasn't explicitly renamed in Hub.
    // The /rename we inject comes back via this same field — the guard below prevents loops.
    // Meeting room subs keep their default "Claude N" name — auto-rename produces
    // long titles that clutter the narrow tab headers.
    const cleanSessionName = typeof payload.sessionName === 'string' ? payload.sessionName.trim() : '';
    if (shouldAcceptExternalSessionTitle(session, cleanSessionName) && session.title !== cleanSessionName) {
      session.title = cleanSessionName;
      session.claudeSessionName = cleanSessionName;
      if (payload.sessionId === activeSessionId) {
        const el = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-title');
        if (el) el.textContent = cleanSessionName;
      }
    }
    if (payload.sessionId === activeSessionId) {
      updateActiveMetricsRow();
      scheduleFloatingBarState();
    }
    if (typeof MeetingRoom !== 'undefined' && MeetingRoom.refreshSessionMetrics) {
      MeetingRoom.refreshSessionMetrics(payload.sessionId);
    }
    // 模型、外部标题、首次目录等落盘字段变了立即保存；只有上下文读数变了才走慢保存。
    if (persistModel || !sameSurface(beforePersist, persistSignature(session))) schedulePersist();
    else if (!sameSurface(beforeTelemetry, telemetrySignature(session))) scheduleTelemetryPersist();
    surfaceChanged = !sameSurface(beforeSurface, sessionSurfaceSignature(session));
  }
  // 账号额度读数变了由 accountUsageController 自己重画额度看板（onRender），不用整表重绘侧栏。
  accountUsageController.recordStatusUsage(payload);
  if (surfaceChanged) scheduleSessionListRender();
});

ipcRenderer.on('agent-usage', (_e, totals) => {
  accountUsageController.recordAgentUsage(totals);
  if (homeWorkbench) homeWorkbench.render();
});

// Compact "3m20s" / "1h5m" — used for api duration in the header metrics row.
function formatDuration(ms) {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? (s % 60) + 's' : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? (m % 60) + 'm' : ''}`;
}

// "128k" / "4.2k" / "860" — 覆盖层要在 10px 字号里放得下，所以 token 数走紧凑写法。
function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
}

// T2：终端卡右上角的实时量覆盖层 —— ctx% · N tok · ⏱ Ns。
// 工作目录不在这里了（它是面包屑的第一段），模型名也不在（T1 已经进 composer）。
// 这一层只放「随着这一轮跑动而变的数」，卡片视图与 PTY 视图都显示。
function renderMetricsRow(el, session) {
  if (!el || !session) return;
  const parts = [];
  const titleParts = [];
  // 会话刚起来、或者 CLI 状态栏还没被读到时，contextPct 是 null（不是 0）。
  // Number(null) === 0 且 Number.isFinite(0) 为真 —— 只写 Number() 就会把
  // 「还不知道」显示成一个确定的 ctx 0%。那比不显示更糟：用户会据此以为
  // 上下文还空着，然后往里灌一个其实塞不下的大 prompt。不知道就别说。
  const rawPct = typeof session.contextPct === 'number' ? session.contextPct : NaN;
  if (Number.isFinite(rawPct)) {
    const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
    parts.push(`ctx ${pct}%`);
    titleParts.push(`上下文已用 ${pct}%`);
  }
  const tokens = formatTokenCount(session.contextUsed);
  if (tokens) {
    parts.push(`${tokens} tok`);
    titleParts.push(`约 ${Number(session.contextUsed).toLocaleString()} tokens`);
  }
  if (typeof session.apiMs === 'number' && session.apiMs > 0) {
    parts.push('⏱ ' + formatDuration(session.apiMs));
    titleParts.push('AI 实际工作总时长');
  }
  const text = parts.join(' · ');
  if (el.textContent !== text) el.textContent = text;
  const title = titleParts.join('，');
  if (el.title !== title) el.title = title;
  el.hidden = !text;
}

function updateActiveMetricsRow() {
  const session = activeSessionId ? sessions.get(activeSessionId) : null;
  if (!session) return;
  const row = terminalPanelEl.querySelector('.terminal-metrics');
  if (row) renderMetricsRow(row, session);
}

// 面包屑的工作区段：标签 + 归档提示 + 点击打开文件面板（与「文件」按钮同一条逻辑）。
// 归档提示原来挂在 header 的 📁 路径 chip 上，那条 chip T2 删了；不搬过来的话，
// 独立会话的归档建议又会退回成「进了没人读的 Map」。
const CRUMB_ARCHIVE_HINT_TITLE = '这个任务还在临时区 · 点击归档到正式项目目录';

function openSessionFilePanel(session) {
  if (!session || !fileManagerPanel) return;
  return fileManagerPanel.toggle({ cwd: session.cwd, label: session.workspaceLabel, sessionStartedAt: Number(session.spawnedAt) || 0 });
}

function crumbWorkspaceLabel(session) {
  const explicit = String(session && session.workspaceLabel || '').trim();
  if (explicit) return explicit;
  const cwd = String(session && session.cwd || '').trim();
  if (!cwd) return '未设目录';
  const tail = cwd.split(/[\\/]/).filter(Boolean).pop();
  return tail || cwd;
}

function paintCrumbWorkspace(btn, session) {
  if (!btn || !session) return;
  const label = crumbWorkspaceLabel(session);
  if (btn.textContent !== label) btn.textContent = label;
  btn.dataset.root = session.cwd || '';
  btn.disabled = !session.cwd;
  const idleTitle = session.cwd ? `文件管理 · ${session.cwd}` : '当前会话没有工作目录';
  const controller = window.WorkspaceController;
  const hasHint = !!(controller
    && typeof controller.hasArchiveSuggestion === 'function'
    && controller.hasArchiveSuggestion('session', session.id));
  btn.classList.toggle('has-archive-hint', hasHint);
  btn.title = hasHint ? CRUMB_ARCHIVE_HINT_TITLE : idleTitle;
  // attachArchiveHint 每次调用都会再挂一个 click 监听，所以只在按钮新建时绑一次，
  // 之后的重画只更新提示态。按钮随 showTerminal 重建，一个按钮只服务一个会话。
  if (btn._crumbBound) return;
  btn._crumbBound = true;
  const attached = !!(controller
    && typeof controller.attachArchiveHint === 'function'
    && controller.attachArchiveHint(btn, 'session', session.id, {
      hintTitle: CRUMB_ARCHIVE_HINT_TITLE,
      idleTitle,
      onFallback: () => openSessionFilePanel(session),
    }));
  if (!attached) btn.addEventListener('click', () => openSessionFilePanel(session));
}

function updateActiveCrumbWorkspace() {
  const session = activeSessionId ? sessions.get(activeSessionId) : null;
  if (!session || !terminalPanelEl) return;
  const btn = toolbarCrumbEl && toolbarCrumbEl.querySelector('.crumb-workspace');
  if (btn) paintCrumbWorkspace(btn, session);
}

// 归档建议到达时立刻重画面包屑的工作区段，否则要等下一个 status-event
// 才看得见提示态。和 AI 群聊那侧的监听对称（meeting-room.js 只处理 meeting scope）。
// 只重画，不弹任何东西——是否归档由用户点它决定。
window.addEventListener('workspace-archive-suggestion', (event) => {
  const detail = event && event.detail;
  if (!detail || detail.scope !== 'session') return;
  if (!activeSessionId || detail.id !== activeSessionId) return;
  updateActiveCrumbWorkspace();
});

function _latestAssistantCardForSession(sessionId) {
  const cards = Array.from(document.querySelectorAll(
    `#msg-overlay > .turn-card[data-session-id="${CSS.escape(String(sessionId || ''))}"]:not(.user)`,
  )).filter(card => {
    const turn = window._sessionTurns && window._sessionTurns.get(card.dataset.turnId);
    return turn && !isTurnComplete(turn);
  });
  return cards.length ? cards[cards.length - 1] : null;
}

function _upsertLiveHookActivity(session, payload) {
  if (!session || !payload) return null;
  const event = String(payload.event || '');
  const isTool = event === 'tool-start' || event === 'tool-complete' || event === 'tool-failed';
  const isSubagent = event === 'subagent-start' || event === 'subagent-stop';
  const isTask = event === 'task-start' || event === 'task-complete';
  if (!isTool && !isSubagent && !isTask) return null;
  const status = event.endsWith('-failed') ? 'failed'
    : event.endsWith('-complete') || event.endsWith('-stop') ? 'completed'
      : 'running';
  const id = String(
    payload.toolCallId
    || payload.agentId
    || payload.taskId
    || `${event}:${payload.toolName || payload.agentType || payload.taskSubject || Date.now()}`,
  );
  const name = isSubagent
    ? `Subagent${payload.agentType ? ` · ${payload.agentType}` : ''}`
    : isTask
      ? 'Task'
      : (payload.toolName || 'Tool');
  const input = isSubagent || isTask
    ? { description: payload.taskSubject || payload.agentType || name }
    : (payload.toolInput ?? {});
  const activity = {
    id,
    callId: payload.toolCallId || null,
    name,
    input,
    status,
    ...(status === 'running' ? { startedAt: Number(payload.eventAt) || Date.now() } : {
      completedAt: Number(payload.eventAt) || Date.now(),
      result: String(payload.toolResult || payload.errorDetails || payload.error || ''),
      isError: status === 'failed',
    }),
    turnId: payload.turnId || null,
    source: `claude-hook-${event}`,
  };
  if (!Array.isArray(session.liveToolActivities)) session.liveToolActivities = [];
  let index = session.liveToolActivities.findIndex(item => item && item.id === id);
  if (index < 0 && status !== 'running') {
    for (let i = session.liveToolActivities.length - 1; i >= 0; i--) {
      const candidate = session.liveToolActivities[i];
      if (candidate && candidate.status === 'running' && candidate.name === name) { index = i; break; }
    }
  }
  if (index >= 0) {
    const previous = session.liveToolActivities[index];
    if (status === 'running' && ['completed', 'failed', 'cancelled'].includes(previous.status)) {
      // Async observer hooks may finish out of order. Once the matching call is
      // terminal, a delayed start record can enrich nothing and must not regress it.
      return normalizeToolActivity(previous);
    }
    const hasFreshInput = typeof activity.input === 'string'
      ? activity.input.trim().length > 0
      : activity.input && typeof activity.input === 'object' && Object.keys(activity.input).length > 0;
    const inferredDuration = status !== 'running' && previous.startedAt && activity.completedAt
      ? Math.max(0, activity.completedAt - previous.startedAt)
      : null;
    session.liveToolActivities[index] = {
      ...previous,
      ...activity,
      id: previous.id || activity.id,
      input: hasFreshInput ? activity.input : previous.input,
      durationMs: activity.durationMs ?? previous.durationMs ?? inferredDuration,
    };
  } else {
    session.liveToolActivities.push(activity);
    session.liveToolActivities = session.liveToolActivities.slice(-24);
  }

  const card = _latestAssistantCardForSession(session.id);
  if (card && card.dataset.turnId) {
    session.livePresentationCardId = card.dataset.turnId;
    rerenderTurn(card.dataset.turnId);
  }
  const stored = session.liveToolActivities[index >= 0 ? index : session.liveToolActivities.length - 1];
  const normalized = normalizeToolActivity(stored);
  if (status === 'running') {
    session.currentCardActivity = {
      turnId: payload.turnId || null,
      activityId: normalized.id,
      status: normalized.status,
      label: [normalized.title, normalized.detail].filter(Boolean).join('：'),
      observedAt: Number(payload.eventAt) || Date.now(),
    };
  } else {
    const stillRunning = [...session.liveToolActivities].reverse().find(item => item && item.status === 'running');
    const next = stillRunning ? normalizeToolActivity(stillRunning) : normalized;
    session.currentCardActivity = {
      turnId: payload.turnId || null,
      activityId: next.id,
      status: next.status,
      label: stillRunning
        ? [next.title, next.detail].filter(Boolean).join('：')
        : `刚完成：${[next.title, next.detail].filter(Boolean).join('：')}`,
      observedAt: Number(payload.eventAt) || Date.now(),
    };
  }
  return normalized;
}

// Claude Code hooks drive the session state.
// - 'prompt' (UserPromptSubmit): fires the moment user presses Enter.
//   Immediately flag the session as running — faster & more precise than
//   the 200-byte PTY heuristic.
// - 'stop' (Stop): fires when the agent loop finishes. Triggers unread/time bump.
ipcRenderer.on('hook-event', (_e, payload = {}) => {
  const {
    event,
    eventAt,
    sessionId,
    claudeSessionId,
    cwd,
    latestUserMessage,
    backgroundTasks,
    injectedContinuation,
    sessionCrons,
    error,
    errorDetails,
    lastAssistantMessage,
    notificationType,
    message,
    title,
    toolName,
    toolCallId,
    turnId,
    toolInput,
    toolResult,
    agentId,
    agentType,
    taskId,
    taskSubject,
  } = payload;
  const s = sessions.get(sessionId);
  let hookIdentityConflict = false;
  if (s) {
    const boundClaudeSessionId = String(s.ccSessionId || '');
    const incomingClaudeSessionId = String(claudeSessionId || '');
    let initialCwdMismatch = false;
    if (!boundClaudeSessionId && cwd && s.cwd) {
      try { initialCwdMismatch = path.resolve(cwd).toLowerCase() !== path.resolve(s.cwd).toLowerCase(); }
      catch {}
    }
    hookIdentityConflict = (boundClaudeSessionId && incomingClaudeSessionId
      && boundClaudeSessionId !== incomingClaudeSessionId) || initialCwdMismatch;
  }
  if (hookIdentityConflict) return;
  if (s) {
    // Persist CC session id + cwd the first time we learn them so resumes work.
    if (!agentId && claudeSessionId && s.ccSessionId !== claudeSessionId) {
      s.ccSessionId = claudeSessionId;
      const collapsed = collapseDormantNativeDuplicates(sessions);
      if (collapsed.length) scheduleSessionListRender();
      schedulePersist();
    }
    // Only capture cwd ONCE (first hook). Updating on every hook lets a later
    // user `cd` mutate the saved value, which then breaks `claude --resume` on
    // next launch — CC stores transcripts under a project slug derived from
    // the cwd at CREATE time, so resume must spawn in that same cwd.
    if (!agentId && cwd && !s.cwd) {
      s.cwd = cwd;
      schedulePersist();
    }
    // Authoritative preview: CC's own transcript JSONL. Wins over any regex
    // extraction from the xterm buffer — no more "assistant content misread
    // as user question" false positives.
    if (!agentId && latestUserMessage) {
      const preview = buildPreviewFromUserMessage(latestUserMessage);
      if (preview && preview !== s.lastOutputPreview) {
        s.lastOutputPreview = preview;
        s._previewFromTranscript = true;
        // Sync lastMessageTime with the preview change. Previously time only
        // updated on Stop (via onReplyCompleteFromHook), so if Stop missed or
        // only UserPromptSubmit fired, the sidebar showed fresh text next to a
        // stale timestamp. Keep text and time in lockstep — a preview change
        // IS a message event regardless of event type.
        s.lastMessageTime = Date.now();
        scheduleSessionListRender();
        schedulePersist();
      }
    }
  }
  if (event === 'stop') {
    const outcome = onReplyCompleteFromHook(sessionId, eventAt, {
      backgroundTasks,
      sessionCrons,
      lastAssistantMessage,
    });
    if (outcome?.completed) flushRenameToClaude(sessionId);
    // A new turn landed — ask minimap to rescan for any new prompt ticks.
    const cached = terminalCache.get(sessionId);
    if (cached && cached._minimap) cached._minimap.invalidate();
  }
  else if (['tool-start', 'tool-complete', 'tool-failed', 'subagent-start', 'subagent-stop', 'task-start', 'task-complete'].includes(event)) {
    const truthBeforeActivity = s ? getSessionRuntimeTruth(s) : null;
    const turnClosed = hookTurnClosed(s, truthBeforeActivity);
    const isLateStartAfterTerminal = event.endsWith('-start') && turnClosed;
    // Hook subprocesses can finish out of order. A late PreToolUse/SubagentStart
    // from the closed turn must not resurrect an already completed/failed card;
    // the next real turn is armed by UserPromptSubmit before its tools run.
    const activity = isLateStartAfterTerminal ? null : _upsertLiveHookActivity(s, {
      event, eventAt, toolName, toolCallId, turnId, toolInput, toolResult,
      error, errorDetails, agentId, agentType, taskId, taskSubject,
    });
    const questionText = event === 'tool-start' && !isLateStartAfterTerminal ? ptyToolQuestionText(toolName, toolInput) : '';
    if (questionText) {
      // 提问类工具一开始就是在等人：PTY 会话没有结构化请求，只能靠 PreToolUse 知道。
      onClaudeNeedsInput(sessionId, eventAt, { reason: 'pty-ask-user', text: questionText });
    } else if (s && event === 'tool-complete' && isPtyQuestionTool(toolName) && !turnClosed) {
      // 用户已在终端里答完，CLI 继续往下跑。
      clearSessionWaitingState(sessionId);
      observeSessionRuntime(s, { state: RUNTIME_RUNNING, source: 'pty-question-answered',
        confidence: CONFIDENCE_AUTHORITATIVE, observedAt: eventAt, turnId, evidence: null });
    } else if (activity && event.endsWith('-start') && activity.status === 'running') {
      observeSessionRuntime(s, {
        state: RUNTIME_RUNNING,
        source: `${payload.provider === 'codex' ? 'codex' : 'claude'}-${event}`,
        confidence: CONFIDENCE_AUTHORITATIVE,
        observedAt: eventAt,
        turnId,
        evidence: [activity.title, activity.detail].filter(Boolean).join('：'),
      });
    }
    scheduleFloatingBarState(); // 事件驱动、可能一秒多次：并到下一帧画一次（2026-12-03 轻量化）
    scheduleSessionListRender();
  }
  else if (event === 'prompt') onPromptSubmittedFromHook(sessionId, eventAt, { provider: payload.provider, turnId, injected: injectedContinuation === true, programMessage: isProgramMessagePrompt(latestUserMessage) });
  else if (event === 'stop-failure') onClaudeStopFailure(sessionId, eventAt, {
    error,
    errorDetails,
    lastAssistantMessage,
  });
  else if (event === 'permission-request' && !hookTurnClosed(s)) onClaudeNeedsInput(sessionId, eventAt, {
    reason: 'claude-permission-request',
    text: ptyPermissionEvidence(s, toolName, toolInput)
      || (payload.provider === 'codex' ? 'Codex 等待权限确认' : 'Claude Code 等待权限确认'),
  });
  else if (event === 'notification') onClaudeNotification(sessionId, eventAt, {
    notificationType,
    message,
    title,
  });
});

// Claude AskUserQuestion / ExitPlanMode、Codex request_user_input：工具一开始就在等人。
const PTY_QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'request_user_input']);
function isPtyQuestionTool(toolName) {
  return PTY_QUESTION_TOOLS.has(String(toolName || ''));
}
function ptyToolQuestionText(toolName, toolInput) {
  if (!isPtyQuestionTool(toolName)) return '';
  let input = toolInput;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = null; } }
  if (toolName === 'ExitPlanMode') {
    const plan = String(input && input.plan || '').trim();
    return '确认计划后继续' + (plan ? '：\n' + (plan.length > 600 ? plan.slice(0, 598) + '…' : plan) : '');
  }
  const questions = Array.isArray(input && input.questions) ? input.questions : [];
  const lines = questions.map(question => {
    const options = (Array.isArray(question && question.options) ? question.options : [])
      .map(option => option && (option.label || option)).filter(value => typeof value === 'string' && value);
    return [question && (question.question || question.header) || '', options.length ? '选项：' + options.join(' / ') : '']
      .filter(Boolean).join('\n');
  }).filter(Boolean);
  return lines.join('\n\n') || '请在终端回答问题';
}

// renderer 里有 14 处调用 showToast，却一直没有定义（调用即 ReferenceError，
// 之前只在少见的原生分支里，没人撞上）。复用群聊分叉已有的轻提示。
function showToast(message, level) {
  require('./groupchat-fork-ui.js').showForkToast(document, String(message || ''), level === 'error' ? 'error' : 'info');
}

// CodeAgent 回答里出现了新的模型名（例如公司的 deepseek… 内部名）：加进模型菜单和新建会话的选项。
ipcRenderer.on('codeagent-models-changed', (_event, payload = {}) => {
  if (Array.isArray(payload.options) && payload.options.length) {
    require('../core/model-options.js').setRuntimeModelOptions('codeagent', payload.options);
  }
});

// 主进程推来的会话提示（例如 Token Plan 额度用完、DeepSeek 会话改走官方 API）。
ipcRenderer.on('session-notice', (_event, payload = {}) => {
  if (!payload || !payload.message) return;
  const session = payload.sessionId ? sessions.get(payload.sessionId) : null;
  showToast(`${session && session.title ? session.title + '：' : ''}${payload.message}`, payload.level);
});

// PermissionRequest 不带工具参数（hook 边界的既有约定）；同一次调用的 PreToolUse
// 刚刚把有界参数带了过来，从那条运行中的活动里取「批的是什么」。
function ptyPermissionEvidence(session, toolName, toolInput) {
  const pending = session && Array.isArray(session.liveToolActivities)
    ? [...session.liveToolActivities].reverse().find(item => item && item.status === 'running' && item.name === toolName) : null;
  const input = toolInput ?? (pending ? pending.input : null);
  return ptyToolQuestionText(toolName, input) || ptyPermissionText(toolName, input);
}

// 授权提示带上具体要做的事：命令、文件或地址，用户不用切到终端就知道在批什么。
function ptyPermissionText(toolName, toolInput) {
  if (!toolName) return '';
  let input = toolInput;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
  const target = input && (input.command || input.cmd || input.file_path || input.path || input.url || input.pattern);
  const detail = Array.isArray(target) ? target.join(' ') : String(target || '').trim();
  return `等待授权：${toolName}` + (detail ? '\n' + (detail.length > 400 ? detail.slice(0, 398) + '…' : detail) : '');
}

// 它们不能把会话里还没看的回复当成「已读」消掉（2026-11-22，负责人未读只认自己的新输出）。
function isProgramMessagePrompt(text) {
  return typeof text === 'string' && !!text.trim() && require('./team-notice-identity').isTeamMessage(text);
}

function onPromptSubmittedFromHook(sessionId, submittedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session) return;
  notePtyTurnBoundary(session);
  // Claude Code 在后台任务结束或 Monitor 产生事件时，会自己注入一条
  // <task-notification> 续跑一轮，并照样发 UserPromptSubmit。这不是用户发言：
  // 未读要留着，后台任务清单也要留到这一轮的 Stop 带来新清单为止。
  const injected = options.injected === true;
  const transition = applyPromptSubmitted(session, { submittedAt, turnId: options.turnId, acknowledgesReply: !injected && options.programMessage !== true });
  if (!transition.applied) return;
  session.currentCardActivity = null;
  session.liveToolActivities = [];
  session.livePresentationCardId = null;
  clearSessionConnectionIssue(session, { render: false });
  armPtyBurstFallback(sessionId, transition.at);
  // 2026-07-20 maintainer：hook prompt = claude 语义工作开始（与 stop hook 配对收尾）
  session._agentWorking = 'hook';
  session._runSource = 'semantic';
  session._lastOutputTs = transition.at;
  session.lastError = null;
  if (!injected) session._claudeBackgroundTasks = [];
  observeSessionRuntime(session, {
    state: RUNTIME_STARTING,
    source: options.provider === 'codex' ? 'codex-user-prompt-submit' : 'claude-user-prompt-submit',
    confidence: CONFIDENCE_SEMANTIC,
    observedAt: transition.at,
    startedAt: transition.at,
    // CLI 已经收下这条提交，这一轮确实开始了。默认的 15 秒有效期是给「还没确认送达」的提交用的：
    // 模型先思考几十秒、或整轮只写文字不调工具时，15 秒后状态过期成「未知」、会话掉出活跃
    // （2026-11-10 隔离实例实测）。收尾仍由 Stop / transcript 终态 / 输入就绪画面负责，
    // 这里只留一个 10 分钟的上限，防这些信号全丢时永远停在运行中。
    expiresAt: transition.at + PROMPT_CONFIRMED_TTL_MS,
    turnId: options.turnId,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
}
const PROMPT_CONFIRMED_TTL_MS = 10 * 60 * 1000;

// v0.13 · P0 #1: 跟踪窗口最近一次获得 focus 的时间，用于 onReplyCompleteFromHook
// 的 seenByUser 判断加 500ms 缓冲（alt-tab 切回瞬间 document.hasFocus() 还未更新
// 的窗口期会误判 → 错弹红点）。
let _lastWindowFocusAt = Date.now();
window.addEventListener('focus', () => {
  _lastWindowFocusAt = Date.now();
  recoverVisibleActiveTerminalSurface();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    recoverVisibleActiveTerminalSurface();
    void refreshSystemResourceUsage();
  }
});

function buildReplyReadyPreview(text, fallback = 'Codex 回复完成，等你继续') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return fallback;
  return raw.length > 120 ? raw.slice(0, 118) + '…' : raw;
}

function clearSessionWaitingState(sessionId, options = {}) {
  const session = sessions.get(sessionId);
  if (!session || !clearSessionAttention(session, options)) return;
  scheduleSessionListRender();
  schedulePersist();
}

function onReplyCompleteFromTranscriptEvent(payload) {
  const { hubSessionId, text, completedAt, meetingId, kind, turnId } = payload || {};
  if (!hubSessionId) return;

  const session = sessions.get(hubSessionId);
  if (!session) return;
  if (session.status === 'dormant') return;
  const isClaudeTranscriptRuntime = isClaudeRuntimeSession(session);
  if (!isTranscriptCliKind(kind) && !isClaudeTranscriptRuntime) return;
  const backgroundActive = isKimiCliKind(session.kind) && hasKimiBackgroundWork(session);
  if (isKimiCliKind(session.kind) && !backgroundActive) {
    clearKimiBackgroundFinishTimer(hubSessionId);
  }

  const preview = buildReplyReadyPreview(text, `${cardWorkingLabel(session)} 回复完成，等你继续`);
  const sig = `${turnId || ''}:${completedAt || ''}:${preview}`;
  if (session._lastTranscriptReadySig === sig) return;
  if (isClaudeTranscriptRuntime && session.runtimeBackend !== 'claude-stream-json') {
    // Legacy PTY Claude closes attention/unread through Stop. The authoritative
    // terminal transcript is an independent runtime fallback: it must close a
    // stuck "running" state without replaying applyReplyCompleted and double
    // counting unread when Stop arrives as well. Native stream-json has no Stop
    // hook and must use the ordered completion reducer below.
    const at = normalizeEventTime(completedAt, Date.now());
    // 多个后台任务或代理工作仍保持活跃；单个常驻 shell 不阻止前台回复收尾。
    if (claudeBackgroundKeepsRunning(session._claudeBackgroundTasks)) {
      session._lastTranscriptReadySig = sig;
      session.lastMessageTime = Math.max(Number(session.lastMessageTime) || 0, at);
      session.lastOutputPreview = preview;
      recordSessionArtifacts(session, text || preview, at);
      scheduleSessionListRender();
      schedulePersist();
      return;
    }
    const startedAt = Number(session.runStartedAt) || Number(session.lastRunStartedAt) || 0;
    if (startedAt > 0 && at >= startedAt) {
      session.lastRunStartedAt = startedAt;
      session.lastRunDurationMs = at - startedAt;
    }
    session.runStartedAt = null;
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, at);
    clearSessionConnectionIssue(session, { render: false });
    session._lastTranscriptReadySig = sig;
    session.lastMessageTime = at;
    session.lastCompletedAt = Math.max(Number(session.lastCompletedAt) || 0, at);
    session.lastOutputPreview = preview;
    recordSessionArtifacts(session, text || preview, at);
    observeSessionRuntime(session, {
      state: RUNTIME_COMPLETED,
      source: 'claude-transcript-complete',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Math.max(at, Date.now()),
      completedAt: at,
      startedAt: session.lastRunStartedAt || 0,
      turnId,
      evidence: preview,
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
    scheduleFloatingBarState(); // 事件驱动、可能一秒多次：并到下一帧画一次（2026-12-03 轻量化）
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  const isActive = hubSessionId === activeSessionId;
  const focusOk = document.hasFocus() || (Date.now() - _lastWindowFocusAt < 500);
  const seenByUser = isActive && focusOk;
  // A group member can be prompted directly in its CLI without a dispatcher
  // round. Membership alone is not proof that its reply was read. Meeting
  // badges union member IDs, so the later dispatcher event cannot double it.
  const transition = applyReplyCompleted(session, {
    completedAt,
    turnId,
    text: preview,
    seenByUser: backgroundActive || seenByUser,
    incrementUnread: !backgroundActive,
    keepRunning: backgroundActive,
  });
  if (!transition.applied) return;
  clearSessionConnectionIssue(session, { render: false });
  session._lastTranscriptReadySig = sig;
  session.lastMessageTime = transition.at;
  recordSessionArtifacts(session, text || preview, transition.at);
  if (backgroundActive) {
    markCodexCardWorking(hubSessionId, 'kimi_background_agent', {
      observedAt: transition.at,
      startedAt: session.runStartedAt || transition.at,
      turnId,
    });
  } else {
    clearCodexCardWorking(hubSessionId);
    observeSessionRuntime(session, {
      state: RUNTIME_COMPLETED,
      source: `${isKimiCliKind(session.kind)
        ? 'kimi'
        : String(session.kind || '').replace(/-resume$/i, '').toLowerCase() === 'gemini'
          ? 'gemini'
          : 'codex'}-turn-complete`,
      confidence: CONFIDENCE_AUTHORITATIVE,
      // 完成事件经 400ms 防抖才到；期间终端输出记下的「运行」观察时间更晚，
      // 用完成时刻当观察时刻会让这条权威结论被当成过期丢掉（2026-09-25 真机）。
      observedAt: Math.max(transition.at, Date.now()),
      completedAt: transition.at,
      startedAt: session.lastRunStartedAt || 0,
      turnId,
      evidence: preview,
    });
  }

  // 与 onPromptSubmittedFromTranscriptEvent 的开工标记配对：群聊成员干完活要收尾，
  // 否则状态灯会一直卡在运行中，只能等 45 分钟的 maxAge 兜底。群聊的未读仍由
  // meeting-room 管理；这里只用同一有序 reducer 防旧 completion 覆盖新 prompt。
  if (meetingId) {
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
    scheduleSessionListRender();
    schedulePersist();
    return;
  }

  session.lastOutputPreview = preview;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
}

function onPromptSubmittedFromTranscriptEvent(payload) {
  const { hubSessionId, text, submittedAt, meetingId, kind, turnId, signalSource } = payload || {};
  if (!hubSessionId) return;
  const session = sessions.get(hubSessionId);
  if (!session) return;
  if (!isTranscriptCliKind(kind) && session.runtimeBackend !== 'claude-stream-json') return;
  if (session.status === 'dormant') return;

  const transition = applyPromptSubmitted(session, { submittedAt, turnId, acknowledgesReply: !isProgramMessagePrompt(text) });
  if (!transition.applied) return;
  session.currentCardActivity = null;
  session.liveToolActivities = [];
  session.livePresentationCardId = null;
  clearSessionConnectionIssue(session, { render: false });
  armPtyBurstFallback(hubSessionId, transition.at);
  session.lastError = null;

  // 2026-07-28 用户反馈：群聊里直接点进 Codex 的 CLI 布置任务，Codex 明明在跑，
  //   状态灯却一直是绿色（就绪），群聊也进不了侧栏的"运行中"分区。
  //   根因就是这里原本第一行就 `if (meetingId) return`——群聊成员的开工信号被整条丢掉。
  //   codex/kimi 的 running 只能由 transcript 事件驱动（byte-burst 对它们是关掉的，
  //   见 terminal-activity-monitor.js），所以这条一早退，就再没有别的东西会标记它在跑。
  //   claude 走 hook 路径本来就没有这层早退，这也是为什么之前只有 codex/kimi 不亮灯。
  // 卡片/预览/未读仍然归 meeting-room.js 那条流水线管，这里只认领"会话自身在不在干活"。
  // agy's PreInvocation hook fires when the model call really starts: same
  // authority as Codex task_started, so the dot shows running, not starting.
  const workingSource = signalSource === 'task_started' || signalSource === 'antigravity_hook'
    ? 'rollout_task_started'
    : 'rollout_user_message';

  if (meetingId) {
    markCodexCardWorking(hubSessionId, workingSource, {
      observedAt: transition.at,
      startedAt: transition.at,
      turnId,
    });
    scheduleSessionListRender();
    return;
  }

  const preview = buildPreviewFromUserMessage(text);
  const sig = `${turnId || ''}:${submittedAt || ''}:${preview}`;
  if (preview && session._lastTranscriptPromptSig === sig) return;
  session._lastTranscriptPromptSig = sig;

  if (preview) {
    session.lastOutputPreview = preview;
    session._previewFromTranscript = true;
  }
  markCodexCardWorking(hubSessionId, workingSource, {
    observedAt: transition.at,
    startedAt: transition.at,
    turnId,
    evidence: preview || null,
  });
  session.lastMessageTime = transition.at;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
}

// Hook-server health indicator (banner in sidebar when down)
let hookUp = true;
ipcRenderer.on('hook-status', (_e, { up }) => {
  const wasUp = hookUp;
  hookUp = up;
  renderHookStatus();
  // Hook going down: re-enable the regex-based preview/unread fallback by
  // clearing the "hook is authoritative" flag on every session. Without this
  // the previous successful hook pinned readTerminalPreview into short-circuit
  // forever — so if CC's hook plumbing broke mid-day, the sidebar would go
  // silent with no visible cause. When hook comes back, the next hook-event
  // sets the flag again on the session it touches.
  if (wasUp && !up) {
    for (const s of sessions.values()) {
      if (s._previewFromTranscript) s._previewFromTranscript = false;
    }
  }
});

let hookStatusLogged = null;
function renderHookStatus() {
  const banner = document.getElementById('hook-status-banner');
  if (banner) banner.remove();
  if (hookStatusLogged === hookUp) return;
  hookStatusLogged = hookUp;
  if (!hookUp) console.warn('[hub] hook server offline — unread notifications may be delayed (silence fallback active)');
}

function activeClaudeBackgroundTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((task) => {
    const status = String(task && task.status || '').toLowerCase();
    return task && !['completed', 'complete', 'done', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(status);
  });
}

// 常驻型后台命令（监听、开发服务器、tail -f）不会自己结束，也不会把会话叫醒：只挂着它不算在工作
// （2026-11-01：build watcher 让会话永远留在「活跃」）。
const RESIDENT_BACKGROUND_SHELL_RE = /\b(watch(?:er|ing)?|serv(?:e|er|ing)|daemon|listen(?:er|ing)?|nodemon|vite|webpack|live[- ]?reload)\b|--watch|tail\s+-f|http\.server|常驻|监听|守护|服务器|开发服务|热更新/i;
function isResidentBackgroundShell(task) {
  if (!['shell', 'local_bash'].includes(String(task && task.type || '').toLowerCase())) return false;
  // hook 只转发任务描述，不转发命令原文（tests/unit-claude-hook-script.test.js）。
  return RESIDENT_BACKGROUND_SHELL_RE.test(String(task.description || ''));
}

// 前台这一轮说完了，但还有后台工作在跑、跑完会自己续跑：会话仍算在工作。
// 一条会结束的后台命令也算（2026-11-10：会话把活派给公司后留一条命令轮询回执，
// 每轮等 5–30 分钟，侧栏却显示已完成）；只有单独一条常驻命令不算。
function claudeBackgroundKeepsRunning(tasks) {
  const active = activeClaudeBackgroundTasks(tasks);
  return active.length > 1 || active.some(task => !isResidentBackgroundShell(task));
}

// CodeAgent 的上下文圆环：公司 GLM 写进记录的 token 用量全是 0，按用量算不出来；
// CodeAgent 自己在屏幕右侧 Stats 面板一直显示「Context 32.7k (16%)」，每轮结束时读一次（core/codeagent-screen-stats.js）。
function applyCodeAgentScreenContext(session, sessionId) {
  let context = null;
  try {
    const lines = terminalActivityMonitor ? terminalActivityMonitor.extractLiveScreenLines(sessionId) : [];
    const stats = require('../core/codeagent-screen-stats');
    context = stats.parseCodeAgentContext(lines);
    // 同一面板里的额度：按会话用的账号（号池账号或个人账号）记一行（renderer/codeagent-quota-bar.js）。
    const credit = stats.parseCodeAgentCredit(lines);
    if (credit && typeof codeagentQuotaBar !== 'undefined') codeagentQuotaBar.update(credit, { account: session.codeagentPoolLabel || '个人账号' });
    // 用户自己在终端开着 /model 菜单时，菜单上方的用量表也记下来（不为取数主动发 /model）。
    const usage = require('../core/codeagent-usage-menu').parseCodeAgentUsageMenu(lines);
    if (usage) ipcRenderer.invoke('codeagent:usage-record', { key: session.codeagentPoolAccount || 'personal', label: session.codeagentPoolLabel || '个人账号', usage }).catch(() => {});
  } catch { context = null; }
  if (!context) return;
  session.contextUsed = context.contextUsed;
  session.contextPct = context.contextPct;
  session.contextEffectiveMax = context.contextEffectiveMax;
  if (sessionId === activeSessionId) updateActiveMetricsRow();
  if (typeof MeetingRoom !== 'undefined' && MeetingRoom.refreshSessionMetrics) MeetingRoom.refreshSessionMetrics(sessionId);
}

function onReplyCompleteFromHook(sessionId, completedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (session.status === 'dormant') return null;

  // v0.13 · P1 #5: Stop hook 500ms 去重窗口。CC 在 agent 子任务 / streaming
  // 抖动场景下偶尔会发两次 Stop，无去重导致 unread 计数加倍。
  const now = Date.now();
  if (session._lastStopHookTs && now - session._lastStopHookTs < 500) return null;

  // Fallback preview from xterm buffer — only matters when hook didn't supply
  // a transcript-sourced preview (very rare). Primary preview is written by
  // the hook-event handler directly from CC's JSONL.
  readTerminalPreview(sessionId);
  if (/^codeagent/.test(String(session.kind || ''))) applyCodeAgentScreenContext(session, sessionId);

  // "Claude is waiting for your input" — classify the tail of the AI's output.
  const w = isWaitingForUser(extractTailLines(sessionId, 40));

  // Stop hook IS the "AI finished replying" signal — fires once per Q&A turn.
  // Bump unread when the user hasn't actually seen the message: either this
  // session isn't the active one, OR the Hub window is unfocused (user alt-
  // tabbed away). The old check `sessionId !== activeSessionId` alone missed
  // the "focus lost, active-session reply lands, user returns with no badge"
  // case — matches the intermittent "有时候不提示" report.
  const isActive = sessionId === activeSessionId;
  // v0.13 · P0 #1: alt-tab 切回 Hub 的 0~500ms 窗口里 hasFocus() 仍是 false，
  // 但用户明明已经在看 → 不应弹红点。用 _lastWindowFocusAt 时间戳补缓冲。
  const focusOk = document.hasFocus() || (Date.now() - _lastWindowFocusAt < 500);
  const seenByUser = isActive && focusOk;
  const preview = buildReplyReadyPreview(
    options.lastAssistantMessage || w.text || session.lastOutputPreview,
    'Claude 回复完成，等你继续',
  );
  const backgroundTasks = activeClaudeBackgroundTasks(options.backgroundTasks);
  const needsInput = !!w.waiting;
  const backgroundActive = claudeBackgroundKeepsRunning(backgroundTasks) && !needsInput;
  let liveRuntime = null;
  try {
    liveRuntime = terminalActivityMonitor
      ? classifySessionRuntimeFrame(session, terminalActivityMonitor.extractLiveScreenLines(sessionId))
      : null;
  } catch {}
  // Stop fires while Claude is still executing Stop hooks. If the current PTY
  // frame says “running stop hooks…”, that live strong evidence must beat the
  // foreground-response completion until the input-ready frame appears.
  // PTY：transcript 已经权威结束这一轮时，Stop hook 的状态行只是这轮的尾声，不能把它
  // 重新打开（审查 R4：多工具「完成 → 运行 → 完成」闪烁、授权场景 182 秒停在运行中）。
  const stopHooksActive = !needsInput && !backgroundActive
    && liveRuntime && liveRuntime.state === 'running'
    && !ptyTurnClosedAuthoritatively(session);
  const keepRuntimeActive = backgroundActive || stopHooksActive;
  const transition = applyReplyCompleted(session, {
    completedAt,
    text: preview,
    seenByUser,
    needsUserInput: needsInput,
    reason: w.reason,
    keepRunning: keepRuntimeActive,
  });
  if (!transition.applied) return null;
  clearSessionConnectionIssue(session, { render: false });
  session._lastStopHookTs = now;
  session._claudeBackgroundTasks = backgroundTasks;
  session._claudeSessionCrons = Array.isArray(options.sessionCrons) ? options.sessionCrons.slice(0, 20) : [];
  recordSessionArtifacts(session, options.lastAssistantMessage || w.text || session.lastOutputPreview || preview, transition.at);

  if (needsInput) {
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, transition.at);
    observeSessionRuntime(session, {
      state: RUNTIME_WAITING,
      source: 'claude-stop-needs-input',
      confidence: CONFIDENCE_STRONG,
      observedAt: transition.at,
      startedAt: session.lastRunStartedAt || 0,
      reason: w.reason || 'question',
      evidence: w.text || preview,
    });
  } else if (backgroundActive) {
    session._agentWorking = 'hook';
    session._runSource = 'semantic';
    observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: 'claude-background-tasks',
      confidence: CONFIDENCE_AUTHORITATIVE,
      // transcript 的终态可能先到一步，并以处理时刻记成「完成」。Stop 带来的后台任务
      // 清单是更新的事实，用处理时刻记，才不会被那条更早的完成当成过期观察丢掉。
      observedAt: Math.max(transition.at, Date.now()),
      startedAt: session.runStartedAt || session.lastRunStartedAt || transition.at,
      evidence: backgroundTasks.map(task => task.description || task.type || task.id).filter(Boolean).join('；'),
    });
  } else if (stopHooksActive) {
    session._agentWorking = 'pty';
    session._runSource = 'pty-semantic';
    observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: `pty-${liveRuntime.reason || 'claude-stop-hooks'}`,
      confidence: CONFIDENCE_STRONG,
      observedAt: transition.at,
      startedAt: session.runStartedAt || session.lastRunStartedAt || transition.at,
      evidence: liveRuntime.evidence || 'Claude Code is still running Stop hooks',
    });
    if (session.agentRuntime === 'pty') scheduleClaudeStopHookResolution(sessionId, transition.at);
  } else {
    // Official Stop is the authoritative end of the foreground turn.
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, transition.at);
    observeSessionRuntime(session, {
      state: RUNTIME_COMPLETED,
      source: 'claude-stop',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: transition.at,
      completedAt: transition.at,
      startedAt: session.lastRunStartedAt || 0,
      evidence: preview,
    });
  }
  session.lastMessageTime = transition.at;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return {
    completed: !needsInput && !backgroundActive && !stopHooksActive,
    waiting: needsInput,
    backgroundActive,
    stopHooksActive,
  };
}

function onClaudeNeedsInput(sessionId, observedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session || session.status === 'dormant') return false;
  markSessionNeedsUserInput(session, {
    reason: options.reason || 'claude-needs-input',
    text: options.text || null,
  });
  session._agentWorking = null;
  session._runSource = null;
  const transition = observeSessionRuntime(session, {
    state: RUNTIME_WAITING,
    source: options.reason || 'claude-needs-input',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt,
    startedAt: session.runStartedAt || 0,
    reason: options.reason || null,
    evidence: options.text || null,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return transition.applied;
}

function onClaudeStopFailure(sessionId, observedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session || session.status === 'dormant') return false;
  const at = Number(observedAt) || Date.now();
  const runStartedAt = Number(session.runStartedAt) || 0;
  if (runStartedAt > 0 && at >= runStartedAt) {
    session.lastRunStartedAt = runStartedAt;
    session.lastRunDurationMs = at - runStartedAt;
  }
  session.runStartedAt = null;
  session._agentWorking = null;
  session._runSource = null;
  session._claudeBackgroundTasks = [];
  clearSessionAttention(session);
  disarmPtyBurstFallback(session, at);
  const detail = String(options.errorDetails || options.lastAssistantMessage || options.error || 'Claude Code turn failed');
  session.lastError = detail.slice(0, 1000);
  session.lastMessageTime = at;
  const transition = observeSessionRuntime(session, {
    state: RUNTIME_FAILED,
    source: 'claude-stop-failure',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: at,
    startedAt: runStartedAt,
    completedAt: at,
    reason: options.error || 'unknown',
    evidence: detail,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return transition.applied;
}

function onClaudeNotification(sessionId, observedAt = Date.now(), options = {}) {
  const type = String(options.notificationType || '');
  const text = [options.title, options.message].filter(Boolean).join('：') || type;
  if (['permission_prompt', 'agent_needs_input', 'elicitation_dialog', 'elicitation_url_dialog', 'quota_auto_resume_stale'].includes(type)) {
    // PermissionRequest / 提问工具先到时已经带着具体的工具和命令；随后这条通用通知
    // （"Claude needs your permission"）不能把它冲掉。
    const current = sessions.get(sessionId);
    const truth = current ? getSessionRuntimeTruth(current) : null;
    if (truth && truth.state === RUNTIME_WAITING
        && ['claude-permission-request', 'pty-ask-user'].includes(truth.source) && truth.evidence) {
      return false;
    }
    return onClaudeNeedsInput(sessionId, observedAt, {
      reason: `claude-notification-${type}`,
      text,
    });
  }
  const session = sessions.get(sessionId);
  if (!session || session.status === 'dormant') return false;
  if (type === 'agent_completed' && Array.isArray(session._claudeBackgroundTasks)
      && session._claudeBackgroundTasks.length > 0) {
    session._claudeBackgroundTasks = [];
    return !!onReplyCompleteFromHook(sessionId, observedAt, {
      backgroundTasks: [],
      lastAssistantMessage: options.message || 'Claude 后台任务已完成',
    });
  }
  if (type === 'quota_auto_resume_fired') {
    clearSessionAttention(session);
    session._agentWorking = 'hook';
    session._runSource = 'semantic';
    const transition = observeSessionRuntime(session, {
      state: RUNTIME_STARTING,
      source: 'claude-quota-auto-resume',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt,
      startedAt: observedAt,
      evidence: text,
    });
    scheduleSessionListRender();
    return transition.applied;
  }
  if (type === 'quota_auto_resume_disabled') {
    const transition = observeSessionRuntime(session, {
      state: RUNTIME_IDLE,
      source: 'claude-quota-auto-resume-disabled',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt,
      evidence: text,
    });
    scheduleSessionListRender();
    return transition.applied;
  }
  return false;
}

// --- Keyboard shortcuts ---
const terminalFontShortcutActive = () => !!document.activeElement?.closest('.xterm,.codex-backstage');
const keyboardShortcuts = createKeyboardShortcuts({
  document,
  ipcRenderer,
  clipboard,
  sessions,
  terminalCache,
  getActiveSessionId: () => sessionSplit?.focusedId() || activeSessionId,
  getCurrentFontSize: () => terminalFontShortcutActive() ? currentTerminalFontSize : currentFontSize,
  selectSession,
  escapeToHome,
  toggleSidebar,
  openTerminalSearch: () => openTerminalSearch(),
  openPreviewQuickOpen: () => openPreviewQuickOpen(),
  setFontSize: size => terminalFontShortcutActive() ? setTerminalFontSize(size) : setFontSize(size),
  closeSession: closeSessionAsSleep,
  createWorkspaceSession: (kind) => launchCenter.open('session', { kind }),
  copyText: text => clipboardController.copyText(text, { source: 'terminal-shortcut' }),
  isPanelVisible: panelIsVisible,
});
keyboardShortcuts.init();
// 回迁自 AI HUB-H（11-06）：Ctrl+/ 快捷键表（设置菜单也有入口）；侧栏「待你看 N」+ Ctrl+J 跳到下一个等你看的会话。
require('./shortcut-help').mount({ document, escapeHtml });
require('./attention-jump').mount({ document, getSessions: () => sessions, getActiveSessionId: () => activeSessionId, selectSession: id => jumpToSessionIncludingCold(id),
  getLeadMap: () => require('./attention-jump').leadMapFrom(window.__teamUi, sessions, meetings) });
require('./notice-row-actions').mount({
  document,
  getSessions: () => {
    const merged = new Map(sessions);
    for (const [id, rec] of coldSessionIndex) {
      if (!merged.has(id)) merged.set(id, { id: rec?.hubId || id, title: rec?.title || '' });
    }
    return merged;
  },
  getActiveSessionId: () => activeSessionId,
  selectSession: id => jumpToSessionIncludingCold(id),
});
// Ctrl+鼠标滚轮：指针下是终端就调终端字号，其余（卡片、群聊、沉浸阅读）调阅读缩放，与 Ctrl+= / Ctrl+- 同一设置。
window.__hubZoomLabel = require('./ctrl-wheel-zoom').installCtrlWheelZoom({
  window, document,
  getReadingSize: () => currentFontSize, setReadingSize: setFontSize,
  getTerminalSize: () => currentTerminalFontSize, setTerminalSize: setTerminalFontSize,
}).label;
// --- Context menus ---
const sessionContextMenu = createSessionContextMenuController({
  document,
  window,
  contextMenuEl,
  sessions,
  meetings,
  ipcRenderer,
  copyText: (text, options) => clipboardController.copyText(text, options),
  getActiveSessionId: () => activeSessionId,
  setActiveSessionId: (value) => { activeSessionId = value; },
  getActiveMeetingId: () => activeMeetingId,
  setActiveMeetingId: (value) => { activeMeetingId = value; },
  closeMeetingPanel: () => { if (typeof MeetingRoom !== 'undefined') MeetingRoom.closeMeetingPanel(); },
  emptyStateEl,
  renderSessionList: scheduleSessionListRender,
  schedulePersist,
  wakeDormantSession: (sessionId) => resumeDormantSession(sessionId, { forceScrollBottom: true }),
  // 群聊分支建出新群聊/新成员后，直接把用户带到那间房里。
  selectMeeting: (meetingId) => { void selectMeeting(meetingId); },
});
sessionContextMenu.init();
const openContextMenu = sessionContextMenu.open;
const closeContextMenu = sessionContextMenu.close;

const terminalContextMenu = createTerminalContextMenuController({
  document,
  window,
  termCtxMenuEl,
  copyText: (text, options) => clipboardController.copyText(text, options),
  openPreviewPanel: (target) => openPathInHub(target, {
    cwd: getSessionCwd(activeSessionId),
    requireExistsForRel: false,
  }).catch((error) => {
    showPreviewNotice(`预览失败：${String(error && error.message || error)}`, 'error');
  }),
});
terminalContextMenu.init();
const openTerminalContextMenu = terminalContextMenu.open;
const closeTerminalContextMenu = terminalContextMenu.close;

const cardSelectionContextMenu = createCardSelectionContextMenuController({
  document,
  window,
  menuEl: document.getElementById('card-selection-context-menu'),
  clipboard,
  copyText: (text, options) => clipboardController.copyText(text, options),
  expandText: pasteChips.expandPasteMarkers,
  quoteText: (text, card) => quoteCardIntoComposer(card, text, { partial: true }),
});
cardSelectionContextMenu.init();
// 选中卡片正文后浮出「引用」。只认消息卡片（.turn-card）的正文，输入框、终端、预览里不出现。
cardQuote.createSelectionQuoteButton({
  document, window,
  findCard: node => {
    const card = node.closest && node.closest('.msg-overlay .turn-card');
    return card && node.closest('.turn-body') ? card : null;
  },
  onQuote: (card, text) => quoteCardIntoComposer(card, text, { partial: true }),
}).init();

const pathLinkContextMenu = createPathLinkContextMenuController({
  document,
  window,
  menuEl: document.getElementById('path-link-context-menu'),
  clipboard,
  copyText: (text, options) => clipboardController.copyText(text, options),
  shell,
  ipcRenderer,
  normalizeLocalPathForOpen: _normalizeLocalPathForOpen,
  getSessionCwd,
  getActiveSessionId: () => activeSessionId,
  getActiveCwd: () => getActiveFileManagerContext()?.cwd || getActivePreviewCwd(),
  openFileManager: async (target, cwd) => {
    const stat = await fs.promises.stat(target);
    const directory = stat.isDirectory() ? target : require('path').dirname(target);
    return openPathInHub(directory, { cwd, requireExistsForRel: false, throwOnError: true });
  },
});
pathLinkContextMenu.init();

// --- Terminal in-buffer search (Ctrl+F) ---
const terminalSearch = createTerminalSearch({
  document,
  getActiveSessionId: () => sessionSplit?.focusedId() || activeSessionId,
  getTerminalCache: () => terminalCache,
  getTranscriptRoot: () => {
    if (activeMeetingId) return document.querySelector('#meeting-room-panel .mr-gc-messages');
    if (sessionSplit?.isSecondaryFocused()) {
      const pane = sessionSplit.secondary();
      return pane.mode() === 'card' ? pane.overlay : document.querySelector('.split-secondary .cb-viewport');
    }
    if (!activeSessionId) return null;
    return currentView === 'card' ? document.getElementById('msg-overlay') : document.querySelector('#terminal-panel .cb-viewport');
  },
  historySearch: require('./card-history-search').createCardHistorySearch({
    activeCardSession: () => (activeMeetingId || sessionSplit?.isSecondaryFocused() || currentView !== 'card' || !activeSessionId) ? null : sessions.get(activeSessionId) || null,
    pager: cardHistoryPager,
    container: () => document.getElementById('msg-overlay'),
    invoke: (channel, args) => ipcRenderer.invoke(channel, args),
  }),
});
terminalSearch.init();
const openTerminalSearch = terminalSearch.open;
const closeTerminalSearch = terminalSearch.close;
// --- Sidebar collapse ---
const SIDEBAR_KEY = 'claude-hub-sidebar-collapsed';
function applySidebarCollapsed(collapsed) {
  appContainerEl.classList.toggle('sidebar-collapsed', collapsed);
  // 箭头方向：折叠态 ❯（朝右暗示展开），展开态 ❮（朝左暗示折叠回去）
  if (btnExpandEl) btnExpandEl.textContent = collapsed ? '❯' : '❮';
  // After CSS transition, refit active xterm so it claims the new width.
  setTimeout(() => {
    const cached = terminalCache.get(activeSessionId);
    if (!cached) return;
    scheduleFitAndResizeTerminal(activeSessionId, cached, { force: true });
  }, 200);
}
const initialCollapsed = localStorage.getItem(SIDEBAR_KEY) === '1';
applySidebarCollapsed(initialCollapsed);
function toggleSidebar() {
  const next = !appContainerEl.classList.contains('sidebar-collapsed');
  localStorage.setItem(SIDEBAR_KEY, next ? '1' : '0');
  applySidebarCollapsed(next);
}
btnExpandEl.addEventListener('click', toggleSidebar);
window.__hubSidebar = {
  collapseForPanel: () => applySidebarCollapsed(true),
  restore: () => applySidebarCollapsed(localStorage.getItem(SIDEBAR_KEY) === '1'),
};

const shellController = createShellController({
  document,
  menuEl,
  resumeMenuEl: null,
  contextMenuEl,
  termCtxMenuEl,
  terminalCache,
  terminalPanelEl,
  emptyStateEl,
  closeTerminalSearch: () => closeTerminalSearch(),
  closePreviewPanel: () => closePreviewPanel(),
  closeMeetingPanel: () => { if (typeof MeetingRoom !== 'undefined') MeetingRoom.closeMeetingPanel(); },
  setActiveSessionId: (value) => { activeSessionId = value; },
  setActiveMeetingId: (value) => { activeMeetingId = value; },
  applySidebarCollapsed,
  preserveAndClearTerminalPanel,
  applyViewMode,
  renderSessionList,
  suspendTerminalRenderer: (cached) => unloadGpuRenderer(cached),
});
function escapeToHome() {
  coldJumpSeq += 1;
  window.hubWorkspaces?.close();
  if (window.__xresearchHide) window.__xresearchHide();
  if (window.__studyHide) window.__studyHide();
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__squadLinkHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__rulesHide?.(); // 2026-10-12 规则面板互斥
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
    window.__profileHide?.(); window.__timerHide?.();
  if (fileManagerPanel) fileManagerPanel.close();
  shellController.escapeToHome();
  setShellNavActive('home');
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  if (homeWorkbench) homeWorkbench.render({ force: true });
}
// 2026-05-16 maintainer：外部 HTTP 救援入口 — main.js POST /api/escape-home 通过这个 IPC 触发
// （右下角可见的 🏠 按钮已于 2026-06-28 移除，仅保留此救援后门 + Ctrl+Alt+Home 快捷键）
ipcRenderer.on('escape-home', escapeToHome);

const { createConfigModalController } = require('./config-modal.js');
function getActiveCompletionNotificationTarget() {
  const focusedId = getFocusedSessionId();
  if (focusedId) {
    const session = sessions.get(focusedId);
    return session ? { type: 'session', ...session } : null;
  }
  if (activeMeetingId) {
    const meeting = meetings[activeMeetingId];
    return meeting ? { type: 'meeting', ...meeting } : null;
  }
  return null;
}
const configModal = createConfigModalController({
  document,
  ipcRenderer,
  providerModes,
  renderAccountUsage,
  applyCardDisplaySettings: applyHubCardDisplaySettings,
  getNotificationTarget: getActiveCompletionNotificationTarget,
});
// 助理桌宠：配置里的开关与角色，以及「点桌宠打开助理」的入口事件（hub-pet:open-assistant）。
if (require('../core/distribution').featureEnabled('hubPet')) try { require('./hub-pet/hub-settings.js').mountHubPetSettings({ document, window, ipcRenderer }); } catch (error) { console.warn('[hub-pet] settings mount failed:', error && error.message); }
const accountCenterPanel = require('./account-center-panel').createAccountCenterPanel({
  document, ipcRenderer, escapeHtml, configModal, closeOtherPanels: () => { launchCenter.close(); window.hubWorkspaces?.close(); window.__cloudHide?.(); memoryPanel.close(); capabilityPanel.close(); },
  resumeLaunch: () => launchCenter.open(launchCenter.getActiveIntent(),{preserveDraft:true}),
  hasLaunchDraft: () => launchCenter.getActiveIntent()==='session' && menuEl.style.display!=='none',
  notify: message => showToast(message),
  openLoginSession: async id => {
    if (!sessions.has(id)) { const session = (await ipcRenderer.invoke('get-sessions')).find(s => s.id === id); if (session) sessions.set(id,session); }
    if (sessions.has(id)) { await selectSession(id,{focusTerminal:true}); terminalCache.get(id)?.terminal.focus(); }
  },
});
window.hubWorkspaces = require('./hub-workspaces').createHubWorkspaces({
  document, window, memory: memoryPanel, capabilities: capabilityPanel, memo: memoPanel,
  beforeOpen: () => {
    accountCenterPanel.close();
    window.__assistantHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.();
    window.__writingHide?.(); window.__rulesHide?.(); window.__studyHide?.(); window.__ranHide?.();
        window.__profileHide?.(); window.__timerHide?.();
  },
  search: { open: pastSessionModals.openSearchModal, close: pastSessionModals.closeSearchModal },
});
const assistantPanel = require('./assistant-panel').createAssistantPanel({
  document, ipcRenderer,
  closeOtherPanels: () => { window.hubWorkspaces?.close(); window.__cloudHide?.(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
  getSession: sessionId => sessions.get(sessionId),
  getActiveSessionId: () => activeSessionId,
  listSessions: () => [...sessions.values()],
  showMessage: message => showToast(message),
  openSession: async (sessionId, session, selectOpts = {}) => {
    if (!sessions.has(sessionId)) {
      const current = session || (await ipcRenderer.invoke('get-sessions')).find(item => item.id === sessionId);
      if (!current) throw new Error('助理会话暂未出现在当前 Hub，请刷新后重试');
      sessions.set(sessionId, current); renderSessionList();
    }
    // Carry a draft from the retired assistant composer into the ordinary one.
    // Persist the combined text before dropping its old key.
    try {
      const old = localStorage.getItem('hub.assistant.chat-draft');
      if (old) {
        const current = floatingInputDrafts.get(sessionId) || localStorage.getItem('codex-native-draft:'+sessionId) || '';
        const combined = current === old || current.endsWith('\n\n' + old) ? current : current ? current + '\n\n' + old : old;
        localStorage.setItem('codex-native-draft:'+sessionId, combined);
        floatingInputDrafts.set(sessionId, combined);
        localStorage.removeItem('hub.assistant.chat-draft');
      }
    } catch (error) {
      showToast('旧助理草稿尚未迁移，原内容已保留：' + error.message);
    }
    await selectSession(sessionId, { forceScrollBottom: true, splitBypass: true, ...selectOpts });
  },
});
window.__assistantHide = () => assistantPanel.close();
// 2026-11-15 助理 Tab 删除后，「打开助理」类入口（桌宠、团队页、交给助理）都改为在主页打开前台会话。
window.__assistantOpen = () => assistantPanel.open();
window.__hubOpenDiskRelease = () => diskReleasePanel?.open();
if (!require('../core/company-assistant/gate').companyAssistantEnabled()) {
  const petSettingsDialog = require('./hub-pet/pet-settings-dialog').createPetSettingsDialog({ document, window, ipcRenderer });
  window.addEventListener('hub-pet:open-assistant', event => {
    const detail = event.detail || {};
    if (detail.settingsTab) { petSettingsDialog.open(); return; }
    if (!require('../core/distribution').featureEnabled('assistant')) return;
    void Promise.resolve(assistantPanel.openPage()).catch(error => console.warn('[hub-pet] 打开助理页', error.message));
  });
}
// 发行目标关掉了助理（公司版）：左侧「助理」入口不显示，主进程也没有启动助理服务。
if (!require('../core/distribution').featureEnabled('assistant')) {
  const assistantNav = document.getElementById('btn-assistant');
  if (assistantNav) assistantNav.style.display = 'none';
}
window.__assistantSync = session => assistantPanel.syncSession(session);
// 助理优先（2026-11-09）：主页与启动中心的「交给助理」输入框；Hub 启动后停在主页、预热前台（2026-11-15 助理页删除后）。公司版不启用。
if (require('../core/distribution').featureEnabled('assistant') && !require('../core/company-assistant/gate').companyAssistantEnabled()) {
  try {
    const assistantHandoff = require('./assistant-handoff').createAssistantHandoff({ document, ipcRenderer, openAssistantPage: () => assistantPanel.openPage(),
      closeLaunchCenter: () => launchCenter.close(), showMessage: message => showToast(message) });
    btnNew.addEventListener('click', () => setTimeout(() => assistantHandoff.focusLaunch(), 0));
    // 2026-11-15 助理页删除后：启动停在主页（顶部是常驻的前台和「交给助理」输入框），只在后台把前台会话预热好，
    setTimeout(() => { void ipcRenderer.invoke('assistant:prewarm').then(() => assistantPanel.refresh()).catch(error => console.warn('[assistant] 启动时预热前台', error.message)); }, 600);
  } catch (error) { console.warn('[assistant] 助理优先入口未启用', error.message); }
}
async function openSessionById(sessionId) {
  const myColdSeq = ++coldJumpSeq;
  if (!sessions.has(sessionId)) {
    await ensureColdSessionLoaded(sessionId);
    if (myColdSeq !== coldJumpSeq) return;
  }
  if (!sessions.has(sessionId)) {
    const current = (await ipcRenderer.invoke('get-sessions')).find(item => item.id === sessionId);
    if (myColdSeq !== coldJumpSeq) return;
    if (!current) throw new Error('这个会话没在当前 Hub 打开：请在左侧会话栏的历史里找回');
    sessions.set(sessionId, current); renderSessionList();
  }
  const selectOpts = arguments.length > 1 && arguments[1] ? arguments[1] : { forceScrollBottom: true, splitBypass: true };
  await selectSession(sessionId, selectOpts);
}
function jumpToSessionIncludingCold(sessionId) {
  if (sessions.has(sessionId)) {
    void Promise.resolve(selectSession(sessionId)).catch(err => showToast(err.message, 'error'));
    return;
  }
  void openSessionById(sessionId, {}).catch(err => showToast(err.message, 'error'));
}
window.__hubOpenSession = openSessionById;
// 网页圆桌「发到会话」（2026-10-28）：把网页 AI 的回答放进某个会话的输入框（不自动发送），打开那个会话让用户改完再发。
// 走和亲手打字同一条草稿保存路径，切走再回来草稿还在。
async function appendToSessionDraft(sessionId, text) {
  await openSessionById(sessionId);
  const selector = `.floating-input-bar[data-session-id="${CSS.escape(sessionId)}"] .floating-input-box`;
  let box = null;
  for (let i = 0; i < 30 && !(box = document.querySelector(selector)); i++) await new Promise(r => setTimeout(r, 100));
  if (!box) throw new Error('这个会话没有输入框（只读或群聊成员），请换一个会话');
  appendToContenteditable(box, text);
  saveFloatingInputDraft(sessionId, box);
  box.focus();
  placeCaretAtContenteditableEnd(box);
}
function sessionsForDraft() {
  return [...sessions.values()]
    .filter(s => s && s.id && !s.readOnly && !String(s.title || '').startsWith('[Team] ') && !/powershell|terminal/i.test(String(s.kind || '')))
    .map(s => ({ id: s.id, title: s.title || s.name || s.id, kind: String(s.kind || ''), at: Number(s.lastActivityAt || s.lastOutputAt || s.updatedAt || s.createdAt || 0), active: s.id === activeSessionId }))
    .sort((a, b) => (b.active - a.active) || (b.at - a.at)).slice(0, 30);
}
window.__hubToast = message => showToast(message);
// 公司版「助理」页（2026-10-16）：每日简报 + 对话 + 提醒；只在公司版启用（core/company-assistant/gate.js）。
if (require('../core/company-assistant/gate').companyAssistantEnabled()) {
  const oldAssistantNav = document.getElementById('btn-assistant');
  if (oldAssistantNav) oldAssistantNav.style.display = 'none';
  try {
    let companyMeetingPage;
    const companyAssistantPage = require('./company-assistant-page').createCompanyAssistantPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
      openSession: openSessionById,
      openMeeting: () => companyMeetingPage.open(),
    });
    companyMeetingPage = require('./company-meeting-layout').createMeetingLayout({
      document, window, ipcRenderer,
      closeOtherPanels: () => { window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
      openSession: openSessionById,
    });
    window.__companyMeetingHide = () => companyMeetingPage.close();
    window.__companyAssistantHide = () => companyAssistantPage.close();
  } catch (error) { console.warn('[company-assistant] 助理页未启动：', error.message); }
}
if (require('../core/company-forum/gate').companyForumEnabled()) {
  try {
    const companyForumPage = require('./company-forum-page').createCompanyForumPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
    });
    window.__companyForumHide = () => companyForumPage.close();
  } catch (error) { console.warn('[company-forum] 论坛页未启动：', error.message); }
}
// 「个人」页（2026-11-14 从 AI HUB-H 迁入）：左栏底部「主题」上方的头像入口，点开看等级、成就、足迹与桌宠伙伴。
try {
  const profilePage = require('./profile-page').createProfilePage({
    document, window, ipcRenderer,
    closeOtherPanels: () => { window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
    showMessage: message => showToast(message),
  });
  window.__profileHide = () => profilePage.close();
  window.__profileOpen = () => profilePage.open();
} catch (error) { console.warn('[profile] 个人页未启动：', error.message); }
// AI 网页会话（2026-10-25）：启动中心「AI 网页」、侧栏「网页」分组、主区内嵌官网。打开前先回到主页收起其他视图。
try {
  // 网页圆桌（2026-10-28）：用已登录的 AI 网页同题提问、互评、队长汇总；从侧栏「网页」分组或网页顶栏的圆桌按钮进入。
  let webRoundtableUi = null;
  const webSessionsUi = require('./web-sessions-ui').createWebSessionsUi({
    document, window, ipcRenderer,
    beforeShow: () => { escapeToHome(); setShellNavActive(null); },
    openLaunchCenter: intent => launchCenter.open(intent),
    closeLaunchCenter: () => launchCenter.close(),
    showToast: message => showToast(message),
    openRoundtable: options => webRoundtableUi?.open(options),
  });
  try {
    webRoundtableUi = require('./web-roundtable-ui').createWebRoundtableUi({
      document, window, ipcRenderer,
      beforeShow: () => { escapeToHome(); setShellNavActive(null); },
      afterShow: () => refreshAppToolbar(),
      afterLeave: () => { setShellNavActive('home'); refreshAppToolbar(); },
      openWebSession: id => void webSessionsUi.open(id),
      showToast: message => showToast(message),
      copyText: text => clipboardController.copyText(text),
      listSessions: () => sessionsForDraft(),
      sendToSession: (id, text) => appendToSessionDraft(id, text),
    });
    window.__webRoundtableHide = () => webRoundtableUi.close();
  } catch (error) { console.warn('[web-roundtable] 网页圆桌未启动：', error.message); }
  window.__webSessionHide = () => webSessionsUi.hidePanel();
  window.__webSessionAfterShow = () => refreshAppToolbar();
  window.__webSessionAfterLeave = () => { setShellNavActive('home'); refreshAppToolbar(); };
} catch (error) { console.warn('[web-sessions] AI 网页未启动：', error.message); }
// 「定时」Tab（2026-12-02）：今日时间轴 + 定时唤醒会话；主进程 main/timer-tasks-main.js（按前台助理开关启用）。
if (require('../core/distribution').featureEnabled('assistant')) {
  try {
    const timerPage = require('./timer-page').createTimerPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
      openSession: openSessionById,
      getSessions: () => [...sessions.values()],
    });
    window.__timerHide = () => timerPage.close();
    window.__timerOpen = () => timerPage.open();
  } catch (error) { console.warn('[timer] 定时页未启动：', error.message); }
} else document.getElementById('btn-timer')?.remove();
document.getElementById('btn-team')?.remove();
const openConfigModal = configModal.open;
// 右下角回执小卡上的齿轮：打开配置并停在「桌面回执」（2026-11-11）。
ipcRenderer.on('desktop-notification:open-settings', async () => {
  try { await openConfigModal(); } catch (_) {}
  const el = document.getElementById('cfg-notify-mode-section');
  if (el) { el.scrollIntoView({ block: 'center' }); document.getElementById('cfg-notify-mode')?.focus(); }
});
const setCodexProfileForm = configModal.setCodexProfileForm;
document.addEventListener('hub-config-saved', () => {
  if (homeWorkbench) homeWorkbench.render();
});

const { createCompletionNotificationToggle } = require('./completion-notification-toggle.js');
completionNotificationToggle = createCompletionNotificationToggle({
  document,
  ipcRenderer,
  getNotificationTarget: getActiveCompletionNotificationTarget,
  openNotificationSettings: configModal.openNotificationSetup,
});
completionNotificationToggle.init();

const themeController = createThemeController({
  document,
  localStorage,
  terminalCache,
  openConfigModal,
  onThemeApplied: theme => ipcRenderer.send('hub:ui-theme', theme),
});

const suspendIdleItem = document.getElementById('options-suspend-idle');
if (suspendIdleItem) {
  suspendIdleItem.addEventListener('click', async (event) => {
    event.stopPropagation();
    const optionsMenu = document.getElementById('options-menu');
    if (optionsMenu) optionsMenu.style.display = 'none';
    // 先预演再确认。以前这里只弹一句「已请求休眠 N 个」，skipped 的原因被直接
    // 丢掉，所以没人看得出自己的会话到底会不会被休眠、卡在哪一关——
    // 「某某 CLI 好像没有自动休眠」的错觉就是这么产生的。
    suspendIdleItem.setAttribute('aria-busy', 'true');
    let preview = null;
    try {
      preview = await ipcRenderer.invoke('preview-auto-suspend');
    } catch { preview = null; }
    suspendIdleItem.removeAttribute('aria-busy');

    const hours = ms => `${(Number(ms) / 3600000).toFixed(1)} 小时`;
    const lines = [];
    if (preview && preview.ok) {
      lines.push(`后台自动巡检：每 ${Math.round(preview.checkIntervalMs / 60000)} 分钟一次${preview.schedulerRunning ? '（运行中）' : '（未启动）'}`);
      lines.push(preview.topIdleMs > preview.idleMs
        ? `负责人与单独会话闲置满 ${hours(preview.topIdleMs)}、组队成员与子会话闲置满 ${hours(preview.idleMs)} 休眠；点开看过也算活动`
        : `闲置满 ${hours(preview.idleMs)} 休眠；点开看过也算活动`);
      lines.push('');

      const kinds = Object.entries(preview.byKind || {}).sort((a, b) => b[1].total - a[1].total);
      if (kinds.length > 0) {
        lines.push(`当前 ${preview.total} 个活跃会话，按 CLI 分：`);
        for (const [kind, stat] of kinds) {
          lines.push(`  ${kind} ${stat.total} 个 · ${stat.eligible} 个已够钟`);
        }
        lines.push('');
      }

      const eligible = (preview.items || []).filter(item => item.eligible);
      if (eligible.length > 0) {
        lines.push(`会被休眠的 ${eligible.length} 个：`);
        for (const item of eligible.slice(0, 8)) {
          lines.push(`  · ${String(item.kind || '?').replace(/-resume$/, '')} · `
            + `${(item.title || '未命名').slice(0, 20)}（已闲置 ${hours(item.idleMs)}）`);
        }
        if (eligible.length > 8) lines.push(`  … 另有 ${eligible.length - 8} 个`);
        lines.push('');
      }

      const blocked = (preview.items || []).filter(item => !item.eligible);
      if (blocked.length > 0) {
        lines.push(`不会被休眠的 ${blocked.length} 个，原因：`);
        const grouped = new Map();
        for (const item of blocked) {
          const key = item.message || item.reason || '未知';
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(item);
        }
        for (const [message, group] of [...grouped.entries()].sort((a, b) => b[1].length - a[1].length)) {
          const soonest = group
            .filter(item => item.remainingMs > 0)
            .sort((a, b) => a.remainingMs - b.remainingMs)[0];
          lines.push(`  · ${message} × ${group.length}`
            + (soonest ? `（最近的还差 ${hours(soonest.remainingMs)}）` : ''));
        }
        lines.push('');
      }
    } else {
      lines.push('（预演不可用，直接执行）', '');
    }

    lines.push('现在立即执行一次手动巡检吗？');
    lines.push('手动这次会额外跳过全部群聊成员；会话卡片、未读标记和历史都会保留。');

    if (!await require('./ui-feedback').confirmHubAction(lines.join('\n'), { title: '巡检长期闲置会话？', acceptLabel: '开始巡检' })) return;

    suspendIdleItem.setAttribute('aria-busy', 'true');
    try {
      const result = await ipcRenderer.invoke('suspend-idle-sessions', { idleMs: 5 * 60 * 60 * 1000 });
      if (!result || !result.ok) {
        require('./ui-feedback').showHubAlert((result && result.message) || '批量休眠失败，请稍后重试。');
        return;
      }
      const skipped = Object.entries(result.skipped || {});
      const detail = skipped.length > 0
        ? `\n\n跳过 ${skipped.reduce((sum, [, n]) => sum + n, 0)} 个：\n`
          + skipped.sort((a, b) => b[1] - a[1]).map(([reason, n]) => `  · ${reason} × ${n}`).join('\n')
        : '';
      require('./ui-feedback').showHubAlert((result.count > 0
        ? `已请求休眠 ${result.count} 个长期闲置会话；内存会在对应 CLI 退出后释放。`
        : '没有符合条件的长期闲置会话。') + detail);
    } catch (error) {
      require('./ui-feedback').showHubAlert(`批量休眠失败：${error && error.message ? error.message : String(error)}`);
    } finally {
      suspendIdleItem.removeAttribute('aria-busy');
    }
  });
}

if (typeof MeetingRoom !== 'undefined') {
  MeetingRoom.init(sessions, getOrCreateTerminal);
}

const _pendingDormantResumes = new Map();

// Claude 换号重开回来（session-created 里原地接上之后）：刷新账号标签、后台记录换源、卡片整页重载并保留待发气泡。
function afterClaudeAccountRestart(session) {
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId === session.id) bar._paintClaudeAccount?.();
  }
  // 后台记录：新原生会话是另一份记录库，旧游标对不上，从最新一页重读（Antigravity 审查 P1）。
  terminalCache.get(session.id)?._codexBackstage?.resetSource?.();
  // 换号分叉出新的原生 id：卡片的历史身份变了，增量刷新只会追加、补不回被收起的旧卡，这里整页重载一次
  // （主进程在分叉文件写出前返回分叉来源的历史，卡片内容不变）。
  if (activeSessionId === session.id && currentView === 'card' && typeof loadSessionHistoryToOverlay === 'function') {
    // 换号中发的消息还在等新进程：它的临时气泡留在卡片上，不随整页重载消失（Antigravity 审查 P1）。
    loadSessionHistoryToOverlay(session.id, { keepOptimistic: true }).catch(error => console.warn('[claude-switch] card reload failed:', error && error.message));
  }
  scheduleFloatingBarState();
  scheduleSessionListRender();
  schedulePersist();
}

ipcRenderer.on('session-created', async (_e, { session }) => {
  nativeSessionBootstrap.record(session, { created: true });
  // When resuming a dormant session, the hubId matches an existing dormant
  // entry. Merge live PTY info on top of the dormant metadata so title /
  // preview / unread / pinned aren't wiped.
  // 主进程直接拉起的冷会话（hub 恢复、组队叫醒等）：先载入休眠条目再合并，字段不丢（冷热分离 2026-12-03）。
  // 不依赖冷索引是否已载入（启动头几秒还没有）：界面里没有就直接问主进程要完整记录。
  if (session?.id && !sessions.has(session.id) && typeof adoptPersistedSessionMeta === 'function') {
    const coldMeta = await ipcRenderer.invoke('cold-sessions:get', session.id).catch(() => null);
    if (coldMeta && !sessions.has(session.id)) { adoptPersistedSessionMeta(coldMeta); coldSessionIndex.delete(session.id); }
  }
  const existing = sessions.get(session.id);
  if (codexAccountUi.resumeCodexAccountRestart(existing, session)) {
    // This is the same visible session, not a request to open a new tab.
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintCodexAccount?.();
    }
    scheduleFloatingBarState();
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  // Claude 换号重开（2026-11-30）：同一个可见会话，原地接上新进程，不切页面、不重建卡片。
  if (claudeAccountUi.resumeClaudeAccountRestart(existing, session)) { afterClaudeAccountRestart(session); return; }
  const pendingResume = _pendingDormantResumes.get(session.id) || null;
  const wasDormant = !!pendingResume || !!(existing && existing.status === 'dormant');
  if (pendingResume) _pendingDormantResumes.delete(session.id);
  paintSidebarResumePending(session.id, false);
  if (wasDormant) {
    const codeAgentModels = require('../core/codeagent-models');
    const keepModel = codeAgentModels.isCodeAgentSession(session) && existing && existing.currentModel
      && codeAgentModels.isPlaceholderModel(session.currentModel) && !codeAgentModels.isPlaceholderModel(existing.currentModel);
    sessions.set(session.id, {
      ...existing,
      ...session,
      ...(keepModel ? { currentModel: existing.currentModel } : {}),
      ...(!session.codeagentActualModel && existing?.codeagentActualModel ? { codeagentActualModel: existing.codeagentActualModel } : {}),
      status: 'idle',
      _resumePending: false,
      // preserve persisted UX state
      pinned: !!existing.pinned,
      bottomed: !!existing.bottomed && !existing.pinned,
      unreadCount: existing.unreadCount || 0,
      suspendedAt: null,
      suspendReason: null,
      // Main reconciles provider-native ids/paths during resume.  Its fresh
      // binding must replace stale dormant metadata, not the other way around.
      ccSessionId: session.ccSessionId || existing.ccSessionId,
      transcriptPath: session.transcriptPath || existing.transcriptPath,
      lastOutputPreview: existing.lastOutputPreview,
    });
  } else {
    sessions.set(session.id, session);
  }
  const createdRuntimeSession = sessions.get(session.id);
  if (createdRuntimeSession) {
    observeSessionRuntime(createdRuntimeSession, {
      state: RUNTIME_IDLE,
      source: wasDormant ? 'session-resumed' : 'session-created',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Date.now(),
    });
  }
  if (sessionSplit?.handlesCreated(session.id)) {
    scheduleSessionListRender();
    return;
  }
  if (session.purpose === 'xresearch-research') {
    scheduleSessionListRender();
    window.dispatchEvent(new CustomEvent('xresearch-session-created', { detail: session }));
    return;
  }
  if (session.purpose === 'hub-assistant') {
    scheduleSessionListRender();
    return;
  }
  if (session.purpose === 'company-assistant' || session.purpose === 'company-ai') {
    if (wasDormant && activeSessionId === session.id && !document.body.classList.contains('team-page-open')) await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    scheduleSessionListRender();
    return;
  }
  if (session.purpose === 'wireless-proposal') {
    if (wasDormant && activeSessionId === session.id) await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    scheduleSessionListRender();
    return;
  }
  // 手机拍图在后台创建或唤醒；只在用户已经选中它时切入，保留其他会话的输入。
  if (session.purpose === 'hub-photo-assistant') {
    if (wasDormant && activeSessionId === session.id) {
      await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    }
    scheduleSessionListRender();
    return;
  }
  // Delegated work must not replace the conversation or the draft currently
  // being written in the assistant. Users open the target explicitly.
  if (assistantPanel.isOpen()) {
    scheduleSessionListRender();
    void assistantPanel.refresh();
    return;
  }
  if (session.purpose === 'memory-dream' && !wasDormant) {
    scheduleSessionListRender();
    void savePreviewState({ nonBlocking: true });
    return;
  }
  // Meeting room no longer mounts embedded xterms. Keep only the lightweight
  // session metadata here; an xterm is created and hydrated on explicit shell
  // selection, otherwise dozens of invisible 10k-line buffers accumulate.
  if (session.meetingId) {
    // A member explicitly opened while dormant needs its standalone surface
    // mounted after resume. Background group wakes must never steal selection.
    if (wasDormant && activeSessionId === session.id) {
      await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    }
    scheduleSessionListRender();
    return;
  }
  // 后台拉起（组队成员新建、Hub 投递消息时唤醒、自动重启等）不是用户点的、用户也没在看它：
  // 审查 #3：从卡片点开的唤醒（wakeSurface 登记过），唤醒期间用户已切到别处时，完成后不把人拉回来（其他入口的唤醒行为不变）。
  if (pendingResume && wakeSurface.stateOf(session.id) && activeSessionId !== session.id && !!existing) {
    wakeSurface.settle(session.id, 'ok');
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  if (!pendingResume && activeSessionId !== session.id && (session.openInBackground === true || !!existing)) {
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  // 普通会话的唤醒流程会直接把终端展示给用户，此刻才算真正“已读”。群聊成员
  // 的后台/工作流唤醒会在上面的 meeting 分支返回，因此仍保留休眠前的未读标记。
  const activatedSession = sessions.get(session.id);
  if (activatedSession) clearSessionAttention(activatedSession, { clearUnread: true });
  void savePreviewState({ nonBlocking: true });
  clearPreviewUI();
  activeSessionId = session.id;
  activeMeetingId = null;
  completionNotificationToggle.refreshTarget();
  const mrp = document.getElementById('meeting-room-panel');
  if (mrp) mrp.style.display = 'none';
  // 2026-09-02：session-created 会直接亮出终端面板，但此前只隐藏了群聊面板。
  // 主区是 flex 容器，学习面板若还开着就会和终端并排各占一半。
  if (window.__studyHide) window.__studyHide();
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__squadLinkHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__rulesHide?.(); // 2026-10-12 规则面板互斥
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
    window.__profileHide?.(); window.__timerHide?.();
  if (terminalPanelEl) terminalPanelEl.style.display = '';
  ipcRenderer.send('focus-session', { sessionId: session.id });
  paintSidebarActiveTarget({ sessionId: session.id });
  // A league shortcut may have requested card/PTY before this asynchronous
  // event arrived. Honor that last explicit intent; otherwise a late create
  // event makes the card button intermittently bounce back to PTY.
  const requestedView = _xresearchRequestedSessionViews.get(session.id);
  if (requestedView) _xresearchRequestedSessionViews.delete(session.id);
  // New sessions and resumed sessions share the same card-first default.
  // Backstage remains an explicit action during the current viewing period.
  applyViewMode(
    requestedView || selectionViewModeForSession(session.id, session),
    { remember: false, skipPreviousCardCapture: true },
  );
  // 唤醒即可打字（实测 10 次里 1 次、Antigravity 5 次里 1 次：唤醒完成瞬间输入框重建，正在打的字与回车落在旧输入框上没发出）：
  // 重建前把旧输入框的字存成草稿、记住焦点；重建后焦点和光标回到新输入框，接着打、回车照常发出。
  const oldWakeBox = wasDormant
    ? [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === session.id)?.querySelector('.floating-input-box') : null;
  const wakeBoxFocused = !!oldWakeBox && document.activeElement === oldWakeBox;
  if (oldWakeBox) saveFloatingInputDraft(session.id, oldWakeBox);
  showTerminal(session.id, {
    forceScrollBottom: !!(pendingResume && pendingResume.forceScrollBottom),
    // 唤醒即可读：唤醒期间已在卡片上排队的气泡，换成活会话重载历史时原样保留。
    keepOptimistic: wasDormant,
  });
  if (wakeBoxFocused) {
    const box = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === session.id)?.querySelector('.floating-input-box');
    if (box && box !== oldWakeBox) { box.focus(); placeCaretAtContenteditableEnd(box); }
  }
  // 新建会话（用户在启动中心点的，后台拉起的上面已返回）：卡片一出来光标就进输入框，直接打字；连接中发的话进待发箱排队（2026-12-03 #222）。
  else if (!wasDormant && !existing && currentView === 'card') focusSessionComposer(session.id);
  if (wasDormant) wakeSurface.settle(session.id, 'ok');
  scheduleSessionListRender();
  await restorePreviewForContext(`session:${session.id}`);
});

// Spec 3 · W12：transcript-tap session-bound 触发的 IPC，内存 sessions Map 同步
// codex/gemini 的 resume meta（之前只落盘 lastPersistedSessions，renderer 内存
// 拿不到 → reboot 才生效）。Claude/claude-resume 不走这条（ccSessionId 走 hook-event）。
ipcRenderer.on('session-meta-updated', (_e, ev) => {
  if (!ev || !ev.hubSessionId) return;
  const s = sessions.get(ev.hubSessionId);
  if (!s) return;
  if (ev.ccSessionId) s.ccSessionId = ev.ccSessionId;
  if (ev.transcriptPath) s.transcriptPath = ev.transcriptPath;
  if (ev.codexSid) s.codexSid = ev.codexSid;
  if (ev.codexSessionsRoot) s.codexSessionsRoot = ev.codexSessionsRoot;
  if (ev.codexAllowMtimeFallback) s.codexAllowMtimeFallback = true;
  if (ev.geminiChatId) s.geminiChatId = ev.geminiChatId;
  if (ev.geminiProjectHash) s.geminiProjectHash = ev.geminiProjectHash;
  if (ev.geminiProjectRoot) s.geminiProjectRoot = ev.geminiProjectRoot;
  if (ev.kimiSid) s.kimiSid = ev.kimiSid;
  if (ev.kimiSessionDir) s.kimiSessionDir = ev.kimiSessionDir;
  // 归档会搬运整个 workspace：dormant 条目的 cwd 也要跟着走，否则唤醒时指向已不存在的目录。
  if (ev.cwd) s.cwd = ev.cwd;
  const collapsed = (ev.ccSessionId || ev.codexSid || ev.geminiChatId || ev.kimiSid)
    ? collapseDormantNativeDuplicates(sessions)
    : [];
  if (ev.ccSessionId || ev.transcriptPath || ev.codexSid || ev.codexSessionsRoot || ev.codexAllowMtimeFallback || ev.geminiChatId || ev.geminiProjectHash || ev.geminiProjectRoot || ev.kimiSid || ev.kimiSessionDir || ev.cwd) {
    schedulePersist();
  }
  if (collapsed.length) scheduleSessionListRender();
  if (ev.hubSessionId === activeSessionId && currentView === 'card' && typeof loadSessionHistoryToOverlay === 'function') {
    loadSessionHistoryToOverlay(ev.hubSessionId).catch(err => {
      console.warn('[session-meta-updated] card reload failed:', err);
    });
  }
});

// Spec 3 · W13：清理 _cardReloadState 的 session 条目，防 Map 长期累积。
// session-closed 触发，确保即使 inProgress 异常残留也不影响新生命周期同 sessionId 的 session。
ipcRenderer.on('session-suspended', (_e, { sessionId, session }) => {
  if (codexAccountUi.preserveCodexAccountRestart(sessions.get(sessionId), session)) {
    // Account restart retains terminal/composer/card objects and their focus.
    clearRuntimeTruthExpiryTimer(sessionId);
    clearTerminalActivitySession(sessionId);
    scheduleFloatingBarState();
    scheduleSessionListRender();
    return;
  }
  if (claudeAccountUi.preserveClaudeAccountRestart(sessions.get(sessionId), session)) {
    // Claude 换号重开（2026-11-30）：卡片、输入框、草稿、焦点都留着；重开没回来就按普通休眠收尾。
    clearRuntimeTruthExpiryTimer(sessionId);
    clearTerminalActivitySession(sessionId);
    scheduleFloatingBarState();
    scheduleSessionListRender();
    setTimeout(() => {
      const local = sessions.get(sessionId);
      if (!claudeAccountUi.expireClaudeAccountRestart(local)) return;
      ipcRenderer.emit('session-suspended', {}, { sessionId, session: { ...local, suspendReason: 'account-switch-timeout' } });
    }, claudeAccountUi.RESTART_FALLBACK_MS + 50);
    return;
  }
  // 换号中会话被普通休眠（用户关闭等，不是换号重开）：等待中的消息不发，原文回草稿（Codex 复核 P1）。
  claudeAccountUi.failClaudeSwitchWaiters(sessions.get(sessionId));
  const booting = nativeSessionBootstrap.remove(sessionId);
  // An explicit suspension can also overtake the initial list. Keep its
  // historical entry while preventing that list from reviving a live writer.
  if (booting && session && !sessions.has(sessionId)) {
    sessions.set(sessionId, { ...session, id: sessionId, status: 'dormant' });
  }
  sessionSplit?.closed(sessionId);
  const local = sessions.get(sessionId);
  if (!local) return;
  if (window._cardLoadSeqBySid) window._cardLoadSeqBySid.delete(sessionId);
  clearCardLiveRefreshState(sessionId);
  if (window._codexHistoryRetryState && window._codexHistoryRetryState.has(sessionId)) {
    const state = window._codexHistoryRetryState.get(sessionId);
    if (state && state.timer) { try { clearTimeout(state.timer); } catch {} }
    window._codexHistoryRetryState.delete(sessionId);
  }
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  if (_turnCompleteBackfillTimers.has(sessionId)) {
    try { clearTimeout(_turnCompleteBackfillTimers.get(sessionId)); } catch {}
    _turnCompleteBackfillTimers.delete(sessionId);
  }
  if (typeof _w16RemoveTimers !== 'undefined' && _w16RemoveTimers.has(sessionId)) {
    try { clearTimeout(_w16RemoveTimers.get(sessionId)); } catch {}
    _w16RemoveTimers.delete(sessionId);
  }
  if (typeof _groupChatWorkingExpiryTimers !== 'undefined' && _groupChatWorkingExpiryTimers.has(sessionId)) {
    try { clearTimeout(_groupChatWorkingExpiryTimers.get(sessionId)); } catch {}
    _groupChatWorkingExpiryTimers.delete(sessionId);
  }
  if (_cardHistoryHydratedSid === sessionId) _cardHistoryHydratedSid = null;

  const pinned = !!local.pinned;
  const bottomed = !!local.bottomed && !pinned;
  const unreadCount = local.unreadCount;
  Object.assign(local, session || {}, {
    id: sessionId,
    status: 'dormant',
    pinned,
    bottomed,
    unreadCount,
    _agentWorking: false,
    gcWorking: false,
  });
  observeSessionRuntime(local, {
    state: RUNTIME_DORMANT,
    source: 'session-suspended',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: Date.now(),
  }, { mirrorLegacy: false });
  clearRuntimeTruthExpiryTimer(sessionId);
  clearTerminalActivitySession(sessionId);
  disposeCachedTerminal(sessionId);
  nativeDraftControllers.delete(sessionId);
  if (activeSessionId === sessionId) {
    activeSessionId = null;
    if (fileManagerPanel) fileManagerPanel.close();
    completionNotificationToggle.refreshTarget();
    cardMultiSelectController.setVisible(false);
    preserveAndClearTerminalPanel();
    terminalPanelEl.appendChild(emptyStateEl);
    emptyStateEl.style.display = '';
    terminalPanelEl.classList.add('home-active');
  }
  renderSessionList();
  schedulePersist();
  window.dispatchEvent(new CustomEvent('hub-session-suspended', { detail: { sessionId, session: local } }));
});

// CLI 进程自己死了（不是用户删 / 重启 / 工作区迁移）。
//
// 2026-09-07 评审实测：结束 PTY 后会话和输入框一起消失，界面凭空回到空状态，
// 用户既看不到“它断了”，也没有任何重连入口。这里不删记录，而是把它落成
// “可唤醒”：
//   - 为什么是 dormant 而不是 error：重启那条接口要求主进程那边还留着会话记录，
//     而 PTY 退出时它已经被删了——只有休眠唤醒那条路只依赖渲染层自己保存的元数据，
//     能真的把会话拉回来。标成 error 会得到一个按了没反应的“重连”按钮。
//   - _processLost 单独记一笔“进程是怎么没的”，好让输入框说“CLI 进程退出码 1”
//     而不是笼统的“会话已休眠”。
// 不可恢复的 CLI（如宙主 shell）没有可唤醒的东西，仍走原来的删除路径。
function describePtyExit(exitInfo) {
  // 主进程给了人话原因（如 Antigravity 终端启动后一直 0 输出、重开仍失败），直接念它。
  if (exitInfo && typeof exitInfo.message === 'string' && exitInfo.message.trim()) return exitInfo.message.trim();
  const signal = exitInfo && exitInfo.signal ? String(exitInfo.signal).trim() : '';
  if (signal) return `CLI 进程被信号 ${signal} 结束`;
  const code = Number(exitInfo && exitInfo.exitCode);
  if (Number.isFinite(code)) return `CLI 进程退出码 ${code}`;
  return 'CLI 进程已退出';
}

function markSessionProcessLost(sessionId, exitInfo) {
  const session = sessions.get(sessionId);
  if (!session) return false;
  const reason = describePtyExit(exitInfo);
  const now = Date.now();
  session.status = 'dormant';
  session._processLost = { reason, at: now };
  session.lastError = reason;
  session._agentWorking = null;
  session._runSource = null;
  session.runStartedAt = null;
  session.cardWorkingSince = null;
  session.gcWorking = false;
  session._resumePending = false;
  clearSessionAttention(session);
  observeSessionRuntime(session, {
    state: RUNTIME_DORMANT,
    source: 'pty-exit-unrequested',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: now,
    evidence: reason,
  }, { mirrorLegacy: false });
  clearRuntimeTruthExpiryTimer(sessionId);
  clearTerminalActivitySession(sessionId);
  // 草稿存着（重连后还在输入框里），终端缓存也存着（最后一屏就是现场）。
  if (activeSessionId === sessionId && typeof updateFloatingBarState === 'function') {
    updateFloatingBarState();
  }
  scheduleSessionListRender();
  schedulePersist();
  return true;
}

ipcRenderer.on('session-closed', (_e, { sessionId, exitInfo, requested }) => {
  const closing = sessions.get(sessionId);
  // 只管普通会话：群聊成员会话的生命周期由会议室自己管，把它们一并留下
  // 会改变群聊的行为，而那是本卡完全无关的地盘。
  const keepRecoverable = !requested && closing && !closing.meetingId
    && closing.status !== 'dormant' && supportsRecoverableSession(closing);
  // 换号中会话没了：等待中的消息不再发出（Codex 审查 P1）。进程自己退出、会话留作可唤醒时，原文放回输入框（Claude 补审 P2 B-2）。
  if (keepRecoverable) claudeAccountUi.failClaudeSwitchWaiters(closing);
  else claudeAccountUi.cancelClaudeSwitchWaiters(closing);
  nativeSessionBootstrap.remove(sessionId);
  sessionSplit?.closed(sessionId);
  cardHistoryViews.drop(sessionId);
  floatingPromptDeliveries.delete(sessionId);
  if (keepRecoverable) {
    markSessionProcessLost(sessionId, exitInfo);
    return;
  }
  dropPreviewContext(`session:${sessionId}`);
  const wasXresearchResearch = !!(closing && closing.purpose === 'xresearch-research');
  if (window._cardLoadSeqBySid) window._cardLoadSeqBySid.delete(sessionId);
  clearCardLiveRefreshState(sessionId);
  if (window._codexHistoryRetryState && window._codexHistoryRetryState.has(sessionId)) {
    const st = window._codexHistoryRetryState.get(sessionId);
    if (st && st.timer) { try { clearTimeout(st.timer); } catch {} }
    window._codexHistoryRetryState.delete(sessionId);
  }
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  clearFloatingInputDraft(sessionId);
  nativeDraftControllers.delete(sessionId);
  if (_cardHistoryHydratedSid === sessionId) _cardHistoryHydratedSid = null;
  if (_turnCompleteBackfillTimers.has(sessionId)) {
    try { clearTimeout(_turnCompleteBackfillTimers.get(sessionId)); } catch {}
    _turnCompleteBackfillTimers.delete(sessionId);
  }
  // 多方审查 P1 (Claude 共识)：W16 _w16RemoveTimers 也要在 session-closed 时清理，
  // 否则 1.5s 后 timer 触发时 sessions.get(sessionId) === undefined → 走 .remove() 分支，
  // 加上未做 dataset 过滤前会误删别 session 的 indicator。即使加了 dataset 过滤，timer
  // 残留也是 leak。一起清。
  if (typeof _w16RemoveTimers !== 'undefined' && _w16RemoveTimers.has(sessionId)) {
    try { clearTimeout(_w16RemoveTimers.get(sessionId)); } catch {}
    _w16RemoveTimers.delete(sessionId);
  }
  sessions.delete(sessionId);
  forgetViewModeForSession(sessionId);
  clearRuntimeTruthExpiryTimer(sessionId);
  clearTerminalActivitySession(sessionId);
  disposeCachedTerminal(sessionId);
  if (activeSessionId === sessionId) {
    activeSessionId = null;
    if (fileManagerPanel) fileManagerPanel.close();
    completionNotificationToggle.refreshTarget();
    cardMultiSelectController.setVisible(false);
    preserveAndClearTerminalPanel();
    terminalPanelEl.appendChild(emptyStateEl);
    emptyStateEl.style.display = '';
    terminalPanelEl.classList.add('home-active');
  }
  renderSessionList();
  if (wasXresearchResearch) {
    window.dispatchEvent(new CustomEvent('xresearch-session-closed', { detail: { sessionId } }));
  }
});

// session-updated 每个运行中的会话每秒可能来好几条（原生快照、用量记账都走这条）。
// 只有侧栏看得见的字段变了才重绘，只有要落盘的字段变了才保存；上下文这类遥测走 30 秒慢保存（2026-11-25）。
// 判断与排期都在 sessionUpdateGate（renderer/surface-change-gate.js）；下面处理体里的 return 都会经过 finally。
ipcRenderer.on('session-updated', (_e, { session }) => {
  const updateGate = sessionUpdateGate.begin(session && sessions.get(session.id));
  try {
  nativeSessionBootstrap.record(session);
  if (!sessions.has(session.id)) return;
  const local = sessions.get(session.id);
  if (session.runtimeBackend === 'claude-stream-json') {
    const old = local.nativeRuntime;
    const next = session.nativeRuntime;
    if (old && next && (next.epoch < old.epoch || (next.epoch === old.epoch && next.revision < old.revision))) return;
    // Read acknowledgement belongs to this window. Main runtime/usage snapshots
    // still carry their initial unreadCount and must not erase a received reply.
    const unreadCount = local.unreadCount;
    const contextChanged = local.contextUsed !== session.contextUsed || local.contextEffectiveMax !== session.contextEffectiveMax;
    Object.assign(local, session, { unreadCount });
    if (contextChanged && Number.isFinite(session.contextUsed)) requestCardIncrementalRefresh(local.id, { reason: 'context-meter', force: true });
    // 结构化分支在下面提前 return，换号结局要在这里结算（Codex 复核 P1：否则出口核对失败时等待中的消息要等满 90 s）。
    if (local._claudeAccountRestart && ['manual-failed', 'attention'].includes(local.claudeSwitchStatus?.status)) {
      claudeAccountUi.expireClaudeAccountRestart(local, { fallbackMs: 0 });
    }
    claudeAccountUi.settleClaudeSwitchWaiters(local);
    if (old?.cancellation?.status !== next?.cancellation?.status) window.MeetingRoom?.refreshNativeCancellation?.(local.id);
    if (typeof restoreStopReturnedText === 'function') restoreStopReturnedText(local.id, old, next);
    // 卡片实况（u-02）：批准请求出现/结束、阶段变化不一定伴随新的输出事件，也要让当前卡片重画一次。
    const liveCard = require('./turn-live-status');
    if (liveCard.runtimeLiveSignature(old) !== liveCard.runtimeLiveSignature(next)) {
      requestCardIncrementalRefresh(local.id, { reason: 'native-runtime', force: true });
    }
    // 当前会话在等这个会话的回执：它的状态变了（开工 / 交卷 / 在干什么），刷新当前卡片的等待名单（签名没变不重画）。
    if (activeSessionId && activeSessionId !== local.id && require('./session-waits.js').isWaitingOn(sessions.get(activeSessionId), local.id)) refreshActiveWaitCard();
    if (session.nativeMigrationDraft && local._importedNativeDraft !== session.nativeMigrationDraft) {
      local._importedNativeDraft = session.nativeMigrationDraft;
      const input = [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === local.id)?.querySelector('.floating-input-box');
      if (!floatingInputDrafts.has(local.id) && (!input || !readContenteditablePlainText(input))) {
        floatingInputDrafts.set(local.id, session.nativeMigrationDraft);
        if (input) { input.textContent = session.nativeMigrationDraft; saveFloatingInputDraft(local.id, input); }
        else {
          try { localStorage.setItem('hub.claude-native.draft.v1:' + local.id, session.nativeMigrationDraft); }
          catch (error) { showToast('迁移草稿保存失败：' + error.message, 'error'); }
        }
      }
    }
    local.needsUserInput = next?.state === 'waiting';
    local.gcWorking = false;
    _updateStreamingIndicator(local.id);
    scheduleFloatingBarState();
    window.dispatchEvent(new CustomEvent('xresearch-session-updated', { detail: local }));
    return;
  }
  if (isNativeSession(local) && session.nativeRuntime) {
    const oldNativeRuntime = local.nativeRuntime;
    const cancellationStatus = oldNativeRuntime?.cancellation?.status;
    if (!acceptNativeSnapshot(local, session)) return;
    if (cancellationStatus !== local.nativeRuntime?.cancellation?.status) {
      window.MeetingRoom?.refreshNativeCancellation?.(local.id);
    }
    if (typeof restoreStopReturnedText === 'function') restoreStopReturnedText(local.id, oldNativeRuntime, local.nativeRuntime);
    if (local.runtimeBackend === 'agy-acp') {
      const liveCard = require('./turn-live-status');
      if (liveCard.runtimeLiveSignature(oldNativeRuntime) !== liveCard.runtimeLiveSignature(local.nativeRuntime)) {
        requestCardIncrementalRefresh(local.id, { reason: 'native-runtime', force: true });
      }
    }
    if (session.nativeMigrationDraft && local._importedNativeDraft!==session.nativeMigrationDraft) {
      local._importedNativeDraft=session.nativeMigrationDraft;
      const input=[...document.querySelectorAll('.floating-input-bar')].find(bar=>bar.dataset.sessionId===local.id)?.querySelector('.floating-input-box');
      if(!floatingInputDrafts.has(local.id) && (!input || !readContenteditablePlainText(input))) {
        floatingInputDrafts.set(local.id,session.nativeMigrationDraft);
        if(input){input.textContent=session.nativeMigrationDraft;saveFloatingInputDraft(local.id,input);}
        else {try{localStorage.setItem('codex-native-draft:'+local.id,session.nativeMigrationDraft);}catch(error){console.warn('[codex-draft] migration save failed:',error.message);}}
      }
    }
    clearRuntimeTruthExpiryTimer(local.id);
    clearPtyRunningAnimationCandidate(local);
    _updateStreamingIndicator(local.id);
    scheduleFloatingBarState();
    // 审查 P2-2：Codex / Antigravity 成员跑起来或停下，也刷新负责人卡片的等待名单（等回执 ↔ 待验收）。
    if (activeSessionId && activeSessionId !== local.id && require('./session-waits.js').isWaitingOn(sessions.get(activeSessionId), local.id)) refreshActiveWaitCard();
  }
  if (local.purpose === 'xresearch-research' || session.purpose === 'xresearch-research') {
    Object.assign(local, session);
    window.dispatchEvent(new CustomEvent('xresearch-session-updated', { detail: local }));
    return;
  }
  if (session.channelPrimary) {
    for (const key of ['channel', 'channelPrimary', 'channelManual', 'agentRuntime', 'runtimeBackend', 'nativeRuntime']) {
      if (Object.hasOwn(session, key)) local[key] = session[key];
    }
  }
  if (session.aiTerminalOnly) local.aiTerminalOnly = true;
  // Antigravity 权限档（询问 / 计划 / 全自动）以主进程为准跟到本地，自动存盘才带得上；丢了会在终端重拉时静默回全自动（P0-4）。
  if (typeof session.agyPermissionMode === 'string' && session.agyPermissionMode) local.agyPermissionMode = session.agyPermissionMode;
  // Merge server updates but keep local preview/status (managed by renderer)
  if (session.meetingId) local.meetingId = session.meetingId;
  if (!local.userRenamed && session.title) local.title = session.title;
  if (session.ccSessionId) local.ccSessionId = session.ccSessionId;
  if (session.transcriptPath) local.transcriptPath = session.transcriptPath;
  if (session.codexSid) local.codexSid = session.codexSid;
  if (session.acpSid) local.acpSid = session.acpSid;
  if (session.geminiChatId) local.geminiChatId = session.geminiChatId;
  if (session.geminiProjectHash) local.geminiProjectHash = session.geminiProjectHash;
  if (session.acpProfileId) local.acpProfileId = session.acpProfileId;
  if (session.acpCapabilities) local.acpCapabilities = session.acpCapabilities;
  if (session.acpConfigOptions) local.acpConfigOptions = session.acpConfigOptions;
  if (Object.hasOwn(session,'cliRuntime')) local.cliRuntime = session.cliRuntime;
  // 终端型 ACP 会话（千问 / GLM CLI）的卡片提示也以主进程为准，重启后不留旧进程的退出提示。
  if (Object.hasOwn(session,'nativeActionError')) local.nativeActionError = session.nativeActionError;
  // Antigravity 终端启动进度（第二轮 B）：状态行每秒自己走字，这里只换步骤。
  if (Object.hasOwn(session,'launchProgress')) { local.launchProgress = session.launchProgress; scheduleFloatingBarState(); }
  if (Object.hasOwn(session,'claudeSwitchStatus')) { local.claudeSwitchStatus = session.claudeSwitchStatus; claudeAccountUi.settleClaudeSwitchWaiters(local); }
  // Antigravity 出错自愈的状态（换号续跑、重试、全号耗尽）：主进程为准，状态行立刻重画。
  if (Object.hasOwn(session,'agyRecovery')) { local.agyRecovery = session.agyRecovery; scheduleFloatingBarState(); }
  if (session.codexSessionsRoot) local.codexSessionsRoot = session.codexSessionsRoot;
  if (session.codexAllowMtimeFallback) local.codexAllowMtimeFallback = true;
  const codexAccountChanged = codexAccountUi.applyCodexAccountMeta(local, session);
  let antigravityAccountChanged = false;
  for (const key of ['antigravityProfile', 'antigravityProfileLabel', 'antigravityProfileHome']) {
    if (Object.hasOwn(session, key) && local[key] !== session[key]) {
      local[key] = session[key]; antigravityAccountChanged = true;
    }
  }
  if (antigravityAccountChanged) schedulePersist();
  if (['manual-failed', 'attention'].includes(session.codexSwitchStatus?.status)) {
    local._codexAccountRestart = false;
    if (session.status === 'dormant') local.status = 'dormant';
  }
  // Claude 换号失败（审查 P1-2）：结束「重开中」，放行等待中的发送，按主进程的状态落位。
  if (local._claudeAccountRestart && ['manual-failed', 'attention'].includes(session.claudeSwitchStatus?.status)) {
    claudeAccountUi.expireClaudeAccountRestart(local, { fallbackMs: 0 });
    if (session.status === 'dormant') local.status = 'dormant';
  }
  if (codexAccountChanged) schedulePersist();
  const claudeAccountMeta = claudeSessionAccountMeta(session);
  const claudeAccountChanged = Object.entries(claudeAccountMeta).some(([key, value]) => local[key] !== value);
  Object.assign(local, claudeAccountMeta);
  if (claudeAccountChanged) schedulePersist();

  if (session.mcpProfile) local.mcpProfile = session.mcpProfile;
  if (typeof session.fastMode === 'boolean') local.fastMode = session.fastMode;
  if (session.codexSpeedTier) local.codexSpeedTier = session.codexSpeedTier;
  if (session.kimiSid) local.kimiSid = session.kimiSid;
  if (session.kimiSessionDir) local.kimiSessionDir = session.kimiSessionDir;
  if (session.effort) local.effort = session.effort;
  if (session.sessionUsage) local.sessionUsage = session.sessionUsage;
  if (session.backgroundJobs) local.backgroundJobs = session.backgroundJobs;
  // CodeAgent：回答里的真实模型与当初请求的模型（core/codeagent-models.js）。
  if (session.codeagentActualModel) local.codeagentActualModel = session.codeagentActualModel;
  if (session.codeagentRequestedModel) local.codeagentRequestedModel = session.codeagentRequestedModel;
  if (session.codeagentLaunchModel) local.codeagentLaunchModel = session.codeagentLaunchModel;
  if (typeof session.codeagentModelPick === 'boolean') local.codeagentModelPick = session.codeagentModelPick;
  if (session.codeagentForkSourceSessionId) local.codeagentForkSourceSessionId = session.codeagentForkSourceSessionId;
  if (session.codeagentPoolAccount) { local.codeagentPoolAccount = session.codeagentPoolAccount; local.codeagentPoolLabel = session.codeagentPoolLabel || ''; }
  let persistModel = false;
  if (session.currentModel && session.currentModel.id) {
    const previousModelId = local.currentModel && local.currentModel.id;
    local.currentModel = { ...session.currentModel };
    persistModel = previousModelId !== local.currentModel.id;
  }
  if (session.userRenamed) local.userRenamed = true;
  if (session.autoTitleGenerated) local.autoTitleGenerated = true;
  if (session.branchSourceSessionId !== undefined) local.branchSourceSessionId = session.branchSourceSessionId;
  if (Number.isInteger(Number(session.branchIndex)) && Number(session.branchIndex) > 0) {
    local.branchIndex = Number(session.branchIndex);
  }
  if (typeof session.branchAutoTitlePending === 'boolean') {
    local.branchAutoTitlePending = session.branchAutoTitlePending;
  }
  if (typeof session.workspaceLabel === 'string') local.workspaceLabel = session.workspaceLabel;
  let contextChanged = false;
  if (typeof session.contextPct === 'number' && local.contextPct !== session.contextPct) { local.contextPct = session.contextPct; contextChanged = true; }
  if (typeof session.contextUsed === 'number' && local.contextUsed !== session.contextUsed) { local.contextUsed = session.contextUsed; contextChanged = true; }
  if (typeof session.contextMax === 'number' && local.contextMax !== session.contextMax) { local.contextMax = session.contextMax; contextChanged = true; }
  let persistRuntimeContext = false;
  if (typeof session.contextEffectiveMax === 'number'
      && local.contextEffectiveMax !== session.contextEffectiveMax) {
    local.contextEffectiveMax = session.contextEffectiveMax;
    persistRuntimeContext = true;
  }
  if (typeof session.contextEffectiveObservedAt === 'number'
      && local.contextEffectiveObservedAt !== session.contextEffectiveObservedAt) {
    local.contextEffectiveObservedAt = session.contextEffectiveObservedAt;
    persistRuntimeContext = true;
  }
  if (typeof session.lastCompletedAt === 'number'
      && session.lastCompletedAt >= (Number(local.lastCompletedAt) || 0)) {
    local.lastCompletedAt = session.lastCompletedAt;
  }
  if (typeof session.completionNotificationEnabled === 'boolean') {
    local.completionNotificationEnabled = session.completionNotificationEnabled;
  }
  if (session.id === activeSessionId) {
    // Auto-title and external rename updates already refresh the sidebar, but
    // the active terminal header used to keep the placeholder (for example
    // "Codex 1") until the user switched away and back. Keep both views on the
    // same authoritative session title without disturbing an in-progress
    // inline rename (the span is absent while its input is mounted).
    const activeTitle = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-title');
    if (activeTitle && activeTitle.textContent !== local.title) activeTitle.textContent = local.title;
    // 工作区标签也是 main 会在首轮之后改写的字段（临时区的名字换成正式项目名）。
    // T2 之前它长在 metrics 的目录 chip 上，靠下面那行 updateActiveMetricsRow 顺带
    // 刷新；搬进面包屑之后就得自己刷，否则用户会一直看着首轮之前那个旧名字。
    updateActiveCrumbWorkspace();
    updateActiveMetricsRow();
    if (persistModel) updateActiveModelChip();
    if (persistRuntimeContext || contextChanged) scheduleFloatingBarState();
    completionNotificationToggle.refreshTarget();
  }
  if (persistRuntimeContext || persistModel) schedulePersist();
  if (claudeAccountChanged || Object.hasOwn(session, 'claudeSwitchStatus')) {
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintClaudeAccount?.();
    }
    scheduleFloatingBarState();
  }
  if (codexAccountChanged) {
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintCodexAccount?.();
    }
    scheduleFloatingBarState();
  }
  if (antigravityAccountChanged) {
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintAntigravityAccount?.();
    }
    scheduleFloatingBarState();
  }
  } finally {
    updateGate.finish();
    if (session && session.channelPrimary === 'structured' && sessions.has(session.id)) syncChannelTerminalStdin(session.id);
  }
});

// --- Session persistence (dormant restore) ---
// Provider-native AI sessions persist across app restarts; PowerShell remains
// ephemeral. Dormant cards have no PTY and wake through the shared exact-resume
// contract (`ccSessionId`, `codexSid`, `geminiChatId` or `kimiSid`).
// The payload is every kept session (1400+ in real use, ~2.8 MB structured
// clone) and Main deep-compares all of it on arrival. While agents stream,
// something changes every second, so send 400 ms after the first change and
// then at most every 2 s. The timer reads the live sessions Map when it fires,
// so the newest state always goes out; flush callers bypass the wait.
const PERSIST_DELAY_MS = 400;
// 2026-12-02 卡顿排查：3700 个会话时主进程每次比对 + 写 11.7 MB state.json 约 100 ms，2 秒一次占主进程约 5%；改 5 秒。
const PERSIST_MIN_INTERVAL_MS = 5000;
let persistDebounceTimer = null;
let lastPersistSentAt = 0;
const { createSessionProjectionCache } = require('../core/session-sidebar-state');
const cachePersistedSession = createSessionProjectionCache();
const cachePersistedMeeting = createSessionProjectionCache();
let previousPersistedSessions = null;
let previousPersistedMeetings = null;
// 增量保存（见 main/ipc/persistence-handlers.js）：persistBaseSeq 为 0 表示主进程还没有可拼接的底稿。
const PERSIST_FULL_EVERY = 30;
let persistSeq = 0, persistBaseSeq = 0, persistSinceFull = 0;
ipcRenderer.on('persist-sessions:resync', () => { persistBaseSeq = 0; previousPersistedSessions = null; previousPersistedMeetings = null; schedulePersist(); });
// 只有上下文这类遥测变了：30 秒内保存一次就够（崩溃时最多丢最近 30 秒的上下文读数；正常关 Hub 有收尾保存）。
const TELEMETRY_PERSIST_MS = 30000;
let telemetryPersistTimer = null;
function scheduleTelemetryPersist() {
  if (telemetryPersistTimer || persistDebounceTimer) return;
  telemetryPersistTimer = setTimeout(() => { telemetryPersistTimer = null; schedulePersist(); }, TELEMETRY_PERSIST_MS);
}
// 启动时休眠会话还没装进 sessions 之前不保存：那时的清单只有几个会话，主进程会把其余几千个判成已删、
// 删掉它们的会话文件并记「本进程删过」，之后 hub session send 叫不醒（2026-11-27）。
let persistReady = false;
function schedulePersist() {
  if (!persistReady) return;
  if (persistDebounceTimer) return;
  const delay = Math.max(PERSIST_DELAY_MS, lastPersistSentAt + PERSIST_MIN_INTERVAL_MS - Date.now());
  persistDebounceTimer = setTimeout(() => { persistDebounceTimer=null; persistWorkscene(); }, delay);
}
function persistWorkscene(flush = false, forceFull = false) {
    if (!persistReady) return flush ? Promise.resolve({ ok: false, skipped: 'not-ready' }) : undefined;
    if (flush && persistDebounceTimer) { clearTimeout(persistDebounceTimer);persistDebounceTimer=null; }
    if (telemetryPersistTimer) { clearTimeout(telemetryPersistTimer); telemetryPersistTimer = null; } // 这次保存已带上最新遥测
    lastPersistSentAt = Date.now();
    const list = [];
    for (const s of sessions.values()) {
      // 持久化白名单：AI 群聊会议 + 所有 AI kind（含 -resume 变体）。新增 AI 由 ai-kinds.js 单一真理源覆盖。
      if (!s.meetingId && !isAiKind(s.kind) && s.kind !== 'claude-resume' && !(typeof s.kind === 'string' && s.kind.endsWith('-resume'))) continue;
      const project = s => ({
        hubId: s.id,
        title: s.title,
        kind: s.kind,
        cwd: s.cwd || null,
        cwdFellBackFrom: s.cwdFellBackFrom || null,
        memoryLinkWarning: s.memoryLinkWarning || null,
        workspaceLabel: s.workspaceLabel || null,
        pinned: !!s.pinned,
        bottomed: !!s.bottomed && !s.pinned,
        ccSessionId: s.ccSessionId || null,
        ...(s.runtimeBackend === 'claude-stream-json' ? { nativeConfig: s.nativeConfig } : {}),
        transcriptPath: s.transcriptPath || null,
        meetingId: s.meetingId || null,
        lastMessageTime: s.lastMessageTime || Date.now(),
        lastOutputPreview: s.lastOutputPreview || '',
        unreadCount: s.unreadCount || 0,
        attentionState: s.attentionState || null,
        needsUserInput: !!s.needsUserInput,
        replyReady: !!s.replyReady,
        waitingReason: s.waitingReason || null,
        waitingText: s.waitingText || null,
        replyReadyText: s.replyReadyText || null,
        runStartedAt: typeof s.runStartedAt === 'number' ? s.runStartedAt : null,
        lastCompletedAt: typeof s.lastCompletedAt === 'number' ? s.lastCompletedAt : null,
        lastRunStartedAt: typeof s.lastRunStartedAt === 'number' ? s.lastRunStartedAt : null,
        lastRunDurationMs: typeof s.lastRunDurationMs === 'number' ? s.lastRunDurationMs : null,
        recentArtifacts: Array.isArray(s.recentArtifacts) ? s.recentArtifacts.slice(-8) : null,
        suspendedAt: s.suspendedAt || null,
        suspendReason: s.suspendReason || null,
        connectionIssue: s.connectionIssue && typeof s.connectionIssue === 'object'
          ? { ...s.connectionIssue }
          : null,
        _connectionIssueAck: s._connectionIssueAck && typeof s._connectionIssueAck === 'object'
          ? { ...s._connectionIssueAck }
          : null,
        currentModel: s.currentModel || null,
        ...(typeof s.codeagentModelPick === 'boolean' ? { codeagentModelPick: s.codeagentModelPick } : {}),
        ...(s.codeagentActualModel ? { codeagentActualModel: s.codeagentActualModel } : {}),
        ...(s.codeagentRequestedModel ? { codeagentRequestedModel: s.codeagentRequestedModel } : {}),
        ...(s.codeagentLaunchModel ? { codeagentLaunchModel: s.codeagentLaunchModel } : {}),
        ...(s.codeagentRouteModel ? { codeagentRouteModel: s.codeagentRouteModel } : {}),
        ...(s.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: s.codeagentForkSourceSessionId } : {}),
        ...(s.codeagentPoolAccount ? { codeagentPoolAccount: s.codeagentPoolAccount, codeagentPoolLabel: s.codeagentPoolLabel || '' } : {}),
        effort: s.effort || null,
        contextPct: typeof s.contextPct === 'number' ? s.contextPct : null,
        contextUsed: typeof s.contextUsed === 'number' ? s.contextUsed : null,
        sessionUsage: s.sessionUsage || null,
        contextMax: typeof s.contextMax === 'number' ? s.contextMax : null,
        contextEffectiveMax: typeof s.contextEffectiveMax === 'number' ? s.contextEffectiveMax : null,
        contextEffectiveObservedAt: typeof s.contextEffectiveObservedAt === 'number'
          ? s.contextEffectiveObservedAt
          : null,
        userRenamed: !!s.userRenamed,
        autoTitleGenerated: !!s.autoTitleGenerated,
        branchSourceSessionId: s.branchSourceSessionId || null,
        branchIndex: Number.isInteger(Number(s.branchIndex)) && Number(s.branchIndex) > 0
          ? Number(s.branchIndex)
          : null,
        branchAutoTitlePending: !!s.branchAutoTitlePending,
        // T10: include resume-meta in persist payload so main.js merge has the latest
        codexSid: s.codexSid || null,
        acpSid:s.acpSid || null,acpProfileId:s.acpProfileId || null,acpCapabilities:s.acpCapabilities || null,
        runtimeBackend: s.runtimeBackend || null,
        nativeRuntime: s.nativeRuntime || null,
        // PTY 会话的原生后端与快照是故意置空的；带上标记，落盘时才不会继承原生时代的旧值。
        agentRuntime: s.agentRuntime === 'pty' ? 'pty' : null,
        codexApprovalPolicy: s.codexApprovalPolicy || null,
        codexSandbox: s.codexSandbox || null,
        codexSessionsRoot: s.codexSessionsRoot || null,
        codexAllowMtimeFallback: !!s.codexAllowMtimeFallback,
        codexProfile: s.codexProfile || null,
        ...claudeSessionAccountMeta(s),
        codexProfileLabel: s.codexProfileLabel || null,
        codexAccountPinned: s.codexAccountPinned === true,
        codexAutoSwitch: s.codexAutoSwitch === true,
        codexAuthGeneration: s.codexAuthGeneration || 0,
        deepseekRoute: s.deepseekRoute || null,
        mcpProfile: s.mcpProfile || null,
        fastMode: typeof s.fastMode === 'boolean' ? s.fastMode : null,
        codexSpeedTier: s.codexSpeedTier || null,
        geminiChatId: s.geminiChatId || null,
        geminiProjectHash: s.geminiProjectHash || null,
        geminiProjectRoot: s.geminiProjectRoot || null,
        antigravityProfile: s.antigravityProfile || undefined,
        antigravityProfileLabel: s.antigravityProfileLabel || undefined,
        antigravityProfileHome: s.antigravityProfileHome || undefined,
        kimiSid: s.kimiSid || null,
        kimiSessionDir: s.kimiSessionDir || null,
        purpose: s.purpose || null,
        // 前台建会话时选的场景（core/hub-assistant 的 create_session 写进 meta.scene）：写盘要带上，否则重启后丢失。
        scene: s.scene || undefined,
        researchSessionId: s.researchSessionId || null,
        hiddenFromSidebar: !!s.hiddenFromSidebar,
        ...(s.aiTerminalOnly ? { aiTerminalOnly: true } : {}),
        ...(typeof s.agyPermissionMode === 'string' && s.agyPermissionMode ? { agyPermissionMode: s.agyPermissionMode } : {}),
        completionNotificationEnabled: s.completionNotificationEnabled === true,
      });
      // Keep the legacy Date.now() fallback live for records without an activity
      // timestamp; ordinary restored sessions reuse their persisted projection.
      list.push(s.lastMessageTime ? cachePersistedSession(s, project) : project(s));
    }
        //   slotSpecs/covenantText 全被剥掉 → 写残 state.json → 重启后 restoreMeeting fallback
    //   修：补全所有 createMeeting 写入 + setMeetingContext 维护的持久化字段。
    //   main.js persist-sessions handler 端加了 fallback 兜底，但渲染端先把字段补全是第一道防线。
    const meetingList = Object.values(meetings).map(m => cachePersistedMeeting(m, m => ({
      id: m.id, type: 'meeting', title: m.title, subSessions: m.subSessions,
      layout: m.layout, focusedSub: m.focusedSub, syncContext: m.syncContext,
      sendTarget: m.sendTarget, createdAt: m.createdAt, lastMessageTime: m.lastMessageTime,
      lastCompletedAt: typeof m.lastCompletedAt === 'number' ? m.lastCompletedAt : null,
      pinned: !!m.pinned, bottomed: !!m.bottomed && !m.pinned, lastScene: m.lastScene || null,
      scene: m.scene, mode: m.mode,
      ...require('../core/group-scene-hint').sceneHintFields(m.sceneHint),
      userRenamed: !!m.userRenamed,
      autoTitlePending: !!m.autoTitlePending,
      autoTitleGenerated: !!m.autoTitleGenerated,
      workspace: m.workspace || null,
      workspaceLabel: m.workspaceLabel || null,
      participants: Array.isArray(m.participants) ? m.participants : null,
      slotSpecs: Array.isArray(m.slotSpecs) ? m.slotSpecs : null,
      covenantText: m.covenantText || '',
      serialWorkflow: (m.serialWorkflow && typeof m.serialWorkflow === 'object') ? m.serialWorkflow : null,
      orchestration: (m.orchestration && typeof m.orchestration === 'object') ? m.orchestration : null,
      completionNotificationEnabled: m.completionNotificationEnabled === true,
    })));
    if (flush) { persistBaseSeq = 0; return ipcRenderer.invoke('persist-sessions:flush', list, meetingList); }
    if (previousPersistedSessions && meetingList.length === previousPersistedMeetings.length
        && meetingList.every((row, i) => row === previousPersistedMeetings[i])
        && list.length === previousPersistedSessions.length
        && list.every((row, i) => row === previousPersistedSessions[i])) return;
    const seq = ++persistSeq;
    const ids = list.map(row => row.hubId), meetingIds = meetingList.map(row => row.id);
    const canDelta = persistBaseSeq && !forceFull && previousPersistedSessions && previousPersistedMeetings
      && persistSinceFull < PERSIST_FULL_EVERY && new Set(ids).size === ids.length && new Set(meetingIds).size === meetingIds.length;
    if (canDelta) {
      const sentRows = new Set(previousPersistedSessions), sentMeetings = new Set(previousPersistedMeetings);
      ipcRenderer.send('persist-sessions:delta', { base: persistBaseSeq, seq, order: ids, meetingOrder: meetingIds,
        changed: list.filter(row => !sentRows.has(row)), changedMeetings: meetingList.filter(row => !sentMeetings.has(row)) });
      persistSinceFull++;
    } else {
      ipcRenderer.send('persist-sessions', list, meetingList, { seq });
      persistSinceFull = 0;
    }
    persistBaseSeq = seq;
    previousPersistedSessions = list;
    previousPersistedMeetings = meetingList;
}
// 暴露给 meeting-room.js 等 renderer 子模块：配置变更后可主动落 state.json
window.schedulePersist = schedulePersist;
// Hub shutdown: send the newest workscene immediately instead of waiting out
// the persist throttle, so the final save carries the last few seconds.
// The ack goes out after persist-sessions on the same channel order, so Main
// knows the workscene arrived before it runs the final save.
ipcRenderer.on('hub:flush-workscene', (_event, { requestId } = {}) => {
  if (persistDebounceTimer) { clearTimeout(persistDebounceTimer); persistDebounceTimer = null; }
  // 关 Hub 前的最后一次保存发整份：不依赖主进程手里的底稿，序号对不上也不会丢最后几秒。
  try { previousPersistedSessions = null; persistWorkscene(false, true); }
  finally { ipcRenderer.send('hub:flush-workscene:done', requestId); }
});

try { require('./boot-resume-gate').createBootResumeGate({ document, ipcRenderer }); } catch (error) { console.warn('[boot-resume-gate]', error?.message); }
const restartController = require('./hub-restart-controller').createHubRestartController({document,ipcRenderer,
  // 恢复后要核对的会话：「打开」直接切过去（与侧栏点开同一入口）。
  openSession:id => { if (id) void openSessionById(id).catch(err => showToast(err?.message || '打开会话失败', 'error')); },
  flush:async () => {
    await Promise.all([...nativeDraftControllers.values()].map(controller=>controller.flush()));
    await persistWorkscene(true);
  },
  getView:() => ({activeSessionId,meetingId:MeetingRoom.getActiveMeetingId?.() || null,
    waitingSessionIds:[...sessions.values()].filter(s=>getSessionRuntimeTruth(s).state===RUNTIME_WAITING).map(s=>s.id)}),
  restoreView:async view => {
    if (view.meetingId && meetings[view.meetingId]) {
      await MeetingRoom.openMeeting(view.meetingId,meetings[view.meetingId]);
    } else if (view.activeSessionId && sessions.has(view.activeSessionId) && sessions.get(view.activeSessionId).status !== 'dormant') await selectSession(view.activeSessionId);
  },
});

// Wake a dormant session: call main to spawn PTY with --resume, then wait for
// session-created which will replace the dormant entry.
// 唤醒即可读、可打字（2026-12-02）：休眠会话点开就画卡片历史（只读磁盘记录，不起进程）和输入框；
// session-created 到达后 showTerminal 原地换成活会话（keepOptimistic 保留排队气泡）。只在卡片视图做，终端视图偏好与只读会话照旧占位。
// 点开即聚焦（2026-12-03 #222）：把光标放进这个会话的输入框末尾。立刻放一次（点下就能打字），下一拍再补一次（防 xterm 挂载时把焦点拿回去）。
// 只在用户刚点开的这个会话上调用；用户正在别处可见的输入框里打字时不抢（例如弹窗、搜索框）。
function focusSessionComposer(id) {
  const apply = () => {
    if (activeSessionId !== id) return;
    const box = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === id)?.querySelector('.floating-input-box');
    if (!box || document.activeElement === box) return;
    const current = document.activeElement;
    const typingElsewhere = current && current !== document.body && current.isConnected && current.offsetParent !== null
      && !current.closest?.('.floating-input-bar') && (current.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(current.tagName));
    if (typingElsewhere) return;
    box.focus();
    placeCaretAtContenteditableEnd(box);
  };
  apply();
  setTimeout(apply, 0);
}

function showDormantWakeCard(id, { keepOptimistic = false, focus = true } = {}) {
  const session = sessions.get(id);
  if (!session || session.status !== 'dormant' || session.readOnly || session.kind === 'powershell') return false;
  if (selectionViewModeForSession(id, session) !== 'card') return false;
  try {
    applyViewMode('card', { remember: false, skipPreviousCardCapture: true });
    showTerminal(id, { focus, forceScrollBottom: true, keepOptimistic });
    wakeSurface.paint();
    if (focus) focusSessionComposer(id);
    return true;
  } catch (error) {
    console.warn('[wake-card] early card failed, falling back to placeholder:', error);
    return false;
  }
}

// 发起唤醒并把每一步写进状态行；失败时历史和输入框留着，状态行给「重试」（不再整屏换成报错）。
async function startDormantWake(id, opts = {}, { wakeCard = false } = {}) {
  wakeSurface.begin(id, 'starting');
  try {
    const resumed = await resumeDormantSession(id, opts);
    wakeSurface.settle(id, 'ok');
    return resumed;
  } catch (error) {
    console.warn('[resume-session] dormant wake failed:', error);
    wakeSurface.fail(id, error);
    const session = sessions.get(id);
    if (activeSessionId === id && !wakeCard && session) showDormantResumePlaceholder(session, error);
    if (!wakeCard) require('./ui-feedback').showHubErrorNotice(`会话恢复失败：${error && error.message ? error.message : String(error)}`, { key: 'session-resume-failed:' + id });
    throw error;
  }
}

// 状态行「重试」与发消息触发的唤醒：先做和点开同样的占用检查，再发起唤醒（审查 #4）；不闪整屏占位。
async function wakeDormantChecked(id) {
  if (_pendingDormantResumes.has(id)) return;
  wakeSurface.begin(id, 'checking');
  let opening;
  try { opening = await ipcRenderer.invoke('session:open-status', id); }
  catch (error) { opening = { available: false, message: error.message || String(error) }; }
  if (_pendingDormantResumes.has(id)) return;
  if (sessions.get(id)?.status !== 'dormant') { wakeSurface.settle(id, 'ok'); return; }
  if (!opening?.available) { wakeSurface.fail(id, new Error(opening?.message || '会话占用状态暂时无法确认')); return; }
  await startDormantWake(id, { forceScrollBottom: true }, { wakeCard: true }).catch(() => {});
}

// 输入框在唤醒期间（或唤醒失败后）发话：先等唤醒完成，再走原来的发送路径。没在唤醒就顺手发起一次。
// 返回 'ok' 继续发送；其他值表示没发出去（调用方撤气泡、放回原文）。
async function awaitDormantWakeForSend(sessionId, optimisticCard) {
  const session = sessions.get(sessionId);
  if (!session) return 'gone';
  if (session.status !== 'dormant' && !_pendingDormantResumes.has(sessionId)) return 'ok';
  let chip = null;
  if (optimisticCard?.querySelector) {
    chip = document.createElement('span');
    chip.className = 'turn-branch-chip channel-queued-chip wake-queued-chip';
    chip.textContent = '排队中 · 唤醒后自动发送';
    chip.title = '会话正在唤醒；这句话唤醒完成后按顺序自动发出，不会丢、不会重复发';
    (optimisticCard.querySelector('.turn-head') || optimisticCard).appendChild(chip);
  }
  if (!wakeSurface.isWaking(sessionId) && !_pendingDormantResumes.has(sessionId)) {
    wakeSurface.begin(sessionId, 'checking');
    void wakeDormantChecked(sessionId);
  }
  const outcome = await wakeSurface.waitAwake(sessionId);
  chip?.remove();
  const now = sessions.get(sessionId);
  if (!now) return 'gone';
  if (outcome === 'ok' && now.status === 'dormant') return 'failed';
  return outcome;
}

// 冷热分离（core/session-cold-store.js，2026-12-03 #133）：已休眠 14 天以上的会话不进 sessions，
// 侧栏重绘和每 5 秒存盘都不碰它们；搜索 /「已收起」里按轻量摘要列出，点开时向主进程要完整记录再载入。
let adoptPersistedSessionMeta = null; // 启动时赋值（见启动初始化）
const coldSessionIndex = new Map();   // hubId → 摘要
async function loadColdSessionIndex() {
  const list = await ipcRenderer.invoke('cold-sessions:list').catch(() => []);
  coldSessionIndex.clear();
  for (const row of Array.isArray(list) ? list : []) if (row?.hubId && !sessions.has(row.hubId)) coldSessionIndex.set(row.hubId, row);
}
async function ensureColdSessionLoaded(id) {
  if (!id || sessions.has(id)) return sessions.get(id) || null;
  if (!coldSessionIndex.has(id) || typeof adoptPersistedSessionMeta !== 'function') return null;
  const meta = await ipcRenderer.invoke('cold-sessions:get', id).catch(() => null);
  if (!meta) return null;
  if (!sessions.has(id)) adoptPersistedSessionMeta(meta);
  coldSessionIndex.delete(id);
  // 进了 sessions，下一次存盘清单就带上它，主进程据此解冻。
  schedulePersist();
  renderSessionList();
  return sessions.get(id) || null;
}
window.__coldSessions = { list: () => [...coldSessionIndex.values()], ensure: ensureColdSessionLoaded, has: id => coldSessionIndex.has(id) };

async function resumeDormantSession(hubId, opts = {}) {
  const existingPending = _pendingDormantResumes.get(hubId);
  if (existingPending) {
    if (opts.forceScrollBottom === true) existingPending.forceScrollBottom = true;
    return existingPending.promise || null;
  }
  const dormant = sessions.get(hubId);
  if (!dormant || dormant.status !== 'dormant') return dormant || null;
  const pendingResume = {
    forceScrollBottom: opts.forceScrollBottom === true,
    promise: null,
  };
  _pendingDormantResumes.set(hubId, pendingResume);
  dormant._resumePending = true;
  paintSidebarResumePending(hubId, true);
  scheduleSessionListRender();
  // Keep title / pinned / preview so UI stays stable through the resume.
  let resumed;
  try {
    // Dormant wake, workspace archive and right-click Restart share one exact
    // provider-native metadata contract.  This prevents Codex-only fields such
    // as profile / MCP policy / rollout root from disappearing on one path.
    pendingResume.promise = ipcRenderer.invoke('resume-session', buildSessionResumeMeta(dormant));
    resumed = await pendingResume.promise;
  } catch (error) {
    if (_pendingDormantResumes.get(hubId) === pendingResume) {
      _pendingDormantResumes.delete(hubId);
    }
    dormant._resumePending = false;
    paintSidebarResumePending(hubId, false);
    scheduleSessionListRender();
    throw error;
  }
  if (resumed && resumed.cwdFellBackFrom) {
    require('./ui-feedback').showHubNotice({ title: '原工作目录已不存在', key: 'cwd-fell-back:' + hubId, timeoutMs: 0, level: 'warning',
      text: `原目录：${resumed.cwdFellBackFrom}\n已回落到：${resumed.cwd}\n请先重定位或归档 workspace；不要在聚合根继续写文件。` });
  }
  // v0.13 · P0 #2: 不再反向清零 dormant 累积的 unread。睡前积压的对话用户还
  // 没看 → 应保留到真正进入终端；普通会话由 session-created 展示终端时清零，
  // 群聊成员的后台唤醒则等用户 selectSession 后再清零。
  const s = sessions.get(hubId);
  // ipcRenderer.invoke 的响应与 session-created 推送是两条消息；响应极快时
  // 推送未必已经更新本地 Map。先用返回值做幂等合并，防止紧邻的下一步
  // 仍把同一 hubId 当 dormant 再启动一次 PTY。
  if (s && resumed && s.status === 'dormant') {
    sessions.set(hubId, {
      ...s,
      ...resumed,
      status: 'idle',
      _resumePending: false,
      pinned: !!s.pinned,
      bottomed: !!s.bottomed && !s.pinned,
      unreadCount: s.unreadCount || 0,
      suspendedAt: null,
      suspendReason: null,
      ccSessionId: resumed.ccSessionId || s.ccSessionId,
      transcriptPath: resumed.transcriptPath || s.transcriptPath,
      lastOutputPreview: s.lastOutputPreview,
    });
  }
  if (s) scheduleSessionListRender();
  return resumed || null;
}
window.resumeDormantSession = resumeDormantSession;

function createSecondarySessionView(sessionId, panel, options = {}) {
  const session = sessions.get(sessionId);
  return require('./split-session-view').createSplitSessionView({
    document, window, sessionId, panel,
    rendererOptions: {
      navigator, CSS, marked, DOMPurify, formatAbsoluteTime, normalizeMarkdownPathBreaks, escapeHtml,
      copyText: (text, options) => clipboardController.copyText(text, options),
      wrapPathLinksInElement, getSessionContext: id => sessions.get(id),
      openAttachment: (target, opts) => openPathInHub(target, opts),
      readToolResult: reference => ipcRenderer.invoke(reference.source === 'claude-stream-json' ? 'claude-native:tool-result' : reference.source === 'claude-transcript-file' ? 'claude-transcript:tool-result' : reference.source === 'codex-app-server' ? 'codex-native:tool-result' : 'acp:tool-result', reference),
      readToolInput: reference => reference.source === 'claude-stream-json' ? ipcRenderer.invoke('claude-native:tool-input', reference) : null,
      renderMathInElement: window.renderMathInElement,
      notify: (message, level) => showPreviewNotice(message, level),
    },
    services: {
      ipc: ipcRenderer,
      session: () => sessions.get(sessionId),
      initialMode: () => options.groupMember ? 'card' : selectionViewModeForSession(sessionId, session),
      parse: payload => ipcRenderer.invoke('parse-session-transcript', payload),
      welcome: value => options.groupMember ? '<div class="split-empty"><strong>等待成员回复</strong><p>在下方群聊输入框提问，此处显示该成员的完整记录。</p></div>' : require('./session-welcome').renderSessionWelcome(value, escapeHtml),
      mountTerminal(host, pane) {
        const cached = getOrCreateTerminal(sessionId);
        const container = document.createElement('div'); container.className = 'terminal-container';
        host.prepend(container); container.append(cached.container); cached.container.style.display = 'block';
        if (!cached.opened) {
          cached.terminal.open(cached.container); cached.opened = true; installHiddenRenderGuard(cached.terminal); installSharedWidthCache(cached.terminal);
          setupImageHover(cached.terminal, cached.container);
          void hydrateTerminalFromSnapshot(sessionId, cached);
        }
        if (cached._floatingInput) { cached._floatingInput.dispose(); cached._floatingInput = null; }
        const input = session.readOnly || options.groupMember ? null : mountFloatingInput(sessionId, container, cached.terminal, pane);
        cached._floatingInput = input;
        const memberControls = options.groupMember ? createCodexNativeControls({ document, sessionId,
          invoke: (channel, payload) => ipcRenderer.invoke(channel, payload), openExternal: url => shell.openExternal(url) }) : null;
        const memberClaudeControls = options.groupMember ? require('./claude-native-controls').createClaudeNativeControls({ sessionId, ipcRenderer,
          onHistory: pane.history,
          onRestoreDraft: record => {
            if ((record.content || []).some(block => block.type !== 'text')) throw new Error('请从成员历史核对并恢复附件');
            const box = document.getElementById('mr-input-box');
            if (box.textContent.trim()) throw new Error('群聊输入框已有草稿，请先保存或发送');
            const m = MeetingRoom.getMeetingData(MeetingRoom.getActiveMeetingId());
            const index = m.subSessions.indexOf(sessionId);
            box.textContent = '@' + (m.slotSpecs?.[index]?.memberId || 'm' + (index + 1)) + ' ' + record.text;
            box.dispatchEvent(new Event('input', { bubbles:true })); box.focus();
          } }) : null;
        for (const control of [memberControls, memberClaudeControls]) if (control) { host.append(control.element); control.update(sessions.get(sessionId)); }
        // 群聊成员视图没有单会话输入框：挂同一紧凑权限芯片在左下角槽位，保证群聊里的 Antigravity 成员仍可切 5 档（m1 审查 P1-2）。
        let memberAgyPermSlot = null, memberAgyPermChip = null;
        if (options.groupMember) {
          memberAgyPermSlot = document.createElement('div');
          memberAgyPermSlot.className = 'gms-agy-permission-slot';
          memberAgyPermSlot.hidden = true;
          memberAgyPermChip = require('./composer-agy-permission').mountAgyPermissionChip({
            document, composer: host, tuningControls: memberAgyPermSlot, sessionId,
            getSession: () => sessions.get(sessionId),
            invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
            onError: msg => showToast('切换权限档失败：' + msg, 'error'),
          });
          host.append(memberAgyPermSlot);
          memberAgyPermChip.update(sessions.get(sessionId));
          memberAgyPermSlot.hidden = memberAgyPermChip.chip.hidden;
        }
        if (isNativeAgent(session) || session.channelPrimary === 'structured') {
          cached._codexBackstage ||= createCodexBackstage({ document, ipcRenderer, sessionId,
            getSession: () => sessions.get(sessionId),
            renderProse: text => DOMPurify.sanitize(marked.parse(text, { async: false }), { FORBID_TAGS: ['img', 'video', 'audio', 'iframe'] }),
            onModeChange: mode => { cached._backstageReadable = mode !== 'legacy'; },
            focusComposer: () => host.querySelector('.floating-input-box')?.focus(),
            onTakeover: to => { void channelTakeover(sessionId, to); },
          });
          cached._codexBackstage.mount(container);
          cached._codexBackstage.setChannel(channelBackstageModel(session));
        }
        let shown = true, viewMode = 'card';
        const resize = () => {
          if (!shown || !cached.container.isConnected) return;
          scheduleFitAndResizeTerminal(sessionId, cached);
        };
        const observer = new ResizeObserver(resize); observer.observe(container);
        return {
          resize,
          setMode(mode, visible) {
            viewMode = mode; shown = visible;
            cached._codexBackstage?.setVisible(visible && mode === 'pty');
            if (visible && mode === 'pty' && !cached._backstageReadable) loadGpuRenderer(cached); else unloadGpuRenderer(cached);
            resize();
          },
          updateStatus({clockOnly=false,now=Date.now()}={}) {
            const current = sessions.get(sessionId);
            if (current) memberControls?.update(current);
            if (current) memberClaudeControls?.update(current);
            if (current && memberAgyPermChip) {
              memberAgyPermChip.update(current);
              if (memberAgyPermSlot) memberAgyPermSlot.hidden = memberAgyPermChip.chip.hidden;
            }
            const bar = host.querySelector('.floating-input-bar');
            if (current) {
              if(clockOnly)bar?._paintComposerClock?.(current,now);
              else bar?._paintComposer?.(current,now);
            }
            if (viewMode === 'pty') cached._codexBackstage?.updateStatus();
          },
          dispose() {
            observer.disconnect(); input?.dispose();
            memberControls?.element.remove();
            memberClaudeControls?.element.remove();
            memberAgyPermChip?.dispose();
            memberAgyPermSlot?.remove();
            if (cached._floatingInput === input) cached._floatingInput = null;
            cached._codexBackstage?.setVisible(false); unloadGpuRenderer(cached);
            cached.container.remove();
          },
        };
      },
    },
  });
}

sessionSplit = require('./session-split').createSessionSplit({
  document, window, primary: terminalPanelEl, buttons: document.getElementById('session-layout-buttons'),
  services: {
    primaryId: () => activeSessionId,
    sessions: () => [...sessions.values()], session: id => sessions.get(id),
    otherView: () => currentAppToolbarView(),
    selectPrimary: (id, opts) => selectSession(id, opts),
    focusPrimary: () => terminalPanelEl.querySelector('.floating-input-box')?.focus(),
    openStatus: id => ipcRenderer.invoke('session:open-status', id),
    ensureOpen: id => resumeDormantSession(id),
    createView: createSecondarySessionView,
    prepareBackstage: () => applyViewMode('card'),
    onBackstageExit: () => applyViewMode(currentView, { remember: false, skipPreviousCardCapture: true }),
    createBackstage(id, host) {
      const cached = terminalCache.get(id);
      const container = terminalPanelEl.querySelector('.terminal-container');
      if (!cached || !container) throw new Error('后台尚未准备好，请稍后重试');
      // Preserve the primary flex spacer so its composer stays at the bottom.
      const marker = document.createElement('div');
      marker.className = 'backstage-terminal-home';
      marker.style.cssText = 'flex:1;min-height:0;pointer-events:none';
      container.before(marker); host.append(container);
      let shown = null;
      return {
        sessionId: id,
        setVisible(visible) {
          if (shown === visible) return;
          shown = visible;
          cached._codexBackstage?.setVisible(visible);
          // The primary-only hide helper deliberately ignores a moved terminal.
          cached.container.style.display = visible ? 'block' : 'none';
          setBehindCardsPaused(cached.terminal, !visible, { refresh: false });
          if (visible) {
            loadGpuRenderer(cached);
            scheduleVisibleTerminalRecovery(id, cached, { pinBottom: false });
          } else unloadGpuRenderer(cached);
        },
        dispose() {
          marker.replaceWith(container);
          cached._codexBackstage?.setVisible(false);
          setBehindCardsPaused(cached.terminal, true);
          if (!BACKSTAGE_KEEPS_TERMINAL) { setCardHiddenTerminal(cached, true); unloadGpuRenderer(cached); }
        },
      };
    },
    sameIdentity: (a, b) => !!(a && b && ((a.codexSid && a.codexSid === b.codexSid) || (a.ccSessionId && a.ccSessionId === b.ccSessionId))),
    alert: message => require('./ui-feedback').showHubAlert(message),
    onFocus: id => {
      ipcRenderer.send('focus-session', { sessionId: id });
      completionNotificationToggle?.refreshTarget();
      scheduleAppToolbarRefresh();
    },
    resize: () => {
      const cached = terminalCache.get(activeSessionId);
      if (cached) scheduleFitAndResizeTerminal(activeSessionId, cached);
    },
  },
});

// --- Init ---
sessionImmersive = require('./session-immersive').createSessionImmersiveController({
  document, ipcRenderer,
  getSurface: getReadingSurface,
  getSessionId: getReadingIdentity,
  refit: () => { refitActiveTerminalFromPreview(); sessionSplit.secondary()?.resize(); },
  onError: message => showToast(`沉浸模式切换失败：${message}`, 'error'),
});
(async () => {
  traceRendererStartup('init ipc start');
  const [existing, persisted, dormantMeetings] = await Promise.all([
    ipcRenderer.invoke('get-sessions').catch(() => []),
    ipcRenderer.invoke('get-dormant-sessions').catch(() => null),
    ipcRenderer.invoke('get-dormant-meetings').catch(() => null),
  ]);
  traceRendererStartup(`init ipc done existing=${existing.length} persisted=${persisted && Array.isArray(persisted.sessions) ? persisted.sessions.length : 0} meetings=${Array.isArray(dormantMeetings) ? dormantMeetings.length : 0}`);

  let migratedLegacyBranchTitles = 0;
  let healedUnsafeSessionModels = 0;
  for (const s of existing) {
    const migrated = migrateLegacyBranchSessionMeta(s);
    if (migrated !== s) migratedLegacyBranchTitles += 1;
    const current = nativeSessionBootstrap.merge(migrated, sessions.get(migrated.id));
    if (current) sessions.set(migrated.id, current);
  }

  // 休眠会话记录 → 界面会话：启动载入与点开冷会话（冷热分离，2026-12-03）共用。
  adoptPersistedSessionMeta = function adoptPersistedSessionMetaImpl(meta) {
    let migrated = 0, healed = 0;
    {
      const migratedMeta = migrateLegacyBranchSessionMeta(meta);
      if (migratedMeta !== meta) {
        Object.assign(meta, migratedMeta);
        migrated += 1;
      }
      if (sessions.has(meta.hubId) || nativeSessionBootstrap.removed(meta.hubId)) return { migrated, healed };
      // 2026-05-05 dormant 加载 fallback：state.json 里历史 dormant session 的
      // currentModel 大量为 null（main.js:2694 RESUME_META_FIELDS 字段名拼错导致
      // 一旦写入 null 就永久污染，已在同次提交修）。这里给老污染数据按 kind 推断
      // 一个合理默认（model-options.js 清单首项），避免唤醒时 spawn 用最离谱的默认。
      let resolvedModel = meta.currentModel || null;
      const safePersistedModel = sessionModelId(meta);
      if (safePersistedModel && (!resolvedModel || resolvedModel.id !== safePersistedModel)) {
        const option = modelOptionsFor(meta.kind || 'claude').find(item => item.id === safePersistedModel);
        resolvedModel = { id: safePersistedModel, displayName: option ? option.label : safePersistedModel };
        meta.currentModel = resolvedModel;
        healed += 1;
      }
      const codeAgentModels = require('../core/codeagent-models');
      if (codeAgentModels.isCodeAgentSession(meta)) {
        resolvedModel = codeAgentModels.dormantDisplayModel({ ...meta, currentModel: resolvedModel });
      } else if (!resolvedModel || !resolvedModel.id) {
        const opts = modelOptionsFor(meta.kind || 'claude');
        if (opts.length > 0) {
          resolvedModel = { id: opts[0].id, displayName: opts[0].label };
        }
      }
      sessions.set(meta.hubId, {
        id: meta.hubId,
        kind: meta.kind || 'claude',
        title: normalizeLegacyBranchSessionTitle(meta.title) || 'Claude',
        status: 'dormant',
        lastMessageTime: meta.lastMessageTime || Date.now(),
        lastOutputPreview: meta.lastOutputPreview || '',
        unreadCount: meta.unreadCount || 0,
        suspendedAt: meta.suspendedAt || null,
        suspendReason: meta.suspendReason || null,
        connectionIssue: meta.connectionIssue && typeof meta.connectionIssue === 'object'
          ? { ...meta.connectionIssue }
          : null,
        _connectionIssueAck: meta._connectionIssueAck && typeof meta._connectionIssueAck === 'object'
          ? { ...meta._connectionIssueAck }
          : null,
        createdAt: meta.lastMessageTime || Date.now(),
        cwd: meta.cwd || null,
        cwdFellBackFrom: meta.cwdFellBackFrom || null,
        memoryLinkWarning: meta.memoryLinkWarning || null,
        workspaceLabel: meta.workspaceLabel || null,
        pinned: !!meta.pinned,
        bottomed: !!meta.bottomed && !meta.pinned,
        ccSessionId: meta.ccSessionId || null,
        ...(meta.runtimeBackend === 'claude-stream-json' ? { nativeConfig: meta.nativeConfig } : {}),
        transcriptPath: meta.transcriptPath || null,
        meetingId: meta.meetingId || null,
        currentModel: resolvedModel,
        ...(typeof meta.codeagentModelPick === 'boolean' ? { codeagentModelPick: meta.codeagentModelPick } : {}),
        ...(meta.codeagentActualModel ? { codeagentActualModel: meta.codeagentActualModel } : {}),
        ...(meta.codeagentRequestedModel ? { codeagentRequestedModel: meta.codeagentRequestedModel } : {}),
        ...(meta.codeagentLaunchModel ? { codeagentLaunchModel: meta.codeagentLaunchModel } : {}),
        ...(meta.codeagentRouteModel ? { codeagentRouteModel: meta.codeagentRouteModel } : {}),
        ...(meta.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: meta.codeagentForkSourceSessionId } : {}),
        ...(meta.codeagentPoolAccount ? { codeagentPoolAccount: meta.codeagentPoolAccount, codeagentPoolLabel: meta.codeagentPoolLabel || '' } : {}),
        effort: meta.effort || null,
        contextPct: typeof meta.contextPct === 'number' ? meta.contextPct : null,
        contextUsed: typeof meta.contextUsed === 'number' ? meta.contextUsed : null,
        sessionUsage: meta.sessionUsage || null,
        contextMax: typeof meta.contextMax === 'number' ? meta.contextMax : null,
        contextEffectiveMax: typeof meta.contextEffectiveMax === 'number' ? meta.contextEffectiveMax : null,
        contextEffectiveObservedAt: typeof meta.contextEffectiveObservedAt === 'number'
          ? meta.contextEffectiveObservedAt
          : null,
        runStartedAt: null,
        lastCompletedAt: typeof meta.lastCompletedAt === 'number' ? meta.lastCompletedAt : null,
        lastRunStartedAt: typeof meta.lastRunStartedAt === 'number' ? meta.lastRunStartedAt : null,
        lastRunDurationMs: typeof meta.lastRunDurationMs === 'number' ? meta.lastRunDurationMs : null,
        recentArtifacts: Array.isArray(meta.recentArtifacts) ? meta.recentArtifacts.slice(-8) : [],
        userRenamed: !!meta.userRenamed,
        autoTitleGenerated: !meta.branchAutoTitlePending
          && (!!meta.autoTitleGenerated || isStableSessionTitle(meta.title, meta.kind)),
        branchSourceSessionId: meta.branchSourceSessionId || null,
        branchIndex: Number.isInteger(Number(meta.branchIndex)) && Number(meta.branchIndex) > 0
          ? Number(meta.branchIndex)
          : null,
        branchAutoTitlePending: !!meta.branchAutoTitlePending,
        // T10: preserve resume-meta for precise resume (codex/gemini)
        codexSid: meta.codexSid || null,
        acpSid:meta.acpSid || null,acpProfileId:meta.acpProfileId || null,acpCapabilities:meta.acpCapabilities || null,
        runtimeBackend: meta.runtimeBackend || null,
        nativeRuntime: require('../core/native-agent-runtime.js').persistNativeRuntime(meta),
        codexApprovalPolicy: meta.codexApprovalPolicy || null,
        codexSandbox: meta.codexSandbox || null,
        codexSessionsRoot: meta.codexSessionsRoot || null,
        codexAllowMtimeFallback: !!meta.codexAllowMtimeFallback,
        codexProfile: meta.codexProfile || null,
        ...claudeSessionAccountMeta(meta),
        codexProfileLabel: meta.codexProfileLabel || null,
        codexAccountPinned: meta.codexAccountPinned === true,
        codexAutoSwitch: meta.codexAutoSwitch === true,
        codexAuthGeneration: meta.codexAuthGeneration || 0,
        mcpProfile: meta.mcpProfile || null,
        fastMode: typeof meta.fastMode === 'boolean' ? meta.fastMode : null,
        codexSpeedTier: meta.codexSpeedTier || null,
        geminiChatId: meta.geminiChatId || null,
        geminiProjectHash: meta.geminiProjectHash || null,
        geminiProjectRoot: meta.geminiProjectRoot || null,
        antigravityProfile: meta.antigravityProfile || undefined,
        antigravityProfileLabel: meta.antigravityProfileLabel || undefined,
        antigravityProfileHome: meta.antigravityProfileHome || undefined,
        kimiSid: meta.kimiSid || null,
        kimiSessionDir: meta.kimiSessionDir || null,
        purpose: meta.purpose || null,
        scene: meta.scene || undefined,
        researchSessionId: meta.researchSessionId || null,
        hiddenFromSidebar: !!meta.hiddenFromSidebar,
        completionNotificationEnabled: meta.completionNotificationEnabled === true,
      });
    }
    return { migrated, healed };
  };
  if (persisted && Array.isArray(persisted.sessions)) {
    for (const meta of persisted.sessions) {
      const adopted = adoptPersistedSessionMeta(meta);
      migratedLegacyBranchTitles += adopted.migrated;
      healedUnsafeSessionModels += adopted.healed;
    }
  }

  nativeSessionBootstrap.finish();
  void loadColdSessionIndex().then(() => scheduleSessionListRender());
  persistReady = true;
  schedulePersist();
  if (migratedLegacyBranchTitles > 0 || healedUnsafeSessionModels > 0) {
    if (migratedLegacyBranchTitles > 0) {
      console.info(`[session-title] migrated ${migratedLegacyBranchTitles} legacy branch title(s)`);
    }
    if (healedUnsafeSessionModels > 0) {
      console.info(`[session-model] healed ${healedUnsafeSessionModels} unsafe persisted model value(s)`);
    }
    schedulePersist();
  }

  if (Array.isArray(dormantMeetings)) {
    for (const m of dormantMeetings) {
      if (m.layout === 'split') m.layout = 'focus';
      meetings[m.id] = m;
    }
  }

  // 界面重新载入后接回在跑、未读和等待状态（core/renderer-reload-restore.js）：这些标记只在界面里，
  // 卡死自救或崩溃恢复重载后会全部丢失（2026-11-20 生产两次重载各丢 4 个会话的运行状态）。
  {
    const reloadRestore = require('../core/renderer-reload-restore');
    const persistedById = new Map((persisted && Array.isArray(persisted.sessions) ? persisted.sessions : []).map(meta => [meta.hubId, meta]));
    let restoredTurns = 0, restoredAttention = 0;
    for (const s of existing) {
      const live = sessions.get(s.id);
      if (!live) continue;
      if (reloadRestore.restorePersistedAttention(live, persistedById.get(s.id))) restoredAttention += 1;
      const observation = isNativeSession(live) ? null : reloadRestore.liveTurnObservation(live);
      delete live.liveTurn; // 只在这一刻用；之后的状态以 hook / transcript 为准。
      if (!observation) continue;
      live._agentWorking = 'hook';
      live._runSource = 'semantic';
      live._lastOutputTs = Date.now();
      if (!live.runStartedAt) live.runStartedAt = observation.startedAt;
      if (observeSessionRuntime(live, observation).applied) restoredTurns += 1;
    }
    if (restoredTurns || restoredAttention) console.info(`[reload-restore] running=${restoredTurns} attention=${restoredAttention}`);
  }

  const collapsedNativeSessions = collapseDormantNativeDuplicates(sessions);
  if (collapsedNativeSessions.length) {
    console.info(`[resume] consolidated ${collapsedNativeSessions.length} duplicate dormant transcript shell(s)`);
    schedulePersist();
  }

  traceRendererStartup('renderSessionList start');
  // Existing unread sessions belong to a previous app lifetime. Prime them as
  // the baseline so boot never replays a wall of stale desktop notifications.
  sessionReadyNotifier.prime();
  renderSessionList();
  if (homeWorkbench) homeWorkbench.render();
  refreshSystemResourceUsage();
  setInterval(refreshSystemResourceUsage, 5000);
  traceRendererStartup('renderSessionList done');
  ipcRenderer.send('renderer-sidebar-ready');
  traceRendererStartup('renderer-sidebar-ready sent');
  // 界面进程崩溃后由主进程自动重新载入（core/renderer-crash-recovery.js），告诉用户刚才发生了什么。
  const recoveredFrom = new URLSearchParams(location.search).get('recovered');
  if (recoveredFrom) showToast(recoveredFrom === 'stall' ? '界面卡住太久没有响应，已自动重新载入；在跑的会话不受影响' : '界面刚才崩溃，已自动重新载入；在跑的会话不受影响', 'info');

  ipcRenderer.invoke('get-hub-config-raw').then((cfg) => {
    if (!cfg) return;
    _deepseekAutoTitleEnabled = !!cfg.deepseekApiKey;
    providerModes.codex = cfg.codexBackend === 'api' ? 'api' : 'subscription';
    setCodexProfileForm(cfg.codexSubscriptionProfiles, cfg.codexSubscriptionProfile);
    turnCardRenderer.setCodeFoldThreshold(cfg.uiCodeFoldThreshold);
    turnCardRenderer.setThoughtKeep(cfg.uiThoughtKeep);
    // Usage rows are rendered from the cache promise below.
    traceRendererStartup('hub config loaded');
  }).catch(() => {});

  ipcRenderer.invoke('get-usage-cache').then((cached) => {
    accountUsageController.applyUsageCache(cached);
    if (homeWorkbench) homeWorkbench.render();
    traceRendererStartup('usage cache loaded');
  }).catch(() => { renderAccountUsage(); });
  // 启动兜底默认。必须 remember:false —— 此刻可能已恢复上次的 active 会话，
  // 写记忆会把它自己记住的卡片视图抹掉。
  applyViewMode('pty', { remember: false });
  // 普通启动从工作台进入。初始化期间若用户已经亲手切到别处，不用默认值抢回焦点；
  // 显式的「重启并继续任务」随后仍可恢复原视图。
  const startupView = currentAppToolbarView();
  if (sessionOpenIntent === 0 && !activeMeetingId && (!startupView || startupView === '主页')) escapeToHome();
  await restartController.restore();
})();

// Persist on relevant changes — listen at renderer-level for mutations that
// touch persistable fields. Debounced.
// session-updated 的保存在它自己的处理里按「落盘字段真变了」判断（见上面的 session-updated）。
for (const ch of ['session-created', 'session-closed', 'session-suspended', 'meeting-created', 'meeting-updated', 'meeting-closed']) {
  ipcRenderer.on(ch, () => schedulePersist());
}

// --- Meeting Room IPC events ---
const _groupChatWorkingExpiryTimers = new Map();

function _acceptSidebarGroupChatEvent(payload, options = {}) {
  const decision = acceptGroupChatEvent(payload || {}, { consumer: 'sidebar', ...options });
  return decision.accepted;
}

function _setGroupChatMemberWorking(session, working, now = Date.now(), runtimeOptions = {}) {
  if (isNativeSession(session)) return false;
  if (!session) return false;
  const sid = String(session.id || '');
  const oldTimer = _groupChatWorkingExpiryTimers.get(sid);
  if (oldTimer) clearTimeout(oldTimer);
  _groupChatWorkingExpiryTimers.delete(sid);

  const wasRunning = isGroupChatMemberRunning(session, now);
  if (!working) {
    session.gcWorking = false;
    session._gcWorkingLastTs = null;
    const truth = getSessionRuntimeTruth(session, { now });
    if (String(truth.source || '').startsWith('groupchat-') && truth.state !== RUNTIME_FAILED) {
      observeSessionRuntime(session, {
        state: RUNTIME_COMPLETED,
        source: 'groupchat-watcher-complete',
        confidence: CONFIDENCE_STRONG,
        observedAt: now,
        completedAt: now,
        startedAt: truth.startedAt || 0,
        turnId: truth.turnId || runtimeOptions.turnId || null,
      });
    }
    return wasRunning !== isGroupChatMemberRunning(session, now);
  }

  session.gcWorking = true;
  session._gcWorkingLastTs = now;
  const currentTruth = getSessionRuntimeTruth(session, { now });
  const currentActive = currentTruth.state === RUNTIME_STARTING || currentTruth.state === RUNTIME_RUNNING;
  observeSessionRuntime(session, {
    state: RUNTIME_RUNNING,
    source: 'groupchat-watcher-heartbeat',
    confidence: CONFIDENCE_SEMANTIC,
    observedAt: now,
    startedAt: currentActive ? (currentTruth.startedAt || session.runStartedAt || now) : now,
    expiresAt: now + GC_WORKING_FRESH_MS + 50,
    turnId: runtimeOptions.turnId || null,
  });
  const heartbeatTs = now;
  const timer = setTimeout(() => {
    _groupChatWorkingExpiryTimers.delete(sid);
    if (!session.gcWorking || session._gcWorkingLastTs !== heartbeatTs) return;
    const beforeExpiry = isGroupChatMemberRunning(session, heartbeatTs);
    session.gcWorking = false;
    session._gcWorkingLastTs = null;
    const truth = getSessionRuntimeTruth(session, { now: Date.now() });
    if (String(truth.source || '').startsWith('groupchat-')) {
      observeSessionRuntime(session, {
        state: RUNTIME_UNKNOWN,
        source: 'groupchat-watcher-expired',
        confidence: CONFIDENCE_INFERRED,
        observedAt: Date.now(),
        reason: 'missing-groupchat-terminal-event',
      });
    }
    if (beforeExpiry !== isGroupChatMemberRunning(session, Date.now())) {
      scheduleSessionListRender();
    }
  }, GC_WORKING_FRESH_MS + 50);
  _groupChatWorkingExpiryTimers.set(sid, timer);
  return wasRunning !== isGroupChatMemberRunning(session, now);
}

ipcRenderer.on('meeting-created', (_e, { meeting }) => {
  meetings[meeting.id] = meeting;
  if (activeMeetingId === meeting.id && typeof MeetingRoom !== 'undefined') {
    MeetingRoom.updateMeetingData(meeting.id, meeting);
  }
  // 2026-05-05 maintainer：新 AI 群聊默认折叠（白名单未命中=折叠）。折叠态侧边栏已显示 3 个迷你
  //   slot 头像跳转按钮，用户能直接点头像进 sub session，不必展开看 slot 列表。
  renderSessionList();
});

ipcRenderer.on('meeting-updated', (_e, { meeting }) => {
  // Unread attention belongs to this window. Backend metadata updates (including
  // the reply's completion timestamp) must not acknowledge unread answers.
  const previous = meetings[meeting.id];
  meetingUnread.preserveMeetingAttention(previous, meeting);
  meetings[meeting.id] = meeting;
  if (meeting.id === activeMeetingId) completionNotificationToggle.refreshTarget();
  if (typeof MeetingRoom !== 'undefined') {
    MeetingRoom.updateMeetingData(meeting.id, meeting);
  }
  scheduleSessionListRender();
});

// 调度器在 prompt 真正发出后立刻公布本轮目标。先据此点亮目标成员，避免等到
// 第一段 streaming 心跳才显示运行中；没被点名的成员同时清掉上一轮残留。
ipcRenderer.on('groupchat-turn-targets', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload, { allowRunReplacement: true })) return;
  const { meetingId, turnNum, sids } = payload;
  if (!meetingId || !Array.isArray(sids)) return;
  const meeting = meetings[meetingId];
  const targetSids = new Set(sids.map(String));
  const memberSids = new Set([
    ...((meeting && meeting.subSessions) || []).map(String),
    ...targetSids,
  ]);
  let dirty = false;
  for (const sid of memberSids) {
    const sub = sessions.get(sid);
    if (sub) dirty = _setGroupChatMemberWorking(sub, targetSids.has(sid), Date.now(), { turnId: turnNum != null ? String(turnNum) : null }) || dirty;
  }
  if (dirty) scheduleSessionListRender();
});

ipcRenderer.on('groupchat-attempt-changed', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload, {
    allowRunReplacement: payload.status === 'prepared' || payload.status === 'submitting',
  })) return;
  const { sid, status, providerTurnId, turnNum, failure, updatedAt } = payload;
  if (!sid) return;
  const session = sessions.get(sid);
  if (!session) return;
  const active = ['prepared', 'submitting', 'accepted', 'running', 'awaiting_binding', 'awaiting_final_text', 'recovering'].includes(status);
  const changed = _setGroupChatMemberWorking(session, active, Number(updatedAt) || Date.now(), {
    turnId: providerTurnId || (turnNum != null ? String(turnNum) : null),
  });
  if (status === 'failed' && failure) {
    observeSessionRuntime(session, {
      state: RUNTIME_FAILED,
      source: `groupchat-${failure.code || 'provider-error'}`,
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Number(updatedAt) || Date.now(),
      turnId: providerTurnId || null,
      reason: failure.code || 'provider_error',
      evidence: failure.summary || failure.detail || null,
    });
  }
  if (changed || status === 'failed') scheduleSessionListRender();
});

// Unread survives round changes and room selection. Only a visible member's
// latest answer or an explicit read action acknowledges that member.
ipcRenderer.on('groupchat-partial-update', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload)) return;
  const { meetingId, turnNum, sid, status } = payload;
  if (!meetingId || !sid) return;
  // 2026-07-21 maintainer [修状态灯]：群聊成员的"运行中"权威信号取 dispatcher 的 watcher
  //   生命周期（streaming=未结算，终态=已结算），不依赖子会话自己的 hook/transcript
  //   running 管线——避免管线未绑定时 AI 明明在跑、状态灯却常绿。
  const sub = sessions.get(sid);
  if (sub) {
    const nextWorking = status === 'streaming' || status === 'thinking' || status === 'soft_alert';
    if (_setGroupChatMemberWorking(sub, nextWorking, Date.now(), { turnId: turnNum != null ? String(turnNum) : null })) scheduleSessionListRender();
  }
  if (status !== 'completed' && status !== 'manual_extracted') return;
  const meeting = meetings[meetingId];
  if (!meeting) return;
  const overlay = document.getElementById('msg-overlay');
  const seenByUser = activeSessionId === sid && document.hasFocus() && !document.hidden
    && (currentView === 'pty' || (overlay && _isCardOverlayAtBottom(overlay)));
  meetingUnread.recordMeetingAnswer(meeting, payload, { seenByUser });
  scheduleSessionListRender();
});

// 2026-05-05 maintainer 修3：AI 群聊 turn-complete IPC → 触发侧栏排序刷新（最新答完的 AI 群聊靠前）。
//   2026-05-31 maintainer：旧版在这里 unreadCount++ 作"轮粒度未读"，已被 partial-update 聚合的"本轮已答 AI 数"取代。
//   同 IPC 在 meeting-room.js 里也有监听器（cache 同步 + DOM 重渲），与本监听器职责正交。
ipcRenderer.on('groupchat-turn-complete', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload)) return;
  const { meetingId, turnNum, completedAt } = payload;
  if (!meetingId) return;
  const meeting = meetings[meetingId];
  if (!meeting) return;
  if (window.WorkspaceController) void window.WorkspaceController.maybePromptMeetingArchive(meetingId);
  const answerAt = normalizeEventTime(completedAt, Date.now());
  meeting.lastCompletedAt = Math.max(Number(meeting.lastCompletedAt) || 0, answerAt);
  meeting.lastMessageTime = meeting.lastCompletedAt;
  ipcRenderer.send('update-meeting', {
    meetingId,
    fields: { lastMessageTime: meeting.lastMessageTime, lastCompletedAt: meeting.lastCompletedAt },
  });
  // 2026-07-21 maintainer [修状态灯]：轮次收尾兜底清 gcWorking（覆盖 superseded 等
  //   不经 partial-update 终态的路径，防止状态灯卡在黄灯）。
  for (const sid of meeting.subSessions || []) {
    const s = sessions.get(sid);
    if (s) _setGroupChatMemberWorking(s, false, answerAt, { turnId: turnNum != null ? String(turnNum) : null });
  }
  scheduleSessionListRender();
  schedulePersist();
});

ipcRenderer.on('meeting-closed', (_e, { meetingId }) => {
  dropPreviewContext(`meeting:${meetingId}`);
  delete meetings[meetingId];
  if (_expandedMeetings.has(meetingId)) {
    _expandedMeetings.delete(meetingId);
    _persistExpandedMeetings();
  }
  if (activeMeetingId === meetingId) {
    activeMeetingId = null;
    if (fileManagerPanel) fileManagerPanel.close();
    if (typeof MeetingRoom !== 'undefined') MeetingRoom.closeMeetingPanel();
    if (emptyStateEl) emptyStateEl.style.display = '';
    if (terminalPanelEl) terminalPanelEl.classList.add('home-active');
  }
  renderSessionList();
});

if (process && process.env && process.env.CLAUDE_HUB_E2E === '1') {
  const provideTerminalLinksForE2E = (sessionId, lineNumber) => new Promise((resolve) => {
    const cached = terminalCache.get(sessionId);
    const provider = cached && cached._localPathLinkProvider;
    if (!provider || typeof provider.provideLinks !== 'function') { resolve([]); return; }
    provider.provideLinks(lineNumber, links => resolve(Array.isArray(links) ? links : []));
  });
  // renderer block. Merge instead of replacing the namespace, otherwise a
  // perfectly working module (for example global session search) disappears
  // only in tests and makes the real UI impossible to drive end-to-end.
  window.__hubE2E = {
    ...(window.__hubE2E || {}),
    selectMeeting: (meetingId, opts) => selectMeeting(meetingId, opts),
    selectSession: (sessionId, opts) => selectSession(sessionId, opts),
    getActiveMeetingId: () => activeMeetingId,
    getMeeting: (meetingId) => meetings[meetingId] || null,
    terminalCacheStats: () => ({
      size: terminalCache.size,
      ids: [...terminalCache.keys()],
      max: null,
      policy: TERMINAL_CACHE_POLICY,
      opened: [...terminalCache.values()].filter(item => item.opened).length,
      rendererSurfaces: [...terminalCache.values()].filter(item => !!item._rendererAddon).length,
      surfaceIds: [...terminalCache].filter(([, item]) => !!item._rendererAddon).map(([id]) => id),
      activeSessionId,
      rendererModes: [...terminalCache.values()].reduce((acc, item) => {
        const mode = item._rendererMode || 'suspended';
        acc[mode] = (acc[mode] || 0) + 1;
        return acc;
      }, {}),
    }),
    // Snapshot recovery still needs direct coverage even though production no
    // longer evicts live sessions by count. This hook exists only in isolated
    // CLAUDE_HUB_E2E renderers and cannot affect the production Hub.
    disposeTerminal: (sessionId) => disposeCachedTerminal(sessionId),
    terminalBufferText: (sessionId, maxLines = 120) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal || !cached.terminal.buffer) return '';
      const buffer = cached.terminal.buffer.active;
      const end = Math.min(buffer.length, buffer.baseY + buffer.cursorY + 1);
      const start = Math.max(0, end - Math.max(1, Number(maxLines) || 120));
      const lines = [];
      for (let index = start; index < end; index += 1) {
        const line = buffer.getLine(index);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join('\n');
    },
    terminalFindLine: (sessionId, needle) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal) return 0;
      const buffer = cached.terminal.buffer.active;
      for (let index = 0; index < buffer.length; index += 1) {
        const text = buffer.getLine(index)?.translateToString(true) || '';
        if (text.includes(String(needle || ''))) return index + 1;
      }
      return 0;
    },
    terminalFindLastLine: (sessionId, needle) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal) return 0;
      const buffer = cached.terminal.buffer.active;
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        const text = buffer.getLine(index)?.translateToString(true) || '';
        if (text.includes(String(needle || ''))) return index + 1;
      }
      return 0;
    },
    terminalLinks: async (sessionId, lineNumber) => {
      const links = await provideTerminalLinksForE2E(sessionId, lineNumber);
      return links.map(link => ({ text: link.text, range: link.range }));
    },
    activateTerminalLink: async (sessionId, lineNumber, linkIndex = 0) => {
      const links = await provideTerminalLinksForE2E(sessionId, lineNumber);
      const link = links[linkIndex];
      if (!link) return null;
      await link.activate({ button: 0, clientX: 0, clientY: 0 });
      return { text: link.text, range: link.range };
    },
    terminalLinkGeometry: async (sessionId, lineNumber, linkIndex = 0) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal) return null;
      const links = await provideTerminalLinksForE2E(sessionId, lineNumber);
      const link = links[linkIndex];
      const screen = cached.container.querySelector('.xterm-screen');
      const dimensions = cached.terminal._core?._renderService?.dimensions?.css?.cell;
      if (!link || !screen || !dimensions) return null;
      const rect = screen.getBoundingClientRect();
      const buffer = cached.terminal.buffer.active;
      let viewportY = buffer.viewportY;
      let row = link.range.start.y - 1 - viewportY;
      if (row < 0 || row >= cached.terminal.rows) {
        try { cached.terminal.scrollToLine(link.range.start.y - 1); } catch {}
        viewportY = buffer.viewportY;
        row = link.range.start.y - 1 - viewportY;
      }
      return {
        text: link.text,
        range: link.range,
        viewportY,
        row,
        x: rect.left + (((link.range.start.x + link.range.end.x) / 2) - 0.5) * dimensions.width,
        y: rect.top + (row + 0.5) * dimensions.height,
      };
    },
    terminalLinkActivationStats: (sessionId) => {
      const provider = terminalCache.get(sessionId)?._localPathLinkProvider;
      return provider && typeof provider.getActivationStats === 'function'
        ? provider.getActivationStats()
        : null;
    },
    previewWorkbench: {
      state: key => previewPanel.getPreviewState(key),
      watchStats: () => previewPanel.getFileWatchStats(),
      findState: () => previewPanel.getPreviewFindState(),
    },
    clipboard: {
      copyText: text => clipboardController.copyText(text, { source: 'e2e' }),
      feedbackText: () => document.getElementById('hub-copy-feedback')?.innerText || '',
    },
    desktopNotifications: {
      state: () => sessionReadyNotifier.getState(),
      scan: () => sessionReadyNotifier.scan(),
    },
    cardLiveRefresh: {
      noteOutput: sessionId => noteCardTerminalOutput(sessionId),
      dispose: sessionId => clearCardLiveRefreshState(sessionId),
      state: sessionId => {
        const reload = window._cardReloadState && window._cardReloadState.get(sessionId);
        const settle = window._cardStopFallbackBySid && window._cardStopFallbackBySid.get(sessionId);
        return {
          reload: reload ? {
            lastReloadAt: reload.lastReloadAt || 0,
            pending: !!reload.pendingTimer,
            inProgress: !!reload.inProgress,
            queued: !!reload.queued,
            lastReason: reload.lastReason || null,
          } : null,
          settle: settle ? {
            index: Number(settle.index) || 0,
            pending: !!settle.timer,
          } : null,
        };
      },
    },
    terminalLiveScreenText: (sessionId) => terminalActivityMonitor.extractLiveScreenLines(sessionId).join('\n'),
    cardQuestionNavigator: {
      refresh: () => cardQuestionNavigator.refresh(),
      state: () => cardQuestionNavigator.getState(),
      update: () => cardQuestionNavigator.updateActive(),
      scrollTo: index => cardQuestionNavigator.scrollToQuestion(index),
      mountFixture: ({ sessionId = 'card-question-nav-e2e', start = 1, count = 6, clear = true } = {}) => {
        if (clear) {
          sessions.set(sessionId, {
            id: sessionId,
            kind: 'codex',
            title: '问题导航 E2E',
            status: 'idle',
            createdAt: Date.now(),
            lastMessageTime: Date.now(),
          });
          activeMeetingId = null;
          activeSessionId = sessionId;
          currentView = 'card';
          _cardHistoryHydratedSid = sessionId;
          if (window.__studyHide) window.__studyHide();   // 同上：别和学习面板并排
          if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__squadLinkHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.();
          if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
          window.__rulesHide?.(); // 2026-10-12 规则面板互斥
          if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
                    window.__profileHide?.();
          terminalPanelEl.style.display = '';
          terminalPanelEl.classList.remove('home-active');
          emptyStateEl.style.display = 'none';
          const overlay = document.getElementById('msg-overlay');
          overlay.innerHTML = '';
          overlay.classList.remove('hidden');
          window._sessionTurns.clear();
        }
        const answerParagraph = '这是用于拉开卡片距离的回答段落，保持真实 Markdown 卡片的高度和滚动行为。';
        for (let offset = 0; offset < count; offset += 1) {
          const index = start + offset;
          window._mountSessionTurnCard(sessionId, {
            id: `question-${index}`,
            role: 'user',
            kind: 'codex',
            text: index === 7
              ? '问题 7：这是实时追加的新问题，导航轨应自动出现新节点。'
              : `问题 ${index}：请分析第 ${index} 个方案的收益、风险与下一步。`,
            ts: Date.now() + offset * 2,
          }, { kind: 'codex' });
          window._mountSessionTurnCard(sessionId, {
            id: `answer-${index}`,
            role: 'assistant',
            kind: 'codex',
            text: `### 回答 ${index}\n\n${Array(7).fill(answerParagraph).join('\n\n')}`,
            ts: Date.now() + offset * 2 + 1,
          }, { kind: 'codex' });
        }
        const overlay = document.getElementById('msg-overlay');
        if (clear) overlay.scrollTop = 0;
        const navStartedAt = performance.now();
        const state = cardQuestionNavigator.refresh();
        return {
          sid: sessionId,
          state,
          navRefreshMs: performance.now() - navStartedAt,
          scrollHeight: overlay.scrollHeight,
          clientHeight: overlay.clientHeight,
        };
      },
      setViewMode: mode => applyViewMode(mode),
      preservePanel: () => preserveAndClearTerminalPanel(),
    },
    probeTerminalReplayResponsiveness: async () => {
      const terminal = new Terminal({ cols: 200, rows: 40, scrollback: 10000, allowProposedApi: true });
      const line = `REPLAY-LINE ${'x'.repeat(186)}\r\n`;
      const text = `\x1b[2J\x1b[H${line.repeat(12000)}`;
      const delays = [];
      let expected = performance.now() + 10;
      const timer = setInterval(() => {
        const now = performance.now();
        delays.push(Math.max(0, now - expected));
        expected = now + 10;
      }, 10);
      const startedAt = performance.now();
      try {
        await replayTerminalSnapshot({ terminal }, { text, operations: null });
        await new Promise(resolve => setTimeout(resolve, 40));
        return {
          bytes: text.length,
          elapsedMs: performance.now() - startedAt,
          heartbeatCount: delays.length,
          maxHeartbeatDelayMs: Math.max(0, ...delays),
        };
      } finally {
        clearInterval(timer);
        try { terminal.dispose(); } catch {}
      }
    },
    applyTerminalRuntimeFrame: (sessionId, lines, observedAt = Date.now()) => {
      const session = sessions.get(sessionId);
      if (!session) return null;
      const runtime = classifySessionRuntimeFrame(session, Array.isArray(lines) ? lines : []);
      const changed = applyPtyRuntimeObservation(session, runtime, observedAt);
      return {
        changed,
        runtime,
        status: session.status,
        runSource: session._runSource || null,
        agentWorking: session._agentWorking || null,
      };
    },
    applyStreamFailure: (sessionId, message, options = {}) => {
      const detected = detectStreamDisconnect(message);
      if (!detected) return { raised: false, issue: null };
      const issue = {
        ...detected,
        occurrenceId: options.occurrenceId || null,
        turnId: options.turnId || null,
      };
      const raised = raiseStreamDisconnectFailure(sessionId, issue, options);
      const session = sessions.get(sessionId);
      return {
        raised,
        issue: session && session.connectionIssue ? { ...session.connectionIssue } : null,
        runtime: session ? getSessionRuntimeTruth(session) : null,
      };
    },
    acknowledgeSessionFailure: (sessionId) => acknowledgeSessionFailureState(sessionId),
    sidebarRenderCoalescerStats: () => sidebarRenderCoalescer.stats(),
    sidebarRenderStats: () => sessionListRenderer.getRenderStats(),
    // 侧栏时间分组 E2E：注入指定 lastMessageTime 的测试会话并重渲，读分组 DOM。
    addFakeSession: (s) => {
      const id = s && s.id; if (!id) return;
      sessions.set(id, Object.assign(
        { id, kind: 'claude', title: id, status: 'idle', lastMessageTime: Date.now(), createdAt: Date.now() }, s));
      renderSessionList();
    },
    addFakeSessions: (items) => {
      for (const s of Array.isArray(items) ? items : []) {
        const id = s && s.id;
        if (!id) continue;
        sessions.set(id, Object.assign(
          { id, kind: 'claude', title: id, status: 'idle', lastMessageTime: Date.now(), createdAt: Date.now() }, s));
      }
      const startedAt = performance.now();
      renderSessionList();
      return { count: sessions.size, renderMs: performance.now() - startedAt };
    },
    clearSessions: () => { sessions.clear(); renderSessionList(); },
    sidebarGroups: () => Array.prototype.map.call(
      document.querySelectorAll('.session-time-group-header'),
      (h) => ({ key: h.dataset.timeGroup, expanded: h.classList.contains('expanded'), count: (h.querySelector('.stg-count') || {}).textContent })),
    sidebarTopItemCount: () => document.querySelectorAll('#session-list .session-item:not(.child)').length,
    clickTimeGroup: (key) => { const h = document.querySelector('.session-time-group-header[data-time-group="' + key + '"]'); if (h) h.click(); },
  };
}
