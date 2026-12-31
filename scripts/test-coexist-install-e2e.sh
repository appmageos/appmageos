#!/usr/bin/env bash
set -euo pipefail
# End-to-end coexist (dual-boot) install test on the shared harness.
# Installs alongside a pre-existing OS on a fixture disk (free-space
# branch, no shrink -- see test-coexist-shrink-e2e.sh for the shrink
# path), verifies the other OS's partitions are byte-identical afterward,
# then cold-boots the disk and checks both the AppMageOS entry and the
# chainload entry for the other OS.
#
# Usage: scripts/test-coexist-install-e2e.sh [windows|ubuntu]
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default dev)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="$(it_instance_name coexist)"
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
FIXTURE_NAME="${1:-windows}"
case "$FIXTURE_NAME" in
  windows) FIXTURE=".runtime/fixtures/windows-coexist-base.qcow2"; EXPECTED_OS="Windows"; EXPECT_CHAINLOAD=true ;;
  ubuntu)  FIXTURE=".runtime/fixtures/ubuntu-coexist-base.qcow2";  EXPECTED_OS="Ubuntu";  EXPECT_CHAINLOAD=true ;;
  *) echo "Usage: $0 [windows|ubuntu]" >&2; exit 2 ;;
esac
[[ -f "$FIXTURE" ]] || it_fail "fixture missing: $FIXTURE (build it first)"
STABLE_ID="APPMAGE-INSTALLER-TA"
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass"}'

it_boot_installer "$N" --image-kind "$KIND" --fixture "$FIXTURE" --grow 56G
it_ensure_efibootmgr "$N"

it_log "[$N] confirming $EXPECTED_OS is detected on the target"
DISKS="$(it_rpc "$N" listDisks '{}')"
FREE_BYTES="$(echo "$DISKS" | jq -r --arg s "$STABLE_ID" '
  [.[] | select(.stableId==$s)][0] as $t
  | if $t == null then error("target disk not found")
    elif ([$t.detectedOperatingSystems[].name] | map(test("'"$EXPECTED_OS"'")) | any) then $t.estimatedFreeBytes
    else error("'"$EXPECTED_OS"' not detected: \([$t.detectedOperatingSystems[].name]))") end')"
it_log "[$N] $EXPECTED_OS detected, estimatedFreeBytes=$FREE_BYTES"

TARGET_DEV="$(it_target_device "$N")"
[[ -n "$TARGET_DEV" ]] || it_fail "[$N] could not resolve target device path"
SNAP="$(it_snapshot_foreign_state "$N")"

USE_FREE="$(it_coexist_take "$N" "$FREE_BYTES")"
# "What comes with you" (scripts/lib/installer-e2e.sh it_carry_seed ... it_assert_carry_over).
it_carry_seed "$N"
it_create_plan_carry "$N" createCoexistPlan \
  "{\"stableId\":\"$STABLE_ID\",\"strategy\":{\"useFreeSpaceBytes\":$USE_FREE,\"shrink\":null},\"profile\":$PROFILE_JSON}"
it_execute_plan "$N" "$IT_PLAN_ID"
it_assert_carry_live_clean "$N"

it_log "[$N] verifying the other OS was not touched"
it_assert_foreign_intact "$N" "$SNAP"

it_log "[$N] checking the merged ESP + the XBOOTLDR UKI + the boot menu"
# Coexist puts systemd-boot + loader/ on the shared ESP but the UKI on a
# dedicated XBOOTLDR partition (a stock Windows 100M ESP can't fit it).
ESP_CHECK="$(it_sh "$N" '
set +e
esp=$(lsblk -nrpo NAME,PARTTYPE '"$TARGET_DEV"' | awk "\$2==\"c12a7328-f81f-11d2-ba4b-00a0c93ec93b\"{print \$1; exit}")
xbl=$(lsblk -nrpo NAME,PARTTYPE '"$TARGET_DEV"' | awk "\$2==\"bc13c2ff-59e6-4262-a352-b275fd6f7172\"{print \$1; exit}")
mkdir -p /tmp/cc /tmp/xb
mount -o ro "$esp" /tmp/cc
echo "=== ESP loader.conf ==="; cat /tmp/cc/loader/loader.conf 2>&1
echo "=== ESP loader/entries ==="; ls /tmp/cc/loader/entries/ 2>&1
echo "=== ESP systemd-boot ==="; ls /tmp/cc/EFI/systemd/ 2>&1
umount /tmp/cc; rmdir /tmp/cc
echo "=== XBOOTLDR UKI ==="; mount -o ro "$xbl" /tmp/xb && find /tmp/xb/EFI/Linux -name "appmageos-*.efi" 2>&1; umount /tmp/xb; rmdir /tmp/xb
')"
echo "$ESP_CHECK"
echo "$ESP_CHECK" | grep -q "appmageos-.*\.efi" || it_fail "[$N] no AppMageOS UKI on the XBOOTLDR partition"
echo "$ESP_CHECK" | grep -q "systemd-bootx64.efi" || it_fail "[$N] systemd-boot not copied to the shared ESP"
echo "$ESP_CHECK" | grep -qE "timeout [1-9]" || it_fail "[$N] loader.conf has no real (nonzero) timeout -- menu flashes by"
if [[ "$EXPECT_CHAINLOAD" == true ]]; then
  echo "$ESP_CHECK" | grep -q "coexist-other-os" || it_fail "[$N] no chainload entry for the other OS"
fi

it_log "[$N] === COLD BOOT ==="
it_cold_boot "$N" || it_fail "[$N] the dual-boot disk did not boot to graphical.target"
[[ "$IT_CB_INSTALLED" == "yes" ]] || it_fail "[$N] installed marker missing after cold boot"
it_capture_boot_menu "$N"
it_assert_boot_entry_first "$N"
grep -q "coexist-other-os" "$IT_MENU_DIR/bootctl-list.txt" 2>/dev/null \
  || it_warn "[$N] chainload entry not visible in bootctl list (check $IT_MENU_DIR)"

it_assert_first_login "$N"
it_assert_carry_over "$N"
it_log "[$N] re-verifying the other OS after a real boot cycle"
it_assert_foreign_intact "$N" "$SNAP"

it_teardown "$N"
it_log "[$N] PASSED ($FIXTURE_NAME)"
