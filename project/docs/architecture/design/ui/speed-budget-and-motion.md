---
title: Speed Budget, Motion System and Touchpad Gestures
description: How open times for shell surfaces and apps are measured and held to a budget, the one motion system with its reduce-motion switch, layout-jump checks, and touchpad gestures.
guide: architecture
version: 0.1.0
last_updated: 2026-12-26
maturity: preview
---

# Speed Budget, Motion System and Touchpad Gestures

The speed budget turns "it feels fast" into numbers that are measured on a running instance and fail when they
get worse. Three human thresholds guide the targets: about 100 ms feels instant, about 1 s keeps a
person's flow, and anything longer needs a visible sign of progress (Nielsen's response-time limits;
Google's RAIL model uses the same 100 ms / 1 s split).

## 1. What is measured

Every page records its own open timings in `window.__osOpenTimings`
(`system-ui-server/src/client/core/OpenTiming.js`). Times are wall-clock milliseconds, so they compare
directly with the server's own stamps on the same machine. "Drawn" means two animation frames after the
change: the first frame runs before the change is painted, the second after that paint was handed to the
compositor.

| Kind | From | To | Where it is recorded |
| --- | --- | --- | --- |
| `surface` | the server creating the open request (`openedAt` in `DesktopWindowService.openTransientSurface`) | the first frame drawn with the surface shown | `OsSystemOverlay.showTransientSurface` |
| `page` | navigation start | ready (`ApplicationClient.onReady`) and the next frame | `installUiController` (every page) |
| `show` | a hidden page becoming visible (a resident window shown again) | the next frame | `installUiController` |

A surface entry also gets `shiftPx` 700 ms after its first frame: how far the visible panel moved or
resized since then. A panel that grows when its data arrives is a layout jump even when it opened fast.

`DesktopAppRegistryRpc.launchApp` returns `launchedAt`, the moment the launch was asked for, so an app's
cold open time is `page.paintedAt - launchedAt`. That includes the native window, the page load and the
app's own start. A resident app that is hidden and shown again records a `show`; its warm
open time is `show.paintedAt - launchedAt`.

## 2. The budget

`just perf-budget --instance <name>` writes `scripts/perf/perf-budget-guest.py` into the instance and runs it
there. It drives the session only through `os-cfg rpc call` and `os-cfg ui eval`:

- each shell surface is opened through the same path its shortcut uses (`DesktopWindowRpc.triggerShortcut`,
  or `openTransientSurface` for a context menu), its timing is read back, and it is dismissed. The first
  round warms each surface's component and is not counted;
- each app is launched, waited on until its page is ready, timed, and closed again. An app that was
  already open is skipped: the budget never closes a window it did not open. A resident app is also closed
  (which hides it) and launched again, which measures the warm path.

`scripts/perf/perf-budget-check.py` compares the medians with `scripts/perf/perf-budget.json` and exits 1 when
a median is over its target or a surface jumps more than `layoutShiftPx`, 2 when nothing could be measured.
`--report-only` always exits 0, for recording a baseline. Each run's raw result is kept in
`.runtime/perf-budget/<instance>/<time>.json`. Options: `--uid`, `--apps id,id`, `--rounds`,
`--skip-apps`, `--skip-surfaces`.

| Measure | Target | Why |
| --- | --- | --- |
| Shell surface open | 150 ms | Under the "instant" threshold plus one frame of slack for a VM |
| Surface layout jump | 8 px | Anything visible as movement |
| App cold open | 1200 ms (Browser, Mail 1500 ms) | Inside the 1 s flow limit plus the window's own creation on a VM |
| App warm open (resident) | 400 ms | A shown window should feel like switching, not starting |

The targets were set from the baseline below on the default VM (6 vCPU QEMU guest). Real hardware is
expected to beat them; the budget exists to catch regressions, not to describe the best case.

### 2.1 From the key press to the screen: `just desktop-latency`

Requirement (2026-12-17): the desktop must be very responsive; today it is not quite there.

The budget above starts at the server's open request and ends when our page has painted. A person feels more than
that: the key press before it and the compositor after it. `just desktop-latency --instance <name>` sends real keys and
clicks through a virtual keyboard and mouse and takes the moment a new picture reached the screen from the kernel's
display events. It covers panels, dock, windows, workspaces, app starts, scrolling, typing and switches, and reports the
median and the slowest of 20 rounds. For panels it also splits the time: key → session server → page → painted → screen.

- `--parts cold` right after signing in measures each app's first start; `--rounds`, `--parts` and `--only` narrow a run.
- It needs a signed-in, unlocked session that nobody is using. It closes only windows it opened.
- While the pointer moves, the pointer itself makes new pictures. For hovering, dragging and scrolling only the longest
  pause counts, and the page's own longest pause is shown beside it.

Targets (an addition; the requirement gave no numbers): first visible reaction under 100 ms, a panel finished within 150 ms,
no pause over 33 ms inside an animation, a warm app's window under 300 ms, a cold one under 1 s, and no new pictures
while nothing changes.

`just engine-survey --instance <name>` does the same kind of measurement for browser engines: one web feature per page,
graphics memory, pictures on the screen and load. Both tools use the kernel's display events, so they need real
hardware or a VM whose driver reports them.

## 3. Baseline and results

See §6. The default VM was shared with other agents syncing and restarting the desktop while these were
taken (load average 5–8 on 6 CPUs), so single numbers are noisy; the budget uses medians.

## 4. One motion system

Every transition and one-shot animation in the shell's theme styles (`themes.css`) and in the shell's
overlays, panels, applets and dock takes its timing from the theme's motion tokens:

| Token | Default | Use |
| --- | --- | --- |
| `--os-motion-duration-instant` | 90 ms | press feedback (a button's scale on click) |
| `--os-motion-duration-fast` | 150 ms | hover, small state changes, menus |
| `--os-motion-duration-base` | 220 ms | panels and overlays opening |
| `--os-motion-duration-slow` | 380 ms | larger moves and resizes |
| `--os-motion-easing-standard` | `cubic-bezier(0.4, 0, 0.2, 1)` | most changes |
| `--os-motion-easing-decelerate` | `cubic-bezier(0.16, 1, 0.3, 1)` | things arriving (an overlay opening) |
| `--os-motion-easing-spring` | `cubic-bezier(0.34, 1.56, 0.64, 1)` | playful emphasis |

A theme can change fast/base/slow and the easings through its `ux.motion` (ThemeUx.js). Looping ambient
animations (a spinner, a pulse, the voice glow's breathing) keep their own period, since their period is
part of what they look like.

**One reduce-motion switch.** The system preference (`prefers-reduced-motion`) or Settings > Reduce
motion (`appearance.reducedMotion`, which AppearanceManager writes to `:root[data-reduced-motion]` on every
page) zeroes every duration token and stops all transitions and animations, loops included. Before
the speed budget work only the system preference did this; the Settings switch reached the dock and window
animations but not the pages' own motion. Components no longer need their own reduced-motion rules.

`system-ui-server/tests/motion-system.test.js` fails on any literal timing in a transition or one-shot
animation in those places, and checks the switch.

## 5. Touchpad gestures

Wayfire 0.11 in the image ships `vswipe` (workspace swipe) and accepts gestures in activator bindings.

- Three fingers left or right move between workspaces, following the fingers (`vswipe`, `fingers = 3`,
  vertical off so that vertical swipes stay free).
- Three or four fingers up open the workspace overview: `| swipe up 3 | swipe up 4` on the existing
  `binding_workspace_overview`, so the gesture and Super+W run the same command.
  Wayfire itself runs such bindings only for touch screens, so our plugin
  (`subsystems/wayfire-remote/src/input/`) runs them for swipes on a touchpad, a phone's included.

This follows GNOME (three-finger sideways for workspaces, up for the overview) and is close to macOS and
Windows (up for the overview). The shipped `wayfire.ini` (skeleton and factory copy) has it on. Settings >
Mouse & Touchpad > Touchpad gestures turns it on or off in the person's own `wayfire.ini`
(`InputDevices.js`): off unloads `vswipe` and removes the swipe activators, leaving the keys. The switch
shows the file's real state (whether `vswipe` is loaded), so an older config that predates the default
shows off until turned on. Wayfire reloads its config when the file changes; no new login is needed.

Fixed on the way: every save of an input setting added one more blank line to every section of
`wayfire.ini`.

## 6. Measurements

Default VM, 2026-12-06, load average 7–8 on 6 CPUs both times (other agents were syncing). Medians in
ms. Before: `.runtime/perf-budget/default/20261206-060319.json`; after: `20261206-082534.json`
(surfaces) and `20261206-082937.json` (surfaces and apps).

### Shell surfaces (request to first frame)

| Surface | Before | After | Jump before → after | What changed |
|---|---|---|---|---|
| Launcher | 172 (first open 764) | 135–153 | 0 → 0 | unchanged stylesheets are no longer rewritten on each open |
| Quick settings | 94 | 77–117 | 0 → 0 | same |
| Notifications | 226 | 68–135 | 0 → 0 | same (it rewrote its stylesheet on every open: a whole-page restyle) |
| Shortcut sheet | 187 | 183 (first) | 86 px → 0 | fixed card size; a reopen reuses the list instead of rebuilding it |
| Context menu | 68 | 36–39 | 11–40 px → 0 | clamped before the first frame, not one frame later (submenus too) |

The launcher and the shortcut sheet are still at or just over 150 ms under this load.

### App cold opens (click to first painted frame)

| App | Before | After |
|---|---|---|
| Files | 2493 | (was open; skipped) |
| Settings | 1900 | 2769 |
| Text Editor | 3699 | 1777 |
| Calculator | 2248 | 1530 |
| Media | 3140 | 2619 |
| Browser | 2751 | 1501 |
| Terminal | 6250 | 2159 |
| Calendar | 2220 | 1510 |
| Contacts | 4829 | 1570 |
| Photos | 2716 | 1219 |
| Mail | 5542 | 1292 |
| Assistant (cold) | 5549 | 2330 |

No change in this task targets the app cold path directly, so the app columns show how noisy the shared VM
is, not an improvement. Where the time goes (after): the server's part of a launch is 35–270 ms
(`serverMs`), launch to page navigation 300–1050 ms (native window and placement), and page navigation
to ready 570–3050 ms (module loading, session token and transport). Every app is over the 1200 ms target;
that is the work left.

## 7. Round 2: the Assistant's warm show, caching and idle-prepared overlays

### The Assistant's 6.75 s "warm show" was not a slow show

Re-measured on a quiet VM, a warm show of the hidden Assistant takes **153–345 ms** from the launch
request to its next drawn frame. The server's part (`showResident`) is 3–13 ms; the rest is WebKit
drawing the first frame of a page that was hidden. That is under the 400 ms target. The 6.75 s came from two
faults in the measurement, not the app:

- `perf-budget-guest.py` read the resident flag from `launch.window`, but the registry gives it as `window`.
  The Assistant was therefore treated as an ordinary app and never hidden and shown again. Its only "warm"
  figure was a page still loading its prewarm when the launch arrived.
- That prewarm load had started straight after the previous full run closed a dozen apps. Under that load
  the root mount took about 4 s. On a quiet system the same hidden prewarm load takes about 1.4 s, the same
  as a cold open (mount 1.16 s). Timers run normally in a hidden page. `requestAnimationFrame` never fires
  there, so a hidden page's `page` timing has no drawn time until it is shown.

The script now reads `window.resident` (with `launch.window` as a fallback). It also accepts a scalar
`os-cfg ui eval` result such as `true`, which broke the resident hide step with "no JSON in: true".

### OS files are revalidated, not refetched

The gateway's `AssetServer` (it serves every page's modules, styles, `/app-packages/…` and `/app-sdk/…`)
sent `no-store, no-cache, must-revalidate, max-age=0`. `no-store` keeps WebKit from holding a response even
in its memory cache, so every window fetched every module again.

It now sends `no-cache` with its existing weak ETag (size and mtime). WebKit (2.54, default `WebBrowser`
cache model) keeps the file and revalidates it with `If-None-Match`, so the next window gets a `304`. A file
changed by an update or a dev sync gets a new ETag and is fetched again, so nothing is served stale. We did
not use immutable-with-hashed-URLs: modules are imported by plain path and are not hashed.

A user's Experience project files are reloaded live, so the gateway's per-user project server still sends
`no-store` (`NO_STORE`).

### Launcher and shortcut sheet prepared while idle

`OsSystemOverlay` already creates every overlay component at desktop start. A first open still paid for
three things:

- loading content: the shortcut sheet fetched its bindings on first open and showed a loading card;
- laying out a container that had never been displayed;
- decoding the launcher's icons.

1.5 s after the components exist, and at idle time, `prepareOverlays(PREPARED_OVERLAYS)` does two things:

- it calls `prepare()` on each listed component: the launcher loads its apps and builds the grid, and the
  shortcut sheet fetches its bindings and builds its list;
- it lays each hidden container out once, invisibly (`visibility: hidden`), waits up to 800 ms for its
  images to decode, and hides it again.

An overlay that is open, or opening, is skipped. Showing an overlay always clears the `visibility` that a
prepare set. Any overlay component can opt in by having `prepare()` and adding its key to
`PREPARED_OVERLAYS`.

The launcher keeps its prepared app buttons on ordinary opens. App and language changes rebuild the grid.
Resetting a search or category restores All. A missing grid or a previous keyboard selection requires
fresh buttons with their original tab stops. Command inputs read the current revision when invoked.
Each reset scrolls the shared list back to its first row and closes the app menu, including any pending
request for its pin state. Recommended files still refresh on each open.

## 8. Round 3: cold app opens

A cold open (a new window and WebKit web process) has three parts. The numbers come from Settings on the dev VM
under load (load average 5–7 on 6 CPUs), so they vary by a few hundred ms:

| Part | Time | What it is |
| --- | --- | --- |
| Launch to navigation | 0.5–1.1 s | the server's launch (50–150 ms), then the shell makes the window and WebView, and WebKit starts a web process |
| Client start | about 0.35 s | core modules (mostly 304s now), the session handshake, translations |
| Root mount | 0.6–0.85 s | the app's own modules, its first RPCs and its first panel's render |

Warm, inside a running page, the same RPCs take 5–10 ms and the module imports 6–7 ms. A cold mount is slow
because the fresh process has nothing in memory. Its waits must therefore run in parallel, never one after
another.

### Fixed

- **Settings waited for the subsystem list.** `SubsystemRpc.list` asks the update server what it offers and
  took about 950 ms. It only decides whether the Android and Windows panels show. Settings now asks for it
  alongside the panel list and waits for it only when one of those panels is the one opening. Otherwise
  `applySubsystemsList()` updates the sidebar when the list arrives. Content showed up to 1.7 s after first
  paint; it now shows 11–44 ms after it.
- **The panel module and its settings are fetched at once.** `loadTabSettings` used to wait for
  `getSettings` and then import the panel.
- **The entry modules had a `?t=<now>` cache-buster.** `index.html` imported `ApplicationClient.js` and the
  app's layout with a new URL each time, so neither could be revalidated (§7). They now use plain URLs.
- **A missing translation file was requested by every window.** The default legacy list named
  `/public-files/app-translations.js`, which returns 502. Legacy files now load only when the config names
  them.
- **The English dictionary (288 KB) waited for the session handshake and was fetched twice.**
  `TranslationManager` starts its fetch when it is created and keeps one parsed copy per language per window.
  A failed fetch is retried by the next load.

End-to-end cold-open medians after these fixes still need a quiet VM. The runs on 2026-12-06 had load averages
of 6–9 on 6 CPUs, with other syncs restarting the session mid-run. Those totals (Settings 2.4–3.0 s, Calculator
1.6–2.2 s, Files 3.0–3.1 s) are noise-dominated and say nothing either way. Re-measure with
`just perf-budget --instance default --apps org.appmage.Settings --rounds 3` when nothing else is running.

Tests: `apps/settings/tests/settings-cold-open.test.js` and
`apps/system-ui-server/tests/translation-dictionary-fetch.test.js`. Both fail on the old code.

### Still open

- **Launch to navigation (0.5–1.1 s) was the biggest part, and it was native.** Addressed by the spare app
  WebView in §9.
- **The client start is still serial:** push manager, session, translations, client control, then RDS. Some
  of these could run in parallel.
- **First-panel render cost.** Settings' Appearance panel takes about 180 ms to build its theme selector.

## 9. Round 4: a spare app WebView

WebKitGTK turned off its automatic web-process prewarming in 2019 (r243490, bug 196208) and has not brought it
back; Epiphany does not prewarm either (it only shares a process with `related-view` for popups). So the shell
keeps one spare itself (`shell/src/spare_view.rs`):

- **What it is.** A WebView that was never put in a window, so it cannot flash, take focus or show in the dock
  or task switcher. It loads a tiny page on the app origin (`http://localhost:7070/`) that applies the shared
  stylesheets and `modulepreload`s the bootstrap modules. That starts its web process and fills that process's
  memory cache.
- **Who takes it.** `create_window` gives it to the next ordinary app window whose URL is on that origin. The
  Browser, Experience and layer-shell surfaces never take it. Its content manager is still empty, so the
  window's scripts and handlers (token, dialogs, loader, `AppMageWindow`, `AppMageFS`, the shared style sheet)
  are added exactly as for a new WebView and apply from its navigation on. Same-site navigation keeps the
  running process. Every app window already shares the default web context and network session, so nothing is
  shared that was not shared before.
- **When.** The first spare is prepared 12 s after the desktop starts, and a replacement 3 s after each one is
  taken, at idle. If its web process ends, another is prepared 10 s later.
- **Memory.** At most one. None on a machine with under 3 GiB of RAM or under 768 MiB available, and a waiting
  spare is dropped when available memory falls below that (checked every 30 s). On the dev VM it costs about
  75 MB PSS (46 MB private). `APPMAGE_SHELL_SPARE_VIEW=0` in the desktop shell's environment turns it off.

Measured on the dev VM, 3 rounds each of Settings, Calculator and Files, load average 5.5–6.3 on 6 CPUs both
times. The native part (launch to navigation, minus the server's launch time):

| | Median | Range |
| --- | --- | --- |
| Before | 744 ms | 604–1077 ms |
| With the spare | 340 ms | 194–470 ms |

End-to-end cold opens are still dominated by the session server under that load. Its event loop was blocked
for 6–7 s during the Calculator rounds (`EVENT-LOOP-LAG`), which held the first RPC
(`SessionTokenHandler.initialize`) for up to 13 s. Re-measure totals on a quiet VM.

Rolling back on a dev machine: `/usr/bin/shell.bak-task659` holds the previous binary; copy it back and restart
`appmage-desktop-shell.service`.


## 10. Round 5: session-server event-loop stalls

**Symptom.** `user-session-server@1000` logged `EVENT-LOOP-LAG` about 660 times an hour
(10-minute sample: 79 stalls, median 1.3 s, max 13.2 s). A new window's first call,
`SessionTokenHandler.initialize`, waited behind them, so cold opens took 3–18 s and some
timed out.

**Not CPU, not the VM.** The server used about 0.7 s of CPU per 40 s. A separate 200 ms probe
process on the same VM saw no lag while the server logged 2–7 s stalls. Sampled every 5 ms,
the server's main thread sat in `epoll_wait` during stalls. Bun runs a sync child process
(`execFileSync`, `spawnSync`) as a nested epoll wait on the main thread, so that is what a
sync spawn looks like from outside.

**Cause.** `OSIdentityService.getCurrentUser()` runs on nearly every RPC (about 139 call
sites). Each call went through `normalizeUser`, then `rolesForUser`, then
`execFileSync("id", ["-nG", user])`; `resolveUserByName`/`ByUid` and `readPasswdUsers` ran
`execFileSync("getent", ["passwd"])`. At idle the server started at least 22 `id` and 20
`getent` processes in 30 s; under load each spawn takes far longer.

**Fix.**
- Identity lookups are cached per key. The first lookup is sync once; after 30 s an entry is
  refreshed in the background while the cached answer is served.
- `HomedUserService` clears the cache after any user or group change, so admin rights are
  read fresh at once.
- Five other sync calls inside async functions are now async: the Wine executable scan
  (a recursive Program Files walk), the download folder, the compositor socket lookup,
  first-login folders and the locale `environment.d`.

**Guard.** `tests/no-sync-io-in-prod.test.js` resolved its root to `subsystems/` and
swallowed the missing-folder error, so it scanned no file and always passed. It now finds
the real root, fails on a missing folder, requires more than 50 scanned files, and also
rejects `execFileSync(`. A deliberate sync call carries `sync-once:` (runs once) or
`sync-ok:` (memory-backed procfs/tmpfs) with its reason on the same line.
`tests/identity-lookup-cache.test.js` checks that 200 lookups spawn at most twice.

**Result** (default VM, 3 rounds, load 3.3–7.8 on 6 CPUs):

| | Before | After |
|---|---|---|
| `id`/`getent` spawns in 30 s | 22 / 20 | 0 / 0 |
| Lag, 10 min: median / max | 1.3 s / 13.2 s | 0.37 s / 3.1 s |
| Settings cold open | 3255–4486 ms | 1438 ms |
| Calculator cold open | 2900–18653 ms | 1067 ms (under budget) |
| Files cold open | 5482–8483 ms | 1708 ms |

Smaller stalls remain (107 over 150 ms in the 10 minutes after a sync restart, most of them
under half a second). Their cause is not yet known.

## 11. Round 6: overlays inside budget, Files mounts together

**Launcher.** The server sends a transient-surface open to the overlay host and also
broadcasts it, because the panel marks its open control. The host received every request
twice. The second delivery activated the surface again and pushed its first frame back by
40–90 ms. `OsSystemOverlay.showTransientSurface` now shows a request (`requestId:generation`)
once. Test: `desktop-shell/tests/overlay-open-once.test.js`.

**Shortcut sheet.** Activation took about 38 ms; the rest of its 150–300 ms was the first
frame. Hiding the list cut that to about 30 ms. Dropping its CSS multi-column layout
(`columns: 2 300px`) cut it to 60–100 ms; the backdrop blur made no difference. The list is
now two flex columns, balanced by row count in `renderSheet()` so reading and arrow order
stay area by area. On narrow screens they wrap into one. Test: the last case in
`desktop-shell/tests/shortcut-sheet.test.js`.

**Files.** Its modules all load by about 490 ms of a cold open. The parts (breadcrumbs,
sidebar, browser, preview, properties, status bar) were then created one after another.
Each `initialize()` waits on its own RPCs: the sidebar on its places, drives and disk
inventory, the browser on its sync state. Together that was about 400 ms of waiting in
series. They are now created in one `Promise.all`, with literal module URLs, because app
sync reads them. Test: `files/tests/files-mount-together.test.js`.

**Stall reports.** `EVENT-LOOP-LAG` lines now carry `cpuMs`, the process's own CPU time over
the stalled interval, and `busy`. Close to the interval means our code was running. Far
below it means the process was not running at all: a loaded machine not scheduling it, or a
sync wait in the kernel. Test: `user-session-server/tests/unit/event-loop-lag-report.test.js`.

**qemu-ga on the dev VM.** It spun at about 78% of a CPU while holding an unread reply, with no
host client connected: 0 voluntary context switches, and in user space. The reply was a
`guest-sync-delimited` echo plus one command reply, left by a host client that closed before
reading them. The next client to connect drained them, and the spin stopped at once.
`scripts/qga-client.py` closes the socket on a timeout without reading what is still due.
The fix proposed for the host tooling: after an aborted exchange, keep the socket open
briefly and drain what is due, or open a short draining connection.

**Result** (default VM, surfaces, 3 rounds):

| Surface | Before (load 3.8–5.3) | After (load 7.2) |
|---|---|---|
| Launcher | 267 ms | 132 ms |
| Shortcut sheet | 274 ms | 76 ms |
| Quick Settings | 145 ms | 54 ms |
| Notifications | 81 ms | 55 ms |
| Context menu | 137 ms | 38 ms |

Apps after this round, cold, 3 rounds at load 4.2: Calculator 688 ms (was 1067), Files
1334 ms (was 1708), Settings 1365 ms (was 1438). Files and Settings are still over 1.2 s.

**Remaining stalls.** Over 10 minutes after a restart, 50 stalls over 150 ms were logged
(median 395 ms, max 2.3 s). All 50 were "not running": the server used well under half the
stalled time in CPU. The host's load was 12–17 at the time, so the VM's vCPUs were starved.
These are not our code blocking the loop.

## 12. Round 7: nothing on the mount path waits for optional data

What still held the first paint was data the first paint does not need:

| Where | It waited for | Now |
|---|---|---|
| Every app layout's `OSThemeSelector` (mounted first; the layout mounts components one after another) | `OSConfigurationRpc.getSettings("appearance")` | The page already wears the saved theme (`index.html`); the settings revalidate it after mount. |
| Files sidebar | `getUserDirectories`, `listDrives` and `DiskRpc.inventory` together (the inventory is slow) | Places draw at once with the standard folders; real paths, cloud drives and removable media fill in as each answers. |
| Files browser mount, and every folder listing | `listSyncPolicies` + `listAccounts` | The listing draws at once; it is redrawn only when the sync state changed (badges). |
| Files start-folder check | One `listDirectory` before anything mounted | Runs while the parts mount; its fallback to `~` lands before the first listing. |

Settings' layout mount went from about 400–500 ms to 265–300 ms on the default VM. Files
measurements are dominated by the host's load (12–17 on the host during the runs).

**qemu-ga spin.** `scripts/qga-client.py` now reads the replies still due (up to 3 s) before it
closes after a timeout or interrupt, and closes its reader so the agent's single client slot is
freed at once. A reply left unread made qemu-ga spin at about 78% of a CPU until the next client
connected. Test: `tests/test_qga_client_drain.py`.
