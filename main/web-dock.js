'use strict';
// AI 网页的「真浏览器停靠」（2026-11-27 试验台）。
// 做法：用系统默认浏览器（Chromium 系：Chrome、Edge 等；默认浏览器不是这一类时改用 Edge）以普通方式打开网站的应用窗口——
// 不带调试端口、不注入脚本，网页看到的就是一个普通浏览器，谷歌登录回到浏览器原生；再把这个窗口设成 Hub 窗口「拥有」的窗口，
// 对齐 Hub 主区留的格子，用窗口区域裁掉浏览器自己的标题栏和边框。窗口操作交给 tools/web-dock/WebDockHelper.cs
// （系统自带的 .NET Framework 编译器现场编译成小程序，不新增 npm 依赖）。
// 每个「浏览器 + 身份」一份专用资料目录，登录留在里面：同一份资料里谷歌登一次，各个网站都能用。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const SOURCE = path.join(__dirname, '..', 'tools', 'web-dock', 'WebDockHelper.cs');
// 认得的 Chromium 系浏览器：程序文件名 → [资料目录前缀, 显示名]
const CHROMIUM = Object.freeze({
  'chrome.exe': ['chrome', 'Chrome'], 'msedge.exe': ['edge', 'Edge'], 'brave.exe': ['brave', 'Brave'],
  'vivaldi.exe': ['vivaldi', 'Vivaldi'], 'chromium.exe': ['chromium', 'Chromium'],
});
const NAMES = Object.freeze(Object.fromEntries(Object.values(CHROMIUM)));

function isFile(p) { try { return !!p && fs.statSync(p).isFile(); } catch { return false; } }
function knownPath(key, env = process.env) {
  const pf = env.PROGRAMFILES || 'C:\\Program Files', pf86 = env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', local = env.LOCALAPPDATA || '';
  const list = key === 'edge'
    ? [path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'), path.join(pf, 'Microsoft/Edge/Application/msedge.exe')]
    : key === 'chrome'
      ? [path.join(pf, 'Google/Chrome/Application/chrome.exe'), path.join(pf86, 'Google/Chrome/Application/chrome.exe'), path.join(local, 'Google/Chrome/Application/chrome.exe')]
      : [];
  return list.find(isFile) || '';
}
function describeBrowser(exe) {
  const k = CHROMIUM[path.basename(String(exe || '')).toLowerCase()];
  return k && isFile(exe) ? { key: k[0], name: k[1], exe } : null;
}
function cscPath(env = process.env) {
  const win = env.WINDIR || env.SystemRoot || 'C:\\Windows';
  return [path.join(win, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), path.join(win, 'Microsoft.NET/Framework/v4.0.30319/csc.exe')].find(isFile) || '';
}
function hwndOf(win) {
  const b = win.getNativeWindowHandle();
  return b.length >= 8 ? b.readBigUInt64LE(0).toString() : String(b.readUInt32LE(0));
}

function createWebDock({ dataDir, getWindow, logger = console, env = process.env, getLaunchArgs = () => [], onClosed = () => {}, onTitle = () => {}, now = Date.now, spawnImpl = spawn }) {
  const root = path.join(dataDir, 'web-dock');
  const profileRoot = env.HUB_WEB_DOCK_PROFILE_ROOT ? path.resolve(env.HUB_WEB_DOCK_PROFILE_ROOT) : path.join(root, 'profiles');
  const logFile = path.join(root, 'dock-log.jsonl');
  const docks = new Map();       // 会话 id → { hwnd, pid, browser, profile, shown, popped, title }
  const browserPids = new Map(); // 资料目录 → 这份资料正在运行的浏览器主进程号
  const pending = new Map();
  const latestTitle = new Map(); // 会话 id → 窗口最新标题（巡查线程报的）
  // 比「停靠成功」回复先到、或登记还没换成新窗口时到的关闭事件：窗口句柄 → 到达时间（11-28 合入前审查：同一批输出里
  // 关闭事件会先于等着回复的代码执行）。停靠登记好后再核对一次。
  const closedEarly = new Map();
  // 助手意外退出时还挂在 Hub 上的浏览器窗口 { hwnd, pid }：没人再摆它们，助手马上重启后先关掉（登录在资料里，不受影响）。
  let orphans = [];
  let lastAutoRestart = 0;
  const launching = new Set();   // 正在打开、还没停靠的浏览器启动进程（Hub 关闭时结束掉）
  // Hub 发了关窗、还没确认消失的窗口：网页弹「离开此网站？」拦下关窗后助手又崩了，重启的助手按这里再关一次（11-28 第 2 轮审查）。
  // 关窗前助手会核对进程号和窗口类，窗口早没了就跳过；10 分钟后不再记。
  const closing = new Map();
  function remember(hwnd, pid) {
    if (!hwnd) return;
    const t = now();
    for (const [h, c] of closing) if (t - c.at > 600000) closing.delete(h);
    closing.set(hwnd, { hwnd, pid, at: t });
  }
  let helper = null, starting = null, rid = 0, chain = Promise.resolve(), browser = null, boundWin = null, current = null, disposed = false;

  // 排障日志：只记时间、动作、耗时、窗口尺寸，不记网页地址和内容。
  function log(event, detail = {}) {
    try {
      fs.mkdirSync(root, { recursive: true });
      try { if (fs.statSync(logFile).size > 2 * 1024 * 1024) fs.renameSync(logFile, logFile + '.old'); } catch {}
      fs.appendFileSync(logFile, JSON.stringify({ t: new Date(now()).toISOString(), event, ...detail }) + '\n', 'utf8');
    } catch {}
  }

  function run(file, args) {
    return new Promise((resolve, reject) => execFile(file, args, { windowsHide: true, timeout: 60000 },
      (e, stdout, stderr) => (e ? reject(Object.assign(e, { stdout, stderr })) : resolve({ stdout, stderr }))));
  }
  // 助手程序按源码内容取名：源码改了自动重编，没改直接用上次编好的。
  // 同一时刻只编一次（启动后的提前编译和用户第一次点开可能撞在一起，两次编译会写同一个临时文件）。
  let building = null;
  function helperExe() {
    if (!building) building = buildHelperExe().finally(() => { building = null; });
    return building;
  }
  async function buildHelperExe() {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(SOURCE)).digest('hex').slice(0, 12);
    const exe = path.join(root, 'bin', `WebDockHelper-${hash}.exe`);
    if (isFile(exe)) return exe;
    const csc = cscPath(env);
    if (!csc) throw new Error('这台电脑上没找到系统自带的 .NET 编译器（csc.exe），真浏览器停靠用不了');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    const tmp = `${exe}.${process.pid}.tmp.exe`;
    const t0 = now();
    try { await run(csc, ['-nologo', '-optimize+', '-target:exe', '-out:' + tmp, '-r:System.Web.Extensions.dll', '-r:System.Drawing.dll', SOURCE]); }
    catch (e) { throw new Error('停靠助手编译失败：' + String(e.stdout || e.message).replace(/\s+/g, ' ').slice(0, 300)); }
    try { fs.renameSync(tmp, exe); } catch (e) { if (!isFile(exe)) throw e; try { fs.unlinkSync(tmp); } catch {} }
    log('helper-built', { ms: now() - t0, exe: path.basename(exe) });
    return exe;
  }

  function startHelper() {
    if (helper) return Promise.resolve(helper);
    if (starting) return starting;
    starting = (async () => {
      const exe = await helperExe();
      // 编译的这几秒里 Hub 关了：不再启动助手（11-28 合入前审查）。
      if (disposed) throw new Error('Hub 正在关闭');
      const child = spawnImpl(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        buf += chunk;
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) onLine(line);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', d => log('helper-stderr', { text: String(d).slice(0, 400) }));
      child.stdin.on('error', () => {});
      child.once('error', e => log('helper-error', { error: e.message }));
      child.once('exit', code => {
        if (helper === child) helper = null;
        for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('停靠助手退出了')); }
        pending.clear();
        log('helper-exit', { code });
        if (disposed) return;
        // 没人摆位置了：把停靠中的网页都标成「窗口被关掉」，用户点「重新打开」即可。
        // 这些窗口还盖在 Hub 上：马上重启助手把它们关掉（30 秒内只自动重启一次，免得助手一启动就崩时反复拉起）。
        for (const [id, d] of [...docks]) { orphans.push({ hwnd: d.hwnd, pid: d.pid }); docks.delete(id); onClosed(id, { reason: 'helper' }); }
        for (const c of closing.values()) orphans.push({ hwnd: c.hwnd, pid: c.pid });
        closing.clear();
        // 记着的浏览器进程号不再可信（进程号会被回收再用），下次打开按锁文件重新认。
        browserPids.clear();
        if (orphans.length && now() - lastAutoRestart > 30000) {
          lastAutoRestart = now();
          setTimeout(() => { if (!disposed) startHelper().catch(e => log('helper-error', { error: e.message })); }, 300);
        }
      });
      helper = child;
      await send('hello', {}, 8000);
      if (disposed) { try { child.stdin.end(); } catch {} throw new Error('Hub 正在关闭'); }
      // 助手按进程号和窗口类核对过才关，窗口句柄被系统回收给了别的窗口时不会误关。
      for (const o of orphans.splice(0)) fire('close', { hwnd: o.hwnd, pid: o.pid });
      return child;
    })();
    starting.then(() => { starting = null; }, () => { starting = null; });
    return starting;
  }

  function send(cmd, payload = {}, timeoutMs = 10000) {
    if (!helper) return Promise.reject(new Error('停靠助手没在运行'));
    const id = ++rid;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`停靠助手 ${Math.round(timeoutMs / 1000)} 秒没有回应（${cmd}）`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { helper.stdin.write(JSON.stringify({ rid: id, cmd, ...payload }) + '\n'); }
      catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
    });
  }
  async function call(cmd, payload, timeoutMs) { await startHelper(); return send(cmd, payload, timeoutMs); }
  // 不等回复的命令（挪位置、显隐）：跟手要紧，出错只记日志。
  function fire(cmd, payload) { if (helper) send(cmd, payload, 5000).catch(e => log('helper-error', { cmd, error: e.message })); }
  // 不要了的浏览器窗口（停靠失败、Hub 正在关闭）：助手在就让它核对进程号后关掉；助手不在就记下，助手起来后再关。
  function discard(hwnd, pid) {
    if (!hwnd) return;
    remember(hwnd, pid);
    if (helper) { fire('close', { hwnd, pid }); return; }
    orphans.push({ hwnd, pid });
    if (!disposed) startHelper().catch(e => log('helper-error', { error: e.message }));
  }

  function onLine(line) {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.event) { onEvent(m); return; }
    const p = pending.get(m.rid);
    if (!p) return;
    pending.delete(m.rid);
    clearTimeout(p.timer);
    if (m.ok === false) p.reject(new Error(m.error || '停靠助手报错')); else p.resolve(m);
  }
  function onEvent(m) {
    const d = m.key && docks.get(m.key);
    if (m.event === 'closed') {
      // 按窗口句柄核对：同一会话可能已经换成了新窗口（旧窗口的事件迟到），或新窗口还没登记好（事件早到）。
      if (!d || (m.hwnd && m.hwnd !== d.hwnd)) {
        if (m.hwnd) {
          const t = now();
          for (const [h, e] of closedEarly) if (t - e.at > 60000) closedEarly.delete(h);
          closedEarly.set(m.hwnd, { at: t, m });
        }
        return;
      }
      closeRegistration(m.key, m);
    } else if (m.event === 'title') {
      // 标题消息可能比「停靠成功」的回复先到（同一批输出里），这时还没登记：先记下，照样告诉 Hub，打开结果里也用它。
      latestTitle.set(m.key, m.title || '');
      if (d) d.title = m.title || '';
      onTitle(m.key, m.title || '');
    } else if (m.event === 'realigned') log('realigned', { id: m.key, off: m.off, frame: m.frame, frameBefore: m.frameBefore });
  }

  // 窗口没了（用户关掉、浏览器退出或崩溃）：摘掉登记，告诉网页会话。浏览器进程也退了的话，记着的进程号作废。
  function closeRegistration(id, m = {}) {
    const d = docks.get(id);
    if (!d) return;
    docks.delete(id);
    if (current?.id === id) current = null;
    if (m.pidAlive === false && browserPids.get(d.profile) === d.pid) browserPids.delete(d.profile);
    log('closed', { id, browserAlive: m.pidAlive, exitCode: m.exitCode, early: !!m.early });
    onClosed(id, { reason: m.crashed ? 'browser' : 'window' });
  }

  // 用哪个浏览器：已有会话沿用当初的浏览器（登录在那份资料里）；新会话用系统默认浏览器。
  // 默认浏览器不是 Chromium 系（如火狐）时改用 Edge，再没有就用 Chrome。HUB_WEB_DOCK_BROWSER=chrome|edge|<程序路径> 可强制指定。
  async function resolveBrowser(prefKey = '', prefExe = '') {
    if (prefKey && browser && browser.key === prefKey) return browser;
    const same = describeBrowser(prefExe);
    if (same && (!prefKey || same.key === prefKey)) return same;
    if (prefKey && (prefKey === 'chrome' || prefKey === 'edge')) { const exe = knownPath(prefKey, env); if (exe) return { key: prefKey, name: NAMES[prefKey], exe }; }
    if (browser) return browser;
    const forced = String(env.HUB_WEB_DOCK_BROWSER || '').trim();
    let found = null, reason = '';
    if (forced) { found = describeBrowser(/[\\/]/.test(forced) ? forced : knownPath(forced, env)); reason = found ? '按设置指定' : '指定的浏览器没找到：' + forced; }
    if (!found) {
      try {
        const r = await call('defaultBrowser', {}, 8000);
        found = describeBrowser(r.exe);
        reason = found ? '系统默认浏览器' : `系统默认浏览器（${path.basename(String(r.exe || '')) || '未知'}）不是 Chrome、Edge 一类，改用 Edge`;
      } catch (e) { reason = '读不到系统默认浏览器：' + e.message; }
    }
    if (!found) {
      const edge = knownPath('edge', env), chrome = knownPath('chrome', env);
      found = edge ? { key: 'edge', name: 'Edge', exe: edge } : chrome ? { key: 'chrome', name: 'Chrome', exe: chrome } : null;
    }
    if (!found) throw new Error('没找到 Chrome 或 Edge，真浏览器打不开网页');
    browser = { ...found, reason };
    log('browser', { key: browser.key, exe: browser.exe, reason });
    return browser;
  }

  // 启动时先把窗口放在格子附近（Chrome 按 DIP 理解这两个参数），停靠后再精确对齐，减少一闪而过的错位。
  function launchBounds(win, css, zoom) {
    try {
      const cb = win.getContentBounds(), z = zoom || 1;
      const r = css || { x: 0, y: 0, width: cb.width / z, height: cb.height / z };
      const x = Math.round(cb.x + r.x * z) - 6, y = Math.round(cb.y + r.y * z) - 29;
      const w = Math.round(r.width * z) + 12, h = Math.round(r.height * z) + 34;
      return ['--window-position=' + x + ',' + y, '--window-size=' + Math.max(240, w) + ',' + Math.max(200, h)];
    } catch { return []; }
  }

  // 打开一个网页：同一时刻只启动一个，免得两个新窗口互相认错。
  function open(id, opts) {
    const job = chain.then(() => doOpen(id, opts));
    chain = job.catch(() => {});
    return job;
  }
  async function doOpen(id, { identity = 'main', url, browserKey = '', browserExe = '', css = null, zoom = 1 } = {}) {
    if (disposed) throw new Error('Hub 正在关闭');
    const t0 = now();
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('Hub 窗口还没准备好');
    await startHelper();
    if (disposed) throw new Error('Hub 正在关闭');
    const b = await resolveBrowser(browserKey, browserExe);
    if (disposed) throw new Error('Hub 正在关闭');
    const profile = path.join(profileRoot, `${b.key}-${identity}`);
    fs.mkdirSync(profile, { recursive: true });
    const args = [...[].concat(getLaunchArgs() || []), '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      // 被盖住的窗口照常出帧（探针：不加时被完全盖住的页面 0 帧）；崩溃后不弹「恢复页面」气泡。
      '--disable-features=CalculateNativeWinOcclusion', '--hide-crash-restore-bubble',
      // 网页缓存封顶 300 MB（程序缓存要有总量上限；资料目录在 Hub 数据目录里）。
      '--disk-cache-size=314572800',
      ...launchBounds(win, css, zoom), '--app=' + url];
    // 资料目录里的锁文件：浏览器把它当「这份资料有人在用」的标记，开着它直到退出。它还在时新开的浏览器会以
    // 「资料被占用」直接退出（退出码 21），或者半天不出窗口（11-27 端到端：强制结束后 8 秒，13 个子进程还剩 12 个，锁也没放）。
    const lockFile = path.join(profile, 'lockfile');
    const waitLock = async timeoutMs => {
      const t = now();
      while (fs.existsSync(lockFile) && now() - t < timeoutMs && !disposed) await new Promise(r => setTimeout(r, 100));
      log('wait-profile-lock', { id, released: !fs.existsSync(lockFile), ms: now() - t });
    };
    // 等这份资料的浏览器开出窗口。助手只认「这个浏览器程序、命令行带这份资料目录」的进程开出的窗口：
    // 用户自己的 Chrome 也是同一个 chrome.exe，按程序认会把他这时新开的窗口误吸进 Hub（11-28 合入前排查）；
    // 也不靠 Hub 记着的进程号——Hub 重启后这份资料的浏览器可能还开着（网页里点出来的普通窗口），转给它的新窗口照样认得出。
    // 余量放宽到 10 秒：机器满负荷时窗口助手回话会慢（11-27 端到端：CPU 100% 时一次超过 5 秒）。
    const waitFor = (pids, exclude, timeoutMs) => send('waitWindow', { pids, exe: b.exe, userDataDir: profile, exclude, timeoutMs }, timeoutMs + 10000)
      .catch(e => ({ ok: false, error: e.message }));
    // 这份资料正在运行的浏览器主进程（读进程命令行，一次几毫秒）。
    const profileBrowsers = async () => ((await send('profilePids', { exe: b.exe, userDataDir: profile }).catch(() => null))?.pids || []);
    const launchOnce = async timeoutMs => {
      if (disposed) throw new Error('Hub 正在关闭');
      const before = await send('windows', { exe: b.exe });
      const exclude = (before.windows || []).map(w => w.hwnd);
      const known = browserPids.get(profile) || 0;
      const child = spawnImpl(b.exe, args, { detached: true, stdio: 'ignore' });
      child.once?.('error', e => log('browser-spawn-error', { error: e.message }));
      // 排障：启动的浏览器进程什么时候退（转交给已在运行的浏览器时会马上退，退出码 0；资料被占用时退出码 21）
      const spawnedAt = now();
      let exitCode = null, launcherFailed = null;
      // 启动的进程报错退出（退出码不是 0，比如 21 = 资料被占用）：窗口不会来了，马上不等（11-28 run25：白等了 9 秒）。
      const failed = new Promise(resolve => { launcherFailed = resolve; });
      launching.add(child);
      child.once?.('exit', code => {
        exitCode = code; launching.delete(child);
        log('browser-launcher-exit', { id, code, ms: now() - spawnedAt });
        if (code !== 0 && code !== null) launcherFailed({ ok: false, error: `浏览器启动后退出了（退出码 ${code}）` });
      });
      child.unref?.();
      const pids = [...new Set([child.pid, known].filter(Boolean))];
      const r = await Promise.race([waitFor(pids, exclude, timeoutMs), failed]);
      return { ...r, child, pids, exclude, exited: () => exitCode !== null, code: () => exitCode,
        error: r.ok ? '' : exitCode === 21 ? '浏览器说这份资料还被占用（上一个浏览器还没完全退出），稍等几秒再点重试' : r.error };
    };
    // 放弃前，自己刚启动、还没开出窗口的浏览器进程结束掉（按进程号，只结束这一个），免得它过一会儿冒出一个没人管的窗口。
    const giveUp = f => {
      if (f?.child && !f.exited()) { try { f.child.kill(); log('browser-launch-abandoned', { id, pid: f.child.pid }); } catch {} }
      if (f?.child) launching.delete(f.child);
      throw new Error(f?.error || '浏览器窗口没有出现');
    };
    // 这份资料已经没有窗口了（用户关掉最后一个窗口、浏览器崩溃、休眠后唤醒），它的浏览器可能还在退出：先等锁放开（最多 20 秒）再开。
    // 浏览器还有别的可见窗口（比如网页里点链接开出的普通窗口）说明它正常运行着，新窗口会转给它，不用等。
    const prev = browserPids.get(profile);
    if (![...docks.values()].some(d => d.profile === profile) && fs.existsSync(lockFile)) {
      const owners = await profileBrowsers();
      const serving = owners.length ? ((await send('windows', { pids: owners }).catch(() => ({ windows: [] }))).windows || []).length > 0 : false;
      // 最多等 20 秒：浏览器被强制结束后，子进程在满负荷时十几秒才退完（11-28 run25：10 秒时锁还没放，提前开只换来「资料被占用」）。
      if (!serving) await waitLock(20000);
    }
    let found = await launchOnce(15000);
    // 15 秒没出窗口，但还有浏览器会把窗口开出来：启动的浏览器还在（机器忙时首次打开要十几秒，11-27 实测 12–17 秒），
    // 或者它已正常转交（退出码 0）给这份资料正在运行的浏览器。这时接着等，不再开第二个——
    // 再开一个，迟到的第一个窗口就成了没人管的窗口（11-28 合入前审查，两轮）。
    if (!found.ok && (!found.exited() || (found.code() === 0 && (await profileBrowsers()).length > 0))) {
      log('open-wait-more', { id, error: found.error, launcherExit: found.code() });
      const more = await waitFor(found.pids, found.exclude, 20000);
      found = more.ok ? { ...found, ...more, error: '' } : { ...found, error: more.error || found.error };
      if (!found.ok) giveUp(found);
    }
    if (!found.ok) {
      // 启动的进程已经退了、这份资料也没有活着的浏览器（资料被占用，或转给了一个正在退出的浏览器）：等锁放开后再开一次。
      log('open-retry', { id, error: found.error, prev, launcherExit: found.code() });
      await waitLock(15000);
      if (disposed) throw new Error('Hub 正在关闭');
      found = await launchOnce(20000);
      if (!found.ok) giveUp(found);
    }
    launching.delete(found.child);
    const child = found.child;
    browserPids.set(profile, found.pid);
    if (disposed) { discard(found.hwnd, found.pid); throw new Error('Hub 正在关闭'); }
    latestTitle.delete(id);
    let ad;
    try { ad = await send('adopt', { key: id, hwnd: found.hwnd, pid: found.pid, owner: hwndOf(win), tool: true }); }
    catch (e) { discard(found.hwnd, found.pid); throw e; }
    // 同一会话已有窗口（「回到首页」「重新打开」）：新窗口先停靠好，再关旧窗口——旧窗口还开着时浏览器进程在，新窗口出得快，
    // 也不会撞上「最后一个窗口刚关、浏览器正在退出」时再启动的冲突。旧窗口迟到的关闭事件按窗口句柄核对，不会误删新窗口。
    const old = docks.get(id);
    const title = latestTitle.has(id) ? latestTitle.get(id) : (ad.title || found.title || '');
    docks.set(id, { hwnd: found.hwnd, pid: found.pid, browser: b, profile, shown: false, popped: false, title });
    if (old && old.hwnd !== found.hwnd) { remember(old.hwnd, old.pid); fire('close', { hwnd: old.hwnd, pid: old.pid }); }
    // 新窗口在登记好之前就没了（关闭事件早到）：登记好后补报一次，等网页会话先记成「已停靠」再改「已关闭」。
    // 只认这个会话、1 分钟内到的（窗口句柄会被系统回收再用）。
    const early = closedEarly.get(found.hwnd);
    if (early && (early.m.key !== id || now() - early.at > 60000)) closedEarly.delete(found.hwnd);
    else if (early) { closedEarly.delete(found.hwnd); setImmediate(() => { if (docks.get(id)?.hwnd === found.hwnd) closeRegistration(id, { ...early.m, early: true }); }); }
    if (current?.id === id) current = null;
    bindWindow(win);
    log('open', { id, browser: b.key, identity, ms: now() - t0, windowMs: found.ms, frame: ad.frame, reusedProcess: found.pid !== child.pid, replaced: !!old });
    // foreground：新窗口现在是不是前台（刚启动的浏览器常常自己就到了前台）；网页会话据此决定要不要把键盘交给它。
    return { browserKey: b.key, browserName: b.name, browserExe: b.exe, title, foreground: !!ad.foreground };
  }

  // 显示或挪动：css 是格子在 Hub 网页里的位置（CSS 像素），css.dpr 是 Hub 网页 1 个 CSS 像素对应的物理像素数（含界面缩放）；
  // 由助手换算成屏幕物理像素。没有 dpr 时助手按 Hub 窗口 DPI × zoom 估算——11-27 隐藏桌面实测 Hub 网页按 1 倍画、系统 DPI 却报 225%，估算会差一倍多。
  // 从藏着变成显示时带 1 像素尺寸微调（探针第 11 节：不带时完全重合的窗口 12 次里 6 次卡在后台）。
  // nudge=true 强制带微调（用户点「重新摆放」时）。
  function place(id, css, { show = true, activate = false, zoom = 1, nudge: force = false } = {}) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving || !css) return false;
    const nudge = force || (show && !d.shown);
    if (show) { d.shown = true; current = { id, css, zoom }; }
    fire('placeCss', { key: id, cx: css.x, cy: css.y, cw: css.width, ch: css.height, scale: Number(css.dpr) || 0, zoom, show, nudge, activate });
    return true;
  }
  function hide(id) {
    const d = docks.get(id);
    if (current?.id === id) current = null;
    if (!d || !d.shown || d.popped || d.moving) return;
    d.shown = false;
    fire('hide', { key: id });
  }
  function hideAll(exceptId = null) { for (const id of [...docks.keys()]) if (id !== exceptId) hide(id); }
  // Hub 窗口挪动、改大小、还原时跟上。拖动时用不等对方处理的挪法，浏览器忙也不拖住 Hub。
  function follow({ async = false, nudge = false } = {}) {
    if (!current) return;
    const d = docks.get(current.id);
    if (!d || !d.shown || d.popped) return;
    const c = current.css;
    fire('placeCss', { key: current.id, cx: c.x, cy: c.y, cw: c.width, ch: c.height, scale: Number(c.dpr) || 0, zoom: current.zoom, show: nudge, nudge, async });
  }
  function bindWindow(win) {
    if (boundWin === win) return;
    boundWin = win;
    win.on('move', () => follow({ async: true }));
    win.on('resize', () => follow());
    for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, () => follow());
    win.on('restore', () => follow({ nudge: true }));
    win.once('closed', () => { if (boundWin === win) boundWin = null; });
  }

  function activate(id) { if (docks.has(id)) fire('activate', { key: id }); }
  function appCommand(id, command) { if (!docks.has(id)) return false; fire('appCommand', { key: id, command }); return true; }
  // 弹出为独立窗口：还是同一个页面，登录和对话都在；去掉裁剪和拥有关系，任务栏里也看得到。
  async function popOut(id) {
    const d = docks.get(id);
    if (!d || d.popped || d.moving) return false;
    if (current?.id === id) current = null;
    // 弹出、收回进行中（d.moving）不接受摆位置和藏起，免得半路被摆回去或藏掉。
    d.moving = true;
    try { await call('release', { key: id }, 8000); } finally { d.moving = false; }
    d.popped = true; d.shown = true;
    log('pop-out', { id });
    return true;
  }
  async function popIn(id, css, zoom = 1) {
    const d = docks.get(id);
    if (!d || !d.popped || d.moving) return false;
    const win = getWindow();
    if (!win || win.isDestroyed()) throw new Error('Hub 窗口还没准备好');
    d.moving = true;
    try { await call('adopt', { key: id, hwnd: d.hwnd, pid: d.pid, owner: hwndOf(win), tool: true }, 8000); } finally { d.moving = false; }
    d.popped = false; d.shown = false;
    log('pop-in', { id });
    if (css) place(id, css, { show: true, activate: true, zoom });
    return true;
  }
  // 关窗：登录留在浏览器资料里，下次打开不用重登。
  function close(id) {
    const d = docks.get(id);
    if (current?.id === id) current = null;
    if (!d) return;
    docks.delete(id);
    remember(d.hwnd, d.pid);
    fire('close', { key: id });
    log('close', { id });
  }
  async function info(id) {
    const d = docks.get(id);
    if (!d) return null;
    const r = await call('info', { key: id }, 5000);
    return { ...r, popped: d.popped, shownByHub: d.shown, browser: d.browser.key, browserName: d.browser.name };
  }
  function state(id) { const d = docks.get(id); return d ? { popped: d.popped, shown: d.shown, browserName: d.browser.name } : null; }
  function dispose() {
    disposed = true;
    // 正在打开、还没开出窗口的浏览器进程（自己刚启动的）：直接结束，免得 Hub 关掉后它才冒出窗口（11-28 第 2 轮审查）。
    for (const c of launching) { try { if (c.exitCode === null || c.exitCode === undefined) c.kill(); } catch {} }
    launching.clear();
    const h = helper;
    if (!h) return;
    send('shutdown', {}, 3000).catch(() => {}).finally(() => { try { h.stdin.end(); } catch {} });
    setTimeout(() => { try { if (h.exitCode === null) h.kill(); } catch {} }, 4000).unref?.();
  }
  // 提前编好窗口助手（Hub 启动后不久调用）：第一次编译可能要几秒到半分钟（11-27 一次 34 秒），别让用户第一次点开时干等。
  function prepare() { return helperExe().then(() => true, e => { log('helper-error', { error: e.message }); return false; }); }
  return {
    open, place, hide, hideAll, follow, activate, appCommand, popOut, popIn, close, info, state, dispose, prepare,
    has: id => docks.has(id), browserName: () => browser?.name || '', helperCall: call, logFile: () => logFile, profileRoot: () => profileRoot,
  };
}

module.exports = { createWebDock, describeBrowser, knownPath, cscPath, CHROMIUM };
