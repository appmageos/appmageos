---
schemaVersion: 1
id: architecture/specs/session-end
title: "Session end: busy work at logout, restart and shutdown"
description: A logout, restart or shutdown shows one dialog listing unsaved work, programs in terminals and busy work by app (Cancel, Save, Do it anyway, When these finish); shutdowns from elsewhere wait briefly on a logind delay inhibitor.
guide: architecture
version: 0.1.0
created: 2026-12-06T15:30:00.000Z
updated: 2026-12-25T00:30:00.000Z
tags: [session, shutdown, logind, assistant, lifecycle]
links: [architecture/specs/assistant-durable-jobs-and-notification-router]
last_updated: 2026-12-25
maturity: preview
---
# Session end: busy work at logout, restart and shutdown

Nothing busy is cut off without the person knowing. Log out, restart and shut down ask **one**
question about everything that is open: unsaved work, programs running in terminals, running
virtual machines and other busy work. Never several questions in a row.

- **One service:** `SessionEndService` + `SessionEndRpc` (system-ui-server). Pure logic in
  `src/server/desktop/SessionEnd.js` (`ActivityRegistry`, `EndScheduler`, `ShutdownInhibitor`).
  - Activity: `{id, app, label, kind: resumes|interrupts|unsaved, policy: resume|save|lost, eta?, ttlMs?, review?}`.
  - Released when done (`done`/`failed`); expires when the owner connection closes (RPC
    registrations are bound to the socket) or when its lease (`ttlMs`) is not renewed.
  - In-process owners: `trackActivity(appServer, activity, fn)` (`src/server/desktop/trackActivity.js`).
  - Kept small on purpose: it becomes the app SDK's lifecycle "before-close".
- **The gate:** `DesktopSessionService.requestAction` (UI, shortcuts, `DesktopSessionRpc`,
  `SystemRpc.powerOff/reboot`) asks `SessionEndService.begin()`. Nothing registered and
  nothing running in a terminal or virtual machine: proceeds, no dialog. Otherwise returns `SESSION_END_BUSY` and emits `session-end:confirm`; one desktop
  surface claims it (`SessionEndPrompt`, desktop-shell) and shows the grouped list.
  - Cancel: nothing happens (logind/uwsm never called). Save and restart (log out, shut down): every
    window saves first, see below. Restart anyway: performs. When these finish: offered when
    something in the list finishes by itself; optional time limit (15 min to 2 h).
  - Asked again only for something that was not in the dialog: unsaved work or a program that turned
    up while it was open, or work that could not be saved.
  - Pressed again while the dialog is open: the same request. A dialog that went away with its page
    can be claimed again.
  - The Assistant gets the same list, never answers the dialog (`decide` refused inside a
    job grant), and cannot close an app over its unsaved work: `DesktopWindowRpc.windowAction` close
    from a job makes a reviewable window ask the person and returns `UNSAVED_WORK` with
    `asked: true`; other `unsaved` activities refuse it outright.
- **Programs in terminals** are looked up when the question is about to be asked
  (`PtySessionService.runningPrograms`; what counts is in the Terminal's guide, "Closing a tab or
  window"). All of the person's terminals count, also tabs kept until log out: the session ends them.
  When the system cannot tell within 3 s, it asks. "When these finish" waits for them and looks every
  5 s; one started later is asked about when the time has come.
- **Virtual machines** are looked up then too, for a restart or shutdown (a log out leaves them
  running). Incus itself is asked, so one started without the Machines app counts. Incus shuts
  them down with the computer and cuts off one that takes longer than its time limit
  (`boot.host_shutdown_timeout`, 30 s unless set); a throwaway one is deleted, and the dialog says
  so (`erased: true`). "When these finish" waits until they are off. An account that may not use
  virtual machines is not asked. System containers are not listed.
- **Another signed-in person's work** counts for a restart or shutdown, which end every session. Sessions tell each other
  nothing; logind's list of locks does (`othersHaveWork`): our shutdown lock (below), held by a person's account other
  than one's own. The name on a lock alone proves nothing, and a list or lock that can't be read counts as work. The
  dialog says "Another person is signed in and has unsaved work", never who or what, and the person may go on. "When
  these finish" doesn't wait for it: it asks when the time comes. The login screen can't show this dialog and doesn't warn.
- **From far away** (a restart, shutdown, log out or switch user from the portal) nobody sees a question, so Root1 decides
  (`remote_sessions._refuse_over_work`): it refuses all four while any person's session holds that lock, and a restart or
  shutdown also during an update and while a program blocks shutdown at logind (an addition: logind would refuse it
  anyway, but only after the portal was told that it is done). The job fails with `UNSAVED_WORK`, `UPDATE_RUNNING` or `SHUTDOWN_HELD` and a sentence. The refusal
  ends with the lock, which goes with the program that holds it. An accepted restart starts 3 s later, so that the answer
  gets out first.
- **Limits of both:** only what apps report counts, and the lock is taken a second after the work begins. If logind
  refuses the lock, that person's work isn't seen; the next work asks for it again.
- **Unsaved documents.** A window with unsaved work registers one activity (`kind: unsaved, review:
  true`, label = the document names; `UnsavedWorkGuard`). When the person chooses to save:
  - `session-end:review {requestId, activityId, action}` goes to one window at a time. It saves
    without a question, except for the name of a document that never had one, and answers with
    `SessionEndRpc.reviewed` (`asking`, then `settled`, `declined` or `cancelled`), over its own connection and
    never from a job;
  - `leaving` comes in between when the window's own close question was still open and ended with
    closing it (Save or Don't Save). From then on a window that is gone counts as settled, not as a
    crash. One that stays answers `cancelled` after 3 s; no answer within 10 s cancels too;
  - `cancelled` (a failed save, work given up in a window that stays, a crash while saving, or no answer in 10 min)
    cancels the whole request. A notification says why in one sentence that names the app ("The restart
    was stopped: Chat still has unsaved work."), or that its window closed before its work was saved;
    it is critical and pops up also over the app that it names, so a focus mode or the window in front
    doesn't hide it, and it goes when a new log out, restart or shutdown begins. A failed save is also explained in the window;
  - `declined` cancels it too, without a notification: the person themselves cancelled the file name or
    the Browser's question about a page (Cancel, Escape, the cross). A dialog that could not be shown,
    ran out or lost its window is `cancelled`: they are told;
  - a window that does not say `asking` within 5 s, or whose work is still unsaved after three saves,
    is asked about again as work that will be lost, without the Save button.
- **An installed app's unsaved work** is named in the usual dialog as work that will be lost; the
  person can cancel and save it in the app. The app does not save here itself, so it cannot hold up a
  restart (an addition: the Save button is only for the system's apps). Its window
  reports through the SDK's app shell with `SessionEndRpc.appUnsaved {appId, windowId, label}`
  (permission `own-data`: only for itself; at most 20 windows an app). It is a ten-minute lease renewed
  every minute, because an app's page has no connection of its own; the activity carries
  `openWindow: true`. The Assistant closing such a window leaves the question to the window.
- **An update's restart** (`OSUpdateService.applyNow`) goes through `begin("reboot")` too and applies
  the update only after the answer (`{accepted: false, code}` until then).
- An open document, also an installed app's, never holds up "when these finish": it is asked about when the time comes.
- **When these finish** (`EndScheduler`): waits for the activities registered when it was set;
  new ones don't delay it unless `unsaved` (then it asks again, never auto-fires over unsaved
  work); optional deadline; a 60 s notice with Cancel before it fires; failed activities count
  as done and are named in the notice. Stored in `session-end-schedule.json` (user config dir),
  restored after a session-runtime restart (starts over as waiting, 30 s for owners to
  re-register). Persistent indicator notification ("Restart scheduled after 2 tasks") with
  Cancel. The Assistant can set and cancel it (`SessionEndRpc.schedule/cancelSchedule`).
- **Shutdowns from elsewhere** (power button, `systemctl`): while activities exist, a logind
  **delay** inhibitor is held (`systemd-inhibit --mode=delay`, never block; logind waits at
  most `InhibitDelayMaxSec`, 15 s here). Taken once work has been busy for 1 s and kept 30 s after the last
  activity ends, so a short Assistant turn spawns nothing (spawning `systemd-inhibit` measured
  ~1 ms p50 / 2-4 ms p95 on the dev VM). On `PrepareForShutdown(true)` owners get
  `session-end:preparing` (windows also get it, with half a second for all, before a log out, restart or shutdown from the
  desktop and before an update's restart, but not surely before one from outside: `lastChanges()`, for what a timer would have saved; and `onPrepare` hooks, 2.5 s budget), then the lock is released.

## On a locked screen

Requirement: nobody loses work because somebody else stands at the lock screen. While the screen is locked, or when
the lock screen asks, `DesktopSessionService.requestAction` does a logout, restart or shutdown only when every
question in `desktop/LockedExit.js` is answered with no, whoever asks (the page, a key, the Assistant, a phone):

- a registered activity, a task of this session (copies, downloads), a Root1 job, an update being written, an
  installation, a call, a recording, a connected remote session, a running machine or Box
- a plugged-in disk that needs longer than 4 s for its last data, or did not take it: the data is written first
- an open window, except those of our own apps that keep nothing unsaved (`NOTHING_TO_LOSE`). A program that can't
  tell us counts as unsaved: Linux, Wine and Android programs, and our editors until they register their documents.
  The compositor names the shell for all windows of our own apps, so there the app is read from what the shell writes
  behind the title the window has now, never from a remembered or guessed app; a window of the shell without it counts as
  unsaved
- for a restart or shutdown also: another signed-in account, another session of the same person (SSH, a text console),
  and a program that holds the shutdown at logind

A question without an answer within 5 s counts as yes. The answer is always the same sentence; the reason is in the
journal. A lock state nobody can tell counts as locked, and a switch that can't be read as off. There is no "do it
anyway": a question left open under the lock is answered after unlocking, and no new schedule is taken (cancelling one
is). A restart the person had scheduled before locking ("when these finish") still happens. A program without a window that never registered
anything is not noticed.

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
`desktop-shell/tests/session-end-prompt.test.js`, `tests/root1/test_console_actions.py`, `system-ui-server/tests/unsaved-work-guard.test.js`.
