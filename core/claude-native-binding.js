'use strict';

function bindClaudeNativeSession(manager, id, driver) {
  const current = () => {
    const entry = manager.sessions.get(id);
    return entry?.pty === driver ? entry : null;
  };
  const publish = () => {
    const entry = current();
    if (!entry) return;
    // A new CLI history can appear after initialization. Bind its exact UUID
    // for cumulative usage only; the native snapshot remains execution truth.
    if (!entry.info.transcriptPath) {
      try {
        const file = driver.historyPath();
        if (file) entry.info.transcriptPath = file;
      } catch (error) {
        driver.emit('diagnostic', { type: 'history-path-error', message: error.message });
      }
    }
    manager.emit('session-updated', manager._toPublic(entry.info));
  };
  driver.on('state', snapshot => {
    const entry = current();
    if (!entry) return;
    const info = entry.info;
    if (info.nativeRuntime?.configurationChange?.operation === 'apply_flag_settings' && !snapshot.configurationChange) {
      info.fastMode = snapshot.fastMode;
    }
    if (info.nativeRuntime?.cancellation?.status === 'unknown' && !snapshot.cancellation
        && info.nativeActionError === info.nativeRuntime.reason) info.nativeActionError = null;
    if (snapshot.connection === 'connected' && info.nativeRuntime?.connection !== 'connected') info.nativeActionError = null;
    info.nativeRuntime = snapshot;
    // 后台任务（后台 Bash、子 Agent）还在跑：自动续跑与巡检据此判断「看起来空闲、其实还会醒」（CL06）
    info.nativeBackgroundTasks = Array.isArray(snapshot.backgroundTasks) ? snapshot.backgroundTasks.length : 0;
    info.ccSessionId = snapshot.providerSessionId;
    manager._refreshOpenIdentity?.(id);
    if(snapshot.actualModel)info.currentModel={id:snapshot.actualModel,displayName:snapshot.actualModel};
    if(snapshot.effort)info.effort=snapshot.effort;
    if(snapshot.permissionMode)info.nativeConfig={...info.nativeConfig,permissionMode:snapshot.permissionMode};
    info.needsUserInput = snapshot.state === 'waiting';
    info.isWaiting = info.needsUserInput;
    info.gcWorking = false;
    info.runStartedAt = snapshot.startedAt || 0;
    info.status = ['starting', 'running', 'waiting'].includes(snapshot.state) ? 'running'
      : snapshot.state === 'failed' ? 'error' : 'idle';
    entry.groupChatReady = snapshot.connection === 'connected';
    publish();
  });
  driver.on('lifecycle', event => {
    const entry = current();
    if (!entry) return;
    if (event.type === 'agent-turn-started') manager.noteAgentTurnStarted(id, event);
    if (event.type === 'agent-turn-complete') {
      // 引擎自己的回合结束信号：开始已从这里记，结束也从这里记。后台任务通知引发的回合
      // 不经 transcript 收尾，以前只记开始，「在忙」会一直挂着（2026-11-04 负责人 4.5 小时收不到消息）。
      manager.noteAgentTurnFinished(id, { completedAt: event.completedAt, turnId: event.turnId || null });
      entry.info.lastCompletedAt = driver.runtime.completedAt;
      entry.info.lastMessageTime = driver.runtime.completedAt;
      entry.info.lastOutputPreview = event.text || '';
      publish();
    }
    // 对账兜底放行的那一轮（2026-12-01）：没有引擎结束信号，「在忙」也要从这里清，否则组队派话仍判它在跑。
    if (event.type === 'submission-reconciled' && event.reconciliation?.source === 'hub-watchdog') {
      manager.noteAgentTurnFinished(id, { completedAt: event.reconciliation.at || Date.now(), turnId: event.turnId || null });
      publish();
    }
    // 引擎回显 = 这条提交真送到了（插话、排队后才发出的、插话后被提升成下一轮的都一样）：按提交号把待发箱里
    // 还挂着「已发未确认」的那一条结清（W-E）；停止时撤回的插话没有发出，从待发箱拿掉，留在卡片上可重发。
    if (event.clientSubmissionId && (event.type === 'submission-accepted' || (event.type === 'submission-cancelled' && event.withdrawn))) {
      try {
        const controller = manager.getChannelController?.();
        if (event.type === 'submission-accepted') controller?.confirmSubmitted?.(id, event.clientSubmissionId);
        else controller?.withdrawSubmitted?.(id, event.clientSubmissionId);
      } catch {}
    }
    manager.emit('native-agent-lifecycle', { ...event, sessionId: id });
  });
  driver.on('session-id-changed', event => {
    const entry = current();
    if (!entry) return;
    entry.info.ccSessionId = event.to;
    entry.info.transcriptPath = undefined;
    try { manager._channelController?.onIdChange?.(id, manager._channelKey ? manager._channelKey(id, entry.info.transcriptKind || entry.info.kind, entry.info) : event.to); }
    catch (error) { console.warn('[channel] 会话 id 换绑未同步到写锁：' + error.message); }
    manager._refreshOpenIdentity?.(id);
    publish();
  });
  driver.on('renamed',title=>{const entry=current();if(entry){entry.info.title=title;publish();}});
  driver.on('session-usage',usage=>{if(current())manager.emit('session-usage-snapshot',{sessionId:id,usage});});
  // 引擎流里自带的账号额度（rate_limit_event）：交给主进程按本会话的账号记账，右栏即时更新。
  driver.on('engine-prompt', event => { if (current()) manager.emit('native-claude-prompt', { sessionId: id, ...event }); });
  driver.on('rate-limit', info => { if (current()) manager.emit('claude-native-rate-limit', { sessionId: id, info }); });
  driver.on('backstage-updated', event => {
    if (current()) manager.emit('codex-backstage-updated', {sessionId:id, ...event});
  });
  driver.on('item', event => {
    const entry = current();
    if (!entry) return;
    manager.emit('native-agent-item', { ...event, sessionId: id, source: 'claude-stream-json',
      epoch: driver.runtime.epoch, providerSessionId: driver.sessionId });
    // 压缩完成（/compact 或自动压缩）：软压缩、自动续跑据此接续，与 PTY 的 SessionStart(compact) 同义（兼容必修 CL06）
    const message = event.message;
    if (message?.type === 'system' && message.subtype === 'compact_boundary') {
      const meta = message.compact_metadata || {};
      entry.info.lastCompactedAt = Date.now();
      manager.emit('native-agent-compacted', { sessionId: id, source: 'claude-stream-json',
        trigger: meta.trigger || null, preTokens: Number(meta.pre_tokens) || null,
        providerSessionId: driver.sessionId, transcriptPath: entry.info.transcriptPath || null });
      publish();
    }
  });
  driver.on('usage', usage => {
    const entry = current();
    if (!entry) return;
    Object.assign(entry.info, { contextUsed: usage.totalTokens, contextMax: usage.rawMaxTokens || usage.maxTokens,
      contextEffectiveMax: usage.maxTokens, contextPct: usage.percentage, contextEffectiveObservedAt: Date.now() });
    publish();
  });
  driver.on('migration-draft', text => {
    const entry = current();
    if (!entry) return;
    entry.info.nativeMigrationDraft = text;
    publish();
  });
  driver.on('action-error', message => {
    const entry = current();
    if (!entry) return;
    entry.info.nativeActionError = String(message);
    publish();
  });
  driver.on('diagnostic', event => {
    if (current()) manager.emit('native-agent-diagnostic', { sessionId: id, ...event });
  });
  setImmediate(() => {
    if (!current() || driver.closed) return;
    // An unstarted dev-group seat spawns its engine on first dispatch, not here.
    if (driver.runtime.connection === 'unstarted' && !driver.sharedRuntime) return;
    driver.start().catch(error => {
      if (!current()) return;
      driver.update({ state: 'failed', connection: 'disconnected', reason: error.message });
      driver.emit('action-error', error.message);
    });
  });
}

function claudeNativeReceipt(receipt) {
  const accepted = ['accepted', 'completed', 'failed', 'interrupted'].includes(receipt.sendStatus);
  return { ...receipt, sendStatus: receipt.sendStatus === 'queued' ? 'queued' : accepted ? 'ok' : receipt.sendStatus,
    status: receipt.sendStatus, mode: 'claude-stream-json', enterAttempts: 0,
    acknowledgementSource: accepted ? 'claude-stream-json' : null,
    acknowledgementTurnId: null, // Claude exposes a user UUID, not a provider turn ID.
  };
}

module.exports = { bindClaudeNativeSession, claudeNativeReceipt };
