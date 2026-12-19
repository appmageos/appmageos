#!/bin/bash
# Dump the last user-session-server boot as "elapsed_s  component  message",
# so slow gaps between init steps are obvious.
python3 - <<'PY'
import subprocess, json
out = subprocess.run(
    ["journalctl","-u","user-session-server@1000.service","-b","--no-pager","-o","cat"],
    capture_output=True, text=True).stdout.splitlines()
rows = []
for line in out:
    line = line.strip()
    if not line.startswith("{"):
        continue
    try:
        r = json.loads(line)
    except Exception:
        continue
    ts = r.get("timestamp")
    msg = (r.get("message") or "")[:120]
    comp = r.get("APPMAGE_COMPONENT","")
    if ts:
        rows.append((ts, comp, msg))
if not rows:
    print("no rows"); raise SystemExit
# find last restart: largest backward jump handled by taking last contiguous run
from datetime import datetime
def p(t): return datetime.fromisoformat(t.replace("Z","+00:00"))
# last boot = from last occurrence where gap since prev > 5min OR first row
start_i = 0
for i in range(1,len(rows)):
    if (p(rows[i][0]) - p(rows[i-1][0])).total_seconds() > 120:
        start_i = i
t0 = p(rows[start_i][0])
prev = t0
for ts, comp, msg in rows[start_i:]:
    now = p(ts)
    gap = (now - prev).total_seconds()
    el = (now - t0).total_seconds()
    mark = "  <<<<" if gap >= 3 else ""
    print(f"{el:7.1f}  +{gap:5.1f}  {comp:28s} {msg}{mark}")
    prev = now
PY
