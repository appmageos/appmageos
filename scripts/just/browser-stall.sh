#!/usr/bin/env bash
# Records what a machine does while the Browser follows links: syncs and their time per process,
# blocked tasks, GPU fence waits, steal, pressure, CPU and writes per process, page frame pauses.
# Usage: just browser-stall --instance <name> [--label before] [--pages 15] [--sites 1] [--download-mb <n>] [--record-only <seconds>]
# Needs a signed-in person and a test reservation: it opens a Browser tab with local test pages
# (about 3.4 MB each) and leaves it open; --download-mb leaves the file in Downloads.
# --record-only opens nothing; a person browses instead.
# Results: .runtime/browser-stall/<instance>/<time>-<label>.json
set -euo pipefail
usage='Usage: just browser-stall --instance <name> [--label before] [--pages 15] [--sites 1] [--download-mb <n>] [--record-only <seconds>]'
instance="" label=run args=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="${2:-}"; shift 2 ;;
    --label) label="${2:-}"; shift 2 ;;
    --pages|--sites|--download-mb|--record-only) [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "browser-stall: $1 takes a number" >&2; exit 2; }
      args+=("$1" "$2"); shift 2 ;;
    *) echo "browser-stall: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" && "$label" =~ ^[a-z0-9-]+$ ]] || { echo "$usage" >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
out_dir="$root/.runtime/browser-stall/$instance"; mkdir -p "$out_dir"
out="$out_dir/$(date +%Y%m%d-%H%M%S)-$label.json"
uid="$(just run --instance "$instance" -- loginctl list-sessions --no-legend | awk '$2 >= 1000 && $2 < 60000 {print $2; exit}')"
[[ "$uid" =~ ^[0-9]+$ ]] || { echo "browser-stall: nobody is signed in on $instance" >&2; exit 2; }
just write --instance "$instance" /tmp/browser-stall-guest.py "$root/scripts/perf/browser-stall-guest.py" >/dev/null
just run --instance "$instance" -- python3 /tmp/browser-stall-guest.py --uid "$uid" "${args[@]}" | grep '^{' | tail -1 > "$out" || true
[[ -s "$out" ]] || { rm -f "$out"; echo "browser-stall: no result from the guest" >&2; exit 1; }
python3 - "$out" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
total = sum(s["count"] for s in r["syncs"].values())
pages = len(r["pages"])
print(f"{r['seconds']} s, {pages} pages, complete={r['complete']}, download {r['downloadBytesSent'] / 1e6:.0f} MB, steal {r['stealTicks']} ticks, pressure ms {r['psiMs']}, disk {r['diskWrites']}")
print(f"syncs: {total}" + (f" ({total / pages:.1f} per page)" if pages else ""))
for name, s in sorted(r["syncs"].items(), key=lambda kv: -kv[1]["ms"])[:12]: print(f"  {s['count']:5d}  {s['ms']:9.1f} ms  max {s['maxMs']:8.1f}  {name}")
c = r["compositor"]
print(f"compositor: {c['pings']} answers, late (over 100 ms): {c['late'][:12] or 'none'}" + (f" ERROR {c['error']}" if c["error"] else ""))
for f in r["freezes"][:6]:
    print(f"  late {f['waitedMs']} ms:")
    for t in [t for t in f["tasks"] if t["process"] in ("wayfire", "shell") or t["state"] == "D"][:10]: print(f"    {t['process']}/{t['thread']} {t['state']} {' < '.join(t['stack'][:6]) or t['wait']}")
print("writers paused:", r["throttled"] or "none", "| btrfs:", r["btrfs"])
worst = sorted(r["memory"], key=lambda m: -(m["pgmajfault"] + m["workingset_refault_file"]))[:3]
print("worst seconds for memory:", worst)
print("major faults:", [(p["comm"], p["majorFaults"]) for p in r["topMajorFaults"][:8]] or "none")
print("queued to disk (MB):", [(b["task"], b["kind"], round(b["bytes"] / 1048576, 1)) for b in r["bios"][:12]])
print("ticker gaps:", r["tickerGaps"][:10] or "none over 150 ms")
if pages: print("page frame pause ms:", [p["frameGapMs"] for p in r["pages"]], "load ms:", [p["loadMs"] for p in r["pages"]])
print(f"gpu: {r['gpu']}"); [print(f"  fence {n}: {f}") for n, f in sorted(r["fences"].items(), key=lambda kv: -kv[1]["ms"])[:6]]
print(f"blocked tasks (of {r['blockedSampleCount']} samples):"); [print(f"  {b['samples']:5d}  {b['comm']:<18} {b['wait']}") for b in r["blocked"][:12]]
print("cpu:"); [print(f"  {p['cpuMs']:7d} ms  {p['comm']} ({p['pid']})") for p in r["topCpu"][:8]]
print("writes:"); [print(f"  {p['writeBytes'] / 1048576:7.2f} MB  {p['comm']} ({p['pid']})") for p in r["topWriters"][:8]]
if r["traceMissing"] or r["traceLost"]: print(f"trace incomplete: missing {r['traceMissing']}, lost {r['traceLost']}")
print(sys.argv[1])
PY
