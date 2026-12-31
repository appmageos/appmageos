#!/usr/bin/env bash
# Builds the pinned meshd fuzzing image when its Dockerfile changed (same provenance check as
# ensure-shell-builder.sh: the image carries the Dockerfile's sha256 as a label). Idempotent.
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dockerfile="$root_dir/subsystems/mesh/meshd/fuzz/Dockerfile"
image="${MESH_FUZZ_IMAGE:-appmage-mesh-fuzz}"
source "$root_dir/scripts/lib/container-recipe.sh"
source_sha256="$(container_recipe_sha256 "$dockerfile")"
current="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.fuzz.source-sha256"}}' 2>/dev/null || true)"

if [[ "$current" != "$source_sha256" ]]; then
  echo "==> Building pinned mesh fuzzing image ($image)..."
  docker build \
    --build-arg "APPMAGE_FUZZ_SOURCE_SHA256=$source_sha256" \
    --tag "$image" \
    --file "$dockerfile" \
    "$root_dir/subsystems/mesh/meshd/fuzz"
fi

resolved="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.fuzz.source-sha256"}}')"
[[ "$resolved" == "$source_sha256" ]] || { echo "mesh fuzz image provenance label mismatch" >&2; exit 1; }
