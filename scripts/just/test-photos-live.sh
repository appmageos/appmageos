#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-photos-live <instance> <uid> [guest-image-fixture-path]'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  exit 2
fi
instance="$1"; uid="$2"; fixture="${3:-}"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-photos-live.mjs scripts/test/photos-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-photos-live.mjs "$uid" "$fixture"
