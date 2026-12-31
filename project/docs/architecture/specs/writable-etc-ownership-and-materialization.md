---
title: Writable Etc Ownership and Materialization
description: Defines AppMageOS's writable /etc, immutable factory defaults, path ownership, upgrade convergence, and identical development and release behavior.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
---

# Writable Etc Ownership and Materialization

## Decision

AppMageOS uses a normal writable `/etc` in every boot mode. The canonical
vendor versions of configuration files live in the immutable OS image under
`/usr/share/factory/etc`. A small early-boot materializer makes vendor-owned
paths in `/etc` match the current image while preserving explicitly declared
machine-owned paths.

`systemd-sysext` is reserved for optional, read-only `/usr` and `/opt`
host payloads. It does not participate in `/etc`. Android and Wine use [Boxes](linux-boxes.md).

The runtime layout is:

| Path | Role | Installed/dev backing | Unconfigured live backing |
|---|---|---|---|
| `/usr` | Immutable vendor programs and factory configuration | Release EROFS; dev ext4 | EROFS |
| `/etc` | Normal writable Linux configuration | `/var/lib/appmage/etc` | `/var/lib/appmage/etc` on live tmpfs |
| `/var` | Machine state | Persistent Btrfs | Bounded tmpfs seeded by the existing live-mode mechanism |
| `/home` | User homes | Persistent storage managed by homed | Live-session storage |

The whole directory `/var/lib/appmage/etc` is bind-mounted at `/etc`. This is
not a file-level bind-mount design: programs may create, rename, replace, and
atomically update files inside `/etc` normally.

## Goals

- `hostnamectl`, `localectl`, `timedatectl`, PAM, polkit, greetd, and ordinary
  Linux software see a conventional writable `/etc`.
- A new OS image always supplies its current PAM, security policy, and other
  vendor configuration to existing installations.
- Machine identity and install-time choices survive reboot, upgrade, and
  rollback unless a documented rollback policy says otherwise.
- Development and release execute the same mount and materialization path.
- `just sync` deploys `/etc` changes immediately without rebuilding an image.
- Live mode resets `/etc` naturally because its selected `/var` is ephemeral.
- No overlayfs copy-up or three-way content merge is involved in `/etc`
  persistence.

## Non-goals

- AppMageOS does not promise that arbitrary root edits to vendor-owned policy
  survive reboot.
- AppMageOS does not provide a host package manager or support packages
  installing unmanaged persistent files into `/etc`.
- The materializer is not a security boundary against unrestricted root or a
  process with `CAP_SYS_ADMIN`. The immutable image provides recovery and
  convergence, not protection from a fully compromised kernel-level root.

## Standard factory location

Factory configuration MUST use `/usr/share/factory/etc`, the systemd-defined
repository for pristine vendor versions of files that may appear in `/etc`.
Do not introduce `/usr/etc` or an AppMage-specific parallel convention.

The image build MUST construct the complete target `/etc` using packages,
mkosi, and AppMage overlays, then copy the resulting pristine tree into
`/usr/share/factory/etc`. Build-only and machine-specific artifacts MUST be
excluded as described below.

## Ownership model

Every `/etc` path has exactly one owner.

### Vendor-owned paths

Any path present in the generated factory manifest is vendor-owned unless it
matches the machine-owned preserve manifest. Vendor-owned paths are replaced
atomically from the current image during materialization.

Examples include:

- AppMage PAM service definitions;
- greetd base policy;
- AppMage security and service configuration that cannot use a native
  `/usr/lib` or `/usr/share` vendor directory;
- package-supplied configuration included in the factory tree.

Where software already supports vendor and administrator search paths,
AppMageOS MUST use them instead of materializing an `/etc` copy. For example,
AppMage polkit rules belong in `/usr/share/polkit-1/rules.d`, systemd units in
`/usr/lib/systemd`, tmpfiles declarations in `/usr/lib/tmpfiles.d`, and
sysusers declarations in `/usr/lib/sysusers.d`.

### Machine-owned paths

Machine-owned paths are excluded from vendor replacement and remain normal
writable files in `/etc`. The preserve manifest MUST initially cover at least:

```text
hostname
locale.conf
vconsole.conf
localtime
machine-id
machine-info
adjtime
fstab
crypttab
subuid
subgid
passwd
passwd-
group
group-
shadow
shadow-
gshadow
gshadow-
ssh/ssh_host_*
cups/printers.conf
cups/classes.conf
cups/subscriptions.conf
cups/ppd/*
systemd/network/*
```

The implementation audit MUST identify other daemon-managed identity, key,
enrollment, network, printer, and hardware configuration. Such data must
either be preserved explicitly or, preferably, reconfigured to store its
canonical state under `/var` with only a compatibility representation in
`/etc`.

A daemon that modifies an `/etc` path during normal operation MUST have that
path classified explicitly as machine-owned or derived. The build MUST NOT
claim it as vendor-owned merely because its package installed an initial file
there. This rule applies especially to network configuration, VPN enrollment,
printer configuration, SSH identity, certificates and keys, hardware
calibration, and any future daemon-maintained configuration.

The preserve manifest is immutable and versioned under `/usr/lib/appmage`.
Patterns must be narrowly scoped; preserving a broad directory such as
`pam.d`, `polkit-1`, `systemd`, or all of `ssh` is prohibited.

### Managed account databases

`passwd`, `group`, `shadow`, and `gshadow` are preserved databases, never
factory-replaced as whole files. Vendor system accounts are reconciled
idempotently through `systemd-sysusers`; human accounts remain owned by
`systemd-homed`.

On first boot only, the factory versions of `passwd`, `group`, `shadow`, and
`gshadow` MUST seed the empty writable `/etc` before `systemd-sysusers` runs.
This preserves account entries contributed by Arch packages during image
construction. On every later boot and upgrade these four databases MUST NOT be
factory-replaced; `systemd-sysusers` is the additive reconciliation mechanism
for vendor system accounts.

The persistent decision to disable the known live account MUST be represented
by provisioning state under `/var/lib/appmage`, not by copying a historical
`/etc/shadow` into an extension. A boot-time account policy step enforces the
decision idempotently after account reconciliation.

### Derived vendor configuration

A file cannot be simultaneously machine-owned and vendor-owned. When a
machine choice affects a vendor-owned file, store the choice under
`/var/lib/appmage` and deterministically render or select the vendor-owned
file after factory materialization.

Greetd is derived configuration. Provisioning markers select the normal
greeter/desktop handoff, and `/var/lib/appmage/config/autologin.json` stores the
administrator's semantic autologin choice. The materializer renders the
current image's `greetd/config.toml` from those inputs, so a vendor policy fix
and an administrator choice never compete as two historical file copies.

## Generated manifests and removal ledger

The build MUST generate an immutable manifest containing the relative path,
object type, mode, owner, group, link target where applicable, and digest of
every factory object. Paths matching the preserve manifest are omitted.

The materializer stores the last successfully applied vendor manifest under:

```text
/var/lib/appmage/etc-state/applied-vendor-manifest.json
```

On each materialization:

1. Validate the new immutable manifest completely before changing `/etc`.
2. Remove paths present in the previous applied vendor manifest but absent
   from the new one, without crossing into preserved paths.
3. Replace each current vendor-owned file and symlink atomically from the
   factory tree and enforce its declared metadata.
4. Create vendor-owned directories without deleting unknown children.
5. Run deterministic renderers for derived vendor configuration.
6. Atomically record the new applied manifest only after all required work
   succeeds.

## What systemd does once per image

`ldconfig.service`, `systemd-sysusers.service` and `systemd-hwdb-update.service` run when `/etc/.updated` is missing or
older than `/usr` (`ConditionNeedsUpdate=/etc`). A live drive has a new `/etc` at every start, so they ran at every start,
and everything waited for `ldconfig`: 6 seconds on a fast disk, 12 on a slow one.

- **The image holds the results.** `mkosi.postinst` runs `systemd-sysusers` and `ldconfig` before the factory copy is
  made. `generate-etc-factory.py` stops the build when the linker's cache is empty or an account or group declared in
  `sysusers.d` is missing.
- **`appmage-etc-sync --seed` writes the mark** with the time of this image's `/usr`, only when it has just made the
  whole `/etc` (there was no `passwd`) and only as its last step.
- **After an update** `/etc` was there before, so its mark is older than the new `/usr` and systemd runs all of them once.
  This matters for accounts: `passwd` belongs to the machine and doesn't come from the new image. A computer updated from
  a release without this mark is the same case, because `systemd-update-done` wrote it there.
- **System extensions**: merging one gives `/usr` a new time, so what runs after the merge runs as before. A library in
  `/usr/lib` is found without the cache. An extension with libraries in a folder of its own would need `ldconfig` after
  each merge; none has one.
- `/var` gets no mark, so the journal catalog is still made at every live start.

This ledger handles files removed by an upgrade without a three-way content
merge. Unknown paths never claimed by a vendor manifest are left alone.

The overall materialization is not a globally atomic filesystem transaction.
Individual filesystem objects are replaced atomically; the full operation is
restartable and idempotent. The applied manifest advances only after the
complete target state has been materialized successfully. If power fails
between two object replacements, the next boot repeats materialization from
the unchanged prior ledger before authentication or network-facing services
are allowed to start.

## Mount and boot ordering

The writable `/etc` backing mount MUST be established by the initrd before
switching to the host root. Host PID 1 and all host generators and services
must see the final `/etc` from their first access; replacing `/etc` later in
host userspace is prohibited.

1. In the initrd, discover and mount/select the target `/sysroot/var` using the
   installed, development, portable, or live-mode policy. Live mode creates
   and seeds its bounded tmpfs before continuing.
2. Create `/sysroot/var/lib/appmage/etc` and
   `/sysroot/var/lib/appmage/etc-state` with
   root ownership and restrictive permissions appropriate to their contents.
3. On first boot only, seed it from `/sysroot/usr/share/factory/etc`, including
   the four account databases, while respecting every other machine-owned
   initialization rule.
4. Bind-mount `/sysroot/var/lib/appmage/etc` on `/sysroot/etc` and make the
   mount private.
5. Run required factory materialization that must precede host consumers, or
   leave an explicit incomplete transaction marker that host early boot must
   finish before the affected targets may start.
6. Switch root. Host systemd sees only the final writable `/etc`.
7. Run `systemd-sysusers`, derived-configuration rendering, and live-account
   policy in their specified order before authentication/network-facing
   services start.

The implementation MUST include all required storage, filesystem, manifest,
and materialization tooling in the initrd. Ordering must be demonstrated with
boot traces showing that machine ID, systemd generators, cryptsetup,
networking, user databases, PAM, polkit, and greetd never consume the hidden
image `/etc`.

The design MUST NOT depend on `/etc/fstab` to mount the storage needed to make
`/etc` available; AppMageOS's discoverable partition and early `/var` setup
must remain sufficient to avoid a circular dependency.

## Materializer security and failure behavior

`appmage-etc-sync` must be a narrow root-owned implementation, not an arbitrary
copy helper.

- Accept only relative paths declared by the immutable manifest.
- Reject empty paths, absolute paths, `.`/`..`, NULs, and escaping symlinks.
- Prevent traversal through attacker-controlled parent symlinks. Use safe
  descriptor-relative operations (`openat2`/equivalent) rather than trusting
  path-string checks alone.
- Stage regular files on the `/etc` backing filesystem, `fsync` content and
  required parent directories, then rename atomically.
- Recreate symlinks without following their targets.
- Preserve declared mode, ownership, ACLs, capabilities, and security labels
  required by the source object.
- In release/live/portable modes, refuse to operate unless the factory tree
  and manifest come from the expected read-only OS image. Development mode may
  use its writable ext4 factory tree only when the immutable
  `/usr/lib/appmage/development-mode` profile marker is present.
- Serialize materialization with the backing state lock
  `/var/lib/appmage/etc-state/materialize.lock`, also reachable under the
  selected root before switch-root; do not depend on the host's `/run` mount.
- Fail the boot target before authentication/network-facing services start if
  a required security-policy file cannot be materialized.
- Never partially advance the applied-manifest ledger.

Recovery mode must be able to discard the writable `/etc` backing directory,
seed it again from the current image, restore preserved device identity from a
validated backup where applicable, and reboot into known-good vendor policy.

## Development workflow

Development uses the same `/var`-backed writable `/etc`, factory tree,
manifest, and materializer as release. The only difference is that `/usr` is
writable ext4 in the development image.

For an `/etc` source change, `just sync` MUST:

1. copy the source to its canonical path under
   `/usr/share/factory/etc` in the guest;
2. regenerate or update the guest's immutable-format vendor manifest using
   the same build tool used by image construction;
3. invoke `appmage-etc-sync` for a validated targeted refresh or full refresh;
4. restart/reload the affected service; and
5. report the source, factory, and runtime digests so drift is visible.

PAM, greetd, hosts, and other `/etc` changes therefore require no image
rebuild, manual mount manipulation, or reboot. Direct experimental edits
to dev `/etc` remain possible but are overwritten on the next materialization
if the path is vendor-owned; the repository remains the source of truth.

## Release build boundary

Factory configuration and its manifests MUST be assembled only from
attributable release inputs. The independent
[Release Build Provenance and Development Isolation](release-build-provenance-and-development-isolation.md)
specification defines the tracked-file export, dependency, generated-artifact,
download verification, staged-root manifest, and development-state leak gates.
The `/etc` materializer does not replace or weaken those build guarantees.

## Upgrade and rollback semantics

- Machine-owned paths persist unchanged across both upgrade and rollback.
- Vendor-owned paths always converge to the factory version from the
  currently booted image.
- Removed vendor paths are removed using the applied-manifest ledger.
- Newly introduced vendor paths appear automatically because the vendor
  manifest is generated, not hand-maintained.
- Rollback restores the older image's vendor policy while retaining machine
  identity and user choices.
- No mutable upper layer may shadow the currently booted factory version.

Schema changes to machine-owned data require explicit, versioned, idempotent
migrations. They must not be hidden inside generic file copying.

## Required validation

`just test-etc-materialization` runs the existing factory/materializer fixtures
inside the provenance-checked `appmage-shell-builder`, with root metadata in
an isolated container temporary tree. Its native Cargo cache is retained.
Unprivileged direct invocation refuses before fixture creation: regenerated
vendor manifests normalize development UID/GIDs to root, and ownership checks
must not be weakened to let a host-user test pass. The fixtures verify this
normalization, PAM readback, root-owned greetd policy, account/hostname
preservation, vendor replacement/removal, autologin derivation and parent-symlink
handling. No host or VM `/etc` is modified. These fixtures do not substitute for
the boot/upgrade/rollback acceptance evidence below.

The design is not accepted as production-ready until automated tests cover:

- fresh dev, live, installed, and portable boots;
- first-boot factory population;
- hostname, locale, keymap, and timezone changes using the real systemd tools;
- persistence of machine ID, SSH host keys, subuid/subgid, and account lock;
- PAM authentication, polkit authorization, greetd login, and remote login;
- dev `just sync` of PAM and polkit without rebuild or reboot;
- upgrade where a vendor file changes;
- upgrade where a vendor file is added or removed;
- rollback to the previous image;
- preservation of unknown non-vendor paths;
- live reboot resetting `/etc` and installed reboot retaining it;
- host extension enable, disable, upgrade and reboot when an extension is available,
- interruption/power loss before file rename, during multi-file refresh, and
  before applied-ledger commit;
- malicious parent symlinks and malformed manifests;
- materializer failure preventing affected authentication/network services
  from starting with mixed policy;
- recovery reset to current factory configuration.

Tests must compare effective runtime files and metadata against the current
factory manifest. Merely checking that a service is active is insufficient.

## Acceptance criteria

This architecture is complete when:

- no persistent overlay participates in `/etc` in any boot mode;
- `/etc` is writable through normal Linux filesystem semantics in dev,
  installed release, portable, and live modes;
- live `/etc` resets with live `/var`;
- machine-owned settings survive installed upgrades and rollbacks;
- vendor-owned configuration tracks the booted image exactly;
- development PAM/polkit changes deploy through `just sync` without rebuild;
- all required validation above passes on the development VM and an immutable
  release image; and
- the implementation and architecture documents contain no conflicting
  description of `/etc` persistence.
