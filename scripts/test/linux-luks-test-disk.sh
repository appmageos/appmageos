#!/usr/bin/env bash
# Makes and checks a disk that looks like a computer with an encrypted Linux, INSIDE a test VM and only on its empty
# test disk (serial APPMAGE-INSTALLER-TA): EFI partition with a start program, /boot (ext4), a LUKS partition with
# files of ours, and free space behind it. No Linux starts from it: this proves partitions, files and start entries.
#
#   linux-luks-test-disk.sh make <device> closed|cut-off
#   linux-luks-test-disk.sh note <device> found|hidden|gone|unreadable|remove
#   linux-luks-test-disk.sh check <device> <sum of make>     after the installation or the refusal
#
# closed   shut down properly: installing into the free space must work once the person has confirmed the shutdown
# cut-off  switched off while running: /boot and the EFI partition were open: must be refused, nothing changed
# note     systemd's hibernation note in the VM's firmware, naming /boot (found), the storage inside the closed LUKS
#          partition (found only once opened, so hidden), a system on no drive (gone), or rubbish (unreadable)
set -euo pipefail
SERIAL=APPMAGE-INSTALLER-TA
NOTE=/sys/firmware/efi/efivars/HibernateLocation-8cf2644b-4b0b-428f-9387-6d876050dc67
NAME=appmage-test-luks
MNT=""
fail() { echo "FAIL: $*" >&2; exit 1; }
cleanup() {
  [[ -z "$MNT" ]] || { umount "$MNT" 2>/dev/null || true; rmdir "$MNT" 2>/dev/null || true; }
  [[ ! -e "/dev/mapper/$NAME" ]] || cryptsetup close "$NAME" || true
}
trap cleanup EXIT
part() { case "$1" in *[0-9]) echo "$1p$2" ;; *) echo "$1$2" ;; esac; }
open_at() { MNT="$(mktemp -d)"; mount "$@" "$MNT"; }
close_it() { sync; umount "$MNT"; rmdir "$MNT"; MNT=""; }
unlock() { printf 'only for this test disk' | cryptsetup open "$@" --key-file - "$(part "$DEV" 3)" "$NAME"; }
# One sum over what must stay as it is: /boot and the LUKS partition, byte for byte.
sum() { sha256sum "$(part "$DEV" 2)" "$(part "$DEV" 3)" | cut -d' ' -f1 | sha256sum | cut -c1-32; }

# as_cut_off <partition>: keeps the content it has while it is mounted and being written, as after a power cut.
as_cut_off() {
  local copy; copy="$(mktemp -p /tmp)"   # in a live session /var/tmp has no room for it
  open_at "$1"
  head -c 1M /dev/urandom > "$MNT/being-written"; sync -f "$MNT"
  dd if="$1" of="$copy" bs=1M iflag=direct conv=sparse status=none
  close_it
  dd if="$copy" of="$1" bs=1M oflag=direct status=none
  rm "$copy"
}

# Before anything else: this script never touches a real computer, whatever device it is given.
case "${1:-}" in
  make|note|check)
    systemd-detect-virt --quiet --vm || fail "only inside a virtual machine"
    [[ "$(id -u)" == 0 ]] || fail "run as root inside the test VM"
    DEV="${2:?which device}"
    [[ "$(lsblk -dnro TYPE "$DEV")" == disk && "$(lsblk -dnro SERIAL "$DEV")" == "$SERIAL" ]] || fail "$DEV is not the test disk ($SERIAL)" ;;
  *) sed -n 2,16p "$0"; exit 2 ;;
esac

case "$1" in
  make)
    CASE="${3:-}"
    [[ "$CASE" =~ ^(closed|cut-off)$ ]] || fail "unknown case $CASE"
    [[ -z "$(wipefs -n "$DEV")" && "$(lsblk -nro NAME "$DEV" | wc -l)" == 1 ]] || fail "$DEV is not empty; attach a new test disk"
    (($(blockdev --getsize64 "$DEV") >= 60 * 2**30)) || fail "needs a disk of 60 GB or more (thin)"
    sgdisk -n1:0:+512M -t1:ef00 -c1:ESP -n2:0:+256M -t2:8300 -c2:boot -n3:0:+4G -t3:8309 -c3:root "$DEV" >/dev/null
    partprobe "$DEV"; udevadm settle
    mkfs.fat -F32 -n ESP "$(part "$DEV" 1)" >/dev/null
    open_at "$(part "$DEV" 1)"
    mkdir -p "$MNT/EFI/testlinux" "$MNT/EFI/BOOT"
    # Another boot loader, not systemd-boot: that one is refused for a reason of its own.
    printf 'MZ start program of the test Linux' | tee "$MNT/EFI/testlinux/grubx64.efi" > "$MNT/EFI/BOOT/BOOTX64.EFI"
    close_it
    mkfs.ext4 -q -L boot "$(part "$DEV" 2)"
    printf 'only for this test disk' | cryptsetup luksFormat --batch-mode --type luks2 --pbkdf-memory 65536 --key-file - "$(part "$DEV" 3)"
    unlock
    mkfs.ext4 -q -L root "/dev/mapper/$NAME"
    open_at "/dev/mapper/$NAME"
    mkdir -p "$MNT/etc" "$MNT/home/test"
    printf 'ID=testlinux\nPRETTY_NAME="Test Linux, does not start"\n' > "$MNT/etc/os-release"
    for i in $(seq 1 300); do head -c $((i * 997)) /dev/urandom > "$MNT/home/test/file-$i.dat"; done
    (cd "$MNT" && find etc home -type f -print0 | sort -z | xargs -0 sha256sum) > "$MNT/sums.txt"
    close_it
    cryptsetup close "$NAME"
    if [[ "$CASE" == cut-off ]]; then as_cut_off "$(part "$DEV" 2)"; as_cut_off "$(part "$DEV" 1)"; fi
    udevadm settle
    dumpe2fs -h "$(part "$DEV" 2)" 2>/dev/null | grep -E '^Filesystem (state|features)'
    echo "made: $CASE"; echo "sum: $(sum)" ;;
  note)
    [[ ! -e "$NOTE" ]] || { chattr -i "$NOTE"; rm "$NOTE"; }
    case "${3:-}" in
      remove) echo "note removed"; exit 0 ;;
      found) ID="$(blkid -s UUID -o value "$(part "$DEV" 2)")" ;;
      hidden) unlock --readonly; ID="$(blkid -s UUID -o value "/dev/mapper/$NAME")"; cryptsetup close "$NAME" ;;
      gone) ID="$(cat /proc/sys/kernel/random/uuid)" ;;
      unreadable) ID="" ;;
      *) fail "found, hidden, gone, unreadable or remove" ;;
    esac
    ID="$ID" NOTE="$NOTE" python3 - <<'PY'
import json, os
text = json.dumps({"uuid": os.environ["ID"], "offset": 0, "osReleaseId": "testlinux"}) if os.environ["ID"] else "not a note"
with open(os.environ["NOTE"], "wb", buffering=0) as note:   # attributes and value have to be one write
    note.write((7).to_bytes(4, "little") + (text + "\0").encode("utf-16-le"))
PY
    echo "note: $3 ${ID:-}" ;;
  check)
    [[ "$(sum)" == "${3:?the sum that make printed}" ]] || fail "/boot or the encrypted partition changed"
    echo "/boot and the encrypted partition: unchanged"
    sgdisk --verify "$DEV" | tail -2; sgdisk -p "$DEV" | sed -n '/^Number/,$p'
    unlock --readonly
    open_at -o ro,noload "/dev/mapper/$NAME"
    (cd "$MNT" && sha256sum --quiet -c sums.txt) || fail "files in the encrypted partition changed"
    echo "files: $(wc -l < "$MNT/sums.txt") complete by checksum"
    close_it; cryptsetup close "$NAME"
    open_at -o ro "$(part "$DEV" 1)"
    [[ "$(cat "$MNT/EFI/testlinux/grubx64.efi")" == "MZ start program of the test Linux" ]] || fail "the other system's start program changed"
    echo "start entries on the disk:"; (cd "$MNT" && find . -path '*loader/entries/*' -o -iname '*.efi' | sort)
    close_it
    [[ ! -e "$NOTE" ]] || echo "the hibernation note is still there"
    efibootmgr | grep -E "^Boot(Order|[0-9A-F]{4})" ;;
esac
