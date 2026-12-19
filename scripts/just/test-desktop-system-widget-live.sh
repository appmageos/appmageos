#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-system-widget-live <instance> <uid> [metrics|settings]'
  echo 'Requires a test reservation. Owned System Status widget preferences, mounted form, saved/rendered selection and full original layout cleanup; no process actions or sensor accuracy claim.'
  exit 0
fi
if [[ $# -lt 2 || $# -gt 3 || ! "$2" =~ ^[0-9]+$ || ! "${3:-metrics}" =~ ^(metrics|settings)$ ]]; then
  echo 'Usage: just test-desktop-system-widget-live <instance> <uid> [metrics|settings]' >&2
  exit 2
fi
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just write --instance "$1" /tmp/appmage-system-widget-live.mjs scripts/test/desktop-system-widget-live.mjs
just run --instance "$1" -- bun /tmp/appmage-system-widget-live.mjs "$2" "${3:-metrics}"
