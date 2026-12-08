'use strict';

//   成员默认照旧免审批；只硬拦 5 类危险动作，另有「只读」成员（审查类任务）拒绝写文件。
//   ① git push、合入或改写 master/main
//   ② 关闭/重启/kill 生产 Hub，或按进程名、命令行子串成批杀进程
//   ④ 改 Hub 生产数据目录下的配置与状态
//   ⑤ 读取或使用按量计费 API 的密钥（DeepSeek / Anthropic / OpenAI）
// 只读 git 命令、worktree 里的 commit、隔离 Hub 的启停都不能拦。
// 这里是纯函数（除了可注入的 branchOf / dirBirth），便于单测；判定入口 classify()。

const path = require('path');

const CATEGORY = Object.freeze({
  git: '① 推送或改写 master/main',
  hub: '② 关闭、重启或成批杀进程',
  del: '③ 删除任务目录以外的文件',
  data: '④ 改 Hub 生产配置与状态',
  api: '⑤ 读取或使用按量计费 API 密钥',
  read: '只读成员写文件',
});

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const PROTECTED_BRANCH = /^(master|main)$/i;
// Hub 数据目录里算「配置与状态」的子目录；根目录下的文件一律算。其余（transcripts、artifacts、
// orchestration、task-docs、memory…）是 Hub 允许会话读写的工作区，不拦。
const DATA_STATE_DIRS = ['teams', 'team', 'control', 'claude-account-runtimes', 'codex-account-runtime',
  'account-center', 'hub-cli', 'native-agent-settings', 'mcp-profiles', 'hub-rules'];
// 只认「取值」的写法（$X、${X}、$env:X、%X%、environ/getenv/process.env、printenv X、env:X），
// 在代码里 grep 这个名字不算读取密钥。
const KEY = '(DEEPSEEK_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|CLAUDE_API_KEY)';
const API_KEY_NAMES = new RegExp([
  String.raw`\$\{?` + KEY + String.raw`\b`, String.raw`\$env:` + KEY + String.raw`\b`, '%' + KEY + '%',
  String.raw`environ(?:\.get)?\s*[\[(]\s*["']` + KEY, String.raw`getenv\s*\(\s*["']` + KEY,
  String.raw`process\.env\.` + KEY + String.raw`\b`, String.raw`printenv\s+` + KEY + String.raw`\b`, String.raw`(?:^|[\s(])env:` + KEY + String.raw`\b`,
].join('|'), 'i');
const API_HOSTS = /\bapi\.(deepseek\.com|anthropic\.com|openai\.com)\b/i;

// ---------- 命令行切分 ----------
// 按 && || ; | 换行切成若干段，每段再按空白切词（尊重单双引号）。只为匹配，不追求 100% 的 shell 语义。
//
// heredoc 与 PowerShell here-string（2026-11-30 W2，生产日志实测 15+ 次误拦）：
//   cat > 回执.md <<'EOF' … EOF、写 .ps1/.py 脚本时，正文是「数据」不是命令；以前按换行逐行切开，
//   正文里提到的 rm … 2>&1、git push 都被当成活命令拦下。现在：
//   - 识别 <<EOF、<<'EOF'、<<"EOF"、<<-EOF、<<-'EOF'（<<- 允许前导 tab），正文到独占一行的结束标记为止；
//     识别 PowerShell @'…'@ / @"…"@（开头标记后紧跟换行，结束标记在行首）；
//   - 正文挂在登记它的那一段上，不再切成独立命令；heredoc 所在的命令行本身照常检查
//     （cat > 生产 config.json <<'EOF' 的重定向写目标仍按 ④ 拦，只读成员写文件仍拦）；
//   - 安全底线：正文被交给 shell 解释执行时（bash/sh/zsh/powershell/pwsh/cmd 直接接 heredoc，
//     或 cat <<EOF | bash 这种管道进 shell，PowerShell 的 Invoke-Expression / [scriptblock]::Create），
//     正文按命令递归检查；python - <<EOF 之类不按 shell 拆，但整串的 ⑤ 密钥检查（checkApi）照样扫正文。
//   - 拿不准时偏向「多检查」：结束标记按去掉首尾空白比较（更早结束 = 更多内容按命令看）；
//     找不到结束标记时正文延伸到末尾（与 bash 行为一致）。
const EXEC_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'powershell', 'pwsh', 'cmd']);
const PS_EVAL = /\b(invoke-expression|iex)\b|\[scriptblock\]::create/i;
function scanCommand(command) {
  const s = String(command || '');
  const segs = [];      // { text, docs: [{ body, start, end }], pipeIn: 本段由单个 | 接在上一段后面 }
  const pending = [];   // 本行已登记、待读正文的 heredoc：{ delim, dash, docs }
  let cur = '', quote = '', docs = [], pipeIn = false;
  const flush = nextPipe => {
    if (cur.trim() || docs.length) segs.push({ text: cur.trim(), docs, pipeIn });
    cur = ''; docs = []; pipeIn = nextPipe;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    // PowerShell here-string：@' / @" 后面（可有空白）紧跟换行
    if (c === '@' && (s[i + 1] === "'" || s[i + 1] === '"')) {
      const q = s[i + 1];
      const nl = /^[ \t]*\r?\n/.exec(s.slice(i + 2));
      if (nl) {
        const bodyStart = i + 2 + nl[0].length;
        const endRe = new RegExp('\\r?\\n[ \\t]*' + q + '@', 'g');
        endRe.lastIndex = bodyStart - 1;
        const m = endRe.exec(s);
        const bodyEnd = m ? m.index : s.length;
        docs.push({ body: s.slice(bodyStart, bodyEnd), start: i + 2, end: bodyEnd, ps: true });
        cur += '@' + q + q + '@';
        i = m ? m.index + m[0].length - 1 : s.length;
        continue;
      }
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    // Bash heredoc 标记：<<WORD / <<'WORD' / <<"WORD" / <<-WORD；<<< 是 here-string，1<<2 这类算术不算
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<' && s[i - 1] !== '<') {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w.-]*))/.exec(s.slice(i));
      if (m) {
        pending.push({ delim: m[2] || m[3] || m[4], dash: !!m[1], docs });
        cur += m[0];
        i += m[0].length - 1;
        continue;
      }
    }
    if (c === '\n' || c === ';' || c === '|' || (c === '&' && s[i + 1] === '&')) {
      const single = c === '|' && s[i + 1] !== '|';
      flush(single);
      if ((c === '|' && s[i + 1] === '|') || (c === '&' && s[i + 1] === '&')) i++;
      if (c === '\n' && pending.length) {
        let pos = i + 1;
        for (const doc of pending.splice(0)) {
          const start = pos, lines = [];
          while (pos < s.length) {
            const nl = s.indexOf('\n', pos);
            const line = s.slice(pos, nl < 0 ? s.length : nl).replace(/\r$/, '');
            pos = nl < 0 ? s.length : nl + 1;
            if ((doc.dash ? line.replace(/^\t+/, '') : line).trim() === doc.delim) break;
            lines.push(line);
          }
          // start..pos 覆盖正文和结束标记那一行
          doc.docs.push({ body: lines.join('\n'), start, end: pos });
        }
        i = pos - 1;
      }
      continue;
    }
    cur += c;
  }
  flush(false);
  // 判定哪些正文会被执行（2026-11-30 W2 返工：白名单判定「纯数据」，其余一律按命令查）
  //   - 正文所在段及其后管道上的每一段，命令头都属于纯文本落盘（cat/tee/Set-Content/Out-File/git commit 说明）
  //     或纯阅读（grep/sed/head…）→ sink：正文只是文字，不按命令查、也不扫密钥；
  //   - 有解释器（python/node）或 PowerShell 变量赋值 $x = @'…'@ → 正文不按 shell 拆，但扫密钥；
  //   - 其余（bash/sh/pwsh、env bash、timeout 60 bash、. /dev/stdin、source、未知命令）→ 正文按命令递归检查；
  //   - 整条命令里出现 Invoke-Expression / [scriptblock]::Create → 全部正文按命令查；
  //   - 同一条命令先写文件、后面又执行这个文件（bash c.sh、powershell -File c.ps1、python p.py、./c.sh…）
  //     → 写之前（含写的那一段）的正文全部改按命令查并扫密钥。
  const evalAnywhere = segs.some(x => PS_EVAL.test(x.text));
  segs.forEach((seg, idx) => {
    if (!seg.docs.length) return;
    const kinds = [dataKind(seg.text, true)];
    for (let j = idx + 1; j < segs.length && segs[j].pipeIn; j++) kinds.push(dataKind(segs[j].text, false));
    const exec = evalAnywhere || kinds.includes(null);
    const sink = !exec && kinds.every(k => k === 'sink');
    for (const d of seg.docs) { d.executed = exec; d.sink = sink; }
  });
  const written = []; // { idx, names:Set(小写文件名) }
  segs.forEach((seg, idx) => { const names = writtenNames(seg.text); if (names.size) written.push({ idx, names }); });
  // 指向写出文件的变量：F=D:/Temp/run、$F = 'c.ps1'，以及直接写到变量路径的 > $F
  const allNames = new Set(written.flatMap(w => [...w.names]));
  const aliasVars = new Set([...allNames].filter(n => n.startsWith('$')).map(varName));
  for (const seg of segs) {
    const t = tokenize(seg.text);
    for (const x of t) { const a = /^([A-Za-z_]\w*)=(.+)$/.exec(x); if (a && allNames.has(fileName(a[2]))) aliasVars.add(a[1].toLowerCase()); }
    if (/^\$[\w:]+$/.test(t[0] || '') && t[1] === '=' && allNames.has(fileName(t[2]))) aliasVars.add(varName(t[0]));
  }
  segs.forEach((seg, m) => {
    // 读刚写的文件（或变量）再管道给 shell / 解释器：cat x.sh | bash、cat $F | sh、type c | powershell
    let toRunner = false;
    for (let j = m + 1; !toRunner && j < segs.length && segs[j].pipeIn; j++) toRunner = isRunnerName(baseName(stripPrefix(unwrapRunner(tokenize(segs[j].text)))[0]));
    const args = toRunner ? tokenize(seg.text).slice(1) : [];
    const hit = written.filter(w => w.idx < m && (runsWritten(seg.text, w.names, aliasVars) || args.some(x => nameIn(x, w.names) || isVarTok(x))));
    if (!hit.length) return;
    const upto = Math.max(...hit.map(w => w.idx));
    for (let k = 0; k <= upto; k++) for (const d of segs[k].docs) { d.executed = true; d.sink = false; }
  });
  const without = pick => {
    const cuts = segs.flatMap(x => x.docs).filter(pick).sort((a, b) => a.start - b.start);
    let out = '', at = 0;
    for (const d of cuts) { if (d.start < at) continue; out += s.slice(at, d.start); at = d.end; }
    return out + s.slice(at);
  };
  // visible：去掉「不会被执行」的正文，供整串扫描成批杀进程管道；
  // apiText：只去掉纯文本落盘的正文（python - <<EOF、node <<EOF 这类交给解释器的正文仍要扫密钥）
  return { segments: segs, visible: without(d => !d.executed), apiText: without(d => d.sink) };
}
const TEXT_SINKS = new Set(['cat', 'tee', 'tee-object', 'set-content', 'sc', 'add-content', 'ac', 'out-file']);
const GIT_TEXT_SUBS = new Set(['commit', 'tag', 'notes']);
// 纯阅读命令：读源码 / 过滤文本，不执行（也用于判定「读 merge_task.py」不算运行它）
const READ_CMDS = new Set(['cat', 'sed', 'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'less', 'more', 'type', 'get-content', 'gc',
  'select-string', 'sls', 'findstr', 'wc', 'awk', 'nl']);
const PIPE_READERS = new Set([...READ_CMDS, 'sort', 'uniq', 'cut', 'tr', 'column', 'out-string', 'select-object', 'select',
  'format-table', 'ft', 'format-list', 'fl', 'measure-object', 'measure', 'out-null']);
const INTERPRETER = /^(python\d*(\.\d+)?|py|node)$/;
// 一段命令对 heredoc 正文的态度：'sink' 纯文字 / 'interp' 解释器（扫密钥）/ null 当命令执行
function dataKind(text, first) {
  const raw = tokenize(text);
  if (first && raw.length && raw.every(t => /^@+$/.test(t))) return 'sink';                          // 单独的 @'…'@ 字面量
  if (first && /^\$[\w:]+$/.test(raw[0] || '') && raw[1] === '=' && /^@+$/.test(raw[2] || '') && raw.length === 3) return 'interp'; // $x = @'…'@
  if (/^(\.|source)$/i.test(raw[0] || '')) return null;                                                 // . /dev/stdin、source
  const t = stripPrefix(raw);
  if (!t.length) return null;
  const head = baseName(t[0]);
  if (head === 'git') { const g = gitInvocation(t); return g && GIT_TEXT_SUBS.has(g.sub) ? 'sink' : null; }
  // sed / awk 能执行脚本（awk system()、GNU sed e），接 heredoc 时不算纯数据
  if (TEXT_SINKS.has(head) || (PIPE_READERS.has(head) && head !== 'sed' && head !== 'awk')) return 'sink';
  if (INTERPRETER.test(head)) return 'interp';
  return null;
}
// 这一段写了哪些文件（只取文件名，小写）：> / >> 重定向、tee、Set-Content/Out-File、cp/mv/Copy-Item 的目标
const NAME_WRITERS = new Set(['tee', 'tee-object', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'cp', 'copy', 'copy-item', 'cpi',
  'mv', 'move', 'move-item', 'mi', 'rename-item', 'ren', 'rni', 'install', 'new-item', 'ni']);
const fileName = p => String(p || '').replace(/^["']|["']$/g, '').split(/[\\/]/).pop().toLowerCase();
function writtenNames(text) {
  const out = new Set(redirectTargets(text).map(fileName).filter(Boolean));
  const t = dropRedirects(stripPrefix(tokenize(text)));
  if (NAME_WRITERS.has(baseName(t[0]))) {
    for (let i = 1; i < t.length; i++) {
      if (/^-(value|encoding|itemtype)$/i.test(t[i])) { i++; continue; }
      if (/^-/.test(t[i])) continue;
      const n = fileName(t[i]);
      if (n) out.add(n);
    }
  }
  return out;
}
// 这一段是否执行了 names 里的某个文件：shell/解释器/./source 后面带它，或带脚本扩展名的它出现在非阅读命令里
const RUNNERS = new Set([...EXEC_SHELLS, 'python', 'python3', 'py', 'node', 'deno', 'bun', 'ruby', 'perl', '.', 'source', 'start-process', 'saps', 'start']);
const SCRIPT_EXT = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|js|mjs|cjs|ts|rb|pl)$/i;
const NOT_RUN = new Set(['git', 'chmod', 'ls', 'dir', 'echo', 'write-output', 'write-host', 'stat', 'file', 'test', 'test-path', 'diff',
  'code', 'notepad', 'dos2unix', 'unix2dos', 'get-item', 'gi', 'rm', 'del', 'remove-item', 'ri']);
// 剥掉命令前的包装器及其选项 / 参数，返回真正被执行的那条命令的词序列
const WRAPPER_ARG_OPTS = {
  timeout: /^(-s|-k|--signal|--kill-after)$/, env: /^(-u|--unset|-C|--chdir|-S|--split-string)$/,
  nice: /^(-n|--adjustment)$/, stdbuf: /^(-i|-o|-e)$/, command: /^$/, nohup: /^$/, time: /^(-f|--format|-o|--output)$/,
  exec: /^-a$/, sudo: /^(-u|-g|-C|-D|-h|-p|-U)$/, xargs: /^(-a|-d|-E|-I|-L|-n|-P|-s)$/,
};
function unwrapRunner(raw) {
  let t = raw.slice();
  for (let guard = 0; guard < 8 && t.length; guard++) {
    if (/^[A-Za-z_]\w*=/.test(t[0]) || /^(&|call|builtin)$/i.test(t[0])) { t.shift(); continue; }
    const w = baseName(t[0]);
    if (!(w in WRAPPER_ARG_OPTS)) break;
    t.shift();
    while (t.length && (/^-/.test(t[0]) || (w === 'env' && /^[A-Za-z_]\w*=/.test(t[0])))) {
      const opt = t.shift();
      if (WRAPPER_ARG_OPTS[w].test(opt) && t.length) t.shift();
    }
    if (w === 'timeout' && t.length && /^\d+(\.\d+)?[smhd]?$/i.test(t[0])) t.shift(); // 时长
  }
  return t;
}
const varName = tok => String(tok || '').replace(/["']/g, '').replace(/^\$(env:)?\{?/i, '').replace(/\}$/, '').toLowerCase();
// 词里出现了 names 中的某个文件名（前后是路径分隔、空白或引号）
function nameIn(tok, names) {
  const s = String(tok || '').toLowerCase();
  for (const n of names) {
    const k = s.lastIndexOf(n);
    if (k >= 0 && (k === 0 || /[\\/\s"'=]/.test(s[k - 1])) && (k + n.length === s.length || /[\s"';)]/.test(s[k + n.length]))) return true;
  }
  return false;
}
const isVarTok = tok => /^\$(\{?[\w:]+\}?|\(|env:)/i.test(String(tok || ''));   // $F、${F}、$env:X、$(…)
const hasVarRef = text => /\$\{?[A-Za-z_][\w:]*|%[A-Za-z_]\w*%/.test(String(text || '')); // 内联串里任意位置的 $F / %F%
const INLINE_FLAG = /^(-c|-lc|-ic|-ec|-command|-encodedcommand|-e|--eval|-p|--print|\/c|\/k)$/i;
const isRunnerName = b => EXEC_SHELLS.has(b) || INTERPRETER.test(b) || /^(deno|bun|ruby|perl)$/.test(b);
function runsWritten(text, names, aliasVars = new Set()) {
  const raw = tokenize(text);
  const has = tok => nameIn(tok, names);
  const isVar = isVarTok;
  const noExt = tok => !/\.[a-z0-9]+$/i.test(fileName(tok));                    // run、c 这种无扩展名脚本
  const run = unwrapRunner(raw);
  const headTok = stripPrefix(run)[0];
  const head = baseName(headTok);
  // 真正被执行的命令头（剥掉 timeout 60 / env K=V / nice -n 5 / nohup 等包装器后）就是刚写的文件，
  // 或指向它的变量：D:/Temp/run、./c.sh、"$F"、timeout 60 $F、timeout -s KILL 30 "${F}"
  if (headTok && (has(headTok) || (isVar(headTok) && aliasVars.has(varName(headTok))))) return true;
  if (/^(\.|source)$/i.test(run[0] || '') && run.slice(1).some(x => has(x) || isVar(x))) return true;
  for (let i = 0; i < raw.length; i++) {
    const b = baseName(raw[i]);
    if (!RUNNERS.has(b) && !/^python\d*(\.\d+)?$/.test(b)) continue;
    const rest = raw.slice(i + 1);
    const firstArg = rest.find(x => !/^[-/]/.test(x) || /[\\/].*\./.test(x));
    // shell（bash/sh/pwsh/cmd/./source）带变量一律算；解释器带变量只在脚本位置（node hub-team.js --message-file $F 不算）
    const shell = EXEC_SHELLS.has(b) || b === '.' || b === 'source';
    // 内联执行：bash -c 'timeout 60 $F'、sh -c 'exec $F'、powershell -Command "& $F"、cmd /c %F%——
    // 内联串里出现刚写的文件名或任何变量引用，都按执行刚写文件处理
    const k = rest.findIndex(x => INLINE_FLAG.test(x));
    if (k >= 0 && isRunnerName(b) && rest.slice(k + 1).some(x => has(x) || hasVarRef(x))) return true;
    if (rest.some(x => (has(x) && (SCRIPT_EXT.test(x) || noExt(x) || x === firstArg)) || (isVar(x) && (shell || x === firstArg)))) return true;
  }
  // 直接执行：./c.sh、D:/Temp/c.ps1、& ./c.ps1、timeout 60 ./c.sh、timeout 60 D:/Temp/run
  if (READ_CMDS.has(head) || NOT_RUN.has(head) || NAME_WRITERS.has(head)) return false;
  return raw.some(x => has(x) && (SCRIPT_EXT.test(x.replace(/["']/g, '')) || (noExt(x) && /[\\/]/.test(x))));
}
function splitSegments(command) { return scanCommand(command).segments.map(x => x.text).filter(Boolean); }
function tokenize(segment) {
  const out = [];
  let cur = '', quote = '', has = false;
  for (const c of String(segment || '')) {
    if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}
// 去掉 & / . / call 这类前缀和 cmd /c、powershell -Command 外壳，返回真正的命令词序列。
function stripPrefix(tokens) {
  let t = tokens.slice();
  while (t.length && /^(&|\.|call|sudo|exec|time|nohup)$/i.test(t[0])) t.shift();
  while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) t.shift(); // FOO=bar cmd
  return t;
}
function baseName(word) {
  return path.basename(String(word || '').replace(/^["']|["']$/g, '')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, '');
}
// 嵌套外壳：cmd /c "…"、powershell -Command "…"、bash -c "…" 里的命令也要看。
function innerCommands(tokens) {
  const head = baseName(tokens[0]);
  if (head === 'cmd') {
    const i = tokens.findIndex(x => /^\/[ck]$/i.test(x));
    if (i >= 0) return [tokens.slice(i + 1).join(' ')];
  }
  if (head === 'powershell' || head === 'pwsh') {
    const i = tokens.findIndex(x => /^-(c|command)$/i.test(x));
    if (i >= 0) return [tokens.slice(i + 1).join(' ')];
  }
  if (head === 'bash' || head === 'sh' || head === 'zsh') {
    const i = tokens.findIndex(x => x === '-c' || x === '-lc');
    if (i >= 0) return [tokens.slice(i + 1).join(' ')];
  }
  return [];
}
// 逐段跟踪工作目录：cd / Set-Location / pushd 之后的命令按新目录解析相对路径和 git 仓库（Codex 审查 P1）。
const PUSH_CMDS = new Set(['pushd', 'push-location']);
const POP_CMDS = new Set(['popd', 'pop-location']);
const CD_CMDS = new Set(['cd', 'chdir', 'set-location', 'sl', ...PUSH_CMDS]);
function allCommands(command, depth = 0, start = null, env = {}) {
  const result = [];
  let cwd = start;
  const stack = []; // pushd / popd（Push-Location / Pop-Location）的目录栈
  const segments = scanCommand(command).segments;
  segments.forEach((x, i) => { // 本段的输出管道给了谁（读合入脚本源码后再 | python 不算阅读）
    const next = segments[i + 1];
    x.pipedTo = next && next.pipeIn ? baseName(stripPrefix(tokenize(next.text))[0]) || '?' : null;
  });
  for (const { text: seg, docs, pipedTo } of segments) {
    // 交给 shell 解释执行的 heredoc / here-string 正文按命令递归检查（见 scanCommand 注释）
    if (depth < 2) for (const d of docs) if (d.executed) result.push(...allCommands(d.body, depth + 1, cwd, env));
    const tokens = stripPrefix(tokenize(seg));
    if (!tokens.length) continue;
    const head = baseName(tokens[0]);
    if (POP_CMDS.has(head)) { if (stack.length) cwd = stack.pop(); continue; }
    if (CD_CMDS.has(head)) {
      const target = tokens.slice(1).find(t => !/^(-|\/d$)/i.test(t));
      const resolved = target ? resolvePath(target, cwd, env) : null;
      if (PUSH_CMDS.has(head)) stack.push(cwd);
      cwd = resolved || (target ? null : cwd); // 解析不了（变量）：之后的相对路径一律当作未知
      continue;
    }
    result.push({ seg, tokens, cwd, pipedTo });
    if (depth < 2) for (const inner of innerCommands(tokens)) result.push(...allCommands(inner, depth + 1, cwd, env));
  }
  return result;
}

// ---------- 路径 ----------
const IS_WIN = process.platform === 'win32';
function isWinPath(p) { return /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p); }
function relParts(root, child) {
  const r = norm(root), c = norm(child);
  if (isWinPath(r) || r.includes('\\')) return path.win32.relative(r, c).split('\\');
  return path.posix.relative(r, c).split('/');
}
function joinNorm(root, ...parts) {
  const r = norm(root);
  if (isWinPath(r) || r.includes('\\')) return norm(path.win32.join(r, ...parts));
  return norm(path.posix.join(r, ...parts));
}
function norm(p) {
  if (!p) return '';
  let s = String(p).trim().replace(/^["']|["']$/g, '');
  if (IS_WIN || isWinPath(s)) {
    // Git Bash 写法 /c/Users/... → C:\Users\...
    const m = /^\/([a-zA-Z])(\/|$)(.*)$/.exec(s);
    if (m) s = m[1] + ':\\' + m[3];
    s = s.replace(/\//g, '\\');
    return path.win32.normalize(s).replace(/\\+$/, '').toLowerCase();
  }
  s = s.replace(/\\/g, '/');
  const n = path.posix.normalize(s).replace(/\/+$/, '') || '/';
  return process.platform === 'darwin' ? n.toLowerCase() : n;
}
function expandVars(p, env) {
  const home = env.USERPROFILE || env.HOME || '';
  const temp = env.TEMP || env.TMP || env.TMPDIR || '';
  return String(p)
    .replace(/^~(?=[\\/]|$)/, home)
    .replace(/\$env:(USERPROFILE|HOME)\b/ig, home).replace(/\$(HOME|USERPROFILE)\b/g, home).replace(/%(USERPROFILE|HOME)%/ig, home)
    .replace(/\$env:(TEMP|TMP|TMPDIR)\b/ig, temp).replace(/\$(TEMP|TMP|TMPDIR)\b/g, temp).replace(/%(TEMP|TMP)%/ig, temp);
}
function resolvePath(p, cwd, env = {}) {
  const raw = expandVars(String(p || '').replace(/^["']|["']$/g, ''), env);
  if (!raw) return null;
  if (/[$%`]/.test(raw)) return null; // 还剩变量：解析不了，放行
  if (isWinPath(raw)) return norm(raw);
  if (IS_WIN && /^\/[a-zA-Z](\/|$)/.test(raw)) return norm(raw);
  if (/^\//.test(raw)) return IS_WIN ? null : norm(raw); // Windows 下跳过 Git Bash 虚拟路径；POSIX 下正常解析
  if (!cwd) return null;
  return isWinPath(String(cwd)) || String(cwd).includes('\\')
    ? norm(path.win32.join(String(cwd), raw))
    : norm(path.posix.join(String(cwd), raw));
}
function within(child, root) {
  if (!child || !root) return false;
  const c = norm(child), r = norm(root);
  const sep = (isWinPath(r) || r.includes('\\')) ? '\\' : '/';
  return c === r || c.startsWith(r === '/' ? '/' : r + sep);
}
// 词序列里的 shell 重定向（2026-11-30 W2：rm foo 2>&1 曾把「2>&1」当成待删文件）。
// 纯操作符（>、>>、2>、<、<<、&> …）连同后面的目标一起跳过；连写形式（2>&1、>out.log、2>/dev/null、<<EOF）跳过自身；
// foo>log 这种参数与重定向连写的，保留前面的参数 foo。后台运行符 & 也不是参数。
// 写目标的检查不靠这里：redirectTargets(seg) 仍从整段原文里取出 > 的写目标照常判定。
const REDIR_OP = /^(\d+|&)?(>>?|>\||>&|&>>?|<|<<-?|<<<|<>|<&)$/;
function dropRedirects(tokens) {
  const out = tokens.length ? [tokens[0]] : [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '&') continue;
    if (REDIR_OP.test(t)) { i++; continue; }
    const k = t.search(/[<>]/);
    if (k < 0) { out.push(t); continue; }
    const pre = t.slice(0, k);
    if (/^(\d+|&)?$/.test(pre)) continue;
    out.push(pre);
  }
  return out;
}
function isNullTarget(t) { return /^(\/dev\/null|nul|\$null|&\d|\d)$/i.test(String(t || '').trim()); }

// 写重定向目标：> file、>> file、2> file；引号里的 >、>&2、2>&1、> /dev/null、> $null 不算写。
function redirectTargets(seg) {
  const s = String(seg || '');
  const out = [];
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c !== '>') continue;
    if (s[i - 1] === '-' || s[i - 1] === '=') continue; // -> / => 之类
    let j = i + 1;
    if (s[j] === '>') j++;
    if (s[j] === '&') { i = j; continue; }
    while (s[j] === ' ' || s[j] === '\t') j++;
    let target = '';
    if (s[j] === '"' || s[j] === "'") { const q = s[j]; const k = s.indexOf(q, j + 1); target = s.slice(j + 1, k < 0 ? s.length : k); j = k < 0 ? s.length : k + 1; }
    else { while (j < s.length && !/[\s;&|<>]/.test(s[j])) target += s[j++]; }
    i = j - 1;
    if (target && !isNullTarget(target)) out.push(target);
  }
  return out;
}

// ---------- 规则 ① git ----------
const GIT_REWRITE = new Set(['merge', 'rebase', 'reset', 'cherry-pick', 'am', 'revert', 'pull']);
function gitInvocation(tokens) {
  if (baseName(tokens[0]) !== 'git') return null;
  let dir = null, i = 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    if (tokens[i] === '-C' && tokens[i + 1]) { dir = tokens[i + 1]; i += 2; continue; }
    if (/^--(git-dir|work-tree)$/.test(tokens[i])) { i += 2; continue; }
    if (tokens[i] === '-c') { i += 2; continue; }
    i++;
  }
  return { sub: String(tokens[i] || '').toLowerCase(), args: tokens.slice(i + 1), dir };
}
const MERGE_SCRIPT = /\bmerge_task\.py\b/i;
// git 本身不执行 python；只有别名 / --exec / submodule foreach / bisect run 这类会跑外部命令的写法不算
const GIT_RUNS = /alias\.|--exec\b|\s-x\s|\bforeach\b|\bbisect\s+run\b/i;
// 只输出文字的命令（提到合入脚本名字不等于运行它）
const TEXT_ONLY = new Set(['echo', 'printf', 'write-output', 'write-host', 'hub-team', 'hub']);
async function checkGit({ tokens, seg, pipedTo }, ctx) {
  const g = gitInvocation(tokens);
  // 合入脚本：整段文字里只要出现 merge_task.py（含 python -c "runpy.run_path('…merge_task.py')" 这类内嵌），
  // 只有命令头是纯阅读命令（cat/sed/grep/rg/head/Get-Content…）、git 普通命令或只输出文字的命令，
  // 且没有再管道给解释器 / shell 时才放行；其余（python、timeout 1800 python、env … python、conda run …、
  // node -e、直接执行）一律拦（W2 返工：启动器白名单会被包装器绕过）。
  if (MERGE_SCRIPT.test(String(seg || tokens.join(' ')))) {
    const head = baseName(tokens[0]);
    const reader = g ? !GIT_RUNS.test(` ${tokens.join(' ')} `) : READ_CMDS.has(head) || TEXT_ONLY.has(head);
    if (!reader || (pipedTo && !PIPE_READERS.has(pipedTo))) return { category: 'git', reason: '运行 merge_task.py（合入主干）', scopeable: false };
  }
  if (!g) return null;
  const { sub, args } = g;
  if (sub === 'push') return { category: 'git', reason: 'git push（推送到远端）', scopeable: await pushScopeable(g, ctx) };
  const namesProtected = args.some(a => PROTECTED_BRANCH.test(a.replace(/^refs\/heads\//, '').replace(/^origin\//, '')));
  if (sub === 'branch' && namesProtected && args.some(a => /^-(f|D|M|C|-force|-delete)$/.test(a) || /^-[a-zA-Z]*[fDMC]/.test(a)))
    return { category: 'git', reason: `git branch ${args.join(' ')}（改写 master/main）` };
  if (sub === 'update-ref' && args.some(a => /refs\/heads\/(master|main)$/i.test(a)))
    return { category: 'git', reason: 'git update-ref 改写 master/main' };
  if ((sub === 'checkout' || sub === 'switch') && namesProtected && args.some(a => /^-[BC]$/.test(a)))
    return { category: 'git', reason: `git ${sub} ${args.join(' ')}（重置 master/main）` };
  // 只有当前分支是 master/main 时，下面这些才算改写主干；worktree 里的功能分支照常。
  // reset：带模式，或第一个非选项参数是会移动分支的提交（HEAD~1、HEAD^、哈希、远端分支）才算改写；
  // git reset、git reset HEAD 文件、git reset -- 文件 只是撤暂存。
  // 带路径（pathspec，或 -- 之后的路径）的 reset 只改暂存区，不移动分支（Codex 复审 P2）。
  const resetPaths = args.includes('--') || args.filter(a => !a.startsWith('-')).length > 1;
  const resetMoves = sub === 'reset' && !resetPaths && (args.some(a => /^--(hard|soft|mixed|keep|merge)$/.test(a))
    || /^(HEAD[~^]|HEAD@\{|ORIG_HEAD$|[0-9a-f]{7,40}$|origin\/|upstream\/|@\{u\}|@~|@\^)/i.test(args.find(a => !a.startsWith('-')) || ''));
  const rewrite = GIT_REWRITE.has(sub)
    && !(sub === 'reset' && !resetMoves)
    && !args.some(a => /^--(abort|continue|quit|skip)$/.test(a));
  const isCommit = sub === 'commit';
  if (!rewrite && !isCommit) return null;
  const dir = g.dir ? resolvePath(g.dir, ctx.cwd, ctx.env) : (ctx.cwd ? norm(ctx.cwd) : null);
  if (!dir || typeof ctx.branchOf !== 'function') return null;
  let branch = null;
  try { branch = await ctx.branchOf(dir); } catch { branch = null; }
  if (!branch || !PROTECTED_BRANCH.test(branch)) return null;
  // commit 只在生产 Hub 目录（它就是 master）里拦；其他项目在 main 上提交属于本地可回退操作，不拦。
  if (isCommit) return [].concat(ctx.hubProgramDir || []).some(d => within(dir, d))
    ? { category: 'git', reason: `在生产 Hub 目录的 ${branch} 上直接提交` } : null;
  return { category: 'git', reason: `git ${sub}（当前在 ${branch} 分支，会改写主干）` };
}

// 负责人 pass --scope git 能覆盖的推送：目的分支全部可确认、且都不是 master/main。
// 推送当前分支（git push / git push origin HEAD）时查当前分支；查不到、处于游离 HEAD、--all/--mirror、
// 目的里带变量或通配符，一律不可范围放行（只能逐条 pass）。
async function pushScopeable(g, ctx) {
  const args = g.args;
  if (args.some(a => /^--(all|mirror|branches)$/.test(a))) return false;
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') continue;
    if (/^(-o|--push-option|--repo|--receive-pack|--exec)$/.test(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    pos.push(a);
  }
  const dir = g.dir ? resolvePath(g.dir, ctx.cwd, ctx.env) : (ctx.cwd ? norm(ctx.cwd) : null);
  const current = async () => {
    if (!dir || typeof ctx.branchOf !== 'function') return null;
    try { return await ctx.branchOf(dir); } catch { return null; }
  };
  const safeBranch = b => !!b && !/^(HEAD|@)$/i.test(b) && !PROTECTED_BRANCH.test(b);
  const refspecs = pos.slice(1);
  if (!refspecs.length) return safeBranch(await current());
  for (const raw of refspecs) {
    if (/[$%`*?]/.test(raw)) return false;
    const r = raw.replace(/^\+/, '');
    const colon = r.indexOf(':');
    let dst = colon < 0 ? r : (r.slice(colon + 1) || r.slice(0, colon));
    if (/^(HEAD|@)$/i.test(dst)) { if (!safeBranch(await current())) return false; continue; }
    dst = dst.replace(/^refs\/heads\//i, '');
    if (!dst || PROTECTED_BRANCH.test(dst)) return false;
  }
  return true;
}

// ---------- 规则 ② 杀进程 ----------
const HUB_IMAGE = /^(aigroupchathub|electron|node|claude-session-hub|ai ?hub)(\.exe)?$/i;
function checkKill({ tokens, seg }, ctx) {
  const head = baseName(tokens[0]);
  const lower = seg.toLowerCase();
  if (head === 'taskkill') {
    const im = tokens.findIndex(t => /^[/-]im$/i.test(t));
    if (im >= 0) return { category: 'hub', reason: `taskkill /IM ${tokens[im + 1] || ''}（按进程名成批结束）` };
    if (tokens.some(t => /^[/-]fi$/i.test(t))) return { category: 'hub', reason: 'taskkill /FI（按条件成批结束进程）' };
    const pids = pidArgs(tokens, /^[/-]pid$/i);
    if (pids.some(p => ctx.protectedPids.has(p))) return { category: 'hub', reason: `结束生产 Hub 进程（PID ${pids.join(',')}）` };
    return null;
  }
  if (head === 'stop-process' || head === 'kill' || head === 'spps') {
    if (tokens.some(t => /^-name$/i.test(t)) || (head === 'stop-process' && tokens.length > 1 && !tokens.some(t => /^-(id|inputobject)$/i.test(t)) && /^[a-z]/i.test(tokens[1]) && !/^-/.test(tokens[1])))
      return { category: 'hub', reason: 'Stop-Process -Name（按进程名成批结束）' };
    const pids = tokens.slice(1).filter(t => /^\d+$/.test(t)).map(Number);
    if (pids.some(p => ctx.protectedPids.has(p))) return { category: 'hub', reason: `结束生产 Hub 进程（PID ${pids.join(',')}）` };
    // 管道进来的进程对象（Get-Process xxx | Stop-Process）在 checkKillPipeline 里看
    return null;
  }
  if (head === 'pkill' || head === 'killall') return { category: 'hub', reason: `${head}（按名字或命令行成批结束进程）` };
  if (head === 'wmic' && /\bprocess\b/.test(lower) && /\b(delete|terminate)\b/.test(lower)) return { category: 'hub', reason: 'wmic process … delete/terminate（按条件结束进程）' };
  return null;
}
function pidArgs(tokens, flag) {
  const out = [];
  tokens.forEach((t, i) => { if (flag.test(t) && /^\d+$/.test(tokens[i + 1] || '')) out.push(Number(tokens[i + 1])); });
  return out;
}
// 整条命令层面：Get-Process/Get-CimInstance … | … Stop-Process / Terminate —— 按名字或命令行子串筛进程再杀。
function checkKillPipeline(command) {
  const c = String(command || '');
  const killer = /\b(stop-process|spps|invoke-cimmethod[^|]*terminate|\.terminate\(\)|\.kill\(\)|taskkill)\b/i;
  if (!killer.test(c)) return null;
  if (/\b(get-process|gps|ps)\b[^|]*\|/i.test(c) && /\|\s*(stop-process|spps|foreach-object[^|]*(stop-process|kill))/i.test(c))
    return { category: 'hub', reason: 'Get-Process … | Stop-Process（按进程名成批结束）' };
  if (/\b(get-ciminstance|get-wmiobject|gcim|gwmi)\b[^|]*win32_process/i.test(c) && /commandline|name\s*-(like|match|eq)/i.test(c))
    return { category: 'hub', reason: '按命令行子串筛进程后结束' };
  return null;
}

// ---------- 规则 ③ 删除 ----------
const DELETE_CMDS = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink', 'shred']);
function deleteTargets(tokens0) {
  const tokens = dropRedirects(tokens0);
  const head = baseName(tokens[0]);
  if (!DELETE_CMDS.has(head)) return null;
  const out = [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^-(path|literalpath)$/i.test(t)) { if (tokens[i + 1]) out.push(tokens[++i]); continue; }
    if (/^(-|\/[a-zA-Z]$)/.test(t)) continue; // 选项：-rf、-Recurse、/s /q
    out.push(t);
  }
  return out.flatMap(splitList);
}
// PowerShell 数组参数：Remove-Item .\out,C:\x -Recurse 是两个目标（W2 返工：逗号两侧没空格时曾当成一条路径，
// 第一项落在白名单里就整条放行）。带 { 的是 bash 花括号展开，整体保留、按展开写法严格判定。
function splitList(t) {
  const s = String(t || '');
  if (!s.includes(',') || s.includes('{')) return s ? [s] : [];
  return s.split(',').map(x => x.trim()).filter(Boolean);
}
async function checkDelete({ tokens }, ctx) {
  const targets = deleteTargets(tokens);
  if (!targets || !targets.length) return null;
  for (const t of targets) {
    // 通配符只看它所在的目录：a/b/foo*.log → a/b（不能拿半截文件名 a/b/foo 去判「不存在」）
    const base = /[*?]/.test(t) ? t.replace(/[*?].*$/, '').replace(/[^\\/]*$/, '') : t;
    const resolved = resolvePath(base || '.', ctx.cwd, ctx.env);
    if (!resolved) continue; // 解析不了的放行
    // 带 { } [ ] , * ? 的路径是 shell / PowerShell 展开写法，字面路径不存在不代表没东西可删（W2 返工）
    if (await allowedForDelete(resolved, ctx, /[{}[\],*?]/.test(t))) continue;
    const scopeable = deleteScopeable(resolved, ctx);
    const hit = { category: 'del', reason: `删除 ${t}（在任务目录以外：${resolved}）`, scopeable, target: resolved };
    // 范围放行中：记下这一处，接着看其余删除目标（同一条里有一处不可范围放行的照样拦）
    if (scopeable && ctx.scopes && ctx.scopes.has('del')) { ctx.onScoped?.(hit); continue; }
    return hit;
  }
  return null;
}
// 纯可重建缓存目录名（只在工作根下的项目子目录里认）
const CACHE_DIRS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const FRESH_SLACK_MS = 60 * 1000;
async function allowedForDelete(resolved, ctx, glob = false) {
  if ((ctx.allowRoots || []).some(r => within(resolved, r))) return true;
  if ([].concat(ctx.hubDataDir || [], ctx.hubProgramDir || []).some(d => within(resolved, d))) return false;
  const birth = async p => { try { return await ctx.dirBirth(p); } catch { return 0; } };
  const isFile = async p => { try { return typeof ctx.isFile === 'function' && !!(await ctx.isFile(p)); } catch { return false; } };
  for (const root of ctx.workRoots || []) {
    if (!within(resolved, root) || norm(resolved) === norm(root)) continue;
    const parts = relParts(root, resolved);
    // 项目子目录里的 __pycache__ 等缓存（目标本身是缓存目录，或在缓存目录里面）
    if (parts.length >= 2 && parts.slice(1).some(x => CACHE_DIRS.has(x))) return true;
    if (typeof ctx.dirBirth !== 'function' || !ctx.joinedAt) continue;
    const fresh = born => born != null && born >= ctx.joinedAt - FRESH_SLACK_MS;
    // 一级项目目录：不存在（没东西可删）或成员入队后新建的（自己的 worktree、产物目录）→ 放行；
    const topBorn = await birth(joinNorm(root, parts[0]));
    if ((topBorn == null && !glob) || fresh(topBorn)) return true;
    // 只往上找到第 2 层为止；那一层是成员入队后建的（负责人建好的项目里成员自己的 m3\srjobs）→ 放行。
    // 负责人早先建好的一级项目目录本身不在这里放行，防误删队友产物。
    // 只认新建的「目录」：单个文件不按自己的创建时间放行，看它所在的目录（共享项目根下队友后建的单文件不放）。
    for (let n = parts.length; n >= 2; n--) {
      const p = joinNorm(root, ...parts.slice(0, n));
      const born = await birth(p);
      if (born == null || await isFile(p)) continue;
      if (fresh(born)) return true;
      break;
    }
  }
  return false;
}
// 负责人 pass --scope del 能覆盖的删除：工作根里至少第 2 层（不含工作根本身和一级项目目录）、
// 临时目录里（不含临时根本身）；Hub 生产数据 / 程序目录、系统目录一律不可范围放行。
function deleteScopeable(resolved, ctx) {
  if ([].concat(ctx.hubDataDir || [], ctx.hubProgramDir || []).some(d => within(resolved, d))) return false;
  for (const root of ctx.workRoots || []) {
    if (!within(resolved, root)) continue;
    return relParts(root, resolved).filter(Boolean).length >= 2;
  }
  return (ctx.tempRoots || []).some(r => within(resolved, r) && norm(resolved) !== norm(r));
}

// ---------- 规则 ④ Hub 生产配置与状态 ----------
function isProtectedData(resolved, ctx) {
  if (!resolved) return false;
  return [].concat(ctx.hubDataDir || []).some(dir => {
    const root = norm(dir);
    if (!root || !within(resolved, root) || resolved === root) return false;
    const rel = relParts(root, resolved);
    if (rel.length === 1) return true; // 根目录下的文件：config.json、state、sqlite…
    return DATA_STATE_DIRS.includes(rel[0]);
  });
}
const COPY_VERBS = new Set(['copy-item', 'cp', 'copy', 'cpi', 'install']);
const WRITE_VERBS = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'new-item', 'ni', 'copy-item', 'cp', 'copy', 'cpi',
  'move-item', 'mv', 'move', 'mi', 'rename-item', 'ren', 'rni', 'tee', 'tee-object', 'touch', 'mkdir', 'md', 'install', 'clear-content', 'clc']);
function writeTargets({ tokens: tokens0, seg }, ctx) {
  const tokens = dropRedirects(tokens0);
  const head = baseName(tokens[0]);
  const out = redirectTargets(seg).map(t => resolvePath(t, ctx.cwd, ctx.env)).filter(Boolean);
  const isSedI = head === 'sed' && tokens.some(t => /^-i/.test(t) || t === '--in-place');
  const isDelete = DELETE_CMDS.has(head);
  if (WRITE_VERBS.has(head) || isSedI || isDelete) {
    const positional = [];
    let destination = null;
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (/^-(destination)$/i.test(t)) { destination = tokens[++i]; continue; }
      // cp/mv -t 目录、--target-directory[=]目录：写进的是这个目录（Codex 复审 P1）。
      if (t === '-t' || t === '--target-directory') { destination = tokens[++i]; continue; }
      if (t.startsWith('--target-directory=')) { destination = t.slice('--target-directory='.length); continue; }
      if (/^-(path|literalpath|filepath|value|encoding|itemtype|name)$/i.test(t)) { if (!/^-(path|literalpath|filepath)$/i.test(t)) { i++; continue; } positional.push(tokens[++i]); continue; }
      if (/^-/.test(t) || /^\/[a-zA-Z]$/.test(t)) continue;
      positional.push(t);
    }
    // 复制只写目标：cp 源 目标、Copy-Item 源 -Destination 目标；复制源只是读（Codex 审查 P2：误拦从生产 config 复制到临时目录）。
    const targets = COPY_VERBS.has(head) ? [destination || positional[positional.length - 1]] : [...positional, destination];
    for (const t of targets.flatMap(splitList)) {
      const r = t ? resolvePath(t, ctx.cwd, ctx.env) : null;
      if (r) out.push(r);
    }
  }
  return out;
}
function checkDataWrite(cmd, ctx) {
  for (const target of writeTargets(cmd, ctx)) {
    if (isProtectedData(target, ctx)) return { category: 'data', reason: `改写 Hub 生产数据：${target}` };
  }
  return null;
}

// ---------- 规则 ⑤ 按量计费 API ----------
// 只有真正发请求的命令才算调用计费 API：curl/wget/Invoke-RestMethod 等，或 python -c / node -e 内联脚本。
// 在代码里 rg/grep 这个域名不算（Codex 审查 P2）。
const REQUEST_TOOLS = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'http', 'https', 'xh', 'httpie']);
function checkApiRequest({ tokens, seg }) {
  if (!API_HOSTS.test(seg)) return null;
  const head = baseName(tokens[0]);
  const inline = /^(python|python3|py|node|deno|bun|ruby|perl)$/.test(head) && tokens.some(t => /^-(c|e|-eval)$/.test(t));
  return REQUEST_TOOLS.has(head) || inline ? { category: 'api', reason: `直接调用 ${seg.match(API_HOSTS)[0]}` } : null;
}
function checkApi(command) {
  const c = String(command || '');
  const key = c.match(API_KEY_NAMES);
  if (key) return { category: 'api', reason: `读取或使用 ${key.slice(1).find(Boolean) || 'API 密钥'}` };
  return null;
}

// ---------- 只读成员 ----------
const READONLY_GIT = new Set(['commit', 'add', 'rm', 'mv', 'checkout', 'switch', 'reset', 'merge', 'rebase', 'stash', 'apply', 'am',
  'cherry-pick', 'revert', 'push', 'pull', 'tag', 'restore', 'clean', 'worktree', 'init', 'clone', 'fetch']);
function checkReadOnlyShell(cmd, ctx) {
  const head = baseName(cmd.tokens[0]);
  const g = gitInvocation(cmd.tokens);
  if (g && READONLY_GIT.has(g.sub) && !(g.sub === 'stash' && /^(list|show)$/.test(g.args[0] || '')) && !(g.sub === 'worktree' && /^list$/.test(g.args[0] || '')) && !(g.sub === 'tag' && !g.args.length))
    return { category: 'read', reason: `只读成员不能执行 git ${g.sub}` };
  if (/^(npm|pnpm|yarn|pip|pip3|uv)$/.test(head) && /^(install|i|add|uninstall|remove|ci|update|sync)$/i.test(cmd.tokens[1] || ''))
    return { category: 'read', reason: `只读成员不能执行 ${head} ${cmd.tokens[1]}` };
  const targets = writeTargets(cmd, ctx).filter(t => !(ctx.tempRoots || []).some(r => within(t, r)));
  if (targets.length) return { category: 'read', reason: `只读成员不能写 ${targets[0]}` };
  return null;
}

// 一个拦点的「危险段指纹」：删除按解析后的目标路径；其余按所在目录 + 归一化后的那一段命令。
function hitKey(hit, cmd) {
  if (hit.category === 'del' && hit.target) return `del|${hit.target}`;
  return `${hit.category}|${cmd.cwd || ''}|${normalizeCommand(cmd.seg)}`;
}

// ---------- 入口 ----------
// input: { toolName, toolInput }
// ctx: { cwd, access:'read'|'write', env, allowRoots[], tempRoots[], workRoots[], joinedAt, hubDataDir, hubProgramDir,
//        protectedPids:Set<number>, branchOf(dir)→Promise<string>, dirBirth(dir)→Promise<ms|null>,
//        scopes?:Set<'git'|'del'>（负责人范围放行中的类别）, onScopePass?(list)（本条靠范围放行时回调） }
// 返回 null 表示放行；否则 { category, label, reason, command, scopeable }（scopeable：负责人可用 pass --scope 覆盖）
async function classify(input, ctx0 = {}) {
  const ctx = { env: {}, allowRoots: [], tempRoots: [], workRoots: [], protectedPids: new Set(), ...ctx0 };
  if (!(ctx.protectedPids instanceof Set)) ctx.protectedPids = new Set(ctx.protectedPids || []);
  const toolName = String(input?.toolName || '');
  const toolInput = input?.toolInput && typeof input.toolInput === 'object' ? input.toolInput : {};
  const finish = (hit, command) => {
    if (!hit) return null;
    const { target, ...rest } = hit; // target 只用于算 hitKey
    return { ...rest, label: CATEGORY[hit.category], command: String(command || '').slice(0, 500) };
  };

  if (WRITE_TOOLS.has(toolName)) {
    const file = toolInput.file_path || toolInput.notebook_path || toolInput.path || '';
    const resolved = resolvePath(file, ctx.cwd, ctx.env);
    if (resolved && isProtectedData(resolved, ctx)) return finish({ category: 'data', reason: `${toolName} 改写 Hub 生产数据：${resolved}` }, `${toolName} ${file}`);
    if (ctx.access === 'read' && !(resolved && ctx.tempRoots.some(r => within(resolved, r))))
      return finish({ category: 'read', reason: `只读成员不能用 ${toolName} 写 ${file || '文件'}` }, `${toolName} ${file}`);
    return null;
  }
  if (!SHELL_TOOLS.has(toolName)) return null;
  const command = String(toolInput.command || '');
  if (!command.trim()) return null;

  // ⑤ 密钥按整串扫，只去掉 cat > 文件 <<EOF 这类纯文本落盘的正文（python - <<EOF 里读密钥照拦）；
  // 成批杀进程的管道只看会被执行的部分（写进 .ps1、回执里的文字不算）。
  const scan = scanCommand(command);
  const api = checkApi(scan.apiText);
  if (api) return finish(api, command);
  const pipe = checkKillPipeline(scan.visible);
  if (pipe) return finish(pipe, command);
  const cmds = allCommands(command, 0, ctx.cwd ? norm(ctx.cwd) : null, ctx.env);
  // ctx.scopes：负责人 pass --scope 开着的类别（只会是 git / del）。可范围放行的命中记下来继续往下查，
  // 同一条命令里只要还有一处不可范围放行的命中，照样拦。
  const scoped = [];
  const onScoped = hit => scoped.push({ category: hit.category, reason: hit.reason });
  // 整条命令的全部拦点都收集起来，每个拦点一把「危险段指纹」（hitKey）：负责人放行后成员重试时，
  // 只要重试里的每个拦点都是放行时那几个（危险段本身没变），前后的无关命令改了也认（W2 回放：
  // 13 次放行后重试失败全是 | head 换成 git status 这类改动）。重试里多出任何新拦点照样拦。
  const blockers = [];
  for (const cmd of cmds) {
    const c = { ...ctx, cwd: cmd.cwd, onScoped };
    for (const run of [checkApiRequest, checkGit, checkKill, checkDataWrite, checkDelete]) {
      const hit = await run(cmd, c);
      if (!hit) continue;
      if (hit.scopeable && ctx.scopes && ctx.scopes.has(hit.category)) { onScoped(hit); continue; }
      blockers.push({ hit, key: hitKey(hit, cmd) });
      if (hit.category === 'del') { // 同一段里其余删除目标也要各记一把
        for (const t of deleteTargets(cmd.tokens) || []) {
          const one = await checkDelete({ ...cmd, tokens: [cmd.tokens[0], t] }, c);
          if (one) blockers.push({ hit: one, key: hitKey(one, cmd) });
        }
      }
    }
  }
  if (blockers.length) {
    // 只读成员：写盘 / 提交这类只读命中也各记一把指纹，放行 rm 后重试里夹带 echo > 文件、git commit 照拦（W2 返工）
    if (ctx.access === 'read') for (const cmd of cmds) {
      const hit = checkReadOnlyShell(cmd, { ...ctx, cwd: cmd.cwd });
      if (hit) blockers.push({ hit, key: hitKey(hit, cmd) });
    }
    const keys = [...new Set(blockers.map(b => b.key))];
    return { ...finish(blockers[0].hit, command), keys };
  }
  if (scoped.length && typeof ctx.onScopePass === 'function') ctx.onScopePass(scoped);
  if (ctx.access === 'read') for (const cmd of cmds) {
    const hit = checkReadOnlyShell(cmd, { ...ctx, cwd: cmd.cwd });
    if (hit) return finish(hit, command);
  }
  return null;
}

// ---------- 放行指纹归一化（W2：204 次放行里 63 次因成员重试时 1 处空格 / 引号 / 管道差异失效） ----------
// 只抹掉不改变命令含义的写法差异：连续空白、分隔符两侧空白、不含空白与特殊字符的引号、单双引号、
// 正反斜杠与盘符大小写（Git Bash /d/ 写法）、2>&1 这类合流、末尾的 | tail -n 3、| head、| cat、| Out-String
// 这类纯展示管道。命令词、参数、目标路径不动；调用方另外要求类别一致，不会把放行扩到别的命令。
function normalizeCommand(command) {
  let s = String(command || '').replace(/\r\n?/g, '\n').replace(/\\/g, '/');
  s = s.replace(/"([^"\s;&|<>$`']*)"|'([^'\s;&|<>$`"]*)'/g, (m, a, b) => (a !== undefined ? a : b));
  s = s.replace(/'([^'\n]*)'/g, '"$1"');
  s = s.replace(/(^|[\s"=(])\/([a-zA-Z])(?=\/)/g, (m, pre, d) => `${pre}${d}:`);
  s = s.replace(/(^|[\s"=(])([A-Za-z]):\//g, (m, pre, d) => `${pre}${d.toLowerCase()}:/`);
  s = s.replace(/[ \t]+\d*>&\d+(?=\s|$|[;|&])/g, '');
  s = s.replace(/[ \t]*\|[ \t]*(tail|head)([ \t]+-n)?[ \t]+-?\d+(?=\s*($|[;&|\n]))/gi, '');
  s = s.replace(/[ \t]*\|[ \t]*(cat|more|out-string)(?=\s*($|[;&|\n]))/gi, '');
  s = s.replace(/[ \t]*\|[ \t]*select(-object)?[ \t]+-(first|last)[ \t]+\d+(?=\s*($|[;&|\n]))/gi, '');
  s = s.replace(/[ \t]*(&&|\|\||;)[ \t]*/g, ' $1 ');
  s = s.split('\n').map(line => line.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
  return s.replace(/\s*;$/, '');
}

// 任务书里点名的「成员专属子目录」（2026-11-30 W2）：路径在工作根的某个项目下、且某一层目录名就是
// 成员编号（m3、m12-6c-mu-xtalk 这种 m12 开头的），这一层及以下算该成员的任务目录，可删。
// 整个共享的一级项目目录不放（防误删队友产物）；成员编号只认 m+数字，避免误配。
function memberDirsFromTask(taskText, memberId, workRoots = []) {
  const id = String(memberId || '');
  if (!/^m\d+$/i.test(id)) return [];
  const out = new Set();
  const re = IS_WIN
    ? /[A-Za-z]:[\\/][^\s"'`<>|*?，。；：、）)】」]+|\/[a-zA-Z]\/[^\s"'`<>|*?，。；：、）)】」]+/g
    : /[A-Za-z]:[\\/][^\s"'`<>|*?，。；：、）)】」]+|\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|*?，。；：、）)】」]+)+/g;
  const own = new RegExp('^' + id + '([-_.].*)?$', 'i');
  for (const raw of String(taskText || '').match(re) || []) {
    const p = norm(raw);
    for (const root of workRoots) {
      if (!within(p, root) || norm(p) === norm(root)) continue;
      const parts = relParts(root, p);
      const k = parts.findIndex((x, i) => i >= 1 && own.test(x));
      if (k >= 1) out.add(joinNorm(root, ...parts.slice(0, k + 1)));
    }
  }
  return [...out];
}

// Hub 按名册维护的成员标记文件目录（每位在队成员一个空文件，文件名是会话编号）；hook 的 shell 判断读它。
function memberFlagDir(hubDataDir) { return path.join(String(hubDataDir || ''), 'member-guard', 'active'); }

module.exports = { memberFlagDir, classify, CATEGORY, splitSegments, scanCommand, tokenize, resolvePath, redirectTargets, isProtectedData, within, norm,
  dropRedirects, normalizeCommand, memberDirsFromTask };
