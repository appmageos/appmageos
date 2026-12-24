#!/usr/bin/env bash
# A phone used as this computer's touchpad: what appmage-remote-inputd makes of the streaming
# worker's messages, seen by a window in a headless Wayfire. Run with `just test-touchpad`.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work="$(mktemp -d -t appmage-touchpad-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/run" "$work/build"
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -v "$work/build:/work" \
  -v "$work/run:/run/appmage/remote-sessions" \
  appmage-shell-builder bash /workspace/scripts/test/touchpad/inside.sh /workspace /work
