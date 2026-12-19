#!/usr/bin/env bash
# TASK-640: pause, fix and resume a running task corpus run without losing it.
# Usage: just assistant-task-corpus-control <instance> pause
#        just assistant-task-corpus-control <instance> resume [@failed | id | prefix* ...]
#        just assistant-task-corpus-control <instance> retry <@failed | id | prefix* ...>
#        just assistant-task-corpus-control <instance> status
# pause: the run stops before its next task (the current one finishes), so `just sync -a` can
#   deploy a fix. resume: it carries on; the tasks named run again first, with the fixed code,
#   and each one's latest result replaces its earlier one. retry: queue them without pausing.
# A run that hits "out of credit" three times in a row pauses itself; resume once the account answers.
set -euo pipefail
[[ $# -ge 2 ]] || { sed -n '3,6p' "$0" | sed 's/^# *//' >&2; exit 2; }
instance="$1"; action="$2"; shift 2
pause=/tmp/assistant-corpus-pause; retry=/tmp/assistant-corpus-retry; live=/tmp/assistant-task-corpus-live.jsonl
queue_retries() {
  [[ $# -gt 0 ]] || return 0
  local tmp; tmp="$(mktemp)"; printf '%s\n' "$@" > "$tmp"
  just write --instance "$instance" "$retry" "$tmp" >/dev/null
  rm -f "$tmp"
  echo "queued to run again: $*"
}
case "$action" in
  pause)
    just run --instance "$instance" -- touch "$pause"
    # The guest copy of the runner is the one running; one copied before pause support never stops.
    if just run --instance "$instance" -- grep -q PAUSE /tmp/assistant-task-corpus.py; then
      echo "pausing: the run stops after its current task. Deploy the fix, then resume."
    else
      just run --instance "$instance" -- rm -f "$pause"
      echo "This run started before pause support and will not pause." >&2; exit 1
    fi ;;
  resume)
    queue_retries "$@"
    just run --instance "$instance" -- rm -f "$pause"
    echo "resumed" ;;
  retry)
    [[ $# -gt 0 ]] || { echo "Name the tasks to run again (@failed, ids or prefix*)." >&2; exit 2; }
    queue_retries "$@" ;;
  status)
    # A script file: inline commands through just run lose their quoting.
    tmp="$(mktemp)"
    printf '%s\n' "if [ -f $pause ]; then echo \"paused: \$(cat $pause)\"; else echo running; fi" \
      "grep -q PAUSE /tmp/assistant-task-corpus.py || echo 'note: this run started before pause support; it will not pause'" \
      "tail -n 3 $live 2>/dev/null | cut -c1-200" > "$tmp"
    just write --instance "$instance" /tmp/assistant-corpus-status.sh "$tmp" >/dev/null
    rm -f "$tmp"
    just run --instance "$instance" -- sh /tmp/assistant-corpus-status.sh ;;
  *) echo "Unknown action: $action (pause, resume, retry, status)" >&2; exit 2 ;;
esac
