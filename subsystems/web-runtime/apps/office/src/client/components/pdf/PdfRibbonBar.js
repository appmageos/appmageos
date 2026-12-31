import { DesktopComponentBase } from "@appmage/app-sdk";

export class PdfRibbonBar extends DesktopComponentBase {
  static styles = `
    .oof-pdf-toolbar {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-1, var(--bs-tertiary-bg, #181822));
      border-bottom: 1px solid var(--os-border-color, rgba(128,128,128,0.2));
      padding: 6px 14px;
      gap: 6px;
      user-select: none;
      flex-shrink: 0;
    }
    .oof-pdf-toolbar-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      justify-content: space-between;
      gap: 6px 12px;
      width: 100%;
    }
    .oof-pdf-toolbar-subgroup {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 8px;
    }
    .oof-pdf-tool-group {
      display: flex;
      align-items: center;
      gap: 2px;
      background: var(--os-surface-0, var(--bs-body-bg, #0f0f14));
      padding: 2px 4px;
      border-radius: var(--os-radius-sm, 6px);
      border: 1px solid var(--os-border-color, rgba(128,128,128,0.15));
    }
    .oof-pdf-tool-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      background: transparent;
      border: none;
      color: var(--os-text-primary, var(--bs-body-color, #e2e8f0));
      font-size: var(--os-text-xs, 12px);
      font-family: inherit;
      padding: 4px 8px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
      min-height: 24px;
    }
    .oof-pdf-tool-btn:hover {
      background: var(--os-hover-bg, rgba(255,255,255,0.1));
      color: var(--os-on-color);
    }
    .oof-pdf-tool-btn.active {
      background: var(--os-accent, #3b82f6);
      color: var(--os-on-color);
      font-weight: 500;
    }
    .oof-pdf-tool-btn i {
      font-size: var(--os-text-sm);
    }
    .oof-pdf-page-indicator {
      font-size: var(--os-text-xs, 11px);
      color: var(--os-text-secondary, #94a3b8);
      padding: 0 4px;
      font-weight: 500;
    }
    .oof-pdf-search-box {
      display: flex;
      align-items: center;
      background: var(--os-surface-0, #0f0f14);
      border: 1px solid var(--os-border-color, rgba(128,128,128,0.25));
      border-radius: var(--os-radius-sm, 6px);
      padding: 2px 6px;
      gap: 4px;
    }
    .oof-pdf-search-input {
      background: transparent;
      border: none;
      outline: none;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-xs, 12px);
      width: 150px;
      font-family: inherit;
    }
    .oof-pdf-search-count {
      font-size: calc(var(--os-text-base) * 0.714);
      color: var(--os-text-secondary, #94a3b8);
      white-space: nowrap;
      min-width: 45px;
      text-align: center;
    }
  `;

  constructor(documentComponent) {
    super(documentComponent.shellApp);
    this.doc = documentComponent;
    this.applyStyles("PdfRibbonBar-style", this.constructor.styles);
  }

  render() {
    const root = this.el("div", "oof-pdf-toolbar");

    // ==========================================
    // ROW 1: Navigation & Zoom (Left) | Search (Right)
    // ==========================================
    const row1 = this.el("div", "oof-pdf-toolbar-row");

    const row1Left = this.el("div", "oof-pdf-toolbar-subgroup");

    // 1. Navigation Group
    const grpNav = this.el("div", "oof-pdf-tool-group");
    const prevBtn = this.createBtn("bi-chevron-left", "Prev", "Previous Page (PageUp)", () => this.doc.prevPage());
    this.pageIndicator = this.el("span", "oof-pdf-page-indicator", this.t("Page {page} of {count}", { page: 1, count: 1 }));
    const nextBtn = this.createBtn("bi-chevron-right", "Next", "Next Page (PageDown)", () => this.doc.nextPage());
    grpNav.append(prevBtn, this.pageIndicator, nextBtn);
    row1Left.append(grpNav);

    // 2. Zoom Controls
    const grpZoom = this.el("div", "oof-pdf-tool-group");
    const zoomOutBtn = this.createBtn("bi-zoom-out", "", "Zoom Out (Ctrl+-)", () => this.doc.adjustZoom(-0.15));
    this.zoomLabel = this.el("span", "oof-pdf-page-indicator", "120%");
    const zoomInBtn = this.createBtn("bi-zoom-in", "", "Zoom In (Ctrl++)", () => this.doc.adjustZoom(0.15));
    const fitWidthBtn = this.createBtn("bi-arrows-fullscreen", "Fit Width", "Fit to Width", () => this.doc.fitWidth());
    const fitPageBtn = this.createBtn("bi-aspect-ratio", "Fit Page", "Fit to Page", () => this.doc.fitPage());
    grpZoom.append(zoomOutBtn, this.zoomLabel, zoomInBtn, fitWidthBtn, fitPageBtn);
    row1Left.append(grpZoom);

    row1.append(row1Left);

    // 3. Search Box on Right of Row 1
    const searchBox = this.el("div", "oof-pdf-search-box");
    const searchIcon = this.el("i", "bi bi-search");
    searchIcon.style.color = "var(--os-text-secondary, #94a3b8)";
    this.searchInput = this.el("input", "oof-pdf-search-input");
    this.searchInput.type = "text";
    this.searchInput.placeholder = this.t("Find in PDF...");
    this.searchCount = this.el("span", "oof-pdf-search-count", "");

    const findPrev = this.createBtn("bi-chevron-up", "", "Previous Match", () => this.doc.findNextMatch(-1));
    const findNext = this.createBtn("bi-chevron-down", "", "Next Match", () => this.doc.findNextMatch(1));
    findPrev.style.padding = "2px 4px";
    findNext.style.padding = "2px 4px";

    this.searchInput.addEventListener("input", () => {
      this.doc.search(this.searchInput.value.trim());
    });
    this.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        this.doc.findNextMatch(e.shiftKey ? -1 : 1);
      }
    });

    searchBox.append(searchIcon, this.searchInput, this.searchCount, findPrev, findNext);
    row1.append(searchBox);
    root.append(row1);

    // ==========================================
    // ROW 2: View / Layout (Left) | Annotations (Right)
    // ==========================================
    const row2 = this.el("div", "oof-pdf-toolbar-row");

    // 1. Layout & Rotation Controls (Left)
    const grpView = this.el("div", "oof-pdf-tool-group");
    this.thumbBtn = this.createBtn("bi-layout-sidebar", "Thumbnails", "Toggle Thumbnails Sidebar", () => this.doc.toggleThumbnails());
    const rotLeftBtn = this.createBtn("bi-arrow-counterclockwise", "", "Rotate 90° Left", () => this.doc.rotate(-90));
    const rotRightBtn = this.createBtn("bi-arrow-clockwise", "", "Rotate 90° Right", () => this.doc.rotate(90));
    this.singleBtn = this.createBtn("bi-file-earmark", "Single", "Single Page View", () => this.doc.setPageLayout("single"));
    this.dualBtn = this.createBtn("bi-book", "Dual", "Two-Page Book View", () => this.doc.setPageLayout("dual"));
    const presentBtn = this.createBtn("bi-play-fill", "Present", this.t("Show the pages on the whole screen (F5)"), () => this.doc.presentation.start());
    grpView.append(presentBtn, this.thumbBtn, rotLeftBtn, rotRightBtn, this.singleBtn, this.dualBtn);
    row2.append(grpView);

    // 2. Annotations & Markup Tools (Right)
    const grpAnnot = this.el("div", "oof-pdf-tool-group");
    this.selectModeBtn = this.createBtn("bi-cursor", "Select / Pan", "Selection & Scroll Mode", () => this.doc.setAnnotationMode("none"));
    this.highlightBtn = this.createBtn("bi-highlighter", "Highlight", "Highlight text: drag over it", () => this.doc.setAnnotationMode("highlight"));
    this.noteBtn = this.createBtn("bi-chat-left-text", "Sticky Note", "Add a note: click a place on the page", () => this.doc.setAnnotationMode("note"));
    this.drawBtn = this.createBtn("bi-pencil", "Draw", "Draw with the mouse or a pen", () => this.doc.setAnnotationMode("draw"));
    const clearAnnotBtn = this.createBtn("bi-trash3", "Clear Markup", "Delete all highlights, drawings and notes", () => this.doc.clearAnnotations());

    grpAnnot.append(this.selectModeBtn, this.highlightBtn, this.noteBtn, this.drawBtn, clearAnnotBtn);
    row2.append(grpAnnot);

    root.append(row2);
    this.updateUIState();
    return root;
  }

  createBtn(iconClass, label, title, onClick) {
    const btn = this.el("button", "oof-pdf-tool-btn");
    btn.title = this.t(title);
    btn.type = "button";
    if (!label) btn.setAttribute("aria-label", btn.title);
    if (iconClass) {
      const icon = this.el("i", `bi ${iconClass}`);
      btn.append(icon);
    }
    if (label) {
      const txt = this.el("span", "", this.t(label));
      btn.append(txt);
    }
    btn.addEventListener("click", onClick);
    return btn;
  }

  updateUIState() {
    if (!this.doc) return;
    if (this.pageIndicator && this.doc.pdfDoc) {
      this.pageIndicator.textContent = this.t("Page {page} of {count}", { page: this.doc.currentPage, count: this.doc.pdfDoc.numPages });
    }
    if (this.zoomLabel) {
      this.zoomLabel.textContent = `${Math.round(this.doc.scale * 100)}%`;
    }
    if (this.thumbBtn) {
      this.thumbBtn.classList.toggle("active", Boolean(this.doc.showSidebar));
    }
    if (this.singleBtn && this.dualBtn) {
      this.singleBtn.classList.toggle("active", this.doc.layoutMode === "single");
      this.dualBtn.classList.toggle("active", this.doc.layoutMode === "dual");
    }
    if (this.selectModeBtn && this.highlightBtn && this.noteBtn && this.drawBtn) {
      this.selectModeBtn.classList.toggle("active", this.doc.annotationMode === "none");
      this.highlightBtn.classList.toggle("active", this.doc.annotationMode === "highlight");
      this.noteBtn.classList.toggle("active", this.doc.annotationMode === "note");
      this.drawBtn.classList.toggle("active", this.doc.annotationMode === "draw");
    }
  }

  updateSearchCount(current, total) {
    if (this.searchCount) {
      this.searchCount.textContent = total > 0 ? this.t("{current} of {total}", { current, total }) : (this.searchInput?.value ? this.t("0 matches") : "");
    }
  }
}
