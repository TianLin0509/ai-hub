'use strict';
// Command-line tools do not read browser cookies: each keeps its own OAuth token file,
// obtained once through a browser and then refreshed on its own. This reports those files
// only — no process is started, no token value leaves this module.
const fs = require('fs');
const os = require('os');
const path = require('path');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); }
  catch (e) { if (e.code === 'ENOENT') return null; return { __unreadable: true }; }
}
function homeOf(env) { return env.CLAUDE_HUB_HOME_DIR || os.homedir(); }

// macOS: Claude Code keeps its OAuth tokens in the login Keychain, never in .credentials.json.
// Service "Claude Code-credentials", plus "-<first 8 hex of sha256(config dir)>" when
// CLAUDE_CONFIG_DIR is set; account $USER. Only the item's existence is checked: no password
// data is read, so there is no Keychain prompt and no token leaves the Keychain.
function claudeKeychainService(env) {
  const custom = env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined ? env.CLAUDE_SECURESTORAGE_CONFIG_DIR : env.CLAUDE_CONFIG_DIR;
  if (!custom) return 'Claude Code-credentials';
  return 'Claude Code-credentials-' + require('crypto').createHash('sha256').update(String(custom).normalize('NFC')).digest('hex').substring(0, 8);
}
function claudeKeychainAccount(env) {
  let user;
  try { user = env.USER || os.userInfo().username; } catch { user = ''; }
  return /^[a-zA-Z0-9._-]+$/.test(user || '') ? user : 'claude-code-user';
}
function macClaudeKeychainHasCredentials(env, { platform = process.platform, run = require('child_process').spawnSync } = {}) {
  if (platform !== 'darwin' || env.CLAUDE_HUB_HOME_DIR) return false;
  const result = run('/usr/bin/security', ['find-generic-password', '-s', claudeKeychainService(env), '-a', claudeKeychainAccount(env)],
    { stdio: 'ignore', timeout: 5000 });
  return result.status === 0;
}

// `site` names the web login this tool is authorised from; the account page uses it to
// place the tool under the identity that holds that site.
function cliAuthStatus({ env = process.env, config = {}, now = Date.now() } = {}) {
  const home = homeOf(env);
  const out = [];
  const { readCodexAuthInfo, expandHomePath } = require('./codex-usage-scope');
  const profiles = config.codexSubscriptionProfiles?.length ? config.codexSubscriptionProfiles : [{ id: 'default', label: '我的账号', home: '' }];
  for (const p of profiles) {
    const dir = path.resolve(expandHomePath(p.home || path.join(home, '.codex'), home));
    const auth = readJson(path.join(dir, 'auth.json'));
    let account = '';
    try { account = readCodexAuthInfo(dir).accountEmail || ''; } catch { /* no auth file yet */ }
    const tokens = auth && auth.tokens;
    out.push({
      id: 'codex:' + p.id, kind: 'codex', profileId: p.id, name: 'Codex CLI', label: p.label || p.id, site: 'chatgpt', account,
      isDefault: p.id === (config.codexSubscriptionProfile || 'default'),
      ...(p.exit ? { exit: p.exit } : {}),
      ...(p.loginEnv ? { loginEnv: p.loginEnv } : {}),
      ...(p.browserIdentity ? { browserIdentity: p.browserIdentity } : {}),
      state: auth?.__unreadable ? 'unreadable' : require('./codex-auth-validation').invalidApiCredential(auth) ? 'invalid' : tokens && (tokens.refresh_token || tokens.access_token) ? 'authorized' : auth?.OPENAI_API_KEY ? 'api_key' : 'missing',
    });
  }
  const cp = require('./claude-subscription-profiles');
  for (const p of cp.normalizeProfiles(config.claudeSubscriptionProfiles,home)) {
  const claudeProfile = cp.resolveProfile(config,p.id,env,home);
  const claudeDir = claudeProfile.home;
  const claudeFile = readJson(path.join(claudeDir, '.credentials.json'));
  const creds = claudeFile?.claudeAiOauth;
  const claudeEmail = cp.accountLabel(claudeDir);
  // macOS 的凭据在钥匙串里；条目名跟会话启动时传的 CLAUDE_CONFIG_DIR 走（core/session-manager.js 只给另选目录的账号传）。
  const keychainEnv = { ...env, CLAUDE_CONFIG_DIR: claudeProfile.configDir ? claudeDir : '' };
  const keychain = !creds && macClaudeKeychainHasCredentials(keychainEnv);
  const refreshUntil = Number(creds?.refreshTokenExpiresAt) || 0;
  out.push({
    id: cp.connectionId(p.id), kind: 'claude', profileId:p.id, label:p.label, isDefault:p.id===(config.claudeSubscriptionProfile||'default'), name: 'Claude Code', site: 'claude', account: claudeEmail,
    state: claudeFile?.__unreadable ? 'unreadable' : keychain ? 'authorized' : !creds ? 'missing' : creds.refreshToken && (!refreshUntil || refreshUntil > now) ? 'authorized' : 'expired',
    ...(refreshUntil ? { expiresAt: refreshUntil } : {}),
  });
  }
  const ap=require('./antigravity-subscription-profiles');
  for(const p of ap.normalizeProfiles(config.antigravitySubscriptionProfiles,home)) {
    let state='unknown', account='';
    try {
      const profile=ap.resolveProfile(config,p.id,env,home),info=ap.publicAuthInfo(profile);
      if(profile.authMode==='ssh-file'&&!info.credentialFilePresent)state='missing';
      else account=ap.accountLabel(profile);
    } catch {state='unreadable';}
    // Preserve the established primary status ID; the account-center adapter
    // already maps legacy `gemini` to its native connection `gemini-cli`.
    out.push({id:p.id==='default'?'gemini':ap.connectionId(p.id),kind:'gemini',profileId:p.id,name:'Antigravity CLI',label:p.label,
      site:'google',account,isDefault:p.id===(config.antigravitySubscriptionProfile||'default'),
      ...(p.exit ? { exit: p.exit } : {}),
      ...(p.loginEnv ? { loginEnv: p.loginEnv } : {}),
      // A file's presence is not proof of a valid Google login. The owning CLI
      // confirms it through the selected account's explicit status check.
      state});
  }
  const kimi = readJson(path.join(env.KIMI_CODE_HOME || path.join(home, '.kimi-code'), 'credentials', 'kimi-code.json'));
  out.push({ id: 'kimi', kind: 'kimi', name: 'Kimi Code', site: 'kimi', account: '', state: kimi?.__unreadable ? 'unreadable' : kimi?.refresh_token ? 'authorized' : kimi ? 'expired' : 'missing' });
  return out;
}

// Whether Claude Code has a usable sign-in for this config dir, without reading token values
// out of this module: the Windows-style credentials file, or the macOS Keychain item.
function claudeSignedIn(env = process.env, options = {}) {
  const home = homeOf(env);
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const creds = readJson(path.join(claudeDir, '.credentials.json'))?.claudeAiOauth;
  if (creds && creds.refreshToken) return true;
  return macClaudeKeychainHasCredentials(env, options);
}

module.exports = { cliAuthStatus, claudeSignedIn, claudeKeychainService, claudeKeychainAccount, macClaudeKeychainHasCredentials };
