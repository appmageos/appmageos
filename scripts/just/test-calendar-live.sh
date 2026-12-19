#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-calendar-live <instance> <uid> [full|failure-restoration|local-rsvp|local-forms]'
  echo 'Requires an exclusive test reservation. Creates and removes only one synthetic "Contract Fixture" local calendar; never writes remote calendars.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-full}"
[[ "$mode" == full || "$mode" == failure-restoration || "$mode" == local-rsvp || "$mode" == local-forms ]] || { echo 'Unknown Calendar test mode' >&2; exit 2; }
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-calendar-live.mjs scripts/test/calendar-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-calendar-live.mjs "$uid" "$mode"
