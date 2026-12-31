#!/usr/bin/env bash
# meshd's real-kernel tests (tests/netns.rs, #[ignore]d in normal runs) inside a throwaway
# container network namespace: only `lo`, CAP_NET_ADMIN and CAP_NET_RAW inside it, nothing
# on the host's own network. No sudo. The binary is built as the invoking user, then only
# run (never built) as the container's root, so no root-owned files land in target/.
# Extra args go to the test binary (e.g. a test name filter).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mesh="$root/subsystems/mesh"
source "$root/scripts/lib/cargo-target.sh"
cargo_target_guard "$root"
cargo_target_link "$root" subsystems/mesh
build_args=()
if [[ -n ${MESH_BUILD_CPUS:-} ]]; then
  build_args+=(--cpus "$MESH_BUILD_CPUS" -e CARGO_BUILD_JOBS=1)
fi
bash "$root/scripts/ensure-shell-builder.sh" >/dev/null
rt="$(readlink -f "$mesh/target")"
bin="$(docker run --rm "${build_args[@]}" --tmpfs /tmp:size=512m -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/w/target/cargo-home \
  -v "$rt:$rt" -v "$mesh:/w" -w /w/meshd appmage-shell-builder \
  cargo test --locked --target-dir /w/target --test netns --no-run --message-format=json 2>/dev/null \
  | grep '"name":"netns"' | grep -o '"executable":"[^"]*"' | tail -1 | cut -d'"' -f4)"
[[ -n "$bin" ]] || { echo "mesh-netns-test: build failed (run: cargo test --test netns --no-run)" >&2; exit 1; }
docker run --rm --network none --cap-add NET_ADMIN --cap-add NET_RAW --cap-add SYS_ADMIN --security-opt apparmor=unconfined --read-only --tmpfs /tmp:size=64m --tmpfs /run:size=8m \
  -v "$rt:$rt:ro" -v "$mesh:/w:ro" appmage-shell-builder "$bin" --ignored --nocapture --test-threads=1 "$@"
