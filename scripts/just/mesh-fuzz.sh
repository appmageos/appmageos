#!/usr/bin/env bash
# TASK-831 P1-AC16: fuzz appmage-meshd's map decoder/verifier and agent frames.
#   stage 1  the stable mutation smoke (tests/fuzz_smoke.rs) with many more iterations
#   stage 2  every cargo-fuzz target in subsystems/mesh/meshd/fuzz/Cargo.toml under libFuzzer,
#            seeded from the shared vectors, for --seconds each
# Runs in the pinned fuzz image (scripts/ensure-mesh-fuzz-image.sh), never with host toolchains.
# Findings (crash inputs) and corpora land in .runtime/mesh-fuzz/; exit 1 on any finding.
# Usage: just mesh-fuzz [--seconds 60] [--target <name>] [--iterations 200000] [--smoke-only]
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
mesh="$root/subsystems/mesh"
out="$root/.runtime/mesh-fuzz"
seconds=60
iterations=200000
only=""
smoke_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --seconds) seconds="$2"; shift 2 ;;
    --iterations) iterations="$2"; shift 2 ;;
    --target) only="$2"; shift 2 ;;
    --smoke-only) smoke_only=1; shift ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "mesh-fuzz: unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ "$seconds" =~ ^[0-9]+$ && "$iterations" =~ ^[0-9]+$ ]] || { echo "mesh-fuzz: --seconds and --iterations are numbers" >&2; exit 2; }

# The targets are whatever fuzz/Cargo.toml declares: a new target is fuzzed with no change here.
mapfile -t targets < <(awk '/^\[\[bin\]\]/{b=1} b && /^name *=/{gsub(/[" ]/,"",$0); sub(/^name=/,"",$0); print; b=0}' "$mesh/meshd/fuzz/Cargo.toml")
[[ ${#targets[@]} -gt 0 ]] || { echo "mesh-fuzz: no targets in fuzz/Cargo.toml" >&2; exit 1; }
if [[ -n "$only" ]]; then
  printf '%s\n' "${targets[@]}" | grep -qx "$only" || { echo "mesh-fuzz: no target $only (have: ${targets[*]})" >&2; exit 2; }
  targets=("$only")
fi

bash "$root/scripts/ensure-mesh-fuzz-image.sh"
image="${MESH_FUZZ_IMAGE:-appmage-mesh-fuzz}"
mkdir -p "$out"

# Seed corpora from the shared vectors (map envelopes; frames).
python3 - "$mesh/meshd/tests/vectors/maps.json" "$out/corpus" <<'PY'
import json, pathlib, sys
vectors, corpus = json.load(open(sys.argv[1])), pathlib.Path(sys.argv[2])
maps = corpus / "map_decoder"; maps.mkdir(parents=True, exist_ok=True)
for i, case in enumerate(vectors["cases"]):
    (maps / f"seed-{i}").write_text(case["envelope"])
frames = corpus / "frames"; frames.mkdir(parents=True, exist_ok=True)
for i, f in enumerate([
    '{"type":"mesh-map","envelope":{"v":1,"keyId":"x"},"baseSeq":3}',
    '{"type":"mesh-register-result","ok":true,"nodeId":"n","tenantId":"t","addresses":["100.64.0.2/32"],"signerKeys":["k"]}',
    '{"type":"mesh-revoke","envelope":{"v":1}}',
    '{"type":"mesh-edge-token","scope":"relay","token":"t","exp":1}',
]):
    (frames / f"seed-{i}").write_text(f)
PY

run() {
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -e CARGO_HOME=/w/target/cargo-home-fuzz \
    -v "$mesh:/w" -v "$out:/out" -w /w/meshd "$image" "$@"
}

echo "==> [mesh-fuzz] stage 1: stable mutation smoke, $iterations iterations per target"
run env MESH_FUZZ_ITERATIONS="$iterations" cargo test --locked --release --target-dir /w/target/fuzz-smoke --test fuzz_smoke

[[ "$smoke_only" -eq 1 ]] && { echo "==> [mesh-fuzz] smoke only: ok"; exit 0; }

status=0
for t in "${targets[@]}"; do
  echo "==> [mesh-fuzz] stage 2: $t under libFuzzer for ${seconds}s"
  mkdir -p "$out/artifacts/$t" "$out/corpus/$t"
  if ! run sh -c "cargo +\$MESH_FUZZ_NIGHTLY fuzz run --fuzz-dir fuzz --target-dir /w/target/fuzz-libfuzzer '$t' '/out/corpus/$t' -- -max_total_time=$seconds -artifact_prefix='/out/artifacts/$t/' -print_final_stats=1"; then
    echo "mesh-fuzz: FINDING in $t: see $out/artifacts/$t/" >&2
    status=1
  fi
done
[[ "$status" -eq 0 ]] && echo "==> [mesh-fuzz] ok: ${targets[*]}"
exit "$status"
