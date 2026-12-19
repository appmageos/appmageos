#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-media-live <instance> <uid> [synthetic]'
  echo 'Requires an exclusive test reservation. Refuses (before changing anything) if any Media window exists, playback is active, or system volume cannot be read.'
  echo 'Owns a fresh window, restores media storage and system volume/mute, and prints passing evidence only after cleanup succeeds.'
  echo '"synthetic" plays a generated tone from a temporary directory it removes. Omitted: no audio is played. User files are never played.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "synthetic" ]]; then
  echo "Unsupported fixture '$mode': only 'synthetic' or no fixture is allowed (the fixture never plays user files)." >&2
  exit 2
fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$instance" /tmp/appmage-media-live.mjs scripts/test/media-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-media-live.mjs "$uid" $mode
