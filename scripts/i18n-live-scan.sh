#!/usr/bin/env bash
set -euo pipefail
# just i18n-live-scan <instance> <surface> [uid]    scan one live surface
# just i18n-live-scan <instance> --all-apps [uid]   open every first-party app, one at a time,
#                                                   in the en-XA pseudo-locale; scan; close it
# Lists text a live first-party surface shows without translating it, and the
# keys t() was asked for that no dictionary has. Dev tooling: runs through the
# generic `os-cfg ui eval`; the OS gains no translation CLI.
# Workflow: project/workflows/translation-management.md
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EVAL_DIR="$ROOT_DIR/tests/ui/eval"
instance="${1:?usage: just i18n-live-scan <instance> <surface|--all-apps> [uid]}"
target="${2:?usage: just i18n-live-scan <instance> <surface|--all-apps> [uid]}"
uid="${3:-}"

run()   { "$ROOT_DIR/scripts/just/run.sh" "--instance $instance -- $*"; }
put()   { "$ROOT_DIR/scripts/just/write.sh" "--instance $instance $1 $2" >/dev/null; }
json()  { python3 -c 'import json,sys;t=sys.stdin.read();i=min([x for x in (t.find("{"),t.find("[")) if x>=0] or [0]);print(json.dumps(json.loads(t[i:])))'; }
evalf() { put "/tmp/i18n-eval.js" "$2"; run "os-cfg ui eval /tmp/i18n-eval.js --surface $1 --uid $uid"; }
surfaces() { run "os-cfg ui surfaces --uid $uid" | python3 -c 'import json,sys;t=sys.stdin.read();d=json.loads(t[t.index("["):]);print("\n".join(sorted({s["surface"] for s in d if s.get("surface")})))'; }

if [[ -z "$uid" ]]; then
  # The active graphical session's user (UIDs differ between VM and hardware).
  uid="$(run "loginctl list-sessions --no-legend" | awk '$3 != "greeter" && $2 ~ /^[0-9]+$/ && $2 != 0 {print $2; exit}')"
  [[ -n "$uid" ]] || { echo "No logged-in user session on $instance; pass the uid explicitly." >&2; exit 1; }
fi

if [[ "$target" != "--all-apps" ]]; then
  evalf "$target" "$EVAL_DIR/i18n-pseudo-scan.js"
  exit
fi

apps="$(node -e '
import(process.argv[1]).then(m => { const v = Object.values(m).find(x => x && typeof x === "object");
  const list = Array.isArray(v) ? v : Object.values(v);
  // Not separate windows: the shell itself, the elevated installer, and the Open With chooser.
  console.log(list.map(a => a.id).filter(id => id && !/DesktopShell|Installer|OpenWith/.test(id)).join(" ")); })' \
  "$ROOT_DIR/subsystems/web-runtime/apps/system-ui-server/src/client/core/application-packages.generated.js")"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
evalf desktop "$EVAL_DIR/i18n-pseudo-on.js" >/dev/null
trap 'evalf desktop "$EVAL_DIR/i18n-pseudo-off.js" >/dev/null || true; rm -rf "$tmp"' EXIT
for id in $apps; do
  before="$(surfaces)"
  printf 'return await app.rpcClient.call("DesktopAppRegistryRpc.launchApp", { id: %s });\n' "\"$id\"" > "$tmp/launch.js"
  evalf desktop "$tmp/launch.js" >/dev/null 2>&1 || { echo "{\"app\":\"$id\",\"error\":\"launch failed\"}"; continue; }
  new=""
  for _ in 1 2 3 4 5 6 7 8; do sleep 2; new="$(comm -13 <(echo "$before") <(surfaces) | head -1)"; [[ -n "$new" ]] && break; done
  if [[ -z "$new" ]]; then echo "{\"app\":\"$id\",\"error\":\"no new surface (already open, or not a web window)\"}"; continue; fi
  sleep 4 # first data load
  result="$(evalf "$new" "$EVAL_DIR/i18n-pseudo-scan.js" 2>/dev/null | json || echo '{"error":"scan failed"}')"
  python3 -c 'import json,sys;r=json.loads(sys.argv[3]);r=r.get("result",r);r=r.get("value",r) if isinstance(r,dict) and "value" in r else r;print(json.dumps({"app":sys.argv[1],"surface":sys.argv[2],**(r if isinstance(r,dict) else {"raw":r})},ensure_ascii=False))' "$id" "$new" "$result"
  # Close it again: every open window costs guest memory.
  cat > "$tmp/close.js" <<EOF
const windows = await app.rpcClient.call("DesktopWindowRpc.listWindows");
const mine = (windows || []).filter(w => JSON.stringify(w).includes("$id"));
for (const w of mine) await app.rpcClient.call("DesktopWindowRpc.performAction", { id: w.compositorId || w.id, action: "close" });
return mine.length;
EOF
  evalf desktop "$tmp/close.js" >/dev/null 2>&1 || true
  sleep 2
done
