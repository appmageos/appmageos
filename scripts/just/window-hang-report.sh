#!/usr/bin/env bash
# Usage: just window-hang-report --instance <name> [--uid <uid>] [--app <id>] [--secs N] [--ping] [--stack]
# TASK-688: why a window can't be clicked or typed in. Samples the desktop shell's web processes
# twice (per-thread state, wait channel, CPU) and shows the shell's watchdog record; --ping also
# asks every UI surface for a trivial answer (a frozen one does not reply); --stack prints each
# stuck process's stack with eu-stack (dev image; attaches briefly). Nothing is killed or
# restarted. Without --uid, the active graphical session's user is used.
set -euo pipefail
if [[ "${1:-}" = --help || "${1:-}" = -h || $# = 0 ]]; then
  sed -n '2,7p' "$0"; exit 0
fi
instance="" uid="" extra=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --uid) uid="$2"; shift 2 ;;
    --app) [[ "$2" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "bad --app" >&2; exit 2; }; extra+=(--app "$2"); shift 2 ;;
    --secs) [[ "$2" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "bad --secs" >&2; exit 2; }; extra+=(--secs "$2"); shift 2 ;;
    --ping) extra+=(--ping); shift ;;
    --stack) extra+=(--stack); shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ "$instance" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "--instance is required" >&2; exit 2; }
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
guest=/tmp/window-hang-report-guest.py
just write --instance "$instance" "$guest" scripts/lib/window-hang-report-guest.py >/dev/null
if [[ -z "$uid" ]]; then
  # The active graphical session's user (installed machines use 1000; the VM's live user differs).
  uid=$(just run --instance "$instance" -- sh -c "loginctl list-sessions --no-legend | while read -r s u rest; do [ \"\$(loginctl show-session \$s -p Type --value)\" = wayland ] && [ \"\$(loginctl show-session \$s -p Active --value)\" = yes ] && echo \$u && break; done" 2>/dev/null | tail -1)
fi
[[ "$uid" =~ ^[0-9]+$ ]] || { echo "could not resolve the session UID; pass --uid" >&2; exit 2; }
just run --instance "$instance" -- python3 "$guest" --uid "$uid" "${extra[@]}"
