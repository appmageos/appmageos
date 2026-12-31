---

title: AppMageOS Delta Update, DownloadManager and Update UX Architecture
description: End-to-end production architecture for AppMageOS delta OS updates, reusable system downloads, A/B staging, signed manifests, rollback, task integration and update UX.
guide: architecture
version: 0.2.0
last_updated: 2026-12-29
maturity: planned
document_stage: implementation-spec
---

# AppMageOS Delta Update, DownloadManager and Update UX Architecture

## 1. Objective

Implement the AppMageOS 0.2 release update pipeline as a production-quality delta update system without changing the already-frozen AppMageOS boot and root architecture.

The implementation must also establish a reusable system-wide download infrastructure that can later be used by:

* AppCenter application downloads and updates
* Machines VM/container image downloads
* AppMageOS installation images
* AI model downloads
* large application assets
* offline packages
* future torrent/peer-assisted distribution
* other OS-managed long-running transfers

The OS updater is one privileged consumer of this infrastructure.

The generic DownloadManager must **not** become responsible for understanding A/B slots, dm-verity, UKIs, GPT identities, boot counting or rollback.

Those remain responsibilities of the AppMageOS UpdateEngine.

---

# 2. Frozen architectural decisions

Do not redesign the following unless actual implementation proves them incompatible.

## Root layout

Release AppMageOS uses:

```text
Root slot A: immutable EROFS
Root slot B: immutable EROFS

paired with

Verity slot A
Verity slot B

plus

persistent /var
ESP containing signed UKIs
```

The inactive root slot is overwritten while the currently running root remains untouched.

## Release slot identity

A release UKI contains:

```text
roothash=<128-bit data half><128-bit verity half>
```

The two halves deterministically form the PARTUUIDs of:

```text
root partition
verity partition
```

This remains the **sole release root selector**.

Do not introduce ChromeOS-style GPT priority/tries slot selection.

Do not introduce a separate A/B boot state machine.

## Boot and rollback

Keep:

```text
systemd-boot
+
UKI boot counting
+
systemd-bless-boot
+
boot-complete.target
```

The new UKI uses boot-count naming such as:

```text
AppMageOS_0.2.1+3-0.efi
```

The boot becomes successful only when AppMageOS reaches the existing genuine desktop-ready `boot-complete.target`.
`appmage-os-update-postboot.service` therefore has both `Requires=` and `After=` on it: with `After=` alone it also
runs when the target failed, and records a version without a login screen as good.

systemd starts that target only for an entry that still counts its tries. The previous release has long lost its
counter, so `appmage-os-update-postboot.service` never runs after a way back. `appmage-os-update-went-back.service`
covers exactly those starts and records `REVERTED`. Without it Settings went on showing the new version as being tried
(so in 0.3.0).

Presets apply at the first start of a computer and not after an update. A unit that a release adds is therefore
enabled by a link in the image (`/usr/lib/systemd/system/<target>.wants/`), as this one is, never by a preset alone.
`scripts/check-new-units-enabled.py` (build and `just sync`) enforces it, and the `cycle` scenario of
`scripts/test-upgrade-e2e.sh` compares the units of an updated and a freshly installed computer.

If the new release exhausts its allowed boot attempts:

```text
new UKI stops winning boot selection
        ↓
previous UKI boots
        ↓
previous UKI's roothash selects previous root+verity
```

This rollback design remains unchanged.

## `/var`

`/var` remains persistent across A/B swaps.

For 0.2, schema changes affecting persistent state must remain backwards-compatible with the previous supported release.

No destructive migration framework is required for 0.2.

---

# 3. systemd-sysupdate decision

## Decision

Remove `systemd-sysupdate` as the owner of **AppMageOS release OS updates**.

Keep systemd components where they remain useful:

```text
systemd-boot
systemd-stub
systemd-bless-boot
systemd-veritysetup
systemd timers/services
systemd shutdown inhibitors
```

Do not attempt to force delta transport through `systemd-sysupdate`.

Current sysupdate sources do not provide a pluggable casync/desync chunk transport.

Its supported resource model is based on normal URL/local files, tar resources, directories and subvolumes.

Using:

```text
desync → temporary 5 GiB image → systemd-sysupdate
```

is explicitly rejected because it:

* requires large temporary storage in `/var`
* performs unnecessary extra disk writes
* loses much of the value of direct delta reconstruction
* creates two update orchestration layers
* complicates crash recovery
* still does not make sysupdate understand delta transport

Disable:

```text
systemd-sysupdate.timer
```

for AppMageOS release updates once the new updater becomes authoritative.

There must be exactly one component allowed to mutate AppMageOS release slots.

---

# 4. casync/desync decision

## Architecture

Use the **casync content-addressed update model**.

Use **desync as the current implementation engine**.

The architecture must not depend on desync-specific metadata beyond what is reasonably encapsulated by the transfer provider.

## Correct artifact format

The AppMageOS EROFS root partition is a blob image.

Therefore use:

```text
root.caibx
```

not:

```text
root.caidx
```

`.caibx` represents a chunked blob.

`.caidx` represents a chunked catar/directory archive and is not the right format for the EROFS partition image.

## Why desync

Required capabilities include:

```text
content-defined chunking
shared CAS store
seed reuse
remote HTTP/object stores
local cache
retry
parallel transfer
direct block-device extraction
parseable progress
update-size estimation
```

desync provides the required model while retaining compatibility with the casync data architecture.

Do not expose the choice of desync to normal AppMageOS UI.

It is an implementation detail.

---

# 5. High-level architecture

Implement the following separation:

```text
                      AppMageOS UI
                           │
              ┌────────────┴────────────┐
              │                         │
        Settings / Updates        Task Manager
              │                         │
              └────────────┬────────────┘
                           │
                  TaskRunnerService
                   common task model
                           │
             ┌─────────────┴─────────────┐
             │                           │
      DownloadManager              UpdateEngine
      transfer system              OS semantics
             │                           │
       Provider layer                    │
     ┌───────┼────────┐             ┌────┼────────────┐
     │       │        │             │    │            │
   HTTP   desync   torrent        A/B  verity       UKI
                   future         GPT  verification  boot
```

Important:

**Do not interpret this diagram as requiring all bytes to pass through one daemon.**

Centralize:

```text
job lifecycle
transfer policy
provider abstraction
progress
retry
network policy
caching
task reporting
pause/cancel capability
metrics
```

Actual transfer workers should run with the minimum privilege required.

A normal HTTP application download must not run as root simply because OS updates also use the download architecture.

---

# 6. DownloadManager

## Purpose

Create or evolve a reusable system-level `DownloadManagerService`.

Before creating a new service blindly, inspect the existing TaskRunnerService, Global Task Runner, download task implementation and system service conventions.

Reuse existing infrastructure where practical.

Do not duplicate capabilities unnecessarily.

## Responsibilities

DownloadManager owns:

```text
transfer job creation
provider selection
queueing
concurrency limits
retries/backoff
network-state handling
metered-network policy
bandwidth/speed tracking
ETA
progress
cache management
pause/resume where supported
cancel
persistent job state
failure classification
mirror/failover support
download integrity callbacks
task lifecycle reporting
```

DownloadManager does **not** own:

```text
GPT mutation
root-slot selection
verity validation policy
roothash interpretation
UKI installation
boot counting
rollback
OS version policy
```

## Transfer providers

Define providers through a stable interface.

Initial providers:

```text
http
desync-blob
```

Future providers:

```text
torrent
aria2-backed
OCI
S3/object-store
peer-assisted
other
```

Provider capabilities should be introspectable:

```text
supportsPause
supportsResume
supportsCancel
supportsEstimatedSize
supportsMirrors
supportsStreaming
supportsSeed
supportsCache
supportsIntegrity
```

Do not make the core assume every transfer looks like:

```text
URL → file
```

A transfer may instead be:

```text
remote chunk store
+
index
+
seed
+
managed sink
```

That is particularly important for OS updates.

---

# 7. DownloadManager security model

Never expose an unrestricted API such as:

```text
download(url, "/dev/nvme0n1p4")
```

to desktop applications.

Destination types must be constrained.

The destination classes (`DESTINATION_CLASSES` in `download_manager.py`):

```text
user-cache
system-cache
app-artifact
machine-image
ai-model-artifact
asset-artifact
internal-update-target
```

`internal-update-target` must only be callable by the privileged UpdateEngine path.

A caller over D-Bus gets a plain web transfer into a folder of its own account
(`<class>/u<uid>/<artifact>`): root writes there, only that account reads it, and the
job's `path` says where the file is. Every such transfer has a size limit (the size the
caller named, else its class's: 64 GiB for AI models and machine images, 16 GiB for the
others), an account has at most 32 running at once, and
a transfer stops before it takes the last free space of the cache. A finished file goes a
day after it was last read or written, an unfinished one after 30 days, also when
its transfer waits for the network, and never while its transfer runs; whoever wants a file for longer copies it.

Such a transfer reaches the internet and the portal this computer uses, never another address of
this computer or its network. Each host, also after a redirect, is looked up and checked by the
worker, and the connection goes to the address that was checked.

Ordinary applications must not be able to:

* write arbitrary `/dev/*`
* write arbitrary `/usr`
* overwrite the ESP
* select system partitions
* provide arbitrary commands to execute
* create privileged providers

Where possible, workers should execute under dedicated restricted identities.

The privileged updater remains the authority for opening or authorizing raw target devices.

Design APIs now so future AppMageOS RBAC can replace/augment current polkit authorization without redesigning the service.

---

# 8. TaskRunner integration

Existing TaskRunner infrastructure remains the common user-visible long-running-task model.

OS downloads are **device-scoped persistent tasks**.

They must survive:

```text
logout
desktop-shell restart
user-session restart
network loss
system reboot where recovery is possible
```

The desktop TaskRunner UI is not the authority holding the update alive.

The underlying system service is.

Example visible task:

```text
AppMageOS 0.2.1 Update
Downloading · 43%
1.8 MB/s · About 2 min remaining
```

Later:

```text
AppMageOS 0.2.1 Update
Preparing update…
```

Then:

```text
AppMageOS 0.2.1 Update
Ready to restart
```

Do not expose implementation details such as:

```text
/dev/nvme0n1p4
PARTUUID...
dm-verity tree...
caibx...
```

in normal Task Manager UI.

Those belong in diagnostics/logs.

---

# 9. UpdateEngine

Implement the AppMageOS release updater as a privileged UpdateEngine.

Prefer extending the existing privileged update authority behind:

```text
org.appmage.system.update
```

rather than adding an unrelated second privileged update daemon.

Refactor internally as necessary.

The existing external API should remain compatible where reasonable.

## UpdateEngine owns

```text
update discovery
channel/version policy
signed-manifest verification
active slot detection
inactive slot selection
slot safety checks
update transaction state
desync update request
verity payload handling
offline verification
GPT identity commit
UKI validation
UKI installation
boot-counter setup
restart activation
post-boot state
rollback detection
update history
```

---

# 10. Persistent update transaction

Store durable update state beneath a root-owned AppMage location such as:

```text
/var/lib/appmage/system-update/
```

Exact project conventions should be followed after repository inspection.

State writes must be atomic and crash-safe.

Conceptual transaction:

```json
{
  "transactionId": "...",
  "state": "transferring-root",
  "sourceVersion": "0.2.0",
  "targetVersion": "0.2.1",
  "releaseSequence": 21,
  "manifestHash": "...",
  "targetRootPartition": 4,
  "targetVerityPartition": 5,
  "expectedRootPartUuid": "...",
  "expectedVerityPartUuid": "...",
  "expectedRootHash": "...",
  "startedAt": "...",
  "updatedAt": "..."
}
```

Do not persist secrets.

Do not depend exclusively on volatile `/run`.

---

# 11. Internal update state machine

Implement explicit states rather than inferring state from miscellaneous files.

Recommended internal states:

```text
IDLE
CHECKING
AVAILABLE
WAITING_FOR_POLICY
PREPARING
TRANSFERRING_ROOT
TRANSFERRING_VERITY
VERIFYING
COMMITTING
READY_TO_RESTART
TRIAL_BOOT
SUCCESS
REVERTED
FAILED
CANCELLED
```

Some states may be collapsed internally if existing service architecture makes that cleaner, but externally observable behavior must remain equivalent.

State transitions must be idempotent wherever possible.

After daemon/system restart, state must be reconstructed safely.

---

# 12. Update discovery

Use a small signed channel document.

Conceptual structure:

```text
channels/
    stable.json
    stable.json.sig
```

Example contents:

```json
{
  "schemaVersion": 1,
  "channel": "stable",
  "releaseSequence": 21,
  "version": "0.2.1",
  "publishedAt": "...",
  "expiresAt": "...",
  "manifest": "releases/0.2.1/manifest.json",
  "manifestSha256": "..."
}
```

The channel document points to an immutable release manifest. Every signed document also names its
product, kind, profile, architecture and issue time; the full list and the checks are in
[Release Engineering](release-engineering.md) §7.4.1.

The release manifest is also signed.

Do not download a multi-gigabyte artifact merely to determine that an update exists.

---

# 13. Signed release manifest

Create one authoritative signed release manifest.

Example:

```json
{
  "schemaVersion": 1,

  "product": "AppMageOS",
  "profile": "release",
  "architecture": "x86_64",

  "channel": "stable",
  "version": "0.2.1",
  "releaseSequence": 21,

  "publishedAt": "...",

  "root": {
    "index": "root.caibx",
    "indexSha256": "...",
    "payloadSize": 5368709120,
    "expectedPartUuid": "..."
  },

  "chunkStore": {
    "stores": [
      "..."
    ]
  },

  "verity": {
    "artifact": "root.verity",
    "sha256": "...",
    "size": 12345678,
    "expectedPartUuid": "..."
  },

  "roothash": "...",

  "uki": {
    "artifact": "AppMageOS_0.2.1.efi",
    "sha256": "...",
    "bootAttempts": 3
  },

  "requirements": {
    "minimumSlotBytes": 6442450944,
    "minimumUpdaterVersion": 1,
    "varSchemaVersion": 3,
    "minimumCompatibleVarSchemaVersion": 2
  },

  "releaseNotes": {
    "summary": "...",
    "url": "..."
  }
}
```

Exact naming may follow existing project conventions.

The important properties are the semantics.

## Manifest trust

From 0.3 the channel pointer and every release manifest carry a detached
`<file>.sig`: ECDSA P-384 over SHA-384, DER. The machine accepts a file only
when the signature verifies, with the `openssl` CLI in the image, against one
of the public keys in the verity-protected trust directory:

```text
/usr/lib/appmage/update/trusted-keys/*.pem
```

Any one trusted key is enough, so a key rotation ships the new key beside the
old one. There is no PGP path and no trust anchor in writable `/etc`. Keys,
signing and rotation: [Release Engineering §7](./release-engineering.md#7-signing).
0.2 machines (PGP) cannot update to 0.3; they reinstall, keeping their files.

Trust chain:

```text
Secure Boot
   ↓
signed running UKI
   ↓
dm-verity protected AppMageOS root
   ↓
immutable AppMage Update public key
   ↓
signed channel + signed manifest
   ↓
hashes / roothash / caibx / verity / UKI
```

TLS remains required, but update authenticity must not depend solely on TLS.

---

# 14. Anti-replay/version policy

Persist the highest trusted `releaseSequence` observed.

Reject accidental downgrade/replay during normal update discovery.

Manual recovery/downgrade, if added later, must be a distinct privileged operation.

A rollback caused by failed boot must remain valid even though the currently running OS may have a lower version than the last attempted update.

Therefore distinguish:

```text
highestTrustedRelease
currentlyBootedRelease
lastSuccessfulRelease
lastAttemptedRelease
```

Do not turn anti-replay protection into something that prevents legitimate boot rollback.

---

# 15. Build pipeline

Modify update artifact packaging.

Current full root `.xz` remains optional only if needed as a fallback/debug artifact.

The delta path should operate on the exact release root blob used for the installed partition.

Conceptually:

```text
mkosi
  ↓
EROFS root partition payload
  ↓
desync make
  ↓
root.caibx
+
shared chunk store
```

Verity and UKI remain separate release artifacts.

Use deterministic/reproducible build inputs as much as practical.

Content-defined chunking works best when unnecessary image instability is avoided.

CI must report delta effectiveness between adjacent builds.

For example:

```text
Full root payload:       5.0 GiB
Unique remote chunks:  186 MiB
Delta ratio:              3.6%
```

Do not establish an arbitrary pass/fail delta percentage for the first implementation.

First collect measurements.

If a tiny source change produces near-full-image delta transfer, investigate EROFS build reproducibility, ordering and metadata instability before accepting the system as finished.

---

# 16. Update-size estimation

Generate the chunk metadata required to estimate client download size.

desync supports comparing the target index against the client's seed/cache and reporting the amount of data that is actually missing.

The UI should therefore prefer:

```text
Download required: 184 MB
```

instead of displaying:

```text
System image size: 5.0 GB
```

when the real network transfer is substantially smaller.

This estimate may be shown after the client has examined its current root/index/cache.

It does not need to block update discovery.

---

# 17. Server layout

Recommended logical layout:

```text
updates/
├── channels/
│   ├── stable.json
│   └── stable.json.sig
│
├── releases/
│   └── 0.2.1/
│       ├── manifest.json
│       ├── manifest.json.sig
│       ├── root.caibx
│       ├── root.chunks.json
│       ├── root.verity
│       └── AppMageOS_0.2.1.efi
│
└── store/
    └── v1/
        └── <content-addressed .cacnk objects>
```

The shared chunk store is intentionally reused between releases.

Do not duplicate a complete chunk store per release.

---

# 18. Publishing order

Publication must be transaction-like.

Publish in this order:

```text
1. new chunks
2. root.caibx
3. verity
4. UKI
5. immutable release manifest + signature
6. stable channel pointer + signature LAST
```

The channel pointer is the commit point.

A client must never discover a release whose dependencies have not finished publishing.

---

# 19. Chunk-store garbage collection

Never use indiscriminate:

```text
rclone sync --delete
```

against the CAS store.

Old retained indexes may reference chunks that do not occur in the newest release.

Garbage collection must compute the live chunk set from every retained `.caibx`.

Retain at minimum the releases necessary for:

```text
current
previous
supported rollback/recovery
currently published channels
```

Only then prune unreferenced chunks.

Implement GC separately from publishing.

A failed release publish must never accidentally delete chunks required by previous releases.

---

# 20. Production download topology

Separate control plane and bulk data plane conceptually.

## Control plane

OSPortal handles:

```text
update checks
channel discovery
release metadata
telemetry
authorization if required later
start/completion/error reporting
```

## Data plane

Large/chunked artifacts should eventually be served efficiently by:

```text
object storage
CDN
mirrors
```

Avoid requiring an expensive application-server hop for every tiny CAS chunk.

For local 0.2 testing, retain the existing local artifact server.

Development endpoint configuration must come from AppMageOS endpoint configuration.

Do not hardcode:

```text
os.appmage.online
```

inside release transfer logic.

The same updater must work against:

```text
local dev artifact server
production OSPortal/object store
future staging environment
```

without rebuilding the updater code.

---

# 21. Target-slot preparation

Before any root data is written:

1. Identify the currently running root through the booted UKI/roothash.

2. Identify the opposite physical root+verity pair.

3. Verify the target is not the currently running pair.

4. Verify root slot capacity.

5. Verify verity slot capacity.

6. Verify sufficient ESP space for the new UKI.

7. Verify `/var` cache headroom.

8. Acquire an exclusive update lock.

9. Persist the transaction before destructive target-slot work.

10. Ensure no stale UKI is capable of booting the physical slot that is about to be overwritten.

This last point becomes critical after the system has completed more than one A/B upgrade.

Example:

```text
A = 0.2.0
B = 0.2.1 currently running

upgrade → 0.2.2
```

A is about to be overwritten.

Any historical UKI whose roothash still refers to old A must not remain a viable boot candidate after A starts being overwritten.

The currently running B UKI must remain untouched.

How the engine decides (`_prune_stale_ukis_for`), before the first byte of the slot changes:

- A file is ours only when its name is `appmageos-….efi` or `appmageos_….efi` (with or without a boot counter)
  **and** the os-release inside it says `ID=appmageos`. Every other file in `EFI/Linux` stays as it is.
- The `roothash=` in the image's own command line says which root partition it starts.
- The running image stays. The image that starts the target slot is removed, and so is one of ours that starts no
  root partition of this computer any more: that is the space for the new image. One that starts another intact
  slot (the flashed slot of a portable USB drive) stays.
- The removal is written out to the disk before the transfer starts. When the target slot's image can't be removed,
  the update ends there and the slot is not touched.

---

# 22. Root transfer

Use direct block-device reconstruction.

Conceptually:

```text
desync extract
    --in-place
    <stores>
    <cache>
    <seed=current-root>
    root.caibx
    <inactive-root-device>
```

Do not first construct a 5 GiB temporary root image under `/var`.

The currently running root acts as the primary seed.

A bounded local chunk cache may also be used.

The inactive target remains non-bootable during reconstruction.

A failed/interrupted transfer must leave the currently running root completely unaffected.

---

# 23. Pause, cancel and interrupted transfers

Provider capabilities must be represented honestly.

For ordinary HTTP transfers, pause/resume may be native.

For desync OS reconstruction, do not fake reliable pause semantics.

If clean pause/resume is not dependable, implement:

```text
Cancel transfer safely
Keep reusable verified cache
Leave inactive target invalid
Resume = restart reconstruction using active seed + cache
```

This is acceptable because the active slot remains unchanged.

An interrupted update must never make the target bootable.

---

# 24. Network loss

When connectivity disappears:

```text
Downloading
   ↓
Waiting for network
```

TaskRunner should show:

```text
Waiting for connection
```

not:

```text
Update failed
```

Resume automatically when policy allows.

Auto-download must respect the metered-network preference.

Manual download should be allowed on a metered connection after appropriate user choice.

---

# 25. Verity artifact

The verity tree is comparatively small.

It does not require delta transport for 0.2.

Download it using the normal authenticated/integrity-controlled transfer provider.

Write it directly to the inactive verity partition.

Verify its expected digest from the signed release manifest.

---

# 26. Verification before commit

No new release becomes bootable before all verification succeeds.

Perform at minimum:

```text
root.caibx integrity
chunk integrity
root reconstruction completion
verity artifact digest
dm-verity verification against manifest roothash
UKI SHA-256
UKI Secure Boot signature validity where practical
UKI embedded roothash
manifest expected PARTUUID derivation
slot sizes
architecture/profile compatibility
```

The UKI's embedded `roothash=` must exactly match the manifest's expected roothash.

The expected root and verity PARTUUID values derived from that roothash must exactly match the identities being committed.

If any check fails:

```text
mark transaction FAILED
leave target non-bootable
keep current UKI/root untouched
```

---

# 27. Two-phase update commit

Treat update installation as two phases.

## Phase 1 — stage

```text
download metadata
download/reconstruct root
write verity
download UKI
verify everything
```

Nothing in this phase may make the new release bootable.

## Phase 2 — commit

Only after verification:

```text
assign final root PARTUUID
assign final verity PARTUUID
assign final slot labels
flush GPT changes
install final UKI LAST
flush ESP
mark READY_TO_RESTART
```

Conceptually:

```text
STAGE
  ↓
VERIFY
  ↓
COMMIT GPT IDENTITIES
  ↓
INSTALL UKI LAST
  ↓
BOOTABLE
```

If power is lost before the UKI commit point, the currently running system remains bootable.

If power is lost after the final UKI becomes visible, the corresponding root+verity pair must already be complete and valid.

---

# 28. Shutdown/reboot safety during update

Do not block system shutdown for the duration of a download.

If shutdown occurs while:

```text
downloading
preparing
writing inactive root
```

allow shutdown.

Persist enough state to recover or restart safely on next boot.

Use a systemd shutdown inhibitor only around the small final metadata commit section where GPT/ESP consistency is being finalized.

That inhibitor should normally last seconds, not minutes.

Never use a shutdown inhibitor around the entire network transfer.

---

# 29. UKI retention

Because there are only two physical release root+verity pairs, do not retain arbitrary numbers of normal historical release UKIs whose root images no longer exist.

Recommended:

```text
current UKI
previous/fallback UKI
optional independent recovery UKI
```

A third historical release UKI that references a root slot which has subsequently been overwritten is not a valid recovery image.

If `InstancesMax=3` currently exists purely for release UKIs, revisit it.

Three is reasonable only if one entry is a genuinely independent rescue/recovery image or otherwise still has valid backing root data.

---

# 30. Boot activation

Once an update is `READY_TO_RESTART`, the new UKI exists as a valid boot candidate.

Any normal reboot from that point should activate the update according to the existing systemd-boot ordering/boot-count mechanism.

The Settings action does not perform a second install.

It simply triggers restart.

UI terminology should reflect that:

```text
Ready to restart
```

not:

```text
Waiting to install
```

---

# 31. Successful boot

After booting the target release:

```text
target UKI
   ↓
target roothash
   ↓
target root+verity
   ↓
desktop genuinely ready
   ↓
boot-complete.target
   ↓
systemd-bless-boot
```

Once blessed:

```text
transaction = SUCCESS
lastSuccessfulVersion = target
```

Update history is recorded.

The user receives no unnecessary success notification unless the update was manually initiated or UX testing shows one is useful.

Settings displays:

```text
AppMageOS is up to date
Version 0.2.1
```

---

# 32. Rollback detection

Persist enough transaction information in `/var` to detect:

```text
attempted target 0.2.1
but currently booted 0.2.0
after target was committed
```

and distinguish it from an intentional manual boot.

When the boot counter causes fallback:

```text
transaction = REVERTED
```

Do not automatically retry the same failed release indefinitely.

Notify the user:

```text
AppMageOS update was reverted

The system returned to version 0.2.0 because
version 0.2.1 did not complete startup successfully.

[View details] [Try again]
```

"Try again" is user initiated after a rollback.

Future releases newer than the failed one may still be offered normally.

---

# 33. Logs and diagnostics

Use AppMageOS/system logs.

Do not rely on `console.log`.

Each update transaction should have a transaction ID shared across:

```text
UpdateEngine logs
DownloadManager logs
TaskRunner task
notification
history
OSPortal telemetry
```

Diagnostics should expose:

```text
source version
target version
manifest ID/hash
phase
failure code
failure message
downloaded bytes
reused bytes
seeded bytes
cache bytes
timestamps
boot result
rollback reason where detectable
```

Never expose secrets.

---

# 34. `/var` compatibility

For 0.2 retain the frozen rule:

```text
persistent schema changes must be backwards-compatible
```

Add explicit schema metadata.

For example:

```text
varSchemaVersion
minimumCompatibleVarSchemaVersion
```

A new release must refuse to install if its persistent-state requirements would make rollback unsafe.

Do not depend on static linting alone.

The real protection is an E2E rollback test.

Required test:

```text
install N
↓
populate realistic persistent /var
↓
upgrade N → N+1
↓
boot N+1
↓
exercise services / mutate allowed additive state
↓
force rollback
↓
boot N again
↓
verify old release still works with modified /var
```

This must become part of the update release gate.

---

# 35. Update Settings UX

Create:

```text
Settings
  → System
      → Updates
```

Also expose the panel through OmniSearch/deep links.

Example deep link:

```text
appmage://settings/system/updates
```

Search terms should naturally include:

```text
update
updates
system update
software update
auto update
automatic update
check for updates
restart update
```

Do not require hard-coded query phrases in the launcher; register the panel through the existing Settings/deep-link search model.

---

# 36. Updates panel — top status area

Top section:

```text
AppMageOS Updates

Version 0.2.0

✓ AppMageOS is up to date

Last checked: Today, 10:42 PM

[ Check for updates ]
```

During manual checking:

```text
Checking for updates…
```

The button should become busy/disabled until the check completes.

If no update:

```text
✓ AppMageOS is up to date
```

If check fails:

```text
Couldn't check for updates
Check your connection and try again.

[ Try again ]
```

A failed check must not be treated as an update failure.

---

# 37. Update available UX

When an update exists:

```text
AppMageOS 0.2.1 is available

Security, performance and stability improvements.

Published: Sep 10, 2026
Download required: About 184 MB

[ What's new ]    [ Download update ]
```

Do not say "Install" before the update has actually been prepared.

Clicking **What's new** opens release notes.

Clicking **Download update** begins download and preparation.

---

# 38. Important UX terminology

These concepts must remain separate:

```text
Check
Download
Prepare
Restart/activate
Boot verification
Success
```

Most importantly:

**Checking for updates is not automatic updating.**

**Notifying that an update exists is not automatic updating.**

The UI must never imply otherwise.

---

# 39. Automatic update settings

Create separate controls.

Recommended defaults for the 0.2 technical-preview stage:

```text
Check for updates automatically         ON

Notify me when updates are available    ON

Download updates automatically          OFF

Restart automatically to finish updates OFF
```

The last one is not offered in 0.4 (section 43).

This means the default system:

```text
checks
+
notifies
```

but does **not** automatically change the OS.

That distinction is intentional.

Once the updater has proven stable in later releases, the default for automatic download may be reconsidered.

---

# 40. Automatic checks

Setting:

```text
Check for updates automatically
```

Description:

```text
Periodically checks whether a newer AppMageOS release is available.
This does not download or install updates.
```

Use a robust system-level timer.

Suggested default internal cadence:

```text
daily
+
randomized delay/jitter
```

Do not expose an unnecessary frequency selector in 0.2.

Manual **Check for updates** always remains available even when automatic checking is disabled.

---

# 41. Update notifications

Setting:

```text
Notify me when updates are available
```

Description:

```text
Shows a notification when a new AppMageOS version is available.
```

It must only affect notifications.

It must not control:

```text
checking
downloading
installation
```

---

# 42. Automatic downloads

Setting:

```text
Download updates automatically
```

Description:

```text
Downloads and prepares AppMageOS updates in the background.
A restart is still required before the new version becomes active.
```

When enabled, expose:

```text
Download over metered connections    OFF
```

The daily check (`appmage-os-update-check`) starts no automatic download on a metered network while this is off, and tries again
at the next check.

Manual download can override this policy with explicit user action.

---

# 43. Automatic restart / true automatic updates

> Not offered in 0.4: Settings has no such switch, and an update takes effect only when a person restarts.
> Sections 43 to 46 describe the design for a later release.

Setting:

```text
Restart automatically to finish updates
```

Default:

```text
OFF
```

Only expose/enable it when automatic downloading is enabled.

Description:

```text
Allows AppMageOS to restart automatically after an update
has been prepared.
```

When enabled, expose a maintenance window:

```text
Restart during:
[ 2:00 AM – 5:00 AM ]

Only restart while the device is idle    ON
```

Power requirements should prevent unsafe automatic restart on a laptop with critically low battery.

Manual restart remains available.

---

# 44. Manual update flow

Normal manual flow:

```text
background/manual check
        ↓
update available
        ↓
notification / Settings card
        ↓
user selects Download update
        ↓
DownloadManager + UpdateEngine
        ↓
Downloading
        ↓
Preparing
        ↓
Verifying
        ↓
Ready to restart
        ↓
user selects Restart now
        ↓
trial boot
        ↓
bless
        ↓
success
```

---

# 45. Automatic download flow

With automatic download enabled:

```text
automatic check
      ↓
update available
      ↓
policy allows download
      ↓
download + prepare in background
      ↓
ready to restart
```

If automatic restart is disabled:

```text
notification:
"AppMageOS update ready"
```

The update remains staged until the next reboot.

---

# 46. Full automatic update flow

With both:

```text
Download updates automatically = ON

Restart automatically to finish updates = ON
```

flow becomes:

```text
check
↓
download
↓
prepare
↓
verify
↓
wait for maintenance/idle/power policy
↓
notify user of scheduled restart
↓
restart
↓
trial boot
↓
bless
```

Before an automatic restart, show an appropriate warning.

Allow:

```text
Restart now
Postpone
Skip this restart
```

Do not repeatedly interrupt the user.

---

# 47. Task Manager UX

During transfer:

```text
AppMageOS 0.2.1 Update

Downloading
184 MB of 420 MB
44%
2.1 MB/s
About 2 minutes remaining
```

If desync reports substantial seed reuse, optionally show a secondary detail:

```text
Saved 3.8 GB using delta update
```

Do not make that required for 0.2.

During reconstruction/verification:

```text
Preparing update…
```

then:

```text
Verifying update…
```

Do not fabricate speed or ETA during phases where it is not meaningful.

---

# 48. Pause/cancel UX

Only expose controls supported safely by the provider/current phase.

During normal downloading:

```text
[ Pause ] [ Cancel ]
```

if supported.

During root verification or final commit:

```text
Preparing update…
```

Controls may be disabled.

During the tiny commit phase, the user must not be allowed to cancel halfway through GPT/UKI publication.

Cancellation prior to commit results in:

```text
Update cancelled
```

and leaves the active system unchanged.

---

# 49. Update-ready notification

When staging succeeds:

```text
AppMageOS 0.2.1 is ready

Restart to finish updating.

[ Restart now ] [ Later ]
```

This notification should be persistent but not obnoxiously repeated.

"Later" dismisses the immediate prompt.

Settings continues to show:

```text
Ready to restart
```

---

# 50. Update available notification

When only notification is enabled:

```text
AppMageOS 0.2.1 is available

[ View update ] [ Download ]
```

Receiving this notification must not imply automatic updates are enabled.

---

# 51. Failed update notification

If preparation fails after automatic retries are exhausted:

```text
Couldn't prepare AppMageOS 0.2.1

The update couldn't be downloaded. Check your connection, then try again.
Your current system was not changed.

[ Try again ] [ View details ]
```

The reason is the same translated sentence as in Settings > Updates, chosen by Root1's failure code
(`OsUpdateFailure.js`, one set of words for both; Root1's own text stays in the log). An update that can
never fit this computer offers no **Try again**.

It is shown at once: `OSUpdateService` listens to Root1's `SystemUpdateFailed` signal over the session
server's shared bus connection (`watchRoot1Signal`). Each failed attempt is told, also a second one that
fails the same way, and takes the place of the earlier notice. The 15-minute poll is only the safety net.

This wording is important because the inactive slot may have been partially overwritten, but the current active OS is still intact.

---

# 52. Rollback notification

After boot-count fallback:

```text
AppMageOS update was reverted

The system returned to AppMageOS 0.2.0 because
0.2.1 did not finish starting successfully.

[ View details ] [ Try again ]
```

Do not silently retry the same release automatically.

---

# 53. Settings state rendering

The Updates panel must represent at least:

```text
Up to date

Checking for updates…

Update available

Waiting for Wi-Fi

Downloading update · 43%

Preparing update…

Verifying update…

Ready to restart

Update failed

Update reverted
```

The backend exposes state.

The UI must not independently guess state from progress values.

---

# 54. Update history

Add a compact history section:

```text
Update history
```

Example:

```text
0.2.1
Installed successfully
Sep 12, 2026

0.2.0
Installed
Sep 4, 2026
```

Rollback:

```text
0.2.2
Reverted
Sep 18, 2026
```

Clicking an item may open diagnostics/details.

Keep the normal UI simple.

---

# 55. Network and power behavior

Automatic downloads should respect:

```text
network available
metered preference
storage pressure
system power state where relevant
```

Manual action should generally override non-safety policy.

An automatic restart should not occur during clearly unsafe power conditions.

Do not require AC power merely to download an update.

Writing the inactive slot is recoverable and does not jeopardize the active root.

---

# 56. Disk-pressure behavior

Before starting:

```text
validate target slot size
validate verity target size
validate ESP free space
validate cache headroom
```

DownloadManager cache must be bounded.

Active-job chunks must not be evicted underneath the running job.

Inactive cache content should use normal eviction policy.

Never consume essentially all free `/var` just to improve download caching.

The delta architecture is specifically intended to avoid requiring a full temporary root image.

---

# 57. DownloadManager future AppCenter integration

Design the API now so AppCenter can later submit:

```text
artifact
source(s)
expected digest
destination class
priority
network policy
task metadata
```

Example:

```text
AppCenter
   ↓
DownloadManager
   ↓
HTTP/torrent provider
   ↓
validated artifact
   ↓
AppCenter installer
```

AppCenter remains responsible for application/package semantics.

Exactly like:

```text
UpdateEngine
   ↓
DownloadManager/desync provider
   ↓
validated reconstructed data
   ↓
UpdateEngine
```

DownloadManager never becomes AppCenter or UpdateEngine.

---

# 58. Future torrent support

Do not implement torrent transport as part of the 0.2 delta-updater critical path.

However the provider abstraction must allow it.

Future implementation may use a mature engine such as aria2/libtorrent rather than implementing BitTorrent from scratch.

Torrent jobs should look like ordinary DownloadManager jobs to TaskRunner.

Example:

```text
AppMageOS installation image
Downloading · 61%
Sources: CDN + peers
```

Do not make torrent-specific concepts leak into callers that do not care about transport.

---

# 59. D-Bus/API direction

Preserve the current update API where possible:

```text
CheckForUpdate
UpdateStatus
ApplyPendingUpdate
```

Evolve it into something conceptually capable of:

```text
CheckForUpdates()
GetStatus()

StartUpdate()
PauseUpdate()
ResumeUpdate()
CancelUpdate()
RetryUpdate()

RestartToApply()

GetPreferences()
SetPreferences()

GetHistory()
```

Signals:

```text
StatusChanged
ProgressChanged
UpdateAvailable
UpdateReady
UpdateFailed
UpdateReverted
```

Do not blindly rename working external contracts solely to match this document.

Adapt the existing implementation cleanly.

---

# 60. Authorization

Status/check operations may be broadly readable.

Operations that modify device update policy or activate an OS update should follow existing admin/polkit conventions.

Conceptually distinguish:

```text
read update status
check for update
download system update
change automatic-update policy
cancel system update
restart/apply update
view detailed logs
```

Prepare these permissions to map cleanly onto future AppMageOS RBAC policies.

Do not implement the entire future RBAC framework as part of this task.

---

# 61. Development profile

The 0.2 release target is the **release profile**.

Do not block release delta updates on solving development-profile A/B.

Current development images may retain their existing root model.

Document this clearly.

Do not silently point development images at the production update endpoint.

## 61.1 Development-image update preview (implemented 2026-12-09)

A development image (`/usr/lib/appmage/development-mode`) never installs an
update: `StartUpdate` refuses unless the preview is on, `ApplyPendingUpdate`
always refuses, and the daily check unit keeps its
`ConditionPathExists=!…/development-mode`.

An administrator may turn on the **preview** (`devImagePreview` in the update
preferences, Settings › Updates › *Preview release updates*). With it on:

1. `CheckForUpdate` runs the real discovery against the configured portal
   (`resolve_portal_url()`): signed channel, signed manifest, manifest hash,
   anti-replay and requirement checks.
2. `StartUpdate` runs the real DownloadManager `desync-blob` transfer (index
   checked against the signed manifest, every chunk hash-checked) into a file
   under `/var/lib/appmage/system-update/preview/<txn>/root.img`, after a
   free-space check (twice the root image, plus verity and 2 GiB). There is no
   seed, so every chunk is downloaded, into a chunk cache beside the file
   (`preview/<txn>/chunks`). Both are on disk on purpose: `/var/cache` was a
   1.5 GB tmpfs on every install mode until 0.3 (still so in the live session,
   `appmage-portable-write-policy.sh`), far smaller than a root image, and the
   cache budget would trim it. The target path and the chunk cache are
   DownloadManager overrides only the privileged engine can set; a caller's
   own job `metadata` can never override the keys the worker trusts.
3. A transient unit (`appmage-os-update-preview-<txn>`, no device access)
   runs `appmage-os-update-finalize --preview`: the verity tree and UKI are
   downloaded and checked against the manifest digests, the UKI's root hash is
   matched, and `veritysetup verify` checks the reconstructed root against the
   signed root hash. The reconstruction and its chunks are then deleted.
4. The transaction stops at `READY_TO_RESTART` with `preview: true`
   ("ready to install, restart to apply", marked as a preview). No partition,
   GPT label, UKI, boot entry or anti-replay record is written, and nothing
   can apply it. Discarding it (cancel) or turning the preview off returns to
   `IDLE`.

---

# 62. Local E2E test environment

Before B2 production testing, implement the complete flow locally.

Use:

```text
dist/public/updates
+
local OSPortal backend
```

or the existing local artifact server.

The local path must emulate the final release layout closely enough that moving to B2/CDN does not require changing update semantics.

---

# 63. Mandatory E2E test

Implement a real update-cycle test.

At minimum:

```text
build N
↓
install N into golden A/B test disk
↓
boot N
↓
build N+1 with small controlled change
↓
publish N+1 to local update repository
↓
check for update
↓
validate delta-size estimate
↓
download/reconstruct inactive root
↓
verify
↓
commit UKI
↓
reboot
↓
verify N+1 boots
↓
reach boot-complete.target
↓
verify bless
```

Then separately:

```text
install N
↓
stage N+1
↓
make N+1 deliberately fail boot-complete
↓
allow boot counter to expire
↓
verify automatic fallback to N
↓
verify rollback notification/state
```

---

# 64. Crash/power-loss test matrix

Test interruption at:

```text
during channel download
during caibx download
during root reconstruction
during verity write
during verification
after first GPT identity change
after both GPT identity changes
before UKI final rename
after UKI final rename
during first target boot
```

At every point assert:

```text
either current version boots
or fully verified target version boots
```

Never a half-written target.

---

# 65. Security tests

Test:

```text
tampered channel document
tampered manifest
tampered caibx
missing chunk
corrupt chunk
tampered verity artifact
wrong roothash
wrong UKI hash
UKI with mismatched embedded roothash
wrong architecture
undersized root slot
undersized ESP
replayed older manifest
malicious arbitrary destination request
attempt to target active root partition
```

All must fail closed.

---

# 66. Performance acceptance

Record:

```text
full root image size
caibx size
number of chunks
unique bytes required
seed-reused bytes
cache-reused bytes
actual network bytes
root reconstruction duration
verification duration
total preparation time
```

The purpose is not only functional correctness.

We must prove that the delta implementation materially improves the current ~full-image update behavior.

---

# 67. Implementation phases

## Phase 0 — repository audit

Inspect and report:

```text
current UpdateService/root service implementation
TaskRunnerService
existing download task provider
system-ui-server update code
Settings architecture
notifications
polkit
endpoint configuration
build scripts
publish scripts
A/B repart files
boot-complete/bless units
```

Map this specification onto real classes/files before changing architecture.

## Phase 1 — DownloadManager foundation

Implement:

```text
persistent job model
provider interface
HTTP provider
task reporting
network/retry state
cache policy
system/user scope model
```

Reuse existing TaskRunner code.

## Phase 2 — desync build/publish pipeline

Implement:

```text
desync dependency
root.caibx generation
shared CAS chunk store
chunk details/size metadata
signed release manifest
signed channel pointer
local publish path
```

## Phase 3 — UpdateEngine staging

Implement:

```text
manifest verification
inactive-slot selection
preflight
direct root reconstruction
verity write
verification
persistent transaction
```

## Phase 4 — commit and rollback

Implement:

```text
GPT identity commit
UKI commit-last rule
boot counting
post-boot bless tracking
rollback detection
history
```

## Phase 5 — Settings UX

Implement:

```text
Updates panel
manual check
automatic-check preference
notifications preference
automatic-download preference
metered preference
automatic-restart preference
maintenance window
history
all runtime states
```

## Phase 6 — Task/notification integration

Implement:

```text
TaskRunner progress
system update task
ready notification
failure notification
rollback notification
actions/deep links
```

## Phase 7 — E2E gates

Do not call the feature complete until:

```text
normal upgrade passes
forced rollback passes
power-loss matrix passes
signature-corruption tests pass
delta effectiveness measured
/var forward/backward test passes
```

---

# 68. Explicit non-goals for 0.2

Do not expand this task into:

```text
full RBAC implementation
torrent implementation
P2P OS distribution
development-profile A/B redesign
RAUC migration
new package manager
full /var migration framework
recovery OS redesign
Windows boot-state manipulation
```

The architecture should make future work possible without requiring it now.

---

# 69. Final architecture decision

The resulting AppMageOS update system should be:

```text
                 OSPortal / local repository
                           │
            signed channel + manifest
                           │
                  DownloadManager
                    / TransferCore
                           │
                     desync provider
                           │
        active root seed ──┼── remote CAS chunks
                           │
                           ▼
                   inactive root slot
                           │
                    UpdateEngine
                           │
              verity + full validation
                           │
            commit PARTUUID identities
                           │
                 install UKI LAST
                           │
                     restart
                           │
                 systemd-boot
                           │
                 target release
                           │
              boot-complete.target
                           │
              systemd-bless-boot
                           │
                        DONE
```

And at the user level:

```text
Check
  ↓
Update available
  ↓
Download
  ↓
Prepare
  ↓
Ready to restart
  ↓
Restart
  ↓
Verified boot
  ↓
Up to date
```

Automatic checking, notifications, automatic downloading and automatic restarting are four different policies.

Never conflate them.

---

# 70. Primary invariant

The implementation must satisfy this invariant above everything else:

> At no point during an update may downloading, interruption, corruption, cancellation, loss of connectivity, process crash or power loss destroy the currently bootable AppMageOS release.

The active root+verity+UKI remains untouched until a completely reconstructed and independently verified replacement exists.

Only the final commit makes the replacement bootable.

That is the core AppMageOS update contract.

