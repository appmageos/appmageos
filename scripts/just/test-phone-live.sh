#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-phone-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; refuses existing Phone windows or active calls.'
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$1" /tmp/appmage-phone-live.mjs scripts/test/phone-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-phone-live.mjs "$2"
