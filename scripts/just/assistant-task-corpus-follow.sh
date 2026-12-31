#!/usr/bin/env bash
# TASK-640: follow a corpus run on an instance while it runs, one line per finished task with the
# running totals. The runner appends each result to /var/lib/assistant-task-corpus/live.jsonl in the
# guest; this reads the new lines every few seconds over `just run` (QGA lets other commands in
# between the run's status polls; SSH runs them side by side).
# Usage: just assistant-task-corpus-follow <instance> [seconds]
set -euo pipefail
[[ $# -ge 1 ]] || { echo 'Usage: just assistant-task-corpus-follow <instance> [seconds]' >&2; exit 2; }
instance="$1"; every="${2:-10}"; seen=0
# VM runs go over SSH (assistant-task-corpus.sh); read them the same way.
if [[ "$(just instance list 2>/dev/null | awk -v n="$instance" '$1==n {print $2}')" == "vm" ]]; then export APPMAGE_RUN_VIA=ssh; fi
while true; do
  chunk="$(just run --instance "$instance" -- tail -n "+$((seen + 1))" /var/lib/assistant-task-corpus/live.jsonl 2>/dev/null || true)"
  if [[ -n "$chunk" ]]; then
    seen=$((seen + $(printf '%s\n' "$chunk" | grep -c '^{')))
    printf '%s\n' "$chunk" | python3 -c '
import json, sys, os
state_file = sys.argv[1]
st = json.load(open(state_file)) if os.path.exists(state_file) else {"n": 0, "ok": 0, "false": 0, "tasks": 0}
for line in sys.stdin:
    try: r = json.loads(line)
    except ValueError: continue
    if "started" in r:
        st = {"n": 0, "ok": 0, "false": 0, "tasks": r["tasks"]}; print(f"run started {r['"'"'started'"'"']}: {r['"'"'tasks'"'"']} tasks"); continue
    st["n"] += 1; st["ok"] += r["passed"]; st["false"] += r["falseClaim"]
    mark = "PASS" if r["passed"] else ("FALSE CLAIM" if r["falseClaim"] else "FAIL")
    print(f"[{st['"'"'n'"'"']}/{st['"'"'tasks'"'"']}] {mark:11} {r['"'"'id'"'"']} ({r['"'"'doneMs'"'"']} ms)  totals: {st['"'"'ok'"'"']} passed, {st['"'"'false'"'"']} false" + ("" if r["passed"] else f"\n      said: {r['"'"'say'"'"']}\n      reply: {r['"'"'reply'"'"'][:140]}"))
json.dump(st, open(state_file, "w"))
' "/tmp/corpus-follow-$instance.json"
  fi
  sleep "$every"
done
