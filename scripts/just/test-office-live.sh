#!/usr/bin/env bash
# Every job of Office on an instance. The script runs as root there: its files go into a new folder only root can enter.
set -euo pipefail
[[ $# -ge 2 && $# -le 3 && "$2" =~ ^[0-9]+$ && "${3:-human}" == human ]] || { echo 'Usage: just test-office-live <instance> <uid> [human]' >&2; exit 2; }
instance="$1"; uid="$2"; mode="${3:-}"; folder=""
finish() {
  local status=$?
  trap - EXIT
  if [[ -n "$folder" ]] && ! just run --instance "$instance" -- "rm -rf $folder" >&2; then
    echo "Not removed on $instance: $folder" >&2
    [[ "$status" -ne 0 ]] || status=1
  fi
  exit "$status"
}
trap finish EXIT
made="$(just run --instance "$instance" -- 'mktemp -d /tmp/appmage-live-XXXXXXXXXX' | tail -n 1)"
[[ "$made" =~ ^/tmp/appmage-live-[A-Za-z0-9]{10}$ ]] || { echo "No folder of its own on $instance" >&2; exit 1; }
folder="$made"
for name in appmage-live-lib owned-app-fixture small-pdf real-hands office-live-contract; do just write --instance "$instance" "$folder/$name.mjs" "scripts/test/$name.mjs" >&2; done
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/office-live-$instance${mode:+-$mode}-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$instance" -- "bun $folder/office-live-contract.mjs $uid $mode" | tee "$artifact"
echo "artifact: $(pwd)/$artifact"
sha256sum "$artifact"
