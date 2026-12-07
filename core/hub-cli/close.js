'use strict';
// 与侧栏「关闭」同一个动作：sessionManager.closeSessionRecoverably —— 可恢复休眠，进程退出、内存与账号并发名额释放，
// 不支持恢复的后端，侧栏「关闭」会退化成永久删除（closeSession），这里一律拒绝，不碰。
// 关之前查未交卷、未读回执、未送达的消息、目录里没提交的改动，写进回执（只提示不拦）。每次关闭写审计日志。
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BATCH_MAX = 5;
const short = id => String(id || '').slice(0, 8);
const oneLine = (t, n = 60) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

// 目录里没提交的改动数；不是 git 目录或读不到返回 null。子进程隐藏窗口（后台无感规则）。
function gitDirtyCount(cwd) {
  try {
    if (!cwd || !path.isAbsolute(String(cwd)) || !fs.existsSync(String(cwd))) return null;
    const out = execFileSync('git', ['-C', String(cwd), 'status', '--porcelain'], { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/).filter(Boolean).length;
  } catch { return null; }
}

function createCloser({ assistant, team, dataDir, meta, busy, resolveTarget, isFront, internal, lineage, outbox, limits,
  closeSession = null, focusedId = () => null, gitDirty = gitDirtyCount, now = Date.now } = {}) {
  const auditFile = path.join(dataDir, 'hub-cli', 'close-audit.jsonl');

  function audit(row) {
    try { fs.mkdirSync(path.dirname(auditFile), { recursive: true }); fs.appendFileSync(auditFile, JSON.stringify(row) + '\n', 'utf8'); }
    catch (error) { return error.message; }
    return null;
  }

  // 名下的成员：本队成员表里的会话；或自己经 hub session new 建出、还没挂进任何队的会话（调用方自己不是别人的成员）。
  function ownership(callerSid, id) {
    const mine = team?.teamOfLead?.(callerSid);
    // 已移到别的负责人下或移到顶层的不算（多级树 2026-12-07 复审 r1 #4）；此刻在别队在队的也不算。
    const elsewhere = team?.teamOfMember?.(id);
    const member = (mine?.members || []).find(m => m.sid === id && !['moved', 'detached'].includes(m.dismissReason));
    if (member && !(elsewhere && elsewhere.team !== mine && elsewhere.member?.status !== 'dismissed')) return { team: mine, member };
    const rec = lineage()[id];
    // 出生记录兜底只给「从没进过任何队」的会话（复审 r2 #3）：一旦进过树（被收编、挂接、移到别队或移到顶层），
    const everInTeam = (() => { try { return ((team?.listRosters?.() || team?.listTeams?.()) || []).some(t => (t.members || []).some(m => m.sid === id || m.releasedSid === id)); } catch { return true; } })();
    if (rec?.parent === callerSid && !everInTeam && !team?.teamOfMember?.(callerSid) && !team?.teamOfMember?.(id)) return { lineage: rec };
    return null;
  }

  function evaluate(callerSid, ref, { force = false } = {}) {
    let target;
    try { target = resolveTarget(ref); } catch (error) { return { ref, refused: error.message }; }
    const id = target.id, title = oneLine(target.title || target.name, 40);
    const row = { id, title };
    const refuse = why => ({ ...row, refused: why });
    if (target.front || isFront(id)) return refuse('前台不能关');
    if (id === callerSid) return refuse('不能关自己');
    if (internal.test(String(target.purpose || ''))) return refuse('Hub 内部会话不能关');
    if (team?.teamOfLead?.(id)) return refuse('它是负责人，负责人不能被关；要收尾请找用户');
    const own = ownership(callerSid, id);
    if (!own) {
      if (team?.teamOfMember?.(callerSid) && !team?.teamOfLead?.(callerSid)) return refuse('只有负责人能关闭成员会话；你是成员，不能关别的会话');
      return refuse('它不是你名下的成员（非本组、或用户/别的负责人开的会话），不能关；需要关请告诉用户');
    }
    const member = own.member || null;
    if (member) row.memberId = member.memberId;
    const live = assistant.deps.getSession(id);
    const info = live || meta(id) || target;
    const warnings = [];
    // 未交卷、未读回执、未送达的消息：只提示，写进回执。
    if (member && !member.deliveredAt && member.dismissReason !== 'delivered' && member.status !== 'dismissed') warnings.push('它还没交卷（没用 --deliver 交付过）');
    const msgs = own.team?.messages || [];
    const unread = member ? msgs.filter(m => m.from === member.memberId && ['queued', 'sending'].includes(m.state)).length : 0;
    if (unread) warnings.push(`它发给你的 ${unread} 条回执你还没收到（关闭不影响送达，留意查收）`);
    const pendingIn = member ? msgs.filter(m => m.to === member.memberId && ['queued', 'sending'].includes(m.state)).length : 0;
    if (pendingIn) warnings.push(`发给它的 ${pendingIn} 条消息还没送达，关闭后它收不到`);
    const hubPending = (outbox() || []).filter(o => o.from === id && o.to === callerSid && o.state === 'queued').length;
    if (hubPending) warnings.push(`它经 hub 发给你的 ${hubPending} 条消息还在排队`);
    const myCwd = meta(callerSid)?.cwd;
    if (info.cwd && String(info.cwd) !== String(myCwd || '')) {
      const dirty = gitDirty(String(info.cwd));
      if (dirty) warnings.push(`它的目录 ${info.cwd} 有 ${dirty} 处没提交的改动（关闭不删文件，合入前记得处理）`);
    }
    row.warnings = warnings;
    if (live && !require('../session-capabilities').supportsRecoverableSession(live)) return refuse(`这个后端（${live.kind || '?'}）关了不能恢复，会连卡片和历史一起删掉，hub 不做；只要回收名额用 hub team dismiss`);
    const needForce = [];
    if (member?.manual && member.via !== 'hub') needForce.push('这是用户自己开的会话（手动加进队的）');
    if (live && busy({ id })) needForce.push('它正在跑回合或等待操作');
    if (live && focusedId() === id) needForce.push('用户正开着它看');
    if (info.pinned) needForce.push('用户置顶了它');
    if (needForce.length && !force) return refuse(`${needForce.join('；')}。默认不关；确认要关加 --force --reason "原因"`);
    if (!live) return { ...row, already: true, forced: needForce, member, own };
    return { ...row, forced: needForce, member, own };
  }

  async function closeOne(callerSid, ev) {
    if (ev.member && !['dismissed', 'queued'].includes(ev.member.status)) {
      // 先离队：不再收发团队消息、不占同时干活名额；Hub 也不会因为排队消息把它叫醒。
      await team.invoke(callerSid, 'dismiss', { memberId: ev.member.memberId });
    }
    const live = assistant.deps.getSession(ev.id);
    if (!live || ['dormant', 'suspending'].includes(live.status)) return { result: ev.already ? 'already-closed' : 'closed' };
    if (typeof closeSession !== 'function') throw Error('这个 Hub 没接上关闭能力（需要升级 Hub）');
    const r = await closeSession(ev.id, { reason: 'team-dismissed' });
    if (r?.ok) return { result: 'closed', recoverable: r.recoverable !== false };
    if (['native-turn-unfinished', 'pty-turn-unfinished', 'suspend-pending'].includes(r?.error)) {
      return { result: 'closing-after-turn', note: ev.member ? '它这一轮结束后 Hub 自动关（已离队，不会再被叫醒）' : '它这一轮还没结束，没关上；稍后再运行一次本命令' };
    }
    return { result: 'failed', error: (r?.message || r?.error || '关闭失败') + (ev.member ? '；它已离队，但会话还开着，请用户在侧栏点「关闭」' : '') };
  }

  async function close(callerSid, args = {}) {
    const ids = (Array.isArray(args.ids) ? args.ids : String(args.ids || args.id || '').split(/[,，\s]+/)).map(s => String(s).trim()).filter(Boolean);
    const uniq = [...new Set(ids)];
    if (!uniq.length) throw Error('用法：hub session close --id <编号>[,<编号>…] [--reason "原因"] [--force] [--dry-run]');
    const max = limits().closeBatchMax || BATCH_MAX;
    if (uniq.length > max) throw Error(`一次最多关 ${max} 个（防误关；config hubCli.closeBatchMax 可调），分批来`);
    const force = !!args.force, reason = oneLine(args.reason, 200);
    if (force && !reason) throw Error('用 --force 必须写 --reason "原因"（写进审计日志）');
    const evs = uniq.map(ref => evaluate(callerSid, ref, { force }));
    const view = ev => ({ id: ev.id || null, ...(ev.ref ? { ref: ev.ref } : {}), title: ev.title, ...(ev.memberId ? { memberId: ev.memberId } : {}),
      ...(ev.refused ? { refused: ev.refused } : { willClose: true, ...(ev.forced?.length ? { forced: ev.forced } : {}) }), ...(ev.warnings?.length ? { warnings: ev.warnings } : {}) });
    // 批量先列清单：多个编号不带 --yes 只预览，不动手。
    if (args.dryRun || (uniq.length > 1 && !args.yes)) {
      return { ok: true, preview: true, targets: evs.map(view),
        note: uniq.length > 1 && !args.dryRun ? `批量关闭先列清单：核对无误后加 --yes 再运行一次（只会关 willClose 的 ${evs.filter(e => !e.refused).length} 个）` : '预览，没有关任何会话' };
    }
    const me = meta(callerSid) || {};
    const results = [];
    for (let ev of evs) {
      if (ev.refused) { results.push(view(ev)); continue; }
      // 执行那一刻再判一次（复审 r1 #4）：前面关别人时要等，这期间它可能被移走、调用方可能已不是它的负责人。
      const now2 = evaluate(callerSid, ev.id, { force });
      if (now2.refused) { results.push({ ...view(now2), result: 'skipped', note: '执行时复核没通过，没关' }); continue; }
      ev = { ...now2, warnings: ev.warnings };
      let out;
      try { out = await closeOne(callerSid, ev); } catch (error) { out = { result: 'failed', error: error.message }; }
      const auditError = audit({ at: new Date(now()).toISOString(), by: callerSid, byTitle: oneLine(me.title || me.name, 40), target: ev.id, targetTitle: ev.title,
        memberId: ev.memberId || null, reason: reason || (ev.member?.deliveredAt || ev.member?.dismissReason === 'delivered' ? '成员已交卷' : '未写原因'),
        force, forced: ev.forced || [], warnings: ev.warnings || [], result: out.result, ...(out.error ? { error: out.error } : {}) });
      results.push({ ...view(ev), willClose: undefined, ...out, ...(auditError ? { auditError } : {}) });
    }
    const done = results.filter(r => ['closed', 'closing-after-turn', 'already-closed'].includes(r.result));
    return { ok: results.every(r => !r.refused && r.result !== 'failed'), results,
      restore: done.length ? `关了的会话卡片和历史都在侧栏；要叫回：hub session send --to <编号> --wake --message-file 文件（Hub 接着原会话恢复），或请用户点开卡片` : undefined,
      audit: auditFile.replace(/\\/g, '/') };
  }

  function log({ tail = 20 } = {}) {
    let rows = [];
    try { rows = fs.readFileSync(auditFile, 'utf8').split(/\r?\n/).filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch {}
    const n = Math.max(1, Math.min(200, Number(tail) || 20));
    return { total: rows.length, file: auditFile.replace(/\\/g, '/'), rows: rows.slice(-n).map(r => ({ ...r, by: short(r.by), target: short(r.target) })) };
  }

  return { close, log, evaluate, auditFile };
}

module.exports = { createCloser, gitDirtyCount, BATCH_MAX };
