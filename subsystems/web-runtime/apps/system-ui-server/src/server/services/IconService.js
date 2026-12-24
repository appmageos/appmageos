import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { access, readdir, realpath, stat, mkdir, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { FlatpakSource } from "./app-center/FlatpakSource.js";
import { appsRoot, dataHomeOf } from "../creations/AppPackages.js";
import { fetchRemoteImage } from "../helpers/remote-image.js";
import { headOf, iconTypeOf } from "../../../../user-session-server/src/shared/inert-files.js";

const ICON_EXTENSIONS = [".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico"];

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export default class IconService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.iconCache = new Map();
    this.pendingIcons = new Map();
    this.missingIcons = new Map();
    this.fetchImage = config.fetchImage || fetchRemoteImage;
    const cacheHome = process.env.XDG_CACHE_HOME || path.join(process.env.HOME || "/root", ".cache");
    this.webIconCacheDir = path.join(cacheHome, "appmage/icons");
    mkdir(this.webIconCacheDir, { recursive: true }).catch(() => {});
    this.iconThemes = ["hicolor", "Adwaita"];
    this.iconPaths = [
      "/usr/share/icons",
      "/usr/local/share/icons",
      "/usr/share/pixmaps",
      "/usr/local/share/pixmaps",
      ...IconService.sessionIconPaths(),
      "/var/lib/flatpak/exports/share/icons"
    ];
  }

  // The session owns the lookup. Never enumerate other accounts' installations.
  static sessionIconPaths(env = process.env) {
    const home = env.HOME || os.homedir();
    const data = dataHomeOf(home, env);
    const flatpak = FlatpakSource.exportRoot({ ...env, HOME: home });
    return [...new Set([
      path.join(data, "icons"),
      path.join(home, ".local/share/icons"),
      path.join(flatpak, "icons")
    ])];
  }

  async initialize() {
    this.registerHandler();
  }

  clearCache() {
    this.iconCache.clear();
    this.pendingIcons.clear();
    this.missingIcons.clear();
  }

  registerHandler() {
    const fileServer = this.appServer.getFileServer();
    fileServer.registerHandler("/assets/icons", { access: "session", bytes: "remote" }, async (req, res, next) => {
      const iconName = req.query?.name;
      if (!iconName) return next();
      await this.sendIcon(iconName, res);
    });

    fileServer.registerHandler("/assets/icons/:name", { access: "session", bytes: "remote" }, async (req, res) => {
      await this.sendIcon(req.params.name, res);
    });
  }

  /**
   * What a page may ask for: an icon's name, a public website's picture, or an icon file in one of
   * the icon folders, an installed app's package or a registered app's own entry. Not any other path.
   */
  async mayRequest(name) {
    if (typeof name !== "string" || !name.trim() || name.length > 2048 || name.includes("\0")) return false;
    const icon = name.trim();
    if (/^https?:\/\//iu.test(icon)) return true;
    if (!path.isAbsolute(icon)) return !icon.split(/[\\/]/u).includes("..");
    const file = await realpath(icon).catch(() => null);
    if (!file) return false;
    const home = process.env.HOME || os.homedir();
    // Flatpak's icon folders hold links into the apps' own folders beside them.
    const flatpaks = this.iconPaths.filter((root) => root.endsWith("/exports/share/icons")).map((root) => path.join(root, "../../../app"));
    const roots = await Promise.all([...this.iconPaths, ...flatpaks, this.webIconCacheDir, appsRoot(dataHomeOf(home, process.env))].map((root) => realpath(root).catch(() => null)));
    if (roots.some((root) => root && file.startsWith(root + path.sep))) return true;
    const registry = await Promise.resolve(this.appServer?.getService?.("DesktopAppRegistryService")).catch(() => null);
    const apps = await Promise.resolve(registry?.getApps?.()).catch(() => null);
    return Boolean(apps?.some((app) => app.icon === icon));
  }

  /** An existing icon file's picture type, from its bytes; null for anything that is not a picture. */
  async iconType(file) {
    return file ? iconTypeOf(await headOf(file)) : null;
  }

  async sendIcon(iconName, res) {
    const iconPath = await this.mayRequest(iconName) ? await this.resolveIcon(iconName) : null;
    const type = await this.iconType(iconPath);

    if (type) {
      // Revalidate every time (sendFile's ETag/Last-Modified make that a
      // cheap 304). A long max-age with stale-while-revalidate let WebKit's
      // disk cache keep serving old icons across logins after an update.
      res.set("Cache-Control", "public, no-cache");
      res.set("Content-Type", type);
      return res.sendFile(iconPath);
    }

    const fallback = await this.resolveIcon("system-run");
    const fallbackType = await this.iconType(fallback);
    if (fallbackType) {
      res.set("Content-Type", fallbackType);
      res.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return res.sendFile(fallback);
    }
    return res.status(404).send("Icon not found");
  }

  async resolveIcon(name) {
    if (typeof name !== "string" || !name.trim()) return null;
    name = name.trim();
    if (this.iconCache.has(name)) return this.iconCache.get(name);
    const retryAfter = this.missingIcons.get(name) || 0;
    if (retryAfter > Date.now()) return null;
    this.missingIcons.delete(name);

    if (this.pendingIcons.has(name)) return this.pendingIcons.get(name);
    const pending = this.resolveIconUncached(name).finally(() => this.pendingIcons.delete(name));
    this.pendingIcons.set(name, pending);
    return pending;
  }

  async resolveIconUncached(name) {
    if (name.startsWith("http://") || name.startsWith("https://")) {
      try {
        const crypto = await import("crypto");
        const hash = crypto.createHash("md5").update(name).digest("hex");
        const parsedUrl = new URL(name);
        // The name only helps GTK pick a loader; what is served is decided by the bytes.
        const named = path.extname(parsedUrl.pathname).toLowerCase();
        const ext = ICON_EXTENSIONS.includes(named) ? named : ".png";
        const cachePath = path.join(this.webIconCacheDir, `${hash}${ext}`);

        if (await this.iconType(cachePath)) {
          this.iconCache.set(name, cachePath);
          return cachePath;
        }

        this.log.debug(`Downloading remote icon: ${name}`);
        const { bytes } = await this.fetchImage(name);
        const temporaryPath = `${cachePath}.${process.pid}.tmp`;
        await writeFile(temporaryPath, bytes);
        await rename(temporaryPath, cachePath);
        this.iconCache.set(name, cachePath);
        return cachePath;
      } catch (err) {
        this.log.warn(`Failed to resolve/download remote icon ${name}: ${err.message}`);
      }
      this.missingIcons.set(name, Date.now() + 60_000);
      return null;
    }

    if (path.isAbsolute(name) && (await fileExistsSafe(name))) {
      this.iconCache.set(name, name);
      return name;
    }

    // Common extensions in order of preference
    const extensions = [".svg", ".png", ".jpg"];
    const candidates = new Set([name]);
    const ext = path.extname(name);
    if (ext) {
      candidates.add(path.basename(name, ext));
    }
    if (name === "home") candidates.add("appmage-home");
    if (name === "trash" || name === "user-trash") candidates.add("appmage-trash");
    if (name === "files" || name === "file-manager") candidates.add("appmage-files");
    if (name.startsWith("org.appmage.")) {
      candidates.add(`appmage-${name.slice("org.appmage.".length).toLowerCase()}`);
    }

    for (const theme of this.iconThemes) {
      for (const basePath of this.iconPaths) {
        const themePath = path.join(basePath, theme);
        if (!(await fileExistsSafe(themePath))) continue;

        const found = await this.findIconInDir(themePath, candidates, extensions);
        if (found) {
          this.iconCache.set(name, found);
          return found;
        }
      }
    }

    // Fallback: search in base paths directly
    for (const basePath of this.iconPaths) {
      if (!(await fileExistsSafe(basePath))) continue;
      const found = await this.findIconInDir(basePath, candidates, extensions);
      if (found) {
        this.iconCache.set(name, found);
        return found;
      }
    }

    this.missingIcons.set(name, Date.now() + 5_000);
    return null;
  }

  async findIconInDir(dir, names, extensions) {
    try {
      const files = await readdir(dir).catch(() => []);
      for (const file of files) {
        const fullPath = path.join(dir, file);
        const stats = await stat(fullPath).catch(() => null);
        if (!stats) continue;

        if (stats.isDirectory()) {
          const res = await this.findIconInDir(fullPath, names, extensions);
          if (res) return res;
        } else {
          for (const name of names) {
            if (file === name) return fullPath;
            for (const ext of extensions) {
              if (file === name + ext) return fullPath;
            }
          }
        }
      }
    } catch (e) {}
    return null;
  }
}
