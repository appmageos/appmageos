// Studio Document schemas (spec §7.2). The document is four layers plus a
// header: assets (+ derivations), structure, presentation (timeline) and
// document.json. Authoring times are decimal seconds; the compiler snaps them.
import { RegionSchema } from "./Regions.js";
import { z } from "@appmage/app-sdk/server";
import { StageSchema } from "./StageSchema.js";

export const DOCUMENT_SCHEMA_VERSION = 1;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, "ids use letters, digits, . _ : -");
const seconds = z.number().finite().nonnegative();
const ref = z.string().min(1).max(512); // asset:<id> | library:<id> | project:<id>/artifact/<path>

export const FormatSchema = z.object({
  id,
  width: z.number().int().min(16).max(7680),
  height: z.number().int().min(16).max(4320),
}).strict();

export const OutputSchema = z.object({
  id,
  exporter: z.string().min(1),
  formats: z.array(id).default([]),
  params: z.record(z.any()).default({}),
}).strict();

export const DocumentHeaderSchema = z.object({
  schemaVersion: z.literal(DOCUMENT_SCHEMA_VERSION),
  id,
  title: z.string().min(1).max(300),
  kind: z.enum(["video", "deck", "guide", "live", "mixed"]).default("video"),
  fps: z.number().int().min(1).max(120).default(30),
  formats: z.array(FormatSchema).min(1),
  style: z.object({
    brandKit: z.string().optional(),
    locale: z.string().default("en"),
  }).passthrough().default({}),
  outputs: z.array(OutputSchema).default([]),
  links: z.object({ projectRef: ref.optional(), taskRef: ref.optional() }).strict().default({}),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();

export const DerivationSchema = z.object({
  generator: z.string().min(1),
  capability: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  inputs: z.record(z.any()).default({}),
  dependsOn: z.array(id).default([]),
  inputsHash: z.string().optional(),
}).strict();

export const AssetSchema = z.object({
  id,
  kind: z.enum(["video", "audio", "image", "composition", "events", "data", "text"]),
  media: z.string().optional(),       // path inside the document (media/…, compositions/…)
  sha256: z.string().optional(),
  facts: z.record(z.any()).default({}),
  license: z.object({ id: z.string().min(1), attribution: z.string().nullable().optional(), source: z.string().optional() }).strict(),
  derivation: DerivationSchema.optional(),
  stale: z.boolean().default(false),
}).strict();

export const AssetsSchema = z.object({ assets: z.array(AssetSchema).default([]) }).strict();

const ClaimSchema = z.object({ text: z.string().min(1), sources: z.array(z.string().min(1)).default([]) }).strict();

export const BeatSchema = z.object({
  id,
  narration: z.string().optional(),
  onScreenText: z.string().optional(),
  visual: z.object({ asset: ref, from: seconds.optional(), to: seconds.optional() }).partial().optional(),
  claims: z.array(ClaimSchema).default([]),
  markers: z.array(z.string()).default([]),
  notes: z.string().optional(),
}).strict();

export const SceneSchema = z.object({
  id,
  type: z.enum(["scene", "slide"]).default("scene"),
  title: z.string().optional(),
  intent: z.string().optional(),
  slide: z.object({
    eyebrow: z.string().optional(), lead: z.string().optional(), body: z.string().optional(),
    takeaway: z.string().optional(), layout: z.string().optional(), minutes: z.number().positive().optional(),
  }).strict().optional(),
  beats: z.array(BeatSchema).default([]),
}).strict();

export const StructureSchema = z.object({ scenes: z.array(SceneSchema).default([]) }).strict();

export const EffectSchema = z.object({
  plugin: z.string().min(1),
  params: z.record(z.any()).default({}),
}).strict();

// ── Motion and compositing (all positions are fractions of the output frame,
// so one document works for every format; per-format overrides may replace them) ──
const ease = z.enum(["linear", "in", "out", "in-out", "back-out", "hold"]);
export const BoxSchema = z.object({
  x: z.number().min(-2).max(3), y: z.number().min(-2).max(3),   // top-left; off-screen allowed for slide-ins
  w: z.number().min(0.01).max(4), h: z.number().min(0.01).max(4),
}).strict();
export const TransformSchema = z.object({
  box: BoxSchema.optional(),                                     // where the clip sits; default: the whole frame
  radius: z.number().min(0).max(0.5).optional(),                 // corner radius, fraction of the box's shorter side (0.5 = circle/pill)
  opacity: z.number().min(0).max(1).optional(),
  shadow: z.object({
    blur: z.number().min(0).max(0.2).default(0.03),              // fraction of frame height
    opacity: z.number().min(0).max(1).default(0.5),
    y: z.number().min(-0.2).max(0.2).default(0.015),             // vertical offset, fraction of frame height
  }).strict().optional(),
}).strict();
export const KeyframeSchema = z.object({                         // `ease` shapes the segment arriving at this key
  t: z.number().min(0), box: BoxSchema.optional(), opacity: z.number().min(0).max(1).optional(), ease: ease.default("in-out"),
}).strict();
export const CameraKeySchema = z.object({                        // a virtual camera inside the clip: zoom toward (x, y)
  t: z.number().min(0), zoom: z.number().min(1).max(8).default(1),
  x: z.number().min(0).max(1).default(0.5), y: z.number().min(0).max(1).default(0.5), ease: ease.default("in-out"),
}).strict();

// A point in a take: a director mark (its label, or kind:label) plus an offset in seconds.
const MarkAnchorSchema = z.object({ mark: z.string().min(1).max(200), offset: z.number().finite().default(0) }).strict();
const AfterSchema = z.object({ clip: id, gap: z.number().finite().default(0) }).strict();   // clip id or "previous"
const WithSchema = z.object({ clip: id, mark: z.string().min(1).max(200).optional(), offset: z.number().finite().default(0) }).strict(); // mark: a mark of that clip's take
const UntilSchema = z.object({ clip: id, mark: z.string().min(1).max(200).optional(), offset: z.number().finite().default(0) }).strict(); // mark: ends at that clip's take mark

export const ClipSchema = z.object({
  id,
  asset: ref.optional(),          // media clips
  template: z.string().optional(), // composition template plugin id
  params: z.record(z.any()).default({}),
  beat: id.optional(),            // tie to a structure beat (resolved by the compiler)
  at: seconds.default(0),          // ignored when after/with is set: the clip starts at the latest of them
  after: AfterSchema.optional(),
  with: WithSchema.optional(),
  until: UntilSchema.optional(), // ends when that clip ends (+offset): a music bed that lasts to the end card
  in: z.union([seconds, MarkAnchorSchema]).optional(),
  out: z.union([seconds, MarkAnchorSchema]).optional(),
  duration: seconds.optional(),
  volume: z.number().min(0).max(4).optional(),
  caption: z.boolean().optional(), // false: narration spoken without an on-screen caption (the picture already shows the line)
  loop: z.boolean().optional(),
  // The clip's own sound carries music (a recording where the Assistant plays a song): the music bed is silent while
  // it plays, so two musics never mix (render/AudioDesign.ownMusicSpans; benchmark 2026-12-10).
  music: z.boolean().optional(),
  // Where the clip's own sound is speech, [from, to] in source seconds (measured on the recording): the music bed
  // ducks only there instead of under the whole clip. A minute-long take clip ducked the bed for all of it, so a
  // scene with a long conversation had no music at all (preview 2026-12-10, s05).
  speech: z.array(z.tuple([z.number().min(0), z.number().min(0)])).max(500).optional(),
  fit: z.enum(["contain", "cover", "blur"]).optional(),   // how media fills a format of another shape
  focus: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict().optional(), // cover crop centre
  transform: TransformSchema.optional(),
  keyframes: z.array(KeyframeSchema).max(200).optional(),
  camera: z.array(CameraKeySchema).max(500).optional(),
  effects: z.array(EffectSchema).default([]),
  transitionIn: EffectSchema.optional(),
  stage: StageSchema.optional(), // a screen recording on a backdrop, in a device, tilted (engine/StageSchema.js)
}).strict().refine(c => Boolean(c.asset) !== Boolean(c.template), { message: "a clip has exactly one of asset or template" });

export const TrackSchema = z.object({
  id,
  kind: z.enum(["video", "composition", "audio"]),
  role: z.enum(["visual", "overlay", "narration", "dialogue", "music", "sfx", "ambient", "captions"]).optional(),
  muted: z.boolean().default(false),
  clips: z.array(ClipSchema).default([]),
  effects: z.array(EffectSchema).default([]),
}).strict();

// A scene on the timeline: where it starts, either in seconds or at a clip's start. Scenes are the units
// the renderer caches: editing one re-encodes only that scene (plus ~1 s either side where something on screen
// crosses into its neighbour). `shared` keeps its encoded parts in the per-user cache every document reads, for
// scenes reused across videos (intros, logo reveals, chapter cards, outros). The id may name a structure scene.
export const TimelineSceneSchema = z.object({
  id,
  at: seconds.optional(),
  start: z.object({ clip: id, offset: z.number().finite().default(0) }).strict().optional(),
  title: z.string().max(300).optional(),
  shared: z.boolean().default(false),
  // The music bed under this scene (render/AudioDesign.sceneMusic): "mute" (a scene that carries its own music, such
  // as a finished video playing), "duck" (down 12 dB), or {db, fade}; the bed eases down over `fade` seconds before
  // the scene and back up after it.
  music: z.union([z.enum(["mute", "duck"]), z.object({ db: z.number().min(-60).max(0), fade: z.number().min(0.05).max(4).default(0.6) }).strict()]).optional(),
}).strict().refine(s => (s.at === undefined) !== (s.start === undefined), { message: "a scene has exactly one of at or start" });

export const PresentationSchema = z.object({
  tracks: z.array(TrackSchema).default([]),
  scenes: z.array(TimelineSceneSchema).max(500).default([]),
  captions: z.object({
    // narration: generated voice lines; takes: what was said during recording (`say` and `spark` marks with
    // data.text, e.g. the avatar's lines from a shot list); all: both
    from: z.enum(["narration", "takes", "all", "none"]).default("none"),
    template: z.string().default("captions"),
    // A look (engine/CaptionStyles.js): re-cuts the cues for phone reading and picks its template, unless a
    // template other than "captions" is named.
    style: z.enum(["clean", "karaoke", "bold", "minimal"]).optional(),
    burnIn: z.boolean().default(true),
  }).strict().default({ from: "none" }),
  duration: seconds.optional(),
  // Render choices for every render of this document, and the preview's exact mix (render/RenderSettings.js); a
  // render's exporter parameters override them. Unset: the best output (motion blur on, envelope ducking, two-pass).
  render: z.object({
    motionBlur: z.boolean().optional(),
    ducking: z.enum(["envelope", "sidechain"]).optional(),
    master: z.enum(["two-pass", "loudnorm", "off"]).optional(),
  }).strict().optional(),
  overrides: z.record(z.any()).default({}),
  // Named points on the timeline for the person or an agent (UI spec §7.2); distinct from beats' markers and take marks.
  // Track regions (engine/Regions.js): from here to there, one track kind (or one track) is off or set differently.
  regions: z.array(RegionSchema).max(500).optional(),
  markers: z.array(z.object({ id, at: seconds, label: z.string().max(200).default(""), color: z.enum(["accent", "warning", "info"]).optional() }).strict()).max(500).optional(),
  // QA settings that belong to this document (qa/checks/silentaction.js): how long a stretch of action may go without
  // speech, and the stretches that are silent on purpose (timeline seconds, or a clip: all of it or from/to in it).
  // `rules`: the set the checks are judged by (qa/RuleSets.js): everyday (the default) or film.
  qa: z.object({
    rules: z.enum(["everyday", "film"]).optional(),
    silentAction: z.object({
      minSeconds: z.number().finite().min(1).max(120).optional(),
      intentionallySilent: z.array(z.object({
        from: seconds.optional(), to: seconds.optional(), clip: id.optional(), reason: z.string().min(3).max(500),
      }).strict().refine(x => Boolean(x.clip) || (x.from !== undefined && x.to !== undefined && x.to > x.from), { message: "give a clip, or from and to (to after from)" })).max(500).optional(),
    }).strict().optional(),
  }).strict().optional(),
}).strict();

export const HISTORY_ACTOR = z.string().min(1).max(200);

export function formatZodError(error) {
  return error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`);
}
