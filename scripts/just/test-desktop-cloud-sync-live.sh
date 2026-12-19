#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help ]]; then
  echo 'Usage: just test-desktop-cloud-sync-live <instance> <uid> [read-only|owned-launch]'
  echo 'Requires a test reservation. Owned popup/navigation only; no storage mutations or private capture.'
  exit 0
fi
[[ ( $# -eq 2 || $# -eq 3 ) && "$2" =~ ^[0-9]+$ && ( "${3:-read-only}" == read-only || "${3:-}" == owned-launch ) ]] || { echo 'Expected explicit instance, UID and supported mode.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-cloud-sync-live.mjs scripts/test/desktop-cloud-sync-live.mjs
just run --instance "$1" -- bun /tmp/appmage-cloud-sync-live.mjs "$2" "${3:-read-only}"
