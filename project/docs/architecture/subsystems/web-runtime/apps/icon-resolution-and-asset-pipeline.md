---
title: Application Icon Resolution and Asset Pipeline Architecture
description: End-to-end specification for app icon storage, XDG integration, IconService resolution, HTTP proxying, sync automation, and client UI rendering in AppMageOS.
guide: architecture
version: 1.0.0
last_updated: 2026-08-25
maturity: preview
---

# Application Icon Resolution & Asset Pipeline Architecture

## 1. Overview & Architectural Pipeline

AppMageOS provides unified icon rendering across all desktop surfaces:
- **Application Launcher** (`OsAppLauncher.js`)
- **Desktop Dock & Panel Applets** (`OsDesktopDock.js`, `WindowControlsApplet.js`)
- **Desktop Canvas & File Manager** (`OsDesktopCanvas.js`, `OsFileManagerApp.js`)
- **App Center & Settings Panels** (`OsAppCenterApp.js`, `LauncherAppsPanel.js`, `DefaultAppsPanel.js`)
- **Task Manager & System Monitor** (`OsTaskManagerApp.js`, `OsSystemMonitorApp.js`)

To ensure high visual fidelity, seamless dark/light theme integration, and zero network lag in WebKitGTK surfaces, icons follow a multi-stage resolution pipeline:

```text
┌────────────────────────────────────────────────────────┐
│ App Definition                                         │
│ • DesktopAppRegistryService (BUILTIN_APPS)             │
│ • XDG .desktop (mkosi.extra/usr/share/applications/)   │
│ • Flatpak / OCI / Native Manifests                     │
└──────────────────────────┬─────────────────────────────┘
                           │ declares icon: "appmage-<name>"
                           ▼
┌────────────────────────────────────────────────────────┐
│ Asset Deployment & Filesystem Storage                  │
│ • SVG Vector Assets:                                   │
│   /usr/share/icons/hicolor/scalable/apps/*.svg         │
│ • Raster PNG Fallbacks:                                │
│   /usr/share/icons/hicolor/256x256/apps/*.png          │
│ • System Fallbacks:                                    │
│   /usr/share/icons/Adwaita/ & /usr/share/pixmaps/      │
└──────────────────────────┬─────────────────────────────┘
                           │ resolved on-demand
                           ▼
┌────────────────────────────────────────────────────────┐
│ Backend: IconService (system-ui-server)                │
│ • Resolves name -> disk path                           │
│ • Dispatches HTTP GET /assets/icons?name=<iconName>    │
│ • Serves file with Cache-Control: public, max-age=86400│
│ • Fallback to /assets/icons?name=application-x-exec    │
└──────────────────────────┬─────────────────────────────┘
                           │ fetched via HTTP/IPC
                           ▼
┌────────────────────────────────────────────────────────┐
│ Frontend UI Components                                 │
│ • Dock: <img class="dock-icon-image" src="..." />      │
│ • Launcher: <img class="app-icon-image" src="..." />   │
│ • Handles inline SVG or <img> with error fallback      │
└────────────────────────────────────────────────────────┘
```

---

## 2. The 7-Step Checklist for New Built-in Apps

When creating or modifying a built-in application in AppMageOS, **all 7 steps must be followed**:

### Step 1: Create Scalable SVG Icon
Place a high-quality SVG vector icon under:
```text
mkosi.extra/usr/share/icons/hicolor/scalable/apps/appmage-<appname>.svg
```
- Standard canvas size: `24x24`, `32x32`, `48x48`, or `512x512` viewport.
- Scalable vectors only; do not embed base64 raster blobs in SVGs.

### Step 2: Create XDG `.desktop` File
Place the desktop entry under:
```text
mkosi.extra/usr/share/applications/org.appmage.<AppName>.desktop
```
Specify the icon name **without file extension**:
```ini
[Desktop Entry]
Name=Contacts
Exec=/usr/bin/os-app-launch org.appmage.Contacts %U
Icon=appmage-contacts
Type=Application
Categories=Office;ContactManagement;
MimeType=text/vcard;text/x-vcard;
```

### Step 3: Register in `DesktopAppRegistryService.js` (Optional if standard)
Built-in applications in AppMageOS follow the standard naming convention:
- App ID: `org.appmage.<AppName>`
- Default Icon: `appmage-<appname>` (derived automatically via `DesktopAppRegistryService.getAppDefaultIcon(appId)`)

If adding custom routes, permissions, window policies, or MIME types, add the entry to `BUILTIN_APPS` in:
`subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopAppRegistryService.js`
```javascript
{
  id: "org.appmage.Contacts",
  name: "Contacts",
  icon: "appmage-contacts",
  category: "Office",
  launchMode: "component",
  component: "OsContactsApp",
  route: "/contacts",
  pinned: true,
  launchPolicy: "singleton",
  width: 1060,
  height: 720,
  mimeTypes: ["text/vcard", "text/x-vcard"]
}
```
*Note*: `icon` is resolved automatically from the XDG `.desktop` file (`Icon=...`). If omitted or left as default, `DesktopAppRegistryService` automatically defaults to `appmage-${appName.toLowerCase()}`.

### Step 4: Generic Resolution Across Services (No Hardcoded Tables)
Services such as `AppCenterService` dynamically resolve icons using the `org.appmage.*` convention (`appmage-${appId.slice(12).toLowerCase()}`). No manual icon maps or hardcoded tables exist.

### Step 5: Default Pinned Dock List (if applicable)
If the app is pinned to the dock by default on new user profiles, its ID is included in `DEFAULT_PINNED_IDS` in `OsDesktopDock.js`:
```javascript
const DEFAULT_PINNED_IDS = [
  "org.appmage.Browser",
  "org.appmage.Mail",
  "org.appmage.Terminal",
  "org.appmage.Files",
  "org.appmage.Contacts",
  "org.appmage.TextEditor",
  "org.appmage.Office"
];
```
Dock items automatically resolve their live labels and SVG icons from `DesktopAppRegistryRpc.listApps()`.

### Step 6: Add to Live Sync Allowlist
Add the icon filename and desktop file to `scripts/sync-all.sh`:
```bash
for icon in ... appmage-browser.svg appmage-contacts.svg; do
  ...
done
```
This ensures `just sync` and `just sync -a` push the asset to the live guest VM and update the icon cache via `gtk-update-icon-cache`.

### Step 7: Build & Packaging Verification
Ensure `mkosi.extra` includes the file so that `just build-os` bundles the icon into production immutable EROFS roots and development ext4 images automatically.

---

## 3. Runtime Resolution Mechanics (`IconService.js`)

`IconService` handles the HTTP endpoint:
```text
GET /assets/icons?name=<iconName>
```

### Path Precedence
`IconService` scans icon themes in order:
1. `Adwaita`
2. `hicolor`

Across search paths:
1. `/usr/share/icons`
2. `/usr/local/share/icons`
3. `/usr/share/pixmaps`
4. `/usr/local/share/pixmaps`
5. `~/.local/share/icons`
6. `/var/lib/flatpak/exports/share/icons`
7. `/var/lib/appmage/users/<uid>/data/flatpak/exports/share/icons`

### Caching Strategy
- **Memory Cache (`this.iconCache`)**: Successful disk lookups are cached in memory for sub-millisecond responses on recurring requests.
- **Negative Cache (`this.missingIcons`)**: Missing icons are throttled with a 5-second backoff to prevent CPU spin from repeated failed lookups.
- **HTTP Cache**: Responses send `Cache-Control: public, max-age=86400` so WebKitGTK and browser processes avoid redundant network/IPC requests.

---

## 4. Frontend Rendering Standard

Client components must consistently render icons using the `/assets/icons` endpoint with an explicit executable fallback:

```javascript
renderAppIcon(app, size = 24) {
  const icon = app.icon || "app";
  const src = `/assets/icons?name=${encodeURIComponent(icon)}`;
  return `<img class="dock-icon-image" src="${src}" alt="" style="width:${size}px;height:${size}px;object-fit:contain" onerror="
    this.onerror = null;
    this.src = '/assets/icons?name=application-x-executable';
  ">`;
}
```

This prevents broken image icons across all desktop surfaces.
