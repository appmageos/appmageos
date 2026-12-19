#!/usr/bin/env bash
set -euo pipefail

# Grows a persistent Dev VM instance's own boot disk, then triggers the
# guest's own systemd-repart to grow /var into the newly available space --
# the exact same growth mechanism apply_portable_profile/
# apply_development_profile/a real disk install already use (see
# mkosi.profiles/*/mkosi.repart/20-var.conf: shipped images intentionally
# carry no size floor on /var, relying entirely on this growth path).
#
# Only meaningful for a persistent instance. An --ephemeral boot has
# nothing to grow: its overlay is discarded on exit, and live/ephemeral
# boots mount /var as tmpfs regardless of any backing partition's size
# (appmage-initrd-etc-setup) -- there's no persistent /var there to expand.

usage() {
    echo "Usage: $0 <size> [--instance <name>] [--image-kind <kind>]" >&2
    echo "  size: qemu-img resize syntax, e.g. 60G (absolute) or +20G (relative)" >&2
    exit 2
}

[[ $# -ge 1 ]] || usage
SIZE="$1"; shift
INSTANCE_NAME="default"
IMAGE_KIND="dev"
while [[ $# -gt 0 ]]; do
    case "$1" in
        --instance) INSTANCE_NAME="$2"; shift 2 ;;
        --image-kind) IMAGE_KIND="$2"; shift 2 ;;
        *) usage ;;
    esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

IMAGE_DIR="dist/$IMAGE_KIND"
IMAGE_ID="appmageos-$IMAGE_KIND"
IMAGE=$(ls "$IMAGE_DIR/${IMAGE_ID}_"*.raw 2>/dev/null | sort -V | tail -n 1)
[[ -n "$IMAGE" ]] || { echo "No $IMAGE_KIND .raw image found in $IMAGE_DIR/. Run 'just build-os $IMAGE_KIND' first." >&2; exit 1; }

# "default" is just another instance name (2026-08-19: it now gets its own
# regenerating boot overlay + headroom exactly like every other instance --
# see run-vm.sh -- instead of booting the shared base .raw directly).
BOOT_IMAGE=".runtime/boot-${INSTANCE_NAME}-$(basename "$IMAGE").qcow2"
[[ -f "$BOOT_IMAGE" ]] || { echo "No boot overlay for instance '$INSTANCE_NAME' at $BOOT_IMAGE -- boot it at least once with 'just instance start --name $INSTANCE_NAME' first." >&2; exit 1; }

echo "Growing $BOOT_IMAGE by/to $SIZE..."
qemu-img resize "$BOOT_IMAGE" "$SIZE"

QGA_SOCKET="/tmp/qemu-ga.sock"
[[ "$INSTANCE_NAME" != "default" ]] && QGA_SOCKET="/tmp/qemu-ga-${INSTANCE_NAME}.sock"
[[ -S "$QGA_SOCKET" ]] || { echo "Disk resized on the host. The guest isn't running (no socket at $QGA_SOCKET) -- boot it, then run this again with the same size to grow /var, or it will grow automatically the next time a persist/install path runs systemd-repart on it." >&2; exit 0; }

echo "Growing /var inside the running guest..."
QGA_SOCKET_PATH="$QGA_SOCKET" python3 scripts/qga-client.py run \
    "systemd-repart --dry-run=no --definitions=/usr/lib/appmage/live-repart.d --include-partitions=var"
echo "Done. Confirm inside the guest with: df -h /var"
