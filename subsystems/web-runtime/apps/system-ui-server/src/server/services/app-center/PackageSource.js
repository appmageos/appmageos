import { launchBoxWindow } from "../BoxLaunch.js";
import { AppProvider, formatCatalogSize } from "./AppProvider.js";

const definition = (id, name, icon) => ({
  id, name, icon, runtimeType: id, boxTarget: true, executable: "podman",
  explicitCatalog: true, transactionPlan: true
});

/** Native package metadata is owned by Machines. Never start a Box on inventory reads. */
class PackageSource extends AppProvider {
  get services() { return ["org.appmage.Machines::MachinesService"]; }
  async destinations(appId) {
    const boxes = await this.center.boxes();
    const profile = this.definition.id;
    const existing = boxes.installedPackages(profile).filter(app => app.name === appId);
    const matching = (await boxes.list()).filter(item => item.profile === profile);
    const choices = matching.filter(box => !box.pending && !existing.some(app => app.boxId === box.id))
      .map(({ id, name }) => ({ id, name }));
    if (!matching.some(box => box.name === profile)) choices.push({ id: "", name: this.definition.name });
    return choices;
  }

  async browse(query = "", _resolve = false, publish) {
    const { id: provider, icon } = this.definition;
    const boxes = await this.center.boxes();
    let snapshot;
    const [rows, installed, choices] = await Promise.all([
      boxes.searchPackages(provider, query, 500, data => { snapshot = data; },
        publish && ((id, phase) => this.appServer?.io?.emit("app-center-content-changed", { catalog: id, phase }))),
      this.installed(), this.destinations()
    ]).catch(async error => {
      if (error.code === "BOX_BASE_MISSING") {
        error.catalogSetup = await boxes.catalogSetup(provider);
      }
      throw error;
    });
    if (snapshot) publish?.({ ...snapshot, installed: installed.map(app => app.packageName) });
    const needle = query.trim().toLowerCase();
    return rows.flatMap(({ name, version, section, description, reason, stale }) => {
      const copies = installed.filter(app => app.packageName === name);
      const rank = name === needle ? 1 : name.startsWith(needle) ? 2 : 10;
      const common = { provider, runtimeType: provider, icon, description, rank, stale,
        categories: this.center.inferCategories([name, section, description].join(" ")) };
      const results = copies.map(app => ({ ...common, ...app }));
      if (!copies.length || choices.some(choice => !copies.some(app => choice.id === app.boxId))) {
        results.push({ ...common, id: name, name, version, available: !reason, reason, installed: false });
      }
      return results;
    });
  }

  async installed() {
    const { id: provider, icon } = this.definition;
    const boxes = await this.center.boxes();
    return boxes.installedPackages(provider).map(item => ({
      ...item, provider, runtimeType: provider, icon, id: item.name + "@" + item.boxId,
      name: item.name + " · " + item.boxName, packageName: item.name,
      displayRequest: item.boxName === provider && item.graphical && item.desktop && !item.display
        ? { boxId: item.boxId, name: this.definition.name } : undefined,
      installed: true, available: true, nativeAppIds: item.display ? item.desktop?.nativeIds : undefined,
      launchable: item.graphical ? Boolean(item.display && item.desktop) : item.commands.includes("/usr/bin/" + item.name),
      categories: this.center.inferCategories(item.name)
    }));
  }

  async details(id) {
    if (id.includes("@")) return (await this.installed()).find(row => row.id === id);
    return super.details(id);
  }

  async updates() {
    const installed = await this.installed();
    if (!installed.length) return [];
    const boxes = await this.center.boxes();
    const rows = await boxes.searchPackages(this.definition.id, installed.map(item => item.packageName));
    if (rows.some(row => row.stale)) this.center.noteCatalogFallback?.({ savedCopy: true, network: false });
    const available = new Map(rows.map(row => [row.name, row]));
    const updates = [];
    for (const item of installed) {
      const candidate = available.get(item.packageName);
      if (candidate?.name !== item.packageName || candidate.stale || candidate.reason ||
          !boxes.isPackageUpgrade(this.definition.id, item.version, candidate.version)) continue;
      updates.push({ ...item, installedVersion: item.version, version: candidate.version, updateAvailable: true });
    }
    return updates;
  }

  async selection(id, operation, destination) {
    if (!id) throw new Error("Select a package");
    const profile = this.definition.id;
    const boxes = await this.center.boxes();
    const [name, owner, extra] = id.split("@");
    if (!name || extra !== undefined || (owner !== undefined && (!owner || operation === "install"))) throw new Error("Invalid package selection");
    if (operation !== "uninstall" && owner) await this.center.assertCatalogAllowed(profile, name);
    const box = await boxes.find(destination || owner || profile);
    if (!box && !destination && !owner && operation === "install") {
      return { boxes, key: profile, request: { profile, name, operation } };
    }
    if (!box || box.box.profile !== profile || box.box.pending || (owner && box.id !== owner)) {
      throw new Error("Choose a compatible Box in Machines");
    }
    return { boxes, key: box.id, request: { profile, name, operation } };
  }

  async plan(id, { destination, operation = "install" }) {
    const { boxes, key, request } = await this.selection(id, operation, destination);
    try {
      const plan = await boxes.changePackage(key, request);
      return { ...plan, size: formatCatalogSize(plan.downloadBytes) };
    } catch (error) {
      // Cached discovery can outlive the base. Setup never authorizes the
      // package transaction, which must be resolved against the new Box.
      if (error.code !== "BOX_BASE_MISSING" || operation !== "install" || destination || key !== request.profile || !await this.available()) throw error;
      return { actions: [], executable: false, catalogSetup: await boxes.catalogSetup(request.profile) };
    }
  }

  async run(operation, id, { destination, approved } = {}) {
    const review = "Review the package transaction first with app plan for the same Box and --operation " + operation;
    if (!/^[a-f0-9]{64}$/.test(approved || "")) throw new Error(review);
    const { boxes, key, request } = await this.selection(id, operation, destination);
    return this.task(operation, id, async (task, runner) => {
      const controller = new AbortController();
      const { signal } = controller;
      task.onCancel = () => controller.abort();
      const transfer = this.transferReporter(task, runner, request.name, operation);
      const onWait = message => {
        if (!signal.aborted) runner.updateTask(task, { phase: message ? "waiting-for-box" : "verify", message: message || "Checking " + request.name });
      };
      let changed;
      try {
        onWait(null);
        changed = await boxes.changePackage(key, { ...request, approved, signal, onWait,
          report: (phase, ...bytes) => {
            if (signal.aborted) return;
            if (phase === "install") task.onCancel = null;
            transfer(phase, ...bytes);
          } }, task.id);
      } catch (error) {
        if (error.code === "BOX_PLAN_CHANGED") error.message += " " + review;
        throw error;
      } finally {
        task.onCancel = null;
      }
      if (operation === "install" && changed?.packages?.[request.name]) {
        task.metadata.installedId = request.name + "@" + changed.id;
      }
    });
  }

  async launch(id) {
    const app = (await this.installed()).find(item => item.id === id);
    if (!app?.launchable) throw new Error("No installed package command");
    if (app.graphical) {
      const boxes = await this.center.boxes();
      return launchBoxWindow(this.appServer, this.definition.id, id, app.name,
        () => boxes.launchPackage(app.boxId, this.definition.id, app.packageName));
    }
    const terminal = await this.appServer.getService("PtySessionService");
    return terminal.openBoxTab(app.boxId, app.packageName, app.name, this);
  }

  async cliArguments(name, _interactive, _account, id) {
    return (await this.center.boxes()).packageArgs(id, this.definition.id, name);
  }
}

export class UbuntuSource extends PackageSource {
  static definition = definition("ubuntu", "Ubuntu", "ubuntu");
}
export class ArchSource extends PackageSource {
  static definition = definition("arch", "Arch Linux", "box");
}
