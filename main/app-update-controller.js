'use strict';
// 一键更新的主进程控制器（2026-10-13，公司版）：查版本 → 下载（多源自动切换）→ 暂存 → 用户点「立即重启」替换。
// 只有发行目标写了 update（community-edition.json）才会创建；主仓库和公开社区版没有这个入口。
// 状态全部推给渲染进程（app-update:state），界面照着画。
//
// v1.1.2 更新兜底（2026-11-29）：
// - 断点续传（downloader.js）；每次检查先清掉上一次下载的 attempts / error / progress。
// - 浏览器下载兜底（local-import.js）：state.browserFallback 给出直链和要盯的目录；用浏览器下好后 Hub 自动认出、核对、
//   复制进私有暂存区，再走和网络下载相同的后续流程，readySource 为「浏览器下载」。
// - 已验签清单缓存到数据目录（加载时重新验签）：Hub 重启后断网也能认出已下好的文件。
// - 启动握手：安装程序监听 spawn/error，替换脚本写出「已开始」标记后才退出；等不到就留在旧 Hub 并说人话；退出被取消时回到 ready。
// - 退出时更新（applyOnQuit，默认开）：ready 时正常退出 Hub 就按当前计划完成替换，不重新打开；要管理员授权的不在退出时做。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { validateManifest, planUpdate, currentRuntime, compareVersions, isNotableUpdate } = require('../core/app-update/manifest');
const { checkManifests, downloadWithFallback, fileUrl, sha256File, promote } = require('../core/app-update/downloader');
const { stageIncremental, stageInstaller, stagingPaths, launchHelper, takeLastResult, canWriteDir } = require('../core/app-update/apply');
const { verifyLocalFiles } = require('../core/app-update/payload');
const { verifyManifestSignature } = require('../core/app-update/signature');
const localImport = require('../core/app-update/local-import');

const STARTUP_CHECK_DELAY_MS = 20000;
const STARTUP_SCAN_DELAY_MS = 3000;
const PERIODIC_CHECK_MS = 6 * 60 * 60 * 1000;
const WATCH_DURATION_MS = 60 * 60 * 1000;
const WATCH_INTERVAL_MS = 5000;
const READY_SOURCE_LOCAL = '浏览器下载';

function resolveFetch(fetchImpl) {
  if (typeof fetchImpl === 'function') return fetchImpl;
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') return (...args) => electron.net.fetch(...args);
  } catch (_) {}
  return globalThis.fetch;
}

// 测试用 AI_HUB_UPDATE_SOURCES（JSON 数组）把源换成本机服务；否则用发行目标里写的。
function resolveSources(config, env) {
  if (env.AI_HUB_UPDATE_SOURCES) {
    const list = JSON.parse(env.AI_HUB_UPDATE_SOURCES);
    if (!Array.isArray(list) || !list.length) throw new Error('AI_HUB_UPDATE_SOURCES 必须是非空数组');
    return list;
  }
  const list = config && Array.isArray(config.sources) ? config.sources : [];
  return list.filter(s => s && s.id && /^https:\/\//.test(String(s.manifest || '')) && /^https:\/\//.test(String(s.files || '')));
}

// 代理状态只记 session.resolveProxy 的结果，去掉可能夹带的账号密码。
const redactProxy = text => String(text || '').replace(/[^\s;@/]+:[^\s;@/]+@/g, '***@').slice(0, 300);

function createAppUpdateController({ app, config, dataDir, currentVersion, sendToRenderer = () => {}, logger = console,
  // 自家阿里云被公司网络放行页拦住时：在看不见的窗口里自动放行一次再重试（core/net-unblock.js）。
  // v1.1.2 起 main.js 不再传入（和 HUB-H R35 一致：放行窗口里可能意外触发下载），这里保留能力只为兼容旧调用方。
  unblock = null, isOwnUrl = () => false, unblockPassed = () => {},
  env = process.env, fetchImpl, resourcesPath = process.resourcesPath, isPackaged = !!(app && app.isPackaged), spawnImpl = spawn,
  // 拉起新程序用的干净环境与工作目录（core/clean-launch-env.js，2026-10-19）：main.js 传入；没传时按当前环境现算。
  prepareLaunch = () => require('../core/clean-launch-env').prepareHubLaunch({ env, isPackaged, appRoot: app && typeof app.getAppPath === 'function' ? app.getAppPath() : undefined }),
  restartWait = () => null,
  // v1.1.2 浏览器下载兜底：openExternal(url) 用系统浏览器打开；pickFile({ defaultPath }) 弹系统选择文件框、返回路径或 null；
  // downloadsDir() 系统「下载」目录；resolveProxy(url) 下载失败时记一笔代理状态。
  openExternal = null, pickFile = null, downloadsDir = () => (app && typeof app.getPath === 'function' ? app.getPath('downloads') : null), resolveProxy = null,
  helperStartWaitMs = Number(env.AI_HUB_UPDATE_HELPER_WAIT_MS) || 15000,
  watchDurationMs = Number(env.AI_HUB_UPDATE_WATCH_MS) || WATCH_DURATION_MS, watchIntervalMs = WATCH_INTERVAL_MS,
  // 免安装版（zip）：测试可指定；默认按安装目录里有没有卸载程序判断。
  isPortable = null }) {
  // macOS（darwin）适配：一键更新的发布源只分发 Windows NSIS 安装包（.exe），
  // 下载、暂存、替换（stageInstaller / installerArgs）在 Mac 上都不适用。
  // 这里直接禁用后台自动检查与下载，手动「检查更新」明确提示改用 macOS 版安装包，避免把 Windows .exe 暂存后尝试替换。
  const darwinUpdateUnsupported = process.platform === 'darwin';
  const DARWIN_UPDATE_HINT = 'macOS 版不从本通道下载 Windows 安装包（.exe）；请下载 macOS 版安装包（zip/dmg）手动更新。';
  let sources = resolveSources(config, env);
  // 发行标记写了 signingKey（队员版，2026-11-28）：清单必须带对得上的 Ed25519 签名，否则当作这个源无效、不更新；没写的版本照旧。
  let signingKey = config && typeof config.signingKey === 'string' ? config.signingKey : null;
  // 验过签的原始清单（带签名）记下来，检查成功后存进数据目录，重启后断网也能用（加载时重新验签）。
  const rawOf = new WeakMap();
  const validate = raw => { if (signingKey) verifyManifestSignature(raw, signingKey); const v = validateManifest(raw); rawOf.set(v, raw); return v; };
  let allowSame = !!(config && config.switchEdition);
  const releasePage = (config && config.releasePage) || '';
  const resDir = () => (isPackaged || env.AI_HUB_UPDATE_RESOURCES ? (env.AI_HUB_UPDATE_RESOURCES || resourcesPath) : null);
  const portable = () => {
    if (typeof isPortable === 'function') return !!isPortable();
    if (env.AI_HUB_UPDATE_PORTABLE === '1' || env.AI_HUB_UPDATE_PORTABLE === '0') return env.AI_HUB_UPDATE_PORTABLE === '1';
    if (!isPackaged || env.AI_HUB_UPDATE_RESOURCES) return false;
    try { return !require('../core/portable-desktop-shortcut').isInstalledCopy(process.execPath); } catch (_) { return false; }
  };
  const settingsFile = path.join(dataDir, 'app-update', 'settings.json');
  const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')) || {}; } catch (_) { return {}; } };
  let state = { phase: 'idle', current: currentVersion, sources: sources.map(s => ({ id: s.id, name: s.name })), releasePage,
    canApply: isPackaged || env.AI_HUB_UPDATE_FORCE_APPLY === '1', applyOnQuit: readSettings().applyOnQuit !== false, browserFallback: null };
  let manifest = null, plan = null, abort = null, checkAbort = null, staged = null, checking = null, lastResult = null, timer = null, scanTimer = null;
  let downloadRun = null, localTakeover = false, watchStop = null, scanning = null, rescan = false, applyPoll = null;
  // 复制或算哈希回来后代际号变了（期间查到了别的版本）就丢弃这次结果，不会把 1.1.2 的包当 1.1.3 暂存。
  let gen = 0;
  const scanCursor = new Map();   // 扫描游标：目录 → 下一轮从第几项看起（local-import.js scanDirs）
  const snapshot = () => ({ gen, manifest, plan });
  const hasher = localImport.createHasher();
  // 查版本时清单里就是这一版的源：下载先走它们，查不到或版本不同的源只留作后备，免得先报一次 404（旧 GitHub 库改私有后实测，2026-10-28）。
  let confirmedIds = [];

  try { lastResult = takeLastResult(dataDir); } catch (error) { logger.warn?.('[app-update] 读取上次结果失败：', error.message); }
  if (lastResult) state.lastResult = lastResult;

  // 界面看到的 = 控制器状态 + 等待重启的状态（读不到就当没在等）。
  const view = () => { let wait = null; try { wait = restartWait() || null; } catch (_) {} return { ...state, restartWait: wait }; };
  const emit = patch => { state = { ...state, ...patch }; try { sendToRenderer('app-update:state', view()); } catch (_) {} return state; };
  const setBf = patch => (state.browserFallback ? emit({ browserFallback: { ...state.browserFallback, ...patch } }) : state);
  const orderedSources = () => [...sources.filter(s => confirmedIds.includes(s.id)), ...sources.filter(s => !confirmedIds.includes(s.id))];

  // 按清单算更新方式与要下的文件（检查成功、读缓存清单两处共用）。
  function computePlan(m) {
    const dir = resDir();
    let runtime;
    try { runtime = currentRuntime({ resourcesPath: dir }); }
    catch (_) { runtime = { electron: process.versions.electron, native: {} }; }
    // 能核对本机文件时才走小包（开发运行、没打包又没指定 resources 时无从核对）。
    if (!isPackaged && !env.AI_HUB_UPDATE_RESOURCES) runtime = { ...runtime, native: { ...m.runtime.native } };
    let p = planUpdate(m, { version: currentVersion, runtime, allowSame });
    let variant = null;
    if (p.kind === 'incremental') {
      const delta = m.incrementalDelta;
      if (delta && dir && verifyLocalFiles(delta.requires, dir).ok) variant = 'delta';
      else if (m.incremental) {
        variant = 'complete';
        // 小包的前提是本机那些没变的文件确实还是上一版的样子；对不上就退回完整更新包，仍然一步升到最新版。
        if (delta) p = { ...p, reason: '本机有些程序文件和这一版对不上，改为下载完整更新包（仍是一步升到最新版）' };
      } else p = { kind: 'full', reason: '这一版只提供变化的程序文件，本机的程序文件对不上，需要完整安装包' };
    }
    const asset = p.kind === 'incremental' ? (variant === 'delta' ? m.incrementalDelta : m.incremental) : p.kind === 'full' ? m.installer : null;
    // 免安装版遇到完整安装包：安装程序会装到另一处，原目录仍是旧版（HUB-H controller.js:331-334）。不走安装程序，提示去下 zip。
    const isPortableFull = p.kind === 'full' && portable();
    if (isPortableFull) p = { ...p, reason: '免安装版不能用安装程序原地升级（会装到另一处，原目录仍是旧版）。请到发布页下载新的免安装包（zip），解压覆盖原目录' };
    return { ...p, variant, asset, ...(isPortableFull ? { portable: true } : {}) };
  }
  const planView = p => ({ kind: p.kind, variant: p.variant, reason: p.reason, bytes: p.asset ? p.asset.bytes : 0, file: p.asset ? p.asset.file : null, ...(p.portable ? { portable: true } : {}) });
  const latestView = (m, sourceName) => ({ version: m.version, notes: m.notes, publishedAt: m.publishedAt, sourceName, notify: isNotableUpdate(currentVersion, m.version) });

  // 浏览器要下的文件：增量计划一律给完整更新包（下载页主按钮也是它，不依赖本机文件和差量核对）；完整计划给安装包；免安装版没有可用的。
  function browserAsset() {
    if (!manifest || !plan || !plan.asset || plan.portable) return null;
    if (plan.kind === 'incremental' && manifest.incremental) return manifest.incremental;
    return plan.asset;
  }
  // 本地文件只认已验签清单里、对本机适用的资产。
  function acceptList() {
    if (!manifest || !plan || plan.kind === 'none') return [];
    const list = [];
    const add = (asset, kind) => { if (asset && !list.some(x => x.asset.sha256 === asset.sha256)) list.push({ asset, kind }); };
    if (plan.kind === 'incremental') { add(plan.asset, 'incremental'); add(manifest.incremental, 'incremental'); }
    const inst = manifest.installer;
    if (!plan.portable && inst && (!inst.version || inst.version === manifest.version)) add(inst, 'installer');
    return list;
  }
  const currentDirs = () => {
    let dl = null;
    try { dl = downloadsDir(); } catch (_) { dl = null; }
    return localImport.candidateDirs({ env, dataDir, downloadsDir: dl });
  };
  function makeBrowserFallback() {
    const asset = browserAsset();
    if (!asset) return null;
    return { urls: orderedSources().map(s => ({ sourceId: s.id, name: s.name, url: fileUrl(s, manifest.version, asset.file) })),
      file: asset.file, bytes: asset.bytes, sha256: asset.sha256, watching: false, dirs: currentDirs(), found: null };
  }
  function stopWatch() { if (watchStop) { const stop = watchStop; watchStop = null; stop(); } }

  const loadCachedManifest = () => {
    if (!signingKey) return null;
    const m = localImport.loadVerifiedManifest(dataDir, validate);
    if (!m || (config?.product && m.product !== config.product)) return null;
    return compareVersions(m.version, currentVersion) > 0 || allowSame ? m : null;
  };

  async function check({ silent = false } = {}) {
    if (darwinUpdateUnsupported) {
      return emit({ phase: silent ? 'idle' : 'error', checks: [], checkedAt: new Date().toISOString(),
        error: silent ? null : DARWIN_UPDATE_HINT, latest: null, plan: null, browserFallback: null });
    }
    if (checking) return checking;
    if (['downloading', 'ready', 'applying'].includes(state.phase)) return state;
    // 正在盯浏览器下载：后台检查不打扰（不改阶段、不清掉失败记录），用户主动检查照常。
    if (silent && watchStop) return state;
    checking = (async () => {
      // attempts 只属于本次下载：每次检查开始先清掉（2026-11-28 实测 Bug 1：上次被拦的记录残留，界面叫用户去放行）。
      emit({ attempts: [], error: null, progress: null, ...(silent ? {} : { phase: 'checking' }) });
      manifest = null; plan = null; gen++;
      const fetchFn = resolveFetch(fetchImpl);
      checkAbort = new AbortController();
      let results = await checkManifests({ sources, fetchImpl: fetchFn, validate, signal: checkAbort.signal });
      if (checkAbort.signal.aborted) return emit({ phase: 'idle', error: null });
      const blockedOwn = results.find(r => r.blocked && !r.ok && isOwnUrl(r.url));
      if (blockedOwn && unblock && await tryUnblock(blockedOwn.url)) {
        results = await checkManifests({ sources, fetchImpl: fetchFn, validate, signal: checkAbort.signal });
        if (checkAbort.signal.aborted) return emit({ phase: 'idle', error: null });
        if (results.some(r => r.ok && r.id === blockedOwn.id)) { try { unblockPassed(); } catch (_) {} }
      }
      const checks = results.map(r => ({ id: r.id, name: r.name, ok: r.ok, version: r.ok ? r.manifest.version : null, reason: r.reason || null,
        ...(r.blocked ? { blocked: true, url: r.url } : {}) }));
      // 满血版有独立产品标识，误指向公司/公开频道时拒绝替换程序。
      const compatible = results.filter(r => r.ok && (!config?.product || r.manifest.product === config.product));
      const best = compatible.sort((a, b) => compareVersions(b.manifest.version, a.manifest.version))[0];
      if (!best) {
        const error = results.some(r => r.ok) ? '更新源的产品与当前版本不匹配，未执行更新' : results.some(r => /签名校验失败/.test(r.reason || '')) ? '更新源的版本清单签名校验没通过，为安全起见未执行更新' : '所有更新源都连不上，暂时查不到新版本';
        // 连不上但本机存过一份验过签的新版本清单：仍给出浏览器下载的入口（用户的浏览器可能连得上）。
        const cached = !silent && !results.some(r => r.ok) ? loadCachedManifest() : null;
        if (cached) {
          manifest = cached; confirmedIds = []; plan = computePlan(cached);
          if (plan.kind !== 'none') {
            const prev = state.browserFallback;
            let bf = makeBrowserFallback();
            if (bf && prev && watchStop && prev.sha256 === bf.sha256) bf = { ...bf, watching: prev.watching, dirs: prev.dirs, found: prev.found };
            else stopWatch();
            return emit({ phase: 'error', checks, checkedAt: new Date().toISOString(), error, latest: latestView(cached, '本机保存的版本清单'), plan: planView(plan), browserFallback: bf });
          }
          manifest = null; plan = null;
        }
        stopWatch();
        return emit({ phase: silent ? 'idle' : 'error', checks, checkedAt: new Date().toISOString(), error, silentFailure: silent, browserFallback: null });
      }
      manifest = best.manifest;
      confirmedIds = compatible.filter(r => compareVersions(r.manifest.version, manifest.version) === 0).map(r => r.id);
      if (signingKey && rawOf.has(manifest)) localImport.saveVerifiedManifest(dataDir, rawOf.get(manifest));
      plan = computePlan(manifest);
      // 浏览器兜底：同一个文件就保留正在盯的状态，换了文件就重来。
      const prev = state.browserFallback;
      let bf = plan.kind === 'none' ? null : makeBrowserFallback();
      if (bf && prev && watchStop && prev.sha256 === bf.sha256) bf = { ...bf, watching: prev.watching, dirs: prev.dirs, found: prev.found };
      else stopWatch();
      return emit({ phase: plan.kind === 'none' ? 'none' : 'available', checks, checkedAt: new Date().toISOString(), error: null,
        latest: latestView(manifest, best.name), plan: planView(plan), browserFallback: bf });
    })().catch(error => emit({ phase: silent ? 'idle' : 'error', error: `检查更新失败：${error.message}` }))
      .finally(() => { checking = null; checkAbort = null; });
    return checking;
  }

  async function tryUnblock(url) {
    try { return !!(await unblock(url)); }
    catch (error) { logger.warn?.('[app-update] 自动放行出错：', error.message); return false; }
  }

  // 下载失败时把代理状态记进更新日志（2026-11-29 定：只记录，不补试直连；不写密码）。
  async function logDownloadFailure(attempts) {
    let proxy = null;
    const url = (attempts || []).map(a => a.url).find(Boolean);
    if (resolveProxy && url) { try { proxy = redactProxy(await resolveProxy(url)); } catch (error) { proxy = `读取失败：${error.message}`; } }
    const line = JSON.stringify({ at: new Date().toISOString(), event: 'download-failed', version: manifest && manifest.version, proxy,
      attempts: (attempts || []).map(a => ({ id: a.id, status: a.status, reason: a.reason || null })) });
    try { const dir = path.join(dataDir, 'logs'); fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'app-update.log'), line + '\n', 'utf8'); } catch (_) {}
    logger.warn?.('[app-update] 下载失败，代理状态：', proxy);
  }

  // 下好的文件（网络或本地）→ 暂存 → ready。kind：'incremental' 解包写替换计划；'installer' 记下安装包路径。
  // m / asset：开始下载或导入时固定下来的清单与资产（下载、导入途中不受后来的检查影响）。
  function finishStaged({ file, kind, readySource, attempts, m, asset, extra = {} }) {
    try {
      if (kind === 'incremental') {
        if (!state.canApply) return emit({ phase: 'error', attempts, error: '开发运行的 Hub 不能自动替换程序文件，请用安装版', ...extra });
        staged = stageIncremental({ dataDir, payloadFile: file, resourcesDir: env.AI_HUB_UPDATE_RESOURCES || resourcesPath, version: m.version, from: currentVersion,
          exe: process.execPath, args: process.argv.slice(1), simulateFailure: env.AI_HUB_UPDATE_SIMULATE_FAILURE || null,
          elevateMode: env.AI_HUB_UPDATE_ELEVATE_MODE || null });
        fs.rmSync(file, { force: true });
      } else {
        // 完整安装包能否无人值守：安装目录不用授权就能写才算（个人安装）。装在 Program Files 的，静默升级会弹授权框。
        const dir = resDir();
        let unattended = false;
        try { unattended = !!(dir && canWriteDir(dir)); } catch (_) { unattended = false; }
        // 记住可信资产的身份（已验签清单里的大小和 sha256）：执行前要再核一次，防止核对后被换包。
        staged = { installer: file, asset: { bytes: asset.bytes, sha256: asset.sha256 }, version: m.version, unattended, needsAdmin: !!dir && !unattended };
      }
    } catch (error) {
      // 下载到解包之间程序文件被改动过（很少见）：让用户再检查一次，下一次会自动改用完整更新包。
      if (error.code === 'stale-local') return emit({ phase: 'error', attempts, ...extra,
        error: `本机程序文件在下载期间被改动过（${error.stale?.[0]?.path || '未知文件'}），请重新检查更新，这次会自动改用完整更新包` });
      return emit({ phase: 'error', attempts, ...extra, error: `更新包解开或校验失败：${error.message}` });
    }
    // 装在 Program Files 这类目录时，重启那一步 Windows 会弹一次管理员确认框：界面提前说一声（2026-10-30）。
    return emit({ phase: 'ready', attempts, readySource, needsAdmin: !!(staged && staged.needsAdmin), error: null, ...extra });
  }

  async function download() {
    if (darwinUpdateUnsupported) return emit({ phase: 'error', attempts: [], progress: null, error: DARWIN_UPDATE_HINT });
    if (!manifest || !plan || plan.kind === 'none') throw new Error('还没有可下载的新版本，请先检查更新');
    if (state.phase === 'downloading') return state;
    if (['ready', 'applying'].includes(state.phase)) return state;
    if (plan.portable) return emit({ phase: 'error', attempts: [], error: plan.reason });
    const m = manifest, kind = plan.kind === 'incremental' ? 'incremental' : 'installer';
    const asset = plan.asset;
    const p = stagingPaths(dataDir);
    const dest = path.join(p.downloads, asset.file);
    abort = new AbortController();
    if (!state.browserFallback) emit({ browserFallback: makeBrowserFallback() });
    emit({ phase: 'downloading', attempts: [], progress: { received: 0, total: asset.bytes }, error: null });
    let lastEmit = 0;
    const runDownload = () => (downloadRun = downloadWithFallback({ sources: orderedSources(), version: manifest.version, expect: asset, dest, fetchImpl: resolveFetch(fetchImpl), signal: abort.signal,
      onAttempt: attempts => emit({ attempts }),
      onProgress: progress => { const now = Date.now(); if (now - lastEmit > 200 || progress.received === progress.total) { lastEmit = now; emit({ progress }); } } }));
    let result;
    try {
      result = await runDownload();
      const blockedOwn = !result.ok && !result.cancelled && !localTakeover && (result.attempts || []).find(a => a.blocked && isOwnUrl(a.url));
      if (blockedOwn && unblock && await tryUnblock(blockedOwn.url)) { result = await runDownload(); if (result.ok) { try { unblockPassed(); } catch (_) {} } }
    } finally { abort = null; downloadRun = null; }
    // 下载途中浏览器下好的文件先被认出来了：由本地那一路接手，这里不再改状态。
    if (localTakeover) { localTakeover = false; return state; }
    if (!result.ok) {
      if (!result.cancelled) void logDownloadFailure(result.attempts);
      // 失败后 phase 保持 'error'，browserFallback 留着：界面据此给「用浏览器下载这个文件」。
      return emit({ phase: result.cancelled ? 'available' : 'error', attempts: result.attempts, progress: null,
        error: result.cancelled ? null : '所有下载源都失败了。可以重试（已下的部分会接着下），或改用浏览器下载这个文件，Hub 会自动认出。' });
    }
    return finishStaged({ file: dest, kind, readySource: result.source.name, attempts: result.attempts, m, asset });
  }

  // 用户点了「取消」：明确放弃这次下载，半截文件一起删掉。
  function cancel() {
    if (abort) abort.abort(Object.assign(new Error('已取消'), { discardPartial: true }));
    if (checkAbort) checkAbort.abort();
    return state;
  }

  // 认出一个可用的本地文件：复制进私有暂存区并再核一次，然后和网络下载走同一条路到 ready。
  async function takeLocal(match, ctx) {
    if (['ready', 'applying'].includes(state.phase) || !ctx || !ctx.manifest || ctx.gen !== gen) return state;
    setBf({ found: { path: match.path, status: 'verifying' } });
    // 网络下载还在跑：先停掉它（半截文件保留），由本地这一路接手。
    let tookOver = false;
    if (state.phase === 'downloading' && abort) {
      tookOver = true;
      localTakeover = true;
      abort.abort();
      try { await downloadRun; } catch (_) {}
      await Promise.resolve();
      localTakeover = false;
    }
    // 接手失败：不能停在「下载中」（网络那一路已经停了），回到 error，可以重试网络下载或重新选文件（v1.1.2 返工）。
    const giveUp = found => (tookOver
      ? emit({ phase: 'error', progress: null, error: '浏览器下载的文件没能用上，网络下载也已停下。可以点「重试」接着下载，或重新选择文件。',
        browserFallback: state.browserFallback ? { ...state.browserFallback, ...(found ? { found } : {}) } : state.browserFallback })
      : (found ? setBf({ found }) : state));
    const dest = path.join(stagingPaths(dataDir).downloads, match.asset.file);
    // 每次导入先复制到自己独有的临时文件（带代际号和随机后缀，扩展名不变），校验通过、确认没过期后才原子改名为最终文件（v1.1.2 返工 2）。
    // 过期的导入只删自己的临时文件，绝不碰共享的最终文件，也不碰别的导入的文件。
    const ext = path.extname(match.asset.file);
    const own = path.join(path.dirname(dest), `${path.basename(match.asset.file, ext)}.import-${ctx.gen}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    const dropOwn = () => { try { fs.rmSync(own, { force: true }); } catch (_) {} };
    try {
      await localImport.copyVerified(match.path, own, match.asset);
    } catch (error) {
      dropOwn();
      logger.warn?.('[app-update] 本地文件复制核对失败：', error.message);
      return giveUp({ path: match.path, status: 'mismatch', reason: 'corrupt', message: error.message });
    }
    if (ctx.gen !== gen || ['ready', 'applying'].includes(state.phase)) {
      dropOwn();
      return tookOver ? emit({ phase: manifest && plan && plan.kind !== 'none' ? 'available' : 'idle', progress: null }) : state;
    }
    try { await promote(own, dest, match.asset); }
    catch (error) { dropOwn(); return giveUp({ path: match.path, status: 'mismatch', reason: 'corrupt', message: error.message }); }
    // 改名要等一会儿（安全软件占着时重试）：期间若又被别的导入抢先，同样作废。
    if (ctx.gen !== gen || ['ready', 'applying'].includes(state.phase)) return state;
    stopWatch();
    try { fs.rmSync(dest + '.part', { force: true }); } catch (_) {}
    const found = { path: match.path, status: 'ok' };
    return finishStaged({ file: dest, kind: match.kind, readySource: READY_SOURCE_LOCAL, attempts: state.attempts || [], m: ctx.manifest, asset: match.asset,
      extra: { progress: null, browserFallback: { ...state.browserFallback, watching: false, found } } });
  }

  // 扫一遍要盯的目录：找到能用的就接手；否则只更新提示（还在下 / 不是本产品 / 坏了 / 旧版本）。同一时间只跑一轮。
  function scanNow({ since = null, dirs = null } = {}) {
    if (scanning) { rescan = true; return scanning; }
    scanning = (async () => {
      do {
        rescan = false;
        if (!manifest || ['ready', 'applying'].includes(state.phase)) return;
        const accept = acceptList();
        if (!accept.length) return;
        const ctx = snapshot();
        const r = await localImport.scanDirs({ dirs: dirs || (state.browserFallback && state.browserFallback.dirs) || currentDirs(), accept, version: ctx.manifest.version, hasher, since, cursor: scanCursor });
        if (ctx.gen !== gen) continue;
        if (r.match) { await takeLocal(r.match, ctx); return; }
        const cur = state.browserFallback && state.browserFallback.found;
        if (r.hint && state.browserFallback && (!cur || cur.path !== r.hint.path || cur.reason !== r.hint.reason || cur.status !== 'mismatch')) {
          setBf({ found: { path: r.hint.path, status: 'mismatch', reason: r.hint.reason } });
        }
      } while (rescan);
    })().catch(error => logger.warn?.('[app-update] 扫描下载目录出错：', error.message)).finally(() => { scanning = null; });
    return scanning;
  }

  function startWatch() {
    stopWatch();
    const dirs = currentDirs();
    const since = Date.now();
    watchStop = localImport.watchDirs({ dirs, intervalMs: watchIntervalMs, durationMs: watchDurationMs,
      onChange: () => { void scanNow({ since, dirs }); },
      onExpire: () => { watchStop = null; setBf({ watching: false }); } });
    setBf({ watching: true, dirs, found: null });
    return scanNow({ since, dirs });
  }

  // 「用浏览器下载这个文件」：打开直链，开始盯目录（60 分钟，到时自动停）。
  async function browserDownload({ sourceId } = {}) {
    if (['ready', 'applying'].includes(state.phase)) return view();
    if (!state.browserFallback) {
      if (!manifest || !plan || plan.kind === 'none') throw new Error('还没有可下载的新版本，请先检查更新');
      const bf = makeBrowserFallback();
      if (!bf) throw new Error(plan.portable ? plan.reason : '这一版没有可以用浏览器下载的文件');
      emit({ browserFallback: bf });
    }
    const urls = state.browserFallback.urls;
    const target = urls.find(u => u.sourceId === sourceId) || urls[0];
    if (target && openExternal) {
      try { await openExternal(target.url); }
      catch (error) { logger.warn?.('[app-update] 打开浏览器失败：', error.message); emit({ error: `没能打开浏览器（${error.message}），可以复制下面的链接到浏览器里打开` }); }
    }
    await startWatch();
    return view();
  }

  // 没检查过（或这次没连上）时，用本机存的已验签清单补上计划。
  function ensureManifestForLocal() {
    if (manifest && plan && plan.kind !== 'none') return true;
    const cached = loadCachedManifest();
    if (!cached) return false;
    manifest = cached; confirmedIds = []; plan = computePlan(cached);
    if (plan.kind === 'none') { manifest = null; plan = null; return false; }
    emit({ latest: latestView(cached, '本机保存的版本清单'), plan: planView(plan), browserFallback: makeBrowserFallback() });
    return true;
  }

  // 拖入或选择的文件：走同一条校验。
  async function importFile(file) {
    if (typeof file !== 'string' || !file.trim()) return view();
    if (['ready', 'applying'].includes(state.phase)) return view();
    if (!ensureManifestForLocal()) {
      emit({ error: '还不知道最新版本的校验信息，没法核对这个文件。请先点「检查更新」（需要能连上更新源一次）' });
      return view();
    }
    if (!state.browserFallback) emit({ browserFallback: makeBrowserFallback() });
    gen++;
    const ctx = snapshot();
    const full = path.resolve(file);
    localImport.rememberDir(dataDir, path.dirname(full));
    let st;
    try { st = fs.statSync(full); } catch (_) { st = null; }
    if (!st || !st.isFile()) { setBf({ found: { path: full, status: 'mismatch', reason: 'foreign', message: '文件不存在或不是普通文件' } }); return view(); }
    setBf({ found: { path: full, status: 'verifying' } });
    let r;
    try { r = await localImport.classifyFile(full, st, { accept: acceptList(), version: ctx.manifest.version, hasher, explicit: true }); }
    catch (error) { setBf({ found: { path: full, status: 'mismatch', reason: 'corrupt', message: error.message } }); return view(); }
    if (ctx.gen !== gen) return view();   // 核对期间计划换了：丢弃这次结果
    if (r && r.match) await takeLocal({ ...r.match, path: full }, ctx);
    else setBf({ found: { path: full, status: 'mismatch', reason: (r && r.hint) || 'foreign' } });
    return view();
  }

  async function pickLocalFile() {
    if (!pickFile) throw new Error('这个版本不支持选择文件');
    const dirs = (state.browserFallback && state.browserFallback.dirs) || currentDirs();
    const file = await pickFile({ defaultPath: dirs[0] || undefined });
    if (!file) return view();
    return importFile(file);
  }

  function setApplyOnQuit(on) {
    const value = !!on;
    try { fs.mkdirSync(path.dirname(settingsFile), { recursive: true }); fs.writeFileSync(settingsFile, JSON.stringify({ ...readSettings(), applyOnQuit: value }, null, 2), 'utf8'); }
    catch (error) { logger.warn?.('[app-update] 保存「退出时更新」开关失败：', error.message); }
    emit({ applyOnQuit: value });
    return view();
  }

  // 完整安装包静默参数（electron-builder NSIS，参照 HUB-H controller.js:355-363；队员版 NSIS 模板 isUpdated/isForceRun/isForAllUsers/isForCurrentUser 已核对）：
  // /S 不出向导；--updated 按升级处理、沿用原安装目录；按原来的安装方式指定 /allusers 或 /currentuser；relaunch 时 --force-run 装完重新打开。
  function installerArgs({ relaunch }) {
    const norm = p => path.resolve(String(p)).toLowerCase();
    const exe = norm(process.execPath || '');
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432].filter(Boolean).map(norm);
    const perMachine = roots.some(r => exe.startsWith(r + path.sep));
    return ['/S', '--updated', perMachine ? '/allusers' : '/currentuser', ...(relaunch ? ['--force-run'] : [])];
  }

  // 更新程序（替换脚本或安装等待脚本）启动失败：回到 ready，原因放进 applyCancelled.reason 和 error，可以再点一次。
  const helperFail = detail => `更新程序没能启动（${detail || '可能被安全软件或组策略拦截'}），Hub 没有退出，仍是当前版本。可以再点一次「立即重启」，或改用完整安装包更新。`;
  function backToReady(reason) {
    clearTimeout(applyPoll); applyPoll = null;
    return emit({ phase: 'ready', error: reason, applyCancelled: { at: new Date().toISOString(), reason } });
  }

  // 用户点「立即重启」：先启动一个隐藏的外部脚本，看到它留下「已开始」标记后才走正常、可取消的退出（界面刷新、会话排空）。
  // - 增量：替换脚本等本进程退出后替换文件；替换前核对暂存的新文件仍是解包时逐个核过的内容。
  // - 完整安装包（v1.1.2 返工，Codex P1）：不再先启动 Setup 再退出（NSIS 发现旧程序会直接强杀，抢在会话保存完之前）。
  //   改由安装等待脚本只等「当前这个 Hub」的进程号退出，再核一次大小和整包 sha256，然后静默启动 Setup；退出被取消时脚本看到放弃标记就结束，Setup 绝不启动。
  // 阶段不对时同步抛错（调用方据此报错）；之后的失败都变成界面状态，返回的 Promise 不会 reject。
  function apply() {
    if (darwinUpdateUnsupported) throw new Error(DARWIN_UPDATE_HINT);
    if (state.phase !== 'ready' || !staged) throw new Error('更新还没有下载好');
    const target = staged;
    emit({ phase: 'applying', applyCancelled: null, error: null });
    return startApply(target).catch(error => { logger.warn?.('[app-update] 开始更新出错：', error.message); return backToReady(helperFail(error.message)); });
  }
  async function startApply(target) {
    // 安装程序装完会拉起新程序、替换脚本换完文件也会拉起新程序：都给干净环境（工作目录明显异常时才换成安装目录）。
    let launch = null;
    try { launch = prepareLaunch(); } catch (error) { logger.warn?.('[app-update] 准备干净启动环境失败，按当前环境启动：', error.message); }
    let paths;
    if (target.installer) {
      // 执行前先在本进程核一次（给出人话）；真正启动 Setup 之前，等待脚本还会占着文件再核一次。
      let ok = false;
      try { ok = fs.statSync(target.installer).size === target.asset.bytes && (await sha256File(target.installer)) === target.asset.sha256; } catch (_) { ok = false; }
      if (staged !== target || state.phase !== 'applying') return state;
      if (!ok) {
        staged = null;
        return emit({ phase: 'error', error: '暂存的安装包不见了或和版本清单对不上（可能被安全软件删除、隔离或改动过），为安全起见没有安装。Hub 没有退出，请点「重试」重新下载。' });
      }
      paths = stageInstaller({ dataDir, installer: target.installer, asset: target.asset, version: target.version, from: currentVersion,
        args: installerArgs({ relaunch: true }), pid: process.pid }).paths;
      target.paths = paths;
    } else {
      paths = target.paths;
      try { fs.rmSync(paths.started, { force: true }); fs.rmSync(paths.cancel, { force: true }); } catch (_) {}
    }
    // spawn 的异步失败（cmd.exe 被策略拒绝、EACCES）同步绑定监听：回到 ready 说人话，不会变成未捕获异常。
    const onError = error => {
      logger.warn?.('[app-update] 更新程序启动失败：', error && error.message);
      if (staged === target && state.phase === 'applying') { try { fs.writeFileSync(paths.cancel, new Date().toISOString()); } catch (_) {} backToReady(helperFail(error && (error.code || error.message))); }
    };
    try { launchHelper(paths, { env: launch ? launch.env : env, spawnImpl, onError }); }
    catch (error) { return backToReady(helperFail(error.message)); }
    // 替换脚本被组策略（AllSigned、AppLocker）或杀软拦住时不会开始执行；先等它留下「已开始」标记再退出，
    // 等不到就不退出，如实告诉用户。留一个放弃标记，脚本晚到时看到就退出，不会过后再多开一个 Hub（HUB-H controller.js:671-687）。
    const startedAt = Date.now();
    clearTimeout(applyPoll);
    const poll = () => {
      applyPoll = null;
      if (state.phase !== 'applying' || staged !== target) return;
      let seen = false;
      try { seen = fs.existsSync(paths.started); } catch (_) {}
      if (seen) { try { app.quit(); } catch (error) { logger.warn?.('[app-update] 退出失败：', error.message); } return; }
      if (Date.now() - startedAt >= helperStartWaitMs) {
        try { fs.writeFileSync(paths.cancel, new Date().toISOString()); } catch (_) {}
        backToReady(helperFail('等了 ' + Math.round(helperStartWaitMs / 1000) + ' 秒没有开始，可能被安全软件或组策略拦截'));
        return;
      }
      applyPoll = setTimeout(poll, 50);
    };
    applyPoll = setTimeout(poll, 50);
    return state;
  }

  // 退出被取消后回到「已下载好」（参照 HUB-H controller.js:692-720）：点「立即重启」后 Hub 的退出被拦下（会话没收尾完等），
  // 留下放弃标记让替换脚本 / 安装等待脚本立即结束（安装程序绝不启动），界面回到 ready，可以再点「立即重启」。main.js 退出被取消时调用。
  function applyCancelled(reason = '') {
    if (state.phase !== 'applying' || !staged || !staged.paths) return state;
    clearTimeout(applyPoll); applyPoll = null;
    try { fs.writeFileSync(staged.paths.cancel, new Date().toISOString()); } catch (_) {}
    // 替换脚本放弃时可能写下「没有升级」的结果：本进程已经在界面上说了，不留到下次再报一遍。
    try { takeLastResult(dataDir); } catch (_) {}
    const why = String(reason || '').trim();
    return emit({ phase: 'ready', error: null, applyCancelled: { at: new Date().toISOString(),
      reason: `Hub 没有退出，这次没有升级${why ? `（${why}）` : ''}。新版本已经下好，处理完后再点「立即重启」即可。` } });
  }

  // 退出时自动更新没能启动：只记进 last-result（下次打开 Hub 时告诉用户），不抛异常。
  function recordQuitFailure(target, error) {
    logger.warn?.('[app-update] 退出时更新没能启动：', error && error.message);
    try {
      const p = stagingPaths(dataDir);
      fs.mkdirSync(p.root, { recursive: true });
      fs.writeFileSync(p.result, JSON.stringify({ ok: false, version: target.version || (target.plan && target.plan.version) || null, from: currentVersion, quiet: true, rolledBack: false,
        reason: `退出时自动更新没能启动（${(error && (error.code || error.message)) || '未知原因'}），没有替换任何文件。打开 Hub 后可以在更新里点「立即重启」再试`, at: new Date().toISOString() }), 'utf8');
    } catch (_) {}
  }

  // 退出时更新（默认开）：ready 时正常退出 Hub（main.js 在 will-quit 调用，此时会话已保存、排空），就按当前计划完成替换，不重新打开。
  // 完整安装包和「立即重启」走同一条路：安装等待脚本等本进程退出、核对整包 sha256 后静默安装（不带 --force-run）；
  // 要管理员授权（会弹 UAC）的这次不自动装，留到下次手动。
  function applyOnQuit() {
    if (!state.applyOnQuit || state.phase !== 'ready' || !staged || !state.canApply || staged.needsAdmin) return false;
    const target = staged;
    let paths;
    try {
      if (target.installer) {
        if (!target.unattended) return false;
        // 退出途中只同步核大小；整包 sha256 由等待脚本在启动 Setup 前占着文件再核一次。
        if (!fs.existsSync(target.installer) || fs.statSync(target.installer).size !== target.asset.bytes) return false;
        paths = stageInstaller({ dataDir, installer: target.installer, asset: target.asset, version: target.version, from: currentVersion,
          args: installerArgs({ relaunch: false }), pid: process.pid }).paths;
      } else {
        const planFile = target.paths.plan;
        const written = JSON.parse(fs.readFileSync(planFile, 'utf8'));
        // 多开时计划文件可能是另一个窗口写的：版本对不上就不动。
        if (target.plan && written.version !== target.plan.version) return false;
        fs.writeFileSync(planFile, JSON.stringify({ ...written, pid: process.pid, relaunch: false, quiet: true }, null, 2), 'utf8');
        try { fs.rmSync(target.paths.started, { force: true }); fs.rmSync(target.paths.cancel, { force: true }); } catch (_) {}
        paths = target.paths;
      }
      launchHelper(paths, { env, spawnImpl, onError: error => recordQuitFailure(target, error) });
      staged = null;
      return true;
    } catch (error) {
      recordQuitFailure(target, error);
      return false;
    }
  }

  function useConfig(next) {
    if (['downloading', 'ready'].includes(state.phase)) throw new Error('正在下载或已下载好别的版本，先完成或取消再换');
    sources = resolveSources(next, env); allowSame = !!(next && next.switchEdition);
    signingKey = next && typeof next.signingKey === 'string' ? next.signingKey : null;
    manifest = null; plan = null; confirmedIds = []; gen++;
    stopWatch();
    return emit({ phase: 'idle', sources: sources.map(s => ({ id: s.id, name: s.name })), latest: null, plan: null, error: null, attempts: [], browserFallback: null });
  }

  // 启动时：有缓存的已验签清单、且版本比当前新，就在下载目录里找一次（Hub 没开时用浏览器下好的、断网重启后都能认出）。
  async function startupScan() {
    if (state.phase !== 'idle' || checking || manifest) return state;
    const cached = loadCachedManifest();
    if (!cached) return state;
    manifest = cached; confirmedIds = []; plan = computePlan(cached);
    const ctx = snapshot();
    const accept = acceptList();
    const r = plan.kind === 'none' || !accept.length ? {} : await localImport.scanDirs({ dirs: currentDirs(), accept, version: cached.version, hasher, since: null, cursor: scanCursor });
    // 扫描期间用户已经检查过更新：以那次的结果为准。
    if (ctx.gen !== gen || manifest !== cached || state.phase !== 'idle') return state;
    if (!r.match) { manifest = null; plan = null; return state; }
    emit({ latest: latestView(cached, '本机保存的版本清单'), plan: planView(plan), browserFallback: makeBrowserFallback() });
    return takeLocal(r.match, ctx);
  }

  function startBackgroundChecks() {
    if (darwinUpdateUnsupported) return;   // macOS：不自动检查/下载 Windows 更新包
    scanTimer = setTimeout(() => { scanTimer = null; void startupScan().catch(error => logger.warn?.('[app-update] 启动时找已下好的更新包出错：', error.message)); },
      Number(env.AI_HUB_UPDATE_STARTUP_SCAN_DELAY_MS || STARTUP_SCAN_DELAY_MS));
    scanTimer.unref?.();
    if (!sources.length) return;
    timer = setTimeout(function tick() {
      void check({ silent: true });
      timer = setTimeout(tick, PERIODIC_CHECK_MS);
      timer.unref?.();
    }, Number(env.AI_HUB_UPDATE_STARTUP_DELAY_MS || STARTUP_CHECK_DELAY_MS));
    timer.unref?.();
  }

  function dismissLastResult() { delete state.lastResult; return state; }

  return { check, download, cancel, apply, applyCancelled, applyOnQuit, setApplyOnQuit, browserDownload, importFile, pickFile: pickLocalFile, startupScan,
    getState: () => state, view, startBackgroundChecks, useConfig, dismissLastResult, lastResult: () => lastResult,
    dispose: () => { clearTimeout(timer); clearTimeout(scanTimer); clearTimeout(applyPoll); stopWatch(); if (abort) abort.abort(); if (checkAbort) checkAbort.abort(); } };
}

// { mode:'auto' } 有在途问题时回 needsConfirm；'wait' 答完再重启；'now' 立即重启（在途的记下、重启后接着做）；'cancel' 取消等待。
function registerAppUpdateIpc(ipcMain, controller, { gate = null } = {}) {
  const current = () => (controller.view ? controller.view() : controller.getState());
  ipcMain.handle('app-update:get-state', () => current());
  ipcMain.handle('app-update:check', () => controller.check({ silent: false }));
  ipcMain.handle('app-update:download', () => controller.download());
  ipcMain.handle('app-update:cancel', () => controller.cancel());
  ipcMain.handle('app-update:apply', (_e, opts) => {
    const mode = opts && ['auto', 'wait', 'now', 'cancel'].includes(opts.mode) ? opts.mode : 'auto';
    const viaGate = gate && typeof gate.apply === 'function' ? gate.apply({ mode }) : null;
    if (viaGate) return viaGate;
    if (mode === 'cancel') return current();
    return controller.apply();
  });
  ipcMain.handle('app-update:dismiss-result', () => controller.dismissLastResult());
  // v1.1.2 浏览器下载兜底：四个入口都返回最新 state。
  ipcMain.handle('app-update:browser-download', (_e, opts) => controller.browserDownload({ sourceId: opts && typeof opts.sourceId === 'string' ? opts.sourceId : undefined }));
  ipcMain.handle('app-update:import-file', (_e, opts) => controller.importFile(opts && typeof opts.path === 'string' ? opts.path : ''));
  ipcMain.handle('app-update:pick-file', () => controller.pickFile());
  ipcMain.handle('app-update:set-apply-on-quit', (_e, opts) => controller.setApplyOnQuit(!!(opts && opts.on)));
}

module.exports = { createAppUpdateController, registerAppUpdateIpc, resolveSources, redactProxy };
