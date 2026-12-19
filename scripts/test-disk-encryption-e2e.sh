#!/usr/bin/env bash
set -euo pipefail
# End-to-end whole-var encryption test (TASK-910,
# project/docs/architecture/specs/disk-encryption-and-home-storage.md §11),
# on the shared installer-e2e harness. Needs a dev image built with the
# TASK-910 changes and the vTPM tooling (`just instance create ... --tpm`,
# `just instance tpm clear`, cold-boot-vm.sh --tpm).
#
#   1. erase install on a VM with a TPM -> the var is LUKS2; a cold boot
#      unlocks silently through the TPM and reaches the desktop.
#   2. the TPM is cleared (a new, empty TPM) -> the next boot asks for the
#      recovery key; a wrong key is refused and asked again, the right one
#      boots; the first-boot service seals the TPM again and the following
#      boot is silent again.
#   3. the live USB booted with the installed disk attached never unlocks it:
#      no /dev/mapper/var, and the TPM slot does not open from a booted
#      system (the enter-initrd-only PCR signature, §5.3).
#   4. an install on a VM without a TPM is not encrypted and says why.
#
# The recovery key is read from the installed system's root-only copy into a
# shell variable and typed through the QEMU monitor's sendkey; it is never
# printed, logged or put in argv.
#
# Usage: scripts/test-disk-encryption-e2e.sh   (or: just test-disk-encryption-e2e [dev|release] [--instance <remote>])
#   env APPMAGE_E2E_IMAGE_KIND=dev|release (default dev)
#       APPMAGE_E2E_INSTANCE=<remote-vm instance>  run every case on that disposable
#         remote KVM VM (e.g. kvmtest) instead of local QEMU (scripts/lib/installer-e2e.sh)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
PROFILE_JSON='{"fullName":"E2E Test","username":"e2euser","computerName":"e2e-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass"}'
# Encryption is off unless asked for (TASK-933): the protected scenarios ask for it.
PROFILE_ENC_JSON="$(jq -c '. + {encrypt: true}' <<<"$PROFILE_JSON")"
it_require jq python3

unlock_state() {
  it_sh "$1" '
echo "MAPPER=$([ -b /dev/mapper/var ] && echo yes || echo no)"
echo "METHOD=$(sed -n "s/.*\"method\":\"\([a-z0-9]*\)\".*/\1/p" /run/appmage/var-unlock.json 2>/dev/null)"
echo "VARTYPE=$(blkid -p -s TYPE -o value "$(cryptsetup status var 2>/dev/null | sed -n "s/^ *device: *//p")" 2>/dev/null)"
python3 -c "import json;s=json.load(open(\"/var/lib/appmage/security/disk/state.json\"));print(\"ENCRYPTED=%s\"%s.get(\"encrypted\"));print(\"RESEALED=%s\"%s.get(\"firstBootResealDone\"));print(\"NOTICE=%s\"%s.get(\"resealNotice\",\"\"));print(\"REASON=%s\"%s.get(\"reason\",\"\"))" 2>/dev/null
# TOKENTPM: is the TPM2 slot sealed under the storage key this TPM has now ("current"),
# under another one ("other": a cleared or replaced TPM; it can never unlock), or missing.
dev="$(cryptsetup status var 2>/dev/null | sed -n "s/^ *device: *//p")"
[ -n "$dev" ] && cryptsetup luksDump --dump-json-metadata "$dev" 2>/dev/null | python3 -c "
import base64, json, sys
srk = open(\"/run/systemd/tpm2-srk-public-key.tpm2b_public\", \"rb\").read()[2:]
tokens = [t for t in json.load(sys.stdin).get(\"tokens\", {}).values() if t.get(\"type\") == \"systemd-tpm2\"]
seen = [\"current\" if srk and srk in base64.b64decode(t.get(\"tpm2_srk\") or \"\") else \"other\" for t in tokens]
print(\"TOKENTPM=%s\" % (\",\".join(seen) or \"none\"))
" 2>/dev/null
' 2>/dev/null || true
}

# A dev image may predate the working tree's re-seal code (TASK-910 §5.8): the installed
# system gets it before the recovery case, the way it_deploy_installer_code does for the
# live medium (whose root the install does not copy file by file).
deploy_disk_protection_code() {
  local name="$1" f
  [[ "$KIND" == dev ]] || return 0
  it_log "[$name] deploying working-tree disk-protection code into the installed system"
  for f in \
    /usr/lib/appmage/appmage_disk_protection.py:mkosi.extra/usr/lib/appmage/appmage_disk_protection.py \
    /usr/lib/appmage/appmage-disk-protection:mkosi.extra/usr/lib/appmage/appmage-disk-protection \
    /usr/lib/systemd/system/appmage-disk-protection-firstboot.service:mkosi.extra/usr/lib/systemd/system/appmage-disk-protection-firstboot.service
  do
    ( cd "$IT_ROOT_DIR" && just write --instance "$name" "${f%%:*}" "${f#*:}" ) >/dev/null \
      || it_fail "[$name] could not deploy ${f%%:*}"
  done
  it_sh "$name" 'chmod 0755 /usr/lib/appmage/appmage-disk-protection && systemctl daemon-reload' >/dev/null \
    || it_fail "[$name] could not activate the deployed disk-protection code"
}

field() { sed -n "s/^$2=//p" <<<"$1" | head -n1; }

# The TPM side of this boot, for comparing a recovery boot with the boot after
# it: PCR values (not secret), the LUKS tokens' TPM2 binding (no key material:
# the type, slots, PCR masks, bank and policy hash), the userspace measurement
# log and the unlock/re-seal journal.
tpm_snapshot() {
  it_sh "$1" '
for bank in sha1 sha256; do for pcr in 0 1 2 3 4 5 7 9 11 12 13 15; do
  echo "PCR $bank $pcr $(cat /sys/class/tpm/tpm0/pcr-$bank/$pcr 2>/dev/null)"
done; done
cat /run/appmage/var-unlock.json 2>/dev/null
dev="$(cryptsetup status var 2>/dev/null | sed -n "s/^ *device: *//p")"
cryptsetup luksDump --dump-json-metadata "$dev" 2>/dev/null | python3 -c "
import json, sys
for k, t in json.load(sys.stdin).get(\"tokens\", {}).items():
    print(\"TOKEN\", k, t.get(\"type\"), t.get(\"keyslots\"), \"pcrs=%s\" % t.get(\"tpm2-pcrs\"), \"bank=%s\" % t.get(\"tpm2-pcr-bank\"),
          \"pubkey_pcrs=%s\" % t.get(\"tpm2_pubkey_pcrs\"), \"policy=%s\" % t.get(\"tpm2-policy-hash\"), \"srk=%s\" % bool(t.get(\"tpm2_srk\")),
          \"pubkey=%s\" % (t.get(\"tpm2_pubkey\") or \"\")[:24])
"
echo "--- measure log"; tr "\036" "\n" </run/log/systemd/tpm2-measure.log 2>/dev/null | sed -n "s/.*\"pcr\":\([0-9]*\).*\"string\":\"\([^\"]*\)\".*/pcr\1 \2/p"
echo "--- journal"; journalctl -b --no-pager -o cat -u appmage-initrd-var-unlock -u appmage-disk-protection-firstboot -u systemd-tpm2-setup-early -u systemd-tpm2-setup 2>/dev/null | tail -n 40
' 2>/dev/null || true
}

# ── 1. protected erase install, silent unlock ────────────────────────────────
N="$(it_instance_name encrypt)"
it_boot_installer "$N" --image-kind "$KIND" --blank-target 40G --tpm
it_ensure_efibootmgr "$N"
DISKS="$(it_rpc "$N" listDisks '{}')"
STABLE_ID="$(echo "$DISKS" | jq -r '[.[] | select(.eligible and .stableId and .size >= (40*1000*1000*1000))][0].stableId // empty')"
[[ -n "$STABLE_ID" ]] || it_fail "[$N] no eligible target disk: $DISKS"

# "What comes with you" on an encrypted install (scripts/lib/installer-e2e.sh it_carry_seed ...).
it_carry_seed "$N"
it_create_plan_carry "$N" createErasePlan "{\"stableId\":\"$STABLE_ID\",\"profile\":$PROFILE_ENC_JSON}"
PLAN="$IT_PLAN_JSON"
[[ "$(jq -r '.encryption.enabled' <<<"$PLAN")" == "true" ]] || it_fail "[$N] a TPM machine's plan is not encrypted: $(jq -c '.encryption' <<<"$PLAN")"
it_execute_plan "$N" "$(jq -r '.id' <<<"$PLAN")"
it_assert_carry_live_clean "$N"
TARGET_DEV="$(it_target_device "$N" "$STABLE_ID")"
VARTYPE="$(it_sh "$N" "blkid -p -s TYPE -o value \$(lsblk -lnpo NAME,PARTLABEL $TARGET_DEV | awk '\$2==\"var\"{print \$1}')")"
[[ "$VARTYPE" == "crypto_LUKS" ]] || it_fail "[$N] the installed var is '$VARTYPE', not LUKS"
it_log "[$N] the installed var is LUKS2"

it_cold_boot "$N" || it_fail "[$N] the protected install did not boot to the desktop"
STATE="$(unlock_state "$N")"
[[ "$(field "$STATE" METHOD)" == "tpm2" ]] || it_fail "[$N] first boot did not unlock through the TPM: $STATE"
[[ "$(field "$STATE" ENCRYPTED)" == "True" ]] || it_fail "[$N] state.json does not say encrypted: $STATE"
[[ "$(field "$STATE" RESEALED)" == "True" ]] || it_fail "[$N] firstBootResealDone not set after a TPM unlock: $STATE"
[[ "$(field "$STATE" TOKENTPM)" == "current" ]] || it_fail "[$N] the TPM2 slot is not sealed to this TPM: $STATE"
it_log "[$N] silent TPM unlock OK"
it_assert_first_login "$N"
it_assert_carry_over "$N"
deploy_disk_protection_code "$N"
# The root-only copy, into a variable only.
RECOVERY_KEY="$(it_sh "$N" 'cat /var/lib/appmage/security/disk/recovery-key' 2>/dev/null)"
[[ "$RECOVERY_KEY" =~ ^[cbdefghijklnrtuv]{8}(-[cbdefghijklnrtuv]{8}){7}$ ]] || it_fail "[$N] the stored recovery key is missing or malformed"

# ── 2. cleared TPM: recovery prompt, wrong key, right key, re-seal ──────────
it_stop "$N"
it_tpm_clear "$N"
# This boot stops at the recovery prompt: the cold boot waits for the desktop
# in the background (its own deadline, about three minutes) while the keys are
# typed here.
( it_cold_boot "$N" ) &
waiter=$!
sleep 75   # firmware, systemd-boot, kernel, initrd and the 20 s TPM attempt
it_log "[$N] typing a wrong key, then the right one"
it_console_type "$N" <<<"cccccccc-cccccccc-cccccccc-cccccccc-cccccccc-cccccccc-cccccccc-cccccccc"
sleep 8
it_console_type "$N" <<<"$RECOVERY_KEY"
wait "$waiter" || it_fail "[$N] the recovery key did not boot the system"
STATE="$(unlock_state "$N")"
[[ "$(field "$STATE" METHOD)" == "recovery" ]] || it_fail "[$N] expected a recovery-key unlock: $STATE"
[[ "$(field "$STATE" NOTICE)" == "done" ]] || it_fail "[$N] the TPM was not sealed again after the recovery boot: $STATE"
# "done" alone is not proof: the old slot (sealed to the TPM before the clear) once stayed
# while the re-seal reported success (2026-12-17). Exactly one slot, sealed to this TPM;
# the silent boot below is the real proof.
[[ "$(field "$STATE" TOKENTPM)" == "current" ]] || it_fail "[$N] after the re-seal the TPM2 slot is not sealed to this TPM: $STATE"
WRONG="$(it_sh "$N" 'journalctl -b -t appmage-boot-timing --no-pager -o cat 2>/dev/null | grep -c var-unlock-start' 2>/dev/null || true)"
it_log "[$N] recovery prompt + re-seal OK (unlock attempts this boot: ${WRONG:-?})"
RECOVERY_SNAPSHOT="$(tpm_snapshot "$N")"
printf '%s\n' "$RECOVERY_SNAPSHOT" | sed 's/^/  recovery boot: /' >&2
if ! it_cold_boot "$N"; then
  # The re-sealed slot did not open: if the prompt is up, open it with the key
  # and show what differs between the boot that sealed and this one.
  it_warn "[$N] the boot after the re-seal stopped; typing the key to see why"
  it_console_type "$N" <<<"$RECOVERY_KEY"
  if it_wait_graphical "$N" 60; then
    diff <(printf '%s\n' "$RECOVERY_SNAPSHOT") <(tpm_snapshot "$N") >&2 || true
  fi
  it_fail "[$N] the boot after the re-seal did not reach the desktop"
fi
[[ "$(field "$(unlock_state "$N")" METHOD)" == "tpm2" ]] || it_fail "[$N] the boot after the re-seal was not silent"
it_log "[$N] silent again after the re-seal"
it_assert_first_login "$N"

# ── 3. the live USB never unlocks the installed disk ─────────────────────────
it_boot_installer "$N" --image-kind "$KIND" --keep-target
LIVE="$(it_sh "$N" '
part="$(lsblk -lnpo NAME,PARTLABEL,FSTYPE | awk "\$2==\"var\" && \$3==\"crypto_LUKS\"{print \$1}" | head -n1)"
echo "MAPPER=$([ -b /dev/mapper/var ] && echo yes || echo no)"
echo "PART=$part"
if [ -n "$part" ] && systemd-cryptsetup attach e2e-live-probe "$part" - tpm2-device=auto,headless=yes >/dev/null 2>&1; then
  echo UNSEALED=yes; systemd-cryptsetup detach e2e-live-probe >/dev/null 2>&1
else
  echo UNSEALED=no
fi')"
[[ -n "$(field "$LIVE" PART)" ]] || it_fail "[$N] the live session does not see the installed LUKS var: $LIVE"
[[ "$(field "$LIVE" MAPPER)" == "no" ]] || it_fail "[$N] the live boot unlocked the installed var"
[[ "$(field "$LIVE" UNSEALED)" == "no" ]] || it_fail "[$N] a booted live system unsealed the TPM slot (phase restriction missing)"
it_log "[$N] live USB can't unlock the installed disk"
RECOVERY_KEY=""
it_teardown "$N"

# ── 4. no TPM: not encrypted, and it says why ───────────────────────────────
N="$(it_instance_name noencrypt)"
it_boot_installer "$N" --image-kind "$KIND" --blank-target 40G
it_ensure_efibootmgr "$N"
DISKS="$(it_rpc "$N" listDisks '{}')"
STABLE_ID="$(echo "$DISKS" | jq -r '[.[] | select(.eligible and .stableId and .size >= (40*1000*1000*1000))][0].stableId // empty')"
it_rig_lock "$N" "plan and installation"  # a plan lasts ten minutes
PLAN="$(it_rpc "$N" createErasePlan "{\"stableId\":\"$STABLE_ID\",\"profile\":$PROFILE_JSON}")" || it_fail "[$N] plan failed"
[[ "$(jq -c '.encryption' <<<"$PLAN")" == '{"available":false,"enabled":false,"reason":"no-tpm"}' ]] \
  || it_fail "[$N] a machine without a TPM got: $(jq -c '.encryption' <<<"$PLAN")"
[[ "$(jq -r 'has("recoveryKey")' <<<"$PLAN")" == "false" ]] || it_fail "[$N] an unencrypted plan made a recovery key"
it_execute_plan "$N" "$(jq -r '.id' <<<"$PLAN")"
it_cold_boot "$N" || it_fail "[$N] the unprotected install did not boot"
STATE="$(unlock_state "$N")"
[[ "$(field "$STATE" MAPPER)" == "no" && "$(field "$STATE" ENCRYPTED)" == "False" && "$(field "$STATE" REASON)" == "no-tpm" ]] \
  || it_fail "[$N] the unprotected install's state is wrong: $STATE"
it_log "[$N] no-TPM install is not encrypted (reason no-tpm)"
it_assert_first_login "$N"
it_teardown "$N"

it_log "disk encryption e2e PASSED"
