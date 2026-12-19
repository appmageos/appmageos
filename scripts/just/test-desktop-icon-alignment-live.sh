#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-icon-alignment-live <instance> <uid>'
  echo 'Test reservation required. Existing semantic/context-menu alignment, owned app shortcut and original layout restoration; no files moved.'
  exit 0
fi
if [[ $# -ne 2 || ! "$2" =~ ^[0-9]+$ ]]; then
  echo 'Usage: just test-desktop-icon-alignment-live <instance> <uid>' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-icon-alignment-live.mjs scripts/test/desktop-icon-alignment-live.mjs
just run --instance "$1" -- bun /tmp/appmage-icon-alignment-live.mjs "$2"
