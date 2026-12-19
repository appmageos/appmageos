---
title: Calendar App
description: Calendar package, shared engine and deterministic human/agent control.
status: active
date: 2026-06-17
guide: architecture
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

# Calendar App

## Purpose

Provide month, week, day and agenda views, events, local/connected calendars,
recurrence, search and ICS import/export. The desktop calendar popover is a
separate shell surface, not this app's root component.

## Package ownership

- Package: `subsystems/web-runtime/apps/calendar/`, generated from its `app.json`.
- Root/views/dialogs: `src/client/components/`; layout: `src/client/calendar-layout.js`.
- Real UI model/store: `src/client/CalendarModel.js` / `CalendarStateStore.js`.
- Private RPC: `src/server/rpc/CalendarRpc.js`, lazy-loaded in the existing runtime.
- Shared engine/providers/reminders: common `UnifiedCalendarService` infrastructure.
- Canonical linked Markdown: app `docs/`; regressions: app `tests/`.

## Local workflow coverage

- Month grid.
- Today highlight.
- Previous/next month.
- Empty/loading/error states.
- Local event/calendar CRUD, recurrence scope, search and ICS round-trip.
- Exact controller/generation targeting and owned-fixture cleanup.

## Shared engine and separate gates

Calendar calls the existing shared calendar storage/provider/reminder engine.
This structural migration does not substitute tests of connected CalDAV/Google
delivery, attendee notifications, reminders or real account failures with local
fixture results. Those outcomes retain their own coverage requirements.

## Component-owned control contract

The package migration passes host and installed local-workflow checks.
Provider delivery, connected-account coverage and release-image validation remain
separate. The existing human-only RSVP/conflict dialogs are not advertised as
complete agent-command coverage.

```text
Component command/state fields -> shared executor -> CalendarModel/StateStore -> CalendarRpc -> shared engine
```

- **One executor.** `OsCalendarApp` creates its model/store during construction so state subscriptions exist before asynchronous initialization. Plain-JavaScript `command`/`state` fields mount through the common component lifecycle. Header, sidebar, month drag, quick-create, editor, detail, settings, ICS and add-calendar dialogs call the same commands through `store.execute` / `store.run`; menu IDs and hotkeys are unchanged. No Feature/CommandRegistry or AI-description JSON.
- **Independent verification.** Mutations are confirmed with `CalendarRpc.getEvent` / `listCalendars` / `searchEvents` readback by stable event id, never from the optimistic occurrence cache.
- **Remote safety.** Writes to provider calendars are queued for upload by `UnifiedCalendarService` and may notify guests. The domain requires `acknowledgeRemoteWrite`, defaults `notifyAttendees` to `none`, refuses read-only calendars and remote deletion, and reports `remoteDeliveryProven: false`.
- **Bounded privacy.** `calendar.state` holds no titles; `calendar.occurrences` returns at most 50 minimal rows; `calendar.event.read` returns bounded detail without guest addresses.
- **Refresh status.** `lastRefresh {at, ok, error}` records RPC failures; commands fail with `CONTROL_NOT_ACTIONABLE` when the refresh after a change failed.
- **Lifecycle.** `store.dispose()` releases the three socket listeners; the header owns one document click handler released by `destroy()`; the window removes its keyboard and `app:open-tab` handlers.
- **Security fixes.** Event fields are escaped before `innerHTML` (`src/client/escape.js`), conference links are restricted to http(s), and a static test fails on unescaped data interpolation.

Defects found and fixed: the editor ignored the chosen recurrence scope; the delete toast's Undo button did nothing; saving closed the editor before the result was known and lost failures; the mini-month arrows overflowed (Jan 31 + 1 month = March 3); the 12-hour setting was saved but never read back. Local ICS launch now targets a writable local calendar without remote-write consent, or opens the import chooser when none exists. Month drag preserves explicit recurrence scope and suppresses attendee notifications.

The package rerun passed on the installed default VM, resolved UID 1000: 22 host
tests and all 16 native local semantic jobs, actual view buttons, ICS round-trip,
exact live identity, negative/stale targets, preference restoration and complete
owned-fixture cleanup. `just test-calendar-live <instance> <uid>` remains the
reusable example. Qualification-plan tooling is being separated from the removed
AI JSON; do not claim that old qualification records prove this source revision.
