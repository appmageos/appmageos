#!/usr/bin/env bash
set -euo pipefail
[[ $# == 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just test-desktop-clock-zones-live <instance> <uid>; test reservation required' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-clock-zones-live.mjs scripts/test/desktop-clock-zones-live.mjs
just run --instance "$1" -- bun /tmp/appmage-clock-zones-live.mjs "$2"
