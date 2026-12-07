'use strict';
// 卡片流式观感的「进行中」字段（2026-12-02，与后端无关的约定，字段说明见
//   liveThinking           正在流的思考块末尾一段（最多 THINK_TAIL 字）
//   liveThinkingChars      这块思考已收到的总字数
//   liveThinkingStartedAt  这块思考开始的时刻（ms）
//   liveOutputChars        本轮已收到的输出字数（正文 + 思考 + 工具参数原文）
//   liveOutputTokens       本轮已输出 token；liveOutputTokensEstimated=true 表示按字数估算（卡片标「约」）
const THINK_TAIL = 600;
const LIVE_FIELDS = ['liveThinking', 'liveThinkingChars', 'liveThinkingStartedAt', 'liveOutputChars', 'liveOutputTokens', 'liveOutputTokensEstimated'];

// 粗估 token：中日韩字符约 1 字 1 token 弱，其余约 3.6 字 1 token（Claude 分词实测量级，只用于进行中的「约」）。
function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  const cjk = (s.match(/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g) || []).length;
  return Math.round(cjk * 0.9 + (s.length - cjk) / 3.6);
}

function liveStreamFields({ outputParts = [], thinkingText = null, thinkingStartedAt = null, outputTokens = null } = {}) {
  let chars = 0, tokens = 0;
  for (const part of outputParts) { chars += String(part || '').length; tokens += estimateTokens(part); }
  const fields = { liveOutputChars: chars };
  if (Number.isFinite(outputTokens) && outputTokens > 0) fields.liveOutputTokens = outputTokens;
  else if (chars) { fields.liveOutputTokens = Math.max(1, tokens); fields.liveOutputTokensEstimated = true; }
  if (typeof thinkingText === 'string') {
    fields.liveThinking = thinkingText.length > THINK_TAIL ? thinkingText.slice(-THINK_TAIL) : thinkingText;
    fields.liveThinkingChars = thinkingText.length;
    if (Number.isFinite(thinkingStartedAt) && thinkingStartedAt > 0) fields.liveThinkingStartedAt = thinkingStartedAt;
  }
  return fields;
}

module.exports = { LIVE_FIELDS, THINK_TAIL, estimateTokens, liveStreamFields };
