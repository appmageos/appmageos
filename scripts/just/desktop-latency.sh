#!/usr/bin/env bash
# How fast does our own desktop react? Real keys and clicks, and the time until the picture on the screen changes.
# Usage: just desktop-latency --instance <name> [--rounds 20] [--parts idle,panels,switches,warm,windows,inside] [--only <app regex>] [--load]
#        --load: the same with an ordinary page open in the Browser and a download running
#        just desktop-latency --instance <name> --parts cold      (right after signing in: each app's first start)
#        just desktop-latency report <result.jsonl ...>
# Needs a signed-in, unlocked session and nobody using the machine: it presses keys and opens and closes app windows.
# It closes only windows it opened. Results: .runtime/desktop-latency/<instance>/.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"; cd "$root"; work=/var/lib/desktop-latency
usage() { sed -n '3,6p' "$0" >&2; exit 2; }
if [[ "${1:-}" == report ]]; then shift; [[ $# -gt 0 ]] || usage; exec python3 -B scripts/perf/desktop-latency-report.py "$@"; fi
instance=""; args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --rounds) [[ "$2" =~ ^[0-9]+$ ]] || usage; args+=("$1" "$2"); shift 2 ;;
    --load) args+=("$1"); shift ;;
    --parts|--only) args+=("$1" "$2"); shift 2 ;;
    *) usage ;;
  esac
done
[[ -n "$instance" ]] || usage
on() { just run --instance "$instance" -- "$@"; }
out="$root/.runtime/desktop-latency/$instance"; mkdir -p "$out"; name="$(date +%Y%m%d-%H%M%S).jsonl"
on "mkdir -p $work"
for f in desktop_latency.py desktop-latency-guest.py; do just write --instance "$instance" "$work/$f" "scripts/perf/$f" >/dev/null; done
cat > "$out/start.sh" <<G
set -euo pipefail
if systemctl is-active --quiet desktop-latency; then echo "desktop-latency: one is already running here" >&2; exit 1; fi
uid=\$(loginctl list-sessions --no-legend | awk '\$2 >= 1000 {print \$2; exit}'); [ -n "\$uid" ] || { echo "desktop-latency: nobody is signed in" >&2; exit 1; }
systemctl reset-failed desktop-latency 2>/dev/null || true
systemd-run --quiet --unit=desktop-latency -p StandardOutput=file:$work/log -p StandardError=inherit python3 -B $work/desktop-latency-guest.py --uid "\$uid" --out $work/$name$([[ ${#args[@]} -eq 0 ]] || printf ' %q' "${args[@]}")
G
just write --instance "$instance" "$work/start.sh" "$out/start.sh" >/dev/null; on "bash $work/start.sh"
until state="$(on "for i in \$(seq 60); do systemctl is-active --quiet desktop-latency || { echo ended; exit; }; sleep 5; done; echo going" 2>/dev/null | tail -1)"; [[ "$state" == ended ]]; do sleep 2; done
just pull --instance "$instance" "$work/$name" "$out" >/dev/null || true
on "tail -1 $work/log | grep -q 'desktop-latency complete'" || { echo "desktop-latency: it ended early:" >&2; on "tail -12 $work/log | cut -c1-400" >&2; exit 1; }
on "rm -rf $work"; python3 -B scripts/perf/desktop-latency-report.py "$out/$name"; echo "$out/$name"
