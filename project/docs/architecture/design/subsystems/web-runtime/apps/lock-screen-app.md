---
title: Lock Screen App
description: Framework-backed lock screen surface for the authenticated user session.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Lock Screen App

## Purpose

Provide a fullscreen lock overlay launched by `os-shell --lock-mode`. It reuses the login visual language but runs inside the authenticated user session and must block input to underlying windows through the native shell/compositor layer.

## Framework Starting Point

- Component: `LockScreen`
- RPC: `DesktopSessionRpc`
- Service: `DesktopSessionService`
- Optional service: `NotificationService` adapter

## MVP

- Fullscreen background.
- Clock/date.
- Password unlock.
- Error and retry states.
- Power/session menu with lock-safe actions.
- Notification preview container with privacy controls stubbed.

## Later

- Media controls.
- Per-app lock notification policy.
- Fast user switching.
- Idle timeout integration.
- Biometric unlock if available.

## Testing

- Host: route-level mocked unlock flow.
- Guest: verify overlay blocks input and unlock delegates to PAM/session bridge.
