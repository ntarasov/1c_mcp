#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/one-c-mcp"
mkdir -p "$state_dir"
ready() {
  curl --noproxy '*' -fsS --max-time 2 http://127.0.0.1:3000/healthz 2>/dev/null | grep -q '"service":"one-c-mcp"'
}
if ! ready; then
  nohup node http.js </dev/null >"$state_dir/server.log" 2>&1 &
  pid=$!
  for _ in {1..60}; do
    if ready; then break; fi
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 0.5
  done
  if ! ready; then
    echo "MCP не запустился. Проверьте $state_dir/server.log" >&2
    exit 1
  fi
fi
node connect.js --url
