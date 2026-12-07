'use strict';
// 多源下载（2026-10-13，公司版一键更新；2026-11-29 v1.1.2 加断点续传）：按顺序一个源一个源地试，每个源下完都核对大小和 sha256，
// GitHub 能直下约 2 MB/s；所以拦截页要能认出来并说人话。网络走调用方给的 fetch（Electron 的
// net.fetch 跟系统代理）。
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');

const IDLE_TIMEOUT_MS = 20000;
const CONNECT_TIMEOUT_MS = 15000;
const MANIFEST_TIMEOUT_MS = 10000;

function fmtBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function fileUrl(source, version, file) {
  return String(source.files || '').replace('{version}', version) + encodeURIComponent(file);
}

function looksLikeWebPage(contentType, head) {
  if (/text\/html|text\/plain|application\/xhtml/i.test(String(contentType || ''))) return true;
  const s = head ? head.toString('utf8', 0, Math.min(head.length, 256)).trimStart().toLowerCase() : '';
  return s.startsWith('<!doctype') || s.startsWith('<html') || s.startsWith('<?xml') || s.startsWith('<head');
}

function reasonOf(error) {
  if (!error) return '未知错误';
  if (error.reason) return error.reason;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return '连接超时';
  const msg = String(error.message || error);
  // 中途断开（2026-11-28 实测界面原样显示 net::ERR_CONTENT_LENGTH_MISMATCH）：说人话。已下多少由 downloadOne 补上。
  if (/ERR_CONTENT_LENGTH_MISMATCH|ERR_HTTP2_PROTOCOL_ERROR|ERR_INCOMPLETE_CHUNKED_ENCODING|ERR_CONNECTION_CLOSED/i.test(msg)) return `下载到一半连接断了，重试会接着下（${(msg.match(/(net::)?ERR_[A-Z0-9_]+/) || [msg])[0]}）`;
  if (/ENOTFOUND|ERR_NAME_NOT_RESOLVED/i.test(msg)) return '找不到服务器（域名解析失败），可能需要代理或网络不通';
  if (/ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(msg)) return '服务器拒绝连接';
  if (/ECONNRESET|ERR_CONNECTION_RESET|socket hang up/i.test(msg)) return '连接被中断（可能被代理或防火墙重置）';
  if (/certificate|CERT_|SSL/i.test(msg)) return '证书校验失败（可能被网络代理拦截了加密连接）';
  if (/ERR_PROXY|proxy/i.test(msg)) return '代理连接失败';
  if (/ERR_INTERNET_DISCONNECTED|ENETUNREACH/i.test(msg)) return '网络不通';
  return msg.slice(0, 160);
}

const fail = reason => Object.assign(new Error(reason), { reason });
// （2026-10-14 用户）。标上 blocked，界面据此给出网址让用户自己去放行。
const blockedFail = reason => Object.assign(new Error(reason), { reason, blocked: true });

// 带「连接超时」：拿到响应头之前最多等 CONNECT_TIMEOUT_MS。
async function openResponse(fetchImpl, url, signal, timeoutMs, headers = null) {
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => ac.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), timeoutMs);
  try {
    return { response: await fetchImpl(url, { signal: ac.signal, cache: 'no-store', redirect: 'follow', ...(headers ? { headers } : {}) }), controller: ac };
  } catch (error) {
    if (signal && signal.aborted) throw fail('已取消');
    throw fail(error && (error.name === 'AbortError' || error.name === 'TimeoutError') ? `${Math.round(timeoutMs / 1000)} 秒内没有连上服务器` : reasonOf(error));
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// 查版本：各源并行取清单，返回每个源的结果和版本最高的那份。
async function checkManifests({ sources, fetchImpl, validate, timeoutMs = MANIFEST_TIMEOUT_MS, signal }) {
  const results = await Promise.all(sources.map(async source => {
    const startedAt = Date.now(), controller = new AbortController();
    let response, timer, timedOut = false, rejectStop;
    const stopped = new Promise((_, reject) => { rejectStop = reject; });
    const onAbort = () => { controller.abort(); rejectStop(fail('已取消')); };
    const assertActive = () => {
      if (signal?.aborted) throw fail('已取消');
      if (timedOut || Date.now() - startedAt >= timeoutMs) throw fail(`版本清单读取超时（${timeoutMs / 1000} 秒内未完成）`);
    };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    timer = setTimeout(() => {
      timedOut = true; controller.abort();
      rejectStop(fail(`版本清单读取超时（${timeoutMs / 1000} 秒内未完成）`));
    }, timeoutMs);
    try {
      // 清单期限覆盖响应头、正文和校验；不能在刚收到响应头时就撤掉计时器。
      const manifest = await Promise.race([stopped, (async () => {
        assertActive();
        response = await fetchImpl(source.manifest, { signal: controller.signal, cache: 'no-store', redirect: 'follow' });
        if (!response.ok) throw fail(response.status === 404 ? '源上还没有版本清单（HTTP 404）' : `服务器返回 HTTP ${response.status}`);
        const text = await response.text();
        assertActive();
        if (looksLikeWebPage(response.headers && response.headers.get && response.headers.get('content-type'), Buffer.from(text.slice(0, 256)))) throw blockedFail(`收到的是网页（${fmtBytes(Buffer.byteLength(text))}）而不是版本清单，可能被网络代理拦截`);
        let checked;
        try { checked = await validate(JSON.parse(text)); } catch (error) { throw fail(`版本清单无效：${error.message}`); }
        assertActive();
        return checked;
      })()]);
      return { id: source.id, name: source.name, ok: true, manifest, ms: Date.now() - startedAt };
    } catch (error) {
      return { id: source.id, name: source.name, ok: false, reason: signal?.aborted ? '已取消' : timedOut ? `版本清单读取超时（${timeoutMs / 1000} 秒内未完成）` : reasonOf(error), blocked: !!error.blocked, url: source.manifest, ms: Date.now() - startedAt };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      controller.abort();
      // 非成功 HTTP 或校验失败也要关流；取消本身不能再把源的期限拖住。
      try { void response?.body?.cancel().catch(() => {}); } catch (_) {}
    }
  }));
  return results;
}

// 流式算 sha256（把文件前 bytes 个字节喂进 hash）：续传时补算已收部分、核对本机已有文件，都不一次读进内存。
function hashPrefix(file, bytes, hash) {
  return new Promise((resolve, reject) => {
    if (!bytes) { resolve(hash); return; }
    const rs = fs.createReadStream(file, { start: 0, end: bytes - 1 });
    rs.on('data', b => hash.update(b));
    rs.on('end', () => resolve(hash));
    rs.on('error', reject);
  });
}
async function sha256File(file) {
  const size = fs.statSync(file).size;
  return (await hashPrefix(file, size, createHash('sha256'))).digest('hex');
}

// 本机已经有一份大小和 sha256 都对得上的文件：直接用，不再下（参照 HUB-H downloader.js alreadyComplete，2026-11-16 用户反馈：
// 上次下好后改名失败、或安装包已下好但还没装，重试时不用再下一遍）。
async function alreadyComplete(file, expect) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size !== expect.bytes) return false;
    return (await sha256File(file)) === expect.sha256;
  } catch (_) { return false; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);
// .part 核对通过后改名为正式文件。安全软件会在新写好的文件上短暂持有句柄，或同名旧文件还被占用，改名报 EPERM/EBUSY
// （参照 HUB-H downloader.js promote）。只在失败时才等一等重试、清掉旧的同名文件，正常情况一次就过。
async function promote(part, dest, expect, { tries = 6, waitMs = 300 } = {}) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(part, dest); return; }
    catch (error) {
      if (!LOCKED.has(error.code)) throw error;
      if (await alreadyComplete(dest, expect)) { try { fs.rmSync(part, { force: true }); } catch (_) {} return; }
      if (i >= tries - 1) throw fail('文件已下好并核对无误，但没法放到位（多半是安全软件正在扫描）。请稍等一分钟再点重试，已下好的部分会保留');
      try { fs.rmSync(dest, { force: true }); } catch (_) {}
      await sleep(waitMs * (i + 1));
    }
  }
}

// 中途断开（net::ERR_CONTENT_LENGTH_MISMATCH 这类）：说人话，并告诉用户已下的部分会保留。
function midBreak(have, error) {
  const raw = error ? (String(error.message || error).match(/net::ERR_[A-Z0-9_]+|ERR_[A-Z0-9_]+|E[A-Z]{4,}/) || [])[0]
    || (error.cause && error.cause.code) || '' : '';
  return fail(`下载到一半连接断了（已下 ${fmtBytes(have)}，重试会接着下）${raw ? `（${raw}）` : ''}`);
}

// 用户点了「取消」：abort 时带上 discardPartial，半截文件一并删掉（退出 Hub、换源等其他中止都保留，下次接着下）。
const discardRequested = signal => !!(signal && signal.aborted && signal.reason && signal.reason.discardPartial);

// 从一个源下一个文件到 dest。断点续传（v1.1.2）：半截文件留在 .part；再下时带 Range 从已收处接着要，
// 服务器回 206 就接着写，回 200 就从头写；最后照样核对整包 sha256，核对通过才改名。
async function downloadOne({ source, url, expect, dest, fetchImpl, signal, onProgress, idleTimeoutMs, connectTimeoutMs }) {
  const part = dest + '.part';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let have = 0;
  try { have = fs.statSync(part).size; } catch (_) { have = 0; }
  if (have >= expect.bytes) {
    // 上次已经收满但没能改名：核对通过就直接用；不对就清掉从头下。
    if (have === expect.bytes && (await sha256File(part)) === expect.sha256) { await promote(part, dest, expect); return { bytes: 0, ms: 0, reused: true }; }
    fs.rmSync(part, { force: true }); have = 0;
  }
  const { response, controller } = await openResponse(fetchImpl, url, signal, connectTimeoutMs, have > 0 ? { Range: `bytes=${have}-` } : null);
  const header = name => (response.headers && response.headers.get ? response.headers.get(name) : null);
  const dropBody = async () => { try { await response.body?.cancel(); } catch (_) {} };
  if (response.status === 416) {
    await dropBody(); fs.rmSync(part, { force: true });
    throw fail('服务器不接受接着下（HTTP 416），已清掉半截文件，重试会从头下');
  }
  if (!response.ok) {
    await dropBody();
    throw fail(response.status === 404 ? '源上没有这个文件（HTTP 404）' : `服务器返回 HTTP ${response.status}`);
  }
  const resumed = have > 0 && response.status === 206;
  if (resumed) {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(header('content-range') || ''));
    if (!m || Number(m[1]) !== have || (m[3] !== '*' && Number(m[3]) !== expect.bytes)) {
      await dropBody(); fs.rmSync(part, { force: true });
      throw fail('服务器接着下的位置对不上，已清掉半截文件，重试会从头下');
    }
  } else have = 0;
  const contentType = header('content-type') || '';
  const declared = Number(header('content-length'));
  const remaining = expect.bytes - have;
  const startedAt = Date.now();
  // 不读完也知道不对：大小差得多且像网页，多半是代理返回的拦截页。顺手读一点内容判断。此时还没碰 .part，已收的半截保留。
  if (Number.isFinite(declared) && declared > 0 && declared !== remaining && (declared < 64 * 1024 || looksLikeWebPage(contentType, null))) {
    let text;
    try { text = Buffer.from(await response.arrayBuffer()); } finally { await dropBody(); }
    if (looksLikeWebPage(contentType, text)) throw blockedFail(`收到 ${fmtBytes(text.length)} 的网页而不是更新包，可能被网络代理拦截`);
    throw fail(`文件大小不对：应为 ${fmtBytes(remaining)}，服务器给的是 ${fmtBytes(declared)}`);
  }
  if (!response.body || typeof response.body.getReader !== 'function') throw fail('服务器没有返回文件内容');
  const hash = createHash('sha256');
  if (resumed) await hashPrefix(part, have, hash);
  const out = fs.openSync(part, resumed ? 'a' : 'w');
  let received = have, head = null, idleTimer = null, idleHit = false, reader = null, renamed = false, closed = false, discard = false;
  // openResponse 只把取消信号接到「拿到响应头」为止；下载正文期间也要能取消（2026-10-22 修）。
  const onAbort = () => controller.abort();
  if (signal) { if (signal.aborted) controller.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  let lastTick = startedAt, lastBytes = have, speed = 0;
  const armIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { idleHit = true; controller.abort(); }, idleTimeoutMs); };
  try {
    if (resumed && onProgress) onProgress({ sourceId: source.id, sourceName: source.name, received, total: expect.bytes, speed: 0, etaSec: null, resumedFrom: have });
    reader = response.body.getReader();
    armIdle();
    for (;;) {
      let chunk;
      try { chunk = await reader.read(); }
      catch (error) {
        if (signal && signal.aborted) throw fail('已取消');
        if (idleHit) throw fail(`连续 ${Math.round(idleTimeoutMs / 1000)} 秒没有收到数据${received ? `（已下 ${fmtBytes(received)}，重试会接着下）` : ''}`);
        throw midBreak(received, error);
      }
      if (chunk.done) break;
      const buf = Buffer.from(chunk.value);
      if (!head) head = buf.subarray(0, 256);
      received += buf.length;
      if (received > expect.bytes) { discard = true; throw fail(`收到的内容比应有的 ${fmtBytes(expect.bytes)} 还大，已停止`); }
      hash.update(buf);
      fs.writeSync(out, buf);
      armIdle();
      const now = Date.now();
      if (now - lastTick >= 250 || received === expect.bytes) {
        const inst = (received - lastBytes) / Math.max(0.001, (now - lastTick) / 1000);
        speed = speed ? speed * 0.7 + inst * 0.3 : inst;
        lastTick = now; lastBytes = received;
        onProgress && onProgress({ sourceId: source.id, sourceName: source.name, received, total: expect.bytes, speed,
          etaSec: speed > 0 ? Math.max(0, Math.round((expect.bytes - received) / speed)) : null });
      }
    }
    // 取消信号落在「读完最后一块」之后也不能转正：用户点了取消就当这次没下过。
    if (signal && signal.aborted) throw fail('已取消');
    if (received !== expect.bytes) {
      if (!resumed && received < 64 * 1024 && looksLikeWebPage(contentType, head)) { discard = true; throw blockedFail(`收到 ${fmtBytes(received)} 的网页而不是更新包，可能被网络代理拦截`); }
      throw midBreak(received, null);
    }
    if (hash.digest('hex') !== expect.sha256) { discard = true; throw fail('文件校验不一致（内容在传输中被改动或源上的文件不对）'); }
    // 先关句柄再改名（参照 HUB-H :249）。
    fs.closeSync(out); closed = true;
    await promote(part, dest, expect);
    renamed = true;
    return { bytes: received - have, resumedFrom: have, ms: Date.now() - startedAt };
  } finally {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener('abort', onAbort);
    // 没读完的响应体要显式取消，否则连接会挂到回收（换源重试时叠加）。
    try { await reader?.cancel(); } catch (_) {}
    if (!closed) { try { fs.closeSync(out); } catch (_) {} }
    // 断线、卡住、换源都保留 .part，下次接着下；内容已经确定是坏的（校验不符、超长、拦截页）或用户点了取消才删。
    if (!renamed && (discard || discardRequested(signal))) { try { fs.rmSync(part, { force: true }); } catch (_) {} }
  }
}

// 按顺序逐个源下载，任何一个成功就停。attempts 记下每个源的结果（成功/失败 + 原因），给界面显示。
// 各源下的是同一个文件（大小和 sha256 都由清单定），所以主线断在 40% 时，备用线也从 40% 接着下。
async function downloadWithFallback({ sources, version, expect, dest, fetchImpl, signal, onProgress, onAttempt,
  idleTimeoutMs = IDLE_TIMEOUT_MS, connectTimeoutMs = CONNECT_TIMEOUT_MS }) {
  const attempts = [];
  if (await alreadyComplete(dest, expect)) return { ok: true, reused: true, source: { id: 'local', name: '本机已下好的文件' }, attempts };
  for (const source of sources) {
    if (signal && signal.aborted) break;
    const url = fileUrl(source, version, expect.file);
    const attempt = { id: source.id, name: source.name, url, status: 'downloading', startedAt: Date.now() };
    attempts.push(attempt);
    onAttempt && onAttempt(attempts.map(a => ({ ...a })));
    try {
      const r = await downloadOne({ source, url, expect, dest, fetchImpl, signal, onProgress, idleTimeoutMs, connectTimeoutMs });
      Object.assign(attempt, { status: 'ok', bytes: r.bytes, ms: r.ms, ...(r.resumedFrom ? { resumedFrom: r.resumedFrom } : {}) });
      onAttempt && onAttempt(attempts.map(a => ({ ...a })));
      return { ok: true, source: { id: source.id, name: source.name }, attempts };
    } catch (error) {
      Object.assign(attempt, { status: signal && signal.aborted ? 'cancelled' : 'failed', reason: reasonOf(error), blocked: !!error.blocked, ms: Date.now() - attempt.startedAt });
      onAttempt && onAttempt(attempts.map(a => ({ ...a })));
      if (signal && signal.aborted) break;
    }
  }
  if (discardRequested(signal)) { try { fs.rmSync(dest + '.part', { force: true }); } catch (_) {} }
  return { ok: false, cancelled: !!(signal && signal.aborted), attempts };
}

module.exports = { checkManifests, downloadWithFallback, fileUrl, looksLikeWebPage, reasonOf, fmtBytes, sha256File, alreadyComplete, promote };
