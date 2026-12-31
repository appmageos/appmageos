#!/usr/bin/env bash
# Offline image/sync step. scripts/fetch-speech-inputs.mjs fills the build cache first.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cache=${APPMAGE_SPEECH_CACHE:-"$root/.runtime/cache/local-speech"}
revision=d8d8fa29d05ca67441a7719e70099f9f48917a93
tree=${1:?pass the staging tree}
lib="$tree/usr/lib/appmage/local-speech-server"
licenses="$tree/usr/share/licenses/appmage-speech"
mkdir -p "$lib" "$licenses"
work=$(mktemp -d "$root/.runtime/moonshine.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
# Without the computer's own git settings: git-lfs would put large files in place of its pointers, tar.umask change modes.
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
    git -C "$cache/moonshine" archive "$revision" core LICENSE >"$work/source.tar"
echo "c8c44a6fc630a32307f74b937beeda8b9608939af1fc19189e60b61a0f8ac033  $work/source.tar" | sha256sum -c -
tar -xf "$work/source.tar" -C "$work"
node "$root/scripts/stage-speech-models.mjs" "$cache/models" "$tree/usr/share/appmage/models/speech"
install -m644 "$work/LICENSE" "$licenses/Moonshine"
install -m644 "$work/core/third-party/onnxruntime/LICENSE.txt" "$licenses/ONNX-Runtime"
install -m644 "$work/core/third-party/nlohmann/LICENSE.MIT" "$licenses/nlohmann-json"
install -m644 "$work/core/third-party/utf-8/LICENSE.txt" "$licenses/utf8"
install -m644 "$tree/usr/share/appmage/models/speech/phonon-31m-en/LICENSE" "$licenses/Apache-2.0"
cat >"$licenses/NOTICE" <<NOTICE
Moonshine streaming recognition, MIT, https://github.com/moonshine-ai/moonshine/tree/$revision
Local changes disable speaker identification, spinning and initializer copies.
ONNX Runtime from that revision, third-party/onnxruntime/lib/linux/$(uname -m).
ptts 0.10.2 and xn 0.2.16 from crates.io, Apache-2.0 option.
Phonon 31M English and English voices, Gradium, Apache-2.0.
See appmage-ai-models/NOTICE.txt for model credits and sources.
NOTICE
docker run --pull=never --rm --cpus 1 --network none --name "appmage-moonshine-$$" --user "$(id -u):$(id -g)" \
    -v "$(realpath "$work"):/source:ro" -v "$(realpath "$lib"):/output" \
    -v "$root/scripts/build-moonshine.sh:/compile:ro" \
    appmage-shell-builder bash /compile /source /output
