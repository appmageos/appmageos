---
title: Native Web Browser Architecture & Design Specification
description: Exhaustive feature catalog, multi-stage roadmap, engine structure, Web UI chrome, OS integration, and automation spec for the native AppMageOS web browser.
status: active
date: 2026-08-20
guide: architecture
version: 1.4.0
last_updated: 2026-12-24
maturity: preview
---

# Native Web Browser (`org.appmage.Browser`) Specification

> **Implementation status:** This document is the target architecture, not evidence that the listed features work. The source audit performed on 2026-08-20 found foundational release blockers and many placeholder features. See the [Browser Implementation Audit and Remediation Plan](../../../../audits/browser-implementation-audit-and-remediation-plan.md) for the evidence-based implemented/missing matrix. Until that audit's P0 and P1 exit criteria pass, the browser is experimental and must not be described as a production-ready default browser.

## 1. Architectural Overview & Hybrid Process Model

The AppMageOS Web Browser is designed as a **hybrid native application** combining a customizable, responsive **Web UI Chrome** (tabs, address bar, bookmarks, downloads drawer, settings) with a high-performance, process-isolated **WebKitGTK 6.0 native engine stack**.

```
┌────────────────────────────────────────────────────────────────────────┐
│               AppMage Browser (GTK4 Top-Level Window)                  │
│                                                                        │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ Chrome WebView (AppMage Web UI: Tabs, Omnibox, Actions, Menus)   │  │
│  │ Served from local assets / system-ui-server                     │  │
│  └─────────────────────────────────┬────────────────────────────────┘  │
│                                    │ Bidirectional IPC (WebKit Bridge) │
│                                    ▼                                   │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │ Rust Shell Engine Controller (Window, Session, Tab Lifecycle)    │  │
│  └─────────────────────────────────┬────────────────────────────────┘  │
│                                    │ Native Widget Stack Switching     │
│  ┌─────────────────────────────────┴────────────────────────────────┐  │
│  │ GtkStack Container (Multi-Tab Web Content Viewports)             │  │
│  │                                                                  │  │
│  │  ┌─────────────────────────┐  ┌───────────────────────────────┐  │  │
│  │  │ [Tab 1: github.com]     │  │ [Tab 2: news.ycombinator.com] │  │  │
│  │  │ (Active Native WebView) │  │ (Suspended Background View)   │  │  │
│  │  └─────────────────────────┘  └───────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────┬───────────────────────────────────┘
                                     │ FreeDesktop & OS Services
                                     ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        AppMageOS Subsystems                            │
│  - Wayfire (Wayland EGL/DMABUF)     - org.freedesktop.secrets (Keyring)│
│  - PipeWire (Webcam/Mic/Screen)     - org.freedesktop.Notifications    │
│  - OsBrowserRpc (os-cfg automation) - xdg-desktop-portal (File Grants) │
└────────────────────────────────────────────────────────────────────────┘
```

### Key Architectural Strengths
1. **Zero CORS / `<iframe>` Framing Limits**: Web content is rendered inside dedicated top-level `WebKitWebView` instances rather than an in-page `<iframe>`. Arbitrary web pages (`google.com`, `github.com`, online banking) render with standard web security semantics (`X-Frame-Options` / CSP do not block navigation).
2. **True Process Isolation**: Each tab runs inside its own sandboxed Web Process (`WebKitWebProcessModel::MultipleSecondaryProcesses`). If a tab crashes, it does not crash the browser UI or other open tabs.
3. **Native Look & Feel**: The Chrome UI is constructed with AppMageOS's `--ab-*` token system, sharing font hierarchies, animations, dark/light themes, and context menus with the rest of the OS.
4. **Instant Tab Switching**: Tab switching toggles the visible child in `GtkStack`, requiring zero DOM reloads or frame repaints.

---

## 2. Unified Multi-Tab Shell Integration (`OsBrowserApp extends OsAppShellBase`)

The browser Chrome UI directly extends **`OsAppShellBase`** (the same foundational multi-tab shell used by Text Editor, Files, Terminal, Office, Draw, and Photos). This guarantees 100% visual and behavioral consistency across all AppMageOS applications.

```text
OsBrowserApp (Lightweight coordinator)
├── OsBrowserBus (Typed bidirectional IPC event bus)
├── OsAppShellBase (.oas-chrome)
│   ├── OsAppMenuWrap (AppMage application menu: File, Edit, View, History, Bookmarks, Window, Help)
│   ├── TabsHost (.oas-tabs-host)
│   │   ├── Horizontal/Vertical Tab List (.oas-tabs-list with audio indicator & favicons)
│   │   ├── AddTabButton (+)
│   │   └── SearchTabsButton (Opens tab search drawer)
│   ├── DragSurfaceSpacer (-webkit-app-region: drag)
│   └── TitlebarControls (Minimize, Maximize, Close)
└── OsBrowserWorkspace (.oas-workspace)
    ├── OsBrowserToolbar (Navigation buttons, progress bar, home, and action triggers)
    │   └── OsBrowserOmnibox (Smart URL parsing, !g/!ddg/!gh bangs, suggestions, HTTPS lock)
    ├── OsBrowserBookmarksBar (Foldable quick-access bookmarks strip with favicons, Ctrl+Shift+B)
    └── typed requests to cached system_overlay browser_panel
        ├── Omnibox suggestions
        ├── Find in page
        ├── Downloads
        ├── TLS summary
        └── Clear-data confirmation
```

### Modular Component Architecture & Standardized Event Bus (`OsBrowserBus.js`)
* **Typed Command Methods**: `newTab`, `switchTab`, `closeTab`, `discardTab`, `navigate`, `goBack`, `goForward`, `reload`, `stop`, `setChromeHeight`, `findInPage`, `setZoom`, `clearBrowsingData`, `getTlsInfo`, `toggleMute`.
* **Standardized Pub/Sub Events**: `tab:title`, `tab:url`, `tab:favicon`, `tab:loading`, `tab:progress`, `tab:media`, `tab:capture`, `tab:discarded`, `tab:tls`, `download:progress`.
* **AI Agent Automation Suite**: `evaluateJs`, `captureScreenshot`, `clickElement`, `typeText`.
* **Window Sizing Contracts**: Enforces `window.set_default_size(1200, 800)`, `window.set_size_request(640, 450)`, and `tab_stack.set_size_request(-1, 350)` to prevent GTK layout collapsing.

---

## 3. Exhaustive Browser Feature Catalog

### A. Navigation & Omnibox
* **Smart URL & Search Parsing**: Automatic detection of valid domains/IPs vs. search terms (dispatched to default search engine).
* **Multi-Engine Search**: Instant switching between SearXNG, DuckDuckGo, Google, Bing, and Ecosia via engine keywords (e.g. `!g`, `!ddg`).
* **Live Search & History Suggestions**: Dropdown popover combining local history matches, bookmarks, and search engine suggestions.
* **Security & TLS Verification**: Omnibox security lock badge with EV certificate details, TLS version, and mixed-content warnings.
* **Navigation Controls**: Back, Forward, Reload / Stop, and configurable Home button with long-press history dropdowns.

### B. Tab Management & Multi-Window
* **Dynamic Tab Strip**: Drag-and-drop tab reordering, close buttons, active tab glow, and audio playback indicators (with click-to-mute).
* **Tab Operations**: Pin tab, duplicate tab, close other tabs, close tabs to the right, and reopen recently closed tabs (`Ctrl+Shift+T`).
* **Multi-Window Support**: Open new windows (`Ctrl+N`), detach tabs into standalone windows, and cross-window tab dragging.
* **Pressure-driven tab discard**: WebKitGTK has no supported general-purpose `webkit_web_view_suspend()` lifecycle API. One shared service combines proportional `MemAvailable`, memory PSI, cgroup limits, swap churn, and optional zram effectiveness. Under sustained pressure it requests one globally least-recently-used eligible background tab per cooldown. The browser retains its tab identity and restoration metadata, destroys the native page WebView, and reconstructs it when selected. Active, loading, audible, fullscreen, capturing, downloading, PiP, dirty, and transaction-sensitive pages must be protected; pinned tabs are lower priority rather than immortal. URL/title restoration is implemented and live-qualified; complete WebKit history/form/scroll/transaction restoration remains target work.

### C. Session & Profiles
* **Global Session Sharing**: All standard tabs and windows share a unified `WebKitNetworkSession` (cookies, auth tokens, and storage).
* **Ephemeral Incognito Mode**: Dedicated private browsing window using `WebKitNetworkSession::new_ephemeral()` with zero disk persistence.
* **Session Restoration**: Automatic restoration of open tabs, pinned tabs, and active window positions following reboots or unexpected exits.
* **Startup Modes**: Configurable startup action (Open New Tab, Continue where you left off, or Open specific pages).

### D. Bookmarks & History
* **Bookmarks Manager**: Star toggle in Omnibox, bookmark folders, bookmark bar, and export/import (HTML format).
* **Full-Text History Search**: Chronological history log stored in local SQLite, searchable by title, domain, or visit timestamp.
* **Privacy Controls / Clear Data**: Modal to wipe browsing history, cache, cookies, and local storage over custom time ranges (Last hour, 24 hours, 7 days, All time).

### E. Downloads & Filesystem
* **Integrated Downloads Drawer**: Slide-out panel showing active download speeds, elapsed time, total size, and progress bars.
* **OS Notification Integration**: Automatic desktop toast notifications via `org.freedesktop.Notifications` when downloads complete.
* **Safe File Handling**: Direct downloads to `/home/<user>/Downloads` with executable permission warnings and mime-type verification.
* **File Actions**: "Open File", "Show in Files" (launches `OsFileManagerApp` with the target file highlighted).

### F. Privacy, Security & Content Blocking
* **Ad & Tracker Blocking**: Built-in `WebKitUserContentFilterStore` compiling EasyList and privacy rulesets directly into WebKit bytecode for zero-overhead blocking.
* **Per-Site Permissions**: Dedicated permission management bar for Geolocation, Camera, Microphone, Notifications, and Screen Sharing. Screen sharing asks each time. Going on after a certificate warning needs a real click of the person.
* **Pages opened from a file** load nothing from the web by themselves (`shell/src/local_pages.rs`). The Browser names the file and the hosts and asks; the answer holds for that file in that window. The rules are B-SEC-5 and B-PERM-1 in the app's own guide (`apps/browser/docs/usage.md`).
* **HTTPS Upgrade Policy**: Automatic HTTPS-First mode with fallback warnings for insecure HTTP connections.
* **Password Manager Integration**: Form autofill and password saving backed by the OS Keyring (`org.freedesktop.secrets` / `OsWalletApp`).

### G. In-Page Utilities
* **Find in Page (`Ctrl+F`)**: Floating search bar with instant highlighting, match count (`1 of 14`), and next/previous navigation.
* **Page Zoom Controls**: Per-host zoom level memory (50% to 300%) via `Ctrl +` / `Ctrl -` / `Ctrl 0`.
* **Fullscreen Handling** (`shell/src/browser_fullscreen.rs`): the GTK window's real state is the only truth, as in Epiphany. The tab strip and toolbar follow `notify::fullscreened`, so every way out (Escape, Super+F, a window command, a tab switch) brings them back. WebKit makes the window fullscreen for a page and restores it; the shell never does that from the page signals, so leaving a video keeps F11 fullscreen. Escape goes to WebKit while a page is fullscreen and ends F11 fullscreen otherwise. The window frame (border, radius, shadow) is off while fullscreen. Wayfire hides the panel and dock (top layer) under a fullscreen window.
* **Keyboard between page and toolbar** (`types_in_address_bar` in `shell/src/browser.rs`): the page and the toolbar are separate GTK widgets, so focusing the address field in the toolbar's page is not enough. Ctrl+L, Alt+D, F6 and Ctrl+T give the toolbar GTK's focus first; a page cannot keep these keys. Submitting an address gives the keyboard back to the page (`focus_active_tab`). Find has its own panel surface, which takes the keyboard itself.
* **Print & PDF Export**: Native print dialog integration generating clean PDFs into `~/Documents`.

### H. Developer Tools & Automation
* **Web Inspector (`F12`)**: Integrated WebKit DevTools (DOM tree, Console, Network waterfall, Storage inspector, Performance profiler).
* **Headless & Headful `os-cfg` Automation**: Direct RPC endpoint (`OsBrowserRpc`) for scripting navigation, evaluating JavaScript, clicking DOM elements, and taking element screenshots from bash scripts.
* **WebExtensions Support**: Standards-compliant WebExtension runtime allowing custom user extensions (`.xpi` / `.crx`).

---

## 3. Implementation Breakdown by Stages

```
┌────────────────────────────────────────────────────────────────────────┐
│                  STAGE 1: MVP FOUNDATION (INCOMPLETE)                  │
│  ◐ GTK4 / WebKit6 multi-tab container exists but lacks policy handling │
│  ✔ Shared app menu renders in the cached system_overlay host           │
│  ◐ IPC is fire-and-forget and implements only a subset of commands     │
│  ◐ Several controls render but have no complete native implementation  │
│  ◐ Shortcut forwarding covers chrome keys, not page link gestures      │
│  ✔ Registration in DesktopAppRegistryService exists                    │
│  ◐ Live pages render, without a production browser interaction contract│
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│              STAGE 2: DATA, DOWNLOADS & AUTOMATION                     │
│  - SQLite storage for History & Bookmarks + Omnibox auto-complete      │
│  - Downloads Drawer with progress tracking + OS Notification toasts    │
│  - In-page Find Bar (Ctrl+F) and Zoom controls                         │
│  - OsBrowserRpc exposing full CLI automation to os-cfg                 │
│  - Incognito Mode (ephemeral sessions) and multi-window spawning       │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│              STAGE 3: PRIVACY, WALLET & EXTENSIONS                     │
│  - EasyList ad-blocker & tracking prevention engine                    │
│  - Password autofill integration with AppMage Wallet (Secret Service)  │
│  - WebKit Web Inspector (F12) docking & split-pane views               │
│  - Tab suspension / memory throttling for idle background tabs         │
│  - WebExtensions runtime loader                                        │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Can We Have a Working Browser Today?

**Not as a shippable default browser in the audited implementation.**

The application can navigate live pages, but rendering a page is not equivalent to implementing browser semantics. Modifier/new-window routing, shared application menus, a first contextual page-menu adapter, and browser transient-panel routing now have real paths. Downloads, permissions, the complete contextual action set, durable browser data, and functional `os-cfg` browser automation remain incomplete. The browser has returned to the previously working bounded `GtkOverlay` composition: a stable-height chrome WebView overlays only a matching spacer, while the page stack occupies the remaining allocation. Menus, suggestions, find, downloads, TLS, and clear-data UI render in the desktop's cached `system_overlay`, never by expanding chrome over the page. This restoration has static test coverage but still requires dedicated-VM visual validation; BrimLight media/rendering compatibility therefore remains a release blocker.

### Why Stage 1 is achievable today:
1. **Pre-Existing Native Toolchain:** The local Docker builder (`appmage-shell-builder`) already has `gtk4`, `webkit6`, `soup3`, `cairo-rs`, and `tokio` configured and compiling.
2. **AppBuilder Web Component System:** All UI infrastructure (`DesktopComponentBase`, CSS variables, themes, icons) is ready to use in `system-ui-server`.
3. **Straightforward Rust Coordinator:** The GTK4 window coordinator only needs to instantiate the Chrome `WebView` and switch native content `WebView`s inside a `GtkStack`.

---

## 5. Bidirectional IPC Bridge Protocol

### A. Web UI ➔ Rust Messages (`window.webkit.messageHandlers.browser.postMessage`)

```typescript
// Tab & Navigation Control
interface NewTabAction { action: "new_tab"; url?: string; private?: boolean; active?: boolean; }
interface SwitchTabAction { action: "switch_tab"; tabId: string; }
interface CloseTabAction { action: "close_tab"; tabId: string; }
interface DuplicateTabAction { action: "duplicate_tab"; tabId: string; }
interface PinTabAction { action: "pin_tab"; tabId: string; pinned: boolean; }
interface NavigateAction { action: "navigate"; tabId: string; url: string; }
interface HistoryAction { action: "go_back" | "go_forward" | "reload" | "stop"; tabId: string; }

// Viewport & Utilities
interface FindAction { action: "find"; tabId: string; text: string; forward?: boolean; }
interface ZoomAction { action: "zoom"; tabId: string; level: number; }
interface DevToolsAction { action: "toggle_devtools"; tabId: string; }
interface PermissionResponseAction { action: "respond_permission"; tabId: string; requestId: string; allow: boolean; }
```

### B. Rust ➔ Web UI Events (Dispatched via `evaluate_javascript`)

```typescript
// Tab Updates & Progress
interface TabUpdatedEvent {
  tabId: string;
  url: string;
  title: string;
  faviconUri?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isSecure: boolean;
  isAudioPlaying: boolean;
}

interface TabProgressEvent {
  tabId: string;
  progress: number; // 0.0 to 1.0
}

interface DownloadProgressEvent {
  downloadId: string;
  filename: string;
  destination: string;
  bytesReceived: number;
  totalBytes: number;
  status: "downloading" | "completed" | "failed" | "cancelled";
}
```

---

## 6. Source ownership and agent control

Browser owns app.json, layout, root/children/panels, actual settings/history/
password helpers, private backend, linked Markdown and tests under
`subsystems/web-runtime/apps/browser/`. Native GTK/WebKit remains in
`subsystems/web-runtime/shell/src/browser.rs`; shared identity/keyring/desktop
registry and memory-pressure production remain OS infrastructure. BUILTIN_APPS
is generated from package identity, not another handwritten Browser row.

The app-owned [development guide](../../../../../user/apps/browser/development.md)
and generated contract describe exact capabilities/schemas. Plain component
command/state fields invoke/read the real root and Bus. No automation-only
Domain/Feature/CommandRegistry or AI-description file remains. Human navigation
events and menus use the same executor once; rendering/storage/native transport
helpers stay ordinary code. Private state readers redact URLs/titles.

Navigation verification reads bounded, implementation-owned native location.href,
not optimistic chrome state. This proves the requested native URL, not all
network loading or page functionality. Back/Forward/Reload are dispatch-only;
callers must independently observe their result. Tab CRUD verifies chrome state.

New Tab and shared-host Browser panels are manifest component contributions.
The common resolver retains lightweight New Tab bootstrap/native NetworkSession.
The shared overlay defers Browser panel construction until first use, then keeps
its existing cached lifetime. This does not claim ESM unloading or third-party
isolation. Backend/shared-host changes require admitted session refresh.

Private BrowserControllerService uses shared session-start policy for initial
registrations and memory-pressure events. Policy read is async at initialization;
pending replies bind to the exact socket, duplicate tab identities fail ambiguous,
and disconnect/destroy releases owned listeners/requests.

Host tests and the reusable owned private-loopback migration runner do not
qualify external sites, credentials, downloads, native permissions, media or
exhaustive security behavior. Installed evidence and remaining work are tracked separately.
