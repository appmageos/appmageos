---
title: Desktop Canvas Widgets
description: Placing interactive widgets on the desktop canvas.
guide: user
category: desktop
version: 0.1.0
last_updated: 2026-12-23
maturity: preview
---

# Desktop Canvas Widgets

Placing interactive widgets on the desktop canvas.

![Clock & Weather Widget Screenshot](../../../assets/user-guide/desktop/widget-clock-main.png)

## Overview

AppMageOS supports live interactive widgets placed directly on the desktop canvas layer behind application windows.

## Available Widgets

- **Clock & Weather Widget**: The time and the weather now. It starts with the city of your time zone.
- **News Widget**: The top stories of Hacker News.
- **Sticky Notes Widget**: Floating quick text notepad on the desktop.
- **System Status / Graphs**: Live resource summaries and charts.
- **Calendar, Timer, World Clocks and Quick Links**: Optional widgets available
  through App Center content. The Add Widgets gallery shows installed widgets.

![Sticky Note Widget Screenshot](../../../assets/user-guide/desktop/widget-notes-main.png)

## Managing Widgets

- Right-click anywhere on the Desktop Canvas and select **Add Desktop Widgets**.
- Click the **X** button on any widget header to remove it from the desktop canvas.
- Drag widgets across the desktop canvas grid to reposition them.

### Choose the weather place

Open the widget's settings, type a town and choose **Search**, then pick the
place from the list. Leave the field empty for the city of your time zone.

### Choose the apps of Quick Links

Open the widget's settings. **Add an app** adds one; the arrows change the order
and the cross removes an app.

### When something can't be read or saved

A widget says when the weather or the system monitor can't be read, and tries
again by itself. When a change to your desktop can't be saved, a line at the
bottom of the desktop says so until it is saved.

Closing a sticky note archives it rather than deleting its content. Recent closed
notes appear in the Add Widgets gallery; restoring one preserves its text,
checklist and style. Older archived notes are retained even beyond 30 entries.

## Agent control

Agents use the same commands as the implemented widget buttons. Discover the
current exact desktop target through `os-cfg ui resolve --surface desktop`, then
read `desktop.widgets.state` for widget IDs and workspace. Targeted state readers
avoid including private note text in bulk discovery. The generated UI contract
provides input schemas; do not guess labels or DOM positions.

Notes support title/text/color/mode/checklist and archive restoration. Calendar
widgets expose Gregorian month/date/Today operations with persisted readback.
Quick Links launch existing links and verify native window identity;
`desktop.widget.quicklinks.set` sets which apps they are. That does not prove the destination application is ready or a domain task completed.
Geometry/custom configuration and every optional widget's entire behavior are
not yet fully qualified. These commands are desktop-widget capabilities, not
the Calendar application or a second automation registry.
