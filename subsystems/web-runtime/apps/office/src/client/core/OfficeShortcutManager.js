import { fieldOwnsKey, textFieldOf } from "@appmage/app-sdk/component";

export class OfficeShortcutManager {
  constructor(controller) {
    this.controller = controller;
    this.keymap = new Map();
    this.boundHandler = this.handleKeyDown.bind(this);
    this.isListening = false;
    this.registerDefaultShortcuts();
  }

  startListening() {
    if (this.isListening) return;
    window.addEventListener("keydown", this.boundHandler, true);
    this.isListening = true;
  }

  stopListening() {
    if (!this.isListening) return;
    window.removeEventListener("keydown", this.boundHandler, true);
    this.isListening = false;
  }

  register(shortcutStr, commandId) {
    const normalized = this.normalizeShortcut(shortcutStr);
    this.keymap.set(normalized, commandId);
  }

  normalizeShortcut(str) {
    const parts = str.toLowerCase().split("+").map(p => p.trim());
    const ctrl = parts.includes("ctrl") || parts.includes("control");
    const shift = parts.includes("shift");
    const alt = parts.includes("alt");
    const meta = parts.includes("meta") || parts.includes("cmd");
    const key = parts.find(p => !["ctrl", "control", "shift", "alt", "meta", "cmd"].includes(p)) || "";
    return `${ctrl ? "ctrl+" : ""}${alt ? "alt+" : ""}${shift ? "shift+" : ""}${meta ? "meta+" : ""}${key}`;
  }

  handleKeyDown(e) {
    // Undo, copy, paste and select all act on the document, not on a text box around it (the
    // document's name, search, the formula bar, a dialog). An editable document is the document.
    if (fieldOwnsKey(e) && !textFieldOf(e).isContentEditable) return;

    // Determine key token
    let key = e.key.toLowerCase();
    if (key === "+" || key === "=") key = "plus";
    if (key === "-") key = "minus";

    const ctrl = e.ctrlKey || e.metaKey;
    const shift = e.shiftKey;
    const alt = e.altKey;

    const signature = `${ctrl ? "ctrl+" : ""}${alt ? "alt+" : ""}${shift ? "shift+" : ""}${key}`;

    if (this.keymap.has(signature)) {
      const commandId = this.keymap.get(signature);
      e.preventDefault();
      e.stopPropagation();
      void this.controller.commands.execute(commandId);
      return;
    }

    // Number keys Ctrl+1..9 for direct tab switching
    if (ctrl && !alt && !shift && key >= "1" && key <= "9") {
      e.preventDefault();
      e.stopPropagation();
      const tabIdx = parseInt(key, 10) - 1;
      this.controller.selectTabByIndex(tabIdx);
      return;
    }
  }

  registerDefaultShortcuts() {
    // General
    this.register("ctrl+n", "office.new.document");
    this.register("ctrl+o", "office.open");
    this.register("ctrl+s", "office.save");
    this.register("ctrl+shift+s", "office.saveAs");
    this.register("f12", "office.saveAs");
    this.register("ctrl+p", "office.print");
    this.register("ctrl+w", "office.closeTab");
    this.register("ctrl+f4", "office.closeTab");
    this.register("f1", "office.help.shortcuts");

    // History & Clipboard
    this.register("ctrl+z", "office.undo");
    this.register("ctrl+y", "office.redo");
    this.register("ctrl+shift+z", "office.redo");
    this.register("ctrl+x", "office.cut");
    this.register("ctrl+c", "office.copy");
    this.register("ctrl+v", "office.paste");
    this.register("ctrl+a", "office.selectAll");

    // Find & Replace
    this.register("ctrl+f", "office.find");
    this.register("ctrl+h", "office.replace");

    // Zoom
    this.register("ctrl+plus", "office.zoom.in");
    this.register("ctrl+minus", "office.zoom.out");
    this.register("ctrl+0", "office.zoom.reset");

    // Tab Navigation
    this.register("ctrl+tab", "office.tab.next");
    this.register("ctrl+shift+tab", "office.tab.prev");
  }
}
