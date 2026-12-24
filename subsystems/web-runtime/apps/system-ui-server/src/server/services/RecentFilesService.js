import os from "node:os";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { BaseService, writeAtomic, withFileLock } from "../../../../user-session-server/src/runtime-kit/index.js";
import { OUTSIDE_HOME_ROOTS } from "../ai/sandbox/AgentSandbox.js";
import { hiddenPlacesNow } from "../ai/permissions/ProtectedPlaces.js";

/** Settings > File search: the "Recent files" switch lives in the file index's group. */
export const RECENT_FILES_SETTING = { group: "file-index", key: "recentFiles" };

/** Key, certificate, password-store and secret files: never listed, whatever folder they are in. */
const CREDENTIAL_NAME = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?(?:\.pub)?|\.?env(?:\..+)?|credentials?(?:\..+)?|secrets?(?:\..+)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|kdb|gpg|asc|ovpn|ppk|age))$/iu;
const MAX_ENTRIES = 500;
const XBEL_HEAD = `<?xml version="1.0" encoding="UTF-8"?>
<xbel version="1.0"
      xmlns:bookmark="http://www.freedesktop.org/standards/desktop-bookmarks"
      xmlns:mime="http://www.freedesktop.org/standards/shared-mime-info"
>
</xbel>
`;

const unescapeXml = (s) => String(s).replace(/&(lt|gt|quot|apos|amp);/gu, (_, e) => ({ lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" })[e]);
const escapeXml = (s) => String(s).replace(/[<>&"']/gu, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "\"": "&quot;", "'": "&apos;" })[c]);
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`, "u")); return m ? unescapeXml(m[1]) : null; };
const BOOKMARK = /<bookmark\s[^>]*?(?:\/>|>[\s\S]*?<\/bookmark>)\s*/gu;

/**
 * The one list of recently opened files, for the Start menu's Recommended section (and
 * anything else that asks). It is the freedesktop recently-used file
 * (~/.local/share/recently-used.xbel), the one GTK, GNOME and Wine apps already write, so files
 * opened there count too. Files the OS opens (DesktopAppRegistryService.launchApp with a file)
 * are added here. Settings > File search > Recent files turns it off: nothing is added or shown.
 * Hidden files, credential files and the private/excluded folders the file index leaves out are
 * never listed, and neither is anything gone or outside the home folder and removable drives.
 */
export default class RecentFilesService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.filePath = config.filePath || null;
  }

  async home() {
    const index = await this.appServer?.getService?.("FileIndexService").catch?.(() => null);
    if (index?.home) return index.home();
    return process.env.HOME || os.homedir();
  }

  /**
   * The person's own list, where their GTK apps read and write it. Not this process's
   * XDG_DATA_HOME: the session server runs with an OS-private data folder, while apps in the
   * graphical session use ~/.local/share.
   */
  async xbelPath() {
    if (this.filePath) return this.filePath;
    return path.join(await this.home(), ".local", "share", "recently-used.xbel");
  }

  async enabled() {
    try {
      const config = await this.appServer?.getService?.("OSConfigurationService");
      const group = (await config?.getSettings?.(RECENT_FILES_SETTING.group)) || {};
      return group[RECENT_FILES_SETTING.key] !== false;
    } catch { return true; }
  }

  /** Folders never shown: the file index's excluded folders and the private set. */
  async excluded(home) {
    const index = await this.appServer?.getService?.("FileIndexService").catch?.(() => null);
    const settings = await index?.settings?.().catch?.(() => null);
    const resolve = (p) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : p);
    return [
      ...await hiddenPlacesNow(home),
      ...(settings?.excludedFolders || []).filter((p) => typeof p === "string").map(resolve).filter((p) => path.isAbsolute(p)),
    ].map((p) => path.resolve(p));
  }

  /** Whether a path may ever be listed (before it is checked on disk). */
  static listable(filePath, { home, excluded = [] }) {
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) return false;
    const p = path.resolve(filePath);
    const inside = (root) => p === root || p.startsWith(`${root.replace(/\/+$/u, "")}/`);
    const base = [home, ...OUTSIDE_HOME_ROOTS].find((root) => inside(root));
    if (!base || p === base) return false;
    const parts = p.slice(base.length).split("/").filter(Boolean);
    if (parts.some((part) => part.startsWith("."))) return false;
    if (CREDENTIAL_NAME.test(parts[parts.length - 1] || "")) return false;
    return !excluded.some((root) => inside(root));
  }

  async readXbel() {
    try { return await readFile(await this.xbelPath(), "utf8"); }
    catch (err) { if (err?.code !== "ENOENT") this.log.warn("Recent files list unreadable", { error: err?.message }); return null; }
  }

  /** Every file:// entry: path, the time it was last used, the app that used it. */
  static parse(text) {
    const out = [];
    for (const [block] of String(text || "").matchAll(BOOKMARK)) {
      const open = block.match(/<bookmark\s[^>]*>/u)?.[0] || block;
      const href = attr(open, "href");
      if (!href?.startsWith("file://")) continue;
      let filePath;
      try { filePath = fileURLToPath(href); } catch { continue; }
      const times = ["modified", "visited", "added"].map((k) => Date.parse(attr(open, k) || "")).filter(Number.isFinite);
      const app = block.match(/<bookmark:application\s[^>]*name="([^"]*)"/u)?.[1];
      out.push({ path: filePath, href, usedAt: times.length ? Math.max(...times) : 0, app: app ? unescapeXml(app) : null });
    }
    return out;
  }

  /** The recently opened files, newest first; [] when Recent files is off. */
  async list({ limit = 12 } = {}) {
    if (!(await this.enabled())) return { enabled: false, files: [] };
    const text = await this.readXbel();
    const home = path.resolve(await this.home());
    const excluded = await this.excluded(home);
    const seen = new Set();
    const candidates = RecentFilesService.parse(text)
      .filter((e) => RecentFilesService.listable(e.path, { home, excluded }))
      .sort((a, b) => b.usedAt - a.usedAt)
      .filter((e) => !seen.has(e.path) && seen.add(e.path));
    const files = [];
    for (const entry of candidates) {
      if (files.length >= limit) break;
      const info = await stat(entry.path).catch(() => null);
      if (!info?.isFile()) continue;
      const shown = entry.path.startsWith(`${home}/`) ? `~${entry.path.slice(home.length)}` : entry.path;
      files.push({ path: entry.path, name: path.basename(entry.path), folder: path.dirname(shown), usedAt: new Date(entry.usedAt).toISOString(), app: entry.app, size: info.size });
    }
    return { enabled: true, files };
  }

  /** Rewrites the list under a lock; change(text) returns the new text or null for no change. */
  async update(change) {
    const file = await this.xbelPath();
    return withFileLock(file, async () => {
      let text = null;
      try { text = await readFile(file, "utf8"); } catch (err) { if (err?.code !== "ENOENT") throw err; }
      const next = change(text);
      if (next == null || next === text) return false;
      await writeAtomic(file, next, { mode: 0o600 });
      return true;
    });
  }

  /** A file was opened (by the OS on someone's behalf): newest in the list. Off: nothing kept. */
  async record(filePath, { app = "AppMageOS", mimeType = "application/octet-stream" } = {}) {
    if (!(await this.enabled())) return false;
    const home = path.resolve(await this.home());
    const resolved = path.resolve(String(filePath || ""));
    if (!RecentFilesService.listable(resolved, { home, excluded: await this.excluded(home) })) return false;
    const info = await stat(resolved).catch(() => null);
    if (!info?.isFile()) return false;
    const href = pathToFileURL(resolved).href;
    const now = new Date().toISOString();
    return this.update((text) => {
      const base = text && /<\/xbel>/u.test(text) ? text : XBEL_HEAD;
      let found = false;
      const bumped = base.replace(BOOKMARK, (block) => {
        const open = block.match(/<bookmark\s[^>]*>/u)?.[0];
        if (!open || attr(open, "href") !== href) return block;
        found = true;
        const tag = open.replace(/\smodified="[^"]*"/u, ` modified="${now}"`).replace(/\svisited="[^"]*"/u, ` visited="${now}"`);
        return block.replace(open, tag);
      });
      if (found) return bumped;
      const entry = `  <bookmark href="${escapeXml(href)}" added="${now}" modified="${now}" visited="${now}">
    <info>
      <metadata owner="http://freedesktop.org">
        <mime:mime-type type="${escapeXml(mimeType)}"/>
        <bookmark:applications>
          <bookmark:application name="${escapeXml(app)}" exec="&apos;xdg-open %u&apos;" modified="${now}" count="1"/>
        </bookmark:applications>
      </metadata>
    </info>
  </bookmark>
`;
      const trimmed = RecentFilesService.trim(bumped);
      return trimmed.replace(/<\/xbel>\s*$/u, `${entry}</xbel>\n`);
    });
  }

  /** Keeps the list bounded: the oldest entries go first. */
  static trim(text) {
    const blocks = [...text.matchAll(BOOKMARK)].map(([b]) => b);
    if (blocks.length < MAX_ENTRIES) return text;
    const time = (b) => Math.max(0, ...["modified", "visited", "added"].map((k) => Date.parse(attr(b.match(/<bookmark\s[^>]*>/u)?.[0] || "", k) || "")).filter(Number.isFinite));
    const drop = new Set(blocks.slice().sort((a, b) => time(a) - time(b)).slice(0, blocks.length - MAX_ENTRIES + 1));
    return text.replace(BOOKMARK, (b) => (drop.has(b) ? "" : b));
  }

  /** "Remove from list": that file's entry goes; the file itself is untouched. */
  async remove(filePath) {
    const href = pathToFileURL(path.resolve(String(filePath || ""))).href;
    const removed = await this.update((text) => text?.replace(BOOKMARK, (block) => (attr(block.match(/<bookmark\s[^>]*>/u)?.[0] || "", "href") === href ? "" : block)) ?? null);
    return { ok: true, removed };
  }

  /** "Clear history": every file entry goes (as GNOME's Clear History does); files are untouched. */
  async clear() {
    const cleared = await this.update((text) => text?.replace(BOOKMARK, (block) => (attr(block.match(/<bookmark\s[^>]*>/u)?.[0] || "", "href")?.startsWith("file://") ? "" : block)) ?? null);
    return { ok: true, cleared };
  }
}
