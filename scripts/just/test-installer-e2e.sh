#!/usr/bin/env bash
set -euo pipefail
# Dispatcher behind `just test-installer-e2e <target> <kind>`.
# Runs one or all of the end-to-end installer scripts, each of which
# sources scripts/lib/installer-e2e.sh and drives a real VM through a
# real install + a real cold boot.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"

# Usage: test-installer-e2e.sh [target] [dev|release] [--instance <remote-vm instance>]
# --instance runs the scenario(s) on that disposable remote KVM VM (e.g.
# kvmtest) instead of a local QEMU: same scripts, same harness functions
# (scripts/lib/installer-e2e.sh), APPMAGE_E2E_INSTANCE=<name>.
pos=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) [[ "${2:-}" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "--instance needs a name" >&2; exit 2; }
                export APPMAGE_E2E_INSTANCE="$2"; shift 2 ;;
    -*) echo "unknown option $1" >&2; exit 2 ;;
    *) pos+=("$1"); shift ;;
  esac
done
TARGET="${pos[0]:-all}"
KIND="${pos[1]:-dev}"
[[ "$KIND" == "dev" || "$KIND" == "release" ]] || { echo "kind must be dev or release" >&2; exit 2; }
export APPMAGE_E2E_IMAGE_KIND="$KIND"
if [[ -n "${APPMAGE_E2E_INSTANCE:-}" ]]; then
  jq -e --arg n "$APPMAGE_E2E_INSTANCE" '.instances[$n].kvmHost // empty | length > 0' .runtime/instances.json >/dev/null 2>&1 \
    || { echo "--instance $APPMAGE_E2E_INSTANCE is not a remote-vm instance (just instance remote-vm configure ... --disposable)" >&2; exit 2; }
  echo "== running on remote KVM instance $APPMAGE_E2E_INSTANCE (its own configured size)"
fi

# Keep the test VMs small -- another VM is often already running on the
# dev host. Override by exporting these before calling.
export APPMAGE_VM_MEM="${APPMAGE_VM_MEM:-4G}"
export APPMAGE_VM_SMP="${APPMAGE_VM_SMP:-3}"

# The installer tests drive the installer *daemon* (deployed directly) and
# the shipped InstallerRpc surface. The working-tree app bundle is synced
# by default (before any seeding, so its live-session restart is harmless):
# an image older than the installer app code otherwise tests the old app
# (a missing sharedServices fix went untested that way, 2026-12-17).
# Set IT_SKIP_APP_SYNC=1 when the image already carries the app code.
export IT_SKIP_APP_SYNC="${IT_SKIP_APP_SYNC:-0}"
# erase and portable also install one app per Box type through App Center (it_assert_app_center,
# downloads Box runtimes). IT_APP_CENTER_INSTALL=0 keeps only the "every type lists" check;
# IT_SKIP_APP_CENTER=1 skips both.
echo "== test VM sizing: ${APPMAGE_VM_MEM} / ${APPMAGE_VM_SMP} vCPU (override via APPMAGE_VM_MEM / APPMAGE_VM_SMP)"

declare -A SCRIPTS=(
  [erase]="scripts/test-erase-install-e2e.sh"
  [coexist]="scripts/test-coexist-install-e2e.sh"
  [coexist-shrink]="scripts/test-coexist-shrink-e2e.sh"
  [reinstall]="scripts/test-reinstall-install-e2e.sh"
  [portable]="scripts/test-portable-persist-e2e.sh"
  [usb-eject]="scripts/test-usb-boot-eject-e2e.sh"
  [encryption]="scripts/test-disk-encryption-e2e.sh"
  [reinstall-encrypted]="scripts/test-reinstall-encrypted-e2e.sh"
)
ORDER=(erase coexist coexist-shrink reinstall portable usb-eject encryption reinstall-encrypted)

run_one() {
  local key="$1" script="${SCRIPTS[$1]}"
  [[ -x "$script" || -f "$script" ]] || { echo "SKIP $key: $script not present yet" >&2; return 0; }
  echo "######################################################################"
  echo "### $key  ($script)  image-kind=$KIND"
  echo "######################################################################"
  bash "$script"
}

if [[ "$TARGET" == "all" ]]; then
  rc=0
  for k in "${ORDER[@]}"; do run_one "$k" || rc=1; done
  exit "$rc"
fi
[[ -n "${SCRIPTS[$TARGET]:-}" ]] || { echo "Unknown target: $TARGET (one of: ${ORDER[*]} all)" >&2; exit 2; }
run_one "$TARGET"
