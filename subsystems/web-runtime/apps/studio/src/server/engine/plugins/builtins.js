// Built-in non-template plugins. Only implemented behaviour is registered:
// agents discover plugins from this registry, so a listed plugin must work.
import { z } from "@appmage/app-sdk/server";
import { registerTemplates } from "./templates.js";
import { registerPolish } from "./polish.js";
import { registerSpark } from "./spark.js";
import { registerHighlight } from "./highlight.js";
import { PluginRegistry } from "../PluginRegistry.js";
import { voiceFilters } from "../../render/AudioDesign.js";

const norm = z.number().min(0).max(1);

export function registerBuiltins(registry) {
  registerTemplates(registry);
  registerPolish(registry);
  registerSpark(registry); // offline 3D mascot
  registerHighlight(registry); // director highlights (engine/Highlights.js)

  // ── effects (offline: ffmpeg filter fragments applied to one clip) ──
  registry.register({
    id: "fade", kind: "effect", title: "Fade",
    description: "Fade a video clip in and/or out through transparency, its own sound with it, or an audio clip through volume.",
    executors: ["offline"],
  }, z.object({ in: z.number().min(0).max(10).default(0.4), out: z.number().min(0).max(10).default(0.4) }), {
    video: ({ params, duration }) => [
      params.in > 0 ? `fade=t=in:st=0:d=${params.in}:alpha=1` : null,
      params.out > 0 ? `fade=t=out:st=${Math.max(0, duration - params.out).toFixed(3)}:d=${params.out}:alpha=1` : null,
    ].filter(Boolean),
    audio: ({ params, duration }) => [
      params.in > 0 ? `afade=t=in:st=0:d=${params.in}` : null,
      params.out > 0 ? `afade=t=out:st=${Math.max(0, duration - params.out).toFixed(3)}:d=${params.out}` : null,
    ].filter(Boolean),
  });

  registry.register({
    id: "crop-zoom", kind: "effect", title: "Crop zoom",
    description: "Show a fixed region of the clip (normalized 0..1 rectangle), scaled to the output. Use for manual zoom on screen recordings.",
  }, z.object({ x: norm, y: norm, w: norm.refine(v => v > 0.05, "w must exceed 0.05"), h: norm.refine(v => v > 0.05, "h must exceed 0.05") }), {
    video: ({ params }) => [`crop=w=iw*${params.w}:h=ih*${params.h}:x=iw*${params.x}:y=ih*${params.y}`],
  });

  registry.register({
    id: "ken-burns", kind: "effect", title: "Ken Burns",
    description: "Slow zoom and pan across a still or video clip over its duration.",
  }, z.object({
    zoomFrom: z.number().min(1).max(3).default(1),
    zoomTo: z.number().min(1).max(3).default(1.15),
    focusX: norm.default(0.5).describe("Horizontal focus point 0..1"),
    focusY: norm.default(0.5).describe("Vertical focus point 0..1"),
  }), {
    // zoompan needs the output size and frame count; the renderer supplies them.
    video: ({ params, duration, fps, width, height }) => {
      const n = Math.max(1, Math.round(duration * fps));
      const z = `${params.zoomFrom}+(${params.zoomTo}-${params.zoomFrom})*on/${n}`;
      return [`scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase,crop=${width * 2}:${height * 2}`,
        `zoompan=z='${z}':x='(iw-iw/zoom)*${params.focusX}':y='(ih-ih/zoom)*${params.focusY}':d=1:s=${width}x${height}:fps=${fps}`];
    },
    handlesScale: true,
  });

  registry.register({
    id: "vignette", kind: "effect", title: "Vignette",
    description: "Darken the edges of the frame to pull the eye to the centre (screen recordings, b-roll).",
  }, z.object({ strength: z.number().min(0).max(1).default(0.35).describe("0 none .. 1 heavy") }), {
    // vignette's angle sets the falloff: PI/5 is subtle, PI/2.2 heavy.
    video: ({ params }) => [`vignette=angle=${(Math.PI / 5 + params.strength * (Math.PI / 2.2 - Math.PI / 5)).toFixed(4)}`],
  });

  registry.register({
    id: "grade", kind: "effect", title: "Colour grade",
    description: "Adjust contrast, saturation, brightness and gamma of a clip, e.g. to make dull captures pop or to match takes.",
  }, z.object({
    contrast: z.number().min(0.5).max(2).default(1.05),
    saturation: z.number().min(0).max(3).default(1.1),
    brightness: z.number().min(-0.3).max(0.3).default(0),
    gamma: z.number().min(0.5).max(2).default(1),
    lift: z.number().min(0).max(0.2).default(0).describe("black lift: raises the shadows (0 stays black) while white stays white, so highlights do not clip"),
  }), {
    video: ({ params }) => [
      `eq=contrast=${params.contrast}:saturation=${params.saturation}:brightness=${params.brightness}:gamma=${params.gamma}`,
      ...(params.lift > 0 ? [`curves=all='0/${params.lift} 1/1'`] : []),
    ],
  });

  registry.register({
    id: "redact", kind: "effect", title: "Redact",
    description: "Hide private parts of a recording (a phone number, an inbox row): each region, in shares of the recording, is covered by a frosted, soft-edged blur of itself for its time range (clip seconds; the whole clip when left out). Applied to the recording itself, before the camera, so it stays on the region through zooms.",
  }, z.object({
    regions: z.array(z.object({
      x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0.001).max(1), h: z.number().min(0.001).max(1),
      from: z.number().min(0).optional(), to: z.number().min(0).optional(), note: z.string().max(200).optional(),
    })).min(1).max(40),
  }), {
    preCamera: true,
    // A frosted box (render/FfmpegGraph.js redactRegion) rather than delogo, whose interpolation from the box's edges
    // drew streaks across text and window edges (review 2026-12-10: "the render leaves artifacts in many places").
    video: ({ params, width, height }) => params.regions.map(r => {
      const x = Math.max(0, Math.round(r.x * width)), y = Math.max(0, Math.round(r.y * height));
      const w = Math.max(4, Math.min(width - x, Math.round(r.w * width))), h = Math.max(4, Math.min(height - y, Math.round(r.h * height)));
      return { redact: { x, y, w, h, ...(r.from !== undefined || r.to !== undefined ? { from: r.from ?? 0, to: r.to ?? 1e9 } : {}), frameW: width, frameH: height } };
    }),
  });

  registry.register({
    id: "sharpen", kind: "effect", title: "Sharpen",
    description: "Crisp up text and edges, especially on zoomed-in screen recordings (unsharp mask).",
  }, z.object({ amount: z.number().min(0).max(2).default(0.6) }), {
    video: ({ params }) => [`unsharp=5:5:${params.amount}:5:5:0`],
  });

  // ── transitions ──
  // A transition sits on the incoming clip (`transitionIn`). With a clip before it on the same track (meeting it at
  // a cut, or overlapping it) it is a real two-clip transition (engine/Transitions.js): neither clip is re-encoded,
  // only the span. Spans up to 2 s fit the scene cache's transition parts at a scene join.
  const span = z.number().min(0.1).max(2);
  const ease = z.enum(["linear", "in", "out", "in-out"]).default("in-out").describe("Ease of the move");
  const direction = z.enum(["left", "right", "up", "down"]).default("left").describe("Direction the picture travels");
  registry.register({
    id: "crossfade", kind: "transition", title: "Crossfade",
    description: "Dissolve from the previous clip on the track into this one. Clips that meet at a cut dissolve around the cut using the media beyond their in/out points; overlapping clips dissolve over the overlap. With no clip before it, fades the clip in over what is underneath.",
  }, z.object({ duration: z.number().min(0.05).max(5).default(0.5), ease }), {
    video: ({ params }) => [`fade=t=in:st=0:d=${params.duration}:alpha=1`],
    transition: "crossfade",
  });
  registry.register({
    id: "push", kind: "transition", title: "Push",
    description: "The incoming clip pushes the previous one out of frame; both travel together in `direction`.",
  }, z.object({ duration: span.default(0.5), direction, ease }), { transition: "push" });
  registry.register({
    id: "slide", kind: "transition", title: "Slide",
    description: "The incoming clip slides in over the previous one, with a soft shadow on its leading edge, while the previous one eases back.",
  }, z.object({ duration: span.default(0.6), direction, ease }), { transition: "slide" });
  registry.register({
    id: "zoom-through", kind: "transition", title: "Zoom through",
    description: "Zoom into the previous clip toward (x, y) and come out of a close-up of the incoming one; for energetic chapter changes.",
  }, z.object({ duration: span.default(0.6), zoom: z.number().min(1.2).max(4).default(2.2), x: norm.default(0.5), y: norm.default(0.5) }), { transition: "zoom" });
  registry.register({
    id: "match-cut", kind: "transition", title: "Match cut",
    description: "Zoom in on `from` in the previous clip, cut hard at the middle, and open on a close-up of `to` in the incoming clip that eases out: the eye stays on the same spot across the cut (e.g. a button in one app and the window it opens).",
  }, z.object({
    duration: span.default(0.6), zoom: z.number().min(1).max(4).default(1.8),
    from: z.object({ x: norm, y: norm }).strict().default({ x: 0.5, y: 0.5 }).describe("Point in the outgoing clip (fractions of the frame)"),
    to: z.object({ x: norm, y: norm }).strict().optional().describe("Matching point in the incoming clip (default: same as from)"),
  }), { transition: "match" });

  // ── audio processors ──
  registry.register({
    id: "duck", kind: "audio", title: "Duck under speech",
    description: "Lower this track while narration/dialogue tracks play: by a smooth 14 dB envelope over the speech lines (default), or by sidechain compression when the render or document sets ducking: sidechain (ratio, threshold, attack and release apply to that).",
  }, z.object({
    under: z.array(z.enum(["narration", "dialogue"])).default(["narration", "dialogue"]),
    ratio: z.number().min(1).max(20).default(8),
    threshold: z.number().min(0.001).max(1).default(0.03),
    attack: z.number().min(1).max(2000).default(20),
    release: z.number().min(10).max(5000).default(400),
  }), {});
  registerSoundDesign(registry);

  // ── exporters ──
  registry.register({
    id: "mp4", kind: "exporter", title: "MP4 video",
    description: "H.264 video with AAC audio, loudness-normalized, one file per format.",
    reads: ["assets", "presentation"],
  }, z.object({
    crf: z.number().int().min(10).max(35).default(18),
    preset: z.enum(["veryfast", "faster", "fast", "medium", "slow"]).default("medium"),
    tune: z.enum(["none", "animation", "stillimage", "film", "grain"]).default("animation").describe("x264 tune; animation suits screen recordings (sharp UI text, flat colour)"),
    profile: z.enum(["main", "high"]).default("high"),
    audioKbps: z.number().int().min(64).max(320).default(192),
    loudnessLufs: z.number().min(-30).max(-8).default(-14),
    truePeakDb: z.number().min(-6).max(0).default(-1),
    encoder: z.enum(["auto", "cpu", "libx264", "vaapi", "h264_vaapi", "nvenc", "qsv", "amf"]).default("auto")
      .describe("Video encoder: auto uses this machine's hardware encoder when a test encode proves it works (VAAPI, NVENC, Quick Sync, AMF) at a quality matched to libx264 crf 18, libx264 otherwise; cpu (or libx264) always uses libx264 with crf/preset/tune"),
    master: z.enum(["two-pass", "loudnorm", "off"]).default("two-pass").describe("two-pass: measure the mix, one gain to the target and a 4x-oversampled true-peak limiter (no pumping); loudnorm: single-pass dynamic loudnorm; off: the mix as it is, no loudness target and no limiter"),
    motionBlur: z.boolean().default(true).describe("Render the clips' motion-blur effect (a real shutter on camera moves); false renders every camera move sharp, as the live preview shows it"),
    ducking: z.enum(["envelope", "sidechain"]).default("envelope").describe("How music with the duck processor goes down under speech: envelope (default) is a smooth 14 dB gain envelope over where the speech lines are, as the bed processor ducks: no pumping in word gaps; sidechain is a compressor following the voice"),
    dialogueLufs: z.number().min(-30).max(-10).nullable().default(-18).describe("Every voice (narration lines, the person and the Assistant in a take) is measured part by part and brought to this loudness by a static gain before the mix, so they sit at one level; null leaves each source's own level"),
    dialogueMaxGainDb: z.number().min(0).max(24).default(12).describe("The most a quiet voice part is raised (a part is also held back so its true peak stays under -1 dBTP)"),
  }), {});

  registry.register({
    id: "srt", kind: "exporter", title: "SRT captions",
    description: "Caption cues as SubRip text, from the narration, the takes' spoken lines and captions typed by hand.",
    reads: ["structure", "presentation"],
  }, z.object({}), {});

  registry.register({
    id: "frames", kind: "exporter", title: "Preview frames",
    description: "PNG frames at chosen times for visual review by a person or a vision-capable agent.",
    reads: ["assets", "presentation"],
  }, z.object({ at: z.array(z.number().min(0)).min(1).max(48) }), {});

  return registry;
}

/** Sound design processors (render/AudioDesign.js): the music bed and the voice chain. */
function registerSoundDesign(registry) {
  const seconds = max => z.number().min(0).max(max);
  registry.register({
    id: "bed", kind: "audio", title: "Music bed",
    description: "Make a music track a bed: ducked under narration by a smooth gain envelope computed from where the lines are (down before the first word, back up after the last, held through short gaps), lifted at chapter cards (swell, or breath: dip before the card then swell), faded in and out. Use on music tracks instead of duck.",
  }, z.object({
    gainDb: z.number().min(-40).max(20).default(0).describe("Bed level before ducking (sound music sets it to reach -24 LUFS)"),
    duckDb: z.number().min(0).max(40).default(12).describe("How far the bed goes down under speech"),
    attack: z.number().min(0.05).max(3).default(0.35).describe("Seconds the bed takes to go down, ending when a line starts"),
    release: z.number().min(0.1).max(6).default(0.9).describe("Seconds it takes to come back after a line"),
    hold: seconds(6).default(1.2).describe("Gaps between lines shorter than this stay ducked"),
    under: z.array(z.enum(["narration", "dialogue"])).min(1).default(["narration", "dialogue"]),
    sections: z.enum(["swell", "breath", "none"]).default("swell").describe("At chapter cards (or timeline scene starts)"),
    swellDb: z.number().min(0).max(12).default(4), swellIn: z.number().min(0.2).max(4).default(1), swellOut: z.number().min(0.2).max(6).default(1.6),
    breathDb: z.number().min(0).max(40).default(14), breathLength: z.number().min(0.3).max(4).default(1.5),
    fadeIn: seconds(10).default(1.5), fadeOut: seconds(15).default(3),
  }), { design: "bed" });

  registry.register({
    id: "voice", kind: "audio", title: "Clean voice",
    description: "Narration chain: loudness-match gain (sound voice measures each line and sets gainDb), 80 Hz high-pass, a little presence, de-esser and gentle compression.",
  }, z.object({
    gainDb: z.number().min(-30).max(30).default(0), highpass: z.number().min(0).max(300).default(80),
    deess: z.number().min(0).max(1).default(0.45), presenceDb: z.number().min(-6).max(6).default(1.5), compress: z.boolean().default(true),
  }), { audio: ({ params }) => voiceFilters(params) });
}

export function createDefaultRegistry() {
  return registerBuiltins(new PluginRegistry());
}
