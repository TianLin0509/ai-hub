'use strict';
// 账号风控标记（2026-10-31）：人工记下某个账号被平台风控的时间与观察期。
// 观察期内仍可手动使用，只是不再被推荐、不再被自动换号选中。到期或解除后留作历史。
//   任何状态都：右侧栏默认隐藏、不推荐、不进自动换号与自动派工、不计入额度汇总。
//   会员到期、风控封禁的号用不了，手动切换和点名也拦下并写清原因；风控观察、暂停使用手动仍可选。
//   旧记录没有 status 字段，按「风控观察」处理。
//   登录过期（暂缓）：同会员到期一样拦手动，另外不做后台额度刷新、不因它弹授权页。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_NAME = 'account-risk-flags.json';
const DAY_MS = 24 * 3600 * 1000;
const KINDS = new Set(['claude', 'codex', 'gemini']);
const NOTE_MAX = 200;
const BATCH_MAX = 100;
const STATUSES = {
  expired: { label: '会员到期', blocksManual: true },
  banned: { label: '风控封禁', blocksManual: true },
  risk: { label: '风控观察', blocksManual: false },
  paused: { label: '暂停使用', blocksManual: false },
  relogin: { label: '登录过期（暂缓）', blocksManual: true, pausesRefresh: true },
};
const DEFAULT_STATUS = 'risk';

const keyOf = (kind, profileId) => kind + ':' + (profileId || 'default');
const inForce = (flag, now) => !!flag && (flag.until == null || flag.until > now);
const statusOf = flag => (flag && STATUSES[flag.status] ? flag.status : DEFAULT_STATUS);
const statusLabel = flag => STATUSES[statusOf(flag)].label;
const blocksManual = flag => !!flag && STATUSES[statusOf(flag)].blocksManual;
function shortDate(at) {
  const date = new Date(at);
  return `${date.getMonth() + 1}-${date.getDate()}`;
}
// 共享号属性的对外视图：rank 1 = 共享号，2 = 共享号且尽量避开（自动选号排最后）。
// avoid 同时存在行级 shareAvoid：旧版 Hub 的 holdShare 会整对象重建 shareHold，行级字段不会被它抹掉。
function shareView(hold, row) {
  const avoid = !!(hold.avoid || row?.shareAvoid);
  return { note: String(hold.note || ''), since: hold.flaggedAt || null, avoid, rank: avoid ? 2 : 1,
    label: avoid ? '共享号·尽量避开' : '共享号' };
}
const LEGACY_SHARE_NOTE = /(?!)/;
const SHARE_NOTE = '共享号';
const legacyShare = flag => !!flag && flag.status == null && flag.updatedAt == null && LEGACY_SHARE_NOTE.test(flag.note || '');
// 写真实状态前先把旧共享占位转成 shareHold，否则会被新状态覆盖、清除后共享属性丢失。
function promoteLegacy(row, at) {
  if (!legacyShare(row?.active)) return;
  const legacy = row.active;
  row.history = [...(row.history || []), { ...legacy, endedAt: at }];
  row.active = null;
  if (!row.shareHold) row.shareHold = { flaggedAt: legacy.flaggedAt || at, until: null, note: String(legacy.note || '').slice(0, NOTE_MAX), status: 'shared', updatedAt: at };
}
// 行的真实状态（排除旧共享占位）与共享号属性（shareHold，或旧共享占位）。
const realActive = (row, at) => (inForce(row?.active, at) && !legacyShare(row.active) ? row.active : null);
function shareOfRow(row, at) {
  if (inForce(row?.shareHold, at)) return shareView(row.shareHold, row);
  if (inForce(row?.active, at) && legacyShare(row.active)) return shareView(row.active, row);
  return null;
}
// 给推荐、点名、换号失败用的一句原因：「会员到期（11-24 标记：备注）」。
function reasonText(flag) {
  if (!flag) return '';
  const note = String(flag.note || '').trim();
  return `${statusLabel(flag)}（${shortDate(flag.updatedAt || flag.flaggedAt)} 标记${note ? '：' + (note.length > 40 ? note.slice(0, 39) + '…' : note) : ''}）`;
}

function createAccountRiskStore({ dataDir, now = Date.now, logger = console }) {
  const file = path.join(dataDir, FILE_NAME);

  // 文件损坏时抛错而不是当成「没有标记」，否则一次写入就会把记录冲掉。
  function read() {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return { version: 1, accounts: {} }; throw error; }
    const data = JSON.parse(text);
    return { version: 1, accounts: data.accounts && typeof data.accounts === 'object' ? data.accounts : {} };
  }
  // 两个 Hub 实例共用这份文件：锁住整个读改写，避免后写者覆盖另一实例的更新。
  function withWriteLock(change) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lock = file + '.lock', deadline = Date.now() + 2000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    let fd;
    while (fd === undefined) {
      try { fd = fs.openSync(lock, 'wx'); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 10000) {
            fs.unlinkSync(lock);
            continue;
          }
        } catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
        if (Date.now() >= deadline) throw new Error('账号状态记录正被另一个 Hub 实例写入，请稍后重试');
        Atomics.wait(sleeper, 0, 0, Math.min(25, deadline - Date.now()));
      }
    }
    try { return change(); }
    finally {
      try { fs.closeSync(fd); }
      finally { fs.unlinkSync(lock); }
    }
  }
  function write(data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2));
    try { fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  function validate(kind, profileId) {
    if (!KINDS.has(kind) || !/^[\w-]{1,64}$/.test(profileId || '')) throw new Error('账号信息不完整，未保存账号状态');
  }
  function itemsOf(payload) {
    const items = Array.isArray(payload.items) ? payload.items : [{ kind: payload.kind, profileId: payload.profileId }];
    if (!items.length) throw new Error('没有选中账号');
    if (items.length > BATCH_MAX) throw new Error(`一次最多标记 ${BATCH_MAX} 个账号`);
    for (const item of items) validate(item?.kind, item?.profileId);
    return items;
  }

  // 界面只需要：现在是否在观察期，以及最近一次结束的记录。
  function snapshot() {
    const at = now(), result = {};
    for (const [key, row] of Object.entries(read().accounts)) {
      const real = realActive(row, at);
      const active = real ? { ...real, status: statusOf(real) } : null;
      const share = shareOfRow(row, at);
      const expired = row.active && !inForce(row.active, at) ? { ...row.active, endedAt: row.active.until } : null;
      const last = expired || (row.history || []).at(-1) || null;
      if (active || last || share) result[key] = { active, last, share };
    }
    return result;
  }
  // 单个或批量（items）标记；status 缺省为风控观察，与旧版一致。
  function flag(payload = {}) {
    const items = itemsOf(payload);
    const { note = '', at, days } = payload;
    const status = payload.status == null ? DEFAULT_STATUS : payload.status;
    if (!STATUSES[status]) throw new Error('未知的账号状态：' + status);
    const flaggedAt = Number(at) || now();
    if (flaggedAt > now() + 60000) throw new Error('发生时间不能晚于现在');
    if (days !== null && !(Number.isInteger(days) && days > 0)) throw new Error('观察期需要是正整数天，或选择手动解除');
    const until = days === null ? null : flaggedAt + days * DAY_MS;
    if (until !== null && until <= now()) throw new Error('按这个发生时间，观察期已经结束，请延长观察期');
    return withWriteLock(() => {
      const data = read();
      for (const item of items) {
        const key = keyOf(item.kind, item.profileId), row = data.accounts[key] || { history: [] };
        promoteLegacy(row, now());
        // 已有标记被改成别的状态时，旧的一条进历史，留下何时从什么改成什么。
        if (row.active) row.history = [...(row.history || []), { ...row.active, endedAt: inForce(row.active, now()) ? now() : row.active.until }];
        row.active = { flaggedAt, until, note: String(note).trim().slice(0, NOTE_MAX), status, updatedAt: now() };
        data.accounts[key] = row;
      }
      write(data);
      return snapshot();
    });
  }
  // 恢复正常：单个或批量；没有标记的号跳过。
  function clear(payload = {}) {
    const items = itemsOf(payload);
    return withWriteLock(() => {
      const data = read();
      let changed = false;
      for (const item of items) {
        const row = data.accounts[keyOf(item.kind, item.profileId)];
        if (legacyShare(row?.active)) { promoteLegacy(row, now()); changed = true; continue; }
        if (!row?.active) continue;
        const endedAt = inForce(row.active, now()) ? now() : row.active.until;
        row.history = [...(row.history || []), { ...row.active, endedAt }];
        row.active = null;
        changed = true;
      }
      if (changed) write(data);
      return snapshot();
    });
  }
  // 只看真实状态（会员到期、风控、暂停等）；共享号属性另由 shareOf 读，不算风控。
  function activeFlag(kind, profileId) {
    try {
      return realActive(read().accounts[keyOf(kind, profileId)], now());
    }
    catch (error) { logger.warn?.('[account-risk] 账号状态读取失败：' + error.message); return null; }
  }
  function shareOf(kind, profileId) {
    try {
      return shareOfRow(read().accounts[keyOf(kind, profileId)], now());
    }
    catch (error) { logger.warn?.('[account-risk] 账号状态读取失败：' + error.message); return null; }
  }
  // 自动换号的候选过滤：读不出记录时记日志，按没有标记处理，不让换号流程卡死。
  const isFlagged = (kind, profileId) => !!activeFlag(kind, profileId);
  // 不推荐、不自动选的原因（没有标记时为空串）。
  const reasonOf = (kind, profileId) => reasonText(activeFlag(kind, profileId));
  // 会员到期、风控封禁、登录过期：号本身用不了，手动切换与点名也拦下，返回原因；
  function manualBlock(kind, profileId) {
    const flag = activeFlag(kind, profileId);
    if (!blocksManual(flag)) return '';
    const after = statusOf(flag) === 'relogin' ? '要用时先到账号页点「授权」重新登录，再在右侧账号额度栏右键这个号选「恢复正常」' : '若已恢复，请在右侧账号额度栏右键这个号选「恢复正常」';
    return `账号已标记${reasonText(flag)}；${after}`;
  }
  // 后台额度刷新、登录刷新要跳过的号（登录过期暂缓）。
  function pausesRefresh(kind, profileId) {
    const flag = activeFlag(kind, profileId);
    return !!flag && !!STATUSES[statusOf(flag)].pausesRefresh;
  }
  // 一次读出一批号的原因：Map(profileId → 原因)，给推荐排序用（Map 也有 has，旧调用照旧）。
  function reasonMap(kind, ids) {
    let accounts = {};
    try { accounts = read().accounts; } catch (error) { logger.warn?.('[account-risk] 账号状态读取失败：' + error.message); }
    const at = now(), out = new Map();
    for (const id of ids || []) {
      const real = realActive(accounts[keyOf(kind, id)], at);
      if (real) out.set(id, reasonText(real));
    }
    return out;
  }
  function shareMap(kind, ids) {
    let accounts = {};
    try { accounts = read().accounts; } catch (error) { logger.warn?.('[account-risk] 账号状态读取失败：' + error.message); }
    const at = now(), out = new Map();
    for (const id of ids || []) {
      const share = shareOfRow(accounts[keyOf(kind, id)], at);
      if (share) out.set(id, share);
    }
    return out;
  }
  // 共用占位独立保存在同一份风控记录里：真实风控到期或手动解除后，自动换号仍须跳过共享中的账号。
  // 有真实状态时继续优先展示它；最后一台设备取消只结束共用占位，不解除真实状态。
  // avoid 不传时沿用原值：管家重新共享同一个号不会抹掉「尽量避开」。
  function holdShare({ profileId, note, avoid }) {
    validate('claude', profileId);
    return withWriteLock(() => {
      const data = read(), key = keyOf('claude', profileId), row = data.accounts[key] || { history: [] };
      const keepAvoid = avoid === undefined ? !!(row.shareHold?.avoid || row.shareAvoid) : !!avoid;
      row.shareHold = { flaggedAt: row.shareHold?.flaggedAt || now(), until: null, note: String(note || row.shareHold?.note || SHARE_NOTE).slice(0, NOTE_MAX),
        status: 'shared', ...(keepAvoid ? { avoid: true } : {}), updatedAt: now() };
      if (keepAvoid) row.shareAvoid = true; else delete row.shareAvoid;
      data.accounts[key] = row; write(data); return snapshot();
    });
  }
  function markShare(payload = {}) {
    const items = itemsOf(payload);
    return withWriteLock(() => {
      const data = read();
      for (const item of items) {
        const key = keyOf(item.kind, item.profileId), row = data.accounts[key] || { history: [] };
        const legacy = legacyShare(row.active) ? row.active : null;
        if (legacy) { row.history = [...(row.history || []), { ...legacy, endedAt: now() }]; row.active = null; }
        const old = row.shareHold || legacy;
        const avoid = payload.avoid === undefined ? !!(old?.avoid || row.shareAvoid) : !!payload.avoid;
        const note = String(payload.note || '').trim() || old?.note || SHARE_NOTE + '（手动标记）';
        row.shareHold = { flaggedAt: old?.flaggedAt || now(), until: null, note: note.slice(0, NOTE_MAX), status: 'shared', ...(avoid ? { avoid: true } : {}), updatedAt: now() };
        if (avoid) row.shareAvoid = true; else delete row.shareAvoid;
        data.accounts[key] = row;
      }
      write(data);
      return snapshot();
    });
  }
  function unmarkShare(payload = {}) {
    const items = itemsOf(payload);
    return withWriteLock(() => {
      const data = read();
      let changed = false;
      for (const item of items) {
        const row = data.accounts[keyOf(item.kind, item.profileId)];
        const legacy = legacyShare(row?.active) ? row.active : null;
        if (!row?.shareHold && !legacy) continue;
        row.history = [...(row.history || []), { ...(row.shareHold || legacy), endedAt: now() }];
        delete row.shareHold; delete row.shareAvoid;
        if (legacy) row.active = null;
        changed = true;
      }
      if (changed) write(data);
      return snapshot();
    });
  }
  function endShareHold({ profileId }) {
    validate('claude', profileId);
    return withWriteLock(() => {
      const data = read(), row = data.accounts[keyOf('claude', profileId)];
      if (!row) return snapshot();
      const legacy = false;
      if (row.shareHold || legacy) {
        row.history = [...(row.history || []), { ...(row.shareHold || row.active), endedAt: now() }];
        delete row.shareHold;
        if (legacy) row.active = null;
        write(data);
      }
      return snapshot();
    });
  }
  return { file, snapshot, flag, clear, holdShare, endShareHold, markShare, unmarkShare, isFlagged, reasonOf, manualBlock, pausesRefresh, reasonMap, shareOf, shareMap };
}

module.exports = { BATCH_MAX, DAY_MS, DEFAULT_STATUS, FILE_NAME, STATUSES, blocksManual, createAccountRiskStore, inForce, keyOf, reasonText, shareView, statusLabel, statusOf };
