#!/usr/bin/env bash
# instance-pointer.sh -- move a dev instance's real mouse pointer, the path behind
# `just instance pointer --instance <name> [--at X,Y]`.
#
# X and Y are fractions of the screen (0..1); the default, and `--at corner`, is 1,1: the
# bottom-right corner pixel, where nothing has a hover state (no hot corners in AppMageOS's
# Wayfire config), so no tooltip shows in a recording or screenshot. Works on type=vm and
# type=hardware alike: the instance's own appmage-remote-inputd moves the active session's
# pointer through the compositor's virtual-pointer protocol, like a remote viewer does.
# A host mouse inside a VM's SPICE window moves it back when it moves.
#
# Usage: instance-pointer.sh --instance <name> [--at X,Y|corner] [--uid <uid>]
# Exit codes: 0 moved, 1 failed on the instance, 2 bad usage.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="${APPMAGE_INSTANCE_STORE:-$ROOT_DIR/scripts/lib/instance-store.sh}"
RUN="${APPMAGE_INSTANCE_RUN:-$ROOT_DIR/scripts/just/run.sh}"
usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }
die() { echo "Error: $*" >&2; exit 2; }

NAME=""; AT="corner"; UID_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance|--name) NAME="${2:-}"; shift 2 ;;
    --at) AT="${2:-}"; shift 2 ;;
    --uid) UID_ARG="${2:-}"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument '$1'" ;;
  esac
done
[[ -n "$NAME" ]] || die "--instance <name> is required."
[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid instance name '$NAME'."
[[ -z "$UID_ARG" || "$UID_ARG" =~ ^[0-9]{1,10}$ ]] || die "--uid must be a number."
[[ "$AT" == corner ]] && AT="1,1"
NUM='(0(\.[0-9]+)?|1(\.0+)?|\.[0-9]+)'
[[ "$AT" =~ ^$NUM,$NUM$ ]] || die "--at takes X,Y as fractions of the screen from 0 to 1 (or 'corner')."
"$STORE" show --name "$NAME" >/dev/null 2>&1 || die "instance '$NAME' not found. Run 'just instance list'."
QGA_STDIN=1 "$RUN" --instance "$NAME" -- "sh -s -- ${AT%,*} ${AT#*,} $UID_ARG" \
  <"$ROOT_DIR/scripts/lib/instance-pointer-guest.sh" || exit 1
