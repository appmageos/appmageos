---
title: Browser Implementation Audit and Remediation Plan
description: Evidence-based audit of the AppMageOS browser implementation, release blockers, feature coverage, performance risks, and the architecture required for reliable human and os-cfg operation.
guide: architecture
version: 1.8.0
last_updated: 2026-08-25
maturity: implemented
---

# Browser Implementation Audit and Remediation Plan

## Scope and verdict

This audit compares the 2026-08-20 working-tree implementation of `org.appmage.Browser` with the behavior required of the default AppMageOS browser. It covers the native GTK/WebKit engine, web chrome, user-session RPC, everyday browser interactions, privacy, performance, accessibility, and agent automation.

**Verdict: experimental prototype; not ready to ship as the default browser.** The implementation proves that AppMageOS can host native WebKitGTK content behind web-authored chrome, create and switch tabs, and perform basic navigation. It does not yet implement the browser-client responsibilities WebKit deliberately delegates to the embedding application. Several UI controls and RPCs communicate intent but do not have a working native completion path.

The user-reported clipping, permanent half-window overlay, missing Ctrl-click/new-window behavior, missing page context menu, and poor performance all agreed with the initial source-level findings. The 2026-08-20 remediation pass fixed and live-validated the surface ownership, basic navigation-disposition, launch URL, private-session ownership, and deterministic content-process shutdown defects in the dedicated `browser-work` Dev VM. The remaining matrix is still substantial, so this browser is not yet an everyday-ready default.

## What “embedded WebKitGTK” means here

Yes, page content is genuinely embedded. Each tab is a native `webkit6::WebView` stored in a GTK `Stack`. It is not an HTML iframe. The browser chrome is a separate, bounded WebView above the content stack.

That separation creates a hard compositor boundary:

```text
GTK ApplicationWindow
└── GtkOverlay
    ├── vertical GtkBox
    │   ├── chrome-height spacer
    │   └── GtkStack (one native WebKitWebView per tab)
    └── bounded chrome WebKitWebView (overlay child)
```

DOM and CSS in the chrome WebView cannot paint or receive input outside its native GTK allocation. `z-index`, `position: fixed`, and `overflow: visible` cannot cross into the content WebView. The regression was not `GtkOverlay` itself; it was enlarging its input-owning chrome child over page content. The restored known-good structure bounds chrome and its matching spacer to the same stable height. Application menus and browser panels use the desktop's one cached `system_overlay` WebView through the [Unified Transient Surface Architecture](../design/ui/unified-transient-surface-architecture.md). Browser UI must not be hardcoded as GTK/Rust popovers.

## Remediation status verified on 2026-08-20

- `browser-work` ran with 4 GB RAM and two vCPUs on isolated SSH/QGA endpoints; its boot identity was verified before every guest operation.
- The shell compiled in `appmage-shell-builder`; the latest combined browser, transient-surface, shortcut, shell-regression, and session-service run passed 50/50 tests.
- BrimLight launches through `DesktopAppRegistryRpc` with its URL preserved and native progress events, but its page frame is currently blank. A prior visible frame was not stable across the refactor and is not counted as a fix.
- The browser application menu renders above the page in `system_overlay`, uses authoritative Wayfire window geometry, stays within a bounded scrolling height, and keeps labels/shortcut hints on one line.
- Quick-menu mouse clicks and backend keyboard-shortcut invocations both live-verified the restored open/second-invocation-close toggle contract.
- Closing the focused browser removed the window and its two content WebKit processes, addressing continued background playback for that close path.
- A full `just sync` preserved the active AppMage desktop/logind session instead of returning the VM to login.
- These results do not certify every media codec/GPU path, close path, scale factor, or everyday feature. Those remain explicit exit criteria below.
- A 2026-08-21 live sample with five tabs on the originally requested two-vCPU VM reached load average 12.51; several WebKit processes consumed 20–33% CPU and the gateway consumed 58% while logging every relayed frame. Routine per-frame logging was removed, app-only sync was corrected to deploy the user-session runtime, and `browser-work` was moved to six vCPUs. This improves the test environment but does not prove GPU acceleration or satisfy the browser performance exit criteria.
- A clean 2026-08-21 renderer audit found the VM graphics device and EGL path healthy (`virtio-gpu` with `+virgl`, Wayland EGL reporting VirGL/OpenGL 4.3), but all session entry points forced GTK's retired `GSK_RENDERER=ngl` name. Current GTK warned that it had been renamed to `gl`. The launchers now consistently select `GSK_RENDERER=gl`; browser and trusted-app WebViews explicitly request WebKit's `Always` hardware-acceleration policy. After reboot, the live WebKit page process held the DRM render node, DMA-BUF handles, and explicit-sync fence descriptors, directly confirming accelerated WebKitGTK composition. The new boot had no renderer warning or WebKit crash.
- Accelerated composition is distinct from hardware video decoding. The Dev VM's VirGL VA-API device exposes `VAEntrypointVideoProc` but no codec decode profiles, so video decode remains CPU-bound in this VM. The image now includes `gst-plugin-va` so WebKit/GStreamer can automatically use VA-API decode on supported real Intel/AMD hardware. GPU/video passthrough is required to test hardware decode in a VM; a renderer flag cannot manufacture codec capabilities absent from the virtual device.
- The same pass fixed an asynchronous omnibox-panel dismissal race, explicit new-tab omnibox focus, and `Ctrl+Shift+R` hard-reload routing. These fixes have automated source/behavior coverage and require final human interaction validation.
- F11 fullscreen now uses one idempotent native presentation path for physical keyboard and `os-cfg` DOM-key invocation. Live screenshots in `browser-work` prove entry hides the desktop panel, window decoration, browser chrome WebView, and reserved spacer so page content owns the complete output; a second invocation restores the prior window and chrome layout. HTML element fullscreen is wired through WebKit `enter-fullscreen`/`leave-fullscreen` to the same primitive and has compile/static coverage; a real video/element interaction fixture remains required before marking that path fully verified.
- Camera, microphone, and display-capture state changes now propagate from native WebKit properties into the tab/controller snapshot. Tab/window teardown explicitly sets all capture states to `NONE` before terminating the WebView. Permission prompts, portal selection, persistent privacy indicators, and real-device/WebRTC qualification remain missing.
- A controlled 2026-08-21 tab-lifecycle trace found that `Ctrl+T` was owned by both `OsAppShellBase` and `OsBrowserApp`: four key presses created eight tabs and eight native page WebViews. Standard new/close/next/previous tab shortcuts now have one owner in the shared app shell, with a regression test preventing browser-local duplication. Repeating the trace produced exactly five total tabs. Four added blank tabs raised guest used memory from 1,847 MiB to 2,266 MiB (about 105 MiB per tab); closing all four removed their WebKit processes and returned used memory to 1,848 MiB after eight seconds. Normal tab close therefore reclaimed its allocation in this trace; the remaining issue is high live-tab cost and incomplete protection/session restoration, not an accumulating close leak.
- The earlier `WebKitWebProcess remains running after unit stopped` evidence belongs to installer/session-service teardown and remains a separate lifecycle defect. It must be tested independently from browser tab close. The host-side VM loss was also identified precisely: `earlyoom` terminated QEMU after its resident set reached approximately 4,143 MiB, rather than WebKit reporting a page-process crash inside the guest.
- A mixed-site pressure trace on the same 4 GiB/no-swap VM loaded `www`, `os`, `brimlight`, `omnix`, `sensi`, and `sonar.appmage.online`, followed by YouTube, Netflix, LinkedIn, Wikipedia, and GitHub. AppMage pages added approximately 43–218 MiB of guest used memory each after settling. YouTube was the first pressure cliff: it added approximately 679 MiB and reduced `MemAvailable` from 1,213 MiB to 535 MiB. Netflix later added approximately 374 MiB and LinkedIn approximately 193 MiB. The test therefore reclaimed one least-recently-used background tab whenever availability fell near 500 MiB instead of allowing host `earlyoom` to destroy QEMU. With the six most recent sites resident, guest used memory was 3,430 MiB, `MemAvailable` was 470 MiB, and 13 WebKit renderer processes consumed 1.89 GiB PSS; the three largest renderers used 469, 364, and 316 MiB PSS. Removing five background tabs then raised `MemAvailable` to 1,623 MiB and reduced renderer PSS to 877 MiB after 12 seconds, while retaining one loaded browser tab. This establishes both prompt reclamation and that fixed tab-count limits are inappropriate: site cost varies by more than an order of magnitude, and pressure decisions must use available-memory/PSI signals plus tab eligibility and observed cost.
- With zram live in the 4 GiB `browser-work` VM, the first memory-pressure implementation now samples aggregate memory, PSI, vmstat swap-in churn, the applicable cgroup limit, and every `/sys/block/zram*/mm_stat` device at a 10-second normal/2-second pressure cadence. It emits versioned `normal`/`conserve`/`reclaim`/`critical` snapshots and asks the browser controller to discard one globally ranked eligible tab per cooldown. A 2026-08-21 mixed-window trace discarded six background tabs while retaining both active tabs. `MemAvailable` recovered to 1,152 MiB; although the kernel reported 1,289 MiB of allocated swap slots, zram held only 4.4 MiB resident for 7.7 MiB original data, proving that `SwapUsed` is not a physical-fill signal. A clean repeat preserved the URLs and titles of five discarded tabs, then selecting BrimLight reconstructed its WebView and reloaded `https://brimlight.appmage.online/`. Current restoration is URL/title-level only: WebKit back/forward history, scroll/form state, POST safety, dirty-state detection, PiP/download protection, and a visible discarded-state affordance remain release blockers. The shared service is an adaptive-polling MVP; cgroup event descriptors, swap-out rate, transition-only publication, overhead qualification, and 2/8+ GiB coverage remain open work.
- The 2026-08-21 usability pass moved the generic tab context menu into the one cached transient host, implemented pin/unpin ordering and persistence, hid the tab-strip scrollbar without disabling scrolling, expanded the omnibox through all available toolbar width, and fixed find-panel controls being misclassified as outside clicks. Reopen-closed-tab and reopen-closed-window records now persist locally outside private mode. F12 opens WebKit Inspector and View Source obtains the main resource bytes from WebKit rather than relying on the unsupported `view-source:` navigation scheme.
- Following a live multi-tab OOM report, the memory-pressure service's healthy sampling interval is five seconds rather than ten; a heavy WebKit page can allocate hundreds of MiB inside the former blind interval. Pressure sampling remains restricted to small procfs/sysfs reads and tightens to two seconds only after pressure is detected.
- A follow-up live regression pass fixed Find's close control to use the transient surface's terminal action channel, made omnibox navigation close pending and visible suggestion generations and release input focus, removed the redundant inner input focus ring, and added FLIP-style insertion/reordering motion to the shared tab strip. Native Escape now exits browser fullscreen when a SPICE client consumes the second F11. In `browser-work`, Ctrl+T created exactly one native tab, Ctrl+Tab changed the controller's active tab, Ctrl+W removed it and selected its neighbor, the full new-tab page rendered, and Find close dismissed the cached overlay.
- The omnibox follow-up removed a broken handle-update path, made opens single-flight and updates latest-state-wins at animation-frame cadence, kept typing and keyboard selection in the owner WebView so the passive overlay cannot steal focus, and added content-driven height plus anchor-width sizing. Wayfire now exposes hosted application geometry instead of filtering every shell-process view, while the transient host registers panel insets to translate output coordinates into its usable viewport. Source/unit/native tests pass; post-rebuild pixel validation remains before placement is marked live-verified.
- A post-close YouTube reproduction proved that zero compositor windows did not imply browser teardown: five renderer processes remained, including one at roughly 629 MiB, and audio continued. Root-overlay `destroy` was too late/unreliable as the sole lifecycle hook. Native `close-request` now drains all browser tabs before unmap, while a generic shell helper gives trusted app JavaScript a bounded `AppMageWindow.onClose()` cleanup phase and then forcibly clears capture, mutes, stops, terminates, and destroys every disposable app WebView. Live post-restart process/audio qualification remains required before marking the orphaned-process acceptance item complete.
- Reload (`Ctrl+R`) and cache-bypassing hard reload (`Ctrl+Shift+R`) are distinct native actions. Clear Browsing Data (`Ctrl+Shift+Delete`) clears WebKit cookies/cache/storage and the browser-owned session/recently-closed history without erasing unrelated OS session tokens. Normal `just sync` now preserves WebKit cache, cookies, storage, and history; destructive cache clearing is an explicit `just sync --clear-webkit-data` diagnostic option. The former unconditional wipe made every post-sync navigation cold, erased sign-ins, and distorted performance observations.
- BrimLight's background MP4 is fetched, buffered, unpaused, and clocking; software H.264 decoding succeeds outside WebKit, but frames remain transparent when sampled from the page. This isolates the remaining defect to the WebKit/GStreamer frame-to-compositor path in the VirGL VM rather than URL routing, CSS visibility, autoplay, or a missing codec. A production workaround is not yet certified because globally disabling DMA-BUF would regress zero-copy video on real hardware; the sink path must be A/B qualified in the VM and retained only under a precise capability guard.

## Status update — 2026-08-25 (cookie/favicon/data-clear pass)

This pass verified and closed a narrow slice of the P0 privacy/security findings above, compiled through `appmage-shell-builder` (`cargo build --release` in `subsystems/web-runtime/shell`, clean build, no new warnings). None of this pass's changes were deployed to a running Dev VM or behaviorally re-verified live; they are **compile-verified only**, not runtime-verified, and must not be read as "live-verified" per this document's own standard.

- **File-URL universal access (P0):** re-checked; this item was already fixed prior to this session. `content_wv` settings at `subsystems/web-runtime/shell/src/browser.rs` (`settings.set_allow_file_access_from_file_urls(false)` and `settings.set_allow_universal_access_from_file_urls(false)`, alongside `hardware_acceleration_policy`) already disable both flags for every content tab. The matrix line above describing this as unimplemented is stale as of this pass.
- **Cookie/session persistence (P0, real gap, now fixed):** normal (non-incognito) tabs previously built their `WebView` with no explicit `NetworkSession`, falling through to WebKit's ambient `NetworkSession::default()`, and no code anywhere called `CookieManager::set_persistent_storage`. Added `get_or_init_normal_session()` in `browser.rs`, which builds one explicit `webkit6::NetworkSession::new(data_dir, data_dir)` rooted at `glib::user_data_dir()/appmage/browser`, and wires `cookie_manager().set_persistent_storage(<data_dir>/cookies.sqlite, CookiePersistentStorage::Sqlite)`. Normal tabs now request this session explicitly via `wv_builder.network_session(&normal_session)`. Private/incognito tabs are unaffected and continue to use `NetworkSession::new_ephemeral()` from the existing `private_session` field — verified by reading the surrounding branch, not just assumed. **Not yet live-verified**: an actual restart-of-shell-then-cookie-still-present trace was not run this session.
- **`clear_browsing_data` scope (P0, confirmed and fixed):** the handler previously always cleared a fixed `COOKIES | DISK_CACHE | MEMORY_CACHE | LOCAL_STORAGE` set from `NetworkSession::default()`, ignoring both the `types` and `timeRange` fields `OsBrowserBus.clearBrowsingData()` already sends. It now reads `data["types"]`/`data["timeRange"]`, maps `"cookies"/"cache"/"storage"` to their real `WebsiteDataTypes` flag groups, maps `"hour"/"day"/"week"/"all"` to a `glib::TimeSpan`, and clears the actual persistent `normal_session` (not the now-unused ambient default). A `"history"` request type is accepted but is a documented no-op: there is still no durable history store to clear (see below).
- **Favicon privacy/perf leak (P1, confirmed and fixed):** every URL/favicon change previously built `https://icons.duckduckgo.com/ip3/<domain>.ico` and sent it to the chrome WebView to fetch as an `<img>`, leaking every visited domain to a third party. This is removed. The `"favicon"` WebKit property notify handler now reads the real `WebViewExt::favicon()` texture, saves it to a scratch PNG file (`Texture::save_to_png`; the direct in-memory `save_to_png_bytes()` API needs the gdk4 `v4_6` cargo feature, which is not enabled for this GTK4 dependency version pin, so a scratch-file round trip was used instead of widening the GTK4 minimum-version requirement for the whole shell), reads it back, and dispatches a `data:image/png;base64,...` URL. The redundant favicon dispatch inside the `"uri"` notify handler (which fired before a favicon could exist) was removed; the dedicated `"favicon"` notify is now the sole source. A small dependency-free `base64_encode()` helper was added rather than pulling in a new crate for one conversion.
- **Not attempted this pass, still open:** real native TLS state for the security badge (`get_tls_info` still has no native handler), the durable SQLite visit-history store and its UI, native download lifecycle, permission-request/file-chooser handling, the "Keep Active" tab-discard-immunity flag, and the reported page-load perceived-hang investigation. These require materially more implementation and, for the hang investigation, live Dev VM reproduction; none of it should be treated as done.

## Status update — 2026-08-25 (hang investigation + Keep Active pass)

This pass targeted the two items the prior 2026-08-25 pass explicitly left open: the page-load perceived-hang complaint and the "Keep Active" discard-immunity flag. Both were built and deployed live to the active Dev VM (the `default` instance under this session's `just guest-run`/QGA path — `browser-work` was not registered/running this session), not merely compiled.

**Hang investigation — one real regression found and fixed, but not confirmed as the dominant cause:**

- `GSK_RENDERER=gl` was re-verified present and correct in all three launch entry points (`appmage-live-session`, `appmage-start-session`, `start-login-shell`); `just check-boot-branding` still passes with no `ngl` regression.
- `OsBrowserApp.js`'s `_wireBusSubscriptions()` was checked for a full `renderTabs()` call on every progress tick, per the task's specific hypothesis. It does **not**: `tab:progress`/`tab:loading` (the high-frequency `estimated-load-progress`-driven events) are handled only by `OsBrowserToolbar.js`, which does a cheap `style.transform` on a progress bar element — no DOM rebuild. Only `tab:title`/`tab:url` (low-frequency, ~1-3 times per navigation) trigger `renderTabs()`, so this specific hypothesis from the task brief was checked and ruled out as the dominant cause; it was not blindly assumed.
- A real, concrete bug was found instead: the prior session's own favicon-privacy fix (2026-08-25 cookie/favicon/data-clear pass) introduced a **synchronous disk round-trip on the GTK main thread on every WebKit `"favicon"` property notification** — `Texture::save_to_png(&tmp_path)` → `std::fs::read(&tmp_path)` → `std::fs::remove_file(&tmp_path)` in `browser.rs`. This fired during ordinary page loads, on the same thread that owns UI responsiveness. It is now replaced with an entirely in-memory path: `gtk4::gdk::pixbuf_get_from_texture(&texture)` (re-exported by the `gtk4` crate, no new Cargo dependency) followed by `Pixbuf::save_to_bufferv("png", &[])`, which never touches disk. **However**, a direct before/after microbenchmark of the exact old round-trip on this session's Dev VM (`/tmp` is tmpfs there) measured only ~0.07ms/op average over 30 iterations — too fast to plausibly be the dominant source of a perceptible hang on this VM's storage. The fix is real, is a legitimate simplification (removes a disk-I/O failure surface, a UUID-per-favicon allocation, and the gdk4 "v4_6" feature workaround comment), and would matter more on real, non-tmpfs storage, but it must **not** be reported as "the" hang fix — that would not meet this document's evidentiary bar. Root-causing the perceived hang further (e.g., instrumenting `dispatch_browser_event`/`evaluate_javascript` call volume with counters during a live navigation) was not completed this pass due to session time constraints.
- A second, separate real bug was found and fixed while investigating the favicon path: `OsBrowserApp.js`'s `_getDomainFavicon()` still constructed and returned a third-party `https://icons.duckduckgo.com/ip3/<domain>.ico` URL as an immediate placeholder on every `tab:url` event, which `renderTabs()` renders directly as an `<img src>` — meaning the prior session's native favicon-privacy fix (removing the Rust-side DuckDuckGo fetch) had **not** actually closed this leak; the JS-side placeholder still leaked every visited domain to DuckDuckGo until the real `tab:favicon` event arrived a moment later. This function now returns `null` unconditionally and relies solely on the real WebKit favicon arriving via `tab:favicon`.
- Live-verified: after `just sync` (Rust shell rebuilt via `appmage-shell-builder`/`cargo build --release`, clean, no new warnings; both `appmage-desktop-shell.service` and `user-session-server` restarted by the sync itself), the browser launched via `os-cfg rpc call DesktopAppRegistryRpc.launchApp` against `https://www.wikipedia.org` and a screenshot (`just screenshot`) confirmed the page rendered fully, unclipped, with working chrome, within a few seconds of the RPC call returning. This is a functional smoke test, not a rigorous before/after timing benchmark of the original complaint — no numeric perceived-hang measurement exists for this pass, and that gap is called out explicitly rather than glossed over.

**"Keep Active" tab-freeze-protection — implemented and live-tested against the real service code:**

- Added a per-tab `keepActive` boolean, distinct from `pinned`. In `OsAppShellBase.js` (shared tab-strip/context-menu component used by Browser, Files, Terminal, etc.), `showTabContextMenu()` now adds a "Keep This Tab Active" / "Stop Keeping Tab Active" item gated to `config.appId === "org.appmage.Browser"`, backed by a new `setTabKeepActive(tabId, keepActive)` method mirroring the existing `setTabPinned`.
- `renderTabs()` now stamps `row.dataset.keepActive = "true"` and renders a persistent `bi-shield-fill-check` marker distinct from the pin icon, with a tooltip explaining the protection.
- `OsBrowserApp.js`'s `_isTabProtected(tab)` — the single function that both computes `protectedFromDiscard` for the published browser-controller snapshot and gates the client-side `memory-pressure:discard` handler — now includes `tab.keepActive` alongside the existing active/loading/media/capture/fullscreen/downloading checks. This is the same exclusion path audible/capturing/PiP tabs already use; no new/parallel logic was created server-side.
- Persistence follows the existing `pinned` pattern exactly (per this document's own required convention, no durable DB): `keepActive` is included in `newTab()`'s tab object, `_browserControllerSnapshot()`, `saveBrowserState()`/`restoreBrowserState()` (`localStorage["appmage.browser.session"]`), and is skipped for incognito sessions like all other persisted browser state.
- **Live-verified against the unmodified, real `BrowserControllerService.js`** (not a reimplemented mock): a driver script instantiated the actual service class, registered a fake client with four tabs (active, an older unprotected background tab, a pinned tab, and a `keepActive` tab marked as the most-stale by `lastActivatedAt`), and called `discardOneForPressure()` repeatedly. Round 1 discarded the oldest unprotected tab; round 2 (after that tab was gone) discarded the pinned tab, never the keep-active one; round 3, with only the active and keep-active tabs left, correctly found **no** eligible victim (`discardOneForPressure()` returned `false`) rather than discarding the protected tab. This proves the exclusion is enforced by the real production discard-ranking code, end to end from the client-computed `protectedFromDiscard` field through to `discardOneForPressure`'s candidate filter (`if (tab.active || tab.discarded || tab.protectedFromDiscard) continue;`). It does not exercise the native GTK/WebKit tab-destruction path itself (that part of the pipeline was already live-qualified in the 2026-08-21 pressure-lifecycle pass and was not changed this session).
- `tests/browser-app.test.js` was extended with assertions covering the `keepActive` inclusion in `_isTabProtected`, the browser-controller snapshot, session persistence, the `tab-keep-active-toggle` event, `setTabKeepActive`, the `data-keep-active` dataset stamp, and the marker class. All 13 tests in `browser-app.test.js`/`browser-bus.test.js` pass.
- **Not done this pass:** a full in-VM trace showing a real memory-pressure event discard a background tab while a `keepActive`-flagged tab survives inside the actual running browser window (as opposed to the direct-service-call trace above); an accessible/keyboard-only path to toggle Keep Active without the mouse-driven context menu; and extending the flag to other tab-owning apps' context menus (deliberately scoped to Browser only, matching this task's brief).

## Evidence and critical findings

### P0 — Chrome overlay ownership made page content inaccessible (remediated foundation)

Initial evidence:

- `browser.rs` creates a `GtkOverlay`, makes the page stack its main child, and adds the chrome WebView as an overlay.
- The chrome starts at 104 pixels high. `set_chrome_height` changes its native size and the content spacer together.
- `OsBrowserApp._expandOverlay()` expands the chrome allocation to 430 pixels for suggestions, menus, find, downloads, TLS, and modals.
- Collapse is inferred from DOM `data-open` flags and click timing. Focus or event loss in either native WebView can leave the allocation expanded.

Impact: page content is clipped or displaced; an invisible/transparent chrome WebView intercepts page clicks; a single omnibox focus sequence can permanently block the upper page.

Implemented solution:

1. Keep the chrome WebView at one stable, measured header height. Never enlarge it over page content.
2. Render transient chrome UI in the single cached desktop `system_overlay` host, anchored through authoritative Wayfire IPC geometry.
3. Keep application behavior and rendering in web code; Rust owns only the native host boundary.
4. Replace fixed 104/430 values with measured layout negotiation. Test at the minimum window size, 100/125/150/200% scale, and narrow widths.

### P0 — Browser navigation policy is incomplete

The native tab WebViews now handle create/navigation policy for Ctrl-click, Ctrl+Shift-click, middle-click, Shift-click, `_blank`, and normal/private window dispositions. Popup sizing/opener policy, unsupported-response download routing, external schemes, and full interaction coverage remain incomplete.

Required solution:

- Centralize tab construction in a `BrowserController`; every tab must install the same policy handlers before loading content.
- Handle `NEW_WINDOW_ACTION` and the WebView `create` signal. Route foreground tab, background tab, normal window, popup window, or private window explicitly.
- Inspect `NavigationAction` mouse button and modifiers so Ctrl-click opens a background tab, Ctrl+Shift-click a foreground tab, Shift-click a new window, and middle-click a background tab.
- Handle response policy decisions for unsupported MIME types by starting a managed download.
- Enforce allowed schemes and delegate external schemes to the OS with confirmation where appropriate.

### P0 — `os-cfg` automation is not functional

`OsBrowserRpc` is a server-side placeholder:

- `listTabs()` always returns `[]`.
- `navigateTab()`, `closeTab()`, and `evaluateJs()` return success-like objects without contacting a browser.
- `evaluateJs()` always returns `result: null`.
- There is no RPC screenshot, click, typing, wait, query, network-idle, or download method.
- `OsBrowserBus.captureScreenshot()` sends `capture_screenshot`, but the Rust match has no such action.
- Native JavaScript evaluation discards both result and error.
- The bus is fire-and-forget, has no command ID, acknowledgement, timeout, cancellation, or reconnect/replay semantics.

This violates the requirement that the browser be fully automatable by AI agents.

Required solution:

```text
os-cfg/RPC caller
  -> authenticated user-session BrowserAutomationService
  -> registered browser-window controller
  -> native BrowserController command with requestId
  -> WebKit async operation
  -> structured result/error correlated by requestId
```

The controller registry must track windows, tabs, active state, lifecycle generation, URL/title/loading state, and capabilities. Commands must fail loudly for stale IDs or disconnected windows. `evaluateJs` must be permission-gated and return serialized values/errors. Human-like click/type actions must use DOM/input primitives with visibility, enabled-state, scroll-into-view, and postcondition waits rather than assigning `.value` and calling `.click()` only. Screenshots must use WebKit snapshot APIs for pages/elements and return an artifact path or bounded payload. All methods require deadlines and cancellation.

### P0 — Security and privacy boundaries are unsafe or misleading

- Every content tab enables file URL access and universal access from file URLs. These capabilities are not justified for ordinary web content and enlarge the impact of a local-file navigation.
- The omnibox “secure” badge is derived only from the URL prefix, not WebKit TLS state, certificate errors, mixed content, or the committed main-frame security origin.
- `get_tls_info` is sent by the UI but has no native handler.
- Private mode is inconsistently named across layers (`privateMode`, `incognito`) and launch propagation is not proven end-to-end.
- A new ephemeral network session is created per private tab. That prevents private tabs in one private window from sharing their in-memory cookies/session, unlike expected browser behavior.
- Normal profile data uses ambient defaults rather than an explicit AppMage browser profile/data contract.
- `clear_browsing_data` ignores the requested data types and time range and clears a broad fixed set from the default session.

Required solution: use explicit normal and per-private-window network sessions; disable local-file universal access; derive security UI from committed TLS and insecure-content signals; implement permission prompts and per-origin decisions; precisely honor data-type/time-range deletion; and add tests proving private data never persists or leaks to normal mode.

### P1 — Page context menu and everyday link actions are partial

A WebKit hit-test adapter now suppresses the native GTK menu and opens the shared cached menu with page, link, image, selection, and editable actions. Back/forward/reload, link tab/window/private-window routing, URI download requests, editing commands, Save Page As, and View Source are connected. Media controls, Copy Image pixels, search/translate, print, inspect, spelling, and password-field privacy rules remain missing, so this is not yet the full everyday set.

The context menu must be contextual, not one fixed “full set.” It should expose applicable actions only:

- Page: Back, Forward, Reload, Save Page As, Print, Cast/Share when supported, Translate when implemented, View Page Source, Inspect.
- Link: Open Link in New Tab, Open in New Window, Open in Incognito Window, Save Link As, Copy Link Address, inspect.
- Image: Open Image in New Tab, Save Image As, Copy Image, Copy Image Address, Search Image when implemented, inspect.
- Media: play/pause, mute, loop, controls, picture-in-picture where supported, save/copy media address, inspect.
- Selection: Copy, search selected text, translate when implemented, print selection where supported, inspect.
- Editable: Undo, Redo, Cut, Copy, Paste, Paste as Plain Text, Select All, spelling suggestions/languages, writing direction, inspect.

Actions must use WebKit hit-test data and editing commands. Password fields and private contexts must suppress unsafe copy/search automation.

### P1 — Downloads, uploads, permissions, dialogs, and notifications are unimplemented

The UI contains a downloads drawer, but native download lifecycle plumbing is absent. The tab WebViews do not handle file chooser, permission request, authentication, script dialogs, print, notification, fullscreen, color chooser, web-process termination, or unresponsive-process recovery signals. These are core responsibilities of a WebKit embedding browser.

Required solution: implement each signal through an explicit broker/service, with XDG portal or AppMage file-grant integration, origin-aware permissions, visible download state, safe filenames, collision handling, cancel/retry/open/show actions, and crash recovery UI.

### P0 — Media continues after the browser window closes

The user observed video/audio continuing after closing the browser. The source has a matching ownership defect. Browser windows created through the desktop component path install a generic close handler that calls `terminate_web_process()` only on the chrome WebView. The content WebViews are created later inside `attach_browser_engine()` and retained by `BrowserState`; they are not enumerated, stopped, muted, terminated, or removed during window close. The script-message callback also captures that state, so destruction must not rely on incidental GTK reference cleanup.

Impact: invisible playback can continue after the user believes the browser is closed, wasting CPU/GPU/network resources, producing unexplained audio, and violating privacy expectations for camera/microphone/media sessions.

Required solution:

1. Give `BrowserWindowController` an explicit idempotent `shutdown()` method.
2. On every close path, atomically mark the controller closing; reject new commands; stop loads; pause media; revoke capture/display permissions and file grants; disconnect callbacks; call `try_close()` where page unload semantics are intentionally supported; then terminate every content WebView that remains.
3. Remove all tabs from the GTK stack and browser/controller registries before destroying the window. Do not terminate only the chrome view.
4. Decide and document unload-confirmation policy. OS/session shutdown needs a bounded deadline and force-termination fallback.
5. Add an integration test that starts audible media, closes by titlebar, app menu, shortcut, and `os-cfg`, then proves no browser WebKit process is playing audio and no browser window/controller remains.

Implementation status (2026-08-21): the shared native close coordinator now
invalidates the desktop window registry synchronously, executes the bounded app
cleanup hook, and force-terminates the owned WebKit process. The browser adds an
idempotent pre-close drain of every content-tab WebView before that shared
chrome teardown. Close-and-immediate-reopen remains a required live regression
check alongside post-close process and audio reclamation.

### P0 — Video can play without a visible video frame

The user reports that background video does not render on `https://brimlight.appmage.online/`. The public page contains an HTML video hero, so this is a concrete compatibility fixture rather than a hypothetical feature. After the renderer correction, the page itself renders reliably and WebKit's DMA-BUF composition path is live-verified, but the hero remains visually absent and its page process can consume a full CPU core. The Dev VM has no VA-API codec decode profiles, and the current implementation still lacks page-specific media diagnostics, playback-state inspection, codec/capability reporting, and GStreamer pipeline capture.

Audio/background playback with a missing visual frame must be split into three testable classes:

- **Resource/codec:** inspect the actual media URLs, MIME types, codecs, range/CORS responses, and `HTMLMediaElement.error`; verify the corresponding GStreamer demuxers/decoders are shipped.
- **Policy/page:** record autoplay promise rejection, muted/inline attributes, visibility state, CSS stacking/opacity, and site-specific user-agent/feature detection. WebKitGTK allows inline media by default and exposes an explicit user-gesture policy, so assumptions must be read from the active settings rather than guessed.
- **Rendering/compositing:** compare software and accelerated rendering, inspect WebKit/GStreamer logs and pipeline graphs, and validate DMA-BUF formats/modifiers and explicit-sync behavior under Wayfire. If audio advances while decoded frames remain invisible only on the accelerated path, treat it as a GPU/compositor integration bug.

Required solution: add a `just`-driven browser media diagnostic that captures page console errors, `canPlayType()`/MediaCapabilities results, media element state, WebKit process responsiveness, `GST_DEBUG` output, pipeline graphs, GPU/render environment, and a screenshot. Run it against a small local H.264/AAC MP4, WebM/VP9, AV1, MSE fixture, and the BrimLight hero. Do not ship a permanent software-rendering workaround without establishing the failing layer.

### P1 — Data features are local mock state, not browser services

Bookmarks and session tabs are stored in the chrome WebView's `localStorage`. There is no durable browser-domain model, history database, bookmark folders/import/export, per-profile state, or transactional session recovery. Omnibox suggestions contain only the current query and simple bookmark matches. The downloads component is presentation-only. Closed tabs are memory-only.

Required solution: create a browser data service backed by SQLite with schema/versioning for visits, history, bookmarks, downloads, sessions, per-origin permissions, and site zoom. Keep private-window data memory-only. Expose narrow typed APIs to chrome and automation.

### P1 — Performance claims are unproven and some choices are counterproductive

- The app uses one WebKitWebView for chrome plus one live WebKitWebView per resident tab. Pressure-driven background discard now destroys eligible native page WebViews and recreates them on activation, but protection coverage and full session restoration remain incomplete.
- Every URL change and favicon notification constructs an external DuckDuckGo icon URL instead of using WebKit's favicon result. This adds network/privacy cost and duplicates notifications.
- Native events are injected by repeatedly compiling JavaScript strings. Values are escaped manually for single-quoted JavaScript; this is brittle and can break on line separators or other JavaScript-sensitive content.
- Native URI, title, loading, estimated-progress, and terminal load events update chrome; recovery after failures/process termination and performance telemetry remain incomplete.
- “Hardware acceleration always” is not a performance diagnosis. WebKitGTK accelerated rendering uses DMA-BUF in its supported accelerated path; forcing it cannot repair compositor/driver negotiation and can worsen behavior on unsupported systems.
- Smooth scrolling is disabled without a measured rationale.
- Session state writes and repeated full tab-strip renders occur during ordinary navigation and tab events.

Required solution: benchmark before changing flags; record cold start, first contentful paint, input latency, scroll frame pacing, CPU, PSS per tab, GPU path, network timing, and tab-switch latency. Verify DMA-BUF/renderer behavior on the Dev VM and real hardware. Add a bounded tab lifecycle policy, use actual favicons, batch structured IPC, debounce persistence, and update only changed tab DOM.

The bounded lifecycle must follow the proven browser pattern rather than imposing an arbitrary WebKit process cap:

1. Closing a tab immediately removes it from the native stack and controller registry, stops loading/media, revokes per-tab grants, and terminates its WebView. A qualification trace must prove process and PSS reclamation.
2. Every live tab records last activation, loading/media/PiP/WebRTC state, pinning, form-dirty state, estimated cost, and whether it is safe to discard.
3. Under measured memory pressure, discard one least-recently-used eligible background tab at a time. Active, audible, capturing, PiP, and user-protected tabs are ineligible; pinned tabs receive lower discard priority.
4. A discarded tab keeps its URL, title, history/session snapshot, scroll restoration data, and visible discarded state, but destroys the native page WebView. Selecting it reconstructs the WebView through the centralized tab factory and reloads/restores it.
5. WebKit `MemoryPressureSettings` may trigger cache/allocator cleanup before tab discard, but it is not a substitute for lifecycle management and must be tuned from PSS/latency qualification data.
6. The release gate on the 4 GiB `browser-work` VM is a repeatable open/background/activate/close workload with representative static, media, and application pages. It must stay responsive, avoid host or guest OOM intervention, protect active media/capture, and return near baseline after closing all browser windows.

The policy must be universal rather than a table keyed by installed RAM. Define `effective_limit` as the smaller of physical memory and the browser/session cgroup limit. Feed the controller `MemAvailable / effective_limit`, cgroup `memory.current`, `memory.events`, and memory PSI. Use a state machine with hysteresis: **normal**, **conserve**, **reclaim**, and **critical**. Initial calibration bands are roughly 25%, 20%, and 15% available respectively, but transitions also occur on sustained PSI stalls, cgroup high/max events, or a new navigation whose learned peak would consume the reserve. Reclaim one eligible tab, wait for process/PSS feedback, and repeat only if pressure remains; return to a less severe state only after crossing a higher recovery watermark. This scales across memory sizes, respects VM/container limits, and avoids oscillation.

Pressure observation itself must remain negligible. The production controller must not continuously run `os-cfg mem snapshot`, walk every `/proc/<pid>/smaps`, evaluate JavaScript in tabs, or maintain one sampler per WebView. Use one shared native/user-session monitor with these tiers:

- **Event path:** block on cgroup-v2 `memory.events`/`memory.pressure` and Linux PSI notifications through pollable descriptors. Ordinary steady state causes no wakeup storm.
- **Cheap aggregate path:** at a low adaptive cadence, read only `/proc/meminfo` fields needed for `MemAvailable` and cgroup `memory.current`/`memory.max`. Back off while normal; temporarily tighten cadence only during a state transition or active reclamation.
- **Tab metadata path:** update last-active, loading, audio, fullscreen, camera, microphone, display capture, PiP, download, pin, and dirty-state flags from existing GTK/WebKit/controller signals. Never poll DOM or page JavaScript for eligibility.
- **Cost path:** use coarse learned cost classes and before/after aggregate deltas for victim ranking. PSS/smaps collection is diagnostic telemetry sampled rarely or explicitly during qualification, not a prerequisite for each decision.
- **Feedback path:** after discarding one tab, wait for an aggregate availability/pressure response or a bounded timeout before considering another. Coalesce concurrent triggers and enforce hysteresis/cooldowns.

The monitor must have its own performance acceptance test: record CPU time, wakeups, reads, and allocation rate in normal, pressure, and reclaim states. Normal-state overhead must be statistically indistinguishable from the browser idle baseline; qualification telemetry must be clearly separated from the shipped control loop.

When the platform supplies zram, the browser consumes the shared memory-pressure API rather than reading zram sysfs directly. Zram becomes an intermediate compression tier: moderate pressure may retain cold eligible tabs while compression remains effective and PSI/swap-in churn stays low. It does not increase `effective_limit`, and `SwapFree` is never treated as equivalent to available RAM because zram's compressed backing allocation itself consumes physical memory. Rising `mem_used_total` against its resident budget, worsening compression/incompressible-page trend, sustained PSI, or repeated swap-in churn advances reclamation; healthy compression can delay discard. The browser still protects active/capture/call/transactional tabs and reclaims one eligible victim at a time with aggregate feedback.

Tab count is never an input limit. Rank eligible tabs by recency, measured/estimated cost, reload cost, and user importance. Active, audible, fullscreen, camera/microphone/display-capturing, PiP, WebRTC, downloading, or unsafe-form tabs are protected. Pinned tabs receive a penalty rather than absolute immunity. On systems with abundant memory, inactive tabs remain resident; on constrained systems, the same ratios and pressure evidence trigger earlier reclamation. Swap is an OOM safety net, not the primary tab policy, because paging active renderer working sets produces the progressive latency the policy is intended to prevent.

WebKitGTK does not expose a general public `freeze this WebView` lifecycle API. Hiding inactive views lets WebKit apply its own background throttling, and `MemoryPressureSettings` can request internal cleanup. AppMage's deterministic high-pressure operation is therefore **discard**: capture `WebKitWebView` session state and browser-owned metadata, remove and terminate the native WebView, retain a visible discarded tab model, then reconstruct through the central tab factory and restore/reload when activated.

### Fullscreen and WebRTC lifecycle requirements

The current browser does not connect WebKit's `enter-fullscreen` or `leave-fullscreen` signals, so HTML fullscreen can enlarge the page while leaving the fixed chrome WebView and 104-pixel spacer visible. Fullscreen needs one native `BrowserWindowController` state machine:

1. Accept HTML fullscreen only from the active tab and close transient browser surfaces.
2. Save the prior GTK/Wayland window state, hide the chrome WebView, set the spacer height to zero, and fullscreen the `ApplicationWindow` on the current output.
3. Show a short non-intercepting escape hint through the cached transient host, then remove it.
4. Restore chrome height and prior window state on WebKit `leave-fullscreen`, Escape, tab switch, navigation, process termination, or window close. Make enter/leave idempotent so duplicate signals cannot strand the UI.
5. Keep browser-level F11 fullscreen distinct from element/video fullscreen even though both reuse the same native presentation primitive.

WebRTC requires explicit embedder work and is not currently complete. The tab factory must enable media-stream support and route `permission-request`/`query-permission-state` through an asynchronous origin-aware permission broker. Camera, microphone, and display capture require separate allow-once/block decisions; persistent grants belong only to the normal profile, while private-window grants remain memory-only. Display capture must use the Wayland XDG Desktop Portal/PipeWire picker rather than exposing arbitrary compositor frames.

Monitor each WebView's camera, microphone, and display-capture state properties and publish them to the tab strip and persistent OS privacy indicators, with user-accessible mute/stop controls. Capturing/WebRTC tabs are protected from discard and aggressive throttling. Navigation, close, crash, logout, and permission revocation must set capture states to `NONE`, release PipeWire/device sessions, and verify that no capture client survives. Automation may inspect and stop capture but must never silently grant it. Qualification requires camera/microphone calls, screen sharing, device denial/hotplug, backgrounding, fullscreen, private mode, tab/window close, and constrained-memory behavior; ICE/STUN/TURN, DTLS-SRTP, and shipped GStreamer codec support must be tested separately from permission UI.

Adjacent lifecycle requirements discovered during this review are also release work, not optional follow-ups:

- **Reload safety:** do not discard pages with an in-flight non-idempotent navigation, unsaved form/editor state, active file upload, payment/checkout flow, or an unload confirmation unless state can be restored safely. Restoration must never silently repeat a POST or transaction.
- **Background execution:** inventory WebSocket/WebTransport, Web Workers/Shared Workers, service workers, Web Locks, IndexedDB transactions, BroadcastChannel, push/notifications, Web Audio, wake locks, and background fetch. Define which activities protect a tab, which can be stopped, and which belong to the shared profile/network process after a page WebView is gone.
- **Media and call focus:** distinguish merely audible tabs from active calls; integrate PipeWire audio focus, media keys, mute state, output/device changes, echo cancellation, and suspend/resume. A background call stays protected but does not make unrelated tabs immune.
- **Portal and privacy lifecycle:** screen-share selection is per request and must not become a persistent blanket grant. Locking the session, switching users, logout, sleep, or remote-session disconnect must obscure or stop capture according to policy and keep an OS-owned indicator visible whenever capture survives.
- **Fullscreen security:** include top-level requesting origin, nested-frame Permissions Policy, transient user activation, pointer-lock/keyboard-lock escape, multi-monitor selection, PiP interaction, notifications/prompts while fullscreen, and a guaranteed compositor-level escape path.
- **Multi-window fairness:** one user-session pressure arbiter ranks tabs across every normal/private browser window instead of allowing each window to consume its own independent reserve. Shell-critical WebViews have a protected budget but remain visible in total accounting.
- **Process topology:** account for shared renderer processes, cross-origin subframe processes, the network process, GPU/media resources, DMA-BUF surfaces, and service workers. A tab count or a one-tab/one-PID assumption is invalid; verify actual memory returned after each victim.
- **Failure recovery:** distinguish deliberate discard, internal memory-limit termination, crash, hang, GPU/media failure, and OS OOM. Each produces truthful UI and automation state, and only deliberate/eligible cases auto-restore.
- **Power and thermal pressure:** background timer/media policy must also respond to battery saver, suspend, and thermal throttling without conflating those signals with low memory or discarding active work unnecessarily.
- **User control and observability:** expose a lightweight tab-status view showing active/protected/discarded/reload-needed state and the reason, plus manual discard/reload controls. Detailed PSS collection remains opt-in diagnostics rather than the always-on control path.

### P1 — Window and profile semantics are inconsistent

The registry declares `launchPolicy: shared`, while browser menus promise new windows and private windows. Whether `launchApp` creates a distinct window is therefore ambiguous and must be tested/fixed. URLs, `privateMode`, and `incognito` are not normalized through one startup-intent schema. Private state is also partly inferred from URL query parameters.

Required solution: define one typed `BrowserLaunchIntent { disposition, url, openerWindowId?, private }`; make normal/new/private/popup window creation explicit; never infer privacy from a page URL; and test multiple simultaneous windows.

### P2 — Correctness, accessibility, and resilience gaps

- Tab IDs are random short strings without a window namespace or collision handling.
- IPC registration errors are ignored and early bus messages retry only once after 50 ms, then vanish.
- Keyboard forwarding synthesizes DOM events rather than invoking typed browser commands, producing duplicate/fragile shortcut paths.
- Zoom commands set fixed factors (1.1/0.9) rather than incrementing from the current zoom; repeated Zoom In does not necessarily increase.
- No accessibility review covers focus order, announcements, keyboard-only menus, high contrast, text scaling, reduced motion, or screen readers.
- No recovery model exists for chrome crash, page-process crash, hung process, native bridge disconnect, or session-server restart.
- Existing browser tests are predominantly source-text presence checks. One test calls the RPC endpoints “comprehensive” because method names occur in the file even though those methods are stubs. These tests prove wiring tokens exist, not browser behavior.

## Implemented versus missing feature matrix

Legend: **Implemented** means a real native completion path exists; **Partial** means UI or a subset exists; **Stub** means an API returns/sends without completing; **Missing** means no implementation was found.

| Capability | Status | Evidence / limitation |
|---|---|---|
| Native page embedding | Implemented | One `WebKitWebView` per tab in a GTK stack. |
| Basic new/switch/close tab | Partial | Native completion exists; accepted acknowledgements exist, but completion results and crash recovery remain. |
| URL/search parsing | Partial | Basic HTTP/domain/search/bang parsing; no robust URI/scheme policy or IDN display protection. |
| Back/forward/reload/stop | Implemented | Direct WebKit calls for known tab IDs, but errors are silent. |
| Titles/loading/nav state | Partial | Title/URI/loading/progress/media notifications use structured JSON; full authoritative state recovery remains. |
| Favicons | Implemented/compile-verified | Uses WebKit's real `WebView::favicon()` texture via a PNG data URL; third-party icon fetch removed 2026-08-25. Not yet re-verified live in a Dev VM. |
| Find in page | Partial | Native search exists; match count/result callbacks are absent. |
| Zoom | Partial | Sets fixed values; no current-level increments or per-site persistence. |
| Bookmarks | Partial | Flat chrome-local list; no folders, manager, import/export, or service storage. |
| History | Missing | No visit store or history UI. |
| Session restore | Partial | Chrome-local tab snapshot; no robust/native multi-window recovery. |
| Reopen closed tab | Partial | In-memory only. |
| Ctrl/middle/Shift-click link behavior | Partial | Policy maps modifiers to foreground/background tab or window; broader interaction coverage remains. |
| `target=_blank` / `window.open` | Partial | New-window policy routes to a tab; popup sizing/opener policy remains. |
| New normal window | Partial | Explicit `startup=new` launch works; full typed launch intent remains. |
| Incognito window | Partial | One ephemeral session is shared per private window; privacy integration tests remain. |
| Page/link/image/media/edit context menus | Partial | Native menu is suppressed globally; a hit-test-driven cached menu implements common page/link/image/edit actions, but media, print, inspect, spelling, image-pixel copy, and privacy-sensitive cases remain. |
| Downloads | Stub | Drawer UI exists; no native download lifecycle. |
| Upload/file chooser | Missing | No `run-file-chooser` handler. |
| Site permissions | Missing | No permission request/query handling. |
| Auth/client certificates | Missing | No authentication handling. |
| Password manager/wallet | Missing | No Secret Service integration. |
| TLS/certificate inspection | Stub/misleading | UI uses URL prefix; native TLS command absent. |
| Clear browsing data | Partial/compile-verified | Honors requested `types`/`timeRange` and now targets the real persistent normal session; a `"history"` type request is a documented no-op since no history store exists. Not yet re-verified live. |
| Notifications | Missing | No WebKit notification to OS notification bridge. |
| Print/PDF | Missing | No print handling. |
| Fullscreen/PiP | Partial/live-verified | F11 and native chrome/spacer restoration are live-verified; WebKit HTML enter/leave uses the same path but still needs an interactive fixture. PiP remains missing. |
| WebRTC/capture lifecycle | Partial foundation | Native camera/microphone/display state reaches the controller and close revokes capture; permission broker, PipeWire portal UI, indicators, and call qualification remain missing. |
| Media teardown on window close | Partial/verified | Root destruction stops, mutes, and terminates every tab; titlebar/Alt-F4 path verified, other close paths still need coverage. |
| HTML video compatibility | Partially recovered | BrimLight page content renders through verified accelerated DMA-BUF composition, but its hero video is absent and CPU-heavy in `browser-work`; the virtual GPU exposes no hardware decode profiles, and codec/page diagnostics remain required. |
| Application menu layering | Implemented/verified | Uses the single cached `system_overlay` host through the typed transient API; no Rust/GTK popover; bounded scrolling and a wider non-wrapping application-menu profile are live-verified. |
| Browser transient layering | Implemented/static-tested | Omnibox suggestions, find, downloads, TLS summary, and clear-data confirmation use one cached `browser_panel`; dedicated-VM interaction/placement validation remains. |
| DevTools | Partial | Developer extras enabled; no reliable user-facing inspector flow. |
| Content blocking | Missing | No filter store/ruleset lifecycle. |
| Extensions | Missing | No extension runtime. |
| Accessibility | Missing/unverified | No browser-specific audit or automated coverage. |
| `os-cfg` open URL | Partial | URL now survives RPC schema and launch routing; tab completion/state is not tracked. |
| `os-cfg` list/navigate/close/evaluate | Stub | Server methods do not communicate with browser. |
| `os-cfg` click/type/screenshot/waits | Missing/stub | JS helpers are chrome-local; screenshot native action is absent; no RPC contract. |

## Target architecture

The hybrid model can remain, but ownership must be explicit:

```text
BrowserWindowController (native, one per GTK window)
├── stable-height chrome host
├── native popup/menu broker
├── TabController registry
│   └── WebKitWebView + policy/signals + lifecycle state
├── shared normal or per-private-window NetworkSession
└── correlated IPC endpoint
       ↕
BrowserSessionService (user-session-server)
├── window/tab registry and automation authorization
├── history/bookmark/download/session database
├── permissions and wallet/file/notification brokers
└── os-cfg request/response + event stream
```

The native controller is authoritative for WebKit state. The web chrome is a view of that state, never the sole database and never the authority that claims an operation succeeded. All cross-boundary commands carry `requestId`, `windowId`, `tabId`, deadline, and a versioned schema. All replies are `{ ok, result }` or `{ ok: false, error: { code, message, details } }`.

## Delivery sequence and exit criteria

### Phase 0 — Make the prototype honest and observable

- Keep this feature matrix current; remove completed labels from unverified features.
- Add structured native logs and capability reporting.
- Build deterministic bridge unit tests for command acknowledgement, timeout, stale IDs, and escaping.
- Establish performance baselines before tuning.

Exit: documentation and runtime capabilities agree; no stub reports success.

### Phase 1 — Fix release-blocking surface and policy architecture

- Replace chrome-height overlay expansion.
- Add centralized tab construction and navigation/create/context-menu policies.
- Implement normal/private window semantics and profile sessions.
- Remove unsafe file access defaults and replace fake TLS state.

Exit: no clipped or input-blocked page at supported sizes/scales; all link dispositions and popup flows pass integration tests; private/normal isolation tests pass.

### Phase 2 — Complete everyday browser responsibilities

- Context menus, downloads/uploads, permissions, auth/dialogs, fullscreen, print, notifications, crash pages.
- Durable history/bookmarks/download/session/permission stores.
- Correct zoom, find results, restore, and recently closed behavior.

Exit: the P0/P1 interaction checklist passes on representative sites and local fixtures without silent failures.

### Phase 3 — Make automation first-class

- Register browser controllers with the session service.
- Implement typed `os-cfg browser ...` commands plus generic RPC methods.
- Add query/click/type/key/scroll/wait/evaluate/snapshot/download/file-upload primitives with correlated results.
- Add stable selectors/accessibility-tree or semantic targeting support for agents.
- Audit authorization, origin isolation, secrets, file grants, and private-mode visibility.

Exit: an `os-cfg` end-to-end suite can launch a browser, navigate, locate and operate page elements, handle a new tab, download a file, capture evidence, and close all created state, with deterministic errors.

### Phase 4 — Performance, accessibility, and production qualification

- Profile and resolve CPU/GPU/network/startup costs using measured evidence.
- Add tab suspension/discard policy and memory-pressure handling.
- Complete accessibility, internationalization, RTL, scaling, keyboard-only, and reduced-motion audits.
- Test real hardware and Dev VM across GPU paths, network loss, process crashes, session restart, and long idle.

Exit: agreed performance budgets and accessibility checks pass; no P0/P1 defects remain; release qualification is repeatable.

## Required runtime test matrix

Automate local fixture pages so results do not depend on third-party sites:

| Area | Required cases |
|---|---|
| Geometry | 640×450, 800×600, 1200×800, maximized; 100/125/150/200% scale; every chrome popup; repeated focus/open/close loops. |
| Link policy | left, Ctrl-left, Ctrl-Shift-left, Shift-left, middle click, `target=_blank`, `window.open`, popup sizing, external scheme. |
| Context menu | page, link, image-link, image, selected text, input, textarea, password, video/audio, downloadable resource. |
| Profiles | normal sharing, private-window sharing, private-window separation, normal/private isolation, restart persistence, clear-data scopes. |
| Downloads/files | known/unknown length, cancellation, retry, duplicate name, unsafe name, executable, upload, portal denial. |
| Permissions | allow/deny/remember/reset for camera, mic, location, notification, display; private mode; origin change. |
| Automation | stale IDs, disconnect/reconnect, timeout, navigation races, iframes, shadow DOM policy, hidden/disabled elements, downloads, screenshots. |
| Resilience | web-process crash/hang, chrome reload, server restart, offline/TLS error, out-of-memory pressure, 20+ tabs, close during active media/capture/download. |
| Media | Local MP4/WebM/AV1/MSE fixtures and BrimLight hero; autoplay policy; inline/fullscreen; hidden/background tab; close teardown; software/accelerated comparison; GStreamer logs. |
| Performance | cold/warm launch, navigation milestones, scroll/input latency, video frame pacing, PSS/CPU/GPU per 1/5/20 tabs, background idling. |

## Upstream API basis

The remediation plan follows the WebKitGTK client API rather than recreating browser behavior in page JavaScript:

- `WebKitWebView` exposes `create`, `decide-policy`, `context-menu`, permission, file chooser, print, fullscreen, notification, authentication, crash/termination, snapshot, inspector, and responsiveness APIs.
- GTK4/WebKitGTK 6 uses `WebKitNetworkSession`, including explicit ephemeral sessions for private browsing.
- Accelerated WebKitGTK rendering uses DMA-BUF between the web and UI processes when the accelerated path is available; compositor/driver negotiation must be measured rather than assumed.

Primary references:

- [WebKitGTK WebView API](https://webkitgtk.org/reference/webkit2gtk/stable/class.WebView.html)
- [Migrating applications to WebKitGTK 6.0](https://webkitgtk.org/reference/webkit2gtk/2.39.91/migrating-to-webkitgtk-6.0.html)
- [WebKitGTK graphics architecture](https://docs.webkit.org/Ports/WebKitGTK%20and%20WPE%20WebKit/Graphics.html)
- [WebKitGTK multimedia architecture and diagnostics](https://docs.webkit.org/Ports/WebKitGTK%20and%20WPE%20WebKit/Multimedia.html)
- [WebKitGTK media playback settings](https://webkitgtk.org/reference/webkit2gtk/unstable/class.Settings.html)
