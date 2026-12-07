'use strict';
// 会话总表冷热分离（2026-12-03，#133）。
// 起因：state.json 3800 条会话、12 MB，最早到 4 月；界面每 5 秒存盘、每次侧栏重绘都按全量干活，
// 12-02 界面「3 秒以上没响应」234 次。一半左右的会话已休眠两周以上，却每次都被遍历、序列化。
//
// 做法：
// - 冷会话 = 不在运行、最近一次真正有来往（latestActivityTime）早于 14 天、且不置顶/无未读/无连接异常/不属于群聊
//   （既看自身 meetingId，也看群聊成员名单）。不看 updatedAt：迁移、自愈都会改写它。
// - 冷会话原样（不做任何字段投影）存进 <数据目录>/state-cold.json；state.json 只存热会话。
// - 主进程内存里仍保留全量（按 id 查、搜索、恢复、组队叫醒都不用改）；界面启动只拿热会话。
// - 解冻：① 会话出现在界面的存盘清单里；② 存盘时发现它比冷库那份新（主进程原地改了字段、或别的 Hub 改过盘上那份）。
// - 落盘顺序保证不丢（都在 state.json 的锁内）：新冻结的先写冷文件、再写 state.json；
//   解冻的只有在「这一次写进 state.json 的内容里确实带着它」之后，才从冷文件删掉。崩溃最多两边各一份，启动按 updatedAt 取新。
// - 冷文件写入先读回合并：别的 Hub 冻结、而本进程不知道的条目原样保留。
// - 首次迁移前把 state.json 备份为 state.pre-coldstore-<时间>.json；冷文件损坏时改名保留、本次启动不冻结。
// - 回退：config runtime.sessionColdStore=false，启动全部回暖，state.json 写回全量后冷文件改名退役。
const fs = require('node:fs');
const { writeFileDurableSync } = require('./durable-write');
const path = require('node:path');
const { latestActivityTime } = require('./session-recency');

const COLD_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const FILE_VERSION = 1;

function isColdCandidate(session, { now = Date.now(), days = COLD_DAYS, isLive = () => false, meetingMemberIds = null, teamMemberIds = null } = {}) {
  if (!session || typeof session !== 'object' || !session.hubId) return false;
  if (isLive(session.hubId)) return false;
  if (session.pinned || session.meetingId) return false;
  if (meetingMemberIds && meetingMemberIds.has(session.hubId)) return false;
  if (teamMemberIds && teamMemberIds.has(session.hubId)) return false;
  if (Number(session.unreadCount) > 0) return false;
  if (session.connectionIssue && typeof session.connectionIssue === 'object') return false;
  const last = latestActivityTime(session);
  // 一个时间都没有的条目来历不明，留在热表，别让它悄悄消失在冷库里。
  if (!last) return false;
  return last < now - days * DAY_MS;
}

// 活跃组队名册里的负责人与未解雇成员（防止长期项目成员超过 14 天被冻进冷库后从项目树消失）。
function teamMemberIdSet(teams) {
  const ids = new Set();
  for (const t of Array.isArray(teams) ? teams : []) {
    if (!t || t.status === 'closed') continue;
    const members = Array.isArray(t.members) ? t.members : [];
    const activeMembers = members.filter(m => m && m.sid && m.status !== 'dismissed' && m.state !== 'dismissed');
    if (t.leadSid && (members.length === 0 || activeMembers.length > 0)) ids.add(String(t.leadSid));
    for (const m of activeMembers) ids.add(String(m.sid));
  }
  return ids;
}

// 群聊成员名单里出现过的会话（含丢了 meetingId 的成员）。
function meetingMemberIdSet(meetings) {
  const ids = new Set();
  for (const m of Array.isArray(meetings) ? meetings : []) {
    for (const key of ['subSessions', 'participants', 'members']) {
      for (const x of Array.isArray(m?.[key]) ? m[key] : []) {
        const id = typeof x === 'string' ? x : (x && (x.hubId || x.sessionId || x.id));
        if (id) ids.add(String(id));
      }
    }
  }
  return ids;
}

// 搜索 / 「已收起」列表只需要的轻量字段；完整记录点开时再要。
const SUMMARY_FIELDS = ['hubId', 'kind', 'title', 'cwd', 'workspaceLabel', 'lastMessageTime', 'lastCompletedAt',
  'lastRunStartedAt', 'createdAt', 'suspendReason', 'hiddenFromSidebar', 'purpose', 'scene', 'currentModel',
  'branchSourceSessionId', 'codeagentPoolAccount', 'runtimeBackend'];
function summarize(session) {
  const out = {};
  for (const key of SUMMARY_FIELDS) if (session[key] !== undefined) out[key] = session[key];
  return out;
}

const stampOf = s => Number(s && s.updatedAt) || 0;
function pickNewer(a, b) {
  if (!a) return b;
  if (!b) return a;
  return stampOf(b) > stampOf(a) ? b : a;
}

function timeTag(now = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

function writeJsonAtomicSync(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileDurableSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function createColdStore({ dir, stateFile = path.join(dir, 'state.json'), enabled = true, days = COLD_DAYS, logger = console } = {}) {
  const file = path.join(dir, 'state-cold.json');
  const records = new Map();        // hubId → 原样记录（当前冷的）
  const frozenStamp = new Map();    // hubId → 冻结时的 updatedAt；之后变新了说明有人改过，须解冻
  const pendingRemoval = new Map(); // 已解冻、还没确认写进 state.json 的：冷文件里先留着
  const releasedIds = new Set();    // 本进程确认已写进 state.json、从冷文件删掉的 id（合并他人写入时据此剔除）
  let dirty = false;                // 冷文件内容要更新（在下一次写 state.json 之前、锁内落盘）
  let retirePending = false;        // 关掉开关回退：state.json 写回全量后让冷文件退役
  let bootBroken = false;           // 冷文件损坏：本次启动不冻结

  function readFile({ quarantine = false } = {}) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') logger.warn?.('[cold-store] 冷文件读取失败：', error.message);
      return { ok: error.code === 'ENOENT', sessions: [] };
    }
    try {
      const parsed = JSON.parse(raw.replace(/^﻿/, ''));
      if (!Array.isArray(parsed?.sessions)) throw new Error('缺少 sessions 数组');
      return { ok: true, sessions: parsed.sessions.filter(s => s && s.hubId) };
    } catch (error) {
      logger.warn?.('[cold-store] 冷文件损坏：', error.message);
      if (quarantine) {
        const kept = path.join(dir, `state-cold.corrupt-${timeTag()}.json`);
        try { fs.renameSync(file, kept); logger.warn?.(`[cold-store] 损坏的冷文件已改名保留：${kept}`); } catch {}
      }
      return { ok: false, sessions: [] };
    }
  }

  function writeFile() {
    const byId = new Map();
    // 先读回：别的 Hub 冻结、本进程不知道的条目保留；本进程已确认放回 state.json 的剔除。
    const onDisk = readFile();
    if (!onDisk.ok && fs.existsSync(file)) throw new Error('冷文件读不出来，拒绝覆盖');
    for (const s of onDisk.sessions) if (!releasedIds.has(s.hubId)) byId.set(s.hubId, s);
    for (const [id, rec] of records) byId.set(id, pickNewer(byId.get(id), rec) === rec ? rec : byId.get(id));
    for (const [id, rec] of pendingRemoval) byId.set(id, pickNewer(byId.get(id), rec));
    writeJsonAtomicSync(file, { version: FILE_VERSION, savedAt: Date.now(), sessions: [...byId.values()] });
  }

  function backupStateOnce() {
    if (fs.existsSync(file)) return null; // 已迁移过
    if (!fs.existsSync(stateFile)) return null;
    const target = path.join(dir, `state.pre-coldstore-${timeTag()}.json`);
    fs.copyFileSync(stateFile, target);
    return target;
  }

  function freeze(s) {
    records.set(s.hubId, s);
    frozenStamp.set(s.hubId, stampOf(s));
  }
  function thawInternal(id) {
    const rec = records.get(id);
    if (!rec) return false;
    records.delete(id);
    frozenStamp.delete(id);
    pendingRemoval.set(id, rec);
    return true;
  }

  function loadTeamsFromDir() {
    const teamsDir = path.join(dir, 'teams');
    try {
      if (!fs.existsSync(teamsDir)) return [];
      return fs.readdirSync(teamsDir)
        .filter(f => f.endsWith('.json'))
        .map(f => { try { return JSON.parse(fs.readFileSync(path.join(teamsDir, f), 'utf8')); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
  }

  /**
   * 启动：合并 state.json（含自愈）与冷文件，按规则重新分冷热。
   * @returns {object[]} 全量记录（热 + 冷），主进程内存用；冷的 id 记在本对象里。
   */
  function boot(stateSessions, { now = Date.now(), isLive = () => false, meetings = [], teams = null } = {}) {
    const byId = new Map();
    for (const s of Array.isArray(stateSessions) ? stateSessions : []) if (s && s.hubId) byId.set(s.hubId, s);
    const cold = readFile({ quarantine: true });
    bootBroken = !cold.ok;
    for (const s of cold.sessions) byId.set(s.hubId, pickNewer(byId.get(s.hubId), s));
    const all = [...byId.values()];
    records.clear(); frozenStamp.clear(); pendingRemoval.clear(); releasedIds.clear();
    if (!enabled) {
      retirePending = cold.sessions.length > 0 || fs.existsSync(file);
      return all;
    }
    if (bootBroken) {
      logger.warn?.('[cold-store] 冷文件损坏，本次启动不分冷热（全量运行）');
      return all;
    }
    const meetingMemberIds = meetingMemberIdSet(meetings);
    const teamMemberIds = teamMemberIdSet(Array.isArray(teams) ? teams : loadTeamsFromDir());
    const opts = { now, days, isLive, meetingMemberIds, teamMemberIds };
    if (all.some(s => isColdCandidate(s, opts))) {
      try {
        const backup = backupStateOnce();
        if (backup) logger.log?.(`[cold-store] 首次冷热分离，已备份 state.json → ${backup}`);
      } catch (error) {
        logger.warn?.('[cold-store] 迁移前备份 state.json 失败，本次不分冷热：', error.message);
        return all;
      }
    }
    const coldIds = new Set(cold.sessions.map(s => s.hubId));
    for (const s of all) {
      if (isColdCandidate(s, opts)) freeze(s);
      else if (coldIds.has(s.hubId)) pendingRemoval.set(s.hubId, s); // 回暖了：先留在冷文件，state.json 写好后再删
    }
    // 冷文件不在这里写：等第一次写 state.json 时在锁内先写（beforeStateWrite）。崩在这之前，state.json 仍是全量，不丢。
    dirty = records.size !== coldIds.size || [...records.keys()].some(id => !coldIds.has(id)) || pendingRemoval.size > 0;
    logger.log?.(`[cold-store] 启动：全量 ${all.length} 条，冷 ${records.size} 条（${days} 天未活动且已休眠）`);
    return all;
  }

  return {
    file,
    enabled,
    boot,
    isCold: id => records.has(id),
    get: id => records.get(id) || null,
    size: () => records.size,
    summaries: () => [...records.values()].map(summarize),
    /** 会话被界面拿去用了（出现在存盘清单里）：解冻。返回是否真有变化。 */
    thaw: id => thawInternal(id),
    /** 把冷会话补回主进程全量列表（界面送来的清单只有热会话）。 */
    withCold(list) {
      if (!records.size) return list;
      const seen = new Set();
      for (const s of list) if (s && s.hubId) seen.add(s.hubId);
      const out = list.slice();
      for (const [id, rec] of records) if (!seen.has(id)) out.push(rec);
      return out;
    },
    // ---- state-store 落盘钩子（都在 state.json 的锁内、同一次写盘里按顺序调用）----
    /**
     * 从将写入 state.json 的合并结果里去掉冷会话；比冷库那份新的（主进程原地改过、别的 Hub 改过盘上那份）就地解冻、照常写入。
     * @returns {{ sessions: object[], token: Set<string> }} token = 本次写入里确实带着的「待从冷文件删除」的 id
     */
    filterForState(sessions, removedIds = []) {
      // 本轮被删除的：冷库与待删名单里一并丢掉、记为已放手，冷文件下次写时剔除（否则删掉的会话会从冷文件复活）。
      for (const id of removedIds) {
        if (!records.has(id) && !pendingRemoval.has(id)) continue;
        records.delete(id); frozenStamp.delete(id); pendingRemoval.delete(id);
        releasedIds.add(id);
        dirty = true;
      }
      const kept = [];
      for (const s of sessions) {
        const id = s && s.hubId;
        if (id && records.has(id)) {
          if (stampOf(s) > (frozenStamp.get(id) || 0) || s !== records.get(id) && stampOf(s) > stampOf(records.get(id))) {
            thawInternal(id);
            pendingRemoval.set(id, s);
            dirty = true;
          } else continue;
        }
        kept.push(s);
      }
      const token = new Set();
      for (const s of kept) if (s && pendingRemoval.has(s.hubId)) token.add(s.hubId);
      return { sessions: kept, token };
    },
    beforeStateWrite() {
      if (!dirty) return;
      writeFile(); // 失败就抛，state.json 这次不写（新冻结的还在 state.json 里，不丢）
      dirty = false;
    },
    afterStateWrite(token) {
      if (token && token.size) {
        for (const id of token) { pendingRemoval.delete(id); releasedIds.add(id); }
        try { writeFile(); } catch (error) { dirty = true; logger.warn?.('[cold-store] 冷文件回写失败（下次再写）：', error.message); }
      }
      if (retirePending) {
        retirePending = false;
        try {
          if (fs.existsSync(file)) fs.renameSync(file, path.join(path.dirname(file), `state-cold.retired-${timeTag()}.json`));
          logger.log?.('[cold-store] 冷热分离已关闭：state.json 已写回全量，冷文件已退役');
        } catch (error) { logger.warn?.('[cold-store] 冷文件退役失败：', error.message); }
      }
    },
  };
}

module.exports = { createColdStore, isColdCandidate, meetingMemberIdSet, teamMemberIdSet, summarize, COLD_DAYS };
