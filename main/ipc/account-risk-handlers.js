'use strict';
// 账号页 · 风控标记（2026-10-31）：改动后广播给所有界面，账号标签和启动中心即时更新。
// 2026-11-24 账号状态：account-risk:flag / clear 也收 items 批量；另一个 Hub 实例改了同一份记录时，
// 每 5 秒看一次文件修改时间，变了就把最新记录广播给本实例界面（右侧栏随之隐藏或恢复）。
const fs = require('fs');

function registerAccountRiskIpc(ipcMain, { store, sendToRenderer, penalty = null, relogin = () => ({}), readShares = () => require('../../core/account-shares').readAccountShares(), watchIntervalMs = 5000 }) {
  const wrap = fn => async (_event, payload = {}) => {
    try { return { ok: true, data: await fn(payload) }; }
    catch (error) { return { ok: false, error: error.message }; }
  };
  const changed = snapshot => { sendToRenderer('account-risk:changed', snapshot); return snapshot; };
  ipcMain.handle('account-risk:list', wrap(() => store.snapshot()));
  ipcMain.handle('account-risk:flag', wrap(payload => changed(store.flag(payload))));
  ipcMain.handle('account-risk:clear', wrap(payload => changed(store.clear(payload))));
  // 共享号属性（2026-11-29）：和风控状态分开标记、分开取消。
  ipcMain.handle('account-risk:share', wrap(payload => changed(store.markShare(payload))));
  ipcMain.handle('account-risk:unshare', wrap(payload => changed(store.unmarkShare(payload))));
  // 发行版关掉账号基础设施时没有管家，不去读它的目录。
  ipcMain.handle('account-shares:list', wrap(() => require('../../core/distribution').featureEnabled('accountInfra') ? readShares() : {}));
  // 派活失败降权（2026-11-29）：额度栏悬停显示「近期失败 N 次，当前降 X 级」；右键可清除失败记录（如重新登录后）。
  ipcMain.handle('account-penalty:list', wrap(() => Object.fromEntries((penalty?.list?.() || []).map(v => [v.kind + ':' + v.id, v]))));
  // 登录已过期（2026-11-30）：'claude:id' → 原因（刷新被平台拒绝 / 已退出登录）。只读本地凭据与刷新记录；额度栏据此收进「需重新登录」分组，授权成功后自动消失。
  ipcMain.handle('account-relogin:list', wrap(() => relogin() || {}));
  ipcMain.handle('account-penalty:clear', wrap(({ kind, profileId } = {}) => { if (!penalty || !kind || !profileId) throw Error('缺少账号'); penalty.clear(kind, profileId); return true; }));
  if (!watchIntervalMs || !store.file) return null;
  const onChange = (current, previous) => {
    if (current.mtimeMs === previous.mtimeMs) return;
    try { changed(store.snapshot()); } catch (error) { console.warn('[account-risk] 账号状态记录读取失败：' + error.message); }
  };
  try { fs.watchFile(store.file, { interval: watchIntervalMs, persistent: false }, onChange); }
  catch (error) { console.warn('[account-risk] 无法监视账号状态记录：' + error.message); return null; }
  return { stop: () => fs.unwatchFile(store.file, onChange) };
}

module.exports = { registerAccountRiskIpc };
