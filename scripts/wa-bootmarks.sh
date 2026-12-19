#!/bin/bash
# Show client + server boot-timing for the current boot, key phases only.
SINCE="${1:-90 sec ago}"
echo "=== server phases ==="
journalctl -u user-session-server@1000.service --since "$SINCE" -o cat --no-pager 2>/dev/null \
 | grep -oE 'boot-timing: (critical|deferred) phase complete[^}]*}' | tail -4
echo
echo "=== client marks (panel + desktop, key) ==="
journalctl -u user-session-server@1000.service --since "$SINCE" -o cat --no-pager 2>/dev/null \
 | python3 -c '
import sys, json, re
seen = {}
for line in sys.stdin:
    line = line.strip()
    try: m = json.loads(line).get("message","")
    except Exception: m = line
    mm = re.search(r"boot-timing \(client\): (\S+) (\S+) \+(\d+)ms", m)
    if not mm: continue
    surf, name, ms = mm.group(1), mm.group(2), int(mm.group(3))
    if "applet-" in name and "-start" in name: continue
    key = surf + " " + name
    seen[key] = ms
for k in sorted(seen, key=lambda k: seen[k]):
    print(f"  {seen[k]:6d}ms  {k}")
'
