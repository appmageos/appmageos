---
title: Studio
description: Local, agent-driven video engine — Studio Documents, titles and captions, narration through the central AI service, and offline rendering to MP4.
guide: user
version: 0.4.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/index.md by just agent-catalogue. Edit that source, not this publication input. -->


# Studio

Studio turns recordings, images, narration and music into finished videos on
your own machine. Everything is described in a **Studio Document** — a folder
ending in `.amstudio` under `~/Videos/Studio` — and every operation is
available to people, to the Assistant and to external agents through the same
path: the Studio app, the `studio` commands, and `StudioRpc`. A `studio …`
command in these guides is the same command, with the same words and inputs,
as `os studio …` in the Assistant and `os-cfg studio …` in a terminal;
`caps studio` (or `os-cfg studio -h`) lists them.

- [Making a great video](studio/craft.md) — story, pacing, takes that work the
  first time, privacy, voice and the review loop. Read it before planning.
- [Making a video](studio/usage.md) — the document, the timeline, titles, captions,
  narration and rendering, with complete `studio` examples.
- [Recording takes and shot lists](studio/recording.md) — screen takes with marks,
  scripted shoots (Spark speaking and moving included), reshoots and captions
  from what was said.
- [HTML compositions](studio/compositions.md) — your own animated scenes in HTML,
  CSS, JavaScript or WebGL on the timeline.
- [Workflows for agents](studio/workflows.md) — the production loop an agent follows
  to build, check, render and review a video without a person.
- [Development and tests](studio/development.md) — engine structure, the renderer,
  invariants and how to extend Studio with plugins.

## The Studio window

- **One tab per video.** **Home** lists your videos, last edited first, each
  with a picture, its length and its renders; opening one turns that Home tab
  into the video's tab. **New video** asks for a title and a shape (wide,
  vertical or square) and opens the new video in its tab. Opening a video that is already open goes
  to its tab. + or Ctrl+T opens a Home tab, Ctrl+W closes a tab, and you can
  drag tabs to reorder them or pin them from their menu. Studio remembers
  your tabs and their modes for next time.
- **Modes**, on the row under the tabs: **Story**, **Edit** (the live
  preview and timeline), **Media**, **Review** and **Export** (the check with
  the format, length and last render, the render queue, and each finished
  render with Play, Show in Files and Share, which copies the video to paste
  into a chat, an email or Files). Alt+1 to Alt+5 switch between them. Story,
  Media and Review are coming next; until then agents reach them through
  `os-cfg studio`.
- **For agents:** each of Studio's app commands (`caps studio`) acts on the
  tab in front, or on the one named with `tab` (a tab id or the video's id).
  `studio.state` lists the open tabs. With Home in front and videos open, a
  command that names none is refused with `AMBIGUOUS_TARGET`.

## What works today

- Studio Documents with four layers (assets with provenance, structure,
  presentation timeline, header), JSON Patch editing, validation, history and
  undo.
- Media import by content hash with probed facts (duration, size, audio).
- Built-in plugins: title card, lower third, word-highlight captions, end card
  templates; fade, crop-zoom and Ken Burns effects; crossfade; music ducking
  under narration; MP4, SRT and preview-frame exporters.
- Narration generated through the central AI service (`tts` capability),
  with voice and delivery style.
- Per-clip compositing: position, rounded corners, shadow, opacity,
  keyframed motion with easing, and a virtual camera (zoom/pan).
- HTML compositions: any page you write (CSS, canvas, WebGL) rendered
  frame-exactly into the video, with checks for non-deterministic code and
  text that falls outside the frame.
- Offline rendering of any format (wide, vertical, square…) to H.264/AAC with
  loudness normalization, burned-in captions and an SRT file. Titles and
  captions render invisibly on a private display and are cached, so editing
  one part only re-renders what changed.
- A live preview that plays the timeline without rendering it and follows
  every edit: in the Studio window, or from a read-only, expiring link on
  another computer on your network. See [Live preview](studio/preview.md).
- Screen, window, webcam and sound-only takes ([recording](studio/recording.md)),
  and AI-generated music and sound effects through the central AI service.

## Not yet

Live streaming, publishing, multi-source takes and AI image or video
generation are specified in the
[Studio specification](/docs/architecture/design/subsystems/web-runtime/apps/appmageos-studio-and-video-engine-specification)
and not built yet. `studio capabilities` always reports the current
state; trust it over this page.

## What success means

A render job that reaches `done` has written an MP4 whose duration, size and
streams match the plan, plus its record (`renders/<name>.json`). It does not
mean the video is good: review frames (`studio frames`) or watch it
before publishing anything.
