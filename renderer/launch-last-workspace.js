'use strict';
// 启动中心记住上次用的工作目录方式（默认目录 / 临时目录 / 已有路径）。
// 只在真的建成会话后才记；已有路径不在了由调用方退回默认工作目录，不打扰用户。
const STORAGE_KEY = 'hub.launch.lastWorkspace.v1';

function cleanWorkspace(workspace) {
  if (!workspace || typeof workspace.path !== 'string' || !workspace.path) return null;
  const result = { path: workspace.path };
  for (const key of ['name', 'label', 'tier']) if (typeof workspace[key] === 'string' && workspace[key]) result[key] = workspace[key];
  return result;
}

// 把「方式 + 目录」规整成可存的记录；不认识的方式按默认目录。
function toRecord({ mode, workspace } = {}) {
  const existing = mode === 'existing' ? cleanWorkspace(workspace) : null;
  if (existing) return { mode: 'existing', workspace: existing };
  return mode === 'scratch' ? { mode: 'scratch' } : { mode: 'default' };
}

function fromRecord(record) {
  if (record?.mode === 'existing') {
    const workspace = cleanWorkspace(record.workspace);
    return workspace ? { mode: 'existing', workspace } : null;
  }
  if (record?.mode === 'scratch') return { mode: 'scratch' };
  if (record?.mode === 'default') return { mode: 'default' };
  return null;
}

function remember(storage, choice) {
  const record = toRecord(choice);
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(record)); } catch { /* 存不了就下次重选 */ }
  return record;
}

function recall(storage) {
  try { return fromRecord(JSON.parse(storage?.getItem(STORAGE_KEY) || 'null')); } catch { return null; }
}

function forget(storage) { try { storage?.removeItem(STORAGE_KEY); } catch { /* 无所谓 */ } }

module.exports = { STORAGE_KEY, remember, recall, forget, toRecord, fromRecord };
