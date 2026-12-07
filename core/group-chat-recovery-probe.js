'use strict';
// 开机群聊恢复的预筛（2026-12-03 主进程卡顿）。
//
// 开机 2 秒后会对所有群聊做一次「重启前没收完的发言」恢复。原来为此把每个群聊的状态文件都在主线程上
// 同步读进来、整份解析，并常驻在编排器缓存里：生产 231 个群聊、状态合计 181MB，主线程卡 3.4 秒，
// 常驻内存多出约 215MB，而真正有东西要恢复的通常只有零星几个。
//
// 这里在后台线程里逐个解析状态文件，只回答「哪些群聊有东西要恢复」，主线程只加载这些。
// 判据是 dispatcher.recoverPendingAttempts 会动手的全部情形的超集（宁可多加载，不漏恢复）：
//   1. 有没结束的发言（加载时会被标成待恢复）；
//   2. 整轮（activeRun）没结束；
//   3. 有被重启打断过的发言（recoveryReason=hub_restart），且那一轮还没收尾成 turn。
// 状态文件读不了或解析失败也算「要加载」，交给原来的加载逻辑照旧报错。后台线程本身出错时返回 null，调用方退回全量。

function needsRecovery(raw, isTerminal) {
  if (!raw || typeof raw !== 'object') return true;
  const attempts = raw.attempts && typeof raw.attempts === 'object' ? Object.values(raw.attempts) : [];
  if (attempts.some(a => a && !isTerminal(a.status))) return true;
  if (raw.activeRun && typeof raw.activeRun === 'object' && !isTerminal(raw.activeRun.status)) return true;
  const finalized = new Set((Array.isArray(raw.turns) ? raw.turns : []).map(t => t && t.runId).filter(Boolean));
  return attempts.some(a => a && a.recoveryReason === 'hub_restart' && a.runId && Number(a.turnNum) && !finalized.has(a.runId));
}

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
// 不 require 应用自己的文件（打包后在 asar 里）：判据函数和已结束状态表都由主线程传进来。
const terminal = new Set(workerData.terminal);
const isTerminalAttemptStatus = status => terminal.has(String(status || ''));
const needsRecovery = eval('(' + workerData.needsRecovery + ')');
const need = [];
for (const { id, file } of workerData.items) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error && error.code === 'ENOENT') continue; need.push(id); continue; }
  let raw;
  try { raw = JSON.parse(text); } catch { need.push(id); continue; }
  text = null;
  if (!raw || raw.meetingId !== id || needsRecovery(raw, isTerminalAttemptStatus)) need.push(id);
}
parentPort.postMessage(need);
`;

// items: [{ id, file }]。返回 Promise<Set<id>|null>；null 表示预筛不可用，调用方按原来全量处理。
function meetingsNeedingRecovery(items, { timeoutMs = 120_000 } = {}) {
  if (!items.length) return Promise.resolve(new Set());
  return new Promise(resolve => {
    let worker, done = false, timer = null;
    const finish = value => { if (done) return; done = true; clearTimeout(timer); try { worker?.terminate(); } catch {} resolve(value); };
    try {
      const { Worker } = require('node:worker_threads');
      worker = new Worker(WORKER_SOURCE, { eval: true, workerData: {
        items, needsRecovery: needsRecovery.toString(),
        terminal: [...require('./groupchat-attempt-protocol').TERMINAL_ATTEMPT_STATES] } });
    } catch { finish(null); return; }
    timer = setTimeout(() => finish(null), timeoutMs); timer.unref?.();
    worker.once('message', need => finish(new Set(Array.isArray(need) ? need : [])));
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
  });
}

module.exports = { meetingsNeedingRecovery, needsRecovery };
