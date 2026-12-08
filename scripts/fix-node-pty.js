'use strict';
// macOS：node-pty 1.1 的预编译包经 npm 解包后 spawn-helper 丢了可执行位，
// 所有终端 / Gemini / Kimi 会话都会报 `posix_spawnp failed`。安装后补回 0755。
// Windows 不需要，直接跳过；幂等，可重复执行。
const fs = require('fs');
const path = require('path');

if (process.platform === 'win32') process.exit(0);

const root = path.join(__dirname, '..', 'node_modules', 'node-pty');
const dirs = ['build/Release', 'build/Debug'];
try {
  for (const entry of fs.readdirSync(path.join(root, 'prebuilds'))) {
    if (!entry.startsWith('win32-')) dirs.push(path.join('prebuilds', entry));
  }
} catch { /* 源码编译版没有 prebuilds 目录 */ }

let fixed = 0;
for (const dir of dirs) {
  const helper = path.join(root, dir, 'spawn-helper');
  try {
    if ((fs.statSync(helper).mode & 0o111) !== 0o111) {
      fs.chmodSync(helper, 0o755);
      fixed += 1;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
if (fixed) console.log(`[fix-node-pty] restored execute permission on ${fixed} spawn-helper file(s)`);
