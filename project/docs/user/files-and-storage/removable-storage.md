---
title: Removable Storage & USB Drives
description: Using and safely removing USB sticks, memory cards and external disks.
guide: user
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Removable Storage & USB Drives

Use USB sticks, memory cards and external disks in Files, and take them out without losing data.

## Plug it in

Plug in a USB stick, memory card or external disk. After a few seconds it appears under **Removable Media** in the Files
sidebar and is ready to use: open files, copy to it, delete from it. No password is needed.

- Sticks formatted as FAT or exFAT, as nearly all are, open by themselves. Click any other disk in the sidebar to open it.
- If the screen is locked, it opens when you unlock.
- While you try AppMageOS from its install drive, click the disk in the sidebar to open it.
- If a disk can't be opened, the line under its name says why. Encrypted disks can't be opened yet.
- A Windows disk that was not ejected on its last computer opens for reading only.

## Take it out safely

1. Click the **Eject** button beside the disk's name.
2. While it says **Writing the last data. Do not remove it yet.**, leave the disk plugged in. A slow stick can need some
   minutes after a large copy.
3. When it says **You can remove it now**, pull it out.

If a program still uses the disk, Files names it: close it, then eject again. You can't eject while files are being copied
to or from the disk; wait, or cancel the copy.

You can also eject in **Settings › Disks & Partitions**, or ask the Assistant to "eject the USB stick".

## Formatting a drive

In **Settings › Disks & Partitions** an administrator can format a drive as ext4, Btrfs, XFS, FAT, exFAT or NTFS. This erases everything on it. The disk AppMageOS runs from can't be formatted here.

## Saving Large Files

A large picture or drawing can be saved straight to a USB drive. The old file stays whole until the new one is
complete, so the drive needs space for both.

- **Don't unplug the drive while a save runs.** The old file then stays as it was, but a hidden file named
  `.appmage-upload-….part` can be left on the drive. You can delete it.
- **While a save runs, the drive can't be ejected.** If the app was closed in the middle of a save, wait up to two
  minutes and try again.
