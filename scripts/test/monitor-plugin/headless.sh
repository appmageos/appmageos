#!/usr/bin/env bash
# What our Wayfire plugin adds for several monitors, on headless outputs: a mirroring monitor keeps the picture's shape
# and shows a rotated one upright, and windows go back to a monitor that is plugged in again (check.py).
# Run with `just test-monitor-plugin [folder with libappmage-remote.so]` (default: built here first).
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker build -q -t appmage-remote-desktop-test "$root_dir/scripts/test/remote-desktop-monitors" >/dev/null
work="$(mktemp -d -t appmage-monitor-plugin.XXXXXX)"
trap 'rm -rf "$work"' EXIT
plugins="${1:-}"
if [[ -z "$plugins" ]]; then
  plugins="$work/build"
  docker run --rm --cpus 4 --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -v "$work:/work" appmage-shell-builder \
    sh -c 'meson setup /work/build /workspace/subsystems/wayfire-remote >/dev/null && meson compile -C /work/build -j 4 >/work/build.log 2>&1 || { tail -40 /work/build.log; exit 1; }'
fi
# On the graphics card when there is one: a compositor in a window needs it (the mirroring part).
gpu=(-e WLR_RENDERER=pixman)
render="$(ls /dev/dri/renderD* 2>/dev/null | head -1 || true)"
if [[ -n "$render" && -r "$render" ]]; then
  gpu=(--device "$render" --group-add "$(stat -c %g "$render")" -e WLR_RENDERER=gles2 -e "WLR_RENDER_DRM_DEVICE=$render")
fi
docker run --rm --cpus 4 --user "$(id -u):$(id -g)" "${gpu[@]}" -v "$root_dir:/workspace:ro" -v "$(readlink -f "$plugins"):/plugins:ro" \
  -e VERBOSE="${VERBOSE:-}" -e WITHOUT_PLUGIN="${WITHOUT_PLUGIN:-}" -e PYTHONDONTWRITEBYTECODE=1 appmage-remote-desktop-test \
  python3 /workspace/scripts/test/monitor-plugin/check.py
