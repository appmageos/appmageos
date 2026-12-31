import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { OmniSearchProvider } from "../OmniSearchProvider.js";

/** A file that starts, installs or changes something when it is opened, by its name; a document or a picture doesn't. */
export const startsSomething = (file) => /\.(?:appmage|appimage|desktop|exe|msi|bat|cmd|com|ps1|vbs|lnk|sh|bash|run|bin|py|pl|jar|apk|xapk|apkm|deb|rpm|flatpak|flatpakref|flatpakrepo|iso|img|service|url|webloc)$/iu.test(file);

/**
 * FilesystemSearchProvider: Fast, non-blocking asynchronous path and recent files search.
 */
export class FilesystemSearchProvider extends OmniSearchProvider {
  static id = "files";
  static holds = { none: "names of files, as the file commands list them; private folders are not searched" };
  static label = "Files & Folders";
  static icon = "bi bi-folder2-open";
  static priority = 40;
  static opensOnly = true;
  static defaultEnabled = true;
  // Files by name come from FileIndexSearchProvider; this one completes typed paths
  // only, so it stays out of "find" (no file listed twice).
  static ownThings = false;

  async search(query, context = {}, signal = null) {
    const q = query.trim();
    if (!q || (!q.startsWith("/") && !q.startsWith("~") && !q.startsWith("./") && !q.startsWith("../"))) {
      return [];
    }

    if (signal?.aborted) return [];

    let identity = null;
    try {
      identity = this.appServer?.getService ? await this.appServer.getService("OSIdentityService") : null;
    } catch {}
    const home = identity?.getCurrentUser ? (identity.getCurrentUser()?.home || os.homedir()) : (process.env.HOME || os.homedir());

    let resolvedDir = "";
    let searchPart = "";

    if (q.startsWith("~")) {
      const subPath = q.slice(1);
      const lastSlash = subPath.lastIndexOf("/");
      if (lastSlash === -1) {
        resolvedDir = home;
        searchPart = subPath;
      } else {
        resolvedDir = path.join(home, subPath.slice(0, lastSlash));
        searchPart = subPath.slice(lastSlash + 1);
      }
    } else {
      const lastSlash = q.lastIndexOf("/");
      if (lastSlash === -1) {
        resolvedDir = process.cwd();
        searchPart = q;
      } else {
        resolvedDir = q.slice(0, lastSlash) || "/";
        searchPart = q.slice(lastSlash + 1);
      }
    }

    const results = [];
    const seenPaths = new Set();

    // Check if the query itself is an exact valid path
    let exactTarget = q.startsWith("~") ? path.join(home, q.slice(1)) : q;
    try {
      const exactStat = await fs.stat(exactTarget).catch(() => null);
      if (exactStat) {
        const isDir = exactStat.isDirectory();
        let displayPath = exactTarget;
        if (displayPath.startsWith(home)) {
          displayPath = "~" + displayPath.slice(home.length);
        }
        seenPaths.add(exactTarget);
        results.push(
          this.createResult({
            id: `path:${exactTarget}`,
            title: displayPath,
            subtitle: isDir ? `Open folder in Files (${displayPath})` : `Open file (${displayPath})`,
            icon: isDir ? "bi bi-folder-fill" : "bi bi-file-earmark-text-fill",
            category: "Files & Folders",
            badge: isDir ? "FOLDER" : "FILE",
            score: 950,
            actions: [
              { id: "default", label: isDir ? "Open Folder in Files" : "Open File", icon: "bi bi-box-arrow-up-right" },
              ...(isDir ? [{ id: "terminal", label: "Open in Terminal", icon: "bi bi-terminal-fill" }] : [])
            ],
            ref: { kind: isDir ? "folder" : "file", app: "org.appmage.Files", id: exactTarget },
            opens: isDir || !startsSomething(exactTarget),
            payload: {
              filePath: exactTarget,
              isDir
            }
          })
        );
      }
    } catch {}

    try {
      const stat = await fs.stat(resolvedDir).catch(() => null);
      if (!stat || !stat.isDirectory()) return results;

      const entries = await fs.readdir(resolvedDir, { withFileTypes: true }).catch(() => []); // partial: a folder the person may not read, while its path is typed
      const lowerSearch = searchPart.toLowerCase();

      for (const entry of entries) {
        if (signal?.aborted) return results;

        const name = entry.name;
        if (searchPart && !name.toLowerCase().startsWith(lowerSearch)) continue;

        const isDir = entry.isDirectory();
        const fullPath = path.join(resolvedDir, name);
        if (seenPaths.has(fullPath)) continue;
        seenPaths.add(fullPath);

        let displayPath = fullPath;
        if (displayPath.startsWith(home)) {
          displayPath = "~" + displayPath.slice(home.length);
        }

        const icon = isDir ? "bi bi-folder-fill" : "bi bi-file-earmark-text-fill";
        const actions = [
          { id: "default", label: isDir ? "Open Folder in Files" : "Open File", icon: "bi bi-box-arrow-up-right" }
        ];

        if (isDir) {
          actions.push({ id: "terminal", label: "Open in Terminal", icon: "bi bi-terminal-fill" });
        }

        results.push(
          this.createResult({
            id: `path:${fullPath}`,
            title: name,
            subtitle: displayPath,
            icon,
            category: "Files & Folders",
            badge: isDir ? "FOLDER" : "FILE",
            score: isDir ? 450 : 400,
            actions,
            ref: { kind: isDir ? "folder" : "file", app: "org.appmage.Files", id: fullPath },
            opens: isDir || !startsSomething(fullPath),
            payload: {
              filePath: fullPath,
              isDir
            }
          })
        );

        if (results.length >= 15) break;
      }
    } catch {
      return results;
    }

    return results;
  }

  async execute(item, actionId = "default") {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    const payload = item.payload || {};
    const filePath = payload.filePath || item.rawId.replace(/^path:/, "");

    if (actionId === "terminal" || (payload.isDir && actionId === "terminal")) {
      return registry.launchApp("org.appmage.Terminal", {
        tab: JSON.stringify({ cwd: filePath })
      });
    }

    if (payload.isDir) {
      return registry.launchApp("org.appmage.Files", { filePath });
    }

    return registry.openFile(filePath);
  }
}
