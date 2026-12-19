---
title: Task Manager and Central System Telemetry
description: Demand-driven system sampling and the application-first Task Manager that consumes it.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-08-16
maturity: preview
---

# Task Manager and Central System Telemetry

## Purpose

AppMageOS collects resource state once per user session and shares it with Task
Manager, desktop widgets, panel applets, automation, and optional analytics.
This replaces each UI spawning `ps` and rebuilding tables on its own cadence.

## Runtime design

`SystemMetricsService` runs inside the existing Bun-based
`user-session-server@<uid>.service`. It reads `/proc/stat`, `/proc/meminfo`,
`/proc/loadavg`, `/proc/uptime`, `/proc/diskstats`, `/proc/net/dev`,
pressure-stall information, and the current user's `/proc/<pid>` records. It
never shells out to `ps` or `top`.

Consumers renew a named subscription through `SystemRpc`. The service samples
at the fastest requested bounded interval, never overlaps samples, retains 120
summary points, and stops its timer when no live subscribers remain. Summary
metrics follow the fastest subscriber while process inventory is capped at one
scan every three seconds. GPU data is refreshed at most every two seconds and
hardware sensors at most every ten seconds. Those sysfs reads run as independent
asynchronous, non-overlapping slow lanes: neither is awaited by the core
sampler, so a firmware-backed sensor cannot delay CPU, memory, disk, or network
delivery. Process
identity is `(pid,starttime)` so PID reuse cannot corrupt deltas. Command lines
are cached; process enumeration occurs only when at least one consumer asks for
it. One sequenced `system-metrics-snapshot` event fans out through the existing
session transport.

The target budget on normal desktop workloads is below 2 ms for summary-only
samples and at most 1% of one CPU core over time at the default Task Manager
cadence, including the three-second process scan. Sampler elapsed, average, maximum, and subscriber
count are included in local diagnostic snapshots so regressions are measurable.

The summary schema includes aggregate and per-core CPU use, memory and swap,
filesystem capacity, block-device throughput and active time, network receive
and transmit throughput, DRM GPU capability data, temperatures, fan speed,
power sensors, and battery state. Missing kernel or driver interfaces produce
an explicit unavailable state; the service never guesses values or loads
drivers merely to obtain telemetry.

## Task Manager UI

`OsTaskManagerApp` defaults to an application-grouped Overview. Applications
and Processes use retained keyed rows rather than replacing whole tables;
updates are coalesced to an animation frame. Services and Startup are loaded
only when selected or manually refreshed. The inspector separates selection
from destructive actions, and process termination validates a small signal
allowlist before using `process.kill()` without a shell.

Only the active Task Manager page is patched on a metrics event. Performance
provides unified and logical-processor CPU histories plus memory, disk, network,
GPU, and available hardware sensor views. List pages have one scrolling owner:
the table viewport. Processes and Services default to the current user's
inventory. Their shared shield control requests the `system.monitor.all`
elevation scope before widening process enumeration or querying the system
service manager. Controlling another user's process additionally uses the typed
`org.appmage.Root1.KillProcess(pid,signal)` D-Bus method through the Rust session
agent and polkit. Only a positive PID and the fixed signal allowlist are
accepted; no `sudo`, shell, or arbitrary command capability is involved.

Telemetry histories use the reusable retained `OsTelemetryChart` Canvas 2D
adapter. It deliberately has no animation, cursor, axes, legend, locale, or
module-loader dependency for these compact live charts. An existing canvas is
redrawn rather than reconstructed, charts are updated only while their page is
active, and every canvas is removed with its owning component. The adapter is
the single integration point for Task Manager and widgets, keeping rendering
work out of the sampler and avoiding any additional polling loop.

Sortable table headers expose their current direction through the standard
`aria-sort` attribute and a visible directional marker. Selecting a different
column moves the marker; selecting the active column toggles ascending and
descending order. Sorting remains a local view operation and never changes the
sampling cadence.

Navigation badges expose live application, process, service, and startup-entry
counts. Applications merge process groups with the existing compositor window
event stream, so AppMage component apps appear individually with registry icons
and window counts. Their CPU and memory are labelled **Shared runtime**; the
aggregate remains assigned to AppMage Desktop rather than inventing per-window
attribution.

Application grouping prefers AppMage runtime identities, Windows and Android
runtime identities, Flatpak application scopes, meaningful leaf systemd units,
and finally executable identity for transient launcher units. This prevents
native Firefox processes from collapsing into `user@<uid>.service` and gives
Flatpak applications a stable application-level row.

Waydroid observation is passive. When enabled and running, its host-side
processes can be identified and included in the Android aggregate without
starting or thawing the container. Package-level PSS may later be queried on
demand, but continuous `waydroid shell`/`dumpsys` polling is prohibited. Exact
per-package GPU and network attribution are not claimed without a future
accounting facility that can prove those boundaries.

Task Manager is registered with `launchPolicy: singleton`. Reopening it raises
the stable native window. The same reusable policy applies to Settings and App
Center; apps that genuinely support multiple documents/windows use another
policy.

## Remote analytics boundary

Remote monitoring is a downstream, asynchronous adapter, never part of the
sampling loop. It is disabled by default, explicitly opt-in, rate-limited,
bounded, and aggregate-first. Normal analytics may include health, CPU, memory,
load, pressure, and sampler quality. PIDs, command lines, usernames, paths, and
per-process records must not leave the device. A future diagnostic mode that
needs more data requires separate consent, retention, authentication, and threat
model documentation. Network failure must never delay local sampling or UI.

## Validation

- Parser and lifecycle tests cover spaced process names, stable identity,
  native Firefox and Flatpak classification, kernel disk/network counters,
  bounded history, demand-driven timers, non-overlap, and the requirement that
  a pending hardware read cannot delay a core sample.
- A regression test rejects `ps`, background polling, and whole-table refreshes.
- Live validation must check sampler telemetry and Task Manager behavior in the
  development VM before this design is considered stable.
