import { MOVED_PANELS, appOfPanel } from "./movedPanels.js";
import { DesktopComponentBase, appliedLaterText, escapeHtml, notAppliedText, textFieldOf } from "@appmage/app-sdk";
import { flashSettingRow, ROW_FLASH_STYLES } from "./panels/helpers/settingRowHighlight.js";
import { applyAvailability, availabilityIds, unavailablePanelHtml, AVAILABILITY_STYLES } from "./panels/helpers/settingAvailability.js";
import { SettingsReadGuard, unreadPageHtml } from "./SettingsReadGuard.js";
import { SettingsChangeSaver } from "./SettingsChangeSaver.js";
import { PersonSteps } from "./PersonSteps.js";
import { SettingsSearchHighlight } from "./SettingsSearchHighlight.js";
import { PersonError, failureText } from "./OperationError.js";


const SETTINGS_NAV_SECTIONS = [
  {
    id: "personalization",
    label: "Personalization",
    panels: ["appearance", "background", "display", "mouse-touchpad", "accessibility", "dock", "desktop-behavior", "workspaces", "notifications"]
  },
  {
    id: "input",
    label: "Input & Language",
    panels: ["audio", "locale", "language", "keyboard"]
  },
  {
    id: "connectivity",
    label: "Connectivity",
    panels: ["wifi", "network", "mesh", "bluetooth", "printers"]
  },
  {
    id: "storage",
    label: "Storage & Cloud",
    panels: ["cloud-drives", "sync", "backup", "storage-analyzer", "disks"]
  },
  {
    id: "security",
    label: "Security",
    panels: ["security", "firewall"]
  },
  {
    id: "accounts",
    label: "Accounts & Access",
    panels: ["my-account", "appmage-account", "online-accounts", "connected-devices", "phone", "users", "greeter"]
  },
  {
    id: "apps",
    label: "Apps",
    panels: ["app-permissions", "startup", "default-apps", "launcher-apps", "file-index"]
  },
  {
    id: "ai",
    label: "AI",
    panels: ["ai-agent", "ai-models", "avatar"]
  },
  {
    id: "system",
    label: "System",
    panels: ["updates", "power", "recent-changes", "subsystems", "hardware", "system-identity", "environment", "about"]
  }
];

/** A page that is drawn again says so when it takes longer than this. */
const SLOW_DRAWING_MS = 1000;
/** Changes of a left opening that come together are shown by one drawing. */
const DRAW_AGAIN_MS = 30;
/** Requests that change nothing, by the first word of their name; any other one may have changed what the page shows. */
const READS = /\.(?:get|list|read|discover|search|find|preview|check|analyze|status|stop|open|play)/u;

export class OsSettingsShell extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    const urlParams = typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search) : new URLSearchParams();
    const rawTab = this.launchParameter("tab") || (typeof localStorage !== "undefined" ? localStorage.getItem("settings.activeTab") : null) || "appearance";
    const categoryParam = urlParams.get("category");
    
    // Backward compatibility redirects for retired panels
    let resolvedTab = rawTab;
    this.activeTabOptions = {};
    if (rawTab === "storage-accounts") {
      resolvedTab = "online-accounts";
      this.activeTabOptions = { category: "cloud_storage" };
    } else if (rawTab === "ai-provider-keys") {
      resolvedTab = "online-accounts";
      this.activeTabOptions = { category: "ai_providers" };
    } else if (rawTab === "storage") {
      resolvedTab = "cloud-drives";
    } else if (MOVED_PANELS[rawTab]) {
      resolvedTab = MOVED_PANELS[rawTab].panel;
      this.activeTabOptions = { section: MOVED_PANELS[rawTab].section };
    } else if (categoryParam) {
      this.activeTabOptions = { category: categoryParam };
    }

    const sectionMatch = SETTINGS_NAV_SECTIONS.find(s => s.id === resolvedTab);
    this.activeTab = (sectionMatch && sectionMatch.panels?.length > 0) ? sectionMatch.panels[0] : resolvedTab;
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("settings.activeTab");
    }
    this.settings = {};
    this.searchQuery = "";
    this.panelsMetadata = [];
    this.activePanelInstance = null;
    this._settingsLoadId = 0;
    this.panelLoadState = { panelId: null, loadId: 0, phase: "not-ready" };
    this._settingsRealtimeBound = false;
    this._globalKeydownHandler = null;
    this.elevationToken = null;
    this._settingsRevisions = new Map();
  }

  /** Saves each change as it is made (no Apply). */
  get changeSaver() { return this._changeSaver || (this._changeSaver = new SettingsChangeSaver(this)); }

  /** The search box's highlighted result (top match while typing; Up/Down/Enter/Escape). */
  get searchHighlight() { return this._searchHighlight || (this._searchHighlight = new SettingsSearchHighlight(this)); }

  /** What the person finishes on a page after the Assistant opened it (PersonSteps). */
  get personSteps() { return this._personSteps || (this._personSteps = new PersonSteps(this)); }

  /** Refuses a save of settings this page could not read. */
  get readGuard() { return this._readGuard || (this._readGuard = new SettingsReadGuard({ t: this.t.bind(this) })); }

  notifyStateChange() { this.config?.onStateChange?.(); }

  // Per settings-app.md, "Saving settings and concurrent writers", point 6: every page reads
  // and saves settings through this shell, so the shell records the revision and a copy of each
  // group it reads and sends them with each save of that group. Another writer's change to other
  // keys is kept; a change to the same key fails with SETTINGS_CONFLICT and the page reloads.
  // The recorded copy is always what the page shows: it is renewed when the page is drawn or saves, never
  // by an event alone. A newer copy under old controls would make another writer's value look like ours.
  async rpc(method, params = {}, options = {}) {
    // A person's change saved by a page itself gets the same "Saved"/failure line.
    const group = typeof params?.name === "string" ? params.name.replace(/[^a-zA-Z0-9_-]/g, "") : "";
    const note = { text: "" }; // what this change still waits for
    const call = this.readGuard.run(method, group, () => this.inForce(this.settingsRpc(method, params, options), note));
    call.then(() => this.personSteps.called(method, true), () => this.personSteps.called(method, false));
    return this.changeSaver.watch(method, call, this.left ? null : this.activePanelInstance, note);
  }

  /**
   * settings-app.md, "Stored is not yet in force": whichever call changed a setting, one that is not in force is an error
   * with the person's words for it, and one that takes effect later says so in place of "Saved".
   */
  async inForce(call, note) {
    let result;
    try { result = await call; } catch (error) {
      if ((error?.code || error?.error?.code) !== "SETTINGS_NOT_APPLIED") throw error;
      throw this.notInForce(error.details || error.error?.details, error);
    }
    note.text = appliedLaterText(result?.applied, (key, params) => this.t(key, params)) || "";
    return result;
  }

  notInForce(details, cause) {
    return Object.assign(new PersonError(notAppliedText(details, (key, params) => this.t(key, params)), { code: "SETTINGS_NOT_APPLIED", cause }), { details });
  }

  /** A setting that turned out not to be in force after its save had answered: said here, and the page shows what is stored. */
  async settingNotApplied(details = {}) {
    const { message } = this.notInForce(details);
    this.changeSaver.setState("failed", { panelId: this.activeTab || null, ok: false, error: message, at: this.changeSaver.now() });
    this.showStatus(message, "error");
    await this.changeSaver.revert(this.activePanelInstance);
  }

  async settingsRpc(method, params = {}, options = {}) {
    const group = typeof params?.name === "string" ? params.name.replace(/[^a-zA-Z0-9_-]/g, "") : "";
    const revisions = this._settingsRevisions; // of the page that asks: an answer after it was left is not recorded
    if (method === "OSConfigurationRpc.getSettings" && group && params.withRevision === undefined) {
      const read = await super.rpc(method, { ...params, withRevision: true }, options);
      if (OsSettingsShell.isRevisioned(read)) {
        // A page may read its group again inside save(), to put its controls on top: it still shows the earlier values.
        if (revisions === this._settingsRevisions && !(revisions?.has(group) && this.changeSaver.inPanelSave && !this._page?.drawings)) this.recordSettingsRevision(group, read.settings, read.revision);
        return read.settings;
      }
      return read; // a server without revisions answers with the settings themselves
    }
    const known = group ? this._settingsRevisions?.get(group) : null;
    if (method === "OSConfigurationRpc.saveSettings" && known?.revision && params.expectedRevision === undefined) {
      const sent = structuredClone(params.settings || {}); // the page goes on changing its own copy
      try {
        const result = await super.rpc(method, { ...params, expectedRevision: known.revision, base: known.base }, options);
        // Pages keep the result they always had, and hear what is not in force yet.
        const answer = ["pending", "later"].includes(result?.applied) ? { ok: true, applied: result.applied } : true;
        if (revisions !== this._settingsRevisions) return answer;
        // Merged: another writer's change is stored too, but not on the page yet. The next save is compared with what this one sent.
        if (result?.ok && result.merged) this.recordSettingsRevision(group, sent, known.revision);
        else if (result?.ok && typeof result.revision === "string") this.recordSettingsRevision(group, result.settings, result.revision);
        return answer;
      } catch (error) {
        if ((error?.code || error?.error?.code) !== "SETTINGS_CONFLICT") throw error;
        // A page that was left can't be asked again, and the open one has nothing to do with it.
        if (this.left || revisions !== this._settingsRevisions) throw error;
        throw await this.settingsConflict(group, error);
      }
    }
    return super.rpc(method, params, options);
  }

  static isRevisioned(read) {
    return Boolean(read && typeof read === "object" && !Array.isArray(read) && Object.keys(read).length === 2
      && (typeof read.revision === "string" || read.revision === null) && read.settings && typeof read.settings === "object");
  }

  recordSettingsRevision(group, settings, revision) {
    if (!group || typeof revision !== "string") return;
    this._settingsRevisions.set(group, { revision, base: structuredClone(settings || {}) });
  }

  /** The settings group the open page is about. */
  get openGroup() { return this.activeTab === "dock" ? "panel" : this.activeTab === "language" ? "locale" : this.activeTab; }

  /** The other writer won: show the current values and say which ones changed. */
  async settingsConflict(group, error) {
    const keys = error?.details?.keys || error?.keys || [];
    this._settingsRevisions.delete(group);
    this.changeSaver.cancel(); // the page is drawn again: a queued save would read it and say "Saved"
    const message = keys.length
      ? this.t("Changed elsewhere since this page opened: {keys}. The page now shows the current values; apply again if you still want your change.", { keys: keys.join(", ") })
      : this.t("These settings changed elsewhere since this page opened. The page now shows the current values; apply again if you still want your change.");
    try {
      const fresh = await this.rpc("OSConfigurationRpc.getSettings", { name: group });
      const root = this.element || this.container;
      if (group === this.openGroup) this.settings = fresh || {};
      if (root) await this.refreshActivePanel(root);
    } catch (reloadError) {
      this.log.warn("Settings reload after a conflict failed", { group, error: reloadError?.message });
    }
    this.showStatus(message, "error");
    return Object.assign(new PersonError(message, { code: "SETTINGS_CONFLICT" }), { keys });
  }

  filterPanels(query, root = this.element || this.container) {
    const changed = query !== this.searchQuery;
    this.searchQuery = query;
    const q = query.toLowerCase().trim();
    root?.querySelectorAll(".settings-sidebar .sidebar-btn").forEach(button => {
      button.style.display = (!q || this.sidebarButtonMatches(button, q)) ? "flex" : "none";
    });
    root?.querySelectorAll(".settings-nav-section").forEach(section => {
      section.style.display = section.querySelector(".sidebar-btn:not([style*='display: none'])") ? "" : "none";
    });
    // The top result is highlighted while typing; a new query starts at the top again.
    const highlight = this.searchHighlight;
    if (changed || highlight.index < 0) highlight.reset();
    else { highlight.index = Math.min(highlight.index, highlight.results().length - 1); highlight.paint(); }
    this.notifyStateChange();
    return { query };
  }

  verifySearchFilter(query) {
    // The search box itself is the window title bar's; the app checks what it shows.
    const root = this.element || this.container, q = query.toLowerCase().trim();
    const buttons = [...(root?.querySelectorAll(".settings-sidebar .sidebar-btn") || [])];
    return Boolean(buttons.length && this.searchQuery === query
      && buttons.every(button => (button.style.display !== "none") === (!q || this.sidebarButtonMatches(button, q))));
  }

  /** A sidebar entry matches by its shown name or a panel's search aliases (e.g. "pro account"). */
  sidebarButtonMatches(button, q) {
    return button.textContent.toLowerCase().includes(q) || String(button.dataset.keywords || "").toLowerCase().includes(q);
  }

  /** The title bar's breadcrumb, `Section › Panel` (labels are translation keys). */
  breadcrumb() {
    const panel = this.panelsMetadata.find(p => p.id === this.activeTab);
    if (!panel) return ["Settings"];
    const section = SETTINGS_NAV_SECTIONS.find(s => s.panels?.includes(panel.id));
    return section ? [section.label, panel.label || panel.id] : [panel.label || panel.id];
  }

  /** Go back to the page shown before this one (the title bar's back button). `open` shows a page; the app's own waits until it is there. */
  async goBack(open = (id) => this.openPanel(id)) {
    const history = [...(this.panelHistory || [])];
    while (history.length) {
      const previous = history.pop();
      if (!this.isPanelVisible(this.panelsMetadata.find(p => p.id === previous))) continue;
      this.panelHistory = history;
      this._navigatingBack = true;
      let shown;
      try { shown = open(previous); } finally { this._navigatingBack = false; }
      await shown;
      return previous;
    }
    this.panelHistory = [];
    return null;
  }

  openPanel(tab, options = {}) {
    const app = appOfPanel(tab);
    if (app) {
      this.rpc("DesktopAppRegistryRpc.launchApp", { ...app }).catch((error) => this.log.warn("The app of a page that moved was not opened", { tab, error: error?.message }));
      return;
    }
    let resolvedTab = tab;
    let tabOptions = { ...options };
    if (tab === "storage-accounts") {
      resolvedTab = "online-accounts";
      tabOptions.category = "cloud_storage";
    } else if (tab === "ai-provider-keys") {
      resolvedTab = "online-accounts";
      tabOptions.category = "ai_providers";
    } else if (tab === "storage") {
      resolvedTab = "cloud-drives";
    } else if (tab === "omnisearch") {
      resolvedTab = "launcher-apps";
      tabOptions.section = "search-providers";
    } else if (MOVED_PANELS[tab]) {
      resolvedTab = MOVED_PANELS[tab].panel;
      tabOptions.section = MOVED_PANELS[tab].section;
    }
    this.activeTabOptions = tabOptions;
    this.app?.setAgentView?.(resolvedTab);
    window.__appmageUiController?.setCurrentView?.(resolvedTab);
    const root = this.element || this.container || (typeof document !== "undefined" ? document.querySelector(".os-settings-shell") : null);
    const button = root?.querySelector?.(`[data-tab="${this.escapeSelector(resolvedTab)}"]`);
    if (button) {
      this._openingWith = tabOptions;
      try { button.click(); } finally { this._openingWith = null; }
    }
  }

  async ensureElevated() {
    if (this.elevationToken) return this.elevationToken;

    const app = { id: "org.appmage.Settings", name: "Settings" };
    const elevatedToken = await this.requestElevationForApp(app, [
      "settings.system",
      "storage.manage",
      "security.manage",
      "disk.manage",
      "firewall.manage",
      "interaction.respond",
      // Joining this computer to an AppMage Account and its other machine-level account changes.
      "account.machine",
      // The mesh on this computer: on/off and leave (MeshRpc).
      "mesh.manage"
    ]);
    if (elevatedToken) {
      this.elevationToken = elevatedToken;
      if (!this._togglingAdmin) void this.lockChanged();
      return elevatedToken;
    }
    throw new PersonError(this.t("Settings is locked. Unlock Settings, then try again."), { code: "NOT_UNLOCKED" });
  }


  async render() {
    this.applyStyles();
    const root = this.el("section", "os-settings-shell");
    this.element = root;

    // Apply the active theme classes on render
    const savedTheme = typeof localStorage !== "undefined" ? (localStorage.getItem("theme") || "dark") : "dark";
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.setAttribute("data-bs-theme", savedTheme);
    }

    await this.readPanelList();
    window.__appmageUiController?.setCurrentView?.(this.activeTab);
    const sidebarItemsHtml = this.renderSidebarSections();

    root.innerHTML = `
      <aside class="settings-sidebar os-sidebar">
        <p class="settings-search-empty" role="status" aria-live="polite" hidden></p>
        <div class="sidebar-nav" style="flex: 1; overflow-x: hidden; overflow-y: auto; display: flex; flex-direction: column; gap: var(--os-space-1); min-inline-size: 0;">
          ${sidebarItemsHtml}
        </div>
      </aside>
      <main class="settings-main">
        <section class="settings-content" role="region" tabindex="0"></section>
        <div class="settings-status" role="status" aria-live="polite"></div>
      </main>
    `;

    this.updateElevationHeader(root);
    this.bindSidebarNavigation(root);

    // No Apply. A committed change on the page saves it (SettingsChangeSaver).
    this.changeSaver.bind(root.querySelector(".settings-content"));

    // Type anywhere in Settings to search: the search box is in the window title bar.
    if (this._globalKeydownHandler && typeof window !== "undefined") window.removeEventListener("keydown", this._globalKeydownHandler);
    this._globalKeydownHandler = (e) => {
      const active = document.activeElement;
      const isInput = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable);
      if (isInput || textFieldOf(e) || e.defaultPrevented) return;
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && this.config?.onTypeToSearch?.(e.key)) e.preventDefault();
    };

    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this._globalKeydownHandler);
    }

    this.on?.("destroy", () => {
      if (typeof window !== "undefined") {
        if (this._globalKeydownHandler) {
          window.removeEventListener("keydown", this._globalKeydownHandler);
        }
      }
      this.unbindSettingsRealtimeEvents();
    });

    this.bindSettingsRealtimeEvents(root);
    await this.loadTabSettings(root);
    return root;
  }

  /** The pages there are. An empty list is a failed read: loadTabSettings then says so and offers to try again. */
  async readPanelList() {
    try {
      const panels = await this.rpc("OSConfigurationRpc.getSettingsPanels");
      this.panelsMetadata = Array.isArray(panels) ? panels : [];
    } catch (error) {
      this.log.warn("Settings pages not listed", { code: error?.code, error: error?.message });
      this.panelsMetadata = [];
    }
    // The page asked for stays the one to open when the list comes later.
    if (this.panelsMetadata.length && !this.isPanelVisible(this.panelsMetadata.find(p => p.id === this.activeTab))) this.activeTab = this.panelsMetadata[0].id;
  }

  drawSidebar(root) {
    const nav = root.querySelector(".sidebar-nav");
    if (!nav) return;
    nav.innerHTML = this.renderSidebarSections();
    this.bindSidebarNavigation(root);
    this.filterPanels(this.searchQuery || "", root);
  }

  renderSidebarSections() {
    const visiblePanels = this.panelsMetadata.filter(panel => this.isPanelVisible(panel));
    const panelsById = new Map(visiblePanels.map(panel => [panel.id, panel]));
    const rendered = new Set();
    const sections = [];

    for (const section of SETTINGS_NAV_SECTIONS) {
      const panels = section.panels
        .map(id => panelsById.get(id))
        .filter(Boolean)
        .sort((a, b) => a.position - b.position || a.label.localeCompare(b.label));
      panels.forEach(panel => rendered.add(panel.id));
      if (panels.length) sections.push({ ...section, panels });
    }

    const uncategorized = visiblePanels
      .filter(panel => !rendered.has(panel.id))
      .sort((a, b) => a.position - b.position || a.label.localeCompare(b.label));
    if (uncategorized.length) {
      sections.push({ id: "other", label: "Other", panels: uncategorized });
    }
    // System is always the last group and About always its last item, whatever panels are
    // added later or whatever positions they declare (review 2026-12-06).
    const systemIndex = sections.findIndex(section => section.id === "system");
    if (systemIndex >= 0) {
      const [system] = sections.splice(systemIndex, 1);
      const about = system.panels.filter(panel => panel.id === "about");
      system.panels = [...system.panels.filter(panel => panel.id !== "about"), ...about];
      sections.push(system);
    }

    return sections.map(section => `
      <section class="settings-nav-section os-sidebar-section" data-section="${this.escapeHtml(section.id)}">
        <h2 class="os-sidebar-heading" data-i18n="${escapeHtml(section.label)}">${this.escapeHtml(this.t(section.label))}</h2>
        ${section.panels.map(panel => this.renderSidebarButton(panel)).join("")}
      </section>
    `).join("");
  }

  renderSidebarButton(panel) {
    // A panel that does not apply here stays in the list, greyed, and says why when opened.
    const off = panel.availability?.available === false;
    return `<button data-tab="${this.escapeHtml(panel.id)}" class="sidebar-btn os-sidebar-item ${this.activeTab === panel.id ? "active" : ""}${off ? " is-unavailable" : ""}"${off ? ` data-unavailable="${this.escapeHtml(panel.availability.reason || "")}"` : ""}${Array.isArray(panel.keywords) && panel.keywords.length ? ` data-keywords="${this.escapeHtml(panel.keywords.join(" | "))}"` : ""} title="${this.escapeHtml(off ? this.t(panel.availability.words || panel.label) : this.t(panel.label))}"><i class="${this.escapeHtml(panel.icon)}"></i><span data-i18n="${escapeHtml(panel.label)}">${this.escapeHtml(this.t(panel.label))}</span></button>`;
  }

  bindSettingsRealtimeEvents(root) {
    if (this._settingsRealtimeBound) return;
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (!socket) return;
    this._settingsRealtimeBound = true;
    this._settingsSocket = socket;

    this._settingsChangedHandler = (data = {}) => {
      if (data.name === "locale") {
        this.onLanguageChanged();
        return;
      }
      if (data.name !== this.openGroup) return;
      // The new values, their revision and the drawing come together, after every change made here is stored. What the event
      // says is old by then, so it is read again (also for a watcher event, which has no revision).
      const page = this.activeTab, opened = this._settingsLoadId, current = !this.changeSaver.unsaved && typeof data.revision === "string" ? data : null;
      this.changeSaver.redrawWhenSaved(() => this.showStored(root, page, current, opened));
    };

    this._taskProgressHandler = (task = {}) => {
      this.activePanelInstance?.onTaskProgress?.(task);
    };

    this._taskListUpdatedHandler = async (tasks = []) => {
      this.activeTasks = Array.isArray(tasks) ? tasks : [];
      this.activePanelInstance?.onTasksUpdated?.(this.activeTasks);
      if (this.activeTab === "subsystems") await this.loadTabSettings(root);
    };

    this._subsystemStateChangedHandler = () => {
      if (this.activeTab === "subsystems" && this.panelLoadState.phase === "ready") return this.loadTabSettings(root);
    };

    // The private-network section (Settings › Mesh) shows the computer's link as it changes, the AppMage Account page the server address.
    this._proStatusChangedHandler = async (status = {}) => {
      if (this.activeTab === "appmage-account") await this.activePanelInstance?.addressCard?.refresh?.({ status });
      if (this.activeTab !== "mesh") return;
      await this.activePanelInstance?.networkCard?.refresh?.({ status });
    };

    this._openTabHandler = ({ appId, windowInstanceId, tab } = {}) => {
      const myWindowId = typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search).get("windowInstanceId") : null;
      if (appId === "org.appmage.Settings" && (windowInstanceId === myWindowId || !windowInstanceId) && tab) {
        this.openPanel(tab);
      }
    };

    this._settingNotAppliedHandler = (details) => this.settingNotApplied(details);

    socket.on("SETTINGS_CHANGED", this._settingsChangedHandler);
    socket.on("settings-not-applied", this._settingNotAppliedHandler);
    socket.on("task-progress", this._taskProgressHandler);
    socket.on("task-list-updated", this._taskListUpdatedHandler);
    socket.on("subsystem-state-changed", this._subsystemStateChangedHandler);
    socket.on("pro-status-changed", this._proStatusChangedHandler);
    socket.on("app:open-tab", this._openTabHandler);

    // Outline the row of a setting the Assistant changed, or one it is showing how
    // to change, when this window shows it (after the panel re-renders with the new value).
    this._assistantRowHandler = (payload = {}) => {
      const settings = payload.setting ? [payload.setting] : (payload.changes || []).map((c) => {
        const [group, ...key] = String(c.setting || "").split(".");
        return { group, key: key.join("."), label: c.label };
      });
      if (!settings.length) return;
      setTimeout(() => this.flashAssistantRows(root, settings, payload.setting ? 6000 : 2200).catch(() => {}), 350);
    };
    socket.on("assistant:settings-change", this._assistantRowHandler);
    socket.on("assistant:show-how", this._assistantRowHandler);

    // What applies on this computer changed (AvailabilityService).
    this._availabilityChangedHandler = () => { this.onAvailabilityChanged(root).catch((error) => this.log.warn("Availability refresh failed", { error: error?.message })); };
    socket.on("availability-changed", this._availabilityChangedHandler);
  }

  /**
   * Grey what on this page does not apply here (data-requires, data-setting rows), with
   * the availability resolver's words. Cards that redraw themselves later are followed by one
   * observer on the page; answers are cached until "availability-changed".
   */
  async refreshAvailability(container = (this.element || this.container)?.querySelector?.(".settings-content")) {
    if (!container) return;
    this._availabilityAnswers ||= {};
    const group = this.openGroup;
    const missing = availabilityIds(container, { group }).filter((id) => !(id in this._availabilityAnswers));
    if (missing.length) {
      try {
        const { answers } = await this.rpc("AvailabilityRpc.checkMany", { ids: missing }) || {};
        Object.assign(this._availabilityAnswers, answers || {});
      } catch (error) {
        this.log.warn("Availability check failed", { error: error?.message });
        return;
      }
      if (group !== this.openGroup) return; // another page is there now and asks for itself
    }
    applyAvailability(container, this._availabilityAnswers, { t: this.t.bind(this), escape: (v) => this.escapeHtml(v), onAction: (action) => this.runAvailabilityAction(action), group });
    if (!this._availabilityObserver && typeof MutationObserver !== "undefined") {
      let queued = false;
      this._availabilityObserver = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; this.refreshAvailability(container).catch(() => {}); });
      });
      this._availabilityObserver.observe(container, { childList: true, subtree: true });
    }
  }

  /** The next step an unavailable entry offers: another Settings page here, or the action's RPC. */
  async runAvailabilityAction(action) {
    if (!action) return;
    if (action.kind === "settings" && action.panel) { this.openPanel(action.panel); return; }
    if (!action.rpc) return;
    try { await this.rpc(action.rpc, action.params || {}); }
    catch (error) { this.showStatus(this.t("That didn't work. Try again in a moment."), "error"); this.log.warn("Availability action failed", { rpc: action.rpc, error: error?.message }); }
  }

  /** What applies here changed (the network, a profile switch): ask again and redraw. */
  async onAvailabilityChanged(root) {
    this._availabilityAnswers = {};
    try {
      const panels = await this.rpc("OSConfigurationRpc.getSettingsPanels");
      if (Array.isArray(panels)) this.panelsMetadata = panels;
    } catch (error) { this.log.warn("Settings panels refresh failed", { error: error?.message }); }
    this.drawSidebar(root);
    const state = this.panelLoadState?.phase;
    const panelOff = this.panelsMetadata.find((p) => p.id === this.activeTab)?.availability?.available === false;
    if (state === "unavailable" || panelOff) await this.loadTabSettings(root);
    else await this.refreshAvailability(root.querySelector(".settings-content"));
  }

  async flashAssistantRows(root, settings, ms) {
    const behavior = await this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-behavior" }).catch(() => null);
    if (behavior?.showAssistantActions === false) return;
    if (typeof document !== "undefined" && !document.getElementById("os-assistant-row-flash-styles")) {
      const style = document.createElement("style");
      style.id = "os-assistant-row-flash-styles";
      style.textContent = ROW_FLASH_STYLES;
      document.head.appendChild(style);
    }
    const content = root?.querySelector?.(".settings-content") || root;
    for (const setting of settings) flashSettingRow(content, setting, { ms });
  }

  bindSidebarNavigation(root) {
    root.querySelectorAll("[data-tab]").forEach((button) => {
      button.addEventListener("click", async () => {
        const openedWith = this._openingWith;
        // Remember the page being left for the title bar's back button (not when going back).
        if (this.activeTab && this.activeTab !== button.dataset.tab && !this._navigatingBack) {
          this.panelHistory = [...(this.panelHistory || []), this.activeTab].slice(-20);
        }
        if (this.activeTab === "audio" && this.activePanelInstance && typeof this.activePanelInstance.stopMicMonitoring === "function") {
          try {
            await this.activePanelInstance.stopMicMonitoring(this);
          } catch (err) {}
        }

        // A section that a link opened belongs to that link: a page chosen in the sidebar opens as usual.
        if (!openedWith && this.activeTab !== button.dataset.tab) this.activeTabOptions = {};
        this.activeTab = button.dataset.tab;
        window.__appmageUiController?.setCurrentView?.(this.activeTab);
        root.querySelectorAll("[data-tab]").forEach(item => item.classList.toggle("active", item === button));
        
        // Reset scroll position without layout shift
        const contentContainer = root.querySelector(".settings-content");
        if (contentContainer) {
          contentContainer.scrollTop = 0;
        }

        this.updateElevationHeader(root);
        await this.loadTabSettings(root);
      });
    });
  }

  unbindSettingsRealtimeEvents() {
    const socket = this._settingsSocket;
    if (!socket) return;
    if (this._settingsChangedHandler) socket.off("SETTINGS_CHANGED", this._settingsChangedHandler);
    if (this._settingNotAppliedHandler) socket.off("settings-not-applied", this._settingNotAppliedHandler);
    if (this._taskProgressHandler) socket.off("task-progress", this._taskProgressHandler);
    if (this._taskListUpdatedHandler) socket.off("task-list-updated", this._taskListUpdatedHandler);
    if (this._subsystemStateChangedHandler) socket.off("subsystem-state-changed", this._subsystemStateChangedHandler);
    if (this._proStatusChangedHandler) socket.off("pro-status-changed", this._proStatusChangedHandler);
    if (this._openTabHandler) socket.off("app:open-tab", this._openTabHandler);
    if (this._assistantRowHandler) {
      socket.off("assistant:settings-change", this._assistantRowHandler);
      socket.off("assistant:show-how", this._assistantRowHandler);
    }
    if (this._availabilityChangedHandler) socket.off("availability-changed", this._availabilityChangedHandler);
    this._availabilityObserver?.disconnect();
    this._availabilityObserver = null;
    this._settingsRealtimeBound = false;
    this._settingsSocket = null;
  }

  /** The administrator lock is in the window title bar; it re-reads this state. */
  updateElevationHeader() {
    this.notifyStateChange();
  }

  async toggleAdmin(root = this.element || this.container) {
    const currentToken = this.elevationToken;
    this._togglingAdmin = true;
    try {
      if (!currentToken) await this.ensureElevated();
      else {
        await this.rpc("OSElevationRpc.revokeElevationToken", { elevationToken: currentToken }, { elevationToken: null });
        this.elevationToken = null;
        this.settings.isElevated = false;
      }
    } finally {
      this._togglingAdmin = false;
    }
    await this.lockChanged(root);
  }

  /**
   * Settings was unlocked or locked: the title bar says so and the page opens anew. Not when an action of a page asked for the
   * unlock (`_unlocking`): it goes on in its own opening and shows its result there. A page that shows only its lock always opens.
   */
  async lockChanged(root = this.element || this.container) {
    this.updateElevationHeader(root);
    if (this.elevationToken && this._unlocking && this.panelLoadState?.phase !== "locked") return;
    if (root) await this.loadTabSettings(root);
  }

  isPanelVisible(panelMeta) {
    return Boolean(panelMeta);
  }

  /** `insideSave`: a save reloads its own page; it can't wait for itself. */
  async loadTabSettings(root, { insideSave = false } = {}) {
    if (!root.querySelector(".settings-content")) return;

    // A change made just before leaving the page is saved before the next page loads.
    if (insideSave) this.changeSaver.cancel();
    else if (!(await this.changeSaver.settled())) { this.stayOnPage(root); return; }
    // The page goes now, so nothing can save or draw it while the next one loads.
    this.retirePanel();
    const { page, content: container } = this.openPage(root);
    if (!insideSave) this.changeSaver.newPage();
    this._changedWhileLoading = false;
    this._pageHistory = [...(this.panelHistory || [])];
    const loadId = ++this._settingsLoadId;
    this.panelLoadState = { panelId: this.activeTab, loadId, phase: "loading" };
    this.notifyStateChange();
    this.setPanelLoading(root, true);

    const panelMeta = this.panelsMetadata.find(p => p.id === this.activeTab);

    if (panelMeta) {
      const isElevated = Boolean(this.elevationToken);

      // The availability resolver's answer for the whole panel (its static requires).
      if (panelMeta.availability?.available === false) {
        this.retirePanel();
        this.setPanelLoading(root, false);
        container.innerHTML = unavailablePanelHtml(panelMeta, panelMeta.availability, { t: this.t.bind(this), escape: (v) => this.escapeHtml(v) });
        container.querySelector("[data-availability-action]")?.addEventListener("click", () => this.runAvailabilityAction(panelMeta.availability.action));
        this.panelLoadState = { panelId: this.activeTab, loadId, phase: "unavailable", reason: panelMeta.availability.reason };
        this.notifyStateChange();
        return;
      }
      
      if (panelMeta.adminOnly && !isElevated) {
        this.retirePanel();
        this.setPanelLoading(root, false);
        
        container.innerHTML = `
          <div class="settings-group glass" style="display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 60px 40px; text-align: center; gap: 20px; border-radius: var(--os-radius-md); width: 100%;">
            <div style="width: 80px; height: 80px; border-radius: 50%; background: color-mix(in srgb, var(--bs-warning) 15%, transparent); border: 2px solid var(--bs-warning); display: grid; place-items: center; color: var(--bs-warning); font-size: calc(var(--os-text-base) * 2.286);">
              <i class="bi bi-lock-fill"></i>
            </div>
            <h3 style="margin: 0; color: var(--os-text-primary, var(--bs-heading-color)); font-size: var(--os-text-lg); font-weight: 700;">${this.escapeHtml(this.t(panelMeta.label))} ${this.t("Locked")}</h3>
            <p data-i18n="Unlock this category to configure system settings." style="margin: 0; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-sm); max-width: 340px; line-height: 1.5;">${this.t("Unlock this category to configure system settings.")}</p>
            <button class="settings-btn settings-btn-primary" id="btn-tab-unlock" data-i18n="Unlock Category" style="padding: 10px 24px; font-size: var(--os-text-base); display: flex; align-items: center; gap: 8px; border-radius: var(--os-radius-sm); font-weight: 600;"><i class="bi bi-unlock-fill"></i> ${this.t("Unlock Category")}</button>
          </div>
        `;
        
        const btnUnlock = container.querySelector("#btn-tab-unlock");
        if (btnUnlock) {
          btnUnlock.addEventListener("click", async () => {
            try {
              await this.ensureElevated();
            } catch (err) {
              this.log.error("Tab unlock failed:", err);
            }
          });
        }

        this.panelLoadState = { panelId: this.activeTab, loadId, phase: "locked" };
        this.notifyStateChange();

        return;
      }

      try {
        const name = this.openGroup;
        // The panel's module and its settings do not depend on each other:
        // fetch both at once (in a new window both are cold).
        const modulePromise = import(`./panels/${panelMeta.fileName}`);
        modulePromise.catch(() => {});
        this.settings = await this.rpc("OSConfigurationRpc.getSettings", { name }) || {};
        if (loadId !== this._settingsLoadId) return;

        const module = await modulePromise;
        if (loadId !== this._settingsLoadId) return;
        const PanelClass = module.default;
        this.retirePanel();
        const panel = this.activePanelInstance = new PanelClass();
        panel.shell = page.shell;
        panel.t = this.t.bind(this);
        const { render, bindEvents } = panel;
        this.guardRedraw(panel, root, container, panelMeta); // its buttons may work before the first drawing is finished

        await this.drawingOf(page, async (shell) => {
          await render.call(panel, shell, container, this.activeTabOptions || {});
          if (page.left) return;
          if (this.readGuard.failed) throw this.readGuard.error();
          if (typeof bindEvents === "function") await bindEvents.call(panel, shell, container);
        });
        if (loadId !== this._settingsLoadId) return;
        const tx = this.appClient?.tx || (typeof window !== "undefined" ? window.translationManager : null);
        if (tx?.applyTranslations) {
          tx.applyTranslations(container);
        }
        await this.refreshAvailability(container);
        if (loadId !== this._settingsLoadId) return;
        this.setPanelLoading(root, false);
        this.panelLoadState = { panelId: this.activeTab, loadId, phase: "ready" };
        this.notifyStateChange();
        if (this._changedWhileLoading) {
          const page = this.activeTab;
          this._changedWhileLoading = false;
          void this.changeSaver.redrawWhenSaved(() => this.showStored(root, page));
        }
        return;
      } catch (err) {
        if (loadId !== this._settingsLoadId) return;
        this.log.warn(`Failed to load modular panel for '${this.activeTab}':`, err);
        this.setPanelLoading(root, false);
        this.showUnreadPage(root, container, panelMeta, loadId);
      }
    } else this.showUnreadPage(root, container, { label: "Settings" }, loadId);

    const tx = this.appClient?.tx || (typeof window !== "undefined" ? window.translationManager : null);
    if (tx?.applyTranslations) {
      tx.applyTranslations(container);
    }
    this.setPanelLoading(root, false);
  }

  /** A save takes too long: the page being left stays, because the save still reads it. */
  stayOnPage(root) {
    const page = this.panelLoadState?.panelId || this.activeTab;
    this.log.warn("Settings page not left, a save is still under way", { page, wanted: this.activeTab });
    this.activeTab = page;
    this.panelHistory = [...(this._pageHistory || [])];
    window.__appmageUiController?.setCurrentView?.(page);
    root.querySelectorAll("[data-tab]").forEach((item) => item.classList.toggle("active", item.dataset.tab === page));
    this.notifyStateChange();
    this.showStatus(this.t("Your last change is still being saved. Try again in a moment."), "error");
  }

  /**
   * Shows the stored values on PAGE if it is still open: values, revision and drawing in one step. CURRENT is an event that is
   * still true; without it the group is read. The page takes no input meanwhile: what is about to be replaced can't be changed.
   */
  async showStored(root, page, current = null, opened = this._settingsLoadId) {
    if (this.activeTab !== page || opened !== this._settingsLoadId) return;
    if (this.panelLoadState?.phase === "loading") { this._changedWhileLoading = true; return; }
    if (!this.activePanelInstance) return;
    await this.whileDrawing(root, async () => {
      const name = this.openGroup;
      if (current) {
        this.recordSettingsRevision(name, current.settings, current.revision);
        this.settings = current.settings || {};
      } else {
        try {
          const stored = await this.rpc("OSConfigurationRpc.getSettings", { name }) || {};
          if (this.activeTab !== page || opened !== this._settingsLoadId) return;
          this.settings = stored;
        } catch (error) {
          this.log.warn("Changed settings not read", { page, error: error?.message });
        }
      }
      if (this.activeTab === page && opened === this._settingsLoadId) await this.refreshActivePanel(root);
    });
  }

  /**
   * Runs WORK, which draws the open page. Until it is done the page takes no input, and a drawing that takes longer than a
   * second says so.
   */
  async whileDrawing(root, work) {
    const container = root?.querySelector?.(".settings-content");
    const focused = typeof document !== "undefined" && container?.contains?.(document.activeElement) ? document.activeElement : null;
    const page = this._page ||= { drawings: 0 };
    page.drawings += 1;
    if (container) container.inert = true;
    const slow = setTimeout(() => { if (page === this._page) this.showStatus(this.t("Loading settings...")); }, SLOW_DRAWING_MS);
    try {
      return await work();
    } finally {
      clearTimeout(slow);
      page.drawings -= 1;
      if (!page.drawings && page === this._page) {
        if (container) container.inert = false;
        if (focused?.isConnected) focused.focus?.({ preventScroll: true });
      }
    }
  }

  /** The page's settings were not read, or it did not open: say so and offer to try again. No control of the page is left. */
  showUnreadPage(root, container, panelMeta, loadId = this._settingsLoadId) {
    const unread = this.readGuard.failed;
    this.changeSaver.cancel();
    this.retirePanel();
    container.innerHTML = unreadPageHtml(panelMeta, { unread, t: this.t.bind(this) });
    container.querySelector("[data-settings-retry]")?.addEventListener("click", async () => {
      if (!this.panelsMetadata.length) { await this.readPanelList(); this.drawSidebar(root); }
      return this.loadTabSettings(root);
    });
    this.panelLoadState = { panelId: this.activeTab, loadId, phase: "failed", ...(unread ? { reason: "unread" } : {}) };
    this.notifyStateChange();
  }

  /** A page draws itself again after an action. A read that fails then shows the same page as one that fails on opening. */
  guardRedraw(panel, root, container, panelMeta) {
    const page = this._page;
    const { render, bindEvents } = panel;
    panel.render = async (_shell, ...args) => {
      if (page.left) return this.drawAgain(page); // it has nothing to draw on any more
      try { return await this.drawingOf(page, (shell) => render.call(panel, shell, ...args)); }
      catch (error) {
        this.log.warn("A Settings page could not be read again", { panel: panelMeta?.id, code: error?.code, error: error?.message });
        if (panel === this.activePanelInstance) this.showUnreadPage(root, container, panelMeta);
      }
    };
    // A page that is gone has no controls to bind.
    if (typeof bindEvents === "function") panel.bindEvents = async (_shell, ...args) => (panel === this.activePanelInstance ? bindEvents.call(panel, page.shell, ...args) : undefined);
  }

  async refreshActivePanel(root) { return this.whileDrawing(root, () => this.drawActivePanel(root)); }

  /**
   * One opening of a page. It has its own element, its own settings, recorded copies and failed reads, and everything the page is
   * given is a view of this shell that belongs to it. So whatever a page still does after it was left (a late answer, a timer, a
   * dialog that is answered) ends in its own things and never in those of the page that is open.
   */
  openPage(root) {
    const before = this._page;
    if (before) {
      before.settings = this.settings;
      before.view = Object.create(this, { _settingsRevisions: { value: this._settingsRevisions, writable: true }, _readGuard: { value: this.readGuard, writable: true }, left: { value: true } });
      before.leave();
    }
    const page = { tab: this.activeTab, drawings: 0, left: false };
    page.whenLeft = new Promise((resolve) => { page.leave = () => { page.left = true; resolve(); }; });
    page.shell = this.shellFor(page);
    this._page = page;
    this._settingsRevisions = new Map();
    this._readGuard = null;
    this._availabilityObserver?.disconnect();
    this._availabilityObserver = null;
    const old = root.querySelector(".settings-content"), content = old.cloneNode(false);
    const focused = typeof document !== "undefined" && document.activeElement === old;
    content.inert = false;
    old.replaceWith(content);
    if (focused) content.focus({ preventScroll: true });
    this.changeSaver.bind(content);
    return { page, content };
  }

  /**
   * The view of this shell that PAGE gets. While the page is open it is this shell. Afterwards `settings` are the page's own, its
   * requests are still made (a job of several steps is finished) but recorded for nobody, and it can't save, draw or reload the open
   * page. Only when that is the same page, opened again, what it changed there is shown (drawAgain). With `drawing`, answers don't come back at all once the page was left, until `finish()`: a drawing ends where it is.
   */
  shellFor(page, drawing = null) {
    const again = async () => this.drawAgain(page);
    const afterwards = { changed: () => false, refreshActivePanel: again, loadTabSettings: again, refreshAvailability: async () => {} };
    const send = async (...args) => {
      const answer = await (page.left ? OsSettingsShell.prototype.rpc.apply(page.view, args) : this.rpc(...args));
      if (page.left && !READS.test(args[0])) this.drawAgain(page); // also for a page that would only renew a part of itself
      return answer;
    };
    const ensureElevated = async () => {
      this._unlocking = (this._unlocking || 0) + 1;
      try { return await this.ensureElevated(); } finally { this._unlocking -= 1; }
    };
    const rpc = !drawing ? send : (...args) => new Promise((resolve, reject) => {
      const answer = (pass) => (value) => { if (!page.left || drawing.finished) pass(value); };
      send(...args).then(answer(resolve), answer(reject));
    });
    return new Proxy(this, {
      get: (target, key) => {
        if (key === "rpc") return rpc;
        if (key === "ensureElevated") return ensureElevated;
        if (key === "settings" && page.left) return page.settings;
        if (page.left && Object.hasOwn(afterwards, key)) return afterwards[key];
        const value = Reflect.get(target, key, target);
        return typeof value === "function" && key !== "constructor" ? value.bind(target) : value;
      },
      set: (target, key, value) => {
        if (key === "settings" && page.left) page.settings = value;
        else if (!page.left || key === "elevationToken") target[key] = value;
        return true;
      },
    });
  }

  /** A left opening changed something: if the same page is open again, it reads and draws once more. */
  drawAgain(page) {
    if (this._page?.tab !== page.tab) return;
    clearTimeout(this._drawAgainTimer);
    this._drawAgainTimer = setTimeout(() => {
      const root = this.element || this.container;
      if (root && this._page?.tab === page.tab) void this.changeSaver.redrawWhenSaved(() => this.showStored(root, page.tab));
    }, DRAW_AGAIN_MS);
  }

  /** Runs DRAW with the page's view of this shell for one drawing. Ends with it, or when the page is left. */
  async drawingOf(page, draw) {
    const drawing = { finished: false };
    try { return await Promise.race([draw(this.shellFor(page, drawing)), page.whenLeft]); }
    finally { if (!page.left) drawing.finished = true; }
  }

  async drawActivePanel(root) {
    const container = root.querySelector(".settings-content");
    if (!container) return;
    if (this.activePanelInstance) {
      this.readGuard.reset(); // the page reads again
      const panel = this.activePanelInstance;
      let failed = false;
      const sections = () => [...(container.querySelectorAll?.(".settings-accordion-group[data-section]") || [])];
      const open = new Map(sections().map((section) => [section.dataset.section, section.classList.contains("expanded")]));
      try {
        await panel.render(this, container);
      } catch (error) {
        failed = true;
        this.log.warn("Settings not read", { panelId: this.activeTab, error: error?.message });
      }
      if (panel !== this.activePanelInstance) return; // guardRedraw said it already
      if (failed || this.readGuard.failed) {
        this.showUnreadPage(root, container, this.panelsMetadata?.find((p) => p.id === this.activeTab));
        return;
      }
      if (typeof this.activePanelInstance.bindEvents === "function") {
        await this.activePanelInstance.bindEvents(this, container);
      }
      // A page drawn again keeps the sections open that the person had opened.
      for (const section of sections()) if (open.has(section.dataset.section)) section.classList.toggle("expanded", open.get(section.dataset.section));
      await this.refreshAvailability(container);
    }
    const tx = this.appClient?.tx || (typeof window !== "undefined" ? window.translationManager : null);
    if (tx?.applyTranslations) {
      tx.applyTranslations(container);
    }
  }

  async onLanguageChanged() {
    const root = this.element || this.container || (typeof document !== "undefined" ? document.querySelector(".os-settings-shell") : null);
    if (!root) return;

    this.drawSidebar(root);
    const page = this.activeTab, opened = this._settingsLoadId;
    await this.changeSaver.redrawWhenSaved(() => this.showStored(root, page, null, opened));

    const tx = this.appClient?.tx || (typeof window !== "undefined" ? window.translationManager : null);
    if (tx?.applyTranslations) {
      tx.applyTranslations(root);
    }
  }

  setPanelLoading(root, loading, message = "Loading settings...") {
    const container = root.querySelector(".settings-content");
    if (!container) return;
    container.setAttribute("aria-busy", loading ? "true" : "false");
    container.classList.toggle("settings-content-loading", !!loading);
    if (loading) {
      container.innerHTML = `
        <div class="settings-loading-panel" role="status" aria-live="polite">
          <span class="settings-loading-spinner"></span>
          <span>${this.escapeHtml(this.t(message))}</span>
        </div>
      `;
    }
  }

  async runPanelOperation({ button, loadingText = "Working...", successText = "", errorPrefix = "Operation failed" } = {}, operation) {
    const canSetHtml = button && "innerHTML" in button && !["INPUT", "SELECT", "TEXTAREA"].includes(button.tagName);
    const originalHtml = canSetHtml ? button.innerHTML : "";
    if (button) {
      button.disabled = true;
      if (canSetHtml) button.innerHTML = `<i class="bi bi-arrow-repeat spin"></i> ${this.escapeHtml(this.t(loadingText))}`;
    }
    this.showStatus(this.t(loadingText));
    try {
      const result = await operation();
      if (successText) this.showStatus(this.t(successText), "success");
      return result;
    } catch (err) {
      this.log.warn("settings.operation-failed", { page: this.activeTab || null, code: err?.code || null, error: err?.message || String(err) });
      this.showStatus(failureText(err, this.t(errorPrefix), (key, params) => this.t(key, params)), "error");
      throw err;
    } finally {
      if (button && button.isConnected) {
        button.disabled = false;
        if (canSetHtml) button.innerHTML = originalHtml;
      }
    }
  }

  escapeHtml(value) { return escapeHtml(value); }

  escapeSelector(value) {
    if (typeof window !== "undefined" && window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(String(value));
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  }

  /**
   * A control that is not a form field (a tile, swatch, segmented button, chip, picker)
   * calls this after changing a setting; the page is saved at once. False when the page saves itself.
   */
  changed() {
    return this.changeSaver.changed();
  }

  /** Save the open page now. True when it saved; a failure is shown and the page shows the stored values. */
  async save() {
    if (!this.activePanelInstance) return false;
    return this.changeSaver.saveNow(this.activePanelInstance);
  }

  showStatus(text, type = "info") {
    const statusEl = typeof document !== "undefined" ? document.querySelector(".settings-status") : null;
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.className = `settings-status ${type}`;
    // A failure takes longer to read than "Saved", and an earlier line's time never ends a later one.
    clearTimeout(this._statusTimer);
    if (text) this._statusTimer = setTimeout(() => {
      statusEl.textContent = "";
      statusEl.className = "settings-status";
    }, type === "error" ? 8000 : 3000);
  }

  /** The panel being left stops its timers and listeners (a panel may define destroy()). */
  retirePanel() {
    const previous = this.activePanelInstance;
    this.activePanelInstance = null;
    try { previous?.destroy?.(); } catch (error) { this.log.warn("Panel cleanup failed", { error: error?.message }); }
  }

  destroy() {
    // Closing the window waits for the save (OsSettingsApp.settleUnsavedWork); this is for a window that is taken away.
    // save() reads its page, so the page goes after it.
    if (this._changeSaver?.unsaved) void this._changeSaver.closing().catch(() => {}).finally(() => this.retirePanel());
    else this.retirePanel();
    clearTimeout(this._statusTimer);
    clearTimeout(this._drawAgainTimer);
    this._page = null;
    if (typeof window !== "undefined") {
      if (this._globalKeydownHandler) {
        window.removeEventListener("keydown", this._globalKeydownHandler);
      }
    }
    this.unbindSettingsRealtimeEvents();
    super.destroy();
  }
}

// Standalone, theme-native CSS styles
OsSettingsShell.styles = `
  .os-settings-shell {
    display: flex;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--os-surface-0, var(--bs-body-bg));
    color: var(--os-text-primary, var(--bs-body-color));
    font-family: var(--os-font-ui);
    font-size: var(--os-text-base);
    line-height: 1.5;
  }

  /* The sidebar is the shared UI kit (.os-sidebar*): fonts, rows and states come from --os-sidebar-* tokens. */
  .settings-sidebar {
    width: var(--os-sidebar-width);
    flex-shrink: 0;
    gap: 0;
    border-inline-end: 1px solid var(--os-border-color, var(--bs-border-color));
    height: 100%;
    overflow: hidden;
  }

  .settings-nav-section { padding: 2px 0 8px; }
  .settings-nav-section + .settings-nav-section { border-top: 1px solid color-mix(in srgb, var(--os-border-color, var(--bs-border-color)) 65%, transparent); padding-top: 10px; }

  .settings-main {
    flex: 1;
    min-width: 0;
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--os-surface-0, var(--bs-body-bg));
  }

  .settings-header {
    height: 56px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 24px;
    border-bottom: 1px solid var(--os-border-color, var(--bs-border-color));
    background: var(--os-surface-0, var(--bs-body-bg));
    z-index: 5;
  }

  .category-title {
    margin: 0;
    font-size: var(--os-text-xl, 20px);
    font-weight: 700;
    color: var(--os-text-primary, var(--bs-heading-color));
  }

  .settings-content {
    flex: 1;
    overflow-y: auto;
    padding: 24px 28px;
    display: flex;
    flex-direction: column;
    gap: 18px;
    scrollbar-gutter: stable;
    font-size: var(--os-text-base, 14.5px);
  }

  .settings-content > * {
    max-width: 860px;
    margin-inline: auto;
    width: 100%;
  }

  /* Floating Application Menu Overlay */
  .settings-app-menu-overlay {
    min-width: 220px;
    background: var(--os-surface-2, var(--bs-secondary-bg));
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-radius-sm);
    box-shadow: var(--os-shadow-lg, 0 10px 30px rgba(0,0,0,0.3));
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    animation: settings-fade-in var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  @keyframes settings-fade-in {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }

  .settings-menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border-radius: var(--os-radius-sm);
    color: var(--os-text-primary, var(--bs-body-color));
    font-size: var(--os-text-sm);
    cursor: pointer;
    user-select: none;
    transition: background var(--os-t-fast, var(--os-motion-duration-fast) var(--os-motion-easing-standard));
  }

  .settings-menu-item:hover {
    background: var(--os-hover-bg, rgba(255,255,255,0.08));
  }

  .settings-menu-item-danger {
    color: var(--bs-danger);
  }

  .settings-menu-item-danger:hover {
    background: color-mix(in srgb, var(--bs-danger) 15%, transparent);
  }

  .menu-shortcut-hint {
    margin-inline-start: auto;
    font-size: var(--os-text-2xs);
    color: var(--os-text-secondary, var(--bs-secondary-color));
    font-family: var(--app-font-terminal);
  }

  .settings-menu-sep {
    height: 1px;
    background: var(--os-border-color, var(--bs-border-color));
    margin: 4px 6px;
  }

  .settings-content[aria-busy="true"] { min-height: 220px; }
  .settings-loading-panel { min-height: 220px; width: 100%; display: flex; align-items: center; justify-content: center; gap: 12px; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-base); }
  .settings-loading-spinner { inline-size: 22px; block-size: 22px; border-radius: 50%; border: 2px solid color-mix(in srgb, var(--os-accent, var(--bs-primary)) 22%, transparent); border-top-color: var(--os-accent, var(--bs-primary)); animation: settings-spin .8s linear infinite; }
  @keyframes settings-spin { to { transform: rotate(360deg); } }
  .spin { animation: settings-spin .8s linear infinite; }

  .settings-status {
    position: fixed;
    bottom: 20px;
    right: 24px;
    padding: 8px 16px;
    border-radius: var(--os-radius-sm);
    font-size: var(--os-text-sm);
    font-weight: 600;
    z-index: 1000;
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }
  .settings-status.info, .settings-status.success, .settings-status.error {
    opacity: 1;
    pointer-events: auto;
  }
  .settings-status.info { background: var(--os-surface-2, var(--bs-tertiary-bg)); color: var(--os-text-primary, var(--bs-body-color)); border: 1px solid var(--os-border-color, var(--bs-border-color)); }
  .settings-status.success { background: var(--bs-success); color: var(--os-on-color); }
  .settings-status.error { background: var(--bs-danger); color: var(--os-on-color); }

  .glass {
    background: var(--os-surface-1, var(--bs-secondary-bg));
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-radius-md);
  }

  .settings-group {
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .group-title {
    margin: 0;
    font-size: var(--os-text-lg, 17px);
    font-weight: 700;
    color: var(--os-text-primary, var(--bs-heading-color));
  }

  .settings-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 20px;
    background: var(--os-surface-2, var(--bs-tertiary-bg));
    border-radius: var(--os-radius-sm, 8px);
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    font-size: var(--os-text-base, 14.5px);
    font-weight: 500;
    gap: 14px;
  }

  .settings-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    height: var(--os-button-height);
    padding: 0 16px;
    border-radius: var(--os-button-radius);
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    background: var(--os-surface-2, var(--bs-tertiary-bg));
    color: var(--os-text-primary, var(--bs-body-color));
    font-size: var(--os-button-size);
    font-weight: var(--os-button-weight);
    cursor: pointer;
    transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .settings-btn[disabled] { opacity: .5; cursor: default; }
  .settings-btn:hover:not([disabled]) {
    background: var(--os-hover-bg, rgba(255,255,255,0.08));
    border-color: var(--os-accent, var(--bs-primary));
  }
  .settings-btn-primary {
    background: var(--os-accent, var(--bs-primary));
    border-color: var(--os-accent, var(--bs-primary));
    color: var(--bs-primary-contrast, #ffffff);
  }
  .settings-btn-primary:hover:not([disabled]) {
    filter: brightness(1.08);
  }
  .settings-btn-danger {
    color: var(--bs-danger);
    border-color: var(--os-border-color, var(--bs-border-color));
  }
  .settings-btn-danger:hover:not([disabled]) {
    background: color-mix(in srgb, var(--bs-danger) 15%, transparent);
    border-color: var(--bs-danger);
  }

  .settings-input {
    min-height: var(--os-field-height);
    height: var(--os-field-height);
    background: var(--os-surface-2, rgba(255,255,255,0.06));
    border: 1px solid var(--os-border-color, rgba(255,255,255,0.12));
    color: var(--os-text-primary, #f1f5f9);
    padding: 8px 14px;
    border-radius: var(--os-field-radius);
    font-size: var(--os-field-size);
    line-height: 1.4;
    font-family: inherit;
    box-sizing: border-box;
    transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .settings-select {
    min-height: 40px;
    height: 40px;
    background: var(--os-surface-2, rgba(255,255,255,0.06));
    border: 1px solid var(--os-border-color, rgba(255,255,255,0.12));
    color: var(--os-text-primary, #f1f5f9);
    padding: 8px 38px 8px 14px;
    border-radius: var(--os-radius-sm, 10px);
    font-size: var(--os-text-base, 14px);
    line-height: 1.4;
    font-family: inherit;
    box-sizing: border-box;
    cursor: pointer;
    appearance: none;
    -webkit-appearance: none;
    -moz-appearance: none;
    background-image: url("data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3e%3cpath fill='none' stroke='%238b5cf6' stroke-linecap='round' stroke-linejoin='round' stroke-width='2' d='m2 5 6 6 6-6'/%3e%3c/svg%3e");
    background-repeat: no-repeat;
    background-position: right 14px center;
    background-size: 14px 10px;
    transition: border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }

  .settings-select:hover, .settings-input:hover {
    border-color: var(--os-accent, #8b5cf6);
    background: var(--os-surface-3, rgba(255,255,255,0.09));
  }

  .settings-input:focus, .settings-select:focus {
    outline: none;
    border-color: var(--os-accent, #8b5cf6);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--os-accent) 28%, transparent);
  }

  .settings-select option {
    background-color: #141622;
    color: #f1f5f9;
    padding: 10px 14px;
  }

  .settings-switch {
    position: relative;
    width: 44px;
    height: 24px;
    flex-shrink: 0;
    display: inline-block;
    cursor: pointer;
  }
  .settings-switch input { opacity: 0; width: 0; height: 0; }
  .settings-switch span {
    position: absolute;
    inset: 0;
    border-radius: var(--os-radius-pill);
    background: var(--os-surface-3, var(--bs-tertiary-bg));
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    transition: var(--os-motion-duration-base);
  }
  .settings-switch span:before {
    content: "";
    position: absolute;
    width: 18px;
    height: 18px;
    left: 2px;
    top: 2px;
    border-radius: 50%;
    background: var(--os-surface-0, var(--bs-body-bg));
    box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 25%, transparent);
    transition: var(--os-motion-duration-base);
  }
  .settings-switch input:checked + span {
    background: var(--os-accent, var(--bs-primary));
    border-color: var(--os-accent, var(--bs-primary));
  }
  .settings-switch input:checked + span:before {
    transform: translateX(20px);
    background: var(--bs-primary-contrast, #ffffff);
  }

  /* Device panels & sub-elements */
  .settings-device-panel {
    display: flex;
    flex-direction: column;
    gap: 16px;
    width: 100%;
  }

  .settings-device-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 16px 20px;
    background: var(--os-surface-1, var(--bs-secondary-bg));
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-radius-md);
  }
  .settings-device-header h2, .settings-device-header h3 {
    margin: 0 0 4px 0;
    font-size: var(--os-text-md);
    font-weight: 700;
    color: var(--os-text-primary, var(--bs-heading-color));
  }
  .settings-device-header p {
    margin: 0;
    font-size: var(--os-text-xs);
    color: var(--os-text-secondary, var(--bs-secondary-color));
  }

  .settings-device-actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
  }

  .settings-row-button {
    flex: 1;
    min-width: 160px;
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    background: var(--os-surface-2, var(--bs-tertiary-bg));
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-button-radius);
    color: var(--os-text-primary, var(--bs-body-color));
    font-size: var(--os-button-size);
    font-weight: var(--os-button-weight);
    cursor: pointer;
    transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast);
  }
  .settings-row-button:hover:not([disabled]) {
    background: var(--os-hover-bg, rgba(255,255,255,0.06));
    border-color: var(--os-accent, var(--bs-primary));
  }
  .settings-row-button[disabled] {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .settings-list-heading {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: var(--os-text-sm);
    font-weight: 700;
    color: var(--os-text-primary, var(--bs-heading-color));
    margin-top: 4px;
  }
  .settings-list-heading button {
    background: transparent;
    border: 0;
    color: var(--os-text-secondary, var(--bs-secondary-color));
    cursor: pointer;
    font-size: var(--os-text-base);
    padding: 4px;
    border-radius: var(--os-radius-xs);
  }
  .settings-list-heading button:hover {
    color: var(--os-text-primary, var(--bs-heading-color));
    background: var(--os-hover-bg, rgba(255,255,255,0.08));
  }

  .settings-device-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .settings-network-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 16px;
    background: var(--os-surface-2, var(--bs-tertiary-bg));
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-radius-sm);
    font-size: var(--os-text-sm);
    gap: 12px;
    color: var(--os-text-primary, var(--bs-body-color));
    cursor: pointer;
    transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast);
    text-align: start;
    width: 100%;
  }
  .settings-network-row:hover {
    background: var(--os-hover-bg, rgba(255,255,255,0.06));
    border-color: var(--os-accent, var(--bs-primary));
  }
  .settings-network-row.connected {
    border-color: var(--os-accent, var(--bs-primary));
    background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 12%, var(--os-surface-2, var(--bs-tertiary-bg)));
  }
  .settings-network-row > span {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .settings-network-row small {
    font-size: var(--os-text-2xs);
    color: var(--os-text-secondary, var(--bs-secondary-color));
  }

  .settings-empty {
    padding: 24px;
    text-align: center;
    font-size: var(--os-text-sm);
    color: var(--os-text-secondary, var(--bs-secondary-color));
    background: var(--os-surface-2, var(--bs-tertiary-bg));
    border: 1px dashed var(--os-border-color, var(--bs-border-color));
    border-radius: var(--os-radius-sm);
    margin: 0;
  }

  /* Badges & Status */
  .pa-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: var(--os-radius-md);
    font-size: var(--os-text-2xs);
    font-weight: 600;
  }
  .pa-badge span { width: 6px; height: 6px; border-radius: 50%; display: inline-block; }
  .pa-badge-connected { background: color-mix(in srgb, var(--bs-success) 18%, transparent); color: var(--bs-success); }
  .pa-badge-connected span { background: var(--bs-success); }
  .pa-badge-warning { background: color-mix(in srgb, var(--bs-warning) 18%, transparent); color: var(--bs-warning); }
  .pa-badge-warning span { background: var(--bs-warning); }
  .pa-badge-offline { background: color-mix(in srgb, var(--bs-danger) 18%, transparent); color: var(--bs-danger); }
  .pa-badge-offline span { background: var(--bs-danger); }
  .pa-badge-disabled { background: var(--os-surface-3, var(--bs-tertiary-bg)); color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .pa-badge-disabled span { background: var(--os-text-secondary, var(--bs-secondary-color)); }

  .pa-help, .settings-help {
    font-size: var(--os-text-xs);
    color: var(--os-text-secondary, var(--bs-secondary-color));
    line-height: 1.5;
    margin: 0;
  }

  .settings-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .settings-field-label {
    font-size: var(--os-text-xs);
    font-weight: 600;
    color: var(--os-text-secondary, var(--bs-secondary-color));
  }

  /* Default Apps */
  .default-app-row {
    padding: 12px 16px;
  }
  .default-app-copy {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .default-app-icon {
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    font-size: var(--os-text-lg);
    color: var(--os-accent, var(--bs-primary));
  }
  .default-app-title { font-weight: 600; font-size: var(--os-text-sm); color: var(--os-text-primary, var(--bs-heading-color)); }
  .default-app-mime { font-size: var(--os-text-2xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .default-app-controls { display: flex; align-items: center; gap: 8px; }
  .default-app-add-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; align-items: center; }
  .default-app-add-row > .settings-input { flex: 1 1 180px; min-width: 0; height: 36px; padding: 0 10px; }
  .default-app-add-row > .settings-input.default-app-icon-input { flex: 0 1 120px; }
  .default-app-add-row > .settings-btn { height: 36px; padding: 0 18px; font-weight: 600; }
  .settings-inline-fields { display: flex; gap: 8px; min-width: 0; }
  .settings-inline-fields > .settings-input { min-width: 0; }
  .settings-inline-fields > .font-size-input { flex: 0 0 70px; inline-size: 70px; }

  /* Settings at phone and tablet widths, keyed on the app shell's size class (the
     window, or a phone's remote session -- not the screen). A row keeps its label and control on
     one line while both fit and puts the control under its label when they don't; card rows wrap
     their actions the same way; no field, menu or button reaches past the window. */
  .oas-root:is([data-os-size="phone"], [data-os-size="tablet"]) .settings-content :is(select, textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"])) {
    max-width: 100% !important;
    min-width: 0;
  }
  .oas-root:is([data-os-size="phone"], [data-os-size="tablet"]) .settings-content :is(.settings-row, .oa-card, .my-account-hero, .default-app-controls) { flex-wrap: wrap; row-gap: 10px; }
  .oas-root[data-os-size="phone"] .settings-content .settings-row { padding: 12px 14px; }
  .oas-root[data-os-size="phone"] .settings-content .settings-row > :is(.settings-inline-fields, .default-app-controls) { flex: 1 1 100%; }
  .oas-root[data-os-size="phone"] .settings-content .settings-inline-fields > .settings-input:not(.font-size-input) { flex: 1 1 0; }
  .oas-root[data-os-size="phone"] .settings-content .default-app-controls > select { flex: 1 1 0; }
  .oas-root:is([data-os-size="phone"], [data-os-size="tablet"]) .settings-content :is(.settings-row, .oa-card, .my-account-hero) > :last-child { max-width: 100%; min-width: 0; flex-wrap: wrap; }
  .oas-root[data-os-size="phone"] .settings-content .settings-row :is(a, button):is(.theme-btn, .settings-btn) { max-width: 100%; white-space: normal; text-align: start; height: auto; min-height: var(--os-button-height); }
  .oas-root[data-os-size="phone"] .settings-content .my-account-hero { padding: 18px; }

  .settings-sidebar .sidebar-btn.search-highlight {
    outline: 2px solid var(--os-accent, var(--bs-primary));
    outline-offset: -2px;
    background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 14%, transparent);
    transition: background-color var(--os-t-fast, 120ms) ease, outline-color var(--os-t-fast, 120ms) ease;
  }
  .settings-search-empty {
    margin: 0;
    padding: var(--os-space-2, 8px) var(--os-space-3, 12px);
    font-size: var(--os-text-sm);
    color: var(--os-text-secondary, var(--bs-secondary-color));
  }
  /* Zero tactile push-downs */
  .os-settings-shell *:active,
  .sidebar-btn:active,
  .settings-btn:active,
  .settings-row:active,
  .settings-network-row:active,
  .settings-row-button:active {
    transform: none !important;
  }

  .hidden { display: none !important; }
${AVAILABILITY_STYLES}
`;
