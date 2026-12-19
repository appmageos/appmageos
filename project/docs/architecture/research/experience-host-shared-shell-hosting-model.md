---
title: Experience Host — Shared Shell Hosting Model Reconsideration
description: Repository-grounded evaluation of hosting the Experience Runtime inside the existing AppMage Shell desktop process (alongside the avatar's system_overlay WebView) versus the standalone appmage-experience-host process built in Phase 0, driven by real Phase 0 RSS/CPU measurements on a test laptop.
guide: architecture
version: 2.0.0
last_updated: 2026-09-15
maturity: preview
---

# Experience Host — Shared Shell Hosting Model Reconsideration

**Status: DECIDED and implemented (2026-09-15).** Model B (shared shell process) was adopted as the production/default hosting architecture and implemented in Phase 0B. See `project/docs/architecture/research/experience-host-shared-shell-hosting-model-benchmark-results.md` for the live measurements that confirmed it, and `environment-host-asset-engine.md` §12 for the amended spec recording this as the frozen decision. The analysis below is retained as the record of how the decision was reached.

This is a follow-up to `project/docs/architecture/specs/environment-host-asset-engine.md` (the frozen v1 spec) and `project/docs/architecture/research/appmage-experience-runtime-research.md` (the original survey). Phase 0 of the spec was implemented as `subsystems/web-runtime/experience-host/` (a standalone native binary, "Model A" below) and measured live on real hardware (a test laptop). Those measurements are what triggered this reconsideration — every claim below is either a direct Phase 0 measurement or a direct repository citation, not estimation.

---

## 1. Exact current avatar/overlay architecture

**Process/entrypoint**: `subsystems/web-runtime/shell/src/main.rs` → `ShellMode::Desktop` → `desktop.rs::run()`. One long-lived process (`appmage-desktop-shell.service`), the same process hosting the desktop background, panel, launcher, and every ordinary app window via `window_map: HashMap<String, (ApplicationWindow, WebView)>`.

**`system_overlay`'s window**: created through `desktop.rs`'s generic `create_window` handler — the same handler used for panel/launcher/every app window — taking the `is_layer_shell` branch: `gtk4_layer_shell::Layer::Overlay`, anchored to all four edges (full-screen), `KeyboardMode` toggled between `Exclusive` (when launcher/context_menu/system_overlay's own menus are open) and `None` otherwise (`desktop.rs:694-706, 743-758`).

**What's actually in that WebView**: `system_overlay` is **one WebView hosting many DOM-level panels**, not an avatar-exclusive surface. Its page (`/desktop?overlay=system_overlay`) mounts the avatar's Three.js canvas *alongside* the launcher, quick panel, calendar, context menu, and tasks overlay, all as DOM elements switched by client-side routing — confirmed by the `OsSystemOverlay` log line "Pre-created and mounted all overlay components, including tasks overlay." The avatar does not have a dedicated WebView today; it's one tenant of a shared one.

**Layer-shell config**: `Layer::Overlay`, anchored top/bottom/left/right (full-screen), keyboard mode as above.

**Transparency**: solved **once, globally**, not per-window — `desktop.rs:28-29` installs a single `gtk4::CssProvider` at process startup: `window { background: transparent; background-color: rgba(0,0,0,0); }`, applied display-wide to every window in the process. `bridge.rs::set_initial_background(&webview, is_layer_shell || is_browser)` additionally sets each WebView's own alpha-0 background color (`desktop.rs:559`). (This is the identical fix independently rediscovered while building the standalone `experience-host` — confirms it was correct, and means any *new* window created through `desktop.rs`'s existing path inherits transparency for free.)

**Input-region handling**: `inputRegion`/`inputRegions` (`desktop.rs:814-862`) and the `visible`-toggle input-region clearing (`desktop.rs:759-813`) are **hardcoded to the literal string `id == "system_overlay"`** — 8 distinct gating call sites. `system_overlay` itself is **never hidden and never destroyed** (comment at `desktop.rs:455-458`: hiding breaks Wayland pointer-enter delivery on next show) — it stays permanently mapped with an empty input region (full click-through) when nothing interactive is open.

**Avatar's own rendering lifecycle** (client-side, inside that WebView's page, unaffected by anything in this document): `AvatarLifecycleController`/`AvatarFrameScheduler` fully dispose the Three.js engine/VRM/canvas on disable, and idle-tier the render loop to zero rAF calls when static — the same frame-scheduling pattern independently built for the Experience Runtime in Phase 0.

---

## 2. Exact WebKit process/context sharing behavior (webkit6 0.3.0 / WebKitGTK 6.0)

Confirmed against the cached crate source (`~/.cargo/registry/.../webkit6-0.3.0/src/auto/`) and this repo's actual usage (zero `.web_context(...)` or `.related_view(...)` call sites anywhere in `desktop.rs`/`overlay.rs`/`supervisor.rs`/`bridge.rs`).

- **WebContext**: every `WebView` built without an explicit `.web_context(...)` gets WebKitGTK's single process-wide **default** `WebContext` (`WebContext::default()` in `web_context.rs:257-263`, backed by `webkit_web_context_get_default()`). This repo already relies on that: `desktop.rs:1011`'s `set_cache_model` handler mutates `WebContext::default()` directly, assuming it's the one shared instance.
- **NetworkSession/NetworkProcess**: `WebContext` no longer exposes network-process controls directly in WebKitGTK 6.0 — that's `NetworkSession`, a separate builder property on `WebView` (`.network_session(...)`, `web_view.rs:135-140`). Unused anywhere in this repo → every WebView shares the default `NetworkSession`, and therefore the same **WebKitNetworkProcess**.
- **WebProcess**: **this is the key finding.** WebKitGTK 6.0 removed the old `webkit_web_context_set_process_model` API entirely (confirmed: zero `ProcessModel`/`process_model` hits anywhere in the crate). The only remaining process-affinity knob is `.related_view(&impl IsA<WebView>)` (`web_view.rs:148-154`) — used to make a *new* WebView share an *existing* related view's WebProcess (the popup-window use case). **Unused everywhere in this repo.** A WebView built without it gets **its own independent WebProcess** by default.
- **Net effect**: every WebView in the Shell's desktop process today — the avatar's `system_overlay`, the panel, the launcher, every app window — already shares one WebContext/NetworkSession/NetworkProcess but each already runs in **its own separate WebProcess**. A new Experience WebView built the same way (no `related_view`) would automatically get the same treatment: shared NetworkProcess, dedicated WebProcess.
- **Crash detection**: `WebView::connect_web_process_terminated` (`web_view.rs:2341-2370`, fires with a `WebProcessTerminationReason` — crash, exceeded-memory, or terminated-by-API) exists and is **currently unused anywhere in this codebase**. `is_web_process_responsive()`/`connect_is_web_process_responsive_notify` also exist for hang detection, also unused.
- **Scoped termination**: `terminate_web_process()` (`web_view.rs:1507-1512`, already used by `supervisor.rs::terminate_webview()` for intentional teardown) is confirmed FFI-scoped to only the calling WebView's own process — terminating one WebView's WebProcess does not touch a sibling WebView's process, even though they share the WebContext/NetworkSession.
- **Widget composition**: `gtk4::Overlay` (`set_child` for a base layer + `add_overlay` for stacked layers, independently addable/removable) is already the pattern this codebase uses repeatedly (`desktop.rs:169-173` for the desktop background+loader, `~617-676` for every panel/app window's loader spinner, `browser.rs`, `loader.rs`, `login.rs`). Two independent WebViews (each with its own `UserContentManager`, so JS in one cannot reach `window.webkit.messageHandlers` in the other) can be siblings in one `Overlay`/window — plain GTK4 widget composition, nothing WebKit-specific blocks it. Note: `system_overlay` itself currently takes the *simple* `is_layer_shell` branch (`win.set_child(Some(&webview))`, a single direct child, `desktop.rs:675-676`) — it is NOT already wrapped in an `Overlay` container, so stacking a second WebView directly inside it would need that retrofit; see §6 for why the recommendation avoids this entirely.

---

## 3. Native safety requirements

Audited in full: `bridge.rs`, `desktop.rs`, `supervisor.rs`, `overlay.rs`, `file_access.rs` (and `browser.rs`'s handler patterns).

**What's already safe**: every handler parses via `serde_json::from_str::<Value>` guarded by `let Ok(...) else { return; }`, then reads fields through `Value` indexing (returns `Null` for missing/wrong-type keys, never panics) chained with `.as_str()`/`.as_bool()`/`.unwrap_or(default)`. **Zero panics found** anywhere from malformed shape, wrong field types, or missing fields, across all five files. This pattern is safe by construction (idiomatic `serde_json::Value` handling), not because it was designed for a hostile caller.

**The real, currently-unaddressed gap**: no file anywhere bounds the size or nesting depth of an incoming message *before* parsing. Deeply-nested JSON is a known way to blow the native call stack inside `serde_json`'s recursive-descent parser — an **OS-level stack-overflow SIGSEGV**, which bypasses Rust's panic machinery entirely (not caught by `catch_unwind`, unaffected by `panic="abort"` vs `"unwind"`). This is real and currently latent, not theoretical, and it matters far more once a bridge is reachable from agent-generated/less-trusted content than it did when every caller was trusted first-party JS.

**Closest existing prior art**: `file_access.rs` is the one file already built with some hostile-caller awareness — a typed `BridgeRequest` struct (fails soft on deserialize mismatch, not raw `Value` free-form access), `MAX_LIST_ENTRIES`/`MAX_CONTROL_READ` bounding *outbound* data size, and real path-traversal/symlink-escape defense in `authorize()`. `browser.rs`'s `"browser"` handler is the most defensive *dispatch* pattern (explicit action allow-list + acknowledgment protocol for unknown actions, rather than silent no-op).

**Requirements for a new Experience bridge, concretely**:
1. Hard byte-length cap on the raw message string *before* `serde_json::from_str` is ever called.
2. A depth-limited parse (or parse on a bounded-stack thread) so adversarial nesting becomes a recoverable error, not a SIGSEGV.
3. Keep the existing `.as_str()`/`.unwrap_or()` fail-soft idiom for field extraction — it's genuinely sound — but use a typed request struct (mirroring `file_access.rs::BridgeRequest`) rather than raw `Value` indexing, and an explicit action allow-list (mirroring `browser.rs`) rather than desktop.rs's silent-no-op-on-unknown pattern.
4. No direct filesystem/process/RPC access from the Experience bridge at all — only specific `runtime.*`/`surface.*` operations, each independently typed.
5. Wire `connect_web_process_terminated` on the Experience WebView specifically (currently unused anywhere in this codebase) to detect a crash and rebuild just that WebView.
6. No `unwrap()`/`expect()` on any Experience-controlled data, full stop — this repo's existing idiom already achieves this for shape/type confusion; the new work is exclusively the size/depth bounding in points 1-2.

**The structural risk this doesn't remove**: because the Experience bridge's native handler code would run inside the *same OS process* as the avatar/desktop (`panic = "abort"` in `Cargo.toml`), a bug in the *native bridge code itself* — not the sandboxed WebProcess, the Rust code parsing/dispatching messages — still has the power to abort the whole desktop shell if any of the above four requirements is imperfectly implemented. This is the one dimension where Model B (below) is categorically less safe than Model A (standalone process) by construction, no matter how well-hardened the bridge is — a fully separate OS process is a *stronger* boundary than a well-audited shared one. This must be weighed explicitly, not engineered away.

---

## 4. Product use cases checked against the architecture

All five checked against the recommended model (§6):

- **Desktop guidance** ("show me where Wi-Fi settings are"): full-screen transparent overlay + `inputRegions` limited to the highlighted control's rect, everything else passthrough — identical mechanism already proven for the avatar.
- **Desktop effects** (thundercloud, particles, flying character, labels, highlights at arbitrary positions, non-blocking): same transparent full-screen overlay, multiple independently-positioned objects in one Babylon scene (already demonstrated in Phase 0's overlay-mode test content) — no per-object native surface needed.
- **Avatar + Experience simultaneously**: since Experience is a *separate* WebView/window sharing the same process (not injected into the avatar's page), z-order is plain layer-shell stacking between two independent surfaces — the avatar's own rendering, JS, and DOM are structurally untouched. "Avatar participates visually in Experience-driven presentations" (explicitly out of scope for this work) would be future work once/if the avatar migrates into a Babylon entity per the original research report — not blocked or helped either way by this hosting decision.
- **Bounded interactive answer** (solar system in one screen region, rest of desktop normal): the Experience WebView's own page renders Babylon into a canvas occupying part of the screen, with the native input region matching that sub-rect — same `inputRegion` mechanism, just non-full-screen.
- **Fullscreen game**: for a *layer-shell-hosted* Experience, "fullscreen" is an input-mode change (`exclusive`, full-area) since the surface is already full-screen-anchored. For a session wanting a genuine separate top-level window (not layer-shell), that crosses the layer-shell/toplevel boundary — see the explicit limitation below.

**What genuinely still can't be done, regardless of model**: switching between layer-shell (`overlay`) and a normal top-level window (`bounded`/`window`/`presentation`/`fullscreen`) on the *same native window* remains impossible without replacing the window — gtk4-layer-shell has no supported "un-initialize." This was already true for the standalone host and is unchanged by this reconsideration. A session needing to cross that boundary live needs either two windows with state handed off (Runtime Bridge/state-preservation work, already deferred to Phase 2/3) or a product decision to keep a given session within one family of modes.

---

## 5. Memory architecture — what's shared, what's duplicated

Phase 0's real measurements (test laptop, all confirmed live, not estimated):

| Test | Host RSS | NetworkProcess RSS | WebProcess RSS | Total |
|---|---|---|---|---|
| blank standalone WebKit host | 168MB | 67MB | 212MB | 446MB |
| tree-shaken Babylon, static scene | 235MB | 67MB | 333MB | 636MB |

**Answering the specific questions, qualitatively (no final number is asserted — see the benchmark plan below for how to get one):**

- **Would we avoid another native GTK host process?** Yes, definitionally — Model B (§6) adds a `window_map` entry to the *already-running* desktop process; no second `appmage-experience-host`-style binary spins up. The "Host RSS" line above (168-235MB) is largely the cost of a *second full GTK+WebKit application* initializing from scratch — that component is what Model B eliminates.
- **Would we avoid another NetworkProcess?** Yes, by default — confirmed in §2, every WebView in the process shares one NetworkProcess unless a distinct `NetworkSession` is deliberately requested. The 67MB NetworkProcess line is not duplicated.
- **Would an Experience WebView still create its own WebProcess?** Yes, unavoidably — confirmed in §2, this is the default with no `related_view` used, and it's also *required* for the process-level isolation this whole redesign is trying to preserve. The WebProcess RSS lines (212MB blank / 333MB with Babylon) are the one component that is NOT shareable by design, because sharing it would mean sharing the actual renderer/JS engine with the avatar — exactly what must not happen.
- **Could it share WebKit cache/process pools/context?** WebContext/cache/NetworkSession, yes (already shared by default, §2). "Process pools" as a distinct lever don't exist in WebKitGTK 6.0 (the old `ProcessModel` API is gone) — there is nothing to share or not share there beyond what NetworkSession already covers.
- **What memory would still necessarily be duplicated?** Only the WebProcess itself — the actual isolated renderer doing Babylon's work. Everything else (the native host process and its GTK/Wayland/layer-shell machinery, the NetworkProcess) is infrastructure the Shell is already paying for.
- **What's the honest projection, and why it's not asserted as a number here**: qualitatively, Model B's Experience-attributable incremental cost should be close to the WebProcess line alone (212-333MB) plus a *small* marginal increase to the already-running host process (adding one more window/WebView object, not initializing a second application), plus little-to-no NetworkProcess increase (shared). That would put a plausible per-session saving in the 250-300MB range versus Model A's 446-636MB totals — but this is exactly the kind of estimate the user explicitly asked not to be asserted without measurement, and the "small marginal increase" to the host process is the one term in that equation with no real data behind it yet.

### Proposed controlled benchmark (not yet run)

Same methodology already proven in Phase 0 (`ps`-based RSS sampling, `/proc/[pid]/stat` CPU-tick sampling over a fixed window, before/after WebKit-process-pid diffing) applied to a *modified* `desktop.rs` that can create/destroy a second `window_map` entry on demand:

1. **Existing shell/avatar baseline** — measure `desktop.rs`'s process RSS with the avatar/system_overlay in its normal idle state, before any Experience code exists. This is the true zero-point Model B must return to after teardown.
2. **Create blank Experience WebView** — add a new `window_map` entry loading an empty page (mirroring Phase 0's `baseline-empty.html`), measure the *delta* in host process RSS plus whether NetworkProcess RSS grows at all, plus the new WebProcess's own RSS.
3. **Raw WebGL Experience** — same page swapped for `baseline-webgl.html`, same measurement.
4. **Tree-shaken Babylon, static scene** — the exact optimized bundle and STATIC scheduler from Phase 0, same measurement.
5. **Animate the scene** — switch to ANIMATED scheduler mode, confirm the CPU behavior matches Phase 0's finding (0% static → ~42% combined animated) and check whether RSS moves materially.
6. **Destroy the Experience WebView** — remove the `window_map` entry, `terminate_web_process()`, drop the Rust objects, confirm via `connect_web_process_terminated` (or plain process-list diffing) that the dedicated WebProcess actually exits.
7. **Confirm memory returns near baseline** — re-measure the host process RSS and compare to step 1's baseline; the delta here is the true "does Model B actually give up its memory when idle" answer, which is the entire point of this reconsideration.

Every step records host/NetworkProcess/WebProcess RSS and CPU separately, exactly as the Phase 0 table above does, so the two hosting models are compared on identical methodology.

---

## 6. Zero-resident requirement — can Model B satisfy it?

**Yes, architecturally, contingent on correct teardown discipline** — the same discipline already proven in this exact codebase. Creating/destroying a `window_map` entry on demand (add/remove from the `HashMap`, `terminate_web_process()`, drop the `ApplicationWindow`/`WebView`) is the identical pattern desktop.rs already uses for every ordinary app window coming and going via `create_window`/`destroy_window` actions today — this is not new plumbing, it's the existing pattern applied to a new id.

When no Experience is active under Model B: no Experience WebView, no Babylon runtime, no Experience JS, no Experience WebGL/audio context, no Experience assets in memory, no Experience render scheduler, no Experience background worker — all of that lives inside the dedicated WebProcess, which fully exits on teardown (confirmed independently terminable, §2). The only thing left running is the desktop process itself, its existing NetworkProcess, and the avatar/system_overlay's own already-running WebView — all infrastructure AppMageOS was already paying for before Experience existed, satisfying the requirement as stated.

**One caveat, not a blocker**: because NetworkProcess is shared (§2/§5), any cache/cookie/TLS-session state an Experience triggered (e.g. downloading an asset — though per the frozen spec, real asset downloads route through the OS Download Manager, not raw WebView networking) could leave a small residual in the shared NetworkProcess after teardown. This is indistinguishable from cache state any other app in the shell might have left and is not "Experience-specific" memory in any meaningful sense — worth noting, not worth engineering around for v1.

---

## 7. Standalone `appmage-experience-host` — recommended disposition

**Keep it. Do not delete.** Recommend treating it as a first-class second deployment mode, not a deprecated prototype:

- **Proven isolated fallback**: for fullscreen/game sessions specifically, where a crashing or runaway agent-generated experience taking down the *entire desktop* (if hosted in the shared process, per §3's structural risk) is the worst realistic outcome — exactly the scenario the original Phase 0 spec was built to prevent. A fullscreen session already dominates the screen, so Model A's extra host-process overhead is proportionally less costly there, and the isolation benefit is proportionally more valuable.
- **Dev/test harness**: it already has the exact `--surface-mode`/`--input-mode`/`--auto-close-after-ms` CLI surface used to validate every acceptance case in Phase 0; keep using it to validate new Runtime Bridge/SDK work in isolation from the live desktop shell, without risking a bug there ever touching `desktop.rs`.
- **Benchmark reference**: the numbers in §5's table are only meaningful because they exist; Model B's own numbers (once measured per the plan above) should be compared against this reference every time, not re-derived from scratch.

This converges the model recommendation below toward a hybrid rather than a strict either/or.

---

## 8. Model comparison and recommendation

| | **A: standalone `appmage-experience-host`** (built, Phase 0) | **B: shared shell process, new `window_map` entry** | **C: drawn inside avatar's existing WebView/page** | **D: hybrid — B by default, A for fullscreen/high-risk** |
|---|---|---|---|---|
| Incremental memory | Highest — full second process (446-636MB measured) | Likely substantially lower (WebProcess-only, ~212-333MB projected; unmeasured, see §5 benchmark) | Lowest possible (zero new process) | Low for common cases, pays A's cost only when isolation is actually warranted |
| Crash isolation | Maximal — separate OS process, cannot touch desktop shell at all | Good but not maximal — separate WebProcess, but native bridge bug can still abort the *whole* shared process (§3) | **None** — same WebProcess/JS global as avatar and every other system_overlay panel | Matches isolation level to risk |
| Script isolation | Maximal | Good — separate WebView/WebProcess/UserContentManager, avatar's JS globals unreachable (§2) | **None** — same JS global scope, same `window.webkit.messageHandlers` as avatar | Good in both sub-modes |
| Native risk (to existing shell) | None — fully separate binary, zero chance of destabilizing `desktop.rs` | Real, nonzero — new code lands directly in `desktop.rs`'s process; mitigated but not eliminated by §3's hardening | Confirmed disqualified — user's own stated non-negotiable ("do NOT inject arbitrary Experience/project JavaScript into the avatar page"), and this audit confirms why: no isolation boundary exists within one page | Moderate — two code paths, but each individually reuses already-proven work |
| Surface flexibility | Full range, already proven (overlay/bounded/window/presentation/fullscreen all demonstrated in Phase 0) | Full range, inherits `system_overlay`'s already-solved transparency/input-region infrastructure directly | Constrained to whatever the existing shared page already supports | Best — no mode is disqualified |
| Avatar coexistence | Works, but as two genuinely separate processes/windows — less integrated | Best — same process, same compositor stacking context, most natural path toward future "avatar participates in Experience" goal | Trivial (same page) but at the cost of zero isolation | Good for the B path, acceptable-but-separate for the A path (fullscreen games don't need tight avatar coexistence anyway) |
| Zero-idle behavior | Proven live on a test laptop | Achievable via the exact same `window_map` create/destroy pattern already proven for ordinary app windows — contingent on correct teardown, not yet measured for this specific case | Fine for DOM/canvas removal; shared-page long-lived JS heap/GC behavior is a different, real risk | Both paths independently satisfy this already |
| Implementation complexity | **Done** (Phase 0 complete) | Moderate new work: generalize 8 `id == "system_overlay"` gates, new dynamic `window_map` entry type, hardened Experience bridge (§3), wire `connect_web_process_terminated`, decide WebContext-sharing policy | Lowest to build, but disqualified on isolation grounds regardless of cost | Highest overall, but incremental — A already exists, B is the only genuinely new work |

**Recommendation: Model D** — adopt Model B as the default hosting path for bounded/overlay/window/presentation Experience sessions once §3's hardening work and §5's benchmark confirm the projected memory savings are real, while explicitly retaining Model A (already built, already proven) as the mode for fullscreen/game sessions and as the permanent dev/test harness per §7. This is not a compromise for its own sake — it matches isolation cost to where it's actually needed (a fullscreen game already pays for a full-screen surface either way, so Model A's extra overhead there is proportionally cheap and buys real safety margin for the riskiest content), while getting the memory win for the common "quick interactive answer" case Model B was investigated for in the first place.

**Model C is confirmed disqualified**, not merely undesirable — this audit found no mechanism by which Experience JS could be isolated from the avatar's JS if hosted in the same page/WebView; the user's own stated constraint was correct going in, and there's no repository-level nuance that changes that conclusion.

---

## 9. Concrete files/classes that would need modification (Model B)

Scoped to what §6/§8 actually requires — no SDK/Runtime-Bridge/Asset-Engine work is included here, only the native hosting change itself:

- **`subsystems/web-runtime/shell/src/desktop.rs`**: generalize the 8 `id == "system_overlay"` gating call sites (lines 458, 466, 504, 694, 743, 759, 804, 815, 846 per §1) into a shared helper (e.g. `fn is_transparent_overlay_surface(id: &str) -> bool`) covering both `system_overlay` and a new Experience overlay id; extend the `create_window`/`configure_window`/`destroy_window` action handlers to accept the new id following the exact existing pattern (no new creation logic needed, per §2's confirmation that this is plain widget/window composition).
- **New file, e.g. `subsystems/web-runtime/shell/src/experience_bridge.rs`**: the hardened Experience-specific message-message handler per §3 — typed request struct (not raw `Value`), explicit action allow-list, byte-length + depth bounding before parse, no filesystem/process/RPC access, `connect_web_process_terminated` wiring for crash detection/recreation.
- **`subsystems/web-runtime/shell/src/supervisor.rs`**: the existing `install_webview_close_teardown`/`terminate_webview` pattern is directly reusable for the Experience WebView's teardown (§2 confirms `terminate_web_process()` is correctly scoped) — likely no changes needed here, just a new call site.
- **`subsystems/web-runtime/shell/src/bridge.rs`**: `configure_app_webview`/`set_initial_background` are directly reusable for the Experience WebView's WebKit settings (WebGL enabled, transparent background) — likely no changes needed, just a new call site with the Experience-specific `UserContentManager` instead of the shared desktop one.
- **`subsystems/web-runtime/experience-host/`**: unchanged — retained per §7, not modified by this work.
- Out of scope for this pass (per §9's own "do not implement yet" and per the original spec's phasing): the AppMage Experience SDK, Runtime Bridge JS-side protocol, Asset Engine, and Automation Actions integration are all unaffected by which hosting model is chosen — they sit above this layer and were already designed to be engine/host-agnostic (§6.1 of the original research report's layered contract).

---

## 10. What in the existing implementation makes this direction unsafe or unexpectedly difficult

Named plainly, not buried:

1. **The structural safety ceiling (§3)**: no matter how well the new Experience bridge is hardened, Model B cannot reach Model A's isolation level, because `panic = "abort"` means any native-code bug in the shared process — not just a WebProcess crash, an actual bug in the Rust bridge/dispatch code — takes down the whole desktop shell. This is real and shouldn't be minimized; it's the direct cost of the memory savings being investigated.
2. **The JSON size/depth DoS gap (§3) is pre-existing, not new** — it already exists in every current handler (`desktop`, `appmageWindow`, `overlay`, etc.), just never mattered before because every caller was trusted first-party JS. Exposing a bridge to agent-generated Experience content is what turns this from a latent gap into a live requirement. Fixing it is in scope for the Experience bridge regardless of which model is chosen (Model A's own bridge has the same theoretical gap, just with a smaller blast radius since it's an isolated process).
3. **`system_overlay`'s current structure actively resists the "just add a second WebView to the same window" instinct**: it uses the simple single-child branch (`win.set_child(Some(&webview))`), not the `Overlay`-container pattern used elsewhere in this same file — retrofitting that would touch the avatar's own already-working window, which is exactly the risk this whole reconsideration is trying to avoid. The recommended path (a *new*, separate `window_map` entry, §8/§9) sidesteps this entirely, but it's an easy wrong turn to take if someone starts from "stack a WebView inside `system_overlay`" instead.
4. **The WebContext-sharing default is easy to get quietly wrong**: because omitting `.web_context(...)` silently shares the process-wide default (§2), a future change to that default WebContext for Experience purposes (e.g. adjusting cache model, cookie policy, or content filtering for agent-generated content) would silently also affect the avatar and every other app window sharing it, unless a deliberate `WebContext::new()`/`NetworkSession::new()` is passed for the Experience WebView specifically. This is not a blocker but is the kind of default that causes a subtle cross-feature bug months later if not documented at the call site.
5. **No existing precedent in this codebase for `connect_web_process_terminated`** — it's a real, available API, but nothing here has ever used it, so the crash-recreate flow needs to be built and tested from zero, not adapted from an existing pattern like the rest of this list.
