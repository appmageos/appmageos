#!/usr/bin/env bash
# Recover a disconnected external development runtime mount. No disk repair,
# registry replacement, forced unmount, broad process kill or implicit restart.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
usage() {
  echo 'Usage: just recover-dev-runtime --instance <name> [--apply]'
  echo 'Default is inspection only. --apply stops only the validated named VM and restarts the configured failed external mount through systemd/polkit.'
  echo 'Requires explicit user authorization and an exclusive coordinator reservation. Host privilege approval may be required.'
}
NAME=""; APPLY=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) NAME="${2:?instance name required}"; shift 2 ;;
    --apply) APPLY=true; shift ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
[[ "$NAME" =~ ^[a-zA-Z0-9_-]{1,10}$ ]] || { usage >&2; exit 2; }
[[ -L "$ROOT_DIR/.runtime" ]] || { echo 'Runtime is not an external symlink; refusing mount recovery.' >&2; exit 2; }
runtime_target="$(readlink "$ROOT_DIR/.runtime")"
[[ "$runtime_target" == /mnt/*/runtime ]] || { echo 'Recovery supports only an explicit /mnt/.../runtime symlink.' >&2; exit 2; }
mount_target="${runtime_target%/runtime}"
options="$(findmnt -rn --mountpoint "$mount_target" -t ext4 -o OPTIONS)"
[[ ",$options," == *,shutdown,* ]] || { echo 'Mount is not a failed shutdown ext4 mount; no recovery performed.' >&2; exit 2; }
unit="$(systemd-escape --path --suffix=mount "$mount_target")"
auto_unit="${unit%.mount}.automount"
config="$(systemctl cat "$unit")"
grep -Fxq "Where=$mount_target" <<<"$config" || { echo 'Configured mount destination does not match runtime.' >&2; exit 2; }
device="$(sed -n 's/^What=\(\/dev\/disk\/by-uuid\/[a-fA-F0-9-]*\)$/\1/p' <<<"$config")"
[[ -n "$device" && "$device" != *$'\n'* && -b "$device" ]] || { echo 'Configured UUID device is not available; refusing recovery.' >&2; exit 2; }
mapfile -t pids < <(pgrep -x "qemu-$NAME" || true)
[[ ${#pids[@]} -le 1 ]] || { echo 'Ambiguous named VM; refusing recovery.' >&2; exit 2; }
for pid in "${pids[@]}"; do
  [[ "$(readlink "/proc/$pid/cwd")" == "$ROOT_DIR" ]] || { echo 'Named VM belongs to another workspace.' >&2; exit 2; }
  mapfile -d '' -t args < "/proc/$pid/cmdline"
  exact=false
  for ((i=0;i+1<${#args[@]};i++)); do
    if [[ "${args[i]}" == -name && "${args[i+1]}" == "guest=appmageos-$NAME,process=qemu-$NAME" ]]; then exact=true; fi
  done
  $exact || { echo 'Native process identity did not match instance.' >&2; exit 2; }
done
printf 'Runtime: %s\nMount: %s\nConfigured device: %s -> %s\nVM PID: %s\n' "$runtime_target" "$mount_target" "$device" "$(readlink -f "$device")" "${pids[*]:-none}"
$APPLY || { echo 'Inspection only; pass --apply after authorization.'; exit 0; }
# Mirror ordinary instance stop, but verify identity without trusting a registry
# on the failed device. Never signal another process or escalate to SIGKILL.
for pid in "${pids[@]}"; do
  kill -TERM "$pid"
  for ((attempt=0;attempt<50;attempt++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.2
  done
  if kill -0 "$pid" 2>/dev/null; then echo 'VM did not stop; mount was not touched.' >&2; exit 1; fi
done
# These are existing fstab units. Normal polkit authorization remains mandatory;
# there is no sudo/pkexec fallback or mount/filesystem repair performed here.
systemctl stop "$auto_unit" "$unit"
systemctl start "$auto_unit" "$unit"
options="$(findmnt -rn --mountpoint "$mount_target" -t ext4 -o OPTIONS)"
[[ ",$options," != *,shutdown,* && ",$options," == *,rw,* ]] || { echo 'Mount is not healthy/read-write after restart.' >&2; exit 1; }
jq -e --arg name "$NAME" '.instances[$name].type == "vm"' "$ROOT_DIR/.runtime/instances.json" >/dev/null
echo 'Configured runtime mount and existing VM registry are readable; VM remains stopped.'
