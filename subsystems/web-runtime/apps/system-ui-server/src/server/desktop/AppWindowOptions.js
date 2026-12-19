// App window options for web apps and installed apps (2026-12-08): the same choices a native
// app has. A tray icon in the panel, minimize or close to the tray, start at login, and start
// hidden in the tray.
//
// Defaults come from the app's manifest. They use the names AppBuilder apps already have in their
// Electron config: `tray` (true or { enabled }), `closeToTray`, `startMinimized`, plus
// `minimizeToTray`. A web app's site can publish them as `app_options` in its web manifest. The
// person's own choices are made from the window's menu or Settings > Apps > Startup Applications.
// They are kept per person in <data home>/appmage/app-window-options.json, and they win over the
// manifest.
//
// Hiding into the tray needs a way back: closeToTray and minimizeToTray only apply with a tray
// icon. The shell (shell/src/app_window_options.rs) applies them to the window. The panel shows
// the tray icons of the apps that are running.

import os from "node:os";
import path from "node:path";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "../../../../user-session-server/src/runtime-kit/index.js";

export const APP_WINDOW_OPTIONS = Object.freeze(["tray", "closeToTray", "minimizeToTray", "startMinimized", "autostart"]);
const NONE = Object.freeze({ tray: false, closeToTray: false, minimizeToTray: false, startMinimized: false, autostart: false });

/** The options a manifest declares (Electron config names), only the ones it names. */
export function manifestWindowOptions(manifest) {
  if (!manifest || typeof manifest !== "object") return {};
  const source = manifest.app_options && typeof manifest.app_options === "object" ? manifest.app_options : manifest;
  const out = {};
  if (typeof source.tray === "boolean") out.tray = source.tray;
  else if (source.tray && typeof source.tray === "object" && typeof source.tray.enabled === "boolean") out.tray = source.tray.enabled;
  // Starting at login is the person's choice only: a manifest cannot turn it on.
  for (const name of ["closeToTray", "minimizeToTray", "startMinimized"]) {
    if (typeof source[name] === "boolean") out[name] = source[name];
  }
  return out;
}

/** Errors for the window option fields of an .appmage app.json (empty when all are fine). */
export function checkWindowOptionFields(m) {
  const errors = [];
  if (m?.tray !== undefined && typeof m.tray !== "boolean" && !(m.tray && typeof m.tray === "object" && typeof m.tray.enabled === "boolean")) {
    errors.push("tray: true or false (or { \"enabled\": true }), whether the app has an icon in the panel's tray.");
  }
  for (const name of ["closeToTray", "minimizeToTray", "startMinimized"]) {
    if (m?.[name] !== undefined && typeof m[name] !== "boolean") errors.push(`${name}: true or false.`);
  }
  if (m?.autostart !== undefined) errors.push("autostart: starting at login is the person's choice (Settings > Apps > Startup Applications); remove it.");
  return errors;
}

/** Only known names with true/false values. */
export function cleanWindowOptions(options) {
  const out = {};
  for (const name of APP_WINDOW_OPTIONS) if (typeof options?.[name] === "boolean") out[name] = options[name];
  return out;
}

/** What applies: none, then the manifest, then the person. Hiding into the tray needs the icon. */
export function effectiveWindowOptions(manifestDefaults = {}, chosen = {}) {
  const out = { ...NONE, ...cleanWindowOptions(manifestDefaults), ...cleanWindowOptions(chosen) };
  if (!out.tray) {
    out.closeToTray = false;
    out.minimizeToTray = false;
  }
  return out;
}

const dataHome = () => (path.isAbsolute(process.env.XDG_DATA_HOME || "") ? process.env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"));

export class AppWindowOptionsStore {
  #file;
  #apps = null;

  constructor({ file = null } = {}) {
    this.#file = file;
  }

  get file() {
    return this.#file || path.join(dataHome(), "appmage", "app-window-options.json");
  }

  async #load() {
    if (!this.#apps) {
      const data = await readJsonSafe(this.file, { version: 1, apps: {} });
      this.#apps = new Map(Object.entries(data?.apps && typeof data.apps === "object" ? data.apps : {}).map(([id, value]) => [id, cleanWindowOptions(value)]));
    }
    return this.#apps;
  }

  /** The person's own choices for one app (only what they set). */
  async chosen(appId) {
    return { ...((await this.#load()).get(appId) || {}) };
  }

  async all() {
    return Object.fromEntries(await this.#load());
  }

  /** Merge the person's choices for an app; returns them. */
  async set(appId, patch) {
    const apps = await this.#load();
    const next = { ...(apps.get(appId) || {}), ...cleanWindowOptions(patch) };
    apps.set(appId, next);
    await withFileLock(this.file, () => writeJsonAtomic(this.file, { version: 1, apps: Object.fromEntries(apps) }));
    return { ...next };
  }
}

export const appWindowOptionsStore = new AppWindowOptionsStore();

/**
 * The tray icons: apps with a tray icon whose window is open or hidden in the tray. The shell
 * reports each window's state through the desktop.
 */
export class AppTray {
  constructor() {
    this.windows = new Map(); // appId -> { appId, windowId, name, icon, hidden }
  }

  report({ appId, windowId, state, name = null, icon = null, tray = false }) {
    if (!appId || !windowId) return false;
    const before = JSON.stringify(this.items());
    if (state === "closed" || !tray) {
      if (this.windows.get(appId)?.windowId === windowId || !tray) this.windows.delete(appId);
    } else {
      const prior = this.windows.get(appId);
      this.windows.set(appId, { appId, windowId, name: name || prior?.name || appId, icon: icon || prior?.icon || null, hidden: state === "hidden" });
    }
    return JSON.stringify(this.items()) !== before;
  }

  /** Panel tray items, in the shape the panel's tray already draws (plus kind: "app"). */
  items() {
    return [...this.windows.values()].sort((a, b) => a.name.localeCompare(b.name)).map((w) => ({
      kind: "app", id: `app:${w.appId}`, service: `app:${w.appId}`, appId: w.appId, windowId: w.windowId,
      title: w.name, iconName: w.icon || "bi-app-indicator", hidden: w.hidden,
    }));
  }

  windowOf(appId) {
    return this.windows.get(appId)?.windowId || null;
  }
}

export const appTray = new AppTray();
