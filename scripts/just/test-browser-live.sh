#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-browser-live <instance> <uid>'
  echo 'Needs the instance for itself while it runs; works in a Browser profile of its own.'
  exit 2
fi
instance="$1"; uid="$2"
[[ "$uid" =~ ^[0-9]+$ ]] || { echo "The UID must be a number" >&2; exit 2; }
folder="/tmp/appmage-browser-live-$(tr -d - < /proc/sys/kernel/random/uuid)"
just run --instance "$instance" -- "mkdir -m 700 $folder $folder/pictures" >&2
finish() {
  local picture
  while read -r picture; do
    [[ "$picture" =~ ^[A-Za-z0-9.-]+\.png$ ]] || continue
    mkdir -p -m 700 .runtime/app-live/pictures
    just pull --instance "$instance" "$folder/pictures/$picture" .runtime/app-live/pictures >&2 </dev/null || true
  done < <(just run --instance "$instance" -- "ls $folder/pictures" 2>/dev/null </dev/null || true)
  just run --instance "$instance" -- "rm -rf $folder" >&2
}
trap finish EXIT
for file in appmage-live-lib.mjs live-app.mjs real-hands.mjs browser-live-contract.mjs; do
  just write --instance "$instance" "$folder/$file" "scripts/test/$file" >&2
done
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/browser-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$instance" -- "APPMAGE_LIVE_PICTURES=$folder/pictures bun $folder/browser-live-contract.mjs $uid" | tee "$artifact"
echo "artifact: $(pwd)/$artifact"
sha256sum "$artifact"
