import { probeDownloadBytes } from "../TaskRunnerService.js";
import { AppProvider, catalogSize, taskOptions } from "./AppProvider.js";
import { assertReady } from "./AutomaticUpdates.js";
import { launchBoxWindow } from "../BoxLaunch.js";
import fs from "node:fs";
import path from "node:path";

/** The common Android and Wine installer journey. Each owns its native execution. */
export class BoxAppProvider extends AppProvider {
  get services() { return ["org.appmage.Machines::MachinesService"]; }
  // These providers share a single default Box per profile, even before it exists.
  get operationGroup() { return "box:" + this.definition.profile; }

  get stagingDirectory() { return path.join(this.userEnv.XDG_DATA_HOME, "appmage-boxes/downloads"); }

  async initialize() {
    // A process exit can skip finally. Only reclaim this provider's private
    // installers for jobs which Task Runner has already settled.
    const names = await fs.promises.readdir(this.stagingDirectory).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    if (!names.length) return;
    const runner = await this.appServer.getService("TaskRunnerService");
    for (const name of names) {
      if (!name.endsWith(this.suffix)) continue;
      const id = name.slice(0, -this.suffix.length);
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) continue;
      const task = runner.getTask(id);
      if (!task) continue;
      if (task.providerId !== this.definition.id || !["app-install", "app-update"].includes(task.type) ||
          !["failed", "cancelled", "completed"].includes(task.status)) continue;
      await this.removeInstaller(path.join(this.stagingDirectory, name));
    }
  }

  async removeInstaller(archive) {
    await fs.promises.rm(archive, { force: true }).catch(error => this.center.log.warn("Installer cleanup failed", error));
  }

  async target(destination) {
    const boxes = await this.center.boxes();
    const profile = this.definition.profile;
    const target = await boxes.find(destination || profile);
    if (target?.box.pending) throw boxes.pendingError(target);
    if ((destination && !target) || (target && target.box.profile !== profile)) throw new Error("Incompatible Box destination");
    return { boxes, target, profile };
  }

  async installer(id, { boxes, target, profile }) {
    const app = await this.details(id);
    if (!app?.url || !/^[a-f0-9]{64}$/i.test(app.sha256)) throw new Error("No verified installer available");
    const downloadBytes = catalogSize(app.downloadBytes) || catalogSize(app.sizeBytes) || await probeDownloadBytes(app.url);
    const capacity = await boxes.provider(profile).preflight({
      data: this.userEnv.XDG_DATA_HOME, download: downloadBytes, variant: target?.box.variant });
    return { app: { ...app, downloadBytes }, capacity };
  }

  async plan(id, { destination }) {
    const selection = await this.target(destination);
    const { app, capacity } = await this.installer(id, selection);
    const { target, profile, boxes } = selection;
    return boxes.installationPlan(target, profile, capacity, app.downloadBytes);
  }

  async updates() {
    const current = new Map((await this.installed({ includeVersions: true })).map(app => [app.id, app]));
    if (!current.size) return [];
    return (await this.currentCatalog()).filter(app => current.has(app.id) && this.newer(app, current.get(app.id)))
      .map(app => ({ ...app, installed: true, updateAvailable: true, installedVersion: current.get(app.id).version }));
  }

  async launch(appId, options) {
    const record = (await this.center.readState())[this.collection]?.[appId];
    return launchBoxWindow(this.appServer, this.definition.id, appId, record?.name || appId,
      () => this.open(appId, options, record));
  }

  async run(operation, appId, { destination, ...options } = {}) {
    if (!appId) throw new Error("Select an application");
    return this.task(operation, appId, async (task, runner) => {
      const selection = await this.target(destination);
      const { target } = selection;
      const previous = (await this.center.readState())[this.collection]?.[appId];
      if (operation === "install" && previous) throw new Error("Application already installed");
      if (operation !== "install" && (!previous || previous.boxId !== target?.id)) throw new Error("Box installation changed");
      if (operation === "uninstall") return this.remove(previous);
      return selection.boxes.withCapacity(() => this.install(task, runner, appId, previous, selection, options.automatic));
    }, taskOptions(options));
  }

  async install(task, runner, appId, previous, selection, automatic) {
    const { target, profile } = selection;
    const { app, capacity } = await this.installer(appId, selection);
    if (automatic) assertReady(await this.automatic(app));
    const dir = this.stagingDirectory;
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const archive = path.join(dir, task.id + this.suffix);
    const report = (message, phase) => {
      task.metadata.indeterminate = true;
      Object.assign(task, { message, phase, progress: 0 });
      runner.updateTask(task, {});
    };
    try {
      const digest = await runner.download(task, app.url, archive, {
        message: "Downloading " + app.name, expectedBytes: app.downloadBytes, maxBytes: capacity?.installerBytes
      });
      report("Verifying " + app.name, "verify");
      if (digest !== app.sha256.toLowerCase()) throw new Error("Installer checksum mismatch");
      report(target ? "Starting " + target.name : "Preparing " + profile, "setup");
      await this.apply(app, archive, previous, report, target?.id, value => runner.reportRuntimeTransfer(task, value), task.id);
    } finally {
      await this.removeInstaller(archive);
    }
  }
}
