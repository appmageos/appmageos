---
title: Screenshot Tool
description: Capturing full-screen, regional crops, and window screenshots with cursor toggling and clipboard synchronization.
guide: user
version: 0.3.0
last_updated: 2026-12-17
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/screenshot/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Screenshot Tool

[Overview](../screenshot.md) · [Development](development.md) · [Design](design.md)

The Screenshot Tool is a fast, web-native utility for capturing screen images, cropped regions, and windows. It features an interactive transparent canvas overlay with intuitive resizing handles, procedural camera audio and visual flash feedback, and automatic synchronization to both disk and clipboard.

## Opening the Screenshot Tool

- Press <kbd>Print</kbd>, or <kbd>Super</kbd> + <kbd>Shift</kbd> + <kbd>S</kbd>.
- <kbd>Shift</kbd> + <kbd>Print</kbd> takes the whole screen at once; <kbd>Alt</kbd> + <kbd>Print</kbd> the active window.
- <kbd>Super</kbd> + <kbd>Shift</kbd> + <kbd>R</kbd> starts a screen recording, and stops it when pressed again.
- Open **App Launcher → Screenshot**.
- Click the **Screenshot** tile in **Quick Settings**.
- Launch from the command line: `os-cfg rpc call DesktopAppRegistryRpc.launchApp --params '{"id":"org.appmage.Screenshot"}'`.

## Capture Modes

The floating toolbar at the bottom of the screen allows you to select between three capture modes. The tool
starts on **Screen**; once you pick another mode, it opens on that one next time.

### 1. Area Selection
- Click **Area** in the mode bar.
- With several monitors, open the tool on the one you want: Area, Screen and a recording take that monitor.
- Click and drag across the screen to draw a custom capture rectangle.
- Drag any of the 8 circular boundary handles (corners and edges) to fine-tune the selection geometry.
- Click inside the selection box to drag the entire box without changing its dimensions.
- The dimension badge beneath the box displays the exact pixel resolution (e.g. `640 × 480`).

### 2. Full Screen
- Click **Screen** in the mode bar.
- Prepares to capture all active Wayland compositor display outputs.

### 3. Window Area
- Click **Window** in the mode bar.
- Prepares a highlighted window region for capture.

## Capture Options & Media Types

- **Photo / Video**: **Photo** saves a PNG; **Video** records the screen (MP4).
- **Timer**: click the stopwatch to wait 3, 5 or 10 seconds before a screenshot. The bar closes and a 3-2-1 shows,
  so you can open a menu first.
- **Options**:
  - Show pointer.
  - For recordings: Microphone, Desktop sound, a 3-2-1 countdown, and a frame that shows the recorded area. The frame
    sits just outside the area, so it is never in the video.
- The tool remembers the mode you picked, your last area, timer and options.

## Taking a Capture

1. Choose the mode and options.
2. Click the round **Shutter** button, or press <kbd>Enter</kbd>.
3. The screenshot is saved and copied to the clipboard, and a thumbnail appears where notifications pop up, under
   any that are showing. It goes after six seconds; once you point at it, it stays until you close it (the
   **×** button, or <kbd>Esc</kbd> after clicking it):
   - **Copy** the picture, **Markup**, **Copy text** (reads the text in the picture, on this computer), **Show in
     Files**, or **Delete**.
   - Click the picture to open the editor.
4. Files go to `Pictures/Screenshots` and `Videos/Screencasts`. Ask the Assistant to change the folder or the file
   names (`{date}`, `{time}`, `{app}`, `{n}`).

## The editor

Arrow, box, highlight, text, numbered steps, pen, blur, pixelate and crop, in eight colours. <kbd>Ctrl</kbd>+<kbd>Z</kbd>
undoes, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> redoes. **Select text** shows the text it found over the
picture: select part of it and press <kbd>Ctrl</kbd>+<kbd>C</kbd>, or **Copy all text**. **Save** replaces the
screenshot, **Save copy** keeps the original. Blur and pixelate are drawn from a tiny copy of the area, so the text
under them cannot be read back from the saved picture.

## Recording

The top panel shows a red dot and the recorded time. **Pause** stops recording until you resume (the pause is not in
the video); **Stop**, or a click on the time, saves it. Then a thumbnail offers **Open**, **Trim** (two sliders),
**Save as GIF** (the first 30 seconds), **Save as WebM**, **Show in Files** and **Delete**.

## Closing Without Capturing

- Press <kbd>Esc</kbd> on your keyboard.
- Click the red **Close** (<i class="bi bi-x-lg"></i>) button on the floating control panel.
- Click outside the modal overlay.

## If a Capture Fails

When a capture cannot be saved, no shutter sound plays, the Screenshot bar stays open and a red message explains why, so
you can fix the cause and try again. Screenshots are saved in `Pictures/Screenshots` and recordings in `Videos/Screencasts`. On scaled displays the
saved image has more pixels than the area you framed (for example a 320 x 240 area on a 125% display is 400 x 300).

## Privacy and automation

Capture only content the user authorized. A screen capture can expose unrelated
windows; area/window capture is preferable when it meets the request. Discover
the generated app contract and read the current `screenshot.state` in its exact
component scope. Mutation requires the matching transient request ID/generation;
reopening creates a different target. Verify saved PNG dimensions/bytes, not just
command dispatch. Recording start proves a recording identity, not a finalized
video; use the panel stop operation to finalize and verify it.
