// The signed-in account's caches, per app, for Settings storage (since
// 2026-12-17): the OS never trims a cache; clearing one is the person's choice, and an app's cache
// is never cleared while that app runs (persistent-storage-backup-sync-security-foundation.md,
// "Cache tier"). The cache tier is XDG_CACHE_HOME, which the user-dirs resolver sets to
// /var/cache/appmage/users/<uid> (or /run/user/<uid>/cache for a remote session). It belongs to
// this account, so listing and clearing it need no privilege; other accounts' caches go through
// Root1 (CacheAccounts / CacheClear).
import path from "node:path";
import { lstat, readdir, rm } from "node:fs/promises";

// Folders of the tier that belong to one app. `appmage/<name>` entries are listed one by one.
export const KNOWN = {
  "appmage/browser": { label: "Browser", appId: "org.appmage.Browser", service: "appmage-browser.service" },
  "appmage/studio": { label: "Studio", appId: "org.appmage.Studio" },
  "appmage/thumbnails": { label: "Media thumbnails", appId: "org.appmage.Media" },
  "appmage/file-previews": { label: "Picture previews" },
  "appmage/wallpaper-traits.json": { label: "Wallpaper descriptions" },
  "appmage/app-center": { label: "App Center", appId: "org.appmage.AppCenter" },
  "appmage/icons": { label: "App icons" },
  "appmage/tts-cache": { label: "Assistant speech" },
  // The desktop's own WebKit cache: in use for as long as the desktop runs.
  shell: { label: "Desktop", inUse: true },
  "mesa_shader_cache": { label: "Graphics shaders" },
  "fontconfig": { label: "Fonts" },
  "gstreamer-1.0": { label: "Media plug-ins" },
  bun: { label: "App runtime" },
};

/** The account's cache root, or null when XDG_CACHE_HOME is not a cache tier we manage. */
export function cacheRoot(env = process.env, uid = process.getuid?.()) {
  const root = env.XDG_CACHE_HOME ? path.resolve(env.XDG_CACHE_HOME) : "";
  const allowed = [`/var/cache/appmage/users/${uid}`, `/run/user/${uid}/cache`];
  return allowed.includes(root) ? root : null;
}

export async function sizeOf(target) {
  let st;
  try { st = await lstat(target); } catch { return 0; }
  if (!st.isDirectory()) return st.isFile() ? st.blocks * 512 : 0;
  let total = 0;
  const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    total += await sizeOf(path.join(target, entry.name));
  }
  return total;
}

export default class CacheTier {
  /**
   * @param {object} options
   * @param {string|null} [options.root] the cache tier (default: cacheRoot())
   * @param {() => Promise<string[]>} [options.runningAppIds] app ids with an open window
   * @param {(unit: string) => Promise<void>} [options.stopUserService] stops a resident app service
   */
  constructor({ root = cacheRoot(), runningAppIds = async () => [], stopUserService = async () => {} } = {}) {
    this.root = root;
    this.runningAppIds = runningAppIds;
    this.stopUserService = stopUserService;
  }

  async keys() {
    if (!this.root) return [];
    const top = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const keys = [];
    for (const entry of top) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === "appmage" && entry.isDirectory()) {
        const inner = await readdir(path.join(this.root, "appmage"), { withFileTypes: true }).catch(() => []);
        for (const child of inner) if (!child.isSymbolicLink()) keys.push(`appmage/${child.name}`);
      } else {
        keys.push(entry.name);
      }
    }
    return keys.sort();
  }

  /** Every cache of this account: [{key, label, appId, sizeBytes, clearable, reason}], largest first. */
  async list() {
    const running = new Set(await this.runningAppIds().catch(() => []));
    const items = [];
    for (const key of await this.keys()) {
      const known = KNOWN[key] || {};
      const sizeBytes = await sizeOf(path.join(this.root, key));
      let reason = null;
      if (known.inUse) reason = "in-use";
      else if (known.appId && running.has(known.appId)) reason = "app-running";
      items.push({ key, label: known.label || key.replace(/^appmage\//, ""), appId: known.appId || null,
        sizeBytes, clearable: !reason, reason });
    }
    return { root: this.root, totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
      items: items.sort((a, b) => b.sizeBytes - a.sizeBytes) };
  }

  /** Clears one cache by key. Refuses an unknown key, the desktop's own cache and a running app's. */
  async clear(key) {
    if (!this.root) throw Object.assign(new Error("This session has no cache folder to clear."), { code: "NO_CACHE_TIER" });
    if (!(await this.keys()).includes(key)) throw Object.assign(new Error("Unknown cache."), { code: "UNKNOWN_CACHE" });
    const known = KNOWN[key] || {};
    if (known.inUse) throw Object.assign(new Error("This cache is in use by the desktop."), { code: "IN_USE" });
    if (known.appId && (await this.runningAppIds().catch(() => [])).includes(known.appId)) {
      throw Object.assign(new Error("Close the app before clearing its cache."), { code: "APP_RUNNING", appId: known.appId });
    }
    // A resident app process (the Browser keeps its network session warm after its last window
    // closes) still holds the cache open: stop it first, no window is lost.
    if (known.service) await this.stopUserService(known.service);
    const target = path.join(this.root, key);
    const freedBytes = await sizeOf(target);
    const st = await lstat(target);
    if (st.isDirectory()) {
      for (const child of await readdir(target)) await rm(path.join(target, child), { recursive: true, force: true });
    } else {
      await rm(target, { force: true });
    }
    return { key, freedBytes };
  }

  /** Clears every cache that can be cleared now; reports what it skipped and why. */
  async clearAll() {
    const { items } = await this.list();
    let freedBytes = 0;
    const skipped = [];
    for (const item of items) {
      if (!item.clearable) { skipped.push({ key: item.key, reason: item.reason }); continue; }
      try { freedBytes += (await this.clear(item.key)).freedBytes; }
      catch (error) { skipped.push({ key: item.key, reason: error.code || "failed" }); }
    }
    return { freedBytes, skipped };
  }
}

