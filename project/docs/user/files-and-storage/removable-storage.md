---
title: Removable Storage & USB Drives
description: Mounting, formatting, and safely removing USB flash drives and external hard drives.
guide: user
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Removable Storage & USB Drives

Mounting, formatting, and safely removing USB flash drives and external hard drives.

## Opening a drive

A USB drive doesn't open by itself. Go to **Settings › Disks & Partitions**, choose the drive and mount it. Only an administrator sees this page, and mounting asks for the password. Programs stored on the drive can't be started from it.

You can open drives with these file systems: ext4, Btrfs, XFS, FAT, exFAT, NTFS, and the ones used on CDs and DVDs.

In this preview, a drive opened this way may not be readable in Files for your account.

## Formatting a drive

In **Settings › Disks & Partitions** an administrator can format a drive as ext4, Btrfs, XFS, FAT, exFAT or NTFS. This erases everything on it. The disk AppMageOS runs from can't be formatted here.

## Removing a drive safely

Before you unplug a drive, unmount it in **Settings › Disks & Partitions**, then eject it there. Both need an administrator's password.
