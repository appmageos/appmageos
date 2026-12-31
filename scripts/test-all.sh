#!/usr/bin/env bash
# The one test entry point CI runs (.github/workflows/check.yml) and anyone can run before a pull
# request: documentation, the agent catalogue, the private-names list, and every app's own suite.
# Needs Node.js 22+ and Bun (./scripts/bootstrap.sh installs both), ffmpeg for Studio's suite, and
# python3-dbus and python3-gi for Root1's, and qemu-utils, ovmf and swtpm for the disks of test computers; no VM, image or container. A suite that cannot run here is
# named in the summary, never hidden.
# Installs the locked JavaScript dependencies it needs when they are missing.
#
#   just test-all
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

step() { printf '\n==> %s\n' "$*"; }
# Every test program gets a home folder of its own, never the person's (scripts/lib/test-home.mjs).
# A red step doesn't keep the ones after it from running; the end names them all.
failed=()
red() { failed+=("$*"); printf '\nRED: %s\n' "$*" >&2; }
own_home() { node scripts/with-test-home.mjs "$@" || red "$*"; }
command -v node >/dev/null && command -v bun >/dev/null || { echo "test-all needs node and bun: run ./scripts/bootstrap.sh" >&2; exit 1; }
(( $(node -p 'process.versions.node.split(".")[0]') >= 22 )) || { echo "test-all needs Node.js 22+ (found $(node --version))" >&2; exit 1; }

step "JavaScript dependencies (bun.lock)"
for app in system-ui-server user-session-server whatsapp-bridge; do
    dir="subsystems/web-runtime/apps/$app"
    [[ -d "$dir/node_modules" ]] || bun install --cwd "$dir" --frozen-lockfile
done
# The desktop's own libraries: a test of system-ui-server loads every component of every app.
desktop=subsystems/web-runtime/apps/desktop-shell
[[ -d "$desktop/node_modules/three" ]] || npm ci --prefix "$desktop" --ignore-scripts --no-audit --no-fund

step "Rules for the source tree (the same list as the build and just sync)"
scripts/check-source-rules.sh || red "scripts/check-source-rules.sh"

step "Documentation"
own_home node --test scripts/test/documentation-metadata.test.mjs
own_home node --test scripts/test/assistant-app-requests.test.mjs
node scripts/check-docs.mjs || red "node scripts/check-docs.mjs"
own_home node --test scripts/test/check-sync-deletes.test.mjs
own_home node --test scripts/test/make-cloud-image.test.mjs
own_home node --test scripts/test/check-close-guard.test.mjs
own_home node --test scripts/test/check-model-rights.test.mjs
own_home node --test scripts/test/new-commands.test.mjs
own_home node --test scripts/test/check-client-controls.test.mjs
own_home node --test scripts/test/check-security-denylist.test.mjs
own_home node --test scripts/test/check-compositor-listeners.test.mjs
own_home bash scripts/test/update-metadata.test.sh
own_home bash scripts/test/vm-disks.test.sh
own_home node --test scripts/test/check-model-sources.test.mjs
own_home node --test scripts/test/check-unhandled-failures.test.mjs
own_home python3 -m unittest scripts/test/test_check_oom_policy.py
own_home python3 -m unittest scripts/test/test_generate_etc_factory.py
own_home python3 scripts/test/sync-target.test.py
own_home python3 scripts/test/sync-session-agent-version.test.py

step "Root1 (tests/root1)"
# These tests import dbus-python and PyGObject but use no bus and no root.
if python3 -c 'import dbus, gi' 2>/dev/null; then
    own_home python3 -m unittest discover -s tests/root1 -p 'test_*.py'
elif [[ -n "${CI:-}" ]]; then
    echo "test-all needs python3-dbus and python3-gi for tests/root1" >&2; exit 1
else
    root1_skipped=1
fi

step "Storage accounts"
own_home python3 -m unittest discover -s tests/storage

step "Startup and disk protection"
own_home python3 -m unittest tests.test_initrd_phase_order tests.test_disk_protection tests.test_system_hardening tests.test_game_controller_rules tests.test_android_box_config tests.test_wayland_client_policy tests.test_update_boot_result_units tests.test_installer_storage_layout tests.test_smart_cards tests.test_machines_owner tests.test_names_at_startup
own_home python3 scripts/test/staged-image-tree.test.py
own_home node --test tests/polkit-rules.test.mjs tests/polkit-local-timezone.test.mjs

step "System origin, addresses and file routes"
own_home node --test scripts/test/check-child-environment.test.mjs
own_home node --test scripts/test/check-child-input.test.mjs
own_home node --test scripts/test/check-shell-commands.test.mjs
own_home node --test scripts/test/check-undeclared-names.test.mjs
own_home node --test scripts/test/check-shell-bridge.test.mjs
own_home node --test scripts/test/desktop-entries.test.mjs

step "Rust programs can open secure addresses"
own_home python3 -m unittest scripts/test/test_check_rust_tls.py

step "The screen of a remote session"
own_home python3 subsystems/web-runtime/remote-sessiond/test_media_worker_turn.py

step "Virtual machines have their parts in the image"
own_home python3 -m unittest scripts/test/test_check_machine_parts.py

step "Licence notices of the libraries built into the speech programs"
own_home python3 -m unittest scripts/test/test_check_static_library_notices.py scripts/test/test_fetch_sherpa_onnx.py

step "The repository's own scripts and system programs"
# Every test file in tests/ and scripts/ that no step above names; the ones that can't run here are listed with a reason.
# Some of them load an app's modules, and a fresh clone has no links from the apps to the platform packages yet.
node scripts/install-app-package-links.mjs subsystems/web-runtime
node scripts/run-loose-tests.mjs || red "node scripts/run-loose-tests.mjs"

step "App suites"
# A CI job runs inside the runner's own systemd unit (INVOCATION_ID is set) without a user bus; Studio
# would take that for a session and start its encodes as transient user units.
unset INVOCATION_ID
node scripts/transpile-rpcs.mjs
# The two servers have no app.json, so test-app-packages.mjs doesn't know them.
for server in subsystems/web-runtime/apps/user-session-server subsystems/web-runtime/apps/system-ui-server; do
    npm --prefix "$server" test || failed+=("$server")
done
skip=()
# Terminal's suite drives the native PTY helper, built in the builder container (just pty-helper build).
pty_skipped=
[[ -x subsystems/web-runtime/pty-helper/target/release/appmage-pty-helper ]] || { skip+=(--skip org.appmage.Terminal); pty_skipped=1; }
# Studio's suite renders and probes media with ffmpeg.
command -v ffmpeg >/dev/null || skip+=(--skip org.appmage.Studio)
node scripts/test-app-packages.mjs --allow-network "${skip[@]}" || failed+=("application packages (named above)")
[[ -z "$pty_skipped" ]] || printf '\nSKIPPED: Terminal and the closing of terminals need the PTY helper (just pty-helper build).\n'
[[ -z "${root1_skipped:-}" ]] || printf '\nSKIPPED: tests/root1 needs python3-dbus and python3-gi.\n'
(( ${#failed[@]} == 0 )) || { printf '\nFAILED: %s\n' "${failed[@]}" >&2; exit 1; }
