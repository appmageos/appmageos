#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-launcher-live <instance> <uid> [human|omni-human|failures]'
  echo 'Requires a test reservation, no active overlay and no open Terminal. Creates and closes only owned fixtures.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && ( $# -eq 2 || "$3" == human || "$3" == omni-human || "$3" == failures ) ]] || { echo 'Expected explicit instance and UID, optionally human, omni-human or failures.' >&2; exit 2; }
if [[ "${3:-}" == failures ]]; then
  just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
  just write --instance "$1" /tmp/appmage-launcher-failures-live.mjs scripts/test/desktop-launcher-failures-live.mjs
  just run --instance "$1" -- bun /tmp/appmage-launcher-failures-live.mjs "$2"
  exit 0
fi
just write --instance "$1" /tmp/appmage-launcher-live.mjs scripts/test/desktop-launcher-live.mjs
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just run --instance "$1" -- bun /tmp/appmage-launcher-live.mjs "$2" "${3:-}"
