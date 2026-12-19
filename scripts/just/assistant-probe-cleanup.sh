#!/usr/bin/env bash
# TASK-886: delete leftover Assistant probe conversations in one account of an instance.
# Usage: just assistant-probe-cleanup <instance> <uid> [--dry-run]
set -euo pipefail
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just assistant-probe-cleanup <instance> <uid> [--dry-run]' >&2; exit 2; }
instance="$1"; uid="$2"; dry="${3:-}"
[[ -z "$dry" || "$dry" == "--dry-run" ]] || { echo "Unknown option: $dry" >&2; exit 2; }
just write --instance "$instance" /tmp/assistant-probe-cleanup.py scripts/test/assistant-probe-cleanup.py
just run --instance "$instance" -- python3 /tmp/assistant-probe-cleanup.py "$uid" $dry
