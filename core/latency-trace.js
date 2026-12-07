'use strict';
// 时延打点（诊断用，2026-12-02）：只有设了 HUB_LATENCY_TRACE=1 才工作，默认 enabled=false、trace() 直接返回，零开销。
// 打开时每个点追加一行 JSON 到 HUB_LATENCY_TRACE_FILE（缺省写 <CLAUDE_HUB_DATA_DIR>/latency-trace.jsonl），
// 字段 t 是 Date.now()（与测试脚本、渲染层同一时钟，便于拼接各段耗时）。由 tests/perf-structured-latency-claude-cdp.js 读取。
const fs = require('fs');
const path = require('path');

const enabled = process.env.HUB_LATENCY_TRACE === '1';
let file = null;
if (enabled) {
  file = process.env.HUB_LATENCY_TRACE_FILE
    || path.join(process.env.CLAUDE_HUB_DATA_DIR || process.cwd(), 'latency-trace.jsonl');
}

function trace(point, fields) {
  if (!enabled) return;
  try { fs.appendFileSync(file, JSON.stringify({ t: Date.now(), p: point, pid: process.pid, ...(fields || {}) }) + '\n'); } catch {}
}

// 终端字节去掉 ANSI 控制序列、压空白，只留可读文字（打点里判断回复字符何时出现）。
function plain(data) {
  return String(data || '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, '').replace(/\s+/g, ' ');
}

module.exports = { enabled, trace, plain };
