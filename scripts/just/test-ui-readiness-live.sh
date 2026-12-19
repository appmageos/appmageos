#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-ui-readiness-live <instance> <uid>'
  echo 'Requires a test reservation. Creates/closes one owned Media readiness fixture; no playback.'
  exit 2
fi
just write --instance "$1" /tmp/appmage-ui-readiness-live.mjs scripts/test/ui-readiness-live.mjs
just run --instance "$1" -- bun /tmp/appmage-ui-readiness-live.mjs "$2"
