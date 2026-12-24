import { OsAppShellBase, command, state, path, textFieldOf } from "@appmage/app-sdk";
import { DrawModel, isOwnDrawing } from "../DrawModel.js";
import { hitElement, elementBounds } from "../DrawingGeometry.js";

const empty = { type: "object", additionalProperties: false };

const setToolSchema = {
  type: "object",
  properties: {
    tool: {
      type: "string",
      enum: ["select", "brush", "line", "arrow", "rect", "circle", "triangle", "text", "eraser"]
    }
  },
  required: ["tool"],
  additionalProperties: false
};

const setStyleSchema = {
  type: "object",
  properties: {
    strokeColor: { type: "string" },
    fillColor: { type: "string" },
    strokeWidth: { type: "integer", minimum: 1, maximum: 40 },
    strokeOpacity: { type: "number", minimum: 0.1, maximum: 1.0 },
    strokeStyle: { type: "string", enum: ["solid", "dashed", "dotted"] }
  },
  additionalProperties: false
};

const setZoomSchema = {
  type: "object",
  properties: {
    mode: { type: "string", enum: ["in", "out", "reset", "factor"] },
    factor: { type: "number", minimum: 0.2, maximum: 4.0 }
  },
  required: ["mode"],
  additionalProperties: false
};

const addElementSchema = {
  type: "object",
  properties: {
    element: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["path", "rect", "circle", "line", "arrow", "triangle", "text", "eraser"]
        },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        r: { type: "number" },
        x1: { type: "number" },
        y1: { type: "number" },
        x2: { type: "number" },
        y2: { type: "number" },
        x3: { type: "number" },
        y3: { type: "number" },
        text: { type: "string", maxLength: 256 },
        points: {
          type: "array",
          maxItems: 5000,
          items: {
            type: "object",
            properties: {
              x: { type: "number" },
              y: { type: "number" }
            },
            required: ["x", "y"],
            additionalProperties: false
          }
        },
        color: { type: "string", maxLength: 64 },
        fill: { type: "string", maxLength: 64 },
        width: { type: "number", minimum: 1, maximum: 160 },
        opacity: { type: "number", minimum: 0.1, maximum: 1.0 },
        strokeStyle: { type: "string", enum: ["solid", "dashed", "dotted"] },
        size: { type: "number", minimum: 1, maximum: 200 }
      },
      required: ["type"],
      additionalProperties: false
    }
  },
  required: ["element"],
  additionalProperties: false
};

const listElementsSchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0 }
  },
  additionalProperties: false
};

const exportFileSchema = {
  type: "object",
  properties: {
    filePath: { type: "string", maxLength: 512 }
  },
  additionalProperties: false
};

const documentPathSchema = {
  type: "object",
  properties: {
    path: { type: "string", maxLength: 4096 }
  },
  required: ["path"],
  additionalProperties: false
};

const documentSaveSchema = {
  type: "object",
  properties: {
    filePath: { type: "string", maxLength: 4096 }
  },
  required: ["filePath"],
  additionalProperties: false
};

const tabSelectSchema = {
  type: "object",
  properties: {
    tabId: { type: "string", maxLength: 128 },
    relative: { type: "string", enum: ["next", "previous"] }
  },
  additionalProperties: false
};

const tabCloseSchema = {
  type: "object",
  properties: {
    tabId: { type: "string", maxLength: 128 },
    discardChanges: { type: "boolean" }
  },
  required: ["tabId"],
  additionalProperties: false
};

const setPanSchema = {
  type: "object",
  properties: {
    panX: { type: "number" },
    panY: { type: "number" },
    deltaX: { type: "number" },
    deltaY: { type: "number" }
  },
  additionalProperties: false
};

const identity = { type: "string", maxLength: 128 };
const delta = { type: "number", minimum: -10000, maximum: 10000 };

async function digestBytes(bytes) {
  if (globalThis.crypto?.subtle?.digest) {
    const checksum = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
    return `sha256:${Array.from(checksum, (value) => value.toString(16).padStart(2, "0")).join("")}`;
  }
  const { createHash } = await import("node:crypto");
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function base64ToUint8Array(base64) {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(base64, "base64"));
  }
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

export class OsDrawApp extends OsAppShellBase {
  readDrawingState = state({
    id: "draw.state",
    description: "Read current drawing whiteboard state including active tool, style, zoom, and counts.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.getState());

  readDrawingElements = state({
    id: "draw.elements",
    description: "Read bounded slice of drawing document elements.",
    inputSchema: listElementsSchema,
    subscribe: notify => this.model.subscribe(notify)
  }, (input) => this.model.listElements(input));

  readDrawingTabs = state({
    id: "draw.tabs",
    description: "Read list of open document tabs (id, title, path, dirty) and activeTabId.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => ({ tabs: this.model.tabs, activeTabId: this.model.activeTabId }));

  chooseTool = command({
    id: "draw.tool.set", risk: "local-write",
    description: "Set the active drawing tool.",
    inputSchema: setToolSchema,
    verify: (input, result) => {
          const passed = result?.activeTool === input.tool && this.model.activeTool === input.tool;
          return { passed, verified: passed, activeTool: this.model.activeTool };
        }
  }, async ({ tool }) => this.model.setTool(tool));

  configureStyle = command({
    id: "draw.style.set", risk: "local-write",
    description: "Set stroke and fill style parameters.",
    inputSchema: setStyleSchema,
    verify: (input, result) => {
          const state = this.model.getState();
          let passed = true;
          if (input.strokeColor !== undefined && state.strokeColor !== input.strokeColor) passed = false;
          if (input.fillColor !== undefined && state.fillColor !== input.fillColor) passed = false;
          if (input.strokeWidth !== undefined && state.strokeWidth !== input.strokeWidth) passed = false;
          if (input.strokeOpacity !== undefined && state.strokeOpacity !== input.strokeOpacity) passed = false;
          if (input.strokeStyle !== undefined && state.strokeStyle !== input.strokeStyle) passed = false;
          return { passed, verified: passed, state };
        }
  }, async (styles) => this.model.setStyle(styles));

  changeZoom = command({
    id: "draw.zoom.set", risk: "local-write",
    description: "Configure canvas zoom factor or preset mode (in, out, reset, factor).",
    inputSchema: setZoomSchema,
    verify: (_input, result) => {
          const passed = typeof result?.zoom === "number" && typeof this.model.zoom === "number";
          return {
            passed,
            verified: passed,
            zoom: this.model.zoom,
            panX: this.model.panX,
            panY: this.model.panY
          };
        }
  }, async (zoomInput) => this.model.setZoom(zoomInput));

  addDrawingElement = command({
    id: "draw.element.add", destinations: { "element.text": "none" }, risk: "local-write",
    description: "Add a geometric or raster vector element to the drawing document.",
    inputSchema: addElementSchema,
    verify: (_input, result) => {
          const passed = result?.added === true && this.model.elementCount > 0;
          return {
            passed,
            verified: passed,
            elementCount: this.model.elementCount
          };
        }
  }, async ({ element }) => this.model.addElement(element));

  undoDrawing = command({
    id: "draw.undo", risk: "local-write",
    description: "Undo the last drawing action.",
    inputSchema: empty,
    verify: (_input, result) => {
          const passed = result?.undone === true || result?.undoCount === 0;
          return {
            passed,
            verified: passed,
            undoCount: this.model.undoCount,
            redoCount: this.model.redoCount
          };
        }
  }, async () => this.model.undo());

  redoDrawing = command({
    id: "draw.redo", risk: "local-write",
    description: "Redo the previously undone drawing action.",
    inputSchema: empty,
    verify: (_input, result) => {
          const passed = result?.redone === true || result?.redoCount === 0;
          return {
            passed,
            verified: passed,
            undoCount: this.model.undoCount,
            redoCount: this.model.redoCount
          };
        }
  }, async () => this.model.redo());

  clearDrawing = command({
    id: "draw.canvas.clear", risk: "destructive",
    description: "Clear all elements from the drawing canvas.",
    inputSchema: empty,
    verify: (_input, result) => {
          const passed = result?.cleared === true && this.model.elementCount === 0;
          return {
            passed,
            verified: passed,
            elementCount: 0
          };
        }
  }, async () => this.model.clearCanvas());

  exportDrawingPng = command({
    id: "draw.export.png", risk: "local-write", paths: { filePath: "write" },
    description: "Export the rendered drawing canvas to disk via verified file manager contract.",
    inputSchema: exportFileSchema,
    verify: (_input, result) => {
          const passed = Boolean(result?.digest || result?.success);
          return {
            passed,
            verified: passed,
            digest: result?.digest || null
          };
        }
  }, async (input) => {
          if (typeof this.exportPng !== "function") {
            throw new Error("exportPng delegate not bound on active controller");
          }
          return this.exportPng(input);
        });

  exportDrawingJson = command({
    id: "draw.export.json", risk: "local-write", paths: { filePath: "write" },
    description: "Export the drawing document elements as JSON file.",
    inputSchema: exportFileSchema,
    verify: (_input, result) => {
          const passed = Boolean(result?.digest || result?.success);
          return {
            passed,
            verified: passed,
            digest: result?.digest || null
          };
        }
  }, async (input) => {
          if (typeof this.exportJson !== "function") {
            throw new Error("exportJson delegate not bound on active controller");
          }
          return this.exportJson(input);
        });

  saveDrawingDocument = command({
    id: "document.save", risk: "local-write", paths: { filePath: "write" },
    description: "Save active, path-bound Draw document. Write is verified by reading file back.",
    inputSchema: documentSaveSchema,
    verify: (_input, result) => {
          if (typeof this.verifyAgentSave !== "function") {
            return { passed: Boolean(result?.readbackMatches) };
          }
          return this.verifyAgentSave(result);
        }
  }, async ({ filePath }) => {
          if (typeof this.saveAgentActiveDocument !== "function") {
            throw new Error("saveAgentActiveDocument delegate not bound on active controller");
          }
          return this.saveAgentActiveDocument(filePath);
        });

  newDrawingDocument = command({
    id: "draw.document.new", risk: "local-write",
    description: "Create a new empty untitled drawing document tab and make it active.",
    inputSchema: empty,
    verify: (_input, result) => {
          const tab = this.model.tabs.find(t => t.id === result.tabId);
          const passed = Boolean(tab) && this.model.activeTabId === result.tabId && tab.path === null && tab.dirty === false;
          return { passed, verified: passed, tabId: result.tabId };
        }
  }, async () => this.model.newDocument());

  openDrawingDocument = command({
    id: "draw.document.open", risk: "local-write", paths: { path: "read" },
    description: "Open an existing supported drawing file (.excalidraw, .json) in a tab, or activate its tab if already open.",
    inputSchema: documentPathSchema,
    verify: (input, result) => {
          const tab = this.model.tabs.find(t => t.id === result.tabId);
          const passed = Boolean(tab) && tab.path === input.path && this.model.activeTabId === result.tabId;
          return { passed, verified: passed, tabId: result.tabId, dirty: tab?.dirty ?? null };
        }
  }, async (input) => this.model.openDocument(input));

  activateDrawingTab = command({
    id: "draw.tab.select", risk: "local-write",
    description: "Activate one document tab, by exact tab id or relatively (next/previous).",
    inputSchema: tabSelectSchema,
    verify: (_input, result) => {
          const passed = this.model.activeTabId === result.activeTabId;
          return { passed, verified: passed, activeTabId: this.model.activeTabId };
        }
  }, async (input) => this.model.selectTab(input));

  closeDrawingTab = command({
    id: "draw.tab.close", risk: "local-write",
    description: "Close one tab by exact id. A tab with unsaved changes is refused unless discardChanges is true.",
    inputSchema: tabCloseSchema,
    verify: (input) => {
          const passed = !this.model.tabs.some(t => t.id === input.tabId);
          return { passed, verified: passed, tabs: this.model.tabs.length };
        }
  }, async (input) => this.model.closeTab(input));

  panDrawing = command({
    id: "draw.canvas.pan", risk: "local-write",
    description: "Translate canvas viewport pan coordinates or adjust by delta offsets.",
    inputSchema: setPanSchema,
    verify: (_input, result) => {
          const passed = typeof result?.panX === "number" && typeof result?.panY === "number";
          return { passed, verified: passed, panX: this.model.panX, panY: this.model.panY };
        }
  }, async (input) => this.model.setPan(input));

  selectDrawingElement = command({
    id: "draw.selection.set", risk: "local-write",
    description: "Select one exact document element or clear selection with clear true. No document mutation.",
    inputSchema: { type: "object", properties: { elementId: identity, clear: { type: "boolean" } }, additionalProperties: false },
    verify: input => ({ passed: this.model.selectedElementId === (input.clear ? null : input.elementId) })
  }, input => this.model.selectElement({ elementId: input.clear ? null : input.elementId }));

  moveDrawingElement = command({
    id: "draw.element.move", risk: "local-write",
    description: "Move an exact element by bounded document-coordinate deltas, creating one undo step.",
    inputSchema: { type: "object", properties: { elementId: identity, deltaX: delta, deltaY: delta }, required: ["elementId", "deltaX", "deltaY"], additionalProperties: false },
    verify: (_input, result) => ({ passed: JSON.stringify(this.model.elements.find(e => e.id === result.element.id)) === JSON.stringify(result.element) })
  }, input => this.model.moveElement(input));


  static styles = `${OsAppShellBase.styles}
    .odr-workspace { display: flex; flex-direction: column; inline-size: 100%; block-size: 100%; overflow: hidden; background: var(--bs-body-bg); color: var(--bs-body-color); font-family: var(--app-font-content, sans-serif); }
    
    /* Whiteboard toolbar — two rows */
    .odr-toolbar { display: flex; flex-direction: column; background: var(--bs-secondary-bg); border-block-end: 1px solid var(--bs-border-color-translucent); flex-shrink: 0; }
    .odr-toolbar-row { display: flex; align-items: center; gap: 4px; padding: 6px 12px; flex-wrap: wrap; }
    .odr-toolbar-row:not(:last-child) { border-block-end: 1px solid var(--bs-border-color-translucent); }
    .odr-tools-group { display: flex; align-items: center; gap: 3px; }
    .odr-tool-btn { inline-size: 30px; block-size: 30px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); color: var(--bs-body-color); background: transparent; display: grid; place-items: center; cursor: pointer; transition: all var(--os-t-fast); font-size: var(--os-text-sm); flex-shrink: 0; }
    @media (hover: hover) { .odr-tool-btn:hover { background: var(--os-hover-bg); } }
    .odr-tool-btn[data-active="true"] { background: var(--bs-primary); color: var(--os-on-color); border-color: var(--bs-primary); }
    .odr-sep { inline-size: 1px; block-size: 22px; background: var(--bs-border-color); margin-inline: 4px; flex-shrink: 0; }
    
    .odr-style-control { display: flex; align-items: center; gap: 5px; font-size: var(--os-text-xs); color: var(--bs-secondary-color); flex-shrink: 0; }
    .odr-style-color { width: 28px; height: 28px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); cursor: pointer; background: transparent; padding: 0; }
    .odr-range { accent-color: var(--bs-primary); width: 72px; cursor: pointer; height: 4px; }
    .odr-select { height: 26px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); background: var(--bs-body-bg); color: var(--bs-body-color); font-size: var(--os-text-xs); padding-inline: 4px; cursor: pointer; }
    
    .odr-canvas-area { flex: 1 1 auto; min-block-size: 0; overflow: hidden; background: #121214; position: relative; touch-action: none; }
    .odr-canvas { display: block; cursor: crosshair; position: absolute; top: 0; left: 0; }
    .odr-status-info { font-size: var(--os-text-2xs); color: var(--bs-secondary-color); margin-inline-start: auto; }
  `;

  constructor(config) {
    super({
      appId: "org.appmage.Draw",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      documentMode: true,
      supportedExtensions: [".excalidraw", ".json"],
      defaultFolder: "documents",   // the file picker opens here when no file is open (user folders U6)
      fileFilters: [{ label:"Draw documents", patterns:["*.excalidraw", "*.json"] }],
      allowAllFiles: false,
      localStorageKey: "oas-draw-tabs-state",
      defaultTabTitle: "Untitled.excalidraw",
      readEncoding: "utf8",
      ...config
    });

    this.model = new DrawModel({
      activeTool: config?.activeTool,
      strokeColor: config?.strokeColor,
      fillColor: config?.fillColor,
      strokeWidth: config?.strokeWidth,
      strokeOpacity: config?.strokeOpacity,
      strokeStyle: config?.strokeStyle,
      zoom: config?.zoom,
      panX: config?.panX,
      panY: config?.panY,
      elements: config?.elements
    }, this);
    this._domainUnsubscribe = null;
    this._toolBtns = {};
    this._isMounting = false;

    this.isDrawing = false;
    this.startPoint = { x: 0, y: 0 };
    this.currentPoint = { x: 0, y: 0 };
    this._isPanning = false;

    this.applyStyles("OsDrawApp-style", this.constructor.styles);
  }

  get activeTool() { return this.model.activeTool; }
  set activeTool(tool) { this.model.setTool(tool); }
  get strokeColor() { return this.model.strokeColor; }
  set strokeColor(val) { this.model.setStyle({ strokeColor: val }); }
  get fillColor() { return this.model.fillColor; }
  set fillColor(val) { this.model.setStyle({ fillColor: val }); }
  get strokeWidth() { return this.model.strokeWidth; }
  set strokeWidth(val) { this.model.setStyle({ strokeWidth: val }); }
  get strokeOpacity() { return this.model.strokeOpacity; }
  set strokeOpacity(val) { this.model.setStyle({ strokeOpacity: val }); }
  get strokeStyle() { return this.model.strokeStyle; }
  set strokeStyle(val) { this.model.setStyle({ strokeStyle: val }); }
  get drawElements() { return this.model.elements; }
  set drawElements(val) { this.model.load({ elements: val }); }
  get _undoStack() { return this.model._undoStack; }
  get _redoStack() { return this.model._redoStack; }
  get _panX() { return this.model.panX; }
  set _panX(val) { this.model._panX = val; }
  get _panY() { return this.model.panY; }
  set _panY(val) { this.model._panY = val; }
  get _zoom() { return this.model.zoom; }
  set _zoom(val) { this.model._zoom = val; }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Draw"));

    const workspace = this.el("div", "odr-workspace");
    this.workspaceHost.appendChild(workspace);

    // ── Toolbar ── Two rows ──
    const toolbar = this.el("div", "odr-toolbar");
    this._toolbar = toolbar;

    // Row 1: tools
    const row1 = this.el("div", "odr-toolbar-row");
    this._toolBtns = {};
    const mkTool = (id, icon, title) => {
      const b = this.toolBtn(icon, title, { commandId: "draw.tool.set", input: { tool: id } });
      this._toolBtns[id] = b;
      return b;
    };
    // One action per button: a command it runs, or a click handler that asks the person something first.
    const btnUndo = this.toolBtn("arrow-counterclockwise", "Undo (Ctrl+Z)", { commandId: "draw.undo" });
    const btnRedo = this.toolBtn("arrow-clockwise", "Redo (Ctrl+Y)", { commandId: "draw.redo" });
    const btnClear = this.toolBtn("trash-fill", "Clear Canvas", () => this.clearCanvas());
    const btnExportPng = this.toolBtn("download", "Export PNG", () => this.exportPng());

    row1.append(
      mkTool("select",   "cursor",           "Select / Move (V)"),
      mkTool("brush",    "pencil-fill",       "Freehand Brush (B)"),
      mkTool("line",     "slash-lg",          "Line (L)"),
      mkTool("arrow",    "arrow-right",       "Arrow (A)"),
      mkTool("rect",     "square",            "Rectangle (R)"),
      mkTool("circle",   "circle",            "Circle (C)"),
      mkTool("triangle", "triangle",          "Triangle"),
      mkTool("text",     "type",              "Text (T)"),
      mkTool("eraser",   "eraser-fill",       "Eraser (E)"),
      this.odrSep(),
      btnUndo,
      btnRedo,
      this.odrSep(),
      btnClear,
      btnExportPng,
      this.toolBtn("printer", "Print Preview", () => this._printPreview(this.canvasArea)),
    );

    // Row 2: style controls
    const row2 = this.el("div", "odr-toolbar-row");

    // Stroke
    const strokeLabel = this.el("div", "odr-style-control");
    strokeLabel.textContent = this.t("Stroke:");
    this.strokePicker = this.el("input", "odr-style-color");
    this.strokePicker.type = "color";
    this.strokePicker.value = this.model.strokeColor;
    this.strokePicker.addEventListener("input", (e) => { this.model.setStyle({ strokeColor: e.target.value }); });
    this.bindCommand(this.strokePicker, { commandId: "draw.style.set", event: "change", input: ({ element }) => ({ strokeColor: element.value }) });
    strokeLabel.appendChild(this.strokePicker);

    // Fill
    const fillLabel = this.el("div", "odr-style-control");
    fillLabel.textContent = this.t("Fill:");
    this.fillPicker = this.el("input", "odr-style-color");
    this.fillPicker.type = "color";
    this.fillPicker.value = "#000000";
    this.fillCheckbox = this.el("input");
    this.fillCheckbox.type = "checkbox";
    this.fillCheckbox.title = this.t("Enable Fill");
    this.fillCheckbox.addEventListener("change", () => { this.model.setStyle({ fillColor: this.fillCheckbox.checked ? this.fillPicker.value : "transparent" }); });
    this.fillPicker.addEventListener("input", (e) => { if (this.fillCheckbox.checked) this.model.setStyle({ fillColor: e.target.value }); });
    this.bindCommand(this.fillPicker, { commandId: "draw.style.set", event: "change", input: ({ element }) => ({ fillColor: this.fillCheckbox.checked ? element.value : "transparent" }) });
    fillLabel.append(this.fillCheckbox, this.fillPicker);

    // Stroke width
    const widthLabel = this.el("div", "odr-style-control");
    widthLabel.textContent = this.t("Width:");
    this.widthRange = this.el("input", "odr-range");
    this.widthRange.type = "range"; this.widthRange.min = 1; this.widthRange.max = 40; this.widthRange.value = this.model.strokeWidth;
    this.widthDisplay = this.el("span", "", `${this.model.strokeWidth}px`);
    this.widthDisplay.style.fontSize = "var(--os-text-2xs)";
    this.widthRange.addEventListener("input", () => {
      const w = parseInt(this.widthRange.value, 10);
      this.model.setStyle({ strokeWidth: w });
      this.widthDisplay.textContent = `${w}px`;
    });
    this.bindCommand(this.widthRange, { commandId: "draw.style.set", event: "change", input: ({ element }) => ({ strokeWidth: parseInt(element.value, 10) }) });
    widthLabel.append(this.widthRange, this.widthDisplay);

    // Opacity
    const opacityLabel = this.el("div", "odr-style-control");
    opacityLabel.textContent = this.t("Opacity:");
    this.opacityRange = this.el("input", "odr-range");
    this.opacityRange.type = "range"; this.opacityRange.min = 10; this.opacityRange.max = 100; this.opacityRange.value = Math.round(this.model.strokeOpacity * 100);
    this.opacityDisplay = this.el("span", "", `${Math.round(this.model.strokeOpacity * 100)}%`);
    this.opacityDisplay.style.fontSize = "var(--os-text-2xs)";
    this.opacityRange.addEventListener("input", () => {
      const op = parseInt(this.opacityRange.value, 10) / 100;
      this.model.setStyle({ strokeOpacity: op });
      this.opacityDisplay.textContent = `${this.opacityRange.value}%`;
    });
    this.bindCommand(this.opacityRange, { commandId: "draw.style.set", event: "change", input: ({ element }) => ({ strokeOpacity: parseInt(element.value, 10) / 100 }) });
    opacityLabel.append(this.opacityRange, this.opacityDisplay);

    // Stroke style
    const styleLabel = this.el("div", "odr-style-control");
    styleLabel.textContent = this.t("Style:");
    this.strokeStyleSelect = this.el("select", "odr-select");
    [["solid","─── Solid"],["dashed","- - - Dashed"],["dotted","··· Dotted"]].forEach(([v,l]) => {
      const o = document.createElement("option"); o.value = v; o.textContent = l;
      if (v === this.model.strokeStyle) o.selected = true;
      this.strokeStyleSelect.appendChild(o);
    });
    this.strokeStyleSelect.addEventListener("change", () => { this.model.setStyle({ strokeStyle: this.strokeStyleSelect.value }); });
    this.bindCommand(this.strokeStyleSelect, { commandId: "draw.style.set", event: "change", input: ({ element }) => ({ strokeStyle: element.value }) });
    styleLabel.appendChild(this.strokeStyleSelect);

    // Zoom controls
    const zoomGroup = this.el("div", "odr-style-control");
    const btnZoomIn = this.toolBtn("zoom-in", "Zoom In (+)", { commandId: "draw.zoom.set", input: { mode: "in" } });
    const btnZoomOut = this.toolBtn("zoom-out", "Zoom Out (-)", { commandId: "draw.zoom.set", input: { mode: "out" } });
    const btnZoomReset = this.toolBtn("arrows-fullscreen", "Reset Pan/Zoom", { commandId: "draw.zoom.set", input: { mode: "reset" } });
    zoomGroup.append(btnZoomIn, btnZoomOut, btnZoomReset);

    this._statusInfo = this.el("div", "odr-status-info", this.t("Ready"));

    row2.append(strokeLabel, fillLabel, this.odrSep(), widthLabel, opacityLabel, styleLabel, this.odrSep(), zoomGroup, this._statusInfo);

    toolbar.append(row1, row2);
    workspace.appendChild(toolbar);

    // ── Canvas Area ──
    this.canvasArea = this.el("div", "odr-canvas-area");
    this.canvas = this.el("canvas", "odr-canvas");
    this.ctx = this.canvas.getContext?.("2d") || null;
    this.canvasArea.appendChild(this.canvas);
    workspace.appendChild(this.canvasArea);

    this._setupCanvasEvents();
    
    // Resize handler to adjust canvas size
    if (typeof ResizeObserver !== "undefined") {
      const resizeObserver = new ResizeObserver(() => this.resizeCanvas());
      resizeObserver.observe(this.canvasArea);
    }

    this._domainUnsubscribe = this.model.subscribe((state) => {
      this._syncFromDomain(state);
    });

    this.setTool(this.model.activeTool);
  }

  destroy() {
    this._domainUnsubscribe?.();
    if (this._toolbar) this.releaseCommandBindings?.(this._toolbar);
    super.destroy();
  }

  /** `action`: a click handler, or { commandId, input } to run that command. Never both. */
  toolBtn(icon, title, action) {
    const btn = this.button("odr-tool-btn", `<i class="bi bi-${icon}"></i>`, action);
    btn.title = this.t(title);
    return btn;
  }

  odrSep() { const d = document.createElement("div"); d.className = "odr-sep"; return d; }

  setTool(tool) {
    this.model.setTool(tool);
  }

  _syncFromDomain(state) {
    if (!state) return;
    if (this._toolBtns) {
      Object.entries(this._toolBtns).forEach(([tool, b]) => {
        if (tool === state.activeTool) b.setAttribute("data-active", "true");
        else b.removeAttribute("data-active");
      });
      const cursors = { select: "default", eraser: "cell", text: "text" };
      if (this.canvas) this.canvas.style.cursor = cursors[state.activeTool] || "crosshair";
    }
    if (this.strokePicker && state.strokeColor) this.strokePicker.value = state.strokeColor;
    if (this.fillPicker && state.fillColor && state.fillColor !== "transparent") {
      this.fillPicker.value = state.fillColor;
      if (this.fillCheckbox) this.fillCheckbox.checked = true;
    } else if (this.fillCheckbox && state.fillColor === "transparent") {
      this.fillCheckbox.checked = false;
    }
    if (this.widthRange && state.strokeWidth !== undefined) {
      this.widthRange.value = state.strokeWidth;
      if (this.widthDisplay) this.widthDisplay.textContent = `${state.strokeWidth}px`;
    }
    if (this.opacityRange && state.strokeOpacity !== undefined) {
      this.opacityRange.value = Math.round(state.strokeOpacity * 100);
      if (this.opacityDisplay) this.opacityDisplay.textContent = `${this.opacityRange.value}%`;
    }
    if (this.strokeStyleSelect && state.strokeStyle) {
      this.strokeStyleSelect.value = state.strokeStyle;
    }
    if (this._statusInfo) {
      this._statusInfo.textContent = `x:${Math.round(this.currentPoint.x)} y:${Math.round(this.currentPoint.y)} zoom:${Math.round(this.model.zoom * 100)}%`;
    }
    this.redraw();
    this._onCanvasChange();
  }

  async clearCanvas() {
    if (await this.destructiveDialog(this.t("Are you sure you want to clear the canvas?"), { title:this.t("Clear canvas"), labels:{primary:this.t("Clear"),secondary:this.t("Cancel")} })) {
      this.model.clearCanvas();
    }
  }

  resizeCanvas() {
    if (!this.canvasArea || !this.canvas) return;
    const rect = this.canvasArea.getBoundingClientRect();
    this.canvas.width = rect.width;
    this.canvas.height = rect.height;
    this.redraw();
  }

  _ctxPos(e) {
    if (!this.canvas) return { x: 0, y: 0 };
    const rect = this.canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left - this.model.panX) / this.model.zoom,
      y: (e.clientY - rect.top - this.model.panY) / this.model.zoom
    };
  }

  _applyStrokeStyle(ctx, el) {
    const style = el.strokeStyle || "solid";
    if (style === "dashed") ctx.setLineDash([el.width * 4 || 12, el.width * 2 || 6]);
    else if (style === "dotted") ctx.setLineDash([el.width || 3, el.width * 3 || 9]);
    else ctx.setLineDash([]);
    ctx.globalAlpha = el.opacity ?? 1;
  }

  _setupCanvasEvents() {
    if (!this.canvasArea || !this.canvas) return;
    // Wheel zoom
    this.canvasArea.addEventListener("wheel", (e) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -0.1 : 0.1;
      this._adjustZoom(delta);
    }, { passive: false });

    // Pan with middle mouse or space+drag
    this.canvasArea.addEventListener("pointerdown", (e) => {
      if (e.button === 1 || (e.button === 0 && this._spaceDown)) {
        this._isPanning = true;
        this._panStart = { x: e.clientX - this.model.panX, y: e.clientY - this.model.panY };
        this.canvasArea.setPointerCapture?.(e.pointerId);
        return;
      }
    });
    this.canvasArea.addEventListener("pointermove", (e) => {
      if (this._isPanning) {
        this.model._panX = e.clientX - this._panStart.x;
        this.model._panY = e.clientY - this._panStart.y;
        this.redraw();
        return;
      }
      if (this.isDrawing) {
        this.currentPoint = this._ctxPos(e);
        this._previewDraw();
      }
      if (this._statusInfo) this._statusInfo.textContent = `x:${Math.round(this.currentPoint.x)} y:${Math.round(this.currentPoint.y)} zoom:${Math.round(this.model.zoom * 100)}%`;
    });
    this.canvasArea.addEventListener("pointerup", (e) => {
      if (this._isPanning) { this._isPanning = false; return; }
      // Canvas pointer-up bubbles here after the canvas has already committed.
      if (this.isDrawing) {
        this.isDrawing = false;
        this._finishDraw(this._ctxPos(e));
      }
    });

    this.canvas.addEventListener("pointerdown", async (e) => {
      if (e.button !== 0 || this._spaceDown) return;
      this.canvas.setPointerCapture?.(e.pointerId);
      this.isDrawing = true;
      const pos = this._ctxPos(e);
      this.startPoint = pos;
      this.currentPoint = pos;

      if (this.model.activeTool === "select") {
        const elementId = hitElement(this.model.elements, pos, 6 / this.model.zoom);
        this.model.selectElement({ elementId });
        this._dragElementId = elementId;
        this.isDrawing = Boolean(elementId);
        return;
      }

      if (this.model.activeTool === "text") {
        const text = await this.promptDialog(this.t("Enter text:"), { title:this.t("Add text"), placeholder:this.t("Text") });
        if (text) {
          this.model.addElement({
            type: "text",
            x: pos.x,
            y: pos.y,
            text,
            color: this.model.strokeColor,
            size: this.model.strokeWidth * 5 || 16,
            opacity: this.model.strokeOpacity
          });
        }
        this.isDrawing = false;
      } else if (this.model.activeTool === "brush" || this.model.activeTool === "eraser") {
        this.currentPath = [pos];
      }
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (!this.isDrawing) return;
      this.currentPoint = this._ctxPos(e);
      if (this.model.activeTool === "brush" || this.model.activeTool === "eraser") {
        if (this.currentPath) this.currentPath.push(this.currentPoint);
        this._previewDraw();
      } else {
        this._previewDraw();
      }
    });

    this.canvas.addEventListener("pointerup", (e) => {
      if (!this.isDrawing) return;
      this.isDrawing = false;
      this.canvas.releasePointerCapture?.(e.pointerId);
      this._finishDraw(this._ctxPos(e));
    });
    this.canvas.addEventListener("pointercancel", () => {
      this.isDrawing = false;
      this._dragElementId = null;
      this.currentPath = null;
      this._isPanning = false;
      this.redraw();
    });

    // Space key for pan mode
    document.addEventListener("keydown", (e) => { if (e.key === " " && !textFieldOf(e) && !e.target.matches("input,textarea")) { e.preventDefault(); this._spaceDown = true; if (this.canvas) this.canvas.style.cursor = "grab"; } });
    document.addEventListener("keyup", (e) => { if (e.key === " ") { this._spaceDown = false; this.setTool(this.model.activeTool); } });

    // Undo / Redo keyboard
    this.registerHotkey("odr-undo", { key: "z", ctrlKey: true }, this.t("Undo"), () => this._undo());
    this.registerHotkey("odr-redo", { key: "y", ctrlKey: true }, this.t("Redo"), () => this._redo());
    // Tool shortcuts
    this.registerHotkey("odr-brush", { key: "b" }, "Brush", () => this.setTool("brush"));
    this.registerHotkey("odr-rect",  { key: "r" }, "Rect",  () => this.setTool("rect"));
    this.registerHotkey("odr-circ",  { key: "c" }, "Circle",() => this.setTool("circle"));
    this.registerHotkey("odr-line",  { key: "l" }, "Line",  () => this.setTool("line"));
    this.registerHotkey("odr-arrow", { key: "a" }, "Arrow", () => this.setTool("arrow"));
    this.registerHotkey("odr-text",  { key: "t" }, "Text",  () => this.setTool("text"));
    this.registerHotkey("odr-erase", { key: "e" }, "Eraser",() => this.setTool("eraser"));
    this.registerHotkey("odr-sel",   { key: "v" }, "Select",() => this.setTool("select"));
  }

  _previewDraw() {
    this.redraw();
    if (!this.ctx) return;
    const ctx = this.ctx;
    const pos = this.currentPoint;
    const sp = this.startPoint;
    const tool = this.model.activeTool;
    ctx.save();
    ctx.translate(this.model.panX, this.model.panY);
    ctx.scale(this.model.zoom, this.model.zoom);
    ctx.globalAlpha = this.model.strokeOpacity;
    ctx.strokeStyle = this.model.strokeColor;
    ctx.lineWidth = this.model.strokeWidth;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    if (this.model.strokeStyle === "dashed") ctx.setLineDash([this.model.strokeWidth * 4, this.model.strokeWidth * 2]);
    else if (this.model.strokeStyle === "dotted") ctx.setLineDash([this.model.strokeWidth, this.model.strokeWidth * 3]);
    else ctx.setLineDash([]);
    if (this.model.fillColor !== "transparent") ctx.fillStyle = this.model.fillColor;

    if (tool === "brush") {
      ctx.beginPath();
      const len = this.currentPath ? this.currentPath.length : 0;
      if (len > 1) { ctx.moveTo(this.currentPath[len - 2].x, this.currentPath[len - 2].y); ctx.lineTo(this.currentPath[len - 1].x, this.currentPath[len - 1].y); ctx.stroke(); }
    } else if (tool === "eraser") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.lineWidth = this.model.strokeWidth * 4;
      const len = this.currentPath ? this.currentPath.length : 0;
      if (len > 1) { ctx.beginPath(); ctx.moveTo(this.currentPath[len - 2].x, this.currentPath[len - 2].y); ctx.lineTo(this.currentPath[len - 1].x, this.currentPath[len - 1].y); ctx.stroke(); }
      ctx.globalCompositeOperation = "source-over";
    } else if (tool === "rect") {
      const w = pos.x - sp.x, h = pos.y - sp.y;
      ctx.beginPath();
      if (this.model.fillColor !== "transparent") ctx.fillRect(sp.x, sp.y, w, h);
      ctx.strokeRect(sp.x, sp.y, w, h);
    } else if (tool === "circle") {
      const r = Math.hypot(pos.x - sp.x, pos.y - sp.y);
      ctx.beginPath(); ctx.arc(sp.x, sp.y, r, 0, 2 * Math.PI);
      if (this.model.fillColor !== "transparent") ctx.fill();
      ctx.stroke();
    } else if (tool === "line") {
      ctx.beginPath(); ctx.moveTo(sp.x, sp.y); ctx.lineTo(pos.x, pos.y); ctx.stroke();
    } else if (tool === "arrow") {
      this._drawArrow(ctx, sp, pos);
    } else if (tool === "triangle") {
      ctx.beginPath(); ctx.moveTo(sp.x, sp.y - (pos.y - sp.y)); ctx.lineTo(pos.x, pos.y); ctx.lineTo(sp.x * 2 - pos.x, pos.y); ctx.closePath();
      if (this.model.fillColor !== "transparent") ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }

  _drawArrow(ctx, from, to) {
    const angle = Math.atan2(to.y - from.y, to.x - from.x);
    const headLen = this.model.strokeWidth * 5;
    ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(to.x, to.y); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - headLen * Math.cos(angle - Math.PI / 6), to.y - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(to.x - headLen * Math.cos(angle + Math.PI / 6), to.y - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath(); ctx.fillStyle = this.model.strokeColor; ctx.fill();
  }

  _finishDraw(pos) {
    const sp = this.startPoint;
    const tool = this.model.activeTool;
    const common = {
      color: this.model.strokeColor,
      fill: this.model.fillColor,
      width: this.model.strokeWidth,
      strokeStyle: this.model.strokeStyle,
      opacity: this.model.strokeOpacity
    };
    if (tool === "select") {
      if (this._dragElementId) this.model.moveElement({ elementId: this._dragElementId, deltaX: pos.x - sp.x, deltaY: pos.y - sp.y });
      this._dragElementId = null;
    } else if (tool === "brush" && this.currentPath?.length) {
      this.model.addElement({ type: "path", points: [...this.currentPath], ...common });
      this.currentPath = null;
    } else if (tool === "eraser" && this.currentPath?.length) {
      this.model.addElement({ type: "eraser", points: [...this.currentPath], width: this.model.strokeWidth * 4 });
      this.currentPath = null;
    } else if (tool === "rect") {
      this.model.addElement({ type: "rect", x: sp.x, y: sp.y, w: pos.x - sp.x, h: pos.y - sp.y, ...common });
    } else if (tool === "circle") {
      const r = Math.hypot(pos.x - sp.x, pos.y - sp.y);
      this.model.addElement({ type: "circle", x: sp.x, y: sp.y, r, ...common });
    } else if (tool === "line") {
      this.model.addElement({ type: "line", x1: sp.x, y1: sp.y, x2: pos.x, y2: pos.y, ...common });
    } else if (tool === "arrow") {
      this.model.addElement({ type: "arrow", x1: sp.x, y1: sp.y, x2: pos.x, y2: pos.y, ...common });
    } else if (tool === "triangle") {
      this.model.addElement({ type: "triangle", x1: sp.x, y1: sp.y - (pos.y - sp.y), x2: pos.x, y2: pos.y, x3: sp.x * 2 - pos.x, y3: pos.y, ...common });
    }
  }

  _adjustZoom(delta) {
    this.model.setZoom({ mode: delta > 0 ? "in" : "out" });
  }

  _undo() {
    this.model.undo();
  }

  _redo() {
    this.model.redo();
  }

  _exportPNG() {
    const a = document.createElement("a");
    a.href = this._canvasPngDataUrl();
    a.download = "drawing.png";
    a.click();
  }

  async exportPng({ filePath } = {}) {
    if (filePath) {
      const dataUrl = this._canvasPngDataUrl();
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      const bytes = base64ToUint8Array(base64);
      const expectedSha256 = await digestBytes(bytes);
      const written = await this.rpc("FileManagerRpc.writeFileVerified", {
        filePath,
        contentBase64: base64,
        expectedSha256
      });
      if (written?.success !== true || !written.sha256 || written.sha256 !== expectedSha256) {
        throw Object.assign(new Error("Durable PNG export verification failed"), { code: "DRAW_EXPORT_FAILED" });
      }
      return { exported: true, durable: true, filePath, bytes: written.bytes ?? bytes.length, sha256: written.sha256, digest: written.sha256 };
    }
    this._exportPNG();
    return { exported: true, browserDownload: true };
  }

  async exportJson({ filePath } = {}) {
    const json = this.serializeEditorState();
    if (filePath) {
      const base64 = typeof Buffer !== "undefined" ? Buffer.from(json).toString("base64") : btoa(unescape(encodeURIComponent(json)));
      const bytes = base64ToUint8Array(base64);
      const expectedSha256 = await digestBytes(bytes);
      const written = await this.rpc("FileManagerRpc.writeFileVerified", {
        filePath,
        contentBase64: base64,
        expectedSha256
      });
      if (written?.success !== true || !written.sha256 || written.sha256 !== expectedSha256) {
        throw Object.assign(new Error("Durable JSON export verification failed"), { code: "DRAW_EXPORT_FAILED" });
      }
      return { exported: true, durable: true, filePath, bytes: written.bytes ?? bytes.length, sha256: written.sha256, digest: written.sha256 };
    }
    this._exportJSON();
    return { exported: true, browserDownload: true };
  }

  _canvasPngDataUrl() {
    this.redraw({ includeSelection: false });
    try {
      if (!this.canvas?.toDataURL) throw Object.assign(new Error("Drawing canvas is not ready"), { code: "TARGET_NOT_READY" });
      return this.canvas.toDataURL("image/png");
    } finally {
      this.redraw();
    }
  }

  redraw({ includeSelection = true } = {}) {
    if (!this.canvas || !this.ctx) return;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

    const zoom = this.model.zoom;
    const panX = this.model.panX;
    const panY = this.model.panY;

    // Dot-matrix grid
    const gridGap = 30 * zoom;
    const offX = panX % gridGap, offY = panY % gridGap;
    for (let x = offX; x < this.canvas.width; x += gridGap) {
      for (let y = offY; y < this.canvas.height; y += gridGap) {
        ctx.fillStyle = "#333338";
        ctx.fillRect(x, y, 1.5, 1.5);
      }
    }

    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    this.model.elements.forEach(el => {
      ctx.save();
      ctx.strokeStyle = el.color || "#fff";
      ctx.lineWidth = el.width || 3;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      this._applyStrokeStyle(ctx, el);
      if (el.fill && el.fill !== "transparent") ctx.fillStyle = el.fill;

      if (el.type === "path") {
        if (el.points?.length > 0) {
          ctx.beginPath();
          ctx.moveTo(el.points[0].x, el.points[0].y);
          for (let i = 1; i < el.points.length; i++) ctx.lineTo(el.points[i].x, el.points[i].y);
          ctx.stroke();
        }
      } else if (el.type === "eraser") {
        if (el.points?.length > 0) {
          ctx.globalCompositeOperation = "destination-out";
          ctx.beginPath();
          ctx.moveTo(el.points[0].x, el.points[0].y);
          for (let i = 1; i < el.points.length; i++) ctx.lineTo(el.points[i].x, el.points[i].y);
          ctx.stroke();
          ctx.globalCompositeOperation = "source-over";
        }
      } else if (el.type === "rect") {
        ctx.beginPath();
        if (el.fill && el.fill !== "transparent") ctx.fillRect(el.x, el.y, el.w, el.h);
        ctx.strokeRect(el.x, el.y, el.w, el.h);
      } else if (el.type === "circle") {
        ctx.beginPath(); ctx.arc(el.x, el.y, el.r, 0, 2 * Math.PI);
        if (el.fill && el.fill !== "transparent") ctx.fill();
        ctx.stroke();
      } else if (el.type === "line") {
        ctx.beginPath(); ctx.moveTo(el.x1, el.y1); ctx.lineTo(el.x2, el.y2); ctx.stroke();
      } else if (el.type === "arrow") {
        this._drawArrow(ctx, { x: el.x1, y: el.y1 }, { x: el.x2, y: el.y2 });
      } else if (el.type === "triangle") {
        ctx.beginPath(); ctx.moveTo(el.x1, el.y1); ctx.lineTo(el.x2, el.y2); ctx.lineTo(el.x3, el.y3); ctx.closePath();
        if (el.fill && el.fill !== "transparent") ctx.fill(); ctx.stroke();
      } else if (el.type === "text") {
        ctx.globalAlpha = el.opacity ?? 1;
        ctx.fillStyle = el.color || "#fff";
        ctx.font = `${el.size || 16}px sans-serif`;
        ctx.fillText(el.text, el.x, el.y);
      }
      ctx.restore();
    });

    const selected = this.model.elements.find(element => element.id === this.model.selectedElementId);
    const bounds = selected && elementBounds(selected);
    if (includeSelection && bounds) {
      ctx.strokeStyle = "#66aaff";
      ctx.lineWidth = 1 / zoom;
      ctx.setLineDash([4 / zoom, 4 / zoom]);
      ctx.strokeRect(bounds.x - 3, bounds.y - 3, bounds.w + 6, bounds.h + 6);
    }

    ctx.restore();
  }

  newUntitledTab(initialContent = null) {
    const cleanSerialized = this.serializeEditorState();
    const content = initialContent ?? cleanSerialized;
    const tab = {
      id: `doc-${crypto.randomUUID()}`,
      path: null,
      title: this.t(this.config.defaultTabTitle || "Untitled"),
      content,
      originalContent: content,
      mode: "draw",
      dirty: false,
    };
    this.documentTabs.push(tab);
    this.selectTab(tab.id);
    this.scheduleSaveTabsState();
    return tab;
  }

  serializeEditorState(tab) {
    return this.model.serialize();
  }

  _onCanvasChange() {
    if (this._isMounting) return;
    const tab = this.currentTab;
    if (!tab) return;
    const currentSerialized = this.serializeEditorState(tab);
    tab.content = currentSerialized;
    this.markActiveTabDirty(currentSerialized !== tab.originalContent);
    this._updateMenu();
  }

  /** Every read of a drawing, also of a remembered tab: a file Draw can't show whole is not opened,
   * because saving would replace it with what is shown. */
  async readDocumentFile(filePath, encoding) {
    const text = await super.readDocumentFile(filePath, encoding);
    if (typeof text === "string" && !isOwnDrawing(text)) {
      throw new Error(this.t("“{name}” is not a drawing Draw can read. The file was not changed.", { name: path.basename(filePath) }));
    }
    return text;
  }

  _mountEditor(tab) {
    let data = { elements: [] };
    try {
      if (tab.content) {
        data = JSON.parse(tab.content);
      }
    } catch (e) {
      this.log.warn("Could not parse whiteboard drawing data, starting clean whiteboard.", e);
    }
    this._isMounting = true;
    try {
      this.model.load(data);
      // Normalize legacy element identities once, without marking a clean
      // document dirty merely because it was opened or selected.
      const normalized = this.model.serialize();
      tab.content = normalized;
      if (!tab.dirty) tab.originalContent = normalized;
    } finally {
      this._isMounting = false;
    }
    this.redraw();
    this._updateMenu();
  }

  _exportJSON() {
    const json = this.serializeEditorState();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    a.download = "drawing.json";
    a.click(); URL.revokeObjectURL(a.href);
  }

  closeTabDirect(id) {
    return super.closeTab(id);
  }

  async saveAgentActiveDocument(expectedPath) {
    const tab = this.currentTab;
    if (!tab || !tab.path) {
      throw Object.assign(new Error("Draw Save requires one loaded path-bound tab"), { code: "TARGET_NOT_READY" });
    }
    if (typeof expectedPath !== "string" || !expectedPath.length || expectedPath.length > 4096) {
      throw Object.assign(new Error("Draw Save requires the exact active-tab path"), { code: "INVALID_PATH" });
    }
    if (expectedPath !== tab.path) {
      throw Object.assign(new Error("Draw active-tab path differs from approved path"), { code: "STALE_TARGET" });
    }
    const expected = this.serializeEditorState(tab);
    tab.content = expected;
    const tabId = String(tab.id);
    const filePath = tab.path;
    if ((await this.saveFile(tab, { notifyOnError: false })) !== true) {
      throw Object.assign(new Error("Draw write did not succeed"), { code: "SAVE_FAILED" });
    }
    if (this.currentTab?.id !== tab.id || tab.path !== filePath) {
      throw Object.assign(new Error("Draw tab/path changed during Save"), { code: "STALE_TARGET" });
    }
    const readback = await this.rpc("FileManagerRpc.readFile", { filePath, encoding: "utf8" });
    if (readback?.content !== expected) {
      throw Object.assign(new Error("Saved file read-back does not match editor content"), { code: "SAVE_NOT_VERIFIED" });
    }
    return { tabId, filePath, contentLength: expected.length, readbackMatches: true };
  }

  verifyAgentSave(result) {
    const tab = this.currentTab;
    if (!result || String(tab?.id) !== result.tabId || tab.path !== result.filePath) {
      throw Object.assign(new Error("Draw tab/path changed before Save verification"), { code: "STALE_TARGET" });
    }
    return {
      passed: result.readbackMatches === true && tab.dirty === false && tab.content === tab.originalContent,
      tabId: String(tab.id),
      filePath: tab.path,
      clean: tab.dirty === false
    };
  }

  _updateMenu() {
    const tab = this.currentTab;
    this.setMenuModel([
      { labelKey: "New Tab",     icon: "plus-lg",             hint: "Ctrl+T", action: () => this.newUntitledTab() },
      { labelKey: "Open File…",  icon: "folder",              hint: "Ctrl+O", action: () => this.openFileSelector() },
      { labelKey: "Save",        icon: "save",                hint: "Ctrl+S", disabled: !tab, action: () => this.saveActiveFile() },
      { labelKey: "Save As…",    icon: "save2",                               disabled: !tab, action: () => this.saveActiveFileAs() },
      { labelKey: "Close Tab",   icon: "x-lg",               hint: "Ctrl+W", disabled: !tab, action: () => this.closeTab(this.activeTabId) },
      { type: "separator" },
      { labelKey: "Print Preview", icon: "printer",           disabled: !tab, action: () => this._printPreview(this.canvasArea) },
      { type: "submenu", labelKey: "Export", icon: "box-arrow-up", children: [
        { labelKey: "Export PNG", icon: "filetype-png",       disabled: !tab, action: () => this.exportPng() },
        { labelKey: "Export JSON", icon: "filetype-json",     disabled: !tab, action: () => this.exportJson() }
      ]}
    ]);
  }
}
