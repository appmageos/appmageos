#!/usr/bin/env bash
set -euo pipefail
# End-to-end reinstall of a PROTECTED (encrypted var) install (TASK-910,
# disk-encryption-and-home-storage.md), on the shared installer-e2e harness.
# Needs a virtual TPM (local --tpm, or a remote-vm instance with one).
#
#   1. seed: coexist install with a TPM -> the var is LUKS2; a cold boot
#      unlocks it through the TPM, reaches the first login, and we leave a
#      sentinel in the installed /var.
#   2. reinstall KEEP (retain) with this computer's recovery key ALONE (no
#      account password): the plan keeps the account and says the kept drive
#      is encrypted; after it the sentinel is still there, the boot is silent
#      (TPM) and reaches the first login.
#   3. reinstall RESET: the plan replaces the encrypted drive (a new
#      container, a new recovery key); the sentinel is gone, the boot is silent,
#      the first login is reached.
#
# Steps 2 and 3 are also the same-version stick re-entry scenario
# (image-size-and-partition-layout.md §5.5): the stick and the install share the
# root PARTUUID (and, on release, the verity one). it_boot_installer
# --keep-target asserts the live root is on the stick, not the target
# (_it_assert_live_root_on_medium). Leave IT_UNPIN_TARGET_ROOT unset: setting
# it re-randomises the target's root PARTUUID first and hides a regression.
#
# Reinstall needs the root+var+xbootldr set, which only a coexist install
# makes (an erase install has no xbootldr), hence the windows fixture seed.
# The recovery key lives in shell variables only and reaches the guest over
# stdin (it_create_reinstall_plan_stdin); it is never printed or in argv.
#
# Usage: scripts/test-reinstall-encrypted-e2e.sh  (or: just test-installer-e2e reinstall-encrypted)
#   env APPMAGE_E2E_IMAGE_KIND=dev|release, APPMAGE_E2E_INSTANCE=<remote-vm instance>

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="$(it_instance_name reinstall-enc)"
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
FIXTURE=".runtime/fixtures/windows-coexist-base.qcow2"
[[ -f "$FIXTURE" ]] || it_fail "fixture missing: $FIXTURE"
STABLE_ID="APPMAGE-INSTALLER-TA"
SENTINEL=/var/lib/appmage/REINSTALL_SENTINEL
PROFILE_NOPW='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC"}'
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass","encrypt":true}'
KEY_RE='^[cbdefghijklnrtuv]{8}(-[cbdefghijklnrtuv]{8}){7}$'
guest() { it_sh "$N" "$1"; }
field() { sed -n "s/^$2=//p" <<<"$1" | head -n1; }
unlock_state() {
  guest '
echo "METHOD=$(sed -n "s/.*\"method\":\"\([a-z0-9]*\)\".*/\1/p" /run/appmage/var-unlock.json 2>/dev/null)"
python3 -c "import json;s=json.load(open(\"/var/lib/appmage/security/disk/state.json\"));print(\"ENCRYPTED=%s\"%s.get(\"encrypted\"))" 2>/dev/null
echo "USER=$(id -u e2euser 2>/dev/null)"
echo "SENTINEL=$([ -f '"$SENTINEL"' ] && cat '"$SENTINEL"' || echo none)"' 2>/dev/null || true
}
seal_fail() { RECOVERY_KEY=""; it_fail "$@"; }

# ── 1. protected coexist seed ───────────────────────────────────────────────
it_boot_installer "$N" --image-kind "$KIND" --fixture "$FIXTURE" --grow 56G --tpm
it_ensure_efibootmgr "$N"
FREE_BYTES="$(it_rpc "$N" listDisks '{}' | jq -r --arg s "$STABLE_ID" 'first(.[]|select(.stableId==$s)) | .estimatedFreeBytes')"
USE_FREE="$(it_coexist_take "$N" "$FREE_BYTES")"
it_rig_lock "$N" "plan and installation"  # a plan lasts ten minutes
PLAN="$(it_rpc "$N" createCoexistPlan "{\"stableId\":\"$STABLE_ID\",\"strategy\":{\"useFreeSpaceBytes\":$USE_FREE,\"shrink\":null},\"profile\":$PROFILE_JSON}")" \
  || it_fail "[$N] coexist plan failed"
[[ "$(jq -r '.encryption.enabled' <<<"$PLAN")" == true ]] || it_fail "[$N] a TPM machine's coexist plan is not encrypted: $(jq -c '.encryption' <<<"$PLAN")"
# The page never receives the key itself: the plan carries a one-time reveal reference
# (InstallerService depositRecoveryKey). The key is read back below from the installed
# system's root-only copy, into a variable only.
[[ "$(jq -r '(.recoveryKey | type) == "object" and (.recoveryKey.revealId | length) > 0 and .recoveryKey.mustBeSaved == true' <<<"$PLAN")" == true ]] \
  || it_fail "[$N] the coexist plan did not offer the recovery key to reveal: $(jq -c '.recoveryKey | if type == "object" then keys else type end' <<<"$PLAN")"
PLAN_ID="$(jq -r '.id' <<<"$PLAN")"; PLAN=""
it_execute_plan "$N" "$PLAN_ID"
it_cold_boot "$N" || seal_fail "[$N] the protected coexist install did not boot"
RECOVERY_KEY="$(it_sh "$N" 'cat /var/lib/appmage/security/disk/recovery-key' 2>/dev/null)"
[[ "$RECOVERY_KEY" =~ $KEY_RE ]] || seal_fail "[$N] the installed system has no well-formed stored recovery key"
S="$(unlock_state "$N")"
[[ "$(field "$S" METHOD)" == tpm2 && "$(field "$S" ENCRYPTED)" == True && -n "$(field "$S" USER)" ]] \
  || seal_fail "[$N] seed boot: expected a TPM unlock of an encrypted var with e2euser: $S"
it_assert_first_login "$N"
guest "date -u +%s > $SENTINEL && sync" || seal_fail "[$N] could not write the sentinel"
SENT="$(field "$(unlock_state "$N")" SENTINEL)"
it_log "[$N] seed: encrypted coexist install, TPM unlock, first login, sentinel $SENT"

# ── 2. reinstall keep, recovery key only ───────────────────────────────────
it_boot_installer "$N" --image-kind "$KIND" --keep-target
it_ensure_efibootmgr "$N"
ENC="$(it_rpc "$N" listDisks '{}' | jq -r --arg s "$STABLE_ID" 'first(.[]|select(.stableId==$s)) | .appmageVarEncrypted')"
[[ "$ENC" == true ]] || seal_fail "[$N] listDisks does not report the installed var as encrypted ($ENC)"
it_create_reinstall_plan_stdin "$N" "$STABLE_ID" retain recoveryKey "$PROFILE_NOPW" <<<"$RECOVERY_KEY"
jq -c '{operation, reinstallMode, keepsAccount, keptDriveEncrypted, encryption, hasKey: has("recoveryKey")}' <<<"$IT_PLAN_JSON" >&2
[[ "$(jq -r '.keepsAccount' <<<"$IT_PLAN_JSON")" == true ]] || seal_fail "[$N] keep plan does not keep the account"
[[ "$(jq -r '.keptDriveEncrypted' <<<"$IT_PLAN_JSON")" == true ]] || seal_fail "[$N] keep plan does not say the kept drive is encrypted"
[[ "$(jq -r 'has("recoveryKey")' <<<"$IT_PLAN_JSON")" == false ]] || seal_fail "[$N] a keep plan made a new recovery key"
it_execute_plan "$N" "$IT_PLAN_ID"
it_cold_boot "$N" || seal_fail "[$N] the kept install did not boot"
S="$(unlock_state "$N")"
[[ "$(field "$S" SENTINEL)" == "$SENT" ]] || seal_fail "[$N] KEEP lost the installed /var (sentinel: $(field "$S" SENTINEL))"
[[ "$(field "$S" METHOD)" == tpm2 && "$(field "$S" ENCRYPTED)" == True && -n "$(field "$S" USER)" ]] \
  || seal_fail "[$N] keep boot: expected a silent TPM unlock with the kept account: $S"
it_assert_first_login "$N"
it_log "[$N] keep (recovery key only): /var kept, silent unlock, first login"

# ── 3. reinstall reset: a new container ────────────────────────────────────
it_boot_installer "$N" --image-kind "$KIND" --keep-target
it_ensure_efibootmgr "$N"
it_rig_lock "$N" "plan and installation"  # a plan lasts ten minutes
PLAN="$(it_rpc "$N" createReinstallPlan "{\"stableId\":\"$STABLE_ID\",\"mode\":\"reset\",\"profile\":$PROFILE_JSON}")" \
  || seal_fail "[$N] reset plan failed"
jq -c '{operation, reinstallMode, replacesEncryptedDrive, encryption, hasKey: has("recoveryKey")}' <<<"$PLAN" >&2
[[ "$(jq -r '.replacesEncryptedDrive' <<<"$PLAN")" == true ]] || seal_fail "[$N] reset plan does not say it replaces the encrypted drive"
[[ "$(jq -r '.encryption.enabled' <<<"$PLAN")" == true ]] || seal_fail "[$N] reset plan on a TPM machine is not encrypted"
[[ "$(jq -r '(.recoveryKey | type) == "object" and (.recoveryKey.revealId | length) > 0' <<<"$PLAN")" == true ]] \
  || seal_fail "[$N] reset plan did not offer a new recovery key to reveal"
PLAN_ID="$(jq -r '.id' <<<"$PLAN")"; PLAN=""
it_execute_plan "$N" "$PLAN_ID"
it_cold_boot "$N" || seal_fail "[$N] the reset install did not boot"
NEW_KEY="$(it_sh "$N" 'cat /var/lib/appmage/security/disk/recovery-key' 2>/dev/null)"
[[ "$NEW_KEY" =~ $KEY_RE && "$NEW_KEY" != "$RECOVERY_KEY" ]] || { NEW_KEY=""; seal_fail "[$N] reset did not make a new recovery key"; }
NEW_KEY=""; RECOVERY_KEY=""
S="$(unlock_state "$N")"
[[ "$(field "$S" SENTINEL)" == none ]] || it_fail "[$N] RESET kept the old /var (sentinel still there)"
[[ "$(field "$S" METHOD)" == tpm2 && "$(field "$S" ENCRYPTED)" == True ]] || it_fail "[$N] reset boot: expected a silent TPM unlock: $S"
it_assert_first_login "$N"
it_log "[$N] reset: new container, /var remade, silent unlock, first login"

it_teardown "$N"
it_log "[$N] PASSED"
