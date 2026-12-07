'use strict';

// 卡顿自动采样（2026-11-30 卡顿 RSI）。
//
// 累计用掉的 CPU 秒数（读数本身几乎零开销），窗口在前台、最近 1 分钟平均忙到阈值以上时，
// 对界面进程（经 webContents.debugger）和主进程（经 node:inspector）同时采 15 秒 CPU 剖面，
// 把耗时最多的函数汇总成一个小 JSON 写进 <数据目录>/diagnostics/perf/，完整剖面只留最近几份。
// 冷却 30 分钟，每天最多 12 次；E2E 隔离实例默认不开（AI_HUB_PERF_SAMPLER=1 可强开，=0 可关）。
const fs = require('fs');
const path = require('path');

const TICK_MS = 10_000;
const WINDOW_MS = 60_000;
const PROFILE_MS = 15_000;
const COOLDOWN_MS = 30 * 60_000;
const DAILY_MAX = 12;
const KEEP_SUMMARIES = 80;
const KEEP_PROFILES = 4;
const THRESHOLD_PCT = 45;
// 主进程持续 30% 就采：它卡住时所有界面请求（切会话、发消息、读历史）都要排队；生产实测夜间空闲也常驻 30–38%。
const MAIN_THRESHOLD_PCT = 30;
// 健康快照：每 10 分钟记一行进程内存、CPU 与句柄/定时器数量，用来看「越用越卡」是不是有东西在涨。
const HEALTH_MS = 10 * 60_000;

function frameKey(cf) {
  return `${cf.functionName || '(anon)'} ${path.basename(cf.url || '') || '-'}:${(cf.lineNumber || 0) + 1}`;
}

// 剖面汇总：自身耗时与含子调用耗时各取前 N（毫秒）。
// 每个节点的名字只算一次；先按节点累计自身耗时，再沿树把节点耗时加到「它和祖先里出现过的名字」上（同名只算一次）。
function summarizeProfile(profile, n = 40) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) return null;
  const nodes = new Map(profile.nodes.map(x => [x.id, x]));
  const nameOf = new Map();
  for (const x of profile.nodes) nameOf.set(x.id, frameKey(x.callFrame || {}));
  const nodeUs = new Map();
  let busyUs = 0, allUs = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const dt = profile.timeDeltas?.[i] || 0;
    const id = profile.samples[i];
    allUs += dt;
    if (!nodes.has(id)) continue;
    nodeUs.set(id, (nodeUs.get(id) || 0) + dt);
    if (!/^\((idle|program|root)\)/.test(nameOf.get(id))) busyUs += dt;
  }
  const self = new Map(), total = new Map();
  for (const [id, us] of nodeUs) { const k = nameOf.get(id); self.set(k, (self.get(k) || 0) + us); }
  const parent = new Map();
  for (const x of profile.nodes) for (const c of x.children || []) parent.set(c, x.id);
  for (const [id, us] of nodeUs) {
    const seen = new Set();
    for (let cur = id; cur != null; cur = parent.get(cur)) {
      const k = nameOf.get(cur);
      if (seen.has(k)) continue;
      seen.add(k);
      total.set(k, (total.get(k) || 0) + us);
    }
  }
  const top = (map, skip) => [...map.entries()].filter(([k]) => !skip.test(k)).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, v]) => [k, Math.round(v / 100) / 10]);
  return { wallMs: Math.round(allUs / 1000), busyMs: Math.round(busyUs / 1000),
    self: top(self, /^\((idle|root)\)/), total: top(total, /^\((idle|root|program)\)/) };
}

function prune(dir, suffix, keep) {
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith(suffix)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
  } catch {}
}

function stamp(date) {
  const p = v => String(v).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

async function profileRenderer(contents, ms) {
  const dbg = contents.debugger;
  if (!dbg) return { error: 'debugger-missing' };
  // Hub 自己（隔离实例的后台窗口模拟焦点）可能已挂着调试器：复用它，用完不摘。
  const owned = !dbg.isAttached();
  if (owned) dbg.attach('1.3');
  try {
    await dbg.sendCommand('Profiler.enable');
    await dbg.sendCommand('Profiler.setSamplingInterval', { interval: 1000 });
    await dbg.sendCommand('Profiler.start');
    await new Promise(r => setTimeout(r, ms));
    const { profile } = await dbg.sendCommand('Profiler.stop');
    return { profile };
  } finally { if (owned) { try { dbg.detach(); } catch {} } }
}

async function profileMain(ms) {
  const inspector = require('node:inspector');
  const session = new inspector.Session();
  session.connect();
  const post = (method, params) => new Promise((resolve, reject) => session.post(method, params || {}, (err, res) => err ? reject(err) : resolve(res)));
  try {
    await post('Profiler.enable');
    await post('Profiler.setSamplingInterval', { interval: 1000 });
    await post('Profiler.start');
    await new Promise(r => setTimeout(r, ms));
    const { profile } = await post('Profiler.stop');
    return { profile };
  } finally { try { session.disconnect(); } catch {} }
}

function installPerfSampler(win, { app, dataDir, log = () => {}, env = process.env, now = () => Date.now() } = {}) {
  const flag = String(env.AI_HUB_PERF_SAMPLER || '').trim();
  // 隔离实例（测试、测速台）默认不开，免得采样本身干扰测量；生产不设这些变量。
  // 不看 CLAUDE_HUB_DATA_DIR（Claude 补审 P2 A-1）：安装后首启、自定义数据目录启动器、自更新重启的正式实例都会带它；
  // 隔离启动器（tests/helpers/hub-launcher.js）总会设 CLAUDE_HUB_E2E_WINDOW_MODE。
  const isolated = env.CLAUDE_HUB_E2E === '1' || !!String(env.CLAUDE_HUB_E2E_WINDOW_MODE || '').trim();
  if (flag === '0' || (flag !== '1' && isolated)) return null;
  if (!win || !app || !dataDir || win.__hubPerfSampler) return null;
  win.__hubPerfSampler = true;
  const contents = win.webContents;
  const dir = path.join(dataDir, 'diagnostics', 'perf');
  const points = []; // { t, renderer, main } 累计 CPU 秒
  let busy = false, lastRunAt = 0;
  // 冷却与当天次数以目录里的摘要为准（文件名以采样时间 YYYYMMDD-HHMMSS 开头）：重启后接着算，
  // 多个 Hub 共用一个数据目录时也共用同一份额度（Codex 审查 P1）。
  function sharedQuota() {
    const quota = { lastRunAt: 0, today: 0 };
    try {
      const t = now();
      const todayStamp = stamp(new Date(t)).slice(0, 8);
      const stamps = fs.readdirSync(dir).filter(f => f.endsWith('-summary.json')).map(f => f.slice(0, 15)).sort();
      // 系统时钟往回调过时，调之前写下的摘要时间比现在晚：不算「刚采过」，否则要一直挡到时钟追上（Claude 补审 P2 A-2）。
      // 留 1 分钟余量给共用数据目录的别的实例（同一时钟，刚写下的摘要最多比现在晚 1 秒）。
      for (const x of stamps) {
        const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(x);
        const at = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
        if (at && at <= t + 60_000 && at > quota.lastRunAt) quota.lastRunAt = at;
      }
      quota.today = stamps.filter(x => x.startsWith(todayStamp)).length;
    } catch {}
    return quota;
  }
  lastRunAt = sharedQuota().lastRunAt;
  // 同一时刻只让一个 Hub 采样：目录里放一把锁，超过 4 个采样时长还在的视为残留。
  const lockFile = path.join(dir, 'sampling.lock');
  function claimLock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: now() }), { flag: 'wx' });
        return true;
      } catch (error) {
        if (error && error.code !== 'EEXIST') return false;
        // 残留判断看文件修改时间（内容写一半或为空也能回收，Codex 复核 P1）。
        // 回收残留锁用「改名」而不是删除（Codex 复核 P1：两个实例同时回收时，后一个会删掉前一个刚建的新锁）：
        // 改名是原子的，只有一个能挪走；挪走后核对挪到的是不是刚才判定为残留的那份（修改时间一致），不是就还回去。
        try {
          const stale = fs.statSync(lockFile);
          if (Date.now() - stale.mtimeMs < PROFILE_MS * 4) return false;
          const tomb = `${lockFile}.stale-${process.pid}-${Date.now()}`;
          fs.renameSync(lockFile, tomb);
          if (fs.statSync(tomb).mtimeMs !== stale.mtimeMs) {
            try { fs.linkSync(tomb, lockFile); } catch {}
            try { fs.unlinkSync(tomb); } catch {}
            return false;
          }
          fs.unlinkSync(tomb);
        } catch { return false; }
      }
    }
    return false;
  }
  function releaseLock() {
    try { if (JSON.parse(fs.readFileSync(lockFile, 'utf8')).pid === process.pid) fs.unlinkSync(lockFile); } catch {}
  }

  const rendererCpuSec = () => {
    try {
      const pid = contents.getOSProcessId();
      const m = (app.getAppMetrics() || []).find(x => x.pid === pid);
      const v = m?.cpu?.cumulativeCPUUsage;
      return Number.isFinite(v) ? v : null;
    } catch { return null; }
  };
  const mainCpuSec = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1e6; };
  const foreground = () => { try { return !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused(); } catch { return false; } };

  async function capture(reason) {
    busy = true;
    lastRunAt = now();
    try {
      fs.mkdirSync(dir, { recursive: true });
      const [r, m] = await Promise.allSettled([profileRenderer(contents, PROFILE_MS), profileMain(PROFILE_MS)]);
      const at = new Date(now());
      const base = `${stamp(at)}-${process.pid}`; // 带进程号：多个 Hub 同一秒采样也不互相覆盖
      const renderer = r.status === 'fulfilled' ? r.value : { error: String(r.reason?.message || r.reason) };
      const main = m.status === 'fulfilled' ? m.value : { error: String(m.reason?.message || m.reason) };
      const summary = { at: at.toISOString(), reason, version: app.getVersion?.() || null,
        renderer: renderer.profile ? summarizeProfile(renderer.profile) : { error: renderer.error },
        main: main.profile ? summarizeProfile(main.profile) : { error: main.error } };
      const fsp = fs.promises;
      await fsp.writeFile(path.join(dir, `${base}-summary.json`), JSON.stringify(summary, null, 1));
      if (renderer.profile) await fsp.writeFile(path.join(dir, `${base}-renderer.cpuprofile`), JSON.stringify(renderer.profile));
      if (main.profile) await fsp.writeFile(path.join(dir, `${base}-main.cpuprofile`), JSON.stringify(main.profile));
      prune(dir, '-summary.json', KEEP_SUMMARIES);
      prune(dir, '-renderer.cpuprofile', KEEP_PROFILES);
      prune(dir, '-main.cpuprofile', KEEP_PROFILES);
      log('perf-sample', { ...reason, file: `${base}-summary.json`,
        rendererBusyMs: summary.renderer?.busyMs ?? null, mainBusyMs: summary.main?.busyMs ?? null });
    } catch (error) {
      log('perf-sample-failed', { message: error && error.message || String(error) });
    } finally { busy = false; releaseLock(); }
  }

  const timer = setInterval(() => {
    const t = now();
    // 时钟往回调（m2 复核 P1）：窗里留着「未来」的点，跨度算成负数会一直提前返回。清窗重攒，冷却基准夹到现在。
    if (points.length && t < points[points.length - 1].t) { points.length = 0; if (lastRunAt > t) lastRunAt = t; }
    const rc = rendererCpuSec();
    points.push({ t, renderer: rc, main: mainCpuSec() });
    while (points.length && t - points[0].t > WINDOW_MS + TICK_MS) points.shift();
    if (busy || points.length < 2) return;
    const first = points[0], last = points[points.length - 1];
    const span = (last.t - first.t) / 1000;
    if (span < WINDOW_MS / 1000 * 0.8) return;
    const rendererPct = first.renderer != null && last.renderer != null ? 100 * (last.renderer - first.renderer) / span : 0;
    const mainPct = 100 * (last.main - first.main) / span;
    if (rendererPct < THRESHOLD_PCT && mainPct < MAIN_THRESHOLD_PCT) return;
    if (!foreground()) return;
    // 本实例采过之后时钟往回调：按「刚采过」算，最多挡一个冷却期（Claude 补审 P2 A-2）。
    if (lastRunAt > t) lastRunAt = t;
    if (t - lastRunAt < COOLDOWN_MS) return;
    const quota = sharedQuota();
    lastRunAt = Math.max(lastRunAt, quota.lastRunAt);
    if (t - lastRunAt < COOLDOWN_MS || quota.today >= DAILY_MAX) return;
    if (!claimLock()) return;
    // 拿到锁后再核一次额度：别的实例可能刚采完、写完摘要才放锁（Codex 复核 P1）。
    const locked = sharedQuota();
    lastRunAt = Math.max(lastRunAt, locked.lastRunAt);
    if (t - lastRunAt < COOLDOWN_MS || locked.today >= DAILY_MAX) { releaseLock(); return; }
    void capture({ rendererPct: Math.round(rendererPct), mainPct: Math.round(mainPct) });
  }, TICK_MS);
  try { timer.unref?.(); } catch {}
  win.on?.('closed', () => clearInterval(timer));
  // 主进程卡顿记录（2026-12-02）：界面「没有响应」时，Windows 判的是主进程不处理窗口消息；界面进程的心跳只能抓界面自己卡。
  // 每 250ms 记一次心跳，两拍之间实际隔了 1 秒以上就记一行 main-stall（毫秒数），并计入每 10 分钟的健康快照。
  const STALL_TICK_MS = 250, STALL_LOG_MS = 1000;
  let stallLast = now(), stallCount = 0, stallMaxMs = 0, stallTotalMs = 0;
  let stallCatcher = null;
  // 常驻剖面默认关（2026-12-03 实测回退）：它每 30 秒换一段，「重新开始剖析」时 V8 要把已编译的全部代码登记一遍，
  // 生产 Hub 跑久了每次换段让主线程卡 1–2 秒（11:07 后 87 次停顿里 75 次落在 30 秒周期同一 7 秒窗口；
  // 同期独立心跳进程零停顿）。只在要查卡顿时用 AI_HUB_MAIN_STALL_CATCHER=1 打开，查完关掉。
  if (env.AI_HUB_MAIN_STALL_CATCHER === '1') {
    try { stallCatcher = require('./main-stall-catcher').createMainStallCatcher({ dir, log, now }); } catch { stallCatcher = null; }
  }
  const stallTimer = setInterval(() => {
    const t = now(), gap = t - stallLast - STALL_TICK_MS;
    stallLast = t;
    // 超过 2 分钟的间隔多半是电脑睡眠/休眠唤醒，不是主进程卡住，这里不记。真卡满 6 秒以上（含超过 2 分钟、被强制关掉的）
    // 由独立线程的看门狗记 main-hang-start / still / end 并采现场（core/main-hang-watchdog.js，它能分清睡眠和卡死）。
    if (gap < STALL_LOG_MS || gap > 120_000) return;
    stallCount++; stallTotalMs += gap; stallMaxMs = Math.max(stallMaxMs, gap);
    try { log('main-stall', { ms: Math.round(gap) }); } catch {}
    // 停顿 ≥1.5 秒：收下常驻低频剖面里的这一段，记下是哪段同步代码卡住的（core/main-stall-catcher.js）。
    if (stallCatcher) void stallCatcher.onStall(gap).catch(() => {});
  }, STALL_TICK_MS);
  try { stallTimer.unref?.(); } catch {}
  win.on?.('closed', () => { clearInterval(stallTimer); try { stallCatcher?.stop(); } catch {} });
  let lastHealth = null;
  const health = setInterval(() => {
    try {
      const mem = process.memoryUsage();
      const heap = require('v8').getHeapStatistics();
      const metrics = app.getAppMetrics() || [];
      const rendererPid = contents.getOSProcessId();
      const rendererMetric = metrics.find(x => x.pid === rendererPid);
      const resources = {};
      try { for (const r of process.getActiveResourcesInfo()) resources[r] = (resources[r] || 0) + 1; } catch {}
      const t = now(), mainCpu = mainCpuSec(), rendererCpu = rendererCpuSec();
      const row = { mainRssMB: Math.round(mem.rss / 1048576), mainHeapMB: Math.round(heap.used_heap_size / 1048576),
        rendererMB: rendererMetric?.memory ? Math.round(rendererMetric.memory.workingSetSize / 1024) : null, resources };
      if (lastHealth) {
        const span = (t - lastHealth.t) / 1000;
        row.mainPct = Math.round(100 * (mainCpu - lastHealth.mainCpu) / span);
        if (rendererCpu != null && lastHealth.rendererCpu != null) row.rendererPct = Math.round(100 * (rendererCpu - lastHealth.rendererCpu) / span);
      }
      lastHealth = { t, mainCpu, rendererCpu };
      if (stallCount) { row.mainStalls = { n: stallCount, maxMs: Math.round(stallMaxMs), totalMs: Math.round(stallTotalMs) }; stallCount = 0; stallMaxMs = 0; stallTotalMs = 0; }
      log('perf-health', row);
    } catch {}
  }, HEALTH_MS);
  try { health.unref?.(); } catch {}
  win.on?.('closed', () => clearInterval(health));
  // 隔离实例自测用：启动后 N 毫秒强制采一次（不看阈值与前台）。
  const forceAfter = Number(env.AI_HUB_PERF_SAMPLER_FORCE_AFTER_MS);
  if (Number.isFinite(forceAfter) && forceAfter > 0) {
    const t = setTimeout(() => { if (!busy && claimLock()) void capture({ forced: true }); }, forceAfter);
    try { t.unref?.(); } catch {}
  }
  return { capture, stop: () => clearInterval(timer) };
}

module.exports = { installPerfSampler, summarizeProfile, THRESHOLD_PCT, MAIN_THRESHOLD_PCT, PROFILE_MS, COOLDOWN_MS };
