---
title: Login Shell App
description: Framework-backed greetd login surface for AppMageOS.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-12-16
maturity: concept
---

# Login Shell App

## Purpose

Provide the fullscreen unauthenticated login experience launched by `os-shell --login-mode` under greetd. It must feel familiar to Windows users while preserving the Linux/PAM security boundary.

## Visual Direction

- Fullscreen background: our own bundled default picture (works offline); opt-in rotation from a local folder or an online source, cached locally.
- Center or right-weighted login form with user avatar, password field, error state, and submit.
- Clock/date and subtle status indicators.
- Power, accessibility, network, keyboard layout, and session controls.
- Clean, crisp fonts and restrained panel density.

## Framework Starting Point

- Component: `LoginShell`
- RPC: `DesktopSessionRpc`
- Service: `DesktopSessionService`
- Optional service: `WallpaperService`

The component must not use framework SaaS login/signup components. It can reuse framework form, translation, focus, and notification patterns, but authentication goes through the native shell/greetd bridge.

## MVP

- Render login screen in WebKit.
- Accept username/password.
- Send credentials through the Rust shell secure login path.
- Show invalid password, locked account, and backend unavailable states.
- Show power menu with shutdown/restart placeholders wired through RPC where available.
- Load a background image from local config/cache.

## Later

- Wallhaven rotation controls.
- User list from AccountsService.
- Keyboard layout selector.
- Accessibility controls.
- Network quick entry.
- Biometric or hardware-key authentication where available.

## Testing

- Host: run as framework route/component with mocked `DesktopSessionRpc`.
- Guest: verify through greetd path and PAM behavior.
