#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just test-notification-actions-live <instance> <uid>' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-notification-actions-live.mjs scripts/test/notification-actions-live.mjs
just run --instance "$1" -- bun /tmp/appmage-notification-actions-live.mjs "$2"
