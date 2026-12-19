---
title: Storage Subsystem
description: Specifications for object storage integration as a first-class local filesystem.
status: active
author: architecture-team
date: 2026-06-14
guide: architecture
version: 0.2.0
last_updated: 2026-08-23
maturity: preview
---

# Storage Subsystem

The current Technical Preview implements persistent user homes plus local and
removable file workflows. The packages and filesystem foundation for rclone,
Restic, Cloud Drives, Sync and backup are being integrated; the privileged
runtime APIs and user features remain in implementation.

Application access to local, mounted, and virtual resources is defined by the
[App Filesystem and Runtime Data Architecture](../web-runtime/app-filesystem-and-runtime-data-architecture.md).

## 1. Cloud-Native Storage (rclone)
*   **Planned technology:** **rclone**.
*   **Architecture:** Connects object storage and remote cloud drives natively into the Linux file hierarchy via FUSE mounts.
*   **FUSE Mount:** Mounted at an AppMage-controlled, user-assigned Cloud Drive
    location. A caller never supplies an arbitrary path, and a homed volume is
    never replaced by a remote mount.

## 2. Data Security & Caching
*   **Encryption:** Data transmission is secured using standard TLS encryption over object storage APIs.
*   **Caching:** Intelligent local VFS caching improves read/write speeds for remote files.

## 3. Canonical specifications

- [[appmage-storage-server]]
- [[storage-accounts-and-provider-health]]
- [[cloud-drives-and-on-demand-files]]
- [[general-path-sync]]
- [[user-home-sync]]
- [[backup-restore-and-snapshot-browsing]]
- [[storage-jobs-scheduling-and-resource-governance]]
- [[disk-inventory-and-management]]
