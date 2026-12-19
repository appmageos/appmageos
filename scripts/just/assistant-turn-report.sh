#!/usr/bin/env bash
# TASK-636: report on the Assistant's real turns (slow, failed, flailing) from the turn trace.
# Usage: just assistant-turn-report <instance> <uid> [--since 2h] [--profile voice|text|background]
#                                   [--slow-ms 4000] [--thread <prefix>] [--probes] [--json]
set -euo pipefail
[[ $# -ge 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just assistant-turn-report <instance> <uid> [options]' >&2; exit 2; }
instance="$1"; uid="$2"; shift 2
just write --instance "$instance" /tmp/assistant-turn-report.py scripts/test/assistant-turn-report.py >/dev/null
just run --instance "$instance" -- python3 /tmp/assistant-turn-report.py "$uid" "$@"
