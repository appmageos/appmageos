---
title: Media
description: Audio/video playback, libraries, radio and queues through the normal application contract.
guide: user
version: 0.2.0
last_updated: 2026-10-14
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/media/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Media

Play local/network audio and video, browse music/video/radio/playlist views, and
manage a playback queue. Views, detail panels and search are internal state, not
URL routes. AudioEngine remains shared; video uses the existing browser backend.

Prefer owning RPCs for library, playlist and radio records. Use exact live
commands for workspace/playback, discovering schemas from the generated contract.
Query current source, capabilities, queue revision and loaded content. Unavailable
hardware/runtime features and missing verification stay explicit.

[Usage and safety](media/usage.md) · [Development and tests](media/development.md)
