#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VER="$(node -p "require('$ROOT/package.json').version")"
APP="$ROOT/dist/mac-arm64/AI Hub.app"
OUT="$ROOT/dist/AIHub-${VER}-mac-arm64.dmg"

if [ ! -d "$APP" ]; then
  echo "Error: $APP not found. Run electron-builder --mac dir first." >&2
  exit 1
fi

STAGE="$(mktemp -d /tmp/aihub-dmg.XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT
cp -c -R "$APP" "$STAGE/AI Hub.app" 2>/dev/null || cp -R "$APP" "$STAGE/AI Hub.app"
ln -s /Applications "$STAGE/Applications"

rm -f "$OUT"
hdiutil create -volname "AI Hub ${VER}" -srcfolder "$STAGE" -ov -format UDZO "$OUT" >/dev/null
echo "Built DMG: $OUT ($(du -h "$OUT" | cut -f1))"
