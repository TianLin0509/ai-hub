'use strict';
//
// 设计：docs/design/structured-primary-pty-fallback.md 第 3、7 节。
// session-manager 只经这里取实现，不直接写各家的分支逻辑。
//
// ── 适配器接口（core/channel/adapters/<file>.js 导出；缺的方法由 noop 补齐）────────────────
//   kind: 'claude'|'codex'|'gemini'       hotAttach: boolean（只有 Codex 为 true）
//   nativeId(info) -> string|null          当前原生 id；/clear、conversation_reset 后调用 ctx.onIdChange(newKey)
//   structuredPids(ctx) / ptyPids(ctx) -> number[]   本会话记录的进程树根 PID
//   async startStructured(ctx, {resumeId})            缺省 ctx.relaunchStructured({resumeId})
//   async stopStructured(ctx)              缺省 ctx.stopCurrent()。不要直接 kill 会话进程（Hub 会当成会话被关闭）；
//                                          修订 2：不管进程死活都调会话对象的 close() 并等原生线程锁释放
//   async reconnectStructured(ctx, {resumeId})  （可选）兜底第 1 次原地重连；缺省用会话对象的 reconnect()
//   async startPty(ctx, {resumeId, attach})     缺省 ctx.startPty(...)；热接请传 attach:true 与 command/args
//   async stopPty(ctx, {attach})                缺省 ctx.stopPty()
//   prelude(screenText) -> {keys}|null     已知遮挡（信任提示、横幅、🔒）要按的键
//   async transcriptCursor(ctx) -> {type, threadId, path, offset, birth}   会话记录游标（#107 统一形状，内容由各家定）；
//                                          拿不到返回 undefined（该条核对不出时交给人判断）
//   async transcriptTail(ctx, {cursor}) -> {messages:[{id,text,ts,clientSubmissionId,sourceIndex}], userTexts,
//                                          complete, danglingTool:{id,name}|null}
//                                          cursor 给定时只取游标之后的 user 消息；记录被替换 / 截断 / 读不全时 complete:false
//                                          （归「可能没送到」交人，不自动补发）；danglingTool 只算「其后没有新用户消息」且
//                                          没有正常终态的未完成工具调用。兼容旧字段 since / userEntries。
//   async remoteTurnActive(ctx) / waitRemoteTurnDone(ctx)   （Codex 可选）回到卡片前等终端那一轮收尾
//   unsupportedInStructured(text, ctx) -> boolean   /login 等只能在终端里做的命令（ctx 供 Agy 读 acp 声明的命令清单）
//   structuredEligibility(opts, env) -> {ok, reason}   （可选，修订 5 B6）这次启动能否走结构化；不行时本次先走终端
//
// ── ctx（session-manager 经 core/session-channel-host.js 提供；info/handle 等是取值器，交接后读到新进程）──
//   统一合同（2026-11-29，合并 m10 / m11 需求）：
//   只读：sessionId, kind, info, cwd, transcriptPath, dataDir
//         opts / env           建会话时的 opts、env；options = {kind, opts, cwd, env}（构建结构化 session 用）
//         structured / pty     当前结构化句柄 / 当前 PTY 句柄（挂接的 TUI 优先），不存在为 null；handle = 当前写入方
//   停与启（都由 core 负责 node-pty、隐藏窗口、进程树结束；不要自己 kill 会话进程）：
//     stopCurrent({timeoutMs})               停掉当前写入方（移交专用退出：卡片、租约、群成员身份、订阅保留）并核实进程树退出
//     relaunchStructured({resumeId, transport, restoreHandle})
//                                            以结构化按同一会话记录重开；带 restoreHandle 且它仍是当前句柄时原样放回
//                                            （Codex 热接收尾：不新建 app-server、不重启）；不再是当前句柄时抛错
//     relaunchPty / startPty({resumeId, attach, command|args, env, remoteUrl, newThread})
//                                            attach=false：以终端按同一会话记录重开（启动命令由 Hub 现有 PTY 启动逻辑生成，
//                                              command/args 不使用）；attach=true：在会话上挂第二个终端跑 command（或 args 拼接），
//                                              结构化句柄保留，返回 pty 句柄
//     stopPty(handle) / killPty()             结束挂接终端（按进程树，等退出）；没有挂接终端时等同 stopCurrent
//     spawnPty(command, {env, cwd}) -> {pid, handle}   startPty({attach:true, command}) 的简写
//   屏幕与按键：
//     screenText() -> string                 当前 PTY 屏幕末尾文本（已去 ANSI）
//     writeKeys(keys) / writeRaw(keys)       真实按键（prelude 用）
//     waitPtyReady([handle,] {timeoutMs, prelude, isReady, maxRetries, retryDelayMs})
//                                            循环读屏，prelude 认出遮挡就按键，isReady(text) 为真时返回
//     preludeAttempts                        本次交接累计按键次数（controller 维护）；controller 在 ready 期间与之后 2 秒
//                                            持续调用 adapter.prelude，同一种遮挡按 action.maxRetries（缺省 3）封顶
//   其他：emitStep(step, detail)、killTree(pid, {timeoutMs}) -> Promise<boolean>、onIdChange(newKey)、log(event, detail)
//
// ── 结构化工厂 ───────────────────────────────────────────────────────────────
//   structuredFactory(kind) -> ((launch) => handle) | null
//   launch = {id, kind, opts, cwd, env, resumeId, hubDataDir}；返回与 AcpSession 同形的对象
//   （write/onData/onExit/kill/pid/runtime + 'state'/'bound' 事件）。返回 null 表示用 session-manager 内置实现
//   （Claude stream-json / Codex app-server 现有路径）。

const path = require('path');

function channelFamily(kind) {
  const k = String(kind || '').replace(/-resume$/, '');
  if (k === 'claude') return 'claude';
  if (k === 'codex') return 'codex';
  if (k === 'gemini') return 'gemini';
  return null;
}
// 适配器文件名（Antigravity 的 Hub kind 是 gemini，文件叫 agy.js）
const ADAPTER_FILE = { claude: 'claude', codex: 'codex', gemini: 'agy' };
// 设置里按家的开关键（config.json runtime.structuredPrimaryByKind.{claude,codex,gemini}（修订 6 K1））
const SWITCH_KEY = { claude: 'claude', codex: 'codex', gemini: 'gemini' };
// 发行版可在 target.json 的 structuredDefaults（导出进 community-edition.json）覆盖，经 structuredDefaults() 读取。
const STRUCTURED_DEFAULTS = Object.freeze({ claude: false, codex: false, gemini: false });
// 负责人 #1151（总顾问意见 3）：设置页里哪几家的开关可以勾。false = 置灰不可勾、旁注「验收中，暂不可开」；
// true = 可勾（本版默认关的旁注「实验」，本版默认开的不再标「实验」）。只管设置页，不改已存的开关值。
const STRUCTURED_AVAILABLE = Object.freeze({ claude: true, codex: true, gemini: true });
function editionStructuredDefaults() {
  try { return require('../distribution').structuredDefaults || null; } catch { return null; }
}
// 生效默认值：先看发行版覆盖（community-edition.json structuredDefaults），未写或主程序则回落到 STRUCTURED_DEFAULTS。
function structuredDefaults(overrides = editionStructuredDefaults()) {
  const out = { ...STRUCTURED_DEFAULTS };
  if (overrides && typeof overrides === 'object') {
    for (const key of Object.keys(out)) {
      if (typeof overrides[key] === 'boolean') out[key] = overrides[key];
    }
  }
  return out;
}
// 设置页结构化开关旁注：本版默认开的那家不再显示「实验」。
function structuredNoteText(kind, { available = true, defaultOn = false } = {}) {
  if (!available) return '验收中，暂不可开';
  if (defaultOn) return kind === 'gemini' ? '组队成员仍用终端' : '';
  return kind === 'gemini' ? '实验 · 组队成员仍用终端' : '实验';
}
function structuredSwitchKey(kind) { return SWITCH_KEY[channelFamily(kind)] || null; }
// 某家的开关是否打开；switches 为 hub-config 规范化后的 {claude,codex,gemini}（缺省取 structuredDefaults()）。
function structuredEnabledFor(kind, switches) {
  const key = structuredSwitchKey(kind);
  if (!key) return false;
  // 旧版 runtime.structuredPrimary 布尔（未经 hub-config 规范化时）：对三家一律生效。
  if (typeof switches === 'boolean') return switches;
  const v = switches && typeof switches === 'object' ? switches[key] : undefined;
  return typeof v === 'boolean' ? v : structuredDefaults()[key];
}

function noopAdapter(family) {
  return {
    kind: family, hotAttach: false, noop: true,
    nativeId(info) {
      if (!info) return null;
      if (family === 'claude') return info.ccSessionId || info.resumeCCSessionId || null;
      if (family === 'codex') return info.codexSid || info.codexThreadId || null;
      if (family === 'gemini') return info.geminiChatId || null;
      return null;
    },
    structuredPids(ctx) { const p = Number(ctx?.handle?.pid); return p > 0 ? [p] : []; },
    ptyPids(ctx) { const p = Number(ctx?.handle?.pid); return p > 0 ? [p] : []; },
    async startStructured(ctx, o = {}) { return ctx.relaunchStructured(o); },
    async stopStructured(ctx) { return ctx.stopCurrent({ timeoutMs: 8000 }); },
    async reconnectStructured(ctx, o = {}) {
      if (typeof ctx.handle?.reconnect === 'function') return ctx.handle.reconnect({ stopActive: true });
      await ctx.stopCurrent({ timeoutMs: 8000 });
      return ctx.relaunchStructured(o);
    },
    async startPty(ctx, o = {}) { return ctx.startPty ? ctx.startPty(o) : ctx.relaunchPty(o); },
    async stopPty(ctx, o = {}) { return ctx.stopPty ? ctx.stopPty(null, { timeoutMs: 8000, ...o }) : ctx.stopCurrent({ timeoutMs: 8000 }); },
    prelude() { return null; },
    async ready() {},
    async transcriptCursor() { return undefined; },
    async transcriptTail() { return { userEntries: null, danglingTool: null }; },
    unsupportedInStructured(text) { return /^\/(?:login|logout)\b/i.test(String(text || '').trim()); },
  };
}

const adapterOverrides = new Map();
const factoryOverrides = new Map();
const adapterCache = new Map();

function loadAdapterFile(family) {
  const file = ADAPTER_FILE[family];
  if (!file) return null;
  try { return require(path.join(__dirname, 'adapters', file + '.js')); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND' && String(error.message).includes(path.join('adapters', file))) return null;
    throw error;
  }
}

/** 取交接适配器；没实现的部分用 noop 补齐。不支持的 kind 返回 null。 */
function adapterFor(kind) {
  const family = channelFamily(kind);
  if (!family) return null;
  if (adapterOverrides.has(family)) return adapterOverrides.get(family);
  if (adapterCache.has(family)) return adapterCache.get(family);
  const base = noopAdapter(family);
  const impl = loadAdapterFile(family);
  const adapter = impl ? Object.assign(Object.create(base), impl, { noop: false }) : base;
  adapterCache.set(family, adapter);
  return adapter;
}

function structuredFactory(kind) {
  const family = channelFamily(kind);
  if (!family) return null;
  if (factoryOverrides.has(family)) return factoryOverrides.get(family);
  const impl = loadAdapterFile(family);
  return typeof impl?.structuredFactory === 'function' ? impl.structuredFactory : null;
}

/** 这种会话是否能走「结构化 + PTY 兜底」。 */
function supportsStructured(kind) { return !!channelFamily(kind); }
// 修订 5 B6 准入：这次启动能否走结构化。各家适配器实现 structuredEligibility(opts, env) -> {ok, reason}；
// 没实现的按可以。适配器抛错时按可以（准入只做提前分流，真不行还有启动失败兜底到终端）。
function structuredEligibility(kind, opts = {}, env = {}) {
  const adapter = adapterFor(kind);
  if (!adapter || typeof adapter.structuredEligibility !== 'function') return { ok: true };
  try {
    const verdict = adapter.structuredEligibility(opts, env);
    return verdict && verdict.ok === false ? { ok: false, reason: String(verdict.reason || '这次只能在终端里打开') } : { ok: true };
  } catch { return { ok: true }; }
}

// 测试与适配器注册用
function registerAdapter(family, adapter) { adapterOverrides.set(family, adapter); adapterCache.delete(family); }
function registerStructuredFactory(family, factory) { factoryOverrides.set(family, factory); }
function resetRegistry() { adapterOverrides.clear(); factoryOverrides.clear(); adapterCache.clear(); }

module.exports = { adapterFor, structuredFactory, supportsStructured, structuredEligibility, channelFamily, noopAdapter,
  STRUCTURED_DEFAULTS, STRUCTURED_AVAILABLE, structuredDefaults, structuredNoteText, structuredSwitchKey, structuredEnabledFor,
  registerAdapter, registerStructuredFactory, resetRegistry, ADAPTER_FILE };
