import { applyColorScheme } from "../helpers/os-config/ColorScheme.js";
import { describeStyles, matchStyle, looksLike, styleLabel } from "../helpers/os-config/DesktopStyle.js";
import { DEFAULT_THEME_ID } from "../../client/core/ThemeUx.js";
import { loadSettingsSchema, settingSpec, checkSettingValue, settingWaitsFor, readSettingValue, writeSettingValue } from "../helpers/os-config/SettingsSchema.js";
import { available } from "../helpers/availability.js";
import { changePanel, describePanels } from "../helpers/os-config/PanelLayout.js";
import { BaseService, withFileLock, writeJsonAtomic, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readSettingsObjectStrict } from "../helpers/strict-settings-read.js";
import { posixLocaleFor, languageCodeOf, formatsLocaleFor, systemFormatsFrom, systemLanguageFrom, FORMAT_CATEGORIES } from "../helpers/os-config/PosixLocale.js";
import { execFile } from "node:child_process";
import { HISTORY_FILE, addEntry, currentActor, currentThread, describeEntry, diffSettings, historyNote, plainNamesOf, recordableGroup, undoPatch, unrecordedKeys } from "../helpers/settings-history.js";
import { isDeepStrictEqual } from "node:util";
import { APPLIED_FILE, CHANGED_DEFAULTS, dropFrozenDefaults, storedSettings } from "../helpers/settings-defaults.js";
import { mergeSettingsByKey, settingsConflict, settingsRevision } from "../helpers/settings-revision.js";
import { sessionCommand } from "../helpers/session-command.js";
import fs from "node:fs";
import { access, readdir, readFile, writeFile, mkdir, chown } from "node:fs/promises";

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
import os from "node:os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { followSystemTimeZone } from "../helpers/system-time-zone.js";
import { rememberSignInScale } from "../helpers/sign-in-scale.js";
import { LoginScreenStore } from "../helpers/login-screen.js";
import { monitorsFromDisplays } from "../desktop/DisplayLayouts.js";
import { rescueWindows } from "../desktop/WindowRescue.js";

/** The panels take their place on a changed monitor before windows are fitted beside them. */
const RESCUE_AFTER_MS = 600;


const CONFIG_DIR_NAME = "desktop-config";
const CURRENT_FILE = fileURLToPath(import.meta.url);
const DEFAULT_CONFIG_DIR = path.resolve(path.dirname(CURRENT_FILE), "..", "defaults");

/** The scale of the first screen that is on, as the compositor has it (getDisplays), or null. */
function liveScale(displays) {
  const on = (displays || []).find((d) => d?.enabled !== false) || null;
  return on ? Number(on.scale) || 1 : null;
}

export default class OSConfigurationService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.systemConfigDir = config.systemConfigDir || DEFAULT_CONFIG_DIR;
    this.helpers = {};
    this.settingWatchers = new Map();
    this.settingsCache = new Map();
    // Who wants to hear that a settings group was saved (account sync), with who saved it.
    this.changeListeners = new Set();
  }

  /** Call fn(name, settings, { by }) after each save; returns a function that stops it. */
  onSettingsSaved(fn) {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  }

  async initialize() {
    this.log.info("OSConfigurationService: Initializing system configuration manager.");
    this.identity = await this.appServer.getService("OSIdentityService");
    await this.loadHelpers();

    // Run initial hook on helpers, as the person this session server runs as: at startup no
    // request has set a user yet, and every hook that read their files threw "Authenticated OS
    // user context is required" (2026-12-06: new shortcut keys and touchpad gestures never
    // reached existing users).
    await this.runAsSessionOwner(async () => {
      // Before the helpers read anything: defaults changed since the person's files were written
      // reach them unless they chose the old value (helpers/settings-defaults.js).
      if (this.contextManager?.get?.("osUser")) {
        try { await this.applyChangedDefaults(); } catch (err) { this.log.warn("OSConfigurationService: changed defaults not applied", { error: err?.message }); }
      }
      // Follow the system time zone from boot, without waiting on the system bus here.
      Promise.resolve().then(() => this.appServer.getService?.("SystemBusSettingsService")).then(service => service?.followTimezone?.())
        .catch(err => this.log.warn("OSConfigurationService: not following the system time zone", { error: err?.message }));
      for (const helper of Object.values(this.helpers)) {
        if (typeof helper.onInitialize === "function") {
          try {
            await helper.onInitialize(this);
          } catch (err) {
            this.log.error(`Failed to initialize helper:`, err);
          }
        }
      }
    });
  }

  /** Runs fn as the session's own user (uid >= 1000, not the greeter); otherwise as it is. */
  runAsSessionOwner(fn) {
    if (this.contextManager?.get?.("osUser") || typeof this.contextManager?.run !== "function") return fn();
    let info;
    try { info = os.userInfo(); } catch { return fn(); }
    if (!(info.uid >= 1000) || info.username === "greeter") return fn();
    const osUser = { userId: `unix:${info.uid}`, username: info.username, uid: info.uid, gid: info.gid, home: info.homedir, shell: info.shell, roles: ["os:user"] };
    return this.contextManager.run({ userId: osUser.userId, osUser, user: osUser, session: { userId: osUser.userId, user: osUser } }, fn);
  }

  async onServerStop() {
    for (const helper of Object.values(this.helpers)) helper.onDestroy?.();
  }

  async loadHelpers() {
    const helpersDir = path.resolve(path.dirname(CURRENT_FILE), "..", "helpers", "os-config");

    if (await fileExistsSafe(helpersDir)) {
      const rawFiles = await readdir(helpersDir).catch(() => []);
      const files = rawFiles.filter(f => f.endsWith(".js"));
      await Promise.all(files.map(async (file) => {
        try {
          const helperPath = path.join(helpersDir, file);
          const mod = await import(pathToFileURL(helperPath).href);
          const HelperClass = mod.default;
          if (HelperClass) {
            const helperInstance = new HelperClass(this);
            const helperName = path.basename(file, ".js");
            this.helpers[helperName] = helperInstance;
            this.log.info(`OSConfigurationService: Loaded configuration helper '${helperName}'`);
          }
        } catch (err) {
          this.log.error(`Failed to load helper ${file}:`, err);
        }
      }));
    }
  }

  getCurrentUserConfigDir(user = this.identity.requireCurrentUser()) {
    return this.ensureUserConfigDir(user);
  }

  ensureUserConfigDir(user) {
    const baseDir = process.env.XDG_CONFIG_HOME || path.join(user.home, ".config");
    const userConfigDir = path.join(baseDir, CONFIG_DIR_NAME);
    mkdir(userConfigDir, { recursive: true }).then(() => this.chownToUser(userConfigDir, user)).catch(() => {});
    return userConfigDir;
  }

  getCurrentUserPath(userOrSegment, ...segments) {
    if (userOrSegment && typeof userOrSegment === "object" && userOrSegment.home) {
      return path.join(userOrSegment.home, ...segments);
    }
    const user = this.identity.requireCurrentUser();
    const parts = [];
    if (userOrSegment !== undefined) parts.push(userOrSegment);
    return path.join(user.home, ...parts, ...segments);
  }

  async getSettings(name, user = this.identity.requireCurrentUser()) {
    if (!name) throw new Error("Settings name is required");
    
    // Redirect greeter configurations to default user
    if (user && user.username === "greeter") {
      try {
        const greeterSettings = await this.getGreeterSettings();
        const defaultUsername = greeterSettings.defaultUser || "appmage";
        const defaultUser = this.identity.readPasswdUsers().find(u => u.username === defaultUsername);
        if (defaultUser) {
          user = defaultUser;
        }
      } catch (err) {
        this.log.error("Failed to redirect greeter settings:", err);
      }
    }

    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");

    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);
    const systemPath = path.join(this.systemConfigDir, `${safeName}.json`);

    let defaults = (await readJsonSafe(systemPath)) || {};

    // 1. Try reading user settings first
    if (await fileExistsSafe(userPath)) {
      try {
        this.watchSettingsFile(safeName, userPath, user);
        const userSettings = await readJsonSafe(userPath);
        if (userSettings) {
          const merged = { ...defaults, ...userSettings };
          this.settingsCache.set(`${user?.username || 'default'}:${safeName}`, merged);
        return safeName === "locale" ? this.withSystemTimeSettings(merged, userSettings) : merged;
        }
      } catch (err) {
        this.log.warn(`Failed to parse user settings file ${userPath}:`, err);
      }
    }

    // 2. No file yet: the shipped defaults. They are not written into the user's file: a file
    // keeps only what someone chose, so a later change of a default reaches this user
    // (helpers/settings-defaults.js; settings-app.md "What a group file keeps"). The watcher
    // still notices when another process creates the file.
    if (Object.keys(defaults).length > 0) {
      this.watchSettingsFile(safeName, userPath, user);
      return safeName === "locale" ? this.withSystemTimeSettings(defaults, {}) : defaults;
    }

    return {};
  }

  /** OWN is what the person's file keeps (null: unknown, then the language is left as it is). */
  async withSystemTimeSettings(settings, own = null) {
    // The installer writes the chosen language and formats for the whole system (LANG and LC_TIME in
    // /etc/locale.conf); until the person picks others here, that is what this group reads. The
    // login screen reads the same, so it is in the language chosen at install (TASK-897).
    const needsLanguage = own !== null && !own?.language;
    if (!settings?.formats || needsLanguage) {
      const conf = await readFile(this.systemLocaleConf || "/etc/locale.conf", "utf8").catch(() => "");
      const system = systemFormatsFrom(conf);
      if (system && !settings?.formats) settings = { ...settings, formats: system };
      const language = needsLanguage ? systemLanguageFrom(conf) : "";
      if (language) settings = { ...settings, language };
    }
    try {
      const service = await this.appServer.getService("SystemBusSettingsService");
      return { ...settings, ...(await service.getTimeSettings()) };
    } catch (error) {
      this.log.warn(`Failed to read system time settings: ${error.message}`);
      return settings;
    }
  }

  async getLoginUsers() {
    const allUsers = this.identity.readPasswdUsers();
    return allUsers
      .filter(u => this.identity.isRegularLoginUser(u))
      .map(u => u.username);
  }

  async getLoginUserRecords() {
    try {
      const homed = await this.appServer.getService("HomedUserService");
      // Forgot password with this computer's recovery key: administrators on an encrypted
      // computer only (disk-encryption-and-home-storage.md Q5). Status only, never the key.
      const encrypted = await homed.diskProtection().then(status => status?.encrypted === true, () => false);
      return (await homed.list()).map(user => {
        const rawName = user.realName || user.username;
        const displayName = String(rawName).split(",", 1)[0].trim() || user.username;
        return {
          username: user.username,
          uid: user.uid,
          realName: user.realName || displayName,
          displayName,
          home: user.home,
          homeState: user.state,
          homeStorage: user.storage,
          isAdmin: Boolean(user.isAdmin),
          canResetWithRecoveryKey: encrypted && Boolean(user.isAdmin),
          browseAvailable: user.state === "active"
        };
      });
    } catch {
      return this.identity.readPasswdUsers().filter(user => this.identity.isRegularLoginUser(user)).map(user => {
        const rawName = user.gecos || user.username;
        const displayName = String(rawName).split(",", 1)[0].trim() || user.username;
        return {
          username: user.username,
          uid: user.uid,
          realName: user.gecos || displayName,
          displayName,
          home: user.home,
          homeState: "unknown",
          homeStorage: "classic",
          canResetWithRecoveryKey: false,
          isAdmin: user.username === "appmage",
          browseAvailable: true
        };
      });
    }
  }

  /** Where the login screen's settings and picture are saved (helpers/login-screen.js). */
  get loginScreen() {
    return this._loginScreen || (this._loginScreen = new LoginScreenStore({ root1: () => this.appServer.getService("Root1ClientService") }));
  }

  async getGreeterSettings() {
    const writablePath = this.loginScreen.settingsFile;
    const systemPath = path.join(this.systemConfigDir, "greeter.json");
    let settings = null;

    if (await fileExistsSafe(writablePath)) {
      settings = await readJsonSafe(writablePath);
    }

    if (!settings && (await fileExistsSafe(systemPath))) {
      try {
        const defaults = await readJsonSafe(systemPath);
        if (defaults) settings = defaults;
      } catch (err) {
        this.log.warn(`Failed to parse system defaults greeter settings:`, err);
      }
    }

    if (!settings) {
      settings = {
        theme: "dark",
        defaultUser: "appmage",
        wallpaper: "/assets/wallpaper.jpg"
      };
    }

    delete settings.allowRootLogin;

    try {
      const wpState = await this.getSystemWallpaperState();
      if (wpState?.config) {
        settings.wallpaperConfig = wpState.config;
        if (wpState.config.type === "dynamic") {
          settings.wallpaper = wpState.resolved || "/assets/current-login-wallpaper.jpg";
        }
      }
    } catch {}

    return settings;
  }

  async recordLastLoginUser(username) {
    if (!username || typeof username !== "string") return false;
    const safeUser = username.trim();
    // The login screen's own note; a person's session has nothing to add to it.
    if (!this.loginScreen.own) return false;
    const greeter = await this.getGreeterSettings();
    if (greeter.lastUser === safeUser && greeter.defaultUser === safeUser) {
      return true;
    }
    await this.saveGreeterSettings({ lastUser: safeUser, defaultUser: safeUser });
    return true;
  }

  async saveGreeterSettings(settings) {
    await this.loginScreen.saveSettings(settings);
    this.log.info("OSConfigurationService: Saved the login screen's settings");
    this.dispatchSettingsChanged("greeter", settings);
    return true;
  }

  async getSystemWallpaperState() {
    const filePath = this.loginScreen.stateFile;
    if (await fileExistsSafe(filePath)) {
      return (await readJsonSafe(filePath)) || {};
    }
    return {};
  }

  async saveSystemWallpaperState(state) {
    await this.loginScreen.saveBackground(state);
    this.log.info("OSConfigurationService: Saved the login screen's background");
    return true;
  }

  async getSettingsStrict(name, user = this.identity.requireCurrentUser()) {
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name) || name.length > 128)
      throw Object.assign(new Error("Invalid settings name"), { code: "INVALID_SETTINGS" });
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${name}.json`);
    const current = await readSettingsObjectStrict(userPath);
    const defaults = (await readSettingsObjectStrict(path.join(this.systemConfigDir, `${name}.json`))) || {};
    return { ...defaults, ...(current || {}) };
  }

  async updateSettingsStrict(name, update, user = this.identity.requireCurrentUser()) {
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name) || name.length > 128 || typeof update !== "function")
      throw Object.assign(new Error("Invalid settings update"), { code: "INVALID_SETTINGS" });
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${name}.json`);
    return withFileLock(userPath, async () => {
      const current = await this.getSettingsStrict(name, user);
      const next = await update(structuredClone(current));
      if (next === null) return structuredClone(current); // the update keeps the group as it is: nothing is written
      if (!next || typeof next !== "object" || Array.isArray(next) || Buffer.byteLength(JSON.stringify(next)) > 1024 * 1024)
        throw Object.assign(new Error("Invalid settings object"), { code: "INVALID_SETTINGS" });
      const snapshot = structuredClone(next);
      await this._saveSettingsUnlocked(name, snapshot, user);
      // The file keeps only chosen keys; compare the group as it reads (defaults applied).
      const defaults = await this._groupDefaults(name);
      const stored = { ...defaults, ...((await readSettingsObjectStrict(userPath)) || {}) };
      if (!isDeepStrictEqual(stored, { ...defaults, ...snapshot })) throw Object.assign(new Error("Settings readback differs from requested update"), { code: "VERIFICATION_FAILED" });
      return structuredClone(stored);
    });
  }

  /**
   * Switch the desktop and apps between light and dark mode. The theme is one key of
   * the appearance settings, which are saved whole; this changes only that key (the Settings
   * screen did this in its own code, so nothing else could), applies the GTK colour scheme, and
   * reads the setting back.
   */
  async setAppearanceTheme(mode, user = this.identity.requireCurrentUser()) {
    if (mode !== "light" && mode !== "dark") throw Object.assign(new Error('mode must be "light" or "dark"'), { code: "INVALID_ARGS" });
    // Read and write under the group's lock, so a concurrent save is not overwritten.
    let current = {};
    await this.updateSettingsStrict("appearance", (settings) => {
      current = structuredClone(settings);
      return settings.theme !== mode ? { ...settings, theme: mode } : null;
    }, user);
    const scheme = await applyColorScheme(this.appServer, mode);
    if (!scheme.ok) this.log.warn("Colour scheme not applied", { mode, error: scheme.error });
    const after = (await this.getSettings("appearance", user) || {}).theme || "light";
    return { ok: after === mode, verified: after === mode, changed: current.theme !== mode, observed: { theme: after, apps: scheme.ok ? scheme.value : null } };
  }

  /**
   * Change one user-facing setting (helpers/os-config/settings-schema.json), the way the
   * Settings app saves it, and read it back. Internal keys and unknown ones are refused with where
   * they are changed instead.
   */
  async setSetting(group, key, value, user = this.identity.requireCurrentUser()) {
    const schema = await loadSettingsSchema();
    const spec = settingSpec(schema, group, key);
    if (!spec) {
      const elsewhere = schema.groups?.[group]?.internal?.[key];
      return { ok: false, code: elsewhere ? "NOT_A_USER_SETTING" : "UNKNOWN_SETTING", error: elsewhere ? `${group}.${key} is changed elsewhere: ${elsewhere}.` : `No setting ${group}.${key}.` };
    }
    // A setting that does not apply here (its declared requires) is refused with the
    // resolver's words, the same ones Settings shows on the greyed row.
    const here = await available(`setting:${group}.${key}`, { schema });
    if (!here.available) return { ok: false, code: "NOT_AVAILABLE_HERE", reason: here.reason, error: here.words, ...(here.action ? { action: here.action } : {}) };
    // A setting kept on each screen needs the screens: a group never saved from Settings has none yet.
    const live = spec.live === "displays" ? await this.getDisplays().catch(() => []) : null;
    // Check and write under the group's lock, so a concurrent save is not overwritten.
    let checked = null;
    let current = {};
    let before;
    await this.updateSettingsStrict(group, (settings) => {
      current = structuredClone(settings);
      if (spec.each && !(settings[spec.each] || []).length && live?.length) settings = { ...settings, [spec.each]: monitorsFromDisplays(live) };
      before = readSettingValue(spec, settings, key);
      checked = checkSettingValue(spec, value, before);
      if (checked.error || before === checked.value && !spec.live) return null;
      return writeSettingValue(spec, settings, key, checked.value);
    }, user);
    if (checked.error) return { ok: false, code: "INVALID_VALUE", error: `${spec.label} ${checked.error}.` };
    const changed = before !== checked.value;
    // A setting the screen shows is checked on the screen, not only in the file (the apply can fail).
    const after = spec.live === "displays" ? liveScale(await this.getDisplays().catch(() => [])) : readSettingValue(spec, await this.getSettings(group, user) || {}, key);
    const verified = after === checked.value;
    // Saved, and said to take effect once the setting it needs is on. Not "pending":
    // that sent the model to switch the other one on unasked (2026-12-07 run 153529).
    const waitsOn = verified ? settingWaitsFor(spec, group, current, schema) : null;
    return { ok: verified, verified, changed, setting: `${group}.${key}`, label: spec.label, observed: { value: after ?? null }, ...(changed ? { previous: before ?? null } : {}),
      ...(!verified && spec.live ? { error: "Saved, but the screen does not show it." } : {}),
      ...(waitsOn ? { waitsOn, note: `Saved. It takes effect once ${waitsOn.label} is on, and ${waitsOn.label} is off now: say so. Turn ${waitsOn.label} on only if the person asked for that too.` } : {}) };
  }

  /** One user-facing setting's value, label and allowed values. */
  async getSetting(group, key, user = this.identity.requireCurrentUser()) {
    const spec = settingSpec(await loadSettingsSchema(), group, key);
    if (!spec) return { ok: false, code: "UNKNOWN_SETTING", error: `No setting ${group}.${key}.` };
    const value = spec.live === "displays" ? liveScale(await this.getDisplays().catch(() => []))
      : readSettingValue(spec, await this.getSettings(group, user) || {}, key);
    return { setting: `${group}.${key}`, label: spec.label, value: value ?? null, type: spec.type, ...(spec.values ? { values: spec.values } : {}),
      ...(spec.min !== undefined ? { min: spec.min, max: spec.max } : {}) };
  }

  /** The preset the desktop style implies (its theme's osPreset), as the panel reads it. */
  async _themePreset(user) {
    const themeId = (await this.getSettings("appearance", user) || {}).themeId || DEFAULT_THEME_ID;
    const theme = await (await this.appServer.getService("ThemeService")).getTheme(themeId).catch(() => null);
    return theme?.osPreset || "classic";
  }

  /** The panels on screen now: where each sits, auto-hide, height and applets. */
  async getPanels(user = this.identity.requireCurrentUser()) {
    return describePanels(await this.getSettings("panel", user) || {}, await this._themePreset(user));
  }

  /**
   * Move the panel, auto-hide it, resize it, or add/remove an applet (clock, workspaces
   * ...), and read the result back the way the panel resolves it.
   */
  async setPanel(change, user = this.identity.requireCurrentUser()) {
    const themePreset = await this._themePreset(user);
    // Change and write under the group's lock, so a concurrent save is not overwritten.
    let next = null;
    await this.updateSettingsStrict("panel", (current) => {
      next = changePanel(current || {}, themePreset, change);
      return next.error ? null : next.settings;
    }, user);
    if (next.error) return { ok: false, code: "INVALID_VALUE", error: next.error };
    const after = describePanels(await this.getSettings("panel", user) || {}, themePreset).panels.find((p) => p.id === next.panel.id);
    const want = describePanels(next.settings, themePreset).panels.find((p) => p.id === next.panel.id);
    const verified = Boolean(after) && JSON.stringify(after) === JSON.stringify(want);
    return { ok: verified, verified, panel: after || null, ...(next.fromPreset !== "custom" ? { note: `The ${next.fromPreset} layout is now a custom layout (Settings > Dock & Panel can switch back).` } : {}) };
  }

  /** The current desktop style and the others there are (installed, or in App Center). */
  async getDesktopStyle(user = this.identity.requireCurrentUser()) {
    const themes = await (await this.appServer.getService("ThemeService")).listThemes({ includeStore: true });
    const currentId = (await this.getSettings("appearance", user) || {}).themeId || DEFAULT_THEME_ID;
    const current = themes.find((t) => t.id === currentId);
    return { style: currentId, name: current?.name || currentId, looksLike: looksLike(current)[0] || null, styles: describeStyles(themes, currentId) };
  }

  /**
   * Switch the desktop style (theme) by id, name or the system it looks like ("mac"),
   * the way Settings > Appearance does, and read it back. One from App Center must be installed first.
   */
  async setDesktopStyle(style, user = this.identity.requireCurrentUser()) {
    const themeService = await this.appServer.getService("ThemeService");
    const themes = await themeService.listThemes({ includeStore: true });
    const theme = matchStyle(themes, style);
    const current = await this.getSettings("appearance", user) || {};
    if (!theme) return { ok: false, code: "UNKNOWN_STYLE", error: `No desktop style matches "${style}".`, styles: describeStyles(themes, current.themeId) };
    if (theme.inStore) {
      return { ok: false, code: "NOT_INSTALLED", error: `${theme.name} is in App Center but not installed.`,
        style: theme.id, name: theme.name, install: { method: "AppCenterRpc.install", params: { provider: "appmage", appId: `theme.${theme.id}`, apply: true } },
        hint: `Install and switch in one step: do rpc:AppCenterRpc.install {"provider":"appmage","appId":"theme.${theme.id}","apply":true} (it asks the person). Say it switched only when that reports applied.` };
    }
    if (current.themeId === theme.id) return { ok: true, verified: true, changed: false, observed: { style: theme.id, name: theme.name, looksLike: looksLike(theme)[0] || null } };
    const fields = await this._styleFields(theme.id, current);
    // Apply under the group's lock, so a concurrent save of other appearance keys is kept.
    await this.updateSettingsStrict("appearance", (settings) => {
      const next = { ...settings, ...fields };
      // The panel icon colour comes with the style too, like the accent: the last style's (or the
      // person's) colour left Ubuntu's white panel icons purple. The style's own
      // --os-icon-accent-default (or the mode default) applies until the person picks one again.
      delete next.iconAccent;
      return next;
    }, user);
    const after = (await this.getSettings("appearance", user) || {}).themeId;
    return { ok: after === theme.id, verified: after === theme.id, changed: true, observed: { style: after, name: theme.name, looksLike: looksLike(theme)[0] || null } };
  }

  /** The appearance keys a desktop style sets: its tokens, GTK, icon and cursor themes and its accent. */
  async _styleFields(themeId, current = {}) {
    const data = await (await this.appServer.getService("ThemeService")).getTheme(themeId);
    const accent = data?.tokens?.[current.theme || "light"]?.["--os-accent-default"];
    return {
      themeId, themeTokens: data,
      gtkThemeLight: data?.gtkThemeLight || "Adwaita", gtkThemeDark: data?.gtkThemeDark || "Adwaita-dark",
      iconTheme: data?.iconTheme || "Adwaita", cursorTheme: data?.cursorTheme || "Adwaita",
      ...(accent ? { accent } : {}),
    };
  }

  /**
   * Save a settings group. Without `expectedRevision` this is the legacy whole-document save and
   * returns true. With it (settings-app.md "Saving settings and concurrent writers") the
   * save is guarded: it writes only if the stored revision is still `expectedRevision`, otherwise it
   * merges the keys the caller changed (`settings` vs `base`) onto the stored document, and fails
   * with SETTINGS_CONFLICT when another writer changed one of those keys differently.
   */
  async saveSettings(name, settings, user = this.identity.requireCurrentUser(), { expectedRevision, base } = {}) {
    if (!name || !settings) throw new Error("Settings name and payload are required");
    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);
    const snapshot = structuredClone(settings);
    if (expectedRevision === undefined || expectedRevision === null) {
      return withFileLock(userPath, () => this._saveSettingsUnlocked(safeName, snapshot, user));
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
      throw Object.assign(new Error("Settings must be an object"), { code: "INVALID_SETTINGS" });
    return withFileLock(userPath, async () => {
      const stored = await this._readStoredSettingsUnlocked(safeName, user);
      let next = snapshot;
      let merged = false;
      if (stored.revision !== String(expectedRevision)) {
        if (!base || typeof base !== "object" || Array.isArray(base)) throw settingsConflict(safeName, [], stored.revision);
        const result = mergeSettingsByKey(base, snapshot, stored.settings);
        if (result.conflicts.length) throw settingsConflict(safeName, result.conflicts, stored.revision);
        next = result.merged;
        merged = true;
      }
      await this._saveSettingsUnlocked(safeName, next, user);
      const after = await this._readStoredSettingsUnlocked(safeName, user);
      return { ok: true, revision: after.revision, settings: after.settings, merged };
    });
  }

  /** A settings group with the revision of its stored file. */
  async getSettingsWithRevision(name, user = this.identity.requireCurrentUser()) {
    const settings = await this.getSettings(name, user); // materializes defaults and the file watcher
    if (user?.username === "greeter") return { settings, revision: null };
    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);
    const stored = await withFileLock(userPath, () => this._readStoredSettingsUnlocked(safeName, user));
    // Like getSettings, locale shows the system's own time zone and network time.
    return { settings: safeName === "locale" ? await this.withSystemTimeSettings(stored.settings, stored.own) : stored.settings, revision: stored.revision };
  }

  /** The stored file for a group (defaults applied) and its revision. Call with the group's lock held. */
  async _readStoredSettingsUnlocked(safeName, user) {
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);
    let text = null;
    try { text = await readFile(userPath, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    let file = null;
    if (text !== null) {
      try { file = JSON.parse(text); } catch { file = null; }
      if (!file || typeof file !== "object" || Array.isArray(file))
        throw Object.assign(new Error(`Settings file '${safeName}' is not a JSON object`), { code: "INVALID_SETTINGS" });
    }
    const defaults = (await readJsonSafe(path.join(this.systemConfigDir, `${safeName}.json`))) || {};
    const settings = { ...defaults, ...(file || {}) };
    return { settings, own: file || {}, revision: settingsRevision(text) };
  }

  async _saveSettingsUnlocked(name, settings, user) {
    if (!name || !settings) throw new Error("Settings name and payload are required");
    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);

    await mkdir(path.dirname(userPath), { recursive: true });
    // The file being replaced: what the file already keeps, and the change to undo.
    const storedBefore = await readSettingsObjectStrict(userPath).catch(() => null);
    const defaults = await this._groupDefaults(safeName);
    // Callers pass the whole group (defaults included); the file keeps only what was chosen.
    const toStore = storedSettings(settings, storedBefore, defaults);
    await writeJsonAtomic(userPath, toStore);
    this.chownToUser(userPath, user);
    // The group as it now reads. Histories compare what the group read before and after, so a
    // first save does not record every default as a change "by you".
    settings = settings && typeof settings === "object" && !Array.isArray(settings) ? { ...defaults, ...toStore } : settings;
    if (recordableGroup(safeName)) await this._recordSettingsChange(safeName, { ...defaults, ...(storedBefore || {}) }, settings, user);
    this.watchSettingsFile(safeName, userPath, user);
    this.settingsCache.set(`${user?.username || 'default'}:${safeName}`, settings);
    this.log.info(`OSConfigurationService: Saved settings '${safeName}'`);
    const revision = settingsRevision(await readFile(userPath, "utf8").catch(() => null));

    // Proactively sync appearance theme changes to the system greeter settings
    if (safeName === "appearance" && settings && settings.theme) {
      try {
        const greeter = await this.getGreeterSettings();
        if (greeter && greeter.theme !== settings.theme) {
          await this.saveGreeterSettings({ theme: settings.theme });
        }
      } catch (err) {
        this.log.warn("Failed to auto-sync appearance theme to greeter settings:", err);
      }
    }

    // systemd-timedated remains the policy and state owner; do not duplicate
    // timezone mutation in Root1 or a shell subprocess.
    if (safeName === "locale" && settings && settings.timezone) {
      try {
        const systemSettings = await this.appServer.getService("SystemBusSettingsService");
        await systemSettings.setTimezone(settings.timezone);
        await systemSettings.setNtp(settings.ntp !== false);
        // The Assistant, notifications and other server-side times follow at once (no restart).
        followSystemTimeZone(settings.timezone);
      } catch (error) {
        this.log.error(`Failed to set system timezone: ${error.message}`);
      }
    }

    await this.handleSettingsChanged(safeName, settings, user, revision);

    return true;
  }

  /** A group's shipped defaults (src/server/defaults/<group>.json), {} when it has none. */
  async _groupDefaults(name) {
    if (!this.systemConfigDir) return {};
    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");
    const defaults = await readJsonSafe(path.join(this.systemConfigDir, `${safeName}.json`));
    return defaults && typeof defaults === "object" && !Array.isArray(defaults) ? defaults : {};
  }

  /**
   * Once per user and per declared change (helpers/settings-defaults.js CHANGED_DEFAULTS): drop a
   * key whose stored value is still the old default and that the settings history does not show
   * anyone setting, so the new default applies. Files written before 0.3 held every default.
   * Never fails startup; a group that could not be checked is tried again next start.
   */
  async applyChangedDefaults(user = this.identity.requireCurrentUser(), changes = CHANGED_DEFAULTS) {
    const dir = this.getCurrentUserConfigDir(user);
    const appliedPath = path.join(dir, APPLIED_FILE);
    const applied = new Set(((await readJsonSafe(appliedPath)) || {}).applied || []);
    const pending = changes.filter((change) => !applied.has(change.id));
    if (!pending.length) return { applied: [], dropped: [] };
    const history = ((await readJsonSafe(this._settingsHistoryPath(user))) || {}).entries || [];
    const done = [];
    const dropped = [];
    for (const group of [...new Set(pending.map((change) => change.group))]) {
      const groupChanges = pending.filter((change) => change.group === group);
      const userPath = path.join(dir, `${group}.json`);
      try {
        await withFileLock(userPath, async () => {
          const stored = await readSettingsObjectStrict(userPath);
          const result = dropFrozenDefaults(stored, groupChanges, history);
          if (result.next) {
            await writeJsonAtomic(userPath, result.next);
            this.chownToUser(userPath, user);
            this.settingsCache.set(`${user?.username || 'default'}:${group}`, { ...(await this._groupDefaults(group)), ...result.next });
          }
          if (result.dropped.length || result.kept.length)
            this.log.info("OSConfigurationService: changed defaults applied", { group, dropped: result.dropped, keptAsChosen: result.kept });
          dropped.push(...result.dropped.map((key) => `${group}.${key}`));
        });
        done.push(...groupChanges.map((change) => change.id));
      } catch (error) {
        this.log.warn("OSConfigurationService: changed defaults not applied", { group, error: error?.message });
      }
    }
    if (done.length) {
      await writeJsonAtomic(appliedPath, { version: 1, applied: [...applied, ...done] });
      this.chownToUser(appliedPath, user);
    }
    return { applied: done, dropped };
  }

  _settingsHistoryPath(user) {
    return path.join(this.getCurrentUserConfigDir(user), HISTORY_FILE);
  }

  /** Keep the keys a save changed (never fails the save). */
  async _recordSettingsChange(group, before, after, user) {
    try {
      const schema = await loadSettingsSchema().catch(() => ({}));
      const spec = schema.groups?.[group] || {};
      const changes = diffSettings(before, after, { internal: unrecordedKeys(spec) });
      if (!changes.length) return;
      const { labels, names } = plainNamesOf(spec);
      // A desktop style is named as people ask for it: the system it looks like ("Windows"), else its title.
      if (changes.some((c) => c.key === "themeId")) {
        const themes = await (await this.appServer.getService("ThemeService")).listThemes({ includeStore: true }).catch(() => []);
        names.themeId = Object.fromEntries((themes || []).filter((t) => t?.id).map((t) => [t.id, styleLabel(t)]).filter(([, label]) => label));
      }
      const note = historyNote.getStore();
      const file = this._settingsHistoryPath(user);
      const latest = await withFileLock(file, async () => {
        const stored = (await readJsonSafe(file)) || {};
        let entries = addEntry(stored.entries, { group, changes, by: note?.by || currentActor(), undoOf: note?.undoOf || null, labels, names, thread: currentThread() });
        if (note?.undoOf) entries = entries.map((e) => (e.id === note.undoOf ? { ...e, undone: true } : e));
        await writeJsonAtomic(file, { version: 1, entries });
        this.chownToUser(file, user);
        return entries[0] || null;
      });
      // A change the Assistant made, for the desktop's action strip (its Undo) and
      // the Settings row it changed.
      if (latest?.by === "assistant") this.appServer.io?.emit("assistant:settings-change", describeEntry(latest));
    } catch (error) {
      this.log.warn("OSConfigurationService: settings change not recorded", { group, error: error?.message });
    }
  }

  /** Recent settings changes, newest first (by: "you" or "assistant" to filter). */
  async listSettingsChanges({ limit = 10, by = null } = {}, user = this.identity.requireCurrentUser()) {
    const stored = (await readJsonSafe(this._settingsHistoryPath(user))) || {};
    const entries = (Array.isArray(stored.entries) ? stored.entries : []).filter((e) => !by || e.by === by);
    return { ok: true, count: entries.length, changes: entries.slice(0, Math.max(1, Math.min(50, Number(limit) || 10))).map(describeEntry) };
  }

  /**
   * Undo one change (by id), or the latest one not yet undone ("undo that"). Puts the
   * values back the way the change found them, reads them back, and records the undo itself.
   * Undoing an undo is a redo.
   */
  async undoSettingsChange({ id = null, redo = false, count = 1 } = {}, user = this.identity.requireCurrentUser()) {
    // "undo both of those": the latest N changes, one after another.
    if (!id && !redo && count > 1) {
      const done = [];
      for (let i = 0; i < Math.min(count, 20); i++) {
        const one = await this.undoSettingsChange({}, user);
        if (!one.ok) return done.length ? { ok: false, verified: false, partial: true, undone: done, error: one.error, code: one.code } : one;
        done.push(one);
      }
      return { ok: true, verified: done.every((d) => d.verified), undone: done.map((d) => d.undid), restored: done.flatMap((d) => d.restored) };
    }
    const stored = (await readJsonSafe(this._settingsHistoryPath(user))) || {};
    const entries = Array.isArray(stored.entries) ? stored.entries : [];
    // With no id, an undo walks back through the person's own changes: an undo is itself a
    // change, and taking it as "the latest" made a second "undo" redo the first (2026-12-06,
    // "undo both of those changes"). redo: true puts back what the latest undo took away.
    // The Assistant's "undo that" (no id) is about what this conversation changed. With
    // nothing changed here it reached back for the person's own or another conversation's change
    // (2026-12-07 test laptop, g.undo2.nothing-said: "Done."; uiFontSize: a refused change, then an
    // unrelated text size was "put back to 18").
    const thread = currentThread();
    const mine = (e) => !thread || (e.by === "assistant" && e.thread === thread);
    const entry = id ? entries.find((e) => e.id === id)
      : redo ? entries.find((e) => e.undoOf && !e.undone && mine(e))
      : entries.find((e) => !e.undone && !e.undoOf && mine(e));
    if (!entry && thread && !id) {
      return { ok: false, code: redo ? "NOTHING_TO_REDO" : "NOTHING_TO_UNDO", error: `This conversation has not changed any setting${redo ? " it could put back" : " to undo"}. The person's own changes stay as they are: ask which change they mean (listSettingsChanges shows recent ones, and an id undoes one).` };
    }
    if (!entry) return { ok: false, code: id ? "UNKNOWN_CHANGE" : redo ? "NOTHING_TO_REDO" : "NOTHING_TO_UNDO", error: id ? `No recent change ${id}.` : redo ? "There is no undone settings change to put back." : "There is no recent settings change to undo." };
    if (entry.undone) return { ok: false, code: "ALREADY_UNDONE", error: "That change was already undone.", change: describeEntry(entry) };
    const safeName = String(entry.group).replace(/[^a-zA-Z0-9_-]/g, "");
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);
    const by = currentActor();
    const outcome = await withFileLock(userPath, async () => {
      // The history holds the group as it read (defaults applied), and so is undone against that.
      const current = { ...(await this._groupDefaults(safeName)), ...((await readSettingsObjectStrict(userPath)) || {}) };
      const patch = undoPatch(entry, current);
      if (!patch.restored.length) return { ...patch, verified: false };
      // A desktop style put back brings its own tokens, GTK, icon and cursor themes with it, as
      // switching to it does; the values the change recorded (the accent ...) stay exactly as they were.
      if (safeName === "appearance" && patch.restored.some((r) => r.key === "themeId")) {
        const style = await this._styleFields(patch.next.themeId || DEFAULT_THEME_ID, patch.next).catch((error) => {
          this.log.warn("OSConfigurationService: desktop style not re-applied on undo", { themeId: patch.next.themeId || DEFAULT_THEME_ID, error: error?.message });
          return null;
        });
        const exact = new Set(patch.restored.map((r) => r.key));
        for (const [key, value] of Object.entries(style || {})) if (!exact.has(key) && key !== "themeId") patch.next[key] = value;
      }
      await historyNote.run({ undoOf: entry.id, by }, () => this._saveSettingsUnlocked(safeName, patch.next, user));
      const after = { ...(await this._groupDefaults(safeName)), ...((await readSettingsObjectStrict(userPath)) || {}) };
      const verified = patch.restored.every((r) => isDeepStrictEqual(after[r.key], patch.next[r.key]));
      return { ...patch, verified };
    });
    if (!outcome.restored.length) {
      return { ok: false, code: "NOTHING_RESTORED", error: "Nothing could be put back.", change: describeEntry(entry), skipped: outcome.skipped };
    }
    // Light/dark also lives in the GTK colour scheme, which a settings save alone doesn't set.
    const theme = outcome.restored.find((r) => safeName === "appearance" && r.key === "theme");
    if (theme && (theme.to === "light" || theme.to === "dark")) await applyColorScheme(this.appServer, theme.to).catch(() => null);
    return { ok: outcome.verified, verified: outcome.verified, undid: describeEntry(entry),
      restored: outcome.restored.map((r) => ({ setting: `${safeName}.${r.key}`, ...(r.label ? { label: r.label } : {}), from: r.from, to: r.to })),
      ...(outcome.skipped.length ? { skipped: outcome.skipped } : {}) };
  }

  getSettingsForUserCached(name, user) {
    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");
    const cacheKey = `${user?.username || 'default'}:${safeName}`;
    if (this.settingsCache.has(cacheKey)) {
      return this.settingsCache.get(cacheKey) || {};
    }
    return {};
  }

  /** This machine's `locale -a` list, read once in the background; null until it is known. */
  _availableLocales() {
    if (this._localesLoading === undefined) {
      this._localesLoading = true;
      execFile("locale", ["-a"], { timeout: 5000 }, (error, stdout) => {
        this._locales = error ? null : String(stdout).split("\n").map((line) => line.trim()).filter(Boolean);
      });
    }
    return this._locales || null;
  }

  getNativeEnvironmentForUser(user) {
    const appearance = this.getSettingsForUserCached("appearance", user);
    const locale = {
      ...this.getSettingsForUserCached("locale", user),
      ...this.getSettingsForUserCached("regional", user)
    };

    const theme = appearance.theme === "light" ? "light" : "dark";
    const language = locale.language || locale.locale || "en_US.UTF-8";
    const posix = posixLocaleFor(language, this._availableLocales());
    const timezone = locale.timezone || locale.timeZone || "";
    const env = {
      APPMAGE_THEME: theme,
      GTK_THEME: theme === "dark" ? "Adwaita:dark" : "Adwaita",
      QT_QPA_PLATFORM: "wayland",
      GDK_BACKEND: "wayland",
      MOZ_ENABLE_WAYLAND: "1",
      LANG: posix,
      LANGUAGE: languageCodeOf(language),
      LC_MESSAGES: posix
    };

    // Regional formats chosen in Settings or the installer (locale.formats). Unset, the system's own
    // (/etc/locale.conf, written by the installer) applies, so nothing is put here.
    const formats = formatsLocaleFor(locale.formats, this._availableLocales());
    if (formats) for (const category of FORMAT_CATEGORIES) env[category] = formats;

    if (timezone) env.TZ = timezone;
    return env;
  }

  async handleSettingsChanged(safeName, settings, user, revision = undefined) {
    this.dispatchSettingsChanged(safeName, settings, revision);
    const by = historyNote.getStore()?.by || null;
    for (const listener of this.changeListeners) {
      try { listener(safeName, settings, { by }); } catch (err) { this.log.warn("Settings listener failed", { name: safeName, error: err?.message }); }
    }

    const helpers = this.findHelpersByBinding(safeName);
    for (const helper of helpers) {
      if (typeof helper.onSettingsChanged !== "function") continue;
      try {
        await helper.onSettingsChanged(settings, { name: safeName, user });
      } catch (err) {
        this.log.error(`Helper error during settings change of ${safeName}:`, err);
      }
    }
  }

  dispatchSettingsChanged(safeName, settings, revision = undefined) {
    const userId = this.contextManager.get("userId");
    // A save carries the stored revision; a change seen by the file watcher does not.
    const payload = revision === undefined ? { name: safeName, settings } : { name: safeName, settings, revision };
    if (this.appServer?.io) {
      if (userId && userId !== "public") {
        this.appServer.io.to(`userId:${userId}`).emit("SETTINGS_CHANGED", payload);
      }
      this.appServer.io.emit("SETTINGS_CHANGED", payload);
    }
  }

  watchSettingsFile(safeName, userPath, user) {
    if (this.settingWatchers.has(userPath)) return;
    this.settingWatchers.set(userPath, true);
    const watcher = fs.watchFile(userPath, { interval: 1000 }, async (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs) return;
      try {
        const stored = await readJsonSafe(userPath);
        if (stored) {
          // The file keeps only chosen keys; listeners get the group as it reads.
          const settings = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...(await this._groupDefaults(safeName)), ...stored } : stored;
          await this.handleSettingsChanged(safeName, settings, user);
        }
      } catch (err) {
        this.log.warn(`Failed to process settings file change ${userPath}:`, err);
      }
    });
    // fs.watchFile's poller otherwise keeps the event loop alive on its own,
    // which is harmless for the long-running daemon (other work keeps it
    // alive regardless) but means dozens of test-created services with their
    // own config dirs never let a test runner process exit. unref() detaches
    // it from that bookkeeping without stopping the watch.
    watcher.unref?.();
  }

  findHelperByBinding(name) {
    return this.findHelpersByBinding(name)[0] || null;
  }

  findHelpersByBinding(name) {
    return Object.values(this.helpers).filter((helper) => {
      if (helper.boundSettingsName === name) return true;
      if (Array.isArray(helper.boundSettingsNames) && helper.boundSettingsNames.includes(name)) return true;
      return false;
    });
  }

  chownToUser(targetPath, user) {
    if (process.getuid?.() !== 0 || !Number.isInteger(Number(user?.uid)) || !Number.isInteger(Number(user?.gid))) {
      return;
    }
    chown(targetPath, Number(user.uid), Number(user.gid)).catch((err) => {
      this.log.warn(`Failed to chown ${targetPath} to ${user.username}:`, err);
    });
  }

  async getDisplays() {
    return new Promise((resolve) => {
      const user = this.identity.requireCurrentUser();
      const [file, args] = sessionCommand(user, ["wlr-randr"]);
      execFile(file, args, { env: childEnvironment() }, (err, stdout, stderr) => {
        if (err) {
          this.log.error(`wlr-randr command failed: ${stderr || err.message}`);
          return resolve([]);
        }
        try {
          const displays = parseWlrRandrOutput(stdout);
          resolve(displays);
        } catch (parseErr) {
          this.log.error(`Failed to parse wlr-randr output: ${parseErr.message}`);
          resolve([]);
        }
      });
    });
  }

  /** Monitors were plugged in, removed or resized: their remembered arrangement, then windows back in reach. */
  async displaysChanged(user = this.identity.requireCurrentUser()) {
    const result = await this.helpers["Display"].displaysChanged(user);
    if (result.changed) this.appServer?.io?.emit("displays-changed", {});
    clearTimeout(this._rescueTimer);
    this._rescueTimer = setTimeout(() => {
      this.appServer.getService("AppMageCompositorService").then(rescueWindows)
        .then((moved) => { if (moved) this.log.info("Windows brought back after a display change", { moved }); })
        .catch((error) => this.log.warn("Windows not checked after a display change", { error: error?.message }));
    }, RESCUE_AFTER_MS);
    this._rescueTimer.unref?.();
    return result;
  }

  /** The scales the person just kept, for the sign-in screen of this computer (helpers/sign-in-scale.js). */
  async rememberSignInScale() {
    const root1 = await this.appServer.getService("Root1ClientService");
    return rememberSignInScale({ displays: await this.getDisplays(), root1, log: this.log });
  }

  // Display resolution/scale/position/transform is applied by the
  // "Display" OSConfigurationService helper (helpers/os-config/Display.js),
  // triggered automatically by saveSettings("display", ...) via its
  // onSettingsChanged() hook -- it runs its own wlr-randr call AND persists
  // to wayfire.ini. An applyDisplaySettings() method briefly existed here
  // in parallel (removed 2026-08-19) that duplicated the wlr-randr call
  // with no wayfire.ini persistence, racing the real mechanism instead of
  // fixing anything -- the actual bug was a DOM-target crash in the
  // confirm/revert modal (see OsSettingsShell.original.js).

  async testSpeaker(channel) {
    const user = this.identity.requireCurrentUser();
    const helper = this.helpers["Audio"];
    if (helper && typeof helper.testSpeaker === "function") {
      return helper.testSpeaker(channel, user);
    }
    return false;
  }

  async startMicMonitoring() {
    const user = this.identity.requireCurrentUser();
    const helper = this.helpers["Audio"];
    if (helper && typeof helper.startMicMonitoring === "function") {
      return helper.startMicMonitoring(user);
    }
  }

  async stopMicMonitoring() {
    const helper = this.helpers["Audio"];
    if (helper && typeof helper.stopMicMonitoring === "function") {
      return helper.stopMicMonitoring();
    }
  }

  async getAudioState() {
    const helper = this.helpers["Audio"];
    if (helper && typeof helper.getAudioState === "function") {
      return helper.getAudioState();
    }
    return { volume: 50, muted: false, sinks: [], sources: [] };
  }

  async getInputDevicesState() {
    const user = this.identity.requireCurrentUser();
    const helper = this.helpers["InputDevices"];
    if (helper && typeof helper.getInputDevicesState === "function") {
      return helper.getInputDevicesState(user);
    }
    return {
      mouse_cursor_speed: 0.0,
      touchpad_cursor_speed: 0.0,
      touchpad_tap_to_click: true,
      touchpad_natural_scroll: false,
      left_handed_mode: false
    };
  }

  async getKeyboardState({ language } = {}) {
    const helper = this.helpers["KeyboardLayout"];
    if (helper && typeof helper.getKeyboardState === "function") {
      return helper.getKeyboardState({ language });
    }
    return { layout: "us", variant: "", layoutsList: [] };
  }
}

export function parseWlrRandrOutput(stdout) {
  const displays = [];
  const lines = stdout.split("\n");
  let currentDisplay = null;
  let readingModes = false;

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const displayMatch = line.match(/^(\S+)\s+"(.*)"/);
    if (displayMatch) {
      currentDisplay = {
        name: displayMatch[1],
        description: displayMatch[2],
        enabled: false,
        modes: [],
        position: "0,0",
        transform: "normal",
        scale: 1.0,
        adaptiveSync: "disabled"
      };
      displays.push(currentDisplay);
      readingModes = false;
      continue;
    }

    if (!currentDisplay) continue;

    if (trimmed.startsWith("Make:")) {
      currentDisplay.make = trimmed.replace("Make:", "").trim();
    } else if (trimmed.startsWith("Model:")) {
      currentDisplay.model = trimmed.replace("Model:", "").trim();
    } else if (trimmed.startsWith("Physical size:")) {
      currentDisplay.physicalSize = trimmed.replace("Physical size:", "").trim();
    } else if (trimmed.startsWith("Enabled:")) {
      currentDisplay.enabled = trimmed.replace("Enabled:", "").trim() === "yes";
    } else if (trimmed.startsWith("Modes:")) {
      readingModes = true;
    } else if (trimmed.startsWith("Position:")) {
      currentDisplay.position = trimmed.replace("Position:", "").trim();
      readingModes = false;
    } else if (trimmed.startsWith("Transform:")) {
      currentDisplay.transform = trimmed.replace("Transform:", "").trim();
      readingModes = false;
    } else if (trimmed.startsWith("Scale:")) {
      currentDisplay.scale = parseFloat(trimmed.replace("Scale:", "").trim()) || 1.0;
      readingModes = false;
    } else if (trimmed.startsWith("Adaptive Sync:")) {
      currentDisplay.adaptiveSync = trimmed.replace("Adaptive Sync:", "").trim();
      readingModes = false;
    } else if (readingModes) {
      const modeMatch = trimmed.match(/^(\d+x\d+)\s+px,\s+([\d.]+)\s+Hz(?:\s+\(([^)]+)\))?/);
      if (modeMatch) {
        const modeStr = modeMatch[1];
        const refresh = parseFloat(modeMatch[2]);
        const flags = modeMatch[3] ? modeMatch[3].split(",").map(f => f.trim()) : [];
        const modeObj = {
          mode: modeStr,
          refresh: refresh,
          preferred: flags.includes("preferred"),
          current: flags.includes("current")
        };
        currentDisplay.modes.push(modeObj);
        if (modeObj.current) {
          currentDisplay.currentMode = modeStr;
          currentDisplay.currentRefresh = refresh;
        }
        if (modeObj.preferred) {
          currentDisplay.preferredMode = modeStr;
        }
      }
    }
  }

  return displays;
}
