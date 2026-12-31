---
title: Removable Media
description: How USB sticks, memory cards and external disks are opened, owned, written out and ejected.
guide: architecture
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

# Removable Media

## What it does

- A USB stick, memory card or external disk appears in Files within seconds of being plugged in. One formatted as FAT
  or exFAT, as nearly all are, opens by itself; any other opens on a click.
- The signed-in person can read it and write to it. No password is asked.
- Eject says "You can remove it now" only when all data is on the disk and nothing uses it any more.

## Rules

1. **External disks only.** A disk of the computer itself is never opened, closed or ejected this way: no internal disk,
   no built-in eMMC, and no disk of which any part is mounted elsewhere, used as swap, unlocked (LUKS), or a member of
   LVM, RAID or a storage pool. The drive a live system runs from is such a disk. A USB device that another computer
   shares over the network is not plugged in here. A file system that lives on more than one disk is not opened
   (`UNSUPPORTED`): F2FS, a Btrfs of several devices, an ext4 whose journal is elsewhere. What is open on a disk is
   decided by the kernel's device number, never by a name in the mount table.
2. **The disk the person saw.** A volume is named `<kernel name>:<disk sequence number>` (`sdb1:57`). The kernel gives
   every plugged-in disk a new number, so a request never reaches a disk that took the old one's place (`GONE`). The
   number is asked again after every step that takes time, and before "safe" is said.
3. **The person's files.** On file systems that keep no owner (FAT, exFAT, NTFS, ISO 9660, UDF) everything belongs to
   the person who opened the disk. File systems that keep owners (ext4, Btrfs, XFS) keep them; only an empty,
   freshly formatted one, whose top folder still belongs to root, is given to the person.
4. **One person's folder.** Disks open under `/run/media/appmage/<uid>/<name>`. That folder belongs to root, and only
   this account may enter it. Mounts carry `nodev`, `nosuid` and `noexec`.
5. **Two accounts.** A disk that another signed-in account has open is not taken from it (`OTHER_ACCOUNT`), and an
   account counts as signed out only when logind says so. What a signed-out account left open is written out and closed
   (rule 10); if that has not happened yet when the next person plugs in or clicks, it happens then.
6. **When it opens by itself.** Only FAT and exFAT; for any other format the person is told to click it in Files. At most
   16 volumes of one disk and 10 disks a minute. Nothing opens while the screen is locked, not even when asked
   (`LOCKED`), and a lock state that cannot be read counts as locked; the disk opens at the unlock. Ejecting is always
   allowed. While AppMageOS is being installed nothing opens by itself, and in the live session a disk opens on a
   click only: the installer refuses a disk that is open. logind can hear of an unlock a little later than the session;
   opening is then tried again for some seconds. The build stops when logind is not told about the lock. The Assistant and
   automations open FAT and exFAT; for any other format the person is asked, and only a person can answer. Each
   disk opens by itself once; one the person ejected stays closed until it is plugged in again or opened by hand.
7. **Eject** runs in this order, and stops with a reason at the first step that fails:
   1. refused while Files copies to or from the disk (`COPYING`);
   2. every volume is written out, as the person, for as long as it takes; the disk shows "Writing the last data. Do
      not remove it yet.";
   3. Root1 writes out each file system again and unmounts it, never lazily (`BUSY`, with the names of the person's own
      programs that hold it);
   4. each partition and the disk are opened exclusively and flushed, so the disk empties its own cache and nothing
      holds it in any namespace;
   5. an external hard disk is switched off when nothing else is behind the same plug;
   6. only now the answer has `safeToRemove: true`.
8. **Pulled out too early.** The left-over mount is let go of, the folder is removed, Files leaves it, and the person is
   told once that files still being written may be incomplete.
9. **Disks that cannot be opened** say why: encrypted, unknown format, not formatted, or damaged. An NTFS disk that was
   not ejected on its last computer opens for reading only, and says so.

10. **The end of a session.** Before signing out, restarting or shutting down, the open disks are written out. After four
    seconds the usual question about unfinished work names the disk that still needs time ("Writing the last data to …"),
    and the person decides. After an account's last sign-out Root1 writes out and closes its disks, never by force: one that
    is still in use is tried again for about two minutes. Signing out and shutting down never wait for this. An account
    is removed only when its disks are closed; if one takes longer than a minute, the removal is refused and says why.
11. **Nothing stays open unchecked.** A disk is looked at again after it is open. One that answers too late, or shows
    something else than before, is closed again.
12. **Moves.** A move deletes a source file only when it is still the file that was copied, checked right before the
    deletion. If a program of the same person puts another file under that name between the check and the deletion, that
    file is lost: Linux can only delete a name in a folder, not "this file".

Additions beyond the plain request: switching off external hard disks (rule 7.5), the notice after an early removal
(rule 8), and reading a damaged NTFS disk without changing it (rule 9).

## Parts

| Part | Role |
| --- | --- |
| `appmage_dbus_server/removable_media.py` (Root1 `RemovableMedia(action, volume)`) | mount, unmount, eject, tidy; decides which disk may be touched |
| `appmage_dbus_server/removable_media_end.py` | closes what an account left open, after its last sign-out and before its removal |
| polkit `org.appmage.media.removable` | closed to every caller but the session agent; Root1 also requires that the account is at this computer's own screen |
| session agent verb `removable-media` | exact action and volume name, nothing else |
| `RemovableMediaService` | udev events, opening, states, notifications; emits `removable-media-changed` |
| `RemovableMediaRpc` (`list`, `open`, `eject`) | Files, Settings › Disks, `disk removable`, `disk open` and `disk eject` in os-cfg and the Assistant |
| `RemovableMediaText.js` | every sentence, translated, in one place |

States of a disk: `closed`, `opening`, `open`, `writing`, `ejected`.

## Limits

- Encrypted disks (LUKS, BitLocker) are recognised but cannot be opened yet.
- Moving a folder on a stick to the Trash is refused; it can be deleted permanently. A single file works.

## Tests

`tests/root1/test_removable_media.py` (which disks, options, order of an eject, refusals),
`system-ui-server/tests/removable-media.test.js` (opening, states, early removal, restarts) and
`files/tests/files-removable-disks.test.js` (the Files window). Real devices are checked in a VM with a USB drive.
