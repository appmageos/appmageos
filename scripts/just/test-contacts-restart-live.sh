#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 3 || "$3" != "--allow-service-restart" || ! "$2" =~ ^[0-9]+$ ]]; then
  echo 'Usage: just test-contacts-restart-live <instance> <uid> --allow-service-restart'
  echo 'Requires exclusive service-restart reservation. Restarts user-session-server and tests only synthetic local contact aliases.'
  exit 2
fi
instance="$1"; uid="$2"
recovery="/var/tmp/appmage-contacts-restart-${RANDOM}-${RANDOM}-$$.json"
just write --instance "$instance" /tmp/appmage-contacts-restart-alias.mjs scripts/test/contacts-restart-alias.mjs
cleanup() { just run --instance "$instance" -- bun /tmp/appmage-contacts-restart-alias.mjs cleanup "$uid" "$recovery"; }
trap cleanup EXIT
just run --instance "$instance" -- bun /tmp/appmage-contacts-restart-alias.mjs prepare "$uid" "$recovery"
just run --instance "$instance" -- systemctl restart "user-session-server@${uid}.service"
just run --instance "$instance" -- bun /tmp/appmage-contacts-restart-alias.mjs verify "$uid" "$recovery"
cleanup
trap - EXIT
echo 'Contacts restart alias gate passed; exact synthetic records removed.'
