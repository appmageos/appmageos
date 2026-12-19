#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help ]]; then
  echo 'Usage: just test-notifications-live <instance> <uid> [initialize-default|clear-owned]'
  echo 'Requires test reservation. clear-owned requires an empty baseline and deletes only synthetic fixtures using guarded snapshot identity. Never replies to notifications.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && ( $# -eq 2 || "$3" == initialize-default || "$3" == clear-owned ) ]] || { echo 'Expected instance, UID and optional initialize-default or clear-owned.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-notifications-live.mjs scripts/test/notifications-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-notifications-live.mjs "$2" "${3:-}"
