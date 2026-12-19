#!/usr/bin/env bash
set -euo pipefail

# Refuses to consider a release published if mkosi.version, the current git
# tag (if HEAD is tagged), and dist/public/version.json disagree. See
# project/docs/architecture/specs/release-engineering.md §9.
#
# Usage: scripts/verify-release-consistency.sh

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

fail=false

mkosi_version="$(tr -d '[:space:]' < mkosi.version)"
echo "mkosi.version:      $mkosi_version"

tag="$(git describe --tags --exact-match 2>/dev/null || true)"
if [[ -n "$tag" ]]; then
  tag_version="${tag#v}"
  echo "git tag (HEAD):      $tag_version"
  if [[ "$tag_version" != "$mkosi_version" ]]; then
    echo "MISMATCH: git tag '$tag' does not match mkosi.version '$mkosi_version'" >&2
    fail=true
  fi
else
  echo "git tag (HEAD):      (none — HEAD is not tagged)"
fi

manifest="dist/public/version.json"
if [[ -f "$manifest" ]]; then
  manifest_version="$(grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$manifest" | sed -E 's/.*"([^"]+)"$/\1/')"
  echo "version.json:        $manifest_version"
  if [[ "$manifest_version" != "$mkosi_version" ]]; then
    echo "MISMATCH: dist/public/version.json ('$manifest_version') does not match mkosi.version ('$mkosi_version')" >&2
    fail=true
  fi
else
  echo "version.json:        (none — dist/public/version.json not found; run build-installer-media first)"
  fail=true
fi

if [[ "$fail" == true ]]; then
  echo "==> Release consistency check FAILED." >&2
  exit 1
fi

echo "==> Release consistency check passed: mkosi.version, tag, and version.json all agree on $mkosi_version"
