'use strict';
// 组队防繁殖护栏的轻量版（2026-12-07 复审 r2 #5）：公司版没有 hub 命令服务（core/hub-cli，依赖前台），组队原先就没有层数和名额护栏。
// 这里给组队服务一个同口径的 lineageGuard：层数按负责人树（顶层第 1 级，最多 3 级）；每小时名额只扣「自动建出来的」负责人
// 谱系与名额落盘在 <数据目录>/team/lineage-lite.json；只给组队用，不开放 hub 命令。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const HOUR = 3600 * 1000;
const MAX_DEPTH = 3;

function createLiteLineageGuard({ dataDir, team, getConfig = () => ({}), now = Date.now } = {}) {
  const file = path.join(dataDir, 'team', 'lineage-lite.json');
  let state = null;
  const load = () => {
    if (state) return state;
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { state = {}; }
    state.lineage ||= {}; state.creates ||= {};
    return state;
  };
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, file);
  };
  function limits() {
    const c = getConfig()?.hubCli || {};
    const n = (v, d) => Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.floor(Number(v)) : d;
    return { maxDepth: Math.min(n(c.maxDepth, MAX_DEPTH), MAX_DEPTH), createsPerHour: n(c.createsPerHour, 8) };
  }
  const recent = sid => (load().creates[sid] || []).filter(x => now() - (Number(x?.at) || 0) < HOUR);
  function checkDepth(sid) {
    const { maxDepth } = limits();
    const depth = typeof team?.treeDepthOf === 'function' ? team.treeDepthOf(sid) : 1;
    if (depth >= maxDepth) throw Error(`防繁殖：你这个会话在负责人树的第 ${depth} 级（顶层是第 1 级），最多 ${maxDepth} 级，不能再招人；需要人手请向上级说明`);
    return depth;
  }
  function reserveMember(leadSid) {
    checkDepth(leadSid);
    const s = load(), at = now(), id = crypto.randomUUID();
    if (s.lineage[leadSid]) {
      const { createsPerHour } = limits(), r = recent(leadSid);
      if (r.length >= createsPerHour) throw Error(`防繁殖：本会话一小时内已建 ${r.length} 个会话（上限 ${createsPerHour}，config hubCli.createsPerHour 可调）`);
      s.creates[leadSid] = [...r, { at, childId: id }];
    }
    s.lineage[id] = { parent: leadSid, at, via: 'team' };
    save();
    return { id, release: () => { const t = load(); delete t.lineage[id]; if (t.creates[leadSid]) t.creates[leadSid] = t.creates[leadSid].filter(x => x?.childId !== id); save(); } };
  }
  const childrenOf = sid => Object.entries(load().lineage).filter(([, r]) => r.parent === sid).map(([id]) => id);
  return { checkDepth, reserveMember, childrenOf, limits, _state: () => load() };
}

module.exports = { createLiteLineageGuard };
