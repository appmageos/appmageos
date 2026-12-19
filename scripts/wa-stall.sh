#!/bin/bash
# Watch the session-server main thread: sample CPU every 3s for 60s and flag
# any window where it's pegged (event loop blocked), then dump what the
# journal logged around that window.
P=$(pgrep -f 'session/main.js --unix=/run/appmage/sessions/1000' | head -1)
[ -z "$P" ] && { echo "no session server"; exit 1; }
HZ=$(getconf CLK_TCK)
prev=$(awk '{print $14+$15}' /proc/$P/stat)
echo "sampling PID $P for 60s (3s windows)..."
for i in $(seq 1 20); do
  sleep 3
  cur=$(awk '{print $14+$15}' /proc/$P/stat)
  pct=$(( (cur - prev) * 100 / (3 * HZ) ))
  prev=$cur
  ts=$(date +%H:%M:%S)
  flag=""
  [ "$pct" -ge 80 ] && flag="  <<< PEGGED"
  echo "$ts  ${pct}%${flag}"
done
echo
echo "=== journal, last 65s, non-routine ==="
journalctl -u user-session-server@1000.service --since '65 sec ago' -o cat --no-pager 2>/dev/null | python3 -c '
import sys, json
for line in sys.stdin:
    line = line.strip()
    try:
        r = json.loads(line); m = r.get("message",""); c = r.get("APPMAGE_COMPONENT","")
    except Exception:
        m = line; c = ""
    if any(k in m for k in ["Fetching contacts","Fetched ","mergeDuplicateLid","reconcile","ingest","replay","flushToSqlite","Connection closed","syncSource","reaggregate","repairConversation","handleHistorySync","boot-timing","refreshMissingAvatars"]):
        print(f"  {c[:22]:22} {m[:130]}")
'
