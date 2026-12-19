#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-appcenter-live <instance> <uid> [fixture]'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has App Center open. The default mode installs, removes and updates nothing.'
  echo '"fixture" is opt-in and needs coordinator authorization: it installs and removes one synthetic widget content extension served from a loopback catalog, restoring the App Center state exactly.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "fixture" ]]; then
  echo "Unsupported argument '$mode': the only option is 'fixture'." >&2
  exit 2
fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-appcenter-live.mjs scripts/test/appcenter-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-appcenter-live.mjs "$uid" $mode
