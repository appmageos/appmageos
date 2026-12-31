---
title: Unified Transient Surface Architecture
description: Typed lifecycle, caching, placement, focus, and performance contract for every web-authored surface rendered above native application WebViews.
guide: architecture
version: 0.3.0
last_updated: 2026-12-26
maturity: implemented
---

# Unified Transient Surface Architecture

## Decision

AppMageOS has exactly one native transient UI window, `system_overlay`, and one
WebKitGTK WebView for web-authored menus, popovers, dialogs, prompts, launcher,
quick settings, calendar, context menus, and workspace UI. Applications must
not create a second overlay WebView or hardcode application UI in Rust.

`OsSystemOverlay` pre-creates registered component renderers once per desktop
session. Ordinary open/close operations activate and deactivate cached
instances; they do not create a WebKit process, reconnect a socket, reload a
route, or fetch a module.

## Flow

```text
OsAppShellBase/application/WebKit adapter
  -> DesktopWindowRpc.registerTransientSurfaceHost(system_overlay, once/reconnect)
  -> DesktopWindowRpc.openTransientSurface(typed request)
  -> DesktopWindowService
       - validate registered component
       - assign requestId and monotonic generation
       - arbitrate passive/interactive/modal lane
       - resolve window-local anchor through Wayfire geometry
       - target the registered system_overlay socket only
  -> OsSystemOverlay
       - activate cached component instance
       - render serializable props
       - measure, clamp, and place
       - configure system_overlay focus/input/visibility
  -> action/close result correlated to the source request
```

There is no legacy overlay invocation or delivery path. Launcher, quick
settings, calendar, workspace UI, screenshots, tasks, keyring prompts,
desktop/application context menus, and `OsAppShellBase` all submit typed
transient requests. The former `openOverlay` RPC/service, toggle socket event,
pending replay, context-menu delivery event, and keyring prompt event were
removed together so a second contract cannot drift back into use.
Host registration is also a typed `DesktopWindowRpc` operation bound to the
caller's authenticated Socket.IO connection; no independent registration event
or client-supplied socket identity exists.

Browser omnibox suggestions, find, downloads, TLS summaries, and clear-data
confirmation use the cached `browser_panel` renderer. Browser page context
menus use the cached application-menu renderer with WebKit hit-test data. The
native WebKit menu is suppressed, so there is one rendering contract above the
page WebView rather than a GTK fallback that can drift from browser state.

Omnibox suggestions are passive: browser chrome retains keyboard focus and
handles text, ArrowUp/ArrowDown, Enter, and Escape locally. Only the latest
compact item list and selected index cross the local transient channel,
coalesced to one update per animation frame. The host must not call
`present()` or `grab_focus()` for `keyboard: none` surfaces. Window-local
anchors use authoritative Wayfire hosted-app geometry translated by the host's
registered panel/work-area insets; omnibox panels take the anchor width and a
content-driven, viewport-bounded height.

## Request and result contract

Requests contain a registered component ID, logical lane, source application,
window instance and optional tab, coordinate space, anchor rectangle,
placement, interaction behavior, and serializable props. Arbitrary HTML,
JavaScript callbacks, URLs, and native window properties are forbidden.

Every accepted request receives a server-generated `requestId` and monotonic
`generation`. Update, action, and close operations must match both values;
stale operations cannot affect a replacement surface.

Terminal reasons include `action`, `dismissed`, `programmatic`, `toggled`,
`replaced`, `suspended-by-modal`, `source-destroyed`, `timeout`, and session
shutdown. Repeating the same legacy mouse or keyboard invocation closes that
component; invoking a different component replaces it atomically.

Ordinary user-owned menus have no implicit timeout. A deadline exists only
when the caller explicitly requests one for a time-sensitive transaction.

A request with `mustShow` (every question that only the person here can answer) also
ends as `not-shown`: the overlay did not report it on a monitor within five seconds.
That is not an answer. See [Monitors](monitors.md), "A question is seen, or it was not asked".

## Lanes and arbitration

| Lane | Examples | Rule |
|---|---|---|
| Passive | tooltip or noninteractive preview | Must not take keyboard focus. |
| Interactive | launcher, quick settings, menu, context menu, popover | One active instance; a new request replaces the previous generation. |
| Modal | credential, permission, authentication, blocking dialog | One active instance; closes the interactive surface showing; one opened later only covers it for a while (below). |
| Stacked | Quick Look over the launcher's file results or a file picker | One level above the surface showing now, which stays drawn but inert (no pointer, focus or keys; its `suspend()`/`resume()` hooks run) and hidden from screen readers. Escape, an outside click or its own close end only the stacked surface; the one under it is active again with focus where it was. Any other request replaces both (a modal one only steps aside); a server close of the surface underneath closes both. With nothing showing it opens like any other surface. (`OverlayStack.js`.) |

A question or a file window (lane "modal") is never replaced, because somebody waits for its answer.
It lives as long as its asker: when the window that asked is closed it is taken away at once, and when the page crashed
or its app was stopped within about three seconds (a live page may connect again in that time). That counts as "cancel"
(`source-destroyed`, never a yes), also for a question still waiting behind another one, and the next one comes up.
A window that is only hidden and a question of the system itself keep theirs (`desktop/TransientAskers.js`; the password
window: `close_with_asker` in `bridge.rs`).
A menu, a panel or the launcher opened meanwhile takes its place on the screen; the question keeps its
state underneath and is shown again when that surface closes (`OverlayStack`, `hide`). For 400 ms after
its return it only shows (inert, no focus), so the second half of a double click never answers it, and
the repeats of a key held since before are dropped until that key is released. When the server ends the
question, it closes, also in that time or while it is covered. The passphrase window
(`keyring_prompt`) is the exception: it doesn't step aside, it closes and its answer is "no".

All lanes share one WebView. Lanes are lifecycle/arbitration concepts, not
additional native windows.

## Coordinates and placement

Application DOM rectangles are window-local. The service resolves the source
window through a fresh `AppMageCompositorService` Wayfire IPC snapshot and
translates the anchor to logical output coordinates. The foreign-toplevel
bridge is a state fallback only because its protocol does not expose window
geometry. The renderer then applies requested
placement, collision flipping, work-area clamping, output scale, and RTL.
Applications must never guess their Wayland screen position.

Three pixel sizes meet in that translation, and on a fractionally scaled output
they differ: the compositor's window origin and the panel insets are logical
pixels, the anchor is in the source page's CSS pixels, and the overlay places
the card in its own CSS pixels. WebKitGTK does not give every web view the same
CSS pixel (2026-12-16 at 125%: the Browser in its own process has
`devicePixelRatio` 2 and 1 CSS px = 1 logical px; the system overlay has 1.693
and 1 CSS px = 0.847 logical px, so the address-bar suggestions landed over the
address field). So `TransientSurfaceClient` sends the source page's
`devicePixelRatio` with every `window` anchor, the overlay registers its own
`viewportScale` (`devicePixelRatio` and the CSS pixels per logical pixel measured
across its width) with `registerTransientSurfaceHost`, and the service converts
the anchor into the overlay's CSS pixels in one place
(`system-ui-server/src/server/desktop/TransientAnchorSpace.js`): source lengths
through device pixels (`sourceDpr / hostDpr`), logical lengths through
`cssPerLogical`. A side that reports nothing keeps the 1:1 assumption.

Renderer profiles may specialize presentation without creating another host.
For example, ordinary context menus retain the compact profile, while
`app-shell-menu` uses a wider, non-wrapping label column and a bounded scrolling
height so labels and shortcut hints remain on one line.

## Cache and performance contract

- The `system_overlay` WebView is created once and remains warm.
- Launcher, quick settings, calendar, context-menu renderer, and common dialog
  renderers are permanent session-cache entries.
- Cache renderer types, not one instance per invocation, origin, tab, or item.
- Deactivation must stop timers, animation frames, fetches, subscriptions, and
  focus traps, and must clear sensitive data and large blobs.
- Hidden components must consume no sustained CPU.
- Socket delivery is targeted to the registered overlay socket.
- Typed host-registration heartbeats are idempotent and do not log or rebuild
  state when the socket identity is unchanged.
- Warm open performs one state patch, one measurement, and at most one
  corrective placement; no WebKit process or module creation is permitted.
- The active lane registry is bounded independently of the number of opens.

## Backend-originated decisions

Root1 and other system services never open a surface or address an overlay
socket directly. They create a durable typed interaction request described by
[[universal-background-tasks-and-interaction-requests]]. The authenticated
per-user adapter subscribes to eligible requests and invokes the same
`openTransientSurface` contract used by local callers. Responses return by
request ID, generation and allowlisted action ID; the backend reauthorizes the
responder before changing system state.

This preserves one trusted warm renderer while allowing malware detections,
disk confirmations, sync conflicts and similar backend decisions to reach an
eligible session. Overlay loss does not resolve or discard the durable request.

Targets are 16–32 ms warm request-to-visible, no new WebKit process, no
background work while hidden, and immediate input-region cleanup on close.

## Native boundary

Rust owns only the persistent Wayland layer-shell surface, anchors, margins,
visibility, keyboard mode, output geometry, and input region. Component
content, styling, localization, accessibility, action models, and product
behavior remain in web code.

Fullscreen media and picture-in-picture are compositor/toplevel transitions,
not transient surfaces. Their controls and confirmations may use this API,
but their video surfaces require dedicated native lifecycle handling.

## WebKit adapters

Browser context-menu, script-dialog, permission, authentication, file chooser,
TLS, and download adapters keep the originating WebKit request alive while a
transient request is pending. Tab close, navigation, process crash, timeout,
or window destruction cancels both sides. Feature-specific OS integration
(portals, Secret Service, PipeWire, printing, notifications) remains behind
the shared renderer and is not replaced by it.

## Verification requirements

Automated coverage must prove coordinate translation, generation rejection,
lane replacement/modal arbitration, bounded warm-cache state, targeted host
delivery, component reuse, action correlation, outside/Escape/focus dismissal,
mouse/keyboard toggle parity, explicit-only deadlines, source destruction, and
input cleanup. Existing launcher, quick settings,
calendar, workspace, screenshot, keyring, desktop context menu, and panel
interaction regression suites must remain green throughout migration.

## Current implementation boundary

The host, typed RPC/service lifecycle, correlated client handle (including
non-terminal interactions), shared application-menu adapter, browser transient
panel, cached context-menu renderer, lane arbitration, and Wayfire anchor
translation are implemented. A source-tree invariant test fails if any removed
legacy invocation or delivery symbol is reintroduced. Native WebKit
page-dialog, permission, authentication, file-chooser, authoritative TLS, and
complete download adapters remain browser work; this API is their
rendering/lifecycle foundation, not their feature implementation.

The OS-owned `resource_picker` is implemented in the dedicated warm dialog
surface's modal lane for built-in
application open/save/folder selection, searchable multi-selection, relative
folder/pattern construction and backup schedule construction. Ordinary alerts,
confirmations, destructive/type-to-confirm decisions, text/choice prompts and
multi-action unsaved-work decisions share the cached `OsUnifiedDialog` there.
They follow AppMage theme tokens, RTL, forced colors and reduced motion, trap
focus, and default destructive requests to the safe action. Installer uses the
same contract for failures and destructive install confirmation.

Sensitive password, recovery-key and administrator authentication prompts do
not enter this registered DOM. Their trusted native surface identifies the
requesting app, purpose and scopes, masks input, prevents secret copy/cut/drag,
and owns the complete visible authorization transaction. Submission disables
the prompt exactly once; a failed PAM attempt clears the password, presents an
inline error, restores focus and permits a retry in that same surface. Only a
successful scoped grant, explicit cancellation, source loss, or the bounded
deadline closes the prompt and releases its source blocker. `os-cfg ui` cannot
see or operate the trusted surface. Native WebKit upload chooser
adaptation remains separate browser work because it must retain and complete a
WebKit request object, but it will render through this component.

Because the dialog host is a separate Wayland surface, browser `showModal()`
cannot make the requesting application's document inert automatically. The
shared client bridge therefore installs a reference-counted source-window
blocker before opening any modal request, marks the caller body inert, reports
slow authorization startup as progress, and restores focus only after the
correlated terminal result. Elevation requests additionally use one shared
in-flight promise per requesting application, so repeated Unlock/Install
clicks cannot create parallel credential prompts. Other application windows
and OS-owned launcher, panel and quick-settings surfaces remain interactive.
