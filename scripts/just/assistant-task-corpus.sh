#!/usr/bin/env bash
# TASK-640: run the task corpus (real requests, checked against the real OS state) on an instance
# and keep the result as an artifact.
# Usage: just assistant-task-corpus <instance> <uid> [corpus.json] [backend,model,thinking] [selection]
#   selection: an id prefix ("media."), "@changed" (tasks that failed last time or whose task, model,
#   core Assistant files or used catalogue entries changed), or "@all". Every run records its
#   results in .runtime/test-artifacts/assistant-task-corpus-state.json (scripts/test/assistant-corpus-select.py).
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
just write --instance "$instance" /tmp/assistant-task-corpus.py scripts/test/assistant-task-corpus.py
just write --instance "$instance" /tmp/assistant-task-corpus.json "$corpus"
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/$(basename "$corpus" .json)${pin:+-$(echo "$pin" | tr ",:/" "___" | cut -c1-60)}${label:+-$(echo "$label" | tr -c 'a-zA-Z0-9._-' '_' | cut -c1-40)}-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
# The run lives on the instance as its own transient unit, so a dropped connection (2026-12-07:
# a hardware instance's SSH link closed twice in 15 minutes and each time killed the run) never ends it; this
# side only checks on it and fetches the result. Retried checks ride out short outages.
unit="assistant-corpus-$(date +%s)"
launcher="$(mktemp)"
{
  printf '#!/bin/sh\n'
  printf 'exec systemd-run --unit=%q --collect -p StandardOutput=file:/tmp/%q.json -p StandardError=file:/tmp/%q.log python3 /tmp/assistant-task-corpus.py /tmp/assistant-task-corpus.json %q %q %q\n' \
    "$unit" "$unit" "$unit" "$uid" "${pin:--}" "${only:--}"
} > "$launcher"
just write --instance "$instance" /tmp/assistant-corpus-launch.sh "$launcher" >/dev/null
rm -f "$launcher"
just run --instance "$instance" -- sh /tmp/assistant-corpus-launch.sh
echo "running on $instance as $unit (follow: just assistant-task-corpus-follow $instance)" >&2
misses=0
while :; do
  sleep 30
  if state="$(just run --instance "$instance" -- systemctl is-active "$unit" 2>/dev/null)"; then
    misses=0
  else
    state="$(printf '%s' "$state" | tail -n 1)"
    # is-active exits non-zero once the unit is gone; an empty answer is an unreachable instance.
    if [[ -z "$state" ]]; then misses=$((misses + 1)); echo "instance unreachable ($misses), still waiting" >&2; [[ $misses -lt 120 ]] && continue; echo "gave up after an hour unreachable; the run may still finish: unit $unit" >&2; exit 1; fi
  fi
  [[ "$state" == "active" || "$state" == "activating" ]] || break
done
until just run --instance "$instance" -- cat "/tmp/$unit.json" > "$artifact"; do sleep 30; done
just run --instance "$instance" -- tail -n 5 "/tmp/$unit.log" >&2 || true
python3 scripts/test/assistant-corpus-select.py record "$corpus" "$pin" "$artifact"
python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["summary"], indent=2))' "$artifact"
echo "artifact: $(pwd)/$artifact"
