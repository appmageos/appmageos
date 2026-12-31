#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-contacts-live <instance> <uid>'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has Contacts, Phone or the Browser open. Owns one fresh window and only synthetic "Contract Fixture" contacts/lists, tracked in a recovery file and deleted by exact id.'
  exit 2
fi
instance="$1"; uid="$2"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-contacts-live.mjs scripts/test/contacts-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-contacts-live.mjs "$uid"
