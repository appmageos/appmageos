---
title: Cloud Drives and On-Demand Files
description: Root-supervised cloud mounts, durable pending writes, hydration and explicit cloud-only behavior.
guide: architecture
version: 0.3.0
last_updated: 2026-08-24
maturity: preview
---

# Cloud Drives and On-Demand Files

## Decision

Cloud Drives are administrator-configured rclone mounts backed by a usable
storage account. One administrator-owned drive record may target selected
users or all eligible human users. Systemd owns an isolated
`appmage-storage-drive@<driveId>:<uid>.service` for every effective assignment;
Root1 owns desired state, credentials, runtime input and reconciliation. Unit
instances receive only opaque IDs.

The user sees an assigned mount beneath an AppMage-controlled location. The
daemon validates ownership and never accepts a caller path. Clean hydrated
objects are reclaimable cache; metadata and pending writes are durable state.
Pending writes live under `/var/lib/appmage/storage/vfs/<driveId>/<uid>` and survive
cache flushes, logout, network loss and reboot.

The control contract accepts an account ID, `selected` plus a bounded UID list
or `all-users`, label, desired enabled state and bounded cache mode. Root1 derives
`/run/appmage/cloud-drives/<uid>/<driveId>`, resolves the user's primary group,
persists desired state atomically and reconciles enabled instances after its
own restart. The service receives only the drive UUID. A short-lived root-only
rclone config is reconstructed from the machine-encrypted credential and
removed after the mount process exits. Parallel sessions of one UID share its
mount; different UIDs never share a FUSE process, cache, mountpoint or Unix
ownership boundary. User lifecycle changes reconcile `all-users` records.
Persistent mount lifetime and restart
state are never represented as a perpetual Universal Task.

### External-change visibility

Provider-native change polling is enabled only for Google Drive and Microsoft
Drive, at a balanced 30-second interval with a two-minute directory-cache
horizon. S3 and Backblaze B2 do not expose rclone change polling, so they use a
one-minute bounded directory-cache horizon without a useless poll loop.

The Files Refresh action is stronger than an ordinary re-list when its current
folder belongs to a Cloud Drive: the session asks Root1 to send SIGHUP to only
that drive unit's main rclone process, flushing its VFS directory cache before
Files lists the folder again. The operation accepts only an opaque drive ID,
is limited to the drive owner/assigned users, targets the caller's instance
when applicable, and never restarts the mount or
touches pending-write data.

## On-demand semantics

For v1, cloud-only/on-demand files exist through Cloud Drives, not placeholder
files inside arbitrary synchronized directories. States are `cloud-only`,
`hydrating`, `local`, `available-offline`, `dirty`, `uploading`, `conflict` and
`eviction-pending`. Dirty or pending files are never evicted. Hydrated inbound
content traverses the security ingress pipeline before application handoff
where blocking is supported.

Mount restart uses the current committed revision and never discards VFS
state. Offline policy determines whether an existing mount remains visible.
Removing a drive requires pending-write resolution or an explicit reviewed
export; account revocation cannot silently delete local data.

## Test boundaries

- Unit: state machine, cache/pending classification, mount-path resolution and
  revision reconciliation.
- Integration: real systemd mount unit, rclone test remote, restart, logout,
  reboot, offline transition and credential rotation.
- Data safety: pending writes survive cache deletion and daemon crash; failed
  listing never presents mass deletion.
- Security: selected/all-user assignment isolation, cross-UID cache separation,
  traversal/symlink attacks, malicious
  hydration, secret redaction and non-admin mutation denial.
- Resource: mount cache limits, idle CPU/process count and metered-network
  behavior.
