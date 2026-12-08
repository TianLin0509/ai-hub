#!/bin/bash
# macOS 源码启动（对应 start.bat）。可在 Finder 里双击。
set -euo pipefail
cd "$(dirname "$0")"
unset ELECTRON_RUN_AS_NODE
root="$(pwd)"
# 优先打开「AI Hub.app」（scripts/brand-mac-app.js 生成的品牌副本，指向本仓库时才用）：
# 两个入口用同一个 App 身份，钥匙串里的加密密钥、麦克风权限都只认这一个；已在运行时只是切到前台。
app="$HOME/Applications/AI Hub.app"
if [[ -x "$app/Contents/MacOS/AI Hub" ]] && grep -qF "\"repo\": \"$root\"" "$app/Contents/Resources/ai-hub-community-source.json" 2>/dev/null; then
  exec open -a "$app"
fi
electron="$root/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [[ ! -x "$electron" ]]; then
  echo "请先运行 ./install.sh"
  read -r -p "按回车关闭…" _
  exit 1
fi
# 绝对路径启动：进程列表里的命令行带着仓库目录，Hub 才认得出源码版的自己（core/process-reclaim.js）。
# 与 Terminal 脱离：关掉这个终端窗口不会结束 Hub。
nohup "$electron" "$root" >/dev/null 2>&1 &
disown
