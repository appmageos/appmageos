#!/bin/bash
N="${1:-60}"
journalctl -u user-session-server@1000.service --since "3 min ago" -o cat --no-pager 2>/dev/null | tail -"$N" | python3 -c '
import sys, json, collections
cnt = collections.Counter()
lines = []
for line in sys.stdin:
    line = line.strip()
    msg = line
    comp = ""
    try:
        r = json.loads(line)
        msg = r.get("message", "")
        comp = r.get("APPMAGE_COMPONENT", "")
    except Exception:
        pass
    key = (comp + " | " + msg)[:120]
    cnt[key] += 1
    lines.append(comp[:22].ljust(22) + " " + msg[:150])
print("=== last lines ===")
for l in lines[-30:]:
    print(l)
print()
print("=== repeated (count>=3) ===")
for k, v in cnt.most_common():
    if v >= 3:
        print(str(v).rjust(5), k)
'
