#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || $# -gt 3 || "$1" == "--help" ]]; then
  echo 'Usage: just test-screenshot-live <instance> <uid> [full|recording-contribution]'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  echo 'recording-contribution proves app-owned recording lifecycle/control only, never full qualification.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-full}"
[[ "$mode" == full || "$mode" == recording-contribution ]] || { echo 'Unknown Screenshot test mode' >&2; exit 2; }
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$instance" /tmp/appmage-screenshot-live.mjs scripts/test/screenshot-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-screenshot-live.mjs "$uid" "$mode"
