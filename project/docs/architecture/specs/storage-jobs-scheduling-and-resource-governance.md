---
title: Storage Jobs Scheduling and Resource Governance
description: Shared durable execution, scheduling, cancellation, dependency and resource controls for storage work.
guide: architecture
version: 0.2.0
last_updated: 2026-12-24
maturity: preview
---

# Storage Jobs Scheduling and Resource Governance

## Shared job model

The user-facing and control contract is
[[universal-background-tasks-and-interaction-requests]]. This specification
defines scheduling and execution; it does not create a storage-specific task
UI or prompt channel.

Accounts, drives, Sync, Home Sync, backup, restore, disks and security use one
durable job schema: opaque ID, kind, owner, policy/revision, dependencies,
state, progress, safe diagnostics, timestamps and recovery action. Jobs never
store credentials or arbitrary argv. Running work pins its input revision;
configuration changes affect the next generation.

Systemd owns process lifecycle. Persistent mounts use template services;
finite work uses one-shot workers. Root1 validates desired state, writes
root-only runtime input, starts/stops units and reconciles durable records
after crashes. Cancellation is graceful with a deadline before forced stop.

## Scheduling and budgets

Triggers are coalesced. Per-policy serialization, global/provider concurrency,
bandwidth, I/O priority, CPU/memory limits, battery, metering, thermal and disk
pressure gates prevent sync/backup/security storms. Due intent persists while
blocked. Interactive hydration/restore receives bounded priority over
background reconciliation without starving safety work.

Boot starts no network job synchronously. After boot, the scheduler evaluates
dependencies and jittered due work. Backoff respects provider retry hints.

General Sync currently uses one Root1-owned `StorageScheduler`. One shared
`inotifywait` stream covers the durable job ledger and every eligible enrolled
root; it does not create one watcher process per policy. Local bursts extend a
five-second settle deadline and increment a persisted trigger generation.
Remote reconciliation intent is persisted separately and uses a five-minute
fallback interval until provider-specific delta/push adapters supply earlier
events. The nearest deadline is represented by one one-shot GLib source—there
is no idle filesystem or policy polling loop.

Unavailable network, DNS, account, source, homed or disk dependencies leave
durable dirty intent in `blocked` state. Active policy jobs coalesce triggers.
A terminal success advances the next remote deadline and rebuilds the watcher
set; a data-safety/worker failure suspends the policy and is never converted
into an automatic bisync resync. Persistent Cloud Drive mounts remain systemd
services and never appear as perpetual Tasks.

## Test boundaries

- Unit: transitions, revisions, coalescing, fairness, retries, cancellation and
  dependency wakeups under a deterministic clock.
- Contract: every worker uses opaque IDs and schema-versioned root-only input.
- Crash recovery: Root1, worker and systemd restarts cannot duplicate work,
  orphan mounts or lose due intent.
- Resource: concurrent storms respect configured process, CPU, memory, I/O,
  bandwidth and provider-call ceilings.
- Rights: the job worker gives up the right to become another account before it does
  anything, so no tool it starts has it. Only the job that takes over a model file from a
  person keeps it (`ACTS_AS_PERSON` in `appmage-job-worker`);
- Observability: every job has correlated structured logs and safe UI status;
  secret/redaction tests inspect journal, argv, environment and job records.
- Interaction: blocked questions survive logout/reboot, accept only allowlisted
  authorized responses and resume exactly the pinned job generation.
