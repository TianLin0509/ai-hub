'use strict';
// macOS 移植的端口层单元测试（AI Hub v1.3.2）：打包安全、Mac 专属行为与热切换门。
// 只测当前 v1.3.2 真实存在的模块与符号，避免引用已删文件。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const macOnly = { skip: process.platform !== 'darwin' };

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mac-port-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Windows default models and efforts stay intact', () => {
  const { DEFAULT_MODEL_BY_KIND } = require('../core/model-options');
  assert.equal(DEFAULT_MODEL_BY_KIND.claude, 'claude-opus-5[1m]');
  assert.equal(DEFAULT_MODEL_BY_KIND.codex, 'gpt-6-astra');
  const { defaultEffortFor } = require('../core/session-creation-defaults');
  assert.equal(defaultEffortFor('claude'), 'high');
  assert.equal(defaultEffortFor('codex'), 'high');
});

test('zsh takeover recognises the host prompt and ignores percentages', () => {
  const { detectHostShellTakeover: detect } = require('../core/host-shell-detector');
  assert.equal(detect('me@host:~/dir$ '), true);
  assert.equal(detect('CLI exited\nme@host:~$ '), true);
  assert.equal(detect('Progress\n45% complete'), false);
});

test('sh ask-gate refuses configured question tools and permits other tools without HTTP', macOnly, () => {
  const file = path.resolve(__dirname, '../scripts/session-hub-hook.sh');
  const run = (body, extra = {}) => spawnSync('/bin/sh', [file, 'ask-gate'], {
    input: body, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', CLAUDE_HUB_SESSION_ID: 'fixture',
      AI_HUB_NO_CHOICE: '1', AI_HUB_NO_CHOICE_REASON: 'continue autonomously', ...extra },
  });
  const denied = run('{"tool_name":"AskUserQuestion"}');
  assert.equal(denied.status, 2);
  assert.equal(denied.stderr, 'continue autonomously');
  assert.equal(run('{"tool_name":"Read"}').status, 0);
  assert.equal(run('not JSON').status, 0);
  assert.equal(run('{"tool_name":"AskUserQuestion"}', { AI_HUB_NO_CHOICE: '0' }).status, 0);
});

test('source App branding uses package identity and generates a valid shell launcher', macOnly, t => {
  const root = fixture(t), app = require('../scripts/brand-mac-app'), pkg = require('../package.json');
  assert.equal(app.APP_NAME, 'AI Hub');
  assert.equal(app.BUNDLE_ID, pkg.build.appId);
  assert.notEqual(app.BUNDLE_ID, 'com.ai-group-chat-hub');
  const script = path.join(root, 'launch');
  fs.writeFileSync(script, app.launcherScript());
  assert.equal(spawnSync('/bin/sh', ['-n', script]).status, 0);
  assert.ok(app.launcherScript().includes('unset ELECTRON_RUN_AS_NODE'));
  const dest = path.join(root, 'AI Hub.app');
  fs.mkdirSync(dest);
  assert.throws(() => app.build(dest, { register: false }), /目标已存在/);
  assert.equal(fs.existsSync(dest), true);
});

test('Mac Chrome profiles use Cookies and detect a held SingletonLock', macOnly, t => {
  const root = fixture(t), profile = path.join(root, 'Default');
  fs.mkdirSync(profile);
  const { cookieDb, profileHeld } = require('../core/chrome-profile-files');
  fs.writeFileSync(path.join(profile, 'Cookies'), 'fixture');
  assert.equal(cookieDb(profile), path.join(profile, 'Cookies'));
  assert.equal(profileHeld(root), false);
  fs.symlinkSync('fixture-host-' + process.pid, path.join(root, 'SingletonLock'));
  assert.equal(profileHeld(root), true);
});

test('Mac background test windows stay transparent, click-through and unfocused', async () => {
  const sandbox = require('../core/e2e-desktop-sandbox'), calls = [];
  sandbox.prepareBackgroundChromium({ whenReady: () => Promise.resolve(), setActivationPolicy: p => calls.push(p),
    commandLine: { appendSwitch() {} } }, { platform: 'darwin' });
  await Promise.resolve();
  assert.ok(calls.includes('accessory'));
  const win = { setOpacity: v => calls.push(['opacity', v]), setIgnoreMouseEvents: v => calls.push(['ignore', v]),
    setHasShadow() {}, setBounds() {}, getSize: () => [800, 600], getBounds: () => ({}),
    showInactive() {}, setSkipTaskbar() {}, setFocusable() {}, webContents: {} };
  sandbox.keepWindowInBackground(win, { platform: 'darwin' });
  win.setOpacity(1);
  win.focus();
  assert.deepEqual(calls.filter(Array.isArray), [['opacity', 0], ['ignore', true]]);
});

test('default Mac proxy prefers the terminal environment variables', () => {
  const { defaultMacProxy } = require('../core/platform-shell');
  assert.equal(defaultMacProxy({ HTTPS_PROXY: 'http://proxy:1', ALL_PROXY: 'socks5://x:2' }), 'http://proxy:1');
  assert.equal(defaultMacProxy({}, { run: () => ({ status: 1, stdout: '' }) }), '');
});

test('packaged builds keep scripts/ and never read package.json build at runtime', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  // 打包版脚本走 extraResources → resources/scripts（main.js 优先 resourcesPath），
  // 缺失时打包版启动即崩。
  assert.ok(pkg.build.extraResources.some(entry => entry.from === 'scripts' && entry.to === 'scripts'));
  assert.ok(pkg.build.mac && pkg.build.mac.icon === 'build/icon.icns');
  // 打包时 build 字段会被删掉，运行时代码不能直接读 build.productName（可选链 ?. 安全）。
  for (const file of ['main.js', 'main-bootstrap.js', 'renderer/mac-shortcut-labels.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /package\.json'\)\.build\.productName/);
  }
});

test('v1.3.2 member-guard blocks POSIX writes to Hub data dir and zsh -c wrappers on macOS', { skip: process.platform !== 'darwin' }, async () => {
  const { classify, memberDirsFromTask } = require('../core/member-guard-rules');
  const ctx = {
    cwd: '/Users/alice/work/proj',
    env: { HOME: '/Users/alice', TMPDIR: '/tmp' },
    hubDataDir: ['/Users/alice/.ai-hub-community'],
    workRoots: ['/Users/alice/work'],
    tempRoots: ['/tmp'],
  };
  const direct = await classify({ toolName: 'Write', toolInput: { file_path: '/Users/alice/.ai-hub-community/config.json' } }, ctx);
  assert.ok(direct && direct.category === 'data');
  const wrapped = await classify({ toolName: 'Bash', toolInput: { command: 'zsh -c "echo hi > ~/.ai-hub-community/teams/x.json"' } }, ctx);
  assert.ok(wrapped && wrapped.category === 'data');
  const dirs = memberDirsFromTask('任务输出到 /Users/alice/work/proj/m3-mac/out.md', 'm3', ['/Users/alice/work']);
  assert.deepEqual(dirs, ['/users/alice/work/proj/m3-mac']);
});

test('v1.3.2 session-share redacts POSIX home paths on macOS', () => {
  const { redact } = require('../core/session-share');
  const out = redact('Failed reading /Users/alice/secret/project/file.js');
  assert.ok(!out.includes('/Users/alice/'), `expected /Users/alice/ to be redacted, got: ${out}`);
});

test('v1.3.2 app-update refuses Windows staging/helper launch on macOS', { skip: process.platform !== 'darwin' }, async () => {
  const apply = require('../core/app-update/apply');
  assert.throws(() => apply.launchHelper({ helperPath: '/tmp/x.ps1' }), /macOS|Windows|支持/i);
  const { classifyFile } = require('../core/app-update/local-import');
  const res = await classifyFile('/tmp/AIHub-Setup-1.3.2.exe', { size: 1024, mtimeMs: Date.now() }, {
    accept: [{ asset: { file: 'AIHub-Setup-1.3.2.exe', bytes: 1024, sha256: 'deadbeef' }, kind: 'installer' }],
    version: '1.3.2',
    platform: 'darwin',
  });
  assert.deepEqual(res, { hint: 'foreign' });
});
