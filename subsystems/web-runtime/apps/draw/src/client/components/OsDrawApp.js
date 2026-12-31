import { OsAppShellBase, command, state, path, contractError, writeWholeFile, sha256Of, askIfChangedOnDisk, controlOwnsKey, textFieldOf, DOCUMENT_SCHEMA, documentReference, requireDocument } from "@appmage/app-sdk";
import { DrawModel, MAX_ELEMENTS, TEXT_SIZE_PER_WIDTH, describeElement, restyledElement } from "../DrawModel.js";
import { CORNERS, cornerOf, draggedBox, elementBounds, hitElement, movedElement, resizedElement } from "../DrawingGeometry.js";
import { DrawPictures, PICTURE_PATTERNS } from "../DrawPictures.js";
import { readDrawing, writeDrawing } from "../DrawingFormat.js";
import { paintElement, renderDrawing } from "../DrawingRenderer.js";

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
    elementId: { type: "string", maxLength: 128 },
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
    filePath: { type: "string", maxLength: 4096 }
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
    discardChanges: { type: "boolean" },
    document: DOCUMENT_SCHEMA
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
const extent = { type: "number", minimum: 1, maximum: 20000 };
/** How near a corner the pointer takes it, and how large it is painted, in screen pixels. */
const HANDLE_REACH = 9, HANDLE_SIZE = 8, FRAME_GAP = 3;

/** The largest picture file read; the drawing keeps at most 2,000 pixels a side of it. */
const MAX_PICTURE_FILE = 50 * 1024 * 1024;
const MAX_PASTED_TEXT = 2000;
const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** What Draw can export, and the folder an export goes to when no path is given. */
const EXPORTS = {
  png: { extension: ".png", patterns: [".png"], label: "PNG image", folder: "pictures" },
  json: { extension: ".excalidraw", patterns: [".excalidraw", ".json"], label: "Draw documents", folder: "documents" },
};
/** The frame around a selected shape, a little outside it at any zoom. */
const frameOf = ({ x, y, w, h }, zoom) => { const gap = FRAME_GAP / zoom; return { x: x - gap, y: y - gap, w: w + gap * 2, h: h + gap * 2 }; };
const exported = (result) => { const passed = result?.exported === true && Boolean(result.digest && result.filePath); return { passed, verified: passed, digest: result?.digest || null, filePath: result?.filePath || null }; };

export class OsDrawApp extends OsAppShellBase {
  readDrawingState = state({
    id: "draw.state",
    description: "Read current drawing whiteboard state including active tool, style, zoom, and counts.",
    inputSchema: empty,
    subscribe: notify => this.model.subscribe(notify)
  }, () => this.model.getState());

  readDrawingElements = state({
    id: "draw.elements", private: { none: "shapes and labels of the drawing on the screen, as the Assistant draws them" }, returns: "others",
    description: "Read bounded slice of drawing document elements.",
    inputSchema: listElementsSchema,
    subscribe: notify => this.model.subscribe(notify)
  }, (input) => this.model.listElements(input));

  readDrawingTabs = state({
    id: "draw.tabs", private: { none: "names and places of the open drawings, as the file list shows them" }, returns: "others",
    description: "Read list of open document tabs (id, title, path, dirty, and document: what a command that loses work asks for; it is another one after every change) and activeTabId.",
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
    description: "Set stroke and fill style. With elementId that shape changes, as one undo step; without it, the style is for shapes drawn next.",
    inputSchema: setStyleSchema,
    verify: (input, result) => {
          if (input.elementId !== undefined) return { passed: this._holds(result.element) };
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
    id: "draw.zoom.set", risk: "local-write", everyday: true,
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
    description: "Add one shape to the drawing. rect: x, y, w, h. circle: x, y, r. line and arrow: x1, y1, x2, y2. triangle: also x3, y3. text: x, y (where the first line stands), text, size. path and eraser: points. Colours are #rrggbb. Without a style the shape gets the current one.",
    inputSchema: addElementSchema,
    verify: (_input, result) => {
          const passed = result?.added === true && this._holds(result.element);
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
    description: "Take every shape off the open drawing; one undo step. document is the open tab's own from draw.tabs.",
    inputSchema: { type: "object", properties: { document: DOCUMENT_SCHEMA }, required: ["document"], additionalProperties: false },
    verify: (_input, result) => {
          const passed = result?.cleared === true && this.model.elementCount === 0;
          return {
            passed,
            verified: passed,
            elementCount: 0
          };
        }
  }, async ({ document }) => {
    if (requireDocument(this, document) !== this.currentTab) throw contractError("STALE_TARGET", "Another drawing is in front now; nothing was cleared");
    return this.model.clearCanvas();
  });

  exportDrawingPng = command({
    id: "draw.export.png", risk: "local-write", loses: { replaces: "filePath" }, paths: { filePath: "write" },
    description: "Export the whole drawing as a PNG picture on its background and check the file on disk. Without filePath it goes to the Pictures folder under the drawing's name, never over an existing file; the result says where.",
    inputSchema: exportFileSchema, timeoutMs: 30_000,
    verify: (_input, result) => exported(result)
  }, async (input) => {
          if (typeof this.exportPng !== "function") {
            throw new Error("exportPng delegate not bound on active controller");
          }
          return this.exportPng(input);
        });

  exportDrawingJson = command({
    id: "draw.export.json", risk: "local-write", loses: { replaces: "filePath" }, paths: { filePath: "write" },
    description: "Export a copy of the drawing document (.excalidraw or .json) and check the file on disk. Without filePath it goes to the Documents folder under the drawing's name, never over an existing file; the result says where.",
    inputSchema: exportFileSchema, timeoutMs: 30_000,
    verify: (_input, result) => exported(result)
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

  saveDrawingDocumentAs = command({
    id: "draw.document.save-as", risk: "local-write", paths: { filePath: "write" },
    intents: ["save this drawing", "save the drawing under another name"],
    description: "Save the drawing in front under a new absolute path ending in .excalidraw or .json; its tab belongs to that file from then on. This is how a new drawing is saved. An existing file is refused, never replaced.",
    inputSchema: documentSaveSchema, timeoutMs: 30_000,
    verify: (input, result) => {
          const tab = this.documentTabs.find((item) => String(item.id) === result?.tabId);
          return { passed: tab?.path === input.filePath && Boolean(result.sha256), filePath: tab?.path ?? null, clean: tab ? !tab.dirty : null };
        }
  }, ({ filePath }) => this.saveDrawingAs(filePath));

  printDrawingDocument = command({
    id: "draw.print", risk: "local-write", intents: ["print this drawing"],
    description: "Open the print window for the whole drawing on its background, on one page. The person chooses the printer there.",
    inputSchema: empty, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.printWindowOpened === true })
  }, () => this.openPrint());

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
    description: "Open an existing drawing file (.excalidraw, .json) in a tab, or activate its tab if already open. A file made by Excalidraw opens as a new unsaved copy (importedCopy; notShown lists what Draw has no shape for). Any other JSON is refused.",
    inputSchema: documentPathSchema,
    verify: (input, result) => {
          const tab = this.model.tabs.find(t => t.id === result.tabId);
          const passed = Boolean(tab) && (result.importedCopy ? tab.path === null : tab.path === input.path) && this.model.activeTabId === result.tabId;
          return { passed, verified: passed, tabId: result.tabId, dirty: tab?.dirty ?? null };
        }
  }, async (input) => this.model.openDocument(input));

  activateDrawingTab = command({
    id: "draw.tab.select", risk: "local-write", everyday: true,
    description: "Activate one document tab, by exact tab id or relatively (next/previous).",
    inputSchema: tabSelectSchema,
    verify: (_input, result) => {
          const passed = this.model.activeTabId === result.activeTabId;
          return { passed, verified: passed, activeTabId: this.model.activeTabId };
        }
  }, async (input) => this.model.selectTab(input));

  closeDrawingTab = command({
    id: "draw.tab.close", risk: "local-write", loses: { discardChanges: true },
    description: "Close one tab by exact id. A tab with unsaved changes is refused unless discardChanges is true and document is the tab's own from draw.tabs.",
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
    id: "draw.selection.set", risk: "local-write", everyday: true,
    description: "Select one exact document element or clear selection with clear true. No document mutation.",
    inputSchema: { type: "object", properties: { elementId: identity, clear: { type: "boolean" } }, additionalProperties: false },
    verify: input => ({ passed: this.model.selectedElementId === (input.clear ? null : input.elementId) })
  }, input => this.model.selectElement({ elementId: input.clear ? null : input.elementId }));

  changeBackground = command({
    id: "draw.background.set", risk: "local-write", intents: ["change the background of the drawing"],
    description: "Set the drawing's background colour (#rrggbb). It is kept in the file and used by every export.",
    inputSchema: { type: "object", properties: { color: { type: "string", maxLength: 7 } }, required: ["color"], additionalProperties: false },
    verify: (input) => ({ passed: this.model.background === input.color, background: this.model.background })
  }, input => this.model.setBackground(input));

  moveDrawingElement = command({
    id: "draw.element.move", risk: "local-write",
    description: "Move an exact element by bounded document-coordinate deltas, creating one undo step.",
    inputSchema: { type: "object", properties: { elementId: identity, deltaX: delta, deltaY: delta }, required: ["elementId", "deltaX", "deltaY"], additionalProperties: false },
    verify: (_input, result) => ({ passed: this._holds(result.element) })
  }, input => this.model.moveElement(input));

  resizeDrawingElement = command({
    id: "draw.element.resize", risk: "local-write", intents: ["make the shape bigger", "make the shape smaller"],
    description: "Fit an exact element into a box in document coordinates (x, y, w, h), as one undo step. A circle or a text keeps its proportions and becomes as large as fits; bounds is the box it has now.",
    inputSchema: { type: "object", properties: { elementId: identity, x: delta, y: delta, w: extent, h: extent }, required: ["elementId", "x", "y", "w", "h"], additionalProperties: false },
    verify: (_input, result) => ({ passed: this._holds(result.element), bounds: result.bounds })
  }, input => this.model.resizeElement(input));

  duplicateDrawingElement = command({
    id: "draw.element.duplicate", risk: "local-write", intents: ["duplicate the shape"],
    description: "Copy an exact element beside itself (20, 20 further by default) and select the copy, as one undo step.",
    inputSchema: { type: "object", properties: { elementId: identity, deltaX: delta, deltaY: delta }, required: ["elementId"], additionalProperties: false },
    verify: (_input, result) => ({ passed: this._holds(result.element) && this.model.selectedElementId === result.element.id })
  }, input => this.model.duplicateElement(input));

  insertPicture = command({
    id: "draw.picture.insert", risk: "local-write", intents: ["put a picture into the drawing", "insert a picture in the drawing"], paths: { filePath: "read" },
    description: "Put a picture file (PNG, JPEG, WebP or GIF) into the drawing, in the middle of the view or with its top left corner at x, y, and select it. The drawing keeps its own copy.",
    inputSchema: { type: "object", properties: { filePath: { type: "string", maxLength: 4096 }, x: delta, y: delta }, required: ["filePath"], additionalProperties: false }, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: this._holds(result.element) })
  }, input => this.addPictureFile(input));

  copyDrawingElement = command({
    id: "draw.element.copy", risk: "local-write", everyday: true, intents: ["copy this shape of the drawing"],
    description: "Copy an exact element to the clipboard, to paste into this or another drawing (draw.paste).",
    inputSchema: { type: "object", properties: { elementId: identity }, required: ["elementId"], additionalProperties: false },
    verify: (_input, result) => ({ passed: result?.copied === true })
  }, input => this.copyElement(input));

  pasteIntoDrawing = command({
    id: "draw.paste", risk: "local-write",
    description: "Paste the clipboard into the drawing: a copied shape, a picture or picture files, or text. Everything pasted is one element each; the last is selected.",
    inputSchema: empty, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.elements?.length > 0 && result.elements.every((el) => this._holds(el)) })
  }, () => this.pasteClipboard());

  deleteDrawingElement = command({
    id: "draw.element.delete", risk: "local-write", intents: ["delete the shape from the drawing"],
    description: "Delete one exact element from the drawing, as one undo step.",
    inputSchema: { type: "object", properties: { elementId: identity }, required: ["elementId"], additionalProperties: false },
    verify: (input) => ({ passed: !this.model.elements.some(e => e.id === input.elementId), elementCount: this.model.elementCount })
  }, input => this.model.removeElement(input));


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
      defaultExtension: ".excalidraw",
      title: "Draw",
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
    /** Each tab's undo history, while the tab is open. */
    this._histories = new WeakMap();

    this.isDrawing = false;
    this.startPoint = { x: 0, y: 0 };
    this.currentPoint = { x: 0, y: 0 };
    this._isPanning = false;
    this.pictures = new DrawPictures({ changed: () => this.redraw(), createCanvas: (w, h) => this.createCanvas(w, h) });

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
    // The selected shape's own buttons; off while nothing is selected.
    this._selectionBtns = [
      this.toolBtn("copy", "Duplicate shape (Ctrl+D)", () => this._onSelected("draw.element.duplicate")),
      this.toolBtn("x-square", "Delete shape (Delete)", () => this._onSelected("draw.element.delete")),
    ];
    const btnExportPng = this.toolBtn("download", "Export PNG", () => this.exportAs("png"));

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
      this.toolBtn("image", "Insert picture", () => this.choosePicture()),
      this.odrSep(),
      btnUndo,
      btnRedo,
      this.odrSep(),
      ...this._selectionBtns,
      this.odrSep(),
      btnClear,
      btnExportPng,
      this.toolBtn("printer", "Print Preview", () => this.printDrawing()),
    );

    // Row 2: style controls
    const row2 = this.el("div", "odr-toolbar-row");

    // Stroke
    const strokeLabel = this.el("div", "odr-style-control");
    strokeLabel.textContent = this.t("Stroke:");
    this.strokePicker = this.el("input", "odr-style-color");
    this.strokePicker.type = "color";
    this.strokePicker.value = this.model.strokeColor;
    this.strokePicker.addEventListener("input", (e) => this._tryStyle({ strokeColor: e.target.value }));
    this.bindCommand(this.strokePicker, { commandId: "draw.style.set", event: "change", input: ({ element }) => this._styled({ strokeColor: element.value }) });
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
    const chosenFill = () => this._styled({ fillColor: this.fillCheckbox.checked ? this.fillPicker.value : "transparent" });
    this.bindCommand(this.fillCheckbox, { commandId: "draw.style.set", event: "change", input: chosenFill });
    this.fillPicker.addEventListener("input", (e) => { if (this.fillCheckbox.checked) this._tryStyle({ fillColor: e.target.value }); });
    this.bindCommand(this.fillPicker, { commandId: "draw.style.set", event: "change", input: chosenFill });
    fillLabel.append(this.fillCheckbox, this.fillPicker);

    // Background: part of the drawing, in the file and in every export
    const backgroundLabel = this.el("div", "odr-style-control");
    backgroundLabel.textContent = this.t("Background:");
    this.backgroundPicker = this.el("input", "odr-style-color");
    this.backgroundPicker.type = "color";
    this.backgroundPicker.value = this.model.background;
    this.bindCommand(this.backgroundPicker, { commandId: "draw.background.set", event: "change", input: ({ element }) => ({ color: element.value }) });
    backgroundLabel.appendChild(this.backgroundPicker);

    // Stroke width
    const widthLabel = this.el("div", "odr-style-control");
    widthLabel.textContent = this.t("Width:");
    this.widthRange = this.el("input", "odr-range");
    this.widthRange.type = "range"; this.widthRange.min = 1; this.widthRange.max = 40; this.widthRange.value = this.model.strokeWidth;
    this.widthDisplay = this.el("span", "", `${this.model.strokeWidth}px`);
    this.widthDisplay.style.fontSize = "var(--os-text-2xs)";
    this.widthRange.addEventListener("input", () => {
      const w = parseInt(this.widthRange.value, 10);
      this._tryStyle({ strokeWidth: w });
      this.widthDisplay.textContent = `${w}px`;
    });
    this.bindCommand(this.widthRange, { commandId: "draw.style.set", event: "change", input: ({ element }) => this._styled({ strokeWidth: parseInt(element.value, 10) }) });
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
      this._tryStyle({ strokeOpacity: op });
      this.opacityDisplay.textContent = `${this.opacityRange.value}%`;
    });
    this.bindCommand(this.opacityRange, { commandId: "draw.style.set", event: "change", input: ({ element }) => this._styled({ strokeOpacity: parseInt(element.value, 10) / 100 }) });
    opacityLabel.append(this.opacityRange, this.opacityDisplay);

    // Stroke style
    const styleLabel = this.el("div", "odr-style-control");
    styleLabel.textContent = this.t("Style:");
    this.strokeStyleSelect = this.el("select", "odr-select");
    [["solid", "───", "Solid"], ["dashed", "- - -", "Dashed"], ["dotted", "···", "Dotted"]].forEach(([v, sample, name]) => {
      const o = document.createElement("option"); o.value = v; o.textContent = `${sample} ${this.t(name)}`;
      if (v === this.model.strokeStyle) o.selected = true;
      this.strokeStyleSelect.appendChild(o);
    });
    this.bindCommand(this.strokeStyleSelect, { commandId: "draw.style.set", event: "change", input: ({ element }) => this._styled({ strokeStyle: element.value }) });
    styleLabel.appendChild(this.strokeStyleSelect);

    // Zoom controls
    const zoomGroup = this.el("div", "odr-style-control");
    const btnZoomIn = this.toolBtn("zoom-in", "Zoom In (+)", { commandId: "draw.zoom.set", input: { mode: "in" } });
    const btnZoomOut = this.toolBtn("zoom-out", "Zoom Out (-)", { commandId: "draw.zoom.set", input: { mode: "out" } });
    const btnZoomReset = this.toolBtn("arrows-fullscreen", "Reset Pan/Zoom", { commandId: "draw.zoom.set", input: { mode: "reset" } });
    zoomGroup.append(btnZoomIn, btnZoomOut, btnZoomReset);

    this._statusInfo = this.el("div", "odr-status-info", this.t("Ready"));

    row2.append(strokeLabel, fillLabel, backgroundLabel, this.odrSep(), widthLabel, opacityLabel, styleLabel, this.odrSep(), zoomGroup, this._statusInfo);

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
    for (const [type, listener] of Object.entries(this._spaceKeys || {})) document.removeEventListener(type, listener);
    super.destroy();
  }

  /** `action`: a click handler, or { commandId, input } to run that command. Never both. */
  toolBtn(icon, title, action) {
    const btn = this.button("odr-tool-btn", `<i class="bi bi-${icon}"></i>`, action);
    btn.title = this.t(title);
    return btn;
  }

  /** True when the drawing holds exactly this element. */
  _holds(element) { return JSON.stringify(describeElement(this.model.elements.find(e => e.id === element.id))) === JSON.stringify(element); }

  /** A style chosen in the toolbar: for the selected shape, or for the next one. */
  _styled(styles) { const elementId = this.model.selectedElementId; return elementId ? { elementId, ...styles } : styles; }

  /** While a colour or a slider is still moving: shows it. The change event makes it one undo step. */
  _tryStyle(styles) {
    const selected = this.model.selectedElement;
    if (!selected) { this.model.setStyle(styles); return; }
    this._changed = restyledElement(selected, styles);
    this.redraw();
  }

  /** Runs a command on the selected shape; without one the key does nothing. */
  _onSelected(commandId) {
    const elementId = this.model.selectedElementId;
    if (!elementId || this.isDrawing) return null;
    return this._run(commandId, { elementId });
  }

  /** A command started by a key or a menu: a failure is told in plain words. */
  _run(commandId, input = {}) { return this.applicationContract.execute(commandId, input).catch((error) => this._tellDrawError(error)); }

  /** Asks for a picture file and puts it into the drawing. */
  async choosePicture() {
    const filePath = await this.showFileSelectorDialog("open-file", PICTURE_PATTERNS, { title: this.t("Insert picture") });
    if (filePath) await this._run("draw.picture.insert", { filePath });
  }

  async addPictureFile({ filePath, x, y }) {
    const { size } = await this.rpc("FileManagerRpc.getFileMetadata", { filePath });
    if (size > MAX_PICTURE_FILE) throw contractError("PICTURE_FILE_TOO_LARGE", "The picture file is larger than 50 MB");
    return this.addPicture(bytesOf(await this.readDocumentFile(filePath, "base64")), { x, y });
  }

  /** Puts a picture's bytes into the drawing at its own size, or smaller if the view is, and selects it. */
  async addPicture(bytes, { x, y } = {}) {
    const tab = this.currentTab, { src, width, height } = await this.pictures.prepare(bytes);
    if (this.currentTab !== tab) throw contractError("STALE_TARGET", "Another drawing came to the front meanwhile");
    const { zoom } = this.model, view = { w: this.canvas.width / zoom, h: this.canvas.height / zoom };
    const scale = Math.min(1, (view.w * 0.8) / width || 1, (view.h * 0.8) / height || 1);
    const w = width * scale, h = height * scale, middle = this._middle();
    return this._addSelected({ type: "image", x: x ?? middle.x - w / 2, y: y ?? middle.y - h / 2, w, h, src });
  }

  /** The middle of what the window shows, in the drawing's coordinates. */
  _middle() { return { x: (this.canvas.width / 2 - this.model.panX) / this.model.zoom, y: (this.canvas.height / 2 - this.model.panY) / this.model.zoom }; }

  _addSelected(element) {
    const added = this.model.addElement(element);
    this.model.setTool("select");   // so it can be moved and sized at once
    this.model.selectElement({ elementId: added.element.id });
    return added;
  }

  async copyElement({ elementId }) {
    const element = this.model.elements.find((el) => el.id === elementId);
    if (!element) throw contractError("TARGET_NOT_FOUND", "Drawing element no longer exists");
    const text = writeDrawing({ background: this.model.background, elements: [element] });
    try { await navigator.clipboard.writeText(text); }
    catch {
      const done = await this.rpc("ClipboardRpc.write", { text });
      if (done?.ok !== true) throw contractError("CLIPBOARD_FAILED", "The clipboard did not take it");
    }
    return { copied: true };
  }

  /** What is on the clipboard: { text } or { pictures: [bytes, …] }. */
  async clipboardContent() {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((name) => name.startsWith("image/"));
        if (type) return { pictures: [new Uint8Array(await (await item.getType(type)).arrayBuffer())] };
        if (item.types.includes("text/plain")) { const text = await (await item.getType("text/plain")).text(); if (text) return { text }; }
      }
    } catch (error) { this.log.debug("Reading the clipboard through the system instead", { message: error?.message }); }
    // Copied files, and pages the browser engine does not let read.
    const held = await this.rpc("ClipboardRpc.read", {});
    if (held?.ok === false) throw contractError("CLIPBOARD_FAILED", "The clipboard could not be read");
    const files = (held?.kind === "image" ? [held.path] : held?.paths || []).filter((name) => PICTURE_PATTERNS.includes(path.extname(name).toLowerCase()));
    if (files.length) return { files };
    return { text: held?.truncated ? "" : held?.text || "" };
  }

  async pasteClipboard() {
    const { text = "", pictures = [], files = [] } = await this.clipboardContent(), elements = [];
    for (const bytes of pictures) elements.push((await this.addPicture(bytes)).element);
    for (const filePath of files) elements.push((await this.addPictureFile({ filePath })).element);
    if (elements.length) return { elements };
    let shapes = [];
    try { const read = text.trim().startsWith("{") ? readDrawing(text) : null; shapes = read?.drawing.elements || []; } catch { /* other text */ }
    for (const { id, ...shape } of shapes) elements.push(this._addSelected(this.model.drawableCopy(movedElement(shape, 20, 20))).element);
    const words = text.trim().slice(0, MAX_PASTED_TEXT);
    if (!elements.length && words) {
      const { x, y } = this._middle(), { strokeColor: color, strokeWidth, strokeOpacity: opacity } = this.model;
      elements.push(this._addSelected({ type: "text", x, y, text: words, color, size: strokeWidth * TEXT_SIZE_PER_WIDTH, opacity }).element);
    }
    if (!elements.length) throw contractError("NOTHING_TO_PASTE", "The clipboard holds no shape, picture or text");
    return { elements };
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
    this._changed = null;
    for (const button of this._selectionBtns || []) button.disabled = !state.selectedElementId;
    const shown = this.model.shownStyle();
    if (this.strokePicker && shown.strokeColor) this.strokePicker.value = shown.strokeColor;
    if (this.fillPicker && shown.fillColor && shown.fillColor !== "transparent") {
      this.fillPicker.value = shown.fillColor;
      if (this.fillCheckbox) this.fillCheckbox.checked = true;
    } else if (this.fillCheckbox && shown.fillColor === "transparent") {
      this.fillCheckbox.checked = false;
    }
    if (this.widthRange && shown.strokeWidth !== undefined) {
      this.widthRange.value = shown.strokeWidth;
      if (this.widthDisplay) this.widthDisplay.textContent = `${shown.strokeWidth}px`;
    }
    if (this.opacityRange && shown.strokeOpacity !== undefined) {
      this.opacityRange.value = Math.round(shown.strokeOpacity * 100);
      if (this.opacityDisplay) this.opacityDisplay.textContent = `${this.opacityRange.value}%`;
    }
    this._showBackground();
    if (this.strokeStyleSelect) this.strokeStyleSelect.value = shown.strokeStyle;
    if (this._statusInfo) {
      this._statusInfo.textContent = `x:${Math.round(this.currentPoint.x)} y:${Math.round(this.currentPoint.y)} zoom:${Math.round(this.model.zoom * 100)}%`;
    }
    this.redraw();
    this._onCanvasChange();
  }

  _showBackground() {
    if (this.canvasArea?.style) this.canvasArea.style.background = this.model.background;
    if (this.backgroundPicker) this.backgroundPicker.value = this.model.background;
  }

  async clearCanvas() {
    const tab = this.currentTab;
    if (!tab || !(await this.askAboutDocument(tab, () => this.destructiveDialog(this.t("Are you sure you want to clear the canvas?"), { title: this.t("Clear canvas"), labels: { primary: this.t("Clear"), secondary: this.t("Cancel") } })))) return;
    if (this.currentTab === tab) this.model.clearCanvas();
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

  _setupCanvasEvents() {
    if (!this.canvasArea || !this.canvas) return;
    // Two fingers or the wheel move the view. A pinch (it arrives with Ctrl) or Ctrl+wheel zooms at the pointer.
    this.canvasArea.addEventListener("wheel", (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.canvas.height : 1;   // lines, pages, pixels
      const dx = e.deltaX * unit, dy = e.deltaY * unit;
      if (e.ctrlKey) {
        const rect = this.canvas.getBoundingClientRect();
        this.model.zoomAt({ factor: Math.exp(-Math.max(-25, Math.min(25, dy)) / 100), x: e.clientX - rect.left, y: e.clientY - rect.top });
      } else if (e.shiftKey && !dx) this.model.setPan({ deltaX: -dy });   // a mouse wheel goes sideways with Shift
      else this.model.setPan({ deltaX: -dx, deltaY: -dy });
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
        const corner = this._cornerAt(pos);
        if (!corner) this.model.selectElement({ elementId: hitElement(this.model.elements, pos, 6 / this.model.zoom) });
        const element = this.model.selectedElement;
        this._drag = element && { element, corner };
        this.isDrawing = Boolean(element);
        return;
      }

      if (this.model.activeTool === "text") {
        const text = await this.promptDialog(this.t("Enter text:"), { title:this.t("Add text"), placeholder:this.t("Text") });
        if (text) {
          this._draw(() => this.model.addElement({
            type: "text",
            x: pos.x,
            y: pos.y,
            text,
            color: this.model.strokeColor,
            size: this.model.strokeWidth * TEXT_SIZE_PER_WIDTH,
            opacity: this.model.strokeOpacity
          }));
        }
        this.isDrawing = false;
      } else if (this.model.activeTool === "brush" || this.model.activeTool === "eraser") {
        this.currentPath = [pos];
      }
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (!this.isDrawing) return;
      this.currentPoint = this._ctxPos(e);
      if (this.model.activeTool === "brush" || this.model.activeTool === "eraser") this.currentPath?.push(this.currentPoint);
      this._previewDraw();
    });

    this.canvas.addEventListener("pointerup", (e) => {
      if (!this.isDrawing) return;
      this.isDrawing = false;
      this.canvas.releasePointerCapture?.(e.pointerId);
      this._finishDraw(this._ctxPos(e));
    });
    this.canvas.addEventListener("pointercancel", () => {
      this.isDrawing = false;
      this._drag = this._changed = null;
      this.currentPath = null;
      this._isPanning = false;
      this.redraw();
    });

    // Space key for pan mode
    this.appClient?.hotkeys?.useSpace?.();
    this._spaceKeys = { keydown: (e) => { if (e.key === " " && !textFieldOf(e) && !controlOwnsKey(e) && !e.target.matches("input,textarea")) { e.preventDefault(); this._spaceDown = true; if (this.canvas) this.canvas.style.cursor = "grab"; } },
      keyup: (e) => { if (e.key === " " && this._spaceDown) { this._spaceDown = false; this.setTool(this.model.activeTool); } } };
    for (const [type, listener] of Object.entries(this._spaceKeys)) document.addEventListener(type, listener);

    // Undo / Redo keyboard
    this.registerHotkey("odr-undo", { key: "z", ctrlKey: true }, this.t("Undo"), () => this._undo());
    this.registerHotkey("odr-redo", { key: "y", ctrlKey: true }, this.t("Redo"), () => this._redo());
    this.registerHotkey("odr-redo-shift", { key: "z", ctrlKey: true, shiftKey: true }, this.t("Redo"), () => this._redo());
    // The zoom keys the buttons name: + is Shift+= on many keyboards, and its own key on others.
    for (const [id, shortcut, mode] of [["in", { key: "+" }, "in"], ["in-shift", { key: "+", shiftKey: true }, "in"], ["in-plain", { key: "=" }, "in"], ["out", { key: "-" }, "out"]]) {
      this.registerHotkey(`odr-zoom-${id}`, { ...shortcut, repeat: true }, this.t(mode === "in" ? "Zoom In (+)" : "Zoom Out (-)"), () => this.model.setZoom({ mode }));
    }
    // The selected shape
    this.registerHotkey("odr-delete", { key: "Delete" }, this.t("Delete shape"), () => this._onSelected("draw.element.delete"));
    this.registerHotkey("odr-delete-back", { key: "Backspace" }, this.t("Delete shape"), () => this._onSelected("draw.element.delete"));
    this.registerHotkey("odr-duplicate", { key: "d", ctrlKey: true }, this.t("Duplicate shape"), () => this._onSelected("draw.element.duplicate"));
    this.registerHotkey("odr-copy", { key: "c", ctrlKey: true }, this.t("Copy"), () => this._onSelected("draw.element.copy"));
    this.registerHotkey("odr-print", { key: "p", ctrlKey: true }, this.t("Print"), () => this.printDrawing());
    this.registerHotkey("odr-paste", { key: "v", ctrlKey: true }, this.t("Paste"), () => this._run("draw.paste"));
    // Tool shortcuts
    this.registerHotkey("odr-brush", { key: "b" }, this.t("Brush"), () => this.setTool("brush"));
    this.registerHotkey("odr-rect", { key: "r" }, this.t("Rectangle"), () => this.setTool("rect"));
    this.registerHotkey("odr-circ", { key: "c" }, this.t("Circle"), () => this.setTool("circle"));
    this.registerHotkey("odr-line", { key: "l" }, this.t("Line"), () => this.setTool("line"));
    this.registerHotkey("odr-arrow", { key: "a" }, this.t("Arrow"), () => this.setTool("arrow"));
    this.registerHotkey("odr-text", { key: "t" }, this.t("Text"), () => this.setTool("text"));
    this.registerHotkey("odr-erase", { key: "e" }, this.t("Eraser"), () => this.setTool("eraser"));
    this.registerHotkey("odr-sel", { key: "v" }, this.t("Select"), () => this.setTool("select"));
  }

  /** The corner of the selected shape's frame under the pointer. */
  _cornerAt(point) {
    const element = this.model.selectedElement, bounds = element && elementBounds(element);
    if (!bounds) return null;
    const reach = HANDLE_REACH / this.model.zoom, frame = frameOf(bounds, this.model.zoom);
    return CORNERS.find((corner) => { const at = cornerOf(frame, corner); return Math.abs(at.x - point.x) <= reach && Math.abs(at.y - point.y) <= reach; }) || null;
  }

  /** What is being dragged, as it is with the pointer at `pos`. */
  _dragged(pos) {
    const { element, corner } = this._drag, dx = pos.x - this.startPoint.x, dy = pos.y - this.startPoint.y;
    if (!dx && !dy) return element;
    return corner ? resizedElement(element, draggedBox(element, corner, dx, dy)) : movedElement(element, dx, dy);
  }

  /** While the pointer is down: the drawing with what letting go would make of it. */
  _previewDraw() {
    if (this._drag) this._changed = this._dragged(this.currentPoint);
    this.redraw(this._drag ? null : this._shapeAt(this.currentPoint));
  }

  _finishDraw(pos) { this._draw(() => this._commitDraw(pos)); }

  /** Adds what the person drew, or tells them the drawing is full. */
  _draw(add) {
    try { add(); }
    catch (error) {
      this.currentPath = null;
      this._tellDrawError(error);
    }
  }

  _tellDrawError(error) {
    const words = {
      DRAWING_FULL: () => this.t("This drawing is full: it holds {count} shapes. Start a new tab to draw more.", { count: MAX_ELEMENTS }),
      DRAWING_TOO_LARGE: () => this.t("This drawing can't hold another picture this large: its file could not be opened again."),
      PICTURE_FILE_TOO_LARGE: () => this.t("This picture file is larger than 50 MB. Make it smaller in Photos first."),
      NOT_A_PICTURE: () => this.t("Draw can't show this picture. It can use PNG, JPEG, WebP and GIF."),
      NOTHING_TO_PASTE: () => this.t("There is no shape, picture or text to paste."),
    }[error?.code];
    if (!words) this.log.error("Drawing action failed", { code: error?.code, message: error?.message });
    void this._alert(words ? words() : this.t("That did not work. The drawing was not changed."));
  }

  _commitDraw(pos) {
    const drag = this._drag;
    if (drag) {
      this._drag = this._changed = null;
      const dx = pos.x - this.startPoint.x, dy = pos.y - this.startPoint.y, elementId = drag.element.id;
      if (!dx && !dy) return;
      if (drag.corner) this.model.resizeElement({ elementId, ...draggedBox(drag.element, drag.corner, dx, dy) });
      else this.model.moveElement({ elementId, deltaX: dx, deltaY: dy });
      return;
    }
    const shape = this._shapeAt(pos);
    this.currentPath = null;
    if (shape) this.model.addElement(shape);
  }

  /** The shape the active tool makes from where the pointer went down to `pos`: previewed, then added. */
  _shapeAt(pos) {
    const { x, y } = this.startPoint, tool = this.model.activeTool;
    // A click without a drag makes no shape: it would be there, unseen, and an undo step.
    if (!["brush", "eraser"].includes(tool) && pos.x === x && pos.y === y) return null;
    const style = { color: this.model.strokeColor, fill: this.model.fillColor, width: this.model.strokeWidth, strokeStyle: this.model.strokeStyle, opacity: this.model.strokeOpacity };
    switch (tool) {
      case "brush": return this.currentPath?.length ? { type: "path", points: [...this.currentPath], ...style } : null;
      case "eraser": return this.currentPath?.length ? { type: "eraser", points: [...this.currentPath], width: this.model.strokeWidth * 4 } : null;
      case "rect": return { type: "rect", x, y, w: pos.x - x, h: pos.y - y, ...style };
      case "circle": return { type: "circle", x, y, r: Math.hypot(pos.x - x, pos.y - y), ...style };
      case "line":
      case "arrow": return { type: tool, x1: x, y1: y, x2: pos.x, y2: pos.y, ...style };
      case "triangle": return { type: "triangle", x1: x, y1: y - (pos.y - y), x2: pos.x, y2: pos.y, x3: x * 2 - pos.x, y3: pos.y, ...style };
      default: return null;
    }
  }

  _undo() {
    this.model.undo();
  }

  _redo() {
    this.model.redo();
  }

  createCanvas(width, height) {
    return Object.assign(document.createElement("canvas"), { width, height });
  }

  /** The drawing as the bytes of one exported file. */
  async exportBytes(kind) {
    if (kind === "json") return { bytes: new TextEncoder().encode(this.serializeEditorState()) };
    await this.pictures.ready(this.model.elements);
    const picture = renderDrawing({ pictures: (src) => this.pictures.get(src), elements: this.model.elements, background: this.model.background, createCanvas: (w, h) => this.createCanvas(w, h) });
    if (!picture) throw contractError("DRAWING_EMPTY", "The drawing is empty: there is nothing to export");
    const { canvas, scale } = picture;
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (blob?.type !== "image/png" || !blob.size) throw contractError("DRAW_EXPORT_FAILED", "The picture could not be made");
    return { bytes: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height, scale };
  }

  /** Exports to `filePath`, or to a free name in the usual folder. */
  async exportFile(kind, { filePath } = {}) {
    const { extension, patterns, folder } = EXPORTS[kind];
    if (filePath && !patterns.includes(path.extname(filePath).toLowerCase())) throw contractError("INVALID_PATH", `The file name must end in ${patterns.join(" or ")}`);
    const { bytes, ...picture } = await this.exportBytes(kind);
    const write = (target, createOnly) => writeWholeFile({ rpc: (method, params) => this.rpc(method, params), filePath: target, bytes, createOnly });
    const done = (target, written) => ({ exported: true, durable: true, filePath: target, bytes: written.bytes, sha256: written.sha256, digest: written.sha256, ...picture });
    if (filePath) return done(filePath, await write(filePath, false));
    const directory = (await this.rpc("FileManagerRpc.getUserDirectories", {}))?.[folder];
    if (!directory?.startsWith("/")) throw contractError("TARGET_NOT_FOUND", "The export folder is not known; give a filePath");
    for (let copy = 1; copy < 100; copy += 1) {
      const target = path.join(directory, `${this.exportName()}${copy > 1 ? ` (${copy})` : ""}${extension}`);
      try { return done(target, await write(target, true)); }
      catch (error) { if (error?.code !== "FILE_EXISTS") throw error; }
    }
    throw contractError("FILE_EXISTS", "Every name for this export is taken; give a filePath");
  }

  exportPng(input) { return this.exportFile("png", input); }
  exportJson(input) { return this.exportFile("json", input); }
  exportName() { return (this.currentTab?.title || this.t("Drawing")).replace(/\.(excalidraw|json)$/iu, ""); }

  /** Export for a person: ask where, write, say where it went. Cancel does nothing. */
  async exportAs(kind) {
    const { extension, patterns, label } = EXPORTS[kind];
    if (kind === "png" && !this.model.elementCount) return this._alert(this.t("There is nothing to export yet. Draw something first."));
    const suggestedName = `${this.exportName()}${extension}`;
    const filePath = await this.showFileSelectorDialog("save-file", patterns, { suggestedName, defaultExtension: extension, filterGroups: [{ label, patterns }], title: this.t("Export drawing") });
    if (!filePath) return null;
    const name = path.basename(filePath);
    try {
      const result = await this.exportFile(kind, { filePath });
      this.appClient?.notifier?.toast?.(this.t("Exported to {path}", { path: filePath }), { type: "success" });
      return result;
    } catch (error) {
      this.log.error("Export failed", { code: error?.code, message: error?.message });
      await this._alert(error?.code === "DRAWING_EMPTY" ? this.t("There is nothing to export yet. Draw something first.") : this.unsavedGuard.problemText(name, error));
      return null;
    }
  }

  /** Opens the print window with the same picture an export makes, one page wide. */
  async openPrint() {
    const { bytes } = await this.exportBytes("png");
    const page = document.createElement("div"), image = document.createElement("img");
    image.src = `data:image/png;base64,${await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(",")[1]); reader.onerror = () => reject(reader.error); reader.readAsDataURL(new Blob([bytes])); })}`;
    page.append(image);
    this._printPreview(page, "img { max-width: 100%; max-height: 95vh; }");
    return { printWindowOpened: true };
  }

  /** Print for a person: the same command, and a failure in plain words. */
  async printDrawing() {
    try { await this.applicationContract.execute("draw.print", {}); }
    catch (error) {
      if (error?.code !== "DRAWING_EMPTY") this.log.error("Print failed", { message: error?.message });
      await this._alert(this.t(error?.code === "DRAWING_EMPTY" ? "There is nothing to print yet. Draw something first." : "The drawing could not be printed."));
    }
  }

  /** `extra`: a shape still being drawn. */
  redraw(extra = null) {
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

    // A shape being moved, resized or restyled is painted as it will be.
    const changed = this._changed;
    const pictures = (src) => this.pictures.get(src);
    for (const element of this.model.elements) paintElement(ctx, changed?.id === element.id ? changed : element, pictures);
    if (extra) paintElement(ctx, extra);

    const selected = this.model.selectedElement;
    const bounds = selected && elementBounds(changed?.id === selected.id ? changed : selected);
    if (bounds) {
      const frame = frameOf(bounds, zoom), size = HANDLE_SIZE / zoom;
      ctx.strokeStyle = "#66aaff";
      ctx.lineWidth = 1 / zoom;
      ctx.setLineDash([4 / zoom, 4 / zoom]);
      ctx.strokeRect(frame.x, frame.y, frame.w, frame.h);
      ctx.setLineDash([]);
      ctx.fillStyle = "#ffffff";
      for (const corner of CORNERS) {
        const at = cornerOf(frame, corner);
        ctx.fillRect(at.x - size / 2, at.y - size / 2, size, size);
        ctx.strokeRect(at.x - size / 2, at.y - size / 2, size, size);
      }
    }

    ctx.restore();
  }

  newUntitledTab(initialContent = null) {
    // A new drawing is empty, whatever the tab in front holds.
    const content = initialContent ?? new DrawModel().serialize();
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

  /** Opens only what Draw can read. A file made by Excalidraw becomes a new unsaved drawing. */
  async loadFile(filePath, options = {}) {
    if (this.documentTabs.some((tab) => tab.path === filePath)) return super.loadFile(filePath, options);
    let text;
    try { text = await super.readDocumentFile(filePath, "utf8"); }
    catch { return super.loadFile(filePath, options); }   // a folder, or a file that can't be read: the shell says so
    let read;
    try { read = readDrawing(text); }
    catch (error) {
      if (options.interactive === false) throw error;
      const name = path.basename(filePath);
      await this._alert(error.code === "DRAWING_NEWER"
        ? this.t("“{name}” was made by a newer version of Draw. Update AppMageOS to open it.", { name })
        : this.t("“{name}” is not a drawing Draw can read. The file was not changed.", { name }));
      return null;
    }
    if (read.kind === "draw") {
      const tab = await super.loadFile(filePath, options);
      if (tab?.path === filePath) tab.stamp = { sha256: await sha256Of(new TextEncoder().encode(text)) };
      return tab;
    }
    return this.openImported(filePath, read, options);
  }

  async openImported(filePath, { drawing, skipped }, { interactive = true } = {}) {
    const name = path.basename(filePath);
    const tab = this.newUntitledTab(JSON.stringify(drawing));
    Object.assign(tab, { title: name, importedFrom: filePath, importSkipped: skipped });
    // It exists nowhere in Draw's own format yet, so closing asks.
    this.markActiveTabDirty(true);
    this._renderTabStrip();
    if (interactive) {
      const left = Object.entries(skipped).map(([type, count]) => `${count} × ${type}`).join(", ");
      const copy = this.t("“{name}” was made by Excalidraw. Draw opened a copy; the original stays as it is.", { name });
      await this._alert(left ? `${copy} ${this.t("Not shown in the copy: {list}.", { list: left })}` : copy);
    }
    return tab;
  }

  async saveActiveFile() {
    const tab = this.currentTab;
    if (tab?.path && tab.stamp) {
      const go = await askIfChangedOnDisk(this, { filePath: tab.path, title: tab.title, stamp: tab.stamp });
      if (!go || this.currentTab !== tab) return false;
      if (go === "save-as") return this.saveActiveFileAs();
    }
    return super.saveActiveFile();
  }

  async writeDocumentFile(tab, content) {
    const { sha256 } = await writeWholeFile({ rpc: (method, params) => this.rpc(method, params), filePath: tab.path, bytes: new TextEncoder().encode(content) });
    tab.stamp = { sha256 };
  }

  /** Every read of a drawing goes through the same check, also when tabs are restored: a file that
   * is no longer a drawing is left alone, not shown as an empty one. */
  async readDocumentFile(filePath, encoding = "utf8", options) {
    const text = await super.readDocumentFile(filePath, encoding, options);
    if (encoding === "utf8" && readDrawing(text).kind !== "draw") throw contractError("DRAWING_UNREADABLE", "This file is not in Draw's own format");
    return text;
  }

  serializeEditorState(tab) {
    return this.model.serialize();
  }

  _onCanvasChange() {
    if (this._isMounting) return;
    const tab = this.currentTab;
    // Zooming or selecting changes nothing in the file; writing a drawing with pictures out each time is slow.
    if (!tab) return;
    if (this._written?.tab === tab && this._written.revision === this.model.revision) { this._updateMenu(); return; }
    this._written = { tab, revision: this.model.revision };
    const currentSerialized = this.serializeEditorState(tab);
    tab.content = currentSerialized;
    this.markActiveTabDirty(currentSerialized !== tab.originalContent || Boolean(tab.importedFrom && !tab.path));   // an imported copy is in no file yet
    this.keepDraft(tab);
    this._updateMenu();
  }

  _mountEditor(tab) {
    // Files were checked by readDocumentFile; only a damaged saved-tabs entry can fail here.
    let data = { elements: [] };
    try { if (tab.content) data = JSON.parse(tab.content); }
    catch (e) { this.log.error("A restored drawing could not be read", { error: e.message }); }
    this._isMounting = true;
    try {
      // Undo goes on where it was when the tab was last in front.
      this.model.load(data, this._histories.get(tab));
      this._histories.set(tab, this.model.history());
      // Normalize legacy element identities once, without marking a clean
      // document dirty merely because it was opened or selected.
      const normalized = this.model.serialize();
      tab.content = normalized;
      if (!tab.dirty) tab.originalContent = normalized;
      this._written = { tab, revision: this.model.revision };
    } finally {
      this._isMounting = false;
    }
    this.redraw();
    this._updateMenu();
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
    await askIfChangedOnDisk(this, { filePath, title: tab.title, stamp: tab.stamp, interactive: false });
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

  /** Saves the tab in front to a new file and binds it to that file. Never replaces one. */
  async saveDrawingAs(filePath) {
    const tab = this.currentTab, { patterns } = EXPORTS.json;
    if (!tab) throw contractError("TARGET_NOT_READY", "No drawing is open");
    if (!filePath.startsWith("/") || !patterns.includes(path.extname(filePath).toLowerCase())) throw contractError("INVALID_PATH", `filePath must be an absolute path ending in ${patterns.join(" or ")}`);
    if (this.documentTabs.some((item) => item.path === filePath)) throw contractError("FILE_EXISTS", "A tab with this file is open; save that one or choose another name");
    if (this._savingAs) throw contractError("COMMAND_BUSY", "Another Save As is still running");
    this._savingAs = true;
    try {
      const content = this.serializeEditorState(tab);
      const { sha256 } = await writeWholeFile({ rpc: (method, params) => this.rpc(method, params), filePath, bytes: new TextEncoder().encode(content), createOnly: true });
      if (!this.documentTabs.includes(tab)) throw contractError("STALE_TARGET", "The file was written, but its tab was closed meanwhile");
      if (this.currentTab === tab) tab.content = this.serializeEditorState(tab);
      // What was drawn while the file was written is newer than the file: the tab stays unsaved.
      Object.assign(tab, { path: filePath, title: path.basename(filePath), stamp: { sha256 }, originalContent: content, dirty: tab.content !== content });
      this._renderTabStrip();
      this.scheduleSaveTabsState();
      this._updateMenu();
      return { tabId: String(tab.id), filePath, sha256, editedDuringSave: tab.dirty };
    } finally { this._savingAs = false; }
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
      { labelKey: "Insert picture", icon: "image", disabled: !tab, action: () => this.choosePicture() },
      { labelKey: "Paste", icon: "clipboard", hint: "Ctrl+V", disabled: !tab, action: () => this._run("draw.paste") },
      { labelKey: "Copy", icon: "files", hint: "Ctrl+C", disabled: !this.model.selectedElementId, action: () => this._onSelected("draw.element.copy") },
      { labelKey: "Duplicate shape", icon: "copy", hint: "Ctrl+D", disabled: !this.model.selectedElementId, action: () => this._onSelected("draw.element.duplicate") },
      { labelKey: "Delete shape", icon: "x-square", hint: "Delete", disabled: !this.model.selectedElementId, action: () => this._onSelected("draw.element.delete") },
      { type: "separator" },
      { labelKey: "Print Preview", icon: "printer", hint: "Ctrl+P", disabled: !tab, action: () => this.printDrawing() },
      { type: "submenu", labelKey: "Export", icon: "box-arrow-up", children: [
        { labelKey: "Export PNG", icon: "filetype-png",       disabled: !tab, action: () => this.exportAs("png") },
        { labelKey: "Export JSON", icon: "filetype-json",     disabled: !tab, action: () => this.exportAs("json") }
      ]}
    ]);
  }
}
