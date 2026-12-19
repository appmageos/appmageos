import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { access, readdir, stat, mkdir, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { FlatpakSource } from "./app-center/FlatpakSource.js";
import { dataHomeOf } from "../creations/AppPackages.js";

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
    fileServer.registerHandler("/assets/icons", async (req, res, next) => {
      const iconName = req.query?.name;
      if (!iconName) return next();
      await this.sendIcon(iconName, res);
    });

    fileServer.registerHandler("/assets/icons/:name", async (req, res) => {
      await this.sendIcon(req.params.name, res);
    });
  }

  async sendIcon(iconName, res) {
    const iconPath = await this.resolveIcon(iconName);

    if (iconPath && (await fileExistsSafe(iconPath))) {
      // Revalidate every time (sendFile's ETag/Last-Modified make that a
      // cheap 304). A long max-age with stale-while-revalidate let WebKit's
      // disk cache keep serving old icons across logins after an update.
      res.set("Cache-Control", "public, no-cache");
      return res.sendFile(iconPath);
    }

    const fallback = await this.resolveIcon("system-run");
    if (fallback && (await fileExistsSafe(fallback))) {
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
        const ext = path.extname(parsedUrl.pathname) || ".png";
        const cachePath = path.join(this.webIconCacheDir, `${hash}${ext}`);

        if (await fileExistsSafe(cachePath)) {
          this.iconCache.set(name, cachePath);
          return cachePath;
        }

        this.log.debug(`Downloading remote icon: ${name}`);
        const response = await fetch(name, { signal: AbortSignal.timeout(5000) });
        if (response.ok) {
          const buffer = Buffer.from(await response.arrayBuffer());
          const temporaryPath = `${cachePath}.${process.pid}.tmp`;
          await writeFile(temporaryPath, buffer);
          await rename(temporaryPath, cachePath);
          this.iconCache.set(name, cachePath);
          return cachePath;
        }
      } catch (err) {
        this.log.warn(`Failed to resolve/download remote icon ${name}: ${err.message}`);
      }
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
