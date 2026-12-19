---
title: Subsystem Extension Identity and Universal App Architecture
status: superseded
date: 2026-06-28
description: Technical preview documentation for Subsystem Extension Identity and Universal App Architecture.
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: concept
---

# Subsystem Extension Identity and Universal App Architecture

> Historical design. For 0.3, follow the [Boxes specification](../../specs/linux-boxes.md) for Android and Wine. The extension installation, paths and lifecycle below are retired.

## Decision

AppMageOS keeps the base image immutable. Optional Android and Windows host
integration is delivered as compatible `systemd-sysext` images. Mutable
runtimes and user data remain under `/var/lib/appmage` and the
user's home. The desktop discovers trusted UI and app providers through versioned
manifests in `/usr/share/appmage/extensions`.

`systemd-homed` owns human Unix accounts and home activation. AppMage Identity
will own remote identity mapping and offline policy. The existing Rust greeter
continues to use greetd, so PAM remains the authoritative authentication and
session-creation path.

## Current implementation baseline

| Capability | State on 2026-06-28 |
| --- | --- |
| Immutable release, writable development root, and writable `/var` | Implemented with EROFS, ext4, and Btrfs |
| Sysext compatibility identity | Implemented in base metadata and subsystem definitions |
| Android/Windows extension builds | Waydroid 1.6.3 and Wine 11.11/Mono/Gecko build and run from EROFS sysext images |
| Extension manifests | Android and Windows provider/settings manifests implemented |
| Root orchestration API | `appmage-dbus-server` system-bus mechanism, Polkit actions, typed client, atomic downloads, and artifact SHA-256 verification implemented; production signing remains pending |
| `systemd-homed` | Implemented with stage-1 directory storage and PAM login lifecycle |
| Greeter seat lifecycle | greetd uses a static system account; seatd is enabled and the greeter is a seat-group member |
| Universal App Manager | Flatpak provider, normalized browse/filter records, repositories, and initial install plans implemented |
| Waydroid runtime | Official VANILLA OTA initialization, binderfs/container/user-session lifecycle, APK install and launch validated |
| Wine and Windows VM runtimes | Wine per-app prefix runtime and Windows launch validated; VM fallback remains pending |

Provider availability is derived from rootd runtime health. The development VM
has validated both providers as ready; disabled, uninitialized, or failed
runtimes remain visible as unavailable rather than being inferred from manifest
presence.

## Image contract

Each subsystem source tree produces:

```text
appmage-<name>.raw
appmage-<name>.payload.json
```

The host and extensions match on `ID=appmageos`, `SYSEXT_LEVEL=2026.06`,
architecture, and extension API version. Installed sysexts live in
`/var/lib/extensions`. Subsystem disable state is persisted under
`/var/lib/appmage/extension-state/<id>/disabled` and the extension is moved out
of systemd's search path before refresh.

## Security boundary

Only the `appmage-dbus-server` system service may verify and install images,
refresh extension layers, control system services, create homed users, or manage
Waydroid/QEMU. User-session services receive caller identity from a Unix socket
or D-Bus credentials and request scoped operations. No privileged loopback HTTP
control endpoint is permitted.

Rootd is exposed on the system bus as `org.appmage.Root1`. D-Bus supplies the
caller identity and Polkit actions independently authorize install, activation,
runtime control, and destructive reset. The user-session service has no sudoers
entry for subsystem helpers. Rootd accepts only enumerated subsystem/action
values and never accepts a caller-provided path, UID, or shell command.

Development artifacts carry SHA-256 digests and sizes in the payload manifest;
rootd verifies those values and the zstd stream before atomic publication.
Because the development update endpoint is HTTP, this is corruption detection,
not publisher authenticity. Release acceptance still requires a pinned signing
certificate/verity policy and HTTPS update origin.

Artifacts built by `just build-subsystem android|windows` (into `dist/subsystems/`)
are served by OSPortal's `ArtifactService`, the same service and the same
`APPMAGEOS_ARTIFACT_ROOT`-derived path used for every other AppMageOS
artifact (release images, checksums). There is exactly one way to start
OSPortal — `ab server start OSPortal` (or `ab dev`) from the AppBuilder
workspace root, which reads the `APPMAGEOS_ARTIFACT_ROOT` value declared in
`ab.workspace.json`'s `services.OSPortal.environment`. That single committed
value resolves correctly both locally and on the production server, since both hosts keep
AppMageOS and AppBuilder as sibling directories. Starting OSPortal any other
way (e.g. a bare `npm run dev` with hand-exported env vars) bypasses that
committed config and is how subsystem discovery silently broke for a period
before this was found — see
[Release Engineering](../../specs/release-engineering.md) for the broader
"one source of truth per config value" rule this follows. To publish newly
built subsystem artifacts to the production server, run `scripts/publish-subsystems.sh` from
AppMageOS.

## Delivery gates

1. Complete release-key signature/verity verification, rollback snapshots, and
   durable rootd audit records.
2. Implement manifest discovery and strict slot/API validation in the session
   service, then expose it to Settings and App Manager.
3. Add provider and install-plan interfaces to the App Manager before adding
   runtime-specific installation code.
4. Provision a test homed directory user through rootd and verify greetd/PAM,
   `getent`, `user@UID.service`, logout deactivation, and offline behavior.
5. Extend the validated one-active-user Waydroid policy with logout teardown and
   launcher refresh tests.
6. Extend validated Wine per-user/per-app prefixes with dependency recipes, then
   add the Windows VM fallback independently.

Encrypted homed storage, concurrent per-user Waydroid instances, and Windows VM
streaming remain later gates and are not implied by the current foundation.
