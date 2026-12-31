#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-calculator-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; isolates history in a fresh owned calculator.'
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
run_live_contract "$1" calculator-live-contract "" "$2"
