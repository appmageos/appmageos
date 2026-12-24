#!/usr/bin/env bash
# The real shell on two headless monitors of different sizes (1920x1080 and 1366x768): each one has the
# wallpaper, a monitor added or removed later is followed, the lock screen (as on a compositor without the session lock) covers all of them, and unlocking
# leaves nothing behind (check.py). An overlay opens on the monitor whose panel was really clicked (overlays.py).
# Panel and menus are on the screen in every arrangement of the monitors (arrangements.py).
# After every monitor was gone for a moment, or one went away under an open or moving overlay, the overlay is back
# and usable (outages.py). The sign of a remote session is on every monitor and above everything (signs.py). ONLY=<file> runs one of them.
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
status=0
for script in ${ONLY:-check.py overlays.py arrangements.py outages.py signs.py}; do
  docker run --rm --cpus 4 --shm-size 1g --tmpfs /tmp:mode=1777,exec --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -v "$binary:/shell:ro" -v "$passwd:/etc/passwd:ro" \
    -e VERBOSE="${VERBOSE:-}" -e PYTHONDONTWRITEBYTECODE=1 "$image" dbus-run-session -- python3 "/workspace/scripts/test/multi-monitor/$script" || status=1
done
exit "$status"
