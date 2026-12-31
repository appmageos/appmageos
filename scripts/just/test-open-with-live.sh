#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-open-with-live <instance> <uid> [submit]'
  echo 'Requires an exclusive test reservation. Owns fresh chooser windows on a synthetic temporary file and removes everything it creates.'
  echo '"submit" is opt-in: it launches the Text Editor and rewrites the default-application setting, refuses if a Text Editor window exists, and restores both afterwards.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "submit" ]]; then
  echo "Unsupported argument '$mode': the only option is 'submit'." >&2
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
run_live_contract "$instance" open-with-live-contract "" "$uid" $mode
