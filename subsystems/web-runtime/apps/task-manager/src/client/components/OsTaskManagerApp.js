import { OsAppShellBase, command, state, contractError, destroyTelemetryCharts, updateTelemetryChart } from "@appmage/app-sdk";
import { TaskManagerModel, FILTER_VIEWS, SORT_KEYS, VIEWS } from "../TaskManagerModel.js";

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

const PROCESS_STATES = { R: "Running", S: "Sleeping", D: "I/O wait", T: "Stopped", Z: "Zombie", I: "Idle" };

// Longer than the slowest contract command (20 s deadline), so a settling command can never cause a dropped human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;

export class OsTaskManagerApp extends OsAppShellBase {
  readManagerState = state({
    id: "task-manager.state",
    description: "Read the bounded Task Manager state: current view, monitoring scope, selection, filters, sort order, table counts, health and headline metrics. Never includes process command lines.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  readTable = state({
    id: "task-manager.list",
    description: "Read one table (processes, applications, services or startup) as a bounded, filtered, sorted list of at most 100 rows. Process rows carry pid, name, user, state, cpu and memory but never the command line.",
    inputSchema: {
          type: "object",
          properties: { kind: filterView, query: { type: "string", maxLength: 128 }, limit: { type: "integer", minimum: 1, maximum: 100 }, sortBy: { type: "string", enum: SORT_ENUM }, direction: { type: "string", enum: ["asc", "desc"] } },
          required: ["kind"],
          additionalProperties: false
        },
    subscribe: notify => this.model.subscribe(notify)
  }, input => {
          if (input.sortBy && !(SORT_KEYS[input.kind] || []).includes(input.sortBy)) throw contractError("INVALID_COMMAND_INPUT", `Cannot sort ${input.kind} by ${input.sortBy}`);
          return this.model.list(input.kind, { query: input.query, limit: input.limit ?? 50, sortBy: input.sortBy, direction: input.direction });
        });

  showApplicationProcesses = command({
    id: "task-manager.application.processes.show", risk: "local-write",
    description: "Show the processes of one currently listed application workload by exact ID. Preserves that workload across sampler updates; refuses shared-runtime windows without authoritative process attribution. Selecting a normal view clears this subset.",
    inputSchema: { type: "object", properties: { applicationId: { type: "string", maxLength: 128 } }, required: ["applicationId"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: input => ({ passed: this.activeTab === "processes" && this.processApplicationId === input.applicationId && this.pages.processes.classList.contains("active"), applicationId: this.processApplicationId })
  }, input => this.model.showApplicationProcesses(input));

  openView = command({
    id: "task-manager.view.open", risk: "local-write",
    description: "Open one of the six Task Manager views: overview, performance, applications, processes, services or startup.",
    inputSchema: { type: "object", properties: { view }, required: ["view"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (_input, result) => ({ passed: this.activeTab === result.view && this.pages?.[result.view]?.classList?.contains?.("active") === true, currentView: this.activeTab })
  }, input => this.model.openView(input));

  setFilter = command({
    id: "task-manager.filter.set", risk: "local-write",
    description: "Set the search filter of the applications, processes, services or startup table (up to 128 printable characters; empty clears it).",
    inputSchema: { type: "object", properties: { view: filterView, query: { type: "string", maxLength: 128 } }, required: ["view", "query"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input, result) => {
          const stored = this.model.snapshot().filters[input.view];
          const expected = input.view === "applications" || input.view === "processes" ? input.query.toLowerCase() : input.query;
          const typed = input.view === "applications" || input.view === "processes" ? this.filter[input.view] : stored;
          return { passed: typed === expected && this.model.visibleRows(input.view) === result.visible, visible: this.model.visibleRows(input.view) };
        }
  }, input => this.model.setFilter(input));

  setSort = command({
    id: "task-manager.sort.set", risk: "local-write",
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
  }, input => this.model.inspect(input));

  dismissInspector = command({
    id: "task-manager.inspector.close", risk: "local-write",
    description: "Close the detail inspector.",
    inputSchema: empty,
    enabled: () => this.model.ready && Boolean(this.selected),
    verify: () => ({ passed: this.selected === null && this.inspector?.classList?.contains?.("open") !== true })
  }, () => this.model.closeInspector());

  refreshData = command({
    id: "task-manager.refresh", risk: "local-write",
    description: "Refresh the current view's data (metrics snapshot, services or startup entries) and report whether fresh data replaced the old.",
    inputSchema: empty,
    enabled: () => this.model.ready && ["overview", "performance", "applications", "processes", "services", "startup"].includes(this.activeTab),
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.replaced === true, view: result.view })
  }, () => this.model.refresh());

  releaseScope = command({
    id: "task-manager.scope.release", risk: "local-write",
    description: "Return from the all-users scope to the current-user scope and revoke the elevation token. Widening the scope needs a human administrator approval and is not available.",
    inputSchema: empty,
    enabled: () => this.model.ready && this.allScope === true,
    timeoutMs: 20_000,
    verify: () => ({ passed: this.allScope === false && !this.elevationToken })
  }, () => this.model.releaseScope());

  stopProcess = command({
    id: "task-manager.process.stop", risk: "destructive",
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
  }, input => this.model.stopProcess(input));
  /**
   * The view (or "Processes for <app>") is the title; one search in the centre filters the
   * current table (task-manager.filter.set with that view) and is hidden on Overview and Performance;
   * the monitoring scope (Processes, Services) and the health status trail. Widening the scope asks
   * an administrator, so that item is the person's own (human-only); returning is a command. Pressing
   * the health status refreshes the current view.
   */
  titlebarSpec() {
    const scoped = () => ["processes", "services"].includes(this.activeTab);
    const health = () => this.snapshot?.summary?.health || { level: "healthy", label: "System is running smoothly" };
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
    this.metricsHandler = snapshot => this.queueSnapshot(snapshot);
    socket?.on("system-metrics-snapshot", this.metricsHandler);
    this.windowHandler = windows => { this.windows = Array.isArray(windows) ? windows : []; this.queueSnapshot(this.snapshot); };
    socket?.on("desktop-window-state-changed", this.windowHandler);
    this.windows = await this.rpc("DesktopWindowRpc.listWindows").catch(() => []) || [];
    await this.subscribe();
    this.renewTimer = setInterval(() => this.subscribe().catch(() => {}), 20_000);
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
      this.rpc("DesktopWindowRpc.requestContextMenu", { type:"window", appId:"org.appmage.TaskManager", title:this.t("Resources"), x:event.screenX, y:event.screenY, windowInstanceId:new URLSearchParams(location.search).get("windowInstanceId") }).catch(() => {});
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
    return `<div class="tm-toolbar"><span class="tm-count"></span></div><div class="tm-table-shell"><table class="tm-table" data-table="${kind}"><thead><tr>${applications ? `<th data-sort="name" style="width:38%">${this.t("Application")}</th><th data-sort="cpu">${this.t("CPU")}</th><th data-sort="memoryBytes">${this.t("Memory")}</th><th data-sort="processCount">${this.t("Processes")}</th><th data-sort="kind">${this.t("Runtime")}</th>` : `<th data-sort="name" style="width:31%">${this.t("Process")}</th><th data-sort="pid">${this.t("PID")}</th><th data-sort="cpu">${this.t("CPU")}</th><th data-sort="mem">${this.t("Memory")}</th><th data-sort="state">${this.t("State")}</th><th data-sort="user">${this.t("User")}</th>`}</tr></thead><tbody></tbody></table><div class="tm-empty" hidden>${this.t("No matching results")}</div></div>`;
  }

  servicesMarkup() {
    return `<div class="tm-toolbar"><span class="tm-service-count"></span></div><div class="tm-table-shell"><table class="tm-table" data-table="services"><thead><tr><th data-sort="name" style="width:30%">${this.t("Service")}</th><th data-sort="scope">${this.t("Scope")}</th><th data-sort="load">${this.t("Load")}</th><th data-sort="active">${this.t("Active")}</th><th data-sort="sub">${this.t("State")}</th><th data-sort="desc" style="width:28%">${this.t("Description")}</th></tr></thead><tbody class="tm-services-body"></tbody></table></div>`;
  }

  startupMarkup() {
    return `<div class="tm-toolbar"><span class="tm-startup-count" role="status"></span></div><div class="tm-table-shell"><table class="tm-table"><thead><tr><th style="width:30%">${this.t("Application")}</th><th style="width:45%">${this.t("Command")}</th><th>${this.t("Comment")}</th></tr></thead><tbody class="tm-startup-body"></tbody></table></div>`;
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
      const row = event.target.closest("tr[data-key]");
      if (row) return this.runCommand("task-manager.inspect", { kind: row.dataset.kind, key: row.dataset.key });
      const action = event.target.closest("[data-action]");
      if (action && !action.dataset.agentCommandBound) return this.performAction(action.dataset.action);
    });
  }

  async subscribe() {
    const snapshot = await this.rpc("SystemRpc.subscribeSystemMetrics", { consumerId: this.consumerId, intervalMs: 1500, processes: true, allProcesses:this.allScope }, { elevationToken:this.elevationToken });
    if (snapshot) this.queueSnapshot(snapshot);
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
      } else {
        this.allScope = false;
        if (this.elevationToken) await this.rpc(
          "OSElevationRpc.revokeElevationToken",
          { elevationToken:this.elevationToken },
          { elevationToken:this.elevationToken }
        ).catch(() => null);
        this.elevationToken = null;
      }
      this.titlebar?.sync();
      await this.subscribe();
      if (this.activeTab === "services") await this.refreshServices();
    } catch (error) {
      this.allScope = false;
      this.elevationToken = null;
      const message = `Unable to change monitoring scope: ${error.message}`;
      await this.alertDialog(message,{ title:this.t("Resources"),severity:"error",icon:"error" });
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
    this.setCard("memory", `${this.num(memoryPercent)}%`, `${this.bytes(memory.usedBytes)} ${this.t("of")} ${this.bytes(memory.totalBytes)}`, history.map(x => x.memory?.totalBytes ? x.memory.usedBytes / x.memory.totalBytes * 100 : 0));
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
      row.querySelector(".tm-name-main").textContent = item.name;
      row.querySelector(".tm-name-sub").textContent = `${item.processCount} ${this.t(item.processCount === 1 ? "process" : "processes")}`;
      row.querySelector(".cpu").textContent = `${this.num(item.cpu)}% ${this.t("CPU")}`;
      row.querySelector(".memory").textContent = this.bytes(item.memoryBytes);
    });
  }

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
    if (known(gpu.memoryUsedBytes, gpu.memoryTotalBytes)) texts.push(`${this.bytes(gpu.memoryUsedBytes)} of ${this.bytes(gpu.memoryTotalBytes)}`);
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
    set("cpu",`${this.num(summary.cpuUsage)}%`,`${summary.cores?.length || navigator.hardwareConcurrency || 0} logical processors`,history.map(item => item.cpuUsage || 0));
    const memory = summary.memory || {};
    const memoryPercent = memory.totalBytes ? memory.usedBytes / memory.totalBytes * 100 : 0;
    set("memory",`${this.num(memoryPercent)}%`,`${this.bytes(memory.usedBytes)} of ${this.bytes(memory.totalBytes)} · ${this.bytes(summary.swap?.usedBytes)} swap`,history.map(item => item.memory?.totalBytes ? item.memory.usedBytes / item.memory.totalBytes * 100 : 0));
    const disk = summary.disk || {};
    const diskRead = history.map(item => item.disk?.readBytesPerSecond || 0), diskWrite = history.map(item => item.disk?.writeBytesPerSecond || 0);
    set("disk",`R ${this.bytes(disk.readBytesPerSecond)}/s`,`W ${this.bytes(disk.writeBytesPerSecond)}/s · ${this.num(disk.busyPercent)}% active · ${this.bytes(disk.usedBytes)} of ${this.bytes(disk.totalBytes)}`,diskRead,Math.max(1,...diskRead,...diskWrite),diskWrite);
    const network = summary.network || {};
    const networkRx = history.map(item => item.network?.receivedBytesPerSecond || 0), networkTx = history.map(item => item.network?.transmittedBytesPerSecond || 0);
    set("network",`↓ ${this.bytes(network.receivedBytesPerSecond)}/s`,`↑ ${this.bytes(network.transmittedBytesPerSecond)}/s · ${(network.interfaces || []).join(", ") || "No active interfaces"}`,networkRx,Math.max(1,...networkRx,...networkTx),networkTx);
    const gpuCards = summary.gpu?.cards || [];
    const gpu = gpuCards.find(item => item.supported) || gpuCards[0];
    set("gpu",gpu?.busyPercent !== null && gpu?.busyPercent !== undefined ? `${this.num(gpu.busyPercent)}%` : "Unavailable",gpu ? [gpu.driver, ...this.gpuMemoryTexts(gpu)].join(" · ") : "No DRM GPU detected",history.map(item => item.gpu?.cards?.[0]?.busyPercent || 0));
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
    let visible = items.filter(item => !query || `${item.name} ${item.cmd || ""} ${item.pid || ""} ${item.kind || ""}`.toLowerCase().includes(query));
    visible = [...visible].sort((a,b) => {
      const x = a[sortKey] ?? "", y = b[sortKey] ?? "";
      const result = typeof x === "string" ? x.localeCompare(String(y)) : Number(x)-Number(y);
      return direction === "asc" ? result : -result;
    }).slice(0,500);
    const active = new Set();
    for (const item of visible) {
      const key = kind === "processes" ? item.key : item.id;
      active.add(key);
      let row = this.rows[kind].get(key);
      if (!row) {
        row = document.createElement("tr");
        row.dataset.key = key; row.dataset.kind = kind;
        row.innerHTML = kind === "applications"
          ? `<td><div class="tm-name-cell"><span class="tm-app-icon"><img hidden alt=""><i></i></span><div><div class="tm-name-main"></div><div class="tm-name-sub"></div></div></div></td><td class="cpu"></td><td class="memory"></td><td class="count"></td><td class="runtime"></td>`
          : `<td><div class="tm-name-main"></div><div class="tm-name-sub"></div></td><td class="pid"></td><td class="cpu"></td><td class="memory"></td><td class="state"></td><td class="user"></td>`;
        this.rows[kind].set(key,row);
      }
      this.patchRow(kind,row,item);
      tbody.appendChild(row);
    }
    for (const [key,row] of this.rows[kind]) if (!active.has(key)) { row.remove(); this.rows[kind].delete(key); }
    page.querySelector(".tm-count").textContent = `${visible.length}${visible.length < items.length ? ` of ${items.length}` : ""}`;
    this.updateSortIndicators(kind);
    page.querySelector(".tm-empty").hidden = visible.length !== 0;
  }

  patchRow(kind,row,item) {
    row.classList.toggle("selected", this.selected?.key === row.dataset.key);
    if (kind === "applications") {
      this.patchAppIcon(row,item);
      row.querySelector(".tm-name-main").textContent = item.name;
      row.querySelector(".tm-name-sub").textContent = item.sharedRuntime ? `${item.kind} · shared AppMage runtime` : item.kind;
      row.querySelector(".cpu").innerHTML = item.sharedRuntime ? `<span class="tm-shared">${this.t("Shared")}</span>` : this.bar(this.num(item.cpu), Math.min(100,item.cpu));
      row.querySelector(".memory").textContent = item.sharedRuntime ? "Shared" : this.bytes(item.memoryBytes);
      row.querySelector(".count").textContent = item.windowCount ? `${item.processCount || 0} · ${item.windowCount} win` : item.processCount;
      row.querySelector(".runtime").textContent = item.kind;
    } else {
      row.querySelector(".tm-name-main").textContent = item.name;
      row.querySelector(".tm-name-sub").textContent = item.cmd;
      row.querySelector(".pid").textContent = item.pid;
      row.querySelector(".cpu").innerHTML = this.bar(this.num(item.cpu),Math.min(100,item.cpu));
      row.querySelector(".memory").textContent = this.bytes(item.mem || item.memoryBytes);
      row.querySelector(".state").textContent = PROCESS_STATES[item.state] || item.state;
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
      body.innerHTML = `<h2></h2><div class="tm-inspector-meta"></div><div class="tm-facts"><div class="tm-fact"><div class="tm-fact-label">${this.t("CPU")}</div><div class="tm-fact-value cpu"></div></div><div class="tm-fact"><div class="tm-fact-label">${this.t("Memory")}</div><div class="tm-fact-value memory"></div></div><div class="tm-fact"><div class="tm-fact-label">${process ? "State" : "Processes"}</div><div class="tm-fact-value third"></div></div><div class="tm-fact"><div class="tm-fact-label">${process ? "PID" : "Runtime"}</div><div class="tm-fact-value fourth"></div></div></div><div class="tm-actions">${process ? `<button class="tm-btn danger" data-action="end">${this.t("End task")}</button><button class="tm-btn danger" data-action="force">${this.t("Force stop")}</button>` : `<button class="tm-btn" data-action="show-processes">${this.t("View processes")}</button>`}</div>`;
      // End task / Force stop stay delegated to performAction so a failure still shows the human error dialog.
    }
    body.querySelector("h2").textContent = item.name;
    body.querySelector(".tm-inspector-meta").textContent = process ? item.cmd : `${item.kind} workload`;
    body.querySelector(".cpu").textContent = `${this.num(item.cpu)}%`;
    body.querySelector(".memory").textContent = this.bytes(process ? item.mem || item.memoryBytes : item.memoryBytes);
    body.querySelector(".third").textContent = process ? PROCESS_STATES[item.state] || item.state : item.processCount;
    body.querySelector(".fourth").textContent = process ? item.pid : item.kind;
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
    const item = (this.snapshot.processes || []).find(value => value.key === this.selected.key);
    if (!item) return;
    const force = action === "force";
    if (force && !await this.destructiveDialog(this.t("Force stop {name}? Unsaved work may be lost.",{name:item.name}),{title:this.t("Force stop process"),labels:{primary:this.t("Force stop"),secondary:this.t("Cancel")}})) return;
    this.lastCommandError = null;
    // The dialog above is the human confirmation, so it supplies confirmForce; the command does the identity check and verifies exit.
    const outcome = await this.runCommand("task-manager.process.stop", { key:item.key, pid:item.pid, force, confirmForce:force });
    if (outcome === null) await this.alertDialog(this.t("Unable to stop process: {error}",{error:this.lastCommandError?.message||this.t("Unknown error")}),{title:this.t("Resources"),severity:"error",icon:"error"});
  }

  /** The one place a stop signal is sent; the contract command and the inspector buttons both end here. */
  terminateProcess(item, force) {
    // expectedKey (pid:starttime) lets the backend refuse a recycled PID by kernel identity, not just by the number.
    return this.rpc("SystemRpc.killProcess", { pid:item.pid, signal:force ? 9 : 15, expectedKey:item.key }, { elevationToken:this.elevationToken });
  }

  async refreshServices() {
    try {
      this.services = await this.rpc("SystemRpc.listServices",{ all:this.allScope },{ elevationToken:this.elevationToken }) || [];
      this.servicesError = null;
      this.servicesReadAt = Date.now();
    } catch (error) {
      // A failed query is not an empty list: keep the last rows, say plainly that they could not be refreshed, and let the
      // caller (refresh command, tab switch) see the failure.
      this.servicesError = { code: error.code || null, message: error.message };
      this.pages.services.querySelector(".tm-service-count").textContent = this.t("Unable to read services: {error}", { error: error.message });
      this.log.warn("Task Manager services query failed", { code: error.code, message: error.message });
      this.model?.notify();
      throw error;
    }
    this.renderServices(this.filter.services);
    this.model?.notify();
  }

  renderServices(filter="") {
    const tbody = this.pages.services.querySelector(".tm-services-body");
    const query = filter.toLowerCase();
    const [sortKey,direction] = this.sort.services;
    const rows = this.services.filter(item => !query || `${item.name} ${item.scope} ${item.desc}`.toLowerCase().includes(query)).sort((a,b) => {
      const result = String(a[sortKey] || "").localeCompare(String(b[sortKey] || ""),undefined,{ numeric:true });
      return direction === "asc" ? result : -result;
    });
    this.pages.services.querySelector(".tm-service-count").textContent = `${rows.length}${rows.length < this.services.length ? ` of ${this.services.length}` : ""}`;
    this.updateCounts();
    this.updateSortIndicators("services");
    tbody.replaceChildren(...rows.map(item => {
      const row = document.createElement("tr");
          for (const value of [item.name,item.scope,item.load,item.active,item.sub,item.desc]) { const cell=document.createElement("td"); cell.textContent=value; row.appendChild(cell); }
      return row;
    }));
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
      this.pages.startup.querySelector(".tm-startup-count").textContent = this.t("Unable to read startup applications: {error}", { error: error.message });
      this.log.warn("Task Manager startup query failed", { code: error.code, message: error.message });
      this.model?.notify();
      throw error;
    }
    this.renderStartup(this.filter.startup);
    this.model?.notify();
  }

  renderStartup(filter="") {
    const tbody = this.pages.startup.querySelector(".tm-startup-body");
    const query = filter.toLowerCase();
    const rows = this.startup.filter(item => !query || `${item.name} ${item.exec}`.toLowerCase().includes(query));
    this.updateCounts();
    tbody.replaceChildren(...rows.map(item => {
      const row=document.createElement("tr");
      for (const value of [item.name,item.exec,item.comment || ""]) { const cell=document.createElement("td"); cell.textContent=value; row.appendChild(cell); }
      return row;
    }));
  }

  refreshCurrent() {
    if (this.activeTab === "services") return this.refreshServices();
    if (this.activeTab === "startup") return this.refreshStartup();
    return this.rpc("SystemRpc.getSystemMetricsSnapshot").then(snapshot => this.queueSnapshot(snapshot));
  }

  num(value,digits=1) { return Number(value || 0).toFixed(digits); }
  bytes(value) { const bytes=Math.max(0,Number(value)||0); const format=(number,unit) => `${number.toLocaleString(undefined,{ maximumFractionDigits:number < 10 ? 2 : number < 100 ? 1 : 0 })} ${unit}`; if (bytes>=1073741824) return format(bytes/1073741824,"GB"); if (bytes>=1048576) return format(bytes/1048576,"MB"); if (bytes>=1024) return format(bytes/1024,"KB"); return format(bytes,"B"); }
  duration(seconds=0) { const days=Math.floor(seconds/86400),hours=Math.floor(seconds%86400/3600),minutes=Math.floor(seconds%3600/60); return days ? `${days}d ${hours}h` : hours ? `${hours}h ${minutes}m` : `${minutes}m`; }
  async render() { return this.container; }

  onLanguageChanged(language, dir) {
    super.onLanguageChanged?.(language, dir);
    this.setWindowTitle(this.t("Task Manager"));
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
