import { contractError, documentReference, requireDocument } from "@appmage/app-sdk";
import { DEFAULT_BACKGROUND } from "./DrawingRenderer.js";
import { writeDrawing } from "./DrawingFormat.js";
import { MAX_DRAWING_CHARS, isPictureSource } from "./DrawPictures.js";
import { elementBounds, movedElement, resizedElement } from "./DrawingGeometry.js";

const VALID_TOOLS = ["select", "brush", "line", "arrow", "rect", "circle", "triangle", "text", "eraser"];
const VALID_STROKE_STYLES = ["solid", "dashed", "dotted"];

/** How many shapes can be drawn. A file with more opens whole; only drawing more is refused. */
export const MAX_ELEMENTS = 10_000;
/** A colour for the drawing's background: #rrggbb. */
const isBackground = (value) => /^#[0-9a-f]{6}$/iu.test(value);

const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_COMMAND_INPUT" });
/** A new text is five times as large as the line width chosen for it. */
export const TEXT_SIZE_PER_WIDTH = 5;

/** An element as commands report it: a picture without its data, which can be megabytes. */
export function describeElement(element) {
  if (element?.type !== "image") return element;
  const { src, ...rest } = element;
  return { ...rest, picture: `${/^data:([^;]*)/u.exec(src)?.[1] || "unknown"}, ${src?.length || 0} characters` };
}

/** A colour the canvas can paint; it paints any other word in the colour used last. */
const isColour = (value) => typeof value === "string" && (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(value) || value === "transparent" || globalThis.CSS?.supports?.("color", value) === true);

/** What each shape needs before it can be seen. */
const GEOMETRY = {
  rect: ["x", "y", "w", "h"], image: ["x", "y", "w", "h"], circle: ["x", "y", "r"], text: ["x", "y"],
  line: ["x1", "y1", "x2", "y2"], arrow: ["x1", "y1", "x2", "y2"], triangle: ["x1", "y1", "x2", "y2", "x3", "y3"],
};
function checkShape(element) {
  const { type } = element, missing = (GEOMETRY[type] || []).filter((name) => !Number.isFinite(element[name]));
  if (missing.length) throw invalid(`A ${type} needs ${missing.join(", ")}`);
  if (["path", "eraser", "polygon"].includes(type) && !element.points?.length) throw invalid(`A ${type} needs points`);
  if (type === "text" && !String(element.text ?? "").trim()) throw invalid("A text needs text");
  if (type === "rect" && !element.w && !element.h) throw invalid("A rect needs w or h other than zero");
  if (type === "image" && !(element.w && element.h)) throw invalid("An image needs w and h other than zero");
  if (["line", "arrow"].includes(type) && element.x1 === element.x2 && element.y1 === element.y2) throw invalid(`A ${type} needs two different ends`);
  if (type === "circle" && !(element.r > 0)) throw invalid("A circle needs r above zero");
  for (const name of ["color", "fill"]) if (element[name] !== undefined && !isColour(element[name])) throw invalid(`${name} is not a colour; use #rrggbb`);
}

/** The given styles, checked. */
function checkedStyles({ strokeColor, fillColor, strokeWidth, strokeOpacity, strokeStyle }) {
  if (strokeColor !== undefined && !isColour(strokeColor)) throw invalid("strokeColor is not a colour; use #rrggbb");
  if (fillColor !== undefined && !isColour(fillColor)) throw invalid("fillColor is not a colour; use #rrggbb or transparent");
  if (strokeWidth !== undefined && (typeof strokeWidth !== "number" || !(strokeWidth >= 1 && strokeWidth <= 40))) throw new Error("strokeWidth must be an integer between 1 and 40");
  if (strokeOpacity !== undefined && (typeof strokeOpacity !== "number" || !(strokeOpacity >= 0.1 && strokeOpacity <= 1))) throw new Error("strokeOpacity must be a number between 0.1 and 1.0");
  if (strokeStyle !== undefined && !VALID_STROKE_STYLES.includes(strokeStyle)) throw new Error(`Invalid strokeStyle "${strokeStyle}". Expected one of: ${VALID_STROKE_STYLES.join(", ")}`);
  return { strokeColor, fillColor, strokeWidth: strokeWidth === undefined ? undefined : Math.round(strokeWidth), strokeOpacity, strokeStyle };
}

/** The element in other styles: a new object. */
export function restyledElement(element, styles) {
  const { strokeColor, fillColor, strokeWidth, strokeOpacity, strokeStyle } = checkedStyles(styles);
  const out = { ...element };
  if (strokeColor !== undefined) out.color = strokeColor;
  if (fillColor !== undefined) out.fill = fillColor;
  if (strokeWidth !== undefined) { out.width = strokeWidth; if (element.type === "text") out.size = strokeWidth * TEXT_SIZE_PER_WIDTH; }
  if (strokeOpacity !== undefined) out.opacity = strokeOpacity;
  if (strokeStyle !== undefined) out.strokeStyle = strokeStyle;
  return out;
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
    this._background = isBackground(initial.background) ? initial.background : DEFAULT_BACKGROUND;
    this._selectedElementId = null;
    this._undoStack = [];
    this._redoStack = [];
    this._listeners = new Set();
    /** Goes up with every change to the drawing itself, not with zoom, tool or selection. */
    this.revision = 0;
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
  get background() { return this._background; }
  get elements() { return [...this._drawElements]; }
  get elementCount() { return this._drawElements.length; }
  get selectedElementId() { return this._drawElements.some(e => e.id === this._selectedElementId) ? this._selectedElementId : null; }

  _identifyElements(elements) {
    const ids = new Set();
    return (Array.isArray(elements) ? elements : []).map(element => {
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

  _indexOf(elementId) {
    const index = this._drawElements.findIndex(e => e.id === elementId);
    if (index < 0) throw Object.assign(new Error("Drawing element no longer exists"), { code: "TARGET_NOT_FOUND" });
    return index;
  }

  /** Puts `element` in the place of the one with its id, as one undo step. */
  _replace(index, element) {
    if (JSON.stringify(element) === JSON.stringify(this._drawElements[index])) return false;
    this._pushUndo();
    this._drawElements[index] = element;
    this._notify();
    return true;
  }

  moveElement({ elementId, deltaX, deltaY }) {
    const index = this._indexOf(elementId);
    if (![deltaX, deltaY].every(value => Number.isFinite(value) && Math.abs(value) <= 10000)) throw invalid("Move deltas exceed document bounds");
    const element = movedElement(this._drawElements[index], deltaX, deltaY);
    return { moved: this._replace(index, element), element: describeElement(element) };
  }

  /** Fits a shape into the box; a circle or a text keeps its proportions. */
  resizeElement({ elementId, x, y, w, h }) {
    const index = this._indexOf(elementId);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) throw invalid("A size is a position and a width and height above zero");
    const element = resizedElement(this._drawElements[index], { x, y, w, h });
    return { resized: this._replace(index, element), element: describeElement(element), bounds: elementBounds(element) };
  }

  removeElement({ elementId }) {
    const index = this._indexOf(elementId);
    this._pushUndo();
    this._drawElements.splice(index, 1);
    if (this._selectedElementId === elementId) this._selectedElementId = null;
    this._notify();
    return { deleted: true, elementId, elementCount: this._drawElements.length };
  }

  /** An old file may hold a colour that is none: the copy gets the one the next shape gets. */
  drawableCopy(element) {
    return { ...element, color: isColour(element.color) ? element.color : this._strokeColor, fill: isColour(element.fill) ? element.fill : "transparent" };
  }

  /** A copy beside the shape, on top and selected. */
  duplicateElement({ elementId, deltaX = 20, deltaY = 20 }) {
    const { id, ...element } = movedElement(this._drawElements[this._indexOf(elementId)], deltaX, deltaY);
    const added = this.addElement(this.drawableCopy(element));
    this.selectElement({ elementId: added.element.id });
    return { duplicated: true, element: added.element, elementCount: added.elementCount };
  }

  get selectedElement() { return this._drawElements.find(e => e.id === this._selectedElementId) || null; }

  /** The style the toolbar shows: the selected shape's, or the one the next shape gets. */
  shownStyle() {
    const own = { strokeColor: this._strokeColor, fillColor: this._fillColor, strokeWidth: this._strokeWidth, strokeOpacity: this._strokeOpacity, strokeStyle: this._strokeStyle };
    const el = this.selectedElement;
    if (!el) return own;
    const width = el.type === "text" ? (el.size || 16) / TEXT_SIZE_PER_WIDTH : el.width || 3;
    return { strokeColor: el.color || own.strokeColor, fillColor: el.fill || "transparent", strokeWidth: Math.max(1, Math.min(40, Math.round(width))), strokeOpacity: el.opacity ?? 1, strokeStyle: el.strokeStyle || "solid" };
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
    this.revision += 1;
    this._undoStack.push(this._snapshot());
    if (this._undoStack.length > 80) this._undoStack.shift();
    this._redoStack.length = 0;   // the same list: a tab may be holding it (history())
  }

  /** The undo history, so a tab keeps its own while another one is shown. */
  history() { return { undo: this._undoStack, redo: this._redoStack }; }

  /** One step of the history. Elements are never changed in place, so a step shares them. */
  _snapshot() { return { elements: [...this._drawElements], background: this._background }; }
  _restore({ elements, background }) { this.revision += 1; this._drawElements = [...elements]; this._background = background; }

  /** The drawing's background, kept in the file and used by every export. One undo step. */
  setBackground({ color }) {
    if (!isBackground(color)) throw Object.assign(new Error("The background is a colour as #rrggbb"), { code: "INVALID_COMMAND_INPUT" });
    if (color !== this._background) {
      this._pushUndo();
      this._background = color;
      this._notify();
    }
    return { background: this._background };
  }

  setTool(tool) {
    if (!VALID_TOOLS.includes(tool)) {
      throw new Error(`Invalid tool "${tool}". Expected one of: ${VALID_TOOLS.join(", ")}`);
    }
    this._activeTool = tool;
    if (tool !== "select") this._selectedElementId = null;   // colours chosen now are for the next shape
    this._notify();
    return { activeTool: this._activeTool };
  }

  /** With `elementId` that shape changes, as one undo step; without it, what the next shape gets. */
  setStyle({ elementId, ...given } = {}) {
    if (elementId !== undefined) {
      const index = this._indexOf(elementId), element = restyledElement(this._drawElements[index], given);
      return { restyled: this._replace(index, element), element: describeElement(element) };
    }
    const styles = Object.entries(checkedStyles(given)).filter(([, value]) => value !== undefined);
    for (const [name, value] of styles) this[`_${name}`] = value;
    if (styles.length) this._notify();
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

  /** Zooms by `factor` and keeps the place at (x, y) in the window where it is. */
  zoomAt({ factor, x, y }) {
    const zoom = Math.max(0.2, Math.min(4, this._zoom * factor)), by = zoom / this._zoom;
    this._panX = x - (x - this._panX) * by;
    this._panY = y - (y - this._panY) * by;
    this._zoom = zoom;
    this._notify();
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
      throw Object.assign(new Error(`A drawing holds at most ${MAX_ELEMENTS} shapes`), { code: "DRAWING_FULL" });
    }
    if (element.type === "image") {
      if (!isPictureSource(element.src)) throw invalid("A picture is a PNG, JPEG, WebP or GIF as a data: URL");
      const held = this._drawElements.reduce((sum, el) => sum + (el.src?.length || 0), 0);
      if (held + element.src.length > MAX_DRAWING_CHARS) throw Object.assign(new Error("With this picture the drawing's file would be too large to open again"), { code: "DRAWING_TOO_LARGE" });
    }
    checkShape(element);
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
    return { added: true, elementCount: this._drawElements.length, element: describeElement(entry) };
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
    this._redoStack.push(this._snapshot());
    this._restore(this._undoStack.pop());
    this._notify();
    return { undone: true, undoCount: this._undoStack.length, redoCount: this._redoStack.length, elementCount: this._drawElements.length };
  }

  redo() {
    if (!this._redoStack.length) {
      return { redone: false, undoCount: this._undoStack.length, redoCount: 0, elementCount: this._drawElements.length };
    }
    this._undoStack.push(this._snapshot());
    this._restore(this._redoStack.pop());
    this._notify();
    return { redone: true, undoCount: this._undoStack.length, redoCount: this._redoStack.length, elementCount: this._drawElements.length };
  }

  listElements({ limit = 50, offset = 0 } = {}) {
    const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
    const safeLimit = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
    return {
      elements: this._drawElements.slice(safeOffset, safeOffset + safeLimit).map(describeElement),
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
      background: this._background,
      elementCount: this._drawElements.length,
      selectedElementId: this.selectedElementId,
      undoCount: this._undoStack.length,
      redoCount: this._redoStack.length
    };
  }

  serialize() {
    return writeDrawing({ background: this._background, elements: this._drawElements });
  }

  load(raw, history = null) {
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
    this._background = isBackground(data.background) ? data.background : DEFAULT_BACKGROUND;
    this._selectedElementId = null;
    this.revision += 1;
    this._undoStack = history?.undo || [];
    this._redoStack = history?.redo || [];
    this._notify();
    return { loaded: true, elementCount: this._drawElements.length };
  }

  get tabs() {
    if (!this._app || !Array.isArray(this._app.documentTabs)) return [];
    return this._app.documentTabs.map(t => ({
      id: String(t.id),
      title: t.title,
      path: t.path,
      dirty: Boolean(t.dirty),
      document: documentReference(this._app, t)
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
    const opened = await this._app.loadFile(docPath, { interactive: false });
    const tab = opened || (this._app.documentTabs || []).find(t => t.path === docPath);
    if (!tab) throw Object.assign(new Error("Failed to load file"), { code: "TARGET_NOT_FOUND" });
    // A file made by Excalidraw opens as a new unsaved copy: say so, and what it could not show.
    return { tabId: String(tab.id), reused: false, ...(tab.importedFrom ? { importedCopy: true, notShown: tab.importSkipped } : {}) };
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

  async closeTab({ tabId, discardChanges = false, document } = {}) {
    if (!this._app) throw new Error("App reference not attached to DrawModel");
    const tabs = this._app.documentTabs || [];
    const match = tabs.find(t => String(t.id) === String(tabId));
    if (!match) throw Object.assign(new Error(`Tab ${tabId} not found`), { code: "TARGET_NOT_FOUND" });
    if (match.dirty && discardChanges !== true) {
      throw Object.assign(new Error("The tab has unsaved changes; save it or pass discardChanges: true"), { code: "CONTROL_NOT_ACTIONABLE" });
    }
    const { dirty } = match;
    if (dirty && requireDocument(this._app, document) !== match) throw contractError("STALE_TARGET", "`document` is another tab than tabId; nothing was closed");
    match.dirty = false;
    try { await this._app.closeTabDirect(match.id); }
    finally { if (this._app.documentTabs?.includes(match)) match.dirty = match.dirty || dirty; }   // still open: its work is still unsaved
    return { closedTabId: String(tabId), remaining: (this._app.documentTabs || []).length };
  }
}
