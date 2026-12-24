#!/usr/bin/env bash
# The one test entry point CI runs (.github/workflows/check.yml) and anyone can run before a pull
# request: documentation, the agent catalogue, the private-names list, and every app's own suite.
# Needs Node.js 22+ and Bun (./scripts/bootstrap.sh installs both), ffmpeg for Studio's suite, and
# python3-dbus and python3-gi for Root1's; no VM, image or container. A suite that cannot run here is
# named in the summary, never hidden.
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
python3 scripts/check-root1-authorization.py
python3 scripts/check-root-downloads.py
python3 scripts/check-account-groups.py
python3 scripts/check-network-listeners.py
node scripts/check-security-denylist.mjs
node --test scripts/test/check-security-denylist.test.mjs
bash scripts/test/update-metadata.test.sh
node scripts/check-availability-single-source.mjs
node scripts/check-sandbox-reach.mjs
node scripts/check-protected-places.mjs
node scripts/check-server-fetches.mjs
node scripts/check-client-html-sinks.mjs
node scripts/check-page-policy.mjs
node scripts/check-text-field-keys.mjs
node scripts/check-desktop-entries.mjs

step "Root1 (tests/root1)"
# These tests import dbus-python and PyGObject but use no bus and no root.
if python3 -c 'import dbus, gi' 2>/dev/null; then
    python3 -m unittest discover -s tests/root1 -p 'test_*.py'
elif [[ -n "${CI:-}" ]]; then
    echo "test-all needs python3-dbus and python3-gi for tests/root1" >&2; exit 1
else
    root1_skipped=1
fi

step "Startup and disk protection"
python3 -m unittest tests.test_initrd_phase_order tests.test_disk_protection tests.test_system_hardening tests.test_android_box_config tests.test_wayland_client_policy tests.test_update_boot_result_units
python3 scripts/test/staged-image-tree.test.py
node --test tests/polkit-rules.test.mjs tests/polkit-local-timezone.test.mjs

step "System origin, addresses and file routes"
node scripts/check-child-environment.mjs
node scripts/check-shell-commands.mjs
node scripts/check-shell-bridge.mjs
node scripts/check-screen-lock.mjs
node --test scripts/test/check-child-environment.test.mjs
node --test scripts/test/check-shell-commands.test.mjs
node --test scripts/test/check-shell-bridge.test.mjs

step "Rust programs can open secure addresses"
python3 scripts/check-rust-tls.py
python3 -m unittest scripts/test/test_check_rust_tls.py

step "Licence notices of the libraries built into the speech programs"
python3 scripts/check-static-library-notices.py
python3 -m unittest scripts/test/test_check_static_library_notices.py scripts/test/test_fetch_sherpa_onnx.py

step "Agent capability catalogue is current"
node scripts/generate-agent-catalogue.mjs --check

step "Private names"
node scripts/check-rust-modules-once.mjs
node scripts/check-private-names.mjs

step "The repository's own scripts and system programs"
# Every test file in tests/ and scripts/ that no step above names; the ones that can't run here are listed with a reason.
node scripts/run-loose-tests.mjs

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
[[ -z "${root1_skipped:-}" ]] || printf '\nSKIPPED: tests/root1 needs python3-dbus and python3-gi.\n'
