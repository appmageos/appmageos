---
title: Display Settings
description: Configuring screen resolution, refresh rate, orientation, and multi-monitor layouts.
guide: user
category: settings
version: 0.1.0
last_updated: 2026-12-25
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
- **In a virtual machine** the screen is a window, and AppMageOS always takes that window's size: **Size of the window**. Choose a resolution if you want a fixed size instead.
- **UI Scaling**: Configure fractional scaling (e.g. 100%, 125%, 150%, 200%) for high-DPI screens.
- **Sign-in screen**: When you choose **Keep**, this computer remembers the scale for that screen, and the sign-in screen uses it from the next restart or sign-out. On a shared computer, the last choice applies to everyone. If the sign-in screen does not fit at that scale, it uses the largest one that does.
- **Several monitors**: Every monitor shows your wallpaper at its own size, also on the sign-in and lock screens.

## Arrange several monitors

1. Open **Settings > Display**. Each monitor is a box, sized as it is on your desktop.
2. Drag a box to where that monitor stands. It snaps to the edges of the others. You can also select a box and press the arrow keys, or use **Move Left**, **Move Right**, **Move Up** and **Move Down**.
3. The change applies at once. Choose **Keep** within 15 seconds, or it goes back to how it was.

For the selected monitor you can also choose:

- **Main display**: your panels, the dock and the desktop icons are on this one. Until you choose, it is the laptop's own screen, or the first monitor.
- **Use this display to**: **Extend the desktop**, or **Show the same as** the main display. The picture keeps its shape: on a monitor with another shape there is black beside it or above and below it.

Settings also shows what the selected monitor can do. A row that is missing is something this monitor or the graphics card cannot do:

- **Brightness** of an external monitor. If the row is missing, use the monitor's own buttons, or look for **DDC/CI** in the monitor's menu and switch it on.
- **Night light on this display**: with several monitors, leave one out, for example the one you edit photos on.
- **Variable refresh rate**: the monitor follows the speed of games and videos.
- **10-bit colour (experimental)**: smoother colour gradients. Turn it off if the picture flickers.

### Panels on each monitor

At first every monitor shows the same panels as the main display. To change that, select the monitor in **Settings > Display**. The change applies at once.

- **Panels on this display**: **Same as the main display**, **No panels** (windows can then use the whole screen), or **Its own panels**. For its own panels, **Change panels** opens their position, size and applets. The main display has no such choice.
- **The dock shows**: **The windows of all displays**, or **Only this display's windows**.

You can also right-click a panel and look under **This Display**. If you removed the panels of a monitor, bring them back in Settings.

### How many monitors work

How many monitors work at once, and at which resolution, depends on the graphics card. If it can't show what you chose, Settings says so and your displays stay as they were. If you connect one more monitor than it can run, that monitor stays off and a notification says why: turn another one off, or choose a lower resolution for the others.

You can also ask the Assistant, for example "put the second monitor on the left", "mirror my screen to the projector", "set the monitor to 1440p", "dim the external monitor" or "move this to the other screen". Asked "which monitors are connected", it lists each one with its resolution and place. An external monitor gets darker only when its **Brightness** can be set from the computer, as above. In a terminal it is `os-cfg monitors`.

The arrangement is remembered for each set of monitors. When you connect the same monitors again, it comes back. When you unplug a monitor, its windows move to another one. When you plug it in again they go back to their places, except those you moved to another monitor or virtual desktop meanwhile.

## Laptop, projector and presentations

Press `Super + P` (or the display key, on keyboards that have one) to choose how the monitors are used:

- **Laptop screen only**, **Same picture on all**, **Extend the desktop** or **Second display only**. Move with the arrow keys and press `Enter`. If you chose a display that shows nothing, press `Super + P`, `Home`, `Enter` to get the laptop's screen back.
- **Presentation mode**: the screen stays on, nothing locks or sleeps by itself and notifications wait. It ends when you switch it off, turn Do Not Disturb off, unplug the projector or sign out.

**Closing the lid** with another monitor connected switches off only the laptop's own screen; your session and its windows go on beside it. Open the lid and everything is back where it was. Without another monitor the lid does what **Settings > Power** says.

The sign-in screen does not know your choice yet: its password box is on the laptop's own screen, or on the first monitor.

## Night light

Night light makes the screen's colours warmer. Turn it on here or in the quick settings.

- **Warmth**: move the slider to the right for warmer colours. A running night light follows at once.
- **When the screen is warm**:
  - **As long as night light is on**: day and night.
  - **At fixed times**: from an evening time to a morning time. The time has to run past midnight. The colours change slowly, over half an hour.
  - **From sunset to sunrise**: offered only when you chose a place in the **Clock & Weather** widget on the desktop. The place is used on this computer; nothing is looked up.

With times or the sunset, night light stays switched on during the day and the screen looks normal until the time comes. The quick settings tile then says when it starts.
