'use strict';
// 启动中心按 AI 类型记住上次建会话用的那组配置（模型、思考强度、MCP、fast、Codex 速度档、DeepSeek 路线）。
// - 只在会话真正建成后才记；值是否还合法由启动中心按当前模型清单重新校验，不合法就回落默认，不报错。
// - 只存在本机 localStorage，不改 config 里的「默认模型」（那份还给助理等功能用）。
// - 「设为默认」成功后清掉该类型的记录，之后跟着默认走。
const STORAGE_KEY = 'hub.launch.lastTuning.v1';
const TEXT_FIELDS = ['model', 'effort', 'mcpProfile', 'codexSpeedTier', 'deepseekRoute'];
const BOOL_FIELDS = ['fastMode', 'modelTouchedByUser'];

function readAll(storage) {
  try {
    const record = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null');
    return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  } catch { return {}; }
}

function writeAll(storage, record) {
  try {
    if (Object.keys(record).length) storage?.setItem(STORAGE_KEY, JSON.stringify(record));
    else storage?.removeItem(STORAGE_KEY);
  } catch { /* 存不了就下次用默认 */ }
}

// 只留认识的字段、类型对得上的值。
function sanitize(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const key of TEXT_FIELDS) if (typeof value[key] === 'string' && value[key] && value[key].length <= 200) result[key] = value[key];
  for (const key of BOOL_FIELDS) if (typeof value[key] === 'boolean') result[key] = value[key];
  return Object.keys(result).length ? result : null;
}

function remember(storage, kind, tuning) {
  if (!kind) return null;
  const clean = sanitize(tuning);
  const record = readAll(storage);
  if (clean) record[String(kind)] = clean;
  else delete record[String(kind)];
  writeAll(storage, record);
  return clean;
}

function recall(storage, kind) {
  return sanitize(readAll(storage)[String(kind)]);
}

// 全部类型的记录（打开启动中心时一次性读进内存）。
function recallAll(storage) {
  const result = {};
  for (const [kind, value] of Object.entries(readAll(storage))) {
    const clean = sanitize(value);
    if (clean) result[kind] = clean;
  }
  return result;
}

function forget(storage, kind) {
  const record = readAll(storage);
  if (!Object.prototype.hasOwnProperty.call(record, String(kind))) return;
  delete record[String(kind)];
  writeAll(storage, record);
}

module.exports = { STORAGE_KEY, remember, recall, recallAll, forget, sanitize };
