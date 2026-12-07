'use strict';
const fs = require('fs');
const path = require('path');
const {UUID,receiptsFile,inferContextWindow} = require('./antigravity-config');
const {displayUserText,hubAttachedFields} = require('./synthetic-user-filter');
const {withTurnSpeed} = require('./turn-speed-metrics');
const hash=text=>require('crypto').createHash('sha256').update(text).digest('hex');
function decodeToolArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string' && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        const parsed = JSON.parse(v);
        out[k] = typeof parsed === 'string' ? parsed : v;
        continue;
      } catch {}
    }
    out[k] = v;
  }
  return out;
}
function extractMediaAttachments(media) {
  if (!Array.isArray(media) || !media.length) return [];
  const out = [];
  for (const item of media) {
    if (!item || typeof item !== 'object') continue;
    const uri = typeof item.uri === 'string' ? item.uri.trim() : '';
    const mime = typeof item.mime_type === 'string' ? item.mime_type.trim() : '';
    if (!uri) continue;
    let filePath = uri;
    if (/^file:\/\//i.test(filePath)) {
      try { filePath = decodeURIComponent(filePath.replace(/^file:\/\//i, '')); } catch { filePath = filePath.replace(/^file:\/\//i, ''); }
      filePath = filePath.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
    }
    out.push({ path: filePath, ...(mime ? { mimeType: mime } : {}) });
  }
  return out;
}
function extractStepUsage(row, model) {
  const hasIn = Number.isFinite(row.input_tokens);
  const hasCache = Number.isFinite(row.cache_read_tokens);
  const hasOut = Number.isFinite(row.output_tokens);
  if (!hasIn && !hasCache && !hasOut) return null;
  const input = hasIn && row.input_tokens > 0 ? row.input_tokens : 0;
  const cacheRead = hasCache && row.cache_read_tokens > 0 ? row.cache_read_tokens : 0;
  const output = hasOut && row.output_tokens > 0 ? row.output_tokens : 0;
  const contextTokens = input + cacheRead;
  return {
    input_tokens: input,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
    context_tokens: contextTokens,
    context_window: inferContextWindow(model),
  };
}
// 同一份记录被多处同步读：监听模块（开着的会话每次变化都解析一遍）和助理工作账本（每答完一轮、每 2 小时核对）。
// 两份 jsonl 和回执的大小、修改时间都没变时，直接复用上次解析出的逐步结果，不再整份重读重解析
// （22MB 的记录一次 0.1–0.7 秒；2026-12-03 生产卡顿现场：核对账本时主进程卡 2 秒）。
// 只弱引用：监听模块还持有结果时才命中，会话关了缓存随垃圾回收消失，不额外占内存。
const STEP_CACHE = new Map();
function statKey(file) {
  try { const st = fs.statSync(file); return st.size + ':' + st.mtimeMs; }
  catch (error) { if (error.code === 'ENOENT') return 'missing'; throw error; }
}
// 回执只是可选证据：stat 出错（占用、无权限）不让整份历史读不出来（审查 #1），记成 err 每次重读。
function receiptKey(file) { try { return statKey(file); } catch { return 'err:' + Date.now() + ':' + Math.random(); } }
function parseAntigravityTranscriptToTurns(file, options = {}) {
  const match = /[\\/]brain[\\/]([^\\/]+)[\\/]/i.exec(file);
  if (!match || !UUID.test(match[1]) || (options.expectedSessionId && match[1] !== options.expectedSessionId))
    throw new Error('Antigravity 记录不属于当前会话');
  const receiptPath=options.receiptsFile||receiptsFile(match[1]);
  const dir = path.dirname(file);
  const signature = [statKey(path.join(dir,'transcript.jsonl')), statKey(path.join(dir,'transcript_full.jsonl')), receiptPath, receiptKey(receiptPath)].join('|');
  const cached = STEP_CACHE.get(dir), hit = cached && cached.signature === signature ? cached.ref.deref() : null;
  const turns = hit || readSteps(receiptPath, dir, options.incremental === true);
  if (!hit) {
    for (const [key, entry] of STEP_CACHE) if (!entry.ref.deref()) STEP_CACHE.delete(key);
    STEP_CACHE.set(dir, { signature, ref: new WeakRef(turns) });
  }
  // 逐步结果是共享的：只读的监听模块原样拿；分组时用户那一步会原样进结果，先浅拷贝，免得调用方改动串回共享结果。
  const result=options.rawSteps ? turns : groupSteps(turns.map(t=>t.role==='user'?{...t}:t));
  return Number.isFinite(options.limit)&&options.limit>=0
    ?options.limit===0?[]:options.fromTail===false?result.slice(0,options.limit):result.slice(-options.limit):result;
}
function orderedCandidates(dir) {
  return ['transcript.jsonl','transcript_full.jsonl'].map(name=>path.join(dir,name))
    .filter(candidate=>fs.existsSync(candidate)).sort((a,b)=>fs.statSync(a).mtimeMs-fs.statSync(b).mtimeMs
      // Windows can stamp adjacent writes identically. The live snapshot is
      // authoritative on a tie; its truncated fields still borrow full text.
      || (path.basename(a)==='transcript_full.jsonl' ? -1 : 1));
}
// created_at stays constant while a step streams. Snapshot mtime owns
// freshness; only explicitly truncated fields may use the full copy.
function mergeRow(rows, key, row) {
  const old=rows.get(key);
  if (old && (!old.created_at || old.created_at===row.created_at) && old.status===row.status) {
    for(const field of Array.isArray(row.truncated_fields)?row.truncated_fields:[]) {
      if(old[field]!=null && !old.truncated_fields?.includes(field)) row[field]=old[field];
    }
  }
  rows.set(key,row);
}
function fullRows(dir) {
  const rows = new Map();
  for (const candidate of orderedCandidates(dir)) {
    const lines = fs.readFileSync(candidate, 'utf8').replace(/^\uFEFF/, '').split('\n');
    for (let i=0; i<lines.length; i++) {
      if (!lines[i].trim()) continue;
      try { const row=JSON.parse(lines[i]); mergeRow(rows, row.step_index ?? i, row); }
      catch (error) { if (i !== lines.length-1) throw error; }
    }
  }
  return rows;
}

// 增量读取（2026-12-03 主进程持续负载）：会话在跑时，监听模块每 400ms 只要记录一变就要重新解析；
// 整份重读两份 jsonl（大记录 20MB 上下）一次 0.1–0.25 秒，持续占着主进程。agy 只往记录末尾追加，
// 这里记住每份文件读到的字节位置和每一步的原始行，变了只读新追加的字节、只解析新行，再按与整份解析
// 完全相同的规则（谁新谁优先、被截断字段向旧行借）在内存里合并。文件变短或已读部分的开头/末尾变了
// （被重写）就退回从头读。只给监听模块用（incremental 选项），最多同时记 2 个会话，注销或换对话时释放。
const INCREMENTAL = new Map();
// 最多记 2 个会话（每个会话缓存的原始行约为记录大小的数倍，审查 #4）；每增量 30 次把已读区域整段重算哈希核对一次兜底，
// 防 agy 将来改成原位改写中间某行而开头末尾恰好不变（审查 #3），不一致才从头读，最坏多旧 30 次轮询（约 12 秒）。
const INCREMENTAL_MAX = 2, EDGE = 256, SAMPLES = 8, SAMPLE = 64, RESYNC_EVERY = 30;
function samplesOf(file, offset) {
  if (offset <= EDGE * 2) return [];
  const out = [];
  for (let k = 1; k <= SAMPLES; k++) { const at = Math.floor(offset * k / (SAMPLES + 1)); out.push([at, Buffer.from(readRange(file, at, Math.min(offset, at + SAMPLE)))]); }
  return out;
}
function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, end - start)); let n = 0;
    while (n < buf.length) { const r = fs.readSync(fd, buf, n, buf.length - n, start + n); if (!r) break; n += r; }
    return n === buf.length ? buf : buf.subarray(0, n);
  } finally { fs.closeSync(fd); }
}
const freshFileState = () => ({ offset:0, lineNo:0, size:-1, mtimeMs:-1, ino:null, rounds:0, samples:[], hash:require('crypto').createHash('sha1'), head:Buffer.alloc(0), tail:Buffer.alloc(0), perKey:new Map(), pending:null });
// 已读区域的哈希（分块读，不一次分配整份）：定期核对用，比整份重解析便宜一个数量级。
function hashRange(file, end) {
  const h = require('crypto').createHash('sha1'), fd = fs.openSync(file, 'r'), chunk = Buffer.alloc(1 << 20);
  try { for (let at = 0; at < end;) { const r = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - at), at); if (!r) break; h.update(chunk.subarray(0, r)); at += r; } }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}
function advanceFile(file, state) {
  const st = fs.statSync(file);
  if (st.size === state.size && st.mtimeMs === state.mtimeMs) return state;
  let s = state;
  // 被重写的迹象都退回从头读：换了文件（ino）、变短、开头/末尾/中间抽样任一处变了。
  if (s.offset && (st.size < s.offset || String(st.ino) !== s.ino
      || !readRange(file, 0, s.head.length).equals(s.head)
      || !readRange(file, s.offset - s.tail.length, s.offset).equals(s.tail)
      || s.samples.some(([at, bytes]) => !readRange(file, at, at + bytes.length).equals(bytes)))) s = freshFileState();
  // 定期兜底：已读区域整段重算哈希比对，一致就继续增量，不一致（中间被原位改写）才从头读。
  if (s.offset && s.rounds >= RESYNC_EVERY) s = hashRange(file, s.offset) === s.hash.copy().digest('hex') ? { ...s, rounds: 0 } : freshFileState();
  const buf = readRange(file, s.offset, st.size), nl = buf.lastIndexOf(10);
  const done = buf.subarray(0, nl + 1), rest = buf.subarray(nl + 1);
  let text = done.toString('utf8');
  if (!s.offset) text = text.replace(/^\uFEFF/, '');
  const segs = done.length ? text.split('\n').slice(0, -1) : [];
  // 先全部解析成功再记账：中间一行坏了照旧抛错（整份解析对非末行同样抛），状态不前进。
  const added = [];
  for (let j = 0; j < segs.length; j++) {
    if (!segs[j].trim()) continue;
    const row = JSON.parse(segs[j]); added.push([row.step_index ?? (s.lineNo + j), row]);
  }
  // 最后一段还没换行（可能正写到一半）：每次重读，能解析就临时算上，不能就跳过——与整份解析对末行的容错一致。
  let pending = null, restText = rest.toString('utf8');
  if (!s.offset && !done.length) restText = restText.replace(/^\uFEFF/, '');
  if (restText.trim()) { try { const row = JSON.parse(restText); pending = [row.step_index ?? (s.lineNo + segs.length), row]; } catch {} }
  // 在副本上追加，不动旧状态：另一份文件随后抛错时，保存着的旧状态（含读到的位置）仍自洽，下次不会把同几行再加一遍。
  const perKey = added.length ? new Map(s.perKey) : s.perKey;
  for (const [key, row] of added) { const list = perKey.get(key); perKey.set(key, list ? [...list, row] : [row]); }
  const offset = s.offset + done.length, joined = Buffer.concat([s.tail, done]);
  return { offset, lineNo: s.lineNo + segs.length, size: st.size, mtimeMs: st.mtimeMs, perKey, pending,
    ino: String(st.ino), rounds: s.offset ? s.rounds + 1 : 0, samples: offset === s.offset ? s.samples : samplesOf(file, offset),
    hash: done.length ? s.hash.copy().update(done) : s.hash,
    head: s.head.length >= EDGE || !done.length ? s.head : Buffer.from(Buffer.concat([s.head, done]).subarray(0, EDGE)),
    tail: Buffer.from(joined.subarray(Math.max(0, joined.length - EDGE))) };
}
function incrementalRows(dir) {
  const old = INCREMENTAL.get(dir), candidates = orderedCandidates(dir), files = new Map();
  for (const file of candidates) { const name = path.basename(file); files.set(name, advanceFile(file, old?.files.get(name) || freshFileState())); }
  INCREMENTAL.delete(dir); INCREMENTAL.set(dir, { files });
  while (INCREMENTAL.size > INCREMENTAL_MAX) INCREMENTAL.delete(INCREMENTAL.keys().next().value);
  // 合并时用浅拷贝：借字段只改拷贝，记住的原始行保持原样，下次合并结果不受上次影响。
  const rows = new Map();
  for (const file of candidates) {
    const state = files.get(path.basename(file));
    for (const [key, list] of state.perKey) for (const row of list) mergeRow(rows, key, { ...row });
    if (state.pending) mergeRow(rows, state.pending[0], { ...state.pending[1] });
  }
  return rows;
}
function releaseIncremental(file) { if (file) INCREMENTAL.delete(path.dirname(file)); }

function readSteps(receiptPath, dir, incremental = false) {
  const rows = incremental ? incrementalRows(dir) : fullRows(dir);
  const turns=[];let replyKey=null;
  let receipts={};
  try { receipts=JSON.parse(fs.readFileSync(receiptPath,'utf8'))||{}; } catch { /* Optional completion evidence must not hide history. */ }
  for (const [index,row] of [...rows].sort((a,b)=>Number(a[0])-Number(b[0]))) {
    const user=row.type==='USER_INPUT' || row.source==='USER_EXPLICIT';
    if (!user && row.source !== 'MODEL') continue;
    let text=typeof row.content==='string'?row.content:'';
    let attached={};
    let rawUserText='';
    if(user){
      const extracted=/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text)?.[1] ?? text;
      rawUserText=extracted;
      attached=hubAttachedFields(extracted);
      const cleaned=displayUserText(extracted);
      text=cleaned===null?'':cleaned;
    }
    const id=`agy-${index}`, ts=Date.parse(row.created_at)||null;
    if(user) replyKey=id;
    // GENERIC/MODEL is a tool result, not words spoken to the user.
    if (!user && row.type !== 'PLANNER_RESPONSE') {
      turns.push({id,role:'assistant',kind:'gemini',source:'antigravity-cli',replyKey,ts,text:'',thinking:'',
        toolCalls:text?[{id:`${id}-result`,name:row.type==='GENERIC'?'执行结果':row.type||'原生活动',output:text,
          status:row.status==='ERROR'?'failed':row.status==='DONE'?'completed':'running',isError:row.status==='ERROR'}]:[],displayMessages:[]});
      continue;
    }
    const receipt=receipts[id];
    const final=!user&&receipt?.textHash===hash(text)&&receipt.ts===ts?receipt:null;
    const model=!user && typeof row.model==='string' && row.model.trim() ? row.model.trim() : null;
    const usage=!user ? extractStepUsage(row, model) : null;
    const attachments=user ? extractMediaAttachments(row.media) : [];
    turns.push({id,role:user?'user':'assistant',kind:'gemini',source:'antigravity-cli',text,ts,
      ...(user && rawUserText && rawUserText !== text ? {rawUserText} : {}),
      ...attached,
      ...(model?{model}:{}),
      ...(usage?{usage}:{}),
      ...(attachments.length?{attachments}:{}),
      thinking:typeof row.thinking==='string'?row.thinking:'',
      toolCalls:(row.tool_calls||[]).map((t,i)=>({id:`${id}-tool-${i}`,name:t.name,input:decodeToolArgs(t.args),
        status:row.status==='ERROR'?'failed':'running',isError:row.status==='ERROR'})),
      // DONE marks a step, not a whole turn. Only the native Stop hook closes a turn.
      ...(user?{}:{replyKey,nativeOutcome:final?.outcome||null,tsEnd:final?.completedAt||null,displayMessages:[
        ...(typeof row.thinking==='string' && row.thinking.trim() ? [{id:`${id}:thinking`,text:row.thinking,phase:'commentary',fromThinking:true,ts}] : []),
        ...(text?[{id:`${id}:text`,text,phase:final?.outcome==='completed'?'final_answer':'commentary',ts}]:[])]})});
  }
  return turns;
}
function pairStepToolCalls(steps) {
  const paired = [];
  const pending = [];
  for (const step of steps) {
    const calls = step.toolCalls || [];
    if (calls.length === 1 && String(calls[0].id || '').endsWith('-result') && pending.length > 0) {
      const target = pending.shift();
      target.output = calls[0].output;
      target.status = calls[0].status;
      target.isError = calls[0].isError;
      if (Number.isFinite(step.ts) && Number.isFinite(target._startedTs) && step.ts >= target._startedTs) {
        target.durationMs = step.ts - target._startedTs;
      }
      continue;
    }
    for (const tool of calls) {
      const copy = { ...tool };
      if (Number.isFinite(step.ts)) Object.defineProperty(copy, '_startedTs', { value: step.ts, enumerable: false });
      paired.push(copy);
      if (copy.output === undefined && !String(copy.id || '').endsWith('-result')) {
        pending.push(copy);
      }
    }
  }
  return paired;
}
function aggregateStepUsage(steps, model) {
  let input = 0, cacheRead = 0, output = 0, contextTokens = 0, contextWindow = null, count = 0;
  for (const step of steps) {
    if (!step.usage) continue;
    count += 1;
    input += Number(step.usage.input_tokens) || 0;
    cacheRead += Number(step.usage.cache_read_input_tokens) || 0;
    output += Number(step.usage.output_tokens) || 0;
    if (Number.isFinite(step.usage.context_tokens) && step.usage.context_tokens > 0) {
      contextTokens = step.usage.context_tokens;
    }
    if (Number.isFinite(step.usage.context_window) && step.usage.context_window > 0) {
      contextWindow = step.usage.context_window;
    }
  }
  if (!count) return null;
  return {
    input_tokens: input,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
    context_tokens: contextTokens,
    context_window: contextWindow || inferContextWindow(model),
  };
}
// Pagination counts user/answer cards, never internal model/tool steps. Keep
// the first step as the anchor while the response grows or history expands.
function groupSteps(turns) {
  const result=[];
  for(let start=0;start<turns.length;) {
    const first=turns[start];
    if(first.role==='user'){result.push(first);start++;continue;}
    let end=start+1;
    while(end<turns.length && turns[end].role==='assistant' && turns[end].replyKey===first.replyKey)end++;
    const steps=turns.slice(start,end), answer=steps.findLast(t=>t.text), last=steps.at(-1);
    const hasLaterUser = end < turns.length && turns[end].role === 'user';
    const model = steps.findLast(t => t.model)?.model || null;
    const usage = aggregateStepUsage(steps, model);
    const tsEnd = answer?.tsEnd || last.ts;
    const durationMs = Number.isFinite(first.ts) && Number.isFinite(tsEnd) && tsEnd > first.ts ? tsEnd - first.ts : undefined;
    const historicalFinal = hasLaterUser && answer && answer.text && !answer.toolCalls?.length;
    const pairedTools = pairStepToolCalls(steps);
    if (historicalFinal || answer?.nativeOutcome === 'completed') {
      for (const tc of pairedTools) { if (tc.status === 'running') tc.status = 'completed'; }
    }
    const card = withTurnSpeed({...first,text:answer?.text||'',
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      nativeOutcome:answer?.nativeOutcome||(historicalFinal?'completed':null),tsEnd,
      thinking:steps.map(t=>t.thinking).filter(Boolean).join('\n\n'),
      toolCalls:pairedTools,
      displayMessages:steps.flatMap(t=>(t.displayMessages||[]).map(m=>({...m,
        phase:t===answer ? (historicalFinal && m.id === `${t.id}:text` ? 'final_answer' : m.phase) : 'commentary'})))});
    result.push(card);
    start=end;
  }
  return result;
}
module.exports={parseAntigravityTranscriptToTurns,hash,releaseIncremental};
