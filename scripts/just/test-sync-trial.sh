#!/usr/bin/env bash
# Sync between real test computers with a portal of our own (scripts/test/sync-trial).
#   just test-sync-trial <new file>
# makes one shell file that holds everything. It runs on each computer by itself, so a bad line to them doesn't matter:
#   sh <file> start <a|b|old> <portal address> [--without-old]     as root; then `sh <file> state`, at the end `sh <file> result`
# a and b run 0.4, old runs 0.3.1. Start all within a minute: each waits up to four minutes for the others.
# The portal runs first, where all of them reach it: node scripts/test/sync-trial/portal.mjs 4998
# Only throwaway logins without an AppMage account, signed in, Browser closed. b must be a virtual machine (its clock is moved).
set -euo pipefail
[[ $# -eq 1 && "$1" != --help ]] || { sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit 2; }
[[ ! -e "$1" ]] || { echo "Already there: $1" >&2; exit 2; }
{
  cat <<'HEAD'
#!/bin/sh
# The sync trial on one computer. As root: sh <file> start <a|b|old> <portal address> [--without-old] | state | result
set -eu
unit=appmage-sync-trial note=/run/appmage-sync-trial
place() { folder="$(cat "$note")"; case "$folder" in /run/appmage-sync-trial-??????????) ;; *) echo "No trial here" >&2; exit 2 ;; esac; }
case "${1:-}" in
  start)
    [ ! -e "$note" ] || { echo "An earlier trial is still here: result first" >&2; exit 2; }
    case "${2:-}" in a|b|old) ;; *) echo "Role: a, b or old" >&2; exit 2 ;; esac
    case "${4:-}" in ""|--without-old) ;; *) echo "Unknown: $4" >&2; exit 2 ;; esac
    uid=""
    for session in /run/appmage/sessions/*; do
      one="${session##*/}"
      case "$(id -un "$one" 2>/dev/null || true)" in ""|greeter|root) ;; *) [ -z "$uid" ] || { echo "More than one person is signed in" >&2; exit 2; }; uid="$one" ;; esac
    done
    [ -n "$uid" ] || { echo "Nobody is signed in" >&2; exit 2; }
    folder="$(mktemp -d /run/appmage-sync-trial-XXXXXXXXXX)"
    sed '1,/^#FILE$/d' "$0" | base64 -d | tar -xz -C "$folder"
    (umask 077; echo "$folder" > "$note")
    systemd-run --quiet --collect --unit="$unit" -E HOME=/root -p StandardOutput="file:$folder/result" -p StandardError="file:$folder/steps" \
      "$(command -v bun)" "$folder/trial.mjs" "$2" "$uid" "$3" ${4:+"$4"}
    echo "Started for uid $uid" ;;
  state) place; cat "$folder/steps" ;;
  result)
    place; cat "$folder/steps" "$folder/result"
    if systemctl is-active --quiet "$unit"; then echo "Still running"; else rm -rf "$folder" "$note"; echo "Ended; its folder is removed"; fi ;;
  *) echo "Usage: sh $0 start <a|b|old> <portal address> [--without-old] | state | result" >&2; exit 2 ;;
esac
exit 0
#FILE
HEAD
  tar -cz -C scripts/test appmage-live-lib.mjs live-app.mjs -C sync-trial trial.mjs | base64
} > "$1"
echo "Written: $1"
