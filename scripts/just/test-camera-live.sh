#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-camera-live <instance> <uid>'
  echo "Requires an exclusive test reservation. Brings two test cameras and a silent microphone for the time of the run; a real camera is never photographed or filmed."
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
run_live_contract "$1" camera-live-contract "" "$2"
