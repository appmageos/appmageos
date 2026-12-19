---
title: Desktop Apps Index
description: Catalog and priority map for framework-backed AppMageOS desktop apps.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-08-16
maturity: concept
---

# Desktop Apps Index

## Scope

Each built-in OS surface gets its own design file. The goal is to prevent the desktop plugin from becoming a single unstructured web app. Every app or shell surface should declare its framework component, service/RPC needs, MVP, and later phases before implementation.

All apps must follow the [Built-In App Development Guidelines](../built-in-app-development-guidelines.md). That document defines the shared shell, menu, tabs, profile-scoped persistence, resizable workbench, component composition, translations, RTL, theming, responsiveness, accessibility, and security contracts.

## Session Goal

This session targets a functional framework-backed shell:

- Login shell.
- Lock screen.
- Desktop root.
- App registry and launcher.
- Panel, dock, and task switcher shell.
- Quick settings shell.
- Notification center shell.
- Calendar shell.
- Settings shell.
- Simple built-in app stubs where needed to prove app hosting.

Primary backlog:

- Set up framework-backed core app and desktop plugin.
- Implement `os.profile.js` for AppMageOS web runtime.
- Login, lock, desktop root, launcher, panel/dock, quick settings, notifications, calendar, and settings MVP.
- Simple apps and larger built-in OS app backlog.

Larger apps are documented now and implemented one by one in later sessions.

## Starting Priority

1. [Login Shell App](login-shell-app.md)
2. [Lock Screen App](lock-screen-app.md)
3. [Desktop Shell App](desktop-shell-app.md)
4. [App Registry And Launcher](app-registry-and-launcher.md)
5. [Panel Dock And Task Switcher](panel-dock-and-task-switcher.md)
6. [Quick Settings App](quick-settings-app.md)
7. [Notification Center App](notification-center-app.md)
8. [Calendar App](calendar-app.md)
9. [Settings App](settings-app.md)
10. [Text Editor App](text-editor-app.md)
11. [Screenshot Tool](screenshot-tool.md)

## Later App Backlog

- [File Manager App](file-manager-app.md)
- [Terminal App](terminal-app.md)
- [Browser App](browser-app.md)
- [Process Manager App](process-manager-app.md)
- [System Monitor Widgets](system-monitor-widgets.md)
- [Unified App Center](unified-app-center.md)
- [Image Viewer And Editor](image-viewer-and-editor.md)
- [Photos And Paint Architecture](photos-and-paint-architecture.md)
- [Draw Vector Editor Architecture](draw-vector-editor-architecture.md/draw-vector-editor-architecture.md)
- [Video Player App](video-player-app.md)
- [PDF Viewer App](pdf-viewer-app.md)
- [Clipboard Manager App](clipboard-manager-app.md)
- [Keyring UI App](keyring-ui-app.md)
- [Default App Chooser](default-app-chooser.md)
- [Clock App (alarms, timers, stopwatch, world clock, bedtime)](clock-app.md)
- [Share Sheet (Send To)](share-sheet.md)

## Required Designs Not Yet Documented

- Composable power-user super app/workbench. This is distinct from the Unified App Center, which manages application discovery and installation.
- Shared app-shell, tab/session, and resizable-panel component package implementation plan. The common hierarchy and page composition policy are defined in the Built-In App Development Guidelines.

## Framework Convention

Each app should start with:

- A framework `ComponentBase` component.
- A minimal RPC if host/system access is needed.
- A service only when state, watching, or OS integration is required.
- App metadata consumable by `DesktopAppRegistryService`.
- No database dependency unless the app explicitly needs persistence that cannot live in local files.
- No AI dependency in Phase 1.
