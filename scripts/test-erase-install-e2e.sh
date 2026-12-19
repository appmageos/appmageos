#!/usr/bin/env bash
set -euo pipefail
# End-to-end whole-disk erase-install test, on the shared installer-e2e
# harness. Boots an installer VM with a blank target disk, drives the real
# D-Bus flow (plan -> execute -> real byte progress -> completion), then
# COLD-BOOTS the installed disk in a separate QEMU (installer USB removed)
# and asserts it reaches the desktop via the boot entry the installer
# registered -- and again with the USB left in (the TASK-224 collision).
#
# Usage: scripts/test-erase-install-e2e.sh
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default dev; set by `just test-installer-e2e`)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="$(it_instance_name erase)"
[[ -z "${IT_CARRY_PORTAL_OVERRIDE:-}" ]] \
  || it_fail "[$N] IT_CARRY_PORTAL_OVERRIDE is for portable runs: an erase install does not keep it, so the first login could never join. Sign in on the image's built-in portal."
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
# Non-default region choices, so the installed system proves the first screen's values arrived.
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","formats":"en_IN.UTF-8","keyboard":"de","timezone":"Asia/Kolkata","password":"e2etestpass"}'

it_boot_installer "$N" --image-kind "$KIND" --blank-target 40G
it_ensure_efibootmgr "$N"

it_log "[$N] confirming the erase-install source (the live boot medium) is ready"
it_rpc "$N" getStatus '{}' | grep -q '"diskInstallAvailable": true' \
  || it_fail "[$N] diskInstallAvailable is not true"

it_log "[$N] resolving an eligible >=16GiB target disk"
DISKS="$(it_rpc "$N" listDisks '{}')"
STABLE_ID="$(echo "$DISKS" | jq -r '[.[] | select(.eligible and .stableId and .size >= (16*1024*1024*1024))][0].stableId // empty')"
[[ -n "$STABLE_ID" ]] || it_fail "[$N] no eligible target disk found: $DISKS"
it_log "[$N] target stableId=$STABLE_ID"

# "What comes with you": files, a setting, Wi-Fi and a TEST AppMage Account in the live session,
# carried by the page's own plan call (secrets on stdin).
it_carry_seed "$N"
it_create_plan_carry "$N" createErasePlan "{\"stableId\":\"$STABLE_ID\",\"profile\":$PROFILE_JSON}"
it_execute_plan "$N" "$IT_PLAN_ID"
it_assert_carry_live_clean "$N"

TARGET_DEV="$(it_target_device "$N" "$STABLE_ID")"
[[ -n "$TARGET_DEV" ]] || it_fail "[$N] could not resolve target device path"
it_log "[$N] inspecting $TARGET_DEV"
LAYOUT="$(it_sh "$N" "lsblk -o PARTLABEL -n $TARGET_DEV")"
echo "$LAYOUT"
echo "$LAYOUT" | grep -q "esp" || it_fail "[$N] no ESP partition on the erase-installed disk"
echo "$LAYOUT" | grep -qE "^var$" || it_fail "[$N] no var partition -- systemd-repart did not run"

it_log "[$N] === COLD BOOT (installer USB removed) ==="
it_cold_boot "$N" || it_fail "[$N] installed disk did not boot to graphical.target after erase-install"
[[ "$IT_CB_INSTALLED" == "yes" ]] || it_fail "[$N] installed marker missing on the cold-booted system"
it_capture_boot_menu "$N"
it_assert_boot_entry_first "$N"
it_assert_first_login "$N"
it_assert_carry_over "$N"
jq -r .password <<<"$PROFILE_JSON" | it_assert_app_center "$N" e2euser
[[ "$(it_sh "$N" '[ -b /dev/mapper/var ] && echo yes || echo no')" == no ]] || it_fail "[$N] a no-TPM erase install has an encrypted var"
# Remote login (SSH): Settings' on/off switch, reboot persistence, release-style root refusal
# and the administrator's own password login over SSH. The password goes on stdin only.
if it_is_remote "$N"; then
  jq -r .password <<<"$PROFILE_JSON" | it_assert_remote_login "$N" e2euser
  # Shared app storage with a second account (needs remote login on for B's SSH session).
  jq -r .password <<<"$PROFILE_JSON" | it_assert_shared_storage "$N" e2euser
else
  it_warn "[$N] local VM: remote-login checks need a remote KVM instance's forwarded SSH port; skipped"
fi

it_log "[$N] === COLD BOOT (installer USB left inserted) ==="
it_cold_boot "$N" --keep-usb || it_fail "[$N] did not boot at all with the installer USB still present"
# The ESP boot entry now points at a unique PARTUUID, so firmware picks the
# installed disk's systemd-boot (not the stick). On the release image that's
# the whole story -- root is a verity-sealed roothash, no collision. On the
# DEV image root is still pinned to a fixed PARTUUID that both disks share,
# so the initrd may still land on the stick's root; treat that as a warning
# here, a hard failure on release.
if [[ "$IT_CB_INSTALLED" == "yes" ]]; then
  it_assert_boot_entry_first "$N"
  it_log "[$N] boots the installed disk even with the stick inserted"
elif [[ "$KIND" == "release" ]]; then
  it_fail "[$N] with the USB present, did not land on the installed system"
else
  it_warn "[$N] dev image: booted with USB present but root resolved to the shared fixed PARTUUID (release image is unaffected -- verity roothash). ESP entry itself is correct."
fi

it_teardown "$N"
it_log "[$N] PASSED"
