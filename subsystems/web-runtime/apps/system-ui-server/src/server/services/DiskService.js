import { execFile } from "node:child_process";
import { rootReason } from "../helpers/root-refusal.js";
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
import CacheTier, { sizeOf } from "../helpers/CacheTier.js";
import { serverText } from "../desktop/serverText.js";
import { mediaReason } from "../../client/core/RemovableMediaText.js";

const REFUSALS = Object.freeze({ DiskChanged: "DISK_CHANGED", DiskJobRunning: "DISK_JOB_RUNNING", DiskInUse: "DISK_IN_USE", DiskInGroup: "DISK_IN_GROUP", DiskHasSystem: "DISK_HAS_SYSTEM",
  DiskNotEmpty: "DISK_NOT_EMPTY", DiskNotEncrypted: "DISK_NOT_ENCRYPTED", NoStoragePool: "NO_STORAGE_POOL" });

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
      throw Object.assign(new Error("Safety Protection: Active operating system drives and drives attached to the Storage Pool cannot be formatted while active."), { code: "DISK_IN_USE" });
    }

    return this.work("disk-format", await this.closedFirst(target, inventory, payload));
  }

  async btrfs(payload) {
    if (payload.action !== "add") return this.work("disk-btrfs", payload);
    const inventory = await this.inventory(false);
    return this.work("disk-btrfs", await this.closedFirst((inventory?.devices || []).find(d => d.deviceId === payload.deviceId), inventory, payload));
  }

  /** Root1 starts the job and answers at once; why it refused comes as a code the page has words for. */
  async work(request, payload) {
    try { return await this.root([request, JSON.stringify(payload)]); }
    catch (error) {
      const code = REFUSALS[rootReason(error)];
      throw code ? Object.assign(new Error(error.message), { code }) : error;
    }
  }

  /**
   * A plugged-in disk opens by itself, and Root1 changes only a closed one: close it, then name the inventory that shows
   * it closed. Only for the inventory the person confirmed; a disk that changed since is refused by Root1.
   */
  async closedFirst(target, inventory, payload) {
    if (!target || inventory.generation !== payload.inventoryGeneration) return payload;
    const media = await Promise.resolve().then(() => this.appServer.getService("RemovableMediaService")).catch(() => null);
    const released = await media?.release(target.kernelName);
    if (released && !released.ok) throw Object.assign(new Error(mediaReason(await serverText(this.appServer), released)), { code: "DISK_NOT_CLOSED" });
    if (!released?.closed) return payload;
    const fresh = await this.inventory(true);
    return fresh?.devices?.some(d => d.deviceId === target.deviceId && d.majorMinor === target.majorMinor)
      ? { ...payload, inventoryGeneration: fresh.generation } : payload;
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

  /** Clears the caches of apps that are not open and empties the Trash. Answers what was really freed, and what is `left`. */
  async cleanStorage({ targets = ["caches", "trash"] } = {}) {
    let freedBytes = 0, left = 0;
    const skipped = [];
    if (targets.includes("caches")) {
      // The cache tier (XDG_CACHE_HOME), every app that is not running (helpers/CacheTier.js).
      // Never /var/tmp: it is shared by every account and holds files of running programs.
      const result = await this.cacheTier().clearAll();
      freedBytes += result.freedBytes;
      skipped.push(...result.skipped);
    }
    if (targets.includes("trash")) {
      const home = (await this.appServer.getService("OSIdentityService")).getCurrentUser()?.home || os.homedir();
      const trash = path.join(home, ".local/share/Trash"), before = await sizeOf(trash);
      const names = await readdir(path.join(trash, "files")).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
      for (const name of names) {
        try {
          await rm(path.join(trash, "files", name), { recursive: true, force: true });
          await rm(path.join(trash, "info", `${name}.trashinfo`), { force: true });
        } catch (error) {
          left += 1;
          this.log.warn("An item stayed in the Trash", { code: error?.code });
        }
      }
      freedBytes += Math.max(0, before - await sizeOf(trash));
    }
    return { freedBytes, cleanedTargets: targets, skipped, left };
  }
}
