import { OsAppShellBase, command, state, escapeHtml, loadSanitizer, renderUntrusted } from "@appmage/app-sdk";
import { AppCenterModel, APP_ID_LIMIT, VIEWS, OPERATIONS, CONTAINER_ACTIONS } from "../AppCenterModel.js";
import { canLaunchCatalogRecord, latestTerminalTasks } from "../AppCenterState.js";
import { MyCreationsView, StoreDetailsSection, storePublisher } from "../StoreViews.js";
import { AutomaticUpdatesView } from "../AutomaticUpdatesView.js";
import { CATALOG_NOTICE_WORDS, CatalogRefreshSchedule, FirstSignal, catalogFailure, catalogNotice, networkActionBlock, problemFromError } from "../CatalogNetworkNotice.js";
import { appName, appNameMark } from "@appmage/app-sdk/app-name";
import { holdModal, isOffline, painted, pressKeys } from "@appmage/app-sdk/component";
import { sessionFormatsTag, watchSessionFormats } from "@appmage/app-sdk/region-formats";


/** Refusals of a Box (Android, Windows, Linux tools) that boxProblemText explains one by one. */
// The first plan of a new Box downloads and reads its package lists: about 30 seconds for Ubuntu on a fast line.
// The same limit as the Assistant's `app plan`; the dialog says after a moment what it waits for.
const PLAN_WAIT_MS = 180_000;
const SLOW_PLAN_MS = 5_000;
const BOX_PROBLEMS = new Set(["BOX_BUSY", "BOX_NEEDS_CLEANUP", "BOX_RAM_BUSY", "BOX_RAM_LIMIT", "BOX_MIN_RAM", "BOX_DISK_FULL", "BOX_PREREQUISITE", "BOX_NETWORK_UNGUARDED"]);
/** How long a change that was cut off by a log out or restart is still named, unless it was done after all or tried again. */
const INTERRUPTED_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;
const empty = { type: "object", additionalProperties: false };
const provider = { type: "string", maxLength: 64 };
const appId = { type: "string", maxLength: APP_ID_LIMIT };
const exact = { type: "object", properties: { provider, id: appId }, required: ["provider", "id"], additionalProperties: false };
const confirm = { type: "boolean" };

async function admitted(domain, taskId) {
  if (!taskId) return { passed: false, reason: "NO_TASK_ID" };
  const tasks = await domain.app.rpc("TaskRunnerRpc.listTasks");
  const task = (tasks || []).find(item => item.id === taskId);
  return { passed: Boolean(task) && task.status !== "failed" && task.status !== "cancelled", taskId, status: task?.status ?? null };
}

// Longer than the slowest contract command, so a settling command can never cause a dropped human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;
/** The most apps one catalogue read brings (the service's own limit); cards are laid out as the person scrolls. */
const CATALOG_LIMIT = 500;

export class OsAppCenterApp extends OsAppShellBase {
  readAppCenterState = state({
    id: "appcenter.state", private: { none: "the view, its counts, the words in its search field and the app a link asked for" }, returns: "others",
    description: "Read the App Center view, filters, loading state, `setup` (Discover shows a format whose default Box has to be created first, with appcenter.box.create), status line, counts (`checkingUpdates`: the sources are still being asked, so `updates` may grow; `total` over `listed`: more match than are listed), open dialog, active task count and whether the administrator unlock is held. `linkedApp`: the app a link or a file asked for that can't be shown or installed now, with the reason. Contains no catalog text.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.snapshot());

  readCatalog = state({
    id: "appcenter.catalog", private: { none: "apps the stores offer and which are installed, as the window lists them" }, returns: "others",
    description: "List the applications of the current view (Discover catalog, or Manage updates then installed), at most 100 rows per page, with install/remove/launch capability and the running task.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 }, limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0, maximum: 100000 }, section: { type: "string", enum: ["updates", "installed"] } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.list(input));

  readTasks = state({
    id: "appcenter.tasks", private: { none: "installs, removals and updates with their progress and errors" }, returns: "others",
    description: "List install, removal and update tasks known to the window (at most 50) with status, progress and error text.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => ({ tasks: this.model.taskList() }));

  readRepositories = state({
    id: "appcenter.repositories",
    description: "List configured custom repositories (provider, id, name, url, enabled).",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => ({ repositories: this.model.repositoryList() }));

  setView = command({
    id: "appcenter.view.set", risk: "local-write", everyday: true,
    description: "Switch between the Discover catalog, the Library (installed apps and updates; the value is manage) and My creations (what the person built and its store submissions). Verified against the view switch in the title bar and a finished catalog load.",
    inputSchema: { type: "object", properties: { view: { type: "string", enum: VIEWS } }, required: ["view"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (input) => ({ passed: this.view === input.view && this.titlebar?.shownValue("appcenter.view.set") === input.view && this.busy !== true, view: this.view })
  }, input => this.model.setView(input));

  setSearch = command({
    id: "appcenter.search.set", risk: "local-write", everyday: true,
    description: "Set the search text of the current view (Discover and Library keep separate search text). Verified against the search box in the title bar and the reloaded list.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 128 } }, required: ["query"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (input) => ({ passed: this.model.snapshot().filters.query === input.query && this.titlebar?.shownValue("appcenter.search.set") === input.query && this.busy !== true, listed: this.model.records().length })
  }, input => this.model.setQuery(input));

  setFilters = command({
    id: "appcenter.filter.set", risk: "local-write", everyday: true,
    description: "Set the content type (Discover only), format and/or category filter to one of the values the window offers. Verified against the selects and the reloaded list.",
    inputSchema: { type: "object", properties: { contentType: { type: "string", maxLength: 32 }, format: { type: "string", maxLength: 64 }, category: { type: "string", maxLength: 64 } }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (input) => {
          const filters = this.model.snapshot().filters;
          const passed = (input.contentType === undefined || filters.contentType === input.contentType) && (input.format === undefined || filters.format === input.format) && (input.category === undefined || filters.category === input.category) && this.busy !== true;
          return { passed, filters };
        }
  }, input => this.model.setFilters(input));

  refreshCatalog = command({
    id: "appcenter.refresh", risk: "local-write", everyday: true,
    description: "Re-read provider state and the current view's list from the owning App Center service. Verified by the provider state having been replaced.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result.replaced === true && this.busy !== true, providers: result.providers })
  }, () => this.model.refresh());

  openDetails = command({
    id: "appcenter.details.open", risk: "local-write",
    description: "Open the details dialog of one application listed in the current view, by exact provider and id. Verified by the dialog being shown and the owning service answering for the same id.",
    inputSchema: exact,
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input) => {
          const detail = this.model.snapshot().detail;
          const remote = await this.rpc("AppCenterRpc.getAppDetails", { provider: input.provider, appId: input.id }).catch(() => null);
          return { passed: detail.open === true && Boolean(remote) && (remote.id ?? input.id) === input.id, dialogOpen: detail.open, serviceKnowsApp: Boolean(remote) };
        }
  }, input => this.model.openDetails(input));

  closeDetails = command({
    id: "appcenter.details.close", risk: "local-write", everyday: true,
    description: "Close the open App Center dialog (details, repositories or logs). Verified by no dialog remaining.",
    inputSchema: empty,
    enabled: () => this.model.ready && Boolean(this.workspaceHost?.querySelector?.(".ac-modal-backdrop")),
    verify: () => ({ passed: !this.workspaceHost.querySelector(".ac-modal-backdrop") })
  }, () => this.model.closeDetails());

  manageBoxes = command({
    id: "appcenter.boxes.open", risk: "local-write", evidence: "result",
    description: "Open the Boxes workload in Machines or its creation dialog when the workload is absent.",
    inputSchema: empty,
    timeoutMs: 15_000
  }, () => this.model.openDestination("org.appmage.Machines", "boxes"));

  createCatalogBox = command({
    id: "appcenter.box.create", risk: "local-write", evidence: "result",
    description: "Download the runtime and create the default Box that a format needs before its packages can be listed (Ubuntu or Arch Linux packages). Only while Discover shows that format and offers it: `setup` in appcenter.state names the profile. Needs confirm:true. Answers when the task was admitted; read `setup.active`, then the catalog.",
    inputSchema: { type: "object", properties: { profile: { type: "string", maxLength: 32 }, confirm }, required: ["profile", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000
  }, input => this.model.createCatalogBox(input));

  enableDisplay = command({
    id: "appcenter.box.display.enable", risk: "local-write", evidence: "result",
    description: "Let the programs of the default Box that holds this installed package show windows. It counts for ALL current and future apps in that Box, so say so and ask first. Only for a record with displayOff: true in appcenter.catalog. Needs confirm:true. Answers when the task was admitted; displayOff goes away once it is done.",
    inputSchema: { type: "object", properties: { provider, id: appId, confirm }, required: ["provider", "id", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000
  }, input => this.model.enableDisplay(input));

  openRepositories = command({
    id: "appcenter.repositories.open", risk: "local-write",
    description: "Open the repositories dialog (list, add and remove custom repositories; App Center lists no apps from them). Verified by the dialog being shown.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: () => ({ passed: this.model.snapshot().repositoriesOpen === true })
  }, () => this.model.openRepositories());

  listTasks = command({
    id: "appcenter.tasks.list", risk: "read",
    description: "List the install, removal and update tasks shown in the App Center queue (at most 50) with status, progress and error text. Verified against the task service's own list.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
          const server = await this.rpc("TaskRunnerRpc.listTasks").catch(() => null);
          const known = new Set((server || []).map(task => task.id));
          return { passed: Array.isArray(server) && result.tasks.every(task => known.has(task.id)), listed: result.tasks.length, serviceTasks: Array.isArray(server) ? server.length : null };
        }
  }, () => ({ tasks: this.model.taskList() }));

  launchApp = command({
    id: "appcenter.app.launch", risk: "local-write",
    description: "Open an installed application listed in the current view, by exact provider and id. Verify the application window or the attached Box terminal session.",
    inputSchema: exact,
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input, result) => {
          if (result.terminalAttached) return { passed: true, terminalAttached: true };
          if (result.windowObserved) return { passed: true, windowObserved: true };
          for (let attempt = 0; attempt < 20; attempt++) {
            const windows = await this.rpc("DesktopWindowRpc.listWindows").catch(() => []);
            if ((windows || []).some(item => item.appId === result.windowAppId &&
                (!result.windowInstanceId || item.windowInstanceId === result.windowInstanceId))) {
              return { passed: true, windowObserved: true };
            }
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          return { passed: false, windowObserved: false };
        }
  }, input => this.model.launch(input));

  setHidden = command({
    id: "appcenter.app.hidden.set", risk: "local-write",
    description: "Hide or unhide one application in the catalog by exact provider and id (a user preference, reversible). Verified by the listed record's hidden flag after the reload.",
    inputSchema: { type: "object", properties: { provider, id: appId, hidden: { type: "boolean" } }, required: ["provider", "id", "hidden"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (input) => { const record = this.model.find(input.provider, input.id, { required: false }); return { passed: record ? (record.hidden === true) === input.hidden : input.hidden === true, listed: Boolean(record) }; }
  }, input => this.model.setHidden(input));

  changeApp = command({
    id: "appcenter.app.change", risk: "destructive", asksPerson: true,
    sameAction: { "AppCenterRpc.install": "The service asks for the administrator where one is needed; this command asks the person every time, and no profile lets it run without that.", "AppCenterRpc.update": "The service asks for the administrator where one is needed; this command asks the person every time, and no profile lets it run without that.", "AppCenterRpc.uninstall": "The service asks for the administrator where one is needed; this command asks the person every time, and no profile lets it run without that." },
    description: "DESTRUCTIVE to the installed set: install, uninstall or update one application by exact provider and id. Needs confirm:true; never prompts for administrator approval and fails with ELEVATION_REQUIRED if the user has not unlocked it. Verified only by the task being admitted: completion is read from appcenter.tasks and the installed list.",
    inputSchema: { type: "object", properties: { operation: { type: "string", enum: OPERATIONS }, provider, id: appId, box: { type: "string", maxLength: 64 }, approved: { type: "string", maxLength: 64 }, repository: { type: "string", maxLength: 64 }, confirm }, required: ["operation", "provider", "id", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: (_input, result) => admitted(this.model, result.taskId)
  }, input => this.model.change(input));

  updateAllApps = command({
    id: "appcenter.updates.install", risk: "outward", asksPerson: true,
    intents: ["update my apps", "update all my apps", "update everything in the App Center", "install all app updates", "bring my apps up to date"],
    sameAction: { "AppCenterRpc.install": "The service asks for the administrator where one is needed; this command asks the person every time, and no profile lets it run without that.", "AppCenterRpc.update": "The service asks for the administrator where one is needed; this command asks the person every time, and no profile lets it run without that.", "AppCenterRpc.uninstall": "The service asks for the administrator where one is needed; this command asks the person every time, and no profile lets it run without that." },
    description: "Update every application that has an update, or only those of `provider`. Needs confirm:true. Returns `started` (one task each), and what was left alone: `review` (packages whose exact changes a person approves one by one with appcenter.app.change), `locked` (needs administrator mode, which only the user unlocks) and `failed` (could not be started); `unchecked` names sources whose updates could not be looked up. Verified only by the started tasks being admitted: completion is read from appcenter.tasks.",
    inputSchema: { type: "object", properties: { provider, confirm }, required: ["confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (_input, result) => {
      const tasks = await Promise.all(result.started.map(item => admitted(this.model, item.taskId)));
      return { passed: tasks.every(task => task.passed), started: tasks.length };
    }
  }, input => this.model.updateAll(input));

  setAutomaticUpdates = command({
    id: "appcenter.updates.automatic.set", risk: "local-write",
    intents: ["turn off automatic app updates", "stop updating this app by itself"],
    description: "Turn automatic updates on or off for all apps, or with provider and id for one app. Verified by reading the state back from the service.",
    inputSchema: { type: "object", properties: { enabled: { type: "boolean" }, provider, id: appId }, required: ["enabled"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async input => {
      const { enabled, off } = await this.rpc("AppCenterRpc.getAutomaticUpdates");
      const left = off.some(app => app.provider === input.provider && app.appId === input.id);
      return { passed: input.provider ? left !== input.enabled : enabled === input.enabled, enabled };
    }
  }, input => this.model.setAutomaticUpdates(input));

  addRepository = command({
    id: "appcenter.repository.add", risk: "outward", destinations: { url: "fetch" },
    description: "Add (or replace) a custom repository for one application format. Its apps are NOT listed or installed by App Center (result: appsListed false); they are installed with `flatpak install --user <repository> <app-id>` in Terminal, so say so to the user. Needs confirm:true. Verified by the service listing it.",
    inputSchema: { type: "object", properties: { provider, id: { type: "string", maxLength: 64 }, name: { type: "string", maxLength: 128 }, url: { type: "string", maxLength: 512 }, confirm }, required: ["provider", "id", "url", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input) => { const state = await this.rpc("AppCenterRpc.getState"); return { passed: (state?.repositories || []).some(repo => repo.provider === input.provider && repo.id === input.id) }; }
  }, input => this.model.addRepository(input));

  removeRepository = command({
    id: "appcenter.repository.remove", risk: "destructive",
    description: "Remove a custom repository by exact provider and id. Needs confirm:true. Verified by the service no longer listing it.",
    inputSchema: { type: "object", properties: { provider, id: { type: "string", maxLength: 64 }, confirm }, required: ["provider", "id", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input) => { const state = await this.rpc("AppCenterRpc.getState"); return { passed: !(state?.repositories || []).some(repo => repo.provider === input.provider && repo.id === input.id) }; }
  }, input => this.model.removeRepository(input));

  applyInstalledContent = command({
    id: "appcenter.content.apply", risk: "local-write", evidence: "result",
    description: "Apply an installed trusted content extension by id. Needs confirm:true. Not independently verifiable beyond the service accepting it (verification is reported unsupported).",
    inputSchema: { type: "object", properties: { id: appId, confirm }, required: ["id", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000
  }, input => this.model.applyContent(input));

  controlContainer = command({
    id: "appcenter.container.control", risk: "local-write",
    description: "Start or stop an installed curated container by id; the action must match its current state. Needs confirm:true. Verified by re-reading the container record.",
    inputSchema: { type: "object", properties: { id: appId, action: { type: "string", enum: CONTAINER_ACTIONS }, confirm }, required: ["id", "action", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000,
    verify: async (input) => {
          const installed = await this.rpc("AppCenterRpc.listInstalled", { provider: "oci" });
          const record = (installed || []).find(item => item.id === input.id);
          return { passed: Boolean(record) && (record.running === true) === (input.action === "start"), running: record?.running ?? null };
        }
  }, input => this.model.controlContainer(input));

  readContainerLogs = command({
    id: "appcenter.container.logs", risk: "read",
    description: "Read the last lines (default 300, at most 2000) of an installed curated container's log, bounded to 30000 characters in the result.",
    inputSchema: { type: "object", properties: { id: appId, tail: { type: "integer", minimum: 1, maximum: 2000 } }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 30_000
  }, input => this.model.containerLogs(input));

  cancelTask = command({
    id: "appcenter.task.cancel", intents: ["cancel the app installation", "stop installing this app"], risk: "local-write",
    description: "Cancel an install, update or removal by task id (appcenter.tasks) while it is `cancellable`: it waits in the queue or still downloads. Nothing is left half installed, and an app being updated keeps its version.",
    inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 64 } }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: async ({ id }) => {
      const task = (await this.rpc("TaskRunnerRpc.listTasks") || []).find(item => item.id === id);
      return { passed: task?.status === "cancelled", status: task?.status || null };
    }
  }, input => this.model.cancelTask(input));

  openContainerCli = command({
    id: "appcenter.container.cli", intents: ["open the command line of my redis container", "open the redis command line"], risk: "local-write", evidence: "result",
    description: "Open the command line of a running installed curated container (its own client, for example redis-cli) in a new Terminal tab, by id. Only containers that have one.",
    inputSchema: { type: "object", properties: { id: appId }, required: ["id"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 15_000
  }, input => this.model.openContainerCli(input));

  openAccount = command({
    id: "appcenter.account.open", risk: "local-write", evidence: "result",
    description: "Open the AppMage Account (sign in, manage the account) in Settings > Online accounts, from the account button in App Center's title bar. Signing in itself stays the person's to do.",
    inputSchema: empty,
    timeoutMs: 15_000
  }, () => this.model.openDestination("org.appmage.Settings", "appmage-account"));

  constructor(config) {
    super({ appId: "org.appmage.AppCenter", title: "App Center", menuEnabled: true, titlebar: (app) => app.titlebarSpec(), ...config });
    this.discoverProvider = "all";
    this.discoverCategory = "all";
    this.discoverContentType = "all";
    this.discoverType = "all";
    this.discoverQuery = "";
    this.manageProvider = "all";
    this.manageCategory = "all";
    this.manageQuery = "";
    this.view = "discover";
    this.state = { providers: [], repositories: [] };
    this.apps = [];
    this.busy = false;
    this.catalogRequest = 0;
    this.backgroundRefreshTimer = null;
    this.taskReconcileTimer = null;
    this.taskReconcileInFlight = false;
    this.featuredIndex = 0;
    this.elevationTokens = this.approvals;   // by scope
    // Set immediately on click, cleared only on terminal task state — the
    // card/button's disabled state must never depend on taskForApp() finding
    // a match in this.activeTasks in time for the very next re-render. That
    // matching is correct once activeTasks catches up, but there's a real
    // window right after clicking where it hasn't yet, and a re-render
    // during that window (patchTaskPresentations replaces the button's
    // entire innerHTML) would otherwise silently re-enable a button whose
    // install/removal is already in flight.
    this.pendingAppOperations = new Map();
    this.displayRequests = new Set();
    this.boxTasks = new Map();
    this.pendingSetups = new Set();
    this.automaticUpdates = new AutomaticUpdatesView(this);
    this.model = new AppCenterModel({ app: this, isLive: () => !this.destroyed });
    this.applyStyles("OsAppCenterApp-style", this.constructor.styles);
    // App Center renders its own install/removal progress (queue panel + card
    // progress bars). The desktop-wide transient status toast duplicates the
    // same task and, unlike App Center's own UI, has no dismiss control — so
    // it's suppressed for the duration this window is open. App Center runs
    // in its own WebKitGTK window (a separate JS realm from the desktop
    // shell), so this has to round-trip through the server via RPC, not a
    // same-window CustomEvent.
    this.rpc("AppCenterRpc.setAppCenterOpen", { open: true }).catch(() => {});
  }

  /** destroy() says it too, but nothing waits for that. */
  async keepLastChanges(options) {
    await Promise.all([super.keepLastChanges(options), options?.closing && this.rpc("AppCenterRpc.setAppCenterOpen", { open: false }).catch(() => {})]);
  }

  requiresElevation(provider) { return this.state.providers.find(item => item.id === provider)?.scope === "system"; }
  get provider() { return this.view === "discover" ? "all" : this.manageProvider; }
  get query() { return this.view === "discover" ? this.discoverQuery : this.manageQuery; }
  get category() { return this.view === "discover" ? this.discoverCategory : this.manageCategory; }
  isBuiltIn(app) { return Boolean(app?.builtIn || (app?.provider === "appmage" && app?.version === "system")); }
  canInstall(app) {
    return !app.installed && !this.isBuiltIn(app) && app.capabilities?.install !== false &&
      app.available !== false && app.runtimeState !== "unsupported";
  }
  canRemove(app) { return Boolean(app?.capabilities?.remove ?? (app?.installed && !this.isBuiltIn(app))); }
  canLaunch(app) { return canLaunchCatalogRecord(app); }
  iconSrc(icon, fallback = "system-run") {
    const value = String(icon || fallback);
    return value.startsWith("/assets/") ? value : `/assets/icons?name=${encodeURIComponent(value)}`;
  }

  installAction(app, className = "ac-action", disabled = false) {
    if (this.isBuiltIn(app)) return `<span class="ac-built-in"><i class="bi bi-shield-check"></i> ${this.t("Built in")}</span>`;
    if (!app.installed && !this.canInstall(app)) return `<span class="ac-built-in">${this.escape(app.reason ? this.tKnown(app.reason) : this.t("Not available"))}</span>`;
    if (app.installed && !this.canRemove(app)) return `<span class="ac-built-in"><i class="bi bi-check-circle"></i> ${this.t(app.contentType === "subsystem" ? "Installed" : "Managed")}</span>`;
    const blocked = !app.installed && !disabled ? this.networkBlockAttrs() : "";
    return `<button class="${className} ${app.installed ? "danger" : "primary"}" data-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}" data-repository="${this.escape(app.repository || "")}" data-installed="${Boolean(app.installed)}" data-name="${this.escape(app.name || app.id)}" ${disabled ? "disabled" : ""}${blocked}>${this.t(app.installed ? "Remove" : "Install")}</button>`;
  }

  /**
   * Install and Update download, so they are off while the availability resolver says
   * network.internet is not available (offline, or a network sign-in page), with its words as the
   * reason. Remove and Open stay available. Patched in place when the signal changes.
   */
  networkBlockAttrs() {
    const reason = networkActionBlock(this.networkAnswer);
    return reason ? ` disabled data-network-blocked="true" title="${this.escape(this.t(reason))}"` : "";
  }

  applyNetworkActionBlock() {
    const reason = networkActionBlock(this.networkAnswer);
    this.workspaceHost?.querySelectorAll?.('button[data-installed="false"], button.ac-update, button.ac-store-update-btn').forEach(button => {
      if (reason) {
        if (button.disabled && !button.dataset.networkBlocked) return; // off for another reason (a running task)
        button.disabled = true;
        button.dataset.networkBlocked = "true";
        button.title = this.t(reason);
      } else if (button.dataset.networkBlocked) {
        button.disabled = false;
        delete button.dataset.networkBlocked;
        button.removeAttribute("title");
      }
    });
  }

  /** The network notice for this moment (CatalogNetworkNotice.js), from the signal and the last catalog read. */
  networkNotice() {
    return catalogNotice({ connectivity: this.connectivityState, problem: this.catalogProblem, savedCopy: this.catalogSavedCopy, networkAnswer: this.networkAnswer });
  }

  networkNoticeText(notice) {
    return [notice.words, notice.note].filter(Boolean).map(words => this.t(words)).join(" ");
  }

  /** Every change of the one connectivity signal: say so, switch network actions, refresh on reconnect. */
  async connectivityChanged(connectivity) {
    this.connectivityState = connectivity;
    this.networkAnswer = await this.rpc("AvailabilityRpc.check", { id: "network.internet" }).catch(() => null);
    this.firstSignal?.arrived();
    if (this.destroyed || this.connectivityState !== connectivity) return;
    this.refreshSchedule?.connectivityChanged(connectivity);
    this.applyNetworkActionBlock();
    this.showNetworkNotice();
  }

  /** The notice in the status line, or in the empty grid's panel when nothing could be listed. */
  showNetworkNotice() {
    if (this.view === "creations") return;
    if (this.workspaceHost?.querySelector?.(".ac-grid .ac-connection-error")) { this.renderConnectionError(); return; }
    const notice = this.networkNotice();
    const status = this.workspaceHost?.querySelector?.(".ac-status");
    if (notice) {
      this.networkStatusText = this.networkNoticeText(notice);
      // A network condition is said plainly, never in the error colour (spec §4).
      this.setStatus(this.networkStatusText, "notice");
    } else if (this.networkStatusText && status?.textContent === this.networkStatusText) {
      this.networkStatusText = null;
      this.setStatus("");
    }
  }

  containerAccessSection(details) {
    if (details?.contentType !== "container" || !details.running || !details.endpoints || !Object.keys(details.endpoints).length) return "";
    const rows = Object.entries(details.endpoints).map(([containerPort, hostPort]) => {
      return `<div style="display:flex; align-items:center; justify-content:space-between; gap:10px; padding:9px 12px; border-radius:var(--os-radius-sm); background:var(--os-surface-2, var(--bs-tertiary-bg));">
        <span style="font-size:var(--os-text-sm); font-family:var(--app-font-terminal);">${this.escape(hostPort)}<span style="opacity:.6;"> ${this.escape(this.t("(container port {port})", { port: containerPort }))}</span></span>
        <span style="display:flex; gap:6px;">
          <button class="ac-icon-btn ac-copy-endpoint" data-endpoint="${this.escape(hostPort)}" aria-label="${this.t("Copy address")}" style="inline-size:30px; block-size:30px;"><i class="bi bi-copy"></i></button>
        </span>
      </div>`;
    }).join("");
    return `<div>
      <h4 style="font-size: var(--os-text-sm); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0 0 8px;">${this.t("Access")}</h4>
      <p style="margin:0 0 10px; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color));">${this.t("Connect using a client on your machine, or open the web UI if one is listed.")}</p>
      <div style="display:flex; flex-direction:column; gap:6px;">${rows}</div>
    </div>`;
  }

  containerActions(app, manage = false) {
    if (app?.contentType !== "container" || !app.installed) return "";
    const action = app.running ? "stop" : "start";
    const cliBtn = app.running && app.cliCommand?.length ? `<button class="ac-container-cli" data-id="${this.escape(app.id)}"><i class="bi bi-terminal-split"></i> ${this.t("CLI")}</button>` : "";
    return `<button class="ac-container-control" data-id="${this.escape(app.id)}" data-action="${action}"><i class="bi bi-${app.running ? "stop-fill" : "play-fill"}"></i> ${this.t(app.running ? "Stop" : "Start")}</button>${cliBtn}<button class="ac-container-logs" data-id="${this.escape(app.id)}"><i class="bi bi-terminal"></i> ${this.t("Logs")}</button>${app.updateAvailable && !manage ? `<button class="ac-action ac-update" data-id="${this.escape(app.id)}" data-provider="oci"${this.networkBlockAttrs()}><i class="bi bi-arrow-repeat"></i> ${this.t("Update")}</button>` : ""}`;
  }

  contentActions(app) {
    return app?.capabilities?.apply
      ? `<button class="ac-apply" data-id="${this.escape(app.id)}"><i class="bi bi-check2-circle"></i> ${this.t("Apply")}</button>`
      : "";
  }

  matchesTask(task, app) {
    return Boolean(app && (!task.providerId || task.providerId === app.provider) &&
      (task.appId === app.id || (app.provider === "subsystem" && task.appId === `subsystem:${app.id}`)));
  }

  taskForApp(app) {
    let latest;
    for (const task of this.activeTasks || []) {
      if (!this.matchesTask(task, app)) continue;
      if (["pending", "running", "paused"].includes(task.status)) return task;
      if (!latest || (task.endTime || task.startTime || 0) >= (latest.endTime || latest.startTime || 0)) latest = task;
    }
    return latest;
  }

  // Clears the immediate-disable flag (see pendingAppOperations in the
  // constructor) once the real task it stood in for reaches a terminal
  // state — otherwise a button could stay artificially disabled forever
  // after a successful/failed install that didn't go through
  // submitChange's own try/catch (e.g. picked up via the reconciliation
  // poller rather than this window's own click).
  clearPendingForTerminalTask(task) {
    if (!task || !["completed", "failed", "cancelled"].includes(task.status) || !this.pendingAppOperations?.size) return;
    for (const [key, taskId] of this.pendingAppOperations) {
      if (taskId && taskId === task.id) this.pendingAppOperations.delete(key);
    }
  }

  /**
   * The app's last change, when it failed while this window was open, or was cut off by a log out, a restart or a crash and is
   * still not done. A later change replaces it, and success ends it.
   */
  failedTaskFor(app) {
    const task = this.taskForApp(app);
    if (task?.status !== "failed") return null;
    if (task.endTime >= this.taskWatchStartedAt) return task;
    if (task.metadata?.problemCode !== "INTERRUPTED" || Date.now() - task.endTime > INTERRUPTED_SHOWN_MS) return null;
    const record = this.visibleApp(app.provider, app.id) || app;
    const open = task.type?.includes("uninstall") ? record.installed : task.type?.includes("update") ? record.updateAvailable : !record.installed;
    return open ? task : null;
  }

  /** What failed and what to do, in the person's words. The service's own text stays in the log and in Tasks. */
  taskProblemText(task) {
    if (task.metadata?.problemCode === "INTERRUPTED") {
      // Every source but the host extensions puts the version before back, or never touched it.
      return task.type?.includes("uninstall") ? this.t("Removing it was interrupted, for example by a log out or a restart. Remove it again.")
        : !task.type?.includes("update") ? this.t("Installing it was interrupted, for example by a log out or a restart. Install it again.")
        : task.providerId === "subsystem" ? this.t("Updating it was interrupted, for example by a log out or a restart. Update it again.")
        : this.t("Updating it was interrupted, for example by a log out or a restart. The version you had still works. Update it again.");
    }
    const what = task.type?.includes("uninstall") ? this.t("It couldn't be removed.")
      : task.type?.includes("update") ? this.t("It couldn't be updated.") : this.t("It couldn't be installed.");
    const code = task.metadata?.problemCode;
    const next = code === "PERMISSIONS_ADDED" ? this.t("The new version asks for more permissions. Open its details to review them and update.")
      : BOX_PROBLEMS.has(code) ? this.boxProblemText({ code })
      : ["STORE_UNREACHABLE", "STORE_UNAVAILABLE"].includes(code) ? this.t("The store can't be reached. Check the internet connection, then try again.")
      : code === "UPDATE_UNDONE" ? this.t("The version you had is still in place. Tasks shows what went wrong.")
      : code === "UPDATE_NOT_UNDONE" ? this.t("The version you had doesn't start either. Its logs say why; your data is still there.")
      : code === "ENOSPC" ? this.t("There isn't enough free disk space for this. Free some space, then try again.")
      : this.t("Try again. Tasks shows what went wrong.");
    return `${what} ${next}`;
  }

  /** What to know before installing (FlatpakSource.notices), on the card and in the details; not in the Library, where it is too late. */
  appNotice(app) {
    return app.notice ? `<p class="ac-notice" data-testid="ac-notice"><i class="bi bi-info-circle" aria-hidden="true"></i> <span>${this.escape(this.tKnown(app.notice))}</span></p>` : "";
  }

  /** An installed line its publisher no longer updates (unified-app-center.md §17.1). */
  supportNote(app) {
    if (!app.supportEnded || !app.installed) return "";
    const words = app.successor ? this.t("Its publisher no longer updates this version. It keeps working. To move on, install the newer one and bring your data over.") : this.t("Its publisher no longer updates this version. It keeps working.");
    return `<p class="ac-notice" data-testid="ac-support-ended"><i class="bi bi-info-circle" aria-hidden="true"></i> <span>${words}</span></p>`;
  }

  taskProblem(app) {
    const task = this.failedTaskFor(app);
    return task ? `<p class="ac-problem" role="alert"><i class="bi bi-exclamation-triangle" aria-hidden="true"></i> ${this.escape(this.taskProblemText(task))}</p>` : "";
  }

  taskProgressActions(task, compact = false) {
    const { text, label, value } = this.taskProgressView(task, compact);
    return `<div class="ac-progress-container" data-task="${this.escape(task.id || "")}" style="width:${compact ? "160px" : "100%"}">
      <div class="ac-progress-line"><span>${this.escape(text)}</span>${task.cancellable ? `<button type="button" class="ac-task-cancel" data-task="${this.escape(task.id)}">${this.t("Cancel")}</button>` : ""}</div>
      <progress aria-label="${this.escape(label)}" max="100"${value === null ? "" : ` value="${value}"`}></progress>
    </div>`;
  }

  /** Show TASK's progress in HOST. The same task is updated in place, so its Cancel button is not replaced under the pointer or the focus. */
  showTaskProgress(host, task, compact = false) {
    const box = host.querySelector?.(".ac-progress-container");
    if (!box?.dataset || box.dataset.task !== task.id || Boolean(box.querySelector(".ac-task-cancel")) !== Boolean(task.cancellable)) {
      host.innerHTML = this.taskProgressActions(task, compact);
      this.wireTaskCancel(host);
      return;
    }
    const { text, label, value } = this.taskProgressView(task, compact);
    box.querySelector("span").textContent = text;
    const bar = box.querySelector("progress");
    bar.setAttribute("aria-label", label);
    if (value === null) bar.removeAttribute("value"); else bar.setAttribute("value", value);
  }

  wireTaskCancel(root, done = () => {}) {
    root.querySelectorAll?.(".ac-task-cancel").forEach(button => button.addEventListener("click", async event => {
      event.stopPropagation();
      button.disabled = true;
      const result = await this.runCommand("appcenter.task.cancel", { id: button.dataset.task });
      if (result) this.setStatus(this.t("Cancelled"));
      else {
        this.setStatus(this.t("It can't be cancelled any more. It is being finished."), true);
        button.disabled = false;
      }
      done();
    }));
  }

  taskProgressView(task, compact) {
    const transfer = task.metadata || {};
    const running = task.status === "running";
    const measurable = running && !transfer.indeterminate;
    const progress = Math.max(0, Math.min(100, Number(task.progress) || 0));
    const phase = { "waiting-for-box": "Close apps and Terminal tabs in this Box to continue.", download: transfer.runtimeTransfer ? "Downloading runtime" : "Downloading", verify: "Verifying...", setup: "Starting..." }[task.phase];
    const operation = task.type === "app-uninstall" ? "Removing" : task.type === "app-update" ? "Updating" : "Installing";
    const label = this.t(task.status === "paused" ? "Paused" : running ? phase || operation : "Queued");
    const reference = transfer.totalBytes || transfer.downloadedBytes || 0;
    const [scale, unit] = reference < 1024 ? [1, "B"] : reference < 1048576 ? [1024, "KiB"] : [1048576, "MiB"];
    const bytes = n => (Number(n) / scale).toFixed(scale === 1 ? 0 : 1);
    const amount = task.phase === "download" && !compact
      ? " · " + bytes(transfer.downloadedBytes || 0) + (transfer.totalBytes ? " / " + bytes(transfer.totalBytes) : "") + " " + unit
      : "";
    const text = label + (measurable ? " (" + progress + "%)" : "") + amount;
    return { text, label, value: measurable ? progress : null };
  }

  displayAction(app) {
    if (!app.installed || !app.displayRequest) return "";
    return `<button class="ac-action ac-display" data-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}">${this.t("Enable display")}</button>`;
  }

  async offerDisplay(provider, appId) {
    if (!this.state.providers.some(source => source.id === provider && source.transactionPlan)) return;
    let request, dialog;
    try {
      const record = await this.rpc("AppCenterRpc.getAppDetails", { provider, appId });
      const grant = record?.displayRequest;
      if (this.destroyed || !record?.installed || !grant?.boxId || grant.boxId !== record.boxId ||
          this.displayRequests.has(grant.boxId) || this.workspaceHost.querySelector("dialog[open]")) return;
      request = grant.boxId;
      this.displayRequests.add(request);
      dialog = this.el("dialog", "ac-box-plan");
      dialog.innerHTML = `<form method="dialog"><strong>${this.escape(record.packageName)} · <span data-i18n-skip>${this.escape(grant.name)}</span></strong>
        <section>${this.escape(this.t("Allow all current and future apps in this Box to show windows?"))}</section>
        <footer><button class="ac-action" value="cancel" autofocus>${this.t("Not now")}</button>
        <button class="ac-action primary" value="allow">${this.t("Allow")}</button></footer></form>`;
      this.workspaceHost.appendChild(dialog);
      const closed = new Promise(resolve => { dialog.onclose = resolve; });
      dialog.showModal();
      await closed;
      if (this.destroyed || dialog.returnValue !== "allow") return;
      await this.submitDisplay(request, provider, appId);
      request = null;
    } catch (error) {
      this.setStatus(this.boxProblemText(error), true);
    } finally {
      dialog?.remove();
      if (request) this.displayRequests.delete(request);
    }
  }

  /** Turn the display of a Box on; the button (after its question) and the command both end here. */
  async submitDisplay(boxId, provider, appId) {
    this.displayRequests.add(boxId);   // before the answer: a second call meanwhile finds it under way
    let taskId;
    try { ({ taskId } = await this.rpc("MachinesComponentRpc.configureBox", { name: boxId, display: "on" })); } catch (error) { this.displayRequests.delete(boxId); throw error; }
    this.boxTasks.set(taskId, { request: boxId, provider, appId });
    this.scheduleTaskReconciliation(100);
    return taskId;
  }

  catalogActions(app, manage = false) {
    const task = this.taskForApp(app);
    if (task && ["running", "pending", "paused"].includes(task.status)) return this.taskProgressActions(task, manage);
    if (this.awaitingInventory?.has(task?.id)) return `<span role="status">${this.escape(this.t("Loading..."))}</span>`;
    // Rendered the instant the click handler fires, independent of whether
    // taskForApp() has picked up the real task yet — see the comment on
    // pendingAppOperations in the constructor for why that gap is real.
    if (this.pendingAppOperations?.has(`${app.provider}:${app.id}`)) return this.taskProgressActions({ status: "pending", progress: 0, type: "app-install" }, manage);
    const problem = this.taskProblem(app);
    if (!manage) return `${problem}${this.canLaunch(app) ? `<button class="ac-action ac-launch" data-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}">${this.t("Open")}</button>` : ""}${this.displayAction(app)}${this.contentActions(app)}${this.containerActions(app)}${this.installAction(app)}`;
    return `${problem}${app.updateAvailable ? `<button class="ac-action ac-update" data-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}"${this.networkBlockAttrs()}><i class="bi bi-arrow-repeat"></i> ${this.t("Update")}</button>` : ""}${this.canLaunch(app) ? `<button class="ac-action ac-launch" data-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}"><i class="bi bi-play-fill"></i> ${this.t("Open")}</button>` : ""}${this.displayAction(app)}${this.contentActions(app)}${this.containerActions(app, true)}${app.updateAvailable ? "" : this.installAction(app)}<button class="ac-action-icon ac-hide-app ${app.hidden ? "is-hidden" : ""}" title="${this.t(app.hidden ? "Unhide app" : "Hide app")}" data-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}" data-hidden="${Boolean(app.hidden)}" style="margin-inline-start:6px;"><i class="bi ${app.hidden ? "bi-eye" : "bi-eye-slash"}"></i></button>`;
  }

  /** Which sources' updates could not be looked up: nothing is called up to date on their account. */
  uncheckedNote() {
    const names = (this.uncheckedUpdates || []).map(source => this.t(source.name));
    if (!names.length) return "";
    const why = this.networkNotice();
    return `<p class="ac-unchecked" role="status"><i class="bi bi-exclamation-triangle"></i> <span>${this.escape(this.t("Updates could not be checked for: {names}.", { names: names.join(", ") }))}${why ? ` ${this.escape(this.networkNoticeText(why))}` : ""}</span>
      <button type="button" class="ac-check-again">${this.t("Try again")}</button></p>`;
  }

  visibleApp(provider, id) {
    return this.model.find(provider, id, { required: false });
  }

  patchTaskPresentations(task) {
    const grid = this.workspaceHost?.querySelector(".ac-grid");
    if (!grid) return;
    grid.querySelectorAll("[data-app-id]").forEach(element => {
      if (task && !this.matchesTask(task, { provider: element.dataset.provider, id: element.dataset.appId })) return;
      const app = this.visibleApp(element.dataset.provider, element.dataset.appId);
      const host = element.querySelector(this.view === "manage" ? ".ac-list-actions" : ".ac-card-actions");
      if (!app || !host) return;
      const manage = this.view === "manage";
      const active = this.taskForApp(app);
      if (active && ["running", "pending", "paused"].includes(active.status)) return this.showTaskProgress(host, active, manage);
      host.innerHTML = this.catalogActions(app, manage);
      this.wireCatalogActions(host);
    });
  }

  /**
   * App Center's title bar. The view switch, search, install queue and account replace
   * the sidebar and the tall header; every item runs an App Center command.
   */
  titlebarSpec() {
    const active = () => (this.activeTasks || []).filter(task => ["pending", "running", "paused"].includes(task.status));
    return {
      title: false,
      leading: [{
        kind: "segmented", command: "appcenter.view.set", param: "view", label: "View", priority: 95,
        value: () => this.view,
        options: [
          { value: "discover", label: "Discover", icon: "compass" },
          { value: "manage", label: "Library", icon: "collection" },
          { value: "creations", label: "My creations", icon: "stars" }
        ]
      }],
      center: { id: "appcenter.search.set", kind: "search", command: "appcenter.search.set", param: "query", placeholder: "Search apps", shortcut: "Ctrl+F",
        priority: 85, minWidth: 140, maxWidth: 320, value: () => this.query, hidden: () => this.view === "creations" },
      trailing: [
        { id: "appcenter.queue", kind: "status", command: "appcenter.tasks.list", icon: "download", label: "Installation queue", priority: 60,
          badge: () => active().length || null, hidden: () => active().length === 0, popover: (body, result) => this.renderQueuePopover(body, result) },
        { id: "appcenter.account", kind: "account", label: "AppMage Account", priority: 70,
          avatar: () => this.accountAvatar(), badge: () => (this.elevationTokens.held("app.install") ? this.t("Admin") : null),
          items: [
            { command: "appcenter.account.open", label: () => (this.account?.signedIn ? "Manage account" : "Sign in"), icon: "person-gear" },
            { command: "appcenter.view.set", input: { view: "creations" }, label: "My creations", icon: "stars" },
            { heading: "Administrator" },
            { id: "appcenter.unlock", humanOnly: true, label: () => (this.elevationTokens.held("app.install") ? "Lock administrator mode" : "Unlock administrator mode"), icon: "shield-lock", onActivate: () => this.toggleElevation() }
          ] }
      ]
    };
  }

  accountAvatar() {
    const account = this.account || {};
    if (!account.signedIn) return { icon: "person-circle", name: this.t("Not signed in"), detail: this.t("AppMage Account") };
    const name = account.publisher?.displayName || account.email || this.t("AppMage Account");
    const initials = String(name).split(/[\s@.]+/u).filter(Boolean).slice(0, 2).map(part => part[0]).join("");
    return { initials, name, detail: account.email && account.email !== name ? account.email : this.t("AppMage Account") };
  }

  /** The account shown on the title bar's avatar (background; the window never waits for it). */
  loadAccount() {
    return this.rpc("AppStoreRpc.status").then(status => {
      if (this.destroyed) return;
      this.account = status && status.ok !== false ? status : { signedIn: false };
      this.titlebar?.sync();
    }).catch(error => this.log.debug("App Center: account status unavailable", { message: error?.message }));
  }

  async initialize() {
    this.createShell();
    this.workspaceHost.classList.add("ac-workspace");
    this.stopPressKeys = pressKeys(this.workspaceHost, { press: ".ac-card, .ac-list-row" });
    this.stopFormats = watchSessionFormats({ rpc: (method, params) => this.rpc(method, params), socket: this.socket, onChange: () => { if (this.view === "manage" && this.library) this.renderApps(); } });
    this.setMenuModel([
      { labelKey: "Manage repositories", icon: "database-gear", commandId: "appcenter.repositories.open" },
      { labelKey: "Manage Boxes", icon: "boxes", commandId: "appcenter.boxes.open" },
      { labelKey: "Refresh", icon: "arrow-clockwise", hint: "Ctrl+R", commandId: "appcenter.refresh" },
      { type: "separator" },
      { labelKey: "Close", icon: "x-lg", hint: "Alt+F4", action: () => window.AppMageWindow?.control("close") }
    ]);
    this.renderWorkspace();
    this.renderLoadingSkeleton();
    this.titlebar?.sync();
    this.loadAccount();
    // Signal that the application window itself is ready before catalog I/O.
    // This prevents the runtime's launch indicator from overlapping App Center.
    await super.initialize();
    await painted();
    window.AppMageLoader?.hide();

    // Active tasks load in the background: the window must not wait on it.
    this.taskWatchStartedAt = Date.now();
    this.activeTasks = [];
    this.rpc("TaskRunnerRpc.listTasks").catch(() => []).then(tasks => {
      if (this.destroyed) return;
      const known = new Set((this.activeTasks || []).map(task => task.id));
      this.activeTasks = [...(Array.isArray(tasks) ? tasks : []).filter(task => !known.has(task.id)), ...(this.activeTasks || [])];
      this.reconcileCatalogTasks();
      this.renderQueue();
    });

    this.catalogTab = this.launchParameter("tab");
    this.catalogLink = ({ appId, tab } = {}) => {
      if (appId !== "org.appmage.AppCenter" || !tab?.startsWith("catalog/")) return;
      this.catalogTab = tab;
      if (this.catalogLoadedOnce) this.openCatalogTab();
    };
    this.socket?.on("app:open-tab", this.catalogLink);

    // Listen for task progress and updates
    if (this.socket) {
      this.socket.on("task-progress", (task) => {
        if (task.type?.includes("install") || task.type?.includes("uninstall") || task.type?.includes("update")) {
          if (!this.activeTasks) this.activeTasks = [];
          const idx = this.activeTasks.findIndex(t => t.id === task.id);
          this.observeTaskCompletion(task, this.activeTasks[idx]);
          if (idx !== -1) {
            this.activeTasks[idx] = task;
          } else {
            this.activeTasks.push(task);
          }
          this.clearPendingForTerminalTask(task);
          this.patchCatalogTaskState(task);
          this.patchTaskPresentations(task);
          this.renderQueue();
          this.updateDetailModal(task);
        }
      });

      this.socket.on("task-list-updated", (tasks) => {
        this.applyTaskList(tasks);
        this.patchTaskPresentations();
        this.renderQueue();
        
        const modal = this.workspaceHost.querySelector(".ac-modal-backdrop");
        if (modal) {
          const appId = modal.querySelector(".ac-details-action")?.dataset.id;
          if (appId) {
            const task = this.taskForApp(modal.querySelector(".ac-details-action").dataset);
            this.updateDetailModal(task, appId);
          }
        }
      });

      this.socket.on("subsystem-state-changed", async (data) => {
        await this.refresh();
      });
      this.socket.on("app-center-automatic-updates-changed", async () => {
        await this.automaticUpdates.load();
        if (!this.destroyed && this.view === "manage" && !this.busy) this.renderApps();
      });
      this.socket.on("app-center-content-changed", change => this.contentChanged(change));
      this.socket.on("app-center-runtime-state-changed", (record) => {
        const current = this.visibleApp(record?.provider, record?.id);
        if (!current) return;
        Object.assign(current, record);
        this.patchTaskPresentations({ providerId: current.provider, appId: current.id });
      });
    }

    // The one connectivity signal. Offline App Center says so and waits (no retries);
    // when the signal is back it refreshes once, at once. A service that did not answer is asked
    // again with backoff (CatalogNetworkNotice.js).
    this.catalogProblem = null;
    this.catalogSavedCopy = false;
    this.refreshSchedule = new CatalogRefreshSchedule({ refresh: () => this.runCommand("appcenter.refresh") });
    // A failed read is worded only once the signal (or its deadline) is known: until then the
    // neutral loading state stays, so "offline" never flashes as a red error first.
    this.firstSignal = new FirstSignal();
    this.onConnectivity(connectivity => { this.connectivityChanged(connectivity).catch(error => this.log.warn("Connectivity update failed", error)); });

    // Catalog I/O (OSPortal, providers) can take many seconds on a bad network.
    // The window is already usable, so say what is loading instead of blocking
    // the app loader, and name a slow or unreachable catalog explicitly.
    this.catalogLoadedOnce = false;
    this.refresh({ fast: true }).finally(() => {
      this.catalogLoadedOnce = true;
      if (this.catalogTab) this.openCatalogTab();
      clearTimeout(this.slowCatalogTimer);
      const el = this.workspaceHost?.querySelector(".ac-status");
      if (el && /^(Loading catalog|Catalog is slow)/u.test(el.textContent || "")) this.setStatus("");
    });
    this.setStatus(this.t("Loading catalog…"));
    this.slowCatalogTimer = setTimeout(() => {
      if (!this.destroyed && !this.catalogLoadedOnce) this.setStatus(this.t("Catalog is slow or unreachable. Still trying…"));
    }, 8000);
    this.scheduleCatalogRefresh();
  }

  async openCatalogTab() {
    const tab = this.catalogTab;
    this.catalogTab = null;
    const [kind, provider, format, encoded] = tab.split("/");
    let id;
    try { id = decodeURIComponent(encoded || ""); } catch { return; }
    if (kind !== "catalog" || !id) return;
    const missing = otherwise => this.setLinkedApp({ tab, provider, id, problem: this.linkProblem(otherwise) });
    const source = this.state?.providers?.find(entry => entry.id === provider && entry.runtimeType === format);
    if (!source?.available) { missing(source || !this.state ? "source-unavailable" : "unknown"); return; }
    const link = this.activeCatalogLink = Symbol();
    this.discoverType = format;
    this.discoverCategory = this.discoverContentType = "all";
    this.discoverQuery = id;
    // Use the existing view command for one filtered read, then open only
    // a real, listed result. No launch or install via a navigation link.
    const shown = await this.runCommand("appcenter.view.set", { view: "discover" });
    if (link !== this.activeCatalogLink) return;
    if (!shown || this.model?.find(provider, id, { required: false }) === null) { missing("unknown"); return; }
    this.setLinkedApp(null);
    await this.runCommand("appcenter.details.open", { provider, id });
  }

  /** Why a linked app has no page now. The network is named first: it is what the person can change. */
  linkProblem(otherwise) {
    const notice = this.networkNotice();
    return notice && notice.kind !== "saved-copy" ? notice.kind : otherwise;
  }

  /** The app a link asked for and could not be shown ({ tab, provider, id, problem }), said above the list; null takes it away. */
  setLinkedApp(linked) {
    this.linkedApp = linked;
    this.model?.notify();
    this.workspaceHost?.querySelector(".ac-linked-app")?.remove();
    const grid = this.workspaceHost?.querySelector(".ac-grid");
    if (!linked || !grid) return;
    const bar = this.el("div", "ac-linked-app");
    bar.setAttribute("role", "status");
    const button = (label, primary, run) => {
      const item = this.el("button", `btn btn-sm ${primary ? "btn-primary" : "btn-outline-secondary"}`, this.t(label));
      item.type = "button";
      item.addEventListener("click", run);
      return item;
    };
    bar.append(this.el("span", "", this.linkedAppText()), button("Try again", true, () => this.retryLinkedApp()), button("Close", false, () => this.setLinkedApp(null)));
    grid.before(bar);
  }

  linkedAppText() {
    const { id, problem } = this.linkedApp, app = id.split(".").at(-1), words = CATALOG_NOTICE_WORDS[problem];
    if (words) return `${this.t("{app} can't be installed right now.", { app })} ${this.t(words)}`;
    if (problem === "source-unavailable") return this.t("{app} can't be installed right now: the part of the system that gets and runs it is not ready on this computer. Try again in a moment, or restart the computer.", { app });
    return this.t("App Center doesn't find {app} in its sources now. Try again later.", { app });
  }

  async retryLinkedApp() {
    const { tab } = this.linkedApp;
    await this.runCommand("appcenter.refresh");
    this.catalogTab = tab;
    await this.openCatalogTab();
  }

  onLanguageChanged() {
    this.titlebar?.sync();
    this.renderFilterOptions?.();
    this.renderGrid?.();
    if (this.tx) {
      this.tx.applyTranslations(this.container || document);
    }
  }

  renderWorkspace() {
    this.workspaceHost.innerHTML = `
      <section class="ac-main">
        <div class="ac-filterbar" data-view="${this.escape(this.view)}" role="group" aria-label="${this.t("Filters")}">
          <select class="ac-filter ac-content-select" aria-label="${this.t("Content type")}"><option value="all" data-i18n="All types">${this.t("All types")}</option></select>
          <select class="ac-filter ac-format-select" aria-label="${this.t("Application format")}"><option value="all" data-i18n="All formats">${this.t("All formats")}</option></select>
          <select class="ac-filter ac-category" aria-label="${this.t("Category")}"><option value="all" data-i18n="All categories">${this.t("All categories")}</option></select>
          <div class="ac-status" role="status" aria-live="polite"></div>
        </div>
        <div class="ac-grid" role="list"></div>
      </section>`;
    this.workspaceHost.querySelector(".ac-content-select").addEventListener("change", event => this.runCommand("appcenter.filter.set", { contentType: event.target.value }));
    this.workspaceHost.querySelector(".ac-format-select").addEventListener("change", event => this.runCommand("appcenter.filter.set", { format: event.target.value }));
    this.workspaceHost.querySelector(".ac-category").addEventListener("change", event => this.runCommand("appcenter.filter.set", { category: event.target.value }));
  }

  /** A filter that narrows the list looks set (a chip in the accent colour). */
  markFilters() {
    this.workspaceHost?.querySelectorAll?.(".ac-filter").forEach(select => select.classList.toggle("is-set", Boolean(select.value) && select.value !== "all"));
  }

  async refresh({ fast = false } = {}) {
    if (!fast) this.setStatus(this.t("Refreshing sources…"));
    try {
      [this.state] = await Promise.all([this.rpc("AppCenterRpc.getState"), this.automaticUpdates.load()]);
      this.renderFilters();
      await this.loadApps({ fast, preserve: !fast });
    } catch (error) {
      // A plain status-bar message here used to be the only feedback --
      // the actual content grid was left in whatever state it happened to
      // be in (usually blank, on first load), with no visible way to
      // retry. App Center depends on reaching OSPortal for most of what it
      // shows; a network blip, a misconfigured portal URL, or the portal
      // itself being down are all real, expected conditions here, not
      // exceptional ones -- the UI needs to say so plainly and offer a
      // retry, not sit there blank.
      this.log.warn("App Center could not read its sources", error);
      await this.firstSignal?.wait();
      if (!this.destroyed) this.renderConnectionError();
    }
  }

  // Nothing could be listed. Spec §4: say which problem it is (offline, network sign-in, the
  // service not answering) with its next step; never the address or the library message (logged).
  renderConnectionError() {
    const grid = this.workspaceHost?.querySelector(".ac-grid");
    if (!grid) return;
    const notice = catalogFailure({ connectivity: this.connectivityState, problem: this.catalogProblem, networkAnswer: this.networkAnswer });
    const action = notice.action;
    grid.removeAttribute("aria-busy");
    grid.innerHTML = `
      <div class="ac-loading-panel ac-connection-error" role="${notice.tone === "notice" ? "status" : "alert"}" data-network-problem="${this.escape(notice.kind)}" data-tone="${escapeHtml(notice.tone)}">
        <i class="bi bi-${notice.kind === "portal-unreachable" || notice.kind === "sources" ? "cloud-slash" : "wifi-off"}" style="font-size: calc(var(--os-text-base) * 2);"></i>
        <span>${this.escape(this.t(notice.words))}</span>
        ${action ? `<button type="button" class="btn btn-sm btn-primary ac-retry-btn">${this.escape(this.t(action.label))}</button>` : ""}
      </div>`;
    this.setStatus("");
    grid.querySelector(".ac-retry-btn")?.addEventListener("click", () => {
      if (action.kind === "retry") return this.runCommand("appcenter.refresh");
      return this.rpc(action.rpc, action.params || {}).catch(error => this.log.warn("Network action failed", error));
    });
  }

  contentChanged({ boxId, provider, catalog, phase } = {}) {
    if (catalog) {
      if (this.view !== "discover" || !this.state?.providers?.some(source =>
        source.id === catalog && source.runtimeType === this.discoverType)) return;
      if (!phase) return this.scheduleCatalogRefresh();
      const label = this.workspaceHost.querySelector(".ac-loading-panel span:last-child");
      if (label && this.leaveBrowse) label.textContent = phase === "download"
        ? this.t("Downloading package list…") : this.t("Preparing package list…");
      return;
    }
    if (!boxId) return this.loadApps();
    // Our own configuration task reconciles on completion, including dropped socket events.
    if (this.displayRequests.has(boxId)) return;
    const records = Array.isArray(this.apps) ? this.apps : [...(this.apps?.installed || []), ...(this.apps?.updates || [])];
    const affected = records.filter(record => record.boxId === boxId && record.provider === provider);
    if (!affected.length && !this.busy) return;
    const detail = this.workspaceHost.querySelector(".ac-details-action")?.dataset;
    if (detail?.provider === provider && affected.some(record => record.id === detail.id)) {
      this.showAppDetails({ provider, id: detail.id }).catch(error => this.setStatus(this.commandProblemText(error), true));
    }
    this.scheduleCatalogRefresh();
  }

  scheduleCatalogRefresh() {
    clearTimeout(this.backgroundRefreshTimer);
    this.backgroundRefreshTimer = setTimeout(() => {
      if (this.destroyed) return;
      this.loadApps({ preserve: true }).catch(error => this.setStatus(this.commandProblemText(error), true));
    }, 80);
  }

  renderLoadingSkeleton() {
    const grid = this.workspaceHost?.querySelector(".ac-grid");
    if (!grid) return;
    grid.setAttribute("aria-busy", "true");
    grid.innerHTML = Array.from({ length: 6 }, () => `
      <article class="ac-skeleton" aria-hidden="true">
        <span class="ac-skeleton-icon"></span>
        <span class="ac-skeleton-copy"><i></i><i></i><i></i></span>
        <span class="ac-skeleton-action"></span>
      </article>`).join("");
  }

  renderViewLoading(message, format = this.discoverType) {
    this.stopCatalogPaging();
    if (message === "Loading catalog..." && this.state?.providers?.some(item =>
      item.explicitCatalog && item.runtimeType === format)) message = "Loading package list…";
    const grid = this.workspaceHost?.querySelector(".ac-grid");
    if (!grid) return;
    grid.setAttribute("aria-busy", "true");
    grid.innerHTML = `<div class="ac-loading-panel" role="status" aria-live="polite"><span class="ac-loading-spinner"></span><span>${this.t(message)}</span></div>`;
  }

  // Discover narrows by content type + runtime format (appTypes, e.g.
  // "windows-wine"); Manage narrows by provider id directly since that's
  // what AppCenterRpc.listInstalled/listUpdates take. Same dropdown
  // element, different option set and bound state per view.
  populateFormatSelect(formatSelect) {
    if (this.view === "discover") {
      formatSelect.innerHTML = `<option value="all">${this.t("All formats")}</option>` +
        (this.state.appTypes || []).map(item => `<option value="${this.escape(item.id)}">${this.escape(this.tKnown(item.name))}</option>`).join("");
      formatSelect.value = this.discoverType;
    } else {
      formatSelect.innerHTML = `<option value="all">${this.t("All sources")}</option>` +
        (this.state.providers || []).map(item => `<option value="${this.escape(item.id)}">${this.escape(this.tKnown(item.name))}</option>`).join("");
      formatSelect.value = this.manageProvider;
    }
  }

  renderFilters() {
    const contentSelect = this.workspaceHost.querySelector(".ac-content-select");
    const formatSelect = this.workspaceHost.querySelector(".ac-format-select");
    const category = this.workspaceHost.querySelector(".ac-category");

    contentSelect.innerHTML = `<option value="all">${this.t("All types")}</option>` +
      (this.state.contentTypes || []).map(item => `<option value="${this.escape(item.id)}">${escapeHtml(this.t(item.name))}</option>`).join("");

    category.innerHTML = `<option value="all">${this.t("All categories")}</option>${(this.state.categories || []).map(item => `<option value="${this.escape(item.id)}">${escapeHtml(this.t(item.name))}</option>`).join("")}`;

    this.populateFormatSelect(formatSelect);
    if (this.view === "discover") {
      contentSelect.value = this.discoverContentType;
      category.value = this.discoverCategory;
    } else {
      contentSelect.style.display = "none";
      category.value = this.manageCategory;
    }
    this.markFilters();
  }

  async changeView(view) {
    this.view = view;
    this.workspaceHost.querySelector(".ac-filterbar")?.setAttribute("data-view", view);
    this.titlebar?.sync();
    // Update filter UI visibility and values
    const contentSelect = this.workspaceHost.querySelector(".ac-content-select");
    const formatSelect = this.workspaceHost.querySelector(".ac-format-select");
    const categorySelect = this.workspaceHost.querySelector(".ac-category");
    this.populateFormatSelect(formatSelect);
    contentSelect.style.display = view === "discover" ? "" : "none";
    if (view === "discover") {
      contentSelect.value = this.discoverContentType;
      categorySelect.value = this.discoverCategory;
    } else if (view === "manage") {
      categorySelect.value = this.manageCategory;
    }
    this.markFilters();

    this.apps = view === "manage" ? { updates: [], installed: [] } : [];
    this.renderViewLoading(view === "manage" ? "Loading installed applications..." : view === "creations" ? "Loading your creations..." : "Loading catalog...");
    await this.loadApps({ preserve: true });
  }

  async loadApps({ fast = false, preserve = false } = {}) {
    if (this.busy) {
      if (!fast) this.refreshAfterBrowse = true;
      return;
    }
    const request = ++this.catalogRequest;
    let stale = false;
    // Only acknowledge completions known when this provider read began.
    const observed = [...(this.awaitingInventory || [])];
    this.busy = true;
    if (!preserve) this.setStatus("");
    
    const grid = this.workspaceHost.querySelector(".ac-grid");
    if (!preserve && (!this.apps || this.apps.length === 0)) this.renderLoadingSkeleton();

    try {
      // My creations -- what the person built and its store submissions (StoreViews.js).
      if (this.view === "creations") {
        this.creationsView ||= new MyCreationsView(this);
        await this.creationsView.load();
        if (request !== this.catalogRequest) return;
        this.apps = [];
        this.creationsView.render(grid);
        grid?.setAttribute("aria-busy", "false");
        this.setStatus("");
        return;
      }
      if (this.view === "discover") {
        // A slow repository must not hold the human command queue when the
        // user leaves this filter. The shared server refresh can still finish.
        const left = new Promise(resolve => { this.leaveBrowse = () => resolve(null); });
        const response = await Promise.race([left, this.rpc("AppCenterRpc.browse", {
          query: this.query, provider: this.provider, category: this.category,
          contentType: this.discoverContentType, type: this.discoverType, fast, limit: CATALOG_LIMIT
        })]);
        if (!response || request !== this.catalogRequest || this.destroyed) return;
        const { apps, providerErrors, catalogSetup } = response;
        stale = response.stale;
        this.apps = apps;
        this.catalogSetup = !apps.length && catalogSetup || null;
        this.catalogTotal = Math.max(response.total || 0, apps.length);
        // Which network problem stopped a source, and whether rows are a saved copy.
        this.catalogProblem = response.problem || null;
        this.catalogSavedCopy = response.savedCopy === true;
        this.refreshSchedule?.catalogRead({ problem: this.catalogProblem });
        if (!apps.length && catalogSetup) {
          grid?.setAttribute("aria-busy", "false");
          this.setStatus("");
          this.renderCatalogSetup(grid, catalogSetup);
          return;
        }
        // Every provider that would normally supply results failed (most
        // commonly: OSPortal unreachable) -- this is a genuinely distinct
        // state from "the portal answered and there's just nothing to
        // show", so it gets the dedicated retry panel instead of the plain
        // "No applications match this view." empty-state message. Confirmed
        // live 2026-08-19: previously the App Center window just rendered
        // completely blank in this case, with no indication anything was
        // wrong or any way to retry short of closing and reopening it.
        if (apps.length === 0 && providerErrors.length > 0) {
          this.log.warn("App Center: no source could be listed", { providerErrors });
          // Keep the neutral loading state until the signal can say whether this is "offline".
          await this.firstSignal?.wait();
          if (request !== this.catalogRequest || this.destroyed) return;
          if (this.state.providers.some(item => item.runtimeType === this.discoverType && item.explicitCatalog)) {
            const failure = catalogFailure({ connectivity: this.connectivityState, problem: this.catalogProblem, networkAnswer: this.networkAnswer });
            grid?.replaceChildren();
            grid?.setAttribute("aria-busy", "false");
            this.setStatus(this.networkNoticeText(failure), failure.tone);
            return;
          }
          this.renderConnectionError();
          return;
        }
      } else if (this.view === "manage") {
        // What is installed is known at once; asking every source for updates can take half a minute on a slow network.
        const provider = this.provider;
        const checking = this.rpc("AppCenterRpc.listUpdates", { provider }).catch(error => {
          this.log.warn("App Center: the update check failed", { code: error?.code, message: error?.message });
          return { apps: [], unchecked: [{ provider, name: "All sources" }], problem: problemFromError(error) };
        });
        const installed = await this.rpc("AppCenterRpc.listInstalled", { provider });
        if (request !== this.catalogRequest || this.destroyed) return;
        // Known updates stay on the list while they are looked up again, except those of an app that has just changed.
        const done = (this.activeTasks || []).filter(task => observed.includes(task.id));
        const known = this.library?.provider === provider ? this.library.updates.filter(app => !done.some(task => this.matchesTask(task, app))) : [];
        this.library = { provider, installed, updates: known };
        this.checkingUpdates = true;
        this.uncheckedUpdates = [];
        this.catalogProblem = null;
        this.catalogSavedCopy = false;
        this.sortLibrary();
        void this.showUpdates(request, checking);
      }

      if (request !== this.catalogRequest) return;
      for (const id of observed) this.awaitingInventory.delete(id);
      this.reconcileCatalogTasks();
      this.renderApps();
      grid?.setAttribute("aria-busy", "false");
      // `this.provider` is a getter hardcoded to "all" in discover view --
      // the Discover UI narrows by format/runtimeType (this.discoverType),
      // not by provider id, so matching against it here always missed and
      // fell through to the generic message even when the real reason was
      // an unavailable provider. Manage view still narrows by provider id.
      const selected = this.view === "discover"
        ? this.state.providers.find(item => item.runtimeType === this.discoverType)
        : this.state.providers.find(item => item.id === this.provider);

      const hasApps = this.view === "manage"
        ? ((this.apps?.updates?.length || 0) > 0 || (this.apps?.installed?.length || 0) > 0)
        : (Array.isArray(this.apps) ? this.apps.length > 0 : false);

      const notice = this.view === "discover" ? this.networkNotice() : null;
      if (notice) this.networkStatusText = this.networkNoticeText(notice);
      this.setStatus(notice ? this.networkStatusText : stale ? this.t("Showing saved package information. Versions may have changed.")
        : hasApps ? "" : selected && !selected.available
        ? this.t("Not available")
        : this.t("No applications match this view."));
    } catch (error) { 
      // A source's own read failing: a code-backed sentence when it is the network, never raw text
      // (the library message goes to the log). Worded only once the signal is known.
      this.log.warn("App Center: catalog read failed", { code: error?.code, message: error?.message });
      const problem = problemFromError(error);
      if (problem) { this.catalogProblem = problem; this.refreshSchedule?.catalogRead({ problem }); }
      await this.firstSignal?.wait();
      if (request !== this.catalogRequest || this.destroyed) return;
      this.apps = this.view === "manage" ? { updates: [], installed: [] } : []; 
      if (this.view === "manage") { this.checkingUpdates = false; this.uncheckedUpdates = [{ provider: this.provider, name: "All sources" }]; }
      this.renderApps(); 
      if (error?.code === "NOT_AVAILABLE_HERE") this.setStatus(this.t(error.message), "notice");
      else {
        const failure = catalogFailure({ connectivity: this.connectivityState, problem: problem || (isOffline(this.connectivityState) ? "offline" : null), networkAnswer: this.networkAnswer });
        this.setStatus(this.networkNoticeText(failure), failure.tone);
      }
    }
    finally {
      this.leaveBrowse = null;
      this.busy = false;
      grid?.setAttribute("aria-busy", "false");
      this.titlebar?.sync();
      if (this.refreshAfterBrowse && !this.destroyed) {
        this.refreshAfterBrowse = false;
        this.scheduleCatalogRefresh();
      }
    }
  }

  /** The Library's two lists from what is installed and which updates are known, through the search and the filters. */
  sortLibrary() {
    const { installed, updates } = this.library;
    const filterApp = (app) => {
      if (this.query) {
        const q = this.query.toLowerCase();
        if (!(app.name || "").toLowerCase().includes(q) && 
            !(app.id || "").toLowerCase().includes(q) && 
            !(app.description || "").toLowerCase().includes(q)) {
          return false;
        }
      }
      if (this.category && this.category !== "all") {
        if (!app.categories || !app.categories.includes(this.category)) {
          return false;
        }
      }
      return true;
    };

    const filteredUpdates = updates.filter(filterApp);
    const filteredInstalled = installed.filter(app => {
      const hasUpdate = updates.some(u => u.id === app.id);
      return !hasUpdate && filterApp(app);
    });

    this.apps = {
      updates: filteredUpdates,
      installed: filteredInstalled
    };
  }

  /** The end of an update check: only its own load may show it. */
  async showUpdates(request, checking) {
    const { apps, unchecked, problem } = await checking;
    if (request !== this.catalogRequest || this.destroyed || this.view !== "manage") return;
    this.checkingUpdates = false;
    this.library.updates = apps;
    this.uncheckedUpdates = unchecked;
    this.catalogProblem = problem || null;
    this.refreshSchedule?.catalogRead({ problem: this.catalogProblem });
    this.sortLibrary();
    this.reconcileCatalogTasks();
    this.renderApps();
    this.model.notify();
  }

  stopCatalogPaging() {
    this.catalogObserver?.disconnect();
    this.catalogObserver = null;
  }

  // Keep the full provider result for commands and search. Only lay out
  // the next group of cards as the user approaches it by scroll or Tab.
  pageCatalog(list, records, renderCard, initialCount = 0) {
    if (!list || !records.length) return;
    const page = typeof IntersectionObserver === "function" ? 18 : records.length;
    let offset = 0;
    const append = () => {
      const template = document.createElement("template");
      const batch = records.slice(offset, offset ? offset + page : Math.max(initialCount, page));
      template.innerHTML = batch.map(renderCard).join("");
      this.wireCatalogActions(template.content);
      list.append(template.content);
      offset += batch.length;
      if (offset >= records.length) {
        this.stopCatalogPaging();
        list.removeEventListener("focusin", focus);
      } else this.catalogObserver.observe(list.lastElementChild);
    };
    const advance = target => {
      if (!list.isConnected || target !== list.lastElementChild || !this.catalogObserver) return;
      this.catalogObserver.unobserve(target);
      append();
    };
    const focus = event => advance(event.target.closest(".ac-card"));
    if (records.length > page) {
      list.addEventListener("focusin", focus);
      this.catalogObserver = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) advance(entry.target);
      }, { root: list.closest(".ac-main"), rootMargin: "500px 0px" });
    }
    append();
  }

  wireCatalogDetails(root) {
    root.addEventListener("click", event => {
      if (event.target.closest(".ac-list-actions,.ac-card-actions,.ac-action")) return;
      const row = event.target.closest("[data-app-id]");
      if (!row) return;
      const app = this.visibleApp(row.dataset.provider, row.dataset.appId);
      if (app) this.runCommand("appcenter.details.open", { provider: app.provider, id: app.id });
    });
  }

  // A background refresh can replace the grid while the user is reading
  // a later page. Capture the current position immediately before repaint.
  catalogPosition(grid, records) {
    const key = JSON.stringify([this.query, this.category, this.discoverType, this.discoverContentType]);
    const previous = this.catalogPositionKey;
    this.catalogPositionKey = key;
    const list = previous === key && grid.querySelector(".ac-catalog-grid");
    if (!list) return {};
    const main = list.closest(".ac-main");
    const top = main.scrollTop;
    const button = list.ownerDocument.activeElement, onCard = button?.classList?.contains("ac-card");
    const card = list.contains(button) && button.closest(".ac-card");
    const matches = item => item.provider === card.dataset.provider && item.id === card.dataset.appId;
    const index = card ? records.findIndex(matches) : -1;
    const count = Math.max(top ? list.childElementCount : 0, index + 1);
    return { count, restore(next) {
      main.scrollTop = top;
      if (index < 0) return;
      if (onCard) { next.children[index].focus({ preventScroll: true }); return; }
      // Never transfer focus to a different action (especially Install → Remove).
      const action = [...next.children[index].querySelectorAll("button")].find(candidate =>
        !candidate.disabled && candidate.className === button.className &&
        candidate.dataset.action === button.dataset.action && candidate.dataset.installed === button.dataset.installed);
      action?.focus({ preventScroll: true });
    } };
  }

  renderApps() {
    this.stopCatalogPaging();
    const grid = this.workspaceHost.querySelector(".ac-grid");
    if (this.view === "creations") { if (this.creationsView?.data) this.creationsView.render(grid); return; }
    
    if (this.view === "manage") {
      // Not while searching: "all" would then also mean apps that aren't shown.
      const updateAll = !this.query && this.category === "all" && this.model.updatable(this.library?.updates).filter(app => !this.needsReview(app)).length > 1
        ? `<button class="ac-action primary ac-update-all"><i class="bi bi-arrow-up-circle"></i>${this.t("Update all")}</button>` : "";
      const renderList = (appsList, sectionTitle) => {
        if (!appsList || appsList.length === 0) return "";
        
        const rows = appsList.map(app => {
          const actionButtons = this.catalogActions(app, true);

          const iconUrl = app.icon ? this.iconSrc(app.icon) : null;
          const initials = String(app.name || app.id || "A").trim().slice(0, 1).toUpperCase();

          let badgeColor = "var(--os-text-secondary, var(--bs-secondary-color))";
          let badgeBg = "var(--os-surface-3, var(--bs-tertiary-bg))";
          let badgeBorder = "var(--os-border-color, var(--bs-border-color))";
          const runtime = app.runtimeType || app.provider || "system";
          
          if (runtime.includes("android")) {
            badgeColor = "#2ecc71";
            badgeBg = "rgba(46, 204, 113, 0.12)";
            badgeBorder = "rgba(46, 204, 113, 0.2)";
          } else if (runtime.includes("windows") || runtime.includes("wine")) {
            badgeColor = "#3498db";
            badgeBg = "rgba(52, 152, 219, 0.12)";
            badgeBorder = "rgba(52, 152, 219, 0.2)";
          } else if (runtime.includes("flatpak")) {
            badgeColor = "#e67e22";
            badgeBg = "rgba(230, 126, 34, 0.12)";
            badgeBorder = "rgba(230, 126, 34, 0.2)";
          } else if (runtime.includes("web") || runtime.includes("appmage")) {
            badgeColor = "#9b59b6";
            badgeBg = "rgba(155, 89, 182, 0.12)";
            badgeBorder = "rgba(155, 89, 182, 0.2)";
          }
          
          const badgeHtml = `<span class="ac-type-badge" style="color: ${badgeColor}; background: ${badgeBg}; border: 1px solid ${badgeBorder}; display: inline-flex; align-items: center; padding: 2px 8px; border-radius: var(--os-radius-pill); font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-inline-start: 8px; vertical-align: middle;">${this.escape(this.formatName(runtime))}</span>`;
          
          const hiddenBadge = app.hidden 
            ? `<span class="ac-hidden-badge" style="color: var(--bs-danger); background: color-mix(in srgb, var(--os-danger) 12%, transparent); border: 1px solid color-mix(in srgb, var(--os-danger) 20%, transparent); display: inline-flex; align-items: center; padding: 2px 8px; border-radius: var(--os-radius-pill); font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; margin-inline-start: 8px; vertical-align: middle;"><i class="bi bi-eye-slash-fill" style="margin-inline-end:4px;"></i>${this.t("Hidden")}</span>` 
            : "";

          let dateStr = "";
          if (app.installedAt) {
            const date = new Date(app.installedAt);
            dateStr = date.toLocaleDateString(sessionFormatsTag() || [], { year: 'numeric', month: 'short', day: 'numeric' });
          }
          const sizeHtml = app.size ? `<span class="ac-meta-item"><i class="bi bi-hdd-fill"></i> ${this.escape(app.size)}</span>` : "";
          const dateHtml = dateStr ? `<span class="ac-meta-item"><i class="bi bi-calendar3"></i> ${this.t("Installed")}: ${this.escape(dateStr)}</span>` : "";
          const metaLine = [sizeHtml, dateHtml].filter(Boolean).join('<span class="ac-meta-sep">•</span>');

          return `
            <div class="ac-list-row ${app.hidden ? 'is-hidden-row' : ''}" data-app-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}">
              <div class="ac-app-icon small-icon">
                ${iconUrl ? `<img loading="lazy" decoding="async" src="${this.escape(iconUrl)}" alt="" data-img-fallback="remove" />` : ""}
                <span class="os-img-fallback" aria-hidden="true" data-i18n-skip>${this.escape(initials)}</span>
              </div>
              <div class="ac-list-copy">
                <h3><span ${appNameMark(app)}>${this.escape(appName(app, (name) => this.t(name)))}</span>${badgeHtml}${hiddenBadge}</h3>
                <p class="ac-app-desc">${this.escape(app.description ? this.tKnown(app.description) : this.t("No description provided."))}</p>
                ${metaLine ? `<div class="ac-app-meta-line">${metaLine}</div>` : ""}
                ${this.supportNote(app)}${sectionTitle === "Updates Available" ? this.automaticUpdates.reasonHtml(app) : ""}
              </div>
              <div class="ac-list-actions">${actionButtons}</div>
            </div>
          `;
        }).join("");

        return `
          <div class="ac-manage-section">
            <h3 class="ac-section-title">${this.t(sectionTitle)} <span style="font-size: var(--os-text-xs); font-weight: 500; opacity: 0.6; margin-inline-start: 6px;">(${appsList.length})</span></h3>${sectionTitle === "Updates Available" ? updateAll : ""}
            <div class="ac-list-container">${rows}</div>
          </div>
        `;
      };

      const focused = grid.ownerDocument?.activeElement, held = grid.contains?.(focused) ? focused : null;
      const row = held?.closest("[data-app-id]")?.dataset, buttonClass = held?.className;
      const updatesHtml = renderList(this.apps?.updates || [], "Updates Available");
      const installedHtml = renderList(this.apps?.installed || [], "Installed Applications");
      
      grid.innerHTML = `<div class="ac-manage-view">${this.automaticUpdates.libraryHtml()}${updatesHtml || `<div class="ac-manage-section"><h3 class="ac-section-title">${this.t("Updates Available")}</h3>${this.uncheckedUpdates?.length || this.checkingUpdates ? "" : `<p class="ac-empty-list">${this.t("All applications are up to date.")}</p>`}</div>`}${this.checkingUpdates ? `<p class="ac-checking" role="status"><span class="ac-loading-spinner" aria-hidden="true"></span> ${this.t("Checking for updates…")}</p>` : ""}${this.uncheckedNote()}${installedHtml || `<div class="ac-manage-section"><h3 class="ac-section-title">${this.t("Installed Applications")}</h3><p class="ac-empty-list">${this.t("No applications installed.")}</p></div>`}</div>`;
      
      this.wireCatalogDetails(grid.querySelector(".ac-manage-view"));
      this.automaticUpdates.wire(grid);
      this.wireCatalogActions(grid);
      grid.querySelector(".ac-update-all")?.addEventListener("click", event => this.humanUpdateAll(event.currentTarget));
      grid.querySelector(".ac-check-again")?.addEventListener("click", () => this.runCommand("appcenter.refresh"));
      if (row) {   // the same row, and the same button in it if it is still there
        const again = [...grid.querySelectorAll("[data-app-id]")].find(el => el.dataset.appId === row.appId && el.dataset.provider === row.provider);
        const button = again && [...again.querySelectorAll("button")].find(el => el.className === buttonClass && !el.disabled);
        const target = button || again;
        if (target === again) again?.setAttribute("tabindex", "0");
        target?.focus({ preventScroll: true });
      }
    } else {
      // Discover view (grid of cards)
      const featured = !this.query && this.category === "all" && this.provider === "all"
        ? this.apps.filter(app => app.featured).slice(0, 6)
        : [];
      const renderCard = app => {
        const actionButtons = this.catalogActions(app, false);

        const iconUrl = app.icon ? this.iconSrc(app.icon) : null;
        const initials = String(app.name || app.id || "A").trim().slice(0, 1).toUpperCase();
        const runtime = app.runtimeType || app.provider || "app";
        const contentType = app.contentType || "app";
        const format = this.state.appTypes?.find(item => item.id === runtime);

        return `
        <article class="ac-card" role="listitem" data-app-id="${this.escape(app.id)}" data-provider="${this.escape(app.provider)}">
          <div class="ac-app-icon">
            ${iconUrl ? `<img loading="lazy" decoding="async" src="${this.escape(iconUrl)}" alt="" data-img-fallback="remove" />` : ""}
            <span class="os-img-fallback" aria-hidden="true" data-i18n-skip>${app.iconName || format?.icon ? `<i class="bi bi-${this.escape(app.iconName || format?.icon)}"></i>` : this.escape(initials)}</span>
          </div>
          <div class="ac-app-copy">
            <div class="ac-card-heading"><h2 ${appNameMark(app)}>${this.escape(appName(app, (name) => this.t(name)))}</h2><span class="ac-runtime-badge runtime-${this.escape(runtime)}"><i class="bi bi-${this.escape(format?.icon || "box")}"></i>${this.escape(this.formatName(runtime))}</span></div>
            <p>${this.escape(app.description ? this.tKnown(app.description) : app.id)}</p>
            ${app.installed ? "" : this.appNotice(app)}
            <div class="ac-meta">
              ${storePublisher(app) ? `<span class="ac-publisher" data-testid="ac-card-publisher"><i class="bi bi-person" aria-hidden="true"></i> ${this.escape(storePublisher(app, (s) => this.t(s)))}</span>` : ""}
              <span>${escapeHtml(this.t(contentType))}</span>
              ${app.categories?.[0] ? `<span>${this.escape(this.categoryLabel(app.categories[0]))}</span>` : ""}
              ${app.version ? `<span>${this.escape(app.version)}</span>` : ""}
            </div>
          </div>
          <div class="ac-card-actions">${actionButtons}</div>
        </article>`;
      };
      const featuredIds = new Set(featured.map(app => `${app.provider}:${app.id}`));
      const regular = this.apps.filter(app => !featuredIds.has(`${app.provider}:${app.id}`));
      const position = this.catalogPosition(grid, regular);
      grid.innerHTML = `${featured.length ? `<section class="ac-featured" aria-label="${this.t("Featured")}"><div class="ac-section-heading"><div><h2>${this.t("Featured")}</h2><span>${this.t("Recommended for AppMageOS")}</span></div><div class="ac-carousel-controls"><button class="ac-icon-btn ac-carousel-prev" type="button" aria-label="${this.t("Previous featured item")}"><i class="bi bi-chevron-left"></i></button><span class="ac-carousel-position" aria-live="polite"></span><button class="ac-icon-btn ac-carousel-next" type="button" aria-label="${this.t("Next featured item")}"><i class="bi bi-chevron-right"></i></button></div></div><div class="ac-featured-viewport"><div class="ac-featured-track">${featured.map(app => `<div class="ac-featured-slide">${renderCard(app)}</div>`).join("")}</div></div></section>` : ""}${regular.length ? `<section class="ac-catalog"><div class="ac-section-heading"><h2>${this.t(this.category === "all" ? "Explore apps" : "Category")}</h2></div><div class="ac-catalog-grid"></div></section>` : ""}${this.catalogTotal > this.apps.length ? `<p class="ac-more-note" role="note">${this.escape(this.t("Showing {count} of {total}. Search or choose a filter to find the others.", { count: this.apps.length, total: this.catalogTotal }))}</p>` : ""}`;
      this.wireFeaturedCarousel(grid);
      
      const featuredSection = grid.querySelector(".ac-featured");
      if (featuredSection) {
        this.wireCatalogDetails(featuredSection);
        this.wireCatalogActions(featuredSection);
      }
      const list = grid.querySelector(".ac-catalog-grid");
      if (list) {
        this.wireCatalogDetails(list);
        this.pageCatalog(list, regular, renderCard, position.count);
        position.restore?.(list);
      }
    }
  }

  wireFeaturedCarousel(root) {
    const track = root.querySelector(".ac-featured-track");
    const slides = [...(track?.querySelectorAll(".ac-featured-slide") || [])];
    if (!track || !slides.length) return;
    const position = root.querySelector(".ac-carousel-position");
    const show = index => {
      this.featuredIndex = (index + slides.length) % slides.length;
      // Right to left, the next slide is on the left.
      const side = globalThis.getComputedStyle?.(track).direction === "rtl" ? 1 : -1;
      track.style.transform = `translateX(${side * this.featuredIndex * 100}%)`;
      if (position) position.textContent = `${this.featuredIndex + 1} / ${slides.length}`;
    };
    root.querySelector(".ac-carousel-prev")?.addEventListener("click", () => show(this.featuredIndex - 1));
    root.querySelector(".ac-carousel-next")?.addEventListener("click", () => show(this.featuredIndex + 1));
    show(Math.min(this.featuredIndex, slides.length - 1));
  }

  wireCatalogActions(root) {
    this.wireTaskCancel(root);
    root.querySelectorAll(".ac-display").forEach(button => button.addEventListener("click", event => {
      event.stopPropagation();
      void this.offerDisplay(button.dataset.provider, button.dataset.id);
    }));
    root.querySelectorAll(".ac-action:not(.ac-launch):not(.ac-display)").forEach(button => button.addEventListener("click", (event) => { event.stopPropagation(); this.humanChange(button); }));
    root.querySelectorAll(".ac-launch").forEach(button => button.addEventListener("click", event => { event.stopPropagation(); this.runCommand("appcenter.app.launch", { provider: button.dataset.provider, id: button.dataset.id }); }));
    root.querySelectorAll(".ac-container-control").forEach(button => button.addEventListener("click", async event => {
      event.stopPropagation(); button.disabled = true;
      if (await this.runCommand("appcenter.container.control", { id: button.dataset.id, action: button.dataset.action, confirm: true }) === null) button.disabled = false;
    }));
    root.querySelectorAll(".ac-container-cli").forEach(button => button.addEventListener("click", event => { event.stopPropagation(); void this.runCommand("appcenter.container.cli", { id: button.dataset.id }); }));
    root.querySelectorAll(".ac-container-logs").forEach(button => button.addEventListener("click", event => { event.stopPropagation(); this.showContainerLogs(button.dataset.id); }));
    root.querySelectorAll(".ac-apply").forEach(button => button.addEventListener("click", event => { event.stopPropagation(); this.applyContent(button); }));
    root.querySelectorAll(".ac-hide-app").forEach(button => button.addEventListener("click", async event => {
      event.stopPropagation();
      await this.runCommand("appcenter.app.hidden.set", { provider: button.dataset.provider, id: button.dataset.id, hidden: button.dataset.hidden !== "true" });
    }));
  }

  catalogSetupActive(profile) {
    return this.pendingSetups.has(profile) || [...this.boxTasks.values()].some(info => info.setup === profile);
  }

  async startCatalogSetup(profile) {
    if (this.catalogSetupActive(profile)) return;
    this.pendingSetups.add(profile);
    try {
      const { taskId } = await this.rpc("MachinesComponentRpc.createBox", { profile });
      this.boxTasks.set(taskId, { setup: profile });
      this.scheduleTaskReconciliation();
      return taskId;
    } finally {
      this.pendingSetups.delete(profile);
    }
  }

  renderCatalogSetup(grid, plan) {
    const profile = plan.box.profile;
    const provider = this.state.providers.find(item => item.id === profile && item.boxTarget && item.runtimeType === this.discoverType);
    if (!provider || !plan.box.create || !plan.box.isDefault) throw new Error(this.t("Boxes unavailable"));
    if (this.catalogSetupActive(profile)) return this.renderViewLoading("Downloading runtime");
    const panel = this.el("div", "ac-box-plan ac-catalog-setup");
    const title = this.el("strong", "", { name: provider.name });
    const description = this.el("p", "", this.t("Download the runtime and create your default Box to browse packages."));
    const rows = this.el("section");
    this.appendPlanRows(rows, this.boxPlanRows(plan));
    const create = this.el("button", "ac-action primary", this.t("Create a new Box"));
    create.type = "button";
    create.onclick = async () => {
      if (create.disabled || !create.isConnected || this.discoverType !== provider.runtimeType) return;
      create.disabled = true;
      try {
        await this.startCatalogSetup(profile);
        if (create.isConnected) this.renderViewLoading("Downloading runtime");
      } catch (error) {
        this.setStatus(this.boxProblemText(error), true);
        create.disabled = false;
      }
    };
    panel.append(title, description, rows, create);
    grid.replaceChildren(panel);
  }

  appendPlanRows(summary, rows) {
    for (const [label, value] of rows) {
      const row = this.el("div");
      row.append(this.el("span", "", label), this.el("b", "", value));
      summary.append(row);
    }
  }

  boxPlanRows(plan) {
    const { box, capacity, downloadBytes } = plan;
    const access = box.access;
    const size = bytes => bytes === 0 ? "0 B" : bytes && bytes < 1048576 ? Math.ceil(bytes / 1024).toLocaleString() + " KiB" :
      bytes ? Math.ceil(bytes / 1048576).toLocaleString() + " MiB" : this.t("Unknown");
    const rows = [
      [box.create ? this.t("Create a new Box") : this.t("Run in"), box.name],
      ...(plan.runtimeBytes ? [[this.t("Runtime download"), size(plan.runtimeBytes)]] : []),
      ...(!plan.runtimeBytes || downloadBytes != null ? [[this.t("App download"), size(downloadBytes)]] : []),
      [this.t("Space required during installation"), size(capacity.volumes.reduce((sum, disk) => sum + disk.required, 0))],
      [this.t("Available memory required"), size(capacity.additional)],
      [this.t("Permissions"), [access.network === false ? this.t("Network") + " (" + this.t("Off") + ")" : access.network && this.t("Network"), access.display && this.t("Display"),
        access.clipboard && this.t("Clipboard"), access.terminal && this.t("Terminal")].filter(Boolean).join(" · ")]
    ];
    if (plan.transaction) {
      for (const item of plan.transaction.changes) {
        rows.push([item.name, [item.previous, item.version].filter(Boolean).join(" → ") + " · " + size(item.downloadBytes) + " · " + item.repository]);
      }
      for (const item of plan.transaction.removals) rows.push([item.name, item.version + " → " + this.t("Remove")]);
    }
    for (const folder of access.folders || []) {
      rows.push([folder.mode === "rw" ? this.t("Read and write") : this.t("Read Only"), "~/" + folder.id]);
    }
    if (access.project) rows.push([this.t("Read-only project for all apps"), access.project.id + " · " + access.project.path]);
    return rows;
  }

  async confirmBoxInstall(source, appId, repository, operation) {
    const choose = operation === "install" && source.chooseDestination;
    const choices = choose ? await this.rpc("AppCenterRpc.listDestinations", { provider: source.id, appId }) : [];
    if (choose && !choices.length) throw new Error(this.t("Boxes unavailable"));
    const verb = operation === "update" ? this.t("Update") : operation === "uninstall" ? this.t("Remove") : this.t("Install");
    const originalHeading = operation === "install" ? this.t("Confirm Installation") : verb;
    const dialog = this.el("dialog", "ac-box-plan");
    dialog.innerHTML = `<form method="dialog"><strong>${this.escape(originalHeading)}</strong>
      <label ${choices.length ? "" : "hidden"}>${this.escape(this.t("Run in"))}<select name="destination"></select></label>
      <section aria-live="polite"></section>
      <footer><button class="ac-action" value="cancel" autofocus>${this.escape(this.t("Cancel"))}</button>
      <button class="ac-action primary" value="install" disabled>${this.escape(verb)}</button></footer></form>`;
    const select = dialog.querySelector("select");
    for (const choice of choices) select.add(new Option(choice.label ? this.t(choice.label) : choice.name, choice.id));
    const install = dialog.querySelector('[value="install"]');
    const summary = dialog.querySelector("section");
    const heading = dialog.querySelector("strong");
    let version = 0;
    let slowPlanTimer = null;
    let acceptedId;
    const preview = async () => {
      const current = ++version;
      acceptedId = undefined;
      install.disabled = true;
      install.textContent = verb;
      heading.textContent = originalHeading;
      summary.textContent = this.t("Checking…");
      clearTimeout(slowPlanTimer);
      slowPlanTimer = setTimeout(() => {
        if (current === version && dialog.open) summary.textContent = this.t("Still checking. The first time in a Box this can take a few minutes.");
      }, SLOW_PLAN_MS);
      try {
        const plan = await this.rpc("AppCenterRpc.planInstall", { provider: source.id, appId, operation, repository, box: select.value || undefined }, { timeoutMs: PLAN_WAIT_MS });
        if (current !== version || !dialog.open) return;
        const setup = plan?.catalogSetup;
        if (setup && operation === "install" && !select.value && source.boxTarget &&
            setup.box?.create && setup.box.isDefault && setup.box.profile === source.id) {
          summary.replaceChildren();
          this.appendPlanRows(summary, this.boxPlanRows(setup));
          heading.textContent = this.t("Create a new Box");
          if (this.catalogSetupActive(source.id)) {
            install.textContent = this.t("Downloading runtime");
            return;
          }
          install.textContent = heading.textContent;
          acceptedId = { setup: source.id };
          install.disabled = false;
          return;
        }
        if (!plan?.executable || !plan.box) throw new Error(this.t("Boxes unavailable"));
        summary.replaceChildren();
        const rows = this.boxPlanRows(plan);
        if (choices.length && !plan.box.create) rows.shift();
        this.appendPlanRows(summary, rows);
        if (plan.capacity.firstUse || (plan.box.create && plan.capacity.firstUse == null)) {
          summary.append(this.el("small", "", this.t("The runtime will be set up on first use. Its download is separate.")));
        }
        acceptedId = { box: plan.box.id, approved: plan.transaction?.digest };
        install.disabled = false;
      } catch (error) {
        if (current === version) this.showBoxProblem(summary, error, dialog);
      } finally {
        if (current === version) clearTimeout(slowPlanTimer);
      }
    };
    select.onchange = preview;
    this.workspaceHost.appendChild(dialog);
    try {
      const closed = new Promise(resolve => { dialog.onclose = resolve; });
      dialog.showModal();
      void preview();
      await closed;
      return dialog.returnValue === "install" && !install.disabled ? acceptedId : null;
    } finally {
      version++;
      clearTimeout(slowPlanTimer);
      dialog.remove();
    }
  }

  /**
   * A Box plan that could not be made is explained in the person's words with the way out (Machines → Boxes),
   * never as the service's raw text ("Machines storage listing failed for components (EACCES)", 2026-12-17).
   */
  boxProblemText(error) {
    // The session sends a failed call's code and its message; the code decides the words here.
    if (error?.code === "RPC_TIMEOUT") return this.t("Checking took too long. Check the connection, then try again.");
    if (error?.code === "BOX_BUSY") return this.t("This Box is still being set up. Try again when it's ready.");
    if (error?.code === "BOX_NEEDS_CLEANUP") return this.t("The last change to this Box didn't finish. Open Machines to repair or delete it.");
    // Refusals from Box admission (BoxAdmission.js): each says what is short and what to do (test laptop, 2026-12-19: short
    // of memory read as "could not be checked").
    if (error?.code === "BOX_RAM_BUSY" || error?.code === "BOX_RAM_LIMIT") return this.t("There isn't enough free memory for this right now. Close some apps or stop a running Box, then try again.");
    if (error?.code === "BOX_MIN_RAM") return this.t("This computer doesn't have enough memory for apps of this type.");
    if (error?.code === "BOX_DISK_FULL") return this.t("There isn't enough free disk space for this. Free some space, then try again.");
    if (error?.code === "BOX_NETWORK_UNGUARDED") return this.t("The firewall doesn't cover this Box's network. Restart the computer, then open the Box again.");
    if (error?.code === "BOX_PREREQUISITE") return this.t("This computer can't run apps of this type: something they need, such as graphics acceleration, isn't available.");
    return this.t("Apps of this type run in a Box, and the Boxes on this computer could not be checked. Open Boxes to see them or create one.");
  }

  /** Creating the default Box, or giving one a display, failed: what didn't happen and what to do. */
  boxTaskProblemText(info, task) {
    const code = task.metadata?.problemCode;
    const what = info.setup ? this.t("The Box couldn't be created.") : this.t("The display couldn't be turned on.");
    return `${what} ${BOX_PROBLEMS.has(code) ? this.boxProblemText({ code }) : this.t("Try again. Tasks shows what went wrong.")}`;
  }

  showBoxProblem(summary, error, dialog) {
    this.log?.warn?.("Box plan failed", { message: error?.message, code: error?.code });
    const open = this.el("button", "ac-action", this.t("Open Boxes"));
    open.type = "button";
    open.onclick = () => { dialog?.close?.("cancel"); void this.runCommand("appcenter.boxes.open", {}); };
    summary.replaceChildren(this.el("p", "", this.boxProblemText(error)), open);
  }

  /** The human side of install/remove/update: a click is the confirmation; the administrator unlock for subsystems stays a human dialog. */
  async humanChange(button) {
    if (button.classList.contains("ac-launch")) return null;
    const operation = button.classList.contains("ac-update") ? "update" : button.dataset.installed === "true" ? "uninstall" : "install";
    const provider = button.dataset.provider;
    button.disabled = true;
    const source = this.state.providers.find(item => item.id === provider);
    // Sources with a plan ask in the plan's own card below.
    if (operation === "uninstall" && !source?.transactionPlan && !await this.confirmRemoval(provider, button.dataset)) { button.disabled = false; return null; }
    if (this.requiresElevation(provider)) {
      try { await this.ensureElevated(operation === "uninstall" ? "app.remove" : "app.install"); this.updateElevationHeader(); }
      catch { this.tell(this.t("Administrator mode was not unlocked, so nothing was changed."), true); button.disabled = false; return null; }
    }
    const repository = button.dataset.repository || undefined;
    let selection;
    if ((operation === "install" && source?.boxTarget) || source?.transactionPlan) {
      try { selection = await this.confirmBoxInstall(source, button.dataset.id, repository, operation); }
      catch (error) { this.log?.warn?.("Box choice failed", { message: error?.message }); this.tell(this.boxProblemText(error), true); selection = null; }
      if (selection?.setup) {
        try { await this.startCatalogSetup(selection.setup); }
        catch (error) { this.tell(this.boxProblemText(error), true); }
        finally { button.disabled = false; }
        return null;
      }
      if (!selection) { button.disabled = false; return null; }
    }
    const result = await this.runCommand("appcenter.app.change", { operation, provider, id: button.dataset.id, ...(selection?.box ? { box: selection.box } : {}), ...(selection?.approved ? { approved: selection.approved } : {}), ...(repository && operation === "install" ? { repository } : {}), confirm: true });
    if (result === null) button.disabled = false;
    return result;
  }

  /** Update all: administrator mode is asked for once, before the first update; what can't be started is said. */
  async humanUpdateAll(button) {
    if (button) button.disabled = true;
    try {
      if (this.model.updatable(this.library?.updates).some(app => !this.needsReview(app) && this.requiresElevation(app.provider))) {
        // Without it the other apps are still updated, and the result names how many were left.
        try { await this.ensureElevated("app.install"); this.updateElevationHeader(); } catch { /* counted as locked */ }
      }
      const result = await this.runCommand("appcenter.updates.install", { ...(this.provider === "all" ? {} : { provider: this.provider }), confirm: true });
      if (!result) return null;
      const left = [
        [result.review, "Need your review: {count}. Update them one by one."],
        [result.locked, "Need administrator mode: {count}."],
        [result.failed, "Could not be started: {count}. Try them one by one."]
      ].filter(([list]) => list.length).map(([list, words]) => this.t(words, { count: list.length }));
      this.tell([result.started.length ? this.t("Apps being updated: {count}.", { count: result.started.length }) : "", ...left].filter(Boolean).join(" "), result.failed.length ? "error" : false);
      return result;
    } finally { if (button) button.disabled = false; }
  }

  /** Its exact changes are shown and approved for each update (confirmBoxInstall). */
  needsReview(app) { return this.state.providers.find(item => item.id === app.provider)?.transactionPlan === true; }

  /** Removing always asks, and says so when the app's own files go with it. */
  confirmRemoval(provider, { id, name }) {
    const app = name || id;
    const message = ["windows", "android"].includes(provider)
      ? this.t("Remove {name}? Its settings and the files it keeps inside itself are deleted too. This can't be undone.", { name: app })
      : provider === "cli" ? this.t("Remove {name}? The accounts it is signed in to in its Box are signed out too.", { name: app })
      : this.t("Remove {name}? To use it again, you need to install it again.", { name: app });
    return this.destructiveDialog(message, { title: this.t("Remove {name}", { name: app }), confirmLabel: this.t("Remove") });
  }

  async applyContent(button) {
    button.disabled = true;
    const result = await this.runCommand("appcenter.content.apply", { id: button.dataset.id, confirm: true });
    if (result !== null) this.tell(this.t("Applied successfully."));
    button.disabled = false;
  }

  /** A container's state in the person's words. */
  containerState(status) {
    return this.t({ running: "Running", exited: "Stopped", stopped: "Stopped", created: "Stopped", paused: "Paused" }[status] || "Unknown");
  }

  async showContainerLogs(appId) {
    try {
      const outcome = await this.runCommand("appcenter.container.logs", { id: appId, tail: 300 });
      if (outcome === null) return;
      const result = { logs: outcome.output, state: { status: outcome.status } };
      // Must match showAppDetails's modal pattern exactly: class "ac-modal-backdrop"
      // (the only class with real position/z-index/centering CSS -- "ac-details-modal"
      // matched no stylesheet rule at all, so this modal previously rendered as an
      // unstyled, unpositioned block appended to document.body outside the App
      // Center's own workspaceHost -- effectively invisible, which is why clicking
      // "Logs" appeared to do nothing) and append to this.workspaceHost, not
      // document.body, so it participates in the same stacking context as every
      // other modal in this component.
      const modal = document.createElement("div"); modal.className = "ac-modal-backdrop";
      modal.innerHTML = `<section class="ac-container-log-view" role="dialog" aria-modal="true" aria-label="${this.t("Container logs")}"><header><div><h2>${this.escape(appId)}</h2><small class="ac-log-status">${this.escape(this.containerState(result.state?.status))} · ${this.t("Live tailing")}</small></div><div><button data-copy-logs><i class="bi bi-copy"></i> ${this.t("Copy")}</button><button class="close" aria-label="${this.t("Close")}"><i class="bi bi-x-lg"></i></button></div></header><pre>${this.escape(result.logs || this.t("No logs yet."))}</pre></section>`;
      const pre = modal.querySelector("pre");
      let lastLogs = result.logs || "";
      const isPinnedToBottom = () => pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
      const tailTimer = setInterval(async () => {
        // The dialog can also go because another one opened, a command closed it or the window did.
        if (this.destroyed || !modal.isConnected) return clearInterval(tailTimer);
        const statusEl = modal.querySelector(".ac-log-status");
        try {
          const next = await this.rpc("AppCenterRpc.getContainerLogs", { appId, tail: 300 });   // live tail: the same read the command performs
          if (statusEl) statusEl.textContent = `${this.containerState(next.state?.status)} · ${this.t("Live tailing")}`;
          if ((next.logs || "") === lastLogs) return;
          const pinned = isPinnedToBottom();
          lastLogs = next.logs || "";
          pre.textContent = lastLogs || this.t("No logs yet.");
          if (pinned) pre.scrollTop = pre.scrollHeight;
        } catch (error) {
          // The next read may work again; until then nothing here claims to be live.
          if (statusEl) statusEl.textContent = this.t("The logs can't be read right now. Trying again…");
          this.log.warn("Container logs could not be read", { appId, message: error?.message });
        }
      }, 2000);
      const stopTailing = () => { clearInterval(tailTimer); modal.remove(); };
      modal.querySelector(".close").onclick = stopTailing;
      modal.onclick = event => { if (event.target === modal) stopTailing(); };
      modal.querySelector("[data-copy-logs]").onclick = () => navigator.clipboard.writeText(lastLogs).then(() => this.tell(this.t("Copied."))).catch(() => this.tell(this.t("It could not be copied."), true));
      this.workspaceHost.appendChild(modal);
      holdModal(modal, { close: stopTailing });
      pre.scrollTop = pre.scrollHeight;
    } catch (error) { this.tell(this.commandProblemText(error), true); }
  }

  taskDisplayName(task) {
    const rawId = String(task.appId || "").replace(/^subsystem:/, "");
    const records = Array.isArray(this.apps) ? this.apps : [...(this.apps?.updates || []), ...(this.apps?.installed || [])];
    const match = records.find(app => app.id === rawId && (!task.providerId || app.provider === task.providerId));
    return match?.name || task.message || rawId || task.type;
  }

  /** The install queue is the title bar's badge; its count follows the tasks. */
  renderQueue() {
    this.titlebar?.sync();
  }

  /** The queue's panel under the badge (the appcenter.tasks.list result, newest state from the window). */
  renderQueuePopover(body, result) {
    const tasks = (result?.tasks || this.model.taskList()).filter(task => ["pending", "running", "paused"].includes(task.status));
    body.classList.add("ac-queue-pop");
    body.innerHTML = tasks.length ? `<strong>${this.t("Installation queue")}</strong>${tasks.map(task => `
      <div class="ac-queue-item">
        <span>${this.escape(this.taskDisplayName(task))}</span>
        ${this.taskProgressActions(task)}
      </div>`).join("")}` : `<p class="ac-empty-list">${this.t("Nothing is installing")}</p>`;
    this.wireTaskCancel(body, () => this.renderQueuePopover(body));
  }

  async ensureElevated(scope = "app.install") {
    const token = this.elevationTokens.get(scope);
    if (token) return token;
    const app = { id: "org.appmage.AppCenter", name: "App Center" };
    const elevatedToken = await this.requestElevationForApp(app, [scope]);
    if (elevatedToken) {
      this.elevationTokens.set(scope, elevatedToken);
      return elevatedToken;
    }
    throw new Error("Administrator elevation not granted.");
  }

  /** The administrator unlock (a human approval, never a command) now sits in the account menu. */
  updateElevationHeader() {
    this.titlebar?.sync();
  }

  async toggleElevation() {
    if (!this.elevationTokens.get("app.install")) {
      try { await this.ensureElevated("app.install"); }
      catch (error) { this.log.warn("Administrator unlock not granted", { message: error?.message }); }
    } else {
      const tokens = [...new Set(this.elevationTokens.values())];
      await Promise.all(tokens.map(elevationToken => this.rpc("OSElevationRpc.revokeElevationToken", { elevationToken }, { elevationToken }).catch(() => null)));
      this.elevationTokens.clear();
    }
    this.model.notify();
    this.updateElevationHeader();
  }

  async showAppDetails(app) {
    const old = this.workspaceHost.querySelector(".ac-modal-backdrop");
    old?.remove();

    // Show loading indicator
    const loadingModal = this.el("div", "ac-modal-backdrop");
    loadingModal.innerHTML = `
      <section class="ac-modal" style="width: 320px; text-align: center; padding: 24px; border-radius: var(--os-radius-md); border: 1px solid var(--os-border-color, var(--bs-border-color)); background: var(--os-surface-0, var(--bs-body-bg));">
        <div class="spinner-border text-primary" role="status" style="width: 2.5rem; height: 2.5rem; margin-bottom: 12px; border: .25em solid currentColor; border-right-color: transparent; border-radius: 50%; display: inline-block; animation: spinner-border .75s linear infinite;"></div>
        <div style="font-size: var(--os-text-base); font-weight: 500;">${this.t("Fetching application details...")}</div>
      </section>
      <style>
        @keyframes spinner-border {
          to { transform: rotate(360deg); }
        }
      </style>
    `;
    this.workspaceHost.appendChild(loadingModal);
    holdModal(loadingModal);

    let details = app;
    try {
      details = await this.rpc("AppCenterRpc.getAppDetails", { provider: app.provider, appId: app.id });
    } catch (err) {
      this.log.error("Failed to fetch app details:", err);
    }
    await loadSanitizer().catch((error) => this.log.warn("The sanitiser did not load", { error: error?.message }));
    if (this.destroyed || !loadingModal.isConnected) return;
    loadingModal.remove();

    const modal = this.el("div", "ac-modal-backdrop");
    const screenshots = Array.isArray(details.screenshots) ? details.screenshots.filter(Boolean) : [];

    const iconUrl = this.iconSrc(details.icon || details.id);

    const task = this.taskForApp(details);
    const isRunning = Boolean(task && ["running", "pending", "paused"].includes(task.status));

    modal.innerHTML = `
      <section class="ac-modal app-details-modal" role="dialog" aria-modal="true" aria-label="${this.escape(appName(details, (name) => this.t(name)))}" style="padding: 0; overflow: hidden; display: flex; flex-direction: column; width: 680px; max-width: 90%; height: 500px; max-height: 90vh; border-radius: var(--os-radius-lg); border: 1px solid var(--os-border-color, var(--bs-border-color)); background: var(--os-surface-0, var(--bs-body-bg)); box-shadow: var(--os-shadow-xl);">
        <header style="padding: 24px; display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 1px solid var(--os-border-color, var(--bs-border-color)); flex-shrink: 0;">
          <div style="display: flex; gap: 16px; align-items: center;">
            <div class="ac-app-icon" style="width: 56px; height: 56px; background: transparent;">
              <img src="${this.escape(iconUrl)}" data-img-fallback="icon" style="width: 100%; height: 100%; object-fit: contain; border-radius: var(--os-radius-md);" />
            </div>
            <div>
              <h2 style="margin: 0; font-size: calc(var(--os-text-base) * 1.429); font-weight: 700;" ${appNameMark(details)}>${this.escape(appName(details, (name) => this.t(name)))}</h2>
              <p style="margin: 4px 0 0; font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color));">${details.provider === "store" ? `<span data-testid="ac-details-publisher">${this.escape(this.t("by {name}", { name: storePublisher(details, (s) => this.t(s)) }))}</span> · ${this.escape(details.repository || "AppMageOS Store")}` : `${this.escape(details.runtimeType || details.provider)} Application`}</p>
            </div>
          </div>
          <button class="ac-icon-btn close" aria-label="${this.t("Close")}"><i class="bi bi-x-lg"></i></button>
        </header>
        <div class="app-details-body" style="flex: 1; overflow-y: auto; padding: 24px; display: flex; flex-direction: column; gap: 24px;">
          <div>
            <h4 style="font-size: var(--os-text-sm); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0 0 8px;">${this.t("Description")}</h4>
            <div style="font-size: var(--os-text-base); line-height: 1.6; margin: 0; color: var(--os-text-primary, var(--bs-body-color));">${details.description ? renderUntrusted(this.tKnown(details.description), { format: "html" }) : this.t("No description provided.")}</div>
          </div>
          ${this.appNotice(details)}${this.supportNote(details)}${this.automaticUpdates.detailsHtml(details)}
          ${this.containerAccessSection(details)}
          ${details.provider === "store" ? (this.storeDetails ||= new StoreDetailsSection(this)).html(details) : ""}
          ${screenshots.length ? `<div>
            <h4 style="font-size: var(--os-text-sm); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--os-text-secondary, var(--bs-secondary-color)); margin: 0 0 12px;">${this.t("Screenshots")}</h4>
            <div class="screenshot-carousel" style="display: flex; gap: 12px; overflow-x: auto; padding-bottom: 8px; scroll-snap-type: x mandatory; scrollbar-width: thin;">
              ${screenshots.map(src => `
                <img loading="lazy" decoding="async" src="${this.escape(src)}" alt="Screenshot" style="max-width: 100%; height: 220px; object-fit: contain; border-radius: var(--os-radius-sm); border: 1px solid var(--os-border-color, var(--bs-border-color)); scroll-snap-align: start; flex-shrink: 0;" />
              `).join("")}
            </div>
          </div>` : ""}
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; border-top: 1px solid var(--os-border-color, var(--bs-border-color)); padding-top: 24px;">
            <div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Version")}</span>
              <span style="font-size: var(--os-text-base); font-weight: 600;">${this.escape(details.version || this.t("Unknown"))}</span>
            </div>
            ${details.size || app.size ? `<div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Size")}</span>
              <span style="font-size: var(--os-text-base); font-weight: 600;">${this.escape(details.size || app.size)}</span>
            </div>` : ""}
            <div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Provider Format")}</span>
              <span style="font-size: var(--os-text-base); font-weight: 600; ">${this.escape(this.formatName(details.provider))}</span>
            </div>
            ${details.provider === "store" ? `<div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Publisher")}</span>
              <span style="font-size: var(--os-text-base); font-weight: 600;">${this.escape(storePublisher(details, (s) => this.t(s)))}</span>
            </div>` : ""}
            <div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Repository")}</span>
              <span style="font-size: var(--os-text-base); font-weight: 600;">${this.escape(details.repository || this.t("Built in"))}</span>
            </div>
            <div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Categories")}</span>
              <span style="font-size: var(--os-text-base); font-weight: 600; text-transform: capitalize;">${this.escape(details.categories?.map(id => this.categoryLabel(id)).join(", ") || this.t("None"))}</span>
            </div>
            ${details.website ? `<div>
              <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); display: block;">${this.t("Website")}</span>
              <a href="${this.escape(details.website)}" target="_blank" rel="noopener noreferrer" style="font-size: var(--os-text-base); font-weight: 600; color: var(--os-accent, var(--bs-primary));">${this.escape(details.website.replace(/^https:\/\//, ""))} <i class="bi bi-box-arrow-up-right" style="font-size: var(--os-text-2xs);"></i></a>
            </div>` : ""}
          </div>
        </div>
        <div class="ac-details-problem">${this.taskProblem(details)}</div>
        <footer class="ac-details-footer" style="padding: 16px 24px; border-top: 1px solid var(--os-border-color, var(--bs-border-color)); display: flex; justify-content: space-between; align-items: center; gap: 12px; background: color-mix(in srgb, var(--os-scrim-color) 5%, transparent); flex-shrink: 0; min-height: 72px; box-sizing: border-box;">
          <div class="ac-details-progress-container" style="flex: 1; display: ${isRunning ? 'block' : 'none'};">
            ${isRunning ? this.taskProgressActions(task) : ""}
          </div>
          <div class="ac-details-buttons" style="display: flex; gap: 12px; justify-content: flex-end; align-items: center;">
            ${details.contentType === "container" && details.installed ? this.containerActions(details) : ""}
            ${!isRunning ? this.displayAction(details) : ""}
            ${this.contentActions(details)}
            ${this.canLaunch(details) && !isRunning ? `
              <button class="btn-ubuntu ac-details-launch" style="padding: 10px 24px; font-weight: 600;" data-id="${this.escape(details.id)}" data-provider="${this.escape(details.provider)}"><i class="bi bi-play-fill"></i> ${this.t("Launch")}</button>
            ` : ""}
            ${this.installAction(details, "btn-ubuntu ac-details-action", isRunning)}
          </div>
        </footer>
      </section>
    `;

    this.workspaceHost.appendChild(modal);
    holdModal(modal);
    const close = () => modal.remove();
    this.automaticUpdates.wire(modal, details);
    if (details.provider === "store") this.storeDetails.wire(modal, details, { onChanged: () => { close(); return this.loadApps(); } });
    modal.querySelector(".close").addEventListener("click", close);
    modal.addEventListener("click", event => { if (event.target === modal) close(); });

    const detailsAction = modal.querySelector(".ac-details-action");
    if (detailsAction && isRunning) detailsAction.dataset.taskId = task.id;
    if (detailsAction) detailsAction.onclick = async (event) => {
      const btn = event.currentTarget;
      if (btn.disabled) return;
      const result = await this.humanChange(btn);
      if (result === null) return;
      if (!result.taskId) return;
      btn.dataset.taskId = result.taskId;
      const submitted = this.activeTasks.find(item => item.id === result.taskId);
      if (submitted) return this.updateDetailModal(submitted);
      // Show progress immediately in the modal
      const progressContainer = modal.querySelector(".ac-details-progress-container");
      if (progressContainer) {
        progressContainer.style.display = "block";
        progressContainer.innerHTML = this.taskProgressActions({ status: "pending" });
      }
    };

    modal.querySelector(".ac-display")?.addEventListener("click", () => this.offerDisplay(details.provider, details.id));
    const launchBtn = modal.querySelector(".ac-details-launch");
    if (launchBtn) {
      launchBtn.onclick = () => {
        this.runCommand("appcenter.app.launch", { provider: launchBtn.dataset.provider, id: launchBtn.dataset.id });
        close();
      };
    }
    modal.querySelector(".ac-container-control")?.addEventListener("click", async event => {
      const button = event.currentTarget; button.disabled = true;
      if (await this.runCommand("appcenter.container.control", { id: button.dataset.id, action: button.dataset.action, confirm: true }) === null) { button.disabled = false; return; }
      modal.remove();
      await this.loadApps();
    });
    this.wireTaskCancel(modal);
    modal.querySelector(".ac-container-cli")?.addEventListener("click", event => { void this.runCommand("appcenter.container.cli", { id: event.currentTarget.dataset.id }); close(); });
    modal.querySelector(".ac-container-logs")?.addEventListener("click", event => { modal.remove(); this.showContainerLogs(event.currentTarget.dataset.id); });
    modal.querySelectorAll(".ac-copy-endpoint").forEach(button => button.addEventListener("click", event => {
      navigator.clipboard.writeText(event.currentTarget.dataset.endpoint || "").then(() => this.tell(this.t("Address copied."))).catch(() => this.tell(this.t("It could not be copied."), true));
    }));
    modal.querySelector(".ac-update")?.addEventListener("click", event => { const button = event.currentTarget; modal.remove(); this.humanChange(button); });
    modal.querySelector(".ac-apply")?.addEventListener("click", event => this.applyContent(event.currentTarget));
    this.applyNetworkActionBlock();
  }

  /**
   * Submit an install, removal or update through the owning service. The shared command executor calls this; it never prompts
   * (the human unlock dialog runs in humanChange, before the command). Returns the service answer, or throws after restoring the card.
   */
  async submitChange({ operation, record, repository, box, approved }) {
    const id = record.id;
    const provider = record.provider;
    const key = `${provider}:${id}`;
    this.pendingAppOperations.set(key, null);
    this.setStatus(operation === "uninstall" ? this.t("Removing…") : operation === "update" ? this.t("Updating application…") : this.t("Installing..."));
    try {
      const scope = operation === "uninstall" ? "app.remove" : "app.install";
      const elevationToken = this.requiresElevation(provider) ? (this.elevationTokens.get(scope) || null) : null;
      const method = operation === "uninstall" ? "AppCenterRpc.uninstall" : operation === "update" ? "AppCenterRpc.update" : "AppCenterRpc.install";
      const params = operation === "update" ? { provider, appId: id } : { provider, appId: id, ...(repository && operation === "install" ? { repository } : {}) };
      if (box) params.box = box;
      if (approved) params.approved = approved;
      // While trying AppMageOS downloads are kept in memory; the server asks first when little is left.
      const result = operation === "uninstall" ? await this.rpc(method, params, { elevationToken })
        : await this.withLiveSpaceConfirm(spaceConfirmed => this.rpc(method, spaceConfirmed ? { ...params, spaceConfirmed } : params, { elevationToken }));
      if (result?.taskId) this.pendingAppOperations.set(key, result.taskId);
      else this.pendingAppOperations.delete(key);
      if (result === null && operation !== "uninstall") this.setStatus("");
      this.trackSubmittedTask(result, id, provider, operation === "uninstall" ? "app-uninstall" : operation === "update" ? "app-update" : "app-install");
      this.clearPendingForTerminalTask(this.activeTasks?.find(task => task.id === result?.taskId));
      return result;
    } catch (error) {
      this.pendingAppOperations.delete(key);
      this.patchTaskPresentations();
      throw error;
    }
  }

  /**
   * Run a contract command for a human action. Human actions are serialized in arrival order: the contract runs
   * one command at a time, so a click that lands while another command is still settling waits its turn instead of being dropped.
   * A failure is shown in the status line and returns null, never thrown into the DOM handler.
   */
  runCommand(id, input = {}) {
    const filter = id === "appcenter.filter.set";
    if (filter || id === "appcenter.view.set" || id === "appcenter.search.set") this.leaveBrowse?.();
    if (filter) {
      this.renderViewLoading(this.view === "manage" ? "Loading installed applications..." : "Loading catalog...", input.format);
      if (this.pendingFilter) {
        Object.assign(this.pendingFilter, input);
        return this._humanQueue;
      }
      this.pendingFilter = input = { ...input };
    } else this.pendingFilter = null;
    const turn = (this._humanQueue || Promise.resolve()).then(() => {
      if (this.pendingFilter === input) this.pendingFilter = null;
      return this.runCommandNow(id, input);
    });
    this._humanQueue = turn.catch(() => null);
    return turn;
  }

  async runCommandNow(id, input) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) return null;
      try { return (await this.applicationContract.execute(id, input)).result; }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        this.log.warn("App Center command failed", { commandId: id, code: error.code, message: error.message });
        this.tell(this.commandProblemText(error), true);
        return null;
      }
    }
  }

  /** A refused or failed command in the person's words. Its own message is for agents and the log. */
  commandProblemText(error) {
    // The resolver's refusals (offline, network sign-in) are translation keys.
    if (["NOT_AVAILABLE_HERE", "LIVE_SPACE_TOO_LARGE"].includes(error?.code)) return this.t(error.message);
    if (BOX_PROBLEMS.has(error?.code)) return this.boxProblemText(error);
    const network = problemFromError(error);
    if (network) return this.networkNoticeText(catalogFailure({ connectivity: this.connectivityState, problem: network, networkAnswer: this.networkAnswer }));
    return this.t({
      ELEVATION_REQUIRED: "Unlock administrator mode first. It is in the account menu.",
      TARGET_NOT_FOUND: "That app isn't on the list any more. Refresh, then try again.",
      TARGET_NOT_READY: "App Center is still loading. Try again in a moment.",
      COMMAND_TIMEOUT: "This is taking too long. Try again in a moment.",
      COMMAND_BUSY: "App Center is still loading. Try again in a moment.",
      CONTROL_NOT_ACTIONABLE: "That isn't possible now. Refresh to see what has changed.",
      INVALID_COMMAND_INPUT: "Check what you entered, then try again.",
      VERIFICATION_FAILED: "It couldn't be confirmed that this worked. Refresh to see."
    }[error?.code] || "That didn't work. Try again.");
  }

  trackSubmittedTask(result, appId, providerId, type) {
    if (!result?.taskId) return;
    if (!this.activeTasks?.some(task => task.id === result.taskId)) {
      this.activeTasks ||= [];
      this.activeTasks.push({
        id: result.taskId, appId, providerId, type, status: "pending", progress: 0,
        phase: "queued", message: this.t(type.includes("uninstall")
          ? "Queued for removal" : type.includes("update") ? "Queued for update" : "Queued for installation")
      });
      this.patchTaskPresentations();
      this.renderQueue();
    }
    this.scheduleTaskReconciliation(250);
  }

  applyTaskList(tasks, reconciling = false) {
    const previous = new Map((this.activeTasks || []).map(task => [task.id, task]));
    this.activeTasks = (tasks || []).filter(task =>
      task.type?.includes("install") || task.type?.includes("update")
    );
    for (const task of this.activeTasks) {
      this.observeTaskCompletion(task, previous.get(task.id), reconciling);
      this.clearPendingForTerminalTask(task);
    }
    this.reconcileCatalogTasks();
  }

  // A CLI or Assistant operation has no local submission timer. Reuse the
  // same debounced reconciliation for both socket feeds. Historical tasks
  // and progress samples must never trigger repeated catalogue reads.
  observeTaskCompletion(task, previous, reconciling = false) {
    if (this.destroyed || !task.providerId || task.status !== "completed" || previous?.status === "completed") return;
    if (!previous && !(task.endTime >= this.taskWatchStartedAt)) return;
    (this.awaitingInventory ||= new Set()).add(task.id);
    if (!reconciling) this.scheduleTaskReconciliation(80);
  }

  scheduleTaskReconciliation(delay = 1000) {
    clearTimeout(this.taskReconcileTimer);
    this.taskReconcileTimer = setTimeout(() => this.reconcileTaskRunner(), delay);
  }

  async reconcileTaskRunner() {
    if (this.taskReconcileInFlight) return this.scheduleTaskReconciliation();
    this.taskReconcileInFlight = true;
    try {
      const tasks = await this.rpc("TaskRunnerRpc.listTasks");
      if (this.destroyed) return;
      this.applyTaskList(tasks, true);
      const boxFailures = [];
      for (const [id, info] of this.boxTasks || []) {
        const task = tasks.find(item => item.id === id);
        if (task && ["pending", "running", "paused"].includes(task.status)) {
          if (task.phase === "waiting-for-box") this.setStatus(this.t("Close apps and Terminal tabs in this Box to continue."));
          continue;
        }
        this.boxTasks.delete(id);
        this.displayRequests.delete(info.request);
        (this.awaitingInventory ||= new Set()).add(id);
        const detail = this.workspaceHost.querySelector(".ac-details-action");
        if (info.appId && detail?.dataset.id === info.appId && detail.dataset.provider === info.provider) {
          await this.showAppDetails({ provider: info.provider, id: info.appId });
        }
        if (task?.status === "failed") {
          this.log.warn("Box task failed", { id, code: task.metadata?.problemCode, error: task.error });
          boxFailures.push(this.boxTaskProblemText(info, task));
        }
      }
      const action = this.workspaceHost.querySelector(".ac-modal-backdrop")?.querySelector(".ac-details-action");
      if (action) this.updateDetailModal(this.taskForApp(action.dataset));
      this.patchTaskPresentations();
      this.renderQueue();

      const active = this.activeTasks.some(task => ["pending", "running", "paused"].includes(task.status));
      if (active || this.boxTasks?.size) {
        this.scheduleTaskReconciliation(1000);
        if (this.awaitingInventory?.size) await this.loadApps({ preserve: true });
      } else {
        this.setStatus("");
        await this.loadApps({ preserve: true });
        this.reportFailedTasks();
      }
      if (boxFailures.length && !this.destroyed) this.tell(boxFailures.at(-1), true);
    } catch (error) {
      // Socket events remain the fast path. Retry transient TaskRunner failures
      // while a submitted operation is still represented locally as active.
      if (!this.destroyed && (this.boxTasks?.size || this.awaitingInventory?.size || (this.activeTasks || []).some(task => ["pending", "running", "paused"].includes(task.status)))) {
        this.scheduleTaskReconciliation(2000);
      }
    } finally {
      this.taskReconcileInFlight = false;
    }
  }

  /** Say each failure once in the status line: the app may be off this view, or filtered out of it. */
  reportFailedTasks() {
    const said = this.reportedFailures ||= new Set();
    const failed = latestTerminalTasks(this.activeTasks).filter(task => task.status === "failed" && task.endTime >= this.taskWatchStartedAt && !said.has(task.id));
    if (!failed.length || this.destroyed) return;
    for (const task of failed) {
      said.add(task.id);
      this.log.warn("App change failed", { type: task.type, provider: task.providerId, appId: task.appId, code: task.metadata?.problemCode, error: task.error });
    }
    const task = failed.at(-1);
    const name = this.visibleApp(task.providerId, task.appId)?.name || task.appId;
    this.setStatus(`${name}: ${this.taskProblemText(task)}`, true);
  }

  patchCatalogTaskState(task) {
    if (!task?.appId || !["completed", "failed", "cancelled"].includes(task.status)) return;
    // The queue owns status only. A provider refresh owns inventory and permissions.
    const patch = app => this.matchesTask(task, app)
      ? { ...app, taskStatus: task.status, taskError: task.error || null } : app;
    if (Array.isArray(this.apps)) this.apps = this.apps.map(patch);
    else if (this.apps) {
      this.apps.updates = (this.apps.updates || []).map(patch);
      this.apps.installed = (this.apps.installed || []).map(patch);
    }
  }

  reconcileCatalogTasks() {
    for (const task of latestTerminalTasks(this.activeTasks)) this.patchCatalogTaskState(task);
  }

  showRepositories() {
    const old = this.workspaceHost.querySelector(".ac-modal-backdrop");
    old?.remove();
    const modal = this.el("div", "ac-modal-backdrop");
    modal.innerHTML = `<section class="ac-modal" role="dialog" aria-modal="true" aria-labelledby="ac-repo-title">
      <header><div><h2 id="ac-repo-title">${this.t("Repositories")}</h2><p>${this.t("Configure catalogs independently for each application format.")}</p></div><button class="ac-icon-btn close" aria-label="${this.t("Close")}"><i class="bi bi-x-lg"></i></button></header>
      <div class="ac-repo-list">${this.state.repositories.map(repo => this.repositoryRow(repo)).join("") || `<p class="ac-empty">${this.t("No custom repositories configured.")}</p>`}</div>
      <p class="ac-repo-note"><i class="bi bi-info-circle" aria-hidden="true"></i> ${this.escape(this.t("App Center doesn't list the apps of a repository you add. To install one of them, use this command in Terminal. The app then appears in Library."))}<br><code dir="ltr">flatpak install --user ${this.escape(this.t("repository"))} ${this.escape(this.t("app-id"))}</code></p>
      <form class="ac-repo-form">
        <select name="provider" aria-label="${this.t("Application format")}">${this.state.providers.filter(item => item.supportsRepositories).map(item => `<option value="${this.escape(item.id)}" data-i18n-skip>${this.escape(item.name)}</option>`).join("")}</select>
        <input name="id" required pattern="[A-Za-z0-9][A-Za-z0-9._-]{1,63}" placeholder="${this.t("Repository ID")}">
        <input name="name" placeholder="${this.t("Display name")}">
        <input name="url" type="url" required placeholder="https://…">
        <button type="submit" class="ac-action"><i class="bi bi-plus-lg"></i>${this.t("Add repository")}</button>
      </form>
    </section>`;
    this.workspaceHost.appendChild(modal);
    holdModal(modal);
    const close = () => modal.remove();
    modal.querySelector(".close").addEventListener("click", close);
    modal.addEventListener("click", event => { if (event.target === modal) close(); });
    modal.querySelectorAll(".ac-repo-remove").forEach(button => button.addEventListener("click", async () => {
      const name = this.state.repositories.find(repo => repo.provider === button.dataset.provider && repo.id === button.dataset.id)?.name || button.dataset.id;
      if (!await this.destructiveDialog(this.t("Remove the repository {name}? Apps you installed from it stay, but get no more updates.", { name }),
        { title: this.t("Remove {name}", { name }), confirmLabel: this.t("Remove") })) return;
      if (await this.runCommand("appcenter.repository.remove", { provider: button.dataset.provider, id: button.dataset.id, confirm: true }) !== null) this.showRepositories();
    }));
    modal.querySelector("form").addEventListener("submit", async event => {
      event.preventDefault(); const data = Object.fromEntries(new FormData(event.currentTarget));
      if (await this.runCommand("appcenter.repository.add", { provider: data.provider, id: data.id, ...(data.name ? { name: data.name } : {}), url: data.url, confirm: true }) !== null) this.showRepositories();
    });
    modal.querySelector("input[name=id]").focus();
  }

  repositoryRow(repo) {
    const action = repo.systemDefault ? "" : `<button class="ac-icon-btn ac-repo-remove" data-provider="${this.escape(repo.provider)}" data-id="${this.escape(repo.id)}" aria-label="${this.t("Remove repository")}"><i class="bi bi-trash"></i></button>`;
    return `<div class="ac-repo-row"><i class="bi bi-database"></i><div><strong data-i18n-skip>${this.escape(repo.name || repo.id)}</strong><small>${this.escape(repo.provider)} · ${this.escape(repo.url)}</small></div>${action}</div>`;
  }

  /** `tone`: true or "error" for a fault (error colour), "notice" for a condition such as offline (neutral). */
  setStatus(message, tone = false) {
    const el = this.workspaceHost.querySelector(".ac-status");
    if (!el) return;
    el.textContent = message || "";
    el.classList.toggle("error", tone === true || tone === "error");
    el.classList.toggle("notice", tone === "notice");
  }
  /**
   * The outcome of something the person just did. An open App Center dialog covers the status line, so it is said in the
   * dialog, where they pressed the button; without one it goes to the status line. An empty message clears it.
   */
  tell(message, tone = false) {
    const panel = this.workspaceHost?.querySelector(".ac-modal-backdrop")?.querySelector("section");
    if (!panel) return this.setStatus(message, tone);
    let line = panel.querySelector(".ac-modal-status");
    if (!line) {
      line = this.el("p", "ac-modal-status");
      line.setAttribute("role", "status");
      panel.insertBefore(line, panel.querySelector(":scope > footer"));
    }
    line.textContent = message || "";
    line.classList.toggle("error", tone === true || tone === "error");
  }
  escape(value) { return escapeHtml(value); }

  updateDetailModal(task, appId) {
    const modal = this.workspaceHost.querySelector(".ac-modal-backdrop");
    if (!modal || !modal.querySelector(".ac-details-action")) return;
    
    const actionBtn = modal.querySelector(".ac-details-action");
    if (!actionBtn) return;
    
    const currentAppId = actionBtn.dataset.id;
    if (appId && currentAppId !== appId) return;
    if (task && !this.matchesTask(task, actionBtn.dataset)) return;
    const progressContainer = modal.querySelector(".ac-details-progress-container");
    const problem = modal.querySelector(".ac-details-problem");
    if (problem) problem.innerHTML = this.taskProblem({ id: currentAppId, provider: actionBtn.dataset.provider });
    if (task && ["running", "pending", "paused"].includes(task.status)) {
      actionBtn.dataset.taskId = task.id;
      actionBtn.disabled = true;
      if (progressContainer) {
        progressContainer.style.display = "block";
        this.showTaskProgress(progressContainer, task);
      }
    } else {
      actionBtn.disabled = false;
      if (progressContainer) progressContainer.style.display = "none";
      
      if (task?.status === "completed" && actionBtn.dataset.taskId === task.id) {
        delete actionBtn.dataset.taskId;
        this.showAppDetails({ id: task.metadata?.installedId || currentAppId, provider: actionBtn.dataset.provider, available: false })
          .catch(error => this.setStatus(this.commandProblemText(error), true));
      }
    }
  }

  // Catalog text is mostly third-party (in its own language). Translate the
  // strings we ship a translation for; show the rest as published.
  tKnown(text) {
    return this.appClient?.tx?.hasKey?.(text) ? this.t(text) : text;
  }

  /** The person's word for a format or source id ("flatpak" -> "Flatpak"). */
  formatName(id) {
    const known = (this.state.appTypes || []).find(item => item.id === id) || (this.state.providers || []).find(item => item.id === id);
    return known ? this.tKnown(known.name) : this.tKnown(id);
  }

  categoryLabel(id) {
    const name = (this.state.categories || []).find(item => item.id === id)?.name;
    return name ? this.t(name) : this.tKnown(id);
  }

  async render() { return this.container; }

  destroy() {
    this.stopPressKeys?.();
    this.stopFormats?.();
    this.stopCatalogPaging();
    this.destroyed = true;
    this.leaveBrowse?.();
    this.socket?.off?.("app:open-tab", this.catalogLink);
    this.model.destroy();
    this.creationsView?.destroy?.();
    clearTimeout(this.backgroundRefreshTimer);
    clearTimeout(this.taskReconcileTimer);
    clearTimeout(this.slowCatalogTimer);
    this.refreshSchedule?.stop();
    this.firstSignal?.stop();
    this.rpc("AppCenterRpc.setAppCenterOpen", { open: false }).catch(() => {});
    super.destroy();
  }

  static styles = `${OsAppShellBase.styles}
  .ac-store-account{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 14px;align-items:center;padding:16px 18px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-1)}
  .ac-store-account>i{font-size:var(--os-text-2xl);color:var(--os-accent)}.ac-store-account strong{display:block;font-size:var(--os-text-md)}.ac-store-account small{color:var(--os-text-secondary);font-size:var(--os-text-xs)}
  .ac-store-account>button,.ac-store-account>form,.ac-store-account>.ac-store-note{grid-column:1/-1}.ac-store-account[data-signed-in="true"]{grid-template-columns:auto minmax(0,1fr) auto}.ac-store-account[data-signed-in="true"]>button{grid-column:auto}
  .ac-store-signin{display:flex;flex-wrap:wrap;gap:8px}.ac-store-signin input,.ac-store-creations textarea,.ac-creations textarea,.ac-creations select,.ac-store-details textarea{flex:1 1 180px;min-block-size:38px;padding:8px 12px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:var(--os-surface-0);color:var(--os-text-primary);font:inherit;font-size:var(--os-text-sm)}
  .ac-store-signin input:focus-visible,.ac-creations textarea:focus-visible,.ac-store-details textarea:focus-visible{outline:2px solid var(--os-focus-ring, var(--os-accent));outline-offset:1px}
  .ac-count{font-size:var(--os-text-xs);font-weight:500;opacity:.6;margin-inline-start:6px}
  .ac-store-badge{display:inline-flex;align-items:center;gap:4px;margin-inline-start:8px;padding:2px 8px;border-radius:var(--os-radius-pill);font-size:var(--os-text-2xs);font-weight:600;background:var(--os-surface-3);color:var(--os-text-secondary);vertical-align:middle}
  .ac-store-badge[data-status="published"],.ac-store-badge[data-status="approved"]{background:color-mix(in srgb,var(--os-success) 15%,transparent);color:var(--os-success)}
  .ac-store-badge[data-status="rejected"],.ac-store-badge[data-status="pulled"]{background:color-mix(in srgb,var(--os-danger) 15%,transparent);color:var(--os-danger)}
  .ac-store-badge[data-status="changes-requested"],.ac-store-badge[data-status="in-review"]{background:color-mix(in srgb,var(--os-warning) 18%,transparent);color:var(--os-text-primary)}
  .ac-store-next{margin:6px 0 0;font-size:var(--os-text-xs);color:var(--os-text-secondary)}
  .ac-store-problems{margin:8px 0 0;padding:10px 12px;list-style:none;display:flex;flex-direction:column;gap:6px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-danger) 8%,transparent);font-size:var(--os-text-xs)}
  .ac-store-problems li{display:flex;flex-direction:column;gap:2px}.ac-store-problems code{font-size:var(--os-text-2xs);opacity:.8}
  .ac-store-publish-form,.ac-store-appeal-form,.ac-store-report-form,.ac-store-reply{display:flex;flex-direction:column;gap:8px;margin-block-start:10px}
  .ac-store-publish-form label,.ac-store-appeal-form label,.ac-store-report-form label{display:flex;flex-direction:column;gap:4px;font-size:var(--os-text-xs);color:var(--os-text-secondary)}
  .ac-store-form-actions{display:flex;gap:8px}.ac-store-note{margin:4px 0;font-size:var(--os-text-xs);color:var(--os-text-secondary)}.ac-store-check{display:flex;gap:8px;align-items:flex-start;margin:6px 0;font-size:var(--os-text-sm);color:var(--os-text-primary)}.ac-store-check input{margin-block-start:3px}
  .ac-store-review{display:flex;flex-direction:column;gap:6px;padding:12px 14px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-1)}
  .ac-store-review p{margin:0;font-size:var(--os-text-sm)}.ac-store-review-head{display:flex;align-items:center;gap:8px}.ac-store-review-head small{color:var(--os-text-secondary);font-size:var(--os-text-2xs)}.ac-store-review-head .ac-action-icon{margin-inline-start:auto}
  .ac-compliance{display:flex;flex-direction:column;gap:8px}.ac-compliance-total{margin:0;font-size:var(--os-text-sm)}.ac-compliance-bar{block-size:8px;border-radius:var(--os-radius-pill);background:var(--os-surface-3);overflow:hidden}.ac-compliance-bar>span{display:block;block-size:100%;background:var(--os-accent)}.ac-compliance-list{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:4px 16px;font-size:var(--os-text-xs)}.ac-compliance-list li{display:flex;justify-content:space-between;gap:8px;color:var(--os-text-secondary)}.ac-compliance-list li[data-ok="true"]{color:var(--os-text-primary)}
  .ac-stars{color:var(--os-warning);letter-spacing:1px}.ac-store-rating{margin:0;font-size:var(--os-text-sm)}
  .ac-store-publisher-reply{margin:0;padding:8px 12px;border-inline-start:3px solid var(--os-accent);background:var(--os-surface-2);border-radius:var(--os-radius-sm);font-size:var(--os-text-xs)}
  .ac-store-details{display:flex;flex-direction:column;gap:10px}.ac-store-reviews{display:flex;flex-direction:column;gap:8px}
  .ac-detail-heading{font-size:var(--os-text-sm);font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--os-text-secondary);margin:6px 0 0}
  .ac-store-star-input{display:flex;gap:4px}.ac-store-star-input label{cursor:pointer;color:var(--os-text-secondary);font-size:var(--os-text-lg);transition:color var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
  .ac-store-star-input input{position:absolute;opacity:0;inline-size:1px;block-size:1px}.ac-store-star-input label:has(input:checked),.ac-store-star-input label:has(~ label input:checked),.ac-store-star-input label:hover{color:var(--os-warning)}
  .ac-store-star-input label:has(input:focus-visible){outline:2px solid var(--os-accent);border-radius:var(--os-radius-sm)}
  .ac-store-update-ask p{display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:var(--os-text-sm)}
  .visually-hidden{position:absolute;inline-size:1px;block-size:1px;overflow:hidden;clip-path:inset(50%)}
  /* The view switch, search, install queue and account live in the title bar (the shell's title bar standard); the content keeps one slim filter row. */
  .ac-workspace{display:flex;flex-direction:column;block-size:100%;inline-size:100%;min-block-size:0;background:var(--os-surface-0, var(--bs-body-bg));color:var(--os-text-primary, var(--bs-body-color))}
  .ac-main{--ac-pad:clamp(14px,3vw,32px);flex:1 1 auto;min-block-size:0;min-inline-size:0;overflow:auto;padding:0 var(--ac-pad) var(--ac-pad)}
  .ac-filterbar{position:sticky;z-index:20;inset-block-start:0;display:flex;align-items:center;gap:var(--os-space-2, 8px);min-block-size:44px;box-sizing:border-box;margin-inline:calc(-1 * var(--ac-pad));margin-block-end:var(--os-space-4, 16px);padding:6px var(--ac-pad);background:color-mix(in srgb,var(--os-surface-0, var(--bs-body-bg)) 92%,transparent);backdrop-filter:blur(14px);border-block-end:1px solid var(--os-border-color, var(--bs-border-color));overflow-x:auto;scrollbar-width:none}
  .ac-filterbar::-webkit-scrollbar{display:none}.ac-filterbar[data-view="creations"] .ac-filter{display:none}.ac-filterbar[data-view="creations"]:has(.ac-status:empty){display:none}
  .ac-filter{flex:0 1 200px;min-inline-size:0;max-inline-size:220px;text-overflow:ellipsis;white-space:nowrap;overflow:hidden;transition:transform var(--os-t-fast),outline-color var(--os-t-fast)}
  @media(hover:hover){}.ac-filter:active{transform:scale(.97)}.ac-filter:focus-visible{outline:2px solid var(--os-accent, var(--bs-primary));outline-offset:1px}
  .ac-filter.is-set{outline:1px solid color-mix(in srgb,var(--os-accent, var(--bs-primary)) 70%,transparent);outline-offset:-1px}
  .ac-filterbar .ac-status{flex:1 1 auto;min-inline-size:0;min-block-size:0;text-align:end;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ac-progress-container{max-width:100%;font-size:var(--os-text-2xs);color:var(--os-text-secondary)}.ac-progress-container progress{display:block;width:100%;accent-color:var(--os-accent)}
  .ac-progress-line{display:flex;align-items:center;justify-content:space-between;gap:8px;min-block-size:24px}.ac-progress-line>span{min-inline-size:0;overflow:hidden;text-overflow:ellipsis}
  .ac-task-cancel{flex:none;padding:2px 8px;min-block-size:24px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:transparent;color:var(--os-text-primary);font:inherit;cursor:pointer}
  .ac-task-cancel:hover{background:var(--os-hover-bg)}.ac-task-cancel:active{transform:scale(.97)}.ac-task-cancel:focus-visible{outline:2px solid var(--os-accent);outline-offset:1px}.ac-task-cancel:disabled{opacity:.55;cursor:wait}
  .ac-card:focus-visible,.ac-list-row:focus-visible{outline:2px solid var(--os-accent, var(--bs-primary));outline-offset:2px}
  .ac-carousel-controls i:dir(rtl){transform:scaleX(-1)}
  .ac-update-all{align-self:flex-start;margin-block-end:8px}
  .ac-repo-note{margin:0;padding:10px 12px;border-radius:var(--os-radius-sm);background:var(--os-surface-2, var(--bs-tertiary-bg));font-size:var(--os-text-sm);line-height:1.5}
  .ac-checking,.ac-more-note{display:flex;align-items:center;gap:8px;margin:0;font-size:var(--os-text-sm);color:var(--os-text-secondary, var(--bs-secondary-color))}
  .ac-more-note{justify-content:center;padding-block:16px}
  .ac-modal-status:empty{display:none}
  .ac-modal-status{margin:0;padding:10px 24px;font-size:var(--os-text-sm)}
  .ac-modal-status.error{color:var(--os-danger, var(--bs-danger))}
  .ac-unchecked{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0;font-size:var(--os-text-sm)}
  .ac-auto-updates{display:flex;flex-direction:column;gap:4px;font-size:var(--os-text-sm)}
  .ac-auto-updates p,.ac-auto-reason{margin:4px 0 0;font-size:var(--os-text-xs);color:var(--os-text-secondary)}
  .ac-list-copy p.ac-auto-reason{white-space:normal}
  .ac-auto-switch{display:inline-flex;align-items:center;gap:8px;align-self:flex-start;cursor:pointer}
  .ac-auto-switch input{accent-color:var(--os-accent)}
  .ac-auto-switch:has(input:disabled){cursor:default;opacity:.6}
  .ac-unchecked>i{color:var(--os-warning)}
  .ac-unchecked>span{flex:1 1 200px}
  .ac-queue-pop{display:flex;flex-direction:column;gap:8px;min-inline-size:240px;max-inline-size:340px}.ac-queue-pop>strong{font-size:var(--os-text-xs);color:var(--os-text-secondary, var(--bs-secondary-color))}.ac-queue-pop .ac-empty-list{margin:0;font-size:var(--os-text-sm);color:var(--os-text-secondary, var(--bs-secondary-color))}.ac-queue-item small{color:var(--os-text-secondary, var(--bs-secondary-color));font-size:var(--os-text-2xs)}
  .ac-queue-item{display:grid;gap:5px;padding:8px;border-radius:var(--os-radius-sm);background:var(--os-surface-3, var(--bs-tertiary-bg))}.ac-queue-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ac-queue-item progress{inline-size:100%;block-size:5px}
  .ac-status{min-block-size:24px;color:var(--os-text-secondary, var(--bs-secondary-color));font-size:var(--os-text-sm)}.ac-status.error{color:var(--bs-danger)}.ac-status.notice{color:var(--os-text-primary,var(--bs-body-color))}.ac-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr));gap:14px}.ac-card{display:grid;grid-template-columns:52px minmax(0,1fr);gap:12px;padding:16px;border:1px solid var(--os-border-color, var(--bs-border-color));border-radius:var(--os-card-radius);background:var(--os-surface-1, var(--bs-secondary-bg));box-shadow:var(--os-shadow-lg);transition:transform var(--os-motion-duration-base) var(--os-motion-easing-standard),border-color var(--os-motion-duration-base) var(--os-motion-easing-standard)}.ac-card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--os-accent, var(--bs-primary)) 40%,var(--os-border-color, var(--bs-border-color)))}.ac-app-icon{inline-size:52px;block-size:52px;border-radius:var(--os-radius-md);display:grid;place-items:center;background:color-mix(in srgb,var(--os-accent, var(--bs-primary)) 14%,transparent);color:var(--os-accent, var(--bs-primary));font-size:calc(var(--os-text-base) * 1.714);font-weight:700;overflow:hidden}.ac-app-icon img{grid-area:1/1;inline-size:100%;block-size:100%;object-fit:contain;border-radius:var(--os-radius-md);background:var(--os-surface-1, var(--bs-secondary-bg))}.ac-app-icon span{grid-area:1/1}.ac-app-copy h2{margin:1px 0 5px;font-size:calc(var(--os-text-base) * 1.071)}.ac-app-copy p{margin:0;color:var(--os-text-secondary, var(--bs-secondary-color));font-size:var(--os-text-xs);line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ac-meta{display:flex;flex-wrap:wrap;gap:6px;margin-block-start:9px}.ac-meta span{min-inline-size:0;max-inline-size:100%;overflow-wrap:anywhere;box-sizing:border-box;padding:3px 7px;border-radius:var(--os-radius-pill);background:var(--os-surface-3, var(--bs-tertiary-bg));font-size:calc(var(--os-text-base) * 0.714)}.ac-card-actions{grid-column:1/-1;display:flex;justify-content:flex-end;gap:8px}.ac-action{justify-self:end;display:inline-flex;align-items:center;gap:7px;border:1px solid var(--os-accent, var(--bs-primary));border-radius:var(--os-radius-sm);padding:8px 14px;background:var(--os-accent, var(--bs-primary));color:var(--os-on-color);font-weight:650;cursor:pointer}.ac-action.secondary{background:transparent;color:var(--os-text-primary, var(--bs-body-color));border-color:var(--os-border-color, var(--bs-border-color))}.ac-action:hover{filter:brightness(1.08)}.ac-action:disabled{opacity:.55;cursor:wait}
  .ac-skeleton{position:relative;overflow:hidden;min-block-size:156px;display:grid;grid-template-columns:52px minmax(0,1fr);gap:12px;padding:16px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-md);background:var(--os-surface-1,var(--bs-secondary-bg))}.ac-skeleton::after{content:"";position:absolute;inset:0;transform:translateX(-110%);background:linear-gradient(100deg,transparent 20%,color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 8%,transparent) 48%,transparent 76%);animation:ac-skeleton-sweep 1.25s ease-in-out infinite}.ac-skeleton-icon,.ac-skeleton-copy i,.ac-skeleton-action{display:block;border-radius:var(--os-radius-sm);background:var(--os-surface-3,var(--bs-tertiary-bg))}.ac-skeleton-icon{inline-size:52px;block-size:52px;border-radius:var(--os-radius-md)}.ac-skeleton-copy{display:grid;align-content:start;gap:9px;padding-block-start:4px}.ac-skeleton-copy i{block-size:10px}.ac-skeleton-copy i:first-child{inline-size:58%;block-size:14px}.ac-skeleton-copy i:nth-child(2){inline-size:92%}.ac-skeleton-copy i:nth-child(3){inline-size:72%}.ac-skeleton-action{grid-column:2;justify-self:end;align-self:end;inline-size:82px;block-size:34px}@keyframes ac-skeleton-sweep{to{transform:translateX(110%)}}
  .ac-linked-app{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-block-end:12px;padding:12px 14px;border:1px solid var(--os-border,var(--bs-border-color));border-radius:var(--os-radius-md,10px);background:var(--os-surface-2,var(--bs-tertiary-bg));color:var(--os-text-primary,var(--bs-body-color));font-size:var(--os-text-sm)}.ac-linked-app span{flex:1 1 240px;min-inline-size:0;overflow-wrap:anywhere}
  .ac-loading-panel{grid-column:1/-1;min-block-size:220px;inline-size:100%;display:flex;align-items:center;justify-content:center;gap:12px;color:var(--os-text-secondary,var(--bs-secondary-color));font-size:var(--os-text-base)}.ac-loading-spinner{inline-size:22px;block-size:22px;border-radius:50%;border:2px solid color-mix(in srgb,var(--os-accent,var(--bs-primary)) 22%,transparent);border-top-color:var(--os-accent,var(--bs-primary));animation:ac-loading-spin .8s linear infinite}@keyframes ac-loading-spin{to{transform:rotate(360deg)}}
  .ac-featured,.ac-catalog{grid-column:1/-1;min-inline-size:0}.ac-section-heading{display:flex;align-items:baseline;gap:10px;margin:4px 0 12px}.ac-section-heading h2{margin:0;font-size:var(--os-text-lg)}.ac-section-heading span{color:var(--os-text-secondary,var(--bs-secondary-color));font-size:var(--os-text-xs)}.ac-featured-track{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(280px,36%);gap:14px;overflow-x:auto;scroll-snap-type:x mandatory;padding:2px 2px 12px}.ac-featured-track .ac-card{scroll-snap-align:start;min-block-size:170px;background:linear-gradient(145deg,color-mix(in srgb,var(--os-accent,var(--bs-primary)) 10%,var(--os-surface-1,var(--bs-secondary-bg))),var(--os-surface-1,var(--bs-secondary-bg)))}.ac-catalog-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr));gap:14px}.ac-card-heading{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:8px}.ac-card-heading h2,.ac-list-copy h3{min-inline-size:0;max-inline-size:100%;overflow-wrap:anywhere;line-height:1.3}.ac-runtime-badge{display:inline-flex;align-items:center;gap:4px;max-inline-size:100%;box-sizing:border-box;overflow-wrap:anywhere;flex:0 1 auto;padding:3px 7px;border-radius:var(--os-radius-pill);background:var(--os-surface-3,var(--bs-tertiary-bg));font-size:calc(var(--os-text-base) * 0.643);font-weight:750;text-transform:uppercase;letter-spacing:.04em}.ac-runtime-badge.runtime-android{color:#35b86b}.ac-runtime-badge.runtime-windows-wine{color:#4b9cff}.ac-runtime-badge.runtime-flatpak{color:#e88a35}.ac-runtime-badge.runtime-web{color:#a66be0}.ac-runtime-badge.runtime-subsystem{color:var(--os-accent,var(--bs-primary))}
  .ac-modal-backdrop{position:absolute;z-index:1000;inset:0;display:grid;place-items:center;padding:20px;background:color-mix(in srgb, var(--os-scrim-color) 48%, transparent);backdrop-filter:blur(6px)}.ac-modal{inline-size:min(720px,100%);max-block-size:min(680px,92%);overflow:auto;padding:22px;border:1px solid var(--os-border-color, var(--bs-border-color));border-radius:var(--os-radius-md);background:var(--os-surface-0, var(--bs-body-bg));box-shadow:var(--os-shadow-xl)}.ac-modal header{display:flex;justify-content:space-between;gap:16px}.ac-modal h2{margin:0}.ac-modal header p{margin:5px 0 18px;color:var(--os-text-secondary, var(--bs-secondary-color))}.ac-icon-btn{inline-size:36px;block-size:36px;border:1px solid var(--os-border-color, var(--bs-border-color));border-radius:var(--os-radius-sm);background:transparent;color:inherit;cursor:pointer}.ac-repo-list{display:flex;flex-direction:column;gap:8px}.ac-repo-row{display:grid;grid-template-columns:36px minmax(0,1fr) 36px;align-items:center;gap:10px;padding:10px;border-radius:var(--os-radius-md);background:var(--os-surface-1, var(--bs-secondary-bg))}.ac-repo-row small{display:block;color:var(--os-text-secondary, var(--bs-secondary-color));overflow:hidden;text-overflow:ellipsis}.ac-repo-form{display:grid;grid-template-columns:130px 1fr;gap:10px;margin-block-start:18px;padding-block-start:18px;border-block-start:1px solid var(--os-border-color, var(--bs-border-color))}.ac-repo-form input,.ac-repo-form select{min-block-size:40px;border:1px solid var(--os-border-color, var(--bs-border-color));border-radius:var(--os-radius-sm);padding-inline:10px;background:var(--os-surface-1, var(--bs-secondary-bg));color:inherit}.ac-repo-form input[name=url],.ac-repo-form .ac-action{grid-column:1/-1}.ac-empty{color:var(--os-text-secondary, var(--bs-secondary-color))}
  @media(max-width:720px){.ac-filterbar{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));overflow:visible}.ac-filterbar .ac-filter{max-inline-size:none;inline-size:100%}.ac-filterbar .ac-filter:nth-of-type(3):last-of-type,.ac-filterbar .ac-category{grid-column:1 / -1}.ac-filterbar .ac-status{grid-column:1 / -1}.ac-filterbar .ac-status:empty{display:none}.ac-grid{grid-template-columns:1fr}.ac-repo-form{grid-template-columns:1fr}.ac-repo-form input[name=url],.ac-repo-form .ac-action{grid-column:auto}}
  @media(prefers-reduced-motion:reduce){.ac-card,.ac-filter{transition:none}.ac-skeleton::after,.ac-loading-spinner{animation:none}}

  .ac-manage-view { grid-column: 1 / -1; display: flex; flex-direction: column; gap: 28px; margin-top: 10px; }
  .ac-manage-section { display: flex; flex-direction: column; gap: 12px; }
  .ac-section-title { font-size: var(--os-text-md); font-weight: 700; color: var(--os-text-primary, var(--bs-heading-color)); margin: 0; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--os-border-color, var(--bs-border-color)); padding-bottom: 8px; }
  .ac-list-container { display: flex; flex-direction: column; gap: 8px; }
  .ac-list-row { display: grid; grid-template-columns: 42px minmax(0, 1fr) auto; gap: 16px; padding: 12px 16px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); background: var(--os-surface-1, var(--bs-secondary-bg)); align-items: center; box-shadow: var(--os-shadow-md); transition: transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard); cursor: pointer; }
  .ac-list-row:hover { transform: translateY(-1px); border-color: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 30%, var(--os-border-color, var(--bs-border-color))); }
  .ac-list-row:active { transform: translateY(0); }
  .ac-list-copy h3 { margin: 0 0 2px; font-size: var(--os-text-base); font-weight: 600; color: var(--os-text-primary, var(--bs-body-color)); }
  .ac-list-copy p { margin: 0; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-xs); line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ac-list-actions { display: flex; align-items: center; gap: 8px; }
  .ac-list-actions:has(.ac-problem) { flex-wrap: wrap; }
  .ac-problem { margin: 0; flex: 1 1 100%; grid-column: 1 / -1; min-inline-size: 0; overflow-wrap: anywhere; font-size: var(--os-text-xs); line-height: 1.4; color: var(--os-danger, var(--bs-danger)); }
  .ac-app-copy .ac-notice, .ac-notice { display: flex; gap: 6px; margin: 6px 0 0; overflow: visible; -webkit-line-clamp: none; overflow-wrap: anywhere; font-size: var(--os-text-xs); line-height: 1.4; color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .ac-details-problem:not(:empty) { padding: 10px 24px; border-top: 1px solid var(--os-border-color, var(--bs-border-color)); }
  .ac-empty-list { color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm); margin: 0; padding: 16px; text-align: center; background: var(--os-surface-3, var(--bs-tertiary-bg)); border-radius: var(--os-radius-md); border: 1px dashed var(--os-border-color, var(--bs-border-color)); }
  .ac-app-icon.small-icon { width: 42px; height: 42px; border-radius: var(--os-radius-sm); font-size: var(--os-text-lg); }
  .ac-app-icon.small-icon img { border-radius: var(--os-radius-sm); }
  /* 2026-12-17: the Confirm Installation card drew with no background and pinned to the top-left: --os-surface is not a token,
     and the reset layer's * {margin:0} removed the UA's centring of a modal dialog. The card names a real surface and centres itself. */
  .ac-box-plan{box-sizing:border-box;max-inline-size:100%;color:var(--os-text-primary, var(--bs-body-color));background:var(--os-surface-0, var(--bs-body-bg));border:1px solid var(--os-border-color, var(--bs-border-color));border-radius:var(--os-radius-lg);inline-size:min(26rem,88vw);max-block-size:88vh;overflow:auto;padding:1.2rem;box-shadow:var(--os-shadow-xl)}
  dialog.ac-box-plan:modal{position:fixed;inset:0;margin:auto;block-size:fit-content}
  .ac-catalog-setup{grid-column:1/-1;justify-self:center;align-self:start;box-sizing:border-box;max-inline-size:100%;display:grid;gap:1rem}.ac-catalog-setup p{margin:0}
  .ac-box-plan::backdrop{background:color-mix(in srgb,var(--os-scrim-color) 48%,transparent);backdrop-filter:blur(6px)}
  .ac-box-plan form,.ac-box-plan section{display:grid;grid-template-columns:minmax(0,1fr);min-inline-size:0;gap:1rem;overflow-wrap:anywhere}
  .ac-box-plan label:not([hidden]),.ac-box-plan section div,.ac-box-plan footer{display:flex;gap:.75rem;align-items:center;justify-content:space-between;flex-wrap:wrap}
  .ac-box-plan :is(b,span,select,button){max-inline-size:100%;min-inline-size:0;white-space:normal;overflow-wrap:anywhere}.ac-box-plan small,.ac-box-plan span{color:var(--os-text-secondary)}
  .ac-box-plan footer{justify-content:flex-end}.ac-box-plan button:active{transform:scale(.97)}
  .ac-action.danger-hover:hover { background: var(--bs-danger); border-color: var(--bs-danger); color: var(--os-on-color); }
  .ac-action-icon { width: 34px; height: 34px; border-radius: 50%; border: 1px solid var(--os-border-color, var(--bs-border-color)); background: transparent; color: var(--os-text-secondary, var(--bs-secondary-color)); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard); padding: 0; }
  .ac-action-icon:hover { background: var(--os-hover-bg); color: var(--os-accent, var(--bs-primary)); border-color: var(--os-accent, var(--bs-primary)); }
  .ac-action-icon.is-hidden { color: var(--bs-danger); border-color: var(--bs-danger-border-subtle); background: color-mix(in srgb, var(--os-danger) 5%, transparent); }
  .ac-action-icon.is-hidden:hover { background: color-mix(in srgb, var(--os-danger) 15%, transparent); color: var(--bs-danger); border-color: var(--bs-danger); }
  .ac-list-row { display: grid; grid-template-columns: 52px 1fr auto; gap: 20px; padding: 16px 20px; min-height: 84px; border: 1px solid var(--os-border-color, var(--bs-border-color)); border-radius: var(--os-radius-md); background: var(--os-surface-1, var(--bs-secondary-bg)); align-items: center; box-shadow: var(--os-shadow-md); transition: all var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1); cursor: pointer; }
  .ac-list-row:hover { transform: translateY(-2px); border-color: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 30%, var(--os-border-color, var(--bs-border-color))); box-shadow: var(--os-shadow-lg); }
  .ac-list-row.is-hidden-row { opacity: 0.72; border-style: dashed; background: color-mix(in srgb, var(--os-surface-1, var(--bs-secondary-bg)) 95%, transparent); }
  .ac-list-row.is-hidden-row:hover { opacity: 0.9; }
  .ac-app-desc { margin: 0 0 6px; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm); line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 1; -webkit-box-orient: vertical; overflow: hidden; }
  .ac-app-meta-line { display: flex; align-items: center; gap: 10px; font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); font-weight: 500; opacity: 0.8; }
  .ac-meta-item { display: inline-flex; align-items: center; gap: 5px; }
  .ac-meta-sep { color: var(--os-border-color, var(--bs-border-color)); font-size: calc(var(--os-text-base) * 0.714); }
  .ac-container-control,.ac-container-logs,.ac-container-cli{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-sm);padding:8px 12px;background:var(--os-surface-2,var(--bs-tertiary-bg));color:inherit;font-weight:650;cursor:pointer}.ac-container-control:hover,.ac-container-logs:hover,.ac-container-cli:hover{border-color:var(--os-accent,var(--bs-primary));color:var(--os-accent,var(--bs-primary))}.ac-container-control:disabled{opacity:.55;cursor:wait}
  .ac-runtime-badge.runtime-oci{color:#7e77ff}.ac-container-log-view{inline-size:min(920px,92vw);block-size:min(640px,86vh);display:grid;grid-template-rows:auto minmax(0,1fr);border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-md);overflow:hidden;background:var(--os-surface-0,var(--bs-body-bg));box-shadow:var(--os-shadow-xl)}.ac-container-log-view header{display:flex;align-items:center;justify-content:space-between;padding:16px 18px;border-block-end:1px solid var(--os-border-color,var(--bs-border-color))}.ac-container-log-view h2{margin:0;font-size:calc(var(--os-text-base) * 1.214)}.ac-container-log-view header>div:last-child{display:flex;gap:8px}.ac-container-log-view button{border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-sm);padding:7px 10px;background:var(--os-surface-2,var(--bs-tertiary-bg));color:inherit}.ac-container-log-view pre{margin:0;padding:18px;overflow:auto;background:#090b10;color:#dce4f2;font:12px/1.55 'JetBrains Mono',monospace;white-space:pre-wrap;overflow-wrap:anywhere}


  /* My creations (redesigned 2026-12-08): account card, grouped creation cards with a state chip, one primary action and a menu; publish dialog. */
  .ac-creations{grid-column:1/-1;display:flex;flex-direction:column;gap:26px;margin-block-start:4px;min-inline-size:0}
  .ac-creations-account{display:flex;flex-wrap:wrap;align-items:center;gap:14px 16px;padding:16px 18px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-1);box-shadow:var(--os-shadow-lg)}
  .ac-creations-avatar{inline-size:44px;block-size:44px;flex-shrink:0;display:grid;place-items:center;border-radius:var(--os-radius-sm);background:var(--os-surface-3);color:var(--os-accent);font-size:var(--os-text-xl)}
  .ac-creations-account-copy{flex:1 1 240px;min-inline-size:0}.ac-creations-account-copy strong{display:block;font-size:var(--os-text-base);overflow:hidden;text-overflow:ellipsis}.ac-creations-account-copy small{display:block;margin-block-start:2px;color:var(--os-text-secondary);font-size:var(--os-text-xs);line-height:1.45}
  .ac-creations-account-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
  .ac-creations-account .ac-store-signin{flex-basis:100%;animation:ac-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard)}.ac-creations-account .ac-store-signin[hidden]{display:none}.ac-store-signin .ac-store-note{flex-basis:100%}
  .ac-creations-banner{display:flex;flex-wrap:wrap;align-items:center;gap:10px 12px;padding:10px 14px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-warning) 14%,transparent);font-size:var(--os-text-sm)}.ac-creations-banner span{flex:1 1 220px}
  .ac-creations-section{display:flex;flex-direction:column;gap:12px;min-inline-size:0}.ac-creations-section .ac-section-heading{margin:0}.ac-creations-section .ac-section-heading h2{font-size:var(--os-text-md)}
  .ac-creations-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,280px),1fr));gap:14px}
  .ac-creation-card{position:relative;display:flex;flex-direction:column;gap:10px;min-inline-size:0;padding:16px;border:1px solid var(--os-border-color);border-radius:var(--os-card-radius);background:var(--os-surface-1);box-shadow:var(--os-shadow-lg);transition:transform var(--os-motion-duration-base) var(--os-motion-easing-standard),border-color var(--os-motion-duration-base) var(--os-motion-easing-standard),box-shadow var(--os-motion-duration-base) var(--os-motion-easing-standard);animation:ac-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard) both}
  .ac-creation-card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--os-accent) 40%,var(--os-border-color));box-shadow:var(--os-shadow-lg)}.ac-creation-card:focus-within{border-color:color-mix(in srgb,var(--os-accent) 55%,var(--os-border-color))}
  .ac-creation-card[aria-busy=true]{cursor:progress}
  .ac-creation-head{display:grid;grid-template-columns:44px minmax(0,1fr) auto;align-items:center;gap:12px}
  .ac-creation-icon{inline-size:44px;block-size:44px;display:grid;place-items:center;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-accent) 14%,var(--os-surface-2));color:var(--os-accent);font-size:var(--os-text-lg)}
  .ac-creation-title{min-inline-size:0}.ac-creation-title h3{margin:0;font-size:var(--os-text-base);font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ac-creation-meta{margin:2px 0 0;color:var(--os-text-secondary);font-size:var(--os-text-xs);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ac-state-chip{align-self:flex-start;display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:var(--os-radius-pill);background:var(--os-surface-3);color:var(--os-text-secondary);font-size:var(--os-text-xs);font-weight:600}
  .ac-state-chip[data-tone=success]{background:color-mix(in srgb,var(--os-success) 15%,transparent);color:var(--os-success)}.ac-state-chip[data-tone=info]{background:color-mix(in srgb,var(--os-accent) 14%,transparent);color:var(--os-accent)}.ac-state-chip[data-tone=warning]{background:color-mix(in srgb,var(--os-warning) 20%,transparent);color:var(--os-text-primary)}.ac-state-chip[data-tone=danger]{background:color-mix(in srgb,var(--os-danger) 15%,transparent);color:var(--os-danger)}
  .ac-creation-note{margin:0;color:var(--os-text-secondary);font-size:var(--os-text-sm);line-height:1.45}
  .ac-creation-notice:empty{display:none}.ac-creation-notice{padding:6px 10px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-success) 12%,transparent);font-size:var(--os-text-xs);animation:ac-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard)}.ac-creation-notice[data-error]{background:color-mix(in srgb,var(--os-danger) 12%,transparent);color:var(--os-danger)}
  .ac-creation-actions{display:flex;gap:8px;margin-block-start:auto}.ac-creation-actions .ac-action{flex:1}
  .ac-creation-more-wrap{position:relative}
  .ac-creation-menu{position:absolute;z-index:40;inset-inline-end:0;inset-block-start:calc(100% + 6px);min-inline-size:220px;display:flex;flex-direction:column;padding:6px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:var(--os-surface-0);box-shadow:var(--os-shadow-xl);animation:ac-fade-in var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.ac-creation-menu[hidden]{display:none}
  .ac-creation-menu button{display:flex;align-items:center;gap:10px;min-block-size:36px;padding:6px 10px;border:0;border-radius:var(--os-radius-sm);background:transparent;color:inherit;font:inherit;font-size:var(--os-text-sm);text-align:start;white-space:nowrap;cursor:pointer;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard),transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
  .ac-creation-menu button:hover,.ac-creation-menu button:focus-visible{background:var(--os-hover-bg);outline:none}.ac-creation-menu button:active{background:var(--os-active-bg);transform:scale(.98)}.ac-creation-menu button[data-danger]{color:var(--os-danger)}
  .ac-creations-empty{display:flex;flex-direction:column;align-items:center;gap:10px;padding:40px 20px;text-align:center;border:1px dashed var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-1)}.ac-creations-empty>i{font-size:calc(var(--os-text-base) * 2.4);color:var(--os-accent)}.ac-creations-empty h2{margin:0;font-size:var(--os-text-lg)}.ac-creations-empty p{margin:0;max-inline-size:460px;color:var(--os-text-secondary);font-size:var(--os-text-sm)}
  .ac-publish{display:flex;flex-direction:column;padding:0;overflow:hidden;animation:ac-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard)}.ac-publish>header{padding:20px 22px 0}.ac-publish>header p{margin-block-end:12px}
  .ac-publish-body{display:flex;flex-direction:column;gap:14px;padding:0 22px 18px;overflow:auto;min-block-size:0}.ac-publish-body>p{margin:0}
  .ac-publish-footer{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;padding:14px 22px;border-block-start:1px solid var(--os-border-color);background:var(--os-surface-1)}
  .ac-publish-form{display:flex;flex-direction:column;gap:14px}
  .ac-publish-summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:0;padding:12px 14px;border-radius:var(--os-radius-sm);background:var(--os-surface-2)}.ac-publish-summary dt{color:var(--os-text-secondary);font-size:var(--os-text-2xs);font-weight:700;text-transform:uppercase;letter-spacing:.05em}.ac-publish-summary dd{margin:2px 0 0;font-size:var(--os-text-sm);overflow-wrap:anywhere}
  .ac-publish-field{display:flex;flex-direction:column;gap:6px;color:var(--os-text-secondary);font-size:var(--os-text-xs);font-weight:600}
  .ac-publish-field textarea,.ac-publish-field select{min-block-size:38px;padding:8px 12px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:var(--os-surface-0);color:var(--os-text-primary);font:inherit;font-size:var(--os-text-sm);font-weight:400;transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard),box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
  .ac-publish-field textarea:hover,.ac-publish-field select:hover{border-color:color-mix(in srgb,var(--os-accent) 40%,var(--os-border-color))}.ac-publish-field textarea:focus-visible,.ac-publish-field select:focus-visible{outline:none;border-color:var(--os-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--os-accent) 25%,transparent)}
  .ac-publish-section{display:flex;flex-direction:column;gap:8px}.ac-publish-section h3{margin:0;color:var(--os-text-secondary);font-size:var(--os-text-xs);font-weight:700;text-transform:uppercase;letter-spacing:.05em}.ac-publish-section p{margin:0;font-size:var(--os-text-sm)}
  .ac-publish-perms{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:6px}.ac-publish-perms li{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:var(--os-radius-pill);background:var(--os-surface-3);font-size:var(--os-text-xs)}.ac-publish-perms span{color:var(--os-text-secondary)}
  .ac-publish-shots{display:flex;gap:8px;overflow-x:auto;padding-block-end:4px}.ac-publish-shots img{block-size:110px;inline-size:auto;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);object-fit:cover;transition:transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.ac-publish-shots img:hover{transform:scale(1.03)}
  .ac-publish-shot{position:relative;margin:0;flex-shrink:0}.ac-publish-shot .ac-action-icon{position:absolute;inset-block-start:6px;inset-inline-end:6px;inline-size:28px;block-size:28px;min-block-size:28px;padding:0;background:color-mix(in srgb,var(--os-surface-0) 85%,transparent);opacity:0;transition:opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.ac-publish-shot:hover .ac-action-icon,.ac-publish-shot .ac-action-icon:focus-visible{opacity:1}
  .ac-publish-shot-actions{display:flex;flex-wrap:wrap;gap:8px}
  .ac-publish-muted{margin:0;color:var(--os-text-secondary);font-size:var(--os-text-xs)}
  .ac-publish-fix{display:flex;flex-direction:column;gap:6px;inline-size:100%;margin-block-start:6px}.ac-publish-fix .ac-publish-field{inline-size:100%}.ac-publish-fix input{inline-size:100%;box-sizing:border-box;font-family:var(--os-font-mono,monospace)}
  .ac-publish-fix-error{color:var(--os-danger)!important;font-size:var(--os-text-xs)}
  .ac-publish-notice{display:flex;align-items:center;gap:8px;margin:0;padding:8px 12px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-success) 14%,transparent);color:var(--os-text-primary);font-size:var(--os-text-sm);animation:ac-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard)}.ac-publish-notice>i{color:var(--os-success)}
  .ac-publish-blocker{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-radius:var(--os-radius-sm);background:color-mix(in srgb,var(--os-warning) 16%,transparent);font-size:var(--os-text-sm)}.ac-publish-blocker>i{color:var(--os-warning);font-size:var(--os-text-lg)}.ac-publish-blocker>div{display:flex;flex-direction:column;align-items:flex-start;gap:4px}.ac-publish-blocker span{color:var(--os-text-secondary);font-size:var(--os-text-xs)}
  .ac-publish-result{display:flex;flex-direction:column;align-items:center;gap:10px;padding:16px 0 4px;text-align:center;outline:none}.ac-publish-result p{margin:0;max-inline-size:480px}.ac-publish-result>i{font-size:calc(var(--os-text-base) * 2.8);animation:ac-pop var(--os-motion-duration-slow) var(--os-motion-easing-standard)}
  .ac-publish-result[data-tone=success]>i{color:var(--os-success)}.ac-publish-result[data-tone=info]>i{color:var(--os-accent)}.ac-publish-result[data-tone=danger]>i{color:var(--os-danger)}.ac-publish-result[data-tone=warning]>i{color:var(--os-warning)}
  .ac-publish-details{font-size:var(--os-text-xs)}.ac-publish-details summary{cursor:pointer;color:var(--os-text-secondary)}.ac-publish-details ul{margin:6px 0 0;padding-inline-start:18px}
  .ac-publish-loading{min-block-size:180px}
  .ac-creation-history{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;font-size:var(--os-text-sm)}.ac-creation-history li{display:flex;justify-content:space-between;gap:12px;padding-block-end:6px;border-block-end:1px solid var(--os-border-color)}.ac-creation-history time{color:var(--os-text-secondary);font-size:var(--os-text-xs)}
  .ac-review-checks{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;font-size:var(--os-text-sm)}.ac-review-checks li{display:flex;flex-direction:column;gap:4px;padding-block-end:8px;border-block-end:1px solid var(--os-border-color)}.ac-review-check-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.ac-review-check-head>span{display:inline-flex;align-items:center;gap:8px}.ac-review-check-head small{color:var(--os-text-secondary);font-size:var(--os-text-xs)}.ac-review-checks p{margin:0;color:var(--os-text-secondary)}
  @keyframes ac-fade-in{from{opacity:0;transform:translateY(4px)}}@keyframes ac-pop{from{opacity:0;transform:scale(.7)}}
  .ac-key-list{display:grid;gap:8px;margin:0;padding:0;list-style:none}
  .ac-key-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px 14px;padding:12px 16px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-md);background:var(--os-surface-1);transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
  .ac-key-row:hover{border-color:var(--os-border-strong,var(--os-border-color))}.ac-key-row>.bi{color:var(--os-text-secondary)}
  .ac-key-copy{flex:1 1 220px;min-inline-size:0}.ac-key-copy strong{display:block;overflow:hidden;text-overflow:ellipsis}.ac-key-copy small{display:block;margin-block-start:2px;color:var(--os-text-secondary);font-size:var(--os-text-xs)}
  .ac-key-row .ac-state-chip{align-self:center}
  @media(max-width:720px){.ac-creations-account-actions{inline-size:100%}.ac-publish-footer .ac-action{flex:1 1 auto}.ac-publish>header,.ac-publish-body,.ac-publish-footer{padding-inline:16px}}
  @media(prefers-reduced-motion:reduce){.ac-creation-card,.ac-creation-menu,.ac-creation-notice,.ac-publish,.ac-publish-result>i,.ac-creations-account .ac-store-signin{animation:none}.ac-creation-card,.ac-creation-menu button,.ac-publish-shots img{transition:none}}
  /* Responsive App Center control and carousel contract. */
  .ac-main{overflow-x:hidden}
  .ac-action,.ac-apply,.ac-container-control,.ac-container-logs,.ac-container-cli,.ac-action-icon,.ac-icon-btn,.btn-ubuntu{box-sizing:border-box;min-inline-size:0;max-inline-size:100%;min-block-size:38px;display:inline-flex;align-items:center;justify-content:center;gap:7px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-sm);padding:8px 13px;background:var(--os-surface-2,var(--bs-tertiary-bg));color:var(--os-text-primary,var(--bs-body-color));font:inherit;font-weight:650;line-height:1.15;white-space:nowrap;cursor:pointer;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard),border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard),color var(--os-motion-duration-fast) var(--os-motion-easing-standard),transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}.ac-action:hover,.ac-apply:hover,.ac-container-control:hover,.ac-container-logs:hover,.ac-container-cli:hover,.ac-action-icon:hover,.ac-icon-btn:hover,.btn-ubuntu:hover{filter:none;background:var(--os-hover-bg);border-color:color-mix(in srgb,var(--os-accent,var(--bs-primary)) 55%,var(--os-border-color,var(--bs-border-color)))}.ac-action:focus-visible,.ac-apply:focus-visible,.ac-container-control:focus-visible,.ac-container-logs:focus-visible,.ac-container-cli:focus-visible,.ac-action-icon:focus-visible,.ac-icon-btn:focus-visible,.btn-ubuntu:focus-visible{outline:2px solid var(--os-accent,var(--bs-primary));outline-offset:2px}.ac-action:active,.ac-apply:active,.ac-container-control:active,.ac-container-logs:active,.ac-container-cli:active,.ac-icon-btn:active,.btn-ubuntu:active{transform:scale(.97)}.ac-action.primary,.ac-action.ac-launch,.ac-action.ac-update,.btn-ubuntu{background:var(--os-accent,var(--bs-primary));border-color:var(--os-accent,var(--bs-primary));color:var(--os-on-color)}.ac-action.danger{background:color-mix(in srgb,var(--bs-danger,#dc3545) 14%,var(--os-surface-2,var(--bs-tertiary-bg)));border-color:color-mix(in srgb,var(--bs-danger,#dc3545) 55%,var(--os-border-color,var(--bs-border-color)));color:var(--bs-danger,#dc3545)}.ac-action-icon{inline-size:38px;padding:0;border-radius:var(--os-radius-sm)}
  .ac-card,.ac-list-row,.ac-list-copy,.ac-app-copy{min-inline-size:0}.ac-card{grid-template-rows:1fr auto}.ac-card-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-self:end;gap:8px;min-inline-size:0;max-inline-size:100%}.ac-card-actions>button{inline-size:100%;min-inline-size:0;white-space:normal;overflow-wrap:anywhere;justify-content:center;box-sizing:border-box;block-size:auto}.ac-card-actions>button:only-child,.ac-card-actions>button:last-child:nth-child(odd){grid-column:1/-1}.ac-list-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;min-inline-size:0;max-inline-size:100%}
  .ac-section-heading,.ac-section-heading>div:first-child{flex-wrap:wrap;min-inline-size:0;max-inline-size:100%;overflow-wrap:anywhere}
  .ac-section-heading{align-items:center;justify-content:space-between}.ac-section-heading>div:first-child{display:flex;align-items:baseline;gap:10px}.ac-carousel-controls{display:flex;align-items:center;gap:8px}.ac-carousel-position{min-inline-size:38px;text-align:center;color:var(--os-text-secondary,var(--bs-secondary-color));font-size:var(--os-text-2xs)}.ac-carousel-controls .ac-icon-btn{inline-size:34px;min-block-size:34px;padding:0}.ac-featured-viewport{overflow:hidden;border-radius:var(--os-radius-md)}.ac-featured-track{display:flex;gap:0;padding:0;overflow:visible;transition:transform var(--os-motion-duration-slow) cubic-bezier(.2,.8,.2,1);will-change:transform}.ac-featured-slide{flex:0 0 100%;min-inline-size:0;padding:2px}.ac-featured-slide .ac-card{min-block-size:190px;grid-template-columns:72px minmax(0,1fr);align-content:center;padding:clamp(20px,3vw,32px);background:linear-gradient(135deg,color-mix(in srgb,var(--os-accent,var(--bs-primary)) 18%,var(--os-surface-1,var(--bs-secondary-bg))),var(--os-surface-1,var(--bs-secondary-bg)) 66%)}.ac-featured-slide .ac-app-icon{inline-size:72px;block-size:72px;font-size:calc(var(--os-text-base) * 2.286)}.ac-featured-slide .ac-app-copy h2{font-size:clamp(18px,2vw,24px)}.ac-featured-slide .ac-app-copy p{font-size:var(--os-text-sm);max-inline-size:68ch;-webkit-line-clamp:3}
  .ac-list-row{grid-template-columns:52px minmax(180px,1fr) minmax(0,auto);max-inline-size:100%;gap:14px}.ac-list-actions{max-inline-size:440px}.ac-list-actions>button{flex:0 1 auto}
  @media(max-width:1100px){.ac-list-row{grid-template-columns:52px minmax(0,1fr)}.ac-list-actions{grid-column:2/-1;justify-content:flex-start;max-inline-size:100%}.ac-list-actions>button{flex:0 0 auto}}
  @media(max-width:820px){.ac-featured-slide .ac-card{grid-template-columns:52px minmax(0,1fr)}.ac-featured-slide .ac-app-icon{inline-size:52px;block-size:52px;font-size:calc(var(--os-text-base) * 1.714)}}
`;
}
