#!/usr/bin/env bash
# run.sh -- run a shell command on a dev instance (QEMU VM or real
# hardware), the one path behind `just run --instance <name> <command>`.
# Replaces the old separate guest-run (QGA-only) / device-run (SSH-only)
# split: this picks the right transport for the instance's type
# automatically, so callers never need to know or care which one it is.
#
#   type=vm       -> QEMU Guest Agent (QGA) over its per-instance socket.
#                     Fast, no network/SSH setup needed inside the guest.
#   type=hardware -> persistent, auto-reconnecting SSH (scripts/lib/ssh-control.sh).
#                     The only transport that makes sense for a real machine.
#
# This is a plain shell-exec path, deliberately -- it is NOT routed
# through this OS's own RPC surfaces (os-cfg, InstallerRpc, etc.). Use
# those directly only when the thing under test IS the RPC surface
# itself; for ordinary dev-loop work (check a file, read a log, confirm
# a unit's state) plain shell is simpler and doesn't require the app
# layer to be healthy in the first place.
#
# Usage: run.sh --instance <name> -- <command...>
# Exit codes: 0 success, whatever the remote command returned on failure,
# 2 bad usage / instance not found.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/scripts/lib/instance-store.sh"
source "$ROOT_DIR/scripts/lib/instance-args.sh"

usage() { sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'; exit "${1:-2}"; }

instance_args_parse "$@" || { code=$?; [[ $code -eq 2 ]] && usage 0; echo "Error: --instance <name> is required." >&2; usage 2; }
NAME="$INSTANCE_NAME"
[[ -n "$NAME" ]] || { echo "Error: --instance <name> is required." >&2; usage 2; }
# INSTANCE_REMAINDER must start with a literal "--" separator, matching
# this script's documented usage -- the rest, kept as ONE opaque string,
# is the remote command. It is deliberately never re-split by this
# script (see instance-args.sh's own header for why re-splitting is
# exactly the bug this replaced).
case "$INSTANCE_REMAINDER" in
  "-- "*) CMD="${INSTANCE_REMAINDER#-- }" ;;
  "--") CMD="" ;;
  *) echo "Error: expected '--' before the command. Usage: run.sh --instance <name> -- <command...>" >&2; usage 2 ;;
esac
[[ -n "$CMD" ]] || { echo "Error: no command given. Usage: run.sh --instance <name> -- <command...>" >&2; usage 2; }

# A folder on the instance whose programs come before the system's own; test-apps-live.mjs puts a recorder there.
if [[ -n "${APPMAGE_RUN_PROGRAMS_FIRST:-}" ]]; then
  [[ "$APPMAGE_RUN_PROGRAMS_FIRST" =~ ^/run/appmage-live-ran-[a-z0-9]+$ ]] || { echo "Not a folder for programs of a test: $APPMAGE_RUN_PROGRAMS_FIRST" >&2; exit 2; }
  CMD="export PATH=$APPMAGE_RUN_PROGRAMS_FIRST:\$PATH; $CMD"
fi

entry="$("$STORE" show --name "$NAME" 2>/dev/null)" || { echo "Error: instance '$NAME' not found. Run 'just instance list'." >&2; exit 2; }
type="$(jq -r '.type' <<<"$entry")"

if [[ "$type" == "hardware" ]]; then
  HOST="${APPMAGE_INSTANCE_HOST_OVERRIDE:-$(jq -r '.host' <<<"$entry")}" PORT="$(jq -r '.port' <<<"$entry")" SSH_USER="$(jq -r '.user' <<<"$entry")"
  export HOST PORT SSH_USER
  source "$ROOT_DIR/scripts/lib/ssh-control.sh"
  ssh_control_run "$CMD"
  exit $?
fi

# type=vm: QGA. A VM with no pid recorded (never started, or the record
# is stale after a crash) gets a clear error instead of a confusing QGA
# timeout -- confirmed live this is exactly the kind of failure that
# used to waste time guessing whether the VM was even up.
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
sshPort="$(jq -r '.sshPort // empty' <<<"$entry")"
if [[ -z "$sshPort" && "$NAME" == "default" ]]; then sshPort="2222"; fi
# SSH is the default path for a VM too (2026-12-06): a QGA call that times out leaves qemu-ga
# spinning at 100% CPU inside the guest, and guest-exec buffers all output until the command ends.
# QGA is used when SSH is not reachable (early boot, no sshd) or with APPMAGE_RUN_VIA=qga.
# Choose the path before dispatch, never from the result of a dispatched command:
# a timeout can lose an acknowledgement after the command already started.
via="${APPMAGE_RUN_VIA:-}"
if [[ -z "$via" ]]; then
  if [[ -n "$sshPort" ]] && timeout 2 bash -c "exec 3<>/dev/tcp/127.0.0.1/$sshPort" 2>/dev/null; then via=ssh; else via=qga; fi
fi
if [[ -S "$qgaSocket" && "$via" != "ssh" ]]; then
  # QGA_ACTION=output: collect the output of an earlier command by its guest PID (just instance-output).
  if QGA_SOCKET_PATH="$qgaSocket" python3 "$ROOT_DIR/scripts/qga-client.py" "${QGA_ACTION:-run}" "$CMD"; then
    exit 0
  else
    exit $?
  fi
fi

if [[ -n "$sshPort" ]]; then
  HOST="127.0.0.1" PORT="$sshPort" SSH_USER="root"
  export HOST PORT SSH_USER
  source "$ROOT_DIR/scripts/lib/ssh-control.sh"
  ssh_control_run "$CMD"
  exit $?
fi
exit 1
