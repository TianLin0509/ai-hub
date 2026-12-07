'use strict';
const codex = require('./codex-native-runtime');
const claude = require('./claude-native-runtime');

function isNativeAgent(session) {
  return codex.isNativeSession(session) || session?.runtimeBackend === 'claude-stream-json';
}

function nativeRuntimeTruth(session) {
  return claude.isNativeClaude(session) ? claude.claudeRuntimeTruth(session) : codex.nativeRuntimeTruth(session);
}

// Renderer copies never restore transport-bound approval requests. Submission
// identities and the previous process owner remain available for reconciliation.
function persistNativeRuntime(session) {
  if (session?.runtimeBackend !== 'claude-stream-json') return codex.persistNativeRuntime(session);
  const runtime = session.nativeRuntime;
  if (!runtime) return null;
  // "Never started" is not "disconnected": a seat that has not run yet must come
  // back unstarted instead of asking the user to reconcile a thread that never
  // existed.
  const connection = runtime.connection === 'unstarted' ? 'unstarted' : 'disconnected';
  // 负责人 #1569 P2-2：批准记录落盘只留工具名、结论、范围与时间，不留参数摘要和规则内容（Bash 原文等可能含密钥）。
  const approvals = Array.isArray(runtime.approvals)
    ? runtime.approvals.map(a => ({ tool: String(a?.tool || ''), decision: a?.decision === 'deny' ? 'deny' : 'allow', scope: a?.scope === 'session' ? 'session' : 'once', at: Number(a?.at) || 0 }))
    : undefined;
  return { ...runtime, connection, requests: [], waitingFlags: [], recoveryReady: false, ...(approvals ? { approvals } : {}) };
}

module.exports = { isNativeAgent, persistNativeRuntime, nativeRuntimeTruth };
