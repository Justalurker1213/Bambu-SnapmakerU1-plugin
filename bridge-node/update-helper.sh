#!/bin/bash
# update-helper.sh - finishes a self-update started from the Device tab
# (About -> Update now) on Linux. See updater.js and traps.md #169.
#
# The Bridge has already downloaded, checked and unpacked the release. It starts
# this script outside its own systemd unit (systemd-run) or detached, so the
# script survives the Bridge being stopped. Steps:
#   1. build the new Bridge next to the old one (<bridge>.new) and npm install
#      there, so a failure leaves the running Bridge untouched
#   2. stop the Bridge, swap the folders, start it again
#   3. wait for the new version to answer; if it doesn't, put the old one back
# Settings live in ~/.config/BambuStudio-Bridge and are not touched. Printer
# profiles are not updated here (they may need sudo): run reinstall.sh for that.
#
# Input (environment): UPD_PKG_DIR, UPD_BRIDGE_DIR, UPD_STATUS_FILE, UPD_VERSION,
# optional UPD_PORT (13628), UPD_NODE (node binary), UPD_OLD_PID (Bridge PID).
set -u

: "${UPD_PKG_DIR:?}" "${UPD_BRIDGE_DIR:?}" "${UPD_STATUS_FILE:?}" "${UPD_VERSION:?}"
PORT="${UPD_PORT:-13628}"
NODE="${UPD_NODE:-$(command -v node)}"
export PATH="$(dirname "$NODE"):$PATH"
SERVICE="bambustudio-bridge.service"
BRIDGE="${UPD_BRIDGE_DIR%/}"
NEW="$BRIDGE.new"
OLD="$BRIDGE.old"
LOG="$(dirname "$UPD_STATUS_FILE")/update-install.log"

log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

# status <state> [message] [error] - atomic write of the JSON the Bridge reads
status() {
    "$NODE" -e '
const fs = require("fs");
const [f, state, version, message, error] = process.argv.slice(1);
fs.writeFileSync(f + ".tmp", JSON.stringify({ state, version, message, error, at: Date.now() }));
fs.renameSync(f + ".tmp", f);' "$UPD_STATUS_FILE" "$1" "$UPD_VERSION" "${2:-}" "${3:-}"
    log "status: $1 ${2:-}${3:-}"
}

fail() {
    log "FAILED: $1"
    status failed "" "$1"
    rm -rf "$NEW"
    exit 1
}

USE_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet "$SERVICE" 2>/dev/null; then
    USE_SYSTEMD=1
fi

port_open() {
    "$NODE" -e '
const s = require("net").connect(+process.argv[1], "127.0.0.1");
s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(1));
setTimeout(() => process.exit(1), 1000);' "$PORT"
}

bridge_version() {
    "$NODE" -e '
fetch("http://127.0.0.1:" + process.argv[1] + "/api/bridge/config", { signal: AbortSignal.timeout(2000) })
  .then((r) => r.json()).then((j) => console.log(j.version || "")).catch(() => {});' "$PORT"
}

stop_bridge() {
    if [ "$USE_SYSTEMD" = 1 ]; then
        systemctl --user stop "$SERVICE"
    else
        [ -n "${UPD_OLD_PID:-}" ] && kill "$UPD_OLD_PID" 2>/dev/null
    fi
    for _ in $(seq 1 20); do port_open || return 0; sleep 0.5; done
    log "Bridge still listening on $PORT after stop"
    return 0
}

start_bridge() {
    if [ "$USE_SYSTEMD" = 1 ]; then
        systemctl --user start "$SERVICE"
    else
        # Same as install.sh's fallback (no systemd): detached start-bridge.sh.
        # The Bridge writes its own bridge.log.
        (cd "$BRIDGE" && setsid nohup ./start-bridge.sh >/dev/null 2>&1 < /dev/null &)
    fi
}

wait_for_version() {
    for _ in $(seq 1 40); do
        [ "$(bridge_version)" = "$1" ] && return 0
        sleep 1
    done
    return 1
}

log "=== Update to v$UPD_VERSION (package $UPD_PKG_DIR, bridge $BRIDGE, systemd=$USE_SYSTEMD) ==="
[ -f "$UPD_PKG_DIR/bridge-node/server.js" ] || fail "The downloaded package is incomplete (no bridge-node/server.js)"
[ -d "$BRIDGE" ] || fail "Bridge folder not found: $BRIDGE"

# ── 1. Build the new Bridge beside the old one ──
status installing "Preparing v$UPD_VERSION"
rm -rf "$NEW"
cp -a "$UPD_PKG_DIR/bridge-node" "$NEW" || fail "Could not copy the new Bridge files"
if [ -d "$UPD_PKG_DIR/bridge/web" ]; then
    rm -rf "$NEW/web"
    cp -a "$UPD_PKG_DIR/bridge/web" "$NEW/web" || fail "Could not copy the new Device tab files"
fi
# Reuse the installed dependencies; npm then only fetches what changed.
[ -d "$BRIDGE/node_modules" ] && cp -a "$BRIDGE/node_modules" "$NEW/node_modules"
NPM="$(dirname "$NODE")/npm"
[ -x "$NPM" ] || NPM="$(command -v npm)"
[ -n "$NPM" ] || fail "npm not found"
status installing "Installing dependencies"
if ! (cd "$NEW" && "$NPM" install --omit=dev --no-audit --no-fund) >> "$LOG" 2>&1; then
    fail "npm install failed (details in update-install.log). The current Bridge was not changed."
fi
chmod +x "$NEW/start-bridge.sh" "$NEW/update-helper.sh" 2>/dev/null

# ── 2. Swap and restart ──
OLD_VERSION="$(bridge_version)"
status restarting "Restarting the Bridge"
stop_bridge
rm -rf "$OLD"
if ! mv "$BRIDGE" "$OLD"; then
    start_bridge
    fail "Could not move the old Bridge folder aside"
fi
if ! mv "$NEW" "$BRIDGE"; then
    mv "$OLD" "$BRIDGE"
    start_bridge
    fail "Could not move the new Bridge into place"
fi
start_bridge

# ── 3. Confirm, or roll back ──
if wait_for_version "$UPD_VERSION"; then
    rm -rf "$OLD"
    status done "Updated to v$UPD_VERSION"
    log "=== Done ==="
    exit 0
fi

log "New Bridge did not answer as v$UPD_VERSION, rolling back to ${OLD_VERSION:-the previous version}"
# Write the result before the old Bridge starts: it reads status.json on startup.
status failed "" "v$UPD_VERSION didn't start, so the previous version was restored. Details in update-install.log and bridge.log."
stop_bridge
rm -rf "$BRIDGE.failed"
mv "$BRIDGE" "$BRIDGE.failed"
mv "$OLD" "$BRIDGE"
start_bridge
wait_for_version "$OLD_VERSION" || log "Previous version did not answer either"
exit 1
