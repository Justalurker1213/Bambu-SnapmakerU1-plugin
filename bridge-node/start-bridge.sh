#!/bin/bash
# BambuStudio Bridge Linux launcher
# Starts the Node.js Bridge server for Snapmaker U1 compatibility
BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$BRIDGE_DIR"

# Use node from PATH, or override with BRIDGE_NODE=/path/to/node.
# (NODE_PATH used to be the override, but it's Node's own module-folder
# variable: when set to a folder the Bridge couldn't start. Still honored if it
# points at an executable file.)
if [ -n "${BRIDGE_NODE:-}" ]; then
    NODE_BIN="$BRIDGE_NODE"
elif [ -n "${NODE_PATH:-}" ] && [ -f "$NODE_PATH" ] && [ -x "$NODE_PATH" ]; then
    NODE_BIN="$NODE_PATH"
else
    NODE_BIN="$(command -v node)"
fi

exec "$NODE_BIN" server.js
