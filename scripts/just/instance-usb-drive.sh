#!/usr/bin/env bash
# instance-usb-drive.sh -- plug or pull a virtual USB stick into a running local dev VM.
#
#   just instance usb-drive plug --name <n> [--size 32G] [--fresh]
#   just instance usb-drive unplug --name <n>
#   just instance usb-drive status --name <n>
#
# Hot-plugs a removable usb-storage device (qemu-xhci) backed by a qcow2 file in the VM disk
# directory, so the guest sees a real pendrive arriving: the installer's "set up a USB drive"
# path can be tested end to end without passing a physical stick through. --fresh recreates
# the backing file (an empty stick). The file survives unplug and VM restarts until --fresh.
# Uses the QEMU monitor only; nothing inside the guest is touched. type=vm only; no root.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

ACTION="${1:-}"; shift || true
NAME=""; SIZE="32G"; FRESH=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name|--instance) NAME="$2"; shift 2 ;;
    --size) SIZE="$2"; shift 2 ;;
    --fresh) FRESH=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "Error: unknown argument $1" >&2; usage 2 ;;
  esac
done
[[ -n "$NAME" ]] || { echo "Error: --name is required." >&2; usage 2; }
[[ "$SIZE" =~ ^[0-9]+[GM]$ ]] || { echo "Error: --size must look like 32G or 512M." >&2; exit 2; }
entry="$("$STORE" show --name "$NAME")"
[[ "$(jq -r '.type' <<<"$entry")" == "vm" ]] || { echo "Error: '$NAME' is not a local VM." >&2; exit 1; }
mon="$(jq -r '.monitorSocket // empty' <<<"$entry")"
[[ -S "$mon" ]] || { echo "Error: no QEMU monitor for '$NAME' ($mon); is it running?" >&2; exit 1; }

DISK_DIR="$ROOT_DIR/${APPMAGE_VM_DISK_DIR:-.runtime/vm-disks}"
STICK="$DISK_DIR/usb-stick-${NAME}.qcow2"
ID="usbstick0"

hmp() {
  python3 - "$mon" "$1" <<'PY'
import socket, sys
s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(sys.argv[1])
def drain():
    buf = b""
    while not buf.rstrip().endswith(b"(qemu)"):
        try:
            chunk = s.recv(65536)
        except socket.timeout:
            break
        if not chunk:
            break
        buf += chunk
    return buf.decode(errors="replace")
drain()
s.sendall(sys.argv[2].encode() + b"\n")
out = drain().replace("\r", "")
lines = [l for l in out.split("\n") if l.strip() and not l.startswith("(qemu)") and "\x1b" not in l and not l.startswith(sys.argv[2])]
print("\n".join(lines))
PY
}

plugged() { hmp "info usb" | grep -q "ID: $ID"; }

case "$ACTION" in
  plug)
    if plugged; then echo "$NAME: USB stick already plugged in ($STICK)"; exit 0; fi
    mkdir -p "$DISK_DIR"
    if [[ $FRESH -eq 1 || ! -f "$STICK" ]]; then
      rm -f "$STICK"
      qemu-img create -q -f qcow2 "$STICK" "$SIZE"
    fi
    out="$(hmp "drive_add 0 if=none,id=$ID,file=$STICK,format=qcow2")"
    [[ "$out" == *OK* ]] || { echo "Error: QEMU refused the drive: $out" >&2; exit 1; }
    out="$(hmp "device_add usb-storage,drive=$ID,id=$ID,removable=on,serial=APPMAGE-USB-STICK")"
    [[ -z "$out" ]] || { hmp "drive_del $ID" >/dev/null || true; echo "Error: QEMU refused the USB device: $out" >&2; exit 1; }
    echo "$NAME: USB stick plugged in ($(qemu-img info -U --output=json "$STICK" | jq -r '."virtual-size" / 1073741824 | floor')G, $STICK)"
    ;;
  unplug)
    if ! plugged; then echo "$NAME: no USB stick plugged in"; exit 0; fi
    hmp "device_del $ID" >/dev/null
    echo "$NAME: USB stick pulled out (the file is kept: $STICK)"
    ;;
  status)
    if plugged; then echo "$NAME: USB stick plugged in ($STICK)"; else echo "$NAME: no USB stick plugged in"; fi
    ;;
  *) usage 2 ;;
esac
