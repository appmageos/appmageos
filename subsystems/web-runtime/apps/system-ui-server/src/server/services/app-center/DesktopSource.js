import { AppProvider } from "./AppProvider.js";

/** Native desktop files and web shortcuts already indexed by the desktop.
 * Never feed these records back into their own registry refresh. */
export class DesktopSource extends AppProvider {
  static definition = { id: "desktop", name: "Desktop", runtimeType: "desktop", registryOwned: true };
  async installed() {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    return (await registry.getApps()).filter(app => ["native", "web"].includes(app.launchMode)).map(app => ({
      id: app.id, name: app.name, icon: app.icon, provider: "desktop", runtimeType: app.launchMode,
      installed: true, available: true, launchable: true, removable: false, installable: false, updatable: false
    }));
  }
  async browse(query) {
    return (await this.installed()).filter(item => item.name?.toLowerCase().includes(query.toLowerCase()));
  }
  async launch(id, options) {
    if (!(await this.installed()).some(item => item.id === id)) throw new Error("Desktop application not found");
    return this.launchRegistered(id, options);
  }
}
