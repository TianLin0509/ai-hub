#!/usr/bin/env node
'use strict';
// macOS 源码 App：克隆 Electron.app，独立名称与应用标识，点开运行本仓库。
// 不改 Electron 本体；不接触完整版 AI Group.app。--dest <目录> 可更改输出位置。
// --no-register 跳过系统 LaunchServices 注册，供仓库内检查使用。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PACKAGE = require('../package.json');
const APP_NAME = PACKAGE.build.productName;
const BUNDLE_ID = PACKAGE.build.appId;
const LAYOUT_VERSION = 1;
const REPO = path.resolve(__dirname, '..');
const SOURCE_APP = path.join(REPO, 'node_modules', 'electron', 'dist', 'Electron.app');
const ICON = path.join(REPO, 'build', 'icon.icns');
const MARKER_FILE = 'ai-hub-community-source.json';
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

const shQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
const plistSet = (plist, key, value) => execFileSync('/usr/bin/plutil', ['-replace', key, '-string', value, plist]);

function electronVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(REPO, 'node_modules', 'electron', 'package.json'), 'utf8')).version; }
  catch { return null; }
}

function iconHash() {
  try { return require('crypto').createHash('sha256').update(fs.readFileSync(ICON)).digest('hex').slice(0, 16); }
  catch { return null; }
}

function wantedMarker() {
  return { layout: LAYOUT_VERSION, repo: REPO, electron: electronVersion(), app: APP_NAME, bundleId: BUNDLE_ID, icon: iconHash() };
}

function currentMarker(appPath) {
  try { return JSON.parse(fs.readFileSync(path.join(appPath, 'Contents', 'Resources', MARKER_FILE), 'utf8')); }
  catch { return null; }
}

function isUpToDate(appPath) {
  const have = currentMarker(appPath), want = wantedMarker();
  return !!have && ['layout', 'repo', 'electron', 'app', 'bundleId', 'icon'].every(key => have[key] === want[key]);
}

// 入口脚本：用副本自己的 Electron 打开源码目录。exec 保持同一个进程号，
// 程序坞仍把它认作 AI Hub（进程的可执行文件在本 .app 内）。
function launcherScript() {
  return [
    '#!/bin/sh',
    `# ${APP_NAME}：用本副本里的 Electron 运行源码目录（与 start.command 等价，由 scripts/brand-mac-app.js 生成）。`,
    `REPO=${shQuote(REPO)}`,
    'if [ ! -f "$REPO/main-bootstrap.js" ]; then',
    `  /usr/bin/osascript -e 'display alert "${APP_NAME} 找不到源码目录" message "仓库不在原来的位置了。请在仓库里重新运行：node scripts/brand-mac-app.js"' >/dev/null 2>&1`,
    '  exit 1',
    'fi',
    '# 窗口标题与顶栏显示 App 名字（main.js、renderer/mac-shortcut-labels.js 读取）。',
    `export AI_HUB_APP_NAME=${shQuote(APP_NAME)}`,
    'unset ELECTRON_RUN_AS_NODE',
    'cd "$REPO" || exit 1',
    'exec "$(dirname "$0")/Electron" "$REPO" "$@"',
    '',
  ].join('\n');
}

function build(dest, { register = true } = {}) {
  if (process.platform !== 'darwin') throw new Error('只在 macOS 上生成 .app');
  if (!fs.existsSync(path.join(SOURCE_APP, 'Contents', 'MacOS', 'Electron'))) {
    throw new Error('没找到 Electron 运行时，请先运行 ./install.sh');
  }
  const existing = currentMarker(dest);
  if (fs.existsSync(dest) && (!existing || existing.bundleId !== BUNDLE_ID || existing.repo !== REPO)) {
    throw new Error('目标已存在且不是本仓库生成的源码 App，请选择其他 --dest 目录');
  }
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = path.join(parent, `.${APP_NAME}.building-${process.pid}.app`);
  fs.rmSync(tmp, { recursive: true, force: true });
  // APFS 克隆：不额外占空间；非 APFS 时 cp -c 会退回普通复制。
  try { execFileSync('/bin/cp', ['-cR', SOURCE_APP, tmp]); }
  catch { fs.rmSync(tmp, { recursive: true, force: true }); execFileSync('/bin/cp', ['-R', SOURCE_APP, tmp]); }

  const contents = path.join(tmp, 'Contents');
  const launcher = path.join(contents, 'MacOS', APP_NAME);
  fs.writeFileSync(launcher, launcherScript(), { mode: 0o755 });
  fs.copyFileSync(ICON, path.join(contents, 'Resources', 'AIHub.icns'));
  const plist = path.join(contents, 'Info.plist');
  plistSet(plist, 'CFBundleName', APP_NAME);
  plistSet(plist, 'CFBundleDisplayName', APP_NAME);
  plistSet(plist, 'CFBundleIdentifier', BUNDLE_ID);
  plistSet(plist, 'CFBundleExecutable', APP_NAME);
  plistSet(plist, 'CFBundleIconFile', 'AIHub.icns');
  plistSet(plist, 'LSApplicationCategoryType', 'public.app-category.developer-tools');
  plistSet(plist, 'NSMicrophoneUsageDescription', `${APP_NAME} 的语音输入需要使用麦克风。`);
  fs.writeFileSync(path.join(contents, 'Resources', MARKER_FILE),
    JSON.stringify({ ...wantedMarker(), builtAt: new Date().toISOString() }, null, 2));
  // 改了 Info.plist、加了入口脚本，原签名失效：整体重新做本地临时签名（与原件同为 adhoc）。
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', tmp], { stdio: 'pipe' });
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', tmp], { stdio: 'pipe' });

  // 换上新副本：旧的先挪开再删，正在运行的旧副本不受影响（进程持有的是旧文件）。
  if (fs.existsSync(dest)) {
    const old = path.join(parent, `.${APP_NAME}.old-${process.pid}.app`);
    fs.renameSync(dest, old);
    fs.renameSync(tmp, dest);
    fs.rmSync(old, { recursive: true, force: true });
  } else {
    fs.renameSync(tmp, dest);
  }
  // 让访达、程序坞、聚焦立即认出新名字和图标。
  if (register) try { execFileSync(LSREGISTER, ['-f', dest], { stdio: 'ignore' }); } catch {}
  return dest;
}

function main(argv = process.argv.slice(2)) {
  const force = argv.includes('--force');
  const destIndex = argv.indexOf('--dest');
  if (destIndex >= 0 && (!argv[destIndex + 1] || argv[destIndex + 1].startsWith('--'))) throw new Error('--dest 需要目标目录');
  const dir = destIndex >= 0 ? path.resolve(argv[destIndex + 1]) : path.join(os.homedir(), 'Applications');
  const dest = path.join(dir, `${APP_NAME}.app`);
  if (!force && isUpToDate(dest)) { console.log(`${APP_NAME}.app 已是最新：${dest}`); return dest; }
  build(dest, { register: !argv.includes('--no-register') });
  console.log(`已生成 ${APP_NAME}.app：${dest}`);
  return dest;
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(`生成 ${APP_NAME}.app 失败：${error.message}`); process.exitCode = 1; }
}

module.exports = { APP_NAME, BUNDLE_ID, launcherScript, wantedMarker, isUpToDate, build, main };
