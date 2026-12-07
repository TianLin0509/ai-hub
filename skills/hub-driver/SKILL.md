---
name: hub-driver
description: 在 AI Hub 里组织多个 AI 会话协作：当前会话担任负责人，按本 skill 的选路规则决定自己做、用原生子 Agent，还是经 hub / hub-team 命令招侧栏成员（Claude、Codex、Gemini、千问、智谱、Kimi、DeepSeek 等）。用户说组队、派活、开多个会话、叫别的模型、交叉审查、赛马、担任负责人，或提到 hub-team、hub session、hub notice 时使用；普通单人开发、几行的小改不需要。
---

# hub-driver · 在 AI Hub 里调度别的模型

一句话：**负责人管目标、接口和验收，大活派出去、小活自己干；派之前按第 1 节选路，回执里写明走了哪条路和理由。**

## 命令入口

AI Hub 启动的会话里可直接敲 `hub`（已加入 `PATH`），也可通过环境变量 `CLAUDE_HUB_CLI` 调用（指向 Hub 数据目录 `team` 子目录下的 `hub.cmd` / `hub.sh`）。同目录还有 `hub-team` 命令，等同 `hub team …`。

| 命令 | 干什么 |
|---|---|
| `hub help` | 看全部子命令和参数 |
| `hub sessions [--query 关键词] [--status running\|idle\|waiting\|closed] [--all]` | 列会话（编号、标题、后端、模型、状态、目录、负责人/成员） |
| `hub session new --kind <后端> --task "…"\|--task-file <路径>` | 新开会话并下任务（可选 `--model`、`--effort`、`--account <账号> --user-named`、`--cwd`、`--scene`、`--title`、`--watch`、`--key`） |
| `hub session send --to <编号\|前8位\|唯一标题\|front> --note\|--wake --message "…"\|--message-file <路径> [--reason "原因"] [--watch] [--key <键>]` | 给别的会话留言（`--note`）或叫醒（`--wake`）；`--watch` 仅对跨队 `--wake` 与同队转发登记回推（跨队 `--note` 与 `--to front` 不登记） |
| `hub session cancel --id <消息编号> \| --key <操作键> [--to <收件人>]` | 撤回还在排队未送出的消息或箱内待附留言 |
| `hub session read --id <编号\|标题> [--tail N]` | 读进展卡、最近 N 条回复与待附留言；读到即算送达，消费对方排给你的唤醒 |
| `hub session close --id <编号>[,<编号>…] [--reason "原因"] [--dry-run] [--yes] [--force]` | 负责人关闭名下成员会话（可恢复休眠；一次最多 5 个，多个需加 `--yes`） |
| `hub session close-log [--tail N]` | 查看关闭审计日志 |
| `hub session resolve --id <编号> --action continue\|discard [--card <卡号>]` | 成员卡在「结果不明」时由派它的会话或负责人代为处置 |
| `hub notice set [--topic <主题>] --message "…"\|--message-file <路径> [--scope <目录>\|global] [--urgent] [--notify-leads] [--ttl-hours 1~72]` | 发版本化全局公告（同主题自动递增版本并作废旧令，替代逐个群发） |
| `hub notice list [--topic <主题>] [--scope <目录>\|global]` / `hub notice clear --topic <主题> \| --all` | 查看有效公告（看过即标已读）/ 清除公告 |
| `hub models [--kind <后端>]`、`hub accounts`、`hub stats [--hours 24]` | 查可用模型与思考强度、账号与额度、跨会话消息统计 |
| `hub-team status` | 看团队、成员状态和待处理消息 |
| `hub-team propose --plan-file <计划.json>` | 招成员 |
| `hub-team send --to m1 --message-file <消息.md>` | 给成员发消息 |
| `hub-team read --id <消息编号>` | 读长消息原文 |
| `hub-team dismiss --member m1` / `restart --member m1` | 放人 / 重启卡住的成员 |

- PowerShell 里调用 `CLAUDE_HUB_CLI` 时命令前加 `&`。
- 多行内容首选先写成 UTF-8 文件再用 `--message-file` / `--task-file` 传（最稳），或用同目录 `hub.sh` / `hub.ps1`；回执里可核对 `receivedChars` 与 `charsWarning` 确认没有截断。
- **缺能力不绕路**：要做的事先查 `hub help`；Hub 确实没有这项能力，就向用户说明「Hub 缺 X 能力」，不改用后台裸命令行另起不受 Hub 管理的会话。

## 1. 选路：从上往下，命中即停

| # | 情况 | 走哪条路 |
|---|---|---|
| 1 | 用户点名了后端、模型或账号 | 照点名走；起不来时先用最接近的后端推进，并在汇报首句写明换了谁、为什么 |
| 2 | 短时只读：读码摘要、单点核实、审查一段改动 | 负责人自己的**原生子 Agent**（不占侧栏） |
| 3 | 赛马，或同一件事派 2 人以上 | **侧栏成员**（`race` 计划） |
| 4 | 要改文件、预计超过 10 分钟、或任务书很长 | **侧栏成员** |
| 5 | 拿不准 | **侧栏成员**（用户能在侧栏看到、能追问） |

负责人自己做：读回执、抽查 1–2 处、改一两行、跑一条确认命令。小活派出去反而更慢更贵（成员冷启动要重新读上下文）。

## 2. 后端怎么选

| kind（别名） | 适合 | 备注 |
|---|---|---|
| `claude` | 界面、写作、架构取舍、需要判断的活 | 默认首选；Hub 能对它强制只读与危险动作拦截 |
| `codex` | 靠测试或数字验收的实现、长调试、只读审查 | 起在沙箱里 |
| `gemini`（`antigravity`、`agy`） | 交叉审查、看截图、读长文档 | 只读只能靠任务书约束 |
| `qwen`、`glm`、`kimi` | 第二意见、批量阅读 | 需要你自己的对应账号或套餐 |
| `deepseek-claude`、`deepseek-acp` | 批量阅读、打分 | 官方 API 按量计费：用前先估花费并告诉用户 |

- 只有 `claude` / `codex` / `gemini` 能指定 `account`，且仅在用户亲自点名账号时写（命令里同时加 `--user-named`；不加时 Hub 忽略它并按额度挑号）；其余后端沿用 Hub 默认配置。
- 模型和思考强度：不写就用 Hub 默认；用户点名才写。可选值以 `hub models --kind <kind>` 的实时输出为准。
- 计划里的账号、模型是申请值，创建后用 `hub-team status` 核对实际生效值。

## 3. 组队流程（侧栏成员）

1. **开工**：`hub-team status` 确认能连（无输出、超时、报错都不算成功）；`hub accounts` 看额度。
2. **招人**：写计划文件后 `hub-team propose --plan-file 计划.json`：
   ```json
   {"goal":"这批人一起要完成什么",
    "members":[{"role":"分工（边界）","task":"任务书路径","kind":"claude","cwd":"<项目目录>","title":"侧栏显示名",
                "access":"read（审查类成员才写）"}]}
   ```
   - 成员 `cwd` 是 git 仓库主目录且不是只读成员时，Hub 会从主干替它建独立 worktree 和分支，开工消息和 `status` 里给路径与基线 SHA；不需要时写 `"worktree": false`。
   - 写清每人选这个后端的理由。招人失败（账号不存在、额度耗尽）会当场报错，先看原因再改计划，不原样重试。
   - 新任务优先复用同领域、还在队的成员；用不上的及时 `dismiss` 或关闭。
   - 只想开一个会话给用户或别的会话用、不进验收流程时，用 `hub session new`。
3. **派活与汇报**：`hub-team send --to m1 --message-file 消息.md`。成员空闲时送达；要改它正在做的事加 `--interrupt`，并说清哪条作废。成员默认留言、不叫醒负责人；卡住、失败、要拍板时加 `--wake`，交付时加 `--deliver`。
4. **验收**：成员交 300 字以内的回执 → 负责人派一个新的原生子 Agent 独立审（作者不审自己），只回「通过 / 不通过、必须改的点、建议亲自看的 1–2 处」→ 负责人抽查这 1–2 处，界面改动在真实页面截图核对。
5. **收尾与关闭成员**：成员交付验收完成后，负责人可用 `hub session close --id <编号>` 关闭名下成员会话（可恢复休眠：退出进程、释放内存与账号名额，保留卡片和历史；要返工时用 `hub session send --to <编号> --wake --message-file <文件>` 叫回）。
   - 只能关自己名下的成员，不能关负责人、前台、非本组或用户自建会话；成员不能关任何会话。
   - 一次最多 **5** 个；一次传多个编号时先只输出预览清单，核对无误后加 `--yes` 才真正关闭（单个预览也可加 `--dry-run`）。
   - 正在跑回合、用户正查看或置顶、手动拉进队的成员默认不关，确需关闭须同时加 `--force --reason "原因"`。每次关闭都记审计日志（`hub session close-log` 可查）。
6. **负责人少说话**：成员消息不逐条转述，只在里程碑、坏消息、要用户拍板时汇报；没有变化时不刷屏。

赛马计划最小样例：

```json
{"goal":"修登录竞态","race":true,"task":"同一道题的任务书路径","members":[{"kind":"claude"},{"kind":"codex"},{"kind":"gemini"}]}
```

全员交齐后 Hub 跑测试出成绩单、叫醒负责人一次；负责人派不参赛的子 Agent 当裁判，抽查后让胜者合入。

## 4. 跨会话发话与全局公告

### 4.1 `hub session send`（`--note` / `--wake` 与 `--watch`）

跨队发给普通会话或别队负责人时，`--note` 和 `--wake` **必须二选一**（同队自动转走组队队列、发给 `front` 不必二选一；外队在队成员不能越级直发，会被拦下并给出其负责人编号）：

- `--note`：**只留言入箱，不单独叫醒**。原文存成文件，对方下次被唤醒时只附一行摘要与原文路径（24 小时有效），`hub session read` 也能读到。纯知会、进展同步一律用 `--note`。
- `--wake`：**需要对方立即处理、拍板或回答**。对方忙时排队不打断，忙期间多条唤醒空闲时合成一条送达；休眠会话自动恢复。若对方在另一项目（按 git 仓库判定）且与你无同队/派生关系，必须同时写 `--reason "简明说明关联原因"`（6–200 字）。送达结果不明（`verifying=true`）时 Hub 先核实最多 5 分钟，不要急着重发。
- `--watch`：对方在**本条消息真正送达后**完成下一轮回复时，Hub 把回复摘要自动推回本会话（24 小时有效，回合结束事件秒级触发，兜底约 1 分钟）。**适用范围**：`hub session new`、跨队 `hub session send --wake`（含前台发给其他会话时默认走唤醒）以及同队自动转走组队队列的 `hub session send` 会登记 watch；**跨队 `--note` 直接入箱返回、`--to front` 直接进前台队列，两条路径都不登记 `--watch`**。
- 排队未送出的消息或箱内未冻结留言，可用 `hub session cancel --id <消息编号>` 或 `--key <操作键> [--to <收件人>]` 撤回。

### 4.2 `hub notice`（版本化全局公告）

停机、恢复开工、切环境、冻结主干这类需要全员知晓的状态，不要逐个 `session send` 群发，改用 `hub notice`：

- `hub notice set [--topic <主题>] --message "…"|--message-file <路径> [--scope <绝对目录>|global] [--urgent] [--notify-leads] [--ttl-hours 1~72]`
  - 主题用小写字母、数字和短横线（如 `master-freeze`，默认 `global`）；同主题再次 `set` 自动递增版本号并覆盖旧版，未送出的旧通知自动作废。
  - 默认零唤醒（各会话下次被跨会话唤醒时附带未读公告）；加 `--notify-leads` 给活跃负责人留言，加 `--urgent` 立即叫醒活跃负责人（不直接发给成员或休眠会话）。
  - `--scope` 填项目绝对路径时只作用于该目录及同仓 worktree；默认 `global` 全员。
- `hub notice list [--topic <主题>] [--scope <路径>|global]` 列出有效公告并标记已读。
- `hub notice clear --topic <主题> | --all` 清除公告并撤下未送出的相关通知。

## 5. 成员权限

- 默认可写。审查、复核类成员在计划里写 `"access":"read"`。
- 只读的保证程度：Claude 系由 Hub 拒绝写文件（临时目录除外）；Codex 起在只读沙箱；其余后端只靠开工消息里的约定，回执里要注明。
- 以下 5 类危险动作，Claude 系成员由 Hub 硬拦，其余后端靠约定先停下交负责人判断：① 推送、合入或改写 master/main；② 关闭、重启或 kill 正在使用的 Hub；③ 删除任务目录以外的文件；④ 改 Hub 数据目录里的配置与状态；⑤ 读取或使用按量计费的 API Key。
- 被拦时 Hub 叫醒负责人说明谁、什么命令、为什么；负责人能定就用 `hub-team pass --to m1` 放行一次，不可逆或对外的先问用户。

## 6. 护栏

- **防繁殖**：经 `hub` 建出的会话最多到第 2 层；成员不能再招 Hub 成员。
- **人数以配置为准**：上限看 Hub 设置里的团队配置，不按文字自我限流；但不为了显得忙开新成员。
- **额度**：起成员时账号余量偏低或本机内存不足，Hub 会留言提醒（不拦人）——让闲着的成员 `dismiss` 或 `hub session close`，新成员换余量多的账号。同一账号多开会话共享额度。
- **不悄悄换成按量计费**：额度满先换同后端别的账号；按量 API 用前先估「调用次数 ×（输入、输出 token）× 单价」，写进汇报，金额较大先问用户。
- 依赖目录是目录链接（junction）的 worktree 里不要 `npm ci` / `npm install`。

## 7. 出错与续跑

- **成员起不来**：先看 `hub-team status` 里的状态和失败提示里给的「终端最后一屏」文件；`restart --member` 可以按原配置重新启动；仍起不来就换后端补派，并在汇报里写明。
- **结果不明**：`hub` 命令超时，用同一个 `--key` 重试，不会重复建会话或发消息；成员卡在「结果不明」时用 `hub session resolve --id <编号> --action continue|discard`。
- **Hub 重启后**：成员可能显示 missing，`restart --member` 接回原历史；叫醒后看 `undelivered` 确认消息真的送到了。
- **长任务与进展卡**：超过约 30 分钟或需多阶段交付的任务在任务目录维护一张进展卡（文件名含「进展卡」并以 `.md` 结尾，如 `进展卡.md`），第一块用 `## 给用户看` 并包含固定行首（`这件活`、`状态`、`一句话`、`进度`、`新发现`、`等你拍板`、`白话解读`），每到里程碑整块重写；换号或压缩后先读卡再继续。
