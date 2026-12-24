---
title: Native OS Shell Architecture
description: Architecture of the Rust GTK4 and WebKitGTK shell used for AppMageOS system surfaces.
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
status: active
---

# Native OS Shell Architecture
The os-shell is the primary visual runtime layer of the OS, implemented as a high-performance **Rust** binary. It utilizes **GTK4** and **WebKitGTK 6.0** (`webkitgtk-6.0`) to provide a secure, hardware-accelerated user interface. It runs directly on top of the Wayfire compositor as a native Wayland client with zero X11/XWayland dependencies. Rust was selected to provide critical memory safety for the authentication path, first-class GTK4 bindings via `gtk4-rs`, and robust asynchronous IPC handling through `tokio`.
------------------------------
## 1. Tri-Mode Runtime Lifecycle
The binary contains a single code footprint with an internal execution switch that alters its process group initialization, security privileges, and window properties. It handles three distinct operating modes:

       [greetd.service]
              │
              ▼ (Spawns under 'greeter' user)
┌──────────────────────────────────────────────┐
│       os-shell --login-mode (Process A)      │
│ • Borderless Wayland Kiosk Layer             │
│ • Secure Web Context (No extension scripts)  │
│ • Passes credentials directly to PAM via IPC │
└────────────────────────┬─────────────────────┘
                      │
                      ▼ (Authentication Successful)
       [systemd-session hand-off via 'exec']
                      │
       ┌────────────▼────────────┐
       ▼                         ▼
┌────────────────────────┐  ┌────────────────────────┐
│   os-shell (desktop mode)  │  │  os-shell --lock-mode   │
│ • Wallpaper Canvas (Root)  │  │ • Fullscreen Overlay     │
│ • Manages Window Layers   │  │ • Blocks all input below │
│ • Spawns app WebViews     │  │ • Re-authenticates via   │
│                            │  │   PAM, then dismisses    │
└────────────────────────┘  └────────────────────────┘

## Mode A: The Secure Login Screen (--login-mode)

* Privilege Boundary: Executed by greetd under the unprivileged greeter system user account.
* Window Constraints: Spawns a single, un-closable, borderless fullscreen WebKit window via a local Wayland kiosk layout manager. It lacks standard window shortcuts.
* Authentication Pipeline: The login page UI passes entered credentials or biometric tokens across a secure standard input/output channel directly to greetd. Upon verification, the login process explicitly terminates, dropping memory allocations to zero.
* Compositor Contract: greetd starts a minimal Wayfire configuration from
  `/etc/greetd/wayfire-login.ini`; it launches only `shell --login-mode`. The
  greeter must not depend on Cage, ReGreet, or another compositor package.
* Transition Contract: `appmage-start-session` uses a black foreground and
  background with `setterm -clear all` directly on `/dev/tty7` to hide fbcon text
  during compositor handoff. It must not rely on stdout being a TTY, because
  greetd may connect session output through a pipe. This intentional handoff is
  distinct from the removed custom-RGB ANSI splash painter. The source check
  requires the exact palette/clear line and rejects additional tty7 references;
  it is not proof of a flash-free boot on every GPU.
* Greeter UI Contract: `OsLoginShell` is the sole owner of login theme state.
  Persisted `greeter` setting events update it live. Footer actions are exposed
  only when implemented; networking uses the greeter-safe iwd RPC subset.
  The greeter user is enrolled in iwd's `network` authorization group through
  `systemd-sysusers`; the greeter runtime must be restarted after first adding
  this membership.

## Mode B: The User Workspace Desktop

* Privilege Boundary: Executed under the authenticated, standard unprivileged user account via a systemd user session hook.
* The Root Canvas: It boots a single fullscreen web view configured to run as a Wayland Layer Shell (Background Role). This ensures that the base UI layout (wallpaper, interactive web panels, desktop metrics) is locked to the lowest visual layer and can never be clipped, scaled, or covered by incoming application windows.
* Panel Startup: independent applets are instantiated concurrently, while DOM
  order is reconciled only after creation. This bounds cold-cache first-login
  latency to the slowest applet instead of the sum of all applet imports.
* Overlay Geometry: fullscreen overlay coordinates are local to the usable area
  after the compositor applies panel exclusive zones. Panel thickness must not
  be added again when placing a context menu at an edge.
  Panel and applet events must pass `clientX`/`clientY`, never global
  `screenX`/`screenY`, because WebKit and the output may use different scales.
* Development Sync: after refreshing system extensions, `just sync` restarts
  `user-session-gateway.service`, discovers and restarts every active
  `user-session-server@UID.service`, and refreshes the corresponding desktop
  shells. A gateway or per-user runtime retained in the old mount namespace can
  otherwise serve stale UI modules even when new files are visible to newly
  started processes. If the greeter currently owns the display, sync restarts
  greetd as well; it never restarts greetd underneath an authenticated desktop.

## Mode C: The Lock Screen (--lock-mode)

* Trigger: Invoked by the authenticated shell shortcut/runtime lock action (bound to `Super+Shift+L`); future idle and lid policies must call the same native lock path rather than installing a second locker.
* Privilege Boundary: Runs in the same user session — it does not drop privileges. It holds the compositor's session lock (`ext-session-lock-v1`), so the compositor shows no other client and gives none of them input, also after the lock screen stops without unlocking. See [Lock Screen App](apps/lock-screen-app.md).
* Authentication: The lock WebView re-runs the same PAM authentication path as login. On success it gives the lock back and ends with status 0; after any other end it is started again.


------------------------------
## 2. Multi-Window Supervisor Architecture
To ensure total system stability, the os-shell does not inject heavy 3rd-party applications inside <iframe> tags within its main root process thread. Instead, it acts as a Multi-Window Supervisor, spinning up completely independent window contexts.

                  ┌──────────────────────────────┐
                  │      os-shell RUNTIME        │
                  │   (Main Process Canvas)      │
                  └──────────────┬───────────────┘
                                 │
         ┌───────────────────────┼───────────────────────┐
         ▼                       ▼                       ▼
┌──────────────────┐    ┌──────────────────┐    ┌──────────────────┐
│ WebKit Window #1 │    │ WebKit Window #2 │    │ Wayfire Client   │
│ (File Browser)   │    │ (Custom App)     │    │ (Android/Wine)   │
│ Isolated Thread  │    │ Isolated Thread  │    │ Compositor Stack │
└──────────────────┘    └──────────────────┘    └──────────────────┘


* Process Isolation: Every spawned application runs its own discrete WebKit Web Process thread. If a complex web app leaks memory or locks its rendering loop, the primary os-shell desktop loop remains completely unaffected and responsive.
* Native Window Handoff: When a .desktop file or workspace shortcut is invoked, the supervisor utilizes WebKitGTK’s native window initialization routines to emit a clean Wayland Surface. Wayfire intercepts this surface and treats it as an independent floating client.

------------------------------
## 3. Window State Control & Compositor Interaction
Because the os-shell needs to manage minimizing, maximizing, and window layers without writing custom low-level window positioning mathematical algorithms, it relies on two complementary protocols:
## Protocol 1: Server-Side Decoration (SSD) Delegation

* 3rd Party Apps: The os-shell delegates the drawing of window title bars, close, minimize, and maximize buttons to Wayfire's native decoration plugin. Wayfire automatically draws shadows, borders, and animations around these surfaces.
* The OS-Shell Exception: The shell applies an explicit compositor window rule ([window-rules] in wayfire.ini) matching its native app_id. Wayfire strips all frames from the os-shell wallpaper and panel layouts, rendering them completely flat.

## Protocol 2: Wayland Foreign Toplevel Management (zwlr_foreign_toplevel_manager_v1)
The os-shell native backend loop registers as a listener to Wayfire’s foreign toplevel manager endpoint. This gives your web panel precise control over window configurations via standard system callbacks:

| User Interface Event | Web Frontend (JS) Action | Shell Backend Operation | Wayfire Compositor State Result |
|---|---|---|---|
| Launch Shortcut | Emits click event | Reads .desktop -> Spawns isolated process window | Creates window, initiates opening zoom transition |
| Click Minimize Icon | Sends Socket.io event | Executes toplevel.set_minimized(true) | Drops window visibility, executes fade animation |
| Click Taskbar App | Sends Socket.io event | Executes toplevel.activate() | Focuses app window, restores active window coordinates |
| Close Application | Sends Socket.io event | Emits standard system kill signal to application pid | Tears down Wayland window surface cleanly |

------------------------------
## 4. Technical Integration Specification
To ensure total code compliance when assembling this component into the mkosi pipeline, the os-shell compilation target must strictly honor the following configuration properties:

* **Language & Toolchain:** Rust (stable toolchain). `Cargo.toml` dependencies:
  * `gtk4` — GTK4 bindings (`gtk4-rs`).
  * `webkit6` — WebKitGTK 6.0 Rust bindings (GTK4-based, provides `webkitgtk-6.0` pkg-config).
  * `tokio` — async runtime for Unix socket IPC.
  * `wayland-client` + `wayland-protocols` — for `zwlr_foreign_toplevel_manager_v1` and `wlr_layer_shell_unstable_v1` protocols.
  * `pam` — for direct PAM authentication in login mode.
* **Enforced Engine Flags:** The initialization routine must set hardware acceleration and Wayland backend explicitly:

```rust
// Force WebKitGTK to use Wayland EGL rendering and disable X11 fallback
std::env::set_var("GDK_BACKEND", "wayland");
```

* **Web process sandbox:** every `WebKitWebProcess` runs inside WebKit's
  bubblewrap sandbox. No shell unit or launcher may set
  `WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS`. The Browser's tabs and remote
  web-app windows share this process with the desktop surfaces, so disabling
  it would expose arbitrary web content (re-enabled 2026-12-08, see
  [Browser engine review](browser-engine-review-2026-12.md)).

* **Camera through the portal:** a sandboxed web process reaches
  the camera only through xdg-desktop-portal's Camera portal, which sees the
  caller as the shell process's GApplication ID and keeps its answer in the
  permission store (`devices`/`camera`). The OS asks the person itself
  (first-party chrome is trusted, a web page goes through the site-permission
  prompt), so the portal's own GTK Access dialog is a second, foreign
  question: it can open behind the shell's surfaces, and closing it stores
  "no" for good (found on the test laptop: the Camera app saw no camera, and a web
  page granted the camera waited on that dialog). Every shell mode except
  login and lock therefore records "yes" for its own ID at startup
  (`camera_portal.rs`). Check it with `busctl --user call
  org.freedesktop.impl.portal.PermissionStore
  /org/freedesktop/impl/portal/PermissionStore
  org.freedesktop.impl.portal.PermissionStore Lookup ss devices camera`.

* **The JS Bridge Injection:** When creating an authorized application window, the supervisor injects a `UserScript` via the `WebContext`'s `UserContentManager`. This programmatically populates `window.aios` with the app's isolated permission token and the target backend Unix path before any page content executes.
