#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-widgets-live <instance> <uid> [clock|notes|notes-overflow|presentation|calendar|calendar-install|quicklinks|quicklinks-install|timer|timer-install]'
  echo 'Requires test reservation. Tests owned controls and full layout preservation. Explicit *-install modes temporarily install trusted widget content and restore membership; refuse existing records/favorites.'
  exit 0
fi
if [[ $# -lt 2 || $# -gt 3 || ! "$2" =~ ^[0-9]+$ || ! "${3:-clock}" =~ ^(clock|notes|notes-overflow|presentation|calendar|calendar-install|quicklinks|quicklinks-install|timer|timer-install)$ ]]; then
  echo 'Usage: just test-desktop-widgets-live <instance> <uid> [clock|notes|notes-overflow|presentation|calendar|calendar-install|quicklinks|quicklinks-install|timer|timer-install]' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-desktop-widgets-live.mjs scripts/test/desktop-widgets-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-desktop-widgets-live.mjs "$2" "${3:-clock}"
