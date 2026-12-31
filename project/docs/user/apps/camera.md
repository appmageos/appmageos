---
title: Camera
description: Take photos and videos with a webcam or your phone camera.
guide: user
version: 0.2.0
last_updated: 2026-12-08
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/camera/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Camera

Camera shows a live picture from a webcam, or from your phone through
AppMage Link, and saves photos and WebM videos with sound. You choose the camera
and the microphone; both are remembered. The microphone is on only while a
video is recorded.

- [Usage and privacy](camera/usage.md)
- [Development and tests](camera/development.md)

For agents: discover `org.appmage.Camera` through generated contracts, launch
it, resolve the exact ready window and read `camera.state`. An open window is
not a working camera: check `ready`, and read `error` (a stable `code` and a
message that says what the person can do). Missing hardware or blocked access
is a blocked capture, not a photo or video. `camera.restart` is the Try again
button, for after the person fixed the cause.
