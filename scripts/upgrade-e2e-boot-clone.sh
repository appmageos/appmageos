#!/usr/bin/env bash
set -euo pipefail
# Boot a CoW clone of an upgrade-golden disk in a cold-boot VM, reusing
# the installer-written NVRAM. One iteration of the A/B upgrade e2e loop
# starts here. Registers the instance so `just run --instance <name>`
# addresses it.
#
# Usage: scripts/upgrade-e2e-boot-clone.sh <instance> [golden-basename]
#   golden-basename defaults to release-0.2.0

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

N="${1:?Usage: $0 <instance> [golden-basename]}"
GOLD="${2:-release-0.2.0}"
GOLD_DIR="$ROOT_DIR/.runtime/upgrade-golden"
GOLD_DISK="$GOLD_DIR/${GOLD}.qcow2"
GOLD_NVRAM="$GOLD_DIR/${GOLD}.OVMF_VARS.fd"
[[ -f "$GOLD_DISK"  ]] || { echo "no golden disk: $GOLD_DISK" >&2; exit 1; }
[[ -f "$GOLD_NVRAM" ]] || { echo "no golden nvram: $GOLD_NVRAM" >&2; exit 1; }

VM_DISK_DIR="${APPMAGE_VM_DISK_DIR:-$ROOT_DIR/.runtime/vm-disks}"
CLONE="$VM_DISK_DIR/installer-target-${N}.qcow2"
NVRAM="$ROOT_DIR/.runtime/OVMF_VARS_${N}.fd"

pkill -f "process=qemu-${N}-coldboot" 2>/dev/null || true
sleep 2
# shellcheck source=lib/vm-disks.sh
source "$ROOT_DIR/scripts/lib/vm-disks.sh"
vm_instance_clear "$ROOT_DIR" "$N"

qemu-img create -q -f qcow2 -F qcow2 -b "$(readlink -f "$GOLD_DISK")" "$CLONE"
cp "$GOLD_NVRAM" "$NVRAM"
vm_disk_made "$CLONE" "$NVRAM"
echo "==> clone: $CLONE  (backing $(readlink -f "$GOLD_DISK"))"
echo "==> nvram: $NVRAM"

log="$ROOT_DIR/.runtime/upg-coldboot-${N}.log"
APPMAGE_VM_MEM="${APPMAGE_VM_MEM:-4G}" APPMAGE_VM_SMP="${APPMAGE_VM_SMP:-3}" \
  setsid nohup "$ROOT_DIR/scripts/cold-boot-vm.sh" "$N" --image-kind release --target "$CLONE" \
  > "$log" 2>&1 < /dev/null &
disown
for i in $(seq 1 8); do
  pgrep -f "process=qemu-${N}-coldboot" >/dev/null && break
  sleep 2
done
pgrep -f "process=qemu-${N}-coldboot" >/dev/null || { cat "$log" >&2; echo "cold-boot QEMU did not start" >&2; exit 1; }
echo "==> QEMU up; log: $log"

# Wait for graphical.target via QGA.
for i in $(seq 1 60); do
  a="$( ( cd "$ROOT_DIR" && just run --instance "$N" -- "systemctl is-active graphical.target" ) 2>/dev/null || true )"
  [[ "$a" == active ]] && { echo "==> graphical.target active after ~$((i*3))s"; exit 0; }
  sleep 3
done
echo "WARNING: graphical.target not active within timeout -- VM may still be usable" >&2
exit 0
