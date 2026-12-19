#!/usr/bin/env bash
# Usage: just test-real-agent-discovery <instance> <uid>
# Bounded read-only Claude probe using existing login; no permission bypass.
set -euo pipefail
if [[ "${1:-}" = --help || "${1:-}" = -h ]]; then sed -n '2,3p' "$0"; exit 0; fi
[[ $# = 2 && "$1" =~ ^[a-zA-Z0-9_-]+$ && "$2" =~ ^[0-9]+$ && "$2" != 0 ]] || exit 2
just write --instance "$1" /tmp/appmage-real-agent-discovery.py scripts/test/real-agent-discovery.py
just run --instance "$1" -- python3 /tmp/appmage-real-agent-discovery.py "$2"
