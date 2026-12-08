'use strict';
// macOS 移植的单元测试（AI Hub v1.3.2）。与 Windows 专属用例（unit-community-onboarding.test.js）
// 对称：POSIX shell 与登录终端脚本、CLI 探测、进程枚举、路径识别与粘贴板。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const macOnly = { skip: process.platform === 'win32' && 'POSIX behaviour' };

function environment(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'community-macos-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env: { PATH: '', HOME: root } };
}
function executable(file, body = '#!/bin/sh\n') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

test('agent PTY shell skips rc files; user terminal is a login shell', macOnly, () => {
  const { resolvePtyShell } = require('../core/platform-shell');
  assert.deepEqual(resolvePtyShell({ agent: true, env: {} }), { file: '/bin/zsh', args: ['-f'] });
  assert.deepEqual(resolvePtyShell({ agent: false, env: { SHELL: '/bin/bash' } }), { file: '/bin/bash', args: ['-l'] });
});

test('Terminal login script unsets API keys and never embeds their values', () => {
  const { buildTerminalScript, quotePosixLiteral } = require('../core/platform-shell');
  assert.equal(quotePosixLiteral("it's"), `'it'\\''s'`);
  const script = buildTerminalScript('/opt/homebrew/bin/codex', ['login'], {
    PATH: '/usr/bin:/bin', CODEX_HOME: '/Users/me/codex', OPENAI_API_KEY: 'sk-secret-value', SOME_TOKEN: 'tok-secret',
  }, '完成后返回');
  assert.match(script, /^#!\/bin\/zsh/);
  assert.match(script, /unset .*OPENAI_API_KEY/);
  assert.match(script, /'\/opt\/homebrew\/bin\/codex' 'login'/);
  assert.doesNotMatch(script, /sk-secret-value|tok-secret/);
});

test('Claude CLI is resolved from ~/.local/bin outside PATH on macOS', macOnly, t => {
  const { root, env } = environment(t);
  const { resolveClaudeExe } = require('../core/account-adapters');
  const native = executable(path.join(root, '.local/bin/claude'));
  assert.equal(resolveClaudeExe(env), native);
});

test('Codex resolution on macOS: standalone binary used as-is, missing CLI gives install hint', macOnly, t => {
  const { root, env } = environment(t);
  const { resolveWindowsCodex } = require('../main/codex-windows-command');
  assert.throws(() => resolveWindowsCodex(env, { platform: 'darwin' }), /未找到 Codex CLI/);
  const native = executable(path.join(root, 'bin/codex'));
  const resolved = resolveWindowsCodex({ ...env, PATH: path.dirname(native) }, { platform: 'darwin' });
  assert.equal(resolved.command, native);
  assert.deepEqual(resolved.args, []);
});

test('ps output parses into inspector rows with POSIX process names', () => {
  const { parseStatLines, mergeCommandLines, parseCpuTime } = require('../core/posix-process-list');
  assert.equal(parseCpuTime('1:02.50'), 62_500);
  assert.equal(parseCpuTime('1-02:03:04.00'), ((24 + 2) * 60 + 3) * 60_000 + 4000);
  const rows = parseStatLines([
    '  101     1  2048   0:01.20 Tue Sep 29 22:01:05 2026     /Applications/AI Hub.app/Contents/MacOS/AI Hub',
    '  202   101   512   0:00.00 Tue Sep  8 09:00:00 2026     /bin/zsh',
    'garbage line',
  ].join('\n'));
  const merged = mergeCommandLines(rows, '  101 /Applications/AI Hub.app/Contents/MacOS/AI Hub\n  202 /bin/zsh -f\n');
  assert.equal(merged.length, 2);
  assert.equal(merged[0].name, 'AI Hub');
  assert.equal(merged[0].ws, 2048 * 1024);
  assert.equal(merged[1].ppid, 101);
  assert.equal(merged[1].cmd, '/bin/zsh -f');
  assert.ok(merged[1].startedAt > 0);
});

test('POSIX absolute paths that exist on disk become clickable candidates', macOnly, t => {
  const { root } = environment(t);
  const file = path.join(root, 'proj', 'docs', 'plan.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  const { collectPathCandidates, classifyLocalPathHref } = require('../renderer/path-candidates');
  const paths = text => collectPathCandidates(text, root).map(c => c.openPath);
  assert.deepEqual(paths(`已写入 ${file}，请查看`), [file]);
  assert.deepEqual(paths('see https://example.com/a/b.md here'), ['https://example.com/a/b.md']);
  assert.deepEqual(classifyLocalPathHref('/Users/me/a.md'), { displayPath: '/Users/me/a.md', openPath: '/Users/me/a.md' });
});

test('Finder-copied files paste as full paths, shell-quoted in terminals', () => {
  const { clipboardFilePathsFromMacPasteboard, formatTerminalFilePaths } = require('../renderer/terminal-input-controller');
  const plist = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<array>\n\t<string>/Users/me/AI HUB/报告 one.md</string>\n\t<string>/Users/me/a&amp;b/it\'s dir</string>\n</array>\n</plist>\n';
  const board = formats => ({ read: type => formats[type] || '', readBuffer: () => Buffer.alloc(0) });
  const paths = ['/Users/me/AI HUB/报告 one.md', "/Users/me/a&b/it's dir"];
  assert.deepEqual(clipboardFilePathsFromMacPasteboard(board({ NSFilenamesPboardType: plist }), 'darwin'), paths);
  assert.deepEqual(clipboardFilePathsFromMacPasteboard(board({ 'public.file-url': 'file:///Users/me/AI%20HUB/x.md' }), 'darwin'), ['/Users/me/AI HUB/x.md']);
  assert.deepEqual(clipboardFilePathsFromMacPasteboard(board({ NSFilenamesPboardType: plist }), 'win32'), []);
  assert.equal(formatTerminalFilePaths(['/tmp/plain.md', ...paths]), `/tmp/plain.md '/Users/me/AI HUB/报告 one.md' '/Users/me/a&b/it'\\''s dir'`);
});

test('group chat rules give macOS a forward-slash artifacts folder', () => {
  const { buildSystemPromptText } = require('../core/group-chat-orchestrator');
  const text = buildSystemPromptText('Claude 1', 'general', { workspace: '/Users/me/Workspaces/inbox-1/' });
  if (process.platform === 'win32') return;
  assert.match(text, /写入 \/Users\/me\/Workspaces\/inbox-1\/artifacts\/\{msgId\}-\{name\}\.html/);
  assert.doesNotMatch(text, /\\artifacts/);
});
