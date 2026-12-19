#!/usr/bin/env bash
# Does a session server collect system bus connections or open files? Read-only, safe while someone uses the instance.
# Most telling on a machine that has been signed in for hours. Fails over the limits in scripts/perf/session-leaks-guest.py.
# Usage: just session-leaks --instance <name> [--minutes 30] [--report-only]
# Each run's result is kept in .runtime/session-leaks/<instance>/<time>.json.
set -euo pipefail
usage='Usage: just session-leaks --instance <name> [--minutes 30] [--report-only]'
instance=""; minutes=30; report_only=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="${2:-}"; shift 2 ;;
    --minutes) minutes="${2:-}"; shift 2 ;;
    --report-only) report_only=true; shift ;;
    *) echo "session-leaks: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" && "$minutes" =~ ^[0-9]+(\.[0-9]+)?$ ]] || { echo "$usage" >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
out_dir="$root/.runtime/session-leaks/$instance"
mkdir -p "$out_dir"
out="$out_dir/$(date +%Y%m%d-%H%M%S).json"
just write --instance "$instance" /tmp/session-leaks-guest.py "$root/scripts/perf/session-leaks-guest.py" >/dev/null
just run --instance "$instance" -- python3 /tmp/session-leaks-guest.py --minutes "$minutes" | tee /dev/stderr | grep '^{' | tail -1 > "$out" || true
[[ -s "$out" ]] || { rm -f "$out"; echo "session-leaks: no result from the instance" >&2; exit 2; }
python3 - "$out" "$report_only" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
for s in r["servers"]:
    left = "" if s["filesLeftPercent"] is None else f", {s['filesLeftPercent']}% of the account's bus allowance left"
    print(f"uid {s['uid']}, up {s['upHours']} h: {s['busConnections']} system bus connections ({s['busGrowth']:+d} in {r['hours'] * 60:.0f} min), "
          f"{s['openFiles']} open files ({s['openFilesGrowth']:+d}){left}")
for c in r["compositors"]: print(f"compositor {c['pid']}: {c['cpuPercent']}% of a core")
for f in r["failures"]: print(f"FAIL: {f}")
print(sys.argv[1])
sys.exit(0 if r["ok"] or sys.argv[2] == "true" else 1)
PY
