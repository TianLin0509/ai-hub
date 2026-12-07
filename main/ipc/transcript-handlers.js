'use strict';

const { isUsableCodexRolloutPath, readCodexRolloutMeta } = require('../../core/codex-transcript-parser.js');
const { isKimiCliKind: defaultIsKimiCliKind } = require('../../core/ai-kinds.js');
const { parseKimiWireToTurns: defaultParseKimiWireToTurns } = require('../../core/kimi-transcript-parser.js');
const { isFreshSession, isUnsubmittedBranch } = require('../../core/session-history-state');
const {
  MAX_BRANCH_DEPTH,
  applyTailLimit,
  mergeInheritedTurns,
  resolveForkTimestamp,
} = require('../../core/branch-transcript-inheritance.js');
const { compactTurnsToolOutputs } = require('../../core/transcript-tool-compact.js');
const { readToolResultFromTranscriptFile } = require('../../core/claude-tool-details.js');
const lineage = require('../../core/claude-transcript-lineage.js');

// 增量刷新（turn-complete 回填）用 limit:1 只取最新一条回答，合并前置历史后再切尾
// 结果完全一样，白搭一次父 transcript 解析。除此之外的窗口都照常继承。
const BRANCH_INHERITANCE_MIN_LIMIT = 2;
const ANCESTOR_OVERLAP_TURNS = 8;

function defaultDefer() {
  return new Promise(resolve => setImmediate(resolve));
}

async function runTranscriptParser(deps, kind, transcriptPath, parseOpts, fallbackParser) {
  if (parseOpts && parseOpts.compactToolOutputs) rememberCompactedTranscript(transcriptPath);
  if (deps.transcriptParserService && typeof deps.transcriptParserService.parse === 'function') {
    return deps.transcriptParserService.parse(kind, transcriptPath, parseOpts);
  }
  const turns = await fallbackParser(transcriptPath, parseOpts);
  const list = Array.isArray(turns) ? turns : [];
  return { turns: parseOpts && parseOpts.compactToolOutputs ? compactTurnsToolOutputs(list, { transcriptPath }) : list, meta: {} };
}

// Only transcripts this process has itself served as compacted card history
// can be read back through `claude-transcript:tool-result`; the window cannot
// name an arbitrary file.
const COMPACTED_TRANSCRIPTS_MAX = 2000;
const compactedTranscripts = new Set();
function transcriptKey(file) {
  return require('path').resolve(String(file || '')).toLowerCase();
}
function rememberCompactedTranscript(file) {
  if (!file) return;
  const key = transcriptKey(file);
  compactedTranscripts.delete(key);
  compactedTranscripts.add(key);
  if (compactedTranscripts.size > COMPACTED_TRANSCRIPTS_MAX) compactedTranscripts.delete(compactedTranscripts.values().next().value);
}

async function readCompactedToolResult(reference = {}) {
  const file = reference && reference.transcriptPath;
  const itemId = reference && typeof reference.itemId === 'string' ? reference.itemId : '';
  if (!file || !itemId || !compactedTranscripts.has(transcriptKey(file))) {
    throw new Error('未找到完整工具来源，请重新载入会话');
  }
  const full = await readToolResultFromTranscriptFile(file, itemId);
  if (full == null) throw new Error('Claude 原生记录中已找不到这段工具输出的全文');
  return full;
}

// 分支会话的祖先记录既可能是活会话，也可能只剩落盘记录（休眠 / Hub 重启后）。
function lookupSessionRecord(sessionId, deps) {
  const id = String(sessionId || '');
  if (!id) return null;
  const live = deps.sessionManager && typeof deps.sessionManager.getSession === 'function'
    ? deps.sessionManager.getSession(id)
    : null;
  if (live) return { record: live, live: true };
  const persisted = typeof deps.getPersistedSessions === 'function' ? deps.getPersistedSessions() : [];
  const found = (Array.isArray(persisted) ? persisted : []).find(item => item && item.hubId === id);
  return found ? { record: found, live: false } : null;
}

// Codex 的 rollout 头里写着 fork 时刻（session_meta.timestamp），比任何推断都准。
function codexProviderForkAt(session, transcriptPath) {
  if (!transcriptPath || !session || !session.codexSid) return 0;
  try {
    const meta = readCodexRolloutMeta(transcriptPath);
    if (!meta || !meta.forked_from_id) return 0;
    const at = Date.parse(meta.timestamp || '');
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

/**
 * 给分支会话补上分支之前的对话。
 *
 * 为什么必须补：`codex fork <sid>` 的新 rollout **一条父历史都不写**（2026-08-28 对
 * 4 个真实 fork 文件实测：首个 task_started 之前的 response_item/message 全是 0 条），
 * 于是卡片视图从分支那一刻开始，之前的内容彻底看不到。Claude 的 `--fork-session`
 * 会整份复制，跑同一条路径也安全 —— 签名去重会把重复的部分全滤掉。
 */
async function withInheritedBranchTurns(args, deps, liveSession, childTurns, parseOpts, transcriptPath) {
  const depth = Number(args && args.__branchDepth) || 0;
  if (depth >= MAX_BRANCH_DEPTH) return childTurns;
  const limit = Number(parseOpts && parseOpts.limit);
  if (Number.isFinite(limit) && limit < BRANCH_INHERITANCE_MIN_LIMIT && !parseOpts?.includeBranchHistory) return childTurns;

  // 休眠 / Hub 重启后的分支会话拿不到活对象，branchSourceSessionId 只在落盘记录里。
  const session = liveSession
    || (args && args.hubSessionId ? (lookupSessionRecord(args.hubSessionId, deps) || {}).record : null);
  const parentId = session && session.branchSourceSessionId;
  if (!parentId) return childTurns;

  const parent = lookupSessionRecord(parentId, deps);
  if (!parent) return childTurns;

  const parentResult = await parseSessionTranscript({
    // hubSessionId 一定要带上：祖先自己也可能是分支，而它若已休眠，
    // branchSourceSessionId 只能靠这个 id 从落盘记录里查回来，否则多级分支链
    // 只继承得到一层。祖先不活时 parseSessionTranscript 会自动落到下面这几个
    // 显式字段上（Codex 侧此时只校验「是不是一份可用的顶层 rollout」）。
    hubSessionId: parentId,
    ccSessionId: parent.record.ccSessionId || null,
    transcriptPath: parent.record.transcriptPath || null,
    kind: parent.record.kind || null,
    opts: { ...parseOpts, fromTail: true },
    __branchDepth: depth + 1,
  }, deps);

  const parentTurns = parentResult && Array.isArray(parentResult.turns) ? parentResult.turns : [];
  if (!parentTurns.length) return childTurns;

  const forkAt = resolveForkTimestamp({
    session,
    childTurns,
    providerForkAt: codexProviderForkAt(session, transcriptPath),
  });
  const merged = mergeInheritedTurns(parentTurns, childTurns, { forkAt, sourceSessionId: parentId });
  // 合并后重新收口到调用方要的窗口，否则一条长父会话会把 limit 翻倍。
  return applyTailLimit(merged, limit, parseOpts && parseOpts.fromTail);
}

// 落盘回退与在线读同一套卡片投影（P1-4）：直接借 AcpSession.readTranscript，按库里 meta.kind 填 kind，
// 头像不再变成 Codex，工具标题 / 预览 / 改动 diff / 模型 / 上下文用量都和连上时一致。只读，不建会话对象、不起进程。
function projectSavedAcpCards({ hubSessionId, threadId, kind, turns, opts = {} }) {
  const { AcpSession } = require('../../core/acp-session');
  const view = { history: new Map(turns.map(turn => [turn.id, turn])), threadId, active: null, items: new Map(),
    options: { id: hubSessionId, kind: kind || opts.kind || null }, liveCard: () => ({}) };
  return AcpSession.prototype.readTranscript.call(view, { ...opts, toolPreviews: opts.toolPreviews !== false });
}

// 只读打开 ACP（Antigravity 结构化）本地历史库，不经会话对象、不启动进程：交接中结构化对象已撤下、
// 终端还没绑上原生记录的那一刻，卡片仍有东西可看（m5 压测：收起真实终端第 1 步整屏「原生记录尚未绑定」）。
function readSavedAcpTurns(hubSessionId, opts = {}) {
  if (!hubSessionId) return [];
  return require('../../core/acp-history-readonly').withSavedAcpHistory(hubSessionId, (db, meta) => {
    const threadId = meta.sessionId || null;
    // 遵守调用方的读取范围：limit=Infinity（「导出全部」）读全部回合；fromTail=false 从头读；没给才默认最近 50 回合。
    // 结构化 Antigravity 会话休眠时卡片和导出都走这里，以前把 Infinity 折成 50，导出静默只剩最近 50 轮（c2 复审）。
    const raw = Number(opts.limit);
    const all = raw === Infinity;
    const limit = Number.isFinite(raw) && raw > 0 ? raw : 50;
    const rows = all ? db.prepare('SELECT * FROM turns ORDER BY ordinal').all()
      : opts.fromTail === false ? db.prepare('SELECT * FROM turns ORDER BY ordinal LIMIT ?').all(limit)
        : db.prepare('SELECT * FROM turns ORDER BY ordinal DESC LIMIT ?').all(limit).reverse();
    const turns = rows.map(row => ({ ...JSON.parse(row.value),
      items: db.prepare('SELECT value FROM items WHERE turn_id=? ORDER BY ordinal').all(row.id).map(item => JSON.parse(item.value)) }));
    return projectSavedAcpCards({ hubSessionId, threadId, kind: meta.kind, turns, opts });
  }, []);
}

// 结构化会话暂时连不上（交接中 / 进程没起来 / 连接失败）时的「最后已知内容」：只读、不拉起进程。
// 先读会话对象内存里的历史（ACP 没加载过时只读本地历史库），没有再按原生记录文件解析（Antigravity 的 brain 记录）。
// 都没有也不报错：返回空历史 + connectionError，界面只显示一行灰色小字并稍后自动刷新。
async function lastKnownNativeHistory(nativeSession, session, opts, deps, error) {
  const reason = String(error?.message || error || '');
  const base = { transcriptPath: session?.transcriptPath || null, error: null, connectionError: reason || 'unavailable', lastKnown: true };
  const limitOpts = { limit: 50, fromTail: true, ...(opts || {}), toolPreviews: true };
  try {
    const turns = typeof nativeSession?.peekTranscript === 'function' ? nativeSession.peekTranscript(limitOpts) : [];
    if (Array.isArray(turns) && turns.length) return { ...base, turns, source: 'last-known-memory' };
  } catch {}
  try {
    const saved = readSavedAcpTurns(session?.id || nativeSession?.options?.id, { ...limitOpts, kind: session?.kind || nativeSession?.options?.kind });
    if (saved.length) return { ...base, turns: saved, source: 'last-known-acp-store' };
  } catch {}
  const file = session?.transcriptPath;
  if (file && /^gemini(?:-resume)?$/.test(String(session?.transcriptKind || session?.kind || ''))) {
    try {
      if (require('fs').existsSync(file)) {
        const parseOpts = { limit: 50, fromTail: true, ...(opts || {}), expectedSessionId: session?.geminiChatId };
        const parsed = await runTranscriptParser(deps, 'gemini', file, parseOpts,
          require('../../core/gemini-transcript-parser').parseGeminiTranscriptToTurns);
        if (parsed.turns?.length) return { ...base, turns: parsed.turns, source: 'last-known-disk' };
      }
    } catch {}
  }
  return { ...base, turns: [], source: 'last-known-empty' };
}

async function parseProviderTranscript(args = {}, deps) {
  const {
    defaultCodexSessionsRoot,
    defer = defaultDefer,
    findCodexRolloutByCwd,
    findCodexRolloutBySid,
    findTranscriptByCCSessionId,
    isCodexCliKind,
    parseClaudeTranscriptToTurns,
    parseCodexRolloutToTurns,
    sessionManager,
    transcriptTap,
    updateSessionTranscriptBinding,
  } = deps;
  const validateCodexRolloutPath = typeof deps.isUsableCodexRolloutPath === 'function'
    ? deps.isUsableCodexRolloutPath
    : isUsableCodexRolloutPath;
  const isKimiCliKind = typeof deps.isKimiCliKind === 'function' ? deps.isKimiCliKind : defaultIsKimiCliKind;
  const parseKimiWireToTurns = typeof deps.parseKimiWireToTurns === 'function'
    ? deps.parseKimiWireToTurns
    : defaultParseKimiWireToTurns;

  await defer();

  const { hubSessionId, ccSessionId, transcriptPath: inPath, kind: inKind, opts } = args || {};
  let session = null;
  let transcriptPath = null;
  try {
    session = hubSessionId ? sessionManager.getSession(hubSessionId) : null;
    const nativeCodex = hubSessionId && (sessionManager.getNativeSession?.(hubSessionId) || sessionManager.getNativeCodex?.(hubSessionId));
    if (nativeCodex) {
      try {
        const channelBusy = require('../../core/channel-collab').channelHold(sessionManager, hubSessionId)
          || sessionManager.getChannelController?.()?.isBusy?.(hubSessionId);
        if (channelBusy) throw new Error('channel-busy');
        if (!require('../../core/codex-native-runtime').isUnstartedRuntime(nativeCodex.runtime)) await nativeCodex.start();
      } catch (error) {
        // A failed connection must not hide saved Codex history. Only read the
        // bound, identity-checked file; this is not a reconnect or turn replay.
        const sid=session?.codexSid || nativeCodex.runtime?.threadId;
        const saved=session?.transcriptPath || nativeCodex.options?.resumePath;
        // The public attached view intentionally hides runtimeBackend while the
        // owned Codex driver remains alive. Read its bound rollout, not its stale
        // structured cache; never reconnect a writer just to display history.
        const managedCodex = session?.channelPrimary === 'structured'
          && /^codex(?:-resume)?$/.test(session.kind || '') && !nativeCodex.isCliProvider;
        if ((session?.runtimeBackend !== 'codex-app-server' && !managedCodex) || !sid || !saved
            || !validateCodexRolloutPath(saved,sid)) {
          // 交接鲁棒化（2026-12-02，Antigravity 现场「加载历史失败：channel-busy」整屏空白）：
          // 交接中、进程没起来、连接失败时一律显示最后已知内容（内存 → 本地历史库 → 磁盘原生记录），不把错误顶替历史。
          let soft = error?.message === 'channel-busy';
          try { soft = soft || !!sessionManager.isChannelManaged?.(hubSessionId); } catch {}
          try { soft = soft || require('../../core/acp-profiles').isAcpKind(nativeCodex.options?.kind || session?.kind); } catch {}
          if (soft) return lastKnownNativeHistory(nativeCodex, session, opts, deps, error);
          throw error;
        }
        transcriptPath=saved;
        const parseOpts={limit:50,fromTail:true,...opts};
        const parsed=await runTranscriptParser(deps,'codex',saved,parseOpts,parseCodexRolloutToTurns);
        return {turns:await withInheritedBranchTurns(args,deps,session,parsed.turns,parseOpts,saved),
          transcriptPath:saved,source:'codex-rollout',error:null,connectionError:error.message,
          parseMs:parsed.meta.parseMs,parseCacheHit:!!parsed.meta.cacheHit};
      }
      const refreshIds=session?.runtimeBackend==='codex-app-server' && Array.isArray(opts?.refreshTurnIds)
        ? [...new Set(opts.refreshTurnIds.filter(id=>typeof id==='string' && id.length<=256))].slice(0,128) : [];
      const displayIds=new Set(Array.isArray(opts?.refreshDisplayIds)?opts.refreshDisplayIds.filter(id=>typeof id==='string' && id.length<=512).slice(0,4096):[]);
      const refreshedTurns=refreshIds.flatMap(turnId=>nativeCodex.readTranscript({turnId,limit:Infinity,toolPreviews:true}))
        .flatMap(turn=>{
          if(!Array.isArray(turn.displayMessages))return displayIds.has(turn.id)?[turn]:[];
          const final=[...turn.displayMessages].reverse().find(m=>['final_answer','final'].includes(m.phase));
          const messages=turn.displayMessages.filter(m=>displayIds.has(m.id)||m===final);
          return messages.length || displayIds.has(turn.id+':activity') ? [{...turn,displayMessages:messages}] : [];
        });
      // ACP 会话还没启动时内存是空的：只读本地历史库（peekTranscript），不必等进程起来才有历史。
      const readNative=typeof nativeCodex.peekTranscript==='function'?nativeCodex.peekTranscript.bind(nativeCodex):nativeCodex.readTranscript.bind(nativeCodex);
      const LT=require('../../core/latency-trace');
      if (LT.enabled) { const t0=performance.now(); const turns=readNative({...opts,toolPreviews:true});
        LT.trace('ipc-native-transcript',{sid:hubSessionId,ms:+(performance.now()-t0).toFixed(1),cards:turns.length,live:!!opts?.latestTurn,peek:!nativeCodex.history?.size});
        return {turns,refreshedTurns,transcriptPath:session?.transcriptPath || null,error:null,source:nativeCodex.isCliProvider ? 'provider-cli' : (nativeCodex.runtimeBackend === 'agy-acp' || (nativeCodex.options?.kind && require('../../core/acp-profiles').isAcpKind(nativeCodex.options.kind))) ? 'acp' : 'codex-app-server'}; }
      return {turns:readNative({...opts,toolPreviews:true}),
        refreshedTurns,transcriptPath:session?.transcriptPath || null,
        error:null,source:nativeCodex.isCliProvider ? 'provider-cli' : (nativeCodex.runtimeBackend === 'agy-acp' || (nativeCodex.options?.kind && require('../../core/acp-profiles').isAcpKind(nativeCodex.options.kind))) ? 'acp' : 'codex-app-server'};
    }
    const native = hubSessionId && sessionManager.getNativeClaude?.(hubSessionId);
    if (native) {
      const parseOpts = { limit: 50, fromTail: true, ...(opts || {}) };
      let history = [];
      const turns = native.transcript(opts?.nativeLive ? { tailRecords: 4 }
        : Number.isFinite(parseOpts.limit) && parseOpts.fromTail !== false ? { tailRecords: Math.max(4, parseOpts.limit) } : {});
      if (!opts?.nativeLive) {
        const file = typeof native.displayHistoryPath === 'function' ? native.displayHistoryPath() : native.historyPath();
        if (file) {
          const parsed = await runTranscriptParser(deps, 'claude', file, { ...native.historyExclusions(), ...parseOpts }, parseClaudeTranscriptToTurns);
          history = parsed.turns || [];
        }
      }
      const live=require('../../core/claude-tool-details').compactClaudeTools(turns,{hubSessionId,threadId:native.sessionId});
      return { turns: applyTailLimit([...history, ...live].sort((a, b) => (a.ts || 0) - (b.ts || 0)), Number(parseOpts.limit), parseOpts.fromTail),
        transcriptPath: null, source: 'claude-stream-json', error: null };
    }
    const kind = session ? session.kind : inKind;
    // Public kind stays `deepseek` across the migration. A persisted Claude id
    // without a Codex id is the unambiguous marker for a pre-migration session;
    // it must keep using the Claude parser even when the live session is absent.
    const effectiveCcSessionId = (session && session.ccSessionId) || ccSessionId || null;
    const isLegacyDeepSeek = /^deepseek(?:-resume)?$/.test(String(kind || ''))
      && !!effectiveCcSessionId
      && !(session && session.codexSid);
    const runtimeKind = (session && session.transcriptKind)
      || (isLegacyDeepSeek ? 'deepseek-legacy' : kind);

    if(/^gemini(?:-resume)?$/.test(String(runtimeKind||''))){
      const bound=session||(hubSessionId?lookupSessionRecord(hubSessionId,deps)?.record:null);
      transcriptPath=bound?.transcriptPath||inPath||null;
      // 结构化 Antigravity 会话休眠（或 Hub 重启后还没唤醒）时也读 Hub 自己的轮次库，和在线时同一套轮次编号。
      // 以前这里读 agy 原生记录（编号 agy-N），唤醒后回到结构化编号，卡片按编号查重认不出同一轮，
      if(bound?.channel==='structured'){
        const saved=readSavedAcpTurns(hubSessionId,{limit:50,...opts,kind:'gemini'});
        if(saved.length)return {turns:saved,transcriptPath,error:null,source:'acp-store'};
      }
      if(!transcriptPath){
        // 交接鲁棒化：终端还没绑上原生记录（刚开 / 正在交回卡片）时，先给结构化留下的本地历史，不报错顶替历史区。
        const saved=readSavedAcpTurns(hubSessionId,{limit:50,...opts,kind:'gemini'});
        let managed=false;try{managed=!!sessionManager.isChannelManaged?.(hubSessionId);}catch{}
        if(saved.length||managed)return {turns:saved,transcriptPath:null,error:null,lastKnown:true,
          connectionError:'Antigravity 原生记录尚未绑定',source:saved.length?'last-known-acp-store':'last-known-empty'};
        return {turns:[],transcriptPath:null,
          error:isFreshSession(bound)?null:'Antigravity 原生记录尚未绑定，请等待 CLI 启动'};
      }
      const parseOpts={limit:50,fromTail:true,...opts,expectedSessionId:bound?.geminiChatId};
      const parsed=await runTranscriptParser(deps,'gemini',transcriptPath,parseOpts,
        require('../../core/gemini-transcript-parser').parseGeminiTranscriptToTurns);
      const turns=await withInheritedBranchTurns(args,deps,bound,parsed.turns,parseOpts,transcriptPath);
      return {turns,transcriptPath,error:null,source:bound?.geminiProjectHash==='antigravity'?'antigravity-cli':'gemini-cli'};
    }

    if (isCodexCliKind(runtimeKind)) {
      const liveRolloutPath = hubSessionId ? transcriptTap.getCodexRolloutPath(hubSessionId) : null;
      const expectedCodexSid = session && session.codexSid ? session.codexSid : null;
      if (liveRolloutPath && validateCodexRolloutPath(liveRolloutPath, expectedCodexSid)) {
        transcriptPath = liveRolloutPath;
      }
      if (!transcriptPath && session && session.transcriptPath
        && validateCodexRolloutPath(session.transcriptPath, expectedCodexSid)) {
        transcriptPath = session.transcriptPath;
      }
      if (!transcriptPath && inPath && validateCodexRolloutPath(inPath, expectedCodexSid)) {
        transcriptPath = inPath;
      }
      if (!transcriptPath && session && session.codexSid) {
        const bySid = findCodexRolloutBySid(
          session.codexSid,
          session.codexSessionsRoot || defaultCodexSessionsRoot,
        );
        if (bySid && validateCodexRolloutPath(bySid, session.codexSid)) transcriptPath = bySid;
      }
      if (!transcriptPath && session && session.codexAllowMtimeFallback && session.cwd) {
        const byCwd = findCodexRolloutByCwd(
          session.cwd,
          session.codexSessionsRoot || defaultCodexSessionsRoot,
          { sinceMs: session.createdAt || Date.now() },
        );
        if (byCwd && validateCodexRolloutPath(byCwd)) transcriptPath = byCwd;
      }
      if (!transcriptPath) {
        if (isFreshSession(session)) {
          return { turns: [], transcriptPath: null, error: null };
        }
        return { turns: [], transcriptPath: null, error: 'codex rollout not found' };
      }
      if (hubSessionId && transcriptPath && session && session.transcriptPath !== transcriptPath) {
        updateSessionTranscriptBinding(hubSessionId, { transcriptPath });
      }
      const parseOpts = { limit: 50, fromTail: true, ...(opts && typeof opts === 'object' ? opts : {}) };
      const parsed = await runTranscriptParser(deps, 'codex', transcriptPath, parseOpts, parseCodexRolloutToTurns);
      return {
        turns: await withInheritedBranchTurns(args, deps, session, parsed.turns, parseOpts, transcriptPath),
        transcriptPath,
        parseMs: parsed.meta.parseMs,
        parseCacheHit: !!parsed.meta.cacheHit,
        error: null,
      };
    }

    if (isKimiCliKind(runtimeKind)) {
      transcriptPath = (session && session.transcriptPath) || inPath || null;
      if (!transcriptPath && session && session.kimiSessionDir) {
        transcriptPath = require('path').join(session.kimiSessionDir, 'agents', 'main', 'wire.jsonl');
      }
      if (!transcriptPath) {
        return { turns: [], transcriptPath: null, error: isFreshSession(session) ? null : 'kimi wire transcript not found' };
      }
      if (hubSessionId && session && session.transcriptPath !== transcriptPath) {
        updateSessionTranscriptBinding(hubSessionId, { transcriptPath });
      }
      const parseOpts = { limit: 50, fromTail: true, ...(opts && typeof opts === 'object' ? opts : {}) };
      const parsed = await runTranscriptParser(deps, 'kimi', transcriptPath, parseOpts, parseKimiWireToTurns);
      return {
        turns: await withInheritedBranchTurns(args, deps, session, parsed.turns, parseOpts, transcriptPath),
        transcriptPath,
        parseMs: parsed.meta.parseMs,
        parseCacheHit: !!parsed.meta.cacheHit,
        error: null,
      };
    }

    transcriptPath = session && session.transcriptPath ? session.transcriptPath : null;
    if (!transcriptPath && inPath) {
      transcriptPath = inPath;
    }
    if (!transcriptPath && ccSessionId) {
      transcriptPath = findTranscriptByCCSessionId(ccSessionId);
    }
    if (!transcriptPath && hubSessionId) {
      if (session && session.ccSessionId) {
        transcriptPath = findTranscriptByCCSessionId(session.ccSessionId);
      }
    }
    const parseOpts = { limit: 50, fromTail: true, ...(opts && typeof opts === 'object' ? opts : {}) };
    const record = session || (hubSessionId ? lookupSessionRecord(hubSessionId, deps)?.record : null);
    if (String(record?.kind || inKind).replace(/-resume$/, '') === 'deepseek-acp'
      && transcriptPath && /[\\/]\.dsh[\\/]hub-events[\\/]/.test(transcriptPath)) {
      return { turns: require('../../core/dsh-cli-session').readDshCliTranscript(transcriptPath, parseOpts),
        transcriptPath, source: 'provider-cli', error: null };
    }
    // Cards and native sessions share one projection; legacy DeepSeek-Claude keeps its parser.
    const nativeProjection = typeof deps.parseClaudeTranscriptToNativeTurns === 'function'
      && !/^deepseek-legacy/.test(String(runtimeKind || ''));
    // Cards show a preview of each tool result and read the rest on demand;
    // screenshots and long outputs stay in the transcript (transcript-tool-compact).
    const parseClaudeFile = (file, options) => nativeProjection
      ? runTranscriptParser(deps, 'claude-native', file, { ...options, compactToolOutputs: true }, deps.parseClaudeTranscriptToNativeTurns)
      : runTranscriptParser(deps, 'claude', file, options, parseClaudeTranscriptToTurns);
    // Account switch: until the fork writes its file, the conversation so far
    // is the previous one. The binding stays on the fork's own path.
    const runtimeHome = lineage.runtimeHomeOf(transcriptPath)
      || (lineage.isRuntimeHome(record?.claudeConfigDir) ? record.claudeConfigDir : null);
    if (runtimeHome && !(transcriptPath && require('fs').existsSync(transcriptPath))) {
      const resting = lineage.restingTranscript(runtimeHome, transcriptPath);
      if (resting) {
        const parsed = await parseClaudeFile(resting, parseOpts);
        return { turns: await withAncestorTurns(parsed.turns, resting, parseOpts, parseClaudeFile), transcriptPath, error: null };
      }
    }
    if (!transcriptPath) {
      // 还没发过消息的分支：卡片先显示分支之前的对话（来自源会话），而不是空白。
      if (isUnsubmittedBranch(record)) {
        return { turns: await withInheritedBranchTurns(args, deps, session, [], parseOpts, null), transcriptPath: null, error: null };
      }
      return { turns: [], transcriptPath: null,
        error: isFreshSession(record) ? null : 'transcript not found' };
    }
    if (hubSessionId && transcriptPath && session && session.transcriptPath !== transcriptPath) {
      updateSessionTranscriptBinding(hubSessionId, { transcriptPath });
    }
    // Claude / CodeAgent 的 `--fork-session` 启动时 hook 就报上了分支自己的记录路径，
    // 但 CLI 第一轮才真正写这个文件。此前读它是 ENOENT，不是故障：先显示继承的源会话历史，
    // 文件出现后下一次刷新自然读到它（2026-10-13 公司版 CodeAgent 分支实测）。
    if (isUnsubmittedBranch(record, { allowBoundTranscript: true }) && !require('fs').existsSync(transcriptPath)) {
      return { turns: await withInheritedBranchTurns(args, deps, session, [], parseOpts, transcriptPath), transcriptPath, error: null };
    }
    const parseStartedAt = Date.now();
    const parsed = await parseClaudeFile(transcriptPath, parseOpts);
    const turns = await withAncestorTurns(parsed.turns, transcriptPath, parseOpts, parseClaudeFile);
    return {
      turns: await withInheritedBranchTurns(args, deps, session, turns, parseOpts, transcriptPath),
      transcriptPath,
      parseMs: typeof parsed.meta.parseMs === 'number' ? parsed.meta.parseMs : Date.now() - parseStartedAt,
      parseCacheHit: !!parsed.meta.cacheHit,
      error: null,
    };
  } catch (err) {
    // Some CLIs bind the future transcript path at startup. Only a genuinely
    // unused launch may treat that specific missing-file race as empty history.
    if ((err?.code === 'ENOENT' || /^ENOENT\b/.test(String(err?.message || '')))
        && isFreshSession(hubSessionId ? sessionManager.getSession(hubSessionId) : null, { allowMissingTranscript: true })) {
      return { turns: [], transcriptPath, error: null };
    }
    const message = err && err.message ? err.message : String(err);
    let managed = false;
    try { managed = !!(hubSessionId && sessionManager.isChannelManaged?.(hubSessionId)); } catch {}
    if (managed) return { turns: [], transcriptPath, error: null, connectionError: message, lastKnown: true, source: 'last-known-empty' };
    return { turns: [], transcriptPath, error: message };
  }
}

// A switched session's earlier conversation lives in the files before the
// fork. Same conversation, so no 分支前 mark. Only as much as the window needs.
async function withAncestorTurns(turns, transcriptPath, parseOpts, parseFile) {
  const limit = Number(parseOpts.limit);
  const bounded = Number.isFinite(limit) && parseOpts.fromTail !== false;
  if (Number.isFinite(limit) && limit < BRANCH_INHERITANCE_MIN_LIMIT) return turns;
  if (bounded && turns.length >= limit) return turns;
  let merged = turns;
  for (const file of lineage.ancestorTranscripts(transcriptPath).reverse()) {
    if (bounded && merged.length >= limit) break;
    // The preserved tail appears in both files, so ask for more than the gap.
    const parsed = await parseFile(file, bounded ? { ...parseOpts, limit: limit - merged.length + ANCESTOR_OVERLAP_TURNS } : parseOpts);
    merged = lineage.prependAncestorTurns(parsed.turns || [], merged);
  }
  return applyTailLimit(merged, limit, parseOpts.fromTail);
}

async function parseSessionTranscript(args = {}, deps) {
  const result = await parseProviderTranscript(args, deps);
  if (!args.hubSessionId) return result;
  // After observing real history, never reinterpret its later disappearance as
  // the normal missing-file interval of a brand-new launch.
  if (result.turns?.length && deps.sessionManager.getSession(args.hubSessionId)?.freshLaunch === true) {
    deps.sessionManager.updateSessionMeta?.(args.hubSessionId, { freshLaunch: false });
  }
  const { commandTranscriptStore, mergeCommandTurns } = require('../../core/command-transcript-store');
  const path = require('path'), fs = require('fs');
  if (!deps.commandTranscriptStore && !fs.existsSync(path.join(require('../../core/data-dir').getHubDataDir(), 'command-transcript.sqlite'))) return result;
  const commands = (deps.commandTranscriptStore || commandTranscriptStore()).read(args.hubSessionId);
  if (!commands.length) return result;
  return { ...result, turns: mergeCommandTurns(result.turns || [], commands, args.opts || {}) };
}

// 卡片 Ctrl+F 搜整个会话：和卡片同一条解析路径读全部回合，按正文检索，只回命中的回合 id 与位置。
const transcriptSearchCache = require('../../core/transcript-search-index').createTranscriptSearchCache();
// 整段会话的索引（Ctrl+F 与问题目录共用一份缓存）。
async function loadTranscriptIndex(args, deps) {
  const { buildSearchIndex } = require('../../core/transcript-search-index');
  const key = String(args.hubSessionId || args.transcriptPath || '');
  let index = transcriptSearchCache.get(key, args.transcriptPath || null);
  if (index) return { index, cached: true };
  const printBefore = args.transcriptPath ? transcriptSearchCache.fingerprint(args.transcriptPath) : null;
  const result = await parseSessionTranscript({ ...args, query: undefined,
    opts: { limit: 1e9, fromTail: true, includeBranchHistory: true } }, deps);
  if (result?.error) return { error: result.error };
  index = buildSearchIndex(result?.turns || []);
  const file = result?.transcriptPath || args.transcriptPath || null;
  transcriptSearchCache.set(key, file, index, file && file === args.transcriptPath && printBefore ? printBefore : undefined);
  return { index, cached: false };
}
async function searchSessionTranscript(args = {}, deps) {
  const { searchIndex } = require('../../core/transcript-search-index');
  const query = String(args.query || '');
  if (!query.trim()) return { totalTurns: 0, totalMatches: 0, hits: [], truncated: false };
  const started = Date.now();
  const loaded = await loadTranscriptIndex(args, deps);
  if (loaded.error) return { error: loaded.error, totalTurns: 0, totalMatches: 0, hits: [] };
  return { ...searchIndex(loaded.index, query), cached: loaded.cached, searchMs: Date.now() - started };
}
// 问题目录：重启后卡片只挂最近几页，早期提问从整段索引里列出（2026-12-03 走查第 5 条）。
async function sessionQuestionIndex(args = {}, deps) {
  const loaded = await loadTranscriptIndex(args, deps);
  if (loaded.error) return { error: loaded.error, totalTurns: 0, questions: [] };
  return require('../../core/transcript-search-index').questionList(loaded.index);
}

function registerTranscriptIpc(ipcMain, deps) {
  const {
    transcriptTap,
  } = deps;
  ipcMain.handle('codex-native:tool-result', (_event, reference = {}) => {
    const native=deps.sessionManager.getNativeCodex?.(reference.hubSessionId);
    if(!native?.readToolResult)throw Error('Codex 工具来源不可用，请重新载入会话');
    return native.readToolResult(reference);
  });
  ipcMain.handle('claude-native:tool-result', (_event, reference = {}) => {
    const native=deps.sessionManager.getNativeClaude?.(reference.hubSessionId);
    if(!native)throw Error('Claude 工具来源不可用，请重新载入会话');
    return require('../../core/claude-tool-details').readClaudeToolResult(native,reference);
  });
  ipcMain.handle('claude-native:tool-input', (_event, reference = {}) => {
    const native=deps.sessionManager.getNativeClaude?.(reference.hubSessionId);
    if(!native)throw Error('Claude 工具来源不可用，请重新载入会话');
    return require('../../core/claude-tool-details').readClaudeToolInput(native,reference);
  });

  ipcMain.handle('get-last-assistant-text', (_e, sessionId) => {
    const nativeCodex = (deps.sessionManager.getNativeSession?.(sessionId) || deps.sessionManager.getNativeCodex?.(sessionId));
    if (nativeCodex) return nativeCodex.finalText();
    const native = deps.sessionManager?.getNativeClaude?.(sessionId);
    // 最后一条答复几乎总在最近几组里；先只投影最近 4 组，没有再退回全量（2026-12-03 主进程内存）。
    if (native) { const last = turns => turns.filter(turn => turn.role === 'assistant').at(-1); return (last(native.transcript({ tailRecords: 4 })) || last(native.transcript()))?.text || null; }
    return transcriptTap.getLastAssistantText(sessionId);
  });

  ipcMain.handle('parse-session-transcript', async (_e, args = {}) => {
    return parseSessionTranscript(args, deps);
  });
  ipcMain.handle('search-session-transcript', async (_e, args = {}) => searchSessionTranscript(args, deps));
  ipcMain.handle('session-question-index', async (_e, args = {}) => sessionQuestionIndex(args, deps));
  ipcMain.handle('claude-transcript:tool-result', (_event, reference = {}) => readCompactedToolResult(reference));
}

module.exports = {
  parseSessionTranscript,
  searchSessionTranscript,
  sessionQuestionIndex,
  readCompactedToolResult,
  registerTranscriptIpc,
  runTranscriptParser,
};
