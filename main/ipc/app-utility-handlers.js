'use strict';

const systemOs = require('os');
const { registerPreviewImmersiveIpc } = require('./preview-immersive-handlers.js');
const { createSystemTelemetry } = require('../../core/system-telemetry.js');
const { createLiveResourceTelemetry } = require('../../core/live-resource-telemetry.js');
const { createCpuUtilitySampler } = require('../../core/cpu-utility-sampler.js');

function readCpuTotals(osApi) {
  const cpus = osApi.cpus();
  if (!Array.isArray(cpus) || cpus.length === 0) return null;

  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu && cpu.times;
    if (!times) continue;
    const values = Object.values(times).filter(Number.isFinite);
    idle += Number.isFinite(times.idle) ? times.idle : 0;
    total += values.reduce((sum, value) => sum + value, 0);
  }
  return total > 0 ? { idle, total } : null;
}

function clampPercent(value) {
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

// 底栏 CPU / 内存口径（2026-11-28，与任务管理器对照后定）：
// - CPU：整机，口径跟本机任务管理器走（见 core/cpu-utility-sampler.js）：新版 Windows 是忙碌时间
//   （os.cpus()，cpuSource=processor-time-taskmgr），旧版是处理器利用率（cpuSource=processor-utility）；
//   旧版读不到计数器时回落忙碌时间（cpuSource=processor-time，睿频机器上偏低）。
// - 内存：整机物理内存，已用 = 总量 − 可用（可用含备用缓存），与任务管理器「内存」百分比同源。
function createSystemResourceSampler(osApi = systemOs, options = {}) {
  let previousCpu = readCpuTotals(osApi);
  let previousAt = Date.now();
  const cpuUtility = options.cpuUtility || null;

  let lastCpuScale = null;
  let lastCpuMode = null;
  let lastCpu = null;
  function sampleSystemResourceUsage() {
    const currentCpu = readCpuTotals(osApi);
    const at = Date.now();
    let cpuPct = null;
    let cpuSource = null;
    if (previousCpu && currentCpu) {
      const totalDelta = currentCpu.total - previousCpu.total;
      const idleDelta = currentCpu.idle - previousCpu.idle;
      if (totalDelta > 0) { cpuPct = clampPercent((1 - Math.max(0, idleDelta) / totalDelta) * 100); cpuSource = 'processor-time'; }
    }
    // 强制刷新紧跟定时刷新时间隔可能只有 1 秒，窗口至少取 3 秒，免得读数跳。
    const windowMs = Math.max(3_000, Math.min(10_000, at - previousAt));
    // 两次调用挨得太近（不到系统时钟一格，约 16 ms）时忙碌时间没有增量：不推进基准，沿用上一次读数，免得底栏闪「—」。
    const cpuAdvanced = cpuPct != null || !previousCpu || !currentCpu;
    if (cpuAdvanced) { previousCpu = currentCpu; previousAt = at; }
    let utility = null;
    try { utility = cpuUtility ? cpuUtility.read(windowMs) : null; } catch { utility = null; }
    if (utility && utility.mode === 'time' && cpuSource) cpuSource = 'processor-time-taskmgr';
    if (utility && Number.isFinite(utility.pct)) { cpuPct = clampPercent(utility.pct); cpuSource = 'processor-utility'; }
    lastCpuScale = utility && utility.mode === 'utility' && Number.isFinite(utility.scale) ? utility.scale : null;
    if (cpuPct == null && !cpuAdvanced && lastCpu) ({ cpuPct, cpuSource } = lastCpu);
    if (cpuPct != null) lastCpu = { cpuPct, cpuSource };
    lastCpuMode = utility ? utility.mode : null;

    const totalMemory = osApi.totalmem();
    const freeMemory = osApi.freemem();
    const memoryPct = totalMemory > 0
      // 任务管理器的内存百分比是截断取整（公司实测 57 次里 53 次与截断一致、四舍五入只 28 次）。
      ? clampPercent(Math.floor((1 - freeMemory / totalMemory) * 100))
      : null;

    return {
      cpuPct, cpuSource, cpuWindowMs: windowMs, memoryPct,
      memoryTotalBytes: totalMemory > 0 ? totalMemory : null,
      memoryAvailableBytes: Number.isFinite(freeMemory) ? freeMemory : null,
      sampledAt: at,
    };
  }
  // 旧版任务管理器「进程」页的单进程 CPU 也按利用率折算；Top 3 浮层用这个系数把 CPU 时间换算过去。
  sampleSystemResourceUsage.cpuScale = () => lastCpuScale;
  sampleSystemResourceUsage.cpuMode = () => lastCpuMode;
  return sampleSystemResourceUsage;
}

// Top 3 浮层的单进程 CPU：按 CPU 时间采样，旧版任务管理器口径下再乘利用率系数（封顶 100）。
// cpuBasis：utility 已折算；time-taskmgr 新版任务管理器本来就按 CPU 时间；time 读不到系数没折算。
function scaleTopProcesses(result, scale, mode) {
  if (!result || result.status !== 'ok' || !Array.isArray(result.cpu)) return result;
  if (mode === 'time') return { ...result, cpuBasis: 'time-taskmgr' };
  if (!Number.isFinite(scale) || scale <= 0) return { ...result, cpuBasis: 'time' };
  return {
    ...result, cpuBasis: 'utility',
    cpu: result.cpu.map(row => ({ ...row, cpuPct: Number.isFinite(row.cpuPct) ? Math.min(100, row.cpuPct * scale) : row.cpuPct })),
  };
}

function saveClipboardImage(deps) {
  const {
    clipboard,
    crypto,
    fs,
    imageDir,
    logger = console,
    path,
  } = deps;

  try {
    const image = clipboard.readImage();
    if (image.isEmpty()) return null;

    fs.mkdirSync(imageDir, { recursive: true });

    const now = new Date();
    const timestamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const id = crypto.randomBytes(3).toString('hex');
    const filename = `${timestamp}-${id}.png`;
    const filePath = path.join(imageDir, filename);

    fs.writeFileSync(filePath, image.toPNG());
    return filePath;
  } catch (err) {
    logger.warn('[群聊] save-clipboard-image failed:', err.message);
    return null;
  }
}

function registerAppUtilityIpc(ipcMain, deps) {
  const writeClipboardText = require('../../core/verified-clipboard.js').createVerifiedClipboardWriter({ clipboard: deps.clipboard,
    onRevertRepaired: info => console.info('[clipboard] 复制后被其他程序改回旧内容，已写回', info) });
  ipcMain.handle('clipboard:write-text', (_event, text, formats) => writeClipboardText(text, formats));
  ipcMain.handle('touch-tools:paste', event => { event.sender.paste(); return { ok: true }; });
  ipcMain.handle('touch-tools:screenshot', async event => {
    const isCurrent = writeClipboardText.beginExternalWrite();
    try {
      const { desktopCapturer, screen, BrowserWindow } = require('electron');
      const owner = BrowserWindow.fromWebContents(event.sender);
      const display = owner ? screen.getDisplayMatching(owner.getBounds()) : screen.getPrimaryDisplay();
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: {
        width: Math.round(display.size.width * display.scaleFactor),
        height: Math.round(display.size.height * display.scaleFactor),
      } });
      const source = sources.find(item => item.display_id === String(display.id));
      if (!source || source.thumbnail.isEmpty()) throw new Error('未能截取当前屏幕，请重试');
      if (!isCurrent()) throw new Error('期间有新的复制操作，已保留新内容，请重新截图');
      const expected = source.thumbnail.toPNG();
      let copied = null;
      // 剪贴板被占用时与文字复制同样持续重试；期间有新复制就让位。
      const written = await writeClipboardText.retry(() => {
        deps.clipboard.writeImage(source.thumbnail);
        copied = deps.clipboard.readImage();
        return !copied.isEmpty() && copied.toPNG().equals(expected);
      }, isCurrent);
      if (written.reason === 'superseded') throw new Error('期间有新的复制操作，已保留新内容，请重新截图');
      if (!written.ok) throw new Error('截图写入剪贴板失败，请重试');
      return { ok: true, size: copied.getSize() };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  // 「复制为图片」（2026-11-28）：渲染进程按界面上的实际像素逐屏截取消息区域，拼好后交这里写剪贴板。
  // 一次「复制为图片」从第一屏截图起就占住剪贴板顺序号：截图、拼图期间用户又复制了别的，就让位新内容。
  let imageIsCurrent = null;
  ipcMain.handle('message-image:capture', async (event, rect) => {
    try {
      const r = rect || {};
      if (r.first) imageIsCurrent = writeClipboardText.beginExternalWrite();
      if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) throw new Error('截图区域无效');
      const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
      const box = { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
      const image = await event.sender.capturePage(box);
      if (!image || image.isEmpty()) throw new Error('窗口当前不可见，未能截到画面');
      if (imageIsCurrent && !imageIsCurrent()) return { ok: false, reason: 'superseded', error: '期间有新的复制操作，已保留新内容' };
      return { ok: true, png: image.toPNG() };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  ipcMain.handle('message-image:write', async (_event, png) => {
    const isCurrent = imageIsCurrent || writeClipboardText.beginExternalWrite();
    imageIsCurrent = null;
    try {
      const nativeImage = deps.nativeImage || require('electron').nativeImage;
      const image = nativeImage.createFromBuffer(Buffer.from(png || []));
      if (image.isEmpty()) throw new Error('生成的图片为空');
      const expected = image.toPNG();
      const written = await writeClipboardText.retry(() => {
        deps.clipboard.writeImage(image);
        const copied = deps.clipboard.readImage();
        return !copied.isEmpty() && copied.toPNG().equals(expected);
      }, isCurrent);
      if (written.reason === 'superseded') return { ok: false, reason: 'superseded', error: '期间有新的复制操作，已保留新内容' };
      if (!written.ok) throw new Error('图片写入剪贴板失败');
      return { ok: true, size: image.getSize() };
    } catch (error) { return { ok: false, error: error.message }; }
  });
  registerPreviewImmersiveIpc(ipcMain, deps);
  const cpuUtility = deps.cpuUtility !== undefined ? deps.cpuUtility
    // 只在正式运行（带 app）时起真实采样器；单测注册 IPC 不起 typeperf，免得进程挂 30 秒才退。
    : (deps.app && !deps.os ? createCpuUtilitySampler() : null);
  if (cpuUtility && !deps.cpuUtility) {
    deps.app?.on?.('will-quit', () => cpuUtility.dispose());
    process.once('exit', () => cpuUtility.dispose());
  }
  const sampleSystemResourceUsage = createSystemResourceSampler(deps.os || systemOs, { cpuUtility });
  const systemTelemetry = deps.systemTelemetry || createSystemTelemetry();
  const clashDelay = deps.clashDelay || { sample: async () => ({ status: 'unavailable' }) };
  const liveTelemetry = deps.liveTelemetry || createLiveResourceTelemetry();
  ipcMain.handle('get-resource-top-processes', async () => scaleTopProcesses(await liveTelemetry.sampleProcesses(), sampleSystemResourceUsage.cpuScale?.(), sampleSystemResourceUsage.cpuMode?.()));

  ipcMain.handle('is-window-focused', () => {
    const mainWindow = deps.getMainWindow();
    return mainWindow ? mainWindow.isFocused() : false;
  });

  ipcMain.handle('save-clipboard-image', () => {
    return saveClipboardImage(deps);
  });

  ipcMain.handle('get-hook-status', () => ({
    up: deps.getHookPort() !== null,
    port: deps.getHookPort(),
  }));

  ipcMain.handle('get-system-resource-usage', async (_event, options = {}) => {
    const coreUsage = sampleSystemResourceUsage();
    // Reuse the bounded GPU (10 s) and disk (60 s) caches for the compact footer.
    if (options.extended === false) {
      const [gpu, disk] = await Promise.allSettled([
        systemTelemetry.sampleGpu?.(), systemTelemetry.sampleDisk?.(),
      ]);
      return { ...coreUsage, gpu: gpu.status === 'fulfilled' ? gpu.value || null : null,
        disk: disk.status === 'fulfilled' ? disk.value || null : null };
    }
    try {
      const extended = await systemTelemetry.sample({ force: options && options.force === true });
      return { ...coreUsage, ...extended };
    } catch {
      return coreUsage;
    }
  });

  ipcMain.handle('get-clash-proxy-delay', () => clashDelay.sample());

  const vpnTraffic = null;
  ipcMain.handle('get-vpn-traffic-report', () => ({ status: { recording: false, holder: 'none', error: 'recorder-disabled' } }));

  ipcMain.handle('get-network-egress-status', (_event, options = {}) => {
    if (typeof deps.getNetworkEgressStatus !== 'function') {
      return {
        checkedAt: Date.now(),
        foreign: { ok: false, route: 'proxy', errorCode: 'monitor_unavailable', error: '出口监测未启用' },
        domestic: { ok: false, route: 'direct', errorCode: 'monitor_unavailable', error: '出口监测未启用' },
        alert: { type: 'monitor_unavailable', severity: 'critical', title: '出口监测未启用' },
      };
    }
    return deps.getNetworkEgressStatus({ force: options && options.force === true });
  });

  ipcMain.handle('acknowledge-network-egress-change', () => {
    if (typeof deps.acknowledgeNetworkEgressChange !== 'function') {
      return { ok: false, error: 'monitor_unavailable' };
    }
    return deps.acknowledgeNetworkEgressChange();
  });
}

module.exports = {
  createSystemResourceSampler,
  scaleTopProcesses,
  registerAppUtilityIpc,
  saveClipboardImage,
};
