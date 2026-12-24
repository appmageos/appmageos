import { OsAppShellBase, command, state } from "@appmage/app-sdk";

export class OsSettingsApp extends OsAppShellBase {
  openSettingsPanel = command({
    id: "settings.panel.open", risk: "local-write",
    description: "Navigate to an internal settings panel and wait for its contents to become ready or locked.",
    inputSchema: { type: "object", additionalProperties: false, required: ["panelId"], properties: { panelId: { type: "string", maxLength: 128 } } },
    verify(input, result) { return this.verifyPanel(input.panelId, result); }
  }, function ({ panelId }) { return this.openPanel(panelId); });

  setSearch = command({
    id: "settings.search.set", risk: "local-write", description: "Filter settings panels by search query.",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", maxLength: 256 } } },
    verify({ query }) {
      // The search box is the title bar's; it must show the same query the sidebar is filtered by.
      const shown = this.titlebar ? this.titlebar.shownValue("settings.search.set") : query;
      return { passed: this.settingsShell.verifySearchFilter(query) && shown === query, query: this.settingsShell.searchQuery, shown };
    }
  }, function ({ query }) { const result = this.settingsShell.filterPanels(query); this.titlebar?.sync(); return result; });

  goBack = command({
    id: "settings.panel.back", risk: "local-write", description: "Go back to the settings page shown before the current one.",
    inputSchema: { type: "object", additionalProperties: false },
    verify(_input, result) { return { passed: result.panelId === null || this.settingsShell.activeTab === result.panelId, panelId: this.settingsShell.activeTab }; }
  }, async function () {
    const previous = await this.settingsShell.goBack();
    if (!previous) return { panelId: null };
    return this.openPanel(previous).catch(() => ({ panelId: previous }));
  });

  // Enter in the search box: open the highlighted (top) result, as a person does.
  openSearchResult = command({
    id: "settings.search.open", risk: "local-write",
    description: "Open the highlighted settings search result (the top match unless moved) and outline the matching setting on it.",
    inputSchema: { type: "object", additionalProperties: false },
    verify(_input, result) { return { passed: Boolean(result.panelId) && this.settingsShell.activeTab === result.panelId, panelId: this.settingsShell.activeTab }; }
  }, async function () {
    const panelId = await this.settingsShell.searchHighlight.open((id) => this.openPanel(id));
    if (!panelId) throw Object.assign(new Error("No settings match the search"), { code: "TARGET_NOT_FOUND" });
    return { panelId };
  });

  toggleAdmin = command({
    id: "settings.admin.toggle", risk: "local-write", description: "Request or revoke administrator elevation through the normal native approval flow.",
    inputSchema: { type: "object", additionalProperties: false },
    verify(_input, result) { return { passed: Boolean(this.settingsShell.elevationToken) === result.isElevated && result.isElevated !== result.wasElevated, isElevated: Boolean(this.settingsShell.elevationToken) }; }
  }, async function () {
    const wasElevated = Boolean(this.settingsShell.elevationToken);
    await this.settingsShell.toggleAdmin();
    return { wasElevated, isElevated: Boolean(this.settingsShell.elevationToken) };
  });

  readSettingsState = state({
    id: "settings.state", description: "Read the actual active panel, panel readiness, elevation status, sidebar search (query, results, highlighted result) and the last save of a change.",
    subscribe(notify) { this._stateListeners.add(notify); return () => this._stateListeners.delete(notify); }
  }, function () {
    const shell = this.settingsShell;
    return { activePanel: shell?.activeTab || null, loadState: shell?.panelLoadState ? { ...shell.panelLoadState } : null,
      isElevated: Boolean(shell?.elevationToken), searchQuery: shell?.searchQuery || "",
      searchResults: shell?.searchHighlight?.results().map((button) => button.dataset.tab) || [],
      searchHighlight: shell?.searchHighlight?.current()?.dataset.tab || null,
      saveState: shell?.changeSaver?.state || "idle", lastSave: shell?.changeSaver?.lastResult || null,
      canGoBack: Boolean(shell?.panelHistory?.length) };
  });

  readSettingsPanels = state({
    id: "settings.panels", description: "List discovered settings panels and administrator requirements."
  }, function () {
    return { panels: (this.settingsShell?.panelsMetadata || []).filter(panel => this.settingsShell.isPanelVisible(panel))
      .map(panel => ({ id: panel.id, label: panel.label || panel.id, adminOnly: Boolean(panel.adminOnly), category: panel.category || null })) };
  });

  static styles = `${OsAppShellBase.styles}
    .osa-settings-host { inline-size: 100%; block-size: 100%; min-block-size: 0; overflow: hidden; }
    .osa-settings-host .os-settings-shell { block-size: 100%; }
  `;

  constructor(config) {
    super({ appId: "org.appmage.Settings", title: "Settings", titlebar: (app) => app.titlebarSpec(), ...config });
    this._stateListeners = new Set();
    this.applyStyles("OsSettingsApp-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();
    const host = this.el("div", "osa-settings-host");
    this.workspaceHost.appendChild(host);
    this.settingsShell = await this.createManagedComponent("OsSettingsShell", host, {
      instanceId: `${this.config.instanceId}-settings-content`,
      module: new URL("./OsSettingsShell.js", import.meta.url).href,
      onStateChange: () => { for (const listener of this._stateListeners) listener(); this.titlebar?.sync(); },
      // Typing anywhere in Settings starts a search in the title bar.
      onTypeToSearch: (key) => {
        if (!this.titlebar?.openSearch()) return false;
        const input = this.titlebar.searchItem?.input;
        if (!input) return false;
        input.value = key;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }
    });
    this.titlebar?.sync();
    this.bindSearchKeys();

    this.setMenuModel([
      {
        id: "settings.open-keyboard",
        labelKey: "Keyboard Shortcuts",
        icon: "keyboard",
        hint: "Ctrl+K",
        action: () => this.openSettingsPanel({ panelId: "keyboard" })
      },
      {
        id: "settings.open-about",
        labelKey: "About System",
        icon: "info-circle",
        action: () => this.openSettingsPanel({ panelId: "about" })
      },
      {
        id: "settings.open-documentation",
        labelKey: "Documentation & Help",
        icon: "book",
        // The guides installed with Settings, readable offline; the online docs are one button there.
        action: () => this.openSettingsPanel({ panelId: "help" })
      },
      { type: "separator" },
      {
        id: "settings.toggle-admin",
        labelKey: "Toggle Admin Mode",
        icon: "shield-lock",
        action: () => this.toggleAdmin({})
      },
      { type: "separator" },
      {
        id: "settings.close",
        labelKey: "Close Settings",
        icon: "x-lg",
        hint: "Alt+F4",
        action: () => window.AppMageWindow?.control?.("close") || window.close?.()
      }
    ]);
  }

  /**
   * Settings' title bar (done after App Center's). Back, the `Section › Page` breadcrumb, the
   * always-visible search and the administrator lock (a native approval, so a human-only control,
   * never a command run). No Apply: every change is saved as it is made.
   */
  titlebarSpec() {
    const shell = () => this.settingsShell;
    const elevated = () => Boolean(shell()?.elevationToken);
    return {
      title: { crumbs: () => shell()?.breadcrumb() || ["Settings"] },
      leading: [{ id: "settings.panel.back", kind: "button", command: "settings.panel.back", icon: "arrow-left", label: "Back", priority: 95,
        hidden: () => !shell()?.panelHistory?.length }],
      center: { id: "settings.search.set", kind: "search", command: "settings.search.set", param: "query", placeholder: "Search settings",
        shortcut: "Ctrl+F", priority: 90, minWidth: 140, maxWidth: 300, value: () => shell()?.searchQuery || "" },
      trailing: [
        { id: "settings.admin", kind: "toggle", humanOnly: true, priority: 80, pressed: elevated,
          icon: () => (elevated() ? "unlock-fill" : "lock-fill"),
          label: () => (elevated() ? "Lock administrator mode" : "Unlock administrator mode"),
          onActivate: () => shell()?.toggleAdmin().catch((error) => this.log.warn("Administrator unlock did not complete", { error: error?.message })) }
      ]
    };
  }

  /** Up/Down/Enter/Escape in the title bar's search box (SettingsSearchHighlight). */
  bindSearchKeys() {
    const input = this.titlebar?.searchItem?.input;
    const shell = this.settingsShell;
    if (!input || !shell?.searchHighlight) return;
    shell.searchHighlight.bindInput(input, {
      // The title bar sends the query a moment after typing stops; act on what the box shows now.
      sync: () => { if (input.value !== shell.searchQuery) shell.filterPanels(input.value); },
      open: (id) => this.openPanel(id),
      clear: () => {
        input.value = "";
        shell.filterPanels("");
        this.titlebar.sync();
        this.titlebar.closeSearch?.(false);
        input.blur();
        shell.element?.querySelector(".settings-content")?.focus?.();
      }
    });
  }

  async openPanel(panelId) {
    const shell = this.settingsShell;
    if (!/^[a-z][a-z0-9-]{0,127}$/u.test(panelId)) throw Object.assign(new Error("Settings panel ID is invalid"), { code: "INVALID_PANEL_ID" });
    const panel = shell?.panelsMetadata?.find(item => item.id === panelId);
    if (!panel || !shell.isPanelVisible(panel)) throw Object.assign(new Error("Settings panel is not currently available"), { code: "PANEL_NOT_FOUND" });
    const previousLoadId = shell._settingsLoadId;
    shell.openPanel(panelId);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const state = shell.panelLoadState;
      if (shell._settingsLoadId > previousLoadId && shell.activeTab !== panelId) {
        throw Object.assign(new Error("Settings panel selection changed during execution"), { code: "STALE_TARGET" });
      }
      if (state?.loadId > previousLoadId && state.panelId === panelId && state.phase !== "loading") {
        if (state.phase === "failed") throw Object.assign(new Error("Settings panel failed to load"), { code: "PANEL_LOAD_FAILED" });
        if (["ready", "locked"].includes(state.phase)) {
          return { panelId, loadId: state.loadId, phase: state.phase };
        }
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Object.assign(new Error("Settings panel did not become ready within five seconds"), { code: "TARGET_NOT_READY" });
  }

  verifyPanel(panelId, result) {
    const shell = this.settingsShell;
    const state = shell?.panelLoadState;
    return { passed: Boolean(result && state?.panelId === panelId && state.loadId === result.loadId
      && state.phase === result.phase && ["ready", "locked"].includes(state.phase) && shell.activeTab === panelId),
      panelId: state?.panelId || null, phase: state?.phase || "not-ready" };
  }

  onLanguageChanged(language, dir) {
    super.onLanguageChanged?.(language, dir);
    this.settingsShell?.onLanguageChanged?.(language, dir);
  }

  destroy() {
    this.settingsShell?.destroy?.();
    this._stateListeners?.clear();
    super.destroy();
  }
}

export default OsSettingsApp;
