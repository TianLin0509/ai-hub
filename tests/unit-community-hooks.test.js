'use strict';
// The PowerShell hook relay forwards the CLI's hook payload byte for byte, and
// the Hub extracts the fields it needs. Runs without Python or Node on PATH.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { normalizeHookPayload } = require('../core/hook-payload');

const RELAY = path.join(__dirname, '..', 'scripts', 'session-hub-hook.ps1');
const SYSTEM_PATH = [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
  path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0')].join(';');

function capture() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.end('{}'); });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.address().port })));
}

function relay(event, stdin, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', RELAY, event],
      { env, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`relay exit ${code}: ${stderr}`))));
    child.stdin.end(stdin);
  });
}

test('relay forwards raw payloads and the Hub extracts the hook fields', { skip: process.platform !== 'win32' }, async () => {
  const hub = await capture();
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const env = { ...process.env, [pathKey]: SYSTEM_PATH, CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(hub.port) };
  try {
    const payload = { session_id: 'cc-1', prompt: '你好，继续 😀', transcript_path: 'C:\\t\\a.jsonl', cwd: 'C:\\work' };
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    await relay('prompt', raw, env);
    assert.equal(hub.received.length, 1);
    const [request] = hub.received;
    assert.equal(request.url, '/api/hook-raw/prompt');
    assert.ok(request.body.equals(raw), 'payload bytes are unchanged');
    const body = normalizeHookPayload('prompt', request.body, { sessionId: request.headers['x-hub-session'], token: request.headers['x-hub-token'] });
    assert.deepEqual(body, { sessionId: 'hub-1', token: 'tok', claudeSessionId: 'cc-1', cwd: 'C:\\work',
      transcriptPath: 'C:\\t\\a.jsonl', prompt: '你好，继续 😀', backgroundTasks: [], sessionCrons: [] });
  } finally { hub.server.close(); }
});

test('large tool output is truncated like the original hook', () => {
  const body = normalizeHookPayload('tool-complete', JSON.stringify({ tool_name: 'Read', tool_response: '中'.repeat(5000) }), { sessionId: 's', token: 't' });
  assert.ok(Buffer.byteLength(body.toolResult, 'utf8') <= 6000);
  assert.ok(body.toolResult.endsWith('…'));
  assert.equal(normalizeHookPayload('tool-use', '{}', { sessionId: 's' }), null);
});

// macOS: the same protocol through /bin/sh + /usr/bin/curl (scripts/session-hub-hook.sh).
const SH_RELAY = path.join(__dirname, '..', 'scripts', 'session-hub-hook.sh');
function shRelay(event, stdin, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [SH_RELAY, event], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`relay exit ${code}: ${stderr}`))));
    child.stdin.end(stdin);
  });
}

test('sh relay forwards raw payloads byte for byte, bypasses proxies and ignores non-Hub sessions', { skip: process.platform === 'win32' }, async () => {
  const hub = await capture();
  // No Python or Node on PATH; a dead proxy must not swallow the local POST.
  const base = { PATH: '/usr/bin:/bin', HOME: process.env.HOME, HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9' };
  const env = { ...base, CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(hub.port) };
  try {
    const payload = { session_id: 'cc-1', prompt: '你好，继续 😀 "quoted" $HOME `x`', transcript_path: '/t/a.jsonl', cwd: '/work dir' };
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    await shRelay('prompt', raw, env);
    assert.equal(hub.received.length, 1);
    const [request] = hub.received;
    assert.equal(request.url, '/api/hook-raw/prompt');
    assert.ok(request.body.equals(raw), 'payload bytes are unchanged');
    const body = normalizeHookPayload('prompt', request.body, { sessionId: request.headers['x-hub-session'], token: request.headers['x-hub-token'] });
    assert.deepEqual(body, { sessionId: 'hub-1', token: 'tok', claudeSessionId: 'cc-1', cwd: '/work dir',
      transcriptPath: '/t/a.jsonl', prompt: payload.prompt, backgroundTasks: [], sessionCrons: [] });

    // The user's own CLI sessions (no Hub session id) and tool-use events send nothing.
    await shRelay('stop', raw, base);
    await shRelay('tool-use', raw, env);
    assert.equal(hub.received.length, 1);
  } finally { hub.server.close(); }
  // A Hub that is not running is not an error for the CLI.
  await shRelay('stop', Buffer.from('{}'), { ...base, CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_PORT: String(hub.port) });
});

test('sh relay member-guard posts to /api/member-guard and denies only on decision=deny', { skip: process.platform === 'win32' }, async () => {
  const received = [];
  let mode = 'allow';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ url: req.url, body: Buffer.concat(chunks) });
      res.setHeader('Content-Type', 'application/json');
      res.end(mode === 'deny' ? '{"decision":"deny","reason":"只读成员不能写文件"}' : '{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME, CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_TOKEN: 'tok', CLAUDE_HUB_PORT: String(server.address().port) };
  const payload = Buffer.from(JSON.stringify({ tool_name: 'Bash', cwd: '/tmp/work', tool_input: { command: 'git push origin main' } }));
  const run = () => new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', [SH_RELAY, 'member-guard'], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stderr }));
    child.stdin.end(payload);
  });
  try {
    // 放行：Hub 返回 {} → exit 0，且 POST 到 /api/member-guard、字段按协议提取。
    const allowed = await run();
    assert.equal(allowed.code, 0);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/api/member-guard');
    assert.deepEqual(JSON.parse(received[0].body.toString('utf8')), {
      sessionId: 'hub-1', token: 'tok', toolName: 'Bash', cwd: '/tmp/work', toolInput: { command: 'git push origin main' },
    });
    // 拦截：Hub 返回 decision=deny → exit 2，原因落到 stderr。
    mode = 'deny';
    const denied = await run();
    assert.equal(denied.code, 2);
    assert.match(denied.stderr, /只读成员不能写文件/);
  } finally { server.close(); }
});
