#!/usr/bin/env bash
# Builds a reusable, reproducible qcow2 fixture with a real, bootable Ubuntu
# install on it, for testing AppMageOS's disk-installer coexistence path
# (TASK-110). No Ubuntu ISO boot, no manual interaction -- debootstrap
# directly onto a loop-mounted image from the host, so this is fast and
# fully scriptable.
#
# Produces .runtime/fixtures/ubuntu-coexist-base.qcow2 (GPT: ESP + ext4
# root, with SizeMinBytes-driven trailing free space left deliberately
# unpartitioned to simulate the common "there's room" coexistence case).
# Every real test should snapshot/overlay THIS file, never write to it
# directly -- same disposable-overlay pattern already used for AppMageOS's
# own boot images.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE_DIR="$ROOT_DIR/.runtime/fixtures"
IMAGE="$FIXTURE_DIR/ubuntu-coexist-base.qcow2"
RAW="$FIXTURE_DIR/ubuntu-coexist-base.raw"
DISK_SIZE_GB=40
UBUNTU_ROOT_SIZE_GB=12
SUITE="jammy"

mkdir -p "$FIXTURE_DIR"
[[ -f "$IMAGE" ]] && { echo "Fixture already exists: $IMAGE (delete it first to rebuild)"; exit 0; }

echo "==> Creating ${DISK_SIZE_GB}G raw disk"
rm -f "$RAW"
truncate -s "${DISK_SIZE_GB}G" "$RAW"

echo "==> Partitioning: ESP (512M) + Ubuntu root (${UBUNTU_ROOT_SIZE_GB}G) + deliberate free space"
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
echo "ubuntu-coexist-fixture" | sudo tee "$MNT/etc/hostname" > /dev/null
echo "UBUNTU_COEXIST_FIXTURE=1 (AppMageOS test fixture, not a real system)" | sudo tee -a "$MNT/etc/os-release" > /dev/null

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

echo "==> Converting to qcow2 (leaves the raw disk's free trailing space intact)"
qemu-img convert -O qcow2 "$RAW" "$IMAGE"
rm -f "$RAW"

echo "==> Done: $IMAGE"
echo "    ESP + ${UBUNTU_ROOT_SIZE_GB}G Ubuntu root, ~$((DISK_SIZE_GB - UBUNTU_ROOT_SIZE_GB - 1))G free space left for coexistence testing."
echo "    Always test against a qcow2 overlay of this file, never this file directly:"
echo "    qemu-img create -f qcow2 -F qcow2 -b $IMAGE overlay.qcow2"
