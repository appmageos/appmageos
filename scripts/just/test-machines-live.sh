#!/usr/bin/env bash
set -euo pipefail
usage() {
  echo 'Usage: just test-machines-live <instance> <uid> [--pull <image-ref>] [--cancel-pull <larger-image-ref>] [--vm-image <alias> | --vm-preset <catalog-id>] [--box]'
  echo 'Requires an exclusive test reservation. Refuses to run if the user already has Machines open.'
  echo 'Use the third argument migration for owned UI/package proof only, with no engine creation/download or prerequisite service changes.'
  echo 'Creates only uniquely named environments/workloads/resources/blueprints and containers from an ALREADY CACHED image, and removes them on exit.'
  echo 'Never downloads unless --pull <image-ref> is given (one small image; the owner of the download budget must approve it first).'
  echo '--vm-preset <catalog-id> is --vm-image with the source taken from that catalog preset (virtual-machine variant), so the proof covers the shipped preset input.'
  echo '--vm-image <alias> creates ONE owned VM (1 vCPU, 512 MiB, 5 GiB thin disk, no GPU/USB, nesting off) to prove the graphical console controls; refused when RAM or disk headroom is unsafe, image removed again if the run fetched it.'
  echo '--box makes one Box of its own, opens and closes it and deletes it again (its image is downloaded when it is not there).'
  echo '--cancel-pull <ref> pulls a larger image only to cancel it mid-download (a deterministic cancellation proof); it is removed again if it completed.'
}
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then usage; exit 0; fi
if [[ $# -lt 2 ]]; then usage >&2; exit 2; fi
if [[ ! "$2" =~ ^[0-9]{1,10}$ ]]; then echo "The session UID must be a number, got '$2'" >&2; exit 2; fi
if [[ $# -eq 3 && "$3" == migration ]]; then exec bash scripts/just/test-machines-package-live.sh "$1" "$2"; fi
instance="$1"; uid="$2"; shift 2
extra=()
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--box" ]]; then extra+=("--box"); shift; continue; fi
  if [[ ( "$1" != "--pull" && "$1" != "--cancel-pull" && "$1" != "--vm-image" && "$1" != "--vm-preset" ) || $# -lt 2 || ! "$2" =~ ^[A-Za-z0-9][A-Za-z0-9._/:@-]{1,200}$ ]]; then echo "Unsupported arguments: expected --pull, --cancel-pull, --vm-image <image-ref> and/or --vm-preset <catalog-id>" >&2; exit 2; fi
  extra+=("$1" "$2"); shift 2
done
# Production presets enable the rootless socket, but prior tests may have
# restored an inactive baseline. Own this test prerequisite, not hidden manual
# preparation. Only the explicitly selected user's units are touched.
instance_user="$(just run --instance "$instance" -- id -nu "$uid")"
[[ "$instance_user" =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ ]] || { echo 'Cannot resolve a safe instance user name.' >&2; exit 2; }
unit_state() {
  local unit="$1" metadata key value load_state="" active_state=""
  metadata="$(just run --instance "$instance" -- systemctl --machine="$instance_user@.host" --user show "$unit" --property=LoadState --property=ActiveState)" || return
  while IFS='=' read -r key value; do
    case "$key" in LoadState) load_state="$value" ;; ActiveState) active_state="$value" ;; esac
  done <<< "$metadata"
  [[ "$load_state" == loaded && ( "$active_state" == active || "$active_state" == inactive ) ]] || { echo "Unsettled or unavailable test prerequisite: $unit" >&2; return 2; }
  echo "$active_state"
}
socket_before="$(unit_state podman.socket)"
service_before="$(unit_state podman.service)"
restore_socket=0; restore_service=0
report_file="$(mktemp)"
cleanup_prerequisites() {
  local result=$? cleanup_failed=0
  trap - EXIT
  # socket first so its trigger cannot reactivate the service while it is being stopped
  if [[ "$restore_socket" == 1 ]]; then just run --instance "$instance" -- systemctl --machine="$instance_user@.host" --user stop podman.socket || cleanup_failed=1; fi
  if [[ "$restore_service" == 1 ]]; then just run --instance "$instance" -- systemctl --machine="$instance_user@.host" --user stop podman.service || cleanup_failed=1; fi
  if [[ "$restore_service" == 1 ]]; then [[ "$(unit_state podman.service)" == "$service_before" ]] || cleanup_failed=1; fi
  if [[ "$restore_socket" == 1 ]]; then [[ "$(unit_state podman.socket)" == "$socket_before" ]] || cleanup_failed=1; fi
  if [[ "$cleanup_failed" == 1 ]]; then
    # A report produced before the prerequisites were restored is never a passing report.
    echo 'Machines fixture prerequisite restoration failed; the live run output below is NOT a passing report.' >&2
    cat "$report_file" >&2 || true
    rm -f "$report_file"
    exit 1
  fi
  # Output (including any qualification evidence) is released only after the prerequisites are restored.
  cat "$report_file" || true
  rm -f "$report_file"
  exit "$result"
}
trap cleanup_prerequisites EXIT
if [[ "$socket_before" == inactive ]]; then
  restore_socket=1
  just run --instance "$instance" -- systemctl --machine="$instance_user@.host" --user start podman.socket
fi
if [[ "$service_before" == inactive ]]; then
  restore_service=1
  just run --instance "$instance" -- systemctl --machine="$instance_user@.host" --user start podman.service
fi
[[ "$(unit_state podman.socket)" == active && "$(unit_state podman.service)" == active ]] || { echo 'Podman test prerequisite did not activate.' >&2; exit 1; }
just write --instance "$instance" /tmp/appmage-live-lib.mjs scripts/test/appmage-live-lib.mjs
just write --instance "$instance" /tmp/appmage-machines-live.mjs scripts/test/machines-live-contract.mjs
just run --instance "$instance" -- bun /tmp/appmage-machines-live.mjs "$uid" ${extra[@]+"${extra[@]}"} > "$report_file"
