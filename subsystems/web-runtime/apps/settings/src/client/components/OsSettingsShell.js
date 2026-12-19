import { DesktopComponentBase } from "@appmage/app-sdk";
import { flashSettingRow, ROW_FLASH_STYLES } from "./panels/helpers/settingRowHighlight.js";
import { applyAvailability, availabilityIds, unavailablePanelHtml, AVAILABILITY_STYLES } from "./panels/helpers/settingAvailability.js";
import { SettingsChangeSaver } from "./SettingsChangeSaver.js";
import { SettingsSearchHighlight } from "./SettingsSearchHighlight.js";


const SETTINGS_NAV_SECTIONS = [
  {
    id: "personalization",
    label: "Personalization",
    panels: ["appearance", "background", "display", "mouse-touchpad", "dock", "workspaces", "notifications"]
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
    panels: ["my-account", "appmage-account", "online-accounts", "connected-devices", "phone", "users", "greeter", "portal-connection"]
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

// Pages that moved into a section of another (old links, notifications and the quick menu still
// open them). The old Supernet page is the private-network section of Settings › Mesh (design decision D5,
// 2026-12-13; on the Mesh page since 2026-12-18, where private network details belong).
const MOVED_PANELS = {
  proaccount: { panel: "mesh" },
};

export class OsSettingsShell extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    const urlParams = typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search) : new URLSearchParams();
    const rawTab = urlParams.get("tab") || (typeof localStorage !== "undefined" ? localStorage.getItem("settings.activeTab") : null) || "appearance";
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

  notifyStateChange() { this.config?.onStateChange?.(); }

  // Per settings-app.md, "Saving settings and concurrent writers", point 6: every page reads
  // and saves settings through this shell, so the shell records the revision and a copy of each
  // group it reads and sends them with each save of that group. Another writer's change to other
  // keys is kept; a change to the same key fails with SETTINGS_CONFLICT and the page reloads.
  async rpc(method, params = {}, options = {}) {
    // A person's change saved by a page itself gets the same "Saved"/failure line.
    const call = this.settingsRpc(method, params, options);
    return this.changeSaver.watch(method, call);
  }

  async settingsRpc(method, params = {}, options = {}) {
    const group = typeof params?.name === "string" ? params.name.replace(/[^a-zA-Z0-9_-]/g, "") : "";
    if (method === "OSConfigurationRpc.getSettings" && group && params.withRevision === undefined) {
      const read = await super.rpc(method, { ...params, withRevision: true }, options);
      if (OsSettingsShell.isRevisioned(read)) {
        this.recordSettingsRevision(group, read.settings, read.revision);
        return read.settings;
      }
      return read; // a server without revisions answers with the settings themselves
    }
    const known = group ? this._settingsRevisions?.get(group) : null;
    if (method === "OSConfigurationRpc.saveSettings" && known?.revision && params.expectedRevision === undefined) {
      try {
        const result = await super.rpc(method, { ...params, expectedRevision: known.revision, base: known.base }, options);
        if (result?.ok && typeof result.revision === "string") this.recordSettingsRevision(group, result.settings, result.revision);
        return true; // pages keep the result they always had
      } catch (error) {
        if ((error?.code || error?.error?.code) !== "SETTINGS_CONFLICT") throw error;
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

  /** The other writer won: show the current values and say which ones changed. */
  async settingsConflict(group, error) {
    const keys = error?.details?.keys || error?.keys || [];
    this._settingsRevisions.delete(group);
    const message = keys.length
      ? this.t("Changed elsewhere since this page opened: {keys}. The page now shows the current values; apply again if you still want your change.", { keys: keys.join(", ") })
      : this.t("These settings changed elsewhere since this page opened. The page now shows the current values; apply again if you still want your change.");
    try {
      const fresh = await this.rpc("OSConfigurationRpc.getSettings", { name: group });
      const activeGroup = this.activeTab === "dock" ? "panel" : this.activeTab === "language" ? "locale" : this.activeTab;
      const root = this.element || this.container;
      if (group === activeGroup && root) { this.settings = fresh || {}; await this.refreshActivePanel(root); }
    } catch (reloadError) {
      this.log.warn("Settings reload after a conflict failed", { group, error: reloadError?.message });
    }
    this.showStatus(message, "error");
    return Object.assign(new Error(message), { code: "SETTINGS_CONFLICT", keys });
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

  /** Go back to the page shown before this one (the title bar's back button). */
  async goBack() {
    const history = [...(this.panelHistory || [])];
    while (history.length) {
      const previous = history.pop();
      if (!this.isPanelVisible(this.panelsMetadata.find(p => p.id === previous))) continue;
      this.panelHistory = history;
      this._navigatingBack = true;
      try { this.openPanel(previous); } finally { this._navigatingBack = false; }
      return previous;
    }
    this.panelHistory = [];
    return null;
  }

  openPanel(tab, options = {}) {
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
      button.click();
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
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("os-settings-unlocked"));
      }
      return elevatedToken;
    }
    throw new Error("Administrator elevation not granted.");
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

    try {
      this.panelsMetadata = await this.rpc("OSConfigurationRpc.getSettingsPanels");
    } catch (err) {
      this.log.warn("Failed to fetch settings panels metadata:", err);
      this.panelsMetadata = [];
    }
    if (!Array.isArray(this.panelsMetadata)) this.panelsMetadata = [];

    if (!this.isPanelVisible(this.panelsMetadata.find(p => p.id === this.activeTab))) {
      this.activeTab = this.panelsMetadata.find(p => this.isPanelVisible(p))?.id || "appearance";
    }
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
      if (isInput || e.defaultPrevented) return;
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && this.config?.onTypeToSearch?.(e.key)) e.preventDefault();
    };

    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this._globalKeydownHandler);
    }

    // Connect to elevation unlock events
    const handleUnlock = () => {
      this.updateElevationHeader(root);
      this.loadTabSettings(root);
    };
    const handleLock = () => {
      this.updateElevationHeader(root);
      this.loadTabSettings(root);
    };

    if (typeof window !== "undefined") {
      window.addEventListener("os-settings-unlocked", handleUnlock);
      window.addEventListener("os-settings-locked", handleLock);
    }

    this.on?.("destroy", () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("os-settings-unlocked", handleUnlock);
        window.removeEventListener("os-settings-locked", handleLock);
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
        <h2 class="os-sidebar-heading" data-i18n="${section.label}">${this.escapeHtml(this.t(section.label))}</h2>
        ${section.panels.map(panel => this.renderSidebarButton(panel)).join("")}
      </section>
    `).join("");
  }

  renderSidebarButton(panel) {
    // A panel that does not apply here stays in the list, greyed, and says why when opened.
    const off = panel.availability?.available === false;
    return `<button data-tab="${this.escapeHtml(panel.id)}" class="sidebar-btn os-sidebar-item ${this.activeTab === panel.id ? "active" : ""}${off ? " is-unavailable" : ""}"${off ? ` data-unavailable="${this.escapeHtml(panel.availability.reason || "")}"` : ""}${Array.isArray(panel.keywords) && panel.keywords.length ? ` data-keywords="${this.escapeHtml(panel.keywords.join(" | "))}"` : ""} title="${this.escapeHtml(off ? this.t(panel.availability.words || panel.label) : this.t(panel.label))}"><i class="${this.escapeHtml(panel.icon)}"></i><span data-i18n="${panel.label}">${this.escapeHtml(this.t(panel.label))}</span></button>`;
  }

  bindSettingsRealtimeEvents(root) {
    if (this._settingsRealtimeBound) return;
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (!socket) return;
    this._settingsRealtimeBound = true;
    this._settingsSocket = socket;

    this._settingsChangedHandler = (data = {}) => {
      // A group this window read follows the saved values (a watcher event has no revision).
      if (this._settingsRevisions.has(data.name)) {
        if (typeof data.revision === "string") this.recordSettingsRevision(data.name, data.settings, data.revision);
        else this.rpc("OSConfigurationRpc.getSettings", { name: data.name }).catch(() => this._settingsRevisions.delete(data.name));
      }
      if (data.name === "locale") {
        this.onLanguageChanged();
        return;
      }
      const currentSettingName = this.activeTab === "dock" ? "panel" : this.activeTab;
      if (data.name !== currentSettingName) return;
      this.settings = data.settings || {};
      this.refreshActivePanel(root);
    };

    this._taskProgressHandler = (task = {}) => {
      if (task.type !== "subsystem-install" && task.type !== "subsystem-update") return;
      const id = task.providerId || String(task.appId || "").replace(/^subsystem:/, "");
      if (!id) return;
      const safeId = this.escapeSelector(id);
      const bar = root.querySelector(`#subsystem-progress-bar-${safeId}`);
      const text = root.querySelector(`#subsystem-progress-text-${safeId}`);
      if (bar) bar.style.width = `${Number(task.progress) || 0}%`;
      if (text) text.textContent = task.message || "";
    };

    this._taskListUpdatedHandler = async (tasks = []) => {
      this.activeTasks = Array.isArray(tasks) ? tasks : [];
      this.activePanelInstance?.onTasksUpdated?.(this.activeTasks);
      if (this.activeTab === "subsystems") await this.loadTabSettings(root);
    };

    this._subsystemStateChangedHandler = () => {
      if (this.activeTab === "subsystems" && this.panelLoadState.phase === "ready") return this.loadTabSettings(root);
    };

    // The private-network section (Settings › Mesh) shows the computer's link as it changes.
    this._proStatusChangedHandler = async (status = {}) => {
      if (this.activeTab !== "mesh") return;
      await this.activePanelInstance?.networkCard?.refresh?.({ status });
    };

    this._openTabHandler = ({ appId, windowInstanceId, tab } = {}) => {
      const myWindowId = typeof window !== "undefined" && window.location ? new URLSearchParams(window.location.search).get("windowInstanceId") : null;
      if (appId === "org.appmage.Settings" && (windowInstanceId === myWindowId || !windowInstanceId) && tab) {
        this.openPanel(tab);
      }
    };

    socket.on("SETTINGS_CHANGED", this._settingsChangedHandler);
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
    const group = this.activeTab === "dock" ? "panel" : this.activeTab === "language" ? "locale" : this.activeTab;
    const missing = availabilityIds(container, { group }).filter((id) => !(id in this._availabilityAnswers));
    if (missing.length) {
      try {
        const { answers } = await this.rpc("AvailabilityRpc.checkMany", { ids: missing }) || {};
        Object.assign(this._availabilityAnswers, answers || {});
      } catch (error) {
        this.log.warn("Availability check failed", { error: error?.message });
        return;
      }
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
    const nav = root.querySelector(".sidebar-nav");
    if (nav) {
      nav.innerHTML = this.renderSidebarSections();
      this.bindSidebarNavigation(root);
      this.filterPanels(this.searchQuery || "", root);
    }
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
        // Remember the page being left for the title bar's back button (not when going back).
        if (this.activeTab && this.activeTab !== button.dataset.tab && !this._navigatingBack) {
          this.panelHistory = [...(this.panelHistory || []), this.activeTab].slice(-20);
        }
        if (this.activeTab === "audio" && this.activePanelInstance && typeof this.activePanelInstance.stopMicMonitoring === "function") {
          try {
            await this.activePanelInstance.stopMicMonitoring(this);
          } catch (err) {}
        }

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
    if (!currentToken) await this.ensureElevated();
    else {
      await this.rpc("OSElevationRpc.revokeElevationToken", { elevationToken: currentToken }, { elevationToken: null });
      this.elevationToken = null;
      this.settings.isElevated = false;
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("os-settings-locked"));
    }
    this.notifyStateChange();
    this.updateElevationHeader(root);
    await this.loadTabSettings(root);
  }

  isPanelVisible(panelMeta) {
    return Boolean(panelMeta);
  }

  async loadTabSettings(root) {
    const container = root.querySelector(".settings-content");
    if (!container) return;

    // A change made just before leaving the page is saved before the next page loads.
    await this.changeSaver.flush();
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
        const name = (this.activeTab === "dock") ? "panel" : ((this.activeTab === "language") ? "locale" : this.activeTab);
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
        this.activePanelInstance = new PanelClass();
        this.activePanelInstance.shell = this;
        this.activePanelInstance.t = this.t.bind(this);

        await this.activePanelInstance.render(this, container, this.activeTabOptions || {});
        if (loadId !== this._settingsLoadId) return;
        if (typeof this.activePanelInstance.bindEvents === "function") {
          await this.activePanelInstance.bindEvents(this, container);
        }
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
        return;
      } catch (err) {
        if (loadId !== this._settingsLoadId) return;
        this.log.warn(`Failed to load modular panel for '${this.activeTab}':`, err);
        this.setPanelLoading(root, false);
        container.innerHTML = `<div class="settings-group glass"><p class="text-danger">Failed to load panel: ${this.escapeHtml(err.message)}</p></div>`;
        this.panelLoadState = { panelId: this.activeTab, loadId, phase: "failed" };
        this.notifyStateChange();
      }
    }

    const tx = this.appClient?.tx || (typeof window !== "undefined" ? window.translationManager : null);
    if (tx?.applyTranslations) {
      tx.applyTranslations(container);
    }
    this.setPanelLoading(root, false);
  }

  async refreshActivePanel(root) {
    const container = root.querySelector(".settings-content");
    if (!container) return;
    if (this.activePanelInstance) {
      await this.activePanelInstance.render(this, container);
      if (typeof this.activePanelInstance.bindEvents === "function") {
        await this.activePanelInstance.bindEvents(this, container);
      }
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

    const nav = root.querySelector(".sidebar-nav");
    if (nav) {
      nav.innerHTML = this.renderSidebarSections();
      this.bindSidebarNavigation(root);
      this.filterPanels(this.searchQuery, root);
    }

    await this.refreshActivePanel(root);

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
      const message = err?.message || String(err);
      this.showStatus(`${this.t(errorPrefix)}: ${message}`, "error");
      throw err;
    } finally {
      if (button && button.isConnected) {
        button.disabled = false;
        if (canSetHtml) button.innerHTML = originalHtml;
      }
    }
  }

  escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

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
    if (text) {
      setTimeout(() => {
        if (statusEl.textContent === text) {
          statusEl.textContent = "";
          statusEl.className = "settings-status";
        }
      }, 3000);
    }
  }

  /** The panel being left stops its timers and listeners (a panel may define destroy()). */
  retirePanel() {
    const previous = this.activePanelInstance;
    this.activePanelInstance = null;
    try { previous?.destroy?.(); } catch (error) { this.log.warn("Panel cleanup failed", { error: error?.message }); }
  }

  destroy() {
    this.retirePanel();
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
  .oas-root[data-os-size="phone"] .settings-content :is(.settings-row, .oa-card, .my-account-hero, .default-app-controls) { flex-wrap: wrap; row-gap: 10px; }
  .oas-root[data-os-size="phone"] .settings-content .settings-row { padding: 12px 14px; }
  .oas-root[data-os-size="phone"] .settings-content .settings-row > :is(.settings-inline-fields, .default-app-controls) { flex: 1 1 100%; }
  .oas-root[data-os-size="phone"] .settings-content .settings-inline-fields > .settings-input:not(.font-size-input) { flex: 1 1 0; }
  .oas-root[data-os-size="phone"] .settings-content .default-app-controls > select { flex: 1 1 0; }
  .oas-root[data-os-size="phone"] .settings-content :is(.settings-row, .oa-card, .my-account-hero) > :last-child { max-width: 100%; min-width: 0; flex-wrap: wrap; }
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
