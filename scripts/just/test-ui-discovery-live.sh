#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-ui-discovery-live <instance> <uid>'
  echo 'Read-only comparison of full/compact live identities, counts and bytes. Requires test reservation; emits no UI content.'
  exit 0
fi
[[ $# == 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Expected explicit instance and UID.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-ui-discovery-live.mjs scripts/test/ui-discovery-live.mjs
just run --instance "$1" -- bun /tmp/appmage-ui-discovery-live.mjs "$2"
