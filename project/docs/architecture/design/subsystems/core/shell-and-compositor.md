---
title: Shell & Compositor
description: Specifications for the Wayland graphical environment, panels, and theming.
status: active
author: architecture-team
date: 2026-08-13
guide: architecture
version: 0.1.0
last_updated: 2026-12-15
maturity: concept
---

# Shell & Compositor

AppMageOS strictly avoids heavy Desktop Environments (DEs) like GNOME or KDE. The shell is constructed from a Wayland compositor plus a fully web-native desktop shell — not a GTK/Rust panel toolkit.

## 1. The Compositor: Wayfire
*   **Engine:** `Wayfire` (wlroots-based) provides the Wayland display server, window management, and compositor logic.
*   **Session Management:** Launched via `uwsm` (Universal Wayland Session Manager) to tightly bind the Wayland session to the `systemd --user` target, ensuring graceful startup/teardown of all graphical services.
*   **Configuration:** `~/.config/wayfire.ini`, seeded from `mkosi.extra/etc/skel/.config/wayfire.ini`.

## 2. The Panel: web-native desktop shell
The desktop shell (`OsDesktopPanel` and its surrounding components) is a WebKitGTK-rendered, web-native surface — the same runtime that serves every other OS app — not a native GTK/Rust bar. It's composed of modular panel applets:
*   **`LauncherApplet`** — opens the application launcher (`AppLauncher`/`OsAppLauncher`).
*   **`WorkspacesApplet`** — active/inactive workspace indicator.
*   **`DockApplet`** — running and pinned applications (`OsDesktopDock`).
*   **`TrayApplet`** — SNI system tray for background applications.
*   **`ClockApplet`** — clock and calendar popup (`OsCalendarPanel`).
*   **`QuickSettingsApplet`** — network, audio, battery, and the unified system control center.
*   **`TaskRunnerApplet`**, **`RecordingIndicatorApplet`**, **`WindowControlsApplet`** — task runner access, screen-recording status, and window chrome controls.

## 3. Settings
Settings live under `components/settings/` as one panel per domain — network, Wi-Fi, Bluetooth, audio, display, dock, workspaces, keyboard, mouse/touchpad, printers, users, optional host extensions, date/time, language, startup apps, default apps, login screen, AppMage Account, and system identity — each a standalone web-native panel, not a monolithic settings app.

## 4. Global Theming (Matugen)
To ensure GTK4 apps, the web-native shell, and Wayfire chrome all feel like one system, AppMageOS uses a centralized palette generator.
*   **Matugen:** Analyzes the current wallpaper and generates a unified Material You-style color palette.
*   **Integration:** Matugen outputs and hot-reloads OS/framework theme tokens consumed by AppMageOS web-native surfaces, including the shared terminal renderer.
