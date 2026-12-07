'use strict';
// 输入框「@ 引用文件」的候选（2026-12-02 结构化 vs PTY 差异表第 4 项）。
// 真实终端里 Claude Code 打 @ 会按文件名补全会话目录里的文件；卡片输入框以前没有。
// 这里在主进程列出会话目录下的文件（在 git 仓库里——包括仓库的子目录——用 git ls-files，尊重 .gitignore；
// 否则异步、有时间和数量上限地遍历），按「文件名开头 > 文件名包含 > 路径包含」排序返回前 N 个相对路径。
// 同一目录 30 秒内复用列表；正在列的同一目录共用一次结果，打字再快也只列一遍。

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.venv', 'venv', '__pycache__', '.next', '.cache', 'coverage', 'target']);
const MAX_ENTRIES = 50000;
const MAX_DEPTH = 8;
const WALK_BUDGET_MS = 1500;
const CACHE_MS = 30000;
const cache = new Map();

// 异步遍历：不占住主进程（会话目录可能是家目录或平铺了上千个任务的工作根）。
// 超过时间或数量上限就停，用已经列到的部分。
async function walk(root, { budgetMs = WALK_BUDGET_MS } = {}) {
  const out = [];
  const queue = [['', 0]];
  const deadline = Date.now() + budgetMs;
  while (queue.length && out.length < MAX_ENTRIES && Date.now() < deadline) {
    const [rel, depth] = queue.shift(); // 广度优先：时间不够时浅层的先列全
    let entries;
    try { entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const child = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        out.push(child + '/');
        if (depth + 1 < MAX_DEPTH) queue.push([child, depth + 1]);
      } else out.push(child);
      if (out.length >= MAX_ENTRIES) break;
    }
  }
  return out;
}

// 不在 git 仓库里时 git 报错，返回 null 走遍历。在仓库子目录里，ls-files 列出的就是相对当前目录的路径。
function gitFiles(root, execFileImpl = execFile) {
  return new Promise(resolve => {
    execFileImpl('git', ['-c', 'core.quotepath=off', 'ls-files', '--cached', '--others', '--exclude-standard'],
      { cwd: root, windowsHide: true, maxBuffer: 64 << 20, timeout: 8000 }, (error, stdout) => {
        if (error) return resolve(null);
        const files = String(stdout).split(/\r?\n/).filter(Boolean).slice(0, MAX_ENTRIES);
        const dirs = new Set();
        for (const f of files) { const parts = f.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/') + '/'); }
        resolve([...dirs, ...files]);
      });
  });
}

function listEntries(root, { now = Date.now(), execFileImpl, budgetMs } = {}) {
  const key = path.resolve(root);
  const hit = cache.get(key);
  if (hit && (hit.pending || now - hit.at < CACHE_MS)) return hit.promise;
  const promise = (async () => (await gitFiles(key, execFileImpl)) || walk(key, { budgetMs }))();
  const slot = { at: now, pending: true, promise };
  cache.set(key, slot);
  promise.then(() => { slot.pending = false; slot.at = Date.now(); }, () => { if (cache.get(key) === slot) cache.delete(key); });
  return promise;
}

// 排序：文件名开头匹配 → 文件名包含 → 路径包含；同档按路径短的在前。空查询给浅层的前 N 个。
function rank(entries, query, limit = 30) {
  const q = String(query || '').replace(/\\/g, '/').replace(/^"/, '').toLowerCase();
  const scored = [];
  for (const p of entries) {
    const lower = p.toLowerCase();
    const base = lower.replace(/\/$/, '').split('/').pop();
    let score;
    if (!q) score = p.split('/').length;
    else if (q.includes('/') ? lower.startsWith(q) : base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    else continue;
    scored.push([score, p.length, p]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
  return scored.slice(0, limit).map(x => x[2]);
}

async function searchFiles(root, query, opts = {}) {
  if (!root || !fs.existsSync(root)) return [];
  return rank(await listEntries(root, opts), query, opts.limit);
}

// 输入框光标前的 @ 词：行首或空白后的 @（或带空格路径的 @"...），返回 { query, start }（引号态附带 quoted: true）或 null。
function atTokenBeforeCaret(text, caret = String(text || '').length) {
  const before = String(text || '').slice(0, caret);
  const qClosedDir = /(^|\s)@"([^"\r\n@「」]+\/)"([^\s@"「」]*)$/.exec(before);
  if (qClosedDir) {
    const query = qClosedDir[2] + qClosedDir[3];
    return { query, start: before.length - qClosedDir[2].length - qClosedDir[3].length - 3, quoted: true, closedBeforeCaret: true, rawPrefix: '@"' + qClosedDir[2] + '"' + qClosedDir[3] };
  }
  const qm = /(^|\s)@"([^"\r\n@「」]*)$/.exec(before);
  if (qm) return { query: qm[2], start: before.length - qm[2].length - 2, quoted: true };
  const m = /(^|\s)@([^\s@"「」]*)$/.exec(before);
  return m ? { query: m[2], start: before.length - m[2].length - 1 } : null;
}

// 填进输入框的写法：带空格的路径加引号（Claude Code 的 @"带 空格.txt" 写法），目录不加尾随空格方便继续往下选。
function referenceText(p) {
  const s = String(p || '');
  return (/\s/.test(s) ? '@"' + s + '"' : '@' + s) + (s.endsWith('/') ? '' : ' ');
}

function looksLikePath(query) { return /[\\/.]/.test(String(query || '')); }

module.exports = { searchFiles, rank, listEntries, walk, atTokenBeforeCaret, referenceText, looksLikePath, _cache: cache };
