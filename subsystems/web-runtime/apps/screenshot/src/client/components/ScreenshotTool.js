import { DesktopComponentBase, OsWindowManager, command, state, contractError, controlOwnsKey, fieldOwnsKey, cameraLabel, isCameraInput, escapeHtml, requireDocument } from "@appmage/app-sdk";
import { CAMERA_CORNERS } from "./RecordingCamera.js";
import { ScreenshotModel, CAPTURE_MODES, MEDIA_TYPES } from "../ScreenshotModel.js";
import { empty, modeSchema, selectWindowSchema, mediaSchema, cursorSchema, regionSchema, captureSchema, closeSchema, delaySchema, optionsSchema, cameraSchema, capturePathSchema, textReadSchema, editOpenSchema, markupSchema, editSaveSchema, editCloseSchema } from "../ScreenshotSchemas.js";
import { dimOutside, markupProblem } from "../Annotations.js";
import { CaptureEditor } from "../CaptureEditor.js";
import { cleanSound, drawSound, microphoneIsSilent, microphoneIsUnknown, soundStyles } from "../SoundLevel.js";

const POINTER_KEYS = ["showCursor", "recordCursor"];   // kept on the model
const CORNER_WORDS = { "bottom-right": "Bottom right", "bottom-left": "Bottom left", "top-right": "Top right", "top-left": "Top left" };
const OPTION_KEYS = [...POINTER_KEYS, "mic", "desktopAudio", "countdown", "frame"];
const CAMERA_KEYS = ["camera", "cameraName", "cameraCorner"];   // the person's choice, by their own press
const SOUND_EVERY_MS = 150;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export class ScreenshotTool extends DesktopComponentBase {
  readScreenshotState = state({
    id: "screenshot.state", private: { none: "the tool's choices, windows by title and the last file, never a picture" }, returns: "others",
    description: "Read what the screenshot tool shows: whether it is open and its target, mode, photo or video, area, windows, the timer and recording options, the camera chosen, a red message (message), and the last file (lastFile).",
    inputSchema: empty,
    subscribe: (listener) => this.model.subscribe(listener)
  }, () => ({ ...this.model.getState(), options: { ...this.options }, message: this.shownError || null, lastFile: this.lastCapture?.path || null }));

  setCaptureMode = command({
    id: "screenshot.mode.set", risk: "local-write", everyday: true,
    description: "Select capture mode: selection (area), screen (full display), or window (authoritative window geometry).",
    inputSchema: modeSchema,
    verify: (_payload, result) => ({
      passed: this.model.mode === result?.mode,
      mode: this.model.mode
    })
  }, async (payload) => this.model.setMode(payload.mode, payload.target));

  selectCaptureWindow = command({
    id: "screenshot.window.select", risk: "local-write", everyday: true,
    description: "Select an authoritative window by ID on the active workspace for window capture.",
    inputSchema: selectWindowSchema,
    verify: (_payload, result) => ({
      passed: this.model.selectedWindow?.id === result?.selectedWindow?.id,
      windowId: this.model.selectedWindow?.id || null
    })
  }, async (payload) => this.model.selectWindow(payload.windowId, payload.target));

  setCaptureMedia = command({
    id: "screenshot.media.set", risk: "local-write",
    description: "Select output media type: screenshot (still photo) or screencast (video recording).",
    inputSchema: mediaSchema,
    verify: (_payload, result) => ({
      passed: this.model.mediaType === result?.mediaType,
      mediaType: this.model.mediaType
    })
  }, async (payload) => this.model.setMedia(payload.mediaType, payload.target));

  setCaptureCursor = command({
    id: "screenshot.cursor.set", risk: "local-write",
    description: "Show or hide the mouse pointer in the media chosen in the tool: in screenshots, or in recordings when Video is chosen. Two remembered choices; the other one stays as it is.",
    inputSchema: cursorSchema,
    verify: (_payload, result) => ({
      passed: this.model.pointerIn(result?.mediaType) === result?.showCursor,
      showCursor: this.model.pointerIn(result?.mediaType)
    })
  }, async (payload) => this.model.setCursor(payload.showCursor, payload.target));

  setCaptureRegion = command({
    id: "screenshot.region.set", risk: "local-write",
    description: "Set the area (x, y, width, height) that Area mode captures, in the overlay's own coordinates; the area must fit on its screen. It is used in mode selection only.",
    inputSchema: regionSchema,
    verify: (_payload, result) => ({
      passed:
        this.model.selection.x === result?.x &&
        this.model.selection.y === result?.y &&
        this.model.selection.width === result?.width &&
        this.model.selection.height === result?.height,
      region: this.model.selection
    })
  }, async (payload) => this.model.setRegion(payload));

  capture = command({
    id: "screenshot.capture", risk: "local-write",
    description: "Take the screenshot (PNG in Pictures/Screenshots), or start the recording when Video is chosen. Without type, a windowId takes that window, a region that area, and neither of them the mode chosen in the tool. For this one recording: camera (the person's camera in a round picture inside it, or without it), cameraName (as Camera names it, also a phone's; empty: the first one) and cameraCorner; nothing of that is remembered.",
    inputSchema: captureSchema, timeoutMs: 30_000,   // the timer alone may take 10 s
    verify: (_payload, result) => ({
      // a screenshot is proven by saved bytes; a recording that just started has a target file but no bytes yet
      passed: Boolean(result?.success && result?.filepath && (result?.recording ? Boolean(result?.recordingId) : result?.bytes > 0 && Number(result?.pixel?.width) > 0 && Number(result?.pixel?.height) > 0)),
      recording: Boolean(result?.recording),
      recordingId: result?.recordingId || null,
      pixel: result?.pixel || null,
      scale: result?.scale ?? null,
      scaleSource: result?.scaleSource || null,
      filepath: result?.filepath || null,
      bytes: result?.bytes || 0,
      clipboardCopied: Boolean(result?.clipboardCopied)
    })
  }, async (payload) => this.model.capture(payload));

  closeCapture = command({
    id: "screenshot.close", risk: "local-write", sameAction: { "CaptureRpc.setSettings": "Closing only sends the last area and options that were already set and still wait to be remembered." },
    description: "Close and dismiss the screenshot capture overlay. Refused while the editor holds unsaved markup (screenshot.edit.save or screenshot.edit.close first).",
    inputSchema: closeSchema,
    verify: () => ({
      passed: !this.model.active || this.model.getTarget() === null,
      closed: true
    })
  }, async (payload) => {
    if (this.editor?.dirty) throw contractError("UNSAVED_CHANGES", "The screenshot editor holds unsaved markup; save or close it first");
    return this.model.close(payload.target);
  });

  setDelay = command({
    id: "screenshot.delay.set", risk: "local-write", everyday: true, sameAction: { "SystemRpc.measureSound": "Only shows how loud the sound is while the options are open; it changes nothing and records nothing." },
    description: "Set the timer: wait 0, 3, 5 or 10 seconds (any 0-10) before a screenshot, so a menu can be opened first. Remembered for next time.",
    inputSchema: delaySchema,
    verify: (input, result) => ({ passed: result?.saved === true && this.options.delay === input.seconds, delay: this.options.delay, remembered: result?.saved === true })
  }, async ({ seconds }) => this.updateOptions({ delay: seconds }));

  setOptions = command({
    id: "screenshot.options.set", risk: "local-write", everyday: true, sameAction: { "SystemRpc.measureSound": "Only shows how loud the sound is while the options are open; it changes nothing and records nothing." },
    description: "Capture options, remembered: showCursor (pointer in screenshots), recordCursor (pointer in recordings, on unless switched off), mic and desktopAudio (sound in a recording), countdown (3-2-1 before recording), frame (outline around the recorded area), camera false (leaves the person's camera out of recordings; only the person switches it on for theirs, and screenshot.capture has it for one recording).",
    inputSchema: optionsSchema,
    verify: (input, result) => {
      const passed = result?.saved === true && Object.entries(input).every(([k, v]) => (typeof v === "string" ? this.options[k] : this.optionValue(k)) === v);
      return { passed, remembered: result?.saved === true, options: { ...this.options, ...this.pointerOptions() } };
    }
  }, async (input) => this.updateOptions(input));

  chooseCamera = command({
    id: "screenshot.camera.choose", risk: "local-write", humanOnly: true,
    description: "The person's own choice, remembered: their camera in a round picture inside recordings, which camera, and its corner.",
    inputSchema: cameraSchema,
    verify: (input) => ({ passed: Object.entries(input).every(([key, value]) => this.options[key] === value) })
  }, async (input) => this.saveCamera(input));

  copyCapture = command({
    id: "screenshot.copy", risk: "local-write", everyday: true, paths: { path: "read" },
    description: "Copy a screenshot to the clipboard as a picture: the PNG at path; without path the one in the open editor with its markup (unsaved markup is saved as a copy first, the answer names the file), else the last one taken.",
    inputSchema: capturePathSchema,
    verify: (_input, result) => ({ passed: Boolean(result?.copied), path: result?.path || null })
  }, async ({ path } = {}) => {
    if (!path && this.editor?.state.image) return this.editor.copy();
    const file = this.capturePath(path);
    const copied = await this.rpc("ClipboardRpc.write", { imagePath: file });
    if (copied?.success === false || copied?.ok === false) throw contractError(copied?.code || "CLIPBOARD_FAILED", copied?.error || "The screenshot was not copied");
    return { copied: true, path: file };
  });

  readCaptureText = command({
    id: "screenshot.text.read", risk: "local-write", everyday: true, paths: { path: "read" },
    description: "Read the text in a screenshot (the last one taken, or the image at path) with on-device OCR; with copy true, put the text on the clipboard. Returns the text.",
    inputSchema: textReadSchema,
    verify: (input, result) => ({ passed: typeof result?.text === "string" && (!input.copy || result.copied === true || result.empty === true), lines: result?.lines ?? 0, empty: Boolean(result?.empty) })
  }, async ({ path, copy = false } = {}) => {
    const file = this.capturePath(path);
    const read = await this.rpc("OcrRpc.recognize", { path: file });
    if (read?.success !== true) throw contractError(read?.code || "OCR_FAILED", read?.error || "The text could not be read");
    let copied = false;
    if (copy && !read.empty) {
      const wrote = await this.rpc("ClipboardRpc.write", { text: read.text });
      if (wrote?.success === false || wrote?.ok === false) throw contractError("CLIPBOARD_FAILED", wrote?.error || "The text was not copied");
      copied = true;
    }
    return { path: file, text: read.text, lines: read.lineCount, empty: read.empty, copied };
  });

  deleteCaptureFile = command({
    id: "screenshot.delete", risk: "destructive", paths: { path: "write" },
    description: "Delete a screenshot or recording the capture tools saved: the last one, or the file at path.",
    inputSchema: capturePathSchema,
    verify: (_input, result) => ({ passed: result?.deleted === true, path: result?.path || null })
  }, async ({ path } = {}) => {
    const file = this.capturePath(path);
    const result = await this.rpc("CaptureRpc.deleteCapture", { path: file });
    if (result?.success !== true) throw contractError(result?.code || "DELETE_FAILED", result?.error || "The file was not deleted");
    if (this.lastCapture?.path === file) this.lastCapture = null;
    return { deleted: true, path: file };
  });

  readEditorState = state({
    id: "screenshot.edit.state", private: { none: "the tool, the size and the marks the person or the Assistant made, never the picture" }, returns: "others",
    description: "The screenshot editor: whether it is open, which file, the tool and colour, the image size in pixels, the annotations so far and whether there are unsaved edits.",
    inputSchema: empty
  }, () => this.editor?.state || { open: false });

  openEditor = command({
    id: "screenshot.edit.open", risk: "local-write", paths: { path: "read" },
    description: "Open the screenshot editor (markup) on the last screenshot or the PNG at path. Unsaved markup of an earlier session comes back. Refused while another screenshot has unsaved markup. Then add markup with screenshot.markup.add and save with screenshot.edit.save.",
    inputSchema: editOpenSchema,
    verify: (_input, result) => ({ passed: Boolean(this.editor?.state.open && this.editor.state.image), path: this.editor?.state.path || null, image: this.editor?.state.image || null })
  }, async ({ path } = {}) => this.openEditorOn(this.capturePath(path)));

  addMarkup = command({
    id: "screenshot.markup.add", destinations: { text: "none" }, risk: "local-write",
    description: "Add one annotation in the open editor, in image pixels (see screenshot.edit.state for the size): arrow {x,y,x2,y2}, box/highlight/blur/pixelate/crop {x,y,width,height}, text {x,y,text}, step {x,y} (numbered 1,2,3 in order), pen {points:[[x,y],...]}, with an optional color like \"#ff3b30\".",
    inputSchema: markupSchema,
    verify: (input, result) => ({ passed: Boolean(result?.added && this.editor?.state.annotations?.kinds.at(-1) === input.kind), count: this.editor?.state.annotations?.count ?? 0 })
  }, async (input) => {
    const editor = this.requireEditor();
    if (!editor.state.image) throw contractError("TARGET_NOT_READY", "The screenshot is still opening");
    const problem = markupProblem(input, editor.state.image);
    if (problem) throw contractError("INVALID_COMMAND_INPUT", problem);
    const item = editor.add(input);
    return { added: item, count: editor.state.annotations.count };
  });

  undoMarkup = command({
    id: "screenshot.edit.undo", risk: "local-write",
    description: "Undo the last annotation in the open screenshot editor.",
    inputSchema: empty,
    verify: (_input, result) => ({ passed: result?.count === this.editor?.state.annotations?.count, count: this.editor?.state.annotations?.count ?? 0 })
  }, async () => {
    const editor = this.requireEditor();
    const undone = editor.undo();
    if (!undone) throw contractError("CONTROL_NOT_ACTIONABLE", "There is no markup to undo");
    return { undone, count: editor.state.annotations.count };
  });

  redoMarkup = command({
    id: "screenshot.edit.redo", risk: "local-write", intents: ["bring back the markup I undid on the screenshot"],
    description: "Bring back the annotation that was undone last in the open screenshot editor.",
    inputSchema: empty,
    verify: (_input, result) => ({ passed: result?.count === this.editor?.state.annotations?.count, count: this.editor?.state.annotations?.count ?? 0 })
  }, async () => {
    const editor = this.requireEditor();
    const redone = editor.redo();
    if (!redone) throw contractError("CONTROL_NOT_ACTIONABLE", "Nothing was undone");
    return { redone, count: editor.state.annotations.count };
  });

  saveEdit = command({
    id: "screenshot.edit.save", risk: "local-write",
    description: "Save the edited screenshot: over the original, or with asCopy true as a new file next to it. Returns the saved file.",
    inputSchema: editSaveSchema, timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: Boolean(result?.success && result?.filepath && result?.bytes > 0), filepath: result?.filepath || null, bytes: result?.bytes || 0 })
  }, async ({ asCopy = false } = {}) => {
    const saved = await this.requireEditor().save({ asCopy });
    this.lastCapture = { kind: "screenshot", path: saved.filepath };
    return saved;
  });

  closeEditor = command({
    id: "screenshot.edit.close", risk: "local-write", loses: { discardChanges: true }, sameAction: { "CaptureRpc.setSettings": "Closing only sends the last area and options that were already set and still wait to be remembered." },
    description: "Close the screenshot editor. Unsaved markup is refused unless discardChanges is true and document is the one screenshot.edit.state gave; pass that only when the person wants the markup gone.",
    inputSchema: editCloseSchema,
    verify: () => ({ passed: !this.editor?.state.open })
  }, async ({ discardChanges = false, document } = {}) => {
    if (this.editor?.dirty) {
      if (!discardChanges) throw contractError("UNSAVED_CHANGES", "The markup is not saved; use screenshot.edit.save, or discardChanges: true when the person does not want it");
      requireDocument(this.editor, document);
      this.editor.discard();
    }
    this.closeEditorAndOverlay();
    return { closed: true };
  });

  constructor(appClientOrConfig = {}, maybeConfig = {}) {
    const isAppClient = appClientOrConfig && (
      appClientOrConfig.events ||
      appClientOrConfig.rpcClient ||
      appClientOrConfig.tx ||
      appClientOrConfig.rpc ||
      typeof appClientOrConfig.getService === "function"
    );
    const appClient = isAppClient ? appClientOrConfig : (appClientOrConfig?.appClient || maybeConfig?.appClient || null);
    const config = isAppClient ? (maybeConfig || {}) : (appClientOrConfig || {});
    super({ ...config, appClient });

    this.readTransientTarget = typeof config.readTransientTarget === "function" ? config.readTransientTarget : (typeof maybeConfig?.readTransientTarget === "function" ? maybeConfig.readTransientTarget : null);
    this.readViewportGeometry = typeof config.readViewportGeometry === "function" ? config.readViewportGeometry : (typeof maybeConfig?.readViewportGeometry === "function" ? maybeConfig.readViewportGeometry : null);
    this.readViewportScale = typeof config.readViewportScale === "function" ? config.readViewportScale : (typeof maybeConfig?.readViewportScale === "function" ? maybeConfig.readViewportScale : null);
    this.readOverlayOutput = typeof config.readOverlayOutput === "function" ? config.readOverlayOutput : (typeof maybeConfig?.readOverlayOutput === "function" ? maybeConfig.readOverlayOutput : null);
    this.geometry = null;
    this.model = new ScreenshotModel({
      mode: "screen",
      mediaType: "screenshot",
      showCursor: false,
      selection: { x: 100, y: 100, width: 480, height: 360 },
      active: true,
      readTransientTarget: this.readTransientTarget,
      standaloneTarget: !this.readTransientTarget ? { requestId: "standalone", generation: 1 } : null
    });

    this.authoritativeWindows = [];
    this.selectedWindow = null;
    this.options = { delay: 0, mic: false, desktopAudio: false, countdown: true, frame: true, camera: false, cameraName: "", cameraCorner: CAMERA_CORNERS[0] };
    this.lastCapture = null;
    this.editor = null;

    this.model.delegate = {
      onModeChange: () => { this.updateUI(); this.persist({ mode: this.mode }); },
      onMediaChange: () => { this.updateUI(); this.followSound(); this.persist({ media: this.mediaType }); },
      onCursorChange: () => { this.syncOptionControls(); this.persist(this.mediaType === "screencast" ? { recordCursor: this.recordCursor } : { showCursor: this.showCursor }); },
      onRegionChange: () => { this.updateBoxPosition(); this.persist({ region: this.areaToRemember() }); },
      screenSize: () => (typeof window !== "undefined" && window.innerWidth > 0 && window.innerHeight > 0 ? { width: Math.floor(window.innerWidth), height: Math.floor(window.innerHeight) } : null),
      getWindowRegion: () => this.getWindowRegion(),
      ensureWindowTarget: () => this.ensureWindowTarget(),
      selectWindow: (windowId) => this.selectWindowById(windowId),
      onWindowSelect: (win) => {
        this.selectedWindow = win;
        this.positionWindowHighlight();
      },
      onCapture: async (options) => this.triggerCapture(options),
      onClose: () => {
        this.deactivate();
        window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
      }
    };

    this.dragStart = null;
    this.dragType = null; // "move" or handle direction "tl", "tr", "bl", "br", "t", "b", "l", "r"
    this.isDrawing = false;
  }

  get mode() { return this.model.mode; }
  set mode(val) { this.model.mode = val; }
  get mediaType() { return this.model.mediaType; }
  set mediaType(val) { this.model.mediaType = val; }
  get showCursor() { return this.model.showCursor; }
  set showCursor(val) { this.model.showCursor = val; }
  get recordCursor() { return this.model.recordCursor; }
  pointerOptions() { return { showCursor: this.showCursor, recordCursor: this.recordCursor }; }
  optionValue(key) { return Boolean(POINTER_KEYS.includes(key) ? this.model[key] : this.options[key]); }
  get selection() { return this.model.selection; }
  set selection(val) { this.model.selection = val; }
  get active() { return this.model.active; }
  set active(val) { this.model.active = val; }

  activate(request = null) {
    // the editor is the same overlay, opened from the thumbnail's Markup (props.edit = the PNG)
    const editPath = request?.props?.edit;
    if (typeof editPath === "string" && editPath) {
      this.active = true;
      if (this.model) { this.model.active = true; this.model.notify("active"); }
      OsWindowManager.configureWindow("system_overlay", { visible: true, keyboardMode: "exclusive", anchors: "top,bottom,left,right", margins: { top: 0, bottom: 0, left: 0, right: 0 } });
      void this.openEditorOn(editPath, { ask: true }).catch(error => { this.editRefused = error; this.log.warn("The editor did not open", { code: error?.code, error: error?.message }); this.showError(this.t("Could not open the screenshot")); });
      return;
    }
    if (this.editor?.dirty) {
      // Markup in work comes first: a shortcut pressed while editing brings the editor back, never drops it.
      this.active = true;
      if (this.model) { this.model.active = true; this.model.notify("active"); }
      this.editor.status(this.t("Save or close this screenshot before taking another one."), "error");
      OsWindowManager.configureWindow("system_overlay", { visible: true, keyboardMode: "exclusive", anchors: "top,bottom,left,right", margins: { top: 0, bottom: 0, left: 0, right: 0 } });
      return;
    }
    if (this.editor?.state.open) this.editor.close();
    // Every opening starts from the window in use now, not from the one chosen last time.
    this.selectedWindow = null;
    this.hoverWindow = null;
    if (this.model) this.model.selectedWindow = null;
    const quick = request?.props?.quick;
    if (["capture_screen", "capture_window", "screen_record"].includes(quick)) {
      void this.runQuick(quick).catch(error => this.log.warn("Quick capture failed", { quick, code: error?.code, error: error?.message }));
      return;
    }
    // The capture before this one hid the tool, and only a photo's flash shows it again.
    if (this.root) this.root.style.visibility = "visible";
    this.active = true;
    if (this.model) {
      this.model.active = true;
      if (!this.readTransientTarget) {
        this.model.standaloneTarget = { requestId: "standalone", generation: 1 };
      }
      this.model.notify("active");
    }
    this.selection.active = this.mode === "selection";

    // Set a reasonable centered selection box default if window has size
    const w = typeof window !== "undefined" && window.innerWidth > 0 ? Math.min(480, Math.round(window.innerWidth * 0.5)) : 480;
    const h = typeof window !== "undefined" && window.innerHeight > 0 ? Math.min(360, Math.round(window.innerHeight * 0.5)) : 360;
    const x = typeof window !== "undefined" && window.innerWidth > 0 ? Math.round((window.innerWidth - w) / 2) : 150;
    const y = typeof window !== "undefined" && window.innerHeight > 0 ? Math.round((window.innerHeight - h) / 2) : 150;

    this.selection.x = x;
    this.selection.y = y;
    this.selection.width = w;
    this.selection.height = h;

    this.renderContent();
    this.resolveGeometry().then(() => { if (this.mode === "window") this.positionWindowHighlight(); else if (this.mode === "selection") this.updateBoxPosition(); }).catch(() => {});
    this.refreshAuthoritativeWindows().catch(() => {});
    void this.loadSettings();

    // Set fullscreen visibility for system overlay
    OsWindowManager.configureWindow("system_overlay", {
      visible: true,
      keyboardMode: "exclusive",
      anchors: "top,bottom,left,right",
      margins: { top: 0, bottom: 0, left: 0, right: 0 }
    });
  }

  deactivate() {
    this.savePersisted();
    this.active = false;
    this.isDrawing = false;
    this.dragStart = null;
    this.dragType = null;
    if (this.model) {
      this.model.active = false;
      if (!this.readTransientTarget) {
        this.model.standaloneTarget = null;
      }
      this.model.notify("active");
    }
  }

  async render() {
    this.applyStyles();

    const root = this.el("section", "os-screenshot-overlay");
    this.root = root;

    // Render initially
    this.renderContent();
    return root;
  }

  playShutterSound() {
    try {
      // A system sound event (feedback sounds, Settings › Sound; the style's sound).
      this.rpc("AudioEngineRpc.playEvent", { event: "screen-capture" }).catch(() => {});
    } catch (e) {
      this.log.warn("Failed to play shutter sound:", e);
    }
  }

  renderContent() {
    if (!this.root) return;

    this.releaseCommandBindings(this.root);
    this.shownError = "";

    this.root.innerHTML = `
      <div class="screenshot-dimmer"></div>

      <div class="selection-box" style="display: none;">
        <div class="selection-border border-top"></div>
        <div class="selection-border border-bottom"></div>
        <div class="selection-border border-left"></div>
        <div class="selection-border border-right"></div>

        <!-- Selection Handles -->
        <div class="handle handle-tl" data-handle="tl"></div>
        <div class="handle handle-tr" data-handle="tr"></div>
        <div class="handle handle-bl" data-handle="bl"></div>
        <div class="handle handle-br" data-handle="br"></div>
        <div class="handle handle-t" data-handle="t"></div>
        <div class="handle handle-b" data-handle="b"></div>
        <div class="handle handle-l" data-handle="l"></div>
        <div class="handle handle-r" data-handle="r"></div>

        <div class="selection-label">0 × 0</div>
      </div>

      <!-- Window Highlight Overlay -->
      <div class="window-highlight" style="display: none;"></div>

      <div class="flash-overlay"></div>

      <div class="screenshot-error" role="alert" style="display: none;"></div>

      <div class="ce-host" hidden></div>

      <!-- Premium Glassmorphic 2-Row Control Panel -->
      <div class="os-screenshot-menu-wrapper">
        <div class="os-screenshot-menu two-rows glass">

          <!-- First Row: Modes & Media Selection -->
          <div class="menu-row row-top">

            <!-- Mode Segmented Control -->
            <div class="menu-group mode-selectors">
              <button class="menu-btn mode-btn ${this.mode === "selection" ? "active" : ""}" data-mode="selection" data-i18n-title="Select Crop Area" title="${this.t("Select Crop Area")}">
                <i class="bi bi-crop"></i>
                <span data-i18n="Area">${this.t("Area")}</span>
              </button>
              <button class="menu-btn mode-btn ${this.mode === "screen" ? "active" : ""}" data-mode="screen" data-i18n-title="Capture Entire Screen" title="${this.t("Capture Entire Screen")}">
                <i class="bi bi-display"></i>
                <span data-i18n="Screen">${this.t("Screen")}</span>
              </button>
              <button class="menu-btn mode-btn ${this.mode === "window" ? "active" : ""}" data-mode="window" data-i18n-title="Capture Window Area" title="${this.t("Capture Window Area")}">
                <i class="bi bi-window"></i>
                <span data-i18n="Window">${this.t("Window")}</span>
              </button>
            </div>

            <div class="menu-divider"></div>

            <!-- Media Type Selection -->
            <div class="menu-group media-selectors">
              <button class="menu-btn media-btn ${this.mediaType === "screenshot" ? "active" : ""}" data-media="screenshot" data-i18n-title="Take Screenshot" title="${this.t("Take Screenshot")}">
                <i class="bi bi-camera-fill"></i>
                <span data-i18n="Photo">${this.t("Photo")}</span>
              </button>
              <button class="menu-btn media-btn ${this.mediaType === "screencast" ? "active" : ""}" data-media="screencast" data-i18n-title="Record Video Screencast" title="${this.t("Record Video Screencast")}">
                <i class="bi bi-record-circle-fill"></i>
                <span data-i18n="Video">${this.t("Video")}</span>
              </button>
            </div>

          </div>

          <div class="menu-row-divider"></div>

          <!-- Second Row: Options, Capture Shutter, Close -->
          <div class="menu-row row-bottom">

            <!-- Timer and options: remembered between captures -->
            <div class="menu-group options-group">
              <button type="button" class="menu-btn timer-btn" id="btn-timer" title="${this.t("Timer: wait before taking the screenshot")}" aria-label="${this.t("Timer")}">
                <i class="bi bi-stopwatch"></i>
                <span class="timer-label">${this.options.delay ? escapeHtml(`${this.options.delay}s`) : this.t("No timer")}</span>
              </button>
              <div class="options-anchor">
                <button type="button" class="menu-btn options-btn" id="btn-options" aria-haspopup="true" aria-expanded="false" title="${this.t("Options")}">
                  <i class="bi bi-sliders"></i>
                  <span data-i18n="Options">${this.t("Options")}</span>
                </button>
                <div class="options-popover glass" role="menu" hidden>
                  <label class="opt-row switch-toggle"><input type="checkbox" id="chk-show-cursor" data-option="showCursor" ${this.showCursor ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-cursor-fill"></i><span>${this.t("Show pointer in screenshots")}</span></span></label>
                  <div class="opt-heading">${this.t("Recording")}</div>
                  <label class="opt-row switch-toggle"><input type="checkbox" data-option="recordCursor" ${this.recordCursor ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-cursor-fill"></i><span>${this.t("Show pointer")}</span></span></label>
                  <label class="opt-row switch-toggle"><input type="checkbox" data-option="mic" ${this.options.mic ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-mic-fill"></i><span>${this.t("Microphone")}</span></span><span class="sound-bar" data-sound="mic" aria-hidden="true" hidden><span class="sound-fill"></span></span></label>
                  <p class="opt-silent" role="status" hidden>${this.t("No sound from the microphone")}</p>
                  <label class="opt-row switch-toggle"><input type="checkbox" data-option="desktopAudio" ${this.options.desktopAudio ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-volume-up-fill"></i><span>${this.t("Desktop sound")}</span></span><span class="sound-bar" data-sound="desktop" aria-hidden="true" hidden><span class="sound-fill"></span></span></label>
                  <label class="opt-row switch-toggle"><input type="checkbox" data-option="countdown" ${this.options.countdown ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-hourglass-split"></i><span>${this.t("3-2-1 countdown")}</span></span></label>
                  <label class="opt-row switch-toggle"><input type="checkbox" data-option="frame" ${this.options.frame ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-bounding-box"></i><span>${this.t("Show the recorded area")}</span></span></label>
                  <label class="opt-row switch-toggle"><input type="checkbox" data-option="camera" ${this.options.camera ? "checked" : ""}><span class="switch-slider"></span><span class="switch-label"><i class="bi bi-person-video2"></i><span>${this.t("My camera")}</span></span></label>
                  <div class="opt-camera" ${this.options.camera ? "" : "hidden"}>
                    <select data-choice="cameraName" aria-label="${this.t("Camera")}" title="${this.t("Camera")}"><option value="">${this.t("First camera")}</option></select>
                    <select data-choice="cameraCorner" aria-label="${this.t("Corner")}" title="${this.t("Corner")}">${CAMERA_CORNERS.map(corner => `<option value="${escapeHtml(corner)}" ${corner === this.options.cameraCorner ? "selected" : ""}>${this.t(CORNER_WORDS[corner])}</option>`).join("")}</select>
                  </div>
                </div>
              </div>
            </div>

            <!-- Large Shutter/Recording Button -->
            <button class="capture-trigger ${this.mediaType === "screencast" ? "screencast-mode" : "screenshot-mode"}" id="btn-capture" data-i18n-title="Capture Now" title="${this.t("Capture Now")}">
              <div class="trigger-inner"></div>
            </button>

            <!-- Close Action Button -->
            <button class="menu-btn close-btn" id="btn-close-overlay" data-i18n-title="Close Screenshot Tool" title="${this.t("Close Screenshot Tool")}">
              <i class="bi bi-x-lg"></i>
              <span data-i18n="Close">${this.t("Close")}</span>
            </button>

          </div>

        </div>
      </div>
    `;

    this.dimmer = this.root.querySelector(".screenshot-dimmer");
    this.box = this.root.querySelector(".selection-box");
    this.winHighlight = this.root.querySelector(".window-highlight");
    this.flash = this.root.querySelector(".flash-overlay");
    this.menuWrapper = this.root.querySelector(".os-screenshot-menu-wrapper");

    this.setupEventListeners();
    this.updateUI();
  }

  setupEventListeners() {
    const getTarget = () => this.model.getTarget() || { requestId: "standalone", generation: 1 };

    // Mode switches via bindCommand
    this.root.querySelectorAll(".mode-btn").forEach(btn => {
      const mode = btn.dataset.mode;
      this.bindCommand(btn, {
        commandId: "screenshot.mode.set",
        input: () => ({ target: getTarget(), mode }),
        event: "pointerdown"
      });
    });

    // Media type switches via bindCommand
    this.root.querySelectorAll(".media-btn").forEach(btn => {
      const mediaType = btn.dataset.media;
      this.bindCommand(btn, {
        commandId: "screenshot.media.set",
        input: () => ({ target: getTarget(), mediaType }),
        event: "pointerdown"
      });
    });

    // Timer: cycles no timer, 3, 5, 10 seconds
    const timerBtn = this.root.querySelector("#btn-timer");
    if (timerBtn) {
      this.bindCommand(timerBtn, {
        commandId: "screenshot.delay.set",
        input: () => {
          const steps = [0, 3, 5, 10];
          return { seconds: steps[(steps.indexOf(this.options.delay) + 1) % steps.length] ?? 0 };
        },
        event: "click"
      });
    }
    const optionsBtn = this.root.querySelector("#btn-options");
    const popover = this.root.querySelector(".options-popover");
    if (optionsBtn && popover) {
      optionsBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        popover.hidden = !popover.hidden;
        optionsBtn.setAttribute("aria-expanded", String(!popover.hidden));
        this.followSound();
        if (!popover.hidden) void this.listCameras();
      });
      popover.querySelectorAll("select[data-choice]").forEach(select => {
        this.bindCommand(select, { commandId: "screenshot.camera.choose", input: () => ({ [select.dataset.choice]: select.value }), event: "change" });
      });
      popover.addEventListener("pointerdown", (event) => event.stopPropagation());
      popover.querySelectorAll("input[data-option]").forEach(input => {
        this.bindCommand(input, {
          commandId: input.dataset.option === "camera" ? "screenshot.camera.choose" : "screenshot.options.set",
          input: () => ({ [input.dataset.option]: input.checked }),
          event: "change"
        });
      });
    }

    // Capture Trigger via bindCommand
    const captureBtn = this.root.querySelector("#btn-capture");
    if (captureBtn) {
      this.bindCommand(captureBtn, {
        commandId: "screenshot.capture",
        input: () => this.captureButtonInput(getTarget()),
        event: "pointerdown",
        // a refused click must never look like nothing happened
        onError: (error) => this.showError(this.captureErrorText(error))
      });
    }

    // Close Button via bindCommand
    const closeBtn = this.root.querySelector("#btn-close-overlay");
    if (closeBtn) {
      this.bindCommand(closeBtn, {
        commandId: "screenshot.close",
        input: () => ({ target: getTarget() }),
        event: "pointerdown"
      });
    }

    // Pointer events for drawing and resizing selection box
    if (this.dimmer) {
      this.dimmer.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    }
    if (this.box) {
      this.box.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    }
    // The window under the pointer is a hole in the dimmer (clip-path), so a click there reaches the root.
    if (this._onRootPointerDown) this.root.removeEventListener("pointerdown", this._onRootPointerDown);
    this._onRootPointerDown = (e) => { if (this.mode === "window" && e.target === this.root) this.onPointerDown(e); };
    this.root.addEventListener("pointerdown", this._onRootPointerDown);

    // Store and clean up window-level event listeners to prevent duplicate handler accumulation
    if (typeof window !== "undefined") {
      if (this._onPointerMove) window.removeEventListener("pointermove", this._onPointerMove);
      if (this._onPointerUp) window.removeEventListener("pointerup", this._onPointerUp);

      this._onPointerMove = (e) => this.onPointerMove(e);
      this._onPointerUp = () => this.onPointerUp();

      window.addEventListener("pointermove", this._onPointerMove);
      window.addEventListener("pointerup", this._onPointerUp);
      if (this._onKeyDown) window.removeEventListener("keydown", this._onKeyDown, true);
      this._onKeyDown = (e) => this.onKeyDown(e);
      window.addEventListener("keydown", this._onKeyDown, true);
    }
  }

  /**
   * The capture button's command input. Contract inputs are strict JSON: no undefined values,
   * whole-pixel integer regions of at least 20x20. A scaled display gives fractional pointer
   * positions and full-screen mode has no region, so both are normalized here.
   */
  captureButtonInput(target) {
    const input = { target, type: this.mode, showCursor: this.model.pointerIn() };
    const raw = this.mode === "selection" ? this.selection : this.mode === "window" ? this.getWindowRegion() : null;
    const region = ScreenshotTool.wholeRegion(raw, this.mode === "window" ? this.desk : undefined);
    if (region) input.region = region;
    return input;
  }

  static wholeRegion(raw, corner = { x: 0, y: 0 }) {
    if (!raw || ![raw.x, raw.y, raw.width, raw.height].every(Number.isFinite)) return null;
    // Global coordinates: on a monitor left of or above the main one they are below zero. `corner` is
    // where the monitors begin; what a window has beyond it is on no screen.
    const x = Math.max(corner.x, Math.round(raw.x));
    const y = Math.max(corner.y, Math.round(raw.y));
    const region = { x, y, width: Math.max(20, Math.round(raw.x + raw.width) - x), height: Math.max(20, Math.round(raw.y + raw.height) - y) };
    if (Number.isInteger(raw.windowId)) region.windowId = raw.windowId;
    return region;
  }

  captureErrorText(error) {
    if (error?.code === "COMMAND_BUSY") return this.t("Still working on the last capture");
    if (error?.code === "NO_WINDOW_TARGET") return this.t("There is no window to capture here");
    if (error?.code === "GEOMETRY_UNAVAILABLE") return this.t("The area can't be placed on this screen. Choose Screen instead.");
    if (error?.code === "CONTROL_NOT_ACTIONABLE" || error?.code === "STALE_TARGET") return this.t("The screenshot tool was closed; open it again");
    return error?.message || this.t("Capture failed");
  }

  /** The person drew, moved or sized the area: the next opening starts with it. */
  areaChanged() {
    this.model.notify("region");
    this.persist({ region: this.areaToRemember() });
  }

  areaToRemember() {
    const { x, y, width, height } = this.selection;
    return width >= 20 && height >= 20 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null;
  }

  /** Arrow keys move the area, with Ctrl they size it by its right and bottom edge; Shift takes larger steps. */
  onAreaKey(event) {
    const step = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] })[event.key];
    if (!step || this.mode !== "selection" || event.altKey || event.metaKey || this.dragType || this.isDrawing) return false;
    if (fieldOwnsKey(event) || event.target?.closest?.("input,select,textarea,[role='menu'],[role='listbox']")) return false;   // the arrows are theirs
    const [dx, dy] = step.map((by) => by * (event.shiftKey ? 10 : 1));
    if (event.ctrlKey) {
      this.selection.width = Math.max(20, this.selection.width + dx);
      this.selection.height = Math.max(20, this.selection.height + dy);
      this.updateBoxPosition();
    } else this.moveArea(this.selection.x + dx, this.selection.y + dy);
    this.areaChanged();
    return true;
  }

  /** Puts the area at (x, y), whole on the screen: at an edge it stops, it does not shrink. */
  moveArea(x, y) {
    this.selection.x = Math.max(0, Math.min(x, (window.innerWidth || 1920) - this.selection.width));
    this.selection.y = Math.max(0, Math.min(y, (window.innerHeight || 1080) - this.selection.height));
    this.updateBoxPosition();
  }

  /** Enter captures, Esc closes (or closes the editor); the editor has its own keys. Only while this tool is open. */
  onKeyDown(event) {
    if (!this.active || !this.root?.isConnected || this.root.offsetParent === null && !this.root.getClientRects().length) return;
    if (this.editor?.state.open) {
      if (this.editor.onKey(event)) event.stopPropagation();
      return;
    }
    if (controlOwnsKey(event)) {
      // The bar's main buttons act on pointerdown, which a key never sends; the others get their own click.
      const button = event.target?.closest?.(".mode-btn,.media-btn,#btn-capture,#btn-close-overlay");
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      return;
    }
    if (this.onAreaKey(event)) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const target = this.model.getTarget();
      if (target) void this.model.close(target);
    } else if (event.key === "Enter" && !event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      this.root.querySelector("#btn-capture")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    }
  }

  updateUI() {
    if (!this.root) return;
    this.root.dataset.mode = this.mode;

    // Update active mode buttons
    this.root.querySelectorAll(".mode-btn").forEach(b => {
      b.classList.toggle("active", b.dataset.mode === this.mode);
    });

    // Update active media buttons
    this.root.querySelectorAll(".media-btn").forEach(b => {
      b.classList.toggle("active", b.dataset.media === this.mediaType);
    });

    const captureBtn = this.root.querySelector("#btn-capture");
    if (captureBtn) {
      captureBtn.className = `capture-trigger ${this.mediaType === "screencast" ? "screencast-mode" : "screenshot-mode"}`;
    }

    this.syncOptionControls();

    if (this.mode === "selection") {
      if (this.box) this.box.style.display = "block";
      if (this.winHighlight) this.winHighlight.style.display = "none";
      this.updateBoxPosition();
    } else if (this.mode === "window") {
      if (this.box) this.box.style.display = "none";
      if (this.winHighlight) this.winHighlight.style.display = "block";
      if (this.dimmer) this.dimmer.style.clipPath = "none";
      this.refreshAuthoritativeWindows().then(() => this.positionWindowHighlight()).catch(() => {});
    } else {
      if (this.box) this.box.style.display = "none";
      if (this.winHighlight) this.winHighlight.style.display = "none";
      if (this.dimmer) this.dimmer.style.clipPath = "none";
    }
  }

  /** The windows on the current workspace, from the compositor (stable view ids, not titles). The default target is
   * the window that was focused when the tool opened: the tool is a layer-shell overlay, so the compositor still
   * reports that window as activated. Minimized windows are left out. One load at a time. */
  refreshAuthoritativeWindows() {
    if (this._windowsLoading) return this._windowsLoading;
    this._windowsLoading = this.loadAuthoritativeWindows().finally(() => { this._windowsLoading = null; });
    return this._windowsLoading;
  }

  async loadAuthoritativeWindows() {
    try {
      const [state, listed] = await Promise.all([
        this.rpc("DesktopWindowRpc.getWorkspaceState", {}),
        this.rpc("DesktopWindowRpc.listCompositorViews", {}).catch(() => null)
      ]);
      const views = new Map((listed?.views || []).map(view => [Number(view.id), view]));
      const windows = ScreenshotTool.captureableWindows(state, views, this.readOverlayOutput?.() || null);
      this.authoritativeWindows = windows;
      if (windows.length > 0) {
        const stillPresent = this.selectedWindow && windows.find(w => w.id === this.selectedWindow.id);
        const win = stillPresent || windows.find(w => w.activated) || windows[windows.length - 1];
        this.selectedWindow = ScreenshotTool.windowTarget(win);
      } else {
        this.selectedWindow = null;
      }
      if (this.model) {
        this.model.selectedWindow = this.selectedWindow;
        this.model.authoritativeWindows = this.authoritativeWindows;
        this.model.notify("state");
      }
      return this.selectedWindow;
    } catch (e) {
      this.log.debug("Window list unavailable", { code: e?.code });
      this.authoritativeWindows = [];
      this.selectedWindow = null;
      if (this.model) {
        this.model.selectedWindow = null;
        this.model.authoritativeWindows = [];
      }
      return null;
    }
  }

  /** Windows of the current workspace that can be captured, with the compositor's focus state. The live view list
   * (listCompositorViews) is the source: the cached workspace state is refreshed on workspace events only, so a
   * window opened since then was missing from it. The workspace state only says which workspace and
   * output are current; it is the fallback list when the live one is unavailable. */
  static captureableWindows(state, views = new Map(), output = null) {
    // With several monitors: the desktop shown on the one this overlay covers.
    const targets = state?.targets || [];
    const currentTarget = targets.find(t => t.current && output && t.output === output) || targets.find(t => t.current) || targets[0];
    const shell = (w) => w.appId === "com.appmage.shell" || w.appId === "org.appmage.desktop";
    if (views.size > 0) {
      const onCurrent = (view) => !currentTarget || ((view.output == null || view.output === currentTarget.output)
        && (!view.workspace || (view.workspace.x === currentTarget.workspaceX && view.workspace.y === currentTarget.workspaceY)));
      return [...views.values()].filter(view => view && view.id && view.toplevel !== false && view.mapped !== false
        && !view.minimized && !shell(view) && Number(view.width) > 0 && Number(view.height) > 0 && onCurrent(view))
        .map(view => ({ id: Number(view.id), appId: view.appId, title: view.title, x: view.x, y: view.y, width: view.width, height: view.height, activated: Boolean(view.activated) }));
    }
    return (currentTarget?.windows || []).filter(w => w && w.id && !shell(w) && !w.minimized).map(w => ({ ...w, activated: false }));
  }

  static windowTarget(win) {
    return { id: win.id, appId: win.appId || "unknown", title: win.title || "Window", x: win.x, y: win.y, width: win.width, height: win.height };
  }

  /** A window target, waiting for the window list when it is still loading (a capture pressed right after opening). */
  async ensureWindowTarget() {
    if (this.selectedWindow) return this.selectedWindow;
    return this.refreshAuthoritativeWindows();
  }

  /** The topmost window under a viewport point, or null. */
  windowAtPoint(viewportX, viewportY) {
    const origin = this.screenOrigin();
    const k = this.cssPerLogical();
    const x = viewportX / k + origin.x;
    const y = viewportY / k + origin.y;
    const inside = (win) => x >= win.x && x <= win.x + win.width && y >= win.y && y <= win.y + win.height;
    const list = this.authoritativeWindows || [];
    // The focused window is on top where windows overlap; otherwise the later one.
    const focused = list.find(win => win.activated && inside(win));
    if (focused) return focused;
    for (let i = list.length - 1; i >= 0; i--) if (inside(list[i])) return list[i];
    return null;
  }

  /** Captures the window just clicked, through the same command as the Capture button. */
  captureChosenWindow() {
    const contract = this.applicationContract || this.config?.applicationContract;
    if (!contract?.execute) return;
    this.hoverWindow = null;
    Promise.resolve(contract.execute("screenshot.capture", this.captureButtonInput(this.model.getTarget() || { requestId: "standalone", generation: 1 })))
      .catch(error => this.showError(this.captureErrorText(error)));
  }

  selectWindowById(windowId) {
    const win = (this.authoritativeWindows || []).find(w => w.id === Number(windowId));
    if (win) {
      this.selectedWindow = {
        id: win.id,
        appId: win.appId || "unknown",
        title: win.title || "Window",
        x: win.x,
        y: win.y,
        width: win.width,
        height: win.height
      };
      if (this.model) {
        this.model.selectedWindow = this.selectedWindow;
        this.model.notify("state");
      }
      this.positionWindowHighlight();
      return this.selectedWindow;
    }
    return null;
  }

  selectWindowAtPoint(viewportX, viewportY) {
    const win = this.windowAtPoint(viewportX, viewportY);
    if (!win) return null;
    this.selectedWindow = ScreenshotTool.windowTarget(win);
    if (this.model) {
      this.model.selectedWindow = this.selectedWindow;
      this.model.notify("state");
    }
    this.positionWindowHighlight();
    return this.selectedWindow;
  }


  updateBoxPosition() {
    if (!this.box) return;

    const viewportW = typeof window !== "undefined" ? window.innerWidth || 1920 : 1920;
    const viewportH = typeof window !== "undefined" ? window.innerHeight || 1080 : 1080;

    // Clamp selection values to viewport
    const x = Math.max(0, Math.min(this.selection.x, viewportW));
    const y = Math.max(0, Math.min(this.selection.y, viewportH));
    const w = Math.max(20, Math.min(this.selection.width, viewportW - x));
    const h = Math.max(20, Math.min(this.selection.height, viewportH - y));

    this.selection.x = x;
    this.selection.y = y;
    this.selection.width = w;
    this.selection.height = h;

    this.box.style.left = `${x}px`;
    this.box.style.top = `${y}px`;
    this.box.style.width = `${w}px`;
    this.box.style.height = `${h}px`;

    // Apply clip path to dimmer to create the "cutout" transparent effect
    if (this.dimmer) {
      const right = viewportW - (x + w);
      const bottom = viewportH - (y + h);
      this.dimmer.style.clipPath = dimOutside(viewportW, viewportH, x, y, w, h);
    }

    const label = this.box.querySelector?.(".selection-label");
    if (label) {
      const pixels = this.regionPixels({ x, y, width: w, height: h });
      label.textContent = `${pixels.width} × ${pixels.height}`;
    }
  }

  /** The size the saved picture of an area has: real pixels of this monitor, not the page's own. */
  regionPixels(region) {
    const { width, height } = this.toScreenRegion(region), scale = this.geometry?.scale || 1;
    return { width: Math.round(width * scale), height: Math.round(height * scale) };
  }

  getWindowRegion() {
    if (this.selectedWindow) {
      return {
        x: this.selectedWindow.x,
        y: this.selectedWindow.y,
        width: this.selectedWindow.width,
        height: this.selectedWindow.height,
        windowId: this.selectedWindow.id
      };
    }
    return null;
  }

  /**
   * The overlay's CSS origin is not the output origin: panels' exclusive zones shift the overlay surface. Selection
   * coordinates live in overlay (viewport) space, authoritative window geometry and grim use output-layout space.
   * The origin is the layout position of the monitor the overlay is on plus the registered viewport insets; anything
   * that cannot be established exactly is reported unsupported instead of guessed. An area lies on that one monitor.
   */
  async resolveGeometry() {
    const unsupported = reason => ({ supported: false, reason, origin: { x: 0, y: 0 } });
    try {
      const displays = (await this.rpc("OSConfigurationRpc.getDisplays")) || [];
      const outputs = displays.filter(display => display?.enabled !== false);
      const corners = outputs.map(display => String(display.position || "0,0").split(",").map(Number)).filter(corner => corner.every(Number.isFinite));
      if (corners.length) this.desk = { x: Math.min(...corners.map(([left]) => left)), y: Math.min(...corners.map(([, top]) => top)) };
      const name = this.readOverlayOutput?.() || null;
      const output = outputs.length === 1 ? outputs[0] : outputs.find(display => name && display.name === name);
      if (!output) return (this.geometry = unsupported(`The monitor this overlay is on is not known (${outputs.length} enabled)`));
      const [outputX, outputY] = String(output.position || "0,0").split(",").map(value => Number(value));
      if (!Number.isFinite(outputX) || !Number.isFinite(outputY)) return (this.geometry = unsupported("The output position is unknown"));
      const insets = typeof this.readViewportGeometry === "function" ? this.readViewportGeometry()?.insets : null;
      // the overlay is laid out in CSS pixels, the output and its insets in logical pixels (125%: 1.18 CSS px each)
      const k = this.cssPerLogical();
      const viewportW = (window.innerWidth || 0) / k;
      const viewportH = (window.innerHeight || 0) / k;
      const { width: screenW, height: screenH } = ScreenshotTool.logicalSize(output) || { width: Number(screen?.width) || 0, height: Number(screen?.height) || 0 };
      let left = 0;
      let top = 0;
      if (insets) {
        left = Number(insets.left) || 0;
        top = Number(insets.top) || 0;
        const horizontal = left + (Number(insets.right) || 0);
        const vertical = top + (Number(insets.bottom) || 0);
        if (Math.abs(viewportW + horizontal - screenW) > 1 || Math.abs(viewportH + vertical - screenH) > 1) {
          return (this.geometry = unsupported("The registered panel insets do not match the overlay size"));
        }
      } else if (Math.abs(viewportW - screenW) > 1 || Math.abs(viewportH - screenH) > 1) {
        return (this.geometry = unsupported("The overlay does not cover the output and no panel insets are registered"));
      }
      return (this.geometry = { supported: true, reason: null, origin: { x: outputX + left, y: outputY + top }, cssPerLogical: k, scale: Number(output.scale) > 0 ? Number(output.scale) : 1 });
    } catch (error) {
      return (this.geometry = unsupported(error?.message || "Output geometry is unavailable"));
    }
  }

  /** A monitor's size in logical pixels, from its current mode, rotation and scale; null when it lists no mode. */
  static logicalSize(display) {
    const [width, height] = String((display?.modes || []).find(mode => mode.current)?.mode || "").split("x").map(Number);
    const scale = Number(display?.scale) || 1;
    if (!(width > 0 && height > 0)) return null;
    const turned = /90|270/u.test(String(display.transform || ""));
    return { width: Math.round((turned ? height : width) / scale), height: Math.round((turned ? width : height) / scale) };
  }

  screenOrigin() {
    return this.geometry?.origin || { x: 0, y: 0 };
  }

  /**
   * CSS pixels of this overlay per logical (compositor) pixel. WebKitGTK lays the overlay out in its own CSS pixels:
   * on a fractionally scaled output they are not logical pixels (a test VM at 125%: 1814 CSS px across a 1536 px
   * output, 1.18), so the area, the window highlight and the clicked window are converted with this (reported
   * 2026-12-17: Area capture refused, "the registered panel insets do not match the overlay size"). The host's
   * measurement wins; otherwise the same measurement here: the viewport width over the output's logical width less
   * the side insets.
   */
  cssPerLogical() {
    const fromHost = Number(this.readViewportScale?.()?.cssPerLogical);
    if (fromHost > 0 && fromHost <= 16) return fromHost;
    if (typeof window === "undefined") return 1;
    const insets = (typeof this.readViewportGeometry === "function" ? this.readViewportGeometry()?.insets : null) || {};
    const logicalWidth = (Number(globalThis.screen?.width) || 0) - (Number(insets.left) || 0) - (Number(insets.right) || 0);
    const k = window.innerWidth > 0 && logicalWidth > 0 ? window.innerWidth / logicalWidth : 1;
    // under 1 % off is rounding of the panel size, not a scale
    return k > 0 && k <= 16 && Math.abs(k - 1) > 0.01 ? k : 1;
  }

  /** A viewport (CSS px) rectangle as a global logical one: both edges converted, so no gap opens at the far side. */
  toScreenRegion(region) {
    const origin = this.screenOrigin();
    const k = this.cssPerLogical();
    const x = Math.round(region.x / k + origin.x);
    const y = Math.round(region.y / k + origin.y);
    return { ...region, x, y, width: Math.round((region.x + region.width) / k + origin.x) - x, height: Math.round((region.y + region.height) / k + origin.y) - y };
  }

  positionWindowHighlight(win = this.hoverWindow || this.selectedWindow) {
    if (!this.winHighlight) return;
    // the highlight belongs to Window mode only (it used to appear over Area mode once the geometry arrived)
    if (this.mode !== "window" || !win) {
      this.winHighlight.style.display = "none";
      if (this.mode === "window" && this.dimmer) this.dimmer.style.clipPath = "none";
      return;
    }
    const origin = this.screenOrigin();
    const k = this.cssPerLogical();
    const x = (win.x - origin.x) * k;
    const y = (win.y - origin.y) * k;
    const width = win.width * k;
    const height = win.height * k;
    const viewportW = typeof window !== "undefined" ? window.innerWidth || 1920 : 1920;
    const viewportH = typeof window !== "undefined" ? window.innerHeight || 1080 : 1080;

    this.winHighlight.style.display = "block";
    this.winHighlight.style.left = `${x}px`;
    this.winHighlight.style.top = `${y}px`;
    this.winHighlight.style.width = `${width}px`;
    this.winHighlight.style.height = `${height}px`;

    if (this.dimmer) {
      this.dimmer.style.clipPath = dimOutside(viewportW, viewportH, x, y, width, height);
    }
  }

  onPointerDown(e) {
    e.stopPropagation();

    if (this.mode === "window") {
      if (this.selectWindowAtPoint(e.clientX, e.clientY)) this.captureChosenWindow();
      return;
    }

    const handleEl = e.target.closest?.(".handle");
    if (handleEl) {
      // Resize drag start
      this.dragType = handleEl.dataset.handle;
      this.dragStart = {
        x: e.clientX,
        y: e.clientY,
        boxX: this.selection.x,
        boxY: this.selection.y,
        boxW: this.selection.width,
        boxH: this.selection.height
      };
      return;
    }

    const isBox = e.target.closest?.(".selection-box");
    if (isBox) {
      // Move drag start
      this.dragType = "move";
      this.dragStart = {
        x: e.clientX,
        y: e.clientY,
        boxX: this.selection.x,
        boxY: this.selection.y
      };
      return;
    }

    if (e.target === this.dimmer && this.mode === "selection") {
      // Draw new selection box
      this.isDrawing = true;
      const x = e.clientX;
      const y = e.clientY;
      this.selection.x = x;
      this.selection.y = y;
      this.selection.width = 0;
      this.selection.height = 0;
      this.dragStart = { x, y };
      if (this.box) this.box.style.display = "block";
      this.updateBoxPosition();
    }
  }

  onPointerMove(e) {
    if (this.mode === "window" && !this.dragStart) {
      // Hovering shows which window a click would capture; leaving the windows (e.g. for the toolbar)
      // falls back to the chosen one.
      const over = e.target?.closest?.(".os-screenshot-menu-wrapper, .options-popover, button") ? null : this.windowAtPoint(e.clientX, e.clientY);
      if ((over?.id ?? null) !== (this.hoverWindow?.id ?? null)) {
        this.hoverWindow = over;
        this.positionWindowHighlight();
      }
      return;
    }
    if (!this.dragStart) return;

    const dx = e.clientX - this.dragStart.x;
    const dy = e.clientY - this.dragStart.y;

    if (this.isDrawing) {
      const currentX = e.clientX;
      const currentY = e.clientY;
      const startX = this.dragStart.x;
      const startY = this.dragStart.y;

      this.selection.x = Math.min(startX, currentX);
      this.selection.y = Math.min(startY, currentY);
      this.selection.width = Math.abs(currentX - startX);
      this.selection.height = Math.abs(currentY - startY);
      this.updateBoxPosition();
      return;
    }

    if (this.dragType === "move") {
      this.moveArea(this.dragStart.boxX + dx, this.dragStart.boxY + dy);
      return;
    }

    // Handle corner resizing
    const s = this.dragStart;
    if (this.dragType.includes("l")) {
      const newW = s.boxW - dx;
      if (newW > 20) {
        this.selection.x = s.boxX + dx;
        this.selection.width = newW;
      }
    }
    if (this.dragType.includes("r")) {
      this.selection.width = Math.max(20, s.boxW + dx);
    }
    if (this.dragType.includes("t")) {
      const newH = s.boxH - dy;
      if (newH > 20) {
        this.selection.y = s.boxY + dy;
        this.selection.height = newH;
      }
    }
    if (this.dragType.includes("b")) {
      this.selection.height = Math.max(20, s.boxH + dy);
    }

    this.updateBoxPosition();
  }

  onPointerUp() {
    if (this.isDrawing || this.dragType) {
      this.areaChanged();
    }
    this.dragStart = null;
    this.dragType = null;
    this.isDrawing = false;
  }

  /** The region to capture, in output (global logical) coordinates; null for the whole screen. */
  async captureRegion(mode, options = {}) {
    const viewportRegion = options.region ? options.region : (mode === "selection") ? {
      x: this.selection.x, y: this.selection.y, width: this.selection.width, height: this.selection.height
    } : null;
    if (mode === "selection" && viewportRegion) {
      const geometry = await this.resolveGeometry();
      if (!geometry.supported) throw Object.assign(new Error(geometry.reason), { code: "GEOMETRY_UNAVAILABLE" });
      return this.toScreenRegion(viewportRegion);
    }
    if (mode === "window") {
      if (!options.region && !this.selectedWindow) await this.ensureWindowTarget();
      const region = options.region || this.getWindowRegion();
      if (!region) throw contractError("NO_WINDOW_TARGET", "No active window found on current workspace for window capture");
      return region;
    }
    return null;
  }

  /** Hides every part of the overlay so nothing of it is captured. */
  hideForCapture() {
    if (this.root) this.root.style.visibility = "hidden";
    if (this.menuWrapper) {
      this.menuWrapper.style.display = "none";
      this.menuWrapper.style.opacity = "0";
      this.menuWrapper.style.pointerEvents = "none";
    }
    if (this.box) this.box.style.display = "none";
    if (this.dimmer) {
      this.dimmer.style.display = "none";
      this.dimmer.style.clipPath = "none";
    }
    if (this.winHighlight) this.winHighlight.style.display = "none";
    if (this.flash) this.flash.style.display = "none";
  }

  restoreAfterError(message) {
    this.showError(message || this.t("Capture failed"));
    if (this.root) this.root.style.visibility = "visible";
    if (this.menuWrapper) {
      this.menuWrapper.style.display = "";
      this.menuWrapper.style.opacity = "1";
      this.menuWrapper.style.pointerEvents = "auto";
    }
    if (this.dimmer) {
      this.dimmer.style.display = "block";
      this.dimmer.style.background = "";
    }
    if (this.box) {
      this.box.style.display = this.mode === "selection" ? "block" : "none";
      this.box.style.borderColor = "";
    }
    if (this.winHighlight) this.winHighlight.style.borderColor = "";
    if (this.mode === "selection") this.updateBoxPosition();
    else this.positionWindowHighlight();
  }

  /** Closes the capture overlay (the screen is the person's again). */
  finishOverlay() {
    this.deactivate();
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
  }

  flashScreen() {
    if (!this.flash) return;
    if (this.root) this.root.style.visibility = "visible";
    this.flash.style.display = "block";
    this.flash.style.opacity = "1";
    this.flash.style.transition = "none";
    void this.flash.offsetHeight;
    this.flash.style.transition = "opacity 0.6s cubic-bezier(0.1, 0.8, 0.3, 1)";
    this.flash.style.opacity = "0";
    setTimeout(() => { if (this.flash) this.flash.style.display = "none"; }, 600);
  }

  /** The ambient capture card (countdown, recording frame, thumbnail); see CaptureCard. */
  async showCard(props, { requestId } = {}) {
    try {
      return await this.rpc("DesktopWindowRpc.openTransientSurface", {
        ...(requestId ? { requestId } : {}),
        component: "capture_card", lane: "ambient",
        behavior: { keyboard: "none", dismissOnEscape: false, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
        props
      });
    } catch (error) {
      this.log.warn("Capture card unavailable", { code: error?.code, kind: props?.kind });
      return null;
    }
  }

  async closeCard(card) {
    if (!card?.requestId) return;
    await this.rpc("DesktopWindowRpc.closeTransientSurface", { requestId: card.requestId, generation: card.generation, reason: "done" }).catch(() => {});
  }

  /** 3-2-1 in the middle of the screen; gone (and repainted away) before the capture starts. */
  async countdown(seconds) {
    const card = await this.showCard({ kind: "countdown", seconds });
    await sleep(seconds * 1000);
    await this.closeCard(card);
    await sleep(card ? 220 : 0);
  }

  async triggerCapture(options = {}) {
    const target = options.target || this.model.getTarget();
    this.model.validateTarget(target);
    this.clearError();
    const mode = options.type || this.mode;
    const mediaType = options.mediaType || this.mediaType;
    const showCursor = options.showCursor !== undefined ? Boolean(options.showCursor) : this.model.pointerIn(mediaType);
    const copyToClipboard = options.copyToClipboard !== undefined ? Boolean(options.copyToClipboard) : true;
    const delay = mediaType === "screenshot" ? Math.max(0, Math.min(10, Math.round(Number(options.delaySeconds ?? this.options.delay) || 0))) : 0;
    // A timer or a recording gives the screen back to the person; an immediate screenshot keeps the overlay (hidden)
    // until the picture is taken, so a failure can be shown in place.
    const leaving = delay > 0 || mediaType === "screencast";

    let region;
    try {
      region = await this.captureRegion(mode, options);
    } catch (err) {
      this.restoreAfterError(this.captureErrorText(err));
      throw err;
    }
    // "Screen" is the monitor the tool is on, as an area is; read before the overlay goes.
    const output = (mode === "screen" && this.readOverlayOutput?.()) || undefined;
    this.hideForCapture();
    if (leaving) this.finishOverlay();
    else await sleep(80);
    let camera = null;

    try {
      if (mediaType === "screenshot") {
        if (delay) await this.countdown(delay);
        if (!leaving) this.model.validateTarget(target);
        const thumbnail = this.settings?.thumbnail !== false;
        const res = await this.rpc("SystemRpc.captureScreenshot", { type: mode, region: region || undefined, ...(output ? { output } : {}), showCursor, copyToClipboard, notify: !thumbnail });
        if (!leaving) this.model.validateTarget(target);
        // A failed capture must never look like a success: no shutter, no flash, and the reason is shown.
        if (!res || res.success !== true) throw Object.assign(new Error(res?.error || "Screenshot capture failed"), { code: "CAPTURE_FAILED" });
        this.playShutterSound();
        this.lastCapture = { kind: "screenshot", path: res.filepath };
        this.log.info("Screenshot captured", { bytes: res.bytes, pixel: res.pixel });
        if (!leaving) {
          this.flashScreen();
          await sleep(100);
          this.model.validateTarget(target);
          this.finishOverlay();
        }
        if (thumbnail) void this.showCard({ kind: "screenshot", path: res.filepath, pixel: res.pixel || null });
        return res;
      }

      // The camera opens first: it takes a moment, and its picture should be there when the video begins.
      const place = { region: region || null, origin: this.geometry?.supported ? this.screenOrigin() : null, output: output || this.readOverlayOutput?.() || null };
      const chosen = { ...this.options, ...Object.fromEntries(CAMERA_KEYS.filter(key => options[key] !== undefined).map(key => [key, options[key]])) };
      camera = chosen.camera ? { name: chosen.cameraName, corner: chosen.cameraCorner } : null;
      if (camera) await this.showCard({ kind: "frame", frame: false, camera, ...place });
      if (this.options.countdown && options.countdown !== false) await this.countdown(3);
      else if (camera) await sleep(1500);
      const audio = [...(this.options.mic ? ["mic"] : []), ...(this.options.desktopAudio ? ["desktop"] : [])];
      const res = await this.rpc("SystemRpc.startScreencast", { region: region || undefined, ...(output ? { output } : {}), showCursor, ...(audio.length ? { audio } : {}) });
      if (!res || res.success !== true) throw Object.assign(new Error(res?.code === "RECORDING_SCREEN_OFF" ? this.t("The screen is off, so there is no picture to record. Turn it on and try again.") : res?.error || "Screen recording did not start"), { code: "CAPTURE_FAILED" });
      this.lastCapture = { kind: "recording", path: res.filepath, recordingId: res.recordingId };
      this.log.info("Screen recording started", { recordingId: res.recordingId, region: Boolean(region), audio });
      // the frame sits just outside the recorded area, so it is never in the video
      if (camera || (this.options.frame && region)) void this.showCard({ kind: "frame", frame: this.options.frame, ...(camera ? { camera } : {}), ...place });
      return { ...res, recording: true };
    } catch (err) {
      this.log.error("Capture failed:", err);
      if (camera) await this.showCard({ kind: "frame", camera: false });
      if (leaving) {
        void this.showCard({ kind: "message", tone: "error", text: err?.message || this.t("Capture failed") });
        throw err;
      }
      const current = this.model.getTarget();
      if (!current || current.requestId !== target.requestId || current.generation !== target.generation) throw err;
      this.restoreAfterError(err?.message);
      throw err;
    }
  }

  /**
   * The capture shortcuts: Shift+Print the whole screen, Alt+Print the active window, Super+Shift+R start
   * or stop a recording. Same capture path as the toolbar, without showing it.
   */
  async runQuick(quick) {
    this.model.active = true;
    if (!this.readTransientTarget) this.model.standaloneTarget = { requestId: "standalone", generation: 1 };
    if (!this.root?.isConnected) this.renderContent();
    this.hideForCapture();
    await this.loadSettings().catch(() => {});
    this.hideForCapture();
    if (quick === "screen_record") {
      const status = await this.rpc("SystemRpc.getScreencastStatus").catch(() => null);
      if (status && ["recording", "paused"].includes(status.state) && status.recordingId) {
        this.finishOverlay();
        const stopped = await this.rpc("SystemRpc.stopScreencast", { recordingId: status.recordingId });
        if (stopped?.success !== true) void this.showCard({ kind: "message", tone: "error", text: stopped?.error || this.t("The recording could not be stopped") });
        return stopped;
      }
      return this.triggerCapture({ type: "screen", mediaType: "screencast", target: this.model.getTarget() });
    }
    if (quick === "capture_window") {
      await this.refreshAuthoritativeWindows();
      return this.triggerCapture({ type: "window", mediaType: "screenshot", delaySeconds: 0, target: this.model.getTarget() });
    }
    return this.triggerCapture({ type: "screen", mediaType: "screenshot", delaySeconds: 0, target: this.model.getTarget() });
  }

  // ---- remembered settings (CaptureRpc settings group "screenshot") ------------------------------------------------

  async loadSettings() {
    this._picked = { ...this._unsaved };
    try {
      const stored = await this.rpc("CaptureRpc.getSettings", {});
      if (!stored || typeof stored !== "object") return;
      const settings = { ...stored, ...this._picked };   // what was picked while the answer was on its way is newer
      this.settings = settings;
      this._loadingSettings = true;
      if (["selection", "screen", "window"].includes(settings.mode)) this.model.mode = settings.mode;
      if (["screenshot", "screencast"].includes(settings.media)) this.model.mediaType = settings.media;
      this.model.showCursor = Boolean(settings.showCursor);
      this.model.recordCursor = settings.recordCursor !== false;
      for (const key of ["mic", "desktopAudio", "countdown", "frame", "camera"]) if (typeof settings[key] === "boolean") this.options[key] = settings[key];
      if (Number.isInteger(settings.delay)) this.options.delay = settings.delay;
      if (typeof settings.cameraName === "string") this.options.cameraName = settings.cameraName;
      if (CAMERA_CORNERS.includes(settings.cameraCorner)) this.options.cameraCorner = settings.cameraCorner;
      const r = settings.region;
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      // the last area comes back only if it still fits this screen
      if (!this.isDrawing && !this.dragType && r && r.width >= 20 && r.height >= 20 && r.x >= 0 && r.y >= 0 && r.x + r.width <= vw && r.y + r.height <= vh) {
        Object.assign(this.selection, { x: r.x, y: r.y, width: r.width, height: r.height });
      }
      this.renderContent();
      if (this.mode === "window") this.refreshAuthoritativeWindows().then(() => this.positionWindowHighlight()).catch(() => {});
    } catch (error) {
      this.log.debug("Capture settings unavailable", { code: error?.code });
    } finally {
      this._loadingSettings = false;
    }
  }

  /** Remembers what was picked, and nothing else: the other values here may still be the defaults, because the stored
   * ones haven't arrived, and a saved mode is kept over the Screen default. The values are those of the moment of the
   * choice: a new opening within the wait starts with another area. */
  persist(picked) {
    if (this._loadingSettings || !this.model?.active) return;
    clearTimeout(this._persistTimer);
    this._picked = { ...this._picked, ...picked };
    this._unsaved = { ...this._unsaved, ...picked };
    this._persistTimer = setTimeout(() => this.savePersisted(), 400);
  }

  /** Sends what persist() put off; also when the tool closes first. */
  savePersisted() {
    if (!this._persistTimer) return;
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    const patch = this._unsaved;
    this._unsaved = {};
    void this.rpc("CaptureRpc.setSettings", patch).catch(error => this.log.debug("Capture settings not saved", { code: error?.code }));
  }

  async updateOptions(input = {}) {
    const patch = {};
    if (input.seconds !== undefined || input.delay !== undefined) {
      const seconds = Math.round(Number(input.seconds ?? input.delay));
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 10) throw contractError("INVALID_COMMAND_INPUT", "The timer is 0 to 10 seconds");
      this.options.delay = patch.delay = seconds;
    }
    for (const key of OPTION_KEYS) {
      if (typeof input[key] !== "boolean") continue;
      if (POINTER_KEYS.includes(key)) this.model[key] = input[key];
      else this.options[key] = input[key];
      patch[key] = input[key];
    }
    if (input.camera === false) this.options.camera = patch.camera = false;
    if (!Object.keys(patch).length) throw contractError("INVALID_COMMAND_INPUT", "Nothing to change");
    return this.saveOptions("CaptureRpc.setSettings", patch);
  }

  /** What the person set themselves. Not remembered: what the Assistant asked for with one recording. */
  async saveCamera(input = {}) {
    const patch = Object.fromEntries(CAMERA_KEYS.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
    if (!Object.keys(patch).length) throw contractError("INVALID_COMMAND_INPUT", "Nothing to change");
    Object.assign(this.options, patch);
    return this.saveOptions("CaptureRpc.setCamera", patch);
  }

  async saveOptions(method, patch) {
    this._picked = { ...this._picked, ...patch };
    const saved = await this.rpc(method, patch).catch(error => ({ success: false, error: error?.message }));
    if (saved?.success !== true) {
      this.log.warn("Capture options not saved", { error: saved?.error });
      this.showError(this.t("This choice works now, but it could not be remembered."));
    } else this.settings = saved.settings;
    this.syncOptionControls();
    return { ...this.options, ...this.pointerOptions(), saved: saved?.success === true };
  }

  syncOptionControls() {
    if (!this.root) return;
    const label = this.root.querySelector(".timer-label");
    if (label) label.textContent = this.options.delay ? `${this.options.delay}s` : this.t("No timer");
    this.root.querySelector("#btn-timer")?.classList.toggle("active", this.options.delay > 0);
    this.root.querySelectorAll("input[data-option]").forEach(input => {
      input.checked = this.optionValue(input.dataset.option);
    });
    const camera = this.root.querySelector(".opt-camera");
    if (camera) camera.hidden = !this.options.camera;
    this.root.querySelectorAll("select[data-choice]").forEach(select => { select.value = this.options[select.dataset.choice]; });
    this.followSound();
  }

  /**
   * The sound sources whose bars are on the screen: switched on, in the open options of a video. The microphone is
   * open only while its bar is.
   */
  soundShown() {
    const popover = this.active && !this._componentDisposed && this.mediaType === "screencast" && this.root?.style?.visibility !== "hidden" ? this.root?.querySelector?.(".options-popover") : null;
    if (!popover || popover.hidden || this.menuWrapper?.style?.display === "none") return [];
    return [...(this.options.mic ? ["mic"] : []), ...(this.options.desktopAudio ? ["desktop"] : [])];
  }

  /** Shows how loud the switched-on sources are for as long as their bars are on the screen. */
  followSound() {
    if (this._followingSound) return;
    this._followingSound = true;
    void (async () => {
      let asked = false;
      try {
        for (let sources = this.soundShown(); sources.length; sources = this.soundShown()) {
          asked = true;
          const answer = await this.rpc("SystemRpc.measureSound", { sources });
          const shown = this.soundShown();
          this.drawSoundLevels(cleanSound(answer?.sound).filter(item => shown.includes(item.source)));
          await sleep(SOUND_EVERY_MS);
        }
      } catch (error) {
        this.log.debug("Sound levels unavailable", { code: error?.code });
      } finally {
        this._followingSound = false;
        this.drawSoundLevels([]);
        if (asked) this.rpc("SystemRpc.measureSound", { sources: [] }).catch(() => {}); // else it ends by itself in 2 s
      }
    })();
  }

  /** The cameras to choose from, the phone's included while it is connected. A chosen one that is away stays listed. */
  async listCameras() {
    const select = this.root?.querySelector?.('select[data-choice="cameraName"]');
    if (!select) return;
    const devices = await Promise.resolve(globalThis.navigator?.mediaDevices?.enumerateDevices?.()).catch(error => {
      this.log.debug("The cameras can't be listed", { code: error?.name });
    }) || [];
    const names = new Set([...devices.filter(isCameraInput).map(cameraLabel), this.options.cameraName].filter(Boolean));
    select.innerHTML = [`<option value="">${escapeHtml(this.t("First camera"))}</option>`, ...[...names].map(name => `<option value="${escapeHtml(name)}" data-i18n-skip>${escapeHtml(name)}</option>`)].join("");
    select.value = this.options.cameraName;
  }

  drawSoundLevels(sound) {
    drawSound(this.root, sound);
    const words = this.root?.querySelector?.(".opt-silent");
    if (!words) return;
    const unknown = microphoneIsUnknown(sound);
    words.hidden = !unknown && !microphoneIsSilent(sound);
    if (!words.hidden) words.textContent = unknown ? this.t("The microphone can't be measured now") : this.t("No sound from the microphone");
  }

  // ---- after the capture: the file commands and the editor --------------------------------------------------------

  capturePath(path) {
    const file = typeof path === "string" && path ? path : this.lastCapture?.path;
    if (!file) throw contractError("CONTROL_NOT_ACTIONABLE", "No screenshot yet: take one first, or give its path");
    return file;
  }

  requireEditor() {
    if (!this.editor?.state.open) throw contractError("CONTROL_NOT_ACTIONABLE", "The screenshot editor is not open (screenshot.edit.open)");
    return this.editor;
  }

  async openEditorOn(path, { ask = false } = {}) {
    if (!/\.png$/i.test(String(path))) throw contractError("INVALID_COMMAND_INPUT", "The editor opens PNG screenshots");
    if (!this.active || !this.root?.isConnected) {
      // not opened by the overlay yet: ask the shell for the screenshot surface in edit mode
      this.editRefused = null;
      await this.rpc("DesktopWindowRpc.openTransientSurface", {
        component: "screenshot", lane: "interactive",
        behavior: { keyboard: "exclusive", dismissOnEscape: false, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
        props: { edit: path }
      });
      for (let i = 0; i < 150 && !this.editor?.state.image && !this.editRefused; i++) await sleep(100);   // a slow computer draws the overlay first
      if (this.editRefused) throw this.editRefused;
      if (!this.editor?.state.image) throw contractError("TARGET_NOT_READY", "The editor did not open");
      return this.editor.state;
    }
    if (this.editor?.dirty) {
      if (this.editor.path === path) return this.editor.state;
      if (!ask) throw contractError("UNSAVED_CHANGES", "Another screenshot has unsaved markup; save or close it first");
      if (!(await this.editor.mayLeave())) return this.editor.state;
    }
    const host = this.root.querySelector(".ce-host");
    if (!host) throw contractError("TARGET_NOT_READY", "The screenshot overlay is not rendered");
    if (this.menuWrapper) this.menuWrapper.style.display = "none";
    if (this.dimmer) this.dimmer.style.display = "none";
    if (this.box) this.box.style.display = "none";
    if (this.winHighlight) this.winHighlight.style.display = "none";
    if (this.root) this.root.style.visibility = "visible";
    if (!this.editor) {
      this.applyStyles("CaptureEditor-style", CaptureEditor.styles);
      this.editor = new CaptureEditor({ host, rpc: (method, payload) => this.rpc(method, payload), t: (s) => this.t(s), log: this.log, onClose: async () => { if (await this.editor.mayLeave()) this.closeEditorAndOverlay(); } });
    } else {
      this.editor.host = host;
    }
    try {
      const shown = await this.editor.open(path);
      if (this.editor.path === path) this.lastCapture = { kind: "screenshot", path };
      return shown;
    } catch (error) {
      // No empty editor over the whole screen: the tool is back, and the reason is shown there.
      if (this.editor.path === path) { this.editor.close(); this.renderContent(); }
      throw contractError("OPEN_FAILED", error?.message || "The screenshot could not be opened");
    }
  }

  closeEditorAndOverlay() {
    this.editor?.close();
    this.renderContent();
    this.finishOverlay();
  }

  showError(message) {
    this.shownError = String(message || "");
    const banner = typeof this.root?.querySelector === "function" ? this.root.querySelector(".screenshot-error") : null;
    if (!banner) return;
    banner.textContent = String(message || "");
    banner.style.display = message ? "block" : "none";
  }

  clearError() {
    this.showError("");
  }

  destroy() {
    this.savePersisted();
    this.releaseCommandBindings(this.root);
    for (const [, cleanup] of [...(this._commandBindings?.entries() || [])]) {
      cleanup();
    }
    this.model?.destroy?.();
    if (typeof window !== "undefined") {
      if (this._onPointerMove) window.removeEventListener("pointermove", this._onPointerMove);
      if (this._onPointerUp) window.removeEventListener("pointerup", this._onPointerUp);
      if (this._onKeyDown) window.removeEventListener("keydown", this._onKeyDown, true);
    }
    super.destroy();
  }
  // Glassmorphic styling following dynamic AppMageOS Matugen theme guidelines
  static styles = `${soundStyles}
.opt-row .sound-bar { margin-inline-start: auto; }
.opt-camera { display: grid; gap: 6px; padding: 0 12px 6px; }
.opt-camera[hidden] { display: none !important; }
.opt-camera select { min-block-size: 28px; border-radius: var(--os-radius-sm); border: 1px solid var(--os-border-color); background: var(--os-surface-2); color: var(--os-text-primary); font: inherit; font-size: var(--os-text-sm); max-inline-size: 26ch; }
.opt-silent { margin: 0; padding: 0 12px 6px; font-size: var(--os-text-sm); color: var(--os-text-secondary); }
.opt-silent[hidden] { display: none !important; }
  .os-screenshot-overlay {
    position: relative;
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    background: transparent;
    pointer-events: none;
    z-index: 100;
  }
  .os-screenshot-overlay[data-mode="window"] { pointer-events: auto; cursor: pointer; }

  .screenshot-dimmer {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: color-mix(in srgb, var(--os-scrim-color) 45%, transparent);
    pointer-events: auto;
    transition: background var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

  /* Selection box border and handles */
  .selection-box {
    position: absolute;
    box-sizing: border-box;
    pointer-events: auto;
    cursor: move;
    z-index: 10;
  }

  .selection-border {
    position: absolute;
    background-color: var(--bs-primary);
    box-shadow: 0 0 6px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
  }

  .border-top { top: -2px; left: -2px; right: -2px; height: 3px; }
  .border-bottom { bottom: -2px; left: -2px; right: -2px; height: 3px; }
  .border-left { left: -2px; top: -2px; bottom: -2px; width: 3px; }
  .border-right { right: -2px; top: -2px; bottom: -2px; width: 3px; }

  /* Drag Handles style */
  .handle {
    position: absolute;
    width: 12px;
    height: 12px;
    background: var(--os-on-color);
    border: 2.5px solid var(--bs-primary);
    border-radius: 50%;
    box-shadow: 0 1px 4px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);
    z-index: 11;
  }

  .handle:hover {
    transform: scale(1.3);
    background: var(--bs-primary);
    border-color: var(--os-on-color);
  }

  .handle-tl { top: -6px; left: -6px; cursor: nwse-resize; }
  .handle-tr { top: -6px; right: -6px; cursor: nesw-resize; }
  .handle-bl { bottom: -6px; left: -6px; cursor: nesw-resize; }
  .handle-br { bottom: -6px; right: -6px; cursor: nwse-resize; }

  .handle-t { top: -6px; left: calc(50% - 6px); cursor: ns-resize; }
  .handle-b { bottom: -6px; left: calc(50% - 6px); cursor: ns-resize; }
  .handle-l { top: calc(50% - 6px); left: -6px; cursor: ew-resize; }
  .handle-r { top: calc(50% - 6px); right: -6px; cursor: ew-resize; }

  .selection-label {
    position: absolute;
    bottom: -32px;
    left: 50%;
    transform: translateX(-50%);
    background: color-mix(in srgb, var(--os-scrim-color) 85%, transparent);
    backdrop-filter: blur(8px);
    border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    color: var(--os-on-color);
    padding: 3px 10px;
    font-size: var(--os-text-2xs);
    font-weight: 600;
    border-radius: var(--os-radius-sm);
    box-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);
    pointer-events: none;
    white-space: nowrap;
  }

  /* Window Highlight Mode */
  .window-highlight {
    position: absolute;
    box-sizing: border-box;
    border: 3px dashed var(--bs-primary);
    border-radius: var(--os-radius-md);
    box-shadow: 0 0 20px color-mix(in srgb, var(--os-shadow-color) 35%, transparent);
    z-index: 9;
    pointer-events: none;
    transition: all var(--os-motion-duration-slow) cubic-bezier(0.16, 1, 0.3, 1);
  }

  .screenshot-error {
    position: absolute;
    left: 50%;
    bottom: 160px;
    transform: translateX(-50%);
    max-width: min(560px, 90vw);
    padding: 10px 16px;
    border-radius: var(--os-radius-md);
    background: color-mix(in srgb, var(--os-danger) 70%, var(--os-scrim-color));
    color: var(--os-on-color);
    font-size: var(--os-text-sm);
    z-index: 103;
    pointer-events: none;
  }

  /* Shutter/Flash screen effect */
  .flash-overlay {
    position: absolute;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    background: var(--os-on-color);
    opacity: 0;
    pointer-events: none;
    display: none;
    z-index: 102;
  }

  /* Floating UI controller - Centered Bottom */
  .os-screenshot-menu-wrapper {
    position: absolute;
    bottom: 32px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 101;
    pointer-events: auto;
    opacity: 1;
    transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

  .os-screenshot-menu.two-rows {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 20px;
    background: color-mix(in srgb, var(--bs-body-bg) 78%, transparent) !important;
    backdrop-filter: blur(32px) saturate(145%);
    -webkit-backdrop-filter: blur(32px) saturate(145%);
    border: 1px solid var(--bs-border-color-translucent) !important;
    box-shadow: 0 24px 60px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
    border-radius: var(--os-radius-lg);
    min-width: 440px;
  }

  .menu-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    gap: 16px;
  }

  .menu-row-divider {
    height: 1px;
    background: var(--bs-border-color-translucent);
    width: 100%;
  }

  .menu-group {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .menu-divider {
    width: 1px;
    height: 20px;
    background: var(--bs-border-color-translucent);
  }

  .menu-btn {
    border: none;
    background: transparent;
    color: var(--bs-body-color);
    padding: 6px 12px;
    border-radius: var(--os-button-radius);
    font-size: var(--os-button-size);
    font-weight: var(--os-button-weight);
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 6px;
    transition: all var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
  }

  .menu-btn i {
    font-size: calc(var(--os-text-base) * 1.071);
  }

  .menu-btn:hover {
    background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
  }

  .menu-btn.active {
    background: var(--bs-primary);
    color: var(--os-on-color);
  }

  /* Slider switch styling */
  .switch-toggle {
    display: flex;
    align-items: center;
    gap: 10px;
    cursor: pointer;
    font-size: var(--os-text-sm);
    font-weight: 600;
    user-select: none;
    color: var(--bs-body-color);
  }

  .switch-toggle input {
    display: none;
  }

  .switch-slider {
    position: relative;
    width: 36px;
    height: 20px;
    background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    border-radius: var(--os-radius-pill);
    transition: background var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

  .switch-slider::before {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--os-on-color);
    box-shadow: 0 1px 3px color-mix(in srgb, var(--os-shadow-color) 35%, transparent);
    transition: transform var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
  }

  .switch-toggle input:checked + .switch-slider {
    background: var(--bs-primary);
  }

  .switch-toggle input:checked + .switch-slider::before {
    transform: translateX(16px);
  }

  .switch-label {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .close-btn {
    color: var(--bs-danger) !important;
    font-size: var(--os-button-size);
    padding: 6px 12px;
  }

  .close-btn:hover {
    background: color-mix(in srgb, var(--os-danger) 15%, transparent) !important;
  }

  /* Center Shutter Trigger */
  .capture-trigger {
    width: 46px;
    height: 46px;
    border-radius: 50%;
    border: 3.5px solid var(--os-on-color);
    background: transparent;
    cursor: pointer;
    display: grid;
    place-items: center;
    box-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 25%, transparent);
    transition: transform var(--os-motion-duration-base), background-color var(--os-motion-duration-base);
    padding: 0;
  }

  .capture-trigger:hover {
    transform: scale(1.08);
  }

  .capture-trigger:active {
    transform: scale(0.92);
  }

  .trigger-inner {
    border-radius: 50%;
    transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

  .capture-trigger.screenshot-mode .trigger-inner {
    width: 32px;
    height: 32px;
    background: var(--os-on-color);
  }

  .capture-trigger.screencast-mode .trigger-inner {
    width: 20px;
    height: 20px;
    background: var(--os-danger);
    border-radius: var(--os-radius-xs);
  }
  `;
}

export default ScreenshotTool;
