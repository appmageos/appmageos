#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just test-desktop-owner-lifecycle-live <instance> <uid>' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-desktop-owner-lifecycle-live.mjs scripts/test/desktop-owner-lifecycle-live.mjs
mkdir -p .runtime/test-artifacts
artifact=".runtime/test-artifacts/desktop-owner-lifecycle-$1-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$1" -- bun /tmp/appmage-desktop-owner-lifecycle-live.mjs "$2" | tee "$artifact"
echo "artifact: $artifact"
sha256sum "$artifact"
