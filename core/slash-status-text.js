'use strict';
// 结构化下要转真实终端；而面板上的内容 Hub 手里都有（引擎 init 帧、上下文用量、输入框的模型 / 思考档 / 账号按钮）。
// 纯函数：只负责排版，取数在界面层做（与输入框按钮同一份读数，不另取）。
const fmt = n => !Number.isFinite(n) ? null : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k' : String(Math.round(n));
const MODES = { default: '默认（每次改文件、跑命令前问你）', acceptEdits: '自动接受改文件', plan: '计划（只讨论不改文件）',
  auto: '自动', bypassPermissions: '全自动（不再询问）' };

function statusText(s = {}) {
  const rows = [];
  const add = (label, value) => { if (value !== null && value !== undefined && String(value).trim()) rows.push(`${label}：${String(value).trim()}`); };
  add('会话', s.title);
  add('模型', [s.model, s.effort].filter(Boolean).join(' · ') || null);
  add('账号', s.account);
  add('权限档', s.permissionMode ? (MODES[s.permissionMode] || s.permissionMode) : null);
  if (Number.isFinite(s.ctxUsed) && s.ctxUsed > 0) {
    const pct = Number.isFinite(s.ctxPct) ? Math.round(s.ctxPct) : (Number.isFinite(s.ctxMax) && s.ctxMax > 0 ? Math.round(s.ctxUsed / s.ctxMax * 100) : null);
    add('上下文', `${fmt(s.ctxUsed)}${Number.isFinite(s.ctxMax) ? ' / ' + fmt(s.ctxMax) : ''} token${pct !== null ? `（${pct}%）` : ''}`);
  } else add('上下文', '还没有读数（发一条消息后更新）');
  add('工作目录', s.cwd);
  const mcp = Array.isArray(s.mcpServers) ? s.mcpServers : [];
  if (mcp.length) {
    const bad = mcp.filter(m => m && m.status && m.status !== 'connected');
    add('MCP', `${mcp.length} 个` + (bad.length ? `，${bad.length} 个没连上：${bad.map(m => m.name + '（' + m.status + '）').join('、')}` : '，都已连上'));
  } else add('MCP', '无');
  add('通道', s.channel === 'structured' ? '卡片（结构化）' : s.channel === 'pty' ? '真实终端' : s.channel);
  add('Claude Code 版本', s.cliVersion);
  add('原生会话 ID', s.providerSessionId);
  return rows.join('\n');
}

module.exports = { statusText };
