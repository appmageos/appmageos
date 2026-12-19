---
title: Android and Windows Compatibility Lifecycle
description: Waydroid and Wine packaging, storage, user isolation, health, application lifecycle, and recovery contracts.
status: superseded
author: architecture-team
date: 2026-06-28
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: concept
---

# Android and Windows Compatibility Lifecycle

> Historical design. For 0.3, follow the [Boxes specification](../../../specs/linux-boxes.md) for Android and Wine. The extension installation, paths and lifecycle below are retired.

## 1. Shared subsystem rules

Immutable host integration is delivered by signed sysext images. Mutable images, prefixes, downloads, catalogs, and user state remain under `/var` or the homed user. `appmage-dbus-server` owns extension activation, payload verification, mounts, container/VM lifecycle, and audit records. The per-user runtime owns launcher state and requests scoped privileged actions.

Runtime health is reported independently from extension state. `enabled=true` does not imply `runtimeReady=true`.

### Service and authorization ownership

| Layer | Owner | Lifetime | Authority |
|---|---|---|---|
| Host subsystem broker | `appmage-dbus-server.service` / `org.appmage.Root1` | system boot | typed install, enable, disable, reset, runtime control, home policy |
| Android initialization | transient `appmage-subsystem-init-*` system job | first install/repair | Waydroid image initialization and health transition |
| Android container | `waydroid-container.service` | balanced/on-demand or always | host container only |
| User runtime/API | `user-session-server@UID.service` | `user@UID.service` | unprivileged catalogs, tasks, launcher records, RPC |
| Desktop shell | `appmage-desktop-shell.service` | graphical session | windows and launch requests only |

Install, extension activation, reset, and Android image selection require an
administrator Polkit authorization. Starting or stopping an already-installed
runtime is permitted to the active local user so launcher and file-open actions
can wake it without another administrator prompt. The broker derives UID from
the D-Bus sender and never accepts caller-supplied host paths for home mounts.

The user session retains its systemd sandbox. The broker is deliberately in the
host mount namespace so `systemd-sysext` overlays are visible system-wide. This
is safer than granting sudo to the session server or weakening its namespace
restrictions.

## 2. Waydroid composition

```text
Android sysext
  Waydroid host binaries and libraries
  appmage-androidd host bridge
  systemd units and policy
  provider manifest and web modules

/var/lib/appmage/subsystems/android
  images/system.img
  images/vendor.img
  images/manifest.json
  runtime/
  host-state/
  users/<uid>/
```

Android system/vendor images are payloads, not sysext contents. Each payload is pinned by version, architecture, channel, hashes, signature policy, and required host ABI.

## 3. Waydroid capability and enable lifecycle

Preflight checks:

- Wayland session and compatible GPU path;
- binder/binderfs and required namespace capabilities;
- supported architecture and optional ARM translation policy;
- available `/var` space;
- compatible sysext level and payload manifest;
- no conflicting active-user session.

Enable state machine:

```text
disabled
  -> activating-extension
  -> payload-required | initializing
  -> host-ready
  -> user-session-starting
  -> ready
```

Flow:

1. authorize `subsystem.enable`;
2. verify and activate the Android sysext;
3. download or import system/vendor payloads into `/var`;
4. verify hashes/signatures and atomically select the payload version;
5. initialize Waydroid host state;
6. start the container host service;
7. bind the active AppMage user profile;
8. start the user Waydroid session and health probe;
9. publish Android applications through the launcher registry.

The first implementation supports one active AppMage desktop user and one host Waydroid runtime. User switching tears down the prior Android session before attaching the next profile. Concurrent independent Android sessions are not promised.

## 4. Android application lifecycle

The provider supports F-Droid-compatible repositories and direct APK import. Install plans verify repository metadata, APK hashes/signatures, architecture compatibility, requested Android permissions, download size, and runtime readiness.

```text
catalog app
  -> ensure Android ready
  -> download/import APK
  -> verify
  -> waydroid app install
  -> query installed package
  -> create normalized AppMage record
  -> publish mediated launcher entry
```

Launch maps the AppMage ID to the Android package/activity and uses the user session bridge. Remove uses the Waydroid package operation and removes AppMage launcher/file-association state. Android may not claim host file types without explicit user approval.

Disable stops the user session and container, hides launcher entries, and preserves payload/user data. Reset is a distinct destructive operation. Repair validates images, host state, binder availability, container health, and bridge registration before proposing reinitialization.

### Update failure safety

An update first downloads and authenticates replacement artifacts in the
archive. Only then does it activate the replacement through
`systemd-sysext`. A download, registry, checksum, or staging failure therefore
leaves an already enabled subsystem enabled and running. The session server
must report the privileged error and must not use the install-failure rollback
for updates: that rollback intentionally disables a partially installed new
subsystem and would otherwise turn an update failure into an outage. Rootd
logs the subsystem ID and traceback to the journal so Settings can be matched
to the precise privileged failure.

Setup offers VANILLA (default) and GAPPS images. The selection is passed to
`waydroid init -s` and is immutable for that Android data set; changing it
requires an explicit reset/reinitialization. Waydroid's CLI exposes `FOSS`, but
the official OTA channel returned no compatible FOSS image during clean-image
validation on 2026-06-28, so Settings does not offer it. GAPPS remains opt-in due
to Google licensing, device-registration, privacy, storage, and account-policy
implications.

Individual Android windows are the AppMageOS default. On first user-session
startup the provider sets `persist.waydroid.multi_windows=true` and
`persist.waydroid.suspend=true`. A launch request starts the installed container
through the typed root service, starts the unprivileged user session, waits for
both states to report running, applies desktop integration once, and only then
launches the package.

Waydroid readiness is validated by exercising its application API after the
session and container report running. The Android property
`waydroid.wayland_display` is deliberately not used as a health signal: clean,
working sessions can retain a stale property value even while SurfaceFlinger
is correctly presenting on the active compositor. A failed application API
probe triggers a bounded session/container repair before package launch.

The privileged home bridge creates Waydroid's per-user data path but transfers
ownership of the complete `~/.local/share/waydroid` tree to that user. Owning
only the final shared-folder mount point is insufficient because the user
session must traverse and maintain every parent directory. Lifecycle and task
progress are rendered by the compositor's `system_overlay` surface so native
Android, Wine, and Flatpak windows cannot obscure critical startup state.

The per-user home policy defaults to `full`. Rootd derives the caller UID and
home from the D-Bus sender and bind-mounts the user-visible XDG folders
(Desktop, Documents, Downloads, Music, Pictures, Public, Templates, and Videos)
below Android shared storage `Home`; callers cannot supply a UID or path. The
folders are mounted individually to avoid recursively binding a home onto its
own Waydroid data directory. Users can disable this mapping. File-open requests
accept only canonical paths in an exported folder and translate them to the
Android shared-storage path before dispatching an Android VIEW intent.

## 5. Wine composition

```text
Windows sysext
  Wine host libraries and tools
  appmage-windowsd bridge
  runner management helpers
  provider manifest and web modules

/var/lib/appmage/subsystems/windows/wine
  runners/<runner-id>/
  downloads/
  recipes/

$HOME/.local/share/appmage/windows
  prefixes/<app-id>/
  state/
  logs/
```

Wine is the default Windows backend for applications with a supported recipe. Windows VM is a later fallback and remains a separate runtime type even when presented under the same Windows source.

## 6. Wine enable lifecycle

Preflight checks validate architecture, multilib/runtime dependencies, graphics/audio integration, available home and `/var` space, runner signatures, and executable policy.

```text
disabled
  -> activating-extension
  -> runner-required
  -> host-ready
  -> ready
```

Enabling Windows activates immutable host integration and installs no application prefix. Shared runners are verified immutable payloads under `/var`. Prefixes are always per-user and per-application.

## 7. Wine application lifecycle

Wine catalog entries are signed recipes containing installer source policy, hashes, silent-install arguments, runner constraints, prefix architecture, dependencies, expected executables, icons, file associations, compatibility rating, and fallback policy.

```text
catalog recipe
  -> select compatible runner
  -> download and verify installer
  -> create temporary per-app prefix
  -> install declared dependencies
  -> run installer with bounded environment
  -> verify expected executable
  -> atomically publish prefix
  -> extract icon and register launcher
```

No recipe may execute as root. Prefix creation and installer execution run as the homed user with a minimal environment. Each prefix defaults to an `H:` mapping for the active user's home and removes Wine's broad `Z:` mapping. Users may disable home access per runtime. File-open requests accept only canonical paths below home and translate them to the prefix's `H:` path.

Launch sets `WINEPREFIX`, runner path, architecture, DLL overrides, environment, and working directory from the installed record. Logs are per application. Remove terminates only that prefix's processes, removes launcher/associations, and deletes or archives the prefix according to user choice.

Repair can recreate runner links, reinstall declared dependencies, validate registry/executable state, or rebuild from recipe while retaining a backup. Reset deletes the prefix after confirmation. Disable stops Wine processes and hides Windows launchers but preserves prefixes and runners.

## 8. Compatibility and VM fallback

Compatibility states are `verified`, `works`, `degraded`, `unknown`, and `unsupported`. Unknown applications may be installed only through an explicit advanced/manual flow and never inherit a trusted recipe badge.

A recipe may declare Windows VM fallback, but App Center must present the storage, licensing, performance, and isolation consequences before switching runtime. It does not silently migrate a Wine prefix into a VM.

## 9. Health and observability

Subsystem status includes extension version, payload/runner version, host readiness, active UID, runtime PID/state, last health result, storage use, pending reboot, and repair actions. Audit logs live under `/var/log/appmage`; per-user Wine/application logs remain in the homed profile unless exported for diagnostics.

## 10. Initial acceptance gates

Waydroid:

- capability probe passes in the development VM or reports the exact missing kernel feature;
- system/vendor payload initialization is repeatable;
- one active user can list, install, launch, and remove an APK;
- logout/user switch tears the session down cleanly;
- disable preserves data and reset removes it only after confirmation.

Wine:

- signed runner discovery and health reporting work;
- two applications receive separate prefixes;
- install, launch, remove, repair, and reset are idempotent;
- no prefix or installer runs as root;
- launcher entries and file associations remain AppMage-mediated.

## 11. Implementation checkpoint — 2026-06-28

The Android and Windows sysexts now ship lifecycle helpers and system units. The helpers expose machine-readable preflight/status results, distinguish an enabled extension from a ready runtime, and refuse startup when binaries, runners, or verified images are absent. Enable/disable state is persisted by moving extension artifacts between `/var/lib/extensions` and `/var/lib/appmage/extension-state/<id>/disabled`; it is not represented by a volatile `/etc` mask.

The development VM now runs Waydroid 1.6.3 with official LineageOS 20 VANILLA
system/vendor images and Wine 11.11 with Mono/Gecko. Binderfs initialization,
container startup, per-user Waydroid session startup, F-Droid APK hash
verification/install, Android application launch, isolated Wine prefix creation,
and a Windows GUI launch were empirically validated on 2026-06-28.

The privileged lifecycle is owned by `appmage-dbus-server` over system D-Bus with
Polkit authorization. The session server no longer has direct sudo permission
for the subsystem helper. Installation, activation, reset, and image selection
require administrator authorization. Starting an already-installed runtime is
an active-local-user operation so launcher/file-manager requests can wake it
without repeated administrator prompts. Dynamic sysext activation reloads both
systemd units and D-Bus policy before starting Waydroid.

The root broker runs in the host mount namespace. It intentionally avoids
systemd hardening directives that implicitly create a private mount namespace,
because a sysext merge performed there is invisible to the host. The user
session remains sandboxed; the privilege boundary is the typed D-Bus API,
caller-derived UID, Polkit actions, payload verification, and fixed helper
arguments. Long Waydroid initialization runs as a tracked transient system job,
keeping broker status calls responsive during image downloads.

The Windows-container backend remains represented in provider/runtime metadata
but is deliberately disabled. Wine is the only enabled Windows backend in this
release. Remaining release gates are production artifact/index signing,
dependency execution for complex Bottles recipes, logout teardown, durable
rollback records, richer association discovery, and the disabled Windows
container implementation.
