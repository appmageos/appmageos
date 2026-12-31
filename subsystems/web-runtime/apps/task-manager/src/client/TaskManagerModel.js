import { contractError } from "@appmage/app-sdk";
import { ApplicationEnder } from "./ApplicationEnder.js";

export const VIEWS = ["overview", "performance", "applications", "processes", "services", "startup"];
export const FILTER_VIEWS = ["applications", "processes", "services", "startup"];
export const SORT_KEYS = {
  applications: ["name", "cpu", "memoryBytes", "processCount", "kind"],
  processes: ["name", "pid", "cpu", "mem", "state", "user"],
  services: ["name", "scope", "load", "active", "sub", "desc"]
};
const LIST_LIMIT = 100;
const TEXT_MAX = 256;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const exitWaitMs = 6000;

/** What the window's search looks at in each table. Process rows show their command line, so it is searched too. */
const SEARCHED = {
  applications: item => [item.name, item.cmd, item.pid, item.kind],
  processes: item => [item.name, item.cmd, item.pid, item.kind],
  services: item => [item.name, item.scope, item.desc],
  startup: item => [item.name, item.exec]
};
/** The one rule for which rows of a table a search leaves, for the window and for the count the command reports. */
export function matchesSearch(kind, item, query) {
  const needle = String(query || "").toLowerCase();
  return !needle || SEARCHED[kind](item).map(value => value ?? "").join(" ").toLowerCase().includes(needle);
}

const text = (value, max = TEXT_MAX) => String(value ?? "").slice(0, max);
const finite = value => (Number.isFinite(Number(value)) ? Number(value) : null);

/**
 * Task Manager monitoring/operation model: shared validation for navigation, filters, sorting, inspection,
 * refresh and process stop from the nav, tables, inspector and the agent contract all call these methods. It reads the shared
 * metrics snapshot the window already holds (never starting a second sampler) and never exposes process command lines, which
 * commonly carry secrets. Stopping a process is always an exact, identity-checked, independently verified operation.
 */
export class TaskManagerModel {
  constructor({ app, isLive }) {
    this.app = app;
    this.isLive = isLive || (() => true);
    this.listeners = new Set();
  }

  dispose() { this.listeners.clear(); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }

  get alive() { return this.isLive() && !this.app.destroyed; }
  get ready() { return this.alive && Boolean(this.app.pages) && Boolean(this.app.root); }

  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The Task Manager window changed or was closed");
    if (!this.ready) throw contractError("TARGET_NOT_READY", "Task Manager is still starting");
    return this.app;
  }

  // `actor` is set when an agent reads or acts (ApplicationContract). An administrator approval that the person gave in this window is
  // for the person: an agent sees and ends what belongs to the person's own account, whatever the window shows.
  processes(actor = null) {
    const all = Array.isArray(this.app.snapshot?.processes) ? this.app.snapshot.processes : [];
    return actor ? all.filter(item => item.own !== false) : all;
  }
  applications(actor = null) {
    const all = typeof this.app.mergedApplications === "function" && this.app.pages ? this.app.mergedApplications() : [];
    if (!actor || this.app.allScope !== true) return all;
    const own = new Map(this.processes(actor).map(item => [item.pid, item]));
    return all.flatMap(item => {
      if (!item.pids?.length) return [item];
      const mine = item.pids.map(pid => own.get(pid)).filter(Boolean), sum = key => mine.reduce((total, one) => total + (Number(one[key]) || 0), 0);
      if (mine.length === item.pids.length) return [item];
      return mine.length ? [{ ...item, pids: mine.map(one => one.pid), processCount: mine.length, cpu: sum("cpu"), memoryBytes: sum("mem") }] : [];
    });
  }
  services(actor = null) { return (this.app.services || []).filter(item => !actor || item.scope === "user"); }
  visibleProcesses(actor = null) {
    if (!this.app.processApplicationId) return this.processes(actor);
    const workload = this.applications(actor).find(item => item.id === this.app.processApplicationId);
    const pids = new Set(workload?.pids || []);
    return this.processes(actor).filter(item => pids.has(item.pid));
  }

  /** Bounded scalars only: the lists are separate states with their own query bounds. */
  snapshot(actor = null) {
    if (!this.ready) return { ready: false, view: null, views: VIEWS, scope: { allUsers: false, elevated: false }, selected: null, filters: {}, sort: {}, counts: {}, health: null, metrics: null };
    const app = this.app;
    const summary = app.snapshot?.summary || {};
    const memory = summary.memory || {};
    return {
      ready: true,
      view: VIEWS.includes(app.activeTab) ? app.activeTab : null,
      views: VIEWS,
      scope: { allUsers: app.allScope === true, elevated: Boolean(app.approvals?.shown()) },
      selected: app.selected ? { kind: text(app.selected.kind, 32), key: text(app.selected.key, 128) } : null,
      processApplicationId: app.processApplicationId ? text(app.processApplicationId, 128) : null,
      filters: { applications: text(app.filter?.applications, 128), processes: text(app.filter?.processes, 128), services: text(app.filter?.services, 128), startup: text(app.filter?.startup, 128) },
      sort: Object.fromEntries(Object.entries(app.sort || {}).map(([view, [key, direction]]) => [view, { key: text(key, 32), direction: direction === "asc" ? "asc" : "desc" }])),
      counts: { applications: this.applications(actor).length, processes: this.processes(actor).length, services: this.services(actor).length, startup: app.startup?.length ?? 0 },
      queries: Object.fromEntries(["services", "startup"].map(kind => [kind, {
        status: this.tableStatus(kind),
        readAt: finite(app[`${kind}ReadAt`]),
        errorCode: app[`${kind}Error`] ? text(app[`${kind}Error`].code || "QUERY_FAILED", 64) : null
      }])),
      health: summary.health ? { level: text(summary.health.level, 16), label: text(summary.health.label, 128) } : null,
      metrics: {
        cpuPercent: finite(summary.cpuUsage), memoryUsedBytes: finite(memory.usedBytes), memoryTotalBytes: finite(memory.totalBytes),
        load1: finite(summary.loadAverage?.[0]), uptimeSeconds: finite(summary.uptimeSeconds), sampledAt: finite(app.snapshot?.timestamp)
      }
    };
  }

  /** Is a table's content known? An empty table is only "there are none" when this says ready. */
  tableStatus(kind) {
    const app = this.app;
    if (kind === "services" || kind === "startup") return app[`${kind}Error`] ? "error" : app[`${kind}ReadAt`] ? "ready" : "not-loaded";
    return app.metricsLost ? "outdated" : app.snapshot?.timestamp && this.processes().length ? "ready" : "not-loaded";
  }

  /** What the Overview and Performance views show, as numbers. The sampler's own list of graphics cards and sensors, bounded. */
  performance() {
    const summary = this.app.snapshot?.summary || {}, hardware = summary.hardware || {};
    const some = (items, map) => (Array.isArray(items) ? items : []).slice(0, LIST_LIMIT).map(map);
    const number = value => value === null || value === undefined ? null : finite(value);
    const numbers = (from, ...keys) => Object.fromEntries(keys.map(key => [key, number(from?.[key])]));
    return {
      status: this.tableStatus("processes"),
      sampledAt: number(this.app.snapshot?.timestamp),
      cpuPercent: number(summary.cpuUsage),
      cores: some(summary.cores, core => ({ id: text(core.id, 16), percent: number(core.usage) })),
      memory: numbers(summary.memory, "usedBytes", "totalBytes"),
      swap: numbers(summary.swap, "usedBytes", "totalBytes"),
      load: some(summary.loadAverage, number),
      uptimeSeconds: number(summary.uptimeSeconds),
      pressurePercent: Object.fromEntries(["cpu", "memory", "io"].map(kind => [kind, number(summary.pressure?.[kind]?.avg10)])),
      disk: numbers(summary.disk, "readBytesPerSecond", "writeBytesPerSecond", "busyPercent", "usedBytes", "totalBytes"),
      network: { ...numbers(summary.network, "receivedBytesPerSecond", "transmittedBytesPerSecond"), interfaces: some(summary.network?.interfaces, name => text(name, 64)) },
      graphics: some(summary.gpu?.cards, card => ({ driver: text(card.driver, 64), ...numbers(card, "busyPercent", "memoryUsedBytes", "memoryTotalBytes", "sharedUsedBytes", "sharedTotalBytes") })),
      temperatures: some(hardware.temperatures, item => ({ label: text(item.label, 64), celsius: number(item.celsius) })),
      fans: some(hardware.fans, item => ({ label: text(item.label, 64), rpm: number(item.rpm) })),
      power: some(hardware.powerSensors, item => ({ label: text(item.label, 64), watts: number(item.watts) })),
      batteries: some(hardware.batteries, item => ({ name: text(item.name, 64), status: text(item.status, 32), percent: number(item.capacityPercent) }))
    };
  }

  /** A bounded, filtered, sorted projection of one table. Command lines are deliberately omitted. */
  list(kind, { query = "", limit = 50, sortBy, direction, actor = null } = {}) {
    const items = { processes: () => this.visibleProcesses(actor), applications: () => this.applications(actor), services: () => this.services(actor), startup: () => this.app.startup || [] }[kind]?.() || [];
    const needle = String(query).toLowerCase();
    // Sorted before the rows are reduced to what is shown: the sort keys are the window's column keys.
    const sign = direction === "asc" ? 1 : -1;
    const sorted = !sortBy ? items : [...items].sort((a, b) => sign * (typeof a[sortBy] === "string" ? a[sortBy].localeCompare(String(b[sortBy] ?? "")) : (a[sortBy] ?? 0) - (b[sortBy] ?? 0)));
    const rows = sorted.map(item => ({
      processes: () => ({ key: text(item.key, 128), pid: finite(item.pid), name: text(item.name), user: text(item.user, 64), state: text(item.state, 8), cpu: finite(item.cpu), memoryBytes: finite(item.mem ?? item.memoryBytes) }),
      applications: () => ({ id: text(item.id, 128), name: text(item.name), kind: text(item.kind, 32), cpu: finite(item.cpu), memoryBytes: finite(item.memoryBytes), processCount: finite(item.processCount), windowCount: finite(item.windowCount) ?? 0, shared: item.sharedRuntime === true, canEnd: ApplicationEnder.canEnd(item) }),
      services: () => ({ name: text(item.name, 128), scope: text(item.scope, 16), canControl: item.canControl === true, load: text(item.load, 24), active: text(item.active, 24), sub: text(item.sub, 24), description: text(item.desc) }),
      startup: () => ({ id: text(item.id, 248), name: text(item.name), comment: text(item.comment) })
    })[kind]()).filter(row => !needle || JSON.stringify(Object.values(row)).toLowerCase().includes(needle));
    return { kind, status: this.tableStatus(kind), total: rows.length, returned: Math.min(rows.length, limit), truncated: rows.length > limit, rows: rows.slice(0, limit) };
  }

  // ---- navigation and presentation --------------------------------------------------------------------------------------------
  openView({ view }) {
    const app = this.live();
    app.processApplicationId = null;
    app.switchTab(view);
    this.notify();
    return { view: app.activeTab };
  }

  setFilter({ view, query }, actor = null) {
    const app = this.live();
    if (CONTROL.test(query)) throw contractError("INVALID_COMMAND_INPUT", "Filter text must be printable");
    // The title bar search shows app.filter[view]; there is no second filter field in the page.
    if (view === "applications" || view === "processes") { app.filter[view] = query.toLowerCase(); app.queueSnapshot(app.snapshot); }
    else { app.filter[view] = query; if (view === "services") app.renderServices(query); else app.renderStartup(query); }
    this.notify();
    return { view, query, visible: this.visibleRows(view, actor) };
  }

  /** An agent's count goes over the values its list shows: one over the command lines would tell it what stands in them. */
  visibleRows(view, actor = null) {
    if (actor && this.app.pages?.[view]) return this.list(view, { query: this.app.filter?.[view] ?? "", actor }).total;
    const page = this.app.pages?.[view];
    if (!page) return null;
    if (view === "applications" || view === "processes") return (view === "applications" ? this.applications() : this.visibleProcesses()).filter(item => matchesSearch(view, item, this.app.filter[view])).length;
    return page.querySelectorAll?.("tbody tr")?.length ?? null;
  }

  setSort({ view, key, direction }) {
    const app = this.live();
    if (!SORT_KEYS[view]?.includes(key)) throw contractError("INVALID_COMMAND_INPUT", `Cannot sort ${view} by ${key}`);
    app.sort[view] = [key, direction];
    if (view === "services") app.renderServices(app.filter.services || ""); else app.queueSnapshot(app.snapshot);
    this.notify();
    return { view, key, direction };
  }

  inspect({ kind, key }, actor = null) {
    const app = this.live();
    const exists = kind === "applications" ? this.applications(actor).some(item => item.id === key)
      : this.processes(actor).some(item => item.key === key);
    if (!exists) throw contractError("TARGET_NOT_FOUND", `No live ${kind === "applications" ? "application" : "process"} with that key`);
    if (!["applications", "processes"].includes(app.activeTab)) app.switchTab(kind);
    app.inspect(kind, key);
    this.notify();
    return { kind, key };
  }

  closeInspector() {
    const app = this.live();
    if (!app.selected) throw contractError("CONTROL_NOT_ACTIONABLE", "No item is being inspected");
    app.closeInspector();
    this.notify();
    return { closed: true };
  }

  showApplicationProcesses({ applicationId }, actor = null) {
    const app = this.live();
    const workload = this.applications(actor).find(item => item.id === applicationId);
    if (!workload) throw contractError("TARGET_NOT_FOUND", "Application workload is no longer listed");
    if (!Array.isArray(workload.pids) || !workload.pids.some(pid => Number.isInteger(pid) && pid > 1)) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Per-application process attribution is unavailable for this workload");
    }
    app.processApplicationId = applicationId;
    app.processApplicationName = workload.name;   // the title bar title reads "Processes for <name>"
    app.filter.processes = "";
    app.switchTab("processes");
    app.queueSnapshot(app.snapshot);
    this.notify();
    return { applicationId, processCount: this.visibleProcesses(actor).length };
  }

  async refresh() {
    const app = this.live();
    const before = { snapshot: app.snapshot, services: app.services, startup: app.startup, view: app.activeTab };
    await app.refreshCurrent();
    this.notify();
    return { view: before.view, replaced: before.view === "services" ? app.services !== before.services : before.view === "startup" ? app.startup !== before.startup : app.snapshot !== before.snapshot };
  }

  /** Dropping back to the current-user scope revokes the elevation token. Widening the scope needs a human approval dialog. */
  async releaseScope() {
    const app = this.live();
    if (!app.allScope) throw contractError("CONTROL_NOT_ACTIONABLE", "Task Manager is already limited to the current user");
    await app.toggleScope();
    this.notify();
    return { allUsers: app.allScope === true };
  }

  // ---- services and startup ------------------------------------------------------------------------------------------------------
  async controlService({ name, action }) {
    const app = this.live();
    const item = (app.services || []).find(value => value.name === name && value.scope === "user");
    if (!item) throw contractError("TARGET_NOT_FOUND", "No service of this person with that name is listed; open the services view first");
    if (!item.canControl) throw contractError("CONTROL_NOT_ACTIONABLE", "The desktop needs this service, so it can't be changed here");
    const result = await app.rpc("SystemRpc.controlService", { name, action });
    await app.refreshServices().catch(() => {});   // shown on the page
    return { name, action, active: text(result?.active, 24) };
  }

  async removeStartup({ id }) {
    const app = this.live();
    if (!(app.startup || []).some(item => item.id === id)) throw contractError("TARGET_NOT_FOUND", "No startup application with that id is listed; open the startup view first");
    await app.rpc("SystemRpc.removeStartupApp", { id });
    await app.refreshStartup();
    return { id, listed: app.startup.some(item => item.id === id) };
  }

  // ---- ending an application ---------------------------------------------------------------------------------------------------
  get ender() {
    return this._ender ||= new ApplicationEnder({ rpc: (...args) => args[0] === "SystemRpc.getSystemMetricsSnapshot" ? this.app.readSample() : this.app.rpc(...args), terminate: (item, force) => this.app.terminateProcess(item, force) });
  }

  async endApplication({ applicationId, force = false, confirmForce = false }, actor = null) {
    this.live();
    if (force && confirmForce !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "A forced stop discards unsaved work; pass confirmForce: true after the user approves");
    const item = this.applications(actor).find(value => value.id === applicationId);
    if (!item) throw contractError("TARGET_NOT_FOUND", "Application is no longer listed");
    if (!ApplicationEnder.canEnd(item)) throw contractError("CONTROL_NOT_ACTIONABLE", "This is a part of the system or has no windows of its own, so it can't be ended here");
    const outcome = await this.ender.end(item, { force });
    return { applicationId, name: text(item.name), ...outcome };
  }

  // ---- process termination ----------------------------------------------------------------------------------------------------
  async stopProcess({ key, pid, force = false, confirmForce = false }, actor = null) {
    const app = this.live();
    if (force && confirmForce !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "A forced stop discards unsaved work; pass confirmForce: true after the user approves");
    if (pid <= 1) throw contractError("INVALID_COMMAND_INPUT", "Refusing to signal PID 1 or below");
    const item = this.processes(actor).find(value => value.key === key);
    // key AND pid must name the same live process: a recycled PID or stale key never reaches the kill call.
    if (!item || item.pid !== pid) throw contractError("TARGET_NOT_FOUND", "No live process matches that key and pid");
    const startedAt = Date.now();
    const result = await app.terminateProcess(item, force);
    if (!result?.success) throw contractError("CONTROL_NOT_ACTIONABLE", text(result?.error || "The signal was not delivered", 200));
    return { key, pid, signal: force ? "kill" : "term", startedAt, name: text(item.name) };
  }

  /** Independent confirmation: re-query the server's latest sample until the process is gone (or a zombie) or time runs out. */
  async processGone({ key, pid }, startedAt) {
    const deadline = Date.now() + exitWaitMs;
    for (;;) {
      const sample = await this.app.readSample();
      const list = Array.isArray(sample?.processes) ? sample.processes : null;
      if (list && finite(sample.timestamp) > startedAt) {
        const match = list.find(item => item.key === key && item.pid === pid);
        if (!match || match.state === "Z") return { gone: true, state: match?.state ?? null };
      }
      if (Date.now() >= deadline) return { gone: false, state: list?.find(item => item.key === key)?.state ?? null };
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
}
