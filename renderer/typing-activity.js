'use strict';
// 用户正在输入框里打字（2026-12-03 Hub 轻量化）：卡片流式时，整卡重画和逐帧补字都会和按键抢同一条渲染主线程。
// 打字期间（最后一次按键后 TYPING_QUIET_MS 内）卡片降到每 TYPING_REFRESH_MS 重画一次、打字机不再逐帧补字，
// 停手 1 秒后恢复原来的节奏。只认真实输入框（单会话 .floating-input-box、群聊 #mr-input-box）。

const TYPING_QUIET_MS = 1000;
const TYPING_REFRESH_MS = 400;
let lastTypingAt = 0;

const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

function noteTyping(now = clock()) { lastTypingAt = now; }
function isTyping(now = clock()) { return lastTypingAt > 0 && now - lastTypingAt < TYPING_QUIET_MS; }
function msSinceTyping(now = clock()) { return lastTypingAt > 0 ? now - lastTypingAt : Infinity; }

function isComposer(target) {
  return !!target?.closest?.('.floating-input-box, #mr-input-box');
}

function install(doc = document) {
  // Enter 是发送，不算「在打字」：发出去后打字机应立即恢复，不让新回答的前 1 秒没有逐字效果。
  const onKey = (event) => {
    if (!isComposer(event.target)) return;
    if (event.key === 'Enter' || event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') return;
    noteTyping();
  };
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('beforeinput', onKey, true);
  return () => { doc.removeEventListener('keydown', onKey, true); doc.removeEventListener('beforeinput', onKey, true); };
}

module.exports = { TYPING_QUIET_MS, TYPING_REFRESH_MS, noteTyping, isTyping, msSinceTyping, isComposer, install };
