#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-print-queue-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  exit 2
fi
instance="$1"; uid="$2"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$instance" /tmp/appmage-print-queue-live.mjs scripts/test/print-queue-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-print-queue-live.mjs "$uid"
