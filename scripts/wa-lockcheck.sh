#!/bin/bash
J() { journalctl -u user-session-server@1000.service "$@" -o cat --no-pager 2>/dev/null; }
echo "=== phase timings this boot ==="
J -b | grep -oE 'boot-timing: (initialize-all|critical-start|deferred-start) phase complete in [0-9]+ms wall \([0-9]+ms summed[^)]*\)' | tail -6
echo
echo "=== services slow in initialize-all (>=200ms) ==="
J -b | grep -oE 'boot-timing: [A-Za-z]+ initialize-all took [0-9]+ms'
echo
echo "=== connection close durations, last 6 min (a lock-up shows as many closing at once with big durations) ==="
J --since '6 min ago' | python3 -c '
import sys, json, re, collections
buckets = collections.Counter()
for line in sys.stdin:
    line = line.strip()
    try: m = json.loads(line).get("message","")
    except Exception: m = line
    mm = re.search(r"Connection closed .*duration=(\d+)ms", m)
    if mm:
        d = int(mm.group(1))
        b = "<1s" if d < 1000 else ("1-5s" if d < 5000 else ("5-15s" if d < 15000 else ">15s"))
        buckets[b] += 1
for k in ["<1s","1-5s","5-15s",">15s"]:
    print(f"  {k}: {buckets[k]}")
'
echo
echo "=== uncaughtException / kept alive (last 6 min) ==="
J --since '6 min ago' | python3 -c '
import sys, json
for line in sys.stdin:
    line = line.strip()
    try:
        r = json.loads(line); m = r.get("message","")
    except Exception:
        m = line
    if "kept alive" in m or "uncaughtException" in m or "unhandledRejection" in m:
        print("  " + m[:300])
' | head -20
