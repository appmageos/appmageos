#!/usr/bin/env bash
# Which files are written on an instance's /var, and are they copy-on-write or No_COW files? Also
# fsync counts and the longest wait per file. Read-only; use the instance normally during the window.
# Usage: just write-map --instance <name> [--seconds 60] [--top 20]
# Each run's full result is kept in .runtime/write-map/<instance>/<time>.json.
set -euo pipefail
instance=""; seconds=60; top=20
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="$2"; shift 2 ;;
    --seconds) seconds="$2"; shift 2 ;;
    --top) top="$2"; shift 2 ;;
    *) echo "write-map: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" && "$seconds" =~ ^[0-9]+$ && "$top" =~ ^[0-9]+$ ]] || { echo 'Usage: just write-map --instance <name> [--seconds 60] [--top 20]' >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
out_dir="$root/.runtime/write-map/$instance"; mkdir -p "$out_dir"
out="$out_dir/$(date +%Y%m%d-%H%M%S).json"
just write --instance "$instance" /tmp/write-map-guest.py "$root/scripts/perf/write-map-guest.py" >/dev/null
just run --instance "$instance" -- python3 /tmp/write-map-guest.py --seconds "$seconds" | grep '^{' | tail -1 > "$out" || true
[[ -s "$out" ]] || { rm -f "$out"; echo "write-map: no result from the guest" >&2; exit 2; }
python3 - "$out" "$top" <<'PY'
import json, sys
r, top, mb = json.load(open(sys.argv[1])), int(sys.argv[2]), 1024 * 1024
print(f"{r['seconds']} s on {r['device']}: {r['cowFileBytes'] / mb:.1f} MB to copy-on-write files, {r['nocowFileBytes'] / mb:.1f} MB to No_COW files, "
      f"{r['unknownFileBytes'] / mb:.1f} MB to files gone before they could be checked; disk {r['diskBytes'] / mb:.1f} MB, of it {r['metadataBytes'] / mb:.1f} MB metadata; {r['commits']} commits")
if r["lostEvents"]: print(f"INCOMPLETE: the kernel dropped {r['lostEvents']} events")
def show(title, files):
    print(title)
    for f in files[:top]:
        print(f"  { {True: 'No_COW', False: 'COW', None: 'gone'}[f['nocowFile']]:<6} {(f['newSpace'] + f['inPlace']) / mb:8.2f} MB ({f['inPlace'] / mb:.2f} in place) {f['writes']:6d} writes {f['fsyncs']:5d} fsyncs, longest {f['fsyncMaxMs']:7.0f} ms  {f['path']}  {','.join(f['by'])}")
show("copy-on-write files, by size:", [f for f in r["files"] if f["nocowFile"] is False])
show("all files, by size:", r["files"])
show("longest fsync:", sorted((f for f in r["files"] if f["fsyncs"]), key=lambda f: -f["fsyncMaxMs"]))
print(sys.argv[1])
PY
