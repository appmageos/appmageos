#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-wallet-live <instance> <uid> [person|human-copy|human-delete]'
  echo 'person: a person presses and types in the window what the output asks for; every value is made up by the script.'
  echo 'human-copy needs a person at the machine to press Allow and type their login password; it saves and restores the user clipboard by hash.'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has Wallet open.'
  echo 'Creates one synthetic keyring (own synthetic passphrase) under /var/tmp, never touches the default keyring or any user credential, and removes it on exit.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "person" && "$mode" != "human-copy" && "$mode" != "human-delete" ]]; then echo "Unsupported argument '$mode': options are person, human-copy, human-delete" >&2; exit 2; fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
if [[ -n "${APPMAGE_LIVE_PASSWORD:-}" && "$mode" == "human-copy" ]]; then
  # Wallet's question for the login password is answered from here, for the entry this run makes (live-password.sh).
  { run_live_contract "$instance" wallet-live-contract "" "$uid" $mode 2>&1 >&3 3>&- | bash scripts/just/live-password.sh "$instance" >&2; } 3>&1
else run_live_contract "$instance" wallet-live-contract "" "$uid" $mode; fi
