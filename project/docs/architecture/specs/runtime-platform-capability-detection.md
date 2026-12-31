---
title: Runtime Platform Capability Detection
description: Early, crash-proof capability discovery and the shared contract consumed by AppMageOS services.
guide: architecture
version: 1.0.0
last_updated: 2026-12-16
maturity: concept
---

# Runtime Platform Capability Detection

> This document defines the early static producer. The combined static and
> continuously changing contract is specified by
> [[runtime-capability-and-operational-state-api]]. Internet, account, mount,
> home and disk-health checks belong to the dynamic plane and never block boot.

## Decision

AppMageOS will add `appmage-platform-capabilities.service`, a short-lived,
baseline-ISA native producer ordered before every AppMage service that can
execute architecture-specific runtimes or assume host-kernel features. It
writes `/run/appmage/platform-capabilities.json` atomically and exits. A
separate read-only service adapter exposes the snapshot to Bun clients and
emits a change event when explicitly refreshed after hardware hotplug.

Detection is capability-based, not platform-name-based. The snapshot may say
`environment.kind = container` and `environment.technology = lxc`, but feature
gates use individual results such as `storage.fuse.usable` or
`containers.userNamespaces.usable`. Docker/LXC labels alone never imply a
capability.

`environment.media` says what this boot runs from: `live` (the
install drive, `/var` in RAM, nothing kept after restart), `portable` (a live
USB drive made persistent) or `installed`. One rule, the one the initrd and
greetd's live session already use: the installed marker
`/var/lib/appmage/provisioning/installed.json` (written by
`appmage-mark-installed`). No marker, or an empty one, is `live`; an
`installedFrom` of `portable` is `portable`; anything else is `installed`. It
is read once per boot after `local-fs.target`, so a USB drive made persistent
during a boot stays `live` until the restart the installer asks for. Session
code never reads this field or the marker itself: it asks the availability
resolver (`helpers/availability.js`,
[First-Run Experience and Connectivity](first-run-experience-and-connectivity.md)
§5a), and `scripts/check-availability-single-source.mjs` fails on a new direct
read.

## Boot and failure contract

The producer:

- is compiled for the minimum supported CPU ISA and therefore runs before the
  AVX2/baseline Bun dispatcher;
- performs no network I/O and starts no daemon;
- uses bounded reads and non-mutating open/ioctl probes with per-probe and
  whole-service deadlines;
- runs probes concurrently after collecting immutable identity inputs;
- atomically replaces a root-owned `0644` snapshot under `/run/appmage`;
- records `available`, `unavailable`, or `unknown`, plus a stable reason code;
- emits a minimal fail-closed snapshot and exits successfully when individual
  probes fail, so boot continues with optional features disabled;
- never executes an unsupported instruction merely to test CPU support.

Unsafe services are also guarded at the systemd level. Runtime dispatch and
unit conditions must prevent an incompatible executable from starting even if
the snapshot consumer is broken.

## Capability schema

The initial schema contains:

- environment: bare metal, full VM, container, nested state, technology and
  systemd virtualization identity;
- CPU/runtime: architecture and kernel-exposed feature flags, including the
  exact Bun variant selected;
- isolation: cgroup v2/controllers/delegation, user/mount/network namespaces,
  seccomp and Linux capability availability;
- workloads: KVM device/API access, Incus/Podman prerequisites, binderfs and
  Android binder devices;
- storage: writable/durable `/var`, FUSE device/mount permission, idmapped
  mount support, block-device visibility, removable media and rclone support;
- security: nftables API access, keyring, TPM, secure boot and entropy health;
- desktop: DRM/render nodes, Wayland-relevant graphics and input availability.

Facts that decide words and pages:

- `environment.kind` is `vm` when the maker or product name starts with that of a virtual machine, or the
  processor sets its hypervisor flag (x86). "Microsoft" and "Amazon EC2" also name real machines, so for
  them the product name or the flag decides. It is the only answer to "is this a virtual machine"; nothing
  else runs its own check (Power's default for suspend reads it).
- `storage.systemDrive` is the drive AppMageOS runs from: `usb`, `card`, `virtual` or `internal`, in
  `reason`. The installer says "this USB drive" only for `usb`. `virtual` covers virtio, Hyper-V and Xen
  disks; the SATA and SCSI disks of VMware and VirtualBox look like real ones and are `internal`.
- A virtual disk is never treated as a slow drive (`appmage-portable-write-policy.sh`). Known limit: the
  guest can't see where the disk's file lies, so a file on a slow USB stick of the host gets no write limit.
- `network.wifiAdapter` (operational, from Root1) says whether a Wi-Fi adapter is present now. Settings
  shows the Wi-Fi page only then, also when the adapter comes or goes while Settings is open, and offline notices lead to the wired page otherwise.

`environment.media` stays `live`, `portable` or `installed`. A system kept on a virtual disk is `portable`,
like one kept on a stick; what kind of drive it is, is a separate fact.

Every leaf includes `usable`, `reason`, and optional evidence safe to expose to
an administrator. Raw secrets, host paths outside the stable public contract,
container IDs and unrestricted `/proc` contents are never published.

## Consumers

`appmage-storage-server` must consume this API before enabling Cloud Drives,
Home Sync or Backup. For example, an object-storage sync can remain available
without FUSE, while a mounted cloud drive is disabled with a precise reason.
The same contract gates Android, Windows acceleration, OCI/Incus, firewall
management, App Center actions, Settings visibility and remote inventory.

The current dual-Bun dispatcher remains the earliest CPU safety boundary. The
new producer reports that decision and generalizes the same fail-before-exec
principle to all optional platform features.

## Source basis

Environment classification uses systemd's virtualization identity and
container interface. CPU feature decisions use the kernel's stable
`/proc/cpuinfo` userspace flags rather than speculative execution. Binder,
KVM, and cgroup probes follow their kernel UAPI contracts and distinguish
kernel support from access granted inside the current namespace.
