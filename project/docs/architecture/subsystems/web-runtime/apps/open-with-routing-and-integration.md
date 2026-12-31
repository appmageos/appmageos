---
title: Open With Routing and Integration
status: active
date: 2026-06-25
description: Technical preview documentation for Open With Routing and Integration.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: concept
---

# Open With Routing and Integration

This document outlines the architecture, routing, and permission constraints of the default "Open With" application (`org.appmage.OpenWith`) and detail the double-gate configuration pattern required when adding new SPA page routes to AppMageOS. It also covers the custom window sizing pattern and upgrades recently applied to the File Manager.

---

## 1. The "Open With" Application Architecture

The `org.appmage.OpenWith` application allows users to open files with compatible applications and manage their default associations (persisting them in `mimeapps.list`).

- **Entry Point / SPA Route**: `/open-with`
- **Layout Definition**: `subsystems/web-runtime/apps/open-with/src/client/open-with-layout.js`
- **Client App Component**: `subsystems/web-runtime/apps/open-with/src/client/components/OsOpenWithApp.js`
- **Launch Parameters**:
  - `file`: Path to target file.
  - `tab`: (Optional) Launch directly to the `"default"` tab to manage defaults instead of a standard launch selection.

### File type to app resolution (2026-12-17)

One resolver answers "which apps open this type, and which one by default":
`DesktopAppRegistryService.fileHandlers(mimeType)`, built on
`server/desktop/MimeHandlers.js`. `openFile` (double-click, Open File),
`getAssociationsForFile` (this chooser, Files' split button) and
`setFileAssociation` ("Always open") all use it, so they cannot disagree.

- **MIME lineage, not exact matches.** `FileTypes.mimeLineage(type)` lists the
  type, its aliases and every parent, nearest first, like shared-mime-info's
  `sub-class-of`: any `text/*` is a kind of `text/plain`, `+xml`/`+json`/`+yaml`
  suffixes add `application/xml|json|yaml`, and an explicit table covers the
  `application/*` text types (JSON, YAML, TOML, SQL, shell, `.desktop`, ...). The
  server adds the system database (`/usr/share/mime/subclasses`, `aliases`) when
  present. `application/octet-stream` is never an ancestor.
- **Ranking.** An app matches at the distance of the nearest lineage entry it
  declares. Handlers sort by distance, then the built-in app whose own manifest
  declares that type (`ownDefaultFor`), then other built-in apps, then the rest.
- **Default.** The person's saved choice for the type or its nearest ancestor
  (`desktop.associations`), if that app opens the type; else the best handler. A
  saved app that cannot open the type is ignored, never reported as the default.
- **Always open.** Accepted only for an app in the type's handler list (so a
  `.log` can be remembered for the Text Editor). The chooser refuses an app from
  More apps before anything opens; the 2026-12-17 failure (file opened, the save
  was refused with `MIME_NOT_SUPPORTED`, the chooser stayed open silently, and the
  next open asked again) cannot recur.
- **More apps** (`otherApps`) are apps that take a file (`MimeType=` or a
  `%f/%F/%u/%U` field code) and do not declare the type; never App Center,
  Settings or the Assistant.
- **An app declares only what it opens.** Office is not the app for a format it
  can't open; the list is its own (`office/src/client/core/OfficeFormats.js`,
  `opens: false`). Its manifest and desktop entry must agree with it
  (`tests/open-with-associations.test.js`).
- **No app for the type.** `openFile` shows the chooser and answers
  `NO_APP_FOR_FILE_TYPE`. For office documents, `suggestedApp`
  (`server/desktop/SuggestedApps.js`) names LibreOffice and its page in App
  Center; the chooser, Office's page about a file it can't show and the Assistant
  all use that one answer. The button only opens App Center's details, with the
  size. The person installs there, with the usual approval. Once it is installed,
  the file opens in it.
- **Office documents are not archives.** The system database makes `.odt` and
  `.pptx` kinds of `application/zip`. `mimeLineage` leaves that parent out for
  office documents, so they never open in Files as a folder of parts.
- **Preview.** Files previews any type whose lineage reaches `text/plain` (and
  files with no extension that are not binary) as text, reading only the first
  256 KB with a byte range.
- **Window.** The chooser is an `OsAppShellBase` `dialog: true` window: close is
  its only window button, no app menu, no resize edges, no maximize on
  double-click. Its heading (file icon, name, type and folder) sits in the
  window bar beside Close (`setDialogHeader`), and the window is as tall as its
  content (`fitDialogToContent`, 260 to 680 px, never taller than the screen),
  growing when "More apps" opens. Component windows have no parent-window
  (transient) placement, so the registry passes the window in front when the
  chooser opens (`openerView`/`openerWindow`) and the chooser centres itself over
  it once with `DesktopWindowRpc.placeWindow`, kept on that screen. Without an
  opener the compositor places it.

Tests: `system-ui-server/tests/open-with-associations.test.js` (31 files to the
expected app, "Always open" round trip), `open-with/tests/open-with-agent-control.test.js`,
`files/tests/files-text-preview.test.js`, `settings/tests/default-apps-saved-choices.test.js`.

---

## 2. The Double-Gate Routing & Permission Pattern

Any new system application route or SPA page path (e.g., `/open-with`, `/files`) MUST pass through two independent authorization gates before it can render properly:

```
                  Client Request (e.g., /open-with)
                                │
                                ▼
 ┌─────────────────────────────────────────────────────────────┐
 │ GATE 1: Gateway Server SPA Matcher (GatewayServer.js)       │
 │ Checks: url.pathname is in the list of recognized SPA pages  │
 └──────────────────────────────┬──────────────────────────────┘
                                │
                        Matches?├────────────────► [No] ─► Serves HTTP 404
                                │                          (Renders "not found" text)
                               ▼ [Yes]
 ┌─────────────────────────────────────────────────────────────┐
 │ GATE 2: User Role Authorization Gate (osUser.js)            │
 │ Checks: Requested route is listed in authorized `routes`    │
 └──────────────────────────────┬──────────────────────────────┘
                                │
                     Permitted? ├────────────────► [No] ─► Redirects/intercepts
                                │                          (Fails to load or loads error page)
                               ▼ [Yes]
                 Loads index.html & renders SPA
```

### Gate 1: The SPA Routing Gate (Gateway Server)
*   **File**: `subsystems/web-runtime/apps/user-session-server/src/gateway/GatewayServer.js`
*   **Action**: The `isPage` filter determines whether a GET request is requesting a client-side SPA view or static assets.
*   **Correction Pattern**: Any new path must be registered in the SPA page matcher expression:
    ```javascript
    const isPage = url.pathname === "/" ||
                   url.pathname === "/open-with" || url.pathname.startsWith("/open-with/") ||
                   // ... other SPA page routes
    ```
    If omitted, the Gateway Server returns a raw HTTP 404 string (`"not found"`), causing GDK to layout a 0x0 window with transparent background and no UI.

### Gate 2: The Role Permission Gate (Role Manager)
*   **Files**:
    - osUser.js (Active Dev System) (`subsystems/web-runtime/apps/system-ui-server/src/server/roles/osUser.js`)
    - `subsystems/web-runtime/apps/system-ui-server/src/server/roles/osUser.js`
*   **Action**: Determines whether the active user session has permission to load/view the specified page route.
*   **Correction Pattern**: Add the path to the permitted `routes` array:
    ```javascript
    routes: ["/", "/desktop", "/settings", "/terminal", "/lock", "/files", "/open-with"]
    ```
    If omitted, the client-side router redirects the user session away to `/error/unauthorized`.

---

## 3. Application Window Sizing Pattern

To avoid forcing every component-based native window to launch at standard full-HD/large dimensions, the AppMageOS launcher supports custom default sizing:

1.  **Registry Sizing Properties**:
    Under `BUILTIN_APPS` in `subsystems/web-runtime/apps/system-ui-server/src/server/services/DesktopAppRegistryService.js`, you can define standard `width` and `height` properties:
    ```javascript
    {
      id: "org.appmage.OpenWith",
      name: "Open With",
      launchMode: "component",
      component: "OsOpenWithApp",
      route: "/open-with",
      width: 560,
      height: 440
    }
    ```
2.  **Launch Event Propagation**:
    The launch service extracts these properties from the app registry and attaches them to the emitted `desktop-launch-app` socket/RPC envelope.
3.  **Shell Window Creation**:
    In `subsystems/web-runtime/apps/desktop-shell/src/client/components/desktop/OsDesktopRoot.js`, the `openApp` handler forwards the dynamic `width` and `height` to the `OsWindowManager.createWindow` call:
    ```javascript
    OsWindowManager.createWindow({
      id: winInstanceId,
      appId: id,
      width: defaultWidth || 1080,
      height: defaultHeight || 720,
      // ...
    });
    ```

---

## 4. File Manager Upgrades & UX Features

Recent features and design patterns introduced to enhance the Files app (`org.appmage.Files`) layout and visuals:

### A. Click-Outside Selection Clearing
- Clicking empty background areas or white-space in the file list or grid unselects all active files.
- The window-wide click handler in `subsystems/web-runtime/apps/files/src/client/components/FileBrowser.js` explicitly avoids clearing selection when clicking interactive elements (e.g. sidebar tabs, checkboxes, context menus, buttons, or scrollbars) to prevent interrupting active operations.

### B. Preview Panel Actions (Split Button & Dropdown)
- Replaced the standalone **Open With** button with a premium split-button layout.
- The main button launches the default associated application directly.
- The dropdown chevron lists recommended alternative apps, an option to launch the **Other Application...** dialog, and a quick link to set defaults.

### C. Advanced File Metadata Grid
- Fetches detailed system file metadata dynamically via `FileManagerRpc.getFileMetadata`.
- Renders file properties (permissions, size, owner, modification time) and media details (resolution, duration, video/audio codecs, and bitrate) inside a compact glassmorphic grid.

### D. Animated Task Runner Badge
- The active running background task indicator (clock icon) features an elegant pulsating CSS animation (`pulse-accent` keyframe) that cycles background borders and glow shadows dynamically using the system accent color.

## Opening from other programs

Programs outside the shell (`xdg-open`, the desktop portals, native apps) start a system app by its desktop entry in
`/usr/share/applications`. Most entries run `/usr/bin/os-app-launch <app id>`, which asks the person's session server to open
the app (`DesktopAppRegistryRpc.launchApp`) with their own rights and without a shell. The Browser takes `http`, `https` and
`file` addresses, so an HTML file from another program opens there. Every other app takes files and folders on this
computer. Other addresses and files that don't exist are refused with a message and exit code 2. It never uses
`openUrl`: that falls back to `xdg-open`, which would start it again. Entries of other link types (mail, phone, chat) open the
app without the address.

`/usr/share/applications/mimeapps.list` names the system's default apps; a person's own choice comes before it. GTK programs
look the app up in `mimeinfo.cache`, which `mkosi.postinst` makes once every entry is in place; without the Browser in it
the build stops.

`scripts/check-desktop-entries.mjs` (build and `just sync`) fails when an entry starts a program that is not in the image or
is not executable, and when a default app has no entry that claims the type.
