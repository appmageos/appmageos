#!/usr/bin/env bash
set -euo pipefail

readonly ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"
node scripts/with-test-home.mjs python3 -m unittest discover -s tests/root1 -p 'test_*.py'
node scripts/with-test-home.mjs node --test \
  subsystems/web-runtime/apps/system-ui-server/tests/subsystem-service.test.js \
  subsystems/web-runtime/apps/system-ui-server/tests/privileged-boundary.test.js \
  subsystems/web-runtime/apps/system-ui-server/tests/storage-elevation-boundary.test.js \
  subsystems/web-runtime/apps/system-ui-server/tests/root-interactions.test.js \
  subsystems/web-runtime/apps/system-ui-server/tests/os-cfg-rpc-context.test.js \
  subsystems/web-runtime/apps/system-ui-server/tests/backend-rpc-registration.test.js \
  subsystems/web-runtime/apps/system-ui-server/tests/platform-capability-service.test.js
