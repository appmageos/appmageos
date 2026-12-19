#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-widget-favorites-live <instance> <uid>'
  echo 'Requires a test reservation. Existing Clock shortlist semantic and mounted star, owned Manage Widgets popup/gallery and exact original layout/favorites restoration; no content installation.'
  exit 0
fi
if [[ $# -ne 2 || ! "$2" =~ ^[0-9]+$ ]]; then
  echo 'Usage: just test-desktop-widget-favorites-live <instance> <uid>' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-widget-favorites-live.mjs scripts/test/desktop-widget-favorites-live.mjs
just run --instance "$1" -- bun /tmp/appmage-widget-favorites-live.mjs "$2"
