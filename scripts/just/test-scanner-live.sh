#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-scanner-live <instance> <uid>'
  echo "Requires an exclusive test reservation. Uses SANE's own test scanner for the time of the run; a real scanner is never asked to scan."
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
run_live_contract "$1" scanner-live-contract "" "$2"
