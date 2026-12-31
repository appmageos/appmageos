---
title: Settings App
description: AppMageOS settings shell and system configuration categories.
status: active
date: 2026-07-30
guide: architecture
version: 0.2.0
last_updated: 2026-12-16
maturity: preview
---

# Settings App

## Purpose

Provide a unified settings center for shell, hardware, accounts, privacy, default apps, and OS behavior.

## Runtime Components

- Top-level app component: `OsSettingsApp`
- Shell component: `OsSettingsShell`
- Owning package: `subsystems/web-runtime/apps/settings/`
- Component-owned command/state helpers with shared lifecycle/execution
- Panel modules: `settings/src/client/components/panels/*Panel.js`
- Metadata source: `OSConfigurationRpc.getSettingsPanels`
- Configuration persistence: `OSConfigurationRpc`, plus domain RPCs for hardware, subsystems, Pro enrollment, and shell services.

## Human and agent control

Settings integrates with the desktop semantic control and automation framework through `ApplicationContract`:

- **Identity**: Builtin application `org.appmage.Settings` (`OsSettingsApp`, slug: `settings`).
- **Actual state**: The shell owns panel selection/load state, elevation and search. No automation-only mirror, private Feature factory or CommandRegistry remains.
- **Commands**:
  - `settings.panel.open`: Navigates to a discovered settings panel ID (`panelId`) and waits for internal panel readiness or locked status. Verified by confirming `activePanel` matches target and load phase is `ready` or `locked`.
  - `settings.search.set`: Filters actual rendered sidebar buttons/input and verifies their visibility/value, not merely an echoed cached query.
  - `settings.admin.toggle`: Awaits the normal elevation/revocation flow. Denial and unchanged state are not successful authorization.
  - `settings.panel.back`: Returns to the page shown before the current one (pages no longer shown are skipped). Verified by the active panel.
  - `settings.search.open`: Opens the highlighted search result (the top match unless Up/Down moved it), the same code path as Enter in the search box, and outlines the matching setting on that page. Verified by the active panel; with no match it fails with `TARGET_NOT_FOUND`.
  - `settings.person-step.start`: opens the page of a step that only the person can finish (`PersonSteps.js`) and points at its control. Verified by the step in `settings.state`.
  - `settings.sign-in-photo.show`: puts the person's own picture on the sign-in screen, after their yes (`asksPerson`). Verified by reading the account back.
- **What the Assistant asks for**: the Assistant can do everything on these pages that a person can. What matters most asks on a card each time (os-ui-controller.md): sync keys and computers, paired devices, permissions of apps and web sites, erasing drives, accounts' leftovers and caches, the server's address, and the Assistant's own rights. The sentences are in `helpers/settings-questions.js`; a target that isn't there asks nobody. A card about the Assistant's own rights lists everything that will no longer be asked.
- **Closed to the Assistant**, each named so in the method's declaration: passwords, recovery keys and the sync code (`secret`; it opens the page and hears only waiting, done or failed), "I've saved it" and "Keep these display settings?" (`question`), and the last step of a sign-in or of Keep (`inner`). A code shown on a page carries `data-secret`, so no reading step returns it, and no picture of the screen is taken while a code or key is shown.
- **Title bar**: Settings uses the shell title bar standard (app-spec.md, "Title bar"). Leading: Back (`settings.panel.back`), hidden with no history. Title: the breadcrumb `Section › Page`. Center: the always-visible search (`settings.search.set`, Ctrl+F; typing anywhere outside a field starts it). Trailing: the administrator lock, a human-only control because it opens the native approval. The page itself has no second search box or title. There is no Apply button (below).
- **States**:
  - `settings.state`: Synchronous reader exposing `{ activePanel, loadState, isElevated, searchQuery, searchResults, searchHighlight, saveState, lastSave, canGoBack, personStep }`. `personStep` is `{ step, panel, which?, state }` with `waiting`, `done` or `failed`. `saveState` is `idle`, `saving`, `saved`, `reverted` or `failed`; `lastSave` is `{ panelId, ok, error?, reverted?, at }`.
  - `settings.panels`: Synchronous reader listing all discoverable panels with metadata, categories, and administrator requirements.
- **Human UI binding**: Menus invoke root helpers; sidebar typing and semantic search invoke the same ordinary shell method. Native approval remains mandatory. Shared lifecycle registers once and disposes scopes/listeners.
- **Search keyboard model**: like GNOME Settings and macOS System Settings. While typing, the sidebar is filtered and its top result is highlighted (focus ring, `aria-selected`, and `aria-activedescendant`/`aria-controls` on the title bar's search box); nothing opens. Up/Down move the highlight (wrapping); a changed query resets it to the top. Enter opens the highlighted page (`SettingsSearchHighlight.open`, also `settings.search.open`) and outlines the first row whose text contains the query. Escape clears the search, closes the box and stays on the open page. No match: the sidebar shows "No settings match" (a status line) and Enter does nothing. Enter applies the typed text first if the title bar has not sent it yet.

## Every change applies at once

Decided 2026-12-16, for 0.3: Settings has no Apply button or pending state. Every change takes effect when it is made.

- **Pages that save themselves** (`static immediate = true`): each control calls its own RPC on change. When that is `OSConfigurationRpc.saveSettings`/`setSetting` within 4 s of a person's input, the shell shows the same "Saved" line, or "Couldn't save: reason" and reloads the page.
- **Every other page** keeps `save(shell)`; `SettingsChangeSaver` (owned by the shell) calls it after a change. A committed form-field change (`change` event: checkbox, select, slider release, text on blur/Enter, never `input`) triggers it; a control that is not a form field (tile, swatch, segmented button, chip, combobox pick, model picker, add/remove/reorder) calls `shell.changed()`. Changes within 300 ms are saved once; saves run one at a time, in order; a waiting change is saved before the next page loads. Success shows "Saved"; a thrown error or `{ success: false }`/`{ ok: false }` shows "Couldn't save: reason" and reloads the page from what is stored. `SETTINGS_CONFLICT` keeps its own "Changed elsewhere" message and reload.
- **Not saved on change**: `input[type=search]`, `[data-settings-view]` (view options such as "show all refresh rates", search-as-you-type boxes), and fields inside a `<form>` or `[data-settings-manual-save]`: multi-field forms keep their own Save/Cancel (password, new network, new user or account, account details, cloud drive/sync/backup set-up, environment, Focus mode, firewall rule).
- **Administrator**: a page whose save needs elevation asks for it when the change is made (`shell.ensureElevated()` inside `save`).
- **Display**: every display change applies at once, then shows "Keep these display settings?" (alertdialog, Keep focused) with a `DisplayPanel.REVERT_SECONDS` (15) countdown. Revert, Escape or the countdown save the previous settings back and reload the page; `save()` then returns `false` and the shell reports `reverted`, not "Saved".

Canonical app guides live in the owning package's `docs/`; publication inputs are
generated. Runtime metadata discovery derives the panel directory from the
generated package entrypoint. It does not import every panel. Appearance/presets,
avatar data and resource picker use lazy optional SDK subpaths. General OS
configuration/identity/audio/storage/elevation remain shared services.

Structural migration evidence is recorded separately; it does not establish
complete hardware, account, native approval or destructive-operation qualification.

## Modular Panel Contract

`OsSettingsShell` owns the window frame, sidebar, active-tab routing, administrator elevation, saving each change, async loading state, common operation status, socket subscriptions, and stale-load protection. Individual panel modules own only their domain data shape, markup, bindings, and save action.

Panel modules must export a default class with:

- Static metadata: `id`, `label`, `icon`, `position`, optional `adminOnly`, and optional `immediate` (true: the page saves each change itself; otherwise the shell calls `save(shell)` after each change).
- `render(shell, container)`: fetches or normalizes domain data, then replaces `container` content.
- Optional `bindEvents(shell, container)`: attaches event handlers after render.
- Optional `save(shell)`: persists the page's settings; the shell calls it after each change. Controls that are not form fields call `shell.changed()`.
- Optional live-update method for event-driven panels, for example `updateStatus(shell, container, status)`.

Panels must use shell helpers for common UI behavior:

- `shell.setPanelLoading(root, loading, message)` for category switching feedback.
- `shell.runPanelOperation(options, operation)` for buttons and toggles that perform immediate work.
  When it fails, the status line shows the page's `errorPrefix` and "Try again in a moment."; the error's own
  text goes only to the log. A page that knows better throws `new PersonError(shell.t("…"), { code, cause })`
  from `OperationError.js` inside the operation, and that sentence is shown. It never passes on `error.message`.
  The same holds for `save()`: a `PersonError` gives "Couldn't save: …", any other failure a sentence of our own.
- `shell.ensureElevated()` for `settings.system` operations.
- `shell.showStatus(text, type)` for short status messages.

This keeps slow tabs, install operations, account enrollment, and save actions visually consistent across Settings.

## Saving settings and concurrent writers

A settings group (`appearance`, `panel`, `desktop-behavior`, …) is one JSON document per user.
Several writers can change the same group: a Settings page, the desktop panel or canvas, Quick
Settings and the Assistant (`OSConfigurationRpc.setSetting`). Expected behaviour:

1. **Revision.** Every stored group has a revision: a short hash of the stored file
   (`"none"` while the user has no file). `OSConfigurationRpc.getSettings { name, withRevision: true }`
   returns `{ settings, revision }`; without `withRevision` it returns the settings object as before.
   `SETTINGS_CHANGED` events carry the new `revision`.
2. **Guarded save.** `OSConfigurationRpc.saveSettings { name, settings, expectedRevision, base }`
   writes only if the stored revision still equals `expectedRevision`. If another writer saved in
   between, the server merges by key: it compares `settings` with `base` (the document the caller
   read), and applies only the keys this caller changed onto the current document. Keys the caller
   did not change keep the other writer's values.
3. **Conflict is explicit.** If a key the caller changed was also changed to a different value by
   the other writer, nothing is written and the call fails with code `SETTINGS_CONFLICT`, naming the
   keys. If `expectedRevision` is stale and no `base` is given, it also fails with `SETTINGS_CONFLICT`.
   A guarded save never silently drops another writer's change.
4. **Result.** A guarded save returns `{ ok: true, revision, settings, merged, applied }` (`merged`
   is true when the key merge was used). A save without `expectedRevision` is the unguarded legacy
   save: it replaces the document and returns `true` when the settings are in force, or
   `{ ok: true, applied }` when they are not yet, so existing callers keep working until they adopt
   the guard. What `applied` says, and when a save fails although it was stored:
   [Stored is not yet in force](#stored-is-not-yet-in-force).
5. **Server read-modify-write.** Server paths that change part of a group (`setSetting`,
   `setAppearanceTheme`, `setPanel`, `setDesktopStyle`) read and write under the group's file lock,
   so a save from another caller cannot land between their read and their write.
6. **Settings app.** The Settings window records the revision and a copy of each group it reads
   through `getSettings`, and sends them with every save of that group, so every page is guarded
   without page-specific code. When a save fails with `SETTINGS_CONFLICT`, Settings shows
   "Changed elsewhere" with the keys, reloads the page with the current values, and keeps nothing
   half-applied. The recorded revision and copy always belong to what the page shows. When
   `SETTINGS_CHANGED` arrives for the open group, the new values, their revision and the drawing of
   the page come in one step. While a change made on the page is not stored yet, that step waits:
   the page keeps the old revision and copy, so another writer's change is merged or refused and
   never overwritten; only the page's own save renews them. After a merged save the copy is what the
   page sent. A page is left only when its changes are stored; a save that takes longer than three
   seconds keeps the page open and says so. A page takes no input while it is drawn again. Each
   opening of a page has its own element, settings and view of the shell. What a page still does
   after it was left (a late answer, a timer, an answered dialog) finishes its own requests, but
   draws, saves and changes nothing on the page that is open. When that is the same page, opened
   again, it reads and draws once more, so it shows what was changed. An action that asks for the
   unlock goes on in its own opening: unlocking updates the lock in the title bar and opens the page
   anew only where it showed its lock, or when the person unlocked in the title bar. Leaving and
   closing also wait for the saves a page makes itself, however long ago the change was made; when
   one fails while the window closes, the window stays open and says so.

Not yet guarded: the desktop canvas widget layout (`desktop-canvas`) and the desktop panel
(`panel`) still save unguarded from `desktop-shell`; they should adopt the same
`withRevision`/`expectedRevision`/`base` calls.

## Stored is not yet in force

"Saved" means that the setting works. A setting is a stored value and, for many groups, a part that
brings it into force: the compositor, the sound system, the clock, other programs. When that part
fails, the person is told so, in Settings, in quick settings, by `os-cfg` and by the Assistant, and
the page shows what is really in force.

1. **One answer.** Every way to save (`saveSettings`, `setSetting`, `setAppearanceTheme`, `setPanel`,
   `setDesktopStyle`, `updateSettingsStrict`) ends in one of these:

   | What happened | Answer |
   |---|---|
   | In force | `true`, or `applied: "now"` for a guarded save |
   | Stored, still being applied when the group's time is up | `applied: "pending"` |
   | Stored, takes effect by itself later (a keyboard layout at the next sign-in) | `applied: "later"` |
   | Not in force | the call fails with `SETTINGS_NOT_APPLIED`; `details` is `{ group, reason, saved }` |

   A failure is an error, not a field in the result, so a caller that looks at nothing cannot call it
   saved. `saved: false` means the earlier value is back, `saved: true` that the new one stays.
   `neither: true` means that the earlier value is stored again but does not work either; Settings
   then says so instead of "the earlier setting is back". While a change is `pending`, no answer says
   `verified`.
2. **What brings a group into force.** A helper in `helpers/os-config` bound to the group, or a
   function that a service gives with `OSConfigurationService.appliesSettings(group, fn)`. It returns
   when the setting is in force, returns `{ later: CODE }` when it takes effect afterwards, and throws
   `notInForce(CODE, message)` when it is not. It never only logs a failure. An exit code is not always
   an answer: `gsettings set` ends with 0 when nothing was written, so `OSProcessService.runUserCommand`
   reads its warning and reports a failure. All parts of a group run,
   also when one fails. `onSettingsSaved` is for services that only want to hear of a save.
3. **Time and the way back, per group** (`APPLY_RULES` in `helpers/settings-apply.js`). A save waits
   for its group's time at most, and waits with the group's file lock free, so a slow part holds up
   neither the page nor another reader. A part that has not ended after a minute counts as failed.
   When a part fails, the keys of that change get their earlier values again; they are announced with
   `SETTINGS_CHANGED` and brought into force. What somebody else saved in the group since stays.
   Exceptions:
   - `appearance` and `panel` keep the new value: the desktop reads it directly and shows it already;
     only another part missed it. `locale` and `regional` keep it when only other programs were not told.
     `keyboard` keeps it when one shortcut's keys belong to something else: the other shortcuts work,
     and that one gets its keys when they are free.
   - `audio` stores the earlier value again but does not send it to the sound system, because volumes
     also change outside this file.
4. **A failure after the answer** follows the same rule. The open Settings window hears
   `settings-not-applied` and shows the reason and the stored values; a notification that opens the
   right page says it too. It is told also when another key of the group was saved in between. Only
   when the same key was chosen anew is nothing told: that save has its own answer. An earlier value
   that is still being applied when the answer is given is told the same way if it fails.
   When the session server ends between storing and applying, nothing is told. `accessibility`,
   `desktop-behavior`, `keyboard` and `power` are brought into force again at its next start; the
   other groups are applied at the next change of the group.
5. **History.** A change that went back is not in the settings history; one that went back later
   counts as undone.
6. **Words.** Reasons are codes; `client/core/SettingsApplyText.js` has a sentence for each, in every
   language, and a general one for a code it does not know. A new code needs a sentence there.
7. **What protects shows what works.** For the firewall, the screen lock and the lid, a failure is
   shown as "Not protected", and the switch shows what this computer does now, whatever is stored:
   - `FirewallRpc.getPolicy` answers `enabled` (chosen) and `inForce` (the kernel filters by our rules
     now; `null` when that could not be read). Saving another rule never switches the firewall off
     because it was not working.
   - `PowerRpc.getState` answers `lock: { chosen, inForce }`, asked of systemd each time, and
     `lid: { now, locks }`, which is logind's own action while logind keeps the lid. Only a program
     that runs counts; one that waits to be started again does not, except in the first 30 seconds
     after the sign-in, when the answer is `null`.
   - The lock is looked at once a minute. One that ended is started again; if that does not help, a
     notification says so once, and again only after the lock had worked.
   - The Assistant and `os-cfg` get the same answer: settings with `live: "power"` in the settings
     schema are read from the system, with `chosen` and `inForce` beside the value.
   - App permissions and disk encryption need nothing extra: a permission is checked in the store at
     each use, and the encryption page reads the disk itself.
   - A new setting that protects gets a reason in `PROTECTS` (`settings-apply.js` and
     `SettingsApplyText.js`) and a state that is read from the system.
8. **Other writers.** A synced value that does not work on this computer stays as it was here, is not
   sent back as a change, and does not stop the other groups. A file changed by another program is
   brought into force the same way, but never written back.

`tests/settings-in-force.test.js` lets every registered group fail and compares the answer, the file and
the announced value with its rule. A group without a rule, or without a line in that test, fails it.

## What a group file keeps, and changing a default

A group's shipped defaults live in `system-ui-server/src/server/defaults/<group>.json`. The user's
file for the group keeps only what someone chose; every read returns the defaults with the file on
top. Expected behaviour (`helpers/settings-defaults.js`, `OSConfigurationService`):

1. **A read writes nothing.** With no user file, a read returns the defaults and leaves no file.
   (Before 0.3 the first read copied every default into the user's file.)
2. **A save keeps only chosen keys.** Callers still send the whole group. The file then keeps a key
   when it was already in the file, or when its value differs from the shipped default; a key left
   at its default and not stored before is not written. Once a person changes a key it stays in the
   file, even if they later set it back to the default value, so it remains their choice.
3. **Readbacks and events use the whole group.** `SETTINGS_CHANGED`, the settings cache,
   `updateSettingsStrict` readback and undo all work on defaults plus file, never the bare file.
4. **History records real changes.** The settings history compares the group as it read before and
   after a save, so a first save no longer records every default as a change "by you".
5. **Changing a shipped default.** Because files written before 0.3 hold every default, changing a
   default also needs an entry in `CHANGED_DEFAULTS` (`helpers/settings-defaults.js`): an id, the
   group, the key, the old value (`from`) and the new one. At session-server start, before the
   settings helpers run, each entry not yet applied for this user drops the key from the user's file
   when its stored value is still `from` and the settings history does not show anyone setting it
   (a single-key change counts; a key "set" inside an old whole-file save of several keys does not).
   The applied ids are kept in `settings-defaults-applied.json` in the user's settings folder, so
   each entry runs once: a person who later chooses the old value keeps it after the history
   forgets that choice. A user with no file is just marked done. The pass never fails startup; a
   group that could not be read is tried again next start. Never edit or remove a shipped entry.
   A list that people add to (the apps hidden from the launcher) is stored whole, so its entry names
   one item instead (`listed`): that item is taken out of the stored list and the rest stays.
6. **0.3 entries.** `desktop-behavior.rememberWorkspace` and `desktop-behavior.rememberPosition`,
   both `true` → `false` (apps open where the desktop places them). Found 2026-12-16 on the test laptop: the
   stored file still said `rememberWorkspace: true`, written by the old whole-file save, so apps kept
   jumping to their last workspace after the default changed.

Account sync still carries each portable key's value as read (defaults included), so the
first upgraded computer sends a changed default to the account as an edit; other computers on 0.3
already read the same value.

## Rendering names from devices, networks, accounts and apps

Wi-Fi SSIDs, Bluetooth device names, USB/PCI descriptions, printer names, account labels and
display names, user names and app names are data, not markup. SSIDs, Bluetooth names and USB
descriptors are chosen by whoever owns the radio or device; account display names come from the
remote provider. Every page renders them with `shell.escapeHtml` (text and attribute contexts) or
`textContent`, never raw in `innerHTML`. A name such as `<img src=x onerror=alert(1)>` shows as
that literal text.

## Online Accounts: what a button answers

A failed Pause, Resume or Sync is told to the person in a translated sentence; the error's own text goes to the log.

- `AccountRpc.syncNow` asks the mail, contacts and calendar services (`accounts/AccountSyncNow.js`) and answers per service
  `done`, `running` (it goes on after 20 seconds) or `failed`, or with a reason: `offline`, `network-sign-in`, `paused`,
  `nothing`. `lastSyncTime` changes only when every service is done. An account that holds its own connection (WhatsApp) is
  never asked.
- A change to an account that can't be saved is undone in memory too; what another call changed meanwhile stays.
- A sign-in (OAuth or CLI) lasts 10 minutes; one request to the provider 20 seconds. Whichever way it ends, it ends on the
  server and in the window: `expired`, `cancelled` (`AccountRpc.cancelOAuthFlow`, `cancelCliOnboarding`) or `failed` with a
  code (`denied`, a network problem, `failed`). `denied` also stands for an access that only an administrator may allow;
  the sentence then says what to do, from the provider's `signInNote`. An answer that comes after a cancel adds no account.
  Once the account is being saved a cancel is too late and says so (`cancelled: false`).
- Events and answers carry codes only, never the provider's words.

## What could not be read, and what was refused

- A page never shows an unread value as a fact: no "up to date", "off", "none" or empty list for a failed read. A page's main
  read isn't caught, so the shell shows its page with **Try again**; one card or list of a page says it itself
  (`panelProblems.js`). A page that refreshes by itself keeps what it showed when a later read fails.
- A service refuses with an error or with `ok: false`; both count as refused. The person reads a sentence of ours, chosen by
  the code (`helpers/problemWords.js`, `helpers/storageWords.js`); the service's message goes to the log only.
- A question answered with no, or a refusal, leaves the button usable. A form that a person fills in has no time limit; it
  ends when the connection to the session ends.
- A slow search (printers) never holds the page back; what it finds is added when it is there.
- `SystemRpc.getNetworkInterfaces` (`NETWORK_UNREAD`), `getBluetoothDevices` (`BLUETOOTH_UNREAD`), `getPrinters`
  (`PRINT_SYSTEM_UNAVAILABLE`) and `discoverPrinters` (`PRINTER_SEARCH_FAILED`) fail with a code instead of an empty answer.

## Default Applications

Default Applications is a modular panel. It normalizes app registry, association, behavior, and category settings before rendering. `desktop.default-app-categories` must be an array; empty objects or malformed values fall back to built-in categories so the panel never attempts to iterate `{}`.

Each change persists:

- `desktop.associations`
- `desktop-behavior`

Add/remove category actions persist immediately through the shared operation helper.

## Subsystems

Subsystems is a modular, administrator-only, immediate-action panel. It calls:

- `SubsystemRpc.list`
- `TaskRunnerRpc.listTasks`
- `SubsystemRpc.install`
- `SubsystemRpc.update`
- `SubsystemRpc.setEnabled`

`SubsystemRpc.list` merges locally installed subsystem state with the OSPortal artifact manifest. A subsystem can therefore be shown as available and installable before it is installed. App Center can offer Android and Windows software before a Box exists. Machines owns Box settings. This panel manages host extensions only.

Install and update operations run in the background through `TaskRunnerService`. Settings listens for `task-progress`, `task-list-updated`, and `subsystem-state-changed` to refresh progress bars and installed/enabled state.

## AppMage Account Realtime State

AppMage Account is an administrator-only immediate-action panel. `SupernetRpc` broadcasts `pro-status-changed` after enrollment, detach, retry, disable, and portal URL updates. Settings and Quick Settings subscribe to the same event so the OSPortal tile, details view, and Settings panel update without relogin or manual refresh.

The Settings panel must show visible progress for:

- Enroll Machine
- Refresh
- Retry Supernet
- Disable Supernet
- Log out

