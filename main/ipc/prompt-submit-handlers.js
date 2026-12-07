'use strict';
const LT = require('../../core/latency-trace'); // HUB_LATENCY_TRACE=1 才打点
// main/ipc/prompt-submit-handlers.js
// 普通会话「下方输入框 → PTY」的闭环发送（2026-09-03）。
//
// 在此之前这条路是**开环**的：renderer 写完 bracketed paste 之后，在 700/900/1100ms
//   三个固定时刻盲发 \r，发完就不管了。长 prompt 时 node-pty 的 inSocket 队列还没排空，
//   三个 \r 全被并进 BP_END 那一块当粘贴尾巴吃掉 —— 内容躺在 CLI 输入框里折叠成
//   [Pasted text +N lines]，没人再按一次回车，也没有任何 UI 提示，用户干等。
//
// 项目里其他调用方早就不走裸 'terminal-input' 了（study-handlers.js 那条注释写得很清楚），
//   这里把最后一条裸路径也接进去，普通会话与群聊从此共用同一套：
//     分块投喂 → 体积自适应 settle（等折叠标记出现就提前收工）→ 单发 \r
//     → 等 Claude UserPromptSubmit / Codex task_started 语义确认 → 缺确认才补一次回车
//     → 仍无确认就如实返回 stuck，由前端亮「补发」按钮。
//
// 非 paste-sensitive 的会话（powershell 等宿主 shell）保持原来的 text + '\r' 直写：
//   它们没有 paste-detect，走 sendToPty 只会白白吃掉几秒等待。

const { isPasteSensitive, isClaudeFamily, isCodexCliKind } = require('../../core/ai-kinds.js');
const groupChatWatcher = require('../../core/group-chat-watcher.js');
const { PromptSubmissionReceipts } = require('../../core/prompt-submission-receipts.js');

// 每个会话串行化。用户连按两下回车时两次 sendToPty 会并发写同一个 PTY，
//   分块投喂下两条 payload 会交错成一团乱码 —— 这是分块引入的新风险，入口挡掉。
const _queues = new Map();

function enqueue(sessionId, task) {
  const prev = _queues.get(sessionId) || Promise.resolve();
  // task 内部自己 catch，所以链上不会有 rejection；仍加 catch 兜底防队列断裂。
  const next = prev.then(task);
  const tail = next.catch(() => {});
  _queues.set(sessionId, tail);
  // 队尾还是自己时才摘链，否则会把排在后面的人一起丢掉。
  tail.then(() => {
    if (_queues.get(sessionId) === tail) _queues.delete(sessionId);
  });
  return next;
}

function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).find(x => String(x || '').trim());
  return line ? line.slice(0, 160) : '';
}

function supportsMessageReceipt(kind, text) {
  // Native slash commands need not create a user-message record (e.g. /goal
  // writes a goal update). Keep their existing CLI submission contract.
  return (isClaudeFamily(kind) || isCodexCliKind(kind) || /^gemini(?:-resume)?$/i.test(String(kind || '')) || require('../../core/acp-profiles').isAcpKind(kind)) && !String(text).trimStart().startsWith('/');
}

const LATE_LOCAL_ACK_MAX_MS = 10 * 60 * 1000;

// 结构化（原生）Claude 输入框里的 `/effort <档>`（2026-12-03 负责人 #206：发完思考档仍显示「低」）：命令照旧走原路径
// （交接 fence、断线重连、待发箱、运行中排队都不变），引擎回报「Set effort level to <档>」后，把 Hub 元数据（界面按钮）
// 和重连用的 --effort 跟上——与思考档按钮落到同一结果。只同步 Hub 重启时能沿用的档位；auto、ultracode 照旧只交给引擎
// （session-manager 的 CLAUDE_EFFORT_LEVELS 不认它们，记进元数据重启后会变成 max，审查 12-03）。
function syncNativeEffortFromCommand({ session, text, result, sessionManager, sendToRenderer, logger = console }) {
  if (!session || !/^claude(?:-resume)?$/.test(session.kind || '')) return null;
  const native = sessionManager.getNativeClaude?.(session.id);
  if (!native) return null;
  const m = /^\/effort\s+(low|medium|high|xhigh|max)\s*$/i.exec(String(text || '').trim());
  if (!m || result?.ok === false) return null;
  const level = m[1].toLowerCase();
  if (!new RegExp('set effort level to ' + level + '(?![a-z])', 'i').test(String(result?.commandOutput || ''))) return null;
  try {
    native.noteEffort?.(level);
    const updated = sessionManager.updateSessionMeta(session.id, { effort: level });
    if (updated) sendToRenderer('session-updated', { session: updated });
    return level;
  } catch (error) { logger.warn('[prompt-submit] /effort meta sync failed:', error && error.message); return null; }
}

// 模型选择器、自动改名、卡片重发、群聊广播不带 memoryIndex；团队消息、会话转达、Hub 注入与续跑没有界面事件。按来源判定，不看文本。
function isUserMessageSent(event, request, result) {
  return !!event && request?.memoryIndex === true && !!request.sessionId
    && !!result && result.ok !== false && !result.notSent && !result.blocked;
}

function registerPromptSubmitIpc(ipcMain, deps) {
  const {
    sessionManager,
    transcriptTap,
    sendToRenderer = () => {},
    logger = console,
  } = deps;

  // 评审 N7：发送前的原生恢复（断线重连 + 核对）对受管会话交给控制器串行做，不和交接 / 兜底并发；
  // 控制器忙或写入方不是结构化时抛 channel-busy，下面的 catch 进待发箱。
  const prepareNative = (sessionId, native) => {
    const controller = sessionManager.isChannelManaged?.(sessionId) ? sessionManager.getChannelController?.() : null;
    const prepare = () => native.prepareForNewPrompt?.();
    return typeof controller?.prepareStructuredSend === 'function' ? controller.prepareStructuredSend(sessionId, prepare) : prepare();
  };

  // P0-2：ACP 系（Antigravity / 千问等）上一条结果不明时，后端拒发一切新消息。用户亲手发新话、连接正常、
  // 当前确实没有在跑的回合：把旧回执记成「已核对」（只解锁，绝不重发旧消息），新话照常发出。其他来源不碰。
  const releaseAcpUnknownForUser = (sessionId, native) => {
    const backend = sessionManager.getSession?.(sessionId)?.runtimeBackend;
    if (!require('../../core/agent-runtime-mode').isAcpFamily(backend)) return false;
    const r = native.runtime;
    if (native.active || r?.connection !== 'connected' || r?.submission?.status !== 'unknown' || !r.submission.id
        || typeof native.reviewUnknownSubmission !== 'function') return false;
    native.reviewUnknownSubmission(r.submission.id, r.epoch);
    logger.log?.(`[prompt-submit] ${sessionId.slice(0, 8)} user sent a new prompt; released prior unknown submission (not resent)`);
    return true;
  };

  // 修订 4 第 3 条：原生会话的审批、配置、重连也校验写权——交接进行中或写权已交给终端时拒绝，不碰旧句柄。
  const channelGate = sessionId => {
    try { return sessionManager.getChannelController?.().inputGate(sessionId, 'structured') || { ok: true }; }
    catch { return { ok: true }; }
  };
  const handleGated = (name, handler) => ipcMain.handle(name, (event, request = {}) => {
    // 只读观看的会话不能经 IPC 批准、停止、改设置（界面按钮已禁用，这里在主进程再拦一道；只读的核对查看放行）。
    if (!/inspect/.test(name) && require('../../core/session-observer-policy').isSessionViewer(sessionManager.getSession?.(request?.sessionId))) {
      return { ok: false, error: '只读观看，不能操作这个会话', viewerBlocked: true };
    }
    const gate = channelGate(request?.sessionId);
    if (!gate.ok) return { ok: false, error: gate.reason, channelBlocked: true };
    return handler(event, request);
  });

  let nativeDraftStore;
  for (const operation of ['read', 'save']) {
    ipcMain.handle('native-draft:' + operation, (_event, request = {}) => {
      const session = sessionManager.getSession(request.sessionId);
      // 草稿按 Hub 会话 id 持久化：所有带输入框的会话共用同一份草稿库（结构化 / PTY / 其他 CLI），
      // 点开休眠会话时读草稿被拒，输入框挂红字「当前会话不支持草稿持久化」且唤醒后也不消失）。
      // 只有纯终端（PowerShell 等，没有输入框）不走草稿库。
      if (session?.kind === 'powershell') {
        return { ok: false, error: '终端会话没有输入框草稿' };
      }
      try {
        nativeDraftStore ||= new (require('../../core/native-draft-store').NativeDraftStore)();
        const record = operation === 'read' ? nativeDraftStore.read(request.sessionId)
          : nativeDraftStore.save(request.sessionId, request.text, request.revision);
        if (operation === 'save' && String(request.text || '').trim()) { try { deps.onUserDraft?.(request.sessionId); } catch {} }
        return { ok: true, record };
      } catch (error) {
        return { ok: false, error: error.message, code: error.code || null };
      }
    });
  }

  handleGated('claude-native:set-model', async (_event, request = {}) => {
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native || !require('../../core/model-options').isClaudeModelSelection(request.modelId)) {
      return { ok: false, error: '无法为当前 Claude 会话选择该模型' };
    }
    try {
      await native.setModel(request.modelId);
      const currentModel = { id: request.modelId, displayName: request.modelId };
      const updated = sessionManager.updateSessionMeta(request.sessionId, { currentModel });
      if (!updated) throw new Error('模型已切换，但 Hub 元数据保存失败');
      sendToRenderer('session-updated', { session: updated });
      return { ok: true, model: currentModel };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  // The thinking chip: the engine confirms the level, then Hub metadata follows.
  handleGated('claude-native:set-effort', async (_event, request = {}) => {
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
    try {
      const result = await native.setEffort(request.effort);
      const updated = sessionManager.updateSessionMeta(request.sessionId, { effort: result.effort });
      if (!updated) throw new Error('思考档已切换，但 Hub 元数据保存失败');
      sendToRenderer('session-updated', { session: updated });
      return { ok: true, result };
    } catch (error) { return { ok: false, error: error.message }; }
  });

  // Plan-mode banner: the same "切回默认模式" Codex offers, over Claude's own
  // permission-mode control frame.
  handleGated('claude-native:set-permission-mode', async (_event, request = {}) => {
    const native = sessionManager.getNativeClaude?.(request.sessionId);
    if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
    try { return { ok: true, result: await native.setPermissionMode(request.mode) }; }
    catch (error) { return { ok: false, error: error.message }; }
  });

  for (const action of ['respond', 'interrupt']) {
    handleGated('claude-native:' + action, async (_event, request = {}) => {
      const native = sessionManager.getNativeClaude?.(request.sessionId);
      if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
      try {
        if (action === 'interrupt') require('../../core/hub-assistant/user-input-marks').markTerminal(request.sessionId, '\x1b'); // 停止意图（#234 必改 2）
        const result = action === 'respond' ? await native.respond(request.requestId, request.decision,
          { epoch: request.epoch, submissionId: request.submissionId })
          : await native.interrupt({ userStop: true }); // 用户点停止：排着的本人原话撤回并放回输入框
        return { ok: true, result };
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }

  for (const action of ['reconnect', 'inspect-recovery', 'reconcile', 'reconcile-history']) {
    handleGated('claude-native:' + action, async (_event, request = {}) => {
      const native = sessionManager.getNativeClaude?.(request.sessionId);
      if (!native) return { ok: false, error: 'Claude 原生连接不存在' };
      try {
        if (action === 'reconnect') {
          const gate = sessionManager.beginChannelRestart?.(request.sessionId, 'reconnect') || { ok: true };
          if (!gate.ok) return { ok: false, error: gate.message, channelBusy: true };
          // m18：reconnect 占的重启锁必须释放，否则 restarting 永不清，自动兜底/手动切换永久被拒。
          try { await native.reconnect(); } finally { sessionManager.endChannelRestart?.(request.sessionId); }
        }
        if (action === 'reconcile') await native.reconcile(request.identity || {});
        // 输入框上那个「核对上次任务」按钮：和连上后的自动核对同一条路，
        // 只读原生历史、只登记不重发。群聊席位的人工关卡就靠这一条解开。
        if (action === 'reconcile-history') await native.reconcileFromHistory({ source: 'user' });
        return { ok: true, runtime: native.runtime, records: native.recoveryRecords() };
      } catch (error) { return { ok: false, error: error.message }; }
    });
  }

  // 「补发」按钮要重放原文，所以记住每个会话最后一次提交的 prompt。
  //   每会话只留最后一条，且只在内存里 —— 不做持久化，prompt 可能含敏感内容。
  const lastPromptBySid = new Map();
  const latestRequestBySid = new Map();
  const receipts = new PromptSubmissionReceipts(payload => {
    try { sendToRenderer('session:prompt-receipt', payload); }
    catch (error) { logger.warn('[prompt-submit] receipt broadcast failed:', error && error.message); }
    try { deps.onPromptReceipt?.(payload); }
    catch (error) { logger.warn('[prompt-submit] receipt observer failed:', error && error.message); }
  });
  const normalizeAssistantReceipt = event => {
    const session=sessionManager.getSession(event.sessionId||event.hubSessionId);
    if(session?.kind!=='claude'||!['hub-assistant','hub-photo-assistant'].includes(session.purpose))return event;
    return {...event,text:require('../../core/assistant-context-display').assistantSubmissionText(event.text,session.purpose)};
  };
  const observePrompt = event => {
    // Literal user-authored tags must still match as submitted. Only after raw
    // matching fails, and only for a bound Claude session, try its native paste
    // envelope against the exact pending body. Whitespace loss stays a mismatch.
    if (typeof event?.rawText === 'string' && event.rawText && event.rawText !== event.text
      && receipts.observe(normalizeAssistantReceipt({ ...event, text: event.rawText }))) return true;
    if (receipts.observe(normalizeAssistantReceipt(event))) return true;
    const session = sessionManager.getSession(event.sessionId || event.hubSessionId);
    if (!/^(?:claude|deepseek-claude)(?:-resume)?$/.test(session?.transcriptKind || session?.kind || '')) return false;
    const { unwrapClaudePasteEnvelope } = require('../../core/prompt-submission-receipts');
    const text = unwrapClaudePasteEnvelope(event.text);
    return text !== event.text && receipts.observe({ ...event, text });
  };
  const onTranscriptPrompt = event => observePrompt(event);
  const onProviderPrompt = event => {
    // Native UserPromptSubmit carries the actual body. Codex can write its
    // matching rollout UserMessage much later than the bounded submit wait.
    if (!['claude-user-prompt-submit', 'codex-user-prompt-submit'].includes(event?.signalSource)) return;
    if (typeof event?.prompt !== 'string') return;
    observePrompt({ ...event, text: event.prompt });
  };
  transcriptTap?.on('prompt-submitted', onTranscriptPrompt);
  sessionManager.on?.('agent-turn-started', onProviderPrompt);

  // sessionManager 没有 close/exit 事件（只 emit output / session-updated /
  //   agent-turn-started / managed-launch），所以不挂监听，改成每次发送时顺手扫一遍：
  //   getSession 返回 null 的就是已经没了的会话。会话数是几十量级，代价可忽略。
  // 直接进待发箱，断线后的恢复只由控制器做。
  function channelHold(id, native) {
    if (!sessionManager.isChannelManaged?.(id)) return null;
    const controller = sessionManager.getChannelController();
    const state = controller.getState(id);
    if (!state) return null;
    const disconnected = ['disconnected', 'closed', 'failed'].includes(native?.runtime?.connection);
    if (controller.isBusy(id) || state.phase !== 'active' || (state.channel === 'structured' && disconnected)) return controller;
    // W-B：Codex 热附着时两边同活，卡片发话直接走 app-server；只有某一边回合在跑才排到这一轮结束。
    if (state.channel === 'pty-attached' && controller.attachedTurnActive?.(id)) return controller;
    return null;
  }
  // 终审 P1-2：交接失败（phase=failed）时不假排队（没有任何恢复会来发它），明确拒收；排队保留附件，
  // 非界面来源等真正送出再回执（与 sendWithMemory 同一时限）。
  function holdSubmit(held, sessionId, text, request, clientSubmissionId) {
    if (held.getState(sessionId)?.phase === 'failed') {
      return { ok: false, notSent: true, error: 'channel-failed', message: '通道交接失败，这条没有发出；请点「强制用终端打开」后再发' };
    }
    const source = request.channelSource || 'auto';
    if (held.getState(sessionId)?.channel === 'pty-attached' && held.getState(sessionId)?.phase === 'active' && held.queueWhileAttachedTurn) {
      const queued = held.queueWhileAttachedTurn(sessionId, text, source, { clientSubmissionId,
        ...(Array.isArray(request.attachments) && request.attachments.length ? { attachments: request.attachments } : {}),
        ...(request.viewOrigin ? { viewOrigin: request.viewOrigin } : {}) });
      // agy #1914 P1-5：非界面来源（组队 / 群聊 / 续跑）等它真正发出再回执，与恢复排队同一时限。
      if (source !== 'user') {
        const collab = require('../../core/channel-collab');
        if (collab.isChannelQueued(queued)) return collab.waitQueuedDelivery(sessionManager, sessionId, queued, { timeoutMs: 45_000 });
      }
      return queued;
    }
    return held.queueForRecovery(sessionId, text, source, { clientSubmissionId,
      ...(Array.isArray(request.attachments) && request.attachments.length ? { attachments: request.attachments } : {}),
      ...(source !== 'user' ? { awaitChannelMs: 45_000 } : {}) }, '通道正在恢复');
  }
  function pruneClosedSessions() {
    for (const sid of lastPromptBySid.keys()) {
      if (!sessionManager.getSession(sid)) {
        lastPromptBySid.delete(sid);
        latestRequestBySid.delete(sid);
      }
    }
    receipts.prune(sid => !!sessionManager.getSession(sid));
  }

  function resolveKind(sessionId) {
    const session = sessionManager.getSession(sessionId);
    if (!session) return null;
    return session.transcriptKind || session.kind || null;
  }

  // 梦境索引只随用户亲手输入的消息附带（renderer 显式传 memoryIndex:true）；
  //   群聊派发、会议、扩展研究、定时任务等自动 prompt 一律原样发送。
  const CHANNEL_QUEUE_WAIT_MS = 45_000;
  function sendWithMemory(request, sessionId, text, kind, options) {
    const memory = sessionManager.memoryService;
    // 界面亲手输入记 user，其余进程内调用方（自动续跑、助理工具）记 auto。
    const channelSource = ['user', 'group', 'auto'].includes(request.channelSource) ? request.channelSource : 'auto';
    // 非界面来源：交接期间排进待发箱的，等它真正发出再回执（交接总时限 20 秒，留足余量）。
    const awaitChannelMs = channelSource === 'user' ? 0 : CHANNEL_QUEUE_WAIT_MS;
    // W-B：在哪发走哪——界面告诉控制器这句是从卡片还是从真实终端视图发的。
    const viewOrigin = ['card', 'terminal'].includes(request.viewOrigin) ? request.viewOrigin : null;
    const send = body => groupChatWatcher.sendToPty(sessionId, body, kind, { ...options, channelSource, ...(viewOrigin ? { viewOrigin } : {}), ...(awaitChannelMs ? { awaitChannelMs } : {}) });
    if (request.memoryIndex !== true || !memory) return send(text);
    return memory.withIndex(sessionId, text, kind, options, send);
  }

  // 结构化 Claude 的送达回执（2026-11-30）：引擎回显或历史核对到这条输入 = 已确认，与终端路径 receipt.status==='confirmed' 同义。
  // 正忙时先排队记 queued；真正写进引擎并回显后，main 的 submission-accepted 事件再补发「已确认」（onPromptReceipt）。
  const withStructuredReceipt = (sessionId, clientSubmissionId, _native, result) => {
    if (!result || typeof result !== 'object' || !clientSubmissionId || result.receipt) return result;
    // 只认这一次返回值自己的状态（审查 P1-1）：同一编号换了正文会被引擎拒收，不能从旧记录读出「已送达」。
    if (result.ok === false || result.notSent || result.contentMismatch) return result;
    if (result.submissionId && result.submissionId !== clientSubmissionId) return result;
    const status = ['accepted', 'completed', 'failed', 'interrupted'].includes(result.status) ? 'confirmed'
      : (result.status === 'queued' || result.sendStatus === 'queued') ? 'queued' : null;
    if (!status) return result;
    return { ...result, receipt: { sessionId, clientSubmissionId, status,
      acknowledgementSource: status === 'confirmed' ? 'claude-stream-json' : null, turnId: result.userMessageId || null } };
  };

  const sendPrompt = async (_event, request = {}) => {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    let text = typeof request.text === 'string' ? request.text : '';
    if (!sessionId || !text) return { ok: false, error: 'bad-request' };
    const kind = resolveKind(sessionId);
    if (!kind) return { ok: false, error: 'no-session' };
    // Host-provided context preparation happens before receipt fingerprints and
    // before the first PTY write, for both the UI and assistant tool callers.
    // Local commands retain their native meaning and do not receive context.
    if (typeof deps.preparePrompt === 'function' && !text.trimStart().startsWith('/')) {
      try {
        const prepared = await deps.preparePrompt(request, sessionManager.getSession(sessionId));
        if (prepared) request = { ...request, ...prepared, sessionId };
        text = request.text;
        if (typeof text !== 'string' || !text.trim()) throw new Error('准备后的消息为空');
      } catch (error) {
        return { ok: false, notSent: true, error: 'prompt-context-failed', message: error.message };
      }
    }

    if (sessionManager.getNativeClaude?.(sessionId)) {
      return enqueue(sessionId, async () => {
        const native = sessionManager.getNativeClaude(sessionId);
        const held = channelHold(sessionId, native);
        if (held) return holdSubmit(held, sessionId, text, request, request.clientSubmissionId);
        try {
          await prepareNative(sessionId, native);
          if (sessionManager.getNativeClaude(sessionId) !== native) throw new Error('会话已变化，未发送');
        }
        catch (error) {
          const queued = sessionManager.isChannelManaged?.(sessionId)
            ? sessionManager.getChannelController().queueForRecovery(sessionId, text, request.channelSource || 'auto',
              { clientSubmissionId: request.clientSubmissionId }, error.message) : null;
          if (queued) return queued;
          return {ok:false,notSent:true,error:'native-recovery-failed',message:error.message};
        }
        try {
          return withStructuredReceipt(sessionId, request.clientSubmissionId, native, await sendWithMemory(request, sessionId, text, kind, {
            clientSubmissionId: request.clientSubmissionId, attachments: request.attachments,
            // 原生 Claude 分支同样贯通写入前复核（返工单 2 第 2 条）。
            ...(typeof request.shouldWrite === 'function' ? { shouldWrite: request.shouldWrite } : {}),
            ...(typeof request.beforeWrite === 'function' ? { beforeWrite: request.beforeWrite } : {}),
          }));
        } catch (error) {
          // A write that reached the engine but lost its confirmation is not a
          // failed send: it may be running, and Main publishes the late receipt.
          const record = request.clientSubmissionId ? native.records?.get(request.clientSubmissionId) : null;
          const unconfirmed = record?.writeStarted === true && !['rejected', 'content-mismatch'].includes(record.status);
          return { ok: false, error: error.code || 'native-send-failed', message: error.message,
            ...(unconfirmed ? { unconfirmed: true } : {}), ...(error.notSent && !unconfirmed ? { notSent: true } : {}) };
        }
      });
    }

    // 宿主 shell：没有 paste-detect，直写最快也最准。
    if (!isPasteSensitive(kind) && !sessionManager.getNativeSession?.(sessionId)) {
      sessionManager.writeToSession(sessionId, `${text}\r`);
      return { ok: true, sendStatus: 'ok', mode: 'plain-shell', kind };
    }

    pruneClosedSessions();
    const clientSubmissionId = typeof request.clientSubmissionId === 'string'
      ? request.clientSubmissionId.slice(0, 160) : '';
    latestRequestBySid.set(sessionId, clientSubmissionId);
    lastPromptBySid.set(sessionId, text);
    return enqueue(sessionId, async () => {
      const native = sessionManager.getNativeCodex?.(sessionId);
      // 终审 P1-2：Antigravity（agy-acp）不是 getNativeCodex 能取到的，也要先过 channelHold。
      const holdNative = native || sessionManager.getNativeSession?.(sessionId) || null;
      const held = holdNative ? channelHold(sessionId, holdNative) : null;
      if (held) return holdSubmit(held, sessionId, text, request, clientSubmissionId);
      try {
        if (native) await prepareNative(sessionId, native);
        else if (holdNative && request.channelSource === 'user') releaseAcpUnknownForUser(sessionId, holdNative);
        if (native && sessionManager.getNativeCodex(sessionId) !== native) throw new Error('会话已变化，未发送');
      }
      catch (error) {
        const queued = native && sessionManager.isChannelManaged?.(sessionId)
          ? sessionManager.getChannelController().queueForRecovery(sessionId, text, request.channelSource || 'auto',
            { clientSubmissionId }, error.message) : null;
        if (queued) return queued;
        return { ok:false, notSent:true, error:error.code || 'native-recovery-failed', message:error.message };
      }
      const receipt = clientSubmissionId && supportsMessageReceipt(kind, text)
        ? receipts.begin(sessionId, clientSubmissionId, text, Date.now(), {nativeOnly:!!(sessionManager.getNativeSession?.(sessionId) || sessionManager.getNativeCodex?.(sessionId))}) : null;
      // PTY Claude 的 /clear、/compact：以各自的确认事件收尾，而不是等一个永远不会来的开工信号。
      const identitySwitch = require('../../core/claude-identity-switch');
      const localCommand = /^claude/.test(String(kind)) ? identitySwitch.claudeLocalCommand(text) : null;
      const clearObserver = localCommand
        && require('../../core/agent-runtime-mode').isPtyAgentSession(sessionManager.getSession(sessionId))
        ? identitySwitch.observeClaudeLocalCommand(sessionManager, sessionId, localCommand,
          require('../../core/claude-local-command-acks').parseLocalCommand(text).args) : null;
      let awaitLateLocalAck = false;
      try {
        // requireReady:false —— 输入框就摆在用户面前，CLI 已经在跑；
        //   再走一次 60s 冷启动 ready 轮询会把「打完字立刻发」变成有时干等几十秒。
        const result = await sendWithMemory(request, sessionId, text, kind, {
          requireReady: request.waitForCliReady === true || sessionManager.getSession(sessionId)?.purpose === 'hub-assistant', submissionReceipt: receipt,
          clientSubmissionId, attachments:request.attachments,
          ...(clearObserver ? { localCommandObserver: clearObserver } : {}),
          // 进程内调用方（自动续跑）可带 shouldWrite：等 CLI 就绪后、写入输入框前再问一次还发不发。
          ...(typeof request.shouldWrite === 'function' ? { shouldWrite: request.shouldWrite } : {}),
            ...(typeof request.beforeWrite === 'function' ? { beforeWrite: request.beforeWrite } : {}),
        });
        if (receipt) receipts.finish(receipt, result || { ok: false });
        if (!result || result === false) {
          return { ok: false, error: 'send-failed', kind };
        }
        const sendStatus = (result && result.sendStatus) || 'ok';
        // /clear、/compact 的确认在期限内没来：回车已经写进去了，结果是「未知」而不是「失败」。
        // 观察者不销毁，转入迟到确认：/compact 期间提交的 /clear 要等压缩结束才执行。
        const localAckPending = !!clearObserver && result.acknowledgementSource === 'local-command' && result.ok === false;
        awaitLateLocalAck = localAckPending && !!clientSubmissionId;
        if (sendStatus === 'stuck') {
          logger.warn(`[prompt-submit] ${kind}(${sessionId.slice(0, 8)}) prompt not acknowledged; renderer will offer manual resend`);
          // 后台会话没有界面补发：交给前台的会话健康检查（已送达检查点）提前核对、必要时补发一次。
          // noStuckRecovery（自动续跑）：送达不明只标「需核对」，不交给健康检查补发。
          if (request.noStuckRecovery !== true) { try { deps.onSubmitStuck?.({ sessionId, clientSubmissionId, kind }); } catch (error) { logger.warn('[prompt-submit] stuck hook failed:', error.message); } }
        }
        return {
          ...(localAckPending ? { unconfirmed: true } : {}),
          ok: result.ok !== false && sendStatus !== 'content-mismatch',
          kind,
          sendStatus,
          mode: result.mode || 'closed-loop',
          enterAttempts: result.enterAttempts ?? null,
          acknowledgementSource: result.acknowledgementSource || null,
          ...(typeof result.commandOutput === 'string' ? { commandOutput: result.commandOutput } : {}),
          ...(result.message ? {message:result.message} : {}),
          ...(result.error ? {error:result.error} : {}),
          // 返回而非抛出的明确原因码（如冷启动就退回宿主 Shell 的 cli-exited）：组队据此当场重启（W5）。
          ...(result.code ? {code:result.code} : {}),
          // 明确没执行（例如 Codex 收尾中拒绝斜杠命令）：渲染层据此退回原文、不亮「补发」。
          ...(result.notSent ? {notSent:true} : {}),
          // 千问 / GLM 超时报 {ok:false,unconfirmed:true}：结果未知，不能被渲染层当成失败。
          ...(result.unconfirmed ? {unconfirmed:true} : {}),
          ...(result.threadId ? {threadId:result.threadId,turnId:result.turnId} : {}),
          ...(result.queued ? {queued:true,outboxId:result.outboxId,holdReason:result.holdReason} : {}),
          ...(result.needsTerminal ? {needsTerminal:true,command:result.command} : {}),
          ...(receipt ? { receipt: receipts.snapshot(receipt) } : {}),
        };
      } catch (error) {
        if (receipt) receipts.finish(receipt, { ok: false });
        logger.warn('[prompt-submit] send threw:', error && error.message);
        // 保留 code（如发前退壳 cli-exited，组队据此当场重启自愈，W5）与送达不明标记，不让调用方误判。
        return { ok: false, error: 'send-threw', message: error && error.message, kind, ...(error?.notSent ? {notSent:true} : {}),
          ...(error?.code ? { code: error.code } : {}), ...(error?.written ? { written: true } : {}), ...(error?.unconfirmed ? { unconfirmed: true } : {}) };
      } finally {
        if (awaitLateLocalAck) armLateLocalCommandAck(clearObserver, sessionId, clientSubmissionId, localCommand);
        else clearObserver?.dispose();
      }
    });
  };

  // 迟到确认只收敛这一条提交：renderer 按 clientSubmissionId 匹配回执，之后另一条真正
  // 失败的提交不受影响。从不自动重发。最长等 10 分钟。
  function armLateLocalCommandAck(observer, sessionId, clientSubmissionId, command) {
    const expire = setTimeout(() => observer.dispose(), LATE_LOCAL_ACK_MAX_MS);
    expire.unref?.();
    observer.onConfirm(() => setTimeout(() => {
      clearTimeout(expire);
      observer.dispose();
      logger.log?.(`[prompt-submit] late /${command} confirmation for ${sessionId.slice(0, 8)}; clearing its resend prompt`);
      try { sendToRenderer('session:prompt-receipt', { sessionId, clientSubmissionId, status: 'confirmed', source: 'late-local-command-ack' }); }
      catch (error) { logger.warn('[prompt-submit] late receipt broadcast failed:', error && error.message); }
      try {
        const store = deps.commandTranscriptStore || require('../../core/command-transcript-store').commandTranscriptStore();
        store.finish(sessionId, clientSubmissionId, { ok: true, sendStatus: 'ok', mode: 'closed-loop', acknowledgementSource: 'late-local-command' });
        sendToRenderer('session:command-updated', { sessionId });
      } catch (error) { logger.warn('[prompt-submit] late command history update failed:', error && error.message); }
    }, 0));
  }

  const assistantSubmissions = new Set();
  const submitPrompt = async (event, request = {}) => {
    if (LT.enabled) LT.trace('ipc-send-prompt', { sid: request.sessionId, csid: request.clientSubmissionId });
    if (event) { try { deps.onUserSubmit?.(request.sessionId); } catch {} request = { ...request, channelSource: 'user' }; }
    const session = sessionManager.getSession(request.sessionId);
    // W-A：破坏性 / 换线程斜杠命令（/logout /exit /resume、Codex 与 ACP 的 /new /fork /clear 等）在送控制器、进待发箱之前统一拦下，
    // 冷接 / 热接到终端后也一样（core/slash-command-route.js blockedForSession）。明确没发出，渲染层把原文留在输入框并显示说明。
    const blockedSlash = require('../../core/slash-command-route').blockedForSession(session, request.text,
      { source: request.channelSource || (event ? 'user' : 'auto') });
    if (blockedSlash) return { ok: false, notSent: true, blocked: true, error: 'slash-blocked', message: blockedSlash };
    const native = session && (require('../../core/agent-runtime-mode').isStructuredBackend(session.runtimeBackend)
      || sessionManager.getNativeSession?.(request.sessionId) || sessionManager.getNativeCodex?.(request.sessionId)
      || sessionManager.getNativeClaude?.(request.sessionId));
    const aiSession = native || (session && isPasteSensitive(session.transcriptKind || session.kind));
    if (!aiSession || typeof request.text !== 'string' || !request.text.trimStart().startsWith('/')) {
      if (!['hub-assistant','hub-photo-assistant'].includes(session?.purpose)) return sendPrompt(event, request);
      // Reserve before any async context work. A second submit must not replace
      // the first request's tool authority while its PTY receipt is pending.
      if (assistantSubmissions.has(request.sessionId)) return { ok: false, notSent: true,
        error: 'assistant-submission-pending', message: '助理正在提交上一条消息，草稿已保留' };
      assistantSubmissions.add(request.sessionId);
      try { return await sendPrompt(event, request); }
      finally { assistantSubmissions.delete(request.sessionId); }
    }
    const id = typeof request.clientSubmissionId === 'string' && request.clientSubmissionId
      ? request.clientSubmissionId.slice(0,160) : require('crypto').randomUUID();
    let store;
    try {
      store = deps.commandTranscriptStore || require('../../core/command-transcript-store').commandTranscriptStore();
      const record = store.begin(request.sessionId, id, request.text);
      if (record.duplicate) return record.result || { ok: false, sendStatus: 'stuck', message: '命令提交结果待确认，未重复执行' };
    } catch (error) { return { ok: false, error: 'command-history-failed', message: '命令未发送：' + error.message }; }
    const notify = () => {
      try { sendToRenderer('session:command-updated', { sessionId: request.sessionId }); }
      catch (error) { logger.warn('[command-history] broadcast failed:', error.message); }
    };
    notify();
    let result;
    const ptyEffort = ptyEffortCommand(session, request.text);
    try {
      if (ptyEffort) {
        // 与普通发送同一条按会话串行的队列，不和正在分块写入的消息交织；补发取到的是这条命令本身（审查 12-03）。
        lastPromptBySid.set(request.sessionId, request.text);
        const r = await enqueue(request.sessionId, () => setPtyClaudeEffortFor(request.sessionId, ptyEffort));
        result = { ok: r.ok, kind: session.kind, mode: 'local-command', enterAttempts: r.notSent ? 0 : 1,
          sendStatus: r.ok ? 'ok' : r.notSent ? 'rejected' : 'stuck',
          acknowledgementSource: r.ok ? 'claude-effort-transcript' : null, ...(r.message ? { message: r.message } : {}),
          ...(r.notSent ? { notSent: true } : {}), ...(r.unconfirmed ? { unconfirmed: true } : {}),
          ...(r.ok ? { commandOutput: '思考档已切到 ' + ptyEffort + '（仅本会话）' } : {}) };
      } else {
        result = await sendPrompt(event, { ...request, clientSubmissionId: id });
        // 结构化 Claude 里打 `/effort <档>`（2026-12-03 负责人 #206：发完思考档仍显示「低」）：命令照旧走原路径
        // （交接 fence、断线重连、待发箱、运行中排队都不变），引擎回报「Set effort level to <档>」之后，
        // 再把 Hub 元数据（界面按钮）和重连用的 --effort 跟上——与思考档按钮落到同一结果（审查 12-03）。
        syncNativeEffortFromCommand({ session, text: request.text, result, sessionManager, sendToRenderer, logger });
      }
    }
    catch (error) { result = { ok: false, error: 'command-failed', message: error.message }; }
    try { store.finish(request.sessionId, id, result); }
    catch (error) { result = { ...result, ok: false, message: '命令已提交，但结果保存失败；请核对后再操作：' + error.message }; }
    notify();
    return result;
  };
  ipcMain.handle('session:send-prompt', async (event, request = {}) => {
    const result = await submitPrompt(event, request);
    if (isUserMessageSent(event, request, result)) { try { deps.onUserMessage?.(request.sessionId); } catch {} }
    return result;
  });
  // 输入框 `!命令`（结构化会话的 bash 模式）：在会话工作目录本地跑，不经模型；结果由界面挂到下一条消息（core/bang-shell.js）。
  ipcMain.handle('session:run-shell', async (_event, request = {}) => {
    const session = sessionManager.getSession(request.sessionId);
    if (!session) return { ok: false, error: '会话不存在' };
    const command = String(request.command || '').trim();
    if (!command) return { ok: false, error: '命令为空' };
    const result = await require('../../core/bang-shell').runShell({ command, cwd: session.cwd });
    return { ok: true, ...result };
  });

  // PTY Claude 的推理档：经同一提交闭环发 /effort，以 transcript 确认后才落到会话元数据。
  // 按钮（claude-pty:set-effort）与输入框里直接打 `/effort <档>`（2026-12-03 负责人 #107：PTY 下 /effort max 2/2 报未提交）共用。
  async function setPtyClaudeEffortFor(sessionId, effort) {
    const session = sessionId ? sessionManager.getSession(sessionId) : null;
    if (!session || !/^claude(?:-resume)?$/.test(session.kind || '')
        || !require('../../core/agent-runtime-mode').isPtyAgentSession(session)) {
      return { ok: false, notSent: true, message: '只有终端运行的 Claude 会话走这条切换' };
    }
    if (session.status === 'running') return { ok: false, notSent: true, message: '当前回答仍在运行，请结束后再切换推理档' };
    const configDir = session.claudeConfigDir || require('path').join(require('os').homedir(), '.claude');
    // 还没发过消息时 hook 尚未上报路径：按 --session-id 与 cwd 推算 Claude 必写的那份记录。
    const transcriptPath = session.transcriptPath || (session.ccSessionId && session.cwd
      ? require('path').join(configDir, 'projects', require('../../core/claude-transcript-locator').projectSlug(session.cwd), session.ccSessionId + '.jsonl')
      : null);
    let written = false;
    const result = await require('../../core/claude-pty-effort').setPtyClaudeEffort({
      session: { ...session, transcriptPath }, effort, configDir,
      send: (text, observer) => { written = true; return require('../../core/group-chat-watcher').sendToPty(sessionId, text, session.kind,
        { requireReady: false, localCommandObserver: observer }); },
    });
    // 写入前就拒绝（档位无效、记录未绑定）是明确没发出；写入后没确认是结果未知，不能说成没发（审查 12-03）。
    if (!result.ok) return { ...result, ...(written ? { unconfirmed: true } : { notSent: true }) };
    const updated = sessionManager.updateSessionMeta(sessionId, { effort: result.effort });
    if (updated) sendToRenderer('session-updated', { session: updated });
    return { ok: true, result: { effort: result.effort } };
  }
  ipcMain.handle('claude-pty:set-effort', async (_event, request = {}) => {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    return setPtyClaudeEffortFor(sessionId, request.effort);
  });
  // 输入框里的 `/effort <档>`：终端 Claude 不为本地命令起一轮，等「开工信号」只会白等 9 秒、多按一次回车再报未提交。
  function ptyEffortCommand(session, text) {
    if (!session || !/^claude(?:-resume)?$/.test(session.kind || '')) return null;
    if (!require('../../core/agent-runtime-mode').isPtyAgentSession(session)) return null;
    if (sessionManager.getNativeClaude?.(session.id)) return null;
    const m = /^\/effort\s+(low|medium|high|xhigh|max)\s*$/i.exec(String(text || '').trim());
    return m ? m[1].toLowerCase() : null;
  }

  // 输入框「@ 引用文件」补全：列会话工作目录里的文件（core/at-file-index.js），只读；休眠未唤醒会话从持久化记录兜底读取工作目录。
  ipcMain.handle('session:list-files', async (_event, request = {}) => {
    const sid = String(request.sessionId || '');
    let session = sid ? sessionManager.getSession(sid) : null;
    if (!session?.cwd && sid) {
      try {
        const candidates = [
          deps.readSession?.(sid),
          require('../../core/session-store').loadSessionFile(sid),
          ...(require('../../core/state-store').load()?.sessions || []).filter(s => s && (s.hubId || s.id) === sid),
        ];
        session = candidates.find(s => s && s.cwd) || null;
      } catch {}
    }
    if (!session?.cwd) return { ok: false, files: [] };
    try {
      const files = await require('../../core/at-file-index').searchFiles(session.cwd, String(request.query || '').slice(0, 200), { limit: 30 });
      return { ok: true, cwd: session.cwd, files };
    } catch (error) { return { ok: false, error: error.message, files: [] }; }
  });

  // 「⚠ 未提交 · 补发」按钮。复用群聊那条手动补发路径：它会先用 prompt 首行指纹
  //   判断原文是否还留在输入框里 —— 在 → 只补回车；不在 → 整条重写再提交。
  //   直接盲发回车会在「原文其实没进去」时提交一个空输入框。
  ipcMain.handle('session:resend-prompt', async (_event, request = {}) => {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId : '';
    if (!sessionId) return { ok: false, error: 'bad-request' };
    if (sessionManager.getNativeClaude?.(sessionId)) {
      return { ok: false, error: 'native-reconciliation-required', message: '请先核对原生会话记录；不会通过补回车重发' };
    }
    const kind = resolveKind(sessionId);
    if (!kind) return { ok: false, error: 'no-session' };
    const prompt = lastPromptBySid.get(sessionId);
    if (!prompt) return { ok: false, error: 'no-prompt' };
    return enqueue(sessionId, async () => {
      try {
        if (request.clientSubmissionId && supportsMessageReceipt(kind, prompt)) {
          const receipt = receipts.get(sessionId);
          if (!receipt || receipt.clientSubmissionId !== request.clientSubmissionId
              || latestRequestBySid.get(sessionId) !== request.clientSubmissionId) {
            return { ok: false, error: 'superseded-submission' };
          }
          if (receipt.status === 'content-mismatch') return { ok: false, mode: 'none',
            reason: 'content-mismatch', receipt: receipts.snapshot(receipt) };
          if (receipt.started) return { ok: true, mode: 'already-submitted', receipt: receipts.snapshot(receipt) };
          const result = await groupChatWatcher.resendCurrentPrompt({
            sid: sessionId, prompt, kind, promptHeader: firstLine(prompt), submissionReceipt: receipt,
          });
          receipts.finish(receipt, result || { ok: false });
          return { ok: receipt.started, mode: result?.mode || 'closed-loop',
            reason: receipt.started ? null : (result?.reason || 'unconfirmed'),
            receipt: receipts.snapshot(receipt), kind };
        }
        const result = await groupChatWatcher.resendCurrentPrompt({
          sid: sessionId,
          kind,
          prompt,
          promptHeader: firstLine(prompt),
        });
        return { ...result, kind };
      } catch (error) {
        logger.warn('[prompt-submit] resend threw:', error && error.message);
        return { ok: false, error: 'resend-threw', message: error && error.message, kind };
      }
    });
  });

  return {
    submitPrompt,
    isAssistantSubmissionPending:sessionId=>assistantSubmissions.has(sessionId),
    // 自动续跑巡逻器：输入框里还有没发出去的字就不提醒（读同一份草稿库）。
    hasDraft(sessionId) {
      try {
        nativeDraftStore ||= new (require('../../core/native-draft-store').NativeDraftStore)();
        return !!String(nativeDraftStore.read(sessionId)?.text || '').trim();
      } catch { return false; }
    },
    dispose() {
      nativeDraftStore?.close();
      transcriptTap?.removeListener('prompt-submitted', onTranscriptPrompt);
      sessionManager.removeListener?.('agent-turn-started', onProviderPrompt);
      receipts.prune(() => false);
      lastPromptBySid.clear();
      latestRequestBySid.clear();
      assistantSubmissions.clear();
    },
    _test: { lastPromptBySid, firstLine, enqueue, pruneClosedSessions },
  };
}

module.exports = { registerPromptSubmitIpc, syncNativeEffortFromCommand, isUserMessageSent };
