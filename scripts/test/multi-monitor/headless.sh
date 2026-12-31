#!/usr/bin/env bash
# The real shell on two headless monitors of different sizes (1920x1080 and 1366x768): each one has the
# wallpaper, a monitor added or removed later is followed, the lock screen (as on a compositor without the session lock) covers all of them, and unlocking
# leaves nothing behind (check.py). An overlay opens on the monitor whose panel was really clicked (overlays.py).
# Panel and menus are on the screen in every arrangement of the monitors (arrangements.py).
# After every monitor was gone for a moment, or one went away under an open or moving overlay, the overlay is back
# and usable (outages.py). The sign of a remote session is on every monitor and above everything (signs.py).
# Each monitor has the panels chosen for it (panels.py) and its own picture (picture.py).
# Workspaces switch on all monitors, on the main one or on each alone (workspaces.py). Windows move to and open
# on a monitor (windows.py) and are dragged into its zones (zones.py). Alt+Tab shows the windows of
# all of them (switcher.py, skipped without a graphics card). Panels are
# right on 1 to 4 monitors of many sizes, scales and edges (matrix.py; COST=1 also measures). ONLY=<file> runs one of them.
# The pages are small stand-ins that use the real client modules; no session server.
# Prints the memory one more monitor costs. Pixels are read when `grim` is in the container.
# Run with `just test-multi-monitor [shell binary]` (default: the debug build in the shell's target folder).
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
binary="$(readlink -f "${1:-$root_dir/subsystems/web-runtime/shell/target/debug/shell}")"
[[ -x "$binary" ]] || { echo "Error: no shell binary at $binary (build it first)." >&2; exit 2; }
image="${APPMAGE_MULTI_MONITOR_IMAGE:-appmage-shell-builder}"
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
# The message bus wants a name for this user id.
passwd="$(mktemp -t appmage-multi-monitor.XXXXXX)"
trap 'rm -f "$passwd"' EXIT
printf 'root:x:0:0::/root:/bin/bash\ntester:x:%s:%s::/tmp/xdg/home:/bin/bash\n' "$(id -u)" "$(id -g)" >"$passwd"
chmod 644 "$passwd"
gpu=()
for node in /dev/dri/renderD*; do [[ -w "$node" ]] && gpu=(--device "$node" --group-add "$(stat -c %g "$node")") && break; done
status=0
for script in ${ONLY:-check.py overlays.py arrangements.py outages.py signs.py panels.py workspaces.py windows.py zones.py picture.py switcher.py matrix.py}; do
  docker run --rm $([[ $script == switcher.py ]] && echo "${gpu[@]}") --cpus 4 --shm-size 1g --tmpfs /tmp:mode=1777,exec --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -v "$binary:/shell:ro" -v "$passwd:/etc/passwd:ro" \
    -e VERBOSE="${VERBOSE:-}" -e COST="${COST:-}" -e PYTHONDONTWRITEBYTECODE=1 "$image" dbus-run-session -- python3 "/workspace/scripts/test/multi-monitor/$script" || status=1
done
exit "$status"
