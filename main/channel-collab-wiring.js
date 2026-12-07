'use strict';
// 从 main.js 抽出来，便于单测；依赖全部注入，不 require session-manager。
const fs = require('fs');
const path = require('path');
const os = require('os');
const ChannelCollab = require('../core/channel-collab');

const NEEDS_INPUT = /^(permission_prompt|agent_needs_input|elicitation_dialog|elicitation_url_dialog)$/;
const AUTH_ERROR = /auth|401|403|login|credential|oauth/i;

function createChannelCollabWiring({ sessionManager, getAutoResume = () => null, getSoftCompact = () => null,
  isClaudeFamily = kind => /^claude$/.test(kind), isAssistantSubmissionPending = () => false,
  detectHostShellTakeover = () => false, projectSlug = null, exists = fs.existsSync, logger = console } = {}) {

  function channelSwitchInProgress(id) {
    try {
      const st = ChannelCollab.channelStateOf(sessionManager, id);
      if (!st) return false;
      if (st.phase === 'handing-off') return true;
      // 原地重启（换号、额度改道）也占着控制器锁（评审 N4），但它拉起的 CLI 是真重开，自动续跑要照常认。
      const c = sessionManager.getChannelController?.();
      return !!c?.isBusy?.(id) && !c?.isRestarting?.(id);
    } catch { return false; }
  }

  function promptPendingOrChannelHeld(id) {
    if (isAssistantSubmissionPending(id)) return true;
    try { return !!ChannelCollab.channelHold(sessionManager, id); } catch { return false; }
  }

  // 助理判断「CLI 已退回 shell、该重启」：交接中屏幕是新起的终端，不算退出；交接失败（来源已死）才算。
  function cliExited(id) {
    try {
      const st = ChannelCollab.channelStateOf(sessionManager, id);
      if (st && channelSwitchInProgress(id)) return false;
      if (st && st.phase === 'failed') return true;
      return !sessionManager.getNativeClaude?.(id) && detectHostShellTakeover(sessionManager.getSessionBuffer?.(id) || '');
    } catch { return false; }
  }

  // 自动续跑的回合信号（终端与结构化共用）：回合结束时的后台任务快照、新回合、等用户、鉴权失败。
  function feedTurnSignal(event, parsed, ccSessionId, at) {
    const autoResume = getAutoResume();
    if (!autoResume) return;
    if (event === 'stop') autoResume.onStop({ sessionId: parsed.sessionId, ccSessionId, tasks: parsed.backgroundTasks, turnId: parsed.turnId || parsed.promptId || null, at });
    else if (event === 'prompt') autoResume.onPrompt(parsed.sessionId, at);
    else if (event === 'notification' && NEEDS_INPUT.test(parsed.notificationType || '')) autoResume.onNeedsInput(parsed.sessionId, at);
    else if (event === 'stop-failure' && AUTH_ERROR.test(`${parsed.error || ''} ${parsed.errorDetails || ''}`)) autoResume.onAuthError(parsed.sessionId, at);
  }

  // 结构化 Claude 的 hook：状态与回合以 stream-json 为准，这里只取 hook 独有的信号——
  // 自动续跑（后台任务快照、CLI 重开、等用户、鉴权失败）、软压缩断点、/compact 周期确认。
  function feedStructuredHook(event, parsed, session, at) {
    if (!parsed?.sessionId || parsed.agentId || !session) return;
    if (!isClaudeFamily(String(session.kind || '').replace(/-resume$/, ''))) return;
    // 别的原生身份（子进程继承了环境变量）不是这条会话的信号。
    if (session.ccSessionId && parsed.claudeSessionId && parsed.claudeSessionId !== session.ccSessionId) return;
    const cc = String(parsed.claudeSessionId || '') || session.ccSessionId || null;
    if (event === 'pre-compact' || (event === 'session-start' && parsed.source === 'compact')) {
      sessionManager.emit?.('claude-local-command-ack', {
        sessionId: parsed.sessionId, command: 'compact', phase: event === 'pre-compact' ? 'start' : 'end', cycleId: parsed.promptId || null,
        args: event === 'pre-compact' && typeof parsed.customInstructions === 'string' ? parsed.customInstructions : null, trigger: parsed.trigger || null,
      });
      return;
    }
    if (event === 'session-start') {
      const autoResume = getAutoResume();
      if (autoResume && !channelSwitchInProgress(parsed.sessionId)) autoResume.onCliStarted(parsed.sessionId, { ccSessionId: cc, source: parsed.source || null, at, forkedFrom: null });
      return;
    }
    feedTurnSignal(event, parsed, cc, at);
    const softCompact = getSoftCompact();
    if (event === 'stop' && softCompact) {
      Promise.resolve(softCompact.onStop(parsed.sessionId, { transcriptPath: parsed.transcriptPath, lastAssistantMessage: parsed.lastAssistantMessage, stoppedAt: at }))
        .catch(error => logger.warn?.('[soft-compact] stop failed:', error && error.message));
    }
  }

  // 结构化 Claude 不一定绑定过 transcriptPath：按原生 id 与工作目录推算它必写的那份记录（存在才算）。
  function structuredClaudeTranscriptPath(s) {
    if (!s || s.runtimeBackend !== 'claude-stream-json' || !s.ccSessionId || !s.cwd || typeof projectSlug !== 'function') return null;
    try {
      const configDir = s.claudeConfigDir || path.join(os.homedir(), '.claude');
      const file = path.join(configDir, 'projects', projectSlug(s.cwd), s.ccSessionId + '.jsonl');
      return exists(file) ? file : null;
    } catch { return null; }
  }

  // hub session resolve（负责人代处置结果不明，评审 P0-7）：控制器按 unknownId+epoch 做 CAS。
  // 带 card（通知里给的 unknownId）就只处置那一张，换了新卡会被拒；不带就处置当前这一张。没有待处置项回 noop。
  async function resolveUnknownFor(id, action, card = null) {
    const c = sessionManager.getChannelController?.();
    if (!c?.has?.(id)) return { ok: false, error: '这个会话没有用结构化主通道' };
    const tool = c.getState(id)?.unknownTool;
    if (!tool) return { ok: true, noop: true };
    if (card && card !== tool.unknownId) return { ok: false, stale: true, error: '这张卡已过期：会话现在卡在另一步，请先 hub session read 看最新再处置' };
    return c.resolveUnknown(id, action, { unknownId: tool.unknownId, epoch: tool.epoch });
  }

  return { resolveUnknownFor, channelSwitchInProgress, promptPendingOrChannelHeld, cliExited, feedTurnSignal, feedStructuredHook, structuredClaudeTranscriptPath };
}

module.exports = { createChannelCollabWiring };
