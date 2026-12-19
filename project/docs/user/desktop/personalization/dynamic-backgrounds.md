---
title: Dynamic Wallpapers
description: Automated background slideshows and dynamic wallpapers.
guide: user
version: 0.1.0
last_updated: 2026-12-16
maturity: preview
---

# Dynamic Wallpapers

Automated background slideshows and dynamic wallpapers.


## Implementation Status

> **Status: EXPERIMENTAL / ROADMAP**

Automated Wallhaven API wallpaper streaming and scheduled dynamic background slideshows are opt-in experimental features. They are off until you turn them on: by default AppMageOS shows its own bundled wallpaper and downloads nothing.

- A rotating background changes at most once a day (**Rotation Interval**: 1 day or 1 week).
- Online sources only ever return safe-for-work pictures.
- While offline, the current picture stays; the next change happens once the connection is back.

Static high-resolution wallpapers and custom picture selection in **Settings → Appearance** are fully working.
