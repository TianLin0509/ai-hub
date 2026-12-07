'use strict';
// Claude 会话的进程树：交接前「按树结束并核实退出」用（设计 2.2 第 3 步）。
// 实测（研究报告 m1 B2）：只结束 claude.exe 时，它起的 Bash 子进程 3 次里 2 次继续跑完并产生副作用；
// 按树结束后 3 次里 0 次。所以停结构化或 PTY 来源时，先记下整棵树（PID + 启动时间），
// 结束根后逐个核实这些进程都已退出；还活着的按 PID 单独补结束。
// 只认本会话记录的根 PID 及其后代，从不按进程名或命令行子串找进程（Windows 会复用 PID，启动时间对不上就跳过）。
const { execFile } = require('child_process');

const START_TOLERANCE_MS = 2000;

function run(file, args, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => error && !stdout ? reject(Object.assign(error, { stderr })) : resolve(String(stdout || '')));
  });
}

// 全机进程表 → [{pid, ppid, startedAt}]。Windows 用一次 CIM 查询（约 0.5 秒），其他平台用 ps。
async function listProcesses() {
  if (process.platform === 'win32') {
    const script = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { "
      + "$t=0; try { $t=[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } catch {}; "
      + "'{0} {1} {2} {3}' -f $_.ProcessId,$_.ParentProcessId,$t,$_.Name }";
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 20000);
    return out.split(/\r?\n/).map(line => line.trim().split(/\s+/))
      .filter(parts => parts.length >= 3 && Number(parts[0]) > 0)
      .map(([pid, ppid, startedAt, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), startedAt: Number(startedAt), name: name.join(' ') }));
  }
  const out = await run('ps', ['-A', '-o', 'pid=,ppid=,lstart=']);
  return out.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const [pid, ppid, ...rest] = line.split(/\s+/);
    return { pid: Number(pid), ppid: Number(ppid), startedAt: Date.parse(rest.join(' ')) || 0 };
  }).filter(p => p.pid > 0);
}

// 根及其全部后代（含根）。子进程启动不早于父进程才算孩子：父 PID 被复用时不把别人的进程认进来。
function subtree(processes, rootPid) {
  // 根已退出（列进程表与停止并行时会遇到）：它的孩子仍记着父 PID，照样按父 PID 收齐，根只占位
  const root = processes.find(p => p.pid === Number(rootPid))
    || (processes.some(p => p.ppid === Number(rootPid)) ? { pid: Number(rootPid), ppid: 0, startedAt: 0, gone: true } : null);
  if (!root) return [];
  const children = new Map();
  for (const p of processes) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  const out = [root];
  const seen = new Set([root.pid]);
  for (let i = 0; i < out.length; i++) {
    const parent = out[i];
    for (const child of children.get(parent.pid) || []) {
      if (seen.has(child.pid)) continue;
      if (parent.startedAt > 0 && child.startedAt > 0 && child.startedAt + START_TOLERANCE_MS < parent.startedAt) continue;
      seen.add(child.pid); out.push(child);
    }
  }
  return out;
}

async function captureTree(rootPid, { list = listProcesses } = {}) {
  if (!(Number(rootPid) > 0)) return [];
  return subtree(await list(), Number(rootPid));
}

const sameStart = (a, b) => !(a > 0 && b > 0) || Math.abs(a - b) <= START_TOLERANCE_MS;

// 在新进程表里，原来那棵树的成员还剩哪些（PID 与启动时间都对得上），再加上它们之后派生的孩子。
function survivors(members, processes) {
  const known = new Map(members.map(m => [m.pid, m.startedAt]));
  const alive = processes.filter(p => known.has(p.pid) && sameStart(known.get(p.pid), p.startedAt));
  const ids = new Set(alive.map(p => p.pid));
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of processes) {
      if (ids.has(p.pid) || !ids.has(p.ppid)) continue;
      ids.add(p.pid); alive.push(p); grew = true;
    }
  }
  return alive;
}

function pidExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

// 结束一棵树并核实退出。members 缺省时现取（根必须还活着才能找到后代）。
// 返回 {members, survivors, elapsedMs}；超时仍有存活者时 survivors 非空，由调用方决定是否当失败处理。
async function killTree(rootPid, { members = null, timeoutMs = 8000, pollMs = 300, protect = [process.pid],
  list = listProcesses, verify = null, children = null, taskkill = null, kill = null, exists = pidExists, trace = null } = {}) {
  const started = Date.now();
  // 测试注入 list 时，核对也用它（按给定 PID 过滤）
  if (!verify) verify = list === listProcesses ? verifyPids : async pids => (await list()).filter(p => pids.includes(p.pid));
  if (!children) children = list === listProcesses ? childrenOf : async pids => (await list()).filter(p => pids.includes(p.ppid));
  trace = trace || [];
  const note = (step, detail) => { if (trace) trace.push({ t: Date.now() - started, step, ...(detail || {}) }); };
  const tree = members || await captureTree(rootPid, { list });
  const guard = new Set(protect.map(Number));
  const targets = tree.filter(m => !guard.has(m.pid));
  const done = left => ({ members: tree, survivors: left, elapsedMs: Date.now() - started });
  if (!targets.length) return done([]);
  // 快路径：树里的 PID 一个都不存在了就是全部退出（「不存在」是确定结论；还在的才要核对启动时间，防 PID 复用）
  if (!targets.some(m => exists(m.pid))) { note('all-gone'); return done([]); }
  // 一次按树结束多个 PID：Windows 一条 taskkill 带多个 /PID（每起一次 taskkill 就要新开一个进程，忙时 1 秒以上）
  const treeKill = async pids => {
    if (!pids.length) return;
    if (taskkill) { for (const pid of pids) await taskkill(pid); return; }
    if (kill) { for (const pid of pids) { try { await kill(pid); } catch {} } return; }
    if (process.platform === 'win32') {
      await run('taskkill.exe', [...pids.flatMap(pid => ['/PID', String(pid)]), '/T', '/F'], 10000).catch(() => '');
      return;
    }
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  };
  const root = targets.find(m => m.pid === Number(rootPid) && exists(m.pid));
  if (root) { await treeKill([root.pid]); note('root-killed', { pid: root.pid }); }
  // 只盯给定的这批 PID：被系统复用给别的进程的号码不会让等待卡住
  const waitGone = async (pids, ms) => {
    const until = Date.now() + ms;
    while (pids.some(pid => exists(pid))) {
      if (Date.now() >= until) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return true;
  };
  if (await waitGone(targets.map(m => m.pid), Math.min(1500, timeoutMs))) { note('gone-after-wait'); return done([]); }
  // 根结束没能带走全部（实测：Git Bash 的 bash.exe 工具链不随 taskkill /T 退出）。按 PID 轻量核对启动时间
  // （Get-Process -Id，比列全机进程表快得多），认准的存活者一起按树结束；找到存活者至少动手一轮，不因超时直接放弃。
  let left = [];
  const killed = new Set();
  for (let round = 0; ; round++) {
    const still = targets.filter(m => exists(m.pid));
    if (!still.length) { left = []; break; }
    left = survivors(still, await verify(still.map(m => m.pid))).filter(p => !guard.has(p.pid) && still.some(m => m.pid === p.pid));
    note('verified', { survivors: left.map(p => p.pid) });
    if (!left.length) break;
    if (round > 0 && Date.now() - started >= timeoutMs) break;
    await treeKill(left.map(p => p.pid));
    for (const p of left) killed.add(p.pid);
    note('survivors-killed', { pids: left.map(p => p.pid) });
    if (await waitGone(left.map(p => p.pid), Math.max(pollMs, 1500))) { note('survivors-gone'); left = []; break; }
  }
  // 收尾兜底：被补杀的进程在记树之后可能又派生了孩子 —— 只查它们的直接孩子（按父 PID 过滤，不列全机进程表）
  if (!left.length && killed.size) {
    const floor = Math.min(...targets.map(m => m.startedAt || Infinity));
    const late = (await children([...killed])).filter(p => !guard.has(p.pid) && !targets.some(m => m.pid === p.pid)
      && (!(floor > 0 && floor < Infinity) || !p.startedAt || p.startedAt + START_TOLERANCE_MS >= floor));
    note('late-children', { pids: late.map(p => p.pid) });
    if (late.length) {
      await treeKill(late.map(p => p.pid));
      if (!(await waitGone(late.map(p => p.pid), 1500))) left = late;
    }
  }
  return done(left);
}

// 按父 PID 取直接孩子（Windows 一次过滤过的 CIM 查询）；返回与 listProcesses 同形
async function childrenOf(parents) {
  const ids = [...new Set(parents.map(Number).filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!ids.length) return [];
  if (process.platform !== 'win32') return (await listProcesses()).filter(p => ids.includes(p.ppid));
  const filter = ids.map(pid => 'ParentProcessId=' + pid).join(' OR ');
  const script = "$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter '" + filter + "' -Property ProcessId,ParentProcessId,CreationDate,Name"
    + " | ForEach-Object { $t=0; try { $t=[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } catch {}; '{0} {1} {2} {3}' -f $_.ProcessId,$_.ParentProcessId,$t,$_.Name }";
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 15000).catch(() => '');
  return out.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(parts => parts.length >= 3 && Number(parts[0]) > 0)
    .map(([pid, ppid, startedAt, ...name]) => ({ pid: Number(pid), ppid: Number(ppid), startedAt: Number(startedAt) || 0, name: name.join(' ') }));
}

// 按 PID 取存活进程的启动时间（Windows 用 Get-Process -Id，一次 PowerShell）；返回与 listProcesses 同形（无 ppid）
async function verifyPids(pids) {
  const ids = [...new Set(pids.map(Number).filter(pid => Number.isInteger(pid) && pid > 0))];
  if (!ids.length) return [];
  if (process.platform !== 'win32') return (await listProcesses()).filter(p => ids.includes(p.pid));
  const script = "$ErrorActionPreference='SilentlyContinue'; Get-Process -Id " + ids.join(',')
    + " | ForEach-Object { $t=0; try { $t=[int64]([DateTimeOffset]$_.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {}; '{0} {1}' -f $_.Id,$t }";
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 15000).catch(() => '');
  return out.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(parts => parts.length === 2 && Number(parts[0]) > 0)
    .map(([pid, startedAt]) => ({ pid: Number(pid), ppid: 0, startedAt: Number(startedAt) || 0 }));
}

module.exports = { pidExists, verifyPids, childrenOf, listProcesses, subtree, captureTree, survivors, killTree, START_TOLERANCE_MS };
