---
title: Camera usage and privacy
description: Photo and video, self-timer, mirror, grid, resolution, recent captures, shortcuts and camera permissions.
guide: user
version: 0.2.0
last_updated: 2026-12-23
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/camera/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Usage and privacy

## Taking photos and videos

- The preview starts as soon as the window opens, on the camera you used
  last. Pick another one from the camera menu in the title bar (it also has
  **Refresh cameras**), or press the switch button (or C) to go to the next
  one. A screen cast is not offered as a camera.
- **Photo** and **Video** at the bottom right switch the mode. In photo mode
  the white button takes a photo; in video mode the red button starts and
  stops recording. A red dot and a timer show while recording. The video is
  written to disk while you record, so it can run as long as there is free
  space. When you stop, a "Saving" badge and the thin bar at the bottom show
  how far saving has got. If the disk is full, recording does not start (or
  stops) and the window says so; free some space and record again.
- The **self-timer** button cycles off, 3 seconds and 10 seconds. The count
  shows on the picture. Press Esc (or the shutter) to cancel it.
- **Mirror** flips the preview like a mirror. It only changes what you see;
  saved photos and videos are not flipped.
- **Grid** shows rule-of-thirds lines to help frame the picture.
- **Camera settings** (the sliders button in the title bar) sets the resolution and turns the shutter
  sound on or off. Changing the resolution restarts the camera briefly.
- A photo flashes the screen and plays a shutter sound. Photos are saved to
  Pictures and videos to Videos (see below). Existing files are never overwritten.

Your choices and the camera you used are remembered for the next time.
Keyboard shortcuts are listed under Keyboard shortcuts in the window menu (or press ?).

## Where captures are saved

- A photo goes to the **Camera** folder inside your Pictures folder
  (`~/Pictures/Camera/Photo-<date and time>.jpg`), and a video to the **Camera**
  folder inside your Videos folder (`~/Videos/Camera/Video-<date and time>.webm`).
  The Camera folder is made the first time it is needed.
- Pictures and Videos are your real folders. If you moved or renamed them in
  `~/.config/user-dirs.dirs`, Camera follows. Camera never saves into your home
  folder itself. If it cannot tell where Pictures or Videos is, it says the
  folder is unknown (`TARGET_NOT_READY`) and saves nothing.
- An agent can pass an explicit `filePath`; that exact name is used and must not
  exist yet.
- Rule: user-home-persistence.md, User folders U6.

## Recent photos and videos

The thumbnail next to the shutter opens your recent captures from this app.
Click one to open it (for example in Photos). Under each one you can copy it
(paste a photo into a chat or an email, or a video into Files), show it in
Files, or move it to the Trash.

## Keyboard shortcuts

| Key | Action |
|---|---|
| Space | Take a photo, or start and stop recording in video mode |
| P / V | Photo mode / Video mode |
| R | Start or stop recording |
| T | Self-timer: off, 3 s, 10 s |
| M | Mirror the preview |
| G | Grid lines |
| C | Switch camera |
| O | Recent photos and videos |
| ? | Show the shortcuts |
| Esc | Cancel the timer or close a panel |

## When there is no picture

Camera says what went wrong and what to do, with a **Try again** button:

- **No camera found**: connect a webcam, or start your phone camera in
  MageLink. A camera that appears later opens by itself.
- **Camera in use**: close the other app using it. The camera light in the
  panel shows which app has it.
- **Access blocked**: turn off a camera privacy switch or shutter.
- **No picture**: the camera opened but sent nothing. Camera already tried
  once more by itself; press Try again or pick another camera. The switch
  button and the settings keep working while a camera is starting.
- **Camera disconnected**: the camera went away or its picture stopped. A
  recording that was running is saved up to that point. Camera waits for the
  same camera and opens it when it is back; it does not turn on another camera
  by itself.

## Using your phone as the camera

Start **Webcam** in MageLink on the phone. A paired phone whose **Screen and
control** is on Allow starts at once; otherwise choose **Allow** on this
computer. The phone appears in the camera menu with its name, for example
"Pixel 9 camera", here and in the browser. The picture is always 1280 x 720:
when you hold the phone upright, it has black bars at the sides. Switching
between the phone's front and back camera keeps the same camera here. When you
stop Webcam, or the phone sends nothing for about ten seconds, the camera
leaves the list; start it again on the phone to use it again.

## Privacy

While the camera is on, the window shows **Camera on** and the panel shows
the camera light. Closing the window turns the camera off. Microphone/audio
is not requested, and nothing is uploaded.

Agents must obtain permission before observing or capturing sensitive camera
content. Permission prompts are native user decisions; do not bypass them.

Structured captures can specify a destination. Existing files are never
overwritten; generated default names avoid collisions. Successful structured
capture includes a stored artifact digest and byte count, independently read
back from the file service. State contains bounded device, settings and
capture summaries, not image/video bytes. A recording is streamed to the
file service while it runs (`FileManagerRpc.beginUpload` / `appendUpload` /
`finishUpload`) and appears under its name only when it is complete. It is
limited to 2 GiB (about three hours); past that it stops and is saved at the
limit. A full disk fails with `NO_SPACE`, and nothing is left behind. While
saving, `camera.state` reports `recording.saving` (`sentBytes`,
`totalBytes`). A recording over 32 MB is confirmed by its size on disk; the
file service already read its digest back when it was published.

Switching devices or the resolution discards an active unsaved recording, so
the resolution cannot change while recording.

[Overview](../camera.md) · [Development](development.md)
