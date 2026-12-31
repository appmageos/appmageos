import { contractError } from "@appmage/app-sdk";
import { canLaunchCatalogRecord } from "./AppCenterState.js";

export const VIEWS = ["discover", "manage", "creations"];
export const OPERATIONS = ["install", "uninstall", "update"];
export const CONTAINER_ACTIONS = ["start", "stop"];
const ROW_LIMIT = 100;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const text = (value, max) => (value == null ? "" : String(value).slice(0, max));
// An installed package can include '@' and its Box UUID.
export const APP_ID_LIMIT = 165;
const TERMINAL = ["completed", "failed", "cancelled"];

/**
 * App Center operation/selection model: shared validation for tabs, search, filters, cards,
 * install/remove/update/launch buttons, repository form and container controls all call these methods through the shared command
 * executor, as does the agent contract. It wraps the live window and delegates to its existing catalog, details and task code, so
 * there is one implementation. It never prompts for administrator approval: an operation that needs an unlock the human has not
 * given fails closed (ELEVATION_REQUIRED).
 */
export class AppCenterModel {
  constructor({ app, isLive = () => true }) {
    this.app = app;
    this.isLive = isLive;
    this.listeners = new Set();
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }
  dispose() { this.listeners.clear(); }

  get alive() { return this.isLive() && !this.app.destroyed; }
  get ready() { return this.alive && Boolean(this.app.workspaceHost?.querySelector?.(".ac-grid")); }
  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The App Center window changed or was closed");
    if (!this.ready) throw contractError("TARGET_NOT_READY", "App Center is still starting");
    return this.app;
  }

  /** Records of the current view: the catalog in Discover, updates then installed apps in Manage. */
  records() {
    const apps = this.app.apps;
    if (Array.isArray(apps)) return apps;
    return [...(apps?.updates || []), ...(apps?.installed || [])];
  }

  find(provider, id, { required = true } = {}) {
    const record = this.records().find(item => item.id === id && (!provider || item.provider === provider));
    if (!record && required) throw contractError("TARGET_NOT_FOUND", "That application is not in the current view; set the view, search or filters so it is listed first");
    if (required && record && this.app.awaitingInventory?.has(this.taskFor(record)?.id)) {
      throw contractError("TARGET_NOT_READY", "App Center is refreshing this application's installed state");
    }
    return record || null;
  }

  tasks() { return (this.app.activeTasks || []).filter(task => task && task.id); }
  taskFor(record) { return this.app.taskForApp?.(record) || null; }

  snapshot() {
    if (!this.alive || !this.ready) return { ready: false, view: null, filters: {}, busy: false, status: null, counts: {}, detail: null, repositoriesOpen: false, tasks: { active: 0 }, elevated: false };
    const app = this.app;
    const modal = app.workspaceHost.querySelector(".ac-modal-backdrop");
    const manage = app.view === "manage";
    const status = app.workspaceHost.querySelector(".ac-status");
    return {
      ready: true,
      view: VIEWS.includes(app.view) ? app.view : null,
      filters: manage
        ? { query: text(app.manageQuery, 256), format: text(app.manageProvider, 64), category: text(app.manageCategory, 64) }
        : { query: text(app.discoverQuery, 256), contentType: text(app.discoverContentType, 32), format: text(app.discoverType, 64), category: text(app.discoverCategory, 64) },
      busy: app.busy === true,
      status: status?.textContent ? { text: text(status.textContent, 200), error: status.classList?.contains?.("error") === true } : null,
      counts: {
        providers: (app.state?.providers || []).length, repositories: (app.state?.repositories || []).length,
        listed: this.records().length, total: manage ? null : Math.max(app.catalogTotal || 0, this.records().length), checkingUpdates: manage && app.checkingUpdates === true, updates: manage ? (app.apps?.updates || []).length : null, updatesUnchecked: manage ? (app.uncheckedUpdates || []).map(source => text(source.provider, 64)) : null, installed: manage ? (app.apps?.installed || []).length : null
      },
      detail: modal?.querySelector?.(".app-details-modal") ? { open: true, id: text(modal.querySelector(".ac-details-action, .ac-details-launch, [data-id]")?.dataset?.id, APP_ID_LIMIT) || null } : { open: false, id: null },
      linkedApp: app.linkedApp ? { provider: text(app.linkedApp.provider, 64), id: text(app.linkedApp.id, APP_ID_LIMIT), problem: app.linkedApp.problem, reason: text(app.linkedAppText(), 300) } : null,
      repositoriesOpen: Boolean(modal?.querySelector?.(".ac-repo-form")),
      tasks: { active: this.tasks().filter(task => ["pending", "running", "paused"].includes(task.status)).length },
      setup: app.view === "discover" && app.catalogSetup ? { profile: text(app.catalogSetup.box?.profile, 32), active: app.catalogSetupActive(app.catalogSetup.box?.profile) } : null,
      automaticUpdates: app.automaticUpdates?.state ? { enabled: app.automaticUpdates.state.enabled, waitingFor: app.automaticUpdates.state.waitingFor, off: app.automaticUpdates.state.off.length } : null,
      elevated: Boolean((app.elevationTokens?.held || app.elevationTokens?.get)?.call(app.elevationTokens, "app.install"))
    };
  }

  row(record) {
    const task = this.taskFor(record);
    return {
      provider: text(record.provider, 64), id: text(record.id, APP_ID_LIMIT), name: text(record.name || record.id, 128), version: text(record.version, 192) || null,
      contentType: text(record.contentType || "app", 32), runtimeType: text(record.runtimeType, 32) || null, categories: (record.categories || []).slice(0, 5).map(item => text(item, 48)),
      installed: record.installed === true, updateAvailable: record.updateAvailable === true, builtIn: this.app.isBuiltIn?.(record) === true, hidden: record.hidden === true,
      ...(record.installed && record.displayRequest ? { displayOff: true } : {}),
      ...(record.notice ? { notice: text(record.notice, 300) } : {}),
      canInstall: this.app.canInstall(record), canRemove: this.app.canRemove?.(record) === true,
      canLaunch: canLaunchCatalogRecord(record), running: record.running === true ? true : null,
      task: task ? { id: text(task.id, 64), status: text(task.status, 16), progress: Math.max(0, Math.min(100, Number(task.progress) || 0)), type: text(task.type, 32) } : null
    };
  }

  list({ query = "", limit = 25, offset = 0, section } = {}) {
    this.live();
    const needle = String(query).toLowerCase();
    let records = this.records();
    if (section && this.app.view === "manage") records = section === "updates" ? (this.app.apps.updates || []) : (this.app.apps.installed || []);
    const rows = records.filter(record => !needle || `${record.name || ""} ${record.id}`.toLowerCase().includes(needle));
    const page = rows.slice(offset, offset + Math.min(limit, ROW_LIMIT));
    return { total: rows.length, offset, rows: page.map(record => this.row(record)), truncated: rows.length > offset + page.length };
  }

  taskList() {
    return this.tasks().slice(0, 50).map(task => ({
      id: text(task.id, 64), appId: text(task.appId, APP_ID_LIMIT), provider: text(task.providerId, 64) || null, type: text(task.type, 32), status: text(task.status, 16),
      progress: Math.max(0, Math.min(100, Number(task.progress) || 0)), phase: text(task.phase, 48) || null, error: task.error ? text(task.error, 160) : null,
      problem: task.metadata?.problemCode ? text(task.metadata.problemCode, 48) : null, cancellable: task.cancellable === true
    }));
  }

  repositoryList() {
    return (this.app.state?.repositories || []).slice(0, 50).map(repo => ({ provider: text(repo.provider, 64), id: text(repo.id, 64), name: text(repo.name || repo.id, 128), url: text(repo.url, 256), enabled: repo.enabled !== false }));
  }

  /** The catalog loader ignores a request while another is running and reschedules itself, so wait for it to be idle. */
  async settled(timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!this.app.busy) return;
      if (Date.now() >= deadline) throw contractError("COMMAND_TIMEOUT", "The catalog did not finish loading");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  // ---- navigation and catalog -----------------------------------------------------------------------------------------------------
  async setView({ view }) {
    const app = this.live();
    await this.settled();
    await app.changeView(view);
    await this.settled();
    this.notify();
    return { view: app.view };
  }

  selectValues(selector) {
    return [...(this.app.workspaceHost.querySelector(selector)?.options || [])].map(option => option.value);
  }

  async setQuery({ query }) {
    const app = this.live();
    await this.settled();
    if (app.view === "creations") throw contractError("CONTROL_NOT_ACTIONABLE", "My creations has no search; switch to Discover or Library first");
    if (app.view === "discover") app.discoverQuery = query; else app.manageQuery = query;
    // The search box in the title bar shows the query.
    app.titlebar?.sync?.();
    await app.loadApps({ preserve: true });
    await this.settled();
    this.notify();
    return { query, listed: this.records().length };
  }

  async setFilters(input) {
    const app = this.live();
    const manage = app.view === "manage";
    if (input.contentType !== undefined && manage) throw contractError("CONTROL_NOT_ACTIONABLE", "The content type filter exists only in the Discover view");
    const checks = [["contentType", ".ac-content-select"], ["format", ".ac-format-select"], ["category", ".ac-category"]];
    for (const [key, selector] of checks) {
      if (input[key] === undefined) continue;
      const allowed = this.selectValues(selector);
      if (!allowed.includes(input[key])) throw contractError("TARGET_NOT_FOUND", `${key} must be one of: ${allowed.slice(0, 60).join(", ")}`);
    }
    await this.settled();
    app.renderViewLoading?.(manage ? "Loading installed applications..." : "Loading catalog...", input.format);
    if (input.contentType !== undefined) app.discoverContentType = input.contentType;
    if (input.format !== undefined) { if (manage) app.manageProvider = input.format; else app.discoverType = input.format; }
    if (input.category !== undefined) { if (manage) app.manageCategory = input.category; else app.discoverCategory = input.category; }
    for (const [key, selector] of checks) {
      const select = app.workspaceHost.querySelector(selector);
      if (select && input[key] !== undefined) select.value = input[key];
    }
    await app.loadApps({ preserve: true });
    await this.settled();
    this.notify();
    return { filters: this.snapshot().filters, listed: this.records().length };
  }

  async refresh() {
    const app = this.live();
    const before = app.state;
    await this.settled();
    await app.refresh();
    await this.settled();
    this.notify();
    return { replaced: app.state !== before, providers: (app.state?.providers || []).length };
  }

  // ---- details --------------------------------------------------------------------------------------------------------------------
  async openDetails({ provider, id }) {
    const app = this.live();
    const record = this.find(provider, id);
    await app.showAppDetails(record);
    this.notify();
    return { provider: record.provider, id: record.id };
  }

  closeDetails() {
    const app = this.live();
    const modal = app.workspaceHost.querySelector(".ac-modal-backdrop");
    if (!modal) throw contractError("CONTROL_NOT_ACTIONABLE", "No App Center dialog is open");
    modal.remove();
    this.notify();
    return { closed: true };
  }

  // ---- changes that touch the system: each needs confirm:true; only an agent's prompts for approval --------------------------------
  requireConfirm(confirm) {
    if (confirm !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "This changes the system: pass confirm:true after the user approves");
  }

  /** The person's unlocked App Center is for the person: an agent asks for an approval of its own, which the person sees and answers. */
  async requireElevation(record, scope) {
    if (this.app.requiresElevation(record.provider) && !this.app.elevationTokens?.get?.(scope)) {
      if (this.app.elevationTokens?.agentActs) return void await this.app.ensureElevated(scope);
      throw contractError("ELEVATION_REQUIRED", "Unlock App Center before making this system change.");
    }
  }

  async change({ operation, provider, id, repository, box, approved, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const record = this.find(provider, id);
    if (this.taskFor(record) && ["pending", "running", "paused"].includes(this.taskFor(record).status)) throw contractError("CONTROL_NOT_ACTIONABLE", "An operation for this application is already running");
    if (operation === "install") {
      if (record.installed || app.isBuiltIn(record)) throw contractError("CONTROL_NOT_ACTIONABLE", "This application is already installed");
      if (!app.canInstall(record)) throw contractError("CONTROL_NOT_ACTIONABLE", "Installation is unavailable");
      await this.requireElevation(record, "app.install");
    } else if (operation === "uninstall") {
      if (!app.canRemove(record)) throw contractError("CONTROL_NOT_ACTIONABLE", "This application cannot be removed");
      await this.requireElevation(record, "app.remove");
    } else if (record.updateAvailable !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "No update is available for this application");
    if (operation === "update") await this.requireElevation(record, "app.install");
    const result = await app.submitChange({ operation, record, repository, ...(approved ? { approved } : {}), ...(box ? { box } : {}) });
    this.notify();
    return { operation, provider: record.provider, id: record.id, taskId: result?.taskId ? text(result.taskId, 64) : null };
  }

  /** Known updates that no task is working on yet. */
  updatable(updates) {
    const app = this.app;
    const busy = record => ["pending", "running", "paused"].includes(this.taskFor(record)?.status) || app.pendingAppOperations.has(`${record.provider}:${record.id}`);
    return (updates || []).filter(record => !busy(record));
  }

  async updateAll({ provider = "all", confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    // Library already asked the sources; elsewhere they are asked now.
    const known = app.view === "manage" && app.library?.provider === provider && !app.checkingUpdates;
    const { apps, unchecked = [] } = known ? { apps: app.library.updates, unchecked: app.uncheckedUpdates } : await app.rpc("AppCenterRpc.listUpdates", { provider });
    const records = this.updatable(apps);
    if (!records.length) throw contractError("CONTROL_NOT_ACTIONABLE", unchecked.length ? "No update is known, but not every source could be checked" : "No update is available, or all are already being installed");
    const result = { started: [], review: [], locked: [], failed: [], unchecked: unchecked.map(source => text(source.provider, 64)) };
    for (const record of records) {
      const item = { provider: record.provider, id: record.id };
      if (app.needsReview(record)) { result.review.push(item); continue; }
      if (app.requiresElevation(record.provider) && !app.elevationTokens?.get?.("app.install")) { result.locked.push(item); continue; }
      // One that can't start doesn't keep the others from being updated.
      try {
        const task = await app.submitChange({ operation: "update", record });
        if (task?.taskId) result.started.push({ ...item, taskId: text(task.taskId, 64) });
        else result.failed.push(item);
      } catch (error) {
        app.log?.warn?.("App Center: an update could not be started", { ...item, code: error?.code, message: error?.message });
        result.failed.push({ ...item, code: text(error?.code || "FAILED", 64) });
      }
    }
    this.notify();
    return result;
  }

  /** The same request as "Create a new Box" in Discover. */
  async createCatalogBox({ profile, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const setup = this.snapshot().setup;
    if (!setup || setup.profile !== profile) throw contractError("CONTROL_NOT_ACTIONABLE", "Discover offers no such Box now; set the format filter first and read setup in appcenter.state");
    if (setup.active) throw contractError("CONTROL_NOT_ACTIONABLE", "This Box is already being created");
    const taskId = await app.startCatalogSetup(profile);
    app.renderViewLoading?.("Downloading runtime");
    this.notify();
    return { profile, taskId: text(taskId, 64) };
  }

  /** The same change as "Enable display" after its question; the Box is read again, never taken from the list. */
  async enableDisplay({ provider, id, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const listed = this.find(provider, id);
    const record = await app.rpc("AppCenterRpc.getAppDetails", { provider: listed.provider, appId: listed.id });
    const boxId = record?.displayRequest?.boxId;
    if (!record?.installed || !boxId || boxId !== record.boxId) throw contractError("CONTROL_NOT_ACTIONABLE", "This package's Box needs no display, or it is a named Box: manage that one in Machines");
    if (app.displayRequests.has(boxId)) throw contractError("CONTROL_NOT_ACTIONABLE", "The display of this Box is already being turned on");
    const taskId = await app.submitDisplay(boxId, listed.provider, listed.id);
    this.notify();
    return { provider: listed.provider, id: listed.id, box: text(record.displayRequest.name, 64), taskId: text(taskId, 64) };
  }

  async setAutomaticUpdates({ enabled, provider, id }) {
    const app = this.live();
    if (Boolean(provider) !== Boolean(id)) throw contractError("INVALID_COMMAND_INPUT", "Name the provider and the app, or neither for all apps");
    const state = await app.automaticUpdates.set({ enabled, ...(provider ? { provider, appId: id } : {}) });
    if (app.view === "manage") app.renderApps();
    this.notify();
    return { enabled: state.enabled, off: state.off };
  }

  async launch({ provider, id }) {
    const app = this.live();
    const record = this.find(provider, id);
    if (!app.canLaunch(record)) throw contractError("CONTROL_NOT_ACTIONABLE", "This application cannot be opened");
    const launch = await app.rpc("AppCenterRpc.launch", { provider: record.provider, appId: record.id });
    return {
      provider: record.provider, id: record.id,
      windowAppId: launch?.windowAppId || record.id, windowInstanceId: launch?.windowInstanceId || null,
      windowObserved: launch?.windowObserved === true, terminalAttached: launch?.terminalAttached === true
    };
  }

  async setHidden({ provider, id, hidden }) {
    const app = this.live();
    const record = this.find(provider, id);
    await app.rpc(hidden ? "AppCenterRpc.hideApp" : "AppCenterRpc.unhideApp", { provider: record.provider, appId: record.id });
    await this.settled();
    await app.loadApps({ preserve: true });
    await this.settled();
    this.notify();
    return { provider: record.provider, id: record.id, hidden };
  }

  async addRepository({ provider, id, name, url, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    if (!(app.state?.providers || []).some(item => item.id === provider && item.supportsRepositories)) throw contractError("TARGET_NOT_FOUND", "Unknown repository provider");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/u.test(String(id))) throw contractError("INVALID_COMMAND_INPUT", "Repository id must be 2-64 letters, digits, dots, dashes or underscores");
    this.validateRepositoryUrl(url);
    await app.rpc("AppCenterRpc.addRepository", { provider, id, ...(name ? { name } : {}), url });
    await app.refresh();
    this.notify();
    // The catalog lists apps from its own sources only (FlatpakSource.browse), whatever repositories are added.
    return { provider, id, appsListed: false };
  }

  /** https without credentials (http only for a server on this computer), or a local file: URL (empty/localhost host, absolute normalized path, no query or fragment). */
  validateRepositoryUrl(url) {
    const bad = message => contractError("INVALID_COMMAND_INPUT", message);
    const value = String(url);
    if (value.length > 512 || /[\x00-\x1f\x7f\s]/u.test(value)) throw bad("The repository url must be a single line of at most 512 characters");
    let parsed;
    try { parsed = new URL(value); } catch { throw bad("The repository url is not a valid URL"); }
    if (parsed.username || parsed.password) throw bad("The repository url must not contain credentials");
    if (["https:", "http:"].includes(parsed.protocol)) {
      if (!parsed.hostname) throw bad("The repository url needs a host");
      if (parsed.protocol === "http:" && !LOOPBACK.has(parsed.hostname)) throw bad("A repository on another computer needs an https address");
      return parsed;
    }
    if (parsed.protocol === "file:") {
      if (!["", "localhost"].includes(parsed.hostname)) throw bad("A file repository must be on this machine");
      if (parsed.search || parsed.hash) throw bad("A file repository url cannot have a query or fragment");
      const rawPath = value.replace(/^file:\/\/(?:localhost)?/iu, "");
      if (!rawPath.startsWith("/") || rawPath.split("/").some(segment => segment === ".." || segment === "." || /^%2e(?:%2e)?$/iu.test(segment)) || /%2f|%5c|%00/iu.test(rawPath)) throw bad("A file repository needs an absolute, normalized path");
      return parsed;
    }
    throw bad("The repository url must be https or a local file: url");
  }

  async removeRepository({ provider, id, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    if (!(app.state?.repositories || []).some(repo => repo.provider === provider && repo.id === id)) throw contractError("TARGET_NOT_FOUND", "Unknown repository");
    await app.rpc("AppCenterRpc.removeRepository", { provider, id });
    await app.refresh();
    this.notify();
    return { provider, id };
  }

  async applyContent({ id, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const record = this.find(null, id);
    if (!record.capabilities?.apply) throw contractError("CONTROL_NOT_ACTIONABLE", "This content extension cannot be applied");
    await app.rpc("AppCenterRpc.applyContentExtension", { appId: record.id });
    this.notify();
    return { id: record.id };
  }

  async controlContainer({ id, action, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const record = this.find("oci", id);
    if (record.contentType !== "container" || !record.installed) throw contractError("CONTROL_NOT_ACTIONABLE", "Only an installed curated container can be controlled");
    if ((action === "stop") !== (record.running === true)) throw contractError("CONTROL_NOT_ACTIONABLE", `The container is ${record.running ? "running" : "stopped"}, so it cannot be told to ${action}`);
    const result = await app.rpc("AppCenterRpc.controlContainer", { appId: record.id, action });
    if (result?.record) Object.assign(record, result.record);
    app.patchTaskPresentations?.();
    this.notify();
    return { id: record.id, action };
  }

  async containerLogs({ id, tail = 300 }) {
    const app = this.live();
    const record = this.find("oci", id);
    if (record.contentType !== "container" || !record.installed) throw contractError("CONTROL_NOT_ACTIONABLE", "Only an installed curated container has logs");
    const result = await app.rpc("AppCenterRpc.getContainerLogs", { appId: record.id, tail });
    const logs = String(result?.logs ?? "");
    return { id: record.id, tail, lines: logs.split("\n").length, bytes: new TextEncoder().encode(logs).length, output: logs.slice(-30000), truncated: logs.length > 30000, status: text(result?.state?.status, 32) || null };
  }

  /** Stop a change that is waiting or still downloading. The task itself says whether it can be stopped now. */
  async cancelTask({ id }) {
    const app = this.live();
    const task = this.tasks().find(item => item.id === id);
    if (!task) throw contractError("TARGET_NOT_FOUND", "No such task");
    if (task.cancellable !== true || !["pending", "running", "paused"].includes(task.status)) throw contractError("CONTROL_NOT_ACTIONABLE", "This change can't be cancelled now");
    const answer = await app.rpc("TaskRunnerRpc.cancelTask", { id });
    if (answer?.success !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "This change can't be cancelled now");
    app.scheduleTaskReconciliation(0);
    this.notify();
    return { id: text(id, 64), cancelled: true };
  }

  async openContainerCli({ id }) {
    const app = this.live();
    const record = this.find("oci", id);
    if (record.contentType !== "container" || !record.installed || !record.cliCommand?.length) throw contractError("CONTROL_NOT_ACTIONABLE", "This container has no command line of its own");
    if (record.running !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "The container has to be running first");
    await app.rpc("AppCenterRpc.openContainerCli", { appId: record.id });
    return { id: record.id, opened: "org.appmage.Terminal" };
  }

  /** The AppMage Account lives in Settings > Online accounts; signing in stays the person's to do there. */
  async openDestination(id, tab) {
    const app = this.live();
    await app.rpc("DesktopAppRegistryRpc.launchApp", { id, tab });
    return { opened: id, tab };
  }

  openRepositories() {
    const app = this.live();
    app.showRepositories();
    this.notify();
    return { open: true };
  }

  destroy() { this.dispose(); }
}
