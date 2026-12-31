#!/usr/bin/env bash
# Shared helpers for the installer end-to-end tests. Source this from a
# test script; every function takes the instance name as its first arg.
#
#   source "$(dirname "$0")/lib/installer-e2e.sh"
#   it_boot_installer erase --image-kind release --blank-target 32G
#   it_run_install    erase createErasePlan "$plan_json"
#   it_cold_boot      erase                 # stop installer VM, boot the disk
#   it_capture_boot_menu erase
#   it_cold_boot      erase --keep-usb      # "user left the stick in" (TASK-224)
#   it_teardown       erase
#
# Remote KVM instances (APPMAGE_E2E_INSTANCE=<name>, e.g. kvmtest): every
# scenario runs on that ONE disposable remote VM (`just instance remote-vm
# configure --disposable`) instead of a local QEMU, through the same functions:
# the dev/release image is flashed onto its USB zvol (remote-vm write-usb,
# sha256-verified), the system disk is discarded between cases (wipe-disk; a
# --fixture is written onto it instead), NVRAM and TPM are reset per case, the
# installer boots with `remote-vm start --usb`, a cold boot is stop + `start
# --no-usb` (`--usb-inserted` for "stick left in"), and typed keys go to its
# monitor over SSH stdin (remote-vm sendkeys). Guest commands use the same
# `just run/write --instance` path (SSH). The instance's disk serial must be
# APPMAGE-INSTALLER-TARGET (configure --disk-serial) and --nvram-boot set, so the
# scenarios' disk lookups and NVRAM-order checks mean the same as locally.
#
# Design note: the installer VM and the cold-boot VM share the instance's
# .runtime/OVMF_VARS_<name>.fd (the EFI NVRAM the installer wrote) and the
# same QGA socket, so `just run --instance <name>` addresses whichever is
# currently up. The cold-boot QEMU runs under a distinct process tag
# (qemu-<name>-coldboot) so it is never confused with the run-vm.sh one.

set -uo pipefail

IT_ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=vm-disks.sh
source "$IT_ROOT_DIR/scripts/lib/vm-disks.sh"
# What this run makes it may delete again; any other disk is kept under a new name (vm-disks.sh).
export APPMAGE_VM_RUN_ID="${APPMAGE_VM_RUN_ID:-$$-$(date +%s)}"
IT_ARTIFACT_ROOT="${IT_ARTIFACT_ROOT:-$IT_ROOT_DIR/dist/test-artifacts}"

# All diagnostics go to stderr so a function's stdout stays clean for
# callers that do `x="$(it_something ...)"`.
it_log()  { echo "==> $*" >&2; }
it_warn() { echo "==> WARNING: $*" >&2; }
it_fail() { echo "FAIL: $*" >&2; exit 1; }

# --- per-instance scratch state -------------------------------------------
_it_state() { echo "$IT_ROOT_DIR/.runtime/it-${1}.env"; }
_it_set()   { local f; f="$(_it_state "$1")"; shift; printf '%s\n' "$@" >> "$f"; }
_it_get()   { local f; f="$(_it_state "$1")"; [[ -f "$f" ]] && grep -m1 "^$2=" "$f" | cut -d= -f2- || true; }

it_require() {
  local missing=()
  for c in "$@"; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
  [[ ${#missing[@]} -eq 0 ]] || it_fail "missing required tools: ${missing[*]}"
}

# --- remote KVM instances -------------------------------------------------
# it_instance_name <local-default>: the instance a scenario runs on.
it_instance_name() { printf '%s\n' "${APPMAGE_E2E_INSTANCE:-$1}"; }
_it_entry() { "$IT_ROOT_DIR/scripts/lib/instance-store.sh" show --name "$1" 2>/dev/null; }
# it_is_remote <name>: true for a `just instance remote-vm` instance.
it_is_remote() { [[ -n "$(_it_entry "$1" | jq -r '.kvmHost // empty' 2>/dev/null)" ]]; }
_it_rvm() { "$IT_ROOT_DIR/scripts/just/remote-vm.sh" "$@"; }

# it_rig_lock <name> <what> / it_rig_unlock: one disk-heavy phase at a time on the KVM host (one
# SATA SSD under every test VM; two at once stalled the whole host for minutes, 2026-12-17). Same
# file as `flock .runtime/rig-disk.lock <command>` by hand; never wrap this harness in that. Order
# when both are held: heavy-job.lock, then rig-disk.lock. A holder process keeps the lock (flock
# -o), so SSH masters and other children of this run can't; it ends with this run, also on a crash.
IT_RIG_HOLD=""
it_rig_lock() {
  local name="$1" what="$2" lock="$IT_ROOT_DIR/.runtime/rig-disk.lock" t0=$SECONDS
  it_is_remote "$name" && [[ -z "$IT_RIG_HOLD" ]] || return 0
  IT_RIG_HOLD="$(mktemp "$IT_ROOT_DIR/.runtime/it-rig-hold.XXXXXX")"
  flock -o "$lock" bash -c 'echo held >"$1"; while [[ -e "$1" ]] && kill -0 "$2" 2>/dev/null; do sleep 1; done; rm -f "$1"' \
    _ "$IT_RIG_HOLD" "$$" </dev/null >/dev/null 2>&1 &
  until [[ -s "$IT_RIG_HOLD" ]]; do
    kill -0 "$!" 2>/dev/null || it_fail "[$name] could not take $lock"
    (( SECONDS - t0 < ${IT_RIG_LOCK_WAIT_S:-7200} )) || { kill "$!"; it_fail "[$name] $lock was held by someone else for $((SECONDS - t0)) s"; }
    sleep 1
  done
  it_log "[$name] rig disk lock taken: $what (waited $((SECONDS - t0)) s)"
}
it_rig_unlock() {
  [[ -n "$IT_RIG_HOLD" ]] || return 0
  rm -f "$IT_RIG_HOLD"; IT_RIG_HOLD=""
  it_log "rig disk lock released"
}
# The guest's SSH host key changes with every boot medium (live stick,
# installed disk); forget it so accept-new takes the new one.
_it_forget_hostkey() {
  local e host port; e="$(_it_entry "$1")"
  host="$(jq -r .host <<<"$e")"; port="$(jq -r .port <<<"$e")"
  ssh-keygen -R "[$host]:$port" -f "$IT_ROOT_DIR/.runtime/ssh/known_hosts" >/dev/null 2>&1 || true
}
_it_remote_check() {
  local name="$1" e; e="$(_it_entry "$name")"
  [[ "$(jq -r '.kvmDisposable // false' <<<"$e")" == true ]] \
    || it_fail "[$name] remote instance is not disposable (just instance remote-vm configure --disposable); the e2e harness wipes its disk"
  [[ "$(jq -r '.kvmDiskSerial // empty' <<<"$e")" == APPMAGE-INSTALLER-TARGET ]] \
    || it_fail "[$name] remote instance's disk serial must be APPMAGE-INSTALLER-TARGET (configure --disk-serial)"
  [[ "$(jq -r '.kvmNvramBoot // false' <<<"$e")" == true ]] \
    || it_fail "[$name] remote instance needs --nvram-boot (cold boots follow the NVRAM BootOrder)"
}
# _it_image <kind>: the newest built image of that kind.
_it_image() {
  ls "$IT_ROOT_DIR/dist/$1/appmageos-${1}_"*.raw 2>/dev/null | sort -V | tail -n1
}
# _it_remote_power <name> <start-args...>: stop, forget the host key, start.
_it_remote_power() {
  local name="$1"; shift
  # Retried and checked: a single stop can time out on a busy KVM host, and the
  # next step (flashing the stick) refuses a running VM (2026-12-17).
  local try
  for try in 1 2 3; do
    _it_rvm stop --name "$name" >/dev/null 2>&1 && break
    sleep 5
  done
  _it_rvm status --name "$name" 2>/dev/null | head -n1 | grep -qx active \
    && it_fail "[$name] the remote VM would not stop"
  _it_forget_hostkey "$name"
  [[ $# -gt 0 ]] || return 0
  _it_rvm start --name "$name" "$@" >/dev/null || it_fail "[$name] remote-vm start $* failed"
}

# it_stop <name>: power the instance (installer or cold-boot VM) off.
it_stop() {
  local name="$1"
  if it_is_remote "$name"; then _it_remote_power "$name"; return 0; fi
  ( cd "$IT_ROOT_DIR" && just instance stop --name "$name" ) >/dev/null 2>&1 || true
  pkill -f "process=qemu-${name}-coldboot" 2>/dev/null || true
  sleep 5
}

# it_tpm_clear <name>: VM stopped; its virtual TPM becomes new and empty.
it_tpm_clear() {
  local name="$1"
  if it_is_remote "$name"; then _it_rvm tpm-clear --name "$name" >/dev/null || it_fail "[$name] could not clear the virtual TPM"; return 0; fi
  ( cd "$IT_ROOT_DIR" && just instance tpm clear --name "$name" ) >/dev/null || it_fail "[$name] could not clear the virtual TPM"
}

# it_console_type <name>: types this function's stdin (letters, digits, '-')
# then Enter on the VM's keyboard through the QEMU monitor. The text never
# reaches argv, a file or a log: local -> scripts/lib/qemu-monitor-send.py
# reads it on stdin; remote -> the same helper on the KVM host, over SSH stdin.
it_console_type() {
  local name="$1" text keys="" ch i mon
  IFS= read -r text || true
  for ((i = 0; i < ${#text}; i++)); do
    ch="${text:i:1}"
    case "$ch" in
      -) keys+=$'sendkey minus\n' ;;
      [a-z0-9]) keys+="sendkey $ch"$'\n' ;;
      *) text=""; it_fail "it_console_type: unsupported character" ;;
    esac
  done
  text=""
  keys+=$'sendkey ret\n'
  if it_is_remote "$name"; then
    printf '%s' "$keys" | _it_rvm sendkeys --name "$name" >/dev/null 2>&1 || it_fail "[$name] monitor sendkey failed"
  else
    mon="/tmp/qemu-monitor-$name.sock"; [[ "$name" == default ]] && mon=/tmp/qemu-monitor.sock
    [[ -S "$mon" ]] || it_fail "[$name] no QEMU monitor at $mon"
    printf '%s' "$keys" | python3 -I "$IT_ROOT_DIR/scripts/lib/qemu-monitor-send.py" "$mon" >/dev/null 2>&1 || it_fail "[$name] monitor sendkey failed"
  fi
}

# it_assert_first_login <name>: the booted system reached its first login or
# desktop surface (os-cfg ui wait-ready) and no unit has failed.
it_assert_first_login() {
  local name="$1" out
  out="$(it_sh "$name" '
# The session on the real screen (seat0): a remote instance is driven over SSH, which
# opens root sessions of its own (UID 0, no seat) that must never be picked.
uid=$(loginctl list-sessions --no-legend 2>/dev/null | awk "\$4==\"seat0\"{print \$2}" | head -n1)
[ -n "$uid" ] || uid=$(id -u greeter 2>/dev/null)
surface=desktop; [ "$uid" = "$(id -u greeter 2>/dev/null)" ] && surface=login
echo "SURFACE=$surface UID=$uid"
for i in $(seq 1 30); do os-cfg ui wait-ready $surface --uid $uid --timeout 10000 >/dev/null 2>&1 && { echo READY=yes; break; }; sleep 3; done
echo "FAILED=$(systemctl --failed --no-legend --plain 2>/dev/null | awk "{print \$1}" | tr "\n" " ")"
' 2>/dev/null || true)"
  IT_FIRST_LOGIN="$out"
  it_log "[$name] first login: $(tr '\n' ' ' <<<"$out")"
  grep -q '^READY=yes' <<<"$out" || it_fail "[$name] the first login/desktop surface never became ready: $out"
  [[ -z "$(sed -n 's/^FAILED=//p' <<<"$out" | tr -d ' ')" ]] || it_fail "[$name] failed units: $(sed -n 's/^FAILED=//p' <<<"$out")"
}

# --- remote login (SSH) ------------------------------------------------
# it_assert_remote_login <name> [<user>]   (the user's password on stdin, never argv)
#   On an installed system after it_assert_first_login. <user> defaults to the profile's
#   username from it_create_plan_carry. Drives the same call Settings makes
#   (FirewallRpc.setRemoteLogin in the user's own session, with the app-scoped elevation the
#   in-app administrator prompt obtains: OSElevationRpc.requestElevation with the password,
#   then the Root1 session-agent path), logged in through the real greeter. Proves:
#     1. off: sshd stopped and disabled, nothing listens on :22, the forwarded port gives no
#        SSH banner (user-mode networking accepts the TCP handshake on the KVM host and the
#        guest's refusal closes it at once) and a connect inside the guest is refused;
#     2. on: sshd started and enabled, and still running after a power cycle;
#     3. sshd refuses root password login, with and without the dev drop-in, with a positive
#        control: the same temporary root password logs in while a drop-in of the test allows it;
#     4. the user logs in over SSH with the password from outside, runs `id`, and their
#        (inactive after the power cycle) homed home is activated and mounted.
#   Remote KVM instances only (the SSH checks go to the instance's forwarded port).
#   A dead-man timer in the guest restarts sshd if the harness loses the guest while it is off.
IT_RL_DEADMAN="it-remote-login-deadman"

_it_rl_endpoint() { local e; e="$(_it_entry "$1")"; IT_RL_HOST="$(jq -r .host <<<"$e")"; IT_RL_PORT="$(jq -r .port <<<"$e")"; }

# _it_rl_banner <name>: prints the first bytes the forwarded SSH port sends ("SSH-" when sshd answers).
_it_rl_banner() {
  _it_rl_endpoint "$1"
  timeout 8 bash -c 'exec 3<>"/dev/tcp/$0/$1" || exit 0; head -c 4 <&3' "$IT_RL_HOST" "$IT_RL_PORT" 2>/dev/null || true
}

# _it_rl_ssh_password <name> <user> <remote-command>: password on stdin. Password-only SSH
# from this host to the instance's forwarded port; the password reaches ssh through
# SSH_ASKPASS reading a 0600 file that is deleted as soon as ssh returns. Prints the remote
# output; returns ssh's status (255 = refused / auth failed).
_it_rl_ssh_password() {
  local name="$1" user="$2" cmd="$3" dir rc out
  _it_rl_endpoint "$name"
  dir="$(mktemp -d "$IT_ROOT_DIR/.runtime/it-askpass.XXXXXX")"; chmod 700 "$dir"
  ( umask 077; cat > "$dir/secret" )
  printf '#!/bin/sh\nexec cat %q\n' "$dir/secret" > "$dir/askpass"; chmod 700 "$dir/askpass"
  out="$(SSH_ASKPASS="$dir/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}" \
    ssh -p "$IT_RL_PORT" -o BatchMode=no -o PubkeyAuthentication=no -o IdentitiesOnly=yes -o IdentityAgent=none \
      -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1 \
      -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
      -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=15 \
      "$user@$IT_RL_HOST" "$cmd" </dev/null 2>&1)"; rc=$?
  rm -rf "$dir"
  printf '%s\n' "$out"
  return $rc
}

# _it_rl_set <name> <uid> <on|off>: password on stdin. Settings' call, in the user's session.
_it_rl_set() {
  local name="$1" uid="$2" want="$3" b64
  b64="$(printf '{"enabled":%s}' "$([[ $want == on ]] && echo true || echo false)" | base64 -w0)"
  ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "os-cfg rpc call FirewallRpc.setRemoteLogin --params-base64 $b64 --uid $uid --app-id org.appmage.Settings --elevate firewall.manage --password-stdin --elevation-reason e2e-remote-login --timeout 120000" )
}

_it_rl_state() {
  it_sh "$1" '
echo "ACTIVE=$(systemctl is-active sshd.service 2>/dev/null)"
echo "ENABLED=$(systemctl is-enabled sshd.service 2>/dev/null)"
echo "LISTEN22=$(ss -Htln "sport = :22" 2>/dev/null | wc -l)"
if timeout 5 bash -c "exec 3<>/dev/tcp/127.0.0.1/22" 2>/dev/null; then echo LOCAL=open; else echo LOCAL=refused; fi
' 2>/dev/null
}

it_assert_remote_login() {
  local name="$1" user="${2:-}" pw uid out state banner rc
  it_is_remote "$name" || it_fail "[$name] it_assert_remote_login needs a remote KVM instance (its SSH port is the one under test)"
  [[ -n "$user" ]] || user="$(jq -r '.username // empty' <<<"${IT_CARRY_PROFILE:-null}")"
  [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || it_fail "[$name] it_assert_remote_login: no valid user"
  IFS= read -r pw || true
  [[ -n "$pw" ]] || it_fail "[$name] it_assert_remote_login: no password on stdin"

  it_log "[$name] remote login: logging $user in through the greeter (password on stdin)"
  printf '%s\n' "$pw" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "os-cfg ui login --user $user --password-stdin --timeout 120000" ) >/dev/null \
    || it_fail "[$name] could not log $user in through the greeter"
  uid="$(it_sh "$name" "id -u $user" 2>/dev/null | tr -dc 0-9 || true)"
  [[ -n "$uid" ]] || it_fail "[$name] no uid for $user"
  it_sh "$name" "for i in \$(seq 1 40); do systemctl is-active --quiet user-session-server@$uid.service && test -S /run/appmage/sessions/$uid/transport.sock && exit 0; sleep 3; done; exit 1" >/dev/null \
    || it_fail "[$name] $user's session server never came up"

  # 1. Off. The harness reaches the guest over SSH itself: the control connection outlives
  # the listener (sshd.service is KillMode=process), and the dead-man restarts it if not.
  it_sh "$name" "systemctl stop $IT_RL_DEADMAN.timer $IT_RL_DEADMAN.service 2>/dev/null; systemctl reset-failed $IT_RL_DEADMAN.service $IT_RL_DEADMAN.timer 2>/dev/null; systemd-run --quiet --unit=$IT_RL_DEADMAN --on-active=300 /usr/bin/systemctl start sshd.service" >/dev/null \
    || it_fail "[$name] could not arm the sshd dead-man timer"
  it_log "[$name] remote login: turning it OFF (FirewallRpc.setRemoteLogin, elevated as $user)"
  out="$(printf '%s\n' "$pw" | _it_rl_set "$name" "$uid" off 2>&1)" || it_fail "[$name] setRemoteLogin off failed: $out"
  it_log "[$name] setRemoteLogin off -> $(tr -d '\n ' <<<"$out")"
  state="$(_it_rl_state "$name" || true)"
  banner="$(_it_rl_banner "$name")"
  it_log "[$name] off: $(tr '\n' ' ' <<<"$state") banner='${banner}'"
  grep -qx 'ACTIVE=inactive' <<<"$state" && grep -qx 'ENABLED=disabled' <<<"$state" && grep -qx 'LISTEN22=0' <<<"$state" \
    && grep -qx 'LOCAL=refused' <<<"$state" || it_fail "[$name] remote login off did not stop/disable sshd: $state"
  [[ "$banner" != SSH-* ]] || it_fail "[$name] remote login off but the forwarded port still answers SSH"
  rc=0; printf '%s\n' "$pw" | _it_rl_ssh_password "$name" "$user" id >/dev/null || rc=$?
  [[ $rc -ne 0 ]] || it_fail "[$name] SSH login worked with remote login off"

  # 2. On.
  it_log "[$name] remote login: turning it ON"
  out="$(printf '%s\n' "$pw" | _it_rl_set "$name" "$uid" on 2>&1)" || it_fail "[$name] setRemoteLogin on failed: $out"
  it_log "[$name] setRemoteLogin on -> $(tr -d '\n ' <<<"$out")"
  it_sh "$name" "systemctl stop $IT_RL_DEADMAN.timer 2>/dev/null; true" >/dev/null
  state="$(_it_rl_state "$name" || true)"; banner="$(_it_rl_banner "$name")"
  it_log "[$name] on: $(tr '\n' ' ' <<<"$state") banner='${banner}'"
  grep -qx 'ACTIVE=active' <<<"$state" && grep -qx 'ENABLED=enabled' <<<"$state" \
    || it_fail "[$name] remote login on did not start/enable sshd: $state"
  [[ "$banner" == SSH-* ]] || it_fail "[$name] remote login on but no SSH banner on the forwarded port"

  # 3. Release-style sshd: no permit-root drop-in -> root password login refused.
  local rootpw drop=/etc/ssh/sshd_config.d/permit-root.conf control=/etc/ssh/sshd_config.d/00-it-control.conf
  if [[ "$(it_sh "$name" "test -f $drop && echo yes || true" 2>/dev/null)" == yes ]]; then
    rootpw="e2e$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
    it_sh "$name" 'umask 077; getent shadow root | cut -d: -f2 > /root/.it-root-hash' >/dev/null || it_fail "[$name] could not save root's password hash"
    printf 'root:%s\n' "$rootpw" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- "chpasswd" ) >/dev/null \
      || it_fail "[$name] could not set a temporary root password"
    rc=0; printf '%s\n' "$rootpw" | _it_rl_ssh_password "$name" root 'id -u' >/dev/null || rc=$?
    [[ $rc -ne 0 ]] || it_fail "[$name] the development image accepted a root password login (its drop-in allows the key only)"
    it_sh "$name" "printf 'PermitRootLogin yes\\nPasswordAuthentication yes\\n' > $control && systemctl reload sshd.service && sleep 2" >/dev/null \
      || it_fail "[$name] could not allow root password login for the positive control"
    rc=0; out="$(printf '%s\n' "$rootpw" | _it_rl_ssh_password "$name" root 'id -u')" || rc=$?
    local dev_ok=$([[ $rc -eq 0 && "$out" == *0* ]] && echo yes || echo no)
    it_sh "$name" "rm -f $control && mv -f $drop /root/.it-permit-root.conf && systemctl reload sshd.service && sleep 2" >/dev/null \
      || it_fail "[$name] could not remove the dev permit-root drop-in for the release-style check"
    out="$(it_sh "$name" "sshd -T 2>/dev/null | grep -iE '^(permitrootlogin|passwordauthentication) '" 2>/dev/null || true)"
    rc=0; printf '%s\n' "$rootpw" | _it_rl_ssh_password "$name" root 'id -u' >/dev/null || rc=$?
    rootpw=""
    it_sh "$name" "rm -f $control; mv -f /root/.it-permit-root.conf $drop && systemctl reload sshd.service; h=\$(cat /root/.it-root-hash); if [ -n \"\$h\" ]; then printf 'root:%s\n' \"\$h\" | chpasswd -e; else passwd -d root >/dev/null; fi; rm -f /root/.it-root-hash" >/dev/null \
      || it_warn "[$name] could not fully restore the dev permit-root drop-in / root password"
    it_log "[$name] release-style sshd: $(tr '\n' ' ' <<<"$out")root password ssh rc=$rc (with the test's drop-in: login=$dev_ok)"
    [[ "$dev_ok" == yes ]] || it_fail "[$name] positive control failed: root password login did not work even with the drop-in that allows it"
    if [[ $rc -eq 0 ]]; then
      grep -qiE '^\s*PermitRootLogin\s+yes' <<<"$(it_sh "$name" 'cat /etc/ssh/sshd_config' 2>/dev/null || true)" \
        && it_fail "[$name] release-style sshd accepted a root password login: the image's own /etc/ssh/sshd_config says PermitRootLogin yes (mkosi.postinst before 2026-12-17 appended it on every profile; rebuild the image)"
      it_fail "[$name] release-style sshd accepted a root password login"
    fi
    grep -qi '^permitrootlogin \(without-password\|prohibit-password\|no\)' <<<"$out" || it_fail "[$name] release-style sshd PermitRootLogin is not prohibit-password: $out"
  else
    it_log "[$name] no dev permit-root drop-in (release image): checking stock sshd directly"
    out="$(it_sh "$name" "sshd -T 2>/dev/null | grep -iE '^permitrootlogin '" 2>/dev/null || true)"
    grep -qi '^permitrootlogin \(without-password\|prohibit-password\|no\)' <<<"$out" || it_fail "[$name] release sshd PermitRootLogin: $out"
  fi

  # 4. Still on after a power cycle; then the user's own SSH login activates their home.
  it_log "[$name] remote login: power cycle, then SSH as $user"
  it_cold_boot "$name" || it_fail "[$name] did not come back after the remote-login power cycle"
  [[ "$IT_CB_INSTALLED" == yes ]] || it_fail "[$name] the power cycle did not land on the installed system"
  state="$(_it_rl_state "$name" || true)"
  grep -qx 'ACTIVE=active' <<<"$state" && grep -qx 'ENABLED=enabled' <<<"$state" \
    || it_fail "[$name] remote login did not survive the reboot: $state"
  local before after
  before="$(it_sh "$name" "homectl inspect $user 2>/dev/null | sed -n 's/^ *State: //p'" 2>/dev/null || true)"
  rc=0; out="$(printf '%s\n' "$pw" | _it_rl_ssh_password "$name" "$user" \
    'echo "ID=$(id)"; echo "HOME=$HOME"; echo "MNT=$(findmnt -n -o SOURCE,FSTYPE --target "$HOME" | head -n1)"; echo "HSTATE=$(homectl inspect "$(id -un)" 2>/dev/null | sed -n "s/^ *State: //p")"; touch "$HOME/.it-ssh-probe" && rm -f "$HOME/.it-ssh-probe" && echo HOMEW=yes')" || rc=$?
  pw=""
  after="$(it_sh "$name" "homectl inspect $user 2>/dev/null | sed -n 's/^ *State: //p'" 2>/dev/null || true)"
  it_log "[$name] ssh $user: rc=$rc home state before=$before after=$after; $(tr '\n' ' ' <<<"$out")"
  [[ $rc -eq 0 ]] || it_fail "[$name] $user could not log in over SSH with the password: $out"
  grep -q "^ID=uid=$uid($user)" <<<"$out" || it_fail "[$name] ssh id is not $user ($uid): $out"
  grep -qx 'HOMEW=yes' <<<"$out" || it_fail "[$name] $user's home is not writable over SSH: $out"
  # A homed user: the home is active while the SSH session is open (it may deactivate after).
  [[ -z "$before" ]] || grep -q '^HSTATE=active' <<<"$out" || it_fail "[$name] $user's homed home is not active in the SSH session (was '$before'): $out"
  it_log "[$name] remote login OK: off refuses, on starts and survives a reboot, release sshd refuses root passwords, $user logs in over SSH"
}

# it_sh <name> <script>  -- run a shell snippet in the guest by writing it
# to a file first. Anything with quotes, braces, $, pipes or `&&` must go
# through here, never inline `just run -- "..."` -- `just`'s {{args}}
# re-quoting corrupts those and the failure looks like a missing --instance.
it_sh() {
  local name="$1" body="$2" script out rc
  script="$(mktemp "$IT_ROOT_DIR/.runtime/it-sh-${name}.XXXXXX")"
  { printf '#!/bin/bash\n'; printf '%s\n' "$body"; } > "$script"
  # The copy is retried: a guest's SSH can refuse a first connection while it is
  # still settling or its host is busy (a lost copy failed a whole run, 2026-12-17).
  local try
  for try in 1 2 3 4 5; do
    ( cd "$IT_ROOT_DIR" && just write --instance "$name" "/tmp/$(basename "$script")" "$script" ) >/dev/null 2>&1 && break
    [[ $try -lt 5 ]] && sleep 3
  done
  # Guest stdout only on our stdout; guest/just stderr passes through to
  # our stderr -- so `x="$(it_sh ...)"` gets clean output, errors still show.
  out="$( ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "bash /tmp/$(basename "$script")" ) )"; rc=$?
  rm -f "$script"
  printf '%s\n' "$out"
  return $rc
}

# --- VM lifecycle --------------------------------------------------------
# A dev image's UKI pins root=PARTUUID=<fixed slot-A uuid>, and every install
# gives the installed root that same PARTUUID (installerd expected_root_partuuid).
# Re-entering the installer with that disk attached then leaves two partitions
# with the pinned uuid, and the initrd mounts whichever it finds first -- on the
# KVM host that is the installed disk, so the "installer" ran from the target's
# own root and installerd rightly refused the disk (TARGET_NOT_ELIGIBLE: the target
# is a source disk, 2026-12-17). Before re-entering, give the target's root a
# random PARTUUID: every reinstall deletes and recreates that partition with the
# pin again, so nothing it keeps depends on the old value. Runs on whatever is
# booted (the installed system, or a previous installer session).
#
# Off by default since the initrd's boot-disk rule (61-appmage-boot-disk.rules,
# image-size-and-partition-layout.md §5.5): a same-version stick must now boot its
# own root next to the install, and _it_assert_live_root_on_medium proves it.
# IT_UNPIN_TARGET_ROOT=1 brings the workaround back, only for an image built
# before that rule.
_it_unpin_target_root() {
  local name="$1"
  [[ "${IT_UNPIN_TARGET_ROOT:-0}" == "1" ]] || return 0
  it_log "[$name] IT_UNPIN_TARGET_ROOT=1: giving the target root its own PARTUUID (pre-fix image workaround)"
  it_sh "$name" '
pin=$(sed -n "s/.*root=PARTUUID=\([0-9A-Fa-f-]\{36\}\).*/\1/p" /proc/cmdline)
[ -n "$pin" ] || exit 0
d=$(lsblk -dn -o PATH,SERIAL | awk "index(\$0,\"APPMAGE-INSTALLER-TA\"){print \$1; exit}")
[ -n "$d" ] || { echo "no target disk" >&2; exit 2; }
p=$(lsblk -nrpo NAME,PARTUUID "$d" | awk -v u="$pin" "tolower(\$2)==tolower(u){print \$1; exit}")
[ -n "$p" ] || exit 0
n=$(cat /sys/class/block/$(basename "$p")/partition)
sgdisk -u "$n:R" "$d" >/dev/null && sync && echo "unpinned $p"' \
    || it_fail "[$name] could not give the target root its own PARTUUID before re-entering the installer"
}

# Fails unless the booted live system's root is on the boot medium, not on the
# target disk. Without IT_UNPIN_TARGET_ROOT this is the product check: the
# target holds a root with the stick's own PARTUUID (same version), and the
# initrd must still pick the stick's (image-size-and-partition-layout.md §5.5).
_it_assert_live_root_on_medium() {
  local name="$1" out
  out="$(it_sh "$name" '
d=$(lsblk -dn -o PATH,SERIAL | awk "index(\$0,\"APPMAGE-INSTALLER-TA\"){print \$1; exit}")
r=$(findmnt -no SOURCE /)
lsblk -nrpso NAME,TYPE "$r" | awk "\$2==\"disk\"{print \$1}" | grep -qx "$d" && echo "ROOT_ON_TARGET $r" || echo "ROOT_OK $r"')"
  [[ "$out" == ROOT_OK* ]] || it_fail "[$name] the live installer booted its root from the target disk ($out)"
}

# it_boot_installer <name> --image-kind dev|release
#                          [--blank-target 32G | --fixture <path> [--grow 56G]] [--keep-target] [--tpm]
# --grow: this run's copy of the fixture is a disk of that size; the room is free space behind its partitions.
# --keep-target: don't wipe the instance/target disk -- re-enter the
# installer against the disk a previous install left behind (reinstall).
# --tpm: the VM gets a virtual TPM 2.0 (swtpm, scripts/lib/vm-tpm.sh), for the
# encrypted-install tests (TASK-910). The cold boot reuses the same TPM.
it_boot_installer() {
  local name="$1"; shift
  local kind="dev" blank="32G" fixture="" grow="" keep_target=false tpm_args=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --tpm) tpm_args=(--tpm); shift ;;
      --image-kind) kind="$2"; shift 2 ;;
      --blank-target) blank="$2"; shift 2 ;;
      --fixture) fixture="$2"; shift 2 ;;
      --grow) grow="$2"; shift 2 ;;
      --keep-target) keep_target=true; shift ;;
      *) it_fail "it_boot_installer: unknown arg $1" ;;
    esac
  done
  it_require just qemu-img jq
  if it_is_remote "$name"; then
    _it_boot_installer_remote "$name" "$kind" "$fixture" "$keep_target" "${#tpm_args[@]}"
    return
  fi

  pkill -f "process=qemu-${name}-coldboot" 2>/dev/null || true
  sleep 2

  if [[ "$keep_target" == true ]]; then
    it_log "[$name] re-entering the installer against the existing target disk"
    [[ "$kind" == "dev" ]] && _it_unpin_target_root "$name"
    # The installed disk now has an AppMageOS NVRAM entry (BootOrder[0]),
    # and OVMF will boot it instead of the USB installer even with
    # strict bootindex. Regenerate the EFI vars so firmware boots the
    # removable medium again; the reinstall test re-seeds stale AppMageOS
    # entries itself (it_seed_stale_boot_entries) to exercise dedup.
    vm_disk_clear "$IT_ROOT_DIR/.runtime/OVMF_VARS_${name}.fd" || it_fail "[$name] could not reset the EFI vars"
    ( cd "$IT_ROOT_DIR" && just instance start --name "$name" ) >/dev/null \
      || it_fail "[$name] could not restart the installer VM"
    it_wait_graphical "$name" 60 || it_fail "[$name] installer VM did not come back up"
    _it_assert_live_root_on_medium "$name"
    it_resolve_uid "$name"
    it_wait_installer_session "$name" || it_fail "[$name] installer session did not come up on re-entry"
    [[ "$kind" == "dev" ]] && it_deploy_installer_code "$name"
    return 0
  fi

  rm -f "$(_it_state "$name")"
  _it_set "$name" "kind=$kind"
  _it_set "$name" "tpm=${#tpm_args[@]}"

  it_log "[$name] tearing down any previous instance"
  vm_instance_clear "$IT_ROOT_DIR" "$name" || it_fail "[$name] an older disk is in the way"

  if [[ -n "$fixture" ]]; then
    [[ -f "$fixture" ]] || it_fail "fixture not found: $fixture"
    export APPMAGE_INSTALLER_TARGET_FIXTURE="$(readlink -f "$fixture")" APPMAGE_VM_FIXTURE_SIZE="$grow"
    _it_set "$name" "target_kind=fixture"
  else
    unset APPMAGE_INSTALLER_TARGET_FIXTURE APPMAGE_VM_FIXTURE_SIZE || true
    export APPMAGE_VM_INSTALLER_TARGET_SIZE="$blank"   # honoured by run-vm.sh if set; else 32G default
    _it_set "$name" "target_kind=blank"
  fi

  it_log "[$name] booting $kind installer VM (removable USB boot medium + target disk)"
  local osportal_args=()
  [[ "${IT_NO_OSPORTAL:-0}" == "1" ]] && osportal_args=(--no-osportal)
  ( cd "$IT_ROOT_DIR" && just instance create --name "$name" --type vm --image-kind "$kind" --installer --headless "${tpm_args[@]}" "${osportal_args[@]}" ) >/dev/null
  ( cd "$IT_ROOT_DIR" && just instance start --name "$name" ) >/dev/null \
    || it_fail "[$name] QEMU never started -- see .runtime/instance-${name}.log"

  it_wait_graphical "$name" 60 || it_fail "[$name] VM never reached graphical.target"
  it_resolve_uid "$name"
  it_wait_installer_session "$name" || it_fail "[$name] installer session (uid $(_it_get "$name" uid)) never came up"
  it_log "[$name] installer VM up (session uid $(_it_get "$name" uid))"
  if [[ -n "$fixture" && -n "$grow" ]]; then   # the partition table still ends where the smaller disk did
    it_sh "$name" 'd=$(lsblk -dn -o PATH,SERIAL | awk "index(\$0,\"APPMAGE-INSTALLER-TA\"){print \$1; exit}"); [ -n "$d" ] && sgdisk -e "$d" >/dev/null && udevadm settle' \
      || it_fail "[$name] the fixture's partition table could not be moved to the larger disk's end"
  fi

  if [[ "$kind" == "dev" ]]; then
    it_deploy_installer_code "$name"
  else
    it_log "[$name] release image -- installer code is the shipped copy, not redeploying"
  fi
}

# _it_boot_installer_remote <name> <kind> <fixture> <keep_target> <tpm 0|1>
_it_boot_installer_remote() {
  local name="$1" kind="$2" fixture="$3" keep_target="$4" tpm="$5" image tpm_flag=--no-tpm
  _it_remote_check "$name"
  it_rig_lock "$name" "stick revert, disk wipe, live boot and code sync"
  [[ "$tpm" == 1 ]] && tpm_flag=--tpm
  if [[ "$keep_target" == true ]]; then
    it_log "[$name] re-entering the installer against the existing target disk (remote)"
    [[ "$kind" == "dev" ]] && _it_unpin_target_root "$name"
    _it_remote_power "$name"
    # As locally: fresh EFI variables, so firmware boots the stick again.
    _it_rvm reset-nvram --name "$name" >/dev/null || it_fail "[$name] could not reset NVRAM"
    _it_rvm start --name "$name" --usb >/dev/null || it_fail "[$name] could not boot the stick"
  else
    rm -f "$(_it_state "$name")"
    _it_set "$name" "kind=$kind"
    _it_set "$name" "tpm=$tpm"
    image="$(_it_image "$kind")"
    [[ -n "$image" ]] || it_fail "no $kind image under dist/$kind"
    it_log "[$name] remote VM: fresh stick ($(basename "$image")), blank NVRAM, new TPM, $([[ -n "$fixture" ]] && echo "fixture $(basename "$fixture")" || echo "discarded disk")"
    _it_remote_power "$name"
    _it_rvm write-usb --name "$name" --image "$image" >&2 || it_fail "[$name] could not flash the stick"
    if [[ -n "$fixture" ]]; then
      [[ -f "$fixture" ]] || it_fail "fixture not found: $fixture"
      _it_rvm write-disk --name "$name" --confirm "$name" --image "$fixture" >&2 || it_fail "[$name] could not write the fixture"
      _it_set "$name" "target_kind=fixture"
    else
      _it_rvm wipe-disk --name "$name" --confirm "$name" >&2 || it_fail "[$name] could not wipe the system disk"
      _it_set "$name" "target_kind=blank"
    fi
    _it_rvm reset-nvram --name "$name" >/dev/null || it_fail "[$name] could not reset NVRAM"
    _it_rvm tpm-clear --name "$name" >/dev/null || it_fail "[$name] could not clear the TPM"
    _it_rvm start --name "$name" --usb "$tpm_flag" >/dev/null || it_fail "[$name] could not boot the stick"
  fi
  it_wait_graphical "$name" 80 || it_fail "[$name] live system never reached graphical.target"
  [[ "$keep_target" == true ]] && _it_assert_live_root_on_medium "$name"
  it_resolve_uid "$name"
  it_wait_installer_session "$name" || it_fail "[$name] installer session (uid $(_it_get "$name" uid)) never came up"
  it_log "[$name] installer VM up on the KVM host (session uid $(_it_get "$name" uid))"
  if [[ "$kind" == "dev" ]]; then it_deploy_installer_code "$name"
  else it_log "[$name] release image -- installer code is the shipped copy, not redeploying"; fi
  it_rig_unlock
}

# The installer/live session runs as the baked-in "AppMageOS Live User"
# (whatever uid that account got at build time -- 953 today, was 959).
# Resolve it from the running system rather than hard-coding.
it_resolve_uid() {
  local name="$1" uid
  uid="$(it_sh "$name" '
systemctl list-units --no-legend --plain --state=active "user-session-server@*.service" | grep -oE "@[0-9]+" | tr -d @ | grep -vx 0 | head -n1
' 2>/dev/null | tr -dc 0-9)"
  [[ -n "$uid" ]] || uid="$(it_sh "$name" 'getent passwd | grep "AppMageOS Live User" | cut -d: -f3 | head -n1' 2>/dev/null | tr -dc 0-9)"
  [[ -n "$uid" ]] || it_fail "[$name] could not resolve the installer session uid"
  _it_set "$name" "uid=$uid"
}

it_wait_installer_session() {
  local name="$1" uid i
  uid="$(_it_get "$name" uid)"
  for ((i=0; i<40; i++)); do
    it_sh "$name" "test -S /run/appmage/sessions/$uid/transport.sock && systemctl is-active user-session-server@$uid.service || true" 2>/dev/null \
      | grep -q '^active' && return 0
    sleep 3
  done
  return 1
}

# it_reboot <name>  -- stop and restart the SAME instance from its own
# (possibly just-modified) boot medium: no OVMF regen, no delete. For the
# portable/persist path, which turns the live USB itself into the
# installed system in place.
it_reboot() {
  local name="$1" i
  it_log "[$name] rebooting the same medium"
  if it_is_remote "$name"; then
    _it_remote_power "$name"
    _it_rvm start --name "$name" >/dev/null || it_fail "[$name] could not restart the instance"
    it_wait_graphical "$name" 80 || it_fail "[$name] did not reach graphical.target after reboot"
    return 0
  fi
  ( cd "$IT_ROOT_DIR" && just instance stop --name "$name" ) >/dev/null 2>&1 || true
  pkill -f "boot-${name}-appmageos-.*\\.raw\\.qcow2" 2>/dev/null || true
  for ((i=0; i<25; i++)); do pgrep -f "boot-${name}-appmageos-.*\\.raw\\.qcow2" >/dev/null || break; sleep 1; done
  sleep 4
  ( cd "$IT_ROOT_DIR" && just instance start --name "$name" ) >/dev/null \
    || it_fail "[$name] could not restart the instance"
  it_wait_graphical "$name" 60 || it_fail "[$name] did not reach graphical.target after reboot"
}

it_wait_graphical() {
  local name="$1" tries="${2:-60}" i
  for ((i=0; i<tries; i++)); do
    ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "systemctl is-active graphical.target" ) 2>/dev/null \
      | grep -q '^active' && return 0
    sleep 3
  done
  return 1
}

# Deploy the working-tree installer daemon + CLI + unit + polkit rule into
# a dev VM (a release VM already runs the shipped copy). Mirrors what the
# old standalone e2e scripts each did inline.
it_deploy_installer_code() {
  local name="$1" f
  it_log "[$name] deploying working-tree installer code"
  for f in \
    /usr/lib/appmage/appmage-installerd.py:mkosi.extra/usr/lib/appmage/appmage-installerd.py \
    /usr/lib/appmage/appmage_disk_protection.py:mkosi.extra/usr/lib/appmage/appmage_disk_protection.py \
    /usr/lib/appmage/appmage_install_progress.py:mkosi.extra/usr/lib/appmage/appmage_install_progress.py \
    /usr/lib/appmage/appmage_keyboard.py:mkosi.extra/usr/lib/appmage/appmage_keyboard.py \
    /usr/lib/appmage/appmage_manual_partitions.py:mkosi.extra/usr/lib/appmage/appmage_manual_partitions.py \
    /usr/lib/appmage/appmage_other_systems.py:mkosi.extra/usr/lib/appmage/appmage_other_systems.py \
    /usr/lib/appmage/appmage_drive_checks.py:mkosi.extra/usr/lib/appmage/appmage_drive_checks.py \
    /usr/lib/appmage/appmage_modes.py:mkosi.extra/usr/lib/appmage/appmage_modes.py \
    /usr/lib/appmage/appmage_secureboot_keys.py:mkosi.extra/usr/lib/appmage/appmage_secureboot_keys.py \
    /usr/lib/appmage/appmage-installerctl:mkosi.extra/usr/lib/appmage/appmage-installerctl \
    /usr/lib/appmage/appmage_dbus_server/homed_record.py:mkosi.extra/usr/lib/appmage/appmage_dbus_server/homed_record.py \
    /usr/lib/appmage/appmage_dbus_server/polkit.py:mkosi.extra/usr/lib/appmage/appmage_dbus_server/polkit.py \
    /usr/lib/appmage/appmage_dbus_server/recovery_key.py:mkosi.extra/usr/lib/appmage/appmage_dbus_server/recovery_key.py \
    /usr/lib/appmage/appmage_dbus_server/users.py:mkosi.extra/usr/lib/appmage/appmage_dbus_server/users.py \
    /usr/lib/systemd/system/appmage-installerd.service:mkosi.extra/usr/lib/systemd/system/appmage-installerd.service \
    /usr/share/polkit-1/rules.d/49-appmage-live-installer.rules:mkosi.extra/usr/share/polkit-1/rules.d/49-appmage-live-installer.rules
  do
    # Retried like it_sh's copy: one scp to a freshly booted stick failed with a
    # bare "dest open ... Failure" and lost a whole run (2026-12-17).
    local try
    for try in 1 2 3 4 5; do
      ( cd "$IT_ROOT_DIR" && just write --instance "$name" "${f%%:*}" "${f#*:}" ) >/dev/null && break
      [[ $try -lt 5 ]] || it_fail "[$name] could not copy ${f#*:} to the guest"
      sleep 3
    done
  done
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- \
    "python3 -m py_compile /usr/lib/appmage/appmage-installerd.py /usr/lib/appmage/appmage_dbus_server/users.py && chmod +x /usr/lib/appmage/appmage-installerctl" ) >/dev/null
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- \
    "systemctl daemon-reload && systemctl reset-failed appmage-installerd.service; systemctl restart polkit.service && systemctl restart appmage-installerd.service" ) >/dev/null \
    || { it_sh "$name" 'journalctl -u appmage-installerd.service -b --no-pager -o cat | tail -n 8' >&2 || true
         it_fail "[$name] the deployed appmage-installerd did not start (journal above)"; }
  sleep 1
  # "No answer" is not "not running": only a lost connection is retried, for up to
  # IT_GUEST_WAIT_S (300): the KVM host's disk stalls for minutes after the wipe and boot that
  # start a run, and nothing on it answers meanwhile (2026-12-17, 14:50-14:53). The state is echoed so that an inactive
  # service still exits 0, and compared whole ("inactive" contains "active").
  local state="" until_s=$((SECONDS + ${IT_GUEST_WAIT_S:-300}))
  while :; do
    state="$( ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "systemctl is-active appmage-installerd.service || true" ) )" && break
    state=""; (( SECONDS < until_s )) || break
    sleep 5
  done
  state="$(tail -n 1 <<<"$state" | tr -d '[:space:]')"
  [[ -n "$state" ]] || it_fail "[$name] no answer from the guest after the installer deploy (SSH lost for ${IT_GUEST_WAIT_S:-300}s)"
  [[ "$state" == active ]] || it_fail "[$name] appmage-installerd did not come up after deploy (state: $state)"
  # App bundle: instance-scoped so this never touches another VM (e.g. a
  # dev 'default' instance someone else is using). Best-effort -- the
  # installer daemon + os-cfg RPC surface the tests drive are already
  # present in the shipped bundle; a sync only matters if the working tree
  # changed InstallerRpc/InstallerService, and a failure here shouldn't
  # abort the run.
  if [[ "${IT_SKIP_APP_SYNC:-0}" != "1" ]]; then
    # IT_FULL_SYNC=1 (set by IT_CARRY_REAL_ACCOUNT): everything, Root1 and the session agent
    # included, as soon as the live system is up, so the install carries it and install -> first
    # login runs the working tree end to end.
    local sync_args=(-a)
    [[ "${IT_FULL_SYNC:-${IT_CARRY_REAL_ACCOUNT:-0}}" == 1 ]] && sync_args=()
    it_log "[$name] deploying app bundle (just sync ${sync_args[*]} --instance $name)"
    # Retried: syncs to several test VMs share one deployment lock (180 s wait),
    # so a parallel run can time out waiting for another VM's sync (2026-12-17).
    # Fatal after that: the carry-over checks test the synced app code.
    local sync_try sync_ok=false sync_log="$IT_ROOT_DIR/.runtime/e2e-logs/sync-${name}.log"
    mkdir -p "${sync_log%/*}"
    for sync_try in 1 2 3; do
      ( cd "$IT_ROOT_DIR" && just sync "${sync_args[@]}" --instance "$name" ) >"$sync_log" 2>&1 && { sync_ok=true; break; }
      it_warn "[$name] app-bundle sync attempt $sync_try failed; retrying: $(grep -v '^[[:space:]]*$' "$sync_log" | tail -n 2 | cut -c1-200 | tr '\n' ' ')"
      sleep 20
    done
    [[ "$sync_ok" == true ]] || it_fail "[$name] app-bundle sync failed 3 times (set IT_SKIP_APP_SYNC=1 when the image already has the app code)"
  fi
}

# Some dev images predate efibootmgr being in mkosi.conf; install it live
# so the NVRAM-registration path is exercised. No-op when already present.
it_ensure_efibootmgr() {
  local name="$1"
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "command -v efibootmgr" ) >/dev/null 2>&1 && return 0
  it_log "[$name] efibootmgr missing on the live medium -- installing it"
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "pacman-key --init" ) >/dev/null 2>&1 || true
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "pacman-key --populate archlinux" ) >/dev/null 2>&1 || true
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "pacman -Sy --noconfirm efibootmgr" ) >/dev/null 2>&1 || true
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "command -v efibootmgr" ) >/dev/null 2>&1 \
    || it_fail "[$name] efibootmgr still unavailable after install attempt"
}

# --- RPC + install driving ---------------------------------------------
# it_rpc <name> <Method> <json>   -- runs os-cfg rpc call in the guest.
# The JSON goes in via a written script file, never inline through
# `just run -- "..."` -- `just`'s {{args}} re-quoting mangles nested
# quotes/braces (TASK-162), which silently drops the --instance arg and
# fails with "Error: --instance <name> is required". Our fixtures never
# contain a single quote, so single-quoting in the generated script is safe.
it_rpc() {
  local name="$1" method="$2" json="$3" uid script
  uid="$(_it_get "$name" uid)"
  case "$json" in *\'*) it_fail "it_rpc: single quote in JSON payload is not supported" ;; esac
  script="$(mktemp "$IT_ROOT_DIR/.runtime/it-rpc-${name}.XXXXXX")"
  printf '#!/bin/bash\nos-cfg rpc call InstallerRpc.%s '\''%s'\'' --uid %s --timeout 60000\n' "$method" "$json" "$uid" > "$script"
  ( cd "$IT_ROOT_DIR" && just write --instance "$name" "/tmp/$(basename "$script")" "$script" ) >/dev/null
  local out rc
  out="$( ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "bash /tmp/$(basename "$script")" ) )"; rc=$?
  rm -f "$script"
  printf '%s\n' "$out"
  return $rc
}

# it_run_install <name> <planMethod> <planJSON>
# Sets IT_PLAN_JSON / IT_PLAN_ID / IT_EXEC_RESULT. Fails on any error.
it_run_install() {
  local name="$1" plan_method="$2" plan_json="$3"
  local uid; uid="$(_it_get "$name" uid)"
  # A plan lasts ten minutes: wait for the remote host's disk before making it, hold it until the install ends.
  it_rig_lock "$name" "plan and installation"
  it_log "[$name] $plan_method"
  IT_PLAN_JSON="$(it_rpc "$name" "$plan_method" "$plan_json")" || it_fail "[$name] $plan_method failed"
  # An encrypted plan's reply carries this computer's recovery key: never print it.
  jq 'if type == "object" and has("recoveryKey") then .recoveryKey = "(redacted)" else . end' <<<"$IT_PLAN_JSON" 2>/dev/null \
    || echo "(plan reply is not JSON)"
  IT_PLAN_ID="$(echo "$IT_PLAN_JSON" | jq -r '.id // empty')"
  [[ -n "$IT_PLAN_ID" ]] || it_fail "[$name] plan did not return an id"
  it_execute_plan "$name" "$IT_PLAN_ID"
}

# it_execute_plan <name> <planId>  -- execute an already-created plan and
# poll progress to completion. Sets IT_EXEC_RESULT. Fails on any error.
# Split out of it_run_install so a plan created another way (e.g.
# it_create_plan_stdin, whose profile password must never be in argv) is
# executed by the same code.
it_execute_plan() {
  local name="$1" IT_PLAN_ID="$2"
  local uid; uid="$(_it_get "$name" uid)"
  it_rig_lock "$name" "plan and installation"  # already held when the plan came from a function above
  it_log "[$name] executing plan $IT_PLAN_ID (writes the disk for real)"
  local started
  started="$(it_rpc "$name" executePlan "{\"planId\":\"$IT_PLAN_ID\"}")" || it_fail "[$name] executePlan failed"
  echo "$started" | grep -q '"started": true' || it_fail "[$name] executePlan did not report started:true -- $started"

  local i progress complete success
  for ((i=1; i<=300; i++)); do
    sleep 2
    progress="$( ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- \
      "os-cfg rpc call InstallerRpc.getExecutionProgress '{}' --uid $uid" ) 2>/dev/null || echo '')"
    # Read progress ONLY through the RPC the installer window polls. This used to fall back to
    # /run/appmage/install-progress.json when the RPC vanished, which hid the daemon stopping
    # itself right after "complete": the window then showed "Lost contact" for a successful
    # install (owner's manual test, 2026-12-17). The daemon now keeps answering for
    # INSTALLER_RETIRE_DELAY_SEC; a missing answer here is a real failure.
    complete="$(echo "$progress" | jq -r '.complete // false' 2>/dev/null || echo false)"
    echo "==>   [$i] $(echo "$progress" | jq -r '"\(.label // "?") \(.stepIndex // "?")/\(.stepTotal // "?") \(.percent // "?")%"' 2>/dev/null)"
    if [[ "$complete" == "true" ]]; then
      success="$(echo "$progress" | jq -r '.success // false')"
      [[ "$success" == "true" ]] || it_fail "[$name] execution reported failure: $(echo "$progress" | jq -r '.error // "?"')"
      IT_EXEC_RESULT="$progress"
      it_rig_unlock
      it_log "[$name] execution reported success"
      return 0
    fi
  done
  it_fail "[$name] execution never completed within timeout"
}

# it_create_plan_stdin <name> <stableId> <profile-json-without-password>
#   Creates an erase-install plan whose password is read from THIS
#   function's stdin and streamed to the guest (QGA input-data / the SSH
#   channel) -- never argv, a file, a log or output. The guest helper
#   (scripts/lib/installer-plan-stdin.py) adds it to the profile and calls
#   org.appmage.Installer1.CreateErasePlan as root; the returned plan holds
#   no password. Sets IT_PLAN_JSON / IT_PLAN_ID.
it_create_plan_stdin() {
  local name="$1" stable_id="$2" profile="$3" helper="/tmp/appmage-installer-plan-stdin.py"
  [[ "$stable_id" =~ ^[A-Za-z0-9._:/-]+$ ]] || it_fail "[$name] unsafe stableId"
  echo "$profile" | jq -e 'type == "object" and (has("password") | not)' >/dev/null \
    || it_fail "[$name] it_create_plan_stdin: profile must be a JSON object without a password"
  local b64; b64="$(printf '%s' "$profile" | base64 -w0)"
  ( cd "$IT_ROOT_DIR" && just write --instance "$name" "$helper" scripts/lib/installer-plan-stdin.py ) >/dev/null \
    || it_fail "[$name] could not copy the plan helper"
  # A plan lasts ten minutes: wait for the remote host's disk before making it, hold it until the install ends.
  it_rig_lock "$name" "plan and installation"
  it_log "[$name] createErasePlan (password streamed over stdin)"
  IT_PLAN_JSON="$(cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- "python3 $helper erase $stable_id $b64")" \
    || it_fail "[$name] createErasePlan failed"
  IT_PLAN_ID="$(echo "$IT_PLAN_JSON" | jq -r '.id // empty')"
  [[ -n "$IT_PLAN_ID" ]] || it_fail "[$name] plan did not return an id"
}

# it_create_reinstall_plan_stdin <name> <stableId> <retain|reset> <password|recoveryKey> <profile-json>
#   Like it_create_plan_stdin, for createReinstallPlan: the secret (the
#   account password, or this computer's recovery key to keep an encrypted
#   drive's files) is this function's stdin, streamed to the guest helper.
#   Sets IT_PLAN_JSON / IT_PLAN_ID.
it_create_reinstall_plan_stdin() {
  local name="$1" stable_id="$2" mode="$3" field="$4" profile="$5" helper="/tmp/appmage-installer-plan-stdin.py"
  [[ "$stable_id" =~ ^[A-Za-z0-9._:/-]+$ ]] || it_fail "[$name] unsafe stableId"
  [[ "$mode" == retain || "$mode" == reset ]] || it_fail "[$name] bad reinstall mode"
  [[ "$field" == password || "$field" == recoveryKey ]] || it_fail "[$name] bad secret field"
  echo "$profile" | jq -e 'type == "object" and (has("password") | not) and (has("recoveryKey") | not)' >/dev/null \
    || it_fail "[$name] it_create_reinstall_plan_stdin: profile must not carry the secret"
  local b64; b64="$(printf '%s' "$profile" | base64 -w0)"
  ( cd "$IT_ROOT_DIR" && just write --instance "$name" "$helper" scripts/lib/installer-plan-stdin.py ) >/dev/null \
    || it_fail "[$name] could not copy the plan helper"
  # A plan lasts ten minutes: wait for the remote host's disk before making it, hold it until the install ends.
  it_rig_lock "$name" "plan and installation"
  it_log "[$name] createReinstallPlan $mode ($field streamed over stdin)"
  IT_PLAN_JSON="$(cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- "python3 $helper reinstall $stable_id $mode $b64 $field")" \
    || it_fail "[$name] createReinstallPlan $mode failed: $IT_PLAN_JSON"
  IT_PLAN_ID="$(echo "$IT_PLAN_JSON" | jq -r '.id // empty')"
  [[ -n "$IT_PLAN_ID" ]] || it_fail "[$name] plan did not return an id"
}

# it_seed_stale_boot_entries <name> <count>  -- inject N fake "AppMageOS"
# NVRAM entries pointing at the target disk's ESP, simulating a machine
# that has had AppMageOS installed before. A reinstall must collapse
# these back to exactly one.
it_seed_stale_boot_entries() {
  local name="$1" count="${2:-2}"
  it_sh "$name" '
set -e
disk=$(lsblk -dn -o PATH,SERIAL | awk "index(\$0,\"APPMAGE-INSTALLER-TA\"){print \$1; exit}")
espn=$(lsblk -nrpo NAME,PARTTYPE "$disk" | awk "\$2==\"c12a7328-f81f-11d2-ba4b-00a0c93ec93b\"{print \$1; exit}" | grep -oE "[0-9]+\$")
for i in $(seq 1 '"$count"'); do
  efibootmgr -c -d "$disk" -p "$espn" -L AppMageOS -l "\\EFI\\systemd\\systemd-bootx64.efi" >/dev/null
done
efibootmgr | grep -cE "^Boot[0-9A-Fa-f]{4}\*? AppMageOS"
' | tail -n1
}

# it_target_device <name> [serial-substring]  -> /dev/<disk> on stdout.
# Resolves in whichever VM (installer or cold-boot) is currently up -- both
# tag the target disk with serial APPMAGE-INSTALLER-TARGET.
IT_TARGET_SERIAL="APPMAGE-INSTALLER-TA"
# it_coexist_take <name> <estimatedFreeBytes>: the useFreeSpaceBytes to ask a
# coexist plan for. The minimum comes from the installer's own constants (two
# system slots + verity-less dev slots, the smallest var, the XBOOTLDR), never
# a number copied here: a hand-kept 20 GiB went stale when the slots grew to
# 10 GiB and every coexist case failed SPACE_TOO_SMALL. Takes what the disk
# has (less a small margin), at most 40 GiB; fails clearly when the fixture's
# free space can't hold an install at all.
it_coexist_take() {
  local name="$1" free="$2" need
  need="$(python3 -I - "$IT_ROOT_DIR/mkosi.extra/usr/lib/appmage/appmage-installerd.py" <<'PY'
import ast, sys
want = {"SYSTEM_SLOT_BYTES", "COEXIST_MIN_VAR_BYTES", "COEXIST_XBOOTLDR_BYTES", "COEXIST_FREE_SPACE_MARGIN_BYTES"}
values = {}
for node in ast.parse(open(sys.argv[1]).read()).body:
    if isinstance(node, ast.Assign) and len(node.targets) == 1 and getattr(node.targets[0], "id", None) in want:
        values[node.targets[0].id] = eval(compile(ast.Expression(node.value), "c", "eval"), {"__builtins__": {}})
assert set(values) == want, sorted(want - set(values))
print(2 * values["SYSTEM_SLOT_BYTES"] + values["COEXIST_MIN_VAR_BYTES"] + values["COEXIST_XBOOTLDR_BYTES"]
      + values["COEXIST_FREE_SPACE_MARGIN_BYTES"])
PY
)" || it_fail "[$name] could not read the installer's coexist size constants"
  local take=$(( free - 268435456 ))
  (( take > 42949672960 )) && take=42949672960
  (( take >= need )) || it_fail "[$name] the fixture disk has $free bytes free; a coexist install needs $need -- give the target disk more room"
  echo "$take"
}

it_target_device() {
  local name="$1" serial="${2:-$IT_TARGET_SERIAL}"
  ( cd "$IT_ROOT_DIR" && just run --instance "$name" -- "lsblk -dn -o PATH,SERIAL" ) 2>/dev/null \
    | awk -v s="$serial" 'index($0,s){print $1; exit}'
}

# --- "don't corrupt the other OS" ------------------------------------
# it_snapshot_foreign_state <name> [space-separated labels we own]
#   -> prints a snapshot file path; one "label|sha256|fsuuid|size" line per
#      partition on the target whose PARTLABEL is NOT one we created.
#      Re-resolves the target disk in the current VM by serial.
IT_OUR_LABELS_DEFAULT="esp xbootldr var root-x86-64 _empty"
it_snapshot_foreign_state() {
  local name="$1" ours="${2:-$IT_OUR_LABELS_DEFAULT}" dev
  dev="$(it_target_device "$name")"
  [[ -n "$dev" ]] || it_fail "[$name] cannot resolve target disk for foreign-state snapshot"
  local snap; snap="$(mktemp "$IT_ROOT_DIR/.runtime/it-foreign-${name}.XXXXXX")"
  # Skip: our own partitions (label match, case-insensitive) AND the ESP
  # (any case, or by GPT type) -- a coexist install legitimately merges
  # our systemd-boot + loader entries into the shared ESP, so its bytes
  # are EXPECTED to change and it is not "another OS" to protect.
  it_sh "$name" '
set -e
OURS=$(printf "%s" "'"$ours"'" | tr A-Z a-z)
for p in $(lsblk -nrpo NAME,TYPE '"$dev"' | awk "\$2==\"part\"{print \$1}"); do
  label=$(lsblk -nro PARTLABEL "$p"); label=${label:-_nolabel}
  ptype=$(lsblk -nro PARTTYPE "$p" 2>/dev/null | tr A-Z a-z)
  llabel=$(printf "%s" "$label" | tr A-Z a-z)
  skip=0
  case "$llabel" in appmageos|appmageos_*|esp) skip=1 ;; esac
  [ "$ptype" = "c12a7328-f81f-11d2-ba4b-00a0c93ec93b" ] && skip=1
  for o in $OURS; do [ "$llabel" = "$o" ] && skip=1; done
  [ "$skip" = 1 ] && continue
  fsuuid=$(blkid -s UUID -o value "$p" 2>/dev/null || echo -)
  size=$(blockdev --getsize64 "$p" 2>/dev/null || echo -)
  sha=$(sha256sum "$p" | cut -d" " -f1)
  echo "$label|$sha|$fsuuid|$size"
done
' > "$snap" || it_fail "[$name] could not snapshot foreign partition state"
  it_log "[$name] snapshotted $(wc -l < "$snap") foreign partition(s) on $dev"
  printf '%s\n' "$snap"
}

# it_assert_foreign_intact <name> <snapshot> [--allow-shrink LABEL]
it_assert_foreign_intact() {
  local name="$1" snap="$2"; shift 2
  local allow_shrink=""
  [[ "${1:-}" == "--allow-shrink" ]] && { allow_shrink="$2"; shift 2; }
  local now; now="$(it_snapshot_foreign_state "$name")"
  local label old_sha old_uuid old_size new_line new_sha new_uuid new_size nlabel
  while IFS='|' read -r label old_sha old_uuid old_size; do
    new_line=""
    while IFS='|' read -r nlabel new_sha new_uuid new_size; do
      [[ "$nlabel" == "$label" ]] && { new_line="found"; break; }
    done < "$now"
    [[ -n "$new_line" ]] || it_fail "[$name] foreign partition '$label' vanished after install"
    if [[ "$label" == "$allow_shrink" ]]; then
      [[ "$old_uuid" == "$new_uuid" ]] || it_fail "[$name] '$label' filesystem UUID changed ($old_uuid -> $new_uuid)"
      it_log "[$name] '$label' shrunk as planned, FS UUID stable ($old_size -> $new_size bytes)"
    else
      [[ "$old_sha" == "$new_sha" ]] || it_fail "[$name] foreign partition '$label' was MODIFIED (sha256 changed) -- install corrupted another OS"
      it_log "[$name] '$label' byte-identical after install"
    fi
  done < "$snap"
  rm -f "$now"
}

# --- cold boot --------------------------------------------------------
# it_cold_boot <name> [--keep-usb] [--image-kind dev|release]
# Sets IT_CB_REACHED / IT_CB_BOOTCURRENT / IT_CB_BOOTORDER / IT_CB_ROOTSRC /
#      IT_CB_INSTALLED / IT_CB_FIRSTBOOT. Returns nonzero if the disk did
# not boot to graphical.target.
it_cold_boot() {
  local name="$1"; shift
  local keep_usb=false kind
  kind="$(_it_get "$name" kind)"; kind="${kind:-dev}"
  local cb_args=("$name")
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --keep-usb) keep_usb=true; cb_args+=(--keep-installer-usb); shift ;;
      --image-kind) kind="$2"; shift 2 ;;
      *) it_fail "it_cold_boot: unknown arg $1" ;;
    esac
  done
  cb_args+=(--image-kind "$kind")
  if it_is_remote "$name"; then
    # The VM keeps its TPM setting and state; only the stick changes.
    it_log "[$name] COLD BOOT on the KVM host (keep-usb=$keep_usb) -- firmware picks from NVRAM BootOrder"
    if [[ "$keep_usb" == true ]]; then _it_remote_power "$name" --usb-inserted
    else _it_remote_power "$name" --no-usb; fi
    _it_cold_boot_probe "$name" 80
    return
  fi
  if [[ "$(_it_get "$name" tpm)" == "1" ]]; then
    # The installed disk must meet the same virtual TPM it was sealed with.
    grep -q -- '--tpm' "$IT_ROOT_DIR/scripts/cold-boot-vm.sh" \
      || it_fail "[$name] scripts/cold-boot-vm.sh has no --tpm yet (vTPM tooling): the encrypted cold boot can't run"
    cb_args+=(--tpm)
  fi

  it_log "[$name] stopping installer VM / any prior cold-boot VM"
  local qpat="boot-${name}-appmageos-.*\\.raw\\.qcow2|process=qemu-${name}-coldboot"
  ( cd "$IT_ROOT_DIR" && just instance stop --name "$name" ) >/dev/null 2>&1 || true
  pkill -f "$qpat" 2>/dev/null || true
  local i
  for ((i=0; i<25; i++)); do pgrep -f "$qpat" >/dev/null || break; sleep 1; done
  pkill -9 -f "$qpat" 2>/dev/null || true
  # The outgoing VM held an EGL context on the DRM render node; give the
  # kernel a moment to release it before the next QEMU grabs the same node
  # (racing this is exactly what produced eglMakeCurrent EGL_BAD_ACCESS).
  sleep 5

  it_log "[$name] COLD BOOT (keep-usb=$keep_usb) -- firmware picks from NVRAM BootOrder"
  local log="$IT_ROOT_DIR/.runtime/coldboot-${name}.log"
  local attempt
  for attempt in 1 2 3; do
    ( cd "$IT_ROOT_DIR" && setsid nohup scripts/cold-boot-vm.sh "${cb_args[@]}" > "$log" 2>&1 < /dev/null & )
    sleep 4
    if pgrep -f "process=qemu-${name}-coldboot" >/dev/null; then break; fi
    it_warn "[$name] cold-boot QEMU did not stay up (attempt $attempt) -- $(tail -1 "$log")"
    pkill -9 -f "process=qemu-${name}-coldboot" 2>/dev/null || true
    sleep $((attempt * 6))
  done
  pgrep -f "process=qemu-${name}-coldboot" >/dev/null || { cat "$log" >&2; it_fail "[$name] cold-boot QEMU never started"; }
  _it_cold_boot_probe "$name" 60
}

# _it_cold_boot_probe <name> <tries>: wait for the desktop, then read what
# firmware booted (sets the IT_CB_* variables, see it_cold_boot).
_it_cold_boot_probe() {
  local name="$1" tries="$2"
  if it_wait_graphical "$name" "$tries"; then
    IT_CB_REACHED=1
    it_log "[$name] cold boot reached graphical.target"
  else
    IT_CB_REACHED=0
    it_warn "[$name] cold boot did NOT reach graphical.target -- gathering what we can"
  fi

  local probe
  probe="$(it_sh "$name" '
efibootmgr 2>/dev/null > /tmp/it-ebm || true
echo "BOOTCURRENT=$(sed -n "s/^BootCurrent: //p" /tmp/it-ebm)"
echo "BOOTORDER=$(sed -n "s/^BootOrder: //p" /tmp/it-ebm)"
echo "APPMAGEENTRY=$(grep -oE "^Boot[0-9A-Fa-f]{4}\*? AppMageOS" /tmp/it-ebm | head -n1 | sed "s/^Boot//;s/\*.*//;s/ .*//")"
echo "ROOTSRC=$(findmnt -n -o SOURCE / 2>/dev/null)"
if [ -e /var/lib/appmage/provisioning/installed.json ] || [ -e /var/lib/appmage/provisioning/firstboot-provision.json ]; then echo INSTALLED=yes; else echo INSTALLED=no; fi
echo "FIRSTBOOT=$(systemctl is-active appmage-firstboot.service 2>/dev/null)/$(systemctl show -p Result --value appmage-firstboot.service 2>/dev/null)"
' 2>/dev/null || true)"
  IT_CB_BOOTCURRENT="$(sed -n 's/^BOOTCURRENT=//p' <<<"$probe")"
  IT_CB_BOOTORDER="$(sed -n 's/^BOOTORDER=//p' <<<"$probe")"
  IT_CB_APPMAGEENTRY="$(sed -n 's/^APPMAGEENTRY=//p' <<<"$probe")"
  IT_CB_ROOTSRC="$(sed -n 's/^ROOTSRC=//p' <<<"$probe")"
  IT_CB_INSTALLED="$(sed -n 's/^INSTALLED=//p' <<<"$probe")"
  IT_CB_FIRSTBOOT="$(sed -n 's/^FIRSTBOOT=//p' <<<"$probe" | tr '\n' ' ')"
  it_log "[$name] BootCurrent=$IT_CB_BOOTCURRENT BootOrder=$IT_CB_BOOTORDER AppMageEntry=$IT_CB_APPMAGEENTRY root=$IT_CB_ROOTSRC installed=$IT_CB_INSTALLED"

  [[ "$IT_CB_REACHED" == "1" ]] || return 1
  return 0
}

# it_assert_boot_entry_first <name>  -- the AppMageOS NVRAM entry is what
# firmware used AND it is first in BootOrder (the TASK-224 assertion).
it_assert_boot_entry_first() {
  local name="$1"
  [[ -n "$IT_CB_APPMAGEENTRY" ]] || it_fail "[$name] no 'AppMageOS' NVRAM entry after install"
  [[ "$IT_CB_BOOTCURRENT" == "$IT_CB_APPMAGEENTRY" ]] \
    || it_fail "[$name] firmware booted $IT_CB_BOOTCURRENT, not the AppMageOS entry $IT_CB_APPMAGEENTRY (fell through to a fallback)"
  [[ "${IT_CB_BOOTORDER%%,*}" == "$IT_CB_APPMAGEENTRY" ]] \
    || it_fail "[$name] AppMageOS entry $IT_CB_APPMAGEENTRY is not first in BootOrder ($IT_CB_BOOTORDER)"
  it_log "[$name] AppMageOS boot entry is first in BootOrder and is what firmware used"
}

# --- boot menu capture ----------------------------------------------
it_capture_boot_menu() {
  local name="$1"
  local out="$IT_ARTIFACT_ROOT/${name}-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir -p "$out"
  it_sh "$name" 'bootctl list --json=short 2>/dev/null || bootctl list 2>/dev/null || true' > "$out/bootctl-list.txt" 2>&1 || true
  it_sh "$name" 'bootctl status 2>/dev/null || true' > "$out/bootctl-status.txt" 2>&1 || true
  it_sh "$name" 'efibootmgr -v 2>/dev/null || true' > "$out/efibootmgr.txt" 2>&1 || true
  local mon="/tmp/qemu-monitor-${name}.sock"; [[ "$name" == "default" ]] && mon="/tmp/qemu-monitor.sock"
  if it_is_remote "$name"; then
    it_log "[$name] remote VM: no screendump (the monitor is on the KVM host)"
  elif command -v socat >/dev/null && [[ -S "$mon" ]]; then
    echo "screendump $out/screen.ppm" | socat - "UNIX-CONNECT:$mon" >/dev/null 2>&1 || true
  fi
  it_log "[$name] boot-menu artifacts -> $out"
  IT_MENU_DIR="$out"
}

# --- teardown -----------------------------------------------------
it_teardown() {
  local name="$1"
  if it_is_remote "$name"; then
    # A remote instance is registered for good: power it off, keep its record.
    _it_remote_power "$name"
    rm -f "$(_it_state "$name")"
    it_log "[$name] stopped (remote instance kept)"
    return 0
  fi
  pkill -f "process=qemu-${name}-coldboot" 2>/dev/null || true
  vm_instance_clear "$IT_ROOT_DIR" "$name" || it_warn "[$name] its files could not be cleared"
  rm -f "$(_it_state "$name")"
  it_log "[$name] torn down"
}

# --- "What comes with you": everything the live session carries into the installed system ---
# One generic path for every scenario (erase, encryption, coexist, reinstall, portable) and for
# local and remote KVM instances alike:
#
#   it_carry_seed        <name>                     # live session: files, a setting, Wi-Fi, a sign-in
#   it_create_plan_carry <name> <Method> <params>   # the page's own plan call, secrets on stdin
#   it_execute_plan      <name> "$IT_PLAN_ID"
#   it_assert_carry_live_clean <name>               # live system: no skeleton / token / copy left
#   ... cold boot, it_assert_first_login ...
#   it_assert_carry_over <name> [--portable]        # installed system: all of it arrived, privately
#
# The plan goes through InstallerRpc (InstallerService.withCarry / withAccount, exactly as the
# installer page sends it: profile.carry {files, settings} and keepSignedIn), with the whole
# params JSON -- password included -- on os-cfg's stdin, never argv. The AppMage Account is a
# TEST login in the live session's own keyring (KeyringRpc.saveSecret, the item the session's
# AppMageAccountService keeps): a fake refresh token and a dummy .invalid portal, streamed over
# stdin only; the harness keeps only its sha256. The Wi-Fi profile is a dummy iwd .psk file
# written with `just write` from a 0600 host file that is deleted at once. The installed checks
# (scripts/lib/installer-carry-e2e.py check-installed) compare files, the token and the recovery
# key by hash inside the guest and print only hashes, modes and owners.
# --portable: the portable USB keeps the live files where they are (InstallerService
# createPortablePlan sends no carry) and has no disk-protection record (never encrypted), so only
# the sign-in, Wi-Fi, region and the admin + subvolume home apply.
IT_CARRY_HELPER="/tmp/appmage-installer-carry-e2e.py"
IT_CARRY_PORTAL="https://portal.e2e-carry.invalid"
IT_CARRY_EMAIL="e2e-carry@example.invalid"
IT_CARRY_SETTING='{"group":"notifications","key":"groupByApp","value":"off"}'
IT_CARRY_WIFI_NAME="e2ecarrytest.psk"

_it_carry_push_helper() {
  ( cd "$IT_ROOT_DIR" && just write --instance "$1" "$IT_CARRY_HELPER" scripts/lib/installer-carry-e2e.py ) >/dev/null \
    || it_fail "[$1] could not copy the carry-over helper"
}

it_carry_seed() {
  local name="$1" uid out host_file
  uid="$(_it_get "$name" uid)"
  _it_carry_push_helper "$name"
  it_log "[$name] carry-over: seeding the live session (files, a setting, Wi-Fi, a TEST AppMage Account)"

  out="$(it_sh "$name" "python3 -I $IT_CARRY_HELPER seed-files $uid")" || it_fail "[$name] could not seed the live files: $out"
  IT_CARRY_FILES="$(jq -c '.files' <<<"$out")" || it_fail "[$name] seed-files said: $out"
  it_log "[$name] carry-over: live files $(jq -c '{home, owner, files: [.files[] | {rel, sha: .sha256[:12]}]}' <<<"$out")"

  local g k v
  g="$(jq -r .group <<<"$IT_CARRY_SETTING")"; k="$(jq -r .key <<<"$IT_CARRY_SETTING")"; v="$(jq -r .value <<<"$IT_CARRY_SETTING")"
  out="$(it_sh "$name" "os-cfg rpc call OSConfigurationRpc.setSetting '$IT_CARRY_SETTING' --uid $uid >/dev/null && os-cfg rpc call OSConfigurationRpc.getSettings '{\"name\":\"$g\"}' --uid $uid")" \
    || it_fail "[$name] could not set $g.$k in the live session"
  [[ "$(jq -r --arg k "$k" '.[$k] // .settings[$k] // empty' <<<"$out" 2>/dev/null)" == "$v" ]] \
    || it_fail "[$name] live setting $g.$k did not become $v: $out"

  # Wi-Fi: a dummy iwd profile (dummy SSID, random passphrase), never printed.
  it_sh "$name" 'install -d -m 0700 /var/lib/iwd' >/dev/null || it_fail "[$name] no /var/lib/iwd"
  host_file="$(mktemp "$IT_ROOT_DIR/.runtime/it-carry-wifi.XXXXXX")"; chmod 600 "$host_file"
  printf '[Security]\nPassphrase=%s\n\n[Settings]\nAutoConnect=false\n' "$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')" > "$host_file"
  IT_CARRY_WIFI_SHA="$(sha256sum "$host_file" | cut -d' ' -f1)"
  ( cd "$IT_ROOT_DIR" && just write --instance "$name" "/var/lib/iwd/$IT_CARRY_WIFI_NAME" "$host_file" ) >/dev/null 2>&1
  rm -f "$host_file"
  out="$(it_sh "$name" "chown root:root /var/lib/iwd/$IT_CARRY_WIFI_NAME && chmod 600 /var/lib/iwd/$IT_CARRY_WIFI_NAME && sha256sum /var/lib/iwd/$IT_CARRY_WIFI_NAME")"
  [[ "${out%% *}" == "$IT_CARRY_WIFI_SHA" ]] || it_fail "[$name] the Wi-Fi profile did not arrive intact"

  # IT_CARRY_REAL_ACCOUNT=1: the live session is already signed in for real (the installer's own
  # sign-in, with "join the computer you install" allowed on the consent page); nothing is seeded,
  # and it_assert_carry_over checks the installed system came up joined, mesh up, remote access on.
  if [[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 ]]; then
    # IT_CARRY_PORTAL_OVERRIDE: a development portal for this run (written the way Root1 keeps an
    # administrator's portal choice; dev instances only). Portable runs only: an install onto a
    # disk starts from the medium's clean var, so the installed system is back on its built-in
    # portal and rightly refuses a sign-in that belongs to another one (2026-12-17).
    if [[ -n "${IT_CARRY_PORTAL_OVERRIDE:-}" ]]; then
      [[ "$IT_CARRY_PORTAL_OVERRIDE" =~ ^https?://[A-Za-z0-9.:-]+$ ]] || it_fail "[$name] IT_CARRY_PORTAL_OVERRIDE is not a portal URL"
      local override_file; override_file="$(mktemp "$IT_ROOT_DIR/.runtime/it-portal.XXXXXX")"
      jq -cn --arg url "$IT_CARRY_PORTAL_OVERRIDE" '{schemaVersion: 1, url: $url}' > "$override_file"
      it_sh "$name" "install -d -m 0755 /var/lib/appmage/config" >/dev/null
      ( cd "$IT_ROOT_DIR" && just write --instance "$name" /var/lib/appmage/config/portal-url-override.json "$override_file" ) >/dev/null 2>&1
      rm -f "$override_file"
      out="$(it_sh "$name" "chown root:root /var/lib/appmage/config/portal-url-override.json && chmod 600 /var/lib/appmage/config/portal-url-override.json && /usr/lib/appmage/appmage-rootctl system-portal-get")" || true
      [[ "$(jq -r .url <<<"$out" 2>/dev/null)" == "$IT_CARRY_PORTAL_OVERRIDE" ]] \
        || it_fail "[$name] could not point the live system at $IT_CARRY_PORTAL_OVERRIDE: $out"
      it_log "[$name] carry-over: portal for this run is $IT_CARRY_PORTAL_OVERRIDE"
    fi
    # IT_CARRY_REAL_WAIT_S: wait for the installer's own sign-in to be finished (by a person, or
    # a driver outside this script) before planning.
    local waited=0
    while (( waited < ${IT_CARRY_REAL_WAIT_S:-0} )); do
      out="$(it_sh "$name" "os-cfg rpc call AppMageAccountRpc.status --uid $uid" 2>/dev/null || true)"
      jq -e '.signedIn == true and .joinAtInstall == true' <<<"$out" >/dev/null 2>&1 && break
      (( waited == 0 )) && it_log "[$name] carry-over: waiting up to ${IT_CARRY_REAL_WAIT_S}s for the live sign-in with \"join the computer you install\" (uid $uid)"
      sleep 10; waited=$((waited + 10))
    done
    out="$(it_sh "$name" "os-cfg rpc call AppMageAccountRpc.status --uid $uid")" || it_fail "[$name] AppMageAccountRpc.status failed"
    # The portal's own word (machine.atInstall, status.joinAtInstall), never the scope.
    jq -e '.signedIn == true and .joinAtInstall == true' <<<"$out" >/dev/null \
      || it_fail "[$name] IT_CARRY_REAL_ACCOUNT: the live session is not signed in with \"join the computer you install\": $(jq -c '{signedIn, email, joinAtInstall}' <<<"$out")"
    IT_CARRY_TOKEN=""; IT_CARRY_TOKEN_SHA="real-account"
    it_log "[$name] carry-over: real sign-in in the live session ($(jq -r .email <<<"$out")), join consent given"
    return 0
  fi
  # The TEST AppMage Account: fake token, held in this shell only (not exported), on stdin only.
  IT_CARRY_TOKEN="e2e-fake-refresh-$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
  IT_CARRY_TOKEN_SHA="$(printf '%s' "$IT_CARRY_TOKEN" | sha256sum | cut -d' ' -f1)"
  out="$(printf '%s\n' "$IT_CARRY_TOKEN" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "env IT_CARRY_JOIN_OFFERED=${IT_CARRY_JOIN_OFFERED:-0} python3 -I $IT_CARRY_HELPER seed-account $uid $IT_CARRY_PORTAL $IT_CARRY_EMAIL" ))" \
    || it_fail "[$name] could not save the TEST AppMage Account in the live keyring: $out"
  [[ "$(jq -r .saved <<<"$out")" == true ]] || it_fail "[$name] the live keyring refused the TEST sign-in: $out"
  it_log "[$name] carry-over: TEST sign-in in the live keyring (token sha256 ${IT_CARRY_TOKEN_SHA:0:12}…): $out"
}

# it_create_plan_carry <name> <Method> <params-json>: the installer page's plan call, the
# scenario's params plus "What comes with you" (all of it) and "Keep me signed in". The params
# (with the password) go to os-cfg on stdin. Sets IT_PLAN_JSON / IT_PLAN_ID and remembers the
# profile's region choices for it_assert_carry_over.
it_create_plan_carry() {
  local name="$1" method="$2" params="$3" uid
  uid="$(_it_get "$name" uid)"
  [[ "$method" =~ ^create[A-Za-z]+Plan$ ]] || it_fail "[$name] it_create_plan_carry: bad method $method"
  IT_CARRY_PROFILE="$(printf '%s' "$params" | jq -c '.profile | del(.password, .recoveryKey)')" \
    || it_fail "[$name] it_create_plan_carry: params are not JSON with a profile"
  # A real sign-in is applied at the person's first login: it_assert_carry_over logs them in.
  # Held in this shell only (not exported), streamed on stdin only.
  [[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 ]] && IT_CARRY_PW="$(printf '%s' "$params" | jq -r '.profile.password // empty')"
  # A plan lasts ten minutes: wait for the remote host's disk before making it, hold it until the install ends.
  it_rig_lock "$name" "plan and installation"
  it_log "[$name] $method with carry-over (params incl. password streamed over stdin)"
  IT_PLAN_JSON="$(printf '%s' "$params" | jq -c '.profile += {keepSignedIn: true, carry: {files: true, settings: true}}' \
    | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
        "os-cfg rpc call InstallerRpc.$method --params-stdin --uid $uid --timeout 120000" ))" \
    || it_fail "[$name] $method failed: $IT_PLAN_JSON"
  jq 'if type == "object" and has("recoveryKey") then .recoveryKey = "(redacted)" else . end' <<<"$IT_PLAN_JSON" 2>/dev/null \
    || echo "(plan reply is not JSON)"
  IT_PLAN_ID="$(jq -r '.id // empty' <<<"$IT_PLAN_JSON")"
  [[ -n "$IT_PLAN_ID" ]] || it_fail "[$name] plan did not return an id"
  if [[ "$method" != createPortablePlan ]]; then
    jq -e '.carry.settings == true and ((.carry.folders // []) | index("Documents") and index("Pictures"))' <<<"$IT_PLAN_JSON" >/dev/null \
      || it_fail "[$name] the plan does not carry the seeded folders and settings: $(jq -c '.carry' <<<"$IT_PLAN_JSON")"
  fi
}

# it_assert_carry_live_clean <name>: after the install, before the cold boot. The live system
# holds no copy of the sign-in (token) outside the live home, no first-home skeleton, and no
# copy of the carried files in /run, /var/tmp or /tmp.
it_assert_carry_live_clean() {
  local name="$1" spec out
  if [[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 ]]; then
    it_log "[$name] carry-over: live leftover token scan skipped (real sign-in: the harness never holds its token)"
    return 0
  fi
  _it_carry_push_helper "$name"
  spec="$(jq -cn --argjson f "${IT_CARRY_FILES:-[]}" '{shas: [$f[].sha256]}' | base64 -w0)"
  out="$(printf '%s\n' "$IT_CARRY_TOKEN" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "python3 -I $IT_CARRY_HELPER scan-live $spec" ))" || it_fail "[$name] live leftover scan failed: $out"
  it_log "[$name] carry-over, live system after install: $out"
  jq -e '(.hits | length) == 0 and .journalHits == 0 and (.skeletons | length) == 0 and (.copies | length) == 0' <<<"$out" >/dev/null \
    || it_fail "[$name] the live system keeps carry-over leftovers: $out"
  [[ "$(jq '.homeHits | length' <<<"$out")" == 0 ]] || it_warn "[$name] the TEST token is in plain text in the live home: $(jq -c .homeHits <<<"$out")"
}

# it_assert_carry_over <name> [--portable]: on the installed system, after it_assert_first_login.
it_assert_carry_over() {
  local name="$1" no_files=false spec out user
  [[ "${2:-}" == --portable ]] && no_files=true
  [[ -n "${IT_CARRY_TOKEN_SHA:-}" && -n "${IT_CARRY_PROFILE:-}" ]] || it_fail "[$name] it_assert_carry_over without it_carry_seed + it_create_plan_carry"
  user="$(jq -r .username <<<"$IT_CARRY_PROFILE")"
  _it_carry_push_helper "$name"
  spec="$(jq -cn --arg user "$user" --argjson files "$([[ $no_files == true ]] && echo '[]' || echo "${IT_CARRY_FILES:-[]}")" \
    --argjson setting "$([[ $no_files == true ]] && echo null || echo "$IT_CARRY_SETTING")" \
    --arg portal "$IT_CARRY_PORTAL" --arg email "$IT_CARRY_EMAIL" --arg tsha "$IT_CARRY_TOKEN_SHA" \
    --arg wifi "$IT_CARRY_WIFI_NAME" --arg wsha "$IT_CARRY_WIFI_SHA" --argjson profile "$IT_CARRY_PROFILE" \
    --argjson record "$([[ $no_files == true ]] && echo false || echo true)" \
    --argjson real "$([[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 ]] && echo true || echo false)" \
    --argjson offered "$([[ "${IT_CARRY_JOIN_OFFERED:-0}" == 1 ]] && echo true || echo false)" \
    --argjson mesh "$([[ "${IT_CARRY_MESH:-1}" == 0 ]] && echo false || echo true)" \
    --argjson refuse "$([[ "${IT_CARRY_FORCE_REFUSAL:-0}" == 1 ]] && echo true || echo false)" \
    '{user: $user, files: $files, setting: $setting, diskRecord: $record,
      account: (if $real then null else {portalUrl: $portal, email: $email, tokenSha256: $tsha, joinOffered: $offered} end),
      connected: $real, expectRefusal: $refuse, meshExpected: $mesh, wifi: [{name: $wifi, sha256: $wsha}], profile: $profile}' | base64 -w0)"
  if [[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 ]]; then
    # The install carried the working tree (IT_FULL_SYNC at boot): prove it, then the first login.
    it_sh "$name" "grep -q RemoteAgentEnrollInstall /usr/lib/appmage/appmage-dbus-server.py && grep -aq RemoteAgentEnrollInstall /usr/bin/appmage-session-agent" >/dev/null \
      || it_fail "[$name] the installed system does not have the working tree's Root1 / session agent (first join verb missing)"
    [[ -n "${IT_CARRY_PW:-}" ]] || it_fail "[$name] no password kept for the first login"
    # IT_CARRY_FORCE_REFUSAL=1: Root1 must refuse the first join (no installation approval), so
    # the release path runs: the portal's enrolment is given back, nothing is left here.
    if [[ "${IT_CARRY_FORCE_REFUSAL:-0}" == 1 ]]; then
      it_sh "$name" "rm -f /var/lib/appmage/install-join-approval.json" >/dev/null
      it_log "[$name] carry-over: Root1's first-join approval removed (forced refusal)"
    fi
    printf '%s\n' "$IT_CARRY_PW" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
      "os-cfg ui login --user $user --password-stdin --timeout 120000" ) >/dev/null \
      || it_fail "[$name] could not log $user in through the greeter"
    it_log "[$name] carry-over: $user logged in for the first time"
  fi
  out="$(it_sh "$name" "python3 -I $IT_CARRY_HELPER check-installed $spec")" || it_fail "[$name] carry-over check failed to run: $out"
  it_log "[$name] carry-over facts: $(jq -c .facts <<<"$out" 2>/dev/null || echo "$out")"
  [[ "$(jq '.failures | length' <<<"$out" 2>/dev/null)" == 0 ]] \
    || it_fail "[$name] carry-over into the installed system: $(jq -c .failures <<<"$out" 2>/dev/null || echo "$out")"
  [[ "${IT_CARRY_FORCE_REFUSAL:-0}" == 1 ]] && { it_log "[$name] carry-over OK: Root1 refused the first join; signed in, not joined, told why, nothing left here"; return 0; }
  local joinword="no join offered: no consent, no approval"
  [[ "${IT_CARRY_JOIN_OFFERED:-0}" == 1 ]] && joinword="with its join consent and Root1's bound first-join approval"
  [[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 ]] && joinword="joined, mesh up, remote access on"
  [[ "${IT_CARRY_REAL_ACCOUNT:-0}" == 1 && "${IT_CARRY_MESH:-1}" == 0 ]] && joinword="joined, remote access on; mesh NOT checked (IT_CARRY_MESH=0)"
  it_log "[$name] carry-over OK: files, setting, AppMage Account ($joinword), Wi-Fi, region, admin + subvolume home, disk-protection record"
}

# --- App Center: every type lists, one app per Box type installs (2026-12-17) ---
# it_assert_app_center <name> <user>   (the user's password on stdin, never argv)
#   On an installed system after it_assert_first_login. Logs <user> in through the greeter (the
#   same call as it_assert_remote_login) and, in that person's own session, drives App Center's
#   RPCs (scripts/lib/it-app-center-guest.py):
#     1. the account's Machines directory belongs to it, and every App Center type/filter
#        (native, web, Flatpak, Android, Windows, Ubuntu, Arch, ...) lists without a provider error;
#     2. per Box type, one small app installs end to end: the default Box is created when absent
#        ("Create a new Box"), the app installs, shows in the installed list and the launcher, and launches;
#        a Flatpak too, and the user manager's XDG_DATA_DIRS names the account's real Flatpak exports
#        (61-appmage-flatpak-exports, a hard check once that generator is installed).
#   Found 2026-12-17: a root-owned users/<uid> Machines directory on a fresh install broke every
#   Box type (EACCES) and nothing caught it before the owner did.
#   IT_SKIP_APP_CENTER=1 skips it all; IT_APP_CENTER_INSTALL=0 keeps the listing check only (fast);
#   IT_APP_CENTER_PROFILES (default "android windows ubuntu arch flatpak") picks the Box types;
#   IT_APP_CENTER_APP_<profile>=<appId> pins the app; IT_APP_CENTER_TASK_TIMEOUT (s, default 2400) bounds each task.
IT_APP_CENTER_HELPER="/tmp/appmage-it-app-center.py"

it_assert_app_center() {
  local name="$1" user="${2:-}" pw uid out profile pinned
  if [[ "${IT_SKIP_APP_CENTER:-0}" == 1 ]]; then
    # Still take the password line the caller pipes in: returning before the writer has written
    # makes it die of SIGPIPE, and under pipefail a passing run exits 141 (found 2026-12-17).
    IFS= read -r -t 5 _ || true
    it_warn "[$name] App Center checks skipped (IT_SKIP_APP_CENTER=1)"; return 0
  fi
  [[ -n "$user" ]] || user="$(jq -r '.username // empty' <<<"${IT_CARRY_PROFILE:-null}")"
  [[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || it_fail "[$name] it_assert_app_center: no valid user"
  IFS= read -r pw || true
  [[ -n "$pw" ]] || it_fail "[$name] it_assert_app_center: no password on stdin"
  printf '%s\n' "$pw" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "os-cfg ui login --user $user --password-stdin --timeout 120000" ) >/dev/null \
    || it_fail "[$name] could not log $user in through the greeter"
  pw=""
  uid="$(it_sh "$name" "id -u $user" 2>/dev/null | tr -dc 0-9 || true)"
  [[ -n "$uid" ]] || it_fail "[$name] no uid for $user"
  it_sh "$name" "for i in \$(seq 1 40); do systemctl is-active --quiet user-session-server@$uid.service && test -S /run/appmage/sessions/$uid/transport.sock && exit 0; sleep 3; done; exit 1" >/dev/null \
    || it_fail "[$name] $user's session server never came up"
  ( cd "$IT_ROOT_DIR" && just write --instance "$name" "$IT_APP_CENTER_HELPER" scripts/lib/it-app-center-guest.py ) >/dev/null \
    || it_fail "[$name] could not copy the App Center helper"

  out="$(it_sh "$name" "IT_APP_CENTER_TASK_TIMEOUT=${IT_APP_CENTER_TASK_TIMEOUT:-2400} python3 -I $IT_APP_CENTER_HELPER $uid list" | sed -n 's/^RESULT //p')"
  it_log "[$name] App Center lists: $out"
  [[ "$(jq -r .ok <<<"$out" 2>/dev/null)" == true ]] || it_fail "[$name] App Center listing: $(jq -r '.error // .' <<<"$out" 2>/dev/null || echo "$out")"

  if [[ "${IT_APP_CENTER_INSTALL:-1}" != 1 ]]; then it_warn "[$name] App Center installs skipped (IT_APP_CENTER_INSTALL=0)"; return 0; fi
  for profile in ${IT_APP_CENTER_PROFILES:-android windows ubuntu arch flatpak}; do
    [[ "$profile" =~ ^[a-z]+$ ]] || it_fail "[$name] invalid App Center profile '$profile'"
    pinned="IT_APP_CENTER_APP_$profile"; pinned="${!pinned:-}"
    [[ -z "$pinned" || "$pinned" =~ ^[A-Za-z0-9._@:+-]{1,200}$ ]] || it_fail "[$name] invalid pinned app id for $profile"
    it_rig_lock "$name" "App Center $profile download and install"
    it_log "[$name] App Center: installing one $profile app${pinned:+ ($pinned)}"
    out="$(it_sh "$name" "IT_APP_CENTER_TASK_TIMEOUT=${IT_APP_CENTER_TASK_TIMEOUT:-2400} python3 -I $IT_APP_CENTER_HELPER $uid install $profile '$pinned'" | sed -n 's/^RESULT //p')"
    it_rig_unlock
    it_log "[$name] App Center $profile: $out"
    [[ "$(jq -r .ok <<<"$out" 2>/dev/null)" == true ]] || it_fail "[$name] App Center $profile install: $(jq -r '.error // .' <<<"$out" 2>/dev/null || echo "$out")"
  done
  it_log "[$name] App Center OK: every type lists; ${IT_APP_CENTER_PROFILES:-android windows ubuntu arch flatpak} each installed, listed, in the launcher and launched"
}

# --- shared app storage (shared-application-storage.md, "Current default" + release gate) ---
# it_assert_shared_storage <name> <userA>   (one password line on stdin: used for A's greeter login
#   and for the second account B, created here through the real root path `os-cfg user create`;
#   never argv, never logged)
#   On an installed system after it_assert_app_center and it_assert_remote_login (remote KVM only:
#   B's session is a real SSH login, held open from this host, so both accounts are active at once).
#   Uses the setting Root1 reads (/usr/share/appmage/shared-app-storage.json, admin override
#   /var/lib/appmage/config/...): on, a Store app is stored once; off, every copy is private.
#     Store: A and B install the same signed app -> one device payload, no private image for B
#            when on (two private images when off); A uninstalls -> B still launches; A reinstalls.
#     Privacy: B is denied A's Store records, app state/data, mounts, Flatpak and Box stores, the
#            device store.
#     Root1 restart -> B still launches; launch under strace lists no directory in Root1.
#     Flatpak: A and B install the same app; A removes it -> B still launches it.
#     Power cut (sysrq b, no sync) during A's install of a second Store app -> boot, Root1's
#            recovery reports nothing unresolved, A reinstalls and launches it, B's app still launches.
#     Removing B (os-cfg user delete, the Settings removal path) releases B's pins and keeps A's app.
#   IT_SKIP_SHARED_STORAGE=1 skips it all. IT_SHARED_STORAGE_FORCE=store writes the admin
#   override for a qualification run (removed again at the end). IT_SHARED_STORAGE_USER (default
#   e2eshare), IT_SHARED_STORAGE_STORE_APPS ("<X> <Y>", two Store app IDs), IT_SHARED_STORAGE_POWERCUT=0
#   skips the power cut.
#   Prints "SHARED-STORAGE <step> <json>" lines; the measurements are in them.
IT_SHARED_HELPER="/tmp/appmage-it-shared-storage.py"
IT_SS_HOLDS=()

_it_ss() {  # _it_ss <name> <helper args...>: one RESULT json on stdout; fails the run unless ok
  local name="$1"; shift
  local out
  out="$(it_sh "$name" "IT_APP_CENTER_TASK_TIMEOUT=${IT_APP_CENTER_TASK_TIMEOUT:-2400} python3 -I $IT_SHARED_HELPER $*" | sed -n 's/^RESULT //p' | tail -n1 || true)"
  printf 'SHARED-STORAGE %s %s\n' "$1" "$out" >&2
  [[ "$(jq -r .ok <<<"$out" 2>/dev/null)" == true ]] || it_fail "[$name] shared storage '$*': $(jq -r '.error // .' <<<"$out" 2>/dev/null || echo "$out")"
  printf '%s\n' "$out"
}

_it_ss_login_a() {  # password on stdin
  local name="$1" user="$2"
  ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "os-cfg ui login --user $user --password-stdin --timeout 120000" ) >/dev/null \
    || it_fail "[$name] could not log $user in through the greeter"
}

_it_ss_wait_session() {
  it_sh "$1" "for i in \$(seq 1 60); do systemctl is-active --quiet user-session-server@$2.service && test -S /run/appmage/sessions/$2/transport.sock && exit 0; sleep 3; done; exit 1" >/dev/null \
    || it_fail "[$1] the session server for uid $2 never came up"
}

_it_ss_hold_b() {  # password on stdin: B's SSH login, held open in the background (IT_SS_HOLD_PID)
  # The secret file is written here in the foreground (a background job's stdin is /dev/null)
  # and the askpass helper deletes it on its first read, so nothing stays on disk while held.
  local name="$1" user="$2" dir
  _it_rl_endpoint "$name"
  dir="$(mktemp -d "$IT_ROOT_DIR/.runtime/it-askpass.XXXXXX")"; chmod 700 "$dir"
  ( umask 077; cat > "$dir/secret" )
  printf '#!/bin/sh\ncat %q\nrm -f %q\n' "$dir/secret" "$dir/secret" > "$dir/askpass"; chmod 700 "$dir/askpass"
  SSH_ASKPASS="$dir/askpass" SSH_ASKPASS_REQUIRE=force DISPLAY="${DISPLAY:-:0}" \
    setsid ssh -p "$IT_RL_PORT" -o BatchMode=no -o PubkeyAuthentication=no -o IdentitiesOnly=yes -o IdentityAgent=none \
      -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1 \
      -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
      -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=15 -o ServerAliveInterval=30 \
      "$user@$IT_RL_HOST" 'sleep 14400' </dev/null >/dev/null 2>&1 &
  IT_SS_HOLD_PID=$!
  IT_SS_HOLDS+=("$IT_SS_HOLD_PID")
  local i
  for ((i=0; i<30; i++)); do [[ -e "$dir/secret" ]] || break; sleep 1; done
  rm -rf "$dir"
}

_it_ss_agent() {  # B's per-session privilege agent: a graphical (local or remote desktop) session
  # starts it with graphical-session.target; B's SSH session does not, and every Store install
  # goes through it. Started in B's own user manager, as that session would.
  it_sh "$1" "systemctl --user -M $2@ start appmage-session-agent.service && for i in \$(seq 1 20); do test -S /run/user/$3/appmage/session-agent.sock && exit 0; sleep 1; done; exit 1" >/dev/null \
    || it_fail "[$1] $2's session agent did not start"
}

_it_ss_release_b() {  # ends every SSH session this check holds open
  local pid
  for pid in "${IT_SS_HOLDS[@]}"; do kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; done
  IT_SS_HOLDS=(); IT_SS_HOLD_PID=""
}

_it_ss_seat_to() {  # password on stdin: <name> <from-user> <to-user>; ends from-user's seat0 session, logs to-user in there
  local name="$1" from="$2" to="$3" pw
  IFS= read -r pw || true
  it_sh "$name" "s=\$(loginctl list-sessions --no-legend | awk -v u=\"$from\" '\$4==\"seat0\" && \$3!=\"greeter\" && (u==\"\" || \$3==u){print \$1}'); [ -z \"\$s\" ] || loginctl terminate-session \$s; g=\$(id -u greeter); for i in \$(seq 1 40); do os-cfg ui wait-ready login --uid \$g --timeout 5000 >/dev/null 2>&1 && exit 0; sleep 3; done; exit 1" >/dev/null \
    || it_fail "[$name] the greeter did not come back after ending $from's screen session"
  printf '%s\n' "$pw" | _it_ss_login_a "$name" "$to"
  pw=""
}

# The helpers live in the guest's /tmp, so a reboot loses them.
_it_ss_copy_helpers() {
  local name="$1" f
  for f in "$IT_APP_CENTER_HELPER:scripts/lib/it-app-center-guest.py" "$IT_SHARED_HELPER:scripts/lib/it-shared-storage-guest.py"; do
    ( cd "$IT_ROOT_DIR" && just write --instance "$name" "${f%%:*}" "${f#*:}" ) >/dev/null || it_fail "[$name] could not copy ${f#*:}"
  done
}

it_assert_shared_storage() {
  local name="$1" user_a="$2" pw user_b uid_a uid_b out pol x y before after effective again
  if [[ "${IT_SKIP_SHARED_STORAGE:-0}" == 1 ]]; then
    IFS= read -r -t 5 _ || true   # take the piped password line (SIGPIPE, see it_assert_app_center)
    it_warn "[$name] shared storage checks skipped (IT_SKIP_SHARED_STORAGE=1)"; return 0
  fi
  if ! it_is_remote "$name"; then it_warn "[$name] local VM: the shared storage check needs a second account's SSH session (remote KVM instance); skipped"; return 0; fi
  [[ "$user_a" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || it_fail "[$name] it_assert_shared_storage: no valid user"
  IFS= read -r pw || true
  [[ -n "$pw" ]] || it_fail "[$name] it_assert_shared_storage: no password on stdin"
  user_b="${IT_SHARED_STORAGE_USER:-e2eshare}"
  [[ "$user_b" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || it_fail "[$name] invalid IT_SHARED_STORAGE_USER"
  read -r x y <<<"${IT_SHARED_STORAGE_STORE_APPS:-local.me.SubWatch app.omnix.app}"
  [[ "$x" =~ ^[A-Za-z0-9._-]{3,120}$ && "$y" =~ ^[A-Za-z0-9._-]{3,120}$ ]] || it_fail "[$name] IT_SHARED_STORAGE_STORE_APPS needs two Store app IDs"
  _it_ss_copy_helpers "$name"

  # The setting: the shipped default, or a qualification override. Sessions read it at startup.
  pol="$(_it_ss "$name" policy "${IT_SHARED_STORAGE_FORCE:-default}")"
  effective="$(jq -c .effective <<<"$pol")"
  it_log "[$name] shared storage setting: $effective (override: $(jq -r .override <<<"$pol"))"
  uid_a="$(it_sh "$name" "id -u $user_a" | tr -dc 0-9)"
  [[ -n "$uid_a" ]] || it_fail "[$name] no uid for $user_a"
  # A at the screen (the remote-login check ends with a power cycle, at the greeter).
  if ! it_sh "$name" "loginctl list-sessions --no-legend | awk '\$4==\"seat0\"{print \$2}' | grep -qx $uid_a"; then
    _it_ss_seat_to "$name" "" "$user_a" < <(printf '%s\n' "$pw")
  fi
  it_sh "$name" "systemctl restart user-session-server@$uid_a.service" >/dev/null || it_fail "[$name] could not restart $user_a's session server"
  _it_ss_wait_session "$name" "$uid_a"

  # B through the real root path, then a real SSH login (pam_systemd_home activates the home).
  if [[ -z "$(it_sh "$name" "id -u $user_b 2>/dev/null" | tr -dc 0-9)" ]]; then
    printf '%s\n' "$pw" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
      "os-cfg user create $user_b --password-stdin" ) >/dev/null || it_fail "[$name] os-cfg user create $user_b failed"
  fi
  uid_b="$(it_sh "$name" "id -u $user_b" | tr -dc 0-9)"
  [[ -n "$uid_b" ]] || it_fail "[$name] no uid for $user_b"
  it_rig_lock "$name" "shared app storage installs and power cut"
  trap _it_ss_release_b EXIT   # never leave B's held SSH session behind a failed step
  _it_ss_hold_b "$name" "$user_b" < <(printf '%s\n' "$pw")
  _it_ss_wait_session "$name" "$uid_b"
  _it_ss_agent "$name" "$user_b" "$uid_b"
  it_log "[$name] shared storage: A=$user_a($uid_a) at the screen, B=$user_b($uid_b) over SSH"

  # Store.
  before="$(_it_ss "$name" store "$x" "$uid_a" "$uid_b")"
  _it_ss "$name" install "$uid_a" store "$x" >/dev/null
  _it_ss "$name" install "$uid_a" store "$y" >/dev/null
  after="$(_it_ss "$name" store "$x" "$uid_a" "$uid_b")"
  _it_ss "$name" install "$uid_b" store "$x" >/dev/null
  out="$(_it_ss "$name" store "$x" "$uid_a" "$uid_b")"
  if jq -e '.store' <<<"$effective" >/dev/null; then
    [[ "$(jq '.payloads' <<<"$out")" == "$(jq '.payloads' <<<"$after")" ]] || it_fail "[$name] store: B's install of $x added a device payload (not stored once)"
    [[ "$(jq ".privateImages[\"$uid_b\"]" <<<"$out")" == 0 ]] || it_fail "[$name] store: B kept a private image of $x although sharing is on"
    [[ "$(jq '.payloads' <<<"$out")" -ge 1 && "$(jq ".privateImages[\"$uid_a\"]" <<<"$out")" == 0 ]] || it_fail "[$name] store: no device payload, or A kept a private image, although sharing is on"
  else
    [[ "$(jq ".privateImages[\"$uid_b\"]" <<<"$out")" -ge 1 && "$(jq ".privateImages[\"$uid_a\"]" <<<"$out")" -ge 1 ]] || it_fail "[$name] store: sharing off but an account has no private image"
    [[ "$(jq '.payloads' <<<"$out")" == "$(jq '.payloads' <<<"$before")" ]] || it_fail "[$name] store: sharing off but a device payload was published"
  fi
  it_log "[$name] store $x after both installs: $(jq -c '{payloads,pins,deviceBytes,privateImages,privateImageBytes,fsUsed}' <<<"$out")"
  _it_ss "$name" launch "$uid_b" store "$x" >/dev/null
  _it_ss "$name" launch "$uid_a" store "$x" >/dev/null   # so A has a mount for B to be shut out of
  _it_ss "$name" privacy "$uid_a" "$uid_b" "$x" >/dev/null
  _it_ss "$name" uninstall "$uid_a" store "$x" >/dev/null
  _it_ss "$name" launch "$uid_b" store "$x" >/dev/null
  _it_ss "$name" install "$uid_a" store "$x" >/dev/null
  _it_ss "$name" launch "$uid_a" store "$x" >/dev/null
  it_sh "$name" "systemctl restart appmage-dbus-server.service" >/dev/null || it_fail "[$name] could not restart Root1"
  # First open after both restarts: B's session has no cached mount and Root1 no lease, so Root1
  # looks B's grant up again. inotify on the device store: opens by name, no directory listing.
  # (The wait lets Root1's start-up recovery, which does list account folders, finish first.)
  it_sh "$name" "systemctl restart user-session-server@$uid_a.service user-session-server@$uid_b.service" >/dev/null || it_fail "[$name] could not restart the session servers"
  _it_ss_wait_session "$name" "$uid_a"
  _it_ss_wait_session "$name" "$uid_b"
  sleep 15
  out="$(_it_ss "$name" scan-check "$uid_b" "$x")"
  [[ "$(jq .opens <<<"$out")" -gt 0 ]] || it_warn "[$name] scan check saw no device store access (mount path not exercised)"
  _it_ss "$name" launch "$uid_b" store "$x" >/dev/null

  # Flatpak: each account installs and removes on its own; A's removal never takes B's app.
  _it_ss "$name" install "$uid_a" flatpak "${IT_APP_CENTER_APP_flatpak:-com.github.tchx84.Flatseal}" >/dev/null
  _it_ss "$name" install "$uid_b" flatpak "${IT_APP_CENTER_APP_flatpak:-com.github.tchx84.Flatseal}" >/dev/null
  _it_ss "$name" uninstall "$uid_a" flatpak "${IT_APP_CENTER_APP_flatpak:-com.github.tchx84.Flatseal}" >/dev/null
  _it_ss "$name" launch "$uid_b" flatpak "${IT_APP_CENTER_APP_flatpak:-com.github.tchx84.Flatseal}" >/dev/null

  # Power cut during A's install of Y (removed first), then recovery.
  if [[ "${IT_SHARED_STORAGE_POWERCUT:-1}" == 1 ]]; then
    _it_ss "$name" uninstall "$uid_a" store "$y" >/dev/null
    it_log "[$name] power cut (sysrq b, no sync) during $user_a's install of $y"
    it_sh "$name" "systemd-run --quiet --unit=it-ss-install python3 -I $IT_SHARED_HELPER install $uid_a store $y; sleep ${IT_SHARED_STORAGE_CUT_DELAY:-2}; systemd-run --quiet --on-active=1 /bin/sh -c 'echo b > /proc/sysrq-trigger'" >/dev/null || true
    _it_ss_release_b
    sleep 20
    it_wait_graphical "$name" 80 || it_fail "[$name] did not come back after the power cut"
    _it_ss_copy_helpers "$name"
    _it_ss "$name" recovery 0 >/dev/null
    printf '%s\n' "$pw" | _it_ss_login_a "$name" "$user_a"
    _it_ss_wait_session "$name" "$uid_a"
    _it_ss_hold_b "$name" "$user_b" < <(printf '%s\n' "$pw")
    _it_ss_wait_session "$name" "$uid_b"
    _it_ss_agent "$name" "$user_b" "$uid_b"
    _it_ss "$name" install "$uid_a" store "$y" >/dev/null
    _it_ss "$name" launch "$uid_a" store "$y" >/dev/null
    _it_ss "$name" launch "$uid_b" store "$x" >/dev/null
  fi

  # Removing B releases B's pins only.
  before="$(_it_ss "$name" store "$x" "$uid_a" "$uid_b")"
  _it_ss_release_b
  it_sh "$name" "loginctl terminate-user $user_b" >/dev/null 2>&1 || true
  if ! it_sh "$name" "loginctl list-sessions --no-legend | awk '\$4==\"seat0\"{print \$2}' | grep -qx $uid_a" 2>/dev/null; then
    it_sh "$name" "g=\$(id -u greeter); for i in \$(seq 1 40); do os-cfg ui wait-ready login --uid \$g --timeout 5000 >/dev/null 2>&1 && exit 0; sleep 3; done; exit 1" >/dev/null || true
    printf '%s\n' "$pw" | _it_ss_login_a "$name" "$user_a"
    _it_ss_wait_session "$name" "$uid_a"
  fi
  it_sh "$name" "for i in \$(seq 1 60); do loginctl show-user $uid_b >/dev/null 2>&1 || { homectl inspect $user_b 2>/dev/null | grep -q 'State: inactive' && exit 0; }; sleep 3; done; exit 1" >/dev/null || it_warn "[$name] $user_b still has a login session or an active home"
  out="$(_it_ss "$name" places "$uid_b" "$user_b")"
  [[ "$(jq '[.places[]|select(.=="content")]|length' <<<"$out")" -ge 2 ]] || it_fail "[$name] $user_b has too little data outside the home for the deletion check to mean anything: $out"
  it_sh "$name" "os-cfg user delete $user_b" >/dev/null || it_fail "[$name] os-cfg user delete $user_b failed"
  after="$(_it_ss "$name" store "$x" "$uid_a")"
  _it_ss "$name" launch "$uid_a" store "$x" >/dev/null
  if jq -e '.store' <<<"$effective" >/dev/null; then
    [[ "$(jq .pins <<<"$after")" -lt "$(jq .pins <<<"$before")" ]] || it_fail "[$name] store: removing $user_b released no pin"
    [[ "$(jq .payloads <<<"$after")" -ge 1 ]] || it_fail "[$name] store: removing $user_b deleted the payload A still uses"
  fi
  it_log "[$name] after removing $user_b: $(jq -c '{payloads,pins,deviceBytes}' <<<"$after")"
  # The same name again gets the same UID from homed, and must find nothing of the earlier account.
  printf '%s\n' "$pw" | ( cd "$IT_ROOT_DIR" && QGA_STDIN=1 ./scripts/just/run.sh --instance "$name" -- \
    "os-cfg user create $user_b --password-stdin" ) >/dev/null || it_fail "[$name] could not create $user_b again"
  again="$(it_sh "$name" "id -u $user_b" | tr -dc 0-9)"
  [[ -n "$again" ]] || it_fail "[$name] no uid for the second $user_b"
  out="$(_it_ss "$name" places "$again" "$user_b")"
  [[ "$(jq '[.places[]|select(.=="content")]|length' <<<"$out")" == 0 ]] || it_fail "[$name] a new $user_b (uid $again, before $uid_b) finds data of the deleted one: $out"
  [[ "$again" == "$uid_b" ]] || it_warn "[$name] the new $user_b got uid $again, not $uid_b again: reuse of the UID was not exercised"
  it_log "[$name] $user_b made again (uid $again, before $uid_b) starts empty"
  it_sh "$name" "os-cfg user delete $user_b" >/dev/null || it_fail "[$name] could not delete the second $user_b"
  [[ -z "${IT_SHARED_STORAGE_FORCE:-}" ]] || _it_ss "$name" policy default >/dev/null
  trap - EXIT
  it_rig_unlock
  pw=""
  it_log "[$name] shared storage OK (setting $effective)"
}
