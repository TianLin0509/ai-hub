const {
  ABS_PATH_RE,
  WINDOWS_FILE_PATH_RE,
  WINDOWS_PATH_TOKEN_RE,
  URL_RE,
} = require('./path-candidates.js');

// Markdown punctuation bounds relative paths; swallowing ` or [label]( breaks
// inline code and links before marked gets a chance to parse them.
// Try once at each token boundary. Without this boundary, a long paragraph
// without a slash retries the whole suffix at every character (quadratic).
const MARKDOWN_REL_PATH_RE = /(?<![^:*?"<>|\r\n\s：`()[\]])[\\/]*(?:[^\\/:*?"<>|\r\n\s：`()[\]]+[\\/]+)+[^\\/:*?"<>|\r\n\s：`()[\]]+\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])/g;

function _cloneGlobal(re) {
  return new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
}

function _escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Markdown 链接目标 [文字](file:///…) 按 CommonMark 在第一个不配对的右括号处结束（文件名里成对的括号保留）。
// 中文回复里右括号后面常直接跟中文、没有空格（1.3.0 复测：「创建 [a.txt](file:///…)（绝对路径：…）」），
// 不这样截，网址会把右括号和后文一起吞进占位符，链接解析不出来，卡片里原样露出 [..](..)。
// 反斜杠转义的括号（a\)b.md）是文件名的一部分、不算结束；只在它真当了链接地址（href）时去掉转义，
// 和 marked 原生解析一致；同一段出现在行内代码、代码块里时照原文显示，保留反斜杠（c2 审查）。
// 返回 { text: 原文里占的那段, href: 用作链接地址时的值 }。
function _markdownLinkDestination(url) {
  const unescape = text => text.replace(/\\([()])/g, '$1');
  let depth = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '\\' && (url[i + 1] === '(' || url[i + 1] === ')')) { i++; continue; }
    if (url[i] === '(') depth++;
    else if (url[i] === ')') {
      if (depth === 0) { const text = url.slice(0, i); return { text, href: unescape(text) }; }
      depth--;
    }
  }
  // 没找到收尾的右括号：多半后面跟着空格和链接标题（[a](file:///… "标题")），网址在空白处已经截断。
  const text = url.replace(/[.,;!?)\]]+$/, '');
  return { text, href: unescape(text) };
}

function _collectGuardSpans(source) {
  const spans = [];
  const urls = [];
  const fileUrlRe = /\bfile:\/\/\/[A-Za-z]:\/[^\s<>"'`]+/gi;
  let m;
  while ((m = fileUrlRe.exec(source))) {
    const plain = m[0].replace(/[.,;!?)\]]+$/, '');
    const dest = source.slice(Math.max(0, m.index - 2), m.index) === '](' ? _markdownLinkDestination(m[0]) : { text: plain, href: plain };
    spans.push({ start: m.index, end: m.index + dest.text.length, raw: dest.text, href: dest.href });
    // 截短后从截断处接着找：同一行没有空格的下一个 [b](file:///…) 不能被跳过。
    fileUrlRe.lastIndex = m.index + dest.text.length;
  }
  const urlRe = _cloneGlobal(URL_RE);
  while ((m = urlRe.exec(source))) {
    urls.push({ start: m.index, end: m.index + m[0].length });
  }

  for (const baseRe of [WINDOWS_FILE_PATH_RE, WINDOWS_PATH_TOKEN_RE, ABS_PATH_RE, MARKDOWN_REL_PATH_RE]) {
    const re = _cloneGlobal(baseRe);
    while ((m = re.exec(source))) {
      const start = m.index;
      const end = start + m[0].length;
      if (urls.some((u) => start >= u.start && end <= u.end)) continue;
      if (spans.some((s) => !(end <= s.start || start >= s.end))) continue;
      spans.push({ start, end, raw: m[0] });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

// marked 会把 Windows 路径里的 \_、\. 等当 Markdown escape；本地路径作为
// href 时又会被编码/清洗。解析前把完整 token 换成安全占位符，sanitize 完成后
// 再以 HTML-escaped 原文恢复，既保留 CLI 原始显示，也不会绕过 HTML 注入防线。
function guardMarkdownLocalPaths(text) {
  const source = String(text || '');
  const spans = _collectGuardSpans(source);
  if (spans.length === 0) return { text: source, entries: [] };

  let salt = 0;
  let prefix = '';
  do {
    prefix = `HUBLOCALPATHGUARD${salt++}X`;
  } while (source.includes(prefix));

  const entries = spans.map((span, index) => ({
    ...span,
    token: `${prefix}${index}Z`,
  }));
  let guarded = '';
  let cursor = 0;
  for (const entry of entries) {
    guarded += source.slice(cursor, entry.start) + entry.token;
    cursor = entry.end;
  }
  guarded += source.slice(cursor);
  return { text: guarded, entries };
}

function restoreMarkdownLocalPaths(html, guard) {
  let out = String(html || '');
  const entries = guard && Array.isArray(guard.entries) ? guard.entries : [];
  for (const entry of entries) {
    // 当了链接地址的那一处用去掉转义的值；正文、代码里的照原文。
    if (entry.href && entry.href !== entry.raw) out = out.split(`href="${entry.token}"`).join(`href="${_escapeHtml(entry.href)}"`);
    out = out.split(entry.token).join(_escapeHtml(entry.raw));
  }
  return out;
}

module.exports = {
  guardMarkdownLocalPaths,
  restoreMarkdownLocalPaths,
  _collectGuardSpans,
};
