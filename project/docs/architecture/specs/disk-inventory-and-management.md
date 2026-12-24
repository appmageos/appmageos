---
title: Disk Inventory and Management
description: Shared disk telemetry plus authorized removable-media and Btrfs lifecycle management.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: preview
---

# Disk Inventory and Management

## Boundaries

Read-only disk telemetry belongs to the central system telemetry service;
mutations belong to Root1's `disks` module. Inventory includes block topology,
mounts, filesystem usage/inodes, Btrfs allocated/used data and metadata,
device error counters, SMART/NVMe health where supported, removable state,
throughput/latency and usage by AppMage storage class.

Administrator operations include safe mount/unmount/eject, format, label,
Btrfs add/replace/remove, scrub, bounded balance and filesystem growth. Every
mutation is a typed durable job with resolved device identity, preflight,
confirmation, progress and cancellation semantics. No API accepts a shell
command or unresolved glob. Normal boot never repairs topology.

Formatting, device add/remove/replace and growth become explicitly
non-cancellable before the first topology-changing command. Scrub and balance
remain cancellable because Btrfs provides safe kernel cancellation; a UI must
honour each job record's live `cancellable` field rather than assuming every
finite disk job can always be interrupted.

Adding a Btrfs device does not promise redundancy. The UI reports data,
metadata and system profiles, space implications and failure tolerance before
confirmation. Removal/replacement requires space and health preflight.

## Drives a person connects

This is what the code does (`disks.py`, `appmage_disk_server/worker_handlers.py`);
it is the same in 0.3.0 and 0.3.1.

- **No drive opens by itself.** The system has no automatic mounting. A person opens a
  drive in Settings › Disks & Partitions. Files only lists removable drives that are already open.
- **Reading the inventory needs no password.** Mount, unmount, eject, format and the
  Btrfs operations always need an administrator (`org.appmage.disk.manage`), whatever
  the file system or the drive.
- **File systems that can be opened:** ext4, Btrfs, XFS, FAT (`vfat`), exFAT, NTFS,
  ISO 9660 and UDF. Any other is refused.
- **File systems a drive can be formatted with:** ext4, Btrfs, XFS, FAT, exFAT and NTFS.
  The image must hold the program for each one offered; exFAT's (`exfatprogs`) is there
  since 0.3.1, and `tests/test_installer_format_tools.py` checks it.
- **Mount options:** always `nodev,nosuid,noexec`, and `ro` when the device is read-only.
  A caller can't choose options.
- **Place:** `/run/media/appmage/<uid of the person who asked>/<token of the device>`.
  Root unmounts only what lies below `/run/media/appmage/`.
- **Limit:** root makes the mount point, and nothing hands it to the person or sets an
  owner for file systems that keep none (FAT, exFAT, NTFS). Access from Files for the
  person who opened the drive is therefore not assured.
- **Protected devices:** a disk that holds `/`, `/var`, `/home`, `/usr`, `/boot` or `/efi`
  can't be changed here. One disk job runs at a time, and the worker checks again that the
  device is still the one the person chose.
- **Eject** is for removable drives with nothing mounted: buffers are written out, then
  the drive is switched off.
- **A new account** gets no right to drives of its own. It isn't in the `disk` group, and
  account management refuses to add it (`account_groups.py`).

Planned, not built: registering a drive as an ingress source, and holding back an eject
while a file, scan, sync, backup or restore job uses the drive.

## Test boundaries

- Unit: lsblk/findmnt/Btrfs/SMART parsing, stable identity, risk classification
  and preflight arithmetic with malformed inputs.
- Loop-device integration: format, mount, add, replace, remove, scrub, balance,
  grow and low-space refusal on disposable images.
- Removable lifecycle: unplug, busy eject, flush failure, filesystem error and
  reappearance with the same/different identity.
- Security: symlink/device substitution races, forged paths, non-admin calls
  and mounted untrusted executable behavior.
- Telemetry: counters remain bounded and event-driven; Task Manager correctly
  distinguishes filesystem free space from Btrfs unallocated space.
- Destructive tests run only against explicitly created disposable loop/VM
  devices and assert the resolved major/minor before every mutation.
