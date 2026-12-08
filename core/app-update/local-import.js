'use strict';
// 浏览器下载兜底（2026-11-29，v1.1.2）：自动下载失败时，用户用自己的浏览器下载更新包，Hub 在下载目录里认出它，
// 核对后复制进私有暂存区，再走和网络下载完全相同的后续流程。
//
// 认文件只看内容：大小必须等于已验签清单里的 bytes，再流式算 sha256；文件名不作依据（浏览器会改成 xxx (1).gz）。
// 文件名只用来给界面一句提示（还在下 / 不是本产品 / 文件坏了 / 旧版本），从不据此接受文件。
// 不信任文件自带的任何路径或命令；只认已验签清单里列出的资产；不删除用户的原文件；只扫目录第一层。
const fs = require('fs');
const path = require('path');
const { sha256File, promote } = require('./downloader');
const { compareVersions, parseVersion } = require('./manifest');

const TEMP_SUFFIX = /\.(crdownload|part|tmp|download|partial)$/i;
const MAX_HASH_PER_SCAN = 8;           // 每轮每个目录最多新算几个大小对得上的文件的哈希
const MAX_ENTRIES_PER_DIR = 5000;       // 目录里文件太多时只看前这么多
const MAX_PREFS_BYTES = 20 * 1024 * 1024;
const RECENT_HINT_MS = 10 * 60 * 1000;  // 只对盯目录前后 10 分钟内出现的文件给提示，免得翻出陈年旧文件

const samePathKey = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

// Chrome / Edge：每个 Profile 的 Preferences 里只读 download.default_directory 这一个字段。
function chromiumDownloadDirs(userDataDir) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(userDataDir); } catch (_) { return out; }
  for (const name of names) {
    if (!/^(Default|Profile \d+)$/.test(name)) continue;
    const file = path.join(userDataDir, name, 'Preferences');
    try {
      if (fs.statSync(file).size > MAX_PREFS_BYTES) continue;
      const dir = JSON.parse(fs.readFileSync(file, 'utf8'))?.download?.default_directory;
      if (typeof dir === 'string' && dir.trim()) out.push(dir.trim());
    } catch (_) {}
  }
  return out;
}

// Firefox：prefs.js 里 browser.download.folderList=2（自定义目录）时的 browser.download.dir。
function firefoxDownloadDirs(profilesDir) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(profilesDir); } catch (_) { return out; }
  for (const name of names) {
    const file = path.join(profilesDir, name, 'prefs.js');
    try {
      if (fs.statSync(file).size > MAX_PREFS_BYTES) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!/user_pref\("browser\.download\.folderList",\s*2\);/.test(text)) continue;
      const m = /user_pref\("browser\.download\.dir",\s*("(?:[^"\\]|\\.)*")\);/.exec(text);
      if (m) { const dir = JSON.parse(m[1]); if (dir && typeof dir === 'string') out.push(dir); }
    } catch (_) {}
  }
  return out;
}

function browserDownloadDirs({ localAppData, appData } = {}) {
  const out = [];
  if (localAppData) {
    out.push(...chromiumDownloadDirs(path.join(localAppData, 'Google', 'Chrome', 'User Data')));
    out.push(...chromiumDownloadDirs(path.join(localAppData, 'Microsoft', 'Edge', 'User Data')));
  }
  if (appData) out.push(...firefoxDownloadDirs(path.join(appData, 'Mozilla', 'Firefox', 'Profiles')));
  return out;
}

function rememberedFile(dataDir) { return path.join(dataDir, 'app-update', 'import-dirs.json'); }
function readRemembered(dataDir) {
  try { const list = JSON.parse(fs.readFileSync(rememberedFile(dataDir), 'utf8')); return Array.isArray(list) ? list.filter(x => typeof x === 'string') : []; }
  catch (_) { return []; }
}
// 用户拖入或选过的文件所在目录：记住，下次也在这里找（最多 5 个，最近的在前）。
function rememberDir(dataDir, dir) {
  if (!dir) return;
  const key = samePathKey(dir);
  const list = [dir, ...readRemembered(dataDir).filter(d => samePathKey(d) !== key)].slice(0, 5);
  try { fs.mkdirSync(path.dirname(rememberedFile(dataDir)), { recursive: true }); fs.writeFileSync(rememberedFile(dataDir), JSON.stringify(list, null, 2), 'utf8'); } catch (_) {}
}

// 要盯的目录：系统「下载」、各浏览器设置的下载目录、用户选过的目录；去重，不存在的跳过。
// 测试用 AI_HUB_UPDATE_DOWNLOAD_DIRS（JSON 数组）整体替换，不碰真实的「下载」和浏览器配置。
function candidateDirs({ env = process.env, dataDir, downloadsDir, localAppData = env.LOCALAPPDATA, appData = env.APPDATA } = {}) {
  let list;
  if (env.AI_HUB_UPDATE_DOWNLOAD_DIRS) {
    try { list = JSON.parse(env.AI_HUB_UPDATE_DOWNLOAD_DIRS); } catch (_) { list = []; }
    if (!Array.isArray(list)) list = [];
    list = [...list, ...(dataDir ? readRemembered(dataDir) : [])];
  } else {
    list = [downloadsDir, ...browserDownloadDirs({ localAppData, appData }), ...(dataDir ? readRemembered(dataDir) : [])];
  }
  const seen = new Set(), out = [];
  for (const d of list) {
    if (typeof d !== 'string' || !d.trim()) continue;
    const key = samePathKey(d);
    if (seen.has(key) || !isDir(d)) continue;
    seen.add(key); out.push(path.resolve(d));
  }
  return out;
}

// 文件名拆成「前缀-版本号-尾巴」，去掉浏览器加的「 (1)」和临时后缀。只用于提示。
function parseName(name) {
  const temp = TEMP_SUFFIX.test(name);
  const base = name.replace(TEMP_SUFFIX, '').replace(/\s*\(\d+\)(?=\.[^.]+$|$)/, '');
  const m = /^(.*?)-v?(\d+\.\d+\.\d+)(.*)$/.exec(base);
  return { temp, base, ext: path.extname(base).toLowerCase(), prefix: m ? m[1].toLowerCase() : null, version: m && parseVersion(m[2]) ? m[2] : null, tail: m ? m[3].toLowerCase() : null };
}

// 带缓存的 sha256：同一个文件（路径+大小+修改时间不变）每 5 秒补扫时不重算。
function createHasher({ limit = 256 } = {}) {
  const cache = new Map();
  const keyOf = (file, st) => `${file}|${st.size}|${st.mtimeMs}`;
  const hasher = async (file, st) => {
    const key = keyOf(file, st);
    if (cache.has(key)) { const hit = cache.get(key); cache.delete(key); cache.set(key, hit); return hit; }   // LRU：用到的挪到最后
    const sha = await sha256File(file);
    // 满了只挤掉最久没用到的一条（不整个清空，也不挡新候选）。
    if (cache.size >= limit) cache.delete(cache.keys().next().value);
    cache.set(key, sha);
    return sha;
  };
  // 这个文件是不是已经算过：扫描预算只给真正要新算的文件。
  hasher.has = (file, st) => cache.has(keyOf(file, st));
  return hasher;
}

// 一个文件的结论：{ match } 或 { hint: 'downloading'|'foreign'|'corrupt'|'older' } 或 null（和本次更新无关）。
// accept：[{ asset, kind }]，全部来自已验签清单；version：清单版本。
async function classifyFile(file, st, { accept, version, hasher, explicit = false, platform = process.platform }) {
  const n = parseName(path.basename(file));
  if (n.temp) return { hint: 'downloading' };
  // macOS（darwin）适配：更新清单只分发 Windows 安装包（.exe / .zip），绝不把 Windows 包当本机更新认下。
  // 命中本产品前缀或 Windows 安装包扩展名时给「foreign」，由上层提示改用 DMG 或 scripts/sync-upstream-mac.py。
  if (platform === 'darwin') {
    const ours = accept.map(a => parseName(a.asset.file));
    const looksLikeUpdate = (n.prefix && ours.some(o => o.prefix === n.prefix)) || /\.(exe|zip|msi)$/i.test(n.ext);
    if (looksLikeUpdate) return { hint: 'foreign' };
    return null;
  }
  const sameSize = accept.filter(a => a.asset.bytes === st.size);
  if (sameSize.length) {
    const sha = await hasher(file, st);
    const hit = sameSize.find(a => a.asset.sha256 === sha);
    if (hit) return { match: hit };
  }
  const ours = accept.map(a => parseName(a.asset.file));
  const looksOurs = n.prefix && ours.some(o => o.prefix === n.prefix);
  if (looksOurs && n.version) {
    if (compareVersions(n.version, version) < 0) return { hint: 'older' };
    const sibling = accept.find(a => { const o = parseName(a.asset.file); return o.prefix === n.prefix && o.tail === n.tail && o.version === n.version; });
    if (sibling) return { hint: st.size < sibling.asset.bytes ? 'downloading' : 'corrupt' };
  }
  if (sameSize.length) return { hint: 'corrupt' };
  // 扩展名都对不上的（文档、图片……）只在用户亲手选的时候才说「不是本产品」。
  if (explicit || ours.some(o => o.ext && o.ext === n.ext)) return { hint: 'foreign' };
  return null;
}

const HINT_RANK = { corrupt: 4, downloading: 3, older: 2, foreign: 1 };

// 扫一遍目录第一层。since：只对这个时间之后改动过的文件给提示（盯目录时用）；null 表示只找能用的、不给提示（启动时用）。
// 公平性（v1.1.2 返工）：每轮只给「真正要新算哈希」的文件计预算（算过的走缓存、不占名额）；cursor（Map：目录 → 下一轮起点）
// 记住这一轮停在哪儿，预算用完或目录项超过上限时，下一轮从那里接着看，轮转覆盖全部候选，后面的正确文件不会永远轮不到。
// 跨目录公平（v1.1.2 返工 2）：哈希预算按目录各算各的，第一个目录里再多同大小的坏文件，也挡不住第二个目录。
async function scanDirs({ dirs, accept, version, hasher = createHasher(), since = null, cursor = null, maxHash = MAX_HASH_PER_SCAN, maxEntries = MAX_ENTRIES_PER_DIR }) {
  let best = null;
  const cur = cursor || new Map();
  const cached = (file, st) => (typeof hasher.has === 'function' ? hasher.has(file, st) : false);
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    const n = names.length;
    if (!n) continue;
    const start = (cur.get(dir) || 0) % n;
    const limit = Math.min(n, maxEntries);
    let i = 0, fresh = 0;
    for (; i < limit; i++) {
      const name = names[(start + i) % n];
      const file = path.join(dir, name);
      let st;
      try { st = fs.statSync(file); } catch (_) { continue; }
      if (!st.isFile()) continue;
      const recent = since != null && st.mtimeMs >= since - RECENT_HINT_MS;
      const sizeMatches = accept.some(a => a.asset.bytes === st.size);
      if (!sizeMatches && !recent) continue;
      if (sizeMatches && !TEMP_SUFFIX.test(name) && !cached(file, st)) {
        if (fresh >= maxHash) break;   // 预算用完：这个文件留给下一轮，从它开始
        fresh++;
      }
      let r;
      try { r = await classifyFile(file, st, { accept, version, hasher }); } catch (_) { continue; }
      if (!r) continue;
      if (r.match) { cur.set(dir, (start + i + 1) % n); return { match: { ...r.match, path: file } }; }
      if (!recent) continue;
      if (!best || HINT_RANK[r.hint] > HINT_RANK[best.reason] || (HINT_RANK[r.hint] === HINT_RANK[best.reason] && st.mtimeMs > best.mtimeMs)) best = { path: file, reason: r.hint, mtimeMs: st.mtimeMs };
    }
    cur.set(dir, (start + i) % n);
  }
  return best ? { hint: { path: best.path, reason: best.reason } } : {};
}

// 认出的文件复制到私有暂存区，复制完再核一次 sha256（防止核对后、复制前被换掉），只用这份副本。原文件不动。
async function copyVerified(src, dest, asset) {
  const tmp = dest + '.import';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    await fs.promises.copyFile(src, tmp);
    const st = fs.statSync(tmp);
    if (st.size !== asset.bytes || (await sha256File(tmp)) !== asset.sha256) {
      throw Object.assign(new Error('复制过来的文件和清单对不上（可能在复制时被改动了）'), { code: 'corrupt' });
    }
    await promote(tmp, dest, asset);
    return dest;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
  }
}

// 已验签清单的缓存：Hub 重启后断网，也能认出已下好的文件。加载时重新验签，签名不对就当没有。
function manifestCacheFile(dataDir) { return path.join(dataDir, 'app-update', 'verified-manifest.json'); }
function saveVerifiedManifest(dataDir, raw) {
  try {
    const file = manifestCacheFile(dataDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify({ savedAt: new Date().toISOString(), manifest: raw }), 'utf8');
    fs.renameSync(file + '.tmp', file);
    return true;
  } catch (_) { return false; }
}
function loadVerifiedManifest(dataDir, validate) {
  try {
    const { manifest } = JSON.parse(fs.readFileSync(manifestCacheFile(dataDir), 'utf8'));
    return manifest ? validate(manifest) : null;
  } catch (_) { return null; }
}

// 盯目录：fs.watch（事件只当「可能有变化」的提示）+ 每 5 秒补扫一次；到时间自动停。
function watchDirs({ dirs, onChange, intervalMs = 5000, durationMs = 60 * 60 * 1000, onExpire = () => {} }) {
  const watchers = [];
  let debounce = null, stopped = false;
  const kick = () => { if (stopped) return; clearTimeout(debounce); debounce = setTimeout(() => { if (!stopped) onChange('watch'); }, 300); debounce.unref?.(); };
  for (const dir of dirs) {
    try { const w = fs.watch(dir, { persistent: false }, kick); w.on('error', () => {}); watchers.push(w); } catch (_) {}
  }
  const tick = setInterval(() => { if (!stopped) onChange('interval'); }, intervalMs);
  tick.unref?.();
  const expire = setTimeout(() => { stop(); onExpire(); }, durationMs);
  expire.unref?.();
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(debounce); clearInterval(tick); clearTimeout(expire);
    for (const w of watchers) { try { w.close(); } catch (_) {} }
  }
  return stop;
}

module.exports = { TEMP_SUFFIX, candidateDirs, browserDownloadDirs, chromiumDownloadDirs, firefoxDownloadDirs, rememberDir, readRemembered,
  parseName, createHasher, classifyFile, scanDirs, copyVerified, saveVerifiedManifest, loadVerifiedManifest, manifestCacheFile, watchDirs };
