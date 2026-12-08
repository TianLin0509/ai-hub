#!/bin/bash
# macOS 源码安装（对应 Windows 的 install.ps1）。
#   ./install.sh            安装依赖、诊断，并在“应用程序”里创建 AI Hub 启动器
#   ./install.sh --launch   安装后立即启动
#   ./install.sh --no-app   不创建启动器
#   ./install.sh --check    只输出诊断
# 需要 Node.js 22+。只使用本目录自己的 node_modules。
set -euo pipefail
cd "$(dirname "$0")"
[[ "$(uname -s)" == Darwin ]] || { echo "此入口仅支持 macOS。" >&2; exit 1; }
launch=0; make_app=1; check_only=0
for arg in "$@"; do
  case "$arg" in
    --launch) launch=1;; --no-app) make_app=0;; --check) check_only=1;;
    *) echo "未知参数：$arg" >&2; exit 2;;
  esac
done

command -v node >/dev/null || { echo "需要 Node.js 22+：https://nodejs.org/en/download （或 brew install node@22），装好后重开终端。" >&2; exit 1; }
major="$(node -p 'process.versions.node.split(".")[0]')"
(( major >= 22 )) || { echo "需要 Node.js 22+，当前 $(node --version)。" >&2; exit 1; }
if (( check_only )); then node scripts/doctor.js; exit $?; fi
[[ -L node_modules ]] && { echo "拒绝通过 node_modules 符号链接安装，请使用独立副本。" >&2; exit 1; }

npm ci --no-audit --no-fund || { echo "npm ci 失败，请检查网络/代理与上方输出；安装未完成。" >&2; exit 1; }
# npm 可能跳过依赖安装脚本；仅在正式安装流程补齐 Electron 下载。
electron="node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [[ ! -x "$electron" ]]; then
  node node_modules/electron/install.js || { echo "Electron 下载失败，安装未完成。" >&2; exit 1; }
fi
node scripts/fix-node-pty.js
node scripts/doctor.js || { echo "安装诊断未通过（见上方 JSON 的 requirements），安装未完成。" >&2; exit 1; }

if (( make_app )); then
  node scripts/brand-mac-app.js
fi

chmod +x start.command scripts/install-provider.sh
(( launch )) && ./start.command
echo "AI Hub 已安装。启动：./start.command 或“应用程序”里的启动器；再到账号中心连接你自己的 AI 账号。"
