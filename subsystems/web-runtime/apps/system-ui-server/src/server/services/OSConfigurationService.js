import { ownerContext } from "../helpers/session-owner.js";
import { cleanLayouts } from "../helpers/os-config/KeyboardLayout.js";
import { applyColorScheme } from "../helpers/os-config/ColorScheme.js";
import { describeStyles, matchStyle, looksLike, styleLabel } from "../helpers/os-config/DesktopStyle.js";
import { DEFAULT_THEME_ID } from "../../client/core/ThemeUx.js";
import { loadSettingsSchema, settingSpec, checkSettingValue, settingWaitsFor, readSettingValue, writeSettingValue } from "../helpers/os-config/SettingsSchema.js";
import { available } from "../helpers/availability.js";
import { activePreset, changePanel, describePanels, placedOutputs } from "../helpers/os-config/PanelLayout.js";
import { withMonitorChoice } from "../../client/core/MonitorPanels.js";
import { workspaceMode } from "../../client/core/MonitorWorkspaces.js";
import { DisplayTrial } from "../desktop/DisplayTrial.js";
import { BaseService, withFileLock, writeJsonAtomic, savedOrInPlace, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { readSettingsObjectStrict } from "../helpers/strict-settings-read.js";
import { keepUnreadable } from "../helpers/keep-unreadable.js";
import { posixLocaleFor, languageCodeOf, formatsLocaleFor, systemFormatsFrom, systemLanguageFrom, FORMAT_CATEGORIES } from "../helpers/os-config/PosixLocale.js";
import { execFile } from "node:child_process";
import { notInHistory, refusePersonOnly } from "../helpers/person-only-settings.js";
import { SETTINGS_OWNERS, undoInOwner } from "../helpers/settings-owners.js";
import { HISTORY_FILE, addEntry, currentActor, currentThread, describeEntry, diffSettings, historyNote, plainNamesOf, recordableGroup, undoPatch, unrecordedKeys } from "../helpers/settings-history.js";
import { isDeepStrictEqual } from "node:util";
import { APPLIED_FILE, CHANGED_DEFAULTS, dropFrozenDefaults, storedSettings } from "../helpers/settings-defaults.js";
import { mergeSettingsByKey, settingsConflict, settingsRevision } from "../helpers/settings-revision.js";
import { sessionCommand } from "../helpers/session-command.js";
import { SettingsApplier, applyRule, changedKeys, notInForce, putsBack, reasonAfterPutBack, settingsNotApplied } from "../helpers/settings-apply.js";
import { notifySettingsNotApplied } from "../desktop/SettingsNotAppliedNotice.js";
import fs from "node:fs";
import { access, readdir, readFile, writeFile, mkdir, chown, rm } from "node:fs/promises";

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
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { rememberSignInScale } from "../helpers/sign-in-scale.js";
import { LoginScreenStore } from "../helpers/login-screen.js";
import { SignInPhotos } from "../helpers/sign-in-photo.js";
import { MonitorPicture } from "../helpers/monitor-picture.js";
import { monitorsFromDisplays, realDisplays } from "../desktop/DisplayLayouts.js";
import { currentMonitors, followsWindow, isOwnScreen } from "../../client/core/DisplayArrangement.js";
import { changeMonitor, describeMonitors, showsWhatWasAsked } from "../desktop/MonitorArrangement.js";
import { serverText } from "../desktop/serverText.js";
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

/** What a structured answer adds when the save is not in force yet: nothing, or applied "pending" or "later". */
/** Stored, but not known to work yet: never "verified". */
const stillAtWork = (saved) => saved?.applied === "pending";
const appliedLater = (saved) => (["pending", "later"].includes(saved?.applied) ? { applied: saved.applied } : {});

/** Longer than a part may take to bring a setting into force (settings-apply.js gives up after a minute). */
const TRY_ENDS_MS = 120_000;

export default class OSConfigurationService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.systemConfigDir = config.systemConfigDir || DEFAULT_CONFIG_DIR;
    this.helpers = {};
    this.settingWatchers = new Map();
    this.settingsCache = new Map();
    // Who wants to hear that a settings group was saved (account sync), with who saved it.
    this.changeListeners = new Set();
    // What brings a stored group into force besides the helpers bound to it (appliesSettings).
    this.appliers = new Map();
    this.applier = new SettingsApplier({ log: this.log });
    // The revision this server itself put into each file: the file watcher tells other writers by it.
    this.ownRevisions = new Map();
    this.monitorPicture = new MonitorPicture(this);
  }

  /**
   * fn(settings, { name, user, previous }) brings GROUP into force after each save, as a bound helper's onSettingsChanged
   * does: it throws notInForce() when it can't (helpers/settings-apply.js). Returns a function that stops it.
   */
  appliesSettings(group, fn) {
    if (!this.appliers.has(group)) this.appliers.set(group, new Set());
    this.appliers.get(group).add(fn);
    return () => this.appliers.get(group).delete(fn);
  }

  /** The question whether a display change of the Assistant stays. */
  get displayTrial() { return this._displayTrial ||= new DisplayTrial(this, this.config?.displayTrial); }

  /** Only hears that a group was saved; what must be in force uses appliesSettings(). Call fn(name, settings, { by, undone, removed, settled }) after each save (undone: the keys that went back because a slow part failed; removed: the keys it took out; settled: resolves to false when the change went back); returns a function that stops it. */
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
      // A display change nobody kept, left by a server that crashed while the desktop ran on.
      if (this.contextManager?.get?.("osUser")) {
        this.displayTrial.start(this.identity.requireCurrentUser()).catch((err) => this.log.warn("OSConfigurationService: an unkept display change was not looked for", { error: err?.message }));
      }
    });
  }

  /** Runs fn as the session's owner; on the login screen as it is. */
  runAsSessionOwner(fn) {
    if (this.contextManager?.get?.("osUser") || typeof this.contextManager?.run !== "function") return fn();
    const context = ownerContext();
    return context ? this.contextManager.run(context, fn) : fn();
  }

  async onServerStop() {
    await this._displayTrial?.stop();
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

  /**
   * One settings group as it applies to the person. "locale" also shows the system's clock settings, which a system service
   * has to be started for when it was idle; who needs only the language or the formats passes `systemTime: false`.
   */
  async getSettings(name, user = this.identity.requireCurrentUser(), { systemTime = true } = {}) {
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
        return safeName === "locale" ? this.withSystemTimeSettings(merged, userSettings, systemTime) : merged;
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
      return safeName === "locale" ? this.withSystemTimeSettings(defaults, {}, systemTime) : defaults;
    }

    return {};
  }

  /** OWN is what the person's file keeps (null: unknown, then the language is left as it is). */
  async withSystemTimeSettings(settings, own = null, systemTime = true) {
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
    if (!systemTime) return settings;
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

  /** The photos people chose to show on the sign-in screen (helpers/sign-in-photo.js). */
  get signInPhotos() {
    return this._signInPhotos || (this._signInPhotos = new SignInPhotos({ root1: () => this.appServer.getService("Root1ClientService") }));
  }

  /** The accounts the sign-in screen offers, each with its photo or null. */
  async getLoginUserRecords() {
    return Promise.all((await this._loginUserRecords()).map(async (user) => ({ ...user, photo: await this.signInPhotos.url(user.uid) })));
  }

  async _loginUserRecords() {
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

  /** Whether the person's own file of this group is there: "kept", "none" or "unreadable". */
  async storedState(name, user = this.identity.requireCurrentUser()) {
    const file = path.join(this.getCurrentUserConfigDir(user), `${String(name).replace(/[^a-zA-Z0-9_-]/g, "")}.json`);
    return readSettingsObjectStrict(file).then((own) => (own ? "kept" : "none"), () => "unreadable");
  }

  async updateSettingsStrict(name, update, user = this.identity.requireCurrentUser(), { onSaved = null } = {}) {
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name) || name.length > 128 || typeof update !== "function")
      throw Object.assign(new Error("Invalid settings update"), { code: "INVALID_SETTINGS" });
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${name}.json`);
    const { stored, change } = await withFileLock(userPath, async () => {
      const current = await this.getSettingsStrict(name, user);
      const next = await update(structuredClone(current));
      if (next === null) return { stored: structuredClone(current) }; // the update keeps the group as it is: nothing is written
      if (!next || typeof next !== "object" || Array.isArray(next) || Buffer.byteLength(JSON.stringify(next)) > 1024 * 1024)
        throw Object.assign(new Error("Invalid settings object"), { code: "INVALID_SETTINGS" });
      const snapshot = JSON.parse(JSON.stringify(next)); // as the file keeps it: without keys that have no value
      const change = await this._storeUnlocked(name, snapshot, user);
      // The file keeps only chosen keys; compare the group as it reads (defaults applied).
      const defaults = await this._groupDefaults(name);
      const stored = { ...defaults, ...((await readSettingsObjectStrict(userPath)) || {}) };
      if (!isDeepStrictEqual(stored, { ...defaults, ...snapshot })) throw Object.assign(new Error("Settings readback differs from requested update"), { code: "VERIFICATION_FAILED" });
      return { stored: structuredClone(stored), change };
    });
    if (change) { const saved = await this._inForce(change); onSaved?.(saved); }
    return stored;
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
    let current = {}, saved = null;
    await this.updateSettingsStrict("appearance", (settings) => {
      current = structuredClone(settings);
      return settings.theme !== mode ? { ...settings, theme: mode } : null;
    }, user, { onSaved: (answer) => { saved = answer; } });
    const scheme = await applyColorScheme(this.appServer, mode);
    if (!scheme.ok) {
      this.log.warn("Colour scheme not applied", { mode, error: scheme.error });
      throw settingsNotApplied("appearance", { reason: "APPS_NOT_TOLD", saved: true, cause: notInForce("APPS_NOT_TOLD", scheme.error) });
    }
    const after = (await this.getSettings("appearance", user) || {}).theme || "light";
    return { ok: after === mode, verified: after === mode && !stillAtWork(saved), changed: current.theme !== mode, observed: { theme: after, apps: scheme.value }, ...appliedLater(saved) };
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
    let saved = null;
    await this.updateSettingsStrict(group, (settings) => {
      current = structuredClone(settings);
      if (spec.each && !(settings[spec.each] || []).length && live?.length) settings = { ...settings, [spec.each]: monitorsFromDisplays(live) };
      before = readSettingValue(spec, settings, key);
      checked = checkSettingValue(spec, value, before);
      if (checked.error || before === checked.value && !spec.live) return null;
      return writeSettingValue(spec, settings, key, checked.value);
    }, user, { onSaved: (answer) => { saved = answer; } });
    if (checked.error) return { ok: false, code: "INVALID_VALUE", error: `${spec.label} ${checked.error}.` };
    const changed = before !== checked.value;
    // A setting the screen shows is checked on the screen, not only in the file (the apply can fail).
    const now = await this._liveSetting(spec, group, key, user);
    const after = now.value;
    const verified = after === checked.value;
    // Saved, and said to take effect once the setting it needs is on. Not "pending":
    // that sent the model to switch the other one on unasked (2026-12-07 run 153529).
    const waitsOn = verified ? settingWaitsFor(spec, group, current, schema) : null;
    const result = { ok: verified, verified: verified && now.inForce !== null && !stillAtWork(saved), changed, setting: `${group}.${key}`, label: spec.label, observed: { value: after ?? null }, ...(changed ? { previous: before ?? null } : {}), ...(now.inForce !== undefined ? { inForce: now.inForce } : {}), ...appliedLater(saved),
      ...(!verified && spec.live ? { error: spec.live === "power" ? "Saved, but it does not work now: this computer is not protected." : "Saved, but the screen does not show it." } : {}),
      ...(waitsOn ? { waitsOn, note: `Saved. It takes effect once ${waitsOn.label} is on, and ${waitsOn.label} is off now: say so. Turn ${waitsOn.label} on only if the person asked for that too.` } : {}) };
    return group === "display" ? this.displayTrial.told(result) : result;
  }

  /** One user-facing setting's value, label and allowed values. */
  async getSetting(group, key, user = this.identity.requireCurrentUser()) {
    const spec = settingSpec(await loadSettingsSchema(), group, key);
    if (!spec) return { ok: false, code: "UNKNOWN_SETTING", error: `No setting ${group}.${key}.` };
    const { value, ...now } = await this._liveSetting(spec, group, key, user);
    return { setting: `${group}.${key}`, label: spec.label, value: value ?? null, type: spec.type, ...now, ...(spec.values ? { values: spec.values } : {}),
      ...(spec.min !== undefined ? { min: spec.min, max: spec.max } : {}) };
  }

  /**
   * A setting as it is now. The schema's `live` says where that is read: "displays" from the screens, "power" from what
   * locks this computer. For "power", chosen is what is stored and inForce whether it works (null: not known).
   */
  async _liveSetting(spec, group, key, user) {
    if (spec.live === "displays") return { value: liveScale(await this.getDisplays().catch(() => [])) };
    const chosen = readSettingValue(spec, await this.getSettings(group, user) || {}, key);
    if (spec.live !== "power") return { value: chosen };
    const works = await this.appServer.getService("PowerService").then((power) => power.settingsInForce()).catch((error) => {
      this.log.warn("What protects this computer was not read", { error: error?.message });
      return { [key]: null };
    });
    const now = key in works ? works[key] : chosen;
    return { value: now ?? chosen, chosen, inForce: now === null ? null : now === chosen };
  }

  /** The preset the desktop style implies (its theme's osPreset), as the panel reads it. */
  async _themePreset(user) {
    const themeId = (await this.getSettings("appearance", user) || {}).themeId || DEFAULT_THEME_ID;
    const theme = await (await this.appServer.getService("ThemeService")).getTheme(themeId).catch(() => null);
    return theme?.osPreset || "classic";
  }

  /** The panels on screen now: where each sits, auto-hide, height and applets. */
  async getPanels(user = this.identity.requireCurrentUser()) {
    return describePanels(await this.getSettings("panel", user) || {}, await this._themePreset(user), await this.placedOutputs(user));
  }

  /** The monitors that can have panels: [{ name, description, main }]. */
  async placedOutputs(user = this.identity.requireCurrentUser()) {
    return placedOutputs(await this.getDisplays().catch(() => []), await this.getSettings("display", user));
  }

  /** The monitor a request names, or { error } with the ones there are. */
  async _outputNamed(name, user) {
    const outputs = await this.placedOutputs(user);
    const output = outputs.find((o) => o.name === name);
    return output ? { output, outputs } : { error: `No display ${name}; displays: ${outputs.map((o) => o.name).join(", ") || "none"}` };
  }

  /**
   * Which panels a monitor has ("same" as the main one, "none", or its "own", which start as a copy of what it shows)
   * and whether its dock lists all windows or only that monitor's; read back.
   */
  async setMonitorPanels({ monitor, panels, dockWindows }, user = this.identity.requireCurrentUser()) {
    const { output, outputs, error } = await this._outputNamed(monitor, user);
    const invalid = error || (output.main && panels !== undefined ? `${monitor} is the main display: its panels are the ones set with setPanel` : null);
    if (invalid) return { ok: false, code: "INVALID_VALUE", error: invalid };
    const themePreset = await this._themePreset(user);
    await this.updateSettingsStrict("panel", (current) => withMonitorChoice(current || {}, activePreset(current, themePreset), output, { panels, dockWindows }), user);
    const after = describePanels(await this.getSettings("panel", user) || {}, themePreset, outputs.length > 1 ? outputs : [output, output]).monitors.find((m) => m.monitor === monitor);
    const verified = (panels === undefined || after.panels === panels) && (dockWindows === undefined || after.dockWindows === dockWindows);
    return { ok: verified, verified, ...after };
  }

  /**
   * Move the panel, auto-hide it, resize it, or add/remove an applet (clock, workspaces
   * ...), and read the result back the way the panel resolves it.
   */
  async setPanel({ monitor, ...change }, user = this.identity.requireCurrentUser()) {
    const named = monitor === undefined ? {} : await this._outputNamed(monitor, user);
    if (named.error) return { ok: false, code: "INVALID_VALUE", error: named.error };
    const output = named.output?.main ? null : named.output || null;
    const themePreset = await this._themePreset(user);
    // Change and write under the group's lock, so a concurrent save is not overwritten.
    let next = null, saved = null;
    await this.updateSettingsStrict("panel", (current) => {
      next = changePanel(current || {}, themePreset, change, output);
      return next.error ? null : next.settings;
    }, user, { onSaved: (answer) => { saved = answer; } });
    if (next.error) return { ok: false, code: "INVALID_VALUE", error: next.error };
    const shown = (settings) => {
      const all = describePanels(settings || {}, themePreset, output ? [output, output] : []);
      return (output ? all.monitors[0].ownPanels || [] : all.panels).find((p) => p.id === next.panel.id);
    };
    const after = shown(await this.getSettings("panel", user));
    const want = shown(next.settings);
    const verified = Boolean(after) && JSON.stringify(after) === JSON.stringify(want);
    return { ok: verified, verified: verified && !stillAtWork(saved), panel: after || null, ...appliedLater(saved), ...(next.fromPreset !== "custom" ? { note: `The ${next.fromPreset} layout is now a custom layout (Settings > Dock & Panel can switch back).` } : {}) };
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
    let saved = null;
    // Apply under the group's lock, so a concurrent save of other appearance keys is kept.
    await this.updateSettingsStrict("appearance", (settings) => {
      const next = { ...settings, ...fields };
      // The panel icon colour comes with the style too, like the accent: the last style's (or the
      // person's) colour left Ubuntu's white panel icons purple. The style's own
      // --os-icon-accent-default (or the mode default) applies until the person picks one again.
      delete next.iconAccent;
      return next;
    }, user, { onSaved: (answer) => { saved = answer; } });
    const after = (await this.getSettings("appearance", user) || {}).themeId;
    return { ok: after === theme.id, verified: after === theme.id && !stillAtWork(saved), changed: true, observed: { style: after, name: theme.name, looksLike: looksLike(theme)[0] || null }, ...appliedLater(saved) };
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
   * returns true when the settings are in force, { ok: true, applied: "pending" | "later" } when they are not yet, and
   * throws SETTINGS_NOT_APPLIED when they are not (settings-app.md, "Stored is not yet in force"). With it (settings-app.md "Saving settings and concurrent writers") the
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
      return this._inForce(await withFileLock(userPath, () => this._storeUnlocked(safeName, snapshot, user)));
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot))
      throw Object.assign(new Error("Settings must be an object"), { code: "INVALID_SETTINGS" });
    let merged = false;
    const change = await withFileLock(userPath, async () => {
      const stored = await this._readStoredSettingsUnlocked(safeName, user);
      let next = snapshot;
      if (stored.revision !== String(expectedRevision)) {
        if (!base || typeof base !== "object" || Array.isArray(base)) throw settingsConflict(safeName, [], stored.revision);
        const result = mergeSettingsByKey(base, snapshot, stored.settings);
        if (result.conflicts.length) throw settingsConflict(safeName, result.conflicts, stored.revision);
        next = result.merged;
        merged = true;
      }
      return this._storeUnlocked(safeName, next, user);
    });
    const saved = await this._inForce(change);
    const after = await withFileLock(userPath, () => this._readStoredSettingsUnlocked(safeName, user));
    return { ok: true, revision: after.revision, settings: after.settings, merged, ...(saved === true ? { applied: "now" } : saved) };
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

  /** Store a group and start to bring it into force. Call with the group's lock held, then _inForce() with the lock free: a slow part never keeps others from reading. */
  async _storeUnlocked(name, settings, user) {
    if (!name || !settings) throw new Error("Settings name and payload are required");
    const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "");
    const userPath = path.join(this.getCurrentUserConfigDir(user), `${safeName}.json`);

    await mkdir(path.dirname(userPath), { recursive: true });
    // The file being replaced: what the file already keeps, and the change to undo.
    const storedBefore = await readSettingsObjectStrict(userPath).catch(() => this._keepUnreadable(userPath, user));
    const defaults = await this._groupDefaults(safeName);
    // Read while the screens still show what was there before.
    const tried = safeName === "display" ? await this.displayTrial.saving(storedBefore, settings, user) : null;
    // Callers pass the whole group (defaults included); the file keeps only what was chosen.
    const toStore = storedSettings(settings, storedBefore, defaults);
    const helpers = this.findHelpersByBinding(safeName);
    let confirmed;
    const trying = this._tries(safeName, changedKeys({ ...defaults, ...toStore }, { ...defaults, ...(storedBefore || {}) }));
    try {
      refusePersonOnly(safeName, { ...defaults, ...(storedBefore || {}) }, { ...defaults, ...toStore });
      // A helper can refuse what the computer cannot do: then nothing is written, and the save says why.
      for (const helper of helpers) await helper.beforeSettingsSaved?.(settings, { user });
      // In place without the disk's confirmation is saved: everything that follows the file runs, or the screen and the file disagree.
      confirmed = await savedOrInPlace(writeJsonAtomic(userPath, toStore));
    } catch (error) {
      trying.end(false);
      for (const helper of helpers) await helper.settingsNotSaved?.().catch((failed) => this.log.warn("Not saved, and still shown", { group: safeName, error: failed?.message }));
      await tried?.failed();
      throw error?.notInForce ? settingsNotApplied(safeName, { reason: error.code, saved: false, cause: error }) : error;
    }
    this.chownToUser(userPath, user);
    // The group as it now reads. Histories compare what the group read before and after, so a
    // first save does not record every default as a change "by you".
    settings = settings && typeof settings === "object" && !Array.isArray(settings) ? { ...defaults, ...toStore } : settings;
    const previous = { ...defaults, ...(storedBefore || {}) };
    this.watchSettingsFile(safeName, userPath, user);
    this.settingsCache.set(`${user?.username || 'default'}:${safeName}`, settings);
    this.log.info(`OSConfigurationService: Saved settings '${safeName}'`);
    const revision = settingsRevision(await readFile(userPath, "utf8").catch(() => null));
    this.ownRevisions.set(userPath, revision);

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

    const removed = Object.keys(previous).filter((key) => settings?.[key] === undefined);
    this.announceSettings(safeName, settings, revision, { removed, settled: trying.settled });
    // Started here, so the parts get two saves in the order in which they were stored.
    const applying = this.applySettings(safeName, settings, { user, previous });
    // Whether a display change needs the person's yes is settled before the next one may start: it notes what to go back to.
    if (tried) await ((await applying).outcome?.reason ? tried.failed() : tried.done());
    return { group: safeName, user, userPath, revision, storedBefore, previous, settings, confirmed, applying, trying };
  }

  /** These keys of a group hold a value that can still go back. end(stays) settles it; a try nobody ends stays after TRY_ENDS_MS, or the group would never be synced again. */
  _tries(group, keys) {
    const all = this.unsettled ||= new Map();
    if (!all.has(group)) all.set(group, new Set());
    const one = { keys };
    one.settled = new Promise((resolve) => { one.end = (stays) => { clearTimeout(one.timer); all.get(group).delete(one); resolve(stays); }; });
    all.get(group).add(one);
    one.timer = setTimeout(() => {
      this.log.warn("A settings change was never settled; it counts as kept", { group, keys });
      one.end(true);
    }, this.config?.tryEndsMs ?? TRY_ENDS_MS);
    one.timer.unref?.();
    return one;
  }

  /** The keys of a group whose value can still go back, and when all of them are settled. */
  unsettledSettings(group) {
    const tries = [...(this.unsettled?.get(group) || [])];
    return { keys: new Set(tries.flatMap(({ keys }) => keys)), settled: Promise.all(tries.map(({ settled }) => settled)) };
  }

  /** The answer of a save, once its change is in force, still at work after the group's time, or refused (it throws). */
  async _inForce(change) {
    const { group: safeName, confirmed, trying } = change;
    const { outcome, finished } = await change.applying.catch((error) => { trying.end(true); throw error; });
    if (outcome?.reason) {
      const back = putsBack(safeName, outcome.reason) && await this._putBack(change);
      trying.end(!back);
      if (!back) await this._recordChange(change);
      throw await this._refused(change, outcome, back);
    }
    if (outcome) trying.end(true);
    await this._recordChange(change);
    if (!outcome) finished.then((late) => this._appliedLate(change, late)).finally(() => trying.end(true)).catch((error) => this.log.error("The end of a slow setting was not told", { group: safeName, error: error?.message }));
    if (confirmed && outcome && !outcome.later) return true;
    return { ok: true, applied: !outcome ? "pending" : outcome.later ? "later" : "now", ...(confirmed ? {} : { notConfirmed: true }) };
  }

  /** The change goes into the history once it is in force, or stays although a part missed it; one that was put back never does. */
  async _recordChange(change) {
    const { group, previous, settings, user } = change;
    if (recordableGroup(group)) change.entryId = await this._recordSettingsChange(group, previous, settings, user);
  }

  /**
   * Bring a stored group into force: its bound helpers, then what services gave with appliesSettings().
   * @returns {Promise<{ outcome: null | { later?: string, reason?: string, cause?: Error }, finished: Promise<object> }>} see SettingsApplier
   */
  applySettings(group, settings, { user, previous }) {
    const context = { name: group, user, previous };
    // As the person, also when a timer or another service made the change: a part that reads other settings has no request to go by.
    return this.applier.apply(group, [
      ...this.findHelpersByBinding(group).filter((helper) => typeof helper.onSettingsChanged === "function").map((helper) => () => helper.onSettingsChanged(settings, context)),
      ...[...(this.appliers.get(group) || [])].map((fn) => () => fn(settings, context)),
    ].map((part) => () => this.runAsSessionOwner(part)));
  }

  /** The error that says what became of a change that was refused: stored, back, or back and not in force either. */
  async _refused({ group, previous }, { reason, cause }, back) {
    if (!back) return settingsNotApplied(group, { reason, saved: true, cause });
    const { outcome, finished } = await back.applying;
    // The earlier value is still being applied: its end is told like any other late one.
    if (!outcome) finished.then(async (late) => {
      if (late.reason && await this._stillHeld(back)) await this.tellNotApplied(settingsNotApplied(group, { reason: late.reason, saved: false, neither: true, cause: late.cause }).details);
    }).catch((error) => this.log.error("The end of an earlier setting was not told", { group, error: error?.message }));
    return settingsNotApplied(group, { reason: reasonAfterPutBack(reason, previous, outcome), saved: false, neither: Boolean(outcome?.reason), cause });
  }

  /** Those of KEYS that still hold what a change stored: somebody may have saved the group since. */
  static heldKeys(keys, stored, settings) { return keys.filter((key) => isDeepStrictEqual(stored[key], settings[key])); }

  async _stillHeld({ group, user, keys, settings }) {
    const now = await this.getSettingsStrict(group, user).catch(() => null);
    return Boolean(now) && OSConfigurationService.heldKeys(keys, now, settings).length > 0;
  }

  /**
   * Not in force: what this change set goes back, in the file, on every surface and in the parts that did take it over.
   * What somebody saved since stays, also in the same group. False: nothing of the change is left, or the disk refuses.
   * @returns {Promise<false | { keys: string[], settings: object, applying: Promise<object> }>} applying: how the earlier values come into force (applySettings)
   */
  async _putBack({ group, user, userPath, storedBefore, previous, settings }, { late = false } = {}) {
    return withFileLock(userPath, async () => {
      const defaults = await this._groupDefaults(group);
      let next, keys, now;
      try {
        const stored = (await readSettingsObjectStrict(userPath)) || {};
        now = { ...defaults, ...stored };
        keys = OSConfigurationService.heldKeys(changedKeys(settings, previous), now, settings);
        if (!keys.length) return false;
        next = { ...stored };
        for (const key of keys) if (storedBefore && key in storedBefore) next[key] = storedBefore[key]; else delete next[key];
        if (storedBefore || Object.keys(next).length) { await savedOrInPlace(writeJsonAtomic(userPath, next)); this.chownToUser(userPath, user); }
        else await rm(userPath, { force: true });
      } catch (error) {
        this.log.error("The earlier setting could not be stored again", { group, error: error?.message });
        return false;
      }
      const back = { ...defaults, ...next };
      const revision = settingsRevision(await readFile(userPath, "utf8").catch(() => null));
      this.ownRevisions.set(userPath, revision);
      this.settingsCache.set(`${user?.username || "default"}:${group}`, back);
      this.announceSettings(group, back, revision, { undone: late ? keys : undefined });
      // The volumes of the sound system may be newer than the file: they are left alone.
      const applying = applyRule(group).applyAgain === false ? Promise.resolve({ outcome: {}, finished: Promise.resolve({}) }) : this.applySettings(group, back, { user, previous: now });
      return { group, user, keys, now, settings: back, applying };
    });
  }

  /** How a setting ended that was still being applied when its save answered. A later save of something else in the group changes nothing about it. */
  async _appliedLate(change, outcome) {
    if (!outcome.reason) return;
    const { group, user } = change;
    if (!await this._stillHeld({ ...change, keys: changedKeys(change.settings, change.previous) })) return; // chosen anew since: that save has its own answer
    const back = putsBack(group, outcome.reason) && await this._putBack(change, { late: true });
    change.trying.end(!back);
    // The history has the change already: it counts as undone, so "undo" does not bring it back.
    if (back && change.entryId) await historyNote.run({ by: "system", undoOf: change.entryId }, () => this._recordSettingsChange(group, back.now, back.settings, user));
    await this.tellNotApplied((await this._refused(change, outcome, back)).details);
  }

  /** For a change whose answer nobody waits for (a slow part, a key press, a file another program wrote): the open Settings page and a notification say it. */
  async tellNotApplied(details) {
    this.appServer?.io?.emit?.("settings-not-applied", details);
    try { await notifySettingsNotApplied({ appServer: this.appServer, details, translate: serverText }); }
    catch (error) { this.log.warn("The notice of a setting that is not in force failed", { ...details, error: error?.message }); }
  }

  /** A settings file that can't be read is about to be replaced: a copy is kept. Without that nothing is saved. */
  async _keepUnreadable(userPath, user) {
    const kept = await keepUnreadable(userPath, { own: (made) => this.chownToUser(made, user) });
    this.log.warn("A settings file could not be read; a copy was kept", { file: path.basename(kept) });
    return null;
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
            await savedOrInPlace(writeJsonAtomic(userPath, result.next));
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
      await savedOrInPlace(writeJsonAtomic(appliedPath, { version: 1, applied: [...applied, ...done] }));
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
      const changes = diffSettings(before, after, { internal: { ...unrecordedKeys(spec), ...notInHistory(group) } });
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
        await savedOrInPlace(writeJsonAtomic(file, { version: 1, entries }));
        this.chownToUser(file, user);
        return entries[0] || null;
      });
      // A change the Assistant made, for the desktop's action strip (its Undo) and
      // the Settings row it changed.
      if (["assistant", "automation"].includes(latest?.by)) this.appServer.io?.emit("assistant:settings-change", describeEntry(latest));
      return latest?.id || null;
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
    const mine = (e) => !thread || (["assistant", "automation"].includes(e.by) && e.thread === thread);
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
    let change = null;
    const owner = Object.hasOwn(SETTINGS_OWNERS, safeName) ? SETTINGS_OWNERS[safeName] : null;
    const outcome = owner ? await historyNote.run({ undoOf: entry.id, by }, async () => undoInOwner(owner, await this.appServer.getService(owner.service), entry, user))
      : await withFileLock(userPath, async () => {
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
      change = await historyNote.run({ undoOf: entry.id, by }, () => this._storeUnlocked(safeName, patch.next, user));
      const after = { ...(await this._groupDefaults(safeName)), ...((await readSettingsObjectStrict(userPath)) || {}) };
      const verified = patch.restored.every((r) => isDeepStrictEqual(after[r.key], patch.next[r.key]));
      return { ...patch, verified };
    });
    const saved = change && await historyNote.run({ undoOf: entry.id, by }, () => this._inForce(change));
    if (!outcome.restored.length) {
      if (outcome.personOnly) return { ok: false, code: "PERSON_ONLY", error: "Only the person changes this back, in Settings: it lets the Assistant do more without asking.", change: describeEntry(entry), skipped: outcome.skipped };
      return { ok: false, code: "NOTHING_RESTORED", error: "Nothing could be put back.", change: describeEntry(entry), skipped: outcome.skipped };
    }
    // Light/dark also lives in the GTK colour scheme, which a settings save alone doesn't set.
    const theme = outcome.restored.find((r) => safeName === "appearance" && r.key === "theme");
    if (theme && (theme.to === "light" || theme.to === "dark")) await applyColorScheme(this.appServer, theme.to).catch(() => null);
    return { ok: outcome.verified, verified: outcome.verified && !stillAtWork(saved), undid: describeEntry(entry),
      restored: outcome.restored.map((r) => ({ setting: `${safeName}.${r.key}`, ...(r.label ? { label: r.label } : {}), from: r.from, to: r.to })), ...appliedLater(saved),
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

  /** Tell every surface and listener what a group holds now. */
  announceSettings(safeName, settings, revision = undefined, { undone, removed = [], settled } = {}) {
    this.dispatchSettingsChanged(safeName, settings, revision);
    const by = historyNote.getStore()?.by || null;
    for (const listener of this.changeListeners) {
      try { listener(safeName, settings, { by, undone, removed, settled }); } catch (err) { this.log.warn("Settings listener failed", { name: safeName, error: err?.message }); }
    }
  }

  /** Another program wrote the file: brought into force like a save. Its writer hears nothing, so a failure is told on the screen; the file stays as it was written. */
  async settingsFileChanged(safeName, settings, user) {
    const previous = this.getSettingsForUserCached(safeName, user);
    this.settingsCache.set(`${user?.username || "default"}:${safeName}`, settings);
    this.announceSettings(safeName, settings);
    const { finished } = await this.applySettings(safeName, settings, { user, previous });
    const { reason, cause } = await finished;
    if (reason) await this.tellNotApplied(settingsNotApplied(safeName, { reason, saved: true, cause }).details);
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
        const text = await readFile(userPath, "utf8").catch(() => null);
        if (settingsRevision(text) === this.ownRevisions.get(userPath)) return; // this server's own save: already announced and applied
        const stored = await readJsonSafe(userPath);
        if (stored) {
          // The file keeps only chosen keys; listeners get the group as it reads.
          const settings = stored && typeof stored === "object" && !Array.isArray(stored) ? { ...(await this._groupDefaults(safeName)), ...stored } : stored;
          await this.settingsFileChanged(safeName, settings, user);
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
    return Object.values(this.helpers || {}).filter((helper) => {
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

  /** The screens as the compositor has them. When they can't be read: [], or with `strict` an error (a person or the Assistant asked). */
  async getDisplays({ strict = false } = {}) {
    return new Promise((resolve, reject) => {
      const unread = () => (strict ? reject(Object.assign(new Error("The screens could not be read."), { code: "DISPLAYS_UNREADABLE" })) : resolve([]));
      const user = this.identity.requireCurrentUser();
      const [file, args] = sessionCommand(user, ["wlr-randr"]);
      execFile(file, args, { env: childEnvironment() }, (err, stdout, stderr) => {
        if (err) {
          this.log.error(`wlr-randr command failed: ${stderr || err.message}`);
          return unread();
        }
        try {
          const displays = parseWlrRandrOutput(stdout);
          resolve(displays);
        } catch (parseErr) {
          this.log.error(`Failed to parse wlr-randr output: ${parseErr.message}`);
          unread();
        }
      });
    });
  }

  /** Tells the compositor what the workspace settings say about several monitors, and which one is the main one. */
  async applyWorkspaceMode() { return this.runAsSessionOwner(() => this._applyWorkspaceMode()); } // also asked at the start, without a request

  async _applyWorkspaceMode() {
    try {
      const [settings, display, displays] = await Promise.all([this.getSettings("workspaces"), this.getSettings("display"), this.getDisplays()]);
      const main = placedOutputs(displays, display).find((output) => output.main)?.name || "";
      await (await this.appServer.getService("AppMageCompositorService")).setWorkspaceMode(workspaceMode(settings), main);
    } catch (error) {
      this.log.warn("The workspaces of several monitors were not set", { error: error?.message });
    }
  }

  /** Monitors were plugged in, removed or resized: their remembered arrangement, then windows back in reach. */
  async displaysChanged(user = this.identity.requireCurrentUser()) {
    await this.displayTrial.resume(user);
    const result = await this.helpers["Display"].displaysChanged(user);
    if (result.unlit) await this._tellUnlit(result.unlit);
    if (result.changed) {
      this.appServer?.io?.emit("displays-changed", {});
      await this.applyWorkspaceMode();
      const connected = realDisplays(await this.getDisplays().catch(() => [])).map((d) => d.name);
      if (connected.length) this.appServer.getService("PowerService").then((power) => power?.monitorsChanged?.(connected))
        .catch((error) => this.log.warn("Power did not follow the monitors", { error: error?.message }));
      // Also at sign-in, when the desktop page reports its monitors for the first time.
      this.monitorPicture?.applyNightLight(user).catch((error) => this.log.warn("Night light not applied", { error: error?.message }));
    }
    clearTimeout(this._rescueTimer);
    this._rescueTimer = setTimeout(() => {
      this.appServer.getService("AppMageCompositorService").then(rescueWindows)
        .then((moved) => { if (moved) this.log.info("Windows brought back after a display change", { moved }); })
        .catch((error) => this.log.warn("Windows not checked after a display change", { error: error?.message }));
    }, RESCUE_AFTER_MS);
    this._rescueTimer.unref?.();
    return result;
  }

  /** A monitor was connected that the graphics card cannot run beside the others: it stays dark, so say why. */
  async _tellUnlit(names) {
    const t = await serverText(this.appServer);
    const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
    await notifications?.addNotification?.({ title: t("This display stays off"), appName: t("Displays"), icon: "video-display", category: "device",
      text: t("The graphics card can't run {display} together with the other displays. Turn one of them off in Settings, Display.", { display: names.join(", ") }),
    }).catch((error) => this.log.warn("Notification about a dark display failed", { error: error?.message }));
  }

  /** The laptop's lid was opened or closed (PowerService). */
  async lidChanged(closed, user = this.identity.requireCurrentUser()) {
    await this.helpers["Display"].lidChanged(closed, user);
    this.appServer?.io?.emit("displays-changed", {});
  }

  /** Laptop only, the same picture, one desktop across all, or the other monitors only (Super+P). */
  async getDisplayMode(user = this.identity.requireCurrentUser()) {
    const { mode, modes, first, monitors, lidClosed } = await this.helpers["Display"].displayModes(user);
    const power = await this.appServer.getService("PowerService").catch(() => null);
    return { mode, modes, first, laptop: isOwnScreen({ name: first }), displays: monitors.map((m) => m.name), lidClosed, presentation: Boolean(power?.presenting) };
  }

  async setDisplayMode(mode, user = this.identity.requireCurrentUser()) {
    const result = await this.helpers["Display"].setDisplayMode(mode, user);
    if (result.ok) this.appServer?.io?.emit("displays-changed", {});
    return this.displayTrial.told(result);
  }

  /** The connected monitors: name, place, resolution, scale, which is the main one. */
  async getMonitors(user = this.identity.requireCurrentUser()) {
    const { displays, monitors, settings } = await this._monitorsNow(user);
    return { monitors: describeMonitors(displays, monitors, settings.mainMonitor), mode: (await this.helpers["Display"].displayModes(user)).mode, ...(this.displayTrial.open ? { waitsForPersonsYes: true } : {}) };
  }

  async _monitorsNow(user) {
    const displays = realDisplays(await this.getDisplays());
    const settings = await this.getSettings("display", user) || {};
    return { displays, settings, monitors: currentMonitors(displays, settings.monitors || []) };
  }

  /** One change to one monitor (desktop/MonitorArrangement.js), saved like Settings > Display and read back. */
  async setMonitor(change, user = this.identity.requireCurrentUser()) {
    const now = await this._monitorsNow(user);
    const wanted = changeMonitor({ ...now, mainMonitor: now.settings.mainMonitor }, change);
    if (wanted.error) return { ok: false, code: wanted.code, error: wanted.error };
    try {
      await this.saveSettings("display", { ...now.settings, monitors: wanted.monitors, ...(wanted.mainMonitor ? { mainMonitor: wanted.mainMonitor } : {}) }, user);
    } catch (error) {
      if (!["TOO_MANY_DISPLAYS", "DISPLAY_MODE_REFUSED", "DISPLAYS_ASLEEP"].includes(error?.code)) throw error;
      return { ok: false, code: error.code, error: error.message };
    }
    this.appServer?.io?.emit("displays-changed", {});
    // The compositor gives a screen its window's size back a moment after its settings changed. The same size as before is possible too.
    const chosenBefore = now.monitors.filter((m) => !followsWindow(m)).map((m) => m.name);
    const givenBack = wanted.monitors.filter((m) => followsWindow(m) && chosenBefore.includes(m.name)).map((m) => m.name);
    const sizeOf = (state, name) => state.displays.find((d) => d.name === name)?.currentMode;
    let after = await this._monitorsNow(user);
    for (const end = Date.now() + 2000; Date.now() < end && givenBack.some((name) => sizeOf(after, name) === sizeOf(now, name));) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      after = await this._monitorsNow(user);
    }
    const { monitors, displays, settings } = after;
    const shown = describeMonitors(displays, monitors, settings.mainMonitor);
    const goal = describeMonitors(now.displays, wanted.monitors, wanted.mainMonitor);
    const verified = showsWhatWasAsked(goal, shown, wanted.monitors.filter(followsWindow).map((m) => m.name));
    return this.displayTrial.told({ ok: verified, verified, monitor: shown.find((m) => m.name === wanted.name), ...(verified ? {} : { code: "NOT_APPLIED", error: "Saved, but the displays do not show it." }) });
  }

  /** Variable refresh rate, 10-bit colour, night light and brightness of each monitor: what it can do, and what is on. */
  async getMonitorPicture({ monitor } = {}, user = this.identity.requireCurrentUser()) {
    return { monitors: await this.monitorPicture.get(user, monitor) };
  }

  async setMonitorPicture(change, user = this.identity.requireCurrentUser()) {
    return this.displayTrial.told(await this.monitorPicture.set(change, user));
  }

  /** The person's answer to "Keep these display settings?" (desktop/DisplayTrial.js). */
  async answerDisplayQuestion({ requestId, keep }) {
    const result = await this.displayTrial.answer(requestId, keep);
    // As after Keep in Settings; without it the sign-in screen keeps its size.
    if (result.kept) await this.rememberSignInScale().catch((error) => this.log.warn("The sign-in screen keeps its scale", { error: error?.message }));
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

  async startMicMonitoring(owner = null) {
    const user = this.identity.requireCurrentUser();
    const helper = this.helpers["Audio"];
    if (helper && typeof helper.startMicMonitoring === "function") {
      return helper.startMicMonitoring(user, owner);
    }
  }

  async stopMicMonitoring(owner = null) {
    const helper = this.helpers["Audio"];
    if (helper && typeof helper.stopMicMonitoring === "function") {
      return helper.stopMicMonitoring(owner);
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

  /** The active layout and the others, for an indicator; `layouts` is empty when the compositor cannot say. */
  async getActiveKeyboard({ language } = {}) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    return this.helpers["KeyboardLayout"].describeActive(await compositor.keyboard().catch(() => null), { language });
  }

  /** What is printed on the person's keys where a US keyboard has something else ({ KeyQ: "a" }), for the
   *  names of shortcuts; {} when the compositor does not answer: then they have their US names. */
  async keyboardLetters() {
    const state = await Promise.resolve(this.appServer.getService("AppMageCompositorService")).then((compositor) => compositor.keyboard()).catch(() => null);
    return state?.latinKeys && typeof state.latinKeys === "object" ? state.latinKeys : {};
  }

  /** Changes the active layout: { index }, { next: true }, { latin: true }, or { layout }, its code or name. */
  async switchKeyboardLayout({ language, layout, ...request }) {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    if (layout !== undefined) {
      const wanted = layout.trim().toLowerCase();
      const { layouts } = await this.getActiveKeyboard({ language });
      const names = (entry) => [entry.variant ? `${entry.layout}(${entry.variant})` : entry.layout, entry.name, entry.short, entry.layout].map((name) => name.toLowerCase());
      const index = [(entry) => names(entry).includes(wanted), (entry) => entry.name.toLowerCase().startsWith(wanted)].map((matches) => layouts.findIndex(matches)).find((at) => at >= 0);
      if (index === undefined) throw Object.assign(new Error("This is not one of the person's keyboard layouts. Add it first."), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
      request = { index };
    }
    const state = await compositor.keyboard(request).catch(() => null);
    if (!state) throw Object.assign(new Error("The keyboard layout could not be changed."), { code: "KEYBOARD_NOT_CHANGED" });
    return this.helpers["KeyboardLayout"].describeActive(state, { language });
  }

  /**
   * The person's layouts in their order (the first is active after sign-in) and the key that switches.
   * Answers with what the compositor's configuration holds afterwards, so a failed write is not a success.
   */
  async setKeyboardLayouts({ layouts, switchKey }) {
    const helper = this.helpers["KeyboardLayout"];
    const chosen = cleanLayouts({ layouts });
    const { layouts: wanted, unknown } = await helper.complete(chosen, switchKey);
    if (!chosen.length || chosen.length !== layouts.length || unknown.length) throw Object.assign(new Error("There is no such keyboard layout."), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
    const stored = await this.getSettings("keyboard-layout").catch(() => null);
    await this.saveSettings("keyboard-layout", { ...stored, ...wanted[0], layouts: wanted, ...(switchKey ? { switchKey } : {}) });
    const { layoutsList: _all, ...now } = await helper.getKeyboardState();
    const code = (list) => list.map((entry) => `${entry.layout}:${entry.variant}`).join();
    if (code(now.layouts) !== code(wanted)) throw Object.assign(new Error("The keyboard layouts could not be saved."), { code: "KEYBOARD_NOT_SAVED" });
    return now;
  }

  /** The login screen: a layout that is not among the computer's, for the person who needs it now. */
  async useLoginKeyboard({ layout, variant = "", language }) {
    const helper = this.helpers["KeyboardLayout"], compositor = await this.appServer.getService("AppMageCompositorService");
    if (!(await helper.registry.has(layout, variant))) throw Object.assign(new Error("There is no such keyboard layout."), { code: "KEYBOARD_LAYOUT_UNKNOWN" });
    const now = await this.getActiveKeyboard({ language });
    const same = (entry) => entry.layout === layout && entry.variant === variant;
    const known = now.layouts.findIndex(same);
    if (known >= 0) return this.switchKeyboardLayout({ index: known, language });
    // The Latin one stays: it is what the next person at this screen can always go back to.
    const others = now.layouts.filter((entry) => entry.layout);
    const kept = [...others.filter((entry) => entry.latin).slice(0, 1), ...others.filter((entry) => !entry.latin), ...others.filter((entry) => entry.latin).slice(1)].slice(0, 3);
    const { layouts, switching } = await helper.complete([...kept, { layout, variant }].map((entry) => ({ layout: entry.layout, variant: entry.variant })));
    await compositor.configureKeyboard({ layout: layouts.map((entry) => entry.layout).join(","), variant: layouts.map((entry) => entry.variant).join(","), options: switching });
    return this.activateKeyboardLayout({ layout, variant }, { language });
  }

  /** Makes a layout the active one as soon as the compositor has it: it reads other layouts a moment
   *  after they were written. Null when the compositor cannot say. */
  async activateKeyboardLayout({ layout, variant = "" }, { language } = {}) {
    const deadline = Date.now() + 2000;
    for (;;) {
      const { layouts } = await this.getActiveKeyboard({ language });
      if (!layouts.length) return null;
      const index = layouts.findIndex((entry) => entry.layout === layout && entry.variant === variant);
      if (index >= 0) return this.switchKeyboardLayout({ index, language });
      if (Date.now() >= deadline) throw Object.assign(new Error("The keyboard layout could not be changed."), { code: "KEYBOARD_NOT_CHANGED" });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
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
