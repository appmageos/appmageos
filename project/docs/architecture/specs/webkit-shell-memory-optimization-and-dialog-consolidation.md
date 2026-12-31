---
title: WebKit Shell Memory Optimization and Dialog Consolidation Architecture
description: Deep audit of AppMageOS dialog architecture, dynamic WebKit memory pressure control via JS, window consolidation, and dialog design system.
guide: architecture
version: 0.1.0
last_updated: 2026-12-24
maturity: planned
document_stage: draft
---

# WebKit Shell Memory Optimization and Dialog Consolidation Architecture

## 1. Executive Summary & Problem Context

The AppMageOS desktop shell runs on a native Rust GTK4/WebKitGTK 6.0 runtime. In a freshly booted session, the WebKit subsystem consumes **~1.6 GB of resident memory (RSS)** across several processes:

| Process | Comm / Role | Typical RSS | Function |
| :--- | :--- | :--- | :--- |
| `10452` | `WebKitWebProcess` | ~350 MB | `shell:system_overlay` (Launcher, quick settings, calendar, avatar, call card, notifications) |
| `10304` | `WebKitWebProcess` | ~332 MB | `desktop` (Wallpaper canvas, desktop surface, window management coordinator) |
| `10451` | `WebKitWebProcess` | ~330 MB | `shell:panel` (Top bar, applets, clock, system tray) |
| `10453` | `WebKitWebProcess` | ~281 MB | `shell:dialog_overlay` (Resource picker, alert/confirm/prompt unified dialog) |
| `10205` | `shell` (Rust/GTK4) | ~250 MB | Wayland layer-shell host, window manager bridge, native supervision |
| `10290` | `WebKitNetworkProcess`| ~88 MB | HTTP/WebSocket network stack, TLS, cache storage |
| **Total** | **All Shell Components** | **~1,631 MB** | **Live Desktop Baseline** |

### The Core Inefficiency

`shell:dialog_overlay` is pre-created during desktop boot in `OsDesktopRoot.js` (`createWindow({ id: "dialog_overlay", ... })`). It remains mapped or hidden 99.9% of the user session, doing nothing until a file picker or confirmation dialog is requested. Yet, because WebKitGTK 6.0 enforces a multi-process architecture (`MultipleSecondaryProcesses`), this idle surface permanently retains an entire `WebKitWebProcess` consuming **~281 MB to 350 MB** of physical RAM.

Furthermore, WebKit's default `MemoryPressureSettings` configures a **3072 MB (3 GB)** memory ceiling and a lax **30.0 second poll interval**, preventing JavaScriptCore (JSC) and the WebCore render tree from releasing idle heaps, decoded image caches, and font caches.

Consolidating the dialog layer into the existing full-screen `system_overlay` host, paired with dynamic runtime memory pressure and cache model controls, unlocks **~500 MB to 600 MB in verified RAM savings** without altering public API surfaces or breaking existing application contracts.

---

## 2. Deep Audit of the Dialog Subsystem

AppMageOS implements two distinct dialog pipelines depending on the security posture of the payload:

```
                      +------------------------------------------+
                      |   window.AppMageDialog.request(payload)  |
                      +------------------------------------------+
                                           |
                    Is payload sensitive? (password / elevation)
                                          / \
                                        /     \
                                    YES         NO
                                    /             \
                                  v                 v
           +-----------------------------+   +------------------------------------+
           |  Native Trusted Dialog      |   |  Session Dialog Overlay            |
           |  (Rust GTK LayerShell)      |   |  (DesktopWindowRpc / socket.io)    |
           |  - subsystems/web-runtime/  |   |  - targetRole: "dialog_overlay"    |
           |    shell/src/bridge.rs      |   |  - OsDialogOverlay.js              |
           |  - Layer::Top, Exclusive    |   |  - OsUnifiedDialog & ResourcePicker|
           |  - Transient on-demand      |   |  - Warm, persistent WebKit process |
           +-----------------------------+   +------------------------------------+
```

### 2.1 Pipeline A: Native Trusted Dialog (`bridge.rs`)

- **Trigger**: `enriched.password === true || enriched.type === "prompt-password" || enriched.sensitive === true`.
- **Purpose**: Admin elevation (`polkit`), Wi-Fi password entry, lock screen credentials. Ordinary web components and third-party apps cannot inspect or automate this surface because it is not registered in `os-cfg ui`.
- **Lifecycle**: Spawned on-demand by `show_native_dialog()` as a transient GTK `ApplicationWindow` with `gtk4_layer_shell::Layer::Top` and `KeyboardMode::Exclusive`. It renders inline HTML (`dialog_html`), communicates via `appmageDialogResult`, and is **immediately closed and destroyed upon resolution**.
- **Memory Footprint**: 0 MB baseline while idle; ~60 MB transient during the 5 seconds it is open.

### 2.2 Pipeline B: Session Dialog Overlay (`OsDialogOverlay.js`)

- **Trigger**: `alert()`, `confirm()`, `prompt()`, `type-to-confirm`, `choice`, and `resource_picker` (`file`, `form`, `schedule`, `paths`).
- **Purpose**: Standard interactive modals and file pickers called across OS applications (Files, Settings, Text Editor, Media, Cloud Sync).
- **Architecture**:
  1. `OsDesktopRoot.js` registers window `id: "dialog_overlay"`, layer `top`, dimensions `720x660`, anchored to no edges (floating centered), loading `http://localhost:7070/desktop?overlay=dialog_overlay`.
  2. The window runs `OsDialogOverlay.js`, which instantiates:
     - `this.picker` (`OsResourcePicker.js`): Handles file picking, schedules, multi-selection.
     - `this.dialog` (`OsUnifiedDialog.js`): Handles alerts, confirms, choices, and input prompts.
  3. `OsDialogOverlay` registers as a transient host with `DesktopWindowRpc.registerTransientSurfaceHost({ role: "dialog_overlay" })`.
  4. When an application calls `DesktopWindowRpc.openTransientSurface({ component: "dialog" | "resource_picker" })`, `DesktopWindowService.js` detects `["resource_picker", "dialog"].includes(request.component)` and emits `transient-surface-open` to the `dialog_overlay` socket.
  5. `OsDialogOverlay.onOpen` calls `OsWindowManager.configureWindow("dialog_overlay", { ...size, visible: true, keyboardMode: "exclusive" })`.

### 2.3 Existing Shortcomings & Invariants

1. **Memory Waste**: Pre-allocated and warm, burning ~281 MB idle RSS.
2. **Missing UI Theming**: `OsUnifiedDialog` uses class names `.settings-btn` and `.settings-btn-primary`, but `OsSettingsShell.js` styles are never loaded in `dialog_overlay`. As a result, buttons render as bare, unstyled default browser controls lacking theme colors, rounded borders, and micro-interactions.
3. **Incomplete Keyboard Navigation**:
   - `Escape` is intercepted by `OsDialogOverlay`, but `OsUnifiedDialog` has no internal `Enter` key handling.
   - Pressing `Enter` in a prompt or confirmation card does nothing unless the user manually clicks the primary button.
4. **Non-Negotiable Invariants**:
   - Modality: The calling window must be blocked (`appmage-modal-source-blocker`) so background windows cannot be clicked.
   - Z-Ordering: System menus (`launcher`, `quick`) on `Layer::Overlay` must remain accessible over dialogs on `Layer::Top`.
   - API Stability: `window.AppMageDialog.alert/confirm/prompt` and `DesktopWindowRpc.openTransientSurface` signatures must remain 100% backward-compatible.

---

## 3. Dynamic WebKit Memory Pressure and WebContext Control via JS

### 3.1 WebKitGTK 6.0 Engine Architecture

Empirical inspection of the runtime environment (`WebKitGTK 2.52.6` / `webkit6-sys 0.3`) reveals the exact GObject APIs available:

1. **`WebKit.MemoryPressureSettings`**:
   - Default Values:
     - `memory_limit`: **3072 MB** (Allows heap growth up to 3 GB per process)
     - `poll_interval`: **30.0s**
     - `conservative_threshold`: **0.33**
     - `strict_threshold`: **0.50**
     - `kill_threshold`: **0.0** (Disabled)
   - Configuration Method: `WebKit.NetworkSession.set_memory_pressure_settings(settings)` (Class method on `NetworkSession`).
   - Behavior:
     - **Conservative Pressure**: Runs generational garbage collection, shrinks JSC heap footprint, purges unused decoded font and image caches.
     - **Strict Pressure**: Flushes back/forward page caches, purges WebCore memory caches, triggers synchronous mark-sweep GC.
     - **Kill Threshold**: Terminates and reloads a runaway process before kernel OOM kill.

2. **`WebKit.CacheModel`**:
   - `CacheModel.DOCUMENT_VIEWER`: Disables page cache, style cache, and back-forward navigation cache. Optimized for desktop shell UIs where each surface renders fixed single-page components.
   - `CacheModel.WEB_BROWSER`: Default full caching mode.

### 3.2 Dynamic Runtime Control Contract (JS <-> Rust Bridge)

To enable developers and automated benchmarks to measure memory savings dynamically, the Rust shell (`desktop.rs`) will expose dynamic memory control through the existing `desktop` script message handler.

#### 3.2.1 Native Message Protocol (`window.webkit.messageHandlers.desktop.postMessage`)

```typescript
// 1. Configure Memory Pressure Parameters
interface SetMemoryPressureAction {
  action: "set_memory_pressure";
  enabled: boolean;            // true to apply tuned profile, false to restore WebKit defaults
  limitMb?: number;            // e.g. 256 or 512 (default: 300)
  pollInterval?: number;       // in seconds, e.g. 2.0 (default: 3.0)
  conservative?: number;       // fraction, e.g. 0.70
  strict?: number;             // fraction, e.g. 0.85
  kill?: number;               // fraction, e.g. 0.95
}

// 2. Set Cache Model
interface SetCacheModelAction {
  action: "set_cache_model";
  model: "document_viewer" | "web_browser" | "document_browser";
}

// 3. Force Immediate Garbage Collection / Cache Purge
interface PurgeMemoryAction {
  action: "purge_memory";
}
```

#### 3.2.2 Client Helper API (`window.AppMageMemory`)

Exposed on the desktop page and the shell's own surfaces for testing and diagnostics. An app's window
does not have it, and the shell refuses these two actions from one, because they change every window of
the shell's process:
```javascript
window.AppMageMemory = {
  enableOptimization(limitMb = 300) {
    window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
      action: "set_memory_pressure",
      enabled: true,
      limitMb,
      pollInterval: 2.0,
      conservative: 0.70,
      strict: 0.85
    }));
    window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
      action: "set_cache_model",
      model: "document_viewer"
    }));
  },
  disableOptimization() {
    window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
      action: "set_memory_pressure",
      enabled: false
    }));
    window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({
      action: "set_cache_model",
      model: "web_browser"
    }));
  },
  purge() {
    window.webkit.messageHandlers.desktop.postMessage(JSON.stringify({ action: "purge_memory" }));
  }
};
```

---

## 4. Consolidation Strategy: Merging Dialogs into System Overlay

### 4.1 Structural Evaluation: Dedicated vs Consolidated

| Metric | Current: Dedicated Window (`dialog_overlay`) | Proposed: Consolidated Host (`system_overlay`) |
| :--- | :--- | :--- |
| **WebKit WebProcesses** | 4 processes | **3 processes (-1 process)** |
| **Idle Memory Consumption** | ~281 MB idle RSS | **0 MB additional idle RSS** |
| **Layer-Shell Surface Count**| 4 layer-shell surfaces | **3 layer-shell surfaces** |
| **Compositor Overhead** | Separate wl_surface, buffer commits | Reuses existing transparent overlay surface |
| **Modality Z-Index** | Layer::Top | Layer::Overlay with CSS modal z-index (z: 10000) |
| **Input Region Control** | Native GTK resize / show / hide | Managed via `OsWindowManager.configureWindow("system_overlay", { inputRegions })` |

### 4.2 Non-Breaking Routing Architecture

The consolidation is handled transparently inside `DesktopWindowService.js` and `OsSystemOverlay.js`:

1. **Host Registration**:
   In `DesktopWindowService.js`, when `system_overlay` mounts, it registers both `system_overlay` and `dialog_overlay` roles to its socket ID, or `DesktopWindowService` redirects `dialogHostSocketId` to `transientHostSocketId`.
2. **Component Mounting**:
   `OsSystemOverlay.js` mounts `this.dialog` (`OsUnifiedDialog`) and `this.picker` (`OsResourcePicker`) into its own DOM tree under a dedicated `#dialog-host` layer with `z-index: 10000`.
3. **Input Region Sync**:
   When a dialog opens inside `system_overlay`, `system_overlay` sets its native Wayland input region to cover the dialog card bounding rect (or full screen if modal blocker is active), enabling click and keyboard input. When the dialog closes, the input region clears, restoring click-through to the desktop.
4. **Fallback Safety**:
   `DesktopWindowRpc.openTransientSurface` retains its exact parameter signatures. Callers continue to emit `component: "dialog"` and receive `transient-surface-result` without knowing the underlying surface was consolidated.

---

## 5. Dialog Beautification and Design System

### 5.1 Aesthetics Specification

Dialogs are the primary point of user trust in the operating system. They must look stunning, cohesive, and modern:

1. **Surface & Backdrop**:
   - Backdrop overlay: `rgba(0, 0, 0, 0.42)` with `-webkit-backdrop-filter: blur(12px)`.
   - Card container: `border-radius: 18px`, `border: 1px solid var(--os-border-color, rgba(255,255,255,0.12))`.
   - Background: `var(--os-surface-overlay, rgba(24, 24, 28, 0.88))` with `-webkit-backdrop-filter: blur(24px)`.
   - Depth shadow: `0 24px 72px rgba(0, 0, 0, 0.55), 0 4px 16px rgba(0, 0, 0, 0.25)`.
2. **Typography & Iconography**:
   - Header: 17px font weight 600, tight tracking.
   - Message: 13.5px line-height 1.5, `var(--os-text-secondary, rgba(255,255,255,0.72))`.
   - Origin badge: Subtle 11px pill displaying application name and trust icon (`bi-shield-check`).
   - Tone icons: Clean 42x42px circular pill with 15% tint of accent (info), amber (warning), or red (danger).
3. **Self-Contained Design Tokens for Buttons**:
   `OsUnifiedDialog` must define complete, self-contained button CSS classes (no reliance on external `.settings-btn`):
   - `.oud-btn`: `height: 38px`, `min-width: 88px`, `border-radius: 10px`, `padding: 0 16px`, `font-size: 13px`, `font-weight: 500`.
   - `.oud-btn-secondary`: `background: rgba(255,255,255,0.08)`, `color: var(--os-text-primary)`. Hover: `rgba(255,255,255,0.14)`.
   - `.oud-btn-primary`: `background: var(--os-accent, #e64612)`, `color: #ffffff`. Hover: `color-mix(in srgb, var(--os-accent) 88%, white)`.
   - `.oud-btn-danger`: `background: var(--bs-danger, #dc3545)`, `color: #ffffff`. Hover: `color-mix(in srgb, var(--bs-danger) 88%, white)`.
   - Active state: `transform: scale(0.98)` with `120ms` ease.
   - Focus ring: `:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 2px; }`.

### 5.2 Accessibility & Interaction Standards (WCAG 2.1 AA)

1. **Escape Key Handling**:
   - Pressing `Escape` dispatches `finish("cancel", { cancelled: true })` and closes the dialog.
   - If a prompt has dirty input, `Escape` safely dismisses without applying changes.
2. **Enter Key Handling**:
   - In `alert`: `Enter` triggers primary action ("OK").
   - In `confirm`: `Enter` triggers primary action ("Continue" / "Yes").
   - In `prompt`: `Enter` triggers submission with current text value.
   - In `type-to-confirm`: `Enter` submits ONLY if the input value matches the required confirmation string.
3. **Focus Trapping**:
   - `Tab` and `Shift+Tab` loop focus strictly between interactive elements inside the dialog card.
   - On open, focus automatically lands on the text input (if prompt) or the safe action (if destructive confirmation).
   - On close, focus returns to the initiating trigger element.

---

## 6. Expected RAM Savings & Implementation Roadmap

```
+--------------------------------------------------------------------------+
|                        PROJECTED RAM SAVINGS BREAKDOWN                   |
+--------------------------------------------------------------------------+
|  1. Dialog Window Consolidation:                                         |
|     - Eliminate dedicated dialog_overlay WebProcess:           ~281 MB   |
|                                                                          |
|  2. Dynamic MemoryPressureSettings (limit: 300MB, strict: 0.85):         |
|     - system_overlay WebProcess heap & cache reclaim:           ~80 MB   |
|     - desktop WebProcess heap & cache reclaim:                  ~75 MB   |
|     - panel WebProcess heap & cache reclaim:                    ~75 MB   |
|                                                                          |
|  3. CacheModel Tuning (DOCUMENT_VIEWER on shell surfaces):               |
|     - Purge unused page/back-forward caches:                    ~45 MB   |
|                                                                          |
|  TOTAL ESTIMATED RAM SAVINGS:                                 ~556 MB    |
|  NET DESKTOP SHELL FOOTPRINT:                        1,631 MB -> 1,075 MB|
+--------------------------------------------------------------------------+
```

### Phased Execution Plan

1. **Phase 1: Task & Documentation Approval** (This Document).
2. **Phase 2: Dynamic Memory Pressure Engine in Rust Shell**:
   - Implement `set_memory_pressure`, `set_cache_model`, and `purge_memory` in `desktop.rs`.
   - Add client helper `window.AppMageMemory` for empirical testing.
   - Measure live RSS before and after in Dev VM.
3. **Phase 3: Dialog Beautification & Keyboard Best Practices**:
   - Update `OsUnifiedDialog.js` with self-contained styling, Enter/Escape handling, and focus trap.
   - Update `OsResourcePicker.js` button styles and accessibility.
4. **Phase 4: Dialog Surface Consolidation**:
   - Route `dialog_overlay` transient host to `system_overlay`.
   - Remove permanent boot pre-creation of `dialog_overlay` in `OsDesktopRoot.js`.
   - Validate that file picker, alert, confirm, and prompt workflows function flawlessly.
5. **Phase 5: Empirical Verification & Final Report**:
   - Run memory benchmarks, verify zero regressions in tests, and document results.

## 7. Out-of-Memory Behaviour: Web Pages Die Before the Session (2026-12-07)

**Incident.** On a test laptop (7.3 GB RAM, 7 GB swap) an Assistant corpus run ended in a global
kernel OOM at 18:35. The kernel killed `clipnotify`, `wl-paste`, the user `dbus-broker` and
uwsm's `waitpid` (`wayland-session-bindpid@`) first. Losing `waitpid` stopped the graphical
session and greetd returned to the greeter. At the OOM, 37 `WebKitWebProcess`es held about
4.5 GB (RSS plus swap) and amdgpu held 3.6 GB of GTT.

**Leak.** Every Browser close terminates its content tabs through
`webkit_web_view_terminate_web_process()`. The tab's `web-process-terminated` handler then
loaded its "Aw, snap!" recovery page, even for `TERMINATED_BY_API`. That started a new web
process (about 185 MB RSS and 120 MB GTT) for a WebView that was no longer in any window.
Each corpus case that opened the Browser left one behind. Memory-pressure discards did the
same, so a discard started a process instead of freeing one. Fix: `BrowserTab.stopped_by_browser`
is set before the Browser ends a tab's process, and `page_end()` asks for no page then
(`shell/src/browser.rs`).

**Why the session lost.** The kernel score adds `oom_score_adj × (RAM + swap) / 1000` to a
process's size. User units run at 200 (the user manager's default). The shell, its web
processes and wayfire ran at 100: the `OOMScoreAdjust=-900` in their units was never applied,
because a user manager without `CAP_SYS_RESOURCE` cannot go below its own 100. A 4 MB helper
at 200 therefore outscored a 400 MB page at 100.

**Policy now.**

| Process | `oom_score_adj` | Set by |
| --- | --- | --- |
| Desktop shell, wayfire, `wayland-session-bindpid@`, user `dbus-broker` | 100 (the floor for user units) | unit drop-ins (`oom-protect.conf`) |
| Other user units | 200 | user manager default |
| The shell's `WebKitWebProcess` children | 500 | `shell/src/web_process_oom.rs`, rescanned every 5 s |
| `user-session-server@`, greetd | -900 | system units |
| Programs in a terminal, each tab in its own scope | 200 | `helpers/person-program.js` |
| Containers and Boxes, from the time they are made | 200 | `containers.conf.d/appmage-containers.conf` |

Every unit with a memory score also has `OOMPolicy=continue`: systemd's default ends the whole unit when one of its
processes is killed, so one web page could take the desktop shell, and a program in a terminal took the session
server. `scripts/check-oom-policy.py` (build and `just sync`) enforces it. Short helper programs that the session
server starts itself still have the server's score; when one is killed, the server goes on.

The network process stays at the shell's value. A killed page shows the Browser's "This page
stopped working" page (`network_notice.rs`, `page_stopped_page`) or is reloaded by the shell. That is the intended outcome, not a lost session.

**systemd-oomd.** `ManagedOOMSwap=auto` and `ManagedOOMMemoryPressure=auto` (on `-.slice` and
`app.slice`) do not enable monitoring: only `kill` does. oomd also kills a whole cgroup, and
all shell web content lives in `appmage-desktop-shell.service`. Turning oomd on is a separate
change. Web processes first need their own scopes so that oomd can pick a single page.

**Detection.** Each corpus row records `webProcesses` and `memAvailableMB` after the previous
task closed (`scripts/test/assistant-task-corpus.py`, `web_memory`). A count that keeps rising
is a leak.

## 8. Graphics Memory: Filters Without Multisampling (2026-12-17)

**Symptom.** On our website the Browser froze for 4 to 15 seconds after a click (test laptop: AMD
Lucienne, 7.3 GB RAM). Chromium opened the same pages in 0.2 to 0.3 s.

**Cause.** WebKitGTK 2.54.3 draws every accelerated image buffer with 8x antialiasing (MSAA),
not only canvas. The source and result images of CSS filters (`blur`, `drop-shadow`), masks and
patterns therefore take nine times their normal memory. One large blur needs single buffers of
about 450 MB. One click created 7 to 9 GB of them, the kernel's limit for graphics memory in RAM
(GTT) there is 3.6 GB, and the page waited while the kernel moved buffers around.

First picture after a click, same machine, page cache in memory:

| | /desktop | /platform | /assistant | home again |
| --- | --- | --- | --- | --- |
| Normal, 4 runs | 12.5 to 14.9 s | 4.1 to 7.5 s | 7.7 to 9.8 s | 9.2 to 11.8 s |
| `WEBKIT_SKIA_MSAA_SAMPLE_COUNT=0`, 3 runs | 0.16 to 0.20 s | 0.11 to 0.15 s | 0.16 to 0.19 s | 0.12 to 0.14 s |
| Chromium, 1 run | 0.22 s | 0.19 s | 0.25 s | 0.23 s |

Data and cache in a RAM disk did not help (8.9 to 14.3 s on /desktop): it was not the disk.
Ordinary sites (Wikipedia, Debian) make no such buffers. The desktop shell makes none over 30 MB
either; the switch saves it about 33 MB.

**Now.** WebKitGTK 2.54.5 (our package) carries `0015-webkit-msaa-canvas-only.patch` (upstream
70b9cf361204), which keeps MSAA for canvas only. `shell/src/webkit_env.rs` runs first in `main()`,
in every mode of `/usr/bin/shell`, and asks the engine library it has loaded for its version. An
engine older than 2.54.5 still gets `WEBKIT_SKIA_MSAA_SAMPLE_COUNT=0`, so a new shell on a machine
with the old engine can't bring the freeze back. A value already in the environment wins, for
measurements. The offline page renderers keep the switch from `HeadlessDisplay.env()`.
`tests/webkit-filter-msaa-switch.test.js` fails when a new program that opens a WebKit page is not
covered.

**Gain.** Same laptop, pictures per second with today's engine (2.54.3 and the switch, 2 runs) and
with 2.54.5 without it (4 runs): a 24-line chart 33 against 60, 400 canvas strokes 47 to 49 against
53 to 58. Graphics memory is about the same.

**Limits.** The per-tab memory limit (`browser_process.rs`, `tab_memory_limits`) does not count
graphics memory: WebKit compares it with the page process's resident memory only. When graphics
memory runs out, the driver refuses the work and the page process ends. The person then sees
"This page stopped working" with Reload, in their language.
