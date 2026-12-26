#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_ID="$(tr -d '[:space:]' < "$ROOT_DIR/extension-id.txt")"
HOST_NAME="com.brainwires.agy_chrome"
HOST_EXEC="$ROOT_DIR/native-host/run-host.sh"

chmod +x "$HOST_EXEC" "$ROOT_DIR/native-host/host.mjs" "$ROOT_DIR/mcp-server/server.mjs" "$ROOT_DIR/mcp-server/cli.mjs"

NODE_BIN=""
for cand in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    NODE_BIN="$cand"
    break
  fi
done
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: node binary not found" >&2
  exit 1
fi

MANIFEST_JSON=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Antigravity for Chrome (agy) Native Messaging Bridge",
  "path": "$HOST_EXEC",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
)

# Register Native Messaging Host for Chromium-based browsers on macOS & Linux
if [ "$(uname -s)" = "Darwin" ]; then
  TARGET_DIRS=(
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    "$HOME/Library/Application Support/Google/Chrome Canary/NativeMessagingHosts"
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts"
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts"
  )
else
  TARGET_DIRS=(
    "$HOME/.config/google-chrome/NativeMessagingHosts"
    "$HOME/.config/chromium/NativeMessagingHosts"
    "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts"
    "$HOME/.config/microsoft-edge/NativeMessagingHosts"
  )
fi

for dir in "${TARGET_DIRS[@]}"; do
  parent="$(dirname "$dir")"
  if [ -d "$parent" ] || [[ "$dir" == *"Google/Chrome/"* ]] || [[ "$dir" == *"google-chrome/"* ]]; then
    mkdir -p "$dir"
    printf '%s\n' "$MANIFEST_JSON" > "$dir/$HOST_NAME.json"
    echo "Installed Native Messaging manifest -> $dir/$HOST_NAME.json"
  fi
done

# Install Antigravity (agy) plugin to ~/.gemini/config/plugins/agy-chrome
PLUGIN_DST="$HOME/.gemini/config/plugins/agy-chrome"
mkdir -p "$PLUGIN_DST/skills/agy-chrome"
cp "$ROOT_DIR/plugin/plugin.json" "$PLUGIN_DST/plugin.json"
cp "$ROOT_DIR/plugin/skills/agy-chrome/SKILL.md" "$PLUGIN_DST/skills/agy-chrome/SKILL.md"

cat > "$PLUGIN_DST/mcp_config.json" <<EOF
{
  "mcpServers": {
    "agy_chrome": {
      "command": "$NODE_BIN",
      "args": [
        "$ROOT_DIR/mcp-server/server.mjs"
      ]
    }
  }
}
EOF
echo "Installed agy plugin -> $PLUGIN_DST"

# Install convenience CLI symlink in ~/.local/bin
mkdir -p "$HOME/.local/bin"
ln -sf "$ROOT_DIR/mcp-server/cli.mjs" "$HOME/.local/bin/agy-chrome-cli"
echo "Installed CLI symlink -> $HOME/.local/bin/agy-chrome-cli"

echo ""
echo "============================================================"
echo "Antigravity for Chrome (agy) installed!"
echo "Extension ID: $EXT_ID"
echo ""
echo "One-time Chrome setup (takes 10 seconds):"
echo "  1. Open chrome://extensions in Chrome"
echo "  2. Enable 'Developer mode' (top right)"
echo "  3. Click 'Load unpacked' and select:"
echo "     $ROOT_DIR/extension"
echo ""
echo "The extension connects automatically over Native Messaging —"
echo "no --remote-debugging-port, no chrome://inspect, no popups."
echo "============================================================"
