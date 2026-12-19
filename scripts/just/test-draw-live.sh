#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-draw-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; verifies Draw in a fresh owned window.'
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/owned-tab-storage.mjs scripts/test/owned-tab-storage.mjs
just write --instance "$1" /tmp/appmage-draw-live.mjs scripts/test/draw-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-draw-live.mjs "$2"
