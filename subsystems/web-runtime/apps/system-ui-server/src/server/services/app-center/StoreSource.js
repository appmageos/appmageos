import { AppProvider } from "./AppProvider.js";
import { READY, waits } from "./AutomaticUpdates.js";
import { unitName } from "../../app-runtime/AppSandbox.js";
import { describePermissions } from "../../permissions/AppPermissions.js";
// The AppMageOS store as an App Center source (provider "store"). Records follow App
// Center's catalog contract; installs, updates and removals run as App Center tasks and delegate
// to AppStoreService (store key pinning, diff updates, permission stops) and CreationService.
export const STORE_PROVIDER = Object.freeze({ launcher: false, ownPolicy: true, id: "store", name: "AppMageOS Store", icon: "bag-check", runtimeType: "store" });

const KIND_ICONS = { app: "grid", web: "globe", theme: "palette", widget: "columns-gap", applet: "layout-text-sidebar-reverse", experience: "stars" };
const CONTENT = { app: "app", web: "app", theme: "theme", widget: "widget", applet: "applet", experience: "app" };

/** The catalog carries `publisher: {name}`; details and the journal carry the name itself. */
export function publisherName(publisher) {
  const name = typeof publisher === "string" ? publisher : publisher?.name;
  return String(name || "").trim();
}

/** One store app as an App Center catalog record. */
export function storeRecord(app) {
  const contentType = CONTENT[app.kind] || "app";
  return {
    id: app.id, name: app.name, description: app.description || "", provider: "store", runtimeType: "store", repository: "AppMageOS Store",
    kind: app.kind, contentType, categories: [String(app.category || "utilities").toLowerCase()],
    // The listing's own icon (the package's, OSPortal catalog `icon`); else the kind's glyph.
    icon: app.icon || null, iconName: KIND_ICONS[app.kind] || "bag-check", screenshots: app.screenshots || [],
    // The listing's compliance summary (AppCompliance.complianceSummary), shown on the details page.
    compliance: app.compliance && typeof app.compliance === "object" ? app.compliance : null,
    version: app.installedVersion || app.version, latestVersion: app.version, size: app.size || null,
    publisher: publisherName(app.publisher), permissions: app.permissions || [], rating: app.rating || { count: 0, average: null },
    installed: Boolean(app.installed), updateAvailable: Boolean(app.updateAvailable), available: true,
    launchable: ["app", "web"].includes(app.kind) && !app.disabled,
  };
}

export class StoreSource extends AppProvider {
  static definition = STORE_PROVIDER;
  // One per-user Store journal, including the content installed outside app slots.
  get operationGroup() { return "store:user"; }
  launch(id, options) { return this.launchRegistered(id, options); }
  async store() {
    return this.center.appServer.getService("AppStoreService");
  }

  async browse(query = "") {
    try {
      // Browsing may show the last good catalog, marked as a saved copy (spec §2 rule 4).
      const { apps, savedCopy } = await (await this.store()).search({ query, limit: 100, savedCopy: true });
      if (savedCopy) this.center.noteCatalogFallback?.({ savedCopy: true });
      return apps.map(storeRecord);
    } catch (error) {
      // The store not answering is a network problem App Center words itself (offline, network
      // sign-in, service unreachable); the store's own message stays in the log.
      if (["STORE_UNREACHABLE", "STORE_UNAVAILABLE"].includes(error.code)) this.center.noteCatalogFallback?.();
      this.center.log?.warn?.(`AppMageOS Store catalog unavailable: ${error.message}`);
      return Object.assign([], { _providerError: `AppMageOS Store: ${error.message}` });
    }
  }

  async installed() {
    // Read the local journal, including apps beyond the first catalog page.
    const installed = await (await this.store()).installed();
    return Object.entries(installed).map(([id, app]) => storeRecord({
      ...app, id, installed: true, installedVersion: app.version
    }));
  }

  /** The journal knows no text, rating, permissions or newer version: in the details those stay the store's. */
  installedFacts({ version, installed, launchable }) { return { version, installed, launchable }; }

  async updates() {
    const { apps, savedCopy } = await (await this.store()).search({ limit: Infinity, refresh: true });
    if (savedCopy) this.center.noteCatalogFallback?.({ savedCopy });
    return apps.filter((app) => app.updateAvailable).map(storeRecord);
  }

  async details(appId) {
    const { app, rating, reviews } = await (await this.store()).details({ appId });
    return { ...storeRecord({ ...app, version: app.latest?.version, size: app.latest?.size, permissions: app.latest?.permissions, publisher: app.publisher?.name }),
      asksFor: describePermissions(app.latest?.permissions), rating, reviews, versions: app.versions || [] };
  }

  /** The store refuses another key and added permissions itself (KEY_CHANGED, PERMISSIONS_ADDED). */
  async automatic(app) {
    if (await this.windowOpen(app)) return waits("in-use");
    if (app.kind !== "app") return READY;
    const { stdout } = await this.center.run("systemctl", ["--user", "show", `${unitName(app.id)}.service`, "--property=ActiveState", "--value"], { timeout: 10_000 });
    return ["active", "activating", "reloading"].includes(stdout.trim()) ? waits("in-use") : READY;
  }

  /** Run a store operation as an App Center task; PERMISSIONS_ADDED fails the task naming what was added. */
  async run(operation, appId, { acceptPermissions = [], waitForResult = false, automatic = false } = {}) {
    return this.task(operation, appId, async (task, runner) => {
      const report = this.transferReporter(task, runner, appId, operation);
      report(operation === "uninstall" ? "remove" : "setup");
      const store = await this.store();
      let result;
      if (operation === "install") result = await store.install({ appId, acceptPermissions, report });
      else if (operation === "update") result = await store.update({ appId, acceptPermissions, report });
      else if (operation === "uninstall") await store.uninstall({ appId });
      else throw new Error("Unsupported Store operation.");
      task.result = { version: result?.version || result?.to || null };
      return result;
    }, { waitForResult, automatic });
  }
}
