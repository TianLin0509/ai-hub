'use strict';
// 发行版开箱即用（2026-12-07 v1.2.0 验收，Antigravity 全新用户实测）：国内用户常用 Clash 等的「系统代理」模式，
// 它只写 Windows 注册表；Claude Code、Codex、Antigravity 这些 CLI 只认 HTTP(S)_PROXY 环境变量，
// 结果 Antigravity 刷新令牌连不出去，15 秒后误报「需要重新登录」。
// 用户没在 Hub「设置 → HTTP 代理」里填、自己的环境变量里也没有代理时，启动时沿用一次 Windows 系统代理：
// 只填进 Hub 进程的环境（会话、账号检查随之继承），不写配置；用户在设置里填了代理，按会话启动时的设置为准。
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const LOOPBACK = 'localhost,127.0.0.1';

function applySystemProxyFallback({ env = process.env, configuredProxy = '', readSystemProxy, platform = process.platform } = {}) {
  // Windows 读注册表、macOS 读 scutil --proxy；其余平台没有系统代理可沿用。
  if (!['win32', 'darwin'].includes(platform) || typeof readSystemProxy !== 'function') return '';
  if (String(configuredProxy || '').trim()) return '';
  if (PROXY_KEYS.some(key => String(env[key] || '').trim())) return '';
  let value = '';
  try { value = String(readSystemProxy() || '').trim(); } catch { return ''; }
  if (!/^https?:\/\/[^\s/]+\/?$/i.test(value)) return '';
  Object.assign(env, { HTTP_PROXY: value, HTTPS_PROXY: value, http_proxy: value, https_proxy: value });
  if (!String(env.NO_PROXY || env.no_proxy || '').trim()) Object.assign(env, { NO_PROXY: LOOPBACK, no_proxy: LOOPBACK });
  return value;
}

// 后台 Claude（分享给同事、问一下）的环境：账号没专线、默认账号 settings.json 没写代理、继承的环境里也没有代理时，
// 补上 Hub「设置 → HTTP 代理」——会话启动时本来就按这个设置走（session-manager applyProxyEnv），后台调用漏了，
// 只在设置里填了代理的发行版用户，分享包生成报 ECONNREFUSED（2026-12-07 v1.2.0 成员版验收）。已有代理一律不动。
function fillHubProxy(env, configuredProxy) {
  const value = String(configuredProxy || '').trim();
  if (!env || !value || PROXY_KEYS.some(key => String(env[key] || '').trim())) return env;
  Object.assign(env, { HTTP_PROXY: value, HTTPS_PROXY: value, http_proxy: value, https_proxy: value });
  if (!String(env.NO_PROXY || env.no_proxy || '').trim()) Object.assign(env, { NO_PROXY: LOOPBACK, no_proxy: LOOPBACK });
  return env;
}

module.exports = { applySystemProxyFallback, fillHubProxy };
