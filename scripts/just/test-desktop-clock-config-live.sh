#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-clock-config-live <instance> <uid> [clock|world|world-install]'
  echo 'Requires a test reservation. Owns one widget; world-install temporarily installs trusted catalog content only if unused. Preserves all original layout/content and removes owned tasks. No weather delivery claim.'
  exit 0
fi
if [[ $# -lt 2 || $# -gt 3 || ! "$2" =~ ^[0-9]+$ || ! "${3:-clock}" =~ ^(clock|world|world-install)$ ]]; then
  echo 'Usage: just test-desktop-clock-config-live <instance> <uid> [clock|world|world-install]' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-clock-config-live.mjs scripts/test/desktop-clock-config-live.mjs
just run --instance "$1" -- bun /tmp/appmage-clock-config-live.mjs "$2" "${3:-clock}"
