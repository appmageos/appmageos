---
title: Disk Inventory and Management
description: Shared disk telemetry plus authorized removable-media and Btrfs lifecycle management.
guide: architecture
version: 0.1.0
last_updated: 2026-08-24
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

Removable media is mounted with policy-derived `nodev`, `nosuid` and `noexec`
defaults, registered as an ingress source, and protected from eject while a
file, scan, sync, backup or restore job owns it.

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
