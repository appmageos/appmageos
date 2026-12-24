import { DesktopComponentBase, escapeHtml } from "@appmage/app-sdk";
import { PdfRibbonBar } from "./PdfRibbonBar.js";

export class PdfEngineAdapter extends DesktopComponentBase {
  static styles = `
    .oof-pdf-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: relative;
      background: var(--os-surface-0, var(--bs-body-bg, #0f0f14));
      font-family: var(--os-font-sans, system-ui, -apple-system, sans-serif);
    }
    .oof-pdf-body {
      flex: 1 1 auto;
      min-block-size: 0;
      display: flex;
      overflow: hidden;
      position: relative;
    }
    .oof-pdf-sidebar {
      width: 190px;
      background: var(--os-surface-1, var(--bs-tertiary-bg, #181822));
      border-right: 1px solid var(--os-border-color, rgba(128,128,128,0.2));
      overflow-y: auto;
      display: none;
      flex-direction: column;
      align-items: center;
      padding: 12px 8px;
      gap: 12px;
      flex-shrink: 0;
      scroll-behavior: smooth;
    }
    .oof-pdf-sidebar.open {
      display: flex;
    }
    .oof-pdf-thumb-card {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 5px;
      cursor: pointer;
      padding: 6px;
      border-radius: var(--os-card-radius);
      border: 2px solid transparent;
      transition: all var(--os-motion-duration-fast);
      width: 160px;
    }
    .oof-pdf-thumb-card:hover {
      background: var(--os-hover-bg, rgba(128,128,128,0.15));
    }
    .oof-pdf-thumb-card.active {
      border-color: var(--os-accent, #3b82f6);
      background: var(--os-active-bg, rgba(59,130,246,0.18));
    }
    .oof-pdf-thumb-canvas {
      box-shadow: var(--os-shadow-sm, 0 2px 8px rgba(0,0,0,0.35));
      background: var(--os-on-color);
      max-width: 146px;
      border-radius: 2px;
    }
    .oof-pdf-thumb-placeholder {
      width: 146px;
      height: 90px;
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      border-radius: 2px;
      border: 1px dashed color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }
    .oof-pdf-thumb-label {
      font-size: var(--os-text-xs, 11px);
      color: var(--os-text-secondary, var(--bs-secondary-color, #94a3b8));
      font-weight: 500;
    }
    .oof-pdf-canvas-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      position: relative;
      overflow-y: auto;
      overflow-x: auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 24px;
      gap: 24px;
      background: #525659;
      scroll-behavior: smooth;
    }
    .oof-pdf-canvas-wrap.dual-layout {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 24px;
      align-items: start;
      justify-items: center;
      padding: 24px;
    }
    .oof-pdf-page-container {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 24px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
      background: var(--os-on-color);
      border-radius: 2px;
      transition: outline var(--os-motion-duration-base);
      flex-shrink: 0;
      overflow: hidden;
    }
    .oof-pdf-page-container.match-highlight {
      outline: 4px solid var(--os-warning);
      animation: oof-pulse 1.5s var(--os-motion-easing-standard);
    }
    @keyframes oof-pulse {
      0%, 100% { outline-color: var(--os-warning); }
      50% { outline-color: var(--os-danger); }
    }
    .oof-pdf-page-canvas {
      display: block;
      background: var(--os-on-color);
    }
    .oof-pdf-search-layer {
      position: absolute;
      left: 0;
      top: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 15;
    }
    .oof-pdf-match-rect {
      position: absolute;
      background: rgba(254, 240, 138, 0.55);
      border: 1px solid color-mix(in srgb, var(--os-warning) 80%, transparent);
      border-radius: 2px;
      mix-blend-mode: multiply;
      pointer-events: auto;
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
    }
    .oof-pdf-match-rect.current-match {
      background: rgba(251, 146, 60, 0.7) !important;
      border: 2px solid #ea580c !important;
      box-shadow: 0 0 10px rgba(234, 88, 12, 0.8);
      z-index: 20;
    }
    .oof-pdf-annotation-canvas {
      position: absolute;
      left: 0;
      top: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      cursor: default;
    }
    .oof-pdf-annotation-canvas.active-draw {
      pointer-events: auto;
      cursor: crosshair;
    }
    .oof-pdf-note-pin {
      position: absolute;
      z-index: 20;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      background: var(--os-warning);
      color: #713f12;
      border-radius: 50%;
      font-size: var(--os-text-base);
      box-shadow: 0 3px 10px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);
      border: 2px solid var(--os-on-color);
      transform: translate(-50%, -50%);
      transition: transform var(--os-motion-duration-fast);
    }
    .oof-pdf-note-pin:hover {
      transform: translate(-50%, -50%) scale(1.15);
    }
    .oof-pdf-note-card {
      position: absolute;
      z-index: 30;
      background: #fef08a;
      color: #713f12;
      border: 1px solid var(--os-warning);
      border-radius: var(--os-card-radius);
      padding: 8px 10px;
      font-size: var(--os-text-xs);
      box-shadow: 0 4px 16px color-mix(in srgb, var(--os-shadow-color) 35%, transparent);
      width: 220px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      transform: translate(12px, 12px);
    }
    .oof-pdf-note-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-weight: 600;
      font-size: var(--os-text-2xs);
      border-bottom: 1px solid color-mix(in srgb, var(--os-warning) 40%, transparent);
      padding-bottom: 3px;
    }
    .oof-pdf-note-textarea {
      background: transparent;
      border: none;
      outline: none;
      resize: vertical;
      min-height: 48px;
      color: #713f12;
      font-family: inherit;
      font-size: var(--os-text-xs);
    }
    .oof-pdf-note-del {
      background: transparent;
      border: none;
      cursor: pointer;
      color: #991b1b;
      padding: 0 2px;
      font-weight: bold;
    }
  `;

  constructor(session, shellApp) {
    super(shellApp);
    this.session = session;
    this._disposed = false;
    this.shellApp = shellApp;
    this.instanceId = `pdf-${session?.id || Math.random().toString(36).slice(2, 8)}`;
    this.container = null;
    this.pdfDoc = null;
    this.currentPage = 1;
    this.scale = 1.2;
    this.rotation = 0;
    this.layoutMode = "single"; // "single" | "dual"
    this.showSidebar = false;
    this.fitMode = "width"; // "width" | "page" | "custom"
    this.annotationMode = "none"; // "none" | "highlight" | "note" | "draw"
    
    // Notes & Drawings
    this.notes = []; // array of { id, page, xPct, yPct, text }
    this.drawings = new Map(); // pageNum -> array of { path, color, width }
    
    // Find State
    this.searchTerm = "";
    this.matches = []; // array of { id, page, element, text }
    this.matchIndex = 0;

    // Performance & Scoped Lifecycle controls
    this.pageRenderTasks = new Map(); // pageNum -> RenderTask
    this.renderedPages = new Set();
    this.pageObserver = null;
    this.scrollObserver = null;
    this.resizeObserver = null;
    this.thumbCancelToken = { cancelled: false };

    this.vendor = null;
    this.ribbonBar = new PdfRibbonBar(this);
    this.loadPersistedSettings();
  }

  get storageKey() {
    const p = this.session?.path || "default";
    return `oof-pdf-data-${encodeURIComponent(p)}`;
  }

  loadPersistedSettings() {
    try {
      const globalPref = JSON.parse(localStorage.getItem("oof-pdf-preferences") || "{}");
      if (globalPref.scale) this.scale = globalPref.scale;
      if (globalPref.fitMode) this.fitMode = globalPref.fitMode;
      if (globalPref.layoutMode) this.layoutMode = globalPref.layoutMode;
      if (typeof globalPref.showSidebar === "boolean") this.showSidebar = globalPref.showSidebar;

      const docData = JSON.parse(localStorage.getItem(this.storageKey) || "{}");
      if (docData.rotation) this.rotation = docData.rotation;
      if (Array.isArray(docData.notes)) this.notes = docData.notes;
    } catch {}
  }

  savePersistedSettings() {
    try {
      const globalPref = {
        scale: this.scale,
        fitMode: this.fitMode,
        layoutMode: this.layoutMode,
        showSidebar: this.showSidebar
      };
      localStorage.setItem("oof-pdf-preferences", JSON.stringify(globalPref));

      const docData = {
        rotation: this.rotation,
        notes: this.notes
      };
      localStorage.setItem(this.storageKey, JSON.stringify(docData));
    } catch {}
  }

  loadVendor() { return import(new URL("../../vendor/entry-pdf.js", import.meta.url).href); }

  async mount(containerElement) {
    if (this._disposed) return;
    this.container = containerElement;
    this.applyStyles("PdfEngineAdapter-style", this.constructor.styles);

    const root = this.el("div", "oof-pdf-root");

    // 1. Mount unified multi-row ribbon
    const ribbonEl = this.ribbonBar.render();
    root.append(ribbonEl);

    // 2. Body containing sidebar thumbnails + canvas viewport
    const body = this.el("div", "oof-pdf-body");

    this.sidebar = this.el("div", `oof-pdf-sidebar ${this.showSidebar ? "open" : ""}`);
    body.append(this.sidebar);

    this.canvasWrapper = this.el("div", "oof-pdf-canvas-wrap");
    body.append(this.canvasWrapper);

    root.append(body);
    this.container.replaceChildren(root);

    // Dynamically load bundled PDF.js vendor module
    if (!this.vendor) {
      const vendor = await this.loadVendor();
      if (this._disposed) return;
      this.vendor = vendor;
      if (this.vendor?.pdfjsLib) {
        this.vendor.pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../../vendor/pdf.worker.mjs", import.meta.url).href;
      }
    }

    this.setupResizeObserver();
  }

  setupResizeObserver() {
    if (!this.canvasWrapper) return;
    this.resizeObserver = new ResizeObserver(() => {
      if (this._disposed || !this.canvasWrapper || this.canvasWrapper.clientWidth === 0 || this.canvasWrapper.clientHeight === 0) return;
      clearTimeout(this._resizeTimer);
      this._resizeTimer = setTimeout(() => {
        if (!this._disposed && this.canvasWrapper && this.canvasWrapper.clientWidth > 0) {
          if (this.fitMode === "width") {
            this.fitWidth(false);
          } else if (this.fitMode === "page") {
            this.fitPage(false);
          }
        }
      }, 100);
    });
    this.resizeObserver.observe(this.canvasWrapper);
  }

  async onActivate() {
    if (!this.pdfDoc) return;
    if (this.fitMode === "width") {
      await this.fitWidth();
    } else if (this.fitMode === "page") {
      await this.fitPage();
    } else {
      await this.renderAllPages();
    }
  }

  async createNew() {
    this.canvasWrapper.innerHTML = `<div style="color:var(--os-on-color);margin-top:40px;font-size:var(--os-text-base);">${this.t("No PDF loaded. Open a PDF document to begin reading.")}</div>`;
  }

  async openFile({ base64 }) { return this.open(base64); }

  async open(serializedData) {
    if (!this.vendor || !this.canvasWrapper) return;
    const { pdfjsLib } = this.vendor;

    this.thumbCancelToken.cancelled = true;
    this.cancelAllRenderTasks();

    try {
      let loadingTask;
      let rawBase64 = "";

      if (typeof serializedData === "string" && serializedData.length > 0 && !serializedData.startsWith("/")) {
        rawBase64 = (serializedData.includes(",") ? serializedData.split(",")[1] : serializedData).replace(/[\r\n\s]/g, "");
      } else if (this.session.path) {
        const fileContent = await this.shellApp.readDocumentFile(this.session.path, "base64");
        rawBase64 = (fileContent || "").replace(/[\r\n\s]/g, "");
      }

      if (rawBase64) {
        const binaryStr = atob(rawBase64);
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        loadingTask = pdfjsLib.getDocument({ data: bytes.buffer });
      } else if (this.session.path) {
        loadingTask = pdfjsLib.getDocument(this.session.path);
      } else {
        await this.createNew();
        return;
      }

      this.pdfDoc = await loadingTask.promise;
      this.ribbonBar.updateUIState();

      if (this.fitMode === "width") {
        await this.fitWidth();
      } else if (this.fitMode === "page") {
        await this.fitPage();
      } else {
        await this.renderAllPages();
      }

      if (this.showSidebar) {
        this.renderThumbnailsProgressive();
      }
    } catch (err) {
      this.log.error("PDF.js failed to open document:", err);
      this.canvasWrapper.innerHTML = `<div style="color:var(--bs-danger, #ef4444);margin-top:40px;">Failed to render PDF: ${escapeHtml(err.message)}</div>`;
    }
  }

  async getBasePageDimensions(pageNum = 1) {
    if (!this.pdfDoc) return { width: 612, height: 792 };
    try {
      const page = await this.pdfDoc.getPage(pageNum);
      const unscaledVp = page.getViewport({ scale: 1.0, rotation: this.rotation });
      return { width: unscaledVp.width, height: unscaledVp.height };
    } catch {
      return { width: 612, height: 792 };
    }
  }

  cancelAllRenderTasks() {
    for (const [p, task] of this.pageRenderTasks.entries()) {
      try { task.cancel(); } catch {}
    }
    this.pageRenderTasks.clear();
    this.renderedPages.clear();
  }

  // ==========================================
  // SCOPED VIRTUALIZED PAGE RENDERING
  // ==========================================
  async renderAllPages() {
    if (!this.pdfDoc || !this.canvasWrapper) return;
    this.cancelAllRenderTasks();
    this.canvasWrapper.replaceChildren();

    if (this.layoutMode === "dual") {
      this.canvasWrapper.classList.add("dual-layout");
    } else {
      this.canvasWrapper.classList.remove("dual-layout");
    }

    const firstPageDims = await this.getBasePageDimensions(1);
    const scaledW = Math.round(firstPageDims.width * this.scale);
    const scaledH = Math.round(firstPageDims.height * this.scale);

    // Setup viewport intersection observer for on-demand non-blocking rendering
    if (this.pageObserver) {
      this.pageObserver.disconnect();
    }

    this.pageObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        const pageNum = parseInt(entry.target.dataset.pageNumber, 10);
        if (entry.isIntersecting && !this.renderedPages.has(pageNum)) {
          this.renderPageCanvas(pageNum);
        }
      });
    }, {
      root: this.canvasWrapper,
      rootMargin: "600px 0px 600px 0px"
    });

    // 1. Build instant lightweight page placeholder containers scoped to this instance
    for (let p = 1; p <= this.pdfDoc.numPages; p++) {
      const pageContainer = this.el("div", "oof-pdf-page-container");
      pageContainer.dataset.pageNumber = String(p);
      pageContainer.style.width = `${scaledW}px`;
      pageContainer.style.height = `${scaledH}px`;

      this.canvasWrapper.appendChild(pageContainer);
      this.pageObserver.observe(pageContainer);
    }

    // 2. Render initial visible page window immediately
    const cur = this.currentPage || 1;
    const initialPages = [cur, cur - 1, cur + 1, cur + 2].filter(p => p >= 1 && p <= this.pdfDoc.numPages);
    for (const p of initialPages) {
      this.renderPageCanvas(p);
    }

    this.setupScrollPageTracker();
    this.ribbonBar.updateUIState();
  }

  async renderPageCanvas(p) {
    if (!this.pdfDoc || this.renderedPages.has(p) || !this.canvasWrapper) return;
    const pageContainer = this.canvasWrapper.querySelector(`.oof-pdf-page-container[data-page-number="${p}"]`);
    if (!pageContainer) return;

    this.renderedPages.add(p);

    try {
      const page = await this.pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale: this.scale, rotation: this.rotation });

      pageContainer.style.width = `${viewport.width}px`;
      pageContainer.style.height = `${viewport.height}px`;

      let canvas = pageContainer.querySelector(".oof-pdf-page-canvas");
      if (!canvas) {
        canvas = document.createElement("canvas");
        canvas.className = "oof-pdf-page-canvas";
        pageContainer.appendChild(canvas);
      }
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;

      let annotCanvas = pageContainer.querySelector(".oof-pdf-annotation-canvas");
      if (!annotCanvas) {
        annotCanvas = document.createElement("canvas");
        annotCanvas.className = `oof-pdf-annotation-canvas ${this.annotationMode === "draw" || this.annotationMode === "highlight" ? "active-draw" : ""}`;
        this.bindAnnotationEvents(annotCanvas, p, pageContainer);
        pageContainer.appendChild(annotCanvas);
      }
      annotCanvas.width = Math.floor(viewport.width);
      annotCanvas.height = Math.floor(viewport.height);
      annotCanvas.style.width = `${viewport.width}px`;
      annotCanvas.style.height = `${viewport.height}px`;

      // Render persisted notes
      const pageNotes = this.notes.filter(n => n.page === p);
      pageNotes.forEach(note => this.renderNoteOnPage(note, pageContainer));

      const renderContext = {
        canvasContext: canvas.getContext("2d"),
        viewport
      };

      const renderTask = page.render(renderContext);
      this.pageRenderTasks.set(p, renderTask);
      await renderTask.promise;
      this.pageRenderTasks.delete(p);
    } catch (err) {
      this.renderedPages.delete(p);
      if (err?.name !== "RenderingCancelledException") {
        this.log.warn(`Page ${p} render failed:`, err);
      }
    }
  }

  setupScrollPageTracker() {
    if (!this.canvasWrapper) return;
    if (this.scrollObserver) {
      this.scrollObserver.disconnect();
    }

    this.scrollObserver = new IntersectionObserver((entries) => {
      const visible = entries.filter(e => e.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio);
      if (visible.length > 0) {
        const pageNum = parseInt(visible[0].target.dataset.pageNumber, 10);
        if (pageNum && pageNum !== this.currentPage) {
          this.currentPage = pageNum;
          this.updateThumbnailSelection();
          this.ribbonBar.updateUIState();
        }
      }
    }, {
      root: this.canvasWrapper,
      threshold: [0.2, 0.6]
    });

    this.canvasWrapper.querySelectorAll(".oof-pdf-page-container").forEach(el => {
      this.scrollObserver.observe(el);
    });
  }

  renderNoteOnPage(note, pageContainer) {
    if (pageContainer.querySelector(`.oof-pdf-note-pin[data-note-id="${note.id}"]`)) return;

    const pin = this.el("div", "oof-pdf-note-pin", "📌");
    pin.dataset.noteId = note.id;
    pin.style.left = `${note.xPct * 100}%`;
    pin.style.top = `${note.yPct * 100}%`;

    let card = null;

    pin.addEventListener("click", (e) => {
      e.stopPropagation();
      if (card) {
        card.remove();
        card = null;
        return;
      }
      card = this.el("div", "oof-pdf-note-card");
      card.style.left = `${note.xPct * 100}%`;
      card.style.top = `${note.yPct * 100}%`;

      const header = this.el("div", "oof-pdf-note-header");
      header.append(this.el("span", "", "Sticky Note"));
      const delBtn = this.el("button", "oof-pdf-note-del", "✕");
      delBtn.title = (globalThis.translationManager?.t("Delete Note") ?? "Delete Note");
      delBtn.addEventListener("click", (delEv) => {
        delEv.stopPropagation();
        this.notes = this.notes.filter(n => n.id !== note.id);
        this.savePersistedSettings();
        pin.remove();
        card.remove();
      });
      header.append(delBtn);

      const textarea = this.el("textarea", "oof-pdf-note-textarea");
      textarea.value = note.text || "";
      textarea.placeholder = (globalThis.translationManager?.t("Type note comment...") ?? "Type note comment...");
      textarea.addEventListener("input", () => {
        note.text = textarea.value;
        this.savePersistedSettings();
      });

      card.append(header, textarea);
      pageContainer.appendChild(card);
      textarea.focus();
    });

    pageContainer.appendChild(pin);
  }

  bindAnnotationEvents(canvas, pageNum, pageContainer) {
    let isDrawing = false;
    const ctx = canvas.getContext("2d");

    // Click handler for Sticky Notes
    pageContainer.addEventListener("click", (e) => {
      if (this.annotationMode !== "note") return;
      if (e.target.closest(".oof-pdf-note-pin") || e.target.closest(".oof-pdf-note-card")) return;

      const rect = pageContainer.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const clickY = e.clientY - rect.top;
      const xPct = Math.max(0, Math.min(1, clickX / rect.width));
      const yPct = Math.max(0, Math.min(1, clickY / rect.height));

      const newNote = {
        id: crypto.randomUUID(),
        page: pageNum,
        xPct,
        yPct,
        text: "Note: Add your comment here..."
      };

      this.notes.push(newNote);
      this.savePersistedSettings();
      this.renderNoteOnPage(newNote, pageContainer);
      this.setAnnotationMode("none");
    });

    // Drawing handler for Pen / Highlighter
    canvas.addEventListener("mousedown", (e) => {
      if (this.annotationMode !== "draw" && this.annotationMode !== "highlight") return;

      isDrawing = true;
      const rect = canvas.getBoundingClientRect();
      ctx.beginPath();
      ctx.moveTo(e.clientX - rect.left, e.clientY - rect.top);

      if (this.annotationMode === "highlight") {
        ctx.strokeStyle = "rgba(253, 224, 71, 0.4)";
        ctx.lineWidth = 18;
        ctx.lineCap = "square";
      } else {
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 2.5;
        ctx.lineCap = "round";
      }
    });

    canvas.addEventListener("mousemove", (e) => {
      if (!isDrawing) return;
      const rect = canvas.getBoundingClientRect();
      ctx.lineTo(e.clientX - rect.left, e.clientY - rect.top);
      ctx.stroke();
    });

    canvas.addEventListener("mouseup", () => {
      if (isDrawing) {
        isDrawing = false;
        ctx.closePath();
        this.savePersistedSettings();
      }
    });
  }

  // ==========================================
  // SCOPED PROGRESSIVE THUMBNAILS
  // ==========================================
  async renderThumbnailsProgressive() {
    if (!this.pdfDoc || !this.sidebar) return;
    this.thumbCancelToken.cancelled = true;
    const token = { cancelled: false };
    this.thumbCancelToken = token;

    this.sidebar.replaceChildren();

    // 1. Instantly create all thumbnail card placeholders scoped to this.sidebar
    for (let p = 1; p <= this.pdfDoc.numPages; p++) {
      const card = this.el("div", `oof-pdf-thumb-card ${p === this.currentPage ? "active" : ""}`);
      card.dataset.thumbPage = String(p);
      const placeholder = this.el("div", "oof-pdf-thumb-placeholder");
      card.appendChild(placeholder);
      const label = this.el("div", "oof-pdf-thumb-label", `Page ${p}`);
      card.appendChild(label);

      card.addEventListener("click", () => {
        this.goToPage(p);
      });

      this.sidebar.appendChild(card);
    }

    // 2. Progressively render thumbnails in background yielding to main thread
    for (let p = 1; p <= this.pdfDoc.numPages; p++) {
      if (token.cancelled) return;
      await this.renderSingleThumbnail(p);
      await new Promise(resolve => setTimeout(resolve, 16));
    }
  }

  async renderSingleThumbnail(p) {
    if (!this.pdfDoc || !this.sidebar) return;
    const card = this.sidebar.querySelector(`.oof-pdf-thumb-card[data-thumb-page="${p}"]`);
    if (!card || card.querySelector(".oof-pdf-thumb-canvas")) return;

    try {
      const page = await this.pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale: 0.18, rotation: this.rotation });

      const thumbCanvas = document.createElement("canvas");
      thumbCanvas.className = "oof-pdf-thumb-canvas";
      thumbCanvas.height = viewport.height;
      thumbCanvas.width = viewport.width;

      const renderContext = {
        canvasContext: thumbCanvas.getContext("2d"),
        viewport
      };

      await page.render(renderContext).promise;

      const placeholder = card.querySelector(".oof-pdf-thumb-placeholder");
      if (placeholder) placeholder.remove();
      card.prepend(thumbCanvas);
    } catch {}
  }

  goToPage(pageNum) {
    if (!this.pdfDoc || !this.canvasWrapper) return;
    this.currentPage = Math.max(1, Math.min(this.pdfDoc.numPages, pageNum));
    const targetEl = this.canvasWrapper.querySelector(`.oof-pdf-page-container[data-page-number="${this.currentPage}"]`);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    this.renderPageCanvas(this.currentPage);
    this.updateThumbnailSelection();
    this.ribbonBar.updateUIState();
  }

  updateThumbnailSelection() {
    if (!this.sidebar) return;
    const cards = this.sidebar.querySelectorAll(".oof-pdf-thumb-card");
    cards.forEach((c) => {
      const p = parseInt(c.dataset.thumbPage, 10);
      const isCurrent = (p === this.currentPage);
      c.classList.toggle("active", isCurrent);
      if (isCurrent && this.showSidebar) {
        c.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
  }

  prevPage() {
    if (this.currentPage > 1) {
      this.goToPage(this.currentPage - 1);
    }
  }

  nextPage() {
    if (this.pdfDoc && this.currentPage < this.pdfDoc.numPages) {
      this.goToPage(this.currentPage + 1);
    }
  }

  adjustZoom(delta) {
    this.fitMode = "custom";
    this.scale = Math.max(0.25, Math.min(3.5, Math.round((this.scale + delta) * 100) / 100));
    this.savePersistedSettings();
    this.renderAllPages();
  }

  async fitWidth(triggerRender = true) {
    if (!this.canvasWrapper || !this.pdfDoc) return;
    this.fitMode = "width";
    const dims = await this.getBasePageDimensions(this.currentPage || 1);
    const isDual = this.layoutMode === "dual";
    const padding = isDual ? 96 : 64;
    const availWidth = Math.max(280, this.canvasWrapper.clientWidth - padding);
    const targetWidth = isDual ? Math.floor(availWidth / 2) : availWidth;
    this.scale = Math.max(0.25, Math.min(3.5, Math.round((targetWidth / dims.width) * 100) / 100));
    this.savePersistedSettings();
    if (triggerRender) {
      await this.renderAllPages();
    }
  }

  async fitPage(triggerRender = true) {
    if (!this.canvasWrapper || !this.pdfDoc) return;
    this.fitMode = "page";
    const dims = await this.getBasePageDimensions(this.currentPage || 1);
    const padding = 64;
    const availHeight = Math.max(280, this.canvasWrapper.clientHeight - padding);
    this.scale = Math.max(0.25, Math.min(3.5, Math.round((availHeight / dims.height) * 100) / 100));
    this.savePersistedSettings();
    if (triggerRender) {
      await this.renderAllPages();
    }
  }

  async toggleThumbnails() {
    this.showSidebar = !this.showSidebar;
    this.savePersistedSettings();
    if (this.sidebar) {
      this.sidebar.classList.toggle("open", this.showSidebar);
      if (this.showSidebar && this.sidebar.children.length === 0) {
        this.renderThumbnailsProgressive();
      } else if (this.showSidebar) {
        this.updateThumbnailSelection();
      }
    }
    this.ribbonBar.updateUIState();

    if (this.fitMode === "width") {
      await this.fitWidth();
    } else if (this.fitMode === "page") {
      await this.fitPage();
    }
  }

  async rotate(deg) {
    this.rotation = (this.rotation + deg + 360) % 360;
    this.savePersistedSettings();
    if (this.fitMode === "width") {
      await this.fitWidth();
    } else if (this.fitMode === "page") {
      await this.fitPage();
    } else {
      await this.renderAllPages();
    }
    if (this.showSidebar) {
      this.renderThumbnailsProgressive();
    }
  }

  async setPageLayout(layout) {
    this.layoutMode = layout; // "single" | "dual"
    this.savePersistedSettings();
    if (this.layoutMode === "dual" || this.fitMode === "width") {
      await this.fitWidth();
    } else {
      await this.renderAllPages();
    }
  }

  setAnnotationMode(mode) {
    this.annotationMode = this.annotationMode === mode ? "none" : mode;
    const annotCanvases = this.canvasWrapper?.querySelectorAll(".oof-pdf-annotation-canvas");
    annotCanvases?.forEach(c => {
      if (this.annotationMode === "draw" || this.annotationMode === "highlight") {
        c.classList.add("active-draw");
      } else {
        c.classList.remove("active-draw");
      }
    });
    this.ribbonBar.updateUIState();
  }

  clearAnnotations() {
    this.notes = [];
    this.savePersistedSettings();
    this.renderAllPages();
  }

  // ==========================================
  // SCOPED FIND & HIGHLIGHT IMPLEMENTATION
  // ==========================================
  clearSearchHighlights() {
    if (!this.canvasWrapper) return;
    const oldLayers = this.canvasWrapper.querySelectorAll(".oof-pdf-search-layer");
    oldLayers.forEach(l => l.remove());
  }

  async search(term) {
    this.searchTerm = (term || "").trim();
    this.matches = [];
    this.matchIndex = 0;
    this.clearSearchHighlights();

    if (!this.searchTerm || !this.pdfDoc || !this.canvasWrapper) {
      this.ribbonBar.updateSearchCount(0, 0);
      return;
    }

    const lowerTerm = this.searchTerm.toLowerCase();

    for (let p = 1; p <= this.pdfDoc.numPages; p++) {
      const page = await this.pdfDoc.getPage(p);
      const textContent = await page.getTextContent();
      const viewport = page.getViewport({ scale: this.scale, rotation: this.rotation });
      const pageEl = this.canvasWrapper.querySelector(`.oof-pdf-page-container[data-page-number="${p}"]`);
      if (!pageEl) continue;

      let layer = pageEl.querySelector(".oof-pdf-search-layer");
      if (!layer) {
        layer = this.el("div", "oof-pdf-search-layer");
        pageEl.appendChild(layer);
      }

      for (const item of textContent.items) {
        const str = item.str || "";
        const lowerStr = str.toLowerCase();
        let startIdx = 0;

        while ((startIdx = lowerStr.indexOf(lowerTerm, startIdx)) !== -1) {
          const [scaleX, skewY, skewX, scaleY, tx, ty] = item.transform;
          const fontHeight = Math.sqrt(scaleY * scaleY + skewY * skewY) || 12;
          const charWidth = (item.width || (str.length * 7)) / (str.length || 1);

          const matchStartX = tx + (startIdx * charWidth);
          const matchWidth = this.searchTerm.length * charWidth;

          const pdfRect = [matchStartX, ty, matchStartX + matchWidth, ty + fontHeight];
          const viewRect = viewport.convertToViewportRectangle(pdfRect);

          const x = Math.min(viewRect[0], viewRect[2]);
          const y = Math.min(viewRect[1], viewRect[3]);
          const w = Math.max(8, Math.abs(viewRect[2] - viewRect[0]));
          const h = Math.max(6, Math.abs(viewRect[3] - viewRect[1]));

          const matchId = `match-${this.matches.length}`;
          const matchRect = this.el("div", "oof-pdf-match-rect");
          matchRect.id = matchId;
          matchRect.style.left = `${x}px`;
          matchRect.style.top = `${y}px`;
          matchRect.style.width = `${w}px`;
          matchRect.style.height = `${h}px`;

          const matchIdxCapture = this.matches.length;
          matchRect.addEventListener("click", (e) => {
            e.stopPropagation();
            this.matchIndex = matchIdxCapture;
            this.highlightCurrentMatch(this.matchIndex);
          });

          layer.appendChild(matchRect);
          this.matches.push({
            id: matchId,
            page: p,
            element: matchRect,
            text: str.substr(startIdx, this.searchTerm.length)
          });
          startIdx += Math.max(1, this.searchTerm.length);
        }
      }
    }

    this.ribbonBar.updateSearchCount(this.matches.length > 0 ? 1 : 0, this.matches.length);

    if (this.matches.length > 0) {
      this.highlightCurrentMatch(0);
    }
  }

  findNextMatch(direction = 1) {
    if (this.matches.length === 0) return;
    this.matchIndex = (this.matchIndex + direction + this.matches.length) % this.matches.length;
    this.highlightCurrentMatch(this.matchIndex);
  }

  highlightCurrentMatch(index) {
    const match = this.matches[index];
    if (!match) return;

    this.ribbonBar.updateSearchCount(index + 1, this.matches.length);

    if (this.canvasWrapper) {
      this.canvasWrapper.querySelectorAll(".oof-pdf-match-rect.current-match").forEach(el => {
        el.classList.remove("current-match");
      });
    }

    if (match.element) {
      match.element.classList.add("current-match");
      match.element.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    }

    this.goToPage(match.page);
  }

  destroy() {
    this._disposed = true;
    clearTimeout(this._resizeTimer);
    this._resizeTimer = null;
    this.thumbCancelToken.cancelled = true;
    this.cancelAllRenderTasks();
    if (this.pageObserver) {
      this.pageObserver.disconnect();
      this.pageObserver = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.scrollObserver) {
      this.scrollObserver.disconnect();
      this.scrollObserver = null;
    }
    this.pdfDoc = null;
  }
}
