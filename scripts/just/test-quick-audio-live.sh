#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-quick-audio-live <instance> <uid> [output|input|categories]'
  echo 'Requires test reservation and idle playback. Selected channel gain/mute changes with native readback/restoration. No microphone capture; output requires coherent master/media baseline.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && "${3:-output}" =~ ^(output|input|categories)$ ]] || { echo 'Expected explicit instance, UID and optional output/input/categories mode.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-quick-audio-live.mjs scripts/test/quick-audio-live.mjs
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just run --instance "$1" -- bun /tmp/appmage-quick-audio-live.mjs "$2" "${3:-output}"
