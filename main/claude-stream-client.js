'use strict';

const { EventEmitter } = require('events');
const childProcess = require('child_process');
const { spawn, execFile } = childProcess;
const { randomUUID, createHash } = require('crypto');
const { TextDecoder } = require('util');
const { NATIVE_CONFIRMATION_MS } = require('../core/native-confirmation-policy');
const LT = require('../core/latency-trace'); // HUB_LATENCY_TRACE=1 才打点

// Wire contract: anthropics/claude-agent-sdk-python, _internal/query.py.
// This is the CLI's bidirectional SDK transport, never a terminal/key writer.
const PROTOCOL_FLAGS = new Set(['-p', '--print', '--input-format', '--output-format',
  '--permission-prompt-tool', '--replay-user-messages', '--include-partial-messages',
  '--forward-subagent-text', '--include-hook-events']);
// 子 Agent 正文与 Hook 起止事件（2026-11-30 CLI 2.1.322 实测：子 Agent 的 assistant 帧带 parent_tool_use_id；
// Hook 是 system hook_started / hook_response）。旧版 CLI 不认识会直接报 unknown option 起不来，
// 所以只加 --help 里列出的那几个；探测结果按可执行文件缓存，本进程内只问一次（约 0.8 秒）。
const OPTIONAL_FLAGS = Object.freeze(['--forward-subagent-text', '--include-hook-events', '--thinking-display']);
// 带取值的可选参数。--thinking-display summarized（2026-12-02 卡片流式观感）：非交互（stream-json）模式下 CLI 不替我们要思考摘要，
// 新模型的思考块是空的（实测 haiku/sonnet 只有 signature，卡片「思考中」看不到任何内容）；显式要摘要后思考逐字流出（thinking_delta）。
// 会话自己的启动参数里写了 --thinking-display 时以它为准。
const OPTIONAL_FLAG_VALUES = Object.freeze({ '--thinking-display': 'summarized' });
const HIDDEN_FLAGS = Object.freeze(['--thinking-display']);
// 探测失败（超时、无输出）记 5 分钟：这段时间内的新会话直接不加可选参数，不用每次都多等 15 秒；过期后再问。
const FAILED_PROBE_TTL_MS = 5 * 60 * 1000;
const flagSupport = new Map();   // 可执行文件 → { promise, expiresAt }
function supportedOptionalFlags(executable, env, runner = execFile, now = Date.now()) {
  const cached = flagSupport.get(executable);
  if (cached && cached.expiresAt <= now) flagSupport.delete(executable);
  if (!flagSupport.has(executable)) {
    const entry = { expiresAt: Infinity, promise: null };
    const failed = () => { entry.expiresAt = now + FAILED_PROBE_TTL_MS; };
    flagSupport.set(executable, entry);
    const help = new Promise(resolve => {
      try {
        // 探测进程不需要输入：立刻关掉 stdin，读 stdin 的假 CLI（单测夹具）才不会一直挂到超时。
        const child = runner(executable, ['--help'], { windowsHide: true, timeout: 15000, env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout = '') => {
          const help = String(stdout || '');
          // 探测失败：这一次不加可选参数保证能起来，失败结果只记 5 分钟。
          if (error && !help) failed();
          resolve(OPTIONAL_FLAGS.filter(flag => !HIDDEN_FLAGS.includes(flag) && new RegExp('(^|\\s)' + flag + '(\\s|$)', 'm').test(help)));
        });
        try { child?.stdin?.end(); } catch {}
      } catch { failed(); resolve([]); }
    });
    // --thinking-display 不在 --help 里（隐藏参数）：给它一个不合法的取值，认得它的 CLI 会报「Allowed choices are summarized…」，
    // 不认得的只会照常打印帮助。与 --help 探测并行，不多等。
    const hidden = new Promise(resolve => {
      try {
        const child = runner(executable, ['--thinking-display', 'hub-probe', '--help'], { windowsHide: true, timeout: 15000, env, maxBuffer: 4 * 1024 * 1024 },
          (error, stdout = '', stderr = '') => {
            const out = String(stdout || '') + String(stderr || '');
            // 认得它的 CLI 本来就会报错退出；只有超时被杀或一个字都没输出才算探测失败，5 分钟后重试（不永久记成不支持）。
            if (error && (error.killed || !out)) failed();
            resolve(/--thinking-display\b[\s\S]{0,200}?\bsummarized\b/.test(out) ? ['--thinking-display'] : []);
          });
        try { child?.stdin?.end(); } catch {}
      } catch { failed(); resolve([]); }
    });
    entry.promise = Promise.all([help, hidden]).then(([listed, extra]) => OPTIONAL_FLAGS.filter(flag => listed.includes(flag) || extra.includes(flag)));
  }
  return flagSupport.get(executable).promise;
}

function streamArgs(launchArgs = [], optionalFlags = OPTIONAL_FLAGS) {
  if (!Array.isArray(launchArgs) || launchArgs.some(arg => typeof arg !== 'string')) {
    throw new TypeError('Claude launchArgs must be an array of strings');
  }
  for (const arg of launchArgs) {
    if (PROTOCOL_FLAGS.has(arg.split('=')[0])) {
      throw new Error('Claude protocol flag is owned by the transport: ' + arg.split('=')[0]);
    }
  }
  return ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--replay-user-messages', '--include-partial-messages',
    ...optionalFlags.filter(flag => OPTIONAL_FLAGS.includes(flag))
      .filter(flag => !(flag in OPTIONAL_FLAG_VALUES) || !launchArgs.some(arg => arg.split('=')[0] === flag))
      .flatMap(flag => flag in OPTIONAL_FLAG_VALUES ? [flag, OPTIONAL_FLAG_VALUES[flag]] : [flag]),
    '--permission-prompt-tool', 'stdio', ...launchArgs];
}

function protocolError(message, code = 'CLAUDE_PROTOCOL_ERROR') {
  const error = new Error(message);
  error.code = code;
  return error;
}

// 结束引擎连同它拉起的进程（MCP 服务、hook、后台命令）。只结束 claude 根进程时，经 cmd 拉起的 node 等孙进程
// 会留下来继续跑（2026-12-01 实测 3 次里 2 次残留 node.exe + conhost.exe；Codex 独审 P1）。
// Windows 用 taskkill /T /F 从根进程往下整棵结束。根进程在 taskkill 做完之前不另行结束：
// 根还活着，它的 PID 就不会被复用，taskkill 拿到的一定是这棵树（不拿裸 PID 去碰别的进程）。
// taskkill 失败、超时或做完后根仍在，才用进程句柄（proc.kill）结束根。返回 taskkill 结束的 Promise（不会 reject）。
const TREE_KILL_TIMEOUT_MS = 5000;
function killRoot(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill(); } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function destroyOutputPipes(proc) {
  try { proc.stdout?.destroy?.(); } catch {}
  try { proc.stderr?.destroy?.(); } catch {}
}

function killTree(proc, override) {
  if (typeof override === 'function') return Promise.resolve().then(() => override(proc)).catch(() => killRoot(proc));
  if (process.platform !== 'win32' || !Number.isInteger(proc.pid) || proc.pid <= 0) { killRoot(proc); return Promise.resolve(); }
  return new Promise(resolve => {
    let settled = false;
    let timer;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killRoot(proc);
      resolve();
    };
    try {
      const taskkill = childProcess.spawn('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      taskkill.once('exit', finish);
      taskkill.once('error', finish);
      timer = setTimeout(() => {
        try { taskkill.kill(); } catch {}
        finish();
      }, TREE_KILL_TIMEOUT_MS);
    } catch { finish(); }
  });
}

class ClaudeStreamClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.proc = null;
    this.closed = false;
    this.failure = null;
    this.ready = null;
    this.pending = new Map();
    this.requests = new Map();
    this.answeredRequests = new Map();
    this.expired = new Set();
    this.decoder = new TextDecoder('utf-8', { fatal: true });
    this.buffer = '';
    this.stderrTail = '';
    this.writeQueue = Promise.resolve();
  }

  start() {
    if (!this.ready) this.ready = this._start();
    return this.ready;
  }

  async _start() {
    if (this.closed) throw protocolError('Claude transport is closed', 'CLAUDE_CLOSED');
    // An explicit environment is complete. Re-merging process.env here would
    // restore credentials/callbacks deliberately removed by an isolated caller.
    const env = { ...(this.options.env || process.env) };
    // Nested interactive-session guards must not bind a child to its parent.
    delete env.CLAUDECODE;
    // Hub 的 UserPromptSubmit 钩子见到本标记且与本会话 id 相同就直接退出（不起 Python）：结构化会话的回合以协议为准，
    // 钩子的唯一用处已由 engine-prompt 事件进程内替代。只认同一会话 id，子进程里另起的 Hub 会话不受影响。
    if (env.CLAUDE_HUB_SESSION_ID) env.CLAUDE_HUB_NATIVE_PROMPT = env.CLAUDE_HUB_SESSION_ID;
    const executable = this.options.executable || (process.platform === 'win32' ? 'claude.exe' : 'claude');
    // 测试夹具（commandArgs 非空）是 node 脚本，不能拿 --help 去问；它们按全部可选参数启动。
    if (LT.enabled) LT.trace('cli-start-begin', { cwd: this.options.cwd });
    const optionalFlags = this.options.optionalFlags
      || (this.options.commandArgs?.length ? OPTIONAL_FLAGS : await supportedOptionalFlags(executable, env));
    if (this.closed) throw protocolError('Claude transport is closed', 'CLAUDE_CLOSED');
    this.optionalFlags = optionalFlags;
    const args = [...(this.options.commandArgs || []), ...streamArgs(this.options.launchArgs, optionalFlags)];
    if (LT.enabled) LT.trace('cli-spawn', { cwd: this.options.cwd });
    this.proc = spawn(executable, args, { cwd: this.options.cwd, env,
      windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.on('error', error => this.fail(protocolError('Claude process: ' + error.message, 'CLAUDE_PROCESS_ERROR')));
    this.proc.stdin.on('error', error => this.fail(protocolError('Claude stdin: ' + error.message, 'CLAUDE_WRITE_ERROR')));
    this.proc.stdout.on('error', error => this.fail(protocolError('Claude stdout: ' + error.message)));
    this.proc.stderr.on('error', error => this.fail(protocolError('Claude stderr: ' + error.message)));
    this.proc.stderr.on('data', chunk => {
      const message = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + message).slice(-8192);
      this.emit('diagnostic', { type: 'stderr', message });
    });
    this.proc.stdout.on('data', chunk => {
      try { this.consume(this.decoder.decode(chunk, { stream: true })); }
      catch (error) { this.fail(protocolError('Invalid Claude stream: ' + error.message)); }
    });
    this.proc.stdout.on('end', () => {
      try {
        this.inputEnded = true;
        this.consume(this.decoder.decode());
      } catch (error) { this.fail(protocolError('Invalid Claude stream ending: ' + error.message)); }
    });
    this.proc.on('exit', () => {
      // A root that exits after a failed close can still have inherited pipes held open.
      if (this.closed && !this.closePromise) destroyOutputPipes(this.proc);
    });
    this.proc.on('close', (code, signal) => {
      this.processExit = { code, signal };
      this.finishProcessExit();
    });
    try {
      const info = await this.control({ subtype: 'initialize' }, this.options.initializeTimeoutMs || 60000);
      if (this.failure) throw this.failure;
      this.initialization = info;
      if (LT.enabled) LT.trace('cli-initialized', { cpid: this.proc?.pid });
      this.emit('ready', info);
      return info;
    } catch (error) {
      this.fail(error);
      await this.close();
      throw error;
    }
  }

  consume(text) {
    if (this.failure || this.closed) return;
    this.buffer += text;
    if (this.consumeContinuation) return;
    const deadline = performance.now() + 8;
    const limit = this.options.maxFrameBytes || 16 * 1024 * 1024;
    let end;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      if (Buffer.byteLength(line, 'utf8') > limit) throw new Error('JSONL frame exceeds configured limit');
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (!message || Array.isArray(message) || typeof message.type !== 'string') {
        throw new Error('JSONL frame has no message type');
      }
      if (LT.enabled) LT.trace('cli-out', { cpid: this.proc?.pid, type: message.type, sub: message.subtype || message.event?.type || '',
        delta: message.event?.delta?.type || '', hook: message.hook_event || '', hookId: message.hook_id || '' });
      this.receive(message);
      if (this.failure || this.closed) return;
      if (performance.now() >= deadline && this.buffer.includes('\n')) {
        this.proc?.stdout?.pause();
        this.consumeContinuation = setImmediate(() => {
          this.consumeContinuation = null;
          try { this.consume(''); }
          catch (error) { this.fail(protocolError('Invalid Claude stream: ' + error.message)); }
          this.finishProcessExit();
        });
        return;
      }
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > limit) throw new Error('JSONL frame exceeds configured limit');
    if (this.inputEnded) {
      if (this.buffer.trim()) throw new Error('truncated JSONL frame');
      if (!this.closed) this.fail(protocolError('Claude stdout ended', 'CLAUDE_DISCONNECTED'));
    } else this.proc?.stdout?.resume();
  }

  finishProcessExit() {
    // 'close' can follow EOF before a yielded parser drains complete frames.
    // Publish those receipts before reporting the process exit to the session.
    if (!this.processExit || this.consumeContinuation) return;
    const { code, signal } = this.processExit;
    this.processExit = null;
    const expected = this.closed;
    if (!expected) this.fail(protocolError(`Claude exited (${code ?? signal})`, 'CLAUDE_PROCESS_EXIT'));
    this.emit('exit', { code, signal, expected });
  }

  receive(message) {
    if (message.type === 'control_response') {
      const response = message.response;
      if (!response || typeof response.request_id !== 'string'
          || !['success', 'error'].includes(response.subtype)) throw new Error('Malformed control response');
      const pending = this.pending.get(response.request_id);
      if (!pending) {
        this.emit('diagnostic', { type: this.expired.has(response.request_id) ? 'late-response' : 'unmatched-response',
          requestId: response.request_id });
        return;
      }
      this.pending.delete(response.request_id);
      clearTimeout(pending.timer);
      if (response.subtype === 'error') {
        const error = protocolError(String(response.error || 'Claude rejected control request'), 'CLAUDE_CONTROL_REJECTED');
        pending.reject(error); pending.confirmReject?.(error);
      } else {
        pending.resolve(response.response || {}); pending.confirmResolve?.(response.response || {});
      }
      return;
    }
    if (message.type === 'control_request') {
      if (typeof message.request_id !== 'string' || !message.request || typeof message.request.subtype !== 'string') {
        throw new Error('Malformed server control request');
      }
      const signature = createHash('sha256').update(JSON.stringify(message.request)).digest('hex');
      const answered = this.answeredRequests.get(message.request_id);
      if (answered) {
        if (answered !== signature) throw new Error('Control request ID reused with different content');
        this.emit('diagnostic', { type: 'answered-request-repeated', requestId: message.request_id });
        return;
      }
      const previous = this.requests.get(message.request_id);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(message)) throw new Error('Control request ID reused with different content');
        return;
      }
      this.requests.set(message.request_id, message);
      this.emit('request', message);
      return;
    }
    if (message.type === 'control_cancel_request') {
      this.requests.delete(message.request_id);
      this.emit('request-cancelled', message.request_id);
      return;
    }
    this.emit('message', message);
  }

  write(message) {
    // JSON encoding preserves newlines/Unicode as one protocol message. No shell.
    let line;
    try { if (typeof message !== 'function') line = JSON.stringify(message) + '\n'; }
    catch (error) { return Promise.reject(error); }
    const send = () => new Promise((resolve, reject) => {
      if (this.failure || this.closed || !this.proc || this.proc.stdin.destroyed) {
        reject(this.failure || protocolError('Claude transport is not writable', 'CLAUDE_CLOSED'));
        return;
      }
      if (typeof message === 'function') {
        try { line = JSON.stringify(message()) + '\n'; }
        catch (error) { reject(error); return; }
      }
      const userFrame = LT.enabled && line.startsWith('{"type":"user"');
      if (userFrame) LT.trace('cli-stdin-write', { cpid: this.proc?.pid });
      this.proc.stdin.write(line, 'utf8', error => {
        if (userFrame) LT.trace('cli-stdin-flushed', { cpid: this.proc?.pid });
        if (error) {
          this.fail(protocolError('Claude write failed: ' + error.message, 'CLAUDE_WRITE_ERROR'));
          reject(this.failure);
        } else resolve();
      });
    });
    const result = this.writeQueue.then(send);
    // Only recover the queue cursor; the caller still receives the rejection.
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  control(request, timeoutMs = this.options.controlTimeoutMs || NATIVE_CONFIRMATION_MS, options = {}) {
    const id = randomUUID();
    let confirmResolve, confirmReject;
    const confirmation = new Promise((resolve, reject) => { confirmResolve = resolve; confirmReject = reject; });
    confirmation.catch(() => undefined); // Callers may only need the bounded response.
    const response = new Promise((resolve, reject) => {
      const pending = { resolve, reject, confirmResolve, confirmReject, sent: false };
      const timer = setTimeout(() => {
        const error = protocolError('Claude control timeout: ' + request.subtype
          + (pending.sent ? '；设置或操作结果待核对' : '；请求尚未写入，已取消'), 'CLAUDE_CONTROL_TIMEOUT');
        error.uncertain = pending.sent;
        error.notSent = !pending.sent;
        // Sent mutations retain their exact request ID until a reply or a real
        // disconnect. The session can reconcile that late reply without replay.
        if (!pending.sent || !options.reconcileLate) {
          this.pending.delete(id);
          this.expired.add(id);
          if (this.expired.size > 256) this.expired.delete(this.expired.values().next().value);
          confirmReject(error);
        }
        reject(error);
      }, timeoutMs);
      pending.timer = timer;
      this.pending.set(id, pending);
      this.write(() => {
        if (this.pending.get(id) !== pending) {
          const error = protocolError('Claude control expired before write', 'CLAUDE_CONTROL_CANCELLED');
          error.notSent = true;
          throw error;
        }
        pending.sent = true;
        return { type: 'control_request', request_id: id, request };
      }).catch(error => {
        const pending = this.pending.get(id);
        if (pending) { this.pending.delete(id); clearTimeout(timer); reject(error); confirmReject(error); }
      });
    });
    response.confirmation = confirmation;
    return response;
  }

  async respond(requestId, response, errorMessage = null, beforeWrite) {
    if (!this.requests.has(requestId)) throw protocolError('Claude request is no longer pending', 'CLAUDE_STALE_REQUEST');
    this.answeredRequests.set(requestId, createHash('sha256').update(JSON.stringify(this.requests.get(requestId).request)).digest('hex'));
    // Remove before awaiting write: two clicks cannot answer the same request.
    this.requests.delete(requestId);
    await this.write(() => ({ type: 'control_response', response: errorMessage
      ? { subtype: 'error', request_id: requestId, error: String(errorMessage) }
      : { subtype: 'success', request_id: requestId, response:beforeWrite ? beforeWrite(response) : response } }));
  }

  fail(error) {
    if (this.failure || this.closed) return;
    this.failure = error;
    clearImmediate(this.consumeContinuation); this.consumeContinuation=null;
    this.proc?.stdout?.resume();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); pending.confirmReject?.(error); }
    this.pending.clear();
    this.requests.clear();
    this.answeredRequests.clear();
    this.emit('disconnect', error);
    this.finishProcessExit();
  }

  // graceMs：关输入后先等引擎自行退出多久再结束，由调用方按会话是否在干活决定（见 ClaudeNativeSession.closeGraceMs）。
  // force：窗口关闭等场景立即升级强杀；关闭进行中再收到 force 也会立刻升级（Hub 退出兜底，60fd5273）。
  async close(options = {}) {
    const force = Boolean(options && options.force);
    const graceMs = options && options.graceMs;
    if (this.closePromise) {
      if (force) this._escalateClose?.();
      return this.closePromise;
    }
    this.closed = true;
    clearImmediate(this.consumeContinuation); this.consumeContinuation=null;
    this.finishProcessExit();
    this.proc?.stdout?.resume();
    const error = protocolError('Claude transport closed', 'CLAUDE_CLOSED');
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); pending.confirmReject?.(error); }
    this.pending.clear();
    this.requests.clear();
    this.answeredRequests.clear();
    const proc = this.proc;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const promise = new Promise((resolve, reject) => {
      // 放写权（resolve）的条件：根进程已退出，且（发起过整树结束时）整树结束已做完——孙进程收完才交给下一个写入方。
      // 根在宽限内自行退出（引擎正常收尾，自己收子进程）时不发起整树结束，treeDone 保持 true。
      let timer = null, finalTimer = null, confirmTimer = null, escalated = false, settled = false, rootExited = false, treeDone = true;
      const cleanup = () => {
        clearTimeout(timer); clearTimeout(finalTimer); clearTimeout(confirmTimer);
        proc.off?.('exit', onExit);
        proc.off?.('close', onExit);
        this._escalateClose = null;
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        // 子进程已退出，断掉可能仍被后代继承的管道，避免拖住关闭流程。
        destroyOutputPipes(proc);
        resolve();
      };
      const trySettle = () => { if (rootExited && treeDone) finish(); };
      // exit 是子进程本身结束；close 还要等孙进程（MCP 服务）放开继承的管道句柄，可能更晚。任一到达即确认根已退出。
      const onExit = () => { rootExited = true; trySettle(); };
      const onFail = err => {
        if (settled) return;
        settled = true;
        cleanup();
        if (this.closePromise === promise) this.closePromise = null;
        reject(err);
      };
      const escalate = () => {
        if (settled) return;
        if (escalated) {
          if (treeDone && typeof this.options.killTree !== 'function') killRoot(proc);
          return;
        }
        escalated = true;
        clearTimeout(timer);
        try {
          // Only the exact child owned by this client (and on Windows its child tree). Never search other processes.
          // Windows can report "already gone" before Node has delivered exit/close.
          // The bounded exit/close event, not kill's boolean, confirms the child exit.
          if (proc.exitCode !== null || proc.signalCode !== null) { rootExited = true; trySettle(); return; }
          treeDone = false;
          killTree(proc, this.options.killTree).then(() => { treeDone = true; trySettle(); });
          // 结束后等退出的上限：整树结束最多 5 秒（忙机上 taskkill 可超 3 秒，2026-12-01 真机），再留 3 秒等根退出。
          // 到点时根已退出就放行（不因 taskkill 迟迟不回挂住 Hub 退出），根仍在才报超时。单测可显式放宽。
          finalTimer = setTimeout(() => {
            const exited = () => proc.exitCode !== null || proc.signalCode !== null || rootExited || !isPidAlive(proc.pid);
            const timeout = () => onFail(protocolError('Claude child did not exit after termination', 'CLAUDE_CLOSE_TIMEOUT'));
            if (exited()) { finish(); return; }
            // An injected killTree owns termination in transport tests: judge immediately.
            if (typeof this.options.killTree === 'function') { timeout(); return; }
            // 补杀根进程后留 250ms 确认窗口：Windows TerminateProcess 异步收尾，同一 tick 查几乎必然仍存活（m7 复审 P2）。
            killRoot(proc);
            confirmTimer = setTimeout(() => { if (exited()) finish(); else timeout(); }, 250);
          }, this.options.exitConfirmTimeoutMs || TREE_KILL_TIMEOUT_MS + 3000);
        } catch (err) { onFail(err); }
      };
      this._escalateClose = escalate;
      proc.once('exit', onExit);
      proc.once('close', onExit);
      try { proc.stdin?.end?.(); } catch {}
      // 关输入后等引擎自行退出的宽限：空闲会话默认 0，立刻结束（2026-12-01 实测：自行退出要 1.3–12 秒，
      // 旧默认 3 秒几乎每次等满再结束；直接结束整棵进程树不到 1 秒）。还在干活的会话由调用方传 graceMs（3 秒），
      // 给被打断的回合写完记录（Codex 独审 P1）。显式传 closeTimeoutMs 的调用方（单测夹具）照旧。
      if (force) escalate();
      else timer = setTimeout(escalate, Number.isFinite(graceMs) ? graceMs
        : Number.isFinite(this.options.closeTimeoutMs) ? this.options.closeTimeoutMs : 0);
    });
    this.closePromise = promise;
    return promise;
  }
}

module.exports = { ClaudeStreamClient, streamArgs, protocolError, OPTIONAL_FLAGS, supportedOptionalFlags,
  _resetFlagSupport: () => flagSupport.clear() };
