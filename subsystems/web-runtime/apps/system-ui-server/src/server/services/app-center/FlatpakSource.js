import path from "node:path";
import { readdir } from "node:fs/promises";
import { dataHomeOf } from "../../creations/AppPackages.js";
import { spawn } from "node:child_process";
import { AppProvider, catalogSize, formatCatalogSize, taskOptions } from "./AppProvider.js";
import { READY, asks, waits } from "./AutomaticUpdates.js";
import { addedPermissions } from "./FlatpakPermissions.js";

const COMMIT = /^[a-f0-9]{64}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[a-z0-9_]+\/[A-Za-z0-9._-]+$/;


export class FlatpakSource extends AppProvider {
  static definition = { id: "flatpak", name: "Flatpak", icon: "box-seam", runtimeType: "flatpak", executable: "flatpak" };
  static repository = { provider: "flatpak", id: "appmage-flatpak", name: "AppMage Curated Flatpak Apps", portalPath: "/public/app-center/catalogs/flatpak.json", enabled: true, systemDefault: true, managedBy: "osportal", catalogRevision: 2 };

  // What a person should know before installing. English here, for the Assistant and os-cfg; App Center shows the
  // translation (the text is its key in the dictionaries).
  static notices = Object.freeze({
    "com.valvesoftware.Steam": "This package is made by volunteers on Flathub, not by Valve. Many Windows games run on Linux, but not all: the makers of some online games don't allow it.",
    "com.heroicgameslauncher.hgl": "Heroic is made by its own community, not by Epic, GOG or Amazon. Many Windows games run on Linux, but not all: the makers of some online games don't allow it."
  });

  /** `{ notice }` for an app that has one, else nothing. */
  static noticeOf(id) {
    return Object.hasOwn(FlatpakSource.notices, id) ? { notice: FlatpakSource.notices[id] } : {};
  }

  // All transactions, including update-all, mutate this session’s single user repository.
  get operationGroup() { return "flatpak:user"; }

  static installationRoot(env) {
    return path.isAbsolute(env.FLATPAK_USER_DIR || "") ? env.FLATPAK_USER_DIR : path.join(dataHomeOf(env.HOME, env), "flatpak");
  }

  static exportRoot(env) {
    return path.join(FlatpakSource.installationRoot(env), "exports/share");
  }

  get desktopDirectory() {
    return path.join(FlatpakSource.exportRoot(this.userEnv), "applications");
  }

  // Desktop files supply presentation metadata only. The user inventory controls
  // membership and the provider controls execution, even during an export swap.
  async launcherRecords(records, registry) {
    if (!records.length) return records;
    const dir = this.desktopDirectory;
    const names = new Set(await readdir(dir).catch(error => {
      if (error.code !== "ENOENT") this.center.log.warn("Cannot read Flatpak desktop exports", error);
      return [];
    }));
    return Promise.all(records.map(async record => {
      const name = record.id + ".desktop";
      if (!names.has(name)) return record;
      const entry = await registry.parseDesktopFile(path.join(dir, name));
      if (!entry) return record;
      return { ...record, icon: entry.icon === "app" ? record.icon : entry.icon,
        nativeAppIds: entry.nativeAppIds, mimeTypes: entry.mimeTypes, aliases: entry.aliases, searchWords: entry.searchWords };
    }));
  }

  async flatpak(args, timeout = 60000) {
    return this.center.run("flatpak", args, { timeout });
  }

  validateFlatpakCatalogRecord(record, repository = {}) {
    const id = String(record?.id || "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*(\.[A-Za-z0-9][A-Za-z0-9_-]*){2,}$/.test(id)) throw new Error(`Invalid curated Flatpak application id: ${id || "missing"}`);
    const sizeBytes = catalogSize(record.sizeBytes);
    return {
      id, runtimeId: id, name: record.name || id, description: record.description || "",
      icon: record.icon || `https://dl.flathub.org/repo/appstream/x86_64/icons/128x128/${id}.png`,
      categories: [record.category || "utilities"], sizeBytes, size: formatCatalogSize(sizeBytes),
      provider: "flatpak", runtimeType: "flatpak", contentType: "app",
      repository: repository.id || "appmage-flatpak", catalogSource: repository.name || "AppMage Curated Flatpak Apps",
      available: true, runtimeState: "ready", installScope: "user", removable: true, launchable: true,
      ...FlatpakSource.noticeOf(id)
    };
  }

  async browse(query = "") {
    // The curated catalog (hosted by OSPortal) is the sole source of what's
    // browsable -- raw `flatpak remote-ls` returns the entire Flathub index
    // (tens of thousands of entries of wildly varying quality), which is not
    // usable as an App Center listing. See validateFlatpakCatalogRecord.
    const repository = await this.center.enabledRepository("flatpak", "appmage-flatpak");
    if (!repository) return [];
    // See browseOci's comment -- must degrade to [] on failure, never throw.
    try {
      const catalog = await this.center.loadManagedCatalog(repository, "flatpak.json", 5 * 60 * 1000);
      if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.apps)) throw new Error("Unsupported Flatpak catalog schema.");
      const installed = new Map((await this.installed()).map(item => [item.id, item]));
      const needle = query.trim().toLowerCase();
      return catalog.apps.map(record => this.validateFlatpakCatalogRecord(record, repository)).filter(record =>
        !needle || `${record.id} ${record.name} ${record.description}`.toLowerCase().includes(needle)
      ).map(record => ({ ...record, ...(installed.get(record.id) || {}), installed: installed.has(record.id) }));
    } catch (error) {
      this.center.log.warn(`browseFlatpak failed, returning empty list: ${error.message}`);
      return Object.assign([], { _providerError: error.message });
    }
  }

  async repositories() {
    try {
      const { stdout } = await this.flatpak(["remotes", "--user", "--show-disabled", "--columns=name,title,url,options"], 30000);
      return stdout.trim().split("\n").filter(Boolean).map(line => {
        const [id, name, url, options] = line.split("\t");
        return { provider: "flatpak", id, name: name && name !== "-" ? name : id, url, enabled: !options?.split(/[,; ]+/).includes("disabled") };
      });
    } catch { return []; }
  }

  async initialize() {
    if (!(await this.center.commandExists("flatpak"))) return;
    try { await this.flatpak(["remote-add", "--user", "--if-not-exists", "flathub", "https://dl.flathub.org/repo/flathub.flatpakrepo"], 60000); }
    catch (error) { this.center.log.warn(`Unable to initialize Flathub remote: ${error.message}`); }
  }

  async inventory(updates) {
    const args = updates ? ["remote-ls", "--user", "--app", "--updates"] : ["list", "--user", "--app"];
    const { stdout } = await this.flatpak([...args, "--columns=application,name,version,origin," + (updates ? "installed-size" : "size")], 30000);
    return stdout.trim().split("\n").filter(Boolean).map(line => {
      const [id, name, version, repository, size] = line.split("\t");
      const icon = "https://dl.flathub.org/repo/appstream/x86_64/icons/128x128/" + id + ".png";
      return { id, runtimeId: id, desktopCommandId: id, name: name || id, version, repository, provider: "flatpak",
        runtimeType: "flatpak", categories: this.center.inferCategories(id + " " + name), installed: true,
        updateAvailable: updates, available: true, runtimeState: "ready", icon, size: size?.trim() || null, ...FlatpakSource.noticeOf(id) };
    });
  }

  installed() { return this.inventory(false); }
  updates() { return this.inventory(true); }

  /**
   * `flatpak update -y` accepts everything, also new permissions and another name. So the newest commit is compared with the
   * installed one first, and the update is then bound to exactly that commit.
   */
  async automatic({ id }) {
    this.validateApplicationId(id);
    // By its full name with architecture and branch: the short one can mean another branch at the source.
    const { stdout: list } = await this.flatpak(["list", "--user", "--app", "--columns=application,ref,origin"]);
    const mine = list.split("\n").map(line => line.trim().split("\t")).filter(([application]) => application === id);
    const [, short = "", origin = ""] = mine[0] || [];
    if (mine.length !== 1 || !REF.test(short) || !short.startsWith(`${id}/`) || !origin) return asks("unknown");
    const ref = `app/${short}`;
    const remote = (...args) => this.center.run("flatpak", ["remote-info", "--user", ...args, origin, ref], { timeout: 60_000, env: { ...this.userEnv, LC_ALL: "C" } }).then(({ stdout }) => stdout);
    const commit = (await remote("--show-commit")).trim();
    if (!COMMIT.test(commit)) return asks("unknown");
    if (/^\s*End-of-life-rebase:/im.test(await remote(`--commit=${commit}`))) return asks("name");
    const { stdout: installed } = await this.flatpak(["info", "--user", "--show-metadata", ref]);
    const added = addedPermissions(installed, await remote(`--commit=${commit}`, "--show-metadata"));
    if (added.length) return asks("permissions", added);
    const { stdout: running } = await this.flatpak(["ps", "--columns=application"]);
    if (running.split("\n").some(line => line.trim() === id)) return waits("in-use");
    return { ...READY, options: { commit, ref } };
  }

  async plan(appId, options) {
    return { ...await super.plan(appId, options), ...FlatpakSource.noticeOf(appId) };
  }

  async details(appId) {
    // available as in the lists; without it the details would offer no Install
    const details = { id: appId, name: appId, available: true, runtimeState: "ready", icon: "https://dl.flathub.org/repo/appstream/x86_64/icons/128x128/" + appId + ".png", ...FlatpakSource.noticeOf(appId) };
    try {
      const response = await fetch(`https://flathub.org/api/v2/appstream/${appId}`, { signal: AbortSignal.timeout(2500) });
      if (response.ok) {
        const data = await response.json();
        details.name = data.name || details.name;
        details.description = data.description || data.summary || details.description;
        details.version = data.releases?.[0]?.version || details.version;
        details.developer = data.developer_name || "";
        details.categories = data.categories || details.categories;
        if (data.screenshots && data.screenshots.length > 0) {
          details.screenshots = data.screenshots.map(s => {
            const size = s.sizes?.find(sz => sz.width === "750" || sz.width === "800") || s.sizes?.[0];
            return size ? size.src : null;
          }).filter(Boolean);
        }
        if (data.icon) {
          details.icon = data.icon;
        }
      }
    } catch (err) {
      this.center.log.warn(`Failed to fetch Flathub API details for ${appId}: ${err.message}`);
    }
    return details;
  }

  async addRepository(repository) {
    const args = ["remote-add", "--user"];
    if (repository.enabled === false) args.push("--disable");
    if (repository.name) args.push("--title=" + repository.name);
    await this.flatpak([...args, repository.id, repository.url], 60000);
  }
  async removeRepository(id) { await this.flatpak(["remote-delete", "--user", id], 60000); }
  async setRepositoryEnabled(id, enabled) { await this.flatpak(["remote-modify", "--user", enabled ? "--enable" : "--disable", id], 60000); }

  validateApplicationId(appId) {
    if (typeof appId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(appId)) throw new Error("Invalid Flatpak application");
  }

  async launch(appId, { filePath } = {}) {
    this.validateApplicationId(appId);
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const native = (await registry.getApps()).find(app => app.id === appId && app.launchMode === "native");
    if (native) return this.launchRegistered(appId, { filePath });
    const service = await this.appServer.getService("OSProcessService");
    if (filePath && !path.isAbsolute(filePath)) throw new Error("Expected absolute file path");
    const command = filePath
      ? ["flatpak", "run", "--user", "--file-forwarding", appId, "@@", filePath, "@@"]
      : ["flatpak", "run", "--user", appId];
    const result = await service.launchUserCommand(command);
    if (!result.success) throw new Error(result.error || "Flatpak launch failed");
    return { success: true, provider: "flatpak", appId };
  }

  installRemote() { return "flathub"; }

  async run(operation, appId, options = {}) {
    if (options.automatic && !(appId && COMMIT.test(options.commit || "") && options.ref?.startsWith(`app/${appId}/`))) throw new Error("An automatic update names the version that was checked");
    if (!appId && operation !== "update") throw new Error("Missing Flatpak application");
    if (appId) this.validateApplicationId(appId);
    return this.task(operation, appId, async (task, taskRunner) => {
      const args = [operation, "--user", "-y"];
      if (operation === "install") {
        const repository = this.installRemote();
        // The curated catalog carries each app's real installed_size from the
        // Flathub API. Runtimes (GNOME Platform, KDE Platform, etc.) an app
        // depends on can add ~1GB on top and aren't known ahead of a real
        // `flatpak install`, so add a fixed runtime buffer to the catalog's
        // per-app figure rather than a single flat guess for every app.
        const catalogRecord = (await this.browse(appId)).find(item => item.id === appId);
        const requiredBytes = (catalogRecord?.sizeBytes || 1 * 1024 ** 3) + 1 * 1024 ** 3;
        await this.center.checkDiskSpace(catalogRecord?.name || appId, requiredBytes, FlatpakSource.installationRoot(this.userEnv));
        args.push(repository);
      }
      if (options.automatic) args.push(`--commit=${options.commit}`, options.ref);
      else if (appId) args.push(appId);
      // -y confirms prompts. Closing stdin prevents a TTY wait while preserving progress output.
      const child = spawn("flatpak", args, { env: this.userEnv, stdio: ["ignore", "pipe", "pipe"] });
      taskRunner.bindTaskProcess(task, child).catch(error => this.center.log.warn("Flatpak controls unavailable", error));
      let stderr = "";
      task.metadata.indeterminate = true;
      child.stdout.on("data", data => {
        const match = [...data.toString().matchAll(/(\d+)%/g)].at(-1);
        if (!match) return;
        const progress = Math.min(99, Number(match[1]));
        if (!task.metadata.indeterminate && task.progress === progress) return;
        task.metadata.indeterminate = false;
        task.progress = progress;
        taskRunner.updateTask(task, {});
      });
      child.stderr.on("data", data => { stderr = (stderr + data).slice(-4096); });
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (task.cancelRequested && code !== 0) {
        taskRunner.markCancelled(task);
        return;
      }
      if (code !== 0) throw new Error(stderr.trim() || "Flatpak " + operation + " exited with code " + code);
      if (appId && (await this.installed()).some(app => app.id === appId) !== (operation !== "uninstall")) {
        throw new Error("Flatpak did not confirm " + operation + " of " + appId);
      }
    }, taskOptions(options));
  }
}
