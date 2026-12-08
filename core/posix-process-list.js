'use strict';

// macOS / Linux 全机进程枚举（macOS 移植新增）。
// 输出行与 process-inspector 的 PowerShell 采集同形：pid/ppid/name/cmd/startedAt/ws/priv/win/title/cpuMs。
// 两次 ps：第一次拿数值列 + 可执行文件路径（comm 放最后，路径里有空格也不怕），
// 第二次拿完整命令行；按 pid 合并。LC_ALL=C 保证 lstart 是可解析的英文日期。

const path = require('path');
const { execFile: execFileCallback } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFileCallback);
const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const STAT_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/;

// ps 的 time 列：[[dd-]hh:]mm:ss[.cc]
function parseCpuTime(text) {
  const match = String(text || '').trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return -1;
  const [, days = 0, hours = 0, minutes, seconds] = match;
  return Math.round(((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60_000 + parseFloat(seconds) * 1000);
}

function parseStatLines(stdout) {
  const rows = new Map();
  for (const line of String(stdout || '').split('\n')) {
    const match = STAT_LINE.exec(line);
    if (!match) continue;
    const [, pid, ppid, rssKb, cpu, lstart, comm] = match;
    const started = Date.parse(lstart);
    rows.set(Number(pid), {
      pid: Number(pid),
      ppid: Number(ppid),
      name: path.basename(comm.trim()),
      cmd: '',
      startedAt: Number.isFinite(started) ? started : 0,
      ws: Number(rssKb) * 1024,
      priv: Number(rssKb) * 1024,
      win: 0,
      title: '',
      cpuMs: parseCpuTime(cpu),
    });
  }
  return rows;
}

function mergeCommandLines(rows, stdout) {
  for (const line of String(stdout || '').split('\n')) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    const row = rows.get(Number(match[1]));
    if (row) row.cmd = match[2].trim();
  }
  return [...rows.values()];
}

async function listPosixProcesses({ execFile = execFileAsync, timeoutMs = 15_000 } = {}) {
  const options = { env: { ...process.env, LC_ALL: 'C' }, timeout: timeoutMs, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' };
  const stat = await execFile('/bin/ps', ['-axww', '-o', 'pid=,ppid=,rss=,time=,lstart=,comm='], options);
  const commands = await execFile('/bin/ps', ['-axww', '-o', 'pid=,command='], options);
  return mergeCommandLines(parseStatLines(stat.stdout), commands.stdout);
}

module.exports = { listPosixProcesses, parseCpuTime, parseStatLines, mergeCommandLines };
