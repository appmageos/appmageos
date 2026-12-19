#!/usr/bin/env bash
set -euo pipefail
runner=scripts/just/test-webkit-parity.sh
export APPMAGE_WEBKIT_TEST_INSTANCES=laptop
test -f "$runner"
for args in "laptop 1000 /tmp/other 0 20" "laptop 0 /tmp/laptop-parity.12345678 0 20" "laptop 1000 /tmp/laptop-parity.12345678 0 21"; do
  status=0
  bash "$runner" $args 2>/dev/null || status=$?
  [[ $status == 2 ]]
done
grep -Fq 'WEBKIT_PARITY_DETACHED' "$runner"
grep -Fq 'systemd-run' "$runner"
grep -Fq 'webkit-parity-live.mjs' "$runner"
guard=$(sed '/^just handoff instance/,$d' "$runner")
WEBKIT_PARITY_DETACHED=1 bash -c "$guard" test laptop 1000 /tmp/laptop-parity.12345678 cleanup 0
if WEBKIT_PARITY_DETACHED=1 bash -c "$guard" test laptop 1000 /tmp/laptop-parity.12345678 gpu 0; then exit 1; fi
