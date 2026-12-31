#!/usr/bin/env bash
# instance.sh -- create/start/stop/delete/list dev instances (QEMU VMs or
# real SSH-reachable hardware), the single lifecycle entry point behind
# `just instance ...`. See project/docs/architecture/specs/
# dev-instance-tooling.md for the full model this implements.
#
# Usage:
#   instance.sh create --name <name> --type vm [--image-kind dev] [--installer] [--headless] [--tpm] [--outputs 1-4] [--usb VENDOR:PRODUCT ...] [--no-osportal]
#   instance.sh create --name <name> --type hardware --host <ip> [--user root] [--port 22]
#   instance.sh update --name <name> [--host <ip>] [--user root] [--port 22]
#   instance.sh start  --name <name> [--no-osportal] [--fresh-disk] (type=vm: boots QEMU; type=hardware: checks reachability)
#   instance.sh stop   --name <name>               (type=vm: kills QEMU; type=hardware: drops the SSH control socket)
#   instance.sh delete --name <name> [--force]     (type=vm: also removes overlay/NVRAM/target-disk files)
#   instance.sh list                                (cross-checked against real process state for type=vm)
#   instance.sh lan attach|detach|status --name <name> [--address a.b.c.d/len] [--segment N] (see instance-lan.sh)
#   instance.sh set-login-secret|login|unlock|clear-login-secret|auth-prompt|wallet-prompt --instance <name> [--user <user>] (see instance-login.sh)
#   instance.sh pointer --instance <name> [--at X,Y|corner] [--uid <uid>] (move the real pointer; see instance-pointer.sh)
#   instance.sh monitor status|enable|plug|unplug --instance <name> [--connector Virtual-2] (see instance-monitor.sh)
#   instance.sh usb-attach|usb-detach --name <name> --usb VENDOR:PRODUCT (running VM only, no reboot)
#   instance.sh remote-vm configure|install|start|stop|status|uninstall --name <name> ... (see remote-vm.sh)
#   instance.sh usb-install --instance <name> --creds-from <instance> [--user <u>] (see usb-install.sh)
#   instance.sh tpm enable|disable|clear|status --name <name>  (virtual TPM 2.0; see instance-tpm.sh)
#   instance.sh boot-installed --name <name> [--window]  (boot the installed disk without the stick)
#
# Exit codes: 0 success, 1 operation failed / instance in wrong state, 2 bad usage.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"

usage() { sed -n '2,23p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

ACTION="${1:-}"; shift || true
# Login automation for dev instances lives in its own script (own --user meaning).
case "$ACTION" in
  login|unlock|set-login-secret|clear-login-secret|auth-prompt|wallet-prompt) exec "$ROOT_DIR/scripts/just/instance-login.sh" "$ACTION" "$@" ;;
  # Move the real pointer (showcase takes park it in a corner so no hover tooltip shows).
  pointer) exec "$ROOT_DIR/scripts/just/instance-pointer.sh" "$@" ;;
  # A second monitor: switch a VM's head on, take it away and give it back.
  monitor) exec "$ROOT_DIR/scripts/just/instance-monitor.sh" "$@" ;;
  # A dev VM on a remote KVM host (registered as type hardware): power/boot medium.
  remote-vm) exec "$ROOT_DIR/scripts/just/remote-vm.sh" "$@" ;;
  # Boot a local VM from the disk its installer wrote, without the stick, as a machine
  # does after an install. Uses the instance's USB passthrough and noNetwork settings.
  boot-installed)
    bi_name=""; bi_args=()
    while [[ $# -gt 0 ]]; do
      case "$1" in --name|--instance) bi_name="$2"; shift 2 ;; *) bi_args+=("$1"); shift ;; esac
    done
    [[ -n "$bi_name" ]] || { echo "Usage: just instance boot-installed --name <n> [--window] [--tpm]" >&2; exit 2; }
    bi_entry="$("$ROOT_DIR/scripts/lib/instance-store.sh" show --name "$bi_name" 2>/dev/null || echo '{}')"
    for bi_id in $(jq -r '.usb // "" | split(",")[] | select(. != "")' <<<"$bi_entry"); do bi_args+=(--usb "$bi_id"); done
    [[ "$(jq -r '.noNetwork // "false"' <<<"$bi_entry")" == "true" ]] && bi_args+=(--no-network)
    [[ "$(jq -r '.tpm // "false"' <<<"$bi_entry")" == "true" && " ${bi_args[*]} " != *" --tpm "* ]] && bi_args+=(--tpm)
    exec "$ROOT_DIR/scripts/cold-boot-vm.sh" "$bi_name" "${bi_args[@]}" ;;
  # Put local dev VMs on one shared LAN segment (hot-plugged USB NIC, no restart).
  lan) exec "$ROOT_DIR/scripts/just/instance-lan.sh" "$@" ;;
  network) exec "$ROOT_DIR/scripts/just/instance-network.sh" "$@" ;;
  # Plug or pull a virtual USB stick (removable usb-storage) into a running local VM.
  usb-drive) exec "$ROOT_DIR/scripts/just/instance-usb-drive.sh" "$@" ;;
  # Install a dev image onto an instance's disk from its USB stick (installer D-Bus flow).
  usb-install) exec "$ROOT_DIR/scripts/just/usb-install.sh" "$@" ;;
  # Virtual TPM 2.0 (swtpm) of a local VM or a remote-vm guest.
  tpm) exec "$ROOT_DIR/scripts/just/instance-tpm.sh" "$@" ;;
esac
# shellcheck source=../lib/vm-tpm.sh
source "$ROOT_DIR/scripts/lib/vm-tpm.sh"
# shellcheck source=../lib/vm-disks.sh
source "$ROOT_DIR/scripts/lib/vm-disks.sh"
NAME=""; TYPE=""; IMAGE_KIND="dev"; INSTALLER=false; HEADLESS=false
HOST=""; SSH_USER="root"; SSH_PORT_ARG="22"; FORCE=false
USB_IDS=(); NO_OSPORTAL=false; TPM=false; FRESH_DISK=false; OUTPUTS=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --type) TYPE="$2"; shift 2 ;;
    --image-kind) IMAGE_KIND="$2"; shift 2 ;;
    --installer) INSTALLER=true; shift ;;
    --headless) HEADLESS=true; shift ;;
    --host) HOST="$2"; shift 2 ;;
    --user) SSH_USER="$2"; shift 2 ;;
    --port) SSH_PORT_ARG="$2"; shift 2 ;;
    --force) FORCE=true; shift ;;
    --usb) USB_IDS+=("$2"); shift 2 ;;
    --no-osportal) NO_OSPORTAL=true; shift ;;
    --tpm) TPM=true; shift ;;
    --fresh-disk) FRESH_DISK=true; shift ;;
    --outputs) OUTPUTS="${2:-}"; [[ "$OUTPUTS" =~ ^[1-4]$ ]] || { echo "Error: --outputs takes 1 to 4." >&2; exit 2; }; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "Error: unrecognized argument '$1'." >&2; usage 2 ;;
  esac
done
[[ -n "$NAME" || "$ACTION" == "list" ]] || { echo "Error: --name is required." >&2; usage 2; }

vm_pid_for() {
  # Matches this instance's own boot overlay path in the process list --
  # never a bare "qemu-system-x86_64" match, which would hit every
  # instance at once (the exact anti-pattern this tooling replaces).
  # Also matches scripts/cold-boot-vm.sh's QEMU (distinct process tag,
  # its drive is the installer target, not a boot-<name>- overlay), so
  # `just run/stop/delete --instance <name>` works during a cold boot.
  # Anchored on qemu-system: run-vm.sh's own `qemu-img create` of the same
  # overlay carries that path too, and under host load it lived long enough
  # to be recorded as the VM's pid -- which then exited, so every later
  # `just run --instance` reported "no running QEMU process" against a
  # perfectly healthy VM (seen 2026-12-01 while a release image compressed).
  pgrep -f "qemu-system[^ ]* .*(boot-${1}-appmageos-.*\.raw\.qcow2|process=qemu-${1}-coldboot)" 2>/dev/null | head -n1 || true
}

case "$ACTION" in
  usb-attach|usb-detach)
    entry="$("$STORE" show --name "$NAME")"
    [[ "$(jq -r '.type' <<<"$entry")" == "vm" ]] || { echo "Error: USB hotplug requires a VM instance." >&2; exit 2; }
    [[ ${#USB_IDS[@]} -eq 1 ]] || { echo "Error: exactly one --usb VENDOR:PRODUCT is required." >&2; exit 2; }
    [[ -n "$(vm_pid_for "$NAME")" ]] || { echo "Error: instance '$NAME' is not running." >&2; exit 1; }
    monitor="$(jq -r '.monitorSocket // empty' <<<"$entry")"
    [[ -S "$monitor" ]] || { echo "Error: instance monitor socket is unavailable." >&2; exit 1; }
    python3 "$ROOT_DIR/scripts/lib/instance-usb.py" --monitor "$monitor" --action "${ACTION#usb-}" --usb "${USB_IDS[0]}"
    ;;
  update)
    entry="$("$STORE" show --name "$NAME")"
    type="$(jq -r '.type' <<<"$entry")"
    [[ "$type" == "hardware" ]] || { echo "Error: update currently supports hardware instances only." >&2; exit 2; }
    fields=()
    [[ -z "$HOST" ]] || fields+=("host=$HOST")
    [[ "$SSH_USER" == "root" && "$(jq -r '.user' <<<"$entry")" != "root" ]] || fields+=("user=$SSH_USER")
    [[ "$SSH_PORT_ARG" == "22" && "$(jq -r '.port' <<<"$entry")" != "22" ]] || fields+=("port=$SSH_PORT_ARG")
    [[ ${#fields[@]} -gt 0 ]] || { echo "Error: update requires --host, --user, or --port." >&2; exit 2; }
    "$STORE" set --name "$NAME" "${fields[@]}"
    echo "Instance '$NAME' updated."
    ;;
  create)
    [[ "$TYPE" == "vm" || "$TYPE" == "hardware" ]] || { echo "Error: --type must be 'vm' or 'hardware'." >&2; usage 2; }
    if [[ "$TYPE" == "hardware" ]]; then
      [[ -n "$HOST" ]] || { echo "Error: --type hardware requires --host." >&2; usage 2; }
      "$STORE" create --name "$NAME" --type hardware "host=$HOST" "user=$SSH_USER" "port=$SSH_PORT_ARG"
    else
      # usb is stored comma-joined (validated VENDOR:PRODUCT tokens have no
      # commas of their own); run-vm.sh itself validates the hex format,
      # so `start` just forwards these back to it unchanged.
      usb_field=""
      IFS=, ; usb_field="${USB_IDS[*]:-}"; unset IFS
      "$STORE" create --name "$NAME" --type vm "imageKind=$IMAGE_KIND" "installer=$INSTALLER" "headless=$HEADLESS" "usb=$usb_field" "noOsportal=$NO_OSPORTAL" "tpm=$TPM" "outputs=${OUTPUTS:-1}"
    fi
    echo "Instance '$NAME' created. Start it with: just instance start --name $NAME"
    ;;
  start)
    entry="$("$STORE" show --name "$NAME")"
    type="$(jq -r '.type' <<<"$entry")"
    if [[ "$type" == "hardware" ]]; then
      host="$(jq -r '.host' <<<"$entry")"; port="$(jq -r '.port' <<<"$entry")"; user="$(jq -r '.user' <<<"$entry")"
      echo "Instance '$NAME' is real hardware ($user@$host:$port) -- nothing to boot, checking reachability..."
      export HOST="$host" PORT="$port" SSH_USER="$user"
      source "$ROOT_DIR/scripts/lib/ssh-control.sh"
      if ssh_control_run true; then echo "Reachable."; else echo "Error: could not reach $user@$host:$port over SSH." >&2; exit 1; fi
      exit 0
    fi
    existing_pid="$(vm_pid_for "$NAME")"
    [[ -z "$existing_pid" ]] || { echo "Error: instance '$NAME' already has a running QEMU process (PID $existing_pid)." >&2; exit 1; }
    image_kind="$(jq -r '.imageKind // "dev"' <<<"$entry")"
    installer="$(jq -r '.installer // "false"' <<<"$entry")"
    headless="$(jq -r '.headless // "false"' <<<"$entry")"
    usb_field="$(jq -r '.usb // empty' <<<"$entry")"
    no_osportal="$(jq -r '.noOsportal // "false"' <<<"$entry")"
    tpm="$(jq -r '.tpm // "false"' <<<"$entry")"
    no_network="$(jq -r '.noNetwork // "false"' <<<"$entry")"
    outputs="$(jq -r '.outputs // "1"' <<<"$entry")"
    # A one-start override must not change the persisted instance policy.
    [[ "$NO_OSPORTAL" == "true" ]] && no_osportal=true
    args=(--instance "$NAME" --image-kind "$image_kind")
    [[ "$installer" == "true" ]] && args+=(--installer)
    [[ "$headless" == "true" ]] && args+=(--headless)
    [[ "$no_osportal" == "true" ]] && args+=(--no-osportal)
    # No wired network: a passed-through Wi-Fi dongle (usb) is the only way online.
    [[ "$no_network" == "true" ]] && args+=(--no-network)
    [[ "$FRESH_DISK" == "true" ]] && args+=(--fresh-disk)
    [[ "$outputs" =~ ^[2-4]$ ]] && args+=(--outputs "$outputs")
    if [[ "$tpm" == "true" ]]; then
      # QEMU is not running (checked above), so any swtpm still holding this
      # instance's state is a leftover from an interrupted start.
      vm_tpm_stop "$(vm_tpm_state_dir "$NAME")"
      args+=(--tpm)
    fi
    if [[ -n "$usb_field" ]]; then
      IFS=, read -ra usb_ids <<<"$usb_field"
      for id in "${usb_ids[@]}"; do args+=(--usb "$id"); done
    fi
    log="$ROOT_DIR/.runtime/instance-${NAME}.log"
    echo "Starting instance '$NAME': run-vm.sh ${args[*]} (log: $log)"
    # QEMU installs its own SIGHUP handler, overriding nohup's inherited ignore.
    # A separate session prevents a short-lived tool/PTY from hanging up the VM.
    nohup setsid -- "$ROOT_DIR/scripts/run-vm.sh" "${args[@]}" < /dev/null > "$log" 2>&1 &
    launcher=$!
    disown
    # Wait while the launcher is still working, not a fixed 30s: before QEMU
    # it may cold-start OSPortal, which took ~90s after a host reboot
    # (2026-12-02) and made this report failure while the VM then booted
    # unrecorded, breaking every later `just run --instance`.
    for _ in $(seq 1 300); do
      pid="$(vm_pid_for "$NAME")"
      [[ -n "$pid" ]] && break
      kill -0 "$launcher" 2>/dev/null || break
      sleep 1
    done
    [[ -n "$pid" ]] || { echo "Error: QEMU never started for '$NAME' -- see $log. Its last lines:" >&2; tail -n 12 "$log" >&2; exit 1; }
    ssh_port="$(sed -n 's/^Control endpoints: SSH 127\.0\.0\.1:\([0-9]*\).*/\1/p' "$log" | head -n1)"
    # run-vm.sh's own socket-naming convention special-cases "default" to
    # the plain, suffix-less paths -- must match exactly here or this
    # overwrites run-vm.sh's own (correct) self-registration with a path
    # nothing is actually listening on (confirmed live: this silently
    # broke every `run --instance default` call after `instance start`).
    if [[ "$NAME" == "default" ]]; then
      qga_sock="/tmp/qemu-ga.sock"; mon_sock="/tmp/qemu-monitor.sock"
    else
      qga_sock="/tmp/qemu-ga-${NAME}.sock"; mon_sock="/tmp/qemu-monitor-${NAME}.sock"
    fi
    "$STORE" set --name "$NAME" "pid=$pid" "qgaSocket=$qga_sock" "monitorSocket=$mon_sock" "sshPort=${ssh_port:-unknown}"
    echo "Instance '$NAME' running (PID $pid)."
    ;;
  stop)
    entry="$("$STORE" show --name "$NAME")"
    type="$(jq -r '.type' <<<"$entry")"
    if [[ "$type" == "hardware" ]]; then
      host="$(jq -r '.host' <<<"$entry")"; port="$(jq -r '.port' <<<"$entry")"; user="$(jq -r '.user' <<<"$entry")"
      export HOST="$host" PORT="$port" SSH_USER="$user"
      source "$ROOT_DIR/scripts/lib/ssh-control.sh"
      opts=(); mapfile -t opts < <(ssh_control_options)
      ssh "${opts[@]}" -O exit "$(ssh_control_target)" 2>/dev/null || true
      echo "Dropped SSH control connection to '$NAME' (hardware itself is untouched)."
      exit 0
    fi
    pid="$(vm_pid_for "$NAME")"
    [[ -n "$pid" ]] || { vm_tpm_stop "$(vm_tpm_state_dir "$NAME")"; echo "Instance '$NAME' is not running."; exit 0; }
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 10); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    vm_tpm_stop "$(vm_tpm_state_dir "$NAME")"   # normally already gone (swtpm --terminate)
    rm -f "/tmp/qemu-ga-${NAME}.sock" "/tmp/qemu-monitor-${NAME}.sock"
    echo "Instance '$NAME' stopped (was PID $pid)."
    ;;
  delete)
    entry="$("$STORE" show --name "$NAME" 2>/dev/null)" || { echo "Error: instance '$NAME' not found." >&2; exit 1; }
    type="$(jq -r '.type' <<<"$entry")"
    if [[ "$type" == "vm" ]]; then
      pid="$(vm_pid_for "$NAME")"
      if [[ -n "$pid" ]]; then
        $FORCE || { echo "Error: instance '$NAME' is running (PID $pid). Stop it first, or pass --force." >&2; exit 1; }
        "${BASH_SOURCE[0]}" stop --name "$NAME"
      fi
      # The one command that deletes a VM's state, because that is what it is for. Files kept
      # by --fresh-disk stay.
      vm_tpm_stop "$(vm_tpm_state_dir "$NAME")"
      while IFS= read -r file; do
        echo "Deleting $file ($(du -sh -- "$file" | cut -f1), last changed $(date -r "$file" '+%Y-%m-%d %H:%M'))"
        rm -rf -- "$file" "$file.made-by" "$file.base"
      done < <(vm_instance_files "$ROOT_DIR" "$NAME")
      rm -f "$ROOT_DIR/.runtime/instance-${NAME}.log"
    fi
    "$STORE" delete --name "$NAME"
    echo "Instance '$NAME' fully deleted."
    ;;
  list) "$STORE" list; vm_disks_kept "$ROOT_DIR" >&2 ;;
  -h|--help|"") usage 0 ;;
  *) echo "Error: unknown action '$ACTION'." >&2; usage 2 ;;
esac
