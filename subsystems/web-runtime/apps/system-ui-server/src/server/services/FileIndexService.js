import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { BaseService, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/index.js";
import { FileIndexClient, fileIndexPaths } from "../search/FileIndexClient.js";
import { ALWAYS_HIDDEN } from "../ai/sandbox/AgentSandbox.js";

export const FILE_INDEX_SETTINGS = "file-index";
const DEFAULTS = { enabled: true, showHidden: false, recentFiles: true, includedFolders: [], excludedFolders: [] };
const UNIT = "appmage-file-index.service";

/**
 * The session side of the per-user file name index (appmage-file-index, a systemd
 * user service). Turns Settings > File search and the places other search providers already show
 * (their ownedPaths()) into the helper's configuration, writes it atomically, and asks the helper
 * to reload it. Searches go to the helper over its socket; when it is off, disabled or not
 * running, search() answers null and callers fall back to what they did before.
 */
export default class FileIndexService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.paths = config.paths || fileIndexPaths();
    this.client = config.client || new FileIndexClient(appServer, { socketPath: this.paths.socket });
    this.lastWritten = null;
    this._configuring = null;
    this._again = false;
  }

  async initialize() {
    // Not awaited: the providers' owned places can need other services, which load lazily.
    this.ready = this.configure().catch((err) => this.log.warn("File index configuration failed", { error: err?.message }));
  }

  async home() {
    try {
      const identity = await this.appServer?.getService?.("OSIdentityService");
      const user = identity?.getCurrentUser?.();
      if (user?.home) return user.home;
    } catch {}
    return process.env.HOME || os.homedir();
  }

  async settings() {
    let stored = {};
    try {
      const config = await this.appServer?.getService?.("OSConfigurationService");
      stored = (await config?.getSettings?.(FILE_INDEX_SETTINGS)) || {};
    } catch {}
    return {
      enabled: stored.enabled !== false,
      showHidden: stored.showHidden === true,
      // Recent files (Start > Recommended) is kept with the other file search choices.
      recentFiles: stored.recentFiles !== false,
      includedFolders: Array.isArray(stored.includedFolders) ? stored.includedFolders.filter((p) => typeof p === "string") : [],
      excludedFolders: Array.isArray(stored.excludedFolders) ? stored.excludedFolders.filter((p) => typeof p === "string") : [],
    };
  }

  async saveSettings(next) {
    const config = await this.appServer.getService("OSConfigurationService");
    await config.saveSettings(FILE_INDEX_SETTINGS, { ...DEFAULTS, ...next });
    await this.configure();
    return this.settings();
  }

  /** Places other search providers already show (absolute paths and "*.suffix" names). */
  async ownedPaths() {
    let registry = null;
    try { registry = (await this.appServer?.getService?.("OmniSearchService"))?.registry; } catch {}
    const owned = [];
    for (const provider of registry?.providers?.values?.() || []) {
      if (typeof provider.ownedPaths !== "function") continue;
      try { owned.push(...((await provider.ownedPaths()) || []).filter((p) => typeof p === "string" && p)); }
      catch (err) { this.log.warn("A search provider could not name its places", { provider: provider.id, error: err?.message }); }
    }
    return owned;
  }

  /** The helper's configuration from the settings, the providers' places and the private list. */
  async buildConfig(settings = null) {
    const s = settings || await this.settings();
    const home = await this.home();
    const resolve = (p) => normalizeFolder(p, home);
    const owned = await this.ownedPaths();
    const roots = s.includedFolders.map(resolve).filter(Boolean);
    return {
      enabled: s.enabled,
      roots: roots.length ? [...new Set(roots)] : [home],
      // Never: the credential set the Assistant can never see either (AgentSandbox.ALWAYS_HIDDEN),
      // whatever "show hidden files" says.
      excludePaths: [...new Set([
        ...s.excludedFolders.map(resolve).filter(Boolean),
        ...ALWAYS_HIDDEN.map((rel) => path.join(home, rel)),
        ...owned.filter((p) => path.isAbsolute(p)).map((p) => path.resolve(p)),
      ])],
      excludeSuffixes: [...new Set(owned.filter((p) => p.startsWith("*.")).map((p) => p.slice(1).toLowerCase()))],
      showHidden: s.showHidden,
    };
  }

  /** Writes the configuration when it changed and tells the helper; one run at a time. */
  async configure() {
    if (this._configuring) {
      this._again = true;
      return this._configuring;
    }
    this._configuring = (async () => {
      do {
        this._again = false;
        const config = await this.buildConfig();
        const text = JSON.stringify(config);
        if (text !== this.lastWritten) {
          await writeJsonAtomic(this.paths.config, config, { mode: 0o600 });
          this.lastWritten = text;
          this.log.info("File index configuration written", { enabled: config.enabled, roots: config.roots.length, excluded: config.excludePaths.length });
        }
        const reply = await this.client.reloadConfig();
        if (!reply && config.enabled) this.startHelper();
      } while (this._again);
    })().finally(() => { this._configuring = null; });
    return this._configuring;
  }

  /** The helper is a user unit; start it if it is not answering (it reads the config at start). */
  startHelper() {
    if (process.env.APPMAGE_TEST_ENV || this._startAttempted) return;
    this._startAttempted = true;
    execFile("systemctl", ["--user", "start", "--no-block", UNIT], { timeout: 5000 }, (err) => {
      if (err) this.log.warn("Could not start the file index", { unit: UNIT, error: err.message });
    });
  }

  /** The helper's reply, or null when unavailable, disabled or not yet configured. */
  async search({ q, limit = 20, under = null, kind = null } = {}) {
    const reply = await this.client.search({ q, limit, under, kind });
    if (!reply?.ok || reply.enabled === false) return null;
    return reply;
  }

  async status() {
    const [settings, helper] = await Promise.all([this.settings(), this.client.status()]);
    return {
      ...settings,
      running: Boolean(helper?.ok),
      configured: helper?.configured ?? false,
      building: helper?.building ?? false,
      entries: helper?.entries ?? 0,
      folders: helper?.dirs ?? 0,
      watches: helper?.watches ?? 0,
      buildMs: helper?.buildMs ?? null,
      lastUpdate: helper?.lastUpdate || null,
      degraded: helper?.degraded ?? false,
      degradedReason: helper?.degradedReason || null,
      memoryKb: helper?.rssKb ?? null,
      roots: helper?.roots || [],
      missingRoots: helper?.missingRoots || [],
    };
  }

  async rebuild() {
    await this.configure();
    const reply = await this.client.rebuild();
    return { ok: Boolean(reply?.ok), building: Boolean(reply?.building), running: Boolean(reply) };
  }

  async setEnabled(enabled) {
    const current = await this.settings();
    return this.saveSettings({ ...current, enabled: Boolean(enabled) });
  }

  /** Adds a folder to the included or excluded list (an existing folder, given absolutely or with ~). */
  async addFolder(list, folder) {
    const key = listKey(list);
    const home = await this.home();
    const resolved = normalizeFolder(folder, home);
    if (!resolved) throw Object.assign(new Error("Give a folder as an absolute path or starting with ~/"), { code: "INVALID_PATH" });
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw Object.assign(new Error(`${resolved} is not a folder`), { code: "NOT_A_FOLDER" });
    const current = await this.settings();
    if (!current[key].includes(resolved)) current[key] = [...current[key], resolved];
    return this.saveSettings(current);
  }

  async removeFolder(list, folder) {
    const key = listKey(list);
    const home = await this.home();
    const resolved = normalizeFolder(folder, home) || folder;
    const current = await this.settings();
    current[key] = current[key].filter((p) => p !== resolved && p !== folder);
    return this.saveSettings(current);
  }
}

function listKey(list) {
  if (list === "included") return "includedFolders";
  if (list === "excluded") return "excludedFolders";
  throw Object.assign(new Error('list must be "included" or "excluded"'), { code: "INVALID_ARGS" });
}

/** "~/Work/" -> "/home/u/Work"; null for anything that is not an absolute folder path. */
export function normalizeFolder(folder, home) {
  let p = String(folder || "").trim();
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = path.join(home, p.slice(2));
  if (!path.isAbsolute(p)) return null;
  p = path.resolve(p);
  return p === "/" ? null : p;
}
