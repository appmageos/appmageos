---
title: Universal App Center and Provider Contract
description: Unified catalogs, provider lifecycles, categories, filters, repositories, install plans, and Box installation plans.
status: active
date: 2026-08-11
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: concept
---

# Universal App Center and Provider Contract

## Technical Preview 0.1 decision

The Technical Preview marketplace has six first-class content types: `app`,
`subsystem`, `theme`, `widget`, `applet`, and `container`. OSPortal is the
authoritative discovery and curation boundary. AppMageOS is the execution and
verification boundary. A record must not claim that it is installable merely
because an upstream artifact or recipe exists.

Flatpak, Android, and Windows use repository-wide discovery for Technical
Preview 0.1, while CLI and OCI remain allowlist-first. Android discovery still
rejects releases that do not support the Waydroid API level or x86/x86_64 ABI.
A desktop-suitability gate also excludes launchers, keyboards/IMEs, wallpapers,
phone/SMS applications, app stores/managers, remote controllers, wearables and
applications requiring unavailable telephony, camera, Bluetooth, NFC, GPS,
sensor, or USB hardware. Repository visibility is not a compatibility guarantee. OSPortal operators may
allow, block, feature, order, categorize, annotate, or withdraw records. A
block overrides the provider default. Every operator mutation gets
a monotonically increasing published revision and an append-only audit record
containing the action and operator identity. Policy and audit records use
OSPortal's server-side IndexDB database; browser state is never authoritative.

`catalog.operator.*` is deliberately disjoint from organization and machine
administrator capabilities. The OSPortal server enforces the claim on every
operator RPC; hiding controls in the browser is not authorization. AppMageOS
clients consume only the published catalog and cannot invoke operator
mutations. The Technical Preview transport is authenticated HTTPS; catalog
signing remains future hardening and must not be claimed by clients.

## 1. Product contract

App Center is one application-management experience over multiple runtimes. It does not force Flatpak, Android, Wine, Windows VM, web, native, or future providers into one package format. Each provider implements the same backend contract and returns normalized application records.

The normal browsing path uses synchronized local catalogs. Live provider queries are synchronization inputs, not the UI data source. This permits category browsing, consistent filtering, deterministic pagination, offline metadata, and install-plan generation.

## 2. Runtime ownership in 0.3

[Boxes](../../../../specs/linux-boxes.md) describes the Machines provider
lifecycle, launch targets and setup plans for Linux packages, CLI tools,
Android and Wine. A stopped Box keeps its installed inventory. App Center
reads provider metadata and submits operations to the shared task runner.
Generic extension administration remains separate.

## 3. Normalized application record

```json
{
  "id": "org.gimp.GIMP",
  "provider": "flatpak",
  "runtimeType": "flatpak",
  "runtimeId": "org.gimp.GIMP",
  "name": "GIMP",
  "summary": "Create and edit images",
  "description": "…",
  "categories": ["graphics", "photography"],
  "repository": "flathub",
  "version": "3.0",
  "architecture": ["x86_64"],
  "license": "GPL-3.0-or-later",
  "verified": true,
  "installed": false,
  "available": true,
  "runtimeState": "ready",
  "icon": { "kind": "cached", "value": "…" },
  "screenshots": [],
  "permissions": [],
  "compatibility": null
}
```

Stable AppMage IDs remain independent from runtime IDs when needed. Provider-specific metadata is retained in a namespaced field and cannot alter common filtering semantics.

## 4. Provider interface

Every provider implements:

```text
getCapabilities()
getRuntimeState()
syncCatalog()
browse(query)
getDetails(appId)
listInstalled()
planInstall(appId, options)
install(plan)
update(appId?)
uninstall(appId)
launch(appId, options)
listRepositories()
addRepository(repository)
removeRepository(repositoryId)
setRepositoryEnabled(repositoryId, enabled)
getPermissions(appId)
setPermissions(appId, permissions)
repair(appId?)
```

Providers are backend modules. Web extension modules contribute presentation and settings panels but do not execute package-manager or subsystem commands.

## 5. Catalog and taxonomy

Normalized catalog state is stored in `/var/lib/appmage/catalogs` for shared signed metadata and under `$XDG_DATA_HOME/appmage/app-center` for user configuration and user-only repositories. Catalog records include source revision, signature state, synchronization time, and offline payload availability.

Top-level categories are stable AppMage taxonomy values:

- productivity;
- development;
- games;
- graphics;
- audio-video;
- internet;
- education;
- utilities;
- system.

Provider categories map many-to-many into this taxonomy. Unknown provider categories remain searchable tags but do not create arbitrary top-level navigation.

Runtime type is normalized metadata and is exposed as the secondary **Format**
filter. It is deliberately separate from **Content type** (`app`, `subsystem`,
`theme`, `widget`, `applet`, or `container`), so choosing Android, Flatpak,
Windows, CLI, OCI, Web, or Desktop content never changes the meaning of the
content taxonomy. Internal runtime values include:

- web;
- native;
- flatpak;
- android;
- windows-wine;
- remote.
- cli;
- oci;
- shell.

Additional facets include installed state, updates, repository, verification, license class, architecture, offline availability, permissions, and compatibility rating.

## 6. Optional host extension behavior

Provider runtime state is one of:

```text
unavailable
disabled
enabling
payload-required
initializing
ready
degraded
repair-required
```

This section applies only to optional host extensions. Android and Windows apps follow the Box plan below. Catalogs for disabled providers may remain browsable when locally available, but cards must display the runtime requirement. Selecting Install generates a plan containing `enable-subsystem`, `ensure-payload`, runtime initialization, and app installation steps. The user approves that whole plan once; App Center does not silently enable a subsystem.

An enabled but unready provider is never shown as ready. Its source row exposes progress or repair. Disabling a subsystem hides its launcher entries without deleting user data unless the user separately chooses removal/reset.

## 7. Install plans

For Android and Windows apps, the provider resolves the selected Box or proposes the matching default. Machines supplies the Box profile, effective access, creation flag, capacity requirements and download estimate. App Center shows this plan before installation. For example, a first Android installation proposes `create-box:android` followed by `install-android-application`. Subsequent installations use `use-box:android`. Use the live plan for sizes and permissions.

The provider performs setup and installation through Task Runner. On failure, report the failed step and preserve existing installations. Manage the Box and its provider-specific settings through Machines. Optional host extensions have a separate system scope and authorization path.

## 8. Repository policy

Flatpak repositories use Flatpak remote metadata and signatures. Android repositories initially support F-Droid-compatible indexes and direct verified APK imports. Wine repositories contain signed AppMage recipes and compatibility metadata, not arbitrary executable mirrors.

Default repositories are OSPortal AppMage Curated Apps for AppMage Web/system
apps, Flathub for Flatpak, F-Droid for Android, and Bottles Programs for Wine
compatibility recipes. Organization policy may add, disable, prioritize, or pin
repositories. Repository changes are provider-scoped and visible in both UI and
`os-cfg app repo`.

The F-Droid APK hash is verified against the downloaded index, but the current
index fetch does not yet validate F-Droid's JAR/GPG signature. This path is
acceptable for development validation over HTTPS, not the release trust gate.

## 9. Flatpak provider

User scope is the default. Applications live in `$HOME/.local/share/flatpak`; exported desktop files and icons remain under `$HOME/.local/share/flatpak/exports/share`. System policy installations live in `/var/lib/flatpak` with exports under `/var/lib/flatpak/exports/share`.

App Center passes `--user` consistently for remote discovery, repository
mutation, browse, install, remove, and update. The sandboxed session service
does not use `sudo flatpak --system`; a future administrator policy provider
may expose system installations separately.

Per-user Flatpak operations do not request administrator elevation. The RPC
authorizes them as the authenticated session UID, resolves the catalog's remote
explicitly (falling back to the enabled `flathub` remote), captures provider
stderr, and considers installation complete only after the application appears
in `flatpak list --user`. System subsystem installation remains elevated.

The 2026-08-10 development-VM smoke installed
`app.curocalc.calculator` through `AppCenterRpc`, observed the durable task,
launched it through the unified application route, and removed it again. This
is the minimum reversible provider smoke required before release.

OSPortal defaults Flatpak discovery to `allow` for the Technical Preview and
keeps `app.curocalc.calculator` as its qualified featured smoke candidate.
Untested repository applications are experimental and may fail to install or
run. OSPortal owns the advertising and qualification decision; signed Flatpak metadata and immutable
objects continue to transfer through the configured Flatpak repository rather
than burdening the control plane with bulk artifact delivery. Installed
applications remain visible in Manage so users can launch or remove them even
if a later policy revision withdraws them from Discover.

Flatpak search filters the locally synchronized `remote-ls` metadata instead of
performing a network refresh per keystroke. F-Droid's large upstream index is
normalized once, persisted in the per-user catalog cache, and shared by
concurrent requests; this prevents multiple App Center windows from parsing the
same 50+ MB index and exhausting the session-service cgroup.

The launcher registry scans both export roots explicitly and deduplicates by application ID. It does not copy Flatpak-generated desktop files into immutable `/usr`.
Only normalized records with `contentType: app` and launch capability enter the
launcher. Themes, widgets, applets, subsystems, and OCI services remain visible
only in their appropriate management surfaces. Provider HTTP/data icons are
rendered directly; icon-theme names continue through the local icon resolver.
Desktop `Exec` field codes are expanded by the registry rather than passed to a
shell. A launch without a file removes `%f`/`%u` and Flatpak's surrounding
`@@`/`@@u` forwarding group; an explicit file launch retains the original
command until the field code is replaced. This prevents exported applications
such as Archives from starting in a transient scope and exiting immediately.

Flatpak catalog synchronization consumes AppStream metadata for names, summaries, descriptions, icons, screenshots, releases, licenses, and categories. `flatpak search` remains a diagnostic fallback, not the category browser implementation.

## 10. UI contract

The sidebar contains the two unambiguous destinations Discover and Manage.
The fixed header contains Content type, Format, Category, and Search; only
results scroll. Provider readiness is expressed on records and through details,
without duplicating provider navigation in the sidebar. Missing or failed
remote icons use a generated text fallback rather than a broken image.

App startup is progressive. The native application window reports ready before
catalog I/O, renders animated card skeletons (disabled by reduced-motion), then
paints trusted image-local AppMage/CLI/OCI metadata. A full OSPortal and provider
refresh replaces that data in place without blanking the grid or covering the
window with a second launch indicator. Fast bootstrap must not query Flatpak,
Waydroid, Wine, or remote curation endpoints.

Provider inventory is passive. Browsing or listing installed apps must never start, thaw, repair or reconfigure a Box. When an explicit operation requires a running Box, the provider handles startup and checks the runtime result before reporting success. Refresh the affected provider's inventory after a change. See the [Boxes lifecycle and release gates](../../../../specs/linux-boxes.md).

Submitted install, update, and removal jobs are optimistic only until their
task ID is returned. The client then polls authoritative `TaskRunnerRpc` state
while also consuming live events, so a missed or reordered WebSocket event
cannot leave a completed card displaying `Pending`. Queue labels are derived
from the task operation (`Installing`, `Updating`, or `Removing`) rather than
assuming every task is an installation.

Search operates across normalized local metadata. Empty search shows featured/recent/category results rather than installed applications. All strings use the existing translation system, logical CSS properties, responsive layouts, keyboard navigation, visible focus, reduced-motion support, and screen-reader labels.

The CLI provider checks the curated record, destination and expected generation.
Machines downloads and verifies the pinned archive in an isolated worker.
The tool runs inside the chosen Ubuntu or Arch Box. New Terminal tabs expose
the selected commands in that Box. Assistant account profiles use the same
guest command and have separate private directories. A signed-out account
can be removed without removing another profile. The desktop never installs
a host shim or invokes a downloaded entry point with the host interpreter.
See [Box tools and profiles](../../../../specs/linux-boxes.md) for the
installation, project access and recovery contract.

Flatpak applications use the AppMage Wallet through the standard lowercase
`org.freedesktop.secrets` bus name and singular
`org.freedesktop.Secret.Service` interfaces. A D-Bus activation descriptor and
one user-systemd-owned daemon remove direct-launch races. Cold activation,
`OpenSession`, and AuthPass startup without the former
`The name is not activatable` error were proved in the development VM.

## 11. CLI parity

App Center, the CLI and the Assistant use the same provider operations and plan services. See `os-cfg app -h` for the generated application interface and `os-cfg machines -h` for Box management. The Assistant receives both groups from the same definitions.

## 12. Delivery gates

1. Reliable UID-routed gateway and direct-RPC diagnostics.
2. Provider registry, normalized records, filters, and local catalog schema.
3. Complete Flatpak browse/install/update/repository and launcher integration.
4. Box capacity, permission and setup plans for both new and existing destinations.
5. Android Box lifecycle, session ownership and package verification.
6. Wine provider with isolated prefixes and signed recipes.
7. Windows VM is future work outside 0.3.

## 13. Historical implementation checkpoint — 2026-06-28

- The AppMage Web source is OSPortal-managed. AppMageOS resolves the default
  system catalog from
  `/public/app-center/catalogs/appmage-system.json` on the configured portal URL
  and falls back to `/usr/share/appmage/catalogs/web-apps.json` when OSPortal is
  unreachable.
- OSPortal is the curation point for featured apps, stable categories, and
  future policy-managed app visibility. AppMageOS remains able to boot and browse
  the local built-in catalog offline.
- F-Droid and Bottles remain real upstream catalog inputs. Snap is not exposed
  because no complete Snap provider exists.
- Provider-managed Android and Wine records are imported into the central
  desktop registry, so launcher and Open With invoke the same provider launch
  path as App Center.
- Runtime launch accepts an optional home-contained file and performs the
  provider-specific Android/Wine translation.
- Installation jobs persist under `$XDG_STATE_HOME/appmage/jobs.json`.
  Interrupted active jobs are restored as failed/retryable rather than
  disappearing after a session-server restart.
- The Windows-container backend contract is retained but disabled; Wine is the
  enabled Windows backend.
- Built-in applications are emitted to the already-running desktop shell and
  each request creates a new GTK toplevel/WebView in that process. They do not
  spawn `shell --app-mode` or `shell --app-host`. Elevated built-ins are the
  exception and remain process-isolated. A native spinner remains visible until
  WebKit reports page-load completion.

## 14. OSPortal marketplace and artifact gateway — 2026-08-10

OSPortal is the single discovery and trust boundary for Technical Preview
marketplace content. AppMageOS does not embed F-Droid or Bottles repository
hosts as active client endpoints. Default Android and Windows repository URLs
derive from the active OSPortal base URL and use fixed-source gateway paths
under `/public/app-center/v1/proxy/`.

The control and data contracts are separate:

- `/public/app-center/v1/catalog.json` is the versioned catalog/index contract;
- OSPortal owns curation, featured placement, stable categories, runtime type,
  compatibility, checksums, visibility policy, and artifact URLs;
- development may stream fixed upstream sources through OSPortal;
- production should back those URLs with an object cache or CDN so large APK,
  Wine, and subsystem downloads do not consume the application server process;
- AppMageOS verifies declared hashes before activating downloaded payloads.

The image has one build-time endpoint, `APPMAGE_PORTAL_URL`, written to
`/etc/appmage/endpoints.env`. Subsystem discovery, App Center, enrollment, and
agent configuration derive service URLs from that portal:

```bash
APPMAGE_PORTAL_URL=https://preview.example.com just build-os installed
```

When no override is supplied, the `dev` profile uses the QEMU host gateway at
`http://10.0.2.2:4035`; distributable profiles use the public OSPortal URL.
This keeps local subsystem qualification functional without changing the
single-input release contract.

Moving OSPortal to a public VM therefore changes one release input rather than
application source.

Joining keys are request-only secrets. Enrollment logs may include the portal
and route but must never include the joining key itself; a regression test
enforces this rule.

Subsystem artifacts are release artifacts, not image-build scratch state.
`dist/subsystems` is only local producer output. Release automation must upload
both `appmage-*.payload.json` and every referenced compressed artifact to
durable OSPortal object storage. A catalog must not advertise an artifact until
all referenced objects exist.

Discover presents featured records as a controlled single-slide carousel with
previous/next controls and an explicit position indicator. The header keeps its
title and filters in separate responsive rows; the conditional elevation
control participates in the filter grid rather than displacing search. Every
card displays an explicit runtime badge. Card actions use one deterministic
two-column tray: a single action spans the tray, paired actions split evenly,
and container lifecycle controls form a bounded grid. Non-application content
(themes, widgets, applets, subsystems, and OCI containers) never inherits a
generic launch action from stale provider metadata. All controls consume the OS
surface, border, accent, hover, focus, and danger theme tokens.

Durable task and runtime events patch only the affected action host. They do not
re-render the catalog, reset filters, change carousel position, or discard the
user's scroll state. Discover/Manage navigation follows the Settings loading
contract: the stale view is removed in the same frame as navigation changes,
then a themed, accessible spinner occupies the content region until the new
authoritative result arrives. Initial application launch continues to use the
catalog skeleton so the window can become useful progressively.

The App Center UI smoke batches are installed into every image profile under
`/usr/share/appmage/ui-controller/batches/`. Release and installed images retain
the same reproducible Discover/Manage, responsive-action, and task-synchrony
checks used by the development VM.

## 15. Curated OCI workloads

Container inventory and control use one Podman inspection snapshot as the
authority for `running`, `status`, `runtimeState`, and start/stop/log
capabilities. Successful systemd start/stop operations publish an
`app-center-runtime-state-changed` record immediately, so cards and open views
do not temporarily contradict the managed Quadlet state or require a catalog
reload. A missing Quadlet is not treated as installed even when stale App
Center metadata remains.

Containers are a core Technical Preview capability because the immutable host
does not expose a traditional package manager. Podman, its Docker-compatible
CLI, Compose support, and rootless overlay storage are therefore present in all
preview image profiles rather than an optional developer-only profile.

OSPortal publishes `/public/app-center/catalogs/oci.json`; the image carries an
equivalent fallback at `/usr/share/appmage/catalogs/oci.json`. OCI is
allowlist-first. Records must use fully qualified, versioned image references;
the mutable `latest` tag is rejected. AppMageOS also rejects privileged mode,
host network/PID/IPC namespaces, devices, and host-path mounts even if a catalog
override attempts to introduce them.

Every OSPortal-managed catalog publishes an immutable integer revision. The OS
declares the expected revision in its managed repository definition and includes
it in the disk-cache key for AppMage, Windows, CLI, and OCI catalogs. Updating a
catalog therefore requires an intentional revision bump and cannot silently
reuse bytes from a previous qualified release.

Managed workloads are generated as per-user Quadlets, making the user systemd
manager the sole lifecycle owner. They run rootless with `no-new-privileges`,
all Linux capabilities dropped, bounded CPU/memory/PID resources, loopback-only
dynamically assigned published ports, and AppMage-owned named volumes. App
Center writes each Quadlet atomically, reloads the user manager, and verifies
that its generated service is loaded before declaring installation complete.
Start, stop, restart-on-update, and logs use `systemctl --user` and
`journalctl --user`; App Center never owns a parallel container supervisor.
All Podman commands use the same canonical `$HOME/.config` and
`$HOME/.local/share` environment as the user manager. The AppBuilder service's
private XDG state directory must not create a second rootless Podman store that
cannot inspect Quadlet-owned containers. Volume creation uses Podman's
idempotent `--ignore` contract so installation can safely resume after a
partial failure, and lifecycle RPCs wait for observable running/stopped state
before reporting success.

The contract includes pull/install, start, stop, bounded logs with copy support,
transactional definition update with rollback, and remove. Persistent named
volumes survive package removal by default so an accidental uninstall does not
destroy user data; explicit data deletion is a separate future consented
operation.

The 2026-08-10/11 clean development VM installed the curated Alpine Toolbox,
generated and loaded its per-user Quadlet, started the rootless workload,
inspected state and bounded logs, stopped and restarted it, and uninstalled it
while preserving its named data volume. Rootless runtime availability is
therefore validated rather than inferred only from image manifests.

## 16. Shell content lifecycle

Themes, widgets, and panel applets share the normalized installation and task
contract while retaining type-specific Apply behavior. Widget Apply creates a
workspace-local desktop instance. Widget removal removes matching instances and
favorites. Applet Apply adds the selected applet to the active workspace panel;
applet removal purges it from the base layout, declared panels, and every
workspace-local panel profile so stale serialized placements cannot reappear.
Reinstallation restores availability only and never silently reapplies content.
