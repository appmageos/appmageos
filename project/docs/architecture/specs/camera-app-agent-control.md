---
schemaVersion: 1
id: architecture/specs/camera-app-agent-control
title: Camera App Agent Control
description: Component-owned Camera commands, state, capture persistence, lifecycle and validation boundaries.
guide: architecture
version: 0.2.0
created: 2026-10-04T13:20:00.000Z
updated: 2026-10-04T13:20:00.000Z
tags:
  - agent-control
  - built-in-apps
  - camera
links:
  - architecture/specs/built-in-app-agent-manifest
  - architecture/specs/open-with-app-agent-control
last_updated: 2026-10-14
maturity: preview
---

# Camera App Agent Control

## Status

The app migration relocates Camera into `subsystems/web-runtime/apps/camera` with its
manifest, layout, components, actual `CameraModel`, linked Markdown and tests.
The component declares five command fields and one state field through the
common SDK. No Camera Feature, CommandRegistry or `.agent.json` remains.
All 32 migrated host tests pass, including real component construction,
shared controller registration, disposal and generated/runtime schema parity.
The installed default/1000 no-capture migration baseline passes mounted controls,
verified discovery, human refresh and native/controller cleanup. No camera was
found, so physical capture remains blocked. Installed evidence is recorded separately;
the earlier capture qualification below is historical evidence, not
proof that the migrated installed revision has passed physical capture.

Qualification of `org.appmage.Camera` (supersedes an earlier qualification). Feature Contract API v1 with shared `bindCommand`. **31 host tests passed; installed preview, photo, timed video and recording-toggle start/stop checks independently passed on default VM UID 953 on 2026-10-04.** Run `just test-camera-live <instance> <uid> [capture]`. Capture is opt-in; JPEG and WebM streams are independently probed and fully decoded before cleanup. The toggle additionally verifies the default no-overwrite video destination and deletes only its exact newly created file. Human browser-download completion remains pending; this is not exhaustive app or release-image qualification.

## Architecture

### Current development qualification (2026-10-04)

`just qualify-app org.appmage.Camera --run --instance default --uid 953`
passed with the reviewed five-job
inventory and reusable host/installed checks. Installed checks cover actual
human shutter and recording buttons, semantic capture, digest readback,
independent JPEG/WebM decoding, negative inputs, exact live targets, window
teardown and owned-file cleanup. An earlier wrapper run failed and was not
accepted; the visible direct run and subsequent complete gate passed.
This supersedes the partial development status above, not release-image evidence.
The ancillary browser-download copy is not used to verify durable capture;
the persisted Pictures/Videos file is authoritative.

```text
Component command/state fields -> shared ApplicationContract executor -> CameraModel -> browser/file-service host
```

`CameraModel` owns the preview stream, recorder, device list and capture
persistence. `OsCameraApp` supplies browser dependencies and declares the
commands, readers and independent digest verifier. Picker, refresh, shutter and
record buttons use `bindCommand`; the refresh menu invokes the same callable
component command. The common component lifecycle registers the fields once;
duplicate IDs still fail on the real controller. Application operational
readiness and usable camera frame readiness remain separate concepts.

`app.json` preserves the shared `/camera` launch policy, app identity, dimensions
and aliases. Metadata is projected into BUILTIN_APPS by normal generation, not
a second hand-maintained registry. FileManager RPCs remain shared platform
capabilities. Canonical linked guidance lives in the package's `docs/`; public
guides and static schemas are derived by `just agent-catalogue`.

Preview readiness requires a live attached track, nonzero frame
dimensions and current frame data, not merely a fulfilled getUserMedia request.
Device selection waits at most eight seconds for this condition and aborts on
supersession/teardown; a timed-out stream is released. Thus a successful select
can be followed immediately by capture without a guessed client delay.

## Supported operations

| Command | Human control | Verification |
| :--- | :--- | :--- |
| `camera.list-devices` | Refresh button | Devices enumerated again and compared. |
| `camera.select-device {deviceId}` | Camera picker | Live track on the selected device attached to the preview; stale ids give `CAMERA_DEVICE_NOT_FOUND`. |
| `camera.take-photo {filePath?}` | Shutter | `FileManagerRpc.writeFileVerified` then the verifier reads `getFileDigest`; digest and size must match. |
| `camera.record-video {filePath?, durationMs?}` | none (agent timed clip) | Same digest read-back. Schema 100–20000 ms (the shared contract caps a command deadline at 30 s). |
| `camera.recording.toggle` | Record button | Recorder state on start; stored-file digest on stop. |
| State `camera.state` | n/a | Bounded: 16 devices, labels 128, ids 256, last capture summary; never blobs or bytes. |

Browser downloads are a human affordance: the window marks a real click (`markHumanGesture`, a capturing listener before the bound command runs) and only a marked photo/stop triggers the download. A recording that cannot be stored is still offered to the human as a download and the command fails with `VIDEO_SAVE_FAILED`.

## Errors

`CAMERA_NOT_READY`, `CAMERA_DEVICE_NOT_FOUND`, `CAMERA_UNAVAILABLE`, `CAMERA_CAPTURE_FAILED`, `PHOTO_TOO_LARGE`, `PHOTO_SAVE_FAILED`, `VIDEO_SAVE_FAILED`, `RECORDING_EMPTY`, `ALREADY_RECORDING`, `NOT_RECORDING`, `INVALID_FILE_PATH`, `INVALID_EXTENSION`, `FILE_EXISTS`, `CAMERA_SUPERSEDED`, `STALE_TARGET` (window closed), plus the shared `INVALID_COMMAND_INPUT`, `CONTROL_NOT_ACTIONABLE`, `VERIFICATION_FAILED`.

## Test matrix

| Area | Evidence |
| :--- | :--- |
| Contract/schemas | strict bounded schemas, descriptions, 5 commands + 1 state |
| Registration | real `UiController`: one connection, duplicate rejected, disconnect/destroy release |
| Persistence | stored digest read back; tampered/missing/unwritten file fails; invalid paths write nothing |
| Recording | bounded bytes (oversize chunk dropped, `limitReached`), disconnect stops, device switch discards, toggle start/stop |
| Human parity | real `bindCommand` on shutter, picker, record; downloads only on a human gesture; flag does not leak |
| Lifecycle | destroy stops recorder and tracks, later calls `STALE_TARGET`, a stream granted after close is released |
| Live | `camera-live-contract.mjs`: independently passed on default/953; owned exact-generation window, semantic + human refresh click, strict rejections, photo and video digest readback and ffprobe/ffmpeg decoding; owned files, window and controller removed before pass |

## Explicit gaps

- Destination safety: every save sends `FileManagerRpc.writeFileVerified { createOnly: true }`, which stages and fsyncs the bytes and publishes them with an atomic no-replace link; `FILE_EXISTS` from the service maps to the contract's `FILE_EXISTS`. An early `getFileMetadata` lookup for explicit paths is advisory only (a taken name fails before capture/recording; a failing lookup is ignored). The backend `createOnly` option was added separately; the installed revision must include it before the live capture phase relies on it.
- Start races: `CameraModel.startToken` makes the newest `startCamera` win; an older request that resolves or fails later releases its stream, does not touch status, and `camera.select-device` reports `CAMERA_SUPERSEDED`. Closing the window while a prompt is open also releases the late stream.
- The capture-mode live run clicks the real shutter and record buttons, reads back their default `~/Pictures`/`~/Videos` saved-file digests, independently decodes the media, and removes its exact newly created captures. Ancillary browser-download completion is not the durable-save verifier.
- The live default mode cannot prove capture without a camera; it reports the capture phases as blocked, never as passed.
- `loadDevices` rejection from the refresh button is logged, not shown in the status label.
