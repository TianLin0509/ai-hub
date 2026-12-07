'use strict';
// 后台视图录制保留期（2026-12-03 轻量化）。
// 每个结构化会话一份 SQLite（claude-backstage/、codex-backstage/），只有在跑会话的「后台」视图会读
// （main/ipc/codex-backstage-handlers.js 经原生会话 readBackstage）。会话关掉后库不再写入，
// 重新打开时较早内容由 seedHistory 从会话记录补回，所以超过保留期没写过的库可以删掉。
// 判据：库本体与 -wal/-shm 最晚修改时间早于 keepDays 天，且不在本进程正打开的库名单里。
// 清理放在 worker 线程里跑，不阻塞主线程。
const fs = require('node:fs');
const path = require('node:path');

const DIRS = ['claude-backstage', 'codex-backstage'];
const KEEP_DAYS = 7;
const SUFFIXES = ['', '-wal', '-shm', '-journal'];

function sweepBackstage({ dataDir, keepDays = KEEP_DAYS, openFiles = [], dryRun = false, now = Date.now() } = {}) {
  const cutoff = now - keepDays * 86400000;
  const open = new Set([...openFiles].map(file => path.resolve(file).toLowerCase()));
  const report = { dryRun, keepDays, scanned: 0, kept: 0, skippedOpen: 0, deleted: 0, deletedBytes: 0, keptBytes: 0, errors: [] };
  for (const dir of DIRS) {
    const root = path.join(dataDir, dir);
    let names;
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.sqlite')) continue;
      const base = path.join(root, name);
      report.scanned++;
      let newest = 0, bytes = 0; const present = [];
      for (const suffix of SUFFIXES) {
        try { const st = fs.statSync(base + suffix); newest = Math.max(newest, st.mtimeMs); bytes += st.size; present.push(base + suffix); } catch {}
      }
      if (open.has(path.resolve(base).toLowerCase())) { report.skippedOpen++; report.kept++; report.keptBytes += bytes; continue; }
      if (newest >= cutoff) { report.kept++; report.keptBytes += bytes; continue; }
      if (dryRun) { report.deleted++; report.deletedBytes += bytes; continue; }
      // 本体先删：删不掉（别的进程还开着）就整组保留，不留下没有本体的 WAL。
      try { fs.unlinkSync(base); }
      catch (error) { report.kept++; report.keptBytes += bytes; if (error.code !== 'ENOENT') report.errors.push(`${name}: ${error.code || error.message}`); continue; }
      for (const file of present) if (file !== base) try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') report.errors.push(`${path.basename(file)}: ${error.code || error.message}`); }
      report.deleted++; report.deletedBytes += bytes;
    }
  }
  return report;
}

function sweepInWorker(options) {
  const { Worker } = require('node:worker_threads');
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { ...options, __backstageSweep: true, openFiles: [...(options.openFiles || [])] } });
    worker.once('message', message => message?.error ? reject(new Error(message.error)) : resolve(message));
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error(`录制清理线程退出码 ${code}`)); });
  });
}

// 启动后 delayMs 跑一次，之后每天一次。logger 收结果；返回 stop()。
function scheduleBackstageRetention({ dataDir, openFiles, logger = console, delayMs = 3 * 60 * 1000, everyMs = 86400000, keepDays = KEEP_DAYS } = {}) {
  let running = false;
  const run = async () => {
    if (running) return; running = true;
    try {
      const report = await sweepInWorker({ dataDir, keepDays, openFiles: openFiles() });
      if (report.deleted || report.errors.length) logger.log?.('[backstage-retention]', JSON.stringify(report));
    } catch (error) { logger.warn?.('[backstage-retention] ' + error.message); }
    finally { running = false; }
  };
  const first = setTimeout(run, delayMs); first.unref?.();
  const timer = setInterval(run, everyMs); timer.unref?.();
  return { run, stop() { clearTimeout(first); clearInterval(timer); } };
}

module.exports = { sweepBackstage, sweepInWorker, scheduleBackstageRetention, KEEP_DAYS, DIRS };

if (!require('node:worker_threads').isMainThread && require('node:worker_threads').workerData?.__backstageSweep) {
  const { parentPort, workerData } = require('node:worker_threads');
  try { parentPort.postMessage(sweepBackstage(workerData)); }
  catch (error) { parentPort.postMessage({ error: error.message }); }
}
