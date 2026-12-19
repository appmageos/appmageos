#!/usr/bin/env bash
# TASK-107: slow-storage stall bench. Builds a throwaway USB-stick-like block device inside the
# instance (null_blk: memory backed, --mbps, queue depth 1; optional dm-delay), puts a var-like
# Btrfs on it and measures journald-style fsync latency, a small-file read and a scheduler
# heartbeat while a cache writer floods it -- with the slow-device policy off and on.
# Run under a test reservation of the instance. Nothing outside the throwaway device is touched.
# Usage: just bench-slow-storage --instance <name> [--mbps 8] [--delay-ms 0] [--small-files 1500]
#                                [--big-mb 128] [--max-bytes 2097152] [--variants B:sched,...]
# Results: .runtime/bench-slow-storage/<instance>/<time>.json
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
instance=""; guest_args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --mbps|--delay-ms|--size-mb|--small-files|--big-mb|--max-bytes|--variants|--only|--timeout) guest_args+=("$1" "$2"); shift 2 ;;
    *) echo "bench-slow-storage: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" ]] || { echo 'Usage: just bench-slow-storage --instance <name> [options]' >&2; exit 2; }
out_dir="$root/.runtime/bench-slow-storage/$instance"
mkdir -p "$out_dir"
out="$out_dir/$(date -u +%Y%m%dT%H%M%SZ).json"
just write --instance "$instance" /root/slow-storage-stall-guest.py "$root/scripts/perf/slow-storage-stall-guest.py" >/dev/null
just run --instance "$instance" -- python3 /root/slow-storage-stall-guest.py --size-mb 1024 "${guest_args[@]}" | grep '^{' | tail -1 > "$out"
python3 - "$out" <<'PY'
import json, sys
data = json.load(open(sys.argv[1]))
print(f"kernel {data['kernel']}, {data['mbps']} MB/s, delay {data['delayMs']} ms")
for run in data["runs"]:
    f, s = run["fsyncMs"], run["storm"]
    print(f"{run['policy']:>26}: fsync p50 {f['p50']} p95 {f['p95']} p99 {f['p99']} max {f['max']} ms, "
          f">1s {f['over1s']}/{f['n']}; ui write p99 {run.get('uiWriteMs', {}).get('p99')} max {run.get('uiWriteMs', {}).get('max')} ms "
          f">100ms {run.get('uiWriteMs', {}).get('over100ms')}; beat max {run['heartbeatOvershootMs']['max']} ms; storm {s.get('writtenMB')} MB in {s.get('totalSeconds')} s "
          f"(final sync {s.get('syncSeconds')} s)")
print(sys.argv[1])
PY
