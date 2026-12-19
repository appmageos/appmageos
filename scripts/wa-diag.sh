#!/usr/bin/env bash
# WhatsApp bridge diagnostic control + collector for the dev VM.
# Run as ROOT inside the guest:  wa-diag.sh <action>
# Actions:
#   check            - show bridge/session state + whether diag env is live
#   diag-on-web      - drop-in APPMAGE_WA_DIAG=1 + identity=web,  then restart
#   diag-on-desktop  - drop-in APPMAGE_WA_DIAG=1 + identity=desktop, then restart
#   diag-off         - remove drop-in, restart
#   restart          - restart user-session-server@1000 (+ desktop shell), kill bridge so it respawns
#   resync           - send requestFullResync to the live bridge (Side A history capture)
#   collect          - dump + summarise all WA_DIAG records from the journal
#   idle             - 5-minute sustained CPU/wakeup sampler (bridge + session-server)
set -u
ACC="${WA_ACCOUNT:-wa_mtirk59t}"
SOCK="/run/user/1000/appmage/whatsapp/${ACC}.sock"
BRIDGE_SRC="/usr/share/appmage/web-runtime/apps/whatsapp-bridge/src/bridge-server.js"
UNIT="user-session-server@1000.service"
DROPIN="/run/systemd/system/${UNIT}.d/wa-diag.conf"
OUT="/tmp/wa-diag-$(date +%Y%m%d-%H%M%S).log"
bpid() { pgrep -f bridge-server.js | head -1; }
spid() { pgrep -f 'user-session-server/src' | head -1; }

write_dropin() {
  mkdir -p "$(dirname "$DROPIN")"
  printf '[Service]\nEnvironment=APPMAGE_WA_DIAG=1\nEnvironment=APPMAGE_WA_IDENTITY=%s\n' "$1" > "$DROPIN"
  systemctl daemon-reload
}

do_restart() {
  systemctl restart "$UNIT"
  systemctl restart appmage-desktop-shell.service 2>/dev/null || true
  # bridge is spawned detached+unref; force a clean respawn under the new env
  pkill -f bridge-server.js 2>/dev/null || true
  sleep 2
  # nudge the session-server to respawn the bridge via an RPC round-trip
  for i in 1 2 3 4 5 6 7 8 9 10; do
    [ -S "$SOCK" ] && break
    curl -s --max-time 2 http://127.0.0.1:8081/api/rpc/ChatRpc/getSources -X POST -H 'content-type: application/json' -d '{}' >/dev/null 2>&1 || true
    sleep 3
  done
}

case "${1:-}" in
  check)
    echo "account=$ACC"
    echo "deployed bridge WA_DIAG markers: $(grep -c WA_DIAG "$BRIDGE_SRC" 2>/dev/null)"
    B=$(bpid); S=$(spid)
    echo "bridge pid=$B  session-server pid=$S"
    [ -n "$B" ] && { echo "bridge env:"; tr '\0' '\n' < "/proc/$B/environ" 2>/dev/null | grep -E 'APPMAGE_WA_' || echo "  (none)"; }
    [ -n "$S" ] && { echo "session-server env:"; tr '\0' '\n' < "/proc/$S/environ" 2>/dev/null | grep -E 'APPMAGE_WA_' || echo "  (none)"; }
    echo "socket: $([ -S "$SOCK" ] && echo present || echo MISSING)"
    echo "drop-in: $([ -f "$DROPIN" ] && cat "$DROPIN" | tr '\n' ' ' || echo none)"
    ;;
  deep-on)
    mkdir -p "$(dirname "$DROPIN")"
    printf '[Service]\nEnvironment=APPMAGE_WA_DIAG=2\nEnvironment=APPMAGE_WA_IDENTITY=web\n' > "$DROPIN"
    systemctl daemon-reload
    do_restart
    echo "DEEP capture on (APPMAGE_WA_DIAG=2). Pair now; probes auto-run ~45s after connect."
    echo "deep file: /run/user/1000/appmage/whatsapp/wa-deep.jsonl"
    ;;
  deep-pull)
    D=/run/user/1000/appmage/whatsapp/wa-deep.jsonl
    [ -f "$D" ] || { echo "no deep file yet"; exit 1; }
    echo "lines: $(wc -l < "$D")   bytes: $(wc -c < "$D")"
    echo "--- record kind tally ---"
    grep -oE '"kind":"[^"]+"' "$D" | sort | uniq -c | sort -rn
    echo "--- ev: names seen ---"
    grep -oE '"kind":"ev:[^"]+"' "$D" | sort -u
    echo "--- ws.frame tags seen ---"
    grep -oE '"tag":"[^"]+"' "$D" | sort | uniq -c | sort -rn | head -20
    echo "(full file at $D -- pull with: just run --instance default -- cat $D > wa-deep.jsonl)"
    ;;
  nuke)
    echo "== full local WhatsApp reset =="
    pkill -9 -f bridge-server.js 2>/dev/null || true
    sleep 1
    rm -f /run/user/1000/appmage/whatsapp/*.sock /run/user/1000/appmage/whatsapp/wa-diag.log /run/user/1000/appmage/whatsapp/wa-deep.jsonl
    # The account's data home from the one resolver (user-home-persistence.md section 1b).
    data_home=$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)
    rm -rf "$data_home/appmage/whatsapp"/wa_* 2>/dev/null || true
    for DB in "$data_home/appmage/chat/chat.db"; do
      [ -f "$DB" ] || continue
      sqlite3 "$DB" "DELETE FROM messages; DELETE FROM message_parts; DELETE FROM message_reactions; DELETE FROM messages_fts; DELETE FROM conversations; DELETE FROM chat_identities; DELETE FROM chat_identity_aliases; DELETE FROM chat_outbox; DELETE FROM pinned_messages; DELETE FROM pending_pinned_messages; DELETE FROM whatsapp_history_sync_state; DELETE FROM chat_sources WHERE provider_type='whatsapp' OR id LIKE 'wa_%'; DELETE FROM chat_mutations; VACUUM;" 2>/dev/null && echo "purged $DB"
    done
    for d in "$data_home/appmage/chat/media" "$data_home/appmage/chat/blobs"; do
      [ -d "$d" ] && find "$d" -type f -delete 2>/dev/null && echo "cleared $d"
    done
    echo "done. Now: wa-diag.sh deep-on ; then pair."
    ;;
  diag-on-web)     write_dropin web;     do_restart; echo "diag on (web). run: check" ;;
  diag-on-desktop) write_dropin desktop; do_restart; echo "diag on (desktop). run: check" ;;
  diag-off)        rm -f "$DROPIN"; systemctl daemon-reload; do_restart; echo "diag off." ;;
  restart)         do_restart; echo "restarted." ;;
  resync|rpc)
    [ -S "$SOCK" ] || { echo "no bridge socket ($SOCK). Open Chat in the UI once, then retry."; exit 1; }
    METHOD="${2:-requestFullResync}"
    python3 - "$SOCK" "$METHOD" <<'PY'
import socket, sys, json, time
sock_path, method = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(15); s.connect(sock_path)
s.sendall((json.dumps({"id":99,"method":method,"params":{}})+"\n").encode())
time.sleep(2)
try:
    data = s.recv(65536).decode(errors="replace")
except Exception as e:
    data = f"(no reply: {e})"
print(data[:2000])
PY
    echo "==> $METHOD issued to $ACC at $(date -Is)"
    ;;
  collect)
    { cat /run/user/1000/appmage/whatsapp/wa-diag.log 2>/dev/null;
      journalctl -n 200000 --no-pager -o cat 2>/dev/null | grep -aE 'WA_DIAG|history-sync-(progress|status)'; } > "$OUT"
    echo "raw lines: $(wc -l < "$OUT")   file: $OUT"
    echo; echo "=== WA_DIAG event tally ==="
    grep -aoE 'WA_DIAG [a-zA-Z.]+' "$OUT" | sort | uniq -c | sort -rn
    for ev in socket.config socket.start requestFullResync.invoked history.set history.status history.completionDecision stage.compare; do
      echo; echo "=== $ev ==="
      grep -a "WA_DIAG $ev " "$OUT" | sed "s/.*WA_DIAG $ev //" | tail -60
    done
    echo; echo "=== provider-touching RPC while historyState=syncing ==="
    grep -a 'WA_DIAG rpc.call ' "$OUT" | grep -a '"providerTouching":true' | grep -a '"historyState":"syncing"' | sed 's/.*WA_DIAG rpc.call //' | tail -80
    echo; echo "=== UnifiedChatService UI->provider triggers ==="
    grep -aE 'WA_DIAG (getConversations.providerFallback|requestConversationBackfill|requestFreshHistorySync|getMessages.mediaHydrate)' "$OUT" | tail -60
    ;;
  summary)
    L=/run/user/1000/appmage/whatsapp/wa-diag.log
    [ -f "$L" ] || { echo "no diag log yet"; exit 1; }
    echo "lines: $(wc -l < "$L")"
    echo "--- event tally ---"
    grep -oE 'WA_DIAG [^ ]+ [a-zA-Z.]+ ' "$L" | awk '{print $3}' | sort | uniq -c | sort -rn
    echo "--- socket.config ---"; grep -F 'socket.config' "$L"
    echo "--- socket.start ---"; grep -F 'socket.start' "$L"
    echo "--- requestFullResync.invoked ---"; grep -F 'requestFullResync.invoked' "$L"
    echo "--- history.set ---"; grep -F ' history.set ' "$L"
    echo "--- history.status ---"; grep -F ' history.status ' "$L"
    echo "--- history.completionDecision ---"; grep -F 'completionDecision' "$L"
    echo "--- stage.compare ---"; grep -F 'stage.compare' "$L"
    echo "--- messages.upsert ---"; grep -F ' messages.upsert ' "$L" | tail -20
    echo "--- provider RPC during syncing ---"
    grep -F 'rpc.call' "$L" | grep -F '"providerTouching":true' | grep -F '"historyState":"syncing"'
    echo "--- rpc.call tally ---"
    grep -F 'rpc.call' "$L" | grep -oE '"method":"[^"]+"' | sort | uniq -c | sort -rn
    ;;
  q)
    shift
    sqlite3 -header -column "$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db" "$*"
    ;;
  lidcheck)
    DB="$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db"
    sqlite3 -header -column "$DB" "select count(*) as lid_convs from conversations where provider_conversation_id like '%@lid';"
    sqlite3 -header -column "$DB" "select substr(provider_conversation_id,1,26) pcid, substr(title,1,26) title,
      (select count(*) from messages m where m.conversation_id=c.id) mc
      from conversations c where provider_conversation_id like '%@lid' limit 12;"
    echo "--- jidmap size ---"
    python3 - "$SOCK" <<'PY'
import socket,sys,json
s=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);s.settimeout(15);s.connect(sys.argv[1])
s.sendall(b'{"id":1,"method":"getJidMap","params":{}}\n')
buf=b""
while b"\n" not in buf:
    c=s.recv(1<<20)
    if not c: break
    buf+=c
    if b'"id":1' in buf and b"}\n" in buf: break
try:
    r=json.loads([l for l in buf.split(b"\n") if b'"id":1' in l][0])["result"]
    print("jidmap entries:", len(r))
    for k in list(r)[:4]: print(" ", k, "->", r[k])
except Exception as e:
    print("parse err", e)
PY
    ;;
  dumpbiz)
    python3 - "$SOCK" <<'PY'
import socket, sys, json, os
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(20); s.connect(sys.argv[1])
def call(method):
    s.sendall((json.dumps({"id":1,"method":method,"params":{}})+"\n").encode())
    buf=b""
    while b"\n" not in buf.split(b'"id":1',1)[-1] if b'"id":1' in buf else True:
        try: chunk=s.recv(65536)
        except: break
        if not chunk: break
        buf+=chunk
        for line in buf.split(b"\n"):
            try:
                o=json.loads(line)
                if o.get("id")==1: return o.get("result")
            except: pass
    return None
chats=call("getChats") or []
contacts=call("getContacts") or []
cby={c.get("id"):c for c in contacts}
print(f"chats={len(chats)} contacts={len(contacts)}")
WATCH=["lazy","amazon","netflix","flipkart","merl"]
# chat ids to watch: WA_DIAG_WATCH_IDS (comma-separated); phone numbers never go into the repo (TASK-793)
WATCH_IDS=[x for x in os.environ.get("WA_DIAG_WATCH_IDS","").split(",") if x]
for c in chats:
    n=(c.get("name") or "")
    idj=c.get("id","")
    if any(w in n.lower() for w in WATCH) or any(w in idj for w in WATCH_IDS):
        ct=cby.get(idj) or {}
        print(json.dumps({"id":idj,"name":c.get("name"),"waContactName":c.get("waContactName"),
          "pushName":c.get("pushName"),"verifiedBizName":c.get("verifiedBizName"),
          "groupSubject":c.get("groupSubject"),"photoUrl":c.get("photoUrl"),
          "contact": {"name":ct.get("name"),"notify":ct.get("notify"),"verifiedName":ct.get("verifiedName"),"phone":ct.get("phone"),"photoUrl":ct.get("photoUrl")}}))
print("--- sample of 8 @lid chats ---")
k=0
for c in chats:
    if c.get("id","").endswith("@lid") and k<8:
        k+=1
        print(json.dumps({"id":c.get("id"),"name":c.get("name"),"waContactName":c.get("waContactName"),"verifiedBizName":c.get("verifiedBizName"),"photoUrl":c.get("photoUrl")}))
PY
    ;;
  merlyne)
    # the chat to look at: WA_DIAG_WATCH_ID (its digits); phone numbers never go into the repo (TASK-793)
    W="${WA_DIAG_WATCH_ID:?set WA_DIAG_WATCH_ID to the number of the chat (digits)}"
    W="${W//[^0-9]/}"
    DB="$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db"
    sqlite3 "$DB" "select id,provider_conversation_id,title,kind,is_pinned,last_activity_at from conversations where provider_conversation_id like '%${W}%' or title like '%${W: -2}';"
    echo "--- msgs in those convs ---"
    sqlite3 "$DB" "select c.provider_conversation_id, count(m.id), max(m.sent_at) from conversations c left join messages m on m.conversation_id=c.id where c.provider_conversation_id like '%${W}%' group by c.id;"
    echo "--- newest 10 messages overall ---"
    sqlite3 "$DB" "select conversation_id, sent_at, is_from_self, sender_name from messages order by sent_at desc limit 10;"
    echo "--- pinned conversations ---"
    sqlite3 "$DB" "select title, is_pinned, pinned_rank from conversations where is_pinned=1;"
    ;;
  recent-convs)
    DB="$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db"
    sqlite3 -header -column "$DB" "select substr(provider_conversation_id,1,32) as pcid, substr(title,1,24) as title, kind, (select count(*) from messages m where m.conversation_id=c.id) as mc, (select max(sent_at) from messages m where m.conversation_id=c.id) as newest from conversations c where c.id in (select conversation_id from messages where sent_at > '2026-09-01T15:30') order by newest desc limit 15;"
    echo "--- lid aliases table ---"
    sqlite3 -header -column "$DB" "select * from chat_identity_aliases limit 20;" 2>/dev/null || echo "(no chat_identity_aliases or empty)"
    sqlite3 "$DB" "select count(*) as alias_rows from chat_identity_aliases;" 2>/dev/null
    ;;
  pipelineerr)
    grep -E 'processIncomingMessage.error|replayRawHistory|ingest' /run/user/1000/appmage/whatsapp/wa-diag.log 2>/dev/null | tail -30
    journalctl --since '30 min ago' -o cat 2>/dev/null | grep -aE 'Message ingest failed|Error ingesting|ingestRawChat' | tail -20
    ;;
  dbcheck)
    DB="$(/usr/lib/appmage/appmage-user-dirs 1000 --get data)/appmage/chat/chat.db"
    echo "db: $DB"
    sqlite3 "$DB" "select count(*) as conversations from conversations;"
    sqlite3 "$DB" "select count(*) as messages, min(sent_at) as oldest, max(sent_at) as newest from messages;"
    sqlite3 "$DB" "select count(*) as placeholder_titles from conversations where title like '+%' or title='WhatsApp Business Account' or title='WhatsApp Contact' or title='New Chat' or title='WhatsApp Group';"
    sqlite3 "$DB" "select count(*) as groups from conversations where kind='group';"
    sqlite3 "$DB" "select count(*) as direct from conversations where kind='direct';"
    sqlite3 "$DB" "select count(*) as archived from conversations where is_archived=1;"
    sqlite3 "$DB" "select count(*) as blocked from conversations where is_blocked=1;"
    echo "--- 15 sample titles ---"
    sqlite3 "$DB" "select title from conversations order by random() limit 15;"
    echo "--- messages per conversation histogram (top 10 emptiest with a conv row) ---"
    sqlite3 "$DB" "select c.id, c.title, c.kind, (select count(*) from messages m where m.conversation_id=c.id) as msgcount from conversations c order by msgcount asc limit 10;"
    ;;
  preflight)
    S=$(pgrep -f 'user-session-server/src' | head -1)
    echo "user-session-server@1000 active: $(systemctl is-active user-session-server@1000.service)"
    echo "desktop-shell active: $(systemctl is-active appmage-desktop-shell.service)"
    echo "session-server pid: ${S:-NONE}"
    if [ -n "$S" ]; then
      echo "session-server APPMAGE_WA env:"
      tr '\0' '\n' < "/proc/$S/environ" 2>/dev/null | grep -E 'APPMAGE_WA_' | sed 's/^/  /' || echo "  NOT SET IN RUNNING PROCESS"
    fi
    echo "unit drop-in env: $(systemctl show user-session-server@1000.service -p Environment --value)"
    echo "bridge proc: $(pgrep -af bridge-server.js || echo none)"
    echo "sockets: $(ls /run/user/1000/appmage/whatsapp/ 2>/dev/null | tr '\n' ' ')"
    echo "diag log: $([ -f /run/user/1000/appmage/whatsapp/wa-diag.log ] && wc -l < /run/user/1000/appmage/whatsapp/wa-diag.log || echo absent)"
    ;;
  journal)
    SINCE="${2:-40 min ago}"
    journalctl --since "$SINCE" -o cat 2>/dev/null > /tmp/wa-j.txt
    echo "=== UnifiedChatService / bridge-manager message frequency ==="
    grep -aoE '"message":"[^"]*"' /tmp/wa-j.txt \
      | sed -E 's/[0-9a-f-]{20,}/<id>/g; s/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.Z-]+/<ts>/g; s/count=[0-9]+/count=<n>/g' \
      | grep -aiE 'chat|whatsapp|getmessages|conversation|history|contact|sync|photo|profile' \
      | sort | uniq -c | sort -rn | head -40
    ;;
  idle)
    B=$(bpid); S=$(spid)
    echo "ts,bridge_cpu,bridge_rss_kb,ss_cpu,ss_rss_kb,journal_events_10s"
    for i in $(seq 1 30); do
      ev=$(journalctl --since '10 seconds ago' -o cat 2>/dev/null | grep -acE 'WA_DIAG|Fetching contacts|Fetched [0-9]+ contact|profilePicture|syncSource')
      printf '%s,%s,%s,%s,%s,%s\n' "$(date +%H:%M:%S)" \
        "$(ps -o %cpu= -p "$B" 2>/dev/null | tr -d ' ')" "$(ps -o rss= -p "$B" 2>/dev/null | tr -d ' ')" \
        "$(ps -o %cpu= -p "$S" 2>/dev/null | tr -d ' ')" "$(ps -o rss= -p "$S" 2>/dev/null | tr -d ' ')" "$ev"
      sleep 10
    done
    ;;
  *) grep -E '^#( |$)' "$0" | sed 's/^# \{0,1\}//' ;;
esac
