---
title: General Path Sync
description: Administrator-defined synchronization of explicitly enrolled paths, including homed-aware user folders.
guide: architecture
version: 0.3.0
last_updated: 2026-12-24
maturity: preview
---

# General Path Sync

## Scope

General Sync is the only synchronization engine. It replicates anything
explicitly added to a sync policy, including brokered folders inside an active
systemd-homed home. An administrator
selects from brokered, classified local roots and a path relative to a usable
storage-account root. Root1 never accepts an arbitrary path string.

Supported sources may include shared data, application state, approved
container volumes and selected user directories. Each source declares owner,
availability dependency, consistency class, security class, inclusion rules,
direction and deletion/conflict policy. Mutable databases, VM disks and other
quiesce-required sources are rejected unless their owner provides a typed
prepare/resume hook.

“User Home Sync” is a convenience policy builder and lifecycle view over this
engine, not a second execution path. It creates managed General Sync policies
for standard home classes or an explicitly approved whole-home root. Whole-home
selection still applies mandatory exclusions for caches, runtime state,
secrets, mounts, and reconstructable subsystem data.

## Change detection and reconciliation

Local inotify/fanotify events only mark a policy dirty. A settle window
coalesces bursts, and periodic reconciliation covers watcher overflow,
replaced trees and daemon downtime. Remote changes use, in order: provider
push notifications, delta/change cursors, then bounded listings. Polling is
adaptive to activity, session state, metering, power and provider rate limits.

Rclone bisync is invoked only by a constrained worker with persistent private
state, access sentinels, deletion limits, locks and non-destructive conflicts.
No automatic `--resync` follows an error. A failed or incomplete listing
suspends the policy. Exactly one run owns a policy; additional triggers are
coalesced into a later generation.

Sync modes are `two-way`, `upload-replica` and `download-replica`. Cloud-only
placeholder behavior is excluded; use Cloud Drives for on-demand objects.

Each policy is one explicit local-folder/remote-prefix mapping. Administrators
may create any number of mappings across any number of users, keeping locks,
sentinels, errors and cancellation independent. User paths remain relative to
the selected homed root; shared paths remain relative to brokered shared data.

Policies accept up to 128 relative exclusion globs in `ignoreRules`. Rules are
validated as data (no absolute paths, traversal, control characters or raw
directives), compiled into a mode-0600 rclone filter file, and never passed
through a shell. The access sentinel is forcibly included before exclusions.

## Whose rights a sync has

A person's own folder is synced as that person: `rclone` runs in a transient unit with their UID, so what it
can read, write and delete is decided by the kernel, not by a check made beforehand
(`appmage_storage_server/tool_unit.py`). The storage account's keys reach the unit as a systemd credential.

Two kinds need root, with the reason in the log: a shared folder, and an administrator's sync of another
person's folder (that person must not get the administrator's keys). That unit sees an otherwise empty
system with the programs, the network settings and the one folder. Files it brings into a home are handed
to the person afterwards.

A step that touches only the account's remote side, such as the check of the marker file, runs in the job itself.

A sync made before 0.3.1 keeps its state. On its next run the state, and the files root had downloaded into
the folder, are handed to the person once.

## Implemented scheduling contract

Policy records persist `dirty`, `dueAt`, `nextRemoteCheckAt` and
`triggerGeneration`. A single recursive inotify stream marks enrolled roots;
it never performs synchronization in the callback. Root1 waits for the settle
deadline, checks the operational dependency graph, and dispatches the existing
typed `storage.sync.run` systemd job. Job-record changes are watched through
the same stream so completion, failure and watcher-set changes are reconciled
without polling. The B2/S3 bisync adapter compares `size,checksum`, avoiding
object-store modification-time false positives while preserving content
integrity checks.

The generic fallback for remote-only changes is currently bounded
reconciliation. Google and Microsoft delta-cursor adapters remain required
before those providers can claim push/delta-native remote detection.

## Administrator UI and task presentation

Settings creates a sync set as one atomic batch: every selected user-folder
and shared-folder mapping is validated before any policy is persisted, and a
failed write rolls the batch back. The editor is a centered, viewport-bounded
native dialog shared by all Storage & Data panels.

Finite sync runs use the universal job ledger but the `sync` presentation
channel, so they appear in the Cloud Sync applet instead of being duplicated
in the central Task Runner. The applet consumes live events and performs one
authoritative ledger reconciliation on terminal events and reconnects; it
does not poll. Successful progress toasts share the notification stack and
auto-dismiss, while failures remain until dismissed or acted upon. Replayed
terminal records cannot resurrect a dismissed toast. Persistent Cloud Drive
mount services are service state and never appear as jobs.

Periodic and automatic Sync jobs use the typed `sync` presentation channel and
never open universal Task toasts. Their progress is visible only in the Cloud
Sync applet/popover, avoiding an unsolicited popup every reconciliation cycle.

## Test boundaries

- Unit: source allowlisting, filter compilation, direction/deletion rules,
  event coalescing and scheduling.
- Contract: watcher overflow and missed events converge via reconciliation.
- UI contract: atomic multi-policy creation, bounded modal geometry, channel
  exclusion, reconnect/terminal reconciliation, toast dismissal and failure
  persistence.
- Integration: local-only, remote-only and two-sided edits, rename, delete,
  conflict, interruption and restart against an rclone test backend.
- Data safety: sentinel loss, empty/partial listing, excessive deletes,
  concurrent run and corrupted bisync state all stop without data loss.
- Lifecycle: unavailable source, removable source removal, owner quiesce
  failure, network loss and account revision change.
- Resource: burst tests prove bounded jobs, scans, memory, CPU and provider
  calls; idle sync performs no filesystem polling loop.
- Compatibility: policies without `ignoreRules` use an empty exclusion list.
