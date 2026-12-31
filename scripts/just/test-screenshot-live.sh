#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract.sh"
if [[ $# -lt 2 || $# -gt 3 || "$1" == "--help" ]]; then
  echo 'Usage: just test-screenshot-live <instance> <uid> [full|recording-contribution]'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  echo 'recording-contribution proves app-owned recording lifecycle/control only, never full qualification.'
  exit 2
fi
mode="${3:-full}"
[[ "$mode" == full || "$mode" == recording-contribution ]] || { echo 'Unknown Screenshot test mode' >&2; exit 2; }
run_live_contract "$1" screenshot-live-contract.mjs appmage-live-lib.mjs owned-app-fixture.mjs real-hands.mjs -- "$2" "$mode"
