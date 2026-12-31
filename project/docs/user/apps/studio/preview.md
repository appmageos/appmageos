---
title: Live preview
description: Play a Studio Document without rendering it, in the Studio window or from a link on another computer, with the render's own plan, titles, captions and sound; every edit shows within seconds.
guide: user
version: 0.3.0
last_updated: 2026-12-12
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/preview.md by just agent-catalogue. Edit that source, not this publication input. -->


# Live preview

The live preview plays a Studio Document without encoding a video. Studio
compiles the plan the renderer would encode, from the live document, whenever
it changes. The compile, the snapping and the overlay pages are the same as a
render's, so what you see is what a render will contain, within the limits
listed under [what is approximated](#what-is-approximated). Nothing is built
or copied: an edit, by you or by the Assistant, is in the preview within a few
seconds.

## Open it

- **In Studio:** open the document's tab (from Home) and press **Preview**
  in its Edit mode. The preview opens at once. A take whose 540p proxy is
  still being made shows **Loading…** until it is ready.
- **Only the tab in front plays.** When you switch to another tab, the
  preview remembers where it was, whether it was playing, its loop and
  speed, and the picture on screen, then frees its memory. When you come
  back, that picture shows at once and the preview carries on from there.
  It plays again only if it was playing.
- **With a command:** `studio preview-live <document>` prints
  the in-app link, the plan, and how long the compile took.
- **On another computer on your network:** share a link (below), or run
  `just studio-preview <document> --instance <name>` from a development
  workstation. That prints the same kind of link and prints it again while it
  is still live (`--new` makes a fresh one).

## Share a link

**Share link** (in the preview's ⋯ menu) or
`studio preview-share <document> --lan` makes a link to this one
document:

- read-only: it plays the preview and nothing else;
- it expires after 7 days (`--days`, at most 30);
- it can be revoked at once: **Revoke** under the preview, or
  `studio preview-revoke <id>`. `studio preview-links` lists
  them, without their secrets.

`--lan` also serves it on this computer's local network address, for a
browser on another computer on the same network. That listener is off until a
LAN link exists (or `studio preview-lan on`), answers only preview
files of live links, and stops when the last LAN link is revoked or expires.
Sharing beyond your network is not available yet.

## The controls

The video fills the preview. One toolbar over its bottom edge holds every
control. It stays out of sight until you point at the bottom of the video, and
hides again a moment after you leave it. While it is hidden, nothing covers
the picture.

- **Pin** (right end) keeps the toolbar shown. Click it again to let it hide.
- **Go to a time:** click the time readout, or press **G** (or **Ctrl+G**),
  then type or paste a time and press **Enter**. These all work: `17:43.90`,
  `1:02:03.5` (hours), `0:05` and plain seconds (`1063.9`); the readout copied
  whole (`17:43.90 / 20:00.00`) works too. Times count like the readout, from
  the start of what the preview shows. **Esc** cancels. A time that doesn't
  read shakes the field and shows a hint. On a shared link page the address
  keeps the time (`…/index.html#t=17:43.90`): a copied link opens there, and
  changing the `#t=` part jumps there.
- **Scenes:** point at the small bar on the toolbar's top edge to see the
  scenes as cards above it. Click the bar to keep them shown, and click a card
  to go to that scene.
- **540p / 1080p:** the takes play from 540p copies by default, which load
  and seek quickly. Choose 1080p to judge sharpness. Once you choose it,
  Studio makes the 1080p copies for the whole video in the background,
  starting where you are, and keeps them. Until a take's 1080p copy is ready
  and downloaded, that take plays its 540p copy, so playing never stops to
  wait; the status reads "1080p · preparing 3 of 12" meanwhile. The 1080p
  copies use the bandwidth the 540p ones leave. On a slow connection the
  preview stays on 540p where it has to, rather than stalling. Your choice is
  remembered, and the next visit plays 1080p from the start wherever its
  copies are already downloaded. The original recording is never sent.
- **Live / Exact sound:** the live mix is made in the browser from the plan's
  clips, volumes and ducking. **Exact** plays the render's own mix and is
  offered only when one exists for this exact plan.
- **Updates by itself:** the preview, on a shared link page and in Studio's
  own window alike, picks up each new version of the document as soon as it
  is ready, playing or paused, without a refresh. It keeps its place, keeps
  playing, and downloads only the files that changed. The version on screen
  plays on until the new version's files around the playhead are in; then it
  switches in one step, and a short note such as **Updated · s04b** names the
  scenes that changed. If those files take more than 20 seconds, it switches
  anyway, the note ends "still loading", and the picture waits with
  **Loading the update…** where a file is still missing. R looks for a newer
  version at once.
- **Your choices stay:** picture, sound and speed are remembered for each
  link (in Studio, for each document) and come back the next time it opens.
- **Preparing 64%**: when a preview opens, the files of its opening (about
  the first 12 seconds) are downloaded first, so it never plays into a part
  that has not loaded. Play is offered when they are in, and the rest of the
  video keeps downloading behind it (see [Loading and caching](#loading-and-caching)).
  If a part is still not in while playing, the preview stops on the exact
  frame on screen and says **Loading 42%**. It never shows a frame twice and
  never goes black. It plays on from that frame, with the sound in step, as
  soon as the part is in.
- A small **amber dot** in the top corner means a newer edit could not be
  shown (it did not compile, a file is missing, a scene has nothing to show,
  or a caption failed its check). The preview keeps playing the last good
  version; point at the dot to see why. It goes away by itself once a later
  version works.
- **CC** turns the captions on or off for you, and **⋯** has the same for
  music, voice, sound effects, highlights and Spark. These toggles change
  only what you see and hear; the video is not changed. They are remembered
  with the pins. While a sound is off the preview plays the live mix. To
  change the video itself over a stretch (no captions in the intro, quieter
  music in one scene), use a track region (see [track regions](usage.md#track-regions)).
- **⋯** holds loop scene, pause while hidden (on by default: the preview
  pauses while its browser tab, or in Studio its window, is hidden or minimised, and
  plays on when you return if it was playing), redaction outlines, speed, and
  in Studio Share link, Run checks and Close.

Pins are remembered for each link (and in Studio for each document). While the scene strip or the toolbar is pinned, the captions rise above it,
so a pinned panel never covers them (only in the preview; the video is
unchanged).

| Control | Keys | Command (Studio window) |
| --- | --- | --- |
| Play / pause | Space | `studio.preview.play`, `studio.preview.pause` |
| Playhead (drag, or click a scene card) | Shift + ←/→ one second | `studio.preview.seek` (`t`, `scene`, `clip` + `offset`) |
| One frame back / forward | ←/→ | `studio.preview.step` |
| Go to a typed time (click the readout) | G or Ctrl+G, Enter, Esc; `#t=17:43.90` in a link | `studio.preview.seek` (`t`) |
| Loop the current scene | L (link page) | `studio.preview.range` |
| Speed 0.5×–2× | | `studio.preview.rate` |
| Redaction outlines | | `studio.preview.guides` |
| Picture 540p / 1080p | | `studio.preview.quality` |
| Sound live / exact | | `studio.preview.audio` |
| Captions, music, voice, sound effects, highlights, Spark on/off | C for captions (link page) | `studio.preview.layers` |
| Show the newest version now | R | `studio.preview.apply` |
| Pause while hidden | | `studio.preview.autopause` |
| Fullscreen | F, Esc to leave | `studio.preview.fullscreen` |
| Pin or show the toolbar, pin the scenes | | `studio.preview.controls` |
| Share or revoke a link | | `studio.preview.share`, `studio.preview.revoke` |
| Run the checks | | `studio.preview.check` |
| Another format (wide, vertical, …), when the video has more than one | format picker beside Preview (Studio) | `studio.preview.format` |

Fullscreen behaves the same way, with nothing else on screen. With reduced
motion, the controls appear and disappear without animating.

On the link page, the same calls are on `window.studioPreview` (the player)
and `window.studioPreviewPage` (fullscreen, sound, picture, pins, show and
hide the toolbar, apply).

## Loading and caching

The preview downloads every file it plays whole, once, and keeps it in the
browser, so it plays from the computer's own disk rather than streaming.

- **The part you are watching comes first.** The next 30 seconds or more are
  downloaded first, on several connections at once. On a slower connection
  it looks further ahead. Then the rest of the video downloads in the
  background. Once everything is in, playing, seeking and replaying need
  nothing from the network.
- **When a file you are about to see is late, it gets the whole
  connection.** Background downloads pause until it is in, then go on.
- **A long music bed does not hold Play.** It plays from the network until
  its download finishes, then switches to the downloaded copy while it is
  quiet.
- **Waiting never replays.** If a file is not in yet, the picture holds on
  the frame on screen and goes on from there; after a jump, it holds on the
  frame you jumped to. Nothing you already saw is shown again.
- **A file the browser cannot play never stops the preview.** It is loaded
  again, then downloaded again, then a 1080p take falls back to 540p (any
  other file plays straight from the network); only then is the layer shown
  as it is while playing goes on. `studio.preview.state` lists these under
  `mediaErrors`.
- **An edit downloads only what changed.** Each file is named by its
  content, so a take, page or sound that did not change is never downloaded
  again, on this link or any other link from the same computer.
- **A second visit opens at once** from what is already downloaded.
- The browser keeps up to about 2 GB of preview files, or half the space it
  allows a site, and removes the ones used longest ago first.
- It works the same way on a plain `http://` link on your network, over the
  internet through a secure link, and in Studio's own window.

The state is in `studio.preview.state` under `files`:
- how many files are downloaded;
- the measured speed and round trip;
- how far ahead it looks;
- what is downloading now.

## The timeline

Under the preview in Studio, the timeline shows the document as it will
render. Every clip sits at its compiled time, in lanes made from its tracks:
Video, Overlays, Spark, Captions, Narration, Music and SFX. Takes show a
filmstrip, sounds a waveform, and both are made the first time they are
needed. Above the lanes are the scenes, the time ruler and markers. A chain
icon marks a clip placed relative to another clip or to a take mark; take
marks are the small ticks along a take.
Track regions (a stretch where a track is off or set differently) show as
hatched bands over their lane, labelled with what they set; off is darker.

- Press the ruler or an empty part of a lane to go there, and drag to scrub.
- Click a clip to select it (Ctrl adds to the selection); double-click goes to
  its start.
- **−**, **Fit** and **+**, or Ctrl + the mouse wheel, zoom from the whole
  video down to single frames. While it plays, the timeline follows the
  playhead.
- With the timeline focused: the arrow keys move between clips, `+` and `-`
  zoom, Shift+Z fits the selection (or everything), Enter goes to the clip,
  Esc clears the selection.

### Editing on the timeline

- Drag a clip to move it, or drag its left or right edge to trim it. Clips
  snap to whole frames and to the edges of nearby clips.
- With one clip selected: Ctrl+B splits it at the playhead, Delete removes
  it, Shift+Delete removes it and closes the gap, Ctrl+D duplicates it,
  Alt+← and Alt+→ trim its end by a frame (with Shift, its start), and
  Ctrl+← and Ctrl+→ move it by a frame (with Shift, by a second).
- Ctrl+Z undoes your own latest change and Ctrl+Shift+Z redoes it. Undo
  takes back only what this Studio window did: a later change by the
  Assistant or someone else stays. If that later change touched the same
  clip, Studio says so and leaves both as they are.

Placement is kept. A clip placed after another clip, or with it, stays that
way when you move or trim it: only its gap or offset changes, and the clips
placed after it follow. Trimming the start of a take also moves where the
take starts playing, so the picture stays where it was.

The buttons above the timeline do the same without the keys: **Undo**,
**Redo**, **Split**, **Duplicate** and **Delete**. Split cuts the selected
clip at the playhead, or the picture under the playhead when nothing is
selected. A button is dimmed while there is nothing for it to do.

Every gesture is one edit, the same one an agent makes with
`studio clip-edit` (move, trim, split, delete, ripple-delete, duplicate,
insert, set or anchor). It shows the change first and writes it only with
`--apply`. `studio revert <id> <entry>` takes back one entry of the history.

Commands: `studio.timeline.state`, `studio.timeline.select`,
`studio.timeline.zoom`, `studio.timeline.edit`, `studio.edit.undo`,
`studio.edit.redo`, and `studio.timeline.check`, which reports whether
every clip is drawn at its compiled time within one frame.

## Checks beside the preview

In Studio, the **Checks** panel under the preview shows the latest QA gate
result for the format being previewed. It says whether that result is for the
version on screen. **Check now** runs the checks that need no render (no AI).
Click a finding to go to its moment.

## What it reports

`studio.preview.state` reports:

- the time, rate, range and loop;
- the plan key and revision, and whether an update is waiting or a newer edit
  failed;
- the picture quality and the sound (`live`, `exact` or `none`), and whether
  an exact mix exists;
- buffering, what is still loading, and dropped frames;
- the largest picture-to-sound offset measured while playing;
- what is approximated;
- the toolbar and scene strip (pinned, shown), and the latest checks.

`studio.preview.frame` describes a frame without pixels: each visible layer
with its clip, source time, box, camera and active redactions, and which of
its effects are approximated. An agent can check placement this way before it
renders anything.

## What is approximated

The preview plays camera moves, keyframed boxes, opacity, rounded corners,
overlay pages and redaction coverage exactly as the render computes them. The
redactions are frosted with a browser blur rather than ffmpeg's pixelate-and-
blur, and they cover the same padded region. The plan label's tooltip lists
anything less exact:

- **A**: approximated. The grade (`eq` and two-point `curves`) is drawn with
  SVG filters, and a blurred `fit` background is drawn with CSS blur.
- **G**: geometry exact, look different: redaction, shadow.
- **X**: not shown. Motion blur, transitions, stage (device frame and tilt),
  speed ramps and other ffmpeg-only filters.

Judge timing, framing, captions and sound in the preview. Judge final pixels
in a render: draft or one scene (`render --scene`).

## Limits

- A machine whose in-app video does not paint (a VM without video
  acceleration) shows overlays but no picture. Open a link on another
  computer instead.
- The first preview of a long document makes the take proxies, which can take
  a minute or two; 1080p copies take longer. Later previews open at once.
- A private or incognito window keeps nothing between visits: it downloads
  the files again each time.
