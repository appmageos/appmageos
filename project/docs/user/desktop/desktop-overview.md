---
title: Desktop Environment Overview
description: Visual overview of the AppMageOS desktop environment, canvas layers, and window supervisor.
guide: user
version: 0.1.0
last_updated: 2026-12-06
maturity: preview
---

# Desktop Environment Overview

Visual overview of the AppMageOS desktop environment, canvas layers, and window supervisor.



## Open Desktop

The desktop surface is active immediately upon logging into AppMageOS.

## Welcome tour

The first time you log in, a six-step tour points at the launcher, the dock and tray, Quick
Settings, the Assistant, Settings and the App Center. See [Welcome tour](welcome-tour.md) for
how to skip it, continue it and take it again.

## Desktop Surface Layers

The AppMageOS desktop consists of three primary Wayland LayerShell surfaces managed by the native Rust compositor shell (`os-shell`):

1. **Desktop Canvas Layer**: Sits behind application windows, supporting file/folder grid positioning, desktop widgets, wallpaper rendering, and right-click context menus.
2. **Window Layer**: Manages floating, tiled, and maximized application windows with responsive client-side decorations.
3. **Overlay & Panel Layer**: Fullscreen transparent overlay surfaces accommodating context menus, launcher grids, notifications, and top panel applets.

## Main Controls & Desktop Features

- **Drag-and-Drop Transfer**: Drag files seamlessly between the Desktop Canvas and the Web-Native File Manager.
- **Keyboard Grab Supervisor**: Overlays automatically request `Exclusive` keyboard focus when open (e.g. Launcher) and downgrade to `None` when dismissed.

## Key Desktop Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Super` | Open / close Application Launcher |
| `Super + W` | Open Workspace Overview |
| `Super + E` | Open Web-Native File Manager |
| `Super + Enter` | Open Web Terminal Emulator |
| `Super + L` | Lock Screen |

