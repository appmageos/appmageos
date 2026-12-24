import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { OfficeHeader } from "./OfficeHeader.js";
import { OfficeToolbarHost } from "./OfficeToolbarHost.js";
import { OfficeStatusBarHost } from "./OfficeStatusBarHost.js";
import { OfficeHomeView } from "./OfficeHomeView.js";

export class OfficeWorkspaceView extends DesktopComponentBase {
  static styles = `
    .owv-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      background: var(--bs-body-bg);
      color: var(--bs-body-color);
      font-family: inherit;
    }
    .owv-content-area {
      display: flex;
      flex: 1 1 auto;
      overflow: hidden;
      position: relative;
      background: var(--bs-body-bg);
    }
    .owv-engine-host-container {
      display: flex;
      flex: 1 1 auto;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: relative;
    }
    .owv-engine-slot {
      display: none;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: absolute;
      inset: 0;
    }
    .owv-engine-slot.active {
      display: flex;
      flex-direction: column;
    }
    .owv-recovery-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 16px;
      background: rgba(245, 158, 11, 0.15);
      border-bottom: 1px solid rgba(245, 158, 11, 0.3);
      color: #fbbf24;
      font-size: var(--os-text-sm);
    }
    .owv-recovery-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.state = controller.state;
    this.controller.view = this;

    this.header = new OfficeHeader(controller);
    this.toolbarHost = new OfficeToolbarHost(controller);
    this.statusBarHost = new OfficeStatusBarHost(controller);
    this.homeView = new OfficeHomeView(controller);

    this.engineSlots = new Map(); // sessionId -> DOM element

    this.state.on("session-added", ({ session }) => this.handleSessionAdded(session));
    this.state.on("session-removed", ({ sessionId }) => this.handleSessionRemoved(sessionId));
    this.state.on("active-session-change", () => this.handleActiveSessionChange());
  }

  render() {
    this.applyStyles("OfficeWorkspaceView-style", this.constructor.styles);
    const root = this.el("div", "owv-root");

    const headerEl = this.header.render();
    const toolbarEl = this.toolbarHost.render();

    const contentArea = this.el("div", "owv-content-area");
    this.contentArea = contentArea;

    const engineHostContainer = this.el("div", "owv-engine-host-container");
    this.engineHostContainer = engineHostContainer;

    contentArea.append(this.homeView.render(), engineHostContainer);

    const statusBarEl = this.statusBarHost.render();

    root.append(headerEl, toolbarEl, contentArea, statusBarEl);
    this.element = root;

    this.handleActiveSessionChange();
    return this.element;
  }

  async handleSessionAdded(session) {
    if (!this.engineHostContainer) return;

    const slot = this.el("div", "owv-engine-slot");
    slot.dataset.sessionId = session.id;
    this.engineSlots.set(session.id, slot);
    this.engineHostContainer.append(slot);

    // Initialize and attach engine adapter
    try {
      const adapter = await this.controller.engines.createEngineAdapter(session.type, session);
      session.attachEngine(adapter, slot);
      await adapter.mount(slot);
      if (session.initialContent) {
        await adapter.open(session.initialContent);
      } else {
        await adapter.createNew();
      }
    } catch (err) {
      this.controller.log.error(`Failed to mount engine for session ${session.id}:`, err);
      slot.innerHTML = `<div class="p-4 text-danger">Failed to load document engine: ${escapeHtml(err.message)}</div>`;
    }

    this.handleActiveSessionChange();
  }

  handleSessionRemoved(sessionId) {
    const slot = this.engineSlots.get(sessionId);
    if (slot) {
      slot.remove();
      this.engineSlots.delete(sessionId);
    }
    this.handleActiveSessionChange();
  }

  handleActiveSessionChange() {
    const activeId = this.state.activeSessionId;
    const hasOpenTabs = this.state.openCount > 0 && activeId;

    if (this.homeView.element) {
      this.homeView.element.style.display = hasOpenTabs ? "none" : "flex";
    }
    if (this.engineHostContainer) {
      this.engineHostContainer.style.display = hasOpenTabs ? "flex" : "none";
    }

    for (const [id, slot] of this.engineSlots.entries()) {
      slot.classList.toggle("active", id === activeId);
    }
  }

  showRecoveryBanner(snapshots) {
    if (!snapshots || snapshots.length === 0) return;
    const banner = this.el("div", "owv-recovery-banner");
    banner.innerHTML = `
      <div><i class="bi bi-exclamation-triangle me-2"></i><span>Recovered ${snapshots.length} unsaved document(s) from a previous session.</span></div>
      <div class="owv-recovery-actions">
        <button class="btn btn-warning btn-sm restore-btn" data-i18n="Restore All">Restore All</button>
        <button class="btn btn-outline-secondary btn-sm discard-btn" data-i18n="Discard">Discard</button>
      </div>
    `;

    banner.querySelector(".restore-btn").onclick = async () => {
      banner.remove();
      for (const snap of snapshots) {
        await this.controller.recovery.restoreSnapshot(snap);
      }
    };
    banner.querySelector(".discard-btn").onclick = async () => {
      banner.remove();
      for (const snap of snapshots) {
        await this.controller.recovery.clearSnapshot(snap.sessionId);
      }
    };

    this.element.prepend(banner);
  }

  showShortcutsModal() {
    const shortcuts = [
      { key: "Ctrl+N", desc: "New Document" },
      { key: "Ctrl+O", desc: "Open File" },
      { key: "Ctrl+S", desc: "Save File" },
      { key: "Ctrl+Shift+S / F12", desc: "Save As" },
      { key: "Ctrl+W", desc: "Close Tab" },
      { key: "Ctrl+P", desc: "Print" },
      { key: "Ctrl+Z / Ctrl+Y", desc: "Undo / Redo" },
      { key: "Ctrl+F / Ctrl+H", desc: "Find / Replace" },
      { key: "Ctrl+Tab", desc: "Next Tab" },
      { key: "Ctrl+1..9", desc: "Select Tab N" }
    ];

    const body = shortcuts.map(s => `<div><strong>${s.key}</strong> — ${s.desc}</div>`).join("");
    this.controller.dialogs.showMessage("Keyboard Shortcuts", body);
  }

  showFindReplace(isReplace = false) {
    // Open find/replace on active engine
    const session = this.state.activeSession;
    if (session?.engineAdapter?.find) {
      session.engineAdapter.find(isReplace);
    }
  }

  showPropertiesModal() {
    const session = this.state.activeSession;
    if (!session) return;
    const msg = `Title: ${session.title}\nPath: ${session.path || "Untitled"}\nFormat: ${session.format?.toUpperCase() || "Unknown"}\nType: ${session.type}\nStatus: ${session.dirty ? "Unsaved Changes" : "Saved"}`;
    this.controller.dialogs.showMessage("Document Properties", msg);
  }
}
