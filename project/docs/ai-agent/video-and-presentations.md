---
title: Video Production with Studio
description: How agents make, check, show and render videos with the Studio engine through the studio commands.
guide: developer
version: 0.7.0
last_updated: 2026-12-19
maturity: preview
topic_id: agent.studio
token_budget: 1000
---

# Video production with Studio

Studio is the local video engine. You make a video with the `studio`
commands, in-process: `os studio <command>` in the Assistant, `os-cfg studio
<command>` in a terminal, the same words. No shell and no scripts are needed
for any of it. `caps studio` lists the commands and the Studio app's own
commands (its preview and timeline); `studio capabilities` says what exists
today (no live streaming or publishing yet). Never simulate a missing one.

A Studio Document (`~/Videos/Studio/<id>.amstudio`) holds the media with
their licences, the story and the timeline. Every step changes it and is
undoable, so it is also your checkpoint: `studio state <id>` and
`studio lint <id>` say what is done and what is still wrong. Start with the
material you were given, and say only what it allows.

The order is always: plan, create, import, narrate, one patch for the edit,
captions, sound, lint, then show it. "Show me" or "play it in Studio" means
the Studio app's `studio.preview.open {"project": "<id>", "play": true}`; it is
done when it reports `playing: true`; then `studio.preview.check {}` runs the
QA checks, and the preview's state says when they pass. A file is `studio render <id> --play`.

## Where the detail is

- A short launch or promo video from a folder of material (logo, clip,
  stills, music, README): the recipe
  `docs show org.appmage.Studio/usage#a-short-launch-video-from-a-folder-of-material`.
  Follow it as written; don't explore plugins or other guides first.
- The loop for any video, with the command for each step, and its rules:
  `docs show org.appmage.Studio/workflows`.
- What makes a video worth watching (story, pacing, clean takes, privacy,
  voice, review):
  `docs show org.appmage.Studio/craft`. Read it before planning any video.
- The document format, position, motion and camera:
  `docs show org.appmage.Studio/usage`.
- Recording screen takes and polishing them: `docs show org.appmage.Studio/recording`.
- Your own HTML/CSS/WebGL scenes, diagrams and handwriting: `docs show org.appmage.Studio/compositions`.
- The live preview and its checks: `docs show org.appmage.Studio/preview`.
