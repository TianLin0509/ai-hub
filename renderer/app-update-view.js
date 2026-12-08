'use strict';
// 更新弹窗的内容（2026-11-29，v1.1.2 更新兜底）：只把状态翻成 HTML，不碰 DOM、不调 IPC，单测直接调用。
// 接线（弹窗、按钮、拖入、红点）在 renderer/app-update.js；状态字段按 plan/01-v1.1.2-更新兜底合同.md：
// - attempts 只属于本次下载、checks 只属于本次检查：界面只画当前这一轮的结果，不残留上一轮的放行框；
// - 下载失败且有 browserFallback：主按钮换成「用浏览器下载这个文件」，写清文件名、大小、会去哪些目录找，
//   另有「已下载？选择文件」和拖入区；认出 → 校验 → 已就绪，「退出 Hub 时自动更新」开关；
// - 「打开下载页」主线、备用线都给，作为最后入口。
// 文案用人话：原因里夹带的英文错误码（net::ERR_…、ECONNRESET 之类）不直接给人看。

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const mb = n => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round((n || 0) / 1024))} KB`;
const eta = s => s == null ? '' : s >= 60 ? `剩余约 ${Math.ceil(s / 60)} 分钟` : `剩余约 ${Math.max(1, s)} 秒`;
const CJK = /[一-鿿]/;
const CODE_RE = /[（(]?\s*(?:net::)?\b(?:ERR_[A-Z0-9_]+|E[A-Z]{3,}(?:_[A-Z]+)*)\b\s*[)）]?/g;
const IPC_PREFIX = /^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/i;

// 原因文字给人看：中文原因去掉夹带的错误码；整句都是英文的（底层报错没翻译），换成一句通用的人话。
function plainReason(text, fallback = '网络连接出错') {
  const raw = String(text == null ? '' : text).trim().replace(IPC_PREFIX, '');
  if (!raw) return fallback;
  if (!CJK.test(raw)) return fallback;
  const cleaned = raw.replace(CODE_RE, '').replace(/[：:]\s*$/, '').replace(/\s{2,}/g, ' ').trim();
  return cleaned || fallback;
}

// 认错了文件：四类原因各一句话（合同：还在下载、不是本产品、文件损坏、版本更旧）。
// reason 可以是代码，也可以是主进程已经写好的中文句子（原样显示，只去掉错误码）。
const MISMATCH = [
  { kind: 'downloading', re: /^(downloading|incomplete|partial|size|in-progress)$/i, text: ctx => ctx.watching
    ? '找到的文件还没下完（大小不够）。浏览器下完后 Hub 会自动再认一次，不用管它。'
    : '这个文件还没下完（大小不够），没有使用。等浏览器下完后，再把它拖进来或重新选择。' },
  { kind: 'foreign', re: /^(foreign|not-product|product|unknown|not-ours|wrong-product)$/i, text: ctx => `这个文件不是「${ctx.productName}」的更新包，没有使用。请用上面的按钮下载 ${ctx.file || '更新包'}。` },
  { kind: 'corrupt', re: /^(corrupt|sha256|hash|damaged|checksum)$/i, text: () => '文件大小对得上，但内容和官方发布的不一致（多半是下载时损坏了），没有使用。请删掉它，再点上面的按钮重新下载。' },
  { kind: 'older', re: /^(older|stale|old|old-version|outdated)$/i, text: ctx => `这是旧版本的更新包，不是这次要装的 v${ctx.version || ''}。请下载 ${ctx.file || '新版本的更新包'}。` },
];
function mismatchInfo(reason, ctx = {}) {
  const raw = String(reason == null ? '' : reason).trim();
  const hit = MISMATCH.find(m => m.re.test(raw));
  // 主进程补充的中文说明比通用文案准（例如「文件已下好并核对无误，但没法放到位」不是下载损坏）。
  if (hit && ctx.message && CJK.test(String(ctx.message))) return { kind: hit.kind, text: plainReason(ctx.message) };
  if (hit) return { kind: hit.kind, text: hit.text(ctx) };
  if (CJK.test(raw)) return { kind: 'other', text: plainReason(raw) };
  return { kind: 'other', text: `这个文件和官方发布的 v${ctx.version || ''} 不一致，没有使用。请从下载页重新下载 ${ctx.file || '更新包'}。` };
}

// 两条线的下载页（目录首页）：只认队员版的目录布局「…/hub-update/<目录>/v<版本>/<文件>」，去掉「v<版本>/<文件>」得到。
// 别的发行版（公开版的 GitHub Releases、公司成员版的下载页）直链布局不同，硬推会得到打不开的地址：返回空，界面退回原来的
// 「打开发布页手动下载」（releasePage）。2026-11-29 返工 1。
const HUB_UPDATE_FILE = /^(https?:\/\/[^/]+\/hub-update\/[sf]-[a-f0-9]{32}\/)v\d+\.\d+\.\d+\/[^/]+$/i;
function linePages(state) {
  const pages = [], seen = new Set();
  const names = new Map((state.sources || []).map(s => [s.id, s.name]));
  const urls = (state.browserFallback && Array.isArray(state.browserFallback.urls)) ? state.browserFallback.urls : [];
  const ordered = [...urls].sort((a, b) => (state.sources || []).findIndex(s => s.id === a.sourceId) - (state.sources || []).findIndex(s => s.id === b.sourceId));
  for (const u of ordered) {
    const m = HUB_UPDATE_FILE.exec(String(u.url || ''));
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]); pages.push({ name: u.name || names.get(u.sourceId) || '下载页', url: m[1] });
  }
  return pages;
}

function pageLinks(state) {
  const pages = linePages(state);
  if (pages.length) return `<span class="au-pages">都不行就打开下载页：${pages.map(p => `<a href="#" data-au="page" data-url="${esc(p.url)}">${esc(p.name)}</a>`).join('<i>·</i>')}</span>`;
  return /^https?:\/\//i.test(String(state.releasePage || '')) ? '<button class="au-btn" data-au="manual">打开发布页手动下载</button>' : '';
}

// 免安装版遇到要换运行库（plan.portable）：自动下载和浏览器下载都用不上，主按钮直接是下载页（P2-3）。
function pageButton(state) {
  const pages = linePages(state);
  if (pages.length) return `<button class="au-btn primary" data-au="page" data-url="${esc(pages[0].url)}">打开下载页</button>`;
  return /^https?:\/\//i.test(String(state.releasePage || '')) ? '<button class="au-btn primary" data-au="manual">打开下载页</button>' : '';
}

function sourceRows(state) {
  const attempts = state.attempts || [];
  const byId = new Map(attempts.map(a => [a.id, a]));
  return (state.sources || []).map(s => {
    const a = byId.get(s.id);
    const status = !a ? 'idle' : a.status;
    const text = !a ? (state.phase === 'downloading' ? '排队中（前一条线失败才会用）' : '未使用')
      : a.status === 'ok' ? `下载完成并校验通过 · ${mb(a.bytes)} · ${(a.ms / 1000).toFixed(1)} 秒`
      : a.status === 'downloading' ? '正在下载…'
      : a.status === 'cancelled' ? '已取消' : `失败：${plainReason(a.reason)}`;
    return `<li class="${esc(status)}" data-source="${esc(s.id)}"><span class="au-src">${esc(s.name)}</span><span class="au-st">${esc(text)}</span></li>`;
  }).join('');
}

function checkRows(state) {
  return (state.checks || []).map(c => `<li class="${c.ok ? 'ok' : 'failed'}" data-source="${esc(c.id)}"><span class="au-src">${esc(c.name)}</span>`
    + `<span class="au-st">${c.ok ? `可用，最新 v${esc(c.version)}` : `连不上：${esc(plainReason(c.reason))}`}</span></li>`).join('');
}

function blockedRows(rows) {
  const seen = new Map();
  for (const row of rows || []) if (row && row.blocked && /^https?:\/\//i.test(String(row.url || ''))) seen.set(row.id, { name: row.name, url: row.url });
  return [...seen.values()];
}

function allowBox(rows, { primary = true, file = false } = {}) {
  return rows.map(r => `<div class="au-allow" data-allow-source="${esc(r.name)}"><b>「${esc(r.name)}」被网络拦截了，可以手动放行</b>`
    + `<ol><li>点「打开网页放行」，会用浏览器打开下面这个网址；</li><li>在打开的网页上点「允许」${file ? '（之后浏览器若开始下载文件，取消即可）' : ''}；</li><li>回到这里点「重新检查」。</li></ol>`
    + `<code class="au-allow-url">${esc(r.url)}</code>`
    + `<div class="au-allow-actions"><button class="au-btn" data-au="allow-open" data-url="${esc(r.url)}">打开网页放行</button>`
    + `<button class="au-btn" data-au="allow-copy" data-url="${esc(r.url)}">复制网址</button>`
    + `<button class="au-btn${primary ? ' primary' : ''}" data-au="retry">重新检查</button></div></div>`).join('');
}

// 界面上可以放行的网址（app-update.js 打开 / 复制前核对，只放行界面上列出的）。
function allowUrls(state) {
  const rows = state.phase === 'error' && (state.attempts || []).length ? state.attempts : state.checks;
  return blockedRows(rows).map(r => r.url);
}

const NOTES_MAX = 6;
function notesList(latest) {
  const notes = (latest && Array.isArray(latest.notes)) ? latest.notes : [];
  if (!notes.length) return '';
  const shown = notes.slice(0, NOTES_MAX).map(n => `<li>${esc(n)}</li>`).join('');
  const more = notes.length > NOTES_MAX ? `<li class="au-more">另有 ${notes.length - NOTES_MAX} 条，见下载页「本版更新」</li>` : '';
  return `<div class="au-section">本次更新</div><ul class="au-notes">${shown}${more}</ul>`;
}

function dirsText(dirs) {
  const list = (Array.isArray(dirs) ? dirs : []).filter(Boolean);
  if (!list.length) return '浏览器默认的「下载」文件夹';
  const shown = list.slice(0, 3).map(d => `<code title="${esc(d)}">${esc(d)}</code>`).join('、');
  return list.length > 3 ? `${shown} 等 ${list.length} 处` : shown;
}

// 下载失败后的「换个办法」：浏览器下载 + 自动认出；认出 / 校验中 / 认错了各有一行状态。
function fallbackBlock(state, ctx) {
  const bf = state.browserFallback;
  const latest = state.latest || {};
  const urls = Array.isArray(bf.urls) ? bf.urls : [];
  const found = bf.found || null;
  const file = bf.file || (state.plan && state.plan.file) || '';
  const bytes = bf.bytes || (state.plan && state.plan.bytes) || 0;
  let status = '';
  if (found && found.status === 'verifying') {
    status = `<div class="au-msg info" data-au-found="verifying"><span class="au-spin"></span>找到了 <code title="${esc(found.path)}">${esc(baseName(found.path))}</code>，正在核对是不是官方发布的 v${esc(latest.version)}…</div>`;
  } else if (found && found.status === 'mismatch') {
    const info = mismatchInfo(found.reason, { productName: ctx.productName, version: latest.version, file, watching: !!bf.watching, message: found.message });
    status = `<div class="au-msg warn" data-au-found="mismatch" data-kind="${esc(info.kind)}"><b>认出的文件没法用：</b>${esc(info.text)}`
      + `${found.path ? `<br><small>文件：<code title="${esc(found.path)}">${esc(found.path)}</code></small>` : ''}</div>`;
  } else if (bf.watching) {
    status = `<div class="au-msg info" data-au-watching><span class="au-spin"></span>已在浏览器里开始下载。下完不用管，Hub 会自动认出并装好（最多等 60 分钟）。</div>`;
  }
  const others = urls.slice(1).map(u => `<a href="#" data-au="browser-download" data-source="${esc(u.sourceId)}">换「${esc(u.name)}」下载</a>`).join('<i>·</i>');
  const main = urls.length
    ? `<button class="au-btn primary au-big" data-au="browser-download" data-source="${esc(urls[0].sourceId)}">${bf.watching ? '再用浏览器下载一次' : '用浏览器下载这个文件'}</button>`
    : '';
  return `<div class="au-fallback" data-au-fallback>`
    + `<div class="au-fb-head"><b>换个办法：用浏览器下载</b><span>只需一步</span></div>`
    + `<div class="au-fb-file"><span>文件</span><code>${esc(file)}</code><span class="au-fb-size">${bytes ? mb(bytes) : ''}</span></div>`
    + `<div class="au-fb-row">${main}<div class="au-fb-tip"><b>下完不用管，Hub 会自动认出。</b>会在这些位置找：${dirsText(bf.dirs)}。`
    + `浏览器若先弹出网络拦截提示页，点「允许」后会继续下载。${others ? `<br>${others}` : ''}</div></div>`
    + status
    + `<div class="au-drop" data-au-drop>存到别处了？把文件拖到这里，或 <button class="au-btn" data-au="pick">已下载？选择文件</button></div>`
    + `</div>`;
}

const baseName = p => String(p || '').split(/[\\/]/).pop();

function versionsRow(state, { showPlan = true } = {}) {
  const latest = state.latest, plan = state.plan;
  return `<div class="au-versions"><div class="au-ver"><small>当前版本</small><b>v${esc(state.current)}</b></div>`
    + (latest && plan && plan.kind !== 'none' ? `<span class="au-arrow">→</span><div class="au-ver"><small>新版本</small><b>v${esc(latest.version)}</b></div>`
      // 免安装版换运行库：原因在下面的黄条里说，这里不重复。macOS 不展示 Windows 更新包信息（showPlan=false）。
      + (showPlan ? `<div class="au-plan"><b>${plan.kind === 'incremental' ? '程序更新（不含运行库）' : plan.portable ? '免安装包' : '完整安装包'} · ${mb(plan.bytes)}</b>${plan.portable ? '' : esc(plan.reason)}</div>` : '') : '')
    + '</div>';
}

// 这一轮是不是「网络下载失败」：有失败的下载记录，且主进程的错误就是下载失败那一句（或没写）。
// 检查失败（连不上、签名不对，只是用本机存的清单给出浏览器下载入口）、导入失败等别的错误都不算。
const DOWNLOAD_FAILED_RE = /^所有下载源都失败/;
function downloadFailed(state) {
  return (state.attempts || []).some(a => a.status === 'failed') && (!state.error || DOWNLOAD_FAILED_RE.test(String(state.error)));
}

// 浏览器下载这条线正在进行（盯目录、校验中、认错了）时，就算阶段不是 error 也继续显示这一块。
function fallbackActive(state) {
  const bf = state.browserFallback;
  if (!bf || ['ready', 'applying', 'downloading', 'checking'].includes(state.phase)) return false;
  return state.phase === 'error' || !!bf.watching || !!bf.found;
}

function applyOnQuitRow(state) {
  if (typeof state.applyOnQuit !== 'boolean') return '';
  const plan = state.plan || {};
  // 会弹系统授权框（受保护目录）的这次不在退出时自动装：开关灰掉并说明（合同：有可见窗口或会弹 UAC 的不自动装）。
  const blocked = !!state.needsAdmin;
  const on = state.applyOnQuit && !blocked;
  const button = plan.kind === 'incremental' ? '立即重启' : '立即安装';
  const note = blocked ? `程序装在受保护的目录，替换时 Windows 会弹确认框，退出时不自动装；请点「${button}」并在确认框里点「是」。`
    : plan.kind === 'incremental' ? '下次关 Hub 时自动换好，不再打开 Hub，也不用再点什么。' : '下次关 Hub 时在后台静默安装，不弹安装界面。';
  return `<label class="au-quit${blocked ? ' disabled' : ''}" data-au-quit><input type="checkbox" data-au="apply-on-quit"${on ? ' checked' : ''}${blocked ? ' disabled' : ''}>`
    + `<span class="au-switch" aria-hidden="true"></span><span class="au-quit-text"><b>退出 Hub 时自动更新</b><small>${esc(note)}</small></span></label>`;
}

// macOS（2026-12-08）：上游发布的是 Windows 安装包（.zip/.exe），应用内下载、替换都只在
// Windows 实现（core/app-update/apply.js 明确拒绝非 win32）。这里只报版本，不给下载/安装按钮，
// 并写清 macOS 的更新方式：DMG 安装包，或 sync-upstream-mac.py 同步上游后重新打包。
// Windows 的完整流程不受影响（renderMacMain 只在 darwin 调用）。
const IS_MAC = typeof process !== 'undefined' && process.platform === 'darwin';

function macUpdateHint() {
  return '<div class="au-msg info" data-au-macos>macOS 版不使用应用内更新：上游发布的是 Windows 安装包（.zip / .exe），装不上也不能替换当前 App。'
    + '请用 DMG 安装包更新（仓库里用 <code>bash scripts/build-mac-dmg.sh</code> 构建），或运行 <code>python3 scripts/sync-upstream-mac.py</code> 同步上游后重新打包。'
    + '</div>';
}

function renderMacMain(s, ctx = {}) {
  const latest = s.latest;
  let body = versionsRow(s, { showPlan: false }), foot = '<button class="au-btn primary" data-au="close">知道了</button>';
  if (s.phase === 'checking') {
    body += '<div class="au-msg info">正在查询最新版本…</div>';
    foot = '<button class="au-btn" data-au="close">关闭</button>';
  } else if (s.phase === 'none') {
    body += `<div class="au-msg ok">已是最新版本 v${esc(s.current)}。</div>` + macUpdateHint();
  } else if (s.phase === 'available') {
    if (s.error) body += `<div class="au-msg bad" data-au-error>${esc(plainReason(s.error, '没查到最新版本，可以再试一次'))}</div>`;
    body += notesList(latest) + macUpdateHint();
  } else if (s.phase === 'error') {
    body += `<div class="au-msg bad" data-au-error>${esc(plainReason(s.error, '更新失败'))}</div>` + macUpdateHint();
    foot = '<button class="au-btn" data-au="close">关闭</button><button class="au-btn primary" data-au="retry">重新检查</button>';
  } else if (['downloading', 'ready', 'applying'].includes(s.phase)) {
    // downloading / ready / applying：Windows 更新流程的中间态，macOS 不会走到；万一读到旧状态也说明白。
    body += `<div class="au-msg warn" data-au-macos>${esc('这个状态属于 Windows 的更新流程，macOS 不会下载或替换程序。')}</div>` + macUpdateHint();
    if (latest && latest.version) body += notesList(latest);
  } else {
    // idle / 未检查：说明 macOS 的更新方式，不给下载按钮。
    body += '<div class="au-msg info">点「检查更新」可以看到上游最新版本号；macOS 的更新不走应用内下载。</div>' + macUpdateHint();
    foot = '<button class="au-btn" data-au="close">关闭</button><button class="au-btn primary" data-au="retry">检查更新</button>';
  }
  return { body, foot };
}

// 主弹窗（不含「等问题答完再重启」那两种确认，它们在 app-update.js 里）。返回 { body, foot }。
function renderMain(state, ctx = {}) {
  const s = state || {}, plan = s.plan, latest = s.latest;
  if (IS_MAC) return renderMacMain(s, ctx);
  const productName = ctx.productName || 'AI Hub';
  let body = versionsRow(s), foot = '';
  const fb = fallbackActive(s);
  if (s.phase === 'checking') {
    body += '<div class="au-msg info">正在向各条线查询最新版本…</div>';
    foot = '<button class="au-btn" data-au="close">关闭</button>';
  } else if (s.phase === 'none') {
    body += `<div class="au-msg ok">已是最新版本 v${esc(s.current)}。</div><div class="au-section">更新源</div><ul class="au-sources">${checkRows(s)}</ul>`
      + allowBox(blockedRows(s.checks));
    foot = '<button class="au-btn primary" data-au="close">好的</button>';
  } else if (s.phase === 'available' && !fb) {
    if (s.error) body += `<div class="au-msg bad" data-au-error data-kind="other">${esc(plainReason(s.error, '没办成，可以再试一次'))}</div>`;
    if (plan && plan.portable) body += `<div class="au-msg warn" data-au-portable>${esc(plan.reason || '免安装版这次要换运行库，请到下载页下载新的免安装包，解压覆盖原目录。')}</div>`;
    body += notesList(latest);
    const cancelled = (s.attempts || []).some(a => a.status === 'cancelled');
    body += `<div class="au-section">更新源（按顺序尝试，失败自动换下一条）</div><ul class="au-sources">${cancelled ? sourceRows(s) : checkRows(s)}</ul>`
      + allowBox(blockedRows(s.checks), { primary: false });
    foot = plan && plan.portable ? `<button class="au-btn" data-au="close">稍后</button>${pageButton(s)}`
      : '<button class="au-btn" data-au="close">稍后</button><button class="au-btn primary" data-au="download">下载更新</button>';
  } else if (s.phase === 'downloading') {
    const p = s.progress || {}, pct = p.total ? Math.min(100, p.received / p.total * 100) : 0;
    const current = (s.attempts || []).find(a => a.status === 'downloading');
    body += `<div class="au-section">正在从「${esc(current ? current.name : '…')}」下载</div>`
      + `<div class="au-progress"><i style="width:${pct.toFixed(1)}%"></i></div>`
      + `<div class="au-progress-meta"><span>${mb(p.received || 0)} / ${mb(p.total || 0)}${p.speed ? ` · ${mb(p.speed)}/s` : ''}</span><span>${eta(p.etaSec)}</span></div>`
      + `<ul class="au-sources">${sourceRows(s)}</ul>`;
    foot = '<button class="au-btn" data-au="cancel">取消</button>';
  } else if (s.phase === 'ready') {
    const viaBrowser = s.readySource === '浏览器下载';
    const found = viaBrowser && s.browserFallback && s.browserFallback.found;
    const how = plan && plan.kind === 'incremental'
      ? '点「立即重启」后约 5 秒完成替换并自动重新打开；替换失败会自动恢复旧版本。'
      : '点「立即安装」会在后台静默安装，装好后自动重新打开 Hub。';
    // 点了「立即重启」但更新程序没起来、超时，或退出被取消：主进程回到 ready 并带上原因（applyCancelled / error），先说清楚。
    const notice = (s.applyCancelled && s.applyCancelled.reason) || s.error;
    if (notice) body += `<div class="au-msg ${s.error ? 'bad' : 'warn'}" data-au-apply-cancelled>${esc(plainReason(notice, '这次没有开始更新，可以再点一次'))}</div>`;
    body += `<div class="au-msg ok" data-au-ready>${viaBrowser ? `已认出浏览器下载的 v${esc(latest && latest.version)}，核对过是官方发布的。` : `新版本已从「${esc(s.readySource)}」下载并校验通过。`}${how}`
      + `${found && found.path ? `<br><small>文件：<code title="${esc(found.path)}">${esc(found.path)}</code>（Hub 用的是复制出来的一份，原文件不动）</small>` : ''}`
      + `${s.needsAdmin ? (plan && plan.kind === 'incremental' ? '<br>程序装在受保护的目录里，重启时 Windows 会弹出确认框，请点「是」授权这一次替换；Hub 本身仍以普通权限运行。'
        : '<br>程序装在受保护的目录里，安装时 Windows 会弹出确认框，请点「是」。') : ''}</div>`
      + applyOnQuitRow(s)
      + (viaBrowser ? '' : `<ul class="au-sources">${sourceRows(s)}</ul>`);
    foot = `<button class="au-btn" data-au="close">稍后</button><button class="au-btn primary" data-au="apply">${plan && plan.kind === 'incremental' ? '立即重启' : '立即安装'}</button>`;
  } else if (s.phase === 'applying') {
    body += '<div class="au-msg info">正在关闭并替换程序文件，完成后会自动重新打开…</div>';
  } else if (fb) {
    // 下载失败（或浏览器下载这条线正在进行）：主按钮是「用浏览器下载这个文件」。
    const failed = (s.attempts || []).filter(a => a.status === 'failed');
    if (downloadFailed(s)) {
      const why = `（${failed.map(a => `${esc(a.name || a.id)}：${esc(plainReason(a.reason))}`).join('；')}）`;
      body += `<div class="au-msg bad" data-au-error data-kind="download"><b>自动下载没成功</b>${why}</div>`;
    } else if (s.error) {
      body += `<div class="au-msg bad" data-au-error data-kind="other">${esc(plainReason(s.error, '更新失败'))}</div>`;
      if (!(s.attempts || []).length && s.checks && s.checks.length) body += `<div class="au-section">更新源</div><ul class="au-sources">${checkRows(s)}</ul>${allowBox(blockedRows(s.checks), { primary: false })}`;
    }
    body += fallbackBlock(s, { productName });
    const recheck = !(s.attempts || []).length || /重新检查/.test(String(s.error || ''));
    foot = `${pageLinks(s)}<button class="au-btn" data-au="close">关闭</button>`
      + (recheck ? '<button class="au-btn" data-au="retry">重新检查</button>' : '<button class="au-btn" data-au="download">重试自动下载</button>');
  } else if (s.phase === 'error') {
    body += `<div class="au-msg bad" data-au-error>${esc(plainReason(s.error, '更新失败'))}</div>`;
    const attempts = s.attempts || [];
    if (attempts.length) body += `<div class="au-section">各条线的结果</div><ul class="au-sources">${sourceRows(s)}</ul>${allowBox(blockedRows(attempts), { primary: false, file: true })}`;
    else if (s.checks && s.checks.length) body += `<div class="au-section">更新源</div><ul class="au-sources">${checkRows(s)}</ul>${allowBox(blockedRows(s.checks), { primary: false })}`;
    foot = plan && plan.portable ? `<button class="au-btn" data-au="close">关闭</button>${pageButton(s)}`
      : `${pageLinks(s)}<button class="au-btn" data-au="close">关闭</button><button class="au-btn primary" data-au="retry">重新检查</button>`;
  } else {
    body += '<div class="au-msg info">点「检查更新」查询最新版本。</div>';
    foot = '<button class="au-btn" data-au="close">关闭</button><button class="au-btn primary" data-au="retry">检查更新</button>';
  }
  return { body, foot };
}

// 标题栏小标签（下载中 / 已就绪 / 等浏览器下完）的文字；不该显示时返回空串。
function pillText(state) {
  if (!state || !state.latest || (state.plan && state.plan.kind === 'none')) return '';
  const v = state.latest.version, bf = state.browserFallback;
  if (state.phase === 'ready') return `v${v} 已就绪，${state.applyOnQuit && !state.needsAdmin ? '退出时自动更新' : '重启生效'}`;
  if (state.phase === 'downloading') return `正在下载 v${v}`;
  if (bf && bf.found && bf.found.status === 'verifying') return `正在核对 v${v}`;
  if (bf && bf.watching) return `等浏览器下完 v${v}`;
  return '';
}

module.exports = { renderMain, pillText, plainReason, mismatchInfo, linePages, allowUrls, fallbackActive, downloadFailed, esc, mb };
