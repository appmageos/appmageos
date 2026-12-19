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
- **Title bar**: Settings uses the shell title bar standard (app-spec.md, "Title bar"). Leading: Back (`settings.panel.back`), hidden with no history. Title: the breadcrumb `Section › Page`. Center: the always-visible search (`settings.search.set`, Ctrl+F; typing anywhere outside a field starts it). Trailing: the administrator lock, a human-only control because it opens the native approval. The page itself has no second search box or title. There is no Apply button (below).
- **States**:
  - `settings.state`: Synchronous reader exposing `{ activePanel, loadState, isElevated, searchQuery, searchResults, searchHighlight, saveState, lastSave, canGoBack }`. `saveState` is `idle`, `saving`, `saved`, `reverted` or `failed`; `lastSave` is `{ panelId, ok, error?, reverted?, at }`.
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
4. **Result.** A guarded save returns `{ ok: true, revision, settings, merged }` (`merged` is true
   when the key merge was used). A save without `expectedRevision` is the unguarded legacy save: it
   replaces the document and returns `true`, so existing callers keep working until they adopt the
   guard.
5. **Server read-modify-write.** Server paths that change part of a group (`setSetting`,
   `setAppearanceTheme`, `setPanel`, `setDesktopStyle`) read and write under the group's file lock,
   so a save from another caller cannot land between their read and their write.
6. **Settings app.** The Settings window records the revision and a copy of each group it reads
   through `getSettings`, and sends them with every save of that group, so every page is guarded
   without page-specific code. When a save fails with `SETTINGS_CONFLICT`, Settings shows
   "Changed elsewhere" with the keys, reloads the page with the current values, and keeps nothing
   half-applied. When `SETTINGS_CHANGED` arrives for the open group, the recorded revision and copy
   follow the new values.

Not yet guarded: the desktop canvas widget layout (`desktop-canvas`) and the desktop panel
(`panel`) still save unguarded from `desktop-shell`; they should adopt the same
`withRevision`/`expectedRevision`/`base` calls.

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

