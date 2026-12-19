---
schemaVersion: 1
id: architecture/design/ui/window-memory-snapping-and-app-state
title: Window Memory, Snapping and App State
description: Snap windows to screen edges and a grid; reopen each app at its last size, position and workspace (separate options); reopen the apps that were open after a restart; placement profiles; and one shared mechanism that keeps every app's own settings and view state.
guide: architecture
version: 0.1.0
created: 2026-12-06T00:00:00.000Z
updated: 2026-12-16T00:00:00.000Z
tags: [windows, wayfire, compositor, apps, settings, assistant]
links:
  - architecture/design/ui/window-placement-tiling-and-layouts
last_updated: 2026-12-06
maturity: planned
---
# Window Memory, Snapping and App State

Three requirements belong together:

1. Windows snap when they are moved or resized: to the screen edges and corners, and to a grid.
2. An app reopens where it was last: its size, its position and its workspace, each a separate
   option. Restoring the open apps after a restart or re-login uses the same stored places.
3. Every app keeps its own settings and view state (Calculator's mode and history tape, a view
   choice, an open panel) with no per-app persistence code.

Everything builds on [Window Placement, Tiling and Layouts](window-placement-tiling-and-layouts.md):
`WindowSlots` computes every position, `WindowPlaces` stores places and layouts, and
`appmage/place-next` puts a new window in its place before its first frame. There is no second
placement path.

## Options (Settings > Windows and snapping, group `desktop-behavior`)

| Key | Default | Does |
|---|---|---|
| `snapToEdges` | on | Dragging a window to a screen edge or corner snaps it to that half or quarter (top edge: fills the screen), with a preview. |
| `snapToGrid` | on | When a move or resize ends, the window's edges snap to the nearest grid lines. |
| `isolateWorkspaces` | on | The dock and Alt+Tab cover only this workspace's windows, and each workspace has its own pinned apps (see below). Off: one dock, one pinned list, every window. |
| `snapGrid` | `medium` | Grid size: `fine` 24×24, `medium` 12×12, `coarse` 6×6 cells of the work area. 12 and 24 divide into halves, thirds and quarters, so grid snapping never fights the slots. |
| `rememberSize` | on | An app reopens at its last size. |
| `rememberPosition` | off | An app reopens at its last position. |
| `rememberWorkspace` | off | An app reopens on the workspace it was last on, and the desktop switches there. |
| `reopenAppsOnLogin` | off | After a restart or re-login, the apps that were open reopen in their places and workspaces. |
| `rememberAppState` | on | Apps keep their own settings and view state between openings. |

The Assistant reads and changes each one through the generated `setting:desktop-behavior.<key>`
commands (the schema's `intents`), like every other setting.

## Workspace-local dock (`isolateWorkspaces`)

Like GNOME's "isolate workspaces", on by default.

- **Which workspace a window is on.** The window list (the shell's foreign-toplevel bridge) has no
  workspace. `DesktopWindowService.normalizeToplevelSnapshot` reads the compositor's views
  (`appmage/list-views`, each view's main workspace and output) and pairs them with the windows by
  app id and title, and among identical ones by creation order (`desktop/WindowWorkspaces.js`).
  Every window in `listWindows` and in `desktop-window-state-changed` then carries
  `workspace: {x, y, output}`; native and in-shell app windows alike. A window with no view gets
  none and counts as on every workspace, so missing data never hides a window.
- **The dock** (`OsDesktopDock`) counts only windows on the workspace shown now on their output:
  running dot, window count, hover previews and the click (focus, cycle, minimise, restore). It
  follows the compositor's own state (`compositor-state-changed`, older sequences ignored), so a
  switch from any source updates it at once, then it re-reads the window list for windows moved
  between workspaces. An unpinned app with no window here is not shown. Clicking an app whose
  windows are all on other workspaces opens a new window here (`startupIntent: "new"`). The dock
  menu still lists every window of the app and jumps to it (activating a window on another
  workspace switches there).
- **Pinned apps per workspace.** The dock settings keep the global `pinnedAppIds` and
  `workspacePinnedAppIds: {"<n>": [...]}`, n the workspace number (1-based, row by row,
  `desktop/DockPins.js`). When on, `DesktopWindowRpc.getPinnedAppIds`, `setAppPinned` and
  `setPinnedAppIds` (the dock's drag) read and change the current workspace's list, or workspace
  `n` with `workspace: n`. A workspace without a list of its own shows a copy of the global list;
  its first change stores that copy with the change, so every workspace (also a newly added one)
  starts from the global list. When off, only the global list is read and changed, as before;
  the per-workspace lists stay stored, and a removed workspace's list is kept but unused. An
  uninstalled app comes off every list (`unpinFromEveryDockList`). The dock's local cache of the
  pinned list (`localStorage`) holds only the global list.
- **Opening an app never switches workspace** (`desktop/WorkspaceLaunch.js`, applied in
  `DesktopAppRegistryService.launchApp`, the one path the desktop icons, launcher, dock, Open with
  and the Assistant all use). An ordinary launch of an app whose reusable window is on another
  workspace: an app that can have several windows (`launchPolicy: "shared"`: Files, Terminal,
  Browser, Text Editor, ...) brings up its window on this workspace, the one used last when there
  are several (the server notes when each compositor view was last focused, `viewFocusTimes`), and
  opens a new window here when it has none here (the Home icon on workspace 2 opens Files on
  workspace 2); a file or folder goes to that window; a single-window app (`"singleton"`: Settings, App Center, the Assistant, ...) has
  its window moved here (`vswitch/send-view`) and then focused. A window already here, an explicit
  New Window, restore, warm or autostart, a background start, or the option off: as before.
- **Alt+Tab** is Wayfire's stock `switcher` plugin, which already lists only the current
  workspace's windows (`get_workspace_views()`: `WSET_CURRENT_WORKSPACE`), the same with the
  option on or off; an all-workspaces Alt+Tab would need our own switcher.

## Snapping

- **Edges and corners** are Wayfire's own `move` + `grid` plugins: `[move] enable_snap` shows the
  preview while dragging and `grid` performs the snap. The slots they produce (halves, quarters,
  full) are the same rectangles as `WindowSlots`' slots, so `slotOf` recognises them and a
  remembered place or a saved layout records a snapped window as its slot.
  `helpers/os-config/WindowSnapping.js` keeps `grid` in the plugin list and writes
  `[move] enable_snap` from `snapToEdges`, on each save and once when the session starts.
  Wayfire loads a newly listed plugin when `wayfire.ini` changes; nothing needs a new login.
- **The grid** is done by the session server, from the compositor's existing event stream
  (`appmage/subscribe-input`: view geometry and pointer buttons). While the left button is held,
  every window whose geometry changes is noted. When the button is released and that window has
  been still for a moment, `WindowSlots.snapToGrid` rounds its edges to the nearest grid lines,
  and the window is set there (`appmage/set-view-geometry`). A window that already fills a slot,
  is maximized, minimized, in mini mode, or is not an app window is left alone.

## Remembering where an app was (`desktop/WindowMemory.js`)

The same event stream tells the server where every app window is. `WindowMemory` keeps, per app,
its last place: a rectangle relative to the work area (so it survives a screen change) and its
workspace. It is saved, debounced, into `window-places.json` under `last`, when a window settles
after a move or resize and when it closes. Mini windows are not recorded; they have their own
place.

When an app opens (`DesktopWindowService.prepareLaunchPlacement`), the order is:

1. a mini start's corner (unchanged);
2. a layout being restored (unchanged);
3. a place the person explicitly remembered ("always open Files on the left") (unchanged);
4. its last place, shaped by the options: size and position give the whole rectangle; size alone
   centres the last size; position alone keeps the app's own size at the last position.

The compositor puts the window there as it maps, so nothing jumps. The workspace cannot be set
before the window exists, so `WindowMemory` sends the new window to its remembered workspace the
moment it maps, and switches the desktop there (a person who opens an app wants to see it).

### After a restart or re-login

`WindowMemory` also keeps the set of open apps (`session.open`). An app is removed from it a few
seconds after its window closes, and only when the compositor is still running then, so logging
out or shutting down (every window closing at once) never empties it. When the session starts and
`reopenAppsOnLogin` is on, the apps in that set reopen, each with its stored place and workspace
(not switching workspaces), once per compositor start: a session-server restart does not reopen
them again.

### Placement profiles

Profiles are the named layouts `WindowPlaces` already has (`saveWindowLayout`,
`restoreWindowLayout`, `deleteWindowLayout`). A saved layout now also records each window's
workspace, and restoring one sends each window back to it. Settings > Windows and snapping lists the saved
layouts with Restore and Delete, and saves the current windows under a name.

## App state (`AppViewState`)

An app declares which of its root component's properties are its state, and nothing else:

```js
export class OsCalculatorApp extends OsAppShellBase {
  static rememberedState = ["isScientific", "isHistoryOpen", "history"];
}
```

`OsAppShellBase` does the rest through `app-shell/AppViewState.js`:

- **Restore:** just before the app's `initialize()`, it reads the app's stored state
  (`AppStateRpc.getAppState`) and assigns each declared property through the component's own
  setter, so the app builds its view from them as from any initial value.
  An app may define `onStateRestored(values)` when a property needs more than its setter.
- **Save:** it reads the declared properties after each pointer or key interaction in the app,
  after each app command (a person or the Assistant), and when the window is hidden or closed. When
  the values differ from the last saved ones, it saves them (debounced). No app code is called;
  any property readable from the component works, whatever keeps it internally.
- **Storage:** `AppStateService` keeps one JSON file per app per user,
  `<user config>/app-state/<appId>.json`, at most 256 KB, written atomically. `rememberAppState`
  off makes reads return nothing and writes do nothing. `AppStateRpc.clearAppState` forgets an
  app's state ("reset the calculator").

Apps adopt it by declaring the keys: Calculator, Text Editor, Files and Media first.

## Limits

- Places are per app, not per window; a second window of the same app opens where the first was.
- Grid snapping happens after the drop, so the window settles onto the grid lines then; the edge
  snap shows its preview while dragging.
- Native and elevated windows (the installer) are not placed at launch; their places are still
  remembered from the event stream.
