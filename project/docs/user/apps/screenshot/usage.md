---
title: Screenshot Tool
description: Capturing full-screen, regional crops, and window screenshots with cursor toggling and clipboard synchronization.
guide: user
version: 0.3.0
last_updated: 2026-12-25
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
- With the keyboard: the arrow keys move the area by one pixel, <kbd>Ctrl</kbd> and an arrow key changes its size; hold <kbd>Shift</kbd> too for ten. <kbd>Enter</kbd> captures.
- The badge beneath the box shows the size the saved picture will have, in real pixels of that monitor (e.g. `640 × 480`).

### 2. Full Screen
- Click **Screen** in the mode bar.
- Captures the monitor the tool is open on.

### 3. Window Area
- Click **Window** in the mode bar.
- Move over a window to highlight it, and click it to capture it. **Capture** takes the window that was in use when the tool opened.
- A window on a monitor left of or above the main one works the same; a part of it that is on no screen is left out.

## Capture Options & Media Types

- **Photo / Video**: **Photo** saves a PNG; **Video** records the screen (MP4).
- **Timer**: click the stopwatch to wait 3, 5 or 10 seconds before a screenshot. The bar closes and a 3-2-1 shows,
  so you can open a menu first.
- **Options**:
  - Show pointer in screenshots: off until you switch it on.
  - For recordings: Show pointer (on until you switch it off; it does not change your screenshots), Microphone, Desktop sound, a 3-2-1 countdown, and a frame that shows the recorded area. The frame
    sits just outside the area, so it is never in the video.
  - While **Video** is chosen and **Microphone** or **Desktop sound** is on, a small bar beside it moves with the sound,
    before you record anything. After 5 seconds without any, **No sound from the microphone** appears: check that the
    right microphone is chosen in Settings and isn't muted. The panel's microphone sign is lit while the bar moves,
    because the microphone is open. Nothing is recorded or kept, and it closes with the options.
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
undoes, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> redoes. **Copy** copies the picture with its markup. **Select text** shows the text it found over the
picture: select part of it and press <kbd>Ctrl</kbd>+<kbd>C</kbd>, or **Copy all text**. **Save** replaces the
screenshot, **Save copy** keeps the original. Blur and pixelate are drawn from a tiny copy of the area, so the text
under them cannot be read back from the saved picture.

The Assistant adds shapes with `screenshot.markup.add`, takes the last one back with `screenshot.edit.undo` and brings
it back with `screenshot.edit.redo`.

### Markup is never dropped unasked

- Closing the editor (<kbd>Esc</kbd> or the **×** button) or opening another screenshot in it asks first when there
  is unsaved markup: **Save**, **Don't Save** or **Cancel**. While you draw a shape, <kbd>Esc</kbd> only gives up
  that shape.
- Words you are still typing on the picture count as unsaved markup too.
- A screenshot shortcut pressed while the editor holds unsaved markup brings the editor back; save or close first.
- When a save fails, the editor says why and keeps the markup. The screenshot that was there stays whole.
- Unsaved markup is also kept on this computer: after a crash or a logout it is back when you open that screenshot in
  the editor again. The last ten screenshots are remembered.
- For the Assistant: `screenshot.edit.close`, `screenshot.close` and `screenshot.edit.open` refuse with
  `UNSAVED_CHANGES` while there is unsaved markup; `screenshot.edit.close` takes `discardChanges: true`, for when the
  person does not want the markup, with the `document` from `screenshot.edit.state`: markup added since then is not
  lost, the answer is `STALE_TARGET`.

## Recording

The top panel shows a red dot and the recorded time. **Pause** stops recording until you resume (the pause is not in
the video); **Stop**, or a click on the time, saves it. Then a thumbnail offers **Open**, **Trim** (two sliders),
**Save as GIF** (the first 30 seconds), **Save as WebM**, **Show in Files** and **Delete**.

A recording with sound has a small bar for each source beside the time. They show the sound that goes into the video. If
nothing comes from the microphone for 5 seconds, the panel says so; the recording goes on. The Assistant can tell you
too: ask it whether your microphone is heard.

**My camera** in the recording options puts your camera in a round picture into the video. Choose the camera and the
corner. A phone's camera is in the list while it is connected with AppMage Link. The picture is shown on the screen, inside the
recorded area, so you see what the video will show. The camera opens just before the recording starts and closes when the
recording ends; it stays open during a pause. The panel's camera sign shows it. If the camera can't be used, its place says
so for a few seconds and the recording goes on without it. The picture is not mirrored: others see you as in the video.
If you ask the Assistant for a recording with your camera, it asks you first each time, and your own setting stays as it was.

While the screen is recorded it stays on: it doesn't dim, turn off or lock because nobody touches the computer. When you
pause or stop, or the recording ends by itself, the idle time counts again. A screen that is off when a recording starts
is turned on. If it goes off anyway, for example because you close the lid, a notification tells you afterwards how long
it was off; the video shows nothing new for that time. If a recording ends by itself, a notification tells you whether
the part until then was saved. A recording of sound only doesn't keep the screen on, but the computer doesn't go to
sleep.

## Closing Without Capturing

- Press <kbd>Esc</kbd> on your keyboard.
- Click the red **Close** (<i class="bi bi-x-lg"></i>) button on the floating control panel.

## If a Capture Fails

When a capture cannot be saved, no shutter sound plays, the Screenshot bar stays open and a red message explains why, so
you can fix the cause and try again. If a screenshot can't be opened in the editor, the bar comes back with the reason.
When **Pause** or **Stop** in the panel doesn't work, the panel says so beside the buttons; the recording goes on. Screenshots are saved in `Pictures/Screenshots` and recordings in `Videos/Screencasts`. On scaled displays the
saved image has more pixels than the area you framed (for example a 320 x 240 area on a 125% display is 400 x 300).

## Privacy and automation

Capture only content the user authorized. A screen capture can expose unrelated
windows; area/window capture is preferable when it meets the request. Discover
the generated app contract and read the current `screenshot.state` in its exact
component scope. Mutation requires the matching transient request ID/generation;
reopening creates a different target. Verify saved PNG dimensions/bytes, not just
command dispatch. `screenshot.capture` takes what is named: a `windowId` that window, a `region` that area; an area that
doesn't fit on the screen is refused. Read `screenshot.state` for the reason of a failure (`message`) and the last file
(`lastFile`). Recording start proves a recording identity, not a finalized
video; use the panel stop operation to finalize and verify it.
