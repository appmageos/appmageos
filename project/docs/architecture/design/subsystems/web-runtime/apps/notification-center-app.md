---
title: Notification Center App
description: Notification list, calendar split view, DND, grouping, and app actions.
status: active
date: 2026-06-17
guide: architecture
version: 0.1.0
last_updated: 2026-06-17
maturity: concept
---

# Notification Center App

## Purpose

Provide the right-side notification/calendar surface shown from the panel clock or notification indicator.

## Framework Starting Point

- Component: `NotificationCenter`
- Service: framework `NotificationService` adapter or AppMage `DesktopNotificationService`
- RPC: `NotificationRpc` adapter where useful

## MVP

- Notification list with app name, time, body, expand, dismiss.
- Clear all.
- Do Not Disturb toggle.
- Calendar side panel embedded or composed with `CalendarPanel`.
- Mock/system notifications rendered from local state.

## Later

- Linux desktop notification bridge.
- Grouping by app.
- Notification actions.
- Persistence policy.
- Per-app notification settings.
- Privacy policy on lock screen.
