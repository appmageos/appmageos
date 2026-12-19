#!/usr/bin/env bash
# instance-tpm.sh -- the virtual TPM 2.0 (swtpm) of a dev VM, behind
# `just instance tpm ...`. For encrypted-install testing
# (disk-encryption-and-home-storage.md §11).
#
#   instance-tpm.sh enable  --name <n>   give a local VM a TPM from its next start (stores tpm=true)
#   instance-tpm.sh disable --name <n>   no TPM from its next start; the state is kept
#   instance-tpm.sh clear   --name <n>   wipe the TPM state with the VM stopped: the next boot
#                                        sees a new, empty TPM (a cleared TPM or a moved disk)
#   instance-tpm.sh status  --name <n>   setting, state, swtpm process
#
# Local VMs (type vm): state in ~/.local/state/appmage-vm-tpm/<n> (scripts/lib/vm-tpm.sh).
# Remote-vm guests (type hardware with a KVM host): clear/status go to
# `just instance remote-vm tpm-clear|status`; enable/disable is
# `remote-vm configure ... --tpm|--no-tpm` plus `remote-vm install`.
# Exit codes: 0 ok, 1 wrong state, 2 bad usage.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
# shellcheck source=../lib/vm-tpm.sh
source "$ROOT_DIR/scripts/lib/vm-tpm.sh"

usage() { sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }
die() { echo "Error: $*" >&2; exit "${2:-2}"; }

ACTION="${1:-}"; shift || true
NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name|--instance) NAME="${2:-}"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) die "unknown argument '$1'" ;;
  esac
done
[[ "$ACTION" =~ ^(enable|disable|clear|status)$ ]] || usage 2
[[ "$NAME" =~ ^[A-Za-z0-9_-]+$ ]] || die "--name <instance> is required."
entry="$("$STORE" show --name "$NAME" 2>/dev/null)" || die "instance '$NAME' not found." 1
type="$(jq -r '.type' <<<"$entry")"

if [[ "$type" == "hardware" ]]; then
  [[ -n "$(jq -r '.kvmHost // empty' <<<"$entry")" ]] \
    || die "'$NAME' is real hardware; its TPM is the machine's own (clear it in the firmware setup)." 1
  case "$ACTION" in
    clear) exec "$ROOT_DIR/scripts/just/remote-vm.sh" tpm-clear --name "$NAME" ;;
    status) exec "$ROOT_DIR/scripts/just/remote-vm.sh" status --name "$NAME" ;;
    *) die "for a remote VM run: just instance remote-vm configure --name $NAME --kvm-host ... --disk ... --$([[ $ACTION == enable ]] && echo tpm || echo no-tpm), then: just instance remote-vm install --name $NAME" ;;
  esac
fi

dir="$(vm_tpm_state_dir "$NAME")"
vm_running() {
  pgrep -f "qemu-system[^ ]* .*(boot-${NAME}-appmageos-.*\.raw\.qcow2|process=qemu-${NAME}-coldboot)" >/dev/null 2>&1
}

case "$ACTION" in
  enable|disable)
    value=true; [[ "$ACTION" == disable ]] && value=false
    "$STORE" set --name "$NAME" "tpm=$value"
    note=""; vm_running && note=" It is running: the change applies at its next start (just instance stop/start)."
    echo "Instance '$NAME': virtual TPM $([[ $value == true ]] && echo enabled || echo disabled).$note"
    ;;
  clear)
    vm_running && die "instance '$NAME' is running; stop it first (just instance stop --name $NAME)." 1
    vm_tpm_stop "$dir"
    if [[ -d "$dir" ]]; then
      find "$dir" -mindepth 1 -delete
      echo "Cleared the virtual TPM of '$NAME' ($dir). The next boot sees a new, empty TPM."
    else
      echo "Instance '$NAME' has no virtual TPM state yet; nothing to clear."
    fi
    ;;
  status)
    echo "instance:  $NAME"
    echo "setting:   tpm=$(jq -r '.tpm // "false"' <<<"$entry") (applies at start)"
    echo "state dir: $dir"
    if [[ -f "$dir/tpm2-00.permall" ]]; then
      echo "state:     present ($(stat -c '%y' "$dir/tpm2-00.permall" | cut -d. -f1))"
    else
      echo "state:     none (a new TPM is made at the next start)"
    fi
    if pid="$(vm_tpm_pid "$dir")"; then echo "swtpm:     running (PID $pid)"; else echo "swtpm:     not running"; fi
    if vm_running; then echo "vm:        running"; else echo "vm:        stopped"; fi
    ;;
esac
