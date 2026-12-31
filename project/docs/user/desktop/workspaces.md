---
title: Workspaces & Virtual Desktops
description: Managing virtual desktops, workspace overview grid, and moving windows across workspaces.
guide: user
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Workspaces & Virtual Desktops

Managing virtual desktops, workspace overview grid, and moving windows across workspaces.



## Open Workspaces Overview

- Press `Super + W`.
- Click the workspace indicator badge in the top panel.

## Using Workspaces

AppMageOS provides multi-workspace virtual desktop isolation:

### Creating & Switching Workspaces
- Click any workspace thumbnail in the Workspace Overview grid to switch to it. Each thumbnail shows the
  workspace's name (set in Settings > Workspaces); the current one is highlighted.
- Click **New workspace** at the end of the thumbnails to add one and go to it (up to 9 side by side).
- Click the arrows beside the large preview, or use `Ctrl + Alt + Left / Right`, to switch to the workspace on
  the left or right.

### Moving Windows Between Workspaces
- In the Workspace Overview grid, drag any window thumbnail and drop it onto the target workspace tile.

## Workspaces with several monitors

With more than one monitor, choose under **Settings > Workspaces > Several displays** what happens on the other
ones when you switch:

- **All displays switch together** (the default): every monitor shows the same workspace.
- **Only the main display switches**: what is on the other monitors stays in view. The shortcuts and the overview
  work from every monitor and switch the main one.
- **Each display on its own**: each monitor has its own current workspace. The shortcuts switch the monitor you are
  using, and the overview shows its name.

You can also ask the Assistant, for example "switch workspaces only on the main monitor".

## Configuration Table

| Setting | Description | Default |
|---|---|---|
| **Workspace Count** | Number of virtual desktops | 4 Workspaces |
| **Several displays** | What the other monitors do when you switch (shown with more than one) | All displays switch together |
| **Wrap Navigation** | Wrap around when switching past first/last workspace | Enabled |

