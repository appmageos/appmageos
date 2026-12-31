---
title: Studio workflows for agents
description: The short, ordered loop an agent follows to make a Studio video and show it, with the commands for each step.
guide: user
version: 0.7.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/workflows.md by just agent-catalogue. Edit that source, not this publication input. -->


# Studio workflows for agents

Agents (the Assistant, a coding agent, any other) make videos with the
`studio` commands. They are one command set: `os studio …` in the
Assistant, `os-cfg studio …` in a terminal, the same words and inputs, and
all of them work in both except the terminal's own recording tools
(`shoot`, `prep`, `restore`). `caps studio` lists them. Each maps onto one
`StudioRpc` method. A result is `{ok, operation, data}`, or
`{ok: false, error: {code, message, details.problems}}`: the problems are
the list of things to fix. You decide every step; templates only save typing.

## The loop

1. **Plan.** Read what you were given first (a README says what may be
   claimed). Write the scenes and the lines before touching Studio: what each
   scene says and what it shows, about 30 s for a launch video. Make it read
   well: [Making a great video](craft.md).
2. **Document:** ask once for it, then make it:
   `agent permissions request {"reason": "…", "resources": [{"kind": "studio.document", "id": "<id>"}]}`
   (Assistant; one approval covers every change to the video this task
   creates, and only those: see the rules), then `studio create <id> --title "<title>" --formats wide:1920x1080`.
3. **Media:** `studio import <id> <file> --id <asset> --license <licence>`,
   each file once, with the licence its owner gave (`own` for the person's
   own files, `generated` for AI-made ones). Screen recordings of your own:
   [recording](recording.md).
4. **Narration:** `studio narrate <id> --id n1 --text "<line>" --style "<delivery>"`,
   one call per line. A `MISMATCH` (the voice did not say the script) is
   regenerated.
5. **Edit:** one `studio patch <id>` that replaces `/presentation` with every
   track (the picture, titles and marks, the narration), the patch in
   `--ops` (Assistant: `args.ops`). `studio plugin <template>` describes a
   template's parameters; use only listed plugins.
6. **Captions:** `studio captions <id> --style clean|karaoke|bold|minimal`.
7. **Sound:** `studio sound voice <id> --apply`, then
   `studio sound music <id> --asset <music> --apply` (or `--sound calm-pad`),
   then `studio sound sfx <id> --apply`.
8. **Check:** `studio lint <id>` until `ok: true`; fix each listed problem
   with a patch and lint again.
9. **Show it.** In Studio (no render): open the Studio app and run its app
   command `studio.preview.open {"project": "<id>", "play": true}`. It is
   playing when its result, or `studio.preview.state`, says
   `playing: true`; `studio.preview.check {}` runs the QA plan checks and
   `studio.preview.state` `qa.pass` gives their result. As a file instead:
   `studio render <id> --play` (Media opens it when it is written).
10. **Review and iterate** (renders): see
    [review a render](usage.md#review-a-render). Change only what is wrong;
    unchanged scenes are reused.

The worked example of the whole loop is
[a short launch video from a folder of material](usage.md#a-short-launch-video-from-a-folder-of-material).

## Long jobs: the document is the checkpoint

A video is a dozen or more steps. Keep the plan in your reply or your task
list, and do the steps in order. Everything done is in the document:
`studio state <id>` lists the assets (imported, narrated), the tracks and the
captions, and `studio lint <id>` what is still wrong. A job that stopped
(a turn ended, a step failed) continues from there; never start the document
again.

## Rules

- A call that answers `pending: true` with a `job` (it waited behind other
  Studio work, e.g. `studio sound music` or `studio ramp`) is still running
  and will finish on its own: follow it with `studio status <job>` and never
  call it again. Renders, generated music and effects, and `capture stop`
  are jobs too. `studio jobs` lists them; `studio cancel <job>` stops one.
- Never claim a feature in narration or on screen without a source: the
  README of the material, or a beat's `claims`.
- Every change is signed in the history. The Assistant signs as itself
  (its thread) and cannot name anyone else; from a terminal, pass `--actor`
  on each change so history stays readable. `studio undo <id>` takes back
  the latest change (itself recorded); `studio revert <id> <entry>` takes
  back one entry and refuses when a later change touched the same places,
  so it never undoes someone else's work.
- Timeline edits (move, trim, split, delete, ripple-delete, duplicate,
  insert, set, anchor) go through `studio clip-edit`: it keeps each clip's
  placement relative to others, shows the JSON Patch first, and writes it
  with `--apply --if-revision <rev>`. Prefer it to a hand-written patch for
  these edits.
- The video's one approval covers changes to its document only. Recording
  the screen (`studio capture start`) and letting others watch
  (`studio preview-share`, `studio preview-lan`) ask the person each time.
- A file or folder a command reads or writes is held to the Assistant's file
  rules, as reading or writing it directly would be.
- Do not edit files inside a document by hand; patch it.
- Never call an AI provider directly. Generated music, effects and AI video
  cost money: see [safety](usage.md#safety).
- Publishing does not exist yet; never upload a render elsewhere without the
  person's explicit request.
