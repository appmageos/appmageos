#!/usr/bin/env bash
# Same purpose and safety pattern as build-ubuntu-coexist-fixture.sh, for
# the Windows side of TASK-112's OS-detection. Not a real Windows install
# (no ISO, no license needed for this) -- a structurally faithful
# synthetic fixture: a real GPT with real NTFS-formatted partitions
# (ESP + MSR + a Windows-labeled NTFS partition), a real /Windows/System32
# directory tree (the signature detect_windows_os() checks for), AND a
# real PE binary at \EFI\Microsoft\Boot\bootmgfw.efi on the ESP so
# merge_appmageos_into_esp()'s chainload-entry path (and the e2e cold-boot
# BootNext check) has a genuine target to point at. It will not boot
# Windows -- there is no Windows -- but firmware will load it, which is
# what the chainload mechanism test needs.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE_DIR="$ROOT_DIR/.runtime/fixtures"
IMAGE="$FIXTURE_DIR/windows-coexist-base.qcow2"
RAW="$FIXTURE_DIR/windows-coexist-base.raw"
DISK_SIZE_GB=40
WINDOWS_SIZE_GB=12

mkdir -p "$FIXTURE_DIR"
[[ -f "$IMAGE" ]] && { echo "Fixture already exists: $IMAGE (delete it first to rebuild)"; exit 0; }

echo "==> Creating ${DISK_SIZE_GB}G raw disk"
rm -f "$RAW"
truncate -s "${DISK_SIZE_GB}G" "$RAW"

echo "==> Partitioning: ESP (512M) + MSR (16M) + Windows NTFS (${WINDOWS_SIZE_GB}G) + deliberate free space"
sudo sgdisk --zap-all "$RAW" >/dev/null
sudo sgdisk -n1:0:+512M -t1:ef00 -c1:ESP "$RAW" >/dev/null
sudo sgdisk -n2:0:+16M -t2:0c01 -c2:"Microsoft reserved partition" "$RAW" >/dev/null
sudo sgdisk -n3:0:+${WINDOWS_SIZE_GB}G -t3:0700 -c3:"Windows" "$RAW" >/dev/null
sudo sgdisk -p "$RAW"

echo "==> Attaching via loop device"
LOOPDEV="$(sudo losetup --show -fP "$RAW")"
MNT="$(mktemp -d)"
trap 'sudo umount "$MNT" 2>/dev/null || true; sudo losetup -d "$LOOPDEV" 2>/dev/null || true; rmdir "$MNT" 2>/dev/null || true' EXIT

WIN_PART="${LOOPDEV}p3"
ESP_PART="${LOOPDEV}p1"
echo "==> Formatting Windows partition as NTFS"
sudo mkfs.fat -F32 -n ESP "$ESP_PART" >/dev/null
sudo mkntfs -f -L Windows -Q "$WIN_PART" >/dev/null 2>&1

echo "==> Planting a real PE at \\EFI\\Microsoft\\Boot\\bootmgfw.efi on the ESP"
# Any genuine PE/COFF EFI application will do -- firmware just needs a
# valid image to hand control to when the chainload entry is selected.
# systemd-boot (present on any systemd host) is a real, tiny one.
STUB_SRC="${WINDOWS_BOOTMGFW_STUB:-}"
if [[ -z "$STUB_SRC" ]]; then
  for c in /usr/lib/systemd/boot/efi/systemd-bootx64.efi \
           /usr/lib/systemd/boot/efi/systemd-bootia32.efi \
           /usr/share/edk2-shell/x64/Shell.efi; do
    [[ -f "$c" ]] && { STUB_SRC="$c"; break; }
  done
fi
if [[ -z "$STUB_SRC" ]]; then
  # This host may not have systemd-boot installed (dev workstation). Pull
  # systemd-bootx64.efi straight out of a built AppMageOS image's ESP.
  SRC_IMG="$(ls -t "$ROOT_DIR"/dist/{dev,release}/appmageos-*_*.raw 2>/dev/null | head -n1 || true)"
  if [[ -n "$SRC_IMG" ]]; then
    echo "    (no host systemd-boot -- extracting from $SRC_IMG)"
    ESP_START=$(sudo sgdisk -i 1 "$SRC_IMG" | sed -n 's/^First sector: \([0-9]*\).*/\1/p')
    IMG_LOOP="$(sudo losetup --show -f -o $((ESP_START*512)) "$SRC_IMG")"
    IMG_MNT="$(mktemp -d)"
    sudo mount -o ro "$IMG_LOOP" "$IMG_MNT" 2>/dev/null || true
    if [[ -f "$IMG_MNT/EFI/systemd/systemd-bootx64.efi" ]]; then
      STUB_SRC="$(mktemp --suffix=.efi)"
      sudo cp "$IMG_MNT/EFI/systemd/systemd-bootx64.efi" "$STUB_SRC"
      sudo chown "$(id -u):$(id -g)" "$STUB_SRC"
    fi
    sudo umount "$IMG_MNT" 2>/dev/null || true; sudo losetup -d "$IMG_LOOP" 2>/dev/null || true; rmdir "$IMG_MNT" 2>/dev/null || true
  fi
fi
[[ -n "$STUB_SRC" && -f "$STUB_SRC" ]] || {
  echo "No PE binary for the bootmgfw.efi stub. Install systemd-boot, build a dev image first," >&2
  echo "or set WINDOWS_BOOTMGFW_STUB=/path/to/some.efi" >&2
  exit 1
}
# The installer refuses a disk whose EFI/Boot program says that it is systemd-boot; Windows' own never does.
STUB="$(mktemp --suffix=.efi)"
LC_ALL=C sed 's/LoaderInfo: systemd-boot/LoaderInfo: windows-stub/' "$STUB_SRC" > "$STUB"
sudo mount "$ESP_PART" "$MNT"
sudo mkdir -p "$MNT/EFI/Microsoft/Boot" "$MNT/EFI/Boot"
sudo cp "$STUB" "$MNT/EFI/Microsoft/Boot/bootmgfw.efi"
sudo cp "$STUB" "$MNT/EFI/Boot/bootx64.efi"
sync
sudo umount "$MNT"
rm -f "$STUB"

echo "==> Creating a real /Windows/System32 tree (the actual signature detect_windows_os() checks for)"
sudo ntfs-3g "$WIN_PART" "$MNT"
sudo mkdir -p "$MNT/Windows/System32/config" "$MNT/Windows/System32/drivers" "$MNT/Program Files" "$MNT/Users"
sudo sh -c "echo 'not a real registry hive -- fixture placeholder' > '$MNT/Windows/System32/config/SOFTWARE'"
sync
sudo umount "$MNT"
sudo losetup -d "$LOOPDEV"
trap - EXIT
rmdir "$MNT"

echo "==> Converting to qcow2"
qemu-img convert -O qcow2 "$RAW" "$IMAGE"
rm -f "$RAW"

echo "==> Done: $IMAGE"
echo "    ESP + MSR + ${WINDOWS_SIZE_GB}G Windows NTFS (with a real /Windows/System32) + free space for coexistence testing."
echo "    Always test against a qcow2 overlay of this file, never this file directly."
