#!/usr/bin/env bash
# Global shortcuts with real key presses in the Wayfire and WebKit we ship, without a screen:
#   every key Settings can record is pressed in a WebKit page and as a Wayfire binding, a changed shortcut works
#   without a new login and after one, it works in a Russian layout, and only the Settings window may record.
# Also: a mirrored monitor mirrors again when the same file is put in place again.
# Needs node and docker or podman with the appmage-shell-builder image. One line per check; exit code 1 on a failure.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
engine="$(command -v podman || command -v docker)"
out="$(mktemp -d)"; trap 'rm -rf "$out"' EXIT
box=("$engine" run --rm --user "$(id -u):$(id -g)" --network none --cpus "${CPUS:-2}" -v "$here:/test:ro" -v "$out:/out")
case "$engine" in *podman) box+=(--userns=keep-id);; esac   # Wayfire refuses to run as root
"${box[@]}" appmage-shell-builder cp -r /usr/share/wayfire/metadata /out/metadata
node "$here/fixture.mjs" "$out"
[[ -z "${WLR_RANDR:-}" ]] || cp "$WLR_RANDR" "$out/wlr-randr"   # not in the image; without it the mirrored monitor is not checked
"${box[@]}" appmage-shell-builder bash -c 'gcc -O1 -o /tmp/recorder /test/recorder.c $(pkg-config --cflags --libs webkitgtk-6.0) && python3 -I /test/check.py /out'
