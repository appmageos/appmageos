---
title: Making a video with Studio
description: The Studio Document, timeline tracks and clips, titles, captions, narration, music, and rendering — with `studio` command examples.
guide: user
version: 0.5.2
last_updated: 2026-12-19
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/usage.md by just agent-catalogue. Edit that source, not this publication input. -->


# Making a video with Studio

## Where to start

Start with the story: what each scene says and what it shows. Then record,
add narration and music, edit the timeline, render and watch the result.
An agent follows the same order step by step in
`docs show org.appmage.Studio/workflows`.

## The Studio Document

A document is a folder, `~/Videos/Studio/<id>.amstudio/`:

| File / folder | Holds |
| --- | --- |
| `document.json` | title, kind, frame rate, output formats, locale |
| `assets.json` | every media file with its facts, license and — for generated assets — how it was made |
| `structure.json` | scenes and beats: what is said and shown, with claims and their sources |
| `timeline.json` | tracks of clips placed in time, effects, captions settings |
| `media/` | imported and generated media, named by content hash |
| `renders/` | finished videos, captions, render records; `renders/cache/` holds encoded scenes, audio mixes, draft proxies and overlays; `renders/scenes/` single-scene checks |
| `history/` | every change with who made it; used by undo |

Times are seconds. A clip is placed with `at`, trimmed with `in`/`out` (or
`duration`), and is either an `asset` (media) or a `template` (a title,
caption or other composition). Tracks stack bottom to top in order.

Place clips relative to each other (`after`, `with`, `until`) and, in
recorded takes, cut on marks (`in: {mark}`). `with: {clip, mark}` starts a
clip when that clip's take reaches a mark (a sound on a recorded moment), and
it stays there through speed ramps. Separate chapters with a `chapter` card
over a gap in the picture. To explain an idea without recording, draw it:
`diagram` and `handwriting` clips on a whiteboard, timed to the narration
([compositions](compositions.md)). Edit with patches, passing `--if-revision`
from the last read so a concurrent edit is rejected instead of overwritten; a
rejected patch changes nothing.

## A complete example

Run from a terminal, each `studio` line with `os-cfg` in front
([how to run a command](../studio.md)). In the Assistant the same commands take
the patch in `args.ops` instead of `--file`, and follow the render with
`studio status <job>` instead of `--wait`.

```bash
studio create files-tour --title "Files in 30 seconds" \
  --formats wide:1920x1080,vertical:1080x1920
studio import files-tour ~/Videos/files-take.mkv --id take --license own
studio import files-tour /usr/share/appmage/sounds/<music>.ogg --id music --license CC0
studio narrate files-tour --id vo1 --text "Files finds anything on your machine in a keystroke." \
  --voice Kore --style "Warm, confident product narrator"
cat > /tmp/timeline.json <<'JSON'
[{ "op": "replace", "path": "/presentation", "value": {
  "tracks": [
    { "id": "video", "kind": "video", "clips": [
      { "id": "take", "asset": "asset:take", "at": 0, "in": 2, "out": 14, "effects": [{ "plugin": "fade", "params": {} }] } ] },
    { "id": "titles", "kind": "composition", "clips": [
      { "id": "title", "template": "title-card", "at": 0, "duration": 2.5, "params": { "title": "Files", "kicker": "AppMageOS" } },
      { "id": "name", "template": "lower-third", "at": 3, "duration": 3, "params": { "text": "Instant search" } } ] },
    { "id": "voice", "kind": "audio", "role": "narration", "clips": [ { "id": "vo1", "asset": "asset:vo1", "at": 3 } ] },
    { "id": "music", "kind": "audio", "role": "music", "clips": [
      { "id": "bed", "asset": "asset:music", "at": 0, "loop": true, "volume": 0.5, "effects": [{ "plugin": "duck", "params": {} }] } ] }
  ],
  "captions": { "from": "narration", "template": "captions", "burnIn": true },
  "overrides": {} } }]
JSON
studio patch files-tour --file /tmp/timeline.json
studio lint files-tour
studio render files-tour --format wide --wait
studio frames files-tour --at 1,4,9
```

`caps studio` (or `os-cfg studio -h`) lists every command; `studio plugins` and
`studio plugin <id>` describe each template and effect with its
parameters and defaults.

## A short launch video from a folder of material

The quickest product video is made from material someone already gathered:
a logo, a short screen clip, a few screenshots, music and a README saying
what may be claimed. About fifteen commands, no recording, in this order.
Each line is a `studio` command ([how to run one](../studio.md)); the patch goes
in `args.ops` in the Assistant, `--file` or `--ops` in a terminal. Don't
explore plugins or other guides first; this is everything the video needs.

1. Read the README. Say only what it allows, and use the licence it gives.
2. Ask once for the video (in the Assistant:
   `agent permissions request {"reason": "Make the launch video", "resources": [{"kind": "studio.document", "id": "app-launch"}]}`),
   then make the document and bring in each file once:

   ```bash
   studio create app-launch --title "<App> launch" --formats wide:1920x1080
   studio import app-launch ~/Videos/Launch/<background>.png --id background --license own
   studio import app-launch ~/Videos/Launch/<logo>.png --id logo --license own
   studio import app-launch ~/Videos/Launch/<clip>.mp4 --id clip --license own
   studio import app-launch ~/Videos/Launch/<overview>.png --id overview --license own
   studio import app-launch ~/Videos/Launch/<detail>.png --id detail --license own
   studio import app-launch ~/Videos/Launch/<music>.mp3 --id music --license generated
   ```

3. Four narration lines, one call each (n1 to n4), short enough for their
   slots below (about 3, 10, 9 and 3 s):

   ```bash
   studio narrate app-launch --id n1 --text "Meet <App>." --style "Warm, upbeat product launch narrator"
   ```

4. One patch with the whole edit. Boxes are fractions of the frame; keep each
   box the shape of its picture. The `highlight` on the clip uses the region
   the README gives, in shares of the clip's own picture:

   ```json
   [{ "op": "replace", "path": "/presentation", "value": {
     "tracks": [
       { "id": "background", "kind": "video", "clips": [ { "id": "bg", "asset": "asset:background", "at": 0, "duration": 30 } ] },
       { "id": "picture", "kind": "video", "clips": [
         { "id": "logo", "asset": "asset:logo", "at": 0.2, "duration": 4.3,
           "transform": { "box": { "x": 0.4531, "y": 0.12, "w": 0.0938, "h": 0.1667 } },
           "keyframes": [ { "t": 0, "box": { "x": 0.4766, "y": 0.162, "w": 0.0469, "h": 0.0833 }, "opacity": 0 },
                          { "t": 0.6, "box": { "x": 0.4531, "y": 0.12, "w": 0.0938, "h": 0.1667 }, "opacity": 1, "ease": "back-out" } ] },
         { "id": "app", "asset": "asset:clip", "at": 4.5, "in": 0, "out": 12,
           "transform": { "box": { "x": 0.27, "y": 0.07, "w": 0.46, "h": 0.86 }, "radius": 0.03, "shadow": { "blur": 0.04, "opacity": 0.5, "y": 0.02 } },
           "effects": [ { "plugin": "highlight", "params": { "marks": [ { "from": 7.4, "to": 10, "region": [0.07, 0.19, 0.24, 0.24], "style": "pulse", "tag": "Monthly total" } ] } } ],
           "camera": [ { "t": 0, "zoom": 1 }, { "t": 10.2, "zoom": 1 }, { "t": 11.2, "zoom": 1.3, "x": 0.19, "y": 0.31 }, { "t": 12, "zoom": 1.3, "x": 0.19, "y": 0.31 } ] },
         { "id": "still", "asset": "asset:overview", "at": 16.5, "duration": 6,
           "transform": { "box": { "x": 0.27, "y": 0.07, "w": 0.46, "h": 0.86 }, "radius": 0.03, "shadow": { "blur": 0.04, "opacity": 0.5, "y": 0.02 } } },
         { "id": "still-2", "asset": "asset:detail", "at": 22.5, "duration": 4,
           "transform": { "box": { "x": 0.15, "y": 0.31, "w": 0.7, "h": 0.382 }, "radius": 0.03, "shadow": { "blur": 0.04, "opacity": 0.5, "y": 0.02 } } },
         { "id": "end-logo", "asset": "asset:logo", "at": 26.5, "duration": 3.5,
           "transform": { "box": { "x": 0.4531, "y": 0.16, "w": 0.0938, "h": 0.1667 } } } ] },
       { "id": "titles", "kind": "composition", "clips": [
         { "id": "title", "template": "handwriting", "at": 0.6, "duration": 3.9,
           "params": { "lines": ["<App>", "<what it does, in five words>"], "theme": "transparent", "align": "center", "ink": "#ffffff", "accent": "#e879f9", "speed": 18 } },
         { "id": "end", "template": "handwriting", "at": 26.8, "duration": 3.2,
           "params": { "lines": ["<closing line>"], "theme": "transparent", "align": "center", "size": "medium", "ink": "#ffffff", "accent": "#e879f9", "hand": "none" } } ] },
       { "id": "voice", "kind": "audio", "role": "narration", "clips": [
         { "id": "n1", "asset": "asset:n1", "at": 0.8 }, { "id": "n2", "asset": "asset:n2", "at": 5.0 },
         { "id": "n3", "asset": "asset:n3", "at": 16.9 }, { "id": "n4", "asset": "asset:n4", "at": 26.6 } ] }
     ],
     "captions": { "from": "narration", "template": "captions", "burnIn": true }, "overrides": {} } }]
   ```

   ```bash
   studio patch app-launch          # with the array above as ops
   ```

5. Captions, then the three sound passes, then the check:

   ```bash
   studio captions app-launch --style bold
   studio sound voice app-launch --apply
   studio sound music app-launch --asset music --apply
   studio sound sfx app-launch --apply
   studio lint app-launch           # until ok: true
   ```

6. Show it in Studio's preview, playing: open the Studio app and run its app
   command `studio.preview.open {"project": "app-launch", "play": true}`
   (Assistant: `do app:org.appmage.Studio:studio.preview.open`). Its result
   says `playing: true`. Then run `studio.preview.check {}`: the QA gate's
   plan checks, shown beside the preview; `studio.preview.state` gives
   `qa.pass` when they finish (a few seconds) and `playing`. Fix what fails
   with a patch. To give a file instead: `studio render app-launch --play`.

Notes for this recipe:

- **Highlight** the result while the camera is still (zoom 1), and push in
  only after it.
- **Handwriting** is laid out on the whole frame, centred (a `transform` box
  does not move it): use it where nothing else is on screen, as the title and
  the closing line here.
- **Camera:** at most 1.35x on a screen clip (the QA gate fails above 1.4x).
- **Timing:** a line longer than its slot runs into the next one; shorten
  the line, or move the clips after it.

## Craft: making it read well

Story, pacing, takes, privacy, voice and the review loop: see
[Making a great video](craft.md).

## Position, motion and camera

Any video or image clip can be placed, shaped and animated. Positions are
fractions of the output frame (`x`, `y` top-left, `w`, `h` size), so the same
values work in every format; per-format overrides can replace them.

```json
{ "id": "cam", "asset": "asset:webcam", "at": 2, "duration": 8,
  "transform": { "box": { "x": 0.74, "y": 0.66, "w": 0.2, "h": 0.3556 }, "radius": 0.5,
                 "shadow": { "blur": 0.03, "opacity": 0.5, "y": 0.015 } },
  "keyframes": [
    { "t": 0,   "box": { "x": 1.05, "y": 0.66, "w": 0.2, "h": 0.3556 }, "opacity": 0 },
    { "t": 0.6, "box": { "x": 0.74, "y": 0.66, "w": 0.2, "h": 0.3556 }, "opacity": 1, "ease": "back-out" }
  ] }
```

| Field | Meaning |
| --- | --- |
| `transform.box` | where the clip sits (default: the whole frame); `fit` applies inside it |
| `transform.radius` | corner radius as a fraction of the box's shorter side; `0.5` makes a circle or pill |
| `transform.opacity` | 0–1 |
| `transform.shadow` | soft drop shadow: `blur` and `y` as fractions of frame height, `opacity` |
| `keyframes` | `[{t, box?, opacity?, ease}]`, `t` in seconds from the clip start |
| `camera` | `[{t, zoom, x, y, ease}]`: a virtual camera inside the clip, zooming toward (`x`, `y`) |

Eases: `linear`, `in`, `out`, `in-out` (default), `back-out` (slight
overshoot), `hold` (jump). A key's ease shapes the movement that arrives at
it. Keep `w`/`h` proportional across keyframes (`lint` reports a box that
changes shape), and keyframes inside the clip's duration.

Typical uses: a webcam bubble (`radius: 0.5`), a recording shrinking into a
picture-in-picture window, cards sliding in, and `camera` zooms that follow
the action in a screen recording, e.g.
`[{ "t": 2, "zoom": 1 }, { "t": 2.6, "zoom": 2.2, "x": 0.3, "y": 0.4 }, { "t": 6, "zoom": 2.2, "x": 0.3, "y": 0.4 }, { "t": 6.6, "zoom": 1 }]`.

## Director highlights

A director highlight points the viewer at the input (what the person said or
typed) and the output (the result) of a moment. It is drawn over the picture
like a film director's mark, not like part of the app: the rest of the frame
dims (about 40 %), a rounded, slightly hand-drawn mark draws itself on and
fades, and an optional short tag ("You asked", "Result") names the moment.

Put the `highlight` effect on the video clip, like `redact`. Each mark has a
`region` in shares of the recording (`[x, y, w, h]`, the same numbers as
camera regions) and a time range in clip seconds. The mark follows the clip's
box, fit and camera keys, so it stays on its target through zooms and pans. On a
recorded take the region comes from the take's own clicks and element
rectangles (its `source`), so it stays right on a retake; on imported footage
(a clip or still that is no take) the region you measured is used as given.

```json
{ "plugin": "highlight", "params": {
  "accent": "#22d3ee",
  "marks": [
    { "from": 1.2, "region": [0.383, 0.083, 0.234, 0.289], "style": "soundwave", "tag": "You asked" },
    { "from": 6.0, "to": 8.4, "region": [0.349, 0.102, 0.286, 0.231], "style": "pulse", "tag": "Result" },
    { "from": 9.5, "region": [0.081, 0.454, 0.34, 0.307], "style": "frame", "tag": "Needs your OK" }
  ] } }
```

Pick the style for the moment:

| Style | Role | Use it for |
| --- | --- | --- |
| `ripple` | input | voice: rings ripple out from what was said (the voice panel, the mic) |
| `soundwave` | input | voice: a soundwave draws itself under what was said |
| `underline` | input | typed text: a highlighter band sweeps behind the typed words as they appear; a thin ring hugging the element on a clicked button, or when the words are not measured |
| `pulse` | result | a changed setting or a small result: an outline, then a pulse ring |
| `wipe` | result | a whole-desktop or large change: an outline and a sweeping light wipe |
| `lift` | result | a document, card or app result: the region lifts with a glow |
| `frame` | approval | an approval card or a warning: a firm amber frame with corner brackets |

- **Colours** follow the role: coral input, cyan result, amber approval. Pass
  the chapter's accent as `chapterAccent`: input, result and approval marks are
  then always coloured unlike it and unlike each other. A role whose colour
  would read as the accent or as another role takes the next brand colour that
  does not (settled in the order approval, result, input). An approval is
  always warm: it falls back only to amber, orange or coral, never to green or
  another success colour, and a non-warm wish for it is replaced. `palette` and `accent` (results) are wishes that go through the same
  rule, and so does a mark's own `accent`. A `highlights` track region can set
  `palette` or `chapterAccent` for a stretch, and the QA gate fails a mark
  whose colour clashes.
- **Spotlight**: `dim` (0-0.8, default 0.4) on the effect or a mark; `0` turns
  it off. `padding` and `radius` (1080p pixels) shape the mark around the region.
- **Typed words** (`underline`): the band sits behind the words themselves,
  one per line, and grows with the typing; it never leaves the field. Where the
  words are is measured, never typed: a mark's `words` holds each line over
  time (shares of the recording, with the take it came from). Studio
  measures them on the take's own frames (only what changed since the first
  key, so a placeholder is never marked; text typed with no `type` mark counts
  only what changed since the mark began, never what was already there); a
  take recorded with the shot runner also logs the typed lines
  itself (a `typed <selector>` note). A clicked button gets no band (it would
  muddy the button's own colours): it, and any mark whose words could not be
  read cleanly, gets a thin ring hugging the element instead.
- **Tag**: up to 40 characters, drawn at 30 px at 1080p. It sits above the
  region, below when there is no room (`tagSide` forces `above` or `below`),
  inside the frame and clear of the recorded desktop's panel.
- **Rules** (lint and render report them): one mark at a time on a clip; a
  mark lasts 0.8-8 s (2.6 s when `to` is left out) and is cut at the clip's
  end; the stroke draws on over 0.7 s and everything fades over the last
  0.45 s. A staged clip (device or backdrop) or one with `ken-burns` or
  `crop-zoom` cannot be followed: frame it with camera keys instead.

Each mark renders as an overlay page (template `highlight-mark`) just above its
clip and below graphics and captions. The template can also be placed on its
own on a composition track, with `region` in shares of the frame.

## Backdrop, device frame and 3D tilt

A `stage` on a video or image clip turns a raw screen recording into a product
shot: the recording becomes a window with rounded corners and a soft shadow,
on a backdrop, optionally in a laptop, phone or TV frame, optionally tilted in 3D
and moving slowly. The stage draws the whole frame (backdrop included), so a
staged clip needs no background track; overlays above it (captions, callouts)
still show.

```sh
studio stage launch --clip files --device laptop --motion hero            # propose
studio stage launch --clip files --device laptop --motion hero --apply    # write clip.stage
studio stage launch --clip chat --device phone --notch --palette aurora --apply
studio stage launch --clip files --remove
```

| Field | Meaning |
| --- | --- |
| `backdrop.kind` | `mesh` (soft glows that orbit slowly, default), `gradient`, `blur` (the recording itself, blurred and darkened), `image` (an image asset, optionally blurred, slow push), `solid` |
| `backdrop.palette` / `colors` | `midnight` (default), `aurora`, `sunset`, `ember`, `graphite`, `daylight`, or your own colours: base first, then glows or gradient stops |
| `backdrop.drift`, `vignette`, `angle`, `blur`, `image` | movement on/off, corner darkening, gradient direction, image blur, `asset:<id>` |
| `padding` | space around the window, fraction of the frame's short side (default 0.08) |
| `device` | `none`, `laptop`, `phone` or `tv` (`deviceColor: silver`, `notch: true` for a phone's camera island) |
| `radius`, `shadow` | screen corner radius (fraction of the short side) and shadow strength 0-1 |
| `tilt` | resting tilt in degrees: `x` leans the top away, `y` turns the right side away, `z` rotates in the picture |
| `motion` | `drift` (slow turn), `tilt-in` (arrives tilted, settles flat in 1.6 s), `hero` (angled, slow turn), `float`, `push-in` |
| `keys` | explicit `[{t, tiltX, tiltY, rotate, scale, x, y, ease}]` (replace `motion`) |
| `perspective` | camera distance in window widths (default 2.6; smaller is stronger) |

The window keeps the recording's shape and is as large as the padding allows.
The clip's `camera` keys still zoom inside the screen; `transform` and box
`keyframes` cannot be combined with a stage (the stage places the clip). A
phone frame suits a phone-sized window recording (a mobile app); a laptop suits a
full desktop or a large window; a TV (thin bezel on a stand) suits a
full-screen recording shown at living-room size. Keep tilts gentle (under 25 degrees) so text
stays readable, and use `tilt-in` or `hero` for openers, `drift` under
narration. A synthetic cursor (`studio cursor`) is drawn in frame
coordinates and does not follow a tilted stage yet: use it on flat stages.

## Spark, rendered offline

The `spark` template draws Spark, the AppMageOS mascot, frame by frame with a
transparent background, exactly at each frame's time: no desktop take, no
dropped frames, any framing. It uses the desktop's own model, gestures, voice
analysis and colour themes. Put it on a composition track over a backdrop, a
staged recording or a title:

```json
{ "id": "spark-hello", "template": "spark", "at": 0, "duration": 6,
  "params": { "shot": "medium", "x": 0.72,
    "gestures": [ { "t": 0.4, "name": "appear" }, { "t": 2.6, "name": "wave" } ],
    "emotions": [ { "t": 2.4, "name": "happy" } ],
    "voice": "line-hello", "voiceAt": 2.5,
    "camera": [ { "t": 0, "shot": "full" }, { "t": 3, "shot": "medium", "orbit": -12 } ] } }
```

| Param | Meaning |
| --- | --- |
| `gestures` | `[{t, name, duration?}]` from the avatar catalogue (`studio plugin spark` lists them: wave, nod, cheer, think, appear, disappear, dance, ...); each eases in and out of the idle |
| `emotions` | `[{t, name, weight}]`, held from that time and cross-faded (`neutral` clears) |
| `voice`, `voiceAt` | the asset id of the line Spark says and when it starts in the clip: the lips follow the audio, the arms move while it speaks (`talk: false` stops that). Put the same audio on a narration track at the same time |
| `shot`, `x`, `orbit`, `height` | framing (`close-up`, `medium`, `full`, `wide`), where Spark stands across the frame, camera angle around and above it |
| `camera` | keys `[{t, shot?, x?, orbit?, height?, dolly?, ease}]` for dolly-ins, orbits and reframes |
| `model`, `theme`, `idle`, `shadow`, `quality` | `spark` or `halo`, avatar colour theme, resting animation, contact shadow, supersampling (1 for drafts) |

Rendering is deterministic: the same parameters give the same frames, and the
shot is cached until the parameters, the model or the animation code change.

## Narration voices

`narrate` picks its text-to-speech provider in this order: `--provider`
(e.g. `gemini`) and `--model` on the command, then the `studio` settings
section (`narration: { provider, model, voice, style }`, written by
`just provision-accounts`), then the TTS route in AI settings. Narration
doesn't need to be realtime, so it can use a different provider from the
assistant's voice; the dev profile uses Gemini 3.8 Flash TTS with the Charon
voice. `--voice` picks one of that provider's voices; `--style` gives a
delivery direction in plain words ("Excited, fast-paced launch announcer")
for providers that support it, such as Gemini. The provider, model, voice
and style are recorded on the asset (`studio why`), so changing them
marks the narration for regeneration.

## Vertical and square cuts

One document renders every format it declares. When media has a different
shape from the format, each clip's `fit` decides what happens:

| `fit` | Result |
| --- | --- |
| `contain` (default) | the whole frame, letterboxed with black |
| `cover` | fills the frame, cropped around `focus` (`{x, y}` from 0 to 1) |
| `blur` | the whole frame over a blurred, darkened fill of itself — the usual look for vertical cuts of screen recordings |

Set it once per format in `presentation.overrides`, and per clip where one
needs something different:

```json
{ "vertical": { "fit": "blur", "clips": { "still": { "fit": "cover", "focus": { "x": 0.25, "y": 0.5 } } } } }
```

Titles and captions are laid out for each format automatically. Clips with
the `ken-burns` effect always fill the frame (the effect does its own
scaling).

## Captions and languages

With `captions.from = "narration"`, each narration clip's text (or its beat's
narration) becomes caption cues, split at sentence ends and about 42
characters. When the narration asset carries word timings, captions highlight
word by word. Text you write is rendered as written, so write it in the
document's `style.locale`; right-to-left locales mirror lower thirds and
captions automatically.

`captions.from = "takes"` captions what was said during recording instead:
each `say` mark in a take (a line spoken to the OS), each `spark` mark
(Spark's own lines, from an `avatar: speak` step) and each `reply` mark (the
Assistant's spoken answer) becomes
a cue at the time the line was heard in the take's audio. `"all"` captions
both. See [recording](recording.md).

## Silent action

The `silentaction` check warns about stretches of the cut, longer than 4 s
by default, where something happens on screen and nothing explains it. "Something
happens" means the take records an action there (a beat, a click or typing, a
zoom hint, a speed ramp), the camera moves, or the picture changes (measured
on the render or the takes' proxies). "Nothing explains it" means no speech is
heard (narration, the person's lines, Spark, the Assistant's replies, or speech
in the take's sound) and no lower third or card is on screen. Each finding
gives the clip and the time. Set the length, and accept stretches that are
silent on purpose, in the document:

```json
"presentation": { "qa": { "silentAction": { "minSeconds": 6, "intentionallySilent": [
  { "clip": "music-demo", "reason": "the song plays on its own" },
  { "from": 82.5, "to": 90, "reason": "the build speaks for itself" } ] } } }
```

An accepted stretch is listed as information with its reason. A `clip` entry
covers the whole clip, or `from`/`to` seconds inside it.

## Generated music and sound effects

Studio can generate a music bed, a song or a sound effect through the central
AI service (music and songs from Google Lyria, sound effects from ElevenLabs
by default) and add it as an asset that records its
prompt and model:

```sh
studio music launch --id bed --duration 45 \
  --prompt "Cinematic tech launch bed, pulsing synth arpeggio, warm pads, 120 BPM"
studio music launch --id song --lyrics-file lyrics.txt --prompt "Upbeat indie pop"
studio sfx launch --id whoosh --duration 0.8 --prompt "soft airy UI whoosh"
```

Music is instrumental unless you pass `--vocals` or lyrics. `--structure`
plans sections (`"[0:00-0:08] intro, [0:08-0:40] build, [0:40-0:45] outro"`).
Lyria sets length from the prompt only, so the result can be longer or
shorter than asked; the command then prints a warning, and you trim the clip
(`in`, `duration`, a fade) or loop it. Sound effects that come back much longer than asked (Lyria's 30 s clips) are
trimmed to the sound (`--duration` caps it; `--no-trim` keeps
the whole clip). Each request is paid (the providers bill per song or by clip length),
so reuse assets instead of regenerating them. Generation runs as a job, so
`studio jobs` and `studio cancel <job>` work on it too.

## Brand kit, captions, transitions and speed ramps

The presentation layer of a product video, each a small command an agent
(or a person) can run and check.

### Brand kit

`studio brand` lists the kits, the brand templates and the caption
styles. The **AppMageOS kit** is the default: its colours and fonts come from
the OS theme (violet `#8b5cf6`, indigo `#818cf8`, the near-black `#08090c`
background, Outfit for titles and Inter for text) and the lilac-to-cyan
gradient and logo from the AppMageOS logo. Every brand template draws with
the document's kit:

| Template | Use |
| --- | --- |
| `brand-title` | the full logo (or `logo: "mark"` for the mark alone, `"none"`), kicker, gradient title rising word by word, subtitle |
| `brand-chapter` | the full logo small in the corner, chapter number, a rule that draws itself, title and one line; place over a gap between chapters |
| `brand-lower-third` | a panel that wipes open in the lower corner to name an app, a person or a step |
| `brand-cards` | a heading and up to 6 cards flying in, each with its own drawn line icon (`lock`, `shield`, `rollback`, `approve`, `android`, `windows`, …), a short title and one line |
| `brand-end-card` | the full logo, headline, call to action, address pill and fine print; holds to the end |
| `speed-badge` | a fast-forward badge (`6×`) while a speed ramp plays, in the top end corner below the recorded desktop's panel |

To change single tokens for one document, set `document.style.brand`, for
example `{ "colors": { "accent": "#ff5500" }, "logo": "asset:mylogo", "tagline": "…" }`.
A colour that is not a CSS colour, or a logo that is not an image asset of
the document, is reported by `lint`.

Over a screen recording, badges, lower thirds and captions keep clear of the
recorded desktop's panel (its clock, meters and dock): the compiler measures
how far the panel reaches into the frame through the clip's framing and camera
and gives it to the page as `studio.frame.safe`. The panel is on the edge
the shot runner saw (top otherwise) at the AppMageOS default size; a staged
clip's corners are backdrop and need no inset.

### Caption styles

```sh
studio captions launch --style karaoke --preview   # the cues, changes nothing
studio captions launch --style karaoke             # use it
```

| Style | Look |
| --- | --- |
| `clean` | two balanced lines of white text on a soft dark band, sentence by sentence |
| `karaoke` | each word lights up on a brand-gradient pill while it is spoken, over a dark band that keeps the line readable and hides the UI text behind it |
| `bold` | one to three big words at a time, popping in as spoken and kept centred as the line builds; for vertical social cuts |
| `minimal` | one quiet line with a soft shadow, no band |

A style re-cuts the narration's word-timed cues for each format: shorter
cues in a vertical frame, breaks at sentence ends, long pauses and commas
(a cue that would overflow breaks at its last comma, not mid-clause), no
sentence ending with one word on its own (the two cues are split evenly instead), each cue on screen a moment before its first
word and for at least its minimum time, and short gaps closed so captions do
not flicker. Text without word timings is spread by word length. Captions
stay inside the safe area: the bottom 8% of a wide frame and the bottom 21%
of a vertical one (where phone apps draw their controls) are left clear. The
report lists cues read faster than 20 characters a second: shorten the
narration or the on-screen wording (`--caption`). The SRT file keeps the
plain sentence cues.

### Transitions

```sh
studio transition launch --clip search --type push --direction left --duration 0.5
studio transition launch --clip search --type match-cut --from 0.31,0.22 --to 0.5,0.4
studio transition launch --clip search --type none                # back to a cut
```

A transition goes on the incoming clip (`transitionIn`) and joins it with the
clip before it on the same track: `crossfade`, `push`, `slide`, `zoom-through`
or `match-cut` (zoom in on a point, cut, open on the matching point; the eye
stays where it was). Clips that meet at a cut transition around it, using the
media just past the outgoing clip's out point and just before the incoming
clip's in point, so nothing moves on the timeline; if there is not enough
media the transition is shortened and the command says so. Neither clip is
re-encoded: the transition adds two short layers over its span, so with
scenes marked only that span's part is encoded again. Transitions join
full-frame clips; camera moves carry across.

### Speed ramps

```sh
studio ramp launch --asset take2 --ranges 12.5-31:6 --audio duck --clip search --badge
```

`--ranges` lists stretches of the take in seconds (or between two marks,
`typed-start-typed-end:6`) and their top speed. Each ramp eases into and out
of its speed (`--ease`, default 0.6 s), so the picture never jolts. Audio
over a ramp is muted (default), ducked or kept, time-stretched without a
pitch change. The ramped copy is a new asset that records how it was made;
the take's marks move with the picture and each ramp adds `ramp-N-start` and
`ramp-N-end` marks, so the timeline shows where time was compressed and cuts
on marks still land. `--badge` puts a `speed-badge` over each ramp. Making
the copy re-encodes the take once. With `--clip`, the clip's sound twins
switch to the ramped copy too: clips of the same take placed `with` it (at its
start or at one of its marks) and cut at its in/out or on marks, such as a
voice-track copy of the take's sound or a piece of it, so they stay in sync.

## Track regions

Stretches that differ are track regions, one model for every track:
`studio region add <id> <region> --kind music|narration|sfx|captions|highlights|spark|cursor|overlays|video
--from <seconds|scene:<id>|clip:<id>[@start|@end][+s]> --to … (--off | --set key=value …)`.
For example, `--kind music --from scene:s05 --to scene:s05 --set level=-18`
quiets the bed for a scene, and `--kind captions … --set plate=soft` puts a
haze behind captions over a bright take. `region list` shows what each kind
can set and where every region lands in each format. `region migrate`
rewrites older per-scene music settings. `captions-set --from none` (or
`--burn-in no`) is the document-wide caption switch. A render with captions also
writes `.srt` and `.vtt` files: the spoken lines, and captions typed by hand.

## Rendering fast: scenes, drafts and the cache

A render is cut into **scenes**, and each scene is encoded once and kept in
the document's cache. The next render reuses every scene whose content is
unchanged, even one that moved because an earlier scene got longer, and
re-encodes only what you edited. The render result says how many were made
and how many reused (`scenesRendered`, `scenesReused`, and per scene in
`scenes`).

Mark scenes on the timeline in `presentation.scenes`. Each starts at a time
or at a clip's start:

```json
"scenes": [
  { "id": "intro", "at": 0, "shared": true },
  { "id": "search", "start": { "clip": "take2" } },
  { "id": "outro", "start": { "clip": "end-card" }, "shared": true }
]
```

- A **cut** between scenes costs nothing. Where something on screen crosses
  the boundary (a fade, an overlap, a chapter card), only about a second on
  each side is encoded as its own small part, so an edit on one side leaves
  the other scene untouched.
- `shared: true` keeps that scene's parts in a per-user cache that every
  document reads, for scenes you reuse across videos: intros, logo reveals,
  chapter cards and outros.
- Without scenes, the timeline is cut into 10-second windows, which are cached
  the same way.
- The audio is always one mix over the whole video, so loudness and ducking
  stay even.
- `music` sets the music bed under one scene: `"mute"` (a scene that carries
  its own music, such as a finished video playing), `"duck"` (down 12 dB) or
  `{"db": -20, "fade": 1}`. The bed eases down over `fade` seconds (0.6 by
  default) before the scene and back up after it, until the next scene starts.
- A scene's parts are reused wherever it sits: render a chapter alone or
  lengthen an earlier scene, and an unchanged scene is not encoded again. Its
  clips are placed on whole frames counted from the scene's start (a move of
  under half a frame).

After joining, every render is checked: the number of frames, a decode across
each join, and the audio starting with the picture. A render that fails the
check is refused, not saved.

To watch the timeline without rendering it, use the
[live preview](preview.md): it plays at once and follows your edits.

A **draft** is a fast render for checking timing. It renders at 540 on the
short side from low-resolution copies of your takes (made once and cached),
with a DRAFT label in the corner, the same timeline and the final audio:

```bash
studio render files-tour --draft --wait
studio render files-tour --scene search --wait   # one scene alone, with its transitions
studio cache stats files-tour
studio cache clear files-tour --kinds scenes     # make them again on the next render
```

A single-scene render is saved under `renders/scenes/` and never counts as
the document's latest render. The final render always reads the
full-quality sources. In the Studio app, **Preview** starts a draft render.
The caches are bounded: the least recently used parts are removed first
(12 GiB per document, 4 GiB shared).

### How fast a render is, and what it uses

The final render uses the machine fully, and its output does not depend on
how fast the machine is:

- **Hardware video encoding** when the machine has it. At the start, each
  possible encoder (VAAPI on every GPU, NVENC, Quick Sync, AMF) gets a real
  test encode, and the first one that works is used. Otherwise libx264 is
  used. On AMD/Intel (VAAPI) the encoder runs at a quality measured to match
  libx264 crf 18: VMAF 97.1 vs 96.9, SSIM 0.995 for both. Its files are
  about twice the size. `--exporter '{"encoder":"cpu"}'` always uses
  libx264, and the render result names the encoder (`encoder`).
- **Overlays draw only what changes.** A frame where nothing on the page
  moves is held, not drawn again, and held frames are spot-checked pixel by
  pixel. Only the drawn area is kept. Several WebKit workers draw at once,
  as many as memory allows.
- **Parts encode at once**, as many as the machine's memory and cores allow.
  Parts without overlays start while the overlays are still being drawn,
  and the sound is mixed at the same time.
- **Motion blur only where the camera moves.** Frames where the camera holds
  skip the shutter, which gives the same picture bit for bit.

The result's `timings` has the time of every phase (`phases`), every part
(`parts`, with its speed) and every overlay (`overlays`: frames drawn, held,
checked). Progress includes the time left (`etaSeconds`).

### Render settings

By default the render gives the best output. Each of these can be turned
off, for one render or for the whole document:

| Setting | Default | Other values |
| --- | --- | --- |
| `motionBlur` | `true`: clips with the `motion-blur` effect blur while the camera moves | `false`: every frame sharp |
| `ducking` | `"envelope"`: music with the `duck` processor goes down 14 dB in a smooth curve over each speech line | `"sidechain"`: a compressor that follows the voice |
| `master` | `"two-pass"`: measured loudness, then a true-peak limiter | `"loudnorm"` (one pass), `"off"` (no loudness step) |

The envelope is the default because it was measured to be better. Narration
was placed over a real music bed and the music level checked every 50 ms.
The sidechain went down about as far (14 dB). But it came back up 5.8 dB in
every gap between words, so the music pumped. The envelope stays level.
Speech stays at least as clear over the music: 13.9 dB median instead of
13.4 dB. In the worst tenth of the speech, it is -0.5 dB instead of -2.2 dB.

```bash
studio render launch --no-motion-blur --ducking sidechain --master off
studio render launch --exporter '{"motionBlur":false}'   # the same, as exporter JSON
studio patch launch --ops '[{"op":"add","path":"/presentation/render","value":{"motionBlur":false}}]'
```

The settings a render was made with are in its result (`settings`). The
render's own settings beat the document's. The preview and `sound check`
use the same settings, so the preview finds the render's exact mix.

To measure a machine, run the benchmark: a fixed, generated 30 s 1080p
slice rendered from scratch. No document is touched, so two machines or two
runs compare directly:

```bash
studio benchmark                   # prints speed, phases, parts, encoder
studio benchmark --encoder cpu     # the same with libx264
studio benchmark --no-overlays --json
```

### Does the render look like the preview?

`studio parity <document>` checks a finished render against the
[live preview](preview.md):

- **Picture:** it seeks the preview player to frames across every scene in
  WebKit on a private display, then compares each one with the render's
  frame (SSIM, at the preview's picture size).
- **Sound:** it compares the render's audio with the preview's mix: the
  offset and the loudness.

The result is one of:

- **pass**, with nothing that differs.
- **fail**, naming each differing frame by time, scene and score, with a
  side-by-side PNG under `renders/parity/<render>/`.
- **inconclusive**, when this machine's WebKit draws no video (a VM). The
  takes then cannot be compared, so run the check on real hardware.

Some effects are drawn only by the render, or are only approximated by the
preview. A frame that differs while one of them is on screen is listed as
an **expected difference** (`expected`), not a failure. For example:

- motion blur, but only on frames where the camera moves; a still frame of
  a blurred clip must still match;
- a transition, during the transition only;
- a stage or a Ken Burns zoom, over the whole clip.

An effect the preview only approximates, such as a stage or a Ken Burns
zoom, still has to come close: its frames must score at least 0.9 (SSIM).
A frame below that fails, because something else differs there.

`expectedDifferences` in the report lists every such effect in the video,
with its clip and its time span.

The report is kept as `renders/parity/<render>.json`.

## A finished render

`studio render <id>` returns a job; `studio status <job>` follows it until
`done` (or `--wait` in a terminal). On `failed`, read `error.message` (a
`STUDIO_RENDER_JOIN_CHECK` failure lists what the post-join check measured).
The result's `measured` field holds the file's own probed length, size and
audio, and `warnings` starting with `video:` flag a file that differs from
the timeline: fix those before saying the video is ready. When the person
asked to see it, start the render with `--play`: Media opens the finished
file once it is written, so nothing has to watch the job. A render's path is
only ever the file that is there: never open a path from an earlier job or
one reported `missing`.

## Review a render

`studio review <id>` measures the render (black, frozen, silent, labels
outliving their scene, narration overrunning or overlapping, a camera cutting
off the window shown, and pacing: moves before a shot settles or faster than
the eye, zoom past 1.8x that turns soft, shots under 2.5 s, text too short to
read) and writes a contact sheet. A transition's own short tail and head, the
synthetic cursor over a label, and an auto-zoom close-up (reported as `info`)
are not faults. A still stretch on a take clip is looked at again in the
window's region at a finer scale before it is reported, so slow typing is not
"frozen" (`notes` says so); a hung app or a blinking caret alone still is.
Fix every `WARN` and look at the sheet: a finished render is not a reviewed
video. `studio frames <id> --at 2,30,59.9` grabs stills; a time past the last
picture is clamped to the last real frame (the result gives `at`, and
`asked` when it differs). A long render is measured once, in the
background: `StudioRpc.review` answers `pending: true` until it is done (the
CLI asks again by itself), and later reviews reuse the measurement.
`studio sound check <id>` listens by measurement (see
[sound design](#sound-design)) and `studio qa <id>` runs the whole QA gate
over the render. Then change only what is wrong.

**Which rules.** A project is judged by a set of rules, `presentation.qa.rules`:

| Set | Stops a final render | Else |
| --- | --- | --- |
| `everyday` (default) | a missing or unreadable file, an empty timeline, text outside the picture, badly clipped sound | likely mistakes are warnings (music that stops part-way, speech heard twice, a voice cut off or silent, private text on screen); matters of taste are notes |
| `film` | every failing check | as each check gives it |

Choose `film` for a produced film with narration, takes and a music bed:

```sh
studio patch <id> --ops '[{"op":"add","path":"/presentation/qa","value":{"rules":"film"}}]'
```

The job of a render carries what it was told (`qa.warnings`, `qa.notes`; a
refusal has `error.details.findings`), the same as the person sees.

## Sound design

Four commands give a video polished, professional sound. Each one measures or proposes
first; `--apply` changes the document (a patch in the history, undoable).

```sh
studio sound library                         # what may be used, with licences
studio sound voice launch --apply            # narration: match, clean, report clipping
studio sound music launch --sound calm-pad --apply
studio sound sfx launch --apply              # clicks, whooshes, pops
# render, then:
studio sound check launch                    # loudness, peaks, clicks, ducking, plot
```

**Voice.** `sound voice` measures every clip on a `narration` or `dialogue`
track (EBU R128 loudness, true peak, runs of clipped samples) and gives it the
`voice` processor: a gain to -18 LUFS (`--target`), held back so no line peaks
over -1 dBTP, an 80 Hz high-pass, a little presence at 3 kHz, a de-esser and
gentle 2.5:1 compression. A line whose recording already clipped is reported
(`SOURCE CLIPPED`): regenerate or re-record it; no filter repairs it.

**Voices at one level.** Every render (and the live preview) also levels each
voice before the mix, with no command to run: narration lines, and the person
and the Assistant heard in a take's sound (a take clip on a `narration` or
`dialogue` track, or a take's video clip with its sound on, levelled per voice
part where the clip has `speech` spans; spans under 1 s apart are one part).
Each part's integrated loudness is measured on its own source once (cached by
content in `renders/cache/dialogue-loudness.json`) and one static gain brings
it to -18 LUFS: no compressor, so it stays transparent. A gain is at most
+12 dB and is held back so the part's true peak stays under -1 dBTP. It is
applied after the clip's own effects (so a `voice` processor's gain is not
doubled) and before track regions, so a region's deliberate level still
holds. The `mp4` exporter's `dialogueLufs` sets the level (`null` turns it
off) and `dialogueMaxGainDb` the cap. The QA gate's audio check then hears
every voice part of 1.5 s or more in the mix and fails any more than 2 LU
from the voices' median.

**Music bed.** `sound music` puts a bed on the `music` track (clip
`music-bed`, or `--clip`): a sound from the library, or `--asset` for music
already in the document whose licence is clean. It is looped, levelled to -24
LUFS (`--level`) and given the `bed` processor:

- **ducking:** down 12 dB (`--duck`) under every narration line, starting
  0.35 s before the first word (`--attack`), back over 0.9 s after the last
  (`--release`), and staying down through gaps shorter than 1.2 s (`--hold`),
  so it does not pump between sentences. The envelope comes from where the
  lines are on the timeline, with raised-cosine ramps, so its depth is exact;
- **sections:** a 4 dB swell over each chapter card (a clip on a `chapters`
  track or from a chapter template; else each timeline scene start), or
  `--sections breath` (a dip before the card, then the swell), or `none`;
- **fades:** 1.5 s in, 3 s out (`--fade-in`, `--fade-out`). `--until <clip>`
  ends a bed with a chapter's last clip, so each chapter can have its own bed
  that fades out at the chapter's end.
- **where in the music:** `--in <seconds>` starts the bed that far into the
  music (a looped bed wraps back to the file's start). With `--until` on the
  first bed and `--with` on a second one (`--clip`), a chosen part of a score,
  such as its build, peak and ending, plays under the last scenes.

The `duck` processor still works; `bed` replaces it for music. By default
`duck` lowers the music in a smooth 14 dB curve over the speech lines. With
the render setting `ducking: "sidechain"` it uses a compressor that follows
the voice (see [render settings](#render-settings)).

**Sound effects.** `sound sfx` places a click on every button press in a take's
event log (or each click/type cursor mark of a shot-list take), a whoosh
peaking on every transition's cut and a pop on every chapter card and graphic
(not on captions, cursors or badges), at levels that sit under the voice
(`--click-volume`, `--whoosh-volume`, `--pop-volume`). Each effect is placed
`with` its clip, so it follows when the edit moves; the whole `sfx-auto` track
is replaced on every run. `--no-clicks`, `--no-transitions`, `--no-cards` and
`--clips` choose what gets sound.

**Master.** A render mixes everything as 32-bit float (nothing can clip),
measures it, applies one gain to -14 LUFS integrated and limits at -1.5 dBFS
with 4x oversampling, so the finished AAC stays at or under -1 dBTP; when the
limiter took the loudness off target, one more pass corrects it. This is
steadier than single-pass `loudnorm`, which rides the level up and down; the
`mp4` exporter's `master: "loudnorm"` keeps the old behaviour. The mix is
still made once for the whole timeline and cached.

Every render measures the finished file and records `loudness`
(`integrated` LUFS, `range` LU, `truePeak` dBTP) in its result. If the
measured loudness misses the target by more than 2 LU, or the video is
silent, the render's `warnings` say so. Audio that is only short sound
effects can't reach the target without clipping; add narration or music,
or accept the warning.

**Check.** `sound check` measures a finished render the way a listener would
hear it: loudness and true peak against the targets, clipped samples, clicks
(10 ms frames whose second difference spikes: crest over 9 on audible sound,
a step over -46 dBFS), and the ducking depth: the music stem is rendered alone
twice, with and without ducking, and compared window by window under speech.
It writes `renders/<render>.sound.png`: the mix's waveform above, the bed's
below, where the dips under each line are visible. `ok: false` (exit 3) lists
what to fix.

### The sound library and licences

Studio uses only sounds whose licence allows a published video without
asking. The built-in sounds (`click-soft`, `click-tap`, `pop-soft`,
`whoosh-soft`, `phone-ring`, and the beds `calm-pad` and `soft-pulse`) are
synthesised on the machine by ffmpeg from recipes in
`src/server/library/sounds/manifest.json` (no samples, no downloads) and are
CC0-1.0. Beds are 32 s seamless loops; `phone-ring` is a 3 s double ring (two
0.4 s bursts of 400 + 450 Hz with a 20 Hz warble) that loops for as long as
its clip.

Any clip can use a library sound, built-in or your own, by naming it:
`"asset": "library:<id>"`. Studio imports the sound into the document as
`sfx-<id>` (or `music-<id>`) with its licence and provenance when the patch
lands, and again before a preview, a render or the checks if the recipe
changed. Give `loop: true` and a `duration` (or an `until`) to repeat a short
sound for that long. `with` and `until` can both name a mark of a take, so a
phone rings from the moment the call is placed until it connects, and still
does after a speed ramp:

```json
{ "id": "ring", "asset": "library:phone-ring", "loop": true, "volume": 0.4,
  "with": { "clip": "call-take", "mark": "calling", "offset": 0.3 },
  "until": { "clip": "call-take", "mark": "connected", "offset": -0.1 } }
```

An unknown id is reported by the patch (`libraryProblems`) and by the compiler.

Your own tracks go in `~/Videos/Studio/sound-library/` with a
`manifest.json`:

```json
{ "sounds": [
  { "id": "launch-theme", "file": "launch-theme.flac", "kind": "music", "title": "Launch theme",
    "license": { "id": "CC0-1.0", "source": "https://freesound.org/s/123456 (CC0)", "attribution": null } }
] }
```

Accepted licences: `CC0-1.0`, `CC-BY-4.0` (with its `attribution`),
`own-recording` and `generated`. Every entry needs a `source`. Anything else
is listed under `rejected` with the reason and never used; a track of unclear
licence is never downloaded or imported. Imported music and generated music
(`studio music`) are cleaned on the way in: 6 dB of headroom, de-click,
a gentle low-pass and a true-peak limit. The asset records the
sound's id, source and licence; check `studio why <project> <asset>`.

## Narration

`studio narrate` sends the text to the central AI service's speech
capability (whichever text-to-speech backend Settings → AI routes to) and adds
the audio as an asset that records the text, voice, provider and model. If no
speech backend is configured, it fails with `STUDIO_AI_FAILED`; nothing is
added.

Generate a line from text (`--text`) or from a beat's narration
(`--beat <id>`). It listens back and reports `MISMATCH` (exit 3) when the
voice did not say the script: regenerate it. `--caption` sets the on-screen
wording when it differs from the speech (a URL).

## Licenses

Every imported asset needs a license id (`own`, `CC0`, `CC-BY-4.0`, …).
Generated assets record that they were generated and by what. Check
`studio why <project> <asset>` before publishing.

## Safety

Documents must live in your home folder. Studio only reads media you import
(from your home folder or `/usr/share`). It never uploads anything; publishing
is not built yet and will always ask before anything leaves the machine.

The paid generators (`studio music`, `studio sfx`) run only with the person's
OK. AI-generated video is allowed only as sparing, labelled b-roll (short
shots that never speak or stand in for a real demo): ask the person first
every time, with the estimated cost and a reminder that it can get
expensive, and record each clip's provider, model, prompt and cost with the
asset. Screen recordings are always real.
