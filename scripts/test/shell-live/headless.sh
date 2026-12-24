#!/usr/bin/env bash
# The real shell on headless monitors, with stand-in pages and no session server:
#   bridge  who reaches the shell from a page, and that a window stays on its own pages
#   lock    the screen lock is the compositor's: every monitor, a crash, plugging, keys, unlocking
# Run with `just test-shell-live <bridge|lock> [shell binary]` (default: the debug build in the shell's target).
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
check="${1:-}"
[[ -f "$root_dir/scripts/test/shell-live/$check.py" ]] || { echo "Usage: headless.sh <bridge|lock> [shell binary]" >&2; exit 2; }
binary="$(readlink -f "${2:-$root_dir/subsystems/web-runtime/shell/target/debug/shell}")"
[[ -x "$binary" ]] || { echo "Error: no shell binary at $binary (build it first)." >&2; exit 2; }
image="${APPMAGE_SHELL_LIVE_IMAGE:-appmage-shell-builder}"
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
# The message bus wants a name for this user id.
passwd="$(mktemp -t appmage-shell-live.XXXXXX)"
trap 'rm -f "$passwd"' EXIT
printf 'root:x:0:0::/root:/bin/bash\ntester:x:%s:%s::/tmp/xdg/home:/bin/bash\n' "$(id -u)" "$(id -g)" >"$passwd"
chmod 644 "$passwd"
docker run --rm --cpus 4 --shm-size 1g --tmpfs /tmp:mode=1777,size=1g --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -v "$binary:/shell:ro" -v "$passwd:/etc/passwd:ro" \
  -e VERBOSE="${VERBOSE:-}" "$image" dbus-run-session -- python3 "/workspace/scripts/test/shell-live/$check.py"
