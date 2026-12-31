#!/usr/bin/env bash
set -euo pipefail
# End-to-end coexist install that MUST shrink the existing OS to make room
# (fixture whose Ubuntu root fills the disk). Exercises
# shrink_partition_filesystem() / resize_gpt_partition() for real, verifies
# the shrunk filesystem is still intact, then cold-boots the result.
#
# Usage: scripts/test-coexist-shrink-e2e.sh
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default dev)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N=coexist-shrink
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
FIXTURE=".runtime/fixtures/ubuntu-coexist-fulldisk.qcow2"
[[ -f "$FIXTURE" ]] || it_fail "fixture missing: $FIXTURE (run scripts/build-ubuntu-coexist-fulldisk-fixture.sh)"
STABLE_ID="APPMAGE-INSTALLER-TA"
OTHER_LABEL="ubuntu-root"
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass"}'

it_boot_installer "$N" --image-kind "$KIND" --fixture "$FIXTURE" --grow 64G
it_ensure_efibootmgr "$N"

DISKS="$(it_rpc "$N" listDisks '{}')"
UBU_CHILD="$(echo "$DISKS" | jq -c --arg s "$STABLE_ID" --arg l "$OTHER_LABEL" \
  'first(.[] | select(.stableId==$s)) | .children[] | select((.label==$l) or (.partlabel==$l))')"
UBU_DEV="$(jq -r '.path' <<<"$UBU_CHILD")"
UBUNTU_SIZE="$(jq -r '.size' <<<"$UBU_CHILD")"
FREE_BYTES="$(echo "$DISKS" | jq -r --arg s "$STABLE_ID" 'first(.[] | select(.stableId==$s)) | .estimatedFreeBytes')"
[[ -n "$UBU_DEV" && "$UBU_DEV" != "null" ]] || it_fail "[$N] could not find the $OTHER_LABEL partition: $DISKS"
it_log "[$N] $OTHER_LABEL = $UBU_DEV size=$UBUNTU_SIZE free=$FREE_BYTES"
# AppMageOS needs 36 GiB: two system slots of 10, 1 for the start partition, 15 for data.
NEED=$((36*1024*1024*1024))
[[ "$FREE_BYTES" -lt "$NEED" ]] || it_fail "[$N] fixture has too much free space -- shrink path not exercised"

SNAP="$(it_snapshot_foreign_state "$N")"

# Shrink $OTHER_LABEL to 20 GiB (SHRINK_MIN_REMAINING_BYTES) and take what that frees plus the
# free space behind it, minus 1 GiB: more than the free space alone could give.
SHRINK_TO=21474836480
TAKE=$(( FREE_BYTES + UBUNTU_SIZE - SHRINK_TO - 1073741824 ))
[[ "$TAKE" -ge "$NEED" ]] || it_fail "[$N] shrinking $OTHER_LABEL to 20G only gives $TAKE, need $NEED"
it_run_install "$N" createCoexistPlan \
  "{\"stableId\":\"$STABLE_ID\",\"strategy\":{\"useFreeSpaceBytes\":$TAKE,\"shrink\":{\"partition\":\"$UBU_DEV\",\"toBytes\":$SHRINK_TO}},\"profile\":$PROFILE_JSON}"
echo "$IT_PLAN_JSON" | grep -q '"action": "shrink"' || it_fail "[$N] plan has no shrink change"

it_log "[$N] verifying the shrunk $OTHER_LABEL is intact"
it_assert_foreign_intact "$N" "$SNAP" --allow-shrink "$OTHER_LABEL"
UBU_DEV="$(it_sh "$N" 'blkid -L '"$OTHER_LABEL"' || lsblk -nrpo NAME,PARTLABEL | awk -v l='"$OTHER_LABEL"' "\$2==l{print \$1}"' 2>/dev/null | head -n1)"
FSCK="$(it_sh "$N" "e2fsck -fn $UBU_DEV 2>&1; echo EXIT:\$?")"
echo "$FSCK"
echo "$FSCK" | grep -qE "EXIT:(0|1)" || it_fail "[$N] e2fsck reports the shrunk $OTHER_LABEL as damaged"
GRUB="$(it_sh "$N" "mkdir -p /tmp/uc && mount -o ro $UBU_DEV /tmp/uc && ls /tmp/uc/boot/grub 2>&1; umount /tmp/uc; rmdir /tmp/uc")"
echo "$GRUB" | grep -qi "grub.cfg" || it_fail "[$N] shrunk $OTHER_LABEL no longer mounts / GRUB config missing"
it_log "[$N] shrunk $OTHER_LABEL: e2fsck clean, mounts, grub.cfg present"

it_log "[$N] === COLD BOOT ==="
it_cold_boot "$N" || it_fail "[$N] the dual-boot disk did not boot to graphical.target after shrink-install"
[[ "$IT_CB_INSTALLED" == "yes" ]] || it_fail "[$N] installed marker missing after cold boot"
it_capture_boot_menu "$N"
it_assert_boot_entry_first "$N"

it_teardown "$N"
it_log "[$N] PASSED"
