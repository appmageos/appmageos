import { OmniSearchProvider } from "../OmniSearchProvider.js";

/**
 * MachinesSearchProvider: OmniSearch integration for Machines, VMs, and Containers.
 * Enables searching environments, workloads, and components directly from the desktop launcher omnibox.
 */
export class MachinesSearchProvider extends OmniSearchProvider {
  static id = "machines";
  static holds = { none: "names of machines and Boxes" };
  static label = "Machines & Containers";
  static icon = "bi bi-cpu";
  static priority = 35;
  static opensOnly = true;
  static defaultEnabled = true;
  static ownThings = true;
  static actions = {
    box: ["rpc:MachinesComponentRpc.listBoxes", "rpc:MachinesComponentRpc.startBox", "rpc:MachinesComponentRpc.stopBox", "rpc:MachinesComponentRpc.configureBox"],
    vm: ["rpc:MachinesComponentRpc.get", "rpc:MachinesComponentRpc.start", "rpc:MachinesComponentRpc.stop", "rpc:MachinesComponentRpc.restart", "rpc:MachinesComponentRpc.updateHardware", "rpc:MachinesComponentRpc.exec"],
    container: ["rpc:MachinesComponentRpc.get", "rpc:MachinesComponentRpc.start", "rpc:MachinesComponentRpc.stop", "rpc:MachinesComponentRpc.exec", "rpc:MachinesComponentRpc.delete"],
    environment: ["rpc:MachinesEnvironmentRpc.get", "rpc:MachinesEnvironmentRpc.delete"],
  };

  async search(query, context = {}) {
    const q = query.trim().toLowerCase();
    if (!q || q.length < 2) return [];

    // The Machines service the RPCs use; the session runs as its user, so that uid is the owner.
    // (this used to call methods the service does not have, so no machine was found.)
    const machinesService = await this.appService("org.appmage.Machines", "MachinesService");
    if (!machinesService) return [];
    const uid = process.getuid?.();

    const results = [];

    // 1. Quick creation actions
    if ("new virtual machine".includes(q) || "create vm".includes(q) || "new vm".includes(q)) {
      results.push(this.createResult({
        id: "action:new-vm",
        title: "New Virtual Machine",
        subtitle: "Create a new AppMageOS, Ubuntu, Fedora, or Arch Linux VM",
        icon: "bi bi-display",
        category: "Machines & Containers",
        badge: "Create",
        score: 600,
        actions: [{ id: "new-vm", label: "Create Virtual Machine", icon: "bi bi-plus-lg" }],
        opens: false,
        payload: { action: "new-vm" }
      }));
    }

    if ("new container".includes(q) || "create container".includes(q) || "new pod".includes(q)) {
      results.push(this.createResult({
        id: "action:new-container",
        title: "New Container",
        subtitle: "Run a container from Docker Hub, Quay, or local images",
        icon: "bi bi-box-seam",
        category: "Machines & Containers",
        badge: "Create",
        score: 590,
        actions: [{ id: "new-container", label: "Create Container", icon: "bi bi-plus-lg" }],
        opens: false,
        payload: { action: "new-container" }
      }));
    }

    // 2 and 3. VMs, containers and environments by name. The saved list only (names and ids, kept in
    // memory until Machines writes again): asking the engines for live state on every keystroke
    // would be slow and can wake the Incus daemon. State is read with the Machines commands.
    const store = machinesService.componentManager?.metadataStore;
    const saved = store ? await this.cached(store.changes || 0, async () => ({
      components: await store.listComponents("user", uid),
      environments: await store.listEnvironments("user", uid),
    })) : { components: [], environments: [] };
    const named = (name) => context.mention ? OmniSearchProvider.nameScore(OmniSearchProvider.nameWords(q, [], { mention: true }), name, { mention: true }) : name.includes(q);
    for (const comp of saved.components) {
      const name = (comp.name || "").toLowerCase();
      if (!named(name)) continue;
      if (comp.box) {
        const icon = "bi bi-" + machinesService.boxManager.icon(comp);
        results.push(this.createResult({
          id: "box:" + comp.id, title: comp.name, subtitle: "Box · " + comp.box.profile,
          icon, category: "Machines & Containers", badge: "Box",
          score: name === q ? 500 : name.startsWith(q) ? 450 : 350,
          actions: [{ id: "open-box", label: "Open in Machines", icon }],
          ref: { kind: "box", app: "org.appmage.Machines", id: comp.id },
          payload: { type: "box", componentId: comp.id }
        }));
        continue;
      }
      const isVm = comp.runtimeType === "incus-vm";
      const typeLabel = isVm ? "Virtual Machine" : (comp.runtimeType === "incus-container" ? "System Container" : "Container");
      results.push(this.createResult({
        id: `comp:${comp.id}`, title: comp.name, subtitle: typeLabel,
        icon: isVm ? "bi bi-display" : "bi bi-box-seam", category: "Machines & Containers", badge: isVm ? "VM" : "Container",
        score: name === q ? 500 : (name.startsWith(q) ? 450 : 350),
        actions: [{ id: isVm ? "open-console" : "open-terminal", label: isVm ? "Open Console" : "Open Terminal", icon: isVm ? "bi bi-display" : "bi bi-terminal" }],
        ref: { kind: isVm ? "vm" : "container", app: "org.appmage.Machines", id: comp.id },
        payload: { type: "component", componentId: comp.id, isVm, workloadId: comp.workloadId, environmentId: comp.environmentId },
      }));
    }
    for (const env of saved.environments) {
      const name = (env.name || "").toLowerCase();
      if (!named(name)) continue;
      results.push(this.createResult({
        id: `env:${env.id}`, title: env.name, subtitle: `Environment • ${env.description || "Workspace"}`,
        icon: "bi bi-folder2", category: "Machines & Containers", badge: "Env", score: name === q ? 480 : 320,
        actions: [{ id: "open-env", label: "Open Environment", icon: "bi bi-folder2-open" }],
        ref: { kind: "environment", app: "org.appmage.Machines", id: env.id },
        payload: { type: "environment", environmentId: env.id },
      }));
    }

    return results;
  }

  async execute(item, actionId = "default") {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    if (!registry) throw new Error("DesktopAppRegistryService not available");

    const payload = item.payload || {};
    if (payload.type === "box") return registry.launchApp("org.appmage.Machines", { tab: "boxes/" + payload.componentId });
    return registry.launchApp("org.appmage.Machines", {
      intent: {
        action: actionId === "default" ? (payload.action || "open") : actionId,
        ...payload
      }
    });
  }
}
