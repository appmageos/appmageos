#!/usr/bin/env bash
# Post-build size check (TASK-214), without sudo or loop devices. Reads the
# partition table with `sfdisk -J` and:
#
#  * release: fails unless the root partition is at most rootMarginFraction
#    (90%) of the smallest supported install's root slot, and the verity
#    partition fits the smallest verity slot. 0.2 installs keep their slots for
#    life, so every payload must fit them (mkosi.size-budget.json
#    "supportedInstallFloors"; spec: project/docs/architecture/specs/
#    image-size-and-partition-layout.md §4.3 and §6).
#  * dev: reads the ext4 superblock in place and fails below devMinFreeBytes.
#
# The pre-partition, per-directory budget runs earlier, in mkosi.finalize.
#
# Usage:
#   ./check-image-size-budget.sh <path-to-built-raw-image>
#   BUDGET_FRACTION=0.85 ./check-image-size-budget.sh dist/release/appmageos-release_0.3.0-alpha.1.raw
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="${1:-}"
[[ -n "$IMAGE" && -f "$IMAGE" ]] || { echo "Usage: $0 <path-to-built-raw-image>" >&2; exit 2; }
echo "==> Checking $IMAGE against the supported-install size limits"
exec python3 scripts/image-size-guard.py image "$IMAGE" --budget mkosi.size-budget.json
