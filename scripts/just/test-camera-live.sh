#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: scripts/just/test-camera-live.sh <instance> <uid> [capture]'
  echo 'Requires an exclusive test reservation. Owns one fresh Camera window (opening it starts the device preview) and removes everything it creates.'
  echo '"capture" is opt-in: it takes one photo and records a ~1.5 s clip from the camera into an owned ~/.cache directory that is deleted afterwards.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "capture" ]]; then
  echo "Unsupported argument '$mode': the only option is 'capture'." >&2
  exit 2
fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-camera-live.mjs scripts/test/camera-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-camera-live.mjs "$uid" $mode
