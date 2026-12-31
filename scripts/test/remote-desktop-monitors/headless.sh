#!/usr/bin/env bash
# A remote desktop session with several monitors, end to end on headless outputs: the real appmage-streamd worker,
# input broker, capture chooser, portal and PipeWire, with a stand-in for the portal's signaling address. Checks which
# monitor is shown, that a rotated monitor is upright, and what happens when one is unplugged. Where a click lands is
# checked by scripts/test/remote-input-pointer. Then (close.py) a connected session is closed and paused,
# (capture_question.py) other programs ask for the screen, and (choose.py) the viewer chooses what it sees: one monitor,
# all of them, or the one in use. First (video_target.py): a program that reads video gets the
# screen or the camera it asked for, or none.
# Run with `just test-remote-desktop-monitors [appmage-streamd binary]` (default: the debug build in its target folder).
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
binary="$(readlink -f "${1:-$root_dir/subsystems/web-runtime/appmage-streamd/target/debug/appmage-streamd}")"
[[ -x "$binary" ]] || { echo "Error: no appmage-streamd binary at $binary (build it first)." >&2; exit 2; }
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
# KEEP_IMAGE=1 uses the test's image as it is.
[[ -n "${KEEP_IMAGE:-}" ]] || docker build -q -t appmage-remote-desktop-test "$root_dir/scripts/test/remote-desktop-monitors" >/dev/null
passwd="$(mktemp -t appmage-remote-desktop.XXXXXX)"
trap 'rm -f "$passwd"' EXIT
printf 'root:x:0:0::/root:/bin/bash\ntester:x:%s:%s::/tmp/xdg/home:/bin/bash\n' "$(id -u)" "$(id -g)" >"$passwd"
chmod 644 "$passwd"
# The graphics card's video encoder, when there is one.
gpu=()
render="$(ls /dev/dri/renderD* 2>/dev/null | head -1 || true)"
if [[ -n "$render" && -r "$render" ]]; then gpu=(--device "$render" --group-add "$(stat -c %g "$render")"); fi
status=0
for script in ${ONLY:-video_target.py check.py close.py capture_question.py choose.py}; do
  docker run --rm --cpus 4 --shm-size 1g --tmpfs /tmp:mode=1777,exec --cap-add SYS_PTRACE "${gpu[@]}" --user "$(id -u):$(id -g)" --tmpfs "/run/appmage:mode=1777" \
    -v "$root_dir:/workspace:ro" -v "$binary:/streamd:ro" -v "$binary:/usr/bin/appmage-streamd:ro" -v "$passwd:/etc/passwd:ro" \
    -v "$root_dir/mkosi.extra/usr/lib/appmage/appmage-capture-chooser:/usr/lib/appmage/appmage-capture-chooser:ro" \
    -v "$root_dir/mkosi.extra/etc/xdg/xdg-desktop-portal-wlr/config:/etc/xdg/xdg-desktop-portal-wlr/config:ro" \
    ${CAPTURE_SOURCE:+-v "$CAPTURE_SOURCE:/workspace/subsystems/web-runtime/remote-capture/gst_appmage_pipewire_src.c:ro"} \
    ${PIPEWIRE_RULE:+-v "$PIPEWIRE_RULE:/rule.conf:ro" -e PIPEWIRE_RULE=/rule.conf} \
    -e VERBOSE="${VERBOSE:-}" -e INPUTD_BINARY="${INPUTD_BINARY:+/inputd}" ${INPUTD_BINARY:+-v "$INPUTD_BINARY:/inputd:ro"} \
    -e PYTHONDONTWRITEBYTECODE=1 appmage-remote-desktop-test \
    dbus-run-session -- python3 "/workspace/scripts/test/remote-desktop-monitors/$script" || status=1
done
exit "$status"
