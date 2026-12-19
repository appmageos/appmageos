#!/usr/bin/env bash
# Install the pinned `just` release (static musl build, sha256-checked) to <output-path>.
# bootstrap.sh uses it when the distribution's just is too old to read the Justfile
# (Ubuntu 24.04 ships 1.21, which rejects `name="default" *rest` recipe parameters).
#
#   scripts/fetch-just.sh <output-path>
set -euo pipefail

readonly VERSION="1.52.0"
readonly SHA256="e0a712614574d45625332529c864754e26782422b7c7db931466180a618f092d"  # just-$VERSION-x86_64-unknown-linux-musl.tar.gz
readonly OUTPUT="${1:?usage: fetch-just.sh <output-path>}"
readonly URL="https://github.com/casey/just/releases/download/$VERSION/just-$VERSION-x86_64-unknown-linux-musl.tar.gz"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
curl --fail --silent --show-error --location --output "$work/just.tar.gz" "$URL"
echo "$SHA256  $work/just.tar.gz" | sha256sum --check --quiet - || { echo "fetch-just: digest mismatch for $URL" >&2; exit 1; }
tar -xzf "$work/just.tar.gz" -C "$work" just
mkdir -p "$(dirname "$OUTPUT")"
install -m 0755 "$work/just" "$OUTPUT"
echo "Installed just $VERSION to $OUTPUT"
