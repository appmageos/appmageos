#!/usr/bin/env bash
# TASK-636: run an Assistant test set (voice by default; a set's "profile" picks voice or text)
# on an instance and keep the result as an artifact.
# Usage: just assistant-voice-probe <instance> <uid> [set.json] [<backendId>,<model>,<thinking>]
# The fourth argument pins the model under test on every probe thread (model comparison).
set -euo pipefail
[[ $# -ge 2 && $# -le 4 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just assistant-voice-probe <instance> <uid> [set.json] [backend,model,thinking]' >&2; exit 2; }
instance="$1"; uid="$2"; set_file="${3:-scripts/test/assistant-voice-probe-set.json}"; pin="${4:-}"
[[ -f "$set_file" ]] || { echo "No test set at $set_file" >&2; exit 2; }
set_name="$(basename "$set_file" .json)"
just write --instance "$instance" /tmp/assistant-voice-probe.py scripts/test/assistant-voice-probe.py
just write --instance "$instance" /tmp/assistant-voice-probe-set.json "$set_file"
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/$set_name${pin:+-$(echo "$pin" | tr ",:/" "___")}-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$instance" -- python3 /tmp/assistant-voice-probe.py /tmp/assistant-voice-probe-set.json "$uid" "$pin" > "$artifact"
python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1]))["summary"], indent=2))' "$artifact"
echo "artifact: $(pwd)/$artifact"
