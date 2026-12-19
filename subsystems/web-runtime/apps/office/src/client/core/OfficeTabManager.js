export class OfficeTabManager {
  constructor(controller) {
    this.controller = controller;
    this.state = controller.state;
  }

  createTab(options) {
    const { OfficeDocumentSession } = options;
    // session instance created
    const session = options.session;
    this.state.addSession(session, options.makeActive !== false);
    return session;
  }

  async closeTab(sessionId, force = false) {
    const session = this.state.sessions.get(sessionId);
    if (!session) return false;

    if (session.dirty && !force) {
      const decision = await this.controller.dialogs.showUnsavedChangesDialog(session.title);
      if (decision === "cancel") return false;
      if (decision === "save") {
        const saved = await this.controller.saveDocument(sessionId);
        if (!saved) return false;
      }
      // If discard or successfully saved, proceed to close
    }

    // Clear recovery snapshot on clean close
    await this.controller.recovery.clearSnapshot(sessionId);

    this.state.removeSession(sessionId);
    return true;
  }

  async closeOtherTabs(keepSessionId) {
    const toClose = this.state.tabOrder.filter(id => id !== keepSessionId);
    for (const id of toClose) {
      const ok = await this.closeTab(id);
      if (!ok) break; // User cancelled
    }
  }

  async closeTabsToRight(fromSessionId) {
    const idx = this.state.tabOrder.indexOf(fromSessionId);
    if (idx === -1) return;
    const toClose = this.state.tabOrder.slice(idx + 1);
    for (const id of toClose) {
      const ok = await this.closeTab(id);
      if (!ok) break;
    }
  }

  selectTab(sessionId) {
    this.state.setActiveSession(sessionId);
  }

  selectTabByIndex(index) {
    if (index >= 0 && index < this.state.tabOrder.length) {
      this.selectTab(this.state.tabOrder[index]);
    }
  }

  cycleTab(direction = 1) {
    if (this.state.tabOrder.length <= 1) return;
    const currentIdx = this.state.tabOrder.indexOf(this.state.activeSessionId);
    let nextIdx = (currentIdx + direction) % this.state.tabOrder.length;
    if (nextIdx < 0) nextIdx = this.state.tabOrder.length - 1;
    this.selectTabByIndex(nextIdx);
  }
}
