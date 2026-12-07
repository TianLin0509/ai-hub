'use strict';
// 问一下 · Claude 结构化会话（兼容必修 CL05 / J3）：结构化下没有终端，不能在 TUI 里敲 /btw 读浮层。
// 改为后台起一个隐藏的一次性分叉：`claude -p --resume <id> --fork-session --no-session-persistence`，
// 从同一份原生历史分叉作答，分叉出来的会话不落盘（主会话 jsonl 不多一行），只给只读工具，
// 和主线程的回合互不阻塞。账号目录、专用出口跟随会话：CLAUDE_CONFIG_DIR 指向会话的账号目录；
// 出口在启动前就注入进程环境（与主会话同一套 applyNetworkEnv）：专用出口的私有 CA（NODE_EXTRA_CA_CERTS）
// 只在进程启动时读，不能只靠 settings.json。专用出口配置缺失时不问，绝不退到公共代理。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: spawnDefault, execFile } = require('node:child_process');

const SIDE_RULES = '【旁支提问】这是用户在主线程工作期间插入的旁支提问。这段问答结束后即丢弃，不会写回主线程。'
  + '依据已有对话作答，确有必要时才只读查看文件；不要修改文件，不要运行有副作用的命令，不要启动子 Agent，'
  + '也不要把这条问题当作主线程的新任务继续执行。不要写任何记忆。';
// 只读工具：分叉进程只能看，不能改
const SIDE_TOOLS = ['Read', 'Grep', 'Glob'];
// 问一下只问进展、原因这类短问题，用最浅思考档（与 Codex 版一致）
const SIDE_EFFORT = 'low';
const MAX_ANSWER = 20000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 分叉进程不能带 Hub 会话身份：否则它的 hook 会以主会话的名义上报，把卡片绑到分叉进程上
const STRIP_ENV = /^(?:CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_HUB_SESSION_ID|CLAUDE_HUB_PORT|CLAUDE_HUB_TOKEN)$/;

function sideModel(session) {
  const current = session.currentModel && typeof session.currentModel === 'object' ? session.currentModel.id : null;
  const model = typeof session.model === 'string' ? session.model : session.model?.id;
  return String(model || current || '').trim() || null;
}

function buildClaudeSideArgs({ session }) {
  const id = String(session.ccSessionId || '');
  if (!UUID.test(id)) throw new Error('这条 Claude 会话还没有原生会话 ID，暂时不能问一下');
  const args = ['-p', '--resume', id, '--fork-session', '--no-session-persistence', '--output-format', 'json',
    '--tools', SIDE_TOOLS.join(','), '--effort', SIDE_EFFORT];
  const model = sideModel(session);
  if (model) args.push('--model', model);
  return args;
}

function sideEnv(session, baseEnv = process.env, { config } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) if (!STRIP_ENV.test(key)) env[key] = value;
  const home = session.claudeConfigDir || session.claudeRuntimeHome;
  if (home) env.CLAUDE_CONFIG_DIR = home;
  let cfg = config;
  if (session.claudeProfile) {
    try {
      cfg = cfg || require('./hub-config').getConfig();
      require('./claude-subscription-profiles').applyNetworkEnv(env, cfg, baseEnv, session.claudeProfile);
    } catch (error) {
      throw Object.assign(new Error('无法确认这个账号的网络出口，问一下已停止：' + error.message), { code: 'BTW_EGRESS' });
    }
  }
  // 上面都没给出代理时补上 Hub「设置 → HTTP 代理」（会话也按它走；见 core/system-proxy-fallback.js fillHubProxy）。
  if (cfg) require('./system-proxy-fallback').fillHubProxy(env, cfg.proxy);
  env.NO_COLOR = '1';
  return env;
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else { try { child.kill('SIGKILL'); } catch {} }
}

function friendlyError(text) {
  const s = String(text || '').trim();
  if (/No conversation found/i.test(s)) return '找不到这条会话的原生记录，暂时不能问一下';
  if (/not logged in|\/login|Invalid API key|authentication/i.test(s)) return 'Claude 账号未登录或登录已失效，请先在终端里登录';
  if (/rate limit|usage limit|quota/i.test(s)) return 'Claude 额度已用完，稍后再问';
  return '问一下失败：' + (s.split(/\r?\n/).filter(Boolean).slice(-1)[0] || '未知原因').slice(0, 300);
}

async function askClaudeSide({ session, question, env: baseEnv = process.env, config, spawn = spawnDefault, now = Date.now,
  timeoutMs = 300000, command = process.platform === 'win32' ? 'claude.exe' : 'claude' }) {
  const q = String(question || '').trim();
  if (!q) throw new Error('请先填写问题');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(q)) throw new Error('问题含有终端控制字符');
  const args = buildClaudeSideArgs({ session });
  const env = sideEnv(session, baseEnv, { config });
  const cwd = session.cwd && fs.existsSync(session.cwd) ? session.cwd : os.homedir();
  const started = now();
  const result = await new Promise(resolve => {
    let child; let done = false; let stdout = ''; let stderr = '';
    const finish = value => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { killTree(child); finish({ timeout: true }); }, timeoutMs);
    timer.unref?.();
    try { child = spawn(command, args, { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { finish({ spawnError: error.message }); return; }
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
    child.on('error', error => finish({ spawnError: error.message }));
    child.on('close', code => finish({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(SIDE_RULES + '\n\n' + q, 'utf8');
  });
  if (result.timeout) throw Object.assign(new Error(`问一下等待超过 ${Math.round(timeoutMs / 60000)} 分钟，已停止这次旁支提问`), { code: 'BTW_TIMEOUT' });
  if (result.spawnError) throw new Error('无法启动 Claude：' + result.spawnError);
  let parsed = null;
  try { parsed = JSON.parse(String(result.stdout || '').trim()); } catch {}
  const answer = parsed && typeof parsed.result === 'string' ? parsed.result.trim() : '';
  if (!answer || parsed?.is_error) throw new Error(friendlyError(answer || result.stderr || result.stdout));
  const truncated = answer.length > MAX_ANSWER;
  return { answer: truncated ? answer.slice(0, MAX_ANSWER) : answer, truncated,
    wall_s: Math.round((now() - started) / 100) / 10, usage: parsed.usage || null };
}

module.exports = { askClaudeSide, buildClaudeSideArgs, sideEnv, SIDE_TOOLS, SIDE_RULES };
