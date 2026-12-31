#!/usr/bin/env bash
# After a capture that shows the pointer, the pointer leaves the screen's picture again: our capture plugin and a
# test plugin in a headless Wayfire. Run with `just test-pointer-after-capture`.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
work="$(mktemp -d -t appmage-pointer-test.XXXXXX)"
trap 'rm -rf "$work"' EXIT
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -v "$work:/work" \
  appmage-shell-builder bash /workspace/scripts/test/pointer-after-capture/inside.sh /workspace /work
