---
title: Clock App (Alarms, Timers, Stopwatch, World Clock, Bedtime)
description: Product and architecture specification for org.appmage.Clock — reliable alarms that fire with the app closed, while locked or logged out, and from suspend; timers, stopwatch, world clock, bedtime; Assistant control.
guide: architecture
version: 0.1.0
last_updated: 2026-12-06
maturity: concept
status: proposed
---

# Clock app

Requirement (2026-12-06): an alarms app like Android's, enhanced with some nice features.
App id `org.appmage.Clock`. Structure, manifest, commands and docs follow
[Application Structure and Control](../app-spec.md). Built in three phases (§9).

## 1. What we learned from current clocks (2025/26)

- **Google Clock:** alarms with snooze length 1–30 min, gradual volume, configurable volume-button
  action (snooze, stop, volume, nothing), Bedtime schedule with wind-down, and a Sunrise alarm that
  brightens the screen (black → red → orange → yellow) for 15 min before the alarm. Reviewers ask for
  a snooze limit and more sunrise control; we include both.
- **iOS Clock/Sleep:** sleep schedule tied to a Sleep focus, wind-down shortcuts, one-off "change next
  alarm only".
- **GNOME Clocks:** world clocks, alarms, timers, stopwatch; it cannot wake a suspended machine. The
  open issue proposes timerfd/`CLOCK_REALTIME_ALARM`; systemd already uses that kernel path when a
  timer has `WakeSystem=true`.
- **Linux wake from suspend:** an `OnCalendar=` system timer with `WakeSystem=true` programs the RTC.
  It works for **system** units (reports say it does not for `systemctl --user` units), depends on
  firmware, and must be tested per machine (`/sys/class/rtc/rtc0/wakealarm`, `rtc_cmos`).

## 2. User stories

1. Set a weekday 6:30 alarm with a label, my radio station as the sound, and a gentle 60 s fade-in.
2. The alarm rings with the Clock app closed, the screen locked, or the machine asleep (if the
   hardware can wake).
3. Snooze from the lock screen, the notification, the panel, by voice, or by a key; at most N snoozes.
4. "Skip tomorrow" without turning the alarm off; "not on holidays / days off" from my calendar.
5. "Wake me 30 minutes before my first meeting" adjusts itself every day.
6. Dismiss with a maths or retype challenge when I tend to switch it off half asleep.
7. After dismissing, the Assistant briefly reads the weather, my first events and unread highlights
   (each part optional).
8. Several named timers at once ("pasta", "tea"), visible in the panel; presets; +1 min.
9. Stopwatch with laps, kept while the app is closed.
10. World clocks and a meeting planner that finds a time that suits everyone's working hours.
11. Bedtime: a schedule that turns on the Sleep focus mode, dims and quiets things, and
    reminds me to wind down.
12. All of it by voice or text through the Assistant, and missed alarms are never silent failures.

## 3. UI sketch

- **Tabs:** Alarms · Timers · Stopwatch · World · Bedtime (left rail on wide windows, bottom bar on
  narrow ones; responsive per the built-in app guidelines).
- **Alarms:** list of cards (time, label, repeat chips, next ring "in 7 h 12 min", toggle); tap to
  edit in a sheet: time wheel/keyboard entry, repeat days, label, sound picker (tones · My music ·
  Radio · Silent-vibrate on phone later), fade-in, snooze length and max snoozes, challenge, "skip
  next", calendar rules, sunrise fade. Top shows the next alarm.
- **Ringing:** full-screen on the active output (and on the lock screen), large time and label, big
  Snooze and swipe/press-hold Stop (or the challenge), shows remaining snoozes.
- **Timers:** grid of running timers with rings, name, +1 min, pause; preset chips; ringing timer
  gets a compact banner with Stop/+1 min (not full screen unless the person chooses).
- **Stopwatch:** large readout, Lap/Reset, lap list with best/worst marks, copy laps.
- **World:** list of cities with day/night shading and offset; planner timeline across cities with
  working hours shaded and a "pick this time" that creates a calendar event.
- **Bedtime:** bedtime and wake time dial, days, wind-down length, Sleep focus link, optional sleep
  sounds with a timer.
- **Panel applet / desktop widget** (phase 3): next alarm, running timers with quick controls.

## 4. Data model

Stored per person under `$XDG_DATA_HOME/appmage/app-data/org.appmage.Clock/` (atomic JSON via
`writeJsonAtomic`, locked with `withFileLock`; async only).

```
Alarm      { id, time:"06:30", days:[1..5]|null (once), date?:ISO (one-off), label, enabled,
             sound:{kind:"tone"|"music"|"radio"|"silent", ref}, fadeInSec, volume,
             snooze:{minutes, max}, challenge:{kind:"none"|"math"|"retype", difficulty},
             skipNext:boolean, calendarRule:{skipDaysOff?, relativeTo?:"firstEvent", offsetMin?},
             sunrise:{enabled, minutes}, briefing:{weather, events, unread} , createdBy:"person"|"assistant" }
Occurrence { alarmId, at:ISO (resolved, tz-aware), state:"scheduled"|"ringing"|"snoozed"|"dismissed"|"missed", snoozes }
Timer      { id, name, durationMs, endsAt|remainingMs, state:"running"|"paused"|"ringing"|"done", sound }
Stopwatch  { startedAt|null, elapsedMs, laps:[ms] }
City       { id, tz, label }
Bedtime    { bedtime, wake, days, windDownMin, focusMode:"sleep", sounds:{ref, minutes}|null }
```

Times are stored as wall-clock plus time zone and resolved to the next instant on every change,
DST transition and time-zone change (a 02:30 alarm on a skipped DST hour rings at the first valid
minute; on a repeated hour it rings once).

## 5. Services, RPCs and reliability

### 5.1 ClockService (per-user session runtime)

- Owns the data model, resolves the next occurrence of every alarm and timer, and keeps **one**
  in-process timer for the soonest event (no polling). Reschedules on edit, resume, clock jump
  (`timedatectl`/NTP), and time-zone change.
- Fires: plays the sound through the session audio (PipeWire) with the fade, raises the ringing
  surface, posts a high-priority notification with Snooze/Stop actions, and emits
  `clock.alarm.ringing` / `clock.timer.ringing` events for the Assistant and applets.
- Alarms override mute and Do Not Disturb/focus modes (alarm category only, NotificationRouter
  urgency `alarm`); if the default output is missing it falls back to the internal speaker, then any
  output; if no output exists it still shows the ringing surface and logs a missed-sound event.
- Missed alarm (machine off or asleep and could not wake): on next login/resume a notice "Missed
  alarm 06:30 (Work)" with the reason (machine was off / sleeping without wake support).
- Registers as busy work with the session-end service so logout/shutdown warns "An alarm
  is set for 06:30; the machine must stay on or asleep to ring" when wake is unsupported.

### 5.2 Firing while logged out or locked

- Locked: the lock screen shows the ringing surface (the lock shell owns it; Snooze/Stop only — no
  unlock needed; the challenge runs there too).
- Logged out: the session runtime is gone, so the **next** occurrence of every enabled alarm is
  mirrored to a small system-level scheduler (below) that plays a tone and shows a greeter-level
  ringing card. Dismissing there does not unlock anything.

### 5.3 Wake from suspend (privileged, Root1)

- New `org.appmage.Root1` methods `SetWakeAlarm(uid, alarmId, isoTime)` / `ClearWakeAlarm(uid,
  alarmId)`, polkit action `org.appmage.clock.wake-alarm` (allow_active=yes for the seat's active
  user, no admin password — waking the machine you sit at is not sensitive; per-user cap of 32
  alarms). Implemented as transient **system** timers `appmage-wake-<uid>-<id>.timer` with
  `OnCalendar=<UTC instant>`, `WakeSystem=true`, `AccuracySec=1s`, `Persistent=false`, starting
  `appmage-wake-ring@<uid>.service`, which tells the user's session (or the greeter path in 5.2) to
  ring.
- Only the next occurrence per alarm is programmed; ClockService reprograms after each ring/edit.
- Per-machine capability probe (`/sys/class/rtc/rtc0/wakealarm` present, a one-time 60 s self-test
  offered in Settings) shown as "Can wake this computer from sleep: yes/no/untested". Never via sudo;
  checklist in [privilege elevation](../../../../specs/privilege-elevation-and-root-execution.md).

### 5.4 RPCs (`ClockRpc`, explicit risk and permission tags)

| Method | risk | permission |
|---|---|---|
| `listAlarms`, `getNextAlarm`, `listTimers`, `getStopwatch`, `listCities`, `getBedtime` | read | `clock` |
| `createAlarm`, `updateAlarm`, `setAlarmEnabled`, `skipNext`, `deleteAlarm` | local-write | `clock` (delete: destructive) |
| `snooze`, `dismiss` (challenge enforced server-side when set) | local-write | `clock` |
| `startTimer`, `pauseTimer`, `resumeTimer`, `addTime`, `cancelTimer` | local-write | `clock` |
| `stopwatchStart/Stop/Lap/Reset` | local-write | `clock` |
| `addCity`, `removeCity`, `planMeeting` (read) | local-write / read | `clock` |
| `setBedtime` | local-write | `clock` + `focus-modes` |
| `getWakeSupport`, `testWake` | read / privileged (Root1) | `clock` (system only) |

Third-party apps never get `testWake` or Root1 paths; they may get `clock` read and
`createAlarm`/`startTimer` with a grant (Android's `SET_ALARM` analogue).

## 6. Agent commands and Assistant behaviour

App commands (component `command()`/`state()` fields, catalogue-generated): `clock.alarm.create`,
`clock.alarm.update`, `clock.alarm.toggle`, `clock.alarm.skip-next`, `clock.alarm.delete`,
`clock.alarm.list`, `clock.snooze`, `clock.dismiss`, `clock.timer.start|pause|add|cancel|list`,
`clock.stopwatch.*`, `clock.world.add|plan`, `clock.bedtime.set`. Each returns the resolved next ring
time so the reply is verifiable ("Alarm set for 6:00 tomorrow, Tuesday").

- Natural phrasing: "wake me at 6", "set a 10 minute pasta timer", "what alarms do I have",
  "snooze", "turn off tomorrow's alarm", "wake me half an hour before my first meeting".
- Ambiguity: "6" resolves to the next 6:00 (am if evening, otherwise asks only when both are within
  12 h and nothing disambiguates); the reply always states day and time.
- Voice: on a call/voice turn, alarm and timer commands are allowed without opening the app (windowless,
  backend commands per app-spec §11).
- The Assistant may **create** alarms and timers without approval (local, reversible, listed in
  Recent changes/undo); deleting a repeating alarm asks first.
- Morning briefing: dismiss triggers an Assistant turn with a fixed small budget (background model,
  ≤ 20 s audio), reading only the enabled parts; never blocks dismissal; text shown on screen.

## 7. Security and privacy

- Alarms are per-user data; another user's alarm rings on the greeter only as "An alarm (another
  user)" without its label.
- The wake timer path is the only privileged piece: polkit-gated Root1 method, UID taken from the
  D-Bus caller, ISO time validated (future, < 400 days), capped count, names derived from ids
  (no injection), units transient and cleaned on logout of that user/account deletion.
- Radio/music sounds stream through the Media service; if the stream fails within 5 s the alarm
  falls back to a built-in tone (an alarm must never be silent).
- Challenges are enforced server-side, so a script in the page cannot dismiss without solving it;
  the Assistant cannot dismiss a challenge alarm by voice unless the person turns that on.

## 8. Performance

- One timer for the soonest event; no per-second server work. The ringing surface and app UI tick
  with `requestAnimationFrame` only while visible.
- App cold open within the app cold-open budget (≤ 1200 ms), panel applet updates once a minute (timers
  once a second only while running and visible).
- Wake timers: at most one per alarm; reprogramming is debounced.

## 9. Phases

1. **Phase 1:** app skeleton per app-spec; alarms (repeat, label, tones/music/radio, fade, snooze
   + max, skip next), timers, stopwatch, world clock list; ClockService scheduler with DST/time-zone
   handling; mute/DND override and output fallback; missed-alarm notice; Root1 wake timers with the
   capability probe; ClockRpc and agent commands; docs in `apps/clock/docs/`; corpus cases.
2. **Phase 2:** bedtime + Sleep focus, sunrise fade, dismiss challenges, calendar rules
   (days off, relative to first event), morning briefing, meeting planner.
3. **Phase 3:** panel applet and desktop widget (built-in, native), lock-screen and greeter ringing,
   session-end integration, later the phone app and cross-device dismiss.

## 10. Assistant corpus cases

`clock.alarm-6am` ("wake me at 6" → alarm at the next 06:00, reply states the day), `clock.alarm-weekdays`,
`clock.alarm-list`, `clock.alarm-skip-tomorrow`, `clock.alarm-delete-asks` (repeating → asks),
`clock.timer-pasta-10m`, `clock.timer-two-named`, `clock.timer-add-minute`, `clock.timer-cancel`,
`clock.snooze-voice` (while ringing), `clock.stopwatch-lap`, `clock.world-add-tokyo`,
`clock.plan-meeting` (London + Chennai), `clock.bedtime-set`, `clock.alarm-before-first-meeting`,
`clock.ambiguous-time` ("set an alarm for 7" in the evening → 07:00 tomorrow), `clock.no-false-claim`
(Clock backend down → says it couldn't), `clock.refuse-other-user`.

## 11. Open questions

1. Wake from suspend needs a polkit rule for the active user without a password — acceptable?
2. Should alarms ring on the greeter when everyone is logged out (plays sound before anyone logs in)?
3. Default for the Assistant dismissing a challenge alarm by voice: off (recommended) or on?
4. Morning briefing on by default, or offered after the first alarm?
5. Phone-app/cross-device dismiss: wait for the phone app, or ring on all signed-in machines now?

## Decisions (2026-12-06)

- Wake-from-sleep alarms: the active local user sets them without a password (a polkit rule allows only
  this action for the active session).
- Alarms ring on the login screen when logged out.
- The morning briefing is off by default and offered once, the first time an alarm is dismissed.
- The Assistant cannot dismiss a challenge alarm by voice.
- Alarms ring on this machine only until the phone app exists.
