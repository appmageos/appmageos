#!/usr/bin/env bash
# TASK-660: builds the appmage-a11y Wayfire plugin and loads it in a headless Wayfire (GLES2 on
# the host's render node when there is one, else pixman), then checks its IPC and, with two
# solid-colour test windows and output screenshots, what the magnifier shows: full zoom around
# the pointer, the lens, and following keyboard focus / a centred point (the text caret).
# Run with `just test-a11y-plugin`.
#
#   --plugin-ref <git-ref>   test the plugin source as it was at that ref (to show the checks
#                            fail on an older plugin), e.g. --plugin-ref HEAD
# Screenshots (PNG) go to $A11Y_SHOTS_DIR, default .runtime/test-artifacts/a11y-plugin.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
plugin_ref=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plugin-ref) plugin_ref="${2:?--plugin-ref needs a git ref}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
shots="${A11Y_SHOTS_DIR:-$root_dir/.runtime/test-artifacts/a11y-plugin}"
mkdir -p "$shots"
work="$(mktemp -d -t appmage-a11y-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/override"
if [ -n "$plugin_ref" ]; then
  git -C "$root_dir" show "$plugin_ref:subsystems/wayfire-remote/src/a11y/appmage-a11y.cpp" > "$work/override/appmage-a11y.cpp"
  echo "testing the plugin source from $plugin_ref"
fi
cat > "$work/wf.ini" <<'INI'
[core]
plugins = ipc stipc ipc-rules appmage-a11y
background_color = \#202020FF

[output:HEADLESS-1]
mode = 1280x720@60000
INI
cat > "$work/run.sh" <<'RUN'
set -u
cp -r /workspace/subsystems/wayfire-remote /work/src
rm -rf /work/src/build
if [ -f /work/override/appmage-a11y.cpp ]; then cp /work/override/appmage-a11y.cpp /work/src/src/a11y/appmage-a11y.cpp; fi
meson setup /work/build /work/src >/dev/null
meson compile -C /work/build appmage-a11y >/dev/null || exit 1
# The test client: solid-colour windows and output screenshots.
proto=/usr/share/wayland-protocols
mkdir -p /work/probe && cd /work/probe
for xml in "$proto/stable/xdg-shell/xdg-shell.xml" \
  "$proto/staging/ext-image-capture-source/ext-image-capture-source-v1.xml" \
  "$proto/staging/ext-image-copy-capture/ext-image-copy-capture-v1.xml" \
  "$proto/staging/ext-foreign-toplevel-list/ext-foreign-toplevel-list-v1.xml"; do
  name="$(basename "$xml" .xml)"
  wayland-scanner client-header "$xml" "$name-client-protocol.h"
  wayland-scanner private-code "$xml" "$name-protocol.c"
done
cc -O2 -Wall -I. -o /work/a11y-probe /workspace/scripts/test/a11y-plugin/a11y-probe.c ./*-protocol.c \
  $(pkg-config --cflags --libs wayland-client) || exit 1
cd /work
mkdir -p /tmp/xdg/plugins && chmod 700 /tmp/xdg
cp /work/build/libappmage-a11y.so /tmp/xdg/plugins/
export XDG_RUNTIME_DIR=/tmp/xdg WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WAYFIRE_PLUGIN_PATH=/tmp/xdg/plugins
wayfire -c /work/wf.ini > /tmp/xdg/wayfire.log 2>&1 &
pid=$!
sleep 2
status=0
A11Y_PROBE=/work/a11y-probe python3 /workspace/scripts/test/a11y-plugin/ipc-check.py || status=1
if kill -0 "$pid" 2>/dev/null; then echo "PASS compositor still running"; else echo "FAIL compositor died"; tail -20 /tmp/xdg/wayfire.log; status=1; fi
kill "$pid" 2>/dev/null || true
exit $status
RUN
gpu=()
render="$(ls /dev/dri/renderD* 2>/dev/null | head -1 || true)"
if [ -n "$render" ] && [ -r "$render" ]; then
  gpu=(--device "$render" --group-add "$(stat -c %g "$render")" -e WLR_RENDERER=gles2 -e "WLR_RENDER_DRM_DEVICE=$render")
else
  gpu=(-e WLR_RENDERER=pixman)
fi
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --user "$(id -u):$(id -g)" "${gpu[@]}" -e A11Y_SHOTS=/shots \
  -v "$root_dir:/workspace:ro" -v "$work:/work" -v "$shots:/shots" appmage-shell-builder bash /work/run.sh
