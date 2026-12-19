#!/usr/bin/env bash
set -euo pipefail
[[ $# == 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just test-desktop-window-controls-live <instance> <uid>; exclusive test reservation required' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-window-controls-live.mjs scripts/test/desktop-window-controls-live.mjs
just run --instance "$1" -- bun /tmp/appmage-window-controls-live.mjs "$2"
