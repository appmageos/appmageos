#!/usr/bin/env bash
# TASK-880: builds the appmage-remote Wayfire plugin and loads it in a headless Wayfire (GLES2 on the
# host's render node when there is one, else pixman), then checks workspace mirrors from output
# screenshots: a windows-only mirror shows a workspace's own windows at their place over
# transparency, without the background layer-shell surface (the desktop shell's wallpaper web view,
# which only ever shows the current workspace), and each workspace target reports the compositor's
# work area. Run with `just test-mirror-plugin`.
#
#   --plugin-ref <git-ref>   test the plugin source as it was at that ref (to show the checks
#                            fail on an older plugin), e.g. --plugin-ref HEAD
# Screenshots (PNG) go to $MIRROR_SHOTS_DIR, default .runtime/test-artifacts/mirror-plugin.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
plugin_ref=""
while [ $# -gt 0 ]; do
  case "$1" in
    --plugin-ref) plugin_ref="${2:?--plugin-ref needs a git ref}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
shots="${MIRROR_SHOTS_DIR:-$root_dir/.runtime/test-artifacts/mirror-plugin}"
mkdir -p "$shots" "$root_dir/.runtime/tmp"
work="$(mktemp -d -p "$root_dir/.runtime/tmp" appmage-mirror-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/override"
if [ -n "$plugin_ref" ]; then
  git -C "$root_dir" archive "$plugin_ref" subsystems/wayfire-remote | tar -x -C "$work/override"
  echo "testing the plugin source from $plugin_ref"
fi
cat > "$work/wf.ini" <<'INI'
[core]
plugins = ipc stipc ipc-rules vswitch appmage-remote
background_color = \#202020FF
vwidth = 2
vheight = 1

[vswitch]
duration = 400

[output:HEADLESS-1]
mode = 1280x720@60000
INI
cat > "$work/run.sh" <<'RUN'
set -u
if [ -d /work/override/subsystems/wayfire-remote ]; then
  cp -r /work/override/subsystems/wayfire-remote /work/src
else
  cp -r /workspace/subsystems/wayfire-remote /work/src
fi
rm -rf /work/src/build
meson setup /work/build /work/src >/dev/null
meson compile -C /work/build appmage-remote >/dev/null || exit 1
proto=/usr/share/wayland-protocols
mkdir -p /work/probe && cd /work/probe
for xml in "$proto/stable/xdg-shell/xdg-shell.xml" \
  "$proto/staging/ext-image-capture-source/ext-image-capture-source-v1.xml" \
  "$proto/staging/ext-image-copy-capture/ext-image-copy-capture-v1.xml" \
  "$proto/staging/ext-foreign-toplevel-list/ext-foreign-toplevel-list-v1.xml" \
  /workspace/scripts/test/mirror-plugin/wlr-layer-shell-unstable-v1.xml; do
  name="$(basename "$xml" .xml)"
  wayland-scanner client-header "$xml" "$name-client-protocol.h"
  wayland-scanner private-code "$xml" "$name-protocol.c"
done
cc -O2 -Wall -DHAVE_LAYER_SHELL -I. -o /work/probe-bin /workspace/scripts/test/a11y-plugin/a11y-probe.c ./*-protocol.c \
  $(pkg-config --cflags --libs wayland-client) || exit 1
cd /work
mkdir -p /tmp/xdg/plugins && chmod 700 /tmp/xdg
cp /work/build/libappmage-remote.so /tmp/xdg/plugins/
export XDG_RUNTIME_DIR=/tmp/xdg WLR_BACKENDS=headless WLR_HEADLESS_OUTPUTS=1 WAYFIRE_PLUGIN_PATH=/tmp/xdg/plugins
wayfire -c /work/wf.ini > /tmp/xdg/wayfire.log 2>&1 &
pid=$!
sleep 2
status=0
MIRROR_PROBE=/work/probe-bin python3 /workspace/scripts/test/mirror-plugin/mirror-check.py || status=1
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
docker run --rm --user "$(id -u):$(id -g)" "${gpu[@]}" -e MIRROR_SHOTS=/shots \
  -v "$root_dir:/workspace:ro" -v "$work:/work" -v "$shots:/shots" appmage-shell-builder bash /work/run.sh
