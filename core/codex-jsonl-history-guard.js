'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { MARKER } = require('./codex-account-runtime');

const normalized = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const same = (a, b) => normalized(a) === normalized(b);
function within(root, candidate) {
  const relative = path.relative(normalized(root), normalized(candidate));
  return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function unknown() {
  return Object.assign(new Error('Codex 历史账号归属无法核对，暂不使用历史文件推算账号额度'), { code: 'CODEX_JSONL_HISTORY_UNKNOWN' });
}
// Rollout token_count events have no reliable account identity. Once a managed
// runtime has resumed an original home's history, that home's JSONL quota
// fallback cannot safely be labelled as its canonical account. Markers outlive
// open sessions, so closed/suspended sessions must remain covered as well.
// No cache here: callers must check before returning any older JSONL cache.
function runtimeRoot({ dataDir, sessionsRoot } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)
      || typeof sessionsRoot !== 'string' || !path.isAbsolute(sessionsRoot)) throw unknown();
  return path.join(dataDir, 'codex-account-runtime');
}
function checkRootInfo(rootInfo) { if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw unknown(); }
// Fresh preparations are atomically published under their session id. A
// leftover staging directory has never been a launched managed runtime.
function runtimeEntry(entry) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(entry.name)) return false;
  if (entry.isSymbolicLink()) throw unknown();
  return entry.isDirectory();
}
function markerMatches(root, entry, info, text, sessionsRoot) {
  if (!info.isFile() || info.isSymbolicLink()) throw unknown();
  let marker;
  try { marker = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw unknown(); }
  const home = path.join(root, entry.name);
  if (!marker || marker.version !== 1 || marker.sessionId !== entry.name
      || typeof marker.home !== 'string' || !path.isAbsolute(marker.home) || !same(marker.home, home)
      || typeof marker.historyHome !== 'string' || !path.isAbsolute(marker.historyHome)
      || !Number.isSafeInteger(marker.generation) || marker.generation < 1
      || typeof marker.profile !== 'string' || !marker.profile
      || typeof marker.contextProfile !== 'string' || !marker.contextProfile) throw unknown();
  return !within(root, marker.historyHome) && same(path.join(marker.historyHome, 'sessions'), sessionsRoot);
}
function isManagedCodexHistoryRoot(options = {}) {
  const root = runtimeRoot(options), { sessionsRoot } = options;
  // New runtime-owned histories are not canonical account history roots.
  if (within(root, sessionsRoot)) return false;
  let rootInfo;
  try { rootInfo = fs.lstatSync(root); }
  catch (error) { if (error.code === 'ENOENT') return false; throw unknown(); }
  checkRootInfo(rootInfo);
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { throw unknown(); }
  for (const entry of entries) {
    if (!runtimeEntry(entry)) continue;
    const markerFile = path.join(root, entry.name, MARKER);
    let info, text;
    try { info = fs.lstatSync(markerFile); text = info.isFile() && !info.isSymbolicLink() ? fs.readFileSync(markerFile, 'utf8') : ''; }
    catch { throw unknown(); }
    if (markerMatches(root, entry, info, text, sessionsRoot)) return true;
  }
  return false;
}
// 同一核对的异步版（2026-12-03 主进程卡顿）：运行目录有几百个，逐个同步读标记文件在电脑忙或冷盘时让主进程卡
// 0.3–2.7 秒（生产 08:54 现场）。这里改走 fs.promises，读盘在 libuv 线程池里做，主线程不等。
// 结论与同步版相同：任一标记无效 → 抛「无法核对」；否则任一指向这个历史目录 → true；都不是 → false。
// 同步版遇到无效标记和遇到匹配谁先到谁说了算，调用方对「抛错」和「true」的处理一样（都不用这份历史），所以等价。
async function isManagedCodexHistoryRootAsync(options = {}, { concurrency = 32 } = {}) {
  const root = runtimeRoot(options), { sessionsRoot } = options;
  if (within(root, sessionsRoot)) return false;
  let rootInfo;
  try { rootInfo = await fs.promises.lstat(root); }
  catch (error) { if (error.code === 'ENOENT') return false; throw unknown(); }
  checkRootInfo(rootInfo);
  let entries;
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); }
  catch { throw unknown(); }
  const homes = entries.filter(runtimeEntry);
  let next = 0, matched = false, failed = false;
  const worker = async () => {
    while (!failed && next < homes.length) {
      const entry = homes[next++], markerFile = path.join(root, entry.name, MARKER);
      let info, text;
      try { info = await fs.promises.lstat(markerFile); text = info.isFile() && !info.isSymbolicLink() ? await fs.promises.readFile(markerFile, 'utf8') : ''; }
      catch { failed = true; throw unknown(); }
      try { if (markerMatches(root, entry, info, text, sessionsRoot)) matched = true; } catch (error) { failed = true; throw error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, homes.length) }, worker));
  return matched;
}

function filterManagedCodexHistoryCache(cache, options) {
  if (!cache?.codex || cache.codex.source === 'app-server') return cache;
  let mixed = true;
  try { mixed = isManagedCodexHistoryRoot(options); } catch { /* Unknown provenance remains unavailable. */ }
  if (!mixed) return cache;
  const safe = {...cache};
  delete safe.codex;
  return safe;
}

module.exports = { isManagedCodexHistoryRoot, isManagedCodexHistoryRootAsync, filterManagedCodexHistoryCache };
