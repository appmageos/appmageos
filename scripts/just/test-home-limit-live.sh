#!/usr/bin/env bash
# The home folder limit on a test machine (scripts/test/home-limit-live.mjs): two accounts of its own, removed at the end.
set -euo pipefail
if [[ $# -lt 1 || $# -gt 2 || "${1:-}" == --help || ( $# -eq 2 && "$2" != switch ) ]]; then
  echo 'Usage: just test-home-limit-live <instance> [switch]'
  echo 'Needs a test reservation and 5 GB free. "switch" signs out who is signed in at the screen; their unsaved work is lost.'
  exit 2
fi
place="$(just run --instance "$1" -- mktemp -d /run/appmage-home-limit-XXXXXX | tr -d '\r' | tail -n 1)"
[[ "$place" == /run/appmage-home-limit-?????? ]] || { echo 'No private folder on the test machine.' >&2; exit 1; }
trap 'just run --instance "$1" -- rm -r "$place"' EXIT
just write --instance "$1" "$place/check.mjs" scripts/test/home-limit-live.mjs
just run --instance "$1" -- bun "$place/check.mjs" "${2:-}"
