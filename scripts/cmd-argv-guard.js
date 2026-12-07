'use strict';
// hub.cmd / hub-team.cmd 多行参数兜底（2026-12-03）。
// 起因：.cmd 是批处理，cmd 只解析原始命令行的第一行，带换行的 --message 到 %* 就只剩第一行，
// 而且不报错、回执照样成功（12-02 晚 4 条任务只送到第一行，成员白等近 1 小时）。
// 做法：批处理把 cmd 收到的完整原始命令行（%CMDCMDLINE%）放进环境变量 HUB_CMD_RAW 再启动 Node；
// 这里按 Windows 命令行规则把原文重新拆成参数，和实际收到的参数对照：
//   一致 → 原样用；收到的只是原文的前一截（被截断）→ 换成原文的完整参数；
//   原文里有换行、又还原不了 → 直接报错，提示改用 --message-file，绝不静默只送一截。
// 拿不到原文（hub.sh / hub.ps1 / 在别的批处理里调用）或原文没有换行时不做任何事。

// 按 Windows 命令行规则（CommandLineToArgvW / msvcrt）拆参数：空格、制表符分隔；
// 引号内 "" 是一个字面引号；反斜杠只在引号前才有转义含义（2n 个 → n 个 + 引号切换，2n+1 个 → n 个 + 字面引号）。
function splitWindowsArgs(s) {
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= n) break;
    let cur = '', inQuote = false;
    while (i < n) {
      const c = s[i];
      if (!inQuote && (c === ' ' || c === '\t')) break;
      // cmd 层：引号外的 & | < > 是命令分隔或重定向（如「hub sessions | findstr x」「… 2>&1」），
      // 后面不是本命令的参数，到此为止；「2>」里的句柄号 2 也一并丢掉。引号外的 ^ 转义下一个字符。
      // 引号外的换行同样是这条命令的结尾（cmd 只执行第一行；拼命令时末尾常带一个换行）。
      if (!inQuote && (c === '\r' || c === '\n')) { if (cur) out.push(cur); return out; }
      if (!inQuote && '&|<>'.includes(c)) {
        if (cur && !((c === '>' || c === '<') && /^\d$/.test(cur))) out.push(cur);
        return out;
      }
      if (!inQuote && c === '^' && i + 1 < n) { cur += s[i + 1]; i += 2; continue; }
      if (c === '\\') {
        let k = i;
        while (k < n && s[k] === '\\') k++;
        const count = k - i;
        if (s[k] === '"') {
          cur += '\\'.repeat(count >> 1);
          if (count & 1) { cur += '"'; i = k + 1; } else i = k;
        } else { cur += '\\'.repeat(count); i = k; }
        continue;
      }
      if (c === '"') {
        if (inQuote && s[i + 1] === '"') { cur += '"'; i += 2; continue; }
        inQuote = !inQuote; i++; continue;
      }
      cur += c; i++;
    }
    out.push(cur);
  }
  return out;
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 从 cmd 的原始命令行里取出批处理名之后的参数原文。可能有两种写法（cmd 是否剥掉 /c 后的外层引号），都列出来让调用方逐个核对。
function argTails(raw, name) {
  const sw = /(?:^|\s)\/[ck](?=\s|")\s*/i.exec(raw);
  const body = sw ? raw.slice(sw.index + sw[0].length) : raw;
  const variants = [];
  if (body.startsWith('"')) {
    const last = body.lastIndexOf('"');
    if (last > 0) variants.push(body.slice(1, last) + body.slice(last + 1));
  }
  variants.push(body);
  const token = new RegExp(`(?:^|[\\\\/"\\s])${escapeRe(name)}(?:\\.cmd|\\.bat)?"?(?=\\s|$)`, 'i');
  const tails = [];
  for (const v of variants) {
    const m = token.exec(v);
    if (m) tails.push(v.slice(m.index + m[0].length));
  }
  return tails;
}

// 收到的参数是不是原文参数的「前一截」：前面各项相同，最后一项是原文对应项的开头。
function isTruncationOf(got, full) {
  if (!got.length || full.length < got.length) return false;
  const last = got.length - 1;
  for (let i = 0; i < last; i++) if (got[i] !== full[i]) return false;
  return full[last].startsWith(got[last]);
}

const sameArgs = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

const CUT_HINT = '这条命令的参数里有换行，被 cmd 批处理（hub.cmd / hub-team.cmd）截断了，只剩第一行，为避免只送一截已整条拦下、什么也没发。' +
  '多行内容请写进文件用 --message-file（或 --task-file / --question-file），或改用同目录的 hub.sh（Git Bash）/ hub.ps1（PowerShell）。';

/**
 * @param {string[]} argv 实际收到的参数（process.argv.slice(2)）
 * @param {object} env 环境变量，读 HUB_CMD_RAW
 * @param {string} name 批处理名（不带扩展名），如 'hub'、'hub-team'
 * @returns {{ argv: string[], recovered: boolean }}
 */
function guardCmdArgv(argv, env, name) {
  const raw = env && typeof env.HUB_CMD_RAW === 'string' ? env.HUB_CMD_RAW : '';
  if (!raw) return { argv, recovered: false };
  // 只管换行截断：原文没有换行时，参数与原文不同多半是调用方有意为之（%变量% 展开、管道、重定向），不干预（审查意见 1、2）。
  if (!/[\r\n]/.test(raw)) return { argv, recovered: false };
  const tails = argTails(raw, name);
  // 原文里找不到本批处理（在别的批处理里调用，%CMDCMDLINE% 是外层的）：无从核对，不干预。
  if (!tails.length) return { argv, recovered: false };
  const parsed = tails.map(splitWindowsArgs);
  if (parsed.some(full => sameArgs(full, argv))) return { argv, recovered: false };
  const full = parsed.find(f => isTruncationOf(argv, f));
  if (full) return { argv: full, recovered: true };
  throw Error(CUT_HINT);
}

module.exports = { splitWindowsArgs, argTails, isTruncationOf, guardCmdArgv, CUT_HINT };

// 回执核对（2026-12-03）：Hub 回执里的 receivedChars 和发送方手里原文的字数对不上时，回执里加 charsWarning，
// 并在 stderr 用红字提示（终端里一眼可见）。返回提示文字，没有问题返回空串。
function annotateReceipt(result, message) {
  if (!result || typeof result !== 'object' || typeof message !== 'string') return '';
  result.sentChars = message.length;
  if (typeof result.receivedChars !== 'number' || result.receivedChars === message.length) return '';
  const warning = `⚠ 字数对不上：你的原文 ${message.length} 字，Hub 只收到 ${result.receivedChars} 字，消息可能被截断。` +
    '请用 hub session read 核对对方收到的内容，必要时改用 --message-file 重发（换一个 --key）。';
  result.charsWarning = warning;
  return warning;
}
const red = s => `\x1b[31m${s}\x1b[0m`;

// 多出来的零散参数（不属于任何 --选项）：几乎都是正文被拆开了——PowerShell 5.1 不转义正文里的双引号、
// cmd 遇到 & | 等把内容切开时都会这样。以前这些碎片被静默丢掉、只送前一截；现在整条拦下（2026-12-03）。
function rejectStrayArgs(extra) {
  if (!extra.length) return;
  const show = extra.map(s => (s.length > 30 ? s.slice(0, 30) + '…' : s).replace(/\r?\n/g, '⏎')).join('」「');
  throw Error(`命令里多出了不属于任何 --选项 的内容「${show}」：多半是正文里的双引号或换行把内容拆开了，` +
    '为避免只送一截已整条拦下、什么也没发。请把正文写进文件用 --message-file（或 --task-file / --question-file）。');
}

module.exports.rejectStrayArgs = rejectStrayArgs;
module.exports.annotateReceipt = annotateReceipt;
module.exports.red = red;
