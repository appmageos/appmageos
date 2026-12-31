#!/usr/bin/env bash
# The keyboard layouts of a session in a real headless Wayfire with our plugin (check.py): what types what, the
# switch key, several keyboards, a changed configuration. Run with `just test-keyboard-layouts`.
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
"$root_dir/scripts/ensure-shell-builder.sh" >/dev/null
docker run --rm --cpus "${CPUS:-4}" --user "$(id -u):$(id -g)" -v "$root_dir:/workspace:ro" -e VERBOSE="${VERBOSE:-}" \
  appmage-shell-builder bash /workspace/scripts/test/keyboard-layouts/inside.sh
