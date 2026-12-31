#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract.sh"
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-photos-live <instance> <uid> [guest-image-fixture-path]'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  exit 2
fi
run_live_contract "$1" photos-live-contract.mjs appmage-live-lib.mjs -- "$2" "${3:-}"
