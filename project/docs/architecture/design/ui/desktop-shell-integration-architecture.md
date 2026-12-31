---
title: Desktop Shell Integration Architecture
status: accepted
date: 2026-08-11
description: Technical preview documentation for Desktop Shell Integration Architecture.
guide: architecture
version: 0.1.0
last_updated: 2026-12-26
maturity: concept
---

# Desktop Shell Integration Architecture

Component application creation/reuse is idempotent in the native
window registry. The frontend must not retain a timed "already launched" ID
after sending create_window: it cannot know whether that window was closed,
and a five-second suppression blocks legitimate immediate relaunch. Repeated
requests use the native stable window key; a closed/recreated window has a new
native incarnation and controller lifecycle, even when the singleton key is
unchanged. Exact native cleanup remains in the existing shell close path.

A reloaded desktop page declares its panels and overlays again. For the always-mapped overlays
(`system_overlay`, `experience_overlay`) that second declaration never hides anything, whatever its
`visible` says (`declared_again` in `shell/src/desktop.rs`): the overlay's own page may have mapped it
already, and the first menu opened on a surface that was unmapped gets no keyboard.

This document describes the design, communication protocol, and coordinate systems that power the hybrid desktop shell of AppMageOS, linking the native compositor layer, the Node.js/Bun backend server, and the WebKitGTK-based frontend WebViews.

---

## 1. Architectural Overview

AppMageOS uses a hybrid native-web architecture to deliver a premium, high-performance, and visually customizable desktop shell.

Each panel is an independently identified layer-shell surface. Its applets receive
an explicit context containing panel ID, edge, orientation, and thickness; they
must not infer ownership from global document classes. Start, center, and end
regions use symmetric layout tracks for both horizontal and vertical panels.
The dock is always nested in one of these regions. A floating-looking dock is a
visual style of its owning panel, not a separate surface.

Context-menu requests carry the source panel identity and edge through RPC. The
desktop root is the sole authority that translates panel-local coordinates into
fullscreen overlay coordinates; the menu component only clamps the resulting
position to its viewport.

Panel surfaces are recreated only when their layer-shell geometry signature
(identity, edge, thickness, auto-hide, or visual style) changes. Content-only
settings updates reconcile applets in place. Ordinary configuration must not
hide/show a panel to force an anchor update because that produces visible
flicker. `just sync --app-only` preserves greetd and the active login session;
it reloads the per-user runtime and desktop shell service instead.

### Default desktop shortcuts

Wayfire owns physical shortcut activation and sends named actions to the local
per-user runtime socket. `DesktopShortcutService` executes those actions through
desktop services; WebViews render state but are not the delivery authority.
The Settings keyboard panel edits the same keys persisted in `wayfire.ini`.
WebViews must not independently execute global shortcuts because focus-dependent
duplicate events can open and immediately close toggle-style surfaces.

| Action | Default |
|---|---|
| Launcher | `Super` / `Super+R` |
| Terminal | `Super+Enter` |
| Files | `Super+E` |
| Quick Settings | `Super+S` |
| Notifications and calendar | `Super+N` |
| Runtime progress and tasks | `Super+Shift+P` |
| Lock / focus unlock prompt | `Super+L` |
| Log out | `Super+Shift+L` |
| Previous / next workspace | `Ctrl+Alt+Left` / `Ctrl+Alt+Right` |
| Workspace overview | `Super+W` |
| Show desktop | `Super+D` |
| Screenshot | `Super+Shift+S` |
| Switch windows | `Alt+Tab` / `Alt+Shift+Tab` |

The lock shortcut never authenticates or unlocks a session; while locked it
only restores focus to the password prompt.

On successful authentication the lock screen gives the compositor's session lock
back before it quits. A process that ends without doing so leaves the session
locked, on purpose
([Lock Screen App](../subsystems/web-runtime/apps/lock-screen-app.md)).

### Daemon-only session endpoints

The per-user runtime socket also serves endpoints that only local session daemons may call:
`/api/shortcut` (Wayfire key bindings), `/api/notification` and `/api/notification/close`
(D-Bus `Notify` forwarding), `/api/tray` (StatusNotifierItem list) and `/api/keyring/*`
(Secret Service backend). The gateway proxies unhandled web paths to this socket and always adds
`x-appmage-uid`, so a request carrying that header came from a web page. The session server
answers every daemon-only path with 403 to such a request, through one shared list, before any
handler runs. Direct socket callers (Wayfire's `curl --unix-socket`, `appmage-dbus-daemon.py`)
are unaffected.

Tray clicks travel the other way: `DesktopWindowRpc.interactWithTrayItem` and `getTrayMenu`
reach the D-Bus daemon's control server. That server listens only on a Unix socket in the user's
own runtime directory (`$XDG_RUNTIME_DIR/appmage-tray-control.sock`, mode 0600, inside the 0700
`/run/user/<uid>`), refuses a peer whose uid differs from its own, and never on a TCP port. A
second user's session therefore gets its own control socket and cannot drive another user's tray.

### Who may use an entry of a session

Every method, event and route of a session has a declared audience. There are three callers, told
apart in one place (`user-session-server/src/shared/audience.js`):

| Caller | Known by |
| --- | --- |
| The person's own surfaces and programs | a live session token, or the account's private socket |
| The login screen | the kernel: the greeter account itself opened the connection to the gateway |
| An installed app | the trust in its app token |

What a request says about itself (its address, `Referer`, a parameter) never makes it anyone's.
The login screen may call the methods declared `loginScreen: true`, receive the events and use the
routes declared for it, and nothing else. An installed app calls what its permissions allow
([app specification](../subsystems/web-runtime/app-spec.md)); it receives an event only as an answer
on its own connection, or under a permission it holds. An entry without a declaration is the
person's alone, and the build fails on it (`scripts/check-shell-bridge.mjs`). A program that opens
the private socket itself says so in its opening frame (`local: true`); the gateway never does.

### System tray (StatusNotifierItem)

Standards: the freedesktop/KDE [StatusNotifierItem](https://www.freedesktop.org/wiki/Specifications/StatusNotifierItem/)
specification (`org.kde.StatusNotifierWatcher`, `org.kde.StatusNotifierItem`) and the
`com.canonical.dbusmenu` menu interface. `appmage-dbus-daemon.py` is both the watcher and the
host; the panel's `TrayApplet` shows what the host publishes. Behaviour follows the reference
hosts (KDE plasma-workspace's watcher, waybar's `sni` module, the GNOME AppIndicator extension):

- **Host present.** The daemon owns `org.kde.StatusNotifierHost-<pid>`, so
  `IsStatusNotifierHostRegistered` is true and `StatusNotifierHostRegistered` is emitted at start.
  libappindicator/Ayatana, Qt and Electron only register an item when a host exists; before
  2026-12-15 it was false and those apps never appeared. Other hosts may register; their names
  are watched and `StatusNotifierHostUnregistered` is emitted when the last one leaves.
  `ProtocolVersion` is 0.
- **Registration.** `RegisterStatusNotifierItem` accepts a bus name (path
  `/StatusNotifierItem`), an object path (the item is the caller's unique name plus that path:
  libappindicator, Qt, Electron) or `busname/path`. The item id is the bus name followed by the
  path (`:1.42/org/ayatana/NotificationItem/app`), as published in
  `RegisteredStatusNotifierItems` and the `StatusNotifierItemRegistered/Unregistered` signals.
  Callers of another uid are refused (AccessDenied); a name without an owner is refused.
- **Liveness.** An item lives as long as its bus name has an owner (`NameOwnerChanged` through
  `watch_name_owner`); there is no polling. Removal emits `StatusNotifierItemUnregistered`.
- **Properties.** Read with one asynchronous `GetAll` at registration and after any of the
  item's own `NewTitle`, `NewIcon`, `NewAttentionIcon`, `NewOverlayIcon`, `NewToolTip`,
  `NewStatus`, `NewMenu`, `NewIconThemePath` signals (matched on that item's sender and path,
  debounced 50 ms). `org.freedesktop.StatusNotifierItem` items are read too. A hung item never
  blocks the daemon's main loop. Icons: a file path or a name found under `IconThemePath` is
  sent as a `data:` URL; `IconPixmap` (ARGB32, network byte order) becomes a PNG `data:` URL
  using the smallest image of at least 32 px (else the largest, scaled to at most 64 px); a plain
  theme name is resolved by the panel through `/assets/icons`. Attention and overlay icons are
  handled the same way. `ToolTip` title and description (markup stripped) become the button's
  tooltip.
- **Status.** `Passive` items are not shown; `NeedsAttention` shows the attention icon.
- **Clicks.** Left click calls `Activate(x, y)`, or opens the menu when `ItemIsMenu` is true or
  the item has no `Activate` (UnknownMethod) and has a menu (libappindicator). Middle click
  calls `SecondaryActivate`; the wheel calls `Scroll(±1, vertical|horizontal)`; right click opens
  the item's dbusmenu, or calls `ContextMenu(x, y)` when it has none. Only registered items can
  be reached: the panel names an item by its id and the daemon looks up its bus name, path and
  `Menu` path itself (an empty or `/` `Menu` means no menu; `/MenuBar` is never assumed).
- **Menus.** Before showing: `AboutToShow(0)`, `Event(0, "opened")`, `GetLayout(0, -1, [])`; a
  submenu whose `children-display` is `submenu` but has no children gets its own
  `AboutToShow(id)` and `GetLayout(id)`. Mnemonic underscores are removed; separators,
  `enabled`, `visible`, `toggle-type`/`toggle-state` (checkmark, radio), `icon-data` and one
  submenu level are shown (deeper levels are flattened). A click sends exactly one
  `Event(id, "clicked")` then `Event(0, "closed")`, and the menu closes. `LayoutUpdated` and
  `ItemsPropertiesUpdated` bump the item's `menuRevision`; a menu that is already open is not
  refreshed live (the next open reads the new layout).
- **Panel start.** The host pushes item lists to `/api/tray` (unchanged lists stay silent; a
  failed push is retried every 2 s). A panel that loads later reads the current list once with
  `DesktopWindowRpc.getTrayItems` (control socket `/items`).

Notifications from the same daemon emit `NotificationClosed` once per notification (an app that
closes it after an action and the centre clearing it no longer produce two signals), and ids
start from the clock so a daemon restart does not replace older records in the centre.

Tests: `tests/test_tray_sni_compliance.py` (private `dbus-daemon`, the daemon's real tray code,
fake items in their own processes and, where GTK can start, a real libayatana-appindicator
client), run by `system-ui-server/tests/tray-sni-compliance.test.js`; panel mapping in
`desktop-shell/tests/tray-applet-sni.test.js`. Not implemented: the
`org.freedesktop.StatusNotifierWatcher` watcher name (every known client uses the KDE name),
XEmbed tray icons, `AttentionMovieName`, and live refresh of an open menu.

```
┌────────────────────────────────────────────────────────┐
│                   WAYFIRE COMPOSITOR                   │
└───────────┬────────────────────────────────┬───────────┘
            │ (Wayland Focus & Input events) │
            ▼                                ▼
┌──────────────────────┐          ┌──────────────────────┐
│  NATIVE RUST SHELL   │          │  FRONTEND WEB UI     │
│  • WebKitGTK Canvas  │◄────────►│  • Desktop / Panel   │
│  • Window Supervisor │ (Bridge) │  • Client Components │
└───────────┬──────────┘          └──────────┬───────────┘
            │                                │
            │ (Local Unix Socket / WS RPC)   │
            ▼                                ▼
┌────────────────────────────────────────────────────────┐
│                   SYSTEM-UI-SERVER                     │
│  • AppBuilder Services (OSConfigurationService, etc.)  │
│  • RPC System (DesktopWindowRpc, OSConfigurationRpc)   │
└────────────────────────────────────────────────────────┘
```

The shell is split into three layers:
1. **Compositor Supervisor (Native Rust Shell):** Built with Gtk4 + WebKitGTK + `gtk4-layer-shell`. It manages low-level Wayland surface layering, anchors, margins, and handles keyboard focus grabs. It also hosts trusted, built-in applications (Settings, Terminal, etc.) in-process as standard GTK `toplevel` windows, sharing the same process context and WebKit network process to optimize memory footprint.
2. **User Session Backend (AppBuilder / `system-ui-server`):** A headless server running in the user session. It serves UI static assets, handles configurations (loading/writing JSON configs from disk), and provides RPC methods (over WebSockets and Unix sockets).
3. **Frontend UI Components (`os-desktop-plugin`):** Executed inside WebKitGTK canvases. Includes the desktop background (`OsDesktopRoot`), panel (`OsDesktopPanel`), dock (`OsDesktopDock`), app launcher (`OsAppLauncher`), and overlays (`OsContextMenu`, `OsQuickSettings`, `OsCalendarPanel`).

---

## 2. Component Coordination & Window Configurations

Each major desktop surface is represented as an independent GTK window containing a WebKitGTK WebView. Because Wayland layer-shell windows cannot be positioned at arbitrary `(x, y)` pixels directly by the client, their layouts are controlled by a combination of GTK margins and web CSS absolute positioning.

### A. Window Anchoring and Sizing
* **Panel:** Anchored to a specific edge (typically `bottom,left,right` or `top,left,right`). Reserves logical screen space using an `exclusiveZone` (typically `60px` tall).
* **Launcher & QuickSettings:** Anchored to a corner (e.g., `top,left` or `top,right`) with small margins to offset them from the panel.
* **Context Menu:** Configured as a fullscreen layer-shell surface (`top,bottom,left,right` anchors, `0` margins, fully transparent background). The context menu itself is a small, absolutely positioned element inside this transparent canvas.
* **Transparent native windows in every process:** a transparent WebView only looks transparent if its GTK window is too. GTK's theme paints every `window` with an opaque `@window_bg_color` (grey); the desktop process overrides that display-wide, but the installer and other `--app-mode` windows, the own-process Browser, login, lock and `--overlay` processes do not. Any native window whose WebView has a transparent backing (the trusted native dialog, `--overlay` surfaces) must call `bridge::make_window_transparent(&window)` before `present()`. Without it the installer's Wi-Fi password dialog covered the screen in grey before its card painted (fixed 2026-12-16). The native dialog's scrim also fades in with its card.

### B. Keyboard Focus Grab Contract
To prevent shell overlays (like the launcher or context menu) from permanently starving input to active user applications (like terminal windows), keyboard grab is managed dynamically:
1. When an overlay window is shown, it requests `KeyboardMode::Exclusive` to capture keyboard inputs.
2. The Rust shell monitors focus changes via `connect_is_active_notify`. If the user clicks away or switches active windows, the Rust shell immediately downgrades the keyboard mode to `KeyboardMode::None` and hides the overlay window automatically. All surfaces of the system overlay share one window, so when one opens another, the loss of the first is heard while the second is opening or just after: `OsSystemOverlay.focusWasLost` ignores a loss then.
3. The keys then go to what the person used last, the desktop or a window. The compositor alone would always pass over the desktop, so every surface of the desktop shell lets go of the keyboard through `desktop_keys::set_mode` (`shell/src/desktop_keys.rs`): if the desktop was used last, it asks for the keyboard alone until it has it, at most half a second. A window that comes up from the menu gets the keys. The compositor doesn't tell when the person returns to the window used before, so our own surfaces do (one lost the keyboard, none got it), and whoever brings a window forward tells the shell (`window_raised`; the session server after `appmage/focus-view`). A test in that file refuses another way.

### C. Panel menu bar: hover to switch between applet menus (2026-12-16)

Panel applets behave like a classic menu bar ("click, then move"): once an
applet's menu is open, resting the pointer on another applet opens that
applet's menu instead. One controller per panel owns the behaviour:
`PanelMenuBar` (`desktop-shell/src/client/components/panel/PanelMenuBar.js`).
`OsDesktopPanel` only feeds it events and performs the switch it asks for.

**What was wrong.** Before this change each applet
element had its own `mouseenter` listener. It called `switchShellOverlay` whenever
the panel's local `isOverlayActive`/`activeOverlayName` said "something other
than my menu is open".
1. *Any* interactive transient armed it. The panel's `transient-surface-open`
   handler recorded every interactive record (desktop context menu, the launcher
   opened by Super, the workspace overview opened by Super+W, dialogs) as "the
   open menu". It also mirrored the value through `localStorage.activeOverlay` (now `overlayBus()`, §3.A),
   so the overlay host's writes could set it too. With a desktop right-click
   menu open, the pointer reaching the panel popped panel menus. That was
   reported case (a).
2. There was no intent handling. `mouseenter` switched at once, with no dwell
   and no direction test. The panel is a separate layer-shell surface beside the
   fullscreen `system_overlay`, which lies *inside* the panel's exclusive zone, so
   the panel keeps getting pointer events while a menu is open. A diagonal path
   from the workspaces applet toward the overview it had just opened crossed the
   clock applet's area within the panel strip and replaced the overview with the
   calendar. That was reported case (b), and it is the same bug GTK menubars
   had ("moving diagonally from a narrow menu title opens the adjacent menu").
3. The workspaces applet opened its overview through its own RPC and was not
   in the applet→menu map. Its overview still armed hover-switching, but the
   switcher could never switch back to it.
4. Disarming relied on the local flag. A 250 ms `_justClosedTimestamp` guard
   covered the panel's own toggle-off race.

**How it works now.**
- *Arming comes from the server only.* `DesktopWindowRpc.openTransientSurface`
  accepts `owner: {kind: "panel-applet", panelId, appletId}`.
  `DesktopWindowService` keeps that owner on the record and drops any other
  owner, and the record is broadcast in `transient-surface-open`. Applet menus
  carry it: `OsDesktopPanel.openShellOverlay`/`switchShellOverlay` (one map,
  `PANEL_APPLET_MENUS`, now including `workspaces`) and `WorkspacesApplet`.
  The bar is armed only while the interactive record owned by an applet of
  *this* panel is open. It disarms on that request's `transient-surface-ended`,
  on any other interactive open that replaces it (a context menu, a shortcut
  launcher), on the panel's own toggle-off, and on socket disconnect. Passive,
  ambient and stacked lanes (dock previews, the capture card, Quick Look) do
  not affect it.
- *Geometry for the safe triangle.* After laying out a panel-applet menu, the
  overlay host (`OsSystemOverlay.reportMenuGeometry`) measures the card twice:
  after two frames and after the open animation (320 ms). It reports the
  card's screen rectangle through `DesktopWindowRpc.reportTransientGeometry`.
  The rectangle is the card's viewport box plus the compositor work-area
  insets (§9.B: the overlay's origin is the work area's corner), and the report
  includes the screen size. The server keeps the rectangle on the record and
  broadcasts `transient-surface-geometry`. The panel turns its own client
  coordinates into screen coordinates from its edge (top/left: origin 0,0;
  bottom: `screen.height - panel height`; right: `screen.width - panel width`).
  Everything is in logical pixels on both layer-shell surfaces: each page
  converts its CSS pixels by the one rule in §2.D. Physical coordinates make
  right-to-left applet order irrelevant.
- *Intent.* `pointerenter` on another applet starts a candidate. It switches
  after `PANEL_MENU_DWELL_MS` (150 ms) if the pointer's movement over the last
  dwell is not heading toward the open menu. "Heading toward" uses the safe
  triangle (macOS submenus, menu-aim). The apex is the pointer one dwell ago.
  The base is the open card's near edge, the edge facing the panel, widened by
  24 px at each corner. Movement under 2 px toward the menu counts as jitter.
  Until geometry arrives, the test falls back to "more inward than along the
  panel". A path into the triangle re-checks every 75 ms. The pointer then
  either leaves the panel (`pointerleave` on the applet or the panel document
  cancels, and nothing closes) or comes to rest, and the switch happens. A pass
  along the panel switches as soon as the dwell elapses, without a stop. A
  flick across an applet in less than the dwell does not switch. The applet
  whose menu is open never re-opens it.
- *Dwell value.* 150 ms is a single constant. GTK menubars use 0 ms and
  submenus 250 ms. A diagonal pointer crosses a 32–48 px applet in about
  50–120 ms, so 150 ms filters those crossings while still feeling immediate
  on a horizontal sweep. It has not been measured with people. Tune the
  constant, not call sites.
- *Keyboard.* Left/Right inside an open panel menu does not move to the
  neighbouring applet's menu. The open menus' own content uses the arrows (the
  calendar's day grid, the launcher grid, sliders), and no shared menu
  keyboard model exists to arbitrate. Adding it is a follow-up, and it needs
  that model first. The workspaces applet keeps its own arrow keys for
  switching workspaces.
- *Panel origin.* From `PanelGeometry.panelLayout`, so it is also right with
  panels on two adjacent edges.

Tests: `desktop-shell/tests/panel-menu-bar.test.js` covers arming, dwell, the
diagonal and horizontal paths, disarm, the edges and the panel wiring. The
wiring cases fail on the code before this change.
`system-ui-server/tests/transient-menu-owner.test.js` covers the owner
sanitising and the geometry record.

### D. Coordinate spaces: the one conversion rule (2026-12-17)

Three units meet in the shell. **Logical pixels** are what the compositor speaks, output-local: window geometry,
the work area, layer-shell sizes and margins, input regions, compositor mirrors and `coordinateSpace: "output"`
anchors. A **page's CSS pixels** are what `getBoundingClientRect`, `clientX/Y` and `innerWidth` give. **Buffer
pixels** are logical pixels times the output scale, and only the compositor and captures use them.

On a fractionally scaled output WebKitGTK picks each surface's CSS pixel itself. At 125% the overlay and the panels
are 1814 CSS px across a 1536-logical output, while the Browser in its own process is 1:1. So:

1. A page measures its own **CSS pixels per logical pixel** (`k`) across a length whose logical size the compositor
   knows. The system overlay uses its width over the active output's work-area width
   (`OsSystemOverlay.computeViewportScale`). A panel uses its length over the one `panelLayout` gives it
   (`panelCssPerLogical`). Never derive `k` from `devicePixelRatio` or the output scale.
2. Every conversion goes through `desktop-shell/src/client/CoordinateSpace.js`: `cssRectToLogical`,
   `logicalRectToCss`, `edgeSurfaceOrigin`, `validCssPerLogical`. No other shell file multiplies or divides by a
   scale. Rounding depends on the use:
   - A box the compositor draws inside (a mirror) rounds **inwards**, so it never spills out of its frame.
   - A box that must take the pointer (an input region) rounds **outwards**, so its edges stay clickable.
   - A reported position (a menu rectangle or an anchor) rounds to **nearest**.
3. Callers register input regions in CSS pixels. `OverlayInteractionRegionManager` converts the whole union in one
   place before `inputRegions` reaches `desktop.rs`. Mirrors go through `PreviewMirrorRect.mirrorRect`.
4. A window-anchored popup (`coordinateSpace: "window"`) is converted on the server
   (`TransientAnchorSpace.windowAnchorInHost`). The source page's `devicePixelRatio` and the host's measured `k`
   meet in device pixels, which all pages on one output share.
5. The compositor renders mirrors at the scale of the output that **shows** them (`mirror-scale.hpp`), not the
   window's output. A preview on a 2.0 monitor of a window on a 1.0 laptop has one buffer pixel per screen pixel.

On two outputs, the overlay takes its geometry from the output it is on. While nothing is open it rests on the
active output (`OsSystemOverlay.followActiveOutput`); each request then names its own, as below.

### Overlays open where they were called from

Requirement: an overlay opened from a panel, dock or desktop always opens on the monitor that was clicked. One
opened with the keyboard opens on the active monitor. The mechanism is the design chosen for it (TASK-915).

- **The request names its place.** A click sends the id of the shell window it was made in (`shellSurfaceId()`,
  `desktop-shell/src/client/ShellSurface.js`). A window's popup uses the window's monitor. Anything else, such as
  a shortcut, uses the active output, asked from the compositor at that moment (`TransientPlace.js`, server).
  A click makes its monitor active in the compositor without any event to the pages, so the last known active
  output can be old.
- **First the place, then the drawing.** `OverlayPlacement.js` asks the native shell to put the overlay on that
  window's monitor (`configure_window` with `outputOf` and `reportOutput`) and waits for the answer. The shell
  answers at once when the overlay is there, else when the moved surface has entered the monitor
  (`ARRIVED`, `shell/src/desktop.rs`). Only then is the menu drawn, so it never jumps. Without an answer in 600 ms
  it opens where the overlay is.
- **One path** serves the launcher, quick settings, calendar, context menus, dock previews, the overview and the
  Assistant's pill. Hovering the dock does not move a menu that is open on another monitor.

`just test-multi-monitor` clicks a panel with a real pointer and reads the overlay's monitor from the compositor.

### Popups open next to their applet

Requirement: the launcher, quick settings, calendar, every other applet popup, context menus and dock previews open
next to the panel and applet that was clicked, on that monitor and inside its visible area. This holds for a panel
at any edge, a panel that hides, several panels, any arrangement and scale of monitors, and right-to-left text. The
mechanism is the design chosen for it (TASK-915).

`desktop-shell/src/client/PanelGeometry.js` is the only place that knows where panels and their popups go:

1. **Where the panels are.** `panelLayout` lays the panels out as the compositor does: one that reserves space takes
   a strip of what the ones before it left, and one that hides lies in what is left at the end.
2. **What the panel sends.** Its page sends `coordinateSpace: "output"` and an anchor from `panelAnchor`: along the
   panel the applet's box, across it the whole panel. The applet's height and animation then do not matter.
3. **Where the popup goes.** `popupPlacement` puts it 4 px from the panel (10 px for a context menu), centred on the
   applet, or beginning at the pointer for a context menu. It keeps 8 px from the monitor's sides and limits the
   size to the room there. The distance is set from the panel's side, so a popup that grows moves away from the panel.
   `OsSystemOverlay.placePopup` runs it again when the popup, the page or the panels change size.

Everything is relative to one monitor, so its position in the arrangement never enters. Positions are physical
(`left`, `right`) in every language. Only the order of the areas on a horizontal panel follows the text direction.

- **Without a click** (keyboard, the Assistant) there is no applet box. The popup opens at the area of the panel that
  holds its applet (`regionAnchor`), or at that edge of a monitor without a panel.
- **Styles** may centre the launcher on the screen (`data-launcher-align`) or make it full screen.
- **The Assistant's pill** keeps its own rule (`AssistantIsland.js`): attached to the orb at the top and bottom,
  at the top centre with a side panel.
- **A menu on the desktop** opens at the pointer. The desktop's page covers its monitor and the overlay's begins after
  the panels, so both use "output" anchors.
- **A click on a hidden panel** while a menu is open goes to that panel (`panelAt`), on any edge.

No applet or style sets a popup's position. `popups-beside-their-applet.test.js` checks popup, applet, panel and
monitor rectangles for all of this, and `just test-multi-monitor` compares `panelLayout` with the compositor.

### Surfaces on several monitors

Requirement: no monitor is ever black. Each shows the wallpaper at its own size and scale on the desktop, the
sign-in screen and the lock screen, and the lock screen covers every monitor, also one plugged in while locked.
The rest of this section is the design chosen for it (TASK-916).

- **Main monitor** (`shell/src/outputs.rs`): the desktop page, panels and dock are pinned to it. It is
  `mainMonitor` in `display.json` while connected, else the built-in screen, else the one nearest the start of the
  layout. The greeter has no person's settings, so it always uses the default. An unpinned layer surface goes to
  the active output and moves at every plug, so every surface is pinned.
- **Backdrops**: each other monitor gets a layer window with one picture and **no web page**. The page that draws
  the wallpaper draws it again at each monitor's size (`OutputBackdrops.js`) and sends a JPEG over the `backdrops`
  script message. The shell tells the page the monitors with the `appmage-outputs` event.
- **Plugging and unplugging** are handled in the same main-loop turn as GDK's monitor list change. Overlays move only when their monitor is gone.
- **Arrangement**: the desktop page calls `OSConfigurationRpc.displaysChanged`. The server applies the arrangement
  remembered for that set of monitors (`desktop-config/display-layouts.json`), and never leaves all monitors off.
  A set is known by its ports and the monitors on them; the file keeps the last 50 sets, and only values that a
  monitor setting can have are applied.
- **Sleeping monitors** all read as off, so while a set that was lit is dark, nothing is applied or saved, and the
  arrangement is the same when they wake. A set that hasn't been lit yet is not asleep: one of its monitors is
  switched on. The same happens at the next display event after a save that switched every monitor off.
- **Windows**: the compositor moves the windows of an unplugged monitor. When a monitor gets smaller,
  `WindowRescue.js` brings back windows that are too large or past its edge, on the workspace it shows.
- **Mirroring** is `mode = mirror <name>` in `wayfire.ini`. `wlr-randr` cannot express it and undoes it, so
  the file is written after every `wlr-randr` call.
- **In a virtual machine** the screen is a window: its size is always the window's, until the person chooses one in
  Settings. This holds for every screen that the kernel names `Virtual-…`, whoever makes the virtual graphics card.
  - The compositor follows (`wayfire-remote`, `outputs/window-size`): it hears from the kernel that the screen
    changed, reads the first mode the kernel offers now, and applies it if the settings file has no `mode` for the
    screen. wlroots itself reads modes only when a screen is connected. It works on the sign-in screen too.
  - Settings, arrangements and `wayfire.ini` never fix this size: a followed screen is saved without `mode`, and a
    remembered arrangement takes the size of today's window (`followsWindow()`). A chosen size is saved with
    `ownSize`. **Size of the window** in Settings gives it back. 0.3.1 wrote a `mode` at every save, chosen or not: one
    without `ownSize` in the saved settings is removed at sign-in (`withoutPastWindowSizes`).
  - While another account or console is in front, the card isn't ours: nothing is asked, and the size is looked at again
    when the session is back in front.
  - Only the graphics card is listened to, never the other devices of the session. Keyboards and mice are closed at every
    change of console, and wlroots ends the compositor, and with it everything the person has open, when somebody still
    listens to a device that is being closed. After a change here, switch to another console and back in a virtual
    machine (`chvt 9; sleep 5; chvt 7`): `pgrep -x wayfire` must give the same number before and after.
  - A size set from outside with `wlr-randr` lasts about a second, since nobody chose it in Settings.
- **Refresh rates** are written there in thousandths of a hertz (`mode = 2560x1440@143973`). The compositor's settings
  read whole numbers only: with `143.973` they drop the whole line and the monitor starts in its default resolution. Lines
  with decimals, as 0.3.1 wrote them, are repaired at sign-in (`readableMode`, `withReadableModes` in `Display.js`).
- **Lock screen**: it has a window of its own on every monitor, and the page with the password field moves to the one
  in use ([Lock Screen App](../subsystems/web-runtime/apps/lock-screen-app.md)).
- **Memory**: about 10 MB more in the shell and page for a 1366x768 monitor (`just test-multi-monitor`, software
  rendering, so without GPU buffers). It grows with the number of pixels.

Tests: `desktop-shell/tests/coordinate-space-scales.test.js` checks each surface at scales 1.0, 1.25, 1.5, 1.75 and
2.0 with several `k`, plus two outputs at 1.0 and 1.5. `wayfire-remote/tests/mirror-scale-test.cpp` checks the
mirror render scale.

---

## 3. Communication & Event Bus

Because the panel, dock, desktop wallpaper, context menu, and built-in apps run
as separate WebKitGTK windows in one supervised shell process, they do not share
JavaScript globals. They coordinate using a hybrid communication approach:

```
┌─────────────────────────────────────────────────────────────────┐
│                          LOCAL WORKSPACE                        │
│                                                                 │
│   ┌─────────────────────┐             ┌─────────────────────┐   │
│   │    OsDesktopRoot    │             │    OsContextMenu    │   │
│   │ (localhost:7070)    │             │ (localhost:7070)    │   │
│   └──────────┬──────────┘             └──────────┬──────────┘   │
│              │                                   │              │
│              └───────────────┐   ┌───────────────┘              │
│                              ▼   ▼                              │
│                 overlayBus() (BroadcastChannel)                 │
│                 messages only, nothing is stored                │
└─────────────────────────────────────────────────────────────────┘
```

### A. Menu messages between pages: `overlayBus()`
`overlayBus()` from `@appmage/app-sdk/hosting` (`system-ui-server/src/client/core/OverlayBus.js`) carries two messages over a `BroadcastChannel`:
1. **Which menu is open:** `setOpenMenu(name)`, `openMenu()` and `onOpenMenu(fn)`. The panel and the overlay host write it. The overlay's input regions, the Assistant's pill and the tour read it. A page that opens late asks the others once and gets the current menu. `onOpenMenu` also reports changes made in the same page, marked `{ own: true }`.
2. **Which context menu entry was chosen:** `sendMenuAction(action)` and `onMenuAction(fn)`. `OsContextMenu` sends it; `OsDesktopRoot` and the file browser act on it. The server sends the same choice as `desktop-context-menu-click`.

**Rule: never use `localStorage` for messages.** Every `setItem` is a synced save to the disk, and on a slow USB stick the next page that needs its storage waits for that save. Until 2026-12-17 each menu that opened or closed did this. `localStorage` is for page copies of settings that a first paint needs (theme, panel, dock, pins). Save those with `savePageCopy(key, value)`, which writes only when the value changed.

### B. The Unified Origin Mandate
For page messages and the session to work, **all shell and application windows must share the exact same origin (host and port)**.
* If the main window runs on `http://localhost:7070` and an application window (like Terminal or Settings) runs on `http://127.0.0.1:7070` (or vice-versa), WebKitGTK partitions their LocalStorage database.
* The session is a cookie of one host, so a window on the other name has none: its RPC and WebSocket are refused and it stays blank.
* **Page script never holds the session token.** The shell sets it as a cookie that no script can read and no other site's request carries (`session_cookie.rs`: `HttpOnly`, `SameSite=Strict`), WebKit's network process sends it, and the gateway renews it at `/api/session/refresh`. After a 401 a page asks the shell once to put it back (`session` channel): a network process that restarted has lost it. `check-shell-bridge.mjs` fails on page code that handles the token or cookies.
* No `BroadcastChannel` messages or `storage` events will pass between partitioned windows, and local client-side IPC context menu clicks will be swallowed.
* **Rule:** All shell, overlay, and application-mode WebViews must load and execute under `http://localhost:7070` as their base URL.

---

## 4. Cache-Aware Development Flow

WebKitGTK aggressively caches assets (JS, CSS, HTML) to speed up window rendering. In development, this caching behavior can result in old code persisting even after syncing host changes to the guest.

To solve this, AppMageOS implements two layers of cache management:

1. **HTTP ETag Validation (AssetServer):**
   * The `AssetServer` generates a weak `ETag` for every file based on its size and last-modified timestamp:
     ```javascript
     const etag = `W/"${file.size}-${file.lastModified}"`;
     ```
   * Files are served with `Cache-Control: no-cache`. This forces the browser webview to send a validation request (`If-None-Match: <etag>`) to the server on every resource load.
   * If the file has not changed, the server responds with a rapid `304 Not Modified`, bypassing download overhead.
   * If the file is modified, the server serves the updated file with `200 OK`.
2. **Explicit WebKit Cache Clearing for Diagnostics:**
   * Normal `just sync` preserves WebKitGTK cache, cookies, LocalStorage, and browser history. This keeps development navigation warm and, critically, does not erase signed-in browser sessions.
   * When diagnosing genuinely stale WebKit state, opt in with `just sync --clear-webkit-data`; it clears the active WebKitGTK disk cache and LocalStorage files in the guest:
     ```bash
     rm -rf /home/appmage/.cache/shell/WebKitCache /home/appmage/.local/share/shell/storage
     ```
   * Wiping this directory ensures that any lingering `immutable` cache configurations are discarded, forcing WebKitGTK to fetch the fresh assets on session boot.

---

## 5. Event Transport & PubSub Sequencing

To prevent duplicate, out-of-order, or missed messages across the local WebSockets, AppMageOS implements a structured message sequencing protocol between the client transport and the backend session transport server.

### A. Client-Side Sequence Tracking (`NativeTransport`)
The client-side `NativeTransport` client maps received sequences on a per-topic basis.
* Each incoming event message contains a `sequence` number.
* The client maintains a history of the last processed sequence for each topic.
* **Deduplication:** If `incoming_sequence <= last_processed_sequence`, the client assumes the packet is a duplicate or old frame, discards it, and returns early without dispatching it to the application (e.g. xterm.js).
* This guarantees that data is processed strictly in chronological order.

### B. Backend Sequence Increments (`EventTransport`)
To ensure that client-side deduplication does not drop legitimate messages, the backend server must assign a unique, strictly increasing sequence number to every event:
* **Global Broadcasts:** The backend's `EventTransport.emit()` method increments the topic's sequence number and saves the updated value back into the `#topicSequence` map before transmitting the packet.
* **Socket-Specific Facades:** When a service pushes an event to a single client socket using `socket.emit()` (the socket facade), the server must also fetch the next sequence, update the global `#topicSequence` map, and encode the event envelope.
* **Gotcha:** If the socket facade's `emit` method forgets to persist the incremented sequence back into `#topicSequence` map, all subsequent events for that topic will be stamped with the same sequence number (stuck at `1`), causing the client-side `NativeTransport` to discard all subsequent outputs as duplicate frames.

### C. Session runtime restarts
A `user-session-server` restart replaces the server end of every connection
while the browser WebSocket to the gateway stays open (`WebSocketRelay`
reconnects upstream with backoff capped at 2 s). The relay tells the page with
two frames, and `NativeTransport` treats them as a new connection epoch:
* `gateway:upstream-lost` — `received` says how many frames the relay had from
  this page. The requests among them are failed at once as retryable
  `TRANSPORT_DISCONNECTED`, and the relay drops those it still held: a request
  that is reported as failed is never sent afterwards, or it could run twice.
  Later requests are queued in the relay and answered by the new runtime.
* `gateway:upstream-reconnected` — per-topic sequences are cleared (the new
  runtime counts from 1 again, which the deduplication rule above would
  otherwise drop forever), every topic is subscribed again, and `connect` is
  dispatched. Surfaces re-register on `connect` (UiController, transient
  hosts, `ComponentBase.onReconnect()`).
On the server, a `connection` handler attached by a service that starts after
pages reconnected is still introduced to the open sockets, and the latest
fire-and-forget event a page sent before any handler for its topic existed is
handed to the first such handler. A page whose start fails only because the
runtime was away (`RPC_TIMEOUT`, `TRANSPORT_DISCONNECTED`) reloads itself with
backoff (`core/BootRetry.js`, 1 s up to 15 s). The desktop shell therefore is
not restarted when the runtime restarts; the unit's former `ExecStartPost`
shell restart was removed. Measured on the dev VM: shell surfaces registered
again about 2 s after `systemctl restart user-session-server@1000`.

---

## 6. Runtime ownership and recovery

The graphical session has three independently supervised layers:

1. `wayland-wm@wayfire.service` owns the compositor session.
2. `appmage-desktop-shell.service` owns the Rust/GTK/WebKit desktop process,
   logs to memory (copied to `$HOME/shell-desktop.log`), and restarts on failure with a bounded
   systemd start limit. Wayfire starts this user unit; it does not exec an
   unsupervised shell command.
3. `user-session-server@UID.service` owns RPC, events, and the Unix transport.
   It is bound to `user@UID.service`, stays resident for the lifetime of that
   user manager, and uses `Restart=always`. Production does not apply the
   development idle-exit timer. A packaged `user@.service.d` dependency pulls
   the matching instance in; this does not rely on an enable symlink that mkosi
   presets can remove later in image construction.

The privileged `org.appmage.Root1` D-Bus API is not hosted in any of these
processes. `appmage-dbus-server.service` owns the well-known system-bus name and
Polkit authorization. A desktop-shell crash therefore cannot grant privilege,
and an RPC restart cannot orphan host subsystem operations.

Every non-elevated built-in component launch emits `desktop-launch-app` to the
existing desktop shell. The shell creates a new GTK toplevel and WebView; it
does not spawn `shell --app-mode` or `shell --app-host`. Elevated built-ins use
a separate short-lived process to isolate the elevation token. External native,
Flatpak, Android, and Wine apps necessarily execute through their own runtimes.

Own-process app windows (`shell --app-mode`: elevated launches, startup apps and
the Installer, which must outlive the desktop shell) look like in-shell ones.
`DesktopAppRegistryService` always passes `--client-decorated`, so
`supervisor::run_app_window` builds an undecorated GTK window with no header
bar, and the page draws the shared `OsAppShellBase` title bar and
`TitlebarControls`. The window gets the same `setup_window_bridge` as an
in-shell window: `AppMageWindow.control` `minimize`, `toggle-maximize`,
`begin-move` (GDK `Toplevel::begin_move`, started by `WindowHandle` past the
drag threshold), `begin-resize`, `close`, `set-title` and `set-size` act on that
process's own toplevel, and `bind_maximize_state` keeps the restore icon right.
`--decorated` (a GTK header bar showing the display title) remains only for a
page that draws no bar of its own; no built-in launch uses it (since
2026-12-16 the Installer no longer does).

Every disposable shell-hosted WebView is bound to its native
`GtkApplicationWindow::close-request`. Trusted app JavaScript may register
bounded cleanup through `AppMageWindow.onClose(handler)` and request closure
through `AppMageWindow.close()`. App-initiated and compositor/titlebar closure
first remove the closing window from the native window registry synchronously,
so the same built-in app can be relaunched during the cleanup grace period.
Registry removal belongs to this single close coordinator rather than a later
widget-destroy notification: an old window's delayed destruction must never
remove the registry entry of its newly opened replacement. The hook path then
runs for at most 250 ms; native code mutes the view, clears
camera/microphone/display capture state, stops loading, terminates the WebKit
process, and destroys the GTK window. JavaScript chooses how to stop its own
subscriptions, workers, timers, sockets, and persist state, but cannot veto
native resource reclamation. Hiding cached OS surfaces is not a close and does
not run this lifecycle.

The desktop canvas has a readiness page while port 7070 starts. Built-in app
windows and the panel keep a native loading surface above the WebView until the
framework has mounted its layout, completed initial component RPC hydration,
and painted two animation frames. WebKit navigation completion is not treated
as application readiness.

### Session capability renewal

The gateway capability used by built-in WebViews is deliberately expiring, but
its lifecycle is bound to the graphical login rather than browser activity.
Each successful greetd login creates a random `sessionId`; the gateway records
that generation under `/run/appmage/session-capabilities/` and includes it in
the signed capability. `NativeTransport` calls `/api/session/refresh` before a
WebSocket upgrade and once per hour while connected. The endpoint can recover
an expired signed token only when its generation still matches and the UID's
runtime socket is currently active. It returns a renewed token and cookie with
`Cache-Control: no-store`. When the generation matches but the runtime socket is
absent, the runtime is restarting: the endpoint answers `503
RUNTIME_UNAVAILABLE` and issues no token (it used to answer `401`,
which stranded every page loaded during a `user-session-server` restart).

This allows suspend and long-idle recovery without turning an expired token
from a previous login into a reusable credential. A logout removes the runtime
socket, and the next login replaces the generation marker, so the old token
cannot renew against the new session. WebSocket retry alone is insufficient:
without renewal it repeatedly presents the same expired cookie and the gateway
correctly responds with `401 Invalid session`.

An explicit `401` or `403` from the renewal endpoint is terminal for that
transport instance; a `503` is not, and the transport opens its WebSocket so
the gateway relay can wait for the runtime. `NativeTransport` reports `session:refresh-error` and does
not open or retry the WebSocket with the rejected credential. Network failures
and deployments without the renewal endpoint retain bounded compatibility
fallback behavior. This distinction prevents an expired WebView from creating
an authentication retry storm while still allowing transient gateway outages
to recover.

#### 2026-08-11 long-idle incident baseline

The failure initially appeared as built-in applications reporting errors from
`RpcClient`, `NativeTransport`, and `onClose` after the VM had been idle for
approximately two hours. The session runtime and its Unix sockets were still
alive; gateway logs showed repeated `401 Invalid session`. The cause was the
fixed two-hour capability expiry combined with a client reconnect path that
kept reusing the expired token. It was independent of Waydroid.

The repaired live VM demonstrated all of the following after ending the stale
graphical session and logging in again:

- a new `/run/appmage/session-capabilities/1000.session` generation marker;
- an authenticated WebSocket relay without subsequent `401` loops;
- a resident `user-session-server@1000.service` at approximately 0–2% sampled
  CPU while idle; and
- normal RPC operation through the same runtime socket.

Regression coverage includes expired-token verification, active-generation
renewal, generation rotation, runtime-socket gating, renewal-before-WebSocket,
and terminal handling of rejected renewal. Technical Preview smoke testing
must repeat application launch after an idle interval longer than the token
TTL or use a test-only shortened `APPMAGE_SESSION_TOKEN_TTL_MS`.

Every framework window receives this top-frame API:

```javascript
window.AppMageLoader.show({
  message: "Preparing workspace…",
  spinner: true,
  spinnerSize: 32
});
window.AppMageLoader.configure({ message: "Restoring documents…" });
window.AppMageLoader.hide();
```

`spinnerSize` is constrained to 12–64 pixels. The default application bootstrap
hides the loader after `ApplicationClient.start()` and the paint barrier. Apps
may show/configure it again for their own blocking initialization. Errors hide
the native surface so the framework error UI remains visible.

Operational checks:

```text
systemctl status appmage-dbus-server user-session-server@1000
systemctl --user status appmage-desktop-shell
os-cfg rpc call AuthRpc.getClientConfig --uid 1000
journalctl -u user-session-server@1000 -b
tail -f $HOME/shell-desktop.log
```

## 7. Compositor Bridge and Workspace Isolation

Workspace state is owned by the `appmage-remote` Wayfire plugin and exposed to
the web-native shell through `AppMageCompositorService`. The stock IPC surface
alone does not provide the authoritative workspace/window relationship needed
for workspace-scoped shell state.

The target is a single AppMage compositor interface, not a workspace-only helper.
Browser components must continue to talk to the session backend through
`DesktopWindowRpc` and a future `CompositorRpc`; the backend owns the trusted
Wayfire connection through an `AppMageCompositorService`. No browser WebView
should talk directly to Wayfire IPC.

```text
Browser UI
  -> DesktopWindowRpc / CompositorRpc
  -> AppMageCompositorService
  -> AppMage Wayfire bridge plugin
  -> Wayfire internals
```

The bridge is implemented as a small Wayfire C++ plugin loaded from the
normal Wayfire plugin path and enabled in `wayfire.ini`. It should subscribe to
Wayfire compositor signals and register AppMage IPC methods through Wayfire's
IPC repository. It must stay state/control/event oriented only: no rendering,
input grabbing, widget drawing, or browser policy should live in the plugin.

Initial bridge methods:

* `appmage/get-state`: returns compositor, output, workspace, and focused-view
  state in one snapshot.
* `appmage/get-workspace-state`: returns the active workspace coordinates,
  workspace grid size, and output identity.
* `appmage/set-workspace`: switches workspace through the compositor.
* `appmage/list-views`: returns mapped views, app IDs, titles, output, workspace,
  focus, minimized, fullscreen, and sticky state.
* `appmage/list-outputs`: returns output names, geometry, scale, transform, and
  active workspace state.
* `appmage/set-view-sticky`: toggles whether a view follows all workspaces.
* `appmage/move-view-to-workspace`: moves a managed view to a target workspace.
* `appmage/subscribe`: starts an event stream for compositor changes.

Initial bridge events:

* `appmage/workspace-changed`
* `appmage/view-mapped`
* `appmage/view-unmapped`
* `appmage/view-focused`
* `appmage/view-state-changed`
* `appmage/output-changed`
* `appmage/workspace-grid-changed`

Once the bridge is proven, workspace policy should be applied in the desktop
canvas as metadata on one layout document, not as separate full desktop layouts.
Widgets, custom desktop launchers, and user-created groups should be
workspace-scoped by default. System icons such as Home and Trash should remain
global by default, with policy overrides later. The panel surface remains
global, while its effective layout may be resolved from a per-workspace profile.
Dock pins and running-window state remain global until the compositor bridge
provides one tested, identity-stable join between toplevel records and workspace
views. Hardware, clock, network, and tray state are also global system state even
when their applet placement differs between workspace profiles.

The Technical Preview workspace indicator follows the Ubuntu interaction model:
it presents a compact horizontal indicator, emphasizes the active workspace,
and opens the AppMage workspace overview when clicked. Scrolling over it changes
workspace; `Ctrl+Alt+Left/Right` remains the direct navigation path. Each
overview preview combines window geometry and identity returned by
`appmage/get-state` with the workspace-scoped desktop-canvas layout.

The shell must not use Wayfire's native Expo as its user-facing workspace
selector. Desktop and panel WebViews are global layer-shell surfaces. Native
Expo transforms normal workspace scene nodes but repeats those global layer
surfaces over every thumbnail, and an exclusive-keyboard shell surface can take
Expo's keyboard (see below). `OsWorkspaceOverview` therefore
renders inside the existing trusted `system_overlay`, displays each workspace's
own widget metadata, and activates the selected coordinates through
`DesktopWindowRpc.setWorkspace`. Wayfire remains the authoritative owner of
workspace and window state; the web shell owns only presentation and click
routing.

### The workspace overview (checked against Wayfire 0.11.0, 2026-12-16)

`OsWorkspaceOverview` follows GNOME's Activities overview: a search field, a
strip of every workspace, the current workspace large with its own wallpaper
and desktop widgets, its windows spread so none overlap (rows at one common
scale, each window keeping its shape, never above the card's scale;
`WorkspaceOverviewLayout.spreadWindows`), each with its app icon and title, and
the neighbouring workspaces peeking in at the sides. Clicking a window calls
`DesktopWindowRpc.focusCompositorView` and closes the overview; clicking a
workspace switches to it and keeps the overview open; dropping a window on a
workspace calls `DesktopWindowRpc.moveViewToWorkspace` (`vswitch/send-view`).
Typing filters the windows; Enter goes to the only match or opens the launcher
with the same text (`props.query`). Escape closes; Super closes it too
(`DesktopShortcutService` dismisses the overview instead of opening the
launcher over it). Arrow keys walk the windows and continue into the previous
or next workspace; PageUp/PageDown switch workspaces.

Live pictures are compositor mirrors (`setPreviewMirror`) drawn by
`appmage-remote` above the `system_overlay` page at **output-local logical
coordinates**. Each page rectangle is shifted by the overlay's origin, read
from `OsSystemOverlay.readViewportGeometry()`, which uses the compositor's own
work area (`workarea` on every `appmage/get-workspaces` target) and falls back
to saved panel settings only before the first compositor state. A mirror
ignores CSS clipping and transforms, so nothing carrying one is transformed,
pictures are placed after the opening fade, and a card that does not fit
wholly in the page (a peeking neighbour) is drawn by the page alone.

A workspace picture is never a full one. The desktop-background web view is one
global layer-shell surface that only shows the current workspace's widgets; any
picture including it showed the current workspace's widgets on every card
(found 2026-12-16: Desktop 2 had none but its card showed Desktop 1's; on
Desktop 2 no card showed widgets). So each card is two pictures
(`workspace_content` in `workspace_layers_node_t`):

* **windows** (`windowsOnly`): exactly the windows the overview lists
  (`overview_lists_view`, shared with the window list; walking the WORKSPACE
  layer drew unlisted shell surfaces as a black box), over transparency;
* **desktop** (`desktop`): only the BACKGROUND and BOTTOM layers, i.e. the real
  wallpaper, widgets and icons. Live for the current workspace; for another one,
  the picture `appmage-remote` took on `workspace_changed_signal` as the user
  left it, before the web view moved on. Before a workspace has been left once
  the request is refused and the page's layout sketch shows. The compositor
  keeps desktop pictures under the window pictures on the same spot.

The shell asks for these only when the target names them in `mirrorModes`; an
older plugin gets the sketch.

Nothing survives from one opening to the next: each opening reads the compositor
afresh (`getWorkspaceState` always reads, never answers from the cache), the
page and its state are emptied on close, an answer that arrives after a close is
dropped, and a picture answered after a close (or no longer wanted) is removed
again, in the page and in `AppMageCompositorService` (a clear wins over a set
that was still on its way). While open, the overview follows the compositor:
`appmage-remote` sends `appmage/windows-changed#` (window mapped, unmapped,
moved, resized, minimized or renamed; a burst becomes one event 50 ms later) to
`appmage/subscribe` subscribers, the session re-reads, and `OsSystemOverlay`
forwards `compositor-state-changed` to the open overview, which lays itself out
again. Before this, subscribers heard only workspace switches, so the cached
state kept windows closed long ago (found on a test laptop, 2026-12-16). A picture the
compositor refuses is a failure (`COMPOSITOR_REFUSED`), so the window keeps its
icon placeholder instead of an empty spot.

Swiping: a two-finger sideways touchpad scroll (wheel `deltaX`) or a one-finger
touch drag on the workspace area moves the stage (`.wo-stage`: the cards and the
spread windows) with the fingers, live pictures hidden meanwhile; it snaps to the
neighbour after a quarter of the distance or a flick, or back
(`WorkspaceSwipe`). On the desktop, three-finger horizontal swipes are Wayfire's
vswipe (Settings > Touchpad gestures); the applet follows through
`workspace_changed_signal` like every other switch.

Moving between workspaces in the overview (arrows, swipe, a card or thumbnail)
switches the real workspace at once, like GNOME: the overview draws the new
current workspace in the same frame (`withCurrent`) and calls
`DesktopWindowRpc.setWorkspace({instant: true})`, which the plugin applies with
`wset->set_workspace` instead of `request_workspace`, so vswitch's slide does
not run behind the overview. The answer carries the compositor state, which
confirms or corrects what is drawn. Every other switch keeps the animation.
A mirror request for a picture a mirror already shows (same view, or same
output, workspace and content) only moves that mirror; it is not rendered anew.

The compositor lists every output's workspaces in one list, with
`activeOutput`. The overview, the applet and `switchWorkspace` use only the
active output's (`oneOutputTargets` / `activeOutputTargets`): shown whole, a
second monitor read as extra workspaces. `just overview-perf --instance <n>`
times an opening (request, data, first frame, live pictures) and, with
`--moves`, a move; budgets 150 ms and two frames.

The panel's workspace indicator (`WorkspacesApplet`) shows only compositor
state. Every switch source (overview, shortcut, vswitch, a window activated on
another workspace, os-cfg/Assistant) changes the workspace through Wayfire and
raises `workspace_changed_signal`, which `appmage-remote` forwards; the session
server re-reads the state one read at a time (`AppMageCompositorService.refresh`:
overlapping reads on separate IPC connections could be answered out of order
and leave an older state broadcast last). The applet ignores a state with a
lower event sequence than the one shown, re-reads on every server reconnect,
and a click on another workspace's dot switches the compositor.

Why stock Expo is not the user-facing overview, from the 0.11.0 source:

* `wf::workspace_stream_node_t` (`src/output/workspace-stream.cpp`, instance
  constructor) renders every child of every output layer, and draws
  `VIEW_ROLE_DESKTOP_ENVIRONMENT` views (all layer-shell surfaces) untranslated
  in every workspace. Expo's `workspace_wall_t` is built from these streams, so
  every tile repeats the panel, the always-mapped full-screen `system_overlay`
  and the single desktop-background WebView.
* That background WebView mounts only the **current** workspace's widgets and
  launchers (workspace-scoped desktop canvas). Any compositor-side picture of
  another workspace (Expo tiles, and our own full workspace mirrors) therefore
  shows the current workspace's desktop items on every workspace. This is the
  root problem the stock switcher and our earlier mirrors shared; the overview's
  windows-only mirrors avoid it.
* Pointer input is not lost to our surfaces: `input_grab_t::grab_input(OVERLAY)`
  inserts the grab node above the OVERLAY layer. Keyboard input can be lost:
  a layer surface with `keyboard_interactive = exclusive` gets
  `focus_importance::HIGH` (`src/view/layer-shell/layer-shell-node.cpp`) and
  outranks Expo's `REGULAR` grab node.

Tests: `desktop-shell/tests/workspace-overview-layout.test.js`,
`workspace-swipe.test.js`, `workspaces-applet-follows-compositor.test.js`,
`system-ui-server/tests/compositor-state-order.test.js`, and the headless
compositor check `just test-mirror-plugin` (`--plugin-ref HEAD` shows the old
plugin failing it).

Desktop widgets, groups, application launchers, and desktop files are assigned
to a workspace by default; Home and Trash remain global. Panel configuration is
resolved through an optional per-workspace profile which inherits the global
profile until customized. Both localization policies are exposed in Workspace
Settings and default to enabled.

Bare Super is handled by the AppMage Wayfire plugin as a tap gesture, not by a
`command/release_binding`. The plugin opens Launcher only when Super is pressed
and released without another key; any chord cancels the tap, and inhibited
(locked) outputs suppress it. `Super+R` remains an explicit fallback. This
separation is required because Wayfire 0.11 stores one pending command release
binding globally and rejects other command bindings while it is armed; a
`release_binding_launcher = <super>` therefore starves every other Super chord.

The planned rollout is:

1. Add `appmage-wayfire-bridge` with workspace snapshot, workspace switching,
   and workspace-change subscription only.
2. Add `AppMageCompositorService` and route existing compositor actions through
   it, including current `vswitch` and `wm-actions` use cases.
3. Replace any direct Wayfire command usage with the AppMage compositor service
   so one interface owns all compositor activities.
4. Add workspace-scoped filtering to `OsDesktopCanvas` for widgets, icons,
   groups, and layout persistence.
5. Add settings for desktop, widget, icon, and panel workspace policy.

Maintenance risk is moderate because Wayfire plugins are tied to Wayfire's C++
ABI. The plugin must be rebuilt and smoke-tested when Wayfire is upgraded. The
required smoke tests are `list-methods`, `appmage/get-state`,
`appmage/get-workspace-state`, workspace switching, and the workspace event
stream. This work is intentionally deferred until higher-priority desktop and
settings issues are complete, but it remains the foundation for proper power
workspace isolation.

### Boot splash handoff (2026-12-16)

One rule for live and installed boots, greeter and desktop: the splash ends
on the first frame the session actually paints, never on a systemd target.

| Step | Who (privilege) | What happens on screen |
| --- | --- | --- |
| Stock `plymouth-quit(-wait).service` | conditioned off by `50-appmage-splash-handoff.conf` drop-ins (`appmage.plymouth-stock-quit` on the kernel command line restores them for debugging) | nothing: the splash stays |
| greetd starts a session | greetd (root): text mode, clear and switch to VT 7, then PAM `open_session` | the VT switch shows a cleared, cursor-less console on VT 7 |
| `pam_exec … appmage-plymouth-handoff deactivate` | PAM (root), before the session command runs | Plymouth drops DRM master so Wayfire can take the display; marker `plymouth-deactivated` |
| Wayfire starts | session | Wayfire's black `background_color` (same black as the splash) and the cursor |
| Shell surface maps | desktop shell / login shell | native loader (black, spinner and watermark at Plymouth's positions); markers `shell-desktop-first-frame` |
| Page paints | `OSDesktopInitService` on the desktop's `first-paint` → `desktop-first-paint`; `login.rs` on `login-page-ready` → `greeter-first-paint-login-page-ready` | real desktop or login page |
| `appmage-plymouth-handoff watch` | `appmage-plymouth-handoff.service` (root), pulled in by greetd | `plymouth quit --retain-splash` on the first `greeter-first-paint*`/`desktop-first-paint` marker (`plymouth-quit-first-paint`), or at the 30 s deadline (`plymouth-quit-deadline`; plain `quit` when no session ever took the display, so the console shows instead of a frozen splash) |

Session code never calls `plymouth`: plymouthd refuses every request from a
non-root client, which is why the earlier `plymouth quit --retain-splash`
calls in `appmage-live-session` and `login.rs` never had an effect and the
splash really ended at `multi-user.target` (live boot, 2026-12-16: splash
gone at 19.9 s monotonic, Wayfire's first frame at 28.0 s, a black console
in between). A preset `disable` does not stop the stock units because the
plymouth package links them statically into `multi-user.target.wants`.

Limits, by design of the stack rather than of this code:

- greetd always sets the session VT to text mode and clears it before PAM
  runs, and the kernel restores the fbdev console on that switch, so a
  blank black console frame between the splash and Wayfire cannot be
  removed without replacing greetd's terminal handling.
- wlroots modesets with its own first frame; the splash cannot be kept on
  screen once Wayfire has the display. Wayfire's background and the shell
  loader are therefore black with the splash's spinner/watermark layout,
  so the sequence reads as one screen.
- Wayfire has no option to hide the cursor until the first client frame.

The desktop shell and the login shell run with `GDK_DEBUG=no-portals`:
otherwise GTK blocks its display setup on a synchronous Settings-portal
call that waits for xdg-desktop-portal and its GTK backend to start
(3.7 s of the 2026-12-16 live boot). Markers `shell-desktop-process-start`
→ `shell-desktop-run-start` measure that gap; `just boot-timing-report`
prints the whole chain.

### What the desktop waits for at a live start (2026-12-25)

A live start should show the desktop as early as the computer allows. Measured in a virtual machine with four
processors and no graphics card, on a shared computer, so times vary by several seconds from start to start; the
processor time is steadier.

- **The drawing programs of a page.** Without a graphics card the driver translates each of them to processor code.
  That was four fifths of the work of the page's drawing thread before its first picture, and every page did it again,
  because the live session had no folder for the results. `appmage_machines_owner.py` now makes
  `/var/lib/appmage/cache/mesa/<uid>` for the live account too. It is in memory, holds
  3 MB after a start and is limited to 64 MB. It contains translated drawing programs, also those of web pages that
  bring their own, and is gone when the computer is switched off.
- **Names of accounts.** `systemd-nsresourced` was listed as a source of account names, so the first lookup started it
  and waited 3 seconds. It is no longer in that list (`systemd-nsresourced.socket.d`); its own socket is unchanged.
- **What competes with the first picture.** The installer's window starts after the desktop page's first painted frame, the
  services nobody waits for yet after that of the desktop and the panel (`OSDesktopInitService`), with a deadline of 20
  seconds. This order is for the live session only. On an installed system those services start at the panel's first
  paint and wait 12 seconds at most: ten sign-ins with each order showed no difference, and the phone, for one, takes
  calls only once its service runs. The handler of a new
  connection must not wait for that itself: the page's requests on the same connection wait for the handler.
  What the first minutes need doesn't wait: the connectivity signal, notifications, power, lock and password
  questions are started before the first page (`EAGER_SERVICES`), questions of root's services at the panel's first
  paint. Any other service starts at once when something asks for it, among them the Assistant's readiness and the
  account (`AIInferenceService`, `AppMageAccountService`), when the Assistant's window, its voice or Settings opens.

With these, starts measured next to each other took 24 to 28 seconds instead of 31, and the processor time fell from
about 70 to about 55 seconds.

## 8. Known Issues

### A. Translation of Icon and Structured Controls

`TranslationManager` treats `title` as metadata only. It must update the title
attribute and must never assign the translated title to `textContent`; doing so
destroys child image, icon, pill, and badge markup and produces visible fallback
labels during login. Static `data-i18n` content remains eligible for text
replacement, while graphical descendants are protected by `data-skip-text`.
