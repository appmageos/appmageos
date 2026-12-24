#!/usr/bin/env bash
# instance-monitor.sh -- a dev instance's second monitor, the path behind `just instance monitor`.
#
#   status                      connectors as the kernel has them, monitors as the compositor has them
#   enable --connector <name>   a VM created with --outputs 2 or more: switches a head on for this boot
#   unplug --connector <name>   takes the monitor from the session: every client sees it removed
#   plug   --connector <name>   gives it back
#
# plug and unplug go through the compositor (wlr-randr), which destroys and creates the output as a cable
# does. The monitor stays in the compositor's list as "off", so what is remembered per set of monitors
# needs a real cable. The connector is Virtual-2 when not given.
#
# Usage: instance-monitor.sh status|enable|plug|unplug --instance <name> [--connector <name>]
# Exit codes: 0 done, 1 failed on the instance, 2 bad usage.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="${APPMAGE_INSTANCE_STORE:-$ROOT_DIR/scripts/lib/instance-store.sh}"
RUN="${APPMAGE_INSTANCE_RUN:-$ROOT_DIR/scripts/just/run.sh}"
die() { echo "Error: $*" >&2; exit 2; }

ACTION="${1:-}"; shift || true
[[ "$ACTION" =~ ^(status|enable|plug|unplug)$ ]] || { sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit 2; }
NAME=""; CONNECTOR="Virtual-2"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance|--name) NAME="${2:-}"; shift 2 ;;
    --connector) CONNECTOR="${2:-}"; shift 2 ;;
    *) die "unknown argument '$1'" ;;
  esac
done
[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "--instance <name> is required."
[[ "$CONNECTOR" =~ ^[A-Za-z0-9-]{1,32}$ ]] || die "invalid connector '$CONNECTOR'."
"$STORE" show --name "$NAME" >/dev/null 2>&1 || die "instance '$NAME' not found. Run 'just instance list'."
QGA_STDIN=1 "$RUN" --instance "$NAME" -- "sh -s -- $ACTION $CONNECTOR" \
  <"$ROOT_DIR/scripts/lib/instance-monitor-guest.sh" || exit 1
