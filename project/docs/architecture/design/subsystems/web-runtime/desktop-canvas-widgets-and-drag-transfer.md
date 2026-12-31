---
title: Desktop Canvas, Widgets, and Drag Transfer
status: active
date: 2026-07-01
description: Technical preview documentation for Desktop Canvas Widgets and Drag Transfer.
guide: architecture
version: 0.1.0
last_updated: 2026-10-20
maturity: concept
---

# Desktop Canvas, Widgets, and Drag Transfer

## Component/package ownership

[Application Structure and Control Specification](app-spec.md) defines the
required contract: host owns placement/configuration/lifecycle; each widget
component owns behavior, commands and bounded state; its package owns linked
Markdown docs. Notes is now a real `DesktopNotesWidget` child with its own
renderer, eight editing/checklist commands, bounded state and DOM bindings.
Canvas retains placement, archive/restore and persistence of the same real record;
it does not aggregate the child executor. Bulk widget state exposes each mounted
child's ephemeral component incarnation alongside stable widget/workspace/note
identity. Repeated Notes share semantic IDs but require exact component targeting;
ambiguous calls refuse, and retired bindings cannot retarget another note.

Other widgets are mostly rendered inside `OsDesktopCanvas`, not through the framework
dashboard `WidgetBase`. Notes extraction is a behavior-preserving
component refactor, not just a filesystem move. Keep existing widget IDs/workspace
targeting, persistence and accepted control behavior. No parallel widget agent
catalog or automatic qualification claim accompanies this design.

## Existing Align Icons contract

`desktop.icons.align` targets the current workspace and the mounted icon set.
The existing context-menu operation uses the same executor. It preserves the
current grid and widget-avoidance algorithm, but includes application shortcuts
as well as file and system icons. Compute the complete plan before writes;
duplicate/unaddressable mounted identities, stale workspace or unavailable
bounded placement fail before writes. Recheck retained nodes before mutation and
after persistence; later replacement fails `STALE_TARGET` instead of verifying
another incarnation. Never roll back by silently overwriting a newer surface.
Verification checks exact retained nodes and independently saved positions;
unrelated workspace positions and widget/content records remain untouched.
Public results expose only an icon count, not private file paths. This does not
qualify drag/drop, file manipulation, arbitrary position setters or groups.

## What widgets show

These rules are what the widgets promise; tests cite them by number.

- **W1.** A Clock & Weather widget without a chosen place shows the weather of the city its time zone is named after. The
  city is looked up by its name; the computer's address is never used. A time zone without a city (UTC) asks for a place.
  The place every widget used to start with (Bengaluru's coordinates) counts as chosen only in India's time zone.
- **W2.** A weather place is chosen by its name, from the places found. Nobody types coordinates, and a new name is never
  saved with the old numbers, neither from the settings nor through `desktop.widget.clock.configure`.
- **W3.** A forecast that can't be read is said in the widget. The last forecast stays; the next refresh asks again.
- **W4.** The News widget names its source: the top stories of Hacker News.
- **W5.** The apps of a Quick Links widget can be added, removed and put in order, in its settings and with
  `desktop.widget.quicklinks.set`. Only installed apps can be added.
- **W6.** Widgets show words in the person's language, never an error code. A month starts on the weekday chosen in
  Calendar.
- **W7.** A system monitor that can't be read is said, and is asked again every 20 seconds.
- **W8.** A change to the desktop that can't be saved is said on the desktop and saved again every 15 seconds until it
  works. Only a saved change is there after a restart.

## Clock-zone validation boundary

Clock/World configuration validates its zone list before changing any widget
preference. Accept at most 64 bounded strings supported by the current Intl
time-zone formatter; keep aliases as supplied rather than inventing a hand
maintained zone registry. Invalid configuration leaves the form open with a
sentence that says what to correct. Formatter validation uses a 128-entry cache so refreshes
do not recreate validators for unchanged zone identifiers. The accepted zone
semantics come from the [Intl formatter contract](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/DateTimeFormat/DateTimeFormat).
The error does not save or rerender. Existing persisted invalid
zone data is not silently rewritten: that widget says that a zone isn't known
while later widgets continue refreshing. Empty lists retain existing behavior.
This is a safety boundary, not by itself semantic zone-control coverage.

### Clock/World configuration closure

The existing configuration form and agent execution share one bounded mutation
path, not separate weather or time-zone implementations. `desktop.widget.clock.configure`
targets an exact widget ID and current workspace; it accepts only existing fields:
`zones` for Clock/World and `showWeather`, `location`, `latitude`, `longitude` for
Clock. All supplied fields are validated before mutation. Coordinates must be
finite and within geographic bounds. World refuses weather fields. Invalid zones,
duplicate widget identities and stale workspace/retired widget targets fail closed.

`desktop.widget.clock.state` is an explicit targeted read of these preferences;
bulk discovery does not expose location coordinates. Verification checks the
current widget and independently saved settings. A successful update means saved
preferences, not successful network weather retrieval or pixel/time accuracy.
The Clock's persisted explicit `showWeather: false` must survive layout loading;
legacy missing values retain the original enabled default. Local primary zone,
global 24-hour preference and existing rendering remain unchanged. The human
form uses the same validator/mutator and keeps the dialog open on failure.

## Runtime ownership

### Widget gallery favorites

Existing shortlist stars use `desktop.widget.favorite.set` with installed catalog
type, exact current workspace and explicit boolean. Membership remains the global
existing `layout.widgetFavorites` field. Semantic and mounted star use the same
mutator and independently saved membership verifier. A non-gallery user composer
is not replaced; capture a currently open gallery before the save and refuse if
it is replaced/dismissed before repaint. No gallery is opened by a command when
none was present. Unknown/uninstalled types, duplicate stored target membership,
malformed flags and stale workspace fail explicitly; unrelated favorites/order
are preserved. Widget discovery includes catalog favorite flags, not another
registry. This does not install/uninstall content or create a widget.

### Existing icon-group lifecycle

**Pending/dormant, not qualified:** current `render()` does not mount
`renderGroups()` and the normal desktop menu has no group-create entry. The shared
foundation below is host-tested but disabled when `.desktop-groups` is not mounted;
live state reports `not-mounted`. Restoring the product UI is a separate decision,
not silently added during desktop qualification. Do not claim these jobs usable
or ship them as qualified from host-only evidence.

Use the existing `layout.groups`, not a second registry. `desktop.group.create`,
`desktop.group.rename` and `desktop.group.remove` target the exact current
workspace and stable group ID. Names are nonempty bounded literal text (40
characters, matching the existing create form); duplicate IDs and stale workspace
or record replacements refuse. Create returns the actual persisted group ID.
Remove changes only group presentation, never deletes member files. Verification
checks the exact current record and independently saved layout fields/membership.
Human creation, inline rename and context Remove share those same executors.
`desktop.groups.state` discovers bounded IDs/counts; `desktop.group.state` is an
explicit targeted read of name and member count, not arbitrary private file paths.
Drag membership, group member launch and positioning remain separate gates.

### System Status visible metrics

The existing four metric checkboxes (`cpu`, `memory`, `pressure`, `load`) share
a bounded setter with `desktop.widget.system.metrics.set`. The exact widget and
workspace are required; duplicate/unknown metrics or wrong widget types refuse
before writes. `desktop.widget.system.state` reads only selected metric IDs, not
process listings or arbitrary telemetry. Verification checks independently saved
preferences. An explicit empty selection renders no metric cards rather than
silently restoring all four; legacy missing selection retains its default.
The health banner/subscription remains unchanged. This is configuration coverage,
not a claim of cross-hardware sensor accuracy.

Installed testing exposed two competing System Status writers: the telemetry
renderer and remote refresh's legacy Wi-Fi/audio/Bluetooth/battery tiles replace
the same body. The latter destroys metric markup without invalidating its render
cache, so selection cannot remain visible. Consolidate them into the existing
renderer: retain the four existing Settings shortcuts in a compact controls row,
store native control samples only in runtime memory, include them in the render
key and recheck the exact widget after asynchronous fetch. Never remove current
shortcut behavior merely to pass metric tests. Those shortcuts retain separate
launch/verification gates; metric selection does not assert them qualified.

`desktop.widget.system.settings.open` reuses the tracked native launch
helper for the four existing internal Settings views: wifi/audio/bluetooth/display.
Semantic and mounted buttons share this executor. An exact existing System
Status widget/workspace with an available runtime control sample is required;
wrong views/types, stale/removed widget or cancelled operation refuse. Verification
locks the same widget and native window incarnation, not Settings readiness.
Targeted `desktop.widget.system.settings.state` returns only available view IDs
and bounded error, never SSID/gain/battery samples. Test callers independently
resolve the exact launched window and ready internal view. No system setting is
changed by opening it, and URL subroutes are not invented.

### Registry-app shortcut launch

`desktop.shortcut.app.open` resolves the exact existing current-workspace app
shortcut and locks its record through launch/verification. Semantic execution,
double-click and context-menu Open use that same command and existing tracked
application launch helper. Missing/duplicate shortcut identities, stale workspace,
removed/replaced records and retired contracts fail explicitly; no default app
or newer shortcut is substituted. Verification proves native window/incarnation,
not application readiness; callers may wait on that exact app target separately.
Failures expose only a bounded typed code in targeted shortcut discovery and the
mounted icon's alert. Registry membership, launch/reuse policy and user data are
unchanged. This does not qualify arbitrary desktop files or third-party launch.

### System shortcuts

Home and Trash use intentional identities `home` and `trash`, not translated
labels or DOM positions. `desktop.system-icons.state` exposes only these two
visibility/error states. `desktop.system-icon.visible.set` accepts the exact
current workspace, identity and boolean; visibility is a global presentation
preference and is verified against independently saved layout and rendered
membership. It must preserve unrelated hidden entries and reject stale workspace
or unknown identities before mutation. Hidden icons can be shown again.

`desktop.system-icon.open` and actual double-click/context-menu Open share the
existing executor and tracked Files launch path. The verifier proves exact
native window/incarnation only, not directory readiness. The destination is
fixed by the shortcut identity; callers cannot substitute a path. Hidden icons
are not actionable. Failures surface a literal typed error, not a swallowed
promise or backend details. This does not qualify arbitrary Desktop files,
third-party launchers, Trash contents or drag/drop. Double-click retains its
existing event behavior ([DOM event reference](https://developer.mozilla.org/en-US/docs/Web/API/Element/dblclick_event)).

`OsDesktopCanvas` is mounted between the wallpaper and application-window layers.
It renders the user's `~/Desktop` directory as icons and stores presentation-only
positions, groups, widget instances, sizes, and configuration in the per-origin
desktop layout record. Files remain authoritative in the filesystem and are read
or changed exclusively through `FileManagerRpc`.

The canvas supports clock, calendar, multiple time zones, weather, news, notes,
and system-status widgets. Widgets use semantic theme tokens, responsive bounds,
and the global reduced-motion contract. Network-backed widgets degrade to an
explicit unavailable state and never block desktop readiness.

## Drag and file-transfer contract

### Calendar widget control

The Calendar widget is not the Calendar application or panel applet. Its route
stays `/desktop`; address one `widgetId` plus the current `workspace`, then lock
the desktop controller/generation through normal Live UI. Existing navigation
buttons and agents share `desktop.widget.calendar.month.set` (Gregorian year
100–9999, one-based month 1–12), `.date.select` (a real `YYYY-MM-DD`) and `.today`.
An explicitly requested `desktop.widget.calendar.state` returns only year/month
and selected date, not agenda/private event content. Previous/next use month.set;
no parallel registry or invented internal URL routes. Bounds/invalid dates fail
before writes, stale/duplicate/missing widgets fail explicitly. Operations flush
the ordinary layout and verify exact saved fields plus the same live identity;
mounted button behavior and original-layout preservation require installed tests.
Display labels remain localized, while semantic dates use Gregorian identifiers.
Years below 100 are deliberately outside this initial contract because the
existing renderer's multi-argument Date constructor interprets them as 1900s;
see [Date constructor semantics](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Date).

Host web-native surfaces exchange local files using `text/uri-list` with encoded
`file://` URIs and `copyMove` semantics. A private AppMage MIME type may accompany
the URI list only for presentation operations such as adding an icon to a group;
it is never the authority for file access.

Sandbox crossings use `org.freedesktop.portal.FileTransfer` and its
`application/vnd.portal.filetransfer` MIME type. The transfer key is resolved by
the receiver through `RetrieveFiles`; document-portal exports remain scoped to
the receiving application. Persistent grants continue to follow the file-broker
architecture rather than being inferred from a desktop drop.

## Persistence and geometry

### Shared presentation preferences

`desktop.widget.presentation.set` accepts exact widget/workspace plus a value
with optional `size` (compact/default/large) and `opacity` (0.45–1), at least one.
Existing size presets remain authoritative; no second layout registry. The
configuration form and semantic command share validation/mutation. State and
verification describe persisted preferred width/height/opacity, not a promise
of identical pixels: responsive renderer bounds may clamp displayed geometry.
Custom sizes survive opacity-only updates. The operation preserves unrelated
records/fields and rejects stale/duplicate/missing widgets or invalid values
before mutation. Actual form events and independent saved readback must pass.

### Quick Links launch

Quick Links keeps its existing application links. Address `widgetId`, workspace
and a unique existing `appId`; duplicates are ambiguous, not first-match wins.
`desktop.widget.quicklinks.open` and mounted buttons share one executor and the
existing tracked native launch verifier. The exact native window/incarnation
is proof of launch only, not app readiness or a domain task. Unlike a popup,
the widget remains visible. No arbitrary URL/process path is accepted and no
second application registry is introduced. Targeted `.quicklinks.state` exposes
bounded link identities and typed last-error code, not arbitrary component
state; launch failures are visible in the widget rather than silently swallowed.

Layout coordinates snap to an eight-pixel grid and are clamped to the logical
output. Output changes must retain items on-screen. Groups store file identities
separately from filesystem hierarchy; grouping an icon does not move the file.
Dropping a URI onto the desktop copies it to `~/Desktop` through the task-capable
file operation RPC.

## Verification

- Drag files between File Manager and Desktop in both directions.
- Verify file and directory icons, empty Desktop behavior, and grouped icons.
- Reopen the session and verify widget, note, group, and position persistence.
- Test light/dark themes, high contrast, reduced motion, and multiple resolutions.
- Verify network widget offline behavior and portal-mediated sandbox transfers.
