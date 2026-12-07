'use strict';
// 模型无法稳定地产出空回复，所以约定只输出这一行。只有整条回复就是暗号才算，带任何其他文字都照常显示，宁可多显示也不藏掉真实汇报。
//
// 2026-12-01：上下文过 60 万后 Hub 的提醒要求每轮末尾单独一行写压缩标记（[[hub:compact-continue]] / [[hub:compact]]），
// 负责人于是回成「[[hub:no-update]]\n\n[[hub:compact-continue]]」。整条只认一个暗号的判断认不出这种组合：
// 卡片不收、正文的标记又被剥掉，卡片视图里一串空白气泡（「高强度推理模式设置」12:05~12:22 四张），待读和前台推送也被误点亮。
// 所以先去掉单独成行的压缩标记，再看剩下的是不是只有暗号；只有压缩标记、没有任何正文的回复同样算「没有可读内容」。
const NO_UPDATE_MARK = '[[hub:no-update]]';
const COMPACT_LINE = /^\s*`?\[\[hub:compact(?:-continue)?\]\]`?\s*$/;
const NO_UPDATE_RE = /^\s*`?\[\[hub:no-update\]\]`?\s*$/;

function withoutCompactMarkers(text) {
  return String(text || '').split('\n').filter(line => !COMPACT_LINE.test(line)).join('\n');
}

function isNoUpdateReply(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  const rest = withoutCompactMarkers(raw);
  if (NO_UPDATE_RE.test(rest)) return true;
  return !rest.trim() && rest !== raw; // 只有压缩标记
}

module.exports = { NO_UPDATE_MARK, isNoUpdateReply };
