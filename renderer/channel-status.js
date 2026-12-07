'use strict';

//   ② 90 秒没有真实输出：状态行变成「点这里看后台」，后台按钮带小圆点；有输出即复原
//   ③ 需要用户决定的事（结果不明、需要在终端里做）作为卡片进对话流，不做浮层横幅

const STALE_OUTPUT_MS = 90 * 1000;
const PENDING_HINT = '终端这一轮在跑：这里发的话排到这一轮结束后发送';
const FALLBACK_PREFIX = /^已转到终端继续\s*·\s*(?:原因[：:]\s*)?/;
const UNSURE_CARD_MS = 10 * 60 * 1000;
const AI_SOURCES = new Set(['group', 'auto']);
const QUIET_TEXT = {
  'ai-replay': n => `${n > 1 ? n + ' 条' : ''}团队消息交接时没确认送到，已自动补发`,
  'ai-returned': n => `${n > 1 ? n + ' 条' : ''}团队消息补发后仍没送到，已退回发件方`,
  superseded: n => `之前${n > 1 ? ' ' + n + ' 句' : '一句'}没确认送到的话已收起（你已继续对话）`,
};

function formatAge(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

// 状态行①只放短句，完整原因放 hover（设计修订 3 F2）。
const REASON_MAX = 28;
function shortReason(text, max = REASON_MAX) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('；'), cut.lastIndexOf('，'), cut.lastIndexOf('。'));
  return (stop >= 8 ? cut.slice(0, stop) : cut.slice(0, max - 1)) + '…';
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object' || !event.sessionId) return null;
  const channel = ['structured', 'pty', 'pty-attached'].includes(event.channel) ? event.channel : null;
  const phase = ['active', 'handing-off', 'failed'].includes(event.phase) ? event.phase : 'active';
  const tool = event.unknownTool && typeof event.unknownTool === 'object'
    ? { id: String(event.unknownTool.id || ''), name: String(event.unknownTool.name || '').trim() || '工具',
      // 设计修订 4 第 5 条：卡片绑定是哪一次不明（unknownId + epoch），按钮提交时带上做 CAS。
      unknownId: String(event.unknownTool.unknownId || event.unknownTool.id || ''),
      epoch: event.unknownTool.epoch ?? null }
    : null;
  return {
    sessionId: String(event.sessionId),
    channel,
    phase,
    step: Number(event.step) || 0,
    stepTotal: Number(event.stepTotal) || 0,
    etaSec: Number(event.etaSec) || 0,
    reason: String(event.reason || '').trim(),
    stepDetail: String(event.stepDetail || '').trim(),
    fence: Number(event.fence) || 0,
    unknownTool: tool,
    outboxPending: Math.max(0, Number(event.outboxPending) || 0),
    // 「待发 N 条」只数还没开始写的；正在发、等确认的那条不算（旧事件没有这个字段时退回 outboxPending）。
    outboxQueued: Math.max(0, Number(event.outboxQueued ?? event.outboxPending) || 0),
    // m19 #1076：组队等投递方自己扣着的条数（不在待发箱里），只用于显示「待发 N 条」。
    heldElsewhere: Math.max(0, Number(event.heldElsewhere) || 0),
    lastOutputAt: Number(event.lastOutputAt) || 0,
    // 自动兜底：合同字段 auto:true；core 的状态里以 manual:false + 「已转到终端继续」原因表达，两种都认。
    toolRunning: event.toolRunning === true,
    // m22：正在跑的工具（结构化事件判断），状态行写「正在执行 Bash」。
    activeTool: event.activeTool && typeof event.activeTool === 'object' && event.activeTool.name
      ? { name: String(event.activeTool.name), startedAt: Number(event.activeTool.startedAt) || 0,
        // U3：工具参数的一句短话（命令 / 文件名），侧栏雷达显示「正在运行 npm test」。
        detail: String(event.activeTool.detail || '') } : null,
    // 修订 5 B2：已登记「本轮结束后切到终端」。
    deferredTo: ['pty', 'structured'].includes(event.deferredTo) ? event.deferredTo : null,
    // W-B：延后的缘由（card-queued = 卡片里发的话在等终端这一轮结束）与卡片排队条数。
    deferReason: String(event.deferReason || ''),
    cardQueued: Math.max(0, Number(event.cardQueued) || 0),
    // 打开即可输入（2026-12-02）：结构化进程启动中 / 启动失败（启动期间排的话还在待发箱）。
    structuredStart: ['connecting', 'failed'].includes(event.structuredStart) ? event.structuredStart : null,
    startReason: String(event.startReason || ''),
    // 负责人 #1808 P2-3：Claude 真实终端里在等你确认（权限 / 选择）。
    terminalNeedsInput: event.terminalNeedsInput === true,
    // 负责人 #489：Codex 挂接中终端里有待确认的审批，交回按 K2 延后到审批确认、该回合结束后。
    approvalPending: event.approvalPending === true || event.deferReason === 'terminal-approval'
      || event.terminalApprovalPending === true,
    // 可提升 2：交接时带上的模型与思考档。
    carried: event.carried && typeof event.carried === 'object'
      ? { model: String(event.carried.model || ''), effort: String(event.carried.effort || '') } : null,
    auto: event.auto === true || (event.manual === false && FALLBACK_PREFIX.test(String(event.reason || ''))),
    // 设计修订 6 K5：回合进行中热接失败，不静默改冷接，给两个选择。
    hotAttachFailed: event.hotAttachFailed && typeof event.hotAttachFailed === 'object'
      ? { error: String(event.hotAttachFailed.error || ''), at: Number(event.hotAttachFailed.at) || 0 } : null,
    // 直接切到终端时中断了回合（主进程 getState().interruptedTurn{at}）：状态行给「继续被中断的这一轮」。
    interruptedTurn: event.interruptedTurn && typeof event.interruptedTurn === 'object' ? { at: Number(event.interruptedTurn.at) || 0 } : null,
    uncertainSends: Array.isArray(event.uncertainSends)
      ? event.uncertainSends.filter(item => item && item.id && !AI_SOURCES.has(item.source)).map(item => ({ id: String(item.id), text: String(item.text || ''),
        why: String(item.why || ''), at: Number(item.at) || 0, channel: String(item.channel || '') }))
      : [],
    agentName: String(event.agentName || '').trim() || 'AI',
    quietNote: event.quietNote && QUIET_TEXT[event.quietNote.kind]
      ? { kind: event.quietNote.kind, count: Number(event.quietNote.count) || 1, at: Number(event.quietNote.at) || 0 } : null,
  };
}

// 每个会话一份最新状态，外加本地的「用户已处理」记录（决策卡变灰留痕用）。
function createChannelStateStore() {
  const states = new Map();
  const listeners = new Set();
  const notify = sessionId => { for (const fn of listeners) { try { fn(sessionId); } catch {} } };
  return {
    apply(event) {
      const next = normalizeEvent(event);
      if (!next) return null;
      const prev = states.get(next.sessionId) || {};
      const merged = { ...next, updatedAt: Date.now() };
      // 用户已对同一个工具做过决定：保留已处理记录，等主进程清掉 unknownTool 后再一起消失。
      merged.unknownResolved = prev.unknownResolved && next.unknownTool && prev.unknownResolved.toolId === next.unknownTool.unknownId
        ? prev.unknownResolved : null;
      // 「这条需要在终端里做」：主进程在 channel-state 里带 needsTerminal{text,at}（m18 合同，用户接管或下一条正常提交后清空）；
      // 没带这个字段时沿用本地由发送回执置上的那张卡。已处理的卡留痕到用户关掉。
      if (event && Object.prototype.hasOwnProperty.call(event, 'needsTerminal')) {
        const nt = event.needsTerminal;
        if (nt && typeof nt === 'object') {
          const at = Number(nt.at) || 0;
          merged.needsTerminal = prev.needsTerminal && prev.needsTerminal.at === at ? prev.needsTerminal
            : { command: String(nt.text || '').trim().split(/\s+/)[0] || '', at, done: '' };
        } else merged.needsTerminal = prev.needsTerminal && prev.needsTerminal.done ? prev.needsTerminal : null;
      } else merged.needsTerminal = prev.needsTerminal || null;
      // 交接完成那一刻记下时间，状态行在随后 60 秒里说明「已带上：模型 · 思考」。
      merged.carriedAt = next.carried && next.phase === 'active'
        ? (prev.carried && prev.carriedAt && prev.carried.model === next.carried.model && prev.carried.effort === next.carried.effort ? prev.carriedAt : Date.now())
        : 0;
      // 「可能没送到」的条目：主进程列出仍待决定的，本地记下用户已点过的（变灰留痕，主进程移除后消失）。
      const handled = prev.sendsHandled || {};
      merged.sendsHandled = {};
      for (const item of merged.uncertainSends) if (handled[item.id]) merged.sendsHandled[item.id] = handled[item.id];
      // 收起后用户点开过的（10 分钟后也照常显示为卡片）。
      const expanded = prev.sendsExpanded || {};
      merged.sendsExpanded = {};
      for (const item of merged.uncertainSends) if (expanded[item.id]) merged.sendsExpanded[item.id] = true;
      // 一次「已转到终端继续」的原因要留到用户回到卡片，期间普通 active 事件不带原因也不能抹掉它。
      merged.fallbackReason = next.channel === 'structured' ? ''
        : (next.auto && next.reason ? next.reason.replace(FALLBACK_PREFIX, '') || next.reason : prev.fallbackReason || '');
      states.set(next.sessionId, merged);
      notify(next.sessionId);
      return merged;
    },
    get(sessionId) { return states.get(String(sessionId)) || null; },
    markUnknownResolved(sessionId, action) {
      const state = states.get(String(sessionId));
      if (!state || !state.unknownTool) return null;
      state.unknownResolved = { toolId: state.unknownTool.unknownId, action };
      notify(state.sessionId);
      return state;
    },
    markSendHandled(sessionId, id, action) {
      const state = states.get(String(sessionId));
      if (!state || !(state.uncertainSends || []).some(item => item.id === id)) return null;
      state.sendsHandled = { ...(state.sendsHandled || {}), [id]: action };
      notify(state.sessionId);
      return state;
    },
    expandSends(sessionId) {
      const state = states.get(String(sessionId));
      if (!state || !(state.uncertainSends || []).length) return null;
      state.sendsExpanded = { ...(state.sendsExpanded || {}) };
      for (const item of state.uncertainSends) state.sendsExpanded[item.id] = true;
      notify(state.sessionId);
      return state;
    },
    markNeedsTerminal(sessionId, command) {
      const id = String(sessionId);
      const state = states.get(id) || { sessionId: id, channel: null, phase: 'active' };
      state.needsTerminal = { command: String(command || '').trim(), at: Date.now(), done: '' };
      states.set(id, state);
      notify(id);
      return state;
    },
    resolveNeedsTerminal(sessionId, done) {
      const state = states.get(String(sessionId));
      if (!state || !state.needsTerminal) return null;
      if (done) state.needsTerminal.done = done; else state.needsTerminal = null;
      notify(state.sessionId);
      return state;
    },
    delete(sessionId) { states.delete(String(sessionId)); },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

function channelOf(session, state) {
  if (state && state.channel) return state.channel;
  if (session && ['structured', 'pty', 'pty-attached'].includes(session.channel)
      && session.channelPrimary === 'structured') return session.channel;
  if (session && session.channelPrimary === 'structured') return 'structured';
  return null;
}

function lastOutputAt(session, state) {
  return Math.max(
    Number(state && state.lastOutputAt) || 0,
    Number(session && session.nativeFeedback && session.nativeFeedback.receivedAt) || 0,
    Number(session && session.lastOutputAt) || 0,
  );
}

function toolRunning(session, state) {
  if (state && state.toolRunning === true) return true;
  if (session && session.currentCardActivity && session.currentCardActivity.status === 'running') return true;
  return !!(session && Array.isArray(session.liveToolActivities)
    && session.liveToolActivities.some(item => item && item.status === 'running'));
}

/**
 *
 * 输出：状态行要显示的东西。channel 为 null 表示这是老的纯终端会话，调用方保持原样显示。
 */
// 真机实测的交接用时（2026-11-30 m19 整轮）：Claude 冷接到终端约 8 秒、交回约 1 秒；Codex 热接约 8 秒、交回约 1 秒。
// Antigravity（gemini 一族）冷切实测：去终端 agy.exe 首字节约 15–22 秒，回卡片冷启 agy acp 约 25–30 秒（P1-2）。
const HANDOFF_ETA_SEC = Object.freeze({ claude: { pty: 8, structured: 1 }, codex: { pty: 8, structured: 1 },
  gemini: { pty: 15, structured: 25 } });
function measuredHandoffEta(session, state) {
  const kind = String(session?.kind || '');
  const family = /^codex/.test(kind) ? 'codex' : /^claude/.test(kind) ? 'claude'
    : (/^(gemini|agy|antigravity)/.test(kind) || session?.runtimeBackend === 'agy-acp') ? 'gemini' : null;
  // 交接中事件里的 channel 是来源：从结构化出发就是去终端。
  const to = state?.channel === 'structured' ? 'pty' : 'structured';
  const sec = family && HANDOFF_ETA_SEC[family][to];
  return sec ? ` · 约 ${sec} 秒` : '';
}

function deriveChannelStatus(session, state, { now = Date.now(), runtime = null } = {}) {
  const channel = channelOf(session, state);
  const empty = { channel: null, text: '', tone: '', stale: false, staleText: '', backstageDot: false,
    composerHint: '', takeoverLabel: '', takeoverTo: '', busy: false, override: false, staleAge: '', title: '',
    deferred: false, forceAvailable: false, carriedText: '', cancelDeferred: false, interruptedTurn: false };
  if (!channel) return empty;
  const phase = state && state.phase || 'active';
  const result = { ...empty, channel, interruptedTurn: !!(state && state.interruptedTurn) };

  if (phase === 'handing-off') {
    // 设计修订 6 K9：显示步骤名（core 的 stepDetail），不显示「第 3/10 步」。
    // 负责人 #1850：「正在启动真实终端 · 已 N 秒」要整句显示（16 字会截掉秒数）
    const step = state.stepDetail ? ` · ${shortReason(state.stepDetail, 20)}` : '';
    // 负责人 #1151（总顾问意见 3）：预计时间用真机实测，不用控制器的粗估；没实测过的家族不写秒数。
    const eta = measuredHandoffEta(session, state);
    const why = state.reason ? ` · ${shortReason(state.reason)}` : '';
    result.title = [state.stepDetail, state.reason].filter(Boolean).join('\n');
    result.text = `正在交接${step}${eta}${why}`;
    result.tone = 'busy';
    result.busy = true;
    result.override = true;
    result.composerHint = '正在交接，消息会在交接完成后发送';
    // 修订 5 B1：交接卡住时随时可以强制用终端打开，不排队、不禁用。
    result.forceAvailable = true;
    result.takeoverLabel = '强制用终端打开';
    result.takeoverTo = 'force';
    return result;
  }
  if (phase === 'failed') {
    result.text = `交接没有完成${state.reason ? ' · 原因：' + shortReason(state.reason) : ''}`;
    if (state.reason) result.title = `交接没有完成 · 原因：${state.reason}`;
    result.tone = 'warn';
    result.override = true;
    result.forceAvailable = true;
    // 交接鲁棒化（2026-12-02）：真正收不了口（终端也起不来）时状态行直接给「重试」（= 强制用终端打开）。
    result.failed = true;
  }

  // 交接鲁棒化（2026-12-02）：「结果不明」是非阻塞的小标记——不扣任何输入，状态行只给一句灰色提示，下一句发出后自动收起。
  const unsure = state && state.unknownTool && !state.unknownResolved;
  if (unsure && !result.text) {
    result.text = '上一步工具被打断、结果不明 · 可以直接继续';
    result.tone = '';
  }

  const working = runtime && ['running', 'starting'].includes(runtime.state);
  result.working = !!working || !!(state && (state.toolRunning || state.activeTool));
  if (channel === 'pty' || channel === 'pty-attached') {
    const fallback = state && state.fallbackReason;
    const attached = channel === 'pty-attached';
    if (!result.text) {
      const note = !fallback && state && state.reason ? ` · ${shortReason(state.reason)}` : '';
      // W-B：真实终端开着时卡片照常可用，不再说「接管」；Codex 热附着两边同活。
      const head = attached ? '真实终端已打开 · 卡片同步' : '真实终端已打开';
      result.text = fallback ? `已转到终端继续 · 原因：${shortReason(fallback)}` : `${head}${note}`;
      result.tone = fallback || note ? 'warn' : 'pty';
      if (fallback) result.title = `已转到终端继续 · 原因：${fallback}`;
      else if (note) result.title = `${head} · ${state.reason}`;
    }
    if (result.working) result.composerHint = PENDING_HINT;
    // 收起真实终端只在「⋯」菜单里（离开终端 3 分钟也会自动收起），状态行不常驻这个按钮。
    result.takeoverLabel = '收起真实终端';
    result.takeoverTo = 'structured';
    if (state && state.deferredTo === 'structured' && !result.busy) {
      result.tone = 'busy';
      result.deferred = true;
      if (state.deferReason === 'card-queued') {
        // 卡片里发的话在等终端这一轮结束：结束后自动收起终端并发出；可以打断并立即发送。
        result.text = '排队中 · 终端这一轮结束后发送';
        result.takeoverLabel = '打断并立即发送';
        result.takeoverTo = 'send-now';
        if (state.terminalNeedsInput) {
          // 负责人 #1808 P2-3：终端这一轮停在等你确认，不确认就不会结束，排队的话也就一直发不出去。
          result.text = '排队中 · 终端在等你确认，确认后这一轮结束再发送';
          result.tone = 'warn';
          result.title = '真实终端里有一个等你确认的问题（权限 / 选择）：切到终端处理；也可以点「打断并立即发送」';
        }
      } else {
        result.text = '这一轮结束后收起真实终端';
        result.cancelDeferred = true;
        result.takeoverLabel = '立即收起（会打断）';
        result.takeoverTo = 'structured-now';
      }
      if (attached && state.approvalPending) {
        result.text = '终端里有一个待确认的审批，请在终端里确认';
        result.tone = 'warn';
        result.title = '请在终端里确认或拒绝这次审批；这一轮结束后再收起真实终端';
        result.takeoverLabel = '立即收起（会中断这次命令）';
        result.takeoverTo = 'structured-now';
      }
    } else if (attached && state && state.approvalPending && !result.busy) {
      // agy #1880 P1-5：W-B 下终端开着不登记延后，终端里的审批也要在卡片状态行提示（不只在「本轮结束后收起」时）。
      result.text = '终端里有一个待确认的审批，请在终端里确认';
      result.tone = 'warn';
      result.title = '这一轮是在终端里发起的，审批请在真实终端里确认或拒绝';
    }
    const waiting = state ? state.outboxPending + (state.heldElsewhere || 0) : 0;
    if (attached && waiting > 0) result.text += ` · 排队 ${waiting} 条 · 这一轮结束后发送`;
    else if (!attached && state && state.outboxPending > (state.cardQueued || 0)) result.text += ` · 正在把排队的话送进终端，送完再打字`;
    return withSendNotes(withCarried(result, state, now), state, now);
  }

  // 回合进行中从菜单点了「在真实终端打开」会登记为本轮结束后打开（K2），
  // 这条延后只在「⋯」菜单里显示（可取消或立即打开），状态行不出现延后字样。
  result.takeoverLabel = '在真实终端打开';
  result.takeoverTo = 'pty';
  if (state && state.deferredTo === 'pty') result.terminalDeferred = true;
  const parts = ['结构化'];
  if (working) {
    // m22：结构化事件里有正在跑的工具时写出工具名（PTY 时代只能从屏幕猜）。
    const tool = state && state.activeTool && state.activeTool.name;
    parts.push(tool ? `正在执行 ${String(tool).slice(0, 40)}` : '正在工作');
    if (runtime.meta) parts.push(runtime.meta);
    const outAt = lastOutputAt(session, state);
    if (outAt > 0 && now >= outAt) {
      const age = now - outAt;
      // 设计修订 2 第 11 条：有工具正在运行（长命令、长测试）时不算「没有输出」。
      if (age >= STALE_OUTPUT_MS && !toolRunning(session, state)) {
        result.stale = true;
        result.backstageDot = true;
        result.staleAge = `最近输出 ${formatAge(age)}前`;
        result.staleText = `${result.staleAge} · 点这里看后台`;
      } else {
        parts.push(`最近输出 ${formatAge(age)}前`);
      }
    }
  }
  if (state && state.reason) { parts.push(shortReason(state.reason)); result.title = state.reason; }
  if (!result.text) {
    result.text = parts.join(' · ');
    result.tone = result.stale || (state && state.reason) ? 'warn' : working ? 'run' : 'idle';
    result.override = !!working;
  }
  const queued = state ? (state.outboxQueued ?? state.outboxPending) : 0;
  if (queued > 0) result.text += ` · 待发 ${queued} 条`;
  return withSendNotes(withCarried(result, state, now), state, now);
}

// 「没确认送到」卡收起后的小提示与 Hub 自己处置掉的事（灰字一行，不要人处理）。
function collapsedSends(state, now = Date.now()) {
  if (!state) return [];
  const handled = state.sendsHandled || {};
  const expanded = state.sendsExpanded || {};
  return (state.uncertainSends || []).filter(item => !handled[item.id] && !expanded[item.id] && item.at && now - item.at >= UNSURE_CARD_MS);
}
function withSendNotes(result, state, now) {
  if (!state || !result.channel) return result;
  const folded = collapsedSends(state, now).length;
  if (folded) {
    result.sendsCollapsed = folded;
    if (!result.busy) result.text += ` · ${folded} 句话没确认送到`;
  }
  const note = state.quietNote;
  if (note && QUIET_TEXT[note.kind] && !result.busy) {
    const line = QUIET_TEXT[note.kind](note.count);
    result.quietText = line;
    result.text += ` · ${line}`;
    result.title = [result.title, line].filter(Boolean).join('\n');
  }
  return result;
}

const CARRIED_SHOW_MS = 60 * 1000;
function withCarried(result, state, now) {
  const carried = state && state.carried;
  if (!carried || !state.carriedAt || now - state.carriedAt > CARRIED_SHOW_MS || result.busy) return result;
  const bits = [carried.model && `模型 ${carried.model}`, carried.effort && `思考 ${carried.effort}`].filter(Boolean);
  if (!bits.length) return result;
  // U1：交接字样不进状态行正文（主路径），只放悬停说明。
  result.carriedText = `已带上：${bits.join(' · ')}`;
  result.title = [result.title, result.carriedText].filter(Boolean).join('\n');
  return result;
}

function composeStatusText(ch, baseText, { inBackstage = false } = {}) {
  const base = String(baseText || '').trim();
  if (!ch || !ch.channel) return base;
  // 已经在看后台时，90 秒提示不再指路，只把「最近输出多久前」留在状态行里。
  const text = inBackstage && ch.stale && ch.staleAge && !ch.busy ? `${ch.text} · ${ch.staleAge}` : ch.text;
  if (ch.override || !base) return text;
  return `${text} · ${base}`;
}

// 状态行的一个动作：90 秒无输出时「点这里看后台」（已经在看后台就不再指路）；终端接管中「回到卡片」。
// U1：结构化会话的状态行不再给「强制用终端打开」「立即接管」（都收进「⋯」菜单）；
// 终端接管中（真实终端路径内部）的「立即交回 / 交回结构化」保留。
function channelStatusAction(ch, { inBackstage = false } = {}) {
  if (!ch || !ch.channel) return null;
  if (ch.deferred) return { kind: 'channel-takeover-now', label: ch.takeoverLabel, to: ch.takeoverTo };
  if (ch.failed) return { kind: 'channel-force-pty', label: '重试' };
  if (ch.interruptedTurn) return { kind: 'channel-continue-interrupted', label: '继续被中断的这一轮',
    title: '刚才切到终端时中断了正在进行的回合。点这里往终端发一句「继续刚才被中断的工作」；不点就不会自动续跑' };
  if (ch.stale && ch.staleText && !inBackstage) return { kind: 'channel-open-backstage', label: ch.staleText };
  if (ch.sendsCollapsed) return { kind: 'channel-expand-sends', label: '点开处理' };
  // W-B：真实终端开着时状态行不再给「交回」按钮（视图随便切，3 分钟不看自动收起；要立刻收起在「⋯」里）。
  return null;
}

// 状态行的第二个动作：延后接管 / 交回期间可以「取消」（设计修订 6 K2）。
function channelSecondaryAction(ch) {
  if (!ch) return null;
  if (ch.cancelDeferred) return { kind: 'channel-cancel-deferred', label: '取消' };
  return null;
}

// claude/codex 原生面板里不需要用户决定的提示，改放状态行①（设计修订 3 F2）。
// 「正在停止」已由运行状态本身说出，不再重复。
function nativeStatusNotice(session) {
  const backend = session && session.runtimeBackend;
  if (!['claude-stream-json', 'codex-app-server', 'acp', 'agy-acp'].includes(backend)) return null;
  const r = session.nativeRuntime || {};
  // Codex 热接时审批只发到终端一端：卡片侧只提示去终端里确认。
  if (r.terminalApprovalPending) return { text: '终端里有待确认', tone: 'warn' };
  if (backend === 'claude-stream-json' && r.configurationChange) return { text: '正在更新设置，等待 Claude 确认', tone: '' };
  if (r.cancellation && r.cancellation.status === 'unknown') return { text: '停止结果未确认，请核对上次任务；不会自动重发', tone: 'warn' };
  if (r.configurationError) return { text: String(r.configurationError), tone: 'warn' };
  if (r.connection === 'unstarted') return { text: '尚未开始，收到消息后启动', tone: '' };
  // ws 起不来退回 stdio：没有热接，接管只能冷接（停掉结构化进程再开终端）。
  if (r.transportFallback) {
    const why = typeof r.transportFallback === 'string' ? r.transportFallback : r.transportFallback.reason || '';
    return { text: `Codex 本次只能冷接${why ? '（' + why + '）' : ''}`, tone: '' };
  }
  return null;
}

// 对话流里需要用户决定的卡片（第 3 层）。done 非空时卡片变灰并留一行已处理记录。
function deriveChannelDecisions(state, { now = Date.now() } = {}) {
  const cards = [];
  if (!state) return cards;
  // 直接发话即视为已核对；卡片与状态行重复且钉在对话底部。
  const handled = state.sendsHandled || {};
  const folded = new Set(collapsedSends(state, now).map(item => item.id));
  const agent = state.agentName || 'AI';
  for (const item of state.uncertainSends || []) {
    // 10 分钟没处理就收进状态行（点「点开处理」再展开）；已处理的留痕照常显示到主进程移除。
    if (folded.has(item.id)) continue;
    const text = item.text.replace(/\s+/g, ' ').trim();
    const quoted = `「${text.length > 40 ? text.slice(0, 40) + '…' : text}」`;
    const when = item.why === 'wake' ? '会话唤醒时' : item.channel === 'pty' ? '切换到终端时'
      : item.channel === 'structured' ? '回到卡片时' : item.channel === 'pty-attached' ? '挂接终端时' : '切换通道时';
    cards.push({
      kind: 'uncertain-send',
      key: `uncertain-send:${item.id}`,
      sendId: item.id,
      sendText: item.text,
      title: `你发的这句话，没确认 ${agent} 收到`,
      desc: [
        `你发的：${quoted}`,
        `发生了什么：${when}没确认 ${agent} 收到这句话，会话记录里也没查到，所以没有自动补发。`,
        `重发：${agent} 会再收到一次这句话。`,
        '不发：这句话放回输入框，你可以改了再发。',
      ].join('\n'),
      actions: [
        { id: 'resend', label: '重发', primary: true },
        { id: 'drop', label: '不发，放回输入框' },
      ],
      done: handled[item.id] ? (handled[item.id] === 'resend' ? '已重发' : '没有发送 · 原文已放回输入框') : '',
    });
  }
  if (state.hotAttachFailed) {
    cards.push({
      kind: 'hot-attach-failed',
      key: `hot-attach-failed:${state.hotAttachFailed.at}`,
      title: '终端没能挂上（Codex 正在回答）',
      desc: `${state.hotAttachFailed.error ? shortReason(state.hotAttachFailed.error, 60) + '。' : ''}可以等这一轮答完再用终端打开，或者现在就打开（会打断这一轮）。`,
      actions: [
        { id: 'cold-after-turn', label: '本轮结束后冷接', primary: true },
        { id: 'cold-now', label: '立即冷接（会打断）' },
      ],
      done: '',
    });
  }
  if (state.needsTerminal) {
    const command = state.needsTerminal.command;
    cards.push({
      kind: 'needs-terminal',
      key: `needs-terminal:${command}:${state.needsTerminal.at || 0}`,
      title: '这条需要在终端里做',
      desc: `${command ? command + ' ' : ''}在结构化通道里不支持，在真实终端里打开后可以直接输入。这条消息没有发出。`,
      actions: [
        { id: 'takeover', label: '在真实终端打开', primary: true },
        { id: 'dismiss', label: '不用了' },
      ],
      done: state.needsTerminal.done || '',
    });
  }
  return cards;
}

// 结构化会话点「后台」= 纯视图开关（卡片 ⇄ 后台工作记录），0 等待、不交接、不起进程；真实终端只从「⋯」菜单进。
// 返回 { action, title, pressed, label }：action 恒为 'toggle'。label 为空表示按钮文字保持「后台」（纯终端会话行为不变）。
function backstageClickAction(ch, { inBackstage = false } = {}) {
  const plain = { action: 'toggle', title: inBackstage ? '返回卡片视图' : '查看后台输出', pressed: inBackstage, label: '' };
  if (!ch || !ch.channel) return plain;
  if (ch.channel === 'structured' || ch.busy) {
    return { action: 'toggle', pressed: inBackstage, label: inBackstage ? '卡片' : '',
      title: inBackstage ? '回到卡片（同一份记录，不交接）' : '查看后台工作记录（同一份记录，不交接）' };
  }
  if (!inBackstage) return { action: 'toggle', title: '回到真实终端（一直开着，切换不等待）', pressed: false, label: '终端' };
  return { action: 'toggle', title: '回到卡片（真实终端保持开着，不打断）', pressed: true, label: '卡片' };
}

// 「⋯」菜单里的真实终端入口（U1）：结构化时「在真实终端打开」；登记了本轮结束后打开时给「取消」和「立即打开」；
// 交接中 / 交接失败时给「强制用终端打开」（原状态行按钮收进这里）。
// W-B：真实终端开着时给「收起真实终端」（离开 3 分钟也会自动收起）；登记了本轮结束后收起时给「不收起了」和「立即收起」。
// 返回 [{ to, label, desc }]，to 交给 channelTakeover（'cancel' 撤掉延后）。
function realTerminalMenuItems(ch) {
  if (!ch || !ch.channel) return [];
  if (ch.forceAvailable) return [{ to: 'force', label: '强制用终端打开', desc: '交接卡住时用：不排队，直接用同一个会话在真实终端里打开' }];
  if (ch.channel !== 'structured') {
    if (ch.busy) return [];
    if (ch.deferred && ch.takeoverTo === 'send-now') return [];
    if (ch.deferred) return [
      { to: 'cancel', label: '不收起了，继续留在真实终端', desc: '已登记：这一轮答完会收起真实终端' },
      { to: 'structured-now', label: '立即收起真实终端', desc: '会打断正在进行的这一轮' },
    ];
    return [{ to: 'structured', label: '收起真实终端', desc: '回到结构化；离开终端 3 分钟也会自动收起，这一轮在跑时等它结束' }];
  }
  if (ch.terminalDeferred) return [
    { to: 'cancel', label: '取消「本轮结束后打开真实终端」', desc: '已登记：这一轮答完会自动打开真实终端' },
    { to: 'pty-now', label: '立即在真实终端打开', desc: '会打断正在进行的这一轮' },
  ];
  return [{ to: 'pty', label: '在真实终端打开', desc: '/命令、登录等少数场景；回合进行中会等本轮结束' }];
}

module.exports = {
  backstageClickAction,
  realTerminalMenuItems,
  STALE_OUTPUT_MS,
  PENDING_HINT,
  formatAge,
  shortReason,
  nativeStatusNotice,
  normalizeEvent,
  createChannelStateStore,
  deriveChannelStatus,
  deriveChannelDecisions,
  collapsedSends,
  UNSURE_CARD_MS,
  composeStatusText,
  channelStatusAction,
  channelSecondaryAction,
  channelOf,
  lastOutputAt,
};
