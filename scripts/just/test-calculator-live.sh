#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-calculator-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; isolates history in a fresh owned calculator.'
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-calculator-live.mjs scripts/test/calculator-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-calculator-live.mjs "$2"
