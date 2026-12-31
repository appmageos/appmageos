#!/usr/bin/env bash
# write.sh -- copy a local file into a dev instance (QEMU VM or real
# hardware), the one path behind `just write --instance <name> <guest_path> <host_path>`.
# Same transport auto-selection as run.sh: QGA for type=vm, persistent
# SSH (via scp, reusing the same control connection) for type=hardware.
#
# Usage: write.sh --instance <name> <guest_path> <host_path>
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
[[ ${#ARGS[@]} -eq 2 ]] || { echo "Error: usage is write.sh --instance <name> <guest_path> <host_path>." >&2; usage 2; }
GUEST_PATH="${ARGS[0]}"; HOST_PATH="${ARGS[1]}"
[[ -f "$HOST_PATH" ]] || { echo "Error: host file not found: $HOST_PATH" >&2; exit 2; }

# A dropped connection (scp ends with 255) is tried once more: copying a file twice is harmless, a command isn't.
copy_over_ssh() {
  local code=0
  scp "$@" "$HOST_PATH" "$(ssh_control_target):$GUEST_PATH" || code=$?
  [[ $code -eq 255 ]] || exit "$code"
  echo "The connection dropped while copying; trying once more." >&2
  sleep 2; ssh_control_connect || true
  scp "$@" "$HOST_PATH" "$(ssh_control_target):$GUEST_PATH"; exit $?
}

entry="$("$STORE" show --name "$NAME" 2>/dev/null)" || { echo "Error: instance '$NAME' not found. Run 'just instance list'." >&2; exit 2; }
type="$(jq -r '.type' <<<"$entry")"

# A VM uses its forwarded SSH port by default, as run.sh does; QGA when SSH is not reachable
# or with APPMAGE_RUN_VIA=qga.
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
  # scp takes the port via -P, not ssh's -p -- ssh_control_options is
  # shared with ssh/ssh_control_run callers, so remap here rather than
  # forking a second options builder.
  scp_opts=()
  for ((i = 0; i < ${#opts[@]}; i++)); do
    if [[ "${opts[i]}" == "-p" ]]; then
      scp_opts+=(-P "${opts[i+1]}")
      i=$((i + 1))
    else
      scp_opts+=("${opts[i]}")
    fi
  done
  # scp reuses the persistent ControlPath connection instead of a fresh handshake.
  copy_over_ssh "${scp_opts[@]}"
fi

pid="$(jq -r '.pid // empty' <<<"$entry")"
if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
  echo "Error: instance '$NAME' has no running QEMU process. Run 'just instance start --name $NAME' first." >&2
  exit 2
fi
qgaSocket="$(jq -r '.qgaSocket // empty' <<<"$entry")"
if [[ -z "$qgaSocket" ]]; then
  if [[ -S "/tmp/qemu-ga-${NAME}.sock" ]]; then
    qgaSocket="/tmp/qemu-ga-${NAME}.sock"
  elif [[ "$NAME" == "default" && -S "/tmp/qemu-ga.sock" ]]; then
    qgaSocket="/tmp/qemu-ga.sock"
  else
    qgaSocket="/tmp/qemu-ga-${NAME}.sock"
  fi
fi
if [[ -S "$qgaSocket" ]]; then
  if QGA_SOCKET_PATH="$qgaSocket" python3 "$ROOT_DIR/scripts/qga-client.py" write "$GUEST_PATH" "$HOST_PATH"; then
    exit 0
  fi
fi

# Fallback to SSH / scp for VM with port mapping
sshPort="$(jq -r '.sshPort // empty' <<<"$entry")"
if [[ -z "$sshPort" && "$NAME" == "default" ]]; then sshPort="2222"; fi
if [[ -n "$sshPort" ]]; then
  HOST="127.0.0.1" PORT="$sshPort" SSH_USER="root"
  export HOST PORT SSH_USER
  source "$ROOT_DIR/scripts/lib/ssh-control.sh"
  ssh_control_connect
  opts=(); mapfile -t opts < <(ssh_control_options)
  scp_opts=()
  for ((i = 0; i < ${#opts[@]}; i++)); do
    if [[ "${opts[i]}" == "-p" ]]; then
      scp_opts+=(-P "${opts[i+1]}")
      i=$((i + 1))
    else
      scp_opts+=("${opts[i]}")
    fi
  done
  copy_over_ssh "${scp_opts[@]}"
fi

echo "Error: Could not copy file to instance '$NAME': neither QGA socket nor SSH port reachable." >&2
exit 1
