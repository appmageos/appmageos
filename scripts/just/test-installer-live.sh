#!/usr/bin/env bash
set -euo pipefail
[[ $# -eq 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Usage: just test-installer-live <instance> <uid>' >&2; exit 2; }
instance="$1"; uid="$2"
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/owned-app-fixture.mjs scripts/test/owned-app-fixture.mjs
just write --instance "$instance" /tmp/appmage-installer-package-live.mjs scripts/test/installer-package-live.mjs
artifact_dir=".runtime/test-artifacts"; mkdir -p "$artifact_dir"
artifact="$artifact_dir/installer-package-$instance-$(date -u +%Y%m%dT%H%M%SZ).json"
just run --instance "$instance" -- bun /tmp/appmage-installer-package-live.mjs "$uid" | tee "$artifact"
echo "artifact: $(pwd)/$artifact"
sha256sum "$artifact"
