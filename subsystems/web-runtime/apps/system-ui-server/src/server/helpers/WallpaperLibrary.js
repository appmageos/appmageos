// The wallpapers a description can choose from, each measured once from its own pixels.
//
// Local pictures: the system backgrounds, the user's rotation folder, ~/Pictures/Wallpapers,
// ~/.local/share/backgrounds and the user's own custom picture. Online pictures: a page of the
// Wallhaven collection (the default source), searched with the description's subjects and
// measured from their thumbnails. Traits (wallpaper-traits.js) are cached per user in
// ~/.cache/appmage/wallpaper-traits.json, keyed by path + size + mtime (or URL), so a picture is
// decoded once. Everything here is async; decoding runs in an ffmpeg child process.
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { BaseClass, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { analyzePixels, chooseMatch, describeTraits, queryWords, SAMPLE_HEIGHT, SAMPLE_WIDTH, tagsFromWords } from "./wallpaper-traits.js";
import { cachedUserDirectories } from "./user-dirs.js";
import { BUNDLED_THEMES_DIR, themeFolders } from "./theme-files.js";

export const SYSTEM_WALLPAPER_DIR = "/usr/share/backgrounds";
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);
const MEASURE_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 8_000;
const CONCURRENCY = 4;
const MAX_CACHED_ONLINE = 400;
const MAX_LOCAL_PER_FOLDER = 400;

/** Runs `task` over `items` with at most `limit` running at once. */
async function eachLimited(items, limit, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next; next += 1;
      await task(items[index], index);
    }
  });
  await Promise.all(workers);
}

/** Decodes a picture (a file path or image bytes) to a small RGB24 thumbnail with ffmpeg. */
export function decodeThumbnail(source, { ffmpeg = "ffmpeg", timeoutMs = MEASURE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const input = Buffer.isBuffer(source) ? "pipe:0" : String(source);
    const child = spawn(ffmpeg, ["-nostdin", "-v", "error", "-i", input, "-vf", `scale=${SAMPLE_WIDTH}:${SAMPLE_HEIGHT}:flags=area`,
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { env: childEnvironment(), stdio: [Buffer.isBuffer(source) ? "pipe" : "ignore", "pipe", "pipe"] });
    const chunks = []; let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => { err += c; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length >= 3) resolve(out);
      else reject(new Error(`ffmpeg could not decode the picture (${code}): ${err.trim().slice(0, 200)}`));
    });
    if (Buffer.isBuffer(source)) {
      child.stdin.on("error", () => {});
      child.stdin.end(source);
    }
  });
}

export default class WallpaperLibrary extends BaseClass {
  /**
   * @param {object} appServer
   * @param {{decode?:Function, fetchImpl?:Function, systemDir?:string}} [options] decode and
   *   fetchImpl are replaceable for tests.
   */
  constructor(appServer, { decode = decodeThumbnail, fetchImpl = (...a) => fetch(...a), systemDir = SYSTEM_WALLPAPER_DIR, bundledDirs = null } = {}) {
    super(appServer);
    this.decode = decode;
    this.fetchImpl = fetchImpl;
    this.systemDir = systemDir;
    // The bundled styles' wallpaper folders (themes spec §3); read once from the theme folders.
    this.bundledDirs = bundledDirs;
    this._caches = new Map();
  }

  cacheFileFor(user) {
    if (!user?.home) return null;
    // The session's own account keeps caches in the cache tier (XDG_CACHE_HOME, set by the
    // user-dirs resolver: /var/cache/appmage/users/<uid>, No_COW), not inside the home.
    const own = process.env.XDG_CACHE_HOME && user.home === (process.env.HOME || os.homedir());
    return path.join(own ? process.env.XDG_CACHE_HOME : path.join(user.home, ".cache"), "appmage", "wallpaper-traits.json");
  }

  async loadCache(user) {
    const file = this.cacheFileFor(user) || "";
    if (!this._caches.has(file)) {
      const stored = file ? await this.readJson(file, null) : null;
      this._caches.set(file, { file, entries: new Map(Object.entries(stored?.entries || {})), dirty: false });
    }
    return this._caches.get(file);
  }

  async saveCache(cache) {
    if (!cache.file || !cache.dirty) return;
    cache.dirty = false;
    const online = [...cache.entries].filter(([key]) => /^https?:/u.test(key)).sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
    for (const [key] of online.slice(MAX_CACHED_ONLINE)) cache.entries.delete(key);
    try {
      await this.withFileLock(cache.file, () => this.writeJson(cache.file, { version: 1, entries: Object.fromEntries(cache.entries) }, { space: 0 }));
    } catch (error) {
      this.log.warn("Wallpaper traits cache could not be saved", { file: cache.file, error: error?.message });
    }
  }

  /** The folders local wallpapers come from, for this user and rotation setting. */
  folders(user, dyn = {}) {
    const home = user?.home;
    return [...new Set([
      ...(this.bundledDirs || []),
      this.systemDir,
      dyn?.folderPath,
      home && path.join(cachedUserDirectories(home).pictures, "Wallpapers"),
      home && path.join(home, ".local", "share", "backgrounds"),
    ].filter(Boolean))];
  }

  /** Local pictures (not yet measured): every image in the folders, plus `extraFiles`. */
  async listLocal(user, { dyn = {}, extraFiles = [] } = {}) {
    this.bundledDirs ||= (await themeFolders(BUNDLED_THEMES_DIR)).map(({ dir }) => path.join(dir, "wallpapers"));
    const system = new Set([this.systemDir, ...this.bundledDirs]);
    const found = new Map();
    for (const folder of this.folders(user, dyn)) {
      const names = await readdir(folder).catch(() => []);
      for (const name of names.filter((n) => IMAGE_EXTENSIONS.has(path.extname(n).toLowerCase())).slice(0, MAX_LOCAL_PER_FOLDER)) {
        const file = path.join(folder, name);
        found.set(file, { picture: file, origin: system.has(folder) ? "system" : "yours", name, tags: tagsFromWords([path.parse(name).name]) });
      }
    }
    for (const file of extraFiles) {
      if (typeof file === "string" && file.startsWith("/") && !file.startsWith("/assets/") && IMAGE_EXTENSIONS.has(path.extname(file).toLowerCase()) && !found.has(file)) {
        found.set(file, { picture: file, origin: "yours", name: path.basename(file), tags: tagsFromWords([path.parse(file).name]) });
      }
    }
    return [...found.values()];
  }

  /** A page of the online collection for the description's subjects (no measuring yet). */
  async listOnline(dyn = {}, want = null) {
    const q = [want ? queryWords(want) : "", dyn.query && !(want && queryWords(want)) ? dyn.query : ""].filter(Boolean).join(" ").trim();
    const purity = "100"; // safe for work only
    let url = `https://wallhaven.cc/api/v1/search?categories=${dyn.categories || "111"}&purity=${purity}&sorting=random`;
    if (dyn.ratios && dyn.ratios !== "all") url += `&ratios=${dyn.ratios}`;
    else if (!dyn.ratios) url += "&ratios=16x9";
    if (q) url += `&q=${encodeURIComponent(q)}`;
    try {
      const res = await this.fetchImpl(url, { headers: { "User-Agent": "AppMageOS/0.1" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) return [];
      const data = await res.json();
      return (data?.data || []).filter((item) => item?.path).map((item) => ({
        picture: item.path, thumb: item.thumbs?.small || item.thumbs?.large || item.path, origin: "online", name: item.id,
        tags: tagsFromWords([item.category || "", q]),
      }));
    } catch (error) {
      this.log.info("Online wallpapers unavailable", { error: error?.message });
      return [];
    }
  }

  /** What invalidates a cached measurement: a local file's size and mtime (URLs never change). */
  async stampOf(entry) {
    if (entry.origin === "online") return "";
    const s = await stat(entry.picture);
    return `${s.size}:${Math.round(s.mtimeMs)}`;
  }

  async measureOne(entry) {
    if (entry.origin === "online") {
      const res = await this.fetchImpl(entry.thumb || entry.picture, { headers: { "User-Agent": "AppMageOS/0.1" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return analyzePixels(await this.decode(Buffer.from(await res.arrayBuffer())));
    }
    return analyzePixels(await this.decode(entry.picture));
  }

  /** Adds `traits` and `words` to each entry, from the cache or by measuring it once. */
  async measure(entries, user) {
    const cache = await this.loadCache(user);
    await eachLimited(entries, CONCURRENCY, async (entry) => {
      try {
        const stamp = await this.stampOf(entry);
        const cached = cache.entries.get(entry.picture);
        if (cached?.traits && cached.stamp === stamp) entry.traits = cached.traits;
        else {
          entry.traits = await this.measureOne(entry);
          cache.entries.set(entry.picture, { stamp, traits: entry.traits, at: Date.now() });
          cache.dirty = true;
        }
        entry.words = describeTraits(entry.traits);
        entry.tags = [...new Set([...(entry.tags || []), ...entry.words])];
      } catch (error) {
        this.log.info("Wallpaper could not be measured", { picture: entry.picture, error: error?.message });
        entry.traits = null;
      }
    });
    await this.saveCache(cache);
    return entries;
  }

  /** Measures the local library ahead of time, so the first described change is quick. */
  async warm(user, options = {}) {
    const local = await this.listLocal(user, options);
    await this.measure(local, user);
    this.log.info("Wallpaper library measured", { pictures: local.length, measured: local.filter((e) => e.traits).length });
    return local;
  }

  /**
   * Every candidate for a description, measured and ranked.
   * @param {object} user
   * @param {object} want parseDescription() output (or null for everything)
   * @param {{dyn?:object, extraFiles?:string[], online?:boolean, current?:string|null}} options
   */
  async match(user, want, { dyn = {}, extraFiles = [], online = true, current = null } = {}) {
    const local = await this.measure(await this.listLocal(user, { dyn, extraFiles }), user);
    let remote = [];
    if (online) {
      remote = await this.measure(await this.listOnline(dyn, want), user);
      if (want && !chooseMatch([...local, ...remote], want, { current }).pick) {
        // One more page: a random page of 24 can miss a rare look ("light and green").
        remote = remote.concat(await this.measure(await this.listOnline(dyn, want), user));
      }
    }
    const candidates = [...local, ...remote];
    const chosen = want ? chooseMatch(candidates, want, { current }) : { pick: null, ranked: candidates.filter((c) => c.traits), closest: null };
    return {
      ...chosen,
      candidates,
      considered: { local: local.filter((c) => c.traits).length, online: remote.filter((c) => c.traits).length },
    };
  }
}

/** A candidate as callers see it: what it is and what it looks like. */
/**
 * A picture as the Assistant may say it: a file on this computer by its name ("appmage night silk"), never
 * its folder; a web picture as it is. "...previously /home/<user>/Pictures/Showcase/appmage-night-silk.jpg"
 * was said on camera (2026-12-10 showcase b1, s04b).
 */
export function pictureName(picture) {
  if (typeof picture !== "string" || !picture) return null;
  if (!picture.startsWith("/") && !picture.startsWith("file:")) return picture;
  const base = picture.split("/").pop() || picture;
  return base.replace(/\.[a-z0-9]{2,5}$/iu, "").replace(/[-_]+/gu, " ").trim() || base;
}

export function publicEntry(entry) {
  if (!entry) return null;
  const t = entry.traits || {};
  return {
    picture: entry.picture, origin: entry.origin, name: entry.name,
    looks: entry.words || describeTraits(entry.traits),
    tags: (entry.tags || []).filter((tag) => !(entry.words || []).includes(tag)),
    luminance: t.luminance, contrast: t.contrast, colourfulness: t.colourfulness, saturation: t.saturation,
    colours: t.colours, hues: t.hues,
    ...(entry.fit ? { met: entry.fit.met, unmet: entry.fit.unmet } : {}),
  };
}

