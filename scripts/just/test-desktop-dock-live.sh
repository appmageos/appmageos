#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || ! "$2" =~ ^[0-9]+$ ]]; then
  echo 'Usage: just test-desktop-dock-live <instance> <uid>' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-desktop-dock-live.mjs scripts/test/desktop-dock-live-contract.mjs
just run --instance "$1" -- bun /tmp/appmage-desktop-dock-live.mjs "$2"
