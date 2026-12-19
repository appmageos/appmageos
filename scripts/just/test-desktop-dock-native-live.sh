#!/usr/bin/env bash
set -euo pipefail
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && "${3:-native}" =~ ^(native|context)$ ]] || { echo 'Usage: just test-desktop-dock-native-live <instance> <uid> [native|context]' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/appmage-dock-native-live.mjs scripts/test/desktop-dock-native-live.mjs
just run --instance "$1" -- bun /tmp/appmage-dock-native-live.mjs "$2" "${3:-native}"
