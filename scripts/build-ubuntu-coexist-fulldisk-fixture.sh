#!/usr/bin/env bash
# Same real debootstrap+GRUB build as build-ubuntu-coexist-fixture.sh, but
# with the Ubuntu root partition filling nearly the entire disk -- the
# common real-world case this fixture exists to cover: Windows and Ubuntu
# both default to full-disk installs, so a coexist install almost always
# has to SHRINK an existing partition to make room, not just claim
# pre-existing free space. build-ubuntu-coexist-fixture.sh deliberately
# leaves free space and can never exercise shrink_partition_filesystem()/
# resize_gpt_partition() for real -- this fixture forces that path.
#
# Produces .runtime/fixtures/ubuntu-coexist-fulldisk.qcow2 (GPT: ESP +
# ext4 root sized to leave only ~4G free, well under
# SHRINK_MIN_REMAINING_BYTES + a usable AppMageOS install, so a real plan
# against this fixture MUST include a shrink change or it will be
# rejected as not having enough space).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE_DIR="$ROOT_DIR/.runtime/fixtures"
IMAGE="$FIXTURE_DIR/ubuntu-coexist-fulldisk.qcow2"
RAW="$FIXTURE_DIR/ubuntu-coexist-fulldisk.raw"
DISK_SIZE_GB=50
UBUNTU_ROOT_SIZE_GB=45
SUITE="jammy"

mkdir -p "$FIXTURE_DIR"
[[ -f "$IMAGE" ]] && { echo "Fixture already exists: $IMAGE (delete it first to rebuild)"; exit 0; }

echo "==> Creating ${DISK_SIZE_GB}G raw disk"
rm -f "$RAW"
truncate -s "${DISK_SIZE_GB}G" "$RAW"

echo "==> Partitioning: ESP (512M) + Ubuntu root (${UBUNTU_ROOT_SIZE_GB}G, fills almost the whole disk)"
sudo sgdisk --zap-all "$RAW" >/dev/null
sudo sgdisk -n1:0:+512M -t1:ef00 -c1:ESP "$RAW" >/dev/null
sudo sgdisk -n2:0:+${UBUNTU_ROOT_SIZE_GB}G -t2:8300 -c2:ubuntu-root "$RAW" >/dev/null
sudo sgdisk -p "$RAW"

echo "==> Attaching via loop device"
LOOPDEV="$(sudo losetup --show -fP "$RAW")"
trap 'sudo losetup -d "$LOOPDEV" 2>/dev/null || true' EXIT

ESP_PART="${LOOPDEV}p1"
ROOT_PART="${LOOPDEV}p2"

echo "==> Formatting"
sudo mkfs.fat -F32 -n ESP "$ESP_PART" >/dev/null
sudo mkfs.ext4 -F -L ubuntu-root "$ROOT_PART" >/dev/null

MNT="$(mktemp -d)"
trap 'sudo umount -R "$MNT" 2>/dev/null || true; sudo losetup -d "$LOOPDEV" 2>/dev/null || true; rmdir "$MNT" 2>/dev/null || true' EXIT

sudo mount "$ROOT_PART" "$MNT"
sudo mkdir -p "$MNT/boot/efi"
sudo mount "$ESP_PART" "$MNT/boot/efi"

echo "==> debootstrap $SUITE (this takes a few minutes, real network fetch)"
sudo debootstrap --arch=amd64 "$SUITE" "$MNT" http://archive.ubuntu.com/ubuntu

echo "==> Minimal chroot setup: fstab, hostname, grub"
ROOT_UUID="$(sudo blkid -s UUID -o value "$ROOT_PART")"
ESP_UUID="$(sudo blkid -s UUID -o value "$ESP_PART")"
sudo tee "$MNT/etc/fstab" > /dev/null <<EOF
UUID=$ROOT_UUID / ext4 defaults 0 1
UUID=$ESP_UUID /boot/efi vfat defaults 0 1
EOF
echo "ubuntu-coexist-fulldisk-fixture" | sudo tee "$MNT/etc/hostname" > /dev/null
echo "UBUNTU_COEXIST_FULLDISK_FIXTURE=1 (AppMageOS test fixture, not a real system)" | sudo tee -a "$MNT/etc/os-release" > /dev/null

for fs in dev proc sys; do sudo mount --bind "/$fs" "$MNT/$fs"; done
sudo chroot "$MNT" apt-get update -qq
sudo chroot "$MNT" env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
  linux-image-generic grub-efi-amd64 grub-efi-amd64-signed shim-signed >/dev/null
sudo chroot "$MNT" grub-install --target=x86_64-efi --efi-directory=/boot/efi \
  --bootloader-id=ubuntu --removable
sudo chroot "$MNT" update-grub
for fs in sys proc dev; do sudo umount "$MNT/$fs"; done

sudo umount "$MNT/boot/efi"
sudo umount "$MNT"
sudo losetup -d "$LOOPDEV"
trap - EXIT
rmdir "$MNT"

echo "==> Converting to qcow2"
qemu-img convert -O qcow2 "$RAW" "$IMAGE"
rm -f "$RAW"

echo "==> Done: $IMAGE"
echo "    ESP + ${UBUNTU_ROOT_SIZE_GB}G Ubuntu root on a ${DISK_SIZE_GB}G disk -- only ~$((DISK_SIZE_GB - UBUNTU_ROOT_SIZE_GB - 1))G free, forcing a real shrink for any usable AppMageOS install."
echo "    Always test against a qcow2 overlay of this file, never this file directly:"
echo "    qemu-img create -f qcow2 -F qcow2 -b $IMAGE overlay.qcow2"
