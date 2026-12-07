'use strict';
// 「回退到此轮」（结构化 Claude 卡片的用户消息上）：stream-json 协议没有可靠的回退接口，
// 所以先在卡片里讲清影响，再交给真实终端的 /rewind（W-B 的 openTerminalAndType 负责打开终端并代为输入）。
// 终端的 /rewind 会列出各轮让你选，可只回退对话，也可连同 Claude 改过的文件一起回退。

const REWIND_NOTE = '将在真实终端打开 /rewind：在列表里选中这一轮（按时间倒序），再选「只回退对话」或「对话和代码一起回退」。'
  + '这一轮之后的对话会被撤掉；选连同代码时，Claude 在这之后改过的文件也会恢复。卡片不中断，终端用完自动交回。';

function rewindAvailable(turn) {
  return turn?.role === 'user' && turn.source === 'claude-stream-json' && !turn.steer;
}

// 在卡片下方插一个就地确认框；确认后调用 openTerminalAndType(sessionId, '/rewind')。
// 返回 'shown' | 'already' | 'unavailable'。
function showRewindConfirm({ card, sessionId, document: doc = document, openTerminalAndType, onError }) {
  if (!card || !sessionId) return 'unavailable';
  if (card.querySelector?.('.turn-rewind-confirm')) return 'already';
  const box = doc.createElement('div');
  box.className = 'turn-rewind-confirm';
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', '回退到此轮');
  const text = doc.createElement('div'); text.className = 'turn-rewind-note'; text.textContent = REWIND_NOTE;
  const go = doc.createElement('button'); go.type = 'button'; go.className = 'ta-btn primary'; go.textContent = '在终端里回退';
  const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = 'ta-btn'; cancel.textContent = '取消';
  const error = doc.createElement('span'); error.className = 'turn-perm-error'; error.setAttribute('role', 'alert');
  cancel.addEventListener('click', () => box.remove());
  go.addEventListener('click', async () => {
    go.disabled = true; error.textContent = '';
    try {
      if (typeof openTerminalAndType !== 'function') throw new Error('真实终端入口还没就绪：请从「后台」旁的「⋯」打开真实终端，再输入 /rewind');
      const result = await openTerminalAndType(sessionId, '/rewind');
      if (result && result.ok === false) throw new Error(result.message || result.error || '真实终端没有打开');
      box.remove();
    } catch (failure) {
      error.textContent = failure.message; go.disabled = false;
      if (typeof onError === 'function') onError(failure);
    }
  });
  const acts = doc.createElement('div'); acts.className = 'turn-perm-acts';
  acts.append(go, cancel, error);
  box.append(text, acts);
  card.append(box);
  return 'shown';
}

module.exports = { REWIND_NOTE, rewindAvailable, showRewindConfirm };
