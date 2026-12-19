---
title: App Registry And Launcher
description: XDG-first app discovery and Ubuntu-style app launcher for AppMageOS.
status: active
date: 2026-08-11
guide: architecture
version: 0.1.0
last_updated: 2026-08-16
maturity: preview
---

# App Registry And Launcher

## Purpose

Provide the application model consumed by the launcher, dock, settings, default app chooser, and app center. It must use standards first so native apps, Flatpaks, Snaps, Windows apps, Android apps, and AppMage web apps can coexist.

## Framework Starting Point

- Component: `AppLauncher`
- Service: `DesktopAppRegistryService`
- RPC: `DesktopAppRegistryRpc`
- Schema: `DesktopAppEntry`

## Discovery Sources

- `/usr/share/applications`
- `/usr/local/share/applications`
- `~/.local/share/applications`
- Flatpak exported `.desktop` entries.
- Snap exported `.desktop` entries where present.
- AppMage generated desktop entries for web apps, WinPodX apps, Waydroid apps, and built-ins.
- MIME associations through `mimeapps.list`.
- AppStream metadata later.

## Icon Contract

- Every application provider publishes either an XDG icon name, an absolute local image path, or an HTTP(S) catalog image URL in the same `icon` field.
- Android prefers Waydroid's locally exported package image in both running and stopped inventory paths and uses catalog metadata only as a fallback. Windows prefers a bounded, once-per-session lookup of an installed prefix-local ICO and then falls back to catalog metadata. Runtime-local images remain usable offline and across catalog URL changes.
- Launcher, dock, and window surfaces always request `/assets/icons?name=...`; they never fetch catalog URLs independently.
- `IconService` resolves XDG and Flatpak exports, caches remote provider images on disk, coalesces simultaneous requests, and briefly caches misses. This gives every provider one resolution path and prevents duplicate network requests during shell rendering.
- An OS rebuild carries this resolver and the provider integration from source. Installed application metadata and downloaded icon caches remain per-user runtime data rather than image contents.

## Native Window Identity And Decoration

- Provider records carry native compositor aliases in addition to the stable catalog ID. For Wine this includes the executable basename (for example `notepad++.exe`), allowing Wayfire window state to reconcile back to `notepad-plus-plus` instead of creating a second generic dock item.
- Existing dock buttons replace their image when richer provider metadata arrives; a fallback rendered during startup is not permanently retained.
- Android, Flatpak, and Wine application surfaces use targeted Wayfire server-side decoration rules. Web-native AppMage applications retain their own client-side window chrome and must not receive a second compositor title bar.
- The server decoration title bar has a non-zero interaction area so minimize, maximize, move, and close remain compositor-owned and usable.
- Before launching Android, the runtime compares the active compositor socket with the Wayland display stored inside the running Waydroid container. A stale container is restarted onto the active display rather than accepting the misleading display reported by the caller environment.

## Window instance policy

Every component app declares a launch policy in the registry. `singleton` is
the standard for control-plane applications such as Task Manager, Settings, and
App Center: the registry derives one stable native window ID and every launch,
including a nominal “new” intent, presents that existing window. `shared`
reuses a default window but may honor an explicit new-window intent. Apps with
no policy receive a fresh instance. Launchers, widgets, applets, shortcuts, and
automation must call `DesktopAppRegistryRpc.launchApp`; they must not recreate
instance policy client-side.

## MVP

- Parse a curated built-in app registry.
- Parse basic `.desktop` fields: `Name`, `Icon`, `Exec`, `Type`, `Categories`, `Actions`, `MimeType`, `NoDisplay`, `Hidden`.
- Render search and category grid inspired by Ubuntu app overview.
- Launch built-in framework components.
- Launch native apps through host RPC.

## Later

- App actions.
- Recent apps.
- Fuzzy search.
- AppStream metadata.
- Default app chooser integration.
- Per-app permissions and sandbox metadata.
