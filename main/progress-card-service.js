'use strict';
// 推给界面（会话行状态点、会话顶部进展条、左侧栏「进展」页）。
//
// 认卡：只认会话自己写过、改过的卡（原生记录里 Write / Edit / apply_patch 等写操作带着这个路径）。
//   只读过的卡不算——引用别的会话时常会读别人的卡，按「提到过」认会把别人的进展挂到自己身上。
//   同一会话写过多张时取最近修改的一张。Claude 和 Codex 都有原生记录，两边同样适用。
// 读取：每 15 秒轮询一次。原生记录只读新增部分，卡只在修改时间变化时重读；没有卡的会话什么都不做。
//   第一次见到记录先读末尾，开头部分在后台分轮补读认卡（见 BACKFILL_BUDGET）。
// 代写：会话在跑、卡超过 40 分钟没更新（或卡里还没有白话块）时，用低档模型读卡和最近的对话写一句白话，
//   标明「系统代写」。同一会话 30 分钟最多代写一次，全局同时只跑一个；Agent 一更新卡就换回它写的版本。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseProgressCard, parseProgressOverview, assistantTextFromRecord, classifyCard, STALE_MS } = require('../core/progress-card');
const { getSessionRuntimeTruth } = require('../core/session-runtime-truth');
const { displayUserText } = require('../core/synthetic-user-filter');

const POLL_MS = 15000;
const CHUNK_BYTES = 1024 * 1024;          // 每次轮询每个会话最多读这么多新记录，长记录分几轮读完
const TICK_BUDGET = 4 * 1024 * 1024;      // 每轮所有会话合计最多读这么多，避免同步读卡住主进程
const FIRST_READ_TAIL = 16 * 1024 * 1024; // 第一次见到一份记录先从末尾这么多开始读，最近写的卡马上能显示
// 末尾之前的部分在后台补读（2026-11-04）：长跑的负责人会话记录远超 16 MB，开头写的卡只在后面「改」，
// 改动不一定落在末尾 16 MB 里，实测 3 个负责人漏认 2 张卡。补读只找本会话写过的卡路径，每轮限量，读完就停。
const BACKFILL_BUDGET = 8 * 1024 * 1024;   // 每轮所有会话合计最多补读这么多
const BACKFILL_OVERLAP = 4096;             // 分块边界上的路径也能认出
const MAX_CARDS = 20;
const CARD_MAX_BYTES = 64 * 1024;
const GHOST_COOLDOWN_MS = 30 * 60 * 1000;
// Codex 的工具参数是 JSON 里再套一层 JSON，反斜杠会变成 4 个，所以分隔符认 1–4 个（同 core/dsh-card-reminder.mjs）。
const CARD_PATH = /[A-Za-z]:(?:[\\/]{1,4}[^\\/\n"'`<>|*?:]+)*?[\\/]{1,4}[^\\/\n"'`<>|*?:]*(?:进展卡|状态卡)[^\\/\n"'`<>|*?:]*\.md/g;
// 写操作的「目标路径」紧跟在这些标记后面，只认紧跟着的那个路径。
// 不能按「一行里既有写操作又有卡路径」来认：Codex 常在一条命令里先读几张别人的卡、再写别的文件
// （2026-10-27 用 10-22 的真实记录实测，那样会把 claude1 的卡算到 codex 会话头上）。
const WRITE_TARGET = /"name"\s*:\s*\\{0,2}"(?:Write|Edit|MultiEdit)\\{0,2}"\s*,\s*\\{0,2}"input\\{0,2}"\s*:\s*\{\s*\\{0,2}"file_path\\{0,2}"\s*:\s*\\{0,2}"|\*\*\* (?:Add|Update) File:\s*|(?:Set-Content|Add-Content|Out-File)(?:\s+-(?:LiteralPath|Path|FilePath|Encoding\s+\S+|NoNewline|Force))*\s+['"\\]{0,3}|WriteAllText\(\s*['"\\]{0,3}|open\(\s*r?['"\\]{1,3}(?=[^'"]*['"\\]{1,3}\s*,\s*['"\\]{1,3}[wa])|Path\(\s*r?['"\\]{1,3}(?=[^)]*\)\.write_text)/g;
const RELATIVE_CARD = /^[^\\/\n"'`<>|*?:]*(?:[\\/]{1,4}[^\\/\n"'`<>|*?:]+)*?(?:进展卡|状态卡)[^\\/\n"'`<>|*?:]*\.md/;

function normalizePath(p) { return /^[A-Za-z]:/.test(p) ? p.replace(/[\\/]{1,4}/g, '\\') : path.normalize(p); }

function addMatchedCardTarget(out, candidate, cwd) {
  const raw = String(candidate || '').trim();
  if (!raw || !raw.includes('卡')) return;
  const abs = /^[A-Za-z]:/.test(raw) && new RegExp(CARD_PATH.source).exec(raw);
  if (abs && abs.index === 0) { out.add(normalizePath(abs[0])); return; }
  const rel = cwd && !/^[A-Za-z]:/.test(raw) && RELATIVE_CARD.exec(raw);
  if (rel) out.add(normalizePath(path.win32.resolve(cwd, normalizePath(rel[0]))));
}

function decodeAntigravityArgString(val) {
  if (typeof val !== 'string') return '';
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return val;
}

function extractAntigravityUserText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const extracted = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw)?.[1] ?? raw;
  const cleaned = displayUserText(extracted);
  return typeof cleaned === 'string' ? cleaned.trim() : '';
}

/** 按原生身份补算未显式绑定 transcriptPath 的会话记录路径（结构化 Claude 与 Antigravity）。 */
function resolveSessionTranscriptPath(session, {
  fsImpl = fs,
  env = process.env,
  getConfig = () => { try { return require('../core/hub-config').getConfig(); } catch { return {}; } },
} = {}) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.transcriptPath === 'string' && session.transcriptPath) return session.transcriptPath;
  const kind = String(session.kind || '');
  const homeDir = env.CLAUDE_HUB_HOME_DIR || env.USERPROFILE || env.HOME || os.homedir();
  if (/^claude(?:-resume)?$/i.test(kind) && session.ccSessionId && session.cwd) {
    try {
      const { projectSlug } = require('../core/claude-transcript-locator');
      const cfgDir = session.claudeConfigDir || path.join(homeDir, '.claude');
      const file = path.join(cfgDir, 'projects', projectSlug(session.cwd), `${session.ccSessionId}.jsonl`);
      if (fsImpl.existsSync(file)) return file;
    } catch {}
  }
  if (/^gemini(?:-resume)?$/i.test(kind) || session.runtimeBackend === 'agy-acp') {
    const chatId = session.geminiChatId || session.acpSid || session.nativeRuntime?.threadId || null;
    const { UUID } = require('../core/antigravity-config');
    if (chatId && UUID.test(String(chatId))) {
      const homes = [];
      const pushHome = h => { if (h && !homes.includes(h)) homes.push(h); };
      if (!session.antigravityProfile) pushHome(env.AI_HUB_ANTIGRAVITY_HOME);
      try {
        const cfg = (typeof getConfig === 'function' ? getConfig() : null) || {};
        const { storedProfiles } = require('../core/antigravity-subscription-profiles');
        const profId = session.antigravityProfile || cfg.antigravitySubscriptionProfile || 'default';
        const row = storedProfiles(cfg.antigravitySubscriptionProfiles, homeDir).find(p => p.id === profId);
        if (row) pushHome(row.home || homeDir);
      } catch {}
      pushHome(env.AI_HUB_ANTIGRAVITY_HOME);
      pushHome(homeDir);
      for (const h of homes) {
        const logsDir = path.join(h, '.gemini', 'antigravity-cli', 'brain', String(chatId), '.system_generated', 'logs');
        for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
          const candidate = path.join(logsDir, name);
          try { if (fsImpl.existsSync(candidate)) return candidate; } catch {}
        }
      }
    }
  }
  return null;
}

/** 从一段原生记录里找出这个会话写过的进展卡路径；相对路径按会话工作目录补全。 */
// before：只认在这个位置之前开头的匹配（分块读超长行时，尾巴留到下一块再认，避免截出半截路径）。
function writtenCardPaths(text, cwd = '', { before = Infinity } = {}) {
  const s = String(text || ''), out = new Set();
  if (!s.includes('卡')) return [];
  for (const m of s.matchAll(WRITE_TARGET)) {
    if (m.index >= before) break;
    const rest = s.slice(m.index + m[0].length, m.index + m[0].length + 400);
    const abs = /^[A-Za-z]:/.test(rest) && new RegExp(CARD_PATH.source).exec(rest);
    if (abs && abs.index === 0) { out.add(normalizePath(abs[0])); continue; }
    const rel = cwd && !/^[A-Za-z]:/.test(rest) && RELATIVE_CARD.exec(rest);
    if (rel) out.add(normalizePath(/^[A-Za-z]:/.test(cwd) ? path.win32.resolve(cwd, normalizePath(rel[0])) : path.resolve(cwd, rel[0])));
  }
  if (s.includes('write_file') || s.includes('edit_file')) {
    let offset = 0;
    for (const line of s.split('\n')) {
      const lineStart = offset;
      offset += line.length + 1;
      if (lineStart >= before) break;
      if (!line.includes('卡') || !(line.includes('write_file') || line.includes('edit_file'))) continue;
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      let rec;
      try { rec = JSON.parse(trimmed); } catch { continue; }
      for (const tc of Array.isArray(rec.tool_calls) ? rec.tool_calls : []) {
        if (!tc || (tc.name !== 'write_file' && tc.name !== 'edit_file')) continue;
        const p = decodeAntigravityArgString(tc.args && tc.args.Path);
        if (p) addMatchedCardTarget(out, p, cwd);
      }
    }
  }
  return [...out];
}

function stripReadOnlySegmentsForOwnDir(line) {
  if (!line.includes('卡')) return '';
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return line;
  let rec;
  try { rec = JSON.parse(trimmed); } catch { return line; }
  if (rec.type === 'TOOL_RESULT' || rec.type === 'function_call_output') return '';
  if (rec.source === 'MODEL') {
    if (rec.type !== 'PLANNER_RESPONSE') return '';
    const parts = [];
    if (typeof rec.content === 'string') parts.push(rec.content);
    if (typeof rec.response === 'string') parts.push(rec.response);
    for (const tc of Array.isArray(rec.tool_calls) ? rec.tool_calls : []) {
      if (!tc || tc.name === 'read_file' || tc.name === 'find_by_name' || tc.name === 'grep_search' || tc.name === 'list_dir') continue;
      parts.push(JSON.stringify(tc));
    }
    return parts.join('\n');
  }
  if (rec.message && Array.isArray(rec.message.content)) {
    const kept = rec.message.content.filter(c => c && c.type !== 'tool_result' && !(c.type === 'tool_use' && c.name === 'Read'));
    return kept.length ? JSON.stringify(kept) : '';
  }
  return line;
}

function cardsInOwnDirectory(text, cwd = '', { before = Infinity } = {}) {
  const dir = normalizePath(String(cwd || '')).replace(/\\$/, '').toLowerCase();
  if (!dir || /^[a-z]:(\\aiwork|\\vibe\\_scratch|\\users\\[^\\]+)?$/.test(dir)) return [];
  const out = new Set();
  const raw = String(text || '');
  let offset = 0;
  for (const line of raw.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    if (lineStart >= before) break;
    const maxInLine = before - lineStart;
    const cleaned = stripReadOnlySegmentsForOwnDir(line.slice(0, maxInLine));
    if (!cleaned) continue;
    for (const m of cleaned.matchAll(CARD_PATH)) {
      const p = normalizePath(m[0]);
      if (p.toLowerCase().startsWith(dir + '\\')) out.add(p);
    }
  }
  return [...out];
}

/** 从原生记录末尾取最近的对话正文（Claude、Codex 与 Antigravity 的格式都认），给代写用。 */
function recentDialogue(text, { maxItems = 30, maxChars = 500 } = {}) {
  const items = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'USER_INPUT' || rec.source === 'USER_EXPLICIT') {
      const cleaned = extractAntigravityUserText(rec.content).replace(/\s+/g, ' ').trim();
      if (cleaned && !INJECTED.test(cleaned)) items.push(`用户：${cleaned.slice(0, maxChars)}`);
      continue;
    }
    if (rec.source === 'MODEL') {
      if (rec.type === 'PLANNER_RESPONSE' && typeof rec.content === 'string') {
        const t = rec.content.replace(/\s+/g, ' ').trim();
        if (t) items.push(`AI：${t.slice(0, maxChars)}`);
      }
      continue;
    }
    const msg = rec.message || rec.payload || rec;
    // Codex 的 event_msg 靠 payload.type 区分 user_message / agent_message。
    const role = msg.role || (rec.payload && rec.payload.type) || rec.type || '';
    const parts = [];
    const content = msg.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) for (const c of content) if (c && typeof c.text === 'string' && /text/.test(c.type || 'text')) parts.push(c.text);
    if (typeof msg.message === 'string') parts.push(msg.message);
    const t = parts.join('\n').replace(/\s+/g, ' ').trim();
    if (!t || /^<(?:system-reminder|command-|local-command)/.test(t)) continue;
    const who = /user/.test(role) ? '用户' : /assistant|agent/.test(role) ? 'AI' : null;
    if (who) items.push(`${who}：${t.slice(0, maxChars)}`);
  }
  return items.slice(-maxItems).join('\n');
}

// 用户亲手发的最后一条消息的时间（2026-10-28）：晚于卡的最后一次更新，就当「等你拍板」已经回复过了，
// 不再标橙——Agent 常常回复完就继续干活，忘了回卡上把「等你拍板」改回「无」。
// Claude 记录里人发的消息带 origin.kind=human；Codex 与 Antigravity 的用户消息里混着规则、环境信息等自动注入，按开头排除。
const INJECTED = /^\s*(?:<|#\s*AGENTS\.md|（Hub 提示|【(?:上下文|额度|压缩|引用|Hub\s)|\[Request interrupted)/;
function humanMessageTimes(text) {
  let last = 0;
  for (const line of String(text || '').split('\n')) {
    const isAgyUser = (line.includes('"USER_INPUT"') || line.includes('"USER_EXPLICIT"')) && line.includes('"created_at"');
    if (!isAgyUser && (!line.includes('"user') || !line.includes('"timestamp"'))) continue;
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    let human = false;
    let tsRaw = rec.timestamp;
    if (rec.type === 'USER_INPUT' || rec.source === 'USER_EXPLICIT') {
      const cleaned = extractAntigravityUserText(rec.content);
      human = Boolean(cleaned) && !INJECTED.test(cleaned);
      tsRaw = rec.created_at || rec.timestamp;
    } else if (rec.type === 'user' && rec.message && !rec.isMeta && !rec.isSidechain) {
      const c = rec.message.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) && !c.some(x => x && x.type === 'tool_result') ? c.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '';
      human = Boolean(text) && (rec.origin && rec.origin.kind ? rec.origin.kind === 'human' : !INJECTED.test(text));
    } else if (rec.type === 'response_item' && rec.payload && rec.payload.type === 'message' && rec.payload.role === 'user') {
      const text = (rec.payload.content || []).filter(x => x && typeof x.text === 'string').map(x => x.text).join('\n');
      human = Boolean(text.trim()) && !INJECTED.test(text);
    } else if (rec.type === 'event_msg' && rec.payload && rec.payload.type === 'user_message') {
      human = Boolean(String(rec.payload.message || '').trim()) && !INJECTED.test(String(rec.payload.message));
    }
    const at = human ? Date.parse(tsRaw) : NaN;
    if (Number.isFinite(at) && at > last) last = at;
  }
  return last;
}

const GHOST_PROMPT = (card, dialogue) => `你在帮一位不看代码的负责人了解一个正在运行的 AI 长任务。下面是任务的进展卡（可能过期）和最近的对话。
用中文写一句话（不超过 60 个字）说明这个任务现在在做什么、有没有卡住；只输出这一句，不加标题、符号、引号或前缀。

【进展卡】
${String(card || '（没有）').slice(0, 6000)}

【最近的对话】
${String(dialogue || '（没有）').slice(-8000)}`;

// 与自动标题共用 DeepSeek 官方端点、模型和 HTTP 传输；无密钥或失败时不代写。
function deepseekSummarizer({ getConfig = () => require('../core/hub-config').getConfig(),
  request = require('./auto-title-manager').postJsonForAutoTitle, timeoutMs = 8000 } = {}) {
  return async prompt => {
    const policy = require('../core/company-ai-policy');
    if (policy.companyOnly()) return '';
    const apiKey = getConfig().deepseekApiKey;
    if (!apiKey) return '';
    policy.assertExternalAiAllowed();
    const { status, body } = await request('https://api.deepseek.com/chat/completions', {
      model: require('./auto-title-manager').AUTO_TITLE_DEEPSEEK_MODEL,
      thinking: { type: 'disabled' }, messages: [{ role: 'user', content: prompt }],
      temperature: 0.2, max_tokens: 160,
    }, { authorization: `Bearer ${apiKey}` }, timeoutMs);
    if (status !== 200) throw new Error(`DeepSeek HTTP ${status}`);
    return String(JSON.parse(body).choices?.[0]?.message?.content || '').trim();
  };
}
// 模型偶尔会带上回复格式里的标记，只留第一句正文。
function tidyGhost(text) {
  const line = String(text || '').split(/\r?\n/).map(l => l.replace(/^[\s>#*\-📌]+|\*\*/g, '').trim()).find(Boolean) || '';
  return line.replace(/^(白话解读|一句话|总结)[:：]\s*/, '').slice(0, 120);
}

function latestProgressOverview(text) {
  let latest = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let record; try { record = JSON.parse(line); } catch { continue; }
    const body = assistantTextFromRecord(record);
    const overview = parseProgressOverview(body);
    if (!overview) continue;
    const at = Date.parse(record.timestamp || record.created_at || '') || 0;
    latest = { text: overview, at };
  }
  return latest;
}

function createProgressCardService({
  getSessions, sendToRenderer = () => {}, summarize = deepseekSummarizer(), now = () => Date.now(),
  pollMs = POLL_MS, staleMs = STALE_MS, ghostCooldownMs = GHOST_COOLDOWN_MS, fsImpl = fs, logger = console,
  firstReadTail = FIRST_READ_TAIL, backfillBudget = BACKFILL_BUDGET, getConfig,
} = {}) {
  const tracked = new Map();   // sessionId → { transcriptPath, offset, cards:Set, cardPath, mtimeMs, text, parsed, ghost, ghostAt }
  let timer = null, busy = false, ghostRunning = false, lastSent = '';
  // 「在跑」以界面上的判断为准：Claude / Codex 走终端时运行状态由渲染进程按 CLI 钩子算出（会话列表的绿圈），
  // 主进程的会话信息里没有。渲染进程每几秒报一次正在跑的会话；超过 30 秒没报才退回主进程自己的判断。
  let runningReport = null, runningReportAt = 0;
  function isRunning(session) {
    if (runningReport && now() - runningReportAt < 30000) return runningReport.has(session.id);
    return getSessionRuntimeTruth(session).state === 'running';
  }
  function setRunning(ids) {
    const next = new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string'));
    const changed = !runningReport || next.size !== runningReport.size || [...next].some(id => !runningReport.has(id));
    runningReport = next; runningReportAt = now();
    if (changed) publish();
  }

  // 只读到最后一个完整行为止：换行是单字节，切点不会落在汉字中间，路径也不会被切成两半。
  // 返回 [文本, 读了多少字节]。
  const REWRITE_TAIL_BYTES = 4096;
  const REWRITE_WINDOW_BYTES = 256 * 1024;
  function readSlice(filePath, pos, len) {
    const out = Buffer.alloc(len);
    const fd = fsImpl.openSync(filePath, 'r');
    try { fsImpl.readSync(fd, out, 0, len, pos); } finally { fsImpl.closeSync(fd); }
    return out;
  }
  function sha1(buf) {
    return crypto.createHash('sha1').update(buf).digest('hex');
  }
  function readNew(t, budget) {
    if (budget <= 0) return ['', 0];
    let st; try { st = fsImpl.statSync(t.transcriptPath, { bigint: true }); } catch { return ['', 0]; }
    const size = Number(st.size);
    const statKey = `${size}:${st.mtimeNs ?? st.mtimeMs}:${st.ctimeNs ?? st.ctimeMs ?? ''}:${st.ino ?? ''}`;
    let extraUsed = 0;
    let rewritten = false;

    if (t.checkRewrite && t.offset != null && size >= t.offset && t.offset > 0) {
      let tailChanged = false;
      const tailLen = Math.min(REWRITE_TAIL_BYTES, size, budget - extraUsed);
      let tailBuf = null;
      if (tailLen > 0) {
        tailBuf = readSlice(t.transcriptPath, size - tailLen, tailLen);
        extraUsed += tailLen;
        if (t.lastTailBuf && t.lastTailBuf.length === tailLen && !tailBuf.equals(t.lastTailBuf)) tailChanged = true;
      }
      if (size === t.offset) {
        if (statKey !== t.lastStatKey || tailChanged) rewritten = true;
        else {
          if (tailBuf) t.lastTailBuf = tailBuf;
          return ['', extraUsed];
        }
      } else if (t.windowDigest && t.windowLen > 0) {
        const winLen = Math.min(t.windowLen, t.offset);
        if (budget - extraUsed < winLen) return ['', extraUsed];    // 预算不足以校验历史窗口时留到下轮再读，不超读也不漏检覆写
        const curWin = readSlice(t.transcriptPath, t.offset - winLen, winLen);
        extraUsed += winLen;
        if (winLen !== t.windowLen || sha1(curWin) !== t.windowDigest) rewritten = true;
      }
    }

    if (t.offset == null || size < t.offset || rewritten) {           // 第一次见到、重写变短或原地覆写：已认出的卡保留
      t.offset = Math.max(0, size - firstReadTail); t.aligned = t.offset === 0;
      t.backfill = t.offset > 0 ? { pos: 0, end: t.offset } : null;    // 跳过的开头部分留给后台补读
      t.windowLen = 0; t.windowDigest = ''; t.lastTailBuf = null;
    }
    const remainBudget = budget - extraUsed;
    if (size <= t.offset || remainBudget <= 0) {
      if (size === t.offset) t.lastStatKey = statKey;
      return ['', extraUsed];
    }
    const len = Math.min(size - t.offset, CHUNK_BYTES, remainBudget);
    const buf = readSlice(t.transcriptPath, t.offset, len);
    extraUsed += len;
    let end = buf.lastIndexOf(0x0a) + 1;
    if (end === 0) end = len === CHUNK_BYTES ? len : 0;              // 一行比一块还长：整块跳过；不满一块说明行还没写完，下轮再读
    t.offset += end;
    if (t.checkRewrite && end > 0 && t.offset === size) {
      const winLen = Math.min(t.offset, REWRITE_WINDOW_BYTES);
      if (end >= winLen) {
        t.windowLen = winLen;
        t.windowDigest = sha1(buf.subarray(end - winLen, end));
      } else if (budget - extraUsed >= winLen) {
        const winBuf = readSlice(t.transcriptPath, t.offset - winLen, winLen);
        extraUsed += winLen;
        t.windowLen = winLen;
        t.windowDigest = sha1(winBuf);
      } else {
        t.windowLen = 0; t.windowDigest = '';
      }
      if (end >= Math.min(REWRITE_TAIL_BYTES, size)) {
        t.lastTailBuf = Buffer.from(buf.subarray(end - Math.min(REWRITE_TAIL_BYTES, size), end));
      } else {
        t.lastTailBuf = null;
      }
    } else if (t.checkRewrite && t.offset < size) {
      t.windowLen = 0; t.windowDigest = ''; t.lastTailBuf = null;
    }
    if (t.offset === size) t.lastStatKey = statKey;
    let text = buf.subarray(0, end).toString('utf8');
    if (!t.aligned) { text = text.slice(text.indexOf('\n') + 1); t.aligned = true; }   // 从记录中间开始读时，丢掉半行
    return [text, extraUsed];
  }

  // 补读跳过的开头部分，只认本会话写过的卡。找到的卡比末尾认出的旧，排在前面（超过上限时先被挤掉）。
  function backfillCards(t, cwd, budget) {
    const b = t.backfill;
    if (!b || budget <= 0) return 0;
    const len = Math.min(b.end - b.pos, CHUNK_BYTES, budget);
    if (len <= 0) { t.backfill = null; return 0; }
    const buf = Buffer.alloc(len); const fd = fsImpl.openSync(t.transcriptPath, 'r');
    try { fsImpl.readSync(fd, buf, 0, len, b.pos); } finally { fsImpl.closeSync(fd); }
    const text = buf.toString('utf8');
    const written = writtenCardPaths(text, cwd);
    if (written.length) {
      t.writtenCards = new Set([...new Set(written.filter(p => !t.writtenCards.has(p))), ...t.writtenCards]);
      while (t.writtenCards.size > MAX_CARDS) t.writtenCards.delete(t.writtenCards.values().next().value);
    }
    const found = [...written, ...cardsInOwnDirectory(text, cwd)].filter(p => !t.cards.has(p));
    if (found.length) {
      t.cards = new Set([...new Set(found), ...t.cards]);
      while (t.cards.size > MAX_CARDS) t.cards.delete(t.cards.values().next().value);
    }
    if (b.pos + len >= b.end) t.backfill = null;
    else b.pos += Math.max(1, len - BACKFILL_OVERLAP);
    return len;
  }

  function newestFromSet(t, set) {
    let best = null;
    for (const p of [...set]) {
      try { const st = fsImpl.statSync(p); if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: st.mtimeMs }; }
      catch { set.delete(p); t.cards.delete(p); }                      // 卡已被删掉或挪走，不再每轮去查
    }
    return best;
  }
  function newestCard(t) {
    if (t.writtenCards && t.writtenCards.size) {
      const w = newestFromSet(t, t.writtenCards);
      if (w) return w;
    }
    return newestFromSet(t, t.cards);
  }
  function addCard(t, p, written = false) {
    t.cards.delete(p); t.cards.add(p);                                 // 最近写过的排到最后
    while (t.cards.size > MAX_CARDS) t.cards.delete(t.cards.values().next().value);
    if (written) {
      t.writtenCards.delete(p); t.writtenCards.add(p);
      while (t.writtenCards.size > MAX_CARDS) t.writtenCards.delete(t.writtenCards.values().next().value);
    }
  }

  function entryFor(session, t) {
    if (!t.cardPath || !t.parsed) {
      if (t.overview && t.overview.text) {
        return { sessionId: session.id, title: session.title || '', kind: session.kind || '', cardPath: null,
          mtimeMs: t.overview.at || t.overviewSeenAt || now(), overview: t.overview.text, overviewAt: t.overview.at || t.overviewSeenAt || null,
          running: isRunning(session), group: 'overview', stale: false, plain: null, ghost: null };
      }
      return null;
    }
    const running = isRunning(session);
    // 卡更新之后用户又发过消息：拍板按「已回复」处理，分栏照没有拍板时的状态排。
    const answeredAt = t.parsed.plain && t.parsed.plain.decision && t.lastHumanAt > t.mtimeMs + 3000 ? t.lastHumanAt : 0;
    const plainForGroup = answeredAt ? { ...t.parsed.plain, decision: null } : t.parsed.plain;
    const { group, stale } = classifyCard({ plain: plainForGroup, mtimeMs: t.mtimeMs, running, now: now(), staleMs });
    const ghost = t.ghost && t.ghost.forMtime === t.mtimeMs ? t.ghost : null;
    return { sessionId: session.id, title: session.title || '', kind: session.kind || '', cardPath: t.cardPath, mtimeMs: t.mtimeMs,
      running, group: group === 'unknown' && ghost ? (stale ? 'risk' : 'ok') : group, stale,
      cardTitle: t.parsed.title, goal: t.parsed.goal, done: t.parsed.done, total: t.parsed.total, plain: t.parsed.plain,
      decisionAnsweredAt: answeredAt || null,
      ghost: ghost ? { line: ghost.line, at: ghost.at } : null };
  }

  function needsGhost(entry, t) {
    if (!entry || !entry.cardPath || !entry.running || ghostRunning || !summarize) return false;
    if (!(entry.stale || !entry.plain)) return false;
    if (t.ghost && t.ghost.forMtime === t.mtimeMs) return false;                 // 这一版卡已经代写过
    return !t.ghostAt || now() - t.ghostAt >= ghostCooldownMs;
  }

  async function ghostWrite(session, t) {
    const sessionId = session.id;
    ghostRunning = true; t.ghostAt = now();
    logger.info?.(`[progress-card] 开始代写：${sessionId}（卡 ${Math.round((now() - t.mtimeMs) / 60000)} 分钟没更新）`);
    const forMtime = t.mtimeMs;
    try {
      let tail = '';
      try {
        const st = fsImpl.statSync(t.transcriptPath), len = Math.min(st.size, 1024 * 1024), buf = Buffer.alloc(len);
        const fd = fsImpl.openSync(t.transcriptPath, 'r'); try { fsImpl.readSync(fd, buf, 0, len, st.size - len); } finally { fsImpl.closeSync(fd); }
        tail = buf.toString('utf8');
      } catch {}
      const line = tidyGhost(await summarize(GHOST_PROMPT(t.text, recentDialogue(tail))));
      // 代写期间会话可能已关闭、换了记录或卡被更新：只有还是同一张卡的同一版才采用。
      if (line && tracked.get(sessionId) === t && t.mtimeMs === forMtime) { t.ghost = { line, at: now(), forMtime }; publish(true); }
      else logger.info?.(`[progress-card] 代写结果未采用：${sessionId}（会话已关闭或卡已更新）`);
    } catch (e) {
      logger.warn?.('[progress-card] 代写失败：', e && e.message);
    } finally { ghostRunning = false; }
  }

  function snapshot() {
    const out = [];
    for (const s of getSessions() || []) {
      const t = tracked.get(s.id); const e = t && entryFor(s, t); if (e) out.push(e);
    }
    return out;
  }

  function publish(force = false) {
    const cards = snapshot();
    const key = JSON.stringify(cards.map(c => [c.sessionId, c.cardPath, c.mtimeMs, c.group, c.stale, c.running, c.title, c.overview, c.ghost && c.ghost.at, c.decisionAnsweredAt]));
    if (!force && key === lastSent) return cards;
    lastSent = key;
    sendToRenderer('progress-cards:changed', { cards, at: now() });
    return cards;
  }

  function tick() {
    if (busy) return; busy = true;
    try {
      const sessions = getSessions() || [], alive = new Set();
      let budget = TICK_BUDGET, backfill = backfillBudget;
      for (const s of sessions) {
        if (!s || !s.id) continue;
        const transcriptPath = resolveSessionTranscriptPath(s, { fsImpl, getConfig });
        if (!transcriptPath) continue;
        alive.add(s.id);
        let t = tracked.get(s.id);
        const checkRewrite = /^gemini(?:-resume)?$/i.test(String(s.kind || '')) || s.runtimeBackend === 'agy-acp' || /(?:^|[\\/])transcript(?:_full)?\.jsonl$/i.test(transcriptPath);
        if (!t || t.transcriptPath !== transcriptPath) {
          // 换了原生记录（压缩、续接、换号）：已认出的卡保留，新记录从末尾一段开始读。
          t = { ...(t || {}), cards: t ? t.cards : new Set(), writtenCards: t && t.writtenCards ? t.writtenCards : new Set(), transcriptPath, offset: null, aligned: false, backfill: null, anchor: null, checkRewrite };
          tracked.set(s.id, t);
        } else {
          t.checkRewrite = checkRewrite;
        }
        const [chunk, used] = readNew(t, budget);
        budget -= used;
        if (t.backfill && backfill > 0) {
          try { backfill -= backfillCards(t, s.cwd, backfill); }
          catch (e) { t.backfill = null; logger.warn?.('[progress-card] 补读记录开头失败：', s.id, e && e.message); }
        }
        if (chunk) {
          for (const p of writtenCardPaths(chunk, s.cwd)) addCard(t, p, true);
          for (const p of cardsInOwnDirectory(chunk, s.cwd)) addCard(t, p, false);
          t.lastHumanAt = Math.max(t.lastHumanAt || 0, humanMessageTimes(chunk));
          const overview = latestProgressOverview(chunk);
          if (overview) { t.overview = overview; t.overviewSeenAt = now(); }
        }
        const card = newestCard(t);
        if (!card) { t.cardPath = null; t.parsed = null; if (!t.overview) continue; }
        if (card && (card.path !== t.cardPath || card.mtimeMs !== t.mtimeMs)) {
          try {
            const text = fsImpl.readFileSync(card.path, 'utf8').slice(0, CARD_MAX_BYTES);
            Object.assign(t, { cardPath: card.path, mtimeMs: card.mtimeMs, text, parsed: parseProgressCard(text) });
          } catch { continue; }
        }
        const entry = entryFor(s, t);
        if (needsGhost(entry, t)) void ghostWrite(s, t);
      }
      for (const id of tracked.keys()) if (!alive.has(id)) tracked.delete(id);
      publish();
    } catch (e) {
      logger.warn?.('[progress-card] 轮询失败：', e && e.message);
    } finally { busy = false; }
  }

  function start() { if (!timer) { tick(); timer = setInterval(tick, pollMs); timer.unref?.(); } }
  function stop() { if (timer) clearInterval(timer); timer = null; }
  function registerIpc(ipcMain) {
    ipcMain.handle('progress-cards:get', () => ({ ok: true, cards: snapshot(), at: now() }));
    ipcMain.on('progress-cards:running', (_e, ids) => setRunning(ids));
  }
  return { start, stop, tick, snapshot, registerIpc, setRunning, _tracked: tracked };
}

module.exports = { createProgressCardService, resolveSessionTranscriptPath, writtenCardPaths, cardsInOwnDirectory, humanMessageTimes, recentDialogue, latestProgressOverview, tidyGhost, deepseekSummarizer, GHOST_PROMPT };
