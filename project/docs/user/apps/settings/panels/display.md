---
title: Display Settings
description: Configuring screen resolution, refresh rate, orientation, and multi-monitor layouts.
guide: user
category: settings
version: 0.1.0
last_updated: 2026-12-22
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/settings/docs/panels/display.md by just agent-catalogue. Edit that source, not this publication input. -->


# Display Settings

Configuring screen resolution, refresh rate, orientation, and multi-monitor layouts.

![Display Settings Screenshot](/docs/assets/user-guide/settings/display-main.png)

## Overview

The Display panel manages your monitors, screen resolutions, scaling factors, and multi-display arrangements on Wayland.

## Key Features

- **Resolution & Refresh Rate**: Select display modes supported by your graphics hardware.
- **UI Scaling**: Configure fractional scaling (e.g. 100%, 125%, 150%, 200%) for high-DPI screens.
- **Sign-in screen**: When you choose **Keep**, this computer remembers the scale for that screen, and the sign-in screen uses it from the next restart or sign-out. On a shared computer, the last choice applies to everyone. If the sign-in screen does not fit at that scale, it uses the largest one that does.
- **Several monitors**: Every monitor shows your wallpaper at its own size, also on the sign-in and lock screens.

## Arrange several monitors

1. Open **Settings > Display**. Each monitor is a box, sized as it is on your desktop.
2. Drag a box to where that monitor stands. It snaps to the edges of the others. You can also select a box and press the arrow keys, or use **Move Left**, **Move Right**, **Move Up** and **Move Down**.
3. The change applies at once. Choose **Keep** within 15 seconds, or it goes back to how it was.

For the selected monitor you can also choose:

- **Main display**: the panel, dock and desktop icons are on this one. Until you choose, it is the laptop's own screen, or the first monitor.
- **Use this display to**: **Extend the desktop**, or **Show the same as** the main display. The picture keeps its shape: on a monitor with another shape there is black beside it or above and below it.

The arrangement is remembered for each set of monitors. When you connect the same monitors again, it comes back. When you unplug a monitor, its windows move to another one. When you plug it in again they go back to their places, except those you moved to another monitor or virtual desktop meanwhile.

The sign-in screen does not know your choice yet: its password box is on the laptop's own screen, or on the first monitor.
