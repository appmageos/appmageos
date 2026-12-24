---
title: Using Calendar
description: Navigation, events, privacy and verified agent operations.
guide: user
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calendar/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Calendar

Choose a calendar in the sidebar. The title bar holds Today, Previous and Next,
the period shown, the search, the view (Month, Week, Day, Agenda) and Sync; each
is a calendar command, and on a narrow window the search becomes an icon and
Today and Sync move into ⋯. Search results open under the bar. Create or open an event to edit its timing, recurrence and details. Search
uses the shared calendar engine; empty search restores the normal view.

Unticking a calendar in the sidebar hides it everywhere, not only in this
window: the Assistant, the panel and every search leave its events out, and
no event is added, changed or uploaded to it until it is shown again. A
calendar hidden in its Google account starts hidden here too. Hiding changes
nothing in the account itself.

The URL `/calendar` is the launch route, not the current month/week/day/agenda
view. Generated command/state metadata describes exact input bounds and results;
do not invent subroutes or depend on translated labels as stable identities.

Default state omits event titles, descriptions and attendee addresses. Explicit
occurrence/event reads disclose bounded content only when needed. Authorize the
exact target before deletion or a provider write. RSVP and
conflict resolution have structured owning RPCs (`CalendarRpc.respondToEvent`
and `CalendarRpc.resolveConflict`), not root semantic-command wrappers. Discover
their current schemas through the normal RPC contract. Authorize provider writes
before invoking them; verify the exact event's `userResponse` or conflict state
afterward. A local state change does not prove delivery to a remote provider.
Local participation persistence/free-busy and the Agenda Yes button have passed
an owned fixture test. Provider reply delivery, conflict resolution and broader
dialog coverage remain pending, not unavailable merely for lacking a wrapper.

Known preview issue: Calendar's current
Generate Code does not provision a Google Meet meeting; do not rely on
its generated URL. Paste an existing valid meeting link instead; this still does
not establish provider synchronization or creation of a new conference.

Backend readback verifies local changes. Provider synchronization, attendee
notifications and remote freshness are separate outcomes, not implied by a
successful click or locally completed command.

## Expected behaviour

This section is the specification the app and its tests implement.

### Repeating events: edit, move and delete scopes

Each instance of a repeating event has its own occurrence id (the series id
plus the instance's original start). Opening, editing, moving or deleting an
instance asks which part of the series the change applies to:

- **This event**: only this instance changes. When edited or moved, it leaves
  the series and becomes its own event with the new details. When deleted,
  the series skips it. Every other instance stays exactly as it was.
- **This and following events**: the series ends just before this instance.
  For an edit or move, a new series starts at this instance with the change
  applied, keeping the original repeat rule. A series that ended after N
  events still ends after N in total, and skipped instances stay skipped on
  the side they fall. For a delete, nothing replaces the ended part. Choosing
  this on the first instance acts on the whole series.
- **All events**: the whole series changes. A new time or date chosen for this
  instance moves every instance by the same amount. The series still starts
  on its own first day, so earlier instances are not dropped.

The Assistant and `os-cfg calendar` name one day by that day's id. Given only
the series itself, without `--scope series`, they change nothing and say how to
name one day, that day and the later ones, or all. The question before a delete
says which of these it is.

Editing never creates a duplicate event. Saving a repeating event without
touching its Repeat choice keeps its full repeat rule (days, count, end date,
interval) and its skipped instances. Only choosing a different Repeat value
replaces the rule. Repeat can't change for "This event" alone. Switching a
series between all-day and timed is done from its first event or for one
event only.

Changing or deleting a single instance (or "this and following") of a
repeating event that syncs to an online account is not supported yet. The
app says so and changes nothing. "All events" works for synced series.

Moving an event by drag keeps its time of day and its length in your own
time zone. A multi-day all-day event keeps its length. Dragging never
notifies guests. Moving an event on a synced calendar asks first.

### Answering an invitation

An answer changes your own answer only. The other guests, their answers and
their notes stay as they are, also when one of them answers at the same time.
Changing the event keeps the answers of the guests who stay on it.

### Guests and email

A calendar kept on this computer tells nobody about its events. A calendar of
an online account can email the guests when an event is created, changed or
deleted:

- **In the editor**, an event with guests has **Email guests**: all guests,
  only guests without Google Calendar, or nobody. All guests is selected at
  first. The account gets exactly this choice. The menu isn't shown for a
  calendar that emails nobody; a line says so instead.
- **Changing the guests** sends only who was added and who was taken off. Guests
  that somebody else added in the account meanwhile stay.
- **Deleting** an event with guests asks whether to email them.
- **Dragging** an event and **importing** an `.ics` file email nobody.
- **Without an email** a guest who uses Google Calendar can still see the event
  and its changes there. The editor says this.
- **For the Assistant**, a write that reaches guests in any of these ways counts
  as sending, and asks like a message. A local calendar's events don't.
  The `calendar.event.*` commands email nobody unless `notifyAttendees` says so;
  `CalendarRpc` and `os-cfg calendar` email all guests unless told otherwise.

### Delete

Delete asks for confirmation and names the event. After the service confirms
the delete, a "Event deleted" notice appears. If the delete fails, the notice
says so and the event stays. Calendar has no Undo for deletes, and it never
shows an Undo button it can't honour.

### Saving and errors

If saving an event fails, the editor stays open with everything you typed
and shows the reason. Any action started from a view, menu or shortcut that
fails (sync, delete, move, visibility) shows its reason in a notice. It is
never only written to a log.

### Synchronization honesty

**Sync** reports success only when every connected account synchronized.
When any account fails, the sync is reported as failed and names the
account. The other accounts are still synchronized and re-read. A sync
requested while one is already running is reported as joined to it, not
as a fresh success. Local readback never proves remote freshness.

### iCalendar (.ics) trust rules

- An imported or opened `.ics` file is untrusted text. Opening a file imports
  it into a local calendar and never uploads it to an online account without
  an explicit choice.
- Exported `.ics` text is built so that no field can add lines or properties:
  line breaks in names, titles, places, notes, guests, rules and links are
  escaped or removed. Guest names never break out of their quoted value. An
  exported series lists its skipped instances (`EXDATE`), and importing it
  keeps them skipped.

[Back to Calendar](../calendar.md).
