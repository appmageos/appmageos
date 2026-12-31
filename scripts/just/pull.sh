#!/usr/bin/env bash
# pull.sh -- copy a file or folder OUT of a dev instance (QEMU VM or real hardware) onto this host,
# the one path behind `just pull --instance <name> <guest_path> <host_dir>` (the reverse of `write`).
# Folders are copied whole (rsync over the persistent SSH control connection; re-running only copies
# what changed). Over QGA (no SSH) only a single file can be pulled.
#
# Usage: pull.sh --instance <name> <guest_path> <host_dir>
# Exit codes: 0 success, 2 bad usage / instance not found, 1 copy failed.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
source "$ROOT_DIR/scripts/lib/instance-args.sh"

usage() { sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

instance_args_parse "$@" || { code=$?; [[ $code -eq 2 ]] && usage 0; echo "Error: --instance <name> is required." >&2; usage 2; }
NAME="$INSTANCE_NAME"
[[ -n "$NAME" ]] || { echo "Error: --instance <name> is required." >&2; usage 2; }
read -ra ARGS <<<"$INSTANCE_REMAINDER"
[[ ${#ARGS[@]} -eq 2 ]] || { echo "Error: usage is pull.sh --instance <name> <guest_path> <host_dir>." >&2; usage 2; }
GUEST_PATH="${ARGS[0]%/}"; HOST_DIR="${ARGS[1]}"
mkdir -p "$HOST_DIR"

entry="$("$STORE" show --name "$NAME" 2>/dev/null)" || { echo "Error: instance '$NAME' not found. Run 'just instance list'." >&2; exit 2; }
type="$(jq -r '.type' <<<"$entry")"

via="${APPMAGE_RUN_VIA:-}"
if [[ "$type" == "vm" && -z "$via" ]]; then
  vmPort="$(jq -r '.sshPort // empty' <<<"$entry")"; [[ -n "$vmPort" || "$NAME" != "default" ]] || vmPort=2222
  if [[ -n "$vmPort" ]] && timeout 2 bash -c "exec 3<>/dev/tcp/127.0.0.1/$vmPort" 2>/dev/null; then via=ssh; else via=qga; fi
fi
if [[ "$type" == "hardware" || ( "$type" == "vm" && "$via" == "ssh" ) ]]; then
  if [[ "$type" == "hardware" ]]; then
    HOST="$(jq -r '.host' <<<"$entry")" PORT="$(jq -r '.port' <<<"$entry")" SSH_USER="$(jq -r '.user' <<<"$entry")"
  else
    PORT="$(jq -r '.sshPort // empty' <<<"$entry")"; [[ -n "$PORT" || "$NAME" != "default" ]] || PORT=2222
    [[ -n "$PORT" ]] || { echo "Error: the VM '$NAME' has no SSH port in the instance list." >&2; exit 2; }
    HOST="127.0.0.1" SSH_USER="root"
  fi
  export HOST PORT SSH_USER
  source "$ROOT_DIR/scripts/lib/ssh-control.sh"
  ssh_control_connect
  opts=(); mapfile -t opts < <(ssh_control_options)
  # rsync reuses the persistent ControlPath connection; -a keeps times so a re-run copies only changes.
  printf -v rsh '%q ' ssh "${opts[@]}"
  # 24 = a file vanished mid-copy (e.g. a render in progress): the rest is copied; warn, do not fail.
  rc=0; rsync -a --info=stats1 -e "$rsh" "$(ssh_control_target):$GUEST_PATH" "$HOST_DIR/" || rc=$?
  [[ $rc -eq 24 ]] && { echo "Warning: some files changed during the copy; re-run to catch them." >&2; exit 0; }
  exit $rc
fi

qgaSocket="$(jq -r '.qgaSocket // empty' <<<"$entry")"
[[ -n "$qgaSocket" ]] || { [[ "$NAME" == "default" && -S /tmp/qemu-ga.sock ]] && qgaSocket=/tmp/qemu-ga.sock || qgaSocket="/tmp/qemu-ga-${NAME}.sock"; }
[[ -S "$qgaSocket" ]] || { echo "Error: no SSH and no QGA socket for '$NAME'." >&2; exit 1; }
echo "Note: SSH is not reachable; QGA can pull a single file only." >&2
QGA_SOCKET_PATH="$qgaSocket" python3 "$ROOT_DIR/scripts/qga-client.py" read "$GUEST_PATH" > "$HOST_DIR/$(basename "$GUEST_PATH")"
