#!/usr/bin/env bash
# Run streamd tests with the same builder and dependency cache as live sync.
# Usage: just test-streaming [cargo-test-filter]
set -euo pipefail
if [[ ${1:-} == --help || ${1:-} == -h ]]; then
    echo 'Usage: just test-streaming [cargo-test-filter] — native builder tests; no instance or OS rebuild.'
    exit 0
fi
STREAM_TEST_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bash "$STREAM_TEST_ROOT/scripts/ensure-shell-builder.sh"
mounts=(-v "$STREAM_TEST_ROOT:/workspace")
if [[ -L "$STREAM_TEST_ROOT/.runtime" ]]; then
    STREAM_TEST_RUNTIME="$(readlink -f "$STREAM_TEST_ROOT/.runtime")"
    mounts+=(-v "$STREAM_TEST_RUNTIME:$STREAM_TEST_RUNTIME")
fi
source "$STREAM_TEST_ROOT/scripts/lib/cargo-target.sh"
cargo_target_guard "$STREAM_TEST_ROOT"
cargo_target_link "$STREAM_TEST_ROOT" subsystems/web-runtime/appmage-streamd
read -ra cargo_mount < <(cargo_target_mount_args "$STREAM_TEST_ROOT")
mounts+=("${cargo_mount[@]}")
filters=()
[[ -n ${1:-} ]] && filters+=("$1")
limits=()
if [[ -n ${STREAM_BUILD_CPUS:-} ]]; then
    limits+=(--cpus "$STREAM_BUILD_CPUS" -e CARGO_BUILD_JOBS=1)
fi
docker run --rm --user "$(id -u):$(id -g)" "${limits[@]}" "${mounts[@]}" \
    -e CARGO_HOME=/workspace/.runtime/cargo-container-home \
    -w /workspace/subsystems/web-runtime/appmage-streamd \
    appmage-shell-builder cargo test --locked "${filters[@]}"
