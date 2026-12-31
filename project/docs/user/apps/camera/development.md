---
title: Camera development and tests
description: Component-owned camera commands, resource lifecycle, the WebKit capture path and validation.
guide: developer
version: 0.2.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/camera/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/specs/camera-app-agent-control.md`

# Development and tests

The package manifest owns launch metadata and the entry layout. `OsCameraApp`
owns callable command/state fields using the common app SDK; buttons, the
picker, settings, gallery actions, menu and keyboard shortcuts all run those
same commands. `CameraModel` owns MediaDevices, MediaRecorder, settings,
countdown, capture persistence and the recent-capture list. Settings, the
remembered camera and recent captures persist through the app shell's
`static rememberedState`. Shared FileManager, Clipboard and
DesktopAppRegistry RPCs stay in the platform. No private backend is required.

## Capture path

WebKitGTK 2.54 enumerates cameras with a GStreamer device monitor filtered on
`Video/Source`. The image ships no `v4l2` GStreamer plugin, so every camera
is a PipeWire node opened with `pipewiresrc`, from inside WebKit's bubblewrap
sandbox. Rules learned on a test laptop (2026-12-08):

- **Open the camera only once the view is in the document.** WebKit decodes no
  frame into a `<video>` that is not attached (it stays 0x0; attached, the same
  stream shows 1280x720 within 1.6 s). The app used to await the camera inside
  `initialize()`, before the layout attached the view, so the first preview
  always timed out and only a later hand-picked camera worked.
  `initialize()` now starts the open without waiting, and the frame timeout
  only runs while the element is attached.
- **Retry a device refused right after its last stream stopped.** For about a
  second after a stream stops, an exact `deviceId` request fails with
  `OverconstrainedError` (constraint `deviceId`). Opens retry twice with a
  short wait; a camera that sends no frame is reopened once. The last try asks
  for no size: some cameras give no picture in a size they claim to have.
- **Ask for the resolution in `getUserMedia`; reopen to change it.** The
  stream is never renegotiated live with `applyConstraints` (WebKit's own
  capturer says `pipewiresrc` renegotiation is unreliable).
- **A screen cast is a `Video/Source` too.** The remote-desktop service keeps
  an `xdg-desktop-portal-wlr` node open; WebKit lists it as a camera, on a
  test laptop with the label `unknown`. `isCameraInput()` filters it out. The AppMage Link
  phone camera (`<phone name> camera`, or `Phone camera`) is a real camera node
  and stays.
- **Every wait has a deadline.** `getUserMedia` gets 10 seconds, the first frame
  8 seconds. While the preview runs, `watchPicture()` looks at the number of
  pictures shown: a track can say `live` while nothing arrives. After 5 seconds
  without a new one the recording is saved and the camera reopened, or reported
  as disconnected when it is no longer listed.
- **Camera choices and settings carry `overlaps: true`**, so they run while another
  command is still waiting for a camera. The newest camera choice wins
  (`startToken`).

## Sound

`CameraSound` owns the microphone: the choice, the list, opening it for one
recording, and its errors (`MICROPHONE_PERMISSION_DENIED`, `_NOT_FOUND`,
`_BUSY`, `_LOST`). The preview stream stays without sound; `mix()` gives the
recorder the camera's track and the microphone's. Learned with WebKitGTK 2.54
and PipeWire test devices (2026-12-23):

- `enumerateDevices()` gives microphones no name or ID until one was open in
  the page. `names()` opens one for a moment when Video mode is chosen.
- `getUserMedia({audio})` fails with `OverconstrainedError` when the page has
  not listed its devices yet, so the model always lists first.
- The recorder writes Vorbis for plain `video/webm`; the model asks for Opus.
- The file's clock starts at the computer's uptime, not at 0: a player shows a
  length of hours and jumps to the end. `WebmClock` corrects the time of each
  cluster while the file is written. Picture and sound share that clock.

WebM files written this way have no length in their header, so some players
show it only at the end.

## Recording to disk

Recordings used to be saved through one `FileManagerRpc.writeFileVerified`
call, whose 8 MB limit capped a clip at about 40 seconds. Now
`ChunkedFileWriter` (`src/client/ChunkedFileWriter.js`) writes the recording
while it runs, through the file service's generic chunked upload:

- `startRecording()` picks the destination and calls `beginUpload` before the
  recorder starts, so a full disk fails up front (`NO_SPACE`).
- Each `MediaRecorder` chunk is queued; about 1 MiB at a time, and whatever
  there is every 2 seconds, is sent with
  `appendUpload` (ordered index, base64, per-piece SHA-256). Only that unsent
  tail is in memory, plus the first 8 MB for the thumbnail and the download
  offered when saving fails. A writer more than 32 MB behind fails with
  `WRITE_TOO_SLOW`.
- On stop, the rest is sent with progress (`recording.saving`), then
  `finishUpload` publishes the file without ever replacing one (a generated
  name that is taken gets `-2` … `-6`) and reads its digest back from disk.
- The upload is opened with `keepPartial`: a failed write costs only that piece,
  and the upload is finished with what came before (`partial`). When it can't
  be finished, `release()` leaves the file to the file service, which publishes
  it at once, after two silent minutes, or at the next login, and names it in
  `recoverUploads`. `showCutOff()` asks for those when the window opens.
- `recordVideo()` (a clip of a set length) answers with that save when its recording
  ended early, and never stops a recording that began since.
- Anything that ends the camera's stream calls `keepRecording()` first. Closing
  goes through the shared close question: `unsavedWork()` names the recording
  and `settleUnsavedWork()` saves it, so nothing is asked. If it was cut off,
  the window stays once to say so.

The server side is `src/server/helpers/upload-sessions.js` in
system-ui-server: sessions are confined to the home folder (real paths), owned
by the opening app, at most 4 at once, 4 MiB per piece, 4 GiB per file, expire
after 2 minutes idle, and keep 64 MB of disk free. The list of `keepPartial`
uploads is `~/.local/state/appmage/kept-uploads.json`.

On open, the model lists devices first and opens the remembered camera (by ID,
then by name) or the first real one, so the first `getUserMedia` goes straight
to the right device. `devicechange` refreshes the list and opens a camera that
appears while there is none.

`CameraCloser` (`system-ui-server/src/client/core/`, shared with Screenshot) turns cameras off. WebKit closes a camera on the page's main
thread, and a PipeWire camera that has not started yet makes it wait up to
30 seconds: the whole window stands still. So a camera is never stopped before
its first picture. If the person switches or closes earlier, it runs out of
sight until that picture comes (at most 31 seconds) and is stopped then. Use
`model.turnOff(stream)`, never `track.stop()` directly.

## Tests

Run `just test-app org.appmage.Camera` for real component registration, human
bindings, device/permission races, the late-attached preview, busy-device retries, the no-renegotiation open path, screen-cast
filtering, remembered device, settings, self-timer, gallery actions, stream
disposal, recording limits, streamed recording (ordered pieces, full disk,
camera switch, close, broken upload), the microphone's choice and failures,
the recording's clock, durable capture digest verification and
no-overwrite tests with synthetic media. Run `just agent-catalogue --check`
to detect contract drift.

Under an exclusive instance test reservation, run
`just test-camera-live <instance> <uid>`. It brings two test cameras (the kernel's
`vivid` driver) and a silent microphone for the time of the run, so it works on
a machine without a camera and never photographs or films with a real one. It
does every job as the Assistant, the main ones with the window's own buttons
too, reads the stored files with another program, and puts everything back.
Only a real camera can prove its permission and privacy switch, another program
using it, unplugging it, a phone camera and the picture itself.

`tests/qualification.json` lists every job with its checks.

[Overview](../camera.md) · [Usage](usage.md)
