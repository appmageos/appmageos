import { fileKey } from "../helpers/file-key.js";
import { changeDesktopAsset, readDesktopAsset } from "../creations/DesktopAssets.js";
import { BaseService, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { access, copyFile, lstat, readdir, readFile, mkdir, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_THEME_ID } from "../../client/core/ThemeUx.js";
import { parseColor, contrastRatio } from "../../client/appearance/IconContrast.js";
import { BUNDLED_THEMES_DIR, PROVIDER_SOURCES, STORE_THEMES_DIR, WALLPAPER_KINDS, cycleItems, itemFile, mediaType, rotationBounds, themeFiles, themeFolders, themeInterval, themeProvider, wallpaperItems } from "../helpers/theme-files.js";
import { userDataHome } from "../helpers/user-data-paths.js";
import { recoverFolders, replaceFolder } from "../helpers/replace-folder.js";
import { keptAnyway } from "../helpers/settings-apply.js";
import { SCREEN_WIDTHS, ThumbnailStore, fileVersion, readShippedThumbs, shippedThumbRel } from "../helpers/theme-thumbnails.js";

// Themes: project/docs/architecture/specs/themes.md (manifest v2 §2, where themes live §3,
// wallpaper follows the style §4, sounds §5, the themes that moved to the Store §6).

// A theme someone (or the Assistant) writes must be readable before it is installed.
export const REQUIRED_THEME_TOKENS = ["--os-surface-0", "--os-surface-1", "--os-text-primary", "--os-text-secondary", "--os-accent-default"];
/** Not one that ends like the folders replaceFolder() uses beside a theme's own (isPassing). */
export const THEME_ID = /^(?!.*\.(?:replaced|installing|part)$)[a-z0-9][a-z0-9.-]{1,63}$/u;
const MAX_THEME_BYTES = 256 * 1024;
/** How long a checked scan is trusted without looking at the folders again (spec §3.1). */
const SCAN_FRESH_MS = 1000;

/** Limits for the files a theme carries (spec §2.1). */
export const THEME_FILE_LIMITS = Object.freeze({
  picture: 12 * 1024 * 1024,
  sound: 1024 * 1024,
  ringtone: 4 * 1024 * 1024,
  total: 48 * 1024 * 1024,
  wallpapers: 32,
});
const PICTURE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
const SOUND_TYPES = new Set(["audio/ogg", "audio/wav"]);
const RINGTONE_EVENTS = new Set(["phone-incoming-call"]);
const REL_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const EVENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const LANG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/u;
/** Reserved in the manifest, not built yet (spec §2.2). */
const RESERVED_WALLPAPER_KINDS = new Set(["dynamic"]);
const RESERVED_WALLPAPER_MODES = new Set(["time-of-day"]);
/**
 * "slideshow": Follow theme cycles the set (themes spec §4.1). "single" was the only value before
 * 2026-12-17, so themes written then say it without choosing it; it is read as "slideshow".
 */
const WALLPAPER_MODES = new Set(["slideshow", "single"]);
/**
 * freedesktop Sound Naming names a theme may map; anything else starts with "appmage-".
 * https://specifications.freedesktop.org/sound-naming/latest
 */
export const SOUND_EVENTS = Object.freeze([
  "alarm-clock-elapsed", "audio-channel-front-center", "audio-test-signal", "audio-volume-change", "battery-caution", "battery-full",
  "battery-low", "bell", "bell-terminal", "bell-window-system", "camera-focus", "camera-shutter", "complete-copy", "complete-download",
  "complete-media-burn", "complete-media-format", "complete-media-rip", "complete-scan", "count-down", "desktop-login",
  "desktop-logout", "desktop-screen-lock", "desktop-screen-unlock", "device-added", "device-added-audio", "device-added-media",
  "device-removed", "device-removed-audio", "device-removed-media", "dialog-error", "dialog-information", "dialog-ok",
  "dialog-question", "dialog-warning", "item-deleted", "item-selected", "message", "message-new-email", "message-new-instant",
  "message-sent-email", "message-sent-instant", "network-connectivity-established", "network-connectivity-lost",
  "network-connectivity-error", "phone-failure", "phone-hangup", "phone-incoming-call", "phone-outgoing-busy",
  "phone-outgoing-calling", "power-plug", "power-unplug", "screen-capture", "service-login", "service-logout",
  "software-update-available", "software-update-urgent", "suspend-error", "suspend-resume", "suspend-start", "system-bootup",
  "system-ready", "system-shutdown", "theme-demo", "trash-empty", "window-attention", "window-close", "window-new",
]);
const KNOWN_EVENTS = new Set(SOUND_EVENTS);
/** A freedesktop name, or a more general one (its leading segments, as lookup falls back to). */
const knownEvent = (event) => KNOWN_EVENTS.has(event) || SOUND_EVENTS.some((name) => name.startsWith(`${event}-`));

/** The colour as seen: a translucent colour over the mode's base surface. */
function seen(value, base) {
  const c = parseColor(value);
  if (!c) return null;
  const under = base || [255, 255, 255, 1];
  return [0, 1, 2].map((i) => c[i] * c[3] + under[i] * (1 - c[3])).concat(1);
}

const relPathOk = (value) => typeof value === "string" && value.length <= 200 && REL_PATH.test(value);

/** Manifest v2 fields (spec §2.1): wallpaper, sounds, i18n. Adds to errors/warnings. */
function checkThemeV2(theme, errors, warnings) {
  if (theme.schemaVersion !== undefined && ![1, 2].includes(theme.schemaVersion)) errors.push("schemaVersion: 1 or 2.");
  const wp = theme.wallpaper;
  if (wp !== undefined) {
    if (!wp || typeof wp !== "object" || Array.isArray(wp)) errors.push("wallpaper: an object {kind, items}.");
    else if (RESERVED_WALLPAPER_KINDS.has(wp.kind)) errors.push(`wallpaper.kind: "${wp.kind}" is not available yet; use "images" with at least one picture.`);
    else if (!WALLPAPER_KINDS.includes(wp.kind)) errors.push('wallpaper.kind: "images" (the theme\'s pictures) or "provider" (an online source).');
    else {
      const provider = wp.kind === "provider";
      if (wp.mode !== undefined && RESERVED_WALLPAPER_MODES.has(wp.mode)) errors.push(`wallpaper.mode: "${wp.mode}" is not available yet; use "slideshow" or "single".`);
      else if (wp.mode !== undefined && !WALLPAPER_MODES.has(wp.mode)) errors.push('wallpaper.mode: "slideshow" or "single".');
      if (provider) {
        const p = wp.provider;
        if (!p || typeof p !== "object" || Array.isArray(p)) errors.push("wallpaper.provider: an object {source}.");
        else {
          if (!PROVIDER_SOURCES.includes(p.source)) errors.push(`wallpaper.provider.source: one of ${PROVIDER_SOURCES.join(", ")}.`);
          if (p.query !== undefined && (typeof p.query !== "string" || p.query.length > 100)) errors.push("wallpaper.provider.query: words to search for (at most 100 characters).");
        }
      }
      if (wp.intervalMinutes !== undefined) {
        if (typeof wp.intervalMinutes !== "number" || !Number.isFinite(wp.intervalMinutes) || wp.intervalMinutes <= 0) errors.push("wallpaper.intervalMinutes: a number of minutes.");
        else {
          const { min, max } = rotationBounds(provider);
          const ms = wp.intervalMinutes * 60_000;
          if (ms < min || ms > max) warnings.push(`wallpaper.intervalMinutes: ${wp.intervalMinutes} is outside ${min / 60_000}-${max / 60_000} minutes${provider ? " for an online provider" : ""}; it is used as ${Math.min(max, Math.max(min, ms)) / 60_000}.`);
        }
      }
      const items = Array.isArray(wp.items) ? wp.items : null;
      if (!provider && (!items || !items.length)) errors.push("wallpaper.items: at least one picture; the first is the style's default.");
      else if (wp.items !== undefined && !items) errors.push("wallpaper.items: a list of pictures.");
      else if (items && items.length > THEME_FILE_LIMITS.wallpapers) errors.push(`wallpaper.items: at most ${THEME_FILE_LIMITS.wallpapers} pictures.`);
      else if (items) {
        const ids = new Set();
        items.forEach((item, i) => {
          const at = `wallpaper.items[${i}]`;
          if (!item || typeof item !== "object" || Array.isArray(item)) { errors.push(`${at}: an object {id, name, file}.`); return; }
          if (!ITEM_ID.test(String(item.id || ""))) errors.push(`${at}.id: lowercase letters, digits and dashes.`);
          else if (ids.has(item.id)) errors.push(`${at}.id: "${item.id}" is used twice.`);
          else ids.add(item.id);
          if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 64) errors.push(`${at}.name: a display name (1-64 characters).`);
          if (!relPathOk(item.file)) errors.push(`${at}.file: a path inside the theme folder (e.g. wallpapers/dusk.webp), no URL, no "..".`);
          for (const mode of ["light", "dark"]) if (item[mode] !== undefined && !relPathOk(item[mode])) errors.push(`${at}.${mode}: a path inside the theme folder.`);
          if (item.tone !== undefined && item.tone !== "light" && item.tone !== "dark") errors.push(`${at}.tone: "light" or "dark" (which mode the picture suits).`);
          if (!item.licence) warnings.push(`${at}.licence: none recorded; say whose picture it is and under which licence.`);
        });
      }
    }
  }
  const sounds = theme.sounds;
  if (sounds !== undefined) {
    if (!sounds || typeof sounds !== "object" || Array.isArray(sounds)) errors.push("sounds: an object of event name → file (or null for silence).");
    else {
      for (const [event, rel] of Object.entries(sounds)) {
        if (!EVENT_NAME.test(event)) errors.push(`sounds.${event}: event names use lowercase letters, digits and dashes.`);
        else if (!knownEvent(event) && !event.startsWith("appmage-")) errors.push(`sounds.${event}: not a freedesktop sound name; an AppMage-only event starts with "appmage-".`);
        if (rel !== null && !relPathOk(rel)) errors.push(`sounds.${event}: a path inside the theme folder (e.g. sounds/message.oga), or null for silence.`);
      }
    }
  }
  const i18n = theme.i18n;
  if (i18n !== undefined) {
    if (!i18n || typeof i18n !== "object" || Array.isArray(i18n)) errors.push("i18n: an object of language → {name, description}.");
    else for (const [lang, entry] of Object.entries(i18n)) {
      if (!LANG.test(lang)) errors.push(`i18n.${lang}: a language code like "es" or "pt-BR".`);
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) { errors.push(`i18n.${lang}: {name, description}.`); continue; }
      if (entry.name !== undefined && (typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 64)) errors.push(`i18n.${lang}.name: 1-64 characters.`);
      if (entry.description !== undefined && (typeof entry.description !== "string" || entry.description.length > 280)) errors.push(`i18n.${lang}.description: at most 280 characters.`);
    }
  }
}

/**
 * Checks a theme object: { errors, warnings, contrast } (errors block installing). Contrast is
 * WCAG 2.x: primary text 4.5:1 and secondary text 3:1 against the base surface, per mode.
 */
export function checkTheme(theme, { bundledIds = new Set() } = {}) {
  const errors = [];
  const warnings = [];
  const contrast = {};
  if (!theme || typeof theme !== "object" || Array.isArray(theme)) return { errors: ["The theme must be a JSON object."], warnings, contrast };
  if (!THEME_ID.test(String(theme.id || ""))) errors.push("id: 2-64 characters, lowercase letters, digits, dots and dashes; not ending in .replaced, .installing or .part.");
  else if (bundledIds.has(theme.id)) errors.push(`id: "${theme.id}" is a theme that comes with the system; give the new theme its own id (copy the tokens, not the id).`);
  if (typeof theme.name !== "string" || !theme.name.trim() || theme.name.length > 64) errors.push("name: a display name (1-64 characters).");
  if (Buffer.byteLength(JSON.stringify(theme)) > MAX_THEME_BYTES) errors.push("The theme is larger than 256 KB.");
  for (const mode of ["light", "dark"]) {
    const tokens = theme.tokens?.[mode];
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) { errors.push(`tokens.${mode}: the ${mode}-mode token object is missing.`); continue; }
    const missing = REQUIRED_THEME_TOKENS.filter((name) => typeof tokens[name] !== "string" || !tokens[name].trim());
    if (missing.length) errors.push(`tokens.${mode}: missing ${missing.join(", ")}.`);
    for (const [name, value] of Object.entries(tokens)) {
      if (!/^--os-[a-z0-9-]{1,64}$/u.test(name)) errors.push(`tokens.${mode}: "${name}" is not a theme token (they start with --os-).`);
      else if (typeof value !== "string" || value.length > 1024) errors.push(`tokens.${mode}.${name}: a CSS value as text.`);
      else if (/url\(\s*["']?\s*(https?:|\/\/)|expression\s*\(|javascript:|<\/?style/iu.test(value)) errors.push(`tokens.${mode}.${name}: no network URLs or script in token values.`);
    }
    const base = seen(tokens["--os-surface-0"], mode === "light" ? [255, 255, 255, 1] : [0, 0, 0, 1]);
    const pair = (name, min) => {
      const fg = base && seen(tokens[name], base);
      if (!base || !fg) { if (tokens[name]) warnings.push(`tokens.${mode}: ${name} or --os-surface-0 is not a plain colour (hex or rgb), so its contrast was not checked.`); return; }
      const ratio = Math.round(contrastRatio(fg, base) * 100) / 100;
      contrast[mode] = { ...(contrast[mode] || {}), [name]: ratio };
      if (ratio < min) errors.push(`tokens.${mode}: ${name} is ${ratio}:1 against --os-surface-0; it needs at least ${min}:1 to be readable.`);
    };
    pair("--os-text-primary", 4.5);
    pair("--os-text-secondary", 3);
  }
  checkThemeV2(theme, errors, warnings);
  if (theme.flagship || theme.default) errors.push("flagship/default: only the system's own theme is the default; remove these fields.");
  if (Array.isArray(theme.looksLike) && theme.looksLike.length) warnings.push(`looksLike: ${theme.looksLike.join(", ")}. A request like "make it look like ${theme.looksLike[0]}" may then pick this theme; drop looksLike unless that is wanted.`);
  if (!theme.osPreset) warnings.push("osPreset: none, so the layout (panel, dock, launcher) stays the default AppMage one; copy osPreset and ux from the theme it should look like.");
  return { errors, warnings, contrast };
}

/**
 * Checks the files a theme names, in its folder (spec §2.1): each exists inside the folder as a
 * regular file, its type by its first bytes, and the size limits. { errors, files: [{rel, size}] }.
 */
export async function checkThemeAssets(dir, theme) {
  const errors = [];
  const files = [];
  let total = 0;
  const root = path.resolve(dir || "");
  for (const { rel, kind, event } of themeFiles(theme)) {
    if (!relPathOk(rel)) { errors.push(`${rel}: not a path inside the theme folder.`); continue; }
    const file = path.resolve(root, rel);
    if (!dir || !file.startsWith(root + path.sep)) { errors.push(`${rel}: outside the theme folder.`); continue; }
    const info = await lstat(file).catch(() => null);
    if (!info) { errors.push(`${rel}: the file is missing from the theme.`); continue; }
    if (!info.isFile()) { errors.push(`${rel}: not a regular file (links are not allowed).`); continue; }
    const type = await mediaType(file);
    if (kind === "picture") {
      if (!PICTURE_TYPES.has(type)) errors.push(`${rel}: not a JPEG, PNG, WebP or AVIF picture (checked from its contents).`);
      if (info.size > THEME_FILE_LIMITS.picture) errors.push(`${rel}: ${Math.ceil(info.size / 1048576)} MB; a picture may be at most ${THEME_FILE_LIMITS.picture / 1048576} MB.`);
    } else {
      const limit = RINGTONE_EVENTS.has(event) ? THEME_FILE_LIMITS.ringtone : THEME_FILE_LIMITS.sound;
      if (!SOUND_TYPES.has(type)) errors.push(`${rel}: not an Ogg (Vorbis/Opus) or WAV sound (checked from its contents).`);
      if (info.size > limit) errors.push(`${rel}: ${Math.ceil(info.size / 1024)} KB; the ${event} sound may be at most ${limit / 1024} KB.`);
    }
    total += info.size;
    files.push({ rel, size: info.size });
  }
  if (total > THEME_FILE_LIMITS.total) errors.push(`The theme's files add up to ${Math.ceil(total / 1048576)} MB; at most ${THEME_FILE_LIMITS.total / 1048576} MB.`);
  return { errors, files, total };
}

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(targetPath) {
  try {
    const raw = await readFile(targetPath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** The URL a theme file is served at (OSDesktopInitService: /assets/themes/:id/:rel(*)). */
export const themeAssetUrl = (id, rel) => `/assets/themes/${encodeURIComponent(id)}/${rel.split("/").map(encodeURIComponent).join("/")}`;

export default class ThemeService extends BaseService {
  async initialize() {
    this.log.info("ThemeService: Initializing AppMageOS Theme management service.");
    this.identity = await this.appServer.getService("OSIdentityService");
    this.configService = await this.appServer.getService("OSConfigurationService");
    // A person using a style that moved to the App Store keeps it (spec §6). Never fails startup.
    // At the start no request has set the person yet, so this runs as the one whose session it is.
    const asOwner = (run) => (this.configService?.runAsSessionOwner ? this.configService.runAsSessionOwner(run) : run());
    await asOwner(() => this.keepMovedTheme()).catch((error) => this.log.warn("Could not keep the person's moved style", { error: error?.message }));
  }

  async getDirectories() {
    // The greeter has no person: it sees the bundled themes only (themes spec §4).
    let user = null;
    try { user = this.identity.requireCurrentUser(); } catch { user = null; }
    return {
      systemDir: BUNDLED_THEMES_DIR,
      storeDir: STORE_THEMES_DIR,
      userDir: user?.home ? path.join(user.home, ".config", "appmage", "themes") : null,
      userAssetsDir: user?.home ? path.join(userDataHome(), "appmage", "themes") : null,
      user,
    };
  }

  /** Where a person's installed theme keeps its files (wallpapers, sounds); null without a person. */
  async userAssetsRoot() {
    const dirs = await this.getDirectories();
    if (dirs.userAssetsDir) return dirs.userAssetsDir;
    return dirs.user?.home ? path.join(dirs.user.home, ".local", "share", "appmage", "themes") : null;
  }

  /**
   * The scanned theme manifests, read once and kept until a folder changes (spec §3.1): every
   * Background open and every /assets/themes request used to re-read and re-parse all manifests,
   * several times per request. The fingerprint is a few stats: the bundled folder and each bundled
   * theme.json, and the person's themes folder (install and remove rename or unlink inside it, and
   * also drop the cache directly), checked at most once a second; concurrent callers share one check.
   */
  async scanThemes() {
    const { systemDir, userDir } = await this.getDirectories();
    const slot = `${systemDir}\0${userDir}`;
    this._scans ||= new Map();
    const cached = this._scans.get(slot);
    // Checked a moment ago (one Background open asks dozens of times): no stats at all.
    if (cached && Date.now() - cached.checkedAt < SCAN_FRESH_MS) return cached;
    this._scanChecks ||= new Map();
    if (!this._scanChecks.has(slot)) {
      this._scanChecks.set(slot, this.checkScan(slot, systemDir, userDir).finally(() => this._scanChecks.delete(slot)));
    }
    return this._scanChecks.get(slot);
  }

  async checkScan(slot, systemDir, userDir) {
    const generation = this._scanGeneration || 0;
    const assetsRoot = await this.userAssetsRoot();
    const mtime = async (file) => (await stat(file).catch(() => null))?.mtimeMs ?? -1;
    const systemEntries = (await readdir(systemDir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    const key = JSON.stringify([systemDir, await mtime(systemDir), await Promise.all(systemEntries.map((name) => mtime(path.join(systemDir, name, "theme.json")))),
      userDir, userDir ? await mtime(userDir) : null, assetsRoot]);
    const cached = this._scans.get(slot);
    if (cached?.key === key) {
      cached.checkedAt = Date.now();
      return cached;
    }
    const userEntries = [];
    if (assetsRoot) {
      // An installation that was cut off: the manifest on disk decides which of the two folders is its own.
      await recoverFolders(assetsRoot, async (dir) => {
        const theme = userDir && await readJsonSafe(path.join(userDir, `${path.basename(dir)}.json`));
        const files = theme ? await Promise.all(themeFiles(theme).map(({ rel }) => stat(path.join(dir, rel)).catch(() => null))) : [];
        return files.every(Boolean);
      }).catch((error) => this.log.warn("A cut-off theme installation could not be undone yet", { code: error.code, error: error.message }));
    }
    for (const file of (userDir ? await readdir(userDir).catch(() => []) : []).filter((f) => f.endsWith(".json")).sort()) {
      const filePath = path.join(userDir, file);
      const data = await readJsonSafe(filePath);
      if (!data) { this.log.warn(`ThemeService: Failed to parse theme file ${filePath}`); continue; }
      userEntries.push({ data, filePath, dir: assetsRoot ? path.join(assetsRoot, fileKey(data.id)) : null });
    }
    const scan = { key, checkedAt: Date.now(), userEntries, bundled: await themeFolders(systemDir), verified: new Map(), versions: new Map(), shipped: new Map() };
    // A theme installed or removed while this read ran: hand this read out once, never keep it.
    if (generation === (this._scanGeneration || 0)) this._scans.set(slot, scan);
    return scan;
  }

  /** Drop the scanned manifests (a theme was installed or removed in this process). */
  forgetScans() {
    this._scanGeneration = (this._scanGeneration || 0) + 1;
    this._scans?.clear();
    this._scanChecks?.clear();
  }

  /** Installed themes; with { includeStore: true } also the App Center ones bundled but not installed (inStore). */
  async listThemes({ includeStore = false } = {}) {
    const scan = await this.scanThemes();
    const themes = [];
    const seenIds = new Set();

    // Every bundled theme is preinstalled (2026-12-05). Before that most came from App Center,
    // which copied the bundled file (marked marketplaceOnly) into the user's folder; such a copy is
    // the old version of a theme that is now bundled, so the bundled one wins over it.
    const bundledIds = new Set(scan.bundled.filter(({ theme }) => !theme.marketplaceOnly).map(({ theme }) => theme.id));

    const add = (data, filePath, isReadOnly, dir) => {
      if (!isReadOnly && data?.marketplaceOnly && bundledIds.has(data.id)) return; // an old App Center copy
      const inStore = Boolean(isReadOnly && data?.marketplaceOnly);
      if (!data?.id || (!includeStore && inStore) || seenIds.has(data.id)) return;
      seenIds.add(data.id);
      const wallpapers = wallpaperItems(data);
      themes.push({
        id: data.id,
        name: data.name || path.basename(filePath, ".json"),
        description: typeof data.description === "string" ? data.description : "",
        looksLike: Array.isArray(data.looksLike) ? data.looksLike.filter((w) => typeof w === "string").map((w) => w.toLowerCase()) : [],
        ...(data.flagship === true ? { flagship: true } : {}),
        ...(data.default === true ? { default: true } : {}),
        author: data.author || "Unknown",
        version: data.version || "1.0.0",
        gtkThemeLight: data.gtkThemeLight || "Adwaita",
        gtkThemeDark: data.gtkThemeDark || "Adwaita-dark",
        iconTheme: data.iconTheme || "Adwaita",
        cursorTheme: data.cursorTheme || "Adwaita",
        osPreset: data.osPreset || "classic",
        readOnly: isReadOnly,
        ...(inStore ? { inStore: true } : {}),
        ...(wallpapers.length ? { wallpapers: wallpapers.length } : {}),
        ...(data.sounds && typeof data.sounds === "object" ? { sounds: true } : {}),
        ...(data.i18n && typeof data.i18n === "object" ? { i18n: structuredClone(data.i18n) } : {}),
        path: filePath,
        dir,
      });
    };

    // The person's themes first (an installed theme's summary is <id>.json), then the bundled folders.
    for (const { data, filePath, dir } of scan.userEntries) add(data, filePath, false, dir);
    for (const { dir, theme } of scan.bundled) add(theme, path.join(dir, "theme.json"), true, dir);
    return themes;
  }

  async getTheme(id) {
    const scan = await this.scanThemes();
    const themes = await this.listThemes();
    const themeMeta = themes.find(t => t.id === id);
    if (!themeMeta) {
      throw new Error(`Theme not found: ${id}`);
    }
    try {
      const data = themeMeta.readOnly
        ? scan.bundled.find(({ dir }) => path.join(dir, "theme.json") === themeMeta.path)?.theme
        : scan.userEntries.find(({ filePath }) => filePath === themeMeta.path)?.data;
      if (!data) throw new Error("The theme file could not be read.");
      if (!data?.appmageAsset || themeMeta.readOnly) return structuredClone(data);
      if (!scan.verified.has(id)) {
        const packages = (await this.appServer.getService("CreationService")).packages();
        const theme = JSON.parse(await readDesktopAsset(packages, "theme", id, data.appmageAsset));
        if (theme?.id !== id) throw new Error("The installed theme identity has changed.");
        scan.verified.set(id, theme);
      }
      return structuredClone(scan.verified.get(id));
    } catch (err) {
      throw new Error(`Failed to read theme ${id}: ${err.message}`);
    }
  }

  async getBundledTheme(id) {
    const { systemDir } = await this.getDirectories();
    const data = await readJsonSafe(path.join(systemDir, fileKey(id), "theme.json"));
    if (!data) throw new Error(`Bundled theme not found: ${id}`);
    if (data?.id !== id) throw new Error(`Theme ${id} is not a trusted bundled theme.`);
    return data;
  }

  /** The ids of the themes that ship with the OS, preinstalled (the bundled folder). */
  async bundledIds() {
    return new Set((await this.scanThemes()).bundled.filter(({ theme }) => !theme.marketplaceOnly).map(({ theme }) => theme.id));
  }

  /** Whether a theme ships with the system (preinstalled; nothing to install). */
  async isBundled(id) {
    return (await this.bundledIds()).has(id);
  }

  /** The ids of the themes that moved from the image to the App Store (spec §6). */
  async storeThemeIds() {
    const { storeDir = STORE_THEMES_DIR } = await this.getDirectories();
    return new Set((await themeFolders(storeDir)).map(({ theme }) => theme.id));
  }

  /**
   * Spec §6: when the person's current style moved to the App Store and they have no copy, install
   * the shipped manifest as theirs, so the desktop looks as before and the style stays listed.
   * Returns the id kept, or null.
   */
  async keepMovedTheme(user) {
    const config = this.configService;
    if (!config) return null;
    const current = (await config.getSettings("appearance", user) || {}).themeId;
    if (!current || !(await this.storeThemeIds()).has(current)) return null;
    if ((await this.listThemes()).some((theme) => theme.id === current)) return null;
    const { storeDir = STORE_THEMES_DIR } = await this.getDirectories();
    const folder = path.join(storeDir, fileKey(current));
    const seed = await readJsonSafe(path.join(folder, "theme.json"));
    if (seed?.id !== current) return null;
    // The image ships only the manifest (its pictures belong to the Store package): keep the look,
    // and the pictures too when they are there (a source checkout).
    const complete = !(await checkThemeAssets(folder, seed)).errors.length;
    const { wallpaper, sounds, ...look } = seed;
    await this.installTheme(complete ? seed : look, { trusted: true, ...(complete ? { assetsDir: folder } : {}) });
    this.log.info("ThemeService: kept the person's style, which moved to the App Store", { id: current });
    return current;
  }

  /** The checks installTheme runs, without writing anything. */
  async validateTheme(themeData) {
    const { errors, warnings, contrast } = checkTheme(themeData, { bundledIds: await this.bundledIds() });
    return { ok: errors.length === 0, errors, warnings, contrast };
  }

  /**
   * Install (or replace) a person's theme. A v2 theme's files (wallpapers, sounds) come from
   * `assetsDir` (an unpacked, signature-checked package or the creation folder) and are checked
   * by their contents before they are copied into the person's theme folder.
   */
  async installTheme(themeData, { trusted = false, packages, source, assetsDir = null } = {}) {
    if (!themeData || !themeData.id) {
      throw new Error("Invalid theme payload; 'id' is required.");
    }
    // App Center copies of catalogue themes were reviewed already; anything else is checked.
    const checked = trusted ? { ok: true, errors: [], warnings: [] } : await this.validateTheme(themeData);
    if (!checked.ok) throw Object.assign(new Error(`The theme is not valid: ${checked.errors.join(" ")}`), { code: "INVALID_THEME", errors: checked.errors });
    const named = themeFiles(themeData);
    if (named.length && !assetsDir) {
      throw Object.assign(new Error("The theme names pictures or sounds (wallpaper, sounds) but none came with it. Leave those fields out, or install it as a package that holds the files."), { code: "INVALID_THEME", errors: ["wallpaper/sounds: files missing"] });
    }
    if (named.length) {
      const assets = await checkThemeAssets(assetsDir, themeData);
      if (assets.errors.length) throw Object.assign(new Error(`The theme's files are not valid: ${assets.errors.join(" ")}`), { code: "INVALID_THEME", errors: assets.errors });
    }
    const { userDir, user } = await this.getDirectories();
    if (!userDir) throw Object.assign(new Error("Themes are installed for a signed-in person."), { code: "NO_USER" });
    await mkdir(userDir, { recursive: true });
    this.configService?.chownToUser?.(userDir, user);

    const destPath = path.join(userDir, `${fileKey(themeData.id)}.json`);

    if (Object.hasOwn(themeData, "appmageAsset")) throw new Error("Reserved theme metadata.");
    const assetsRoot = await this.userAssetsRoot();
    const themeDir = assetsRoot ? path.join(assetsRoot, fileKey(themeData.id)) : null;
    if (named.length && !themeDir) throw Object.assign(new Error("No folder for the theme's files."), { code: "NO_USER" });
    const staging = named.length ? `${themeDir}.${process.pid}.${Date.now()}.part` : null;
    if (staging) {
      try {
        for (const { rel } of named) {
          await mkdir(path.dirname(path.join(staging, rel)), { recursive: true });
          await copyFile(path.join(assetsDir, rel), path.join(staging, rel));
        }
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }

    if (!packages && (await readJsonSafe(destPath))?.appmageAsset) packages = (await this.appServer.getService("CreationService")).packages();
    // The picker reads only the private summary. Load tokens on activation.
    const { tokens, ...summary } = themeData;
    const write = () => changeDesktopAsset({ packages, kind: "theme", id: themeData.id, marker: destPath, source: source && { ...source, summary } }, async ref => {
      await writeJsonAtomic(destPath, ref ? { ...summary, appmageAsset: ref } : themeData);
    });
    // The files and the manifest that names them change together, or the theme stays as it was.
    try { await (themeDir ? replaceFolder(themeDir, staging, write) : write()); }
    finally {
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
      this.forgetScans();
    }
    this.configService?.chownToUser?.(destPath, user);
    this.forgetScans();
    await this.thumbnails().forget(fileKey(themeData.id));
    for (const store of this._screens?.values() || []) await store.forget(fileKey(themeData.id));
    this.log.info(`ThemeService: Installed theme ${themeData.id} to ${destPath}`);
    const listed = (await this.listThemes()).find((theme) => theme.id === themeData.id);
    return { ok: Boolean(listed), verified: Boolean(listed), id: themeData.id, name: listed?.name || themeData.name, path: destPath, warnings: checked.warnings,
      ...(named.length ? { files: named.length } : {}),
      next: `Switch to it: OSConfigurationRpc.setDesktopStyle {"style":"${themeData.id}"}, then read OSConfigurationRpc.getDesktopStyle.` };
  }

  async removeTheme(id) {
    const { userDir } = await this.getDirectories();
    if (!userDir) return false;
    const targetPath = path.join(userDir, `${fileKey(id)}.json`);

    if (await fileExistsSafe(targetPath)) {
      const packages = (await readJsonSafe(targetPath))?.appmageAsset
        ? (await this.appServer.getService("CreationService")).packages() : null;
      await changeDesktopAsset({ packages, kind: "theme", id, marker: targetPath }, () => unlink(targetPath));
      const assetsRoot = await this.userAssetsRoot();
      if (assetsRoot) await rm(path.join(assetsRoot, fileKey(id)), { recursive: true, force: true });
      this.forgetScans();
      await this.thumbnails().forget(fileKey(id));
      for (const store of this._screens?.values() || []) await store.forget(fileKey(id));
      this.log.info(`ThemeService: Removed theme ${id} from user configurations.`);

      // Revert active theme if deleted
      const appearance = await this.configService.getSettings("appearance");
      if (appearance && appearance.themeId === id) {
        appearance.themeId = (await this.listThemes()).find((t) => t.default)?.id || DEFAULT_THEME_ID;
        await this.configService.saveSettings("appearance", appearance).catch((error) => { if (!keptAnyway(error)) throw error; });
      }
      return true;
    }
    return false;
  }

  // ── files: wallpapers and sounds (spec §3-§5) ──

  /** A listed theme's manifest and folder: { theme, dir, meta } or null. */
  async themeWithFolder(id) {
    const meta = (await this.listThemes()).find((t) => t.id === id);
    if (!meta) return null;
    const theme = await this.getTheme(id).catch(() => null);
    return theme ? { theme, dir: meta.dir, meta } : null;
  }

  /**
   * The absolute file for /assets/themes/<id>/<rel>, or null: only a path the theme's manifest
   * names, inside its folder, that exists.
   */
  async themeAssetFile(id, rel) {
    const found = THEME_ID.test(String(id || "")) && relPathOk(rel) ? await this.themeWithFolder(id) : null;
    if (!found?.dir || !themeFiles(found.theme).some((f) => f.rel === rel)) return null;
    const root = path.resolve(found.dir);
    const file = path.resolve(root, rel);
    if (!file.startsWith(root + path.sep)) return null;
    const info = await lstat(file).catch(() => null);
    return info?.isFile() ? file : null;
  }

  /** The one store of picker thumbnails (helpers/theme-thumbnails.js). */
  thumbnails() {
    this._thumbnails ||= new ThumbnailStore();
    return this._thumbnails;
  }

  /**
   * The small picture for a theme wallpaper (spec §3.1): the derivative of a picture the manifest
   * names, made once and cached; null when the path is not one of the theme's pictures. Falls back
   * to null (the caller sends the full picture) when it cannot be made.
   */
  async themeThumbnailFile(id, rel) {
    const found = THEME_ID.test(String(id || "")) && relPathOk(rel) ? await this.themeWithFolder(id) : null;
    if (!found || !themeFiles(found.theme).some((f) => f.rel === rel && f.kind === "picture")) return null;
    const file = await this.themeAssetFile(id, rel);
    if (!file) return null;
    // A bundled theme ships its thumbnails (made at build time by `just theme-thumbs`).
    if (found.meta.readOnly && found.dir) {
      const scan = await this.scanThemes();
      if (!scan.shipped.has(found.dir)) scan.shipped.set(found.dir, await readShippedThumbs(found.dir));
      const entry = scan.shipped.get(found.dir)[rel];
      const shipped = entry?.thumb === shippedThumbRel(rel) ? path.join(found.dir, entry.thumb) : null;
      if (shipped && (await stat(shipped).catch(() => null))?.isFile()) return shipped;
    }
    return this.thumbnails().thumbnail(fileKey(id), rel, file).catch((error) => {
      this.log.warn("ThemeService: no thumbnail for a theme picture", { id, rel, error: error?.message });
      return null;
    });
  }

  /** The version token of a theme file (size + mtime), kept with the scan; "" when missing. */
  async assetVersion(dir, rel) {
    const scan = await this.scanThemes();
    const file = path.join(dir, rel);
    if (!scan.versions.has(file)) {
      const info = await stat(file).catch(() => null);
      scan.versions.set(file, info?.isFile() ? fileVersion(info) : "");
    }
    return scan.versions.get(file);
  }

  /**
   * One theme's wallpaper set for pickers: { themeId, name, items: [{id, name, url, thumb, light?, dark?}] }
   * or null. `url` is the picture (what a choice stores); `thumb` the small versioned picture
   * pickers show (spec §3.1), cacheable for good because the version changes with the file.
   */
  async wallpaperSet(id) {
    const found = await this.themeWithFolder(id);
    if (!found) return null;
    const items = [];
    for (const item of wallpaperItems(found.theme)) {
      const version = found.dir ? await this.assetVersion(found.dir, item.file) : "";
      items.push({
        id: item.id, name: item.name, url: themeAssetUrl(id, item.file),
        thumb: `${themeAssetUrl(id, item.file)}?thumb=1${version ? `&v=${version}` : ""}`,
        ...(item.light ? { light: themeAssetUrl(id, item.light) } : {}),
        ...(item.dark ? { dark: themeAssetUrl(id, item.dark) } : {}),
      });
    }
    return items.length ? { themeId: id, name: found.theme.name, bundled: Boolean(found.meta.readOnly), ...(found.theme.i18n ? { i18n: found.theme.i18n } : {}), items } : null;
  }

  /** Every style's wallpaper set: the active style's first, then the rest (Settings › Background). */
  async listWallpaperSets({ activeId = null } = {}) {
    const themes = await this.listThemes();
    const ordered = [...themes].sort((a, b) => Number(b.id === activeId) - Number(a.id === activeId) || Number(Boolean(b.default)) - Number(Boolean(a.default)));
    const sets = [];
    for (const theme of ordered.filter((t) => t.wallpapers)) {
      const set = await this.wallpaperSet(theme.id);
      if (set) sets.push({ ...set, active: theme.id === activeId });
    }
    return { activeId, sets };
  }

  /**
   * The picture a style shows (spec §4): the item `itemId` (else its first), its light/dark
   * variant for `mode`, else its still. A style without pictures shows the default style's
   * default. { themeId, itemId, url, file } or null when nothing is there.
   */
  async resolveWallpaper(themeId, { mode = null, itemId = null } = {}) {
    for (const id of [...new Set([themeId, DEFAULT_THEME_ID].filter(Boolean))]) {
      const found = await this.themeWithFolder(id);
      const items = wallpaperItems(found?.theme);
      if (!items.length || !found.dir) continue;
      const item = (id === themeId && itemId && items.find((i) => i.id === itemId)) || items[0];
      const rel = itemFile(item, mode);
      const file = path.join(found.dir, rel);
      if (!(await fileExistsSafe(file))) continue;
      return { themeId: id, itemId: item.id, name: item.name, url: themeAssetUrl(id, rel), file };
    }
    return null;
  }

  /**
   * What "Follow theme" shows in a mode (spec §4.1): the style's pictures for the mode in manifest
   * order (cycleItems), its online provider when it names one, and its own interval. A style with
   * no pictures lends the default style's (the provider's offline pictures too).
   * { themeId, pictureThemeId, items: [{id, name, url, version}], provider, interval } or null.
   */
  async wallpaperCycle(themeId, { mode = "dark" } = {}) {
    const own = themeId ? await this.themeWithFolder(themeId).catch(() => null) : null;
    const provider = themeProvider(own?.theme);
    const interval = themeInterval(own?.theme);
    for (const id of [...new Set([own ? themeId : null, DEFAULT_THEME_ID].filter(Boolean))]) {
      const found = id === themeId ? own : await this.themeWithFolder(id).catch(() => null);
      if (!found?.dir) continue;
      const items = [];
      for (const { item, rel } of cycleItems(found.theme, mode)) {
        const version = await this.assetVersion(found.dir, rel);
        if (!version) continue; // a listed file that is not there is skipped, not shown blank
        items.push({ id: item.id, name: item.name, url: themeAssetUrl(id, rel), version });
      }
      if (items.length) return { themeId: own ? themeId : DEFAULT_THEME_ID, pictureThemeId: id, items, provider, interval };
    }
    return null;
  }

  /**
   * A theme picture scaled down to the screen (spec §4.1): at most `width` pixels wide, made once
   * by ffmpeg at low priority and cached; null when the picture is already that small or the
   * derivative cannot be made (the caller sends the full picture).
   */
  async themeScreenFile(id, rel, width) {
    const file = await this.themeAssetFile(id, rel);
    if (!file || !SCREEN_WIDTHS.includes(width)) return null;
    this._screens ||= new Map();
    if (!this._screens.has(width)) this._screens.set(width, new ThumbnailStore({ width, quality: 86, subdir: `theme-screens/${width}` }));
    return this._screens.get(width).thumbnail(fileKey(id), rel, file).catch((error) => {
      this.log.warn("ThemeService: no screen-sized copy of a theme picture", { id, rel, width, error: error?.message });
      return null;
    });
  }

  /**
   * Sound contract for AudioEngineService.playEvent (spec §5): the active (or given) style's file
   * for a freedesktop event, trying the exact name, then without its last -segments.
   * { event, file, source: "theme" | "silent" | "default" } -- "default" means use the default set.
   */
  async themeSound(event, { themeId = null } = {}) {
    const name = String(event || "");
    if (!EVENT_NAME.test(name)) return { event: name, file: null, source: "default" };
    const id = themeId || (await this.configService?.getSettings?.("appearance").catch(() => null))?.themeId || DEFAULT_THEME_ID;
    const found = await this.themeWithFolder(id).catch(() => null);
    const sounds = found?.theme?.sounds;
    if (!sounds || typeof sounds !== "object") return { event: name, file: null, source: "default" };
    const parts = name.split("-");
    for (let n = parts.length; n > 0; n -= 1) {
      const key = parts.slice(0, n).join("-");
      if (!Object.hasOwn(sounds, key)) continue;
      if (sounds[key] === null) return { event: name, matched: key, file: null, source: "silent" };
      const file = await this.themeAssetFile(id, sounds[key]);
      if (file) return { event: name, matched: key, file, source: "theme" };
    }
    return { event: name, file: null, source: "default" };
  }
}
