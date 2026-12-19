import { execFile } from "node:child_process";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { access, readdir, stat, rm, unlink } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";
import os from "os";
import { readUserDirectories } from "../helpers/user-dirs.js";
import { userDataHome, userStore } from "../helpers/user-data-paths.js";
import { appsRoot, appDataRoot } from "../creations/AppPackages.js";
import CacheTier from "../helpers/CacheTier.js";

export default class DiskService extends BaseService {
  async root(args, timeout = 60_000) {
    return (await this.appServer.getService("Root1ClientService")).run(args, { timeout, domain: "Disk" });
  }

  /** This account's cache tier (helpers/CacheTier.js), with the open windows as "running". */
  cacheTier() {
    return this._cacheTier ||= new CacheTier({
      runningAppIds: async () => {
        const windows = await (await this.appServer.getService("DesktopWindowService")).listWindows();
        return [...new Set(windows.flatMap(w => [w.appId, w.nativeAppId]).filter(Boolean))];
      },
      stopUserService: unit => new Promise((resolve, reject) => execFile("systemctl", ["--user", "stop", unit],
        { timeout: 20_000 }, error => error ? reject(error) : resolve())),
    });
  }

  /** Cache sizes: this account per app, and every account's total (Root1, read-only). */
  async getCaches() {
    const own = await this.cacheTier().list();
    const accounts = await this.root(["cache-accounts"], 30_000).catch(error => {
      this.log.warn("Cache sizes of other accounts unavailable", { error: error.message });
      return null;
    });
    return { own, accounts: accounts?.accounts || null, uid: process.getuid?.() };
  }

  async clearCache({ key }) {
    return this.cacheTier().clear(key);
  }

  /** Another account's whole cache, through Root1, which refuses an account that is signed in. */
  async clearAccountCache({ uid }) {
    return this.root(["cache-clear", String(uid)], 120_000);
  }

  /** What deleted accounts left here (Root1's records), newest first. */
  async listKeptAccounts() {
    const { accounts = [], canErase } = await this.root(["removed-accounts"], 30_000);
    return { canErase: canErase === true, accounts: [...accounts].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) };
  }

  /** {data: "erased"} once it is really gone, {data: "erasing"} while a large one goes on. */
  async eraseKeptAccount({ target }) {
    return this.root(["removed-account-erase", target], 120_000);
  }

  async inventory(refresh = false) {
    return (await this.appServer.getService("PlatformCapabilityService"))[refresh ? "refreshDiskInventory" : "getDiskInventory"]();
  }

  async removable(payload) {
    return this.root(["disk-removable", payload.action, payload.deviceId, String(payload.inventoryGeneration)]);
  }

  async format(payload) {
    const inventory = await this.inventory(false);
    const devices = inventory?.devices || [];
    const target = devices.find(d => d.deviceId === payload.deviceId || d.kernelName === payload.deviceId || d.path === payload.deviceId);

    // Guardrail: reject formatting if the device or any child partition is active root /var /boot OR attached to btrfs pool
    const btrfsPools = inventory?.btrfs || [];
    const poolKernelNames = btrfsPools.flatMap(p => (p.kernelDevices || []).map(kd => kd.kernelName));
    const isPoolMember = poolKernelNames.includes(target?.kernelName) ||
      devices.some(d => d.parentKernelName === target?.kernelName && poolKernelNames.includes(d.kernelName));

    const isSystem = target?.mountpoints?.some(m => m === "/" || m === "/var" || m.startsWith("/boot")) ||
      devices.some(d => d.parentKernelName === target?.kernelName && d.mountpoints?.some(m => m === "/" || m === "/var" || m.startsWith("/boot")));

    if (isSystem || isPoolMember) {
      throw new Error("Safety Protection: Active operating system drives and drives attached to the Storage Pool cannot be formatted while active.");
    }

    return this.root(["disk-format", JSON.stringify(payload)]);
  }

  async btrfs(payload) {
    return this.root(["disk-btrfs", JSON.stringify(payload)], 31 * 60_000);
  }

  async storageRoots() {
    const identity = await this.appServer.getService("OSIdentityService");
    const { home, uid, username } = identity.getCurrentUser();
    if (!path.isAbsolute(home) || uid !== process.getuid() || !username || /[/]/.test(username) || [".", ".."].includes(username)) {
      throw new Error("Invalid storage owner");
    }
    // The session's data home (inside the home for a person since 0.3) and the /var store that keeps
    // Flatpak and Waydroid for every account (user-home-persistence.md section 1b).
    const data = userDataHome();
    const store = path.join(userStore() || data, userStore() ? "data" : "");
    const dirs = await readUserDirectories(home);
    const files = [...new Set(["documents", "downloads", "pictures", "videos", "music", "desktop"]
      .map(key => dirs[key]).filter(dir => dir && path.resolve(dir).startsWith(home + "/")))];
    return {
      home,
      groups: {
        subsystems: [store + "/containers/storage", `/var/lib/appmage/containers/${username}`,
          store + "/waydroid", "/var/lib/waydroid/images",
          "/var/lib/containers", "/var/lib/libvirt", "/var/lib/incus/disks"],
        apps: [appsRoot(data), appDataRoot(data), "/var/lib/flatpak", store + "/flatpak"],
        caches: [path.join(home, ".cache"), "/var/tmp", "/var/cache"],
        logs: ["/var/log"],
        userFiles: files.filter(dir => !files.some(parent => dir.startsWith(parent + "/")))
      }
    };
  }

  // One asynchronous walk per open analyzer, also used by its runtime drill-down.
  // Never traverse active container mounts. An unreadable subtree stays unattributed.
  async measureStorage(groups) {
    const roots = [...new Set(Object.values(groups).flat())];
    const key = JSON.stringify(roots);
    if (this.storageScan?.key === key && this.storageScan.until > Date.now()) return this.storageScan.promise;
    const promise = new Promise((resolve, reject) => {
      execFile("/usr/bin/du", ["-sx", "-B1", "--null", "--exclude=*/overlay/*/merged", "--", ...roots],
        { timeout: 8000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
          // du exits 1 for missing or inaccessible roots, retaining completed totals.
          if (error && (error.code !== 1 || error.killed)) return reject(error);
          const totals = new Map();
          for (const line of stdout.split("\0")) {
            const split = line.indexOf("\t");
            const dir = line.slice(split + 1);
            if (split > 0 && roots.includes(dir)) totals.set(dir, Number(line.slice(0, split)));
          }
          resolve(totals);
        });
    });
    this.storageScan = { key, promise, until: Date.now() + 15000 };
    try { return await promise; }
    catch (error) {
      if (this.storageScan?.promise === promise) this.storageScan = null;
      throw error;
    }
  }

  async getStorageCategories() {
    // Pool totals come from the one storage model (SystemMetricsService, system-monitor-widgets.md, One resource monitor),
    // the same numbers the panel, Resources and the low-space notice show; the inventory only
    // adds the Btrfs pool layout.
    const [inventory, storage] = await Promise.all([
      this.inventory(false).catch(() => null),
      (await this.appServer.getService("SystemMetricsService")).getStorage({ maxAgeMs: 5000 }),
    ]);
    const pool = storage?.data;
    if (!(pool?.totalBytes > 0) || !Number.isFinite(pool.availableBytes)) throw new Error("Storage inventory unavailable");
    const { home, groups } = await this.storageRoots();
    const sizes = await this.measureStorage(groups);
    const { totalBytes, usedBytes, availableBytes: freeBytes } = pool;
    const categories = {};
    for (const [key, roots] of Object.entries(groups)) {
      categories[key] = roots.reduce((sum, root) => sum + (sizes.get(root) || 0), 0);
    }
    // Shared extents and compression can make allocated totals exceed pool usage.
    categories.system = Math.max(0, usedBytes - Object.values(categories).reduce((a, b) => a + b, 0));
    const btrfsPool = inventory?.btrfs?.[0] || null;
    return { totalBytes, freeBytes, usedBytes, categories, btrfsPool,
      deviceCount: btrfsPool?.kernelDevices?.length || 1, userHome: home };
  }

  async analyzeDirectory({ directoryPath, scope = "pool", limit = 30 }) {
    let target = directoryPath;
    const { home: userHome, groups } = await this.storageRoots();
    if (!target && (scope === "subsystems" || scope === "apps")) {
      const sizes = await this.measureStorage(groups);
      const items = groups[scope].filter(root => sizes.has(root))
        .map(root => ({ name: root, path: root, isDirectory: true, sizeBytes: sizes.get(root) }))
        .sort((a, b) => b.sizeBytes - a.sizeBytes);
      return { targetPath: "/var/lib", scope, items: items.slice(0, limit),
        totalSize: items.reduce((sum, item) => sum + item.sizeBytes, 0) };
    }

    if (!target) {
      if (scope === "home") target = userHome;
      else if (scope === "logs") target = "/var/log";
      else target = (await fileExistsSafe("/var")) ? "/var" : userHome;
    } else if (target === "~") {
      target = userHome;
    } else if (target.startsWith("~/")) {
      target = path.join(userHome, target.slice(2));
    }

    if (!(await fileExistsSafe(target))) {
      throw new Error(`Directory does not exist: ${target}`);
    }

    const items = [];
    try {
      const entries = await readdir(target, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.name.startsWith(".") && ent.name !== ".cache") continue;
        const full = path.join(target, ent.name);
        let size = 0;
        let isDir = ent.isDirectory();
        try {
          if (ent.isFile()) {
            const st = await stat(full);
            size = st.size;
          } else if (isDir) {
            const children = await readdir(full, { withFileTypes: true }).catch(() => []);
            for (const c of children) {
              const cFull = path.join(full, c.name);
              try {
                const s = await stat(cFull);
                size += s.size;
              } catch {}
            }
          }
        } catch {}

        items.push({
          name: ent.name,
          path: full,
          isDirectory: isDir,
          sizeBytes: size
        });
      }
    } catch (err) {
      this.log.warn("Failed to analyze directory:", err.message);
    }

    items.sort((a, b) => b.sizeBytes - a.sizeBytes);
    const totalDirSize = items.reduce((acc, it) => acc + it.sizeBytes, 0);

    return {
      targetPath: target,
      scope,
      totalSize: totalDirSize,
      items: items.slice(0, limit)
    };
  }

  async cleanStorage({ targets = ["caches", "trash", "logs"] } = {}) {
    let freedBytes = 0;
    const cleaned = [];
    const skipped = [];

    let userHome = os.homedir();
    try {
      const identity = await this.appServer.getService("OSIdentityService").catch(() => null);
      const user = identity?.getCurrentUser?.();
      if (user?.home) userHome = user.home;
    } catch {}

    const removeFilesInDir = async (dirPath) => {
      let bytes = 0;
      if (!(await fileExistsSafe(dirPath))) return 0;
      try {
        const files = await readdir(dirPath).catch(() => []);
        for (const file of files) {
          const p = path.join(dirPath, file);
          try {
            const st = await stat(p);
            bytes += st.size;
            if (st.isDirectory()) {
              await rm(p, { recursive: true, force: true });
            } else {
              await unlink(p);
            }
          } catch {}
        }
      } catch {}
      return bytes;
    };

    if (targets.includes("caches")) {
      // The cache tier (XDG_CACHE_HOME), every app that is not running (helpers/CacheTier.js).
      // Never /var/tmp: it is shared by every account and holds files of running programs.
      const result = await this.cacheTier().clearAll();
      freedBytes += result.freedBytes;
      cleaned.push("caches");
      if (result.skipped.length) skipped.push(...result.skipped);
    }

    if (targets.includes("trash")) {
      const trashDir = path.join(userHome, ".local", "share", "Trash");
      if (await fileExistsSafe(trashDir)) {
        freedBytes += await removeFilesInDir(trashDir);
        cleaned.push("trash");
      }
    }

    if (targets.includes("logs")) {
      // Clean archived logs
      const oldLogs = "/var/log/journal";
      if (await fileExistsSafe(oldLogs)) {
        cleaned.push("logs");
      }
    }

    // What was really freed: the 0.2 code reported at least 240 MB whatever happened.
    return { freedBytes, cleanedTargets: cleaned, skipped };
  }
}
