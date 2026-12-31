---
title: Studio development and tests
description: Engine structure, the offline renderer, invariants, plugins and tests for the Studio app.
guide: developer
version: 0.5.0
last_updated: 2026-12-25
maturity: preview
---

<!-- Generated from subsystems/web-runtime/apps/studio/docs/development.md by just agent-catalogue. Edit that source, not this publication input. -->


Specification: `project/docs/architecture/design/subsystems/web-runtime/apps/appmageos-studio-ui-and-preview-specification.md`

# Studio development and tests

The architecture is specified in the
[Studio specification](/docs/architecture/design/subsystems/web-runtime/apps/appmageos-studio-and-video-engine-specification);
this page maps it onto the code.

## Layout

| Path | Responsibility |
| --- | --- |
| `src/server/engine/schemas.js` | zod schemas for the four document layers |
| `src/server/engine/StudioDocument.js` | the document store: async atomic writes under a file lock, revisions, validation, history snapshots, undo, content-addressed media import, stale marking |
| `src/server/engine/jsonPatch.js` | RFC 6902 patch, all-or-nothing |
| `src/server/engine/DerivationGraph.js` | provenance: dependants, staleness, rebuild order, `whyExists` |
| `src/server/engine/PluginRegistry.js` | plugin manifests + parameter schemas + implementations; `describe()` for agents |
| `src/server/engine/plugins/` | built-in templates, effects, transitions, audio processors, exporters |
| `src/server/engine/compositions/runtime.js` | the seekable composition runtime inlined into every overlay page |
| `src/server/engine/Compiler.js` | document state → deterministic render plan for one format; caption cues; SRT |
| `src/server/engine/CaptionStyles.js` | caption styles: word-timed cues re-cut per style and frame shape (pure) |
| `src/server/engine/Transitions.js` | two-clip transitions: span from handles or overlap, tail/head layers and their motion (pure) |
| `src/server/engine/BrandKit.js` | brand kits (AppMageOS tokens from the OS theme), document overrides, the head brand templates get |
| `src/server/render/SpeedRamp.js` | eased speed ramps: closed-form time map, setpts expression, audio pieces, mark remapping |
| `src/server/services/StudioPresentation.js` | brand, caption style, transition and speed ramp operations behind `StudioService` |
| `src/server/render/FfmpegGraph.js` | plan → exact ffmpeg arguments (pure) |
| `src/server/render/HeadlessDisplay.js` | private headless wayfire display for overlay rendering (the shared `HeadlessDisplay` from `@appmage/app-sdk/server`) |
| `src/server/render/overlay-render.py` | WebKitGTK seek-and-snapshot overlay renderer (FFV1 bgra output) |
| `src/server/render/OfflineRenderer.js` | overlay pass + scene-part encode + one audio mix + join, all content-cached; the draft tier |
| `src/server/render/ScenePlan.js` | timeline → scene parts (cuts, ~1 s transition parts, windows inside long scenes), in whole frames (pure) |
| `src/server/engine/StageSchema.js` | the clip `stage` (backdrop, device, tilt): schema, motion presets, device metrics, geometry per format (pure) |
| `src/server/render/Stage.js` | a staged clip as ffmpeg filters: screen, device parts from signed-distance masks, perspective projection, two-part shadow, backdrop (pure) |
| `src/server/services/StudioStage.js` | the `stage` operation: merge, validate, propose geometry, apply or remove |
| `src/server/engine/plugins/spark.js` + `src/server/library/spark/` | the `spark` template: offline Spark page (three-vrm, the desktop's animator, viseme analysis, themes via an import map) and its pure performance timeline |
| `src/server/render/SceneCache.js` | the content-addressed part store: per document and shared, LRU-bounded, stats and clear |
| `src/server/render/JoinCheck.js` | encoder-signature and frame checks before the join; frame count, A/V offset and join decode after it |
| `src/server/render/CursorTrack.js` | take pointer/click/key log or shot-list `cursor` marks → a smooth cursor path (critically damped spring, closed form), clicks, button holds, typing (pure) |
| `src/server/render/AutoZoom.js` | cursor track → camera keys for clicks and typing: grouped shots, pans between close actions, `off` ranges (pure) |
| `src/server/render/MotionBlur.js` | the camera shutter: `samples` camera positions averaged over the open shutter of every frame (pure ffmpeg filters) |
| `src/server/engine/Highlights.js` + `src/server/engine/plugins/highlight.js` | director highlights: the style family and rules, a region pushed through a clip's box, fit and camera per frame, the compiler pass that turns `highlight` marks into `highlight-mark` overlays, and the page that draws them (pure) |
| `src/server/render/CursorOverlay.js` | the cursor as a seekable composition page, drawn through the clip's box, fit and camera, with its own shutter |
| `src/server/services/StudioPolish.js` | `cursorTrack` and `autoZoom` operations of the service (propose, apply, remove) |
| `src/server/services/StudioService.js` | the single domain boundary: library, documents, assets, lint, render queue, narration |
| `src/server/rpc/StudioRpc.js` | one RPC per operation, stable envelope |
| `src/client/components/OsStudioApp.js` | library, document check, render queue, renders and player |
| `src/client/studio-schemas.js` | command input schemas (pure data, checked by tests) |

The `studio` commands are one definition,
`system-ui-server/src/server/ai/commands/cli/studio.js` (a `CliGroup`), that
builds both `os-cfg studio` and the Assistant's `os studio`; each command maps
onto one `StudioRpc` method, and there is no other control path. A new command
is added there, never in `os-cfg.js` or a tool pack
(`scripts/check-cli-single-definition.mjs` fails the build otherwise). A
command only a terminal can run says `surface: "cli-only"` with its reason.

## Invariants

- **One path.** UI commands, the `studio` commands, the Assistant and agents all
  call `StudioRpc` → `StudioService`. Do not add a second store or CLI.
- **All AI through the central AI service.** Narration uses
  `AIAgentService.synthesizeAvatarSpeech`, which resolves the routed `tts`
  backend. New generators (alignment, image, music) must be new capabilities
  of that service, not direct provider calls from Studio.
- **A listed plugin works.** Register only implemented behaviour.
- **Validated or unchanged.** A patch, import or undo either produces a valid
  document or changes nothing.
- **Deterministic plans.** `compile()` is pure; the same document and format
  give byte-identical plans, and the render cache key is the plan hash plus
  media hashes plus exporter parameters (plus the draft tier or scene).
- **A render stops only for a broken video.** Other findings of the QA gate are shown with
  "Render anyway"; that is a person's decision (`qaOverride` with its reason, logged).
- **Shape and quality are choices of a render**, not of the document (`format`, `quality`).
  "Save a copy" (`StudioRpc.renderSave`) copies a finished render and changes no project.
- **Async I/O only** in the service path; the overlay renderer is a separate
  process.
- **Nothing on the user's screen.** Overlays render on a private headless
  wayfire started and stopped per render.

## The overlay renderer

Each overlay clip becomes a self-contained HTML page whose animations are CSS
keyframes or Web Animations. The runtime pauses every animation and exposes
`window.__seek(t)`, which sets each animation's `currentTime`, runs
`__studio.onSeek` hooks (for canvas/WebGL), and resolves after two animation
frames. `overlay-render.py` awaits `__seek` through
`call_async_javascript_function`, snapshots with a transparent background,
and pipes RGBA frames into ffmpeg (FFV1, bgra). Measured: 15.4 frames/s at
1920×1080 on the dev VM.

### Render speed (2026-12-11)

The 30 s benchmark slice (`render/RenderBenchmark.js`, `studio
benchmark`) was measured on a test VM (6 vCPU, virgl, no hardware encoder):

- At the start: 159.7 s.
- With held and cropped overlays: 125.3 s.
- With 3 overlay workers and parallel parts: 86.3 s (overlays 66 → 22 s).

On the host (8 threads, Vega iGPU, no overlays):

- Parallel parts, before spans and pipelining: 125.6 s.
- With exact motion-blur spans and pipelining: 75.8 s.
- With VAAPI as well: 66.2 s.

What is left is the motion-blur shutter on moving frames: about 0.15× real
time, and half of that is `tmix`.

- **Held overlay frames.** The runtime's `window.__studioFrame(t, lastKey)`
  answers `{key, still}`. `still` means no net DOM mutation and the same
  animation timing key, and a frame with any canvas, video, iframe, SMIL,
  unloaded image or font is never still. Every 30th held frame, and the first
  of every run, is painted and compared byte for byte. A mismatch redraws the
  piece frame by frame and warns.
- **Cropped overlays.** `OverlayPass.assembleOverlay` keeps only the drawn
  frames, cropped to their union box plus 16 px. They are timed with a
  `setpts` frame-index expression in FFV1 NUT, with a `.json` sidecar
  `{x, y, w, h}` that `FfmpegGraph` uses as the overlay's place.
  `tests/overlay-pass.test.js` proves bit-identity with the full overlay
  (framemd5).
- **Motion-blur spans.** `MotionBlur.motionSpans` marks a frame still when
  its whole shutter window lies in a constant interval of zoom, x and y.
  Spans are at least 4 frames long: after a 1-frame shutter span, concat
  shifted every later frame by one. `tests/motion-blur-spans.test.js` proves
  bit-identity with the whole-clip shutter and fails if a moving frame is
  skipped. A `mix` of per-sample branches is not exact: `tmix` rounds the
  group sum half up, and `mix` differs by 1 LSB on about 1 % of pixels.
- **Encoder.** `EncoderProbe` makes the choice. VAAPI is set to qp 16 from
  VMAF/SSIM measured against a lossless reference of real screen footage.
  NVENC, Quick Sync and AMF are wired but not yet measured on their hardware
  (`measured: false`).
- **Parity.** `ParityCheck` and `parity-capture.py` capture through the
  compositor (`grim`), because WebKit's own snapshot leaves out a playing
  video's layer. On a VM, WebKit paints no video at all: those
  frames are marked not compared, and the report is inconclusive, never
  pass. Some effects are drawn only by the render: the bundle's `fidelity`
  classes A, G and X. `renderOnlyEffects` turns them into time spans:
  - motion blur only over the spans where `motionSpans` sees the camera
    move;
  - a transition over its own length;
  - anything else over its whole clip.

  A frame below the SSIM limit inside one of these spans is an expected
  difference: it is listed and does not fail. If every effect on screen is
  class A (approximated, not left out), the frame must still reach
  `PARITY.approxSsim` (0.9). The capture clips each video's rect to its
  overflow-hidden ancestors, so the unpainted-video mask covers only the
  visible screen, not a zoomed or staged take's whole box. grim reads the
  compositor's last presented frame, so after a seek settles the capture waits
  for the window to present `PRESENTED_FRAMES` (3) new frames before it grabs.
  Without that wait, every capture showed the previous sample (test VM, 2026-12-11).
- **Render settings.** `RenderSettings.js` turns three settings on or off:
  `motionBlur`, `ducking` and `master`. Exporter params win over
  `presentation.render`, which wins over the defaults (`withDocumentSettings`,
  applied before `parseParams`). `applyRenderSettings` changes the compiled
  plan in `OfflineRenderer.prepare`, so part and mix cache keys follow the
  setting. It removes `motionBlur` from layers. It also changes a `duck`
  clip into a bed-style gain envelope (`envelope` terms, which the preview's
  live mix plays). `compilePreview` passes only the non-default settings
  (`changedSettings`), so a document without settings keeps its plan key.
  The ducking default and `DUCK_ENVELOPE_DB` come from a measurement:
  - setup: 50 ms windows; the music stem is the mix minus speech only;
  - sidechain: 14.1 dB median depth, rising 5.8 dB in word gaps;
  - envelope: flat.

## The scene cache

`planParts` cuts the compiled timeline into parts: at explicit
`presentation.scenes` (compiled into `plan.scenes`), else at 10 s windows. A
scene boundary that nothing on screen crosses is a plain part boundary; one
that a layer crosses gets a transition part of `OVERLAP_SECONDS` (1 s) each
side, so neither neighbour's parts contain the other's clips. Scenes longer
than 15 s are windowed from the scene's own start.

A part's **key** is the hash of the exact ffmpeg arguments that encode it,
built with every input replaced by its content id (`media:<sha256>`,
`proxy540:<sha256>`, `overlay:<overlay key>`), plus `PART_VERSION` and the
encoder (`ffmpeg -version`). The renderer's source is not part of it: an edit
to the sound design or review code used to change every part key. A change to
how parts are encoded that the arguments do not show bumps `PART_VERSION`.
`buildFfmpegArgs` numbers only the layers inside a window, and `prepare` puts
every layer on its own scene's frame grid (`ScenePlan.snapLayers`: times counted
in whole frames from the scene's first frame, layer ends too, so cuts still
meet and nothing leaks a fraction of a frame into the next scene). Scenes
usually start between frames, and before this every move (a chapter rendered
alone, a settle hold, a retimed clip earlier) shifted a scene's layers by a
fraction of a frame inside its parts, and no part was reused. Layers move by under half a frame; media in points are
kept. So the arguments, and the key, do not change when clips elsewhere are
added or a scene moves. Same key, same
picture: a part is reused from the document cache (`renders/cache/scenes/`)
or the shared one (`~/.cache/appmage/studio/shared-scenes/`, written for
scenes marked `shared`). Overlays are rendered only for parts still to be
encoded.

Invariants:

- **One encoder configuration.** Every part comes from the same exporter
  parameters; before the stream-copy join `checkParts` probes each part's
  codec, profile, level, pixel format, size, frame rate and time base, and its
  frame count, and refuses (and evicts) a mismatch.
- **One audio mix** over the whole timeline, cached by its own argument key in
  `renders/cache/audio/`; a draft uses the final's mix. A single-scene render
  cuts it to the scene's range.
- **Checked after the join** (`checkJoined`): exact frame count, audio within
  one frame of the picture and as long as it, and a clean decode one second
  either side of every join. A failure refuses the render and drops the parts
  made in that run.
- **Bounded.** `SceneCache.evict` removes least recently used parts (reuse
  touches them) beyond 12 GiB per document and 4 GiB shared, never the parts
  of the render in progress.

The **draft tier** (`render(..., {draft: true})`) compiles the document with
the chosen format scaled to 540 on its short side (`draftState`, so overlays,
motion and effects follow), reads video takes from proxies
(`renders/cache/proxies/`, made once per take: x264 ultrafast, 15-frame GOP,
no audio), encodes with `preset veryfast, crf 28` and burns a DRAFT label
(`watermarkFilter`). Its parts are keyed apart from the final's.

Encodes, proxies and overlay renders run as `appmage-studio-encode-*` /
`appmage-studio-overlay-*` transient user units with `Nice=10`,
`CPUWeight=20` and `IOWeight=20`, so the desktop and a remote session keep
priority.

## Screen-recording polish

`autoZoom` writes plain clip `camera` keys, so the renderer, review checks and
patches treat them like any other; its settings (`off` ranges, zoom) live in
the clip's `params.autoZoom` for the next run. The `motion-blur` effect is a
*layer option* (`impl.layerOption`): the compiler puts its params on the layer
as `motionBlur` instead of adding filters, and `FfmpegGraph.cameraStage` then
renders a moving camera through `shutterCameraFilters`: `fps=F*M`, keep the
first `samples` of every `M` sub-frame slots, camera at each slot's time
(centred), `tmix`, keep one frame per group, back to `F`. The source frame is
duplicated, never interpolated, so held shots are bit-identical to an
unblurred render and only camera motion blurs. Cost: the camera stage runs
`samples` times per frame of a moving clip.
Auto-zoom times its moves with review's own pacing limits (`PACING` in
`Review.js`: settle, zoom rate, pan rate), so a plan it writes passes review;
a pan that cannot reach the next action in time arrives late instead of
rushing.

Measured on a test laptop (a 14.8 s 1080p30 take, 2026-12-09): plain encode 7.6 s;
with auto-zoom 10.7 s; with the camera shutter (8 samples) 52.9 s; the cursor
overlay adds about 36 s on its first render and is cached after that. Use
`--blur-samples 4` (or `--no-blur`) while iterating.

The cursor is a composition asset `<clip>-cursor` on the `cursor` track,
placed `with` its clip. The page embeds the track (120 samples/s), the clip's
camera keys and layout, and repeats the renderer's crop arithmetic, so it sits
on the zoomed picture. Its motion blur sums `samples` draws at `alpha/samples`
with `lighter` compositing (an exact premultiplied average), with more draws for a
fast glide (about one per 1.5 px of travel, up to 64) so a streak never shows
separate copies. Limits: a
per-format camera override and animated boxes are not followed (the base
camera and the first box are); re-run `cursor --apply` after re-timing the
clip.

## Staged clips and offline Spark (STUDIO-backdrop)

A media layer with `stage` is drawn by `Stage.js` instead of the plain layer
chain (`FfmpegGraph.mediaChain`): the plain chain still fits the recording to
the screen size with rounded corners, camera and effects; then the device body
(each part a solid colour through an anti-aliased signed-distance mask, painted
once and looped), a `perspective` filter whose corner expressions project the
frame through the keyed tilt, rotation, scale and offset (skipped when the
stage is flat and still), a wide and a tight shadow blurred from the projected
alpha at 1/4 and 1/2 size, and the backdrop (mesh or gradient painted at 1/20
size with `geq` and scaled up). It stays in YUV with alpha throughout:
measured on 8 cores, a 1080p laptop hero shot renders at about 6 frames/s
(x264 veryfast) against 1.2 frames/s for the first RGBA version.
`projectPoint` is the same projection in JavaScript and the tests check the
two agree.

The `spark` template's page loads files from the installed apps by `file://`
import map (`SPARK_FILES`); its HTML carries `loadSparkVersion()`, a hash of
those files and the models, so the overlay cache key changes when any of them
does. `spark-timeline.js` decides, for any t, the idle and gesture poses and
their blend weights, the emotion weights, the blink, the mouth (the desktop's
viseme analysis, smoothed with the desktop's attack and release) and the
camera; the page samples the animator's pose functions at those times and
blends them. Spring bones advance by the frame step, frames render in order.

## Writing a template plugin

```js
registry.register(
  { id: "my-badge", kind: "template", title: "Badge", description: "…" },
  z.object({ text: z.string().min(1).describe("Badge text") }),
  { defaultDuration: 2, html: ({ params, width, height, duration, locale }) => compositionPage({ … }) },
);
```

Time must come only from the seek clock: no `setTimeout`, `Date.now()` or
free-running `requestAnimationFrame` loops. Escape all text with
`escapeHtml`, use logical properties (`inset-inline-start`) so RTL works, and
size with `var(--u)` so every format scales.

## Tests

```bash
just test-app org.appmage.Studio
```

- `tests/engine.test.js`: patching, provenance, registry, document store
  (validation, revision conflicts, history, undo, media import, stale
  marking), compiler (plans, ducking, word captions, determinism, errors).
- `tests/render.test.js`: the ffmpeg graph, and a real encode (when ffmpeg is
  installed) checked with ffprobe, including cache reuse.
- `tests/scene-cache.test.js`: scene cut points, compiled scenes, position-
  independent part arguments, and (with ffmpeg) reuse after an edit and after a
  scene moves, the shared cache across documents, one scene alone, the draft
  tier, and the post-join check catching missing frames and shifted audio.
- `tests/polish.test.js`: spring step (exact, no overshoot, arrival), cursor
  track parsing (pointer, clicks, holds, typing, mark targets, scripted glides
  on time), auto-zoom keys (caps, grouping, pans, off ranges), the shutter
  graph and a real encode (softer mid-move, identical when held), the cursor
  page's determinism.
- `tests/presentation.test.js`: caption cue re-cutting (word limits per frame
  shape, no flicker gaps, lead and minimum time, pause breaks), transition
  spans and layers (clips unchanged, push covers the frame, encode arguments
  outside the span identical), the speed-ramp time map against its own
  derivative and its ffmpeg expression (and a real ramped encode), and the
  brand kit reaching templates and plans.
- `tests/stage.test.js`: stage geometry, presets, the ffmpeg corner expressions against the JavaScript projection, and (with ffmpeg) a real render measured pixel by pixel: backdrop, bezel, screen, shadow, a tilt-in settling flat.
- `tests/highlight.test.js`: highlight marks become overlays at clip time with role colours, follow a zoom, map box and fit, the rules as compile problems, the page is seeded and self-contained, and (with ffmpeg) the mapping matches a real camera crop to 2 px.
- `tests/spark.test.js`: the Spark performance timeline (gesture easing, portals, emotion cross-fades, seeded blinks, viseme smoothing, camera keys) and the template's page and parameters.
- `tests/client-contract.test.js`: every client command schema uses only
  keywords `ApplicationContract` supports (an unsupported one stops the whole
  component mounting).

Overlay rendering needs WebKitGTK 6 and wayfire, so it is exercised in the
dev VM: `studio render <project> --wait` on a document with titles.
