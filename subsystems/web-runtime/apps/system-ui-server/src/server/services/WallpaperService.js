import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { access, chown, readdir, readFile, writeFile, mkdir, copyFile, rename, rm } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import { randomUUID } from "node:crypto";
import path from "path";
import WallpaperLibrary, { pictureName, publicEntry } from "../helpers/WallpaperLibrary.js";
import { describeTraits, isEmptyWant, parseDescription } from "../helpers/wallpaper-traits.js";
import { OnlineGate } from "../helpers/online-gate.js";
import { DEFAULT_WALLPAPER_URL } from "../helpers/default-wallpaper.js";
import { DEFAULT_THEME_ROTATION_MS, rotationBounds } from "../helpers/theme-files.js";

/** A measured entry for the Assistant: its picture by name (pictureName), not its path. */
const named = (entry) => (entry ? { ...entry, picture: pictureName(entry.picture) } : entry);

// Measure the local library this long after start, off the boot path.
const LIBRARY_WARM_DELAY_MS = 45_000;
/** The shortest rotation interval: a dynamic wallpaper changes at most once a day. */
export const MIN_ROTATION_MS = 86_400_000;

// The bundled picture (default-wallpaper.js), served locally: works offline, asks no other host.
const FALLBACK_WALLPAPER = DEFAULT_WALLPAPER_URL;

// First-Run spec §2 rules 3-5: every request has a deadline, only a real picture is
// saved (a network sign-in page answers with HTML), and a failed download keeps the last picture.
const SEARCH_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_PICTURE_BYTES = 40 * 1024 * 1024;

/** A wallpaper source's JSON answer, or null when it is not JSON (a sign-in page) or not OK. */
async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
  if (!res.ok || !/json/iu.test(res.headers.get("content-type") || "")) return null;
  return res.json().catch(() => null);
}

/** The dynamic source "Follow theme" (themes spec §4.1): the active style's pictures, or its provider. */
export const THEME_SOURCE = "theme";

// The default is dynamic and follows the style (themes spec §4.1): the desktop
// cycles the active style's own bundled pictures that suit the light/dark mode, at the style's
// interval, or uses the style's online provider when that is all it supplies. A fresh system never
// fetches a wallpaper from another host (no bundled style names a provider). The other
// dynamicConfig fields only pre-fill the online-source form in Settings.
export const DEFAULT_WALLPAPER_CONFIG = {
  type: "dynamic",
  value: "",
  dynamicConfig: {
    source: THEME_SOURCE,
    folderPath: "/usr/share/backgrounds",
    categories: "111",
    query: "nature",
    queryTags: ["nature"],
    purity: "100",
    sorting: "random",
    topRange: "1M",
    ratios: "16x9"
  },
  layout: "cover"
};

/** The online collection a fixed desktop takes "a new picture" from when it names no source of its own. */
export const ONLINE_DYNAMIC_DEFAULTS = Object.freeze({ ...DEFAULT_WALLPAPER_CONFIG.dynamicConfig, source: "wallhaven", intervalMs: MIN_ROTATION_MS });

// The login screen (greeter) is system-wide and reads no person's style: its default is the default
// style's default picture, still (themes spec §4).
export const DEFAULT_LOGIN_CONFIG = { type: "theme", value: "", layout: "cover" };

/**
 * Whether a stored desktop config is a default nobody chose (themes spec §4.1): nothing stored, the
 * old "follow the style" default, the old bundled still, or the default dynamic config shipped
 * before themes (Wallhaven "nature" over the bundled still). Every save from Settings or the
 * Assistant carries `chosen: true`, so a person's own choice is never read as a default.
 */
export function isDefaultConfig(config) {
  if (!config || typeof config !== "object") return true;
  if (config.chosen) return false;
  const value = config.value || "";
  if (config.type === "theme") return !value;
  if (config.type === "image") return !value || value === DEFAULT_WALLPAPER_URL;
  if (config.type !== "dynamic") return false;
  const dyn = config.dynamicConfig || {};
  if (dyn.source === THEME_SOURCE) return true;
  return value === DEFAULT_WALLPAPER_URL && dyn.source === "wallhaven" && dyn.query === "nature" && (dyn.categories || "111") === "111" && (dyn.sorting || "random") === "random";
}

/** The config that applies: a default nobody chose reads as the dynamic default. */
export function effectiveConfig(config) {
  if (!isDefaultConfig(config)) return config;
  return { ...DEFAULT_WALLPAPER_CONFIG, dynamicConfig: { ...DEFAULT_WALLPAPER_CONFIG.dynamicConfig }, layout: config?.layout || "cover" };
}

const CHOSEN_MEANWHILE = "another background was chosen meanwhile";

/** Whether a config is "Follow theme". */
export const isFollowConfig = (config) => config?.type === "dynamic" && (config.dynamicConfig?.source || "wallhaven") === THEME_SOURCE;

/**
 * The interval Follow theme rotates at (themes spec §4.1): the person's own (Settings) > the style's
 * `wallpaper.intervalMinutes` > the OS default, clamped to the bounds for pictures or an online
 * provider. { ms, from: "you" | "theme" | "default", clamped }
 */
export function followInterval(dyn, cycle) {
  const online = Boolean(cycle?.provider);
  const { min, max } = rotationBounds(online);
  const clamp = (ms) => Math.min(max, Math.max(min, ms));
  const own = Number(dyn?.intervalMs);
  if (Number.isFinite(own) && own > 0) return { ms: clamp(own), from: "you", clamped: clamp(own) !== own };
  if (cycle?.interval) return { ms: clamp(cycle.interval.ms), from: "theme", clamped: Boolean(cycle.interval.clamped) };
  return { ms: clamp(DEFAULT_THEME_ROTATION_MS), from: "default", clamped: false };
}

const unreadablePicture = () => Object.assign(new Error("This picture could not be opened."), { code: "WALLPAPER_UNREADABLE" });

/** Where a chosen picture is: "~/" is the person's home folder; else a whole path, one of ours, or a web address. */
export function ownPicture(value, user) {
  if (!value) return value;
  const picture = String(value).trim();
  if (picture.startsWith("~/") && user?.home) return path.join(user.home, picture.slice(2));
  if (picture.startsWith("/") || /^https?:\/\//iu.test(picture)) return picture;
  throw unreadablePicture();
}

export default class WallpaperService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.timers = {};
    this._queues = {};
    this._choices = {};
    this._latest = {};
    this._rotating = {};
    // Online sources skip their rotation while offline and catch up once it is back.
    this._skippedOffline = new Map();
    this.online = new OnlineGate(appServer, { onOnline: () => this.rotateSkipped(), log: this.log }).start();

    this.initializeTimersOnStartup().catch(err => {
      this.log.error("Failed to initialize wallpaper timers on startup:", err);
    });
  }

  keyOf(target, user) { return target === "desktop" && user ? `desktop:${user.username}` : "login"; }

  /**
   * For work that downloads before it saves: a function that says whether the background is still the
   * one it began with. A choice made meanwhile wins; the work then ends without a trace.
   */
  untilChosen(target, user) {
    const key = this.keyOf(target, user), began = this._choices[key] || 0;
    return () => (this._choices[key] || 0) === began;
  }

  /**
   * A person chose: what is still being fetched for the background before is given up, a picture still being
   * copied for an earlier choice too. `again`: the same choice, saved now; a later one goes on.
   */
  chose(target, user, { again = false } = {}) {
    const key = this.keyOf(target, user);
    if (!again) this._latest[key] = (this._latest[key] || 0) + 1;
    this._choices[key] = (this._choices[key] || 0) + 1;
    delete this._rotating[key];
  }

  /** The measured wallpaper library (traits from each picture's pixels, cached per user). */
  get library() {
    return this._library || (this._library = new WallpaperLibrary(this.appServer));
  }

  /** Measures the user's local wallpapers in the background, so a described change is quick. */
  scheduleLibraryWarm(user) {
    if (this._warmTimer || !user?.home) return;
    this._warmTimer = setTimeout(async () => {
      try {
        const state = await this.loadTargetState("desktop", user);
        await this.library.warm(user, { dyn: state.config.dynamicConfig || {}, extraFiles: [state.config.value] });
      } catch (error) {
        this.log.warn("Measuring the wallpaper library failed", { error: error?.message });
      }
    }, LIBRARY_WARM_DELAY_MS);
    this._warmTimer.unref?.();
  }

  async initializeTimersOnStartup() {
    // The desktop follows the style: a style or light/dark change re-resolves its picture.
    try {
      const configService = await this.appServer.getService("OSConfigurationService");
      this._stopAppearance = configService.onSettingsSaved?.((name, settings) => {
        if (name !== "appearance") return;
        this.appServer.getService("OSIdentityService")
          .then((identity) => this.appearanceChanged(settings, identity.getCurrentUser()))
          .catch((error) => this.log.warn("Following the style's wallpaper failed", { error: error?.message }));
      });
    } catch (error) {
      this.log.warn("Could not follow style changes for the wallpaper", { error: error?.message });
    }
    // 1. The login screen's picture rotates in the login screen's own session (its account owns it)
    await this.setupTimerForTarget("login");

    // 2. Setup timers for the current session user only
    try {
      const identity = await this.appServer.getService("OSIdentityService");
      const daemonUser = identity.getDaemonUser();
      if (daemonUser?.username === "greeter") {
        this.log.info("WallpaperService: Running as greeter; skipping user desktop wallpaper timer initialization.");
        return;
      }
      const currentUser = identity.getCurrentUser();
      if (currentUser && identity.isRegularLoginUser(currentUser)) {
        this.scheduleLibraryWarm(currentUser);
        await this.removeAbandonedCopies(currentUser);
        const state = await this.loadTargetState("desktop", currentUser);
        if (state?.config?.type === "dynamic") {
          await this.setupTimerForTarget("desktop", currentUser);
        }
      }
    } catch (err) {
      this.log.warn("Failed to initialize user wallpaper timers on startup:", err);
    }
  }

  async loadTargetState(target, user) {
    const configService = await this.appServer.getService("OSConfigurationService");
    if (target === "desktop") {
      if (!user) {
        return {
          config: DEFAULT_WALLPAPER_CONFIG,
          resolved: FALLBACK_WALLPAPER,
          lastRotated: 0
        };
      }
      const state = await configService.getSettings("wallpaper-state", user);
      const config = effectiveConfig(state.config);
      // Follow theme: the picture is resolved on every read from the style, the mode and the
      // cycle position (state.follow), so a style or mode change needs no write.
      const follow = isFollowConfig(config) ? await this.followView(user, state) : null;
      return {
        config,
        resolved: (follow ? follow.url : config.type === "theme" ? await this.styleWallpaperUrl(user, config) : state.resolved) || FALLBACK_WALLPAPER,
        lastRotated: state.lastRotated || 0,
        ...(state.follow ? { follow: state.follow } : {}),
        ...(follow ? { view: follow } : {}),
        ...(state.picture ? { picture: state.picture } : {}),
        ...(state.traits ? { traits: state.traits } : {})
      };
    } else {
      // The login screen and lock are system-wide: "follow the style" there is the default style's
      // default picture (DEFAULT_WALLPAPER_URL serves it from the image; no person's theme is read).
      const state = await configService.getSystemWallpaperState();
      // Follow theme is per person: on the login screen it is the default style's default picture.
      const config = !state.config || isFollowConfig(state.config) ? DEFAULT_LOGIN_CONFIG : state.config;
      return {
        config,
        resolved: (config.type === "theme" ? FALLBACK_WALLPAPER : state.resolved) || FALLBACK_WALLPAPER,
        lastRotated: state.lastRotated || 0
      };
    }
  }

  /** The person's style and mode: { themeId, mode }. */
  async appearanceOf(user) {
    const configService = await this.appServer.getService("OSConfigurationService");
    const appearance = await configService.getSettings("appearance", user) || {};
    return { themeId: appearance.themeId || null, mode: appearance.theme === "light" ? "light" : "dark" };
  }

  /**
   * What Follow theme shows now (themes spec §4.1): the cycle position's picture among the style's
   * pictures for the mode (the first when the position is not in this list: another style, or a
   * picture that does not suit the mode), or the style's provider picture once one is saved.
   * { url, next, itemId, name, count, themeId, pictureThemeId, mode, provider, showing, interval, offline }
   */
  async followView(user, state = {}) {
    let cycle = null;
    let appearance = { themeId: null, mode: "dark" };
    try {
      appearance = await this.appearanceOf(user);
      const themes = await this.appServer.getService("ThemeService");
      cycle = await themes.wallpaperCycle(appearance.themeId, { mode: appearance.mode });
    } catch (error) {
      this.log.warn("The style's wallpapers could not be read; the default picture shows", { error: error?.message });
    }
    const dyn = effectiveConfig(state.config).dynamicConfig || {};
    const interval = followInterval(dyn, cycle);
    const offline = Boolean(this.online?.offline);
    if (!cycle) return { url: FALLBACK_WALLPAPER, next: null, count: 0, themeId: appearance.themeId, mode: appearance.mode, provider: null, showing: "default", interval, offline };
    const at = state.follow || {};
    const providerShown = Boolean(cycle.provider && at.provider && at.themeId === cycle.themeId && state.resolved);
    const index = Math.max(0, cycle.items.findIndex((item) => item.id === at.itemId && at.pictureThemeId === cycle.pictureThemeId));
    const item = cycle.items[index];
    const next = cycle.items.length > 1 ? cycle.items[(index + 1) % cycle.items.length] : null;
    return {
      url: providerShown ? state.resolved : item.url,
      ...(providerShown ? {} : { version: item.version, itemId: item.id, name: item.name }),
      next: next ? `${next.url}?v=${next.version}` : null,
      count: cycle.items.length, themeId: cycle.themeId, pictureThemeId: cycle.pictureThemeId, mode: appearance.mode,
      provider: cycle.provider ? { source: cycle.provider.source, ...(cycle.provider.query ? { query: cycle.provider.query } : {}) } : null,
      // "theme": the style's pictures; "provider": its online picture; "fallback": its offline pictures.
      showing: providerShown ? "provider" : cycle.provider ? "fallback" : "theme",
      interval, offline,
    };
  }

  /**
   * Follow theme moves on (timer, catch-up or "Next background"): the style's provider gives a new
   * picture when the style names one and the machine is online; otherwise the next of the style's
   * pictures for the mode. Never turns Follow theme into a choice. { changed, url, name, reason? }
   */
  async rotateFollow(user, wanted = this.untilChosen("desktop", user)) {
    const configService = await this.appServer.getService("OSConfigurationService");
    const state = await configService.getSettings("wallpaper-state", user) || {};
    const view = await this.followView(user, state);
    if (!view.count && !view.provider) return { changed: false, url: view.url, reason: "the style has no pictures" };
    state.config = effectiveConfig(state.config);
    if (view.provider) {
      if (this.online?.offline) {
        this._skippedOffline.set(`desktop:${user?.username || ""}`, { target: "desktop", user });
      } else {
        const picture = await this.pickPicture({ ...state.config.dynamicConfig, ...view.provider, source: view.provider.source }).catch(() => null);
        const cachePath = path.join(user?.home || "", ".config", "desktop-config", "current-desktop-wallpaper.jpg");
        const cached = Boolean(picture) && await this.cachePicture(picture, cachePath, wanted);
        if (!wanted()) return { changed: false, url: view.url, reason: CHOSEN_MEANWHILE };
        if (cached) {
          state.follow = { themeId: view.themeId, provider: true };
          state.resolved = "/assets/current-desktop-wallpaper.jpg";
          state.picture = picture;
          state.lastRotated = Date.now();
          delete state.traits;
          if (!await this.saveUnlessChosen("desktop", state, user, wanted)) return { changed: false, url: view.url, reason: CHOSEN_MEANWHILE };
          await this.emitWallpaperChanged(user);
          return { changed: true, url: `${state.resolved}?v=${state.lastRotated}`, name: pictureName(picture), source: view.provider.source };
        }
      }
    }
    if (view.count < 2 && view.showing !== "provider") return { changed: false, url: view.url, reason: "the style has only one picture for this mode" };
    const themes = await this.appServer.getService("ThemeService");
    const cycle = await themes.wallpaperCycle(view.themeId, { mode: view.mode });
    const index = view.showing === "provider" ? -1 : cycle.items.findIndex((item) => item.id === view.itemId);
    const next = cycle.items[(index + 1) % cycle.items.length];
    state.follow = { themeId: cycle.themeId, pictureThemeId: cycle.pictureThemeId, itemId: next.id };
    state.resolved = next.url;
    state.picture = next.url;
    state.lastRotated = Date.now();
    delete state.traits;
    if (!await this.saveUnlessChosen("desktop", state, user, wanted)) return { changed: false, url: view.url, reason: CHOSEN_MEANWHILE };
    await this.emitWallpaperChanged(user);
    return { changed: true, url: next.url, name: next.name, source: THEME_SOURCE };
  }

  /**
   * The picture the person's style shows now (themes spec §4): their style and light/dark mode,
   * the chosen item of its set (config.value) or its first. Null when there is none.
   */
  async styleWallpaperUrl(user, config = DEFAULT_WALLPAPER_CONFIG) {
    try {
      const configService = await this.appServer.getService("OSConfigurationService");
      const appearance = await configService.getSettings("appearance", user) || {};
      const themes = await this.appServer.getService("ThemeService");
      const found = await themes.resolveWallpaper(appearance.themeId, { mode: appearance.theme === "light" ? "light" : "dark", itemId: config?.value || null });
      return found?.url || null;
    } catch (error) {
      this.log.warn("The style's wallpaper could not be resolved; the default picture shows", { error: error?.message });
      return null;
    }
  }

  /**
   * After an appearance save: when the desktop follows the style and the style or the mode
   * changed, the desktop is told its picture changed. A personal choice is left alone.
   */
  async appearanceChanged(settings, user) {
    const key = `${settings?.themeId || ""}|${settings?.theme || ""}`;
    const userKey = user?.username || "default";
    this._appearanceSeen ||= new Map();
    const before = this._appearanceSeen.get(userKey);
    this._appearanceSeen.set(userKey, key);
    if (before === key) return false;
    const state = await this.loadTargetState("desktop", user);
    const follow = isFollowConfig(state.config);
    if (state.config?.type !== "theme" && !follow) return false;
    // Another style may name another interval; the cycle keeps its time, the timer is re-armed.
    if (follow) await this.setupTimerForTarget("desktop", user, true);
    await this.emitWallpaperChanged(user);
    return true;
  }

  async saveTargetState(target, state, user) {
    const configService = await this.appServer.getService("OSConfigurationService");
    const { view, ...stored } = state; // the view is worked out on every read, never stored
    state = stored;
    if (target === "desktop") {
      await configService.saveSettings("wallpaper-state", state, user);
    } else {
      await configService.saveSystemWallpaperState(state);
    }
  }

  /** Where the login screen's picture is saved (helpers/login-screen.js). */
  async loginScreen() {
    return (await this.appServer.getService("OSConfigurationService")).loginScreen;
  }

  /** Runs `work` after what waits under the same name, also when that failed: two of a kind never overlap. */
  inOrder(name, work) {
    const done = (this._queues[name] || Promise.resolve()).then(work, work);
    this._queues[name] = done.catch(() => {}); // the caller hears of a failure, the queue goes on
    return done;
  }

  /**
   * Saves a background that was fetched or picked over time, unless the person chose another one meanwhile.
   * Every write of a background goes through inOrder("save:…"): the last choice is the one that stays.
   * @returns {Promise<boolean>} whether it was saved
   */
  saveUnlessChosen(target, state, user, wanted, { choice = false } = {}) {
    return this.inOrder(`save:${this.keyOf(target, user)}`, async () => {
      if (!wanted()) return false;
      if (choice) this.chose(target, user);
      await this.saveTargetState(target, state, user);
      if (choice) this.chose(target, user, { again: true }); // also over a rotation that began while this was being saved
      return true;
    });
  }

  /** Stops a target's rotation timer. */
  stopTimer(timerKey) {
    clearTimeout(this.timers[timerKey]);
    delete this.timers[timerKey];
  }

  async setupTimerForTarget(target, user, skipInitialRotation = false) {
    // One at a time for each picture: the timer at startup and a choice made meanwhile would each remove
    // the other's timer, or leave a second one running over the choice.
    const timerKey = this.keyOf(target, user);
    const arm = () => this._armTimer(timerKey, target, user, skipInitialRotation);
    await (await this.inOrder(`timer:${timerKey}`, arm))?.();
  }

  /** Reads the state and sets the timer. Returns the first rotation when it is due now; the next caller does not wait for it. */
  async _armTimer(timerKey, target, user, skipInitialRotation) {
    // A person's session may not change the login screen on its own; its own session rotates it.
    const state = target !== "login" || (await this.loginScreen()).own ? await this.loadTargetState(target, user) : null;
    this.stopTimer(timerKey);
    if (!state) return;
    // A timer armed after destroy() (a slow read at startup) would outlive the service.
    if (this._destroyed) return;
    if (state.config.type === "dynamic") {
      const follow = state.view || null;
      // Follow theme: the person's, the style's or the OS interval (followInterval). Other
      // sources: at most once a day (Settings offers only intervals at or above this).
      const intervalMs = follow ? follow.interval.ms : Math.max(MIN_ROTATION_MS, Number(state.config.dynamicConfig?.intervalMs) || MIN_ROTATION_MS);
      const elapsed = Date.now() - (state.lastRotated || 0);
      // A desktop that never rotated starts on the style's first picture and keeps it a full interval.
      if (follow && !state.lastRotated) skipInitialRotation = true;

      const rotateAction = async () => {
        try {
          await this.rotateWallpaperForTarget(target, user, true);
        } catch (err) {
          this.log.error(`Rotation failed for ${timerKey}:`, err);
        }
      };

      if (skipInitialRotation) {
        this.timers[timerKey] = setInterval(rotateAction, intervalMs);
      } else if (elapsed >= intervalMs || !state.resolved || state.resolved === FALLBACK_WALLPAPER) {
        this.timers[timerKey] = setInterval(rotateAction, intervalMs);
        return rotateAction;
      } else {
        const remaining = intervalMs - elapsed;
        this.timers[timerKey] = setTimeout(() => {
          this.timers[timerKey] = setInterval(rotateAction, intervalMs);
          void rotateAction();
        }, remaining);
      }
    }
  }

  async saveBackgroundSettings(target, config, user) {
    if (!["desktop", "login"].includes(target)) throw new Error("Invalid target background");
    if (config?.type === "image") config = { ...config, value: ownPicture(config.value, user) };
    this.chose(target, user);
    const key = this.keyOf(target, user), choice = this._latest[key];
    // A large picture, or one on a slow disk, is copied before its turn: it never holds up what is chosen after it.
    let copied = null;
    if (target === "desktop" && config.type === "image") {
      try { copied = await this._copyBeside(config.value, user); }
      catch (error) {
        if (this._latest[key] === choice) throw error;
        return { success: true, replaced: true }; // something else was chosen meanwhile
      }
    }
    // One at a time, and only the latest choice: one replaced while it was being copied or waiting leaves nothing.
    const saved = await this.inOrder(`save:${key}`, () => (this._latest[key] === choice ? this._saveChoice(target, config, user, copied) : null))
      .finally(() => copied && rm(copied, { force: true }).catch(() => {}));
    if (!saved) return { success: true, replaced: true };
    const { follow, dynamic } = saved;
    await this.setupTimerForTarget(target, user, dynamic);

    // Follow theme shows the style's picture at once; it does not skip to the next one.
    if (dynamic && !follow) {
      await this.rotateWallpaperForTarget(target, user, true);
    } else {
      await this.emitWallpaperChanged(user);
    }
    return { success: true };
  }

  desktopPictureFile(user) { return path.join(user.home, ".config", "desktop-config", "current-desktop-wallpaper.jpg"); }

  /** Copies left beside the shown picture by a server that was stopped while copying. One that still runs keeps its own. */
  async removeAbandonedCopies(user) {
    const shown = this.desktopPictureFile(user), folder = path.dirname(shown), start = `${path.basename(shown)}.`;
    for (const name of await readdir(folder).catch(() => [])) {
      const pid = name.startsWith(start) && /^(\d+)\.[\w-]+\.part$/u.exec(name.slice(start.length))?.[1];
      if (!pid) continue;
      try { process.kill(Number(pid), 0); }
      catch (error) { if (error.code === "ESRCH") await rm(path.join(folder, name), { force: true }).catch(() => {}); }
    }
  }

  /** Copies a person's own picture to a file beside the shown one. Null: it needs no copy. One that can't be read is an error. */
  async _copyBeside(picture, user) {
    if (typeof picture !== "string" || !picture.startsWith("/") || picture.startsWith("/assets/")) return null;
    const shown = this.desktopPictureFile(user), beside = `${shown}.${process.pid}.${randomUUID()}.part`;
    try {
      await mkdir(path.dirname(shown), { recursive: true });
      await copyFile(picture, beside);
      if (process.getuid?.() === 0 && shown.includes("/home/")) {
        const owner = (await this.appServer.getService("OSIdentityService")).resolveUserByName(/\/home\/([^/]+)/u.exec(shown)?.[1]);
        if (owner) await chown(beside, Number(owner.uid), Number(owner.gid));
      }
      return beside;
    } catch (error) {
      this.log.error("The chosen wallpaper could not be copied", { code: error?.code });
      await rm(beside, { force: true }).catch(() => {});
      throw unreadablePicture();
    }
  }

  /** The part of a choice that writes: its picture (`copied`: _copyBeside's file) and the settings. */
  async _saveChoice(target, config, user, copied = null) {
    const state = await this.loadTargetState(target, user);
    delete state.view;
    // Every save is the person's own choice (isDefaultConfig), Follow theme included.
    config = { ...config, chosen: true };
    if (target === "login" && isFollowConfig(config)) config = { ...DEFAULT_LOGIN_CONFIG, chosen: true };
    if (isFollowConfig(config)) {
      // The person's interval only when they picked one; otherwise the style's (followInterval).
      const dyn = { ...(config.dynamicConfig || {}) };
      if (!(Number(dyn.intervalMs) > 0)) delete dyn.intervalMs;
      config = { ...config, dynamicConfig: dyn };
    }
    state.config = config;
    delete state.traits;

    if (config.type === "theme") {
      // Follow the style: nothing copied; the picture is resolved on every read.
      state.config = { ...config, value: typeof config.value === "string" ? config.value : "" };
      state.resolved = target === "desktop" ? await this.styleWallpaperUrl(user, state.config) || FALLBACK_WALLPAPER : FALLBACK_WALLPAPER;
    } else if (config.type === "color" || config.type === "gradient") {
      state.resolved = config.value;
    } else if (config.type === "image") {
      let val = config.value || FALLBACK_WALLPAPER;
      // A style's picture for the login screen: the greeter reads no person's themes, so the
      // file is copied like any local picture (themes spec §4).
      const themed = target === "login" && /^\/assets\/themes\/([^/]+)\/(.+)$/u.exec(val);
      if (themed) {
        const themes = await this.appServer.getService("ThemeService");
        const file = await themes.themeAssetFile(decodeURIComponent(themed[1]), decodeURIComponent(themed[2])).catch(() => null);
        if (file) val = file;
      }
      if (val.startsWith("/") && !val.startsWith("/assets/")) {
        if (target === "login") {
          await (await this.loginScreen()).savePicture(val);
          state.resolved = "/assets/current-login-wallpaper.jpg";
        } else if (copied) {
          this.chose(target, user, { again: true }); // a rotation that began during the copy no longer writes this file
          await rename(copied, this.desktopPictureFile(user));
          state.resolved = "/assets/current-desktop-wallpaper.jpg";
        } else {
          state.resolved = val;
        }
      } else {
        state.resolved = val;
      }
    }

    const follow = target === "desktop" && isFollowConfig(config);
    if (follow) {
      delete state.picture;
      state.resolved = null;
    }
    await this.saveTargetState(target, state, user);
    this.chose(target, user, { again: true }); // also over a rotation that began while this was being saved
    return { follow, dynamic: config.type === "dynamic" };
  }

  async rotateWallpaperForTarget(target, user, force = false, isManual = false) {
    const timerKey = this.keyOf(target, user);
    if (this._rotating[timerKey]) {
      return this._rotating[timerKey];
    }

    const wanted = this.untilChosen(target, user);
    const doRotation = async () => {
      const state = await this.loadTargetState(target, user);
      if (state.config.type !== "dynamic") return state.resolved || FALLBACK_WALLPAPER;
      if (target === "desktop" && isFollowConfig(state.config)) {
        const done = await this.rotateFollow(user, wanted);
        if (isManual) await this.setupTimerForTarget(target, user, true);
        return done.url || state.resolved || FALLBACK_WALLPAPER;
      }

      if (isManual) {
        await this.setupTimerForTarget(target, user, true);
      }

      const dyn = state.config.dynamicConfig || {};
      const source = dyn.source || "wallhaven";
      let url = null;

      if (source !== "folder" && this.online?.offline) {
        if (target === "desktop" || (await this.loginScreen()).own) this._skippedOffline.set(timerKey, { target, user });
        this.log.info(`Dynamic wallpaper rotation for ${timerKey} waits for the network`);
        return state.resolved || FALLBACK_WALLPAPER;
      }
      this._skippedOffline.delete(timerKey);

      try {
        if (source === "wallhaven") {
          url = await this.fetchWallhaven(dyn);
        } else if (source === "bing") {
          url = await this.fetchBing();
        } else if (source === "nasa") {
          url = await this.fetchNasa();
        } else if (source === "picsum") {
          url = `https://picsum.photos/1920/1080?random=${Date.now()}`;
        } else if (source === "folder") {
          url = await this.pickRandomFromFolder(dyn.folderPath);
        }

        if (url) {
          let resolvedValue = url;
          if (target === "login") {
            // Always a copy: the login screen reads no person's folder and shows no remote address.
            const store = await this.loginScreen();
            if (!wanted()) return state.resolved || FALLBACK_WALLPAPER;
            if (!url.startsWith("http")) await store.savePicture(url);
            else if (!await store.savePictureFrom(async (file) => await this.downloadAndCacheWallpaper(url, file, wanted) && wanted())) return state.resolved || FALLBACK_WALLPAPER;
            resolvedValue = `/assets/current-login-wallpaper.jpg`;
          } else if (url.startsWith("http")) {
            const cachePath = path.join(user.home, ".config", "desktop-config", "current-desktop-wallpaper.jpg");
            const cached = await this.downloadAndCacheWallpaper(url, cachePath, wanted);
            // Never point the screen at a remote URL: a failed download keeps the last picture.
            if (!cached) return state.resolved || FALLBACK_WALLPAPER;
            resolvedValue = `/assets/current-desktop-wallpaper.jpg`;
          }

          const before = state.resolved || FALLBACK_WALLPAPER;
          state.resolved = resolvedValue;
          state.lastRotated = Date.now();
          if (url) state.picture = url;
          delete state.traits; // a new, unmeasured picture
          if (!await this.saveUnlessChosen(target, state, user, wanted)) return before;
          await this.emitWallpaperChanged(user);
        }
      } catch (err) {
        this.log.error(`Failed to rotate dynamic wallpaper for ${timerKey}:`, err);
      }

      return state.resolved || FALLBACK_WALLPAPER;
    };

    const promise = doRotation().finally(() => {
      if (this._rotating[timerKey] === promise) delete this._rotating[timerKey];
    });
    this._rotating[timerKey] = promise;
    return promise;
  }

  /**
   * "Change my background" (2026-12-04): a new picture now, whatever the desktop is set to. A
   * rotating desktop rotates; a fixed one gets one new picture from its source (the default
   * online collection when it has none) and stays fixed on it. Says whether it changed, so the
   * caller never reports a change that did not happen.
   * @returns {Promise<{changed:boolean, url:string, picture?:string, source?:string, reason?:string}>}
   */
  async changeDesktopNow(user, { match = "" } = {}) {
    const wanted = this.untilChosen("desktop", user);
    const state = await this.loadTargetState("desktop", user);
    const own = state.config.dynamicConfig;
    const dyn = own?.source && own.source !== THEME_SOURCE ? own : { ...ONLINE_DYNAMIC_DEFAULTS, ...(own?.query ? { query: own.query } : {}) };
    const want = parseDescription(match);
    if (!isEmptyWant(want)) return this.changeDesktopToMatch(user, state, dyn, want, wanted);
    // Follow theme ("Next background", themes spec §4.1): the style's next picture, the cycle
    // timer starts again, and the desktop keeps following the style (not a choice).
    if (isFollowConfig(state.config)) {
      const done = await this.rotateFollow(user);
      if (done.changed) await this.setupTimerForTarget("desktop", user, true);
      const previous = state.view?.name || pictureName(state.picture || "");
      return {
        changed: done.changed, url: done.url, source: done.source || THEME_SOURCE,
        ...(done.changed ? { picture: done.name } : { reason: done.reason }),
        ...(done.changed && previous ? { previous } : {}),
      };
    }
    const picture = await this.pickPicture(dyn).catch((error) => {
      this.log.warn("Wallpaper: picking a new picture failed", { source: dyn.source, error: error?.message });
      return null;
    });
    if (!picture) return { changed: false, url: state.resolved, source: dyn.source, reason: `no new picture found from the ${dyn.source} source (offline, or nothing matched)` };
    const cachePath = path.join(user?.home || "", ".config", "desktop-config", "current-desktop-wallpaper.jpg");
    const cached = await this.cachePicture(picture, cachePath, wanted);
    if (!wanted()) return { changed: false, url: state.resolved, source: dyn.source, reason: CHOSEN_MEANWHILE };
    if (!cached) return { changed: false, url: state.resolved, source: dyn.source, reason: "the new picture could not be saved" };
    const previous = pictureName(state.picture || state.config.value), before = state.resolved;
    state.resolved = "/assets/current-desktop-wallpaper.jpg";
    state.lastRotated = Date.now();
    state.picture = picture;
    if (state.config.type !== "dynamic") state.config = { ...state.config, type: "image", value: picture };
    delete state.traits;
    if (!await this.saveUnlessChosen("desktop", state, user, wanted, { choice: true })) return { changed: false, url: before, source: dyn.source, reason: CHOSEN_MEANWHILE };
    await this.emitWallpaperChanged(user);
    // Names, not paths: the reply says what the pictures are, never where (pictureName).
    return { changed: true, url: `${state.resolved}?v=${state.lastRotated}`, picture: pictureName(picture), ...(previous ? { previous } : {}), source: dyn.source };
  }

  /**
   * "Something calm and dark" (2026-12-09): a picture whose measured look meets every trait the
   * description names, chosen among the best few and never the current one. Local pictures
   * always count; the online collection too unless the source is a local folder. When nothing
   * meets it, nothing changes and the reason names the closest picture's look.
   */
  async changeDesktopToMatch(user, state, dyn, want, wanted = this.untilChosen("desktop", user)) {
    const result = await this.library.match(user, want, {
      dyn, extraFiles: [state.config.value], online: dyn.source !== "folder", current: state.picture || state.config.value || null,
    });
    const asked = want.text;
    const considered = result.considered.local + result.considered.online;
    if (!result.pick) {
      const closest = named(publicEntry(result.closest));
      const looked = considered ? `${considered} pictures (${result.considered.local} on this computer, ${result.considered.online} online)` : "no pictures (none could be measured)";
      return {
        changed: false, url: state.resolved, source: dyn.source, asked, considered: result.considered,
        reason: `nothing matched "${asked}": looked at ${looked}${closest ? `; the closest is ${closest.looks.join(", ")} (it is not ${closest.unmet.join(" or ")})` : ""}`,
        ...(closest ? { closest } : {}),
      };
    }
    const pick = result.pick;
    const cachePath = path.join(user?.home || "", ".config", "desktop-config", "current-desktop-wallpaper.jpg");
    const cached = await this.cachePicture(pick.picture, cachePath, wanted);
    if (!wanted()) return { changed: false, url: state.resolved, source: dyn.source, asked, reason: CHOSEN_MEANWHILE };
    if (!cached) return { changed: false, url: state.resolved, source: dyn.source, asked, reason: "the chosen picture could not be saved" };
    const previous = pictureName(state.picture || state.config.value), before = state.resolved;
    state.resolved = "/assets/current-desktop-wallpaper.jpg";
    state.lastRotated = Date.now();
    state.picture = pick.picture;
    state.traits = pick.traits;
    // A described picture is the person's choice; Follow theme would put the style's back.
    if (state.config.type !== "dynamic" || isFollowConfig(state.config)) state.config = { ...state.config, type: "image", value: pick.picture, chosen: true };
    delete state.view;
    if (!await this.saveUnlessChosen("desktop", state, user, wanted, { choice: true })) return { changed: false, url: before, source: dyn.source, asked, reason: CHOSEN_MEANWHILE };
    await this.emitWallpaperChanged(user);
    const chosen = named(publicEntry(pick));
    this.log.info("Wallpaper changed to match a description", { asked, picture: pick.picture, luminance: chosen.luminance, colourfulness: chosen.colourfulness, considered: result.considered });
    return {
      changed: true, url: `${state.resolved}?v=${state.lastRotated}`, picture: pictureName(pick.picture), ...(previous ? { previous } : {}), source: pick.origin === "online" ? dyn.source : "library",
      asked, looks: chosen.looks, chosen, considered: result.considered,
      ...(pick.fit?.missingWords?.length ? { note: `nothing found is tagged ${pick.fit.missingWords.map((w) => `"${w}"`).join(", ")}; chosen by look only` } : {}),
    };
  }

  /**
   * The wallpapers to choose from, each with its measured look (luminance, contrast,
   * colourfulness, colours, words like "dark", "calm", "blue") -- ranked and filtered by a
   * description when one is given. For Settings' picker and for "which of my wallpapers are dark?".
   */
  async findWallpapers(user, { match = "", online = false, limit = 24 } = {}) {
    const state = await this.loadTargetState("desktop", user);
    const dyn = state.config.dynamicConfig || {};
    const want = parseDescription(match);
    const described = !isEmptyWant(want);
    const result = await this.library.match(user, described ? want : null, { dyn, extraFiles: [state.config.value], online, current: null });
    const list = result.ranked;
    return {
      ...(described ? { asked: want.text } : {}),
      considered: result.considered,
      wallpapers: list.slice(0, limit).map(publicEntry),
      ...(described && !list.length && result.closest ? { closest: publicEntry(result.closest) } : {}),
    };
  }

  /** One picture from a dynamic source: a URL or a local file. */
  async pickPicture(dyn = {}) {
    const source = dyn.source || "wallhaven";
    if (source === "wallhaven") return this.fetchWallhaven(dyn);
    if (source === "bing") return this.fetchBing();
    if (source === "nasa") return this.fetchNasa();
    if (source === "picsum") return `https://picsum.photos/1920/1080?random=${Date.now()}`;
    if (source === "folder") return this.pickRandomFromFolder(dyn.folderPath);
    return null;
  }

  /** Puts a picture (URL or local file) at the cache path the desktop shows. */
  async cachePicture(picture, cachePath, wanted = () => true) {
    if (/^https?:/u.test(picture)) return this.downloadAndCacheWallpaper(picture, cachePath, wanted);
    try {
      await mkdir(path.dirname(cachePath), { recursive: true });
      if (!wanted()) return false;
      await copyFile(picture, cachePath);
      return true;
    } catch (error) {
      this.log.warn("Wallpaper: copying the picture failed", { picture, error: error?.message });
      return false;
    }
  }

  async fetchWallhaven(dyn) {
    const cats = dyn.categories || "111";
    const purity = "100"; // safe for work only, whatever an older setting says
    const sorting = dyn.sorting || "random";
    const topRange = dyn.topRange || "1M";
    const ratios = dyn.ratios || "16x9";

    let url = `https://wallhaven.cc/api/v1/search?categories=${cats}&purity=${purity}&sorting=${sorting}`;
    if (sorting === "toplist") {
      url += `&topRange=${topRange}`;
    }
    if (ratios && ratios !== "all") {
      url += `&ratios=${ratios}`;
    }
    if (dyn.query) {
      url += `&q=${encodeURIComponent(dyn.query)}`;
    }
    
    const data = await fetchJson(url, { headers: { "User-Agent": "AppMageOS/0.1" } });
    if (data?.data?.length > 0) {
      return data.data[0].path;
    }
    return null;
  }

  async fetchBing() {
    const data = await fetchJson("https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=en-US");
    if (data?.images?.length > 0) {
      return `https://www.bing.com${data.images[0].url}`;
    }
    return null;
  }

  async fetchNasa() {
    const data = await fetchJson("https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY");
    if (data?.media_type === "image") {
      return data.hdurl || data.url;
    }
    return null;
  }

  async pickRandomFromFolder(folderPath) {
    if (!folderPath || !(await fileExistsSafe(folderPath))) return null;
    const rawFiles = await readdir(folderPath).catch(() => []);
      const files = rawFiles.filter(file => {
      const ext = path.extname(file).toLowerCase();
      return [".jpg", ".jpeg", ".png", ".webp"].includes(ext);
    });
    if (files.length === 0) return null;
    const randomFile = files[Math.floor(Math.random() * files.length)];
    return path.join(folderPath, randomFile);
  }

  async downloadAndCacheWallpaper(url, cachePath, wanted = () => true) {
    try {
      this.log.info(`Downloading dynamic wallpaper: ${url} -> ${cachePath}`);
      const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const type = String(response.headers.get("content-type") || "");
      if (!/^image\//iu.test(type)) throw new Error(`not a picture (${type.slice(0, 60) || "no content type"})`);
      if (Number(response.headers.get("content-length")) > MAX_PICTURE_BYTES) throw new Error("picture too large");
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length || buffer.length > MAX_PICTURE_BYTES) throw new Error("empty or too large picture");
      await mkdir(path.dirname(cachePath), { recursive: true });
      // Written beside it, then moved over: the shown picture is never half-replaced.
      const partial = `${cachePath}.${process.pid}.${randomUUID()}.part`;
      try {
        await writeFile(partial, buffer);
        if (!wanted()) throw new Error(CHOSEN_MEANWHILE);
        await rename(partial, cachePath);
      } catch (error) {
        await rm(partial, { force: true }).catch(() => {});
        throw error;
      }
      
      if (process.getuid?.() === 0 && cachePath.includes("/home/")) {
        const match = cachePath.match(/\/home\/([^/]+)/);
        if (match) {
          const username = match[1];
          const identity = await this.appServer.getService("OSIdentityService");
          const user = identity.resolveUserByName(username);
          if (user) {
            await chown(cachePath, Number(user.uid), Number(user.gid));
          }
        }
      }
      return true;
    } catch (err) {
      this.log.warn("Wallpaper download not saved; the last picture stays", { cachePath, error: err?.message });
      return false;
    }
  }

  /** Back online: the rotations skipped while offline run now, once. */
  async rotateSkipped() {
    const skipped = [...this._skippedOffline.values()];
    this._skippedOffline.clear();
    for (const { target, user } of skipped) {
      await this.rotateWallpaperForTarget(target, user, true).catch((error) => this.log.warn("Catch-up wallpaper rotation failed", { error: error?.message }));
    }
    return skipped.length;
  }

  async emitWallpaperChanged(user) {
    const payload = await this.getWallpapers({ osUser: user });
    this.appServer.io.emit("desktop-wallpaper-changed", { url: payload.desktop, wallpapers: payload });
    this.appServer.io.emit("login-wallpaper-changed", { url: payload.login, wallpapers: payload });
    this.appServer.io.emit("lock-wallpaper-changed", { url: payload.lock, wallpapers: payload });
    this.appServer.io.emit("wallpaper-changed", payload);
  }

  async getWallpapers(context) {
    let user = null;
    let personal = false;
    try {
      const identity = await this.appServer.getService("OSIdentityService");
      user = identity.getCurrentUser();
      // A signed-in person's own session, the live session's too (not the greeter's, which has no
      // person's style).
      personal = Boolean(user?.home) && identity.getDaemonUser?.()?.username !== "greeter";
    } catch (e) {
      // Safe fallback
    }

    const desktopState = await this.loadTargetState("desktop", user);
    const loginState = await this.loadTargetState("login");
    const follow = desktopState.view || null;
    // Versioned style pictures can be cached for good and scaled to the screen (spec §4.1).
    const desktop = follow?.version && desktopState.resolved === follow.url ? `${follow.url}?v=${follow.version}` : desktopState.resolved || FALLBACK_WALLPAPER;
    // The lock screen shows the signed-in person's desktop picture while the login screen keeps its
    // default; an administrator's own login picture is shown on the lock screen too.
    const loginDefault = !loginState.config?.chosen && loginState.config?.type === "theme";
    const lock = personal && loginDefault ? desktop : loginState.resolved || FALLBACK_WALLPAPER;

    return {
      desktop,
      login: loginState.resolved || FALLBACK_WALLPAPER,
      lock,
      desktopConfig: desktopState.config,
      loginConfig: loginState.config,
      // For a dynamic wallpaper the paths above stay the same; these show a change.
      desktopPicture: desktopState.picture || desktopState.config?.value || null,
      desktopChangedAt: desktopState.lastRotated || 0,
      // Follow theme, for Settings and the desktop: what is shown and why (themes spec §4.1).
      ...(follow ? { desktopFollow: follow } : {}),
      // What the current picture looks like, when it was measured (a described change).
      ...(desktopState.traits ? { desktopLooks: describeTraits(desktopState.traits), desktopTraits: desktopState.traits } : {})
    };
  }

  destroy() {
    this._destroyed = true;
    this.online?.stop();
    this._stopAppearance?.();
    clearTimeout(this._warmTimer);
    for (const key of Object.keys(this.timers)) this.stopTimer(key);
    super.destroy();
  }
}
