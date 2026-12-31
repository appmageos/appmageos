#!/usr/bin/env bash
set -euo pipefail
# End-to-end reinstall test. Reinstall detection needs the full
# root+var+xbootldr set, which only a COEXIST install creates -- so seed
# with a coexist install (windows fixture).
#
# The installer VM stays up the whole time: we drive createReinstallPlan
# against the still-attached installed target disk, and check /var by
# mounting it directly. Re-booting into a *separate* installer with the
# installed disk attached isn't what this test is about -- the reinstall
# logic is: dedup NVRAM entries, retain vs. reset /var, still boots.
#
# Same-version stick re-entry (image-size-and-partition-layout.md §5.5): the
# installed root has the stick's own PARTUUID (dev pin; release hash-derived).
# That used to make the stick mount the installed root, and the installer then
# refused the disk. Since the initrd boot-disk rule the stick must boot its own
# root; scripts/test-reinstall-encrypted-e2e.sh re-enters the installer twice
# with the install attached and _it_assert_live_root_on_medium fails the run if
# the live root is on the target. Leave IT_UNPIN_TARGET_ROOT unset, so that
# check tests the product and not the harness workaround.
#
#   retain -> /var (and a sentinel we drop in it) survive; exactly one
#             AppMageOS NVRAM entry after collapsing seeded duplicates.
#   reset  -> /var is remade (sentinel gone); one NVRAM entry.
# A final cold boot confirms the end state boots.
#
# Usage: scripts/test-reinstall-install-e2e.sh
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default dev)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="$(it_instance_name reinstall)"
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
FIXTURE=".runtime/fixtures/windows-coexist-base.qcow2"
[[ -f "$FIXTURE" ]] || it_fail "fixture missing: $FIXTURE"
STABLE_ID="APPMAGE-INSTALLER-TA"
SENTINEL_REL="lib/appmage/REINSTALL_SENTINEL"
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass"}'

guest() { it_sh "$N" "$1"; }
appmage_entry_count() { guest 'efibootmgr 2>/dev/null | grep -cE "^Boot[0-9A-Fa-f]{4}\*? AppMageOS" || true' | tr -dc 0-9; }
# mount the installed var partition, run "$1" (with $M = mountpoint), unmount,
# and return whatever "$1" returned.
with_var() {
  guest '
d=$(lsblk -dn -o PATH,SERIAL | awk "index(\$0,\"APPMAGE-INSTALLER-TA\"){print \$1; exit}")
v=$(lsblk -nrpo NAME,PARTLABEL "$d" | awk "\$2==\"var\"{print \$1; exit}")
M=$(mktemp -d); mount "$v" "$M" || { echo "mount failed" >&2; exit 2; }
( '"$1"' ); rc=$?
umount "$M"; rmdir "$M"
exit $rc'
}

# --- seed a coexist install ------------------------------------------
it_boot_installer "$N" --image-kind "$KIND" --fixture "$FIXTURE" --grow 56G
it_ensure_efibootmgr "$N"
FREE_BYTES="$(it_rpc "$N" listDisks '{}' | jq -r --arg s "$STABLE_ID" 'first(.[]|select(.stableId==$s)) | .estimatedFreeBytes')"
USE_FREE="$(it_coexist_take "$N" "$FREE_BYTES")"
it_run_install "$N" createCoexistPlan \
  "{\"stableId\":\"$STABLE_ID\",\"strategy\":{\"useFreeSpaceBytes\":$USE_FREE,\"shrink\":null},\"profile\":$PROFILE_JSON}"

it_log "[$N] dropping a sentinel into the installed /var"
with_var 'date -u +%s > "$M"/'"$SENTINEL_REL"'; sync'
with_var 'test -f "$M"/'"$SENTINEL_REL" || it_fail "[$N] could not write the sentinel"

RID="$(it_rpc "$N" listDisks '{}' | jq -r --arg s "$STABLE_ID" 'first(.[]|select(.stableId==$s)) | (.detectedOperatingSystems // []) | map(.name) | join(",")')"
echo "$RID" | grep -qi "AppMage" || it_warn "[$N] listDisks did not report AppMageOS on the target ($RID) -- createReinstallPlan uses its own partition-label detection, so continuing"

# --- reinstall: retain -----------------------------------------------
STALE="$(it_seed_stale_boot_entries "$N" 2)"
it_log "[$N] seeded stale AppMageOS NVRAM entries -> $STALE total; reinstall must collapse to 1"
it_run_install "$N" createReinstallPlan "{\"stableId\":\"$STABLE_ID\",\"mode\":\"retain\",\"profile\":$PROFILE_JSON}"
with_var 'test -f "$M"/'"$SENTINEL_REL" || it_fail "[$N] RETAIN reinstall wiped /var -- the sentinel is gone"
ENT="$(appmage_entry_count)"
[[ "$ENT" -eq 1 ]] || it_fail "[$N] expected exactly 1 AppMageOS NVRAM entry after retain reinstall, found $ENT"
it_log "[$N] retain: sentinel survived, single NVRAM entry"

# --- reinstall: reset ----------------------------------------------
it_seed_stale_boot_entries "$N" 2 >/dev/null
it_run_install "$N" createReinstallPlan "{\"stableId\":\"$STABLE_ID\",\"mode\":\"reset\",\"profile\":$PROFILE_JSON}"
if with_var 'test -f "$M"/'"$SENTINEL_REL" 2>/dev/null; then it_fail "[$N] RESET reinstall kept the old /var -- sentinel still there"; fi
ENT="$(appmage_entry_count)"
[[ "$ENT" -eq 1 ]] || it_fail "[$N] expected exactly 1 AppMageOS NVRAM entry after reset reinstall, found $ENT"
it_log "[$N] reset: /var remade, single NVRAM entry"

# --- confirm the end state boots -----------------------------------
it_log "[$N] === COLD BOOT (after reset reinstall) ==="
it_cold_boot "$N" || it_fail "[$N] reinstalled disk did not boot to graphical.target"
[[ "$IT_CB_INSTALLED" == "yes" ]] || it_fail "[$N] cold boot: installed marker missing"
it_capture_boot_menu "$N"
it_assert_boot_entry_first "$N"
it_assert_first_login "$N"

it_teardown "$N"
it_log "[$N] PASSED"
