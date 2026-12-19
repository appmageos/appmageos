#!/bin/bash
# Measure the session-server (uid 1000) main process CPU over a window and
# sample its JS activity, to catch a periodic event-loop block.
P=$(pgrep -f 'session/main.js --unix=/run/appmage/sessions/1000' | head -1)
[ -z "$P" ] && { echo "session server not found"; exit 1; }
echo "session-server main PID=$P"
read _ _ _ _ _ _ _ _ _ _ _ _ _ ut st _ < /proc/$P/stat; A=$((ut+st))
sleep 15
read _ _ _ _ _ _ _ _ _ _ _ _ _ ut st _ < /proc/$P/stat; B=$((ut+st))
HZ=$(getconf CLK_TCK)
echo "CPU: $(( (B-A)*100 / (15*HZ) ))% of one core over 15s"
echo
echo "=== recent heavy log ops (10 min) ==="
journalctl -u user-session-server@1000.service --since "10 min ago" -o cat --no-pager 2>/dev/null \
 | python3 -c 'import sys,json,collections
c=collections.Counter()
for l in sys.stdin:
 l=l.strip()
 try:m=json.loads(l).get("message","")
 except:m=l
 for k in ["Fetching contacts","Fetched ","mergeDuplicateLid","reaggregate","flushToSqlite","refreshMissingAvatars","reconcile","ingestRawChat","replayRawHistory","repairConversation","_onHistorySettled","Connection closed","handleHistorySync","syncSource","ensureExternalConversation"]:
  if k in m: c[k]+=1
for k,v in c.most_common(): print(f"{v:5d}  {k}")'
echo
echo "=== bridge rpc.call tally (wa-diag.log) ==="
grep -o 'method":"[a-zA-Z]*"' /run/user/1000/appmage/whatsapp/wa-diag.log 2>/dev/null | sort | uniq -c | sort -rn | head
