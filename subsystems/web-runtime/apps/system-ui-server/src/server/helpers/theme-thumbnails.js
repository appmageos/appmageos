// Small pictures of a theme's wallpapers for pickers (themes spec §3.1).
//
// The wallpapers are full-size (up to 3840 px). A picker tile is about 114 x 60 CSS pixels and
// the Background preview 320 x 180, so showing the full pictures there made WebKit fetch ~10 MB
// and decode 30 4K pictures at once (seconds of jank). Each picture gets one derivative, at most
// THUMB_WIDTH pixels wide, WebP:
//   - bundled themes ship theirs in <theme>/thumbs/ (made by `just theme-thumbs`; index.json records
//     each source's sha256, and a test fails when a picture changed without a new thumbnail), so
//     the first open after boot (the live session too) costs nothing;
//   - any other theme's are made once by an ffmpeg child process (never on the event loop) and
//     kept in the person's cache, keyed by the source's path, size and modification time.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { userCacheHome } from "./user-data-paths.js";
import { sendPicture } from "./default-wallpaper.js";
import { childEnvironment } from "../../../../user-session-server/src/runtime-kit/ChildEnvironment.js";

/** The derivative's width in pixels (2x the 320 px preview; the height keeps the aspect). */
export const THUMB_WIDTH = 640;
/** A derivative larger than this is a bug in the encoder settings (perf guard, tests). */
export const THUMB_MAX_BYTES = 96 * 1024;
const MAKE_TIMEOUT_MS = 20_000;
/** A bundled theme's shipped thumbnails: <theme>/thumbs/<name>.webp, listed in this index. */
export const SHIPPED_THUMBS_DIR = "thumbs";
export const SHIPPED_THUMBS_INDEX = "thumbs/index.json";

/** The shipped thumbnail's path (inside the theme folder) for a manifest picture path. */
export function shippedThumbRel(rel) {
  return `${SHIPPED_THUMBS_DIR}/${path.posix.basename(rel).replace(/\.[^.]+$/u, "")}.webp`;
}

/** A bundled theme's shipped thumbnail index: { rel: { thumb, source } }, {} when none. */
export async function readShippedThumbs(dir) {
  try {
    const index = JSON.parse(await readFile(path.join(dir, SHIPPED_THUMBS_INDEX), "utf8"));
    return index?.width === THUMB_WIDTH && index.items && typeof index.items === "object" ? index.items : {};
  } catch {
    return {};
  }
}

/** A file's sha256 (streamed). */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Makes (or, with { check: true }, only checks) a bundled theme's shipped thumbnails for its
 * pictures `rels`. Returns the problems found ([] when every picture has a fresh, small one).
 */
export async function syncShippedThumbs(dir, rels, { check = false, make = makeThumbnail } = {}) {
  const problems = [];
  const current = await readShippedThumbs(dir);
  const items = {};
  for (const rel of [...new Set(rels)].sort()) {
    const source = await sha256File(path.join(dir, rel));
    const thumb = shippedThumbRel(rel);
    if (Object.values(items).some((entry) => entry.thumb === thumb)) { problems.push(`${rel}: another picture has the same thumbnail name ${thumb}`); continue; }
    const have = current[rel];
    const info = await stat(path.join(dir, thumb)).catch(() => null);
    const fresh = have?.thumb === thumb && have.source === source && info?.isFile() && info.size <= THUMB_MAX_BYTES;
    if (!fresh) {
      if (check) { problems.push(`${rel}: no fresh thumbnail (run \`just theme-thumbs\`)`); continue; }
      await mkdir(path.join(dir, SHIPPED_THUMBS_DIR), { recursive: true });
      await make(path.join(dir, rel), path.join(dir, thumb));
      const size = (await stat(path.join(dir, thumb))).size;
      if (size > THUMB_MAX_BYTES) problems.push(`${rel}: thumbnail is ${size} bytes (cap ${THUMB_MAX_BYTES})`);
    }
    items[rel] = { thumb, source };
  }
  const extra = Object.keys(current).filter((rel) => !items[rel]);
  if (check && extra.length) problems.push(`index lists pictures the theme no longer has: ${extra.join(", ")}`);
  const wanted = new Set(Object.values(items).map((entry) => path.posix.basename(entry.thumb)));
  for (const name of (await readdir(path.join(dir, SHIPPED_THUMBS_DIR)).catch(() => [])).filter((n) => n.endsWith(".webp") && !wanted.has(n))) {
    if (check) problems.push(`${SHIPPED_THUMBS_DIR}/${name}: no picture uses it`);
    else await rm(path.join(dir, SHIPPED_THUMBS_DIR, name), { force: true });
  }
  if (!check) await writeFile(path.join(dir, SHIPPED_THUMBS_INDEX), `${JSON.stringify({ width: THUMB_WIDTH, items }, null, 2)}\n`);
  return problems;
}
const MAX_PARALLEL = 2;

/**
 * The screen-sized copies the desktop shows (themes spec §4.1): the smallest of these at least as
 * wide as the output, so a 1080p screen decodes a 1920 px picture, not the 3840 px original.
 * Wider outputs get the original.
 */
export const SCREEN_WIDTHS = Object.freeze([1280, 1920, 2560]);

/** Where generated derivatives live: <cache>/appmage/theme-thumbs/<theme id>/ (screen copies: theme-screens/<width>/). */
export function thumbCacheRoot(env = process.env, subdir = "theme-thumbs") {
  // protected-place: "theme-thumbs" or "theme-screens/<width>" only, both open stores
  return path.join(userCacheHome(env), "appmage", ...subdir.split("/"));
}

/** The derivative's file for a source picture with this stat (a changed source gets a new name). */
export function thumbFileFor(root, themeId, rel, info, width = THUMB_WIDTH) {
  const key = createHash("sha256").update(`${rel}\0${info.size}\0${Math.trunc(info.mtimeMs)}\0${width}`).digest("hex").slice(0, 24);
  return path.join(root, themeId, `${key}.webp`);
}

/** A version token for a file (size + mtime), used in URLs so they can be cached for good. */
export function fileVersion(info) {
  return `${info.size.toString(36)}-${Math.trunc(info.mtimeMs).toString(36)}`;
}

/** Makes one derivative with ffmpeg at low priority: temp file, then rename (never a half file). */
export function makeThumbnail(source, dest, { ffmpeg = "ffmpeg", timeoutMs = MAKE_TIMEOUT_MS, width = THUMB_WIDTH, quality = 72 } = {}) {
  const temp = `${dest}.${process.pid}.${Date.now()}.part`;
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ["-nostdin", "-v", "error", "-y", "-i", source,
      "-vf", `scale='min(${width},iw)':-2:flags=lanczos`, "-frames:v", "1",
      "-c:v", "libwebp", "-quality", String(quality), "-compression_level", "4", "-f", "webp", temp],
    { env: childEnvironment(), stdio: ["ignore", "ignore", "pipe"] });
    try { os.setPriority(child.pid, 15); } catch { /* best effort */ }
    let err = "";
    child.stderr.on("data", (chunk) => { if (err.length < 2000) err += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg could not make the thumbnail (${code}): ${err.trim().slice(0, 200)}`));
    });
  }).then(async () => {
    await rename(temp, dest);
    return dest;
  }, async (error) => {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  });
}

/**
 * Hands out derivatives: an existing one at once, else makes it (at most MAX_PARALLEL ffmpeg
 * processes, one job per file however many requests ask for it).
 */
export class ThumbnailStore {
  constructor({ root = null, make = makeThumbnail, parallel = MAX_PARALLEL, width = THUMB_WIDTH, quality = 72, subdir = "theme-thumbs" } = {}) {
    this.rootOverride = root;
    this.width = width;
    this.quality = quality;
    this.subdir = subdir;
    this.make = make;
    this.parallel = parallel;
    this.inflight = new Map();
    this.queue = [];
    this.running = 0;
  }

  root() {
    return this.rootOverride || thumbCacheRoot(process.env, this.subdir);
  }

  /** The derivative of `source` (theme `themeId`, manifest path `rel`), made if needed; null on failure. */
  async thumbnail(themeId, rel, source) {
    const info = await stat(source).catch(() => null);
    if (!info?.isFile()) return null;
    const dest = thumbFileFor(this.root(), themeId, rel, info, this.width);
    if ((await stat(dest).catch(() => null))?.isFile()) return dest;
    if (!this.inflight.has(dest)) {
      const job = this.schedule(async () => {
        await mkdir(path.dirname(dest), { recursive: true });
        return this.make(source, dest, { width: this.width, quality: this.quality });
      }).finally(() => this.inflight.delete(dest));
      this.inflight.set(dest, job);
    }
    return this.inflight.get(dest).then(() => dest, () => null);
  }

  /** Forget a theme's derivatives (theme removed or replaced). */
  async forget(themeId) {
    if (!themeId || /[/\\]|^\.\.?$/u.test(themeId)) return;
    await rm(path.join(this.root(), themeId), { recursive: true, force: true }).catch(() => {});
  }

  schedule(task) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this.pump();
    });
  }

  pump() {
    while (this.running < this.parallel && this.queue.length) {
      const { task, resolve, reject } = this.queue.shift();
      this.running += 1;
      Promise.resolve().then(task).then(resolve, reject).finally(() => {
        this.running -= 1;
        this.pump();
      });
    }
  }
}

/**
 * The /assets/themes/:id/:rel(*) route (OSDesktopInitService): a theme's own files, only paths its
 * manifest names (themes spec §3). `?thumb=1` sends the small picture (the full one if it cannot
 * be made); a versioned URL (`?v=`, it changes with the file) is cached for good.
 */
export function themeAssetHandler(getThemes) {
  return async (req, res) => {
    const themes = await Promise.resolve().then(getThemes).catch(() => null);
    let id = "", rel = "";
    try { id = decodeURIComponent(req.params?.id || ""); rel = decodeURIComponent(req.params?.rel || ""); } catch { /* not found */ }
    const file = id && rel ? await themes?.themeAssetFile?.(id, rel).catch(() => null) : null;
    if (!file) return res.status(404).send("Not found");
    const thumb = req.query?.thumb === "1" ? await themes.themeThumbnailFile?.(id, rel).catch(() => null) : null;
    // `?w=<width>` (one of SCREEN_WIDTHS): the screen-sized copy the desktop shows (spec §4.1).
    const width = Number(req.query?.w);
    const screen = !thumb && SCREEN_WIDTHS.includes(width) ? await themes.themeScreenFile?.(id, rel, width).catch(() => null) : null;
    res.set("Cache-Control", req.query?.v ? "public, max-age=31536000, immutable" : "public, max-age=3600");
    return sendPicture(res, thumb || screen || file);
  };
}
