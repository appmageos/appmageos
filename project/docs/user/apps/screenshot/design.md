---
title: Screenshot and recording design
description: The capture experience we build, benchmarked against macOS, Windows Snipping Tool, GNOME, CleanShot X and ShareX.
guide: developer
version: 0.3.0
last_updated: 2026-12-23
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
  - Show pointer in screenshots (`showCursor`, off by default).
  - Video only: show pointer (`recordCursor`, on by default), microphone, desktop sound, countdown, and show the recorded frame.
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
| `screenshot.options.set` | Pointer in screenshots and in recordings, mic, desktop sound, countdown, frame |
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
- **Click display:** designed below, not built.
- **Keystroke display:** not planned yet. Shown keys can hold a password.
- **Pin on screen:** it needs a floating always-on-top image window type.

## Design: showing clicks (not built)

**Requirement:** a recording can show where the person clicks.

- **What people see:** an option **Show clicks** beside "Show pointer" in the video options, off by default and remembered.
  Each press draws a ring at the pointer that grows and fades in about 400 ms. A held button keeps a small ring until it is
  released, so a drag is visible.
- **Drawn live, not afterwards.** The ring is drawn on the screen while recording, in the system overlay on the recorded
  monitor, and the recorder takes it with the picture. The person sees what the video will show, and nothing is encoded a
  second time. Drawing it into the finished file would need a full new encode of every recording.
- **Where the clicks come from:** the compositor already reports them. `appmage/subscribe-input`
  (`wayfire-remote/src/events/event-stream.cpp`) sends pointer, button and key events, and Studio's takes use it.
  `CaptureService` owns the subscription, starts it with the recording and ends it with stop, failure, or the end of the
  session. While the recording is paused, no rings are drawn.
- **Only clicks are asked for.** The subscription also carries the pointer's path and keys (named keys and shortcuts; typed
  text only as "char"). It gets a `kinds` list, and this feature asks for `button` alone. This is needed before anything
  else is built.
- **Never in the way:** the overlay's ring takes no pointer input and no keyboard focus. A click outside the recorded area
  draws nothing.
- **Assistant:** `screenshot.options.set` gets `showClicks`.
- **Additions to the requirement:** the ring for a held button, and the `kinds` list.

**Measured: the overlay is too slow to be relied on.** A ring that appears more than about 50 ms after the press looks late.
On a test VM a prototype got real mouse presses from the compositor's event stream and drew in the system overlay's page.
The event arrived after 0.2 ms, but the page had painted the ring only after 25, 46 and 55 ms (medians of three runs of
about 50 presses; from 17 to 245 ms). In the last run half of the presses were later than 50 ms, and the monitor's next
frame comes on top. The VM is slower than most computers and was also taking pictures of the screen meanwhile, but
recordings are made on busy computers as well.

**So the compositor plugin draws the ring**, in the same frame in which it handles the press. The parts above stay, with
these differences: `CaptureService` switches the drawing on for the recorded area and off again, over a connection that
ends with the recording, and the plugin draws only while that connection lives. No click leaves the compositor, so the
`kinds` list isn't needed. It isn't built: it needs a new login to try, and a machine on which recording works.

## The screen stays on while it is recorded

**Requirement:** while the screen is recorded it doesn't turn off or lock because nobody touches the computer. Afterwards
the idle time counts again, also when the recorder crashes. If the screen goes off anyway, the person is told.

- **One owner of idle time.** The compositor counts it (see "One owner for idle state" in the power design). The recorder
  holds one of its idle inhibitors, so the screen, the dimming, the lock and the idle suspend all wait together. A logind
  inhibitor would not do: it stops the suspend, not the screen.
- **`appmage-streamd` holds it itself** (`screen_on.rs`), for a recording of a screen or a window, Studio takes included. The
  inhibitor belongs to the program's Wayland connection. A pause ends the program, and so does a crash; the compositor
  then drops the inhibitor. There is nothing to clean up.
- **A dark screen** is turned on with `wlr-output-power-management`, only the recorded one. If it stays dark for 4 s, the
  recording doesn't start and says why (`RECORDING_SCREEN_OFF`).
- **Going off anyway** (lid, power button): the recorder says so on its status output. The server counts the time and sends
  a notification when the screen is back, from 2 s on. `screenOff` in the recording's state tells the Assistant. The file
  is readable up to that moment in any case.
- **Additions to the requirement:** a notification when a recording ends by itself, and the sound-only recording that
  holds off the idle suspend.
- **Known limit:** if a dark screen was turned on for a recording and nobody touches the computer afterwards, it turns off
  again only after the next key or movement.

## The camera in a recording

**Requirement:** a recording can show the person's camera, a webcam or the phone's.

- **What people see:** the switch **My camera** in the recording options, off by default and remembered, with the camera
  and the corner. The picture is round, a fifth of the recorded area's shorter side (96 to 260 px), and stays in its corner.
- **Drawn on the screen**, as the click rings will be: in the capture card of the system overlay, inside the recorded area. The
  recorder takes it with the picture, nothing is encoded a second time, and the person sees the result while recording.
- **The phone needs nothing of its own.** Its camera is an ordinary PipeWire camera while it is connected, so it is in the
  same list. A camera is remembered by its name.
- **The camera is on only for the recording.** `RecordingCamera` asks for the recording's state every 2 s and closes the camera
  when the recording is over, also when the session server restarted or a message was lost. A recording that hasn't begun
  after 40 s closes it too. The countdown and a screenshot's thumbnail don't end it.
- **Assistant:** `screenshot.capture` with `camera`, `cameraName` and `cameraCorner`, for that one recording.
  `SystemRpc.startScreencast` alone records without the camera.
- **Only the person turns it on.** The Assistant asks each time before a recording with the camera, also when the person's
  own switch is on; no profile or earlier yes answers for it. What it chose is never remembered: the switch in the options
  is the person's, and the Assistant can only switch it off, without a question. The shared save of all settings holds
  to that (`helpers/person-only-settings.js`), so neither a page's older copy nor an undo switches the camera on.
  Nothing but the Screenshot tool itself can open the picture.
- **The chosen camera and no other.** When it isn't connected, its place says so for some seconds.
- **Known limits:** the overlay is on one monitor at a time. If it moves to another one during the recording, the camera
  closes and the picture is missing in the video until it is back. A Studio take records the camera as a track of its own instead.
- **Additions to the requirement:** the choice of the corner, and the words shown when a camera can't be used.

## Sound meters

**Requirement:** a person sees whether the microphone and the desktop sound are heard, before and during a recording.

- **What people see:** a small moving bar on the **Microphone** and **Desktop sound** switches of the video options while
  they are on, and one bar per source beside the time in the panel while recording. When the microphone stays silent for
  5 s, the text "No sound from the microphone" appears. Nothing is ever stopped because of it. A silent desktop is no
  fault, so its bar only stays empty.
- **While recording, the recorder measures.** `appmage-streamd` has GStreamer's `level` element in each audio track and
  writes `{"event":"level","track":0,"peak":-12.5}` on its status output, ten times a second. The bar shows the sound
  that is really in the file, not a second listener's.
- **Before recording:** the same program runs with `--measure-audio` for the chosen sources and writes no file. It runs
  only while the options of a video are open and the switch is on.
- **Privacy:** measuring the microphone opens it, so the panel's microphone sign lights up as for any use, and the
  microphone is not opened until the person turns its switch on. Measuring has its own name, "AppMageOS sound check",
  because the sign leaves the remote desktop's stream out and both are the same program. The levels are numbers; no sound
  reaches the page.
- **The page asks, the server answers.** The levels are never broadcast. A page that closes without a word stops asking,
  and the microphone closes 2 s later.
- **Assistant:** the state of the recording has `sound` (per source its peak in dB and `silentSeconds`), so "is my
  microphone working?" has a real answer during a recording.
- **Additions to the requirement:** the silence text and the Assistant's state.

Showing clicks also needs a change in the compositor plugin, so it needs a new login to try and a live machine to judge.
