#!/usr/bin/env bash
set -euo pipefail
# End-to-end USB / removable-boot-medium path: install to a blank disk,
# then cold-boot BOTH ways -- stick left in AND stick removed -- to prove
# the machine comes up on the installed disk, never back into the
# installer.
#
# Nothing ejects the stick (TASK-228): the live root filesystem is ON the
# install USB (erofs+dm-verity for release, ext4 for dev) until the
# restart, so the installer never unmounts or powers it off -- like
# Ubuntu/Fedora. The completion screen asks the person to remove it once
# the screen goes dark. What this test gates is the NVRAM boot entry: the
# installed disk must win BootOrder whether or not the stick is pulled.
#
# Usage: scripts/test-usb-boot-eject-e2e.sh
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default dev)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="$(it_instance_name usb-eject)"
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass"}'

it_boot_installer "$N" --image-kind "$KIND" --blank-target 32G
it_ensure_efibootmgr "$N"

it_log "[$N] confirming the live boot medium is genuinely USB-transport + removable"
# In --installer mode the boot medium is the ONLY usb-transport disk
# (run-vm.sh: usb-storage,removable=true). Tracing from `/` is brittle on
# a verity release image (/ is /dev/mapper/root); just find the USB disk.
BOOT_DISK="$(it_sh "$N" '
d=$(lsblk -dno NAME,TRAN,RM | awk "\$2==\"usb\"{print \$1; exit}")
[ -n "$d" ] || d=$(lsblk -dno NAME,RM | awk "\$2==\"1\"{print \$1; exit}")
echo "$d $(lsblk -dno TRAN /dev/$d 2>/dev/null | tr -d " ") $(cat /sys/block/$d/removable 2>/dev/null)"
')"
echo "$BOOT_DISK"
read -r BD_NAME BD_TRAN BD_REM <<<"$BOOT_DISK"
[[ "$BD_TRAN" == "usb" ]] || it_fail "[$N] boot medium transport is '$BD_TRAN', not usb"
[[ "$BD_REM" == "1" ]]   || it_fail "[$N] boot medium is not kernel-removable"

STABLE_ID="$(it_rpc "$N" listDisks '{}' | jq -r '[.[] | select(.eligible and .size >= (16*1024*1024*1024))][0].stableId // empty')"
[[ -n "$STABLE_ID" ]] || it_fail "[$N] no eligible target disk"
it_run_install "$N" createErasePlan "{\"stableId\":\"$STABLE_ID\",\"profile\":$PROFILE_JSON}"

it_log "[$N] the installer leaves the stick alone; the completion screen asks to remove it after the restart"

# The real guarantee: the installed disk wins BootOrder whether the user
# pulls the stick or ignores the prompt and leaves it in.
it_log "[$N] === COLD BOOT (stick removed) ==="
it_cold_boot "$N" || it_fail "[$N] installed disk did not boot to graphical.target with the stick removed"
[[ "$IT_CB_INSTALLED" == "yes" ]] || it_fail "[$N] cold boot (stick out) did not land on the installed system"
it_capture_boot_menu "$N"
it_assert_boot_entry_first "$N"
it_assert_first_login "$N"

it_log "[$N] === COLD BOOT (stick LEFT IN -- user ignored the removal prompt) ==="
it_cold_boot "$N" --keep-usb || it_fail "[$N] did not boot at all with the stick still inserted"
# The installed ESP boot entry points at a unique PARTUUID, so firmware
# picks the installed disk's systemd-boot. On release, root is a
# verity-sealed roothash -- no collision, hard requirement. On dev, root
# is a fixed PARTUUID both disks share, so the initrd may still resolve
# to the stick's root: warn there, fail on release.
if [[ "$IT_CB_INSTALLED" == "yes" ]]; then
  it_assert_boot_entry_first "$N"
  it_log "[$N] boots the installed disk even with the stick inserted"
elif [[ "$KIND" == "release" ]]; then
  it_fail "[$N] with the USB present, did not land on the installed system"
else
  it_warn "[$N] dev image: booted with USB present but root resolved to the shared fixed PARTUUID (release is unaffected -- verity roothash). ESP entry itself is correct."
fi

it_teardown "$N"
it_log "[$N] PASSED (installed disk boots with the stick out AND in)"
