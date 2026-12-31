import { OsAppShellBase, command, state, path, escapeHtml, contractError, writeWholeFile, sha256Of, askIfChangedOnDisk, fieldOwnsKey, DOCUMENT_SCHEMA, documentReference, requireDocument } from "@appmage/app-sdk";
import {
  adjustmentFilter,
  adjustPixels,
  clamp,
  fitTransform,
  floodFill,
  normalizedRect,
  viewportToDocument,
  BoundedPhotoHistory,
  PHOTO_HISTORY_BYTE_LIMIT
} from "../PhotoEditorModel.js";
import {
  READABLE_EXTENSIONS, SAVE_GROUPS, WRITABLE_EXTENSIONS, encodePicture, formatOfType, sniffType, typeOfName, writableFormat
} from "../PhotoFormats.js";
import { withCameraDetails } from "../JpegDetails.js";
import { FOLDER_STYLES, PhotosFolderView } from "./PhotosFolderView.js";
import { PhotosSlideshow, SLIDESHOW_STYLES } from "./PhotosSlideshow.js";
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
    },
    center: { type: "object", properties: { x: { type: "number", minimum: 0, maximum: 100000 }, y: { type: "number", minimum: 0, maximum: 100000 } }, required: ["x", "y"], additionalProperties: false }
  },
  required: ["mode"],
  additionalProperties: false
};

const pixels = { type: "integer", minimum: 0, maximum: 100000 };
const cropAreaSchema = { type: "object", properties: { x: pixels, y: pixels, width: pixels, height: pixels }, additionalProperties: false };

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
    },
    replace: {
      type: "boolean"
    },
    document: DOCUMENT_SCHEMA
  },
  additionalProperties: false
};
const thisDocument = { type: "object", properties: { document: DOCUMENT_SCHEMA }, required: ["document"], additionalProperties: false };


const filePathsSchema = { type: "array", items: { type: "string", maxLength: 4096 }, maxItems: 500 };
const folderSelectSchema = { type: "object", properties: { mode: { type: "string", enum: ["all", "none", "only", "add", "remove"] }, filePaths: filePathsSchema }, required: ["mode"], additionalProperties: false };
const slideshowSchema = {
  type: "object",
  properties: { action: { type: "string", enum: ["start", "pause", "resume", "next", "previous", "stop"] }, seconds: { type: "integer", minimum: 1, maximum: 120 } },
  required: ["action"], additionalProperties: false
};

const hexColor = { type: "string", maxLength: 7 };
const point = { type: "object", properties: { x: pixels, y: pixels }, required: ["x", "y"], additionalProperties: false };
const paintSchema = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["brush", "pencil", "eraser", "line", "rectangle", "ellipse", "fill", "text"] },
    points: { type: "array", items: point, maxItems: 2000 },
    text: { type: "string", maxLength: 500 }, color: hexColor, strokeWidth: { type: "integer", minimum: 1, maximum: 80 }
  },
  required: ["kind", "points"], additionalProperties: false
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

function bytesToBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

const byName = (x, y) => x.localeCompare(y, undefined, { numeric: true });

export class OsPhotosApp extends OsAppShellBase {
  readPhotoState = state({
    id: "photos.state", private: { none: "name, size and view of the open picture, never the picture" }, returns: "others",
    description: "Read the open picture: file, name, format, size as shown now (turns and flips included), its place in its folder, unsaved changes, workspace, tool, brush, zoom, and the area marked for a crop in pixels as shown (areaShown). unreadable is true when the window says that the file can't be shown.",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => this.pictureState());

  readTabs = state({
    id: "photos.tabs", private: { none: "names and places of the open pictures, as the file list shows them" }, returns: "others",
    description: "Read the open tabs: id, name, file, unsaved changes, `document` (what a command that loses work asks for; it is another one after every change), and which one is in front. app.tab.select shows one, app.tab.new opens an empty one.",
    inputSchema: empty,
    subscribe: (notify) => this.model.subscribe(notify)
  }, () => ({ tabs: this.documentTabs.map((tab) => ({ id: String(tab.id), title: tab.title, filePath: tab.path || null, dirty: Boolean(tab.dirty), document: documentReference(this, tab) })), activeTabId: this.activeTabId == null ? null : String(this.activeTabId) }));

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

  readFolder = state({
    id: "photos.folder", private: { none: "names of the pictures in the folder shown, as the file list shows them" }, returns: "others",
    description: "Read the folder view: whether it is open, its folder, how many pictures, their names (the first 500), the selected paths and how many deleted pictures can be taken back",
    inputSchema: empty,
    subscribe: (notify) => this.folder.model.subscribe(notify)
  }, () => this.folder.model.state());

  readSlideshow = state({
    id: "photos.slideshow", private: { none: "the picture shown by its name, its place and the seconds for each" }, returns: "others",
    description: "Read the slideshow: running, paused, the picture shown, its place and the seconds for each",
    inputSchema: empty,
    subscribe: (notify) => this.slideshow.subscribe(notify)
  }, () => this.slideshow.state());

  openPicture = command({
    id: "photos.open", risk: "local-write", intents: ["open this picture in Photos"], paths: { filePath: "read" },
    description: "Open a picture file in its own tab, or show its tab when it is open already. shown is false when the file is no picture Photos can read; the window says so too.",
    inputSchema: { type: "object", properties: { filePath: { type: "string", maxLength: 4096 } }, required: ["filePath"], additionalProperties: false }, timeoutMs: 30_000,
    verify: (input, result) => ({ passed: this.currentTab?.path === input.filePath && String(this.currentTab.id) === result?.tabId, shown: result?.shown })
  }, ({ filePath }) => this.openForCommand(filePath));

  closePicture = command({
    id: "photos.tab.close", risk: "local-write", intents: ["close this photo's tab"], loses: { discardChanges: true },
    description: "Close one tab by its id from photos.tabs. Unsaved changes are refused (UNSAVED_CHANGES) unless discardChanges is true and document is the tab's own from photos.tabs.",
    inputSchema: { type: "object", properties: { tabId: { type: "string", maxLength: 128 }, discardChanges: { type: "boolean" }, document: DOCUMENT_SCHEMA }, required: ["tabId"], additionalProperties: false }, timeoutMs: 30_000,
    verify: (input) => ({ passed: !this.documentTabs.some((tab) => String(tab.id) === input.tabId), tabs: this.documentTabs.length })
  }, (input) => this.closeForCommand(input));

  showFolder = command({
    id: "photos.folder.show", risk: "read", intents: ["show the pictures in a folder", "show all photos of a folder"], paths: { folderPath: "read" },
    description: "Show all pictures of a folder as small previews. Without folderPath: the folder of the open picture, otherwise the person's Pictures folder. Read photos.folder for the names.",
    inputSchema: { type: "object", properties: { folderPath: { type: "string", maxLength: 4096 } }, additionalProperties: false }, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: this.folder.isOpen && this.folder.model.folderPath === result?.folderPath, total: result?.total })
  }, ({ folderPath }) => this.folder.show(folderPath));

  closeFolder = command({
    id: "photos.folder.close", risk: "read",
    description: "Leave the folder view and go back to the open picture.",
    inputSchema: empty, enabled: () => this.folder.isOpen,
    verify: () => ({ passed: !this.folder.isOpen })
  }, async () => this.folder.close());

  openFromFolder = command({
    id: "photos.folder.open", risk: "local-write", intents: ["open this picture of the folder in photos"], paths: { filePath: "read" },
    description: "Open a picture of the shown folder and leave the folder view. shown is false when the file can't be read as a picture.",
    inputSchema: { type: "object", properties: { filePath: { type: "string", maxLength: 4096 } }, required: ["filePath"], additionalProperties: false },
    enabled: () => this.folder.isOpen, timeoutMs: 30_000,
    verify: (input) => ({ passed: this.currentTab?.path === input.filePath })
  }, ({ filePath }) => this.folder.open(filePath));

  selectInFolder = command({
    id: "photos.folder.select", risk: "read", paths: { "filePaths[]": "read" },
    description: "Select pictures of the shown folder: all, none, only the given filePaths, or add or remove them.",
    inputSchema: folderSelectSchema, enabled: () => this.folder.isOpen,
    verify: (_input, result) => ({ passed: this.folder.model.selected.size === result?.selectedCount, selectedCount: result?.selectedCount })
  }, async (input) => this.folder.model.select(input));

  trashFromFolder = command({
    id: "photos.folder.trash", risk: "destructive", paths: { "filePaths[]": "write" },
    description: "Move the given pictures of the shown folder to the Trash. The answer names those that failed. One that is open with unsaved changes is refused (UNSAVED_CHANGES) unless discardChanges is true and documents holds its document from photos.tabs. photos.trash.restore takes the last deletion back.",
    inputSchema: { type: "object", properties: { filePaths: filePathsSchema, discardChanges: { type: "boolean" }, documents: { type: "array", items: DOCUMENT_SCHEMA, maxItems: 100 } }, required: ["filePaths"], additionalProperties: false },
    enabled: () => this.folder.isOpen, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.failed?.length === 0 && result.trashed.every((file) => this.folder.model.indexOf(file) === -1), trashed: result?.trashed?.length, failed: result?.failed })
  }, (input) => this.folder.trash(input));

  restoreTrashed = command({
    id: "photos.trash.restore", risk: "local-write", intents: ["undelete the photo"],
    description: "Take the last deletion made in the folder view back from the Trash to where it was. Never replaces a file; one that can't go back stays in the Trash and is named in the answer.",
    inputSchema: empty, enabled: () => this.folder.model.trashed.length > 0, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.failed?.length === 0, restored: result?.restored?.length, failed: result?.failed })
  }, () => this.folder.restore());

  setSlideshow = command({
    id: "photos.slideshow.set", risk: "local-write", everyday: true, intents: ["start a slideshow", "stop the slideshow"],
    description: "Start, pause, resume or stop the slideshow, or show its next or previous picture. It shows the selected pictures of the folder view when several are selected, otherwise the whole folder, each for the given seconds (5).",
    inputSchema: slideshowSchema, timeoutMs: 30_000,
    verify: ({ action }, result) => ({ passed: action === "stop" ? !this.slideshow.running : this.slideshow.running && (action !== "pause" || this.slideshow.paused), ...result })
  }, (input) => this.runSlideshow(input));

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
    id: "photos.zoom.set", risk: "local-write", everyday: true,
    intents: ["show the left corner of the zoomed photo"],
    description: "Set zoom mode (fit, fill, actual) or a custom factor. With mode custom, center moves the picture: that point, in pixels of the picture as it is shown, comes to the middle of the window.",
    inputSchema: zoomSchema,
    verify: (_payload, result) => ({
          passed: this.model.zoomMode === result?.mode,
          mode: this.model.zoomMode,
          zoom: this.model.zoom
        })
  }, async (payload) => this.setZoom(payload.mode, payload.factor ?? null, payload.center));

  transformPhoto = command({
    id: "photos.transform", risk: "local-write",
    description: "Turn the picture (kind rotation with amount -90, 90, 180 or 270 degrees), or flip it as it is shown: flipX left to right, flipY top to bottom.",
    inputSchema: transformSchema, enabled: () => this.model.hasImage,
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
    inputSchema: adjustmentSchema, enabled: () => this.model.hasImage,
    verify: (payload, result) => ({
          passed: this.model.adjustments[payload.property] === result?.value,
          property: payload.property,
          value: this.model.adjustments[payload.property]
        })
  }, async (payload) => this.model.setAdjustment(payload.property, payload.value));

  resetPhotoAdjustments = command({
    id: "photos.adjustments.reset", risk: "destructive",
    description: "Reset all image adjustments of the open picture to their default values; document is its own from photos.state.",
    inputSchema: thisDocument, enabled: () => this.model.hasImage,
    verify: () => ({
          passed: Object.entries(DEFAULT_ADJUSTMENTS).every(
            ([k, v]) => this.model.adjustments[k] === v
          ),
          adjustments: this.model.adjustments
        })
  }, async ({ document }) => this.inFront(document) && this.model.resetAdjustments());

  choosePaintTool = command({
    id: "photos.tool.set", risk: "local-write",
    description: "Choose the paint tool the person uses next with the pointer. To paint yourself use photos.paint.add.",
    inputSchema: toolSchema,
    verify: (_payload, result) => ({
          passed: this.model.tool === result?.tool,
          tool: this.model.tool
        })
  }, async (payload) => this.model.setTool(payload.tool));

  configureBrush = command({
    id: "photos.brush.set", risk: "local-write",
    description: "Set the brush: primaryColor (#rrggbb) and strokeWidth in pixels, used for what is painted next.",
    inputSchema: brushSchema,
    verify: (payload, result) => ({
          passed:
            (payload.primaryColor ? this.model.primaryColor === normalizeBrushColor(payload.primaryColor, "primary") : true) &&
            (payload.strokeWidth ? this.model.strokeWidth === payload.strokeWidth : true),
          brush: result
        })
  }, async (payload) => this.model.setBrush(payload));

  stepPicture = command({
    id: "photos.picture.step", risk: "local-write", intents: ["next picture", "previous picture", "next photo"],
    description: "Show the next or previous picture of the folder the open picture is in, in name order; after the last comes the first. A picture with unsaved changes stays open in its own tab. shown is false when the file can't be read as a picture.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["next", "previous"] } }, required: ["direction"], additionalProperties: false },
    enabled: () => Boolean(this.currentTab?.path),
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: Boolean(result?.filePath) && this.currentTab?.path === result.filePath, filePath: this.currentTab?.path })
  }, async ({ direction }) => this.step(direction === "next" ? 1 : -1));

  copyPicture = command({
    id: "photos.copy", risk: "local-write", everyday: true, intents: ["copy the open photo"],
    description: "Copy the open picture as it looks now, unsaved changes included, to the clipboard, ready to paste as a picture.",
    inputSchema: empty, enabled: () => Boolean(this.model.hasImage), timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.copied === true })
  }, () => this.copyToClipboard());

  printPicture = command({
    id: "photos.print", risk: "local-write", intents: ["print the open photo"],
    description: "Open the print window for the open picture as it looks now, on one page. The person chooses the printer there.",
    inputSchema: empty, enabled: () => Boolean(this.model.hasImage), timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.opened === true })
  }, () => this.openPrint());

  showPictureInFiles = command({
    id: "photos.show-in-files", risk: "local-write", intents: ["show the open picture in its folder"],
    description: "Open the folder of the open picture in Files.",
    inputSchema: empty, enabled: () => Boolean(this.currentTab?.path),
    verify: (_input, result) => ({ passed: result?.shown === true, folder: result?.folder })
  }, () => this.showInFiles());

  usePictureAsBackground = command({
    id: "photos.background.set", risk: "local-write", intents: ["set this photo as my wallpaper", "use this picture as the desktop background"],
    description: "Make the open picture the desktop background. A picture with unsaved changes is refused (UNSAVED_CHANGES): save it first.",
    inputSchema: empty, enabled: () => Boolean(this.currentTab?.path), timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.set === true })
  }, () => this.setAsBackground());

  trashPicture = command({
    id: "photos.trash", risk: "destructive", intents: ["put the open photo in the trash", "trash this photo"], paths: { filePath: "write" },
    description: "Move the open picture's file to the Trash and show the next one of its folder. filePath must be the open picture's own. Unsaved changes are refused (UNSAVED_CHANGES) unless discardChanges is true and document is its own from photos.state. keptOpen is true when it was edited meanwhile: its tab stays with the changes.",
    inputSchema: { type: "object", properties: { filePath: { type: "string", maxLength: 4096 }, discardChanges: { type: "boolean" }, document: DOCUMENT_SCHEMA }, required: ["filePath"], additionalProperties: false },
    enabled: () => Boolean(this.currentTab?.path), timeoutMs: 30_000,
    verify: (input, result) => ({ passed: result?.trashed === true && (result.keptOpen === true || !this.documentTabs.some((tab) => tab.path === input.filePath)) })
  }, (input) => this.trashOpen(input));

  selectCrop = command({
    id: "photos.crop.select", risk: "local-write", everyday: true,
    description: "Mark the area to keep, in pixels of the picture as it is shown now (after turns and flips), then use photos.crop.apply. Without x, y, width and height the person marks it by dragging.",
    inputSchema: cropAreaSchema,
    enabled: () => Boolean(this.model.hasImage),
    verify: (input) => ({ passed: input.width === undefined ? this.model.cropping === true : Boolean(this.model.selection), selection: this.model.selection })
  }, async (area) => this.chooseCrop(area));

  cropPhoto = command({
    id: "photos.crop.apply", risk: "local-write",
    description: "Keep only the area marked with photos.crop.select, as one undo step. Turns and flips stay.",
    inputSchema: empty,
    enabled: () =>
          Boolean(
            this.model.selection &&
              this.model.selection.width >= 2 &&
              this.model.selection.height >= 2
          ),
    verify: () => ({
          passed: this.model.selection === null,
          cropped: true
        })
  }, async () => this.model.applyCrop());

  cancelPhotoSelection = command({
    id: "photos.selection.cancel", risk: "local-write", everyday: true,
    description: "Give up the area marked for a crop, or the marking itself, without cropping.",
    inputSchema: empty,
    enabled: () => Boolean(this.model.selection || this.model.cropping),
    verify: () => ({
          passed: this.model.selection === null && !this.model.cropping,
          cancelled: true
        })
  }, async () => this.model.cancelSelection());

  paintOnPhoto = command({
    id: "photos.paint.add", risk: "local-write", intents: ["write a text on the photo", "draw a box around something in the picture", "paint on the picture"],
    description: "Paint on the open picture, as one undo step. points are pixels of the picture as it is shown now. brush, pencil and eraser: the stroke through all points (one point: a dot); line: 2 points; rectangle and ellipse: 2 opposite corners, outline only; fill: 1 point; text: 1 point, where the line of text begins, and text; its height is three times strokeWidth, at least 12. color (#rrggbb) and strokeWidth count for this one only; without them the brush's are used. changed is false when no pixel changed. An empty tab gets a white sheet with photos.workspace.set paint.",
    inputSchema: paintSchema, enabled: () => this.model.hasImage, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: typeof result?.changed === "boolean" && (!result.changed || (this.model.isDirty && this.model.history.canUndo)), changed: result?.changed })
  }, async (input) => this.paintFor(input));

  pickPhotoColor = command({
    id: "photos.color.pick", risk: "local-write", intents: ["which color is this in the photo"],
    description: "Take the colour of one pixel of the open picture as it is shown now, and make it the brush's colour.",
    inputSchema: point, enabled: () => this.model.hasImage, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: this.model.primaryColor === result?.color, color: result?.color })
  }, async (at) => { const color = this.colorAt(this.pointInside(at)); this.model.setBrush({ primaryColor: color }); return { color }; });

  compareWithOriginal = command({
    id: "photos.original.show", risk: "read", intents: ["compare with the original photo"],
    description: "Show the picture without its adjustments and paint (show true), or as edited again (false). Only the view changes.",
    inputSchema: { type: "object", properties: { show: { type: "boolean" } }, required: ["show"], additionalProperties: false },
    enabled: () => this.model.hasImage,
    verify: ({ show }) => ({ passed: this.before === show })
  }, async ({ show }) => this.showOriginal(show));

  clearPhotoPaint = command({
    id: "photos.paint.clear", risk: "destructive",
    description: "Take away everything painted on the open picture; one undo step. document is its own from photos.state. cleared is false when nothing was painted.",
    inputSchema: thisDocument, enabled: () => this.model.hasImage,
    verify: (_input, result) => ({ passed: !this.isPainted(), cleared: result?.cleared })
  }, async ({ document }) => this.inFront(document) && this.model.clearPaint());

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
    id: "photos.save", risk: "local-write", loses: { replace: true }, paths: { filePath: "write" },
    description: "Save the current picture to its own file, or with filePath save it as that file; the ending (.png .jpg .jpeg .webp .bmp) sets the format. An original photo or any other existing file is replaced only with replace: true and document, the open picture's own from photos.state.",
    inputSchema: fileTargetSchema, timeoutMs: 30_000,
    enabled: () => this.model.hasImage,
    verify: (_payload, result) => ({
          passed: Boolean(result?.saved && result?.sha256),
          saved: Boolean(result?.saved),
          sha256: result?.sha256 || null,
          filePath: result?.filePath || null
        })
  }, async (payload) => this.model.save(payload));

  exportDocument = command({
    id: "photos.export", risk: "local-write", loses: { replace: true }, paths: { filePath: "write" },
    description: "Write a copy of the picture as it looks now, in the format of filePath's ending (.png .jpg .jpeg .webp .bmp). Without filePath a new file is made in the Pictures folder. An existing file is replaced only with replace: true and document, the open picture's own from photos.state. The open document stays as it is.",
    inputSchema: fileTargetSchema, timeoutMs: 30_000,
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
    .photos-stage[data-tool="select"],.photos-stage[data-tool="brush"],.photos-stage[data-tool="pencil"],.photos-stage[data-tool="eraser"],.photos-stage[data-tool="fill"],.photos-stage[data-tool="eyedropper"]{cursor:crosshair}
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
    .photos-main{position:relative}
    ${FOLDER_STYLES}${SLIDESHOW_STYLES}
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Photos",
      title: "Photos",
      tabsEnabled: true,
      tabsClosable: true,
      tabsShortcutsEnabled: true,
      documentMode: true,
      supportedExtensions: [...READABLE_EXTENSIONS],
      defaultFolder: "pictures",   // the file picker opens here when no file is open (user folders U6)
      fileFilters: [
        { label: "Images", patterns: READABLE_EXTENSIONS.map((ending) => `*${ending}`) },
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
      onCropping: () => this._showTool(),
      onApplyCrop: (rect) => this._executeApplyCrop(rect),
      onClearPaint: () => this._executeClearPaint(),
      onSave: (input) => this.saveForCommand(input),
      pictureInFront: () => this.currentTab,
      onExport: (input) => this.exportCopy(input),
      onMarkDirty: (dirty) => this.markActiveTabDirty(dirty)
    };


    this.folder = new PhotosFolderView(this);
    this.slideshow = new PhotosSlideshow(this, async (filePath) => base64ToUint8Array(await this.readDocumentFile(filePath, "base64")));

    this.decodeGeneration = 0;
    /** What each open tab holds on screen: picture, paint, adjustments and undo, while another tab is in front. */
    this.sessions = new Map();
    /** picture -> the file content it was decoded from, and picture -> its PNG bytes (for drafts). */
    this.decodedFrom = new WeakMap();
    this.sourceBytes = new WeakMap();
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
    void this.startWithPictures();
  }

  /** Opened without a picture, Photos shows the person's pictures. With none there, the empty tab says what to do. */
  async startWithPictures() {
    const nothingOpen = () => !this.launchIntent?.file && !this.folder.isOpen && this.documentTabs.length <= 1 && !this.currentTab?.path && !this.currentTab?.dirty && !this.model.hasImage;
    try {
      if (!nothingOpen()) return;
      const folder = await this.defaultPickerFolder();
      if (folder === "~" || !(await this.folder.list(folder)).length || !nothingOpen()) return;
      await this.folder.show(folder);
    } catch (error) { this.log.info("The pictures could not be shown at the start", { code: error?.code }); }
  }

  buildUi() {
    const root = this.el("div", "photos-root");
    this.root = root;
    this.workspaceHost.append(root);

    // Workspace Navigation Rail
    const rail = this.el("nav", "photos-rail");
    rail.setAttribute("data-os-adaptive", "rail"); // A bottom tab bar on a phone
    rail.setAttribute("aria-label", this.t("Photos workspaces"));
    this.folderButton = this.button("photos-rail-btn", `<i class="bi bi-grid-3x3-gap"></i><span>${this.t("Folder")}</span>`, () => this.showPicturesFolder());
    this.named(this.folderButton, "Folder");
    rail.appendChild(this.folderButton);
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
    this.named(openButton, "Open");
    toolbar.appendChild(openButton);
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-floppy"></i>`, () => this.saveActiveFile()), "Save")
    );
    toolbar.appendChild(this.el("span", "photos-separator"));

    const back = this.rightToLeft ? "right" : "left", on = this.rightToLeft ? "left" : "right";
    this.stepButtons = [["previous", back, -1, "Previous picture"], ["next", on, 1, "Next picture"]].map(([, icon, by, name]) =>
      this.named(this.button("photos-icon-button", `<i class="bi bi-chevron-${icon}"></i>`, () => this.goTo(by)), name));
    toolbar.append(...this.stepButtons, this.el("span", "photos-separator"));

    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-arrow-counterclockwise"></i>`, {
        commandId: "photos.undo"
      }), "Undo")
    );
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-arrow-clockwise"></i>`, {
        commandId: "photos.redo"
      }), "Redo")
    );
    toolbar.appendChild(this.el("span", "photos-separator"));

    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-zoom-out"></i>`, {
        commandId: "photos.zoom.set",
        input: () => this.zoomStep(0.83)
      }), "Zoom out")
    );
    this.zoomLabel = this.el("span", "photos-zoom-label", this.t("Fit"));
    toolbar.appendChild(this.zoomLabel);

    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-zoom-in"></i>`, {
        commandId: "photos.zoom.set",
        input: () => this.zoomStep(1.2)
      }), "Zoom in")
    );
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-arrows-fullscreen"></i>`, {
        commandId: "photos.zoom.set",
        input: { mode: "fit" }
      }), "Fit window")
    );
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-aspect-ratio"></i>`, {
        commandId: "photos.zoom.set",
        input: { mode: "actual" }
      }), "Actual size")
    );
    toolbar.appendChild(this.el("span", "photos-separator"));

    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-arrow-90deg-left"></i>`, {
        commandId: "photos.transform",
        input: { kind: "rotation", amount: -90 }
      }), "Rotate left")
    );
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-arrow-90deg-right"></i>`, {
        commandId: "photos.transform",
        input: { kind: "rotation", amount: 90 }
      }), "Rotate right")
    );
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-symmetry-horizontal"></i>`, {
        commandId: "photos.transform",
        input: { kind: "flipX" }
      }), "Flip horizontally")
    );
    toolbar.appendChild(
      this.named(this.button("photos-icon-button", `<i class="bi bi-symmetry-vertical"></i>`, {
        commandId: "photos.transform",
        input: { kind: "flipY" }
      }), "Flip vertically")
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
    empty.innerHTML = `<div><i class="bi bi-image"></i><strong>${this.t("Open an image or start painting")}</strong><span>${this.t("Drop a picture here")}</span></div>`;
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
    this.placeEl = this.el("span", "photos-place", "");
    status.append(this.dimEl, this.placeEl, this.cursorEl, this.el("span", "grow"), this.memEl);
    main.appendChild(status);

    this.folder.build(main);
    this.slideshow.build(root);
    this.folder.model.subscribe(() => this.folderButton.classList.toggle("active", this.folder.isOpen));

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

  /** An icon button's name, for the tooltip and the screen reader. */
  named(button, name) {
    button.title = this.t(name);
    button.setAttribute?.("aria-label", button.title);
    return button;
  }

  get rightToLeft() { return globalThis.document?.documentElement?.dir === "rtl"; }

  /** The pictures of the folder `filePath` is in, in the order Files shows them by name. */
  async picturesBeside(filePath) {
    const directoryPath = path.dirname(filePath);
    const listed = await this.rpc("FileManagerRpc.listDirectory", { directoryPath });
    return (listed?.files || [])
      .filter((file) => !file.isDir && READABLE_EXTENSIONS.includes(path.extname(file.name).toLowerCase()))
      .sort((x, y) => byName(x.name, y.name))
      .map((file) => file.path || path.join(directoryPath, file.name));
  }

  /** Shows the picture `by` places on. Asked again while one is being read, the steps add up to one jump. */
  step(by) {
    this._steps = (this._steps || 0) + by;
    return this._stepping ||= (async () => {
      try {
        let shown;
        while (this._steps) { const steps = this._steps; this._steps = 0; shown = await this._showBeside(steps); }
        return shown || { filePath: this.currentTab?.path };
      } finally { this._stepping = null; this._steps = 0; }
    })();
  }

  /** The same for a key or a button: a failure is told, and the picture stays. */
  async goTo(by) {
    try { await this.step(by); }
    catch (error) {
      this.log.warn("The next picture could not be shown", { code: error?.code, message: error?.message });
      this.appClient?.notifier?.toast?.(error?.code === "NO_FOLDER" ? this.t("Open a picture from a folder first.") : this.t("The next picture could not be opened."), { type: "warning" });
    }
  }

  async _showBeside(steps) {
    const tab = this.currentTab, from = tab?.path;
    if (!from) throw contractError("NO_FOLDER", "The open picture is in no folder yet");
    const pictures = await this.picturesBeside(from);
    if (!pictures.length) throw contractError("TARGET_NOT_FOUND", "The folder holds no pictures");
    // A picture that was deleted or renamed meanwhile keeps its place between its neighbours.
    let at = pictures.indexOf(from);
    if (at === -1) { const after = pictures.findIndex((file) => byName(path.basename(file), path.basename(from)) > 0); at = (after === -1 ? pictures.length : after) - (steps > 0 ? 1 : 0); }
    const index = (((at + steps) % pictures.length) + pictures.length) % pictures.length, target = pictures[index];
    if (target !== from) {
      const known = this.documentTabs.find((entry) => entry.path === target);
      const opened = await this.loadFile(target, { interactive: false });
      await this.editorReady;
      // The new one takes this tab's place, unless this tab holds work or the picture had a tab already.
      if (!known && opened && !tab.dirty && this.currentTab === opened) await this._replaceTab(tab, opened);
    }
    this._showPlace(index, pictures.length);
    return { filePath: target, position: index + 1, total: pictures.length, shown: Boolean(this.source) };
  }

  async _replaceTab(tab, opened) {
    const place = this.documentTabs.indexOf(tab);
    if (place === -1) return;
    this.documentTabs = this.documentTabs.filter((entry) => entry !== opened);
    this.documentTabs[place] = opened;
    try { await this.onDocumentTabClosed(tab); } catch (error) { this.log.warn("Releasing a closed tab failed", { error: error?.message }); }
    this._renderTabStrip();
    this.scheduleSaveTabsState();
  }

  _showPlace(index, total) { this.folderPlace = { position: index + 1, total }; if (this.placeEl) this.placeEl.textContent = total > 1 ? this.t("{index} of {total}", { index: index + 1, total }) : ""; }

  zoomStep(factor) { return { mode: "custom", factor: clamp(this.currentTransform().scale * factor, 0.05, 32) }; }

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
      this.button("photos-action", this.t("Export copy"), () => this.exportAs())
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
        commandId: "photos.adjustments.reset", input: () => ({ document: documentReference(this, this.currentTab) })
      })
    );
    grid.appendChild(
      this.button("photos-action", `<i class="bi bi-crop"></i> ${this.t("Select crop")}`, { commandId: "photos.crop.select" })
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
      this.button("photos-action", this.t("Export copy"), () => this.exportAs())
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
        commandId: "photos.paint.clear", input: () => ({ document: documentReference(this, this.currentTab) })
      })
    );
    actionGrid.appendChild(
      this.button("photos-action", this.t("Export copy"), () => this.exportAs())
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
        }).catch(() => this.showAdjustment(adj));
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
      void this.openDropped([...(event.dataTransfer.files || [])]);
    });

    const compare = this.root.querySelector('[data-action="compare"]');
    const showOriginal = (show) => this.applicationContract.execute("photos.original.show", { show }).catch(() => {});
    // The same with the keyboard: while Space or Enter is held.
    compare?.addEventListener("keydown", (event) => { if (!fieldOwnsKey(event) && [" ", "Enter"].includes(event.key)) { event.preventDefault(); if (!event.repeat) showOriginal(true); } });
    compare?.addEventListener("keyup", (event) => { if ([" ", "Enter"].includes(event.key)) showOriginal(false); });
    compare?.addEventListener("blur", () => { if (this.before) showOriginal(false); });
    compare?.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      compare.setPointerCapture(event.pointerId);
      showOriginal(true);
    });
    compare?.addEventListener("pointerup", () => showOriginal(false));
    compare?.addEventListener("pointercancel", () => showOriginal(false));

    this.registerHotkey("photos-slideshow", { key: "F5" }, this.t("Slideshow"), () => this.startSlideshow());
    // With the folder view or the slideshow in front, these keys mean nothing for the picture below.
    const registerHotkey = (id, shortcut, name, run) => this.registerHotkey(id, shortcut, name, (event) => {
      if (this.slideshow.running) return;
      if (this.folder.isOpen) { if (event?.key) this.folder.key(event, { fromPage: true }); return; }
      run(event);
    });
    // Pictures: arrows and Page keys. Not while an area is being marked, and never in a slider or a field.
    const turn = (by) => { if (!this.model.cropping && !this.drawing) void this.goTo(by); };
    const right = this.rightToLeft ? -1 : 1;
    for (const [key, by] of [["ArrowRight", right], ["ArrowLeft", -right], ["PageDown", 1], ["PageUp", -1]]) {
      registerHotkey(`photos-go-${key}`, { key, repeat: true }, this.t(by > 0 ? "Next picture" : "Previous picture"), () => turn(by));
    }
    // Zoom: + is Shift+= on many keyboards and its own key on others.
    for (const [id, shortcut, factor, name] of [["in", { key: "+" }, 1.2, "Zoom in"], ["in-shift", { key: "+", shiftKey: true }, 1.2, "Zoom in"], ["in-plain", { key: "=" }, 1.2, "Zoom in"], ["out", { key: "-" }, 0.83, "Zoom out"]]) {
      registerHotkey(`photos-zoom-${id}`, { ...shortcut, repeat: true }, this.t(name), () => { if (this.source) this.zoomBy(factor); });
    }
    registerHotkey("photos-copy", { key: "c", ctrlKey: true }, this.t("Copy"), () => this.act("photos.copy", {}, "Copied", "The picture could not be copied."));
    registerHotkey("photos-print", { key: "p", ctrlKey: true }, this.t("Print"), () => this.act("photos.print", {}, "", "The picture could not be printed."));
    registerHotkey("photos-trash", { key: "Delete" }, this.t("Move to Trash"), () => this.deletePicture());
    registerHotkey("photos-undo", { key: "z", ctrlKey: true }, this.t("Undo"), () =>
      this.applicationContract.execute("photos.undo").catch(() => {})
    );
    registerHotkey("photos-redo", { key: "y", ctrlKey: true }, this.t("Redo"), () =>
      this.applicationContract.execute("photos.redo").catch(() => {})
    );
    registerHotkey("photos-crop-apply", { key: "Enter" }, this.t("Apply crop"), () => {
      if (this.model.cropping && this.selection && !this.drawing) this.applicationContract.execute("photos.crop.apply").catch(() => {});
    });
    registerHotkey("photos-cancel", { key: "Escape" }, this.t("Cancel selection"), () => {
      if (this.model.cropping || this.selection) this.model.cancelSelection();
    });
    registerHotkey("photos-actual", { key: "0", ctrlKey: true }, this.t("Actual size"), () =>
      this.applicationContract.execute("photos.zoom.set", { mode: "actual" }).catch(() => {})
    );
  }

  showOriginal(show) {
    this.before = show;
    if (this.beforeBadge) this.beforeBadge.hidden = !show;
    this.requestRender();
    return { showingOriginal: show };
  }

  _onDomainWorkspace(id) {
    this.root.querySelectorAll("[data-workspace]").forEach((button) =>
      button.classList.toggle("active", button.dataset.workspace === id)
    );
    this.root.querySelectorAll("[data-panel]").forEach((panel) =>
      panel.classList.toggle("active", panel.dataset.panel === id)
    );
    this._showTool();
    if (this.folder.isOpen) this.folder.close(); // each of them is about the picture
    if (id === "paint") this.startBlankPicture();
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
    this._showTool();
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
      // The area is marked on the opened picture; what is left is shown turned as before.
      rotation: this.rotation,
      flipX: this.flipX,
      flipY: this.flipY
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
      this.finishLoad(this.currentTab, this.format);
    };

    this.history.push({
      label: "crop",
      bytes: before.width * before.height * 4 + cropped.width * cropped.height * 4,
      undo: () => apply(previous),
      redo: () => apply(next)
    });

    apply(next);
  }

  /** False when there was nothing to clear. */
  _executeClearPaint() {
    if (!this.paintCanvas || !this.paintCtx) return false;
    const before = this.paintPixels();
    this.paintCtx.clearRect(0, 0, this.paintCanvas.width, this.paintCanvas.height);
    return this.commitPaintHistory(before);
  }

  paintPixels() { return this.paintCtx.getImageData(0, 0, this.paintCanvas.width, this.paintCanvas.height); }

  /** True when the paint layer holds anything that can be seen. */
  isPainted() {
    if (!this.paintCanvas) return false;
    const { data } = this.paintPixels();
    for (let at = 3; at < data.length; at += 4) if (data[at]) return true;
    return false;
  }

  /** The slider and its number follow the picture on screen. */
  showAdjustment(key) {
    const input = this.root?.querySelector(`[data-adjustment="${key}"]`);
    if (input) input.value = this.adjustments[key];
    const output = this.root?.querySelector(`[data-output="${key}"]`);
    if (output) output.textContent = String(this.adjustments[key]);
  }

  syncAdjustment(key) {
    this.showAdjustment(key);
    this.markDirty();
    this.requestRender();
  }

  async copyToClipboard() {
    const tab = this.currentTab, bytes = await encodePicture(this.flattenCanvas(), "image/png", { createCanvas: (width, height) => this.createCanvas(width, height) });
    try { await navigator.clipboard.write([new ClipboardItem({ "image/png": new Blob([bytes], { type: "image/png" }) })]); }
    catch (error) {
      // The page may write only right after a key or a click. The system can copy a file, but only the saved picture.
      this.log.debug("Copying through the system instead", { message: error?.message });
      if (tab.dirty || !tab.path) throw contractError("CLIPBOARD_FAILED", "The clipboard did not take the edited picture");
      const reply = await this.rpc("ClipboardRpc.write", { imagePath: tab.path });
      if (reply?.ok === false || reply?.success === false) throw contractError("CLIPBOARD_FAILED", "The clipboard did not take the picture");
    }
    return { copied: true };
  }

  async openPrint() {
    const { base64 } = await this.encodedBase64("image/png");
    const page = this.el("div"), image = this.el("img");
    image.src = `data:image/png;base64,${base64}`;
    page.append(image);
    this._printPreview(page, "img { max-width: 100%; max-height: 95vh; }");
    return { opened: true };
  }

  async showInFiles() {
    const folder = path.dirname(this.currentTab.path);
    const reply = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: folder });
    if (reply?.success === false) throw contractError("OPEN_FAILED", "Files could not be opened");
    return { shown: true, folder };
  }

  async setAsBackground() {
    const tab = this.currentTab;
    if (tab.dirty) throw contractError("UNSAVED_CHANGES", "The picture has unsaved changes; save it first");
    const reply = await this.rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config: { type: "image", value: tab.path } });
    if (reply?.success === false) throw contractError("BACKGROUND_FAILED", "The desktop background was not changed");
    return { set: true };
  }

  /** The picture in front, only while it is exactly the one that was looked at (DocumentQuestion.js). */
  inFront(document) {
    const tab = requireDocument(this, document);
    if (tab !== this.currentTab) throw contractError("STALE_TARGET", "Another picture is in front now; nothing was done");
    return tab;
  }

  /** Closes a tab without the question about its changes; they stay unsaved, and asked about, when it can't be closed. */
  async closeWithoutAsking(tab) {
    const { dirty } = tab;
    tab.dirty = false;
    try { await this.closeTab(tab.id); }
    finally { if (this.documentTabs.includes(tab)) tab.dirty = tab.dirty || dirty; }
  }

  async trashOpen({ filePath, discardChanges = false, document }) {
    const tab = this.currentTab;
    if (tab?.path !== filePath) throw contractError("STALE_TARGET", "Another picture is in front now");
    if (tab.dirty && !discardChanges) throw contractError("UNSAVED_CHANGES", "The picture has unsaved changes; save them or pass discardChanges: true");
    if (tab.dirty) this.inFront(document);
    const mark = this.documentMark(tab), reply = await this.rpc("FileManagerRpc.trashPaths", { paths: [filePath] });
    if (reply?.success !== true) throw contractError("TRASH_FAILED", "The file could not be moved to the Trash");
    if (this.documentMark(tab) !== mark) return { trashed: true, filePath, keptOpen: true };   // edited since: nobody agreed to lose that
    const { dirty } = tab;
    tab.dirty = false;
    await this.step(1).catch(() => {});   // the last picture of a folder has no next one
    if (!this.documentTabs.includes(tab)) return { trashed: true, filePath };
    tab.dirty = tab.dirty || dirty;
    if (this.documentMark(tab) !== mark) return { trashed: true, filePath, keptOpen: true };   // edited while the next one was loading
    await this.closeWithoutAsking(tab);
    return { trashed: true, filePath };
  }

  /** Delete for a person: asks when changes would be lost; the file itself can be taken back from the Trash. */
  async deletePicture() {
    const tab = this.currentTab;
    if (!tab?.path) return;
    if (tab.dirty && !(await this.askAboutDocument(tab, () => this.destructiveDialog(this.t("“{name}” has unsaved changes. They are lost when you move it to the Trash.", { name: tab.title }), { title: this.t("Move to Trash"), labels: { primary: this.t("Move to Trash"), secondary: this.t("Cancel") } })))) return;
    await this.act("photos.trash", { filePath: tab.path, ...(tab.dirty ? { discardChanges: true, document: documentReference(this, tab) } : {}) }, "Moved to the Trash.", "The picture could not be moved to the Trash.");
  }

  // ---- the folder view and the slideshow ----------------------------------------------------------

  showPicturesFolder(folderPath) { return this.folder.act(() => this.folder.show(folderPath), "The folder could not be opened."); }

  /** A picture that comes to the front, from its tab or from Files, is not left behind the folder view. */
  selectTab(...how) {
    if (this.folder?.isOpen && !this.folder.trashing) this.folder.close();
    return super.selectTab(...how);
  }

  /** A folder opened with Photos is shown as a folder, not as a row of tabs. */
  async loadFolder(folderPath, { interactive = true } = {}) {
    if (interactive) await this.showPicturesFolder(folderPath); else await this.folder.show(folderPath);
    return null;
  }

  async runSlideshow({ action, seconds }) {
    const { slideshow } = this;
    if (action === "stop") return slideshow.stop();
    if (action === "next" || action === "previous") return slideshow.step(action === "next" ? 1 : -1);
    if (action !== "start") return slideshow.pause(action === "pause");
    const { model } = this.folder, open = this.currentTab?.path;
    let pictures, from = open;
    if (model.open) {
      const chosen = model.chosen();
      pictures = chosen.length > 1 ? chosen : model.pictures.map((picture) => picture.path);
      from = chosen[0] || model.focused;
    } else pictures = (await this.folder.list(await this.folder.start())).map((picture) => picture.path);
    return slideshow.start({ pictures, from, ...(seconds ? { seconds } : {}) });
  }

  startSlideshow() { return this.slideshow.running ? null : this.folder.act(() => this.runSlideshow({ action: "start" }), "The pictures could not be shown."); }

  /** The folder view goes on where the slideshow ended. */
  afterSlideshow(filePath) {
    const { model } = this.folder;
    if (!model.open) { this.stage.focus?.(); return; }
    if (model.selected.size < 2 && model.indexOf(filePath) !== -1) model.pick(filePath);
    this.folder.grid.focus?.();
    this.folder.scrollToFocused();
  }

  // ---- what only the Assistant's commands need: the window does these with the pointer and dialogs ----

  /** What the window shows about the picture, for photos.state. */
  pictureState() {
    const tab = this.currentTab, { model } = this, shown = this.documentSize();
    const area = this.source && model.selection ? normalizedRect(...[[0, 0], [model.selection.width, model.selection.height]].map(([x, y]) => this.sourceToDocument({ x: model.selection.x + x, y: model.selection.y + y }))) : null;
    return { ...model.getState(), filePath: tab?.path || null, name: tab?.title || null, document: tab ? documentReference(this, tab) : null, format: this.source ? this.format || null : null, shown,
      position: this.folderPlace?.position ?? null, folderTotal: this.folderPlace?.total ?? null,
      areaShown: area && Object.fromEntries(Object.entries(area).map(([key, value]) => [key, Math.round(value)])),
      choosingArea: model.cropping, showingOriginal: this.before, unreadable: tab?.unreadable === true };
  }

  async openForCommand(filePath) {
    if (!filePath.startsWith("/")) throw contractError("INVALID_PATH", "filePath must be absolute");
    const tab = await this.loadFile(filePath, { interactive: false });
    if (!tab) throw contractError("INVALID_PATH", "This is a folder; its pictures are shown now. photos.folder.open opens one");
    await this.editorReady;
    return { tabId: String(tab.id), filePath, shown: Boolean(this.source) };
  }

  async closeForCommand({ tabId, discardChanges = false, document }) {
    const tab = this.documentTabs.find((item) => String(item.id) === tabId);
    if (!tab) throw contractError("TARGET_NOT_FOUND", "No tab has this id; read photos.tabs");
    if (tab.dirty && !discardChanges) throw contractError("UNSAVED_CHANGES", "The picture has unsaved changes; save them or pass discardChanges: true");
    if (tab.dirty && requireDocument(this, document) !== tab) throw contractError("STALE_TARGET", "`document` is another tab than tabId; nothing was closed");
    await this.closeWithoutAsking(tab);
    return { closed: true, tabId };
  }

  /** A point as shown, on the opened picture. */
  pointInside({ x, y }) {
    const { width, height } = this.documentSize();
    if (x >= width || y >= height) throw contractError("INVALID_COMMAND_INPUT", `The point ${x},${y} is beside the picture (${width}x${height})`);
    // The middle of the pixel: a corner would land on its neighbour once the picture is turned.
    return this.sourcePoint({ x: x + 0.5, y: y + 0.5 });
  }

  /** One stroke, shape, fill or text, by the same painting the pointer uses. */
  paintFor({ kind, points, text, color, strokeWidth }) {
    const wanted = { line: 2, rectangle: 2, ellipse: 2, fill: 1, text: 1 }[kind];
    if (wanted ? points.length !== wanted : !points.length) throw contractError("INVALID_COMMAND_INPUT", `${kind} needs ${wanted ? `${wanted} point${wanted > 1 ? "s" : ""}` : "at least one point"}`);
    if ((kind === "text") !== Boolean(text?.trim())) throw contractError("INVALID_COMMAND_INPUT", kind === "text" ? "text needs text" : `${kind} takes no text`);
    const at = points.map((item) => this.pointInside(item)), brush = { primaryColor: this.primaryColor, strokeWidth: this.strokeWidth };
    const own = { primaryColor: color === undefined ? brush.primaryColor : normalizeBrushColor(color, "paint"), strokeWidth: strokeWidth ?? brush.strokeWidth };
    if (!this.canPaint()) throw contractError("PICTURE_TOO_LARGE", "Painting works on pictures up to 16 megapixels");
    this.ensurePaintCanvas();
    const before = this.paintPixels();
    try {
      Object.assign(this, own);
      if (kind === "text") this.paintText(at[0], text);
      else if (kind === "fill") this.fillLayer(at[0]);
      else if (wanted) this.commitShape({ type: kind, start: at[0], end: at[1] });
      else at.forEach((to, index) => this.paintStroke(at[Math.max(0, index - 1)], to, kind));
    } finally { Object.assign(this, brush); }
    return { changed: this.commitPaintHistory(before) };
  }

  /** Runs a command from the menu or a key and tells the person how it went, in plain words. */
  async act(commandId, input, done, failed) {
    let text = done && this.t(done), type = "success";
    try { await this.applicationContract.execute(commandId, input); }
    catch (error) {
      this.log.warn(`${commandId} failed`, { code: error?.code, message: error?.message });
      text = error?.code === "UNSAVED_CHANGES" ? this.t("Save the picture first.") : this.t(failed);
      type = "warning";
    }
    if (text) this.appClient?.notifier?.toast?.(text, { type });
  }

  buildMenuModel() {
    return [
      { labelKey: "Open File…", icon: "folder", hint: "Ctrl+O", action: () => this.openFileSelector() },
      { labelKey: "Save", icon: "floppy", hint: "Ctrl+S", action: () => this.saveActiveFile() },
      { labelKey: "Save As…", icon: "save2", action: () => this.saveActiveFileAs() },
      { type: "separator" },
      { labelKey: "Show folder", icon: "grid-3x3-gap", action: () => this.showPicturesFolder() },
      { labelKey: "Slideshow", icon: "play-btn", hint: "F5", action: () => this.startSlideshow() },
      { labelKey: "Next picture", icon: "chevron-right", hint: "→", action: () => this.goTo(1) },
      { labelKey: "Previous picture", icon: "chevron-left", hint: "←", action: () => this.goTo(-1) },
      { type: "separator" },
      { labelKey: "Export copy…", icon: "box-arrow-up", action: () => this.exportAs() },
      { labelKey: "Copy", icon: "clipboard", hint: "Ctrl+C", action: () => this.act("photos.copy", {}, "Copied", "The picture could not be copied.") },
      { labelKey: "Print", icon: "printer", hint: "Ctrl+P", action: () => this.act("photos.print", {}, "", "The picture could not be printed.") },
      { labelKey: "Set as desktop background", icon: "display", action: () => this.act("photos.background.set", {}, "This picture is your desktop background now.", "The desktop background could not be changed.") },
      { labelKey: "Show in Files", icon: "folder2-open", action: () => this.act("photos.show-in-files", {}, "", "Files could not be opened.") },
      { labelKey: "Move to Trash", icon: "trash", hint: "Delete", action: () => this.deletePicture() },
      { type: "separator" },
      { labelKey: "Reset view", icon: "arrows-fullscreen", action: () => this.applicationContract.execute("photos.zoom.set", { mode: "fit" }).catch(() => {}) }
    ];
  }

  /** Marks the area to keep: the one given, in pixels as shown, or the one the person drags next. */
  chooseCrop({ x = 0, y = 0, width, height } = {}) {
    if ((width === undefined) !== (height === undefined)) throw contractError("INVALID_COMMAND_INPUT", "Give x, y, width and height, or none of them");
    if (width === undefined) {
      this.model.beginCrop();
      this.appClient?.notifier?.toast?.(this.t("Drag over the part of the picture to keep, then choose Apply crop."), { type: "info" });
      return { choosing: true };
    }
    const size = this.documentSize();
    if (width < 2 || height < 2 || x + width > size.width || y + height > size.height) throw contractError("INVALID_COMMAND_INPUT", `The area must be at least 2x2 and inside the picture (${size.width}x${size.height})`);
    this.model.beginCrop();
    this.model.setSelection(normalizedRect(this.sourcePoint({ x, y }), this.sourcePoint({ x: x + width, y: y + height })));
    this.requestRender();
    return { choosing: false, area: { x, y, width, height } };
  }

  /** The pointer's shape says what a drag does. */
  _showTool() { this.stage.dataset.tool = this.workspace === "paint" ? this.tool : this.model.cropping ? "select" : "pan"; }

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
      if (this.empty) this.empty.hidden = this.shownTab?.reading === true;
      return;
    }
    if (this.empty) this.empty.hidden = true;

    const transform = this.currentTransform();
    const size = this.documentSize();
    this.zoom = transform.scale;
    this.pan = { x: transform.x, y: transform.y };
    this.canvas.style.filter = this.before ? "none" : adjustmentFilter({ ...this.adjustments, blur: this.adjustments.blur * transform.scale });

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
    if (this.paintCanvas && !this.before) {
      ctx.drawImage(this.paintCanvas, -this.source.width / 2, -this.source.height / 2);
    }
    if (this.selection) {
      // Marked on the picture itself, so it turns with it.
      const { x, y, width: w, height: h } = this.selection, line = 1 / transform.scale;
      ctx.translate(-this.source.width / 2, -this.source.height / 2);
      ctx.lineWidth = line;
      ctx.strokeStyle = "#000";
      ctx.strokeRect(x, y, w, h);
      ctx.strokeStyle = "#fff";
      ctx.setLineDash([6 * line, 4 * line]);
      ctx.strokeRect(x, y, w, h);
    }
    ctx.restore();

    if (this.drawing?.preview) this.drawShape(ctx, this.drawing.preview);
    ctx.restore();

    const zoomPct = `${Math.round(transform.scale * 100)}%`;
    if (this.zoomLabel) this.zoomLabel.textContent = zoomPct;
    const infoZoom = this.root?.querySelector('[data-info="zoom"]');
    if (infoZoom) infoZoom.textContent = zoomPct;
    if (this.memEl) this.memEl.textContent = this.t("Undo {size}", { size: this.formatBytes(this.history.bytes) });
  }

  /** `content` is the picture as it was opened; the work is in the edits (DocumentQuestion.js). */
  documentMark(tab) { return tab.edits || 0; }

  /** A tab keeps its unsaved edits and its undo history while another one is looked at. */
  flushActiveEditorToTab() {
    const tab = this.currentTab;
    if (!tab || this.shownTab !== tab || !this.source) return;
    this.model.flushAdjustmentOrigins();
    if (!tab.dirty && !this.history.canUndo && !this.history.canRedo) { this.sessions.delete(tab.id); return; }
    this.sessions.set(tab.id, {
      source: this.source, paintCanvas: this.paintCanvas, format: this.format, history: this.history,
      adjustments: { ...this.adjustments }, rotation: this.rotation, flipX: this.flipX, flipY: this.flipY,
      selection: this.selection, zoomMode: this.zoomMode, zoom: this.zoom, pan: { ...this.pan }
    });
    this.trimHiddenHistory(tab.id);
  }

  /** Undo steps hold whole pictures: hidden tabs share one tab's budget, oldest steps go first. The edits stay. */
  trimHiddenHistory(keepId) {
    let bytes = 0;
    for (const [id, { history }] of [...this.sessions].reverse()) {
      if (id === keepId) continue;
      bytes += history.bytes;
      while (bytes > PHOTO_HISTORY_BYTE_LIMIT && history.undoEntries.length) {
        const step = history.undoEntries.shift().bytes;
        history.bytes -= step;
        bytes -= step;
      }
    }
  }

  onDocumentTabClosed(tab) {
    this.sessions.delete(tab.id);
    super.onDocumentTabClosed?.(tab);
  }

  /** A draft is the opened file, the paint, a cropped picture of its own, and the settings; big parts are stored when they change. */
  async draftParts(tab) {
    this.flushActiveEditorToTab();
    const session = this.sessions.get(tab.id);
    if (!session) return null;
    const { source, paintCanvas, history, ...settings } = session;
    tab.draftNotes = settings;
    const png = (canvas) => encodePicture(canvas, "image/png", {});
    const paint = paintCanvas ? await png(paintCanvas) : null;
    // The opened file is enough while the picture is what it decodes to; a crop or a white sheet is a picture of its own.
    const own = this.decodedFrom.get(source) === tab.content ? null : this.sourceBytes.get(source) || await png(source);
    if (own) this.sourceBytes.set(source, own);
    return { content: tab.content || "", ...(own ? { source: own } : {}), ...(paint ? { paint } : {}) };
  }

  async applyDraft(tab, { content, source, paint }) {
    const decode = async (bytes) => {
      const picture = await this.decodePicture(bytesToBase64(bytes), "image/png"), canvas = this.createCanvas(picture.width, picture.height);
      canvas.getContext("2d").drawImage(picture, 0, 0);
      return canvas;
    };
    Object.assign(tab, { content, originalContent: content });
    const picture = source ? await decode(source) : await this.decodePicture(content, this.contentType(tab));
    if (!source) this.decodedFrom.set(picture, content);
    this.sessions.set(tab.id, { ...tab.draftNotes, source: picture, paintCanvas: paint ? await decode(paint) : null, history: new BoundedPhotoHistory() });
  }

  showSession(tab, session) {
    this.source = session.source;
    this.paintCanvas = session.paintCanvas;
    this.paintCtx = this.paintCanvas?.getContext("2d", { willReadFrequently: true }) || null;
    this.model.history = session.history;
    Object.assign(this, { adjustments: { ...session.adjustments }, rotation: session.rotation, flipX: session.flipX, flipY: session.flipY,
      selection: session.selection, zoomMode: session.zoomMode, zoom: session.zoom, pan: { ...session.pan } });
    this.model.dimensions = { width: this.source.width, height: this.source.height };
    this.model.hasImage = true;
    this.model.isDirty = Boolean(tab.dirty);
    this.model.notify("document");
    this.finishLoad(tab, session.format);
  }

  async _mountEditor(tab) {
    const generation = ++this.decodeGeneration;
    this.drawing = null;
    if (this.before) this.showOriginal(false);
    this.folderPlace = null;
    this.shownTab = tab;
    const session = this.sessions.get(tab.id);
    if (session) return this.showSession(tab, session);

    // Nothing of the tab before stays: not its picture while this one is read, and its undo is its own.
    this.source = null;
    this.paintCanvas = null;
    this.paintCtx = null;
    this.model.history = new BoundedPhotoHistory();
    this.model.setDocument({ hasImage: false });
    this.requestRender();

    this.showEmpty(tab);
    if (!tab.content) {
      if (this.workspace === "paint") this.startBlankPicture();
      return;
    }

    tab.reading = true;
    try {
      const type = this.contentType(tab);
      const picture = await this.decodePicture(tab.content, type);
      tab.reading = false;
      if (generation !== this.decodeGeneration) {
        picture.close?.();
        return;
      }
      this.source = picture;
      this.decodedFrom.set(picture, tab.content);
      this.model.setDocument({ width: picture.width, height: picture.height, hasImage: true });
      this.finishLoad(tab, formatOfType(type)?.name || path.extname(tab.title || "").slice(1).toUpperCase() || this.t("Image"));
    } catch (error) {
      tab.reading = false;
      tab.unreadable = true;
      this.log.error("Photos decode failed", { message: error?.message });
      if (generation === this.decodeGeneration) this.showEmpty(tab);
    }
  }

  /** A new tab has no picture until one is opened or painting starts; then it is a white sheet. */
  startBlankPicture() {
    const tab = this.currentTab;
    if (this.source || !tab || tab.content || tab.path || this.shownTab !== tab) return;
    const blank = this.createCanvas(1280, 720);
    const context = blank.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, blank.width, blank.height);
    this.source = blank;
    this.model.setDocument({ width: blank.width, height: blank.height, hasImage: true });
    this.finishLoad(tab, "PNG");
  }

  /** What the stage says when it shows no picture: an invitation, or why this one can't be shown. */
  showEmpty(tab) {
    const title = this.empty?.querySelector?.("strong"), detail = this.empty?.querySelector?.("span");
    if (title) title.textContent = tab.unreadable ? this.t("“{name}” can't be shown", { name: tab.title }) : this.t("Open an image or start painting");
    if (detail) detail.textContent = tab.unreadable ? this.t("The file is damaged, or it is a kind of picture Photos can't read. It was not changed.") : this.t("Drop a picture here");
    if (this.dimEl) this.dimEl.textContent = this.t("No image");
    for (const [key, text] of [["name", tab.title || this.t("Untitled")], ["dimensions", "—"], ["format", "—"]]) {
      const field = this.root?.querySelector(`[data-info="${key}"]`);
      if (field) field.textContent = text;
    }
    for (const key of Object.keys(this.adjustments)) this.showAdjustment(key);
    this._allowAdjusting(false);
    this.requestRender();
  }

  /** The sliders do nothing while there is no picture. */
  _allowAdjusting(on) { for (const key of Object.keys(this.adjustments)) { const input = this.root?.querySelector(`[data-adjustment="${key}"]`); if (input) input.disabled = !on; } }

  /** The kind of picture a tab holds: its bytes decide, its name only when they say nothing. */
  contentType(tab) {
    if (!tab.content) return null;
    return sniffType(base64ToUint8Array(tab.content.slice(0, 1368))) || typeOfName(tab.path || tab.title);
  }

  async decodePicture(base64, type) {
    const url = `data:${type || "application/octet-stream"};base64,${base64}`;
    if (type !== "image/svg+xml") {
      try { return await createImageBitmap(await (await fetch(url)).blob(), { imageOrientation: "from-image" }); }
      catch (error) { this.log.debug("Reading the picture the other way", { message: error?.message }); }
    }
    // Drawings (SVG) and icons: only an image element reads them.
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = this.createCanvas(image.naturalWidth || 1024, image.naturalHeight || 1024);
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  createCanvas(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  finishLoad(tab, format) {
    this.format = format;
    if (this.placeEl) this.placeEl.textContent = "";   // step() writes it again
    for (const button of this.stepButtons || []) button.disabled = !tab?.path;
    for (const key of Object.keys(this.adjustments)) this.showAdjustment(key);
    this._allowAdjusting(true);
    this.resizeViewport();
    this.requestRender();
    const size = this.documentSize();
    if (this.dimEl) this.dimEl.textContent = `${size.width} × ${size.height}`;
    const nameEl = this.root?.querySelector('[data-info="name"]');
    if (nameEl) { nameEl.textContent = tab?.title || this.t("Untitled"); nameEl.toggleAttribute("data-i18n-skip", Boolean(tab?.title)); }
    const dimInfo = this.root?.querySelector('[data-info="dimensions"]');
    if (dimInfo) dimInfo.textContent = `${size.width} × ${size.height}`;
    const formatInfo = this.root?.querySelector('[data-info="format"]');
    if (formatInfo) formatInfo.textContent = format;
  }

  canPaint() { return Boolean(this.paintCanvas || (this.source && this.source.width * this.source.height <= 16_000_000)); }

  ensurePaintCanvas() {
    if (this.paintCanvas) return true;
    if (!this.canPaint()) {
      this._alert?.(this.t("Painting works on pictures up to 16 megapixels. You can still view, adjust and export this one."));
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
    const selecting = this.workspace === "paint" ? this.tool === "select" : this.model.cropping;
    if (selecting) {
      const start = this.sourcePoint(this.pointFromEvent(event));
      this.drawing = { type: "select", start };
      this.stage.setPointerCapture?.(event.pointerId);
      return;
    }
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
      before: this.paintPixels()
    };
    // A click alone is a dot.
    if (["brush", "pencil", "eraser"].includes(this.tool)) { this.paintStroke(point, point, this.tool); this.requestRender(); }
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
    if (drawing.type === "select") {
      // A click marks nothing. The model tells the buttons.
      const area = this.selection;
      this.model.setSelection(area && area.width >= 2 && area.height >= 2 ? area : null);
      return this.requestRender();
    }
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
    if (tool !== "eraser") this.markDirty();   // what the eraser did is known at the end of the stroke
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

  /** One undo step for what was painted since `before`. False when no pixel changed: then there is no step. */
  commitPaintHistory(before) {
    const after = this.paintPixels();
    const words = ({ data }) => new Uint32Array(data.buffer, data.byteOffset, data.byteLength / 4), [was, is] = [words(before), words(after)];
    if (was.every((word, at) => word === is[at])) return false;
    this.model.flushAdjustmentOrigins();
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
    return true;
  }

  fillAt(point) {
    if (!this.ensurePaintCanvas()) return;
    const before = this.paintPixels();
    this.fillLayer(point);
    this.commitPaintHistory(before);
  }

  fillLayer(point) {
    const pixels = this.paintPixels();
    floodFill(pixels, point.x, point.y, this.hexToRgba(this.primaryColor));
    this.paintCtx.putImageData(pixels, 0, 0);
  }

  /** `point` is on the opened picture, so the colour is read before turns and flips. Beside the picture there is none. */
  pickColor(point) {
    const x = Math.floor(point.x), y = Math.floor(point.y);
    if (x < 0 || y < 0 || x >= this.source.width || y >= this.source.height) return;
    this.applicationContract.execute("photos.brush.set", { primaryColor: this.colorAt(point) });
  }

  /** The colour as it is shown: while the original is shown, that of the original. */
  colorAt(point) {
    const pixel = this.flattenCanvas({ applyTransforms: false, original: this.before }).getContext("2d").getImageData(Math.floor(point.x), Math.floor(point.y), 1, 1).data;
    return `#${[pixel[0], pixel[1], pixel[2]].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  }

  async addText(point) {
    const tab = this.currentTab;
    const value = await this.promptDialog?.(this.t("Enter text:"), {
      title: this.t("Add text"),
      placeholder: this.t("Text")
    });
    if (!value || this.currentTab !== tab || !this.ensurePaintCanvas()) return;
    const before = this.paintPixels();
    this.paintText(point, value);
    this.commitPaintHistory(before);
  }

  /** Text that reads straight on the picture as it is shown, turned and flipped or not. */
  paintText(point, value) {
    const ctx = this.paintCtx;
    // A canvas knows no CSS variables: a font with one in it is ignored, and the text came out tiny.
    const family = globalThis.getComputedStyle?.(this.stage)?.fontFamily || "sans-serif";
    ctx.save();
    ctx.translate(point.x, point.y);
    ctx.scale(this.flipX ? -1 : 1, this.flipY ? -1 : 1);
    ctx.rotate((-this.rotation * Math.PI) / 180);
    ctx.fillStyle = this.primaryColor;
    ctx.font = `${Math.max(12, this.strokeWidth * 3)}px ${family}`;
    ctx.fillText(value, 0, 0);
    ctx.restore();
  }

  markDirty() {
    this.markActiveTabDirty(true);
  }

  /** Counts the edits too: one made while the file is being written is newer than the file. */
  markActiveTabDirty(dirty) {
    const tab = this.currentTab;
    if (dirty && tab) tab.edits = (tab.edits || 0) + 1;
    super.markActiveTabDirty(dirty);
    if (this.model) this.model.isDirty = Boolean(dirty);   // paint is counted here, not in the model
    if (dirty) this.keepDraft(tab);
  }

  /** The toolbar and the Assistant zoom about the middle too, as the keys do. `center` is what dragging the picture does. */
  setZoom(mode, factor, center = null) {
    const before = this.currentTransform(), shown = this.source && this.documentSize();
    if (center && (mode !== "custom" || !shown)) throw contractError("INVALID_COMMAND_INPUT", "center needs mode custom and an open picture");
    if (center && (center.x > shown.width || center.y > shown.height)) throw contractError("INVALID_COMMAND_INPUT", `The point ${center.x},${center.y} is beside the picture (${shown.width}x${shown.height})`);
    const result = this.model.setZoom(mode, center ? factor ?? before.scale : factor);
    if (mode !== "custom" || !this.source || (factor === null && !center)) return result;
    const { width, height } = this.viewport || { width: this.stage.clientWidth, height: this.stage.clientHeight }, by = result.zoom / before.scale;
    if (center) this.pan = { x: width / 2 - center.x * result.zoom, y: height / 2 - center.y * result.zoom };
    else this.pan = { x: width / 2 - (width / 2 - before.x) * by, y: height / 2 - (height / 2 - before.y) * by };
    this.requestRender();
    return result;
  }

  /** Zooms about the middle of the window. */
  zoomBy(factor) {
    const { width, height } = this.viewport || { width: this.stage.clientWidth, height: this.stage.clientHeight };
    this.zoomAt(width / 2, height / 2, factor);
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

  /** The picture as it looks on screen, at its full size: paint and adjustments included. */
  flattenCanvas({ applyTransforms = true, original = false } = {}) {
    if (!this.source) throw contractError("NO_PICTURE", "There is no picture to write");
    const size = applyTransforms ? this.documentSize() : { width: this.source.width, height: this.source.height };
    const output = this.createCanvas(size.width, size.height);
    const context = output.getContext("2d");
    context.save();
    context.translate(size.width / 2, size.height / 2);
    if (applyTransforms) {
      context.rotate((this.rotation * Math.PI) / 180);
      context.scale(this.flipX ? -1 : 1, this.flipY ? -1 : 1);
    }
    context.drawImage(this.source, -this.source.width / 2, -this.source.height / 2);
    if (this.paintCanvas && !original) context.drawImage(this.paintCanvas, -this.source.width / 2, -this.source.height / 2);
    context.restore();
    if (!original && Object.entries(DEFAULT_ADJUSTMENTS).some(([key, neutral]) => this.adjustments[key] !== neutral)) {
      const pixels = context.getImageData(0, 0, output.width, output.height);
      if (adjustPixels(pixels, this.adjustments)) context.putImageData(pixels, 0, 0);
    }
    return output;
  }

  async encodedBase64(type = "image/png") {
    return { base64: bytesToBase64(await encodePicture(this.flattenCanvas(), type, { createCanvas: (width, height) => this.createCanvas(width, height) })) };
  }

  /** The bytes to write for `filePath`. A picture nobody edited goes out as it came in, not encoded again. */
  async pictureFor(tab, filePath) {
    const format = writableFormat(filePath);
    if (!format) throw contractError("FORMAT_NOT_WRITABLE", `Photos writes ${WRITABLE_EXTENSIONS.join(" ")}; give a file name with one of these endings`);
    if (this.currentTab !== tab) throw contractError("STALE_TARGET", "Another picture is in front now");
    const from = this.contentType(tab);
    if (!tab.dirty && from === format.type) return { base64: tab.content, bytes: base64ToUint8Array(tab.content) };
    const { base64 } = await this.encodedBase64(format.type);
    const bytes = base64ToUint8Array(base64);
    if (format.type !== "image/jpeg" || from !== format.type) return { base64, bytes };
    const detailed = withCameraDetails(bytes, base64ToUint8Array(tab.originalContent));
    return { base64: detailed === bytes ? base64 : bytesToBase64(detailed), bytes: detailed };
  }

  fileRpc() { return (method, params) => this.rpc(method, params); }

  /** Writes the picture to `filePath`, which is the tab's file from then on. Throws when it is not stored. */
  async savePhoto(tab, filePath, { createOnly = false } = {}) {
    const edits = tab.edits;
    const { base64, bytes } = await this.pictureFor(tab, filePath);
    const written = await writeWholeFile({ rpc: this.fileRpc(), filePath, bytes, createOnly });
    const editedSince = tab.edits !== edits;
    Object.assign(tab, {
      path: filePath, title: path.basename(filePath), content: base64, originalContent: base64,
      dirty: editedSince, stamp: { sha256: written.sha256 }, mayReplace: true
    });
    if (this.currentTab === tab) this.model.isDirty = editedSince;
    this._renderTabStrip?.();
    return { saved: true, filePath, bytes: written.bytes, sha256: written.sha256, ...(editedSince ? { editedSince } : {}) };
  }

  /** What was on disk when this tab was opened or last saved. */
  async stampOf(tab) {
    return tab.stamp ||= tab.originalContent ? { sha256: await sha256Of(base64ToUint8Array(tab.originalContent)) } : null;
  }

  /** Save for a person. Replacing an original photo is asked once for each opened file. */
  async saveActiveFile() {
    const tab = this.currentTab;
    if (!tab) return { saved: false, cancelled: true };
    await this.editorReady;
    if (!this.source) return this.nothingToWrite();
    if (!tab.path) return this.saveActiveFileAs();
    // Nothing was changed, so there is nothing to write and the file keeps every byte it has.
    if (!tab.dirty) return { saved: true, unchanged: true, filePath: tab.path };
    if (!writableFormat(tab.path)) {
      const answer = await this.showDialog("choice", this.t("Photos can't write this kind of picture. Save the edited picture as a new file; “{name}” stays as it is.", { name: tab.title }), {
        title: this.t("Save as a new file"), humanOnly: true,
        actions: [{ id: "cancel", value: "cancel", label: this.t("Cancel") }, { id: "save-as", value: "save-as", label: this.t("Save As…"), primary: true }]
      });
      return answer === "save-as" ? this.saveActiveFileAs() : { saved: false, cancelled: true };
    }
    if (!tab.mayReplace) {
      const answer = await this.showDialog("choice", this.t("Saving replaces the original photo “{name}” with the edited one. The original can't be brought back.", { name: tab.title }), {
        title: this.t("Replace the original?"), isDestructive: true, humanOnly: true,
        actions: [
          { id: "cancel", value: "cancel", label: this.t("Cancel") },
          { id: "replace", value: "replace", label: this.t("Replace"), tone: "danger" },
          { id: "save-as", value: "save-as", label: this.t("Save a copy…"), primary: true }
        ]
      });
      if (this.currentTab !== tab) return { saved: false, cancelled: true };
      if (answer === "save-as") return this.saveActiveFileAs();
      if (answer !== "replace") return { saved: false, cancelled: true };
    }
    const go = await askIfChangedOnDisk(this, { filePath: tab.path, title: tab.title, stamp: await this.stampOf(tab) });
    if (go === "save-as") return this.saveActiveFileAs();
    if (go !== "write" || this.currentTab !== tab) return { saved: false, cancelled: true };
    return this.saveAndTell(tab, tab.path);
  }

  async saveActiveFileAs() {
    const tab = this.currentTab;
    if (!tab) return { saved: false, cancelled: true };
    await this.editorReady;
    if (!this.source) return this.nothingToWrite();
    const own = writableFormat(tab.path || tab.title);
    const name = path.basename(tab.title || this.t("Image"), path.extname(tab.title || ""));
    const selected = await this.pickPlace(own, `${name}${own ? path.extname(tab.path || tab.title) : ".png"}`, this.t("Save picture as"));
    if (!selected || this.currentTab !== tab) return { saved: false, cancelled: true };
    return this.saveAndTell(tab, selected);
  }

  /** The Save dialog with the kinds Photos can write, the picture's own kind first. It asks before replacing. */
  pickPlace(format, suggestedName, title) {
    const [ending] = (format || writableFormat(".png") || {}).extensions || [".png"];
    const own = (group) => group.patterns.includes(`*${ending}`);
    return this.showFileSelectorDialog("save-file", [...WRITABLE_EXTENSIONS], {
      suggestedName, defaultExtension: ending, title,
      filterGroups: [...SAVE_GROUPS.filter(own), ...SAVE_GROUPS.filter((group) => !own(group))]
    });
  }

  /** A failed save has told the person why; the tab keeps its name, its place and its edits. */
  async saveAndTell(tab, filePath) {
    try { return await this.savePhoto(tab, filePath); }
    catch (error) {
      this.log.error("Saving a picture failed", { code: error?.code, message: error?.message });
      await this._alert(this.writeProblem(path.basename(filePath), error));
      return { saved: false, failed: true };
    }
  }

  writeProblem(name, error) {
    if (error?.code === "FORMAT_NOT_WRITABLE") return this.t("Photos can't write this kind of picture. Use a name that ends in .png, .jpg, .webp or .bmp.");
    if (error?.code === "PICTURE_NOT_MADE") return this.t("The picture could not be made. It may be too large.");
    return this.unsavedGuard.problemText(name, error);
  }

  async nothingToWrite() {
    await this._alert(this.t("There is no picture to save."));
    return { saved: false, failed: true };
  }

  /** photos.save: no questions, so what a person would be asked is refused unless the call says it. */
  async saveForCommand({ filePath, replace = false, document } = {}) {
    const tab = this.currentTab, still = () => { if (replace || document) this.inFront(document); };
    if (!tab) throw contractError("TARGET_NOT_READY", "No picture is open");
    const target = filePath || tab.path;
    if (!target) throw contractError("INVALID_PATH", "This picture has never been saved; give a filePath");
    still();
    if (target !== tab.path) return this.savePhoto(tab, target, { createOnly: !replace });
    if (!tab.dirty) return { saved: true, unchanged: true, filePath: tab.path, sha256: (await this.stampOf(tab))?.sha256 };
    if (!tab.mayReplace && !replace) throw contractError("ORIGINAL_NOT_REPLACED", "This would replace the original photo. Save to another filePath, or pass replace: true when the person wants the original replaced");
    await askIfChangedOnDisk(this, { filePath: tab.path, title: tab.title, stamp: await this.stampOf(tab), interactive: false });
    still();
    return this.savePhoto(tab, tab.path);
  }

  exportName() {
    const title = this.currentTab?.title || this.t("Image");
    return `${path.basename(title, path.extname(title))}-edited`;
  }

  async exportToFile(filePath, { createOnly = false } = {}) {
    const { bytes } = await this.pictureFor(this.currentTab, filePath);
    const written = await writeWholeFile({ rpc: this.fileRpc(), filePath, bytes, createOnly });
    return { exported: true, durable: true, filePath, bytes: written.bytes, sha256: written.sha256 };
  }

  /** photos.export: to filePath, or to a free name in the Pictures folder. */
  async exportCopy({ filePath, replace = false, document } = {}) {
    const tab = this.currentTab;
    if (replace || document) this.inFront(document);
    // Over the open file it is a save, as in the window: the tab must know what its file holds now.
    if (filePath && filePath === tab?.path && replace) {
      const { sha256 } = tab.dirty ? await this.savePhoto(tab, filePath) : await this.saveForCommand();
      return { exported: true, durable: true, filePath, sha256 };
    }
    if (filePath) return this.exportToFile(filePath, { createOnly: !replace });
    const folder = (await this.rpc("FileManagerRpc.getUserDirectories", {}))?.pictures;
    if (!folder?.startsWith("/")) throw contractError("TARGET_NOT_FOUND", "The Pictures folder is not known; give a filePath");
    const ending = writableFormat(this.currentTab?.path || this.currentTab?.title)?.extensions[0] || ".png";
    for (let copy = 1; copy < 100; copy += 1) {
      try { return await this.exportToFile(path.join(folder, `${this.exportName()}${copy > 1 ? ` (${copy})` : ""}${ending}`), { createOnly: true }); }
      catch (error) { if (error?.code !== "FILE_EXISTS") throw error; }
    }
    throw contractError("FILE_EXISTS", "Every name for this export is taken; give a filePath");
  }

  /** Export for a person: ask where and in which format, write, say where it went. */
  async exportAs() {
    const tab = this.currentTab;
    await this.editorReady;
    if (!tab || !this.source) return this.nothingToWrite();
    const own = writableFormat(tab.path || tab.title);
    const filePath = await this.pickPlace(own, `${this.exportName()}${own?.extensions[0] || ".png"}`, this.t("Export copy"));
    if (!filePath || this.currentTab !== tab) return null;
    // Over the open file it is a save: the tab must know what its file holds now.
    if (filePath === tab.path) return this.saveAndTell(tab, filePath);
    try {
      const result = await this.exportToFile(filePath);
      this.appClient?.notifier?.toast?.(this.t("Exported to {path}", { path: filePath }), { type: "success" });
      return result;
    } catch (error) {
      this.log.error("Export failed", { code: error?.code, message: error?.message });
      await this._alert(this.writeProblem(path.basename(filePath), error));
      return null;
    }
  }

  /** Every dropped picture gets its tab; what is no picture is named, not passed over in silence. */
  async openDropped(files) {
    const isPicture = (file) => file.type?.startsWith("image/") || READABLE_EXTENSIONS.includes(path.extname(file.name).toLowerCase());
    const others = files.filter((file) => !isPicture(file)).map((file) => file.name);
    for (const file of files.filter(isPicture)) {
      try { await this.loadBrowserFile(file); }
      catch (error) { this.log.warn("A dropped picture could not be read", { message: error?.message }); others.push(file.name); }
    }
    if (others.length) this.appClient?.notifier?.toast?.(this.t("Photos can't open: {names}", { names: others.slice(0, 3).join(", ") + (others.length > 3 ? " …" : "") }), { type: "warning" });
  }

  async loadBrowserFile(file) {
    const base64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
    const tab = {
      id: `doc-${crypto.randomUUID()}`,
      path: null,
      title: file.name,
      content: base64,
      originalContent: base64,
      dirty: false
    };
    this.documentTabs.push(tab);
    this.selectTab(tab.id);   // the tab in front keeps its edits
    await this.editorReady;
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
    this.folder.destroy();
    this.slideshow.destroy();
    this.model?.destroy();
    super.destroy();
  }
}

export default OsPhotosApp;
