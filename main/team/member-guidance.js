'use strict';

// 开工消息只给当前宿主可用的入口；具体派活权限以该宿主的 skill 为准。
// recruit：要更多人手时能不能自己招（负责人树 v3 三三制：2026-12-07 起成员也能招人）。service.js 开工时用 propose 同一道关
// （recruitGate：层数护栏含 config hubCli.maxDepth 调小、前台代批链按原负责人查）试一次得出：
//   'self' 能招，招到的人挂在它名下、它成为中层，上级收到抄送；
//   'lead' 前台代批链上的成员，补的人归原负责人；
//   'none' 过不了这道关（已在这台 Hub 允许的最底层），不能再招 Hub 成员。
function delegationGuidance(kind, recruit = 'none', maxLevels = 3) {
  const more = recruit === 'self'
    ? `可以自己招人：用 propose 提交招人计划，招到的人挂在你名下、你成为中层，上级会收到抄送；负责人树最多 ${maxLevels} 级，你招的成员不能再往下招。`
    : recruit === 'lead' ? '可以用 propose 补人，补来的人归你的负责人管。' : '';
  const bottom = '你已在负责人树允许的最底层，不能再招 Hub 成员。';
  if (kind === 'codeagent') return more ? `本团队只使用 CodeAgent；需要额外人手时${more}` : `本团队只使用 CodeAgent；需要额外人手向负责人说明。${bottom}`;
  if (kind === 'codex') return 'Codex 成员使用宿主已授权的原生子 Agent；不用后台命令行另起 Agent 派活。'
    + (more ? `需要别的模型或独立成员时${more}` : `需要别的模型或独立成员向负责人说明。${bottom}`);
  return '短作业先读当前宿主实际可见的派活 skill，按其能力与授权选择通道；'
    + (more ? `需要独立成员时${more}` : `需要独立成员向负责人说明。${bottom}`);
}

// 交付/汇报回执格式（skill v2.2.0 定的「成员短回执」，开工就交给每位成员，不靠负责人转述）。
const RECEIPT_FORMAT = [
  '交付或汇报的回执格式：',
  '1. 一句结论：讲领域里的结果（哪一环已对齐、指标从多少到多少、功能能不能用），不讲做了哪些步骤；负责人问过问题的，这句先正面回答它；',
  '2. 对照验收标准逐条写达到与否；',
  '3. 证据位置（命令与输出摘要、文件:行号、截图路径）；',
  '4. 未完成项与风险。',
  '尽量控制在 300 字内，原始材料留在磁盘、消息里只给路径。',
  // 2026-11-29：负责人验收后用 hub session close 收尾。2026-12-08（审查 c3 #4）：成员不能关自己、上级或别队的会话；
  // 招了人成为中层后能关自己名下的成员（core/hub-cli/close.js 按「是不是这个负责人名下的非负责人成员」判断），
  // 而中层本身是负责人，hub session close 不让它的上级关，收尾由上级让它离队或交用户在侧栏关。
  '交卷、负责人验收后，负责人会关闭你的会话回收资源（历史保留，返工时叫回原会话）。你不能关自己、上级或别队的会话；招了人成为中层后，可以关自己名下的成员，你自己的会话这时由上级或用户收尾。',
];

// Claude 系（含 CodeAgent）由 Hub 的同步 hook 硬拦（main/team/member-guard.js）；其余后端暂时只靠这段约定。
const GUARD_KINDS_ENFORCED = new Set(['claude', 'claude-resume', 'codeagent', 'deepseek-claude']);
function guardGuidance(kind, access, { company = false } = {}) {
  // 公司版 hook 走 PowerShell 脚本，没有这条判定：只靠约定。
  const enforced = !company && GUARD_KINDS_ENFORCED.has(String(kind || ''));
  const lines = [
    `权限边界：以下 5 类动作${enforced ? ' Hub 会直接拦下并报告负责人' : '（这一后端 Hub 拦不了，只靠任务书约束）先停下、用 send --to lead --wake 交负责人判断，不自行执行'}：` +
      '① git push、合入或改写 master/main；② 关闭/重启/kill 生产 Hub，或按进程名、命令行子串成批杀进程；' +
      '③ 删除任务目录（工作目录、你开的 worktree、临时目录）以外的文件；④ 改 Hub 生产数据目录的配置与状态；⑤ 读取或使用 DeepSeek/Anthropic/OpenAI 的 API Key。' +
      '被拦时不换命令或通道绕过，等负责人放行或改做法。',
  ];
  if (access === 'read') {
    const how = kind === 'codex' ? '（Codex 起在只读沙箱里）' : enforced ? '（Hub 拒绝写文件，临时目录除外）' : '（这一后端只靠这条约定，请自觉遵守）';
    lines.push(`你是只读成员${how}：只读代码、跑只读检查，结论写进回执；不改文件、不提交。`);
  }
  return [...lines, ''];
}

module.exports = { delegationGuidance, guardGuidance, RECEIPT_FORMAT };
