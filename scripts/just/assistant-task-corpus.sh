#!/usr/bin/env bash
# TASK-640: run the task corpus (real requests, checked against the real OS state) on an instance
# and keep the result as an artifact.
# Usage: just assistant-task-corpus <instance> <uid> [corpus.json] [backend,model,thinking] [selection]
#   selection: an id prefix ("media."), "@changed" (tasks that failed last time or whose task, model,
#   core Assistant files or used catalogue entries changed), or "@all". Every run records its
#   results in .runtime/test-artifacts/assistant-task-corpus-state.json (scripts/test/assistant-corpus-select.py).
# CORPUS_QUIET_S (seconds without mouse and keyboard before a run in a person's account, else 300) and
# CORPUS_TURNS_PER_MINUTE (else 6) are handed to the run on the instance.
set -euo pipefail
[[ $# -ge 2 && $# -le 5 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just assistant-task-corpus <instance> <uid> [corpus.json] [backend,model,thinking] [id-prefix|@changed|@all]' >&2; exit 2; }
instance="$1"; uid="$2"; corpus="${3:-scripts/test/assistant-task-corpus.json}"; pin="${4:-}"; only="${5:-}"
[[ -f "$corpus" ]] || { echo "No corpus at $corpus" >&2; exit 2; }
label="$only"
case "$only" in
  @changed) only="$(python3 scripts/test/assistant-corpus-select.py select "$corpus" "$pin" --machine "$instance")"; label="changed" ;;
  @all) only="$(python3 scripts/test/assistant-corpus-select.py select "$corpus" "$pin" --all --machine "$instance")"; label="all" ;;
esac
if [[ "$label" == "changed" && -z "$only" ]]; then echo "Nothing to run: every task passed and nothing it depends on changed."; exit 0; fi
# VMs run over SSH, not the guest agent: a long run holds no single channel, stopping the host
# side ends it cleanly, and each finished task is already in the live file (2026-12-05: a stopped
# host client left the guest agent and the run stuck, results lost).
if [[ "$(just instance list 2>/dev/null | awk -v n="$instance" '$1==n {print $2}')" == "vm" ]]; then export APPMAGE_RUN_VIA=ssh; fi
# Root runs and reads all of it, so it lies where nobody else can write or read.
place=/var/lib/assistant-task-corpus
just run --instance "$instance" -- install -d -m 0700 "$place"
just write --instance "$instance" "$place/corpus.py" scripts/test/assistant-task-corpus.py
just write --instance "$instance" "$place/corpus.json" "$corpus"
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/$(basename "$corpus" .json)${pin:+-$(echo "$pin" | tr ",:/" "___" | cut -c1-60)}${label:+-$(echo "$label" | tr -c 'a-zA-Z0-9._-' '_' | cut -c1-40)}-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
# The run lives on the instance as its own transient unit, so a dropped connection (2026-12-07:
# a hardware instance's SSH link closed twice in 15 minutes and each time killed the run) never ends it; this
# side only checks on it and fetches the result. Retried checks ride out short outages.
# CORPUS_PRIVATE=1 (a person's account): only root reads the results there, they are deleted once they
# are here, and an end of this side ends the run, which first puts everything back.
unit="assistant-corpus-$(date +%s)"
there="$place/$unit"
launcher="$(mktemp)"
{
  printf '#!/bin/sh\n'
  printf 'mkdir -m 0700 %q || exit 1\n' "$there"
  printf 'exec systemd-run --unit=%q --collect'  "$unit"
  for name in CORPUS_QUIET_S CORPUS_TURNS_PER_MINUTE; do
    [[ -z "${!name:-}" ]] || { [[ "${!name}" =~ ^[0-9]+$ ]] || { echo "$name is not a number" >&2; exit 2; }; printf ' --setenv=%s=%s' "$name" "${!name}"; }
  done
  printf ' -p TimeoutStopSec=600 -p StandardOutput=file:%q.json -p StandardError=file:%q.log python3 -I %q %q %q %q %q\n' \
    "$there/run" "$there/run" "$place/corpus.py" "$place/corpus.json" "$uid" "${pin:--}" "${only:--}"
} > "$launcher"
just write --instance "$instance" "$place/launch.sh" "$launcher" >/dev/null
rm -f "$launcher"
if [[ "${CORPUS_PRIVATE:-}" == 1 ]]; then
  end_there() {
    trap '' INT TERM HUP
    echo "ending the run on $instance; it puts everything back first" >&2
    just run --instance "$instance" -- systemctl stop "$unit" || echo "NOT ended: $instance didn't answer. End it there: systemctl stop $unit" >&2
    just run --instance "$instance" -- tail -n 5 "$there/run.log" >&2 || true
    just run --instance "$instance" -- rm -rf "$there" "$place/live.jsonl" || true
    exit 130
  }
  trap end_there INT TERM HUP
fi
just run --instance "$instance" -- sh "$place/launch.sh"
echo "running on $instance as $unit (follow: just assistant-task-corpus-follow $instance)" >&2
misses=0
while :; do
  sleep "${CORPUS_LOOK_S:-30}"
  if state="$(just run --instance "$instance" -- systemctl is-active "$unit" 2>/dev/null)"; then
    misses=0
  else
    state="$(printf '%s' "$state" | tail -n 1)"
    # is-active exits non-zero once the unit is gone; an empty answer is an unreachable instance.
    if [[ -z "$state" ]]; then misses=$((misses + 1)); echo "instance unreachable ($misses), still waiting" >&2; [[ $misses -lt 120 ]] && continue; echo "gave up after an hour unreachable; the run may still finish: unit $unit" >&2; exit 1; fi
  fi
  [[ "$state" == "active" || "$state" == "activating" ]] || break
done
until just run --instance "$instance" -- cat "$there/run.json" > "$artifact"; do sleep 30; done
just run --instance "$instance" -- tail -n 5 "$there/run.log" >&2 || true
if [[ "${CORPUS_PRIVATE:-}" == 1 ]]; then
  chmod 600 "$artifact"; trap - INT TERM HUP
  just run --instance "$instance" -- rm -rf "$there" "$place/live.jsonl" || echo "Results are still on $instance in $there" >&2
fi
[[ -s "$artifact" ]] || { rm -f "$artifact"; echo "The run gave no result; its last lines are above" >&2; exit 1; }
python3 scripts/test/assistant-corpus-select.py record "$corpus" "$pin" "$artifact"
python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["summary"], indent=2))' "$artifact"
echo "artifact: $(pwd)/$artifact"
