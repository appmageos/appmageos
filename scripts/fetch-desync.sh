#!/usr/bin/env bash
set -euo pipefail

# Fetch the pinned `desync` static binary (Go reimplementation of casync's
# content-defined chunking) used by the AppMageOS delta OS-update pipeline
# (TASK-229): `desync make` at build/publish time, `desync extract` on the
# client to reconstruct the inactive root slot from remote chunks + the
# active root as a seed.
#
# Usage: scripts/fetch-desync.sh <output-path>
#
# Pin: set DESYNC_VERSION to override. On first fetch of a new version the
# script prints the computed sha256 and refuses unless it matches
# PINNED_SHA256 below -- fill it in, commit, done (same workflow as
# scripts/fetch-bun.sh).

# 1.1.5 (2026-11-30, from 0.9.6): verified with our exact flags (make; info -s -c
# --seed; extract -k -s -c --seed --regenerate-invalid-seeds), and that indexes
# made by either version extract byte-identically with the other. 1.1.4+ records
# the digest in the index feature flags, so index bytes differ, not their meaning.
# Digest matches the one GitHub publishes for the release asset.
readonly VERSION="${DESYNC_VERSION:-1.1.5}"
readonly OUTPUT="${1:?usage: fetch-desync.sh <output-path>}"
readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly RELEASE_URL="https://github.com/folbricht/desync/releases/download/v$VERSION"
readonly ARCHIVE_NAME="desync_${VERSION}_linux_amd64.tar.gz"

# Filled after the first fetch of this VERSION (see header). Empty = the
# script prints the computed hash and stops so a human can pin it.
readonly PINNED_SHA256="19da8689aff8e85b90c5cafd5999087e390bc5b12982a8a9cea79c9c72c8a412"

readonly CACHE_DIR="$ROOT_DIR/.runtime/cache/desync-$VERSION"
readonly ARCHIVE="$CACHE_DIR/$ARCHIVE_NAME"

mkdir -p "$CACHE_DIR" "$(dirname "$OUTPUT")"
[[ -f "$ARCHIVE" ]] || curl --fail --location --output "$ARCHIVE" "$RELEASE_URL/$ARCHIVE_NAME"

actual="$(sha256sum "$ARCHIVE" | awk '{ print $1 }')"
if [[ -z "$PINNED_SHA256" ]]; then
  echo "desync $VERSION archive sha256: $actual" >&2
  echo "Pin it: set PINNED_SHA256 in scripts/fetch-desync.sh and re-run." >&2
  exit 1
fi
[[ "$actual" == "$PINNED_SHA256" ]] || {
  echo "desync archive checksum mismatch (got $actual, pinned $PINNED_SHA256)." >&2
  exit 1
}

temporary="$OUTPUT.tmp"
tar -xzf "$ARCHIVE" -O desync > "$temporary" 2>/dev/null \
  || tar -xzf "$ARCHIVE" --wildcards -O '*/desync' > "$temporary"
chmod 0755 "$temporary"
mv -f "$temporary" "$OUTPUT"
"$OUTPUT" --help >/dev/null 2>&1 || { echo "desync binary at $OUTPUT is not runnable." >&2; exit 1; }
echo "==> desync $VERSION -> $OUTPUT" >&2
