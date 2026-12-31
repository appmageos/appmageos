---
title: Backup Restore and Snapshot Browsing
description: Restic-backed state backup, retention, verification, browsing and controlled restore.
guide: architecture
version: 0.2.0
last_updated: 2026-12-24
maturity: preview
---

# Backup Restore and Snapshot Browsing

## Scope and consistency

Backup consumes the canonical storage-layout classifications; callers cannot
submit arbitrary filesystem paths. Immutable OS content and reconstructable
caches are excluded. Homes require homed activation, policy state uses owner
export APIs, and VM/container/database sources require typed quiesce hooks.
No dynamic Btrfs snapshots are created in v1.

### What the default home backup covers (0.3)

Since 0.3 a person's app data and settings live in their home
([user-home-persistence.md](../design/subsystems/storage/user-home-persistence.md),
`appmage_user_dirs.py`), so the `user-home` source class now carries them. Before
0.3 they were in `/var/lib/appmage/users/<uid>/{config,data,state}`, which no
backup source class covered: Mail, Calendar, Contacts, Chat, Projects, Studio
and Experience work, the Assistant's conversations, settings, the settings
history ("Recent changes") and the keyring were never in any backup. A 0.2
backup therefore holds none of them, and restoring one onto 0.3 has nothing of
them to translate or lose.

Settings › Backup › *Back up my whole home* stores its exclusions in the plan
(`ignoreRules`). The list is `defaultHomeIgnoreRules` in the Settings app's
`StorageDataUi.js`. Plans made before 0.3 store two rules that are wrong in the
new layout: `.local/share/appmage/**` (empty in the home before, every app's
data after) and `**/*.db-wal` (committed SQLite changes not yet checkpointed).
The worker reads such a plan (recognized by the old list's
`.config/appmage/**/Cache/**` rule) through `effective_ignore_rules()` in
`appmage_storage_server/schemas.py`. That function drops those two rules and
adds the 0.3 ones. The stored plan is not rewritten, and custom rules are kept as
written. `tests/root1/test_storage_backup.py` checks the Settings list is the
upgraded list.

| In the home | Default backup |
| --- | --- |
| `~/.config/desktop-config/**` (settings, settings history, Assistant threads) | Included |
| `~/.config/appmage/keyring/` (`default.db`, sealed `default.key.cred`) | Included; see below |
| `~/.local/share/appmage/**` (Mail, Calendar, Contacts, Chat, Projects, Studio, Experience, sync state, Browser cookies and site storage) | Included |
| App SQLite databases | A consistent copy (see below); the live file and its `-wal`/`-shm`/`-journal` are left out |
| Other SQLite `*-wal` (databases outside the app folders) | Included |
| SQLite `*-shm` | Excluded (rebuilt on open) |
| `~/.cache/**` | Excluded |
| `~/.local/state/**` (session keys, machine agent token and account, migration marker, staging and journal) | Excluded: machine-bound, never restored elsewhere |
| Browser `WebKitCache`, `CacheStorage` | Excluded |
| `~/.local/share/appmage/whatsapp/**` (Signal-protocol session store) | Excluded: a restored old copy breaks the session; link again |
| Assistant turn trace rotations (`turn-trace.jsonl.*`), command vectors (`contract-vectors.*`) | Excluded (the current trace is kept) |

Never in a home backup, because they are outside the home: the Flatpak user
installation (`/var/lib/appmage/users/<uid>/data/flatpak`, software), Waydroid
data (its own `android-user-data` class), Box layers and homes (the `box-home`
class), the held migration copies (`/var/lib/appmage/home-data-migrated`) and the
status file (`/var/lib/appmage/home-data`). A home's cache stays
in `/var/cache/appmage/users/<uid>` and is not backed up.

**Consistent app databases.** Restic reads the live home; a homed directory or subvolume home
is read as a plain tree, with no file system snapshot. Before each run of a
whole-home source the worker starts `appmage_storage_server/db_export.py` as the
account, in a transient unit (`systemd-run --uid`, no network, no new
privileges). It finds every SQLite database under `~/.local/share/appmage`,
`~/.config/desktop-config` and `~/.config/appmage` that the plan's exclusions
would back up, and copies each with SQLite's online backup API into
`~/.local/share/appmage/.backup-export/<path>`. The copy is one read
transaction, so it is consistent however busy the app is. It stays inside the
home (on a protected install, inside the encrypted `var`), and it passes `quick_check`. The
run then excludes the live database and its `-wal`, `-shm` and `-journal`, and
backs up the copy. The copies are removed after the run, as the account. A
database that cannot be copied (too little space in the home: size plus 64 MiB,
or unreadable) is backed up live as before, and the count is logged. Restore
staging puts each copy back at its original path (`unfold_restored`) before the
security scan, so a staged restore looks like the home did. Snapshot browsing
shows the copies under `.backup-export`.
`tests/root1/test_backup_db_export.py` copies a WAL database while a writer
commits paired rows; each copy passes `integrity_check`, the pairs match, and
every row committed before the copy started is present.

**The keyring.** `default.key.cred` is sealed by `systemd-creds --user` to this
installation (its credential key, the TPM2 when present, the machine ID, the UID
and the user name). A restore onto the same installation and account opens it.
A restore onto another computer, or onto this computer after a reinstall, gets
Wallet's "can't be opened here" path (`KeyringService` `unavailableHere`). The
person can then start a new keyring, which keeps the old files beside it, or
open another keyring file. The secrets are not silently lost, but a backup
alone cannot recover them on new hardware. Where sealing is unavailable the
plaintext `default.key` stays beside the database and is in the backup with it,
protected only by the repository's encryption.

**Plans for another account's home.** From bindings version 2 (0.3), a plan's
`user-home` source for an account other than its owner is bound to that
account's UUID, like Box and Android sources. If the account is removed and its
UID is reused, the plan stops: it never runs or restores again. Its owner sees
it as `account-identity-changed` and can remove it. A plan for the owner's own
home is covered by the plan's `ownerUuid`. Account removal retires it with the
owner's other records. Plans written before version 2 are bound once by
`bind_legacy_home_sources(uid, uuid)` in `backup.py`, which the account
identity upgrade calls for each account next to `owner_identity.stamp_legacy`.
It binds that account's home in other owners' plans to the account's UUID, and
it is idempotent.

**Restore keeps file owners.** `appmage-job@.service` has `CAP_CHOWN`: restic
restores each file's owner into staging and, without it, a home restore failed
with `lchown: operation not permitted` on every file not owned by root (test VM,
2026-12-16; 137 errors for one test home).

**Qualified on a test VM (2026-12-16).** Two migrated test homes, one plain
directory and one per-home LUKS home of the since-removed model (`hdtest-dir`, `hdtest-luks`), with a writer committing
to a WAL database in each home throughout. The steps were the worker's own, run
in a transient unit with every `appmage-job@.service` sandbox setting, against
a local restic repository instead of S3. The `systemd-run --uid` copy step worked
from inside the sandbox: 6 databases copied per home in 2.6–8.4 s, the copies
owned by the account, none failed, and all removed after the run. Each snapshot
had 51 files, the copies under `.backup-export`, no live app database or
sidecar, and nothing matching an exclusion (test cache files were placed under
`WebKitCache`, `**/Cache`, `.cache`, `whatsapp` and `turn-trace`). Restore to
staging, after `unfold_restored`, matched the live home: 45 other files
byte-identical per home, every database passing `integrity_check` with the same
row counts as live, and the database under write load consistent (5,033 and
2,571 rows, no partial transaction). `restic check` found no errors. Not
covered: S3 transport and the D-Bus plan and job plumbing, which the unit tests
cover.

**End-to-end qualification (`just backup-qual`).** The product path, driven
as a person drives it, against a throwaway S3 endpoint on the instance:
Garage v2.1.0 behind an nginx TLS proxy, both pinned by digest, published on
`https://127.0.0.1:39000` only, with a throwaway CA trusted system-wide for the
run (`trust anchor`; removed by `s3-down`). Root gets no shortcut: Root1 refuses
root for anything that needs an administrator, and the scan only accepts the
session agent. So `scripts/test/backup-qual/e2e.py` signs the account in
(`just instance login`) and makes every change through that account's own
session (`os-cfg rpc call StorageRpc.* --uid <uid>`, which reaches Root1 through
its session agent). The steps:

1. Seed `~/bk03-qual` as the account.
2. Add and validate the storage account.
3. Create and initialize an own-home plan. Scope `folder` (the default) covers
   only `~/bk03-qual`; scope `home` covers the whole home with the default rules.
4. Run it, browse the snapshot, and stage a restore, comparing it with the seed.
5. Press Backup & Restore's own scan button through the UI controller.
   Settings asks for the administrator password, and
   `just instance auth-prompt --expect security.manage` answers that real dialog.
6. Put the files back in folder mode. The script checks the Restored folder's
   owner, mode and contents, that the originals are untouched, and that the
   staging is gone.

The release button is human-only, so the release goes through the same RPC the
button calls. Every step's outcome is recorded, and the run always ends by
removing the Restored folder, the seed, staging, the plan and the account. The
account must be an administrator with a stored login secret. That is the
machine owner's account on a test laptop, or a throwaway administrator account.

**Where a restore is staged (`restore_staging.py`).** A restore is staged, then
scanned, before anything is released. Every plan, home plans included, is
staged in `/var/lib/appmage/storage/restores/<job>` (root only, 0700), and a
detection is held in `/var/lib/appmage/storage/restores/.quarantine/<id>`. On a
protected install `/var` is encrypted as a whole
([Disk Encryption and Home Storage](disk-encryption-and-home-storage.md)), so
the staging is encrypted too and no home has to be signed in for a restore.
The in-home staging (`~/.local/state/appmage/restores`) existed
only for the per-home LUKS homes, which were removed. It is gone; a leftover
folder of that name from an earlier build is skipped by `db_export.py release`
and never restored.

**Putting restored files back (`BackupRestoreRelease`, 0.3).** A restore that
never reaches the person's files is not a restore. Once the scan is clean (or a
detection was allowed once), Backup & Restore offers **Put restored files back**
and **Replace originals**. Both are the person's own controls
(`StorageRpc.releaseBackupRestore` is `agent: false`, the buttons are
`data-human-only`), and both ask first.

- **Put restored files back** (the default) writes everything into a new
  `~/Restored <YYYY-MM-DD>` folder (`… (2)` and so on if one exists). Nothing
  in the home is overwritten.
- **Replace originals** puts each file back at its own path. A file it replaces
  (with an open database's `-wal`/`-shm`/`-journal`) is first moved into that
  same `Restored <date>` folder, so the replaced version is kept. App data
  (`~/.local/share/appmage`, `~/.config/appmage`, `~/.config/desktop-config`) is
  held open by the running apps, so in this mode it goes into the folder too.
  If nothing was replaced, no folder is left behind.
- The writer is `db_export.py release`, run as the account (`systemd-run
  --uid`, no network, no new privileges). It takes plain files and folders
  only: links, devices, absolute paths and `..` are skipped, and a path with a
  link or a non-folder on the way goes into the folder instead of through it.
  Nothing is ever written into a home as root.
- The staging is root-only, so root streams the account's part of it as a
  tar, opening each file with `O_NOFOLLOW`.
- Only `user-home` sources are put back, each into its own home. Other staged
  classes (system data) stay in staging; Box homes go through Machines as
  before. After the release, the home part of the staging is removed (all of
  it once nothing else is left). The restore job gets `releasedAt`,
  `releaseMode` and `releasedTo` (per account: folder, files written, replaced,
  kept aside, skipped). `securityState` stays `clean`, which Box recovery reads.
- Root1 refuses a release before a clean scan, a second release of the same
  restore, and (for an in-home staging) a home that is not signed in.

**Recovery key and Attach (backup side; the recovery screen belongs to disk encryption).**
Each plan's repository password is random and sealed to this installation, so
it cannot be read on new hardware. Root1 `BackupAddRecoveryKey(id, {"recoveryPassphrase"})`
(at least 12 characters) seals the passphrase (`systemd-creds`, host key) as
`backup-policies/<id>.cred` and queues `storage.backup.recovery-key`. The job
unit mounts `backup-secrets` read-only, so the passphrase is kept beside the plan,
where the job can delete it. The job runs restic `key add` with the passphrase as
a second key, deletes the sealed passphrase whether or not that worked, and
records `recoveryKeyAddedAt` on the plan. On
another computer, `BackupCreate` with `attachRepositoryId` (the first plan's
`backupId`, shown as the plan's `repositoryId`) and `recoveryPassphrase` makes a
plan for that existing repository. Initialization only opens it and never
creates one, and the plan lists the repository's snapshots, which are tagged
with the repository id. The passphrase is never stored in a plan.

### Restore quarantine

Keep flagged restores under `/var/lib/appmage/storage/restores/.quarantine/<uuid>` with a root-only parent (0700). The worker creates this directory on demand inside its existing writable staging mount. The general security quarantine may be on another mount or Btrfs subvolume. A [rename](https://man7.org/linux/man-pages/man2/rename.2.html) between those locations can fail with `EXDEV`. Both holding and returning a restore now rename the whole directory on the same mount without duplicating its contents. The root-owned event identifies which quarantine owns the object. No caller supplies a path.

Settings actions on a held restore use its administrator interaction. A decision to keep it blocked leaves the data in place. A later release or deletion needs fresh administrator authorization. Allowing once returns the data to protected staging. It does not mark the scan clean or publish Box homes.

Before dispatching a scan, applying a decision or publishing a clean Box archive, the service verifies the restore owner and plan revision. Plans containing Box homes or Android data bind their accounts by UUID. Backup and restore use the same shared account locks and verify the bindings again under lock. An active account retirement or a replacement account with the same numeric ID cannot authorize the operation. No account locks are held while waiting for a user decision. A plan with a running restore scan or a quarantined restore cannot be removed until the scan finishes and the quarantine is resolved.

Local tests changed the account UUID with the same UID before scan dispatch and again before an administrator decision. The service denied both operations. A competing retirement lock also prevented deletion. The original identity could complete the pending decision after the lock was released. These checks concern operations on protected data. Historical jobs, decisions and security events are bound to the account UUID and retired with the account (see [Shared application storage](shared-application-storage.md)), so a later account with the same UID does not see them.

A local regression test used two filesystems, harmless data and a simulated detection. The earlier move failed with `EXDEV`. After the change the same directory inode survived quarantine and return. Denied decisions left the object blocked. Direct deletion and deletion after a keep-blocked decision both removed it and updated restore metadata. Set `APPMAGE_TEST_QUARANTINE_MOUNT` to a writable second filesystem to exercise that boundary in `tests/root1/test_security.py`.

A policy contains up to 32 classified sources, including multiple users and
multiple relative folders within each active homed home. User-relative sources
are resolved beneath the authoritative home root; traversal and symlink
components are rejected. An unavailable home blocks the run visibly instead
of producing a misleading partial backup.

Policies accept the same bounded relative `ignoreRules` contract as General
Sync. The worker materializes them as a private Restic exclusion file. Existing
policies without the field retain an empty exclusion list.

A usable account supplies a repository transport. Root1 owns repository
initialization, password material, policy revisions, scheduling, retention,
verification and restore. Restic receives a private password file and fixed
arguments through a one-shot systemd worker.

### Whose rights a backup has

A plan with only the owner's home and Boxes is read as that person, in the same kind of unit as a sync
([General Path Sync](general-path-sync.md)). A plan with system folders, Android data, the shared folder or
somebody else's home is read by root in a unit that sees only the folders of the plan; the log gives the
reason. Repositories, snapshot paths and restores are the same for both, and plans made before 0.3.1 continue
in their repository.

A file the person cannot read is left out. The backup still counts as made, and Settings says that some files
are missing. Work on the repository alone (list, check, retention, recovery key) and a restore into root's
own staging folder run in the job itself.

**An administrator for everything else.** The owner alone decides about a plan that holds only their own home and
Boxes. When a plan holds anything more (shared folder, system folders, another person's data), Root1 asks for an
administrator to make it, add its recovery passphrase, stage or put back a restore, apply its retention or delete
it. Root1 decides this from the plan itself, whatever the page asked (`own_data_only`).

## Restore and browsing

Snapshot browsing uses a root-supervised, read-only, snapshot-scoped Restic
mount with an idle expiry. It is presented through the Files/restore broker,
not permanently mounted. Restore writes to staging, verifies expected content,
runs applicable ingress security checks, validates destination ownership and
then commits. An active home or running workload is never overwritten without
its controlled restore/quiesce transaction.

Retention is a policy generation. Prune and verification are separate jobs;
backup success is not equivalent to repository health. Low battery, metered
network, storage pressure and unavailable sources defer work without losing
the due intent. Only a network *known* to be metered defers a backup: when nobody can
say (the usual answer today, because the system uses systemd-networkd and iwd, which report
no metering), the backup runs.

The administrator-facing policy editor shares the Storage & Data modal
contract: it is centered within the Settings app, bounded to the viewport,
scrolls only its body, and exposes multiple user/folder sources, classified
system sources, exclusions, schedule, retention, power and metering policy.
Finite initialize, backup, check, maintenance and staged-restore operations
flow through universal Tasks; an active snapshot-browse mount remains service
state rather than a permanently running UI task.

Schedules use a typed contract with `manual`, local-time `daily`, selected-day
`weekly`, and bounded hour/day/week `interval` modes. The scheduler persists
the next absolute deadline and arms only its nearest one-shot timer; it does
not poll. The UI offers simple defaults first and reveals weekdays, time, or
interval controls only when required.

Homed records provide the authoritative home directory, storage type and
active state. An inactive home may be referenced in configuration,
but it cannot be browsed or processed until that user activates it. Backup and
Sync fail closed on an inactive home and never substitute `/`, another user's
home, or a raw caller-provided path.

## Test boundaries

- Unit: layout classification, retention selection, source manifests,
  scheduling and restore destination rules.
- Integration: initialize, backup, forget/prune, check, browse and restore with
  a real Restic repository and systemd workers.
- Consistency: homed, VM, container and database quiesce success/failure; every
  prepare receives a matching resume even after worker failure.
- Security: repository/password secrecy, read-only browse mount, traversal,
  symlink rejection, cross-user restore denial, ignore-rule injection and
  malicious inbound restore quarantine.
- Disaster/fault: interrupted backup/prune/restore, corrupt pack/index,
  unavailable account and daemon restart produce recoverable durable jobs.
- Restore drill: a selected file and classified application state are restored
  and semantically verified, not merely listed.
- UI: modal bounds and focus, multi-user/folder serialization, every backend
  operation, cancellation/terminal transitions, and exclusion of browse mounts
  from the finite-task surface.
