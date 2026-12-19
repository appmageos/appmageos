#!/usr/bin/env bash
# TASK-880: `just overview-perf --instance <name> [--uid <uid>] [--moves]` — opens the workspace overview on a live
# instance, measures open (request -> activate -> data -> first frame -> live pictures) and, with --moves, a move
# to the next workspace and back (this switches the real workspace on that screen), then closes it. Prints JSON;
# exits non-zero when a budget is missed (first frame 150 ms, a move painted within two frames).
set -euo pipefail
root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
instance=""; uid=""; moves=false
while [ $# -gt 0 ]; do
  case "$1" in
    --instance|--name) instance="${2:?}"; shift 2 ;;
    --uid) uid="${2:?}"; shift 2 ;;
    --moves) moves=true; shift ;;
    *) echo "usage: just overview-perf --instance <name> [--uid <uid>] [--moves]" >&2; exit 2 ;;
  esac
done
[ -n "$instance" ] || { echo "--instance is required" >&2; exit 2; }
scratch="$root_dir/.runtime/overview-perf"; mkdir -p "$scratch"
sed "s/__MOVES__/$moves/" "$root_dir/scripts/test/overview-perf/overview-perf.js" > "$scratch/overview-perf.js"
cat > "$scratch/run-guest.sh" <<GUEST
uid="$uid"
if [ -z "\$uid" ]; then uid=\$(loginctl list-sessions --no-legend | awk '\$4 == "seat0" && \$3 != "greeter" {print \$2; exit}'); fi
os-cfg ui eval /root/overview-perf.js --surface shell:system_overlay --uid "\$uid"
GUEST
just --justfile "$root_dir/Justfile" write --instance "$instance" /root/overview-perf.js "$scratch/overview-perf.js" >/dev/null
just --justfile "$root_dir/Justfile" write --instance "$instance" /root/overview-perf-run.sh "$scratch/run-guest.sh" >/dev/null
out="$(just --justfile "$root_dir/Justfile" run --instance "$instance" -- bash /root/overview-perf-run.sh)"
echo "$out"
echo "$out" | tr -d '\n ' | grep -q '"ok":true'
