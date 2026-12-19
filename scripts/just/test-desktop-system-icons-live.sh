#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 2 || ! "$2" =~ ^[0-9]+$ ]]; then
  echo 'Usage: just test-desktop-system-icons-live <instance> <uid>; requires exclusive test reservation' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-desktop-system-icons-live.mjs scripts/test/desktop-system-icons-live.mjs
just run --instance "$1" -- bun /tmp/appmage-desktop-system-icons-live.mjs "$2"
