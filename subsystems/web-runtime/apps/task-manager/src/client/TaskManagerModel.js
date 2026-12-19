import { contractError } from "@appmage/app-sdk";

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

  processes() { return Array.isArray(this.app.snapshot?.processes) ? this.app.snapshot.processes : []; }
  applications() { return typeof this.app.mergedApplications === "function" && this.app.pages ? this.app.mergedApplications() : []; }
  visibleProcesses() {
    if (!this.app.processApplicationId) return this.processes();
    const workload = this.applications().find(item => item.id === this.app.processApplicationId);
    const pids = new Set(workload?.pids || []);
    return this.processes().filter(item => pids.has(item.pid));
  }

  /** Bounded scalars only: the lists are separate states with their own query bounds. */
  snapshot() {
    if (!this.ready) return { ready: false, view: null, views: VIEWS, scope: { allUsers: false, elevated: false }, selected: null, filters: {}, sort: {}, counts: {}, health: null, metrics: null };
    const app = this.app;
    const summary = app.snapshot?.summary || {};
    const memory = summary.memory || {};
    return {
      ready: true,
      view: VIEWS.includes(app.activeTab) ? app.activeTab : null,
      views: VIEWS,
      scope: { allUsers: app.allScope === true, elevated: Boolean(app.elevationToken) },
      selected: app.selected ? { kind: text(app.selected.kind, 32), key: text(app.selected.key, 128) } : null,
      processApplicationId: app.processApplicationId ? text(app.processApplicationId, 128) : null,
      filters: { applications: text(app.filter?.applications, 128), processes: text(app.filter?.processes, 128), services: text(app.filter?.services, 128), startup: text(app.filter?.startup, 128) },
      sort: Object.fromEntries(Object.entries(app.sort || {}).map(([view, [key, direction]]) => [view, { key: text(key, 32), direction: direction === "asc" ? "asc" : "desc" }])),
      counts: { applications: this.applications().length, processes: this.processes().length, services: app.services?.length ?? 0, startup: app.startup?.length ?? 0 },
      queries: Object.fromEntries(["services", "startup"].map(kind => [kind, {
        status: app[`${kind}Error`] ? "error" : app[`${kind}ReadAt`] ? "ready" : "not-loaded",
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

  /** A bounded, filtered, sorted projection of one table. Command lines are deliberately omitted. */
  list(kind, { query = "", limit = 50, sortBy, direction } = {}) {
    const items = { processes: () => this.visibleProcesses(), applications: () => this.applications(), services: () => this.app.services || [], startup: () => this.app.startup || [] }[kind]?.() || [];
    const needle = String(query).toLowerCase();
    const rows = items.map(item => ({
      processes: () => ({ key: text(item.key, 128), pid: finite(item.pid), name: text(item.name), user: text(item.user, 64), state: text(item.state, 8), cpu: finite(item.cpu), memoryBytes: finite(item.mem ?? item.memoryBytes) }),
      applications: () => ({ id: text(item.id, 128), name: text(item.name), kind: text(item.kind, 32), cpu: finite(item.cpu), memoryBytes: finite(item.memoryBytes), processCount: finite(item.processCount), windowCount: finite(item.windowCount) ?? 0, shared: item.sharedRuntime === true }),
      services: () => ({ name: text(item.name, 128), scope: text(item.scope, 16), load: text(item.load, 24), active: text(item.active, 24), sub: text(item.sub, 24), description: text(item.desc) }),
      startup: () => ({ name: text(item.name), comment: text(item.comment) })
    })[kind]()).filter(row => !needle || JSON.stringify(Object.values(row)).toLowerCase().includes(needle));
    if (sortBy) {
      const sign = direction === "asc" ? 1 : -1;
      rows.sort((a, b) => sign * (typeof a[sortBy] === "string" ? a[sortBy].localeCompare(String(b[sortBy] ?? "")) : (a[sortBy] ?? 0) - (b[sortBy] ?? 0)));
    }
    return { kind, total: rows.length, returned: Math.min(rows.length, limit), truncated: rows.length > limit, rows: rows.slice(0, limit) };
  }

  // ---- navigation and presentation --------------------------------------------------------------------------------------------
  openView({ view }) {
    const app = this.live();
    app.processApplicationId = null;
    app.switchTab(view);
    this.notify();
    return { view: app.activeTab };
  }

  setFilter({ view, query }) {
    const app = this.live();
    if (CONTROL.test(query)) throw contractError("INVALID_COMMAND_INPUT", "Filter text must be printable");
    // The title bar search shows app.filter[view]; there is no second filter field in the page.
    if (view === "applications" || view === "processes") { app.filter[view] = query.toLowerCase(); app.queueSnapshot(app.snapshot); }
    else { app.filter[view] = query; if (view === "services") app.renderServices(query); else app.renderStartup(query); }
    this.notify();
    return { view, query, visible: this.visibleRows(view) };
  }

  visibleRows(view) {
    const page = this.app.pages?.[view];
    if (!page) return null;
    if (view === "applications" || view === "processes") return this.list(view, { query: this.app.filter[view], limit: 0 }).total;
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

  inspect({ kind, key }) {
    const app = this.live();
    const exists = kind === "applications" ? this.applications().some(item => item.id === key)
      : this.processes().some(item => item.key === key);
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

  showApplicationProcesses({ applicationId }) {
    const app = this.live();
    const workload = this.applications().find(item => item.id === applicationId);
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
    return { applicationId, processCount: this.visibleProcesses().length };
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

  // ---- process termination ----------------------------------------------------------------------------------------------------
  async stopProcess({ key, pid, force = false, confirmForce = false }) {
    const app = this.live();
    if (force && confirmForce !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "A forced stop discards unsaved work; pass confirmForce: true after the user approves");
    if (pid <= 1) throw contractError("INVALID_COMMAND_INPUT", "Refusing to signal PID 1 or below");
    const item = this.processes().find(value => value.key === key);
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
      const sample = await this.app.rpc("SystemRpc.getSystemMetricsSnapshot");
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
