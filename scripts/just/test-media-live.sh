#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-media-live <instance> <uid> [synthetic|jobs|person]'
  echo 'Requires an exclusive test reservation. Refuses (before changing anything) if any Media window exists, playback is active, or system volume cannot be read.'
  echo 'Owns a fresh window, restores media storage and system volume/mute, and prints passing evidence only after cleanup succeeds.'
  echo '"synthetic" plays a generated tone from a temporary directory it removes. Omitted: no audio is played. User files are never played.'
  echo '"jobs" does every job of the job list with files, playlists and a station of its own; "person" needs somebody to press F twice and to choose a file.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "synthetic" && "$mode" != "jobs" && "$mode" != "person" ]]; then
  echo "Unsupported fixture '$mode': only 'synthetic', 'jobs', 'person' or no fixture is allowed (the fixture never plays user files)." >&2
  exit 2
fi
script=media-live-contract; more=
if [[ "$mode" == "jobs" || "$mode" == "person" ]]; then script=media-jobs-live-contract; more=media-live-contract; fi
source "$(dirname "${BASH_SOURCE[0]}")/../lib/live-contract-run.sh"
run_live_contract "$instance" "$script" "$more" "$uid" $mode
