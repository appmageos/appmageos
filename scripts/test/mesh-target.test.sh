#!/usr/bin/env bash
set -euo pipefail
source scripts/lib/cargo-target.sh
cargo_target_crates "$PWD" | grep -Fx subsystems/mesh
for runner in scripts/just/mesh-{edge,netns}-test.sh; do
    bash -n "$runner"
    grep -q MESH_BUILD_CPUS "$runner"
done
grep -Fq '"$rt:$rt:ro"' scripts/just/mesh-netns-test.sh
