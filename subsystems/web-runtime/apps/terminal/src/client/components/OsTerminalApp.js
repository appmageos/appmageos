import { OsAppShellBase, command, contractError, state } from "@appmage/app-sdk";
import { TerminalModel, CLOSE_BEHAVIORS, RENDERERS, TAB_ORIENTATIONS } from "../TerminalModel.js";

// Longer than the slowest contract command, so a settling command can never cause a dropped human action.
const HUMAN_COMMAND_WAIT_MS = 25_000;
const empty = { type: "object", additionalProperties: false };
const sessionId = { type: "string", maxLength: 128 };
const bySession = { type: "object", properties: { sessionId }, required: ["sessionId"], additionalProperties: false };
const profileId = { type: "string", maxLength: 64 };

export class OsTerminalApp extends OsAppShellBase {
  terminalState = state({
    id: "terminal.state", private: "terminal", returns: "others",
    description: "Read the bounded Terminal state: tabs (id, title, locked title, profile, active, exited when its program has ended, box), settings, profiles, the available Linux Boxes (id, name), find-bar visibility. Never includes shell output, input or attachment tokens.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => ({ ...this.model.snapshot(), boxes: (this._boxes || []).slice(0, 64).map(box => ({ id: String(box.id).slice(0, 64), name: String(box.name).slice(0, 64) })) }));

  terminalTabs = state({
    id: "terminal.tabs", returns: "others", private: "terminal", intents: ["how many terminal tabs are open", "which terminal tabs do I have"],
    description: "List tabs whose title contains the query (case-insensitive; empty lists all), at most 64 with id, index, title and active flag. Never includes shell output.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 256 } }, additionalProperties: false },
    subscribe: notify => this.model.subscribe(notify)
  }, input => this.model.searchTabs(input));

  terminalRequest = state({
    id: "terminal.request",
    description: "Read the pending or last clipboard approval request: kind (copy or paste), status awaiting-human, confirming, completed, cancelled, failed or timed-out, and whether its prompt is rendered. Never contains clipboard or selection content.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.requestSnapshot());

  terminalNewTab = command({
    id: "terminal.new-tab", risk: "local-write",
    description: "Open a tab in this window using a local profile, or in a Linux Box given by its exact name or ID (both are in terminal.state).",
    inputSchema: { type: "object", properties: { profile: profileId, box: { type: "string", maxLength: 64 } }, additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => {
          const state = this.model.snapshot();
          return { passed: state.sessions.some(item => item.id === result.sessionId) && state.activeSessionId === result.sessionId, sessionId: result.sessionId, activeSessionId: state.activeSessionId };
        }
  }, input => {
    if (input.box === undefined) return this.model.newTab(input);
    if (input.profile !== undefined) throw contractError("INVALID_COMMAND_INPUT", "Give a Linux Box or a local profile, not both");
    return this.model.newTab({ box: { id: this.model.box(this._boxes || [], input.box).id } });
  });

  terminalTabClose = command({
    id: "terminal.tab.close", risk: "local-write",
    description: "Close exactly one tab by session id. While a program runs in it (anything but a shell at its prompt) this fails with PROGRAM_RUNNING and names it; endProgram: true ends the program too, only when the person asked for that. Closing the last tab opens a fresh shell, as in the human UI. Success means the tab and its PTY session are gone; the result also reports, separately, what the PTY helper observed about the shell it spawned (shell.state exited, still-running or unknown) and that descendant jobs are not verified: programs that ignore hangup legitimately outlive a closed tab.",
    inputSchema: { ...bySession, properties: { sessionId, endProgram: { type: "boolean" } } },
    enabled: () => this.model.ready,
    verify: (input, result) => {
          const state = this.model.snapshot();
          // `passed` is the tab/session scope only; the shell scope is evidence, and descendants are never claimed
          return { passed: !state.sessions.some(item => item.id === input.sessionId) && state.sessions.length === result.remaining, remaining: state.sessions.length, shell: result.shell?.state ?? "unknown", descendants: "not-verified" };
        }
  }, input => this.model.closeTab(input));

  terminalTabSelect = command({
    id: "terminal.tab.select", risk: "local-write", everyday: true,
    description: "Activate one tab, by exact session id or relatively (next/previous).",
    inputSchema: { type: "object", properties: { sessionId, relative: { type: "string", enum: ["next", "previous"] } }, additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (_input, result) => ({ passed: this.model.snapshot().activeSessionId === result.activeSessionId, activeSessionId: this.model.snapshot().activeSessionId })
  }, input => this.model.selectTab(input));

  terminalTabRename = command({
    id: "terminal.tab.rename", risk: "local-write",
    description: "Set an exact tab title (1-256 printable characters); the title becomes locked until reset.",
    inputSchema: { type: "object", properties: { sessionId, title: { type: "string", maxLength: 256 } }, required: ["sessionId", "title"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (input, result) => {
          const tab = this.model.snapshot().sessions.find(item => item.id === input.sessionId);
          return { passed: Boolean(tab) && tab.titleLocked === true && tab.title === result.title, title: tab?.title ?? null };
        }
  }, input => this.model.renameTab(input));

  terminalTabResetTitle = command({
    id: "terminal.tab.reset-title", risk: "destructive",
    description: "Return one renamed tab to its automatic title.",
    inputSchema: bySession,
    enabled: () => this.model.ready && this.model.snapshot().sessions.some(item => item.titleLocked),
    verify: input => {
          const tab = this.model.snapshot().sessions.find(item => item.id === input.sessionId);
          return { passed: Boolean(tab) && tab.titleLocked === false, title: tab?.title ?? null };
        }
  }, input => this.model.resetTabTitle(input));

  terminalScrollbackClear = command({
    id: "terminal.scrollback.clear", risk: "destructive",
    description: "Clear the active tab's scrollback in the terminal view (the shell process is untouched).",
    inputSchema: empty,
    enabled: () => this.model.ready && this.activeTerminalSession() !== null,
    verify: () => ({ passed: this.model.panel.scrollbackLines() === 0, scrollbackLines: this.model.panel.scrollbackLines() })
  }, () => this.model.clearScrollback());

  terminalFindSetOpen = command({
    id: "terminal.find.set-open", risk: "local-write",
    description: "Show or hide the in-terminal find bar to an exact state.",
    inputSchema: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: input => ({ passed: this.model.snapshot().searchOpen === input.open, open: this.model.snapshot().searchOpen })
  }, input => this.model.setSearchOpen(input));

  terminalFind = command({
    id: "terminal.find", risk: "read",
    description: "Search the active tab's scrollback for bounded text. The result says whether a match was found and selected; the text is not stored.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 256 }, direction: { type: "string", enum: ["next", "previous"] } }, required: ["query"], additionalProperties: false },
    enabled: () => this.model.ready && this.activeTerminalSession() !== null,
    verify: (_input, result) => ({ passed: result.found === this.model.panel.hasSelection(), found: result.found, selected: this.model.panel.hasSelection() })
  }, input => this.model.find(input));

  terminalZoom = command({
    id: "terminal.zoom", risk: "local-write", everyday: true, intents: ["make the terminal text larger", "make the terminal text smaller"],
    description: "Make the terminal text one step larger (in) or smaller (out), or the size of the settings again (reset). Kept for the profile of the active tab. Returns the size in pixels; at the largest or smallest size it stays.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["in", "out", "reset"] } }, required: ["direction"], additionalProperties: false },
    enabled: () => this.model.ready,
    verify: (_input, result) => ({ passed: this.model.panel.fontSize() === result.fontSize, fontSize: this.model.panel.fontSize() })
  }, input => this.model.zoom(input));

  terminalSettingsSet = command({
    id: "terminal.settings.set", risk: "local-write",
    description: "Change one or more Terminal settings with exact values: closeBehavior, renderer, tabsOrientation, defaultProfile (a profile id), restoreLastSession.",
    inputSchema: {
          type: "object",
          properties: {
            closeBehavior: { type: "string", enum: CLOSE_BEHAVIORS }, renderer: { type: "string", enum: RENDERERS },
            tabsOrientation: { type: "string", enum: TAB_ORIENTATIONS }, defaultProfile: profileId, restoreLastSession: { type: "boolean" }
          },
          additionalProperties: false
        },
    enabled: () => this.model.ready,
    verify: async (input) => {
          const persisted = await this.model.readPersistedSettings();
          const mismatched = Object.keys(input).filter(key => persisted?.[key] !== input[key]);
          return { passed: mismatched.length === 0, mismatched };
        }
  }, input => this.model.setSettings(input));

  terminalTabMove = command({
    id: "terminal.tab.move", risk: "local-write",
    description: "Move one tab to an exact position (0-based). The human drag of a tab ends in this same command; the new order is persisted for session restore.",
    inputSchema: { type: "object", properties: { sessionId, index: { type: "integer", minimum: 0, maximum: 63 } }, required: ["sessionId", "index"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (input) => {
          const snapshot = this.model.snapshot();
          const found = snapshot.sessions.find(item => item.id === input.sessionId);
          // the new order counts only when the saved restore order was written too
          return { passed: found?.index === input.index && snapshot.orderPersisted !== false, index: found?.index ?? null, orderPersisted: snapshot.orderPersisted !== false };
        }
  }, input => this.model.moveTab(input));

  terminalInputSend = command({
    id: "terminal.input.send", risk: "outward", runsCode: true,
    description: "RUNS TEXT IN A SHELL AS THE USER (arbitrary execution): send printable text, optionally followed by Enter, to one owned tab (the active one by default). Needs confirm:true after the user approves; at most 1024 characters, no control characters. The shell's output is never returned and admission is not success: the result only says the shell accepted the bytes.",
    inputSchema: { type: "object", properties: { sessionId, text: { type: "string", maxLength: 1024 }, enter: { type: "boolean" }, confirm: { type: "boolean" } }, required: ["text", "confirm"], additionalProperties: false },
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: (_input, result) => ({ passed: result.accepted === true && this.model.snapshot().sessions.some(item => item.id === result.sessionId), completion: "not-observed" })
  }, input => this.model.sendInput(input));

  terminalSelectionCopyRequest = command({
    id: "terminal.selection.copy.request", risk: "local-write",
    description: "Ask the user to approve copying the current terminal selection to the clipboard. The user allows or denies in the window; the selection is never returned to you. Verified only that the approval prompt is waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: () => ({ passed: this.model.requestSnapshot().request?.promptOpen === true, completion: "pending-human" })
  }, () => this.model.requestClipboard("copy"));

  terminalClipboardPasteRequest = command({
    id: "terminal.clipboard.paste.request", risk: "local-write",
    description: "Ask the user to approve pasting the clipboard into the active shell. The user allows or denies in the window; the clipboard content is never read by you. Verified only that the approval prompt is waiting; the user sees the outcome in the window, so ask them.",
    inputSchema: empty,
    enabled: () => this.model.ready,
    timeoutMs: 20_000,
    verify: () => ({ passed: this.model.requestSnapshot().request?.promptOpen === true, completion: "pending-human" })
  }, () => this.model.requestClipboard("paste"));

  terminalWindowNew = command({
    id: "terminal.window.new", risk: "local-write", evidence: "event",
    description: "Ask the desktop to open another Terminal window. The new window is a separate target; this command cannot verify it.",
    inputSchema: empty,
    enabled: () => this.model.ready
  }, () => this.model.openWindow());

  activeTerminalSession() { return this.model.snapshot().activeSessionId; }
  static styles = `${OsAppShellBase.styles}
    .ota-workspace { inline-size: 100%; block-size: 100%; overflow: hidden; }
    .ota-error { block-size: 100%; display: grid; place-content: center; justify-items: center; gap: 12px; padding: 24px; text-align: center; color: var(--os-text-primary, var(--bs-body-color)); }
    .ota-error > i { font-size: 2rem; color: var(--bs-warning); }
    .ota-error h1 { margin: 0; font-size: var(--os-text-xl); }
    .ota-error p { max-inline-size: 48rem; margin: 0; color: var(--os-text-secondary, var(--bs-secondary-color)); overflow-wrap: anywhere; }
  `;

  constructor(config) {
    super({
      appId: "org.appmage.Terminal",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      ...config
    });
    this.panel = null;
    this.model = new TerminalModel({ panel: null, isLive: () => Boolean(this.panel) && this.panel === this.model.panel && !this.destroyed, openWindow: () => this.openNewWindow() });
    this.applyStyles("OsTerminalApp-style", this.constructor.styles);
  }

  async initialize() {
    this.createShell();
    const panelHost = this.el("div", "ota-workspace");
    this.workspaceHost.appendChild(panelHost);
    try {
      this.panel = await this.createManagedComponent("terminal/TerminalPanel", panelHost, {
        instanceId: `${this.config.instanceId}-panel`,
        tabsContainer: this.tabsHost,
        app: this,
        startupIntent: new URLSearchParams(location.search).get("startup") || "default"
      });
    } catch (error) {
      this.renderStartupError(panelHost, error);
      await super.initialize();
      return;
    }
    this.model.attachPanel(this.panel);
    // Focus management across all tab switching, new tab creation, window refocus, and workspace clicks
    const focusTerminal = () => {
      requestAnimationFrame(() => {
        this.panel?.focus();
        setTimeout(() => this.panel?.focus(), 50);
      });
    };

    // A click or a return to the window: the find bar keeps the keyboard while somebody writes in it.
    const backToTerminal = () => requestAnimationFrame(() => { if (!this.panel?.isSearching()) focusTerminal(); });

    // Listen to parent app shell events
    this.on("tab-selected", async ({ id }) => {
      await this.executeCommand("terminal.tab.select", { sessionId: String(id) });
      focusTerminal();
    });
    this.on("tabs-reordered", ({ tabs }) => this.syncHumanReorder((tabs || []).map(String)));
    // Clipboard approval prompt for agent requests: shown in this window, answered by the user.
    this.model.showPrompt = kind => this.showClipboardPrompt(kind);
    this.model.hidePrompt = () => this.hideClipboardPrompt();
    this.model.promptRendered = () => Boolean(this.approvalEl?.isConnected);
    this.on("tab-rename-requested", ({ id, title }) => this.promptRename(String(id), title));

    // Listen to app:open-tab events from the socket
    const socket = this.appClient?.rpcClient?.socket || this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._openTabHandler = async ({ appId, windowInstanceId, tab }) => {
        const myWindowId = new URLSearchParams(window.location.search).get("windowInstanceId");
        if (appId === "org.appmage.Terminal" && (windowInstanceId === myWindowId || !windowInstanceId)) {
          await this.panel.openLaunchTab(tab).catch(error => {
            this.log.error("Tab launch failed", error);
            this.tellTabNotOpened();
          });
          focusTerminal();
        }
      };
      socket.on("app:open-tab", this._openTabHandler);
    }

    this.panel.on("sessionsChanged", () => this.refreshMenu());
    this.panel.on("activeSessionChanged", session => {
      this.refreshMenu();
      this.setWindowTitle(session?.title || "Terminal");
      focusTerminal();
    });
    this.panel.on("activeTitleChanged", ({ title }) => this.setWindowTitle(title));
    this.panel.on("settingsChanged", settings => {
      this.setTabsOrientation(settings.tabsOrientation);
      this.refreshMenu();
    });
    this.setTabsOrientation(this.panel.getState().settings.tabsOrientation);
    this._refreshBoxes = async () => {
      const version = this._boxRequest = (this._boxRequest || 0) + 1;
      const boxes = await this.rpc("MachinesComponentRpc.listBoxes", {}).catch(() => []);
      if (this._boxRequest !== version || this.destroyed) return;
      this._boxes = Array.isArray(boxes) ? boxes.filter(box => !box.pending && ["ubuntu", "arch"].includes(box.profile)) : [];
      this.refreshMenu();
      this.model.notify();
    };
    socket?.on("boxes-changed", this._refreshBoxes);
    this._refreshBoxes();
    this.addTabButton?.setAttribute("aria-haspopup", "menu");
    this.enableAddTab(() => this.openAnchoredMenu(this.addTabButton, [
      { labelKey: "Local terminal", icon: "terminal", action: async () => {
        await this.executeCommand("terminal.new-tab", {});
        focusTerminal();
      } },
      ...(this._boxes?.length ? [{ labelKey: "Boxes", items: this._boxes.map(box => ({
        label: box.name, icon: box.icon || "box-seam", hint: box.profile === box.name ? "" : box.profile,
        action: () => this.executeCommand("terminal.new-tab", { box: box.id })
      })) }] : []),
      { type: "separator" },
      { label: this.t("Machines") + " · " + this.t("Boxes"), icon: "gear",
        action: () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Machines", tab: "boxes" }) }
    ]), { openTab: async () => {
      await this.executeCommand("terminal.new-tab", {});
      focusTerminal();
    } });
    this.refreshMenu();
    this.registerHotkeys();

    // Focus the active terminal on first open, window focus, visibility change, and workspace click
    this._onWindowFocus = backToTerminal;
    window.addEventListener("focus", this._onWindowFocus);
    window.addEventListener("pageshow", this._onWindowFocus);
    window.addEventListener("desktop-window-focused", this._onWindowFocus);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) backToTerminal();
    });
    this.workspaceHost.addEventListener("pointerdown", backToTerminal);
    this.workspaceHost.addEventListener("click", backToTerminal);

    await super.initialize();
    focusTerminal();
  }

  /**
   * Run a Terminal command through the shared contract executor for a human action. Human actions are serialized in arrival order
   *: the contract runs one command at a time, so a click or key that lands while another command is still settling waits
   * its turn instead of being dropped after a short retry window. Failures are logged and return null, never thrown.
   */
  executeCommand(id, input = {}) {
    const turn = (this._humanQueue || Promise.resolve()).then(() => this.executeCommandNow(id, input));
    this._humanQueue = turn.catch(() => null);
    return turn;
  }

  async executeCommandNow(id, input) {
    const deadline = Date.now() + HUMAN_COMMAND_WAIT_MS;
    for (;;) {
      if (this.destroyed) return null;
      try { return await this.applicationContract.execute(id, input); }
      catch (error) {
        if (error.code === "COMMAND_BUSY" && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 25)); continue; }
        this.log.warn("Terminal command failed", { commandId: id, code: error.code, message: error.message });
        if (id === "terminal.new-tab") this.tellTabNotOpened();
        return null;
      }
    }
  }

  /** Not waited for: what the person does next must not stand behind this dialog. */
  tellTabNotOpened() {
    if (!this.destroyed) this.alertDialog?.(this.t("The tab could not be opened. Try again."), { title: this.t("Terminal"), severity: "error", icon: "error" })?.catch?.(() => {});
  }

  /** A drag in the shared tab strip already reordered the strip: bring the panel (and the persisted order) in line through the SAME command an agent uses. */
  async syncHumanReorder(order) {
    try {
      for (let index = 0; index < order.length; index++) {
        const current = this.panel?.getSafeState().sessions.map(item => item.id) || [];
        if (current[index] !== order[index] && current.includes(order[index])) await this.executeCommand("terminal.tab.move", { sessionId: order[index], index });
      }
    } finally {
      // whatever happened, the shared strip is redrawn from the panel's order so a refused or failed move cannot leave them apart
      this.panel?.refreshTabs?.();
    }
  }

  showClipboardPrompt(kind) {
    this.hideClipboardPrompt();
    const overlay = this.el("div", "ota-approval");
    Object.assign(overlay.style, { position: "absolute", inset: "0", zIndex: "50", display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,.45)" });
    const box = this.el("div", "ota-approval-box");
    Object.assign(box.style, { background: "var(--os-surface, #222)", color: "var(--os-text, #eee)", padding: "16px 20px", borderRadius: "10px", maxWidth: "360px", boxShadow: "0 8px 30px rgba(0,0,0,.5)" });
    const message = this.el("p", "ota-approval-text");
    message.textContent = kind === "copy"
      ? this.t("An assistant asks to copy the selected terminal text to your clipboard. It never sees the text.")
      : this.t("An assistant asks to paste your clipboard into the shell. It never sees the clipboard.");
    const row = this.el("div", "ota-approval-actions");
    Object.assign(row.style, { display: "flex", gap: "8px", justifyContent: "flex-end" });
    const deny = this.el("button", "os-btn os-btn-secondary ota-deny");
    deny.textContent = this.t("Deny");
    deny.addEventListener("click", () => this.model.resolveRequest(false));
    const allow = this.el("button", "os-btn os-btn-primary ota-allow");
    allow.textContent = this.t("Allow");
    allow.addEventListener("click", () => this.model.resolveRequest(true));
    row.append(deny, allow);
    box.append(message, row);
    overlay.append(box);
    this.workspaceHost.append(overlay);
    this.approvalEl = overlay;
  }

  hideClipboardPrompt() {
    this.approvalEl?.remove();
    this.approvalEl = null;
  }

  /** The interactive half of rename: ask for a title, then run the SAME command an agent uses. */
  async promptRename(sessionId = this.panel?.getSafeState().activeSessionId, currentTitle = "") {
    const tab = this.panel?.getSafeState().sessions.find(item => item.id === sessionId);
    if (!tab) return;
    const title = await this.panel.promptDialog(this.t("Enter a tab name"), { title: this.t("Rename tab"), defaultValue: currentTitle || tab.title });
    if (title?.trim()) await this.executeCommand("terminal.tab.rename", { sessionId, title: title.trim() });
  }

  renderStartupError(host, error) {
    this.log.error("Terminal could not start", { message: error?.message });
    host.replaceChildren();
    const errorView = this.el("section", "ota-error");
    errorView.setAttribute("role", "alert");
    errorView.append(
      this.el("i", "bi bi-exclamation-triangle"),
      this.el("h1", "", this.t("Terminal could not start")),
      this.el("p", "", this.t("An unexpected terminal error occurred.")),
      this.button("btn btn-primary", this.t("Retry"), () => location.reload())
    );
    host.appendChild(errorView);
  }

  registerHotkeys() {
    this.registerHotkey("new-window", { key: "n", ctrlKey: true, shiftKey: true }, this.t("Open a new terminal window"), () => this.openNewWindow());
    this.registerHotkey("rename-tab", { key: "r", ctrlKey: true, shiftKey: true }, this.t("Rename the active terminal tab"), () => this.promptRename());
    this.registerHotkey("find", { key: "f", ctrlKey: true, shiftKey: true }, this.t("Find in terminal"), () => this.executeCommand("terminal.find.set-open", { open: true }));
    this.registerHotkey("search-tabs", { key: "a", ctrlKey: true, shiftKey: true }, this.t("Search terminal tabs"), () => this.panel.openTabSearch());
    this.registerHotkey("copy", { key: "c", ctrlKey: true, shiftKey: true }, this.t("Copy terminal selection"), () => this.panel.copy());
    this.registerHotkey("paste", { key: "v", ctrlKey: true, shiftKey: true }, this.t("Paste into terminal"), () => this.panel.paste());
    this.registerHotkey("clear", { key: "k", ctrlKey: true, shiftKey: true }, this.t("Clear terminal scrollback"), () => this.executeCommand("terminal.scrollback.clear", {}));
    for (let index = 0; index < 9; index += 1) {
      this.registerHotkey(`select-tab-${index + 1}`, { key: String(index + 1), altKey: true }, this.t("Select terminal tab"), () => this.selectTabAt(index));
    }
  }

  /** Every terminal of this window; the shared close question looks at what runs in them. */
  terminalPanels() { return this.panel ? [this.panel] : []; }

  /** The person closes a tab (its button, the menus, Ctrl+Shift+W, Delete): asks when a program runs in it. */
  closeTab(id) {
    const key = String(id ?? "");
    const closing = (this._closingTabs ||= new Map());
    if (!closing.has(key)) closing.set(key, this._askAndCloseTab(key).finally(() => closing.delete(key)));
    return closing.get(key);
  }

  /** For the Assistant's close of several tabs: a running program is refused as in terminal.tab.close, nobody is waited for. */
  async closeTabUnattended(id) { await this.model.closeTab({ sessionId: String(id) }); return true; }

  async _askAndCloseTab(id) {
    if (!this.panel?.sessions.some(item => item.id === id)) return false;
    const answer = await this.unsavedGuard.confirmTerminalTab(id);
    if (!answer) return false;
    // The program may have ended, and its tab with it, while the question was open.
    // Waits until it is closed, so closing several tabs goes on only then.
    if (!this.panel?.sessions.some(item => item.id === id)) return true;
    try { await this.executeCommand("terminal.tab.close", { sessionId: id, ...(answer === "end" ? { endProgram: true } : {}) }); }
    catch (error) {
      // A program started just after nothing was running: ask about it too.
      if (error.code === "PROGRAM_RUNNING") return this._askAndCloseTab(id);
      throw error;
    }
    return true;
  }

  activeSessionId() { return this.panel?.getSafeState().activeSessionId ?? ""; }

  selectTabAt(index) {
    const sessions = this.panel?.getSafeState().sessions || [];
    const target = sessions[index < 0 ? sessions.length - 1 : Math.min(index, sessions.length - 1)];
    return target ? this.executeCommand("terminal.tab.select", { sessionId: target.id }) : null;
  }

  openNewWindow() {
    return this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Terminal", startupIntent: "new" });
  }

  refreshMenu() {
    const state = this.panel?.getSafeState() || { sessions: [], settings: {}, profiles: [], activeSessionId: null };
    const settings = state.settings || {};
    const profiles = state.profiles || [];
    const active = state.sessions.find(session => session.id === state.activeSessionId);
    const activeInput = () => ({ sessionId: this.activeSessionId() });
    const setting = patch => ({ commandId: "terminal.settings.set", commandInput: patch });
    this.setMenuModel([
      { id: "terminal.new-tab.menu", labelKey: "New Tab", icon: "plus-lg", hint: "Ctrl+Shift+T", commandId: "terminal.new-tab", commandInput: {} },
      {
        type: "submenu", labelKey: "New tab with profile", icon: "terminal", children: profiles.map(profile => ({
          label: profile.label,
          hint: profile.id === settings.defaultProfile ? "✓" : "",
          commandId: "terminal.new-tab", commandInput: { profile: profile.id }
        }))
      },
      ...(this._boxes?.length ? [{ type: "submenu", labelKey: "Boxes", children: this._boxes.map(box => ({
        label: box.name, icon: box.icon || "box-seam", commandId: "terminal.new-tab", commandInput: { box: box.id }
      })) }] : []),
      { id: "terminal.new-window", labelKey: "New Window", icon: "window-plus", hint: "Ctrl+Shift+N", commandId: "terminal.window.new", commandInput: {} },
      // Through closeTab(), which asks the person about a running program; an agent uses terminal.tab.close.
      { labelKey: "Close Tab", icon: "x-lg", hint: "Ctrl+Shift+W", disabled: !state.sessions.length, action: () => this.closeTab(this.activeSessionId()) },
      { labelKey: "Rename Tab", icon: "pencil", hint: "Ctrl+Shift+R", disabled: !state.sessions.length, action: () => this.promptRename() },
      { labelKey: "Reset Automatic Title", icon: "arrow-counterclockwise", disabled: !active?.titleLocked, commandId: "terminal.tab.reset-title", commandInput: activeInput },
      { labelKey: "Next Tab", icon: "arrow-right", hint: "Ctrl+PageDown", disabled: state.sessions.length < 2, commandId: "terminal.tab.select", commandInput: { relative: "next" } },
      { labelKey: "Previous Tab", icon: "arrow-left", hint: "Ctrl+PageUp", disabled: state.sessions.length < 2, commandId: "terminal.tab.select", commandInput: { relative: "previous" } },
      // Human-only by design: tab search is a shell search UI; copy/paste touch the clipboard and the PTY (agents use TerminalRpc).
      { labelKey: "Search Tabs", icon: "list", hint: "Ctrl+Shift+A", action: () => this.panel.openTabSearch() },
      { type: "separator" },
      { labelKey: "Copy", icon: "copy", hint: "Ctrl+Shift+C", action: () => this.panel.copy() },
      { labelKey: "Paste", icon: "clipboard", hint: "Ctrl+Shift+V", action: () => this.panel.paste() },
      { id: "terminal.find.menu", labelKey: "Find", icon: "search", hint: "Ctrl+Shift+F", commandId: "terminal.find.set-open", commandInput: { open: true } },
      { id: "terminal.clear", labelKey: "Clear", icon: "eraser", hint: "Ctrl+Shift+K", commandId: "terminal.scrollback.clear", commandInput: {} },
      { type: "separator" },
      { id: "terminal.zoom.in", labelKey: "Zoom In", icon: "zoom-in", hint: "Ctrl++", commandId: "terminal.zoom", commandInput: { direction: "in" } },
      { id: "terminal.zoom.out", labelKey: "Zoom Out", icon: "zoom-out", hint: "Ctrl+-", commandId: "terminal.zoom", commandInput: { direction: "out" } },
      { id: "terminal.zoom.reset", labelKey: "Reset Zoom", icon: "aspect-ratio", hint: "Ctrl+0", commandId: "terminal.zoom", commandInput: { direction: "reset" } },
      { type: "separator" },
      {
        type: "submenu", labelKey: "When closing a window", icon: "clock-history", children: [
          { type: "radio", labelKey: "Keep sessions until logout", checked: settings.closeBehavior === "keep-until-logout", ...setting({ closeBehavior: "keep-until-logout" }) },
          { type: "radio", labelKey: "Restore fresh shells", checked: settings.closeBehavior === "restore-fresh", ...setting({ closeBehavior: "restore-fresh" }) },
          { type: "radio", labelKey: "Terminate sessions", checked: settings.closeBehavior === "terminate-on-close", ...setting({ closeBehavior: "terminate-on-close" }) }
        ]
      },
      {
        type: "submenu", labelKey: "Renderer", icon: "gpu-card", children: [
          { type: "radio", labelKey: "Automatic", checked: settings.renderer === "auto", ...setting({ renderer: "auto" }) },
          { type: "radio", labelKey: "WebGL", checked: settings.renderer === "webgl", ...setting({ renderer: "webgl" }) },
          { type: "radio", labelKey: "Compatibility", checked: settings.renderer === "dom", ...setting({ renderer: "dom" }) }
        ]
      },
      {
        type: "submenu", labelKey: "Tab layout", icon: "layout-sidebar", children: [
          { type: "radio", labelKey: "Horizontal", checked: settings.tabsOrientation !== "vertical", ...setting({ tabsOrientation: "horizontal" }) },
          { type: "radio", labelKey: "Vertical", checked: settings.tabsOrientation === "vertical", ...setting({ tabsOrientation: "vertical" }) }
        ]
      },
      {
        type: "submenu", labelKey: "Default profile", icon: "person-workspace", children: profiles.map(profile => ({
          type: "radio", label: profile.label, checked: profile.id === settings.defaultProfile,
          ...setting({ defaultProfile: profile.id })
        }))
      },
      { type: "checkbox", labelKey: "Restore previous session", icon: "arrow-counterclockwise", checked: settings.restoreLastSession, commandId: "terminal.settings.set", commandInput: () => ({ restoreLastSession: !this.panel.getSafeState().settings.restoreLastSession }) }
    ]);
  }

  async render() { return this.container; }

  destroy() {
    this.hideClipboardPrompt?.();
    this.destroyed = true;
    const socket = this.appClient?.rpcClient?.socket || this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (this._refreshBoxes) socket?.off?.("boxes-changed", this._refreshBoxes);
    if (socket && this._openTabHandler) {
      socket.off("app:open-tab", this._openTabHandler);
    }
    if (this._onWindowFocus) {
      window.removeEventListener("focus", this._onWindowFocus);
      this._onWindowFocus = null;
    }
    this.model?.dispose();
    this.panel?.destroy();
    super.destroy();
  }
}
