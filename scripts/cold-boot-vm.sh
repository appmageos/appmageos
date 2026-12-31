#!/usr/bin/env bash
set -euo pipefail
# Cold-boot the disk a previous installer run wrote to -- as its own
# primary UEFI disk, in a genuinely separate QEMU process, exactly like a
# real machine restarting after the install finishes.
#
# The whole point: it reuses the instance's existing
# .runtime/OVMF_VARS_<name>.fd UNMODIFIED. That file IS the EFI NVRAM the
# installer's `efibootmgr` calls wrote into; carrying it forward is the
# only way "did the machine actually boot into the installed system, via
# the boot entry the installer registered" becomes a real, checkable
# question. The live installer medium is NOT attached (unless
# --keep-installer-usb), so the GPT-label / fw_cfg-bootindex ambiguities
# that made the in-place e2e scripts give up on this don't exist here.
#
# Shares path/socket conventions with run-vm.sh so `just run --instance
# <name>` and the installer-e2e.sh helpers address it transparently.
#
# Usage: cold-boot-vm.sh <instance> [--keep-installer-usb]
#          [--image-kind dev|release] [--target <qcow2>] [--serial-console] [--tpm] [--window]
#
# --window opens the same interactive window (SPICE, sound, clipboard) as a plain
# `just instance start`, for a person who goes on using the system they installed.
#
# --usb VENDOR:PRODUCT (repeatable) passes a host USB device through, as run-vm.sh
# does (e.g. a Wi-Fi dongle). --no-network gives the VM no wired network at all
# (QGA still works; SSH does not).
#
# --secure-boot uses the Secure Boot firmware (OVMF_CODE_4M.secboot.fd, SMM on). With no
# NVRAM yet for the instance it starts from empty vars: Setup Mode, no keys, exactly
# like a PC whose keys were cleared. Enroll from the boot menu; from then on the
# firmware enforces signatures (TASK-219).
#
# --tpm attaches the instance's virtual TPM 2.0 (same swtpm state as
# `run-vm.sh --tpm` / `just instance create --tpm`, scripts/lib/vm-tpm.sh), so an
# encrypted install made under that TPM unlocks on this cold boot (TASK-910).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
# shellcheck source=scripts/lib/qemu-accel.sh
source "$ROOT_DIR/scripts/lib/qemu-accel.sh"

INSTANCE=""
KEEP_USB=false
IMAGE_KIND="dev"
TARGET_OVERRIDE=""
SERIAL_CONSOLE=false
USE_TPM=false
WINDOW=false
PASS_USB=()
NO_NETWORK=false
SECURE_BOOT=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep-installer-usb) KEEP_USB=true; shift ;;
    --image-kind) IMAGE_KIND="${2:?}"; shift 2 ;;
    --target) TARGET_OVERRIDE="${2:?}"; shift 2 ;;
    --serial-console) SERIAL_CONSOLE=true; shift ;;
    --tpm) USE_TPM=true; shift ;;
    --window) WINDOW=true; shift ;;
    --usb) [[ "${2:-}" =~ ^([0-9a-fA-F]{4}):([0-9a-fA-F]{4})$ ]] || { echo "--usb needs VENDOR:PRODUCT" >&2; exit 2; }
      PASS_USB+=(-device "usb-host,vendorid=0x${BASH_REMATCH[1]},productid=0x${BASH_REMATCH[2]}"); shift 2 ;;
    --no-network) NO_NETWORK=true; shift ;;
    --secure-boot) SECURE_BOOT=true; shift ;;
    -h|--help) sed -n '2,33p' "$0"; exit 0 ;;
    --*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [[ -z "$INSTANCE" ]] && { INSTANCE="$1"; shift; } || { echo "Unexpected arg: $1" >&2; exit 2; } ;;
  esac
done
[[ -n "$INSTANCE" && "$INSTANCE" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo "Usage: cold-boot-vm.sh <instance> [--keep-installer-usb]" >&2; exit 2; }

OVMF_VARS=".runtime/OVMF_VARS_${INSTANCE}.fd"
source "$ROOT_DIR/scripts/lib/vm-firmware.sh"
OVMF_CODE="$(vm_firmware code)"
MACHINE=q35
SB_ARGS=()
if [[ "$SECURE_BOOT" == true ]]; then
  OVMF_CODE="$(vm_firmware secboot)"
  MACHINE=q35,smm=on
  SB_ARGS=(-global driver=cfi.pflash01,property=secure,value=on)
  [[ -f "$OVMF_VARS" ]] || { install -m 0644 "$(vm_firmware vars)" "$OVMF_VARS"; echo "==> Secure Boot: new NVRAM in Setup Mode ($OVMF_VARS)" >&2; }
fi
[[ -f "$OVMF_VARS" ]] || {
  echo "No EFI NVRAM for instance '$INSTANCE' at $OVMF_VARS." >&2
  echo "Cold boot only makes sense after an installer run on this instance -- that run's" >&2
  echo "OVMF vars carry the boot entry the installer registered. Run the install first." >&2
  exit 1
}

VM_DISK_DIR="${APPMAGE_VM_DISK_DIR:-$ROOT_DIR/.runtime/vm-disks}"
if [[ -n "$TARGET_OVERRIDE" ]]; then
  TARGET_DISK="$TARGET_OVERRIDE"
else
  blank="$VM_DISK_DIR/installer-target-${INSTANCE}.qcow2"
  fixture="$VM_DISK_DIR/installer-target-fixture-${INSTANCE}.qcow2"
  if [[ -f "$blank" && -f "$fixture" ]]; then
    echo "Both a blank and a fixture installer target exist for '$INSTANCE'." >&2
    echo "Pass --target <path> to disambiguate ($blank | $fixture)." >&2
    exit 1
  elif [[ -f "$fixture" ]]; then
    TARGET_DISK="$fixture"
  elif [[ -f "$blank" ]]; then
    TARGET_DISK="$blank"
  else
    echo "No installer target disk found for '$INSTANCE' under $VM_DISK_DIR." >&2
    exit 1
  fi
fi
echo "==> Cold-booting installed disk: $TARGET_DISK"
echo "==> Reusing EFI NVRAM (installer-written): $OVMF_VARS"

# Same socket/port conventions as run-vm.sh.
QGA_SOCKET="/tmp/qemu-ga.sock"; MONITOR_SOCKET="/tmp/qemu-monitor.sock"
if [[ "$INSTANCE" != "default" ]]; then
  QGA_SOCKET="/tmp/qemu-ga-${INSTANCE}.sock"
  MONITOR_SOCKET="/tmp/qemu-monitor-${INSTANCE}.sock"
fi
SSH_PORT="$(jq -r --arg n "$INSTANCE" '.instances[$n].sshPort // empty' .runtime/instances.json 2>/dev/null || true)"
if [[ -z "$SSH_PORT" ]]; then
  name_hash="$(printf '%s' "$INSTANCE" | cksum | awk '{print $1}')"
  SSH_PORT=$((22000 + name_hash % 1000))
fi
"$ROOT_DIR/scripts/lib/instance-store.sh" create --name "$INSTANCE" --type vm >/dev/null 2>&1 || true
# `exec` below keeps this same PID, so recording $$ now makes
# `just run --instance <name>` (which checks the stored .pid) work
# against the cold-boot VM.
"$ROOT_DIR/scripts/lib/instance-store.sh" set --name "$INSTANCE" \
  "pid=$$" "sshPort=$SSH_PORT" "qgaSocket=$QGA_SOCKET" "monitorSocket=$MONITOR_SOCKET" >/dev/null 2>&1 || true

qemu_accel_detect
echo "==> Acceleration: $QEMU_ACCEL_LABEL"

RENDER_NODE="${APPMAGE_VM_RENDER_NODE:-/dev/dri/renderD128}"
[[ -e "$RENDER_NODE" ]] || { echo "No DRM render node at $RENDER_NODE (set APPMAGE_VM_RENDER_NODE)." >&2; exit 1; }

USB_ARGS=()
if [[ "$KEEP_USB" == true ]]; then
  # "User left the installer USB in." Reuses the CoW overlay from the
  # install run; recreates it from the base image if it was cleaned up.
  IMAGE_DIR="dist/$IMAGE_KIND"
  BASE_IMAGE="$(ls "$IMAGE_DIR/appmageos-${IMAGE_KIND}_"*.raw 2>/dev/null | sort -V | tail -n1 || true)"
  [[ -n "$BASE_IMAGE" ]] || { echo "--keep-installer-usb needs the $IMAGE_KIND base image; none in $IMAGE_DIR." >&2; exit 1; }
  # Deliberately NOT named .runtime/boot-<name>-*.qcow2 -- that pattern is
  # how instance.sh's vm_pid_for() finds the run-vm.sh process, and we
  # don't want `just instance` mistaking this cold-boot QEMU for one.
  USB_OVERLAY=".runtime/coldboot-usb-${INSTANCE}.qcow2"
  # shellcheck source=lib/vm-disks.sh
  source "$ROOT_DIR/scripts/lib/vm-disks.sh"
  vm_disk_clear "$USB_OVERLAY"
  qemu-img create -q -f qcow2 -F raw -b "$(readlink -f "$BASE_IMAGE")" "$USB_OVERLAY"
  vm_disk_made "$USB_OVERLAY"
  echo "==> Also attaching the installer USB (removable): $USB_OVERLAY"
  USB_ARGS=(
    -drive "file=$USB_OVERLAY,format=qcow2,if=none,id=installerusb"
    -device usb-storage,drive=installerusb,removable=true
  )
fi

SERIAL_LOG="qemu_coldboot_${INSTANCE}.log"
SERIAL_ARGS=(-serial "file:$SERIAL_LOG")
[[ "$SERIAL_CONSOLE" == true ]] && SERIAL_ARGS=(-serial stdio)

NET_ARGS=(-netdev user,id=net0,hostfwd=tcp:127.0.0.1:"$SSH_PORT"-:22 -device virtio-net-pci,netdev=net0,romfile=)
[[ "$NO_NETWORK" == true ]] && NET_ARGS=(-nic none)

echo "==> Control endpoints: SSH 127.0.0.1:$SSH_PORT, QGA $QGA_SOCKET, serial $SERIAL_LOG"
# No bootindex on any device: OVMF boots purely from its NVRAM BootOrder,
# which is exactly the thing under test. `menu=off` keeps it non-interactive;
# no `strict=on` so OVMF's own fallback (\EFI\BOOT\BOOTX64.EFI) still applies,
# matching real firmware -- the guest-side check reads BootCurrent/BootOrder
# to see which path actually won.
# Dev QEMU: `just build-dev-qemu` builds the host's QEMU plus tools/custom-builds/qemu/patches/ (upright
# virtio-gpu-gl hardware cursor, QEMU #2315) into .runtime/qemu-dev; it is used whenever
# present. APPMAGE_VM_QEMU overrides the binary. Guests pair it with
# /etc/appmage/compositor-cursor=hardware (an unpatched QEMU draws that cursor upside down).
QEMU_BIN="${APPMAGE_VM_QEMU:-}"
if [[ -z "$QEMU_BIN" ]]; then
    QEMU_BIN=qemu-system-x86_64
    _dev_qemu="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.runtime/qemu-dev/bin/qemu-system-x86_64"
    [[ -x "$_dev_qemu" ]] && QEMU_BIN="$_dev_qemu"
fi
# The dev build ships no firmware; use the host's (same QEMU version), as Ubuntu's own binary does.
QEMU_DATA_ARGS=()
[[ "$QEMU_BIN" == */.runtime/qemu-dev/* ]] && QEMU_DATA_ARGS=(-L /usr/share/qemu -L /usr/share/seabios -L /usr/lib/ipxe/qemu)
echo "QEMU: $QEMU_BIN" >&2

TPM_ARGS=()
if [[ "$USE_TPM" == true ]]; then
  # shellcheck source=scripts/lib/vm-tpm.sh
  source "$ROOT_DIR/scripts/lib/vm-tpm.sh"
  TPM_STATE_DIR="$(vm_tpm_state_dir "$INSTANCE")"
  vm_tpm_stop "$TPM_STATE_DIR"
  vm_tpm_start "$TPM_STATE_DIR"
  vm_tpm_qemu_args "$VM_TPM_SOCKET"
  TPM_ARGS=("${VM_TPM_ARGS[@]}")
  echo "==> Virtual TPM 2.0: swtpm PID $VM_TPM_PID, state $TPM_STATE_DIR" >&2
fi

DISPLAY_ARGS=(-display "egl-headless,rendernode=$RENDER_NODE")
if [[ "$WINDOW" == true ]]; then
  # Same as run-vm.sh's interactive display.
  DISPLAY_ARGS=(-device virtio-tablet-pci -display spice-app,gl=on,show-cursor=off -spice agent-mouse=off -audio driver=pa,model=hda
    -chardev spicevmc,id=vdagent,name=vdagent -device virtserialport,chardev=vdagent,name=com.redhat.spice.0)
fi

exec "$QEMU_BIN" "${QEMU_DATA_ARGS[@]}" -m "${APPMAGE_VM_MEM:-8G}" -smp "${APPMAGE_VM_SMP:-6}" -machine "$MACHINE" "${SB_ARGS[@]}" \
  -name "guest=appmageos-${INSTANCE}-coldboot,process=qemu-${INSTANCE}-coldboot" \
  "${QEMU_ACCEL_ARGS[@]}" \
  -boot menu=off \
  -drive if=pflash,format=raw,readonly=on,file="$OVMF_CODE" \
  -drive if=pflash,format=raw,file="$OVMF_VARS" \
  "${NET_ARGS[@]}" \
  -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
  -device qemu-xhci \
  -chardev socket,path="$QGA_SOCKET",server=on,wait=off,id=qga0 \
  -device virtio-serial-pci -device virtserialport,chardev=qga0,name=org.qemu.guest_agent.0 \
  -monitor unix:"$MONITOR_SOCKET",server,nowait \
  -drive "file=$TARGET_DISK,format=qcow2,if=none,id=hd0" \
  -device virtio-blk-pci,drive=hd0,serial=APPMAGE-INSTALLER-TARGET \
  "${USB_ARGS[@]}" \
  "${PASS_USB[@]}" \
  "${TPM_ARGS[@]}" \
  -device virtio-vga-gl,edid=on,xres=1920,yres=1080 \
  "${DISPLAY_ARGS[@]}" \
  "${SERIAL_ARGS[@]}"
