'use strict';

// 早期提问从主进程的整段索引取（与 Ctrl+F 共用缓存），不加载卡片；点到时再把卡片加载到那条附近。
// - 已加载与否按卡片 id 判断（目录里去重），不按「已加载 N 条」推：一个回答在卡片里会拆成多行，按条数推会漏掉一段（审查 P1）。
// - 早期提问只在换会话（或记录文件换了）时重取一次：新提问总在最新那页里，流式时不必反复整段重读（审查 P2）。
const REVEAL_CONTEXT_TURNS = 6;
const FAIL_BACKOFF_MS = 15_000;

function createQuestionHistoryIndex({ activeCardSession, pager, container, invoke, onChange, now = Date.now,
  sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  let cache = null; // { key, questions } 或失败时 { key, failedAt }
  let inflight = null;
  const keyOf = session => `${session.id}|${session.transcriptPath || ''}|${session.ccSessionId || ''}`;

  function fetch(session, key) {
    if (inflight) return;
    inflight = Promise.resolve(invoke('session-question-index', {
      hubSessionId: session.id, ccSessionId: session.ccSessionId || null,
      transcriptPath: session.transcriptPath || null, kind: session.kind || null,
    })).then(result => {
      if (result && !result.error && Array.isArray(result.questions)) { cache = { key, questions: result.questions }; onChange?.(); }
      else cache = { key, failedAt: now() };
    }).catch(error => { cache = { key, failedAt: now() }; console.warn('[question-index] failed:', error && error.message); })
      .finally(() => { inflight = null; });
  }

  // 整段会话的提问（从早到晚）；还有更早的页没加载时才需要。目录按卡片 id 去掉已挂载的那些。
  function unloaded() {
    const session = activeCardSession();
    if (!session || !pager.get(session.id).more) return [];
    const key = keyOf(session);
    if (!cache || cache.key !== key || (cache.failedAt && now() - cache.failedAt > FAIL_BACKOFF_MS)) fetch(session, key);
    return cache && cache.key === key && cache.questions ? cache.questions : [];
  }

  function cardOf(root, question) {
    return [...root.querySelectorAll(':scope > .turn-card.user')].find(card => card.dataset.turnId === String(question.id)) || null;
  }

  // 把卡片加载到这条提问附近；返回它的卡。卡片按显示行分页，比原始回合多，加载一次没出现就放宽再加载（最多 3 次）。
  async function reveal(question) {
    const session = activeCardSession();
    const root = container();
    if (!session || !root || !question) return null;
    for (let waited = 0; pager.get(session.id).busy && waited < 60_000; waited += 100) await sleep(100);
    let want = question.fromEnd + 1 + REVEAL_CONTEXT_TURNS;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = cardOf(root, question);
      if (found || !pager.get(session.id).more) return found;
      await pager.more(session.id, root, Math.max(want, pager.get(session.id).limit + 1));
      if (activeCardSession()?.id !== session.id) return null;
      want *= 2;
    }
    return cardOf(root, question);
  }

  return { unloaded, reveal, reset: () => { cache = null; } };
}

module.exports = { createQuestionHistoryIndex, REVEAL_CONTEXT_TURNS };
