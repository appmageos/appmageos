import { SimpleEventEmitter } from "@appmage/app-sdk";

export class OfficeWorkspaceState extends SimpleEventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.activeSessionId = null;
    this.tabOrder = []; // Array of sessionId strings
    this.recoverySnapshots = [];
    this.recentFiles = [];
    this.pinnedFiles = [];
    this.isLoading = false;
    this.loadingMessage = "";
  }

  get activeSession() {
    if (!this.activeSessionId) return null;
    return this.sessions.get(this.activeSessionId) || null;
  }

  get activeTabId() {
    return this.activeSessionId;
  }

  get openCount() {
    return this.tabOrder.length;
  }

  addSession(session, makeActive = true) {
    this.sessions.set(session.id, session);
    if (!this.tabOrder.includes(session.id)) {
      this.tabOrder.push(session.id);
    }
    this.emit("session-added", { session });
    if (makeActive) {
      this.setActiveSession(session.id);
    }
  }

  removeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    session.detachEngine();
    this.sessions.delete(sessionId);
    this.tabOrder = this.tabOrder.filter(id => id !== sessionId);

    this.emit("session-removed", { sessionId });

    if (this.activeSessionId === sessionId) {
      const nextId = this.tabOrder.length > 0 ? this.tabOrder[this.tabOrder.length - 1] : null;
      this.setActiveSession(nextId);
    }
  }

  setActiveSession(sessionId) {
    if (this.activeSessionId === sessionId) return;
    const prevId = this.activeSessionId;
    this.activeSessionId = sessionId;
    this.emit("active-session-change", { activeSessionId: sessionId, previousSessionId: prevId });
  }

  reorderTabs(fromIndex, toIndex) {
    if (fromIndex < 0 || fromIndex >= this.tabOrder.length || toIndex < 0 || toIndex >= this.tabOrder.length) return;
    const [moved] = this.tabOrder.splice(fromIndex, 1);
    this.tabOrder.splice(toIndex, 0, moved);
    this.emit("tabs-reordered", { tabOrder: [...this.tabOrder] });
  }

  setLoading(isLoading, message = "") {
    this.isLoading = isLoading;
    this.loadingMessage = message;
    this.emit("loading-change", { isLoading, message });
  }
}
