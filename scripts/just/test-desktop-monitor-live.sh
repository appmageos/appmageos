#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help ]]; then
  echo 'Usage: just test-desktop-monitor-live <instance> <uid> [configure|launch]'
  echo 'Requires a test reservation. Tests owned monitor views and preserves settings; no process actions.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && ( $# -eq 2 || "$3" == configure || "$3" == launch ) ]] || { echo 'Expected explicit instance and UID, optionally configure or launch.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-monitor-live.mjs scripts/test/desktop-monitor-live.mjs
just run --instance "$1" -- bun /tmp/appmage-monitor-live.mjs "$2" "${3:-}"
