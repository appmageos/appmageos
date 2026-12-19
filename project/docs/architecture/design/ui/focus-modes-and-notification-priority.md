---
schemaVersion: 1
id: architecture/design/ui/focus-modes-and-notification-priority
title: Focus Modes and Notification Priority
description: Focus modes (Do Not Disturb, Work, Gaming, custom) with allowed apps and people, schedules and automatic rules; per-app priority; one reply contract for notifications; summaries of a busy stack; Assistant control.
guide: architecture
version: 0.1.0
created: 2026-12-06T00:00:00.000Z
updated: 2026-12-06T00:00:00.000Z
tags: [notifications, focus, do-not-disturb, assistant, settings]
links:
  - architecture/design/ui/window-memory-snapping-and-app-state
last_updated: 2026-12-06
maturity: planned
---
# Focus Modes and Notification Priority

## What others do (2025/26)

- **macOS Focus.** Each mode lists the people and apps allowed through. Time-sensitive
  notifications can break through. A mode can run on a schedule or turn on automatically, and
  can be turned on from Control Center.
- **Windows 11 Focus / Do Not Disturb.** A priority list of people and apps. Automatic rules
  cover a set time, a game in full screen, any app in full screen, and duplicating the display
  (presenting). Notifications still collect in the notification centre.
- **GNOME.** One Do Not Disturb switch. Notifications always reach the list; urgent
  ("critical") ones still show a banner.

We take the shared core: **a focus mode never loses a notification; it only decides whether it
pops up and sounds.** On top of that come allowed apps and people, schedules, the automatic
rules (full screen, screen sharing), and an urgent break-through that each mode can switch off.

## Model

All of this lives in the `notifications` settings group and is reached through
`NotificationRpc`, so the panel, Quick Settings and the Assistant share one path.

| Key | Meaning |
| --- | --- |
| `focusMode` | Id of the mode turned on by hand, `"off"` (held off until `focusUntil`), or null. |
| `focusUntil` | ISO time when the manual choice ends. Null means until changed. |
| `focusModes` | `{id: mode}`. Edits to the built-ins plus custom modes. |
| `appPriority` | `{appId: "urgent" \| "quiet"}`. Normal is not stored. |
| `dndEnabled` | Kept in step for older readers. It is true whenever a mode is on. |

A mode is `{id, name, icon, allowApps[], allowPeople[], allowUrgent, schedule: {days[0-6],
start, end} | null, auto: {fullscreen, screenShare}}`. The built-ins are `dnd`, `work` (lets
Calendar and Mail through) and `gaming`. Deleting a built-in resets it to how it shipped.

`desktop/FocusModes.js` contains no I/O and makes these decisions:

- **Which mode is on.** A manual choice (until it expires) wins. Next comes a schedule;
  overnight ranges belong to the day they start. Last come the automatic rules.
- **Whether one notification pops up and sounds:**
  - A critical alert always does.
  - So does an allowed app, an allowed person (matched on name, email or the last digits of a
    number), or an urgent app when the mode allows urgent ones.
  - A quiet app never does, with or without a mode.

## Where it is applied

- `OSNotificationService.addNotification` stores the decision on each record (`focus`) and
  sets `toast`. It plays the sound only when the decision allows it. The centre keeps every
  notification.
- `VoipService` asks `silencesCall(person)` instead of the plain Do Not Disturb flag, so people
  a mode lets through still ring.
- `refreshFocus` runs once a minute and after every change. It emits `focus-changed` and, for
  older listeners, `dnd-state-changed`.
- The automatic rules read `DesktopWindowService.listWindows()` for a full-screen window that
  is not minimized. For sharing they read `RemoteSessionService.listActive()` for a `shadow`
  session (the person's own screen being viewed) and the Capture take that is recording.
- `OsSystemOverlay` trusts the record's `toast`. It reads the old local Do Not Disturb flag only
  for records that have no `focus` field.

## Reply contract

A notification declares `replyTarget: {rpc, params}`, and `NotificationRpc.submitReply(id,
text)` calls `rpc({...params, text})`. The call goes through the allowlist in
`OSNotificationService.ACTION_ALLOWLIST`, so an app cannot name an arbitrary method.

| Provider | Reply target | Notes |
| --- | --- | --- |
| Chat (every Unified Chat provider, including WhatsApp) | `ChatRpc.quickReply` | |
| Mail | `MailRpc.quickReply` (new) | Replies to the sender in the same thread from the account the mail arrived on. A reply that cannot go out now waits in the outbox. |

On a popup, **Reply** opens the notification centre with that card's reply box focused, through
the transient prop `focusReply`, because the popup surface never takes the keyboard. Chat and
mail records also carry `person`, which lets the focus modes match people.

## Summaries

When an app has four or more notifications, the centre offers **Summarize**, as a button in the
group heading or as a strip above the list when grouping is off. It calls
`NotificationRpc.summarizeApp`, and the request is handled as follows:

- **What is sent.** Up to 30 title and preview lines, capped at 6,000 characters.
- **Where it goes.** `AIAgentService.inference.chat` with the Assistant's configured provider
  and model, with low thinking. If no Assistant model is configured, nothing is sent
  (`AI_UNAVAILABLE`).
- **When.** Nothing runs until the person presses the button.
- **How long the summary lasts.** It covers the stack it was made from; any change to that
  app's count retires it.

## Assistant

- **Reading.** `NotificationRpc.getFocus` (risk `read`). It is in `EVERYDAY_RPCS`.
- **Switching.** `NotificationRpc.setFocusMode` (risk `local-write`, verified by `getFocus`).
  It is in `EVERYDAY_RPCS`, so "work mode on for an hour" runs without asking.
- **Editing.** `saveFocusMode`, `deleteFocusMode` and `setAppPriority` ask first: they change
  who can reach the person.
- **Summarizing.** `summarizeApp`. Each method has its own intents.

## Not done

- Schedules use the session's local time. A schedule that starts while the session is down
  applies at the next minute tick after start.
- The automatic full-screen rule cannot tell a game from any other full-screen app (Windows has
  the same limit when it does not know a title is a game).
