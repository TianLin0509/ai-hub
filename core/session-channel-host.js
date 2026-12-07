'use strict';
// 控制器按子包写、不认识 session-manager；这里把 session-manager 的能力包成控制器要的 HOST 合同，
// 并给适配器拼出 ctx（合同见 core/channel/registry.js 顶部，含设计修订 1 第 1 条）。

const CHANNEL_ROUTED = Symbol.for('ai-hub.channel-routed');

const { isStructuredBackend } = require('./agent-runtime-mode');

// A direct native write can race terminal attachment. Its refusal is temporary,
// not a persistent runtime failure. Share recovery across all channel families;
// retain unrelated errors (approval, connection, tool failures) for the user.
function clearTerminalSendNotice(info) {
  if (!/^终端接管中，(?:请先交回卡片后再发送|这条消息未发送)/.test(info.nativeActionError || '')) return false;
  info.nativeActionError = null;
  return true;
}

// （发送路由、状态行、换号、问一下、键盘），交接后元数据对了它们就都对。
const STRUCTURED_BACKEND = Object.freeze({ claude: 'claude-stream-json', codex: 'codex-app-server', gemini: 'agy-acp' });
function followChannelMeta(info, channel) {
  if (channel === 'pty' || channel === 'pty-attached') {
    if (info.agentRuntime === 'pty' && !info.runtimeBackend) return false;
    info.agentRuntime = 'pty';
    info.runtimeBackend = null;
    if (info.nativeRuntime && typeof info.nativeRuntime === 'object') info.nativeRuntime = { ...info.nativeRuntime, connection: 'disconnected' };
    return true;
  }
  if (channel === 'structured' && (info.agentRuntime === 'pty' || !info.runtimeBackend) && info.channelPrimary === 'structured') {
    const backend = STRUCTURED_BACKEND[require('./channel/registry').channelFamily(info.kind)];
    if (!backend) return false;
    info.agentRuntime = null;
    info.runtimeBackend = backend;
    return true;
  }
  return false;
}

// 换到终端：清掉原生后端标记与快照，恢复后 agentRuntime='pty'、runtimeBackend=null，卡片按终端会话读取；
// 换到结构化：runtimeBackend 由 createSession 按 native 后端重新写入。
// m9：relaunchStructured 的 sameIdFallback、relaunchPty 的 channelHandoffId 透传到建会话 opts，由 Claude 启动函数使用。
// m21 评审 #14：适配器冷接时给的最新 model / effort 也带上（终端里改过模型，交回后不退回旧值）。
function channelLaunchOverrides(channel, options = {}) {
  const { manual = false, sameIdFallback, channelHandoffId, model, effort, newThread, resumeId,
    args, command, env } = options;
  const sqliteHome=options.sqliteHome || env?.CODEX_SQLITE_HOME;
  return {
    channelRuntime: channel,
    ...(newThread === true ? { codexSid: null, geminiChatId: null, acpSid: null, channelFreshThread: true } : {}),
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof effort === 'string' && effort ? { effort } : {}),
    ...(newThread === true || resumeId === null ? { channelNewThread: true } : {}),
    ...(Object.hasOwn(options, 'resumeId') ? { channelResumeId: resumeId } : {}),
    ...(Array.isArray(args) ? { channelPtyArgs: [...args] } : {}),
    ...(typeof command === 'string' && command.trim() ? { channelPtyCommand: command } : {}),
    ...(env && typeof env === 'object' ? { channelLaunchEnv: { ...env } } : {}),
    ...(typeof sqliteHome === 'string' && sqliteHome ? { channelSqliteHome: sqliteHome, codexHistorySqliteHome: sqliteHome } : {}),
    channelManual: channel === 'pty' && manual === true,
    ...(sameIdFallback !== undefined ? { sameIdFallback } : {}),
    ...(channelHandoffId ? { channelHandoffId: String(channelHandoffId) } : {}),
    ...(channel === 'pty' ? { runtimeBackend: null, nativeRuntime: null, nativeConfig: null } : { agentRuntime: null }),
  };
}

function createChannelHost(manager) {
  const session = id => manager.sessions?.get(id) || null;
  // 负责人 #634 N2：挂接终端迟到完成（交接已超时 / 被强制出口取代）时，立刻摘掉自己挂上的终端，不留第二个写入方。
  const attachLive = async (ctx, pending) => {
    const token = ctx.channelToken;
    const superseded = () => Object.assign(new Error('这次挂接已被取代'), { code: 'SUPERSEDED' });
    if (typeof token === 'function' && !token()) throw superseded();   // 已作废：不再挂
    const handle = await pending();
    if (typeof token === 'function' && !token()) {
      // 只摘自己挂上的那个（之后的新交接若已挂了别的终端，不动它）。
      try { const s = session(ctx.sessionId); if (!s?.attachedPty || s.attachedPty === handle) await manager.stopAttachedPty(ctx.sessionId, {}); } catch (error) { console.warn('[channel] stop superseded attach failed:', ctx.sessionId, error.message); }
      throw superseded();
    }
    return handle;
  };
  const isStructured = s => !!s && isStructuredBackend(s.info);
  try { require('./channel/tool-activity').attach(manager); } catch {}
  const host = {
    context(sessionId) {
      // 取值器：交接中会话对象会被换成新进程，适配器每次读到的都是当前这一份。
      const info = () => session(sessionId)?.info || manager._channelResumeMeta?.get(sessionId) || {};
      const ctx = {
        sessionId,
        get kind() { const i = info(); return i.transcriptKind || i.kind; },
        get info() { return info(); },
        get cwd() { return info().cwd; },
        get handle() { return session(sessionId)?.pty || null; },
        // 修订 1：当前结构化句柄 / 当前 PTY 句柄（挂接的 TUI 优先），不存在为 null。
        get structured() { const s = session(sessionId); return isStructured(s) ? s.pty : null; },
        get pty() { const s = session(sessionId); return s?.attachedPty || (s && !isStructured(s) ? s.pty : null); },
        // 构建结构化 session 用的启动参数（建会话时的 opts、cwd、env）。
        get options() { return session(sessionId)?.channelLaunch || null; },
        get transcriptPath() { return info().transcriptPath || null; },
        // m11：建会话时的 opts / env，以及 HubData 目录。
        get opts() { return session(sessionId)?.channelLaunch?.opts || null; },
        get env() { return session(sessionId)?.channelLaunch?.env || null; },
        get dataDir() { return require('./data-dir').getHubDataDir(); },
        stopCurrent: (o = {}) => manager.stopSessionForChannel(sessionId, o),
        // 评审 N2：带上控制器给的交接代号，作废的交接不再启动、启动了也会自己停掉。
        relaunchStructured: (o = {}) => manager.switchSessionChannel(sessionId, 'structured', { ...o, channelToken: ctx.channelToken }),
        // 统一入口：relaunchPty({resumeId, attach, command|args, env, remoteUrl}) 与 startPty 同义。
        relaunchPty: (o = {}) => ctx.startPty(o),
        // 修订 1：PTY 的启动与结束都交给 core（node-pty、隐藏窗口、进程树结束）。
        //   attach=false：以终端重开同一会话（冷接）；attach=true：在会话上挂第二个终端（热接，command 或 args 必填）。
        startPty: (o = {}) => (o.attach
          ? attachLive(ctx, () => manager.spawnAttachedPty(sessionId, { command: o.command || [].concat(o.args || []).join(' '), cwd: o.cwd, env: o.env }))
          : manager.switchSessionChannel(sessionId, 'pty', { ...o, channelToken: ctx.channelToken })),
        stopPty: (handle = null, o = {}) => {
          const s = session(sessionId);
          if (s?.attachedPty && (!handle || handle === s.attachedPty)) return manager.stopAttachedPty(sessionId, o);
          // 负责人 #1799 ①：只收挂接终端的调用（attachedOnly）找不到挂接句柄时什么都不停——绝不落到停主进程（Codex 的 app-server）。
          if (o.attachedOnly) return true;
          return manager.stopSessionForChannel(sessionId, o);
        },
        // 终审 m21 P2-1：适配器可要更多行（agy 引导页标题在屏幕上半，默认末尾 12 行看不到）。
        screenText: (o = {}) => manager.getChannelScreenText?.(sessionId, o) || '',
        writeRaw: data => { const s = session(sessionId); const p = s?.attachedPty || s?.pty; if (p && typeof p.write === 'function') p.write(data); },
        // 真实按键（prelude 处理信任提示、横幅、🔒）；与 writeRaw 同义。
        writeKeys: keys => ctx.writeRaw(keys),
        // 修订 6 K3：按键次数按当前 PTY 句柄记（新终端从 0 开始）；句柄没登记屏幕时返回 null，由调用方自己计数。
        consumePreludeRetry: (key, max = 3) => {
          const s = session(sessionId); const p = s?.attachedPty || s?.pty;
          const screen = require('./channel/screen');
          return p && screen.hasPty(p) ? screen.consumeRetry(p, key, max) : null;
        },
        // 在会话上挂一个终端跑 command（等同 startPty({attach:true, command})），返回 {pid}。
        spawnPty: (command, o = {}) => { const p = manager.spawnAttachedPty(sessionId, { command, env: o.env, cwd: o.cwd }); return { pid: p.pid, handle: p }; },
        killPty: (o = {}) => ctx.stopPty(null, o),
        // 等 PTY 就绪：循环读屏幕，prelude 认出遮挡就按键，isReady 为真时返回。
        // 修订 4 第 9 条签名 waitPtyReady(handle, {prelude, maxRetries, retryDelayMs})；也接受只传选项对象。
        async waitPtyReady(handleOrOpts = {}, maybeOpts = undefined) {
          const opts = maybeOpts || (handleOrOpts && typeof handleOrOpts.write !== 'function' ? handleOrOpts : {});
          const { timeoutMs = 30000, prelude = null, isReady = null, intervalMs = 300, maxRetries = 10, retryDelayMs = 500 } = opts;
          const deadline = Date.now() + timeoutMs;
          let presses = 0;
          while (Date.now() < deadline) {
            const text = ctx.screenText();
            const action = typeof prelude === 'function' ? prelude(text) : null;
            // 控制器在 ready 期间已有持续监视（ctx.preludeManaged）：这里只判就绪，不另按键，免得两边都按 R。
            const budget = action?.keys && !ctx.preludeManaged
              ? (ctx.consumePreludeRetry(String(action.id || action.keys), action.maxRetries ?? maxRetries) ?? presses < (action.maxRetries ?? maxRetries))
              : false;
            if (budget) {
              ctx.writeRaw(action.keys); presses++;
              await new Promise(r => setTimeout(r, action.delayMs ?? retryDelayMs)); continue;
            }
            const ready = typeof isReady === 'function' ? await isReady(text) : !!manager.getGroupChatReady?.(sessionId);
            if (ready) return true;
            await new Promise(r => setTimeout(r, intervalMs));
          }
          throw Object.assign(new Error(`终端 ${Math.round(timeoutMs / 1000)} 秒内未就绪`), { code: 'TIMEOUT' });
        },
        killTree: (pid, o = {}) => manager.killChannelProcessTree(sessionId, pid, o),
        log: (event, detail) => manager.emit?.('channel-log', { sessionId, event, detail }),
      };
      return ctx;
    },
    async deliver(sessionId, text, { source = 'user', options = {} } = {}) {
      const s = session(sessionId);
      if (!s) return Promise.resolve({ ok: false, notSent: true, error: 'no-session' });
      const kind = s.info.transcriptKind || s.info.kind;
      const watcher = require('./group-chat-watcher');
      const result = await watcher.sendToPty(sessionId, text, kind, { requireReady: false, ...options, channelSource: source, [CHANNEL_ROUTED]: true });
      if (result?.ok && !result.queued && !result.notSent && !result.needsTerminal && result.sendStatus !== 'stuck'
          && session(sessionId) === s && clearTerminalSendNotice(s.info)) {
        manager.emit('session-updated', manager._toPublic(s.info));
      }
      return result;
    },
    // 真实 agy 实测同一条 AI 消息走结构化的 token 用量 = 走终端的 0.99 倍（最严口径 1.19 倍），调用次数、规则注入次数相同。
    // 宿主不再提供 aiTurnsUseTerminal / isAiTerminalOnly / markAiTerminalOnly：控制器按可选调用处理（缺省 = 不转终端），
    setChannel(sessionId, { channel, fence, channelPrimary, manual, unknownTool = null } = {}) {
      const s = session(sessionId);
      if (!s) return;
      const epoch = manager._channelController?.getState(sessionId)?.epoch;
      Object.assign(s.info, { channel, channelFence: fence, channelManual: channel === 'pty' && manual === true,
        ...(Number.isSafeInteger(epoch) ? { channelEpoch: epoch } : {}), ...(channelPrimary ? { channelPrimary } : {}), channelUnknown: unknownTool || null });
      if (channel === 'structured') clearTerminalSendNotice(s.info);
      // 挂接时 Codex 结构化后端仍在用，改掉 runtimeBackend 会让宿主把它当成已不是结构化会话。
      // fence 持久化必须先于任何新的写入（修订 4 第 2 条）：同步落盘。
      try { require('./session-store').saveSessionFile(sessionId, { ...s.info, updatedAt: Date.now() }); } catch (error) { console.warn('[channel] persist fence failed:', error.message); }
      try { manager.emit('session-updated', manager._toPublic(s.info)); } catch {}
      // 交回结构化：起结构化时补进来的终端轮次（agy 加载回放）发生在界面还当它是终端会话的时候，那次刷新信号被按终端处理。
      const handle = s.pty;
      if (channel === 'structured' && handle && typeof handle === 'object' && 'threadId' in handle) {
        // catchUp：终端可能连聊了几轮，卡片按整段历史补齐（不按单轮 / 旧 turnId 裁剪），所以不带 turnId。
        try { manager.emit('codex-content-updated', { sessionId, threadId: handle.threadId, turnId: null, catchUp: true,
          epoch: handle.runtime?.epoch, revision: handle.contentRevision, reason: 'channel-structured' }); } catch {}
      }
    },
    // 交接进行中的状态落盘（停来源之前），结束时清掉。
    persistHandoff(sessionId, handoff) {
      const s = session(sessionId);
      if (!s) return;
      s.info.channelHandoff = handoff || null;
      require('./session-store').saveSessionFile(sessionId, { ...s.info, updatedAt: Date.now() });
    },
    channelPids: sessionId => manager.channelPids?.(sessionId) || null,
    currentPid: sessionId => { const p = manager.channelPids?.(sessionId); return p ? (p.structured || p.main || null) : null; },
    wasTurnActive: sessionId => ['running', 'waiting', 'submitting'].includes(session(sessionId)?.info?.nativeRuntime?.state)
      || session(sessionId)?.info?.status === 'running',
    // m8：状态行「工具正在跑」——结构化运行态里有未结束的工具调用。
    // m22：按结构化事件判断（Claude tool_use/tool_result、Codex/ACP items），见 core/channel/tool-activity.js。
    isToolRunning: sessionId => { const r = session(sessionId)?.info?.nativeRuntime; return !!(r && (r.activeTool || r.toolRunning || (Array.isArray(r.activeTools) && r.activeTools.length))) || require('./channel/tool-activity').isToolRunning(manager, sessionId); },
    activeTool: sessionId => require('./channel/tool-activity').activeTools(manager, sessionId)[0] || null,
    // m19 #957：Claude 结构化「正在提交给 Claude」（state=starting，首个输出前）也算本轮在跑——
    // 此时点「后台」要登记延后，不能直接冷接把刚提交的这一轮打断。
    channelSwitchMode: () => { try { return require('./hub-config').getConfig().channelSwitch; } catch { return 'direct'; } },
    isTurnActive: sessionId => !!manager.isAgentTurnActive?.(sessionId)
      || ['running', 'waiting'].includes(session(sessionId)?.info?.nativeRuntime?.state)
      // 提交中只在结构化在线时认（走终端时 nativeRuntime 是停下前的旧快照，别让它一直挂成在跑）。
      || (!!session(sessionId)?.info?.runtimeBackend && ['starting', 'submitting'].includes(session(sessionId)?.info?.nativeRuntime?.state)),
    // W-A + W-B（负责人 #1942 ②）：破坏性 / 换线程斜杠命令判定，用 W-A 的 blockedForSession；W-A 未合入时不拦。
    slashBlocked(sessionId, text) {
      let blockedFor = null;
      try { blockedFor = require('./slash-command-route').blockedForSession; } catch { return null; }
      return typeof blockedFor === 'function' ? blockedFor(session(sessionId)?.info || null, text) : null;
    },
    // W-B（负责人 #1808 P2-3）：走终端时 CLI 在等用户确认（权限 / 选择，Claude Notification hook 记成 needs-input）。
    terminalNeedsInput: sessionId => {
      const info = session(sessionId)?.info;
      return !!info && !info.runtimeBackend && (info.needsUserInput === true || info.attentionState === 'needs-input');
    },
    async interrupt(sessionId) {
      const p = session(sessionId)?.pty;
      if (typeof p?.interrupt === 'function') return p.interrupt();
      if (p && typeof p.write === 'function') p.write('\x1b');
      return null;
    },
    holderOf(sessionId) {
      const s = session(sessionId);
      const pid = Number(s?.pty?.runtime?.childPid || s?.pty?.pid);
      return pid > 0 ? { pid, birth: Date.now() } : null;
    },
    isChannelDead(sessionId) {
      const s = session(sessionId);
      if (!s?.pty || s.pty.closed) return true;
      const state = s.info?.nativeRuntime?.connection;
      return ['disconnected', 'exited', 'failed', 'closed'].includes(String(state || ''));
    },
    // 打开即可输入（2026-12-02）：结构化 Claude 进程还在启动（spawn → initialize 应答之前）。
    // 只认 Claude stream-json：它的连接状态在 initialize 应答后才变 connected（claude-native-session._start）。
    isStructuredStarting(sessionId) {
      const s = session(sessionId);
      if (!s?.pty || s.pty.closed || s.pty.reconnecting || s.pty.reconnectPending) return false;
      const backend = s.info?.runtimeBackend;
      const connection = String(s.pty.runtime?.connection || s.info?.nativeRuntime?.connection || '');
      if (backend === 'claude-stream-json') return connection === 'connecting';
      // Antigravity 结构化（2026-12-03 扩展）：ACP 会话建好就报 connected，之后还要设模型 / 思考档 / 模式（bootstrapping）——
      // 这段发的话引擎会报「原生配置尚未确认」，同样先进待发箱，等 bound（真正就绪）后按序发出。
      // 只认启动期的 bootstrapping：会话中途换模型（configuring）失败时不发 bound，算进来会把输入永久扣住（审查）。
      if (backend === 'agy-acp') return connection === 'connecting' || (connection === 'connected' && !!s.pty.bootstrapping);
      return false;
    },
    // 待发箱对账：剥掉 Hub 自己附的规则 / 工作区规则 / 梦境索引块与粘贴外壳，只比用户的话。
    cleanUserText: text => require('./synthetic-user-filter').splitHubEnvelopes(text).text,
    onTurnCut(sessionId, info = {}) { manager.emit?.('channel-turn-cut', { sessionId, ...info }); },
    rebindOwner(sessionId) { manager._refreshOpenIdentity?.(sessionId); },
  };
  return host;
}

module.exports = { followChannelMeta, STRUCTURED_BACKEND, createChannelHost, channelLaunchOverrides, CHANNEL_ROUTED };
