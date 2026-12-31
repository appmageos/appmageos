import { OsAppShellBase, command, state, contractError, destroyTelemetryCharts, fieldOwnsKey, updateTelemetryChart } from "@appmage/app-sdk";
import { ApplicationEnder } from "../ApplicationEnder.js";
import { TaskManagerModel, matchesSearch, FILTER_VIEWS, SORT_KEYS, VIEWS } from "../TaskManagerModel.js";

const empty = { type: "object", additionalProperties: false };
const view = { type: "string", enum: VIEWS };
const filterView = { type: "string", enum: FILTER_VIEWS };
const SORT_ENUM = [...new Set(Object.values(SORT_KEYS).flat())];

const NAV = [
  ["overview", "Overview", "speedometer2"],
  ["performance", "Performance", "graph-up"],
  ["applications", "Applications", "grid"],
  ["processes", "Processes", "list-task"],
  ["services", "Services", "gear"],
  ["startup", "Startup", "play-circle"]
];

// The title bar's health status shows the sampler's level; pressing it refreshes the view.
const HEALTH_ICONS = { healthy: "heart-pulse", warning: "exclamation-triangle", critical: "exclamation-octagon" };

const SERVICE_ICONS = { start: "play-fill", stop: "stop-fill", restart: "arrow-clockwise" };
const SERVICE_ACTIONS = { start: "Start", stop: "Stop", restart: "Restart" };
const PROCESS_STATES = { R: "Running", S: "Sleeping", D: "I/O wait", T: "Stopped", Z: "Zombie", I: "Idle" };

const NEEDED_BY_COMPUTER = "This computer needs that process to run. It was not stopped.";
// Longer than the slowest contract command (20 s deadline), so a settling command can never cause a dropped human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;
/** Samples come every 1.5 s; after this long without one the numbers are old. */
const QUIET_MS = 12_000;
const KIND_WORDS = { native: "Native", system: "System", container: "Container", desktop: "Desktop" };

export class OsTaskManagerApp extends OsAppShellBase {
  readManagerState = state({
    id: "task-manager.state",
    description: "Read the bounded Task Manager state: current view, monitoring scope, selection, filters, sort order, table counts, health and headline metrics. Never includes process command lines.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, (_input, { actor } = {}) => this.model.snapshot(actor));

  readTable = state({
    id: "task-manager.list", private: { none: "programs that run, by name and use of the computer, never their command line" }, returns: "others",
    description: "Read one table (processes, applications, services or startup) as a bounded, filtered, sorted list of at most 100 rows. An empty list means there are none only when status is ready: not-loaded and error (services, startup) need task-manager.view.open or task-manager.refresh first, outdated means no new numbers arrive. query searches the values in the rows. Process rows carry pid, name, user, state, cpu and memory but never the command line.",
    inputSchema: {
          type: "object",
          properties: { kind: filterView, query: { type: "string", maxLength: 128 }, limit: { type: "integer", minimum: 1, maximum: 100 }, sortBy: { type: "string", enum: SORT_ENUM }, direction: { type: "string", enum: ["asc", "desc"] } },
          required: ["kind"],
          additionalProperties: false
        },
    subscribe: notify => this.model.subscribe(notify)
  }, (input, { actor } = {}) => {
          if (input.sortBy && !(SORT_KEYS[input.kind] || []).includes(input.sortBy)) throw contractError("INVALID_COMMAND_INPUT", `Cannot sort ${input.kind} by ${input.sortBy}`);
          return this.model.list(input.kind, { query: input.query, limit: input.limit ?? 50, sortBy: input.sortBy, direction: input.direction, actor });
        });

  readPerformance = state({
    id: "task-manager.performance", private: { none: "figures of the computer: processor, memory, disk, network, temperature" }, returns: "own",
    description: "Read the figures of the Overview and Performance views: CPU with each logical processor, memory and swap, load, uptime, pressure, disk and network speed, graphics cards, temperatures, fans, power and batteries. A figure the hardware doesn't give is null. status outdated means no new numbers arrive.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.performance());

  showApplicationProcesses = command({
    id: "task-manager.application.processes.show", risk: "local-write", everyday: true,
    description: "Show the processes of one currently listed application workload by exact ID. Preserves that workload across sampler updates; refuses shared-runtime windows without authoritative process attribution. Selecting a normal view clears this subset.",
    inputSchema: { type: "object", properties: { applicationId: { type: "string", maxLength: 128 } }, required: ["applicationId"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: input => ({ passed: this.activeTab === "processes" && this.processApplicationId === input.applicationId && this.pages.processes.classList.contains("active"), applicationId: this.processApplicationId })
  }, (input, { actor } = {}) => this.model.showApplicationProcesses(input, actor));

  openView = command({
    id: "task-manager.view.open", risk: "local-write", everyday: true,
    description: "Open one of the six Task Manager views: overview, performance, applications, processes, services or startup.",
    inputSchema: { type: "object", properties: { view }, required: ["view"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (_input, result) => ({ passed: this.activeTab === result.view && this.pages?.[result.view]?.classList?.contains?.("active") === true, currentView: this.activeTab })
  }, input => this.model.openView(input));

  setFilter = command({
    id: "task-manager.filter.set", risk: "local-write", everyday: true,
    description: "Set the search filter of the applications, processes, services or startup table (up to 128 printable characters; empty clears it).",
    inputSchema: { type: "object", properties: { view: filterView, query: { type: "string", maxLength: 128 } }, required: ["view", "query"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input, result, { actor } = {}) => {
          const stored = this.model.snapshot().filters[input.view];
          const expected = input.view === "applications" || input.view === "processes" ? input.query.toLowerCase() : input.query;
          const typed = input.view === "applications" || input.view === "processes" ? this.filter[input.view] : stored;
          return { passed: typed === expected && this.model.visibleRows(input.view, actor) === result.visible, visible: this.model.visibleRows(input.view, actor) };
        }
  }, (input, { actor } = {}) => this.model.setFilter(input, actor));

  setSort = command({
    id: "task-manager.sort.set", risk: "local-write", everyday: true,
    description: "Sort the applications, processes or services table by an exact column key and direction.",
    inputSchema: { type: "object", properties: { view: { type: "string", enum: Object.keys(SORT_KEYS) }, key: { type: "string", enum: SORT_ENUM }, direction: { type: "string", enum: ["asc", "desc"] } }, required: ["view", "key", "direction"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input) => {
          const [key, direction] = this.sort[input.view] || [];
          return { passed: key === input.key && direction === input.direction, key, direction };
        }
  }, input => this.model.setSort(input));

  inspectItem = command({
    id: "task-manager.inspect", risk: "read",
    description: "Open the detail inspector for one live application (by id) or process (by key). Fails if the item is no longer listed.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["applications", "processes"] }, key: { type: "string", maxLength: 128 } }, required: ["kind", "key"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input) => ({ passed: this.selected?.kind === input.kind && this.selected?.key === input.key && this.inspector?.classList?.contains?.("open") === true })
  }, (input, { actor } = {}) => this.model.inspect(input, actor));

  dismissInspector = command({
    id: "task-manager.inspector.close", risk: "local-write", everyday: true,
    description: "Close the detail inspector.",
    inputSchema: empty,
    enabled: () => this.model.ready && Boolean(this.selected),
    verify: () => ({ passed: this.selected === null && this.inspector?.classList?.contains?.("open") !== true })
  }, () => this.model.closeInspector());

  refreshData = command({
    id: "task-manager.refresh", risk: "local-write", everyday: true,
    description: "Refresh the current view's data (metrics snapshot, services or startup entries) and report whether fresh data replaced the old.",
    inputSchema: empty,
    enabled: () => this.model.ready && ["overview", "performance", "applications", "processes", "services", "startup"].includes(this.activeTab),
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.replaced === true, view: result.view })
  }, () => this.model.refresh());

  releaseScope = command({
    id: "task-manager.scope.release", risk: "local-write",
    sameAction: { "OSElevationRpc.revokeElevationToken": "Gives back this window's own administrator permission, which only lowers what it may do.", "SystemRpc.subscribeSystemMetrics": "Goes back to the person's own programs; seeing all of them is what needs the administrator." },
    description: "Return from the all-users scope to the current-user scope and revoke the elevation token. Widening the scope needs a human administrator approval and is not available.",
    inputSchema: empty,
    enabled: () => this.model.ready && this.allScope === true,
    timeoutMs: 20_000,
    verify: () => ({ passed: this.allScope === false && !this.approvals.shown() })
  }, () => this.model.releaseScope());

  endApplication = command({
    id: "task-manager.application.end", risk: "destructive", intents: ["end the app", "end a hanging app", "kill the app that is stuck"],
    description: "DESTRUCTIVE. End one listed application by exact ID: its windows are asked to close, so an app with unsaved work asks the person, then processes of its own that stay behind are told to end. ended: false with state open means a window is still there (it may be asking about unsaved work, or not responding): tell the person, don't repeat. force with confirmForce ends an app with processes of its own at once and loses unsaved work; apps that run inside the desktop (shared) can only have their windows closed.",
    inputSchema: {
          type: "object",
          properties: { applicationId: { type: "string", maxLength: 128 }, force: { type: "boolean" }, confirmForce: { type: "boolean" } },
          required: ["applicationId"],
          additionalProperties: false
        },
    enabled: () => this.model.ready,
    timeoutMs: 24_000,
    // Whether the app ended was observed (windows and processes gone), not assumed; a window that stays is an honest answer.
    verify: (input, result) => ({ passed: result.applicationId === input.applicationId && (result.ended === true) === (result.state === "ended"), state: result.state })
  }, (input, { actor } = {}) => this.model.endApplication(input, actor));

  controlService = command({
    id: "task-manager.service.control", risk: "destructive", intents: ["restart a service of mine", "stop a service of mine"],
    description: "Start, stop or restart one service of the person's own session by exact name (task-manager.list kind services, canControl true). Stopping one can end what the person is doing with it: ask first. The answer says how it stands afterwards.",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 256 }, action: { type: "string", enum: ["start", "stop", "restart"] } }, required: ["name", "action"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 24_000,
    verify: (input, result) => ({ passed: input.action === "stop" ? !["active", "activating"].includes(result.active) : ["active", "activating"].includes(result.active), active: result.active })
  }, input => this.model.controlService(input));

  removeStartup = command({
    id: "task-manager.startup.remove", risk: "destructive", intents: ["remove an app from startup"],
    description: "Stop one application from starting at login, by exact id (task-manager.list kind startup). The application itself stays; it can be added again in Settings > Startup.",
    inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 248 } }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.listed === false })
  }, input => this.model.removeStartup(input));

  stopProcess = command({
    id: "task-manager.process.stop", risk: "destructive",
    sameAction: { "SystemRpc.killProcess": "The service asks for the administrator to stop another account's program; for an agent this command and the service both end only the person's own." },
    description: "DESTRUCTIVE. Send SIGTERM (or SIGKILL with force and confirmForce) to one live process; key and pid must both match a currently listed process. Verified by re-querying the server sample until the process is gone; a signal that did not end the process fails verification.",
    inputSchema: {
          type: "object",
          properties: { key: { type: "string", maxLength: 128 }, pid: { type: "integer", minimum: 2, maximum: 4_194_304 }, force: { type: "boolean" }, confirmForce: { type: "boolean" } },
          required: ["key", "pid"],
          additionalProperties: false
        },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async (input, result) => {
          const outcome = await this.model.processGone(input, result.startedAt);
          return { passed: outcome.gone === true, signal: result.signal, state: outcome.state };
        }
  }, (input, { actor } = {}) => this.model.stopProcess(input, actor));
  /**
   * The view (or "Processes for <app>") is the title; one search in the centre filters the
   * current table (task-manager.filter.set with that view) and is hidden on Overview and Performance;
   * the monitoring scope (Processes, Services) and the health status trail. Widening the scope asks
   * an administrator, so that item is the person's own (human-only); returning is a command. Pressing
   * the health status refreshes the current view.
   */
  titlebarSpec() {
    const scoped = () => ["processes", "services"].includes(this.activeTab);
    const health = () => this.metricsLost ? { level: "warning", label: "Not up to date. Trying again…" } : this.snapshot?.summary?.health || { level: "healthy", label: "System is running smoothly" };
    return {
      title: { text: () => (this.activeTab === "processes" && this.processApplicationId && this.processApplicationName
        ? this.t("Processes for {name}", { name: this.processApplicationName })
        : NAV.find(item => item[0] === this.activeTab)?.[1] || "Resources") },
      center: { id: "task-manager.filter.set", kind: "search", command: "task-manager.filter.set", param: "query", input: () => ({ view: this.activeTab }),
        placeholder: "Search…", priority: 88, minWidth: 140, maxWidth: 320,
        hidden: () => !FILTER_VIEWS.includes(this.activeTab), value: () => this.filter?.[this.activeTab] || "" },
      trailing: [
        { id: "task-manager.scope.widen", kind: "button", humanOnly: true, onActivate: () => this.toggleScope(), icon: "shield-lock",
          label: () => (this.activeTab === "services" ? "User services" : "Current user"), showLabel: true, priority: 70, hidden: () => this.allScope || !scoped() },
        { id: "task-manager.scope.release", kind: "button", command: "task-manager.scope.release", icon: "shield-check", label: "All processes",
          showLabel: true, priority: 70, hidden: () => !this.allScope || !scoped() },
        { id: "task-manager.refresh", kind: "status", command: "task-manager.refresh", icon: () => HEALTH_ICONS[health().level] || "heart-pulse",
          label: () => health().label, showLabel: true, priority: 55 }
      ]
    };
  }

  static styles = `${OsAppShellBase.styles}
    .tm-root { block-size: 100%; min-block-size: 0; display: grid; grid-template-columns: var(--os-sidebar-width) minmax(0,1fr); background: var(--os-surface-0,var(--bs-body-bg)); color: var(--os-text-primary,var(--bs-body-color)); }
    /* The sidebar is the shared UI kit (.os-sidebar*): fonts, rows, states from --os-sidebar-* tokens. */
    .tm-nav { gap: var(--os-sidebar-gap); border-inline-end: 1px solid var(--os-border-color,var(--bs-border-color)); }
    .tm-main { min-inline-size: 0; min-block-size: 0; display: flex; flex-direction: column; overflow: hidden; }
    .tm-content { flex: 1; min-block-size: 0; overflow: hidden; position: relative; }
    .tm-page { position: absolute; inset: 0; display: none; overflow: auto; padding: 18px 20px 24px; }
    .tm-page.active { display: block; }
    .tm-page[data-page="applications"],.tm-page[data-page="processes"],.tm-page[data-page="services"],.tm-page[data-page="startup"] { overflow:hidden; }
    .tm-page[data-page="applications"].active,.tm-page[data-page="processes"].active,.tm-page[data-page="services"].active,.tm-page[data-page="startup"].active { display:flex; flex-direction:column; }
    .tm-cards { display: grid; grid-template-columns: repeat(4,minmax(150px,1fr)); gap: 12px; }
    .tm-card { min-block-size: 132px; padding: 14px; border: 1px solid var(--os-border-color,var(--bs-border-color)); border-radius: var(--os-card-radius); background: var(--os-surface-1,var(--bs-secondary-bg)); overflow: hidden; }
    .tm-card-head { display:flex; align-items:center; gap:8px; font-size:.8125rem; line-height:1.3; font-weight:650; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 76%,transparent); }
    .tm-card-head i { color: var(--bs-primary); }
    .tm-card-value { margin-block-start: 7px; font-size: calc(var(--os-text-base) * 1.857); line-height: 1; font-weight: 760; font-variant-numeric: tabular-nums; }
    .tm-card-note { margin-block-start: 5px; min-block-size: 18px; font-size:.8125rem; font-weight:560; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 82%,transparent); }
    .tm-spark { inline-size: 100%; block-size: 40px; margin-block-start: 7px; overflow: hidden; }
    .tm-grid-2 { margin-block-start: 14px; display: grid; grid-template-columns: minmax(0,1.45fr) minmax(260px,.75fr); gap: 12px; }
    .tm-section { border: 1px solid var(--os-border-color,var(--bs-border-color)); border-radius: var(--os-radius-lg,12px); background: var(--os-surface-1,var(--bs-secondary-bg)); overflow: hidden; }
    .tm-section-title { padding: 12px 14px; display: flex; align-items: center; justify-content: space-between; border-block-end: 1px solid var(--os-border-color,var(--bs-border-color)); font-size: var(--os-text-xs); font-weight: 720; }
    .tm-pressure { padding: 14px; display: grid; gap: 13px; }
    .tm-pressure-row { display: grid; grid-template-columns: 64px 1fr 42px; align-items: center; gap: 9px; font-size: var(--os-text-2xs); }
    .tm-meter { block-size: 6px; border-radius: var(--os-radius-pill); background: color-mix(in srgb,var(--bs-secondary-color) 18%,transparent); overflow: hidden; }
    .tm-meter > span { display: block; block-size: 100%; inline-size: 0; border-radius: inherit; background: var(--bs-primary); transition: inline-size var(--os-motion-duration-slow) var(--os-motion-easing-standard); }
    .tm-toolbar { min-block-size: 24px; margin-block-end: 8px; display: flex; align-items: center; gap: 8px; }
    .tm-table-shell { flex:1; min-block-size:0; border: 1px solid var(--os-border-color,var(--bs-border-color)); border-radius: var(--os-radius-lg,12px); background: var(--os-surface-1,var(--bs-secondary-bg)); overflow: auto; }
    .tm-table { inline-size:100%; border-collapse:separate; border-spacing:0; table-layout:fixed; font:inherit; font-size:.875rem; }
    .tm-table th { position:sticky; inset-block-start:0; z-index:2; padding:11px; border-block-end:1px solid var(--os-border-color,var(--bs-border-color)); color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 82%,transparent); background:var(--os-surface-2,var(--bs-tertiary-bg)); text-align:start; font-size:.8125rem; line-height:1.3; font-weight:720; cursor:pointer; }
    .tm-table th[aria-sort]::after { content:""; display:inline-block; margin-inline-start:6px; inline-size:7px; block-size:7px; border-inline-end:2px solid currentColor; border-block-end:2px solid currentColor; transform:translateY(-2px) rotate(45deg); color:var(--bs-primary); }
    .tm-table th[aria-sort="ascending"]::after { transform:translateY(2px) rotate(225deg); }
    .tm-table td { block-size:44px; padding:8px 11px; border-block-end:1px solid color-mix(in srgb,var(--os-border-color,var(--bs-border-color)) 55%,transparent); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-variant-numeric:tabular-nums; }
    .tm-table tr { transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .tm-table tbody tr:hover { background: var(--os-hover-bg,rgba(127,127,127,.09)); }
    .tm-table tbody tr.selected { background: var(--os-active-bg,rgba(75,130,255,.16)); }
    .tm-name-cell { display: flex; align-items: center; gap: 9px; min-inline-size: 0; }
    .tm-app-icon { inline-size: 28px; block-size: 28px; flex: 0 0 auto; border-radius: var(--os-radius-sm); display: grid; place-items: center; color: var(--bs-primary); background: color-mix(in srgb,var(--bs-primary) 13%,transparent); font-size: var(--os-text-base); }
    .tm-app-icon img { inline-size:22px; block-size:22px; object-fit:contain; }
    .tm-app-icon img:not([hidden]) + i { display:none; }
    .tm-name-main { overflow:hidden; text-overflow:ellipsis; font-size:.875rem; line-height:1.3; font-weight:700; }
    .tm-name-sub { margin-block-start:2px; overflow:hidden; text-overflow:ellipsis; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 72%,transparent); font-size:.8125rem; line-height:1.3; font-weight:500; }
    .tm-bar-value { display: grid; grid-template-columns: minmax(42px,auto) 1fr; align-items: center; gap: 7px; }
    .tm-mini-bar { block-size: 4px; border-radius: var(--os-radius-pill); overflow: hidden; background: color-mix(in srgb,var(--bs-secondary-color) 14%,transparent); }
    .tm-mini-bar span { display: block; block-size: 100%; border-radius: inherit; background: var(--bs-primary); transition: inline-size var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .tm-table tbody tr:focus-visible,.tm-table th:focus-visible { outline:2px solid var(--bs-primary); outline-offset:-2px; }
    .tm-table td .tm-row-btn { min-block-size:28px; padding:3px 9px; margin-inline-end:6px; }
    .tm-stale .tm-page { opacity:.6; }
    .tm-empty { padding: 42px 18px; text-align: center; color: var(--os-text-muted,var(--bs-secondary-color)); }
    .tm-inspector { position: absolute; z-index: 5; inset-block: 0; inset-inline-end: 0; inline-size: min(360px,88vw); padding: 18px; border-inline-start: 1px solid var(--os-border-color,var(--bs-border-color)); background: color-mix(in srgb,var(--os-surface-1,var(--bs-secondary-bg)) 96%,transparent); box-shadow: -18px 0 44px color-mix(in srgb, var(--os-shadow-color) 18%, transparent); transform: translateX(102%); transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard); overflow: auto; display: none; }
    [dir="rtl"] .tm-inspector { transform: translateX(-102%); }
    .tm-inspector.open { transform: none !important; display: block !important; }
    .tm-inspector-close { float: inline-end; inline-size: 32px; block-size: 32px; border: 0; border-radius: var(--os-radius-sm); color: inherit; background: transparent; cursor: pointer; }
    .tm-inspector-close:hover { background: var(--os-hover-bg); }
    .tm-inspector h2 { margin: 32px 0 4px; font-size: var(--os-text-lg); }
    .tm-inspector-meta { color: var(--os-text-muted,var(--bs-secondary-color)); font-size: var(--os-text-2xs); overflow-wrap: anywhere; }
    .tm-facts { margin-block: 18px; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .tm-fact { padding: 10px; border-radius: var(--os-radius-sm); background: var(--os-surface-2,var(--bs-tertiary-bg)); }
    .tm-fact-label { font-size: calc(var(--os-text-base) * 0.643); text-transform: uppercase; letter-spacing: .06em; color: var(--os-text-muted,var(--bs-secondary-color)); }
    .tm-fact-value { margin-block-start: 3px; font-size: var(--os-text-sm); font-weight: 700; }
    .tm-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .tm-btn { min-block-size: var(--os-button-height); padding: 7px 11px; border: 1px solid var(--os-border-color,var(--bs-border-color)); border-radius: var(--os-button-radius); color: inherit; background: var(--os-surface-2,var(--bs-tertiary-bg)); cursor: pointer; }
    .tm-btn:hover { background: var(--os-hover-bg); }
    .tm-btn.danger { color: var(--bs-danger,#e55353); border-color: color-mix(in srgb,var(--bs-danger,#e55353) 55%,var(--os-border-color)); }
    .tm-btn.active { color:var(--bs-primary); border-color:var(--bs-primary); background:color-mix(in srgb,var(--bs-primary) 14%,transparent); }
    .tm-live { display:inline-flex; align-items:center; gap:6px; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 76%,transparent); font-size:.8125rem; line-height:1.35; font-weight:550; }
    .tm-live::before { content:""; inline-size: 6px; block-size: 6px; border-radius:50%; background:#3fb950; }
    .tm-perf-grid { display:grid; grid-template-columns:repeat(4,minmax(150px,1fr)); gap:12px; }
    .tm-perf-wide { grid-column:span 2; }
    .tm-perf-card { min-block-size:150px; padding:14px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-card-radius); background:var(--os-surface-1,var(--bs-secondary-bg)); }
    .tm-perf-card h2 { margin:0; font-size:.8125rem; line-height:1.3; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 78%,transparent); font-weight:700; }
    .tm-perf-value { margin-block:8px 4px; font-size:calc(var(--os-text-base) * 1.714); font-weight:760; font-variant-numeric:tabular-nums; }
    .tm-perf-note { min-block-size:18px; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 84%,transparent); font-size:.8125rem; line-height:1.35; font-weight:560; }
    .tm-perf-chart { inline-size:100%; block-size:64px; margin-block-start:8px; border-radius:var(--os-radius-sm); overflow:hidden; background:linear-gradient(to bottom,transparent 49%,color-mix(in srgb,var(--os-border-color,var(--bs-border-color)) 45%,transparent) 50%,transparent 51%); }
    .tm-perf-chart .uplot { background:transparent; }
    .tm-core-section { margin-block-start:12px; padding:14px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-radius-lg,12px); background:var(--os-surface-1,var(--bs-secondary-bg)); }
    .tm-core-section>h2 { margin:0 0 12px; font-size:var(--os-text-sm); }
    .tm-core-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(145px,1fr)); gap:8px; }
    .tm-core { padding:9px; border-radius:var(--os-radius-sm); background:var(--os-surface-2,var(--bs-tertiary-bg)); }
    .tm-core header { display:flex; justify-content:space-between; font-size:.75rem; line-height:1.3; color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 78%,transparent); font-weight:600; }
    .tm-core-chart { inline-size:100%; block-size:35px; margin-block-start:5px; overflow:hidden; }
    .tm-sensors { margin-block-start:12px; padding:14px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-radius-lg,12px); background:var(--os-surface-1,var(--bs-secondary-bg)); }
    .tm-sensors[hidden] { display:none; }
    .tm-sensors>h2 { margin:0 0 12px; font-size:var(--os-text-sm); }
    .tm-sensor-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:8px; }
    .tm-sensor { padding:10px; border-radius:var(--os-radius-sm); background:var(--os-surface-2,var(--bs-tertiary-bg)); display:grid; grid-template-columns:minmax(0,1fr) auto; gap:4px 10px; font-size:var(--os-text-2xs); }
    .tm-sensor span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--os-text-muted,var(--bs-secondary-color)); }
    .tm-sensor strong { white-space:nowrap; font-variant-numeric:tabular-nums; }
    .tm-sensor-chart { grid-column:1/-1; inline-size:100%; block-size:28px; overflow:hidden; }
    @media (max-width: 850px) { .tm-root { grid-template-columns: 54px minmax(0,1fr); } .tm-brand { display:none; } .tm-nav-btn { justify-content:center; padding:0; } .tm-nav-btn span, .tm-nav-btn .tm-nav-count { display:none; } .tm-cards,.tm-perf-grid { grid-template-columns: repeat(2,minmax(130px,1fr)); } .tm-grid-2 { grid-template-columns: 1fr; } }
    @media (max-width: 560px) { .tm-page { padding:12px; } .tm-cards { grid-template-columns:1fr 1fr; gap:8px; } .tm-card { min-block-size:112px; padding:11px; } .tm-card-value { font-size:calc(var(--os-text-base) * 1.5); } .tm-table-shell { max-block-size:calc(100dvh - 170px); } }
    @media (prefers-reduced-motion:reduce) { .tm-inspector,.tm-mini-bar span,.tm-meter>span,.tm-nav-btn { transition:none; } }
  `;

  // Kept between openings by the shared app-state mechanism (app-shell/AppViewState.js).
  static rememberedState = ["activeTab", "sort"];

  constructor(config) {
    super({ appId: "org.appmage.TaskManager", title: "Resources", titlebar: (app) => app.titlebarSpec(), ...config });
    this.activeTab = "overview";
    this.snapshot = { summary: {}, history: [], processes: [], applications: [] };
    this.consumerId = `task-manager:${globalThis.crypto?.randomUUID?.() || Date.now()}`;
    this.rows = { applications: new Map(), processes: new Map() };
    this.sort = { applications: ["cpu", "desc"], processes: ["cpu", "desc"], services: ["name", "asc"] };
    this.filter = { applications: "", processes: "", services: "", startup: "" };   // the title bar search is the one filter field
    this.selected = null;
    this.services = [];
    this.startup = [];
    this.windows = [];
    this.renewTimer = null;
    this.renderQueued = false;
    this.allScope = false;
    this.elevationToken = null;
    this.destroyed = false;
    this.model = new TaskManagerModel({ app: this });
    this.applyStyles("OsTaskManagerApp-style", this.constructor.styles);
  }

  async initialize() {
    this.createShell();
    this.setMenuModel([{ label: "Refresh", icon: "arrow-clockwise", commandId: "task-manager.refresh" }, { type: "separator" }, { labelKey: "Close", icon: "x-lg", hint: "Alt+F4", action: () => window.AppMageWindow?.control("close") }]);
    this.buildUi();
    this.bindUi();
    this.uiController?.setCurrentView?.(this.activeTab);
    const socket = this.appClient?.rpcClient?.socket;
    this.metricsHandler = snapshot => {
      this.sampleArrived();
      if (!this.allScope) return this.queueSnapshot(snapshot);
      // The shared stream holds the person's own processes; with their approval this window reads everybody's itself.
      if (this.readingAll) return;
      this.readingAll = true;
      this.readSample().then(all => this.queueSnapshot(all), error => this.log.warn("The sample of all users could not be read", { code: error.code, error: error.message }))
        .finally(() => { this.readingAll = false; });
    };
    socket?.on("system-metrics-snapshot", this.metricsHandler);
    this.windowHandler = windows => { this.windows = Array.isArray(windows) ? windows : []; this.queueSnapshot(this.snapshot); };
    socket?.on("desktop-window-state-changed", this.windowHandler);
    this.windows = await this.rpc("DesktopWindowRpc.listWindows").catch(() => []) || [];
    await this.subscribe();
    this.renewedAt = Date.now();
    this.renewTimer = setInterval(() => { void this.renewMetrics(); }, 5000);
    await super.initialize();
  }

  /**
   * Run a contract command for a human action. Human actions are serialized in arrival order: the contract executes one
   * command at a time and a process stop keeps it busy until the exit is observed in the next sampler tick (up to ~6 s), so a click
   * or keystroke that arrives meanwhile waits its turn instead of being dropped. Failures are logged and return null, never thrown.
   */
  runCommand(id, input = {}) {
    const turn = (this._humanQueue || Promise.resolve()).then(() => this.runCommandNow(id, input));
    this._humanQueue = turn.catch(() => null);
    return turn;
  }

  async runCommandNow(id, input) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) return null;
      try { return await this.applicationContract.execute(id, input); }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        this.log.warn("Task Manager command failed", { commandId: id, code: error.code, message: error.message });
        this.lastCommandError = error;
        return null;
      }
    }
  }

  buildUi() {
    const root = document.createElement("div");
    root.className = "tm-root";
    const nav = document.createElement("nav");
    nav.className = "tm-nav os-sidebar";
    nav.innerHTML = `<div class="tm-brand os-sidebar-heading">${this.t("System monitor")}</div>${NAV.map(([id,label,icon]) => `<button class="tm-nav-btn os-sidebar-item${id === this.activeTab ? " active" : ""}" data-tab="${id}" type="button" title="${this.t(label)}"><i class="bi bi-${icon}"></i><span>${this.t(label)}</span><b class="tm-nav-count os-sidebar-badge" data-count="${id}">${["overview","performance"].includes(id) ? "" : "—"}</b></button>`).join("")}`;
    const main = document.createElement("main");
    main.className = "tm-main";
    main.innerHTML = `<div class="tm-content"></div>`;
    root.append(nav, main);
    this.workspaceHost.appendChild(root);
    this.root = root;
    root.addEventListener("contextmenu", event => {
      event.preventDefault();
      // On an application or process: its details, which hold what can be done with it.
      const row = event.target.closest?.('tr[data-kind="applications"], tr[data-kind="processes"]');
      if (row) return this.runCommand("task-manager.inspect", { kind: row.dataset.kind, key: row.dataset.key });
      this.showWindowMenu(event, this.t("Resources"));
    });
    this.content = main.querySelector(".tm-content");
    this.pages = {};
    this.pages.overview = this.page("overview", this.overviewMarkup());
    this.pages.performance = this.page("performance", this.performanceMarkup());
    this.pages.applications = this.page("applications", this.listMarkup("applications"));
    this.pages.processes = this.page("processes", this.listMarkup("processes"));
    this.pages.services = this.page("services", this.servicesMarkup());
    this.pages.startup = this.page("startup", this.startupMarkup());
    this.inspector = document.createElement("aside");
    this.inspector.className = "tm-inspector";
    this.inspector.innerHTML = `<button class="tm-inspector-close" aria-label="${this.t("Close details")}"><i class="bi bi-x-lg"></i></button><div class="tm-inspector-body"></div>`;
    this.content.appendChild(this.inspector);
    this.bindCommand(this.inspector.querySelector(".tm-inspector-close"), { commandId: "task-manager.inspector.close" });
  }

  page(id, markup) {
    const page = document.createElement("section");
    page.className = `tm-page${id === this.activeTab ? " active" : ""}`;
    page.dataset.page = id;
    page.innerHTML = markup;
    this.content.appendChild(page);
    return page;
  }

  overviewMarkup() {
    const card = (id,label,icon) => `<article class="tm-card" data-card="${id}"><div class="tm-card-head"><i class="bi bi-${icon}"></i>${this.t(label)}</div><div class="tm-card-value">—</div><div class="tm-card-note">${this.t("Collecting…")}</div><div class="tm-spark"></div></article>`;
    return `<div class="tm-cards">${card("cpu","CPU","cpu")}${card("memory","Memory","memory")}${card("load","System load","activity")}${card("uptime","Uptime","clock-history")}</div><div class="tm-grid-2"><section class="tm-section"><div class="tm-section-title"><span>${this.t("Top applications")}</span><button class="tm-btn tm-see-apps" type="button">${this.t("See all")}</button></div><div class="tm-top-apps"></div></section><section class="tm-section"><div class="tm-section-title"><span>${this.t("Resource pressure")}</span><span class="tm-live">${this.t("Kernel PSI")}</span></div><div class="tm-pressure">${["cpu","memory","io"].map(id => `<div class="tm-pressure-row" data-pressure="${id}"><span>${this.t(id === "io" ? "Storage" : id[0].toUpperCase()+id.slice(1))}</span><div class="tm-meter"><span></span></div><strong>0%</strong></div>`).join("")}</div></section></div>`;
  }

  performanceMarkup() {
    const card = (id,title) => `<article class="tm-perf-card" data-performance="${id}"><h2>${this.t(title)}</h2><div class="tm-perf-value">—</div><div class="tm-perf-note">${this.t("Collecting…")}</div><div class="tm-perf-chart"></div></article>`;
    return `<div class="tm-perf-grid">${card("cpu","Total CPU")}${card("memory","Memory")}${card("disk","Disk")}${card("network","Network")}${card("gpu","GPU")}</div><section class="tm-core-section"><h2>${this.t("Logical processors")}</h2><div class="tm-core-grid"></div></section><section class="tm-sensors" hidden><h2>${this.t("Hardware sensors")}</h2><div class="tm-sensor-grid"></div></section>`;
  }

  listMarkup(kind) {
    const applications = kind === "applications";
    return `<div class="tm-toolbar"><span class="tm-count"></span></div><div class="tm-table-shell"><table class="tm-table" data-table="${kind}"><thead><tr>${applications ? `<th tabindex="0" data-sort="name" style="width:38%">${this.t("Application")}</th><th tabindex="0" data-sort="cpu">${this.t("CPU")}</th><th tabindex="0" data-sort="memoryBytes">${this.t("Memory")}</th><th tabindex="0" data-sort="processCount">${this.t("Processes")}</th><th tabindex="0" data-sort="kind">${this.t("Runtime")}</th>` : `<th tabindex="0" data-sort="name" style="width:31%">${this.t("Process")}</th><th tabindex="0" data-sort="pid">${this.t("PID")}</th><th tabindex="0" data-sort="cpu">${this.t("CPU")}</th><th tabindex="0" data-sort="mem">${this.t("Memory")}</th><th tabindex="0" data-sort="state">${this.t("State")}</th><th tabindex="0" data-sort="user">${this.t("User")}</th>`}</tr></thead><tbody></tbody></table><div class="tm-empty" hidden>${this.t("No matching results")}</div></div>`;
  }

  servicesMarkup() {
    return `<div class="tm-toolbar"><span class="tm-service-count"></span></div><div class="tm-table-shell"><table class="tm-table" data-table="services"><thead><tr><th tabindex="0" data-sort="name" style="width:30%">${this.t("Service")}</th><th tabindex="0" data-sort="scope">${this.t("Scope")}</th><th tabindex="0" data-sort="load">${this.t("Load")}</th><th tabindex="0" data-sort="active">${this.t("Active")}</th><th tabindex="0" data-sort="sub">${this.t("State")}</th><th tabindex="0" data-sort="desc" style="width:22%">${this.t("Description")}</th><th style="width:150px">${this.t("Actions")}</th></tr></thead><tbody class="tm-services-body"></tbody></table></div>`;
  }

  startupMarkup() {
    return `<div class="tm-toolbar"><span class="tm-startup-count" role="status"></span><button type="button" class="tm-btn" data-startup-settings>${this.t("Add or change in Settings")}</button></div><div class="tm-table-shell"><table class="tm-table"><thead><tr><th style="width:30%">${this.t("Application")}</th><th style="width:38%">${this.t("Command")}</th><th>${this.t("Comment")}</th><th style="width:90px">${this.t("Actions")}</th></tr></thead><tbody class="tm-startup-body"></tbody></table></div>`;
  }

  bindUi() {
    this.root.addEventListener("click", event => {
      const tab = event.target.closest("[data-tab]");
      if (tab) return this.runCommand("task-manager.view.open", { view: tab.dataset.tab });
      if (event.target.closest(".tm-see-apps")) return this.runCommand("task-manager.view.open", { view: "applications" });
      const heading = event.target.closest("th[data-sort]");
      if (heading) {
        const view = heading.closest("table").dataset.table, key = heading.dataset.sort;
        if (!SORT_KEYS[view]) return;
        return this.runCommand("task-manager.sort.set", { view, key, direction: this.sort[view][0] === key && this.sort[view][1] === "desc" ? "asc" : "desc" });
      }
      const service = event.target.closest("[data-service-action]");
      if (service) return this.changeService(service.closest("tr").dataset.key, service.dataset.serviceAction);
      const startup = event.target.closest("[data-remove-startup]");
      if (startup) return this.removeFromStartup(startup.closest("tr").dataset.key);
      if (event.target.closest("[data-startup-settings]")) return this.openStartupSettings();
      const row = event.target.closest('[data-kind="applications"][data-key], [data-kind="processes"][data-key]');
      if (row) return this.runCommand("task-manager.inspect", { kind: row.dataset.kind, key: row.dataset.key });
      const action = event.target.closest("[data-action]");
      if (action && !action.dataset.agentCommandBound) return this.performAction(action.dataset.action);
    });
    this.root.addEventListener("keydown", event => { if (!fieldOwnsKey(event)) this.onTableKey(event); });
    this.root.addEventListener("focusin", event => { if (event.target.matches?.("tbody tr")) this.makeReachable(event.target); });
  }

  /** One row of a table is reached with Tab, the others with the arrow keys. */
  makeReachable(row) {
    for (const other of row.parentElement.children) other.tabIndex = other === row ? 0 : -1;
  }

  keepReachable(tbody) {
    const rows = [...(tbody.children || [])];
    if (rows.length && !rows.some(row => row.tabIndex === 0)) rows[0].tabIndex = 0;
  }

  onTableKey(event) {
    if (fieldOwnsKey(event) || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target;
    if (target.matches?.("th[data-sort]") && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); target.click(); return; }
    if (!target.matches?.("tbody tr")) return;
    const rows = [...target.parentElement.children], at = rows.indexOf(target);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1, PageDown: Math.min(rows.length - 1, at + 10), PageUp: Math.max(0, at - 10) }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      if (rows[next]) { this.makeReachable(rows[next]); rows[next].focus(); }
      return;
    }
    const { kind, key } = target.dataset;
    if (kind !== "applications" && kind !== "processes") return;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); return this.runCommand("task-manager.inspect", { kind, key }); }
    if (event.key === "Delete") { event.preventDefault(); return this.endFromKeyboard(kind, key); }
  }

  /** Delete on a row: a key pressed by mistake must not end anything, so it is asked. */
  async endFromKeyboard(kind, key) {
    const item = kind === "applications" ? this.mergedApplications().find(value => value.id === key) : (this.snapshot.processes || []).find(value => value.key === key);
    if (!item) return;
    const primary = this.t(kind === "applications" ? "End app" : "End task");
    if (!await this.destructiveDialog(this.t("End {name}?", { name: item.name }), { title: primary, labels: { primary, secondary: this.t("Cancel") } })) return;
    if (await this.runCommand("task-manager.inspect", { kind, key }) === null) return;
    await this.performAction(kind === "applications" ? "end-app" : "end");
  }

  async changeService(name, action) {
    const verb = this.t(SERVICE_ACTIONS[action]);
    if (action !== "start" && !await this.destructiveDialog(this.t("Programs that use {name} may stop working until it runs again.", { name }), { title: verb, labels: { primary: verb, secondary: this.t("Cancel") } })) return;
    if (await this.runCommand("task-manager.service.control", { name, action }) !== null) return;
    await this.alertDialog(this.t("{name} could not be changed.", { name }), { title: verb, severity: "error", icon: "error" });
  }

  async removeFromStartup(id) {
    const item = this.startup.find(value => value.id === id);
    if (!item) return;
    const title = this.t("Don't start at login");
    if (!await this.confirmDialog(this.t("{name} no longer starts when you log in. You can add it again in Settings.", { name: item.name }), { title, confirmLabel: title })) return;
    if (await this.runCommand("task-manager.startup.remove", { id }) !== null) return;
    await this.alertDialog(this.t("{name} could not be changed.", { name: item.name }), { title, severity: "error", icon: "error" });
  }

  openStartupSettings() {
    return this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "startup" })
      .catch(async error => {
        this.log.warn("Settings could not be opened", { code: error.code, error: error.message });
        await this.alertDialog(this.t("{name} could not be opened", { name: this.t("Settings") }), { title: this.t("Settings"), severity: "error", icon: "error" });
      });
  }

  /** The latest sample for this window's own tables: with the person's approval everybody's processes. */
  readSample() { return this.rpc("SystemRpc.getSystemMetricsSnapshot", {}, { elevationToken: this.shownApproval }); }

  /** The approval for what this window shows. Ending a process never uses it for an agent (terminateProcess). */
  get shownApproval() { return this.allScope ? this.approvals.shown() : null; }

  async subscribe() {
    const snapshot = await this.rpc("SystemRpc.subscribeSystemMetrics", { consumerId: this.consumerId, intervalMs: 1500, processes: true, allProcesses:this.allScope }, { elevationToken:this.shownApproval });
    if (snapshot) { this.sampleArrived(); this.queueSnapshot(snapshot); }
  }

  sampleArrived() {
    this.lastSampleAt = Date.now();
    if (!this.metricsLost) return;
    this.metricsLost = false;
    this.showFreshness();
  }

  /** Every 5 s: renews the subscription when it is due, and at once when no sample came for a while. Old numbers are said to be old. */
  async renewMetrics(now = Date.now()) {
    if (this.renewing) return;
    const quiet = now - (this.lastSampleAt || 0) > QUIET_MS;
    if (!quiet && now - (this.renewedAt || 0) < 20_000) return;
    this.renewing = true;
    try {
      await this.subscribe();
      this.renewedAt = now;
    } catch (error) {
      if (!this.metricsLost) this.log.warn("The metrics stopped arriving", { code: error.code, error: error.message });
    } finally { this.renewing = false; }
    if (!this.destroyed && now - (this.lastSampleAt || 0) > QUIET_MS && !this.metricsLost) { this.metricsLost = true; this.showFreshness(); }
  }

  showFreshness() {
    this.content?.classList.toggle("tm-stale", this.metricsLost === true);
    this.titlebar?.sync();
  }

  queueSnapshot(snapshot) {
    if (snapshot) this.snapshot = snapshot;
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.applySnapshot();
    });
  }

  applySnapshot() {
    // Everybody's processes are on the page for the person who approved it, not for an agent that reads the page (UiController).
    this.content?.toggleAttribute?.("data-person-approved", this.allScope);
    this.updateHeader();
    this.updateCounts();
    if (this.activeTab === "overview") this.updateOverview();
    if (this.activeTab === "performance") this.updatePerformance();
    if (this.activeTab === "applications") this.updateRetainedTable("applications", this.mergedApplications());
    if (this.activeTab === "processes") this.updateRetainedTable("processes", this.model.visibleProcesses());
    if (this.selected) this.updateInspector();
  }

  updateCounts() {
    const counts = { applications:this.mergedApplications().length, processes:(this.snapshot.processes || []).length, services:this.services.length, startup:this.startup.length };
    for (const [id,count] of Object.entries(counts)) {
      const badge = this.root.querySelector(`[data-count="${id}"]`);
      if (badge) badge.textContent = String(count);
    }
  }

  async toggleScope() {
    try {
      if (!this.allScope) {
        this.elevationToken = await this.requestElevationForApp({ id:"org.appmage.TaskManager", name:"Resources" },["system.monitor.all"]);
        if (!this.elevationToken) return;
        this.allScope = true;
        this.content?.toggleAttribute?.("data-person-approved", true);
      } else {
        this.allScope = false;
        const elevationToken = this.approvals.shown();
        if (elevationToken) await this.rpc("OSElevationRpc.revokeElevationToken", { elevationToken }, { elevationToken }).catch(() => null);
        this.approvals.forget();
      }
      this.titlebar?.sync();
      await this.subscribe();
      if (this.activeTab === "services") await this.refreshServices();
    } catch (error) {
      this.allScope = false;
      this.approvals.forget();
      this.log.warn("The monitoring scope could not be changed", { code: error.code, error: error.message });
      await this.alertDialog(this.t("The processes of all users could not be shown. Try again."),{ title:this.t("Resources"),severity:"error",icon:"error" });
    }
  }

  updateHeader() {
    const health = this.snapshot.summary?.health || { level: "healthy", label: "System is running smoothly" };
    const key = `${health.level}:${health.label}`;
    if (key === this._healthKey) return;   // the title bar re-reads the health only when it changes, not on every sample
    this._healthKey = key;
    this.titlebar?.sync();
  }

  updateOverview() {
    const summary = this.snapshot.summary || {};
    const memory = summary.memory || {};
    const memoryPercent = memory.totalBytes ? memory.usedBytes / memory.totalBytes * 100 : 0;
    const history = this.snapshot.history || [];
    this.setCard("cpu", `${this.num(summary.cpuUsage)}%`, `${summary.cores?.length || navigator.hardwareConcurrency || this.t("Shared")} ${this.t("logical processors")}`, history.map(x => x.cpuUsage || 0));
    this.setCard("memory", `${this.num(memoryPercent)}%`, this.ofText(memory.usedBytes, memory.totalBytes), history.map(x => x.memory?.totalBytes ? x.memory.usedBytes / x.memory.totalBytes * 100 : 0));
    this.setCard("load", this.num(summary.loadAverage?.[0],1), `1 / 5 / 15 min: ${(summary.loadAverage || [0,0,0]).map(x => this.num(x,1)).join(" · ")}`, history.map(x => x.loadAverage?.[0] || 0), Math.max(1,navigator.hardwareConcurrency || 1));
    this.setCard("uptime", this.duration(summary.uptimeSeconds), this.t("Since the current boot"), []);
    for (const kind of ["cpu","memory","io"]) {
      const value = Math.min(100, Number(summary.pressure?.[kind]?.avg10) || 0);
      const row = this.pages.overview.querySelector(`[data-pressure="${kind}"]`);
      row.querySelector(".tm-meter span").style.inlineSize = `${value}%`;
      row.querySelector("strong").textContent = `${this.num(value,1)}%`;
    }
    const top = this.pages.overview.querySelector(".tm-top-apps");
    const apps = (this.snapshot.applications || []).slice(0,6);
    this.patchSimpleRows(top, apps, item => item.id, (row,item) => {
      row.className = "tm-top-row";
      row.style.cssText = "display:grid;grid-template-columns:minmax(0,1fr) 76px 90px;gap:10px;align-items:center;min-height:46px;padding:7px 14px;border-bottom:1px solid color-mix(in srgb,var(--bs-border-color) 55%,transparent);font-size:var(--os-text-2xs);cursor:pointer";
      row.dataset.kind = "applications"; row.dataset.key = item.id;
      row.innerHTML = `<div class="tm-name-cell"><span class="tm-app-icon"><img hidden alt=""><i></i></span><div><div class="tm-name-main"></div><div class="tm-name-sub"></div></div></div><strong class="cpu"></strong><span class="memory"></span>`;
      this.patchAppIcon(row,item);
      row.querySelector(".tm-name-main").textContent = item.name; row.querySelector(".tm-name-main").dataset.i18nSkip = "";
      row.querySelector(".tm-name-sub").textContent = `${item.processCount} ${this.t(item.processCount === 1 ? "process" : "processes")}`;
      row.querySelector(".cpu").textContent = `${this.num(item.cpu)}% ${this.t("CPU")}`;
      row.querySelector(".memory").textContent = this.bytes(item.memoryBytes);
    });
  }

  ofText(used, total) { return this.t("{used} of {total}", { used: this.bytes(used), total: this.bytes(total) }); }

  setCard(id,value,note,data,max=100) {
    const card = this.pages.overview.querySelector(`[data-card="${id}"]`);
    card.querySelector(".tm-card-value").textContent = value;
    card.querySelector(".tm-card-note").textContent = note;
    updateTelemetryChart(this,`overview:${id}`,card.querySelector(".tm-spark"),[{ label:id, values:data }],{ max, height:40 }).catch(() => {});
  }

  /** own memory, then the shared part; a card that gives no figures says so instead of showing 0 */
  gpuMemoryTexts(gpu) {
    const known = (used, total) => Number.isFinite(used) && total > 0;
    const texts = [];
    if (known(gpu.memoryUsedBytes, gpu.memoryTotalBytes)) texts.push(this.ofText(gpu.memoryUsedBytes, gpu.memoryTotalBytes));
    if (known(gpu.sharedUsedBytes, gpu.sharedTotalBytes)) texts.push(this.t("{used} of {total} shared", { used: this.bytes(gpu.sharedUsedBytes), total: this.bytes(gpu.sharedTotalBytes) }));
    return texts.length ? texts : [this.t("This graphics card gives no memory figures")];
  }

  updatePerformance() {
    const summary = this.snapshot.summary || {};
    const history = this.snapshot.history || [];
    const set = (id,value,note,data,max=100,secondary=[]) => {
      const card = this.pages.performance.querySelector(`[data-performance="${id}"]`);
      card.querySelector(".tm-perf-value").textContent = value;
      card.querySelector(".tm-perf-note").textContent = note;
      const series = [{ label:id, values:data, color:"#5b8def" }];
      if (secondary.length) series.push({ label:`${id}-secondary`, values:secondary, color:"#54d2f0", dash:[4,2] });
      updateTelemetryChart(this,`performance:${id}`,card.querySelector(".tm-perf-chart"),series,{ max, height:64 }).catch(error => this.log.warn("Task Manager chart failed",id,error));
    };
    set("cpu",`${this.num(summary.cpuUsage)}%`,this.t("{count} logical processors", { count: summary.cores?.length || navigator.hardwareConcurrency || 0 }),history.map(item => item.cpuUsage || 0));
    const memory = summary.memory || {};
    const memoryPercent = memory.totalBytes ? memory.usedBytes / memory.totalBytes * 100 : 0;
    set("memory",`${this.num(memoryPercent)}%`,`${this.ofText(memory.usedBytes, memory.totalBytes)} · ${this.t("Swap: {used}", { used: this.bytes(summary.swap?.usedBytes) })}`,history.map(item => item.memory?.totalBytes ? item.memory.usedBytes / item.memory.totalBytes * 100 : 0));
    const disk = summary.disk || {};
    const diskRead = history.map(item => item.disk?.readBytesPerSecond || 0), diskWrite = history.map(item => item.disk?.writeBytesPerSecond || 0);
    set("disk",this.t("Read {speed}/s", { speed: this.bytes(disk.readBytesPerSecond) }),`${this.t("Write {speed}/s", { speed: this.bytes(disk.writeBytesPerSecond) })} · ${this.t("{percent}% busy", { percent: this.num(disk.busyPercent) })} · ${this.ofText(disk.usedBytes, disk.totalBytes)}`,diskRead,Math.max(1,...diskRead,...diskWrite),diskWrite);
    const network = summary.network || {};
    const networkRx = history.map(item => item.network?.receivedBytesPerSecond || 0), networkTx = history.map(item => item.network?.transmittedBytesPerSecond || 0);
    set("network",`↓ ${this.bytes(network.receivedBytesPerSecond)}/s`,`↑ ${this.bytes(network.transmittedBytesPerSecond)}/s · ${(network.interfaces || []).join(", ") || this.t("Not connected")}`,networkRx,Math.max(1,...networkRx,...networkTx),networkTx);
    const gpuCards = summary.gpu?.cards || [];
    const gpu = gpuCards.find(item => item.supported) || gpuCards[0];
    set("gpu",gpu?.busyPercent !== null && gpu?.busyPercent !== undefined ? `${this.num(gpu.busyPercent)}%` : this.t("Unavailable"),gpu ? [gpu.driver, ...this.gpuMemoryTexts(gpu)].join(" · ") : this.t("No graphics card found"),history.map(item => item.gpu?.cards?.[0]?.busyPercent || 0));
    const grid = this.pages.performance.querySelector(".tm-core-grid");
    const cores = summary.cores || [];
    this.patchSimpleRows(grid,cores,item => String(item.id),(row,item) => {
      row.className = "tm-core";
      if (!row.firstChild) row.innerHTML = `<header><span></span><strong></strong></header><div class="tm-core-chart"></div>`;
      row.querySelector("span").textContent = `CPU ${item.id}`;
      row.querySelector("strong").textContent = `${this.num(item.usage)}%`;
      const values = history.map(point => point.cores?.find(core => core.id === item.id)?.usage || 0);
      updateTelemetryChart(this,`core:${item.id}`,row.querySelector(".tm-core-chart"),[{ label:`CPU ${item.id}`, values }],{ max:100, height:35 }).catch(() => {});
    });
    this.updateSensors(summary.hardware || {},history);
  }

  updateSensors(hardware,history=[]) {
    const values = [
      ...(hardware.temperatures || []).map(item => ({ key:`temp:${item.id}`, label:item.label, value:`${this.num(item.celsius)} °C`, points:history.map(point => point.hardware?.temperatures?.find(value => value.id === item.id)?.celsius).filter(Number.isFinite), max:item.criticalCelsius || Math.max(100,item.celsius) })),
      ...(hardware.fans || []).map(item => ({ key:`fan:${item.id}`, label:item.label, value:`${Math.round(item.rpm)} RPM`, points:history.map(point => point.hardware?.fans?.find(value => value.id === item.id)?.rpm).filter(Number.isFinite), max:Math.max(1,item.rpm) })),
      ...(hardware.powerSensors || []).map(item => ({ key:`power:${item.id}`, label:item.label, value:`${this.num(item.watts,2)} W`, points:history.map(point => point.hardware?.powerSensors?.find(value => value.id === item.id)?.watts).filter(Number.isFinite), max:Math.max(1,item.watts) })),
      ...(hardware.batteries || []).map(item => ({ key:`battery:${item.name}`, label:`${item.name} · ${item.status}`, value:`${this.num(item.capacityPercent,0)}%`, points:history.map(point => point.hardware?.batteries?.find(value => value.name === item.name)?.capacityPercent).filter(Number.isFinite), max:100 }))
    ];
    const section = this.pages.performance.querySelector(".tm-sensors");
    section.hidden = values.length === 0;
    this.patchSimpleRows(section.querySelector(".tm-sensor-grid"),values,item => item.key,(row,item) => {
      row.className = "tm-sensor";
      if (!row.firstChild) row.innerHTML = `<span></span><strong></strong><div class="tm-sensor-chart"></div>`;
      row.querySelector("span").textContent = item.label;
      row.querySelector("strong").textContent = item.value;
      updateTelemetryChart(this,`sensor:${item.key}`,row.querySelector(".tm-sensor-chart"),[{ label:item.label, values:item.points }],{ max:Math.max(item.max,...item.points,1), height:28 }).catch(() => {});
    });
  }

  updateRetainedTable(kind, items) {
    const page = this.pages[kind];
    const tbody = page.querySelector("tbody");
    const query = this.filter[kind];
    const [sortKey, direction] = this.sort[kind];
    let visible = items.filter(item => matchesSearch(kind, item, query));
    visible = [...visible].sort((a,b) => {
      const x = a[sortKey] ?? "", y = b[sortKey] ?? "";
      const result = typeof x === "string" ? x.localeCompare(String(y)) : Number(x)-Number(y);
      return direction === "asc" ? result : -result;
    }).slice(0,500);
    const active = new Set(), focused = document.activeElement?.parentElement === tbody ? document.activeElement : null;
    let at = 0;
    for (const item of visible) {
      const key = kind === "processes" ? item.key : item.id;
      active.add(key);
      let row = this.rows[kind].get(key);
      if (!row) {
        row = document.createElement("tr");
        row.dataset.key = key; row.dataset.kind = kind; row.tabIndex = -1;
        row.innerHTML = kind === "applications"
          ? `<td><div class="tm-name-cell"><span class="tm-app-icon"><img hidden alt=""><i></i></span><div><div class="tm-name-main"></div><div class="tm-name-sub"></div></div></div></td><td class="cpu"></td><td class="memory"></td><td class="count"></td><td class="runtime"></td>`
          : `<td><div class="tm-name-main"></div><div class="tm-name-sub"></div></td><td class="pid"></td><td class="cpu"></td><td class="memory"></td><td class="state"></td><td class="user"></td>`;
        this.rows[kind].set(key,row);
      }
      this.patchRow(kind,row,item);
      if (tbody.children[at] !== row) tbody.insertBefore(row, tbody.children[at] || null);
      at += 1;
    }
    for (const [key,row] of this.rows[kind]) if (!active.has(key)) { row.remove(); this.rows[kind].delete(key); }
    this.keepReachable(tbody);
    // A row that changed its place, or ended, takes the focus with it: it goes back to the row, or to the first one.
    if (focused && document.activeElement !== focused) (focused.isConnected ? focused : tbody.children[0])?.focus({ preventScroll: true });
    page.querySelector(".tm-count").textContent = this.countText(visible.length, items.length);
    this.updateSortIndicators(kind);
    page.querySelector(".tm-empty").hidden = visible.length !== 0;
  }

  countText(visible, total) { return visible < total ? this.t("{visible} of {total}", { visible, total }) : String(visible); }
  kindWord(kind) { return KIND_WORDS[kind] ? this.t(KIND_WORDS[kind]) : kind; }
  stateWord(state) { return PROCESS_STATES[state] ? this.t(PROCESS_STATES[state]) : state; }

  patchRow(kind,row,item) {
    row.classList.toggle("selected", this.selected?.key === row.dataset.key);
    if (kind === "applications") {
      this.patchAppIcon(row,item);
      row.querySelector(".tm-name-main").textContent = item.name; row.querySelector(".tm-name-main").dataset.i18nSkip = "";
      row.querySelector(".tm-name-sub").textContent = item.sharedRuntime ? `${this.kindWord(item.kind)} · ${this.t("Shares the desktop's processes")}` : this.kindWord(item.kind);
      row.querySelector(".cpu").innerHTML = item.sharedRuntime ? `<span class="tm-shared">${this.t("Shared")}</span>` : this.bar(this.num(item.cpu), Math.min(100,item.cpu));
      row.querySelector(".memory").textContent = item.sharedRuntime ? this.t("Shared") : this.bytes(item.memoryBytes);
      row.querySelector(".count").textContent = item.windowCount ? `${item.processCount || 0} · ${item.windowCount === 1 ? this.t("1 window") : this.t("{count} windows", { count: item.windowCount })}` : item.processCount;
      row.querySelector(".runtime").textContent = this.kindWord(item.kind);
    } else {
      row.querySelector(".tm-name-main").textContent = item.name; row.querySelector(".tm-name-main").dataset.i18nSkip = "";
      row.querySelector(".tm-name-sub").textContent = item.cmd;
      row.querySelector(".pid").textContent = item.pid;
      row.querySelector(".cpu").innerHTML = this.bar(this.num(item.cpu),Math.min(100,item.cpu));
      row.querySelector(".memory").textContent = this.bytes(item.mem || item.memoryBytes);
      row.querySelector(".state").textContent = this.stateWord(item.state);
      row.querySelector(".user").textContent = item.user;
    }
  }

  bar(label,value) { return `<div class="tm-bar-value"><span>${label}%</span><span class="tm-mini-bar"><span style="inline-size:${value}%"></span></span></div>`; }

  mergedApplications() {
    const applications = (this.snapshot.applications || []).map(item => ({ ...item }));
    const byRegistryId = new Map(applications.filter(item => item.registeredId).map(item => [String(item.registeredId).toLowerCase(),item]));
    const windowGroups = new Map();
    for (const windowState of this.windows) {
      const appId = String(windowState.appId || windowState.nativeAppId || "").trim();
      if (!appId || appId === "com.appmage.shell") continue;
      const key = appId.toLowerCase();
      const group = windowGroups.get(key) || { appId, name:windowState.title || appId, icon:windowState.icon, windows:[] };
      group.windows.push(windowState);
      if (windowState.active) group.name = windowState.title || group.name;
      windowGroups.set(key,group);
    }
    for (const [key,group] of windowGroups) {
      const existing = byRegistryId.get(key) || applications.find(item => String(item.name).toLowerCase() === String(group.name).toLowerCase());
      if (existing) {
        existing.windowCount = group.windows.length;
        existing.windows = group.windows;
        existing.appIcon ||= group.icon;
        continue;
      }
      applications.push({ id:`window:${group.appId}`, registeredId:group.appId, name:group.name, kind:String(group.appId).startsWith("org.appmage.") ? "AppMage" : "desktop", icon:"window", appIcon:group.icon || group.appId, cpu:0, memoryBytes:0, processCount:0, windowCount:group.windows.length, windows:group.windows, sharedRuntime:String(group.appId).startsWith("org.appmage.") });
    }
    return applications.sort((a,b) => Number(Boolean(b.windows?.some(windowState => windowState.active))) - Number(Boolean(a.windows?.some(windowState => windowState.active))) || b.cpu - a.cpu || b.memoryBytes - a.memoryBytes);
  }

  patchAppIcon(row,item) {
    const image = row.querySelector(".tm-app-icon img");
    const fallback = row.querySelector(".tm-app-icon i");
    fallback.className = `bi bi-${item.icon || "application"}`;
    const identity = item.appIcon || "";
    if (!identity) { image.hidden = true; image.removeAttribute("src"); return; }
    const source = `/assets/icons?name=${encodeURIComponent(identity)}`;
    if (image.dataset.source === source) return;
    image.dataset.source = source;
    image.hidden = false;
    image.onerror = () => { image.hidden = true; };
    image.onload = () => { image.hidden = false; };
    image.src = source;
  }

  patchSimpleRows(container,items,keyOf,patch) {
    const active = new Set();
    for (const item of items) {
      const key = keyOf(item); active.add(key);
      let row = container.querySelector(`[data-simple-key="${CSS.escape(key)}"]`);
      if (!row) { row = document.createElement("div"); row.dataset.simpleKey = key; }
      patch(row,item); container.appendChild(row);
    }
    [...container.children].forEach(row => { if (!active.has(row.dataset.simpleKey)) row.remove(); });
  }

  switchTab(id) {
    if (!this.pages[id]) return;
    this.activeTab = id;
    this.uiController?.setCurrentView?.(id);
    this.root.querySelectorAll(".tm-nav-btn").forEach(button => button.classList.toggle("active",button.dataset.tab === id));
    Object.entries(this.pages).forEach(([key,page]) => page.classList.toggle("active",key === id));
    this.titlebar?.sync();
    this.closeInspector();
    if (id === "services") this.refreshServices().catch(() => {});   // the failure is already shown on the page and logged
    if (id === "startup") this.refreshStartup().catch(() => {}); // the page displays the query failure
    if (["overview","performance","applications","processes"].includes(id)) this.queueSnapshot(this.snapshot);
    this.model?.notify();
  }

  changeSort(kind,key) {
    if (!this.sort[kind]) return;
    this.sort[kind] = [key,this.sort[kind][0] === key && this.sort[kind][1] === "desc" ? "asc" : "desc"];
    if (kind === "services") return this.renderServices(this.filter.services);
    this.queueSnapshot(this.snapshot);
  }

  updateSortIndicators(kind) {
    const page = this.pages[kind];
    if (!page || !this.sort[kind]) return;
    const [key,direction] = this.sort[kind];
    page.querySelectorAll("th[data-sort]").forEach(header => {
      if (header.dataset.sort === key) header.setAttribute("aria-sort",direction === "asc" ? "ascending" : "descending");
      else header.removeAttribute("aria-sort");
    });
  }

  inspect(kind,key) {
    this.selected = { kind,key };
    this.updateInspector();
    this.inspector.classList.add("open");
    this.queueSnapshot(this.snapshot);
    this.model?.notify();
  }

  updateInspector() {
    if (!this.selected) return;
    const item = this.selected.kind === "applications"
      ? this.mergedApplications().find(value => value.id === this.selected.key)
      : (this.snapshot.processes || []).find(value => value.key === this.selected.key);
    if (!item) return this.closeInspector();
    const process = this.selected.kind === "processes";
    const body = this.inspector.querySelector(".tm-inspector-body");
    // Build the controls once per inspected item; later samples only patch text, so the buttons (and their command bindings)
    // are stable elements instead of new ones every 1.5 s.
    const identity = `${this.selected.kind}:${this.selected.key}`;
    if (this._inspectorIdentity !== identity || !body.firstElementChild) {
      this.releaseCommandBindings?.(body);
      this._inspectorIdentity = identity;
      body.innerHTML = `<h2></h2><div class="tm-inspector-meta"></div><div class="tm-facts"><div class="tm-fact"><div class="tm-fact-label">${this.t("CPU")}</div><div class="tm-fact-value cpu"></div></div><div class="tm-fact"><div class="tm-fact-label">${this.t("Memory")}</div><div class="tm-fact-value memory"></div></div><div class="tm-fact"><div class="tm-fact-label">${this.t(process ? "State" : "Processes")}</div><div class="tm-fact-value third"></div></div><div class="tm-fact"><div class="tm-fact-label">${this.t(process ? "PID" : "Runtime")}</div><div class="tm-fact-value fourth"></div></div></div><div class="tm-actions">${process ? `<button class="tm-btn danger" data-action="end">${this.t("End task")}</button><button class="tm-btn danger" data-action="force">${this.t("Force stop")}</button>` : `<button class="tm-btn" data-action="show-processes">${this.t("View processes")}</button><button class="tm-btn danger" data-action="end-app">${this.t("End app")}</button>`}</div>`;
      // End task / Force stop stay delegated to performAction so a failure still shows the human error dialog.
    }
    body.querySelector("h2").textContent = item.name; body.querySelector("h2").dataset.i18nSkip = "";
    body.querySelector(".tm-inspector-meta").textContent = process ? item.cmd : this.kindWord(item.kind);
    body.querySelector(".cpu").textContent = `${this.num(item.cpu)}%`;
    body.querySelector(".memory").textContent = this.bytes(process ? item.mem || item.memoryBytes : item.memoryBytes);
    body.querySelector(".third").textContent = process ? this.stateWord(item.state) : item.processCount;
    body.querySelector(".fourth").textContent = process ? item.pid : this.kindWord(item.kind);
    const endApp = body.querySelector('[data-action="end-app"]');
    if (endApp) {
      endApp.disabled = this.endingApplication === item.id || !ApplicationEnder.canEnd(item);
      endApp.textContent = this.endingApplication === item.id ? this.t("Ending…") : this.t("End app");
      endApp.title = ApplicationEnder.canEnd(item) ? "" : this.t("This is part of the system and can't be ended here.");
    }
    const showProcesses = body.querySelector('[data-action="show-processes"]');
    if (showProcesses) {
      showProcesses.disabled = !Array.isArray(item.pids) || !item.pids.some(pid => Number.isInteger(pid) && pid > 1);
      showProcesses.title = showProcesses.disabled ? this.t("Per-application process attribution is unavailable") : "";
    }
  }

  closeInspector() { this.selected = null; this.inspector?.classList.remove("open"); this.queueSnapshot(this.snapshot); this.model?.notify(); }

  async performAction(action) {
    if (!this.selected) return;
    if (action === "show-processes") {
      return this.runCommand("task-manager.application.processes.show", { applicationId: this.selected.key });
    }
    if (action === "end-app") return this.endSelectedApplication();
    const item = (this.snapshot.processes || []).find(value => value.key === this.selected.key);
    if (!item) return;
    const force = action === "force";
    if (force && !await this.destructiveDialog(this.t("Force stop {name}? Unsaved work may be lost.",{name:item.name}),{title:this.t("Force stop process"),labels:{primary:this.t("Force stop"),secondary:this.t("Cancel")}})) return;
    this.lastCommandError = null;
    // The dialog above is the human confirmation, so it supplies confirmForce; the command does the identity check and verifies exit.
    const outcome = await this.runCommand("task-manager.process.stop", { key:item.key, pid:item.pid, force, confirmForce:force });
    if (outcome === null) await this.alertDialog(this.notEndedText(item.name),{title:this.t("Resources"),severity:"error",icon:"error"});
  }

  /** Ends the inspected app; one that stays open is said, and force is only ever the person's own choice. */
  async endSelectedApplication() {
    const item = this.mergedApplications().find(value => value.id === this.selected?.key);
    if (!item || this.endingApplication) return;
    const run = async (input) => {
      this.endingApplication = item.id;
      this.lastCommandError = null;
      this.updateInspector();
      const outcome = await this.runCommand("task-manager.application.end", { applicationId: item.id, ...input });
      this.endingApplication = null;
      if (this.selected) this.updateInspector();
      return outcome?.result ?? null;
    };
    const title = this.t("End app");
    let result = await run({});
    if (this.destroyed) return;
    if (result && !result.ended && result.canForce) {
      const question = result.state === "open"
        ? this.t("{name} is still open. It may be asking you about unsaved work, or it isn't responding. Force it to stop? Unsaved work is lost.", { name: item.name })
        : this.t("{name} has no windows left but is still running. Force it to stop? Unsaved work is lost.", { name: item.name });
      if (!await this.destructiveDialog(question, { title, labels: { primary: this.t("Force stop"), secondary: this.t("Cancel") } })) return;
      result = await run({ force: true, confirmForce: true });
    }
    if (this.destroyed || result?.ended) return;
    await this.alertDialog(result?.state === "open"
      ? this.t("{name} is still open. It may be asking you about unsaved work in its own window.", { name: item.name })
      : this.notEndedText(item.name), { title, severity: "error", icon: "error" });
  }

  /** Why something was not ended, in the person's words: the one refusal we can explain, else only that it failed. */
  notEndedText(name) {
    const needed = this.t(NEEDED_BY_COMPUTER);
    return this.lastCommandError?.message === needed ? needed : this.t("{name} could not be ended.", { name });
  }

  /** The one place a stop signal is sent; the contract command and the inspector buttons both end here. */
  async terminateProcess(item, force) {
    // expectedKey (pid:starttime) lets the backend refuse a recycled PID by kernel identity, not just by the number.
    const result = await this.rpc("SystemRpc.killProcess", { pid:item.pid, signal:force ? 9 : 15, expectedKey:item.key }, { elevationToken:this.elevationToken });
    return result?.code === "NEEDED_BY_COMPUTER" ? { ...result, error: this.t(NEEDED_BY_COMPUTER) } : result;
  }

  async refreshServices() {
    try {
      this.services = await this.rpc("SystemRpc.listServices",{ all:this.allScope },{ elevationToken:this.shownApproval }) || [];
      this.servicesError = null;
      this.servicesReadAt = Date.now();
    } catch (error) {
      // A failed query is not an empty list: keep the last rows, say plainly that they could not be refreshed, and let the
      // caller (refresh command, tab switch) see the failure.
      this.servicesError = { code: error.code || null, message: error.message };
      this.pages.services.querySelector(".tm-service-count").textContent = this.t("The services could not be read. Try again.");
      this.log.warn("Task Manager services query failed", { code: error.code, message: error.message });
      this.model?.notify();
      throw error;
    }
    this.renderServices(this.filter.services);
    this.model?.notify();
  }

  renderServices(filter="") {
    const tbody = this.pages.services.querySelector(".tm-services-body");
    const [sortKey,direction] = this.sort.services;
    const rows = this.services.filter(item => matchesSearch("services", item, filter)).sort((a,b) => {
      const result = String(a[sortKey] || "").localeCompare(String(b[sortKey] || ""),undefined,{ numeric:true });
      return direction === "asc" ? result : -result;
    });
    this.pages.services.querySelector(".tm-service-count").textContent = this.countText(rows.length, this.services.length);
    this.updateCounts();
    this.updateSortIndicators("services");
    tbody.replaceChildren(...rows.map(item => {
      const row = document.createElement("tr");
      row.dataset.key = item.name; row.dataset.kind = "services"; row.tabIndex = -1;
          for (const value of [item.name,item.scope,item.load,item.active,item.sub,item.desc]) { const cell=document.createElement("td"); cell.textContent=value; row.appendChild(cell); }
      const actions = !item.canControl ? [] : ["active", "activating"].includes(item.active) ? ["restart", "stop"] : ["start"];
      row.appendChild(this.actionCell(actions.map(action => ({ data: ["serviceAction", action], label: this.t(SERVICE_ACTIONS[action]), icon: SERVICE_ICONS[action], name: item.name }))));
      return row;
    }));
    this.keepReachable(tbody);
  }

  actionCell(actions) {
    const cell = document.createElement("td");
    for (const { data: [field, value], label, icon, name } of actions) {
      const button = document.createElement("button"), mark = document.createElement("i");
      button.type = "button"; button.className = "tm-btn tm-row-btn"; button.dataset[field] = value;
      button.title = label; button.setAttribute("aria-label", `${label}: ${name}`);
      mark.className = `bi bi-${icon}`;
      button.appendChild(mark); cell.appendChild(button);
    }
    return cell;
  }

  async refreshStartup() {
    try {
      const rows = await this.rpc("SystemRpc.listStartupApps");
      if (!Array.isArray(rows)) throw Object.assign(new Error("Invalid startup application response"), { code: "STARTUP_QUERY_FAILED" });
      this.startup = rows;
      this.startupError = null;
      this.startupReadAt = Date.now();
      this.pages.startup.querySelector(".tm-startup-count").textContent = "";
    } catch (error) {
      this.startupError = { code: error.code || null, message: error.message };
      this.pages.startup.querySelector(".tm-startup-count").textContent = this.t("The startup applications could not be read. Try again.");
      this.log.warn("Task Manager startup query failed", { code: error.code, message: error.message });
      this.model?.notify();
      throw error;
    }
    this.renderStartup(this.filter.startup);
    this.model?.notify();
  }

  renderStartup(filter="") {
    const tbody = this.pages.startup.querySelector(".tm-startup-body");
    const rows = this.startup.filter(item => matchesSearch("startup", item, filter));
    this.updateCounts();
    tbody.replaceChildren(...rows.map(item => {
      const row=document.createElement("tr");
      for (const value of [item.name,item.exec,item.comment || ""]) { const cell=document.createElement("td"); cell.textContent=value; row.appendChild(cell); }
      row.dataset.key = item.id; row.dataset.kind = "startup"; row.tabIndex = -1;
      row.appendChild(this.actionCell([{ data: ["removeStartup", ""], label: this.t("Don't start at login"), icon: "x-lg", name: item.name }]));
      return row;
    }));
    this.keepReachable(tbody);
  }

  refreshCurrent() {
    if (this.activeTab === "services") return this.refreshServices();
    if (this.activeTab === "startup") return this.refreshStartup();
    return this.readSample().then(snapshot => this.queueSnapshot(snapshot));
  }

  num(value,digits=1) { return Number(value || 0).toFixed(digits); }
  bytes(value) { const bytes=Math.max(0,Number(value)||0); const format=(number,unit) => `${number.toLocaleString(undefined,{ maximumFractionDigits:number < 10 ? 2 : number < 100 ? 1 : 0 })} ${unit}`; if (bytes>=1073741824) return format(bytes/1073741824,"GB"); if (bytes>=1048576) return format(bytes/1048576,"MB"); if (bytes>=1024) return format(bytes/1024,"KB"); return format(bytes,"B"); }
  duration(seconds=0) { const days=Math.floor(seconds/86400),hours=Math.floor(seconds%86400/3600),minutes=Math.floor(seconds%3600/60); return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`; }
  async render() { return this.container; }

  onLanguageChanged(language, dir) {
    super.onLanguageChanged?.(language, dir);
    this.setWindowTitle(this.t("Resources"));
    this.retranslateUi();
  }

  retranslateUi() {
    if (!this.root) return;
    const brand = this.root.querySelector(".tm-brand");
    if (brand) brand.textContent = this.t("System monitor");

    this.root.querySelectorAll(".tm-nav-btn").forEach(btn => {
      const tabId = btn.dataset.tab;
      const navItem = NAV.find(n => n[0] === tabId);
      if (navItem) {
        const span = btn.querySelector("span");
        if (span) span.textContent = this.t(navItem[1]);
      }
    });

    // Overview cards
    this.pages.overview?.querySelectorAll(".tm-card").forEach(card => {
      const cardId = card.dataset.card;
      const head = card.querySelector(".tm-card-head");
      const icon = cardId === "cpu" ? "cpu" : cardId === "memory" ? "memory" : cardId === "load" ? "activity" : "clock-history";
      const label = cardId === "cpu" ? "CPU" : cardId === "memory" ? "Memory" : cardId === "load" ? "System load" : "Uptime";
      if (head) head.innerHTML = `<i class="bi bi-${icon}"></i>${this.t(label)}`;
    });

    const seeAppsBtn = this.pages.overview?.querySelector(".tm-see-apps");
    if (seeAppsBtn) seeAppsBtn.textContent = this.t("See all");

    const topAppsTitle = this.pages.overview?.querySelector(".tm-section-title span");
    if (topAppsTitle) topAppsTitle.textContent = this.t("Top applications");

    const sectionTitles = this.pages.overview?.querySelectorAll(".tm-section-title");
    if (sectionTitles && sectionTitles[1]) {
      const pTitle = sectionTitles[1].querySelector("span:first-child");
      if (pTitle) pTitle.textContent = this.t("Resource pressure");
      const kPsi = sectionTitles[1].querySelector(".tm-live");
      if (kPsi) kPsi.textContent = this.t("Kernel PSI");
    }

    this.pages.overview?.querySelectorAll(".tm-pressure-row").forEach(row => {
      const p = row.dataset.pressure;
      const span = row.querySelector("span");
      if (span) span.textContent = this.t(p === "io" ? "Storage" : p[0].toUpperCase() + p.slice(1));
    });

    // Performance cards
    this.pages.performance?.querySelectorAll(".tm-perf-card").forEach(card => {
      const perfId = card.dataset.performance;
      const h2 = card.querySelector("h2");
      const label = perfId === "cpu" ? "Total CPU" : perfId === "memory" ? "Memory" : perfId === "disk" ? "Disk" : perfId === "network" ? "Network" : "GPU";
      if (h2) h2.textContent = this.t(label);
    });

    const coreH2 = this.pages.performance?.querySelector(".tm-core-section h2");
    if (coreH2) coreH2.textContent = this.t("Logical processors");

    this.titlebar?.sync();   // title, search, scope and health

    // Re-render table headers
    this.pages.applications?.querySelectorAll("th[data-sort]").forEach(th => {
      const s = th.dataset.sort;
      if (s === "name") th.textContent = this.t("Application");
      else if (s === "cpu") th.textContent = this.t("CPU");
      else if (s === "memoryBytes") th.textContent = this.t("Memory");
      else if (s === "processCount") th.textContent = this.t("Processes");
      else if (s === "kind") th.textContent = this.t("Runtime");
    });

    this.pages.processes?.querySelectorAll("th[data-sort]").forEach(th => {
      const s = th.dataset.sort;
      if (s === "name") th.textContent = this.t("Process");
      else if (s === "pid") th.textContent = this.t("PID");
      else if (s === "cpu") th.textContent = this.t("CPU");
      else if (s === "mem") th.textContent = this.t("Memory");
      else if (s === "state") th.textContent = this.t("State");
      else if (s === "user") th.textContent = this.t("User");
    });

    this.pages.services?.querySelectorAll("th[data-sort]").forEach(th => {
      const s = th.dataset.sort;
      if (s === "name") th.textContent = this.t("Service");
      else if (s === "scope") th.textContent = this.t("Scope");
      else if (s === "load") th.textContent = this.t("Load");
      else if (s === "active") th.textContent = this.t("Active");
      else if (s === "sub") th.textContent = this.t("State");
      else if (s === "desc") th.textContent = this.t("Description");
    });

    if (this.tx) {
      this.tx.applyTranslations(this.root);
    }

    this.queueSnapshot(this.snapshot);
  }

  destroy() {
    this.destroyed = true;
    this.model.dispose();
    this.releaseCommandBindings?.(this.inspector);
    const socket = this.appClient?.rpcClient?.socket;
    if (this.metricsHandler) socket?.off?.("system-metrics-snapshot",this.metricsHandler);
    if (this.windowHandler) socket?.off?.("desktop-window-state-changed",this.windowHandler);
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.rpc("SystemRpc.unsubscribeSystemMetrics",{ consumerId:this.consumerId }).catch(() => {});
    destroyTelemetryCharts(this);
    super.destroy();
  }
}

export default OsTaskManagerApp;
