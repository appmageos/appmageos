---
schemaVersion: 1
id: architecture/specs/session-end
title: "Session end: busy work at logout, restart and shutdown"
description: Apps and services register busy work; a logout, restart or shutdown shows one dialog listing it by app (Cancel, Do it anyway, When these finish); shutdowns from elsewhere wait briefly on a logind delay inhibitor.
guide: architecture
version: 0.1.0
created: 2026-12-06T15:30:00.000Z
updated: 2026-12-06T15:30:00.000Z
tags: [session, shutdown, logind, assistant, lifecycle]
links: [architecture/specs/assistant-durable-jobs-and-notification-router]
last_updated: 2026-12-06
maturity: preview
---
# Session end: busy work at logout, restart and shutdown

Nothing busy is cut off without the person knowing.

- **One service:** `SessionEndService` + `SessionEndRpc` (system-ui-server). Pure logic in
  `src/server/desktop/SessionEnd.js` (`ActivityRegistry`, `EndScheduler`, `ShutdownInhibitor`).
  - Activity: `{id, app, label, kind: resumes|interrupts|unsaved, policy: resume|save|lost, eta?, ttlMs?}`.
  - Released when done (`done`/`failed`); expires when the owner connection closes (RPC
    registrations are bound to the socket) or when its lease (`ttlMs`) is not renewed.
  - In-process owners: `trackActivity(appServer, activity, fn)` (`src/server/desktop/trackActivity.js`).
  - Kept small on purpose: it becomes the app SDK's lifecycle "before-close".
- **The gate:** `DesktopSessionService.requestAction` (UI, shortcuts, `DesktopSessionRpc`,
  `SystemRpc.powerOff/reboot`) asks `SessionEndService.begin()`. Nothing registered: proceeds,
  no dialog. Otherwise returns `SESSION_END_BUSY` and emits `session-end:confirm`; one desktop
  surface claims it (`SessionEndPrompt`, desktop-shell) and shows the grouped list.
  - Cancel: nothing happens (logind/uwsm never called). Do it anyway: performs. When these
    finish: optional time limit (15 min to 2 h).
  - The Assistant gets the same list, never answers the dialog (`decide` refused inside a
    job grant), and cannot close an app with `unsaved` activities (`DesktopWindowRpc.windowAction`
    close from a job returns `UNSAVED_WORK`).
- **When these finish** (`EndScheduler`): waits for the activities registered when it was set;
  new ones don't delay it unless `unsaved` (then it asks again, never auto-fires over unsaved
  work); optional deadline; a 60 s notice with Cancel before it fires; failed activities count
  as done and are named in the notice. Stored in `session-end-schedule.json` (user config dir),
  restored after a session-runtime restart (starts over as waiting, 30 s for owners to
  re-register). Persistent indicator notification ("Restart scheduled after 2 tasks") with
  Cancel. The Assistant can set and cancel it (`SessionEndRpc.schedule/cancelSchedule`).
- **Shutdowns from elsewhere** (power button, `systemctl`): while activities exist, a logind
  **delay** inhibitor is held (`systemd-inhibit --mode=delay`, never block; logind waits at
  most `InhibitDelayMaxSec`, 5 s by default). Taken once work has been busy for 1 s and kept 30 s after the last
  activity ends, so a short Assistant turn spawns nothing (spawning `systemd-inhibit` measured
  ~1 ms p50 / 2-4 ms p95 on the dev VM). On `PrepareForShutdown(true)` owners get
  `session-end:preparing` (and `onPrepare` hooks, 2.5 s budget), then the lock is released.

## Dialog transport notes (found live, 2026-12-06)

- The dialog is a `choice` request through `AppMageDialog` (shell `bridge.rs`): it returns the
  chosen action's `value` (or the select's value) as a string and `null` for Cancel or close.
  It auto-cancels after 30 s (`REQUEST_TIMEOUT_MS` in the bridge), which is the safe default:
  nothing happens. `SessionEndPrompt.chosen()` reads both shapes.
- A centered dialog from the desktop surface needs no window to anchor to:
  `DesktopWindowService.openTransientSurface` no longer fails with
  `TRANSIENT_SOURCE_WINDOW_NOT_FOUND` for `placement: "center"` when no app window is focused
  (before, it fell back to the native, unautomatable dialog).
- A transient with a deadline now closes at it (`_armTransientExpiry`); before, expiry was
  checked only when the window list changed, so a timed-out modal stayed active and later
  dialogs queued behind it unseen.

## Tests

`system-ui-server/tests/session-end.test.js`, `transient-surfaces.test.js`,
`desktop-shell/tests/session-end-prompt.test.js`.
