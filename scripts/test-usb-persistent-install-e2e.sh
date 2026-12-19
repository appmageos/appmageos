#!/usr/bin/env bash
set -euo pipefail
# End-to-end "Keep using this USB drive" (persistent live media) test --
# the actual USB-persistent-install feature (CreatePortablePlan /
# ExecutePlan -> apply_portable_profile in appmage-installerd.py, docs at
# project/docs/user/getting-started/persistent-usb.md). Unlike
# erase/coexist/reinstall, there is no separate target disk: the plan
# grows /var and marks the BOOT MEDIUM ITSELF installed, in place.
#
# What this confirms, in order:
#   1. installed.json is written for real (not a test-only touch) and
#      system mode flips live -> installed.
#   2. the SAME disk reboots cleanly with that state durable (the account
#      created, installed.json still present, mode still "installed").
#   3. appmage-os-update-check.timer -- disabled on live media -- is
#      enabled once installed.
#   4. because the release image already carries the full A/B
#      root+verity layout baked in at build time (never erased or
#      reformatted by the portable-persist path), the delta-upgrade
#      pipeline treats this system exactly like a disk install: stages a
#      real release, reboots, and activates it via the same
#      lowercase-UKI bootctl set-oneshot mechanism proven on erase/
#      coexist/reinstall installs.
#
# Usage: scripts/test-usb-persistent-install-e2e.sh
#   env APPMAGE_E2E_IMAGE_KIND=dev|release  (default release -- portable
#     persistence only exercises anything interesting for the delta
#     pipeline on a real A/B verity image; dev has no root-B/verity at all)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

N=portable
KIND="${APPMAGE_E2E_IMAGE_KIND:-release}"
PROFILE_JSON='{"fullName":"USB Persist Test","username":"usbuser","computerName":"usb-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"usbtestpass1"}'
RCTL="/usr/lib/appmage/appmage-rootctl"

# Delta-upgrade smoke test config (step 4) -- same FROM/TO convention as
# test-upgrade-e2e.sh. FROM is whatever this KIND's own booted version is
# (0.2.0); TO (0.2.1) must already be packaged in dist/public/updates
# (scripts/package-os-update.sh) -- this script doesn't repackage it.
TO="${APPMAGE_UPDATE_TO:-0.2.1}"
UPD_DIR="$ROOT_DIR/dist/public/updates"
SERVE_PORT=8098
SERVE_ROOT="$ROOT_DIR/.runtime/portable-upd-serve-root"

_serve() {
  [[ -f "$UPD_DIR/releases/$TO/manifest.json" ]] || { it_warn "[$N] no packaged $TO update artifacts under $UPD_DIR -- skipping the delta-upgrade smoke test"; return 1; }
  ( pgrep -f "http.server $SERVE_PORT" >/dev/null && return 0 ) || true
  mkdir -p "$SERVE_ROOT/artifacts"
  ln -sfn "$ROOT_DIR/dist/public" "$SERVE_ROOT/artifacts/public"
  setsid nohup python3 -m http.server "$SERVE_PORT" --bind 0.0.0.0 --directory "$SERVE_ROOT" \
    > "$ROOT_DIR/.runtime/portable-upd-httpd.log" 2>&1 < /dev/null &
  disown
  for _ in $(seq 1 10); do
    curl -sf "http://127.0.0.1:$SERVE_PORT/artifacts/public/updates/channels/stable.json" >/dev/null 2>&1 && return 0
    sleep 1
  done
  it_fail "[$N] local artifact server did not come up"
}

_status() { it_sh "$N" "$RCTL system-update-status 2>/dev/null" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get("state",""))' 2>/dev/null; }
_mode()   { it_sh "$N" "$RCTL system-update-status 2>/dev/null" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d.get("mode",""))' 2>/dev/null; }
_running_version() { it_sh "$N" 'grep ^IMAGE_VERSION= /etc/os-release | cut -d= -f2 | tr -d "\""' | tr -d '[:space:]'; }

_wait_state() {
  local want="$1" ticks="$2"; shift 2
  local s
  for i in $(seq 1 "$ticks"); do
    s="$(_status)"
    echo "==>   [$i] state=$s"
    [[ "$s" == "$want" ]] && return 0
    for f in "$@"; do [[ "$s" == "$f" ]] && { echo "state=$s"; return 1; }; done
    sleep 5
  done
  echo "timeout at state=$s"; return 1
}

# ---------------------------------------------------------------------
it_boot_installer "$N" --image-kind "$KIND"
it_ensure_efibootmgr "$N"

it_log "[$N] confirming portable persistence is offered on this live medium"
STATUS="$(it_rpc "$N" getStatus '{}')"
echo "$STATUS"
echo "$STATUS" | grep -q '"portableSetupAvailable": true' || it_fail "[$N] portable setup not offered on this live medium"
echo "$STATUS" | grep -q '"mode": "live"' || it_fail "[$N] expected mode=live before persisting"

it_run_install "$N" createPortablePlan "{\"profile\":$PROFILE_JSON}"

it_log "[$N] === step 1: installed.json written for real, mode flips ==="
it_sh "$N" 'test -f /var/lib/appmage/provisioning/installed.json && cat /var/lib/appmage/provisioning/installed.json' \
  || it_fail "[$N] installed.json missing after portable persist"
[[ "$(_mode)" == "installed" ]] || it_fail "[$N] mode did not flip to installed after persisting"
it_log "[$N] installed.json present, mode=installed"

it_log "[$N] === step 2: reboot the SAME disk in place -- state must survive ==="
( cd "$ROOT_DIR" && just run --instance "$N" -- "systemctl reboot" ) >/dev/null 2>&1 || true
sleep 10
it_wait_graphical "$N" 90 || it_fail "[$N] did not come back after the persist reboot"
it_sh "$N" 'test -f /var/lib/appmage/provisioning/installed.json' \
  || it_fail "[$N] installed.json did not survive the reboot"
[[ "$(_mode)" == "installed" ]] || it_fail "[$N] mode reverted to live after reboot"
it_sh "$N" 'id usbuser >/dev/null 2>&1' || it_fail "[$N] the account created during persist did not survive the reboot"
it_log "[$N] state survived: installed.json present, mode=installed, account exists"

it_log "[$N] === step 3: update-check timer enabled now that this is installed ==="
it_sh "$N" 'systemctl is-enabled appmage-os-update-check.timer' | grep -q enabled \
  || it_fail "[$N] appmage-os-update-check.timer is not enabled on this persisted install"

FROM="$(_running_version)"
it_log "[$N] running version after persist: $FROM"

if _serve; then
  it_log "[$N] === step 4: delta-upgrade smoke test against the persisted install ($FROM -> $TO) ==="
  # Same test-only override-file seed as test-upgrade-e2e.sh -- see its
  # _boot_clone() for why this doesn't go through Root1.SetPortalUrl
  # (polkit auth_admin, no agent in a headless VM).
  it_sh "$N" "
mkdir -p /var/lib/appmage/config
echo '{\"schemaVersion\":1,\"url\":\"http://10.0.2.2:${SERVE_PORT}\"}' > /var/lib/appmage/config/portal-url-override.json
" >/dev/null

  it_sh "$N" "$RCTL system-update-check" | grep -q '"state": "AVAILABLE"' || it_fail "[$N] update not offered to the persisted install"
  it_sh "$N" "$RCTL system-update-start" | grep -q '"ok": true' || it_fail "[$N] start failed"
  _wait_state READY_TO_RESTART 180 FAILED CANCELLED || it_fail "[$N] did not reach READY_TO_RESTART"
  it_log "[$N] rebooting to activate the staged release"
  ( cd "$ROOT_DIR" && just run --instance "$N" -- "systemctl reboot" ) >/dev/null 2>&1 || true
  sleep 10
  it_wait_graphical "$N" 90 || it_fail "[$N] did not come back after the update-activation reboot"
  RUNNING="$(_running_version)"
  [[ "$RUNNING" == "$TO" ]] || it_fail "[$N] persisted install did not activate the staged release (running $RUNNING, wanted $TO)"
  it_log "[$N] persisted install correctly activated $TO"
else
  it_log "[$N] delta-upgrade smoke test skipped (no packaged $TO artifacts) -- steps 1-3 still PASS"
fi

it_teardown "$N"
it_log "[$N] PASSED"
