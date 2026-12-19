#!/usr/bin/env bash
# The loopback SIP party for Assistant phone calls (scripts/test/voip-sim-party.mjs), run inside a
# dev instance as the session user: `just voip-sim-party --instance <name> <persona> [--seconds N]`.
# `just voip-sim-party --list` and `--selftest` run locally. Take a test reservation on the
# instance first (the instance reservation, when the coordination folder exists); the party listens on the instance's own address and never leaves it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/test/voip-sim-party.mjs"
# `just` passes its arguments as one quoted string (quote(args)); they are plain tokens here.
if [[ $# -eq 1 && "$1" == *" "* ]]; then read -r -a SPLIT <<< "$1"; set -- "${SPLIT[@]}"; fi

if [[ "${1:-}" == "--list" || "${1:-}" == "--selftest" ]]; then exec node "$SCRIPT" "$1"; fi
if [[ "${1:-}" != "--instance" || -z "${2:-}" || -z "${3:-}" ]]; then
  echo "usage: just voip-sim-party --instance <name> <persona> [--seconds N] [--uid UID] | --list | --selftest" >&2
  exit 2
fi
INSTANCE="$2"; PERSONA="$3"; shift 3
UID_ARG=""
ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --uid) UID_ARG="$2"; shift 2 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
[[ "$PERSONA" =~ ^[a-z-]+$ ]] || { echo "persona must be a plain name (--list)" >&2; exit 2; }
for a in "${ARGS[@]:-}"; do [[ -z "$a" || "$a" =~ ^[A-Za-z0-9_./=-]+$ ]] || { echo "unsupported argument: $a" >&2; exit 2; }; done

# The session user's UID: the instance's active graphical session unless given.
if [[ -z "$UID_ARG" ]]; then
  UID_ARG="$("$ROOT/scripts/just/run.sh" --instance "$INSTANCE" -- sh -c "loginctl list-sessions --no-legend | awk '\$3 != \"greeter\" {print \$2; exit}'" | tr -d '[:space:]')"
fi
[[ "$UID_ARG" =~ ^[0-9]+$ ]] || { echo "could not find the session user on $INSTANCE (pass --uid)" >&2; exit 1; }

GUEST=/tmp/voip-sim-party.mjs
"$ROOT/scripts/just/write.sh" --instance "$INSTANCE" "$GUEST" "$SCRIPT"
# The image ships bun, not node (the script uses only node: APIs that bun provides).
exec "$ROOT/scripts/just/run.sh" --instance "$INSTANCE" -- runuser -u "#$UID_ARG" -- bun "$GUEST" "$PERSONA" "${ARGS[@]}"
