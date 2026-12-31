#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || $# -gt 3 || "$1" == "--help" || ( $# -eq 3 && "$3" != "administrator" ) ]]; then
  echo 'Usage: just test-print-queue-live <instance> <uid> [administrator]'
  echo 'Requires an exclusive test reservation. Adds one paused printer of its own that leads nowhere and removes it again.'
  echo 'administrator: resumes and pauses that printer; somebody has to answer the question for the password in the window, twice.'
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
run_live_contract "$1" print-queue-live-contract "" "$2" ${3:+"$3"}
