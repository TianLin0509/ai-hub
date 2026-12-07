'use strict';
// 看不见的终端不整屏重画（2026-10-11 界面卡顿取证）。
//
// xterm 5.5 每滚动一行都会刷新选区：onScroll → SelectionService.refresh → 下一帧
// RenderService.handleSelectionChanged → 渲染器 handleSelectionChanged。DOM 渲染器
// （卡片视图里卸掉 Canvas 后就是它）在这里不管有没有选区都会重画全部行，而且这条路
// 不检查 RenderService 的暂停状态（终端 display:none 或不在视口时 xterm 自己会暂停普通刷新）。
// 藏起来的终端量不到字宽（返回 0 不进缓存），于是每个字都要强制重算一次样式。
// 隔离实测：3 个持续输出的会话藏在卡片后面，再叠一个侧栏呼吸动画，界面进程 60–70%、
// 每秒样式重算 2300 次、帧数掉到 72。
//
// 处理：暂停时只记下选区状态和「待补」标记，不调渲染器；终端重新可见时（xterm 的
// IntersectionObserver 回调解除暂停），用最后一次的选区补调一次，渲染器随之重画全部行。
// 依赖的是 xterm 内部字段；字段不存在（升级后结构变了）就什么都不做，行为退回原样。
// 2026-12-03 补（Hub 轻量化）：滚动区同步也要停。终端每写一行，xterm 的 Viewport 会在下一帧 _innerRefresh 里
// 读 viewport.offsetHeight、改滚动区高度和 scrollTop——这一读会把整个页面（包括卡片）同步排一次版，
// 而且不看渲染暂停。实测：结构化 Claude 卡片视图下流式 15 秒，这里自身 925 ms。
// 处理：渲染暂停（看不见、或压在卡片后面）期间只记「待同步」，恢复可见时补同步一次。
function installViewportGuard(terminal, rs) {
  const vp = terminal && terminal._core && terminal._core.viewport;
  if (!vp || vp.__hubViewportGuard || typeof vp._innerRefresh !== 'function') return false;
  const original = vp._innerRefresh;
  vp.__hubViewportGuard = { skipped: 0, replayed: 0, pending: false, original };
  vp._innerRefresh = function guardedViewportRefresh() {
    if (rs._isPaused && !this.__hubViewportGuard.force) {
      this._refreshAnimationFrame = null;
      this.__hubViewportGuard.pending = true;
      this.__hubViewportGuard.skipped++;
      return undefined;
    }
    this.__hubViewportGuard.pending = false;
    return original.call(this);
  };
  return true;
}

// 恢复可见（xterm 自己解除暂停，或离开卡片视图）后调用：暂停期间攒下的滚动区同步补做一次。
function flushHiddenViewport(terminal) {
  const vp = terminal && terminal._core && terminal._core.viewport;
  const guard = vp && vp.__hubViewportGuard;
  if (!guard || !guard.pending) return false;
  guard.pending = false;
  guard.replayed++;
  try { guard.original.call(vp); } catch { return false; }
  return true;
}

// 显式同步（终端刚要显示、xterm 还没收到「已可见」通知时，调用方主动要的那一次）：不受暂停拦截。
function syncViewportNow(terminal) {
  const vp = terminal && terminal._core && terminal._core.viewport;
  if (!vp || typeof vp.syncScrollArea !== 'function') return false;
  const guard = vp.__hubViewportGuard;
  if (guard) { guard.force = true; guard.pending = false; }
  try { vp.syncScrollArea(true); } finally { if (guard) guard.force = false; }
  return true;
}

function installHiddenRenderGuard(terminal, env = process.env) {
  if (env.HUB_DISABLE_HIDDEN_RENDER_GUARD === '1') return false;
  const rs = terminal && terminal._core && terminal._core._renderService;
  if (!rs || rs.__hubHiddenGuard) return false;
  if (typeof rs.handleSelectionChanged !== 'function' || typeof rs._handleIntersectionChange !== 'function'
      || !('_isPaused' in rs) || !rs._selectionState) return false;
  const originalSelection = rs.handleSelectionChanged;
  const originalIntersection = rs._handleIntersectionChange;
  rs.__hubHiddenGuard = { skipped: 0, replayed: 0, pending: null };
  installViewportGuard(terminal, rs);
  rs.handleSelectionChanged = function guardedSelectionChanged(start, end, columnSelectMode) {
    if (this._isPaused) {
      this._selectionState.start = start;
      this._selectionState.end = end;
      this._selectionState.columnSelectMode = columnSelectMode;
      this.__hubHiddenGuard.pending = [start, end, columnSelectMode];
      this.__hubHiddenGuard.skipped++;
      return;
    }
    this.__hubHiddenGuard.pending = null;
    return originalSelection.call(this, start, end, columnSelectMode);
  };
  rs._handleIntersectionChange = function guardedIntersectionChange(entry) {
    const result = originalIntersection.call(this, entry);
    const pending = this.__hubHiddenGuard.pending;
    // 仍压在卡片后面（xterm-card-pause 随后会重新暂停）时不补，等离开卡片视图再补。
    if (!this._isPaused && !(this.__hubCardPause && this.__hubCardPause.on)) flushHiddenViewport(terminal);
    if (!this._isPaused && pending) {
      this.__hubHiddenGuard.pending = null;
      this.__hubHiddenGuard.replayed++;
      originalSelection.apply(this, pending);
    }
    return result;
  };
  return true;
}

module.exports = { installHiddenRenderGuard, flushHiddenViewport, syncViewportNow };
