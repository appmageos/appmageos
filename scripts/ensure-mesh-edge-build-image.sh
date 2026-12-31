#!/usr/bin/env bash
# Builds the pinned appmage-edge release image when its Dockerfile changed (same provenance check
# as ensure-shell-builder.sh: the image carries the Dockerfile's sha256 as a label). Idempotent.
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dockerfile="$root_dir/subsystems/mesh/edge/release/Dockerfile"
image="${MESH_EDGE_BUILD_IMAGE:-appmage-mesh-edge-build}"
source "$root_dir/scripts/lib/container-recipe.sh"
source_sha256="$(container_recipe_sha256 "$dockerfile")"
current="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.edge-build.source-sha256"}}' 2>/dev/null || true)"

if [[ "$current" != "$source_sha256" ]]; then
  echo "==> Building pinned appmage-edge release image ($image)..." >&2
  docker build \
    --build-arg "APPMAGE_EDGE_BUILD_SOURCE_SHA256=$source_sha256" \
    --tag "$image" \
    --file "$dockerfile" \
    "$root_dir/subsystems/mesh/edge/release" >&2
fi

resolved="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.edge-build.source-sha256"}}')"
[[ "$resolved" == "$source_sha256" ]] || { echo "mesh edge build image provenance label mismatch" >&2; exit 1; }
