#!/usr/bin/env bash
# Two or three requests in ordinary words per app, typed to the real Assistant and checked against
# the real state: right command, right result, question before the change, nothing done without it.
# Usage: just assistant-app-requests <instance> <app|app,app|all> [backend,model,thinking|-] [jobs|jobs=<job>,...]
# With "jobs": one request for each job of the app instead (`jobs` in the same file), judged by
# assistant-request-results.mjs and kept as level 3 of `just app-status`.
# With tests/live/stand-in.live.mjs the app brings what its jobs need (an account on a test server, a machine); one such app at a time.
# Runs as whoever is signed in at the screen, whose account must have the Assistant. Every request
# runs once, at most 80 of them and 25 cents. It doesn't start while a tested app is open or a saved
# permission would answer a question. Ctrl+C ends the run there too, after everything is put back.
# Never while the owner uses the computer: a window that a person opens during a request counts as the
# request's own. The run watches mouse and keyboard, first for 5 minutes (CORPUS_QUIET_S), and stops when somebody uses
# them or connects to the screen from elsewhere. The first run on a computer: one app, one of us
# watching, the settings compared before and after. "notPutBack" in the result names what stayed changed.
set -euo pipefail
[[ $# -ge 2 && $# -le 4 ]] || { echo 'Usage: just assistant-app-requests <instance> <app|app,app|all> [backend,model,thinking|-] [jobs|jobs=<job>,...]' >&2; exit 2; }
instance="$1"; app="$2"; pin="${3:--}" jobs="${4:-}"
[[ "$pin" != - ]] || pin="appmage-cloud,appmage-haiku,low"
[[ -z "$jobs" || "$jobs" =~ ^jobs(=[a-z0-9,-]+)?$ ]] || { echo "Not a choice of jobs: $jobs" >&2; exit 2; }
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
python3 scripts/test/assistant-app-requests.py join "$work/assistant-app-requests.json" "$app" ${jobs:+"$jobs"}
python3 scripts/test/assistant-task-corpus.py --validate "$work/assistant-app-requests.json"
session="$(just run --instance "$instance" -- loginctl show-seat seat0 -p ActiveSession --value | tail -n 1)"
uid="$(just run --instance "$instance" -- loginctl show-session "$session" -p User --value | tail -n 1)"
[[ "$uid" =~ ^[0-9]+$ && "$uid" -ge 1000 ]] || { echo "Nobody is signed in at the screen of $instance" >&2; exit 1; }
# An app whose jobs need an account, a machine or a video brings its stand-in, which runs beside the requests.
stand_in="subsystems/web-runtime/apps/$app/tests/live/stand-in.live.mjs" helper=""
end_stand_in() {
  [[ -n "$helper" ]] || return 0
  just run --instance "$instance" -- 'if [ -d /run/appmage-stand-in ]; then touch /run/appmage-stand-in/over; fi' || echo "The stand-in on $instance was not told to end" >&2
  wait "$helper" || true
  helper=""
  tail -n 1 "$work/stand-in.txt" | grep -q '"left":\[\]' || { echo "The stand-in left something behind:" >&2; tail -n 3 "$work/stand-in.txt" | cut -c1-600 >&2; }
}
if [[ -n "$jobs" ]]; then
  for one in ${app//,/ }; do
    [[ "$one" == "$app" || ! -f "subsystems/web-runtime/apps/$one/tests/live/stand-in.live.mjs" ]] || { echo "$one brings a stand-in, so it runs alone" >&2; exit 2; }
  done
fi
if [[ -n "$jobs" && -f "$stand_in" ]]; then
  just run --instance "$instance" -- rm -rf /run/appmage-stand-in
  just test-app-script "$instance" "$uid" "$app/tests/live/stand-in.live.mjs" > "$work/stand-in.txt" 2>&1 &
  helper=$!
  trap 'end_stand_in; rm -rf "$work"' EXIT
  until just run --instance "$instance" -- test -f /run/appmage-stand-in/ready 2>/dev/null; do
    kill -0 "$helper" 2>/dev/null || { helper=""; echo "The stand-in did not start:" >&2; grep -v "^ *at \|^ *$\|^Bun v" "$work/stand-in.txt" | tail -n 8 | cut -c1-600 >&2; exit 1; }
    sleep 5
  done
fi
CORPUS_PRIVATE=1 bash scripts/just/assistant-task-corpus.sh "$instance" "$uid" "$work/assistant-app-requests.json" "$pin" | tee "$work/run.txt"
end_stand_in
artifact="$(sed -n 's/^artifact: //p' "$work/run.txt" | tail -n 1)"
[[ -f "$artifact" ]] || { echo "The run left no result" >&2; exit 1; }
if [[ -n "$jobs" ]]; then node scripts/test/assistant-request-results.mjs "$instance" "$artifact"
else python3 scripts/test/assistant-app-requests.py table "$artifact"; fi
python3 scripts/test/assistant-app-requests.py cost "$artifact"
