---
title: "Portable USB"
description: Turn your AppMageOS USB drive into a portable system that keeps your files, apps and settings.
guide: user
version: 0.3.0
last_updated: 2026-12-19
maturity: implemented
---

# Portable USB

Carry your own AppMageOS on a USB drive: start any compatible computer from
it and your account, files, apps and settings are right where you left them.
Nothing on the computer's own drive is touched.



## Write the Image First

This uses the exact same USB drive you'd use for
[Try It Live](./live-mode.md) — there's no separate "persistent" image to
download. If you haven't written `AppMageOS-0.3.0-x86_64.img` to a USB drive
yet, see
[Writing the Image to a USB Drive](./download-and-verify.md#step-4-write-the-image-to-a-usb-drive)
(Etcher, Rufus, GNOME Disks, or `dd` — whichever suits your computer) and
come back here once that's done. Trying AppMageOS live needs a 16 GB
drive, but a portable USB needs **at least 64 GB** (a 48 GB drive also
works): it keeps two 10 GB system slots for updates, and its data partition,
where your home folder is made, must have at least 15 GB. A portable USB
drive is never encrypted: anyone who has the drive can read what's on it.

Writing the image fills about 4.5 GB of the drive, whatever the drive's
size: the boot partition, the system and a small data partition. Choosing
**Keep using this USB drive** then adds two 10 GB slots that updates take
turns using, and grows the data partition into the rest of the drive.
Nothing is written into them when they are made, so this step finishes in
seconds.

## User Profile Persistence

The flashed drive boots into the installer like any AppMageOS medium. Choosing
**Keep using this USB drive** there grows the drive's data partition and
creates a `systemd-homed` storage boundary for your account
(`/home/<username>`), preserving your settings, documents, browser data, and
installed AppCenter packages across reboots — nothing is made persistent
automatically until you make that choice.

A portable USB is a full AppMageOS: it receives
[system updates](../settings/system-updates.md) just like an installed
computer, with the same automatic rollback.

