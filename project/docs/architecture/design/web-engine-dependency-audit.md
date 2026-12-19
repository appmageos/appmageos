---
title: Web Engine Dependency Audit (WebKitGTK)
description: Where AppMageOS depends on WebKitGTK, whether an engine abstraction exists, and how much would change to move to Chromium via CEF off-screen rendering.
guide: architecture
version: 0.1.0
last_updated: 2026-12-14
maturity: concept
status: active
---

# Web Engine Dependency Audit (WebKitGTK)

The question: if AppMageOS replaced WebKitGTK with another engine (main
candidate: Chromium through CEF in off-screen rendering (OSR) mode, frames
shared as DMA-BUF and shown in our GTK4 layer-shell windows, input forwarded by
us), how much code would change, and where? The working belief was that we already have
"a proven interface", so the swap might be simple.

This is a read-only audit of the tree on 2026-12-14. It does not pick an engine.
The engine comparison and the Browser measurements are in
[Browser Engine Review (December 2026)](subsystems/web-runtime/browser-engine-review-2026-12.md).

## 1. Verdict

**Partly true.** The proven interface exists only at the boundary between web
pages and native code. The native side has no engine abstraction.

- **Engine-agnostic, and proven:**
  - The web-to-native protocol: JSON strings posted on 14 named channels
    (`desktop`, `overlay`, `loader`, `greeter`, `lock`, `browser`,
    `browserProcess`, `appmageWindow`, `appmageDialog`, `appmageDialogResult`,
    `experienceBridge`, `tls_bypass`, `retain_tab`, `password_manager`) plus
    one channel with a reply (`appmageFS`). About 107 action arms decode it.
  - All RPC, pub/sub and the UI Controller. `NativeTransport.js` is a plain
    WebSocket client, and `UiController.js` runs inside the page bundle over
    that transport. Neither has any WebKit API in it, so `os-cfg ui` would keep
    working on any engine that loads our bundle.
  - Only about 25 JS files touch the native bridge at all.
- **Not abstracted:**
  - In the native shell, `webkit6::WebView`, `UserContentManager`,
    `NetworkSession` and `WebContext` are concrete types passed everywhere. One
    example is the window map
    `HashMap<String, (ApplicationWindow, WebView)>` (`desktop.rs:286`).
  - There is no trait and no engine module: `grep "trait "` in `shell/src`
    returns nothing.
  - 20 of the 28 shell source files, and every file of `experience-host`, use
    WebKit types directly.
  - The Browser (`browser.rs`) is two very large WebKit closures:
    `create_content_tab` (lines 672-2056, about 1,380 lines) and
    `attach_browser_engine` (lines 2303-3470, about 1,170 lines).

**What this means:** the JS apps would barely change if the new engine injected
a `window.webkit.messageHandlers` shim. The native shell would be a rewrite of
most of its WebKit-facing code, plus large new work that WebKit's native GTK
widget gives us for free today: compositing, input, IME, accessibility, HiDPI,
popups and drag-and-drop.

## 2. Native inventory (Rust, `subsystems/web-runtime/shell/`, webkit6 0.3 / v2_42)

| Scope | Files | LOC |
|---|---|---|
| Shell crate, all files | 28 | 14,669 |
| Shell files that use WebKit types | 20 | 12,581 |
| Engine-agnostic shell files (`app_scope`, `app_window_options`, `browser_profile`, `camera_portal`, `greetd`, `listener_bind`, `toplevel`, `web_process_oom`) | 8 | 2,088 |
| `experience-host` (separate binary, webkit6) | 4 | 576 |
| Python PyGObject WebKit renderers (Studio `overlay-render.py`, `parity-capture.py`, `creation-render.py`) | 3 | 876 |
| Lines that name an engine API directly (lower bound, by pattern) | | ~724 |

Counts across the shell:

- 14 `WebView::builder()` sites;
- 31 `evaluate_javascript` / `call_async_javascript_function` calls;
- 18 `connect_script_message_received` and 1 with-reply handler;
- 22 `window.webkit…` references inside JS strings embedded in Rust;
- about 50 distinct WebKit signal types connected.

### 2.1 Touchpoints by function

| Function | Where (examples) | WebKit APIs used |
|---|---|---|
| WebView creation and settings | 14 builders: `desktop.rs:200,679`, `overlay.rs:57`, `lock.rs:61`, `login.rs:95`, `bridge.rs:883`, `supervisor.rs:372`, `browser.rs:925`, `browser_process.rs:243`, `spare_view.rs:120`, `external_app.rs:184`, `web_app.rs:224`. Settings: `bridge.rs:126-160`, `browser.rs:2522-2545` | `Settings` (hardware acceleration Always, WebGL, media, page cache, DNS prefetch, developer extras), `Settings::all_features()` feature flags (WebGPU off, `bridge.rs:223`), `WebsitePolicies` (autoplay), `related_view` popups, `set_background_color` |
| Script message handlers (bridge) | `desktop.rs:177-189, 582-644`, `overlay.rs:44`, `lock.rs:32`, `login.rs:127`, `supervisor.rs:199`, `bridge.rs:622,826`, `experience_bridge.rs:198`, `browser.rs:2588`, `browser_process.rs:230-240` | `UserContentManager::register_script_message_handler`, `connect_script_message_received`; with reply: raw FFI `webkit_user_content_manager_register_script_message_handler_with_reply` (`file_access.rs:374`) |
| Injected scripts and styles | `bridge.rs:265-380` (token, loader, memory, dialog APIs), `bridge.rs:166` (user stylesheet), `browser.rs:716-893` | `UserScript::new` (9), `UserScript::for_world` (3), `UserStyleSheet`, injection at document start or end, top frame or all frames |
| Script worlds | `browser.rs:13` `PAGE_WORLD = "appmage-browser"`; handlers at `browser.rs:715,757,780`; evaluation in the world at `browser.rs:2871,3300` | isolated-world handlers and evaluation (password manager, TLS bypass, keep-tab veto) |
| Evaluating JS from native code | 31 sites, for example `desktop.rs:1348,1402` (`call_async_javascript_function` for runtime ops), `supervisor.rs:85,294`, `responsiveness.rs:522` (liveness probe `"0"`), `dialog_automation.rs:210` | async evaluation with a result callback |
| Custom URI scheme | `file_access.rs:17,282-285` (`appmage-fs`) | `WebContext::register_uri_scheme`, `SecurityManager` secure and CORS-enabled |
| NetworkSession | `browser.rs:172-215` (persistent and ephemeral sessions, cookie persistence), `external_app.rs:138-216`, TLS: `browser.rs:984,1470,1786` | `NetworkSession::new` and `new_ephemeral`, `cookie_manager`, `allow_tls_certificate_for_host`, `tls_info`, `load_failed_with_tls_errors` |
| Downloads | `browser.rs:246-415` | `download_started`, `decide_destination`, `finished`/`failed` |
| Permissions | `site_permissions.rs` (467 LOC: camera, mic, screen, location, notifications, clipboard, website-data, pointer lock, media keys), `bridge.rs:185`, `browser.rs:1198-1430` | `permission_request` (8 request subclasses), `query_permission_state`, `show_notification`, `GeolocationManager` with our own positions (`site_permissions.rs:322-371`), `webkit_user_media_permission_is_for_display_device` FFI |
| Dialogs | `bridge.rs:617-1000` (dialog bridge: OS dialog over an overlay layer-shell window), `bridge.rs:742` `route_script_dialogs` on every first-party view, `browser.rs:1263,2768` (content tabs), file chooser `browser.rs:1426`, HTTP auth `browser.rs:1373,2802` | `script_dialog` (alert, confirm, prompt, beforeunload), `run_file_chooser`, `authenticate` |
| Printing | `browser.rs:3386-3410` | `PrintOperation` (GTK print dialog for free) |
| Context menus | `bridge.rs:180` (suppressed), `browser.rs:1965` | `context_menu` with `HitTestResult` |
| Find in page | `browser.rs:1936, 2980-2990` | `FindController`, `FindOptions`, `found_text`, `failed_to_find_text`, `counted_matches` |
| Favicons | `browser.rs:191,1040-1140,1449` | `WebsiteDataManager::set_favicons_enabled`, `favicon` property as `gdk::Texture` |
| Web process lifecycle and crashes | `responsiveness.rs` (1,064 LOC), `spare_view.rs` (213, prewarmed view), `tab_lifecycle.rs` (220, tab discard), `supervisor.rs:56`, `desktop.rs:739`, `browser.rs:1344`; `web_process_oom.rs` and `camera_portal.rs` depend on the WebKit process model and sandbox | `web_process_terminated` (reasons), `is_web_process_responsive`, `terminate_web_process` |
| Memory pressure | `desktop.rs:1427-1448`, `browser_process.rs:137` | `MemoryPressureSettings`, `NetworkSession::set_memory_pressure_settings`, `CacheModel::WebBrowser` |
| WebRTC (Rice) | No Rust code. Engine build only: `mkosi.custom-packages/webkitgtk-6.0/patches/0001-0002` (Rice sockets and run loops), `librice` package | — |
| Media and GStreamer | `browser.rs:2531` `enable_media`; capture state notifications (`MediaCaptureState`); env `WEBKIT_GST_DMABUF_SINK_DISABLED`, `WEBKIT_DISABLE_DMABUF_*` in session scripts and units | WebKit's GStreamer backend, VA-API through `gst-plugin-va` |
| Input, IME, touch | No custom code. WebKit's GTK widget handles keyboard, IME (GtkIMContext), touch, cursor, drag-and-drop and AT-SPI. We only add click-through input regions (`experience_bridge.rs:149-177`, `desktop.rs:658`) and a few key controllers in the Browser | none directly; it comes with the widget |
| Layer-shell embedding | `desktop.rs:141-450,1025-1203`, `overlay.rs:15`, `lock.rs:17`, `login.rs:80`, `bridge.rs:813`, `experience_bridge.rs:146` | GTK and gtk4-layer-shell only; WebView is just the window's child |
| Browser in its own process | `browser_process.rs` (400) | its own `WebContext`, memory pressure, handlers |
| Installer and other forceNative windows | `supervisor.rs` (393), launched by `DesktopAppRegistryService.js` | WebView in a native titled window, `appmageWindow` handler |
| Website data and storage | `browser.rs:3141-3260` | `WebsiteDataManager::clear`, `fetch`, `remove`, `WebsiteDataTypes` |
| UI Controller | Not native. `UiController.js` (604) runs in the page and talks over the WebSocket transport. Only `dialog_automation.rs` (auth-prompt) evaluates JS in a native dialog view | `evaluate_javascript` (1 site) |

## 3. JS side

Counts exclude vendor code and tests.

- **Native bridge:**
  - 9 files call `window.webkit.messageHandlers.*` directly (19 calls).
  - 25 files reference `window.webkit` or `messageHandlers` in any form.
  - Examples: `OsWindowManager.js`, `OsLoginShell.js`, `OsLockScreen.js`,
    `OsAppLauncher.js`, `OsSystemOverlay.js`, `OsBrowserBus.js`,
    `BrowserProcessBridge.js`, `SitePermissionBridge.js`, `WindowSize.js`,
    `ExperienceRuntimeBridge.js`, and `experience-host/assets/sdk/experience-context.js`.
  - Several of these already take an injectable `post` function
    (`SitePermissionBridge.js:22`, `BrowserProcessBridge.js:43`).
- **CSS:**
  - 65 files use `-webkit-` prefixes. Most are prefixes Chromium also supports,
    or come with the standard property next to them (scrollbar pseudo-elements,
    `line-clamp`, `background-clip`, `mask`, `user-select`, `appearance`).
  - Prefix-only `-webkit-backdrop-filter` appears in 1 smoke-test file.
  - `-webkit-caps-lock-indicator` is WebKit-only (2 files: login shell and
    unified dialog). Losing it is cosmetic.
  - `-webkit-app-region` is in 39 rules. It is inert today, and in CEF it would
    report draggable regions that we would ignore or handle.
- **WebKit workarounds that would become dead code:**
  - `ImagePaintFix.js` (WebKitGTK 2.54 paint bug);
  - `ScriptDialogGuard.js`;
  - the frame-rate caps in `VrmAvatarRenderer.js`;
  - `os-cfg.js:561` (memory report groups by `WebKitWebProcess`);
  - `WEBKIT_*` variables in `appmage-start-session`, `appmage-live-session`,
    `appmage-compositor-prepare` and `appmage-desktop-shell.service`;
  - the web-fonts fontconfig.
- **Tests:** 54 test files outside `scripts/` mention WebKit, including Rust
  tests that read the source and count `WebView::builder()` sites
  (`bridge.rs:1412`, `responsiveness.rs:1033`).

**Conclusion for JS:** inject a `window.webkit.messageHandlers.<name>.postMessage`
shim from the new engine's renderer side, and the app code needs almost no
edits. The protocol is the part that is truly proven.

## 4. Build and packaging

- **Custom packages:**
  - `mkosi.custom-packages/webkitgtk-6.0/` (recipe, Dockerfile, container
    script and 5 patches; 632 LOC in total);
  - `librice/` (PKGBUILD);
  - `libsoup3/` (untracked, in progress);
  - `image-allowlist.json` (approved WebKit and Rice digest pair);
  - `scripts/just/webkit-admission.py`, called from `scripts/build-os.sh:563`.
- **mkosi.conf:** `webkitgtk-6.0` (line 308) plus `gst-plugins-base/good/bad`,
  `gst-plugin-va` and `gst-libav` (lines 309-316, commented as WebKit media).
- **Scripts and tests:**
  - 42 WebKit-named files under `scripts/` (about 4,860 LOC: build, campaign,
    parity, soak, bench, phases, network and RTC tests);
  - 14 WebKit lines in the `Justfile`;
  - the WebKit rebuild workflow.
- **Image size (installed sizes from the 0.2 image's pacman database,
  `mkosi.cache/…main.cache`, built 2026-12-01; 4,655 MB over 710 packages):**

  | What | Installed MB |
  |---|---|
  | Custom `webkitgtk-6.0` 2.54.3-1.4 (`.runtime/custom-packages`) | 142.6 |
  | Packages only WebKit pulls in (libmanette, enchant, woff2, hyphen, harfbuzz-icu) | ~1 |
  | `appmage-librice` 0.4.3 | 3.9 |
  | **Freed by removing WebKit** | **~147** |
  | WebKit's GStreamer plugin set (good, bad, libav, va, and their only-dependents) | ~40 more, but not freeable: `appmage-streamd` (gstreamer-webrtc), gtk4, spice-gtk and xdg-desktop-portal keep GStreamer |
  | `libsoup3` | stays (spice-gtk, gssdp, tinysparql, passim) |

  CEF would add about 383 MB (Arch `cef` package, figure from the engine
  review), so the net change is about +235 MB.

## 5. Docs and specs that assume WebKit

- 106 files in `project/docs` mention WebKit, 89 of them under `architecture/`.
- Heaviest:
  - `browser-page-load-research.md`
  - `browser-implementation-audit-and-remediation-plan.md`
  - `specs/webkit-webrtc.md`
  - `browser-engine-review-2026-12.md`
  - `webkit-shell-memory-optimization-and-dialog-consolidation.md`
  - `media-player-architecture.md`
  - `surface-host-embedded-window-architecture.md`
  - `desktop-shell-integration-architecture.md`
  - `browser-app.md`
- `AGENTS.md` has 10 WebKit lines: §1 vision, §8 builder, §9 architecture,
  §11 logging table and §13 UI Controller notes.

## 6. Change estimate: CEF in OSR mode (DMA-BUF into GTK4 layer-shell windows)

LOC are rough figures for native code rewritten (R) or newly written (N).

**CEF provides natively:**

- WebRTC: drop the Rice patches, `librice` and most of the WebKit test campaign;
- codecs through FFmpeg (H.264/AAC need a proprietary-codecs build and a
  licence decision);
- passkeys;
- site compatibility;
- CDP for automation.

**New work that WebKit's widget gives us today:**

- compositing the frames;
- input;
- IME;
- accessibility;
- HiDPI;
- popups such as `<select>`;
- cursor;
- drag-and-drop;
- integrating CEF's message loop with GLib;
- the CEF render subprocess (the renderer-side code for bindings and worlds).

| Area | Size | Rough LOC | Notes |
|---|---|---|---|
| OSR view widget (DMA-BUF to `GdkDmabufTexture`, resize, frame pacing, transparency) | L | N 1,500-2,500 | Proven by others: the `cef` Rust crate has a Linux DMA-BUF import feature, and `purego-cef2gtk` does this in GTK4 on Wayland. |
| Message loop and process model (GLib ↔ CEF pump, subprocess, sandbox, `CefInitialize` per process) | L | N 400-800 | `browser_process.rs` maps onto it naturally. Sandbox and camera-portal identity change. |
| WebView creation and settings (14 sites) | M | R ~400 | `CefBrowserSettings`, `CefRequestContext`, command-line switches. |
| Message handlers and injected scripts (14 channels, about 15 scripts) | M | R ~300, N ~400 renderer side | `CefMessageRouter` or V8 bindings in `CefRenderProcessHandler`; inject the `window.webkit` shim. JS: about 0 edits. |
| Script worlds | M | R/N ~250 | CEF has no isolated-world API from the browser side. Use CDP `Page.addScriptToEvaluateOnNewDocument` with a world name, or renderer-side code. |
| JS evaluation with results (31 sites) | M | R ~300 | `ExecuteJavaScript` returns nothing, so results need a router round trip or CDP `Runtime.evaluate`. |
| Custom scheme `appmage-fs` | S | R ~150 | `CefSchemeHandlerFactory`. |
| Network sessions, cookies, TLS exceptions, proxy | M | R ~300 | `CefRequestContext` (an empty cache path makes it ephemeral), `OnCertificateError`. |
| Downloads | S | R ~150 | `CefDownloadHandler`. |
| Permissions | M | R ~500 | `CefPermissionHandler` covers media and prompts. Web Notifications and geolocation have no built-in Linux provider in CEF (verify), so we supply our own. |
| Dialogs (script, file, auth; dialog bridge) | M | R ~400 | `CefJSDialogHandler`, `CefDialogHandler`, `GetAuthCredentials`. The dialog HTML and overlay window stay. |
| Printing | M | N ~500 | On Linux CEF needs our own `CefPrintHandler` (GTK print UI), where WebKit's `PrintOperation` was a few lines. |
| Context menus | S | R ~100 | `CefContextMenuHandler`. |
| Find in page | S | R ~80 | `CefBrowserHost::Find` and `OnFindResult`. |
| Favicons | S | R ~100 | Only the favicon URL is reported; fetch it with `DownloadImage`. |
| Crash and responsiveness (`responsiveness`, `spare_view`, `tab_lifecycle`, OOM) | M | R ~500 | `OnRenderProcessTerminated` and `OnRenderProcessUnresponsive`. Renderer process names change. The prewarmed spare view may not map. |
| Memory pressure | M | R ~150 plus a design change | No `MemoryPressureSettings` equivalent; use cgroups or systemd-oomd limits instead. |
| WebRTC (Rice) | S (removal) | −(patches, librice, much of 4,860 LOC of scripts) | Native in Chromium. Camera and screen capture go through PipeWire and the portal. |
| Media and GStreamer | S code, L packaging | ~50 | Proprietary codecs mean our own CEF build or a licence. VA-API under Wayland OSR is not verified. |
| Input (keys, pointer, wheel, touch, cursor, drag-and-drop) | L | N 1,500-2,000 | GTK event controllers to `CefKeyEvent` (Windows virtual-key codes) and `CefMouseEvent`/`CefTouchEvent`; `OnCursorChange`; `StartDragging`. |
| IME | L | N 400-700 | `GtkIMContext` ↔ `ImeSetComposition`/`ImeCommitText`, `OnImeCompositionRangeChanged`. |
| Accessibility | L | N 2,000-4,000, or accept a regression | OSR exposes no AT-SPI tree. `CefAccessibilityHandler` gives raw tree updates that we would have to map to `GtkAccessible`. We ship Orca today (`mkosi.conf:374`). |
| HiDPI and fractional scale | M | N ~200 | `GetScreenInfo`. `purego-cef2gtk` reports that CEF shared-texture OSR delivers 1x frames while reporting a fractional scale, and forces 1x. |
| Popups (`<select>`, autofill) | M | N ~300 | `OnPopupShow` and the `PET_POPUP` paint must be composited by us. |
| Layer-shell embedding | S | R ~100 | The GTK and layer-shell code stays; only the child widget changes. Input regions and keyboard modes stay. |
| Installer and forceNative windows (`supervisor.rs`) | S | R ~200 | |
| Website data | M | R ~200 | No per-origin fetch-then-remove API; use CDP `Storage.clearDataForOrigin` and cookie visitors. |
| UI Controller | S | ~0 | Engine-agnostic. `dialog_automation.rs` needs a 1-site port. |
| `experience-host` | M | R ~350 | A separate binary with the same problems at a smaller scale. |
| Studio and creation renderers (PyGObject WebKit snapshots) | M/L | R ~900 | Port them to CEF OSR or headless Chromium over CDP, or keep WebKit for them, which keeps the package. |
| Build and packaging | L | new recipe, plus delete about 5.5k LOC of WebKit tooling | Build Chromium/CEF ourselves (hours of build time, ~100 GB disk) or adopt a binary distribution. Updates arrive about every 4 weeks. |
| Docs | M | ~90 architecture docs to touch, plus AGENTS.md | |

**Totals:**

- About 6-7k LOC of the 13.2k native WebKit-touching LOC would be rewritten.
- About 7-11k LOC would be newly written. Accessibility is the swing factor.
- The JS side needs about 0-30 small edits.
- Order of magnitude: several engineer-months, consistent with the review's
  "2-3 engineer-months to today's Browser feature level". That review figure
  excludes accessibility, the renderers and packaging.

### 6.1 Hardest parts

1. Accessibility in OSR: there is no AT-SPI tree, so the a11y tree must be
   bridged to GTK by us, or screen-reader support is lost.
2. Input and IME forwarding with exact parity: key-code translation,
   composition, touch, drag-and-drop and cursor.
3. The OSR compositing path: DMA-BUF import, frame pacing, fractional HiDPI
   (known 1x-frame issue), popups, transparency in layer-shell overlays.
4. Script worlds, document-start injection and JS evaluation that returns
   results, which need renderer-side code or CDP. Today they are one-line
   WebKit calls used about 50 times.
5. Packaging and update cadence: building Chromium/CEF with proprietary
   codecs, the licence, +383 MB, and a rebuild about every 4 weeks. Also
   porting the WebKit-based Studio and creation renderers, or WebKit stays in
   the image anyway.

### 6.2 A cheaper split worth costing

App and Browser windows are ordinary toplevels, not layer-shell surfaces. CEF
in windowed (Views/Ozone Wayland) mode handles input, IME and accessibility
itself. Using CEF only for the Browser (its chrome as a second `CefBrowserView`)
and keeping WebKit for the layer-shell desktop, overlays, greeter, lock and
first-party apps would avoid most of the L items above. The cost: both engines
ship (+383 MB), and the Browser loses our shared GTK chrome code.

## Sources

- Repository tree at commit `38928b71` plus the working tree (2026-12-14).
- Image package sizes: the 0.2 dev image pacman database in the mkosi
  incremental cache (2026-12-01).
- [`cef` Rust crate: Linux OSR DMA-BUF import module](https://docs.rs/crate/cef/latest/source/src/osr_texture_import/mod.rs)
- [`purego-cef2gtk`: CEF accelerated OSR into GTK4 on Wayland, 1x-scale note](https://pkg.go.dev/github.com/bnema/purego-cef2gtk)
- [CEF pull request introducing `OnAcceleratedPaint` and shared textures](https://bitbucket.org/chromiumembedded/cef/pull-requests/158)
