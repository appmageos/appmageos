// What Studio's Home shows for one document (UI spec §2.1): its poster, its length and its last render.
// The poster is a small JPEG, made once and kept under renders/frames/: a frame of the newest finished render,
// else the picture of the document's first scene (its earliest clip showing an image or a video).
import path from "node:path";
import { readdir, stat } from "node:fs/promises";
import { readJsonSafe, writeJsonAtomic, ensureDir } from "@appmage/app-sdk/server";
import { runProcess } from "../render/MediaProbe.js";

const POSTER_WIDTH = 480;
const VISUAL = new Set(["image", "video"]);

async function mtime(file) {
  try { return (await stat(file)).mtimeMs; } catch { return null; }
}

/** Finished renders whose video is still there, newest first. */
export async function finishedRenders(dir) {
  const rendersDir = path.join(dir, "renders");
  const out = [];
  for (const name of (await readdir(rendersDir).catch(() => [])).filter(n => n.endsWith(".json"))) {
    const rec = await readJsonSafe(path.join(rendersDir, name), null);
    if (!rec?.file) continue;
    const file = path.join(dir, rec.file);
    if (await mtime(file) === null) continue;
    out.push({ ...rec, path: file });
  }
  return out.sort((a, b) => String(b.renderedAt).localeCompare(String(a.renderedAt)));
}

/** The picture of the first scene: the earliest clip on any track whose asset is an image or a video. */
export async function firstScenePicture(dir) {
  const [timeline, assets] = await Promise.all([readJsonSafe(path.join(dir, "timeline.json"), null), readJsonSafe(path.join(dir, "assets.json"), null)]);
  const byId = new Map((assets?.assets ?? []).filter(a => VISUAL.has(a.kind) && a.media).map(a => [a.id, a]));
  const clips = (timeline?.tracks ?? []).flatMap(track => track.clips ?? []).filter(clip => byId.has(clip.asset));
  if (!clips.length) return null;
  const first = clips.reduce((best, clip) => (Number(clip.at ?? 0) < Number(best.at ?? 0) ? clip : best));
  const asset = byId.get(first.asset);
  return { kind: asset.kind, path: path.join(dir, asset.media), at: typeof first.in === "number" ? first.in : 0 };
}

/** Make (or reuse) the poster for a source picture; null when ffmpeg cannot read it. */
async function poster(dir, source, { run }) {
  const sourceTime = await mtime(source.path);
  if (sourceTime === null) return null;
  const framesDir = path.join(dir, "renders", "frames");
  const out = path.join(framesDir, "poster.jpg");
  const meta = path.join(framesDir, "poster.json");
  const kept = await readJsonSafe(meta, null);
  if (kept?.source === source.path && kept.at === source.at && kept.mtimeMs === sourceTime && await mtime(out) !== null) return out;
  await ensureDir(framesDir);
  const seek = source.kind === "image" ? [] : ["-ss", Math.max(0, source.at).toFixed(3)];
  const res = await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...seek, "-i", source.path, "-frames:v", "1", "-vf", `scale=${POSTER_WIDTH}:-2`, "-q:v", "5", out]);
  if (res.code !== 0 || await mtime(out) === null) return null;
  await writeJsonAtomic(meta, { source: source.path, at: source.at, mtimeMs: sourceTime });
  return out;
}

/**
 * Home's card for one document: duration (of the newest finished render, final before draft), the last render
 * ({key, format, duration, draft, renderedAt}) and the poster's path. A poster that cannot be made is null.
 */
export async function libraryCard(dir, { run = runProcess, log } = {}) {
  const renders = await finishedRenders(dir);
  const final = renders.find(r => !r.draft) ?? renders[0] ?? null;
  const lastRender = renders[0] ? { key: renders[0].key, format: renders[0].format?.id ?? null, duration: renders[0].duration ?? null, draft: Boolean(renders[0].draft), renderedAt: renders[0].renderedAt ?? null } : null;
  let source = null;
  if (final?.duration) source = { kind: "video", path: final.path, at: Math.min(1, final.duration / 3) };
  else source = await firstScenePicture(dir).catch(() => null);
  let posterPath = null;
  if (source) {
    try { posterPath = await poster(dir, source, { run }); } catch (error) { log?.debug?.("Studio poster not made", { dir, message: error.message }); }
  }
  return { renders: renders.length, duration: final?.duration ?? null, lastRender, poster: posterPath };
}
