'use strict';

//   · 自动休眠对它们沿用短时限，对负责人与单独会话放宽。
// 负责人优先：一个会话只要自己在带队，就按负责人算（哪怕它本身是被别的会话建出来的）。

const LEAD_MEMBER_ID = 'lead';

function collectSubordinateSessionIds({ teams = [], lineage = null } = {}) {
  const leads = new Set();
  const subordinate = new Set();
  for (const team of teams || []) {
    if (team && team.leadSid) leads.add(String(team.leadSid));
  }
  for (const team of teams || []) {
    for (const member of (team && team.members) || []) {
      if (!member || !member.sid || member.memberId === LEAD_MEMBER_ID) continue;
      subordinate.add(String(member.sid));
    }
  }
  if (lineage && typeof lineage === 'object') {
    for (const childId of Object.keys(lineage)) {
      if (childId) subordinate.add(childId);
    }
  }
  for (const lead of leads) subordinate.delete(lead);
  return subordinate;
}

// main 用：从运行中的组队服务与 hub 命令服务现取（两者都是内存数据，开销可忽略）。
function subordinateSessionIdsFromServices(teamService, hubCliService) {
  let teams = [];
  let lineage = null;
  // 只要负责人与成员编号：用轻量名册（listRosters），不生成整份组队视图（2026-12-07 主进程卡死修复）。
  try {
    teams = !teamService ? []
      : typeof teamService.listRosters === 'function' ? teamService.listRosters() || []
        : typeof teamService.listTeams === 'function' ? teamService.listTeams() || [] : [];
  } catch {}
  try { lineage = hubCliService && typeof hubCliService._state === 'function' ? hubCliService._state().lineage || null : null; } catch {}
  return collectSubordinateSessionIds({ teams, lineage });
}

module.exports = { collectSubordinateSessionIds, subordinateSessionIdsFromServices };
