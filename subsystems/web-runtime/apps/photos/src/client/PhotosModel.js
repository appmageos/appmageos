import { BoundedPhotoHistory, clamp } from "./PhotoEditorModel.js";
import { contractError } from "@appmage/app-sdk";

export const ADJUSTMENT_LIMITS = Object.freeze({
  brightness: Object.freeze({ min: 0, max: 200, default: 100 }),
  contrast: Object.freeze({ min: 0, max: 200, default: 100 }),
  saturation: Object.freeze({ min: 0, max: 200, default: 100 }),
  grayscale: Object.freeze({ min: 0, max: 100, default: 0 }),
  sepia: Object.freeze({ min: 0, max: 100, default: 0 }),
  blur: Object.freeze({ min: 0, max: 20, default: 0 }),
  hue: Object.freeze({ min: -180, max: 180, default: 0 })
});

export const DEFAULT_ADJUSTMENTS = Object.freeze(
  Object.fromEntries(Object.entries(ADJUSTMENT_LIMITS).map(([k, v]) => [k, v.default]))
);

// docs/usage.md "Brush colours": #rrggbb only (#rgb expands); anything else is refused, nothing changes.
export function normalizeBrushColor(value, label) {
  const raw = typeof value === "string" ? value.trim() : "";
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/iu.exec(raw);
  const color = short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : raw;
  if (!/^#[0-9a-f]{6}$/iu.test(color)) {
    throw contractError("INVALID_COMMAND_INPUT", `Invalid ${label} color: use #rrggbb`);
  }
  return color.toLowerCase();
}

export const SUPPORTED_WORKSPACES = Object.freeze(["view", "edit", "paint"]);
export const SUPPORTED_TOOLS = Object.freeze([
  "select", "pencil", "brush", "eraser", "fill", "eyedropper", "line", "rectangle", "ellipse", "text"
]);
export const SUPPORTED_ZOOM_MODES = Object.freeze(["fit", "fill", "actual", "custom"]);

/**
 * Pure domain state and operation engine for Photos.
 * Manages workspaces, tools, adjustments, transforms, viewport zoom, selection, and bounded history.
 * Decoupled from direct DOM rendering and shared between human UI and agent contract.
 */
export class PhotosModel {
  constructor(initial = {}) {
    this.workspace = initial.workspace ?? "view";
    this.tool = initial.tool ?? "brush";
    this.primaryColor = initial.primaryColor ?? "#2563eb";
    this.secondaryColor = initial.secondaryColor ?? "#ffffff";
    this.strokeWidth = initial.strokeWidth ?? 8;
    this.adjustments = { ...DEFAULT_ADJUSTMENTS, ...(initial.adjustments || {}) };
    this.adjustmentOrigins = new Map();
    this.adjustmentHistoryTimer = null;
    this.zoomMode = initial.zoomMode ?? "fit";
    this.zoom = Number(initial.zoom) || 1;
    this.pan = { x: Number(initial.pan?.x) || 0, y: Number(initial.pan?.y) || 0 };
    this.rotation = (Number(initial.rotation) || 0) % 360;
    this.flipX = Boolean(initial.flipX);
    this.flipY = Boolean(initial.flipY);
    /** The marked area, in the opened picture's own pixels: it stays on what it marks when the picture is turned. */
    this.selection = initial.selection ? { ...initial.selection } : null;
    /** True while a drag over the picture chooses the area to keep. */
    this.cropping = false;
    this.dimensions = {
      width: Number(initial.dimensions?.width) || 0,
      height: Number(initial.dimensions?.height) || 0
    };
    this.hasImage = Boolean(initial.hasImage ?? (this.dimensions.width > 0 && this.dimensions.height > 0));
    this.isDirty = Boolean(initial.isDirty);
    this.history = initial.history instanceof BoundedPhotoHistory ? initial.history : new BoundedPhotoHistory();
    this.delegate = initial.delegate || null;
    this.listeners = new Set();
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(eventType) {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener({ type: eventType, state });
      } catch {
        // Observer failure must not corrupt domain state
      }
    }
  }

  setWorkspace(workspace) {
    if (!SUPPORTED_WORKSPACES.includes(workspace)) {
      throw contractError("INVALID_COMMAND_INPUT", `Unsupported workspace: ${workspace}`);
    }
    this.workspace = workspace;
    if (workspace !== "edit") this.cropping = false;
    this.notify("workspace");
    this.delegate?.onWorkspaceChange?.(workspace);
    return { workspace: this.workspace };
  }

  setZoom(mode, factor = null) {
    if (!SUPPORTED_ZOOM_MODES.includes(mode)) {
      throw contractError("INVALID_COMMAND_INPUT", `Unsupported zoom mode: ${mode}`);
    }
    let nextZoom = this.zoom;
    if (factor !== null && mode === "custom") {
      const numFactor = Number(factor);
      if (!Number.isFinite(numFactor) || numFactor < 0.05 || numFactor > 32) {
        throw contractError("INVALID_COMMAND_INPUT", "Zoom factor must be between 0.05 and 32");
      }
      nextZoom = clamp(numFactor, 0.05, 32);
    }
    this.zoomMode = mode;
    this.zoom = nextZoom;
    this.notify("zoom");
    this.delegate?.onZoomChange?.(mode, factor);
    return { mode: this.zoomMode, zoom: this.zoom };
  }

  transform(kind, amount = 0) {
    if (!["rotation", "flipX", "flipY"].includes(kind)) {
      throw contractError("INVALID_COMMAND_INPUT", `Unsupported transform kind: ${kind}`);
    }
    const previous = { rotation: this.rotation, flipX: this.flipX, flipY: this.flipY };
    if (kind === "rotation") {
      const amt = Number(amount);
      if (!Number.isInteger(amt) || amt % 90 !== 0) {
        throw contractError("INVALID_COMMAND_INPUT", "Rotation amount must be a multiple of 90 degrees");
      }
      if (amt % 360 === 0) throw contractError("INVALID_COMMAND_INPUT", "A rotation needs an amount: -270, -180, -90, 90, 180 or 270");
      this.flushAdjustmentOrigins();
      this.rotation = ((this.rotation + amt) % 360 + 360) % 360;
    } else {
      this.flushAdjustmentOrigins();
      // The flip comes before the turn: on a picture lying on its side the other axis is the one people see.
      const onItsSide = this.rotation % 180 !== 0;
      if ((kind === "flipX") !== onItsSide) this.flipX = !this.flipX;
      else this.flipY = !this.flipY;
    }
    const next = { rotation: this.rotation, flipX: this.flipX, flipY: this.flipY };
    const apply = (val) => {
      this.rotation = val.rotation;
      this.flipX = val.flipX;
      this.flipY = val.flipY;
      this.zoomMode = "fit";
      this.markDirty();
      this.delegate?.onTransformState?.(val);
      this.notify("transform");
    };

    this.history.push({
      label: `transform-${kind}`,
      bytes: 0,
      undo: () => apply(previous),
      redo: () => apply(next)
    });

    apply(next);
    return next;
  }

  setAdjustment(property, value) {
    const limits = ADJUSTMENT_LIMITS[property];
    if (!limits) {
      throw contractError("INVALID_COMMAND_INPUT", `Unknown adjustment property: ${property}`);
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
      throw contractError("INVALID_COMMAND_INPUT", `Adjustment value must be a finite number`);
    }
    if (num < limits.min || num > limits.max) {
      throw contractError(
        "INVALID_COMMAND_INPUT",
        `Adjustment ${property} must be between ${limits.min} and ${limits.max}`
      );
    }

    if (this.adjustments[property] === num) return { property, value: num };
    if (!this.adjustmentOrigins.has(property)) {
      this.adjustmentOrigins.set(property, this.adjustments[property]);
    }
    this.adjustments[property] = num;
    this.markDirty();
    this.scheduleAdjustmentCommit(property);
    this.delegate?.onAdjustmentChange?.(property, num);
    this.notify("adjustment");
    return { property, value: num };
  }

  scheduleAdjustmentCommit(property) {
    clearTimeout(this.adjustmentHistoryTimer);
    this.adjustmentHistoryTimer = setTimeout(() => this.commitAdjustmentHistory(property), 250);
  }

  commitAdjustmentHistory(property) {
    const previous = this.adjustmentOrigins.get(property);
    if (previous === undefined) return;
    this.adjustmentOrigins.delete(property);
    const next = this.adjustments[property];
    if (previous !== next) {
      this.history.push({
        label: `adjustment-${property}`,
        bytes: 0,
        undo: () => {
          this.adjustments[property] = previous;
          this.markDirty();
          this.delegate?.onAdjustmentSync?.(property, previous);
          this.notify("adjustment");
        },
        redo: () => {
          this.adjustments[property] = next;
          this.markDirty();
          this.delegate?.onAdjustmentSync?.(property, next);
          this.notify("adjustment");
        }
      });
      this.notify("history");
    }
  }

  flushAdjustmentOrigins() {
    clearTimeout(this.adjustmentHistoryTimer);
    for (const key of [...this.adjustmentOrigins.keys()]) {
      this.commitAdjustmentHistory(key);
    }
  }

  resetAdjustments() {
    this.flushAdjustmentOrigins();
    const previous = { ...this.adjustments };
    if (Object.entries(DEFAULT_ADJUSTMENTS).every(([key, neutral]) => previous[key] === neutral)) return { adjustments: previous };
    const next = { ...DEFAULT_ADJUSTMENTS };
    this.adjustments = next;
    const apply = (val) => {
      this.adjustments = { ...val };
      for (const [k, v] of Object.entries(val)) {
        this.delegate?.onAdjustmentSync?.(k, v);
      }
      this.markDirty();
      this.notify("adjustment");
    };

    this.history.push({
      label: "reset-adjustments",
      bytes: 0,
      undo: () => apply(previous),
      redo: () => apply(next)
    });

    apply(next);
    return { adjustments: { ...this.adjustments } };
  }

  setTool(tool) {
    if (!SUPPORTED_TOOLS.includes(tool)) {
      throw contractError("INVALID_COMMAND_INPUT", `Unsupported tool: ${tool}`);
    }
    this.tool = tool;
    this.notify("tool");
    this.delegate?.onToolChange?.(tool);
    return { tool: this.tool };
  }

  setBrush({ primaryColor, secondaryColor, strokeWidth } = {}) {
    const next = { primaryColor: this.primaryColor, secondaryColor: this.secondaryColor, strokeWidth: this.strokeWidth };
    if (primaryColor !== undefined) {
      next.primaryColor = normalizeBrushColor(primaryColor, "primary");
    }
    if (secondaryColor !== undefined) {
      next.secondaryColor = normalizeBrushColor(secondaryColor, "secondary");
    }
    if (strokeWidth !== undefined) {
      const sw = Number(strokeWidth);
      if (!Number.isInteger(sw) || sw < 1 || sw > 80) {
        throw contractError("INVALID_COMMAND_INPUT", "strokeWidth must be an integer between 1 and 80");
      }
      next.strokeWidth = sw;
    }
    Object.assign(this, next);
    this.notify("brush");
    this.delegate?.onBrushChange?.({
      primaryColor: this.primaryColor,
      secondaryColor: this.secondaryColor,
      strokeWidth: this.strokeWidth
    });
    return {
      primaryColor: this.primaryColor,
      secondaryColor: this.secondaryColor,
      strokeWidth: this.strokeWidth
    };
  }

  setSelection(rect) {
    if (!rect) {
      this.selection = null;
    } else {
      this.selection = {
        x: Math.round(Number(rect.x) || 0),
        y: Math.round(Number(rect.y) || 0),
        width: Math.max(0, Math.round(Number(rect.width) || 0)),
        height: Math.max(0, Math.round(Number(rect.height) || 0))
      };
    }
    this.notify("selection");
    return { selection: this.selection ? { ...this.selection } : null };
  }

  /** Choosing a crop happens in Edit, beside Apply crop; the paint tool in use stays as it is. */
  beginCrop() {
    if (this.workspace !== "edit") this.setWorkspace("edit");
    this.selection = null;
    this.cropping = true;
    this.delegate?.onCropping?.(true);
    this.notify("selection");
  }

  cancelSelection() {
    this.selection = null;
    this.cropping = false;
    this.delegate?.onCropping?.(false);
    this.delegate?.onSelectionCancel?.();
    this.notify("selection");
    return { cancelled: true };
  }

  async applyCrop() {
    if (!this.selection) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "No selection to crop");
    }
    const rect = { ...this.selection };
    if (rect.width < 2 || rect.height < 2) {
      throw contractError("INVALID_COMMAND_INPUT", "Crop selection must be at least 2x2 pixels");
    }

    this.flushAdjustmentOrigins();   // a step of its own, before the crop
    if (this.delegate?.onApplyCrop) {
      await this.delegate.onApplyCrop(rect);
    } else {
      this.dimensions = { width: rect.width, height: rect.height };
    }

    this.selection = null;
    this.cropping = false;
    this.delegate?.onCropping?.(false);
    if (this.workspace !== "edit") this.setWorkspace("edit");
    this.markDirty();
    this.notify("crop");
    return { cropped: true, dimensions: { ...this.dimensions } };
  }

  clearPaint() {
    this.flushAdjustmentOrigins();
    if (this.delegate?.onClearPaint?.() === false) return { cleared: false };
    this.markDirty();
    this.notify("paint");
    return { cleared: true };
  }

  undo() {
    this.flushAdjustmentOrigins();
    if (!this.history.canUndo) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing to undo");
    }
    const undone = this.history.undo();
    if (undone) {
      this.markDirty();
      this.delegate?.onRender?.();
      this.notify("history");
    }
    return { undone, canUndo: this.history.canUndo, canRedo: this.history.canRedo };
  }

  redo() {
    this.flushAdjustmentOrigins();
    if (!this.history.canRedo) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing to redo");
    }
    const redone = this.history.redo();
    if (redone) {
      this.markDirty();
      this.delegate?.onRender?.();
      this.notify("history");
    }
    return { redone, canUndo: this.history.canUndo, canRedo: this.history.canRedo };
  }

  async save(input = {}) {
    if (!this.hasImage) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "No image loaded to save");
    }
    if (!this.delegate?.onSave) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Save delegate unavailable");
    }
    const saving = this.delegate.pictureInFront?.();
    const result = await this.delegate.onSave(input);
    if (result?.cancelled) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Save cancelled by user");
    }
    if (!result?.saved) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Save operation failed");
    }
    // Two pictures since a tab can come to the front meanwhile: this model shows the one in front now, the answer is
    // about the one that was saved, which may have been edited since it was written.
    const front = this.delegate.pictureInFront?.();
    this.isDirty = front ? Boolean(front.dirty) : result.editedSince === true;
    this.notify("save");
    const { editedSince, ...answer } = result;
    return (saving ? saving.dirty : editedSince) ? { ...answer, editedSince: true } : answer;
  }

  async export(input = {}) {
    if (!this.hasImage) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "No image loaded to export");
    }
    if (!this.delegate?.onExport) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Export delegate unavailable");
    }
    const result = await this.delegate.onExport(input);
    if (result?.cancelled) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Export cancelled by user");
    }
    this.notify("export");
    return result;
  }

  setDocument({ width = 0, height = 0, hasImage = true } = {}) {
    this.dimensions = { width, height };
    this.hasImage = Boolean(hasImage && width > 0 && height > 0);
    this.rotation = 0;
    this.flipX = false;
    this.flipY = false;
    this.selection = null;
    this.adjustments = { ...DEFAULT_ADJUSTMENTS };
    this.zoomMode = "fit";
    this.isDirty = false;
    this.history.clear();
    this.notify("document");
  }

  markDirty(isDirty = true) {
    this.isDirty = isDirty;
    this.delegate?.onMarkDirty?.(isDirty);
  }

  getState() {
    return {
      workspace: this.workspace,
      tool: this.tool,
      zoomMode: this.zoomMode,
      zoom: this.zoom,
      rotation: this.rotation,
      flipX: this.flipX,
      flipY: this.flipY,
      hasImage: this.hasImage,
      dimensions: { ...this.dimensions },
      primaryColor: this.primaryColor,
      secondaryColor: this.secondaryColor,
      strokeWidth: this.strokeWidth,
      hasSelection: Boolean(this.selection),
      selection: this.selection ? { ...this.selection } : null,
      isDirty: this.isDirty,
      canUndo: this.history.canUndo,
      canRedo: this.history.canRedo
    };
  }

  getAdjustments() {
    return { ...this.adjustments };
  }

  getHistoryMetrics() {
    return {
      canUndo: this.history.canUndo,
      canRedo: this.history.canRedo,
      undoCount: this.history.undoEntries.length,
      redoCount: this.history.redoEntries.length,
      bytes: this.history.bytes
    };
  }

  destroy() {
    clearTimeout(this.adjustmentHistoryTimer);
    this.listeners.clear();
    this.history.clear();
  }
}
