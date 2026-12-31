---
schemaVersion: 1
id: architecture/design/subsystems/web-runtime/apps/appmageos-studio-and-video-engine-specification
title: AppMageOS Studio and Video Engine Specification
description: Local, plugin-based, agent-driven media engine and the Studio app — unified capture (screenshots and recordings), non-destructive effects, offline render, live streaming and publishing, animated stories, all AI through the central AI service.
guide: architecture
version: 0.6.5
created: 2026-12-02T10:40:37.399Z
updated: 2026-12-02T18:00:00.000Z
tags: [studio, video, screen-recording, screenshots, live-streaming, publishing, ai-agents, presentations, avatar, brimlight]
links: []
last_updated: 2026-12-23
maturity: planned
---
# AppMageOS Studio and Video Engine Specification

**Status:** draft, implementation started (2026-12-02, revision 3). Built so
far: the renderer decision (§8.1), the Studio Document engine and the offline executor — see §14 for what each step
has delivered. Third-party claims come from
the research in §16; every license is re-verified when its component is
adopted.

## 0. Decisions

1. **Studio is a standalone, local AppMageOS app.** Capture, editing,
   rendering, live streaming and publishing run on the user's machine. The
   only network use is what the user asks for: their chosen AI provider (via
   the central AI service), live destinations and publishing targets.
2. **One control path: app commands + `os-cfg`.** Studio exposes app-spec
   `command()`/`state()` fields. The Assistant calls them directly; external
   agents (Claude Code, others) call the same commands through
   `os-cfg studio …` — from the dev host via `just run --instance <n> -- os-cfg
   studio …`, exactly like every other OS surface. There is no separate host
   pipeline and no `just studio`.
3. **All AI goes through the central AI service** (`AIInferenceService` /
   AI routing settings). That includes LLM scripting, vision QA, TTS, STT and
   word timing, image generation, music/SFX generation, voice cloning and
   video generation. Capabilities the service lacks today (image, music, sfx,
   voice-clone, alignment, video generation) are **added to the central
   service** as routed capabilities with local and cloud providers — never
   called directly from Studio.
4. **Capture first, effects later.** Capture produces raw, untouched tracks
   (screen, audio, webcam) plus a semantic event log. Every effect — zoom,
   cursor, captions, annotations, redaction, avatar — is a non-destructive
   layer in the project, re-editable at any time. The same rule covers
   screenshots: a screenshot is a one-frame capture; annotation is an effect.
5. **One scene model, two executors.** The same project/scene describes an
   offline render (deterministic, frame-exact) and a live program (real-time
   streaming/recording). OBS-style scenes and sources, but agent-editable
   data instead of a GUI-only state.
6. **Plugin architecture throughout** (§5): sources, templates, effects,
   transitions, audio processors, AI tasks (thin adapters over the central AI
   service), exporters, live destinations and publishers are all plugins with
   declared schemas.
7. **The engine and app are pipeline and tooling only. Direction belongs to
   the Assistant.** Deciding *what* to make — scripting, choosing shots,
   planning a story, iterating on feedback — is done by the Assistant (and its
   background skill runs as subagents) or any external agent, using Studio's
   commands. Recipes (feature demo, animated story, tutorial, deck, …) are
   Assistant skills plus written procedures and templates, not engine code
   (§10.4). Studio never embeds its own LLM loop.
8. **BrimLight is the starting point** (§3.1): its clip model, render cache,
   transitions, Ken Burns, text animations and audio mix rules are ported into
   the engine; its director prompts and recipes are ported into Assistant
   skills and procedures. Its hosted-service runtime and Meta-site automation
   are not ported.
9. **Organisation reuses the Projects platform** (`file-backed-projects-and-agent-knowledge-platform-architecture.md`):
   campaigns are Projects; each video/deck is a task; briefs, scripts and
   review notes are documents; production guides are procedures; renders are
   artifacts. Studio owns only the media-specific project format (timeline,
   media, events, renders) stored inside the Project's artifacts (§7.1).
10. **Agents edit a declarative project, never pixels**, and verify with
   rendered frames and automated QA before a human sees a draft.
11. **The current Screenshot app's capture path is not a foundation.** It is
   broken for most functions (open issues).
   Studio's unified capture service replaces it; the Screenshot app becomes a
   thin client of that service (§6).
12. **Small base, optional downloads.** The root slot is nearly full (§12).
    Models and large runtimes are downloaded through the AI model catalog or
    optional components.
13. **Small primitives, automation the AI owns.** Every engine command does
    one small, inspectable thing (fit one clip, place one zoom, render one
    overlay, report one measurement) and returns facts the agent can reason
    about. On top of them the AI may chain and automate as much as it likes:
    templates and scene recipes can do a lot of work at once (lay out a whole
    feature-demo scene, zoom on every click, time cuts to the beat), and an
    agent can save and replay its own pipelines. The rule is that automation
    never takes the AI's say away: whatever a template or pipeline produces
    lands in the document as ordinary, editable clips and effects that the AI
    can inspect and change at will, and every step reports what it did. When
    one way fails the agent can choose another, down through the levels: a
    template → its parameters → a custom HTML/JS composition → raw clip
    effects.

## 1. Goals and non-goals

### Goals

- **G1 Videos at volume.** Many AppMageOS videos —
  feature demos, Assistant/Spark demos, animated explainers, teasers,
  narrated presentations — in 16:9, 1:1 and 9:16, captioned and narrated, so
  prospective users see what the OS does before downloading it.
- **G2 Near-zero human effort.** A one-paragraph brief yields a QA-passed
  draft; the human approves or replies with one-line changes.
- **G3 Any agent drives it** through the same commands, format and
  verification loop: the Assistant, Claude Code, third-party agents.
- **G4 A creator platform for users.** Screen tutorials, YouTube videos,
  shorts, animated stories with SFX, narrated decks, live streams and
  publishing — "a YouTuber's paradise".
- **G5 Professional quality.** Smooth motion, intentional zooms, legible
  captions, clean loudness-normalised audio. "Technically works" is a fail.

### Non-goals (initially)

- A pro NLE replacing Kdenlive/Resolve (OTIO export covers finishing there).
- Driving third-party GTK/Wine/Waydroid apps automatically (no compositor
  input synthesis exists; AGENTS.md §13). They are recorded with a human at
  the controls and edited by AI afterwards.

## 2. What exists (verified 2026-12-02)

| Piece | Where | Status / use |
| --- | --- | --- |
| Screenshot app with photo/video modes on `wf-recorder` | `apps/screenshot`, `system-ui-server/.../helpers/screencast-session.js`, `SystemRpc` | **Broken for most functions**; open issues: dismissal/mode contract, failures reported after shutter, pointer always composited because Wayfire runs `WLR_NO_HARDWARE_CURSORS=1`, screencast color shift. Reuse lessons, not the path |
| ffmpeg **9.1** with `libx264`, `h264/hevc/av1_vaapi`, `h264/hevc/av1_vulkan`, `zoompan`, `overlay`, `loudnorm`, `sidechaincompress`; no `whisper` filter | image | offline media pass, encode, loudness, ducking |
| GStreamer with `pipewire`, `va`, `libav`, base/good/bad plugins; `xdg-desktop-portal-wlr` | image | capture + live executor |
| `appmage-streamd` capture sources (portal, shadow) and WebRTC stack | `subsystems/web-runtime/appmage-streamd/` | shared zero-copy capture and live transport |
| UI controller (`os-cfg ui surfaces/batch/eval/wait-ready`) | `os-cfg`, `UiController.js` | scripted demos + semantic event log |
| Central AI service: `AIInferenceService` + AI routing (chat, vision, embeddings, stt, tts, voice-realtime, tool-agent, avatar…) with local engine (llama-server, sherpa-onnx Moonshine STT, Piper/Kokoro TTS) and cloud providers (OpenAI, Gemini, …) | `system-ui-server/src/server/services/AIInferenceService.js`, `ai/providers/` | the only AI path; extend with new capabilities (§9) |
| Connected accounts (Google, Microsoft, … OAuth providers) | `server/accounts/providers/`, `UserAccountService` | publishing auth (YouTube scopes, more providers) |
| Assistant tool-agent over app `command()`/`state()` | app-spec | Studio's agent surface |
| Spark VRM avatar (three-vrm), headless pose renderer | desktop avatar, `scripts/mascot-pipeline/` | presenter / story character |
| BrimLight (AppBuilder, separate product) | separate repository | port source for director, timeline and effects (§3.1) |

## 3. Prior art

### 3.1 BrimLight — ported, then extended

| BrimLight piece | Port into Studio as |
| --- | --- |
| `clips` schema (visual, dialogue, sfx, bgMusic, ambient, layer; startTime/duration; transitions; image effects; text animations) | core clip model, extended with screen, composition, avatar, webcam, live-source and generated-video clips |
| AI screenwriter/director prompts, `ModifyStory`, `_recipeReorganizeTimeline`, audio-first rule, short-line rule | **Assistant skills** + Projects procedures (the director lives in the Assistant, not the engine) |
| Recipes: story, listicle, promotional, informational, greetings, narration-only, narration-with-dialogue | Assistant skills + engine `template` plugins (with new ones: feature demo, Assistant-does-a-task, tutorial, deck, short) |
| Characters, environments, props, series (consistent characters across episodes) | character/environment/prop sheets as Studio library assets referenced by projects; a series is a Project; images via central AI `image` capability |
| `VideoGeneratorService`: per-clip hash cache, 60 fps, 16:9/9:16, 14 transitions, 13 Ken Burns moves, text in/out animations, dialogue/SFX/music/ambient mix levels and looping | offline executor's media pass, transition and effect plugins |
| Freesound/Pixabay audio search | `sfx`/`music` source plugins with per-asset license metadata |
| Timeline, previewer, AI-modify modal | UI reference for Studio's editor, rebuilt on our components |
| **Not ported:** MongoDB/SeaweedFS/QueueService/billing; `MetaAnimatorApi` (automating Meta AI's website); direct Gemini/OpenAI/ElevenLabs calls | — replaced by local storage, session jobs and the central AI service |

### 3.2 Others

| Tool | Adopted idea |
| --- | --- |
| Screen Studio and open alternatives (Cap, OpenScreen, Recordly, Screenize, Reframed) | auto-zoom from click clusters/UI elements, cursor smoothing and re-rendering, click effects, eased editable keyframes |
| OBS Studio | scenes made of sources, live program output, multiple destinations — as data, agent-editable |
| Descript + Underlord | transcript-based editing; agent edits by words/sentences; external-agent access |
| HeyGen HyperFrames (Apache-2.0) | HTML compositions with `data-start/duration/track-index`, paused seekable timelines, lint-before-render, preview = render path, agent skill guide |
| Remotion + agent skills | ideas only; not a dependency (free license only for ≤3-employee companies) |
| auto-editor | silence/filler cutting for human recordings |
| WhisperX / whisper.cpp / sherpa-onnx | word-timing tiers (via the central AI service) |
| Slidev / reveal.js | HTML decks; Studio adds narration, avatar, video export |
| OpenTimelineIO | interchange export |

## 4. How capture, screenshots, effects, live and publishing fit together

```
                 ┌──────────────────────── Capture service ───────────────────────┐
  screen / window│ still  ──► screenshot (PNG + event snapshot)                     │
  region, mic,   │ record ──► take = raw tracks (screen, mic, system audio, cam)    │
  system audio,  │            + event log (UI actions, pointer, windows, Assistant) │
  webcam         └───────────────┬────────────────────────────────┬───────────────┘
                                 ▼                                ▼
                         ┌── Media library (Videos/Studio) ──┐   Live sources
                         │ screenshots · takes · imports ·   │   (same capture
                         │ generated assets (AI images, TTS,  │    backends,
                         │ music, sfx) — all with metadata    │    real time)
                         └───────────────┬───────────────────┘        │
                                         ▼                            │
                  ┌──────────────── Project / Scene model ─────────────┴──────┐
                  │ tracks of clips + non-destructive effect layers +        │
                  │ compositions (titles, captions, slides, story scenes)    │
                  │ edited by: Studio UI · Assistant · os-cfg (agents)       │
                  └───────┬─────────────────────────────┬───────────────────┘
                          ▼                             ▼
                Offline executor                 Live executor
        (deterministic, frame-exact:       (real time: GStreamer compositor,
         ffmpeg media pass + seek-stepped   live HTML overlays, VA-API encode)
         HTML overlays → encode)                    │
                          │                         ├──► local recording of the program
                          ▼                         └──► destinations: YouTube (RTMPS/HLS),
                 renders (mp4/webm/gif/png,                  Twitch/others (RTMP/SRT),
                 srt/vtt, chapters, OTIO)                    WHIP/WebRTC, AppMageOS remote
                          │
                          ▼
                 Publishers (YouTube upload, LinkedIn, …) via connected accounts,
                 always with explicit user approval of the final post
```

- **Screenshots** are stills from the same capture service. They land in the
  library with the event snapshot (which window, which UI element under the
  pointer). Annotating a screenshot (arrows, blur, callouts, steps) opens it
  as a one-frame project using the same effect plugins; exports are PNG/JPEG.
  A screenshot can be dropped into any video project as a clip (Ken Burns,
  callouts) and screenshots of a sequence can become a step-by-step guide.
- **Recordings** are takes: raw tracks plus the event log, never altered.
  Opening a take creates a project in which zoom, cursor, captions and the
  rest are generated as editable layers. Re-rendering after an edit only
  rebuilds affected segments.
- **Effects** are plugins applied in the project, not at capture time. The
  only capture-time choices are what to capture (region, tracks) and quality.
  The pointer is always captured as event data so it can be re-rendered or
  removed later; when the compositor can exclude the hardware pointer, the
  raw video is also captured pointer-free, otherwise post-processing
  keeps the captured pointer and only adds highlights.
- **Live** uses the same scene and plugins in real time: a scene's sources
  (screen, webcam, Spark, browser source, media) and overlays (captions,
  lower thirds, alerts) are composited and sent to one or more destinations,
  with a local recording of the program and of each raw source, so a stream
  can be re-edited into a polished video afterwards.
- **Publishing** takes a render (or a finished live recording) and posts it
  with title, description, chapters, captions and thumbnail prepared by the
  directing agent. Credentials come from connected accounts; every publish needs the
  user's explicit approval (agents prepare, humans release).

## 5. Plugin architecture

Every extension point is a plugin with a manifest (id, version, kind,
parameter schema in zod/JSON Schema, capabilities required, license) and a
pure-data contract, so agents can discover and use plugins from their schemas
alone. Built-in plugins use the same API as third-party ones.

| Kind | Contract | Examples |
| --- | --- | --- |
| `source` | produces frames/audio for offline (seekable) and/or live (real-time) use | screens/windows/regions, webcams, capture cards, network/phone cameras, other machines and VMs, image, video file, composition, avatar (Spark), browser page, AI-generated video clip (§6.5) |
| `effect` | transforms a clip or layer over time; declares offline + live implementations or offline-only | auto-zoom, cursor re-render, click ripple, callout, spotlight, blur/redact, Ken Burns, color, speed ramp, keystroke overlay, background removal |
| `transition` | between two clips | cut, crossfade, dip, wipe, slide, zoom-through (BrimLight set) |
| `audio` | processors and sources | ducking, loudness, noise suppression, de-ess, silence cut, SFX library, music library |
| `ai-task` | thin, deterministic adapter: calls one central AI capability with explicit inputs and stores the result + provenance in the project (no planning or decisions) | narration (tts), transcribe + word timing (stt/alignment), image (image), music/sfx (audio-gen), voice clone (voice-clone), frame description for QA (vision), video clip (video-gen) |
| `template` | parameterised compositions, styles and project skeletons | title cards, lower thirds, caption styles, end cards, brand kits; skeletons for feature demo, animated story, tutorial, deck, short, teaser |
| `exporter` | turns the document into an output; declares the layers it reads | video, images, audio, captions, guides, decks, interactive demos, interchange (§7.3) |
| `destination` | live output | YouTube RTMPS/HLS, RTMP, SRT, WHIP, local file, AppMageOS remote session |
| `publisher` | uploads finished media with metadata | YouTube (Data API, resumable upload), LinkedIn, others |

Animated stories: the Assistant's story skill (BrimLight's director) writes
the script and shot list, then uses engine tools — `ai-task`s (scene images,
dialogue voices, SFX, music, optional generated video), `source`s (images with
Ken Burns, Spark or story characters), the `story` template and `audio`
plugins for the mix. Nothing story-specific lives in the engine core.

## 6. Capture service

Replaces the Screenshot app's capture internals; Screenshot becomes a thin
client (shutter UI, region picker, quick annotate) over this service.

### 6.1 Backends

- **Primary:** PipeWire/GStreamer capture shared with `appmage-streamd`
  (portal or the existing shadow source), VA-API encode, so stills, takes and
  live use one zero-copy path. `wf-recorder` remains only as a fallback.
- **Next:** `ext-image-copy-capture-v1` once our Wayfire exposes it (merged
  in wayland-protocols staging 2024; compositor support varies).
- **Audio:** PipeWire streams for each microphone and the sink monitor,
  recorded as separate 48 kHz tracks.
- **Webcam:** PipeWire camera node.
- **Pointer:** needs a compositor-side switch to exclude the pointer from
  frames while still reporting its position (today the pointer is
  composited because of `WLR_NO_HARDWARE_CURSORS=1`).
- **Color:** the screencast color shift must be fixed for the new path
  with a measured reference test.

### 6.2 Truthful results

Lessons from the Screenshot findings are requirements: a capture reports
failure before any shutter effect; success is proven by decoding the output
(position markers for regions, decoded frames for video, clipboard read-back),
never by file size or exit code.

### 6.3 Event log

JSONL per take, CLOCK_MONOTONIC timestamps:

- `ui.action` — from the UI controller: surface, selector, semantic label,
  element bounds in output coordinates, action (click/type/scroll/open).
- `pointer`, `key` (key names only; never text in sensitive fields),
  `window` (open/close/focus/geometry).
- `assistant` — turn start, each tool step with a readable label, approvals,
  finish.
- `director` — demo-script markers (`scene`, `beat`, `caption`, `zoom-hint`).
- `notify` — notifications (for redaction).
- `sync` — start/end markers; a two-frame corner marker in the raw video
  aligns log and video exactly.

### 6.4 Where to record

Final 60 fps footage on real hardware (test laptop); the VM (virtio-gpu) is for
drafts and agent iteration. 2560×1440 capture when heavy zoom is planned.

### 6.5 Multiple sources and multi-camera takes

A take is **N synchronized tracks from any number of sources**, never a fixed
"screen + webcam" pair. Source types are `source` plugins with a capture
backend:

| Source | Backend |
| --- | --- |
| Each monitor, a region, or a single window (several at once) | PipeWire/portal or compositor capture |
| Webcams (one or more; built-in camera always available as a default) | PipeWire camera nodes / V4L2 |
| Capture cards, HDMI grabbers, USB cameras | V4L2 via PipeWire |
| Phones and network cameras | SRT / RTSP / WHIP / NDI-style network ingest (plugin), AppMageOS phone link later |
| Other AppMageOS machines, VMs from the Machines app, remote sessions | `appmage-streamd` / WebRTC streams |
| Browser page or app surface rendered off-screen | WebKit/WPE source |
| Microphones (several), system audio, per-app audio | PipeWire streams |

Rules:

- All tracks share one session clock (PipeWire/monotonic timestamps).
  Sources without a shared clock (network cameras) are aligned with
  timestamps plus an audio/visual sync cue (on-screen flash + tone at take
  start and end); the alignment is stored as data on the asset and can be
  corrected.
- Every track is saved raw and separately; nothing is pre-composited at
  capture time (capture first, effects later).
- **Multi-camera editing:** the presentation layer can switch between angles
  of a take (`angle-switch` effect with cut points). Cut points can come from
  the agent, a human, or generators using the event log (who is speaking,
  which window is active, where the action is).
- **Live** uses the same sources; scenes choose and arrange them, and the
  program plus every raw source are recorded for later re-editing.
- Resource admission: the capture service checks encoder sessions, bandwidth
  and disk rate before starting N sources and refuses with a clear reason
  instead of dropping frames silently.

## 7. Project and scene format

### 7.1 Relationship to Projects

Studio does not keep its own task, brief or review database. It reuses the
file-backed Projects platform and its `os-cfg projects` contract:

| Need | Projects entity | Example |
| --- | --- | --- |
| A campaign, series or channel | Project | "AppMageOS 0.3 launch videos", "Spark's stories S1" |
| One video, deck, stream or episode to produce | task (status, assignee = user / Assistant / agent id, review state) | "Files: sort Downloads (30 s, 3 formats)" |
| Brief, script, shot list, review feedback | documents linked to the task | `brief.md`, `script.md` |
| Production guides (how to make a feature demo, a story) | procedures — shared with the Assistant's skills (§10.4) | `procedures/feature-demo.md` |
| Studio media project | artifact folder owned by the Project | `artifacts/studio/files-sort-downloads.amstudio/` |
| Final renders, captions, thumbnails | artifacts linked to the task | `artifacts/renders/…` |
| Publish/live schedule | task due dates / Projects routines | weekly post cadence |

Stable references (`project:<id>/artifact/<path>`) link tasks to Studio
projects and renders. A Studio project can also live standalone (e.g. a quick
screen recording) and be attached to a Project later. Agents use
`os-cfg projects …` for organisation and `os-cfg studio …` for media — two
existing-style surfaces, no third.

### 7.2 The native format: the Studio Document

**One document describes the piece of media and connects everything in it.**
It is not a video file; videos, decks, guides and streams are *outputs* of it.
Working form is a directory (`<slug>.amstudio/`); the shareable form is the
same directory as a single zip bundle (`.amstudio` file, media embedded or
referenced). Canonical content is JSON validated by versioned schemas with
migrations; HTML compositions are referenced assets, not the source of truth.

It has four layers, each with one job:

| Layer | File | Answers | Edited by |
| --- | --- | --- | --- |
| **Assets** | `assets.json` + `media/` | *What material exists?* Every capture, import and generated item, with hash, kind, technical facts, license and provenance | capture service, imports, `ai-task`s |
| **Derivations** | inside each asset entry | *How was it made, and from what?* Generator plugin + inputs (asset ids, parameters, AI capability/provider/model) → a dependency graph | generators, `ai-task`s |
| **Structure** | `structure.json` | *What is this piece about, in what order?* Scenes → beats, each with intent, narration/dialogue text, on-screen text, asset references, markers, chapters | the directing agent (Assistant/external) or human |
| **Presentation** | `timeline.json` (+ per-output overrides) | *How does it look and sound in time?* Tracks, clips (asset ref + in/out + placement), effect stacks with keyframes, transitions, audio mix, captions style | generators, agents, Studio UI |

Plus `document.json` (title, formats, style/brand kit, outputs, live, links to
a Projects task), `events/` (capture event logs, themselves assets),
`renders/` (outputs + cache) and `history/` (every mutation with its actor).

#### Why structure is separate from presentation

The structure layer is what lets one document produce many output kinds. A
scene with narration, three beats and a screen take becomes:

- a **video**: the take, zoomed per beat, narration + captions;
- a **step-by-step guide** (Markdown/HTML/PDF): one screenshot per beat from
  the take at the beat's `ui.action`, the narration as text, callouts at the
  clicked element;
- an **interactive demo** (web page): still frames per beat with clickable
  hotspots at the recorded element bounds — a prospective user "clicks
  through" AppMageOS on the website without installing it;
- a **slide** in a deck, an **audio** segment in a podcast, a **chapter** in
  a long-form video.

Exporters read structure, presentation, or both. Presentation can be
regenerated from structure (by generators or an agent), but once a human or
agent tunes it, the tuned presentation is kept.

#### Assets and the derivation graph (how assets connect)

Every asset entry:

```json
{
  "id": "a:narr-s2-b1",
  "kind": "audio",
  "media": "media/sha256-9f2c….wav",
  "facts": { "duration": 3.84, "sampleRate": 48000, "channels": 1 },
  "license": { "id": "generated", "attribution": null },
  "derivation": {
    "generator": "ai-tts",
    "capability": "tts", "provider": "local-ai-engine", "model": "kokoro-82m", "voice": "af_heart",
    "inputs": { "text": "Open Files and pick Downloads.", "speed": 1.0 },
    "inputsHash": "sha256-…"
  },
  "products": { "wordTimings": "a:narr-s2-b1.words" }
}
```

- References everywhere are ids: `asset:<id>`, library items
  `library:<id>`, Projects items `project:<id>/artifact/<path>`. A clip's
  `library:<id>` names a sound-library entry: Studio imports it as the asset
  `sfx-<id>`/`music-<id>` (licence, recipe key and derivation recorded) after
  a patch and before every compile for output (preview, render, QA), and
  `Timeline.resolveAssetRef` resolves the reference to that asset. Nothing is
  special to one sound. A looped clip with its own `duration` (or `until`)
  repeats for that long instead of filling the timeline; `until` may name a
  take mark (`{clip, mark, offset}`), like `with`, so a sound spans a recorded
  moment and follows a ramp.
- Derivations form a graph: narration text → TTS audio → word timings →
  captions → caption layer; take + event log → zoom keyframes, cursor path,
  redaction masks; prompt → image → Ken Burns clip. When an input changes,
  the engine marks dependants stale and rebuilds only those (make-style),
  then re-renders only affected segments (BrimLight's hash cache, extended).
- An agent can ask "what depends on this?" or "why does this exist?"
  (`assets.graph`) — useful for safe edits and for license/provenance audits.
- Captured assets have no derivation but carry capture facts (device,
  resolution, fps, color, sync offsets); imports carry origin and license.

#### Structure (excerpt)

```json
{
  "scenes": [
    { "id": "s2", "title": "Sort Downloads", "intent": "show one-click sorting",
      "beats": [
        { "id": "s2-b1", "narration": "Open Files and pick Downloads.",
          "onScreenText": null,
          "visual": { "asset": "asset:take-01", "fromEvent": "ev:1042", "toEvent": "ev:1051" },
          "markers": ["chapter"] },
        { "id": "s2-b2", "narration": "One click sorts 42 files by type.",
          "visual": { "asset": "asset:take-01", "fromEvent": "ev:1052", "toEvent": "ev:1080" },
          "emphasis": { "element": "ev:1052.target", "style": "spotlight" } }
      ] }
  ]
}
```

#### Presentation (excerpt)

```json
{
  "fps": 60,
  "tracks": [
    { "id": "v1", "kind": "video", "clips": [
      { "id": "c1", "beat": "s2-b1", "asset": "asset:take-01", "in": 41.20, "out": 44.90, "at": 6.00,
        "effects": [
          { "plugin": "auto-zoom", "keyframes": "asset:zoom-c1" },
          { "plugin": "cursor", "params": { "mode": "rerender", "size": 1.6, "clickRipple": true } },
          { "plugin": "redact", "masks": "asset:redact-c1" } ],
        "transitionIn": { "plugin": "crossfade", "duration": 0.3 } } ] },
    { "id": "o1", "kind": "composition", "clips": [
      { "id": "t1", "template": "lower-third", "at": 6.0, "duration": 2.5, "params": { "text": "Files" } } ] },
    { "id": "a1", "kind": "audio", "role": "narration", "clips": [ { "beat": "s2-b1", "asset": "asset:narr-s2-b1", "at": 6.2 } ] },
    { "id": "a2", "kind": "audio", "role": "music", "clips": [ { "asset": "library:calm-tech-01", "at": 0, "loop": true,
        "effects": [{ "plugin": "duck", "params": { "under": ["narration"], "depthDb": -12 } }] } ] }
  ],
  "captions": { "from": "narration", "style": "word-pop", "burnIn": true },
  "overrides": { "vertical": { "reframe": "follow-focus", "captions": { "position": "upper-third" } } }
}
```

#### Time model

Authoring uses seconds (decimal) so agents and humans read and write it
easily. The compiler converts to rational time and snaps video to the frame
grid and audio to the sample grid of each output, so edits never accumulate
float drift. Clips may be tied to beats or events (`beat`, `fromEvent`)
instead of absolute times; the compiler resolves them, so retiming narration
moves the visuals with it (audio-first).

#### Track regions (built 2026-12-10)

A track region says: from here to there, one track kind (or one track) is
off, or set differently. It is one model for every kind, applied once by the
compiler (`engine/Regions.js`). It replaces one-off switches such as the
per-scene music setting.

```json
"regions": [
  { "id": "quiet-demo", "kind": "music", "from": { "scene": "s05" }, "to": { "scene": "s05" }, "set": { "level": -18, "fade": 0.6 } },
  { "id": "no-cc-intro", "kind": "captions", "from": { "at": 0 }, "to": { "clip": "brand-opener", "edge": "end" }, "off": true },
  { "id": "bright-take", "kind": "captions", "from": { "clip": "s04.tour-mac" }, "to": { "clip": "s04.tour-mac" }, "set": { "plate": "soft" } }
]
```

- **Shape.** Each region has `{id, kind | track, from, to, off?, set?, note?}`.
  It needs exactly one of `kind` or `track`, and it is either `off` or sets
  something.
- **Bounds.** `from` and `to` each take one of three forms:
  - `{at}`: seconds;
  - `{scene}`: the scene's start; as `to`, the scene's end;
  - `{clip, edge?, offset?}`: a clip's compiled start or end, plus seconds.

  Bounds are resolved on the compiled timeline of each format, so regions
  follow scenes and clips that move.
- **One registry** (`REGION_KINDS`) declares what each kind may set. A
  region's `set` is validated against its kind's schema:

  | kind | off | set |
  | --- | --- | --- |
  | music | silences the bed | `level` dB, `duck` dB, `fade` s, `asset` (another bed plays there) |
  | narration | silences it | `level`, `fade` |
  | sfx | silences it | `level`, `fade` |
  | captions | hides the cues, and drops them from the SRT/WebVTT sidecars | `plate` (none, soft, solid), `position` |
  | highlights | hides the marks | `style`, `palette` {input, result, approval}, `chapterAccent` (re-coloured through `Highlights.recolorHighlightLayer`) |
  | spark | hides it | `position` |
  | cursor, overlays, video | hides them | nothing |

  Overlays covers everything not named above (titles, lower thirds, brand
  cards). A kind is read from the compiled item with `kindOf`:
  - audio entries by role;
  - `caption-*` templates or the captions track as captions;
  - `highlight-mark` as highlights;
  - `spark` as spark;
  - the cursor track as cursor;
  - media layers as video.
- **How the compiler applies them** (once every clip has its place, before the
  sound design):
  - *Off, on a picture kind*: the covered layers get `off: [[s, e]]` gaps.
    The render's overlay `enable` expression multiplies in
    `(1-gte(t,s)*lt(t,e))`, and the preview's `visibleAt` skips the gaps.
    The clip's own time does not move.
  - *Level or off, on a sound kind*: the covered audio entries get gain
    terms. These are raised cosines with a `fade` ramp, the same terms as
    the music bed's duck. They become the clip's volume filter in the render.
    The plan carries them as `envelope` on each entry, and the live mix
    plays those exact terms (`bedEnvelopes` reads `envelope`), so the render
    and the live mix agree by construction. This also fixed the old drift
    where the live mix used the default bed parameters.
  - *Music `duck`*: replaces the bed's duck depth for speech inside the
    region.
  - *Music `asset`*: silences the bed there and adds a bed entry
    (`region-<id>`) for the asset over the range.
  - *Template parameters*: merged into the parameters of the covered overlay
    layers that start inside the region. Only parameters the layer's
    template declares are merged.
- **Order.** Later regions win where they overlap. Outside every region, the
  track's own settings apply. `plan.regions` lists the resolved regions
  (`{id, kind | track, start, end, off?, set?}`) for the timeline, QA and
  agents.
- **Migration.** The older per-scene music setting
  (`presentation.scenes[].music`: mute, duck or `{db, fade}`) is read as a
  music region `scene-music-<scene>` with the same level and ease. An
  unmigrated document compiles to the same sound.
  `os-cfg studio region migrate` (`StudioRpc.regionMigrate`) rewrites it as
  regions, and a test shows the volume filters are identical before and
  after. `presentation.captions` stays the document-wide switch (source and
  burn-in, `studio.captions.set`). Regions adjust captions over a stretch,
  and the plate default lives in the caption template.
- **Commands.** One set covers every kind:
  - `StudioRpc.regionList | regionAdd | regionChange | regionRemove | regionMigrate`;
  - os-cfg `studio region list | add | change | remove | migrate`, e.g.
    `--kind music --from scene:s05 --to scene:s05 --set level=-18`;
  - `captionsSet` (os-cfg `studio captions-set --from none|narration|takes|all --burn-in yes|no`)
    for the document-wide caption switch.

  Every render writes the cues as `<name>.srt` and `<name>.vtt` beside the
  video, burned in or not. The render record carries `captions` and
  `captionsVtt`.
- **QA.**
  - The `bed` check reads music regions. A region that turns the bed down
    to -40 dB or lower must carry music of its own, as a muted scene did. A
    deliberate `off` region is not a finding.
  - The `captioncontrast` check samples up to 40 caption cues from the
    render. For each, it reads the cue's cached overlay (alpha) and the
    rendered picture at the same moment, then compares the glyph fill with
    the picture 2-3 px outside the glyph edge. It uses WCAG contrast, the
    fill's median against the ring's 90th percentile, and fails a cue under
    4.5:1, naming the clip.

    Measured on the karaoke style at 1080p:

    | plate | dark take | light take |
    | --- | --- | --- |
    | none, with outline | 19.7 | 8.1 |
    | soft | 20.0 | 13.0 |
    | solid | 4.7 | 4.7 |
    | no outline | 2.9 | 1.4 (fails) |

    The solid plate measures the lit word on its gradient pill, the only
    full-white glyph on that plate.
- **The karaoke caption plate** (`caption-karaoke.html`, param `plate`,
  default `none`, 2026-12-10):
  - `none`: heavy white words held off the picture by a layered dark
    outline (eight offsets of about 3 px at 1080p, then a wider halo and a
    drop shadow);
  - `soft`: a faint dark haze;
  - `solid`: the earlier dark band.

  The spoken word stays on the brand-gradient pill and keeps its outline.
- **Deferred:**
  - per-region caption *style* (it re-cuts the cues);
  - camera zoom-cap regions;
  - per-track regions on kinds that share a track with others;
  - dragging region bands in the timeline.

#### Interchange

- **OpenTimelineIO** export/import of the editorial subset (tracks, clips,
  media references, markers; effects as metadata) for finishing in
  Kdenlive/Resolve/Premiere. OTIO is not the native format: it has no
  structure layer, derivations, event logs or HTML compositions.
- **HyperFrames-style HTML** for compositions (titles, slides, story scenes);
  an exporter can emit a whole presentation timeline as a HyperFrames-
  compatible page for web playback.
- Import adapters: BrimLight projects, plain media folders, slide decks.

### 7.3 Output formats (exporter plugins)

| Group | Outputs |
| --- | --- |
| Video | MP4 (H.264/HEVC/AV1), WebM (VP9/AV1), ProRes/FFV1 masters; per-format crops (16:9, 1:1, 9:16, 4:5); chaptered long-form |
| Short loops / images | GIF, animated WebP/APNG, PNG/JPEG stills, thumbnails, contact sheets, image sequences, social carousels (PDF/PNG set) |
| Audio | podcast/voice-over (Opus/MP3/WAV), audiogram (waveform video), music/SFX stems |
| Text & timing | SRT/VTT captions (per language), transcripts, chapter lists, YouTube description/metadata |
| Documents | step-by-step guides (Markdown → HTML/PDF; can feed `project/docs/` user guides), narrated deck PDF/PPTX, storyboards (scene/beat sheets with frames) |
| Interactive web | click-through product demos with hotspots from the event log, embeddable player page, HyperFrames-compatible HTML |
| Live | program stream to destinations (§8.2) + local recording |
| Interchange | OTIO, Studio bundle (`.amstudio`) |

Each exporter declares which layers it needs, which plugins it supports and
which are degraded (e.g. a guide uses stills where the video uses zoom).

## 8. Executors

### 8.1 Offline (deterministic render)

- **Media pass:** ffmpeg filter graphs (ported from BrimLight's builders:
  transitions, Ken Burns, audio mix) plus new graphs for zoom/pan on takes,
  speed ramps and redaction; encoder chosen by runtime probe (VA-API →
  Vulkan → libx264).
- **Overlay pass:** HTML compositions with the HyperFrames-style timing
  contract, rendered by **seek-and-snapshot** with alpha. Animations use CSS
  and the Web Animations API (seeked through `document.getAnimations()`);
  GSAP is not bundled (its no-charge license excludes tools that compete with
  Webflow's visual animation building). Spark/three-vrm scenes are driven by
  the seek clock, never a free-running loop.
- **Spike S1 — decided (2026-12-02): WebKitGTK 6 on a private
  headless Wayland display.** No headless Chromium. Measured on the `default`
  VM (WebKitGTK 2.54.3, python GI helper):
  - deterministic: two 60-frame runs hash-identical, every frame distinct;
  - alpha preserved (`get_snapshot(VISIBLE, TRANSPARENT_BACKGROUND)`,
    corner alpha 0, animated element alpha tracks the keyframes);
  - CSS keyframes and the Web Animations API seek through
    `document.getAnimations()`; WebGL is captured (a seek-driven shader;
    a three-vrm scene is still to be measured when the avatar template lands);
  - promise-returning seeks need `call_async_javascript_function`
    (`evaluate_javascript` rejects a Promise result);
  - throughput at 1920×1080: **15.4 frames/s** on a private headless
    wayfire (`WLR_BACKENDS=headless`, no plugins); ~7 frames/s on the
    visible desktop at device scale 2 (snapshots then come back at
    3840×2160). Overlays render only where an overlay exists, and items
    render in parallel processes when needed. Test-laptop measurement pending.
  - The headless display is a separate wayfire process the renderer starts
    and stops; nothing appears on the user's desktop and the user's session
    is untouched.
- **As built:** `OfflineRenderer` compiles the document to a
  deterministic plan (`Compiler`), renders each overlay clip once to a
  lossless FFV1/bgra file keyed by the hash of its HTML (unchanged overlays
  are reused), then runs one ffmpeg graph (`FfmpegGraph`): black base canvas,
  fitted media layers with effect filters shifted to their clip times,
  overlays, per-clip audio with sidechain ducking under narration/dialogue,
  `amix` + single-pass `loudnorm`, libx264/AAC. A whole render is cached by
  the hash of plan + media hashes + exporter parameters. Encoder probing
  (VA-API) is still to do; `auto` currently means libx264.
- **Composite + encode** with ffmpeg; loudness two-pass `loudnorm` (default
  −14 LUFS integrated, −1 dBTP).
- Per-segment cache keyed like BrimLight's clip hashes.

### 8.2 Live (real-time)

- GStreamer pipeline per live session: capture sources (shared with
  streamd), `compositor` for layout, live HTML overlays via a WebKit/WPE
  video source (`wpevideosrc` exists for headless page rendering), Spark as a
  live source, audio mixer with the same ducking/loudness plugins (real-time
  variants), VA-API encode.
- Destinations as plugins: YouTube (RTMP/RTMPS with H.264, or HLS with
  H.264/HEVC), generic RTMP via `flvmux`+`rtmp2sink`, SRT via
  `mpegtsmux`+`srtsink`, WHIP via `whipclientsink`, AppMageOS remote/WebRTC.
- Simultaneous local recording of the program and raw sources.
- Agents control a live session through the same commands (switch scene,
  show lower third, start/stop destination); going live requires explicit
  user approval each time.

### 8.3 Interactive preview (proposed 2026-12-10)

A third executor plays the same compiled, snapped plan (`OfflineRenderer.prepare()`)
in the Studio window and on a private share page. It shows the same overlay
pages, seeked with `__seek`, and the cached audio mix. It approximates
ffmpeg-only media effects with the engine's own JavaScript forms, and a
conformance check against render frames keeps it honest. It writes no file.
This extends decision 5 (two executors) on purpose; the reasons and the
fidelity table are in the
[Studio UI and Live Preview Specification](appmageos-studio-ui-and-preview-specification.md) §0.2 and §6.

## 9. AI through the central service

Studio never talks to a model or provider directly. Each `ai-task` plugin
calls a capability on `AIInferenceService`, which routes per the user's AI
settings (local engine or a cloud provider with the user's key) and enforces
memory budgets, quality warnings and permissions.

| Capability | Exists today | Used for | Notes |
| --- | --- | --- | --- |
| `chat` / `tool-agent` | yes | scripts, plans, edits, metadata | Assistant itself drives Studio commands |
| `vision` | routing exists; no local model on most machines | frame QA, thumbnail choice | cloud provider recommended |
| `tts` / `tts-streaming` | yes (Piper, Kokoro, cloud) | narration, story dialogue voices | must return word/phoneme timings when available |
| `stt` | yes (Moonshine via sherpa-onnx) | transcripts of human recordings | |
| `alignment` | **add** | word timing for captions/lip sync/transcript editing | TTS timings → STT token timestamps → optional WhisperX-class provider |
| `image` | **add** (BrimLight used Gemini image directly) | story scenes, characters, thumbnails, b-roll stills | local provider optional download; cloud providers via user keys |
| `audio-gen` (music, sfx) | **add** | music beds, SFX | ACE-Step 1.5 (MIT reported) as optional local provider; cloud providers via keys; library first |
| `voice-clone` | **add** | user's own narration voice | consent recording required; Chatterbox (MIT, verify weights) / Qwen3-TTS candidates; XTTS-v2 and F5-TTS weights rejected (non-commercial) |
| `video-gen` | **add** | animated story shots (image-to-video) | only via API providers the user configures; never website automation |
| `segmentation` | **add** (later) | webcam background removal | optional local model |

New capabilities follow the local AI engine's catalog, download, memory-budget
and quality-tier rules (`local-ai-engine-architecture.md`), so Studio inherits
OOM safety and the Settings → AI model management for free.

## 10. Agent-driven production

### 10.1 Commands (`command()`/`state()`; `os-cfg studio <command>` maps 1:1)

| Command | Purpose |
| --- | --- |
| `library.list/import/remove` | media library |
| `capture.still {target}` / `capture.start {tracks, region}` / `capture.stop` | screenshots and takes (human or agent) |
| `demo.run {script, take}` | restore demo state, run an `os-cfg ui` batch and/or Assistant turns while capturing |
| `project.create {template, formats, projectRef?, taskRef?}` / `project.state` / `project.patch {ops}` | lifecycle; JSON-patch is the editing primitive; optional link to a Projects task |
| `plugins.list {kind}` / `plugins.describe {id}` | discovery with parameter schemas |
| `analyze.take` / `generate.{zoom,cursor,captions,narration,chapters,thumbnail}` | deterministic generators that write layers into the project (rules/data-driven; any LLM decision is made by the calling agent, not here) |
| `lint` | schema, timing, missing media, licenses, plugin compatibility |
| `preview.frames {at, format}` | PNG frames for visual review |
| `render.start/status/cancel` | offline render with progress events |
| `qa.run` | automated gates (§10.3) |
| `live.create/state/scene/overlay/start/stop` | live sessions (start requires approval) |
| `publish.prepare` / `publish.submit` | prepare metadata; submit requires explicit approval |

Assistant permission categories: capture of other apps, live start, publish
and voice cloning are approval-gated by default.

### 10.2 The production loop

Run by the Assistant (one background skill run per video, so many videos are
produced in parallel as subagents, each tied to its Projects task) or by an
external agent. Studio only executes the tool steps:

1. **Brief** → Projects task + brief document; template, formats, length, voice, style.
2. **Script** → narration/dialogue first (audio-first), then beats.
3. **Stage** → demo state restore + readiness (§11).
4. **Capture/generate** → `demo.run` per beat (retake failed beats; every
   batch step reports ok/error) or generate story assets via `ai-task`s.
5. **Assemble** → generated layers into the project.
6. **Lint** → fix all errors.
7. **Look** → `preview.frames` at beat boundaries; vision check (or human).
8. **Render** → all formats.
9. **QA** → gates; loop on failure.
10. **Hand over** → render, contact sheet, captions, metadata draft; approve,
    change, or publish (approval).

### 10.3 QA gates

- No black/frozen frames beyond intent; resolution/fps/duration match.
- No error banners, empty states or spinners during beats (from UI-controller
  state captured per beat, not OCR).
- Captions in safe areas, no overlap with callouts, ≤ 17 characters/second.
- Loudness within ±1 LU of target, true peak ≤ −1 dBTP, narration
  intelligible over music.
- Privacy: no unredacted sensitive regions, only demo-profile data.
- IP: deny list (e.g. Star Wars terms, Tintin likeness) and known license for
  every asset; AI-generated assets carry provenance.
- Claims: every factual claim in narration, on-screen text or slides has a
  source (§11.1); unsourced claims block hand-over.
- Decks: viewport geometry (1600×900, 1366×768, 1920×1080, 390×844), no
  overflow or JS errors, navigation/notes/overview/hash, print page count.

#### 10.3.1 The implemented gate (2026-12-10)

`apps/studio/src/server/qa/` runs on every final render and on demand
(`StudioRpc.qaRun`, a job whose result is the report; `StudioRpc.qaReport`).
Each check comes from a real miss found in a video review and has a test on that case
(`tests/qa-*.test.js`). A check that lacks its inputs reports `skip` with the
reason; it never passes silently.

**Rule sets.** A person's video is stopped only when it is broken; matters of
taste are theirs. The checks are the same for every project, and the set the
project chooses (`presentation.qa.rules`, `qa/RuleSets.js`) says what a failure
means:

| Set | Stops a final render | Warns | Notes |
| --- | --- | --- | --- |
| `everyday` (default) | `files`; text outside the picture; sound that clips badly (true peak over +1 dBTP); `capture` when a take can't be read; `engine` when the caller names one. An empty timeline does not compile | `musicgap` when music stops part-way; `duplicates`; `narration` cut off or silent; `privacy`; `audio` at full scale | everything else; no music at all is the note "No music"; `bed` is left out, `musicgap` covers it |
| `film` | every failing check in the table below | as the check gives it | |

The showcase writes `film` into its document, and its own check uses it. A
document the showcase made before the field existed (its history says so) keeps
`film`. Before an everyday render only the files and the plan are looked at.
Text outside the picture is known once the titles are drawn, and stops the
render before the picture is encoded; a mix without the default master's
limiter is measured before it is joined. Under `film`, text outside the picture
stays a warning of the render. A person can render past a stop, with the reason
logged, except past a lost or damaged file.

The render job carries the result for the person and the agent alike: `qa`
`{passed, rules, warnings, notes}`, and on a refusal `error.details.findings`.

| Check | Fails when |
| --- | --- |
| `files` | a file the video plays is gone, empty or can't be read (ffprobe) |
| `captions` | the caption audit (`engine/CaptionAudit.js`) fails a line: captioned twice, no heard speech, wake word alone, last word missing, start more than 0.2 s from the speech, two lines over a drawing |
| `narration` | a narration clip has no voiced audio, a length its words cannot fit, a failed speech verification, or is trimmed before its last word; a script line is not voiced or not placed |
| `replies` | an ask is shown but its reply is not, or a shown reply is cut at either end or in the middle (reply = recorded reply event, else the Assistant's speech up to the next ask) |
| `replycaptions` | the Assistant's spoken reply is heard (the take's sound plays over it) but captions cover less than 60% of it; a warning in a take recorded before `reply` marks (no text to caption) |
| `highlights` | a mark's region was typed in instead of taken from the take's recorded click or element rect (`source: {take, mark, look}`), comes from another take or look, is (near) full-frame, leaves the frame through the camera, or OCR does not find the target's text in it |
| `camera` | zoom above the cap (1.4), two keys at one time, a frame-to-frame jump or an abrupt start or stop, or the crop cuts the window being shown |
| `look` | a take records no look, or another theme, accent, style or background than its scene's; a background outside `look/catalogue.json` or under its contrast floor |
| `engine` | this machine's engine fingerprint (`qa/engineHash.js`: `engine/`, `render/`, `curves.js`) differs from the committed one the caller names |
| `frames` | black picture in a shown take; a still picture of 6 s or more with nothing said or shown |
| `silentaction` | a warning: a stretch longer than `presentation.qa.silentAction.minSeconds` (default 4 s) where the picture is active (take action marks, a camera move, or the picture changing by the frames measurement) with no speech (narration, say, spark, reply, speech in a heard take) and no lower third or card; `intentionallySilent` entries (timeline span or clip, with a reason) are accepted and reported as information |
| `audio` | the bed plays under a take's own music (clip not `music: true`); clipping; true peak above −1 dBTP; loudness off target by more than 1 LU |
| `lastword` | a caption's last word leaves the screen less than 0.3 s after it is heard, by the drawn caption's own timing (its end, or the next caption replacing it) |
| `duplicates` | the same stretch of a take's sound is heard twice: the picture clip's sound and its voice twin, or two twins |
| `backdrop` (warning) | an overlay is shown alone, with no picture under it, over plain black (a transparent theme or a near-black page) |
| `spark` | Spark is partly in the frame: found in the frames once a second and carried through each clip's fit and camera, or touching the edge of a render |
| `bed` | the music bed is silent (no bed clip, a clip marked `music`, a scene turning it off) where the mix carries no music, e.g. speech taken for music |
| `capture` | a shown take's file (ffprobe; a ramp's source recording) is not the expected capture format, 1920×1080 at 30 fps for a production take; runs only when the caller names one |
| `privacy` | OCR finds a phone number, `sip:`, e-mail other than the demo account, IP address or a private name; letter-prefixed IDs (`CRC-202611-0345`), dates, clock times, hashes and table columns are not phone numbers |

A failing report blocks `renderStart` for a final render (`STUDIO_QA_FAILED`
with the blockers) unless the call carries `qaOverride: {reason}`, which is
appended to `renders/qa/overrides.jsonl` and logged. Drafts and single scenes
are not gated. Reports are kept as `renders/qa/latest-<format>.json`.

The optional AI review (`qa/aiReview.js`) runs only when asked (Studio setting
`studio.qa.ai.enabled` or `ai: true`), after the deterministic checks, on beats
that changed since their last review and passed those checks. It sends one or
two 768 px frames per beat, one request per scene, through the central AI
service with the cheapest priced vision model; caps of $0.05 per run and per
chapter (running total in the report) stop it; results are cached by input
hash. Its findings are warnings.

Scripted production takes can add two steps around this gate. Before
the recorder starts, a preflight reads the machine back and refuses the
take on any failure. It checks the look (Orion, theme, accent, text size, and
a catalogue background above its floor), the pointer (hidden in the capture,
parked by this run), the capture (the recorded output at 1920×1080 and scale 1 by live wlr-randr, the take recording at 30 fps), Spark (wholly in view or hidden, `look.spark` when the scene names one), fixtures, playback, Do Not Disturb, the installed engine
and Assistant-surface files against `HEAD`, the Assistant routing against the
committed provisioning profile, and the live orb and action strip. It prints a
pass/fail table. After the take, the recording step runs the gate's plan checks on that scene only.

### 10.4 Director skills and guides (Assistant side)

- **Assistant skills** (`server/ai/skills`, run in the foreground or as
  background jobs): `video.feature-demo`, `video.assistant-task`,
  `video.animated-story` (BrimLight director prompts), `video.tutorial`,
  `video.short-from-recording`, `deck.narrated`, `video.release-teaser`.
  Each skill reads its procedure, creates/updates the Projects task, drives
  Studio commands, and reports the hand-over.
- **Procedures** in Projects hold the human-readable production rules
  (audio-first, beat structure, style, gates) shared by the Assistant and
  external agents; Studio's `docs/` holds the tool reference (commands,
  plugin schemas, composition contract). External agents such as Claude Code
  get a workflow entry that points to both.
- Improving the director (better prompts, new formats) never requires an
  engine change; improving the pipeline never requires prompt changes.

## 11. Demo state, presentations, users

- **Demo profile:** a dedicated user with fictional, realistic data (mail,
  chats, contacts, calendar, files, photos, Assistant history), neutral
  wallpaper, muted notifications, fixed clock/layout. Seed packs are versioned
  in-repo and applied through app commands; VM snapshots per profile version.
- **Presentations:** first-class, see §11.1.
- **Users:** the same commands serve "record my screen and make a tutorial",
  "turn this recording into a YouTube video with chapters and publish it
  unlisted", "make a 9:16 short from minutes 3–5", "make an animated story
  about … with sound effects", "go live with my screen, webcam and Spark".

### 11.1 Web presentations

Prior art we already use: our own offline HTML decks (company and
technology overviews). Their established pattern:

- a standalone, offline HTML deck on a fixed 1600×900 canvas scaled to any
  screen; keyboard/click navigation, overview grid, presenter notes, hash
  links per slide (`#slide-5`), fullscreen, build steps (`data-step`),
  animated backgrounds; print = one landscape page per slide;
- **one content source** (`deck.json`: `id, eyebrow, title, lead, body,
  takeaway, notes, sources, minutes, cls`) with a build script, native
  editable SVG diagrams persisted as assets, and theme/brand CSS;
- a **source map** tying every factual claim to evidence, a presenter guide
  (pacing, transitions, what to pre-open), frozen data snapshots for numbers;
- verification: geometry at 1600×900, 1366×768, 1920×1080 and 390×844, no
  overflow or JS exceptions, diagram-label containment, navigation/notes/
  overview/hash checks, print page count; automatic PDF export with source
  and PDF hashes recorded.

Studio adopts this as the deck model rather than inventing one:

| Deck concept | Studio Document |
| --- | --- |
| `deck.json` slide | structure **scene** of type `slide` (fields kept: eyebrow, title, lead, body, takeaway, notes, minutes, layout/class) |
| build steps | **beats** within the slide scene |
| `sources` + source map | per-beat `claims[]` with `sources[]` (file, doc, snapshot asset, URL); exporters can emit the source map |
| frozen engineering/task snapshots | data **assets** with derivation (command + timestamp), referenced by claims and charts |
| diagrams | composition assets (editable SVG/HTML), shared with videos |
| theme CSS, fonts, logos | **brand kit** `template` plugin (AppMage brand first; other brands as further kits) |
| presenter guide | generated from notes + minutes + structure |
| verify.py checks | deck QA gates (viewport geometry, overflow, JS errors, navigation, print page count) added to §10.3 |
| PDF export hashes | render provenance in `renders/` |

Outputs from one deck document: interactive offline HTML deck (single file),
presenter mode (notes, timer, next slide on a second screen), PDF, PNG set /
social carousel, PPTX, **narrated video** (notes or a narration field → TTS
via the central AI service, `minutes` and beats → timing, builds → animated
reveals, optional Spark presenter and screen-recorded inserts), and live
presenting into a stream (§8.2). The reverse also works: a video's structure
exports as a deck, and screen-recorded beats can be embedded as clips in a
slide.

Claims and sources matter beyond decks: product videos and site copy make
factual statements (counts, supported formats, features). Every exporter can
emit the source map, and QA flags claims without a source, so a published
claim always has code or a document behind it.

## 12. Platform constraints

- **Root space:** dev root 31 MB free (2026-12-02); release root slot 87% of
  its limit at 0.2.0. Studio base budget ≤ 15 MB; models and optional
  runtimes via catalog/components into `/var`.
- **Rendering inside the OS:** S1 decides WebKit vs optional Chromium
  component.
- **Encoders:** runtime probe; never assume VA-API.
- **Resources:** renders and live sessions are budgeted (CPU niceness, memory
  ceiling shared with the AI runner budget), pause/resume, cancel.
- **Async-only** server code; structured logging; app-spec ownership.

## 13. Licensing summary (verify on adoption)

| Component | License (reported) | Decision |
| --- | --- | --- |
| HyperFrames | Apache-2.0 | adopt timing contract; consider runtime |
| Remotion | free ≤3 employees, else paid | reject |
| GSAP | Webflow no-charge license, "competes with Webflow" clause | not bundled |
| ffmpeg, GStreamer, PipeWire, wf-recorder | LGPL/GPL/MIT, shipped | use |
| Kokoro-82M | Apache-2.0 | use (via central AI) |
| Chatterbox / Qwen3-TTS | MIT / Apache-2.0 (verify weights) | candidates for `voice-clone` |
| XTTS-v2, F5-TTS weights | non-commercial | reject |
| ACE-Step 1.5 | MIT (verify checkpoint) | candidate for `audio-gen` |
| DeepFilterNet | verify | candidate noise suppression |
| Rhubarb Lip Sync | MIT | fallback lip sync |
| OpenTimelineIO | Apache-2.0 | exporter |
| Freesound assets | per-asset CC licenses | allowed only with stored license and attribution |

## 14. Build order (dependency-ordered, no calendar estimates)

1. **Foundations:** S1 renderer spike; project/scene schema (BrimLight clip
   model extended); plugin registry; `apps/studio` package per app spec;
   `os-cfg studio` mapping; history/undo.
2. **Capture service:** PipeWire/GStreamer backend, separate audio tracks,
   event log + sync marker, truthful-result checks; pointer exclusion and
   color fixes; Screenshot app moved onto it.
3. **Offline executor:** ported BrimLight media pass + new screen effects
   (auto-zoom, cursor, ripples, callouts, speed ramp, redaction), overlay
   pass, encode, cache, multi-format, SRT/VTT.
4. **Central AI additions:** `alignment`, `image`, `audio-gen` (library
   first), word timings from `tts`.
5. **Templates, QA and demo state:** templates for feature demo,
   Assistant-does-a-task, release teaser, animated story, narrated deck; QA
   gates; demo profile + seed packs + snapshots; Studio tool reference docs.
6. **Director skills (Assistant side):** BrimLight director prompts and
   recipes ported as Assistant skills + Projects procedures; campaign Project
   and per-video tasks. **Production at volume starts here** — many
   videos made by the Assistant's background runs and by external agents
   through `os-cfg studio` / `os-cfg projects`.
7. **Studio UI:** library, take review, timeline/keyframes, transcript view,
   preview, render queue, approve/publish flow; Screenshot annotate flow.
   Specified in full in the
   [Studio UI and Live Preview Specification](appmageos-studio-ui-and-preview-specification.md)
   (2026-12-10). It covers the parity rule (every operation by hand and by
   command), modes, the interactive preview executor (§8.3), proposals, the
   privacy gate, sign-off, private share links, and phases with 0.3 scope.
8. **Live executor + destinations:** YouTube RTMPS/HLS, RTMP, SRT, WHIP,
   program recording; live overlays; Spark live.
9. **Publishers:** YouTube upload (resumable, captions, chapters, thumbnail)
   via connected Google account; LinkedIn and others as plugins.
10. **Further plugins:** Spark lip sync, webcam + segmentation, VTuber mode,
   voice cloning, music/SFX generation, video-gen providers, dubbing into the
   five UI languages, OTIO.

### 14.1 Progress (2026-12-02)

2026-12-03 additions: `diagram` and `handwriting` whiteboard compositions with
a drawn hand following the marker tip (`hand: marker|none`); a render key that
includes a hash of the renderer's own code; an audio-timeline guard
(`checkAudioTimeline`) after ffmpeg 9.1's `amix` was found taking its timeline
from its first input (fix: silence first; every sound had been 3.6 s early on
the test laptop); music ducking padded so it outlives the last narration line; real
lip sync for the avatar (`AvatarVisemeTrack`: visemes from the TTS audio at
60 fps, mouth/voice correlation 0.79–0.81 at 0 ms lag) with the full frame
rate kept while it speaks.

| Step | State | Evidence |
| --- | --- | --- |
| 1 Foundations | **built** — S1 decided; four-layer Studio Document with zod validation, JSON Patch, revisions, history and undo; derivation graph with staleness; plugin registry with agent-readable descriptions; `apps/studio` package per the app spec (`StudioService`, `StudioRpc`, `OsStudioApp`); `os-cfg studio` (create, import, narrate, patch, undo, history, lint, render, status, jobs, cancel, renders, frames, plugins, plugin, why, capabilities, list, state); routed agent guide `agent.studio`. Schema migrations: version 1 only, no migration needed yet. | `just test-app org.appmage.Studio` (16 tests) |
| 3 Offline executor | **first slice built** — compiler, ffmpeg media/encode pass (fit, fade, crop-zoom, Ken Burns, crossfade, sidechain ducking, loudness), WebKitGTK overlay pass on a private headless display (run as a transient user service so WebKit keeps its sandbox), per-overlay and whole-render caches, per-format fit (`contain`, `cover` with focus, `blur` fill) via `presentation.overrides`, per-clip compositing (`transform` box/radius/opacity/shadow, `keyframes` with eases, virtual `camera` zoom/pan) for picture-in-picture, bubbles, slide-ins and zooms, agent-written HTML compositions (imported `composition` assets; injected seek runtime with `onSeek`, `params`, `frame`, `asset()`, `random(seed)`, `waitFor()`; lint for clock/random/timer/network use; per-render report of text outside the frame), MP4 + SRT + review frames. Missing: rotation/3D tilt, blend modes, document video inside compositions, a vendored animation-library set, screen effects driven by a capture event log (auto-zoom suggestions, cursor, ripples, callouts, speed ramp, redaction), subject-aware reframing (fit is `contain`/`cover`/`blur` with a manual focus point today), VA-API encode, VTT. | dev VM: 15.8 s demo with titles, captions, narration and SFX; −14.1 LUFS; wide 71 s cold / 34 s after one overlay changed (1 re-rendered, 6 reused) |
| 4 Central AI | **narration, music and sound effects** — `tts` through `AIAgentService` with per-project defaults (Gemini 3.8 Flash TTS with voice and style direction; provider/model overrides); `music` and `sound-effects` capabilities in the common AI API, Google Lyria implementation (lyria-3.5 songs/beds, clip model for 30 s clips and trimmed SFX), run as Studio jobs; provenance recorded (provider, model, prompt/voice/style); length-mismatch warnings; test suites block paid AI hosts. Missing: word timings, alignment, image generation. AI video generation deliberately out of scope (cost). | Test laptop: Gemini narration (Charon); Lyria bed 66.8 s, sting 28.5 s, whoosh trimmed to 1.2 s, click 0.5 s |
| 7 Studio UI | **first slice built** — library, document check, render queue with progress, renders with in-app player; translated in all five UI languages. Missing: take review, timeline, transcript view. | `just check-i18n` |
| 2, 5, 6, 8, 9, 10 | not started | — |

Ship rule: Studio ships in a release only when its gates pass; it is an
isolated app and can be held back without affecting the core OS.

## 15. Risks and spikes

| ID | Risk | Mitigation |
| --- | --- | --- |
| S1 | WebKit can't do deterministic alpha/WebGL frame capture fast enough | **resolved**: deterministic with alpha and WebGL, 15.4 fps at 1080p on a private headless wayfire; see §8.1 |
| S2 | event-log ↔ video drift on long takes | start/end sync markers; measured on a 10-minute take |
| S3 | capture frame pacing at 60 fps on the test laptop | measure drops; shared streamd path |
| S4 | pointer cannot be excluded | compositor switch; until then keep captured pointer, add highlights only |
| S5 | screencast color shift | reference-pattern test in capture gates |
| S6 | TTS word timings unavailable | alignment tier fallback |
| S7 | Assistant reliability (G2 depends on it) | AI-reliability work in 0.3 lands first; external agents drive via `os-cfg` meanwhile |
| S8 | YouTube ingest/API changes | destination/publisher plugins isolated; protocol per YouTube's ingestion guide |
| S9 | license surprises | §13 verified per component before merge |
| S10 | root space | base budget; downloads into `/var` |

## 16. Research sources (2026-12-02)

- HyperFrames: <https://github.com/heygen-com/hyperframes>, <https://hyperframes.heygen.com/>, <https://www.heygen.com/research/html-to-video>, <https://hyperframes.heygen.com/guides/hyperframes-vs-remotion>
- Remotion: <https://www.remotion.dev/docs/ai/skills>, <https://www.remotion.dev/docs/license/faq>
- Screen Studio-style recorders: <https://github.com/syi0808/screenize>, <https://cdn.jsdelivr.net/gh/siddharthvaddem/openscreen@main/README.md>, <https://raw.githubusercontent.com/jkuri/Reframed/main/README.md>, <https://www.techspot.com/downloads/7860-recordly.html>
- Descript Underlord: <https://www.descript.com/underlord>
- Wayland capture: <https://phoronix.com/news/Wayland-Merges-Screen-Capture>, <https://docs.rs/crate/wl-screenrec/0.1.7/source/README.md>, <https://github.com/any1/wf-recorder>, <https://canonical.com/mir/docs/latest/configuring/how-to/enable-screencasting/>
- FFmpeg 8: <https://lwn.net/Articles/1034813>
- YouTube Live ingestion: <https://developers.google.com/youtube/v3/live/guides/ingestion-protocol-comparison>
- GStreamer live outputs: <https://gstreamer.freedesktop.org/documentation/rswebrtc/whipclientsink.html>, <https://docs.gcore.com/streaming/live-streaming/broadcasting-software/gstreamer>, <https://gstreamer.freedesktop.org/documentation/wpe/wpevideosrc.html>
- TTS/cloning: <https://localaimaster.com/blog/kokoro-vs-xtts-vs-chatterbox>, <https://www.resemble.ai/best-open-source-ai-voice-cloning-tools/>
- Word timing: <https://github.com/m-bain/whisperx>, <https://github.com/wyattblue/auto-editor>
- Music: <https://arxiv.org/abs/2602.00744>, <https://github.com/ACE-Step/ACE-Step-1.5>
- Lip sync: <https://app.unpkg.com/@met4citizen/talkinghead@1.7.0/files/README.md>
- Noise suppression: <https://github.com/rikorose/deepfilternet>
- OTIO: <https://github.com/AcademySoftwareFoundation/OpenTimelineIO>
- GSAP license: <https://webflow.com/blog/gsap-becomes-free>, <https://open.windriver.com/info/uni-license-list/licenses/gsap-standard-no-charge-2025.html>
- WPE headless: <https://speakerdeck.com/mariospr/wpe-hands-on-writing-a-launcher-for-embedded-devices-with-the-new-wpeplatform-api>
