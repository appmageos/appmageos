export class OfficeCommandRegistry {
  constructor(controller) {
    this.controller = controller;
    this.commands = new Map();
    this.registerDefaultCommands();
  }

  register(commandId, handler, metadata = {}) {
    this.commands.set(commandId, {
      id: commandId,
      handler,
      label: metadata.label || commandId,
      icon: metadata.icon || null,
      shortcut: metadata.shortcut || null,
      enabled: metadata.enabled !== false,
      category: metadata.category || "General"
    });
  }

  unregister(commandId) {
    this.commands.delete(commandId);
  }

  async execute(commandId, args = {}) {
    const cmd = this.commands.get(commandId);
    if (!cmd) {
      if (this.controller?.log) {
        this.controller.log.warn(`Command not found: ${commandId}`);
      }
      return false;
    }
    if (!cmd.enabled) return false;
    try {
      return await cmd.handler(args);
    } catch (err) {
      if (this.controller?.log) {
        this.controller.log.error(`Error executing command ${commandId}:`, err);
      }
      return false;
    }
  }

  getCommand(commandId) {
    return this.commands.get(commandId);
  }

  registerDefaultCommands() {
    const c = this.controller;

    // File / Workspace Lifecycle
    this.register("office.new.document", () => c.createNewDocument("writer"), { label: "New Document", icon: "bi-file-earmark-word", shortcut: "Ctrl+N" });
    this.register("office.new.spreadsheet", () => c.createNewDocument("sheets"), { label: "New Spreadsheet", icon: "bi-file-earmark-excel" });
    this.register("office.new.presentation", () => c.createNewDocument("slides"), { label: "New Presentation", icon: "bi-file-earmark-slides" });
    this.register("office.open", () => c.openFileDialog(), { label: "Open…", icon: "bi-folder2-open", shortcut: "Ctrl+O" });
    this.register("office.save", () => c.saveActiveDocument(), { label: "Save", icon: "bi-floppy", shortcut: "Ctrl+S" });
    this.register("office.saveAs", () => c.saveActiveDocumentAs(), { label: "Save As…", icon: "bi-floppy2", shortcut: "Ctrl+Shift+S" });
    this.register("office.export.pdf", () => c.exportActiveDocument("pdf"), { label: "Export as PDF", icon: "bi-file-earmark-pdf" });
    this.register("office.print", () => c.printActiveDocument(), { label: "Print…", icon: "bi-printer", shortcut: "Ctrl+P" });
    this.register("office.closeTab", (args) => c.closeTab(args?.tabId || c.state.activeTabId), { label: "Close Tab", icon: "bi-x", shortcut: "Ctrl+W" });
    this.register("office.properties", () => c.showDocumentProperties(), { label: "Properties", icon: "bi-info-circle" });

    // History & Clipboard
    this.register("office.undo", () => c.executeActiveEngineMethod("undo"), { label: "Undo", icon: "bi-arrow-counterclockwise", shortcut: "Ctrl+Z" });
    this.register("office.redo", () => c.executeActiveEngineMethod("redo"), { label: "Redo", icon: "bi-arrow-clockwise", shortcut: "Ctrl+Y" });
    this.register("office.cut", () => c.executeActiveEngineMethod("cut"), { label: "Cut", icon: "bi-scissors", shortcut: "Ctrl+X" });
    this.register("office.copy", () => c.executeActiveEngineMethod("copy"), { label: "Copy", icon: "bi-clipboard", shortcut: "Ctrl+C" });
    this.register("office.paste", () => c.executeActiveEngineMethod("paste"), { label: "Paste", icon: "bi-clipboard-check", shortcut: "Ctrl+V" });
    this.register("office.selectAll", () => c.executeActiveEngineMethod("selectAll"), { label: "Select All", shortcut: "Ctrl+A" });

    // Find / Search
    this.register("office.find", () => c.openFindReplace(false), { label: "Find", icon: "bi-search", shortcut: "Ctrl+F" });
    this.register("office.replace", () => c.openFindReplace(true), { label: "Replace", icon: "bi-arrow-left-right", shortcut: "Ctrl+H" });

    // View & Zoom
    this.register("office.zoom.in", () => c.adjustZoom(0.1), { label: "Zoom In", icon: "bi-zoom-in", shortcut: "Ctrl+Plus" });
    this.register("office.zoom.out", () => c.adjustZoom(-0.1), { label: "Zoom Out", icon: "bi-zoom-out", shortcut: "Ctrl+Minus" });
    this.register("office.zoom.reset", () => c.setZoom(1.0), { label: "Reset Zoom (100%)", icon: "bi-aspect-ratio", shortcut: "Ctrl+0" });
    this.register("office.help.shortcuts", () => c.showShortcutsHelp(), { label: "Keyboard Shortcuts", icon: "bi-keyboard", shortcut: "F1" });

    // Tab Cycling
    this.register("office.tab.next", () => c.cycleTab(1), { label: "Next Tab", shortcut: "Ctrl+Tab" });
    this.register("office.tab.prev", () => c.cycleTab(-1), { label: "Previous Tab", shortcut: "Ctrl+Shift+Tab" });
  }
}
