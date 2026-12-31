import { notYet as notYetFor } from "./AutomaticUpdates.js";
import { setDownloadProgress } from "../TaskRunnerService.js";

/** One source owns its catalog, installed records, update policy and execution.
 * Only installed() may feed the launcher. It must be passive and offline.
 * An absent action is unsupported. Providers never fall back to a host shell.
 */
const CANCEL_WAIT_MS = 5000;
const cancelledError = () => Object.assign(new Error("Application operation cancelled"), { code: "CANCELLED" });

/** How App Center's own look at updates starts a change (AutomaticUpdates.js), and nothing else of the caller's options. */
export const taskOptions = ({ automatic = false, waitForResult = false } = {}) => ({ automatic, waitForResult });
export const inUse = name => Object.assign(new Error(`${name} is in use`), { code: "APP_IN_USE" });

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

  /** Whether one of the app's windows is open. Not knowing counts as open: an app is never changed under the person. */
  async windowOpen({ id, nativeAppIds = [] }) {
    const ids = new Set([id, ...nativeAppIds].map(name => String(name).toLowerCase()));
    try {
      const windows = await (await this.appServer.getService("DesktopWindowService")).listWindows();
      return windows.some(win => [win.appId, win.nativeAppId].some(name => name && ids.has(String(name).toLowerCase())));
    } catch (error) {
      this.center.log.warn("The open windows could not be read", { error: error.message });
      return true;
    }
  }

  /** The catalog to compare installed apps with. One that can't be read is no answer, never "no updates". */
  async currentCatalog() {
    const rows = await this.browse();
    if (rows._providerError) throw new Error(rows._providerError);
    return rows;
  }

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
    // While only bytes are fetched, stopping at the next report leaves nothing behind. Later steps finish on their own.
    const cancel = () => {
      task.cancelRequested = true;
      return new Promise(resolve => { task.onSettled = resolve; setTimeout(resolve, CANCEL_WAIT_MS).unref?.(); });
    };
    return (phase, downloadedBytes, totalBytes) => {
      if (task.cancelRequested) throw cancelledError();
      if (phase === "download") task.onCancel ||= cancel;
      else if (task.onCancel === cancel) task.onCancel = null;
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

  async task(operation, appId, execute, { waitForResult = false, automatic = false } = {}) {
    const provider = this.definition.id;
    if (!["install", "uninstall", "update"].includes(operation)) throw new Error("Unknown application operation");
    const runner = await this.appServer.getService("TaskRunnerService");
    const key = provider + ":" + (appId || "all");
    const active = this.center.activeInstalls ||= new Map();
    if (active.has(key)) throw new Error("Application operation already in progress");
    const label = { install: "Installing", update: "Updating", uninstall: "Removing" }[operation];
    const task = runner.createTask("app-" + operation, label + " " + (appId || provider));
    Object.assign(task, { appId, providerId: provider, progress: 0 });
    task.metadata = { ...task.metadata, indeterminate: true, ...(automatic ? { automatic } : {}) };
    active.set(key, task.id);
    const release = () => active.delete(key);
    // Interactive RPCs need the final result and permission details. Keep
    // those in memory only, separate from the public task summary.
    let finish;
    const completion = waitForResult && new Promise(resolve => { finish = resolve; });
    this.center.enqueueOperation(task, runner, async () => {
      let result, failure, notYet = false;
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
        // Asked to stop, and it stopped. Only a version that could not be put back is still a failure.
        // Nobody asked for this update, so finding out that it isn't its moment is not a failure to show.
        notYet = automatic && Boolean(notYetFor(error));
        if (notYet) {
          runner.markCancelled(task);
          task.message = "Not updated now. App Center says why.";
          return;
        }
        if (task.cancelRequested && error.code !== "UPDATE_NOT_UNDONE") return void runner.markCancelled(task);
        task.status = "failed";
        task.error = error.stderr?.trim() || error.message;
        task.code = error.code || null;
        // The window explains a failure by its code. It travels in the metadata: a job record with a new field could not be
        // read by an earlier version after a rollback.
        if (error.code) task.metadata = { ...task.metadata, problemCode: String(error.code) };
        if (error.added) task.added = error.added;
        task.message = error.message;
      } finally {
        if (task.metadata) task.metadata.indeterminate = false;
        task.onCancel = null;
        release();
        task.onSettled?.();
        task.endTime = Date.now();
        runner.updateTask(task, {});
        runner.broadcastTasks();
        finish?.({ result, failure: task.status === "cancelled" && !notYet ? cancelledError() : failure });
      }
    }, () => {
      release();
      finish?.({ failure: cancelledError() });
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
