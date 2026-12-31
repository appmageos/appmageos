---
title: Disks & Partitions
description: The drives of this computer, opening and closing plugged-in disks, erasing a drive, and joining drives into one storage pool.
guide: user
category: settings
version: 0.4.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/disks.md by just agent-catalogue. Edit that source, not this publication input. -->


# Disks & Partitions

**Settings › Disks & Partitions** lists the drives inside this computer and the ones plugged in, with their partitions.

## Plugged-in disks

A USB stick, memory card or USB drive opens in **Files**. Close it with **Safe Eject** before you pull it out: this computer
writes out what is left first, and says when you can remove it.

## Erase and format a drive

**Erase & Format...** erases a whole drive and gives it a new file system. exFAT works with Windows, macOS and Linux.

1. The question names the drive, its size and what is on it now: its partitions and, if there is one, the other system
   ("Windows is on this drive").
2. Tick **I understand that everything on this drive will be lost.**
3. Choose **Erase & Format**. The button is off until you ticked the line above.

An administrator's password is asked for once, when you unlock the page, not again for each drive.

This can't be undone. These drives can't be formatted, and Settings says why:

- a drive that is in use: this computer runs from it, or a partition of it is open. Close the disk first;
- a drive that belongs to a storage group, also one that was made on another computer;
- a drive inside this computer with another operating system on it. To replace that system, use the AppMageOS installer;
- a drive that can only be read, or that changed since the list was shown. Refresh the list and look again.

## Storage pool

The storage pool joins several drives into one space. **Attach Drive** takes only a blank drive: one with files or partitions
can't join. After that the drive must stay connected; without it this computer can't start. On a computer with an encrypted
drive, a drive without encryption can't join.

- **Detach Drive** moves the files to the other drives first. That can take hours. Leave the drive connected until the page
  says you can remove it.
- **Expand Boundary** uses the rest of a partition that was made larger. The pool is never made smaller.
- **Verify Data Integrity** reads everything once and checks it.
- **Optimize Distribution** spreads the files evenly over the drives.

## The Assistant

The Assistant can list the drives, and open and eject a plugged-in disk. It can format a drive or change the
storage pool only after you say yes on a card, each time. The card names the drive, its size and what is on it.
