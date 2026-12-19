#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help ]]; then
  echo 'Usage: just test-desktop-agent-live <instance> <uid> [launch]'
  echo 'Requires a test reservation. Preserves Agent preferences; never enables wakeword or changes phone policies.'
  echo 'Optional launch tests owned Assistant/Settings windows; refuses existing windows and restores owned changes.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && ( $# -eq 2 || "$3" == launch ) ]] || { echo 'Expected explicit instance, UID and optional launch.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-agent-live.mjs scripts/test/desktop-agent-live.mjs
just run --instance "$1" -- bun /tmp/appmage-agent-live.mjs "$2" "${3:-}"
