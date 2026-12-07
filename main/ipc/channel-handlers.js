'use strict';
//   renderer → main：
//     channel:takeover        {sessionId, to:'pty'|'structured'} → {ok, error?, channel?}
//     channel:resolve-unknown {sessionId, unknownId, epoch, action:'continue'|'discard'} → {ok, error?, stale?}（CAS，旧卡失效）
//     channel:resolve-outbox  {sessionId, id, action:'resend'|'drop'} → {ok, error?}（同义：channel:resolve-undelivered）
//     channel:get-state       {sessionId} → channel-state 负载 | null
//     channel:takeover 还接受 immediate:boolean（缺省=回合在跑时本轮结束后再切，回 {ok, deferred, deferredTo}）与 cols/rows
//       cold:true 跳过 Codex 热接直接冷接（K5「本轮结束后冷接」= {cold:true}，「立即冷接」= {cold:true, immediate:true}）
//     channel:cancel-deferred {sessionId} → {ok}（取消「本轮结束后接管 / 交回」）
//     channel:force-pty       {sessionId, cols?, rows?} → {ok, error?, channel?}（修订 6 K6：不排队、作废当前交接、同 id 起终端）
//   main → renderer：
//     channel-outbox-delivered {sessionId, outboxId, clientSubmissionId, source, replay, result}  待发箱条目最终送达
//     channel-input-dropped {sessionId, reason}  交接中丢弃的原始按键（提示用）
//     channel-state {sessionId, channel, phase, step, stepTotal, etaSec, reason, stepDetail, fence, unknownTool, blocked,
//                    outboxPending, uncertainSends:[{id,text,source}], auto, lastOutputAt, channelPrimary, manual}

function validSessionId(id) { return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id); }

function registerChannelIpc(ipcMain, { getController, sendToRenderer = () => {}, logger = console } = {}) {
  const controller = () => (typeof getController === 'function' ? getController() : null);
  let subscribed = null;
  const subscribe = () => {
    const c = controller();
    if (!c || subscribed === c) return c;
    subscribed = c;
    c.on('channel-state', payload => {
      try { sendToRenderer('channel-state', payload); }
      catch (error) { logger.warn?.('[channel] channel-state broadcast failed:', error.message); }
    });
    // 「已排队」之后的最终送达回执（修订 4 第 4 条）。
    // m18 合同：排队条目最终结算（delivered / not-sent / dropped）。
    c.on('submission-settled', payload => {
      try { sendToRenderer('channel-submission-settled', payload); }
      catch (error) { logger.warn?.('[channel] submission-settled broadcast failed:', error.message); }
    });
    c.on('outbox-delivered', payload => {
      try { sendToRenderer('channel-outbox-delivered', payload); }
      catch (error) { logger.warn?.('[channel] outbox-delivered broadcast failed:', error.message); }
    });
    return c;
  };
  subscribe();

  ipcMain.handle('channel:takeover', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (!['pty', 'structured'].includes(request.to)) return { ok: false, error: '目标通道无效' };
    const c = subscribe();
    if (!c?.has(request.sessionId)) return { ok: false, error: '这个会话没有用结构化主通道' };
    const dim = v => (Number.isInteger(v) && v > 0 && v < 1000 ? v : null);
    try {
      return await c.takeover(request.sessionId, request.to, { reason: null,
        immediate: request.immediate === true, cold: request.cold === true, cols: dim(request.cols), rows: dim(request.rows) });
    }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('channel:resolve-unknown', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = subscribe();
    if (!c?.has(request.sessionId)) return { ok: false, error: '这个会话没有用结构化主通道' };
    try { return await c.resolveUnknown(request.sessionId, request.action, { unknownId: request.unknownId, epoch: request.epoch }); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  // 「这句话可能没送到」③卡：resend 重发 / drop 不发（设计修订 1 第 2 条）。
  const resolveOutbox = async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (typeof request.id !== 'string' || !request.id) return { ok: false, error: '条目无效' };
    const c = subscribe();
    if (!c?.has(request.sessionId)) return { ok: false, error: '这个会话没有用结构化主通道' };
    try { return await c.resolveUndelivered(request.sessionId, request.id, request.action); }
    catch (error) { return { ok: false, error: error.message }; }
  };
  // channel:resolve-outbox 是 UI 合同名（m8）；resolve-undelivered 保留为同义入口。
  ipcMain.handle('channel:resolve-outbox', resolveOutbox);
  ipcMain.handle('channel:resolve-undelivered', resolveOutbox);
  ipcMain.handle('channel:cancel-deferred', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = subscribe();
    return { ok: !!c?.cancelDeferred?.(request.sessionId) };
  });
  // 「继续被中断的这一轮」：直接切到终端时中断了回合，用户点按钮才往终端发一句继续（不自动发）。
  ipcMain.handle('channel:continue-interrupted', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = subscribe();
    if (!c?.has(request.sessionId)) return { ok: false, error: '这个会话没有用结构化主通道' };
    try { return await c.continueInterrupted(request.sessionId); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('channel:force-pty', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = subscribe();
    if (!c?.has(request.sessionId)) return { ok: false, error: '这个会话没有用结构化主通道' };
    const dim = v => (Number.isInteger(v) && v > 0 && v < 1000 ? v : null);
    try { return await c.forceTerminal(request.sessionId, { cols: dim(request.cols), rows: dim(request.rows) }); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  //   channel:view {sessionId, viewing:boolean}        界面上报是否正看着真实终端（离开满 3 分钟、无回合无排队 → 静默交回）
  //   channel:cancel-queued {sessionId, outboxId}      排队气泡「撤回」
  //   channel:send-queued-now {sessionId}              排队气泡「打断并立即发送」
  //   channel:open-terminal-and-type {sessionId, text, cols?, rows?}  W-A：打开真实终端并把 text 送进终端（空文本只打开）
  ipcMain.handle('channel:view', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    return { ok: !!subscribe()?.noteView?.(request.sessionId, request.viewing === true) };
  });
  ipcMain.handle('channel:cancel-queued', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    if (typeof request.outboxId !== 'string' || !request.outboxId) return { ok: false, error: '条目无效' };
    return { ok: !!subscribe()?.cancelQueued?.(request.sessionId, request.outboxId) };
  });
  ipcMain.handle('channel:send-queued-now', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = subscribe();
    if (!c?.has(request.sessionId)) return { ok: false, error: '这个会话没有用结构化主通道' };
    try { return await c.sendQueuedNow(request.sessionId); }
    catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('channel:open-terminal-and-type', async (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return { ok: false, error: '会话 ID 无效' };
    const c = subscribe();
    if (!c) return { ok: false, error: 'no-controller', message: '通道控制器未就绪' };
    const dim = v => (Number.isInteger(v) && v > 0 && v < 1000 ? v : null);
    const text = typeof request.text === 'string' ? request.text : '';
    try { return await c.openTerminalAndType(request.sessionId, text, { cols: dim(request.cols), rows: dim(request.rows) }); }
    catch (error) { return { ok: false, error: error.message, message: error.message }; }
  });
  ipcMain.handle('channel:get-state', (_event, request = {}) => {
    if (!validSessionId(request.sessionId)) return null;
    const c = subscribe();
    const st = c?.getState(request.sessionId) || null;
    if (!st) return null;
    // W-B 验收：只切视图时进程号 0 变化——顺带给出当前写入方的进程号（只读）。
    let pids = null;
    try { pids = c.host?.channelPids?.(request.sessionId) || null; } catch {}
    return pids ? { ...st, pids } : st;
  });
  return { subscribe };
}

module.exports = { registerChannelIpc };
