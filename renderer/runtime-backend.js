'use strict';

// renderer 里按后端值做的判断收口到这里（兼容必修 U01）。
// 和千问、智谱的 'acp' 共用 ACP 协议的那部分界面（审批面板、卡片刷新节奏、待发送队列、后台记录、状态行标签），
// 但不共用千问那套：思考档表、图片校验、百炼额度。需要区分时用 isQwenStyleAcp。
// core 的判断函数（C01）合入后，这里改为直接引用它，语义保持一致。

const AGY_ACP = 'agy-acp';
const ACP_FAMILY = new Set(['acp', AGY_ACP]);
const STRUCTURED = new Set(['claude-stream-json', 'codex-app-server', 'acp', AGY_ACP]);

const backendOf = session => (session && session.runtimeBackend) || '';
const isAcpFamily = session => ACP_FAMILY.has(backendOf(session));
const isAgyAcp = session => backendOf(session) === AGY_ACP;
const isQwenStyleAcp = session => backendOf(session) === 'acp';
const isStructuredBackend = session => STRUCTURED.has(backendOf(session));
// 当前写入方是结构化进程（终端接管期间按键、/model 等要走终端）。
const writerIsStructured = session => isStructuredBackend(session)
  && !['pty', 'pty-attached'].includes(session && session.channel);

module.exports = { AGY_ACP, isAcpFamily, isAgyAcp, isQwenStyleAcp, isStructuredBackend, writerIsStructured };
