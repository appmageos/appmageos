---
title: Calendar Development
description: Package ownership, shared engine, component fields and regression tests.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calendar/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/calendar-app.md`

# Calendar development

Corrects the shared storage index for ordinary recurrence create/update:
caller-facing schemas accept the rule, not internal recurring-master flags.
Explicit provider flags and exceptions remain authoritative. Three actual
service/SQLite regressions prove weekly expansion, changing Repeat off,
unrelated edits and durable reopen. This is a source correction; the installed
mounted form still reproduces the old false master flag until an admitted
backend refresh. Do not stamp its pending live gate from host tests or repair
all historical user/provider records implicitly.

`just test-calendar-live <instance> <uid> local-forms` drives actual Add Calendar
and event create/edit/cancel controls, invalid range retention, literal fields,
all-day dates/reminders, weekly expansion and recurrence-scope Cancel. Source
and transport generations remain locked. The current installed backend fails
the direct master-flag assertion; this mode is not accepted passing evidence
until that index correction is deployed and the full mode finishes. Basic form effects before
that failure are retained, not mislabeled as whole-app qualification. Cleanup
uses the unique new local fixture name/ID and original membership; ambiguous,
foreign or unsettled creation retains recovery instead of assuming absence.

The root and view/dialog components live under `src/client/components/`.
`CalendarStateStore` owns UI state/events; `CalendarModel` retains validated
event/navigation operations. The root's plain-JavaScript `command`/`state`
fields share one executor with menus, hotkeys and dialog callbacks. There is no
app-local Feature/CommandRegistry or separate AI description registry.

Hidden calendars (`isVisible` false, or `isHidden` from the account) are the
service's rule, not the window's: `UnifiedCalendarService` leaves them out of
occurrences, upcoming, markers, free/busy, search and contact lookups, even when
named in `calendarIds`. Only Calendar's own management views pass
`includeHidden: true`. Writes to a hidden calendar fail with `CALENDAR_HIDDEN`,
and its queued uploads wait until it is shown. The sidebar toggle persists
through `CalendarRpc.updateCalendar`.

`CalendarRpc` is discovered from this package's server source and loaded lazily.
Its IDs and runtime Zod schemas are unchanged. `UnifiedCalendarService` and its
provider/reminder infrastructure remain shared OS services; do not move them
into this UI package. The manifest declares that shared dependency.

Run `just test-app org.appmage.Calendar`, `just app-compile org.appmage.Calendar`
and `just agent-catalogue --check`. Under a matching instance reservation, run
`just test-calendar-live <instance> <resolved-uid>`; it creates/removes only an
owned local calendar and preserves user preferences. Provider/account tests are
separate from local migration evidence.

The package's test-only `tests/qualification.json` preserves 17 local jobs and
explicitly pending human-dialog/provider outcomes; it is not an AI-description
registry or a whole-app qualification claim. The installed runner proves command
effects with owning RPC readback and mounted view-button parity. Native teardown
locks `expectedIncarnation`, and owned calendar deletion is checked by listing.
`just test-calendar-live <instance> <uid> failure-restoration` deliberately fails
after changing the owned view/date/display preferences, then verifies the actual
finally-path restoration and exact window cleanup. It cannot qualify normal jobs.
Recovery identity/preferences remain in a private record if restoration fails.

`just test-calendar-live <instance> <uid> local-rsvp` proves the existing
`CalendarRpc.respondToEvent` path on an owned local calendar: all three responses,
independent event/free-busy readback, invalid/missing-event refusal, and the actual
Agenda Yes button with rendered/persisted verification. An owning host test uses
the real service and async SQLite, checks no provider mutation was queued and
reopens that database to verify durability. No remote reply is sent. The unrelated
non-self guest remains intact in ICS; self-attendee export/provider delivery are
not established by local `userResponse`. Do not add a second app command just to
wrap this already-discoverable RPC. Scoped evidence is not whole-app acceptance.

Private backend sync requires an explicitly admitted session refresh:
`just sync --instance <instance> --app org.appmage.Calendar --shared-component-api`.
Inspect `--dry-run` first; this restarts session runtime/native UI, not merely
the app. No OS image build is necessary. [Back to Calendar](../calendar.md).

## Times a person types

The forms are listed in [usage](usage.md). Text that isn't a time stays in the field and is never
guessed. Commands and RPCs take exact times only.
