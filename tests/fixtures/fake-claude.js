'use strict';
// Minimal stand-in for the Claude Code CLI used by tests/e2e-community-cdp.js on macOS
// (tests/fixtures/fake-claude.ps1 is the Windows twin).
//
// It behaves like the real CLI towards the Hub: it runs inside the Hub's PTY,
// reads prompts from its terminal, writes a transcript JSONL, and fires the
// hooks registered in ~/.claude/settings.json by executing the configured
// command strings through /bin/sh, as Claude Code does on macOS. It never
// talks to a model.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
let sid = null;
for (let i = 0; i < args.length - 1; i++) {
  if (args[i] === '--session-id' || args[i] === '--resume') sid = args[i + 1];
}
if (!sid) sid = crypto.randomUUID();

const home = process.env.HOME;
const settingsPath = path.join(home, '.claude', 'settings.json');
const cwd = process.cwd();
const projectDir = path.join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
fs.mkdirSync(projectDir, { recursive: true });
const transcript = path.join(projectDir, sid + '.jsonl');
const trace = path.join(home, 'fake-claude-trace.log');

const writeTrace = text => fs.appendFileSync(trace, text + '\n', 'utf8');
const addEntry = entry => fs.appendFileSync(transcript, JSON.stringify(entry) + '\n', 'utf8');

function invokeHook(eventName, payload) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const groups = settings.hooks && settings.hooks[eventName];
  if (!groups) { writeTrace('no hook for ' + eventName); return; }
  for (const group of groups) {
    for (const hook of group.hooks || []) {
      const result = spawnSync('/bin/sh', ['-c', hook.command], { input: JSON.stringify(payload), env: process.env, timeout: 15000 });
      writeTrace(`${eventName} exit=${result.status} via=sh`);
    }
  }
}

const base = { session_id: sid, transcript_path: transcript, cwd };
invokeHook('SessionStart', { ...base, hook_event_name: 'SessionStart', source: 'startup' });
// Same footer text the real CLI shows once its prompt is ready.
process.stdout.write('Fake Claude ready  ? for shortcuts\r\n> ');

const rl = readline.createInterface({ input: process.stdin, terminal: false });
let queue = Promise.resolve();
function finish() {
  invokeHook('SessionEnd', { ...base, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
  process.exit(0);
}
rl.on('line', line => {
  queue = queue.then(async () => {
    const prompt = line.replace(/\x1b?\[20[01]~/g, '').trim();
    if (!prompt) { process.stdout.write('> '); return; }
    if (prompt === '/exit') { finish(); return; }
    writeTrace('prompt: ' + prompt);
    const userId = crypto.randomUUID();
    addEntry({ type: 'user', uuid: userId, sessionId: sid, timestamp: new Date().toISOString(), cwd, message: { role: 'user', content: prompt } });
    invokeHook('UserPromptSubmit', { ...base, hook_event_name: 'UserPromptSubmit', prompt });
    await new Promise(resolve => setTimeout(resolve, 300));
    const reply = 'FAKE-REPLY: ' + prompt;
    process.stdout.write(reply + '\r\n');
    addEntry({ type: 'assistant', uuid: crypto.randomUUID(), parentUuid: userId, sessionId: sid, timestamp: new Date().toISOString(), cwd,
      message: { id: 'msg_' + crypto.randomUUID().replace(/-/g, ''), type: 'message', role: 'assistant', model: 'fake-model', stop_reason: 'end_turn',
        content: [{ type: 'text', text: reply }], usage: { input_tokens: 1, output_tokens: 1 } } });
    invokeHook('Stop', { ...base, hook_event_name: 'Stop', last_assistant_message: reply });
    process.stdout.write('> ');
  });
});
rl.on('close', () => { queue.then(finish); });
