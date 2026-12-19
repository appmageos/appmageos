---
title: Desktop Plugin Architecture
description: Framework plugin structure for AppMageOS desktop, login, lock screen, shell services, and built-in OS apps.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-12-16
maturity: concept
---

# Desktop Plugin Architecture

## Goal

The desktop plugin is the OS-specific framework extension that turns a normal AppBuilder app into the AppMageOS shell. It should keep OS functionality modular while preserving the framework's app, service, RPC, component, and plugin conventions.

The plugin must support:

- Login shell UI.
- Lock screen UI.
- Desktop root canvas.
- Launcher and app search.
- Dock/panel/task switching.
- Quick settings, calendar, notifications, and session controls.
- Built-in web OS apps.
- Native app registration and launch through standards-compliant Linux metadata.
- Future AI features without making AI mandatory for boot or login.

## Package Shape

The desktop plugin should be created under:

```text
subsystems/web-runtime/apps/desktop-plugin
```

Initial structure:

```text
desktop-plugin/
  package.json
  plugin-init.js
  src/client/components/
  src/client/ui/
  src/server/services/
  src/server/rpc/
  src/common/schemas/
```

`package.json` should follow the billing plugin model:

```json
{
  "name": "@appmage/desktop-plugin",
  "version": "0.1.0",
  "type": "module",
  "main": "plugin-init.js",
  "dependencies": {
    "@magictech/appbuilder-framework": "file:<relative path to the framework checkout>"
  }
}
```

The relative path must be verified when scaffolding because the final OS build path may differ from the local development path.

## Plugin Initialization

The plugin entry point follows the framework contract:

```js
export async function initializePlugin(appServer, pluginConfig) {
  const log = appServer.getLogger().getLogger("plugin", "DesktopInit");
  log.info("Initializing @appmage/desktop-plugin");

  const serviceManager = appServer.serviceManager;
  await serviceManager.getService("DesktopAppRegistryService");
  await serviceManager.getService("DesktopSessionService");

  appServer.getEventManager().local.on("APP_INITIALIZED", async () => {
    const appRegistry = await appServer.getService("DesktopAppRegistryService");
    await appRegistry.refresh();
  });
}
```

Services should be lazy-loaded through `serviceManager.getService(...)` rather than manually constructing classes. This preserves hot reload and framework lifecycle behavior.

OS-prefixed wrapper components such as `OsDesktopDock` may import shared implementations such as `DesktopDock`. During development the plugin emits wrapper reload aliases when the shared implementation changes, because the framework reload event is based on the edited file basename while the mounted instance uses the OS-prefixed component type.

## Core Services

### DesktopAppRegistryService

Responsibilities:

- Read XDG `.desktop` entries from standard locations.
- Read Flatpak and Snap exported `.desktop` entries when present.
- Generate synthetic `.desktop` entries for WinPodX, Waydroid, web apps, and AppMage-built apps.
- Parse categories, names, icons, actions, exec lines, MIME associations, and startup WM class/app IDs.
- Merge AppMage overlay metadata for pinning, permissions, launch mode, and window preferences.
- Expose a normalized launcher model to the UI.
- Launch native apps in the active graphical session environment. The framework desktop service can run as a system service for login availability, so native launch commands must set `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY`, `DBUS_SESSION_BUS_ADDRESS`, and the session user rather than inheriting the service environment blindly.

Standards-first app discovery is required. AppMage metadata extends, but does not replace, XDG application registration.

### DesktopWindowService

Responsibilities:

- Maintain the shell-visible window model.
- Track framework web apps, iframe-hosted components, native Wayland apps, Flatpak/Snap apps, Windows apps, and Android apps.
- Native Wayland windows are tracked through the shell-side `zwlr_foreign_toplevel_manager_v1` bridge. The bridge publishes compositor toplevel snapshots over localhost and accepts activate, minimize, maximize, fullscreen, and close actions.
- Built-in apps that must stack above native clients should run as compositor-managed shell app windows, not DOM windows embedded inside the wallpaper/background surface. Settings uses this route-backed shell app path.
- Launcher, quick settings, notification center, and other transient shell overlays must move to a dedicated layer-shell top/overlay surface. CSS z-index inside the background desktop surface cannot raise those overlays above Firefox or any other native toplevel.
- The desktop layer uses layer-shell keyboard mode `OnDemand` so the web shell can receive app-level shortcuts when focused without globally stealing input from native windows. Truly global shortcuts must be mirrored into compositor configuration or handled by a portal/compositor bridge.
- Expose launched/running/active/minimized/attention states for dock and task switcher.
- Provide actions for activate, minimize, maximize, close, pin, unpin, and always-on-top where compositor support exists.

The actual compositor/toplevel state comes from the native shell bridge. The service should model state and dispatch actions, not directly implement Wayland protocols in JS.

### DesktopSessionService

Responsibilities:

- Provide login, lock, logout, shutdown, reboot, suspend, and session-switch actions.
- Bridge to the Rust shell/greetd/PAM path where privileged behavior is required.
- Keep login and lock UI logic framework-compatible while avoiding SaaS auth assumptions.

### WallpaperService

Responsibilities:

- Manage local wallpapers and opt-in rotating backgrounds (Wallhaven, Bing, NASA, Lorem Picsum, a folder).
- Support a shared login, lock, and desktop wallpaper policy.
- The default is our own bundled picture, fixed (`DEFAULT_WALLPAPER_CONFIG`, type `image`): a fresh
  system (live session, greeter, lock, desktop) fetches no wallpaper from any host. Online rotation
  runs only after a person turns it on; it changes the picture at most once a day
  (`MIN_ROTATION_MS`, the only intervals Settings offers) and asks for safe-for-work pictures only.
- Persist the selected wallpaper metadata under an AppMage-owned state path and keep the last picture when a download fails or the network is offline.
- Expose preview, next, previous and favorite controls.

#### Default wallpaper (bundled)

- One directory holds the default theme's wallpaper set: `/usr/share/backgrounds/appmage/`
  (`mkosi.extra/usr/share/backgrounds/appmage/`, synced by `just sync`). It is meant to become the
  default theme's wallpaper set; no theme mechanism reads it yet.
- The default picture is `appmage-default.webp` in that directory
  (`DEFAULT_WALLPAPER_FILE` in `system-ui-server/src/server/helpers/default-wallpaper.js`).
  Every surface asks for the local URL `/assets/wallpaper.jpg`; `OSDesktopInitService` serves the
  first bundled file that exists: the set's default, then the older flat
  `/usr/share/backgrounds/default.jpg`/`.png`. Pictures are sent with their real `Content-Type`
  (sniffed from the file, since the cached `current-*-wallpaper.jpg` keeps a `.jpg` name).
- To install a new default: copy the chosen 3840x2160 WebP to
  `mkosi.extra/usr/share/backgrounds/appmage/appmage-default.webp` and `git add` it. For a JPEG,
  also change the one `DEFAULT_WALLPAPER_FILE` line to `appmage-default.jpg`. Keep it under ~2 MB,
  abstract, with calm areas on the left (desktop icons) and along the top (panel), and record the
  picture's origin and licence in the commit.
- `tests/default-wallpaper-offline.test.js` checks that no default names a remote picture, that a
  fresh user shows the bundled file with zero network requests, and that the routes serve it.

### NotificationService Adapter

Responsibilities:

- Use framework notification primitives where useful.
- Bridge Linux notifications to the desktop notification center.
- Persist notification state only where appropriate.
- Support quick actions, grouping, clearing, Do Not Disturb, and app-level notification settings.

### SettingsService

Responsibilities:

- Provide settings schemas and values for appearance, panel, dock, keyboard, shortcuts, power, displays, network, Bluetooth, privacy, users, apps, default apps, and file associations.
- Delegate host operations to systemd, NetworkManager/systemd-networkd, BlueZ, UPower, PipeWire, and portal-compatible services as the OS architecture finalizes.

## Core Components

Initial components should extend framework `ComponentBase`:

- `DesktopRoot`
- `LoginShell`
- `LockScreen`
- `DesktopPanel`
- `DesktopDock`
- `AppLauncher`
- `TaskSwitcher`
- `QuickSettings`
- `NotificationCenter`
- `CalendarPanel`
- `DesktopContextMenu`
- `WindowFrame`
- `AppHost`
- `SettingsShell`

Components must use framework client standards:

- `this.t()` for user-visible strings.
- `this.html`/sanitization helpers for templates.
- `--ab-*` tokens for interaction states, focus rings, border radii, font sizes, shadows, and transitions where framework CSS is active.
- `:focus-visible` rings for keyboard users.
- No unvalidated `innerHTML` with user content.

## Built-In App Hosting

Small OS utilities can run as components inside the desktop DOM. Larger tools can run in an isolated `AppHost` iframe or separate WebKit window depending on complexity, security, and performance.

Default launch modes:

- `component`: simple shell-integrated tools such as calendar popover or quick settings.
- `window-component`: framework component inside a movable desktop window.
- `iframe`: complex web app that benefits from isolation.
- `webview`: separate WebKit surface created by the native shell.
- `native`: XDG/Flatpak/Snap/WinPodX/Waydroid process launched outside the desktop DOM.

## App Metadata Overlay

Standard `.desktop` files remain the base registry. AppMage adds optional overlay metadata:

```json
{
  "id": "org.appmage.Files",
  "desktopFile": "org.appmage.Files.desktop",
  "launchMode": "window-component",
  "component": "FileManagerApp",
  "pinnable": true,
  "defaultPinned": true,
  "permissions": ["files.home.read", "files.home.write"],
  "window": {
    "defaultWidth": 1100,
    "defaultHeight": 720,
    "minWidth": 720,
    "minHeight": 480
  }
}
```

Overlay data should live in an AppMage-owned directory and be generated for built-in web apps during packaging.

## Phase Boundary

This plugin should not initially implement every desktop app. It should first provide the shell and registration model so later apps can be added consistently.

Phase 1:

- Framework app boot.
- Login shell.
- Lock shell.
- Desktop root.
- Panel/dock/launcher.
- XDG app registry.
- Native app launching.
- Quick settings/calendar/notification shell surfaces.

Phase 2:

- File manager.
- Terminal.
- Process manager and monitoring widgets.

## Desktop Canvas Contract

The desktop canvas reflects the real `~/Desktop` directory. File Manager drops copy by default and move while Shift is held; items already in the Desktop directory are repositioned without duplicating files. Opening a file uses the registered default-application router, while opening a directory launches Files with that path. A directory watch refreshes icons only after filesystem changes are committed.

Application drops create virtual launchers in the per-user `desktop-canvas` settings. Widgets, positions, sticky notes, favorites, and launchers use the same persisted settings document with local storage serving only as the immediate cache. Desktop items are always movable, snap to an 8-pixel grid, and are placed in the nearest free cell inside the effective panel-aware work area without overlapping icons, widgets, or visible panels. Movement uses pointer capture on desktop-owned items so native/inter-application drag does not steal the gesture. Icons open on double-click. The desktop canvas must not create inline context menus; empty-desktop, icon, and widget actions are routed through the shared `DesktopWindowRpc`/`OsContextMenu` overlay menu. The main desktop menu exposes Refresh Desktop, Align Icons, Manage Widgets, background, display, and lock actions in that order; item menus provide opening, configuration, hiding/removing shortcuts, and moving real files to Trash. Drag-to-delete and icon groups are intentionally not part of the current interaction model. Cross-sandbox transfers must use the `org.freedesktop.portal.FileTransfer` MIME contract rather than exposing host paths to sandboxed applications.

New profiles receive a deliberately small, translucent starter layout (clock and welcome sticky note). The empty-desktop context menu opens a persistent widget gallery that supports adding multiple instances and shortlisting favorites. Every widget has common preset-size and transparency configuration, with widget-specific extensions. The gallery provides clock, calendar, multi-time-zone, weather, news, system status, and sticky-note widgets. A notes widget can contain multiple independently titled, colored, free-form/checklist sticky notes with persisted content.
- Settings center.
- App center.
- Text editor.
- Screenshot tool.
- Clipboard and keyring UI.

Phase 3:

- PDF viewer.
- Image editor.
- Video player.
- Default app chooser.
- Advanced window management.
- AI-assisted desktop features.
