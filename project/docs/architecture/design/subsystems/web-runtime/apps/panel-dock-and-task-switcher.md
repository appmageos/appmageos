---
title: Panel Dock And Task Switcher
description: Top panel, Ubuntu-style launcher dock, running app indicators, and task switching.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Panel Dock And Task Switcher

## Purpose

Provide the always-visible shell controls: top status panel, left dock, running app indicators, task switching, and panel context menus.

## Framework Starting Point

- Component: `DesktopPanel`
- Component: `DesktopDock`
- Component: `TaskSwitcher`
- Service: `DesktopWindowService`
- Service: `DesktopAppRegistryService`

## MVP

- Top panel with launcher button, active app area, clock, network, sound, battery, and power placeholders.
- Left Ubuntu-style dock.
- Pinned apps.
- Pin/unpin state persists locally and is reapplied after reload.
- Running app indicators.
- Dot below launched app.
- Multiple dots for multiple instances.
- Distinct active indicator for active window.
- Right-click app menu with launch, pin/unpin, and close where state exists.
- Native apps launched from the dock or launcher must still appear in the dock even before compositor-level Wayland window tracking is available.
- Alt+Tab task switcher model for DOM-hosted windows.
- Configurable shell-level keyboard shortcuts stored in local desktop settings.
- Escape closes transient shell overlays such as launcher, quick settings, and app switcher.
- Panel position supports top, bottom, left, and right.
- Panel autohide keeps a reveal strip while preserving the full panel-safe work area for app windows.
- DOM-hosted app windows must create, drag, resize, maximize, and snap only inside the current panel-safe work area.

## Later

- Native Wayland window tracking through a foreign-toplevel bridge.
- Window previews.
- Drag reorder pinned apps.
- Workspace-aware indicators.
- Dock position settings.
- Always-on-top/window menu actions for both DOM-hosted and native Wayland windows.
