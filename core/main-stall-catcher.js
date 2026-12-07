'use strict';
// 不是被抢资源，是主进程在做某件同步重活）。隔离 Hub 复现不出来，只能在生产里抓现场。
//
// 做法：主进程常驻一个低频 CPU 剖面（每 10 毫秒采一次样，V8 在自己的采样线程里采，JS 卡住时照样采得到），
// 每 30 秒换一段、旧段丢弃；perf-sampler 的心跳发现主进程停顿 ≥1.5 秒时，立刻收下当前这一段，
// 找出其中连续忙碌最久的那一截和当时最常出现的调用链，写成小 JSON：<数据目录>/diagnostics/perf/main-stall-*.json。
// 完整剖面只留最近 4 份；每天最多抓 24 次；默认关闭，AI_HUB_MAIN_STALL_CATCHER=1 才开：常驻剖面每次换段本身会让跑久了的主进程卡 1–2 秒（2026-12-03 实测）。
const fs = require('fs');
const path = require('path');

const SEGMENT_MS = 30_000;
const SAMPLE_US = 10000;
const CAPTURE_MIN_MS = 1500;
const DAILY_MAX = 24;
const KEEP_PROFILES = 4;
const LONG_TASK_US = 300_000;

function frameName(cf = {}) {
  return `${cf.functionName || '(anon)'} ${path.basename(cf.url || '') || '-'}:${(cf.lineNumber || 0) + 1}`;
}

// 剖面里连续忙碌（非空闲）的段落，最长的在前；每段列出现最多的调用链（只留最内 8 层）。
function longTasks(profile, { minUs = LONG_TASK_US, limit = 5, chains = 3 } = {}) {
  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) return [];
  const nodes = new Map(profile.nodes.map(n => [n.id, n])), parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const quiet = n => ['(idle)', '(program)', '(root)'].includes(n?.callFrame?.functionName);
  const segs = []; let cur = null, t = profile.startTime || 0;
  const close = () => { if (cur && cur.end - cur.start >= minUs) segs.push(cur); cur = null; };
  for (let i = 0; i < profile.samples.length; i++) {
    t += profile.timeDeltas?.[i] || 0;
    const n = nodes.get(profile.samples[i]);
    if (!n || quiet(n)) { close(); continue; }
    if (!cur) cur = { start: t, end: t, stacks: new Map() };
    cur.end = t;
    const chain = []; let j = n.id;
    while (j != null && chain.length < 40) { const x = nodes.get(j); if (!x) break; if (x.callFrame.functionName !== '(root)') chain.push(frameName(x.callFrame)); j = parent.get(j); }
    const key = chain.slice(0, 8).reverse().join(' > ');
    cur.stacks.set(key, (cur.stacks.get(key) || 0) + 1);
  }
  close();
  return segs.sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, limit).map(s => ({
    ms: Math.round((s.end - s.start) / 1000),
    top: [...s.stacks].sort((a, b) => b[1] - a[1]).slice(0, chains).map(([k, v]) => ({ samples: v, chain: k })),
  }));
}

function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function createMainStallCatcher({ dir, log = () => {}, now = () => Date.now(), session = null, timers = { setInterval, clearInterval } } = {}) {
  if (!dir) return null;
  let s = session;
  if (!s) { const inspector = require('node:inspector'); s = new inspector.Session(); s.connect(); }
  const post = (method, params) => new Promise((resolve, reject) => s.post(method, params || {}, (err, res) => (err ? reject(err) : resolve(res))));
  let running = false, closed = false, day = '', today = 0, prev = null, job = Promise.resolve();
  // 换段与收现场串行：卡住期间两个定时器都会到期，换段若先跑，刚换下的那段（含停顿）留在 prev 里，收现场时一起看（审查 #1）。
  const serial = fn => { const next = job.then(fn, fn); job = next.catch(() => {}); return next; };
  const begin = async () => { await post('Profiler.start'); running = true; };
  const stopNow = async () => { if (!running) return null; running = false; const { profile } = await post('Profiler.stop'); return profile; };
  const rotate = () => serial(async () => {
    if (closed) return;
    try { const p = await stopNow(); prev = p ? { profile: p, at: now() } : prev; await begin(); }
    catch (error) { log('main-stall-rotate-failed', { error: String(error?.message || error) }); }
  });
  const ready = (async () => {
    try { await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: SAMPLE_US }); await begin(); return true; }
    catch (error) { log('main-stall-catcher-off', { error: String(error?.message || error) }); return false; }
  })();
  const timer = timers.setInterval(() => { void rotate(); }, SEGMENT_MS);
  try { timer?.unref?.(); } catch {}

  function onStall(gapMs) {
    if (closed || gapMs < CAPTURE_MIN_MS) return Promise.resolve(null);
    return serial(async () => {
      if (closed || !(await ready)) return null;
      const d = new Date(now()), key = stamp(d).slice(0, 8);
      if (key !== day) { day = key; today = 0; }
      if (today >= DAILY_MAX) return null;
      today++;
      try {
        const current = await stopNow();
        // 停顿刚结束；上一段若是 2 个换段周期内换下的，也可能装着这次停顿，两段都看，取最长忙碌段更长的那份。
        const candidates = [current, prev && now() - prev.at < SEGMENT_MS * 2 ? prev.profile : null].filter(Boolean);
        let best = null;
        for (const profile of candidates) { const tasks = longTasks(profile); if (!best || (tasks[0]?.ms || 0) > (best.tasks[0]?.ms || 0)) best = { profile, tasks }; }
        prev = null;
        const summary = { at: d.toISOString(), stallMs: Math.round(gapMs), longTasks: best ? best.tasks : [] };
        const base = path.join(dir, `main-stall-${stamp(d)}-${process.pid}`);
        // 写盘走异步：刚卡完不再在主线程上多卡（审查 #3）。
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(base + '.json', JSON.stringify(summary, null, 1));
        if (best) await fs.promises.writeFile(base + '.cpuprofile', JSON.stringify(best.profile));
        const old = (await fs.promises.readdir(dir)).filter(f => /^main-stall-.*\.cpuprofile$/.test(f)).sort();
        for (const f of old.slice(0, Math.max(0, old.length - KEEP_PROFILES))) { try { await fs.promises.unlink(path.join(dir, f)); } catch {} }
        const top = summary.longTasks[0];
        log('main-stall-capture', { ms: summary.stallMs, longestMs: top?.ms || 0, chain: top?.top?.[0]?.chain?.slice(-300) || '' });
        return summary;
      } catch (error) {
        log('main-stall-capture-failed', { error: String(error?.message || error) });
        return null;
      } finally {
        try { if (!closed) await begin(); } catch (error) { log('main-stall-rotate-failed', { error: String(error?.message || error) }); }
      }
    });
  }

  return {
    onStall,
    ready,
    rotate,
    stop() {
      closed = true; timers.clearInterval(timer);
      try { if (running) s.post('Profiler.stop', () => {}); } catch {}
      if (!session) { try { s.disconnect(); } catch {} }
    },
  };
}

module.exports = { createMainStallCatcher, longTasks, CAPTURE_MIN_MS, SAMPLE_US, SEGMENT_MS };
