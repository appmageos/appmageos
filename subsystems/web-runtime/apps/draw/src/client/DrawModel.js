const VALID_TOOLS = ["select", "brush", "line", "arrow", "rect", "circle", "triangle", "text", "eraser"];
const VALID_STROKE_STYLES = ["solid", "dashed", "dotted"];

const MAX_ELEMENTS = 1000;
const SHAPES = new Set(["path", "eraser", "rect", "circle", "line", "arrow", "triangle", "text"]);

/** Whether Draw shows everything a file holds: an empty file, or a list of only its own shapes. */
export function isOwnDrawing(text) {
  if (!text.trim()) return true;
  let data;
  try { data = JSON.parse(text); } catch { return false; }
  return Array.isArray(data?.elements) && data.type === undefined && data.elements.length <= MAX_ELEMENTS
    && data.elements.every((element) => SHAPES.has(element?.type));
}

export class DrawModel {
  constructor(initial = {}, app = null) {
    this._app = app;
    this._activeTool = VALID_TOOLS.includes(initial.activeTool) ? initial.activeTool : "brush";
    this._strokeColor = typeof initial.strokeColor === "string" ? initial.strokeColor : "#ffffff";
    this._fillColor = typeof initial.fillColor === "string" ? initial.fillColor : "transparent";
    this._strokeWidth = typeof initial.strokeWidth === "number" ? Math.max(1, Math.min(40, initial.strokeWidth)) : 3;
    this._strokeOpacity = typeof initial.strokeOpacity === "number" ? Math.max(0.1, Math.min(1.0, initial.strokeOpacity)) : 1.0;
    this._strokeStyle = VALID_STROKE_STYLES.includes(initial.strokeStyle) ? initial.strokeStyle : "solid";
    this._zoom = typeof initial.zoom === "number" ? Math.max(0.2, Math.min(4.0, initial.zoom)) : 1.0;
    this._panX = typeof initial.panX === "number" ? initial.panX : 0;
    this._panY = typeof initial.panY === "number" ? initial.panY : 0;
    this._drawElements = this._identifyElements(initial.elements);
    this._selectedElementId = null;
    this._undoStack = [];
    this._redoStack = [];
    this._listeners = new Set();
  }

  get app() { return this._app; }
  setApp(app) { this._app = app; }

  get log() {
    if (this._log) return this._log;
    if (typeof window !== "undefined" && typeof window.Logger === "function") {
      this._log = new window.Logger("DrawModel");
    } else {
      this._log = {
        debug() {},
        info() {},
        warn() {},
        error() {}
      };
    }
    return this._log;
  }

  get activeTool() { return this._activeTool; }
  get strokeColor() { return this._strokeColor; }
  get fillColor() { return this._fillColor; }
  get strokeWidth() { return this._strokeWidth; }
  get strokeOpacity() { return this._strokeOpacity; }
  get strokeStyle() { return this._strokeStyle; }
  get zoom() { return this._zoom; }
  get panX() { return this._panX; }
  get panY() { return this._panY; }
  get elements() { return [...this._drawElements]; }
  get elementCount() { return this._drawElements.length; }
  get selectedElementId() { return this._drawElements.some(e => e.id === this._selectedElementId) ? this._selectedElementId : null; }

  _identifyElements(elements) {
    const ids = new Set();
    return (Array.isArray(elements) ? elements : []).slice(0, MAX_ELEMENTS).map(element => {
      let id = element?.id;
      if (typeof id !== "string" || !id || id.length > 128 || ids.has(id)) id = crypto.randomUUID();
      ids.add(id);
      return { ...element, id };
    });
  }

  selectElement({ elementId }) {
    if (elementId !== null && !this._drawElements.some(e => e.id === elementId)) {
      throw Object.assign(new Error("Drawing element no longer exists"), { code: "TARGET_NOT_FOUND" });
    }
    this._selectedElementId = elementId;
    this._notify();
    return { selectedElementId: this.selectedElementId };
  }

  moveElement({ elementId, deltaX, deltaY }) {
    const index = this._drawElements.findIndex(e => e.id === elementId);
    if (index < 0) throw Object.assign(new Error("Drawing element no longer exists"), { code: "TARGET_NOT_FOUND" });
    if (![deltaX, deltaY].every(value => Number.isFinite(value) && Math.abs(value) <= 10000)) {
      throw Object.assign(new Error("Move deltas exceed document bounds"), { code: "INVALID_COMMAND_INPUT" });
    }
    const element = { ...this._drawElements[index] };
    for (const key of ["x", "x1", "x2", "x3"]) if (Number.isFinite(element[key])) element[key] += deltaX;
    for (const key of ["y", "y1", "y2", "y3"]) if (Number.isFinite(element[key])) element[key] += deltaY;
    if (Array.isArray(element.points)) element.points = element.points.map(point => ({ x: point.x + deltaX, y: point.y + deltaY }));
    if (deltaX || deltaY) {
      this._pushUndo();
      this._drawElements[index] = element;
      this._notify();
    }
    return { moved: Boolean(deltaX || deltaY), element };
  }
  get undoCount() { return this._undoStack.length; }
  get redoCount() { return this._redoStack.length; }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify() {
    for (const listener of this._listeners) {
      try { listener(this.getState()); } catch (err) { this.log.error("Listener notification failed", err); }
    }
  }

  _pushUndo() {
    this._undoStack.push(JSON.stringify(this._drawElements));
    if (this._undoStack.length > 80) this._undoStack.shift();
    this._redoStack = [];
  }

  setTool(tool) {
    if (!VALID_TOOLS.includes(tool)) {
      throw new Error(`Invalid tool "${tool}". Expected one of: ${VALID_TOOLS.join(", ")}`);
    }
    this._activeTool = tool;
    this._notify();
    return { activeTool: this._activeTool };
  }

  setStyle(styles = {}) {
    let changed = false;
    if (styles.strokeColor !== undefined) {
      if (typeof styles.strokeColor !== "string") throw new Error("strokeColor must be a string");
      this._strokeColor = styles.strokeColor;
      changed = true;
    }
    if (styles.fillColor !== undefined) {
      if (typeof styles.fillColor !== "string") throw new Error("fillColor must be a string");
      this._fillColor = styles.fillColor;
      changed = true;
    }
    if (styles.strokeWidth !== undefined) {
      if (typeof styles.strokeWidth !== "number" || styles.strokeWidth < 1 || styles.strokeWidth > 40) {
        throw new Error("strokeWidth must be an integer between 1 and 40");
      }
      this._strokeWidth = Math.round(styles.strokeWidth);
      changed = true;
    }
    if (styles.strokeOpacity !== undefined) {
      if (typeof styles.strokeOpacity !== "number" || styles.strokeOpacity < 0.1 || styles.strokeOpacity > 1.0) {
        throw new Error("strokeOpacity must be a number between 0.1 and 1.0");
      }
      this._strokeOpacity = styles.strokeOpacity;
      changed = true;
    }
    if (styles.strokeStyle !== undefined) {
      if (!VALID_STROKE_STYLES.includes(styles.strokeStyle)) {
        throw new Error(`Invalid strokeStyle "${styles.strokeStyle}". Expected one of: ${VALID_STROKE_STYLES.join(", ")}`);
      }
      this._strokeStyle = styles.strokeStyle;
      changed = true;
    }
    if (changed) this._notify();
    return {
      strokeColor: this._strokeColor,
      fillColor: this._fillColor,
      strokeWidth: this._strokeWidth,
      strokeOpacity: this._strokeOpacity,
      strokeStyle: this._strokeStyle
    };
  }

  setZoom({ mode, factor }) {
    if (mode === "in") {
      this._zoom = Math.min(4.0, Math.round((this._zoom + 0.1) * 100) / 100);
    } else if (mode === "out") {
      this._zoom = Math.max(0.2, Math.round((this._zoom - 0.1) * 100) / 100);
    } else if (mode === "reset") {
      this._zoom = 1.0;
      this._panX = 0;
      this._panY = 0;
    } else if (mode === "factor") {
      if (typeof factor !== "number" || Number.isNaN(factor) || factor < 0.2 || factor > 4.0) {
        throw new Error("factor must be a number between 0.2 and 4.0");
      }
      this._zoom = Math.round(factor * 100) / 100;
    } else {
      throw new Error(`Invalid zoom mode "${mode}". Expected "in", "out", "reset", or "factor"`);
    }
    this._notify();
    return { zoom: this._zoom, panX: this._panX, panY: this._panY };
  }

  setPan({ panX, panY, deltaX, deltaY } = {}) {
    let changed = false;
    if (typeof panX === "number" && !Number.isNaN(panX)) {
      this._panX = Math.round(panX);
      changed = true;
    }
    if (typeof panY === "number" && !Number.isNaN(panY)) {
      this._panY = Math.round(panY);
      changed = true;
    }
    if (typeof deltaX === "number" && !Number.isNaN(deltaX)) {
      this._panX = Math.round(this._panX + deltaX);
      changed = true;
    }
    if (typeof deltaY === "number" && !Number.isNaN(deltaY)) {
      this._panY = Math.round(this._panY + deltaY);
      changed = true;
    }
    if (changed) this._notify();
    return { panX: this._panX, panY: this._panY, zoom: this._zoom };
  }

  addElement(element) {
    if (!element || typeof element !== "object" || typeof element.type !== "string") {
      throw new Error("element must be an object with a string type property");
    }
    if (this._drawElements.length >= MAX_ELEMENTS) {
      throw new Error("Maximum document element limit (1000) reached");
    }
    this._pushUndo();
    const entry = {
      ...element,
      id: crypto.randomUUID(),
      color: element.color || this._strokeColor,
      fill: element.fill || this._fillColor,
      width: element.width || this._strokeWidth,
      strokeStyle: element.strokeStyle || this._strokeStyle,
      opacity: element.opacity ?? this._strokeOpacity
    };
    this._drawElements.push(entry);
    this._notify();
    return { added: true, elementCount: this._drawElements.length, element: entry };
  }

  clearCanvas() {
    this._pushUndo();
    this._drawElements = [];
    this._notify();
    return { cleared: true, elementCount: 0 };
  }

  undo() {
    if (!this._undoStack.length) {
      return { undone: false, undoCount: 0, redoCount: this._redoStack.length, elementCount: this._drawElements.length };
    }
    this._redoStack.push(JSON.stringify(this._drawElements));
    this._drawElements = JSON.parse(this._undoStack.pop());
    this._notify();
    return { undone: true, undoCount: this._undoStack.length, redoCount: this._redoStack.length, elementCount: this._drawElements.length };
  }

  redo() {
    if (!this._redoStack.length) {
      return { redone: false, undoCount: this._undoStack.length, redoCount: 0, elementCount: this._drawElements.length };
    }
    this._undoStack.push(JSON.stringify(this._drawElements));
    this._drawElements = JSON.parse(this._redoStack.pop());
    this._notify();
    return { redone: true, undoCount: this._undoStack.length, redoCount: this._redoStack.length, elementCount: this._drawElements.length };
  }

  listElements({ limit = 50, offset = 0 } = {}) {
    const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
    const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    return {
      elements: this._drawElements.slice(safeOffset, safeOffset + safeLimit),
      total: this._drawElements.length,
      offset: safeOffset,
      limit: safeLimit
    };
  }

  getState() {
    return {
      activeTool: this._activeTool,
      strokeColor: this._strokeColor,
      fillColor: this._fillColor,
      strokeWidth: this._strokeWidth,
      strokeOpacity: this._strokeOpacity,
      strokeStyle: this._strokeStyle,
      zoom: this._zoom,
      panX: this._panX,
      panY: this._panY,
      elementCount: this._drawElements.length,
      selectedElementId: this.selectedElementId,
      undoCount: this._undoStack.length,
      redoCount: this._redoStack.length
    };
  }

  serialize() {
    return JSON.stringify({ elements: this._drawElements });
  }

  load(raw) {
    let data;
    if (typeof raw === "string") {
      try { data = JSON.parse(raw); } catch (e) {
        throw new Error(`Failed to parse drawing JSON: ${e.message}`);
      }
    } else if (raw && typeof raw === "object") {
      data = raw;
    } else {
      throw new Error("Invalid document data");
    }
    this._drawElements = this._identifyElements(data.elements);
    this._selectedElementId = null;
    this._undoStack = [];
    this._redoStack = [];
    this._notify();
    return { loaded: true, elementCount: this._drawElements.length };
  }

  get tabs() {
    if (!this._app || !Array.isArray(this._app.documentTabs)) return [];
    return this._app.documentTabs.map(t => ({
      id: String(t.id),
      title: t.title,
      path: t.path,
      dirty: Boolean(t.dirty)
    }));
  }

  get activeTabId() {
    return this._app?.activeTabId ? String(this._app.activeTabId) : null;
  }

  newDocument() {
    if (!this._app) throw new Error("App reference not attached to DrawModel");
    const before = new Set((this._app.documentTabs || []).map(t => String(t.id)));
    const created = this._app.newUntitledTab();
    const tab = created || (this._app.documentTabs || []).find(t => !before.has(String(t.id)));
    if (!tab) throw new Error("Failed to create new document tab");
    return { tabId: String(tab.id) };
  }

  async openDocument({ path: docPath }) {
    if (!this._app) throw new Error("App reference not attached to DrawModel");
    if (typeof docPath !== "string" || !docPath.startsWith("/") || docPath.length > 4096) {
      throw Object.assign(new Error("path must be an absolute file path"), { code: "INVALID_COMMAND_INPUT" });
    }
    const dot = docPath.lastIndexOf(".");
    const ext = dot > docPath.lastIndexOf("/") ? docPath.slice(dot).toLowerCase() : "";
    if (![".excalidraw", ".json"].includes(ext)) {
      throw Object.assign(new Error("Only supported drawing file types (.excalidraw, .json) can be opened"), { code: "INVALID_COMMAND_INPUT" });
    }
    const existing = (this._app.documentTabs || []).find(t => t.path === docPath);
    if (existing) {
      this._app.selectTab(existing.id);
      return { tabId: String(existing.id), reused: true };
    }
    await this._app.loadFile(docPath, { interactive: false });
    const tab = (this._app.documentTabs || []).find(t => t.path === docPath);
    if (!tab) throw Object.assign(new Error("Failed to load file"), { code: "TARGET_NOT_FOUND" });
    return { tabId: String(tab.id), reused: false };
  }

  selectTab({ tabId, relative } = {}) {
    if (!this._app) throw new Error("App reference not attached to DrawModel");
    const tabs = this._app.documentTabs || [];
    if (!tabs.length) throw Object.assign(new Error("No tabs open"), { code: "TARGET_NOT_FOUND" });
    let targetId;
    if (tabId !== undefined) {
      const match = tabs.find(t => String(t.id) === String(tabId));
      if (!match) throw Object.assign(new Error(`Tab ${tabId} not found`), { code: "TARGET_NOT_FOUND" });
      targetId = match.id;
    } else if (relative) {
      const current = Math.max(0, tabs.findIndex(t => t.id === this._app.activeTabId));
      targetId = tabs[(current + (relative === "next" ? 1 : -1) + tabs.length) % tabs.length].id;
    } else {
      throw Object.assign(new Error("Provide tabId or relative"), { code: "INVALID_COMMAND_INPUT" });
    }
    this._app.selectTab(targetId);
    return { activeTabId: String(this._app.activeTabId) };
  }

  async closeTab({ tabId, discardChanges = false } = {}) {
    if (!this._app) throw new Error("App reference not attached to DrawModel");
    const tabs = this._app.documentTabs || [];
    const match = tabs.find(t => String(t.id) === String(tabId));
    if (!match) throw Object.assign(new Error(`Tab ${tabId} not found`), { code: "TARGET_NOT_FOUND" });
    if (match.dirty && discardChanges !== true) {
      throw Object.assign(new Error("The tab has unsaved changes; save it or pass discardChanges: true"), { code: "CONTROL_NOT_ACTIONABLE" });
    }
    if (match.dirty) match.dirty = false;
    await this._app.closeTabDirect(match.id);
    return { closedTabId: String(tabId), remaining: (this._app.documentTabs || []).length };
  }
}
