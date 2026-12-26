#!/bin/sh
# Wrapper so Chrome can launch the Native Messaging host regardless of its minimal PATH.
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
NODE_BIN=""
for cand in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$(command -v node 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then
    NODE_BIN="$cand"
    break
  fi
done
if [ -z "$NODE_BIN" ]; then
  echo "agy-chrome native host: node binary not found" >&2
  exit 1
fi
exec "$NODE_BIN" "$SCRIPT_DIR/host.mjs" "$@"
