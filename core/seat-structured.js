'use strict';
//
// channelPrimary='structured'，同一段原生对话（同一个 Claude 会话 id）改由 stream-json 进程接着跑，PTY 仍是兜底
// （结构化进程出错自动转终端；卡片上「在终端里接管」照常可用，而且会被记住）。
//
// 回退：环境变量 HUB_SEAT_STRUCTURED=0 时不再补（已补过的会话在卡片上点「在终端里接管」即持久回到终端）。
const SEAT_PURPOSES = new Set(['hub-assistant']);

// 返回要并进恢复记录的字段（{ channelPrimary:'structured' }），不需要补时返回 null。
function seatStructuredUpgrade(meta, { env = process.env, structuredEnabled = () => true } = {}) {
  if (!meta || (!SEAT_PURPOSES.has(meta.purpose) && meta.scene !== 'glasses')) return null;
  if (!/^claude(?:-resume)?$/.test(String(meta.kind || ''))) return null;
  if (meta.channelPrimary === 'structured' || meta.channelPrimary === 'pty') return null;
  if (String(env?.HUB_SEAT_STRUCTURED || '') === '0') return null;
  try { if (!structuredEnabled()) return null; } catch { return null; }
  return { channelPrimary: 'structured' };
}

// 根因：席位 11-22 由 Hub 启动时直接建，没要独立账号目录（claudeRuntimeHome），换号机制把它当「旧会话」——下拉灰、
// 额度用完 / 订阅失效也不会自动换号（账号21 付款逾期后席位一直报错）。前台 11-25 已按同一办法升级（hub-assistant/service.js）。
// 前台有自己的升级路径，不在这里重复。
// 回退：HUB_SEAT_ACCOUNT_SWITCH=0 —— 不再升级、新建不带换号；已升级席位的自动换号只在本次运行里不启用（换号控制器的 eligible 判），
// 不改写落盘字段，撤掉开关即恢复（Codex 复审 r2 #1）。
// 只升级找得到真实对话记录的席位：只有预分配编号、从没聊过的，准备运行目录会报「缺历史」并留下半成品目录（复审 #1）；
// 记录路径失效时按会话 ID 在账号目录里再找一次（与准备运行目录同一查法，复审 r2 #2）。
const seatAccountSwitchEnabled = (env = process.env) => String(env?.HUB_SEAT_ACCOUNT_SWITCH || '') !== '0';
let isGlassesSeat = () => false;
const autoSwitchAllowed = (session, env = process.env) => session?.claudeAutoSwitch === true && !(isGlassesSeat(session) && !seatAccountSwitchEnabled(env));
// 席位当前账号的登录目录（与准备运行目录时 profileForSession 取的同一个）。
function seatAccountHome(meta) {
  return meta.claudeConfigDir || require('./claude-subscription-profiles').resolveProfile(require('./hub-config').getConfig(), meta.claudeProfile || 'default').home;
}
function defaultFindHistory(meta) {
  const fs = require('node:fs');
  if (meta.transcriptPath && fs.existsSync(meta.transcriptPath)) return meta.transcriptPath;
  if (!meta.ccSessionId) return null;
  return require('./claude-native-history').findNativeClaudeHistory(meta.ccSessionId, { cwd: meta.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: seatAccountHome(meta) } });
}
// 升级前预检准备运行目录会在写盘前拦下的情形（凭据快过期 / 待刷新、上次留下的运行目录或半成品）：
// 任一不满足就这次不升级、按原样打开，免得把原本能用的席位升级成打不开（Codex 复审 r3 #3）。下次恢复再试。
function defaultRuntimeReady(meta) {
  const fs = require('node:fs'), path = require('node:path');
  const oauth = JSON.parse(fs.readFileSync(path.join(seatAccountHome(meta), '.credentials.json'), 'utf8'))?.claudeAiOauth;
  if (!(Number(oauth?.expiresAt) > Date.now() + 5 * 60_000)) return false;
  const home = require('./claude-account-runtime').runtimeHome(require('./data-dir').getHubDataDir(), meta.hubId || meta.id);
  return !fs.existsSync(home) && !fs.existsSync(home + '.preparing');
}
function seatAccountUpgrade(meta, { env = process.env, switchReady = () => false, findHistory = defaultFindHistory, runtimeReady = defaultRuntimeReady } = {}) {
  if (!isGlassesSeat(meta) || !/^claude(?:-resume)?$/.test(String(meta.kind || '')) || meta.claudeRuntimeHome) return null;
  if (!seatAccountSwitchEnabled(env)) return null;
  try { if (!findHistory(meta)) return null; } catch { return null; }
  try { if (runtimeReady(meta) !== true) return null; } catch { return null; }
  try { if (switchReady() !== true) return null; } catch { return null; }
  return { claudeAutoSwitch: typeof meta.claudeAutoSwitch === 'boolean' ? meta.claudeAutoSwitch : true };
}

function claudeAccountSwitchReady() {
  const config = require('./hub-config').getConfig();
  return config.claudeBackend !== 'api' && require('./claude-subscription-profiles').normalizeProfiles(config.claudeSubscriptionProfiles).length > 1;
}

function claudeStructuredEnabled() {
  return require('./channel/registry').structuredEnabledFor('claude', require('./hub-config').getConfig().structuredPrimary);
}

module.exports = { SEAT_PURPOSES, seatStructuredUpgrade, claudeStructuredEnabled, seatAccountUpgrade, seatAccountSwitchEnabled, isGlassesSeat, autoSwitchAllowed, claudeAccountSwitchReady };
