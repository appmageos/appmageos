#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dockerfile="$root_dir/subsystems/web-runtime/shell/Dockerfile.build"
image="appmage-shell-builder"
source "$root_dir/scripts/lib/container-recipe.sh"
source_sha256="$(container_recipe_sha256 "$dockerfile")"
current="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.builder.source-sha256"}}' 2>/dev/null || true)"

if [[ "$current" != "$source_sha256" ]]; then
  echo "==> Building pinned AppMageOS native toolchain image..."
  # Its packages come from archive.archlinux.org (the pinned snapshot), one busy server that
  # sometimes stalls a download (three fresh CI builds on 2026-12-19). Try three times, waiting
  # longer each time; docker reuses the layers before the package step.
  for try in 1 2 3; do
    docker build \
      --build-arg "APPMAGE_BUILDER_SOURCE_SHA256=$source_sha256" \
      --tag "$image" \
      --file "$dockerfile" \
      "$root_dir/subsystems/web-runtime/shell" && break
    (( try < 3 )) || exit 1
    echo "==> Builder image build failed (attempt $try of 3); retrying in $(( try * 90 )) s..." >&2
    sleep $(( try * 90 ))
  done
fi

resolved="$(docker image inspect "$image" --format '{{index .Config.Labels "org.appmage.builder.source-sha256"}}')"
[[ "$resolved" == "$source_sha256" ]] || { echo "builder provenance label mismatch" >&2; exit 1; }
