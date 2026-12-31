import { BoxAppProvider } from "./BoxAppProvider.js";
import { catalogSize, formatCatalogSize } from "./AppProvider.js";
import path from "node:path";
import { READY, asks, waits } from "./AutomaticUpdates.js";

// winetricks verbs a curated Windows catalog entry may request installed
// into its own prefix before its own installer runs. Kept to a small,
// individually-vetted set -- winetricks verbs run arbitrary vendor
// installers/scripts themselves, so this is not an open passthrough.
const ALLOWED_WINETRICKS_VERBS = new Set(["dotnet48", "dotnet472", "dotnet462", "vcrun2022", "vcrun2019", "corefonts"]);


/** Who an installer comes from: its host, and on GitHub also the owner and project. */
export function installerSource(url) {
  try {
    const { host, pathname } = new URL(url);
    return host === "github.com" ? [host, ...pathname.split("/").slice(1, 3)].join("/").toLowerCase() : host;
  } catch { return ""; }
}

const PLAIN_VERSION = /^\d+(\.\d+)*$/;
/** Later than, for 26.02 and 0.85.0.0. A version that isn't only numbers can't be ordered: any other one is offered. */
function laterVersion(next, current) {
  if (![next, current].every(version => PLAIN_VERSION.test(version))) return next !== current;
  const [a, b] = [next, current].map(version => version.split(".").map(Number));
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

export class WineSource extends BoxAppProvider {
  static definition = { formatName: "Windows (Wine)", boxTarget: true, id: "windows", name: "Windows", icon: "windows", runtimeType: "windows-wine", executable: "podman", profile: "wine" };
  static repository = { provider: "windows", id: "appmage-windows", name: "AppMage Curated Windows", portalPath: "/public/app-center/catalogs/windows.json", enabled: true, systemDefault: true, managedBy: "osportal", catalogRevision: 4 };

  async browse(query = "", resolveRecipes = false) {
    const repository = await this.center.enabledRepository("windows", "appmage-windows");
    if (!repository) return [];
    // See browseOci's comment -- must degrade to [] on failure, never throw.
    try {
      if (repository.url?.endsWith(".json")) {
        const catalog = await this.center.loadManagedCatalog(repository, "windows.json", 5 * 60 * 1000);
        if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.apps)) throw new Error("The managed Windows catalog is invalid.");
        const installed = new Map((await this.installed()).map(item => [item.id, item]));
        const q = query.trim().toLowerCase();
        return catalog.apps
          .map(record => this.validateWindowsCatalogRecord(record, repository))
          .filter(app => !q || `${app.id} ${app.name} ${app.description}`.toLowerCase().includes(q))
          .map(app => ({
            ...app,
            icon: installed.get(app.id)?.icon || app.icon,
            installed: installed.has(app.id)
          }));
      }
      const baseUrl = repository.url.replace(/\/$/, "");
      const text = await this.center.fetchCatalogText(`windows-${repository.id}-index.yml`, `${baseUrl}/index.yml`, 6 * 60 * 60 * 1000);
      const apps = this.parseBottlesIndex(text, baseUrl, repository);
      const q = query.trim().toLowerCase();
      const matches = (q ? apps.filter(app => `${app.id} ${app.name} ${app.description}`.toLowerCase().includes(q)) : apps).slice(0, 120);
      const installed = new Map((await this.installed()).map(item => [item.id, item]));
      const mergeInstalled = app => ({ ...app, icon: installed.get(app.id)?.icon || app.icon, installed: installed.has(app.id) });
      if (!resolveRecipes) return matches.map(app => ({ ...mergeInstalled(app), available: true, runtimeState: "recipe-available" }));
      return await Promise.all(matches.map(async app => {
        try {
          const recipeUrl = `${baseUrl}/${encodeURIComponent(app.recipeCategory)}/${encodeURIComponent(app.id)}.yml`;
          const recipe = this.parseBottlesRecipe(await this.center.fetchCatalogText(`windows-${repository.id}-${app.recipeCategory}-${app.id}.yml`, recipeUrl, 6 * 60 * 60 * 1000));
          return { ...mergeInstalled(app), ...recipe, available: Boolean(recipe.url), runtimeState: recipe.url ? "ready" : "recipe-only" };
        } catch { return mergeInstalled(app); }
      }));
    } catch (error) {
      this.center.log.warn(`browseWindows failed, returning empty list: ${error.message}`);
      return Object.assign([], { _providerError: error.message });
    }
  }

  validateWindowsCatalogRecord(record, repository = {}) {
    const id = String(record?.id || "").trim();
    const url = String(record?.url || "").trim();
    const sha256 = String(record?.sha256 || "").trim().toLowerCase();
    const executablePath = String(record?.executablePath || "").trim().replaceAll("\\", "/");
    if (!/^[a-z0-9][a-z0-9._-]{1,80}$/.test(id)) throw new Error(`Invalid curated Windows application id: ${id || "missing"}`);
    if (!/^https:\/\//.test(url)) throw new Error(`Windows application ${id} requires an HTTPS installer URL.`);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`Windows application ${id} requires a pinned SHA-256 digest.`);
    if (!executablePath || path.isAbsolute(executablePath) || executablePath.split("/").includes("..")) {
      throw new Error(`Windows application ${id} has an unsafe executable path.`);
    }
    if (!["install_exe", "install_msi"].includes(record.installAction)) throw new Error(`Windows application ${id} uses an unsupported install action.`);
    const sizeBytes = catalogSize(record.sizeBytes);
    // Some apps (KeePass 2, ShareX, Greenshot, ...) need real .NET Framework,
    // not just wine-mono's substitute -- verbs run via `winetricks -q <verb>`
    // in the app's own fresh prefix before its installer runs. Allowlisted to
    // the small set actually verified to work under winetricks, not an
    // open-ended passthrough of arbitrary verb names.
    const winetricksVerbs = Array.isArray(record.winetricksVerbs) ? record.winetricksVerbs.map(String) : [];
    const invalidVerb = winetricksVerbs.find(verb => !ALLOWED_WINETRICKS_VERBS.has(verb));
    if (invalidVerb) throw new Error(`Windows application ${id} requests an unsupported winetricks verb: ${invalidVerb}`);
    return {
      ...record, id, runtimeId: id, url, sha256, executablePath, sizeBytes, size: formatCatalogSize(sizeBytes), winetricksVerbs,
      provider: "windows", runtimeType: "windows-wine", contentType: "app",
      repository: repository.id || "appmage-windows", catalogSource: repository.name || "AppMage Curated Windows",
      categories: record.categories || ["utilities"], available: true, runtimeState: "ready",
      installScope: "user", removable: true, launchable: true
    };
  }

  parseBottlesIndex(text, baseUrl = "https://raw.githubusercontent.com/bottlesdevs/programs/main", repository = { id: "bottles-programs", name: "Bottles Programs" }) {
    const records = [];
    let current = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const top = line.match(/^([a-zA-Z0-9._-]+):\s*$/);
      if (top) { if (current) records.push(current); current = { id: top[1] }; continue; }
      const field = line.match(/^\s{2}([A-Za-z]+):\s*["']?(.*?)["']?\s*$/);
      if (current && field) current[field[1].toLowerCase()] = field[2];
    }
    if (current) records.push(current);
    return records.map(item => ({
      id: item.id, runtimeId: item.id, name: item.name || item.id, description: item.description || "",
      version: "Repository recipe", provider: "windows", runtimeType: "windows-wine", repository: repository.id,
      categories: this.center.inferCategories(`${item.category || ""} ${item.name || ""} ${item.description || ""}`),
      installed: false, compatibility: item.grade || "Unknown", arch: item.arch || "win64", available: false,
      runtimeState: "loading-recipe", recipeCategory: item.category || "Software",
      icon: item.icon ? `${baseUrl}/data/${encodeURIComponent(item.id)}/${encodeURIComponent(item.icon)}` : null,
      catalogSource: repository.name
    }));
  }

  parseBottlesRecipe(text) {
    const steps = text.split(/^Steps:\s*$/m)[1] || "";
    const executable = text.split(/^Executable:\s*$/m)[1]?.split(/^[A-Z][A-Za-z]+:\s*$/m)[0] || "";
    const stepAction = steps.match(/^\s*-\s*action:\s*(.+)$/m)?.[1]?.trim() || "install_exe";
    return {
      url: steps.match(/^\s*url:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || null,
      installerArgs: steps.match(/^\s*arguments:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "",
      installAction: stepAction,
      executablePath: executable.match(/^\s*path:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || null,
      executableArgs: executable.match(/^\s*arguments:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || ""
    };
  }

  windowIds(app) { return [path.basename(app.executablePath || "")]; }

  boxDetails({ installationId, runner, windowsVersion, prefixBytes }) {
    return { settingsPanel: "wine-prefix", installationId, runner, windowsVersion, prefixBytes };
  }

  async installed() {
    const state = await this.center.readState();
    return Object.values(state.windowsApps || {}).map(app => ({
      ...app, nativeAppIds: this.windowIds(app), icon: app.icon || null,
      installed: true, available: true, runtimeState: "ready",
      provider: "windows", runtimeType: "windows-wine"
    }));
  }

  async apply(app, archive, previous = null, report, targetId, _onTransfer, operationId) {
    const args = this.splitArguments(app.installerArgs || "");
    await (await this.center.boxes()).installWindows(app, archive, args, previous, async target => {
      report?.("Publishing " + app.name, "verify");
      const state = await this.center.readState();
      state.windowsApps ||= {};
      state.windowsApps[app.id] = {
        id: app.id, runtimeId: app.id, name: app.name, version: app.version,
        installedAt: previous?.installedAt || Date.now(), repository: app.repository, categories: app.categories, icon: app.icon || null,
        mimeTypes: app.mimeTypes || [], executablePath: app.executablePath, executableArgs: app.executableArgs,
        winetricksVerbs: app.winetricksVerbs || [], installerSource: installerSource(app.url),
        ...target
      };
      await this.center.writeState(state, "windowsApps", app.id);
    }, targetId, report, operationId);
  }

  splitArguments(value) {
    return String(value).match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(item => item.replace(/^['"]|['"]$/g, "")) || [];
  }


  collection = "windowsApps";
  suffix = ".bin";
  newer(app, current) {
    return Boolean(app.version && current.version) && laterVersion(String(app.version), String(current.version));
  }

  async automatic({ id, url }) {
    const mine = (await this.installed()).find(app => app.id === id);
    // Apps installed before the source was written down ask once.
    if (!mine?.installerSource || mine.installerSource !== installerSource(url)) return asks("publisher");
    return await this.windowOpen(mine) ? waits("in-use") : READY;
  }

  async remove(record) {
    await (await this.center.boxes()).removeWindows(record, () => this.center.writeState({}, this.collection, record.id));
  }

  async open(id, options, app) {
    if (!app?.executablePath) throw new Error("No installed executable for " + id);
    await (await this.center.boxes()).launchWindows(app, this.splitArguments(app.executableArgs || ""), options.filePath);
    return this.windowIds(app);
  }
}
