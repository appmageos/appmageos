#!/usr/bin/env bash
# Showcase cursor: `appmage-remote-inputd --move-pointer X Y` parks the real
# pointer before a take so no hover tooltip shows. Builds it from this tree, starts a headless
# Wayfire (1280x720) in the shell builder, moves the pointer and reads it back through ipc-rules'
# get-cursor-position; also checks bad coordinates are refused and nothing is left running.
# Then the input broker of a remote session on several monitors (monitors.py).
# Run with `just test-remote-input-pointer`; INPUTD_BINARY=<path> tests a program that is already built.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work="$(mktemp -d -t appmage-pointer-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
[[ -z "${INPUTD_BINARY:-}" ]] || cp "$INPUTD_BINARY" "$work/appmage-remote-inputd"
cat > "$work/wf.ini" <<'INI'
[core]
plugins = ipc ipc-rules

[output:HEADLESS-1]
mode = 1280x720@60000
INI
cat > "$work/run.sh" <<'RUN'
set -u
[ -x /work/appmage-remote-inputd ] || /workspace/scripts/build-remote-input.sh /work/appmage-remote-inputd >/dev/null || exit 1
mkdir -p /tmp/xdg && chmod 700 /tmp/xdg
export XDG_RUNTIME_DIR=/tmp/xdg WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WLR_RENDERER=pixman
wayfire -c /work/wf.ini > /tmp/xdg/wayfire.log 2>&1 &
pid=$!
for _ in $(seq 50); do ls /tmp/xdg/wayland-* >/dev/null 2>&1 && break; sleep 0.1; done
export WAYLAND_DISPLAY="$(basename "$(ls /tmp/xdg/wayland-* | grep -v lock | head -1)")"
INPUTD=/work/appmage-remote-inputd python3 /workspace/scripts/test/remote-input-pointer/check.py
status=$?
if kill -0 "$pid" 2>/dev/null; then echo "PASS compositor still running"; else echo "FAIL compositor died"; tail -20 /tmp/xdg/wayfire.log; status=1; fi
kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null
INPUTD=/work/appmage-remote-inputd python3 /workspace/scripts/test/remote-input-pointer/monitors.py || { status=1; tail -20 /tmp/xdg/wayfire.log; }
exit $status
RUN
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --cpus 4 --user "$(id -u):$(id -g)" --tmpfs "/run/appmage:mode=1777" -v "$root_dir:/workspace:ro" -v "$work:/work" \
  appmage-shell-builder bash /work/run.sh
