#!/usr/bin/env bash
# Every database under an instance's /var and whether each file is copy-on-write or No_COW, plus the other
# copy-on-write files written since boot. Read-only. Run it after an install, when the person has used their apps.
# Usage: just db-scan --instance <name> [--all] [--top 15]     --all also lists the databases that are No_COW
# Each run's full result is kept in .runtime/db-scan/<instance>/<time>.json.
set -euo pipefail
instance=""; all=0; top=15
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) instance="${2:-}"; shift 2 ;;
    --all) all=1; shift ;;
    --top) top="${2:-}"; shift 2 ;;
    *) echo "db-scan: unknown option $1" >&2; exit 2 ;;
  esac
done
[[ -n "$instance" && "$top" =~ ^[0-9]+$ ]] || { echo 'Usage: just db-scan --instance <name> [--all] [--top 15]' >&2; exit 2; }
root="$(cd "$(dirname "$0")/../.." && pwd)"
out_dir="$root/.runtime/db-scan/$instance"; mkdir -p "$out_dir"
out="$out_dir/$(date +%Y%m%d-%H%M%S).json"
just write --instance "$instance" /tmp/db-scan-guest.py "$root/scripts/perf/db-scan-guest.py" >/dev/null
just run --instance "$instance" -- python3 /tmp/db-scan-guest.py | grep '^{' | tail -1 > "$out" || true
[[ -s "$out" ]] || { rm -f "$out"; echo "db-scan: no result from the guest" >&2; exit 2; }
python3 - "$out" "$all" "$top" <<'PY'
import json, sys
r, every, top = json.load(open(sys.argv[1])), sys.argv[2] == "1", int(sys.argv[3])
dbs = r["databases"]; cow = [d for d in dbs if d["nocow"] is False]; unknown = [d for d in dbs if d["nocow"] is None]
print(f"{r['root']} on {r['fileSystem']}: {r['files']} files, {len(dbs)} database files, {len(cow)} of them copy-on-write"
      + (f", {len(unknown)} on a file system without that flag" if unknown else ""))
def show(title, rows):
    print(title if rows else title + " none")
    for d in rows:
        print(f"  {d['bytes'] / 1024:9.0f} KB {'written since boot' if d['sinceBoot'] else '':<18} {d['path']}")
show("copy-on-write databases:", cow)
if every: show("No_COW databases:", [d for d in dbs if d["nocow"]])
print(f"other copy-on-write files written since boot: {r['cowWritten']}, {r['cowWrittenBytes'] / 1048576:.1f} MB in size")
for f in r["cowWrittenLargest"][:top]: print(f"  {f['bytes'] / 1024:9.0f} KB {f['path']}")
if r["closedHomes"]: print("NOT COVERED, these homes are encrypted and closed (sign in first): " + ", ".join(r["closedHomes"]))
if r["inMemory"]: print("in memory, not checked: " + ", ".join(r["inMemory"]))
if r["unreadable"]: print(f"could not be read: {len(r['unreadable'])}, first: {r['unreadable'][0]}")
print("Databases of apps that were never opened do not exist yet and are not in this list.")
print(sys.argv[1])
PY
