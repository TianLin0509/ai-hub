'use strict';
// 2.1.322 实测：bypass 模式下，引擎遇到推不出删除目标的命令（先 cd 再删相对通配、变量可能为空的路径、
// 解析不了的 heredoc）仍发 can_use_tool，decision_reason_type='safetyCheck'，原因含 "dangerous rm"。
//
// 宁严勿松（合入审查 12-06 三条阻断项）：Hub 自己把整条命令拆开，逐条子命令、逐个删除目标核验，任何一处
// 看不清就照旧弹卡给人。代批的前提是「每个删除目标都能确定是哪里，而且都安全」：
//   1. 目标里有变量、命令替换、反引号、~user、通配符不在最后一段，或子命令里有 xargs/eval/find -delete 等
//      目标来自运行时的写法 → 弹卡；
//   2. 递归删除的目标（或通配所在目录）本身是链接，或其子树里有目录链接 / 符号链接（如 worktree 的
//      node_modules junction）→ 弹卡；子树太大数不完也弹卡；
//   3. 目标是盘根、用户主目录、工作根、Hub 程序目录、Hub 运行时实际数据目录、记忆、账号目录、系统目录，
//      或在其中、或是它们的上级 → 弹卡。
// 命令里一个删除动作都找不到（引擎解析不了 heredoc 才拦的那种）才按「无删除」代批。
const fs = require('fs');
const os = require('os');
const path = require('path');

const RM_REASON = /dangerous rm/i;
const DELETE_CMDS = new Set(['rm', 'rmdir', 'unlink', 'remove-item', 'ri', 'del', 'erase', 'rd']);
// 这些子命令的删除目标来自运行时（管道、变量、递归查找），Hub 判断不了 → 弹卡
const OPAQUE_CMDS = new Set(['xargs', 'eval', 'exec', 'source', '.', 'sh', 'bash', 'cmd', 'powershell', 'pwsh', 'git']);
// 白名单：已知不删文件的常用命令与 shell 关键字（python/node 用于跑 heredoc 补丁，正文已剥掉单独不核）。
// 名单之外的子命令（函数、别名、npm 脚本、外部 .cmd/.sh 等）一律弹卡。
const KNOWN_SAFE = new Set(['cd', 'pushd', 'popd', 'ls', 'dir', 'echo', 'printf', 'cat', 'head', 'tail', 'grep', 'egrep', 'rg',
  'sed', 'awk', 'wc', 'sort', 'uniq', 'cut', 'tr', 'tee', 'mkdir', 'cp', 'touch', 'test', '[', '[[', 'true', 'false', 'pwd',
  'python', 'python3', 'py', 'node', 'ffmpeg', 'ffprobe', 'sleep', 'diff', 'date', 'basename', 'dirname', 'realpath', 'stat',
  'du', 'df', 'which', 'file', 'md5sum', 'sha256sum', 'jq', 'export', 'set', 'unset', 'read', 'exit', 'return', 'local',
  'for', 'in', 'done', 'fi', 'esac', 'case', 'elif', 'wait', 'find', 'git']);
// 注：find -delete/-exec、git clean/rm/worktree remove/prune 在白名单之前已单独拦下。
const WALK_LIMIT = 4000;
const DELETE_WORD = /(^|[^A-Za-z-])(rm|rmdir|remove-item|remove|clean|del|rd|ri|erase|unlink|rmtree|prune)([^A-Za-z-]|$)/i;

function norm(p) {
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

function dataDir(env) {
  return env.CLAUDE_HUB_DATA_DIR && String(env.CLAUDE_HUB_DATA_DIR).trim() ? env.CLAUDE_HUB_DATA_DIR : path.join(os.homedir(), '.ai-hub-community');
}

function protectedRoots({ home = os.homedir(), env = process.env } = {}) {
  const h = norm(home);
  const appRoot = norm(path.resolve(__dirname, '..'));
  const exact = [h, h + '/.claude', h + '/.agents', h + '/.codex', 'c:/users'];
  const subtree = [h + '/claude-session-hub', appRoot, norm(dataDir(env)), h + '/.ai-hub-community', h + '/.claude/projects',
    h + '/.claude-profiles', h + '/.ssh', 'c:/windows', 'c:/program files', 'c:/program files (x86)', 'c:/programdata', 'c:/users/default'];
  // 复核 r3 #1：受保护根本身可能经 junction / 符号链接 / 短名到达（如数据目录设成 junction），
  // 而目标比对用的是真实路径。每个根同时保留字面与真实两种写法；取不到真实路径的只留字面。
  const withReal = list => { const out = new Set(list); for (const r of list) { const real = realPathOf(r); if (real) out.add(norm(real)); } return [...out]; };
  return { exact: withReal(exact), subtree: withReal(subtree) };
}

function vetoPath(abs, opts) {
  const t = norm(abs);
  if (!t || /^[a-z]:$/.test(t) || t === '/') return '目标是整个盘';
  const roots = protectedRoots(opts);
  if (roots.exact.includes(t)) return '目标是要害目录本身';
  for (const r of roots.subtree) if (t === r || t.startsWith(r + '/')) return '目标在要害目录里';
  for (const r of [...roots.exact, ...roots.subtree]) if (r.startsWith(t + '/')) return '目标包含要害目录';
  return null;
}

// ---- 命令拆分 ----
// 去掉 heredoc 正文（正文是喂给 python/node 的数据，不是 shell 命令）；拿不准结束符就整体判为看不清。
function stripHeredocs(cmd) {
  const lines = String(cmd).split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const tags = [...line.matchAll(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)].map(m => m[2]);
    for (const tag of tags) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== tag) j++;
      if (j >= lines.length) return null;
      i = j;
    }
  }
  return out.join('\n');
}

// 按 shell 规则切词：处理单双引号与反斜杠；遇到 ; && || | & 换行 切成子命令。返回 null 表示看不清。
function splitCommands(text, depth = 0) {
  if (depth > 8) return null;
  const cmds = []; const nested = []; let words = []; let cur = ''; let has = false; let q = null; let opaque = false;
  const endWord = () => { if (has) words.push({ text: cur, opaque }); cur = ''; has = false; opaque = false; };
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = []; };
  // $(…)、${…}、`…` 整段留在当前词里并标为看不清；$(…) 与反引号里的命令另外拆出来逐条核。返回新下标，-1 表示不配对。
  const capture = i => {
    if (text[i] === '`') {
      const j = text.indexOf('`', i + 1); if (j < 0) return -1;
      nested.push(text.slice(i + 1, j)); cur += text.slice(i, j + 1); return j;
    }
    const open = text[i + 1]; const close = open === '(' ? ')' : '}';
    let level = 0; let j = i + 1;
    for (; j < text.length; j++) {
      if (text[j] === open) level++;
      else if (text[j] === close && --level === 0) break;
    }
    if (j >= text.length) return -1;
    if (open === '(') nested.push(text.slice(i + 2, j));
    cur += text.slice(i, j + 1); return j;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { if (c === "'") q = null; else cur += c; continue; }
    if (q === '"') {
      if (c === '"') { q = null; continue; }
      if (c === '\\' && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) { cur += text[++i]; continue; }
      if (c === '`' || (c === '$' && (text[i + 1] === '(' || text[i + 1] === '{'))) {
        const j = capture(i); if (j < 0) return null; i = j; opaque = true; continue;
      }
      if (c === '$') opaque = true;
      cur += c; continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\') { if (i + 1 < text.length) { cur += text[++i]; has = true; } continue; }
    if (c === '`' || (c === '$' && (text[i + 1] === '(' || text[i + 1] === '{'))) {
      const j = capture(i); if (j < 0) return null; i = j; opaque = true; has = true; continue;
    }
    if (c === '$') { opaque = true; cur += c; has = true; continue; }
    if (c === '#' && !has) { while (i < text.length && text[i] !== '\n') i++; endCmd(); continue; }
    if (c === ';' || c === '\n' || c === '|' || c === '&') { endCmd(); continue; }
    // 括号只在词首才算分组 / 函数体边界；词中间的 a{b,c} 留在词里（按通配处理）；name() 是函数定义
    if ((c === '(' || c === ')' || c === '{' || c === '}') && !has) { endCmd(); continue; }
    if (c === ')' || (c === '(' && text[i + 1] === ')')) { endCmd(); if (c === '(') i++; continue; }
    if (c === '<' || c === '>') {
      if (has && /^\d+$/.test(cur) && !opaque) { cur = ''; has = false; } // 2>&1 的 2 是文件描述符，不是参数
      endWord(); while (text[i + 1] === '>' || text[i + 1] === '&') i++;
      words.push({ text: '>', redir: true }); continue;
    }
    if (/\s/.test(c)) { endWord(); continue; }
    cur += c; has = true;
  }
  if (q) return null;
  endCmd();
  // 去掉重定向及其目标
  const out = cmds.map(ws => { const r = []; for (let i = 0; i < ws.length; i++) { if (ws[i].redir) { i++; continue; } r.push(ws[i]); } return r; }).filter(ws => ws.length);
  for (const inner of nested) {
    const sub = splitCommands(inner, depth + 1);
    if (!sub) return null;
    out.push(...sub);
  }
  return out;
}

function toAbs(word, cwd, home) {
  let p = word;
  if (p === '~' || p.startsWith('~/')) p = home + p.slice(1);
  else if (p.startsWith('~')) return null;
  const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
  if (m) p = m[1] + ':' + (m[2] || '/');
  if (/^[\\/](?![\\/])/.test(p)) return null; // 「/tmp」这类盘内根路径在 Git Bash 里另有映射，算不准
  if (!path.isAbsolute(p)) { if (!cwd) return null; p = path.resolve(cwd, p); }
  return path.resolve(p);
}

function isHubCli(word, env) {
  const abs = toAbs(word, null, os.homedir());
  if (!abs) return false;
  const team = norm(path.join(dataDir(env), 'team'));
  return [team + '/hub.cmd', team + '/hub-team.cmd'].includes(norm(abs));
}

function realPathOf(abs) {
  let cur = abs; const tail = [];
  for (let i = 0; i < 64; i++) {
    let exists = false;
    try { fs.lstatSync(cur); exists = true; } catch {}
    if (exists) {
      try { return path.join(fs.realpathSync.native(cur), ...tail.reverse()); } catch { return null; }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    tail.push(path.basename(cur)); cur = parent;
  }
  return null;
}

function isLink(p) {
  try { const st = fs.lstatSync(p); return st.isSymbolicLink() || !!((st.attributes || 0) & 0x400); } catch { return false; }
}

// 子树里是否有链接（目录链接 / 符号链接）；数不完返回 'limit'
function subtreeHasLink(dir) {
  const stack = [dir]; let seen = 0;
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (++seen > WALK_LIMIT) return 'limit';
      const p = path.join(d, e.name);
      if (e.isSymbolicLink() || isLink(p)) return p;
      if (e.isDirectory()) stack.push(p);
    }
  }
  return null;
}

// 核验一条删除子命令；返回 null 表示全部安全，否则返回弹卡原因
function checkDelete(words, cwd, opts) {
  const name = words[0].text.toLowerCase();
  let recursive = name === 'rmdir' || name === 'rd' ? words.some(w => /^[/-]s$/i.test(w.text)) : false;
  const targets = [];
  let endOpts = false;
  for (const w of words.slice(1)) {
    if (w.opaque) return '删除目标里有变量或命令替换';
    const t = w.text;
    if (!endOpts && t === '--') { endOpts = true; continue; }
    if (!endOpts && /^-[a-zA-Z]+$/.test(t) && ['rm', 'unlink'].includes(name)) { if (/[rR]/.test(t)) recursive = true; continue; }
    if (!endOpts && /^--/.test(t) && name === 'rm') { if (t === '--recursive') recursive = true; continue; }
    if (!endOpts && /^-/.test(t) && name !== 'rm') { if (/^-r(ecurse)?$/i.test(t)) recursive = true; if (/^-(path|literalpath)$/i.test(t)) continue; continue; }
    if (!endOpts && /^\/[a-zA-Z]$/.test(t) && ['rmdir', 'rd', 'del', 'erase'].includes(name)) { if (/^\/s$/i.test(t)) recursive = true; continue; }
    targets.push(t);
  }
  if (!targets.length) return '看不出删除目标';
  for (const t of targets) {
    const parts = t.split(/[\\/]/);
    const globAt = parts.findIndex(s => /[*?[\]{}]/.test(s));
    if (globAt >= 0 && globAt !== parts.length - 1) return '通配符不在路径最后一段';
    const base = globAt >= 0 ? parts.slice(0, -1).join('/') || '.' : t;
    const abs = toAbs(base, cwd, opts.home);
    if (!abs) return '删除目标的位置确定不了';
    const veto = vetoPath(abs, opts);
    if (veto) return veto + '：' + abs;
    // 复核 r2 #1：祖先路径里的目录链接、8.3 短名（CLAUDE~1）都会让字面路径和真实位置不一致。
    // 取真实路径（最深的已存在祖先用 realpath.native 解析，再接上不存在的尾段）；解析不了或与字面不一致就弹卡。
    const real = realPathOf(abs);
    if (!real) return '删除目标的真实位置解析不了：' + abs;
    if (norm(real) !== norm(abs)) return '删除路径经过链接或短名，真实位置是 ' + real;
    const realVeto = vetoPath(real, opts);
    if (realVeto) return realVeto + '：' + real;
    if (recursive) {
      if (isLink(abs)) return '删除目标本身是链接：' + abs;
      if (!fs.existsSync(abs)) continue;
      const hit = subtreeHasLink(abs);
      if (hit === 'limit') return '删除目标子树太大，数不完：' + abs;
      if (hit) return '删除目标里有目录链接，会穿透：' + hit;
    }
  }
  return null;
}

// 整条命令的核验：返回 { ok, why }
function checkCommand(command, { cwd, home = os.homedir(), env = process.env } = {}) {
  const body = stripHeredocs(command);
  if (body == null) return { ok: false, why: 'heredoc 结束符找不到' };
  const cmds = splitCommands(body);
  if (!cmds) return { ok: false, why: '引号不配对' };
  const opts = { home, env };
  let dir = cwd || null;
  let deletes = 0;
  for (let words of cmds) {
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0].text)) words = words.slice(1);
    while (words.length && ['sudo', 'command', 'builtin', 'time', 'nice', 'timeout', 'then', 'do', 'else', 'if', 'while', 'until', '!'].includes(words[0].text)) {
      words = words.slice(words[0].text === 'timeout' && words[1] && /^\d/.test(words[1].text) ? 2 : 1);
    }
    if (!words.length) continue;
    const name = words[0].text.toLowerCase().replace(/\.exe$/, '');
    if (name === 'cd' || name === 'pushd' || name === 'set-location') {
      const arg = words[1];
      if (!arg || arg.opaque) { dir = null; continue; }
      const abs = toAbs(arg.text, dir, home);
      dir = abs || null;
      continue;
    }
    if (name === 'find' && words.some(w => /^-(delete|exec|execdir|ok)$/.test(w.text))) return { ok: false, why: 'find 删除，目标来自运行时' };
    if (OPAQUE_CMDS.has(name) && words.slice(1).some(w => DELETE_WORD.test(w.text))) {
      return { ok: false, why: name + ' 里带删除，目标来自运行时' };
    }
    // 复核 r2 #2：白名单。认不出的命令（含命令里临时定义的函数、别名、外部脚本）一律弹卡。
    if (!DELETE_CMDS.has(name)) {
      // 白名单命令把删除命令当参数转手执行（如 `python slots.py run -- rm -rf x`、`timeout 9 rm …` 已在前面剥掉）→ 弹卡
      if (words.slice(1).some(w => DELETE_CMDS.has(w.text.toLowerCase().replace(/\.exe$/, '')))) {
        return { ok: false, why: name + ' 的参数里带删除命令' };
      }
      if (KNOWN_SAFE.has(name)) continue;
      if (isHubCli(words[0].text, env)) continue; // Hub 自带的 hub / hub-team 命令（发消息、看进展，不删文件）
      return { ok: false, why: '认不出的命令：' + words[0].text.slice(0, 60) };
    }
    deletes++;
    const why = checkDelete(words, dir, opts);
    if (why) return { ok: false, why };
  }
  return { ok: true, why: deletes ? '每个删除目标都已核过' : '命令里没有删除动作' };
}

/**
 * @returns {{auto:boolean, why:string}}
 */
function decide(raw, { permissionMode, enabled = true, cwd, home = os.homedir(), env = process.env } = {}) {
  if (!enabled) return { auto: false, why: '已关闭代批' };
  if (permissionMode !== 'bypassPermissions') return { auto: false, why: '会话不在 bypass 模式' };
  if (!raw || raw.subtype !== 'can_use_tool') return { auto: false, why: '不是工具审批' };
  if (raw.tool_name !== 'Bash') return { auto: false, why: '不是 Bash 命令' };
  if (raw.decision_reason_type !== 'safetyCheck' || !RM_REASON.test(String(raw.decision_reason || ''))) {
    return { auto: false, why: '不是危险删除检查' };
  }
  const command = raw.input && typeof raw.input.command === 'string' ? raw.input.command : '';
  if (!command) return { auto: false, why: '没有命令' };
  const verdict = checkCommand(command, { cwd, home, env });
  return verdict.ok ? { auto: true, why: verdict.why } : { auto: false, why: verdict.why };
}

function enabledFromConfig() {
  try { if (!require('./distribution').featureEnabled('safetyAutoApprove')) return false; } catch {}
  try { return require('./hub-config').getConfig()?.claude?.autoApproveSafetyChecks !== false; } catch { return true; }
}

module.exports = { decide, checkCommand, splitCommands, stripHeredocs, vetoPath, enabledFromConfig };
