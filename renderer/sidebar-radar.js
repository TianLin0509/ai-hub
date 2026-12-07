'use strict';

// 每行右侧时间槽「状态感知」：空闲 / 休眠 / 已读照旧显示「3m」，与改版前一模一样（答完未读沿用原来的蓝点加粗）；只有需要关注的行换成小标——
//   运行中（思考 / 工具 / 输出）：蓝色呼吸点 + 计时「● 3:20」，悬停看「正在运行 npm test · 3:20」；
//   等你批准：琥珀「待批」，点开小浮层处理；其他等你：琥珀「等你」；出错：红色「!」，悬停看原因。
// 侧栏顶部「在跑 / 等你 / 待读 / 出错」计数照旧，点一下只看这一类。
// 只读：状态归类沿用侧栏现有判断（core/session-sidebar-state 的 error / run / wait / unread / dorm / idle），
// 计时不进行签名：行里只放 data-since，每秒由 tickRadarClocks 改那几个小 span，不触发整栏重画。

const { toolDetail } = require('../core/channel/tool-activity');
const sessionActivity = require('../core/session-activity');

const RUN_VERBS = [
  [/^(bash|powershell|shell|commandexecution|run_shell_command|exec)/i, '正在运行'],
  [/^(edit|multiedit|write|notebookedit|filechange|str_replace|apply_patch|replace|write_file)/i, '正在修改'],
  [/^(read|read_file|view|notebookread)/i, '正在读'],
  [/^(grep|glob|search|list|ls|find)/i, '正在搜索'],
  [/^(webfetch|websearch|web_fetch|google_web_search)/i, '正在查网页'],
  [/^(task|agent)$/i, '子 Agent'],
  [/^todowrite$/i, '更新待办'],
];

function shortText(value, max = 48) {
  const flat = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

function runVerb(name) {
  const key = String(name || '').trim();
  for (const [re, verb] of RUN_VERBS) if (re.test(key)) return verb;
  return '';
}

// 结构化会话：按运行后端判断，经 core/agent-runtime-mode 统一入口（claude-stream-json / codex-app-server /
// acp / agy-acp，与 channel-status.js nativeStatusNotice 同源；负责人 #1440：Antigravity 结构化是 agy-acp）。
const { isStructuredBackend } = require('../core/agent-runtime-mode');
function isStructuredSession(session) {
  return !!session && isStructuredBackend(session.runtimeBackend);
}

function pendingRequest(session) {
  const runtime = session && session.nativeRuntime;
  if (!runtime || runtime.cancellation?.status === 'pending') return null;
  const list = Array.isArray(runtime.requests) ? runtime.requests : [];
  return list.find(item => item && item.id) || null;
}

function requestSummary(request) {
  const params = request && request.params || {};
  if (request.method === 'elicitation/create') {
    return { label: '等你回答', detail: shortText(params.message || '需要填写信息'), tool: 'elicitation', approvable: false };
  }
  if (request.method === 'session/request_permission') {
    const tc = params.toolCall || {};
    const name = String(tc.title || tc.name || tc.kind || '工具');
    const raw = (tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : null)
      || (tc.args && typeof tc.args === 'object' ? tc.args : null) || {};
    const loc = Array.isArray(tc.locations) ? tc.locations.find(l => typeof l?.path === 'string' && l.path)?.path : '';
    const what = toolDetail(name, raw) || (loc ? shortText(String(loc).split(/[\\/]/).pop()) : '');
    const detail = what && !name.toLowerCase().includes(what.toLowerCase()) ? `${name}: ${what}` : (what || name);
    // 模型向用户的提问（千问 / ask_question 等）要进卡片作答，不能在侧栏一键「允许」。
    if (require('../core/acp-elicitation').isQuestionRequest(params)) return { label: '等你回答', detail: shortText(detail), tool: name, approvable: false };
    // ACP（Antigravity 询问 / 计划档等）普通权限请求：有「允许一次」选项就能在侧栏快批（P0-4）。
    const approvable = (params.options || []).some(o => o && o.kind === 'allow_once' && o.optionId != null);
    return { label: '等你批准', detail: shortText(detail), tool: name, approvable };
  }
  const name = String(params.toolName || request?.raw?.tool_name || '工具');
  if (request.method === 'claude/requestUserInput' || name === 'AskUserQuestion') {
    const first = Array.isArray(params.questions) && params.questions[0];
    return { label: '等你回答', detail: shortText(first && first.question || '') , tool: name, approvable: false };
  }
  const input = request.raw && request.raw.input || params;
  const what = toolDetail(name, input);
  return { label: '等你批准', detail: shortText(what ? `${name}: ${what}` : name), tool: name,
    approvable: request.method === 'claude/requestApproval' };
}

// 侧栏能直接批的请求：Claude 结构化会话或 ACP 系（Antigravity 等）结构化会话、本 Hub 是 writer、真正的权限请求（不是提问）。
function approvalOf(session, viewer) {
  const request = pendingRequest(session);
  if (!request || viewer) return null;
  const acp = require('../core/agent-runtime-mode').isAcpFamily(session.runtimeBackend);
  if (session.runtimeBackend !== 'claude-stream-json' && !(acp && request.method === 'session/request_permission')) return null;
  const summary = requestSummary(request);
  return summary.approvable ? { requestId: String(request.id), epoch: request.epoch ?? null,
    submissionId: request.submissionId ?? null, tool: summary.tool } : null;
}

// 负责人 #1425：结构化 Claude 回合进行中，阶段与卡片、输入框状态行同源同口径——直接用 turn-live-status.composerLiveStatus
// 的结果（liveStatus：{phase, text, since}），只换成侧栏的短标签：思考中 / 正在运行 X / 正在修改 X / 输出中 / 等你批准。
function liveRadar(model, live, tool, session, viewer) {
  if (live.phase === 'wait') {
    const isAsk = String(live.text || '').startsWith('等你回答');
    model.cls = 'wait'; model.label = isAsk ? '等你回答' : '等你批准';
    model.detail = shortText(String(live.text || '').replace(/^等你(?:批准|回答)\s*·\s*/, ''));
    model.approval = approvalOf(session, viewer);
  } else if (live.phase === 'run') {
    const m = String(live.text || '').match(/^(正在\S+)\s*(.*)$/);
    model.cls = 'run'; model.label = m ? m[1] : '正在运行'; model.detail = shortText(m ? m[2] : '');
  } else if (live.phase === 'out') {
    model.cls = 'run'; model.label = '输出中';
  } else {
    model.cls = 'think'; model.label = /^正在提交/.test(String(live.text || '')) ? '正在提交' : '思考中';
  }
  model.title = String(live.text || model.label);
  const since = live.phase === 'run' && Number(tool?.startedAt) > 0 ? Number(tool.startedAt) : Number(live.since) || 0;
  if (since > 0 && live.phase !== 'wait') model.clock = { mode: 'dur', since };
  return model;
}

/**
 * 一个会话的雷达状态。
 *
 * 输出：{ cls, label, detail, clock:{mode,since}|null, title, approval, bucket } —— PowerShell 等非 AI 会话返回 null。
 */
function radarModel(session, { state = 'idle', channelState = null, truth = null, issue = null, notice = null, now = Date.now(),
  lastActivityAt = 0, viewer = false, liveStatus = null } = {}) {
  if (!session || session._isMeeting) return null;
  const kind = String(session.kind || '');
  if (!kind || kind === 'powershell' || kind === 'shell') return null;
  const structured = isStructuredSession(session);
  const startedAt = Number(truth && truth.startedAt) || 0;
  const model = { cls: '', label: '', detail: '', clock: null, title: '', approval: null, bucket: 'idle', structured };

  if (state === 'error') {
    model.cls = 'err'; model.bucket = 'error'; model.label = '出错';
    const reason = issue ? [issue.label, issue.message].filter(Boolean).join('：') : String(truth && truth.evidence || '');
    model.detail = shortText(reason, 60);
    model.title = reason;
    model.issue = issue ? { label: issue.label, message: issue.message, seen: false } : null;
    return model;
  }
  if (state === 'wait') {
    model.cls = 'wait'; model.bucket = 'wait';
    const request = structured ? pendingRequest(session) : null;
    if (request) {
      const summary = requestSummary(request);
      model.label = summary.label; model.detail = summary.detail;
      model.title = `${summary.label} · ${summary.detail}`;
      model.approval = approvalOf(session, viewer);
    } else {
      model.label = '等你';
      model.detail = shortText(session.waitingText || '需要你回应', 40);
    }
    // 等你的时长没有可靠起点（运行真相每次更新都会刷新观测时间），不显示计时，免得计时被反复清零。
    return model;
  }
  if (state === 'run' || state === 'start') {
    model.bucket = 'run';
    if (state === 'start' || session._resumePending) {
      model.cls = 'run'; model.label = '唤醒中';
      return model;
    }
    const tool = channelState && channelState.activeTool;
    if (structured && liveStatus && liveStatus.phase) return liveRadar(model, liveStatus, tool, session, viewer);
    if (structured && tool && tool.name) {
      const verb = runVerb(tool.name);
      model.cls = 'run';
      model.label = verb || '正在运行';
      // 认得的工具写动词 + 参数（正在运行 npm test）；不认得的写工具名 + 参数。
      model.detail = shortText(verb ? (tool.detail || tool.name) : (tool.detail ? `${tool.name}: ${tool.detail}` : tool.name));
      model.title = `${model.label} · ${tool.name}${tool.detail ? ' · ' + tool.detail : ''}`;
      const toolStart = Number(tool.startedAt) || startedAt;
      if (toolStart > 0) model.clock = { mode: 'dur', since: toolStart };
      return model;
    }
    if (structured) {
      model.cls = 'think'; model.label = (truth && truth.state === 'starting') ? '正在提交' : '思考中';
    } else {
      model.cls = 'run'; model.label = '运行中';
    }
    if (startedAt > 0 && now >= startedAt) model.clock = { mode: 'dur', since: startedAt };
    return model;
  }
  if (state === 'bg') {
    const bg = sessionActivity.backgroundOf(session, truth);
    model.cls = 'bg'; model.bucket = 'bg'; model.label = '等后台任务';
    model.detail = shortText(bg ? bg.label : '', 48);
    model.title = `等后台任务${bg && bg.label ? '：' + bg.label : ''} · 跑完会自动接着干`;
    if (bg && bg.since > 0 && now >= bg.since) model.clock = { mode: 'min', since: bg.since };
    return model;
  }
  if (state === 'quota' || state === 'timer') {
    const a = state === 'quota' ? sessionActivity.quotaOf(session) : sessionActivity.timerOf(session, now);
    model.cls = state; model.bucket = 'idle';
    model.label = state === 'quota' ? '等额度恢复' : '定时待唤醒';
    model.at = a && a.at || 0;
    const when = model.at ? clockOf(model.at) : '';
    model.detail = shortText(a ? a.label : '', 48);
    model.title = state === 'quota'
      ? (a && a.resuming ? '额度已恢复，正在继续上一轮' : `等额度恢复${when ? ' · 预计 ' + when + ' 自动继续' : ''}`)
      : `定时待唤醒${when ? ' · ' + when + ' 自动继续' : ''}${a && a.label ? ' · ' + a.label : ''}`;
    return model;
  }
  let waitingOn = null;
  if (state === 'idle' || state === 'unread') { try { waitingOn = require('./session-waits').sidebarWait(session, now); } catch {} }
  // 2026-12-06 白等消除（C1）：成员都已回报、空闲 → 「待验收 N」，不转圈、不进「后台」计数；计时从最早一次回报起。
  if (waitingOn && state === 'idle' && waitingOn.count) {
    model.cls = 'bg'; model.bucket = 'bg'; model.label = '等回执';
    model.detail = `${waitingOn.count} 个会话${waitingOn.review ? ` · 待验收 ${waitingOn.review}` : ''}`;
    model.title = waitingOn.title;
    if (waitingOn.since > 0 && now >= waitingOn.since) model.clock = { mode: 'min', since: waitingOn.since };
    return model;
  }
  if (waitingOn && state === 'idle' && waitingOn.review) {
    model.cls = 'review'; model.label = '待验收'; model.review = waitingOn.review;
    model.detail = `${waitingOn.review} 个成员`;
    model.title = waitingOn.title;
    if (waitingOn.since > 0 && now >= waitingOn.since) model.clock = { mode: 'min', since: waitingOn.since };
    return model;
  }
  if (state === 'unread') {
    const extra = waitingOn ? [waitingOn.count ? `等回执 ${waitingOn.count} 个` : '', waitingOn.review ? `待验收 ${waitingOn.review} 个` : ''].filter(Boolean).join(' · ') : '';
    model.cls = 'ok'; model.bucket = 'unread'; model.label = '已完成'; model.detail = extra ? `待读 · ${extra}` : '待读';
    const done = Number(truth && truth.completedAt) || Number(session.lastCompletedAt) || lastActivityAt;
    if (done > 0) model.clock = { mode: 'ago', since: done };
    return model;
  }
  // W-G：出错已看过（或这个号已重新登录、额度已重置）——不再红、不进「出错」计数；空闲行的时间槽换成灰色「!」，
  // 悬停看原因，点开小浮层可「忽略」。
  if (notice && notice.seen && (state === 'idle' || state === 'unknown')) {
    model.issue = { label: notice.label, message: notice.message, seen: true, seenReason: notice.seenReason || '已看过' };
  }
  if (state === 'dorm') {
    model.label = '休眠';
  } else if (state === 'unknown') {
    model.label = '状态待核对';
  } else {
    model.label = '空闲';
  }
  if (lastActivityAt > 0) model.clock = { mode: 'ago', since: lastActivityAt };
  return model;
}

// 右侧槽：只有需要关注的行换样（运行 / 待批 / 等你 / 出错），其余返回 null，沿用原来的「3m」时间。
// 唤醒中沿用原时间槽（renderer 另有「唤醒中…」文字）；答完未读沿用现有未读标记。
function slotModel(model) {
  if (!model || model.label === '唤醒中') return null;
  if (model.bucket === 'error') return { kind: 'err', text: '!', tip: `出错 · ${model.title || model.detail || '运行异常'}（点开可忽略）`, issue: true };
  if (model.issue && model.issue.seen) {
    const reason = [model.issue.label, model.issue.message].filter(Boolean).join('：');
    return { kind: 'seen', text: '!', tip: `${reason}（${model.issue.seenReason}，不再标红；点开可忽略）`, issue: true };
  }
  if (model.cls === 'wait') {
    const tip = [model.label, model.detail].filter(Boolean).join(' · ');
    return model.approval ? { kind: 'approve', text: '待批', tip, approval: model.approval } : { kind: 'wait', text: '等你', tip };
  }
  if (model.cls === 'bg') {
    return { kind: 'bg', text: '', tip: model.label === '等回执' ? model.title : [model.label, model.detail].filter(Boolean).join('：') + ' · 跑完会自动接着干',
      clock: model.clock && model.clock.mode === 'min' ? model.clock : null };
  }
  if (model.cls === 'review') {
    return { kind: 'review', text: `待验收${model.review || ''}`, tip: model.title, clock: model.clock && model.clock.mode === 'min' ? model.clock : null };
  }
  if (model.cls === 'quota' || model.cls === 'timer') {
    return { kind: model.cls, text: model.at ? clockOf(model.at) : (model.cls === 'timer' ? '定时' : '等额度'), tip: model.title };
  }
  if (model.label === '状态待核对') {
    return { kind: 'check', text: '?', tip: '状态待核对：Hub 拿不准它停没停，点开会话可核对连接' };
  }
  if (model.bucket === 'run' || model.cls === 'run' || model.cls === 'think') {
    return { kind: 'run', text: '', tip: [model.label, model.detail].filter(Boolean).join(' '),
      clock: model.clock && model.clock.mode === 'dur' ? model.clock : null };
  }
  return null;
}

// 行签名：在跑的计时不进签名，由 tickRadarClocks 每秒原地刷新；不换样的行签名为 null（与改版前一致）。
function radarSignature(model) {
  const slot = slotModel(model);
  if (!slot) return null;
  return [slot.kind, slot.tip, slot.clock && slot.clock.since, slot.approval && slot.approval.requestId];
}

// 整栏缓存比对用：去掉在跑计时的文字和带计时的悬停提示（只有它们会被计时器原地改）。
const DUR_CLOCK_RE = /(<span class="sl-radar-clock" data-since="\d+" data-mode="(?:dur|min)">)[^<]*(<\/span>)/g;
const RUN_TITLE_RE = /(data-radar-slot="(?:run|bg)" title=")[^"]*(")/g;
function stripRadarClocks(html) {
  return String(html || '').replace(DUR_CLOCK_RE, '$1$2').replace(RUN_TITLE_RE, '$1$2');
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const s = total % 60, m = Math.floor(total / 60) % 60, h = Math.floor(total / 3600);
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${Math.floor(total / 60)}:${pad(s)}`;
}

// 槽里的短计时：一小时内「3:20」，超过一小时「1h05」（槽宽 48px 放不下 1:05:00）；悬停提示写完整时长。
function compactDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 3600) return formatDuration(total * 1000);
  return `${Math.floor(total / 3600)}h${String(Math.floor(total / 60) % 60).padStart(2, '0')}`;
}

// 等后台的短计时只到分钟（「12m」「1h05」）：等待以分钟计，秒级跳动会被误读成「自己在干活」。
function compactMinutes(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  if (total < 1) return '<1m';
  if (total < 60) return `${total}m`;
  return `${Math.floor(total / 60)}h${String(total % 60).padStart(2, '0')}`;
}
function clockOf(at) {
  const d = new Date(Number(at) || 0);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatAgo(ms) {
  const age = Math.max(0, Number(ms) || 0);
  if (age < 60000) return '刚刚';
  if (age < 3600000) return `${Math.floor(age / 60000)} 分钟前`;
  if (age < 86400000) return `${Math.floor(age / 3600000)} 小时前`;
  return `${Math.floor(age / 86400000)} 天前`;
}

function clockText(clock, now = Date.now()) {
  if (!clock || !clock.since) return '';
  return clock.mode === 'ago' ? formatAgo(now - clock.since) : formatDuration(now - clock.since);
}

// 右侧槽 html；不换样时返回 ''（调用方沿用原时间槽）。保留 sl-time 类名：网格位置、字号与改版前一致。
function slotHtml(model, { escapeHtml, sessionId, now = Date.now() } = {}) {
  const slot = slotModel(model);
  if (!slot) return '';
  const esc = typeof escapeHtml === 'function' ? escapeHtml : value => String(value);
  if (slot.kind === 'run') {
    const since = slot.clock ? Number(slot.clock.since) : 0;
    const title = since ? `${slot.tip} · ${formatDuration(now - since)}` : slot.tip;
    return `<span class="sl-time sl-state" data-radar-slot="run" title="${esc(title)}" data-radar-tip="${esc(slot.tip)}" aria-label="${esc(slot.tip)}">`
      + `<i class="sl-state-dot" aria-hidden="true"></i>`
      + (since ? `<span class="sl-radar-clock" data-since="${since}" data-mode="dur">${esc(compactDuration(now - since))}</span>` : '')
      + `</span>`;
  }
  if (slot.kind === 'bg') {
    const since = slot.clock ? Number(slot.clock.since) : 0;
    const title = since ? `${slot.tip} · 已等 ${formatDuration(now - since)}` : slot.tip;
    return `<span class="sl-time sl-state" data-radar-slot="bg" title="${esc(title)}" data-radar-tip="${esc(slot.tip)}" aria-label="${esc(slot.tip)}">`
      + `<i class="sl-state-ring" aria-hidden="true"></i>`
      + (since ? `<span class="sl-radar-clock" data-since="${since}" data-mode="min">${esc(compactMinutes(now - since))}</span>` : '')
      + `</span>`;
  }
  if (slot.kind === 'review') {
    // 不转圈、不跳秒：静态小标「待验收 N」；悬停写名单、回报时间和是否正式交卷。
    const since = slot.clock ? Number(slot.clock.since) : 0;
    const title = since ? `${slot.tip}
最早一次回报已过 ${formatDuration(now - since)}` : slot.tip;
    return `<span class="sl-time sl-state" data-radar-slot="review" title="${esc(title)}" aria-label="${esc(slot.tip)}">`
      + `${esc(slot.text)}</span>`;
  }
  if (slot.kind === 'timer' || slot.kind === 'quota') {
    return `<span class="sl-time sl-state" data-radar-slot="${slot.kind}" title="${esc(slot.tip)}" aria-label="${esc(slot.tip)}">`
      + `<i class="sl-state-${slot.kind === 'timer' ? 'clock' : 'glass'}" aria-hidden="true"></i><span>${esc(slot.text)}</span></span>`;
  }
  if (slot.kind === 'approve') {
    const id = esc(sessionId);
    return `<button type="button" class="sl-time sl-state" data-radar-slot="approve" data-radar-pop="${id}" data-radar-request="${esc(slot.approval.requestId)}"`
      + ` data-sidebar-control="radar-pop:${id}" aria-haspopup="dialog" title="${esc(slot.tip)}（点开处理）">待批</button>`;
  }
  if (slot.issue) {
    // 出错「!」（红）与已看过「!」（灰）：悬停看原因，点开小浮层「忽略」（只清显示标记）/「打开会话」。
    const id = esc(sessionId);
    return `<button type="button" class="sl-time sl-state" data-radar-slot="${slot.kind}" data-radar-pop="${id}" data-radar-request="issue"`
      + ` data-sidebar-control="radar-issue:${id}" aria-haspopup="dialog" title="${esc(slot.tip)}" aria-label="${esc(slot.tip)}">${esc(slot.text)}</button>`;
  }
  return `<span class="sl-time sl-state" data-radar-slot="${slot.kind}" title="${esc(slot.tip)}" aria-label="${esc(slot.tip)}">${esc(slot.text)}</span>`;
}

// 出错浮层：原因全文 +「忽略」（只清这条显示标记，不改会话；同一问题再次发生照常提醒）+「打开会话」。
function issuePopHtml(session, issue, { escapeHtml } = {}) {
  if (!session || !issue) return '';
  const esc = typeof escapeHtml === 'function' ? escapeHtml : value => String(value);
  const sid = esc(session.id);
  const head = issue.seen ? `${issue.label} · ${issue.seenReason || '已看过'}` : `出错 · ${issue.label}`;
  return `<div class="sl-radar-pop-head">${esc(head)}</div>`
    + (issue.message ? `<div class="sl-radar-pop-detail sl-radar-pop-reason" title="${esc(issue.message)}">${esc(issue.message)}</div>` : '')
    + `<div class="sl-radar-pop-acts">`
    + `<button type="button" class="sl-radar-btn" data-radar-act="ignore-issue" data-radar-session="${sid}" title="只清这条出错标记，不改会话内容；同一问题再次发生会重新提醒">忽略</button>`
    + `<button type="button" class="sl-radar-btn" data-radar-act="view" data-radar-session="${sid}" title="打开会话看详情">打开会话</button></div>`;
}

// 待批浮层绑定打开时那一条请求：连接代次（epoch）+ 主进程单调身份（hubRequestUid）+ 请求全量指纹（含路径/入参/选项）。
// 重连或同代同号同标题下：旧 a.txt 浮层绝不能批掉新的 b.txt 请求（Codex 复审 P0）。
function requestFingerprint(request) {
  if (!request) return '';
  const p = request.params || {}, tc = p.toolCall || {};
  return JSON.stringify([request.hubRequestUid ?? null, request.method || '', String(request.id ?? ''),
    tc.toolCallId || p.toolUseId || p.itemId || '',
    tc.title || tc.name || p.toolName || request.raw?.tool_name || '',
    tc.locations ?? null, tc.rawInput ?? p.input ?? p.command ?? p.path ?? null,
    p.options ?? null, request.raw ?? null, request.submissionId ?? null]);
}
function radarPopBinding(session, requestId) {
  const request = (session?.nativeRuntime?.requests || []).find(r => r && String(r.id) === String(requestId));
  return request ? { epoch: session.nativeRuntime?.epoch ?? null, requestUid: request.hubRequestUid ?? null, fingerprint: requestFingerprint(request) } : null;
}
// 浮层打开时绑定的那一条是否仍是当前这一条：代次变了、请求没了或换了内容都算过期。
function radarPopCurrent(session, requestId, binding) {
  if (!binding) return true; // 出错浮层等不绑请求
  const now = radarPopBinding(session, requestId);
  return !!now && now.epoch === binding.epoch && now.fingerprint === binding.fingerprint;
}

// ACP 权限请求的侧栏回应载荷，与卡片授权表单同一契约（codex:native-action reply → AcpSession.reply）：
// 允许 = allow_once，本会话都允许 = allow_always，拒绝 = reject_once（没有就取消这次请求）。
function acpPermissionResult(request, action) {
  const options = Array.isArray(request?.params?.options) ? request.params.options : [];
  const pick = kind => options.find(o => o && o.kind === kind && o.optionId != null);
  const option = action === 'allow-session' ? (pick('allow_always') || pick('allow_once'))
    : action === 'allow' ? pick('allow_once') : pick('reject_once');
  if (!option && action !== 'deny') throw new Error('这条请求没有可选的允许项，请打开会话处理');
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
}

// 待批浮层：工具 + 参数摘要 + 允许 / 本会话都允许（Claude 给了建议规则时才有，同卡片）/ 拒绝 / 打开会话。
function approvalPopHtml(session, requestId, { escapeHtml } = {}) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : value => String(value);
  const request = (session?.nativeRuntime?.requests || []).find(r => r && String(r.id) === String(requestId));
  if (!request) return '';
  if (request.method === 'session/request_permission') {
    const summary = requestSummary(request);
    const sid = esc(session.id), rid = esc(request.id);
    const btn = (act, label, extra = '') => `<button type="button" class="sl-radar-btn${act === 'allow' ? ' primary' : ''}" data-radar-act="${act}"`
      + ` data-radar-session="${sid}" data-radar-request="${rid}"${extra}>${label}</button>`;
    const always = (request.params?.options || []).some(o => o && o.kind === 'allow_always');
    const who = require('../core/native-ui-labels').nativeUiLabel(session) || '模型';
    return `<div class="sl-radar-pop-head" title="等你批准 · ${esc(summary.tool)}">${esc(who)} 想用 ${esc(summary.tool)}</div>`
      + (summary.detail && summary.detail !== summary.tool ? `<div class="sl-radar-pop-detail" title="${esc(summary.detail)}">${esc(summary.detail)}</div>` : '')
      + `<div class="sl-radar-pop-acts">${btn('allow', '允许', ' title="只允许这一次"')}`
      + (always ? btn('allow-session', '总是允许', ' title="按引擎给的「总是允许」选项，同类操作不再询问"') : '')
      + btn('deny', '拒绝') + btn('view', '打开会话', ' title="打开会话看完整请求"') + `</div>`;
  }
  const params = request.params || {};
  const tool = String(params.toolName || request.raw?.tool_name || '工具');
  const what = toolDetail(tool, request.raw && request.raw.input || params);
  const sid = esc(session.id), rid = esc(request.id);
  const btn = (act, label, extra = '') => `<button type="button" class="sl-radar-btn${act === 'allow' ? ' primary' : ''}" data-radar-act="${act}"`
    + ` data-radar-session="${sid}" data-radar-request="${rid}"${extra}>${label}</button>`;
  const suggestions = Array.isArray(params.suggestions) && params.suggestions.length;
  // 同负责人 mock：「Claude 想运行」+ 命令；改文件写「想修改」，其他工具写「想用 X」。
  const verb = runVerb(tool);
  const head = verb === '正在运行' ? '想运行' : verb === '正在修改' ? '想修改' : `想用 ${tool}`;
  return `<div class="sl-radar-pop-head" title="等你批准 · ${esc(tool)}">Claude ${esc(head)}</div>`
    + (what ? `<div class="sl-radar-pop-detail" title="${esc(what)}">${esc(what)}</div>` : '')
    + `<div class="sl-radar-pop-acts">${btn('allow', '允许', ' title="只允许这一次"')}`
    + (suggestions ? btn('allow-session', '本会话都允许', ' title="按 Claude 建议的规则，本会话内同类操作不再询问"') : '')
    + btn('deny', '拒绝') + btn('view', '打开会话', ' title="打开会话看完整请求"') + `</div>`;
}

// 每秒只改在跑计时的文字节点，顺带改槽的悬停提示（「正在运行 npm test · 3:20」）；返回是否改过。
function tickRadarClocks(root, now = Date.now()) {
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  let changed = false;
  for (const el of root.querySelectorAll('.sl-radar-clock[data-mode="dur"], .sl-radar-clock[data-mode="min"]')) {
    const since = Number(el.dataset.since);
    const minutes = el.dataset.mode === 'min';
    const text = minutes ? compactMinutes(now - since) : compactDuration(now - since);
    if (el.textContent === text) continue;
    const node = el.firstChild;
    if (node && node.nodeType === 3 && !node.nextSibling) node.nodeValue = text; else el.textContent = text;
    const slot = el.parentElement;
    if (slot && slot.dataset && slot.dataset.radarTip != null) slot.setAttribute('title', `${slot.dataset.radarTip} · ${minutes ? '已等 ' : ''}${formatDuration(now - since)}`);
    changed = true;
  }
  return changed;
}

const RADAR_BUCKETS = [
  { key: 'run', label: '在跑', tip: '正在思考、运行工具或输出的会话' },
  { key: 'bg', label: '后台', tip: '这一轮已答完、在等后台任务的会话，跑完会自动接着干' },
  { key: 'wait', label: '等你', tip: '等你批准、回答或输入的会话' },
  { key: 'unread', label: '待读', tip: '已经答完、你还没看的会话' },
  { key: 'error', label: '出错', tip: '运行异常、连接断开或上轮未完成的会话' },
];

function bucketOfState(state) {
  if (state === 'error') return 'error';
  if (state === 'wait') return 'wait';
  if (state === 'run' || state === 'start') return 'run';
  if (state === 'bg') return 'bg';
  if (state === 'unread') return 'unread';
  return null;
}

// 计数：按侧栏现有归类（classify(item).state）数。
function radarCounts(items, classify) {
  const counts = { run: 0, bg: 0, wait: 0, unread: 0, error: 0 };
  for (const item of items || []) {
    if (!item || item._isMeeting) continue;
    const bucket = bucketOfState(classify(item).state);
    if (bucket) counts[bucket] += 1;
  }
  return counts;
}

function radarBarHtml(counts, active, { escapeHtml } = {}) {
  const esc = typeof escapeHtml === 'function' ? escapeHtml : value => String(value);
  return RADAR_BUCKETS.map(b => {
    const n = Number(counts && counts[b.key]) || 0;
    const on = active === b.key;
    return `<button type="button" class="sidebar-radar-chip" data-radar-filter="${b.key}" data-count="${n}" aria-pressed="${on}"`
      + ` title="${esc(on ? `正在只看「${b.label}」，再点一下看全部` : `${b.tip}；点一下只看这 ${n} 个`)}">`
      + `<b>${n}</b><span>${esc(b.label)}</span></button>`;
  }).join('');
}

module.exports = {
  RADAR_BUCKETS,
  approvalPopHtml,
  acpPermissionResult,
  radarPopBinding,
  radarPopCurrent,
  requestFingerprint,
  issuePopHtml,
  bucketOfState,
  clockOf,
  clockText,
  compactDuration,
  compactMinutes,
  formatAgo,
  formatDuration,
  isStructuredSession,
  radarBarHtml,
  radarCounts,
  radarModel,
  radarSignature,
  runVerb,
  slotHtml,
  slotModel,
  stripRadarClocks,
  tickRadarClocks,
};
