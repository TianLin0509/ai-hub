'use strict';

// \\?\C:\x and C:\x name the same file; neither spelling may detach the cards.
const identity = session => JSON.stringify([session?.id, session?.kind, session?.runtimeBackend,
  session?.codexSid, session?.ccSessionId,
  require('../core/plain-windows-path').plainWindowsPath(session?.transcriptPath),
  // Antigravity 的原生身份（P1-4）：换号续跑会换 chat / ACP 会话，旧视图缓存不能沿用。
  session?.geminiChatId, session?.acpSid]);

// A new session receives its native ID/path after the first local message is
// already visible. Filling an unknown field binds that same conversation; it
// must not detach its cards. Replacing/removing a known binding, changing Hub
// session, provider or backend still invalidates the cached view.
function continuesHistory(previous, next) {
  if (!previous) return false;
  if (previous === next) return true;
  const before = JSON.parse(previous), after = JSON.parse(next);
  return before.every((value, index) => value === after[index]
    || (index >= 3 && (value == null || value === '')));
}

// Antigravity 同一会话有两套轮次编号：结构化记录（Hub 自己的轮次库：在线会话、最后已知内容）
// 和原生记录文件（agy 写的 transcript：休眠或终端模式时读）。同一轮在两边编号不同，增量刷新按编号查重
// 会把同一轮再挂一遍（1.3.0 复测：休眠再唤醒后，休眠前的问答在卡片和问题目录里各出现两次）。
// 来源族一变就整页重载。只看 Antigravity（gemini 家）会话：Claude、Codex 的最后已知内容也会在
// 内存 / 磁盘之间切换，但那是它们自己的一套编号，不能因此反复整页重载（c2 审查）。
// 主进程已让结构化 Antigravity 会话休眠时也读轮次库（acp-store），常规休眠 / 唤醒不再换源；
const NATIVE_FILE_SOURCES = new Set(['antigravity-cli', 'gemini-cli', 'last-known-disk']);
const STRUCTURED_SOURCES = new Set(['acp', 'acp-store', 'last-known-acp-store', 'last-known-memory']);
function historySourceFamily(result, kind) {
  if (!/^gemini(?:-resume)?$/.test(String(kind || ''))) return null;
  if (!Array.isArray(result?.turns) || !result.turns.length) return null;
  const source = String(result.source || '');
  return NATIVE_FILE_SOURCES.has(source) ? 'native-file' : STRUCTURED_SOURCES.has(source) ? 'structured' : null;
}

// Only detached, fully hydrated views are retained. No persisted HTML and no
// provider calls: the normal transcript refresh remains the source of truth.
function createCardHistoryViews({document, getTurns, setTurns, clearSignatures,
  maxEntries = 4, maxBytes = 8 * 1024 * 1024, maxNodes = 12000, now = Date.now}) {
  const entries = new Map();
  const families = new Map();
  let active = null;
  const container = () => document.getElementById('msg-overlay');
  function trim() {
    let bytes = 0, nodes = 0;
    for (const entry of entries.values()) { bytes += entry.bytes; nodes += entry.nodeCount; }
    while (entries.size > maxEntries || bytes > maxBytes || nodes > maxNodes) {
      const key = entries.keys().next().value, entry = entries.get(key);
      bytes -= entry.bytes; nodes -= entry.nodeCount; entries.delete(key);
    }
  }
  function suspend() {
    const element = container();
    if (active?.hydrated && element) {
      const turns = new Map(getTurns() || []);
      const nodes = [...element.children].filter(node => !node.matches('.streaming-indicator,.card-history-status'));
      const bytes = 2 * JSON.stringify([...turns]).length;
      const nodeCount = nodes.reduce((n, node) => n + 1 + node.querySelectorAll('*').length, 0);
      entries.delete(active.id);
      if (bytes <= maxBytes && nodeCount <= maxNodes) {
        const fragment = document.createDocumentFragment();
        fragment.append(...nodes);
        entries.set(active.id, {...active, fragment, turns, bytes, nodeCount, savedAt: now()});
        trim();
      }
    }
    active = null;
  }
  return {
    ready(session) { return !!(active?.hydrated && continuesHistory(active.key, identity(session))); },
    activate(session) {
      const key = identity(session);
      if (active && continuesHistory(active.key, key)) {
        active.key = key;
        return {changed: false, hydrated: active.hydrated};
      }
      suspend();
      const element = container(), entry = entries.get(session.id);
      entries.delete(session.id);
      const restore = entry && continuesHistory(entry.key, key) && now() - entry.savedAt < 5 * 60_000;
      element.replaceChildren(...(restore ? [entry.fragment] : []));
      setTurns(restore ? entry.turns : new Map());
      clearSignatures();
      active = {id: session.id, key, hydrated: !!restore};
      return {changed: true, hydrated: !!restore};
    },
    markHydrated(session) {
      if (active?.id === session?.id) { active.key = identity(session); active.hydrated = true; }
    },
    // 记下这次历史的来源族；和上次认得的来源族不同时返回 true，调用方应丢掉缓存整页重载。
    sourceChanged(id, result, kind) {
      const family = historySourceFamily(result, kind);
      if (!family) return false;
      const previous = families.get(id);
      families.set(id, family);
      return !!previous && previous !== family;
    },
    suspend,
    drop(id) { entries.delete(id); if (active?.id === id) active = null; },
    stats() { return {cached: entries.size, activeId: active?.id, hydrated: !!active?.hydrated}; },
  };
}

function loadingMarkup() {
  return '<div class="msg-overlay-placeholder card-history-loading" role="status" aria-live="polite">'
    + '<div class="card-history-caption">正在读取最近对话</div><div class="card-history-skeleton" aria-hidden="true">'
    + '<div class="card-history-ghost user"><i></i><i></i></div>'
    + '<div class="card-history-ghost"><i></i><i></i><i></i><i></i></div></div></div>';
}

module.exports = {createCardHistoryViews, loadingMarkup, historySourceFamily};
