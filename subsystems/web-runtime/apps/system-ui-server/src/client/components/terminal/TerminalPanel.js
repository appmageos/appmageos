import { DesktopComponentBase } from "../DesktopComponentBase.js";

export class TerminalPanel extends DesktopComponentBase {
  static styles = `
    .otp-root { inline-size: 100%; block-size: 100%; min-inline-size: 0; min-block-size: 0; display: flex; flex-direction: column; overflow: hidden; background: var(--bs-body-bg); }
    .otp-internal-tabs { flex: 0 0 42px; border-block-end: 1px solid var(--bs-border-color-translucent); display: flex; }
    .otp-internal-tabs:empty { display: none; }
    .otp-surface { flex: 1 1 auto; block-size: 100%; min-block-size: 0; min-inline-size: 0; overflow: hidden; background: var(--os-surface-0); }
    .otp-search { position: absolute; inset-block-start: 8px; inset-inline-end: 12px; z-index: var(--os-z-raised); display: flex; gap: 4px; align-items: center; padding: 5px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-md); box-shadow: var(--os-shadow-md); background: var(--bs-body-bg); }
    .otp-search[hidden] { display: none; }
    .otp-search input { inline-size: min(260px, 45vw); min-block-size: 32px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); padding-inline: 8px; background: var(--bs-body-bg); color: var(--bs-body-color); }
    .otp-search button { inline-size: 32px; block-size: 32px; border: 0; border-radius: var(--os-radius-sm); background: transparent; color: var(--bs-body-color); }
    .otp-stage { position: relative; flex: 1 1 auto; display: flex; min-block-size: 0; min-inline-size: 0; }
  `;

  constructor(config) {
    super(config);
    this.sessions = [];
    this.activeId = null;
    this.settings = null;
    this.profiles = [];
    this.surfaceComponent = null;
    this.closingTabs = new Set();
    this.applyStyles();
  }

  async initialize() {
    this.container = this.el("section", "otp-root");
    this.internalTabsHost = this.el("div", "otp-internal-tabs");
    this.stage = this.el("div", "otp-stage");
    this.surfaceHost = this.el("div", "otp-surface");
    this.searchBar = this.createSearchBar();
    this.stage.append(this.surfaceHost, this.searchBar);
    this.container.append(this.internalTabsHost, this.stage);

    // Settings and profiles load while the surface (and its renderer) mounts, not after it.
    const settingsReady = Promise.all([this.rpc("TerminalRpc.getSettings"), this.rpc("TerminalRpc.listProfiles")]);
    settingsReady.catch(() => {});
    this.surfaceComponent = await this.createManagedComponent("terminal/TerminalSurface", this.surfaceHost, {
      instanceId: `${this.config.instanceId}-surface`
    });
    this.surfaceComponent.on("titleChanged", ({ title }) => this.updateActiveTitle(title));
    // The server reads titles for every session, so a background tab's
    // spinner (Claude Code, Codex) keeps moving where it is actually useful.
    this._titleHandler = ({ sessionId, title } = {}) => this.updateSessionTitle(sessionId, title);
    this.appClient?.socket?.on?.("terminal:title", this._titleHandler);
    this.surfaceComponent.on("exit", event => this.handleSessionExit(event));
    this.surfaceComponent.on("zoomChanged", ({ steps }) => this.keepZoom(steps));

    [this.settings, this.profiles] = await settingsReady;
    
    if (this.config.app) {
      this.config.app.setTabsOrientation(this.settings.tabsOrientation || "horizontal");
    }
    
    await this.restoreOrCreate();
    await super.initialize();
  }

  createSearchBar() {
    const bar = this.el("div", "otp-search");
    bar.hidden = true;
    bar.setAttribute("role", "search");
    this.searchInput = this.el("input");
    this.searchInput.type = "search";
    this.searchInput.placeholder = this.t("Find in terminal");
    this.searchInput.setAttribute("aria-label", this.t("Find in terminal"));
    const previous = this.button("", '<i class="bi bi-arrow-up" aria-hidden="true"></i>', () => this.findPrevious());
    previous.setAttribute("aria-label", this.t("Previous match"));
    const next = this.button("", '<i class="bi bi-arrow-down" aria-hidden="true"></i>', () => this.findNext());
    next.setAttribute("aria-label", this.t("Next match"));
    const close = this.button("", '<i class="bi bi-x-lg" aria-hidden="true"></i>', () => this.toggleSearch(false));
    close.setAttribute("aria-label", this.t("Close search"));
    this.searchInput.addEventListener("input", () => this.findNext());
    this.searchInput.addEventListener("keydown", event => {
      if (event.key === "Enter") event.shiftKey ? this.findPrevious() : this.findNext();
      if (event.key === "Escape") this.toggleSearch(false);
    });
    bar.append(this.searchInput, previous, next, close);
    return bar;
  }

  /**
   * Embedded use (the Text Editor drawer): the panel creates exactly one session of its OWN, never lists, adopts or
   * restores the Terminal app's sessions, and never writes the Terminal app's saved tab order or selected tab.
   */
  get embedded() {
    return this.config?.embedded === true;
  }

  // Both initial and subsequent launcher tabs use a single explicit intent.
  async openLaunchTab(tab) {
    if (!tab) return this.newTab();
    const intent = JSON.parse(tab);
    if (intent && Object.keys(intent).length === 1) {
      const { box, command, cwd } = intent;
      if (typeof box?.id === "string" && box.id) return this.newTab({ box });
      if (typeof command === "string" && command) return this.newTab({ command });
      if (typeof cwd === "string" && cwd.startsWith("/") && cwd.length <= 4096 && !cwd.includes("\0")) return this.newTab({ cwd });
    }
    throw new Error("Invalid Terminal tab request");
  }

  async restoreOrCreate() {
    await this.surfaceComponent.prepare(this.settings);
    if (this.embedded) {
      // an embedding window may give its shell a launch folder (config.cwd); without one the service default applies. This is
      // the launch folder only, the shell never follows later folder changes. Only an absolute, bounded path is forwarded.
      const cwd = this.config.cwd;
      const launch = typeof cwd === "string" && cwd.startsWith("/") && cwd.length <= 4096 && !cwd.includes("\0") ? { cwd } : {};
      await this.newTab(launch);
      return;
    }
    const startupIntent = this.config.startupIntent || this.launchParameter("startup") || "default";

    // A Box, command or folder comes only with the server's launch intent, never from the address.
    if (this.launchIntent.tab) return this.openLaunchTab(this.launchIntent.tab);

    if (startupIntent !== "new") {
      // the saved selection is matched by restore identity, never by position
      const [saved, live] = await Promise.all([
        this.rpc("TerminalRpc.getRestoreState").catch(() => null),
        this.rpc("TerminalRpc.listSessions")
      ]);
      const pickActive = list => list.find(item => saved?.activeRestoreKey && item.restoreKey === saved.activeRestoreKey) || list[0];
      if (live.length) {
        this.sessions = live;
        this.activeId = pickActive(live).id;
        await this.selectTab(this.activeId);
        this.refreshTabs();
        return;
      }
      if (this.settings.restoreLastSession) {
        const restore = saved || await this.rpc("TerminalRpc.getRestoreState");
        for (const descriptor of restore.sessions || []) {
          const session = await this.rpc("TerminalRpc.restoreSession", descriptor);
          this.sessions.push(session);
        }
        if (this.sessions.length) {
          const active = pickActive(this.sessions);
          this.activeId = active.id;
          await this.activateSession(active);
          this.refreshTabs();
          await this.persistOrder();
          return;
        }
      }
    }
    await this.newTab();
  }

  async newTab(options = {}) {
    const sessionOptions = {
      profile: options.profile || this.settings.defaultProfile,
      // an embedded panel's shell lives and dies with its window; the user's keep-until-logout is the Terminal app's behavior
      closeBehavior: this.embedded ? "terminate-on-close" : this.settings.closeBehavior,
      cols: 80,
      rows: 24
    };
    if (options.cwd) sessionOptions.cwd = options.cwd;
    if (options.box) sessionOptions.box = options.box;
    if (options.command) sessionOptions.command = options.command;
    await this.surfaceComponent.prepare(this.settings);
    const session = await this.rpc("TerminalRpc.createSession", sessionOptions);
    if (!this.embedded) return this._finishNewTab(session);
    // Embedded: the exact id is tracked the moment it exists. Whatever happens next (the owner was destroyed while the create was
    // pending, attach or connect fails) the shell is retired by that id, and a failed retirement is reported on the error,
    // never silently claimed as cleaned up.
    (this.ownedSessionIds ||= new Set()).add(session.id);
    try {
      if (this._destroyed) throw Object.assign(new Error("The embedded terminal was closed while its shell was starting"), { code: "PANEL_DESTROYED" });
      return await this._finishNewTab(session);
    } catch (error) {
      const index = this.sessions.indexOf(session);
      if (index >= 0) this.sessions.splice(index, 1);
      if (this.activeId === session.id) this.activeId = this.sessions[0]?.id ?? null;
      error.cleanup = await this._retireOwnedSession(session.id);
      throw error;
    }
  }

  async _finishNewTab(session) {
    const attached = await this.rpc("TerminalRpc.attachSession", { sessionId: session.id });
    if (this.embedded && this._destroyed) throw Object.assign(new Error("The embedded terminal was closed while its shell was starting"), { code: "PANEL_DESTROYED" });
    Object.assign(session, attached);
    this.sessions.push(session);
    this.activeId = session.id;
    this.refreshTabs();
    await this.surfaceComponent.connect(session, this.settings);
    if (this.embedded && this._destroyed) throw Object.assign(new Error("The embedded terminal was closed while its shell was starting"), { code: "PANEL_DESTROYED" });
    await this.persistOrder();
    this.emit("sessionsChanged", this.getState());
    return session;
  }

  /**
   * Close one of this embedded panel's own sessions by exact id and return an honest receipt. A resolved RPC is not a close: only
   * `success: true` is. A successful close says the SESSION is gone; the helper-observed shell state and the unverified
   * descendants are carried through unchanged, never rewritten as "everything ended".
   */
  async _retireOwnedSession(id) {
    let outcome;
    try {
      // The window's own close has already asked about a running program (OsAppShellBase.runningPrograms).
      const result = await this.rpc("TerminalRpc.closeSession", { sessionId: id, endProgram: true });
      if (result?.success === true) {
        this.ownedSessionIds?.delete(id);
        const shell = result.shell && typeof result.shell === "object" ? { state: String(result.shell.state || "unknown").slice(0, 24), reason: typeof result.shell.reason === "string" ? result.shell.reason.slice(0, 40) : undefined } : { state: "unknown" };
        outcome = { ok: true, sessionId: id, sessionClosed: true, shell, descendants: "not-verified" };   // whatever the service says, a closed session never proves descendant jobs ended
      } else {
        outcome = { ok: false, sessionId: id, code: "CLOSE_NOT_CONFIRMED" };
      }
    } catch (error) {
      outcome = { ok: false, sessionId: id, code: String(error?.code || "CLOSE_FAILED").slice(0, 40) };
    }
    (this.cleanupOutcomes ||= []).push(outcome);
    if (this.cleanupOutcomes.length > 32) this.cleanupOutcomes.shift();
    if (!outcome.ok) this.log?.warn?.(`Embedded terminal session could not be closed (${outcome.code}); it stays tracked for a retry`);
    return outcome;
  }

  async selectTab(id, { focusTab = false } = {}) {
    if (id === this.activeId && this.surfaceComponent.session?.id === id) return;
    const session = this.sessions.find(item => item.id === id);
    if (!session) return;
    this.activeId = id;
    this.refreshTabs();
    await this.activateSession(session);
    await this.persistOrder();
    if (focusTab && this.config.app) this.config.app.focusActive(); else this.surfaceComponent.focus();
    this.emit("activeSessionChanged", this.publicSession(session));
  }

  async selectRelativeTab(offset) {
    if (this.sessions.length < 2) return;
    const current = this.sessions.findIndex(item => item.id === this.activeId);
    const next = (Math.max(0, current) + Number(offset || 0) + this.sessions.length) % this.sessions.length;
    await this.selectTab(this.sessions[next].id);
  }

  async selectTabAt(index) {
    if (!this.sessions.length) return;
    const resolved = index < 0 ? this.sessions.length - 1 : Math.min(index, this.sessions.length - 1);
    await this.selectTab(this.sessions[resolved].id);
  }

  async activateSession(session) {
    const attached = await this.rpc("TerminalRpc.attachSession", { sessionId: session.id });
    Object.assign(session, attached);
    await this.surfaceComponent.connect(session, this.settings);
  }

  handleSessionExit({ sessionId, exitCode }) {
    const session = this.sessions.find(item => item.id === sessionId);
    if (!session) return;
    // Keep the exit message visible until explicitly dismissed. A local
    // prompt must never take the place of an exited Box in the same tab.
    if (session.boxId) {
      session.exited = true;
      session.exitCode = exitCode;
      this.emit("sessionsChanged", this.getState());
      return;
    }
    return this.closeTab(sessionId, { endProgram: true });
  }

  /** The live sessions of this panel, by id. */
  liveSessionIds() {
    const ended = new Set(this.sessions.filter(item => item.exited).map(item => item.id));
    return [...new Set([...(this.ownedSessionIds || []), ...this.sessions.map(item => item.id)])].filter(id => !ended.has(id));
  }

  /** Closes a tab. While a program runs in it this fails with PROGRAM_RUNNING; `endProgram` ends that too. */
  async closeTab(id = this.activeId, { endProgram = false } = {}) {
    if (!id || this.closingTabs.has(id)) return;
    this.closingTabs.add(id);
    const index = this.sessions.findIndex(item => item.id === id);
    if (index < 0) { this.closingTabs.delete(id); return; }
    try {
      const closed = await this.rpc("TerminalRpc.closeSession", { sessionId: id, ...(endProgram ? { endProgram: true } : {}) });
      if (closed?.code === "PROGRAM_RUNNING") throw Object.assign(new Error("A program is running in this tab"), { code: closed.code, program: closed.program });
      // what the close actually established, kept apart from "the tab is gone": shell exit as observed by the helper, and
      // descendants never verified (a SIGHUP-ignoring job legitimately outlives its tab)
      this.lastClose = { sessionId: id, shell: closed?.shell || { state: "unknown" }, descendants: "not-verified" };
      const currentIndex = this.sessions.findIndex(item => item.id === id);
      if (currentIndex < 0) return;
      this.sessions.splice(currentIndex, 1);
      if (!this.sessions.length) {
        await this.newTab();
        return;
      }
      const next = this.sessions[Math.min(currentIndex, this.sessions.length - 1)];
      if (id === this.activeId) {
        this.activeId = null;
        await this.selectTab(next.id);
      } else {
        this.refreshTabs();
        await this.persistOrder();
      }
      this.emit("sessionsChanged", this.getState());
    } finally {
      this.closingTabs.delete(id);
    }
  }

  refreshTabs() {
    if (this.config.app) {
      const displayTabs = this.sessions.map(s => ({
        id: s.id,
        title: s.title || this.t("Shell"),
        icon: false
      }));
      this.config.app.setTabs(displayTabs, this.activeId);
    }
  }

  updateActiveTitle(title) {
    this.updateSessionTitle(this.activeId, title);
  }

  // The server already records the title (saved at most every 5 s), so no
  // RPC per change: spinners would otherwise write state many times a second.
  updateSessionTitle(sessionId, title) {
    const session = this.sessions.find(item => item.id === sessionId);
    const nextTitle = String(title || "").trim().slice(0, 256);
    if (!session || session.titleLocked || !nextTitle || session.title === nextTitle) return;
    session.title = nextTitle;
    this.refreshTabs();
    if (session.id === this.activeId) this.emit("activeTitleChanged", { id: session.id, title: nextTitle });
  }

  async renameTab(id = this.activeId, currentTitle = "") {
    const session = this.sessions.find(item => item.id === id);
    if (!session) return;
    const title = await this.promptDialog(this.t("Enter a tab name"),{title:this.t("Rename tab"),defaultValue:currentTitle||session.title});
    if (!title?.trim()) return;
    await this.setTabTitle(id, title);
  }

  /** Non-interactive rename (the prompt above and the Terminal feature contract both end here). */
  async setTabTitle(id, title) {
    const session = this.sessions.find(item => item.id === id);
    if (!session) return null;
    const updated = await this.rpc("TerminalRpc.setSessionTitle", { sessionId: id, title: String(title).trim(), locked: true });
    Object.assign(session, updated);
    this.refreshTabs();
    await this.persistOrder();
    this.emit("sessionsChanged", this.getState());
    if (id === this.activeId) this.emit("activeTitleChanged", { id, title: session.title });
    return session;
  }

  async resetTabTitle(id = this.activeId) {
    const session = this.sessions.find(item => item.id === id);
    if (!session) return;
    const updated = await this.rpc("TerminalRpc.setSessionTitle", { sessionId: id, title: null, locked: false });
    Object.assign(session, updated);
    this.refreshTabs();
    await this.persistOrder();
    this.emit("sessionsChanged", this.getState());
    if (id === this.activeId) this.emit("activeTitleChanged", { id, title: session.title });
  }

  /**
   * Persist tab order and the active tab for restore. Most callers are best effort, but the outcome is always recorded
   * (`orderPersisted` in the safe state) and a strict caller gets the failure instead of a silent success.
   */
  async persistOrder({ strict = false } = {}) {
    // the saved order and selected tab belong to the Terminal app: an embedded panel never writes them
    if (this.embedded) return (this.orderPersistence = { ok: true, at: Date.now(), count: this.sessions.length, embedded: true });
    const sessionIds = this.sessions.map(item => item.id);
    try {
      const saved = await this.rpc("TerminalRpc.saveRestoreOrder", { sessionIds, activeSessionId: this.activeId });
      // a resolved RPC is not enough: the backend must report exactly the order and selection that were sent
      const accepted = Array.isArray(saved?.sessionIds) ? saved.sessionIds : null;
      const sentSet = new Set(sessionIds);
      const matches = saved?.success === true && accepted && sessionIds.every((id, index) => accepted.filter(item => sentSet.has(item))[index] === id)
        && (saved.activeSessionId ?? null) === (this.activeId ?? null);
      if (!matches) throw Object.assign(new Error("The backend did not confirm the saved order"), { code: "ORDER_NOT_CONFIRMED" });
      this.orderPersistence = { ok: true, at: Date.now(), count: sessionIds.length };
    } catch (error) {
      this.orderPersistence = { ok: false, at: Date.now(), count: sessionIds.length, code: error?.code || "PERSIST_FAILED" };
      if (strict) throw Object.assign(new Error("The tab order could not be saved"), { code: "PERSISTENCE_FAILED", cause: error });
    }
    return this.orderPersistence;
  }

  /** Move one tab to a new position (the human drag and the agent command both end here) and persist the order. */
  async moveTab(id, toIndex) {
    const from = this.sessions.findIndex(item => item.id === id);
    if (from < 0 || toIndex < 0 || toIndex >= this.sessions.length) return false;
    if (from !== toIndex) {
      const previous = this.sessions.slice();
      const [moved] = this.sessions.splice(from, 1);
      this.sessions.splice(toIndex, 0, moved);
      this.refreshTabs();
      try {
        await this.persistOrder({ strict: true });
      } catch (error) {
        // never leave the strip, the panel and the saved order disagreeing: put the previous order back everywhere
        this.sessions = previous;
        this.refreshTabs();
        this.emit("sessionsChanged", this.getState());
        throw error;
      }
      this.emit("sessionsChanged", this.getState());
    }
    return true;
  }

  /** Raw bytes to one owned shell: admission only, never output. */
  async sendInput(sessionId, data) {
    return this.rpc("TerminalRpc.writeInput", { sessionId, data });
  }

  toggleSearch(show = this.searchBar.hidden) {
    this.searchBar.hidden = !show;
    if (show) { this.searchInput.focus(); this.searchInput.select(); } else this.surfaceComponent.focus();
    this.emit("searchChanged", { open: show });
  }

  /** Somebody is in the find bar: its field or one of its buttons has the keyboard. */
  isSearching() { return !this.searchBar.hidden && this.searchBar.contains(document.activeElement); }

  openTabSearch() {
    if (this.config.app) {
      this.config.app.openTabSearch();
    }
  }

  findNext() { if (this.searchInput.value) this.surfaceComponent.findNext(this.searchInput.value, { incremental: true }); }
  findPrevious() { if (this.searchInput.value) this.surfaceComponent.findPrevious(this.searchInput.value); }
  clear() { this.surfaceComponent.clear(); }
  copy() { return this.surfaceComponent.copySelection(); }
  paste() { return this.surfaceComponent.pasteClipboard(); }
  zoom(direction) { return this.surfaceComponent.zoom(direction); }
  fontSize() { return this.surfaceComponent.fontSize(); }
  focus() { this.surfaceComponent.focus(); }
  /** Event/state consumers never receive attach or stream tokens or backlog output: only these fields leave the panel. */
  publicSession(session) {
    return session ? { id: session.id, title: session.title, titleLocked: session.titleLocked === true, profile: session.profile } : session;
  }

  getState() { return { sessions: this.sessions.map(session => this.publicSession(session)), activeId: this.activeId, settings: { ...this.settings }, profiles: [...this.profiles] }; }

  /**
   * Bounded projection for the Feature contract. Session records carry attachment/stream tokens and backlog output, so they must
   * never be exposed as state: only these explicitly listed fields leave the panel.
   */
  getSafeState() {
    const text = (value, max) => (typeof value === "string" ? value.slice(0, max) : null);
    const settings = this.settings || {};
    return {
      ready: Boolean(this.surfaceComponent?.terminal) && !this._destroyed,
      sessions: this.sessions.slice(0, 64).map((session, index) => ({
        id: String(session.id), index, active: session.id === this.activeId,
        title: text(session.title, 256) ?? "", titleLocked: session.titleLocked === true, profile: text(session.profile, 64),
        // a tab whose program has ended takes no input; a Box tab stays open like that until it is closed
        ...(session.exited === true ? { exited: true } : {}), ...(session.boxId ? { box: text(session.boxId, 64) } : {})
      })),
      activeSessionId: this.activeId == null ? null : String(this.activeId),
      orderPersisted: this.orderPersistence ? this.orderPersistence.ok === true : true,
      settings: {
        closeBehavior: text(settings.closeBehavior, 32), renderer: text(settings.renderer, 16), tabsOrientation: text(settings.tabsOrientation, 16),
        defaultProfile: text(settings.defaultProfile, 64), restoreLastSession: settings.restoreLastSession === true
      },
      profiles: this.profiles.slice(0, 32).map(profile => ({ id: String(profile.id).slice(0, 64), label: String(profile.label ?? profile.id).slice(0, 64) })),
      renderer: this.surfaceComponent?.getRendererState?.() ?? { requested: text(settings.renderer, 16), active: null, fallback: "terminal not created yet" },
      searchOpen: this.searchBar ? !this.searchBar.hidden : false
    };
  }

  /** Search the active session's scrollback. Returns true when a match was found (and selected). */
  find(query, direction = "next") {
    if (!query) return false;
    const found = direction === "previous" ? this.surfaceComponent.findPrevious(query) : this.surfaceComponent.findNext(query, { incremental: false });
    return found === true;
  }
  hasSelection() { return this.surfaceComponent.hasSelection(); }
  scrollbackLines() { return this.surfaceComponent.scrollbackLines(); }

  /** The size belongs to the profile of the tab. It is saved once the person has stopped changing it. */
  keepZoom(steps) {
    const profile = this.surfaceComponent.session?.profile;
    if (!profile) return;
    this.settings = { ...this.settings, textZoom: { ...this.settings?.textZoom, [profile]: steps } };
    (this.unsavedZoom ||= new Map()).set(profile, steps);
    clearTimeout(this._zoomTimer);
    this._zoomTimer = setTimeout(() => this.saveZoom(), 500);
  }

  async saveZoom() {
    clearTimeout(this._zoomTimer);
    const zooms = [...this.unsavedZoom || []];
    this.unsavedZoom?.clear();
    for (const [profile, steps] of zooms) {
      await this.rpc("TerminalRpc.saveSettings", { textZoom: { profile, steps } })
        .catch(error => this.log.warn("The text size of the terminal could not be saved", error?.message || error));
    }
  }

  async updateSettings(patch) {
    const saved = await this.rpc("TerminalRpc.saveSettings", patch);
    this.settings = { ...saved, textZoom: { ...saved?.textZoom, ...this.settings?.textZoom } }; // this window keeps its sizes
    if (patch.renderer) await this.surfaceComponent?.applyRenderer?.(this.settings.renderer);
    if (patch.tabsOrientation && this.config.app) {
      this.config.app.setTabsOrientation(this.settings.tabsOrientation);
    }
    this.emit("settingsChanged", this.settings);
    return this.settings;
  }

  async render() { return this.container; }

  destroy() {
    if (this._titleHandler) this.appClient?.socket?.off?.("terminal:title", this._titleHandler);
    this._destroyed = true;
    this.saveZoom();
    // an embedded panel closes ITS OWN sessions by exact id (the Terminal app's are never in this list); anything else detaches
    if (this.embedded) {
      // every exact id this panel ever created and has not retired, including one whose create call is still in flight (it is
      // retired by newTab when that call resolves)
      const ids = new Set([...(this.ownedSessionIds || []), ...this.sessions.map(item => item.id)]);
      // destruction stays synchronous; the receipt is kept so a test or a diagnostic can read the outcomes
      this.cleanupReceipt = Promise.all([...ids].map(id => this._retireOwnedSession(id)));
    } else {
      for (const session of this.sessions) this.rpc("TerminalRpc.detachSession", { sessionId: session.id }).catch(() => {});
    }
    this.surfaceComponent?.destroy();
    super.destroy();
  }
}
