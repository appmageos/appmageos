---
title: Screenshot
description: Capture still images and screen recordings using the shared desktop overlay.
guide: user
version: 0.2.0
last_updated: 2026-10-20
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/screenshot/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Screenshot

Screenshot opens a modal capture overlay, not a separate app window. Use
Press `Super + Shift + S` or launch `org.appmage.Screenshot`. Choose an area, full screen or
authoritative window, then capture an image or start recording.

- [Usage and privacy](screenshot/usage.md)
- [Implementation and testing](screenshot/development.md)

For automation, discover this app's generated contract, resolve the exact
`shell:system_overlay` controller and the `ScreenshotTool` component scope, then
read `screenshot.state`. Every mutation needs that state's transient request ID
and generation. Controller/component identity and transient identity are separate;
do not reuse a target after dismissal/replacement. Use structured commands/RPCs
before diagnostic raw UI evaluation.

Recording status/refresh/stop lives in the separate `RecordingSession` component
on `shell:panel`, also described by this app's generated contract. Resolve its
exact controller/generation/component scope; stop requires the explicitly read
recording identity. The optional panel indicator uses this same command. These
controls remain alive after the modal capture UI closes.
