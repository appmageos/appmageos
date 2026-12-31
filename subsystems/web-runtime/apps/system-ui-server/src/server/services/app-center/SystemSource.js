import { AppProvider } from "./AppProvider.js";

import DesktopAppRegistryService from "../DesktopAppRegistryService.js";
import { keptAnyway } from "../../helpers/settings-apply.js";

const CONTENT_EXTENSION_TYPES = new Set(["theme", "widget", "applet"]);
const DEFAULT_CONTENT_EXTENSIONS = Object.freeze([
  "applet.taskrunner", "applet.windowcontrols", "applet.recordingindicator"
]);


export class SystemSource extends AppProvider {
  static definition = { formatName: "Web", id: "appmage", name: "AppMage Web", icon: "globe2", runtimeType: "web", fast: true,
    additionalFormats: [
      { id: "native", name: "Native", icon: "pc-display" },
      { id: "shell", name: "Desktop content", icon: "layout-wtf" },
      { id: "remote", name: "Remote", icon: "display" }
    ] };

  static repository = { provider: "appmage", id: "appmage-system", name: "AppMage Curated Apps",
    portalPath: "/public/app-center/catalogs/appmage-system.json", enabled: true, systemDefault: true,
    managedBy: "osportal", catalogRevision: 1 };

  async browse(query = "", options) {
    const persisted = await this.center.readState();
    const installedContent = new Set(persisted.contentExtensions || DEFAULT_CONTENT_EXTENSIONS);
    // Themes that ship with the OS are preinstalled: listed as installed and built in, never offered
    // for install or removal.
    const bundledThemes = await this.bundledThemeIds();
    const preinstalled = (app) => (app.contentType || app.kind) === "theme" && bundledThemes.has(app.runtimeId || String(app.id).replace(/^theme\./u, ""));
    const repositories = this.center.defaultRepositories(persisted)
      .filter(item => item.provider === "appmage" && item.enabled !== false);
    const apps = [];
    for (const repository of repositories) {
      try {
        const catalog = await this.loadAppMageCatalog(repository, options);
        this._syncFailures?.delete(repository.id);
        if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.apps)) continue;
        apps.push(...catalog.apps.map(app => ({
          ...app, icon: app.icon || DesktopAppRegistryService.getAppDefaultIcon(app.id), provider: "appmage",
          runtimeType: CONTENT_EXTENSION_TYPES.has(app.contentType || app.kind) ? "shell" : (app.runtimeType || "web"), repository: repository.id,
          contentType: app.contentType || app.kind || "app",
          installed: preinstalled(app) || (CONTENT_EXTENSION_TYPES.has(app.contentType || app.kind) ? installedContent.has(app.id) : app.installed),
          updatable: false,
          builtIn: preinstalled(app) || (app.builtIn ?? app.version === "system"),
          installScope: app.installScope || (app.version === "system" ? "system" : "user"),
          categories: app.categories || ["utilities"], available: true, catalogSource: repository.name
        })));
      } catch (error) {
        // Signed out (greeter, root) or offline, the same failure repeats on every browse: say it once.
        this._syncFailures ||= new Map();
        if (this._syncFailures.get(repository.id) !== error.message) this.center.log.warn(`Unable to synchronize AppMage repository ${repository.id}: ${error.message}`);
        this._syncFailures.set(repository.id, error.message);
      }
    }
    const q = query.trim().toLowerCase();
    // Themes reach a computer either in the image (bundled) or through the signed App Store
    // (themes spec §6-§7). The curated catalog can only switch to a bundled one, so an entry for any
    // other theme is not offered; one the person already has stays listed so they can remove it.
    const offered = (app) => app.contentType !== "theme" || app.installed;
    return apps.filter(app => offered(app) && (!q || `${app.id} ${app.name} ${app.description}`.toLowerCase().includes(q)));
  }

  async loadAppMageCatalog(repository, options) {
    if (!repository.url) throw new Error(`No catalog URL configured for ${repository.id}`);
    try {
      return await this.center.fetchCatalogJson(`appmage-${repository.id}.json`, repository.url, 60 * 60 * 1000, options);
    } catch (error) {
      throw new Error(`Connect to your AppMage Account to browse ${repository.name || repository.id}: ${error.message}`);
    }
  }

  async getContentExtensions() {
    const state = await this.center.readState();
    const installed = [...new Set(state.contentExtensions || DEFAULT_CONTENT_EXTENSIONS)];
    return { installed };
  }

  async persistContentExtensions(installed) {
    const state = await this.center.readState();
    state.contentExtensions = [...new Set(installed)].sort();
    await this.center.writeState(state, "contentExtensions");
    this.appServer.io.emit("app-center-content-changed", { installed: state.contentExtensions });
    return state.contentExtensions;
  }

  async completedContentTask(operation, record) {
    const taskRunner = await this.appServer.getService("TaskRunnerService");
    const task = taskRunner.createTask(`app-${operation}`, `${operation === "uninstall" ? "Removed" : "Installed"} ${record.name || record.id}`);
    task.appId = record.id;
    task.providerId = "appmage";
    task.status = "completed";
    task.phase = "completed";
    task.progress = 100;
    task.endTime = Date.now();
    taskRunner.updateTask(task, {});
    taskRunner.broadcastTasks();
    return task.id;
  }

  /** The ids of the themes that ship with the OS (the system theme directory). */
  async bundledThemeIds() {
    try {
      const service = await this.appServer?.getService?.("ThemeService");
      if (!service) return new Set();
      return await service.bundledIds();
    } catch (error) {
      this.center.log?.warn?.(`Unable to list bundled themes: ${error.message}`);
      return new Set();
    }
  }

  async installContentExtension(record) {
    const { installed } = await this.getContentExtensions();
    if (installed.includes(record.id)) throw new Error(`${record.name || record.id} is already installed.`);
    if (record.contentType === "theme") {
      const themes = await this.appServer.getService("ThemeService");
      // A preinstalled theme is already there; copying it to the user's themes would shadow updates.
      // Only a bundled (preinstalled) theme comes from this catalog; others install from the App Store.
      if (!(await themes.isBundled?.(record.runtimeId))) throw new Error(`${record.name || record.id} is in the App Store; install it from there.`);
    }
    await this.persistContentExtensions([...installed, record.id]);
    return { success: true, provider: "appmage", appId: record.id, taskId: await this.completedContentTask("install", record) };
  }

  async uninstallContentExtension(record) {
    const { installed } = await this.getContentExtensions();
    if (!installed.includes(record.id)) throw new Error(`${record.name || record.id} is not installed.`);
    if (record.contentType === "theme") {
      const themes = await this.appServer.getService("ThemeService");
      if (await themes.isBundled?.(record.runtimeId)) throw new Error(`${record.name || record.id} comes with the system and can't be removed.`);
      await themes.removeTheme(record.runtimeId);
    }
    await this.persistContentExtensions(installed.filter(id => id !== record.id));
    this.appServer.io.emit("app-center-content-removed", { id: record.id, contentType: record.contentType, runtimeId: record.runtimeId });
    return { success: true, provider: "appmage", appId: record.id, taskId: await this.completedContentTask("uninstall", record) };
  }

  async applyContentExtension(appId) {
    const record = (await this.browse(appId)).find(item => item.id === appId);
    if (!record || !CONTENT_EXTENSION_TYPES.has(record.contentType)) throw new Error(`Content extension ${appId} is not in the trusted catalog.`);
    if (!record.installed) throw new Error(`${record.name || appId} must be installed before it can be applied.`);
    if (record.contentType === "theme") {
      // The one way a desktop style is switched (tokens, GTK/icon/cursor themes, accent), read back.
      const config = await this.appServer.getService("OSConfigurationService");
      const switched = await config.setDesktopStyle(record.runtimeId).catch((error) => {
        if (!keptAnyway(error)) throw error;
        return { ok: true, observed: { style: record.runtimeId, notEverywhere: error.details.reason } };
      });
      if (!switched?.ok) throw Object.assign(new Error(switched?.error || `${record.name || appId} could not be switched to.`), { code: switched?.code || "VERIFICATION_FAILED" });
      return { success: true, provider: "appmage", appId, applied: true, verified: true, observed: switched.observed };
    } else {
      this.appServer.io.emit("app-center-content-apply", {
        id: record.id, contentType: record.contentType, runtimeId: record.runtimeId
      });
    }
    return { success: true, provider: "appmage", appId, applied: true };
  }


  async installed() {
    return (await this.browse("", { offline: true })).filter(app => app.installed).map(app => ({ ...app, hidden: false }));
  }

  async run(operation, appId) {
    const record = await this.details(appId);
    if (!record || record.builtIn || record.version === "system") throw new Error("Application is part of the system image");
    if (!CONTENT_EXTENSION_TYPES.has(record.contentType)) throw new Error("Unsupported system application operation");
    if (operation === "install") return this.installContentExtension(record);
    if (operation === "uninstall") return this.uninstallContentExtension(record);
    throw new Error("Updates are managed by the system");
  }

  launch(id, options) { return this.launchRegistered(id, options); }
}
