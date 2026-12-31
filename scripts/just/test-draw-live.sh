#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract.sh"
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-draw-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; verifies Draw in a fresh owned window.'
  exit 2
fi
run_live_contract "$1" draw-live-contract.mjs appmage-live-lib.mjs owned-tab-storage.mjs -- "$2"
