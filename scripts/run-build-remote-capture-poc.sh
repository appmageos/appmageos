#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
extra_mount=()
if [ -L "$root_dir/.runtime" ]; then
    runtime_target="$(readlink -f "$root_dir/.runtime")"
    extra_mount=(-v "$runtime_target:$runtime_target")
fi

docker run --rm --user "$(id -u):$(id -g)" \
    -v "$root_dir:/workspace" \
    "${extra_mount[@]}" \
    -w /workspace \
    appmage-shell-builder scripts/build-remote-capture-poc.sh
