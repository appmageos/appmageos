#!/usr/bin/env bash
# Log and write budget (structured-logging-standard.md, "Log and write budget"): measures, read-only,
# how much a running instance writes to disk for logs and for OS app state over a window of normal
# use, scaled to an hour, and fails when either is over scripts/perf/write-budget.json.
# Usage: just write-budget --instance <name> [--minutes 10] [--report-only]
# Changes nothing on the instance (no sync, restart or setting); safe while someone uses it.
# Do not install apps during the window: a package install is not "normal use".
# Each run's raw result is kept in .runtime/write-budget/<instance>/<time>.json.
set -euo pipefail
instance=""; minutes=10; report_only=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --minutes) minutes="$2"; shift 2 ;;
    --report-only) report_only=true; shift ;;
    *) echo "write-budget: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" ]] || { echo 'Usage: just write-budget --instance <name> [--minutes 10] [--report-only]' >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
out_dir="$root/.runtime/write-budget/$instance"
mkdir -p "$out_dir"
out="$out_dir/$(date +%Y%m%d-%H%M%S).json"
just write --instance "$instance" /tmp/write-budget-guest.py "$root/scripts/perf/write-budget-guest.py" >/dev/null
just write --instance "$instance" /tmp/write-budget.json "$root/scripts/perf/write-budget.json" >/dev/null
just run --instance "$instance" -- python3 /tmp/write-budget-guest.py --minutes "$minutes" --budget /tmp/write-budget.json \
  | grep '^{' | tail -1 > "$out" || true
[[ -s "$out" ]] || { rm -f "$out"; echo "write-budget: no result from the guest" >&2; exit 2; }
python3 - "$out" "$report_only" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])); mb = 1024 * 1024
print(f"window {r['seconds']} s on {r['device']}, {r['budget']['profile']} image budget, per hour:")
print(f"  logs (journald)     {r['logBytesPerHour'] / mb:8.1f} MB   budget {r['budget']['logMBPerHour']} MB")
print(f"  OS app state        {r['osStateBytesPerHour'] / mb:8.1f} MB   budget {r['budget']['osStateMBPerHour']} MB")
print(f"  third-party apps    {r['thirdPartyBytesPerHour'] / mb:8.1f} MB   (not budgeted)")
print(f"  unattributed (fs)   {r['unattributedBytesPerHour'] / mb:8.1f} MB   disk total {r['diskBytesPerHour'] / mb:.1f} MB")
print(f"  journal             {r['journalLinesPerHour']} lines, {r['journalMessageBytesPerHour'] / mb:.1f} MB text   budget {r['budget']['journalLinesPerHour']} lines")
print("top writers:"); [print(f"  {w['bytes'] / mb:8.2f} MB  {w['class']:<10} {w['cgroup']}") for w in r["topWriters"][:8]]
print("top processes (write_bytes, incl. reaped children):"); [print(f"  {p['bytes'] / mb:8.2f} MB  {p.get('class', ''):<10} {p['cmd']}") for p in r.get("topProcesses", [])[:8]]
print("top loggers:"); [print(f"  {l['lines']:6d} lines {l['messageBytes'] / 1024:8.1f} KB  {l['source']}") for l in r["topLoggers"][:8]]
for f in r["failures"]: print(f"OVER BUDGET: {f}")
print(sys.argv[1])
sys.exit(0 if r["ok"] or sys.argv[2] == "true" else 1)
PY
