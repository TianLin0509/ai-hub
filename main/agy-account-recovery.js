'use strict';
// Antigravity 出错不停死（2026-12-02 第二轮 A，问题清单 #9 / #14）。
// 回合失败（终端 hook 的 Stop 报错与结构化 ACP 的失败都汇到 transcriptTap 'turn-error'）后按类别自愈：
//   额度 429  当前号按报错里的「Resets in …」冷却 → 挑下一个可用号（跳过冷却、风控、挂起，按降级排序）→
//             把原生会话克隆到新号名下、按新号重开（出口随账号走：重开时按新号套专线环境）→ 续跑刚才那条消息。
//             全部号都不可用：状态行写清每个号何时恢复，给「换号重试」按钮。
//   模型失效  回落 Hub 默认模型重开并重发 1 次，状态行提示一次。
//   临时故障  404 / 5xx / 流断开：自动重发 1 次；仍失败给「重试 / 换号重试」。
//   其他      直接给「重试 / 换号重试」。
// 所有状态写进会话元数据 agyRecovery（{status, message, actions, at}），界面在输入框上方的状态行显示；
// 报错原文不顶替对话历史（卡片里的历史不动，只有状态行这一处说明）。
const R = require('../core/agy-error-recovery');

// 尚无正文和工具动作时，刚提交或被明确拒绝的原话可以重发。
const RESEND_ORIGINAL_MS = 20000;
const CONTINUE_TEXT = '继续刚才中断的任务。先核对上一步工具操作的结果，只继续尚未完成的部分。';
const TRANSIENT_RETRY_DELAY_MS = 2000;
const DEDUPE_MS = 4000;
// 续跑消息发出后这么久既没看到 agy 接住（提交事件），也没有结束或报错：落到「重试 / 换号重试」，不留永远的「重试中」。
const RESEND_WATCH_MS = 180000;

const isAgy = s => /^gemini(?:-resume)?$/.test(String(s?.kind || ''));

function createAgyAccountRecovery({ sessionManager, profiles, currentProfileId, cooldowns, skip = () => false, rankOf = () => 0,
  restartSession, sendToPty, forkAcross, sendToRenderer = () => {},
  defaultModel = () => require('../core/antigravity-config').DEFAULT_MODEL,
  now = Date.now, delay = ms => new Promise(resolve => setTimeout(resolve, ms)), logger = console,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimer = t => clearTimeout(t) }) {
  const states = new Map();
  const get = id => sessionManager.getSession(id);
  const state = id => {
    if (!states.has(id)) states.set(id, { lastPrompt: null, attempted: new Set(), transientRetries: 0, modelFallback: false,
      busy: false, expectResend: null, lastErrorKey: null, lastErrorAt: 0, seq: 0, progressed: false, resumeAt: 0, cancelled: 0 });
    return states.get(id);
  };
  function publish(id, status, message, extra = {}) {
    const value = status ? { status, message, at: now(), ...extra } : null;
    const updated = sessionManager.updateSessionMeta(id, { agyRecovery: value });
    if (!updated) return;
    sendToRenderer('session-updated', { session: updated });
  }
  const label = p => p?.label || p?.id || '账号';
  const profileOf = id => { try { return profiles().find(p => p.id === id) || null; } catch { return null; } };
  const thirdParty = s => R.isThirdPartyModel(s?.currentModel?.id || s?.model);

  function hasProgress(st, s) {
    const items = sessionManager.getNativeSession?.(s.id)?.items;
    return st.progressed || [...(items?.values() || [])].some(item => item.type === 'acpTool'
      || item.type === 'acpContent' || (item.type === 'agentMessage' && String(item.text || '').trim()));
  }
  function resumeText(st, s) {
    const p = st.lastPrompt;
    if (p?.text && (p.rejected || (!st.resent && now() - p.at <= RESEND_ORIGINAL_MS)) && !hasProgress(st, s)) return p.text;
    return CONTINUE_TEXT;
  }
  // 结果不明（审查必改 3）：消息可能已在跑，不说「没发出」，「重试」不作主按钮（只作次要的「仍要重试」），免得点了重复执行。
  const UNSURE = { actions: ['retry'], quietRetry: true };
  async function resend(id, text, why, onSent) {
    const st = state(id), s = get(id);
    if (!s) return false;
    st.expectResend = text;
    st.resendProgress = false;
    st.seq += 1;
    st.resumeAt = now();
    const clientSubmissionId = `agy-recovery-${id}-${st.resumeAt}-${st.seq}`;
    const cancelled = st.cancelled;
    st.sending = clientSubmissionId;
    st.resendId = clientSubmissionId;
    // 复核 #224：续跑过一次之后本轮就只发「继续」——上一次续跑可能已在别的号上跑过工具，克隆会话里带着这些步骤。
    // 确认拒绝的请求没有开始执行，不消耗这次续跑的记录。
    const previouslyResent = st.resent;
    const prompt = st.lastPrompt?.text === text ? st.lastPrompt : null;
    const previouslyRejected = prompt?.rejected;
    st.resent = true;
    if (prompt) prompt.rejected = false;
    let receipt;
    try {
      receipt = await sendToPty(id, text, s.kind, { channelSource: 'auto', requireReady: true, awaitChannelMs: 120000,
        shouldWrite: () => st.cancelled === cancelled, clientSubmissionId });
    } catch (error) { receipt = { ok: false, message: error?.message, confirmedRejected: error?.confirmedRejected === true,
      uncertain: !error?.confirmedRejected && (error?.uncertain === true || !error?.notSent) }; }
    if (st.sending !== clientSubmissionId) return false;
    st.sending = null;
    if (st.cancelled !== cancelled || states.get(id) !== st || !get(id)) return false;
    if (receipt?.confirmedRejected) {
      st.resent = previouslyResent;
      if (prompt) prompt.rejected = true;
      st.expectResend = null;
      st.resendId = null;
      return (await onTurnError({ hubSessionId: id, message: receipt.message || receipt.error, failedAt: now() }))?.ok === true;
    }
    // 写进去了但终端回执没确认（sendStatus=stuck）也算发出：多数情况下 agy 其实已接住；没接住由下面的看门狗兜底，绝不自动再发一遍。
    const ok = receipt?.ok === true && !receipt.notSent && receipt.sendStatus !== 'rejected';
    if (!ok) {
      // 明确没发出（notSent / rejected）才说没发出；超时、送达证据没回来这类说「结果待核对」。
      const unsure = receipt?.uncertain === true || receipt?.unconfirmed === true
        || /待核对|未确认|期限|timeout|unknown/i.test(String(receipt?.message || receipt?.reason || ''));
      if (unsure) {
        // 结果不明也算一次续跑：之后到的报错按新的一轮处理
        publish(id, 'unconfirmed', `${why}，续跑消息结果待核对（可能仍在运行，看到回答前先别重发）`, UNSURE);
        return false;
      }
      if (prompt && receipt?.notSent) prompt.rejected = previouslyRejected;
      st.expectResend = null;
      publish(id, 'failed', `${why}，但续跑消息没有发出：${receipt?.message || receipt?.reason || '未确认'}`, { actions: ['retry', 'switch-retry'] });
      return false;
    }
    onSent?.();
    if (!st.expectResend || st.resendProgress) return true;
    disarm(st);
    st.watch = setTimer(() => {
      st.watch = null;
      if (!st.expectResend || !get(id)) return;
      st.expectResend = null;
      publish(id, 'unconfirmed', `${why}，续跑消息发出 ${Math.round(RESEND_WATCH_MS / 60000)} 分钟还没看到 agy 接住，结果待核对`, UNSURE);
    }, RESEND_WATCH_MS);
    return true;
  }
  // 报错是不是属于最近一次续跑之前的那一轮（审查必改 2）：hook 与 ACP 两路措辞不同、或旧号的报错换号后才到，都不能再记到新号头上。
  function staleError(st, ev) {
    if (!st.resumeAt) return false;
    const at = Number(ev.failedAt ?? ev.completedAt ?? ev.abortedAt ?? ev.ts ?? ev.startedAt ?? ev.observedAt) || 0;
    return at > 0 && at < st.resumeAt;
  }

  function disarm(st) { if (st?.watch) { clearTimer(st.watch); st.watch = null; } }

  function candidates(id, s) {
    const st = state(id), current = currentProfileId(s);
    const needThird = thirdParty(s);
    let rows = [];
    try { rows = profiles(); } catch (error) { logger.warn?.('[agy-recovery] profiles', error.message); }
    return rows.filter(p => p.id !== current && !st.attempted.has(p.id) && p.available !== false
      && !cooldowns.blockedUntil(p.id, { thirdParty: needThird }) && !safe(() => skip(p.id), false))
      .sort((a, b) => (safe(() => Number(rankOf(a.id)) || 0, 0) - safe(() => Number(rankOf(b.id)) || 0, 0)) || a.id.localeCompare(b.id));
  }
  function exhaustedMessage(s) {
    const needThird = thirdParty(s);
    let rows = [];
    try { rows = profiles(); } catch {}
    const parts = rows.map(p => {
      const until = cooldowns.blockedUntil(p.id, { thirdParty: needThird });
      if (until) return `${label(p)} 约 ${R.clock(until, now())} 恢复`;
      if (p.available === false) return `${label(p)} 未登录`;
      if (safe(() => skip(p.id), false)) return `${label(p)} 已暂停自动选用`;
      return null;
    }).filter(Boolean);
    const soonest = rows.map(p => cooldowns.blockedUntil(p.id, { thirdParty: needThird })).filter(Boolean).sort((a, b) => a - b)[0];
    return `Antigravity 账号额度都用完了${parts.length ? '：' + parts.join('、') : ''}${soonest ? `。最早 ${R.clock(soonest, now())} 可再试` : ''}`;
  }

  // 换到下一个可用号并续跑。manual=true 是用户点「换号重试」：已试过的号清零重来（冷却中的仍跳过）。
  async function switchAndContinue(id, { manual = false, why = '' } = {}) {
    const st = state(id), s = get(id);
    if (!s || !isAgy(s)) return { ok: false, message: '不是 Antigravity 会话' };
    if (st.busy) return { ok: false, message: '正在换号，请稍候' };
    const fromId = currentProfileId(s);
    if (manual) st.attempted = new Set();
    st.attempted.add(fromId);
    const list = candidates(id, s);
    if (!list.length) {
      publish(id, 'exhausted', exhaustedMessage(s), { actions: ['switch-retry'] });
      return { ok: false, exhausted: true };
    }
    const target = list[0], from = profileOf(fromId) || { id: fromId };
    let text = resumeText(st, s);
    const cancelMark = st.cancelled;
    st.busy = true;
    publish(id, 'switching', `${why ? why + '，' : ''}正在换到 ${label(target)} 并续跑…`, { from: fromId, to: target.id, actions: ['cancel'] });
    let fork = null, restarted = false;
    try {
      const overrides = { antigravityProfile: target.id, antigravityProfileLabel: label(target), antigravityProfileHome: target.home,
        agyAccountSwitchedFrom: fromId };
      const nativeId = s.geminiChatId || s.acpSid || null;
      if (nativeId) {
        const native = sessionManager.getNativeSession?.(id);
        const completed = require('../core/agy-acp-session').hasCompletedHistory(native?.history);
        fork = forkAcross(nativeId, from, target, { allowMissing: !completed && !s.lastCompletedAt && !!st.lastPrompt?.text
          && !hasProgress(st, s) });
        if (!fork) text = st.lastPrompt.text;
        Object.assign(overrides, { geminiChatId: fork?.conversationId || null, transcriptPath: fork?.transcriptPath || null,
          acpSid: fork?.conversationId || null, ...(!fork ? { channelFreshThread: true } : {}) });
      }
      const result = await restartSession(id, overrides, { reason: 'account-switch', force: s.runtimeBackend === 'agy-acp' });
      if (!result || result.ok === false) throw new Error(result?.message || '按新账号重开失败');
      restarted = true;
      st.attempted.add(target.id);
      st.busy = false;
      if (st.cancelled !== cancelMark) { publish(id, 'notice', `已换到 ${label(target)}；续跑已取消，需要时再发消息`); return { ok: false, cancelled: true }; }
      const sent = await resend(id, text, `已换到 ${label(target)}`, () => {
        publish(id, 'continued', `已换到 ${label(target)} 续跑${why ? '（' + why + '）' : ''}`, { from: fromId, to: target.id });
      });
      return { ok: sent, switchedTo: currentProfileId(get(id) || s) };
    } catch (error) {
      // 没换成：清掉已克隆到新号名下的会话，不在新号里留一份没人用的副本（审查建议）。
      if (fork && !restarted) { try { fork.dispose?.(); } catch {} }
      publish(id, 'failed', `换到 ${label(target)} 没有成功：${error.message}`, { actions: ['retry', 'switch-retry'] });
      return { ok: false, message: error.message };
    } finally { st.busy = false; }
  }

  async function onTurnError(ev = {}) {
    const id = ev.hubSessionId || ev.sessionId;
    let s = id && get(id);
    if (!isAgy(s)) return;
    const message = String(ev.message || ev.error || '');
    const st = state(id);
    if (ev.confirmedRejected && ev.clientSubmissionId && ev.clientSubmissionId === st.sending) return;
    if (ev.confirmedRejected) {
      await new Promise(resolve => setImmediate(resolve));
      s = get(id);
      if (!isAgy(s) || states.get(id) !== st) return;
      const active = sessionManager.getNativeSession?.(id)?.active;
      if (active && active.id !== ev.clientSubmissionId) return;
    }
    const skip = why => { logger.log?.('[agy-recovery]', String(id).slice(0, 8), '忽略报错：' + why, message.slice(0, 80)); };
    if (st.busy) return skip('正在换号或重开');
    if (staleError(st, ev)) return skip('早于最近一次续跑');
    if (ev.confirmedRejected && ev.promptText) {
      const isResend = ev.clientSubmissionId && ev.clientSubmissionId === st.resendId;
      if (!isResend && (!st.lastPrompt || st.lastPrompt.id !== ev.clientSubmissionId)) onPrompt({ ...ev, text: ev.promptText });
      if (st.lastPrompt && R.userTextOf(ev.promptText) === st.lastPrompt.text) st.lastPrompt.rejected = true;
    }
    // 同一次失败可能从 hook 与 ACP 两路各来一次，只处理一次。
    const cls = R.classify(message);
    const key = `${currentProfileId(s)}:${st.seq}:${cls}:${message}`;
    if (st.lastErrorKey === key && now() - st.lastErrorAt < DEDUPE_MS) return skip('重复上报');
    st.expectResend = null;
    st.resendId = null;
    st.sending = null;
    disarm(st);
    logger.log?.('[agy-recovery]', String(id).slice(0, 8), cls, message.slice(0, 80));
    st.lastErrorKey = key; st.lastErrorAt = now();
    const brief = R.shortError(message);
    if (cls === 'quota') {
      const profileId = currentProfileId(s);
      const resetMs = R.parseResetMs(message);
      const until = now() + (resetMs || R.DEFAULT_COOLDOWN_MS);
      cooldowns.mark(profileId, R.quotaScope(message), until, message);
      const from = profileOf(profileId) || { id: profileId };
      return switchAndContinue(id, { why: `${label(from)} 额度用完（约 ${R.clock(until, now())} 恢复）` });
    }
    if (cls === 'model' && !st.modelFallback) {
      st.modelFallback = true;
      const target = defaultModel();
      const text = resumeText(st, get(id));
      st.busy = true;
      publish(id, 'retrying', `模型已失效，改用默认的 ${target} 重试…`);
      try {
        const cancelled = st.cancelled;
        const result = await restartSession(id, { model: target }, { reason: 'model-fallback', force: s.runtimeBackend === 'agy-acp' });
        if (!result || result.ok === false) throw new Error(result?.message || '按默认模型重开失败');
        st.busy = false;
        if (st.cancelled !== cancelled) { publish(id, null); return; }
        return { ok: await resend(id, text, `已改用 ${target}`, () => publish(id, 'notice', `原模型已失效，已改用默认的 ${target}`)) };
      } catch (error) {
        publish(id, 'failed', `模型已失效，改用默认模型也没成功：${error.message}`, { actions: ['retry', 'switch-retry'] });
      } finally { st.busy = false; }
      return;
    }
    if (cls === 'transient' && st.transientRetries < 1) {
      st.transientRetries += 1;
      const cancelled = st.cancelled, prompt = st.lastPrompt;
      publish(id, 'retrying', `${brief}，${Math.round(TRANSIENT_RETRY_DELAY_MS / 1000)} 秒后自动重试 1 次…`);
      await delay(TRANSIENT_RETRY_DELAY_MS);
      if (!get(id) || st.cancelled !== cancelled || st.lastPrompt !== prompt) return;
      return { ok: await resend(id, resumeText(st, get(id)), brief, () => {
        if (st.expectResend && !st.resendProgress) publish(id, 'retrying', `${brief}，已自动重试 1 次，等待回答…`);
      }) };
    }
    publish(id, 'failed', cls === 'transient' ? `${brief}，自动重试后仍失败` : brief, { actions: ['retry', 'switch-retry'] });
  }

  function onPrompt(ev = {}) {
    const id = ev.hubSessionId || ev.sessionId;
    if (!id || !isAgy(get(id))) return;
    const st = state(id);
    disarm(st); // agy 接住了一条（续跑的或新的），这一轮交给正常的结束 / 报错处理
    st.lastErrorKey = null; // 新的一轮开始：上一轮的报错去重作废（重试后同样的报错要照常处理）
    const text = R.userTextOf(ev.text || ev.rawText || '');
    if (st.expectResend && (ev.clientSubmissionId ? ev.clientSubmissionId === st.resendId
      : text && (text === R.userTextOf(st.expectResend) || text.includes(R.userTextOf(st.expectResend))))) {
      st.expectResend = null; // 自己的续跑：保留已试过的号与重试次数
      st.resendId = null;
      if (['retrying', 'unconfirmed'].includes(get(id)?.agyRecovery?.status)) publish(id, null);
      return;
    }
    if (!text) return;
    // 用户发了新消息：前一轮的自愈记录作废，从头计。
    Object.assign(st, { lastPrompt: { text, at: Number(ev.submittedAt) || now(), id: ev.clientSubmissionId }, attempted: new Set(),
      transientRetries: 0, modelFallback: false, expectResend: null, progressed: false, resent: false, resumeAt: 0,
      sending: null, resendId: null });
    const s = get(id);
    if (s?.agyRecovery && !['switching'].includes(s.agyRecovery.status)) publish(id, null);
  }

  function onTurnComplete(ev = {}) {
    const id = ev.hubSessionId || ev.sessionId;
    const s = id && get(id);
    if (!isAgy(s)) return;
    const st = state(id);
    disarm(st);
    st.transientRetries = 0; st.attempted = new Set(); st.modelFallback = false; st.expectResend = null; st.resendId = null;
    // 「已换号续跑 / 已改用默认模型」这类一次性提示保留到下一条用户消息；进行中、失败类的提示在成功后收掉。
    if (s.agyRecovery && ['retrying', 'failed', 'exhausted', 'unconfirmed'].includes(s.agyRecovery.status)) publish(id, null);
  }

  // 本轮见过回答正文或工具调用（终端 hook 的进度事件）：之后的续跑只发「继续」。
  function onProgress(ev = {}) {
    const id = ev.hubSessionId || ev.sessionId;
    const s = id && get(id);
    if (!isAgy(s) || (!String(ev.text || '').trim() && !(Number(ev.toolCount) > 0))) return;
    const st = state(id);
    if (staleError(st, ev)) return;
    st.progressed = true;
    if (st.expectResend) {
      st.resendProgress = true;
      disarm(st);
    }
    if (['retrying', 'unconfirmed'].includes(s.agyRecovery?.status)) publish(id, null);
  }

  function onTurnAborted(ev = {}) {
    const id = ev.hubSessionId || ev.sessionId;
    const st = states.get(id);
    if (!st || staleError(st, ev)) return;
    if (get(id)?.agyRecovery?.status === 'retrying') cancel(id);
    else { disarm(st); st.expectResend = null; st.resendId = null; }
  }

  // 「取消」：换号进行中只能等重开收尾，收尾后不再续跑；等待续跑结果的提示直接收掉。
  function cancel(id) {
    const st = state(id);
    st.cancelled += 1; disarm(st); st.expectResend = null; st.resendId = null;
    if (!st.busy) publish(id, null);
    else publish(id, 'switching', '正在收尾换号（已取消续跑），完成后不再自动发送…');
    return { ok: true };
  }

  // 状态行按钮：「重试」原号重发；「换号重试」换下一个可用号续跑。
  async function retry(id) {
    const s = get(id), st = state(id);
    if (!isAgy(s)) return { ok: false, message: '不是 Antigravity 会话' };
    if (st.busy) return { ok: false, message: '正在处理，请稍候' };
    publish(id, 'retrying', '正在重试…');
    const ok = await resend(id, resumeText(st, s), '重试', () => {
      if (st.expectResend && !st.resendProgress) publish(id, 'retrying', '已重试，等待回答…');
    });
    return { ok };
  }
  const switchRetry = id => switchAndContinue(id, { manual: true, why: '手动换号重试' });

  // 换号重开时旧进程退出也会走到关闭回调：换号进行中不清，免得丢掉已试过的号与要续跑的话。
  function forget(id) { const st = states.get(id); if (st && !st.busy) { disarm(st); states.delete(id); } }
  return { onTurnError, onPrompt, onTurnComplete, onTurnAborted, onProgress, cancel, retry, switchRetry, forget, _state: id => states.get(id) };
}

function safe(fn, fallback) { try { return fn(); } catch { return fallback; } }

module.exports = { createAgyAccountRecovery, CONTINUE_TEXT, RESEND_ORIGINAL_MS };
