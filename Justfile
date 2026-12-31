# Arguments never reach the host shell as text. `just` splices {{param}} into a
# recipe line verbatim, so a quote, `;`, `|`, `&&`, `$( )` or a backtick in an
# argument would run on THIS machine (2026-12-08: it powered off the dev laptop,
# see `run` below). Every parameter is therefore passed as a positional
# argument: write "$@" / "$1" / "$2" in recipe lines (and in shebang scripts),
# never {{param}}, quoted or not. Use {{quote(x)}} only where a script takes ONE
# joined string (run/logs/write/pull/instance-output). Enforced by
# scripts/test/justfile-args-safety.test.mjs (`just check-justfile`).
set positional-arguments

# Recipes for AppMage's own release keys, servers, project tracker and agent coordination live in
# Justfile.internal, which only the private development repository has.
import? 'Justfile.internal'

# The default command simply lists all available tasks
default:
    @just --list

# Idempotently sets up the local development machine
setup-dev:
    @echo "Setting up Dev Environment..."
    @./scripts/bootstrap.sh

# Fixes the Arch Linux pacman keyring on the host (required for mkosi bootstrapping)
fix-keyring:
    @./scripts/fix-arch-keyring.sh

# Checks OS compatibility and prerequisites on the host
check-os:
    @echo "Checking OS state..."
    @./scripts/check-os.sh

# Validate the narrow gateway/session runtime and native transport
test-os-core:
    @cd subsystems/web-runtime/apps/user-session-server && bun run check && bun run test

# File calls work only on the places they were allowed to use. Nothing is skipped: on a machine whose tools cannot confine a
# program, the tests run in the pinned builder image. Part of every release (project/workflows/release.md).
test-file-boundary *args:
    @bash scripts/just/test-file-boundary.sh "$@"

# Whole bun suite of one app (default system-ui-server), failing a run that ends without bun's
# "Ran N tests across M files" line or with fewer files than it collected (scripts/run-bun-suite.mjs).
test-bun-suite dir="subsystems/web-runtime/apps/system-ui-server" *flags:
    @APPMAGE_REQUIRE_PTY_HELPER=1 node scripts/run-bun-suite.mjs "$@"

# Lock Root1's public D-Bus contract while its internal implementation evolves.
test-root1:
    @./scripts/test/test-root1.sh

# Release signing (release-engineering.md §7): the signing library with
# throwaway keys (and, in the private repository, the key-ceremony round trip).
test-release-signing:
    @./scripts/test/release-signing.test.sh
    @[ ! -f scripts/test/release-keys.test.sh ] || ./scripts/test/release-keys.test.sh

# Box desktop bridge on two isolated D-Bus daemons.
test-box-session:
    @node scripts/with-test-home.mjs /usr/bin/python3 -B tests/test_box_session.py

# The development container: all tools and Podman, without root and without a package manager (AppMageOS itself).
# On a computer without just: scripts/dev-container.sh. create | enter | run <command> | status | stop | remove.
dev-container *args:
    @bash ./scripts/dev-container.sh "$@"

# Storage service checks on disposable local fixtures.
test-storage:
    @node scripts/with-test-home.mjs python3 -B -m unittest discover -s tests/storage

# TASK-107 cache tier: boot write policy (persistent No_COW cache, 0.2 migration, slow-device
# caps), per-account cache budget/LUKS placement, installer No_COW subvolume. Also run by
# check-portable-write-policy.sh in the build.
test-cache-policy:
    @node scripts/with-test-home.mjs python3 -B -m unittest tests.test_storage_write_policy tests.test_cache_policy tests.test_installer_storage_layout

# Desktop shell (Rust) tests in the pinned native builder; the image build runs them too.
test-shell *args:
    @bash ./scripts/just/test-shell.sh {{quote(args)}}

# Streaming daemon regression tests in the pinned native builder (no OS rebuild).
test-streaming *args:
    @bash ./scripts/just/test-streaming.sh {{quote(args)}}

# Installer OS-detection/reinstall/NVRAM-entry-cleanup logic (pure unit tests, no VM/hardware needed).
test-installer:
    @./scripts/ensure-shell-builder.sh
    @docker run --rm -v {{quote(justfile_directory() + ":/workspace")}} -w /workspace appmage-shell-builder python3 -m unittest tests.test_installer_os_detection tests.test_installer_coexist tests.test_efi_boot_reconcile -v

# Full end-to-end installer tests (real VM, real disk writes, real cold boot
# via scripts/cold-boot-vm.sh). target = erase | coexist | coexist-shrink |
# reinstall | portable | usb-eject | encryption | all. kind = dev (fast,
# iterate here) | release (final gate -- erofs-ro eject + verity boot). Needs a
# built image of that kind. --instance <name> runs on a disposable remote KVM
# VM (`just instance remote-vm`, e.g. kvmtest) instead of local QEMU.
#   just test-installer-e2e all
#   just test-installer-e2e coexist release
#   just test-installer-e2e erase dev --instance kvmtest
test-installer-e2e *args:
    @./scripts/just/test-installer-e2e.sh "$@"

# Whole-var disk encryption on a VM with a virtual TPM (TASK-910): silent TPM
# unlock, the recovery prompt after a cleared TPM, no unlock from the live USB,
# and an unencrypted no-TPM install. Needs a dev image with TASK-910 and swtpm.
#   just test-disk-encryption-e2e [dev|release] [--instance kvmtest]
test-disk-encryption-e2e *args:
    @./scripts/just/test-installer-e2e.sh encryption "$@"

# Regression coverage for the instance-tooling argument-parsing surface
# (the `just`/{{args}} flattening bug class found 2026-09-06). Fast, no
# VM/hardware needed. See TASK-162 for the remaining lifecycle-level scope.
test-instance-tooling:
    @./scripts/test/test-instance-tooling.sh
    @node scripts/with-test-home.mjs node --test scripts/test/justfile-args-safety.test.mjs
    @node scripts/with-test-home.mjs node --test scripts/test/instance-command-replay.test.mjs scripts/test/instance-copy-retry.test.mjs
    @node scripts/with-test-home.mjs node --test scripts/test/instance-start-detach.test.mjs
    @./scripts/test/vm-tpm.test.sh
    @./scripts/test/remote-vm.test.sh
    @node scripts/with-test-home.mjs node --test scripts/test/instance-auth-prompt.test.mjs
    @node scripts/with-test-home.mjs python3 scripts/test/instance-type-secret.test.py
    @node scripts/with-test-home.mjs python3 scripts/test/qga-synchronization.test.py

# Hostile-argument dry-run check of every parameterised recipe (see the rule at the top).
# Fail when a third-party project or client name (list in .runtime/private-names.txt, outside the repo) is in the index.
check-private-names *args:
    @node scripts/check-private-names.mjs "$@"

check-justfile:
    @node scripts/with-test-home.mjs node --test scripts/test/justfile-args-safety.test.mjs

# Refresh the signed ClamAV baseline embedded in newly built/live images.
refresh-security-signatures:
    @APPMAGE_REFRESH_SIGNATURES=1 ./scripts/fetch-clamav-signatures.sh

# Builds the hardware-capable development image by default.
build-os profile="dev":
    @echo "Building AppMageOS Base Image (Profile: $1)..."
    @./scripts/build-os.sh "$1"

# Packages the release image as the public .img.xz + checksum in dist/public/.
# Reuses the newest existing release build by default; pass rebuild=--rebuild
# to force a fresh `just build-os release` first.
build-installer-media rebuild="":
    @./scripts/build-installer-media.sh ${1:+"$1"}
    @echo "Build complete. Artifacts in dist/public/"

# Sets the version in mkosi.version
version version_str:
    @echo "$1" > mkosi.version
    @echo "Version set to $1 in mkosi.version"

# Builds and compresses a separated artifact (dev | release; vm/hardware/installed aliases retained)
dist profile:
    @./scripts/dist.sh "$1"

# Packages a raw image (release or dev) into a compressed, Incus-importable qcow2 + metadata bundle
package-incus-image target="release":
    @./scripts/package-incus-image.sh "$1"

# Imports the compressed AppMageOS development image into Incus using the OSPortal URL
import-incus-image *args:
    @./scripts/import-incus-image.sh "$@"

# Stage digest-pinned Android Box archives for local artifact serving. No publication.
mirror-android *args:
    @python3 -B scripts/mirror-waydroid-ota.py "$@"

# Export a verified Wine OCI runner for local artifact serving. --build prepares it first.
package-wine-runtime *args:
    @node scripts/package-wine-runtime.mjs "$@"

# Builds a specific subsystem extension
build-subsystem name:
    @echo "Building subsystem: $1"
    @./scripts/build-sysext.sh "$1"

# Moves this repo's Arch Linux Archive snapshot pin forward (both the OS
# image's own package set and the shell builder container, kept in sync).
# Verifies the target snapshot actually exists, records why in
# CHANGELOG.md. e.g. 'just bump-archlinux-pin 2026/09/01 "reason"'.
# Rebuild and test before committing -- this only moves the pin.
bump-archlinux-pin date reason:
    @./scripts/bump-archlinux-pin.sh {{quote(date)}} {{quote(reason)}}

# Every external build input in one place: where each is pinned, how to move
# it, and whether a cached one (the mkosi tools tree) is stale.
# Workflow: project/workflows/build-inputs-maintenance.md
#   just build-inputs                     report (add --upstream for latest versions)
#   just build-inputs check               fail if a cached input is stale
#   just build-inputs refresh-tools-tree  move the stale mkosi tools tree aside
#   just build-inputs record <out.json>   record a build's inputs (release provenance)
build-inputs *args:
    @./scripts/build-inputs.sh "$@"

# Pins one package to an exact, unmodified version from an older Arch
# Linux Archive snapshot, independent of the main pin -- for "keep this
# one package back for now", no rebuild needed. See
# mkosi.custom-packages/README.md for the patched-rebuild alternative.
# e.g. 'just pin-package-version wayfire 2026/08/15 extra'
pin-package-version name date repo="core":
    @./scripts/pin-package-version.sh "$@"

# TASK-746. Default only estimates. Building needs an explicit mode.
build-webkit *args:
    @bash scripts/just/build-webkit.sh "$@"

# Reserved instance only. Three private Browser runs with a local video fixture.
test-webkit-live instance uid variant:
    @bash scripts/just/test-webkit-live.sh "$@"

# Reserved hardware instance. One bounded batch in a pre-provisioned comparison directory.
test-webkit-parity instance uid directory start end:
    @bash scripts/just/test-webkit-parity.sh "$@"

# Start a detached run or read its status on the reserved hardware instance.
test-webkit-soak instance uid directory variant action:
    @bash scripts/test/webkit-soak.sh "$@"

# Isolated, loopback-only GTK API tests on the reserved hardware instance.
test-webkit-network-live instance uid directory variant:
    @bash scripts/test/webkit-network-live.sh "$@"

# Isolated engine versions on the reserved hardware instance, using a public test site.
test-webkit-phases instance uid directory start end url:
    @bash scripts/just/test-webkit-phases.sh "$@"

# Rebuilds a locally-overridden package from mkosi.custom-packages/<name>/
# (a config-fragment/patch on top of Arch's own package) and publishes it
# to .runtime/custom-packages/, where the next `just build-os` picks it up
# automatically. See mkosi.custom-packages/README.md.
build-custom-package name:
    @./scripts/build-custom-package.sh "$1"

# Validates subsystem manifests and mkosi image definitions without building images
check-subsystems:
    @./scripts/check-subsystems.sh

# Validates mkosi.custom-packages/ overrides are well-formed (README + an actual change)
check-custom-packages:
    @./scripts/check-custom-packages.sh

# Fails on a native library under mkosi.extra/usr/lib without licence + provenance (TASK-631).
check-mkosi-extra-libs:
    @python3 scripts/check-mkosi-extra-libs.py

# Build the wake-word TFLite C library from pinned TensorFlow source in a pinned container (TASK-631; cached by recipe hash)
tflite-c *args:
    @./scripts/build-tflite-c.sh "$@"

# Validates self-contained Plymouth branding in the root image and UKI initrd.
check-boot-branding:
    @./scripts/check-boot-branding.sh

# Read-only check that public artifact URLs answer Range with 206/Content-Range (TASK-859).
# e.g. just check-download-ranges https://downloads.appmage.online/public/AppMageOS-0.3.0-x86_64.img.xz --resume-check
check-download-ranges +args:
    @python3 -I scripts/check-download-ranges.py "$@"

# Validates remote-session assets, dependencies, and rebuild service presets.
check-remote-session:
    @./scripts/check-remote-session-build.sh

# Validates the token-efficient runtime agent router, manifest, command-category links, and source maps.
# The Assistant's pre-recorded system sentences (Deepgram Aura-2; only missing or stale clips;
# --all renders every clip again). The key is read inside the script from the AppBuilder secrets.
voice-clips *args:
    @node scripts/render-voice-clips.mjs "$@"

# TASK-648: the default AppMage sound set (mkosi.extra/usr/share/sounds/appmage), synthesised from
# the recipes in the script (CC0). --check: the manifest matches the files (no ffmpeg needed).
sounds-default *args:
    @node scripts/gen-default-sounds.mjs "$@"

# Themes spec §3.1: the small pictures bundled themes ship for pickers (<theme>/thumbs/), made
# with ffmpeg from the wallpapers; only changed pictures are redone. --check: fail when stale.
theme-thumbs *args:
    @node scripts/theme-thumbnails.mjs "$@"

check-agent-docs:
    @scripts/check-source-rules.sh

# Put every crate's target/ on the dev-data disk (symlinked) and report sizes; --check only reports.
cargo-targets *args:
    @bash ./scripts/just/cargo-targets.sh "$@"

# Native PTY helper only; no shell/image build and no instance mutation.
pty-helper action:
    @bash scripts/just/pty-helper.sh "$1"

test-scoped-source-sync:
    @bun test --isolate scripts/test/scoped-source-sync.test.mjs scripts/test/app-sync-plan.test.mjs scripts/test/app-package-manifests.test.mjs scripts/test/app-package-backends.test.mjs scripts/test/scoped-agent-contracts.test.mjs scripts/test/app-package-docs.test.mjs scripts/test/app-sync-readiness.test.mjs scripts/test/app-sync-stage.test.mjs scripts/test/app-sync-admission.test.mjs scripts/test/app-package-tools.test.mjs scripts/test/stage-app-packages.test.mjs scripts/test/perf-budget-check.test.mjs scripts/test/write-budget.test.mjs scripts/test/engine-survey.test.mjs scripts/test/desktop-latency.test.mjs

# App-owned tests/dependencies, without an image build or instance mutation.
app-deps app_id *args:
    @node scripts/app-package-tools.mjs deps "$@"

test-app app_id:
    @node scripts/app-package-tools.mjs test {{quote(app_id)}}

# Every UI package's own host suite (apps, shell, contributions), from app.json. Fresh shared/private
# RPC artifacts prevent parser/schema tests from reading stale ignored outputs.
test-apps:
    @node scripts/transpile-rpcs.mjs
    @node scripts/test-app-packages.mjs

app-compile app_id:
    @node scripts/app-package-tools.mjs compile {{quote(app_id)}}

# A home folder limit set, refused and lifted on a test machine, with two accounts of its own
test-home-limit-live *args:
    @bash scripts/just/test-home-limit-live.sh "$@"

test-notifications-live *args:
    @bash scripts/just/test-notifications-live.sh "$@"

test-notification-actions-live *args:
    @bash scripts/just/test-notification-actions-live.sh "$@"

test-desktop-monitor-live *args:
    @bash scripts/just/test-desktop-monitor-live.sh "$@"

test-desktop-agent-live *args:
    @bash scripts/just/test-desktop-agent-live.sh "$@"

test-desktop-cloud-sync-live *args:
    @bash scripts/just/test-desktop-cloud-sync-live.sh "$@"

test-desktop-tasks-live *args:
    @bash scripts/just/test-desktop-tasks-live.sh "$@"

# Shared contract + Media domain/UI regression tests; does not claim live qualification.
test-app-contracts:
    @cd subsystems/web-runtime/apps/system-ui-server && node --import ./tests/test-env.js --test tests/ui-readiness.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && bun test --isolate tests/agent-contract-entries.test.js tests/agent-installed-discovery.test.js tests/desktop-window-incarnation.test.js tests/os-cfg-command-discovery.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && bun test --isolate tests/quick-audio-contract.test.js tests/latest-command-queue.test.js tests/system-control-command.test.js tests/notification-dnd-contract.test.js tests/os-notification-update-action.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && bun test --isolate tests/background-task-backend.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && bun test --isolate tests/terminal-rpc-restore-schema.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && node --import ./tests/test-env.js --test tests/file-entry-publication.test.js
    @node scripts/with-test-home.mjs node --test scripts/test/live-result-adapter.test.mjs scripts/test/fixture-fingerprint.test.mjs scripts/test/scoped-source-sync.test.mjs scripts/test/text-editor-live-evidence.test.mjs scripts/test/owned-app-fixture.test.mjs
    @cd subsystems/web-runtime/apps/system-ui-server && node --import ./tests/test-env.js --test --test-concurrency=1 tests/application-contract.test.js tests/ui-controller.test.js tests/semantic-application-control.test.js tests/media-decoder.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && bun test --isolate tests/audio-engine-service.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && node --import ./tests/test-env.js --test tests/command-binding.test.js tests/app-shell-document-load.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && node --import ./tests/test-env.js --test tests/strict-settings-read.test.js tests/transient-surfaces.test.js
    @cd subsystems/web-runtime/apps/user-session-server && bun test --isolate tests/unit/gateway-media-routing.test.js tests/unit/gateway-app-package.test.js
    @cd subsystems/web-runtime/apps/system-ui-server && node --import ./tests/test-env.js --test tests/component-capability-extraction.test.js tests/component-capability-lifecycle.test.js
    @just test-app org.appmage.Media
    @just test-app org.appmage.DesktopShell

test-media-live *args:
    @bash scripts/just/test-media-live.sh "$@"

# Installed Phone panel/lifecycle proof; no external calls or account changes.
test-phone-live *args:
    @bash scripts/just/test-phone-live.sh "$@"

# Installed Machines tests require a reservation and approved owned fixture budget.
test-machines-live *args:
    @bash scripts/just/test-machines-live.sh "$@"
    @node scripts/check-agent-runtime-docs.mjs

test-ui-readiness-live *args:
    @bash scripts/just/test-ui-readiness-live.sh "$@"

# Exact-incarnation desktop discovery and optionally owned overlay lifecycle.
test-desktop-live *args:
    @bash scripts/just/test-desktop-live.sh "$@"

# Isolated Terminal tabs/settings, with exact live-incarnation verification.
test-terminal-live *args:
    @bash scripts/just/test-terminal-live.sh "$@"

# Owned synthetic keyring tests; human-copy requires a real Allow click.
test-wallet-live *args:
    @bash scripts/just/test-wallet-live.sh "$@"

test-text-editor-live *args:
    @bash scripts/just/test-text-editor-live.sh "$@"

test-instance-usb:
    @node scripts/with-test-home.mjs python3 scripts/test/instance-usb.test.py

test-desktop-windows-live *args:
    @bash scripts/just/test-desktop-windows-live.sh "$@"

test-desktop-window-controls-live *args:
    @bash scripts/just/test-desktop-window-controls-live.sh "$@"

test-desktop-clock-zones-live *args:
    @bash scripts/just/test-desktop-clock-zones-live.sh "$@"

test-desktop-clock-config-live *args:
    @bash scripts/just/test-desktop-clock-config-live.sh "$@"

test-desktop-shortcut-launch-live *args:
    @bash scripts/just/test-desktop-shortcut-launch-live.sh "$@"

test-desktop-system-widget-live *args:
    @bash scripts/just/test-desktop-system-widget-live.sh "$@"

test-desktop-widget-favorites-live *args:
    @bash scripts/just/test-desktop-widget-favorites-live.sh "$@"

test-desktop-icon-alignment-live *args:
    @bash scripts/just/test-desktop-icon-alignment-live.sh "$@"

test-desktop-launcher-live *args:
    @bash scripts/just/test-desktop-launcher-live.sh "$@"

test-desktop-panel-live *args:
    @bash scripts/just/test-desktop-panel-live.sh "$@"

test-ui-discovery-live *args:
    @bash scripts/just/test-ui-discovery-live.sh "$@"

test-quick-audio-live *args:
    @bash scripts/just/test-quick-audio-live.sh "$@"

test-desktop-dock-live *args:
    @bash scripts/just/test-desktop-dock-live.sh "$@"

test-desktop-dock-native-live *args:
    @bash scripts/just/test-desktop-dock-native-live.sh "$@"

test-desktop-dock-menu-live *args:
    @bash scripts/just/test-desktop-dock-menu-live.sh "$@"

test-desktop-widgets-live *args:
    @bash scripts/just/test-desktop-widgets-live.sh "$@"

test-desktop-system-icons-live *args:
    @bash scripts/just/test-desktop-system-icons-live.sh "$@"

# Owned local Calendar fixtures; no remote writes or attendee notifications.
test-calendar-live *args:
    @bash scripts/just/test-calendar-live.sh "$@"

test-files-live *args:
    @bash scripts/just/test-files-live.sh "$@"

# Owned Settings package/panel/search/remount proof; no saved setting changes.
test-settings-live *args:
    @bash scripts/just/test-settings-live.sh "$@"

# Owned private Browser loopback/contribution/remount proof; no real browsing.
test-browser-live *args:
    @bash scripts/just/test-browser-live.sh "$@"

# Empty-account Mail package/menu/composer binding proof; never sends mail.
test-mail-live *args:
    @bash scripts/just/test-mail-live.sh "$@"

test-chat-live *args:
    @bash scripts/just/test-chat-live.sh "$@"

test-agent-live *args:
    @bash scripts/just/test-agent-live.sh "$@"

# TASK-636: the Assistant voice test set through the real voice turn path (latency, tokens,
# cached share, do/delegate/end). Usage: just assistant-voice-probe <instance> <uid> [set.json] [backend,model,thinking]
# (scripts/test/assistant-text-probe-set.json runs the text profile).
assistant-voice-probe *args:
    @bash scripts/just/assistant-voice-probe.sh "$@"

# TASK-886: end-to-end backup qualification as a signed-in account (its own session; the scan's administrator dialog answered by auth-prompt) against a throwaway local S3 endpoint
# (Garage + TLS proxy pinned by digest, 127.0.0.1 only). Reserve the instance first.
# Usage: just backup-qual <instance> s3-up | e2e <user> [folder|home] | report | cleanup | s3-down
backup-qual *args:
    @bash scripts/just/backup-qual.sh "$@"

# TASK-886: delete the probe conversations earlier test runs left in an account (runs now delete
# their own). Usage: just assistant-probe-cleanup <instance> <uid> [--dry-run]
assistant-probe-cleanup *args:
    @bash scripts/just/assistant-probe-cleanup.sh "$@"

# TASK-636: the Assistant's real turns worth fixing (slow, failed steps, unused hints) from its
# turn trace, plus p50/p90 per profile. Usage: just assistant-turn-report <instance> <uid>
# [--since 2h] [--profile voice|text|background] [--slow-ms 4000] [--thread <prefix>] [--probes] [--json]
assistant-turn-report *args:
    @bash scripts/just/assistant-turn-report.sh "$@"

# TASK-640: the task corpus: real requests through the voice path, each checked against the real
# OS state (windows, apps, settings, dock, workspaces, media, admin), with false-claim detection.
# Usage: just assistant-task-corpus <instance> <uid> [corpus.json] [backend,model,thinking] [case-id-prefix]
assistant-task-corpus *args:
    @bash scripts/just/assistant-task-corpus.sh "$@"

# Per app two or three requests in ordinary words, typed to the real Assistant: right command, right
# result, the question before the change, nothing done without it; then a table and the cost.
# Usage: just assistant-app-requests <instance> <app|all> [backend,model,thinking]
assistant-app-requests *args:
    @bash scripts/just/assistant-app-requests.sh "$@"

# Measure native local voice with a synthetic microphone on an isolated test graph.
local-speech-probe *args:
    @bash scripts/just/local-speech-probe.sh "$@"

# TASK-686: echo cancellation. The lab measures how loud played sound is in each capture path
# (PipeWire + WirePlumber of the image's versions, in Docker); the audit lists live bypasses.
# --on-demand checks that playback needs no microphone and none runs unless something records.
# Usage: just voice-aec-lab [--on-demand] [<git-ref>]   |   just voice-aec-audit --instance <name> [--uid <uid>]
voice-aec-lab *args:
    @bash scripts/just/voice-aec-lab.sh "$@"

voice-aec-audit *args:
    @bash scripts/just/voice-aec-audit.sh "$@"

# TASK-640: follow a running corpus run live (one line per finished task, running totals).
# Pause a running corpus run, deploy a fix, resume and run the fixed tasks again first.
# Usage: just assistant-task-corpus-control <instance> pause|resume [@failed|id|prefix*...]|retry <...>|status
assistant-task-corpus-control *args:
    @bash scripts/just/assistant-task-corpus-control.sh "$@"

# Usage: just assistant-task-corpus-follow <instance> [seconds]
assistant-task-corpus-follow *args:
    @bash scripts/just/assistant-task-corpus-follow.sh "$@"

# Collect a VM command's output by its guest PID, e.g. a long run whose host client was stopped.
# Usage: just instance-output --instance <vm> <guest-pid>
instance-output *args:
    @QGA_ACTION=output bash scripts/just/run.sh {{quote(args)}}

# TASK-640: regenerate the agent capability catalogue from the code (--check: fail when stale or
# when an enforced entry is missing a description, risk or a way to check a change).
agent-catalogue *args:
    @node scripts/generate-agent-catalogue.mjs "$@"

test-office-live *args:
    @bash scripts/just/test-office-live.sh "$@"

test-installer-live *args:
    @bash scripts/just/test-installer-live.sh "$@"

# Exact idle overlay replacement and owned child/avatar disposal; no image build.
test-desktop-owner-lifecycle-live *args:
    @bash scripts/just/test-desktop-owner-lifecycle-live.sh "$@"

# Optional host LibreOffice fixture regeneration; never an OS install/build.
office-test-corpus:
    @python3 subsystems/web-runtime/apps/office/tests/generate-corpus.py

test-contacts-live *args:
    @bash scripts/just/test-contacts-live.sh "$@"

# Read-only by default; owned loopback content fixture requires explicit authorization.
test-appcenter-live *args:
    @bash scripts/just/test-appcenter-live.sh "$@"

test-contacts-restart-live *args:
    @bash scripts/just/test-contacts-restart-live.sh "$@"

# Isolated chooser state; no association changes or application submission.
test-open-with-live *args:
    @bash scripts/just/test-open-with-live.sh "$@"

test-calculator-live *args:
    @bash scripts/just/test-calculator-live.sh "$@"

test-print-queue-live *args:
    @bash scripts/just/test-print-queue-live.sh "$@"

test-camera-live *args:
    @bash scripts/just/test-camera-live.sh "$@"

test-screenshot-live *args:
    @bash scripts/just/test-screenshot-live.sh "$@"

test-photos-live *args:
    @bash scripts/just/test-photos-live.sh "$@"

test-draw-live *args:
    @bash scripts/just/test-draw-live.sh "$@"

test-scanner-live *args:
    @bash scripts/just/test-scanner-live.sh "$@"

test-task-manager-live *args:
    @bash scripts/just/test-task-manager-live.sh "$@"

# Derive every built-in from BUILTIN_APPS and report honest per-app operation-review gaps.
agent-app-coverage:
    @node scripts/check-agent-app-coverage.mjs

# Usage: just test-apps-live --instance <n> [--app <id>] [--changed [--since <ref>]] [--rerun] [--uid <uid>]
# --rerun leaves out what passed on the same code and image: only failed, changed and new checks run.
# Before a merge: just test-apps-live --scripts --since <branch>   (new abilities without a live script)
# Every app's live checks on one instance, as a table per app; "not run" never counts as passed.
test-apps-live *args:
    @node scripts/test-apps-live.mjs "$@"

# How complete each app is, one page per app and a total in .runtime/app-status, from the plans, live results, docs and tasks.
app-status *args:
    @node scripts/app-status.mjs "$@"

# One app's own live script, while writing it.
test-app-script *args:
    @bash scripts/just/test-app-script.sh "$@"

# One shell file that tries the sync between two or three test computers, with a portal of our own.
test-sync-trial *args:
    @bash scripts/just/test-sync-trial.sh "$@"

qualify-app *args:
    @node scripts/qualify-app.mjs "$@"

# Fill an app's tests/qualification.json with what the code knows about abilities that have no job yet;
# what only reading can judge stays open and fails the coverage check. --list shows what is open per app.
draft-app-review *args:
    @node scripts/draft-app-review.mjs "$@"

# Re-record an app's reviewed source fingerprints after reading the diffs since its last review
# (lists the stale files and diffs; --reviewed records them).
refresh-app-review *args:
    @node scripts/refresh-app-review.mjs "$@"

# Put the review parts of a large app (tests/qualification/*.json) together: <appId> [--check]
join-app-review *args:
    @node scripts/join-app-review.mjs "$@"

test-app-qualification:
    @node scripts/with-test-home.mjs node --test scripts/test/test-apps-live.test.mjs scripts/test/app-status.test.mjs scripts/test/test-app-script.test.mjs scripts/test/draft-app-review.test.mjs scripts/test/menu-command-extraction.test.mjs scripts/test/app-qualification.test.mjs scripts/test/app-qualification-plan.test.mjs scripts/test/join-app-review.test.mjs scripts/test/test-browser-fonts.test.mjs tests/agent-app-coverage.test.mjs subsystems/web-runtime/apps/system-ui-server/tests/agent-app-coverage.test.js

# Report literal client RPC calls that lack explicit generated app ownership.
# Static app-owned imports are traversed; dynamic dispatch is intentionally unknown.
agent-rpc-usage *args:
    @node scripts/check-agent-rpc-usage.mjs "$@"

# Pre-build review is source-only; installed results cannot exist until the
# release image has been created and tested.
check-agent-app-prebuild-coverage:
    @node scripts/check-agent-app-coverage.mjs --prebuild

# Bind every installed result to the actual packaged release image.
check-agent-app-release-coverage image:
    @node scripts/check-agent-app-coverage.mjs --release --image "$1"

# Validate immutable typed automation catalog manifests and artifact digests.
check-automation-catalog:
    @node scripts/check-automation-catalog.mjs

# Validate the deferred Creator inventory; its later release gate is opt-in.
check-creator-coverage:
    @node scripts/check-creator-coverage.mjs

check-creator-release-coverage:
    @node scripts/check-creator-coverage.mjs --release

# Builds the direct PipeWire capture probe and narrow Wayfire target-discovery plugin.
# --user matches every other docker invocation in this repo (see build-os.sh) --
# without it, this recipe run standalone leaves root-owned files under
# .runtime/build/remote-capture-poc/wayfire-plugin/, which then makes the next
# `just build-os` fail with permission-denied cleanup errors (confirmed live
# 2026-08-23, see TASK-169's investigation session for how this was found).
build-remote-capture-poc:
    @./scripts/run-build-remote-capture-poc.sh

# TASK-660: build the appmage-a11y Wayfire plugin (magnifier, lens, focus following, colour
# filters) and check it in a headless Wayfire: IPC answers and screenshot pixels. Pass
# `--plugin-ref <git-ref>` to check an older plugin source.
test-a11y-plugin *args:
    @./scripts/test/a11y-plugin/headless.sh "$@"

# The compositor loses its graphics context (forced in a headless Wayfire): the session must end on purpose and name the reason.
test-renderer-lost *args:
    @./scripts/test/renderer-lost/headless.sh "$@"

# A program that stops reading for a moment keeps its connection to the compositor (needs no display or GPU)
test-slow-client *args:
    @scripts/test/slow-client/headless.sh "$@"

# TASK-880: build appmage-remote and check workspace mirrors in a headless Wayfire: windows-only
# mirrors leave out the background layer surface, targets report the work area. Pass
# `--plugin-ref <git-ref>` to check an older plugin source.
test-mirror-plugin *args:
    @./scripts/test/mirror-plugin/headless.sh "$@"

# TASK-880: open the workspace overview on a live instance and time it (open -> first frame -> live pictures);
# `--moves` also times a move to the next workspace and back (switches the real workspace). Budgets: first frame
# 150 ms, a move painted within two frames.
overview-perf *args:
    @./scripts/test/overview-perf/run.sh "$@"

# appmage-remote-inputd --move-pointer (showcase pointer parking) against a headless Wayfire in the shell builder.
test-remote-input-pointer:
    @./scripts/test/remote-input-pointer/headless.sh

# A phone as the touchpad: motion, finger scroll and gestures, seen by a window in a headless Wayfire.
test-touchpad:
    @./scripts/test/touchpad/headless.sh

# After a capture that shows the pointer, the pointer leaves the screen's picture again (headless Wayfire).
test-pointer-after-capture:
    @./scripts/test/pointer-after-capture/headless.sh

# A remote desktop session with several monitors: which one is shown, rotation, unplugging.
test-remote-desktop-monitors *args:
    @./scripts/test/remote-desktop-monitors/headless.sh "$@"

# Our Wayfire plugin with several monitors: mirroring keeps the picture's shape, windows return to a monitor plugged in again.
test-monitor-plugin *args:
    @./scripts/test/monitor-plugin/headless.sh "$@"

# A program's picture inside another window (the display of a virtual machine): its place goes with the window, in a headless Wayfire.
test-window-slots *args:
    @./scripts/test/window-slots/headless.sh "$@"

# Two and more keyboard layouts in a real Wayfire: the switch key, every keyboard on the same layout, a settings change keeps it.
test-keyboard-layouts *args:
    @./scripts/test/keyboard-layouts/headless.sh "$@"

# The real shell on two headless monitors: wallpaper on each, plugging, unplugging, the lock screen.
test-multi-monitor *args:
    @./scripts/test/multi-monitor/headless.sh "$@"

# The real shell on headless monitors: `bridge` (who reaches it from a page) or `lock` (the screen lock).
test-shell-live *args:
    @./scripts/test/shell-live/headless.sh "$@"

# Build the tiny baresip call-control and agent PCM bridge against the pinned Arch package.
build-voip-module:
    @scripts/build-voip-module.sh

# The baresip module's per-mode media rules (C harness) plus a -Werror compile, in the shell builder.
test-voip-module:
    @scripts/test/voip-module/harness.sh

# A scripted SIP party on an instance's own address, for Assistant call tests without the phone
# network: `just voip-sim-party --instance X <persona>` (`--list` shows the personas).
voip-sim-party *args:
    @scripts/test/voip-sim-party.sh {{quote(args)}}

# Validates preview package removals, retained capabilities, and profile isolation.
check-package-profiles:
    @./scripts/check-package-profiles.sh
    @node scripts/with-test-home.mjs node --test scripts/test/check-assertions.test.mjs scripts/test/package-profiles.test.mjs

# Validate the existing disposable-write policy without an OS build or mutation.
check-portable-write-policy:
    @./scripts/check-portable-write-policy.sh

# Validates first-boot seeding, machine-owned preservation, vendor refresh,
# removal-ledger behavior, and the development-only manifest gate.
test-etc-materialization:
    #!/usr/bin/env bash
    set -euo pipefail
    bash scripts/ensure-shell-builder.sh
    source scripts/lib/cargo-target.sh
    cargo_target_guard "$PWD"
    cargo_target_link "$PWD" subsystems/web-runtime/etc-sync
    read -ra cargo_mount < <(cargo_target_mount_args "$PWD")
    docker run --rm -v "$PWD:/workspace" "${cargo_mount[@]}" -w /workspace appmage-shell-builder bash scripts/test-etc-materialization.sh

# Synthetic SDR conversion/range regression; no live capture or OS image build.
test-screencast-colors:
    @bash scripts/ensure-shell-builder.sh
    @node scripts/test/screencast-colors.mjs

# Checks that both image profiles use index-declared inputs and pinned external
# payloads rather than ignored files, host dependencies, or ambient endpoints.
check-build-provenance profile="release":
    @./scripts/check-build-provenance.sh "$1"

# Start Silverbullet container to view and edit documentation
docs:
    @./scripts/docs.sh

# Validate documentation metadata, publication status, and local Markdown links
# How long the published update information is still valid; fails from 30 days before its end.
check-update-channel channel="stable":
    @./scripts/check-update-channel.sh "$1"

# Whether every AI model of the catalogue can still be downloaded as listed (weekly in CI, needs the network)
check-model-sources:
    @node scripts/check-model-sources.mjs

# Every check CI runs: docs, agent catalogue, private names and each app's own suite (no VM or image).
test-all:
    @./scripts/test-all.sh

check-docs:
    @node scripts/with-test-home.mjs node --test scripts/test/documentation-metadata.test.mjs
    @node scripts/check-docs.mjs

# Validate JavaScript syntax, scope safety, and localization completeness
check-ui:
    @node scripts/i18n-tool.js --lint

# Run fast JavaScript syntax and scope safety verification
check-syntax:
    @node scripts/i18n-tool.js --check-syntax

# Flags .getService(...) call sites that aren't await/return/.then()-composed --
# ServiceRegistry.getService() is async (lazy loader); an unsafe call site
# silently receives a Promise instead of the service instance.
check-getservice-await:
    @node scripts/check-getservice-await.mjs

# Every Rust module is compiled once: a program uses its library's modules, it does not declare them again
check-rust-modules-once:
    @node scripts/check-rust-modules-once.mjs

# Boot-budget guardrail: fails if eager-start phase or shell first-paint
# exceed budget, parsed from the Dev VM's boot-timing journal lines.
# 'just check-boot-budget --restart' forces a fresh boot cycle first.
check-boot-budget *args:
    @./scripts/check-boot-budget.sh "$@"

# Release-size guardrail: fails if the built root partition's used space
# exceeds BUDGET_FRACTION (default 0.90) of its own provisioned size.
# 'BUDGET_FRACTION=0.85 just check-image-size-budget dist/dev/foo.raw' to override.
check-image-size-budget *args:
    @./scripts/check-image-size-budget.sh "$@"

# Translation coverage gate: every key translated in all 5 languages, no new hardcoded
# text (lint ratchet). The system-ui-server tests run the same check.
# Workflow: project/workflows/translation-management.md
check-i18n:
    @node scripts/i18n-tool.js --check
    @python3 scripts/generate-initrd-unlock-strings.py --check
    @python3 scripts/check-start-texts.py

# Wake-word reliability (TASK-614): synthetic espeak-ng samples -> the real VAD + keyword
# spotter (`appmage-wakeword-server --eval`, in the builder container) -> false accept/reject.
# `dir` must be empty or a previous wake-eval directory; rebuild the server first if changed.
wake-eval dir:
    @bash scripts/ensure-shell-builder.sh
    @test -f "$1/manifest.json" || python3 scripts/wake-eval-samples.py "$1"
    @docker run --rm --user "$(id -u):$(id -g)" -v "$PWD":/workspace -v "$(realpath "$1")":/eval -w /workspace appmage-shell-builder subsystems/web-runtime/wakeword-server/target/release/appmage-wakeword-server --eval /eval/manifest.json > "$1/out.json" 2> "$1/eval.log"
    @python3 scripts/wake-eval-score.py "$1/manifest.json" "$1/out.json"

# Find text a live surface shows without translating it: switches that surface to the
# en-XA pseudo-locale (every translated string bracketed) and lists unbracketed text.
# Dev tooling only, through the generic UI controller; nothing is added to os-cfg.
i18n-live-scan instance target uid="":
    @./scripts/i18n-live-scan.sh {{quote(instance)}} {{quote(target)}} {{quote(uid)}}

# --- Instance tooling (see project/docs/architecture/specs/dev-instance-tooling.md) ---
# One model for both QEMU VMs and real SSH-reachable hardware. Always
# --instance <name> / --name <name> -- no implicit default instance, so a
# command never silently targets the wrong machine when more than one is
# running. This is the current, canonical surface for driving dev/test
# machines; prefer it over run-vm.sh/guest-run/device-run directly.

# Registers a new instance. type=vm: --image-kind, --installer, --headless,
# --usb VENDOR:PRODUCT (repeatable, real host USB passthrough), --no-osportal
# (skip auto-starting OSPortal/OSPortalAgentManager on boot).
# type=hardware: --host (required), --user (default root), --port (default 22).
instance action *args:
    @./scripts/just/instance.sh "$@"

# Explicit recovery for an unplugged external runtime drive; inspection by default.
recover-dev-runtime *args:
    @bash scripts/just/recover-dev-runtime.sh "$@"

# Runs a shell command on an instance (QGA for type=vm, persistent SSH for
# type=hardware) -- one path, auto-picks the transport. Plain shell exec,
# deliberately not routed through this OS's own RPC surfaces -- see run.sh's
# own header for why.
#
# {{args}} goes through quote() here (see the rule at the top of this file):
# run.sh's interface is ONE joined string, `--instance <name> -- <command>`,
# which it parses itself. 2026-12-08 23:57 a plain "{{args}}" powered off the
# dev laptop: an argument with its own double quotes (bash -c '... grep -E
# "reboot|poweroff|shutdown" ...') closed the recipe's quote early, so
# `|poweroff|shutdown` ran as pipes on THIS host. An unquoted {{args}} is just
# as bad (`just run --instance X -- "a; b"` ran `b` locally). quote() wraps the
# joined text in single quotes with escaping, so nothing in it reaches the host
# shell; the command itself still runs through the guest's shell, on purpose.
# Every other recipe passes its parameters as "$@"/"$1" instead.
run *args:
    @./scripts/just/run.sh {{quote(args)}}

# Fetches or follows logs from an instance: `just logs --instance X [unit] [--follow]`.
# Same quote() requirement as `run` above.
logs *args:
    @./scripts/just/logs.sh {{quote(args)}}

# Copies a local file into an instance: `just write --instance X <guest_path> <host_path>`.
# Same quote() requirement as `run` above.
write *args:
    @./scripts/just/write.sh {{quote(args)}}

# Copies a file or folder out of an instance onto this host (reverse of `write`):
# `just pull --instance X <guest_path> <host_dir>`. Re-running copies only what changed.
# Same quote() requirement as `run` above.
pull *args:
    @./scripts/just/pull.sh {{quote(args)}}

# Scoped SPICE clipboard startup repair; no sync or desktop restart.
repair-vm-clipboard instance uid:
    @bash ./scripts/just/repair-vm-clipboard.sh "$1" "$2"

# TASK-688: why a window can't be clicked or typed in (read-only; signals nothing).
# `just window-hang-report --instance X [--uid N] [--app <id>] [--secs N] [--ping] [--stack]`
window-hang-report *args:
    @bash ./scripts/just/window-hang-report.sh "$@"

test-sync-symlink:
    @bash ./scripts/test/test-sync-symlink.sh

# Uses the user's authenticated Claude CLI for a bounded read-only discovery probe.
test-real-agent-discovery instance uid:
    @bash ./scripts/just/test-real-agent-discovery.sh "$1" "$2"

test-real-agent-probe:
    @node scripts/with-test-home.mjs python3 -m unittest discover -s tests -p test_real_agent_probe.py

# --- Legacy surface: fully removed 2026-09-06 (TASK-163) ---
#
# guest-run/guest-write/guest-read/guest-ls/guest-rm/guest-mv/device-run/
# device-connect/device-add/device-use/device-list/run-vm are ALL gone now
# -- the last holdout (`sync`/`sync-restart-session`, which read the old
# `.runtime/devices.json` "active device" pointer directly) was migrated
# onto `scripts/lib/instance-store.sh` the same day, via a `--instance
# <name>` flag on `sync`/`sync-restart-session` (defaults to "default").
# `run-vm.sh` itself now registers directly into instance-store too, so a
# direct `./scripts/run-vm.sh` invocation (bypassing `instance start`)
# still leaves a usable, --instance-addressable record. Confirmed zero
# remaining references to devices.json/device-registry.sh anywhere.
# Use instead:
#   run-vm ...                -> just instance create --type vm ... && just instance start --name <name>
#   guest-run "<cmd>"         -> just run --instance <name> -- <cmd>
#   device-run "<cmd>"        -> just run --instance <name> -- <cmd>
#   device-connect            -> (ssh-control.sh reconnects automatically on next `just run`)
#   guest-write <g> <h>       -> just write --instance <name> <g> <h>
#   guest-read <path>         -> just run --instance <name> -- cat <path>
#   guest-ls <path>           -> just run --instance <name> -- ls -lh <path>
#   guest-rm <path>           -> just run --instance <name> -- rm -rf <path>
#   guest-mv <src> <dest>     -> just run --instance <name> -- mv <src> <dest>
#   device-add/device-use/device-list -> just instance create/list (sync/sync-restart-session now take --instance too)

# Writes a disk image to a removable USB stick and verifies it (asks for sudo; refuses non-removable/non-USB disks).
flash-usb image device *args:
    @sudo bash scripts/flash-usb.sh "$@"

# Captures a screenshot from a running instance (VM via QGA, hardware via SSH+grim).
# Usage: `just screenshot [name] [instance]` -- instance defaults to "" (the
# legacy local-QGA VM path, unchanged for existing callers); pass an instance
# name (e.g. `just screenshot my-shot laptop`) to target it explicitly.
screenshot name="screendump" instance="":
    @python3 scripts/screenshot_fix.py --instance "$2" "$1"

# Reports graphics, firmware, service, and peripheral readiness (pass --json for automation).
hardware-report *args:
    @./scripts/hardware-report.sh "$@"

# Unifies building, copying, linking, and starting all desktop/shell subsystems into the Dev VM
# Targets the "default" instance unless --instance <name> is passed (resolved
# via scripts/lib/instance-store.sh -- see instance/run/write/logs above).
sync *args:
    @./scripts/sync-all.sh "$@"

# Builds the native programs of a full sync on another machine with the pinned builder image, for
# `just sync --prebuilt`: `just native-build --on <instance> [--commit <rev>] [--cpus 2]`.
native-build *args:
    @./scripts/native-build.sh "$@"

# Full sync followed by an intentional greetd/PAM/logind session restart.
# Use for login-shell, greeter, compositor-startup, and session-handoff changes.
# Same --instance <name> targeting as `sync` above.
sync-restart-session *args:
    @./scripts/sync-all.sh --restart-session "$@"

# Pulls configurations from a running instance back to the host skeleton.
# --instance <name> selects the target (defaults to "default"); works
# against type=vm or type=hardware alike, via `run` (see instance/run above).
pull-config instance="default":
    #!/usr/bin/env bash
    set -e
    echo "Pulling the reviewable Wayfire source config from instance '$1'..."
    for f in .config/wayfire.ini; do
        guest="/home/appmage/$f"
        host="mkosi.extra/etc/skel/$f"
        mkdir -p "$(dirname $host)"
        tmp_host="${host}.tmp"
        if ./scripts/just/run.sh --instance "$1" -- "cat $guest" > "$tmp_host" 2>/dev/null; then
            if [ -s "$tmp_host" ]; then
                # The instance's own display layout ([output:<name>], written by Settings > Display) is
                # machine state, never a default: once pulled, every QEMU VM booted at 125% (2026-12-17).
                awk '/^[[:space:]]*\[/{skip = ($0 ~ /^[[:space:]]*\[output:/)} !skip' "$tmp_host" > "${tmp_host}.2" && mv "${tmp_host}.2" "$tmp_host"
                mv "$tmp_host" "$host"
                echo "Pulled: $guest -> $host"
            else
                echo "Warning: Pulled file $guest is empty, skipping overwrite."
                rm -f "$tmp_host"
            fi
        else
            echo "Failed to pull: $guest (likely does not exist or instance offline)"
            rm -f "$tmp_host"
        fi
    done
    echo "Pull complete. Runtime desktop settings and generated wallpapers are deliberately excluded."

# Watch for changes in web-runtime apps, syntax check, and auto-sync
watch-sync:
    @node scripts/auto-sync.mjs

# Captures live high-fidelity screenshots from the Dev VM into documentation assets
capture-screenshots *args:
    @python3 scripts/automate-app-screenshots.py "$@"

# Print a link to a Studio Document's live preview (no render, nothing copied here): a thin caller of
# `os-cfg studio preview-share --lan` on the instance. Studio serves the page and it follows every edit; the link is
# scoped, read-only, expiring and revocable, and printed again while live (--new for a fresh one).
# `just studio-preview appmageos-showcase --instance laptop [--format id] [--draft] [--days n] [--label text]`.
studio-preview *args:
    @node scripts/studio-preview.mjs "$@"

# Captures a launch-only browser baseline until OsBrowserRpc becomes authoritative.
browser-qualify *args:
    @python3 scripts/browser-qualify.py "$@"

# Reproduces the live tmpfs /var service contract in the active disposable Dev VM.
test-live-var:
    @just guest-write /tmp/test-live-var-in-dev.sh scripts/test-live-var-in-dev.sh
    @just guest-run "chmod 0755 /tmp/test-live-var-in-dev.sh && /tmp/test-live-var-in-dev.sh"

# Resets a dev VM's installed state back to live/installer mode without rebuilding.
# Removes installed.json from /var, re-enables installerd, and reboots the guest.
# Pass --no-reboot to skip the automatic reboot.
# Targets the default instance (the guest-run helper it used was removed in TASK-163).
dev-reset-to-live *args:
    @just run --instance default -- chmod 0755 /usr/lib/appmage/appmage-dev-reset-to-live '&&' /usr/lib/appmage/appmage-dev-reset-to-live "$@"

# Grows a persistent Dev VM instance's disk and its /var partition on demand
# (e.g. 'just grow-vm-disk +20G' or 'just grow-vm-disk 60G --instance foo').
# No-op for anything ephemeral -- there's nothing persistent to grow.
grow-vm-disk *args:
    @./scripts/grow-vm-disk.sh "$@"

# Builds the dev-VM QEMU: the host's Ubuntu QEMU plus tools/custom-builds/qemu/patches/
# (upright hardware cursor with virtio-gpu-gl, QEMU #2315), x86_64 only, into
# .runtime/qemu-dev. run-vm.sh and cold-boot-vm.sh use it when present. Idempotent; no sudo.
build-dev-qemu:
    @./scripts/build-dev-qemu.sh

# Boots a persistent Dev VM instance headless with a REAL bidirectional serial
# console and a verbose/debug kernel cmdline -- use ONLY when the guest hangs
# or drops into emergency mode with no visible cause and normal
# `just run-vm --serial-console` shows nothing (see AGENTS.md section 7 and
# this script's own header comment for why that happens and what this does).
# e.g. 'just vm-debug-boot' or 'just vm-debug-boot --break initrd-root-fs.target'
# Then connect with: nc -U /tmp/vm-debug-serial.sock
vm-debug-boot *args:
    @./scripts/vm-debug-boot.sh "$@"

# Prints phase-by-phase timing for the Plymouth -> live desktop -> installer
# handoff (TASK-081/080), from the /tmp marker files written during boot.
# Run right after a fresh boot, before a reboot wipes /tmp.
boot-timing-report:
    @./scripts/boot-timing-report.sh

# Boots a physical USB drive (a real burned image) directly in QEMU via a
# disposable protective overlay -- the device itself is never written to.
# e.g. 'just boot-pendrive', 'just boot-pendrive --no-network',
# 'just boot-pendrive --device /dev/sdc --xres 1920 --yres 1080 --serial-console'
boot-pendrive *args:
    @./scripts/boot-pendrive.sh "$@"

# TASK-659: the speed budget. Times shell surfaces and app opens in a running instance and fails
# when a median is over its target (scripts/perf/perf-budget.json). Results: .runtime/perf-budget/.
# Usage: just perf-budget --instance <name> [--uid 1000] [--apps id,id] [--rounds 2] [--report-only]
perf-budget *args:
    @bash scripts/just/perf-budget.sh "$@"

# Log and write budget: read-only, measures how much an instance writes for logs and OS app state over
# a window of normal use (per hour) and fails over scripts/perf/write-budget.json. Results: .runtime/write-budget/.
# Usage: just write-budget --instance <name> [--minutes 10] [--report-only]
write-budget *args:
    @bash scripts/just/write-budget.sh "$@"

# Browser engines side by side on real hardware, one web feature per page: does the screen or the pointer
# ever stop, graphics memory, load and speed, by what a person can feel. Takes over the screen while it runs. Results: .runtime/engine-survey/.
# Usage: just engine-survey --instance <name> [--engines installed,arch-2.54.5-1,chromium] [--pages <regex>] [--sites] [--runs 1]
#        just engine-survey add-engine|remove --instance <name> ... | just engine-survey report <file>
engine-survey *args:
    @bash scripts/just/engine-survey.sh "$@"

# Our own desktop: from a real key or click to the picture on the screen, for panels, dock, windows, apps, scrolling and typing.
# Presses keys and opens windows while it runs. Results: .runtime/desktop-latency/.
# Usage: just desktop-latency --instance <name> [--rounds 20] [--parts idle,panels,switches,warm,windows,inside|cold] [--load] | just desktop-latency report <file>
desktop-latency *args:
    @bash scripts/just/desktop-latency.sh "$@"

# Does the session server collect system bus connections or open files (read-only; most telling after hours of use)?
# Results: .runtime/session-leaks/. Usage: just session-leaks --instance <name> [--minutes 30] [--report-only]
session-leaks *args:
    @bash scripts/just/session-leaks.sh "$@"

# Which files are written on /var and whether they are copy-on-write or No_COW files, with the longest fsync
# per file. Read-only. Results: .runtime/write-map/. Usage: just write-map --instance <name> [--seconds 60] [--top 20]
write-map *args:
    @bash scripts/just/write-map.sh "$@"

# Every database under /var and whether its file is copy-on-write or No_COW, plus the other copy-on-write files written
# since boot. Read-only; for after an install. Results: .runtime/db-scan/. Usage: just db-scan --instance <name> [--all] [--top 15]
db-scan *args:
    @bash scripts/just/db-scan.sh "$@"

# Why the Browser stalls: records syncs, blocked tasks, GPU waits, steal, CPU and writes while it follows
# links on local test pages (or --record-only <seconds> while a person browses). Results: .runtime/browser-stall/.
# Usage: just browser-stall --instance <name> [--label before] [--pages 15] [--sites 1] [--download-mb <n>] [--record-only <seconds>]
browser-stall *args:
    @bash scripts/just/browser-stall.sh "$@"

# APP-BUNDLES: app start-up benchmark (cold launch, warm reload, module request counts) and the
# prebuilt-bundle prototype's build step. Results: .runtime/app-load-bench/.
# Usage: just app-load-bench --instance <name> [--apps id,id] [--runs 5] [--prebuilt on|off] [--dump-urls]
#        just app-load-bench --instance <name> --build-bundles <urls.json> | --remove-bundles
app-load-bench *args:
    @bash scripts/just/app-load-bench.sh "$@"

# TASK-107: slow-storage stall bench (USB-stick-like null_blk Btrfs, cache writer vs journald-style
# fsync, slow-device write policy off and on). Run under a test reservation of the instance.
# Usage: just bench-slow-storage --instance <name> [--mbps 8] [--delay-ms 0] [--variants B:sched,...]
bench-slow-storage *args:
    @bash scripts/just/bench-slow-storage.sh "$@"

# TASK-830: mesh performance contract (appmage-mesh-network.md §10) between instance pairs,
# non-disruptive (no installs, restarts or network changes). Hold a test reservation on each
# instance first. Results: .runtime/mesh-bench/.
# Usage: just mesh-bench [--pairs default:remote,laptop:remote] [--runs 5] [--seconds 30] [--quick]
mesh-bench *args:
    @bash scripts/just/mesh-bench.sh "$@"

# TASK-831 P1-AC16: fuzz appmage-meshd (map decoder/verifier, agent frames) in the pinned fuzz
# image: the stable mutation smoke, then every cargo-fuzz target under libFuzzer. Exit 1 on a
# finding; inputs in .runtime/mesh-fuzz/artifacts/. CI runs it with --seconds 120 (check.yml).
# Usage: just mesh-fuzz [--seconds 60] [--target map_decoder] [--iterations 200000] [--smoke-only]
mesh-fuzz *args:
    @bash scripts/just/mesh-fuzz.sh "$@"

# meshd real-kernel tests (netlink, raw-socket same-port probing) in a throwaway container netns.
mesh-netns-test *args:
    @bash scripts/just/mesh-netns-test.sh "$@"

# TASK-832 P2-AC8: local staging control plane for the §13.5 failure checks: a 3-member
# MongoDB replica set and a 3-node NATS JetStream cluster on loopback, data on tmpfs.
# Usage: just mesh-cluster up|down|status|kill <name>|start <name>|pause <name>|unpause <name>
mesh-cluster *args:
    @bash scripts/just/mesh-cluster.sh "$@"

# Profiles and bisects user-session-server CPU and memory across individual services.
# Usage: 'just profile-session-services measure' or 'just profile-session-services bisect' or 'just profile-session-services isolate <Service...>'
profile-session-services *args:
    @just write --instance default /tmp/profile-session-services.py ./scripts/profile-session-services.py
    @just run --instance default -- python3 /tmp/profile-session-services.py "$@"

# Test the existing local speech runner and its pinned native dependency offline.
bench-speech *args:
    @bash scripts/just/bench-speech.sh "$@"
