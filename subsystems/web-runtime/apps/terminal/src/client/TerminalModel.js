import { contractError, TerminalSessionAccess } from "@appmage/app-sdk";

export const CLOSE_BEHAVIORS = ["keep-until-logout", "restore-fresh", "terminate-on-close"];
export const RENDERERS = ["auto", "webgl", "dom"];
export const TAB_ORIENTATIONS = ["horizontal", "vertical"];
const TITLE_MAX = 256;
export const REQUEST_TIMEOUT_MS = 120_000;
const CONTROL = /[\u0000-\u001f\u007f]/u;

/**
 * Terminal model: the ONE place Terminal UI operations are validated and executed. The menu, hotkeys, tab strip and the agent
 * contract all call these methods (through the shared command executor), so there is no second human/agent implementation.
 *
 * It wraps one live panel. `isLive()` is evaluated on every call so a command aimed at a panel that has since been replaced or
 * destroyed fails as STALE_TARGET instead of acting on the wrong thing, and never touches PTY input or output: those stay on the
 * owned `TerminalRpc` (writeInput / readOutputSnapshot) with their own bounds and privacy handling.
 */
export class TerminalModel extends TerminalSessionAccess {
  constructor({ panel, isLive, openWindow }) {
    super({ panel, isLive });
    this.openWindowImpl = openWindow;
    this.listeners = new Set();
    this.panelEvents = ["sessionsChanged", "activeSessionChanged", "activeTitleChanged", "settingsChanged", "searchChanged"];
    this.relay = () => this.notify();
    for (const name of this.panelEvents) panel?.on(name, this.relay);
  }

  attachPanel(panel) {
    for (const name of this.panelEvents) this.panel?.off?.(name, this.relay);
    this.panel = panel;
    for (const name of this.panelEvents) panel.on(name, this.relay);
    this.notify();
  }

  dispose() {
    for (const name of this.panelEvents) this.panel?.off?.(name, this.relay);
    this.listeners.clear();
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }


  get ready() { return Boolean(this.panel && this.isLive() && this.panel.getSafeState().ready); }
  snapshot() { return this.panel && this.isLive() ? this.panel.getSafeState() : { ready: false, sessions: [], activeSessionId: null, settings: {}, profiles: [], searchOpen: false }; }


  profileIds() { return this.snapshot().profiles.map(profile => profile.id); }

  /** The one Box that a name or ID means; two Boxes may have the same name. */
  box(boxes, wanted) {
    const byId = boxes.find(item => item.id === wanted), named = boxes.filter(item => item.name === wanted);
    if (byId || named.length === 1) return byId || named[0];
    throw contractError("INVALID_COMMAND_INPUT", named.length ? "Several Linux Boxes have this name: give the ID from terminal.state" : "No available Linux Box has this name or ID; terminal.state lists them");
  }

  async newTab({ profile, box } = {}) {
    const panel = this.live();
    if (profile !== undefined && !this.profileIds().includes(profile)) throw contractError("INVALID_COMMAND_INPUT", `Unknown terminal profile: ${profile}`);
    const before = new Set(panel.getSafeState().sessions.map(item => item.id));
    const created = await panel.newTab(box ? { box } : profile ? { profile } : {});
    if (!this.isLive()) throw contractError("STALE_TARGET", "Terminal panel changed during tab creation");
    if (!created?.id || before.has(String(created.id))) throw contractError("TAB_NOT_CREATED", "Terminal did not create a new session");
    return { sessionId: String(created.id), profile: typeof created.profile === "string" ? created.profile.slice(0, 64) : null };
  }

  async closeTab({ sessionId, endProgram = false }) {
    const panel = this.live();
    this.session(sessionId);
    const before = panel.getSafeState().sessions.map(item => item.id);
    panel.lastClose = null;
    try { await panel.closeTab(sessionId, { endProgram }); }
    catch (error) {
      if (error?.code !== "PROGRAM_RUNNING") throw error;
      throw contractError("PROGRAM_RUNNING", `${error.program ? `"${error.program}" is` : "A program may be"} still running in this tab, and closing ends it. Ask the person; if they want it ended, close again with endProgram: true.`);
    }
    const after = panel.getSafeState();
    const closed = panel.lastClose?.sessionId === sessionId ? panel.lastClose : null;
    const state = ["exited", "still-running", "unknown"].includes(closed?.shell?.state) ? closed.shell.state : "unknown";
    // Closing the last tab opens a fresh shell (documented Terminal behaviour), so "closed" is judged on the id, not the count.
    return {
      closedSessionId: sessionId, remaining: after.sessions.length, replacementSessionId: before.length === 1 ? after.activeSessionId : null,
      shell: { state, exitCode: Number.isInteger(closed?.shell?.exitCode) ? closed.shell.exitCode : null },
      descendants: "not-verified"
    };
  }

  async selectTab(input) {
    const panel = this.live();
    const { sessionId, relative } = input;
    if ((sessionId === undefined) === (relative === undefined)) throw contractError("INVALID_COMMAND_INPUT", "Provide exactly one of sessionId or relative");
    const sessions = panel.getSafeState().sessions;
    let target = sessionId;
    if (sessionId !== undefined) this.session(sessionId);
    else {
      if (!sessions.length) throw contractError("TARGET_NOT_FOUND", "There are no terminal tabs");
      const current = Math.max(0, sessions.findIndex(item => item.active));
      target = sessions[(current + (relative === "next" ? 1 : -1) + sessions.length) % sessions.length].id;
    }
    await panel.selectTab(target);
    return { activeSessionId: panel.getSafeState().activeSessionId };
  }

  async renameTab({ sessionId, title }) {
    const panel = this.live();
    this.session(sessionId);
    const clean = String(title).trim();
    if (!clean || clean.length > TITLE_MAX || CONTROL.test(clean)) throw contractError("INVALID_COMMAND_INPUT", "Tab title must be 1-256 printable characters");
    await panel.setTabTitle(sessionId, clean);
    return { sessionId, title: this.session(sessionId).title };
  }

  async resetTabTitle({ sessionId }) {
    const panel = this.live();
    const current = this.session(sessionId);
    if (!current.titleLocked) throw contractError("CONTROL_NOT_ACTIONABLE", "This tab already uses its automatic title");
    await panel.resetTabTitle(sessionId);
    return { sessionId, title: this.session(sessionId).title };
  }

  clearScrollback() {
    const panel = this.live();
    panel.clear();
    return { scrollbackLines: panel.scrollbackLines() };
  }

  zoom({ direction }) {
    return { fontSize: this.live().zoom(direction) };
  }

  setSearchOpen({ open }) {
    const panel = this.live();
    panel.toggleSearch(open === true);
    return { open: panel.getSafeState().searchOpen };
  }

  find({ query, direction = "next" }) {
    const panel = this.live();
    if (!query.trim() || CONTROL.test(query)) throw contractError("INVALID_COMMAND_INPUT", "Search text must be 1-256 printable characters");
    const found = panel.find(query, direction);
    return { found, selected: panel.hasSelection() };
  }

  async setSettings(patch) {
    const panel = this.live();
    const keys = Object.keys(patch);
    if (!keys.length) throw contractError("INVALID_COMMAND_INPUT", "Provide at least one setting");
    if (patch.defaultProfile !== undefined && !this.profileIds().includes(patch.defaultProfile)) throw contractError("INVALID_COMMAND_INPUT", `Unknown terminal profile: ${patch.defaultProfile}`);
    const saved = await panel.updateSettings(patch);
    return { applied: Object.fromEntries(keys.map(key => [key, saved?.[key]])) };
  }

  /** Independent source of truth for settings: the persisted server copy, not the panel's own cache. */
  readPersistedSettings() { return this.live().rpc("TerminalRpc.getSettings"); }

  /** Tab titles and ids matching a query (case-insensitive substring of the title); an empty query lists every tab. Bounded, no output. */
  searchTabs({ query = "" } = {}) {
    const needle = String(query).trim().toLowerCase();
    const sessions = this.snapshot().sessions;
    const matches = sessions.filter(item => !needle || item.title.toLowerCase().includes(needle));
    return { total: matches.length, matches: matches.slice(0, 64).map(item => ({ id: item.id, index: item.index, title: item.title, active: item.active })) };
  }

  async moveTab({ sessionId, index }) {
    const panel = this.live();
    this.session(sessionId);
    const count = panel.getSafeState().sessions.length;
    if (!Number.isInteger(index) || index < 0 || index >= count) throw contractError("INVALID_COMMAND_INPUT", `index must be 0-${count - 1}`);
    await panel.moveTab(sessionId, index);
    return { sessionId, index, order: panel.getSafeState().sessions.map(item => item.id) };
  }

  /** Ask for the user's approval before copying the terminal selection or pasting the clipboard; the content is never read by the agent. */
  requestClipboard(kind) {
    const panel = this.live();
    this.expireRequest();
    if (this.request?.status === "awaiting-human") throw contractError("CONTROL_NOT_ACTIONABLE", "Another request is already waiting for the user");
    if (kind === "copy" && !panel.hasSelection()) throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing is selected in the terminal");
    this.request = { kind, status: "awaiting-human", openedAt: Date.now(), message: "" };
    this.showPrompt?.(kind);
    this.notify();
    return { kind, status: "awaiting-human" };
  }

  expireRequest() {
    const request = this.request;
    if (request?.status === "awaiting-human" && Date.now() - request.openedAt > REQUEST_TIMEOUT_MS) {
      request.status = "timed-out";
      request.message = "The user did not respond in time; the prompt was closed";
      this.hidePrompt?.();
    }
  }

  requestSnapshot() {
    this.expireRequest();
    const request = this.request;
    return request ? { request: { kind: request.kind, status: request.status, message: request.message, promptOpen: request.status === "awaiting-human" && this.promptRendered?.() === true } } : { request: null };
  }

  /** The user's Allow/Deny. The clipboard action runs here, in the click, and "completed" is reported only if it really happened. */
  async resolveRequest(approved) {
    const request = this.request;
    if (!request || request.status !== "awaiting-human") return;
    this.hidePrompt?.();
    if (!approved) { request.status = "cancelled"; request.message = "The user declined"; this.notify(); return; }
    request.status = "confirming";
    try {
      const done = request.kind === "copy" ? await this.panel.copy() : await this.panel.paste();
      request.status = done === true ? "completed" : "failed";
      if (done !== true) request.message = request.kind === "copy" ? "Nothing was copied" : "Nothing was pasted";
    } catch (error) {
      request.status = "failed";
      request.message = String(error?.message || error).slice(0, 160);
    }
    this.notify();
  }

  async openWindow() {
    this.live();
    await this.openWindowImpl();
    return { requested: true };
  }
}
