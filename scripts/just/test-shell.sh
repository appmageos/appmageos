#!/usr/bin/env bash
# Run the desktop shell's Rust tests with the same builder and dependency cache as live sync.
# Usage: just test-shell [cargo-test-filter]
set -euo pipefail
if [[ ${1:-} == --help || ${1:-} == -h ]]; then
    echo 'Usage: just test-shell [cargo-test-filter] — native builder tests; no instance or OS rebuild.'
    exit 0
fi
SHELL_TEST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bash "$SHELL_TEST_ROOT/scripts/ensure-shell-builder.sh"
mounts=(-v "$SHELL_TEST_ROOT:/workspace")
if [[ -L "$SHELL_TEST_ROOT/.runtime" ]]; then
    SHELL_TEST_RUNTIME="$(readlink -f "$SHELL_TEST_ROOT/.runtime")"
    mounts+=(-v "$SHELL_TEST_RUNTIME:$SHELL_TEST_RUNTIME")
fi
source "$SHELL_TEST_ROOT/scripts/lib/cargo-target.sh"
cargo_target_guard "$SHELL_TEST_ROOT"
cargo_target_link "$SHELL_TEST_ROOT" subsystems/web-runtime/shell
read -ra cargo_mount < <(cargo_target_mount_args "$SHELL_TEST_ROOT")
mounts+=("${cargo_mount[@]}")
filters=()
[[ -n ${1:-} ]] && filters+=("$1")
limits=()
if [[ -n ${SHELL_BUILD_CPUS:-} ]]; then
    limits+=(--cpus "$SHELL_BUILD_CPUS" -e CARGO_BUILD_JOBS=1)
fi
docker run --rm --user "$(id -u):$(id -g)" "${limits[@]}" "${mounts[@]}" \
    -e CARGO_HOME=/workspace/.runtime/cargo-container-home \
    -w /workspace/subsystems/web-runtime/shell \
    appmage-shell-builder cargo test --locked "${filters[@]}"
