---
title: Choosing partitions in the installer
description: What a person can do with each partition, what the installer refuses, what the last page says will be erased, and how an interrupted write leaves the other partitions intact.
guide: architecture
version: 0.4.0
maturity: preview
last_updated: 2026-12-23
---

# Choosing partitions in the installer

Status: built for 0.4 and tested on disk image files. The start of both systems in a virtual machine is still to be checked, so it is not released.

A person can decide, for each partition of a drive, whether AppMageOS uses it, formats it or leaves it alone.
What will be erased is listed exactly before the last button. An interrupted write leaves every partition that
was not chosen as it was. Points marked **(added)** go further than that request.

## Where it is

A last card in step 1, **Choose partitions yourself**, never the recommended one. Its page shows one drive: the
bar the "alongside" page already has, and one row for each partition and each stretch of free space, with name,
size, file system and the system found on it. A partition whose content can't be read says "Unknown content" with its
size, never "empty". Every row starts as **Keep**. Nothing is written before **Install now**.

| Choice | Offered for | What happens |
|---|---|---|
| **Keep** | everything | Not read, moved or changed. The one exception is the EFI partition, below. |
| **Use for AppMageOS** | partitions, free space | The partition is removed and its space is used. |
| **Format** | partitions | Same place and size, a new empty file system: ext4, or exFAT to share with Windows. It appears as a drive in Files. |

AppMageOS makes its own partitions (two system copies, boot files, your files) in the space marked **Use**; nobody has to
size them. The page is built from the shared app components, works by keyboard and in a narrow window, and says each
choice in words, never only by colour. The largest stretch holds the person's files. There is no separate home partition: homes are inside the
AppMageOS data partition, which the encryption choice covers. Making a partition smaller stays on the "alongside" page.

## Cases

| Case | Rule |
|---|---|
| A second system beside it | Kept with its partitions and its entry in the start-up menu. Using or formatting a system's partition says "Windows 11 will no longer start". |
| Encrypted (LUKS, BitLocker) | Can be kept without opening it, or erased as a whole. Kept, the person has to confirm that it was shut down completely ([Another system on the drive](installer-other-systems.md)). |
| LVM | Can only be erased as a whole: whether a system in it is shut down can't be checked. A drive with an opened or mounted volume is refused until it is closed. Erasing one LVM member warns that the whole volume group is lost. |
| Windows with BitLocker, kept | Said on the page before **Install now**: the start-up entries change, so Windows may ask for its BitLocker recovery key at its next start; have the key ready. The "alongside" page says it too. |
| A drive in use | The USB stick AppMageOS runs from, a drive with a mounted file system or active swap, and a member of a RAID array are refused, each with its reason. |
| Encrypting AppMageOS | The same step, recovery key and default as for the other ways to install. |
| Too small | At least 36.25 GiB marked **Use**: 10 GiB in one piece for each system copy and 15 GiB in one piece for files. The page shows what is missing, and Continue stays off. |
| No EFI partition | On a GPT drive a 512 MiB one is made in the **Use** space. |
| An EFI partition exists | Always kept, never formatted: AppMageOS adds its files and menu entries and changes nobody else's. If it lacks room for them, the plan is refused. |
| The kept system is hibernated, wasn't shut down, or can't be checked | Refused, see [Another system on the drive](installer-other-systems.md). |
| The other system starts with systemd-boot | Refused: AppMageOS would replace that program on the EFI partition. **(added)** |
| Another system's boot loader (XBOOTLDR) or `/var` partition | Can't be kept: at start-up AppMageOS would find it instead of its own. **(added)** |
| Old MBR table, or no table | Refused, with the way out: "Erase drive and install". No conversion. |
| Another AppMageOS on the drive | Its partitions can't be kept: both would have the same identity at start-up. Use them, or choose "Reinstall and keep your files". **(added)** |

## Before the last button

Review and the confirmation dialog show the same three lists, made by the installer service from the plan it will run,
not by the page:

1. **Will be erased**: each partition with name, device, size, file system, used space when it can be read, and the system on it.
2. **Stays as it is**: each kept partition.
3. **Will be made**: AppMageOS's partitions and each new empty file system.

The button counts: "Erase 2 partitions and install". With nothing to erase it says "Install". The Assistant can explain
the page; making and running a plan stay with the person, as for every other way to install.

## Safety

1. The plan stores the whole partition table: number, start, end, type and unique ID of each partition. If the drive
   differs at the start of the run, nothing is written.
2. All removals and additions go to the disk in one table write. A GPT has two copies, written one after the other, so an
   interruption leaves at least one complete copy, old or new. Kept partitions have the same entry in both. The installer
   writes the table itself (`appmage_manual_partitions.py`): the second copy is flushed to the drive before the first one
   changes, which `sgdisk` doesn't promise. If only the second copy is complete, the next run rebuilds the first from it
   before it changes anything. Linux itself reads only the first copy, so between an interruption in that short moment and
   the next run a kept Linux may not start; the firmware usually repairs the first copy by itself.
3. After that write the table is read back. Any difference in a kept partition stops the installation.
4. Every later write names a partition made by this run, and its start and size are checked against the plan first. The
   drive as a whole is never a write target. The partition's unique ID must be the planned one, so another drive that took
   the same name is refused, and the kept EFI partition is checked the same way. With more than one EFI partition, the one
   with the lowest number is checked and used.
   The drive is opened for this program alone, so a drive that anything holds is refused before the first write. So is one
   whose sector size can't be read, or whose partitions the kernel sees elsewhere than the table says.
5. What is erased must not come back by accident: old signatures at the start and end of each new partition are cleared,
   only inside partitions this run made.
   The encrypted data partition is made in its own partition too (`cryptsetup`), not by a tool that edits the table.
6. The EFI partition is changed last, so until then the kept system starts as before. New files are written beside the old
   ones; none is replaced or removed.
7. After an interruption the live system still starts from the USB drive, and the page can be used again on what is there.

## Tests

On disk image files in a container, never a real drive:

- A drive with Windows, a data partition, LUKS and free space, for each row of both tables above.
- **Interruption:** the table write is cut after every sector and each later step is stopped halfway. Each time the kept partitions
  must have the same checksums and a readable table entry.
- Old signatures are gone from each new partition, and the bytes just outside it are unchanged.
- Each erased, kept and made partition in the plan matches what the run did.

A start of both systems, encrypted and not, needs a virtual machine and is a live check before release.
