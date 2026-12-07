'use strict';
// 旧会话运行目录归档（2026-12-03 轻量化第 3 项）。
// claude-account-runtimes 每会话一个目录、只增不减（12-03 生产 1,424 个、约 53 万个文件、25.6 GB）。
// 抽样 60 个：会话原文 projects 约占一半体积但只占约 2% 的文件；另一半是旧会话复制的 skills、
// file-history、cache、plugins 等，占 95% 以上的文件数。
// projects（会话原文）、.hub-account.json（归属标记）留在原地：历史查看、分支、用量统计、搜索照常读原路径。
// 原地留一个 .hub-archived.json 记清单；恢复会话前 session-manager 调 restoreRuntime 把内容搬回再启动，
// 搬不回就报错停止启动，不带着缺凭据的目录起会话。
// 只提供代码与干跑；生产执行由负责人决定（scripts/claude-runtime-archive.js）。
const fs = require('node:fs');
const path = require('node:path');

const STUB = '.hub-archived.json';
const KEEP = new Set(['projects', '.hub-account.json', STUB]);
const ARCHIVE_DAYS = 14;
const DEFAULT_ARCHIVE_ROOT = path.join(require('node:os').homedir(), '.ai-hub-community-archive');
const isLink = st => st.isSymbolicLink();
const lastActive = s => Math.max(...['lastMessageTime', 'lastCompletedAt', 'lastRunStartedAt', 'suspendedAt'].map(k => Number(s?.[k]) || 0));

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// 在队会话：每个团队的负责人，以及没离队的成员。
function teamSessionIds(dataDir) {
  const ids = new Set();
  let names = [];
  try { names = fs.readdirSync(path.join(dataDir, 'teams')).filter(n => n.endsWith('.json')); } catch {}
  for (const name of names) {
    const team = readJson(path.join(dataDir, 'teams', name));
    if (!team) continue;
    if (team.leadSid) ids.add(team.leadSid);
    for (const m of team.members || []) if (m?.sid && m.status !== 'dismissed') ids.add(m.sid);
  }
  return ids;
}

// 统计目录（不跟随链接）；遇到嵌套链接记 links，归档时整目录跳过。
function measure(target) {
  const out = { bytes: 0, files: 0, links: 0 };
  const walk = p => {
    let st; try { st = fs.lstatSync(p); } catch { return; }
    if (isLink(st)) { out.links++; return; }
    if (st.isDirectory()) { let names = []; try { names = fs.readdirSync(p); } catch {} for (const n of names) walk(path.join(p, n)); }
    else { out.files++; out.bytes += st.size; }
  };
  walk(target);
  return out;
}

// 候选：不在跑、未置顶、不在任何团队、最后活动早于 days 天、还没归档过、能在会话表里找到。
function planArchive({ dataDir, persisted = [], liveIds = [], teamIds = teamSessionIds(dataDir), now = Date.now(), days = ARCHIVE_DAYS, withSize = false } = {}) {
  const root = path.join(dataDir, 'claude-account-runtimes');
  const cutoff = now - days * 86400000, live = new Set(liveIds);
  const byId = new Map(persisted.filter(s => s?.hubId).map(s => [s.hubId, s]));
  const report = { total: 0, candidates: [], skipped: { live: 0, pinned: 0, team: 0, recent: 0, archived: 0, orphan: 0, nestedLink: 0 }, movableBytes: 0, movableFiles: 0, keptBytes: 0 };
  let names = [];
  try { names = fs.readdirSync(root); } catch { return report; }
  for (const id of names) {
    const home = path.join(root, id);
    report.total++;
    if (fs.existsSync(path.join(home, STUB))) { report.skipped.archived++; continue; }
    const s = byId.get(id);
    if (!s) { report.skipped.orphan++; continue; }
    if (live.has(id)) { report.skipped.live++; continue; }
    if (s.pinned) { report.skipped.pinned++; continue; }
    if (teamIds.has(id)) { report.skipped.team++; continue; }
    if (lastActive(s) >= cutoff) { report.skipped.recent++; continue; }
    const row = { id, home, lastActive: lastActive(s) };
    if (withSize) {
      let entries = []; try { entries = fs.readdirSync(home); } catch {}
      row.bytes = 0; row.files = 0; row.keptBytes = 0; let nested = 0;
      for (const name of entries) {
        const p = path.join(home, name), st = fs.lstatSync(p);
        if (KEEP.has(name)) { row.keptBytes += measure(p).bytes; continue; }
        if (isLink(st)) continue; // 顶层链接（skills）只记下指向，不搬内容
        const m = measure(p); row.bytes += m.bytes; row.files += m.files; nested += m.links;
      }
      if (nested) { report.skipped.nestedLink++; continue; }
      report.movableBytes += row.bytes; report.movableFiles += row.files; report.keptBytes += row.keptBytes;
    }
    report.candidates.push(row);
  }
  return report;
}

// 搬一项：同盘直接改名（原子）；跨盘（EXDEV）先复制到 .partial → 核对文件数与字节 → 改名为正式目标 →
// onCopied 记账 → 删原件。文件被占用（EPERM/EBUSY）直接报错、不搬，下次再试。删原件失败也报错：
// 此时目标已完整且记过账，恢复按记账以完整的一侧为准。
function moveVerified(from, to, onCopied = () => {}) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) throw new Error(`${to} 已存在，不覆盖`);
  try { fs.renameSync(from, to); onCopied(); return; } catch (error) { if (error.code !== 'EXDEV') throw error; }
  const before = measure(from);
  if (before.links) throw new Error(`${from} 内有目录链接，不搬`);
  const partial = to + '.partial';
  if (fs.existsSync(partial)) removeCopy(partial);
  fs.cpSync(from, partial, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  const after = measure(partial);
  if (after.files !== before.files || after.bytes !== before.bytes) throw new Error(`${from} 复制后核对不一致（${before.files}/${before.bytes} → ${after.files}/${after.bytes}）`);
  fs.renameSync(partial, to);
  onCopied();
  fs.rmSync(from, { recursive: true, force: false });
}
// 只删我们自己复制出来的副本；内含链接就不删（不穿透链接）。
function removeCopy(target) {
  let st; try { st = fs.lstatSync(target); } catch { return; }
  if (isLink(st)) throw new Error(`${target} 是链接，不删`);
  if (st.isDirectory() && measure(target).links) throw new Error(`${target} 内有链接，不删`);
  fs.rmSync(target, { recursive: true, force: false });
}
const exists = p => { try { fs.lstatSync(p); return true; } catch { return false; } };
// readlink 可能带 \\?\ 或 \??\ 前缀，建链接时去掉。
const cleanLink = link => String(link).replace(/^\\\\\?\\/, '').replace(/^\\\?\?\\/, '');

function archiveRuntime(home, { archiveRoot = DEFAULT_ARCHIVE_ROOT } = {}) {
  const id = path.basename(home), dest = path.join(archiveRoot, id), stubFile = path.join(home, STUB);
  // 上次中途失败（archiving）的先按记账恢复原状，再重新归档。
  const previous = readJson(stubFile);
  if (previous?.state === 'archived') return { id, skipped: 'already-archived' };
  if (previous || exists(stubFile)) restoreRuntime(home);
  if (!fs.existsSync(path.join(home, '.hub-account.json'))) throw new Error(`${home} 没有归属标记，不归档`);
  const items = [];
  for (const name of fs.readdirSync(home)) {
    if (KEEP.has(name)) continue;
    const st = fs.lstatSync(path.join(home, name));
    if (isLink(st)) items.push({ name, link: cleanLink(fs.readlinkSync(path.join(home, name))) });
    else { if (st.isDirectory() && measure(path.join(home, name)).links) throw new Error(`${home}\${name} 内有目录链接，整目录不归档`); items.push({ name }); }
  }
  const stub = { version: 1, archiveDir: dest, state: 'archiving', at: new Date().toISOString(), items };
  const save = () => fs.writeFileSync(stubFile, JSON.stringify(stub, null, 2));
  // 先写清单再搬；每项完整复制到归档后记 out=copied、删完原件记 out=done。
  save();
  for (const item of items) {
    const src = path.join(home, item.name);
    if (item.link) { fs.unlinkSync(src); item.out = 'done'; save(); continue; } // 只摘链接本身，不碰指向的内容
    moveVerified(src, path.join(dest, item.name), () => { item.out = 'copied'; save(); });
    item.out = 'done'; save();
  }
  stub.state = 'archived'; save();
  return { id, moved: items.length };
}

// 恢复：按清单搬回，链接重建；全部回位后删清单。没有清单直接返回 false。
// 每项以完整的一侧为准：out 已记账的，归档副本完整（运行目录里若有残留就是删到一半的原件，先清掉）；
// 没记账的，原件从没删过，运行目录里的就是完整的；back 记账的，已搬回完整。
function restoreRuntime(home) {
  const stubFile = path.join(home, STUB), stub = readJson(stubFile);
  if (!stub) { if (exists(stubFile)) throw new Error(`${stubFile} 无法读取，运行目录归档状态不明`); return false; }
  const save = () => fs.writeFileSync(stubFile, JSON.stringify(stub, null, 2));
  for (const item of stub.items || []) {
    const dst = path.join(home, item.name), src = path.join(stub.archiveDir, item.name);
    if (item.link) { if (!exists(dst)) require('./fs-junction').createJunctionSync(item.link, dst); continue; }
    if (item.back) continue;
    if (!item.out) {
      if (!exists(dst)) throw new Error(`运行目录缺少 ${item.name}，归档也没有完整副本`);
      for (const leftover of [src, src + '.partial']) if (exists(leftover)) removeCopy(leftover);
      continue;
    }
    if (!exists(src)) throw new Error(`归档内容缺失：${src}`);
    if (exists(dst)) removeCopy(dst);
    moveVerified(src, dst, () => { item.back = true; save(); });
  }
  fs.unlinkSync(stubFile);
  try { if (exists(stub.archiveDir)) removeCopy(stub.archiveDir); } catch {}
  return true;
}

module.exports = { planArchive, archiveRuntime, restoreRuntime, moveVerified, cleanLink, teamSessionIds, STUB, KEEP, ARCHIVE_DAYS, DEFAULT_ARCHIVE_ROOT };
