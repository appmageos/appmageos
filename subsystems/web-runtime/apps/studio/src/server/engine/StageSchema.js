// Stage (backdrop + device + 3D tilt) for a screen recording (STUDIO-backdrop). A clip with `stage` is shown as a
// framed window on a backdrop: the recording gets rounded corners, an optional laptop, phone or TV frame, a soft
// two-part shadow, padding, and an optional perspective tilt, slow drift or zoom, all keyframable. The whole frame is
// drawn by the stage (backdrop included), so a staged clip needs no separate background track.
//
// Pure: the schema, the presets and the geometry (`resolveStage`) are unit-tested; render/Stage.js turns a resolved
// stage into ffmpeg filters.
import { z } from "@appmage/app-sdk/server";

const ease = z.enum(["linear", "in", "out", "in-out", "back-out", "hold"]);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "a color like #19c3ff");

/** Named backdrop palettes: a base colour and four glow colours (mesh) or the stops of a gradient. */
export const PALETTES = Object.freeze({
  midnight: ["#070a18", "#2f45ff", "#00b8ff", "#7b2cff", "#0d1430"],
  aurora: ["#04131a", "#00c99a", "#1877ff", "#7a3cff", "#062a33"],
  sunset: ["#180a1c", "#ff5f6d", "#ffb36b", "#8a2be2", "#2a0f2e"],
  ember: ["#120808", "#ff6a3d", "#ffb000", "#c2185b", "#241010"],
  graphite: ["#0f1013", "#2c3038", "#454b57", "#1e2128", "#191b20"],
  daylight: ["#e9eefc", "#a8c0ff", "#ffc8e6", "#9fe7ff", "#f4f6ff"],
});

export const STAGE_MOTIONS = ["none", "drift", "tilt-in", "hero", "float", "push-in"];
export const STAGE_DEVICES = ["none", "laptop", "phone", "tv"];

export const StageKeySchema = z.object({
  t: z.number().min(0),
  tiltX: z.number().min(-60).max(60).optional().describe("degrees; positive leans the top edge away"),
  tiltY: z.number().min(-60).max(60).optional().describe("degrees; positive turns the right edge away"),
  rotate: z.number().min(-45).max(45).optional().describe("degrees, in the picture plane"),
  scale: z.number().min(0.2).max(2.5).optional(),
  x: z.number().min(-1.5).max(1.5).optional().describe("horizontal offset, fraction of the frame width"),
  y: z.number().min(-1.5).max(1.5).optional().describe("vertical offset, fraction of the frame height"),
  ease: ease.default("in-out"),
}).strict();

export const StageSchema = z.object({
  backdrop: z.object({
    kind: z.enum(["mesh", "gradient", "blur", "image", "solid"]).default("mesh")
      .describe("mesh: soft glows; gradient: linear stops; blur: the recording itself, blurred; image: an image asset; solid"),
    palette: z.enum(Object.keys(PALETTES)).default("midnight"),
    colors: z.array(color).min(2).max(5).optional().describe("overrides the palette: base first, then glows or stops"),
    image: z.string().regex(/^asset:/).optional().describe("asset:<id> of an image, for kind image"),
    blur: z.number().min(0).max(1).default(0).describe("blur of an image backdrop"),
    angle: z.number().min(-360).max(360).default(135).describe("gradient direction in degrees"),
    drift: z.boolean().default(true).describe("glows and gradients move slowly"),
    vignette: z.number().min(0).max(1).default(0.35),
  }).strict().default({}),
  padding: z.number().min(0).max(0.4).default(0.08).describe("space around the window, fraction of the frame's short side"),
  device: z.enum(STAGE_DEVICES).default("none"),
  deviceColor: z.enum(["dark", "silver"]).default("dark"),
  notch: z.boolean().default(false).describe("phone: draw a camera island over the top of the screen"),
  radius: z.number().min(0).max(0.1).optional().describe("screen corner radius, fraction of the frame's short side"),
  shadow: z.number().min(0).max(1).default(0.65).describe("shadow strength"),
  tilt: z.object({ x: z.number().min(-60).max(60).default(0), y: z.number().min(-60).max(60).default(0), z: z.number().min(-45).max(45).default(0) })
    .strict().default({}).describe("resting tilt in degrees (x: top leans away, y: right side turns away, z: in-plane rotation)"),
  motion: z.enum(STAGE_MOTIONS).default("none")
    .describe("a ready-made movement around the resting tilt: drift (slow turn), tilt-in (settles flat), hero (angled, slow turn), float, push-in"),
  perspective: z.number().min(0.8).max(8).default(2.6).describe("camera distance in window widths; smaller is a stronger perspective"),
  keys: z.array(StageKeySchema).max(200).default([]).describe("explicit keyframes; replace the motion preset"),
}).strict();

const r3 = v => Math.round(v * 1000) / 1000;
const even = v => Math.max(2, Math.round(v / 2) * 2);

/**
 * Keys of a motion preset, as offsets around the resting tilt (tiltX/tiltY/rotate add to `tilt`, scale multiplies).
 * Linear segments over the whole clip are constant-speed drifts; settle moves use the "out" ease.
 */
export function presetKeys(motion, duration) {
  const d = Math.max(duration, 0.1);
  switch (motion) {
    case "drift":
      return [{ t: 0, tiltX: 4, tiltY: -6, scale: 0.97, ease: "linear" }, { t: d, tiltX: 2, tiltY: 6, scale: 1.01, ease: "linear" }];
    case "hero":
      return [{ t: 0, tiltX: 14, tiltY: -22, rotate: 2, scale: 0.9, ease: "linear" }, { t: d, tiltX: 10, tiltY: -12, rotate: 1, scale: 0.95, ease: "linear" }];
    case "tilt-in": {
      const settle = Math.min(1.6, d * 0.6);
      return [{ t: 0, tiltX: 24, tiltY: -16, scale: 0.84, y: 0.07, ease: "out" }, { t: settle, tiltX: 0, tiltY: 0, scale: 1, y: 0, ease: "out" }];
    }
    case "push-in":
      return [{ t: 0, scale: 0.92, ease: "linear" }, { t: d, scale: 1.04, ease: "linear" }];
    case "float": {
      const keys = [];
      const step = 2.2;
      for (let t = 0, k = 0; t <= d + 1e-6; t += step, k++) {
        keys.push({ t: r3(Math.min(t, d)), tiltX: k % 2 ? 3 : 1, tiltY: k % 2 ? 2.5 : -2.5, y: k % 2 ? -0.006 : 0.006, ease: "in-out" });
      }
      if (keys.at(-1).t < d) keys.push({ ...keys.at(-1), t: r3(d) });
      return keys;
    }
    default:
      return [];
  }
}

/** Device geometry in screen widths: bezels, base and corner radii (screen size = sw x sh). */
export function deviceMetrics(device, sw, sh) {
  if (device === "laptop") {
    const side = 0.026 * sw, top = 0.036 * sw, bottom = 0.036 * sw;
    const lidW = sw + 2 * side, lidH = sh + top + bottom;
    const baseW = lidW * 1.13, baseH = 0.034 * lidW;
    return { w: baseW, h: lidH + baseH, screenX: (baseW - sw) / 2, screenY: top, lid: { x: (baseW - lidW) / 2, w: lidW, h: lidH, r: 0.024 * lidW }, base: { y: lidH, w: baseW, h: baseH }, screenRadius: 0.006 * sw };
  }
  if (device === "phone") {
    const short = Math.min(sw, sh);
    const bezel = 0.045 * short;
    const w = sw + 2 * bezel, h = sh + 2 * bezel;
    const outer = 0.16 * Math.min(w, h);
    return { w, h, screenX: bezel, screenY: bezel, outer, rim: Math.max(1.5, 0.012 * Math.min(w, h)), screenRadius: Math.max(0, outer - bezel) };
  }
  if (device === "tv") {
    // a wall screen: a thin even bezel round the panel, on a short neck and a wide low foot
    const bezel = 0.014 * sw;
    const panelW = sw + 2 * bezel, panelH = sh + 2 * bezel;
    const neck = { w: 0.07 * panelW, h: 0.05 * panelW };
    const foot = { w: 0.36 * panelW, h: 0.014 * panelW };
    return { w: panelW, h: panelH + neck.h + foot.h, screenX: bezel, screenY: bezel, panel: { w: panelW, h: panelH, r: 0.006 * panelW },
      neck: { x: (panelW - neck.w) / 2, y: panelH, ...neck }, foot: { x: (panelW - foot.w) / 2, y: panelH + neck.h, ...foot }, screenRadius: 0.002 * sw };
  }
  return { w: sw, h: sh, screenX: 0, screenY: 0, screenRadius: null };
}

/**
 * Geometry for one staged clip in one format: the screen size, the device unit and where it rests, the keyframes
 * (preset or explicit) and the resolved backdrop. `source` is the recording's pixel size (its aspect is kept).
 */
export function resolveStage(stage, { format, duration, source, problems = [], clipId = "clip" }) {
  const W = format.width, H = format.height;
  const short = Math.min(W, H);
  const aspect = source?.width > 0 && source?.height > 0 ? source.width / source.height : 16 / 9;
  const pad = stage.padding * short;
  const availW = Math.max(16, W - 2 * pad), availH = Math.max(16, H - 2 * pad);
  // device size is linear in the screen width, so the fit is one ratio
  const unit1 = deviceMetrics(stage.device, 1, 1 / aspect);
  const sw0 = Math.min(availW / unit1.w, availH / unit1.h);
  const screen = { w: even(sw0), h: even(sw0 / aspect) };
  const m = deviceMetrics(stage.device, screen.w, screen.h);
  const unit = { w: even(m.w), h: even(m.h) };
  unit.x = Math.round((W - unit.w) / 2);
  unit.y = Math.round((H - unit.h) / 2);
  const radius = stage.radius !== undefined ? Math.round(stage.radius * short) : Math.round(m.screenRadius ?? 0.014 * short);

  const base = stage.tilt ?? { x: 0, y: 0, z: 0 };
  let keys;
  if (stage.keys?.length) {
    keys = [...stage.keys].sort((a, b) => a.t - b.t).map(k => ({ ...k }));
  } else {
    keys = presetKeys(stage.motion, duration).map(k => ({
      t: k.t, ease: k.ease,
      tiltX: (k.tiltX ?? 0) + (base.x ?? 0), tiltY: (k.tiltY ?? 0) + (base.y ?? 0), rotate: (k.rotate ?? 0) + (base.z ?? 0),
      scale: k.scale ?? 1, x: k.x ?? 0, y: k.y ?? 0,
    }));
  }
  for (const k of keys) {
    if (k.t > duration + 1e-6) problems.push(`clip ${clipId}: stage key at ${k.t}s is after the clip ends (${r3(duration)}s)`);
  }
  const fallback = { tiltX: base.x ?? 0, tiltY: base.y ?? 0, rotate: base.z ?? 0, scale: 1, x: 0, y: 0 };

  const backdrop = { ...stage.backdrop };
  const palette = backdrop.colors ?? PALETTES[backdrop.palette ?? "midnight"];
  backdrop.colors = palette.map(c => c.toLowerCase());
  delete backdrop.palette;
  if (backdrop.kind === "image" && !backdrop.image) problems.push(`clip ${clipId}: an image backdrop needs backdrop.image (asset:<id>)`);

  return {
    frame: { w: W, h: H }, screen: { ...screen, radius }, unit, device: stage.device, deviceColor: stage.deviceColor,
    metrics: m, notch: stage.device === "phone" && stage.notch, shadow: stage.shadow,
    perspective: stage.perspective * unit.w, keys, fallback, backdrop,
  };
}

/** True when the stage moves or tilts at all (a still, flat stage skips the perspective pass). */
export function stageMoves(resolved) {
  const f = resolved.fallback;
  const flat = k => (k.tiltX ?? f.tiltX) === 0 && (k.tiltY ?? f.tiltY) === 0 && (k.rotate ?? f.rotate) === 0 && (k.scale ?? f.scale) === 1 && (k.x ?? f.x) === 0 && (k.y ?? f.y) === 0;
  if (resolved.keys.length) return !resolved.keys.every(flat);
  return !flat({});
}

/**
 * The compiler's hook: a media clip's `stage` (with a per-format override merged over it) resolved for this format,
 * or null. A stage positions the clip itself, so `transform` and box/opacity `keyframes` are refused with it; the
 * clip's `camera` still zooms inside the screen.
 */
export function compileStage(clip, clipOverride, { format, duration, asset, assets, problems }) {
  const raw = clipOverride?.stage ?? clip.stage;
  if (!raw) return null;
  const parsed = StageSchema.safeParse(raw);
  if (!parsed.success) {
    problems.push(...parsed.error.issues.map(i => `clip ${clip.id}: stage.${i.path.join(".")}: ${i.message}`));
    return null;
  }
  if (clip.transform || clipOverride?.transform || clip.keyframes?.length || clipOverride?.keyframes?.length) {
    problems.push(`clip ${clip.id}: a staged clip is placed by its stage; remove transform and keyframes (use stage.keys)`);
  }
  const facts = asset?.facts ?? {};
  const resolved = resolveStage(parsed.data, { format, duration, source: { width: facts.width, height: facts.height }, problems, clipId: clip.id });
  const image = resolved.backdrop.image;
  if (resolved.backdrop.kind === "image" && image) {
    const a = assets.get(image.slice(6));
    if (!a?.media || a.kind !== "image") problems.push(`clip ${clip.id}: stage backdrop ${image} is not an image asset`);
    else resolved.backdrop.media = a.media;
  }
  return resolved;
}
