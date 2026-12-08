# AI Hub

把你自己的 Claude Code、Codex、Gemini CLI、Kimi 等 AI 放进一个 Windows 桌面工作台：单独对话、多 AI 群聊、组队分工、历史检索、文件预览、记忆文件库与能力管理。

这是 AI Hub 的公开发行版，当前 **v1.3.2**，同步自上游 **1.6.1202**（具体提交见 `community-edition.json`）。它不附带任何人的账号、聊天记录、私人模块或私人服务。MIT 开源；AI 服务的账号、订阅和用量由你自己提供。

> 🍎 **macOS 用户**：本仓库提供 Apple Silicon（arm64）的 macOS 移植，源码路线 `./install.sh`（装依赖并生成 `AI Hub.app`）＋ `./start.command`（启动），打包用 `npm run dist:mac`（DMG/ZIP）。CLI 用 `scripts/install-provider.sh` 补装。详见 [docs/MACOS.md](docs/MACOS.md)。

## 最省事：让你的 AI 编码助手代装

把下面这段话原样发给你正在用的 Agent（Claude Code、Codex、Cursor 等都可以），它会读完本仓库的说明后替你装好、配好、验收：

> 请安装 https://github.com/TianLin0509/ai-hub 的 v1.3.2。先读 AGENTS.md 和 docs/AGENT-QUICKSTART.md，走免 Node/Git/Python 的便携安装路线，校验下载并保留本机已有的 Hub 和 CLI。复用已有 CLI，缺少时问我要用哪家再补装。打开官方登录让我本人授权，不读取或索取密钥。确认首页检测、一条真实消息和重启恢复，报告实际验证结果。如果装不上，按 docs/AGENT-QUICKSTART.md 的「装不上时的诊断报告」整理给我。

你只需要做两件事：在弹出的官方页面里登录自己的 AI 账号；看 Agent 最后给的验收结果。

## 自己动手：一段命令

Windows 10/11 x64，在 PowerShell 粘贴执行。Hub 自带运行时，**不需要 Node、Git、Python 或管理员权限**：

```powershell
$setup = Join-Path $env:TEMP ('ai-hub-install-' + [guid]::NewGuid() + '.ps1')
Invoke-WebRequest -UseBasicParsing 'https://github.com/TianLin0509/ai-hub/releases/download/v1.3.2/install-release.ps1' -OutFile $setup
powershell -NoProfile -ExecutionPolicy Bypass -File $setup -Version v1.3.2
```

脚本下载并校验便携 ZIP，按版本安装、创建桌面入口并启动。重复执行会复用已验证的版本，旧版本和用户数据都保留。电脑上还没有 AI CLI 时，在最后一行加 `-Provider codex` 或 `-Provider claude`，脚本会调用官方原生安装器；已有 CLI 不会重复安装。**登录授权和模型使用权仍由你本人提供。**

窗口标题会显示 `AI Hub v1.3.2（上游 1.6.1202）`，报告问题时请带上这一行。

## 检查更新

在已安装的 AI Hub 中打开「设置 → 检查更新」，按提示下载并安装。没有「检查更新」入口的旧版用户，需要先从 GitHub Releases 安装一次新版。

Hub 连不上 GitHub 时，可以开启代理后重试。如果 Hub 已验签并保存该版本的清单，也可用浏览器下载提示中的更新文件，直接拖进更新窗口。Hub 会核对清单签名及文件的 SHA-256，任何一项校验失败都会拒绝安装。便携版遇到运行时升级时，请从发布页下载新版便携包。

## 装不上怎么办

让你的 Agent 按 [Agent 安装手册](docs/AGENT-QUICKSTART.md) 的「装不上时的诊断报告」跑一遍：它会收集安装回执、环境诊断和错误原文，告诉你卡在哪一步、是网络、权限、CLI 还是账号问题，以及下一步该谁做什么。把这份报告发给分享给你的人，就能远程定位。

完整 [Agent 安装手册](docs/AGENT-QUICKSTART.md) · [二次开发指南](docs/CUSTOMIZE.md) · [架构与复用地图](docs/ARCHITECTURE.md)。安装包的 `resources/guides` 里也有这些说明，离线可读。

## 从源码安装 / 开发

需要 Windows 10/11 x64 和 Node.js 22 以上的 LTS 版本，不需要管理员权限。

```powershell
git clone https://github.com/TianLin0509/ai-hub.git
cd ai-hub
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Launch
```

没有 Git 时，在仓库页面选 Code → Download ZIP，解压到自己的目录，双击 `install.bat`。

## 第一次打开

首页会检测本机装了哪些 AI CLI，点「登录 / 检查账号」进入账号中心。已有的 CLI 登录可以直接复用；首次授权在提供方自己的官方窗口里完成。**装了 CLI 不等于已登录，已登录也不等于有模型权限或额度。**

## 包含的功能

- Claude / Codex 在真实终端（PTY）里运行，卡片视图与终端视图可切换；停止、审批、恢复、分支会话与会话独占。
- 多 AI 群聊：几个 AI 在同一个群里讨论同一件事；需要分工时用下面的「组队」。
- 前台助理：一个常驻的前台会话，听懂你要做的事、派给负责人会话、转述汇报，也能记备忘、到点提醒；默认人设与通用规则都是中性的，可在「规则」页和前台守则里改成你自己的。
- 组队：会话里可用 `hub` / `hub-team` 命令新开会话、招侧栏成员（Claude、Codex、Gemini 等）、派活与验收；随包附带的 `hub-driver` skill 启动时自动装进 `~/.agents/skills/` 与 `~/.claude/skills/`（已有同名目录不覆盖），所有后端的会话都默认知道去读它：在任何会话里说「组个队做 X」即可。
- 语音输入（可选）：边说边出字、个人词库、按键说话；本地识别或你自己的云端语音 Key。
- 本地历史检索、文件预览与文件管理、沉浸式阅读、工作区、记忆文件库和按需造梦。
- 资源面板：CPU/GPU/内存/磁盘占用、进程与磁盘清理（先预览再执行）。
- 账号中心、模型与思考档位、能力（MCP / 技能 / 插件）管理、可选 API 接入。

可选功能用到的云服务（语音识别、快速回答、自动起名等）都需要你自己的 Key，不配置就不启用。

## Hub 会改动你电脑上的哪些配置

为了知道每个 AI 何时开始、何时完成，Hub 需要在 CLI 自己的配置里登记状态回报（hook）。社区版的 hook 由系统自带的 Windows PowerShell 执行，只在 Hub 启动的会话里生效；你在终端里单独运行的 CLI 不受影响。

| 位置 | 写入内容 |
|---|---|
| `~/.claude/settings.json` | Hub 的 hook 条目；没有状态栏时补一个静默状态栏。**不改你的全局权限模式** |
| `~/.claude/scripts/` | hook 转发脚本 |
| `~/.codex/hooks.json`、`~/.codex/config.toml` | Hub 的 hook 条目与对应的信任记录；缺少时补一行上下文余量状态栏设置 |
| `~/.codex/hub-scripts/` | hook 转发脚本 |

其余数据都在 `%USERPROFILE%\.ai-hub-community`。Hub 启动的 Claude 会话使用 `--permission-mode bypassPermissions`，Codex 会话使用 Codex 的免确认模式，AI 可以直接修改工作目录里的文件并运行命令，请只在你愿意交给 AI 的目录里使用。详见 [PRIVACY.md](PRIVACY.md) 与 [INSTALL.md](INSTALL.md)。

## 开发与检查

```powershell
node scripts/doctor.js
npm test
node scripts/audit-public.js
node tests/e2e-community-cdp.js
```

安装说明：[INSTALL.md](INSTALL.md) · Agent 手册：[AGENTS.md](AGENTS.md) · 数据边界：[PRIVACY.md](PRIVACY.md) · 验证记录：[VALIDATION.md](docs/VALIDATION.md)
