#!/usr/bin/env bash
set -euo pipefail
# Produce a "golden" freshly-installed AppMageOS disk image + its
# installer-written EFI NVRAM, for the systemd-sysupdate A/B upgrade e2e
# loop (TASK-217/220). Runs ONE automated erase-install of a built image
# into a qcow2, then snapshots the result so the upgrade test can
# CoW-clone it per iteration instead of reinstalling every time.
#
# Output (under .runtime/upgrade-golden/):
#   <kind>-<version>.qcow2        -- the installed disk (ESP, root, [verity], _empty, var)
#   <kind>-<version>.OVMF_VARS.fd -- the NVRAM the installer's efibootmgr wrote
#
# Usage: scripts/make-upgrade-golden.sh [dev|release] [version]
#   defaults: release, version read from mkosi.version
#
# env APPMAGE_VM_MEM / APPMAGE_VM_SMP honoured (defaults 4G / 3 here).

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
: "${IT_SKIP_APP_SYNC:=1}"; export IT_SKIP_APP_SYNC
: "${APPMAGE_VM_MEM:=4G}"; export APPMAGE_VM_MEM
: "${APPMAGE_VM_SMP:=3}"; export APPMAGE_VM_SMP
source "$ROOT_DIR/scripts/lib/installer-e2e.sh"

KIND="${1:-release}"
VERSION="${2:-$(cat "$ROOT_DIR/mkosi.version" 2>/dev/null || echo 0.2.0)}"
N="upggold"
OUT_DIR="$ROOT_DIR/.runtime/upgrade-golden"
mkdir -p "$OUT_DIR"

GOLD_DISK="$OUT_DIR/${KIND}-${VERSION}.qcow2"
GOLD_NVRAM="$OUT_DIR/${KIND}-${VERSION}.OVMF_VARS.fd"

PROFILE_JSON='{"fullName":"Upgrade Golden","username":"upguser","computerName":"upg-pc","language":"en_US.UTF-8","keyboard":"us","timezone":"UTC","password":"upgtestpass"}'

it_log "[golden] building golden $KIND $VERSION disk via a one-shot erase install"
it_boot_installer "$N" --image-kind "$KIND" --blank-target 40G
it_ensure_efibootmgr "$N"

STABLE_ID="$(it_rpc "$N" listDisks '{}' | jq -r '[.[] | select(.eligible and .size >= (16*1024*1024*1024))][0].stableId // empty')"
[[ -n "$STABLE_ID" ]] || it_fail "[golden] no eligible target disk"
it_run_install "$N" createErasePlan "{\"stableId\":\"$STABLE_ID\",\"profile\":$PROFILE_JSON}"

it_log "[golden] install done -- stopping the installer VM and snapshotting"
( cd "$ROOT_DIR" && just instance stop --name "$N" ) >/dev/null 2>&1 || true
sleep 3

SRC_DISK="${APPMAGE_VM_DISK_DIR:-$ROOT_DIR/.runtime/vm-disks}/installer-target-${N}.qcow2"
SRC_NVRAM="$ROOT_DIR/.runtime/OVMF_VARS_${N}.fd"
[[ -f "$SRC_DISK" ]]  || it_fail "[golden] installed disk not found at $SRC_DISK"
[[ -f "$SRC_NVRAM" ]] || it_fail "[golden] installer NVRAM not found at $SRC_NVRAM"

# Flatten the CoW overlay so the golden is self-contained (the run-vm base
# image it overlays is disposable and version-churny).
qemu-img convert -O qcow2 "$SRC_DISK" "$GOLD_DISK.tmp"
mv "$GOLD_DISK.tmp" "$GOLD_DISK"
cp "$SRC_NVRAM" "$GOLD_NVRAM"

it_teardown "$N"

it_log "[golden] done:"
ls -lh "$GOLD_DISK" "$GOLD_NVRAM" >&2
printf '%s\n' "$GOLD_DISK"
