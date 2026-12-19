#!/usr/bin/env bash
# logs.sh -- fetch or follow logs from a dev instance, the one path
# behind `just logs --instance <name> [unit] [--follow]`. Thin wrapper
# over run.sh -- exists so nobody has to hand-type
# `just run --instance X -- journalctl ...` from scratch every time,
# which is exactly what every session before this one did.
#
# Usage:
#   logs.sh --instance <name> [unit]              last 200 lines, that unit only (or the whole boot if omitted)
#   logs.sh --instance <name> [unit] --follow      live tail (blocks until Ctrl-C)
#   logs.sh --instance <name> [unit] --boot -1     a previous boot (systemd -b syntax)
#   logs.sh --instance <name> [unit] --lines 1000  select a larger bounded tail
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT_DIR/scripts/lib/instance-args.sh"

usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

instance_args_parse "$@" || { code=$?; [[ $code -eq 2 ]] && usage 0; echo "Error: --instance <name> is required." >&2; usage 2; }
NAME="$INSTANCE_NAME"
[[ -n "$NAME" ]] || { echo "Error: --instance <name> is required." >&2; usage 2; }
read -ra REST <<<"$INSTANCE_REMAINDER"

UNIT=""; FOLLOW=false; BOOT="0"; LINES="200"
i=0
while [[ $i -lt ${#REST[@]} ]]; do
  case "${REST[$i]}" in
    --follow) FOLLOW=true; i=$((i + 1)) ;;
    --boot) BOOT="${REST[$((i + 1))]}"; i=$((i + 2)) ;;
    --lines)
      LINES="${REST[$((i + 1))]}"
      [[ "$LINES" =~ ^[1-9][0-9]*$ ]] || { echo "Error: --lines must be a positive integer." >&2; usage 2; }
      i=$((i + 2))
      ;;
    -*) echo "Error: unrecognized flag '${REST[$i]}'." >&2; usage 2 ;;
    *) UNIT="${REST[$i]}"; i=$((i + 1)) ;;
  esac
done

cmd=(journalctl -b "$BOOT" --no-pager)
[[ -n "$UNIT" ]] && cmd+=(-u "$UNIT")
if $FOLLOW; then cmd+=(-f); else cmd+=(-n "$LINES"); fi

exec "$ROOT_DIR/scripts/just/run.sh" --instance "$NAME" -- "${cmd[*]}"
