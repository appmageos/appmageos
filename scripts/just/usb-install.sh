#!/usr/bin/env bash
# usb-install.sh -- install AppMageOS onto an instance's own disk from its
# live/installer USB stick, the way the installer e2e tests do it (installer
# D-Bus flow, not the UI), with the login of another instance. Behind:
#
#   just instance usb-install --instance <name> --creds-from <instance> [--user <u>]
#                             [--target-serial APPMAGE-SYSTEM-DISK] [--no-deploy-installer]
#
# Today the instance must be a remote KVM VM (`just instance remote-vm`), whose
# boot medium this script can switch. Steps:
#   1. boot the VM from the USB stick (remote-vm start --usb) and wait for the
#      live installer session;
#   2. deploy the working-tree installer daemon (dev image; skip with
#      --no-deploy-installer) and make sure efibootmgr exists;
#   3. pick the eligible disk with --target-serial (the VM's system disk);
#   4. create the erase plan with the profile of <user> on --creds-from
#      (name/locale/timezone/keyboard read from that running instance) and the
#      password from its stored login secret, streamed over stdin
#      (it_create_plan_stdin) -- never argv, a file in the guest, a log or output;
#   5. execute it and poll to completion (it_execute_plan);
#   6. power off, remove the stick, boot the installed disk, forget the guest's
#      old SSH host key (the installed system has new keys);
#   7. store the same login secret for <name> (copied file to file here, 0600,
#      never read into a variable) and run `just instance login`.
#
# The functions come from scripts/lib/installer-e2e.sh (the e2e harness).
# Exit codes: 0 installed and logged in, 1 failed, 2 bad usage / refused.
set -uo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
SECRETS="$ROOT_DIR/.runtime/dev-login"
USER_RE='^[a-z_][a-z0-9_-]{0,31}$'
usage() { sed -n '2,29p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }
die() { echo "Error: $*" >&2; exit "${2:-2}"; }

NAME=""; SRC=""; LOGIN_USER=""; TARGET_SERIAL="APPMAGE-SYSTEM-DISK"; DEPLOY=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance|--name) NAME="${2:-}"; shift 2 ;;
    --creds-from) SRC="${2:-}"; shift 2 ;;
    --user) LOGIN_USER="${2:-}"; shift 2 ;;
    --target-serial) TARGET_SERIAL="${2:-}"; shift 2 ;;
    --no-deploy-installer) DEPLOY=0; shift ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument '$1'" ;;
  esac
done
[[ "$NAME" =~ ^[A-Za-z0-9._-]+$ && "$SRC" =~ ^[A-Za-z0-9._-]+$ ]] || die "--instance and --creds-from are required."
[[ "$TARGET_SERIAL" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid --target-serial."
entry="$("$STORE" show --name "$NAME" 2>/dev/null)" || die "instance '$NAME' not found."
[[ -n "$(jq -r '.kvmHost // empty' <<<"$entry")" ]] \
  || die "'$NAME' is not a remote KVM VM (just instance remote-vm configure ...); local VMs use the installer e2e tests."

# The user name comes from the secret store's file NAMES (metadata), never its contents.
if [[ -z "$LOGIN_USER" ]]; then
  users="$(find "$SECRETS/$SRC" -maxdepth 1 -type f -printf '%f\n' 2>/dev/null | sort)"
  [[ "$(grep -c . <<<"$users")" -eq 1 ]] || die "pass --user (stored users for '$SRC': $(tr '\n' ' ' <<<"$users"))."
  LOGIN_USER="$users"
fi
[[ "$LOGIN_USER" =~ $USER_RE ]] || die "invalid user name."
SECRET="$SECRETS/$SRC/$LOGIN_USER"
[[ -f "$SECRET" ]] || die "no stored login secret for $LOGIN_USER on '$SRC' (the owner runs: just instance set-login-secret --instance $SRC --user $LOGIN_USER)."

: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
# shellcheck source=../lib/installer-e2e.sh
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"
cd "$ROOT_DIR"

# --- profile of the source user (no secret involved) ----------------------
it_log "[$NAME] reading $LOGIN_USER's profile from '$SRC'"
prof="$(it_sh "$SRC" "
getent passwd $LOGIN_USER | cut -d: -f5 | cut -d, -f1
localectl status | sed -n 's/.*LANG=\([^ ]*\).*/\1/p' | head -n1
localectl status | sed -n 's/.*X11 Layout: *//p;s/.*VC Keymap: *//p' | head -n1
timedatectl show -p Timezone --value
" 2>/dev/null)" || prof=""
full_name="$(sed -n 1p <<<"$prof")"; lang="$(sed -n 2p <<<"$prof")"; kbd="$(sed -n 3p <<<"$prof")"; tz="$(sed -n 4p <<<"$prof")"
[[ "$kbd" == "n/a" || -z "$kbd" ]] && kbd="us"
PROFILE="$(jq -cn --arg u "$LOGIN_USER" --arg f "${full_name:-$LOGIN_USER}" --arg c "appmage-$NAME" \
  --arg l "${lang:-en_US.UTF-8}" --arg k "$kbd" --arg t "${tz:-UTC}" \
  '{username:$u, fullName:$f, computerName:$c, language:$l, keyboard:$k, timezone:$t}')"
it_log "[$NAME] profile: $PROFILE (+ password from the stored secret)"

# --- 1. boot the stick -------------------------------------------------------
"$ROOT_DIR/scripts/just/remote-vm.sh" stop --name "$NAME" >/dev/null 2>&1 || true
host="$(jq -r .host <<<"$entry")"; port="$(jq -r .port <<<"$entry")"
ssh-keygen -R "[$host]:$port" -f "$ROOT_DIR/.runtime/ssh/known_hosts" >/dev/null 2>&1 || true
"$ROOT_DIR/scripts/just/remote-vm.sh" start --name "$NAME" --usb || it_fail "[$NAME] could not boot the USB stick"
it_wait_graphical "$NAME" 80 || it_fail "[$NAME] live system never reached graphical.target"
it_resolve_uid "$NAME"
it_wait_installer_session "$NAME" || it_fail "[$NAME] installer session never came up"
it_sh "$NAME" 'lsblk -dn -o TRAN | grep -qx usb' >/dev/null \
  || it_fail "[$NAME] the live USB stick is not attached"

# --- 2. installer code ----------------------------------------------------
[[ "$DEPLOY" == 1 ]] && it_deploy_installer_code "$NAME"
it_ensure_efibootmgr "$NAME"
it_rpc "$NAME" getStatus '{}' | grep -q '"diskInstallAvailable": true' || it_fail "[$NAME] diskInstallAvailable is not true"

# --- 3. target disk ----------------------------------------------------------
DISKS="$(it_rpc "$NAME" listDisks '{}')" || it_fail "[$NAME] listDisks failed"
STABLE_ID="$(jq -r --arg s "$TARGET_SERIAL" '[.[] | select(.eligible and .stableId and ((.serial // "") | contains($s)))][0].stableId // empty' <<<"$DISKS")"
[[ -n "$STABLE_ID" ]] || it_fail "[$NAME] no eligible disk with serial $TARGET_SERIAL: $(jq -c '[.[] | {stableId,serial,size,eligible}]' <<<"$DISKS")"
it_log "[$NAME] target stableId=$STABLE_ID"

# --- 4+5. plan (password over stdin) and execute -----------------------------
it_create_plan_stdin "$NAME" "$STABLE_ID" "$PROFILE" <"$SECRET"
jq -c '{id, operation, target, profile}' <<<"$IT_PLAN_JSON" >&2
it_execute_plan "$NAME" "$IT_PLAN_ID"

# --- 6. boot the installed disk ---------------------------------------------
it_log "[$NAME] powering off, removing the stick, booting the installed disk"
"$ROOT_DIR/scripts/just/remote-vm.sh" stop --name "$NAME" || it_fail "[$NAME] could not stop the VM"
ssh-keygen -R "[$host]:$port" -f "$ROOT_DIR/.runtime/ssh/known_hosts" >/dev/null 2>&1 || true
"$ROOT_DIR/scripts/just/remote-vm.sh" start --name "$NAME" --no-usb || it_fail "[$NAME] could not boot the installed disk"
it_wait_graphical "$NAME" 100 || it_fail "[$NAME] installed system never reached graphical.target"
it_sh "$NAME" 'test -f /var/lib/appmage/provisioning/installed.json && echo installed' | grep -q installed \
  || it_fail "[$NAME] installed marker missing: booted something other than the installed disk"
it_sh "$NAME" "id -u $LOGIN_USER" >/dev/null || it_fail "[$NAME] user $LOGIN_USER was not created on first boot"

# --- 7. login secret + login ---------------------------------------------------
umask 077
mkdir -p "$SECRETS/$NAME"; chmod 700 "$SECRETS" "$SECRETS/$NAME"
install -m 0600 "$SECRET" "$SECRETS/$NAME/$LOGIN_USER"
it_log "[$NAME] stored $LOGIN_USER's login secret for '$NAME' (copied from '$SRC', 0600)"
# The image on the stick may predate `os-cfg ui login` (added after 0.2.0's
# dev build): then the installed system needs `just sync --instance <name>`
# (under a sync reservation) before it can log in.
if ! it_sh "$NAME" 'os-cfg ui login --help >/dev/null 2>&1 && echo yes' | grep -q yes; then
  it_warn "[$NAME] installed, but its os-cfg has no 'ui login' yet (image older than the login tooling)."
  it_warn "[$NAME] next: just sync --instance $NAME (under a sync reservation), then just instance login --instance $NAME"
  exit 1
fi
"$ROOT_DIR/scripts/just/instance-login.sh" login --instance "$NAME" --user "$LOGIN_USER" || it_fail "[$NAME] login failed"
it_log "[$NAME] installed from USB and logged in as $LOGIN_USER"
