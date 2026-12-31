#!/usr/bin/env bash
# A program's picture inside another program's window (surface host, used for the display of virtual machines): the place
# goes when the window goes, however it ends, and a question about the places never ends the session (check.py).
# Run with `just test-window-slots [--plugin-ref <git-ref> | <folder with libappmage-remote.so>]` (default: built here
# first); with an older plugin source it must fail.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker build -q -t appmage-remote-desktop-test "$root_dir/scripts/test/remote-desktop-monitors" >/dev/null
work="$(mktemp -d -t appmage-window-slots.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/source"
plugins="$work/build"
if [[ -n "${1:-}" && "$1" != "--plugin-ref" ]]; then
  [[ -f "$1/libappmage-remote.so" ]] || { echo "no libappmage-remote.so in $1" >&2; exit 2; }
  plugins="$(readlink -f "$1")"
elif [[ "${1:-}" == "--plugin-ref" ]]; then
  git -C "$root_dir" archive "$2" subsystems/wayfire-remote | tar -x -C "$work/source"
else
  mkdir "$work/source/subsystems" && cp -r "$root_dir/subsystems/wayfire-remote" "$work/source/subsystems/"
fi
[[ "$plugins" != "$work/build" ]] || docker run --rm --cpus 2 --user "$(id -u):$(id -g)" -v "$work:/work" appmage-shell-builder \
  sh -c 'meson setup /work/build /work/source/subsystems/wayfire-remote >/dev/null && meson compile -C /work/build -j 2 appmage-remote >/work/build.log 2>&1 || { tail -40 /work/build.log; exit 1; }'
docker run --rm --cpus 2 --user "$(id -u):$(id -g)" -e WLR_RENDERER=pixman -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$root_dir:/workspace:ro" -v "$plugins:/plugins:ro" appmage-remote-desktop-test python3 /workspace/scripts/test/window-slots/check.py
