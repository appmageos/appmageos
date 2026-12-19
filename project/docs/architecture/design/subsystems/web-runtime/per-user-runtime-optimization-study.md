---
title: Per-User Runtime Optimization Study
status: draft
date: 2026-06-21
description: Technical preview documentation for Per-User Runtime Optimization Study.
guide: architecture
version: 0.1.0
last_updated: 2026-06-21
maturity: planned
---

# Per-User Runtime Optimization Study

> Temporary working document. Replace it with final subsystem decisions after the
> runtime migration and memory budgets are verified.

Implementation status on 2026-06-22: the narrow gateway, per-user runtime, native
client transport, Unix relay, lifecycle units and install/sync paths are implemented
under `subsystems/web-runtime/apps/user-session-server/`. They are installed alongside but do not yet
replace the legacy service. The resumable source of truth is the
[OS Core Runtime Migration Specification](./os-core-runtime-migration-specification.md).

## Objective

Run one secure, production-mode framework runtime and one native shell host per
logged-in Unix user while keeping startup latency and steady-state memory close to
a purpose-built OS server. Preserve an isolated-window mode for compatibility and
untrusted applications.

## Current Runtime

```text
root system service: web-runtime.service
  Bun transparent proxy :7070
    -> static apps and system endpoints
    -> transparent HTTP/WebSocket forwarding to :7071

root system service: appmage-framework-desktop.service
  Bun AppBuilder worker :7071 --profile os --dev
    -> core app, desktop plugin, RPC and Socket.IO
    -> user PTY helpers and OS services

user session
  one Rust shell host for desktop/layers
  one WebKit network process
  multiple WebKit renderer processes
  additional `shell --app-mode` processes for component app windows
```

Both Bun listeners currently bind all interfaces. The framework service has no
`User=` boundary and enables `APPMAGE_ALLOW_UNSAFE_COMMAND_RPC=1`. The :7070 proxy
is transparent and therefore cannot be the production multi-user identity boundary.

## Live VM Memory Baseline

Measurements were taken on 2026-06-21 using `/proc/<pid>/smaps_rollup` PSS. RSS and
the approximately 74 GB JavaScriptCore virtual address reservation are not treated
as committed memory.

| Process/group | PSS |
| --- | ---: |
| Current root AppBuilder Bun worker | 251.4 MiB |
| Temporary per-user production AppBuilder worker | 248.0 MiB |
| Transparent Bun proxy | 33.6 MiB |
| Rust desktop shell host | 105.8 MiB |
| WebKit network process | 36.3 MiB |
| Eight WebKit renderer processes | 683.0 MiB total |

The measured shell/runtime subtotal is approximately 1.08 GiB PSS before the
compositor and ordinary session services. The production framework benchmark still
started `ReloadManager` source watchers, so `--mode production` alone does not create
a lean OS runtime.

## Controlled Bun Benchmarks

All benchmark units ran as the `appmage` user in the same VM and were removed after
measurement.

| Workload | PSS |
| --- | ---: |
| Minimal `Bun.serve()` loopback server | 16.3 MiB |
| Narrow Express + Socket.IO + Zod RPC server | 34.5 MiB |
| Direct import of `core/AppServer.js`, without starting it | 142.9 MiB |
| Import of the public `server/index.js` barrel, without starting it | 162.2 MiB |
| Fully initialized OS-profile AppBuilder worker | 248.0 MiB |

These results locate most excess memory in eager module evaluation rather than in
Bun's HTTP runtime or the explicitly enabled OS services.

## Why The Framework Is Large

1. `start-project.js` imports `server/index.js`. ESM evaluates every re-export,
   including AI/workflow classes and third-party packages such as MongoDB, OpenAI,
   Google AI, MinIO and date libraries even when the OS profile disables them.
2. `AppServer.js` statically imports AI, workflow, prompt, tool, command, execution
   and reload managers before it checks feature flags. Importing this file alone is
   already about 143 MiB PSS.
3. `CommandManager`, `ProcessExecutionManager`, hooks, file serving, Socket.IO and
   `ReloadManager` are constructed unconditionally. `ReloadManager` is initialized
   in production when its handlers are present.
4. Startup scans 76 framework service files and 62 framework RPC files plus app and
   plugin paths. Service and RPC filtering generally prevents disabled files from
   being imported, but discovery, source inspection and enabled plugin imports add
   to the initialized footprint.
5. Development RPC transforms and cache-busted `?t=<timestamp>` imports retain
   module generations. This is a potential long-running growth source during reload.
6. The OS client still enables `AssetBundlerService` even though runtime bundling is
   disabled.

The 50 MiB Express JSON limit is a request limit, not a 50 MiB startup allocation,
and is not the primary cause.

The live OS worker loaded 12 initial OS/plugin services, followed by session, role
and notification services on demand. This is a modest enabled set; it confirms that
service count is not the primary explanation. `AssetBundlerService` is nevertheless
loaded despite `bundling.enabled=false` and should be removed from the production OS
startup path.

## Expected Narrow-Server Footprint

A purpose-built per-user OS server retaining Express, Socket.IO, Zod, session
validation and the required OS services should initially consume approximately
45–70 MiB PSS at idle. A Bun-native HTTP/WebSocket implementation could plausibly
remain around 25–50 MiB, but would require replacing Socket.IO and more framework
client integration.

These are engineering budgets, not guarantees. File indexes, terminal scrollback,
notification history and active clients must be measured separately. Set a hard
initial budget of 80 MiB PSS for an idle narrow server.

An optimized AppBuilder OS profile should target 60–100 MiB PSS. If it cannot meet
100 MiB after eliminating eager imports and production-only facilities, maintaining
a narrow OS server is justified.

## Target Per-User Model

```text
pre-authentication
  small unprivileged static/bootstrap gateway
  native greetd/PAM bridge

per logged-in user
  appmage-framework.service (systemd --user)
    -> one production Bun runtime for all built-in apps
    -> loopback endpoint recorded under $XDG_RUNTIME_DIR
    -> mandatory signed OS-session token on HTTP, RPC and WebSocket

  one unique GtkApplication shell host
    -> desktop and ordinary built-in windows
    -> isolated shell processes only where policy requires them
```

The launcher resolves a trusted manifest policy:

- `shared`: open a window in the existing user shell;
- `isolated`: start a separate native host;
- `external`: launch the native/Flatpak application;
- `auto`: combine signed manifest policy and the user's isolation preference.

Users may force additional isolation but cannot force untrusted content into a more
privileged shared host.

WebKit's deprecated global shared-renderer process mode must not be used. Related
WebViews may share a renderer only inside the same trusted origin and native
capability domain. Dock, panel, launcher, calendar, quick settings and context menus
should normally be components in one desktop WebView rather than permanent overlay
WebViews.

## Per-User Storage And Logs

```text
$XDG_RUNTIME_DIR/appmage/framework/       endpoint, sockets, locks, temporary data
$XDG_CONFIG_HOME/appmage/framework/       preferences
$XDG_DATA_HOME/appmage/framework/         durable framework data
$XDG_STATE_HOME/appmage/framework/        restartable state
$XDG_STATE_HOME/appmage/framework/logs/   bounded optional file logs
$XDG_CACHE_HOME/appmage/framework/        disposable generated data
```

The systemd user journal is the primary log sink. Optional files use mode `0600`,
rotation and quotas. Durable data and logs do not belong in the runtime directory.

## Privileged Operations

The per-user runtime never runs as root and never changes UID for an RPC. It sends
typed, fixed action requests to a small root-owned D-Bus service. That service
validates the D-Bus peer UID and polkit authorization before executing a narrowly
defined operation. Arbitrary commands, generic root filesystem calls and client-
supplied identity are prohibited.

## Framework Optimization Plan

1. Add a minimal server entrypoint that imports `AppServer` directly, not the public
   server barrel.
2. Replace all optional `AppServer` static imports with feature-gated dynamic imports.
3. Split lightweight `BaseService`, `BaseRpc`, decorators and validation exports from
   heavyweight server/package exports so OS plugins do not evaluate the full barrel.
4. Do not create command, execution, AI, workflow, bundling or reload managers unless
   explicitly enabled.
5. Make production reload behavior opt-in and disable every watcher in the OS image.
6. Pre-transpile RPCs and prebuild client assets during image construction.
7. Cache discovery manifests at build time instead of globbing the full framework on
   every session start.
8. Add cold-start, idle-PSS and multi-client memory regression tests for the OS profile.
9. Attribute every desktop WebView to a route and remove permanent overlay WebViews.

## Decision Gate

Implement the import/lifecycle reductions first because they benefit every AppBuilder
deployment. Re-measure the per-user OS worker. Keep AppBuilder if it reaches the
100 MiB idle ceiling without compromising security or startup time; otherwise replace
the server side with the measured narrow OS runtime while continuing to reuse the
framework's client component system where useful.

## Recommended Decision: Transitional Bun Mini Runtime

Proceed with an AppMageOS-owned mini framework:

- fork and retain the framework client primitives, reusable components, layout,
  appearance, translation and hotkey systems;
- prebuild all production client assets during image construction;
- replace the generic AppBuilder server with a narrow AppMageOS-owned Bun runtime;
- keep AppBuilder as the upstream/design source while copied code is progressively
  made OS-specific and independently tested.

One `user-session-server` project has two explicit entrypoints:

1. `appmage-gateway`: one minimal system Bun instance serving immutable pre-login assets and
   routing authenticated HTTP/WebSocket connections to the correct user runtime;
2. `appmage-session-runtime`: one unprivileged Bun instance per logged-in user serving
   client files, typed RPC, events, settings and the fixed OS service set.

Retain the existing high-level RPC and event contracts while replacing Socket.IO with
Bun's native WebSocket transport. Client components keep `this.rpc()`, subscriptions
and managed lifecycle semantics. A transport adapter provides request correlation,
typed errors, events, cancellation, reconnect sequence numbers and backpressure. A
temporary server compatibility adapter maps existing `appServer.io` service calls onto
the native topic/event API during migration. The runtime exposes a small compatibility
package for `BaseService`, `BaseRpc`, RPC metadata, validation, logging and context. It
must not re-export the generic framework server barrel.

Expected server-only budgets:

| Runtime | Startup budget | Idle PSS budget |
| --- | ---: | ---: |
| System gateway | <150 ms | 15–30 MiB |
| Per-user Bun runtime | <200 ms | 35–65 MiB |
| One-user server subtotal | — | 50–95 MiB |

These are initial budgets to validate empirically. The measured Express + Socket.IO +
Zod baseline was 34.5 MiB PSS before OS services; the native Bun HTTP/WebSocket baseline
was 16.3 MiB. The large saving comes from removing
the generic 248 MiB framework worker. WebKit remains a separate memory budget. A Rust
rewrite remains an optional later optimization only if the Bun runtime misses its
budget after profiling.

### First Narrow-Runtime Measurement (2026-06-22)

With the new gateway and one session runtime running simultaneously from source on the
development host, `/proc/*/smaps_rollup` reported 32,545 KiB gateway PSS and 50,810 KiB
session PSS: 83,355 KiB combined. The session is within its 65 MiB gate and the combined
server subtotal is within the 50–95 MiB target. Per-process PSS changes when Bun's shared
file-backed pages have no peer process (the gateway alone measured 48,287 KiB), so the
release regression harness must always record both simultaneous-process PSS and anonymous
private memory. This measurement precedes migrated OS services and is a baseline, not the
final parity number.

The gateway serves login before a user runtime exists. After PAM/greetd establishes a
session, systemd starts the runtime under that UID and the runtime owns its sockets. Bun
does not consume systemd `LISTEN_FDS`, so socket activation is deliberately not used. The native
shell injects a signed session capability. The gateway validates it, selects the UID
runtime, and proxies to a user-scoped socket. Lock is a user-session route; login is a
gateway route.

The runtime exits after the last graphical/remote session and client connection for
that UID disappears, with a short idle grace period. This supports local, RDP, VNC and
multiple concurrent sessions without one runtime per window. Durable state is flushed
before exit and never stored in the runtime directory.

Third-party or unusually complex applications may declare an optional isolated
backend worker. Such workers are not part of the base desktop cost and do not enlarge
the trusted core runtime.

### Shared App Host & PTY Decoupling Benchmarks (2026-06-23)

Following the implementation of the standalone `pty-helper` crate and the single-process multi-window `shell --app-host` model, we measured memory PSS on the live VM with the release binary configurations (`opt-level = "s"`):

- **`/usr/bin/shell` (Main Desktop Shell)**: 82.1 MiB PSS
- **`/usr/bin/shell --app-host` (Shared Host with Settings + Terminal)**: 84.7 MiB PSS
- **`/usr/bin/appmage-pty-helper` (PTY Session Helper)**: 0.7 MiB PSS

#### Memory Improvements & Impact
1. **Isolated vs. Shared Window Launching**: Running Settings and Terminal in the shared `--app-host` daemon process combined consumes only **84.7 MiB PSS**. If launched under the previous isolated mode, these two apps would have spawned two distinct processes consuming ~210 MiB PSS combined. This yields a direct saving of **~125 MiB PSS** for just two active built-in apps, scaling for any subsequent built-in windows.
2. **Headless PTY Helper Decoupling**: By extracting PAM and PTY handling out of the graphical GTK/WebKit shell process into a lightweight headless Rust helper, the PTY execution overhead is reduced to a microscopic **714 KiB PSS** per active terminal session, while safely stripping PAM/PTY library linking from the primary graphical shell.
3. **Binary Footprints**:
   - `appmage-pty-helper`: 548 KiB
   - `shell`: 1.8 MiB

### Logged-In Idle CPU Investigation (2026-08-02)

A two-vCPU development VM with one physical desktop session consumed about 35% of one
host core despite having no open application or remote worker. Guest sampling showed
12–16% aggregate CPU across both vCPUs. The largest repeatable process was the per-user
Bun runtime at 5–7%, followed by smaller PipeWire, Wayfire, shell and WebKit costs.

The investigation established these concrete idle-work defects and corrections:

- `OsDesktopPanel` queried a full hardware snapshot every five seconds. Each snapshot
  launched eight commands and rediscovered iwd and BlueZ state. Hardware snapshots are
  now single-flight, cached for ten seconds, and the panel fallback interval is 30
  seconds. Future work must replace the fallback with PipeWire, iwd, BlueZ, power-supply
  and compositor change events.
- An unavailable BlueZ service was activated and logged on every snapshot. Negative
  adapter discovery is now cached for 60 seconds. D-Bus `NameOwnerChanged`,
  `PropertiesChanged` and `ObjectManager` signals remain the production design.
- The development UI controller renewed every surface registration once per second.
  Reconnect still registers immediately, while the metadata lease now renews every 30
  seconds.
- The status-notifier daemon installed two identical five-second timers. Only its
  constructor-owned validation timer remains.
- Desktop clock/world widgets and stopped timers rewrote their DOM every second. They
  now render only when the displayed minute, data, or timer state changes.
- App-only sync updates the writable development `/usr`. When an optional
  subsystem extension is active, sync automatically unmerges it for the copy
  and refreshes it before restarting consumers, so profiling cannot silently
  exercise stale code.

After deploying the effective changes, guest idle fell to roughly 8–10% aggregate CPU
across both vCPUs and repeated BlueZ activation stopped. A controlled test with only
`appmage-desktop-shell.service` stopped reduced the Bun process from 3–5% to 0–2%, so
the remaining runtime cost is client-traffic-driven rather than an intrinsic Bun idle
loop. Before beta, add per-connection counters for RPCs, events and bytes, identify the
remaining message source, and enforce an idle regression gate with the shell connected.

Idle-path requirements:

1. No hardware command may be spawned periodically when an equivalent native signal is
   available.
2. Polling fallbacks must be single-flight, cached, visibility-aware and bounded to a
   documented minimum interval.
3. UI surfaces must not mutate DOM when their rendered value is unchanged.
4. The performance harness must record guest aggregate CPU, Bun CPU, WebKit CPU, RPC and
   event rates, and host hypervisor CPU after a fixed settling period.
