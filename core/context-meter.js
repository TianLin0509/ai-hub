'use strict';

// 以 Claude /context 为准：分子是引擎 get_context_usage 的 totalTokens（含系统提示、工具、记忆和对话），
// 分母是它给的 maxTokens（引擎实际按这个窗口算百分比和自动压缩）。所有显示处都写「已用」，悬停写「已用 X 万 / 共 Y 万 token」。

function wan(n) {
  const v = Number(n) / 10000;
  if (!Number.isFinite(v)) return '';
  return (v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10)) + ' 万';
}

function contextTitle(used, max) {
  return Number(used) >= 0 && Number(max) > 0 ? `已用 ${wan(used)} / 共 ${wan(max)} token` : '';
}

function meter(used, max) {
  const u = Number(used), m = Number(max);
  if (!Number.isFinite(u) || u < 0 || !(m > 0)) return null;
  return { used: u, max: m, pct: Math.min(100, Math.round(u / m * 100)), title: contextTitle(u, m) };
}

// 会话当前占用（圆环、侧栏、/status）：引擎最近一次 /context 的结果。
function sessionContext(session) {
  const used = Number(session?.contextUsed), max = Number(session?.contextEffectiveMax || session?.contextMax);
  const m = meter(used, max);
  if (m) return m;
  const pct = session?.contextPct == null || session.contextPct === '' ? NaN : Number(session.contextPct);
  return Number.isFinite(pct) ? { used: null, max: null, pct: Math.max(0, Math.min(100, Math.round(pct))), title: '' } : null;
}

// 某一轮结束时的占用（卡片底栏、工具区小标）：
// - 这一轮结束时 Hub 读过 /context（context_window 来自它）就直接用；
// - 否则（历史记录）分子用这一轮最后一次模型调用的输入，分母用会话当前的 /context 窗口，
//   不用模型的原始窗口（Opus 1M 原始窗口比 /context 的分母大，同一轮会显示得偏低）。
function turnContext(turn, session, fallbackWindow) {
  const u = turn && turn.usage;
  if (!u) return null;
  const tokens = Number.isFinite(u.context_tokens) ? u.context_tokens : null;
  if (tokens === null) return null;
  // 会话窗口装不下这一轮的数（换到小窗口模型后看旧回合）就退回这一轮自己的原始窗口，不显示成 100%（审查 P2）
  const sessionWin = Number(session?.contextEffectiveMax) > 0 && tokens <= Number(session.contextEffectiveMax) ? Number(session.contextEffectiveMax) : 0;
  const win = Number(u.context_window) || sessionWin || Number(u.context_window_raw)
    || Number(session?.contextMax) || Number(fallbackWindow) || 0;
  return meter(tokens, win);
}

module.exports = { wan, contextTitle, meter, sessionContext, turnContext };
