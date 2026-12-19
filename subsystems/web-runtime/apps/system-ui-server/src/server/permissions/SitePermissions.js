// Site permissions in app windows (2026-12-08): camera, microphone, location, notifications and the
// other things a web page asks WebKit for, in a web app's or an installed app's window.
//
// The shell (shell/src/site_permissions.rs) asks the desktop, the desktop asks here. A decision
// the person made with "Always allow" is remembered per app and site; "Allow once" and "Don't
// allow" hold for that window only (the shell keeps them). Nothing is ever allowed without the
// person: an unknown kind, a missing dialog host or a timeout is "deny".
// Remembered decisions persist per person in <data home>/appmage/site-permissions.json; Settings >
// Apps > App Permissions lists them and takes them back.
//
// Location: the shell lets WebKit use GeoClue when the image has it; otherwise the page gets the
// place of the person's time zone (approximate, named as such in Settings).

import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, readlink } from "node:fs/promises";
import { readJsonSafe, writeJsonAtomic, withFileLock } from "../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "../desktop/serverText.js";

/** Every kind the shell can ask about, and what the dialog says the site wants to do. */
export const SITE_PERMISSION_KINDS = Object.freeze({
  camera: "use your camera",
  microphone: "use your microphone",
  "camera-microphone": "use your camera and microphone",
  screen: "see your screen",
  location: "know your location",
  notifications: "show notifications",
  clipboard: "read your clipboard",
  "pointer-lock": "hide and lock your pointer",
  "website-data": "use cookies from other sites on this page",
  "media-keys": "play protected content",
});

/** The kinds one request stands for: camera and microphone are remembered separately. */
export function kindParts(kind) {
  return kind === "camera-microphone" ? ["camera", "microphone"] : [kind];
}

/** `scheme://host[:port]` of an http(s) URL or origin, or null. */
export function siteOrigin(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

const dataHome = () => (path.isAbsolute(process.env.XDG_DATA_HOME || "") ? process.env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share"));
const defaultFile = () => path.join(dataHome(), "appmage", "site-permissions.json");
const key = (appId, origin, kind) => `${appId}\u0000${origin}\u0000${kind}`;

export class SitePermissionStore {
  #file;
  #entries = new Map();
  #loaded = null;

  constructor({ file = null } = {}) {
    this.#file = file;
  }

  get file() {
    return this.#file || defaultFile();
  }

  load() {
    if (!this.#loaded) {
      this.#loaded = readJsonSafe(this.file, { version: 1, entries: [] }).then((data) => {
        for (const entry of Array.isArray(data?.entries) ? data.entries : []) {
          const origin = siteOrigin(entry?.origin);
          if (!origin || !entry?.appId || !Object.hasOwn(SITE_PERMISSION_KINDS, entry.kind) || entry.kind === "camera-microphone") continue;
          this.#entries.set(key(entry.appId, origin, entry.kind), { appId: String(entry.appId), appName: String(entry.appName || entry.appId), origin, kind: entry.kind, allow: entry.allow === true, updatedAt: entry.updatedAt || null });
        }
      });
    }
    return this.#loaded;
  }

  async #save() {
    const entries = [...this.#entries.values()];
    await withFileLock(this.file, () => writeJsonAtomic(this.file, { version: 1, entries }));
  }

  /** true / false when every part was decided the same way, else null (ask). */
  async lookup(appId, origin, kind) {
    await this.load();
    const values = kindParts(kind).map((part) => this.#entries.get(key(appId, origin, part))?.allow);
    if (values.some((value) => typeof value !== "boolean")) return null;
    return values.every((value) => value === values[0]) ? values[0] : null;
  }

  async remember({ appId, appName, origin, kind, allow }) {
    await this.load();
    const updatedAt = new Date().toISOString();
    for (const part of kindParts(kind)) this.#entries.set(key(appId, origin, part), { appId, appName: appName || appId, origin, kind: part, allow: allow === true, updatedAt });
    await this.#save();
  }

  async list() {
    await this.load();
    return [...this.#entries.values()].sort((a, b) => a.appName.localeCompare(b.appName) || a.origin.localeCompare(b.origin) || a.kind.localeCompare(b.kind));
  }

  /** Take back one decision, or every decision for an app's site when `kind` is omitted. */
  async forget({ appId, origin, kind = null }) {
    await this.load();
    let removed = 0;
    for (const [entryKey, entry] of this.#entries) {
      if (entry.appId === appId && entry.origin === origin && (!kind || kindParts(kind).includes(entry.kind))) {
        this.#entries.delete(entryKey);
        removed += 1;
      }
    }
    if (removed) await this.#save();
    return removed;
  }
}

export const sitePermissionStore = new SitePermissionStore();

const ANSWERS = new Set(["deny", "once", "always"]);
const DEADLINE_MS = 60000;

/** The question, in the person's language: names the site, the app it is in and what it wants. */
export function sitePermissionDialog(t, { appName, origin, kind }) {
  const site = new URL(origin).host;
  return {
    type: "choice", icon: "warning", humanOnly: true,
    title: t("Allow {app} to {what}?", { app: site, what: t(SITE_PERMISSION_KINDS[kind]) }),
    message: t("{site} is open in {app}. You can change this later in Settings, Apps, App Permissions.", { site, app: appName }),
    actions: [
      { id: "deny", label: t("Don't allow") },
      { id: "once", label: t("Allow once") },
      { id: "always", label: t("Always allow"), primary: true },
    ],
  };
}

/** @returns {(request: {appId, appName, origin, kind}) => Promise<"deny"|"once"|"always">} */
export function createSitePermissionPrompter(appServer) {
  return async (request) => {
    const windows = await appServer?.getService?.("DesktopWindowService");
    if (!windows?.openTransientSurface || !windows.awaitTransientResult) return "deny";
    const t = await serverText(appServer);
    const requestId = randomUUID();
    const result = windows.awaitTransientResult(requestId);
    try {
      await windows.openTransientSurface({
        requestId, component: "dialog", lane: "modal", placement: "center",
        source: { coordinateSpace: "screen" }, anchor: {}, deadlineMs: DEADLINE_MS,
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false, toggle: false },
        props: sitePermissionDialog(t, request),
      });
    } catch (error) {
      windows.forgetTransientResult?.(requestId);
      throw error;
    }
    let timer;
    const ended = await Promise.race([result, new Promise((resolve) => { timer = setTimeout(() => resolve({ reason: "timeout" }), DEADLINE_MS + 5000); })]);
    clearTimeout(timer);
    windows.forgetTransientResult?.(requestId);
    return ended?.reason === "action" && ANSWERS.has(ended.action) ? ended.action : "deny";
  };
}

/**
 * One request from an app window: the remembered answer, else the person's. Returns
 * { decision: "once"|"always"|"deny", remembered }. Only "Always allow" is remembered.
 */
export async function decideSitePermission({ store = sitePermissionStore, prompt, appId, appName, origin, kind }) {
  const site = siteOrigin(origin);
  if (!site || !Object.hasOwn(SITE_PERMISSION_KINDS, kind) || !appId) return { decision: "deny", remembered: false };
  const known = await store.lookup(appId, site, kind);
  if (known !== null) return { decision: known ? "always" : "deny", remembered: true };
  const decision = prompt ? await prompt({ appId, appName: appName || appId, origin: site, kind }) : "deny";
  if (decision === "always") await store.remember({ appId, appName, origin: site, kind, allow: true });
  return { decision: ANSWERS.has(decision) ? decision : "deny", remembered: false };
}

/** ISO 6709 `+DDMM[SS]+DDDMM[SS]` (zone.tab) to degrees. */
export function parseIso6709(value) {
  const match = String(value || "").match(/^([+-])(\d{2})(\d{2})(\d{2})?([+-])(\d{3})(\d{2})(\d{2})?$/u);
  if (!match) return null;
  const degrees = (sign, d, m, s) => (sign === "-" ? -1 : 1) * (Number(d) + Number(m) / 60 + Number(s || 0) / 3600);
  return { latitude: degrees(match[1], match[2], match[3], match[4]), longitude: degrees(match[5], match[6], match[7], match[8]) };
}

/** Approximate: the time zone's principal city is often hundreds of kilometres away. */
export const TIMEZONE_ACCURACY_M = 500000;

/** The place pages get when the image has no GeoClue: the time zone's city, from zone.tab. */
export async function timezoneLocation({ zoneTab = "/usr/share/zoneinfo/zone.tab", localtime = "/etc/localtime" } = {}) {
  const link = await readlink(localtime).catch(() => "");
  const zone = link.includes("zoneinfo/") ? link.split("zoneinfo/").pop() : (process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "");
  if (!zone) return null;
  const table = await readFile(zoneTab, "utf8").catch(() => "");
  for (const line of table.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [, coordinates, name] = line.split("\t");
    if (name !== zone) continue;
    const position = parseIso6709(coordinates);
    if (!position) return null;
    return { ...position, accuracy: TIMEZONE_ACCURACY_M, source: "timezone", label: zone.split("/").pop().replaceAll("_", " ") };
  }
  return null;
}
