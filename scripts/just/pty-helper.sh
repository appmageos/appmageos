#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 1 || ! "$1" =~ ^(build|test)$ ]]; then
  echo 'Usage: just pty-helper <build|test>' >&2
  exit 2
fi
task_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
bash "$task_root/scripts/ensure-shell-builder.sh"
task_mounts=(-v "$task_root:/workspace")
if [[ -L "$task_root/.runtime" ]]; then
  task_runtime="$(readlink -f "$task_root/.runtime")"
  [[ -d "$task_runtime" ]] || { echo 'Missing development runtime backing directory.' >&2; exit 1; }
  task_mounts+=(-v "$task_runtime:$task_runtime")
fi
source "$task_root/scripts/lib/cargo-target.sh"
cargo_target_guard "$task_root"
cargo_target_link "$task_root" subsystems/web-runtime/pty-helper
read -ra cargo_mount < <(cargo_target_mount_args "$task_root")
task_mounts+=("${cargo_mount[@]}")
task_args=(test)
[[ "$1" != build ]] || task_args=(build --release)
docker run --rm --user "$(id -u):$(id -g)" -e CARGO_HOME=/workspace/.runtime/cargo-container-home \
  "${task_mounts[@]}" -w /workspace/subsystems/web-runtime/pty-helper \
  appmage-shell-builder cargo "${task_args[@]}"
