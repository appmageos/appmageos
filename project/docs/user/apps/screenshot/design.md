---
title: Screenshot and recording design
description: The capture experience we build, benchmarked against macOS, Windows Snipping Tool, GNOME, CleanShot X and ShareX.
guide: developer
version: 0.3.0
last_updated: 2026-12-17
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/screenshot/docs/design.md by just agent-catalogue. Edit that source, not this publication input. -->


# Screenshot and recording design

[Overview](../screenshot.md) · [Usage](usage.md) · [Implementation](development.md)

## What the others do best

| Product | What we keep |
| --- | --- |
| macOS (Cmd+Shift+5) | One toolbar for screenshot and recording. Options menu: timer, save location, show pointer, remember last selection. Floating thumbnail after capture. |
| Windows Snipping Tool | Text actions (OCR copy, redact), GIF export from a recording, delay, screen recording with mic and system audio. |
| GNOME Shell | Print opens the UI; the screenshot and screencast switch is in the middle; a panel indicator with the elapsed time stops the recording. |
| CleanShot X | Quick Access overlay with copy, save, edit, pin, upload and close. Pin on screen, scrolling capture, numbered steps, pixelate, highlight, camera overlay, click and keystroke display. |
| ShareX | After-capture tasks, configurable file naming, GIF and WebM output. |

## The experience

### Capture toolbar

- **One bar, two halves:**
  - what to capture: **Area**, **Window**, **Screen**;
  - **Photo** or **Video**.
- **Options:**
  - Timer: none, 3, 5 or 10 s.
  - Show pointer.
  - Video only: microphone, desktop sound, countdown, and show the recorded frame.
- **Remembered:** the last media, region and options are kept (`screenshot` settings group). The next open starts where the person left off.
- **Mode:** **Screen** by default. A mode the person picks is saved with `modeChosen` and kept; Area saved
  before then without it (every box drag used to save the mode) reads as the Screen default.
- **Area:** the screen dims outside the selection, with handles and the live size shown. Enter captures; Esc closes.
- **Scale:** the toolbar lives in the system overlay, laid out in WebKitGTK CSS pixels; areas, the window highlight and
  the recording frame are converted with the overlay's CSS pixels per logical pixel, so they are right at any scale
  (100 to 200 %, also when WebKitGTK's CSS pixel is not the output scale). The PNG is saved at native pixels.
- **More than one monitor:** the tool opens on the monitor it was called from, and an area lies on that one. The overlay
  knows its monitor's name, so the area is moved by that monitor's place in the arrangement (left of or above the main
  one included). The windows offered are those on that monitor, and the recording frame is drawn on it only.
- **Window:** the highlight follows the window under the pointer and is never shown in Area mode.

### After a screenshot

- **Floating thumbnail:** in the system overlay's toast column (the corner notifications use, following the panel's edge), stacked under any toasts, never over one. Passive: no keyboard until it is clicked (then on-demand, so Esc closes it). It stays 6 s; once the pointer has been on it, it stays until dismissed. Its pointer region comes from the toast region sync, measured after its entry motion.
- **Thumbnail actions:**
  - Copy.
  - Save. The capture is already saved; "Save as" picks another place.
  - Markup.
  - Copy text (OCR).
  - Share: open with, or show in Files.
  - Delete.
- **Editor:** the capture on a canvas.
  - **Tools:** arrow, box, text, highlight, blur, pixelate, crop, numbered steps, pen.
  - **History:** undo and redo.
  - **Text:** shows recognised text that can be selected and copied.
  - **Output:** Copy, Save (overwrite), Save as copy.

### Recording

- **Countdown:** 3-2-1 over the screen before start. It's never in the video.
- **Frame:** an optional frame drawn just *outside* the recorded area, so it's never recorded.
- **Panel indicator:** a red dot with the elapsed time (mm:ss). Click it for Stop and Pause/Resume.
- **Pause:** each pause closes a segment. Stop joins the segments without re-encoding (`ffmpeg concat -c copy`).
- **After stopping:** a thumbnail with Open, Trim, Save as GIF, Save as WebM, Show in Files, and Delete.
- **Trim:** start and end times, then `ffmpeg -ss/-to` on a copy.
- **Privacy:** the mic indicator comes from the real PipeWire stream, so it's always truthful. The webcam overlay, when on, goes through `CameraPrivacy`.

### Files

- **Default locations:**
  - screenshots: `~/Pictures/Screenshots/Screenshot_<date>_<time>.png`;
  - recordings: `~/Videos/Screencasts/Screencast_<date>_<time>.mp4`.
- **Settings:** the folder and name pattern are settings: `{date}`, `{time}`, `{app}`, `{n}`.

### Shortcuts

Wayfire `command` bindings, like the other OS bindings:

| Keys | Does |
| --- | --- |
| Print | Open the toolbar |
| Shift+Print | Capture the screen now |
| Alt+Print | Capture the active window now |
| Super+Shift+S | Open the toolbar in Area mode |
| Super+Shift+R | Start or stop a screen recording |

## Assistant control

Every step is an app command on the `ScreenshotTool` or `RecordingSession` component, or a typed RPC. There are no hidden end-to-end macros, so "take a screenshot of this window" is `screenshot.mode.set` then `screenshot.capture`. Additional commands:

| Command | What it does |
| --- | --- |
| `screenshot.delay.set` | Timer 0–10 s |
| `screenshot.options.set` | Pointer, mic, desktop sound, countdown, frame |
| `screenshot.text.read` | OCR text of a capture (`OcrRpc.recognize`) |
| `screenshot.copy` / `screenshot.delete` | Act on the last capture |
| `screenshot.edit.open` / `screenshot.markup.add` / `screenshot.edit.save` | The editor, one annotation at a time |
| `screenshot.recording.pause` / `screenshot.recording.resume` / `screenshot.recording.stop` | Recording control |
| `CaptureRpc.convertRecording` / `CaptureRpc.trimRecording` | GIF, WebM and trim |

"Record my screen for 30 seconds" is a start, then the Assistant's own wait, then stop. The recording is not a timer hidden in the app.

## OCR

[Tesseract](https://github.com/tesseract-ocr/tesseract) 5.5 (Arch `extra`, `tesseract` and `tesseract-data-eng`) runs locally, offline, through `OcrRpc.recognize {path}`. It returns the text, and lines with boxes in image pixels, so the editor and Quick Look can overlay selectable text. A full 1080p screen takes about 1.5 s on the dev VM. When the engine is missing, the RPC says `OCR_UNAVAILABLE`; it never returns an empty success.

## Not yet

- **Scrolling capture:** it needs synthetic scrolling of a third-party window. There is no compositor input-synthesis tool yet.
- **Click and keystroke visualization:** it needs a Wayfire plugin signal for global input. A web overlay can't see clicks in other windows.
- **Pin on screen:** it needs a floating always-on-top image window type.
