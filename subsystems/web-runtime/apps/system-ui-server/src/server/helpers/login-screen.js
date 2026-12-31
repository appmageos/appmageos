/**
 * The login screen's settings and picture (privilege-elevation-and-root-execution.md, "The login screen").
 * Its own account owns the files and changes them itself: the last name used, the next picture of a rotation.
 * Every other session asks Root1 through the session agent, which needs an administrator's open approval; light
 * or dark alone needs none. Every failure throws: nobody is told that something was saved when it was not.
 */
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { copyFile, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";

export const LOGIN_SCREEN_DIR = "/var/lib/appmage";
const SETTING_KEYS = ["theme", "defaultUser", "autologinUser", "autologinEnabled", "lockScreenActions", "wallpaper", "wallpaperConfig"];
const BACKGROUND_KEYS = ["config", "resolved", "picture", "lastRotated"];
const DOMAIN = "Login screen";

const pick = (values, keys) => Object.fromEntries(keys.flatMap((key) => values?.[key] === undefined ? [] : [[key, values[key]]]));

/** Whether this process is the login screen's own account (or root). */
export function isLoginScreenAccount() {
  return process.getuid?.() === 0 || os.userInfo().username === "greeter";
}

export class LoginScreenStore {
  /** @param {{root1: () => Promise<{run: Function}>, own?: boolean, dir?: string, workDir?: string}} options */
  constructor({ root1, own = isLoginScreenAccount(), dir = LOGIN_SCREEN_DIR, workDir }) {
    this.root1 = root1;
    this.own = own;
    this.settingsFile = path.join(dir, "greeter.json");
    this.stateFile = path.join(dir, "wallpaper", "wallpaper-state.json");
    this.pictureFile = path.join(dir, "wallpaper", "current-login-wallpaper.jpg");
    // The session agent opens the picture too, so not a private /tmp.
    this.workDir = workDir || (own ? path.dirname(this.pictureFile) : path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 0}`, "appmage"));
  }

  async ask(verb, argument) {
    await (await this.root1()).run([verb, argument], { timeout: 30_000, domain: DOMAIN });
  }

  /** Keeps every setting that is not in `settings`. `lastUser` is the login screen's own note. */
  async saveSettings(settings) {
    if (!this.own) return this.ask("login-screen-set", JSON.stringify({ settings: pick(settings, SETTING_KEYS) }));
    // In place: the account owns this file, not the folder it is in.
    const current = await readFile(this.settingsFile, "utf8").then(JSON.parse).catch(() => ({}));
    await writeFile(this.settingsFile, JSON.stringify({ ...current, ...pick(settings, [...SETTING_KEYS, "lastUser"]) }, null, 2), "utf8");
  }

  /** The saved settings, {} before the first save. A file that is there and can't be read is an error. */
  async readSettings() {
    const text = await readFile(this.settingsFile, "utf8").catch((error) => { if (error?.code === "ENOENT") return ""; throw error; });
    const settings = text.trim() ? JSON.parse(text) : {};
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("The login screen's settings are damaged");
    return settings;
  }

  async saveBackground(state) {
    const background = pick(state, BACKGROUND_KEYS);
    if (!this.own) return this.ask("login-screen-set", JSON.stringify({ background }));
    const partial = `${this.stateFile}.${process.pid}.part`;
    await writeFile(partial, JSON.stringify(background, null, 2), "utf8");
    await rename(partial, this.stateFile);
  }

  async savePicture(file) {
    if (!this.own) return this.ask("login-screen-picture-set", file);
    const partial = `${this.pictureFile}.${randomUUID()}.part`; // two saves can overlap
    try {
      await copyFile(file, partial);
      await rename(partial, this.pictureFile);
    } finally {
      await rm(partial, { force: true });
    }
  }

  /** Runs `fill(file)`, which writes a picture there, and saves it when `fill` says so. */
  async savePictureFrom(fill) {
    const folder = await mkdtemp(path.join(this.workDir, "login-picture-"));
    try {
      const file = path.join(folder, "picture");
      if (!await fill(file)) return false;
      await this.savePicture(file);
      return true;
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
}
