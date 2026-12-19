---
title: Recording takes and shot lists
description: Record screen takes with marks, script whole shoots as shot lists (including Spark speaking and moving), reshoot, and caption what was said.
guide: user
version: 0.3.0
last_updated: 2026-12-19
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/recording.md by just agent-catalogue. Edit that source, not this publication input. -->


# Recording takes and shot lists

A **take** is one screen recording with its event log (windows, pointer,
keys) and your **marks**. It becomes a video asset named after the take. Clips
cut on marks with `in: {mark: "<label>", offset}`. The camera frames from the
recorded windows (`studio camera`).

## Script the shoot, don't improvise it

Write every take as a **shot list** and record it with
`os-cfg studio shoot <shots.json>`. The list states what happens and in what
order: setup, actions, marks and spoken lines. It can be reshot exactly. A
`--dry` run performs the steps without recording, so you can rehearse first.

Shot lists, `prep` and `restore` are terminal tools. The Assistant records a
take step by step instead ([what it asks first](workflows.md#rules)):
`studio capture start`, `studio capture mark` at each moment,
then `studio capture stop`, and follows the stop job with `studio status <job>`.

```json
{ "project": "spark-tour",
  "takes": [
    { "id": "hello", "label": "Spark says hello", "audio": ["desktop"],
      "setup": [ { "window": "close-all" }, { "avatar": "show" },
                 { "avatar": "moveTo", "x": 0.5, "y": 0.6, "durationMs": 400, "wait": true } ],
      "steps": [
        { "mark": "hello", "kind": "scene" },
        { "avatar": "gesture", "gesture": "wave" },
        { "say": "Hi, I'm Spark. Let me show you around." },
        { "wait": 1.0 },
        { "ui": [ { "action": "click", "selector": "[data-action='launcher']" } ], "surface": "shell:panel" },
        { "wait": 1.5 },
        { "mark": "launcher" },
        { "ui": [ { "action": "type", "selector": "input.os-launcher-search", "value": "files", "charDelayMs": 90 } ],
          "surface": "shell:system_overlay" }
      ] } ] }
```

Steps take one action each:

| Step | Does |
| --- | --- |
| `wait` | Pause, in seconds. |
| `mark`, `kind`, `data` | Director mark: `scene`, `beat` (default), `zoom-hint` (`data.rect`), `note`. |
| `ui`, `surface` | A UI-controller batch (`click`, `type` with `charDelayMs` for visible typing, `wait`, `key`, `eval`). |
| `launch` | Open an app by id. |
| `window` | `maximize` or `close-all` (every window), or `place` for one app's window: `{"window": "place", "app": "org.appmage.Agent", "width": 1100, "height": 760, "align": "center"}` (`align` is one of the nine anchors, `center`, `middle-right`, `top-left`…; `margin` pixels in from the edges it touches; or `"slot": "right"`). The compositor confirms the place, or the step fails. |
| `until`, `timeout`, `cue`, `mark` | Wait for a condition instead of a fixed time: `{"ui": {"surface", "selector", "state"}}` (`visible`, `absent`, `enabled`…), `{"event": "<topic>", "where": {…}}` (a session event whose data contains `where`), `{"file": "/abs/path"}` (exists), or `{"rpc": "Method", "params": {}, "path": "a.b", "equals": v}` (polled). `timeout` is seconds (default 120, up to 3600); the take fails when it runs out unless the step is `optional`. `cue` is the person's instruction: it is printed and marked `note` `human: …` at the start, and `mark` is marked when the condition is met. |
| `avatar` | Any Spark action: `show`, `hide`, `moveTo` (`x`,`y` as 0–1 screen fractions, `durationMs`), `gesture`, `emotion`, `speak`. `"wait": true` continues once it has finished. `gesture: "point"` points toward `side` (`left`/`right` of the screen) or toward a target `x` from where Spark stands (without either, toward the middle of the screen). `speak` with `text` (and optional `caption`) is Spark talking as itself: it leaves a `spark` mark, captioned like a `say` line. |
| `say`, `caption`, `wait` | Spark speaks the line and the step ends when it has been spoken, then pauses `wait` seconds (default 0.6). A `say` mark keeps the text (and `caption`, its written form) for captions. A line that is never spoken fails the take. |
| `rpc`, `params` | Any other session RPC. |

Find surfaces with `os-cfg ui surfaces` and check selectors on the live page
(`os-cfg ui eval`) before writing them into a list. Any step can be `"optional": true`. Setup runs before recording starts, so it
stays out of the video. Takes record through system memory by default
(`"pipeline": "gpu"` opts into the GPU path, which has produced intermittent
black takes). A black take is retaken automatically. The recorder
is always stopped, even when a step fails. One take records at a time: when
another take still holds the recorder (recording, or its stop still
finishing), a take waits for it after its setup instead of failing, up to the
take's `waitForRecorder` seconds (default 900; `0` fails at once).

## The cursor in a take

Shot lists record with the cursor hidden. UI-controller clicks are page
events, so the real pointer never moves; instead, before every `click`,
`type` and `hover` the runner measures the target and writes a `cursor` mark
(its rectangle and the surface's size). `studio cursor` turns those
marks, or a real pointer log, into a smooth cursor that glides to each target
and clicks on time, and `studio autozoom` zooms to them
([polish a take](#polish-a-take)). Set `"cursorMarks": false` on a take to leave
them out. In an installed app's window, which refuses `eval`, the target is
measured with the `inspect` step instead. A mark on a surface whose window size matches no recorded window
is placed approximately and reported, so prefer windows that are not resized
mid-take.

## Human cues

Approvals, passwords, polkit prompts and the phone stay with the person. Write
such a moment as an `until` step with a `cue`, never a guessed `wait`:

```json
{ "until": { "file": "/home/me/Downloads/launch-brief.pdf" },
  "timeout": 120, "cue": "send the launch brief from the phone", "mark": "received" }
```

The take waits exactly as long as the person needs; the edit cuts the waiting
out between the `human:` note and the `received` mark. For a prompt on screen,
wait for its element to be `absent` (check the selector live with
`os-cfg ui eval` first).

## What a take file is

When a take stops, the recorder's file is rewritten once, before it is added
to the document:

- **Compact:** the recorder reserves index space for a long recording (about
  15 times the media in a short take). The take is remuxed by stream copy with
  its index at the front (`faststart`); kept only when every stream has the
  same packet count.
- **Constant frame rate:** a screen source sends frames when something changes,
  so a take asked for at 30 fps can arrive at a variable ~37 fps. A take that
  is not constant at its `fps` is re-encoded at exactly that rate (the same
  timeline, so marks and events stay in place; audio copied), and checked
  for the rate, the frame count and unchanged audio packets.

`take.json` records what was done under `video.finalize` (`remux` or `retime`,
sizes, packet counts and rates before and after). When a rewrite cannot be
verified the take is kept as recorded and `captureStop` says so in its
warnings. Retiming takes about a fifth of the take's length on a test laptop.

Because finishing can take longer than an RPC may wait, `captureStop` returns
a job at once (`type: capture-stop`); poll `renderStatus` with its id, or
listen for `studio:render`. The finished job's result is the take and its
asset. In a terminal, `studio capture stop` and shot lists wait for it
(`--timeout` seconds, default 900); `studio capture status` shows the last
stop job.

## Preparing the machine

`os-cfg studio prep` puts the machine in its recording state in one step, and
`os-cfg studio restore` puts back exactly what it changed (what was there
before is saved on the first prep, in `~/.local/state/appmage/`):

- Do Not Disturb on (`--no-dnd` leaves it);
- the Assistant's window at `--assistant 1100x760` and `--align center`
  (opened if it was closed, closed again on restore; `--no-assistant` leaves it);
- with `--clean-chats`, the Assistant lists only conversations started from
  now on and opens a new empty chat (the `agent.thread.new` command, the same
  as the New chat button). Earlier chats are hidden, never deleted or changed;
  restore shows them again;
- the desktop is checked for empty widget frames; any found is a `WARN` and
  exit code 3.

## Pacing a take

- Leave a second or more between actions. The edit can trim pauses, but it
  cannot add them.
- Type with `charDelayMs` (60–120). A value that appears all at once looks fake.
- Put a `mark` before each moment you will cut to. Cut points then come from
  marks, not from guessed seconds.
- Wait for a window to finish opening before you act on it. Loading screens
  show up in review as frozen stretches.

## Leaving the desktop as you found it

`teardown` steps run after every attempt, recorded or failed, so a take that
changes something (a theme, an open window, a setting) puts it back:
`"teardown": [{ "ui": [...switch back...], "surface": "app:settings" }, { "window": "close-all" }]`.

## Reshooting

`os-cfg studio shoot shots.json --only hello --replace` records the take again
under the same id. Every clip that uses it picks up the new recording, so the
edit stays as it is. Without `--replace`, an existing take id is refused.

## Polish a take

Once a take clip is cut, three passes make it read like a product video.
Pick `autozoom` or `camera` for a clip, not both: each replaces the clip's
camera keys, which stay ordinary keys you can patch.

- **Frame it:** `studio camera <id> --clip <c> --follow <window> [--within x,y,w,h] --apply`
  frames from the recorded window geometry instead of guessed zooms. Without
  `--apply` nothing is written; `--keys` prints only the keys as JSON, for a
  script that keeps its own timeline (for example keys stored in a scene
  script). Show the whole window the viewer is
  reading; a maximized window cannot be zoomed without cutting it, so record
  smaller windows or use a `zoom-hint` mark for a close-up. `cover` crops at
  most `--max-crop` (4%) per side.
- **Follow the action:** `studio autozoom <id> --clip <c>` proposes
  zooms that follow the clicks and typing (ease in, hold, pan to the next
  action when it is close, ease out, at most 1.8x); read the segments, then
  `--apply`. Turn a stretch off with `--off 3-5.5,8-9` (clip seconds; kept on
  the clip, `--off none` clears it). Applying adds the `motion-blur` effect (a
  real shutter over the camera move; `--blur-samples 4` for drafts,
  `--no-blur` to remove it). A close-up over typing keeps the typed text in
  frame: Studio reads where the take's window changes while the close-up
  holds and shifts the shot, zooms out a little to fit the line, or pans with
  it at review's pace. The result's `follows` says which; a zoom-hint with
  `data.follow: false` keeps its rectangle exactly.
- **The cursor:** `studio cursor <id> --clip <c> --apply` draws a
  smooth cursor (spring-eased, `--size`, click ripples, motion-blurred) from
  the take's pointer log, or for shot-list takes from its `cursor` marks. A
  press the take did not mark can be given with
  `--marks '[{"v": 11.38, "label": "click …", "data": {"action": "click", "screen": {"x": 734, "y": 614}}, "source": {…}}]'`
  (take seconds, logical pixels; say where each was measured). `--only <pattern>`
  keeps the clicks of the marks whose label matches (the rest are waypoints)
  and `--show clicks` draws the cursor only around its clicks. All three are
  kept in the clip, so a redraw keeps them; re-running `autozoom` redraws the
  cursor through the new camera.
- **Hero shots:** `studio stage <id> --clip <c> --device laptop|phone|tv --motion hero|tilt-in|drift --apply`
  puts the recording on a backdrop in a device frame, tilted (see
  [usage](usage.md#backdrop-device-frame-and-3d-tilt)); read the proposed
  geometry first, render one scene (`render --scene`) and look at a still
  (`frames`) before staging more. Keep tilts under 25 degrees so text stays
  readable; one look (palette, device) per video.
- **Spark without a desktop take:** a `spark` template clip renders Spark
  offline ([usage](usage.md#spark-rendered-offline)); time its gestures to
  the narration and keep it beside, not over, the window.

## Videos presented by Spark

Spark is part of the desktop, so a recording with desktop audio captures it.
Studio finds when each `say` and `spark` line was actually heard in the take's audio
(speech starts after synthesis, not when it was requested).

The Assistant's spoken replies are captioned the same way when the take
records them: a `reply` mark with the reply's words in `data.text` and where
it starts, either `data.mark` (the label of a mark made when the voice starts
answering, such as `reply-1`) or `data.at` (take seconds), or the mark made
right then. It can be made after the reply ends:
`studio capture mark --kind reply --label "It's 23 degrees" --data '{"text":"It's 23 degrees and sunny.","mark":"reply-1"}'`.
`studio capture index` finds the reply in the audio after the line that
asked for it, and the caption shows what was said (markdown is dropped). The
`replycaptions` check fails when a reply is heard without captions; in a take
made before reply marks existed it warns, since there is no text to caption. With
`presentation.captions.from` set to `takes`, those lines become burned-in
captions at the moment they are heard. Use `all` to caption generated
narration as well. Keep Spark beside the window being shown, not on top of it.
Move it with `moveTo` between scenes, not while the viewer is reading. When
Spark presents on an empty desktop, frame it with
`studio camera <doc> --clip <c> --within x,y,w,h --establish 1.2`
(a part of the screen, since there is no window to follow); leave scenes with
windows wide enough to keep both the window and Spark in shot.

Use the same desktop look (wallpaper, theme, panel) for every take of a
video. Hide personal names, accounts and notifications before recording.
