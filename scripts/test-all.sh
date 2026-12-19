#!/usr/bin/env bash
# The one test entry point CI runs (.github/workflows/check.yml) and anyone can run before a pull
# request: documentation, the agent catalogue, the private-names list, and every app's own suite.
# Needs Node.js 22+ and Bun (./scripts/bootstrap.sh installs both), and ffmpeg for Studio's suite;
# no VM, image or container. A suite that cannot run here is named in the summary, never hidden.
# Installs the locked JavaScript dependencies it needs when they are missing.
#
#   just test-all
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

step() { printf '\n==> %s\n' "$*"; }
command -v node >/dev/null && command -v bun >/dev/null || { echo "test-all needs node and bun: run ./scripts/bootstrap.sh" >&2; exit 1; }
(( $(node -p 'process.versions.node.split(".")[0]') >= 22 )) || { echo "test-all needs Node.js 22+ (found $(node --version))" >&2; exit 1; }

step "JavaScript dependencies (bun.lock)"
for app in system-ui-server user-session-server; do
    dir="subsystems/web-runtime/apps/$app"
    [[ -d "$dir/node_modules" ]] || bun install --cwd "$dir" --frozen-lockfile
done

step "Documentation"
node --test scripts/test/documentation-metadata.test.mjs
node scripts/check-docs.mjs
node scripts/check-agent-runtime-docs.mjs
node scripts/check-cli-single-definition.mjs
node scripts/check-availability-single-source.mjs

step "Agent capability catalogue is current"
node scripts/generate-agent-catalogue.mjs --check

step "Private names"
node scripts/check-private-names.mjs

step "App suites"
# A CI job runs inside the runner's own systemd unit (INVOCATION_ID is set) without a user bus; Studio
# would take that for a session and start its encodes as transient user units.
unset INVOCATION_ID
node scripts/transpile-rpcs.mjs
skip=()
# Terminal's suite drives the native PTY helper, built in the builder container (just pty-helper build).
[[ -x subsystems/web-runtime/pty-helper/target/release/appmage-pty-helper ]] || skip+=(--skip org.appmage.Terminal)
# Studio's suite renders and probes media with ffmpeg.
command -v ffmpeg >/dev/null || skip+=(--skip org.appmage.Studio)
node scripts/test-app-packages.mjs --allow-network "${skip[@]}"
