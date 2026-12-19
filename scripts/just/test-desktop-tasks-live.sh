#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help ]]; then
  echo 'Usage: just test-desktop-tasks-live <instance> <uid> [owned-history|owned-controls]'
  echo 'Requires a test reservation. Default is read-only; owned-history creates/deletes only exact synthetic file/task fixtures and preserves unrelated history.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && ( -z "${3:-}" || "$3" == owned-history || "$3" == owned-controls ) ]] || { echo 'Expected explicit instance, UID and optional owned-history/owned-controls.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-tasks-live.mjs scripts/test/desktop-tasks-live.mjs
if [[ "${3:-}" == owned-controls ]]; then
  mkdir -p .runtime/test-artifacts
  artifact="$(mktemp .runtime/test-artifacts/tasks-controls-XXXXXXXX.log)"
  set +e
  just run --instance "$1" -- bun /tmp/appmage-tasks-live.mjs "$2" "$3" 2>&1 | tee "$artifact"
  result=${PIPESTATUS[0]}
  set -e
  echo "artifact: $artifact"
  sha256sum "$artifact"
  exit "$result"
fi
just run --instance "$1" -- bun /tmp/appmage-tasks-live.mjs "$2" "${3:-}"
