import { setDownloadProgress } from "../TaskRunnerService.js";

/** One source owns its catalog, installed records, update policy and execution.
 * Only installed() may feed the launcher. It must be passive and offline.
 * An absent action is unsupported. Providers never fall back to a host shell.
 */
export class AppProvider {
  constructor(center) { this.center = center; }
  get definition() { return this.constructor.definition; }
  get formats() {
    const { runtimeType, formatName, name, icon, additionalFormats = [] } = this.definition;
    return [{ id: runtimeType, name: formatName || name, icon }, ...additionalFormats];
  }
  get appServer() { return this.center.appServer; }
  /** Services an install, update or removal needs besides the Task Runner. */
  get services() { return []; }
  get userEnv() { return this.center.userEnv; }

  async available() {
    const { executable } = this.definition;
    return !executable || this.center.commandExists(executable);
  }

  async details(id) {
    return (await this.browse(id, true)).find(item => item.id === id);
  }

  async updates() { return []; }

  async plan(_id, { destination }) {
    if (destination) throw new Error("This provider does not support a Box destination");
    return { actions: [] };
  }

  async launchRegistered(id, options = {}) {
    const registry = await this.appServer.getService("DesktopAppRegistryService");
    const target = (await registry.getApps()).find(item => item.id === id);
    if (!target || target.launchMode === "provider") throw new Error("Application has no registered desktop target");
    await registry.launchApp(id, options);
    return { success: true, provider: this.definition.id, appId: id };
  }

  transferReporter(task, runner, name, operation) {
    let nextProgressAt = 0;
    return (phase, downloadedBytes, totalBytes) => {
      if (phase === "download") {
        const now = performance.now();
        if (downloadedBytes > 0 && downloadedBytes !== totalBytes && now < nextProgressAt) return;
        nextProgressAt = now + 100;
        setDownloadProgress(task, downloadedBytes, totalBytes, "Downloading " + name);
      } else {
        const verb = phase === "setup" ? "Preparing " : phase === "verify" ? "Verifying " : operation === "uninstall" ? "Removing " : "Installing ";
        task.metadata.indeterminate = true;
        Object.assign(task, { phase, message: verb + name, progress: 0 });
      }
      runner.updateTask(task, {});
    };
  }

  async task(operation, appId, execute, { waitForResult = false } = {}) {
    const provider = this.definition.id;
    if (!["install", "uninstall", "update"].includes(operation)) throw new Error("Unknown application operation");
    const runner = await this.appServer.getService("TaskRunnerService");
    const key = provider + ":" + (appId || "all");
    const active = this.center.activeInstalls ||= new Map();
    if (active.has(key)) throw new Error("Application operation already in progress");
    const label = { install: "Installing", update: "Updating", uninstall: "Removing" }[operation];
    const task = runner.createTask("app-" + operation, label + " " + (appId || provider));
    Object.assign(task, { appId, providerId: provider, progress: 0 });
    task.metadata = { ...task.metadata, indeterminate: true };
    active.set(key, task.id);
    const release = () => active.delete(key);
    // Interactive RPCs need the final result and permission details. Keep
    // those in memory only, separate from the public task summary.
    let finish;
    const completion = waitForResult && new Promise(resolve => { finish = resolve; });
    const cancelled = () => Object.assign(new Error("Application operation cancelled"), { code: "CANCELLED" });
    this.center.enqueueOperation(task, runner, async () => {
      let result, failure;
      try {
        // Before the work begins, so nothing is half done when a service is still starting.
        for (const name of this.services) await this.appServer.getService(name);
        if (task.status === "cancelled") return;
        result = await execute(task, runner);
        if (!["failed", "cancelled"].includes(task.status)) {
          task.status = "running";
          task.message = "Refreshing installed applications";
          runner.updateTask(task, {});
          if (this.definition.launcher !== false) await this.center.inventoryChanged(provider);
          Object.assign(task, { status: "completed", progress: 100, message: (appId || provider) + " · " + operation + " complete" });
        }
      } catch (error) {
        failure = error;
        if (task.status === "cancelled") return;
        task.status = "failed";
        task.error = error.stderr?.trim() || error.message;
        task.code = error.code || null;
        if (error.added) task.added = error.added;
        task.message = error.message;
      } finally {
        if (task.metadata) task.metadata.indeterminate = false;
        release();
        task.endTime = Date.now();
        runner.updateTask(task, {});
        runner.broadcastTasks();
        finish?.({ result, failure: task.status === "cancelled" ? cancelled() : failure });
      }
    }, () => {
      release();
      finish?.({ failure: cancelled() });
    }, this.operationGroup);
    if (completion) {
      const { result, failure } = await completion;
      if (failure) throw failure;
      return result;
    }
    return { success: true, provider, appId, taskId: task.id };
  }
}

export function catalogSize(value) {
  const size = Number(value);
  return Number.isSafeInteger(size) && size > 0 ? size : null;
}

export function formatCatalogSize(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return null;
  if (n < 1024 ** 2) return Math.ceil(n / 1024) + " KB";
  const gb = n / 1024 ** 3;
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${(n / 1024 ** 2).toFixed(0)} MB`;
}
