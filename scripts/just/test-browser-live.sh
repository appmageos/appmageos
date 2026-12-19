#!/usr/bin/env bash
set -euo pipefail
if [[ $# -ne 2 || "$1" == "--help" ]]; then
  echo 'Usage: just test-browser-live <instance> <uid>'
  echo 'Requires an exclusive test reservation; operates only on isolated temporary test data.'
  exit 2
fi
instance="$1"; uid="$2"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$instance" /tmp/appmage-browser-live.mjs scripts/test/browser-live-contract.mjs
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/browser-package-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$instance" -- bun /tmp/appmage-browser-live.mjs "$uid" | tee "$artifact"
echo "artifact: $(pwd)/$artifact"
sha256sum "$artifact"
