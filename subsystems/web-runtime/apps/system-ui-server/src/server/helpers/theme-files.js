// Where themes live and what their files are (project/docs/architecture/specs/themes.md §3).
//
// The bundled themes are folders under defaults/themes/<id>/ (theme.json + wallpapers/ + sounds/),
// shipped with this app in the image and updated by `just sync -a`; that folder is the only bundled
// location. defaults/themes-store/<id>/ holds the manifests of the themes that moved to the App
// Store: never listed or offered, only read to keep a person's current style working (§6).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { open, readFile, readdir } from "node:fs/promises";

const here = path.dirname(fileURLToPath(import.meta.url));
/** The bundled themes (the image's own). */
export const BUNDLED_THEMES_DIR = path.resolve(here, "..", "defaults", "themes");
/** The manifests of the themes that moved to the App Store (migration only). */
export const STORE_THEMES_DIR = path.resolve(here, "..", "defaults", "themes-store");
/** A theme folder's manifest file name. */
export const THEME_MANIFEST = "theme.json";

/** A file's media type from its first bytes (never its name): pictures and sounds, else null. */
export async function mediaType(file) {
  let handle;
  try {
    handle = await open(file, "r");
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(12), 0, 12, 0);
    return mediaTypeOf(buffer.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The media type of a file's first 12 bytes. */
export function mediaTypeOf(head) {
  if (head.length < 4) return null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (head.toString("latin1", 4, 12) === "ftypavif") return "image/avif";
  if (head.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (head.toString("latin1", 0, 4) === "OggS") return "audio/ogg";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WAVE") return "audio/wav";
  return null;
}

/** A theme folder's manifest, or null. */
export async function readThemeManifest(dir) {
  try {
    return JSON.parse(await readFile(path.join(dir, THEME_MANIFEST), "utf8"));
  } catch {
    return null;
  }
}

/** The theme folders in a directory: [{ dir, theme }] (folders without a valid manifest are skipped). */
export async function themeFolders(root) {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const theme = await readThemeManifest(dir);
    if (theme?.id === entry.name) out.push({ dir, theme });
  }
  return out;
}

/** The wallpaper kinds a theme may carry: its own pictures, or an online provider (themes spec §2, §4.1). */
export const WALLPAPER_KINDS = Object.freeze(["images", "provider"]);
/** The online providers a theme may name (the same sources Settings › Background offers). */
export const PROVIDER_SOURCES = Object.freeze(["bing", "nasa", "wallhaven", "picsum"]);

/**
 * The theme's wallpaper items (manifest v2 `wallpaper.items`), [] for a v1 theme. A provider theme
 * may carry items too: its offline pictures.
 */
export function wallpaperItems(theme) {
  const items = WALLPAPER_KINDS.includes(theme?.wallpaper?.kind) && Array.isArray(theme.wallpaper.items) ? theme.wallpaper.items : [];
  return items.filter((item) => item && typeof item.id === "string" && typeof item.file === "string");
}

/** The theme's online provider config ({source, query?}), or null when it carries only pictures. */
export function themeProvider(theme) {
  const wp = theme?.wallpaper;
  const provider = wp?.kind === "provider" && wp.provider && typeof wp.provider === "object" ? wp.provider : null;
  return provider && PROVIDER_SOURCES.includes(provider.source) ? { ...provider } : null;
}

// Theme rotation intervals (themes spec §4.1): pictures the theme carries change at most every
// 5 minutes; an online provider at most once a day (one download a day, the same floor Settings
// keeps for online sources). Both at least once a week.
export const MINUTE_MS = 60_000;
export const LOCAL_ROTATION_MIN_MS = 5 * MINUTE_MS;
export const ONLINE_ROTATION_MIN_MS = 24 * 60 * MINUTE_MS;
export const ROTATION_MAX_MS = 7 * 24 * 60 * MINUTE_MS;
/** The OS default when the theme names no interval: 30 minutes (a slideshow's usual pace). */
export const DEFAULT_THEME_ROTATION_MS = 30 * MINUTE_MS;

/** The interval bounds for pictures (local) or an online provider. */
export function rotationBounds(online = false) {
  return { min: online ? ONLINE_ROTATION_MIN_MS : LOCAL_ROTATION_MIN_MS, max: ROTATION_MAX_MS };
}

/**
 * The theme's own interval (`wallpaper.intervalMinutes`), clamped to the bounds:
 * { ms, minutes, clamped } or null when the theme names none.
 */
export function themeInterval(theme) {
  const minutes = theme?.wallpaper?.intervalMinutes;
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return null;
  const { min, max } = rotationBounds(Boolean(themeProvider(theme)));
  const ms = Math.min(max, Math.max(min, Math.round(minutes * MINUTE_MS)));
  return { ms, minutes, clamped: ms !== Math.round(minutes * MINUTE_MS) };
}

/**
 * The pictures "Follow theme" cycles in a mode (themes spec §4.1), in manifest order: each item's
 * light/dark variant when it has a pair, else its still when its `tone` suits the mode (an item
 * without a tone suits both). A file appears once. When nothing suits the mode, every picture
 * (never a blank desktop). [{ item, rel }]
 */
export function cycleItems(theme, mode) {
  const items = wallpaperItems(theme);
  const dark = mode !== "light";
  const pick = (strict) => {
    const out = [];
    const seen = new Set();
    for (const item of items) {
      const paired = typeof item.light === "string" && typeof item.dark === "string";
      const suits = paired || !item.tone || item.tone === (dark ? "dark" : "light");
      if (strict && !suits) continue;
      const rel = itemFile(item, dark ? "dark" : "light");
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      out.push({ item, rel });
    }
    return out;
  };
  const suited = pick(true);
  return suited.length ? suited : pick(false);
}

/** The file of one wallpaper item for a mode: its light/dark variant, else its still. */
export function itemFile(item, mode) {
  const variant = mode === "light" || mode === "dark" ? item?.[mode] : null;
  return typeof variant === "string" && variant ? variant : item?.file || null;
}

/** Every file a theme's manifest names: [{ rel, kind: "picture"|"sound", event? }]. */
export function themeFiles(theme) {
  const files = [];
  for (const item of wallpaperItems(theme)) {
    for (const key of ["file", "light", "dark"]) if (typeof item[key] === "string" && item[key]) files.push({ rel: item[key], kind: "picture" });
  }
  if (theme?.sounds && typeof theme.sounds === "object" && !Array.isArray(theme.sounds)) {
    for (const [event, rel] of Object.entries(theme.sounds)) if (typeof rel === "string" && rel) files.push({ rel, kind: "sound", event });
  }
  const seen = new Set();
  return files.filter((f) => (seen.has(f.rel) ? false : seen.add(f.rel)));
}
