#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-shortcut-launch-live <instance> <uid>'
  echo 'Requires a test reservation; refuses existing Calculator/shortcut/popup, creates only an owned shortcut and windows, verifies semantic/double-click/context launch and preserves original layout/windows.'
  exit 0
fi
if [[ $# -ne 2 || ! "$2" =~ ^[0-9]+$ ]]; then
  echo 'Usage: just test-desktop-shortcut-launch-live <instance> <uid>' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-shortcut-launch-live.mjs scripts/test/desktop-shortcut-launch-live.mjs
just run --instance "$1" -- bun /tmp/appmage-shortcut-launch-live.mjs "$2"
