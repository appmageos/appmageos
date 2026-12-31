---
title: Session Service Performance Profiling and Bisection
description: Platform architecture and operational guide for automated session server CPU, memory, and I/O telemetry, performance regression bisection, and background service optimization.
guide: architecture
version: 0.1.0
last_updated: 2026-12-28
maturity: preview
---

# Session Service Performance Profiling and Bisection

## 1. Overview & Core Contracts

In AppMageOS, the per-user runtime daemon (`user-session-server@<uid>.service`) hosts all background session services, RPC surfaces, online account sync workers, and platform adapters inside a unified Bun process (`bun-avx2`).

Because this process runs continuously across the entire user session, **strict resource governance is mandatory**:
- **Idle CPU Floor**: When the system is idle with no active user interactions, `user-session-server` CPU utilization must stay **$\le 2.0\%$** total across all 40+ registered services.
- **Individual Service Ceiling**: No single background service may consume more than **$1.0\%$ idle CPU**. Any service exceeding $3.0\%$ idle CPU is flagged as an active regression.
- **Zero Busy Polling**: Polling timers (`setInterval`) must never be scheduled with sub-minute intervals for non-interactive tasks. Long-lived background pollers (e.g. token expiries, periodic account sync) must use $\ge 10\text{--}30$ minute intervals with unref handles (`timer.unref()`).
- **Atomic SQLite Transactions**: All bulk inserts/updates to session databases (`contacts.db`, `mail.db`, `chat.db`) must be wrapped inside atomic `transaction(fn)` blocks. In `bun:sqlite`, unbatched queries execute as separate autocommit transactions, triggering high-frequency `fsync` syscalls and massive I/O spikes.

- **One system bus connection for calls**: ask the system bus through `systemInterface()` (`system-ui-server/src/server/helpers/system-bus.js`), never through a `dbus.systemBus()` of your own. It shares one connection, gives every call a time limit, fails waiting calls when the bus goes away and connects again at the next call. Signals are watched over the same connection with `watchSystemSignal()`, which starts again by itself after the bus was lost.
- **A connection of its own is held, not opened**: a service that exports an object (the Wi-Fi and Bluetooth agents) or watches many signals for its whole life uses `holdBus(open, setup)` from the same file, on the system bus or the session bus. It always listens for errors (a connection without a listener ends the whole server when the bus goes away), and after a loss it opens a new connection and runs `setup` again: export, match rules, and one read of the current state, because signals sent in between are gone. A caller that opens again at its next use takes `openBus()`. `tests/system-bus-connections.test.js` fails on a bus opened anywhere else.

### Why bus connections are counted

dbus-broker allows one account 4,096 open files on the system bus, shared by everything that account runs. On a test laptop (2026-12-17) the panel asked every 15 seconds whether Suspend is available, and each answer left a connection open. After 16.9 hours the allowance was used up: Root1 calls from the session failed and the panel's status timed out. When a new pointer device was then added, the bus could not deliver logind's answer and disconnected the compositor, which used a full CPU core from then on and could open no new input device.

The compositor does not recover by itself. libseat 0.9.3 ignores the error that `sd_bus_process()` returns once the connection is gone (`libseat/backend/logind.c`, `dispatch_and_execute`), so wlroots sees success while the dead socket stays readable, and its event loop never sleeps. This reading comes from the source and the process state; it was not traced live. Only a new login gives the compositor a new connection.

`just session-leaks --instance <name> [--minutes 30]` checks a machine for this, read-only: connections and open files of each session server now and their growth over the window, what is left of the account's allowance, and a compositor that never sleeps. Run it on a machine that has been signed in for hours. Results are kept in `.runtime/session-leaks/`.

---

## 2. Architecture & Tooling

The performance profiling system consists of two tightly coupled components:

1. **Host/Guest Profiler Script**: `scripts/profile-session-services.py`
   - Inspects `/proc/<pid>/stat`, `/proc/<pid>/io`, and `/proc/<pid>/task` to measure precise CPU percentage, resident memory (RSS), thread counts, and byte/syscall read/write rates.
   - Parses the active session service registry at `subsystems/web-runtime/apps/user-session-server/src/session/services.js`.
   - Supports live metrics measurement, single-service isolation, multi-service sandboxing, and automated binary search bisection.
   - Automatically resolves inter-service dependencies and guarantees complete restoration of the original service registry via `try...finally` safety blocks.

2. **Just Command Runner Integration**: `Justfile`
   - Exposes `just profile-session-services <command>` for zero-friction invocation from host or CI environments against the active Dev VM or hardware instance.

---

## 3. Command Reference & Usage Workflows

### Live Session Telemetry (`measure`)
Samples the active `user-session-server` process over a configurable duration:

```bash
# Sample live metrics over default 5 seconds
just profile-session-services measure

# Sample over 10 seconds for settling analysis
just profile-session-services measure --duration 10.0
```

**Output Telemetry:**
```
=== user-session-server Performance (PID 24081) ===
CPU Utilization: 2.0% over 5.0s
Resident Memory: 135.6 MB
I/O Read Rate:   1.4 KB/s (11.4 reads/s)
I/O Write Rate:  0.0 KB/s (2.6 writes/s)
Thread Count:    18
```

---

### Automated Service Bisection (`bisect`)
Runs automated isolation passes across all 40+ plugin services, benchmarking each against the core foundation baseline (`OSIdentityService`, `OSConfigurationService`, `KeyringService`, etc.):

```bash
just profile-session-services bisect
```

**Diagnostic Execution Protocol:**
1. Establishes the **Core Baseline** (Core services only).
2. For each registered plugin service:
   - Resolves known dependency prerequisites (e.g. `UnifiedContactsService` $\rightarrow$ `UserAccountService`).
   - Restarts `user-session-server@1000.service`.
   - Samples `/proc/<pid>/stat` over a 3.5-second settling window.
   - Evaluates against the $\le 3.0\%$ threshold and flags regressions (`[✓ OK]` vs `[⚠️ HIGH]`).
3. Automatically resets and restores all services to active state.

**Example Bisection Report:**
```
Bisecting 40 plugin services against core baseline...
1. Core baseline: 1.0% CPU
  - DesktopAppRegistryService      ->  0.86% CPU  [✓ OK]
  - DesktopSessionService          ->  0.86% CPU  [✓ OK]
  - DesktopWindowService           ->  1.14% CPU  [✓ OK]
  - DesktopShortcutService         ->  0.57% CPU  [✓ OK]
  - AppMageCompositorService       ->  1.14% CPU  [✓ OK]
  - IconService                    ->  0.86% CPU  [✓ OK]
  - PtySessionService              ->  0.57% CPU  [✓ OK]
  - WallpaperService               ->  0.86% CPU  [✓ OK]
  - FileManagerService             ->  2.00% CPU  [✓ OK]
  - TaskRunnerService              ->  1.14% CPU  [✓ OK]
  - SystemMetricsService           ->  0.86% CPU  [✓ OK]
  - MemoryPressureService          ->  1.43% CPU  [✓ OK]
  - SubsystemService               ->  0.86% CPU  [✓ OK]
  - AppCenterService               ->  1.43% CPU  [✓ OK]
  - HomedUserService               ->  0.86% CPU  [✓ OK]
  - InstallerService               ->  1.14% CPU  [✓ OK]
  - UiControllerService            ->  1.43% CPU  [✓ OK]
  - BrowserControllerService       ->  1.14% CPU  [✓ OK]
  - NetworkService                 ->  1.14% CPU  [✓ OK]
  - BluetoothService               ->  1.14% CPU  [✓ OK]
  - ThemeService                   ->  0.86% CPU  [✓ OK]
  - Root1ClientService             ->  0.86% CPU  [✓ OK]
  - RootJobService                 ->  1.14% CPU  [✓ OK]
  - PlatformCapabilityService      ->  0.86% CPU  [✓ OK]
  - StorageAccountService          ->  0.86% CPU  [✓ OK]
  - RootInteractionService         ->  0.86% CPU  [✓ OK]
  - SecurityService                ->  0.57% CPU  [✓ OK]
  - FirewallService                ->  0.57% CPU  [✓ OK]
  - DiskService                    ->  0.86% CPU  [✓ OK]
  - SystemBusSettingsService       ->  0.86% CPU  [✓ OK]
  - UserAccountService             ->  0.86% CPU  [✓ OK]
  - WhatsAppBridgeManager          ->  1.71% CPU  [✓ OK]
  - UnifiedMailService             ->  1.14% CPU  [✓ OK]
  - UnifiedCalendarService         ->  0.86% CPU  [✓ OK]
  - UnifiedContactsService         ->  1.14% CPU  [✓ OK]
  - UnifiedChatService             ->  0.86% CPU  [✓ OK]
  - OSSupernet                     ->  0.57% CPU  [✓ OK]
  - AgentConnectionService         ->  0.86% CPU  [✓ OK]
  - RemoteSessionService           ->  0.86% CPU  [✓ OK]

=== Bisection Complete ===
All individual services passed idle baseline.
```

---

### Targeted Service Isolation (`isolate`)
Enables only the specified services alongside the core foundation, allowing engineers to profile suspect interactions in isolation:

```bash
just profile-session-services isolate WhatsAppBridgeManager UnifiedContactsService
```

---

### Full Reset (`reset`)
Restores every service to active in `services.js` and cleanly restarts `user-session-server`:

```bash
just profile-session-services reset
```

---

## 4. Best Practices for Background Service Development

When authoring or modifying any backend service in `subsystems/web-runtime/apps/system-ui-server/src/server/services/`:

1. **Defer Initial Sync on Server Start**:
   Never initiate synchronous heavy sync, remote REST/OAuth fetches, or DB re-aggregations inside `onServerStart()`. Allow desktop boot, window initialization, and compositor ready states to settle first:
   ```javascript
   // Recommended: 2-3 minute initial delay
   this._initialSyncTimer = setTimeout(() => this.syncAll(), 120_000);
   this._initialSyncTimer?.unref?.();
   ```

2. **Wrap Bulk DB Operations in `transaction(fn)`**:
   ```javascript
   // Good: Single atomic transaction (sub-millisecond execution)
   this.sqliteDb.transaction(() => {
     for (const item of items) {
       stmt.run(item);
     }
   });
   ```

3. **Break Feedback Loops on External Daemons**:
   When receiving push events from external bridges (e.g. WhatsApp, Signal, IMAP IDLE), throttle event listeners with debouncing ($\ge 5\text{--}10\text{s}$) and enforce cooldown periods before scheduling downstream sync cycles.

## System setting: huge memory pages on request

`/usr/lib/tmpfiles.d/appmage-memory.conf` sets transparent huge pages to `madvise`: a program gets them only when it
asks, as QEMU does. The kernel's default, `always`, rounds every program's memory up to 2 MB pieces. Measured on a laptop
with 8 GB, same build, two minutes after a restart with one person signed in:

| | `always` | `madvise` |
|---|---|---|
| Available memory | 5,217 MiB | 5,475 MiB |
| Anonymous memory of all programs | 1,064 MiB | 954 MiB |
| Of it in huge pages | 124 MiB | 0 |
