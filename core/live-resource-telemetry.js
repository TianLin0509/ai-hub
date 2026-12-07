'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const PROCESS_SCRIPT = `
function Snapshot {
  $rows = @(Get-Process -ErrorAction Stop | ForEach-Object {
    $p = $_; $cpu = $null; $started = $null
    try { $cpu = $p.TotalProcessorTime.TotalMilliseconds; $started = $p.StartTime.ToUniversalTime().Ticks.ToString() } catch {}
    if ($p.Id -gt 0) { [PSCustomObject]@{ pid=$p.Id; name=$p.ProcessName; started=$started; cpuMs=$cpu; memoryBytes=$p.WorkingSet64 } }
  })
  [PSCustomObject]@{ at=[Diagnostics.Stopwatch]::GetTimestamp(); rows=$rows }
}
$before = Snapshot
Start-Sleep -Milliseconds 700
$after = Snapshot
@{ before=$before.rows; after=$after.rows; windowMs=1000.0*($after.at-$before.at)/[Diagnostics.Stopwatch]::Frequency } | ConvertTo-Json -Compress -Depth 5
`;

// 这里只剩 CPU / 内存 Top 3 进程的按需采样（悬停资源条时才跑）。
const POWERSHELL_PREFIX = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8;\n";
const encodedCommand = script => Buffer.from(POWERSHELL_PREFIX + script, 'utf16le').toString('base64');

function rankProcesses(sample, cpuCount) {
  if (!Array.isArray(sample.before) || !Array.isArray(sample.after) || !(sample.windowMs > 0)) {
    throw new Error('Invalid process sample');
  }
  const key = row => `${row.pid}:${row.started}`;
  const before = new Map(sample.before.filter(row => row.started != null && Number.isFinite(row.cpuMs)).map(row => [key(row), row.cpuMs]));
  const rows = sample.after.filter(row => row.pid > 0).map(row => {
    const previous = before.get(key(row));
    const delta = Number.isFinite(row.cpuMs) && previous != null ? row.cpuMs - previous : null;
    return {
      pid: row.pid, name: String(row.name), memoryBytes: row.memoryBytes,
      cpuPct: delta != null && delta >= 0 ? Math.min(100, 100 * delta / sample.windowMs / Math.max(1, cpuCount)) : null,
    };
  });
  if (!rows.length) throw new Error('No processes returned');
  return {
    cpu: rows.filter(row => row.cpuPct != null).sort((a, b) => b.cpuPct - a.cpuPct || a.pid - b.pid).slice(0, 3),
    memory: rows.filter(row => Number.isFinite(row.memoryBytes)).sort((a, b) => b.memoryBytes - a.memoryBytes || a.pid - b.pid).slice(0, 3),
    windowMs: sample.windowMs,
    unreadableCpuCount: rows.filter(row => row.cpuPct == null).length,
  };
}

function createLiveResourceTelemetry(options = {}) {
  const run = options.execFile || promisify(execFile);
  const now = options.now || Date.now;
  const platform = options.platform || process.platform;
  const cpuCount = options.cpuCount || os.cpus().length;
  let processCache = null; let processPending = null;

  async function powershell(script) {
    if (platform !== 'win32') throw new Error('Windows telemetry unavailable');
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand(script)], {
      windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8',
    });
    return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
  }

  function sampleProcesses() {
    if (processPending) return processPending;
    if (processCache && now() - processCache.sampledAt < 5000) return Promise.resolve(processCache);
    processPending = (async () => {
      try {
        const ranked = rankProcesses(await powershell(PROCESS_SCRIPT), cpuCount);
        processCache = { status: 'ok', ...ranked, sampledAt: now() };
      } catch (error) {
        processCache = { status: 'unavailable', error: error.message, sampledAt: now() };
      }
      return processCache;
    })().finally(() => { processPending = null; });
    return processPending;
  }
  return { sampleProcesses };
}

module.exports = { createLiveResourceTelemetry, rankProcesses };
