#!/usr/bin/env bash
set -euo pipefail

# Boots a persistent Dev VM instance's existing disk with a real, bidirectional
# serial console and a debug kernel command line -- for exactly one situation:
# the guest hangs or drops into emergency mode with no visible cause, and the
# normal `just run-vm --serial-console` / qemu_boot_log.txt path shows nothing
# useful because:
#   1. The shipped kernel cmdline is deliberately silent for a clean boot
#      splash (quiet splash loglevel=3 systemd.show_status=false -- see
#      mkosi.conf's KernelCommandLine=), so ordinary boot failures produce no
#      journal output at all by default.
#   2. The initrd's emergency shell (systemd-sulogin-shell) has no root
#      password set, so you can't just log in and run `journalctl -xb`
#      yourself even once you're looking at the prompt.
#   3. `-serial file:...` (the default backend, used by run-vm.sh) is
#      WRITE-ONLY -- there is no way to type into that prompt at all, and
#      QEMU monitor `sendkey` drives the *virtual keyboard* (the graphical
#      console), not the serial UART, so it can't help either.
#
# This script boots the same disk headless with a real bidirectional unix
# socket backing the serial port, interrupts systemd-boot's own menu (a
# separate thing from the OVMF firmware boot menu that run-vm.sh disables),
# and replaces the kernel command line with a verbose one -- optionally
# adding `rd.break=<target>` to drop into a debug shell (root, no password
# required in this mode) right before that target is reached, e.g.
# `rd.break=initrd-root-fs.target` to inspect state right before
# appmage-initrd-etc-setup.service's dependents would normally run.
#
# Usage: scripts/vm-debug-boot.sh [--instance <name>] [--image-kind <kind>] [--break <target>] [--extra-args "<kernel args>"]
# After boot, connect interactively with: nc -U /tmp/vm-debug-serial.sock
# (a human at a real terminal gets a normal interactive session there; for
# programmatic/agent capture, see AGENTS.md section 7's note on this script
# for the read/write-over-a-unix-socket pattern used to develop this tool.)

INSTANCE_NAME="default"
IMAGE_KIND="dev"
BREAK_TARGET=""
EXTRA_ARGS=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --instance) INSTANCE_NAME="$2"; shift 2 ;;
        --image-kind) IMAGE_KIND="$2"; shift 2 ;;
        --break) BREAK_TARGET="$2"; shift 2 ;;
        --extra-args) EXTRA_ARGS="$2"; shift 2 ;;
        *) echo "Usage: $0 [--instance <name>] [--image-kind <kind>] [--break <systemd-target>] [--extra-args \"<kernel args>\"]" >&2; exit 2 ;;
    esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
source scripts/lib/vm-firmware.sh
OVMF_CODE="$(vm_firmware code)"

IMAGE_DIR="dist/$IMAGE_KIND"
IMAGE_ID="appmageos-$IMAGE_KIND"
IMAGE=$(ls "$IMAGE_DIR/${IMAGE_ID}_"*.raw 2>/dev/null | sort -V | tail -n 1)
[[ -n "$IMAGE" ]] || { echo "No $IMAGE_KIND .raw image found in $IMAGE_DIR/. Run 'just build-os $IMAGE_KIND' first." >&2; exit 1; }

BOOT_IMAGE=".runtime/boot-${INSTANCE_NAME}-$(basename "$IMAGE").qcow2"
[[ -f "$BOOT_IMAGE" ]] || { echo "No boot overlay for instance '$INSTANCE_NAME' at $BOOT_IMAGE -- boot it at least once with 'just instance start --name $INSTANCE_NAME' first." >&2; exit 1; }

pkill -f "qemu-system-x86_64.*$(basename "$BOOT_IMAGE")" 2>/dev/null || true
sleep 1

SOCK=/tmp/vm-debug-serial.sock
MONITOR=/tmp/vm-debug-monitor.sock
rm -f "$SOCK" "$MONITOR"

qemu-system-x86_64 -m 8G -smp 6 -machine q35 \
    -accel kvm -cpu host \
    -boot menu=off,strict=on \
    -drive if=pflash,format=raw,readonly=on,file="$OVMF_CODE" \
    -drive if=pflash,format=raw,file=".runtime/OVMF_VARS_${INSTANCE_NAME}.fd" \
    -netdev user,id=net0 -device virtio-net-pci,netdev=net0,romfile= \
    -drive file="$BOOT_IMAGE",format=qcow2,if=none,id=hd0 \
    -device virtio-blk-pci,drive=hd0,bootindex=1 \
    -display none \
    -chardev socket,id=ser0,path="$SOCK",server=on,wait=off \
    -serial chardev:ser0 \
    -monitor unix:"$MONITOR",server,nowait &
disown

until [[ -S "$SOCK" ]]; do sleep 0.2; done
echo "Booting $BOOT_IMAGE headless, interrupting systemd-boot's menu..."

# systemd-boot's own menu (not the OVMF one) -- spamming 'e' catches its
# brief window reliably without needing precise timing.
( for _ in $(seq 1 300); do printf 'e'; sleep 0.03; done ) | timeout 12 nc -U "$SOCK" >/dev/null 2>&1 || true

CMDLINE="quiet systemd.log_level=debug systemd.log_target=console rd.udev.log_level=3 udev.log_priority=3 console=ttyS0"
[[ -n "$EXTRA_ARGS" ]] && CMDLINE="$CMDLINE $EXTRA_ARGS"
[[ -n "$BREAK_TARGET" ]] && CMDLINE="$CMDLINE rd.break=$BREAK_TARGET"

python3 - "$SOCK" "$CMDLINE" <<'PYEOF'
import socket, sys, time
sock_path, cmdline = sys.argv[1], sys.argv[2]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(sock_path)
s.sendall(b"\x05")          # End of line
time.sleep(0.2)
s.sendall(b"\x7f" * 250)    # Clear whatever's there (including our 'e' spam)
time.sleep(0.5)
s.sendall(cmdline.encode())
time.sleep(0.3)
s.sendall(b"\r")
s.close()
PYEOF

echo "Boot resumed with debug cmdline: $CMDLINE"
echo "Connect interactively with: nc -U $SOCK"
echo "(root shell if --break was used; otherwise whatever the guest reaches -- verbose journal is now flowing to the serial console either way.)"
