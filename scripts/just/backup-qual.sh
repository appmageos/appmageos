#!/usr/bin/env bash
# TASK-886: end-to-end backup qualification on a dev instance, the way a person does it: the
# signed-in account's own session drives Settings' RPCs (os-cfg rpc call StorageRpc.* --uid), and
# the administrator dialog the scan opens is answered by `just instance auth-prompt` (dev images,
# owner exception 2026-12-09). Root gets no shortcut. The S3 endpoint is a throwaway local Garage
# + nginx TLS (pinned by digest, 127.0.0.1 only, throwaway CA removed by s3-down).
#
# Usage: just backup-qual <instance> s3-up
#        just backup-qual <instance> e2e <user> [folder|home]
#        just backup-qual <instance> report | cleanup | s3-down
#
# e2e signs <user> in (just instance login; refuses if someone else is signed in unless
# BACKUP_QUAL_SWITCH=1, which logs them out), seeds ~/bk03-qual, then: account, plan, run, browse,
# restore, scan (Settings' own button + administrator dialog), release in folder mode (a new
# Restored folder; nothing in the home is overwritten), and always cleans up the folder, seed,
# staging, plan and account afterwards. Scope "folder" (default) backs up only ~/bk03-qual;
# "home" backs up the whole home with the default rules (reads the whole home).
#
# <user> must be an administrator with a stored login secret (just instance set-login-secret,
# typed by its owner), because the scan asks for that account's administrator password. On the
# a test laptop that is the person's own account (UID 1000); a throwaway administrator account works the same.
# The instance must run the code under test (backup-03 or later in its tree) and be reserved
# (just handoff reserve). Run from the checkout whose .runtime/instances.json knows the instance.
set -euo pipefail
[[ $# -ge 2 ]] || { sed -n '8,10p' "$0" | sed 's/^# //' >&2; exit 2; }
instance="$1"; step="$2"; shift 2
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/../test/backup-qual" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
put() { just write --instance "$instance" "/root/backup-qual/$1" "$here/$1" >/dev/null; }
guest() { just run --instance "$instance" -- python3 /root/backup-qual/e2e.py "$@"; }
case "$step" in
  s3-up)
    just run --instance "$instance" -- mkdir -p -m 0700 /root/backup-qual
    put s3-up.sh; put s3-down.sh; put e2e.py
    rules="$(mktemp -p "$repo/.runtime" bk03-rules.XXXXXX)"
    node -e 'const fs=require("fs");const s=fs.readFileSync(process.argv[1],"utf8");const m=s.match(/defaultHomeIgnoreRules=\[([\s\S]*?)\];/);process.stdout.write(JSON.stringify([...m[1].matchAll(/"([^"]+)"/g)].map(x=>x[1])))' \
      "$repo/subsystems/web-runtime/apps/settings/src/client/components/panels/StorageDataUi.js" > "$rules"
    just write --instance "$instance" /root/backup-qual/rules.json "$rules" >/dev/null; rm -f "$rules"
    just run --instance "$instance" -- bash /root/backup-qual/s3-up.sh ;;
  e2e)
    user="${1:?Usage: just backup-qual <instance> e2e <user> [folder|home]}"; scope="${2:-folder}"
    [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$scope" =~ ^(folder|home)$ ]] || { echo "bad user or scope" >&2; exit 2; }
    put e2e.py
    just instance login --instance "$instance" --user "$user" ${BACKUP_QUAL_SWITCH:+--switch}
    status=0
    run_steps() {
      guest prep "$user" "$scope" || return 1
      for s in account plan run browse restore; do guest "$s" || return 1; done
      guest scan-ui || return 1
      # Settings asks for the administrator password; answer the real dialog. Exit 3 = nothing was
      # pending (Settings already held an elevation from earlier), which is fine.
      local rc=0; just instance auth-prompt --instance "$instance" --user "$user" --expect security.manage --wait 60 || rc=$?
      [[ $rc -eq 0 || $rc -eq 3 ]] || return 1
      guest scan-wait || return 1
      guest release || return 1
    }
    run_steps || status=1
    echo "== steps"; guest report || true
    echo "== cleanup"; guest cleanup || status=1
    exit "$status" ;;
  report) guest report ;;
  cleanup) guest cleanup ;;
  s3-down)
    just run --instance "$instance" -- bash /root/backup-qual/s3-down.sh
    just run --instance "$instance" -- rm -rf /root/backup-qual ;;
  *) echo "Unknown step: $step" >&2; exit 2 ;;
esac
