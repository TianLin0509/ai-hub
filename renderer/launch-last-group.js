'use strict';
// 启动中心「AI 群聊」记住上次建群用的配置：成员（AI、模型、思考强度、MCP、fast、速度档、DeepSeek 路线）、
// 只在群真正建成后才记；恢复时成员配置交给群聊面板按当前清单重新校验（AI 不可用换默认、模型不在清单回落默认）。
// 房名是一次性的，不记。
const lastWorkspace = require('./launch-last-workspace');

const STORAGE_KEY = 'hub.launch.lastGroup.v1';
const MAX_MEMBERS = 12;
const SLOT_TEXT = ['kind', 'model', 'effort', 'mcpProfile', 'codexSpeedTier', 'deepseekRoute'];
const SLOT_BOOL = ['fastMode', 'followDefault'];

function cleanSlot(slot) {
  if (!slot || typeof slot !== 'object' || typeof slot.kind !== 'string' || !slot.kind) return null;
  const result = {};
  for (const key of SLOT_TEXT) if (typeof slot[key] === 'string' && slot[key] && slot[key].length <= 200) result[key] = slot[key];
  for (const key of SLOT_BOOL) if (typeof slot[key] === 'boolean') result[key] = slot[key];
  return result;
}

function toRecord({ slots, workspaceMode, workspace, sceneHint, orchestration } = {}) {
  const members = (Array.isArray(slots) ? slots : []).map(cleanSlot).filter(Boolean).slice(0, MAX_MEMBERS);
  return {
    slots: members,
    ...lastWorkspace.toRecord({ mode: workspaceMode, workspace }),
    sceneHint: typeof sceneHint === 'string' ? sceneHint.slice(0, 100) : '',
    orchestration: orchestration === true,
  };
}

function remember(storage, choice) {
  const record = toRecord(choice);
  try { storage?.setItem(STORAGE_KEY, JSON.stringify(record)); } catch { /* 存不了就下次用默认 */ }
  return record;
}

function recall(storage) {
  let raw = null;
  try { raw = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null'); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const slots = (Array.isArray(raw.slots) ? raw.slots : []).map(cleanSlot).filter(Boolean).slice(0, MAX_MEMBERS);
  const workspace = lastWorkspace.fromRecord(raw) || { mode: 'default' };
  return {
    slots,
    workspaceMode: workspace.mode,
    workspace: workspace.workspace || null,
    sceneHint: typeof raw.sceneHint === 'string' ? raw.sceneHint : '',
    orchestration: raw.orchestration === true,
  };
}

function forget(storage) { try { storage?.removeItem(STORAGE_KEY); } catch { /* 无所谓 */ } }

module.exports = { STORAGE_KEY, remember, recall, forget, toRecord };
