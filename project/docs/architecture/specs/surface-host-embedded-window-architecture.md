---
title: SurfaceHost Embedded Window & Wayfire Compositor Architecture
description: Comprehensive platform architecture specification covering the AppMageOS SurfaceHost platform primitive, Wayfire compositor plugin modular architecture, pre-map zero-flash guarantees, scenegraph reparenting, coordinate transforms, input/popup delegation, and Machines VM console embedding.
guide: architecture
version: 1.0.0
last_updated: 2026-12-27
maturity: preview
document_stage: production
---

# SurfaceHost: Embedded Window & Wayfire Compositor Architecture

## 1. Architectural Mission & Context

AppMageOS is an AI-first, web-native Linux operating system. Its primary user interface, shell, and built-in applications execute within a WebKitGTK-based desktop runtime. While the web-native execution model provides rapid UI development, fluid animations, and rich layout capabilities, specialized high-performance workloads require rendering and processing pipelines that cannot live within the browser DOM:

1. **Virtualization & Container Consoles (Machines)**: Real-time, 60 FPS, hardware-accelerated 3D guest display (via QEMU/Incus `virtio-vga-gl` and SPICE GL) with native keyboard/mouse capture.
2. **Native Media Playback (Media)**: Zero-copy hardware video decoding (VA-API/NVDEC) utilizing DRM/DMA-BUF GStreamer video sinks.
3. **Arbitrary Linux GUI Applications**: Seamlessly embedding legacy or native Linux software (e.g., GIMP, Inkscape, Blender, LibreOffice, CAD tools) directly inside AppMageOS workspaces, tabbed containers, or canvas layouts.
4. **Compositor Live Previews**: Rendering live, real-time interactive thumbnails for the application switcher (Alt-Tab), desktop dock, and workspace overview (Expo).

### Why Local Video Streaming Was Rejected

In earlier technical iterations, local VM consoles relied on an out-of-process media pipeline:
$$\text{SPICE Socket} \longrightarrow \text{Python Framebuffer Grab} \longrightarrow \text{H.264/VP8 Encoding} \longrightarrow \text{Local WebRTC} \longrightarrow \text{WebKit DOM}$$

This approach was abandoned due to several critical architectural blockers:
* **WebKitGTK Build Invariants**: The system WebKitGTK package in Arch Linux (`2.52.6-1`) is compiled without `-DENABLE_WEB_RTC=ON`. `RTCPeerConnection` is compiled out at the C++ engine level.
* **CPU and Memory Waste**: Copying 4K 60 FPS framebuffers across process boundaries, encoding them into video frames, and decoding them in WebKit consumed excessive CPU (20–40% per VM) and added 40–80 ms of input latency.
* **Color and Texture Degradation**: Video compression artifacts, YUV-to-RGB conversion loss, and sub-pixel text blurring severely degraded terminal and desktop clarity.

### The SurfaceHost Primitive

**SurfaceHost** replaces local streaming with a first-class compositor capability in the AppMageOS Wayfire plugin (`subsystems/wayfire-remote`). It allows trusted AppMageOS web-native applications to allocate rectangular slots in their DOM layout and host native Wayland or XWayland application windows directly inside those slots.

```
┌────────────────────────────────────────────────────────────────────────┐
│ AppMageOS Web Application (e.g., Machines)                             │
│                                                                        │
│   <div class="appmage-surface-slot" data-slot-id="machines-vm1">       │
│   [ CSS Bounds: x=240, y=120, w=1280, h=800 ]                          │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ ResizeObserver / IntersectionObserver
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ SurfaceHostController (Web Client Runtime)                             │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ webkit.messageHandlers.surface_host
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ Session RPC Bridge + Owning App Window                                 │
│ Keeps DOM geometry in host-surface-local logical coordinates          │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ Wayfire Unix Domain IPC (JSON)
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ Wayfire Compositor Plugin: subsystems/wayfire-remote/src/surface-host/ │
│                                                                        │
│  ┌───────────────────────┐             ┌────────────────────────────┐  │
│  │  SurfaceHostManager   │             │    SurfaceClaimManager     │  │
│  │  - Slot Lifecycle     │             │    - view_pre_map_signal   │  │
│  │  - IPC Routing        │             │    - Zero-Flash Token Match│  │
│  └───────────┬───────────┘             └─────────────┬──────────────┘  │
│              │                                       │                 │
│              ▼                                       ▼                 │
│  ┌───────────────────────┐             ┌────────────────────────────┐  │
│  │      SurfaceSlot      │◄────────────┤   SurfaceViewController    │  │
│  │  - translation_node_t │             │   - Scenegraph Reparenting │  │
│  │  translation + clip   │             │   - Resizing & Configures  │  │
│  └───────────┬───────────┘             └─────────────┬──────────────┘  │
│              │                                       │                 │
│              ▼                                       ▼                 │
│  ┌───────────────────────┐             ┌────────────────────────────┐  │
│  │ SurfaceInputController│             │   SurfacePopupController   │  │
│  │ - Pointer Hit-Testing │             │   - xdg_popup Unclipped    │  │
│  │ - Keyboard Seat Focus │             │   - Transient Dialog Modal │  │
│  └───────────────────────┘             └────────────────────────────┘  │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ Wayland Subsurface / Scene Reparent
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│ Native Client Surface (e.g., appmage-spice-viewer, GStreamer, Blender)  │
│ Output: Rendered at exact physical slot geometry, 0% CPU idle          │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Core Architectural Guarantees & Contracts

### 2.1 The Zero First-Frame Flash Contract

An embedded native window must **never** appear as an ordinary desktop window. It must never:
1. Map onto the default desktop or active workspace layer.
2. Trigger the `place` plugin to compute initial desktop window coordinates.
3. Trigger the `animate` plugin opening animation (fade, zoom, fire).
4. Flash on screen before being repositioned into its target DOM slot.

```
Incoming Surface Creation
          │
          ▼
┌───────────────────────────────┐
│     wf::view_pre_map_signal   │ <── PRE-MAP HOOK (Before Scene Insertion)
└──────────────┬────────────────┘
               │
               ├─► Has Matching Single-Use Token?
               │         │
               │         ├── YES ──► 1. Set VIEW_ROLE_UNMANAGED
               │         │           2. Set root_node flag: node_flags::DISABLED
               │         │           3. Detach from workspace_set_t
               │         │           4. Reparent under SurfaceSlot translation node
               │         │           5. Apply slot geometry & clip node
               │         │           6. Clear node_flags::DISABLED
               │         │           [ ZERO FRAMES ON DESKTOP ]
               │         │
               │         └── NO  ──► Proceed through normal window manager path
               │                     (place, animate, taskbar, dock)
```

**Enforcement Invariant**: Any frame rendered on the desktop before the view is attached, sized, and clipped inside its designated slot is treated as a fatal regression.

### 2.2 Token-Based Deterministic Binding

To prevent ambient identity hijacking, PID collisions across container namespaces, or spoofed `app_id` strings:
* Surface binding requires a cryptographically random 128-bit single-use token (UUIDv4).
* The token is generated by `SurfaceHostManager` upon slot reservation and bound to the requesting user ID, host view ID, and slot ID.
* The launched application receives the token via `APPMAGE_EMBED_TOKEN=<token>` and sets its Wayland `app_id` to `appmage-embed:<token>`.
* `SurfaceClaimManager` matches the surface at pre-map time, binds the view to the slot, and **immediately invalidates the token**.
* Stale tokens expire automatically after 15 seconds if the client process fails to start.

### 2.3 Window Manager Exclusion Contract

Once claimed, the embedded view is completely isolated from normal desktop management:
* **Dock / Taskbar**: Excluded from running application lists and taskbars.
* **Window Switcher (Alt-Tab)**: Excluded from `switcher` plugins.
* **Workspace Overview (Expo)**: Filtered by embedded application identity.
* **Window Snapping / Tiling**: Ignores edge resistance, snapping, and grid tiles.
* **Lifecycle Coupling**: The embedded view's lifecycle is bound to its host DOM slot and parent browser window. A closed page can't end anything itself, so the server that started the viewer watches the page's connection and ends the viewer and its slot when that connection ends and the same page does not connect again within three seconds (`ConsoleManager.watchWindow`). A viewer left behind is unseen and takes every click meant for the launcher and the menus. The compositor does the same on its side: a slot is released in the signal that says its window is unmapped, whether the window was closed, killed or lost to a crash, and the embedded view is asked to close. A slot refers to views weakly, so no request about a slot can touch a window that is gone. A click gives the embedded view the keyboard only when that view itself lies under the pointer, not when something over it does. `just test-window-slots` checks this.

* **The page over the picture**: the picture lies above everything the page draws. While a menu or a dialog of the page lies over the slot, `SurfaceHostController` hides the picture, so an app needs no code for it. On the whole screen the Machines display leaves a thin line at the top to the page: the mouse there brings the bar, and the picture moves down below it without a new size (`MachinesConsoleView.placePicture`). Visibility is set on the slot's own node, once per change, because Wayfire counts `set_enabled()`.

### 2.4 Multi-Tab Persistence & Rendering Suspension

When a user switches tabs in an AppMageOS application:
* **Tab Hidden**:
  1. The client runtime notifies the shell bridge (`visible: false`).
  2. The Wayfire plugin asserts `node_flags::DISABLED` on the slot's scene node.
  3. Wayland frame callbacks (`wl_surface.frame`) are suspended.
  4. The client application stops rendering, dropping CPU and GPU consumption to 0% while remaining alive in memory.
* **Tab Shown**:
  1. The client runtime notifies the shell bridge (`visible: true`).
  2. The Wayfire plugin clears `node_flags::DISABLED`.
  3. The client receives a frame callback and updates its buffer instantly with zero reconnection delay.
* **Tab Closed**:
  1. The slot is destroyed via IPC.
  2. If process ownership was assigned, the child process receives `SIGTERM` followed by `SIGKILL` (3s grace period).

---

## 3. Wayfire Modular Plugin Architecture

The Wayfire compositor integration lives in `subsystems/wayfire-remote` and is organized into modular, single-responsibility C++ classes under `src/surface-host/`.

### 3.1 Directory Structure & File Inventory

```
subsystems/wayfire-remote/src/
├── appmage-remote.cpp                      # Main Wayfire plugin entrypoint & IPC router
└── surface-host/
    ├── surface-host-manager.hpp            # Slot registry & IPC endpoint dispatcher
    ├── surface-host-manager.cpp
    ├── surface-slot.hpp                    # Slot data structure, geometry, & state machine
    ├── surface-slot.cpp
    ├── surface-claim-manager.hpp           # Pre-map hook, token matching, unmanaged role
    ├── surface-claim-manager.cpp
    ├── surface-view-controller.hpp         # Scenegraph translation, clipping, & resizing
    ├── surface-view-controller.cpp
    ├── surface-input-controller.hpp        # Pointer hit-testing & keyboard seat focus
    ├── surface-input-controller.cpp
    ├── surface-popup-controller.hpp        # xdg_popup unclipped anchor & transient dialogs
    └── surface-popup-controller.cpp
```

### 3.2 Scenegraph Topology & Reparenting

Wayfire 0.11 uses a scene graph model where every visible surface is represented as a tree of `wf::scene::node_t` instances. `SurfaceHost` manipulates this graph directly to graft the native client's scene node under the host application window.

```
Desktop Root Scene
└── Workspace Layer (Normal Windows)
    └── Host App Window (e.g., Machines WebKitGTK)
        ├── Window Decoration / Frame Node
        ├── WebKit Viewport Node (Web Content)
        └── SurfaceHost Container Node (wf::scene::translation_node_t)
            │ [Translation Offset: (slot_x, slot_y)]
            │ [surface_clip_node_t: (0, 0, slot_w, slot_h)]
            │
            └── Bound Client View Root Node
                ├── Client Toplevel Subsurface
                │   └── wlr_surface (Native Pixels)
                └── Popups Node (xdg_popup surfaces, unclipped)
```

#### Scenegraph Reparenting Implementation Details:
1. `SurfaceSlot` creates a `wf::scene::translation_node_t` attached to the host window's root scene node:
   ```cpp
   container_node = std::make_shared<wf::scene::translation_node_t>();
   wf::scene::add_front(host_view->get_root_node(), container_node);
   ```
2. The translation node offset is set to the slot's coordinates relative to the host window:
   ```cpp
   container_node->set_offset({slot_local_x, slot_local_y});
   ```
3. A dedicated `surface_clip_node_t` is inserted below the translation node.
   It intersects render damage, visibility, and input hit-testing with the
   slot-local rectangle. `translation_node_t` has no clipping API in Wayfire
   0.11, so clipping must not be attributed to it:
   ```cpp
   clip_node->set_size(slot_width, slot_height);
   wf::scene::add_front(container_node, clip_node);
   wf::scene::add_front(clip_node, embedded_view->get_root_node());
   ```
4. Moving or dragging the parent host window automatically translates the embedded surface with zero IPC roundtrips or coordinate desynchronization.

### 3.3 Component Breakdown

#### `SurfaceHostManager`
* **Responsibilities**:
  * Registers and routes Wayfire IPC methods (`appmage/surface-host/*`).
  * Maintains the active slot registry: `std::map<std::string, std::shared_ptr<SurfaceSlot>> slots`.
  * Manages slot lifetime, heartbeat timeouts, and cleanup on client disconnection or crash.

#### `SurfaceSlot`
* **Responsibilities**:
  * Tracks slot metadata: `slot_id`, `token`, `host_view_id`, `geometry`, `visible`, `focused`.
  * Owns the `wf::scene::translation_node_t` container.
  * Manages the slot lifecycle state machine:

```
[RESERVED] ──(Token issued)──► [WAITING_CLAIM]
                                     │
                           (view_pre_map_signal)
                                     ▼
                                 [CLAIMED]
                                     │
                             (Reparent & Size)
                                     ▼
                                 [ATTACHED] ◄──────┐
                                     │             │
                                (Hide Tab)    (Show Tab)
                                     ▼             │
                                  [HIDDEN] ────────┘
                                     │
                              (destroy-slot)
                                     ▼
                                [DESTROYED]
```

#### `SurfaceClaimManager`
* **Responsibilities**:
  * Connects to `wf::view_pre_map_signal` and `wf::new_xdg_surface_signal` at compositor startup.
  * Inspects incoming views before they are placed or rendered.
  * Extracts the claim token from the view's environment or `app_id`.
  * Validates the token against pending reservations in `SurfaceHostManager`.
  * Synchronously strips the view from desktop management:
    ```cpp
    view->set_role(wf::VIEW_ROLE_UNMANAGED);
    view->get_root_node()->set_flags(wf::scene::node_flags::DISABLED);
    ```
  * Hands off the claimed view to `SurfaceViewController` and invalidates the token.

#### `SurfaceViewController`
* **Responsibilities**:
  * Attaches the view's root scene node below the slot's translation and clip nodes.
  * Keeps the toplevel registered in its workspace set. Scene reparenting
    controls presentation; workspace-set membership remains necessary for
    output association, keyboard focus, and resize transactions.
  * Synchronizes geometry changes via native Wayland configure events:
    ```cpp
    view->set_geometry({0, 0, width, height});
    if (auto toplevel = view->toplevel()) {
        toplevel->send_configure();
    }
    ```
  * Enforces steady-state physical pixel rendering without permanent raster scaling.
  * Handles rendering suspension by toggling `node_flags::DISABLED`.

#### `SurfaceInputController`
* **Responsibilities**:
  * Keeps the clip node's input boundary identical to its render boundary.
  * Pointer motion, buttons, and axis events are delivered by Wayfire's normal
    scene-input traversal through the translation and clip nodes.
  * Any manual slot hit test must walk every parent transform. A single call to
    `container_node->to_global()` only crosses one scene-node boundary and does
    not produce compositor-global coordinates.
  * Focus delegation:
    ```cpp
    void SurfaceInputController::focus_slot(std::shared_ptr<SurfaceSlot> slot) {
        if (slot->bound_view) {
            wf::get_core().seat->focus_view(slot->bound_view);
        }
    }
    ```
  * Do not call `wlr_seat_keyboard_notify_enter()` directly. Wayfire's focused
    scene node owns the corresponding Wayland keyboard enter/leave sequence.
  * Release chord: Intercepts `Ctrl+Alt+R` globally to release keyboard focus back to the WebKit host shell.

#### `SurfacePopupController`
* **Responsibilities**:
  * Intercepts `xdg_popup` surfaces created by the embedded application.
  * Positions popups relative to the translated parent surface.
  * Popups that must escape the console bounds are reparented above the clip
    node; ordinary child content remains clipped to the slot.
  * Transient modal dialogs (e.g., file pickers, preferences) are elevated to float above the host application window:
    ```cpp
    child_view->set_toplevel_parent(slot->host_view);
    ```

---

## 4. Coordinate Transformation Pipeline

Accurate surface placement requires converting coordinates across three distinct systems:

```
┌────────────────────────────────────────────────────────┐
│ 1. WebKit DOM Coordinate Space                         │
│    - CSS Pixels via getBoundingClientRect()            │
│    - Subpixel offsets and scroll positions             │
└───────────────────────────┬────────────────────────────┘
                            │ Scale by devicePixelRatio
                            ▼
┌────────────────────────────────────────────────────────┐
│ 2. Host GTK4 Window Coordinate Space                   │
│    - GTK Widget layout boundaries                      │
│    - Client-side decoration margins & titlebar offsets │
└───────────────────────────┬────────────────────────────┘
                            │ Add Host Window Global Compositor Origin
                            ▼
┌────────────────────────────────────────────────────────┐
│ 3. Global Wayfire Compositor Space                     │
│    - Physical display pixels                           │
│    - Output scale (wp_fractional_scale_v1)             │
│    - Display rotation / transform matrix               │
└────────────────────────────────────────────────────────┘
```

### Mathematical Formulation

Given:
* $(x_{dom}, y_{dom})$: CSS bounding client rectangle of the slot element.
* $(w_{dom}, h_{dom})$: Width and height of the slot element in CSS pixels.
* $S_{webkit}$: WebKit device scale factor (`window.devicePixelRatio`).
* $(x_{chrome}, y_{chrome})$: Offset of the WebKit webview relative to the GTK window origin.
* $(x_{win}, y_{win})$: Global Wayfire coordinates of the host application window.
* $S_{output}$: Wayland output scaling factor.

The local offset inside the host window container is:
$$x_{local} = x_{chrome} + (x_{dom} \times S_{webkit})$$
$$y_{local} = y_{chrome} + (y_{dom} \times S_{webkit})$$

The physical pixel size sent to the embedded client via `send_configure` is:
$$w_{client} = \mathrm{round}(w_{dom} \times S_{webkit} \times S_{output})$$
$$h_{client} = \mathrm{round}(h_{dom} \times S_{webkit} \times S_{output})$$

---

## 5. Session Bridge & Web Client Controller

### 5.1 Session RPC Bridge

The implemented path is Web client → `SurfaceHostRpc` →
`AppMageCompositorService` → Wayfire IPC. Bounds from
`getBoundingClientRect()` remain logical coordinates relative to the owning
WebKit content surface. The slot is parented below that surface, so host-window
movement is inherited without repeated IPC updates.

`hostViewId` is authoritative when supplied. Application integrations must not
select an arbitrary `com.appmage.shell.desktop` view: app windows share that
native application ID. A compatibility resolver may use the active toplevel or
an exact app title marker, but ambiguous ownership must fail rather than attach
to the wrong scene tree.

There is currently no Rust `surface_host` WebKit message handler; older text in
this specification describing one was aspirational and has been removed.

Every app window exposes `AppMageWindow.onGeometryChange(handler)`. The native
shell emits it for GTK width/height changes caused by titlebar drag-resize,
maximize, restore, keyboard shortcuts, or compositor policy, and also dispatches
the DOM event `appmage:host-window-geometry-changed`. SurfaceHost controllers
subscribe to this event in addition to `ResizeObserver`; native window geometry
is therefore a platform event rather than a Machines-specific workaround.

### 5.2 Client Controller (`SurfaceHostController.js`)

Slots which fill a resizable application pane opt into
`resizeWithHostX`/`resizeWithHostY`. The client supplies the latest DOM layout
as the resize anchor. Wayfire then applies host-width/height deltas directly on
`view_geometry_changed_signal`, updating translation, clip, and embedded
toplevel configure in the compositor transaction. `ResizeObserver` remains the
source of truth for responsive DOM re-layout, but is no longer the only path
that reacts to native titlebar maximize, restore, or drag-resize.

In the web client application, `SurfaceHostController` binds to a DOM placeholder:

```javascript
export class SurfaceHostController {
    constructor(element, options = {}) {
        this.element = element;
        this.slotId = options.slotId || `slot-${crypto.randomUUID()}`;
        this.token = null;
        this.resizeObserver = null;
        this.intersectionObserver = null;
        this.init();
    }

    async init() {
        // Reserve slot and obtain single-use claim token
        const res = await this.sendShellCommand("create-slot", {
            slotId: this.slotId,
            bounds: this.getComputedBounds()
        });
        this.token = res.token;

        // Observe geometry changes
        this.resizeObserver = new ResizeObserver(() => this.onGeometryChanged());
        this.resizeObserver.observe(this.element);

        // Observe visibility (tab switching, scrolling)
        this.intersectionObserver = new IntersectionObserver((entries) => {
            const isVisible = entries[0].isIntersecting;
            this.sendShellCommand("update-slot", {
                slotId: this.slotId,
                visible: isVisible
            });
        });
        this.intersectionObserver.observe(this.element);
    }

    onGeometryChanged() {
        // Coalesce updates to animation frames
        if (this._rafId) cancelAnimationFrame(this._rafId);
        this._rafId = requestAnimationFrame(() => {
            this.sendShellCommand("update-slot", {
                slotId: this.slotId,
                bounds: this.getComputedBounds()
            });
        });
    }

    destroy() {
        if (this.resizeObserver) this.resizeObserver.disconnect();
        if (this.intersectionObserver) this.intersectionObserver.disconnect();
        this.sendShellCommand("destroy-slot", { slotId: this.slotId });
    }
}
```

---

## 6. Wayfire IPC Protocol Reference

SurfaceHost exposes four methods over the Wayfire JSON-framed Unix domain socket:

### 6.1 `appmage/surface-host/create-slot`
Reserves a new slot and returns a single-use claim token.

* **Request**:
```json
{
  "method": "appmage/surface-host/create-slot",
  "data": {
    "slotId": "machines-console-vm1",
    "hostViewId": 42,
    "x": 240,
    "y": 120,
    "width": 1280,
    "height": 800,
    "visible": true
  }
}
```

* **Response**:
```json
{
  "status": "ok",
  "data": {
    "slotId": "machines-console-vm1",
    "token": "d7b2a6f4-18c9-4b21-8f5e-9e7a2b1c3d4e",
    "expiresInMs": 15000
  }
}
```

### 6.2 `appmage/surface-host/update-slot`
Updates the slot geometry, visibility, or focus state.

* **Request**:
```json
{
  "method": "appmage/surface-host/update-slot",
  "data": {
    "slotId": "machines-console-vm1",
    "x": 240,
    "y": 120,
    "width": 1440,
    "height": 900,
    "visible": true,
    "focused": true
  }
}
```

* **Response**:
```json
{
  "status": "ok"
}
```

### 6.3 `appmage/surface-host/focus-slot`
Delegates compositor seat keyboard focus to the embedded view.

* **Request**:
```json
{
  "method": "appmage/surface-host/focus-slot",
  "data": {
    "slotId": "machines-console-vm1"
  }
}
```

### 6.4 `appmage/surface-host/destroy-slot`
Destroys the slot, unbinds the view, and terminates the child process if owned.

* **Request**:
```json
{
  "method": "appmage/surface-host/destroy-slot",
  "data": {
    "slotId": "machines-console-vm1",
    "terminateClient": true
  }
}
```

---

## 7. Minimal Native SPICE Viewer (`appmage-spice-viewer`)

For the Machines application, a minimal standalone C client replaces bloated external viewers and eliminates the Python bridge.

### 7.1 Architecture & Implementation (`spice-viewer/appmage-spice-viewer.c`)

```c
#include <gtk/gtk.h>
#include <spice-client-gtk.h>
#include <stdlib.h>

int main(int argc, char *argv[]) {
    gtk_init(&argc, &argv);

    const char *socket_path = NULL;
    const char *token = NULL;

    // Parse CLI options (--socket, --embed-token)
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) socket_path = argv[++i];
        if (strcmp(argv[i], "--embed-token") == 0 && i + 1 < argc) token = argv[++i];
    }

    if (!socket_path || !token) return 1;

    // Set Wayland application ID for pre-map token correlation
    char app_id[256];
    snprintf(app_id, sizeof(app_id), "appmage-embed:%s", token);
    g_set_prgname(app_id);

    // Create borderless, chrome-free GtkWindow
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    gtk_window_set_decorated(GTK_WINDOW(window), FALSE);

    // Initialize SPICE session over Unix domain socket
    SpiceSession *session = spice_session_new();
    g_object_set(session, "unix-path", socket_path, NULL);

    // Create hardware-accelerated SpiceDisplay widget
    GtkWidget *display = spice_display_new(session, 0);
    gtk_container_add(GTK_CONTAINER(window), display);

    spice_session_connect(session);
    gtk_widget_show_all(window);

    gtk_main();
    return 0;
}
```

### 7.2 Invariants & Characteristics
* **Binary Size**: < 80 KB compiled.
* **Dependencies**: Links directly to system `libspice-client-gtk-3.0.so` and `libgtk-3.so`.
* **Zero UI Overhead**: No menus, statusbars, or window decorations.
* **Direct Socket**: Connects directly to `/run/incus/<vm>/qemu.spice` over local IPC.

---

## 8. Machines Application Integration

### 8.1 Component Integration Flow

```
[User Clicks "3D Display" Tab in Machines]
                       │
                       ▼
         MachinesConsoleView.mount()
                       │
                       ├─► Allocates <div class="machines-native-console-slot">
                       │
                       ├─► Instantiates SurfaceHostController
                       │         │
                       │         ▼
                       │   create-slot IPC ──► [Wayfire allocates slot & Token]
                       │                                   │
                       ├───────────────────────────────────┘
                       │
                       ▼
       Calls MachinesRpc.startConsoleSession(vmId, token)
                       │
                       ▼
           MachinesService (Backend Daemon)
                       │
                       ├─► Resolves SPICE socket: /run/incus/ubuntu-3d-vm/qemu.spice
                       │
                       └─► Spawns: appmage-spice-viewer \
                                     --socket /run/incus/ubuntu-3d-vm/qemu.spice \
                                     --embed-token <token>
                                     │
                                     ▼
                      [Wayfire SurfaceClaimManager]
                       - Intercepts view_pre_map_signal
                       - Matches token
                       - Applies VIEW_ROLE_UNMANAGED
                       - Reparents to SurfaceSlot
                       [ ZERO-FLASH RENDERING ACTIVE ]
```

---

## 9. Security & Privilege Boundaries

1. **Restricted Shell Handler**: `window.webkit.messageHandlers.surface_host` is exposed exclusively to first-party AppMageOS internal application pages. External web views loaded in the Browser app cannot access this bridge.
2. **System Surface Denial List**: System-critical surfaces (`greeter`, `lock`, `polkit`, `keyring-unlock`) are hardcoded in `SurfaceClaimManager`'s rejection table. Any attempt to embed a security surface will fail immediately and log an alert.
3. **Single-Use Cryptographic Invalidation**: Tokens are generated via high-entropy OS randomness (`getrandom`), bound to a specific host window, and instantly invalidated upon surface claim.
4. **Child Process Sandboxing**: Applications embedded via SurfaceHost run under the user's unprivileged UID with standard cgroup resource governance.

---

## 10. Future Protocol Evolution: `appmage_surface_host_v1`

While V1 utilizes single-use tokens passed via environment and `app_id`, the architecture is structured to upgrade seamlessly to a dedicated Wayland protocol extension (`appmage-surface-host-v1.xml`):

```xml
<protocol name="appmage_surface_host_v1">
  <interface name="appmage_surface_host_manager_v1" version="1">
    <request name="bind_surface_to_slot">
      <arg name="surface" type="object" interface="wl_surface"/>
      <arg name="slot_token" type="string"/>
    </request>
  </interface>
</protocol>
```

Under this protocol, the client passes its `wl_surface` directly to the compositor interface before its first commit, eliminating the need for `app_id` token prefixes while preserving the exact same `SurfaceSlot` and scenegraph reparenting engine.

---

## 11. Empirical Verification & Quality Gates

| Test Phase | Verification Method | Pass Criteria |
| :--- | :--- | :--- |
| **Zero-Flash Validation** | 120 FPS high-speed screen capture during slot creation. | 0 frames appear on desktop, in animations, or outside slot bounds. |
| **Dynamic Resizing** | Continuous drag resizing of the host window for 30s. | Physical buffer matches slot geometry within 16ms of drag end; 0 distortion. |
| **Tab Suspension** | Switch away from Machines tab; monitor `top` / `htop`. | `appmage-spice-viewer` CPU drops to 0.0%; resumes immediately upon return. |
| **Popup Anchoring** | Open combobox or context menu inside embedded application. | Popup anchors below button; renders unclipped beyond slot boundary. |
| **Modal Dialogs** | Trigger "File -> Open" inside embedded native application. | Dialog floats as modal child over main AppMageOS window; does not trap inside slot. |
| **Benchmark Comparison** | Profile SurfaceHost vs. Python SPICE-WebRTC bridge. | CPU reduced by >85% (from ~25% to <3%); memory reduced by >60%. |
