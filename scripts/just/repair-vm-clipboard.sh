#!/usr/bin/env bash
# Usage: just repair-vm-clipboard <instance> <uid>
# Repair SPICE startup links and start clipboard agents without desktop restart.
# Requires an exclusive service-restart reservation and a logged-in VM user.
set -euo pipefail
if [[ "${1:-}" = --help || "${1:-}" = -h ]]; then
  sed -n '2,4p' "$0"; exit 0
fi
[[ $# = 2 && "$1" =~ ^[a-zA-Z0-9_-]+$ && "$2" =~ ^[0-9]+$ && "$2" != 0 ]] || exit 2
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
entry=$(scripts/lib/instance-store.sh show --name "$1")
[[ $(jq -r .type <<< "$entry") = vm ]] || { printf '%s\n' 'SPICE repair requires a VM instance.' >&2; exit 2; }
just run --instance "$1" -- test -e /dev/virtio-ports/com.redhat.spice.0
just run --instance "$1" -- ln -sfn /usr/lib/systemd/system/spice-vdagentd.socket /usr/lib/systemd/system/sockets.target.wants/spice-vdagentd.socket
just run --instance "$1" -- ln -sfn /usr/lib/systemd/user/spice-vdagent.service /usr/lib/systemd/user/graphical-session.target.wants/spice-vdagent.service
just run --instance "$1" -- systemctl daemon-reload
just run --instance "$1" -- systemctl start spice-vdagentd.socket
just run --instance "$1" -- systemctl --user --machine="$2@.host" daemon-reload
just run --instance "$1" -- systemctl --user --machine="$2@.host" start appmage-clipboard-sync.service spice-vdagent.service
just run --instance "$1" -- systemctl --user --machine="$2@.host" is-active appmage-clipboard-sync.service spice-vdagent.service
