#!/usr/bin/env bash
set -euo pipefail
if [[ $# -lt 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-terminal-live <instance> <uid> [human-paste|restore|tabs]'
  echo 'human-paste needs two real Allow clicks (paste, then copy of the synthetic selection); it never sends Enter and saves/restores the clipboard by hash.'
  echo 'restore restarts the user session server: it refuses unless the user has no Terminal window and no PTY, then proves tab restore (order, selected tab, restoreKeys, profile per tab) and profile-bound tabs.'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has a Terminal open. Owns one fresh Terminal window and closes every PTY it caused; sends one benign arithmetic echo to a session it created; restores the Terminal settings exactly.'
  exit 2
fi
instance="$1"; uid="$2"; mode="${3:-}"
if [[ -n "$mode" && "$mode" != "human-paste" && "$mode" != "restore" && "$mode" != "tabs" ]]; then echo "Unsupported argument '$mode': the options are human-paste, restore and tabs" >&2; exit 2; fi
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/real-hands.mjs scripts/test/real-hands.mjs
just write --instance "$instance" /tmp/appmage-terminal-live.mjs scripts/test/terminal-live-contract.mjs
if [[ "$mode" == "tabs" ]]; then
  # retained artifact: the exact result line, written once after the script's own cleanup, with its sha256
  artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
  artifact="$artifact_dir/terminal-tabs-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
  just run --instance "$instance" -- bun /tmp/appmage-terminal-live.mjs "$uid" tabs 2>&1 | grep -E '^\{"passed"' | tail -1 > "$artifact" || true
  [[ -s "$artifact" ]] || { echo "no result record was emitted" >&2; exit 1; }
  python3 - "$artifact" <<'PY'
import json, sys
record = json.load(open(sys.argv[1]))
print(json.dumps({"passed": record.get("passed"), "failure": record.get("failure"), "cleanupProblems": record.get("cleanupProblems"), "exactTargets": record.get("exactTargets"),
                  "tabs": next((item for item in record.get("outcomes", []) if item.get("id") == "tabs.bindings"), None)}, indent=1))
PY
  echo "artifact: $(pwd)/$artifact"; sha256sum "$artifact"
  grep -q '^{"passed":true' "$artifact"
  exit $?
fi
just run --instance "$instance" -- bun /tmp/appmage-terminal-live.mjs "$uid" $mode
