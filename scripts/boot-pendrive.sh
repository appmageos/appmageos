#!/usr/bin/env bash
set -euo pipefail

# Boots a *physical* USB drive (a real burned AppMageOS install/live image)
# directly in QEMU via a protective qcow2 overlay -- every VM write lands
# only in the disposable overlay file, the physical device itself is never
# touched. This is the routine "does the pendrive I just burned/tested on
# real hardware actually boot cleanly" sanity check, and the base for
# poking at real-hardware-reported bugs (journal on the actual persisted
# install, actual EDID/resolution behavior, etc.) without needing the
# physical machine in hand.
#
# Usage: scripts/boot-pendrive.sh [--device /dev/sdX] [--no-network]
#                                  [--xres N] [--yres N] [--serial-console]
# --device defaults to auto-detecting the sole removable USB disk; pass it
#   explicitly whenever more than one is plugged in (the script refuses to
#   guess and lists candidates instead).
# --no-network strips the netdev entirely (0 NICs, not just unreachable --
#   this is what real-hardware "no network cable/AP" cannot reproduce, since
#   a NIC still exists there even with no carrier; use this to specifically
#   probe network-absence-shaped bugs).
# --xres/--yres override the virtual GPU's advertised EDID resolution
#   (default 1920x1080) -- useful for reproducing/ruling out resolution
#   bugs without needing the physical monitor in hand (see TASK-080).
# --serial-console attaches a real bidirectional serial socket at
#   /tmp/qemu-serial.sock instead of the default write-only log file, for
#   interacting with an emergency shell (Ctrl-D lives at byte 0x04) when
#   something goes wrong early enough that the guest agent never comes up.
#
# Reuses the "default" instance's QGA/monitor socket paths, so
# `just run --instance default --`/`just boot-timing-report` work against it exactly like
# an ordinary `just instance start` session -- stop any other "default" VM first.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
source scripts/lib/vm-firmware.sh
OVMF_CODE="$(vm_firmware code)"

DEVICE=""
NETWORK=true
XRES=1920
YRES=1080
SERIAL_CONSOLE=false
while [[ $# -gt 0 ]]; do
    case "$1" in
        --device) DEVICE="$2"; shift 2 ;;
        --no-network) NETWORK=false; shift ;;
        --xres) XRES="$2"; shift 2 ;;
        --yres) YRES="$2"; shift 2 ;;
        --serial-console) SERIAL_CONSOLE=true; shift ;;
        *) echo "Usage: $0 [--device /dev/sdX] [--no-network] [--xres N] [--yres N] [--serial-console]" >&2; exit 2 ;;
    esac
done

if [[ -z "$DEVICE" ]]; then
    mapfile -t candidates < <(lsblk -dno NAME,TRAN,RM | awk '$2=="usb" && $3=="1" {print "/dev/"$1}')
    if [[ ${#candidates[@]} -eq 0 ]]; then
        echo "No removable USB block device found. Pass one explicitly with --device /dev/sdX." >&2
        exit 1
    elif [[ ${#candidates[@]} -gt 1 ]]; then
        echo "Multiple removable USB devices found -- pass one explicitly with --device:" >&2
        printf '  %s\n' "${candidates[@]}" >&2
        exit 1
    fi
    DEVICE="${candidates[0]}"
fi
[[ -b "$DEVICE" ]] || { echo "Not a block device: $DEVICE" >&2; exit 1; }

echo "Booting physical device $DEVICE via a disposable protective overlay (device itself is never written to)."
mkdir -p .runtime
# This run's own files, gone when its VM ends: never another VM's disk or UEFI settings.
RUN_DIR="$(mktemp -d "$PWD/.runtime/boot-pendrive-XXXXXX")"
trap 'rm -rf -- "$RUN_DIR"' EXIT
OVERLAY="$RUN_DIR/overlay.qcow2"
OVMF_VARS="$RUN_DIR/OVMF_VARS.fd"
BACKING_BYTES="$(sudo blockdev --getsize64 "$DEVICE")"
sudo qemu-img create -q -f qcow2 -F raw -b "$DEVICE" -o "size=$BACKING_BYTES" "$OVERLAY"
sudo chown "$(id -u):$(id -g)" "$OVERLAY"
cp "$(vm_firmware vars)" "$OVMF_VARS"; chmod 644 "$OVMF_VARS"

pkill -f "qemu-system-x86_64.*boot-pendrive-[^/]*/overlay" 2>/dev/null || true
sleep 1
rm -f /tmp/qemu-ga.sock /tmp/qemu-monitor.sock /tmp/qemu-serial.sock

NET_ARGS=(-netdev user,id=net0 -device virtio-net-pci,netdev=net0,romfile=)
# QEMU adds its own default NIC (e1000 + usermode SLIRP, with real outbound
# internet access) whenever no -net/-nic/-netdev option is given AT ALL --
# omitting NET_ARGS here is NOT the same as having no network (confirmed
# live 2026-08-19: a VM launched this way could reach the real internet via
# that implicit default NIC despite --no-network being passed). -nic none
# is the only way to actually get zero network devices.
[[ "$NETWORK" == false ]] && NET_ARGS=(-nic none)

SERIAL_ARGS=(-serial file:qemu_boot_log.txt)
[[ "$SERIAL_CONSOLE" == true ]] && SERIAL_ARGS=(-chardev socket,id=ser0,path=/tmp/qemu-serial.sock,server=on,wait=off -serial chardev:ser0)

echo "Network: $NETWORK | EDID: ${XRES}x${YRES} | Serial: $([[ "$SERIAL_CONSOLE" == true ]] && echo "interactive socket" || echo "log file")"

{ sudo env XDG_RUNTIME_DIR="/run/user/$(id -u)" qemu-system-x86_64 -m 8G -smp 6 -machine q35 \
    -accel kvm -cpu host \
    -boot menu=off,strict=on \
    -drive if=pflash,format=raw,readonly=on,file="$OVMF_CODE" \
    -drive if=pflash,format=raw,file="$OVMF_VARS" \
    -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0 \
    -device virtio-tablet-pci -device qemu-xhci \
    "${NET_ARGS[@]}" \
    -chardev socket,path=/tmp/qemu-ga.sock,server=on,wait=off,id=qga0 -device virtio-serial-pci -device virtserialport,chardev=qga0,name=org.qemu.guest_agent.0 \
    -chardev spicevmc,id=vdagent,name=vdagent -device virtserialport,chardev=vdagent,name=com.redhat.spice.0 \
    -monitor unix:/tmp/qemu-monitor.sock,server,nowait \
    -drive file="$OVERLAY",format=qcow2,if=none,id=hd0${APPMAGE_VM_DRIVE_CACHE:+,cache=$APPMAGE_VM_DRIVE_CACHE}${APPMAGE_VM_DRIVE_AIO:+,aio=$APPMAGE_VM_DRIVE_AIO} \
    -device virtio-blk-pci,drive=hd0,bootindex=1 \
    -device virtio-vga-gl,edid=on,xres="$XRES",yres="$YRES" -display spice-app,gl=on,show-cursor=off -spice agent-mouse=off \
    "${SERIAL_ARGS[@]}" || true; rm -rf -- "$RUN_DIR"; } &
trap - EXIT
disown
sleep 2
sudo chown "$(id -u):$(id -g)" /tmp/qemu-ga.sock /tmp/qemu-monitor.sock 2>/dev/null || true
[[ "$SERIAL_CONSOLE" == true ]] && { sudo chown "$(id -u):$(id -g)" /tmp/qemu-serial.sock 2>/dev/null || true; }
echo "Launched. 'just run --instance default -- <cmd>' works once the guest agent comes up."
[[ "$SERIAL_CONSOLE" == true ]] && echo "Interact with the serial console: nc -U /tmp/qemu-serial.sock (Ctrl-D is byte 0x04, root password login is intentionally disabled)."
