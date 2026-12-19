#!/usr/bin/env bash
# Write an AppMageOS disk image to a USB stick and verify it.
#
#   sudo scripts/flash-usb.sh <image.raw> </dev/sdX> [--yes]
#
# Safety checks before anything is written:
#   - the target is a whole disk, removable (RM=1) and attached over USB;
#   - it is not the disk holding /, /home or the build work disk mounts;
#   - the image fits on it.
# Every partition of the target is unmounted first; the image is written
# with O_DIRECT, flushed, and the written range is read back and compared
# by SHA-256. Idempotent: re-running simply writes and verifies again.
set -euo pipefail

die() { echo "flash-usb: $*" >&2; exit 1; }

[[ $# -ge 2 ]] || die "usage: sudo $0 <image.raw> </dev/sdX> [--yes]"
IMAGE=$(readlink -f "$1"); DEV=$2; YES=${3:-}
[[ $EUID -eq 0 ]] || die "must run as root (sudo $0 ...)"
[[ -f $IMAGE ]] || die "image not found: $1"
[[ -b $DEV ]] || die "not a block device: $DEV"

name=$(basename "$DEV")
read -r type rm tran size model serial < <(lsblk -dnbo TYPE,RM,TRAN,SIZE,MODEL,SERIAL "$DEV" | awk '{m=$5; for(i=6;i<NF;i++) m=m"_"$i; print $1, $2, $3, $4, m, $NF}')
[[ $type == disk ]] || die "$DEV is not a whole disk ($type)"
[[ $rm == 1 ]] || die "$DEV is not removable; refusing"
[[ $tran == usb ]] || die "$DEV is not a USB device ($tran); refusing"

# A mount point can report several sources (an automount shows `systemd-1`
# as well as the real device); check every /dev source. APPMAGE_PROTECTED_MOUNTS
# adds more mount points (space-separated). The disks holding this checkout's
# .runtime and dist (often an external build disk) are always protected.
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build_mounts=""
for p in "$repo_dir/.runtime" "$repo_dir/dist"; do
  [[ -e $p ]] && build_mounts+=" $(findmnt -no TARGET -T "$(readlink -f "$p")" 2>/dev/null || true)"
done
for mp in / /home /boot /boot/efi $build_mounts ${APPMAGE_PROTECTED_MOUNTS:-}; do
  while read -r src; do
    [[ $src == /dev/* ]] || continue
    parent=$(lsblk -nro PKNAME "$src" 2>/dev/null | head -1 || true)
    [[ $parent != "$name" && $(basename "$src") != "$name" ]] || die "$DEV holds $mp; refusing"
  done < <(findmnt -nro SOURCE --target "$mp" 2>/dev/null || true)
done

img_size=$(stat -c %s "$IMAGE")
(( img_size <= size )) || die "image ($img_size bytes) is larger than $DEV ($size bytes)"

echo "Image : $IMAGE ($((img_size / 1024 / 1024)) MiB)"
echo "Target: $DEV  $model  serial $serial  $((size / 1000 / 1000 / 1000)) GB  (removable, usb)"
lsblk -o NAME,SIZE,FSTYPE,LABEL,MOUNTPOINTS "$DEV"
if [[ $YES != --yes ]]; then
  read -r -p "Everything on $DEV will be erased. Type the device name ($name) to continue: " answer
  [[ $answer == "$name" ]] || die "aborted"
fi

echo "Unmounting partitions of $DEV ..."
while read -r part mnt; do
  [[ -n $mnt ]] && umount "/dev/$part"
done < <(lsblk -nro NAME,MOUNTPOINT "$DEV" | awk 'NF==2')

echo "Writing ..."
dd if="$IMAGE" of="$DEV" bs=8M oflag=direct conv=fsync status=progress
sync
blockdev --flushbufs "$DEV" || true

echo "Verifying ..."
want=$(sha256sum "$IMAGE" | cut -d' ' -f1)
got=$(head -c "$img_size" "$DEV" | sha256sum | cut -d' ' -f1)
[[ $want == "$got" ]] || die "verification FAILED: image $want, device $got"
echo "Verified: $want"
echo "Done. $DEV can be removed."
