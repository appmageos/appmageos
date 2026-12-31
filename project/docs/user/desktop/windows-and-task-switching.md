---
title: Window Management & Task Switching
description: Managing window layouts, window snapping, floating controls, and Alt+Tab switcher.
guide: user
version: 0.3.0
last_updated: 2026-12-26
maturity: preview
---

# Window Management & Task Switching

Managing window layouts, window snapping, floating controls, and Alt+Tab switcher.



## Task Switcher (Alt + Tab)

Press `Alt + Tab` to bring up the high-speed task switcher overlay. Hold `Alt` and tap `Tab` to cycle through active application windows.

With several monitors it shows the windows of all of them, on the monitor you are using. The window you
choose gets the keyboard where it is; it does not move to another monitor.

## Moving a window to another monitor

- Press `Super + Shift + Left / Right / Up / Down` to move the window you are using to the monitor on that side. It
  keeps its share of the screen, and a full-screen or maximized window stays that way.
- Or open the window's menu (`Alt + Space`) and choose **Move to Display**.
- Or ask the Assistant: "move Files to the other monitor".

A new window opens on the monitor you are using. If AppMageOS remembers window positions (Settings), an app opens again
on the monitor it was on.

## Window Controls & Layout Modes

AppMageOS windows support responsive window controls:

- **Window Controls**: Minimize (`_`), Maximize / Restore (`square`), and Close (`X`) buttons located on window titlebars.
- **Edge Snapping**: Drag a window by its title bar to the left or right edge to fill that half of the screen, to a corner to fill that quarter, or to the top edge to fill the screen. A preview shows where it will go.
- **Zones**: Hold `Shift` while you drag a window to put it in a zone of the monitor: halves on an ordinary monitor, thirds on an ultrawide one, four columns on a very wide one. Between two zones it takes both; near the top or bottom it takes half the height. A preview shows where it will go.
- **From the keyboard**: `Super + Left / Right` puts the window on that side; press again for another width. The window's menu (`Alt + Space`) has all places under **Move to**; on a very wide monitor also four columns.
- **Snap to Grid**: When you move or resize a window, its edges line up on a grid. Choose a fine, medium or coarse grid, or turn it off.
- **Floating Resizing**: Drag any window corner or edge to resize dynamically.

## The Window Menu

Right-click a window's title bar, or press `Alt + Space`, for the window's menu. It also opens with a
right-click on the window buttons in the panel.

- **Move to**: a half, a quarter or a third of the screen, the centre, or the whole screen.
- **Tile the windows**: lays out the windows you see on this workspace side by side.
- **Always open here**: the app opens in this place from now on. Choose it again to stop.
- **Saved layouts**: bring back a layout you saved, or go to Settings to save or delete one.

With the keyboard: the arrow keys move through the menu, `Enter` chooses, and `Esc` closes it.

## Tabs in a Window

Browser, Files, Terminal, Text Editor, Draw, Office, Photos, Machines and Studio keep several things open as tabs. Right-click a tab to:

- **Pin or unpin it.** A pinned tab stays when you close the others. This is not the same as pinning the app to the dock.
- **Close the other tabs**, or the ones to its right. With unsaved work in one of them you are asked first.

You can ask the Assistant too: "pin this Files tab" or "close the other tabs in Text Editor". It closes no tab with unsaved work.

## Reopening Apps Where You Left Them

Apps open again at the size, in the place and on the workspace where you last had them. Each of
the three is its own switch in **Settings > Windows and snapping**. There you can also:

- reopen the apps you had open when you log in again or after a restart (off at first);
- let apps keep how you left them, such as the calculator's mode and its history;
- save where your open windows are, on every workspace, as a named layout, and restore or
  delete it later.

You can also ask the Assistant, for example "turn off snap to grid", "reopen my apps after a
restart" or "save my windows as work".

## Placing a Window by Asking

The Assistant can put a window in a set place: a half, a quarter, a third or two thirds of the
screen, the centre, or the whole screen. For example "snap Files to the left", "put the browser in
the right third", "keep the calculator on top" or "move the browser to workspace 2".
