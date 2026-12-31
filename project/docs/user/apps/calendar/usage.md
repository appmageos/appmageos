---
title: Using Calendar
description: Navigation, events, privacy and verified agent operations.
guide: user
version: 0.2.0
last_updated: 2026-12-27
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/calendar/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Using Calendar

Choose a calendar in the sidebar. The title bar holds Today, Previous and Next,
the period shown, the search, the view (Month, Week, Day, Agenda) and Sync; each
is a calendar command, and on a narrow window the search becomes an icon and
Today and Sync move into ⋯. Create or open an event to edit its timing, recurrence and details.

## Search

Type a word of an event's title, place or notes in the title bar (`Ctrl+F`).
Under the bar you see "Searching…" while it runs, then the events found, or that
there are none. If the search didn't work it says so, with **Try again**. An older
answer never replaces a newer one.

Click an event to go to its day, or use the keyboard: `↓` and `↑` choose, `Enter`
opens (the first one when none is chosen), `Escape` closes the list and keeps the
words, `↓` opens it again. A screen reader reads the number found and the chosen
event. An empty search closes the list. The Assistant searches with the same
command, `calendar.search.set`.

## Your own calendars

**+** beside My Calendars makes a calendar. The pencil in its row changes its name
and color, and **Delete** there removes it with all its events, after a question that
names it; there is no Undo. This is for calendars of this computer. A calendar of an
online account is renamed and deleted in the account, so its row has no pencil. The
Assistant uses `calendar.calendar.create`, `calendar.calendar.update` and
`calendar.calendar.delete`.

## Hidden calendars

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

Calendar makes no video meetings. **Video meeting link** keeps the link of a
meeting that exists; it is never filled in for you. In a Google calendar the
link stays with your own copy, so put it in the description for the guests.

Backend readback verifies local changes. Provider synchronization, attendee
notifications and remote freshness are separate outcomes, not implied by a
successful click or locally completed command.

## Expected behaviour

This section is the specification the app and its tests implement.

### Repeating events: days and times

- A repeating event follows its rule as RFC 5545 defines it: "second
  Tuesday", "last workday", "every other week on Monday and Wednesday",
  "10 times" and "until 20 March" fall on exactly those days. A month without
  a 31st is left out, not moved to another day.
- It repeats in the time zone it was made in. A class at 09:00 in New York is
  at 09:00 there all year, also when the clocks change, and is shown at the
  matching time of this computer. An event made here is in this computer's
  time zone.
- An occurrence removed or changed in an online account is removed or changed
  here too, and a changed one is shown once.
- A rule Calendar can't read never hides the event: its first day is shown.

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
  instance moves every instance by the same days and clock time. The series
  still starts on its own first day, so earlier instances are not dropped.
  Skipped instances stay skipped, and the weekdays of a weekly event move
  along. An event on chosen days of the month or year ("second Tuesday")
  can't be moved to another day this way; the app says to change how it
  repeats.

The Assistant and `os-cfg calendar` name one day by that day's id. Given only
the series itself, without `--scope series`, they change nothing and say how to
name one day, that day and the later ones, or all. The question before a delete
says which of these it is.

**Repeat** in the editor offers daily, every weekday (Monday to Friday),
weekly, monthly and yearly; every how many days, weeks, months or years; and an
end: never, on a date (that day still counts) or after a number of times.
Changing how often or the end keeps the rule's other parts, such as "Monday and
Wednesday", and the days you removed. "Every weekday" has to start on one, and
the end can't be before the event; the editor says so beside the choice.

Editing never creates a duplicate event. Saving a repeating event without
touching its Repeat choice keeps its full repeat rule (days, count, end date,
interval) and its skipped instances. Only choosing a different Repeat value
replaces the rule; its end stays unless you change it. Repeat can't change for "This event" alone. Switching a
series between all-day and timed is done from its first event or for one
event only.

In an online calendar the same choices apply, in the account too:

- **This event** stays a day of its series there, changed or cancelled, so
  other programs and the guests see it as that meeting. It can be changed
  again, or the choice made for more than this day.
- **This and following events** ends the series in the account and, for an
  edit or move, adds a new one after it. The new one is sent only after the
  account has ended the old one, so no day stands there twice. Days changed on
  their own move to the new series. When the new series repeats differently,
  they stay as events of their own. Guests get the new series as a new
  invitation and answer again.
- Guests are emailed only as chosen in the editor or when deleting. What follows
  from the choice (such as a changed day that moves to the new series) emails
  nobody where the account can keep it quiet.
- A change of one day that the account refuses is kept and shown like any other;
  a refused removal shows the day again. It doesn't hold back changes of other
  days.
- Without a connection all of this works, also for a series that isn't in the
  account yet, and is sent in the order it was made.

Moving an event by drag keeps its time of day and its length in your own
time zone. A multi-day all-day event keeps its length. Dragging never
notifies guests. Moving an event on a synced calendar asks first.

In the week and the day, an event is dragged to another hour or day in steps
of 15 minutes, and its lower edge moves its end. An event in the strip above
the hours moves between days.

### Another calendar

An event or a whole series of a calendar on this computer can be put into
another calendar in the editor (**Calendar**). Its changed days go with it,
and an online calendar gets it as a new event. An event of an online calendar
stays there: the editor says so, and how to move it by hand.

### Settings for new events

- **Default Event Duration** (an hour) is how long an event is that starts with
  a click in the calendar or with **New Event**. **Default Notification** (10
  minutes before) is its reminder; **None** gives none. Both can be changed in
  the event itself.
- An event the Assistant adds gets that reminder too, unless the request names
  another or none. An all-day event gets one only on request, since it would
  come in the night before.
- `calendar.settings.set` sets both (`defaultDurationMinutes`,
  `defaultReminderMinutes`, `noDefaultReminder`).

### Reminders

- An event can remind at its start, 5, 10, 15, 30 or 60 minutes or a day
  before, or not at all. A new event starts with 10 minutes. Editing an event
  shows its own reminder and changes it only when another one is chosen.
- Every occurrence of a repeating event reminds. An all-day event starts at
  midnight here, so "1 day before" is the midnight before.
- A reminder pops up once, for a minute, also while Calendar is in front, and
  stays in the notification list. Clicking it opens the event. A focus mode
  that is on holds the pop-up back like any other.
- One that came due while the computer was off or asleep is shown when it is
  back, once, and says when the event was. Of a series missed several times
  only the latest is shown. After a week a missed one is dropped.
- Declined and cancelled events, and events in hidden calendars, don't remind.
- `os-cfg calendar update` takes `remindMinutesBefore` and `noReminder`.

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

### A full disk

When the events can't be read because the disk is full, Calendar says so, how
much space it needs and that no event is lost. It opens by itself once there is
room. While only the copy before an update has no room, Calendar works as usual
and makes the change later.

### Changed here and in the account

When the same event was changed here and in its online account before the two
could sync, neither version is lost. The sidebar shows **Events changed in two
places** with **Choose**, which shows both versions side by side; the one you
pick is kept in both places. The Assistant can tell you about such an event and
settle it the way you say.

### Saving an event

What keeps an event from being saved is said in the dialog, beside the field
it is about: an end before the start stands under the times. Everything that
was entered stays. Only what was changed in the dialog is saved, so an event
moved meanwhile in another window or on another device stays where it was moved.
A time is typed as you write it: `1130p`, `11:30 pm`, `23:30` and `9` all work,
and it is shown with 12 or 24 hours as Calendar is set. The up and down arrow keys
go to the next quarter of an hour. What isn't a time stays as typed, is marked,
and the dialog asks for a time; it is never saved as another one.

Escape closes the dialog until something was entered. Moving the start moves the end by the same time.

### Deleting a series

**All events** also removes the days that were changed on their own, and
**This and following** those from that day on.

### Answering an invitation

**Going?** stands on invitations only, not on an event without guests or one
you made yourself. For a day of a repeating event it asks whether the answer
is for this day or for all of them. "This and following" isn't offered: only the
organiser can split a series. It changes your own answer only: the other guests, their answers and
their notes stay as they are, also when one of them answers at the same time.
Changing an event keeps the answers of the guests who stay on it.

### Longer events

An event stands on every day it touches: in the month and the agenda under
each day, in the week and day view overnight in both columns, and from 24
hours on in the strip above the hours. An event that ends at midnight does
not stand on the day that begins then. Its details name the first and the
last day. A drag in the month moves the day that was taken to the new day.

### Changes on their way to an online calendar

- A change is kept until the account has it, also without a connection, over
  a restart and when the account is busy. It is sent when the computer is
  online again. A busy account is asked again after a minute, then after
  longer and longer times, at most six hours.
- Changes of one event go up in the order they were made, each once. An event
  whose confirmation was lost is not made a second time.
- A sign-in that Google refuses is renewed once and the change is sent again. Any
  other error is not taken for a refused sign-in, whatever its words are, so
  nothing is sent a second time because of it.
- An event changed here and in the account at the same time gets both changes
  when they are about different things. When both changed the same thing, neither
  is lost: the event waits, and you choose which one stays, in the event or with
  **Choose** at the end of the sidebar. Nothing more of it is sent until then.
  That holds for the title, place, time, notes, repeat, reminder, video link,
  visibility and free or busy. Guests are joined: who was added on either side
  comes on the event, who was taken off here goes.
- Before a change or a delete is sent, the event is read in the account, so
  this also holds for what was done here without a connection. An event deleted
  here that somebody changed there meanwhile is shown again, with the same
  choice. A change the account has already isn't sent, or emailed, twice;
  nor is an answer to an invitation.
- An event changed here that was deleted in the account isn't lost either. When
  you keep it, it is made there again as a new event, a series with its changed
  days and without those taken out; otherwise it goes here too. Its guests are
  invited again, and the choice says so. A meeting somebody else organized comes
  back without its guests. Choosing the
  account's version of a series also takes back a "this and following" that
  wasn't sent yet.
- An event needs a time: a start, or for an all-day event a day. Without one,
  or when it would end before it starts, nothing is saved and the answer says why.
  An end that is left out becomes one hour, or that one day.
- One change never holds up the others. A change that can't be sent at all counts
  as refused (next line). A fault nobody knows is tried eight times, with longer
  and longer pauses, and then counts as refused too. Only an account that can't be
  reached, answers with something else (a Wi-Fi sign-in page) or wants a new
  sign-in lets everything of that account wait.
- An event that ends before it starts, in a file you import, ends at its start.
- When the account refuses a change, the event stays here and says so, with
  **Try again**. The sidebar shows how many there are. A refused delete shows
  the event again. Changing or deleting the event also sends it again.

### Online calendars

The calendars of Google, Nextcloud, CalDAV and Microsoft accounts are shown and
changed like those on this computer, and stay the same on both sides: new,
changed and deleted events, repeating ones with their changed days, reminders,
guests and answers.

- **CalDAV and Nextcloud**: the calendars are found from the server's address.
  Details of an event that this app doesn't know stay in it when it is changed
  here. When there are no calendars at the address, the account says so.
- **Microsoft**: an event there has one reminder, so the earliest is kept. A
  repeat that Microsoft doesn't know, such as the 1st and the 15th of each month,
  is refused and shown as not in the online calendar. A declined event leaves the
  calendar, as in Outlook. The text of a Teams meeting stays as it is. This was
  not yet tried with a real Microsoft account. A work or school account usually
  needs the approval of the organization's administrator first.
- A calendar you may only read there can't be changed here.
- A server in your own network without encryption (`http://`) gets the password only
  after it asks for it, and not as plain text when it offers a safer way. A server that
  asks for nothing this computer knows gets no password. Contacts does the same.
- **Guests**: a Microsoft account, and a CalDAV server that sends invitations,
  email the guests about every change. There is no quiet change then: the app
  asks before a drag, a save or a delete, and refuses to import a file with
  guests. A CalDAV server without invitations emails nobody.
- When an account can't be synced, the sidebar says that not all calendars could
  be synced, and doesn't show a new time of the last sync.

### Synchronization honesty

A calendar with many events is read page by page to the end. When an account
no longer knows how far it was read, all of it is read again, and events
deleted there meanwhile are removed here.

Only a whole answer of the account removes events here. When an answer is cut
off, has no list or can't be read, nothing is deleted, the sync is reported as
failed and the same is asked again next time. A single event that can't be read
stays here as it is.

### Many events at once

When more than 10 events and more than a fifth of a calendar would go in one
sync, or all of them, nothing goes before you have answered. A repeating event
counts as one.

- Many are gone in the account: **Keep Them Here** puts them into the calendar
  on this computer, **Delete Them Here Too** removes them.
- Many were deleted here (those sent within a day count too): **Bring Them
  Back** shows them again, **Delete Them There Too** deletes them in the account.
  What you changed in an event before you deleted it goes to the account then
  too. For a single day of a series that isn't so yet: such a change stays on
  this computer only.

A notification says so once, and the question stands at the end of the sidebar
until it is answered. The Assistant and `os-cfg calendar` have
`sync-questions` and `answer-sync`.

### When an account is removed

- Removing an account in Settings removes its calendars, their events and the
  changes that wait for it from this computer. Nothing is deleted in the account
  and no guest gets an email. Calendars kept on this computer stay.
- If changes were never sent to the account, Settings says how many are lost
  before it removes anything, and offers **Send first** when the account can be
  reached. Only the person can agree to lose them, in Settings or in a terminal;
  the Assistant is refused.
- While the account is being removed, its calendars take no change, and Calendar
  says why. When the person doesn't remove it after all, they do again.
- An account that is signed out, paused, or missing because the list of accounts
  can't be read removes nothing.
- When the computer goes off in between, the next login finishes the removal.
- A calendar that an earlier version left behind is shown in the sidebar with two
  choices: **Keep on This Computer** puts its events into a calendar of this
  computer, **Remove From This Computer** deletes it here. The Assistant has the
  same with `os-cfg calendar sync-questions` and `answer-sync`.

### What Sync reports

**Sync** reports success only when every connected account synchronized.
When any account fails, the sync is reported as failed and names the
account. The other accounts are still synchronized and re-read. A sync
requested while one is already running is reported as joined to it, not
as a fresh success. Local readback never proves remote freshness.

### Going back to the previous version

The previous version of the system can be started again after an update and
opens the same calendar. Everything stored here keeps the form version 0.3.0
reads and writes, so it shows, saves and uploads events made by the newer one,
and the newer one takes over what was changed there.

Once after the update, a few older entries are corrected (the time zone of
events made on this computer, and changes an account refused). Before that a
whole copy of the calendar is put beside it (`calendar.db.before-update`) and
removed after 30 days. The correction happens completely or not at all. Without
room for the copy nothing is corrected, the calendar works as before, and the
next start tries again.

### iCalendar (.ics) trust rules

- An imported or opened `.ics` file is untrusted text. Opening a file imports
  it into a local calendar and never uploads it to an online account without
  an explicit choice.
- A file is imported whole, or not at all when something goes wrong. A file of
  more than 8 million characters is refused with a notice.
- An export holds every event of the chosen calendar, or of all calendars that
  are shown. The Assistant's `calendar.ics.export` returns a long calendar in
  parts, each a complete file (`nextEvent` → `fromEvent`).
- Exported `.ics` text is built so that no field can add lines or properties:
  line breaks in names, titles, places, notes, guests, rules and links are
  escaped or removed. Guest names never break out of their quoted value. An
  exported series lists its skipped instances (`EXDATE`), and importing it
  keeps them skipped.

### What is read from an .ics file

- Names, titles, places and notes are read as they were written, also with
  colons, semicolons, backslashes and line breaks. Our own export comes back the
  same.
- A reminder comes when the file says: minutes to weeks before the start,
  counted from the end, or at a fixed time. One that comes after the start can't
  be kept and is left out. No reminder is made up.
- The link of a meeting (Google Meet, Zoom, Teams, or one the file calls a
  meeting) becomes the event's **Join Video** button.
- An event that says no day, or one that can't be read, is left out; the other
  events of the file are still imported, and the notice says how many there
  were. It is never put at the present time.

[Back to Calendar](../calendar.md).
