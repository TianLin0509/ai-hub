'use strict';

const { isStableSessionTitle } = require('../../core/session-title-guards.js');
const { isKimiCliKind } = require('../../core/ai-kinds.js');
// 后台恢复成功后等 CLI 的 SessionStart 的窗口：过了还没到就撤掉自动续跑的后台标记。
const BACKGROUND_SETTLE_MS = 30_000;
const { lookupKimiSession: defaultLookupKimiSession } = require('../../core/kimi-session-migrator.js');
const { sessionModelId, claudeSessionAccountMeta } = require('../../core/session-capabilities.js');

// Hub 自动开的 CodeAgent 会话（2026-10-19 账号即模型）：启动、恢复都用账号自己的默认模型，不传模型、不驱动 /model 菜单。
// 2026-10-28：与 session-manager 的 codeAgentReadOnly 同一份名单（core/auto-dispatch-rules.js），以前漏了 AI 自己建的 company-ai 文字任务会话。
const AUTOMATIC_CODEAGENT_PURPOSES = new Set(require('../../core/auto-dispatch-rules.js').AUTO_PURPOSES);

function createResumeSessionHandler(deps) {
  const {
    defaultCodexSessionsRoot,
    findCodexRolloutBySid,
    findTranscriptByCCSessionId,
    fs,
    getHookPort,
    getHubDataDir,
    hookToken,
    isClaudeFamily,
    isCodexBaseKind,
    isCodexSubagentRolloutPath = () => false,
    lookupKimiSession = defaultLookupKimiSession,
    logger = console,
    meetingManager,
    os,
    path,
    readCodexRolloutMeta = () => null,
    readTranscriptTail,
    registerSessionForTap,
    resolveCodexSessionsRoot = null,
    scenes,
    sendToRenderer,
    sessionManager,
    slotIds,
    ensureLaunchAuth,
  } = deps;

  function addCodexMcpEntry(resumeOpts, entry) {
    if (!entry) return;
    resumeOpts.codexMcpEntries = [...(resumeOpts.codexMcpEntries || []), entry];
  }

  // 2026-12-05 断电事故：会话记录被写成全零时 strict 读取会报 SESSION_FILE_CORRUPT。
  // 渲染层传来的 state.json 副本若带原生身份，就用它续上原对话（下一次保存会覆盖坏文件）；
  // 副本里也没有原生身份时照旧报错，不悄悄开成空会话。
  function loadSavedOrSnapshot(hubId, snapshot) {
    try { return require('../../core/session-store').loadSessionFile(hubId,{strict:true}); }
    catch (error) {
      const s = snapshot || {};
      const hasNativeIdentity = !!(s.ccSessionId || s.codexSid || s.geminiChatId || s.acpSid || s.kimiSid);
      if (error?.code !== 'SESSION_FILE_CORRUPT' || !hasNativeIdentity) throw error;
      logger.warn?.('[resume-session] 会话记录损坏，改用 state.json 副本续上', hubId);
      return null;
    }
  }

  return async function resumeSession(meta, runtimeOptions = {}) {
    if (!meta || !meta.hubId) return null;
    // 只消费本次调用提供的覆盖，磁盘里的历史选型标记不代表新的操作意图。
    const launchOverrides = meta.launchOverrides;
    let codeagentModelPick = false;
    const reservedId=meta.hubId;
    // Login may wait on an official CLI/browser. Do this before taking the
    // writer reservation, so the dormant card remains editable during login.
    if (ensureLaunchAuth && !runtimeOptions.skipLaunchAuth) {
      const authMeta=loadSavedOrSnapshot(reservedId, meta) || meta;
      Object.assign(authMeta, launchOverrides || {});
      await ensureLaunchAuth(authMeta.kind || 'claude',{...authMeta,model:sessionModelId(authMeta)});
    }
    // 打开、唤醒前先把进程出生时间查询（占用核对要用）异步热起来：它空闲 10 分钟会退出，冷的那一次在忙机器上
    // 要 4 秒以上；在这里等不卡主进程，后面同步核对就是热的（2026-12-03 m7）。热着时立即返回。
    try { await require('../../core/process-birth-helper').warmAsync(); } catch {}
    const reservation=sessionManager.reserveSessionOpen?.(reservedId);
    let unmarkBackground = null, resumed = null;
    try {
    // This window may have been idle since before another Hub's last turn.
    // Resume the persisted authoritative identity, never its boot-time copy.
    const saved = loadSavedOrSnapshot(meta.hubId, meta);
    if (saved) meta = {...meta, ...saved, hubId:meta.hubId};
    // 显式的启动覆盖（助理切换模型/深度）在磁盘记录之后生效，否则会被旧记录里的型号盖回去。
    if (launchOverrides) {
      const { model, ...rest } = launchOverrides;
      meta = { ...meta, ...rest, ...(model ? { model, currentModel: { id: model, displayName: model } } : {}) };
      if (model && /^codeagent(?:-resume)?$/.test(meta.kind) && !AUTOMATIC_CODEAGENT_PURPOSES.has(meta.purpose)) codeagentModelPick = rest.codeagentModelPick !== false;
    }
    delete meta.launchOverrides;
    { const seat = require('../../core/seat-structured');
      const upgrade = seat.seatStructuredUpgrade(meta, { structuredEnabled: seat.claudeStructuredEnabled });
      if (upgrade) { meta = { ...meta, ...upgrade }; logger.log?.('[resume-session] seat → structured', meta.hubId, meta.purpose); }
      const account = seat.seatAccountUpgrade(meta, { switchReady: seat.claudeAccountSwitchReady });
      if (account) { meta = { ...meta, ...account }; logger.log?.('[resume-session] seat → account-switchable', meta.hubId, meta.purpose); } }
    // A preallocated native id has no history yet. Apply this after reloading
    // disk metadata so an older saved id cannot turn a fresh handoff into a
    // resume/picker, and keep raw launch environment/argv transient.
    const freshChannel = runtimeOptions.channelSwap === true && launchOverrides?.channelNewThread === true;
    if (freshChannel) meta = { ...meta, kind: String(meta.kind || 'claude').replace(/-resume$/, ''),
      codexSid: null, ccSessionId: null, geminiChatId: null, acpSid: null,
      transcriptPath: null, codexTranscriptPath: null, nativeRuntime: null,
      lastRunStartedAt: null, lastCompletedAt: null };
    else if (runtimeOptions.channelSwap === true && typeof launchOverrides?.channelResumeId === 'string' && launchOverrides.channelResumeId) {
      const base=String(meta.kind || '').replace(/-resume$/, '');
      const key=isCodexBaseKind(base) ? 'codexSid' : base==='gemini' ? 'geminiChatId' : isClaudeFamily(base) ? 'ccSessionId' : null;
      if (key) meta[key]=launchOverrides.channelResumeId;
    }
    // Account switch (2026-10-28): reopen the same conversation in a new Claude
    // process under a new native session id (--resume <old> --fork-session), so
    // the old id never appears under the new account.
    const forkClaudeConversation = launchOverrides?.claudeForkOnResume === true
      && isClaudeFamily(meta.kind) && !!meta.ccSessionId;
    delete meta.claudeForkOnResume;

    // A polluted fork may still store the source id beside its exact child file.
    // Reconcile that evidence before id-based discovery can overwrite the child path.
    const codeagentFork = require('../../core/codeagent-fork-identity').recoverCodeAgentFork(meta, {
      getSession: id => sessionManager.getSession(id),
      loadSessionFile: id => require('../../core/session-store').loadSessionFile(id, { strict: true }),
    });
    meta = codeagentFork.meta;

    require('../../core/session-meeting-membership.js').restoreMissingMeetingIds(
      [meta], meetingManager.getAllMeetings?.() || []);
    const isGemini = meta.kind === 'gemini' || meta.kind === 'gemini-resume';
    const isDeepSeek = meta.kind === 'deepseek' || meta.kind === 'deepseek-resume';
    const isLegacyDeepSeek = isDeepSeek && !!meta.ccSessionId && !meta.codexSid;
    const isClaudeCliResumable = isClaudeFamily(meta.kind) || isLegacyDeepSeek;
    // 这个 Claude 会话从没开始过对话：Hub 既没记下它的原生记录路径，也没收到过一轮完成（2026-11-11 生产 93 个 Claude 会话里，
    // 跑过的 91 个两样都有，只有 2 个从没开过口的两样都没有）。预分配的 id 后面本来就没有记录，按首次启动同一身份，
    // 不报「原生会话记录缺失」——否则换班后的空会话、建好还没说话的会话，一休眠就再也点不开。跑过的会话照旧受保护。
    const neverRanClaude = isClaudeCliResumable && !meta.transcriptPath && !(Number(meta.lastCompletedAt) > 0);
    const isCodexRuntime = isCodexBaseKind(meta.kind) && !isLegacyDeepSeek;
    const isKimi = isKimiCliKind(meta.kind);
    const isNativeResumeKind = (isGemini || isCodexRuntime || isKimi);
    let effectiveCodexSid = isCodexRuntime ? (meta.codexSid || null) : null;
    let effectiveCodexSessionsRoot = isCodexRuntime ? (meta.codexSessionsRoot || null) : null;
    if (isCodexRuntime && !effectiveCodexSessionsRoot && typeof resolveCodexSessionsRoot === 'function') {
      try {
        effectiveCodexSessionsRoot = resolveCodexSessionsRoot(meta) || null;
      } catch (error) {
        logger.warn('[resume-session] failed to resolve Codex profile sessions root:', error && error.message);
      }
    }
    if (isCodexRuntime && !effectiveCodexSessionsRoot) {
      effectiveCodexSessionsRoot = defaultCodexSessionsRoot;
    }
    const hookPort = getHookPort();
    // 剥离范围只能包住联赛自己的代码：社区版恢复逻辑后面还会读 isAgentLeague，
    // 也需要助理与编排员的恢复配置（2026-10-08 真机验收：剥掉后所有会话恢复都报 isAgentLeague is not defined）。
    const isAgentLeague = false;

    let resumeOpts = {};
    // 旧版 Hub 可先建侧栏会话，但未必保存 autonomous；专用拍图会话恢复时补齐后台档位。
    if(meta.purpose==='hub-photo-assistant')resumeOpts={noInheritCursor:true,autonomous:true};
    // 前台新建的任务会在后台恢复，不能等界面终端回复光标查询。
    if(meta.purpose==='hub-assistant-task')resumeOpts={noInheritCursor:true};
    if (meta.purpose === 'hub-assistant') {
      if (!require('../../core/hub-assistant/backends').BACKENDS.includes(meta.kind) || typeof deps.prepareAssistantResume !== 'function') {
        throw new Error('助理恢复配置不可用，未启动替代会话');
      }
      resumeOpts = await deps.prepareAssistantResume(meta);
    }
    // AI 编排员：恢复时重新挂上编排工具（同一会话身份）。
    if (meta.purpose === 'hub-orchestrator' && typeof deps.prepareOrchestratorResume === 'function') {
      resumeOpts = { ...resumeOpts, ...(deps.prepareOrchestratorResume(meta) || {}) };
    }
    // 后台恢复（Hub 替用户唤醒，不是用户点开的）：界面不切过去，也没有挂着的终端回应光标查询。
    if (launchOverrides?.openInBackground === true) {
      resumeOpts.openInBackground = true;
      // 调用方自己打过标记（自动续跑启动扫描）就不再打第二个，免得外层撤销清不掉这里的。
      if (launchOverrides.backgroundMarked !== true) { try { unmarkBackground = deps.onBackgroundResume?.(meta.hubId); } catch {} }
    }
    if (meta.meetingId) {
      const meeting = meetingManager.getMeeting(meta.meetingId);
      if (meeting && meeting.groupChat) resumeOpts.noInheritCursor = true;
      let promptFile = null;
      if (meeting && meeting.scene && !meeting.groupChat) {
        const hubDataDir = getHubDataDir();
        const covenantText = (typeof meeting.covenantText === 'string' && meeting.covenantText.length > 0)
          ? meeting.covenantText
          : scenes.readCovenantSnapshot(hubDataDir, meta.meetingId);
        let slotId = null;
        if (Array.isArray(meeting.subSessions)) {
          const idx = meeting.subSessions.indexOf(meta.hubId);
          if (idx >= 0 && idx < slotIds.length) slotId = slotIds[idx];
        }
        promptFile = scenes.writePromptFile(hubDataDir, meta.meetingId, meeting.scene, covenantText, slotId);
      }
      if (promptFile) {
        if (isClaudeCliResumable) {
          resumeOpts.appendSystemPromptFile = promptFile;
        } else if (isGemini) {
          resumeOpts.extraEnv = { GEMINI_SYSTEM_MD: promptFile };
        } else if (isCodexRuntime) {
          resumeOpts.codexInstructionFile = promptFile;
        }
      }
      const codexMcpEnabled = meta.mcpProfile !== 'none';
      if (meeting && meeting.groupChat && isCodexRuntime && codexMcpEnabled && scenes.buildAiTeamMcpEntryForCodex) {
        addCodexMcpEntry(resumeOpts, scenes.buildAiTeamMcpEntryForCodex(meta.meetingId, meta.kind || 'codex'));
      }
    }

    let resumeTranscriptPath = meta.transcriptPath || null;
    if (isCodexRuntime && resumeTranscriptPath && isCodexSubagentRolloutPath(resumeTranscriptPath)) {
      // Older Hub builds could persist the active Codex subagent rollout as if
      // it were the top-level PTY session. Recover the parent native SID when
      // the rollout records it; otherwise keep the old safe picker fallback.
      let parentCodexSid = null;
      let subagentCodexSid = null;
      try {
        const rolloutMeta = readCodexRolloutMeta(resumeTranscriptPath);
        subagentCodexSid = rolloutMeta && (rolloutMeta.id || rolloutMeta.session_id) || null;
        parentCodexSid = rolloutMeta && (
          rolloutMeta.parent_thread_id
          || rolloutMeta.source?.subagent?.thread_spawn?.parent_thread_id
          || rolloutMeta.source?.subagent?.parent_thread_id
        ) || null;
      } catch {}
      resumeTranscriptPath = null;
      if (parentCodexSid) {
        effectiveCodexSid = parentCodexSid;
        logger.warn(`[resume-session] repaired subagent binding to parent Codex session ${String(parentCodexSid).slice(0, 8)}`);
      } else if (!effectiveCodexSid || !subagentCodexSid || effectiveCodexSid === subagentCodexSid) {
        effectiveCodexSid = null;
        logger.warn(`[resume-session] rejected subagent rollout binding for Hub session ${String(meta.hubId).slice(0, 8)}`);
      }
    }
    // Resume metadata may point at a pre-archive path.  Provider-native ids are
    // the authority: when discovery succeeds, prefer it even if a persisted
    // transcriptPath is present instead of letting an old card source win.
    if (isClaudeCliResumable && meta.ccSessionId) {
      try {
        const discovered = findTranscriptByCCSessionId(meta.ccSessionId);
        if (discovered) resumeTranscriptPath = discovered;
      } catch {}
    }
    if (isCodexRuntime && effectiveCodexSid) {
      try {
        const discovered = findCodexRolloutBySid(effectiveCodexSid, effectiveCodexSessionsRoot);
        if (discovered) resumeTranscriptPath = discovered;
      } catch {}
    }
    // 断电后对话记录末尾可能是一段全零，原生 CLI 续写会把下一条记录接在零后面而读坏（2026-12-05 事故）。
    // 放在路径解析之后，修的就是真正交给 CLI 的那份；开机后被写过的文件不动（见 trimTrailingNulSync）。
    { const { trimTrailingNulSync } = require('../../core/durable-write');
      for (const p of [resumeTranscriptPath].filter(x => typeof x === 'string' && x)) {
        const cut = trimTrailingNulSync(p);
        if (cut) logger.warn?.('[resume-session] 对话记录末尾断电留下的空字节已截掉', meta.hubId, cut, p);
      } }
    // 一轮都没跑过的 Codex 会话（原生时代建的，或 PTY 下开了没聊），改走 PTY 恢复时
    // 没有任何可恢复的历史：要么没有 thread id，要么 App Server 只建了 thread、rollout
    // 从未落盘。此时 `codex resume` 只会停在「Resume a previous session」选择框，还会
    // 吞掉第一条消息。同一个 Hub id 直接新开；跑出第一轮后 hook 会绑定原生身份。
    // 只认正面证据：原生快照没有任何轮次，且 Hub 从未记录过开始/完成/记录路径。
    // 跑过但没绑上 id 的老会话仍走选择框，那是绑定失败时唯一不丢历史的兜底。
    // 用户主动选的「Codex Resume」（kind=codex-resume）本来就要选择框，不受影响。
    const nativeSnapshot = meta.nativeRuntime;
    const codexNeverRan = isCodexRuntime && !isDeepSeek && (meta.kind || 'codex') === 'codex'
      && (meta.channelPrimary ? (meta.channelRuntime || (meta.channel === 'pty' && meta.channelManual ? 'pty' : 'structured')) === 'pty'
        : require('../../core/agent-runtime-mode').usesPtyAgentRuntime('codex'))
      && (!nativeSnapshot || (!nativeSnapshot.turnId && !nativeSnapshot.submission && !nativeSnapshot.startedAt
        && !(nativeSnapshot.endedTurns || []).length))
      && !meta.lastRunStartedAt && !meta.lastCompletedAt && !meta.transcriptPath
      && (!effectiveCodexSid || !resumeTranscriptPath);
    if (codexNeverRan) {
      logger.log(`[resume-session] Codex session ${String(meta.hubId).slice(0, 8)} never ran a turn; starting fresh under PTY`);
      effectiveCodexSid = null;
    }
    const codexMissingSid = (isCodexRuntime && !effectiveCodexSid);
    // A persisted Agent League shell may not have completed its first provider
    // turn yet. In that state there is no native conversation to resume. Every
    // provider must start fresh under the same Hub id; otherwise Claude can
    // continue an unrelated conversation and Codex/Kimi can open a picker that
    // consumes the automation prompt.
    const managedMeeting = meta.meetingId && meetingManager.getMeeting(meta.meetingId);
    const unstartedCodex = isCodexRuntime && require('../../core/codex-native-runtime').isUnstartedRuntime(meta.nativeRuntime)
      && !effectiveCodexSid;
    const isDevSeat = !!managedMeeting?.groupChat
      && (managedMeeting.mode === 'dev' || managedMeeting.scene === 'dev');
    const lazyCodex = !isDeepSeek && isCodexRuntime && isDevSeat;
    // Same for a native Claude dev seat: it keeps its Hub-assigned session ID and
    // only spawns the engine when the room actually dispatches to it.
    const lazyClaude = meta.runtimeBackend === 'claude-stream-json'
      && (isDevSeat || meta.nativeRuntime?.connection === 'unstarted');
    const isFileFlowMember = require('../../core/dev-file-workflow').enabled(managedMeeting)
      && managedMeeting.subSessions?.includes(meta.hubId);
    const antigravityNeverRan = isGemini && meta.kind === 'gemini'
      && meta.geminiProjectHash === 'antigravity' && !meta.geminiChatId
      && !meta.transcriptPath && !meta.lastRunStartedAt && !meta.lastCompletedAt;
    const channelFreshThread = launchOverrides?.channelFreshThread === true;
    const freshUnboundAgentLeague = freshChannel || channelFreshThread || unstartedCodex || codexNeverRan || antigravityNeverRan || (isAgentLeague || isFileFlowMember) && (
      codexMissingSid
      || (isClaudeCliResumable && !meta.ccSessionId)
      || (isGemini && !meta.geminiChatId)
      || (isKimi && !meta.kimiSid)
    );

    // Kimi 会话绑死 cwd 且 CLI 会校验。归档搬目录后，renderer 持久化的 cwd /
    // kimiSessionDir 可能还是旧路径（休眠会话不在归档时的运行列表里），直接用会在
    // CLI 侧 "created under a different directory" 退出、Hub 只看到一个死终端。
    // 以 kimi 自己的 session_index.jsonl 为准对账：索引里的 workDir 存在就用它。
    if (isKimi && meta.kimiSid) {
      try {
        const indexed = lookupKimiSession(meta.kimiSid);
        if (indexed && indexed.workDir && fs.existsSync(indexed.workDir)) {
          const staleCwd = !meta.cwd
            || !fs.existsSync(meta.cwd)
            || path.resolve(meta.cwd) !== path.resolve(indexed.workDir);
          if (staleCwd) {
            logger.log(`[resume-session] kimi cwd reconciled via session_index: ${meta.cwd || '(empty)'} -> ${indexed.workDir}`);
            meta.cwd = indexed.workDir;
          }
          // cwd can already be correct while the persisted sessionDir/wire path
          // is stale or absent.  Reconcile the binding independently; otherwise
          // a resumed card view keeps reading the old file forever.
          if (indexed.sessionDir) {
            const indexedWire = path.join(indexed.sessionDir, 'agents', 'main', 'wire.jsonl');
            const staleBinding = !meta.kimiSessionDir
              || path.resolve(meta.kimiSessionDir) !== path.resolve(indexed.sessionDir)
              || !meta.transcriptPath
              || path.resolve(meta.transcriptPath) !== path.resolve(indexedWire);
            if (staleBinding) {
              logger.log(`[resume-session] kimi transcript reconciled via session_index: ${meta.transcriptPath || '(empty)'} -> ${indexedWire}`);
            }
            meta.kimiSessionDir = indexed.sessionDir;
            meta.transcriptPath = indexedWire;
            resumeTranscriptPath = indexedWire;
          }
        }
      } catch (error) {
        logger.warn('[resume-session] kimi index reconcile failed:', error && error.message);
      }
    }

    const automaticCodeAgent = /^codeagent(?:-resume)?$/.test(meta.kind) && AUTOMATIC_CODEAGENT_PURPOSES.has(meta.purpose);
    const safeResumeModel = automaticCodeAgent ? '' : sessionModelId(meta);
    const createdSession = sessionManager.createSession(meta.kind || 'claude', {
      ...(reservation ? {_openLeaseNonce:reservation} : {}),
      id: meta.hubId,
      title: meta.title,
      cwd: (isGemini && meta.geminiProjectRoot) ? meta.geminiProjectRoot : meta.cwd,
      ...(meta.cwdFellBackFrom ? { cwdFellBackFrom: meta.cwdFellBackFrom } : {}),
      ...(meta.workspaceLabel ? { workspaceLabel: meta.workspaceLabel } : {}),
      meetingId: meta.meetingId || null,
      completionNotificationEnabled: meta.completionNotificationEnabled === true,
      model: safeResumeModel || undefined,
      // 普通恢复只沿用原生模型，只有本次明确更换模型的覆盖才需要操作菜单。
      ...(/^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentModelPick } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(isLegacyDeepSeek ? { deepseekLegacyClaude: true } : {}),
      // DeepSeek on Claude Code：沿用会话自己的接入方式（Token Plan / 官方 API），缺 Key 时报错而不是换线。
      ...(meta.deepseekRoute ? { deepseekRoute: meta.deepseekRoute } : {}),
      resumeCCSessionId: isClaudeCliResumable && !forkClaudeConversation ? (meta.ccSessionId || undefined) : undefined,
      // 从没开始过对话的会话（组队成员开工消息没送达，或按上面的记录判定）按原配置首次启动同一身份（core/claude-account-runtime.js）。
      ...((launchOverrides?.claudeFirstLaunch === true || neverRanClaude) && isClaudeCliResumable && !forkClaudeConversation ? { claudeFirstLaunch: true } : {}),
      ...(codeagentFork.forkCCSessionId ? { forkCCSessionId: codeagentFork.forkCCSessionId } : {}),
      ...(forkClaudeConversation ? { forkCCSessionId: meta.ccSessionId } : {}),
      ...(meta.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: meta.codeagentForkSourceSessionId } : {}),
      ...(meta.codeagentPoolAccount && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentPoolAccount: meta.codeagentPoolAccount } : {}),
      ...(meta.codeagentRouteModel && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentRouteModel: meta.codeagentRouteModel } : {}),
      // 上一轮回答里的实际模型：恢复后第一轮回答前就按它显示（session-manager codeAgentExpectedModel），不显示占位。
      ...(meta.codeagentActualModel && /^codeagent(?:-resume)?$/.test(meta.kind) ? { codeagentActualModel: meta.codeagentActualModel } : {}),
      ...(meta.runtimeBackend === 'claude-stream-json' ? { ...meta.nativeConfig, nativeRuntime: meta.nativeRuntime } : {}),
      // A fork writes its own new record; binding the old file would tie the card to the source.
      resumeTranscriptPath: (!forkClaudeConversation && resumeTranscriptPath) || undefined,
      // Code Agent 没有身份时从头开：--continue 会接上这个目录里最近的别的对话（它不认 --session-id，身份只能等 hook）。
      useContinue: isClaudeCliResumable && !meta.ccSessionId && !freshUnboundAgentLeague
        && !String(meta.kind || '').startsWith('codeagent'),
      // Agent 联赛的空壳 Session 从未产生过原生 turn，没有历史可选。
      // 进入通用 picker 会让自动 Prompt 落到“Resume a previous session”界面。
      // 保留 Hub ID fresh start；一旦首次 turn 生成 codexSid，后续仍精确 resume。
      useResume: isNativeResumeKind && !freshUnboundAgentLeague,
      codexResumePicker: codexMissingSid && !freshUnboundAgentLeague,
        codexSid: effectiveCodexSid,
        ...(meta.acpSid ? { acpSid: meta.acpSid } : {}),
      ...(meta.nativeRuntime ? {nativeRuntime:meta.nativeRuntime} : {}),
      ...((lazyCodex || unstartedCodex || lazyClaude) ? {lazyStart:true} : {}),
      ...(meta.codexApprovalPolicy ? {approvalPolicy:meta.codexApprovalPolicy} : {}),
      ...(meta.codexSandbox ? {sandbox:meta.codexSandbox} : {}),
      codexProfile: isCodexRuntime ? (meta.codexProfile || null) : null,
      ...claudeSessionAccountMeta(meta),
      ...require('../../core/session-capabilities').codexSessionAccountMeta(meta),
      ...(launchOverrides?.codexAccountAttempt ? {codexAccountAttempt:launchOverrides.codexAccountAttempt,
        codexAccountExpectedTranscript:launchOverrides.codexAccountExpectedTranscript,
        codexSwitchStatus:launchOverrides.codexSwitchStatus} : {}),
      ...(isCodexRuntime ? {codexSessionsRoot:effectiveCodexSessionsRoot} : {}),
      // MCP 档位现在 Claude 家族也有（core/claude-mcp-profile.js），不能再只给
      // codex runtime 继承 —— 否则 resume 出来的 Claude 会话会从用户选的 Lean
      // 悄悄变回 Full，一次多起七个 MCP 进程。
      ...(meta.mcpProfile ? { mcpProfile: meta.mcpProfile } : {}),
      ...(meta.fastMode === false ? { fastMode: false } : {}),
      // autonomous 会话恢复后仍然没有人在终端前：权限旁路、plugin 隔离和 strict
      // MCP 必须一起带回来，缺一项下一次自动 Prompt 就会停在弹窗上等到超时。
      ...(meta.autonomous === true ? { autonomous: true } : {}),
      ...(meta.autoResumeDisabled === true ? { autoResumeDisabled: true } : {}),
      ...(meta.codexSpeedTier ? { codexSpeedTier: meta.codexSpeedTier } : {}),
      geminiChatId: isGemini ? (meta.geminiChatId || null) : null,
      ...(isGemini ? {antigravityProfile:meta.antigravityProfile || null,
        antigravityProfileLabel:meta.antigravityProfileLabel || null,
        antigravityProfileHome:meta.antigravityProfileHome || null} : {}),
      ...(isGemini && meta.agyAccountSwitchedFrom ? {agyAccountSwitchedFrom:meta.agyAccountSwitchedFrom} : {}),
      ...(isGemini && meta.geminiProjectHash ? { geminiProjectHash: meta.geminiProjectHash } : {}),
      geminiProjectRoot: isGemini ? (meta.geminiProjectRoot || null) : null,
      ...(isKimi ? {
        kimiSid: meta.kimiSid || null,
        kimiSessionDir: meta.kimiSessionDir || null,
        kimiResumePicker: !meta.kimiSid && !freshUnboundAgentLeague,
      } : {}),
      userRenamed: !!meta.userRenamed,
      autoTitleGenerated: !meta.branchAutoTitlePending
        && (!!meta.autoTitleGenerated || isStableSessionTitle(meta.title, meta.kind)),
      ...(meta.branchSourceSessionId ? { branchSourceSessionId: meta.branchSourceSessionId } : {}),
      ...(Number.isInteger(Number(meta.branchIndex)) && Number(meta.branchIndex) > 0
        ? { branchIndex: Number(meta.branchIndex) }
        : {}),
      ...(typeof meta.branchAutoTitlePending === 'boolean'
        ? { branchAutoTitlePending: meta.branchAutoTitlePending }
        : {}),
      ...(meta.pinned ? { pinned: true } : {}),
      ...(meta.bottomed ? { bottomed: true } : {}),
      lastMessageTime: meta.lastMessageTime,
      lastOutputPreview: meta.lastOutputPreview,
      ...(typeof meta.contextPct === 'number' ? { contextPct: meta.contextPct } : {}),
      ...(typeof meta.contextUsed === 'number' ? { contextUsed: meta.contextUsed } : {}),
      ...(meta.sessionUsage ? { sessionUsage: meta.sessionUsage } : {}),
      ...(typeof meta.contextMax === 'number' ? { contextMax: meta.contextMax } : {}),
      ...(typeof meta.contextEffectiveMax === 'number'
        ? { contextEffectiveMax: meta.contextEffectiveMax }
        : {}),
      ...(typeof meta.contextEffectiveObservedAt === 'number'
        ? { contextEffectiveObservedAt: meta.contextEffectiveObservedAt }
        : {}),
      ...(meta.purpose ? { purpose: meta.purpose } : {}),
      ...(typeof meta.scene === 'string' && meta.scene ? { scene: meta.scene } : {}),
      ...(meta.researchSessionId ? { researchSessionId: meta.researchSessionId } : {}),
      ...(meta.hiddenFromSidebar ? { hiddenFromSidebar: true } : {}),
      ...(['structured', 'pty'].includes(meta.channelPrimary) ? { channelPrimary: meta.channelPrimary } : {}),
      ...(meta.aiTerminalOnly ? { aiTerminalOnly: true } : {}),
      // Antigravity 卡片选的权限档（W-E）：恢复时带回，终端启动参数与结构化会话都按它，不静默升成全自动。
      ...(typeof meta.agyPermissionMode === 'string' && meta.agyPermissionMode ? { agyPermissionMode: meta.agyPermissionMode } : {}),
      ...(['structured', 'pty'].includes(meta.channelRuntime) ? { channelRuntime: meta.channelRuntime } : {}),
      // 交接专用（m9）：只随本次交接的启动覆盖传入，不落盘。
      ...(meta.sameIdFallback !== undefined ? { sameIdFallback: meta.sameIdFallback } : {}),
      ...(meta.channelHandoffId ? { channelHandoffId: meta.channelHandoffId } : {}),
      ...(runtimeOptions.channelSwap === true ? {
        channelLaunchEnv: launchOverrides?.channelLaunchEnv,
        channelPtyArgs: launchOverrides?.channelPtyArgs,
        channelPtyCommand: launchOverrides?.channelPtyCommand,
        channelSqliteHome: launchOverrides?.channelSqliteHome,
        channelNewThread: freshChannel,
      } : {}),
      ...(meta.channelPrimary ? { channel: meta.channel || null, channelManual: meta.channelManual === true,
        ...(Number.isSafeInteger(meta.channelFence) ? { channelFence: meta.channelFence } : {}),
        ...(Number.isSafeInteger(meta.channelEpoch) ? { channelEpoch: meta.channelEpoch } : {}),
        ...(meta.channelHandoff ? { channelHandoff: meta.channelHandoff } : {}) } : {}),
      ...resumeOpts,
    });
    registerSessionForTap(createdSession);
    // CodexTap can synchronously discover and publish a persisted rollout
    // while registerSessionForTap is still on the stack. Always send/return the
    // authoritative SessionManager copy so that freshly repaired SID/path/root
    // metadata is not overwritten by the stale createSession return value.
    const session = sessionManager.getSession(createdSession.id) || createdSession;
    // 改发 session-updated 合并字段，另发 channel-session-swapped 供界面刷新运行方式（修订 4 第 1 条）。
    if (runtimeOptions.channelSwap === true) {
      sendToRenderer('session-updated', { session });
      sendToRenderer('channel-session-swapped', { session });
    } else sendToRenderer('session-created', { session });

    const needsLevel3 = runtimeOptions.channelSwap !== true && !freshUnboundAgentLeague && (
      (isCodexRuntime && !effectiveCodexSid) ||
      (isGemini && !meta.geminiChatId)
    );

    if (needsLevel3) {
      let sourcePath = null;
      if (isGemini && meta.geminiProjectHash && meta.geminiChatId) {
        try {
          const dir = path.join(os.homedir(), '.gemini', 'tmp', meta.geminiProjectHash, 'chats');
          const f = fs.readdirSync(dir).find(n => n.includes(meta.geminiChatId));
          if (f) sourcePath = path.join(dir, f);
        } catch {}
      }

      if (sourcePath) {
        readTranscriptTail(meta.kind, sourcePath, 10).then(tail => {
          if (!tail) return;
          const msg = `[CONTEXT FROM PREVIOUS SESSION]\n${tail}\n\n[END CONTEXT]\n`;
          setTimeout(() => {
            try {
              const sess = sessionManager.getSession(session.id);
              if (!sess || sess.status === 'dormant') {
                logger.warn(`[群聊] Level 3 inject skipped: session ${session.id.slice(0, 8)} no longer active`);
                return;
              }
              sessionManager.writeToSession(session.id, msg);
              logger.log(`[群聊] Level 3 fallback: injected ${tail.length}-char transcript tail to ${meta.kind} session ${session.id.slice(0, 8)}`);
            } catch (err) {
              logger.warn(`[群聊] Level 3 inject failed:`, err.message);
            }
          }, 5000);
        }).catch(err => logger.warn('[群聊] Level 3 fallback error:', err.message));
      }
    }

    resumed = session;
    return session;
    } finally {
      sessionManager.cancelReservedOpen?.(reservedId,reservation);
      // 恢复成功：CLI 的 SessionStart 通常几秒内到，过了站稳窗口还没到也撤（返工单 3 第 2 条）。
      if (typeof unmarkBackground === 'function') {
        if (!resumed) { try { unmarkBackground(); } catch {} }
        else { const t = setTimeout(() => { try { unmarkBackground(); } catch {} }, BACKGROUND_SETTLE_MS); t.unref?.(); }
      }
    }
  };
}

function registerResumeSessionIpc(ipcMain, deps) {
  const resumeSession = typeof deps.resumeSession === 'function'
    ? deps.resumeSession
    : createResumeSessionHandler(deps);
  ipcMain.handle('resume-session', (_event, meta) => {
    // 打点关着时与原来完全相同（同步返回，不包 async）；HUB_LATENCY_TRACE=1 才走计时包装。
    const LT = require('../../core/latency-trace');
    if (!LT.enabled) return resumeSession(meta);
    return (async () => {
      const t0 = Date.now(); LT.trace('ipc-resume-session', { sid: meta?.hubId || meta?.id, kind: meta?.kind });
    const out = await resumeSession(meta);
    LT.trace('ipc-resume-session-done', { sid: out?.id, ms: Date.now() - t0, backend: out?.runtimeBackend || null });
    return out;
    })();
  });
  return { resumeSession };
}

module.exports = {
  createResumeSessionHandler,
  registerResumeSessionIpc,
};
