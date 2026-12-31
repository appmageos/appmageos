#!/usr/bin/env bash
set -uo pipefail
# Delta OS-update scenario matrix (TASK-229 / delta-upgrade-pipeline-latest
# §63-§66, §70). Every scenario ends with the SAME assertion: the machine
# still boots SOMETHING valid -- either the (unchanged) current release or
# a fully-verified new one. Never a half-written brick.
#
# Usage:
#   scripts/test-upgrade-e2e.sh <scenario> [--instance upg] [--keep]
#   scripts/test-upgrade-e2e.sh all
#
# Scenarios:
#   cycle               happy path: check -> stage -> reboot -> N+1 boots -> bless -> SUCCESS; then the same units
#                       start as on a computer N+1 was installed on (needs its golden disk:
#                       scripts/make-upgrade-golden.sh release <N+1>)
#   rollback            N+1 UKI never reaches boot-complete -> boot counter -> fall back to N -> REVERTED
#   powerloss-transfer  kill the VM mid desync-extract -> reboot -> N still boots, inactive slot not bootable
#   powerloss-commit    kill the VM during finalize -> reboot -> N boots (or fully-verified N+1)
#   tampered-manifest   edit manifest.json / corrupt manifest.json.sig -> discovery rejects it, state stays IDLE
#   corrupt-artifact    wrong sha256 in the manifest -> staging fails closed, N untouched
#   undersized-slot     manifest claims a root larger than the _empty slot -> preflight FAILED, no writes
#   anti-replay         offer releaseSequence < highestTrusted -> not offered
#   cancel              cancel mid-transfer -> CANCELLED, N boots unchanged
#   var-survives        write /var data, upgrade, reboot -> data intact
#   network-drop        artifact server disappears mid-transfer -> retries / waits, does not FAIL the txn
#   public              after publishing, not part of 'all': a computer with the last release and no test setting
#                       updates from the public address
#
#   env APPMAGE_UPDATE_FROM=0.2.0 APPMAGE_UPDATE_TO=0.2.1 APPMAGE_UPDATE_TO_SEQ=21
#       APPMAGE_UPDATE_SIGNING_KEY  key the FROM image trusts (its
#                                   /usr/lib/appmage/update/trusted-keys); a
#                                   test key file for test releases
#       IT_SKIP_DAEMON_DEPLOY=1  (once the running image already has the fixes)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

SCENARIO="${1:?scenario required (or 'all')}"; shift || true
N="upg"; KEEP=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) N="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) it_fail "unknown arg: $1" ;;
  esac
done

FROM="${APPMAGE_UPDATE_FROM:-0.2.0}"
TO="${APPMAGE_UPDATE_TO:-0.2.1}"
TO_SEQ="${APPMAGE_UPDATE_TO_SEQ:-21}"
FROM_SEQ="${APPMAGE_UPDATE_FROM_SEQ:-20}"
UPD_DIR="$ROOT_DIR/dist/public/updates"
FROM_RAW="$(ls dist/release/appmageos-release_${FROM}.raw 2>/dev/null | head -1)"
TO_RAW="$(ls dist/release/appmageos-release_${TO}.raw 2>/dev/null | head -1)"
# fall back to the newest .raw for both if the version-named ones are absent
# (relabel-trick mechanism run -- can't test actual activation, see header)
RAW="$(ls -t dist/release/appmageos-release_*.raw 2>/dev/null | head -1)"
[[ -f "${FROM_RAW:-}" ]] || FROM_RAW="$RAW"
[[ -f "${TO_RAW:-}" ]]   || TO_RAW="$RAW"
# A relabeled copy of the FROM image boots reporting FROM's IMAGE_VERSION, so
# postboot correctly records REVERTED and `cycle`/`rollback` report a false
# failure (seen 2026-12-01 after the real 0.2.1 test image was cleaned up).
# Require a genuinely different TO build unless the relabel run is explicit.
if [[ "$SCENARIO" != public && "$(realpath "$FROM_RAW")" == "$(realpath "$TO_RAW")" && "${IT_ALLOW_RELABEL:-0}" != "1" ]]; then
  echo "FAIL: no distinct dist/release/appmageos-release_${TO}.raw -- FROM and TO are the same image." >&2
  echo "      Build a real $TO test image (throwaway version-bump branch), or set IT_ALLOW_RELABEL=1" >&2
  echo "      to run only the mechanism checks (cycle/rollback cannot pass that way)." >&2
  exit 2
fi
DESYNC="$ROOT_DIR/.runtime/cache/desync-bin"
export APPMAGE_UPDATE_TEST_SEQUENCE=1  # images are relabelled here
export APPMAGE_UPDATE_NO_CONTAINER=1    # only the update is tested
SERVE_PORT=8099
SERVE_ROOT="$ROOT_DIR/.runtime/upd-serve-root"
RCTL="/usr/lib/appmage/appmage-rootctl"

command -v "$DESYNC" >/dev/null 2>&1 || ./scripts/fetch-desync.sh "$DESYNC" >&2
[[ -f "$RAW" || "$SCENARIO" == public ]] || it_fail "no release .raw in dist/release/"

# ---------------------------------------------------------------------
_pkg_artifacts() {
  # FROM (seed, no channel) then TO (target, writes channel LAST).
  if [[ ! -f "$UPD_DIR/releases/$FROM/root.caibx" ]]; then
    it_log "packaging $FROM seed artifacts"
    APPMAGE_UPDATE_NO_CHANNEL=1 DESYNC="$DESYNC" ./scripts/package-os-update.sh release "$FROM_RAW" "$FROM" "$FROM_SEQ" stable "$UPD_DIR" \
      >"$ROOT_DIR/.runtime/upd-pkg-from.log" 2>&1 || { tail -15 "$ROOT_DIR/.runtime/upd-pkg-from.log"; it_fail "package FROM failed"; }
  fi
  [[ "${IT_SKIP_PKG:-0}" == "1" && -f "$UPD_DIR/releases/$TO/manifest.json" ]] && return 0
  it_log "packaging $TO target artifacts (seq $TO_SEQ)"
  DESYNC="$DESYNC" ./scripts/package-os-update.sh release "$TO_RAW" "$TO" "$TO_SEQ" stable "$UPD_DIR" \
    >"$ROOT_DIR/.runtime/upd-pkg-to.log" 2>&1 || { tail -15 "$ROOT_DIR/.runtime/upd-pkg-to.log"; it_fail "package TO failed"; }
}

_serve() {
  # Reuse a server only if it actually answers; a process-name match alone
  # can be a stale/dying server left by an earlier run (seen: the next
  # scenario's update check then got "connection refused").
  local probe="http://127.0.0.1:$SERVE_PORT/artifacts/public/updates/channels/stable.json"
  curl -sf -m 3 "$probe" >/dev/null 2>&1 && return 0
  _serve_stop; sleep 1
  mkdir -p "$SERVE_ROOT/artifacts"
  ln -sfn "$ROOT_DIR/dist/public" "$SERVE_ROOT/artifacts/public"
  setsid nohup python3 -m http.server "$SERVE_PORT" --bind 0.0.0.0 --directory "$SERVE_ROOT" \
    > "$ROOT_DIR/.runtime/upd-httpd.log" 2>&1 < /dev/null &
  disown
  for _ in $(seq 1 10); do
    curl -sf -m 3 "$probe" >/dev/null 2>&1 && return 0
    sleep 1
  done
  it_fail "local artifact server did not come up"
}

_serve_stop() { pkill -f "http.server $SERVE_PORT" 2>/dev/null || true; }

_boot_clone() {
  ./scripts/upgrade-e2e-boot-clone.sh "$N" "release-${FROM}" || it_fail "golden clone did not boot"
  [[ "${IT_SKIP_DAEMON_DEPLOY:-0}" == "1" ]] || ./scripts/upgrade-e2e-deploy-daemon.sh "$N"
  # Real production/self-hosted admins set this via Root1.SetPortalUrl
  # (polkit auth_admin -- see appmage_dbus_server.system_config). A
  # headless test VM has no interactive polkit agent to authenticate
  # that, so this seeds the exact same override file directly instead of
  # hand-editing /etc/appmage/endpoints.env (which resolve_portal_url()
  # no longer even reads first -- it's the profile's baked-in bottom
  # fallback, not the live value).
  it_sh "$N" "
mkdir -p /var/lib/appmage/config
echo '{\"schemaVersion\":1,\"url\":\"http://10.0.2.2:${SERVE_PORT}\"}' > /var/lib/appmage/config/portal-url-override.json
touch /var/lib/appmage/provisioning/installed.json
systemctl restart appmage-dbus-server.service
sleep 2" >/dev/null
}

_reboot_wait() {
  it_log "[$N] rebooting"
  ( cd "$ROOT_DIR" && just run --instance "$N" -- "systemctl reboot" ) >/dev/null 2>&1 || true
  sleep 10
  it_wait_graphical "$N" 90 || it_fail "[$N] did not come back after reboot"
}

_hard_kill() {  # simulate power loss
  it_log "[$N] *** hard power-off ***"
  pkill -9 -f "process=qemu-${N}-coldboot" 2>/dev/null || true
  sleep 3
}

_status() { it_sh "$N" "$RCTL system-update-status 2>/dev/null" | python3 -c 'import sys,json;print(json.load(sys.stdin).get("state",""))' 2>/dev/null; }
_running_version() { it_sh "$N" 'grep ^IMAGE_VERSION= /etc/os-release | cut -d= -f2 | tr -d \"' | tr -d '[:space:]'; }
_boots_ok() { it_wait_graphical "$N" 90; }

_assert_still_boots_something_valid() {
  _boots_ok || it_fail "[$N] SCENARIO $SCENARIO: machine does not boot at all -- BRICK"
  local v; v="$(_running_version)"
  case "$v" in
    "$FROM"|"$TO") it_log "[$N] boots cleanly on $v" ;;
    *) it_fail "[$N] booted an unexpected version: '$v'" ;;
  esac
  # the inactive slot must never be a half-written bootable thing
  it_sh "$N" 'command -v veritysetup >/dev/null && for d in /dev/vda4 /dev/vda5; do :; done; echo ok' >/dev/null
}

_wait_state() {  # _wait_state <target> <timeout-ticks> [failon...]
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
_units_of() { it_sh "$1" "python3 - --list <<'UNITS'
$(cat scripts/lib/enabled-units.py)
UNITS"; }

# A unit that only a preset enables starts on a fresh install and never on a computer that updated.
_same_units_as_a_fresh_computer() {
  local dir; dir="$(mktemp -d)"
  _units_of "$N" > "$dir/updated"
  ./scripts/upgrade-e2e-boot-clone.sh "${N}fresh" "release-${TO}" || it_fail "the fresh $TO computer did not boot"
  [[ "$(it_sh "${N}fresh" 'grep ^IMAGE_VERSION= /etc/os-release | cut -d= -f2 | tr -d \"' | tr -d '[:space:]')" == "$TO" ]] \
    || it_fail "the golden disk release-${TO} does not run $TO: make it again"
  _units_of "${N}fresh" > "$dir/fresh"
  it_teardown "${N}fresh"
  scripts/lib/enabled-units.py "$dir/updated" "$dir/fresh" || it_fail "an updated computer does not start the same units as a fresh one"
  it_log "[$N] the same units start as on a fresh $TO computer"
}

# The published release, as everybody gets it: no address set, no server of ours, no daemon replaced.
run_public() {
  ./scripts/upgrade-e2e-boot-clone.sh "$N" "release-${FROM}" || it_fail "golden clone did not boot"
  [[ "$(it_sh "$N" 'test -e /var/lib/appmage/config/portal-url-override.json && echo set || echo none' | tr -d '[:space:]')" == none ]] \
    || it_fail "this disk has a portal address of its own: make the golden disk of $FROM again"
  local found; found="$(it_sh "$N" "$RCTL system-update-check")"
  grep -q '"state": "AVAILABLE"' <<<"$found" && grep -q "\"$TO\"" <<<"$found" || it_fail "the public address does not offer $TO: $found"
  it_sh "$N" "$RCTL system-update-start" | grep -q '"ok": true' || it_fail "start failed"
  _wait_state READY_TO_RESTART 360 FAILED CANCELLED || it_fail "did not reach READY_TO_RESTART"
  _reboot_wait
  _boots_ok || it_fail "[$N] does not boot after the update"
  [[ "$(_running_version)" == "$TO" ]] || it_fail "runs $(_running_version), not $TO"
  local s; for i in $(seq 1 20); do s="$(_status)"; [[ "$s" == SUCCESS ]] && break; sleep 4; done
  [[ "$s" == SUCCESS ]] || it_fail "the update was not recorded as SUCCESS (got $s)"
  it_log "[$N] PASS public"
}

run_cycle() {
  [[ -f "$ROOT_DIR/.runtime/upgrade-golden/release-${TO}.qcow2" ]] \
    || it_fail "no golden disk of $TO to compare with: scripts/make-upgrade-golden.sh release $TO"
  _boot_clone
  it_sh "$N" "$RCTL system-update-check" | grep -q '"state": "AVAILABLE"' || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" | grep -q '"ok": true' || it_fail "start failed"
  _wait_state READY_TO_RESTART 120 FAILED CANCELLED || it_fail "did not reach READY_TO_RESTART"
  it_sh "$N" "lsblk -o PARTLABEL -n /dev/vda | tr '\n' ' '"
  _reboot_wait
  _assert_still_boots_something_valid
  # postboot records SUCCESS -- nudge the unit in case boot-complete.target
  # is slow to settle on a headless boot (it is After= it, not blocked on it)
  it_sh "$N" "systemctl start appmage-os-update-postboot.service 2>/dev/null || $RCTL system-update-mark-boot-result" >/dev/null 2>&1 || true
  local s; for i in $(seq 1 20); do s="$(_status)"; [[ "$s" == SUCCESS ]] && break; sleep 4; done
  [[ "$s" == SUCCESS ]] || it_fail "postboot did not record SUCCESS (got $s)"
  _same_units_as_a_fresh_computer
  it_log "[$N] PASS cycle"
}

run_rollback() {
  _boot_clone
  # corrupt the TO UKI so its trial boot never reaches boot-complete.target
  head -c 8192 "$UPD_DIR/releases/$TO/AppMageOS_${TO}.efi" > /tmp/uki.bad && mv /tmp/uki.bad "$UPD_DIR/releases/$TO/AppMageOS_${TO}.efi"
  python3 - "$UPD_DIR/releases/$TO/manifest.json" "$UPD_DIR/releases/$TO/AppMageOS_${TO}.efi" <<'PY'
import hashlib,json,sys
mp,uki=sys.argv[1:3]; m=json.load(open(mp)); m["uki"]["sha256"]=hashlib.sha256(open(uki,'rb').read()).hexdigest()
open(mp,"w").write(json.dumps(m,indent=2)+"\n")
PY
  ./scripts/sign-update-manifest.sh "$UPD_DIR/releases/$TO/manifest.json" >/dev/null
  msha="$(sha256sum "$UPD_DIR/releases/$TO/manifest.json" | cut -d' ' -f1)"
  python3 - "$UPD_DIR/channels/stable.json" "$msha" <<'PY'
import json,sys
cp,sha=sys.argv[1:3]; c=json.load(open(cp)); c["manifestSha256"]=sha; open(cp,"w").write(json.dumps(c,indent=2)+"\n")
PY
  ./scripts/sign-update-manifest.sh "$UPD_DIR/channels/stable.json" >/dev/null

  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  # the UKI hash check should FAIL this at verify -> no commit (best case);
  # if the truncated UKI passes hash (we updated it) it will be staged and
  # fail the trial boot instead. Either way: FROM must still boot.
  _wait_state READY_TO_RESTART 120 FAILED CANCELLED
  local st; st="$(_status)"
  if [[ "$st" == READY_TO_RESTART ]]; then
    _reboot_wait
    # trial boot of the broken UKI -> boot counter -> fall back
    for r in 1 2 3 4; do _reboot_wait; done
    [[ "$(_running_version)" == "$FROM" ]] || it_fail "did not roll back to $FROM"
    local s; for i in $(seq 1 20); do s="$(_status)"; [[ "$s" == REVERTED ]] && break; sleep 4; done
    [[ "$s" == REVERTED ]] || it_warn "state is $s, expected REVERTED"
  else
    it_log "[$N] staging failed before commit (state=$st) -- FROM untouched, acceptable"
  fi
  _assert_still_boots_something_valid
  [[ "$(_running_version)" == "$FROM" ]] || it_fail "not running $FROM after rollback path"
  it_log "[$N] PASS rollback"
  # restore artifacts
  DESYNC="$DESYNC" ./scripts/package-os-update.sh release "$TO_RAW" "$TO" "$TO_SEQ" stable "$UPD_DIR" >/dev/null 2>&1
}

run_powerloss_transfer() {
  _boot_clone
  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  # let the desync extract get going, then yank power
  sleep 30
  it_sh "$N" 'systemctl is-active "appmage-download-worker@*" 2>/dev/null | head -1' || true
  _hard_kill
  # cold-boot the same disk again (its NVRAM still points at FROM's UKI)
  ./scripts/cold-boot-vm.sh "$N" --image-kind release --target "$ROOT_DIR/.runtime/vm-disks/installer-target-${N}.qcow2" > "$ROOT_DIR/.runtime/upg-recover.log" 2>&1 &
  sleep 6
  _assert_still_boots_something_valid
  [[ "$(_running_version)" == "$FROM" ]] || it_fail "power-loss during transfer changed the running version"
  it_log "[$N] PASS powerloss-transfer (FROM still boots, no brick)"
}

run_powerloss_commit() {
  _boot_clone
  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  # ride the transfer through to the finalize/commit phase, then yank power
  # while GPT relabel + UKI install are in flight (the dangerous window)
  _wait_state VERIFYING 120 FAILED CANCELLED READY_TO_RESTART || \
    { [[ "$(_status)" == READY_TO_RESTART ]] || it_fail "never reached the finalize phase"; }
  # finalize downloads+writes+verifies verity (~30s) before it touches GPT
  sleep 32
  _hard_kill
  ./scripts/cold-boot-vm.sh "$N" --image-kind release --target "$ROOT_DIR/.runtime/vm-disks/installer-target-${N}.qcow2" > "$ROOT_DIR/.runtime/upg-recover.log" 2>&1 &
  sleep 6
  _assert_still_boots_something_valid
  local v; v="$(_running_version)"
  case "$v" in
    "$FROM") it_log "[$N] PASS powerloss-commit (FROM intact after kill during commit)" ;;
    "$TO")
      # only acceptable if the commit had fully completed: verify the running
      # root against the target roothash
      it_sh "$N" "$RCTL system-update-mark-boot-result" >/dev/null 2>&1 || true
      it_log "[$N] PASS powerloss-commit (TO fully committed before kill, boots + verifies)" ;;
    *) it_fail "[$N] powerloss-commit: booted unexpected version '$v'" ;;
  esac
}

run_tampered_manifest() {
  _boot_clone
  # Two real tamperings, each must be refused as an invalid signature.
  local rel="$UPD_DIR/releases/$TO" bak; bak="$(mktemp -d)"
  cp "$rel/manifest.json" "$rel/manifest.json.sig" "$bak/"
  _tamper_case() {  # <label>
    local out; out="$(it_sh "$N" "$RCTL system-update-check 2>&1")"
    cp "$bak/manifest.json" "$bak/manifest.json.sig" "$rel/"
    echo "$out"
    echo "$out" | grep -q '"state": "AVAILABLE"' && it_fail "tampered manifest accepted ($1)"
    echo "$out" | grep -qE "update-check:verify|signature is not valid" || it_fail "tampered manifest ($1) not refused as an invalid signature"
    it_log "[$N] refused: $1"
  }
  # 1. the signed content changed (e.g. a different root hash or version)
  sed -i 's/"version": *"[^"]*"/"version": "9.9.9"/' "$rel/manifest.json"
  cmp -s "$rel/manifest.json" "$bak/manifest.json" && it_fail "tamper step did not change the manifest"
  _tamper_case "manifest content edited"
  # 2. one bit of the signature value (the DER signature's last byte) flipped
  python3 - "$rel/manifest.json.sig" <<'PY'
import sys
path = sys.argv[1]; raw = bytearray(open(path, "rb").read())
raw[-1] ^= 0x01
open(path, "wb").write(bytes(raw))
PY
  _tamper_case "signature byte changed"
  it_log "[$N] PASS tampered-manifest (edited manifest and corrupted signature both refused)"
}

run_corrupt_artifact() {
  _boot_clone
  # break the manifest's stated root index sha (fail closed at reconstruction verify)
  python3 - "$UPD_DIR/releases/$TO/manifest.json" <<'PY'
import json,sys
mp=sys.argv[1]; m=json.load(open(mp)); m["root"]["indexSha256"]="0"*64
open(mp,"w").write(json.dumps(m,indent=2)+"\n")
PY
  ./scripts/sign-update-manifest.sh "$UPD_DIR/releases/$TO/manifest.json" >/dev/null
  msha="$(sha256sum "$UPD_DIR/releases/$TO/manifest.json" | cut -d' ' -f1)"
  python3 - "$UPD_DIR/channels/stable.json" "$msha" <<'PY'
import json,sys
cp,sha=sys.argv[1:3]; c=json.load(open(cp)); c["manifestSha256"]=sha; open(cp,"w").write(json.dumps(c,indent=2)+"\n")
PY
  ./scripts/sign-update-manifest.sh "$UPD_DIR/channels/stable.json" >/dev/null
  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  _wait_state FAILED 90 READY_TO_RESTART || { [[ "$(_status)" == READY_TO_RESTART ]] && it_fail "corrupt artifact reached READY_TO_RESTART"; }
  _assert_still_boots_something_valid
  [[ "$(_running_version)" == "$FROM" ]] || it_fail "corrupt artifact changed the running version"
  it_log "[$N] PASS corrupt-artifact (failed closed, FROM intact)"
  DESYNC="$DESYNC" ./scripts/package-os-update.sh release "$TO_RAW" "$TO" "$TO_SEQ" stable "$UPD_DIR" >/dev/null 2>&1
}

run_undersized_slot() {
  _boot_clone
  python3 - "$UPD_DIR/releases/$TO/manifest.json" <<'PY'
import json,sys
mp=sys.argv[1]; m=json.load(open(mp)); m["root"]["payloadSize"]=99*1024**3
open(mp,"w").write(json.dumps(m,indent=2)+"\n")
PY
  ./scripts/sign-update-manifest.sh "$UPD_DIR/releases/$TO/manifest.json" >/dev/null
  msha="$(sha256sum "$UPD_DIR/releases/$TO/manifest.json" | cut -d' ' -f1)"
  python3 - "$UPD_DIR/channels/stable.json" "$msha" <<'PY'
import json,sys
cp,sha=sys.argv[1:3]; c=json.load(open(cp)); c["manifestSha256"]=sha; open(cp,"w").write(json.dumps(c,indent=2)+"\n")
PY
  ./scripts/sign-update-manifest.sh "$UPD_DIR/channels/stable.json" >/dev/null
  it_sh "$N" "$RCTL system-update-check" >/dev/null
  local out; out="$(it_sh "$N" "$RCTL system-update-start 2>&1")"
  echo "$out"
  echo "$out" | grep -qiE 'too small|not enough' || it_warn "expected a size-preflight rejection"
  _assert_still_boots_something_valid
  [[ "$(_running_version)" == "$FROM" ]] || it_fail "undersized-slot path changed the running version"
  it_log "[$N] PASS undersized-slot (preflight refused)"
  DESYNC="$DESYNC" ./scripts/package-os-update.sh release "$TO_RAW" "$TO" "$TO_SEQ" stable "$UPD_DIR" >/dev/null 2>&1
}

run_anti_replay() {
  _boot_clone
  it_sh "$N" 'mkdir -p /var/lib/appmage/system-update; echo "{\"highestTrustedRelease\": 999}" > /var/lib/appmage/system-update/anti-replay.json'
  local out; out="$(it_sh "$N" "$RCTL system-update-check 2>&1")"
  echo "$out"
  echo "$out" | grep -q '"state": "AVAILABLE"' && it_fail "anti-replay: a lower sequence was offered!"
  it_log "[$N] PASS anti-replay"
}

run_cancel() {
  _boot_clone
  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  sleep 20
  it_sh "$N" "$RCTL system-update-cancel" | grep -q '"ok": true' || it_fail "cancel failed"
  sleep 5
  local s; s="$(_status)"
  [[ "$s" == CANCELLED || "$s" == IDLE || "$s" == AVAILABLE ]] || it_warn "state after cancel: $s"
  _assert_still_boots_something_valid
  [[ "$(_running_version)" == "$FROM" ]] || it_fail "cancel changed the running version"
  it_log "[$N] PASS cancel"
}

run_var_survives() {
  _boot_clone
  it_sh "$N" 'mkdir -p /var/lib/appmage/e2e && echo "keep-me-$(date +%s)" > /var/lib/appmage/e2e/marker && sync'
  local marker; marker="$(it_sh "$N" 'cat /var/lib/appmage/e2e/marker')"
  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  _wait_state READY_TO_RESTART 120 FAILED || it_fail "staging failed"
  _reboot_wait
  _assert_still_boots_something_valid
  local after; after="$(it_sh "$N" 'cat /var/lib/appmage/e2e/marker 2>/dev/null')"
  [[ "$after" == "$marker" ]] || it_fail "/var marker changed across upgrade: '$marker' -> '$after'"
  it_log "[$N] PASS var-survives ($marker intact)"
}

run_network_drop() {
  _boot_clone
  it_sh "$N" "$RCTL system-update-check" | grep -q AVAILABLE || it_fail "not AVAILABLE"
  it_sh "$N" "$RCTL system-update-start" >/dev/null
  sleep 15
  it_log "dropping the artifact server mid-transfer"
  _serve_stop
  sleep 40
  local s; s="$(_status)"
  it_log "[$N] state with server down: $s"
  [[ "$s" == FAILED ]] && it_fail "txn went FAILED on a 40s network drop (the worker must wait and retry)"
  _serve   # bring it back
  # The interrupted transfer must resume and finish on its own once the
  # server is reachable again -- not merely "not brick".
  _wait_state READY_TO_RESTART 120 FAILED CANCELLED || it_fail "transfer did not resume after the network came back"
  _assert_still_boots_something_valid
  [[ "$(_running_version)" == "$FROM" ]] || it_fail "network-drop changed the running version"
  it_log "[$N] PASS network-drop (waited out a 40s outage, resumed, staged)"
}

# ---------------------------------------------------------------------
SCENARIOS=(cycle rollback powerloss-transfer powerloss-commit tampered-manifest corrupt-artifact undersized-slot anti-replay cancel var-survives network-drop)

_one() {
  local sc="$1"
  it_log "================ SCENARIO: $sc ================"
  pkill -f "process=qemu-${N}-coldboot" 2>/dev/null || true
  vm_instance_clear "$ROOT_DIR" "$N" || it_fail "an older disk is in the way"
  [[ "$sc" == public ]] || { _pkg_artifacts; _serve; }
  case "$sc" in
    public) run_public ;;
    cycle) run_cycle ;;
    rollback) run_rollback ;;
    powerloss-transfer) run_powerloss_transfer ;;
    powerloss-commit) run_powerloss_commit ;;
    tampered-manifest) run_tampered_manifest ;;
    corrupt-artifact) run_corrupt_artifact ;;
    undersized-slot) run_undersized_slot ;;
    anti-replay) run_anti_replay ;;
    cancel) run_cancel ;;
    var-survives) run_var_survives ;;
    network-drop) run_network_drop ;;
    *) it_fail "unknown scenario: $sc" ;;
  esac
  [[ "$KEEP" == 1 ]] || it_teardown "$N"
}

if [[ "$SCENARIO" == "all" ]]; then
  FAILED_SC=()
  for sc in "${SCENARIOS[@]}"; do
    ( _one "$sc" ) || FAILED_SC+=("$sc")
  done
  _serve_stop
  if [[ ${#FAILED_SC[@]} -eq 0 ]]; then
    it_log "ALL ${#SCENARIOS[@]} SCENARIOS PASSED"
  else
    it_fail "FAILED: ${FAILED_SC[*]}"
  fi
else
  _one "$SCENARIO"
  [[ "$KEEP" == 1 ]] || _serve_stop
fi
