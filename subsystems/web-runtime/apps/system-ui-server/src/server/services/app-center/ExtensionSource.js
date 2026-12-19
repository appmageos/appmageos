import { AppProvider } from "./AppProvider.js";


export class ExtensionSource extends AppProvider {
  static definition = { formatName: "Subsystem", launcher: false, id: "subsystem", name: "Subsystems", icon: "cpu", runtimeType: "subsystem", fast: true, scope: "system" };

  async browse(query = "") {
    const q = query.trim().toLowerCase();
    return (await this.center.safeSubsystems())
      .filter(item => item.available || item.installed)
      .map(item => ({
        id: item.id,
        runtimeId: item.id,
        name: item.name || `${item.id[0].toUpperCase()}${item.id.slice(1)} subsystem`,
        description: item.description || `Install the ${item.id} application subsystem.`,
        provider: "subsystem",
        runtimeType: "subsystem",
        categories: ["system"],
        installed: Boolean(item.installed),
        available: Boolean(item.available || item.installed),
        runtimeState: item.runtimeReady ? "ready" : (item.runtimeReason || (item.installed ? "disabled" : "payload-available")),
        iconName: item.iconName || "cpu",
        featured: true,
        removable: false,
        artifactCount: Object.keys(item.artifacts || {}).length
      }))
      .filter(item => !q || `${item.id} ${item.name} ${item.description}`.toLowerCase().includes(q));
  }


  async installed() { return []; }

  async run(operation, id) {
    const service = this.center.subsystems || await this.appServer.getService("SubsystemService");
    return service[operation](id);
  }
}
