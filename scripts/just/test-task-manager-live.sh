#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-task-manager-live <instance> <uid> [scope|native|complete]'
  echo 'Requires an exclusive test reservation. Signals only owned synthetic processes. scope requires human elevation; native requires Cancel then Force stop; complete requires both and explicit cross-user fixture authorization. Elevation is released.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != scope && "$mode" != native && "$mode" != complete ]]; then
  echo 'Modes: scope (human elevation), native (human cancel/confirm), complete (both and explicitly authorized cross-user owned fixture).' >&2
  exit 2
fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/real-hands.mjs scripts/test/real-hands.mjs
just write --instance "$instance" /tmp/appmage-task-manager-live.mjs scripts/test/task-manager-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-task-manager-live.mjs "$uid" "$mode"
