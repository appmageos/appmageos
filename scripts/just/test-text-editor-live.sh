#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-text-editor-live <instance> <uid> [full|rich-audit|rich-guard|word-wrap|controls|bindings|human-save-as|managed-save-as]'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has a Text Editor open. Owns one fresh editor window and synthetic files in a uniquely named folder it removes; restores the editor saved-tabs storage exactly.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-full}"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-text-editor-live.mjs scripts/test/text-editor-live-contract.mjs
if [[ "$mode" == "bindings" ]]; then
  # retained artifact: the exact result line of the run, written once after the script's own cleanup, with its sha256
  artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
  artifact="$artifact_dir/text-editor-$mode-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
  just run --instance "$instance" -- bun /tmp/appmage-text-editor-live.mjs "$uid" "$mode" 2>&1 | grep -E '^\{"passed"' | tail -1 > "$artifact" || true
  [[ -s "$artifact" ]] || { echo "no result record was emitted" >&2; exit 1; }
  python3 - "$artifact" <<'PY'
import json, sys
record = json.load(open(sys.argv[1]))
summary = {key: record.get(key) for key in ("passed", "failure", "mode")}
summary["exactTarget"] = record.get("exactTarget")
summary["cleanup"] = [(step["step"], step["ok"]) for step in record.get("cleanup", {}).get("steps", [])]
summary["bindings"] = next((item for item in record.get("outcomes", []) if item.get("id") == "bindings.b4"), None)
print(json.dumps(summary, indent=1))
PY
  echo "artifact: $(pwd)/$artifact"; sha256sum "$artifact"
  grep -q '^{"passed":true' "$artifact"
  exit $?
fi
just run --instance "$instance" -- bun /tmp/appmage-text-editor-live.mjs "$uid" "$mode"
