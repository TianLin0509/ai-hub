'use strict';

// 结构化 Claude 会话的「问一下」：一次性分叉一个只读旁支进程（--resume 主会话 + --fork-session），
// 答完即退，不写主会话记录。实际驱动在 claude-native-btw.js，这里只给 btw-ask/service 一个固定入口。
const { askClaudeSide } = require('./claude-native-btw');

async function askClaudeStructuredSide({ session, question, now, ...options } = {}) {
  if (!session) throw new Error('找不到要提问的会话');
  const result = await askClaudeSide({ session, question, ...(now ? { now } : {}), ...options });
  return { answer: result.answer, truncated: result.truncated };
}

module.exports = { askClaudeStructuredSide };
