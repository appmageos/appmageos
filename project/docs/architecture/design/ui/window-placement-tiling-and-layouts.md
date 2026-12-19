---
schemaVersion: 1
id: architecture/design/ui/window-placement-tiling-and-layouts
title: Window Placement, Tiling and Layouts
description: One place where window positions are computed; snapping, any size anywhere, tiling, remembered places, saved layouts, and windows that open in their place instead of jumping there.
guide: architecture
version: 0.1.0
created: 2026-12-05T16:08:48.118Z
updated: 2026-12-05T16:10:00.000Z
tags: [windows, wayfire, compositor, assistant]
links: []
last_updated: 2026-12-05
maturity: planned
---
# Window Placement, Tiling and Layouts

People and the Assistant can put any app's window anywhere, at any size. They can snap and tile
windows, remember where an app opens, and save and restore whole layouts. The backend is in
place; the desktop UI for it is tracked separately.

## Why

- A wake-word start of the Assistant opened its mini window in the centre of the screen. The
  window then glided to its corner (2026-12-05). A Wayland client cannot place its own window,
  and Wayfire's `place` plugin centres every new toplevel. So any position the server sets after
  the window maps is visible as a jump.
- Snapping only knew left and right halves, and nothing could remember or restore an arrangement.

## Pieces

| Piece | File | Does |
|---|---|---|
| Slots | `system-ui-server/src/server/desktop/WindowSlots.js` | The only place positions are computed. Fifteen named slots (halves, quarters, thirds, two-thirds, `center`, `full`) as fractions of the work area. Also converts between pixels and relative rectangles, and recognises which slot a rectangle fills. |
| Placing one window | `desktop/WindowPlacement.js` `placeWindow` | `slot`, `rect` (pixels, or shares with `relative: true`), `side` (older name for a half), `onTop`, `workspace`. Unmaximizes first, then confirms x, y, width and height from the compositor. |
| Places and layouts | `desktop/WindowPlaces.js` | `remember`/`forget` an app's place, `tile` 2–9 apps, `saveLayout`/`restoreLayout`/`deleteLayout`, and `launchPlacement` for the launch path. Stored in the user's `window-places.json` settings, relative to the work area, so places survive a screen change. |
| Launch hook | `DesktopWindowService.prepareLaunchPlacement`, called by `DesktopAppRegistryService.launchApp` | Before an in-shell window is created, tells the compositor where it goes: a mini start's corner (or where the user last dragged it), then a layout being restored, then the app's remembered place. Skipped when the app's window is already open and will be reused. |
| Compositor | `subsystems/wayfire-remote/src/appmage-remote.cpp` `appmage/place-next` | Holds `{appId, corner+margin \| x+y \| relative x/y/width/height, width?, height?}` for 8 s (`ttlMs`). In the transaction that maps that app's next toplevel, it sets the pending geometry and the `startup-x`/`startup-y` properties. Those properties make Wayfire 0.11's `place` plugin leave the window alone, so the first frame is already in place. Apps are matched by the `AppMageOS - <appId>` title suffix, as `focus-view` does. |

Relative rectangles are turned into pixels by the compositor, on the output where the window
actually maps. So the server never needs a work area before the window exists.

## RPCs (DesktopWindowRpc)

- `placeWindow`: one window, to a slot, a rectangle, on top, or to a workspace.
- `tileWindows {apps}`: 2 side by side, 3 in columns, 4 in quarters, a grid past that.
- `rememberWindowPlace {app, slot? | rect?}`: with neither, keeps where the window is now.
- `forgetWindowPlace`, `listWindowPlaces`.
- `saveWindowLayout {name, apps?}`, `restoreWindowLayout {name}`, `deleteWindowLayout {name}`.
  Restoring moves open windows and launches missing apps straight into their places, then
  confirms each one.
- `arrangeWindows` remains for arranging an app with the Assistant's own window while it works.

Each result is confirmed from the compositor. A window that doesn't reach its place is reported
as `NOT_CONFIRMED`, never as done.

## Limits

- A new compositor plugin loads only at a fresh login. Wayfire never really unloads a plugin
  (GNU_UNIQUE symbols). Until then `list-methods` lacks `appmage/place-next`; launch placement is
  skipped, and windows still move after they appear. Snapping, tiling and layouts work with the
  older plugin.
- Places are per app, not per window. A layout keeps one place per app.
- Elevated and native-process windows (the installer) are not placed at launch.
- An explicit place ("always open here") is kept here. Where an app was last (size, position and
  workspace, each an option), snapping to edges and a grid, and reopening the open apps after a
  restart are in [Window Memory, Snapping and App State](window-memory-snapping-and-app-state.md). An explicit place or a layout being restored wins over the last place.
