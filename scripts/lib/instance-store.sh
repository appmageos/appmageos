#!/usr/bin/env bash
# instance-store.sh -- the ONE source of truth for what dev/test instances
# (QEMU VMs or real SSH-reachable hardware) exist, backed by
# .runtime/instances.json. Every other harness script (instance.sh, run.sh,
# logs.sh, screenshot.sh) reads/writes instances through this file, never
# by hand-parsing the JSON directly.
#
# This replaces the old .runtime/devices.json / device-registry.sh, with
# one real change: there is no "active" instance pointer. Every command
# that targets an instance takes an explicit --instance <name>, always --
# a shared mutable "last one wins" pointer was a proven source of commands
# silently hitting the wrong VM when more than one was running.
#
# Usage:
#   instance-store.sh create   --name <name> --type <vm|hardware> [field=value ...]
#   instance-store.sh show     --name <name>
#   instance-store.sh list     [--json]
#   instance-store.sh set      --name <name> field=value [field=value ...]
#   instance-store.sh delete   --name <name>
#   instance-store.sh exists   --name <name>          (exit 0/1, silent)
#
# Fields (type=vm):    imageKind, instance overlay/NVRAM paths are derived
#                       from name, not stored -- see run-vm-lib.sh.
#                       pid, qgaSocket, monitorSocket, sshPort
# Fields (type=hardware): host, user, port
#
# Exit codes: 0 success, 1 instance not found / already exists where that's
# an error, 2 bad usage.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STORE="$ROOT_DIR/.runtime/instances.json"
mkdir -p "$(dirname "$STORE")"
[[ -f "$STORE" ]] || printf '{"schemaVersion":2,"instances":{}}\n' > "$STORE"

usage() {
  sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \?//'
  exit "${1:-2}"
}

require_name() {
  [[ -n "${NAME:-}" ]] || { echo "Error: --name is required." >&2; usage 2; }
}

NAME=""
TYPE=""
FIELDS=()
JSON_OUT=false
ACTION="${1:-}"; shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --type) TYPE="$2"; shift 2 ;;
    --json) JSON_OUT=true; shift ;;
    -h|--help) usage 0 ;;
    *=*) FIELDS+=("$1"); shift ;;
    *) echo "Error: unrecognized argument '$1'." >&2; usage 2 ;;
  esac
done

case "$ACTION" in
  create)
    require_name
    [[ "$TYPE" == "vm" || "$TYPE" == "hardware" ]] || { echo "Error: --type must be 'vm' or 'hardware'." >&2; usage 2; }
    if jq -e --arg n "$NAME" '.instances[$n]' "$STORE" >/dev/null 2>&1; then
      echo "Error: instance '$NAME' already exists. Use 'delete' first, or 'set' to modify it." >&2
      exit 1
    fi
    tmp="$STORE.tmp"
    jq --arg n "$NAME" --arg t "$TYPE" --arg createdAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      '.instances[$n] = {type:$t, createdAt:$createdAt}' "$STORE" > "$tmp"
    mv "$tmp" "$STORE"
    for field in "${FIELDS[@]}"; do
      key="${field%%=*}"; value="${field#*=}"
      tmp="$STORE.tmp"
      jq --arg n "$NAME" --arg k "$key" --arg v "$value" '.instances[$n][$k] = $v' "$STORE" > "$tmp"
      mv "$tmp" "$STORE"
    done
    echo "Created instance '$NAME' (type=$TYPE)."
    ;;
  set)
    require_name
    jq -e --arg n "$NAME" '.instances[$n]' "$STORE" >/dev/null 2>&1 || { echo "Error: instance '$NAME' not found." >&2; exit 1; }
    [[ ${#FIELDS[@]} -gt 0 ]] || { echo "Error: 'set' requires at least one field=value." >&2; usage 2; }
    for field in "${FIELDS[@]}"; do
      key="${field%%=*}"; value="${field#*=}"
      tmp="$STORE.tmp"
      jq --arg n "$NAME" --arg k "$key" --arg v "$value" '.instances[$n][$k] = $v' "$STORE" > "$tmp"
      mv "$tmp" "$STORE"
    done
    ;;
  show)
    require_name
    jq -e --arg n "$NAME" '.instances[$n]' "$STORE" || { echo "Error: instance '$NAME' not found." >&2; exit 1; }
    ;;
  exists)
    require_name
    jq -e --arg n "$NAME" '.instances[$n]' "$STORE" >/dev/null 2>&1
    ;;
  list)
    if $JSON_OUT; then
      jq '.instances' "$STORE"
    else
      jq -r '.instances | to_entries[] | "\(.key)\t\(.value.type)\t\(.value.host // "127.0.0.1")\t\(.value.sshPort // .value.port // "-")"' "$STORE" \
        | { echo -e "NAME\tTYPE\tHOST\tPORT"; cat; } | column -t -s $'\t'
    fi
    ;;
  delete)
    require_name
    jq -e --arg n "$NAME" '.instances[$n]' "$STORE" >/dev/null 2>&1 || { echo "Error: instance '$NAME' not found." >&2; exit 1; }
    tmp="$STORE.tmp"
    jq --arg n "$NAME" 'del(.instances[$n])' "$STORE" > "$tmp"
    mv "$tmp" "$STORE"
    echo "Deleted instance '$NAME' from the registry (files, if any, are not touched here -- see instance.sh delete)."
    ;;
  -h|--help|"") usage 0 ;;
  *) echo "Error: unknown action '$ACTION'." >&2; usage 2 ;;
esac
