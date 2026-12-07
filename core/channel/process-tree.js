'use strict';
// 按进程树结束一个会话自己记录的 CLI 进程，并核实全部退出。
// 只结束调用方给的那个 PID 的树，不按进程名或命令行子串找进程。
// Windows：taskkill /T /F（隐藏窗口）；其他平台：先 SIGTERM 进程组，再 SIGKILL。
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// B3 records identity when the session starts. Shutdown validates those exact
// identities and never discovers ownership by matching a command/name.
function records(input) {
  const seen = new Set();
  return (Array.isArray(input) ? input : []).filter(row => {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0 || row.pid === process.pid
        || !Number.isSafeInteger(Number(row.birth)) || Number(row.birth) <= 0 || seen.has(row.pid)) return false;
    seen.add(row.pid); return true;
  }).map(row => ({ pid: row.pid, birth: Number(row.birth) }));
}

function psJson(script, { exec = execFile } = {}) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from("$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);\n" + script, 'utf16le').toString('base64');
    exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try { resolve(JSON.parse(String(stdout).replace(/^\uFEFF/, '').trim() || '[]')); }
        catch (parseError) { reject(parseError); }
      });
  });
}


function collect(rootPid, rows, rootBirth) {
  const byPid = new Map(rows.map(row => [Number(row.pid), row]));
  const root = byPid.get(rootPid);
  if (!root || (rootBirth != null && Number(root.birth) !== rootBirth)) return [];
  const queue = [root], result = [], seen = new Set();
  for (let index = 0; index < queue.length; index++) {
    const row = queue[index];
    if (seen.has(row.pid) || !records([row]).length) continue;
    seen.add(row.pid); result.push({ pid: row.pid, birth: Number(row.birth) });
    for (const child of rows) if (Number(child.ppid) === row.pid && Number(child.birth) >= Number(row.birth)) queue.push(child);
  }
  return result;
}

function linuxInfo(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { pid, ppid: Number(fields[1]), birth: Number(fields[19]) };
}

/** Capture root and descendants. Windows birth is epoch ms; Linux uses boot
 * ticks. Treat birth as an opaque identity token, not an age/timeout. */
async function snapshot(rootPid, options = {}) {
  rootPid = Number(rootPid);
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid === process.pid) return [];
  const rootBirth=options.rootBirth == null ? null : Number(options.rootBirth);
  if (rootBirth != null && (!Number.isSafeInteger(rootBirth) || rootBirth<=0)) return [];
  if (options.listProcesses) return collect(rootPid, await options.listProcesses(),rootBirth);
  if ((options.platform || process.platform) === 'win32') {
    const rows = await psJson(`
$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
$byId=@{};foreach($row in $all){$byId[[int]$row.ProcessId]=$row}
$queue=[Collections.Generic.Queue[object]]::new();$seen=@{};$result=[Collections.ArrayList]::new()
if($byId.ContainsKey(${rootPid})){
 $root=$byId[${rootPid}]
 if(${rootBirth == null ? '$true' : `([DateTimeOffset]$root.CreationDate).ToUnixTimeMilliseconds() -eq ${rootBirth}`}){$queue.Enqueue($root)}
}
while($queue.Count){
 $row=$queue.Dequeue();$id=[int]$row.ProcessId
 if($seen.ContainsKey($id)){continue};$seen[$id]=$true
 if(-not $row.CreationDate){throw 'Cannot prove process birth'}
 [void]$result.Add(@{pid=$id;birth=([DateTimeOffset]$row.CreationDate).ToUnixTimeMilliseconds()})
 foreach($child in $all){if($child.ParentProcessId -eq $id -and $child.CreationDate -ge $row.CreationDate){$queue.Enqueue($child)}}
}
ConvertTo-Json -InputObject @($result.ToArray()) -Compress`, options);
    return records(Array.isArray(rows) ? rows : [rows]);
  }
  if (process.platform === 'linux') {
    const rows = [];
    for (const name of await fs.promises.readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try { rows.push(linuxInfo(Number(name))); } catch { /* process exited during capture */ }
    }
    return collect(rootPid, rows,rootBirth);
  }
  const text = await new Promise((resolve, reject) => execFile('ps', ['-axo', 'pid=,ppid=,lstart='],
    { windowsHide: true, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout)));
  const rows = text.trim().split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return match ? { pid: Number(match[1]), ppid: Number(match[2]), birth: Date.parse(match[3]) } : {};
  });
  return collect(rootPid, rows,rootBirth);
}

function snapshotPayload(snap) { return Buffer.from(JSON.stringify(snap)).toString('base64'); }

// One hidden process validates and terminates only the supplied list. No /T or
// full-machine CIM enumeration is on this known-identity cleanup path.
async function terminateWindows(snap, options) {
  return psJson(`
$rows=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${snapshotPayload(snap)}')))
$killed=[Collections.ArrayList]::new();$skipped=[Collections.ArrayList]::new();$failed=[Collections.ArrayList]::new()
foreach($row in $rows){
 $p=Get-Process -Id ([int]$row.pid) -ErrorAction SilentlyContinue
 if(-not $p){[void]$skipped.Add(@{pid=$row.pid;reason='exited'});continue}
 try{
  $birth=([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
  if($birth -ne $row.birth){[void]$skipped.Add(@{pid=$row.pid;reason='birth-mismatch'});continue}
  $p.Kill();[void]$killed.Add([int]$row.pid)
 }catch{[void]$failed.Add(@{pid=$row.pid;error=$_.Exception.Message})}
 finally{if($p){$p.Dispose()}}
}
@{killed=@($killed.ToArray());skipped=@($skipped.ToArray());failed=@($failed.ToArray())}|ConvertTo-Json -Compress -Depth 4`, options);
}

async function readBirth(pid, options = {}) {
  if ((options.platform || process.platform) === 'win32') {
    const row = await psJson(`$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue;if($p){([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()|ConvertTo-Json}else{'null'}`, options);
    return row;
  }
  if (process.platform === 'linux') {
    try { return linuxInfo(pid).birth; } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
  }
  return require('../owned-process').startedAt(pid);
}

function backgroundTaskkill(pid) {
  return new Promise(resolve => {
    const child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    child.once('error', () => resolve(false)); child.once('exit', code => resolve(code === 0)); child.unref();
  });
}

/** Background cleanup for a previously captured tree. The foreground caller
 * ends its owned ConPTY/ChildProcess handle and must not await this job before
 * returning to the card. Failed identity-checked termination remains !ok. */
async function killFromSnapshot(snap, options = {}) {
  let captured=records(snap);
  // Lead #539: this function is already a background job. Re-capture only a
  // root proven by its original birth, then union its current descendants with
  // old orphans. A recycled root PID must never authorize a different tree.
  if(options.rootPid){
    const root=captured.find(row=>row.pid===Number(options.rootPid));
    if(root)try{
      const fresh=await snapshot(root.pid,{...options,rootBirth:root.birth});
      captured=records([...fresh,...captured]);
    }catch(error){options.log?.('snapshot-failed',root.pid,error.message);}
  }
  const known = captured.reverse(); // children before their parent
  const result = { ok: true, killed: [], skipped: [], failed: [] };
  if (!known.length) return result;
  const birthOf = options.readBirth || (pid => readBirth(pid, options));
  if ((options.platform || process.platform) === 'win32' && !options.readBirth && !options.killPid) {
    Object.assign(result, await terminateWindows(known, options));
  } else {
    for (const row of known) {
      try {
        const birth = await birthOf(row.pid);
        if (birth == null || Number(birth) !== row.birth) {
          result.skipped.push({ pid: row.pid, reason: birth == null ? 'exited' : 'birth-mismatch' }); continue;
        }
        const killed = options.killPid ? await options.killPid(row.pid) : process.kill(row.pid, 'SIGKILL');
        if (killed === false) throw Error('termination-refused');
        result.killed.push(row.pid);
      } catch (error) {
        if (['ESRCH', 'ENOENT'].includes(error.code)) result.skipped.push({ pid: row.pid, reason: 'exited' });
        else result.failed.push({ pid: row.pid, error: error.message });
      }
    }
  }
  result.ok = result.failed.length === 0;
  const unresolved = known.filter(row => result.failed.some(failed => failed.pid === row.pid));
  const sweep = options.backgroundSweep || ((options.platform || process.platform) === 'win32' ? backgroundTaskkill : null);
  if (unresolved.length && sweep) setImmediate(async () => {
    const log = options.log || ((event, detail) => console.warn('[channel-process-tree]', event, detail));
    for (const row of unresolved) {
      try {
        // Never send /T to a PID already recycled since the foreground pass.
        if (Number(await birthOf(row.pid)) !== row.birth) { log('sweep-skipped', { pid: row.pid }); continue; }
        const ok = await sweep(row.pid); log('sweep-done', { pid: row.pid, ok: !!ok });
      } catch (error) { log('sweep-failed', { pid: row.pid, error: error.message }); }
    }
  });
  return result;
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function taskkill(pid) {
  return new Promise(resolve => {
    execFile(`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\taskkill.exe`, ['/pid', String(pid), '/t', '/f'],
      { windowsHide: true, timeout: 20000 }, error => resolve(!error));
  });
}

/**
 * @param {number} pid
 * @param {{timeoutMs?:number, isAlive?:(pid)=>boolean, kill?:(pid)=>Promise<boolean>, pollMs?:number,
 *          rootGraceMs?:number, onSweep?:(ok:boolean)=>void}} [o]
 * @returns {Promise<boolean>} true = 根进程已确认退出
 *
 * Windows（负责人 #282 实测：本机 1000+ 进程时 taskkill /t 要枚举全机，单次 4–5 秒，满载更久）：
 *   不同步等 taskkill /t。先在后台起 /t 清扫（结果只交给 onSweep 记日志），rootGraceMs 后根进程还在就直接结束它，
 *   根进程一退出就返回——归还、停进程约 1 秒切回。子进程的可靠清理靠 B3 的进程树快照。
 */
async function killTree(pid, { timeoutMs = 8000, isAlive = alive, kill = null, pollMs = 100, rootGraceMs = 800, onSweep = null } = {}) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return !isAlive(pid);
  if (!isAlive(pid)) return true;
  const win = !kill && process.platform === 'win32';
  if (kill) await kill(pid);
  else if (win) taskkill(pid).then(ok => { try { onSweep?.(ok); } catch {} });
  else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
  }
  const started = Date.now();
  const deadline = started + timeoutMs;
  let escalated = false;
  let rootKilled = false;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    if (!escalated && !kill && !win && Date.now() > deadline - timeoutMs / 2) {
      escalated = true;
      try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
    if (win && !rootKilled && Date.now() - started >= rootGraceMs) {
      rootKilled = true;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  return !isAlive(pid);
}

// 根已经退出时补找孤儿：从已知身份（pid + 出生时间）出发，按 ParentProcessId 往下找出生不早于父亲的后代。
// Windows 不会给孤儿换父进程，父 PID 死了也照样能顺着找到（集成真机：Claude 先退出，Bash 拉起的 node 留下写文件）。
// 已知 PID 若此刻被别的进程占用（出生时间对不上），不从它往下找，避免把 PID 复用后的新树当孤儿。
async function descendantsOf(known, options = {}) {
  const seeds = records(known);
  if (!seeds.length || (options.platform || process.platform) !== 'win32') return [];
  const rows = await psJson(`
$seeds=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${snapshotPayload(seeds)}')))
$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
$byId=@{};foreach($row in $all){$byId[[int]$row.ProcessId]=$row}
$queue=[Collections.Generic.Queue[object]]::new();$seen=@{};$result=[Collections.ArrayList]::new()
foreach($s in @($seeds)){
 $cur=$byId[[int]$s.pid]
 if($cur -and $cur.CreationDate -and ([DateTimeOffset]$cur.CreationDate).ToUnixTimeMilliseconds() -ne [int64]$s.birth){continue}
 $queue.Enqueue(@{pid=[int]$s.pid;birth=[int64]$s.birth})
}
while($queue.Count){
 $n=$queue.Dequeue();if($seen.ContainsKey($n.pid)){continue};$seen[$n.pid]=$true
 foreach($child in $all){
  if($child.ParentProcessId -ne $n.pid -or -not $child.CreationDate){continue}
  $b=([DateTimeOffset]$child.CreationDate).ToUnixTimeMilliseconds()
  if($b -lt $n.birth){continue}
  [void]$result.Add(@{pid=[int]$child.ProcessId;birth=$b});$queue.Enqueue(@{pid=[int]$child.ProcessId;birth=$b})
 }
}
ConvertTo-Json -InputObject @($result.ToArray()) -Compress`, options);
  return records(Array.isArray(rows) ? rows : [rows]);
}

module.exports = { killTree, alive, snapshot, killFromSnapshot, descendantsOf };
