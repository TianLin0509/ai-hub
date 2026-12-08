# AI Hub macOS 移植说明

本仓库在 Windows 版 [AI Hub](https://github.com/TianLin0509/ai-hub)（v1.3.2，上游 1.6.1202）之上，新增了一套 **macOS（Apple Silicon / arm64）** 源码运行与打包路线。核心会话、账号、IPC、渲染层与 Windows 版共用同一份代码，平台差异全部收敛在 `process.platform === 'darwin'` 分支里，不另起炉灶。

- 产品显示名：**AI Hub**（`package.json` 的 `build.productName`、`build.appId: com.ai-hub.community`）
- 同步基线：上游 `v1.3.2`，与 `community-edition.json` 的 `productName/version/upstreamVersion` 一致
- 桌面 App 身份：源码版生成 `~/Applications/AI Hub.app`（`scripts/brand-mac-app.js`），与完整版 `AI Group.app` 互不干扰

## 系统要求

| 项 | 要求 |
| --- | --- |
| 系统 | macOS 12.0+ |
| 架构 | Apple Silicon（arm64）；Intel 仅源码路线可用 |
| Node.js | 22+ LTS（仅源码/开发需要，发布版自带运行时） |
| 磁盘 | 独立目录，不与其他 Hub 安装混用 |

## 源码安装与启动

```bash
git clone https://github.com/TianLin0509/ai-hub.git ai-hub-mac
cd ai-hub-mac
./install.sh --launch
```

`install.sh` 对应 Windows 的 `install.ps1`，做的事：

1. 检查 Node.js 22+（`--check` 只跑 `node scripts/doctor.js` 诊断）；
2. `npm ci` 安装依赖，补齐 Electron 运行时；
3. `node scripts/fix-node-pty.js` 修补 node-pty（`postinstall` 也会跑）；
4. `node scripts/doctor.js` 安装诊断；
5. `node scripts/brand-mac-app.js` 生成品牌化的 `~/Applications/AI Hub.app`。

常用参数：`--launch` 装完即启动、`--no-app` 不生成启动器、`--check` 只诊断。

启动入口：

- Finder 里双击 `start.command`；
- 或打开「应用程序」里的 **AI Hub**；
- 或终端里 `./start.command`。

`start.command` 优先打开 `~/Applications/AI Hub.app`（与运行时同一个 App 身份，钥匙串/麦克风权限只认这一个），找不到时退回直接用本仓库的 Electron 启动。

## 打包发布版

```bash
npm run dist:mac
```

`electron-builder` 输出到 `dist/mac-arm64/`：

- `AIHub-1.3.2-mac-arm64.dmg`
- `AIHub-1.3.2-mac-arm64.zip`

打包配置在 `package.json` 的 `build.mac`：目标 `dmg`+`zip`、`arch: arm64`、图标 `build/icon.icns`、adhoc 签名（`identity: "-"`、`hardenedRuntime: false`）、`LSMinimumSystemVersion: 12.0`、麦克风用途说明。脚本走 `build.extraResources`（`scripts → resources/scripts`），主进程优先从 `process.resourcesPath/scripts` 找打包脚本，因此无需像 Windows 那样在 `mac.files` 里再复制一份。

> 注意：adhoc 签名未公证。首次打开 DMG 里的 App 时，macOS 可能要求「移到废纸篓」之外手动放行（系统设置 → 隐私与安全性）。组织有软件准入/公证要求时，按组织流程补签名与公证。

## 接入自己的 AI CLI

与 Windows 版一致：先复用本机已装的 CLI，缺失时再装。macOS 用 `scripts/install-provider.sh`（对应 `install-provider.ps1`）：

```bash
scripts/install-provider.sh codex     # 官方 Codex
scripts/install-provider.sh claude    # Claude Code（npm）
scripts/install-provider.sh gemini    # @google/gemini-cli（npm）
```

CLI 探测优先走 PATH 和 `~/.local/bin`、`~/.claude/local`、Homebrew 等位置（`core/platform-shell.js` 的 `unixHomeCliDirs` / `unixCliSearchDirs`）。装好后到账号中心打开官方登录入口，由你本人完成授权。

## 测试与验证

```bash
npm test                        # 单元测试（含 tests/unit-macos.test.js、tests/unit-macos-port.test.js）
node tests/e2e-community-cdp.js # CDP 端到端（macOS 走 sh + curl 模拟 CLI）
node scripts/doctor.js          # 安装诊断
node scripts/audit-public.js    # 公开版内容审计
```

- `npm test` 在 macOS 上会自动跳过 Windows 专属用例（PowerShell 安装布局等），跑 POSIX shell 登录脚本、CLI 探测、进程枚举、粘贴板路径、后台窗口等 Mac 用例。
- E2E 用 `tests/fixtures/fake-claude.js`（POSIX 假 Claude CLI）与 `session-hub-hook.sh` 中继，不联网、不碰真实账号。

## 上游同步

macOS 移植分支 `feat/macos-port` 需要跟上上游时，用一键同步工具（Python 3 标准库，无第三方依赖）：

```bash
python3 scripts/sync-upstream-mac.py --check            # 只读：对比上游与本机 tag
python3 scripts/sync-upstream-mac.py --dry-run --tag v1.3.2  # 演练：拉树/复用统计，不写 git
python3 scripts/sync-upstream-mac.py --tag v1.3.2       # 真实同步：快照 main + 打 tag + 合并
```

它通过 GitHub API 查上游最新 release tag（`gh auth token` / 环境变量 / 匿名三级探测），网络按 **macOS 系统代理（`scutil --proxy` 动态读取，不再写死端口）→ 环境变量代理 → 直连** 三重兜底。拉取源码树时先从本机 `.git` 对象及环境变量 `HUB_REUSE_REPOS` 指定的额外本地仓库（可选，冒号分隔）复用相同 SHA 的 blob，仅对缺失文件 16 并发下载——无 token 时走 `raw.githubusercontent.com/<tag>/<url 编码路径>` 彻底绕开 60 次/小时匿名 API 限流，有 token 时走 `/git/blobs`；在 `main` 上提交上游快照并打 tag，在 `feat/macos-port` 上建备份分支 `backup/mac-before-<tag>` 后 `git merge main --no-edit`，最后生成 `.mac-port/sync-report.md`（冲突文件、上游新增含 Windows 专属关键词的文件、无冲突时自动跑 `node --check` + `npm test` + `audit-public` 的结果）。

## 与 Windows 版的主要差异

| 维度 | Windows | macOS |
| --- | --- | --- |
| 终端 | PowerShell（`session-hub-hook.ps1`、`hub.cmd`） | `/bin/zsh`（`session-hub-hook.sh`、`hub.sh`） |
| 源码安装 | `install.ps1` | `install.sh` |
| 启动 | `start.bat` / `.exe` | `start.command` / `AI Hub.app` |
| CLI 补装 | `install-provider.ps1` | `install-provider.sh` |
| Gemini 后端 | — | `@google/gemini-cli`（npm） |
| 进程枚举 | PowerShell `Get-Process` | `/bin/ps`（`core/posix-process-list.js`） |
| 剪贴板路径 | Windows 剪贴板 | `pbcopy/pbpaste` + `NSFilenamesPboardType` |
| 打包 | `dist --win`（NSIS） | `dist:mac`（DMG+ZIP，arm64） |

## v1.3.2 新特性在 macOS 的说明

- **卡片模式**：会话以卡片流展示（`renderer/card-*.js`、`turn-card-renderer.js` 等），支持多选、快照排序、历史翻页/搜索、`--note` 留言预览等；与 Windows 共用同一套渲染逻辑，macOS 无额外差异。
- **系统代理自动识别**：Windows 发行版从注册表读系统代理（`core/system-proxy-fallback.js`）；macOS 侧 CLI 环境在 `core/platform-shell.js` 用 `scutil --proxy` 读取系统设置里的 HTTP(S) 代理，`scripts/sync-upstream-mac.py` 同步时同样动态读 `scutil --proxy`，都不写死端口。
- **定时页**：`renderer/timer-page.js`（主进程 `main/timer-tasks-main.js`、调度 `core/timer-tasks/service.js`）提供「定时」Tab，一屏看当天所有定时任务（唤醒会话 / 新开会话 / 后台跑命令）；跨平台共用，macOS 走 `/bin/zsh` 与 `ps` 枚举。
- **更新器**：`core/app-update/`（`downloader.js` / `apply.js` / `signature.js` / `manifest.js`）提供版本检测与更新；macOS 侧按 adhoc 签名的限制走本地导入/手动替换，详见「打包发布版」与「已知限制」。

## 已知限制

- 仅 Apple Silicon 提供打包产物；Intel Mac 走源码路线。
- 打包产物为 adhoc 签名，未公证（见上）。
- POSIX 绝对路径识别（`renderer/path-candidates.js`）暂不支持含空格的路径（正则字符类排除 `\s`），含空格路径仍可作为相对路径命中。
