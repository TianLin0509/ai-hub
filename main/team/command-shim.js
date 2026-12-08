'use strict';
// 组队命令的固定入口 <Hub 数据目录>/team/hub-team.cmd：用 Hub 自己的程序当 Node 跑 scripts/hub-team.js
// （安装版脚本在 app.asar 里、机器上也不一定装了 Node，同编排员工具的做法）。内容不变就不重写。
// 2026-12-03：.cmd 自身也兜底了（见 commandBody 注释），多行参数要么完整送达、要么报错。
// 2026-11-30 W1：Windows 上 .cmd 是批处理，带换行的参数到 %* 就被截断（实测：只剩冒号前的第一行）。
// 照 npm 的做法同目录再写同名 .sh（Git Bash / POSIX sh）和 .ps1（PowerShell），两者都原样转交完整的多行参数。
const fs = require('node:fs');
const path = require('node:path');

function commandBody({ nodeExecutable, runAsNode, script }, platform = process.platform) {
  if (platform === 'win32') {
    // 2026-12-03：cmd 只解析原始命令行的第一行，多行参数到 %* 会被截断。先用延迟展开把完整原文 %CMDCMDLINE%
    // 存进 HUB_CMD_RAW（延迟展开能保住换行），再嵌套一层关掉延迟展开，免得 %* 里的 ! 被吃掉；
    // Node 侧（scripts/cmd-argv-guard.js）对照原文：被截断就还原整条，还原不了就报错，绝不静默只送第一行。
    return `@echo off\r\nsetlocal EnableDelayedExpansion\r\nset "HUB_CMD_RAW=!CMDCMDLINE!"\r\nsetlocal DisableDelayedExpansion\r\n${runAsNode ? 'set ELECTRON_RUN_AS_NODE=1\r\n' : ''}"${nodeExecutable}" "${script}" %*\r\nexit /b %errorlevel%\r\n`;
  }
  return shBody({ nodeExecutable, runAsNode, script });
}
function shBody({ nodeExecutable, runAsNode, script }) {
  const q = s => `'${String(s).replace(/'/g, "'\\''")}'`;
  return `#!/bin/sh\n${runAsNode ? 'export ELECTRON_RUN_AS_NODE=1\n' : ''}exec ${q(nodeExecutable)} ${q(script)} "$@"\n`;
}
// PowerShell：逐个转交参数（含换行与中文）；带 BOM，Windows PowerShell 5.1 才按 UTF-8 读中文路径。
// 5.1 与 7.2 及以前（Legacy 传参）不转义参数里的双引号：实测「他说 "好的"」被拆成两个参数、引号丢失。
// 这两种情况先按 Windows 命令行规则补转义（" 前的 \ 成倍再加 \"；带空白且以 \ 结尾的把结尾 \ 成倍）；7.3+ 自己处理，不重复转义。
function ps1Body({ nodeExecutable, runAsNode, script }) {
  const q = s => `'${String(s).replace(/'/g, "''")}'`;
  return '﻿' + (runAsNode ? "$env:ELECTRON_RUN_AS_NODE = '1'\r\n" : '') + [
    String.raw`$a = @($args | ForEach-Object { [string]$_ })`,
    String.raw`if (-not (Get-Variable PSNativeCommandArgumentPassing -ErrorAction Ignore) -or $PSNativeCommandArgumentPassing -eq 'Legacy') {`,
    String.raw`  $a = @($a | ForEach-Object { $s = $_ -replace '(\\*)"', '$1$1\"'; if ($s -match '\s' -and $s -match '\\$') { $s -replace '(\\+)$', '$1$1' } else { $s } })`,
    '}',
    `& ${q(nodeExecutable)} ${q(script)} @a`,
    'exit $LASTEXITCODE',
  ].join('\r\n') + '\r\n';
}

function writeIfChanged(file, body, platform = process.platform) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === body) return false;
  // POSIX shim 用 0755（可读可执行），Windows .cmd/.ps1 的 mode 无实际作用。
  fs.writeFileSync(file, body, { mode: platform === 'win32' ? 0o700 : 0o755 });
  return true;
}

// 返回主入口路径（兼容旧调用方）；Windows 上写 .cmd 时同目录多出 .sh 与 .ps1。
function writeTeamCommand(file, options) {
  const platform = options?.platform || process.platform;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeIfChanged(file, commandBody(options, platform), platform);
  if (platform === 'win32' && /\.cmd$/i.test(file)) {
    const base = file.replace(/\.cmd$/i, '');
    writeIfChanged(base + '.sh', shBody(options), platform);
    writeIfChanged(base + '.ps1', ps1Body(options), platform);
  }
  return file;
}

// 会话里直接敲 hub 用的 bin 目录（2026-12-03 走查第 4 条：结构化收信方照说明敲 hub session send，exit 127）。
// 照 npm：同名无扩展名 sh（Git Bash）+ .cmd（cmd、PowerShell 经 PATHEXT 找到）。不放 .ps1：PowerShell 会优先挑 .ps1，
// 执行策略禁脚本时直接报错。多行正文仍建议 --message-file（.cmd 自带截断兜底，见 commandBody）。
function writeCommandBin(binDir, name, options) {
  const platform = options?.platform || process.platform;
  fs.mkdirSync(binDir, { recursive: true });
  writeIfChanged(path.join(binDir, name), shBody(options), platform);
  if (platform === 'win32') writeIfChanged(path.join(binDir, name + '.cmd'), commandBody(options, platform), platform);
  return binDir;
}

module.exports = { commandBody, shBody, ps1Body, writeTeamCommand, writeCommandBin };
