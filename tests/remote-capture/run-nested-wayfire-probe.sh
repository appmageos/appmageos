#!/usr/bin/env bash
set -euo pipefail

runuser -u appmage -- env \
  XDG_RUNTIME_DIR=/run/user/1000 \
  WAYLAND_DISPLAY=wayland-1 \
  WAYFIRE_PLUGIN_PATH=/home/appmage/.local/share/wayfire/plugins:/usr/lib/wayfire \
  wayfire -c /tmp/wayfire-poc.ini >/tmp/wayfire-poc.log 2>&1 &
nested_pid=$!
trap 'kill "$nested_pid" 2>/dev/null || true; wait "$nested_pid" 2>/dev/null || true' EXIT

for _attempt in {1..10}; do
  [[ -S /run/user/1000/wayfire-wayland-2-.socket ]] && break
  sleep 1
done

[[ -S /run/user/1000/wayfire-wayland-2-.socket ]]
runuser -u appmage -- env \
  XDG_RUNTIME_DIR=/run/user/1000 \
  WAYFIRE_SOCKET=/run/user/1000/wayfire-wayland-2-.socket \
  python3 /tmp/query-wayfire-plugin-3.py
