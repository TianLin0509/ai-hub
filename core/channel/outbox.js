'use strict';
//
// 设计第 2.3 节 + 修订 1 第 2 条 + 修订 2 第 3 条（游标对账）：
//   - 存储 <HubData>/channel-outbox/<sessionId>.json，每次原子写（临时文件 + rename）。
//   - 条目：{id, text, source, createdAt, state, replayCount, cursor, sentAt, hash}
//       state：pending（没发出）| sent（发出了，待核对）| unsure（核对不出，等人判断）| confirmed
//   - 发出前记下会话记录游标（adapter.transcriptCursor）；只有「游标之后、且时间不早于发出时刻」出现
//     文本匹配的 user 条目才算确认。哈希用实际发出的文字（群聊包装后的那份）。
//   - 自动补发的前提：来源进程树已确认全部退出，且游标之后没有这句话；只补发 1 次，replayCount 持久化。
//   - 来源还活着或判断不了：标 unsure，由对话流③卡「这句话可能没送到」交给用户「重发 / 不发」。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SOURCES = new Set(['user', 'group', 'auto']);
const MAX_REPLAYS = 1;
// 会话记录时间与 Hub 时钟可能差一点：允许记录时间比发出时刻早这么多毫秒。
const CLOCK_SKEW_MS = 2000;

function normalizeText(text) {
  return String(text ?? '').normalize('NFC').replace(/\r\n?/g, '\n').replace(/[ \t ]+/g, ' ')
    .split('\n').map(line => line.trim()).join('\n').replace(/\n{2,}/g, '\n').trim();
}
function textHash(text) {
  return crypto.createHash('sha256').update(normalizeText(text)).digest('hex').slice(0, 32);
}

// 修订 4 第 4 条：待发箱保存完整 payload（附件引用、clientSubmissionId、群聊 / 组队来源 ID 等）。
// 只留可序列化的数据：函数（shouldWrite 等回调）、Symbol 键不能落盘，放行时由调用方的当前状态重新判断。
// 活句柄（带方法 / Promise 的回执、观察器）序列化后只剩死字段：放行时被当成回执用会少 dispose()/wait()
// 而抛 TypeError（m27 #1450「turnStart.dispose is not a function」），还会读到过时的 started/resolved。
// 放行时 sendToPty 自己另起观察器，不需要这两个。
const LIVE_HANDLE_KEYS = new Set(['submissionReceipt', 'localCommandObserver']);
function serializablePayload(options) {
  if (!options || typeof options !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(options)) {
    if (LIVE_HANDLE_KEYS.has(k)) continue;
    if (typeof v === 'function' || typeof v === 'symbol' || v === undefined) continue;
    try { out[k] = JSON.parse(JSON.stringify(v)); } catch {}
  }
  return Object.keys(out).length ? out : null;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  try { fs.renameSync(tmp, file); }
  catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
}

function safeId(sessionId) {
  const id = String(sessionId || '');
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new Error('会话 ID 无效');
  return id;
}

class Outbox {
  constructor({ directory, sessionId, now = Date.now } = {}) {
    if (!directory) throw new Error('Outbox 需要 directory');
    this.sessionId = safeId(sessionId);
    this.file = path.join(directory, this.sessionId + '.json');
    this.now = now;
    this.entries = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // 负责人 #1968（审查 P2）：旧版本落盘的待发箱可能带着活句柄的死字段（submissionReceipt 等），读回时同样剥掉，回放不再拿它当回执
      return Array.isArray(raw?.entries) ? raw.entries.filter(e => e && typeof e.id === 'string' && typeof e.text === 'string')
        .map(e => (e.payload && typeof e.payload === 'object' ? { ...e, payload: serializablePayload(e.payload) || undefined } : e)) : [];
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      // 文件坏了不能静默丢话：改名留证，从空开始，并把原因交给调用方记日志。
      try { fs.renameSync(this.file, this.file + '.corrupt-' + Date.now()); } catch {}
      this.loadError = error.message;
      return [];
    }
  }

  _save() {
    this.entries = this.entries.filter(e => e.state !== 'confirmed' && e.state !== 'dropped');
    if (!this.entries.length) { try { fs.unlinkSync(this.file); } catch (error) { if (error.code !== 'ENOENT') throw error; } return; }
    writeAtomic(this.file, JSON.stringify({ sessionId: this.sessionId, entries: this.entries }, null, 2));
  }

  list() { return this.entries.map(e => ({ ...e })); }
  /** 还没核对完的条数（pending + sent + unsure）。 */
  pendingCount() { return this.entries.length; }
  /** 还没开始写的条数（排在后面等发的）。已写出、等引擎确认的那条不算——状态行「待发 N 条」只数这些（2026-12-03 走查第 3 条）。 */
  queuedCount() { return this.entries.filter(e => e.state === 'pending').length; }
  unsure() { return this.entries.filter(e => e.state === 'unsure').map(e => ({ ...e })); }

  add(text, source = 'user', extra = {}) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('待发内容为空');
    const id = extra.id || crypto.randomUUID();
    const clientSubmissionId = extra.clientSubmissionId || (extra.assignSubmissionId ? id : null);
    const entry = {
      id, text, source: SOURCES.has(source) ? source : 'auto',
      createdAt: this.now(), state: 'pending', replayCount: 0, hash: textHash(text),
      ...(clientSubmissionId ? { clientSubmissionId: String(clientSubmissionId).slice(0, 160) } : {}),
      ...(serializablePayload(extra.payload) ? { payload: serializablePayload(extra.payload) } : {}),
    };
    this.entries.push(entry);
    this._save();
    return { ...entry };
  }

  get(id) { const e = this.entries.find(x => x.id === id); return e ? { ...e } : null; }

  /**
   * 发出前登记。
   * @param {string} id
   * @param {{cursor?:any, text?:string, replay?:boolean}} [o]  cursor：发出那一刻的会话记录游标（拿不到为 undefined）；
   *   text：实际发出的文字（包装后），用它算哈希；replay=true 计一次补发。
   */
  markSent(id, { cursor, text, replay = false } = {}) {
    const e = this.entries.find(x => x.id === id);
    if (!e) return false;
    if (replay || e.replayDue) e.replayCount = (e.replayCount || 0) + 1;
    delete e.replayDue;
    if (typeof text === 'string' && text) { e.sentText = text; e.hash = textHash(text); }
    e.cursor = cursor === undefined ? null : cursor;
    e.state = 'sent'; e.sentAt = this.now();
    this._save();
    return true;
  }
  /** 核对后确认没落盘、且允许自动补发：退回 pending 并记下「这次是补发」（落盘，崩溃后不会当成新话）。 */
  markReplayDue(id) {
    const e = this.entries.find(x => x.id === id);
    if (!e || !['sent', 'unsure'].includes(e.state)) return false;
    e.state = 'pending'; e.replayDue = true;
    this._save();
    return true;
  }
  /** 补记投递回执里的原生证据（userMessageId 等），供之后一对一确认。 */
  note(id, fields = {}) {
    const e = this.entries.find(x => x.id === id);
    if (!e) return false;
    for (const k of ['userMessageId']) if (fields[k]) e[k] = String(fields[k]);
    if (fields.nativeQueued === true) e.nativeQueued = true;
    else if (fields.nativeQueued === false) delete e.nativeQueued;
    // W-B：交回失败后把卡片排队的话改为送进终端（payload.viewOrigin 改 terminal）。
    if (fields.payload && typeof fields.payload === 'object') e.payload = { ...(e.payload || {}), ...fields.payload };
    this._save();
    return true;
  }
  markConfirmed(id) { return this._set(id, 'confirmed'); }
  markUnsure(id, { why = null, channel = null } = {}) {
    const e = this.entries.find(x => x.id === id);
    if (e && why) e.unsureWhy = String(why);
    if (e && e.state !== 'unsure') e.unsureAt = this.now();
    if (e && channel) e.unsureChannel = String(channel);
    return this._set(id, 'unsure');
  }
  /** 旧版本留下的 unsure 重新交给对账（退回 sent，按会话记录再核一次）。 */
  reopen(id) {
    const e = this.entries.find(x => x.id === id);
    if (!e || e.state !== 'unsure') return false;
    e.state = 'sent';
    this._save();
    return true;
  }
  drop(id) { return this._set(id, 'dropped'); }
  /** 明确没发出（notSent）：退回 pending，不计补发次数。 */
  markNotSent(id, { replay = false } = {}) {
    const e = this.entries.find(x => x.id === id);
    if (!e || e.state !== 'sent') return false;
    e.state = 'pending';
    if (replay && e.replayCount > 0) e.replayCount -= 1;
    this._save();
    return true;
  }
  /** 用户在③卡点「重发」：回到 pending，由下一次放行发出（用户亲手决定，不受补发上限限制）。 */
  requeue(id) {
    const e = this.entries.find(x => x.id === id);
    if (!e || e.state !== 'unsure') return false;
    e.state = 'pending'; e.userRequeued = true;
    this._save();
    return true;
  }
  remove(id) {
    const before = this.entries.length;
    this.entries = this.entries.filter(x => x.id !== id);
    if (this.entries.length !== before) this._save();
    return this.entries.length !== before;
  }
  _set(id, state) {
    const e = this.entries.find(x => x.id === id);
    if (!e) return false;
    e.state = state;
    this._save();
    return true;
  }

  /**
   * 判断一条已发出的条目在会话记录里是否落盘。
   * @param {object} e  条目
   * @param {Array<{text:string, at?:number}>|null} userEntriesAfterCursor  游标之后的 user 条目；null = 读不到
   * @param {Set<object>} [used]  同一批里已被别的条目抵扣的记录
   * @returns {'confirmed'|'missing'|'unknown'}
   */
  static judge(e, userEntriesAfterCursor, used = new Set(), { cleanText = null } = {}) {
    if (!Array.isArray(userEntriesAfterCursor) || e.cursor == null) return 'unknown';
    const sentAt = Number(e.sentAt) || 0;
    const fresh = u => !used.has(evidenceKey(u)) && (!Number.isFinite(Number(u.at)) || !u.at || Number(u.at) >= sentAt - CLOCK_SKEW_MS);
    // 修订 3 B2 / 修订 4 第 7 条：先按原生消息 id，再按 clientSubmissionId，最后按剥掉 Hub 包装块的净文本。
    let hit = e.userMessageId ? userEntriesAfterCursor.find(u => fresh(u) && u.id && String(u.id) === e.userMessageId) : null;
    if (!hit && e.clientSubmissionId) hit = userEntriesAfterCursor.find(u => fresh(u) && u.clientSubmissionId && u.clientSubmissionId === e.clientSubmissionId);
    if (!hit) hit = userEntriesAfterCursor.find(u => fresh(u) && textMatches(u.text, e, cleanText));
    if (hit) { used.add(evidenceKey(hit)); return 'confirmed'; }
    return 'missing';
  }
}

// 同一条记录在不同游标下读出来是不同对象：用 id（没有就用位置 + 文字）认出是同一条证据。
function evidenceKey(u) {
  if (u && u.id) return 'id:' + u.id;
  return 'pos:' + (u?.pos ?? '') + ':' + (u?.at ?? '') + ':' + textHash(u?.text);
}

// Hub 发出前会在正文前面加包装块（通用规则、工作区规则、梦境索引、粘贴外壳），会话记录里的 user 文本可能带着它们。
// 子包不认识 Hub 的包装格式：由调用方传入 cleanText（Hub 里是 synthetic-user-filter.splitHubEnvelopes）剥掉后再比。
function textMatches(recordText, e, cleanText = null) {
  const candidates = [recordText];
  const own = [e.sentText, e.text].filter(text => typeof text === 'string');
  if (typeof cleanText === 'function') {
    try { candidates.push(cleanText(recordText)); own.push(...own.map(cleanText)); } catch {}
  }
  const hashes = new Set([e.hash, ...own.map(textHash)]);
  return candidates.some(c => {
    const rec = normalizeText(c);
    return !!rec && hashes.has(textHash(rec));
  });
}

module.exports = { Outbox, normalizeText, textHash, textMatches, serializablePayload, MAX_REPLAYS, CLOCK_SKEW_MS };
