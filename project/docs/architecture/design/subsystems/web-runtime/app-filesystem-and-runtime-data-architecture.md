---
title: App Filesystem and Runtime Data Architecture
description: Trust boundaries, resource APIs, virtual filesystem providers, and XDG storage layout for AppMageOS applications.
status: active
date: 2026-06-19
guide: architecture
version: 0.1.0
last_updated: 2026-12-17
maturity: concept
---

# App Filesystem and Runtime Data Architecture

## Decision

App UI does not receive ambient path authority, and the framework runtime does not execute generic filesystem operations. The long-running per-user Rust `os-shell` is the local filesystem authority; this avoids another resident process while keeping file I/O outside Bun and outside untrusted web content.

The shell injects a narrow `window.AppMageFS` control API only into authorized built-in top-level WebViews. It returns opaque handles bound to the app window. Bulk reads use descriptor-backed `appmage-fs://resource/<handle>` streams, so file bytes do not cross JSON, Socket.IO, or the Bun gateway. Framework RPC remains the control plane for provider-neutral operations, grants, app state, progress, and cross-window coordination.

This gives built-in apps native filesystem performance and the user's normal POSIX/FUSE view without spawning a separate broker or granting the framework daemon filesystem authority.

## Native Rust Bridge Boundary

A universal path API in every WebView remains forbidden. The shell bridge is injected per authorized app/window, only into the top frame, and resolves a path solely while minting a handle within that app's declared roots. Every later read/list/write/release operation uses the opaque handle and verifies the owning WebView. Ordinary third-party apps receive handles from trusted chooser/portal flows rather than declared roots.

The initial bridge implements bounded directory listing, bounded ranged control reads, descriptor-backed streaming, atomic replacement writes, per-view cleanup, and canonical-root/symlink escape checks. File Manager currently receives the authenticated user's normal mounted namespace; Text Editor is temporarily restricted to the user's home while the chooser grant flow is completed. Delete, execute, arbitrary device access, and unbounded JSON file transfer are not exposed.

The shell does this work on a disk thread of its own for each app view (`disk_queue.rs`), never on the main thread: an `fsync` on a slow USB stick can take seconds, and every window would stand still meanwhile. Requests of one view are answered in the order they were sent. A save asked for just before its window closes is still written, and a shell process that ends by itself after its last window closed waits up to a minute for a save (never for a read). Logout and shutdown do not wait: the shell does not catch SIGTERM, and a save cut off by it leaves the old file whole. The Browser's and web apps' downloads use a queue of the same kind for their folder look-ups, links and removals.

## Why Not Direct Server Filesystem Access

The current development `appmage-framework-desktop.service` has no `User=` boundary and therefore runs as a system service user, currently root in the VM. Some existing services call Node/Bun `fs` directly. A generic filesystem RPC on that process would turn an input-validation defect into root filesystem access.

Production rules:

- the framework desktop service is an authenticated control-plane facade, not a filesystem authority;
- filesystem operations execute in the per-user Rust shell under the authenticated user's UID/GID;
- the production profile must not enable `APPMAGE_ALLOW_UNSAFE_COMMAND_RPC`;
- no fallback from missing OS identity to daemon identity is allowed for app file or app-storage operations;
- administrator access is a separate, explicit, narrowly scoped elevation flow and is never implied by `filesystem.user.full`.

## Access Model

### Resource References

Apps exchange opaque resource references rather than trusting paths as authority:

```js
{
  provider: "local",
  resourceId: "opaque-provider-id",
  displayName: "notes.md",
  kind: "file",
  grantId: "session-or-persistent-grant",
  permissions: ["read", "write"],
  revision: "provider-revision"
}
```

Display paths may be returned for user-facing trusted UI, especially the file manager, but authorization is based on the shell/provider grant and resource identity. App-supplied absolute paths are never sufficient authorization.

Grants are bound to `{uid, osSessionId, appId, profileId}` and may additionally be limited to a window instance. They declare provider, root/resource, allowed operations, persistence, and expiry. Persistent grants are visible and revocable in OS privacy/app settings.

### Capability Levels

1. **App-private storage**: every app can access only its own config/data/state/cache/runtime namespaces.
2. **User-selected resources**: ordinary apps receive read or read/write grants from trusted open/save/folder dialogs. Persistent selections behave like document-portal bookmarks.
3. **Declared roots**: an installed app may request a persistent directory grant such as a projects folder.
4. **Full user filesystem**: reserved for trusted built-in tools such as File Manager and, by separate process semantics, Terminal. It means the authenticated user's normal DAC access across the mounted namespace—not root access.
5. **Elevated operation**: a separate one-shot capability for a specific administrator action, target, and operation.

Text Editor uses selected-resource and recent persistent grants. Browser uses download/upload grants. File Manager receives `filesystem.user.full`. Terminal obtains filesystem access through its user-owned PTY process rather than a universal UI file API.

### Safe Local Path Resolution

The production Rust bridge opens provider roots as directory file descriptors and resolves untrusted relative names with Linux `openat2()` constraints such as `RESOLVE_BENEATH` or `RESOLVE_IN_ROOT` and `RESOLVE_NO_MAGICLINKS` where appropriate. This prevents traversal and `/proc` magic-link escapes without globally banning ordinary user symlinks. See the current [`openat2(2)` documentation](https://man7.org/linux/man-pages/man2/openat2.2.html). The first bridge revision canonicalizes the requested resource, verifies its root, and retains an already-open file descriptor for reads; descriptor-relative directory mutation remains a recorded hardening item before third-party grants are enabled.

The shell provider uses file-descriptor-relative operations, refuses device/special-file operations unless explicitly supported, applies atomic temp-file-plus-rename writes, preserves expected metadata where possible, and reports conflicts through revisions. Landlock can add defense in depth to helper processes, but it does not replace grants, Unix DAC, or safe path resolution ([Linux Landlock documentation](https://www.kernel.org/doc/html/latest/userspace-api/landlock.html)).

## Filesystem Control API

The framework exposes provider-neutral typed operations through `FileAccessRpc`; the local provider delegates native work to the shell bridge and never exposes a generic method name plus arbitrary arguments.

Core operations:

- `list`, `stat`, `resolve`, `watch`;
- `openRead`, `openWrite`, `commitWrite`;
- `createFile`, `createDirectory`;
- `copy`, `move`, `rename`, `trash`, `delete`;
- `setMetadata` for explicitly supported attributes;
- `requestOpenGrant`, `requestSaveGrant`, `requestDirectoryGrant`;
- `listProviders`, `listRoots`, `revokeGrant`.

Metadata and small bounded text may travel through RPC. Large local files use the shell's descriptor-backed custom URI stream; remote providers may use short-lived, single-purpose authenticated stream tokens. They are never base64-encoded into JSON RPC messages. Handles/tokens are bound to one operation, resource, app, user/window, and expiry or window lifetime.

Mutations return operation IDs. Long copy/move/trash operations publish progress through the existing event path and remain observable after the initiating window closes.

## Virtual Filesystem

The UI uses one provider-neutral resource API from the beginning, even though the first provider is local POSIX storage. This prevents File Manager and the super app from becoming path-only designs.

Initial providers:

- `local`: the user's POSIX-visible filesystem;
- `mounts`: discoverable removable, FUSE, and systemd-managed mounts;
- `trash`: freedesktop trash semantics;
- `recent`: state-backed recent resources;
- `search`: query-backed virtual result collections.

A future rclone integration will mount through FUSE and appear through `local`/`mounts`; it does not require a separate UI API. Future remote object, document-space, sandbox-space, and device providers implement the same resource operations where meaningful. Unsupported operations are advertised as provider capabilities, not discovered by failure.

This abstraction is a VFS service contract, not a second kernel filesystem. Providers may delegate to kernel mounts, portals, framework workspace spaces, or remote APIs.

## Interoperability With Portals

AppMageOS follows the XDG portal model for user-mediated grants. The standard FileChooser portal allows apps to request access outside their sandbox, and the Documents portal provides persistent, app-specific file/directory grants through a FUSE view ([FileChooser](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.FileChooser.html), [Documents](https://flatpak.github.io/xdg-desktop-portal/docs/doc-org.freedesktop.portal.Documents.html)).

The AppMageOS shell can initially implement its own trusted chooser for consistent web-native UI, but resource grants must map cleanly to XDG document portal IDs when opening files for Flatpak or other portal-aware applications. Do not invent path-only bookmarks that cannot interoperate with portals.

## App-Private Storage

Configuration, durable app data, restartable state, disposable cache, and login-lifetime runtime files have different retention and backup rules. They use the [XDG Base Directory specification](https://specifications.freedesktop.org/basedir-spec/latest/):

```text
$XDG_CONFIG_HOME/appmage/apps/<app-id>/
  settings.json                         user preferences

$XDG_DATA_HOME/appmage/apps/<app-id>/profiles/<profile-id>/
  data/                                 durable user/app data
  blobs/                                app-owned durable binary objects

$XDG_STATE_HOME/appmage/apps/<app-id>/profiles/<profile-id>/
  state.sqlite3                         tabs, windows, history, layout, recents
  recovery/                             crash-recovery drafts and journals
  logs/                                 bounded user-level app logs

$XDG_CACHE_HOME/appmage/apps/<app-id>/profiles/<profile-id>/
  ...                                   thumbnails, indexes, disposable caches

$XDG_RUNTIME_DIR/appmage/apps/<app-id>/<window-instance-id>/
  ...                                   sockets, locks, transient handles
```

Default XDG locations are `~/.config`, `~/.local/share`, `~/.local/state`, `~/.cache`, and `/run/user/$UID`. On AppMageOS the session sets them from the resolver instead: `XDG_CACHE_HOME` is `/var/cache/appmage/users/<uid>`, never in the home, and var-layout accounts keep config, data and state in `/var/lib/appmage/users/<uid>` ([where things live](../storage/user-home-persistence.md#0-where-things-live-the-one-table)). Apps must use the variables, never `~/.cache`. Runtime files never carry durable state because the runtime directory is removed on logout/reboot.

Secrets, cookies requiring protected handling, tokens, and credentials are not config/state values. They use the OS keyring/secret service; storage records only opaque secret references.

## Generic App Storage Service

`AppStorageService` and `AppStorageRpc` provide app-private storage independently of file-resource grants. The server derives `appId` and user identity from the authenticated session; clients cannot select another app's namespace.

The service provides:

- versioned settings through the configuration service;
- transactional key/value and collection state backed by per-app/profile SQLite;
- durable blob storage under the data namespace;
- recovery draft APIs with atomic checkpoints;
- cache entries with size/age eviction;
- schema versions and app-provided migrations;
- compare-and-swap/revision support for concurrent windows;
- quotas, usage reporting, change events, export, reset, and uninstall cleanup.

Generic tab/window/session state uses the state database. App-specific runtime models may define their own tables through registered migrations, but apps do not receive a raw path to another app's database. SQLite keeps the OS profile independent of Redis, MongoDB, or Qdrant.

The existing `OSConfigurationService` remains for OS-wide settings. It must gain app-scoped names and atomic writes or delegate app preferences to `AppStorageService`; arbitrary clients must not overwrite unrelated settings categories by guessing a name.

## Data Lifecycle

| Class | Survives restart | Backed up/synced | Safe to delete | Example |
| --- | --- | --- | --- | --- |
| Config | Yes | Yes | No | startup behavior, theme preference override |
| Data | Yes | Yes | No | file favorites/bookmarks, browser profile data, app-created durable objects |
| State | Yes | Optional | Usually | open tabs, recents, panel layout, recovery journal |
| Cache | No guarantee | No | Yes | thumbnails, search indexes |
| Runtime | Login only | No | Yes after process/logout | sockets, locks, stream tokens |
| Secret | Yes | Keyring policy | No | credentials, refresh tokens |

Uninstall prompts before removing durable data. Reset-state does not remove user data or settings. Clear-cache is always non-destructive. Private browser profiles use ephemeral runtime storage and never enter durable session restoration.

## First Implementation Target

Implement and drill down **File Manager** first. It exercises the broadest contract: full user access, local roots, mounts, directory watching, metadata, streaming, mutations, trash, long-running operations, grants to other apps, and future VFS providers. Text Editor should follow immediately to validate user-selected persistent grants and atomic writes. Browser and Terminal are poor first validators: Browser primarily tests download/upload grants, while Terminal accesses files through its PTY process.

## Required Implementation Order

1. Keep filesystem authority in the per-user Rust shell and define the WebView/app capability contract.
2. Implement resource/grant schemas and the local provider with safe descriptor-relative path handling.
3. Implement `FileAccessRpc`, stream tokens, progress events, and trusted open/save/folder dialogs.
4. Implement XDG app directories and SQLite-backed `AppStorageService`.
5. Build File Manager against provider-neutral APIs.
6. Add portal interoperability, mounts/trash/recent/search providers, and defense-in-depth sandboxing.
