'use strict';
// 软压缩：上下文过 60 万软线后，用户目录下的提醒钩子（soft-compact-reminder，不随 Hub 分发）提醒 AI 收尾，
// AI 到自然断点时在回复末尾留标记结束本轮；Hub 在 Stop 时看到标记就替用户发 /compact，
// 压缩完成（SessionStart source=compact）后按需发一句「继续」。硬线 80 万由 Claude Code 自己兜底。
//
// 规矩：
//   1. 只认本轮最后一条回复末尾的标记；只管 PTY Claude 单聊会话，群聊成员交给硬线。
//   2. 发送只走 groupChatWatcher.sendToPty 闭环；/compact 带 localCommandObserver 等 PreCompact 确认。
//   3. 等待期间用户已经发了新消息（本轮又跑起来了），就不压缩，留给下一次断点。
//   4. 每一步（开始、完成、失败、超时）都在会话卡片上留一条看得见的提示。
//   5. 同一会话压缩完成后 10 分钟内再出现标记不再压，防止 AI 在继续的回复里重复留标记导致连环压缩。
//   6. 标记只说明「这里是断点」，压不压看实际上下文：不到软线九成（默认 54 万）就忽略标记。
//      2026-10-24 实测：提醒被写进压缩摘要，AI 压缩后每条回复都留标记，冷却一过就在 8.5 万时被连压两次。
//   7. 额度预压缩（2026-10-26，main/claude-quota-precompact.js）：账号额度快用完且已找到可换的账号时，
//      门槛改用计划给的「窗口 30%」；压缩完成后先换号，再发「继续」，新账号只需读压缩后的摘要。
//   8. CodeAgent（2026-10-29）：没有提醒钩子、也不留标记，Stop 时直接读屏幕右侧 Stats 面板的
//      「Context 32.7k (16%)」（core/codeagent-screen-stats.js），占用到同一条 60% 软线（Claude 是 60 万 / 100 万窗口）
//      CodeAgent 的 /compact 回显未经真机取证：有 PreCompact / SessionStart(compact) 确认就用，
//      否则看 Stats 面板百分比明显下降（降到发前的七成以内）或屏幕新出现压缩提示；占用读不到又没有任何确认就记
//      「结果未知」，不重复发。复查没降下来算失败，冷却后再试；同一会话连续失败 2 次停手并提示一次。
//      占用回落到软线以下（用户手动压过等）就恢复自动压缩。群聊成员与 Claude 一样不自动压缩。
const { readLastTerminalAssistantTextFromClaudeTranscript } = require('../core/transcript-tap');
const { observeClaudeLocalCommand } = require('../core/claude-identity-switch');
const { parseCodeAgentContext } = require('../core/codeagent-screen-stats');
const fs = require('fs');
const { isReadOnlyTool } = require('../core/channel/tool-readonly');
// 同一次压缩之间「未达门槛、直接接着做」最多补发几次（#234 必改 1：防每轮补发、无上限）。
const BELOW_THRESHOLD_MAX = 2;

const MARKER_RE = /\[\[hub:compact(-continue)?\]\]/;
const CONTINUE_PROMPT = '（Hub 提示：上下文已自动压缩。先读本任务的进展卡，确认当前步骤和下一步，再接着做。）';
const SKIP_CONTINUE_PROMPT = '（Hub 提示：额度情况已变化，这次不压缩也不换号。先读本任务的进展卡，确认当前步骤和下一步，再接着做。）';
// 写了「压完继续」但上下文没到压缩门槛（或刚压过）：不压缩，直接让它接着做（自动续跑 P2，负责人 #29：19:17 现场 525,913 < 540,000 停了 22 分钟）。
const BELOW_THRESHOLD_CONTINUE_PROMPT = '（Hub 提示：上下文还没到压缩门槛，这次不压缩，直接接着做。先看一眼本任务的进展卡，确认当前步骤和下一步，再继续。）';
// 与提醒钩子同一条软线；端到端测试经同名环境变量压低。
const SOFT_TOKENS = Number(process.env.SOFT_COMPACT_SOFT_TOKENS) || 600_000;
const TAIL_BYTES = 4 * 1024 * 1024;
// CodeAgent 用同一条软线，换算成百分比（Stats 面板只给百分比，窗口大小随后端变）。
const CODEAGENT_SOFT_PCT = Math.round(SOFT_TOKENS / 1_000_000 * 100);
// 压缩完成的屏幕提示：Claude Code 是「Conversation compacted」，CodeAgent 衍生自它，另认中文写法。
const CODEAGENT_COMPACT_HINT_RE = /Conversation compacted|Compacted conversation|上下文已压缩|已压缩上下文|压缩完成/gi;
const CODEAGENT_MAX_FAILURES = 2;

// 屏幕上压缩提示出现的次数；发前发后对比，只认新出现的。
function countCompactHints(rows) {
  const text = (Array.isArray(rows) ? rows : [String(rows || '')]).join('\n');
  return (text.match(CODEAGENT_COMPACT_HINT_RE) || []).length;
}

// 与提醒钩子同一算法：transcript 末尾最后一条主线 assistant 的 usage 合计。读不到返回 null。
async function readClaudeContextTokens(transcriptPath) {
  const handle = await fs.promises.open(transcriptPath, 'r');
  let text;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    text = buffer.toString('utf8');
  } finally { await handle.close(); }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (rec.type !== 'assistant' || rec.isSidechain) continue;
    const u = rec.message?.usage || {};
    return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
  }
  return null;
}

// 某时刻之后主线 assistant 发起过几次工具调用（未达门槛补发「接着做」的进展判据）。读不到返回 null。
async function countClaudeToolUsesSince(transcriptPath, sinceMs) {
  const handle = await fs.promises.open(transcriptPath, 'r');
  let text;
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    text = buffer.toString('utf8');
  } finally { await handle.close(); }
  let count = 0;
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type !== 'assistant' || rec.isSidechain || !(Date.parse(rec.timestamp) > sinceMs)) continue;
    const content = rec.message?.content;
    // 只读工具（读文件、搜索、列目录、cat 之类）不算进展：补发语让它先读进展卡，读卡不能当成「真在干活」（#234 必改 1）。
    if (Array.isArray(content)) count += content.filter(part => part && part.type === 'tool_use' && !isReadOnlyTool({ name: part.name, input: part.input })).length;
  }
  return count;
}

function findMarker(text) {
  // 700：个人输出风格要求最后一行是「白话解读」，AI 常把标记写在它前面（2026-10-26 真机 3 次里 1 次）
  const tail = String(text || '').trimEnd().slice(-700);
  const match = tail.match(MARKER_RE);
  if (!match) return null;
  return match[1] ? 'continue' : 'wait';
}

// 这一轮 Stop 之后有没有开新回合。不能直接看「回合进行中」：后台通知唤醒的回合可能收不到结束信号，
// 进行中会一直为真，Hub 就把每个断点都当成「又跑起来了」跳过（2026-11-08 真机 7 次标记 0 次压缩，隔离真机可复现）。
function turnStartedSince(sessionManager, sessionId, stoppedAt) {
  if (!stoppedAt) return !!sessionManager.isAgentTurnActive?.(sessionId);
  return (Number(sessionManager.getAgentTurnStartedAt?.(sessionId)) || 0) > stoppedAt;
}

function createSoftCompactController(deps = {}) {
  const {
    sessionManager,
    sendToPty = (...args) => require('../core/group-chat-watcher').sendToPty(...args),
    readFinalText = async transcriptPath => (await readLastTerminalAssistantTextFromClaudeTranscript(transcriptPath))?.text || null,
    observeCompact = sessionId => observeClaudeLocalCommand(sessionManager, sessionId, 'compact', ''),
    readContextTokens = readClaudeContextTokens,
    countToolUsesSince = countClaudeToolUsesSince,
    // 「压完继续」意图的保留时长：/compact 在结构化队列里排到后台任务结束、或 CLI 空闲时自己压，都可能晚几十分钟。
    pendingTtlMs = 6 * 60 * 60 * 1000,
    minTokens = Math.round(SOFT_TOKENS * 0.9),
    isBusy = () => false,
    quotaPlan = () => null,
    afterQuotaCompact = async () => null,
    quotaSkipped = async () => false,
    notify = null,
    logger = console,
    now = Date.now,
    settleMs = 1500,
    timeoutMs = 15 * 60 * 1000,
    cooldownMs = 10 * 60 * 1000,
    // CodeAgent：读当前屏幕行（main.js 用 PTY 缓冲经无界面 xterm 回放）；读不到返回 null。
    readCodeAgentRows = async () => null,
    codeagentPct = CODEAGENT_SOFT_PCT,
    codeagentCooldownMs = 60 * 1000,
    codeagentAckMs = 3000,
    codeagentPollMs = 10 * 1000,
    codeagentVerifyMs = 5 * 60 * 1000,
    codeagentDropRatio = 0.7,
    sleep = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); }),
  } = deps;
  if (!sessionManager) throw new Error('soft-compact-controller 缺少 sessionManager');
  const compacting = new Map();
  const lastDone = new Map();
  // 未达门槛补发「接着做」按压缩事件记（第二批返工 1 第 6 条）：每次压缩结束 epoch +1；同一个 epoch 里只补发一次——
  // 补发后那一轮 AI 照抄旧标记、隔多久再停都不再触发，出现新的压缩事件才重置。
  const compactEpoch = new Map(); // sid → 压缩结束次数
  // 2026-12-02 改（问题清单 #13，生产 46 次「压缩后没接上」里 35 次是这里跳过）：同一 epoch 里再补发要看进展——
  // 上次补发之后 AI 调过非只读工具（真在干活）就再补；只回了标记、只读了文件就跳过（防空转）；同一 epoch 最多 BELOW_THRESHOLD_MAX 次，
  // 之后等下一次压缩（继续意图记在 pendingContinue，压完会接着做）。
  const belowSent = new Map();    // sid → { epoch, at } 补发时的 epoch 与时刻
  // 「压完继续」还没兑现的意图：sid → { at }。标记要继续但这次没发「继续」（未达门槛且没进展 / /compact 没等到确认）时记下；
  // 之后任何来源的压缩结束（Hub 发的 /compact 排队晚到、CLI 空闲自己压）都按它接着做一次；AI 正常收尾（无标记）即清掉。
  const pendingContinue = new Map();
  // CodeAgent 每个会话：{ failures 连续失败次数, lastEnd 上次尝试结束时间, halted 已停手, meetingNoticed }
  const codeagentState = new Map();
  const caState = id => {
    if (!codeagentState.has(id)) codeagentState.set(id, { failures: 0, lastEnd: -Infinity, halted: false, meetingNoticed: false });
    return codeagentState.get(id);
  };
  const short = id => String(id).slice(0, 8);
  const notice = (sessionId, message, level = 'info') => {
    try { notify?.(sessionId, message, level); } catch {}
  };

  // 那之后开出了新回合 → { continuedBy }；否则再取，最多等 3 轮。取到 → { ok, release }（明确没写入时调 release 立即还）。
  // 补发「接着做」后 AI 很快又停在标记上，第二次补发被自己的租约挡住、空等到超时）。
  const ownLease = new Map(); // sid → token
  async function claimOrWait(sessionId) {
    if (typeof deps.claimContinue !== 'function') return { ok: true, release: () => {} };
    const claim = () => { const r = deps.claimContinue(sessionId, ownLease.get(sessionId) || null); if (r && r.ok && r.token) ownLease.set(sessionId, r.token); return r; };
    let lease = claim();
    for (let i = 0; lease && !lease.ok && i < 3; i++) {
      const blockedAt = now(), until = Number(lease.until) || 0;
      logger.log(`[soft-compact] ${short(sessionId)} waiting: ${lease.by || 'other'} is writing`);
      await sleep(Math.min(4 * 60_000, Math.max(1000, (until > blockedAt ? until - blockedAt : 30_000) + 1000)));
      if (isBusy(sessionId, blockedAt)) return { ok: false, continuedBy: lease.label || lease.by || '另一条续跑通道' };
      lease = claim();
    }
    if (lease && !lease.ok) return { ok: false, label: lease.label || lease.by || '另一条续跑通道' };
    const token = lease && lease.token;
    return { ok: true, release: () => { ownLease.delete(sessionId); if (token && typeof deps.releaseContinue === 'function') { try { deps.releaseContinue(sessionId, token); } catch {} } } };
  }

  function finish(sessionId, entry) {
    if (compacting.get(sessionId) !== entry) return;
    compacting.delete(sessionId);
    clearTimeout(entry.timer);
  }

  async function onStop(sessionId, { transcriptPath, lastAssistantMessage, stoppedAt } = {}) {
    if (!sessionId || compacting.has(sessionId)) return null;
    const session = sessionManager.getSession?.(sessionId);
    if (session && /^codeagent/.test(String(session.kind || '')) && session.agentRuntime === 'pty') return onCodeAgentStop(sessionId, session);
    if (!session || !/^claude/.test(String(session.kind || '')) || (session.agentRuntime !== 'pty' && session.runtimeBackend !== 'claude-stream-json')) return null;
    let text = null;
    if (transcriptPath) { try { text = await readFinalText(transcriptPath); } catch {} }
    const mode = findMarker(text) || findMarker(lastAssistantMessage);
    // 回合正常收尾（没写「压完继续」）：之前没兑现的继续意图作废——它已经自己接上并交卷了。
    if (mode !== 'continue') pendingContinue.delete(sessionId);
    else pendingContinue.set(sessionId, { at: Number(stoppedAt) || now() });
    if (!mode) return null;
    // AI 按额度提醒留了「压完继续」的标记，但换号计划已撤销（额度重置、Hub 重启等）：不压缩，
    // 补发一次「接着做」，免得长任务停在原地。每个计划最多一次（quotaSkipped 只回一次 true），不会来回循环。
    // 「压完继续」没压（未达门槛 / 刚压过）时：额度计划撤销 → 发额度提示；否则补发一次「未达门槛、直接继续」（每个压缩事件一次）。
    const skipped = async (reason, { belowThreshold = false } = {}) => {
      logger.log(`[soft-compact] ${short(sessionId)} ${reason}`);
      let resume = false, prompt = SKIP_CONTINUE_PROMPT, why = '额度情况已变化，这次不压缩也不换号';
      if (mode === 'continue') { try { resume = await quotaSkipped(sessionId); } catch {} }
      // 同一个压缩事件里不管哪种补发（额度计划撤销 / 未达门槛）都只发一次。
      const epoch = compactEpoch.get(sessionId) || 0;
      if (!resume && mode === 'continue' && belowThreshold) {
        const last = belowSent.get(sessionId);
        if (last && last.epoch === epoch && last.count >= BELOW_THRESHOLD_MAX) {
          logger.log(`[soft-compact] ${short(sessionId)} below-threshold continue skipped: already sent ${last.count} times since last compaction; waiting for next compaction`);
          return null;
        }
        if (last && last.epoch === epoch) {
          let tools = null;
          if (transcriptPath) { try { tools = await countToolUsesSince(transcriptPath, last.at); } catch {} }
          if (!(tools > 0)) {
            logger.log(`[soft-compact] ${short(sessionId)} below-threshold continue skipped: no tool use since last continue (${tools ?? 'unknown'}); waiting for next compaction`);
            return null;
          }
          logger.log(`[soft-compact] ${short(sessionId)} below-threshold continue again: ${tools} tool use(s) since last continue`);
        }
        resume = true; prompt = BELOW_THRESHOLD_CONTINUE_PROMPT; why = '上下文还没到压缩门槛，这次不压缩';
      }
      if (!resume) return null;
      { const prev = belowSent.get(sessionId); belowSent.set(sessionId, { epoch, at: now(), count: prev && prev.epoch === epoch ? (prev.count || 0) + 1 : 1 }); }
      await new Promise(resolve => setTimeout(resolve, settleMs));
      if (isBusy(sessionId, stoppedAt)) { pendingContinue.delete(sessionId); logger.log(`[soft-compact] ${short(sessionId)} continue skipped: new turn already running`); return null; }
      // 统一认领（P2 返工 1 口径）：被挡不算已续，等对方租约到期再看。
      const skipLease = await claimOrWait(sessionId);
      if (skipLease.continuedBy) {
        logger.log(`[soft-compact] ${short(sessionId)} continue skipped: continued by ${skipLease.continuedBy}`);
        notice(sessionId, `${why}；${skipLease.continuedBy}已让 AI 接着做。`); return null;
      }
      if (!skipLease.ok) {
        logger.log(`[soft-compact] ${short(sessionId)} continue skipped: lease held by ${skipLease.label}`);
        notice(sessionId, `${why}；${skipLease.label}一直占着这个会话，没有自动继续，请看一下会话。`, 'warning'); return null;
      }
      try {
        const receipt = await sendToPty(sessionId, prompt, session.kind, {
          requireReady: false, clientSubmissionId: `soft-compact-skip-${now()}`,
        });
        if (receipt && receipt.notSent) { skipLease.release(); throw Object.assign(new Error(receipt.message || receipt.error || '没发出去'), { released: true }); }
        pendingContinue.delete(sessionId);
        logger.log(`[soft-compact] ${short(sessionId)} continue sent (${prompt === BELOW_THRESHOLD_CONTINUE_PROMPT ? 'below-threshold' : 'quota-skipped'})`);
        notice(sessionId, `${why}，已让 AI 读进展卡接着做。`);
      } catch (error) {
        if (error && error.notSent && !error.released) skipLease.release();
        logger.log(`[soft-compact] ${short(sessionId)} continue send failed: ${error.message}`);
        notice(sessionId, `${why}，自动继续发送失败：${error.message}。请手动发「继续」。`, 'warning');
      }
      return null;
    };
    if (now() - (lastDone.get(sessionId) || -Infinity) < cooldownMs) return skipped('skipped: compacted within cooldown', { belowThreshold: true });
    let plan = null;
    try { plan = quotaPlan(sessionId); } catch {}
    const threshold = plan ? Math.min(minTokens, plan.minTokens) : minTokens;
    let tokens = null;
    if (transcriptPath) { try { tokens = await readContextTokens(transcriptPath); } catch {} }
    if (tokens == null || tokens < threshold) return skipped(`marker ignored: context ${tokens ?? 'unknown'} < ${threshold}`, { belowThreshold: true });
    if (session.meetingId) {
      notice(sessionId, '群聊成员不自动压缩，上下文到 80 万时由 Claude Code 自动压缩。');
      return null;
    }
    const entry = { mode, startedAt: now(), timer: null, quota: plan };
    compacting.set(sessionId, entry);
    // 让 Claude 的 TUI 收完这一轮再输入。
    await new Promise(resolve => setTimeout(resolve, settleMs));
    if (isBusy(sessionId, stoppedAt)) {
      finish(sessionId, entry);
      logger.log(`[soft-compact] ${short(sessionId)} skipped: new turn already running`);
      notice(sessionId, 'AI 已经开始新一轮，这次先不压缩，下一个断点再压。');
      return null;
    }
    logger.log(`[soft-compact] ${short(sessionId)} marker=${mode}; sending /compact`);
    notice(sessionId, plan ? `AI 已到断点（额度快用完），正在压缩上下文，压完换到 ${plan.targetLabel}${mode === 'continue' ? ' 后自动继续' : ''}。`
      : mode === 'continue' ? 'AI 已到断点，正在自动压缩上下文，压完会自动继续。' : 'AI 已到断点，正在自动压缩上下文。');
    entry.timer = setTimeout(() => {
      if (compacting.get(sessionId) !== entry) return;
      finish(sessionId, entry);
      notice(sessionId, '自动压缩 15 分钟没有完成，已放弃等待；请看一下终端，必要时手动输入 /compact。', 'warning');
    }, timeoutMs);
    entry.timer.unref?.();
    try {
      const receipt = await sendToPty(sessionId, '/compact', session.kind, {
        requireReady: false, localCommandObserver: observeCompact(sessionId),
        clientSubmissionId: `soft-compact-${entry.startedAt}`,
      });
      if (!receipt || receipt.ok === false) {
        finish(sessionId, entry);
        // 结构化会话挂着后台任务时 /compact 会排队到任务结束才执行（生产 5440231f：10:53 发、11:43 才压）：
        // 继续意图留在 pendingContinue，压缩真正结束时照样接着做。
        notice(sessionId, `自动压缩还没获得确认（${receipt?.message || '未知原因'}）；压缩一旦完成会自动接着做，也可手动输入 /compact。`, 'warning');
        return null;
      }
    } catch (error) {
      finish(sessionId, entry);
      notice(sessionId, `自动压缩发送失败：${error.message}。可手动输入 /compact。`, 'warning');
      return null;
    }
    return mode;
  }

  async function readCodeAgentScreen(sessionId) {
    let rows = null;
    try { rows = await readCodeAgentRows(sessionId); } catch {}
    if (!Array.isArray(rows)) return { rows: null, context: null, hints: 0 };
    return { rows, context: parseCodeAgentContext(rows), hints: countCompactHints(rows) };
  }

  // CodeAgent：Stop 时看 Stats 面板占用，到软线且空闲就压；返回 'success' | 'failed' | 'unknown' | null（没发）。
  async function onCodeAgentStop(sessionId, session) {
    const state = caState(sessionId);
    const before = await readCodeAgentScreen(sessionId);
    const pct = before.context?.contextPct;
    if (pct == null) return null;
    if (pct < codeagentPct) {
      // 占用已在软线以下（压缩生效或用户手动压过）：失败计数清零，停手的会话恢复自动压缩。
      if (state.halted || state.failures) logger.log(`[soft-compact] ${short(sessionId)} codeagent re-armed at ${pct}%`);
      state.halted = false; state.failures = 0;
      return null;
    }
    if (state.halted) return null;
    if (now() - state.lastEnd < codeagentCooldownMs) return null;
    if (session.meetingId) {
      if (!state.meetingNoticed) notice(sessionId, '群聊成员不自动压缩上下文，需要时手动输入 /compact。');
      state.meetingNoticed = true;
      return null;
    }
    const entry = { mode: 'wait', codeagent: true, startedAt: now(), timer: null, hookStarted: false, hookEnded: false };
    compacting.set(sessionId, entry);
    // 等 TUI 收完这一轮；期间用户发了新消息就不压，留给下一次空闲。
    await sleep(settleMs);
    if (isBusy(sessionId)) {
      finish(sessionId, entry);
      logger.log(`[soft-compact] ${short(sessionId)} codeagent skipped: new turn already running`);
      return null;
    }
    logger.log(`[soft-compact] ${short(sessionId)} codeagent context ${pct}% >= ${codeagentPct}%; sending /compact`);
    notice(sessionId, `CodeAgent 上下文占用 ${pct}%，已到 ${codeagentPct}% 软线，正在自动压缩。`);
    // PreCompact 确认只短等一下：CodeAgent 有没有这个钩子没取证，没确认不算失败，交给下面的复查判定；
    // 同时让 sendToPty 按「本地命令」收尾，不会因为没开工而补发回车。
    let ticket = null;
    try { ticket = observeCompact(sessionId); } catch {}
    const observer = {
      async wait() {
        let confirmed = false;
        try { confirmed = !!ticket && (await ticket.wait(codeagentAckMs)).ok; } catch {}
        entry.hookStarted = confirmed;
        return { ok: true, message: confirmed ? null : 'CodeAgent 未回压缩开始确认，改看 Stats 面板' };
      },
    };
    let sendError = null;
    try {
      const receipt = await sendToPty(sessionId, '/compact', session.kind, {
        requireReady: false, localCommandObserver: observer,
        clientSubmissionId: `soft-compact-${entry.startedAt}`,
      });
      if (!receipt || receipt.ok === false) sendError = receipt?.message || '未知原因';
    } catch (error) { sendError = error.message; }
    let result = null;
    let after = null;
    if (sendError) {
      result = 'failed';
    } else {
      // 复查：压缩结束钩子、屏幕新出现压缩提示、或占用明显下降，任一出现即成功。
      const rounds = Math.max(1, Math.ceil(codeagentVerifyMs / codeagentPollMs));
      for (let i = 0; i < rounds && !result; i++) {
        await sleep(codeagentPollMs);
        if (entry.hookEnded) { result = 'success'; break; }
        const screen = await readCodeAgentScreen(sessionId);
        if (screen.context) after = screen.context.contextPct;
        if (after != null && after <= pct * codeagentDropRatio) result = 'success';
        else if (screen.rows && screen.hints > before.hints) result = 'success';
      }
      if (!result) result = entry.hookEnded ? 'success' : after == null && !entry.hookStarted ? 'unknown' : 'failed';
    }
    try { ticket?.dispose?.(); } catch {}
    finish(sessionId, entry);
    state.lastEnd = now();
    const seconds = Math.round((now() - entry.startedAt) / 1000);
    const change = `${pct}%${after != null ? ` → ${after}%` : ''}`;
    logger.log(`[soft-compact] ${short(sessionId)} codeagent compact ${result} in ${seconds}s (${change})${sendError ? ' error=' + sendError : ''}`);
    if (result === 'success') {
      state.failures = 0;
      notice(sessionId, `上下文已自动压缩（${change}，用时 ${seconds} 秒）。`);
    } else if (result === 'unknown') {
      // 判断不了是否压成：不重复发，等占用回落到软线以下再恢复。
      state.halted = true;
      notice(sessionId, '已发送 /compact，但读不到 Stats 面板的占用，无法确认是否压缩成功；本会话暂停自动压缩，请看一下终端。', 'warning');
    } else {
      state.failures += 1;
      const why = sendError ? `发送失败：${sendError}` : `占用没有明显下降（${change}）`;
      if (state.failures >= CODEAGENT_MAX_FAILURES) {
        state.halted = true;
        notice(sessionId, `自动压缩连续 ${state.failures} 次没有生效（${why}），本会话不再自动压缩；需要时手动输入 /compact。`, 'warning');
      } else {
        notice(sessionId, `自动压缩没有生效（${why}），${Math.round(codeagentCooldownMs / 1000)} 秒后会话空闲时再试一次。`, 'warning');
      }
    }
    return result;
  }

  async function onCompactEnd(sessionId) {
    compactEpoch.set(sessionId, (compactEpoch.get(sessionId) || 0) + 1); // 任何来源的压缩结束都算新的压缩事件
    const entry = compacting.get(sessionId);
    if (!entry) return continueLate(sessionId);
    // CodeAgent 由 onCodeAgentStop 的复查收尾，这里只记下「收到压缩结束」。
    if (entry.codeagent) { entry.hookEnded = true; return; }
    finish(sessionId, entry);
    lastDone.set(sessionId, now());
    const seconds = Math.round((now() - entry.startedAt) / 1000);
    logger.log(`[soft-compact] ${short(sessionId)} compact done in ${seconds}s; mode=${entry.mode}${entry.quota ? ' +quota-switch' : ''}`);
    if (entry.quota) {
      // 先换号再继续：继续消息经 beforeSend 会等换号事务完成，这里也显式等一下，保证次序。
      try { await afterQuotaCompact(sessionId); }
      catch (error) { notice(sessionId, `上下文已压缩，换号失败：${error.message}。保持当前账号。`, 'warning'); }
    }
    if (entry.mode !== 'continue') { notice(sessionId, `上下文已自动压缩（用时 ${seconds} 秒）。`); return; }
    pendingContinue.delete(sessionId);
    const session = sessionManager.getSession?.(sessionId);
    if (!session) return;
    const lease = await claimOrWait(sessionId);
    if (lease.continuedBy) { notice(sessionId, `上下文已自动压缩（用时 ${seconds} 秒）；${lease.continuedBy}已让 AI 接着做。`); return; }
    if (!lease.ok) { notice(sessionId, `上下文已自动压缩（用时 ${seconds} 秒）；${lease.label}一直占着这个会话，没有自动继续，请手动发「继续」。`, 'warning'); return; }
    try {
      const receipt = await sendToPty(sessionId, CONTINUE_PROMPT, session.kind, {
        requireReady: false, clientSubmissionId: `soft-compact-continue-${entry.startedAt}`,
      });
      if (receipt && receipt.notSent) lease.release(); // 明确没写入：租约立即还（返工 1 第 5 条）
      if (!receipt || receipt.ok === false || ['unknown', 'content-mismatch', 'rejected'].includes(receipt.status)) {
        notice(sessionId, '上下文已压缩，但自动继续未获确认；请看一下会话，必要时手动发「继续」。', 'warning');
        return;
      }
      notice(sessionId, `上下文已自动压缩（用时 ${seconds} 秒），已让 AI 读进展卡接着做。`);
    } catch (error) {
      if (error && error.notSent) lease.release();
      notice(sessionId, `上下文已压缩，自动继续发送失败：${error.message}。请手动发「继续」。`, 'warning');
    }
  }

  // 压缩结束但不是这一次 Hub 在等的 /compact（Hub 已放弃等待的排队 /compact 晚到、CLI 空闲时自己压）：
  // AI 最后一轮写了「压完继续」、之后没兑现、压完也没开新回合 → 照常发一次「继续」（同一认领、同一提交入口）。
  async function continueLate(sessionId) {
    const pending = pendingContinue.get(sessionId);
    if (!pending) return null;
    pendingContinue.delete(sessionId);
    const endedAt = now();
    if (endedAt - pending.at > pendingTtlMs) { logger.log(`[soft-compact] ${short(sessionId)} late compact: continue intent expired`); return null; }
    const session = sessionManager.getSession?.(sessionId);
    if (!session) return null;
    await sleep(settleMs);
    if (isBusy(sessionId, endedAt)) { logger.log(`[soft-compact] ${short(sessionId)} late compact: new turn already running`); return null; }
    const lease = await claimOrWait(sessionId);
    if (lease.continuedBy) { notice(sessionId, `上下文已压缩；${lease.continuedBy}已让 AI 接着做。`); return null; }
    if (!lease.ok) { notice(sessionId, `上下文已压缩；${lease.label}一直占着这个会话，没有自动继续，请手动发「继续」。`, 'warning'); return null; }
    logger.log(`[soft-compact] ${short(sessionId)} late compact done; marker=continue pending since ${new Date(pending.at).toISOString()}; sending continue`);
    try {
      const receipt = await sendToPty(sessionId, CONTINUE_PROMPT, session.kind, {
        requireReady: false, clientSubmissionId: `soft-compact-continue-late-${pending.at}`,
      });
      if (receipt && receipt.notSent) lease.release();
      if (!receipt || receipt.ok === false || ['unknown', 'content-mismatch', 'rejected'].includes(receipt.status)) {
        logger.log(`[soft-compact] ${short(sessionId)} late continue unconfirmed: ${receipt?.message || receipt?.status || 'no receipt'}`);
        notice(sessionId, '上下文已压缩，但自动继续未获确认；请看一下会话，必要时手动发「继续」。', 'warning');
        return 'unconfirmed';
      }
      notice(sessionId, '上下文已压缩，已让 AI 读进展卡接着做。');
      return 'sent';
    } catch (error) {
      if (error && error.notSent) lease.release();
      logger.log(`[soft-compact] ${short(sessionId)} late continue send failed: ${error.message}`);
      notice(sessionId, `上下文已压缩，自动继续发送失败：${error.message}。请手动发「继续」。`, 'warning');
      return 'failed';
    }
  }

  function start() {
    sessionManager.on('claude-local-command-ack', event => {
      if (event && event.command === 'compact' && event.phase === 'end') void onCompactEnd(event.sessionId);
    });
  }

  function forget(sessionId) {
    const entry = compacting.get(sessionId);
    if (entry) finish(sessionId, entry);
    lastDone.delete(sessionId);
    pendingContinue.delete(sessionId);
    belowSent.delete(sessionId);
    ownLease.delete(sessionId);
    codeagentState.delete(sessionId);
  }

  return { start, onStop, onCompactEnd, forget, isCompacting: id => compacting.has(id) };
}

// console + 追加写文件（[soft-compact] 跳过 / 补发原因事后可查）。写盘失败不影响主流程。
function diskLogger(file, { maxBytes = 1024 * 1024, base = console } = {}) {
  const fsMod = require('fs'), pathMod = require('path');
  const write = (level, args) => {
    try {
      fsMod.mkdirSync(pathMod.dirname(file), { recursive: true });
      try { if (fsMod.statSync(file).size > maxBytes) fsMod.renameSync(file, file + '.1'); } catch {}
      fsMod.appendFileSync(file, `${new Date().toISOString()} ${level} ${args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
    } catch {}
  };
  return {
    log: (...args) => { base.log(...args); write('info', args); },
    warn: (...args) => { base.warn(...args); write('warn', args); },
    error: (...args) => { base.error(...args); write('error', args); },
  };
}

module.exports = { diskLogger, createSoftCompactController, turnStartedSince, findMarker, readClaudeContextTokens, countClaudeToolUsesSince, countCompactHints, CONTINUE_PROMPT, SKIP_CONTINUE_PROMPT, BELOW_THRESHOLD_CONTINUE_PROMPT, CODEAGENT_SOFT_PCT };
