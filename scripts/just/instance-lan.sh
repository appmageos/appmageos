#!/usr/bin/env bash
# instance-lan.sh -- put local dev VMs on one shared LAN segment, without a restart.
#
#   just instance lan attach --name <n> --address 192.168.77.11/24 [--segment 1]
#   just instance lan detach --name <n> [--segment 1]
#   just instance lan status --name <n>
#
# Each VM's own network is QEMU user-mode (SLIRP): it reaches the host and the internet,
# but two VMs never see each other, and both are 10.0.2.15. `attach` hot-plugs a USB
# network adapter (usb-net on the VM's qemu-xhci, so no PCIe hot-plug slot is needed)
# backed by a host-local multicast socket (230.77.0.<segment>, loopback only), then
# brings it up in the guest with the given address. Every VM attached to the same
# segment shares one Ethernet broadcast domain. Nothing is persisted: the adapter
# and its address are gone after the VM restarts, and `detach` removes them earlier.
# Used for two-machine LAN checks (mesh P1-AC4/AC12). type=vm only; no root on the host.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
usage() { sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

ACTION="${1:-}"; shift || true
NAME=""; ADDRESS=""; SEGMENT=1
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name|--instance) NAME="$2"; shift 2 ;;
    --address) ADDRESS="$2"; shift 2 ;;
    --segment) SEGMENT="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "Error: unknown argument $1" >&2; usage 2 ;;
  esac
done
[[ -n "$NAME" ]] || { echo "Error: --name is required." >&2; usage 2; }
[[ "$SEGMENT" =~ ^[0-9]+$ && "$SEGMENT" -ge 1 && "$SEGMENT" -le 254 ]] || { echo "Error: --segment is 1-254." >&2; exit 2; }
entry="$("$STORE" show --name "$NAME")"
[[ "$(jq -r '.type' <<<"$entry")" == "vm" ]] || { echo "Error: '$NAME' is not a local VM." >&2; exit 1; }
mon="$(jq -r '.monitorSocket // empty' <<<"$entry")"
[[ -S "$mon" ]] || { echo "Error: no QEMU monitor for '$NAME' ($mon); is it running?" >&2; exit 1; }

id="lan${SEGMENT}"
# A stable, locally administered MAC per instance and segment.
mac="$(printf '%s-%s' "$NAME" "$SEGMENT" | sha256sum | sed -E 's/^(..)(..)(..)(..).*/52:54:\1:\2:\3:\4/')"

hmp() {
  python3 - "$mon" "$1" <<'PY'
import socket, sys, time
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
out = drain()
lines = [l for l in out.replace("\r", "").split("\n") if l.strip() and not l.startswith("(qemu)") and sys.argv[2] not in l and "\x1b" not in l]
print("\n".join(lines))
PY
}

guest() { "$ROOT_DIR/scripts/just/run.sh" --instance "$NAME" -- "$@"; }

case "$ACTION" in
  attach)
    [[ "$ADDRESS" =~ ^[0-9.]+/[0-9]+$ ]] || { echo "Error: --address a.b.c.d/len is required." >&2; exit 2; }
    # Idempotent: an adapter already on this segment is only (re)addressed.
    if ! hmp "info network" | grep -q "^${id}dev:"; then
      out="$(hmp "netdev_add socket,id=${id},mcast=230.77.0.${SEGMENT}:47700,localaddr=127.0.0.1")"
      [[ -z "$out" ]] || { echo "netdev_add: $out" >&2; exit 1; }
      out="$(hmp "device_add usb-net,id=${id}dev,netdev=${id},mac=${mac}")"
      [[ -z "$out" ]] || { echo "device_add: $out" >&2; exit 1; }
    fi
    script="$(mktemp)"; trap 'rm -f "$script"' EXIT
    cat >"$script" <<SH
set -e
for _ in \$(seq 1 30); do
  # usb-net presents the MAC with its first byte changed: match the other five.
  ifname=\$(for i in /sys/class/net/*; do case "\$(cat \$i/address)" in *"${mac#*:}") echo "\${i##*/}"; break;; esac; done)
  [ -n "\$ifname" ] && break; sleep 1
done
[ -n "\$ifname" ] || { echo "adapter $mac did not appear"; exit 1; }
ip link set "\$ifname" up
ip addr replace "$ADDRESS" dev "\$ifname"
echo "\$ifname $ADDRESS"
SH
    "$ROOT_DIR/scripts/just/write.sh" --instance "$NAME" "/tmp/appmage-lan-${id}.sh" "$script" >/dev/null
    guest sh "/tmp/appmage-lan-${id}.sh"
    ;;
  detach)
    hmp "device_del ${id}dev" || true
    sleep 1
    hmp "netdev_del ${id}" || true
    echo "detached ${id} from ${NAME}"
    ;;
  status)
    hmp "info network" | grep -E "^${id}|lan[0-9]+" || echo "no LAN segment on ${NAME}"
    ;;
  *) usage 2 ;;
esac
