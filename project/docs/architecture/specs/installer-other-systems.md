---
title: Another system on the drive
description: What the installer checks before it changes a drive that also holds Windows or another Linux, what it refuses, and what it never does to another system's files.
guide: architecture
version: 0.4.0
maturity: preview
last_updated: 2026-12-29
---

# Another system on the drive

Status: built for 0.4 and tested on file system images. The run in a virtual machine is still open.

Installing next to another system must never damage it. A state that can harm it, or that can't be checked,
is refused before the first write, with a sentence that says what to do. "Install alongside" and
"Choose partitions yourself" ask the same function, `refuse_unsafe_drive()`, when the plan is made and again right before
the first write. The checks are in `appmage_other_systems.py` and only read.

**The window offers only what the plan accepts.** The list of drives comes at once; then the window asks `CheckAlongside` for each
drive with another system. That runs `refuse_alongside()`, the same function that the plan calls first, so both refuse for the
same reason. A refused drive keeps its **Install alongside** card, greyed out, with the reason, what to do and **Check again**. A
check that can't be made counts as refused. The answer also has the sizes to offer (next paragraph). An
error reaches `os-cfg` and the Assistant with its code and the sentence that the window shows for it, in the person's language.

**Every offered size can be installed.** Each new partition needs one gap that holds it; a fresh Windows often leaves two, with its
recovery partition between them. `alongside_space()` therefore tries each size with `without_a_place()`, the rule that the plan
and the installation use, encrypted and not, and gives each one the smallest shrink that makes it fit. That can leave some space unused. The
other system keeps at least 20 GiB, and its files and 5 GiB more. When free space alone is enough, the window starts with a size
that needs no shrink. Before the answer is there the window only estimates the room, and nothing can be chosen.

**A check that hangs holds up nobody.** Each check is a program of its own with its own mount and process namespace
(`appmage_drive_checks.py`), at most one per drive, one at a time, and ends after 100 seconds. The service answers other
calls meanwhile. Before the service looks at the drives itself, and before an installation's first write, running checks are ended.
One that a hanging read keeps alive is not started again. It stops an installation on the drive it was asked for, and on a drive
that one of its programs has mounted, open or named in its command line; what can't be read counts as in use. An installation on
another drive goes on.

**Limit:** the list of drives and the making of a plan still read the drives in the service itself. A drive that hangs there holds up
every call until the service is started again.

**Nothing looks at the drives while an installation runs.** The list, the checks and the plans answer `INSTALL_RUNNING`.

## What is checked

| State | How it is found | What happens |
|---|---|---|
| Windows hibernated, also by Fast Startup | `ntfs-3g.probe --readwrite` | Refused |
| Windows marked for a disk check | `ntfs-3g.probe`, `ntfsinfo` | Refused |
| Linux hibernated | The suspend mark in every swap partition of every drive and in the swap files its `fstab` or a systemd swap unit names; systemd's note in the firmware | Refused |
| Linux not shut down (ext4, Btrfs) | The file system's own state and journal | Refused |
| LVM, a swap file that isn't found, a file system that can't be opened, a missing tool | The check has no answer | Refused |
| RAID, Windows dynamic disks, Storage Spaces | Signatures and partition types | Refused |
| Anything on the drive mounted or in use | `lsblk` | Refused |
| BitLocker (on or suspended), LUKS | Can't be looked into | The person confirms, see below |
| EFI partition not closed cleanly, with errors, or without room | Its FAT mark, `fsck.vfat -n`, free space | Refused; the mark alone passes under the conditions below |
| A check that runs out of time | 120 s for the whole plan | Refused, with **Check again** |
| Another system's systemd-boot or start-up menu on the EFI partition | Its files, without AppMageOS's own folder | Refused: ours would need the same path |

XFS and F2FS don't tell whether they were closed; for them only the swap check answers.

## A hibernation note in the firmware

systemd writes the swap's ID into the firmware when a system hibernates (`HibernateLocation`). The installer compares it with every file system and partition of
the connected drives:

- **Found:** refused, naming the system and the partition.
- **On no connected drive:** the page says so, and the person confirms in a box of its own that the system is gone or its drive isn't
  connected. The box starts empty, isn't remembered, and only the person can press it. The note is never removed.
- **An encrypted partition, LVM volume or RAID member that isn't open is connected:** refused, because the swap may be inside.
- **Unreadable:** refused, with the way out: start each other system once and shut it down.

## The mark of an EFI partition

Linux sets a mark on a FAT partition while it is mounted and never takes away one that an earlier power cut left, so a healthy EFI
partition can carry it for good. When `fsck.vfat -n` finds the mark and nothing else, the installation goes on only if every other system on
the drive could be looked into and was closed; Review then says so in one sentence. Beside an encrypted partition on any connected drive, a file system that doesn't
show its state (XFS, F2FS) or a hibernation note the mark still refuses: there it can be the only sign of a hibernated system.
The same holds for a Windows on another drive that isn't closed cleanly, because it may start from this EFI partition.

## An encrypted system

It is never made smaller. AppMageOS can be installed into free space beside it or into other partitions, because nothing is written to it.
The page says that the installer can't see whether it was shut down completely, for Windows also what Fast Startup and Shift
do, and the person ticks a box of its own. The box starts empty, is never remembered and empties again when the
choice changes. The Assistant can't press it. It answers for nothing that can be checked: a known hibernation stays a refusal.

## The start-up program

AppMageOS starts with systemd-boot, at the path every system with systemd-boot uses. The one of another system is never replaced:

- A new installation beside it is refused, with the way out: another drive.
- A reinstall is refused too when that system came later, unless no other system is on the drive.
- `systemd-boot-update.service` runs only when every systemd-boot on the EFI partition is ours; otherwise it is
  skipped, the journal says why, and Settings > Updates shows it. It is skipped in the same way
  when that can't be told: a folder or a program can't be read, a program is empty or damaged, one of our own
  certificates can't be read, or `bootctl` doesn't say where the EFI partition is. "None there" counts only when
  everything was read. When `bootctl` finds no EFI partition although this start came from one (`LoaderDevicePartUUID`), it isn't
  mounted, and that can't be told either. The system update itself goes on. The menu settings beside that program are left alone too.

A program is ours when its signature carries one of these certificates (`appmage_secureboot_keys.py`):

- one that signed a published AppMageOS, in `/usr/share/appmage/secureboot/start-program-signers/`, one file per key, named after the
  first version signed with it. A new key is added there before its first release, or the release build stops; an older one is never removed.
- the one the running image was signed with (`/usr/share/appmage/secureboot/image-signing.crt`), which covers development images.

An unsigned program is never taken for ours. A release image doesn't know the local key of a development image, so on a computer that
had one it leaves the start-up program alone, and a reinstall next to another system is refused. The way out: erase the drive, or
choose the partitions yourself with a new EFI partition.

## Making a partition smaller

Before the first write the whole check runs read-only: `ntfsresize --check` and its dry run; `e2fsck -n` and the
smallest size `resize2fs` allows; `btrfs check --readonly`, and only a Btrfs on one partition. Errors are left to
the system that owns them. Nothing is forced, and no repair is agreed to:
`scripts/check-installer-other-systems.py` (build, `just sync`, `scripts/test-all.sh`) fails on such an option without a stated reason.

A step that writes to another system's file system has no time limit: ending it halfway would lose files. The window says that it
can take hours. Before the first write it is also certain that every new partition has a gap to go to, and that the partition
is the one in the plan (its unique ID). The old partition table is kept until the new entry is read back and is right.

## Reinstalling AppMageOS

A reinstall over an existing AppMageOS is stopped only by another system that is certainly hibernated. A state that
can't be checked doesn't stop it, or a broken AppMageOS next to an encrypted system could never be repaired.

"Erase drive and install" keeps nothing on the drive and needs none of these checks.

The mark of an EFI partition that wasn't closed cleanly is left by a crashed AppMageOS too. When no other system is on the drive, it stops neither a reinstall nor an installation by hand.

Every refusal names the system, the reason and the next step. **Check again** asks the installer service anew.
