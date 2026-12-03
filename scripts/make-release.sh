#!/bin/bash
# Build the release ZIP: dist/Snapmaker-U1-BambuStudio-v<version>.zip
# Everything sits in one top-level folder so it unzips cleanly. Version comes
# from bridge-node/package.json. Needs: zip, node.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=$(node -p "require('./bridge-node/package.json').version")
NAME="Snapmaker-U1-BambuStudio-v${VERSION}"
STAGE="$(mktemp -d)/$NAME"
OUT="dist/${NAME}.zip"

ITEMS=(
  install.bat install-console.bat install-gui.ps1 install.ps1 install-common.psm1
  configure.bat configure.ps1 configure.sh
  reinstall.bat reinstall.ps1 uninstall.bat uninstall.ps1
  install.sh reinstall.sh uninstall.sh
  Snapmaker.json Snapmaker bridge bridge-node
  README.md traps.md LICENSE
)

mkdir -p "$STAGE" dist
for item in "${ITEMS[@]}"; do
  [ -e "$item" ] || { echo "missing: $item" >&2; exit 1; }
  cp -R "$item" "$STAGE/"
done
# Never ship dependencies, build output or local test files
rm -rf "$STAGE/bridge-node/node_modules" "$STAGE/bridge-node/dist" "$STAGE/bridge-node/test" \
       "$STAGE/bridge-node/package-lock.json" "$STAGE/bridge/web/dist"
chmod +x "$STAGE"/*.sh "$STAGE/bridge-node/start-bridge.sh"

# Windows batch files must be CRLF (they may come from an LF checkout)
for f in "$STAGE"/*.bat; do
  sed -i 's/\r$//; s/$/\r/' "$f"
done

rm -f "$OUT"
(cd "$(dirname "$STAGE")" && zip -qr -X "$OLDPWD/$OUT" "$NAME")
rm -rf "$(dirname "$STAGE")"
echo "Built $OUT ($(du -h "$OUT" | cut -f1))"
