'use strict';
// 原生会话 'state' 事件写回会话信息（从 session-manager 抽出，便于单测；#2070 P0 的悬空 else 就出在这里）。
// 结构化原生会话（Codex / Claude / ACP / Antigravity）只写 nativeRuntime；只有 provider CLI（DSH 等）才写 cliRuntime。
function applyRuntimeState(info, runtime, isProviderCli, now = Date.now()) {
  if (!isProviderCli) {
    info.nativeRuntime = runtime;
    // Antigravity 结构化会话恢复 / 切换出来的权限档同步回 info（W-E）：存盘、进终端都按它，不静默升权。
    if (runtime?.permissionChoice && info.agyPermissionMode !== runtime.permissionChoice
        && (runtime.permissionChoice !== 'bypass' || info.agyPermissionMode)) info.agyPermissionMode = runtime.permissionChoice;
  } else {
    info.cliRuntime = { ...runtime, source: 'provider-cli', observedAt: now };
  }
}
module.exports = { applyRuntimeState };
