// The `spark` template (STUDIO-backdrop): Spark, the AppMageOS mascot, rendered offline frame by frame. The page
// (library/spark/spark-page.js) loads the desktop's own VRM, gesture animator, viseme analysis and themes straight
// from the installed apps through an import map, and draws each frame for exactly the seek time, with alpha. So a
// 3D shot of Spark needs no live desktop take: no screen capture, no dropped frames, any framing.
//
// The overlay cache key is the page HTML, so the page carries a content hash of everything it loads (the model,
// the animator, the page itself): changing any of them re-renders the shot.
import { readFile, access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "@appmage/app-sdk/server";
import { compositionPage } from "../compositions/runtime.js";
import { ANIMATION_CATEGORIES } from "../../../../../system-ui-server/src/client/core/avatar/AvatarAnimationRegistry.js";
import { AVATAR_THEMES, AVATAR_PATTERNS } from "../../../../../system-ui-server/src/client/core/avatar/AvatarThemeCatalog.js";
import { SPARK_SHOTS } from "../../library/spark/spark-timeline.js";

const APPS = new URL("../../../../../", import.meta.url);
const at = rel => new URL(rel, APPS).href;
// three and three-vrm are the desktop's own copies: under desktop-shell in the source tree, hoisted to
// system-ui-server's node_modules in an installed image. loadSparkVersion() picks the one that exists.
const LIB_ROOTS = ["desktop-shell/node_modules/", "system-ui-server/node_modules/"];
const libs = root => ({
  three: at(`${root}three/build/three.module.min.js`),
  threeDir: at(`${root}three/`),
  vrm: at(`${root}@pixiv/three-vrm/lib/three-vrm.module.min.js`),
});
export const SPARK_FILES = Object.seal({
  ...libs(LIB_ROOTS[0]),
  animator: at("desktop-shell/src/client/components/avatar/animation/AvatarProceduralAnimator.js"),
  visemes: at("desktop-shell/src/client/components/avatar/animation/AvatarVisemeTrack.js"),
  themes: at("system-ui-server/src/client/core/avatar/AvatarThemeCatalog.js"),
  timeline: at("studio/src/server/library/spark/spark-timeline.js"),
  materials: at("studio/src/server/library/spark/spark-materials.js"),
  page: at("studio/src/server/library/spark/spark-page.js"),
});
export const SPARK_MODELS = Object.freeze({
  spark: at("desktop-shell/assets/avatar/models/AppMage_Spark_v2.vrm"),
  halo: at("desktop-shell/assets/avatar/models/AppMage_Halo.vrm"),
});

/** Every animation the catalogue lists, with its length (the agent-facing names; the animator resolves aliases). */
export const SPARK_GESTURES = Object.freeze(Object.fromEntries(Object.values(ANIMATION_CATEGORIES).flatMap(c => c.items.map(i => [i.id, i.duration]))));
const IDLES = ANIMATION_CATEGORIES.idles.items.map(i => i.id);
export const SPARK_EMOTIONS = ["neutral", "happy", "joy", "sad", "angry", "surprised", "relaxed", "excited", "thinking", "sleepy", "hearteyes", "evilgrin", "frustrated"];
const THEMES = AVATAR_THEMES.map(t => t.id);
const PATTERNS = AVATAR_PATTERNS.map(p => p.id);
// Spark as the desktop shows it by default (system-ui-server defaults/ai.json avatar): the catalogue's default theme
// and no decals. Without a pattern every decal material stayed visible and Spark rendered striped.
export const SPARK_DEFAULT_THEME = (AVATAR_THEMES.find(t => t.isDefault) ?? AVATAR_THEMES[0]).id;
export const SPARK_DEFAULT_PATTERN = "clean";

let version = "unversioned";
/** Content hash of the page, its modules and the models; call once before rendering (StudioService.initialize). */
export async function loadSparkVersion() {
  for (const root of LIB_ROOTS) {
    const found = libs(root);
    try { await access(fileURLToPath(found.three)); await access(fileURLToPath(found.vrm)); Object.assign(SPARK_FILES, found); break; } catch { /* next root */ }
  }
  const hash = createHash("sha256");
  for (const url of [...Object.values(SPARK_FILES).filter(u => !u.endsWith("/")), ...Object.values(SPARK_MODELS)]) {
    try { hash.update(url).update(await readFile(fileURLToPath(url))); } catch { hash.update(`${url}:missing`); }
  }
  version = hash.digest("hex").slice(0, 16);
  return version;
}

const sec = z.number().min(0).max(36000);
export const SparkParamsSchema = z.object({
  model: z.enum(Object.keys(SPARK_MODELS)).default("spark"),
  theme: z.enum(THEMES).default(SPARK_DEFAULT_THEME).describe("avatar colour theme (default: the desktop's)"),
  pattern: z.enum(PATTERNS).default(SPARK_DEFAULT_PATTERN).describe("decal pattern (default clean: none, as on the desktop)"),
  idle: z.enum(IDLES).default("idle_natural").describe("resting animation between gestures"),
  gestures: z.array(z.object({
    t: sec, name: z.enum(Object.keys(SPARK_GESTURES)), duration: z.number().min(0.2).max(30).optional(),
  }).strict()).max(200).default([]).describe("gestures at clip times; each eases in and out of the idle"),
  emotions: z.array(z.object({ t: sec, name: z.enum(SPARK_EMOTIONS), weight: z.number().min(0).max(1).default(1) }).strict())
    .max(200).default([]).describe("face from that time on, cross-faded"),
  voice: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional().describe("asset id of the line Spark says: its lips follow it"),
  voiceAt: z.number().min(0).max(36000).default(0).describe("clip time the voice line starts"),
  talk: z.boolean().default(true).describe("conversational arm movement while speaking"),
  shot: z.enum(SPARK_SHOTS).default("medium"),
  x: z.number().min(-0.5).max(1.5).default(0.5).describe("where Spark stands across the frame (0 left, 1 right)"),
  orbit: z.number().min(-180).max(180).default(0).describe("camera angle around Spark in degrees (positive: from Spark's left)"),
  height: z.number().min(-45).max(60).default(6).describe("camera elevation in degrees"),
  camera: z.array(z.object({
    t: sec, shot: z.enum(SPARK_SHOTS).optional(), x: z.number().min(-0.5).max(1.5).optional(), orbit: z.number().min(-180).max(180).optional(),
    height: z.number().min(-45).max(60).optional(), dolly: z.number().min(0.3).max(3).optional().describe("framing multiplier (smaller: closer)"),
    ease: z.enum(["linear", "in", "out", "in-out", "hold"]).default("in-out"),
  }).strict()).max(200).default([]).describe("camera keys: dolly-in, orbit, reframe"),
  shadow: z.boolean().default(true).describe("soft contact shadow under Spark"),
  blinkSeed: z.number().int().min(1).max(1e9).default(7),
  quality: z.number().min(1).max(3).default(2).describe("supersampling (1 fast draft, 2 final)"),
});

export function sparkPage({ params, width, height, duration, locale, fps = 30, assets = {} }) {
  const config = {
    model: SPARK_MODELS[params.model], theme: params.theme, pattern: params.pattern ?? SPARK_DEFAULT_PATTERN, fov: 28, supersample: params.quality, durations: SPARK_GESTURES, version,
  };
  const imports = {
    three: SPARK_FILES.three, "three/": SPARK_FILES.threeDir, "@pixiv/three-vrm": SPARK_FILES.vrm,
    "spark/animator": SPARK_FILES.animator, "spark/visemes": SPARK_FILES.visemes, "spark/themes": SPARK_FILES.themes, "spark/timeline": SPARK_FILES.timeline, "spark/materials": SPARK_FILES.materials,
  };
  const json = v => JSON.stringify(v).replace(/</g, "\\u003c");
  const page = compositionPage({
    width, height, locale, params,
    css: "#spark { position: absolute; inset: 0; width: 100%; height: 100%; }",
    body: `<canvas id="spark"></canvas>
<script>window.__SPARK__ = ${json(config)};</script>
<script type="importmap">${json({ imports })}</script>
<script type="module" src="${SPARK_FILES.page}"></script>`,
  });
  // compositionPage gives the runtime params but not the frame or asset map (library templates get them from
  // wrapComposition); add them in the same place
  const frame = { width, height, fps, duration, locale };
  return page.replace("<script>window.__STUDIO_PARAMS__", `<script>window.__STUDIO_FRAME__ = ${json(frame)}; window.__STUDIO_ASSETS__ = ${json(assets)};</script>\n<script>window.__STUDIO_PARAMS__`);
}

export function registerSpark(registry) {
  registry.register({
    id: "spark", kind: "template", title: "Spark (3D mascot, rendered offline)",
    description: "Spark rendered frame by frame with alpha: gestures, emotions and lip sync to a voice asset at clip times, "
      + "camera framing (close-up, medium, full, wide) with orbit and dolly keys. Put it on a composition track over a take or a backdrop.",
  }, SparkParamsSchema, {
    defaultDuration: 6,
    html: ({ params, width, height, duration, locale, fps = 30, assets = {} }) =>
      sparkPage({ params, width, height, duration, locale, fps, assets }),
  });
}
