'use strict';

const { isDeepStrictEqual } = require('node:util');

// 注意：memoryLinkWarning **故意不在这个名单里**。这里的语义是「新会话缺该字段就继承旧值」，
// 而 memory link 每次 spawn 都会重新检测——放进来会让警告一旦出现就永久粘住，修好了也删不掉
// （cwdFellBackFrom 能放是因为 healPersistedCwds 里有显式 delete 清除路径，它没有）。
const RESUME_META_FIELDS = [
  'nativeConfig',
  'cwdFellBackFrom',
  'transcriptPath',
  'codexSid',
  'acpSid',
  'acpProfileId',
  'acpCapabilities',
  'runtimeBackend',
  'nativeRuntime',
  'codexApprovalPolicy',
  'codexSandbox',
  'codexSessionsRoot',
  'codexAllowMtimeFallback',
  'codexProfile',
  'claudeProfile',
  'claudeProfileLabel',
  'claudeConfigDir',
  'codexProfileLabel',
  'mcpProfile',
  'fastMode',
  'autonomous',
  'codexSpeedTier',
  'geminiChatId',
  'antigravityProfile',
  'antigravityProfileLabel',
  'antigravityProfileHome',
  'geminiProjectHash',
  'geminiProjectRoot',
  'kimiSid',
  'kimiSessionDir',
  'currentModel',
  'codeagentModelPick',
  'codeagentRouteModel',
  'codeagentActualModel',
  'codeagentRequestedModel',
  'codeagentLaunchModel',
  'codeagentForkSourceSessionId',
  'codeagentPoolAccount',
  'codeagentPoolLabel',
  'effort',
  'contextPct',
  'contextUsed',
  'sessionUsage',
  'contextMax',
  'contextEffectiveMax',
  'contextEffectiveObservedAt',
  'lastCompletedAt',
  'lastRunStartedAt',
  'lastRunDurationMs',
  'recentArtifacts',
  'userRenamed',
  'autoTitleGenerated',
  'autoTitleControlRechecked',
  'branchSourceSessionId',
  'branchIndex',
  'branchAutoTitlePending',
  'purpose',
  'scene',
  'researchSessionId',
  'hiddenFromSidebar',
  'completionNotificationEnabled',
  'bottomed',
  // 已读异常与通知已读同义：renderer reload / Hub restart 后也不能重新播报
  // 同一条历史断连；真正的新失败由 transcript occurrenceId 重新升起。
  '_connectionIssueAck',
  'channelPrimary',
  'channel',
  'channelFence',
  'channelManual',
  'channelEpoch',
  'channelHandoff',
  // AI 派活 / 收过 AI 消息的 Antigravity 会话此后只走终端（#1359 P1-1）：只增不减，渲染层漏带或带 false 都不抹掉。
  'aiTerminalOnly',
  // Antigravity 卡片里选的权限档（W-E）：重启后终端与结构化都沿用，渲染层漏带时不丢（否则进终端静默升成全自动）。
  'agyPermissionMode',
];
const PTY_CLEARED_FIELDS = new Set(['runtimeBackend', 'nativeRuntime', 'nativeConfig']);

function withoutVolatileTimestamps(entity) {
  if (!entity || typeof entity !== 'object') return entity;
  const { updatedAt: _updatedAt, savedAt: _savedAt, ...stable } = entity;
  return stable;
}

// Every persist round compares all 1400+ kept sessions. Most of them are
// shallow copies of the previous record (closed sessions without UI edits), so
// first check whether every field still holds the very same value; only fall
// back to the deep comparison when something was actually replaced.
function sameFieldValues(left, right) {
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  if (Object.getOwnPropertySymbols(left).length || Object.getOwnPropertySymbols(right).length) return false;
  let count = 0;
  for (const key of Object.keys(left)) {
    if (key === 'updatedAt' || key === 'savedAt') continue;
    if (!Object.prototype.hasOwnProperty.call(right, key) || !Object.is(left[key], right[key])) return false;
    count += 1;
  }
  for (const key of Object.keys(right)) {
    if (key !== 'updatedAt' && key !== 'savedAt') count -= 1;
  }
  return count === 0;
}

function persistentEntityEquals(left, right) {
  if (!left || !right) return left === right;
  if (typeof left === 'object' && typeof right === 'object' && sameFieldValues(left, right)) return true;
  return isDeepStrictEqual(
    withoutVolatileTimestamps(left),
    withoutVolatileTimestamps(right),
  );
}

function mergeResumeMetaFields(list, previousSessions) {
  const oldByHubId = new Map((previousSessions || []).map(s => [s.hubId, s]));
  for (const newSession of list || []) {
    if (!newSession || !newSession.hubId) continue;
    const oldSession = oldByHubId.get(newSession.hubId);
    if (!oldSession) continue;
    // PTY 会话故意把原生后端与快照置空（isCodexSession 靠它们区分）。原生时代的
    // 会话在 PTY 里恢复后若继承旧值，落盘记录会仍是原生后端，重启后被当成原生会话。
    const ptyOwned = newSession.agentRuntime === 'pty';
    const structuredPrimary = (newSession.channelPrimary || oldSession.channelPrimary) === 'structured';
    for (const field of RESUME_META_FIELDS) {
      if (ptyOwned && PTY_CLEARED_FIELDS.has(field) && !(structuredPrimary && field === 'nativeConfig')) continue;
      if ((field === 'userRenamed' || field === 'aiTerminalOnly') && oldSession[field] === true) {
        newSession[field] = true;
        continue;
      }
      if (newSession[field] == null && oldSession[field] != null) {
        newSession[field] = oldSession[field];
      }
    }
  }
  return list;
}

function buildMeetingsForState(meetingList, meetingManager) {
  if (!Array.isArray(meetingList)) {
    return meetingManager.getAllMeetings();
  }
  return meetingList.map(rendererMeeting => {
    if (!rendererMeeting || !rendererMeeting.id) return rendererMeeting;
    const authoritative = meetingManager.getMeeting(rendererMeeting.id);
    if (!authoritative) return rendererMeeting;
    const { sceneHint: _rendererSceneHint, ...rendererFields } = rendererMeeting;
    return {
      ...rendererFields,
      scene: rendererMeeting.scene || authoritative.scene,
      ...require('../../core/group-scene-hint').sceneHintFields(authoritative.sceneHint),
      mode: rendererMeeting.mode || authoritative.mode,
      groupChat: typeof rendererMeeting.groupChat === 'boolean'
        ? rendererMeeting.groupChat
        : !!authoritative.groupChat,
      groupMode: rendererMeeting.groupMode || authoritative.groupMode || 'deliberation',
      groupRecentRawN: Number.isInteger(rendererMeeting.groupRecentRawN)
        ? rendererMeeting.groupRecentRawN
        : (Number.isInteger(authoritative.groupRecentRawN) ? authoritative.groupRecentRawN : 5),
      userRenamed: typeof rendererMeeting.userRenamed === 'boolean'
        ? rendererMeeting.userRenamed
        : !!authoritative.userRenamed,
      autoTitlePending: typeof rendererMeeting.autoTitlePending === 'boolean'
        ? rendererMeeting.autoTitlePending
        : !!authoritative.autoTitlePending,
      autoTitleGenerated: typeof rendererMeeting.autoTitleGenerated === 'boolean'
        ? rendererMeeting.autoTitleGenerated
        : !!authoritative.autoTitleGenerated,
      completionNotificationEnabled: typeof rendererMeeting.completionNotificationEnabled === 'boolean'
        ? rendererMeeting.completionNotificationEnabled
        : !!authoritative.completionNotificationEnabled,
      bottomed: typeof rendererMeeting.bottomed === 'boolean'
        ? rendererMeeting.bottomed
        : !!authoritative.bottomed,
      lastCompletedAt: typeof rendererMeeting.lastCompletedAt === 'number'
        ? rendererMeeting.lastCompletedAt
        : (typeof authoritative.lastCompletedAt === 'number' ? authoritative.lastCompletedAt : null),
      participants: Array.isArray(rendererMeeting.participants)
        ? rendererMeeting.participants
        : (Array.isArray(authoritative.participants) ? authoritative.participants : null),
      slotSpecs: Array.isArray(rendererMeeting.slotSpecs)
        ? rendererMeeting.slotSpecs
        : (Array.isArray(authoritative.slotSpecs) ? authoritative.slotSpecs : null),
      covenantText: (typeof rendererMeeting.covenantText === 'string' && rendererMeeting.covenantText)
        ? rendererMeeting.covenantText
        : (authoritative.covenantText || ''),
      // 串行工作流配置（2026-06-17 maintainer）：state.json 是 boot 恢复源，必须带上；
      //   优先 renderer 值，兜底后端权威（update-meeting 已写入 authoritative）
      serialWorkflow: (rendererMeeting.serialWorkflow && typeof rendererMeeting.serialWorkflow === 'object')
        ? rendererMeeting.serialWorkflow
        : (authoritative.serialWorkflow || null),
      // 编排身份由主进程权威维护（成员由编排员动态加入），先取主进程值。
      orchestration: authoritative.orchestration || rendererMeeting.orchestration || null,
    };
  });
}

function handlePersistSessions(list, meetingList, deps) {
  if (!Array.isArray(list)) return false;

  const {
    getImmersiveByMeeting,
    getLastPersistedMeetingIds,
    getLastPersistedMeetings = () => [],
    getLastPersistedSessionIds,
    getLastPersistedSessions,
    meetingManager,
    meetingStore,
    sessionStore,
    setLastPersistedMeetingIds,
    setLastPersistedMeetings = () => {},
    setLastPersistedSessionIds,
    setLastPersistedSessions,
    stateStore,
  } = deps;

  const previousSessions = getLastPersistedSessions();
  const sharedViewerIds = new Set();
  const previousSessionsById = new Map(
    (previousSessions || []).filter(Boolean).map(session => [session.hubId, session]),
  );
  // Closed copies in another Hub are navigation entries, not writers.
  // Keep unchanged entries without disk polling. Explicit edits and resume read
  // the current file under ownership protection instead of rewriting snapshots.
  const owners = deps.sessionManager?._openOwners?.();
  const uiFields = ['title','userRenamed','pinned','bottomed','completionNotificationEnabled','_connectionIssueAck'];
  const uiSnapshots = deps.sessionManager ? (deps.sessionManager._persistedUiInputs ||= new Map()) : new Map();
  let closedMetadataChanges = 0;

  if (owners) list = list.map(session => {
    if (!session?.hubId || deps.sessionManager.getSession(session.hubId)) return session;
    const lastInput = uiSnapshots.get(session.hubId) || previousSessionsById.get(session.hubId) || {};
    const edits = {};
    for (const field of uiFields) if (Object.hasOwn(session,field) && !isDeepStrictEqual(session[field],lastInput[field])) edits[field]=session[field];
    const accept = value => {uiSnapshots.set(session.hubId, Object.fromEntries(uiFields.map(field=>[field,session[field]])));return value;};
    const previous = previousSessionsById.get(session.hubId);
    if (previous && !Object.keys(edits).length) {
      sharedViewerIds.add(session.hubId);
      return accept({ ...previous });
    }
    const owner = owners.owner(session.hubId);
    const saved = sessionStore.loadSessionFile(session.hubId,{strict:true});
    if (owner && owner.pid !== process.pid) {
      sharedViewerIds.add(session.hubId);
      return accept(saved || session);
    }
    if (!saved) return accept(session);
    sharedViewerIds.add(session.hubId);
    if (!Object.keys(edits).length) return accept(saved);
    return owners.editClosed(session.hubId, () => {
      const latest=sessionStore.loadSessionFile(session.hubId,{strict:true}) || saved;
      const next={...latest,...edits,updatedAt:Date.now()};
      sessionStore.saveSessionFile(session.hubId,next);
      closedMetadataChanges++;
      return accept(next);
    });
  });
  mergeResumeMetaFields(list, previousSessions);
  // Only ids and member lists are needed; avoid cloning every meeting (timelines,
  // workflows) on each persist round.
  require('../../core/session-meeting-membership.js').restoreMissingMeetingIds(
    list, meetingManager.getMeetingMemberships?.() || meetingManager.getAllMeetings?.() || []);
  for (const session of list) {
    const live = deps.getLiveSession?.(session.hubId);
    // 场景在创建时确定；界面自动保存漏带时，保留主进程的场景身份。
    const liveScene = live?.scene || deps.sessionManager?.getSession(session.hubId)?.scene;
    if (liveScene) session.scene = liveScene;
    // Renderer persistence can race the latest usage event. The main-process
    // snapshot owns accounting; never replace it with an older renderer copy.
    const authoritativeUsage = live?.sessionUsage || previousSessionsById.get(session.hubId)?.sessionUsage;
    if (authoritativeUsage) session.sessionUsage = authoritativeUsage;
    // During account restart the chip deliberately keeps the previous label.
    // A renderer autosave must not move the actual writer back to that account.
    if (live?.antigravityProfile) {
      Object.assign(session, {antigravityProfile:live.antigravityProfile,
        antigravityProfileLabel:live.antigravityProfileLabel,antigravityProfileHome:live.antigravityProfileHome});
    }
    if (live?.codexProfile) {
      Object.assign(session, require('../../core/session-capabilities').codexSessionAccountMeta(live), {
        codexProfile:live.codexProfile,codexProfileLabel:live.codexProfileLabel,
        codexSid:live.codexSid,codexSessionsRoot:live.codexSessionsRoot,
        transcriptPath:live.transcriptPath,
      });
    }
    if (live && live.channelPrimary) {
      for (const key of ['channelPrimary', 'channel', 'channelFence', 'channelManual', 'channelEpoch', 'channelHandoff']) session[key] = live[key] ?? null;
      if (live.channelPrimary === 'structured' && live.nativeConfig) session.nativeConfig = live.nativeConfig;
    }
    if (live && require('../../core/agent-runtime-mode').isEventStreamBackend(live.runtimeBackend)) {
      session.runtimeBackend = live.runtimeBackend;
      session.nativeRuntime = require('../../core/codex-native-runtime.js').persistNativeRuntime(live);
      session.codexSid = live.codexSid;
      session.codexApprovalPolicy = live.codexApprovalPolicy;
      session.codexSandbox = live.codexSandbox;
      if(require('../../core/agent-runtime-mode').isAcpFamily(live)) {
        session.acpSid=live.acpSid;session.acpProfileId=live.acpProfileId;session.acpCapabilities=live.acpCapabilities;
      }
      if (live.codexSharedControl?.role === 'viewer') sharedViewerIds.add(session.hubId);
    }
  }

  const nowTs = Date.now();
  let changedSessions = closedMetadataChanges;
  let changedMeetings = 0;
  let removedEntities = 0;

  const newSessionIds = new Set(list.map(session => session && session.hubId).filter(Boolean));
  const lastIds = getLastPersistedSessionIds();
  for (const oldId of lastIds) {
    if (!newSessionIds.has(oldId)) {
      const remove = () => {
        stateStore.markRemovedSession(oldId, { explicit: false });
        sessionStore.deleteSessionFile(oldId);
        sessionStore.cancelDirty(oldId);
        removedEntities += 1;
      };
      try {
        if (owners) owners.editSessions([oldId], remove, { allowOwn: true });
        else remove();
      } catch (error) {
        if (error.code !== 'SESSION_OCCUPIED') throw error;
        const saved = sessionStore.loadSessionFile(oldId,{strict:true}) || previousSessionsById.get(oldId);
        sharedViewerIds.add(oldId);
        if (saved) { list.push(saved); newSessionIds.add(oldId); }
      }
    }
  }
  // 上一轮缺席、这一轮又回来的会话：撤销「缺席即删除」的标记，否则侧栏显示已关、hub 却叫不醒。
  // 冷会话被界面拿去用了（点开、恢复、主进程拉起）：解冻，之后随 state.json 存盘（冷文件等写好再删）。
  for (const id of newSessionIds) {
    if (lastIds.has(id)) continue;
    deps.sessionColdStore?.thaw(id);
    stateStore.reviveSession?.(id);
  }
  setLastPersistedSessionIds(newSessionIds);

  for (const session of list) {
    if (!session || !session.hubId) continue;
    const authoritative = deps.sessionManager?.getSession(session.hubId);
    if (authoritative?.runtimeBackend === 'claude-stream-json') {
      session.runtimeBackend = authoritative.runtimeBackend;
      session.nativeRuntime = authoritative.nativeRuntime;
      session.nativeConfig = authoritative.nativeConfig;
      session.ccSessionId = authoritative.ccSessionId;
    }
    // 「此后走终端」只由主进程打（AI 派活 / 收到 AI 消息），渲染层不能把 true 写回 false。
    if (authoritative?.aiTerminalOnly) session.aiTerminalOnly = true;
    // Antigravity 权限档以主进程为准写盘（P0-4）：渲染层漏带时补上，否则 state.json 从没写过它，重启后静默回全自动。
    if (typeof authoritative?.agyPermissionMode === 'string' && authoritative.agyPermissionMode) session.agyPermissionMode = authoritative.agyPermissionMode;
    // 接入方式只在主进程确定（缺 Key 不换线），渲染层漏带时以主进程为准。
    if (authoritative?.deepseekRoute && !session.deepseekRoute) session.deepseekRoute = authoritative.deepseekRoute;
    if (typeof authoritative?.codeagentModelPick === 'boolean') session.codeagentModelPick = authoritative.codeagentModelPick;
    if (authoritative?.codeagentForkSourceSessionId) session.codeagentForkSourceSessionId = authoritative.codeagentForkSourceSessionId;
    if (authoritative?.codeagentRouteModel) session.codeagentRouteModel = authoritative.codeagentRouteModel;
    for (const field of ['codeagentActualModel', 'codeagentRequestedModel', 'codeagentLaunchModel']) {
      if (authoritative?.[field]) session[field] = authoritative[field];
    }
    if (authoritative?.codeagentPoolAccount) { session.codeagentPoolAccount = authoritative.codeagentPoolAccount; session.codeagentPoolLabel = authoritative.codeagentPoolLabel || ''; }
    const previous = previousSessionsById.get(session.hubId);
    const changed = !previous
      || typeof previous.updatedAt !== 'number'
      || !persistentEntityEquals(session, previous);
    if (changed) {
      if (sharedViewerIds.has(session.hubId)) {
        session.updatedAt = typeof previous?.updatedAt === 'number' ? previous.updatedAt : nowTs;
        continue;
      }
      session.updatedAt = nowTs;
      sessionStore.markDirty(session.hubId, session);
      changedSessions += 1;
    } else {
      session.updatedAt = previous.updatedAt;
    }
  }

  setLastPersistedSessions(list);

  const meetingsForState = buildMeetingsForState(meetingList, meetingManager);
  const previousMeetings = getLastPersistedMeetings();
  const previousMeetingsById = new Map(
    (previousMeetings || []).filter(Boolean).map(meeting => [meeting.id, meeting]),
  );

  const newMeetingIds = new Set(meetingsForState.map(meeting => meeting && meeting.id).filter(Boolean));
  for (const oldId of getLastPersistedMeetingIds()) {
    if (!newMeetingIds.has(oldId)) {
      stateStore.markRemovedMeeting(oldId);
      meetingStore.deleteMeetingFile(oldId);
      meetingStore.cancelDirty(oldId);
      removedEntities += 1;
    }
  }
  setLastPersistedMeetingIds(newMeetingIds);

  const immersiveByMeeting = getImmersiveByMeeting();
  for (const meeting of meetingsForState) {
    if (meeting && meeting.id) {
      const immersive = immersiveByMeeting[meeting.id];
      if (typeof immersive === 'boolean') meeting.immersive = immersive;
      const previous = previousMeetingsById.get(meeting.id);
      const changed = !previous
        || typeof previous.updatedAt !== 'number'
        || !persistentEntityEquals(meeting, previous);
      if (changed) {
        meeting.updatedAt = nowTs;
        // 对话记录（_timeline / _cursors / _nextIdx）只由群聊管理器自己写；界面带回来的群聊对象可能是重启后还没加载的空记录，
        // 这里一律不写记录字段（2026-12-03 数据丢失修复，见 core/meeting-store.js withoutUnloadedTimeline）。
        meetingStore.markDirty(meeting.id, { ...meeting, _timelineLoaded: false });
        changedMeetings += 1;
      } else {
        meeting.updatedAt = previous.updatedAt;
      }
    }
  }

  setLastPersistedMeetings(meetingsForState);

  if (changedSessions > 0 || changedMeetings > 0 || removedEntities > 0) {
    stateStore.save({
      version: 1,
      cleanShutdown: false,
      sessions: list,
      meetings: meetingsForState,
      immersiveByMeeting,
    });
  }

  return true;
}

function registerPersistenceIpc(ipcMain, deps) {
  ipcMain.handle('persist-sessions:flush', async (_e, list, meetingList) => {
    if (!handlePersistSessions(list, meetingList, deps)) throw new Error('工作现场无效，未保存');
    await deps.stateStore.flushPending();
    return { ok: true };
  });
  // 冷热分离（core/session-cold-store.js）：界面启动只拿热会话；冷会话在搜索 /「已收起」里按轻量摘要列出，点开再按 id 取完整记录。
  ipcMain.handle('get-dormant-sessions', () => {
    const cold = deps.sessionColdStore;
    const all = deps.getLastPersistedSessions();
    return {
      sessions: cold && cold.size() ? all.filter(s => !s || !cold.isCold(s.hubId)) : all,
      wasCleanShutdown: deps.bootWasClean,
    };
  });
  ipcMain.handle('cold-sessions:list', () => (deps.sessionColdStore ? deps.sessionColdStore.summaries() : []));
  ipcMain.handle('cold-sessions:get', (_e, id) => {
    const rec = deps.sessionColdStore?.get(String(id || ''));
    return rec ? { ...rec } : null;
  });

  // 增量保存（2026-11-18）：界面原来每 2 秒把全部会话（实测 2379 条、5.9 MB）整份发来。
  // 现在首次与每约 1 分钟发整份并带序号；其余只发变了的条目和顺序，这里在上一份上拼回完整列表，
  // 浅复制后走原来的 handlePersistSessions（它会改写收到的条目，复制保证记着的那份不被改）。
  // 序号对不上、条目缺失或重复，一律让界面下次发整份，宁可多传不少存。
  const baselines = new Map();
  const senderKey = event => event?.sender?.id ?? 'default';
  const remember = (event, seq, list, meetingList) => {
    if (!Number.isSafeInteger(seq)) { baselines.delete(senderKey(event)); return; }
    baselines.set(senderKey(event), { seq,
      sessions: new Map(list.filter(Boolean).map(row => [row.hubId, row])),
      meetings: new Map((Array.isArray(meetingList) ? meetingList : []).filter(Boolean).map(row => [row.id, row])) });
  };
  const save = (event, list, meetingList) => {
    try { return handlePersistSessions(list, meetingList, deps); }
    catch(error) {
      console.error('[session-persistence] save rejected:',error);
      event.sender?.send('session-persistence-error', {message:error.message});
      return false;
    }
  };
  ipcMain.on('persist-sessions', (_e, list, meetingList, meta) => {
    if (!Array.isArray(list)) { save(_e, list, meetingList); return; }
    const rows = list.map(row => (row && typeof row === 'object' ? { ...row } : row));
    const meetings = Array.isArray(meetingList) ? meetingList.map(row => (row && typeof row === 'object' ? { ...row } : row)) : meetingList;
    save(_e, rows, meetings);
    remember(_e, meta?.seq, list, meetingList);
  });
  ipcMain.on('persist-sessions:delta', (_e, delta) => {
    const key = senderKey(_e), base = baselines.get(key);
    const resync = () => { baselines.delete(key); _e.sender?.send('persist-sessions:resync'); };
    if (!base || !delta || base.seq !== delta.base || !Array.isArray(delta.order) || !Array.isArray(delta.meetingOrder)) return resync();
    const sessions = new Map(base.sessions), meetings = new Map(base.meetings);
    for (const row of delta.changed || []) if (row?.hubId) sessions.set(row.hubId, row);
    for (const row of delta.changedMeetings || []) if (row?.id) meetings.set(row.id, row);
    const list = delta.order.map(id => sessions.get(id));
    const meetingList = delta.meetingOrder.map(id => meetings.get(id));
    if (list.some(row => !row) || meetingList.some(row => !row)
        || new Set(delta.order).size !== delta.order.length || new Set(delta.meetingOrder).size !== delta.meetingOrder.length) return resync();
    save(_e, list.map(row => ({ ...row })), meetingList.map(row => ({ ...row })));
    remember(_e, delta.seq, list, meetingList);
  });
}

module.exports = {
  RESUME_META_FIELDS,
  buildMeetingsForState,
  handlePersistSessions,
  mergeResumeMetaFields,
  persistentEntityEquals,
  registerPersistenceIpc,
};
