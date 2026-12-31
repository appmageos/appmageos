#!/usr/bin/env bash
# No OS build, network, credentials, live microphone or running instance.
set -euo pipefail
root=$(pwd)
source scripts/lib/cargo-target.sh
cargo_target_guard "$root"
stage=$(mktemp -d "$root/.runtime/speech-bench.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
source scripts/lib/container-recipe.sh
expected=$(container_recipe_sha256 "$root/subsystems/web-runtime/shell/Dockerfile.build")
actual=$(docker image inspect appmage-shell-builder --format '{{index .Config.Labels "org.appmage.builder.source-sha256"}}')
[[ "$actual" == "$expected" ]] || { echo "Pinned speech builder unavailable" >&2; exit 1; }
scripts/fetch-moonshine.sh "$stage"
runtime=$(realpath "$root/.runtime")
runner=subsystems/web-runtime/local-speech-server
docker run --pull=never --rm --name "appmage-speech-bench-$$" --network none --cpus 2 --user "$(id -u):$(id -g)" \
  -e CARGO_HOME=/workspace/.runtime/cargo-container-home -e CARGO_BUILD_JOBS=2 \
  -v "$root:/workspace" -v "$runtime:$runtime" -w "/workspace/$runner" \
  -v "$(realpath "$stage/usr/lib/appmage/local-speech-server"):/usr/lib/appmage/local-speech-server:ro" \
  -v "$(realpath "$stage/usr/share/appmage/models/speech"):/models:ro" \
  appmage-shell-builder bash -eu -c '
    CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 cargo test --locked --offline
    cargo build --locked --offline --release
    python3 -B tests/startup.py /models
    python3 -B tests/bench.py stt /models/moonshine-streaming-small
    python3 -B tests/bench.py tts /models/phonon-31m-en --voice zoey --voice easton
    python3 -B tests/compatibility.py /models/phonon-31m-en
    if (( $# )); then python3 -B tests/clocked.py /models "$@"; fi
  ' -- "$@"
