#!/bin/bash
# Re-run the Bridge setup (printer connection, Spoolman, remote access) without
# reinstalling, then restart the Bridge so the changes apply.
# Usage: ./configure.sh            (all settings)
#        ./configure.sh spoolman   (one section: printer | spoolman | remote)
set -e

XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
BRIDGE_CONFIG_DIR="$XDG_CONFIG/BambuStudio-Bridge"
BRIDGE_INSTALL_DIR="$XDG_DATA/BambuStudio-Bridge/bridge"
BRIDGE_PORT=13628

if [ ! -f "$BRIDGE_INSTALL_DIR/setup-wizard.js" ]; then
    echo -e "\033[31m  The Bridge isn't installed (or is an older version). Run ./install.sh first.\033[0m"
    exit 1
fi

ARGS=(--config-dir "$BRIDGE_CONFIG_DIR")
[ -n "$1" ] && ARGS+=(--section "$1")
node "$BRIDGE_INSTALL_DIR/setup-wizard.js" "${ARGS[@]}"

echo ""
echo "  Restarting the Bridge to apply the settings..."
if systemctl --user is-enabled bambustudio-bridge.service >/dev/null 2>&1; then
    systemctl --user restart bambustudio-bridge.service
else
    PID=$(ss -tlnp 2>/dev/null | grep ":${BRIDGE_PORT}" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
    [ -n "$PID" ] && kill "$PID" 2>/dev/null && sleep 1
    nohup "$BRIDGE_INSTALL_DIR/start-bridge.sh" >/dev/null 2>&1 &
fi
sleep 2
if ss -tlnp 2>/dev/null | grep -q ":${BRIDGE_PORT}"; then
    echo -e "\033[32m  Bridge is running on http://127.0.0.1:${BRIDGE_PORT}\033[0m"
else
    echo -e "\033[33m  [!] Bridge did not come back up - check $BRIDGE_CONFIG_DIR/bridge.log\033[0m"
fi
