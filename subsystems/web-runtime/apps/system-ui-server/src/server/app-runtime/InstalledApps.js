// Installed (external) apps as the runtime sees them -- where each one's current
// version is, its manifest, and the commands it adds to the agent catalogue.
//
// The overlay is built per app from manifests (never by regenerating the system catalogue), kept
// in memory and rebuilt only when something is installed, updated, rolled back or removed
// (`invalidate`), or after a short TTL as a safety net. Listeners (the backend host, the catalogue)
// hear each change, so uninstall removes an app's commands at once.
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as AppPackages from "../creations/AppPackages.js";
import { catalogueFor } from "./AppCommands.js";

const TTL_MS = 30_000;
let cache = null;
let generation = 1;
const listeners = new Set();

/** The person's data home, as AppPackages uses it. */
export const defaultDataHome = () => AppPackages.dataHomeOf(os.homedir());

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

/** The current version's manifest, read without mounting (app.json sits beside the image). */
async function currentManifest(home, id) {
  const state = await readJson(path.join(AppPackages.appsRoot(home), id, "state.json"));
  return { state, manifest: await readJson(path.join(AppPackages.appsRoot(home), id, "versions", String(state.current), "app.json")) };
}

/**
 * An installed app as the backend host needs it: { id, version, trust, grants, root, dataFolder,
 * manifest }, or null when it is not installed. The files come from AppPackages.installedAppRoot
 * (the one place that knows; it mounts an image and refuses a disabled or known-bad app).
 * @param {{ mounts?: object, knownBad?: object[], granted?: (id) => string[] }} [options]
 */
export async function resolveInstalledApp(home, id, { mounts = null, knownBad = [], granted = () => [] } = {}) {
  if (!AppPackages.APP_ID_PATTERN.test(String(id || ""))) throw Object.assign(new Error("Unknown app id."), { code: "INVALID_COMMAND_INPUT" });
  let located;
  try { located = await AppPackages.installedAppRoot({ home, id, mounts, knownBad }); } catch (error) {
    if (error.code === "NOT_FOUND") return null;
    throw error;
  }
  // The manifest the installer checked. The image carries a copy of its own, which nobody checked against it.
  let manifest;
  try { ({ manifest } = await currentManifest(home, id)); } catch { return null; }
  if (manifest.id !== id) return null;
  if (located.packageVersion) manifest = { ...manifest, version: located.packageVersion };
  return { id, version: located.packageVersion ? `${located.version}-${located.packageVersion}` : String(located.version), trust: located.trust || manifest.trust,
    grants: granted(id) || [], root: located.root, dataFolder: AppPackages.appDataFolder(home, id), manifest };
}

/** Bumps the generation and tells listeners (install, update, rollback, uninstall, grant change). */
export function invalidate(change = {}) {
  cache = null;
  generation += 1;
  for (const listener of listeners) {
    try { listener({ ...change, generation }); } catch { /* a listener never blocks the change */ }
  }
}

export function onChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const currentGeneration = () => generation;

/**
 * The installed apps' catalogue overlay: { generation, apps, entries }. Cheap when nothing changed.
 * @param {string} [home] data home
 */
export async function catalogueOverlay(home = defaultDataHome(), { now = Date.now(), granted = () => [] } = {}) {
  if (cache && cache.home === home && now - cache.at < TTL_MS) return cache.value;
  const root = AppPackages.appsRoot(home);
  const mtime = (await stat(root).catch(() => null))?.mtimeMs ?? 0;
  if (cache && cache.home === home && cache.mtime === mtime && cache.generation === generation) {
    cache.at = now;
    return cache.value;
  }
  const apps = [];
  const entries = [];
  for (const summary of await AppPackages.listPackages(home).catch(() => [])) {
    if (summary.broken || summary.disabled || summary.kind !== "app") continue;
    const current = await currentManifest(home, summary.id).catch(() => null);
    if (!current || current.manifest.id !== summary.id) continue;
    const { app, entries: own } = catalogueFor({ ...current.manifest, trust: current.state.trust || current.manifest.trust }, { granted: granted(summary.id) || [] });
    apps.push(app);
    entries.push(...own);
  }
  // the apps changed on disk without an invalidate (s08 on a test VM, 2026-12-11: a creation deployed as an app never
  // called it, so the catalogue, which rebuilds on a new generation, kept "No catalogue entry" for its commands)
  if (cache && cache.home === home && cache.generation === generation && JSON.stringify(cache.value.entries.map((e) => e.id)) !== JSON.stringify(entries.map((e) => e.id))) generation += 1;
  const value = { generation, apps, entries };
  cache = { home, at: now, mtime, generation, value };
  return value;
}
