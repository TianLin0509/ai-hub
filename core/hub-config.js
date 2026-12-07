/**
 * Hub 配置加载器
 *
 * 优先级（从高到低）：
 * 1. 环境变量（DEEPSEEK_API_KEY, CLAUDE_PROXY）
 * 2. config.json（~/.ai-hub-community/config.json）
 * 3. 默认值
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { getHubDataDir } = require('./data-dir');
const { DEFAULT_MODEL_BY_KIND } = require('./model-options.js');
const { normalizeConsolidationConfig } = require('./dream-consolidation.js');
const { normalizeNotificationConfig } = require('./completion-notifier.js');
const { normalizeOperationsConfig } = require('./operations-config.js');
const {
  DEFAULT_CARD_FONT_SIZE,
  DEFAULT_CARD_FONT_FAMILY,
  normalizeCardFontSize,
  normalizeCardFontFamily,
} = require('./card-display-config.js');

// 默认值
const DEFAULTS = {
  proxy: '',
  claude_backend: 'subscription',
  // API 模式默认指向官方地址；订阅登录仍是默认后端。
  claude_api_base_url: 'https://api.anthropic.com',
  claude_api_model: 'claude-fable-5',
  codex_backend: 'subscription',
  codex_subscription_profile: 'default',
  codex_api_base_url: 'https://api.openai.com/v1',
  codex_api_model: DEFAULT_MODEL_BY_KIND.codex,
  codex_api_provider: 'openai-api',
  // 用户在新建会话面板点「设为默认」存下来的 per-CLI 默认模型，形如
  // { claude: 'claude-opus-5-5[1m]', codex: 'gpt-6-astra' }。空表示沿用
  // model-options.js 里的出厂默认值。config.json 里落在 models.defaults，
  // 校验与解析见 core/default-model-preference.js。
  models_defaults: {},
  ui_tool_fold_threshold: 15,
  ui_code_fold_threshold: 30,
  ui_thought_keep: 3,
  ui_card_font_size: DEFAULT_CARD_FONT_SIZE,
  ui_card_font_family: DEFAULT_CARD_FONT_FAMILY,
  // Native Claude quota auto-resume (core/claude-quota-watchdog.js). Defaults on
  // for parity with the CLI's own behaviour before the stream-json transport --
  // an opt-in would have to be clicked at the moment of failure, which is
  // exactly when nobody is watching.
  claude_quota_auto_resume: false,
};

/**
 * 加载 config.json
 */
function loadConfigJson() {
  const configPath = path.join(getHubDataDir(), 'config.json');
  try {
    const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/**
 * 供「读-改-写」使用的配置读取。
 *
 * 和上面的 loadConfigJson 的区别在错误语义：那个吞掉一切错误返回 {}，只读场景
 * 够用；但读-改-写里把「读不到」当成「空配置」会导致整份写回时静默抹掉其它字段
 * （API key 之类）。所以这里只把 ENOENT（首次运行）当成空对象，其它错误一律抛给
 * 调用方去中止本次保存。
 *
 * BOM 必须剥：Windows 上用记事本手改过 config.json 就会带 ﻿，
 * 直接 JSON.parse 会抛 Unexpected token，让调用方误判成「配置读不到」。
 */
function readConfigJsonForUpdate() {
  try {
    return JSON.parse(fs.readFileSync(getConfigPath(), 'utf8').replace(/^﻿/, ''));
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    throw error;
  }
}

/**
 * 获取配置值（优先级：env > config.json > default）
 */
function getConfigValue(key, envKey, configPath, defaultValue) {
  // 1. 环境变量
  if (process.env[envKey]) {
    return process.env[envKey];
  }

  // 2. config.json
  const config = loadConfigJson();
  const configValue = configPath.split('.').reduce((obj, k) => obj && obj[k], config);
  if (configValue !== undefined && configValue !== null && configValue !== '') {
    return configValue;
  }

  // 3. 默认值
  return defaultValue;
}

/**
 * 规范化 base URL（去掉末尾斜杠）
 */
function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function defaultCodexSubscriptionProfiles() {
  return [
    { id: 'default', label: '我的账号', home: '' },
    { id: 'second', label: '新账号', home: path.join(os.homedir(), '.codex-profiles', 'second') },
  ];
}

function normalizeCodexSubscriptionProfiles(profiles) {
  const byId = new Map(defaultCodexSubscriptionProfiles().map(p => [p.id, p]));
  if (Array.isArray(profiles)) {
    for (const p of profiles) {
      if (!p || typeof p !== 'object') continue;
      const id = String(p.id || '').trim();
      if (!id) continue;
      byId.set(id, {
        id,
        label: String(p.label || p.name || id).trim() || id,
        home: String(p.home || '').trim(),
        ...(require('./codex-browser-login').validBrowserIdentity(p.browserIdentity) ? {browserIdentity:p.browserIdentity} : {}),
        ...(require('./codex-account-exit').validExit(p.exit) ? {exit:p.exit} : {}),
        ...(require('./vps-login-env').ENV_ID.test(p.loginEnv || '') ? {loginEnv:p.loginEnv} : {}),
        ...(typeof p.createdAt === 'string' ? {createdAt:p.createdAt} : {}),
      });
    }
  }
  const rows = [...byId.values()];
  if (!require('./distribution').sharedBuild) return rows;
  // 分享版：内置账号 2登录过才列出来，新电脑只看到自己的账号。
  const declared = Array.isArray(profiles) && profiles.some(p => p && p.id === 'second');
  return rows.filter(p => p.id !== 'second' || declared || fs.existsSync(path.join(p.home, 'auth.json')));
}

// runtime.structuredPrimaryByKind（修订 6 K1 按家分）：对象 {claude,codex,gemini}（兼容 agy 别名与旧 runtime.structuredPrimary 布尔）；
// 缺的那家取 core/channel/registry.js 的 structuredDefaults()（优先发行版覆盖，否则 STRUCTURED_DEFAULTS）。
function normalizeStructuredPrimary(value) {
  const { structuredDefaults } = require('./channel/registry');
  const flag = v => {
    if (typeof v === 'boolean') return v;
    if (v === 0 || v === 1) return v === 1;
    const text = String(v ?? '').trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(text)) return true;
    if (['false', '0', 'off', 'no'].includes(text)) return false;
    return undefined;
  };
  const out = structuredDefaults();
  if (value && typeof value === 'object') {
    for (const key of Object.keys(out)) { const f = flag(value[key] ?? (key === 'gemini' ? value.agy : undefined)); if (f !== undefined) out[key] = f; }
  } else {
    const f = flag(value);
    if (f !== undefined) for (const key of Object.keys(out)) out[key] = f;
  }
  return out;
}

// 导出配置值（惰性求值，首次访问时计算）
let _cachedConfig = null;

function getConfig() {
  if (_cachedConfig) return _cachedConfig;
  const rawConfig = loadConfigJson();
  const codexProvider = (rawConfig.providers && rawConfig.providers.codex) || {};
  const codexSubscriptionProfiles = normalizeCodexSubscriptionProfiles(codexProvider.subscription_profiles);

  _cachedConfig = {
    acp: rawConfig.acp || {},
    proxy: getConfigValue('proxy', 'CLAUDE_PROXY', 'proxy.http', DEFAULTS.proxy),
    claudeBackend: getConfigValue('claudeBackend', 'HUB_CLAUDE_BACKEND', 'providers.claude.backend', DEFAULTS.claude_backend),
    claudeSubscriptionProfile: require('./claude-subscription-profiles').visibleSelection(getConfigValue('claudeSubscriptionProfile', 'HUB_CLAUDE_PROFILE', 'providers.claude.subscription_profile', 'default'), rawConfig.providers?.claude?.subscription_profiles),
    claudeSubscriptionProfiles: require('./claude-subscription-profiles').normalizeProfiles(rawConfig.providers?.claude?.subscription_profiles),
    claudeApiKey: getConfigValue('claudeApiKey', 'HUB_CLAUDE_API_KEY', 'providers.claude.api_key', ''),
    claudeApiBaseUrl: normalizeBaseUrl(getConfigValue('claudeApiBaseUrl', 'HUB_CLAUDE_API_BASE_URL', 'providers.claude.base_url', DEFAULTS.claude_api_base_url)),
    claudeApiModel: getConfigValue('claudeApiModel', 'HUB_CLAUDE_API_MODEL', 'providers.claude.model', DEFAULTS.claude_api_model),
    deepseekApiKey: getConfigValue('deepseekApiKey', 'DEEPSEEK_API_KEY', 'providers.deepseek.api_key', ''),
    // 新建 DeepSeek（Claude Code）会话上次选的接入方式：tokenplan（默认）/ api。
    deepseekRoute: require('./deepseek-claude-profile.js').preferredRoute(rawConfig),
    codexBackend: getConfigValue('codexBackend', 'HUB_CODEX_BACKEND', 'providers.codex.backend', DEFAULTS.codex_backend),
    codexSubscriptionProfile: (id => normalizeCodexSubscriptionProfiles(rawConfig.providers?.codex?.subscription_profiles).some(p => p.id === id) || !require('./distribution').sharedBuild ? id : 'default')(getConfigValue('codexSubscriptionProfile', 'HUB_CODEX_PROFILE', 'providers.codex.subscription_profile', DEFAULTS.codex_subscription_profile)),
    codexSubscriptionProfiles,
    antigravitySubscriptionProfile: require('./antigravity-subscription-profiles').visibleSelection(getConfigValue('antigravitySubscriptionProfile', 'HUB_ANTIGRAVITY_PROFILE', 'providers.antigravity.subscription_profile', 'default'), rawConfig.providers?.antigravity?.subscription_profiles),
    antigravitySubscriptionProfiles: require('./antigravity-subscription-profiles').storedProfiles(rawConfig.providers?.antigravity?.subscription_profiles),
    codexAccountSwitchScope: codexProvider.switch_scope === 'launch' ? 'launch' : 'live',
    codexApiKey: getConfigValue('codexApiKey', 'HUB_CODEX_API_KEY', 'providers.codex.api_key', ''),
    codexApiBaseUrl: normalizeBaseUrl(getConfigValue('codexApiBaseUrl', 'HUB_CODEX_API_BASE_URL', 'providers.codex.base_url', DEFAULTS.codex_api_base_url)),
    codexApiModel: getConfigValue('codexApiModel', 'HUB_CODEX_API_MODEL', 'providers.codex.model', DEFAULTS.codex_api_model),
    codexApiProvider: getConfigValue('codexApiProvider', 'HUB_CODEX_API_PROVIDER', 'providers.codex.provider', DEFAULTS.codex_api_provider),
    // 每个 CLI 的默认模型。对象类型，不走 getConfigValue（那条路是给标量用的）。
    defaultModels: (rawConfig.models && rawConfig.models.defaults) || DEFAULTS.models_defaults,
    launchDefaults: require('./launch-defaults').readLaunchDefaults({ launchDefaults: rawConfig.launch?.defaults }),
    uiToolFoldThreshold: parseInt(getConfigValue('uiToolFoldThreshold', 'HUB_UI_TOOL_FOLD', 'ui.tool_fold_threshold', DEFAULTS.ui_tool_fold_threshold), 10),
    // 内嵌 AI 网页（main/web-sessions.js）用的时区：system（默认，与电脑一致，不随 Hub 北京时间）| hub（跟 Hub 一样按北京时间）。
    webSessionsTimeZone: String(getConfigValue('webSessionsTimeZone', 'HUB_WEB_SESSIONS_TZ', 'ui.web_sessions_timezone', 'system')).trim().toLowerCase() === 'hub' ? 'hub' : 'system',
    uiThoughtKeep: parseInt(getConfigValue('uiThoughtKeep', 'HUB_UI_THOUGHT_KEEP', 'ui.thought_keep', DEFAULTS.ui_thought_keep), 10),
    uiCodeFoldThreshold: parseInt(getConfigValue('uiCodeFoldThreshold', 'HUB_UI_CODE_FOLD', 'ui.code_fold_threshold', DEFAULTS.ui_code_fold_threshold), 10),
    cardFontSize: normalizeCardFontSize(getConfigValue('cardFontSize', 'HUB_UI_CARD_FONT_SIZE', 'ui.card_font_size', DEFAULTS.ui_card_font_size)),
    cardFontFamily: normalizeCardFontFamily(getConfigValue('cardFontFamily', 'HUB_UI_CARD_FONT_FAMILY', 'ui.card_font_family', DEFAULTS.ui_card_font_family)),
    cardOpenAt: require('./card-display-config').normalizeCardOpenAt(getConfigValue('cardOpenAt', 'HUB_UI_CARD_OPEN_AT', 'ui.card_open_at', 'question')),
    // Claude / Codex 的会话后端。默认 pty（真实 CLI + 卡片旁读）；native 只是回退开关。
    agentRuntime: getConfigValue('agentRuntime', 'CLAUDE_HUB_AGENT_RUNTIME', 'runtime.agent', 'pty'),
    // Claude 终端启动方式（2026-12-03 负责人 #132 定 A'）：inline = claude 命令直接放进 PowerShell 启动参数，
    // 不等提示符、不粘贴；paste = 原来的「等提示符 → 粘贴 → 核对回显」。一键回退：runtime.claudePtyLaunch=paste 或 HUB_CLAUDE_PTY_LAUNCH=paste。
    claudePtyLaunch: String(getConfigValue('claudePtyLaunch', 'HUB_CLAUDE_PTY_LAUNCH', 'runtime.claudePtyLaunch', 'inline')) === 'paste' ? 'paste' : 'inline',
    // 关掉以后已建好的结构化会话下次启动也走终端。默认值见 core/channel/registry.js STRUCTURED_DEFAULTS（J2）。
    // 环境变量 HUB_STRUCTURED_PRIMARY=1/0 三家一起开 / 关。
    structuredPrimary: normalizeStructuredPrimary(getConfigValue('structuredPrimary', 'HUB_STRUCTURED_PRIMARY', 'runtime.structuredPrimaryByKind', null) ?? loadConfigJson()?.runtime?.structuredPrimary),
    // handoff = 原来的交接流程（等回合结束、核对记录、待发箱判定），留作回退。环境变量 HUB_CHANNEL_SWITCH。
    channelSwitch: String(getConfigValue('channelSwitch', 'HUB_CHANNEL_SWITCH', 'runtime.channelSwitch', 'direct')).trim().toLowerCase() === 'handoff' ? 'handoff' : 'direct',
    // m8 设置页沿用的名字：与 structuredPrimary 同一份对象（只读别名，不另存默认值）。
    get structuredPrimaryByKind() { return this.structuredPrimary; },
    // 自动续跑必须由用户显式开启；缺省和无效配置一律关闭。
    claudeQuotaAutoResume: String(getConfigValue('claudeQuotaAutoResume', 'HUB_CLAUDE_QUOTA_AUTO_RESUME',
      'providers.claude.quota_auto_resume', DEFAULTS.claude_quota_auto_resume)) === 'true',
    // 回答完成通知；飞书接收对象可由 config.json 或 HUB_NOTIFY_FEISHU_TARGET 提供。
    notifications: normalizeNotificationConfig(rawConfig.notifications),
    // 梦境系统（dream-consolidation）配置段，config.json 的 consolidation 键。
    consolidation: normalizeConsolidationConfig(rawConfig.consolidation),
    // 工作台运维：服务器健康检查和安全恢复 worktree 根目录。
    operations: normalizeOperationsConfig(rawConfig.operations),
    // 负责人组队（main/team/service.js）：leadSettleSeconds、leadInboxChars、maxWorkingMembers、maxWorkingTotal、maxMembers。
    // 2026-11-09 之前这一段没映射进来，组队服务读到的永远是空，config.json 里改了也不生效。
    team: rawConfig.team && typeof rawConfig.team === 'object' && !Array.isArray(rawConfig.team) ? { ...rawConfig.team } : {},
    // 自动休眠时限（main/session-auto-suspend.js readAutoSuspendSettings 解析与兜底）。
    autoSuspend: rawConfig.autoSuspend && typeof rawConfig.autoSuspend === 'object' && !Array.isArray(rawConfig.autoSuspend) ? { ...rawConfig.autoSuspend } : {},
    // hub 命令护栏（core/hub-cli/service.js）：maxDepth、createsPerHour。不在白名单里时 config 写了也读不到（m5 实测 2026-11-22）。
    hubCli: rawConfig.hubCli && typeof rawConfig.hubCli === 'object' && !Array.isArray(rawConfig.hubCli) ? { ...rawConfig.hubCli } : {},
    // 默认开；config.json 写 "autoResume": { "enabled": false } 或环境变量 HUB_AUTO_RESUME=0 关闭。
    autoResumeEnabled: process.env.HUB_AUTO_RESUME === '0' ? false
      : process.env.HUB_AUTO_RESUME === '1' ? true : rawConfig.autoResume?.enabled !== false,
    // 巡逻器（P2）：'remind' 只提醒（默认）；'auto' 故障类（报错、回复半截、送达未开工、压缩后没接上、重启 / 重开）自动续。
    // config.json 写 "autoResume": { "patrolMode": "auto" }；续跑 Tab 底栏三档开关写的就是这里。
    autoResumePatrolMode: rawConfig.autoResume?.patrolMode === 'auto' ? 'auto' : 'remind',
  };

  return _cachedConfig;
}

/**
 * 清除缓存（用于测试或配置更新后重新加载）
 */
function clearConfigCache() {
  _cachedConfig = null;
}

/**
 * 保存配置到 config.json
 */
function saveConfig(config) {
  const configPath = path.join(getHubDataDir(), 'config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  clearConfigCache();
}

/**
 * 获取 config.json 路径
 */
function getConfigPath() {
  return path.join(getHubDataDir(), 'config.json');
}

/**
 * 检查是否缺少必要配置（用于首次启动向导）
 */
function checkMissingConfig() {
  const config = getConfig();
  const missing = [];

  // DeepSeek 是可选功能，不强制要求
  // 但如果用户想用，需要配置
  if (!config.deepseekApiKey) {
    missing.push({ key: 'deepseek', label: 'DeepSeek API Key', required: false });
  }

  return missing;
}

// m8 补丁用的判断函数名：某一家的结构化开关是否打开（默认值仍只在 registry.STRUCTURED_DEFAULTS）。
function structuredPrimaryFor(config, kind) {
  return require('./channel/registry').structuredEnabledFor(kind, config?.structuredPrimaryByKind || config?.structuredPrimary);
}

module.exports = {
  normalizeCodexSubscriptionProfiles,
  normalizeStructuredPrimary,
  structuredPrimaryFor,
  getConfig,
  clearConfigCache,
  saveConfig,
  getConfigPath,
  readConfigJsonForUpdate,
  checkMissingConfig,
  DEFAULTS,
};
