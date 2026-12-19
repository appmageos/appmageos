#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || $# -gt 3 || "$1" == "--help" ]]; then
  echo 'Usage: just test-scanner-live <instance> <uid> [--scan-fixture]'
  echo 'Requires an exclusive test reservation; physical capture is opt-in and requires an authorized owned document fixture.'
  exit 2
fi
if [[ $# -eq 3 && "$3" != "--scan-fixture" ]]; then exit 2; fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-scanner-live.mjs scripts/test/scanner-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-scanner-live.mjs "$2" "${3:-}"
