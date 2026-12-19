#!/usr/bin/env bash
# instance-network.sh -- pull or plug a local dev VM's network cable from the host.
#
#   just instance network off --name <n>     # the guest sees its link go down (offline tests)
#   just instance network on --name <n>      # the link comes back; the guest reconnects itself
#   just instance network status --name <n>
#
# Uses the QEMU monitor's `set_link` on the VM's own NIC, so nothing inside the guest is
# touched: exactly what a person pulling the cable does. While the link is off, `just run`
# over SSH cannot reach the VM (SSH rides the same NIC); run.sh falls back to QGA, or pass
# APPMAGE_RUN_VIA=qga. type=vm only; no root on the host. Nothing is persisted: a VM
# restart brings the link back up.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
usage() { sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

ACTION="${1:-}"; shift || true
NAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name|--instance) NAME="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "Error: unknown argument $1" >&2; usage 2 ;;
  esac
done
[[ -n "$NAME" ]] || { echo "Error: --name is required." >&2; usage 2; }
entry="$("$STORE" show --name "$NAME")"
[[ "$(jq -r '.type' <<<"$entry")" == "vm" ]] || { echo "Error: '$NAME' is not a local VM." >&2; exit 1; }
mon="$(jq -r '.monitorSocket // empty' <<<"$entry")"
[[ -S "$mon" ]] || { echo "Error: no QEMU monitor for '$NAME' ($mon); is it running?" >&2; exit 1; }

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

# The VM's own NIC: the first `type=nic` device (the LAN helper's usb-net adapters are lanN*).
nic="$(hmp "info network" | sed -n -E 's/^([^: ]+): index=[0-9]+,type=nic.*/\1/p' | grep -v '^lan' | head -n1)"
[[ -n "$nic" ]] || { echo "Error: could not find the VM's network card." >&2; exit 1; }

case "$ACTION" in
  off|on)
    out="$(hmp "set_link ${nic} ${ACTION}")"
    [[ -z "$out" ]] || { echo "set_link: $out" >&2; exit 1; }
    if [[ "$ACTION" == off ]]; then echo "${NAME}: network cable unplugged"; else echo "${NAME}: network cable plugged in"; fi
    ;;
  status)
    hmp "info network" | grep -E "^${nic}|^ \\\\ " | head -n 2
    ;;
  *) usage 2 ;;
esac
