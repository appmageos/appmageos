---
title: User Home Sync
description: Optional per-user policy builder over General Sync, bound to systemd-homed lifecycle.
guide: architecture
version: 0.2.0
last_updated: 2026-12-17
maturity: preview
---

# User Home Sync

## Separation from general Sync

User Home Sync is a distinct opt-in experience, but not a distinct backend. It
generates and owns a managed set of General Sync policies for one user, using
the same scheduler, worker, conflict rules, job stream, and storage accounts as
every other enrolled folder. Enabling General Sync for another path does not
enable the Home Sync experience. An administrator enables and configures it in
v1; the affected user may view state and conflicts.

The administrator may select standard home classes individually or select the
brokered home root. Root1 expands either choice to classified policies and
mandatory exclusions; neither UI nor RPC accepts a raw host path. This keeps a
simple “protect this user’s home” control without maintaining two Sync models.

The policy defines included user-data classes and excludes caches, runtime
state, sockets, secrets that require dedicated export, cloud-drive mounts,
container graph roots and reconstructable data. The local homed volume remains
authoritative and is never remotely mounted.

## Homed lifecycle

Root1 subscribes to systemd-homed D-Bus state. Work requires the home to be
active, mounted, writable and free of critical pressure. Root never activates
or keeps a home active solely for sync. Deactivation stops new
work, allows a bounded checkpoint and records durable pending intent for the
next activation.

Remote metadata may be checked while the home is inactive, but content is not
written until activation. Logout may request a bounded final settle; failure
does not block logout. Conflicts preserve both versions and are surfaced to the
user and administrator.

## Test boundaries

- Unit: generated source set, exclusions, ownership and homed-state gating.
- Live homed integration: locked, activating, active, suspended, low-space,
  deactivating and logout transitions.
- Security: another user cannot observe names/content or resolve conflicts;
  Root1 never bypasses the homed activation lifecycle.
- Data safety: edits around logout/login, remote edits while inactive,
  interruption and conflict preserve all content.
- Resource: no recursive scan or remote-content transfer while home is
  inactive; logout has a strict time budget.
