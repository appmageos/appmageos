---
title: Desktop Shell App
description: Root desktop canvas, wallpaper, desktop context menu, and app window host.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Desktop Shell App

## Purpose

Own the main authenticated desktop canvas. This is the web-native equivalent of the GNOME Shell desktop layer: wallpaper, desktop context menu, app windows hosted in the DOM where appropriate, and shell-level keyboard/mouse behavior.

## Framework Starting Point

- Component: `DesktopRoot`
- Components: `DesktopContextMenu`, `AppHost`, `WindowFrame`
- Service: `DesktopWindowService`
- Service: `WallpaperService`
- RPC: `DesktopWindowRpc`, `SystemRpc`

## MVP

- Render wallpaper.
- Render panel and dock child components.
- Host simple framework app windows.
- Desktop right-click context menu.
- Basic drag-to-move and resize for DOM-hosted app windows.
- Keyboard shortcuts routed through framework `HotkeyManager`.

## Later

- Desktop icons and folders.
- Drag/drop files to desktop.
- Workspace overview.
- Window snapping and previews.
- Separate WebKit windows for complex web apps.
- Integration with compositor toplevel state.

## Constraints

The desktop component models state and dispatches intent. Low-level Wayland/PAM/compositor operations remain in Rust shell or Bun host services.
