#!/usr/bin/env bash
# TASK-659: the speed budget. Measures shell-surface and app open times inside a running instance
# and fails when a median is over its target (scripts/perf/perf-budget.json).
# Usage: just perf-budget --instance <name> [--uid 1000] [--apps id,id] [--rounds 2]
#                         [--skip-apps] [--skip-surfaces] [--report-only]
# Each run's raw result is kept in .runtime/perf-budget/<instance>/<time>.json.
set -euo pipefail
instance=""; report_only=""; guest_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --report-only) report_only="--report-only"; shift ;;
    --uid|--apps|--rounds) guest_args+=("$1" "$2"); shift 2 ;;
    --skip-apps|--skip-surfaces) guest_args+=("$1"); shift ;;
    *) echo "perf-budget: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" ]] || { echo 'Usage: just perf-budget --instance <name> [options]' >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
out_dir="$root/.runtime/perf-budget/$instance"
mkdir -p "$out_dir"
out="$out_dir/$(date +%Y%m%d-%H%M%S).json"
just write --instance "$instance" /tmp/perf-budget-guest.py "$root/scripts/perf/perf-budget-guest.py" >/dev/null
just run --instance "$instance" -- python3 /tmp/perf-budget-guest.py "${guest_args[@]}" | grep '^{' | tail -1 > "$out"
[[ -s "$out" ]] || { echo "perf-budget: no result from the guest" >&2; exit 2; }
echo "result: $out"
python3 "$root/scripts/perf/perf-budget-check.py" "$out" "$root/scripts/perf/perf-budget.json" $report_only
