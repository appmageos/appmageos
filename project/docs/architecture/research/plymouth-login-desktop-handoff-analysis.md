---
title: Plymouth, Login, and Desktop Handoff Sequence Analysis
description: Full process-by-process trace of AppMageOS's boot-to-desktop visual handoff chain (Plymouth -> greeter compositor -> login page -> auth -> desktop compositor -> desktop shell), the exact commands/units at each transition, and the confirmed/suspected causes of visible black-screen and flicker artifacts at each handoff point -- written as a research brief for deep external investigation.
guide: architecture
version: 0.1.0
last_updated: 2026-12-16
maturity: concept
---

# Plymouth, Login, and Desktop Handoff Sequence Analysis

> **Superseded in part (2026-12-16):** the session-side `plymouth quit
> --retain-splash` calls described below never took effect (plymouthd
> refuses non-root clients) and the stock `plymouth-quit.service` was still
> running. The current handoff is specified in
> [Desktop Shell Integration Architecture](../design/ui/desktop-shell-integration-architecture.md),
> "Boot splash handoff".

## Purpose of this document

AppMageOS shows visible black-screen and flicker artifacts at two points: (1)
Plymouth boot splash -> login page, and (2) successful login -> desktop.
Ubuntu (GDM/Mutter) does not show comparable artifacts at the equivalent
transitions. This document traces the *exact* current AppMageOS sequence --
every process, systemd unit, and command involved -- at both handoff points,
states what's confirmed vs suspected about the cause, and lists what's
already been tried. It's written to be handed to an external
researcher/agent with no other context on this codebase.

## System overview

- Compositor: **wayfire** (wlroots-based Wayland compositor), used for both
  the greeter (login) session and the real desktop session -- **two
  separate wayfire processes**, not one persisting across login.
- Display manager: **greetd** (minimal, protocol-based; no GTK greeter of
  its own -- AppMageOS supplies its own greeter UI, see below).
- Greeter UI: a custom Rust/GTK4/WebKit6 process (`/usr/bin/shell
  --login-mode`, source `subsystems/web-runtime/shell/src/login.rs`) running
  *inside* the greeter's own wayfire instance.
- Desktop shell: same Rust binary, different mode (`desktop::run()`, source
  `subsystems/web-runtime/shell/src/desktop.rs`), running inside the real
  session's wayfire instance, hosting a WebView that loads the actual
  desktop UI (a Node/Bun web-runtime app, `user-session-server` +
  `system-ui-server`, served on `localhost:7070`).
- Splash: **Plymouth**, theme `appmage` (`two-step` module), config at
  `mkosi.extra/etc/plymouth/plymouthd.conf` and
  `mkosi.extra/usr/share/plymouth/themes/appmage/appmage.plymouth`.

## Handoff 1: Plymouth -> login page

### Exact sequence (confirmed by reading the actual scripts/units)

1. Plymouth splash is visible from early boot (kernel/initramfs stage,
   outside this document's scope -- not yet audited for this handoff).
2. `greetd` starts, launches `wayfire -c /etc/greetd/wayfire-login.ini` as
   the static `greeter` account, via
   `mkosi.extra/usr/lib/appmage/start-login-shell`
   (`exec wayfire -c /etc/greetd/wayfire-login.ini` at the end of that
   script). This wayfire instance's config
   (`mkosi.extra/etc/greetd/wayfire-login.ini`) loads a minimal plugin set:
   `autostart ipc appmage-remote command window-rules`.
3. **The instant this wayfire process starts, it takes DRM master and
   clears the framebuffer to its own blank/default background** --
   confirmed (via web research, see Sources below) to be a known,
   currently-unresolved limitation in wlroots/wayfire: there is no
   supported smooth DRM-master handoff between two wlroots-based
   compositors (Plymouth's own simpledrm-backed splash renderer, and
   wayfire). This is independent of anything Plymouth itself does.
4. `start-login-shell` polls for the new Wayland socket to exist (loop,
   100ms interval, up to 300 attempts), marks `greeter-compositor-socket`
   (journald, tag `appmage-boot-timing`), then `exec /usr/bin/shell
   --login-mode` -- the Rust/GTK4/WebKit process, entering
   `login.rs::run()`.
5. `login.rs::run()` (**current code, about to change** -- see Findings
   below) immediately:
   - Sets up a `Layer::Overlay` GTK4 window, anchored to all four edges,
     `exclusive_zone(-1)`, `KeyboardMode::Exclusive` -- i.e. a full-screen,
     always-on-top surface.
   - Builds a `WebView` and calls `webview.load_html(bootloader_html, ...)`
     -- a **separate, static placeholder page** (its own logo + CSS
     spinner + "Starting AppMageOS..." text) baked into the Rust source as
     a string literal.
   - Calls `window.present()` -- **this maps the window and paints the
     placeholder immediately**, unconditionally, regardless of backend
     readiness.
6. The placeholder page's own embedded JS (`checkServer()`) polls
   `http://localhost:7070/api/health` every 1000ms (800ms per-request
   timeout via `AbortController`), up to 100 attempts (~100s budget for
   slow VM cold boots). Status label text changes at attempt 10 and 25 as
   cosmetic "still working" messaging.
7. On success, the placeholder's JS does `window.location.href =
   'http://localhost:7070/login'` -- a **full page navigation**, discarding
   the placeholder's JS context and starting a fresh page load/render cycle
   for the real login page (a Node/Bun-served web app,
   `subsystems/web-runtime/apps/system-ui-server`, layout config
   `login-layout.js`).
8. The real login page's client component (`OsLoginShell.js`) sends
   `{"action": "login-page-ready"}` over the same WebKit
   `messageHandlers.greeter` bridge, once *it* has rendered.
9. `login.rs`'s message handler receives `login-page-ready` and calls
   `quit_plymouth_once()`, which runs `plymouth quit --retain-splash`.
   (There is also a 30s fallback timer that force-quits Plymouth
   regardless, so a stuck/crashed page can't leave the splash frozen
   forever.)
10. User enters credentials in the real login page; JS posts
    `{username, password}` over the same bridge; `login.rs` calls
    `crate::greetd::authenticate_with_greetd(...)` (async, via
    `tokio::spawn`), which talks to greetd's own auth protocol. On success,
    the greeter process calls `std::process::exit(0)` immediately --
    greetd then tears down this session and starts the real one (Handoff
    2, below).

### Findings from this session's investigation

1. **Plymouth's quit timing was already fixed in an earlier session**
   (2026-08-29) to wait for
   `login-page-ready` rather than quitting the moment the Wayland socket
   existed. **This did not fix the visible symptom.** The reason, newly
   confirmed by tracing the code in this session: it doesn't matter *when*
   Plymouth is told to quit, because **step 5's placeholder page paints
   over the entire screen the instant it renders, as a full-screen
   `Layer::Overlay` surface** -- Plymouth's own splash becomes invisible
   the moment *anything* is drawn in that WebView, independent of whether
   the Plymouth *process* has actually exited yet. The quit-timing fix was
   real and correct but addressed the wrong variable.
2. **Color mismatch, now fixed this session:** Plymouth's theme background
   was `0x080810`/`0x0d0d12` (a near-black navy), while every other stage
   (wayfire's window CSS, the placeholder page, the real login/desktop
   pages) uses pure `#000000`. Changed
   `mkosi.extra/usr/share/plymouth/themes/appmage/appmage.plymouth`'s
   `BackgroundStartColor`/`BackgroundEndColor` to `0x000000`, and set
   `UseFirmwareBackground=false` (previously `true` -- meant Plymouth would
   show whatever the firmware/kernel left on screen before painting its own
   frame, an uncontrolled *fourth* color/stage). **Not yet verified live**
   whether this measurably reduces the perceived flash, since it doesn't
   address the DRM-master-takeover blanking itself, only makes that
   blanking (and every other stage) a consistent color rather than a
   visible color shift on top of it.
3. **In progress, not yet shipped as of this document:** eliminating the
   placeholder-page stage (step 5-7) entirely by moving the health-check
   poll into the Rust process itself (before any window is created/shown),
   and loading the real login page directly once ready, instead of
   loading-a-placeholder-then-navigating. This removes one of the three
   painted stages (Plymouth -> placeholder -> real page becomes
   Plymouth -> real page) but does **not** solve the underlying
   DRM-master-takeover blanking from step 3, which is a compositor/wlroots
   -level issue, not something fixable from the GTK/WebKit application
   layer.

### What is NOT yet known / needs deep research

- Whether there is *any* way to avoid or mask the wlroots DRM-master
  takeover blanking specifically (step 3) -- this is the actual root
  visual cause, confirmed via limited web research already (one GitHub
  discussion, no confirmed fix: see Sources), not yet deeply investigated.
  Candidate angles not yet tried: starting the compositor on a different
  TTY (mentioned in that discussion, unverified); DRM plane
  continuity/atomic-commit tricks to preserve the previous framebuffer's
  content across the master change; whether a newer wlroots/wayfire
  version has since added support for this (versions in use not yet
  checked against upstream changelogs for this specific feature).
- How Ubuntu (GDM + Mutter, or GDM + a wlroots-based session on some
  variants) avoids this. Candidate reasons, not verified against this
  codebase's actual GDM/Mutter source: (a) GDM's own greeter session and
  the eventual user session may share more DRM-master continuity than a
  two-independent-wayfire-processes setup; (b) Mutter may implement
  something AppMageOS's wayfire does not; (c) GDM may simply also show a
  brief flash that's just less noticeable due to matched colors/faster
  transitions, not a fundamentally different mechanism.

## Handoff 2: successful login -> desktop

### Exact sequence (confirmed by reading the actual scripts/units, and by live boot-timing measurement this session)

1. Greeter process exits (`std::process::exit(0)`, end of Handoff 1).
   greetd tears down the greeter session and starts the real user session.
2. `mkosi.extra/usr/local/bin/appmage-start-session` runs, marks
   `login-session-start` (journald, `appmage-boot-timing` tag) --
   confirmed via this session's live measurement to fire essentially
   immediately after successful authentication (same second as the
   `user-session-server` process's own `session-services-init-start`).
3. A **new, separate wayfire process** starts for the real session
   (systemd unit `wayland-wm@wayfire.service`, config
   `~/.config/wayfire.ini` -- the *full* plugin set, materialized from
   `mkosi.extra/etc/skel/.config/wayfire.ini` at account creation, not
   updated retroactively for existing accounts on config changes). **Same
   DRM-master-takeover blanking as Handoff 1, step 3** -- not yet
   separately confirmed to visually flash the same way, but there is no
   reason to expect otherwise (same compositor, same underlying mechanism,
   different config).
4. This wayfire instance's own `[autostart]` section fires several
   commands -- confirmed via wayfire/wlroots' `autostart` plugin semantics
   (each `key = command` pair is spawned independently/concurrently, not
   sequentially chained, so these do not block each other):
   - `env`: exports `GDK_BACKEND=wayland`, broadcasts
     `WAYLAND_DISPLAY`/`XDG_CURRENT_DESKTOP`/`XDG_SESSION_TYPE`/
     `GDK_BACKEND` to systemd's D-Bus activation environment, sets
     `WLR_NO_HARDWARE_CURSORS=1`.
   - `gsettings`: sets window button layout.
   - `uwsm_ready`: `uwsm finalize` (Universal Wayland Session Manager
     readiness signal).
   - `shell`: `systemctl --user start appmage-desktop-shell.service` --
     **this is what actually launches the desktop shell process**.
   - `polkit`: starts the polkit authentication agent.
   - `dbus_daemon`: `systemctl --user start
     appmage-session-services.service`.
5. `appmage-desktop-shell.service` starts the same Rust binary as Handoff
   1, in desktop mode (`ShellMode::Desktop` -> `desktop::run()`). Live
   `systemctl --user show` query this session confirmed
   `InactiveExitTimestamp` = `ActiveEnterTimestamp` = `ExecMainStartTimestamp`
   for this unit, all the same second -- systemd's own activation overhead
   for this specific unit is not the bottleneck.
6. `desktop::run()` builds a `GtkBox`-based **native GTK loader overlay**
   (logo + spinner + "Starting AppMageOS..." label) inside a GTK `Overlay`
   widget stacked on top of the WebView, then calls
   `webview.load_html(desktop_loader_html, ...)` -- **a second, separate
   placeholder page**, distinct from the native GTK overlay sitting on top
   of it (two loader mechanisms layered on each other; see Findings). This
   native overlay is deliberately kept up "through the 'waiting for
   session server' poll, the navigation to the real desktop page, and that
   page's hydration," per the code's own comment, and is only dismissed
   when the real page's own JS calls `window.AppMageLoader.hide()` (a
   native message-handler bridge, `"loader"` channel) after hydration
   completes.
7. The WebView polls/waits for the `user-session-server` backend
   (per-user Node/Bun process, `subsystems/web-runtime/apps/
   user-session-server`) to be ready, then loads the real desktop page.
   That page's own JS (`index.html` + `ApplicationClient.js`) goes through
   its own multi-stage boot sequence (session token acquisition, RPC
   client startup, `LayoutEngine.initialize()` -- layer/component
   construction and mounting, permission check, route change) before
   calling `window.AppMageLoader.hide()`.

### Findings from this session's investigation (live-measured, clean-reboot data)

1. **A confirmed, fixed, real bug** (unrelated to the visual handoff, but
   was the dominant cause of "black screen / unresponsive for a long time"
   reports investigated earlier in this session): the backend
   (`user-session-server`)'s service-loading architecture was rewritten
   this session (see `project/docs/architecture/specs/
   lazy-service-loader-and-sub-second-desktop-boot.md` for full
   detail) --
   eager-service-load phase went from ~7.1s to ~250-600ms; a dead
   `settings` layer accidentally eagerly-mounted inside the desktop
   surface's own layout config (unreachable, since Settings has its own
   separate standalone layout/window) was removed, taking panel/desktop
   first-paint from 2.5-4.6s down to consistently ~400-800ms; a
   `VoipService` bug that froze the *entire single-threaded JS event loop*
   for 10-25+ seconds (traced to synchronous ringtone-WAV-file synthesis on
   every login, now replaced with pre-rendered static assets, plus a
   retry/pile-up bug in the service loader itself, now fixed) was
   confirmed and substantially mitigated (no longer grows unboundedly
   across retries; still costs some seconds intermittently, root cause
   suspected to be external D-Bus/keyring contention during the login
   storm, not fully resolved).
2. **Live-measured clean-boot timing** (post all above fixes,
   `login-session-start` to fully-revealed desktop): typically **~2.8-6
   seconds** depending on run (variance not fully explained -- see open
   questions). Within that: `login-session-start` -> `wayland-wm@wayfire`
   active (compositor start) ~1s; compositor-active -> shell process's own
   `desktop::run()` entry ~1s (this interval's breakdown between systemd
   `systemctl start` IPC overhead vs. GTK4/WebKit6 dynamic library
   loading/process startup is **not yet separated** -- see open questions);
   shell-run-start -> WebSocket connect to the backend ~1s; then the
   client-side JS boot sequence (~400-2800ms depending on load) to first
   paint and reveal.
3. **Two independent, layered loader mechanisms exist simultaneously** in
   the desktop handoff (step 6 above): a native GTK `Overlay` widget (logo
   + spinner, drawn by GTK directly) *and* a separate HTML placeholder page
   (`desktop_loader_html`, loaded into the same WebView that will later
   navigate to the real page) sitting underneath it. Per user report
   (2026-09-02, this session): this GTK-native-overlay approach was added
   deliberately in a recent prior session specifically "to make desktop
   show only after its fully ready, as the HTML page will get overwritten"
   -- i.e. intentional, to solve a *different* problem (the real page's
   content flashing/popping in before fully hydrated) -- but was not
   expected to add as much visible delay as it has. Not yet determined
   whether the native-overlay-plus-HTML-placeholder combination is itself
   contributing meaningfully to the ~2-3s pre-connect window, versus that
   window being dominated by compositor/library-load cost regardless (see
   open questions).
4. **`cube` and `wobbly` wayfire plugins removed** this session from both
   `mkosi.extra/etc/skel/.config/wayfire.ini` (new accounts) and the dev
   VM's live `~/.config/wayfire.ini` (existing account, config files are
   not retroactively updated by any sync mechanism -- had to be pushed
   directly) -- confirmed dead weight (neither has a `[section]`/binding
   anywhere in the config, unlike every other loaded plugin), a candidate
   contributor to compositor startup cost (3D cube transition + jelly-
   window physics engine both do real GL/simulation setup on load for zero
   reachable functionality). **Not yet confirmed via clean before/after
   measurement whether this meaningfully changes compositor startup time**
   -- one post-change sample showed no clear improvement, but N=1 is not
   enough to conclude either way given the other latency sources' own
   run-to-run variance.

### What is NOT yet known / needs deep research

- **Exact breakdown of the ~1s between wayfire becoming active and the
  shell process's own first instrumented line of code running.** This
  spans: `systemctl --user start appmage-desktop-shell.service`'s own
  D-Bus IPC + systemd unit-activation overhead (job dispatch, dependency
  resolution) vs. the OS actually forking/exec'ing the binary vs. the
  dynamic linker loading GTK4 + WebKit6 shared libraries (both are large;
  WebKit6 in particular links a very large symbol table) -- **all of this
  happens before any Rust code in this binary can run at all**, including
  before the earliest possible instrumentation point (`fn main()`'s first
  line), because dynamic library loading is driven by the OS/dynamic
  linker at process exec time, not by anything the Rust code does. Fully
  separating these would need either external process-level tracing
  (`strace -f -T`, `perf trace`, or `systemd-analyze` unit-level timing
  with finer resolution than the 1-second granularity `systemctl show`
  gave this session) or comparing against a maximally-stripped-down
  test binary that does nothing but link the same libraries and exit
  immediately, to isolate pure library-load cost.
- **Whether GTK4/WebKit6 cold-start cost is inherently ~1s+ for a fresh
  process, or compressible via startup flags/environment** (e.g. disabling
  unneeded WebKit compositing/GL features, JIT warmup behavior,
  `WEBKIT_DISABLE_COMPOSITING_MODE`-style environment variables). Not
  investigated this session at all -- genuinely different domain
  (WebKitGTK internals) from the JS/service-loading work done so far.
- **Whether process pre-warming is feasible**: keeping a GTK/WebKit
  process (or at least the dynamic libraries) already loaded/resident
  across logins, so a fresh login doesn't pay the full cold-start cost.
  This would be a significant architecture change (state isolation between
  sessions, security boundary implications of a long-lived privileged-ish
  process) -- not attempted, not scoped in detail, flagged here as the
  most likely candidate for a *large* reduction if it's feasible at all.
- **Whether removing the native-GTK-overlay-plus-HTML-placeholder
  double-loader (Handoff 2, Finding 3) for a single mechanism** would
  reduce visible time without reintroducing the flash-of-unhydrated-
  content problem it was added to solve. Needs a design that achieves
  both (delay reveal until truly hydrated) *and* (only one paint
  target, not two layered ones) -- not yet designed.
- **How Ubuntu's GDM->desktop handoff (Mutter, or a non-Mutter session)
  achieves a comparably fast, non-flashing transition** -- not
  investigated at all against this codebase's specifics; general
  awareness that GDM exists and works well is not the same as a traced
  comparison of *why*.

## Key files for reference

- `mkosi.extra/usr/lib/appmage/start-login-shell` -- greeter launch script
- `subsystems/web-runtime/shell/src/login.rs` -- greeter GTK/WebKit process
- `subsystems/web-runtime/shell/src/desktop.rs` -- desktop GTK/WebKit process
- `subsystems/web-runtime/shell/src/main.rs` -- shared entry point, mode dispatch
- `mkosi.extra/etc/greetd/wayfire-login.ini` -- greeter compositor config
- `mkosi.extra/etc/skel/.config/wayfire.ini` -- desktop session compositor config (new accounts)
- `mkosi.extra/etc/plymouth/plymouthd.conf`,
  `mkosi.extra/usr/share/plymouth/themes/appmage/appmage.plymouth` -- Plymouth theme
- `subsystems/web-runtime/apps/user-session-server/src/session/ServiceRegistry.js` -- backend service-loading (this session's rewrite)
- `subsystems/web-runtime/apps/system-ui-server/src/client/index.html`,
  `.../core/ApplicationClient.js`, `.../core/LayoutEngine.js` -- client-side boot sequence
- `project/docs/architecture/specs/lazy-service-loader-and-sub-second-desktop-boot.md` -- this session's backend rewrite

## Sources consulted (prior session, re-cited here)

- https://github.com/WayfireWM/wayfire/discussions/2098 (DRM master
  handoff / blank-frame discussion; no confirmed smooth-transition fix as
  of that discussion)
- https://wiki.gentoo.org/wiki/Wlroots
- https://wiki.gentoo.org/wiki/Wayfire
