#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
  echo 'Usage: just test-desktop-dock-menu-live <instance> <uid> [menu|pins|startup|shortcuts]'
  echo 'Requires test reservation. Opens/dismisses owned dock menus, verifies semantic/human paths; no item execution or pin/window changes.'
  echo 'Explicit pins mode temporarily unpins a rendered pinned app using its real menu, restores it before its stable neighbouring pin via exact RPC, and verifies full dock settings/order. Refuses unavailable fixture targets.'
  echo 'startup creates and removes only a previously absent discovered built-in startup entry with actual buttons and canonical readback; preserves all original entries, does not launch it.'
  echo 'shortcuts creates/removes an absent discovered app shortcut through semantic and actual dock menu paths; preserves the entire original Canvas layout.'
  exit 0
fi
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && "${3:-menu}" =~ ^(menu|pins|startup|shortcuts)$ ]] || { echo 'Expected explicit instance, UID and optional menu/pins/startup/shortcuts mode.' >&2; exit 2; }
just write --instance "$1" /tmp/appmage-desktop-dock-menu-live.mjs scripts/test/desktop-dock-menu-live.mjs
just write --instance "$1" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$1" /tmp/fixture-fingerprint.mjs scripts/test/fixture-fingerprint.mjs
just run --instance "$1" -- bun /tmp/appmage-desktop-dock-menu-live.mjs "$2" "${3:-menu}"
