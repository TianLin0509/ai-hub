'use strict';
// 结构化会话在界面上的名字。负责人 #1358（D2 遗留①）：Antigravity 结构化的后端是 agy-acp，
// 旧写法只认 'acp'，其余一律当成 Codex，状态行与连接横幅把 Antigravity 写成「Codex」。改为按 ACP 一族统一取 kind 的名字。
function isAcpFamily(session) {
  try { return require('./agent-runtime-mode').isAcpFamily(session?.runtimeBackend); } catch { return ['acp', 'agy-acp'].includes(session?.runtimeBackend); }
}
function nativeUiLabel(session) {
  if (session?.runtimeBackend === 'claude-stream-json') return 'Claude';
  return isAcpFamily(session)
    ? require('./ai-kinds').getKindLabel(String(session.kind || '').replace(/-resume$/,''))
    : 'Codex';
}
function nativeOpeningBanner(session) {
  if (session?.runtimeBackend === 'claude-stream-json') return 'Claude 已连接。请使用 Hub 输入框发送消息；本页显示引擎原始输出。';
  return isAcpFamily(session)
    ? `${nativeUiLabel(session)} 已连接，请在 Hub 输入框发送。`
    : 'Codex 已连接。请使用 Hub 输入框发送消息。';
}
module.exports={nativeUiLabel,nativeOpeningBanner};
