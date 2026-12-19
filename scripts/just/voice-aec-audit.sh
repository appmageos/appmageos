#!/usr/bin/env bash
# TASK-686: list sound that reaches the Assistant without echo cancellation on a live instance.
# Usage: just voice-aec-audit --instance <name> [--uid <uid>]
set -euo pipefail
cd "$(dirname "$0")/../.."
instance=""; uid=1000
while [ $# -gt 0 ]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --uid) uid="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$instance" ] || { echo "usage: just voice-aec-audit --instance <name> [--uid <uid>]" >&2; exit 2; }
just write --instance "$instance" /tmp/appmage-voice-aec-audit.py scripts/test/voice-aec-audit.py >/dev/null
just run --instance "$instance" -- python3 /tmp/appmage-voice-aec-audit.py --uid "$uid"
