---
title: AppMageOS Unified Calendar Architecture & Scheduling Specification
description: Comprehensive architecture, SQLite storage, two-way sync, recurrence engine, and UX specifications for AppMageOS Unified Calendar and Google Calendar integration.
guide: architecture
version: 0.1.0
last_updated: 2026-12-12
maturity: preview
---

# AppMageOS Unified Calendar

## Architecture, Sync, Data Model & UX Specification

**Status:** Implementation contract
**Initial providers:** AppMageOS Local Calendar + Google Calendar
**Future providers:** Microsoft 365/Outlook, CalDAV/Nextcloud, others through the same provider contract
**Synchronization:** Two-way
**Runtime:** Existing per-user AppMageOS server + WebSocket/RPC model
**UI:** Built-in Calendar web application served by the user server
**OS surfaces:** Calendar app, desktop Calendar widget, clock/calendar panel applet, notifications, People/Contacts surfaces, global search, `os-cfg`

---

# 1. Product Principle

Calendar is not merely a Calendar application.

It is an **OS-level unified scheduling service**.

There must be exactly one canonical local calendar/event model consumed by:

```text
                    Provider Accounts
                         │
                         ▼
               UnifiedCalendarService
                         │
              Canonical Calendar DB
                         │
       ┌─────────────────┼────────────────────┐
       │                 │                    │
       ▼                 ▼                    ▼
 Calendar App     Desktop Calendar       Clock Applet
                      Widget            / Event Markers
       │                 │                    │
       ├─────────────────┼────────────────────┤
       │                 │                    │
       ▼                 ▼                    ▼
 Notifications       Contacts /           Global Search
                     People Widget
                         │
                         ▼
                       os-cfg
                         │
                         ▼
                      AI Agents
```

**No widget, applet, notification subsystem or frontend may maintain its own copy of calendar data.**

All surfaces reference canonical calendar/event IDs.

---

# 2. Non-Negotiable Architecture Rules

Implementations MUST follow these rules.

### Rule 1 — Accounts Authority owns authentication

Accounts Authority is responsible for:

* account existence
* provider identity
* OAuth lifecycle
* token refresh
* pause/resume
* authentication status
* enabled services
* credential access

Calendar MUST NOT:

* store OAuth tokens
* refresh OAuth independently
* create another credential store
* scan home directories looking for accounts
* duplicate account state

---

### Rule 2 — UnifiedCalendarService owns calendar data

Provider adapters communicate with providers.

UnifiedCalendarService owns:

* canonical calendars
* canonical events
* recurrence
* local mutations
* synchronization
* conflict resolution
* search
* reminders
* attendee/contact linkage
* queries used by UI/widgets/applets/agents

---

### Rule 3 — Frontend never calls Google directly

Forbidden:

```text
Calendar UI → Google Calendar API
```

Required:

```text
Calendar UI
     ↓
CalendarRpc
     ↓
UnifiedCalendarService
     ↓
GoogleCalendarProvider
```

---

### Rule 4 — UI must always open from local state

Opening Calendar MUST NOT depend on network availability.

```text
Open Calendar
     ↓
render local DB immediately
     ↓
trigger background sync if stale
```

Never:

```text
Open Calendar
     ↓
spinner
     ↓
wait for Google
```

---

### Rule 5 — Provider data is normalized

No Google event object may leak into:

* Calendar UI
* widget framework
* clock applet
* Contacts
* notifications
* `os-cfg`

Only canonical AppMageOS event objects cross that boundary.

---

# 3. High-Level Backend

```text
Accounts Authority
       │
       ▼
Provider Registry
       │
       ├── LocalCalendarProvider
       │
       └── GoogleCalendarProvider
                  │
                  ▼
           Google Calendar API

                    ▲
                    │
             Provider Adapter
                    │
                    ▼
          UnifiedCalendarService
                    │
       ┌────────────┼─────────────┐
       │            │             │
       ▼            ▼             ▼
 CalendarStore  SyncEngine  RecurrenceEngine
       │            │             │
       ├────────────┼─────────────┤
       │            │             │
       ▼            ▼             ▼
 ReminderEngine Search      ContactResolver
       │
       ▼
   CalendarRpc
```

Do not create separate daemons unless there is a strong system-level reason later.

Calendar belongs inside the existing per-user service architecture.

---

# 4. Persistent Storage

Canonical directory:

```text
~/.local/share/appmage/calendar/
    calendar.db
```

Use SQLite.

Required:

```text
WAL mode
foreign_keys = ON
busy_timeout
transactional migrations
prepared statements
```

No MongoDB.

No JSON files as the authoritative event database.

No provider-specific parallel databases.

---

# 5. Core Calendar Table

```text
calendars
---------
id UUID PRIMARY KEY

account_id UUID NULL
provider_type
    local
    google
    microsoft
    caldav
    nextcloud
    future

provider_calendar_id NULL

name
description NULL

calendar_timezone

color NULL
foreground_color NULL

is_primary BOOLEAN
is_visible BOOLEAN
is_hidden BOOLEAN

access_role
    owner
    writer
    reader
    freebusy
    unknown

capabilities_json

sync_state
    never
    syncing
    healthy
    stale
    offline
    auth_required
    error

stable_sync_token NULL

last_sync_at NULL
last_success_at NULL
next_sync_at NULL
last_error NULL

created_at
updated_at
```

Unique constraint:

```text
(account_id, provider_type, provider_calendar_id)
```

Local calendars have:

```text
provider_type = local
provider_calendar_id = NULL
```

---

# 6. Calendar Capabilities

Never infer behavior from provider name.

Every calendar exposes explicit capabilities:

```json
{
  "read": true,
  "create": true,
  "update": true,
  "delete": true,

  "respondToInvites": true,
  "inviteAttendees": true,

  "recurrence": true,
  "editOccurrence": true,
  "editFollowingOccurrences": true,

  "reminders": true,

  "conferenceLinks": true,
  "createConference": false,

  "attachments": false,

  "freeBusy": true,

  "specialEventTypes": [
    "default"
  ]
}
```

The UI reacts to capabilities.

Example:

A read-only shared Google calendar:

```text
read = true
create = false
update = false
delete = false
```

The UI must not show editable controls merely because the provider is Google.

Google's CalendarList exposes the effective `accessRole`, including reader/writer/owner/free-busy roles, so the adapter should map those directly into this capability model.

---

# 7. Canonical Event Table

```text
events
------
id UUID PRIMARY KEY

calendar_id UUID NOT NULL

provider_event_id NULL
provider_etag NULL
provider_sequence NULL
provider_updated_at NULL

ical_uid NULL

event_kind
    default
    birthday
    focus_time
    out_of_office
    working_location
    appointment
    other

status
    confirmed
    tentative
    cancelled

title

description NULL
location NULL

all_day BOOLEAN

start_date NULL
end_date NULL

start_at_utc NULL
end_at_utc NULL

start_timezone NULL
end_timezone NULL

organizer_name NULL
organizer_email NULL

creator_name NULL
creator_email NULL

visibility
    default
    public
    private
    confidential

availability
    busy
    free

conference_json NULL

recurrence_json NULL

recurring_parent_provider_id NULL
original_start_at NULL
original_start_date NULL

is_recurring_master BOOLEAN
is_recurrence_exception BOOLEAN

user_response
    needs_action
    accepted
    tentative
    declined
    NULL

sync_state
    clean
    pending_create
    pending_update
    pending_delete
    conflict
    error

local_revision INTEGER

deleted_at NULL

created_at
updated_at
```

---

# 8. Date and Time Rules

This must be implemented correctly from day one.

## Timed event

Store:

```text
start_at_utc
end_at_utc
start_timezone
end_timezone
```

Example:

```text
10:00 Asia/Kolkata
```

may internally be:

```text
2026-08-26T04:30:00Z
timezone = Asia/Kolkata
```

Both pieces matter.

---

# 9. Never Store Only Local Wall Time

Forbidden:

```text
start = "10:00"
```

without timezone context.

Calendar events travel across:

* DST changes
* travel
* other countries
* provider APIs
* recurring schedules

Use IANA timezone identifiers:

```text
Asia/Kolkata
Europe/London
America/New_York
```

---

# 10. All-Day Events

All-day events MUST use dates rather than timestamps.

```text
start_date = 2026-08-26
end_date   = 2026-08-27
```

The end is exclusive.

Do NOT convert an all-day event into:

```text
2026-08-26 00:00 → 23:59:59
```

That creates timezone bugs.

---

# 11. Attendees

Separate table:

```text
event_attendees
---------------
id UUID PRIMARY KEY

event_id UUID

provider_attendee_id NULL

email
email_normalized

display_name NULL

contact_id UUID NULL

type
    person
    room
    resource

role
    required
    optional

response_status
    needs_action
    accepted
    tentative
    declined

is_self BOOLEAN
is_organizer BOOLEAN

comment NULL

additional_guests INTEGER DEFAULT 0
```

---

# 12. Contacts Integration

Attendees MUST resolve through UnifiedContactsService.

Example:

```text
Event attendee:
alex@example.com

        ↓

UnifiedContactsService.resolveIdentity()

        ↓

contact_id = UUID-JOHN
```

Do not copy the full Contact object into calendar.db.

Store only:

```text
contact_id
```

plus the attendee's event-specific email/name representation.

---

# 13. Why Both Email and contact_id Are Required

The event invitation belongs to:

```text
john@company.com
```

but John's unified contact may later change.

Therefore:

```text
email = event identity
contact_id = AppMageOS person identity
```

Both must survive independently.

---

# 14. Event-to-Person Relationship

Expose:

```text
UnifiedCalendarService.getEventsForContact(contactId)
```

This becomes important for:

* Contacts app
* People widget
* QuickContactCard
* future contextual AI

Example Contact UI:

```text
John Doe

Next meeting
Today · 4:30 PM
Architecture Review

[Open Event]
```

---

# 15. People Widget Integration

The existing People widget MUST NOT maintain its own event cache.

It asks:

```text
CalendarRpc.getUpcomingForContacts([
    contactId1,
    contactId2,
    ...
])
```

Example widget:

```text
Family

Mina
Dinner · 7:30 PM

Sam
School event · Tomorrow
```

or:

```text
AppMage Team

Donald
Next meeting Thu 10:30 AM
```

Calendar remains authoritative.

---

# 16. Stable IDs for Widget References

Desktop widgets may store:

```json
{
  "calendarId": "UUID"
}
```

or:

```json
{
  "eventId": "UUID"
}
```

Never:

```text
Google event ID
```

and never event JSON snapshots.

If the event changes remotely:

```text
same AppMageOS event ID
    ↓
widget updates automatically
```

---

# 17. Event Attendee Resolution

ContactResolver should run when:

* event inserted
* attendee added
* Contacts database changes
* contact merge/split occurs

If John and Johnny contacts merge:

```text
old contact IDs
     ↓
contact redirect resolution
     ↓
Calendar attendee linkage remains valid
```

---

# 18. Recurrence Model

Recurring events are one of the easiest places to corrupt Calendar architecture.

Do NOT flatten every recurring occurrence into unrelated events.

Canonical storage must preserve:

```text
Recurring Master
       │
       ├── calculated occurrence
       ├── calculated occurrence
       ├── exception
       ├── calculated occurrence
       └── cancelled exception
```

Google itself distinguishes recurring masters, instances and exceptions. An exception is an individual occurrence modified relative to its parent.

---

# 19. Recurrence Storage

`recurrence_json` should preserve canonical recurrence rules:

```json
{
  "rrule": [
    "RRULE:FREQ=WEEKLY;BYDAY=MO,WE"
  ],
  "rdate": [],
  "exdate": []
}
```

Preserve provider recurrence rules sufficiently to round-trip them.

Do not translate recurring events into a simplistic:

```text
repeat = weekly
```

and discard the original rule.

---

# 20. Local Recurrence Expansion

Implement:

```text
RecurrenceEngine
```

Input:

```text
master event
requested time range
exceptions
```

Output:

```text
EventOccurrence[]
```

Example:

```text
query Aug 1 → Aug 31

Recurring master:
Monday 10 AM

       ↓

Aug 3
Aug 10
Aug 17
Aug 24
Aug 31
```

Only occurrences in the requested viewport/window need to be generated.

Rules are expanded by `rrule-temporal` (RFC 5545 on the Temporal API), never by
our own code. The engine adds the zone of the event (a repeat keeps its clock
time when the clocks change), EXDATE, RDATE and changed occurrences, and the
rules for editing "this", "this and following" and "all". What a person can
expect is in the Calendar app's own guide, `usage.md`.

---

# 21. Do Not Materialize Infinite Recurrence

Never generate and store:

```text
every Monday forever
```

Generate occurrences on demand.

Optionally maintain a small derived occurrence cache around:

```text
past 90 days
future 12 months
```

but that cache MUST remain disposable.

---

# 22. Canonical EventOccurrence

Frontend queries should receive something like:

```json
{
  "occurrenceId": "...",
  "eventId": "...",
  "masterEventId": "...",

  "start": "...",
  "end": "...",

  "isException": false,

  "title": "...",
  "calendarId": "..."
}
```

`occurrenceId` must deterministically identify:

```text
event + original occurrence start
```

for normal recurring instances.

---

# 23. Sync Recurring Masters, Not an Expanded Calendar

For Google canonical synchronization use recurring masters and exceptions rather than treating `singleEvents=true` expanded occurrences as the primary database representation.

Google documents that `singleEvents=true` expands recurring events into instances and omits the underlying recurring event, while normal listing preserves recurring events and exceptions.

We need the master because AppMageOS supports:

* offline recurrence
* whole-series edits
* occurrence edits
* following-occurrence edits

---

# 24. Recurring Event Edit UX

When editing a recurring occurrence:

```text
Save changes to:

○ This event
○ This and following events
○ All events
```

Likewise deleting:

```text
Delete:

○ This event
○ This and following events
○ All events
```

---

# 25. Google "This and Following"

Do NOT implement Google "this and following" by editing every future occurrence individually.

Google explicitly warns against this.

The proper Google model is:

1. shorten the original recurring event before the selected occurrence
2. create a new recurring event beginning with the selected occurrence

Google documents this two-operation method.

The provider adapter owns this behavior.

The frontend simply sends:

```text
scope = following
```

---

# 26. Reminders

Separate table:

```text
event_reminders
---------------
id
event_id

method
    os_notification
    provider_popup
    email
    provider_other

minutes_before

provider_managed BOOLEAN
```

Canonical reminders distinguish:

* provider reminders
* AppMageOS local reminders

---

# 27. AppMageOS Local Reminder

Even if Google has its own reminder:

```text
Google provider reminder
```

AppMageOS may also schedule:

```text
OS notification
```

if configured by the user.

These are separate concepts.

---

# 28. Provider Default Reminders

Each calendar may expose provider defaults.

Google supports:

```text
calendar default reminders
```

and event-level overrides.

Represent that distinction.

Do NOT copy calendar defaults into every event as if they were explicit overrides.

---

# 29. Reminder Scheduling

ReminderEngine operates entirely from local canonical data.

It should maintain the next pending reminder schedule.

Example:

```text
Event 15:00
Reminder 10 min before

→ local trigger at 14:50
```

No Internet required.

---

# 30. Reminder Rescheduling

Whenever an event changes:

```text
create
update
delete
sync update
timezone change
recurrence change
```

ReminderEngine recalculates affected reminders.

---

# 31. Desktop Notifications

Example:

```text
Architecture Review
Starts in 10 minutes

Sam Lee · Google Calendar

[Join] [Snooze] [Open]
```

Actions depend on event capabilities/content.

If no conference:

```text
[Snooze] [Open]
```

---

# 32. Notification Privacy

Calendar notification settings should support:

```text
Show full event details
Show title only
Hide details while locked
```

Never show private event content indiscriminately on the lock screen.

---

# 33. Conferencing

Canonical conference object:

```json
{
  "type": "google_meet",
  "joinUrl": "https://...",
  "phoneNumbers": [],
  "accessCode": null,
  "providerData": {}
}
```

Initial implementation:

**P0**

* detect meeting URLs
* display meeting provider
* Join button
* open safely

**P1**

* create Google Meet conference while creating event

Do not block Calendar v1 on conference creation.

---

# 34. Event Links

Store recognized links separately:

```text
event_links
-----------
id
event_id
type
    conference
    website
    document
    other

url
label
```

All URLs are untrusted input.

Validate before opening.

---

# 35. Two-Way Sync Architecture

Calendar is fully two-way.

```text
Provider
   ⇅
Provider Adapter
   ⇅
SyncEngine
   ⇅
Canonical DB
   ⇅
Calendar UI
```

Changes from either side converge.

---

# 36. Provider Is Authoritative for Provider Metadata

Google owns:

```text
provider_event_id
etag
sequence
server updated timestamp
provider recurrence identity
conference provider state
```

AppMageOS owns:

```text
canonical UUID
local reminder metadata
UI state
local search index
contact mappings
pending mutation state
```

---

# 37. Optimistic Local Writes

User actions must feel instant.

Example:

```text
Create Event
      ↓
SQLite transaction immediately
      ↓
event appears in Calendar
      ↓
enqueue provider mutation
      ↓
Google operation asynchronously
```

Never make user creation wait for network response.

---

# 38. Mutation Queue

Persistent table:

```text
calendar_mutations
------------------
id UUID

event_id UUID
calendar_id UUID

operation
    create
    update
    delete
    respond

scope
    event
    occurrence
    following
    series

payload_json

base_provider_etag NULL
base_provider_updated_at NULL
base_snapshot_json NULL

notify_attendees
    default
    all
    external_only
    none

state
    pending
    processing
    retry
    conflict
    completed
    failed

attempt_count
next_attempt_at NULL
last_error NULL

created_at
updated_at
```

This queue is critical user state.

---

# 39. Offline Creation

User offline:

```text
Create meeting tomorrow 10 AM
```

Calendar:

```text
event created locally
sync_state = pending_create
```

Display normally, with subtle pending indicator if necessary.

When network returns:

```text
mutation → Google → success
```

Then:

```text
provider_event_id assigned
provider_etag assigned
sync_state = clean
```

The canonical AppMageOS `event.id` NEVER changes.

---

# 40. Offline Update

Existing Google event modified offline:

```text
sync_state = pending_update
```

Store:

```text
base remote snapshot
local patch
base ETag
```

Do not overwrite the only copy of the previous remote representation.

That previous version is required for conflict detection.

---

# 41. Offline Delete

Delete provider event:

```text
deleted_at = now
sync_state = pending_delete
```

Hide it from normal UI immediately.

Do not physically delete the row yet.

After provider confirms deletion:

```text
remote deletion confirmed
    ↓
tombstone retained temporarily
```

Then cleanup later.

---

# 42. Sync Operation Idempotency

Every local mutation has a UUID.

Retries must not cause accidental duplicate events.

For provider creation:

```text
local event UUID
```

should be included in provider-private metadata where supported.

Google supports private extended event properties; the Google adapter can use one such private key as a correlation identifier.

Example:

```text
appmageEventId = UUID
```

Never expose private implementation metadata in the UI.

---

# 43. Initial Provider Sync

For each calendar:

```text
Begin initial sync
      ↓
fetch page 1
      ↓
transactionally upsert
      ↓
fetch page 2...
      ↓
all pages succeed
      ↓
store stable sync token
      ↓
mark healthy
```

If interrupted:

```text
stable sync token does not advance
```

Restart safely.

---

# 44. Google Incremental Sync

Google Calendar provides `nextSyncToken`.

Algorithm:

```text
stable_sync_token
      ↓
events.list(syncToken)
      ↓
apply changed events/deletions
      ↓
paginate
      ↓
final page
      ↓
new nextSyncToken
      ↓
commit stable_sync_token
```

Google explicitly returns deleted entries during incremental sync and gives a new sync token only after the result set has been fully traversed.

---

# 45. Invalid Google Sync Token

Google may return:

```text
HTTP 410
```

meaning the sync token is no longer valid.

Do NOT immediately wipe the local calendar.

Correct behavior:

```text
mark calendar REBUILDING
        ↓
perform safe full synchronization
        ↓
reconcile existing canonical IDs
        ↓
replace provider snapshot
        ↓
preserve local pending mutations
```

Canonical AppMageOS IDs must be retained whenever provider identities still match.

---

# 46. Never Lose Local Mutations During Full Resync

This is non-negotiable.

Before rebuilding provider state:

```text
pending mutations
local-only fields
canonical IDs
```

must remain intact.

Do NOT implement Google's sample behavior literally if it says:

```text
clear local event store
```

Our local store contains more than a Google cache.

---

# 47. Sync Schedule

Calendar changes are important but do not require chat-style polling.

Recommended adaptive schedule:

### Calendar application actively open

```text
incremental sync every 5 minutes
```

with jitter.

---

### Normal desktop session

```text
every 15 minutes
```

with approximately ±20% jitter.

---

### Long idle period

```text
30–60 minutes
```

depending on power/network state.

---

### User writes an event

Upload mutation:

```text
immediately
```

No need to wait for timer.

---

### Calendar opened

If last successful sync is older than approximately:

```text
2 minutes
```

trigger background sync.

Still render local data first.

---

### Resume from sleep

If stale:

```text
wait a short randomized delay
then incremental sync
```

---

### Network reconnect

Wait approximately:

```text
5–20 seconds
```

for network to stabilize.

Then:

1. flush pending local mutations
2. fetch remote deltas

---

# 48. Why Upload Before Pull on Reconnect

Example:

User modifies meeting offline.

Meanwhile remote event also changes.

We have a pending local edit.

The sync engine must know this local mutation exists before reconciling remote state.

Therefore reconnect processing should explicitly coordinate:

```text
pending mutations
+
remote deltas
```

rather than blindly downloading remote state over local edits.

---

# 49. Conflict Detection

Do NOT use naive last-write-wins for everything.

Store:

```text
base snapshot
local patch
new remote snapshot
```

Compute fields changed remotely and locally.

Example:

Base:

```text
Title = Review
Location = Room A
```

Local:

```text
Location → Room B
```

Remote:

```text
Title → Architecture Review
```

No conflict.

Merge:

```text
Title = Architecture Review
Location = Room B
```

---

# 50. True Conflict

Base:

```text
Location = Room A
```

Local:

```text
Location = Room B
```

Remote:

```text
Location = Room C
```

This is a genuine conflict.

Do not silently overwrite either side.

Store:

```text
calendar_conflicts
------------------
id
event_id
mutation_id

base_json
local_json
remote_json

conflicting_fields_json

status
    unresolved
    resolved_local
    resolved_remote
    resolved_manual

created_at
resolved_at
```

---

# 51. Conflict UX

Example:

```text
This event changed elsewhere.

Location

On this device:
Room B

Google Calendar:
Room C

[Keep Mine]
[Use Google]
```

Only surface this when truly necessary.

Do not turn routine sync into dialogs.

---

# 52. Delete Conflicts

If:

```text
local update pending
```

but provider says:

```text
event deleted
```

do not silently recreate or discard.

Present:

```text
This event was deleted from Google Calendar while you were editing it.

[Keep as New Event]
[Discard Changes]
```

---

# 53. Provider Update Notifications

When creating/updating events containing attendees, user intent around attendee notifications matters.

Mutation contract:

```text
notify_attendees:
    default
    all
    external_only
    none
```

Google supports sending updates to all attendees or external attendees when insert/update operations are performed.

---

# 54. UX for Attendee Updates

For meaningful changes:

```text
Send updates to guests?
☑ Yes
```

For deleting:

```text
Cancel event and notify guests?
```

Do not silently suppress invitation updates.

---

# 55. Invitation Response

If current user is an attendee:

```text
Going?

[Yes] [Maybe] [No]
```

This invokes:

```text
CalendarRpc.respondToEvent()
```

not an arbitrary event overwrite.

Canonical state:

```text
user_response
```

changes optimistically and synchronizes asynchronously.

---

# 56. Local Calendar

AppMageOS must provide at least one local calendar:

```text
My Calendar
AppMageOS Local
```

Works without Online Accounts.

Capabilities:

```text
read
create
update
delete
recurrence
reminders
```

No network dependency.

---

# 57. New Event Target Calendar

When creating:

```text
Calendar:
[Personal – Google ▼]
```

Remember last-used writable calendar.

If only one writable calendar exists, don't force an unnecessary choice.

---

# 58. Calendar Main UX

Recommended desktop layout:

```text
┌────────────────────────────────────────────────────────────┐
│ ◀  Today  ▶     August 2026       [Month Week Day Agenda] │
├──────────────┬─────────────────────────────────────────────┤
│ + New Event  │                                             │
│              │                  Calendar                   │
│ Calendars    │                                             │
│ ☑ Personal   │                                             │
│ ☑ Work       │                                             │
│ ☑ Birthdays  │                                             │
│              │                                             │
│ Lists/filter │                                             │
│              │                                             │
└──────────────┴─────────────────────────────────────────────┘
```

---

# 59. Required Views

P0:

* Month
* Week
* Day
* Agenda

All four must query the same:

```text
CalendarRpc.getOccurrences(range)
```

No separate querying logic per view.

---

# 60. Month View

Each day cell:

```text
26

10:00 Architecture Review
14:30 Customer call
●  Birthday
+2 more
```

All-day events appear above timed events.

Overflow:

```text
+2 more
```

opens day preview.

---

# 61. Week View

Time grid:

```text
Mon Tue Wed Thu Fri Sat Sun

08:00
09:00     [Meeting]
10:00
11:00 [Design Review]
...
```

Support:

* drag event to reschedule
* drag bottom edge to resize
* click empty slot to create
* current-time indicator
* all-day strip
* overlapping event layout

---

# 62. Day View

Same time-grid implementation as Week, one column.

Do not build a separate event layout engine.

Reuse components.

---

# 63. Agenda View

Chronological grouped view:

```text
TODAY

10:00 AM
Architecture Review
Google · Donald

4:30 PM
Customer Demo


TOMORROW

All day
...
```

Agenda is ideal for narrower windows.

---

# 64. Navigation

Required:

```text
Previous
Today
Next
Date picker
```

Keyboard:

```text
T          Today
N          New event
← / →      navigation
M          Month
W          Week
D          Day
A          Agenda
Esc        close editor/dialog
```

Avoid stealing shortcuts when a text field is focused.

---

# 65. Quick Event Creation

Click an empty time slot:

```text
┌────────────────────────┐
│ Add event              │
│                        │
│ Title                  │
│ 10:00 – 11:00          │
│ Personal – Google      │
│                        │
│ [More options] [Save]  │
└────────────────────────┘
```

Fast creation should require minimal interaction.

---

# 66. Full Event Editor

Fields:

```text
Title

Start date/time
End date/time

All day

Timezone

Repeat

Calendar

Location

Video / meeting link

Guests

Description

Reminder(s)

Availability
    Busy / Free

Visibility
    Default / Public / Private

[Save]
```

Show advanced fields progressively.

Do not overwhelm quick creation.

---

# 67. Guest Picker

Use existing Unified Contacts person picker.

Typing:

```text
Don...
```

returns Contacts.

When a contact has multiple emails:

```text
Sam Lee

donald@company.com
donald@gmail.com
```

user chooses invitation identity when needed.

---

# 68. Do Not Require Contacts Membership

Calendar guests may be raw emails:

```text
person@example.com
```

without an existing Contact.

After use, Contacts may rank them as recent interaction identities, but Calendar must not automatically create permanent Contacts.

---

# 69. Event Detail Card

Click event:

```text
Architecture Review
Today · 10:00–11:00 AM

Google · Personal

Sam Lee
Alex Rivera

Google Meet
meet.google...

Location
...

[Join]

[Edit] [Delete]
```

If user is attendee:

```text
Going?
[Yes] [Maybe] [No]
```

---

# 70. Contact Interaction From Event

Click attendee:

```text
QuickContactCard
```

From event participant:

```text
Donald
[Mail] [Message] [Call] [Open Contact]
```

Calendar does not implement those communications.

It delegates through existing OS services.

---

# 71. Calendar Colors

Each calendar receives a canonical display color.

Priority:

```text
AppMageOS local override
       ↓
provider calendar color
       ↓
generated stable fallback
```

Never generate a new random color on each boot.

Google exposes per-user calendar colors in CalendarList metadata.

---

# 72. Event-Specific Colors

Preserve event-specific provider color metadata where available.

But UI should still make source calendar identity understandable.

Do not hardcode Google color IDs into frontend components.

---

# 73. Calendar Visibility

Sidebar checkbox:

```text
☑ Personal
☑ Work
☐ Holidays
```

This is primarily an AppMageOS view preference.

Changing visibility need not necessarily change the remote provider's `selected` setting.

Avoid unexpected remote settings changes.

---

# 74. Search

Use SQLite FTS5.

Index:

```text
title
description
location
organizer
attendee names
attendee emails
```

Query:

```text
CalendarRpc.searchEvents()
```

Search results:

```text
Architecture Review
Aug 26 · 10:00
Sam Lee
```

---

# 75. Global Search Integration

OS global search:

```text
architecture review
```

can return:

```text
Event
Architecture Review
Today · 10:00 AM

[Open]
```

Global search uses Calendar service, not calendar.db directly.

---

# 76. Desktop Calendar Widget

The existing Calendar widget must bind directly to CalendarRpc.

Widget configuration:

```text
Title
View
    Agenda
    Month
    Upcoming

Calendars
    All visible calendars
    selected calendars

Range
    Today
    Next 3 days
    Next 7 days

Maximum events
```

---

# 77. Calendar Widget Data Contract

Example:

```text
CalendarRpc.getWidgetAgenda({
    calendarIds,
    start,
    end,
    limit
})
```

Return canonical event occurrence objects.

Never maintain:

```text
widget-calendar.db
```

Never copy provider data into widget settings.

---

# 78. Calendar Widget Live Updates

When Calendar changes:

```text
UnifiedCalendarService
      ↓
event bus
      ↓
calendar-events-changed
```

Payload:

```json
{
  "calendarIds": ["..."],
  "eventIds": ["..."],
  "rangeHint": {
    "start": "...",
    "end": "..."
  }
}
```

Widget receives event and re-queries affected range.

Do not push giant full calendar payloads through the event bus.

---

# 79. Clock / Calendar Applet

The existing clock/calendar applet must use Calendar service.

For displayed month:

```text
CalendarRpc.getMonthMarkers(year, month)
```

Example response:

```json
{
  "2026-08-26": {
    "count": 3,
    "busy": true
  },
  "2026-08-27": {
    "count": 1,
    "busy": true
  }
}
```

Markers are derived.

They are not stored independently.

---

# 80. Clock Applet Selected Day

Selecting Aug 26:

```text
Wednesday, Aug 26

10:00 Architecture Review
14:30 Customer Demo
18:00 Dinner
```

Click event:

```text
Open Calendar at event
```

---

# 81. Clock Applet Refresh

Clock applet subscribes to:

```text
calendar-events-changed
```

If a relevant date changes:

```text
requery markers/agenda
```

Do not wait for applet reopen.

---

# 82. Calendar ↔ People Widget

People widget integration should support contextual event information without coupling the widget directly to calendar.db.

Example:

```text
John Doe
Meeting in 20 min

[Open]
```

Implementation:

```text
PeopleWidget
    ↓
ContactsRpc
    +
CalendarRpc.getUpcomingForContacts()
```

not:

```text
PeopleWidget → SQL joins across databases
```

---

# 83. Contact Detail Integration

Contacts should expose:

```text
Upcoming
Architecture Review
Today · 10 AM

Recent meetings
...
```

through Calendar RPC.

Do not place calendar event rows inside Contacts storage.

---

# 84. "Schedule" From Contact

Existing contact action:

```text
Schedule
```

launches Calendar creation with:

```text
attendeeContactId
```

Calendar resolves appropriate email.

Example:

```text
calendar://new?contact=<UUID>
```

or internal app launch payload equivalent.

---

# 85. Mail Integration

Mail and Calendar should integrate in two directions.

### Email → Calendar

For `.ics` invitation:

```text
Open Calendar Invitation
```

Calendar parses safely.

For ordinary email:

```text
Create Event
```

can prefill:

```text
title
participants if appropriate
source mail reference
```

but must not automatically create events from arbitrary email text.

---

# 86. Calendar → Mail

When invited attendees require notifications:

Provider handles invitation delivery when provider API supports it.

Do not separately send duplicate invitations through UnifiedMailService unless explicitly designed for a provider that requires it.

---

# 87. `.ics` Import

Support RFC iCalendar import.

Import flow:

```text
Open .ics
    ↓
safe parser
    ↓
preview
    ↓
choose target calendar
    ↓
Import
```

Never execute URLs or scripts contained in calendar data.

---

# 88. Calendar Export

P1:

```text
Export Event → .ics
Export Calendar → .ics
```

Local export only.

No account credentials.

---

# 89. Special Google Event Types

Canonical event model must preserve provider event kinds such as:

* focus time
* out of office
* working location
* birthday
* normal/default

Google exposes different `eventType` values and some have special restrictions.

P0 requirement:

**display and synchronize them correctly.**

P1:

**create/edit provider-specific special event types.**

Do not flatten them into ordinary meetings and lose semantics.

---

# 90. Working Location / Focus Time UX

Later UI may render:

```text
🏠 Working from home

⛔ Focus time

✈ Out of office
```

They still flow through canonical Calendar queries.

---

# 91. Free/Busy

Canonical interface:

```text
CalendarProvider.queryFreeBusy()
```

and:

```text
UnifiedCalendarService.getFreeBusy()
```

P0 local behavior:

calculate current user's free/busy from local canonical events.

Future remote participant availability can use provider API capabilities.

---

# 92. Busy Semantics

Events marked:

```text
availability = free
```

must not block free/busy.

Cancelled/declined events normally should not mark user busy.

---

# 93. Background Tasks

Routine synchronization must be silent.

Do NOT spam Global Task Runner with:

```text
Syncing Calendar
Syncing Calendar
Syncing Calendar
```

Use Global Task Runner only for significant operations:

* first large calendar synchronization
* full recovery synchronization
* large import/export
* substantial repair
* explicit user-triggered long operation

---

# 94. Sync Status UX

Small status:

```text
Updated 3 min ago
```

Problem:

```text
Google Calendar
Sign-in required
```

Click takes user to:

```text
Settings → Online Accounts
```

Calendar does not invent its own account login UI.

---

# 95. Account Pause

If Google account is paused:

```text
stop synchronization
stop mutation attempts
```

Existing locally cached events remain visible.

Optionally indicate:

```text
Account paused
```

in calendar source details.

---

# 96. Account Removal

When account removed:

1. stop sync
2. stop mutation processing
3. remove provider calendars/events after appropriate local cleanup
4. preserve local calendars
5. preserve unrelated provider calendars

If unsynchronized local mutations exist, WARN before destructive removal.

Example:

```text
This account has 2 calendar changes that haven't been synchronized.

[Cancel]
[Remove Anyway]
```

---

# 97. Calendar Removal

Removing/hiding a remote calendar from AppMageOS should not accidentally delete that remote calendar.

Distinguish:

```text
Hide calendar locally
Disconnect calendar
Delete remote calendar
```

The last operation should not exist unless explicitly supported and clearly confirmed.

---

# 98. Security — Credentials

Frontend never receives:

* access token
* refresh token
* OAuth client secret
* provider authentication headers

Provider calls occur server-side.

---

# 99. Security — Event Content

All provider event data is untrusted.

Render:

```text
title
location
description
attendee names
```

as text.

Never inject provider HTML into trusted app DOM.

If rich content is supported later, sanitize through a strict trusted renderer.

---

# 100. Security — URLs

Meeting links, document links and websites must be validated.

Allowed common schemes:

```text
https:
http:
mailto:
tel:
```

where appropriate.

Reject:

```text
javascript:
data:
file:
```

unless a separate safe explicit workflow exists.

---

# 101. Security — Attachments

Calendar attachments:

* never auto-download arbitrary attachments
* use safe file handling
* planned, not in 0.4: feed downloads through the antivirus/file safety pipeline
* no automatic execution

---

# 102. Security — Descriptions

A malicious invitation may contain:

```html
<script>...</script>
```

or fake links.

Calendar must render provider descriptions safely.

Calendar's WebSocket/RPC context must never be exposed to event content.

---

# 103. Backup Classification

Always protect:

```text
local calendars
local events
pending provider mutations
conflicts
local reminders
widget preferences
calendar visibility preferences
```

Provider-clean synchronized events are reconstructible but cheap enough to retain in backups initially.

---

# 104. SQLite Backup

Use SQLite-safe backup/snapshot behavior.

Never blindly copy:

```text
calendar.db
```

while ignoring active WAL consistency.

---

# 105. Storage Pressure

Calendar metadata is comparatively small.

Never evict:

* local events
* pending mutations
* recurrence rules
* attendee data
* reminders

Derived occurrence caches and indexes can be rebuilt.

Attachments can follow normal AppMageOS storage-pressure rules.

---

# 106. Calendar RPC

Required initial RPC surface:

```text
CalendarRpc.listCalendars
CalendarRpc.getCalendar

CalendarRpc.getOccurrences
CalendarRpc.getEvent
CalendarRpc.searchEvents

CalendarRpc.createEvent
CalendarRpc.updateEvent
CalendarRpc.deleteEvent

CalendarRpc.respondToEvent

CalendarRpc.getUpcoming
CalendarRpc.getDay
CalendarRpc.getMonthMarkers

CalendarRpc.getUpcomingForContact
CalendarRpc.getUpcomingForContacts

CalendarRpc.getFreeBusy

CalendarRpc.listReminders
CalendarRpc.setReminders

CalendarRpc.getSyncStatus
CalendarRpc.syncNow

CalendarRpc.resolveConflict
```

Validate every input with existing RPC validation patterns.

---

# 107. `getOccurrences`

This is the primary UI query.

Input:

```json
{
  "start": "...",
  "end": "...",
  "calendarIds": ["..."],
  "includeCancelled": false
}
```

Output:

```text
EventOccurrence[]
```

It handles:

* single events
* recurring masters
* exceptions
* cancellations
* visibility
* declined filtering rules

Every Calendar view uses this API.

---

# 108. `getUpcoming`

Used by:

* clock applet
* Calendar widget
* dashboard surfaces

Input:

```text
from
limit
calendarIds
```

No duplicate query logic in those consumers.

---

# 109. WebSocket Event Contract

Calendar service should emit typed events such as:

```text
calendar-calendars-changed

calendar-events-changed

calendar-sync-state-changed

calendar-reminders-changed

calendar-conflict
```

Use IDs/range hints rather than serializing entire databases.

---

# 110. Frontend State

Frontend may cache currently rendered view state in memory.

It may NOT become authoritative.

A browser/WebKit reload should simply:

```text
reconnect
    ↓
query CalendarRpc
    ↓
restore canonical state
```

---

# 111. UI Optimistic State

RPC creation returns canonical local event immediately.

Example:

```text
createEvent()
    ↓
SQLite local commit
    ↓
return event
    ↓
UI renders
```

Provider synchronization follows asynchronously.

---

# 112. Pending Sync Indicator

Usually invisible.

If useful, subtle status:

```text
☁ syncing
```

Do not cover every event in technical provider status icons.

Only expose problems when actionable.

---

# 113. Provider Error UX

Example:

```text
Could not synchronize this event with Google Calendar.

Your changes are saved on this device.

[Retry]
[Details]
```

Do not say:

```text
Event creation failed
```

if the local event was successfully preserved.

---

# 114. Local Event Deletion

Local calendar event:

```text
delete immediately
```

with short undo capability.

Provider event:

```text
optimistically hide
enqueue provider deletion
```

Undo before mutation finalization where possible.

---

# 115. Undo

Provide transient undo for:

* delete event
* move event
* resize event

Example:

```text
Event moved to 3:00 PM
[Undo]
```

Undo generates another canonical mutation rather than hacking frontend state.

---

# 116. Drag-and-Drop Between Calendars

Moving an event between calendars is potentially complex.

P0:

Allow drag/time movement inside same calendar.

For moving across calendars:

```text
Move to Work Calendar?
```

implement as provider-aware operation.

It may require:

```text
create destination
+
delete source
```

Do not blindly update `calendar_id` locally and assume providers support it.

---

# 117. Calendar Creation

P0:

Create AppMageOS local calendars.

P1:

Create remote secondary Google calendars.

Do not block main Calendar functionality on remote calendar-management features.

---

# 118. Calendar Settings

Calendar app settings should include only Calendar-specific preferences:

```text
Default view

Week starts on
    Monday
    Sunday
    system locale

Working hours

Default event duration

Default reminder

Show declined events

Show week numbers

Time format
    system
```

Account authentication belongs in Online Accounts.

---

# 119. OS Time Format

Honor AppMageOS/system preference:

```text
12-hour
24-hour
```

Do not hardcode one.

---

# 120. First Day of Week

Use locale/system preference by default.

Allow user override.

---

# 121. Clock Applet and Calendar Widget Consistency

If an event:

```text
moved from 10:00 → 11:00
```

the expected sequence is:

```text
Canonical DB update
      ↓
calendar-events-changed
      ↓
Calendar App updates
Calendar Widget updates
Clock Applet updates
People Widget contextual event updates
Notifications reschedule
```

There must be no separate synchronization between UI components.

---

# 122. Provider Contract

Every future provider implements approximately:

```text
CalendarProvider
----------------

listCalendars()

initialSync(calendar)

incrementalSync(calendar, cursor)

createEvent(calendar, canonicalEvent, options)

updateEvent(calendar, providerEvent, patch, options)

deleteEvent(calendar, providerEvent, options)

respondToEvent(calendar, providerEvent, response)

getEvent(calendar, providerEventId)

getInstances(masterEvent)

queryFreeBusy(query)

normalizeCalendar(providerObject)

normalizeEvent(providerObject)

serializeEvent(canonicalObject)

getCapabilities(calendar)
```

Provider-specific complexity stays inside provider adapter.

---

# 123. Google Adapter Responsibilities

GoogleCalendarProvider owns:

* CalendarList mapping
* access role mapping
* sync tokens
* pagination
* event IDs
* ETags
* Google recurrence behavior
* Google attendees
* reminders
* conference metadata
* Google event types
* Google extended properties
* attendee notification parameters
* handling HTTP 410 sync-token invalidation

UnifiedCalendarService must not contain:

```text
if provider === "google"
```

for ordinary provider behavior.

---

# 124. Google Sync Query Stability

Google requires incremental synchronization requests to remain consistent with the original sync query and disallows several query parameters together with `syncToken`.

Therefore persist the sync configuration used for each source.

Do not casually change:

```text
event type filters
expansion strategy
visibility options
```

midstream while reusing an old sync token.

If synchronization semantics change:

```text
invalidate local provider cursor
perform safe full provider resync
```

---

# 125. No Google Push Infrastructure Initially

The system does not need AppMage cloud infrastructure merely to keep Calendar usable.

Initial Calendar implementation uses:

```text
incremental provider sync
+
adaptive polling
+
immediate local mutation upload
```

Provider push/watch may be added later as an optimization where practical.

The correctness architecture must not depend on push.

---

# 126. `os-cfg` Interface

Agents see canonical Calendar data.

Examples:

```text
os-cfg calendar list

os-cfg calendar today

os-cfg calendar upcoming

os-cfg calendar search "architecture"

os-cfg calendar get <event-id>

os-cfg calendar create ...
os-cfg calendar update ...
os-cfg calendar delete ...

os-cfg calendar respond <event-id> accepted

os-cfg calendar remind "Send the deck" --start 2026-12-11T09:00
```

Each `os-cfg calendar` command is also the Assistant's `os calendar` command, built from
one definition (`system-ui-server/src/server/ai/commands/cli/calendar.js`).
`create` and `remind` take the local time the person named and never default to now.

---

# 127. Agent Permission Model

Separate permissions:

```text
calendar.read

calendar.create

calendar.modify

calendar.delete

calendar.respond

calendar.invite

calendar.freebusy
```

An agent allowed to read events is not automatically allowed to invite 100 people to a meeting.

---

# 128. `os-cfg` Uses Stable IDs

Agents operate using:

```text
AppMageOS event UUID
AppMageOS calendar UUID
Contact UUID
```

Never force agents to understand Google IDs.

---

# 129. Implementation Sequence

Implement in this order.

## Phase 1 — Core DB

Implement migrations/tables for:

```text
calendars
events
event_attendees
event_reminders
event_links
calendar_mutations
calendar_conflicts
```

plus FTS indexes.

---

## Phase 2 — Local Calendar

Prove:

```text
create
read
update
delete
all-day
timezone
recurrence
reminders
attendees
```

without any provider.

---

## Phase 3 — Recurrence Engine

Prove:

* recurring master
* expansion
* exceptions
* cancelled occurrence
* edit one
* edit all
* edit following

before Google integration depends on it.

---

## Phase 4 — UnifiedCalendarService

Implement:

```text
range queries
upcoming
search
day markers
contact event lookup
mutation queue
event bus
reminder rescheduling
```

---

## Phase 5 — Google Read Sync

Implement:

```text
calendar discovery
full event sync
incremental sync
deletion handling
recurring masters
exceptions
attendees
reminders
conference data
special event types
```

---

## Phase 6 — Google Two-Way

Implement:

```text
create
update
delete
RSVP
attendees
notification semantics
recurrence scopes
offline mutations
retry
conflict handling
```

---

## Phase 7 — Calendar UI

Implement:

```text
Month
Week
Day
Agenda

quick create
full editor
event detail
recurring editor
filters
search
```

---

## Phase 8 — OS Integration

Connect the existing:

```text
desktop Calendar widget

clock/calendar applet

event markers

notifications

People widget

Contacts event context

global search

os-cfg
```

All through CalendarRpc.

---

# 130. Acceptance Tests

Do not call Calendar complete unless all of these pass.

### Local

* create local event
* reload WebKit
* event remains
* reboot/restart user server
* event remains

### Google initial sync

* connect Google
* calendars appear
* events appear
* recurrence appears correctly

### Remote update

* modify event on Google web
* AppMageOS syncs change
* stable AppMageOS ID remains unchanged

### Local update

* change event in AppMageOS
* Google receives update
* subsequent sync does not duplicate event

### Offline create

* disconnect network
* create event
* event appears immediately
* reconnect
* Google receives event exactly once

### Offline update

* edit existing Google event offline
* reconnect
* update uploads correctly

### Offline delete

* delete Google event offline
* reconnect
* provider receives deletion

### Conflict

* edit same field locally while remote field changes
* conflict is detected
* neither version disappears silently

### Recurrence

* weekly series renders correctly
* edit one occurrence
* edit entire series
* delete one occurrence
* edit this-and-following
* reload/reboot
* results remain correct

### Timezones

* create India event
* view while system timezone changes
* event maintains intended semantics

### All-day

* all-day event stays on correct date across timezone changes

### Attendees

* add Contact as guest
* event stores contact mapping
* RSVP works
* provider updates

### Contacts merge

* merge two Contacts
* Calendar attendee relationship remains valid

### Calendar widget

* event create/update/delete appears without widget restart

### Clock applet

* date marker changes correctly
* day's agenda changes correctly

### People widget

* upcoming meeting with a person updates when event moves

### Notification

* event move reschedules reminder
* deletion cancels reminder

### Account pause

* cached events remain visible
* provider requests stop

### Account removal

* Google events removed appropriately
* local calendars remain

### User-server restart

* pending mutation survives
* synchronization resumes

---

# 131. Explicit Anti-Patterns

Implementations MUST NOT do any of the following.

### ❌ Provider APIs in frontend

```text
Google API calls from Calendar.js
```

### ❌ Widget-specific database

```text
calendar-widget-events.json
```

### ❌ Clock-applet calendar storage

```text
clock-events.db
```

### ❌ Duplicate OAuth storage

Calendar must use Accounts Authority.

### ❌ Provider objects throughout application

No:

```text
googleEvent.hangoutLink
```

inside generic UI.

Use canonical:

```text
event.conference.joinUrl
```

### ❌ Expand recurring events permanently

Do not store infinite independent future events.

### ❌ Local writes waiting on Google

UI must be optimistic/offline-first.

### ❌ Clearing whole database on expired Google sync token

Rebuild provider state safely while preserving local state and canonical identities.

### ❌ Last-write-wins for genuine conflicts

Do not silently throw away user edits.

### ❌ Widget direct SQL

Widgets use RPC/service contracts.

### ❌ Separate calendar implementation for `os-cfg`

Agents use UnifiedCalendarService.

---

# 132. Final Architectural Invariant

Everything eventually reduces to:

```text
                       Google
                         ⇅
                 Provider Adapter
                         ⇅
                  Sync / Mutations
                         ⇅
                UnifiedCalendarService
                         ⇅
                   calendar.db
                         │
          ┌──────────────┼──────────────┐
          │              │              │
          ▼              ▼              ▼
      Calendar        Calendar       Clock /
        App            Widget        Applet
          │              │              │
          ├──────────────┼──────────────┤
          │              │              │
          ▼              ▼              ▼
      Contacts        People       Notifications
          Widget        Widget
             \           /
              \         /
                  os-cfg
                    │
                 AI Agent
```

One event.

One stable AppMageOS identity.

One synchronization engine.

Many presentations.

Future providers plug in below the UnifiedCalendarService boundary without requiring Calendar, widgets, Contacts, notifications or agents to know how that provider works.
