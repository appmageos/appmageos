import { OsAppShellBase, command, state, path, escapeHtml } from "@appmage/app-sdk";
import {
  adjustmentFilter,
  clamp,
  fitTransform,
  floodFill,
  normalizedRect,
  viewportToDocument,
  BoundedPhotoHistory
} from "../PhotoEditorModel.js";
import { normalizeBrushColor,
  PhotosModel,
  DEFAULT_ADJUSTMENTS,
  SUPPORTED_WORKSPACES,
  SUPPORTED_TOOLS
} from "../PhotosModel.js";

const empty = {
  type: "object",
  additionalProperties: false
};

const workspaceSchema = {
  type: "object",
  properties: {
    workspace: {
      type: "string",
      enum: ["view", "edit", "paint"]
    }
  },
  required: ["workspace"],
  additionalProperties: false
};

const zoomSchema = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: ["fit", "fill", "actual", "custom"]
    },
    factor: {
      type: "number",
      minimum: 0.05,
      maximum: 32
    }
  },
  required: ["mode"],
  additionalProperties: false
};

const transformSchema = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["rotation", "flipX", "flipY"]
    },
    amount: {
      type: "integer",
      enum: [-270, -180, -90, 90, 180, 270]
    }
  },
  required: ["kind"],
  additionalProperties: false
};

const adjustmentSchema = {
  type: "object",
  properties: {
    property: {
      type: "string",
      enum: ["brightness", "contrast", "saturation", "grayscale", "sepia", "blur", "hue"]
    },
    value: {
      type: "number",
      minimum: -180,
      maximum: 200
    }
  },
  required: ["property", "value"],
  additionalProperties: false
};

const toolSchema = {
  type: "object",
  properties: {
    tool: {
      type: "string",
      enum: ["select", "pencil", "brush", "eraser", "fill", "eyedropper", "line", "rectangle", "ellipse", "text"]
    }
  },
  required: ["tool"],
  additionalProperties: false
};

const brushSchema = {
  type: "object",
  properties: {
    primaryColor: {
      type: "string",
      maxLength: 32
    },
    secondaryColor: {
      type: "string",
      maxLength: 32
    },
    strokeWidth: {
      type: "integer",
      minimum: 1,
      maximum: 80
    }
  },
  additionalProperties: false
};

const fileTargetSchema = {
  type: "object",
  properties: {
    filePath: {
      type: "string",
      maxLength: 4096
    }
  },
  additionalProperties: false
};


const WORKSPACES = [
  ["view", "View", "image"],
  ["edit", "Edit", "sliders"],
  ["paint", "Paint", "brush"]
];

const TOOLS = [
  ["select", "cursor", "Select"],
  ["pencil", "pencil", "Pencil"],
  ["brush", "brush", "Brush"],
  ["eraser", "eraser", "Eraser"],
  ["fill", "paint-bucket", "Fill"],
  ["eyedropper", "eyedropper", "Pick color"],
  ["line", "slash-lg", "Line"],
  ["rectangle", "square", "Rectangle"],
  ["ellipse", "circle", "Ellipse"],
  ["text", "type", "Text"]
];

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

export class OsPhotosApp extends OsAppShellBase {
  readPhotoState = state({
    id: "photos.state",
    description: "Read current photo document state, dimensions, active workspace, tool, zoom mode, transforms, and dirty status",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getState());

  readAdjustmentState = state({
    id: "photos.adjustments",
    description: "Read current non-destructive adjustment values",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getAdjustments());

  readHistoryState = state({
    id: "photos.history",
    description: "Read photo editor undo/redo history metrics and availability",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.model.getHistoryMetrics());

  changeWorkspace = command({
    id: "photos.workspace.set", risk: "local-write",
    description: "Switch between photo workspaces (view, edit, paint).",
    inputSchema: workspaceSchema,
    verify: (_payload, result) => ({
          passed: this.model.workspace === result?.workspace,
          workspace: this.model.workspace
        })
  }, async (payload) => this.model.setWorkspace(payload.workspace));

  changeZoom = command({
    id: "photos.zoom.set", risk: "local-write",
    description: "Set zoom mode (fit, fill, actual) or a custom factor.",
    inputSchema: zoomSchema,
    verify: (_payload, result) => ({
          passed: this.model.zoomMode === result?.mode,
          mode: this.model.zoomMode,
          zoom: this.model.zoom
        })
  }, async (payload) => this.model.setZoom(payload.mode, payload.factor ?? null));

  transformPhoto = command({
    id: "photos.transform", risk: "local-write",
    description: "Apply a geometric transform: rotation by degrees (-90, 90, 180, 270), or toggle flipX / flipY.",
    inputSchema: transformSchema,
    verify: (_payload, result) => ({
          passed:
            this.model.rotation === result?.rotation &&
            this.model.flipX === result?.flipX &&
            this.model.flipY === result?.flipY,
          transform: result
        })
  }, async (payload) => this.model.transform(payload.kind, payload.amount ?? 0));

  changeAdjustment = command({
    id: "photos.adjustment.set", risk: "local-write",
    description: "Set a non-destructive image adjustment property within allowed bounds.",
    inputSchema: adjustmentSchema,
    verify: (payload, result) => ({
          passed: this.model.adjustments[payload.property] === result?.value,
          property: payload.property,
          value: this.model.adjustments[payload.property]
        })
  }, async (payload) => this.model.setAdjustment(payload.property, payload.value));

  resetPhotoAdjustments = command({
    id: "photos.adjustments.reset", risk: "destructive",
    description: "Reset all image adjustments to their default values.",
    inputSchema: empty,
    verify: () => ({
          passed: Object.entries(DEFAULT_ADJUSTMENTS).every(
            ([k, v]) => this.model.adjustments[k] === v
          ),
          adjustments: this.model.adjustments
        })
  }, async () => this.model.resetAdjustments());

  choosePaintTool = command({
    id: "photos.tool.set", risk: "local-write",
    description: "Select the active raster paint tool.",
    inputSchema: toolSchema,
    verify: (_payload, result) => ({
          passed: this.model.tool === result?.tool,
          tool: this.model.tool
        })
  }, async (payload) => this.model.setTool(payload.tool));

  configureBrush = command({
    id: "photos.brush.set", risk: "local-write",
    description: "Configure brush stroke width and primary/secondary color.",
    inputSchema: brushSchema,
    verify: (payload, result) => ({
          passed:
            (payload.primaryColor ? this.model.primaryColor === normalizeBrushColor(payload.primaryColor, "primary") : true) &&
            (payload.secondaryColor ? this.model.secondaryColor === normalizeBrushColor(payload.secondaryColor, "secondary") : true) &&
            (payload.strokeWidth ? this.model.strokeWidth === payload.strokeWidth : true),
          brush: result
        })
  }, async (payload) => this.model.setBrush(payload));

  cropPhoto = command({
    id: "photos.crop.apply", risk: "local-write",
    description: "Apply the active selection rectangle as an image crop.",
    inputSchema: empty,
    enabled: () =>
          Boolean(
            this.model.selection &&
              this.model.selection.width >= 2 &&
              this.model.selection.height >= 2 &&
              this.model.rotation === 0 &&
              !this.model.flipX &&
              !this.model.flipY
          ),
    verify: () => ({
          passed: this.model.selection === null,
          cropped: true
        })
  }, async () => this.model.applyCrop());

  cancelPhotoSelection = command({
    id: "photos.selection.cancel", risk: "local-write",
    description: "Cancel the active selection marquee without cropping.",
    inputSchema: empty,
    enabled: () => Boolean(this.model.selection),
    verify: () => ({
          passed: this.model.selection === null,
          cancelled: true
        })
  }, async () => this.model.cancelSelection());

  clearPhotoPaint = command({
    id: "photos.paint.clear", risk: "destructive",
    description: "Clear all raster paint drawings from the paint layer.",
    inputSchema: empty,
    verify: () => ({
          passed: true,
          cleared: true
        })
  }, async () => this.model.clearPaint());

  undoPhoto = command({
    id: "photos.undo", risk: "local-write",
    description: "Undo the last adjustment, transform, crop, or paint operation.",
    inputSchema: empty,
    enabled: () => this.model.history.canUndo,
    verify: (_payload, result) => ({
          passed: Boolean(result?.undone),
          canUndo: this.model.history.canUndo
        })
  }, async () => this.model.undo());

  redoPhoto = command({
    id: "photos.redo", risk: "local-write",
    description: "Redo the previously undone operation.",
    inputSchema: empty,
    enabled: () => this.model.history.canRedo,
    verify: (_payload, result) => ({
          passed: Boolean(result?.redone),
          canRedo: this.model.history.canRedo
        })
  }, async () => this.model.redo());

  saveDocument = command({
    id: "photos.save", risk: "local-write", paths: { filePath: "write" },
    description: "Save the current image to its active document path or a specified destination.",
    inputSchema: fileTargetSchema,
    enabled: () => this.model.hasImage,
    verify: (_payload, result) => ({
          passed: Boolean(result?.saved && result?.sha256) && !this.model.isDirty,
          saved: Boolean(result?.saved),
          sha256: result?.sha256 || null,
          filePath: result?.filePath || null
        })
  }, async (payload) => this.model.save(payload));

  exportDocument = command({
    id: "photos.export", risk: "local-write", paths: { filePath: "write" },
    description: "Export copy of the image as PNG to a specified destination or user download.",
    inputSchema: fileTargetSchema,
    enabled: () => this.model.hasImage,
    verify: (payload, result) => {
          if (payload?.filePath || result?.filePath) {
            return {
              passed: Boolean(result?.exported && result?.durable && result?.sha256),
              exported: Boolean(result?.exported),
              durable: Boolean(result?.durable),
              sha256: result?.sha256 || null,
              filePath: result?.filePath || null
            };
          }
          return null;
        }
  }, async (payload) => this.model.export(payload));


  static styles = `${OsAppShellBase.styles}
    .photos-root{block-size:100%;min-block-size:0;display:grid;grid-template-columns:68px minmax(0,1fr) 268px;background:var(--os-surface-0,var(--bs-body-bg));color:var(--os-text-primary,var(--bs-body-color));font:inherit;overflow:hidden}
    .photos-rail{padding:10px 7px;display:flex;flex-direction:column;gap:6px;border-inline-end:1px solid var(--os-border-color,var(--bs-border-color));background:var(--os-surface-1,var(--bs-secondary-bg))}
    .photos-rail button,.photos-icon-button,.photos-tool{border:0;color:inherit;background:transparent;cursor:pointer;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard),transform var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
    .photos-rail button{min-block-size:54px;padding:7px 3px;border-radius:var(--os-radius-md);display:grid;place-items:center;gap:3px;font-size:.6875rem;font-weight:650}
    .photos-rail button i{font-size:1.2rem}.photos-rail button:hover,.photos-icon-button:hover,.photos-tool:hover{background:var(--os-hover-bg,rgba(127,127,127,.12))}.photos-rail button:active,.photos-icon-button:active,.photos-tool:active{transform:scale(.96)}
    .photos-rail button.active,.photos-tool.active{background:color-mix(in srgb,var(--bs-primary) 18%,transparent);color:var(--bs-primary)}
    .photos-main{min-inline-size:0;min-block-size:0;display:flex;flex-direction:column;overflow:hidden}
    .photos-toolbar{min-block-size:52px;padding:8px 12px;display:flex;align-items:center;gap:6px;border-block-end:1px solid var(--os-border-color,var(--bs-border-color));background:var(--os-surface-1,var(--bs-secondary-bg));overflow-x:auto}
    .photos-icon-button{inline-size:34px;block-size:34px;flex:0 0 auto;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-sm);display:grid;place-items:center}
    .photos-separator{inline-size:1px;block-size:22px;margin-inline:3px;background:var(--os-border-color,var(--bs-border-color));flex:0 0 auto}
    .photos-zoom-label{min-inline-size:52px;font-size:.75rem;font-weight:650;text-align:center;font-variant-numeric:tabular-nums}
    .photos-stage{position:relative;flex:1;min-block-size:0;overflow:hidden;background:radial-gradient(circle at 50% 35%,#252932 0,#14161b 58%,#0c0d10 100%);touch-action:none;outline:0}
    .photos-stage[data-tool="brush"],.photos-stage[data-tool="pencil"],.photos-stage[data-tool="eraser"],.photos-stage[data-tool="fill"],.photos-stage[data-tool="eyedropper"]{cursor:crosshair}
    .photos-canvas{position:absolute;inset:0;inline-size:100%;block-size:100%;display:block}
    .photos-empty{position:absolute;inset:0;display:grid;place-items:center;text-align:center;color:#d4d8e0;pointer-events:none}.photos-empty[hidden]{display:none}.photos-empty i{display:block;margin-block-end:14px;font-size:3rem;color:var(--bs-primary)}.photos-empty strong{display:block;font-size:1.1rem}.photos-empty span{display:block;margin-block-start:5px;color:#9ca5b5;font-size:.8rem}
    .photos-drop-active{box-shadow:inset 0 0 0 3px var(--bs-primary)}
    .photos-status{min-block-size:30px;padding:5px 12px;display:flex;align-items:center;gap:14px;border-block-start:1px solid var(--os-border-color,var(--bs-border-color));background:var(--os-surface-1,var(--bs-secondary-bg));color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 72%,transparent);font-size:.75rem;font-variant-numeric:tabular-nums}
    .photos-status .grow{flex:1}.photos-side{min-inline-size:0;padding:14px;border-inline-start:1px solid var(--os-border-color,var(--bs-border-color));background:var(--os-surface-1,var(--bs-secondary-bg));overflow:auto}
    .photos-panel{display:none}.photos-panel.active{display:block}.photos-panel h2{margin:0 0 4px;font-size:1rem}.photos-panel>p{margin:0 0 16px;color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 68%,transparent);font-size:.75rem;line-height:1.45}
    .photos-card{margin-block-end:10px;padding:11px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-card-radius);background:var(--os-surface-2,var(--bs-tertiary-bg))}
    .photos-card label{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:center;margin-block-end:5px;color:color-mix(in srgb,var(--os-text-primary,var(--bs-body-color)) 82%,transparent);font-size:.75rem;font-weight:650}.photos-card output{font-variant-numeric:tabular-nums;color:var(--os-text-primary,var(--bs-body-color))}
    .photos-card input[type="range"]{inline-size:100%;accent-color:var(--bs-primary)}.photos-card input[type="color"]{inline-size:38px;block-size:30px;padding:2px;border:1px solid var(--os-border-color);border-radius:var(--os-radius-sm);background:transparent}
    .photos-action-grid{display:grid;grid-template-columns:1fr 1fr;gap:7px}.photos-action{min-block-size:34px;padding:7px 9px;border:1px solid var(--os-border-color,var(--bs-border-color));border-radius:var(--os-radius-sm);background:var(--os-surface-2,var(--bs-tertiary-bg));color:inherit;font-size:.75rem;cursor:pointer}.photos-action:hover{background:var(--os-hover-bg)}
    .photos-tools{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}.photos-tool{min-block-size:48px;padding:5px;border-radius:var(--os-radius-sm);display:grid;place-items:center;gap:2px;font-size:.625rem}.photos-tool i{font-size:1rem}
    .photos-colors{display:flex;align-items:center;gap:8px}.photos-color-preview{inline-size:28px;block-size:28px;border:2px solid var(--os-on-color);border-radius:50%;box-shadow:0 0 0 1px color-mix(in srgb, var(--os-shadow-color) 50%, transparent)}
    .photos-info{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px 10px;font-size:.75rem}.photos-info dt{color:color-mix(in srgb,var(--os-text-primary) 65%,transparent)}.photos-info dd{margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:end;font-weight:650}
    .photos-before{position:absolute;inset-block-start:12px;inset-inline-start:50%;translate:-50% 0;padding:5px 10px;border-radius:var(--os-radius-pill);background:color-mix(in srgb, var(--os-scrim-color) 66%, transparent);color:var(--os-on-color);font-size:.7rem;pointer-events:none}
    @media(max-width:850px){.photos-root{grid-template-columns:58px minmax(0,1fr)}.photos-side{position:absolute;z-index:5;inset-block:52px 30px;inset-inline-end:0;inline-size:min(290px,82vw);box-shadow:-16px 0 40px color-mix(in srgb, var(--os-shadow-color) 28%, transparent)}.photos-rail button span{display:none}}
    @media(max-width:560px){.photos-root{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr)}.photos-rail{padding:5px;flex-direction:row;border-inline-end:0;border-block-end:1px solid var(--os-border-color)}.photos-rail button{min-block-size:42px;flex:1}.photos-main{grid-row:2}.photos-side{inset-block-start:95px}.photos-toolbar{padding-inline:7px}}
    @media(prefers-reduced-motion:reduce){.photos-rail button,.photos-icon-button,.photos-tool{transition:none}}
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Photos",
      title: "Photos",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      documentMode: true,
      supportedExtensions: [".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"],
      defaultFolder: "pictures",   // the file picker opens here when no file is open (user folders U6)
      fileFilters: [
        { label: "Images", patterns: ["*.png", "*.jpg", "*.jpeg", "*.webp", "*.bmp", "*.gif"] },
        { label: "Lossless images", patterns: ["*.png", "*.webp", "*.bmp"] }
      ],
      allowAllFiles: false,
      localStorageKey: null,
      defaultTabTitle: "Untitled.png",
      readEncoding: "base64",
      ...config
    });

    this.model = new PhotosModel({
      workspace: "view",
      tool: "brush",
      primaryColor: "#2563eb",
      secondaryColor: "#ffffff",
      strokeWidth: 8,
      adjustments: { ...DEFAULT_ADJUSTMENTS },
      zoomMode: "fit",
      zoom: 1,
      pan: { x: 0, y: 0 },
      rotation: 0,
      flipX: false,
      flipY: false
    });

    this.model.delegate = {
      onWorkspaceChange: (ws) => this._onDomainWorkspace(ws),
      onZoomChange: (mode, factor) => this._onDomainZoom(mode, factor),
      onTransformState: (state) => this._onDomainTransform(state),
      onAdjustmentChange: (prop, val) => this._onDomainAdjustment(prop, val),
      onAdjustmentSync: (prop, val) => this.syncAdjustment(prop),
      onToolChange: (tool) => this._onDomainTool(tool),
      onBrushChange: (brush) => this._onDomainBrush(brush),
      onSelectionCancel: () => this.requestRender(),
      onApplyCrop: (rect) => this._executeApplyCrop(rect),
      onClearPaint: () => this._executeClearPaint(),
      onSave: (input) => {
        if (input?.filePath) {
          const tab = this.currentTab;
          if (!tab) throw new Error("No active photo tab");
          return this.savePhoto(tab, input.filePath);
        }
        return this.saveActiveFile();
      },
      onExport: (input) => {
        if (input?.filePath) {
          return this.exportToFile(input.filePath);
        }
        return this.exportCopy();
      },
      onMarkDirty: (dirty) => this.markActiveTabDirty(dirty)
    };


    this.decodeGeneration = 0;
    this.before = false;
    this.drawing = null;
    this.renderPending = false;
    this.paintCanvas = null;
    this.paintCtx = null;
    this.source = null;

    this.applyStyles("OsPhotosApp-style", this.constructor.styles);
  }

  get workspace() { return this.model.workspace; }
  set workspace(val) { this.model.workspace = val; }
  get tool() { return this.model.tool; }
  set tool(val) { this.model.tool = val; }
  get primaryColor() { return this.model.primaryColor; }
  set primaryColor(val) { this.model.primaryColor = val; }
  get secondaryColor() { return this.model.secondaryColor; }
  set secondaryColor(val) { this.model.secondaryColor = val; }
  get strokeWidth() { return this.model.strokeWidth; }
  set strokeWidth(val) { this.model.strokeWidth = val; }
  get adjustments() { return this.model.adjustments; }
  set adjustments(val) { this.model.adjustments = val; }
  get zoomMode() { return this.model.zoomMode; }
  set zoomMode(val) { this.model.zoomMode = val; }
  get zoom() { return this.model.zoom; }
  set zoom(val) { this.model.zoom = val; }
  get pan() { return this.model.pan; }
  set pan(val) { this.model.pan = val; }
  get rotation() { return this.model.rotation; }
  set rotation(val) { this.model.rotation = val; }
  get flipX() { return this.model.flipX; }
  set flipX(val) { this.model.flipX = val; }
  get flipY() { return this.model.flipY; }
  set flipY(val) { this.model.flipY = val; }
  get selection() { return this.model.selection; }
  set selection(val) { this.model.selection = val; }
  get history() { return this.model.history; }

  async initialize() {
    this.createShell();
    this.setWindowTitle(this.t("Photos"));


    this.buildUi();
    this.bindUi();
    this.setMenuModel(this.buildMenuModel());
    await super.initialize();
  }

  buildUi() {
    const root = this.el("div", "photos-root");
    this.root = root;
    this.workspaceHost.append(root);

    // Workspace Navigation Rail
    const rail = this.el("nav", "photos-rail");
    rail.setAttribute("data-os-adaptive", "rail"); // A bottom tab bar on a phone
    rail.setAttribute("aria-label", this.t("Photos workspaces"));
    for (const [id, label, icon] of WORKSPACES) {
      const btn = this.button(
        `photos-rail-btn${id === this.workspace ? " active" : ""}`,
        `<i class="bi bi-${icon}"></i><span>${this.t(label)}</span>`,
        { commandId: "photos.workspace.set", input: { workspace: id } }
      );
      btn.dataset.workspace = id;
      rail.appendChild(btn);
    }
    root.appendChild(rail);

    // Main workspace
    const main = this.el("main", "photos-main");
    root.appendChild(main);

    // Toolbar
    const toolbar = this.el("div", "photos-toolbar");
    main.appendChild(toolbar);

    const openButton = this.button("photos-icon-button", `<i class="bi bi-folder2-open"></i>`, () =>
      this.openFileSelector()
    );
    openButton.title = this.t("Open"); // Named for the tooltip and the screen reader
    toolbar.appendChild(openButton);
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-floppy"></i>`, {
        commandId: "photos.save"
      })
    );
    toolbar.appendChild(this.el("span", "photos-separator"));

    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-arrow-counterclockwise"></i>`, {
        commandId: "photos.undo"
      })
    );
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-arrow-clockwise"></i>`, {
        commandId: "photos.redo"
      })
    );
    toolbar.appendChild(this.el("span", "photos-separator"));

    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-zoom-out"></i>`, {
        commandId: "photos.zoom.set",
        input: () => ({ mode: "custom", factor: 0.83 })
      })
    );
    this.zoomLabel = this.el("span", "photos-zoom-label", this.t("Fit"));
    toolbar.appendChild(this.zoomLabel);

    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-zoom-in"></i>`, {
        commandId: "photos.zoom.set",
        input: () => ({ mode: "custom", factor: 1.2 })
      })
    );
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-arrows-fullscreen"></i>`, {
        commandId: "photos.zoom.set",
        input: { mode: "fit" }
      })
    );
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-aspect-ratio"></i>`, {
        commandId: "photos.zoom.set",
        input: { mode: "actual" }
      })
    );
    toolbar.appendChild(this.el("span", "photos-separator"));

    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-arrow-90deg-left"></i>`, {
        commandId: "photos.transform",
        input: { kind: "rotation", amount: -90 }
      })
    );
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-arrow-90deg-right"></i>`, {
        commandId: "photos.transform",
        input: { kind: "rotation", amount: 90 }
      })
    );
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-symmetry-horizontal"></i>`, {
        commandId: "photos.transform",
        input: { kind: "flipX" }
      })
    );
    toolbar.appendChild(
      this.button("photos-icon-button", `<i class="bi bi-symmetry-vertical"></i>`, {
        commandId: "photos.transform",
        input: { kind: "flipY" }
      })
    );

    // Canvas Stage
    const stage = this.el("div", "photos-stage");
    stage.tabIndex = 0;
    main.appendChild(stage);
    this.stage = stage;

    const canvas = this.el("canvas", "photos-canvas");
    stage.appendChild(canvas);
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: true, desynchronized: true });

    const empty = this.el("div", "photos-empty");
    empty.innerHTML = `<div><i class="bi bi-image"></i><strong>${this.t("Open an image or start painting")}</strong><span>${this.t("Drop PNG, JPEG, WebP, BMP or GIF here")}</span></div>`;
    stage.appendChild(empty);
    this.empty = empty;

    const beforeBadge = this.el("div", "photos-before", this.t("Showing original"));
    beforeBadge.hidden = true;
    stage.appendChild(beforeBadge);
    this.beforeBadge = beforeBadge;

    // Status bar
    const status = this.el("footer", "photos-status");
    this.dimEl = this.el("span", "photos-dimensions", this.t("No image"));
    this.cursorEl = this.el("span", "photos-cursor", "");
    this.memEl = this.el("span", "photos-memory", this.t("Undo {size}", { size: "0 B" }));
    status.append(this.dimEl, this.cursorEl, this.el("span", "grow"), this.memEl);
    main.appendChild(status);

    // Aside Panels
    const side = this.el("aside", "photos-side");
    side.setAttribute("data-os-adaptive", "aside"); // The details panel steps out on a phone
    root.appendChild(side);
    this.side = side;
    this.renderPanels();

    this.resizeObserver = new ResizeObserver(() => {
      this.resizeViewport();
      this.requestRender();
    });
    this.resizeObserver.observe(this.stage);
  }

  renderPanels() {
    this.releaseCommandBindings(this.side);
    this.side.innerHTML = "";
    this.side.appendChild(this.buildViewPanel());
    this.side.appendChild(this.buildEditPanel());
    this.side.appendChild(this.buildPaintPanel());
  }

  buildViewPanel() {
    const panel = this.el("section", `photos-panel${this.workspace === "view" ? " active" : ""}`);
    panel.dataset.panel = "view";
    panel.innerHTML = `<h2>${this.t("Image")}</h2><p>${this.t("Inspect at full fidelity without changing the original.")}</p><div class="photos-card"><dl class="photos-info"><dt>${this.t("Name")}</dt><dd data-info="name">${this.t("Untitled")}</dd><dt>${this.t("Dimensions")}</dt><dd data-info="dimensions">—</dd><dt>${this.t("Format")}</dt><dd data-info="format">—</dd><dt>${this.t("Zoom")}</dt><dd data-info="zoom">${this.t("Fit")}</dd></dl></div>`;
    const grid = this.el("div", "photos-action-grid");
    grid.appendChild(
      this.button("photos-action", this.t("Fit window"), {
        commandId: "photos.zoom.set",
        input: { mode: "fit" }
      })
    );
    grid.appendChild(
      this.button("photos-action", this.t("Fill window"), {
        commandId: "photos.zoom.set",
        input: { mode: "fill" }
      })
    );
    grid.appendChild(
      this.button("photos-action", this.t("Actual size"), {
        commandId: "photos.zoom.set",
        input: { mode: "actual" }
      })
    );
    grid.appendChild(
      this.button("photos-action", this.t("Export copy"), {
        commandId: "photos.export"
      })
    );
    panel.appendChild(grid);
    return panel;
  }

  buildEditPanel() {
    const panel = this.el("section", `photos-panel${this.workspace === "edit" ? " active" : ""}`);
    panel.dataset.panel = "edit";
    panel.innerHTML = `<h2>${this.t("Adjust")}</h2><p>${this.t("Preview changes non-destructively. Hold the compare button to see the original.")}</p>`;

    const card = this.el("div", "photos-card");
    card.innerHTML = `${this.adjustmentControl("brightness", "Brightness", 0, 200, 100)}${this.adjustmentControl("contrast", "Contrast", 0, 200, 100)}${this.adjustmentControl("saturation", "Saturation", 0, 200, 100)}${this.adjustmentControl("grayscale", "Monochrome", 0, 100, 0)}${this.adjustmentControl("sepia", "Warmth", 0, 100, 0)}${this.adjustmentControl("blur", "Blur", 0, 20, 0)}${this.adjustmentControl("hue", "Hue", -180, 180, 0)}`;
    panel.appendChild(card);

    const grid = this.el("div", "photos-action-grid");
    const compareBtn = this.button(
      "photos-action",
      `<i class="bi bi-eye"></i> ${this.t("Compare")}`,
      null
    );
    compareBtn.dataset.action = "compare";
    grid.appendChild(compareBtn);

    grid.appendChild(
      this.button("photos-action", this.t("Reset"), {
        commandId: "photos.adjustments.reset"
      })
    );
    grid.appendChild(
      this.button("photos-action", `<i class="bi bi-crop"></i> ${this.t("Select crop")}`, () =>
        this.beginCrop()
      )
    );
    grid.appendChild(
      this.button("photos-action", `<i class="bi bi-check-lg"></i> ${this.t("Apply crop")}`, {
        commandId: "photos.crop.apply"
      })
    );
    grid.appendChild(
      this.button("photos-action", this.t("Cancel selection"), {
        commandId: "photos.selection.cancel"
      })
    );
    grid.appendChild(
      this.button("photos-action", this.t("Export copy"), {
        commandId: "photos.export"
      })
    );
    panel.appendChild(grid);
    return panel;
  }

  adjustmentControl(id, label, min, max, value) {
    return `<label for="photo-${id}"><span>${this.t(label)}</span><output data-output="${id}">${value}</output></label><input id="photo-${id}" data-adjustment="${id}" type="range" min="${min}" max="${max}" value="${value}">`;
  }

  buildPaintPanel() {
    const panel = this.el("section", `photos-panel${this.workspace === "paint" ? " active" : ""}`);
    panel.dataset.panel = "paint";
    panel.innerHTML = `<h2>${this.t("Paint")}</h2><p>${this.t("Draw directly over the image with familiar raster tools.")}</p>`;

    const toolsCard = this.el("div", "photos-card");
    const toolsGrid = this.el("div", "photos-tools");
    for (const [id, icon, label] of TOOLS) {
      const btn = this.button(
        `photos-tool${id === this.tool ? " active" : ""}`,
        `<i class="bi bi-${icon}"></i><span>${this.t(label)}</span>`,
        { commandId: "photos.tool.set", input: { tool: id } }
      );
      btn.dataset.tool = id;
      toolsGrid.appendChild(btn);
    }
    toolsCard.appendChild(toolsGrid);
    panel.appendChild(toolsCard);

    const configCard = this.el("div", "photos-card");
    configCard.innerHTML = `<label><span>${this.t("Color")}</span><input type="color" data-paint-color value="${escapeHtml(this.primaryColor)}"></label><div class="photos-colors"><span class="photos-color-preview" style="background:${escapeHtml(this.primaryColor)}"></span><code>${escapeHtml(this.primaryColor)}</code></div><label for="photo-stroke"><span>${this.t("Size")}</span><output data-stroke-output>${escapeHtml(this.strokeWidth)}px</output></label><input id="photo-stroke" type="range" min="1" max="80" value="${escapeHtml(this.strokeWidth)}" data-stroke-width>`;
    panel.appendChild(configCard);

    const actionGrid = this.el("div", "photos-action-grid");
    actionGrid.appendChild(
      this.button("photos-action", this.t("Clear paint"), {
        commandId: "photos.paint.clear"
      })
    );
    actionGrid.appendChild(
      this.button("photos-action", this.t("Export copy"), {
        commandId: "photos.export"
      })
    );
    panel.appendChild(actionGrid);

    return panel;
  }

  bindUi() {
    this.root.addEventListener("input", (event) => {
      const adj = event.target.dataset.adjustment;
      if (adj) {
        this.applicationContract.execute("photos.adjustment.set", {
          property: adj,
          value: Number(event.target.value)
        });
        return;
      }
      if (event.target.matches("[data-paint-color]")) {
        this.applicationContract.execute("photos.brush.set", { primaryColor: event.target.value });
        return;
      }
      if (event.target.matches("[data-stroke-width]")) {
        this.applicationContract.execute("photos.brush.set", { strokeWidth: Number(event.target.value) });
        return;
      }
    });

    this.stage.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        this.zoomAt(event.offsetX, event.offsetY, event.deltaY < 0 ? 1.12 : 0.89);
      },
      { passive: false }
    );

    this.stage.addEventListener("pointerdown", (event) => this.pointerDown(event));
    this.stage.addEventListener("pointermove", (event) => this.pointerMove(event));
    this.stage.addEventListener("pointerup", (event) => this.pointerUp(event));
    this.stage.addEventListener("pointercancel", (event) => this.pointerUp(event));

    this.stage.addEventListener("dragover", (event) => {
      if ([...event.dataTransfer.types].includes("Files")) {
        event.preventDefault();
        this.stage.classList.add("photos-drop-active");
      }
    });
    this.stage.addEventListener("dragleave", () => this.stage.classList.remove("photos-drop-active"));
    this.stage.addEventListener("drop", (event) => {
      event.preventDefault();
      this.stage.classList.remove("photos-drop-active");
      const file = event.dataTransfer.files?.[0];
      if (file?.type.startsWith("image/")) this.loadBrowserFile(file);
    });

    const compare = this.root.querySelector('[data-action="compare"]');
    const showOriginal = (active) => {
      this.before = active;
      if (this.beforeBadge) this.beforeBadge.hidden = !active;
      this.requestRender();
    };
    compare?.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      compare.setPointerCapture(event.pointerId);
      showOriginal(true);
    });
    compare?.addEventListener("pointerup", () => showOriginal(false));
    compare?.addEventListener("pointercancel", () => showOriginal(false));

    this.registerHotkey("photos-undo", { key: "z", ctrlKey: true }, "Undo", () =>
      this.applicationContract.execute("photos.undo").catch(() => {})
    );
    this.registerHotkey("photos-redo", { key: "y", ctrlKey: true }, "Redo", () =>
      this.applicationContract.execute("photos.redo").catch(() => {})
    );
    this.registerHotkey("photos-actual", { key: "0", ctrlKey: true }, "Actual size", () =>
      this.applicationContract.execute("photos.zoom.set", { mode: "actual" }).catch(() => {})
    );
  }

  _onDomainWorkspace(id) {
    this.root.querySelectorAll("[data-workspace]").forEach((button) =>
      button.classList.toggle("active", button.dataset.workspace === id)
    );
    this.root.querySelectorAll("[data-panel]").forEach((panel) =>
      panel.classList.toggle("active", panel.dataset.panel === id)
    );
    this.stage.dataset.tool = id === "paint" ? this.tool : "pan";
  }

  _onDomainZoom(mode, factor) {
    this.requestRender();
  }

  _onDomainTransform(state) {
    this.requestRender();
  }

  _onDomainAdjustment(prop, val) {
    const output = this.root.querySelector(`[data-output="${prop}"]`);
    if (output) output.textContent = String(val);
    const input = this.root.querySelector(`[data-adjustment="${prop}"]`);
    if (input && Number(input.value) !== val) input.value = String(val);
    this.requestRender();
  }

  _onDomainTool(id) {
    this.root.querySelectorAll("[data-tool]").forEach((button) =>
      button.classList.toggle("active", button.dataset.tool === id)
    );
    this.stage.dataset.tool = id;
  }

  _onDomainBrush(brush) {
    if (brush.primaryColor) {
      const prev = this.root.querySelector(".photos-color-preview");
      if (prev) prev.style.background = brush.primaryColor;
      const code = this.root.querySelector(".photos-colors code");
      if (code) code.textContent = brush.primaryColor;
      const input = this.root.querySelector("[data-paint-color]");
      if (input) input.value = brush.primaryColor;
    }
    if (brush.strokeWidth) {
      const output = this.root.querySelector("[data-stroke-output]");
      if (output) output.textContent = `${brush.strokeWidth}px`;
      const input = this.root.querySelector("[data-stroke-width]");
      if (input) input.value = String(brush.strokeWidth);
    }
  }

  async _executeApplyCrop(rect) {
    if (!this.source) return;
    const before = this.flattenCanvas({ applyTransforms: false });
    const cropped = document.createElement("canvas");
    cropped.width = rect.width;
    cropped.height = rect.height;
    cropped.getContext("2d").drawImage(
      before,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      0,
      0,
      rect.width,
      rect.height
    );

    const previous = {
      source: this.source,
      paintCanvas: this.paintCanvas,
      adjustments: { ...this.adjustments },
      rotation: this.rotation,
      flipX: this.flipX,
      flipY: this.flipY
    };
    const next = {
      source: cropped,
      paintCanvas: null,
      adjustments: { ...DEFAULT_ADJUSTMENTS },
      rotation: 0,
      flipX: false,
      flipY: false
    };

    const apply = (state) => {
      this.source = state.source;
      this.paintCanvas = state.paintCanvas;
      this.paintCtx = this.paintCanvas?.getContext("2d", { willReadFrequently: true }) || null;
      this.adjustments = { ...state.adjustments };
      this.rotation = state.rotation;
      this.flipX = state.flipX;
      this.flipY = state.flipY;
      this.model.dimensions = { width: this.source.width, height: this.source.height };
      this.zoomMode = "fit";
      this.markDirty();
      this.finishLoad(this.currentTab, "Image");
    };

    this.history.push({
      label: "crop",
      bytes: before.width * before.height * 4 + cropped.width * cropped.height * 4,
      undo: () => apply(previous),
      redo: () => apply(next)
    });

    apply(next);
  }

  _executeClearPaint() {
    if (!this.paintCanvas || !this.paintCtx) return;
    const before = this.paintCtx.getImageData(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    this.paintCtx.clearRect(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    this.commitPaintHistory(before);
  }

  syncAdjustment(key) {
    const input = this.root.querySelector(`[data-adjustment="${key}"]`);
    if (input) input.value = this.adjustments[key];
    const output = this.root.querySelector(`[data-output="${key}"]`);
    if (output) output.textContent = String(this.adjustments[key]);
    this.markDirty();
    this.requestRender();
  }

  buildMenuModel() {
    return [
      { labelKey: "Open File…", icon: "folder", hint: "Ctrl+O", action: () => this.openFileSelector() },
      { labelKey: "Save", icon: "floppy", hint: "Ctrl+S", action: () => this.applicationContract.execute("photos.save").catch(() => {}) },
      { labelKey: "Save As…", icon: "save2", action: () => this.saveActiveFileAs() },
      { type: "separator" },
      { label: "Export copy…", icon: "box-arrow-up", action: () => this.applicationContract.execute("photos.export").catch(() => {}) },
      { label: "Reset view", icon: "arrows-fullscreen", action: () => this.applicationContract.execute("photos.zoom.set", { mode: "fit" }).catch(() => {}) }
    ];
  }

  beginCrop() {
    this.applicationContract.execute("photos.workspace.set", { workspace: "paint" });
    this.applicationContract.execute("photos.tool.set", { tool: "select" });
  }

  resizeViewport() {
    if (!this.stage || !this.canvas) return;
    const rect = this.stage.getBoundingClientRect();
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(1, Math.floor(rect.height));
    if (this.canvas.width !== Math.floor(width * ratio) || this.canvas.height !== Math.floor(height * ratio)) {
      this.canvas.width = Math.floor(width * ratio);
      this.canvas.height = Math.floor(height * ratio);
      this.viewport = { width, height, ratio };
    }
  }

  requestRender() {
    if (this.renderPending) return;
    this.renderPending = true;
    requestAnimationFrame(() => {
      this.renderPending = false;
      this.renderViewport();
    });
  }

  documentSize() {
    if (!this.source) return { width: 0, height: 0 };
    const swap = Math.abs(this.rotation) % 180 === 90;
    return {
      width: swap ? this.source.height : this.source.width,
      height: swap ? this.source.width : this.source.height
    };
  }

  currentTransform() {
    const size = this.documentSize();
    const view = this.viewport || {
      width: this.stage?.clientWidth || 800,
      height: this.stage?.clientHeight || 600
    };
    if (this.zoomMode !== "custom") {
      return fitTransform(view.width, view.height, size.width, size.height, this.zoomMode);
    }
    return { scale: this.zoom, x: this.pan.x, y: this.pan.y };
  }

  renderViewport() {
    this.resizeViewport();
    const { width, height, ratio } = this.viewport || { width: 800, height: 600, ratio: 1 };
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    if (!this.source) {
      if (this.empty) this.empty.hidden = false;
      return;
    }
    if (this.empty) this.empty.hidden = true;

    const transform = this.currentTransform();
    const size = this.documentSize();
    this.zoom = transform.scale;
    this.pan = { x: transform.x, y: transform.y };
    this.canvas.style.filter = this.before ? "none" : adjustmentFilter(this.adjustments);

    ctx.save();
    ctx.translate(transform.x, transform.y);
    ctx.scale(transform.scale, transform.scale);

    const patternSize = 12;
    ctx.fillStyle = "#20242b";
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.fillStyle = "#2b3039";
    for (let y = 0; y < size.height; y += patternSize) {
      for (let x = 0; x < size.width; x += patternSize) {
        if ((x / patternSize + y / patternSize) % 2 === 0) {
          ctx.fillRect(x, y, patternSize, patternSize);
        }
      }
    }

    ctx.save();
    ctx.translate(size.width / 2, size.height / 2);
    ctx.rotate((this.rotation * Math.PI) / 180);
    ctx.scale(this.flipX ? -1 : 1, this.flipY ? -1 : 1);
    ctx.drawImage(this.source, -this.source.width / 2, -this.source.height / 2);
    if (this.paintCanvas) {
      ctx.drawImage(this.paintCanvas, -this.source.width / 2, -this.source.height / 2);
    }
    ctx.restore();

    if (this.drawing?.preview) this.drawShape(ctx, this.drawing.preview);
    if (this.selection) {
      ctx.save();
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1 / transform.scale;
      ctx.setLineDash([6 / transform.scale, 4 / transform.scale]);
      ctx.strokeRect(this.selection.x, this.selection.y, this.selection.width, this.selection.height);
      ctx.restore();
    }
    ctx.restore();

    const zoomPct = `${Math.round(transform.scale * 100)}%`;
    if (this.zoomLabel) this.zoomLabel.textContent = zoomPct;
    const infoZoom = this.root?.querySelector('[data-info="zoom"]');
    if (infoZoom) infoZoom.textContent = zoomPct;
    if (this.memEl) this.memEl.textContent = this.t("Undo {size}", { size: this.formatBytes(this.history.bytes) });
  }

  async _mountEditor(tab) {
    const generation = ++this.decodeGeneration;
    this.history.clear();
    this.paintCanvas = null;
    this.selection = null;
    this.adjustments = { ...DEFAULT_ADJUSTMENTS };
    this.rotation = 0;
    this.flipX = false;
    this.flipY = false;
    this.zoomMode = "fit";

    if (!tab.content) {
      const blank = document.createElement("canvas");
      blank.width = 1280;
      blank.height = 720;
      const context = blank.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, blank.width, blank.height);
      this.source = blank;
      this.model.setDocument({ width: blank.width, height: blank.height, hasImage: true });
      this.finishLoad(tab, "PNG");
      return;
    }

    try {
      const blob = await (
        await fetch(`data:${this.mimeForPath(tab.path)};base64,${tab.content}`)
      ).blob();
      const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
      if (generation !== this.decodeGeneration) {
        bitmap.close?.();
        return;
      }
      this.source = bitmap;
      this.model.setDocument({ width: bitmap.width, height: bitmap.height, hasImage: true });
      this.finishLoad(tab, blob.type.split("/")[1]?.toUpperCase() || "Image");
    } catch (error) {
      this.log.error("Photos decode failed", error);
      this.source = null;
      this.model.setDocument({ width: 0, height: 0, hasImage: false });
      this.requestRender();
    }
  }

  finishLoad(tab, format) {
    this.resizeViewport();
    this.requestRender();
    const size = this.documentSize();
    if (this.dimEl) this.dimEl.textContent = `${size.width} × ${size.height}`;
    const nameEl = this.root?.querySelector('[data-info="name"]');
    if (nameEl) nameEl.textContent = tab?.title || "Untitled";
    const dimInfo = this.root?.querySelector('[data-info="dimensions"]');
    if (dimInfo) dimInfo.textContent = `${size.width} × ${size.height}`;
    const formatInfo = this.root?.querySelector('[data-info="format"]');
    if (formatInfo) formatInfo.textContent = format;
  }

  mimeForPath(filePath = "") {
    const ext = path.extname(filePath).toLowerCase();
    return ext === ".jpg" || ext === ".jpeg"
      ? "image/jpeg"
      : ext === ".webp"
      ? "image/webp"
      : ext === ".gif"
      ? "image/gif"
      : ext === ".bmp"
      ? "image/bmp"
      : "image/png";
  }

  ensurePaintCanvas() {
    if (this.paintCanvas) return true;
    if (!this.source || this.source.width * this.source.height > 16_000_000) {
      this._alert?.(
        "Painting is limited to 16 megapixels so undo memory remains bounded. You can still view, adjust and export this image."
      );
      return false;
    }
    this.paintCanvas = document.createElement("canvas");
    this.paintCanvas.width = this.source.width;
    this.paintCanvas.height = this.source.height;
    this.paintCtx = this.paintCanvas.getContext("2d", { willReadFrequently: true });
    return true;
  }

  pointFromEvent(event) {
    const rect = this.canvas.getBoundingClientRect();
    const pt = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    return viewportToDocument(pt, this.currentTransform());
  }

  sourcePoint(pt) {
    const size = this.documentSize();
    let x = pt.x - size.width / 2;
    let y = pt.y - size.height / 2;
    const angle = (-this.rotation * Math.PI) / 180;
    const rx = x * Math.cos(angle) - y * Math.sin(angle);
    const ry = x * Math.sin(angle) + y * Math.cos(angle);
    return {
      x: (this.flipX ? -rx : rx) + this.source.width / 2,
      y: (this.flipY ? -ry : ry) + this.source.height / 2
    };
  }

  pointerDown(event) {
    if (!this.source) return;
    if (this.workspace !== "paint") {
      this.drawing = {
        type: "pan",
        start: { x: event.clientX, y: event.clientY },
        pan: { ...this.pan }
      };
      this.zoomMode = "custom";
      this.stage.setPointerCapture?.(event.pointerId);
      return;
    }

    const doc = this.pointFromEvent(event);
    const point = this.sourcePoint(doc);
    if (this.tool === "eyedropper") return this.pickColor(point);
    if (this.tool === "fill") return this.fillAt(point);
    if (this.tool === "text") return this.addText(point);
    if (!this.ensurePaintCanvas()) return;

    this.drawing = {
      type: this.tool,
      start: point,
      last: point,
      points: [point],
      before: this.paintCtx.getImageData(0, 0, this.paintCanvas.width, this.paintCanvas.height)
    };
    this.stage.setPointerCapture?.(event.pointerId);
  }

  pointerMove(event) {
    const doc = this.pointFromEvent(event);
    if (this.cursorEl) {
      this.cursorEl.textContent = `x ${Math.round(doc.x)} · y ${Math.round(doc.y)}`;
    }
    if (!this.drawing) return;

    if (this.drawing.type === "pan") {
      this.pan = {
        x: this.drawing.pan.x + event.clientX - this.drawing.start.x,
        y: this.drawing.pan.y + event.clientY - this.drawing.start.y
      };
      return this.requestRender();
    }

    const point = this.sourcePoint(doc);
    if (["brush", "pencil", "eraser"].includes(this.drawing.type)) {
      this.paintStroke(this.drawing.last, point, this.drawing.type);
      this.drawing.last = point;
      this.drawing.points.push(point);
    } else if (this.drawing.type === "select") {
      this.selection = normalizedRect(this.drawing.start, point, {
        width: this.source.width,
        height: this.source.height
      });
    } else {
      this.drawing.preview = { type: this.drawing.type, start: this.drawing.start, end: point };
    }
    this.requestRender();
  }

  pointerUp(event) {
    if (!this.drawing) return;
    const drawing = this.drawing;
    this.drawing = null;
    if (drawing.type === "pan") return;
    if (drawing.preview) {
      this.commitShape(drawing.preview);
      this.commitPaintHistory(drawing.before);
    }
    if (drawing.type === "select") return this.requestRender();
    if (["brush", "pencil", "eraser"].includes(drawing.type)) {
      this.commitPaintHistory(drawing.before);
    }
  }

  paintStroke(from, to, tool) {
    const ctx = this.paintCtx;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = tool === "pencil" ? 1 : this.strokeWidth;
    ctx.strokeStyle = this.primaryColor;
    if (tool === "eraser") ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.moveTo(from.x, from.y);
    ctx.lineTo(to.x, to.y);
    ctx.stroke();
    ctx.restore();
    this.markDirty();
  }

  drawShape(ctx, shape) {
    const start = this.sourceToDocument(shape.start);
    const end = this.sourceToDocument(shape.end);
    const rect = normalizedRect(start, end);
    ctx.save();
    ctx.strokeStyle = this.primaryColor;
    ctx.fillStyle = this.secondaryColor;
    ctx.lineWidth = this.strokeWidth;
    ctx.beginPath();
    if (shape.type === "line") {
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
    } else if (shape.type === "rectangle") {
      ctx.rect(rect.x, rect.y, rect.width, rect.height);
    } else if (shape.type === "ellipse") {
      ctx.ellipse(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        rect.width / 2,
        rect.height / 2,
        0,
        0,
        Math.PI * 2
      );
    }
    ctx.stroke();
    ctx.restore();
  }

  sourceToDocument(point) {
    const size = this.documentSize();
    let x = this.flipX ? -(point.x - this.source.width / 2) : point.x - this.source.width / 2;
    let y = this.flipY ? -(point.y - this.source.height / 2) : point.y - this.source.height / 2;
    const angle = (this.rotation * Math.PI) / 180;
    return {
      x: x * Math.cos(angle) - y * Math.sin(angle) + size.width / 2,
      y: x * Math.sin(angle) + y * Math.cos(angle) + size.height / 2
    };
  }

  commitShape(shape) {
    if (!this.ensurePaintCanvas()) return;
    this.paintCtx.save();
    this.paintCtx.strokeStyle = this.primaryColor;
    this.paintCtx.lineWidth = this.strokeWidth;
    this.paintCtx.lineCap = "round";
    const rect = normalizedRect(shape.start, shape.end);
    this.paintCtx.beginPath();
    if (shape.type === "line") {
      this.paintCtx.moveTo(shape.start.x, shape.start.y);
      this.paintCtx.lineTo(shape.end.x, shape.end.y);
    } else if (shape.type === "rectangle") {
      this.paintCtx.rect(rect.x, rect.y, rect.width, rect.height);
    } else if (shape.type === "ellipse") {
      this.paintCtx.ellipse(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        rect.width / 2,
        rect.height / 2,
        0,
        0,
        Math.PI * 2
      );
    }
    this.paintCtx.stroke();
    this.paintCtx.restore();
    this.markDirty();
    this.requestRender();
  }

  commitPaintHistory(before) {
    const after = this.paintCtx.getImageData(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    const bytes = before.data.byteLength + after.data.byteLength;
    this.history.push({
      bytes,
      undo: () => {
        this.paintCtx.putImageData(before, 0, 0);
        this.markDirty();
        this.requestRender();
      },
      redo: () => {
        this.paintCtx.putImageData(after, 0, 0);
        this.markDirty();
        this.requestRender();
      }
    });
    this.markDirty();
    this.requestRender();
  }

  fillAt(point) {
    if (!this.ensurePaintCanvas()) return;
    const before = this.paintCtx.getImageData(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    const color = this.hexToRgba(this.primaryColor);
    const after = new ImageData(new Uint8ClampedArray(before.data), before.width, before.height);
    floodFill(after, point.x, point.y, color);
    this.paintCtx.putImageData(after, 0, 0);
    this.commitPaintHistory(before);
  }

  pickColor(point) {
    const composite = this.flattenCanvas();
    const pixel = composite
      .getContext("2d")
      .getImageData(Math.floor(point.x), Math.floor(point.y), 1, 1).data;
    const hex = `#${[pixel[0], pixel[1], pixel[2]].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    this.applicationContract.execute("photos.brush.set", { primaryColor: hex });
  }

  async addText(point) {
    const value = await this.promptDialog?.(this.t("Enter text:"), {
      title: this.t("Add text"),
      placeholder: this.t("Text")
    });
    if (!value || !this.ensurePaintCanvas()) return;
    const before = this.paintCtx.getImageData(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    this.paintCtx.fillStyle = this.primaryColor;
    this.paintCtx.font = `${Math.max(12, this.strokeWidth * 3)}px var(--app-font-content, sans-serif)`;
    this.paintCtx.fillText(value, point.x, point.y);
    this.commitPaintHistory(before);
  }

  markDirty() {
    this.markActiveTabDirty(true);
  }

  zoomAt(x, y, factor) {
    const current = this.currentTransform();
    const next = clamp(current.scale * factor, 0.05, 32);
    this.zoomMode = "custom";
    this.zoom = next;
    this.pan = {
      x: x - ((x - current.x) * next) / current.scale,
      y: y - ((y - current.y) * next) / current.scale
    };
    this.requestRender();
  }

  flattenCanvas({ applyTransforms = true } = {}) {
    const size = applyTransforms
      ? this.documentSize()
      : { width: this.source?.width || 800, height: this.source?.height || 600 };
    const output = document.createElement("canvas");
    output.width = size.width;
    output.height = size.height;
    const context = output.getContext("2d");
    context.save();
    context.translate(size.width / 2, size.height / 2);
    if (applyTransforms) {
      context.rotate((this.rotation * Math.PI) / 180);
      context.scale(this.flipX ? -1 : 1, this.flipY ? -1 : 1);
    }
    context.filter = adjustmentFilter(this.adjustments);
    if (this.source) {
      context.drawImage(this.source, -this.source.width / 2, -this.source.height / 2);
    }
    context.filter = "none";
    if (this.paintCanvas) {
      context.drawImage(this.paintCanvas, -this.source.width / 2, -this.source.height / 2);
    }
    context.restore();
    return output;
  }

  async encodedBase64(type = "image/png", quality = 0.92) {
    const canvas = this.flattenCanvas();
    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob(
        (value) => (value ? resolve(value) : reject(new Error("Image encoding failed"))),
        type,
        quality
      )
    );
    return { blob, base64: await this.blobBase64(blob) };
  }

  blobBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async saveActiveFile() {
    const tab = this.currentTab;
    if (!tab) return { saved: false, cancelled: true };
    if (!tab.path) return this.saveActiveFileAs();
    return this.savePhoto(tab, tab.path);
  }

  async saveActiveFileAs() {
    const tab = this.currentTab;
    if (!tab) return { saved: false, cancelled: true };
    const selected = await this.showFileSelectorDialog("save-file", this.config.supportedExtensions);
    if (!selected) return { saved: false, cancelled: true };
    // docs/usage.md: a failed Save As keeps the document's previous name and location.
    const previous = { path: tab.path, title: tab.title };
    tab.path = selected;
    tab.title = path.basename(selected);
    this._renderTabStrip?.();
    try {
      return await this.savePhoto(tab, selected);
    } catch (error) {
      tab.path = previous.path;
      tab.title = previous.title;
      this._renderTabStrip?.();
      throw error;
    }
  }

  async savePhoto(tab, filePath) {
    try {
      const type = this.mimeForPath(filePath);
      const { base64 } = await this.encodedBase64(type);
      const bytes = base64ToUint8Array(base64);
      const expectedSha256 = await digestBytes(bytes);
      const written = await this.rpc("FileManagerRpc.writeFileVerified", {
        filePath,
        contentBase64: base64,
        expectedSha256
      });
      if (written?.success !== true || !written.sha256 || written.sha256 !== expectedSha256) {
        throw Object.assign(new Error("Durable photo save verification failed"), { code: "PHOTO_SAVE_FAILED" });
      }
      tab.content = base64;
      tab.originalContent = base64;
      tab.dirty = false;
      this._renderTabStrip?.();
      return { saved: true, filePath, bytes: written.bytes ?? bytes.length, sha256: written.sha256 };
    } catch (error) {
      await this._alert?.(`Could not save image: ${error.message}`);
      throw error;
    }
  }

  async exportToFile(filePath) {
    const type = "image/png";
    const { base64 } = await this.encodedBase64(type);
    const bytes = base64ToUint8Array(base64);
    const expectedSha256 = await digestBytes(bytes);
    const written = await this.rpc("FileManagerRpc.writeFileVerified", {
      filePath,
      contentBase64: base64,
      expectedSha256
    });
    if (written?.success !== true || !written.sha256 || written.sha256 !== expectedSha256) {
      throw Object.assign(new Error("Durable photo export verification failed"), { code: "PHOTO_EXPORT_FAILED" });
    }
    return { exported: true, durable: true, filePath, bytes: written.bytes ?? bytes.length, sha256: written.sha256 };
  }

  async exportCopy() {
    const type = "image/png";
    const { blob } = await this.encodedBase64(type);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${(this.currentTab?.title || "image").replace(/\.[^.]+$/, "")}-edited.png`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { exported: false, durable: false, dispatched: true, unverified: true };
  }

  async loadBrowserFile(file) {
    const base64 = await this.blobBase64(file);
    const tab = {
      id: `doc-${crypto.randomUUID()}`,
      path: null,
      title: file.name,
      content: base64,
      originalContent: base64,
      dirty: false
    };
    this.documentTabs.push(tab);
    this.activeTabId = tab.id;
    this._renderTabStrip?.();
    await this._mountEditor(tab);
  }

  hexToRgba(hex) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
      255
    ];
  }

  formatBytes(value) {
    const bytes = Math.max(0, Number(value) || 0);
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${bytes} B`;
  }

  destroy() {
    this.decodeGeneration += 1;
    this.resizeObserver?.disconnect();
    this.model?.destroy();
    super.destroy();
  }
}

export default OsPhotosApp;
