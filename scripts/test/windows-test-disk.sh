#!/usr/bin/env bash
# Makes and checks a disk that looks like a Windows computer, INSIDE a test VM and only on its empty test disk
# (serial APPMAGE-INSTALLER-TA): EFI partition with a start program, reserved partition, NTFS with files of ours.
# There is no Windows on it: this proves the partition, the files and the start entries, not that Windows starts.
#
#   windows-test-disk.sh make <device> fits|too-little|unclean|hibernated
#   windows-test-disk.sh check <device>     after the installation: files by checksum, file system, start programs
#
# fits        NTFS fills the disk and there is room after making it smaller; files lie behind the cut, so they move
# too-little  the same on a small disk (40 GB): the option must be grey
# unclean     marked for a check: must be refused, nothing changed
# hibernated  as Fast Startup leaves it: must be refused, nothing changed
set -euo pipefail
SERIAL=APPMAGE-INSTALLER-TA
MNT=""
fail() { echo "FAIL: $*" >&2; exit 1; }
cleanup() { [[ -z "$MNT" ]] || { umount "$MNT" 2>/dev/null || true; rmdir "$MNT" 2>/dev/null || true; }; }
trap cleanup EXIT
part() { case "$1" in *[0-9]) echo "$1p$2" ;; *) echo "$1$2" ;; esac; }
open_at() { MNT="$(mktemp -d)"; "$@" "$MNT"; }
close_it() { sync; umount "$MNT"; rmdir "$MNT"; MNT=""; }

# The installer refuses a disk whose EFI/Boot program says that it is systemd-boot; Windows' own never does.
start_program() { LC_ALL=C sed 's/LoaderInfo: systemd-boot/LoaderInfo: windows-stub/' /usr/lib/systemd/boot/efi/systemd-bootx64.efi; }

# fill <ntfs partition>: 400 small files and four of 256 MB behind the first 60 % of the partition.
fill() {
  local volume="$1" size; size="$(blockdev --getsize64 "$volume")"
  open_at ntfs-3g -o big_writes "$volume"   # without it every write is 4 KB, and this takes 25 minutes
  mkdir -p "$MNT/Windows/System32/config" "$MNT/Program Files" "$MNT/Users/Test/Documents"
  echo "test disk, no real Windows" > "$MNT/Windows/System32/config/SOFTWARE"
  head -c 8192 /dev/zero > "$MNT/hiberfil.sys"
  # ntfs-3g has no fallocate, and small writes take 40 minutes; a thin disk drops the zeros
  dd if=/dev/zero of="$MNT/filler" bs=4M count=$((size * 60 / 100 / 4194304)) status=none
  local i
  for i in 1 2 3 4; do dd if=/dev/urandom of="$MNT/Users/Test/big-$i.bin" bs=1M count=256 iflag=fullblock status=none; done
  for i in $(seq 1 400); do head -c $((i * 211)) /dev/urandom > "$MNT/Users/Test/Documents/file-$i.dat"; done
  rm "$MNT/filler"
  (cd "$MNT" && find Users Windows -type f -print0 | sort -z | xargs -0 sha256sum) > "$MNT/sums.txt"
  close_it
}

# behind <partition> <file>: the last cluster of a file, in bytes from the start of the partition.
behind() {
  ntfscluster -F "$2" "$1" 2>/dev/null | awk '/VCN +LCN +Length/{at=1; next} at && NF==3 && $2 ~ /^[0-9]+$/ {end=$2+$3; if (end>max) max=end} END{printf "%d\n", max*4096}'
}

verify_files() {
  open_at ntfs-3g -o ro "$1"
  (cd "$MNT" && sha256sum --quiet -c sums.txt) || fail "files on the NTFS partition changed"
  echo "files: $(wc -l < "$MNT/sums.txt") complete by checksum"
  close_it
}

mark_for_check() {
  python3 - "$1" <<'PY'
import struct, sys
with open(sys.argv[1], "r+b") as disk:
    boot = disk.read(512); cluster = boot[13] * 512
    for table in struct.unpack_from("<QQ", boot, 48):
        disk.seek(table * cluster + 3072); record = bytearray(disk.read(1024)); at = struct.unpack_from("<H", record, 20)[0]
        assert record[:4] == b"FILE"
        while struct.unpack_from("<I", record, at)[0] != 0x70: at += struct.unpack_from("<I", record, at + 4)[0]
        flags = at + struct.unpack_from("<H", record, at + 20)[0] + 10
        struct.pack_into("<H", record, flags, struct.unpack_from("<H", record, flags)[0] | 1)
        disk.seek(table * cluster + 3072); disk.write(record)
PY
}

# Before anything else: this script never touches a real computer, whatever device it is given.
case "${1:-}" in make|check) systemd-detect-virt --quiet --vm || fail "only inside a virtual machine" ;; esac

case "${1:-}" in
  make)
    DEV="$2" CASE="$3"
    [[ "$(id -u)" == 0 ]] || fail "run as root inside the test VM"
    [[ "$CASE" =~ ^(fits|too-little|unclean|hibernated)$ ]] || fail "unknown case $CASE"
    [[ "$(lsblk -dnro TYPE "$DEV")" == disk && "$(lsblk -dnro SERIAL "$DEV")" == "$SERIAL" ]] || fail "$DEV is not the test disk ($SERIAL)"
    [[ -z "$(wipefs -n "$DEV")" && "$(lsblk -nro NAME "$DEV" | wc -l)" == 1 ]] || fail "$DEV is not empty; attach a new test disk"
    SIZE="$(blockdev --getsize64 "$DEV")"
    if [[ "$CASE" == too-little ]]; then ((SIZE <= 45 * 2**30)) || fail "too-little needs a disk of about 40 GB"
    else ((SIZE >= 90 * 2**30)) || fail "$CASE needs a disk of 90 GB or more (thin)"; fi
    sgdisk -n1:0:+512M -t1:ef00 -c1:ESP -n2:0:+16M -t2:0c01 -c2:"Microsoft reserved partition" -n3:0:-1M -t3:0700 -c3:Windows "$DEV" >/dev/null
    partprobe "$DEV"; udevadm settle
    mkfs.fat -F32 -n ESP "$(part "$DEV" 1)" >/dev/null
    open_at mount "$(part "$DEV" 1)"
    mkdir -p "$MNT/EFI/Microsoft/Boot" "$MNT/EFI/Boot"
    start_program > "$MNT/EFI/Microsoft/Boot/bootmgfw.efi"
    start_program > "$MNT/EFI/Boot/bootx64.efi"
    close_it
    WIN="$(part "$DEV" 3)"
    mkntfs -Q -q -c 4096 -L Windows "$WIN" >/dev/null 2>&1; fill "$WIN"
    case "$CASE" in
      unclean) mark_for_check "$WIN" ;;
      hibernated) open_at ntfs-3g "$WIN"; { printf hibr; head -c 8188 /dev/zero; } > "$MNT/hiberfil.sys"; close_it ;;
    esac
    udevadm settle
    LAST="$(behind "$WIN" Users/Test/big-4.bin)"
    ((LAST > SIZE / 2)) || fail "the big files lie at $LAST, not behind the middle: making it smaller would move nothing"
    echo "the last big file ends at $LAST; a cut before that has to move it"
    echo "made: $CASE, NTFS $(blockdev --getsize64 "$WIN") bytes, partition $(sgdisk -i 3 "$DEV" | sed -n 's/^Partition unique GUID: //p')"
    [[ "$CASE" =~ ^(unclean|hibernated)$ ]] && echo "whole NTFS partition: $(sha256sum "$WIN" | cut -d' ' -f1)" || true ;;
  check)
    DEV="$2"; WIN="$(part "$DEV" 3)"
    [[ "$(lsblk -dnro SERIAL "$DEV")" == "$SERIAL" ]] || fail "$DEV is not the test disk ($SERIAL)"
    echo "NTFS now $(blockdev --getsize64 "$WIN") bytes, partition $(sgdisk -i 3 "$DEV" | sed -n 's/^Partition unique GUID: //p')"
    sgdisk --verify "$DEV" | tail -2
    # ntfsresize leaves the mark "check at the next start" on purpose, so -f only for reading past it.
    ntfsresize -f --no-progress-bar --check "$WIN" >/dev/null || fail "the NTFS file system has errors"
    echo "NTFS consistent"
    verify_files "$WIN"
    open_at mount -o ro "$(part "$DEV" 1)"
    [[ -f "$MNT/EFI/Microsoft/Boot/bootmgfw.efi" ]] || fail "the other system's start program is gone"
    [[ -s "$MNT/EFI/Microsoft/Boot/bootmgfw.efi" && "$(sha256sum < "$MNT/EFI/Microsoft/Boot/bootmgfw.efi")" == "$(start_program | sha256sum)" ]] || fail "the other system's start program changed"
    echo "start entries on the disk:"; (cd "$MNT" && find . -path '*loader/entries/*' -o -iname '*.efi' | sort)
    close_it
    efibootmgr | grep -E "^Boot(Order|[0-9A-F]{4})" ;;
  *) sed -n 2,14p "$0"; exit 2 ;;
esac
