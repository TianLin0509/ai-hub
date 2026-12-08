#!/bin/bash
# macOS 版 install-provider.ps1：安装一家官方 AI CLI（已安装则保留，不升级）。
#   用法：scripts/install-provider.sh claude|codex|gemini [--dry-run]
# Claude / Codex 走官方原生安装脚本；Gemini 走官方 @google/gemini-cli（命令名 gemini），经 npm 全局安装。
set -euo pipefail

provider="${1:-}"
dry_run=0
[[ "${2:-}" == "--dry-run" || "${2:-}" == "-n" ]] && dry_run=1
case "$provider" in claude|codex|gemini) ;; *) echo "用法：$0 claude|codex|gemini [--dry-run]" >&2; exit 2;; esac

find_provider() {
  local found
  found="$(command -v "$provider" 2>/dev/null || true)"
  if [[ -n "$found" ]]; then echo "$found"; return; fi
  for dir in "${CODEX_INSTALL_DIR:-}" "$HOME/.local/bin" "$HOME/.npm-global/bin" /opt/homebrew/bin /usr/local/bin; do
    [[ -n "$dir" && -x "$dir/$provider" ]] && { echo "$dir/$provider"; return; }
  done
}

existing="$(find_provider || true)"
if [[ -n "$existing" ]]; then
  echo "$provider 已安装：$existing（保留现有安装，不做升级）"
  exit 0
fi

if [[ "$provider" == "gemini" ]]; then
  command -v npm >/dev/null 2>&1 || { echo "Gemini 需要 Node.js 22+ 与 npm。请先装 Node.js LTS（https://nodejs.org/en/download 或 brew install node@22），重开终端后再试。" >&2; exit 2; }
  echo "将用 npm 全局安装官方 @google/gemini-cli"
  (( dry_run )) && exit 0
  npm install --global '@google/gemini-cli'
else
  if [[ "$provider" == "codex" ]]; then url="https://chatgpt.com/codex/install.sh"; else url="https://claude.ai/install.sh"; fi
  echo "将下载并运行官方安装脚本：$url"
  (( dry_run )) && exit 0
  installer="$(mktemp -t ai-hub-provider)"
  trap 'rm -f "$installer"' EXIT
  curl -fsSL --max-time 90 "$url" -o "$installer"
  if [[ "$provider" == "codex" ]]; then CODEX_NON_INTERACTIVE=1 sh "$installer"; else bash "$installer"; fi
fi

installed="$(find_provider || true)"
[[ -n "$installed" ]] || { echo "安装程序已退出，但找不到 $provider 命令；请重开终端核对官方安装。不计为成功。" >&2; exit 1; }
"$installed" --version || { echo "找到 $installed，但版本检查失败。" >&2; exit 1; }
echo "CLI 安装已验证。回到 AI Hub 点「重新检测」，再到账号中心登录。模型权限尚未检查。"
