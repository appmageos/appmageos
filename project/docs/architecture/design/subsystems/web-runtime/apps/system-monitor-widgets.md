---
title: System Monitor Widgets
description: Configurable desktop and panel consumers of the shared system telemetry stream.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# System Monitor Widgets

The desktop System Status widget and panel System Monitor applet are lightweight
views over `SystemMetricsService`; neither owns a sampler or launches commands.
The shared backend selects one bounded cadence even when Task Manager and both
surfaces are open.

The desktop widget is installed through the normal widget gallery, can be
resized, and exposes CPU, memory, pressure, load, uptime, and health. Its
Properties surface controls which metrics are visible. It subscribes only while
a System Status or System Graphs widget exists on the active workspace. System
Status uses a responsive card grid and renders a shape-compatible skeleton
until its first snapshot, avoiding both unstyled inline rows and a legacy
placeholder flash.

System Graphs is the denser historical surface. It presents CPU, memory, disk
read/write, network receive/transmit, GPU capability, and filesystem capacity,
including available disk space. It uses the same reusable retained Canvas adapter
as Task Manager, updates existing chart instances, and receives the history
already retained by `SystemMetricsService`; it neither retains a second history
nor owns a sampling timer. Missing GPU or storage interfaces are labelled
unavailable instead of being estimated.

The panel applet is available in Settings → Dock & Panel for custom layouts.
Clicking it raises the singleton Task Manager. Right-click opens Properties,
where users choose CPU, memory, load, or resource pressure and a 1, 2, or 5
second presentation cadence. Right-click is sent through
`DesktopWindowRpc.requestContextMenu` and the normal fullscreen OS context-menu
overlay. A request-correlated `desktop-context-menu-click` action returns
Properties to the originating applet, so the menu works identically on the
local desktop, private remote sessions, and shadow sessions. Either surface,
both, or neither may be used.

Subscriptions use unique consumer IDs, renew before the service TTL, detach
event listeners on destruction, and explicitly unsubscribe. The shared schema
now also carries disk, network, GPU, thermal, fan, power, and battery telemetry
for Task Manager and future widget/applet presentations. Any new presentation
must consume those snapshots and must not introduce UI-local polling loops.

## One resource monitor

Rule (2026-12-17): CPU, memory, processes, disk I/O **and storage** are measured in one
place, `SystemMetricsService` in system-ui-server, and every consumer reads it there: the panel
applets, the desktop widget, Resources (Task Manager), the remote-desktop heartbeat
(`AgentConnectionService`, OSPortal machine view), Settings › Storage (`DiskService.getStorageCategories`),
the low-space notification and the Assistant (`SystemRpc.getSystemPerformance`). No consumer keeps
its own `/proc` or `statfs` reader.

The machine agent has no session and holds its own instance with `summaryOnly`: a heartbeat or `get-status`
reads the summary and the data pool, and nothing runs between two questions (no timers, no `udevadm`
monitor, no sensors, no other volumes, no process list).

**Storage model** (`helpers/storage-space.js`, `StorageMonitor`, owned by the service):

- Volumes: the data pool at `/var` first (where homes, apps, Boxes and caches live; on installed
  images `/` is the read-only EROFS root and is never what "disk space" means), the ESP when it is
  really mounted (`vfat` at `/efi`, `/boot` or `/boot/efi`; an autofs point is never touched), local
  drives under `/run/media`, `/media`, `/mnt` (`removable`), and network/cloud mounts (`remote`:
  rclone, sshfs, NFS, SMB). Each has `totalBytes`, `usedBytes = total − available` and
  `availableBytes` (what this account can write).
- Measured with async `statfs` every 30 s, always (not only while someone watches), and on demand
  (`getStorage({maxAgeMs})`). A remote mount that does not answer within 2 s is reported stale and
  is not asked again while that statfs is still pending.
- Pushed: `system-storage-changed` (socket) and `onStorage(listener)` (server) only when a volume
  appears or goes, the low state flips, or free space moves by more than max(64 MiB, 0.5 %).
  `system-metrics-snapshot` carries `storage` and `summary.disk` (the data pool's capacity next to
  the disk I/O rates).

**One low-space threshold**: low when available space is under min(2 GiB, 5 % of the volume).
`LOW_SPACE_FLOOR_BYTES`/`LOW_SPACE_FRACTION` in `storage-space.js` and
`LOW_SPACE_FLOOR`/`LOW_SPACE_FRACTION` in `appmage_cache_policy.py` (the root-side cache valve,
which the platform `disk.varSpace` leaf also calls) are the same; `storage-one-monitor.test.js`
fails when they differ. The one low-disk notice (`desktop/LowSpaceNotice.js`) follows the model:
shown once when the data pool becomes low, taken away when it is not. The cache-cleared notice is
a different event (the valve acted) and stays separate.

**Point-of-use checks**: a write that needs room at one exact path measures it just before writing
with `freeSpaceAt(path)` from the same module (`@appmage/app-sdk/server` or, for hardened daemons,
`@appmage/app-sdk/storage`): App Center install targets, Box admission (per open directory fd),
uploads, SQLite `VACUUM`, live-media download verdicts and the installer's live-space line. These
are admission checks, not monitoring, and never keep their own statfs arithmetic.
