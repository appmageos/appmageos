#!/usr/bin/env bash
# ssh-control.sh -- persistent, auto-reconnecting SSH to a dev instance
# (local VM or real remote hardware). Sourced, not executed directly --
# provides ssh_control_connect/ssh_control_run/ssh_control_options as
# functions any harness script can call after setting HOST/PORT/USER/KEY.
#
# This is the extracted, shared version of what device-ssh.sh used to do
# standalone -- every script that needs SSH to an instance (run.sh,
# logs.sh, screenshot.sh's hardware-type path) sources this instead of
# each hand-rolling its own SSH invocation. sync-all.sh's own bespoke
# "ssh_base" array is a known, tracked duplicate of this logic (see
# TASK for build-os/sync dedup) -- new code must not add another one.
#
# Uses SSH ControlMaster+ControlPersist so the expensive TCP+auth
# handshake happens once per instance, not once per command -- this is
# what makes repeated `just run --instance X ...` calls fast.
#
# Required before calling any function below:
#   HOST, PORT, SSH_USER (all set by the caller, typically from
#   instance-store.sh's `show` output)
# Optional:
#   KEY (default: .runtime/ssh/appmage-dev, auto-generated if missing)

ROOT_DIR="${ROOT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
KEY="${KEY:-$ROOT_DIR/.runtime/ssh/appmage-dev}"
CONTROL_DIR="/tmp/appmage-ssh-$UID"
CONTROL_PATH="$CONTROL_DIR/%C"

ssh_control_options() {
  mkdir -p "$CONTROL_DIR"
  if [[ ! -f "$KEY" ]]; then
    mkdir -p "$(dirname "$KEY")"
    ssh-keygen -q -t ed25519 -N "" -C "appmage-dev-workspace" -f "$KEY"
    echo "Generated $KEY. Install $KEY.pub on remote hardware before connecting." >&2
  fi
  local opts=(
    -p "$PORT" -i "$KEY"
    -o BatchMode=yes -o ControlMaster=auto -o ControlPersist=10m
    -o ControlPath="$CONTROL_PATH"
    -o ServerAliveInterval=5 -o ServerAliveCountMax=3
    -o ConnectTimeout=5 -o ConnectionAttempts=3
  )
  case "$HOST" in
    127.0.0.1|localhost|::1)
      # Local VMs get rebuilt/rekeyed constantly -- a stale host key must
      # never make the instance unusable.
      opts+=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR)
      ;;
    *)
      # Real hardware keeps a real, persisted known_hosts -- a changed
      # host key on real hardware IS worth failing loudly on.
      opts+=(-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$ROOT_DIR/.runtime/ssh/known_hosts")
      ;;
  esac
  printf '%s\n' "${opts[@]}"
}

ssh_control_target() { echo "${SSH_USER}@${HOST}"; }

ssh_control_connect() {
  local -a opts; mapfile -t opts < <(ssh_control_options)
  local target; target="$(ssh_control_target)"
  # </dev/null: stdin belongs to the command run afterwards (e.g. a password
  # streamed to `os-cfg ui login --password-stdin`), never to connection setup.
  ssh "${opts[@]}" -O check "$target" >/dev/null 2>&1 </dev/null && return 0
  ssh "${opts[@]}" -MNf "$target" </dev/null
}

# ssh_control_run <command...> -- runs a command on the instance, reusing
# the persistent control connection. Never replay a dispatched command: a
# failed acknowledgement does not prove that the remote mutation did not run.
ssh_control_run() {
  local -a opts; mapfile -t opts < <(ssh_control_options)
  local target; target="$(ssh_control_target)"
  # ssh_control_connect's exit status is checked explicitly here rather
  # than relying on `set -e` to propagate a bare failing call out of a
  # sourced function -- confirmed live this is NOT reliable across how
  # `just` recipes source this file, and a swallowed connect failure
  # here means the next `ssh` call below runs anyway with whatever
  # stale/partial state is lying around. On real hardware (unlike a
  # disposable local VM) that is never an acceptable failure mode: it
  # must hard-stop with a clear error, not silently continue.
  if ! ssh_control_connect; then
    echo "Error: could not establish SSH connection to $target (see ssh output above -- often a changed host key on hardware that was reflashed/rebooted into different media)." >&2
    return 1
  fi
  ssh "${opts[@]}" "$target" "$@"
}
