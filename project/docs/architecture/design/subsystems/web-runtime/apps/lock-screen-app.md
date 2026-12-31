---
title: Lock Screen App
description: The lock screen of a person's session, held by the compositor's session lock on every monitor.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.9
last_updated: 2026-12-24
maturity: implemented
---

# Lock Screen App

## Purpose

The screen a locked session shows, on every monitor, until the person's password is given. It looks like the sign-in
screen and runs in the person's own session (`shell --lock-mode`, started as `os-shell-lock.service`).

## How the session is locked

Requirement: while the session is locked nothing of it is visible or can be operated, on any monitor, also when the
lock screen itself stops. The right password always unlocks it.

- **The compositor holds the lock** (`ext-session-lock-v1`, Wayfire's `session-lock` plugin; `shell/src/lock.rs` and
  `session_lock.rs`). It shows only the lock screen's windows and sends keys and clicks only to them. This does not
  depend on window layers or on the order in which things open.
- **A lock screen that stops leaves the session locked.** The compositor covers every monitor until a new one takes
  over. The service starts it again after every end except status 0, which only the right password gives.
- **Every monitor has a window** from the moment it is there. The page with the password field is one web view. It is
  on the main monitor first and moves to the monitor in use, with what was typed. When its monitor is unplugged it
  moves to another one; with no monitor left it waits for the next.
- **The page is loaded behind the lock.** It is loaded again every second while the session's server is not
  reachable, and after a crash of the page.
- **The keyboard always comes back to the page.** A page that does not answer in time is hidden and shown again
  for a moment, in every window of the shell. GTK gives the keyboard of a hidden widget to another one and does not
  return it, so the shell does. Otherwise the page shows its caret and no key reaches it.
- **The account service comes back.** Requirement: the right password unlocks, also after a long sleep. The accounts
  come from `systemd-homed`, which starts again after a failure
  (`systemd-homed.service.d/10-appmage-restart.conf`). The password check also starts it when it is not running.
- **Tab stays on the page.** Requirement: nobody needs a mouse to unlock or to sign in. On the lock and the login
  screen Tab and Shift+Tab go round the visible, enabled controls and never leave the page (`TabRing.js`): when Tab
  leaves a page, WebKit forgets what had the focus and no key arrives until someone clicks.
- **Nothing is pasted or dropped on the lock screen** (`LockKeys.js`). The clipboard belongs to the locked session: a
  paste would show how long its text is and let anybody try it as the password. The login screen has no such session.
- **Ready means locked and shown.** Requirement: on waking nobody sees an old picture of the desktop. The
  compositor confirms the lock before it has shown the lock screen, so the service reports ready only after the
  compositor has shown a picture of the lock screen on every monitor, and sends another picture until the
  compositor says so: Wayfire 0.11 reports a window that fills its monitor only with that window's next picture. A suspend waits for that. After 2 s it reports
  ready anyway: a monitor that is off shows nothing, and logind waits 5 s at most. The first picture can be the plain
  background; the wallpaper and the password field follow.
- **The lock is marked as held** (`lock_mark.rs`, a file in the account's runtime folder), because the compositor
  cannot be asked and systemd forgets how a stopped service ended. The mark is there before the service is ready
  and is removed as part of unlocking, before the compositor is told: a lock screen that dies in between
  starts again, marks the lock again, and one more password ends it. It names the compositor's process, so one from an
  earlier sign-in counts for nothing. While it is held the desktop opens no windows, also when no lock screen runs.
  Any program of the account can remove it: nothing stronger than logind's hint may rest on it.
- **logind is told** (`LockedHint`), for system services and apps outside the session that ask. It becomes true when
  the compositor has confirmed the lock and false when the lock is no longer held, not when a lock screen crashes or is
  stopped. The session server tells it (`desktop/LockedHint.js`) for every graphical session of the account. Locking and
  unlocking never wait for the answer: when logind does not give one, the server tries again until it does.
  The desktop follows the lock screen's service and the mark, and the hint only while it can't read those.
- **`loginctl lock-session` locks the screen.** logind only passes the request on, as its `Lock` signal. The session
  server hears it (`desktop/LockSignal.js`) and locks like Super+L. It counts for this account's desktop only, not
  for a remote shell or the login screen. A request that comes while the session server restarts is lost, so our own
  programs don't lock this way. **logind's `Unlock` is never followed**: whoever can send it did not have to give the
  password (`scripts/check-screen-lock.mjs`).
- **There is one way for our programs to lock from outside the session:** start `os-shell-lock.service` in the person's service manager.
  The start returns when the lock is shown, so its result says whether the screen is locked. Root1 does it with
  `lock_screens()` (`people_sessions.py`), for every desktop at once, and says "locked" only when every screen shows
  the lock within 20 s. It never starts the lock for somebody without a desktop, for example at a remote shell. `scripts/check-screen-lock.mjs` keeps it the only way.
- **Keys** that act on a locked screen: volume, media, the power button, the screen reader and the magnifier. See
  [Power Management](../../power/power-management.md).
- **A session started before this was installed** has a compositor without the plugin. There the lock screen covers
  the monitors with layer windows and writes a line to the journal. The next sign-in has the plugin:
  `appmage-compositor-prepare` adds it to a `wayfire.ini` that lacks it.

- **No input below the lock.** While the session is locked, only the lock screen takes pointer, touch, pen and keyboard,
  also in the moment when its program starts again. The desktop's surfaces are in layers below the lock. What has to lie
  above the whole desktop goes into the lock layer through `under-lock.hpp` (`wayfire-remote`), which refuses all input
  while the session is locked; nothing else of ours may use that layer or one above it.

## What it says when it stays locked

Only a "no" from the password check says that the password is wrong. After too many wrong ones the server asks for a
wait: the screen counts it down and then gives the field back. When the password could not be checked at all it says
so, keeps what was typed and lets the person try again. No text of the system is shown (`UnlockOutcome.js`).

## The keyboard stays on the page

Tab and Shift+Tab go round among the page's controls and never leave it. Escape closes the power menu or its question and
puts the focus back in the password field, so the next letter typed is part of the password.

## Leaving a locked screen

Requirement: a second person can use the computer, and anybody can shut it down, without the password and without
losing anybody's work. The page names the person whose session it is, with their sign-in photo or the initial, and has a power button
(`SessionPowerMenu.js`):

- **Suspend** at once, where the computer can do it. The session stays locked.
- **Sign Out, Restart, Shut Down** after one question, and only when nothing is unsaved or running. What counts is in
  [Session end](../../../../specs/session-end.md), "On a locked screen". The session server decides, not the page.
- **Every refusal is the same sentence**: "There is unsaved or unfinished work here. Unlock first." It never says what.
- **One switch for the computer** in Settings > Login Screen, an administrator's, on by default. When it is off, the
  menu offers Suspend only and the server refuses the rest.

Signing out ends the session. Two people signed in at once need a second sign-in screen: TASK-1093.

Rule: only `lock.rs` takes or gives back the lock, and it gives it back only after the right password.
`scripts/check-screen-lock.mjs` (build and `just sync`) checks this, the service file, the plugin list and
the lock layer.

## Framework Starting Point

- Component: `LockScreen`
- RPC: `DesktopSessionRpc`
- Service: `DesktopSessionService`
- Optional service: `NotificationService` adapter

## MVP

- Fullscreen background.
- Clock/date.
- Password unlock.
- Error and retry states.
- Power/session menu with lock-safe actions.
- Notification preview container with privacy controls stubbed.

## Later

- Media controls.
- Per-app lock notification policy.
- Two people signed in at once (TASK-1093).
- Idle timeout integration.
- Biometric unlock if available.

## Testing

- `just test-shell-live` (`scripts/test/shell-live/lock.py`): the real lock screen on a headless compositor. Real keys
  and clicks, monitors plugged and unplugged, the lock screen killed, a second one started, unlocking.
- `tests/session-lock-gate.test.js`: what the session server refuses and which keys it holds.
- On a machine: suspend and resume, a real monitor's cable, the screen reader and the magnifier.
