'use strict';
// 把会话健康、卡点处置、远端监督、主动告警接到前台服务上（service.js 只调用这里的 attach / track / invoke / close）。
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { SessionHealth } = require('./session-health');
const { SessionControl } = require('./session-control');
const { AlertHub } = require('./alerts');
const { RemoteWatch, readLedger, activeFromLedger } = require('./remote-watch');
const { DirectFeed } = require('./direct-feed');
const marks = require('./user-input-marks');

const TOOLS = new Set(['session_health', 'read_screen', 'press_keys', 'stop_session', 'restart_session', 'relay_session', 'ack_alert', 'remote_watch_status']);
const PROGRESS_PROBE_MS = 5 * 60_000;
// 提交编号只能是字母数字、下划线和连字符（hub-memory-service 校验，2026-11-15 E2E 里带冒号的补发编号被拒「提交编号无效」）。
const submissionId = (...parts) => parts.filter(Boolean).join('-').replace(/[^\w-]/g, '-').slice(0, 160);
const ALERT_PROMPT = '【Hub 告警，不是用户原话】下面的异常程序已经自动处置过（补发、重建、改派），仍然救不回，或者没有负责人可交。按「现象 / 已试 / 需你」合计不超过 80 字转告用户，不附票号清单，不搭带别的事；不用处理，不用调用任何工具。';
// 直通给负责人或提交作业的会话：它对这件活全权负责，自己处理。
const DIRECT_PROMPT = '【Hub 直通，不是用户原话】下面是你负责的活里程序发现的情况（你的组队成员或你提交的远端作业）。请你自己处理：查原因、补救或重派；处理不了、需要用户定的，在交卷或汇报里写明。处理完没有新结论，就只回 [[hub:no-update]]。';

function gitHeadTime(cwd) {
  return new Promise(resolve => {
    if (!cwd) return resolve(0);
    execFile('git', ['-C', cwd, 'log', '-1', '--format=%ct'], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
      resolve(error ? 0 : (Number(String(stdout).trim()) || 0) * 1000);
    });
  });
}
function findProgressCard(cwd) {
  if (!cwd) return null;
  let best = null;
  try {
    for (const name of fs.readdirSync(cwd)) {
      if (!/进展卡.*\.md$/i.test(name)) continue;
      const file = path.join(cwd, name), m = fs.statSync(file).mtimeMs;
      if (!best || m > best.mtimeMs) best = { path: file, mtimeMs: m };
    }
  } catch {}
  return best;
}

// 隔离验收可以缩短超时（只认 E2E 实例）：HUB_M3_HEALTH_OPTS='{"deliverMs":20000,"startMs":0}'
function healthOptions() {
  if (process.env.CLAUDE_HUB_E2E !== '1' || !process.env.HUB_M3_HEALTH_OPTS) return {};
  try { return JSON.parse(process.env.HUB_M3_HEALTH_OPTS); } catch { return {}; }
}

const bodyOf = text => String(text).split('\n').slice(1).join(' ').slice(0, 300);
const LEAD_PREFIX = '【组员已关，结果转交负责人】';
// 按组队名册（main/team/service.js listTeams 的公开视图）找某个会话所在队的负责人：
// 本身是负责人或不在任何队 → null；在队优先，其次已离队（dismissed）的历史所在队：
// 按该成员自己的离队 / 交付 / 入队时间倒序（名册带这些字段时），没有再按队伍更新时间兜底，免得别的队有新动静就选错旧队。
const memberAt = m => Math.max(...['dismissedAt', 'deliveredAt', 'joinedAt', 'createdAt'].map(k => Number(m?.[k]) || Date.parse(m?.[k]) || 0));
function leadOfMember(teams, sid) {
  if (!sid || !Array.isArray(teams)) return null;
  if (teams.some(t => t?.leadSid === sid)) return null;
  const hits = teams.filter(t => t?.leadSid && (t.members || []).some(m => m?.sid === sid));
  if (!hits.length) return null;
  const mine = t => (t.members || []).filter(m => m?.sid === sid);
  const active = t => mine(t).some(m => m.status !== 'dismissed');
  const at = t => Math.max(0, ...mine(t).map(memberAt));
  hits.sort((a, b) => Number(active(b)) - Number(active(a)) || at(b) - at(a) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  return hits[0].leadSid;
}

function attach(a) {
  const deps = a.deps;
  const sendPrompt = (...args) => deps.sendPrompt(...args);
  const progressCache = new Map();
  const frontId = () => a.store.get('sessionId');
  const claims = a.claims || null;
  const recoverable = sid => { try { return typeof deps.sessionRecoverable === 'function' ? !!deps.sessionRecoverable(sid) : true; } catch { return false; } };
  // deliverable：还能送达（发给前台自己带的队也算）；reachable：能当孤儿结果的转交对象（前台除外）。
  const deliverable = sid => !!sid && (!!deps.getSession(sid) || (!!deps.isTeamLead?.(sid) && recoverable(sid)));
  const reachable = sid => deliverable(sid) && sid !== frontId();
  const rawLeadOf = sid => { try { const lead = deps.teamLeadOf?.(sid) || null; return lead && lead !== sid ? lead : null; } catch { return null; } };
  // 组员归属（Round 2 P1-②）：组队名册（在队优先于已离队的旧队）先于认领表；认领表按队顺序可能先命中已离队的旧队。
  const memberLeadOf = sid => rawLeadOf(sid) || (() => { const o = claims?.ownerOf?.(sid) ?? null; return o && o !== 'front' && o !== sid ? o : null; })();
  const withLeadPrefix = (text, note) => {
    const lines = String(text).split('\n'), head = /^【[^】\n，]+，不是用户原话】/.test(lines[0]) ? lines.shift() : DIRECT_PROMPT;
    return `${head}\n${LEAD_PREFIX}${note}${lines.join('\n')}`;
  };
  const isBusy = id => { const s = deps.getSession(id); if (!s) return false;
    return !!deps.isAgentTurnActive?.(id) || require('../session-runtime-truth').sessionRuntimeIsActive(s) || ['running', 'waiting'].includes(s.status) || !!deps.hasPendingPrompt?.(id); };

  // 孤儿转交（W5）：结果转交负责人时随组队消息带上原事件键和前台兜底正文；负责人那边明确送达失败（不是送达不明），
  // 组队服务回调 onLeadMessageFailed，按原事件键回流前台告警队列（raiseFront 同键只进一次）。
  // direct.deliver → teamNotify 是同步调用链，用一个只在这次调用期间有效的变量把标记带过去。
  let orphanMeta = null;
  const forwardToLead = (sid, text, key, frontText, sessionIds) => {
    orphanMeta = { orphanFallback: true, eventKey: key, frontText: String(frontText).slice(0, 1200), sessionIds };
    try { return direct.deliver(sid, text, { key }); } finally { orphanMeta = null; }
  };
  const direct = new DirectFeed({
    store: a.feedStore || null,
    getSession: id => deps.getSession(id),
    isBusy,
    sendPrompt: (id, text, sub) => sendPrompt(id, text, submissionId(sub)),
    teamNotify: (id, text) => (orphanMeta ? deps.notifyTeamLead?.(id, text, { meta: orphanMeta }) : deps.notifyTeamLead?.(id, text)) || null,
    // 不再走 30 分钟就丢的知会（2026-11-18 独立审查）。
    onGone: item => {
      const why = deps.getSession(item.sessionId) ? '它一直忙，排队超过 6 小时' : '会话已关';
      const member = memberLeadOf(item.sessionId), lead = member && reachable(member) ? member : null;
      const key = 'direct-gone:' + item.id, frontText = `本该直接送给会话 ${item.sessionId.slice(0, 8)}「${deps.getSession(item.sessionId)?.title || ''}」的消息没送到（${why}）：${bodyOf(item.text)}`;
      if (lead) {
        let r = null;
        try { r = forwardToLead(lead, withLeadPrefix(item.text, `本该送给组员会话 ${item.sessionId.slice(0, 8)}「${deps.getSession(item.sessionId)?.title || ''}」的消息没送到（${why}），转给你处理：\n`), key, frontText, [item.sessionId]); }
        catch (error) { r = { ok: false, error: error.message }; }
        if (r?.ok) return r;
      }
      return alerts.raiseFront({ key, sessionIds: [item.sessionId], text: frontText });
    },
    onUnconfirmed: item => a.watches?.addNotice?.({ id: 'direct-unconfirmed:' + item.id, title: 'Hub 直通', kind: 'hub-alert', label: '消息可能没送到', needsUser: true, pushTo: ['desktop', 'phone'],
      text: `发给会话 ${item.sessionId.slice(0, 8)}「${deps.getSession(item.sessionId)?.title || ''}」的程序消息送没送到不确定（${item.error}），为免重复没有重发，请点开会话核对：${bodyOf(item.text)}`, sessionIds: [item.sessionId] }),
  });

  // 告警去向（总纲「订阅直通」）：
  //   远端作业带发起会话 → 送那个会话；它关了 → 送它的组队负责人；都没有 → 前台。
  //   前台的负责人自己出事 → 会话健康的告警发出时，补发、重建、改派已经按预算用过；ask 非空说明程序没救回 → 前台（「负责人卡住，程序救不回」）；
  //   没有会话的全局异常（本机资源空着等）和没有发起会话的旧作业账记录 → 照旧前台。
  // 会话健康只跟踪前台派出的会话：升级前派出、还没登记认领的，也按前台的负责人算。
  const ownerOf = id => { const o = claims?.ownerOf(id) ?? null; return o || (health.status(id) ? 'front' : null); };
  function route(item) {
    if (item.deliverTo) {
      if (deps.getSession(item.deliverTo) || (deps.isTeamLead?.(item.deliverTo) && recoverable(item.deliverTo))) return { to: 'session', sid: item.deliverTo };
      // 走到这里收件会话已关。它是组员（名册在队优先，其次认领表）且负责人送得到：转交，带上前缀；送不到进前台。
      const lead = memberLeadOf(item.deliverTo);
      return lead && reachable(lead) ? { to: 'session', sid: lead, prefix: LEAD_PREFIX } : { to: 'front' };
    }
    if (!item.sessionId) return { to: 'front' };
    const owner = memberLeadOf(item.sessionId) || ownerOf(item.sessionId);
    if (owner && owner !== 'front') return { to: 'session', sid: owner };
    if (owner === 'front' && item.category === 'session-health' && item.ask) return { to: 'front', prefix: '负责人卡住，程序救不回：' };
    return { to: 'user' };
  }

  // 已报过「完成」的作业，落盘防 Hub 重启后重复报。
  // 已查到失败或取消的作业同样落盘（remote-closed.json），重启后交卷判断仍不把它们算「还在跑」；失败的票号在告警送达后才写入（降噪 B-1）。
  // 已送达的异常事件（`后端:票号:异常状态`）落盘到 remote-alerted.json（降噪 B-1），重启后不再报同一件事。
  const seenFile = name => {
    const file = path.join(deps.dataDir, 'assistant', name);
    let set = null;
    const load = () => { if (!set) { try { set = new Set(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { set = new Set(); } } return set; };
    // 时刻表 <name>-at.json（作业黑板用，返工 r2 P2-4）：记每个键第一次写入的时刻，和集合同样只留最近 500 个。
    const atPath = file.replace(/\.json$/, '-at.json');
    const stampAt = k => { try { let m = {}; try { m = JSON.parse(fs.readFileSync(atPath, 'utf8')) || {}; } catch {} m[k] = Date.now();
      const keys = Object.keys(m); for (const old of keys.slice(0, Math.max(0, keys.length - 500))) delete m[old];
      require('../atomic-write').writeFileAtomic(fs, atPath, JSON.stringify(m)); } catch (error) { console.warn('[remote-watch]', name, '时刻表', error.message); } };
    const atOf = k => { try { const v = (JSON.parse(fs.readFileSync(atPath, 'utf8')) || {})[k]; return Number.isFinite(v) ? v : null; } catch { return null; } };
    return { atOf, has: k => load().has(k), add: k => { const s = load(); if (s.has(k)) return; s.add(k);
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); require('../atomic-write').writeFileAtomic(fs, file, JSON.stringify([...s].slice(-500))); } catch (error) { console.warn('[remote-watch]', name, error.message); }
      stampAt(k); } };
  };
  const doneSeen = seenFile('remote-done.json'), closedSeen = seenFile('remote-closed.json'), alertedSeen = seenFile('remote-alerted.json');

  const alerts = new AlertHub({
    store: a.feedStore || null,
    route,
    isDelivered: key => alertedSeen.has(key),
    onDelivered: list => { for (const m of list) { alertedSeen.add(m.dedupeKey); if (m.closeKey) closedSeen.add(m.closeKey); } },
    // 合并窗口等待期间收件会话可能被关（Round 2 P1-①）：送前再判一次，送不到返回失败，AlertHub 当场退回前台告警队列，
    // 不把消息交进已关且叫不回的负责人的组队收件箱。
    // 带转交前缀的（组员已关、结果转交负责人）随消息带上孤儿标记，负责人那边明确失败时回流前台。
    sendToSession: async (sid, alert) => !deliverable(sid) ? { ok: false, error: '收件会话已关且叫不回' }
      : String(alert.text).includes(LEAD_PREFIX) ? forwardToLead(sid, `${DIRECT_PROMPT}\n${alert.text}`, alert.id, alert.text, alert.sessionIds || [])
      : direct.deliver(sid, `${DIRECT_PROMPT}\n${alert.text}`, { key: alert.id }),
    sendToFront: async batch => {
      const parts = [];
      if (batch.alertsText) parts.push(`${ALERT_PROMPT}\n\n${batch.alertsText}`);
      else if (batch.notesText) parts.push(`【Hub 知会，不是用户原话】以下事项 Hub 已办完、已通知用户，你知道即可，不用回复：\n${batch.notesText}`);
      const r = await a.systemSend({ text: parts.join('\n\n'), requestId: batch.id, relay: !!batch.alertsText });
      return { ok: r?.ok !== false, error: r?.error || null };
    },
    notifyUser: notice => a.watches.addNotice(notice),
  // 前台短窗口合并（W3）：10 秒内连到的前台告警合成一轮，只叫醒前台一次；测试可经 deps.frontSettleMs 改。
  }, { frontSettleMs: Number.isFinite(deps.frontSettleMs) ? deps.frontSettleMs : 10_000 });

  const control = new SessionControl({
    getSession: id => deps.getSession(id),
    isAssistantSession: id => a.isAssistantSession(id) || id === frontId(),
    lastUserInputAt: id => marks.lastAt(id),
    readTerminalScreen: id => deps.readTerminalScreen?.(id),
    sessionKeys: (id, data) => deps.sessionKeys(id, data),
    interruptSession: id => deps.interruptSession(id),
    restartSession: id => deps.restartSession(id),
    isTurnActive: id => !!deps.isAgentTurnActive?.(id),
    isRiskFlagged: (family, id) => deps.isRiskFlagged?.(family, id) || false,
    // 点名接力只拦号本身用不了的（11-29）。
    manualBlock: (family, id) => deps.manualBlock?.(family, id) || '',
    // m2 统一派工的挑号（service.pickAccount 或 deps.pickAccount），都没有时用账号状态推荐顺序。
    pickAccount: typeof a.pickAccount === 'function' ? options => a.pickAccount(options) : deps.pickAccount,
    accountStatus: family => family === 'claude' ? deps.claudeAccountStatus?.() : null,
    requestAccount: deps.requestAccount,
    sendPrompt,
    progressCardFor: s => findProgressCard(s.cwd),
    onRelay: r => alerts.raise({ key: `relay:${r.sessionId}:${r.to}`, category: 'relay', sessionId: r.sessionId,
      conclusion: `「${deps.getSession(r.sessionId)?.title || r.sessionId.slice(0, 8)}」已从 ${r.from || '原号'} 接力到 ${r.to}`, tried: '已保存进展、停下原会话、换号并发了继续', ask: '' }),
  });
  // Codex 接力挑号：账号列表里可用、不是当前号、没被风控的第一个（额度由现有换号接口在换之前再核一次）。
  const basePick = control.pickAccount.bind(control);
  control.pickAccount = async (family, session, current) => {
    if (family === 'codex' && !deps.pickAccount && typeof a.pickAccount !== 'function' && deps.codexAccountOptions) {
      const opts = deps.codexAccountOptions(session.id);
      const hit = (opts?.accounts || []).find(x => x.available && !x.current && x.id !== current && !deps.isRiskFlagged?.('codex', x.id));
      return hit?.id || null;
    }
    return basePick(family, session, current);
  };

  // 重建 / 改派：关掉原会话，按原路由（改派时按挑号规则换号）新开，再用同一个 operationKey 交代任务。
  async function rebuild(entry, { pick }) {
    const route = entry.dispatch?.route;
    if (entry.dispatch?.type !== 'create' || !route) return { ok: false, error: '追加给原会话的任务不改派，原会话保留' };
    // 都不关不换，返回 blocked，由会话健康只告警。
    const blockedReason = () => {
      try { control.guard(entry.sessionId); } catch (error) { return error.message; }
      if (deps.isAgentTurnActive?.(entry.sessionId)) return '会话正有回合在跑，可能已经开工，没有关掉它';
      return null;
    };
    const early = blockedReason();
    if (early) return { ok: false, blocked: true, error: early };
    const opts = { ...route.opts };
    let account = null;
    if (pick) {
      const family = /^claude/.test(route.kind) ? 'claude' : route.kind === 'codex' ? 'codex' : /^gemini/.test(route.kind) ? 'gemini' : null;
      const curSession = deps.getSession(entry.sessionId);
      const current = family === 'claude' ? curSession?.claudeProfile : family === 'codex' ? curSession?.codexProfile : family === 'gemini' ? (curSession?.antigravityProfile || 'default') : null;
      if (family) account = await control.pickAccount(family, { id: entry.sessionId }, current).catch(() => null);
      if (account) opts[family === 'claude' ? 'claudeProfile' : family === 'codex' ? 'codexProfile' : 'antigravityProfile'] = account;
    }
    const late = blockedReason();
    if (late) return { ok: false, blocked: true, error: late };
    try { await deps.closeSession?.(entry.sessionId); } catch (error) { console.warn('[session-health] close', error.message); }
    const id = require('node:crypto').randomUUID();
    const session = await deps.createSession(route.kind, { ...opts, id, title: entry.title, purpose: 'hub-assistant-task', openInBackground: true, noInheritCursor: true, aiDispatched: true });
    const wire = require('./delegated-prompt').encodeDelegatedPrompt(entry.text, session.kind);
    const receipt = await sendPrompt(session.id, wire, submissionId(entry.operationKey || entry.sessionId, pick ? 'redispatch' : 'rebuild'));
    a.followTask?.({ sessionId: session.id });
    // 认领跟着任务走：新会话接任负责人，旧会话已关，撤掉旧登记。
    try { if (claims?.isFrontLead(entry.sessionId)) { claims.claim(session.id, { title: entry.title, by: 'dispatch' }); claims.release(entry.sessionId); } } catch (error) { console.warn('[claims] rebuild', error.message); }
    return { ok: true, sessionId: session.id, kind: session.kind, account, receipt: receipt?.sendStatus || null };
  }

  const health = new SessionHealth({
    stateFile: path.join(deps.dataDir, 'assistant', 'session-health.json'),
    getSession: id => deps.getSession(id),
    isReady: id => !!deps.isCliReady?.(id),
    // 补发走同一个提交入口；同一 operationKey，提交编号加后缀，避免被当成重复提交吞掉。
    resubmit: async entry => {
      const s = deps.getSession(entry.sessionId);
      const wire = require('./delegated-prompt').encodeDelegatedPrompt(entry.text, s?.kind);
      return sendPrompt(entry.sessionId, wire, submissionId(entry.operationKey || entry.sessionId, 'resend1'));
    },
    recreate: entry => rebuild(entry, { pick: false }),
    redispatch: entry => rebuild(entry, { pick: true }),
    probeProgress: async (entry, meta) => {
      const cached = progressCache.get(entry.sessionId);
      if (cached && Date.now() - cached.at < PROGRESS_PROBE_MS) return cached.value;
      const cwd = meta?.cwd || entry.cwd;
      const value = Math.max(await gitHeadTime(cwd), findProgressCard(cwd)?.mtimeMs || 0);
      progressCache.set(entry.sessionId, { at: Date.now(), value });
      return value;
    },
    readScreen: async id => { const raw = deps.readTerminalScreen?.(id); return raw ? { text: String(raw.text || '').slice(-4000) } : null; },
    isTurnActive: id => !!deps.isAgentTurnActive?.(id),
    alert: item => alerts.raise(item),
    onChange: snap => deps.onSessionHealth?.(snap),
  }, healthOptions());

  const remote = new RemoteWatch({
    readLedger: deps.remoteLedger, machineSlots: deps.machineSlots, query: deps.remoteQuery || {},
    // 作业黑板（2026-12-05）：报「失败 / 完成待取」前先查黑板，已取回或已确认的不报；main 注入 deps.remoteBoard({ backend, ticket })，
    // 没注入（单测、纯净版）就不查、文案也不附 hub jobs 命令。
    ...(typeof deps.remoteBoard === 'function' ? { boardState: (backend, ticket, gen) => deps.remoteBoard({ backend, ticket, gen }) } : {}),
    alert: item => alerts.raise(item),
    onJobDone: item => {
      const key = `remote-done:${item.backend}:${item.ticket}`, text = `${DIRECT_PROMPT}\n${item.text}`;
      let r = direct.deliver(item.sessionId, text, { key });
      if (r.ok) return r;
      const to = route({ deliverTo: item.sessionId });
      const frontText = `${item.text}（提交它的会话 ${item.sessionId.slice(0, 8)} 已关，没人接着干）`;
      if (to.to === 'session' && to.sid !== item.sessionId) {
        r = forwardToLead(to.sid, `${DIRECT_PROMPT}\n${to.prefix || ''}${item.text}\n（提交它的会话 ${item.sessionId.slice(0, 8)} 已关，转给你）`, key, frontText, [item.sessionId]);
        if (r.ok) return r;
      }
      const front = alerts.raiseFront({ key, sessionIds: [item.sessionId], text: frontText });
      return { ok: true, via: 'front', front };
    },
    doneSeen, closedSeen,
  });

  // 交卷判断用（handoff-feed）：这个会话提交、还可能在跑的远端作业票数（口径见 RemoteWatch.ticketOpen）。
  // 作业账读不到按 0 算（不挡交卷）。
  // 作业账按文件修改时间与大小缓存（2026-12-03 轻量化）：概览的「完成待阅读」对每个候选会话都问一次，
  // 原来每问一次都整份重读重解析（约 800 行、200 KB），一轮概览要 40 多毫秒；文件没变就复用，「可能还在跑」的票号每分钟按当前时间重算一次。
  let ledgerCache = null;
  function cachedActive(file) {
    let st = null; try { st = fs.statSync(file); } catch { return new Map(); }
    const key = `${file}|${st.mtimeMs}|${st.size}`, now = Date.now();
    if (!ledgerCache || ledgerCache.key !== key) ledgerCache = { key, rows: readLedger(file), active: null, at: 0 };
    if (!ledgerCache.active || now - ledgerCache.at > 60_000) { ledgerCache.active = activeFromLedger(ledgerCache.rows, now, remote.opts.activeWindowMs); ledgerCache.at = now; }
    return ledgerCache.active;
  }
  function remoteOpenFor(sessionId) {
    if (!sessionId) return 0;
    if (deps.remoteLedger) {
      let rows = []; try { rows = deps.remoteLedger(); } catch { rows = []; }
      if (!Array.isArray(rows)) return 0; // 异步的作业账读取器不在这里等
      return countOpen(activeFromLedger(rows, Date.now(), remote.opts.activeWindowMs), sessionId);
    }
        return countOpen(cachedActive(remote.opts.ledgerFile || require('path').join(require('os').homedir(), '.ai-hub-remote-jobs.jsonl')), sessionId);
  }
  function countOpen(active, sessionId) {
    let n = 0;
    for (const [backend, tickets] of active) {
      for (const t of tickets) {
        if (t.hubSession === sessionId && remote.ticketOpen(backend, t)) n += 1; // 完成 / 关闭按「票号@提交毫秒」认（返工 r3 P1-2）
      }
    }
    return n;
  }

  if (!deps.noHealthTimer) {
    health.start();
    if (deps.remoteQuery || deps.machineSlots) remote.start();
  }

  async function invoke(name, args, ctx) {
    if (!ctx.isFront) throw new Error('只有前台会话能用会话处置工具');
    if (name === 'session_health') return args.sessionId ? (health.status(args.sessionId) || { error: '这个会话不在健康跟踪里（只跟踪前台派出的会话）' }) : { sessions: health.list().slice(-30), pendingAlerts: alerts.pending() };
    if (name === 'read_screen') return control.readScreen(args);
    if (name === 'press_keys') return control.pressKeys(args);
    if (name === 'stop_session') return control.stopSession(args);
    if (name === 'restart_session') return control.restartSession(args);
    if (name === 'relay_session') return control.relaySession(args);
    if (name === 'ack_alert') return alerts.ack(args);
    if (name === 'remote_watch_status') return { last: remote.history.slice(-1)[0] || null };
    throw new Error('未知工具');
  }

  // 前台派工后登记。action 是 service.execute 的动作；result 是派工结果。
  function track(action, result, route) {
    if (!result?.sessionId || typeof action.text !== 'string') return null;
    const s = deps.getSession(result.sessionId);
    // 前台派出（新开或追加）即登记为负责人（总纲接口合同：create_session / send_session 自动 claim）。
    try { claims?.claim(result.sessionId, { title: s?.title || action.title || '', by: 'dispatch' }); } catch (error) { console.warn('[claims] track', error.message); }
    try {
      return health.track({ sessionId: result.sessionId, kind: s?.kind || route?.kind, title: s?.title || action.title || '', text: action.text,
        operationKey: action.requestId, cwd: s?.cwd || null, produceMs: action.produceMs, startedAt: action.dispatchStartedAt,
        dispatch: { type: action.type, route: route ? { kind: route.kind, opts: route.opts } : null } });
    } catch (error) { console.warn('[session-health] track', error.message); return null; }
  }

  // 组队服务回调（main.js 接线）：孤儿转交给负责人的消息明确送达失败 → 按原事件键回流前台告警队列，只回流一次。
  // 送达不明（unconfirmed）组队服务不回调，保留只核对、不重发的原则。
  function onLeadMessageFailed({ message, error } = {}) {
    const meta = message?.leadMeta;
    if (!meta?.orphanFallback || !meta.eventKey) return null;
    try {
      return alerts.raiseFront({ key: meta.eventKey, sessionIds: Array.isArray(meta.sessionIds) ? meta.sessionIds : [],
        text: `${meta.frontText || bodyOf(message.text || '')}（转交负责人也没送到${error ? '：' + String(error).slice(0, 120) : ''}）` });
    } catch (e) { console.warn('[health-wiring] onLeadMessageFailed', e.message); return null; }
  }

  function close() { health.stop(); remote.stop(); direct.close(); alerts.dispose(); }
  return { health, control, alerts, remote, direct, route, invoke, track, close, remoteOpenFor, onLeadMessageFailed, TOOLS };
}

module.exports = { attach, leadOfMember, LEAD_PREFIX, TOOLS, findProgressCard, ALERT_PROMPT, DIRECT_PROMPT, submissionId };
