'use strict';

//
// 现象：界面进程每次重画侧栏，要对 3500+ 个会话逐个判断状态；判断函数里写着
// `require('./agent-runtime-mode').isAcpFamily(...)` 这类「用时再取」的写法（防循环依赖）。
// Electron 给 Module._load / _resolveFilename 套了自己的包装，每次调用都重新解析路径、查文件，
// 实测 20 秒活动里约 1.1 秒花在 require 本身（占界面线程忙碌时间约两成）。
//
// 做法：记住「哪个目录 + 哪个相对路径」解析到了哪个文件；该文件已在模块缓存里且加载完成时，
// 直接返回它的 exports——这正是 Node 对已加载模块的语义。其余情况（首次加载、加载中的循环依赖、
// 被测试删掉缓存、非相对路径）一律走原来的 require，行为不变。
const Module = require('module');

const INSTALLED = Symbol.for('hub.requireFastPath');

function installRequireFastPath() {
  const proto = Module.prototype;
  if (proto[INSTALLED]) return false;
  const original = proto.require;
  // 按「调用方模块」分表，键是源码里的字面量路径（V8 已缓存其哈希），不再每次拼接新字符串。
  const byParent = new WeakMap();
  proto.require = function hubFastRequire(request) {
    if (typeof request !== 'string' || request.charCodeAt(0) !== 46 /* . */) return original.call(this, request);
    let table = byParent.get(this);
    const hit = table !== undefined ? table.get(request) : undefined;
    if (hit !== undefined && hit.loaded && Module._cache[hit.filename] === hit) return hit.exports;
    const exports = original.call(this, request);
    try {
      const mod = Module._cache[Module._resolveFilename(request, this, false)];
      if (mod !== undefined && mod.loaded) {
        if (table === undefined) { table = new Map(); byParent.set(this, table); }
        table.set(request, mod);
      }
    } catch {}
    return exports;
  };
  Object.defineProperty(proto, INSTALLED, { value: true });
  return true;
}

module.exports = { installRequireFastPath };
