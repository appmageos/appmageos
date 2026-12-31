---
schemaVersion: 1
id: architecture/specs/terminal-app-agent-control
title: Terminal App Agent Control
description: Terminal package component commands/state, privacy, shared PTY lifecycle and explicit qualification gaps.
guide: architecture
version: 0.2.0
created: 2026-10-03T23:46:53.268Z
updated: 2026-10-04T12:00:00.000Z
tags:
  - agent-control
  - built-in-apps
  - terminal
links:
  - architecture/specs/built-in-app-agent-manifest
  - architecture/specs/calculator-app-agent-control
last_updated: 2026-12-23
maturity: preview
document_stage: draft
---

# Terminal App Agent Control

## Status

Current package migration proof (2026-10-14): 70 package/shared PTY tests and
77 affected Text Editor/drawer tests pass. Installed default/1000 basic scenario
passed for window `terminal-test-c43fbd38-ded6-4e02-aac3-0c8a9cb09fb2`, controller
`3195375d-503a-4a79-acde-c57f56a013bb`, generation 1, after cleanup. Fourteen jobs
are covered; human clipboard copy/paste, restore/renderer and release-wide
qualification remain separate. The shared bounded input/output policy is now
TerminalSessionAccess (SDK), also used by Text Editor; no app-private dependency
or duplicated shell authorization was introduced.

The package migration supersedes the old private Feature/CommandRegistry
authoring. Source/layout/root/model, linked Markdown and owning tests now live in
`apps/terminal/`. Existing reviewed jobs/test plans are preserved in
`tests/qualification.json`; canonical docs are not JSON. Historical installed
evidence below is not automatically current package or release qualification.
Use manifest-derived `just sync --instance <name> --app org.appmage.Terminal`,
not the removed handwritten Terminal contract-only sync closure.

Host suites pass (22 tests, including a real duplicate-rejecting `UiController` registration and the live-script gates). On 2026-10-04 `scripts/just/test-terminal-live.sh <test-machine> 1000` passed with the rewritten script: owned window by `windowInstanceId` (blocked if the user already has a Terminal), one benign `echo $((40+2))-<marker>` into a session the run created, read back from the PTY's own output and the xterm buffer via `terminal.find`, real clicks on the tab strip's add, tab and close controls read back from state and the PTY service, settings restored exactly, every PTY the run caused closed and the final session list equal to the recorded baseline. On 2026-10-04, `just test-terminal-live default 953` ran after an app-only sync: isolated tab creation/selection/rename/reset/close, find-bar operations, empty-scrollback clearing, invalid-input rejection, events and backend-verified settings passed. Original settings and active tab were restored; controller `054d1ce7-2ba5-42d6-aaf6-3947d7f22952`, generation 1 remained fixed. This is installed evidence for those workflows, **not full-app or release qualification**. Shell input/output, clipboard and renderer behavior still need their own evidence.

## Architecture

```text
Component command/state fields -> shared SDK executor -> TerminalModel -> shared TerminalPanel/PTY
```

`TerminalModel` preserves actual tab, rename, clear, find/settings and approval
logic. Root component helper fields replace the separate registry/feature
declarations; human menu, tab and hotkey work uses the same shared executor.
Human execution retains arrival order and bounded busy-wait behavior. The model
is passive before panel initialization, binds shared panel events afterward,
and rejects stale replaced/closed panels. The shared TerminalPanel/Surface,
renderer/vendor libraries, TerminalRpc and PTY services remain outside this UI
package because Files, Text Editor and Machines use them too. No duplicate call,
PTY or renderer engine is created. Actual source schemas derive through the
normal generator; live state/verification stays locked to exact incarnation.

## Supported operations

| Command | Input | Independent verification |
| :--- | :--- | :--- |
| `terminal.new-tab` | `{profile?}` (profile must exist) | New session present and active in state |
| `terminal.window.new` | none | None (dispatch only, `verification.supported: false`) |
| `terminal.tab.select` | exactly one of `{sessionId}` / `{relative: next|previous}` (wraps) | Active session equals target |
| `terminal.tab.close` | `{sessionId, endProgram?}` | Session absent; closing the last tab opens a fresh shell. While a program runs in the tab: `PROGRAM_RUNNING`, nothing closed, unless `endProgram: true` |
| `terminal.tab.rename` | `{sessionId, title}` 1-256 printable | Title locked and equal |
| `terminal.tab.reset-title` | `{sessionId}` (only locked titles) | Title unlocked |
| `terminal.scrollback.clear` | none | xterm scrollback length is 0 |
| `terminal.find.set-open`, `terminal.find` | `{open}` / `{query, direction?}` | Panel state; selection probe |
| `terminal.settings.set` | any of closeBehavior, renderer, tabsOrientation, defaultProfile, restoreLastSession | Re-read through `TerminalRpc.getSettings` (server copy, not the panel cache) |

State: `terminal.state` (ready, sessions <=64, active id, settings, profiles <=32, searchOpen).

## Privacy and security

- Shell input and output stay on the owned `TerminalRpc` (`writeInput`, `readOutputSnapshot`) with their own bounds and approvals; they are not contract commands.
- State never contains attach/stream tokens, backlog output or the search text. `TerminalPanel.getState()` and its events now use `publicSession()` (id, title, titleLocked, profile) instead of raw session records (fixes T3).
- Copy, paste, tab search and the startup command are human-only and are listed as unsupported jobs.

## Lifecycle

Subscriptions to panel events are released by `domain.dispose()` when the contract is destroyed; 50 attach/detach cycles leave zero listeners. Rename no longer needs the native prompt: `TerminalPanel.setTabTitle` is the non-interactive path and the prompt only collects the title.

## Test matrix

| Area | Evidence |
| :--- | :--- |
| Unit/shared | `tests/terminal-agent-control.test.js` (19 tests), `tests/command-binding.test.js` |
| Domain | Boundary validation, verification probes, silent no-op clear caught, settings verified against the server copy |
| Persistence/concurrency | `COMMAND_BUSY` serialization and retry; failed persist caught as `VERIFICATION_FAILED` |
| UI binding | Menu `commandId` parity, hotkeys, rename prompt then command |
| Live | `scripts/test/terminal-live-contract.mjs` via `just test-terminal-live default 953` (earlier script) and `<test-machine> 1000` (rewritten script): passed 2026-10-04 for the scoped workflows above |
| Lifecycle/error | `STALE_TARGET`, `TARGET_NOT_FOUND`, `TARGET_NOT_READY`, listener disposal |
| Locale/privacy | No tokens/output/query in state; wrong-typed persisted settings become null |

## Fixed defects

T1 `toggleSearch()` default parameter was inverted (now toggles). T3 raw session objects with tokens left the panel through `getState()` and `activeSessionChanged`.

## Explicit gaps

- T4: the `renderer` setting is saved but may not change an already open terminal; unverified, no speculative renderer recreation was added.
- Typing in the xterm surface IS now exercised live (2026-10-04): `execCommand('insertText')` on the focused xterm helper textarea (the browser's own input path) is echoed by the shell, then Enter is dispatched with `keyCode` 13 (os-cfg's generic key action omits `keyCode`, which xterm needs) and the shell's answer is read from the PTY. Renderer (host-fixed; live re-run pending sync): all tabs share ONE xterm instance created on first connect, which is why switching never changed anything. `TerminalSurface` now tracks the requested and active renderer with an honest fallback reason (`getRendererState()`), applies a changed setting to the open terminal (`applyRenderer`, called from `TerminalPanel.updateSettings`), and `terminal.state` exposes `renderer: {requested, active, fallback}`. Clipboard is not touched, to avoid overwriting the user's clipboard; it stays blocked pending a save/restore of the clipboard, startup/profile behavior and renderer changes are not covered by the live runs; shell input is exercised only through the owned `TerminalRpc.writeInput`. The tab-strip close of a tab with a running foreground process is not exercised. `OsTerminalApp.agent.json` is stale.
- E8 (fixed on host): `OsTerminalApp.executeCommand` used to give up on a busy contract after 3 s and drop the human action with only a log line; human actions are now serialized through an ordered promise queue that waits up to 25 s (a mock-timer regression holds the real contract busy for 5.5 s and fails on the old code). It needs a sync plus a live re-run.

## Restore identity, order and selected tab

- Every session carries a stable `restoreKey` (a UUID that is never an access capability and is distinct from the
  session id). It is saved with the descriptor, replayed by `createFromRestore` (matched in saved order against the
  unclaimed descriptor with identical safe fields) and survives a restart, while access ids and stream tokens are fresh.
- `session.json` descriptors carry `restoreKey` and `active`, and the file carries `activeRestoreKey`. The saved tab order
  and selected tab are kept by the service across later renames, creates and closes (they no longer reset to creation
  order), and a restore does not shrink the saved file while descriptors are still being replayed.
- `saveRestoreOrder` rejects unknown, foreign and duplicate ids and a selected tab outside the list
  (`UNKNOWN_SESSION`, `DUPLICATE_SESSION`, `INVALID_ACTIVE`) without changing the saved state, and returns the exact
  accepted `sessionIds` and `activeSessionId`.
- Client: a tab move whose order cannot be saved is rolled back in the panel and strip and reported
  (`PERSISTENCE_FAILED`); `terminal.tab.move` verification requires the saved order; restore selects the saved tab by
  `restoreKey`, never by position.


## Close semantics and what a closed tab proves

`TerminalRpc.closeSession` answers `{ success: false, code: "PROGRAM_RUNNING", program }` and closes nothing while a
program is in the foreground or stopped, unless the call says `endProgram: true`. The tab strip, the menus and the keys ask
the person first (`OsTerminalApp.closeTab`, the guard in `core/UnsavedWorkGuard.js`).
`PtySessionService.runningPrograms` reads the terminal's process groups from `/proc`; the programs of a Box tab are
found by the `APPMAGE_TERMINAL` mark in their environment.

Closing a Terminal tab (`TerminalRpc.closeSession`, the tab-strip close button, `terminal.tab.close`) keeps ordinary
hangup behavior and reports three **separate** scopes. A closed tab is UI success; it is never proof that every job
started from it has ended.

1. **Tab / session (what `passed` means).** The tab is gone from the panel and strip and the PTY session is gone from the
   service list. This is the only scope a close verification asserts.
2. **Owned shell exit (reported, bounded, never inferred).** The helper delivers SIGHUP and SIGCONT to the foreground
   process group of **this PTY** (accepted only when it belongs to the session the shell leads) and to the shell it spawned,
   through a **pidfd opened before the wait thread starts**, so a pid that was already reaped and reused can never be
   signalled; if the owned handle cannot be established nothing is signalled and the result is `unknown` (no bare-PID
   fallback). It then waits a bounded time (default 1500 ms, `--close-wait-ms`) for **that shell child** to exit. The close result carries
   `shell: { state, exitCode?, waitedMs }`:
   - `exited` – the helper's `child.wait()` observed the shell's exit (`exitCode` is the real status).
   - `still-running` – the wait expired and the helper itself reported it; the shell ignored hangup. No TERM/KILL is sent.
   - `unknown` – no confirmation either way. The helper itself reports why (`reason`: `wait-failed` when its observation of the
     shell failed, `no-owned-shell-handle`), or the helper exited or went silent, or it is a build without close support.
     A failed `wait()` is never turned into an exit: no exit frame, no invented exit code 1.
   `still-running` is claimed only from the owned pidfd (its descriptor is not readable, so the kernel handle shows the shell
   has not terminated), never merely because the wait thread has not returned; a shell that terminated but is not yet reported
   is `unknown` (`exit-not-yet-reported`). The service treats **helper death as distinct from shell exit**: only a well-formed
   `exit` frame (integer 0-255) is a confirmed shell exit and sets `shellExitConfirmed`; a crashed helper, a missing frame or a
   malformed or wrongly typed frame ends the session with `exitCode: null`, `shellExitConfirmed: false`, and a later close
   reports `unknown` (`helper-ended-without-shell-exit`). The persisted/listed session carries the same flag, so an unknown
   end is never promoted to an exit.
3. **Descendant jobs (not verified).** `descendants` is always `"not-verified"`. Programs that ignore SIGHUP
   (`nohup`, `trap '' HUP`, `disown`, `setsid`, a daemon) survive a closed tab exactly as in any terminal emulator;
   that is valid intentional behavior and is neither terminated by escalation (no blanket TERM/KILL, no group kill) nor
   surfaced as a failure.

`closeBehavior` for a window that merely detaches (`terminate-on-close`, `restore-fresh`, `keep-until-logout`) is unchanged
and is a separate path from an explicit tab close.

Tests: the Rust helper tests drive a real shell (default foreground job, hangup-ignoring job, hangup-ignoring shell) and
the `PtySessionService` tests drive the confirmed, still-running and unknown outcomes through a real helper process.

## Shutdown must not erase the saved restore state (found live on a test laptop, 2026-10-13)

`PtySessionService.destroy()` ends every PTY. The helpers' exit frames and close events then reached `handleExit`, which
persists the session list, and by then the list was empty, so a user-session-server restart wrote an empty `session.json`
and the next start restored nothing (the live restore phase found `getRestoreState()` empty after the restart although it
held three descriptors before it). `destroy()` now sets `shuttingDown` before ending anything and `persistState` is a no-op
from then on, so the file the next start replays is exactly what was saved while the service ran. Writes that were already queued when shutdown began are drained first, while the sessions are still live, and the guard is repeated inside `writeState` itself so a queued or direct write cannot serialize the emptied list either. `initialize()` clears the
flag. Regression: `tests/pty-session-close.test.js` creates two sessions with a saved order, calls `destroy()`, waits for the
late helper frames and requires the same descriptors, order and selected tab.

## Locked titles survive restore (found live on a test laptop, 2026-10-13)

`TerminalRpc`'s session option schema had no `titleLocked`, so the zod parse of `restoreSession` stripped it from the
saved descriptor the panel replays. The service then compared the descriptor with `titleLocked` false against the saved one
with it true, found no match and minted a fresh identity: a user-locked tab came back with a new `restoreKey`, an unlocked
title that the shell's own prompt immediately overwrote, and the saved identity of that tab was lost. The schema now accepts
`titleLocked` (`createSession` and `restoreSession` share it). Regression: `tests/terminal-rpc-restore-schema.test.js`
instantiates the RPC, takes the registered schema of both methods and requires `titleLocked: true` to survive the parse
(it fails without the field).

## Installed restore and profile proof (test laptop, 2026-10-13)

`just test-terminal-live <instance> <uid> restore` (exclusive; refuses unless the user has no Terminal window, no controller and
no PTY): three owned sessions with the default, `bash` and `sh` profiles, locked titles and a saved order C-A-B with A selected;
a real `user-session-server@<uid>` and desktop-shell restart; the saved descriptors, order and selected `restoreKey` are
identical afterwards; an owned window (default startup intent) restores three tabs in that order with the same profile and
shell per tab, the saved selected tab active, the original `restoreKey`s and fresh access ids; a profile-bound new tab and the
`defaultProfile` setting are applied; windows and PTYs are closed, settings are restored exactly and the saved restore file is
rewritten empty. A `startupIntent: "new"` window deliberately opens one fresh tab and never restores. Not covered:
clipboard copy/paste approval (needs a person), renderer and profile editing UI, restore after an unclean crash.

## Installed shared tab-strip bindings (`tabs` mode, test laptop, 2026-10-13)

`just test-terminal-live <instance> <uid> tabs` is an audit-scope scenario, not a qualification run: it emits no `qualification`
envelope and no job lists, and the full run alone qualifies jobs. It refuses an existing Terminal window or controller, launches
its own window (exact controller and generation), creates three sessions through `terminal.new-tab` and gives them unique titles,
and drives only the shared shell tab strip through the rendered overlay menus on the exact transient handle:

- Search Tabs: the Terminal hotkey is `Ctrl+Shift+A` (`Ctrl+Shift+F` is Find in terminal), and the strip's search button reaches
  the same shared selector (`openTabSearch`). The list holds this window's own tabs; choosing a row by its title selects that exact
  owned session.
- Pin Tab removes the tab's close button and Unpin Tab restores it; Close Tabs to Right closes the unpinned tabs to the right (their
  PTYs end) and keeps a pinned tab; Close Other Tabs closes every unpinned other tab, including the window's initial tab, and keeps
  the pinned tab.

Cleanup is the full run's: windows closed, every session this run caused closed by exact id, the PTY list equal to the recorded
baseline, settings restored. Retained artifact `terminal-tabs-20261013T181717Z.json` (test-laptop run)
(sha256 `aac5a7c51112723a1057c95d5c7eab04207d036ccecc7eb6a47873d49ce8156f`, produced before the envelope was removed from this
mode's output). Not claimed: that search, pin and bulk close are Terminal semantic commands: pinning and bulk close are the shared, discoverable and verified UiController commands
`app.tab.pin.set` and `app.tabs.close-scope` of the app shell, not Terminal contract commands, and this scenario drives the
rendered menus, not those commands (their own proof belongs to the shell).

Safety guards of `tabs` mode (added after review): it starts only when the PTY baseline is empty. A normal Terminal window adopts
the user's existing PTY sessions, and Close Other Tabs or Close Tabs to Right could end them, so a non-empty or unreadable
baseline blocks the run before any setting, window or session is touched (`tabsBaselineGuard`, host-tested). The run records the
baseline count as the `tabs.baseline` outcome; the retained artifact `aac5a7c5` predates that record, so its baseline count is not
stated (its clean PTY-list comparison at the end is consistent with an empty baseline but does not prove it). The owned window is
closed only with the incarnation captured when it became ready (`expectedIncarnation`); a changed incarnation is reported, never
retargeted.

Amended run (empty-baseline guard and `expectedIncarnation` cleanup): `terminal-tabs-20261013T184422Z.json` (test-laptop run)
(sha256 `f8285b2c147b1a7c236b82e8e54027d20feefcb45bd72effca23742f21e9c76c`): passed, audit scope with no qualification
envelope, `tabs.baseline` 0 sessions, owned window incarnation `2817fdf0-4a53-42c0-b7e1-0973bee61786` captured and used for the
close, PTY list restored, same six steps as before. Search Tabs rows listed the window's own four tabs.
