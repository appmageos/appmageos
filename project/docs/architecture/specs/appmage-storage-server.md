---
title: AppMage Storage Server
description: One privileged storage domain owns accounts, Cloud Drives, general Sync, User Home Sync, backup and restore without exposing credentials or raw tool controls.
guide: architecture
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

# AppMage Storage Server

## Decision

`appmage-storage-server` is a typed storage module inside the existing root-owned,
boot-started `appmage-dbus-server` system service. It extends the existing
`org.appmage.Root1` D-Bus interface rather than introducing a second
privileged daemon. It is the sole process that owns storage-provider
accounts, credentials, rclone configuration, mounted Cloud Drives, general
Sync, User Home Sync, Restic repositories, and every rclone/Restic child
process.

This is one service boundary, **not one source file**. The existing Root1
entry point remains the D-Bus process and authorization gate; storage code is
kept in an `appmage_storage_server` Python package with small, testable
modules for typed schemas, account authorization/secrets, durable
configuration, systemd-unit reconciliation, jobs, Cloud Drives, backup,
General Sync and User Home Sync. Static systemd templates and the constrained worker entry point
are separate image-owned files. No module becomes an independently enabled
daemon or exposes a second privileged API.

The UI and `user-session-server` use a narrow Storage RPC facade. They submit
typed intents and observe typed status only. Neither sees a provider refresh
token, an rclone configuration file, a Restic password, or raw executable
arguments. OSPortal distributes organization policy and revisions only; it
never proxies or receives user file traffic or credentials. **For v1, only an
OS administrator may configure accounts, Cloud Drives, backup, General Sync or
User Home Sync.**
Non-administrators may use a drive explicitly shared with them, but cannot add
an account, change a policy, start an on-demand job, restore data, or alter
the schedule.

## Delivery order

The order is deliberate. A backup or sync policy may reference only a storage
account that has passed the preceding layer.

1. **Storage accounts.** Add, authorize, validate, list, reauthorize, and
   revoke a provider account. The result is an opaque `accountId`, provider
   capability metadata, and health state. OAuth redirects use a local,
   single-use callback; no token is routed through OSPortal. Non-OAuth
   providers accept a typed credential payload over the authenticated local
   session and persist it only in the service's secret store.
2. **Cloud Drives.** An authorized account can define a provider remote,
   local display name, users/roles, and mount policy. The daemon owns the
   mount and writes VFS/pending-write data beneath
   `/var/lib/appmage/storage/vfs/<driveId>`; this is persistent user data,
   never `/var/cache`.
3. **General Sync.** A verified account can replicate any
   administrator-enrolled, brokered local path. It is not limited to homes.
   Sources carry ownership, availability, consistency, security, direction,
   deletion and conflict policy. Arbitrary caller paths are never accepted.
4. **User Home Sync.** A separate opt-in feature generates a managed set of
   General Sync sources for a user and adds systemd-homed lifecycle rules. It
   never remotely mounts a home or keeps a home active for sync.
5. **Backup.** A verified account can be selected as a Restic repository
   transport. The daemon owns repository initialization, password material,
   backup scope, retention, verification, and restore. It backs up state,
   never the immutable OS. A selected Android Box must release its lease
   before backup. Linux and Wine Box homes use owner-scoped exports from stopped Boxes.
   A clean security scan releases a temporary owner-readable copy for import into a fresh Box in Machines. See [Boxes](linux-boxes.md).
   Backup and restore consume canonical storage-layout classifications and
   typed quiesce/export hooks.

An account in `needs-auth`, `invalid`, or `offline` state cannot start a new
mount, backup, or sync. Existing local data and an already-mounted drive stay
available according to their explicit offline policy; credentials are never
silently substituted or recreated.

## Persistent state and secrets

All daemon-owned state lives under the existing COW `/var/lib/appmage/storage`
subvolume. File and directory modes are root-owned and non-world-readable.

| Path | Content | Backup treatment |
|---|---|---|
| `accounts/<accountId>.json` | Non-secret provider identity, capabilities, health, policy revision | Included |
| `secrets/<accountId>` | Provider tokens/keys and Restic password material | Encrypted; included only through the dedicated storage export path |
| `rclone/<accountId>.conf` | Daemon-generated, encrypted rclone config | Never exposed to UI or users |
| `vfs/<driveId>/` | rclone writable-mount state and pending writes | Included |
| `bisync/<userId>/<policyId>/` | listings, lock/recovery state, filters and sentinel metadata | Included |
| `jobs/<jobId>.json` | durable job state and user-safe diagnostics | Included |

The daemon passes per-operation temporary configuration and secret files via a
private runtime directory and removes them after the child exits. Credentials
are never supplied in argv, environment variables visible to unrelated
processes, logs, or the WebView. Restic receives a private password file;
rclone config encryption is an additional at-rest protection, not the service
authorization boundary.

## Interface and authority

`org.appmage.Root1` Storage methods derive the caller UID from the system bus.
Every object is scoped by that kernel-backed identity; a caller never supplies
a UID or filesystem path. Every v1 mutating storage operation is
administrator-only and traverses the existing elevation-token → session-agent
→ polkit chain with the new `org.appmage.storage.manage` action. A
non-administrator receives no session-agent grant and cannot reach a mutating
Root1 Storage method.

The initial typed API is intentionally small:

| Method family | Root1 Storage operations |
|---|---|
| Accounts | `BeginAccountAuthorization`, `CompleteAccountAuthorization`, `ValidateAccount`, `ListAccounts`, `ReauthorizeAccount`, `RevokeAccount` |
| Drives | `CreateDrive`, `StartDrive`, `StopDrive`, `ListDrives`, `RemoveDrive` |
| Backups | `CreateBackupPolicy`, `RunBackup`, `ListBackupSnapshots`, `RestoreBackup`, `VerifyBackup` |
| General Sync | `CreateSyncPolicy`, `RunSync`, `GetSyncConflicts`, `ResolveSyncConflict` |
| User Home Sync | `EnableHomeSync`, `UpdateHomeSync`, `DisableHomeSync`, `GetHomeSyncStatus` |
| Jobs | `GetJob`, `CancelJob`, `ListJobs` |

Every create/update call accepts a schema-validated typed object with opaque
IDs, allowlisted provider kinds, canonical relative remote paths, and
predefined local roots. No API takes an rclone remote string, shell command,
arbitrary local path, or arbitrary Restic option.

## Control flow

```text
Settings / Files / Backup UI
        │ StorageRpc (authenticated desktop session)
        ▼
user-session-server@UID (Bun)
        │ typed request; never a credential or argv
        ▼
appmage-session-agent (UID, SO_PEERCRED + cgroup checked)
        │ D-Bus call; Root1 derives UID from the sender
        ▼
appmage-dbus-server : appmage-storage-server (root, boot-started)
   ├── account + policy + job state in /var/lib/appmage/storage
   ├── provider token / Restic secret in root-only storage
   ├── rclone mount for Cloud Drives
   ├── Restic backup / restore / verify
   └── rclone bisync for General Sync and User Home Sync
        │ durable job status (safe, credential-free)
        └──────────────────────────────────────────────► UI
```

`StorageRpc` obtains the authenticated desktop identity from
`OSIdentityService`, not the browser payload. Before any mutation it requires
an `OSElevationService` token scoped to `storage.manage`; elevation is refused
unless the identity has the `os:admin` role (or equivalent administrator-group
membership). It then sends a structured storage request to the existing
per-user session agent. The agent accepts it only from that UID's
`user-session-server@UID.service`, validates the operation and schema, and
requires its short-lived administrator grant before calling Root1. Root1
derives the UID again from the D-Bus sender and calls polkit for
`org.appmage.storage.manage`. Root1's polkit rule recognizes only the
verified session-agent caller, so a direct D-Bus client does not gain the
grant. This preserves the kernel-backed identity boundary even though the UI
itself is web-native. No caller—admin included—receives a raw-command
capability.

### Account authorization

1. An elevated administrator UI calls `BeginAccountAuthorization(providerKind)`.
2. Root1 validates the provider kind, creates a short-lived PKCE verifier and
   state token in its private runtime state, and returns only a one-time
   authorization URL and operation ID.
3. The UI opens that URL. The provider redirects to Root1's local,
   single-use loopback callback; Root1 verifies state, exchanges the code,
   and stores the resulting secret without returning it to Bun or the UI.
4. The UI receives an opaque `JobChanged(jobId)` signal and re-fetches the
   record through the owner-filtering `JobGet` method. Root1
   validates a harmless provider operation before marking the `accountId`
   usable. Only then can that opaque ID be attached to a drive, backup policy,
   or Sync policy.

Typed non-OAuth credentials follow the same path but are delivered once in a
structured request over the authenticated local session, used by Root1 to
validate the account, and never persisted by Bun.

### Work execution

When a policy is due or explicitly run, Root1 atomically records a durable
job, resolves fixed storage roots from policy (never a caller-provided path),
and starts rclone or Restic with a root-only temporary config/password file
and an allowlisted argv. The child never receives a secret in argv. Root1
updates credential-free job state. Its single inotify ledger watcher emits
only the opaque job ID on D-Bus; the session adapter performs an owner-checked
fetch and maps the result to socket progress events. Finite Sync jobs carry
`channel: sync` for the Cloud Sync applet, while backups and other finite
operations carry `channel: tasks` for the universal Task Runner. UI code does
not infer routing from titles or job-kind substrings.

Cloud Drive mounts are root-supervised rclone processes with a policy-defined
mount path such as `~/Cloud/Company Drive` and mapped owner UID/GID. Root1
keeps the provider config and VFS state private under
`/var/lib/appmage/storage`, while the user sees an ordinary folder. Backup
and both Sync features use the same account and job machinery, so their scheduling,
cancel/recovery, audit history, credential rotation, and offline status are
implemented once.

rclone answers a sync with "yes" while a written file is only in its cache, and does not sync that cache either. The cache
survives a restart of the mount or the computer and the upload goes on, but not a power cut soon after the write. So a
move to a Cloud Drive gives up its source only when the service lists the copy with the right number and size of files:
`StorageDriveUploads(driveId, items)` asks the caller's own mount through rclone's control socket, which stays in
`/run/appmage/storage` (root only) because it can do anything rclone can. The method takes item names inside the drive and
nothing else. It answers one question at a time for each drive and user and ends each after 75 seconds; what it did not
reach is answered as waiting. (Addition, not part of the original design.)

A Cloud Drive with files that are not uploaded yet is not removed, and no user of it loses access, because those files
exist only in its cache. Root1 counts them from rclone's marks on disk, so also for a drive that is turned off, and
refuses with `UploadsWaiting`. `StorageDriveRemoveAnyway` removes it all the same; only the person can choose that, in
Settings, never the Assistant. Root1 takes it only from the person's session agent. The cache of a removed drive is erased. An Online Account with such a drive cannot be removed, also not by force. The question
before an account of this computer is deleted says how many files would be lost.

## Lifecycle ownership and configuration changes

Root1 is a Python D-Bus server, not merely a forwarding proxy. Today it
implements typed validation and privileged operations itself, and delegates
only specialized work to constrained helpers (for example, the subsystem
helper) or to systemd. The storage module follows the same model: Root1 owns
the canonical desired configuration, credentials, validation, job records,
and reconciliation decisions. It does **not** keep child-process supervision
in an ad-hoc Python loop.

Systemd owns every executable lifecycle:

| Workload | Systemd owner | Root1 responsibility |
|---|---|---|
| Cloud Drive | one persistent `appmage-storage-drive@<driveId>.service` rclone-mount unit | render validated runtime inputs, start/stop/restart the unit, report health |
| Backup | one `appmage-storage-backup@<policyId>.service` one-shot worker, triggered by its timer | select due policy, create durable job/revision, enforce retention and record outcome |
| General Sync | one `appmage-storage-sync@<policyId>.service` one-shot worker, triggered by events/debounce/reconciliation | coalesce requests, enforce one active run, pass safe bisync policy and record conflicts |
| User Home Sync | managed General Sync policies plus homed D-Bus lifecycle | create classified sources, gate content work on the active home and never hold it open for sync |

The units are static, image-owned templates; only Root1 creates their
root-only runtime inputs. Unit instances receive an opaque ID, never a remote
URL, local path, credential, or unreviewed command line. Systemd restarts a
failed mount and tracks worker exit status. Root1 restarts safely after a
crash without orphaning mounts or jobs; it reads durable state and reconciles
the desired generation against the running systemd units.

Each configuration object has a monotonically increasing revision. A change
is an atomic Root1 transaction: validate the new object and account, write the
new revision and runtime input, then reconcile only dependents of that object.

- Changing account credentials pauses dependent new work, validates the
  replacement, then restarts dependent drive units and enables later jobs.
- Changing a Cloud Drive's remote, policy, or mount path gracefully stops its
  unit, preserves its VFS/pending-write state unless an administrator
  explicitly removes the drive, writes the new generation, then starts it.
- Changing backup/sync scope, cadence, or retention updates the applicable
  timer. A running job keeps the revision it started with; Root1 never swaps
  inputs underneath it. The next run uses the new revision. A destructive
  change requires a graceful cancel/review rather than a forced kill.
- Removing an account is refused while a drive, backup, or sync policy still
  references it. Removing a policy first disables its timer, asks the worker
  to stop cleanly, and records the final state before deleting secret material
  after explicit confirmation.

No storage workload runs in the boot-critical path. After local storage,
dynamic capabilities and network availability, Root1 reconciles desired
units; timers run due backup and sync work only after the configured
settle/power conditions. If Root1 is
temporarily unavailable, systemd keeps an already-mounted drive alive and
finishes an already-started worker; reconciliation resumes when Root1 returns.

## Scheduling and safety

The daemon queues durable jobs and only begins network work after the user
session is ready. It is not on the boot-critical path. General Sync uses
event coalescing plus adaptive remote feeds or polling and periodic
reconciliation. User Home Sync adds homed lifecycle gates. Backup uses
policy cadence with network/storage availability and optional AC-power gating.
All process cancellation is graceful first (SIGINT for rclone bisync), never
an unbounded kill that corrupts recovery state.

Before the first normal Sync run, the daemon performs the required
initial reconciliation as a reviewed dry run and creates matching access
sentinels. Subsequent runs use rclone's access check and deletion guard. It
uses `--resilient`, `--recover`, a bounded `--max-lock`, and conflict handling
that preserves the losing copy. It never applies automatic `--resync` after a
failure without a reviewed plan.

## Acceptance sequence

1. A user authorizes a supported provider and the daemon validates a
   provider operation without exposing a credential.
2. The same account creates an offline-capable Cloud Drive; a pending write
   survives a `/var/cache` flush and a reboot.
3. The same account initializes a Restic repository, backs up selected state,
   verifies it, and restores a selected file.
4. The same account performs General Sync with an access-sentinel failure,
   interruption recovery, and a two-sided edit; neither version is silently
   lost.
5. User Home Sync defers content while its home is inactive and
   resumes without holding logout or losing remote changes.
6. Direct D-Bus calls across users, raw-command inputs, and unprivileged
   organization-policy mutations are denied.

## Detailed specifications

- [[runtime-capability-and-operational-state-api]]
- [[storage-accounts-and-provider-health]]
- [[cloud-drives-and-on-demand-files]]
- [[general-path-sync]]
- [[user-home-sync]]
- [[backup-restore-and-snapshot-browsing]]
- [[storage-jobs-scheduling-and-resource-governance]]
- [[universal-background-tasks-and-interaction-requests]]
- [[disk-inventory-and-management]]
- [[endpoint-security-and-quarantine]]
- [[firewall-and-supernet-routing-policy]]
- [[structured-logging-standard]]

## Sources

The rclone bisync safety profile follows the upstream
[bisync documentation](https://rclone.org/bisync/): access checks, deletion
limits, resilient recovery, bounded locks, and non-destructive conflicts.
Credential handling follows rclone's
[configuration encryption guidance](https://rclone.org/docs/) and Restic's
[password-file guidance](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html).
