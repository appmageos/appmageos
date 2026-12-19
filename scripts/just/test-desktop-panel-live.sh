#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-panel-live <instance> <uid> [human]'
  echo 'Requires a test reservation and no active overlay. Toggles seven ordinary/status overlays; no power/network/account mutations.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && ( $# -eq 2 || "$3" == human ) ]] || { echo 'Expected explicit instance and UID, optionally human.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-panel-live.mjs scripts/test/desktop-panel-live.mjs
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just run --instance "$1" -- bun /tmp/appmage-panel-live.mjs "$2" "${3:-}"
