#!/usr/bin/env bash
set -euo pipefail
# End-to-end "install onto this USB" (persistent portable media) path:
# boot the live USB (removable), run createPortablePlan + executePlan
# in place, TIME it (this step regressed from ~2s to tens of seconds as
# live-session state grew -- TASK-058 / the commit_var_to_disk rsync),
# reboot the same medium, and confirm the persist actually stuck: the
# created user survives, the appmage live account is locked, the
# portable-usb-mode marker is set, and a sentinel written before reboot
# is still there.
#
# Usage: scripts/test-portable-persist-e2e.sh
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default dev)
#       IT_PORTABLE_MAX_SECONDS  soft budget for the persist step (default 30)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N="$(it_instance_name portable)"
KIND="${APPMAGE_E2E_IMAGE_KIND:-dev}"
BUDGET="${IT_PORTABLE_MAX_SECONDS:-30}"
PROFILE_JSON='{"fullName":"E2E Portable","username":"e2euser","computerName":"e2e-portable","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"e2etestpass"}'
guest() { it_sh "$N" "$1"; }

it_boot_installer "$N" --image-kind "$KIND" --blank-target 8G
it_ensure_efibootmgr "$N"

it_rpc "$N" getStatus '{}' | grep -q '"portableSetupAvailable": true' \
  || it_fail "[$N] portableSetupAvailable is not true"

# Drop a sentinel into the live /var and /home BEFORE the persist, so we
# can prove the flush carried real live-session state across.
guest 'mkdir -p /var/lib/appmage && date -u +%s > /var/lib/appmage/PORTABLE_SENTINEL && sync'

it_log "[$N] createPortablePlan + executePlan (timed -- this is the step that regressed)"
T0=$(date +%s)
# The portable USB keeps the live files in place; the sign-in, Wi-Fi and region still carry
# (scripts/lib/installer-e2e.sh it_carry_seed ... it_assert_carry_over --portable).
it_carry_seed "$N"
it_create_plan_carry "$N" createPortablePlan "{\"profile\":$PROFILE_JSON}"
it_execute_plan "$N" "$IT_PLAN_ID"
it_assert_carry_live_clean "$N"
[[ "$(jq -c '.encryption' <<<"$IT_PLAN_JSON")" == '{"available":false,"enabled":false,"reason":"portable"}' ]] \
  || it_fail "[$N] a portable plan must be plain: $(jq -c '.encryption' <<<"$IT_PLAN_JSON")"
[[ "$(jq -r 'has("recoveryKey")' <<<"$IT_PLAN_JSON")" == false ]] || it_fail "[$N] a portable plan made a recovery key"
T1=$(date +%s)
ELAPSED=$((T1 - T0))

it_log "[$N] persist wall time: ${ELAPSED}s (budget ${BUDGET}s)"
it_log "[$N] per-step breakdown (from the journal):"
guest 'journalctl -u appmage-installerd.service --no-pager -o cat 2>/dev/null | grep "portable-setup:" || echo "(no timing lines)"'
if [[ "$ELAPSED" -gt "$BUDGET" ]]; then
  it_warn "[$N] persist took ${ELAPSED}s (> ${BUDGET}s budget) -- see the per-step breakdown above"
fi

it_reboot "$N"

it_log "[$N] verifying the persist stuck after reboot"
guest "id e2euser"          || it_fail "[$N] created user 'e2euser' missing after reboot"
guest "test -e /var/lib/appmage/provisioning/portable-usb-mode" || it_fail "[$N] portable-usb-mode marker missing"
guest "test -e /var/lib/appmage/provisioning/installed.json -o -e /var/lib/appmage/provisioning/portable.json" \
  || it_fail "[$N] no installed/portable provisioning marker after reboot"
guest "test -f /var/lib/appmage/PORTABLE_SENTINEL" || it_fail "[$N] pre-persist /var sentinel did not survive the flush+reboot"
PLAIN="$(guest 'echo "MAPPER=$([ -b /dev/mapper/var ] && echo yes || echo no) VARFS=$(findmnt -n -o FSTYPE /var)"; btrfs subvolume show /var/home/e2euser.homedir >/dev/null 2>&1 && echo HOMESUBVOL=yes || echo HOMESUBVOL=no; homectl inspect e2euser 2>/dev/null | sed -n "s/^ *Storage: */STORAGE=/p"')"
it_log "[$N] stick after reboot: $(tr '\n' ' ' <<<"$PLAIN")"
grep -q "MAPPER=no" <<<"$PLAIN" || it_fail "[$N] the portable stick's var is encrypted: $PLAIN"
grep -q "HOMESUBVOL=yes" <<<"$PLAIN" || it_fail "[$N] the first home is not a btrfs subvolume: $PLAIN"
it_assert_first_login "$N"
it_assert_carry_over "$N" --portable
# App Center on the fresh install: every type lists, one app per Box type installs (password on stdin).
jq -r .password <<<"$PROFILE_JSON" | it_assert_app_center "$N" e2euser
HOST="$(guest 'hostnamectl --static' | tr -d '[:space:]')"
[[ "$HOST" == "e2e-portable" ]] || it_warn "[$N] hostname is '$HOST', expected 'e2e-portable'"
guest 'passwd -S appmage | grep -qE " L | LK "' && it_log "[$N] appmage live account is locked" \
  || it_warn "[$N] appmage live account not shown as locked (passwd -S: $(guest 'passwd -S appmage'))"

it_teardown "$N"
it_log "[$N] PASSED (persist ${ELAPSED}s)"
