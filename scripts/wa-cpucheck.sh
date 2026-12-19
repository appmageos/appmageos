#!/bin/bash
# Identify which bun/webkit process is burning CPU and what it's doing.
echo "=== top procs ==="
ps -eo pid,pcpu,pmem,etimes,comm --sort=-pcpu | head -10
echo
echo "=== bun-avx2 cmdlines ==="
for p in $(pgrep -f bun-avx2); do
  printf 'PID %s: ' "$p"
  tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null
  echo
done
echo
BUSY=$(ps -eo pid,pcpu,comm --sort=-pcpu | awk '$3 ~ /bun-avx2/ {print $1; exit}')
echo "=== busiest bun = $BUSY, thread breakdown ==="
ps -T -p "$BUSY" -o tid,pcpu,comm --sort=-pcpu 2>/dev/null | head -8
echo
echo "=== wchan / stack of $BUSY main ==="
cat /proc/$BUSY/wchan 2>/dev/null; echo
echo "=== event-loop blocked? sampling /proc/$BUSY/stack x3 ==="
for i in 1 2 3; do cat /proc/$BUSY/stack 2>/dev/null | head -4; echo "  --"; sleep 1; done
echo
echo "=== session server: contacts/chat sync cadence (last 5 min) ==="
journalctl -u user-session-server@1000.service --since "5 min ago" -o cat --no-pager 2>/dev/null \
  | python3 -c 'import sys,json
for l in sys.stdin:
 l=l.strip()
 try: m=json.loads(l).get("message","")
 except: m=l
 if any(k in m for k in ["Fetching contacts","Fetched ","mergeDuplicateLid","ingestRawChat","replayRawHistory","refreshMissingAvatars","reconcile","_onHistorySettled","upsertIdentity","Connection closed"]): print(m[:150])'
