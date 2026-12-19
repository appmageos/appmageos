#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-wallet-live <instance> <uid> [human-copy|human-delete]'
  echo 'human-copy needs a person at the machine to press Allow; it saves and restores the user clipboard by hash.'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has Wallet open.'
  echo 'Creates one synthetic keyring (own synthetic passphrase) under /var/tmp, never touches the default keyring or any user credential, and removes it on exit.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "human-copy" && "$mode" != "human-delete" ]]; then echo "Unsupported argument '$mode': options are human-copy, human-delete" >&2; exit 2; fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-wallet-live.mjs scripts/test/wallet-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-wallet-live.mjs "$uid" $mode
