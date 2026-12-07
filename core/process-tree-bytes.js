'use strict';
// roots：[{ id, pid }]；同一个进程只算给第一个认领它的会话。
function sessionTreeBytes(snap, roots) {
  const { subtreePids } = require('./process-reclaim');
  const list = (snap && snap.processes || []).filter(p => p && p.pid > 0);
  const byPid = snap && snap.byPid instanceof Map ? snap.byPid : new Map(list.map(p => [p.pid, p]));
  const children = snap && snap.childrenMap instanceof Map ? snap.childrenMap : require('./process-inspector').buildChildrenMap(list);
  const owned = new Set(), out = [];
  for (const { id, pid } of roots || []) {
    if (!id || !byPid.has(Number(pid))) continue;
    let bytes = 0, processes = 0;
    for (const x of subtreePids(Number(pid), children, byPid)) {
      if (owned.has(x)) continue;
      owned.add(x);
      bytes += Number(byPid.get(x)?.wsBytes) || 0; processes += 1;
    }
    out.push({ id, bytes, processes });
  }
  return out;
}

module.exports = { sessionTreeBytes };
