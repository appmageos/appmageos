import { DesktopComponentBase, contractError, loadPdfEngine } from "@appmage/app-sdk";
import { PdfRibbonBar } from "./PdfRibbonBar.js";
import { PdfMarks, lockOf } from "./PdfMarks.js";
import { PdfMarkTools } from "./PdfMarkTools.js";
import { findText, quadsOf, rectOf, textIn } from "./PdfText.js";
import { PdfPresentation } from "./PdfPresentation.js";

const PRINT_DPI = 200;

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
    
    this.documentVersion = 0;
    this.saveAsOnly = null;
    this.lock = null; // "signed" | "protected"
    this.marks = null;
    this.markTools = new PdfMarkTools(this);
    
    // Find State
    this.searchTerm = "";
    this.matches = []; // { page, elements, text, around }
    this.matchIndex = 0;

    // Performance & Scoped Lifecycle controls
    this.pageRenderTasks = new Map(); // pageNum -> RenderTask
    this.renderedPages = new Set();
    this.pageObserver = null;
    this.scrollObserver = null;
    this.resizeObserver = null;
    this.thumbCancelToken = { cancelled: false };

    this.vendor = null;
    this.presentation = new PdfPresentation(this);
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
      this.docData = docData;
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

      localStorage.setItem(this.storageKey, JSON.stringify({ ...this.docData, rotation: this.rotation }));
    } catch {}
  }

  async loadVendor() { return { pdfjsLib: await loadPdfEngine() }; }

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
    }

    this.setupResizeObserver();
    this._onKey ||= (event) => this.handleKey(event);
    document.addEventListener("keydown", this._onKey);
  }

  /** Page keys turn pages wherever the focus is, also when it is on a button; F5 presents. */
  handleKey(event) {
    if (event.defaultPrevented || !this.pdfDoc || !this.presentation.on && !this.container?.getClientRects().length) return;
    if (this.presentation.key(event)) return event.preventDefault();
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.target?.closest?.("input, textarea, [contenteditable='true'], dialog, .modal")) return;
    if (event.key === "PageDown") this.scrollInPage(1) || this.nextPage();
    else if (event.key === "PageUp") this.scrollInPage(-1) || this.prevPage();
    else return;
    event.preventDefault();
  }

  /** Goes on inside a page that is taller than the window; false at its end, where the page turns. */
  scrollInPage(direction) {
    const page = this.canvasWrapper?.querySelector(`.oof-pdf-page-container[data-page-number="${this.currentPage}"]`)?.getBoundingClientRect();
    if (!page) return false;
    const view = this.canvasWrapper.getBoundingClientRect();
    const hidden = direction > 0 ? page.bottom - view.bottom : view.top - page.top;
    if (hidden <= 2 || page.bottom <= view.top || page.top >= view.bottom) return false;
    this.canvasWrapper.scrollBy({ top: direction * Math.min(hidden, view.height * 0.9) });
    return true;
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

  /** Opens a file's bytes. Throws a coded error instead of showing anything that is not in the file. */
  async openFile({ bytes }) {
    const { pdfjsLib } = this.vendor;
    this.thumbCancelToken.cancelled = true;
    this.cancelAllRenderTasks();
    const lookedAt = bytes.slice();
    try {
      this.loading = pdfjsLib.getDocument({ data: bytes.slice() });   // the engine takes the memory it gets
      this.pdfDoc = await this.loading.promise;
      this.lock = await lockOf(this.pdfDoc, lookedAt);
    } catch (error) {
      if (this._disposed) return;
      this.log.warn("A PDF could not be opened", { name: error?.name, message: error?.message });
      throw contractError(error?.name === "PasswordException" ? "DOCUMENT_ENCRYPTED" : "DOCUMENT_DAMAGED", "The PDF could not be read");
    }
    if (this._disposed) return;
    this.saveAsOnly = this.lock === "signed" ? "signed" : null;
    this.marks = new PdfMarks({ pdf: this.pdfDoc, pdfjs: pdfjsLib, author: await this.shellApp.personName?.(), changed: pages => this._marksChanged(pages) });
    this.ribbonBar.updateUIState();
    await this._keepOldNotes();

    if (this.fitMode === "width") await this.fitWidth();
    else if (this.fitMode === "page") await this.fitPage();
    else await this.renderAllPages();
    if (this.showSidebar) this.renderThumbnailsProgressive();
  }

  /** Notes an earlier version kept only on this computer go into the PDF, where every program finds them. They stay unsaved until the person saves. */
  async _keepOldNotes() {
    const notes = Array.isArray(this.docData?.notes) ? this.docData.notes.filter(({ page }) => page >= 1 && page <= this.pdfDoc.numPages) : [], left = [];
    if (!notes.length || this.lock === "protected") return;
    for (const { page: number, xPct, yPct, text } of notes) {
      const words = text === "Note: Add your comment here..." ? "" : String(text || "").trim();
      if (!(await this.marks.read(number)).some(mark => mark.kind === "note" && mark.text === words)) left.push({ number, xPct, yPct, words });
    }
    if (!left.length) { delete this.docData.notes; this.savePersistedSettings(); return; }
    for (const { number, xPct, yPct, words } of left) {
      const page = await this.pdfDoc.getPage(number), viewport = page.getViewport({ scale: 1, rotation: this._turned(page) });
      this.marks.note(number, viewport.convertToPdfPoint(xPct * viewport.width, yPct * viewport.height), words);
    }
  }

  _marksChanged(pages) {
    this.documentVersion += 1;
    this.shellApp.markTabDirty(this.session, true);
    this.shellApp.documentNoteChanged?.();
    for (const page of pages) this._drawAgain(page);
  }

  _drawAgain(page) {
    if (this.renderedPages.delete(page)) {
      try { this.pageRenderTasks.get(page)?.cancel(); } catch { /* it had ended */ }
      this.renderPageCanvas(page);
    }
    this.sidebar?.querySelector(`.oof-pdf-thumb-card[data-thumb-page="${page}"] .oof-pdf-thumb-canvas`)?.remove();
    if (this.showSidebar) void this.renderSingleThumbnail(page);
  }

  // ── What the app asks of every editor ──
  canSave(extension) { return extension === ".pdf" && Boolean(this.marks); }
  commitPending() { this.markTools.commit(); }
  hasPending() { return this.markTools.hasPending; }
  exportBytes() { return this.marks.toBytes(); }
  /** Marks are added behind the pages, which are written back byte for byte. */
  lossesIn() { return null; }
  undo() { this.commitPending(); return this.marks?.undo(); }
  redo() { this.commitPending(); return this.marks?.redo(); }

  // ── Marks by words, for the Assistant ──
  async _places(words, only) {
    if (only && only > this.pdfDoc.numPages) throw contractError("PDF_PAGE_MISSING", `This PDF has ${this.pdfDoc.numPages} pages`);
    const places = [];
    for (let page = only || 1; page <= (only || this.pdfDoc.numPages); page += 1) {
      const text = await this.markTools.text(page);
      for (const range of findText(text, words)) places.push({ page, quads: quadsOf(text, ...range), text: text.text.slice(...range) });
    }
    if (!places.length) throw contractError("PDF_TEXT_NOT_FOUND", only ? `These words are not on page ${only}` : "These words are not in this PDF; a scanned page has no words to find");
    return places;
  }

  /** Searches as the person does in the ribbon, and says where the words are. */
  async searchWords(words) {
    this.ribbonBar.searchInput.value = words;
    await this.search(words);
    return this.matches.map(({ page, around }) => ({ page, around }));
  }

  /** The words of the pages from one on; whole pages, until the answer is long enough. */
  async readPages({ from = this.currentPage, to = from } = {}) {
    const { numPages } = this.pdfDoc, last = Math.min(Math.max(from, to), numPages), pages = [];
    if (from > numPages) throw contractError("PDF_PAGE_MISSING", `This PDF has ${numPages} pages`);
    let letters = 0, page = from;
    for (; page <= last; page += 1) {
      const text = (await this.markTools.text(page)).text.trim();
      if (pages.length && letters + text.length > 20_000) break;
      letters += text.length;
      pages.push({ page, text: text.slice(0, 20_000) });
    }
    return { pageCount: numPages, pages, truncated: page <= last || pages.some(({ text }) => text.length === 20_000), ...(page <= last ? { next: page } : {}) };
  }

  _mustAllowMarks() { this.commitPending(); if (this.lock === "protected") throw contractError("PDF_PROTECTED", "Whoever made this PDF does not allow highlights and notes in it"); }

  async highlightWords({ text, page }) {
    this._mustAllowMarks();
    const places = await this._places(text, page);
    if (places.length > 500) throw contractError("PDF_TOO_MANY_PLACES", `These words are there ${places.length} times; use longer words or one page`);
    return this.marks.highlight(places);
  }

  async addNote({ text, page = null, near = null }) {
    this._mustAllowMarks();
    if (!text.trim()) throw contractError("PDF_NOTE_EMPTY", "A note needs words");
    if (near) {
      const [place] = await this._places(near, page), [left, , right, high] = rectOf(place.quads[0]);
      return this.marks.note(place.page, [left - 24 >= 0 ? left - 24 : right + 4, high], text);
    }
    const number = page || this.currentPage;
    if (number > this.pdfDoc.numPages) throw contractError("PDF_PAGE_MISSING", `This PDF has ${this.pdfDoc.numPages} pages`);
    const item = await this.pdfDoc.getPage(number), viewport = item.getViewport({ scale: 1, rotation: this._turned(item) });
    return this.marks.note(number, viewport.convertToPdfPoint(24, 24), text);
  }

  /** Lines drawn by hand: points as parts of the page as it is on screen, from its top left corner. */
  async drawLine({ page, points }) {
    this._mustAllowMarks();
    if (page > this.pdfDoc.numPages) throw contractError("PDF_PAGE_MISSING", `This PDF has ${this.pdfDoc.numPages} pages`);
    const item = await this.pdfDoc.getPage(page), viewport = item.getViewport({ scale: 1, rotation: this._turned(item) });
    return this.marks.draw(page, points.flatMap(([x, y]) => viewport.convertToPdfPoint(x * viewport.width, y * viewport.height)));
  }

  /** What of the document is on screen, and how. */
  view() { return { page: this.currentPage, pages: this.pdfDoc.numPages, zoom: Math.round(this.scale * 100), fit: this.fitMode === "custom" ? null : this.fitMode, rotation: this.rotation, layout: this.layoutMode, thumbnails: Boolean(this.showSidebar) }; }

  async setView({ page, zoom, fit, rotation, layout, thumbnails }) {
    if (page > this.pdfDoc.numPages) throw contractError("PDF_PAGE_MISSING", `This PDF has ${this.pdfDoc.numPages} pages`);
    if (layout && layout !== this.layoutMode) await this.setPageLayout(layout);
    if (rotation !== undefined && rotation !== this.rotation) await this.rotate(rotation - this.rotation);
    if (thumbnails !== undefined && thumbnails !== Boolean(this.showSidebar)) await this.toggleThumbnails();
    if (fit) await (fit === "width" ? this.fitWidth() : this.fitPage());
    else if (zoom) this.adjustZoom(zoom / 100 - this.scale);
    if (page) this.goToPage(page);
  }

  async removeMarks(ids) {
    this._mustAllowMarks();
    const all = await this.listMarks(), chosen = ids.map(id => all.find(mark => mark.id === id));
    if (!chosen.length || chosen.includes(undefined)) throw contractError("PDF_MARK_MISSING", "One of these marks is not in this PDF; list them again");
    this.marks.remove([...new Set(chosen)]);
    return chosen;
  }

  async listMarks() {
    const all = [];
    for (let page = 1; page <= this.pdfDoc.numPages; page += 1) for (const mark of await this.marks.on(page)) {
      all.push(mark.kind === "highlight" && !mark.text && mark.quads ? { ...mark, text: textIn(await this.markTools.text(page), mark.quads) } : mark);   // the words themselves are not in the mark
    }
    return all;
  }

  /** A page as its file turns it, plus the turn the person chose. */
  _turned(page) { return ((page.rotate || 0) + this.rotation) % 360; }

  async getBasePageDimensions(pageNum = 1) {
    if (!this.pdfDoc) return { width: 612, height: 792 };
    try {
      const page = await this.pdfDoc.getPage(pageNum);
      const unscaledVp = page.getViewport({ scale: 1.0, rotation: this._turned(page) });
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
    this.markTools.commit();
    this.markTools.forget();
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
      const viewport = page.getViewport({ scale: this.scale, rotation: this._turned(page) });

      pageContainer.style.width = `${viewport.width}px`;
      pageContainer.style.height = `${viewport.height}px`;

      const old = pageContainer.querySelector(".oof-pdf-page-canvas"), canvas = document.createElement("canvas");
      canvas.className = "oof-pdf-page-canvas";
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      if (!old) pageContainer.prepend(canvas);   // else the page stays on screen until the new picture is ready
      this.markTools.show(p, pageContainer, viewport);

      const renderContext = {
        canvasContext: canvas.getContext("2d"),
        viewport,
        annotationMode: this.vendor.pdfjsLib.AnnotationMode.ENABLE_STORAGE   // with the marks that are not in the file yet
      };

      const renderTask = page.render(renderContext);
      try { this.pageRenderTasks.get(p)?.cancel(); } catch { /* it had ended */ }
      this.pageRenderTasks.set(p, renderTask);
      await renderTask.promise;
      if (this.pageRenderTasks.get(p) !== renderTask) return;   // a newer picture of this page is coming
      this.pageRenderTasks.delete(p);
      if (old) pageContainer.querySelector(".oof-pdf-page-canvas")?.replaceWith(canvas);
    } catch (err) {
      if (err?.name !== "RenderingCancelledException") this.renderedPages.delete(p);   // a cancelled one was started anew
      if (err?.name !== "RenderingCancelledException") {
        this.log.warn(`Page ${p} render failed:`, err);
      }
    }
  }

  /** Every page as a picture at print resolution, so it looks as it does here. */
  async printable() {
    if (!this.pdfDoc) return null;
    const pages = [], sizes = [], canvas = document.createElement("canvas");
    for (let number = 1; number <= this.pdfDoc.numPages; number += 1) {
      const page = await this.pdfDoc.getPage(number), paper = page.getViewport({ scale: 1, rotation: this._turned(page) });
      const viewport = page.getViewport({ scale: Math.min(PRINT_DPI / 72, 4000 / Math.max(paper.width, paper.height)), rotation: this._turned(page) });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport, intent: "print", annotationMode: this.vendor.pdfjsLib.AnnotationMode.ENABLE_STORAGE }).promise;
      pages.push(`<img class="p${number}" alt="" src="${canvas.toDataURL("image/jpeg", 0.92)}">`);
      sizes.push(`@page p${number} { size: ${paper.width}pt ${paper.height}pt; } .p${number} { page: p${number}; width: ${paper.width}pt; height: ${paper.height}pt; }`);
    }
    canvas.width = canvas.height = 0;
    return { html: pages.join(""), css: `@page { margin: 0; } @media print { body { margin: 0; } } img { display: block; break-after: page; } img:last-child { break-after: auto; }\n${sizes.join("\n")}` };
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
      const label = this.el("div", "oof-pdf-thumb-label", this.t("Page {page}", { page: p }));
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
      const viewport = page.getViewport({ scale: 0.18, rotation: this._turned(page) });

      const thumbCanvas = document.createElement("canvas");
      thumbCanvas.className = "oof-pdf-thumb-canvas";
      thumbCanvas.height = viewport.height;
      thumbCanvas.width = viewport.width;

      const renderContext = {
        canvasContext: thumbCanvas.getContext("2d"),
        viewport,
        annotationMode: this.vendor.pdfjsLib.AnnotationMode.ENABLE_STORAGE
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
    this.commitPending();
    if (mode !== "none" && this.lock === "protected") { void this.shellApp._alert(this.protectedReason); return; }
    this.annotationMode = this.annotationMode === mode ? "none" : mode;
    this.markTools.setMode();
    this.ribbonBar.updateUIState();
  }

  get protectedReason() { return this.t("Whoever made this PDF doesn't allow highlights and notes in it, so Office can't add any."); }

  /** Takes every highlight, drawing and note away, those of the file too; undo brings them back. */
  async clearAnnotations() {
    this.commitPending();
    if (this.lock === "protected") { await this.shellApp._alert(this.protectedReason); return; }
    const all = await this.listMarks();
    if (!all.length) return;
    if (all.some(({ isFromFile }) => isFromFile) && !await this.shellApp.confirmDialog(this.t("Delete all {count} highlights, drawings and notes, also those that other people made?", { count: all.length }), { title: this.t("Clear Markup"), confirmLabel: this.t("Delete") })) return;
    this.marks.remove(all);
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
    const searching = this._searching = {};
    this.searchTerm = (term || "").trim();
    this.matches = [];
    this.matchIndex = 0;
    this.clearSearchHighlights();

    if (!this.searchTerm || !this.pdfDoc || !this.canvasWrapper) {
      this.ribbonBar.updateSearchCount(0, 0);
      return;
    }

    const { searchTerm, pdfDoc } = this, isCurrent = () => this._searching === searching && this.pdfDoc === pdfDoc && !this._disposed;
    for (let number = 1; number <= pdfDoc.numPages; number += 1) {
      const text = await this.markTools.text(number), page = await pdfDoc.getPage(number);
      if (!isCurrent()) return;   // another search, or the document was closed
      const pageEl = this.canvasWrapper.querySelector(`.oof-pdf-page-container[data-page-number="${number}"]`);
      const ranges = pageEl ? findText(text, searchTerm) : [];
      if (!ranges.length) continue;
      const viewport = page.getViewport({ scale: this.scale, rotation: this._turned(page) });
      const layer = this.el("div", "oof-pdf-search-layer");
      pageEl.appendChild(layer);
      for (const range of ranges) {
        const index = this.matches.length, elements = quadsOf(text, ...range).map(quad => {
          const [left, top, right, bottom] = viewport.convertToViewportRectangle(rectOf(quad)), rect = this.el("div", "oof-pdf-match-rect");
          Object.assign(rect.style, { left: `${Math.min(left, right)}px`, top: `${Math.min(top, bottom)}px`, width: `${Math.max(4, Math.abs(right - left))}px`, height: `${Math.max(6, Math.abs(bottom - top))}px` });
          rect.addEventListener("click", event => { event.stopPropagation(); this.matchIndex = index; this.highlightCurrentMatch(index); });
          layer.appendChild(rect);
          return rect;
        });
        this.matches.push({ page: number, elements, text: text.text.slice(...range), around: text.text.slice(Math.max(0, range[0] - 60), range[1] + 60).replace(/\s+/gu, " ").trim() });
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

    for (const element of match.elements) element.classList.add("current-match");
    match.elements[0]?.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });

    this.goToPage(match.page);
  }

  destroy() {
    this._disposed = true;
    if (this._onKey) document.removeEventListener("keydown", this._onKey);
    if (this.pdfDoc) this.presentation.stop();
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
    this.markTools?.forget();
    void this.loading?.destroy();
    this.loading = this.pdfDoc = null;
  }
}
