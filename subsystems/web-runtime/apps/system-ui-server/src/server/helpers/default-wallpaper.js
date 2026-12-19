// The default wallpaper: our own picture, shipped in the image, shown with no network at all
// (live session, greeter, lock screen and desktop). No default ever points at a remote host.
//
// One home (themes spec §4): the default picture is the FIRST item of the default theme's
// wallpaper set (defaults/themes/<DEFAULT_THEME_ID>/theme.json). To change the default, reorder
// that list; there is no second copy of the file. Older images only have the flat default.jpg/png.
import path from "node:path";
import { access } from "node:fs/promises";
import { DEFAULT_THEME_ID } from "../../client/core/ThemeUx.js";
import { BUNDLED_THEMES_DIR, itemFile, mediaType, readThemeManifest, wallpaperItems } from "./theme-files.js";

/** The local URL every surface asks for when nothing else is set; served from the bundled file. */
export const DEFAULT_WALLPAPER_URL = "/assets/wallpaper.jpg";

/** The default theme's default picture (absolute path), or null. `mode` picks a light/dark variant. */
export async function defaultThemeWallpaperFile({ themesDir = BUNDLED_THEMES_DIR, mode = null } = {}) {
  const dir = path.join(themesDir, DEFAULT_THEME_ID);
  const first = wallpaperItems(await readThemeManifest(dir))[0];
  const rel = first && itemFile(first, mode);
  return rel ? path.join(dir, rel) : null;
}

/** The bundled files the default URL may serve, best first. */
export async function bundledWallpaperCandidates(appRoot = "", { themesDir } = {}) {
  return [
    await defaultThemeWallpaperFile({ themesDir }),
    "/usr/share/backgrounds/default.jpg",
    "/usr/share/backgrounds/default.png",
    appRoot && path.join(appRoot, "src/client/assets/wallpaper.jpg"),
  ].filter(Boolean);
}

/** The first bundled wallpaper file that exists, or null. Never touches the network. */
export async function bundledWallpaperFile(appRoot = "", candidates = null) {
  for (const file of candidates || await bundledWallpaperCandidates(appRoot)) {
    try {
      await access(file);
      return file;
    } catch { /* next */ }
  }
  return null;
}

/** Whether a file exists (async; the file routes never block the event loop). */
export async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * A picture's real type from its first bytes. The cached "current-*-wallpaper.jpg" keeps one
 * name whatever was saved into it (a PNG or WebP too), so its extension says nothing.
 */
export async function pictureType(file) {
  const type = await mediaType(file);
  return type?.startsWith("image/") ? type : null;
}

/** Sends a file with its real Content-Type (sendFile would guess from the name). */
export async function sendPicture(res, file) {
  const type = await mediaType(file);
  if (type) res.set("Content-Type", type);
  return res.sendFile(file);
}
