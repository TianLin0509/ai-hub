const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

const ABS_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[^\\/:*?"<>|\r\n\s]+\\|~[\\/])(?:[^\\/:*?"<>|\r\n\s]+[\\/])*[^\\/:*?"<>|\r\n\s]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/g;
// macOS / Linux 的 POSIX 绝对路径（/Users/me/a.md）。Windows 不启用，避免把
// 网页根路径或命令参数当成文件；至少要求两级目录，并排除空白、引号、括号和中文标点。
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9._\-/])\/(?!\/)[^\s"'`<>|()[\]{},;:*?\r\n：，。！？；、）】》]+(?:\/[^\s"'`<>|()[\]{},;:*?\r\n：，。！？；、）】》]+)+(?:\/)?/g;
// Codex 偶尔会把 Windows 路径写成 C:\\Users\\...、C:Users\...，或输出
// 含空格的绝对路径。原 ABS_PATH_RE 对这些都会漏掉。这个补充表达式只负责
// Windows drive 路径；匹配范围仍以“文件扩展名”收口，避免把整段普通句子吞掉。
const WINDOWS_FILE_PATH_RE = /(?<![A-Za-z0-9])(?:[\\/]?[A-Za-z]:(?:[\\/]+|(?=[^\\/\s'"`<>|]+[\\/])))(?:[^\\/:*?"<>|'`\r\n]+[\\/]+)*[^\\/:*?"<>|'`\r\n]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/g;
const WINDOWS_PATH_TOKEN_RE = /(?<![A-Za-z0-9])(?:[\\/]?[A-Za-z]:(?:[\\/]+|(?=[^\\/\s'"`<>|]+[\\/])))(?:[^\\/:*?"<>|'`\s()[\],;!]+[\\/]+)*[^\\/:*?"<>|'`\s()[\],;!]+[\\/]?/g;
// Full-width colon is a frequent Chinese prose separator ("路径：docs/a.md"),
// not part of the relative path. Excluding it prevents the regex from greedily
// starting at the label and resolving a nonexistent "路径：docs/..." token.
const REL_PATH_RE = /(?<![^:*?"<>|\r\n\s：])(?:\.{1,2}[\\/])?(?:[^\\/:*?"<>|\r\n\s：]+[\\/])+[^\\/:*?"<>|\r\n\s：]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/g;
const ABS_DIR_RE = /(?:[A-Za-z]:[\\/]|\\\\[^\\/:*?"<>|\r\n\s]+\\|~[\\/])(?:[^\\/:*?"<>|\r\n]+[\\/])+[^\\/:*?"<>|\r\n]+[\\/]?/g;
const REL_DIR_RE = /(?<![^:*?"<>|\r\n：])(?:\.{1,2}[\\/])?(?:[^\\/:*?"<>|\r\n：]+[\\/]){1,}[^\\/:*?"<>|\r\n：]+[\\/]?/g;
const REL_BARE_RE = /(?<![^\\/:*?"<>|\r\n\s])[^\\/:*?"<>|\r\n\s]+\.[A-Za-z0-9]{1,8}(?![\w.-])|(?<![^\\/:*?"<>|\r\n\s])[^\\/:*?"<>|\r\n\s.]{2,}(?![\w.-])/g;
// 仅排除中文句子常用全角标点与全角空格，保留全角字母数字（\uff10-\uff19/\uff21-\uff3a/\uff41-\uff5a）及 file:// 文件名内合法字符。
const URL_RE = /\bhttps?:\/\/[\w\-.~]+(?::\d+)?(?:[\/?#][^\s<>"'`\\\u3000-\u3002\u3008-\u3011\u3014-\u301f\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f]*)?/g;
const FILE_URL_RE = /\bfile:\/\/(?:(?!https?:\/\/|file:\/\/)[^\s<>"'`\u3000])+/gi;
const PREVIEW_PATH_RE = /\.(?:html?|md|markdown|png|jpe?g|gif|webp|bmp|svg|pdf|csv|tsv|json|jsonl|js|ts|jsx|tsx|mjs|cjs|py|go|rs|java|c|cpp|h|hpp|cs|txt|log|ya?ml|toml|ini|cfg|conf|sh|bat|ps1|xml|sql|r|rb|php|swift|kt|lua|zig|asm|css|scss|less)$/i;
const HUB_IMG_PATH_RE = /(?:[A-Za-z]:)?[\\/][^\s]*[\\/]\.ai-hub-community[\\/]images[\\/][^\s]+?\.(?:png|jpe?g|gif|webp|bmp)/gi;
// 文件名里允许空格和中文，Windows 路径的匹配是贪心的：「…设计-claude1.html（v1.1，开着…」会把「v1.1」里的 .1
// 收口规则：整串在磁盘上存在就保留；否则从长到短找第一个存在的「到某个常见扩展名为止」；都不存在时，
// 在第一个后面紧跟中文、全角标点或空白的常见扩展名处收口。网络路径不在这里同步查磁盘（会卡界面）。
const KNOWN_EXT_SOURCE = PREVIEW_PATH_RE.source.slice(PREVIEW_PATH_RE.source.indexOf('(?:') + 3, PREVIEW_PATH_RE.source.lastIndexOf(')'))
  + '|zip|7z|rar|gz|tar|docx?|pptx?|xlsx?|exe|msi|mp4|mov|mp3|wav|ipynb|mat|npy|npz|h5|pkl|pt|onnx|db|sqlite|epub';
const KNOWN_EXT_END_RE = new RegExp(`\\.(?:${KNOWN_EXT_SOURCE})(?![A-Za-z0-9_-])`, 'gi');

const REL_PATH_CACHE = new Map();
const REL_PATH_CACHE_MAX = 2048;
const REL_PATH_CACHE_TTL_MS = 10000;

// 相对路径先看「工作目录里有没有这个名字」：一次列目录换掉逐词查盘。
// 相对路径规则会把正文里每个词（中文整句也算一个词）当成可能的文件名，原先每个都同步查一次磁盘，
// 现在：首段名字不在目录清单里就直接判「不是路径」，不碰磁盘；只有首段存在的才继续确认。
const DIR_LIST_CACHE = new Map(); // dir key -> { names: Map<name key, isDir>, at }
const DIR_LIST_CACHE_MAX = 64;
const DIR_LIST_TTL_MS = 10000;
const NAME_KEY = process.platform === 'win32' || process.platform === 'darwin'
  ? s => String(s).toLowerCase() : s => String(s);

// 本次识别用到的各层缓存里最早的写入时间；结果缓存据此过期，几层缓存叠加也不超过 10 秒。
let _depOldest = Infinity;
function _touchDep(at) { if (at < _depOldest) _depOldest = at; }

function _dirEntries(dir, opts) {
  const key = NAME_KEY(dir);
  const now = Date.now();
  const hit = DIR_LIST_CACHE.get(key);
  if (hit && now - hit.at < DIR_LIST_TTL_MS) { _touchDep(hit.at); return hit.names; }
  if (!_spendStat(opts)) return null;
  let names = new Map();
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      names.set(NAME_KEY(d.name), d.isDirectory() ? true : (d.isSymbolicLink() ? null : false));
    }
  } catch {
    names = null; // 列不出来（无权限、不存在、太长）就不知道，交给逐个实查，不当成空目录
  }
  DIR_LIST_CACHE.delete(key);
  DIR_LIST_CACHE.set(key, { names, at: now });
  if (DIR_LIST_CACHE.size > DIR_LIST_CACHE_MAX) DIR_LIST_CACHE.delete(DIR_LIST_CACHE.keys().next().value);
  return names;
}

// 相对路径的首段（"./a/b.md" → "a"）；以 .. 开头或没有首段时返回 null，交给原逻辑。
function _relFirstSegment(relPath) {
  const parts = String(relPath).replace(/^\.[\\/]+/, '').split(/[\\/]+/).filter(Boolean);
  // 中间出现 . 或 ..（如 ghost/../x）时首段不代表真实位置，交给原逻辑实查。
  if (!parts.length || parts.some(x => x === '..' || x === '.')) return null;
  return { first: parts[0], single: parts.length === 1 };
}

// 本地绝对路径的 stat 结果短期缓存：群聊面板整面重画时，同一批目录路径不再每次重查。
const LOCAL_STAT_CACHE = new Map(); // lower path -> { st, at }
const LOCAL_STAT_CACHE_MAX = 1024;
const LOCAL_STAT_TTL_MS = 10000;

function _cleanPathCandidate(raw) {
  let s = String(raw || '').replace(/[\r\n]+/g, '').trim();
  s = s.replace(/^[`'"\u201c\u201d\u2018\u2019(<\[（《【「『]+/, '');
  s = s.replace(/[`'"\u201c\u201d\u2018\u2019)>.,;:!\]，。；：！？）》】」』、]+$/, '');
  return s;
}

function _expandHomePath(filePath) {
  if (/^~[\\/]/.test(filePath)) {
    try { return path.join(os.homedir(), filePath.slice(2)); } catch {}
  }
  return filePath;
}

function _decodePathCandidate(value) {
  const raw = String(value || '');
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

// 修正 AI 常见的“看起来像 Windows 绝对路径、但分隔符写错”情形。
// 只在 drive/UNC 形态上动刀；普通相对路径保持原样，避免改变用户真实语义。
function _repairLocalPathCandidate(raw) {
  let s = _cleanPathCandidate(_decodePathCandidate(raw));
  if (!s) return s;

  // Markdown/file URL 有时会留下 /C:/... 形态。
  s = s.replace(/^[\\/](?=[A-Za-z]:[\\/])/, '');

  if (/^[A-Za-z]:/.test(s)) {
    // C:Users\me\a.md 在 Hub 的使用语境里几乎总是漏了根分隔符，而不是
    // 有意使用 Windows 的 drive-relative 语义。仅当后文仍有分隔符时修正。
    if (/^[A-Za-z]:[^\\/]/.test(s) && /[\\/]/.test(s.slice(2))) {
      s = s.slice(0, 2) + '\\' + s.slice(2);
    }
    s = s.slice(0, 2) + s.slice(2).replace(/[\\/]+/g, '\\');
    try { return path.win32.normalize(s); } catch { return s; }
  }

  if (/^[\\/]{2,}/.test(s)) {
    const rest = s.replace(/^[\\/]+/, '').replace(/[\\/]+/g, '\\');
    try { return path.win32.normalize('\\\\' + rest); } catch { return '\\\\' + rest; }
  }
  return s;
}

function _isAbsLocalPath(filePath) {
  return /^[A-Za-z]:[\\/]/.test(filePath)
    || /^\\\\[^\\/:*?"<>|\r\n\s]+\\/.test(filePath)
    || /^~[\\/]/.test(filePath)
    // POSIX 绝对路径只在非 Windows 上算本地路径；"/" 开头在 Windows 上通常是
    // 命令参数或网页根路径，不能当文件打开。
    || (process.platform !== 'win32' && /^\/(?!\/)/.test(filePath));
}

// Network (UNC) paths are never stat'ed synchronously here: this module runs on
// the renderer's main thread while cards render, and an unreachable share made
// fs.statSync wait for the SMB timeout. 2026-10-09 live Hub: one card mentioning
// on libuv's thread pool instead, cached, and listeners re-run link wrapping
// when a path turns out to exist. One probe per share at a time, and a share
// that timed out is skipped for a minute instead of being re-probed per path.
const NETWORK_TTL_MS = 60000;
const NETWORK_CACHE_MAX = 500;
const networkStats = new Map();   // lower-cased path -> { st, at }
const networkShares = new Map();  // \\host\share -> { down, at }
const networkPending = new Map(); // lower-cased path -> Promise
const networkShareGate = new Map(); // \\host\share -> Promise (first probe)
const networkListeners = new Set();

function _isNetworkPath(filePath) {
  const s = String(filePath || '');
  return /^\\\\[^\\/]/.test(s) || /^\/\/[^/]/.test(s);
}

function _networkShareKey(filePath) {
  const m = String(filePath || '').replace(/\//g, '\\').match(/^\\\\([^\\]+)(?:\\([^\\]*))?/);
  return m ? ('\\\\' + m[1] + '\\' + (m[2] || '')).toLowerCase() : '';
}

function _rememberNetworkStat(key, st) {
  networkStats.delete(key);
  networkStats.set(key, { st, at: Date.now() });
  while (networkStats.size > NETWORK_CACHE_MAX) networkStats.delete(networkStats.keys().next().value);
}

function _statNetworkAsync(filePath) {
  const key = String(filePath).toLowerCase();
  const cached = networkStats.get(key);
  if (cached && Date.now() - cached.at < NETWORK_TTL_MS) return Promise.resolve(cached.st);
  if (networkPending.has(key)) return networkPending.get(key);
  const share = _networkShareKey(filePath);
  const state = networkShares.get(share);
  if (state && state.down && Date.now() - state.at < NETWORK_TTL_MS) return Promise.resolve(null);
  const gate = networkShareGate.get(share);
  const run = () => fs.promises.stat(filePath).then(
    st => { networkShares.set(share, { down: false, at: Date.now() }); return st; },
    error => {
      // A missing entry on a reachable share is not an outage.
      if (!['ENOENT', 'ENOTDIR'].includes(error && error.code)) networkShares.set(share, { down: true, at: Date.now() });
      else networkShares.set(share, { down: false, at: Date.now() });
      return null;
    });
  // While the share's first probe is in flight, wait for its verdict rather
  // than queueing more SMB timeouts on the thread pool.
  const promise = (gate ? gate.then(() => {
    const verdict = networkShares.get(share);
    return verdict && verdict.down ? null : run();
  }) : run()).then(st => {
    networkPending.delete(key);
    _rememberNetworkStat(key, st);
    if (st) for (const listener of networkListeners) { try { listener(filePath); } catch {} }
    return st;
  });
  if (!gate) {
    networkShareGate.set(share, promise);
    promise.finally(() => { if (networkShareGate.get(share) === promise) networkShareGate.delete(share); });
  }
  networkPending.set(key, promise);
  return promise;
}

// Called when a network path that was unknown at render time turns out to exist.
function onNetworkPathResolved(listener) {
  networkListeners.add(listener);
  return () => networkListeners.delete(listener);
}

// 调用方可传 opts.statBudget = { remaining: N }：这一次解析最多做 N 次同步本地磁盘查询，用完后其余候选
// 直接跳过（当作查不到，且不写缓存）。终端链接识别每次悬停都会调用，在杀软较重的电脑上每次查询可能很慢
// （2026-10-19）；卡片等其他调用方不传，行为不变。
function _spendStat(opts) {
  const budget = opts && opts.statBudget;
  if (!budget) return true;
  if (!(budget.remaining > 0)) { budget.skipped = (budget.skipped || 0) + 1; return false; }
  budget.remaining -= 1;
  return true;
}

function _statPathQuiet(filePath, opts = {}) {
  if (_isNetworkPath(filePath)) {
    const cached = networkStats.get(String(filePath).toLowerCase());
    if (cached && Date.now() - cached.at < NETWORK_TTL_MS) return cached.st;
    _statNetworkAsync(filePath);
    if (typeof opts.onNetworkPending === 'function') opts.onNetworkPending(filePath);
    return null;
  }
  const key = NAME_KEY(filePath);
  const now = Date.now();
  const hit = LOCAL_STAT_CACHE.get(key);
  if (hit && now - hit.at < LOCAL_STAT_TTL_MS) { _touchDep(hit.at); return hit.st; }
  if (!_spendStat(opts)) return null;
  let st = null;
  try { st = fs.statSync(filePath); } catch {}
  LOCAL_STAT_CACHE.delete(key);
  LOCAL_STAT_CACHE.set(key, { st, at: now });
  if (LOCAL_STAT_CACHE.size > LOCAL_STAT_CACHE_MAX) LOCAL_STAT_CACHE.delete(LOCAL_STAT_CACHE.keys().next().value);
  return st;
}

function _existsQuiet(filePath, opts = {}) {
  if (_isNetworkPath(filePath)) return !!_statPathQuiet(filePath, opts);
  if (!_spendStat(opts)) return false;
  return fs.existsSync(filePath);
}

async function _isDirectoryPathAsync(filePath) {
  if (_isNetworkPath(filePath)) {
    const st = await _statNetworkAsync(filePath);
    return !!(st && st.isDirectory());
  }
  return _isDirectoryPath(filePath);
}

function _normalizeLocalPathForOpen(openPath, cwd, requireExistsForRel = true) {
  let p = _repairLocalPathCandidate(openPath);
  if (!p) return null;
  p = _expandHomePath(p);
  if (_isAbsLocalPath(p)) return p;
  if (!cwd) return null;
  let abs = null;
  try { abs = path.resolve(cwd, p); } catch { return null; }
  if (requireExistsForRel && !_existsQuiet(abs)) return null;
  return abs;
}

// 行号锚点 #L12 / #L12-L34 / #L12-34（Antigravity 等 CLI 的 file:// 链接常带，P1-6）：从 href 上摘下来，
// 交给文件打开器跳行；路径本身照旧解析。
const LINE_ANCHOR_RE = /#L(\d+)(?:-L?(\d+))?$/;
function _splitLineAnchor(value) {
  const m = LINE_ANCHOR_RE.exec(value);
  if (!m) return { path: value, lines: null };
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : 0;
  return { path: value.slice(0, m.index), lines: line > 0 ? { line, ...(endLine >= line ? { endLine } : {}) } : null };
}

function classifyLocalPathHref(href, cwd = null) {
  const rawClean = _cleanPathCandidate(href);
  if (!rawClean) return null;
  if (/^(?:https?:|mailto:|data:|javascript:|#)/i.test(rawClean)) return null;

  if (/^file:/i.test(rawClean)) {
    try {
      // 对 file:// URL 先在未 URL 解码前拆行号：百分号编码的 %23L12 是文件名本身而非片段（复审 P2）。
      const split = _splitLineAnchor(rawClean);
      const lines = split.lines || {};
      const decodedPath = _cleanPathCandidate(_decodePathCandidate(split.path));
      if (!decodedPath) return null;
      // 合法的尾部行号已摘掉；剩下的「#」是文件名的一部分（如 a#L5b.js），先转义回 %23，
      // 否则 URL 解析会把它当片段截掉，打开成 C:\x\a。
      const openPath = _repairLocalPathCandidate(fileURLToPath(split.path.replace(/#/g, '%23')));
      return openPath ? { displayPath: decodedPath, openPath, ...lines } : null;
    } catch {
      return null;
    }
  }

  const decoded = _cleanPathCandidate(_decodePathCandidate(rawClean));
  if (!decoded) return null;
  // 普通本地路径：如果整段（含 #L12）本身就是磁盘上真实存在的文件，不拆行号（复审 P2）。
  const unsplitRepaired = _repairLocalPathCandidate(decoded);
  const split = (_isAbsLocalPath(unsplitRepaired) && _existsQuiet(unsplitRepaired))
    ? { path: decoded, lines: null }
    : _splitLineAnchor(decoded);
  const lines = split.lines || {};
  const displayPath = _cleanPathCandidate(split.path);
  if (!displayPath) return null;

  const repaired = _repairLocalPathCandidate(displayPath);
  if (_isAbsLocalPath(repaired)) {
    return { displayPath, openPath: repaired, ...lines };
  }

  // Markdown 的相对 href 没有 URL scheme。仅把明确的本地路径形态升级，
  // 普通网页相对链接/锚点继续保留 marked 的默认行为。
  const looksRelative = /^\.{1,2}[\\/]/.test(displayPath)
    || /[\\/]/.test(displayPath)
    || PREVIEW_PATH_RE.test(displayPath);
  if (!looksRelative || /^[\\/]/.test(displayPath)) return null;
  const openPath = cwd
    ? _normalizeLocalPathForOpen(displayPath, cwd, false)
    : displayPath;
  return openPath ? { displayPath, openPath, ...lines } : null;
}

// Markdown 本地链接显示什么字（P1-6）：链接文字本身就是文件名 / 路径片段（如 [file.js](file:///C:/.../file.js#L12-L34)）
// 时保留原文，不再覆写成一长串绝对路径；描述性文字（如 [报告](C:\x\report.md)）仍显示 CLI 原文路径，路径信息不丢。
function localLinkLabel(text, local) {
  const label = String(text || '').trim();
  const fallback = local && local.displayPath || '';
  if (!label || !local) return fallback;
  const norm = value => String(value || '').replace(/[\\/]+/g, '/').replace(/^file:\/+/i, '').toLowerCase();
  const target = norm(local.openPath), shown = norm(label).replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
  if (!shown) return fallback;
  if (target === shown || target.endsWith('/' + shown)) return label;
  return fallback;
}

function _isDirectoryPath(filePath, opts = {}) {
  const st = _statPathQuiet(filePath, opts);
  return !!(st && st.isDirectory());
}

function _resolveRelPathIfExists(cwd, relPath, opts = {}) {
  // A share path keeps its own cache: a not-yet-known answer must not be
  // remembered here as missing, or the re-wrap after it resolves finds nothing.
  let resolved = null;
  try { resolved = path.resolve(cwd, relPath); } catch { return null; }
  if (_isNetworkPath(resolved)) return _existsQuiet(resolved, opts) ? resolved : null;
  const key = `${cwd}|${relPath}`;
  const now = Date.now();
  const hit = REL_PATH_CACHE.get(key);
  if (hit && now - hit.ts < REL_PATH_CACHE_TTL_MS) {
    _touchDep(hit.ts);
    REL_PATH_CACHE.delete(key);
    REL_PATH_CACHE.set(key, hit);
    return hit.absPath;
  }
  const seg = _relFirstSegment(relPath);
  const entries = seg && !_isNetworkPath(cwd) ? _dirEntries(cwd, opts) : null;
  if (entries) {
    const kind = entries.get(NAME_KEY(seg.first));
    if (kind === undefined) {
      // 首段不在清单里。不带扩展名的词（绝大多数普通词）直接判否；带扩展名的可能是刚生成、
      // 清单还没刷新的文件，照旧确认一次。
      if (!/\.[A-Za-z0-9]{1,8}$/.test(relPath)) return null;
    } else if (seg.single && kind !== null) {
      // 由清单推出的结论沿用清单的写入时间，不重新计时（审查第 2 轮）。
      const listAt = (DIR_LIST_CACHE.get(NAME_KEY(cwd)) || {}).at || now;
      REL_PATH_CACHE.set(key, { absPath: resolved, ts: listAt });
      if (REL_PATH_CACHE.size > REL_PATH_CACHE_MAX) REL_PATH_CACHE.delete(REL_PATH_CACHE.keys().next().value);
      return resolved;
    }
  }
  if (!_spendStat(opts)) return null;
  let absPath = null;
  try {
    const candidate = path.resolve(cwd, relPath);
    if (fs.existsSync(candidate)) absPath = candidate;
  } catch {}
  REL_PATH_CACHE.set(key, { absPath, ts: now });
  if (REL_PATH_CACHE.size > REL_PATH_CACHE_MAX) {
    const oldestKey = REL_PATH_CACHE.keys().next().value;
    REL_PATH_CACHE.delete(oldestKey);
  }
  return absPath;
}

// 一段 Windows 路径匹配实际该收到哪里（见 KNOWN_EXT_END_RE 的说明）。返回保留的字符数。
function _windowsPathLength(match, opts = {}) {
  const cuts = [];
  KNOWN_EXT_END_RE.lastIndex = 0;
  let k;
  while ((k = KNOWN_EXT_END_RE.exec(match))) {
    const end = k.index + k[0].length;
    if (end < match.length) cuts.push(end);
  }
  if (!cuts.length) return match.length;
  const local = value => {
    const p = _repairLocalPathCandidate(_cleanPathCandidate(value));
    return p && !_isNetworkPath(p) ? p : null;
  };
  const full = local(match);
  if (!full) return match.length;
  if (_existsQuiet(full, opts)) return match.length;
  for (let i = cuts.length - 1; i >= 0; i -= 1) {
    const p = local(match.slice(0, cuts[i]));
    if (p && _existsQuiet(p, opts)) return cuts[i];
  }
  const prose = cuts.find(end => /^[\s　-〿＀-￯一-鿿]/.test(match.slice(end)));
  return prose || match.length;
}

function _addCandidate(candidates, start, end, openPath, isUrl = false) {
  if (!openPath || end < start) return;
  const overlapsExisting = candidates.some(c => !(end < c.start || start > c.end));
  if (overlapsExisting) return;
  candidates.push({ start, end, openPath, isUrl });
}

// 同一段文字的识别结果短期复用：群聊面板整面重画时，已识别过的卡片文字不再重跑正则和查盘。
// 结果里有共享盘待查或预算被用完时不缓存，免得把「暂时不知道」记成「不是路径」。
const RESULT_CACHE = new Map();
const RESULT_CACHE_MAX = 256;
const RESULT_CACHE_TTL_MS = 10000;
const RESULT_CACHE_MIN_CHARS = 200;

function collectPathCandidates(text, cwd = null, opts = {}) {
  text = String(text || '');
  if (text.length < RESULT_CACHE_MIN_CHARS) return _collectPathCandidatesNow(text, cwd, opts);
  // 用文字摘要做键，不让缓存常驻整段原文（审查意见：最坏几十 MB）。
  const digest = require('crypto').createHash('md5').update(text).digest('base64');
  const key = `${cwd || ''}|${opts.includeDirectories === false ? 0 : 1}|${text.length}|${digest}`;
  const now = Date.now();
  const hit = RESULT_CACHE.get(key);
  if (hit && now < hit.expires) return hit.list.map(c => ({ ...c }));
  let pending = false;
  const budget = opts.statBudget;
  const skippedBefore = budget ? (budget.skipped || 0) : 0;
  const userPending = opts.onNetworkPending;
  _depOldest = Infinity;
  const list = _collectPathCandidatesNow(text, cwd, {
    ...opts,
    onNetworkPending: (...a) => { pending = true; if (typeof userPending === 'function') userPending(...a); },
  });
  if (!pending && !(budget && (budget.skipped || 0) > skippedBefore)) {
    RESULT_CACHE.delete(key);
    RESULT_CACHE.set(key, { list: list.map(c => ({ ...c })), expires: Math.min(now, _depOldest) + RESULT_CACHE_TTL_MS });
    if (RESULT_CACHE.size > RESULT_CACHE_MAX) RESULT_CACHE.delete(RESULT_CACHE.keys().next().value);
  }
  return list;
}

function _fileUrlLength(match, opts = {}) {
  const trimmedMatch = match.replace(/[.,;:!?)\]，。；：！？）》】」』、]+$/, '');
  const toLocal = u => {
    try {
      const p = _repairLocalPathCandidate(fileURLToPath(u));
      return p && !_isNetworkPath(p) ? p : null;
    } catch { return null; }
  };
  if (trimmedMatch !== match) {
    const exactRaw = toLocal(match);
    if (exactRaw && _existsQuiet(exactRaw, opts)) return match.length;
  }
  const allEnds = [];
  KNOWN_EXT_END_RE.lastIndex = 0;
  let k;
  while ((k = KNOWN_EXT_END_RE.exec(trimmedMatch))) {
    let end = k.index + k[0].length;
    const frag = /^#[\w.-]+/.exec(trimmedMatch.slice(end));
    if (frag) end += frag[0].length;
    allEnds.push(end);
  }
  if (!allEnds.length) return trimmedMatch.length;
  for (let i = 0; i < allEnds.length; i += 1) {
    const end = allEnds[i];
    if (end >= trimmedMatch.length) return trimmedMatch.length;
    const tail = trimmedMatch.slice(end);
    if (!/^[\u3001\u3002\u3008-\u3011\u3014-\u301f\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f]/.test(tail)) {
      continue;
    }
    const leadsToSubFile = allEnds.slice(i + 1).some((laterEnd) => {
      const between = trimmedMatch.slice(end, laterEnd);
      return /[\\/]/.test(between) && !/[\s。；：！？:]/.test(between);
    });
    if (leadsToSubFile) continue;
    const fullLocal = toLocal(trimmedMatch);
    if (fullLocal && _existsQuiet(fullLocal, opts)) return trimmedMatch.length;
    return end;
  }
  return trimmedMatch.length;
}

function _collectPathCandidatesNow(text, cwd = null, opts = {}) {
  const candidates = [];
  let m;
  FILE_URL_RE.lastIndex = 0;
  while ((m = FILE_URL_RE.exec(text))) {
    const keepLen = _fileUrlLength(m[0], opts);
    const chosenUrl = m[0].slice(0, keepLen);
    try {
      const openPath = _repairLocalPathCandidate(fileURLToPath(chosenUrl));
      if (openPath) _addCandidate(candidates, m.index, m.index + chosenUrl.length - 1, openPath);
    } catch {
      // A malformed file URL is not upgraded into a clickable local path.
    }
  }
  URL_RE.lastIndex = 0;
  while ((m = URL_RE.exec(text))) {
    const trimmed = m[0].replace(/[.,;:!?)\]，。；：！？）》】」』、]+$/, '');
    if (trimmed.length >= 'http://x'.length) {
      _addCandidate(candidates, m.index, m.index + trimmed.length - 1, trimmed, true);
    }
  }

  WINDOWS_FILE_PATH_RE.lastIndex = 0;
  while ((m = WINDOWS_FILE_PATH_RE.exec(text))) {
    const length = _windowsPathLength(m[0], opts);
    const raw = _cleanPathCandidate(m[0].slice(0, length));
    const repaired = _repairLocalPathCandidate(raw);
    if (repaired) {
      _addCandidate(candidates, m.index, m.index + length - 1, repaired);
    }
  }

  ABS_PATH_RE.lastIndex = 0;
  while ((m = ABS_PATH_RE.exec(text))) {
    _addCandidate(candidates, m.index, m.index + m[0].length - 1, _repairLocalPathCandidate(m[0]));
  }

  // macOS / Linux：把 AI 输出里的 POSIX 绝对路径也变成可点路径。只收磁盘上确实
  // 存在的文件（或允许目录时存在的目录），避免把命令参数 / 网页根路径误判成文件。
  if (process.platform !== 'win32') {
    POSIX_ABS_PATH_RE.lastIndex = 0;
    while ((m = POSIX_ABS_PATH_RE.exec(text))) {
      const raw = _cleanPathCandidate(m[0]);
      if (!raw || raw.includes('://')) continue;
      const openPath = _expandHomePath(raw);
      const st = _statPathQuiet(openPath, opts);
      if (!st) continue;
      if (st.isDirectory() ? opts.includeDirectories === false : !PREVIEW_PATH_RE.test(openPath)) continue;
      _addCandidate(candidates, m.index, m.index + m[0].length - 1, openPath);
    }
  }

  if (opts.includeDirectories !== false) {
    WINDOWS_PATH_TOKEN_RE.lastIndex = 0;
    while ((m = WINDOWS_PATH_TOKEN_RE.exec(text))) {
      const raw = _cleanPathCandidate(m[0]);
      const fullPath = _repairLocalPathCandidate(raw);
      if (fullPath && _isDirectoryPath(fullPath, opts)) {
        _addCandidate(candidates, m.index, m.index + m[0].length - 1, fullPath);
      }
    }

    ABS_DIR_RE.lastIndex = 0;
    while ((m = ABS_DIR_RE.exec(text))) {
      const raw = _cleanPathCandidate(m[0]);
      const fullPath = _normalizeLocalPathForOpen(raw, cwd, false);
      if (fullPath && _isDirectoryPath(fullPath, opts)) {
        _addCandidate(candidates, m.index, m.index + m[0].length - 1, fullPath);
      }
    }
  }

  if (cwd) {
    REL_PATH_RE.lastIndex = 0;
    while ((m = REL_PATH_RE.exec(text))) {
      const raw = _cleanPathCandidate(m[0]);
      const absPath = _resolveRelPathIfExists(cwd, raw, opts);
      if (absPath) _addCandidate(candidates, m.index, m.index + m[0].length - 1, absPath);
    }

    if (opts.includeDirectories !== false) {
      REL_DIR_RE.lastIndex = 0;
      while ((m = REL_DIR_RE.exec(text))) {
        const raw = _cleanPathCandidate(m[0]);
        if (PREVIEW_PATH_RE.test(raw)) continue;
        const absPath = _resolveRelPathIfExists(cwd, raw, opts);
        if (absPath && _isDirectoryPath(absPath, opts)) {
          _addCandidate(candidates, m.index, m.index + m[0].length - 1, absPath);
        }
      }
    }

    REL_BARE_RE.lastIndex = 0;
    while ((m = REL_BARE_RE.exec(text))) {
      const raw = _cleanPathCandidate(m[0]);
      // 不带扩展名的单个词：只有像文件夹名（含 - _ 或数字）才算路径；python、docs、AppData 这类普通词
      const slashAfter = /[\\/]/.test(text.charAt(m.index + m[0].length));
      if (!slashAfter && !/\.[A-Za-z0-9]{1,8}$/.test(raw) && !/[-_0-9]/.test(raw)) continue;
      const absPath = _resolveRelPathIfExists(cwd, raw, opts);
      if (!absPath) continue;
      // 目录清单里已记着是不是文件夹，不再为它单独 stat。
      const listed = !_isNetworkPath(cwd) && DIR_LIST_CACHE.get(NAME_KEY(cwd));
      const listFresh = listed && listed.names && Date.now() - listed.at < DIR_LIST_TTL_MS;
      if (listFresh) _touchDep(listed.at);
      let isDir = listFresh ? listed.names.get(NAME_KEY(path.basename(absPath))) : undefined;
      if (typeof isDir !== 'boolean' || NAME_KEY(path.dirname(absPath)) !== NAME_KEY(path.resolve(cwd))) {
        const st = _statPathQuiet(absPath, opts);
        if (!st) continue;
        isDir = st.isDirectory();
      }
      if (isDir || PREVIEW_PATH_RE.test(absPath)) {
        _addCandidate(candidates, m.index, m.index + m[0].length - 1, absPath);
      }
    }
  }

  return candidates.sort((a, b) => a.start - b.start);
}

module.exports = {
  ABS_PATH_RE,
  POSIX_ABS_PATH_RE,
  WINDOWS_FILE_PATH_RE,
  WINDOWS_PATH_TOKEN_RE,
  REL_PATH_RE,
  ABS_DIR_RE,
  REL_DIR_RE,
  REL_BARE_RE,
  URL_RE,
  FILE_URL_RE,
  PREVIEW_PATH_RE,
  HUB_IMG_PATH_RE,
  collectPathCandidates,
  localLinkLabel,
  _cleanPathCandidate,
  _repairLocalPathCandidate,
  _expandHomePath,
  _isAbsLocalPath,
  _statPathQuiet,
  _normalizeLocalPathForOpen,
  classifyLocalPathHref,
  _isDirectoryPath,
  _isDirectoryPathAsync,
  _isNetworkPath,
  _resolveRelPathIfExists,
  onNetworkPathResolved,
};
