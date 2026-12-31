#!/usr/bin/env bash
# Builds the TensorFlow Lite C library for the wake-word daemon from pinned source, inside the
# digest-pinned appmage-tflite-builder container (mkosi.custom-packages/tflite-c, TASK-631).
#
#   scripts/build-tflite-c.sh [--jobs N]     -> builds if needed, prints the output directory
#   scripts/build-tflite-c.sh --if-built     -> prints it only when the current recipe is built
#
# Output: .runtime/tflite-c/out/<recipe-key>/{libtensorflowlite_c.so,licenses/,provenance.json}.
# The key hashes the Dockerfile and recipe.sh, so an unchanged recipe reuses the previous build
# (a cold build takes ~35 min at -j3). The last build is also copied to
# .runtime/tflite-c/libtensorflowlite_c.so, the path the wake-word tests load.
# APPMAGE_SOURCE_ROOT picks the recipe (a release build's snapshot); APPMAGE_RUNTIME_DIR the
# cache (default <root>/.runtime). Idempotent. Network is needed for a cold build (source tarball + pinned dependencies).
set -euo pipefail

root="${APPMAGE_SOURCE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
recipe_dir="$root/mkosi.custom-packages/tflite-c"
# At most 4, and never more than this machine has (docker refuses --cpus above the CPU count).
jobs="${APPMAGE_TFLITE_JOBS:-$(( $(nproc) < 4 ? $(nproc) : 4 ))}"
if_built=0
case "${1:-}" in --jobs) jobs="$2" ;; --if-built) if_built=1 ;; esac

runtime="$(readlink -f "${APPMAGE_RUNTIME_DIR:-$root/.runtime}")"
[[ -d "$runtime" ]] || { echo "build-tflite-c: $root/.runtime is missing (see AGENTS.md §8)" >&2; exit 1; }
base="$runtime/tflite-c"
mkdir -p "$base/downloads" "$base/out" "$base/work"

image=appmage-tflite-builder
source "$(dirname "${BASH_SOURCE[0]}")/lib/container-recipe.sh"
builder_sha="$(container_recipe_sha256 "$recipe_dir/Dockerfile")"
key="$({ container_recipe_canonical < "$recipe_dir/Dockerfile"; cat "$recipe_dir/recipe.sh"; } | sha256sum | cut -c1-16)"
out="$base/out/$key"

complete() {
  [[ -s "$1/libtensorflowlite_c.so" && -s "$1/provenance.json" && -s "$1/licenses/tensorflow-LICENSE" ]] &&
    grep -q "\"sha256\": \"$(sha256sum "$1/libtensorflowlite_c.so" | cut -d' ' -f1)\"" "$1/provenance.json"
}

if ! complete "$out" && (( if_built )); then
  exit 1
fi
if ! complete "$out"; then
  current="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.builder.source-sha256"}}' 2>/dev/null || true)"
  if [[ "$current" != "$builder_sha" ]]; then
    echo "==> Building pinned TFLite toolchain image..." >&2
    docker build --build-arg "APPMAGE_BUILDER_SOURCE_SHA256=$builder_sha" --tag "$image" \
      --file "$recipe_dir/Dockerfile" "$recipe_dir" >&2
  fi
  image_id="$(docker image inspect "$image" --format '{{.Id}}')"

  tf_version="$(sed -n 's/^TF_VERSION=//p' "$recipe_dir/recipe.sh")"
  tf_sha="$(sed -n 's/^TF_SHA256=//p' "$recipe_dir/recipe.sh")"
  tarball="$base/downloads/tensorflow-$tf_version.tar.gz"
  if ! echo "$tf_sha  $tarball" | sha256sum -c --quiet - >/dev/null 2>&1; then  # stdout is this script's answer: keep it clean
    echo "==> Downloading TensorFlow $tf_version source..." >&2
    curl -fsSL -o "$tarball.part" "https://github.com/tensorflow/tensorflow/archive/refs/tags/v$tf_version.tar.gz"
    echo "$tf_sha  $tarball.part" | sha256sum -c --quiet - >&2 || { echo "build-tflite-c: TensorFlow tarball digest mismatch" >&2; exit 1; }
    mv -f "$tarball.part" "$tarball"
  fi

  echo "==> Building libtensorflowlite_c.so from TensorFlow $tf_version source (-j$jobs)..." >&2
  # --cpus caps the container as well as -j: this laptop has powered off under full load.
  docker run --rm --name "appmage-tflite-build-$key" --cpus "$jobs" --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e "APPMAGE_TFLITE_BUILDER=$image_id" -e "APPMAGE_TFLITE_RECIPE_KEY=$key" \
    -v "$recipe_dir:/recipe:ro" -v "$tarball:/src.tar.gz:ro" -v "$base:/out-root" -v "$base/work:/work" \
    appmage-tflite-builder \
    bash /recipe/recipe.sh /src.tar.gz "/work/$key" "/out-root/out/$key.tmp" "$jobs" >&2 \
    || { echo "build-tflite-c: build failed" >&2; exit 1; }
  rm -rf "$out" "$base/work/$key" && mv "$base/out/$key.tmp" "$out"
  complete "$out" || { echo "build-tflite-c: incomplete output in $out" >&2; exit 1; }
fi

install -m 0644 "$out/libtensorflowlite_c.so" "$base/libtensorflowlite_c.so.new"
mv -f "$base/libtensorflowlite_c.so.new" "$base/libtensorflowlite_c.so"
printf '%s\n' "$out"
