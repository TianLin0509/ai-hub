'use strict';
// Antigravity 终端会话的启动（2026-12-02 第二轮任务 B，问题清单 #7①③）。
//
// 以前：先起 PowerShell，再把 700 字左右的 `& 'agy.exe' '--…'` 整行敲进去。PSReadLine 逐字回显、历史预测
// 一慢就 20–90 秒，Hub 等 60 秒认不出输入框就报超时（生产 95 个 agy 会话里 4 个、5 次）。
// 现在：node-pty 直接起 agy.exe，参数、环境变量（含专线出口代理）、工作目录与原来敲进 PowerShell 的那一行一致，
// 少了一层 shell，也就没有逐字回显。
//
// 另一类：终端 0 字符黑屏（生产 1 个会话 2 次，ConPTY 偶发起不来）。启动后 20 秒一个字节都没有：先结束旧进程树并确认退出，
// 再重开一次；重开后 30 秒仍一个字节都没有就判失败，卡片显示原因和「重连」按钮。只要有过输出（哪怕只是 ConPTY 控制序列），
// 进程就是活的、只是慢（满载、agy 先过代理联网；真实回归里有首字节 21.8 秒仍正常的），绝不杀，状态行落「启动较慢」。
// 注意：Windows node-pty 在收到首字节前 kill() 只会排队（_deferNoArgs），pid 也要等连上才有，
// 所以结束进程不走 kill()，走 stopPtyProcess：直接关 agent + 按真实 PID 结束进程树并确认（复审 #182 P0/P1-2）。
//
// 启动进度（「绝不没有响应」）：spawn → 已有输出、等输入框 →（重开）→ 就绪；超过 90 秒仍没认出输入框，
// 落到「启动较慢」，提示去看后台终端，不杀进程（认不出输入框也可能是新版界面，杀了更糟）。
const { EventEmitter } = require('events');
const path = require('path');

const ZERO_OUTPUT_MS = 20000;
const RETRY_ZERO_OUTPUT_MS = 30000;
const SLOW_MS = 90000;
const READY_CHECK_MS = 250;
const BUFFER_CAP = 256 * 1024;
const STOP_TIMEOUT_MS = 5000;
// cmd.exe 会解释的字符一律不接（拒绝而非转义），这时调用方退回 PowerShell 老路径；分隔符类字符加引号。
const CMD_UNSAFE = /["%^&|<>\r\n]/;
const CMD_QUOTE = /[\s,;=()!]/;

// 剥掉末尾没收完整的转义序列（OSC / CSI / 单个 ESC）：跨数据块截断时，半截的「ESC]0;D:\…」去掉 ESC 后会被当成字（复审 #182 第 4 条）。
function stripTrailingPartialEscape(raw) {
  return String(raw || '').replace(/\x1b\][^\x07\x1b]*$/, '').replace(/\x1b\[[0-?]*[ -/]*$/, '').replace(/\x1b$/, '');
}
function visibleText(raw) {
  const text = require('./group-chat-cli-ready-detector').terminalText(stripTrailingPartialEscape(raw));
  return !!text.replace(/[\s\x00-\x1f\x7f]/g, '');
}

function cmdExe(env = process.env) {
  return env.ComSpec || env.COMSPEC || path.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'cmd.exe');
}

// 把「可执行文件 + 参数」换成 node-pty 能直接起的形式。返回 null 表示这个命令不能直接起（调用方走老路径）。
// .exe：原样；.cmd/.bat（测试用的假 agy、个别安装方式）：经 cmd /d /s /c，命令行按字符串交给 node-pty，
// 以免 node-pty 再给里面的引号加一层转义；cmd.exe 用绝对路径（node-pty 查 PATH 会漏最后一项）。
function directSpawnSpec(command, args, platform = process.platform, env = process.env) {
  const file = String(command || '').trim();
  if (!file || !Array.isArray(args)) return null;
  const list = args.map(value => String(value));
  if (platform === 'win32' && /\.ps1$/i.test(file)) return null;
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    if ([file, ...list].some(value => CMD_UNSAFE.test(value))) return null;
    const quoted = list.map(value => (value === '' || CMD_QUOTE.test(value) ? `"${value}"` : value));
    return { file: cmdExe(env), args: `/d /s /c ""${file}" ${quoted.join(' ')}"`, via: 'cmd' };
  }
  return { file, args: list, via: 'exe' };
}

// node-pty 句柄里真实的进程号：WindowsTerminal.pid 要等 ready_datapipe 才更新，agent.innerPid 在连上那一刻就有。
function innerPid(inner) {
  const pid = Number(inner?._agent?.innerPid) || Number(inner?.pid) || 0;
  return pid > 0 ? pid : 0;
}

// 结束一个子终端并确认退出（有上限）。返回 true = 确认已退出（或进程从没建出来）。
// 首字节前 node-pty 的 kill() 只排队不执行，这里直接关 agent；有真实 PID 再按进程树结束（agy 会拉起 language_server）。
async function stopPtyProcess(inner, { killTree = (pid, o) => require('./channel/process-tree').killTree(pid, o), timeoutMs = STOP_TIMEOUT_MS } = {}) {
  const pid = innerPid(inner);
  try {
    if (inner && inner._isReady === false && inner._agent) {
      try { inner._close?.(); } catch {}
      try { inner._agent.kill(); } catch {}
      try { inner._agent._conoutSocketWorker?.dispose?.(); } catch {}
    } else inner?.kill?.();
  } catch { /* 已经退出 */ }
  // 没有 PID：ConPTY 还没连上，agent.kill() 已撤掉待建的进程，不会再建出来。
  if (!pid) return true;
  try { return !!(await killTree(pid, { timeoutMs })); } catch { return false; }
}

// 和 node-pty 的 IPty 同样用法（pid / write / resize / kill / onData / onExit），session-manager 不用区分。
// 进程号随重开变化：pid 总是当前这个子进程的；拿到真实 PID 时回调 onPidReady（登记归属、拍进程树）。
class AgyLaunchPty extends EventEmitter {
  constructor(options) {
    super();
    this._spawnFn = options.spawn;
    this._beforeSpawn = options.beforeSpawn;
    this._cols = Number(options.cols) || 120;
    this._rows = Number(options.rows) || 30;
    this._zeroOutputMs = options.zeroOutputMs ?? ZERO_OUTPUT_MS;
    this._retryZeroOutputMs = options.retryZeroOutputMs ?? RETRY_ZERO_OUTPUT_MS;
    this._slowMs = options.slowMs ?? SLOW_MS;
    this._maxRespawns = options.maxRespawns ?? 1;
    this._readyCheck = typeof options.readyCheck === 'function' ? options.readyCheck : null;
    this._onSpawn = typeof options.onSpawn === 'function' ? options.onSpawn : () => {};
    this._onPidReady = typeof options.onPidReady === 'function' ? options.onPidReady : () => {};
    this._onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    this._stopInner = typeof options.stopInner === 'function' ? options.stopInner : inner => stopPtyProcess(inner);
    this._now = options.now || Date.now;
    this._setTimeout = options.setTimeout || setTimeout;
    this._clearTimeout = options.clearTimeout || clearTimeout;
    this._dataListeners = new Set();
    this._exitListeners = new Set();
    this._inner = null;
    this._innerSubs = [];
    this._attempt = 0;
    this._bytes = 0;
    this._killed = false;
    this._exited = false;
    this._stopping = false;
    this._failure = null;
    this._zeroTimer = null;
    this._slowTimer = null;
    this._readyTimer = null;
    this._buffer = '';
    this._lastOutputAt = 0;
    this.hubAgyDirect = options.direct !== false;
    this.launchStartedAt = this._now();
    this.launchState = 'starting';
    if (this._beforeSpawn) void this._startChecked();
    else this._startFirstInner();
  }

  get pid() { return this._inner ? (innerPid(this._inner) || this._inner.pid) : undefined; }
  get process() { return this._inner ? this._inner.process : undefined; }
  get cols() { return this._cols; }
  get rows() { return this._rows; }
  get hubLaunchInner() { return this._inner; }
  get hubBundledConpty() { return !!(this._inner && this._inner.hubBundledConpty); }
  get _agent() { return this._inner ? this._inner._agent : undefined; }
  get launchAttempt() { return this._attempt; }

  write(data) {
    if (!this._inner || this._stopping) return;
    this._inner.write(data);
    // 用户（或 Hub 代发）已经往里打字：启动进度到此为止，别让「启动中」盖住之后的真实状态（审查建议）。
    // 只认看得见的字：终端对 ConPTY 查询的自动应答（ESC[?…c、焦点 ESC[I）不算打字。
    if ((this.launchState === 'starting' || this.launchState === 'slow') && visibleText(String(data || ''))) this._markReady();
  }
  resize(cols, rows) {
    this._cols = cols; this._rows = rows;
    if (this._inner && !this._stopping) this._inner.resize(cols, rows);
  }
  pause() { this._inner?.pause?.(); }
  resume() { this._inner?.resume?.(); }
  clear() { this._inner?.clear?.(); }
  kill(signal) {
    if (this._killed) return;
    this._killed = true;
    this._stopTimers();
    const inner = this._inner;
    if (this._exited) return;
    if (!inner) { this._emitExit({ exitCode: undefined }); return; }
    // 首字节前（或正在重开）node-pty 的 kill() 只排队、永不出退出事件：自己结束并确认后补发退出，卡片能关掉（复审 #182 P0）。
    if (this._stopping || inner._isReady === false) {
      Promise.resolve(this._stopInner(inner)).catch(() => false).then(() => this._emitExit({ exitCode: undefined }));
      return;
    }
    inner.kill(signal);
  }
  onData(listener) {
    this._dataListeners.add(listener);
    return { dispose: () => this._dataListeners.delete(listener) };
  }
  onExit(listener) {
    this._exitListeners.add(listener);
    return { dispose: () => this._exitListeners.delete(listener) };
  }

  _progress(state, step) {
    this.launchState = state;
    try {
      this._onProgress({ state, step: step || '', attempt: this._attempt, startedAt: this.launchStartedAt, at: this._now() });
    } catch { /* 进度只是显示 */ }
  }

  _startFirstInner() {
    this._spawnInner();
    this._slowTimer = this._setTimeout(() => this._markSlow('超过 90 秒仍没认出输入框'), this._slowMs);
  }

  async _startChecked() {
    try {
      await this._beforeSpawn();
    } catch (error) {
      if (!this._killed && !this._exited) this._finish(error.message, 'exit-check-failed');
      return;
    }
    if (this._killed || this._exited) return;
    try {
      if (this._attempt) {
        this._stopping = false;
        this._spawnInner();
      } else this._startFirstInner();
    } catch (error) {
      this._finish('Antigravity 终端启动失败：' + error.message, 'spawn-failed');
    }
  }

  _spawnInner() {
    this._attempt += 1;
    this._bytes = 0;
    this._visible = false;
    this._probe = '';
    const attempt = this._attempt;
    const inner = this._spawnFn({ cols: this._cols, rows: this._rows, attempt });
    this._inner = inner;
    this._onSpawn(inner, attempt);
    let pidNotified = false;
    const notifyPid = () => {
      if (pidNotified || inner !== this._inner || !innerPid(inner)) return;
      pidNotified = true;
      try { this._onPidReady(inner, attempt); } catch { /* 登记失败不影响终端 */ }
    };
    // node-pty 在 ready_datapipe 时才有真实 PID（同步返回时是 0）；首个数据块再兜一次。
    const socket = inner._socket;
    const onReadyPipe = () => notifyPid();
    try { socket?.once?.('ready_datapipe', onReadyPipe); } catch {}
    this._innerSubs = [
      inner.onData(data => { notifyPid(); this._handleData(inner, data); }),
      inner.onExit(info => this._handleExit(inner, info)),
      { dispose: () => { try { socket?.removeListener?.('ready_datapipe', onReadyPipe); } catch {} } },
    ];
    notifyPid();
    this._progress('starting', attempt > 1 ? `已重开（第 ${attempt} 次），正在启动 Antigravity 程序` : '正在启动 Antigravity 程序');
    const wait = attempt > 1 ? this._retryZeroOutputMs : this._zeroOutputMs;
    if (wait > 0) this._zeroTimer = this._setTimeout(() => { this._zeroTimer = null; void this._zeroOutputCheck(inner, wait); }, wait);
  }

  _handleData(inner, data) {
    if (inner !== this._inner || this._stopping) return;
    const text = typeof data === 'string' ? data : String(data ?? '');
    if (text.length) {
      if (!this._visible) {
        this._probe = (this._probe + text).slice(-8192);
        if (visibleText(this._probe)) {
          this._visible = true; this._probe = '';
          if (this.launchState === 'starting') this._progress('starting', '程序已启动，正在等输入框出现');
        }
      }
      this._bytes += text.length;
      this._lastOutputAt = this._now();
      if (this.launchState === 'starting' || this.launchState === 'slow') {
        this._buffer = (this._buffer + text).slice(-BUFFER_CAP);
        this._scheduleReadyCheck();
      }
    }
    for (const listener of [...this._dataListeners]) listener(data);
  }

  _scheduleReadyCheck() {
    if (!this._readyCheck || this._readyTimer) return;
    this._readyTimer = this._setTimeout(() => {
      this._readyTimer = null;
      if (this.launchState !== 'starting' && this.launchState !== 'slow') return;
      let ready = false;
      try { ready = !!this._readyCheck(this._buffer, { lastOutputAt: this._lastOutputAt }); } catch { ready = false; }
      if (ready) this._markReady();
    }, READY_CHECK_MS);
  }

  _markReady() {
    this._buffer = '';
    for (const key of ['_slowTimer', '_zeroTimer']) {
      if (this[key]) { this._clearTimeout(this[key]); this[key] = null; }
    }
    this._progress('ready', '');
  }

  _markSlow(step) {
    this._slowTimer = null;
    if (this.launchState !== 'starting' || this._killed || this._exited) return;
    this._progress('slow', step);
  }

  async _zeroOutputCheck(inner, waitedMs) {
    if (inner !== this._inner || this._killed || this._exited || this._stopping) return;
    // 有过输出（哪怕只是控制序列）= 进程活着只是慢：不杀，落「启动较慢」（负责人 #161、复审 #182）。
    if (this._bytes > 0) {
      if (!this._visible) this._markSlow('启动较慢');
      return;
    }
    const waited = Math.round(waitedMs / 1000);
    // 先停读写与转发，再结束旧进程树并确认退出；确认不了就不拉第 2 个 agy（避免两个进程写同一会话）。
    this._stopping = true;
    for (const sub of this._innerSubs) { try { sub?.dispose?.(); } catch {} }
    this._innerSubs = [];
    const respawn = this._attempt <= this._maxRespawns;
    if (respawn) this._progress('starting', `终端 ${waited} 秒没有任何输出，正在结束并重开`);
    else {
      this._failure = { reason: 'zero-output',
        // 卡片念成「会话已断开（这句）· 重连后可继续」+「重连」按钮；原因最多显示 60 字。
        message: `Antigravity 终端启动后一直没有任何输出，已重开 ${this._attempt - 1} 次、共等 ${Math.round((this._now() - this.launchStartedAt) / 1000)} 秒` };
      this._progress('failed', this._failure.message);
    }
    let stopped = false;
    try { stopped = !!(await this._stopInner(inner)); } catch { stopped = false; }
    if (this._exited) return;
    if (this._killed || !respawn) { this._emitExit({ exitCode: undefined }); return; }
    if (!stopped) {
      this._finish(`Antigravity 终端 ${waited} 秒没有任何输出，旧进程结束不掉，未重开`);
      return;
    }
    this.emit('launch-respawn', { attempt: this._attempt, pid: innerPid(inner), waitedMs });
    if (this._beforeSpawn) {
      this._inner = null;
      this._progress('starting', '正在验证出口专线…');
      await this._startChecked();
      return;
    }
    this._stopping = false;
    try { this._spawnInner(); }
    catch (error) { this._finish(`Antigravity 终端 ${waited} 秒没有任何输出，重开时启动失败：${error.message}`); }
  }

  _finish(message, reason = 'zero-output') {
    this._failure = { reason, message };
    this._progress('failed', message);
    this._emitExit({ exitCode: undefined });
  }

  _handleExit(inner, info) {
    if (inner !== this._inner || this._stopping) return;
    this._emitExit(info);
  }

  _emitExit(info) {
    if (this._exited) return;
    this._exited = true;
    this._stopTimers();
    if (this.launchState === 'starting' || this.launchState === 'slow') this.launchState = 'exited';
    for (const sub of this._innerSubs) { try { sub?.dispose?.(); } catch {} }
    this._innerSubs = [];
    const exitInfo = { ...(info || {}), ...(this._failure ? { reason: this._failure.reason, message: this._failure.message } : {}) };
    for (const listener of [...this._exitListeners]) listener(exitInfo);
    this.emit('exit', exitInfo);
  }

  _stopTimers() {
    for (const key of ['_zeroTimer', '_slowTimer', '_readyTimer']) {
      if (this[key]) { this._clearTimeout(this[key]); this[key] = null; }
    }
  }
}

// 卡片状态行上的一句话（renderer 与单测共用）。ready / 没有进度时返回空。
function launchStatusText(progress, now = Date.now()) {
  if (!progress || typeof progress !== 'object') return '';
  const started = progress.startedAt != null && Number.isFinite(Number(progress.startedAt)) ? Number(progress.startedAt) : Number(now);
  const sec = Math.max(0, Math.round((Number(now) - started) / 1000));
  if (progress.state === 'starting') return `Antigravity 启动中 · ${progress.step || '正在启动'} · 已 ${sec} 秒`;
  if (progress.state === 'slow') return `Antigravity 启动较慢，已用 ${sec} 秒 · 可点「看后台」查看终端，或直接发消息试试`;
  // 失败到卡片断开之间（结束进程最多几秒）：说清在做什么，不闪「已就绪」（复审 #182 P1-3）。
  if (progress.state === 'failed') return 'Antigravity 启动失败，正在结束终端…';
  return '';
}

module.exports = { AgyLaunchPty, directSpawnSpec, launchStatusText, visibleText, stopPtyProcess, innerPid,
  ZERO_OUTPUT_MS, RETRY_ZERO_OUTPUT_MS, SLOW_MS };
