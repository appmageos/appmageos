import { OfficeWorkspaceState } from "./OfficeWorkspaceState.js";
import { OfficeCommandRegistry } from "./OfficeCommandRegistry.js";
import { OfficeShortcutManager } from "./OfficeShortcutManager.js";
import { OfficeTabManager } from "./OfficeTabManager.js";
import { OfficeEngineRegistry } from "./OfficeEngineRegistry.js";
import { OfficeFileCoordinator } from "./OfficeFileCoordinator.js";
import { OfficeDialogCoordinator } from "./OfficeDialogCoordinator.js";
import { OfficeRecoveryCoordinator } from "./OfficeRecoveryCoordinator.js";
import { OfficeEventCoordinator } from "./OfficeEventCoordinator.js";
import { OfficeResourceManager } from "./OfficeResourceManager.js";
import { OfficeDocumentSession } from "./OfficeDocumentSession.js";
import { path } from "@appmage/app-sdk";

export class OfficeWorkspaceController {
  constructor(shellApp) {
    this.shellApp = shellApp;
    this.log = shellApp.log;

    this.state = new OfficeWorkspaceState();
    this.commands = new OfficeCommandRegistry(this);
    this.shortcuts = new OfficeShortcutManager(this);
    this.tabs = new OfficeTabManager(this);
    this.engines = new OfficeEngineRegistry(this);
    this.files = new OfficeFileCoordinator(this);
    this.dialogs = new OfficeDialogCoordinator(this);
    this.recovery = new OfficeRecoveryCoordinator(this);
    this.events = new OfficeEventCoordinator(this);
    this.resources = new OfficeResourceManager(this);

    this.view = null; // OfficeWorkspaceView instance
  }

  async initialize() {
    this.log.info("Initializing OfficeWorkspaceController...");
    this.shortcuts.startListening();
    this.events.start();
    this.recovery.start();

    // Check for crash recovery snapshots
    const recoveries = await this.recovery.listAvailableRecoveries();
    if (recoveries && recoveries.length > 0) {
      this.state.recoverySnapshots = recoveries;
      if (this.view) this.view.showRecoveryBanner(recoveries);
    }
  }

  destroy() {
    this.log.info("Destroying OfficeWorkspaceController...");
    this.shortcuts.stopListening();
    this.events.stop();
    this.recovery.stop();

    for (const session of this.state.sessions.values()) {
      session.detachEngine();
    }
    this.state.sessions.clear();
  }

  async createNewDocument(type = "writer", templateId = "blank") {
    const titles = { writer: "Untitled Document.docx", sheets: "Untitled Spreadsheet.xlsx", slides: "Untitled Presentation.pptx" };
    const formats = { writer: "docx", sheets: "xlsx", slides: "pptx" };

    const session = new OfficeDocumentSession({
      type,
      title: titles[type] || "Untitled",
      format: formats[type] || "docx",
      isUntitled: true
    });

    this.state.addSession(session, true);
    return session;
  }

  async openFile(filePath) {
    if (!filePath) return;
    const cleanPath = String(filePath).trim();

    // Check if file is already open
    for (const session of this.state.sessions.values()) {
      if (session.path === cleanPath) {
        this.state.setActiveSession(session.id);
        return session;
      }
    }

    this.state.setLoading(true, `Opening ${path.basename(cleanPath)}…`);
    try {
      const fileData = await this.files.readFile(cleanPath);
      const ext = (path.extname(cleanPath) || "").toLowerCase().replace(/^\./, "");
      const engineType = this.engines.getEngineTypeForFormat(ext);

      const session = new OfficeDocumentSession({
        type: engineType,
        title: path.basename(cleanPath),
        path: cleanPath,
        format: ext,
        initialContent: fileData?.content || null,
        isUntitled: false
      });
      session.fileStats = fileData?.stat || null;

      this.state.addSession(session, true);
      await this.resources.recordRecentFile(cleanPath, session.title, engineType, ext);
      return session;
    } catch (err) {
      this.log.error(`Failed to open file ${cleanPath}:`, err);
      await this.dialogs.showMessage("Open Error", `Could not open ${path.basename(cleanPath)}: ${err.message}`, true);
    } finally {
      this.state.setLoading(false);
    }
  }

  async openFileDialog() {
    await this.files.openFileDialog();
  }

  async saveActiveDocument() {
    const session = this.state.activeSession;
    if (!session) return false;
    return await this.saveDocument(session.id);
  }

  async saveActiveDocumentAs() {
    const session = this.state.activeSession;
    if (!session) return false;
    return await this.saveDocumentAs(session.id);
  }

  async saveDocument(sessionId) {
    const session = this.state.sessions.get(sessionId);
    if (!session) return false;

    if (session.isUntitled || !session.path) {
      return await this.saveDocumentAs(sessionId);
    }

    // Check external modification
    const wasModified = await this.files.checkFileExternalChange(session.path, session.fileStats);
    if (wasModified) {
      const decision = await this.dialogs.showExternalChangeDialog(session.title);
      if (decision === "cancel") return false;
      if (decision === "saveCopy") return await this.saveDocumentAs(sessionId);
      if (decision === "reload") {
        await this.reloadDocument(sessionId);
        return true;
      }
      // if "overwrite", proceed
    }

    session.saving = true;
    session.emit("saving-change", { saving: true });

    try {
      if (!session.engineAdapter) throw new Error("Engine adapter not attached");
      const serialized = await session.engineAdapter.save();
      const saveRes = await this.files.writeFileAtomic(session.path, serialized, session.format, session.fileStats);

      session.fileStats = saveRes?.stat || session.fileStats;
      session.lastSavedTimestamp = Date.now();
      session.setDirty(false);
      session.saving = false;
      session.emit("saving-change", { saving: false });

      // Clear recovery snapshot on clean save
      await this.recovery.clearSnapshot(sessionId);
      return true;
    } catch (err) {
      session.saving = false;
      session.emit("saving-change", { saving: false });
      this.log.error(`Save failed for ${session.title}:`, err);
      const action = await this.dialogs.showSaveFailureDialog(session.title, err.message);
      if (action === "saveAs") {
        return await this.saveDocumentAs(sessionId);
      }
      return false;
    }
  }

  async saveDocumentAs(sessionId) {
    const session = this.state.sessions.get(sessionId);
    if (!session) return false;

    const chosenPath = await this.files.saveFileDialog(session.title, session.format);
    if (!chosenPath) return false;

    session.setPath(chosenPath, path.basename(chosenPath));
    return await this.saveDocument(sessionId);
  }

  async reloadDocument(sessionId) {
    const session = this.state.sessions.get(sessionId);
    if (!session || !session.path) return;
    const fileData = await this.files.readFile(session.path);
    if (session.engineAdapter) {
      await session.engineAdapter.open(fileData.content);
      session.fileStats = fileData.stat;
      session.setDirty(false);
    }
  }

  async closeTab(sessionId) {
    return await this.tabs.closeTab(sessionId);
  }

  selectTabByIndex(idx) {
    this.tabs.selectTabByIndex(idx);
  }

  cycleTab(direction) {
    this.tabs.cycleTab(direction);
  }

  async executeActiveEngineMethod(methodName, ...args) {
    const session = this.state.activeSession;
    if (session?.engineAdapter && typeof session.engineAdapter[methodName] === "function") {
      return await session.engineAdapter[methodName](...args);
    }
  }

  adjustZoom(delta) {
    const session = this.state.activeSession;
    if (!session) return;
    const newZoom = Math.min(3.0, Math.max(0.25, Math.round((session.zoom + delta) * 10) / 10));
    this.setZoom(newZoom);
  }

  setZoom(zoomLevel) {
    const session = this.state.activeSession;
    if (!session) return;
    session.zoom = zoomLevel;
    if (session.engineAdapter?.setZoom) {
      session.engineAdapter.setZoom(zoomLevel);
    }
    session.emit("zoom-change", { zoom: zoomLevel });
  }

  async printActiveDocument() {
    const session = this.state.activeSession;
    if (!session?.engineAdapter?.print) return;
    await session.engineAdapter.print();
  }

  async exportActiveDocument(targetFormat = "pdf") {
    const session = this.state.activeSession;
    if (!session?.engineAdapter?.export) return;
    const exportData = await session.engineAdapter.export(targetFormat);
    const defaultExportName = `${path.basename(session.title, path.extname(session.title))}.${targetFormat}`;
    const targetPath = await this.files.saveFileDialog(defaultExportName, targetFormat);
    if (targetPath) {
      await this.files.writeFileAtomic(targetPath, exportData, targetFormat);
    }
  }

  openFindReplace(isReplace = false) {
    if (this.view) {
      this.view.showFindReplace(isReplace);
    }
  }

  showShortcutsHelp() {
    if (this.view) {
      this.view.showShortcutsModal();
    }
  }

  showDocumentProperties() {
    if (this.view) {
      this.view.showPropertiesModal();
    }
  }

  async restoreFromRecovery(snapshot) {
    const session = new OfficeDocumentSession({
      id: snapshot.sessionId,
      type: snapshot.type,
      title: `${snapshot.title} (Recovered)`,
      path: snapshot.path,
      format: snapshot.format,
      initialContent: snapshot.data,
      isUntitled: !snapshot.path
    });
    session.setDirty(true);
    this.state.addSession(session, true);
  }
}
