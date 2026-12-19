#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-settings-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  exit 2
fi
instance="$1"; uid="$2"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$instance" /tmp/appmage-settings-live.mjs scripts/test/settings-live-contract.mjs
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/settings-package-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$instance" -- bun /tmp/appmage-settings-live.mjs "$uid" | tee "$artifact"
echo "artifact: $(pwd)/$artifact"
sha256sum "$artifact"
