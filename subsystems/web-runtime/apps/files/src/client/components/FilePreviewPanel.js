import { DesktopComponentBase, fileTypes } from "@appmage/app-sdk";

export class FilePreviewPanel extends DesktopComponentBase {
  /** A text preview shows at most this much of the file. */
  static TEXT_PREVIEW_BYTES = 256 * 1024;

  static styles = `
    .ofm-preview-text-note { padding: 6px 10px; font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); }
    .ofm-preview {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      padding: 12px;
      gap: 12px;
      overflow-y: auto;
      user-select: text;
    }
    .ofm-preview-header {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding-block: 8px;
      border-block-end: 1px solid var(--fm-border);
      gap: 8px;
    }
    .ofm-preview-title {
      font-size: var(--os-text-sm);
      font-weight: 600;
      color: var(--fm-text);
      word-break: break-all;
    }
    .ofm-preview-subtitle {
      font-size: var(--os-text-xs);
      color: var(--fm-text-muted);
      word-break: break-all;
    }
    .ofm-preview-actions {
      display: flex;
      gap: 8px;
      justify-content: center;
    }
    .ofm-preview-action-btn {
      background: var(--fm-primary);
      border: 0;
      border-radius: var(--os-button-radius);
      color: var(--os-on-color);
      font-size: var(--os-text-xs);
      padding: 6px 12px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      transition: background var(--os-motion-duration-base);
    }
    .ofm-preview-action-btn:hover {
      background: var(--fm-primary-hover);
    }
    .ofm-preview-content {
      flex: 1 1 auto;
      min-block-size: 0;
      display: flex;
      flex-direction: column;
      background: color-mix(in srgb, var(--os-scrim-color) 15%, transparent);
      border-radius: var(--os-radius-sm);
      overflow: hidden;
      position: relative;
    }
    
    /* Previews */
    .ofm-preview-text-container {
      display: flex;
      overflow: auto;
      block-size: 100%;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
    }
    .ofm-preview-line-nums {
      font-family: var(--app-font-terminal);
      font-size: var(--os-text-xs);
      padding: 10px 6px 10px 10px;
      text-align: end;
      color: var(--fm-text-muted);
      border-inline-end: 1px solid var(--fm-border);
      user-select: none;
      background: color-mix(in srgb, var(--os-scrim-color) 10%, transparent);
      white-space: pre;
      margin: 0;
    }
    .ofm-preview-text {
      font-family: var(--app-font-terminal);
      font-size: var(--os-text-xs);
      padding: 10px;
      white-space: pre-wrap;
      overflow: visible;
      margin: 0;
      color: #cbd5e1;
      flex: 1;
    }
    
    /* Image Preview with Controls */
    .ofm-preview-image-wrap {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      position: relative;
      min-block-size: 240px;
    }
    .ofm-preview-image {
      max-inline-size: 90%;
      max-block-size: 90%;
      object-fit: contain;
      transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .ofm-image-toolbar {
      position: absolute;
      inset-block-start: 10px;
      inset-inline-end: 10px;
      display: flex;
      gap: 4px;
      background: color-mix(in srgb, var(--os-scrim-color) 60%, transparent);
      padding: 4px;
      border-radius: var(--os-radius-sm);
      backdrop-filter: blur(8px);
      z-index: 5;
    }
    .ofm-image-tool-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--os-on-color);
      inline-size: 28px;
      block-size: 28px;
      display: grid;
      place-items: center;
      cursor: pointer;
      font-size: var(--os-text-sm);
    }
    .ofm-image-tool-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }

    /* Media Player */
    .ofm-preview-media {
      inline-size: 100%;
      max-block-size: 100%;
      margin: auto;
      outline: none;
    }
    .ofm-preview-audio-wrap {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 20px;
      gap: 16px;
    }
    .ofm-audio-icon {
      font-size: 3.5rem;
      color: #ec4899;
    }

    .ofm-preview-iframe {
      inline-size: 100%;
      block-size: 100%;
      border: 0;
      background: var(--os-on-color);
    }
    
    /* Frontmatter Info Table */
    .ofm-frontmatter-table {
      inline-size: 100%;
      border-collapse: collapse;
      margin-block-end: 12px;
      font-size: var(--os-text-xs);
      background: color-mix(in srgb, var(--os-text-primary) 3%, transparent);
      border-radius: var(--os-radius-sm);
      overflow: hidden;
    }
    .ofm-frontmatter-table td {
      padding: 6px 10px;
      border-block-end: 1px solid var(--fm-border);
    }
    .ofm-frontmatter-key {
      font-weight: 600;
      color: var(--fm-text-muted);
      inline-size: 35%;
    }
    .ofm-frontmatter-val {
      color: var(--fm-text);
      word-break: break-all;
    }
    
    /* Virtual Archive tree view */
    .ofm-archive-preview {
      flex: 1;
      display: flex;
      flex-direction: column;
      overflow: auto;
      padding: 10px;
      gap: 4px;
    }
    .ofm-archive-item {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: var(--os-text-xs);
      padding: 4px;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text);
    }
    .ofm-archive-item i {
      font-size: 1rem;
    }

    .ofm-fallback-preview {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      gap: 16px;
      padding: 32px 16px;
      color: var(--fm-text-muted);
    }
    .ofm-fallback-icon {
      font-size: 4rem;
      color: var(--fm-primary);
    }
    
    /* Layout and Fullscreen controls */
    .ofm-preview-toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      inline-size: 100%;
      gap: 12px;
      border-block-end: 1px solid var(--fm-border);
      padding-block-end: 8px;
    }
    .ofm-preview-toolbar-left {
      display: flex;
      align-items: center;
      gap: 12px;
      flex: 1;
      min-inline-size: 0;
    }
    .ofm-preview-toolbar-right {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .ofm-preview-toolbar-title {
      font-size: var(--os-text-xs);
      font-weight: 600;
      color: var(--fm-text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-inline-size: 180px;
    }
    .ofm-preview-toolbar-icon {
      font-size: 1.1rem;
      color: var(--fm-primary);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .ofm-preview-metadata-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
      gap: 8px;
      margin-block-start: 12px;
      background: color-mix(in srgb, var(--os-text-primary) 3%, transparent);
      border: 1px solid var(--fm-border);
      border-radius: var(--os-radius-sm);
      padding: 10px;
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
    }
    .ofm-metadata-item {
      display: flex;
      flex-direction: column;
      gap: 2px;
      background: color-mix(in srgb, var(--os-scrim-color) 15%, transparent);
      padding: 6px 10px;
      border-radius: var(--os-radius-xs);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 2%, transparent);
    }
    .ofm-metadata-label {
      font-size: calc(var(--os-text-base) * 0.643);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--fm-text-muted);
      font-weight: 700;
    }
    .ofm-metadata-value {
      font-size: var(--os-text-xs);
      color: var(--fm-text);
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ofm-preview-tool-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text-muted);
      inline-size: 28px;
      block-size: 28px;
      display: grid;
      place-items: center;
      cursor: pointer;
      font-size: var(--os-text-sm);
      transition: background var(--os-motion-duration-base), color var(--os-motion-duration-base);
    }
    .ofm-preview-tool-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--fm-text);
    }
    .ofm-preview-tool-btn[data-active="true"] {
      color: var(--fm-primary);
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    }
    
    /* Split Button */
    .ofm-preview-split-btn {
      display: inline-flex;
      align-items: stretch;
      border-radius: var(--os-radius-xs);
      overflow: visible;
      position: relative;
    }
    .ofm-preview-split-btn .ofm-preview-action-btn {
      border-top-right-radius: 0;
      border-bottom-right-radius: 0;
    }
    .ofm-preview-split-arrow {
      background: var(--fm-primary);
      border: 0;
      border-inline-start: 1px solid color-mix(in srgb, var(--os-text-primary) 15%, transparent);
      border-top-right-radius: 4px;
      border-bottom-right-radius: 4px;
      color: var(--os-on-color);
      padding-inline: 6px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background var(--os-motion-duration-base);
    }
    .ofm-preview-split-arrow:hover {
      background: var(--fm-primary-hover);
    }
    
    /* Dropdown Menu */
    .ofm-preview-dropdown-menu {
      position: absolute;
      inset-block-start: 100%;
      inset-inline-end: 0;
      margin-block-start: 4px;
      background: rgba(15, 15, 25, 0.95);
      border: 1px solid var(--fm-border);
      border-radius: var(--os-radius-sm);
      padding: 4px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      z-index: 100;
      box-shadow: var(--os-shadow-md);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      min-inline-size: 160px;
    }
    .ofm-preview-dropdown-menu[hidden] {
      display: none !important;
    }
    .ofm-preview-dropdown-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text);
      font-size: var(--os-text-xs);
      cursor: pointer;
      text-align: start;
      background: transparent;
      border: 0;
      inline-size: 100%;
    }
    .ofm-preview-dropdown-item:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .ofm-preview-dropdown-item i {
      font-size: 1rem;
      color: var(--fm-primary);
    }
    .ofm-preview-dropdown-separator {
      height: 1px;
      background: var(--fm-border);
      margin: 4px 0;
    }
    .ofm-preview.ofm-preview-fullscreen {
      position: absolute;
      inset: 0;
      z-index: 1000;
      background: rgba(var(--bs-body-bg-rgb, 20, 20, 25), 0.95) !important;
      backdrop-filter: blur(24px) saturate(140%);
      -webkit-backdrop-filter: blur(24px) saturate(140%);
      padding: 12px;
      animation: fadeIn var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1);
    }
    .ofm-preview-fullscreen .ofm-preview-subtitle,
    .ofm-preview-fullscreen .ofm-preview-actions {
      display: none !important;
    }
    .ofm-preview-fullscreen .ofm-preview-header {
      flex-direction: row !important;
      justify-content: space-between;
      align-items: center;
      padding-block: 4px;
      gap: 16px;
    }
    .ofm-preview-segmented-toggle {
      display: inline-flex;
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      border-radius: var(--os-radius-sm);
      padding: 2px;
      border: 1px solid var(--fm-border);
    }
    .ofm-preview-segmented-toggle .ofm-toggle-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-xs);
      color: var(--fm-text-muted);
      font-size: var(--os-text-xs);
      padding: 4px 10px;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 4px;
      transition: all var(--os-motion-duration-base);
    }
    .ofm-preview-segmented-toggle .ofm-toggle-btn:hover {
      color: var(--fm-text);
    }
    .ofm-preview-segmented-toggle .ofm-toggle-btn[data-active="true"] {
      background: var(--fm-primary);
      color: var(--os-on-color);
    }

    /* ── Markdown Rendered Preview ── */
    .ofm-md-body {
      padding: 16px 20px;
      overflow-y: auto;
      block-size: 100%;
      line-height: 1.7;
      font-size: var(--os-text-sm);
      color: var(--fm-text);
    }
    .ofm-md-body h1 { font-size: 1.7rem; font-weight: 700; margin: 0 0 0.5em; border-block-end: 1px solid var(--fm-border); padding-block-end: 0.3em; }
    .ofm-md-body h2 { font-size: 1.35rem; font-weight: 600; margin: 1em 0 0.4em; }
    .ofm-md-body h3 { font-size: 1.15rem; font-weight: 600; margin: 0.8em 0 0.3em; }
    .ofm-md-body h4, .ofm-md-body h5, .ofm-md-body h6 { font-size: 1rem; font-weight: 600; margin: 0.7em 0 0.25em; }
    .ofm-md-body p { margin: 0 0 0.85em; }
    .ofm-md-body a { color: var(--fm-primary); text-decoration: underline; }
    .ofm-md-body code { font-family: var(--app-font-terminal); font-size: 0.85em; background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); padding: 2px 5px; border-radius: var(--os-radius-xs); }
    .ofm-md-body pre { background: color-mix(in srgb, var(--os-scrim-color) 35%, transparent); border-radius: var(--os-radius-sm); padding: 12px 14px; overflow-x: auto; margin: 0 0 0.85em; }
    .ofm-md-body pre code { background: none; padding: 0; font-size: 0.82em; }
    .ofm-md-body blockquote { border-inline-start: 3px solid var(--fm-primary); padding-inline-start: 14px; color: var(--fm-text-muted); margin: 0 0 0.85em; }
    .ofm-md-body ul, .ofm-md-body ol { padding-inline-start: 22px; margin: 0 0 0.85em; }
    .ofm-md-body li { margin-block-end: 0.3em; }
    .ofm-md-body table { border-collapse: collapse; inline-size: 100%; margin-block-end: 0.85em; font-size: 0.88em; }
    .ofm-md-body th, .ofm-md-body td { border: 1px solid var(--fm-border); padding: 6px 10px; text-align: start; }
    .ofm-md-body th { background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent); font-weight: 600; }
    .ofm-md-body hr { border: none; border-block-start: 1px solid var(--fm-border); margin: 1.2em 0; }
    .ofm-md-body img { max-inline-size: 100%; border-radius: var(--os-radius-xs); }
    .ofm-md-body strong { font-weight: 700; }
    .ofm-md-body em { font-style: italic; }

    /* ── Custom Media Player ── */
    .ofm-media-player {
      display: flex;
      flex-direction: column;
      block-size: 100%;
      background: var(--os-scrim-color);
      position: relative;
      overflow: hidden;
    }
    .ofm-media-video-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--os-scrim-color);
      overflow: hidden;
    }
    .ofm-media-player video, .ofm-media-player audio {
      max-inline-size: 100%;
      max-block-size: 100%;
      outline: none;
    }
    .ofm-media-controls {
      flex-shrink: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 10px 14px 12px;
      background: color-mix(in srgb, var(--os-scrim-color) 80%, transparent);
      backdrop-filter: blur(8px);
    }
    .ofm-media-progress-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .ofm-media-seek {
      flex: 1 1 auto;
      -webkit-appearance: none;
      appearance: none;
      block-size: 4px;
      border-radius: 2px;
      background: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
      outline: none;
      cursor: pointer;
      transition: block-size var(--os-motion-duration-fast);
    }
    .ofm-media-seek:hover { block-size: 6px; }
    .ofm-media-seek::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      inline-size: 12px;
      block-size: 12px;
      border-radius: 50%;
      background: var(--fm-primary, #6366f1);
      cursor: pointer;
      margin-block-start: -4px;
    }
    .ofm-media-time { font-size: var(--os-text-2xs); color: color-mix(in srgb, var(--os-on-color) 70%, transparent); white-space: nowrap; min-inline-size: 80px; text-align: end; font-variant-numeric: tabular-nums; }
    .ofm-media-btn-row {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .ofm-media-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-sm);
      color: color-mix(in srgb, var(--os-on-color) 85%, transparent);
      inline-size: 32px;
      block-size: 32px;
      display: grid;
      place-items: center;
      cursor: pointer;
      font-size: calc(var(--os-text-base) * 1.071);
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
    }
    .ofm-media-btn:hover { background: color-mix(in srgb, var(--os-text-primary) 12%, transparent); color: var(--os-on-color); }
    .ofm-media-btn.ofm-media-play { font-size: var(--os-text-lg); }
    .ofm-media-vol {
      -webkit-appearance: none;
      appearance: none;
      inline-size: 60px;
      block-size: 4px;
      border-radius: 2px;
      background: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
      outline: none;
      cursor: pointer;
      margin-inline-start: auto;
    }
    .ofm-media-vol::-webkit-slider-thumb {
      -webkit-appearance: none;
      appearance: none;
      inline-size: 10px;
      block-size: 10px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--os-on-color) 80%, transparent);
      cursor: pointer;
    }
    .ofm-audio-wrap {
      flex: 1;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 20px;
      gap: 20px;
      background: color-mix(in srgb, var(--os-scrim-color) 15%, transparent);
    }
    .ofm-audio-icon-large {
      font-size: 5rem;
      color: var(--fm-primary, #6366f1);
      opacity: 0.7;
    }
    .ofm-audio-name {
      font-size: var(--os-text-sm);
      color: var(--fm-text-muted);
      text-align: center;
      max-inline-size: 90%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.activeBlobUrl = null;
    this.zoom = 1.0;
    this.rotation = 0;
    
    this.applyStyles("FilePreviewPanel-style", this.constructor.styles);
  }

  async initialize() {
    this.container = this.el("div", "ofm-preview");
    this.clearPreview();
    await super.initialize();
  }

  clearPreview() {
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
    this.container.replaceChildren();
    
    const info = this.el("div", "ofm-fallback-preview");
    info.append(
      this.el("i", "bi bi-eye-slash ofm-fallback-icon"),
      this.el("span", "", this.t("Select a single item to preview"))
    );
    this.container.appendChild(info);
  }

  async previewFile(item) {
    const LOG = (msg) => this.log.info(`${msg}`);
    LOG(`▶ previewFile START: "${item.name}" size=${item.size} isDir=${item.isDir}`);
    const t0 = performance.now();

    this._currentPreviewItem = item;

    // Fetch metadata & associations asynchronously
    const [metadata, associations] = await Promise.all([
      this.rpc("FileManagerRpc.getFileMetadata", { filePath: item.path }).catch(() => null),
      !item.isDir ? this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: item.path }).catch(() => null) : null
    ]);
    if (this._currentPreviewItem !== item) return;

    this.container.replaceChildren();
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
    this.zoom = 1.0;
    this.rotation = 0;

    // 0. Layout Toolbar
    const toolbar = this.el("div", "ofm-preview-toolbar");
    
    const toolbarLeft = this.el("div", "ofm-preview-toolbar-left");
    const toolbarRight = this.el("div", "ofm-preview-toolbar-right");
    toolbar.append(toolbarLeft, toolbarRight);

    // Resolve file icon
    let iconClass = "bi-file-earmark-fill";
    if (item.isDir) iconClass = "bi-folder-fill";
    else iconClass = fileTypes.fileType(item.name).icon;
    const fileIcon = this.el("i", `bi ${iconClass} ofm-preview-toolbar-icon`);
    const title = this.el("span", "ofm-preview-toolbar-title", item.name);
    title.title = item.name;
    toolbarLeft.append(fileIcon, title);

    if (item.isSymlink) {
      const symlinkIcon = this.el("i", "bi bi-arrow-right-short");
      const symlinkTarget = this.el("span", "ofm-preview-toolbar-title", item.symlinkTarget || "");
      symlinkTarget.style.opacity = "0.7";
      toolbarLeft.append(symlinkIcon, symlinkTarget);
    }

    const actions = this.el("div", "ofm-preview-actions");
    toolbarLeft.appendChild(actions);

    // Wide Toggle Button
    const isWide = this.app.previewWide === true;
    const wideBtn = this.button("ofm-preview-tool-btn", `<i class="bi bi-layout-sidebar-inset-reverse"></i>`);
    wideBtn.title = isWide ? this.t("Normal Preview Width") : this.t("Expand Preview Width");
    wideBtn.setAttribute("data-active", String(isWide));
    wideBtn.addEventListener("click", () => {
      this.app.toggleWidePreview();
      const active = this.app.previewWide === true;
      wideBtn.setAttribute("data-active", String(active));
      wideBtn.title = active ? this.t("Normal Preview Width") : this.t("Expand Preview Width");
    });

    // Fullscreen / Quick Look Button
    const isFullscreen = this.container.classList.contains("ofm-preview-fullscreen");
    const fsBtn = this.button("ofm-preview-tool-btn", isFullscreen ? `<i class="bi bi-fullscreen-exit"></i>` : `<i class="bi bi-fullscreen"></i>`);
    fsBtn.title = isFullscreen ? this.t("Exit Full Screen (Esc)") : this.t("Full Screen Quick Look");
    fsBtn.setAttribute("data-active", String(isFullscreen));
    fsBtn.addEventListener("click", () => {
      this.toggleFullscreen();
    });

    toolbarRight.append(wideBtn, fsBtn);
    this.container.appendChild(toolbar);

    // Build Actions & Previews based on extension
    const ext = item.name.split(".").pop().toLowerCase();
    const isHtml = ["html", "htm"].includes(ext);
    const isMarkdown = ["md", "markdown"].includes(ext);
    // Text-like by the shared type table and its MIME parents (text/x-log, YAML, systemd units, .desktop, source
    // code: everything that is a kind of text/plain), not a hand list that missed .log (2026-12-17). A file with
    // no extension at all is tried as text too; a binary one is recognised by its bytes and not shown.
    const knownType = fileTypes.fileType(item.name);
    const noExtension = !item.isDir && !knownType.ext;
    const isText = !isHtml && !isMarkdown && !item.isDir && (fileTypes.isTextMime(knownType.mime) || noExtension);
    const isImage = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico"].includes(ext);
    const isSvg = ext === "svg";
    const isPdf = ext === "pdf";
    const isAudio = ["mp3", "wav", "ogg", "flac", "m4a", "aac"].includes(ext);
    const isVideo = ["mp4", "mkv", "webm", "ogv", "mov", "avi"].includes(ext);
    
    // Robust archive check supporting 7z, rar, etc.
    const lowerName = item.name.toLowerCase();
    const isArchive = ["zip", "tar", "gz", "xz", "tgz", "7z", "rar", "bz2"].some(suffix => lowerName.endsWith("." + suffix)) || lowerName.endsWith(".tar.gz") || lowerName.endsWith(".tar.xz") || lowerName.endsWith(".tar.bz2") || lowerName.endsWith(".tbz2");

    LOG(`  type detection: ext="${ext}" isText=${isText} isMarkdown=${isMarkdown} isImage=${isImage} isAudio=${isAudio} isVideo=${isVideo} isPdf=${isPdf} isSvg=${isSvg} isHtml=${isHtml} isArchive=${isArchive}`);

    const readOnly = Boolean(this.app.currentTab.readOnly);

    // 1. Setup Quick Actions
    let primaryBtn = null;

    if (isHtml) {
      const toggleWrap = this.el("div", "ofm-preview-segmented-toggle");
      
      const renderBtn = this.button("ofm-preview-action-btn ofm-toggle-btn", '<i class="bi bi-eye"></i> ' + this.t("Rendered"));
      renderBtn.setAttribute("data-active", "true");
      
      const codeBtn = this.button("ofm-preview-action-btn ofm-toggle-btn", '<i class="bi bi-code-slash"></i> ' + this.t("Source"));
      codeBtn.setAttribute("data-active", "false");
      
      toggleWrap.append(renderBtn, codeBtn);
      actions.appendChild(toggleWrap);

      primaryBtn = this.button("ofm-preview-action-btn", '<i class="bi bi-pencil"></i> ' + this.t("Edit"), () => {
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.TextEditor", filePath: item.path }).catch(() => {});
      });
    } else if ((isText && !noExtension) || isMarkdown) {
      primaryBtn = this.button("ofm-preview-action-btn", '<i class="bi bi-pencil"></i> ' + this.t("Edit File"), () => {
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.TextEditor", filePath: item.path }).catch(() => {});
      });
    } else if (item.isDir) {
      primaryBtn = this.button("ofm-preview-action-btn", '<i class="bi bi-folder2-open"></i> ' + this.t("Open Folder"), () => {
        this.app.navigateTo(item.path);
      });
    } else if (isArchive) {
      primaryBtn = this.button("ofm-preview-action-btn", '<i class="bi bi-file-zip-fill"></i> ' + this.t("Extract Here"), () => {
        this.rpc("FileManagerRpc.extractArchive", { archivePath: item.path, targetPath: this.app.currentPath }).catch(() => {});
      });
    } else {
      primaryBtn = this.button("ofm-preview-action-btn", '<i class="bi bi-box-arrow-up-right"></i> ' + this.t("Open File"), () => {
        this.rpc("DesktopAppRegistryRpc.openFile", { filePath: item.path }).catch(() => {});
      });
    }

    if (primaryBtn) {
      if (item.isDir) {
        actions.appendChild(primaryBtn);
      } else {
        const splitBtn = this.el("div", "ofm-preview-split-btn");
        const arrowBtn = this.button("ofm-preview-split-arrow", '<i class="bi bi-chevron-down"></i>');
        arrowBtn.title = this.t("Open With...");

        const menu = this.el("div", "ofm-preview-dropdown-menu");
        menu.hidden = true;

        if (associations && Array.isArray(associations.apps)) {
          associations.apps.forEach(app => {
            const appItem = this.button("ofm-preview-dropdown-item", `<i class="bi bi-app-indicator"></i> ${this.escapeHtml(app.name)}`, () => {
              this.rpc("DesktopAppRegistryRpc.launchApp", { id: app.id, filePath: item.path }).catch(() => {});
              menu.hidden = true;
            });
            menu.appendChild(appItem);
          });
          if (associations.apps.length > 0) {
            const sep = this.el("div", "ofm-preview-dropdown-separator");
            menu.appendChild(sep);
          }
        }

        const otherApp = this.button("ofm-preview-dropdown-item", `<i class="bi bi-box-arrow-up-right"></i> ${this.t("Other Application...")}`, () => {
          this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.OpenWith", filePath: item.path }).catch(() => {});
          menu.hidden = true;
        });

        const defaultApp = this.button("ofm-preview-dropdown-item", `<i class="bi bi-gear-fill"></i> ${this.t("Set Default Application...")}`, () => {
          this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.OpenWith", filePath: item.path, tab: "default" }).catch(() => {});
          menu.hidden = true;
        });

        menu.append(otherApp, defaultApp);

        const onWindowClick = (e) => {
          if (!splitBtn.contains(e.target)) {
            menu.hidden = true;
            window.removeEventListener("pointerdown", onWindowClick);
          }
        };
        arrowBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const wasHidden = menu.hidden;
          this.container.querySelectorAll(".ofm-preview-dropdown-menu").forEach(m => m.hidden = true);
          menu.hidden = !wasHidden;
          if (!menu.hidden) {
            window.addEventListener("pointerdown", onWindowClick);
          }
        });

        splitBtn.append(primaryBtn, arrowBtn, menu);
        actions.appendChild(splitBtn);
      }
    }

    // 2. Setup Preview Content
    const content = this.el("div", "ofm-preview-content");
    this.container.appendChild(content);

    try {
      if (isHtml) {
        LOG(`  rendering HTML preview in a script-free sandbox`);

        const showRendered = () => {
          LOG(`  [HTML] switching to rendered view`);
          const renderBtn = actions.querySelector(".ofm-toggle-btn:first-child");
          const codeBtn = actions.querySelector(".ofm-toggle-btn:last-child");
          if (renderBtn && codeBtn) {
            renderBtn.setAttribute("data-active", "true");
            codeBtn.setAttribute("data-active", "false");
          }
          void this.renderSandboxedHtml(content, item);
        };

        const showSource = async () => {
          LOG(`  [HTML] switching to source view`);
          const renderBtn = actions.querySelector(".ofm-toggle-btn:first-child");
          const codeBtn = actions.querySelector(".ofm-toggle-btn:last-child");
          if (renderBtn && codeBtn) {
            renderBtn.setAttribute("data-active", "false");
            codeBtn.setAttribute("data-active", "true");
          }
          content.replaceChildren();
          try {
            if (item.size > 1024 * 1024) {
              LOG(`  [HTML source] file too large (${item.size} bytes), showing gate warning`);
              this.renderSizeGateWarning(content, item);
            } else {
              LOG(`  [HTML source] fetching text content...`);
              const rawText = await this.readTextFileSecurely(item.path);
              LOG(`  [HTML source] got ${rawText.length} chars, rendering text viewer`);
              this.renderTextViewer(content, rawText);
            }
          } catch (err) {
            LOG(`  [HTML source] ERROR: ${err.message}`);
            content.replaceChildren();
            content.appendChild(this.el("span", "ofm-preview-text", this.t("Error: ") + err.message));
          }
        };

        const renderBtn = actions.querySelector(".ofm-toggle-btn:first-child");
        const codeBtn = actions.querySelector(".ofm-toggle-btn:last-child");
        if (renderBtn && codeBtn) {
          renderBtn.addEventListener("click", showRendered);
          codeBtn.addEventListener("click", showSource);
        }

        // Default to Rendered View
        showRendered();

      } else if (isText) {
        // Bounded: the first TEXT_PREVIEW_BYTES only, so a 200 MB log previews as fast as a note.
        LOG(`  rendering bounded text preview, size=${item.size}`);
        const head = await this.readTextHead(item.path, FilePreviewPanel.TEXT_PREVIEW_BYTES);
        if (head.binary) {
          this.renderUnsupported(content, item);
        } else {
          this.renderTextViewer(content, head.text);
          if (head.truncated) {
            const note = this.el("div", "ofm-preview-text-note", this.t("Showing the first 256 KB. Open the file to see all of it."));
            content.appendChild(note);
          }
        }
      } else if (isMarkdown) {
        LOG(`  rendering markdown preview, size=${item.size}`);
        if (item.size > 1024 * 1024) { // 1MB size-gate
          LOG(`  file too large for inline preview (${item.size} bytes), showing size gate`);
          this.renderSizeGateWarning(content, item);
        } else {
          LOG(`  fetching text content via RPC...`);
          const rawText = await this.readTextFileSecurely(item.path);
          LOG(`  got ${rawText.length} chars, rendering ${isMarkdown ? "markdown" : "text viewer"}`);
          if (isMarkdown) {
            this.renderMarkdown(content, rawText);
          } else {
            this.renderTextViewer(content, rawText);
          }
          LOG(`  text/markdown render complete (${(performance.now() - t0).toFixed(1)}ms)`);
        }
      } else if (isImage || isSvg || isPdf || isAudio || isVideo) {
        const streamUrl = `/api/files/stream?path=${encodeURIComponent(item.path)}`;
        LOG(`  streaming ${isImage?"image":isAudio?"audio":isVideo?"video":isPdf?"pdf":"svg"} via URL: ${streamUrl}`);

        if (isImage || isSvg) {
          // an SVG shown through <img> is a picture: its scripts never run (usage: S2)
          this.renderImageViewer(content, streamUrl, item.name);
        } else if (isAudio) {
          this.renderAudioPlayer(content, streamUrl, item);
        } else if (isVideo) {
          this.renderVideoPlayer(content, streamUrl, item.name);
        } else {
          // PDFs rendered directly via iframe (served as a sandboxed download type, never as script-capable markup)
          LOG(`  rendering PDF in iframe`);
          const iframe = this.el("iframe", "ofm-preview-iframe");
          iframe.src = streamUrl;
          iframe.addEventListener("load", () => LOG(`  [${isPdf?"PDF":"SVG"}] iframe loaded OK`));
          iframe.addEventListener("error", (e) => LOG(`  [${isPdf?"PDF":"SVG"}] iframe error: ${e}`));
          content.appendChild(iframe);
        }
      } else if (isArchive || item.isDir) {
        LOG(`  rendering ${item.isDir ? "directory" : "archive"} tree`);
        this.renderArchiveOrDirTree(content, item);
      } else {
        LOG(`  unsupported type "${ext}" — showing fallback`);
        this.renderUnsupported(content, item);
      }
    } catch (err) {
      LOG(`  ❌ UNCAUGHT ERROR in previewFile: ${err.message}\n${err.stack}`);
      content.replaceChildren();
      const errWrap = this.el("div", "ofm-fallback-preview");
      const icon = this.el("i", "bi bi-exclamation-triangle-fill ofm-fallback-icon");
      icon.style.color = "var(--os-warning, #f59e0b)";
      const errMsg = this.el("span", "", `${this.t("Error loading preview")}: ${err.message}`);
      const retryBtn = this.button("ofm-preview-action-btn", '<i class="bi bi-arrow-clockwise"></i> ' + this.t("Retry"), () => {
        this.previewFile(item);
      });
      retryBtn.style.marginBlockStart = "12px";
      errWrap.append(icon, errMsg, retryBtn);
      content.appendChild(errWrap);
    }

    if (metadata) {
      const metaGrid = this.renderMetadataGrid(metadata);
      if (metaGrid) {
        this.container.appendChild(metaGrid);
      }
    }

    LOG(`◀ previewFile END: "${item.name}" total=${(performance.now() - t0).toFixed(1)}ms`);
  }

  // Helper to read file as text with limits.
  // IMPORTANT: We use the HTTP stream endpoint rather than the RPC readFile because
  // RPC serialises the entire file content over the WebSocket frame which causes
  // "outgoing message too large" errors and UI freezes for any file > a few KB.
  async readTextFileSecurely(filePath) {
    this.log.info(`readTextFileSecurely: starting fetch for "${filePath}"`);
    const t0 = performance.now();
    try {
      const url = `/api/files/stream?path=${encodeURIComponent(filePath)}`;
      this.log.info(`readTextFileSecurely: fetching ${url}`);
      const resp = await fetch(url);
      if (!resp.ok) {
        const body = await resp.text().catch(() => resp.statusText);
        throw new Error(`HTTP ${resp.status}: ${body}`);
      }
      const text = await resp.text();
      this.log.info(`readTextFileSecurely: got ${text.length} chars in ${(performance.now()-t0).toFixed(1)}ms`);
      return text;
    } catch (err) {
      this.log.error(`readTextFileSecurely: HTTP fetch failed (${err.message}), trying RPC fallback`);
      // Last-resort RPC fallback — only safe for tiny files since it pipes content
      // through the WebSocket frame. Protected by the 1MB size-gate in previewFile.
      const result = await this.rpc("FileManagerRpc.readFile", { filePath });
      return result.content || "";
    }
  }

  /**
   * The start of a file as text: at most `maxBytes`, asked for with a byte range and cut client-side when the
   * server sends the whole file. `binary` when the bytes hold a NUL (not text a person reads).
   */
  async readTextHead(filePath, maxBytes) {
    const url = `/api/files/stream?path=${encodeURIComponent(filePath)}`;
    const resp = await fetch(url, { headers: { Range: `bytes=0-${maxBytes - 1}` } });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const total = Number(resp.headers.get("content-range")?.split("/")[1]) || Number(resp.headers.get("content-length")) || 0;
    const chunks = [];
    let size = 0;
    const reader = resp.body?.getReader?.();
    if (reader) {
      while (size < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.byteLength;
      }
      reader.cancel?.().catch?.(() => {});
    } else {
      const all = new Uint8Array(await resp.arrayBuffer());
      chunks.push(all);
      size = all.byteLength;
    }
    const bytes = new Uint8Array(Math.min(size, maxBytes));
    let at = 0;
    for (const chunk of chunks) { const part = chunk.subarray(0, bytes.length - at); bytes.set(part, at); at += part.length; if (at >= bytes.length) break; }
    const binary = bytes.subarray(0, 8192).includes(0);
    const text = binary ? "" : new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    return { text, binary, truncated: size > maxBytes || total > bytes.length || (resp.status === 206 && bytes.length >= maxBytes) };
  }

  // Helper to fetch binary file as Blob
  async getFileBlob(filePath, mimeType) {
    if (window.AppMageFS && typeof window.AppMageFS.open === "function") {
      try {
        const handle = await window.AppMageFS.open(filePath, "r");
        const chunks = [];
        let offset = 0;
        const chunkSize = 256 * 1024; // 256KB chunks
        while (true) {
          const chunk = await window.AppMageFS.readRange(handle, offset, chunkSize);
          if (!chunk) break;
          const binary = atob(chunk);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          chunks.push(bytes);
          offset += chunkSize;
          if (binary.length < chunkSize) break;
        }
        await window.AppMageFS.release(handle);
        return new Blob(chunks, { type: mimeType });
      } catch (err) {
        this.log.error("VFS bridge read binary failed, falling back:", err);
      }
    }

    // Fallback binary RPC representation
    const result = await this.rpc("FileManagerRpc.readFile", { filePath, encoding: "base64" });
    const binary = atob(result.content || "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  }

  toggleFullscreen() {
    const isFS = this.container.classList.toggle("ofm-preview-fullscreen");
    
    // Find the fullscreen button and update it
    const fsBtn = this.container.querySelector(".ofm-preview-toolbar .ofm-preview-tool-btn:last-child");
    if (fsBtn) {
      fsBtn.setAttribute("data-active", String(isFS));
      fsBtn.innerHTML = isFS ? `<i class="bi bi-fullscreen-exit"></i>` : `<i class="bi bi-fullscreen"></i>`;
      fsBtn.title = isFS ? this.t("Exit Full Screen (Esc)") : this.t("Full Screen Quick Look");
    }

    if (isFS) {
      this._escapeListener = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          this.toggleFullscreen();
        }
      };
      window.addEventListener("keydown", this._escapeListener, { once: true });
    } else {
      if (this._escapeListener) {
        window.removeEventListener("keydown", this._escapeListener);
        this._escapeListener = null;
      }
    }
  }

  renderMetadataGrid(metadata) {
    if (!metadata) return null;

    const grid = this.el("div", "ofm-preview-metadata-grid");

    const addMeta = (label, value) => {
      if (value === undefined || value === null || value === "") return;
      const item = this.el("div", "ofm-metadata-item");
      item.append(
        this.el("span", "ofm-metadata-label", label),
        this.el("span", "ofm-metadata-value", String(value))
      );
      grid.appendChild(item);
    };

    // Standard Unix Metadata
    if (metadata.size !== undefined) {
      addMeta(this.t("Size"), this.app.browser.formatBytes(metadata.size));
    }
    if (metadata.owner) {
      addMeta(this.t("Owner"), metadata.owner);
    }
    if (metadata.group) {
      addMeta(this.t("Group"), metadata.group);
    }
    if (metadata.permissions) {
      addMeta(this.t("Permissions"), metadata.permissions);
    }

    // Media/FFprobe Metadata (if available)
    if (metadata.media) {
      const m = metadata.media;
      if (m.width && m.height) {
        addMeta(this.t("Resolution"), `${m.width}x${m.height}`);
      }
      if (m.duration) {
        const dur = Number(m.duration);
        const mins = Math.floor(dur / 60);
        const secs = Math.floor(dur % 60);
        addMeta(this.t("Duration"), `${mins}:${secs.toString().padStart(2, "0")}`);
      }
      if (m.codec) {
        addMeta(this.t("Codec"), m.codec);
      }
      if (m.bitrate) {
        const kbps = Math.round(Number(m.bitrate) / 1000);
        addMeta(this.t("Bitrate"), `${kbps} kbps`);
      }
    }

    return grid;
  }

  // Previews text files with line numbers
  renderTextViewer(host, text) {
    host.replaceChildren();
    const container = this.el("div", "ofm-preview-text-container");
    
    const lines = text.split("\n");
    const lineNums = this.el("pre", "ofm-preview-line-nums");
    const code = this.el("pre", "ofm-preview-text");

    let numStr = "";
    for (let i = 1; i <= lines.length; i++) {
      numStr += i + "\n";
    }
    lineNums.textContent = numStr;
    code.textContent = text;

    container.append(lineNums, code);
    host.appendChild(container);
  }

  // Interactive image viewer with rotation and zoom
  renderImageViewer(host, streamUrl, name) {
    this.log.info(`renderImageViewer: src=${streamUrl}`);
    host.replaceChildren();
    const wrap = this.el("div", "ofm-preview-image-wrap");
    
    const img = this.el("img", "ofm-preview-image");
    img.src = streamUrl;
    img.setAttribute("alt", name || "Preview");
    img.addEventListener("load", () => this.log.info(`renderImageViewer: image loaded OK`));
    img.addEventListener("error", (e) => this.log.error(`renderImageViewer: image failed to load`, e));
    
    const toolbar = this.el("div", "ofm-image-toolbar");
    
    const zoomIn = this.button("ofm-image-tool-btn", '<i class="bi bi-zoom-in"></i>', () => {
      this.zoom = Math.min(3.0, this.zoom + 0.25);
      this.applyImageTransforms(img);
    });
    const zoomOut = this.button("ofm-image-tool-btn", '<i class="bi bi-zoom-out"></i>', () => {
      this.zoom = Math.max(0.5, this.zoom - 0.25);
      this.applyImageTransforms(img);
    });
    const rotateClockwise = this.button("ofm-image-tool-btn", '<i class="bi bi-arrow-clockwise"></i>', () => {
      this.rotation = (this.rotation + 90) % 360;
      this.applyImageTransforms(img);
    });

    toolbar.append(zoomIn, zoomOut, rotateClockwise);
    wrap.append(img, toolbar);
    host.appendChild(wrap);
    this.log.info(`renderImageViewer: element appended, browser will load async`);
  }

  applyImageTransforms(img) {
    img.style.transform = `scale(${this.zoom}) rotate(${this.rotation}deg)`;
  }

  // HTML5 audio player — custom styled
  renderAudioPlayer(host, streamUrl, item) {
    this.log.info(`renderAudioPlayer: src=${streamUrl} name=${item?.name}`);
    host.replaceChildren();

    const wrap = this.el("div", "ofm-audio-wrap");
    const bigIcon = this.el("i", "bi bi-music-note-beamed ofm-audio-icon-large");
    const nameLbl = this.el("span", "ofm-audio-name", item?.name || "");
    wrap.append(bigIcon, nameLbl);
    host.appendChild(wrap);

    // Hidden audio element
    const audio = document.createElement("audio");
    audio.src = streamUrl;
    audio.preload = "metadata";
    host.appendChild(audio);

    // Controls bar
    const controls = this.el("div", "ofm-media-controls");

    // Seek row
    const progressRow = this.el("div", "ofm-media-progress-row");
    const seekBar = this.el("input");
    seekBar.type = "range"; seekBar.className = "ofm-media-seek";
    seekBar.min = "0"; seekBar.max = "100"; seekBar.value = "0"; seekBar.step = "0.1";
    const timeLabel = this.el("span", "ofm-media-time", "0:00 / 0:00");
    progressRow.append(seekBar, timeLabel);

    // Button row
    const btnRow = this.el("div", "ofm-media-btn-row");
    const playBtn = this.button("ofm-media-btn ofm-media-play", '<i class="bi bi-play-fill"></i>');
    const volIcon = this.el("i", "bi bi-volume-up-fill"); volIcon.style.cssText = "font-size:var(--os-text-sm);color:color-mix(in srgb, var(--os-on-color) 60%, transparent)";
    const volBar  = this.el("input"); volBar.type = "range"; volBar.className = "ofm-media-vol";
    volBar.min = "0"; volBar.max = "1"; volBar.step = "0.02"; volBar.value = "1";
    btnRow.append(playBtn, volIcon, volBar);

    controls.append(progressRow, btnRow);
    host.appendChild(controls);

    const fmt = (s) => { const m = Math.floor(s/60); return `${m}:${String(Math.floor(s%60)).padStart(2,"0")}`; };
    audio.addEventListener("loadedmetadata", () => { seekBar.max = String(audio.duration || 0); timeLabel.textContent = `0:00 / ${fmt(audio.duration)}`; });
    audio.addEventListener("timeupdate", () => { seekBar.value = String(audio.currentTime); timeLabel.textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`; });
    audio.addEventListener("ended", () => { playBtn.innerHTML = '<i class="bi bi-play-fill"></i>'; });
    playBtn.addEventListener("click", () => {
      if (audio.paused) { audio.play(); playBtn.innerHTML = '<i class="bi bi-pause-fill"></i>'; }
      else { audio.pause(); playBtn.innerHTML = '<i class="bi bi-play-fill"></i>'; }
    });
    seekBar.addEventListener("input", () => { audio.currentTime = Number(seekBar.value); });
    volBar.addEventListener("input",  () => { audio.volume = Number(volBar.value); });
    audio.addEventListener("error", () => this.log.error("audio error", audio.error));
  }

  // HTML5 video player — custom styled
  renderVideoPlayer(host, streamUrl, name) {
    this.log.info(`renderVideoPlayer: src=${streamUrl} name=${name}`);
    host.replaceChildren();

    const playerWrap = this.el("div", "ofm-media-player");

    const videoWrap = this.el("div", "ofm-media-video-wrap");
    const video = document.createElement("video");
    video.src = streamUrl;
    video.preload = "metadata";
    videoWrap.appendChild(video);
    playerWrap.appendChild(videoWrap);

    // Controls
    const controls = this.el("div", "ofm-media-controls");

    const progressRow = this.el("div", "ofm-media-progress-row");
    const seekBar = this.el("input");
    seekBar.type = "range"; seekBar.className = "ofm-media-seek";
    seekBar.min = "0"; seekBar.max = "100"; seekBar.value = "0"; seekBar.step = "0.1";
    const timeLabel = this.el("span", "ofm-media-time", "0:00 / 0:00");
    progressRow.append(seekBar, timeLabel);

    const btnRow = this.el("div", "ofm-media-btn-row");
    const playBtn  = this.button("ofm-media-btn ofm-media-play", '<i class="bi bi-play-fill"></i>');
    const fsBtn    = this.button("ofm-media-btn", '<i class="bi bi-fullscreen"></i>');
    const volIcon  = this.el("i", "bi bi-volume-up-fill"); volIcon.style.cssText = "font-size:var(--os-text-sm);color:color-mix(in srgb, var(--os-on-color) 60%, transparent)";
    const volBar   = this.el("input"); volBar.type = "range"; volBar.className = "ofm-media-vol";
    volBar.min = "0"; volBar.max = "1"; volBar.step = "0.02"; volBar.value = "1";
    fsBtn.style.marginInlineStart = "auto";
    btnRow.append(playBtn, volIcon, volBar, fsBtn);

    controls.append(progressRow, btnRow);
    playerWrap.appendChild(controls);
    host.appendChild(playerWrap);

    const fmt = (s) => { const m = Math.floor(s/60); return `${m}:${String(Math.floor(s%60)).padStart(2,"0")}`; };
    video.addEventListener("loadedmetadata", () => { seekBar.max = String(video.duration || 0); timeLabel.textContent = `0:00 / ${fmt(video.duration)}`; });
    video.addEventListener("timeupdate",     () => { seekBar.value = String(video.currentTime); timeLabel.textContent = `${fmt(video.currentTime)} / ${fmt(video.duration)}`; });
    video.addEventListener("ended",          () => { playBtn.innerHTML = '<i class="bi bi-play-fill"></i>'; });
    playBtn.addEventListener("click", () => {
      if (video.paused) { video.play(); playBtn.innerHTML = '<i class="bi bi-pause-fill"></i>'; }
      else { video.pause(); playBtn.innerHTML = '<i class="bi bi-play-fill"></i>'; }
    });
    seekBar.addEventListener("input", () => { video.currentTime = Number(seekBar.value); });
    volBar.addEventListener("input",  () => { video.volume = Number(volBar.value); });
    fsBtn.addEventListener("click",   () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else video.requestFullscreen?.();
    });
    video.addEventListener("error", () => this.log.error("video error", video.error));
  }

  // Renders ZIP contents or Directory contents inside preview
  async renderArchiveOrDirTree(host, item) {
    this.log.info(`renderArchiveOrDirTree: path=${item.path} isDir=${item.isDir}`);
    host.replaceChildren();
    const listWrap = this.el("div", "ofm-archive-preview");

    const loading = this.el("div", "", this.t("Loading contents..."));
    loading.style.cssText = "padding:12px;color:var(--fm-text-muted);font-size:var(--os-text-xs)";
    listWrap.appendChild(loading);
    host.appendChild(listWrap);

    try {
      let files = null;

      try {
        const result = await this.rpc("FileManagerRpc.listDirectory", {
          directoryPath: item.path,
          showHidden: false
        });
        files = result?.files || [];
      } catch (archiveErr) {
        this.log.warn(`listDirectory for archive/directory failed: ${archiveErr.message}`);
        listWrap.replaceChildren();
        const fallback = this.el("div", "ofm-fallback-preview");
        fallback.append(
          this.el("i", "bi bi-file-zip-fill ofm-fallback-icon"),
          this.el("span", "", this.t("Archive preview not supported or failed")),
          this.el("span", "", this.t("Use \"Extract Here\" to view the contents"))
        );
        fallback.style.flex = "1";
        listWrap.appendChild(fallback);
        return;
      }

      listWrap.replaceChildren();
      if (!files || files.length === 0) {
        const empty = this.el("div", "ofm-fallback-preview");
        empty.append(
          this.el("i", "bi bi-folder2-open ofm-fallback-icon"),
          this.el("span", "", this.t("Empty"))
        );
        listWrap.appendChild(empty);
        return;
      }

      for (const f of files) {
        const row = this.el("div", "ofm-archive-item");
        const type = fileTypes.fileType(f.name || "");
        const iconClass = f.isDir ? "bi-folder-fill ofm-icon-dir" : `${type.icon} ${type.colorClass}`;
        row.append(this.el("i", `bi ${iconClass}`), this.el("span", "", f.name));
        if (f.size !== undefined) {
          const sz = this.el("span", "");
          sz.style.cssText = "margin-inline-start:auto;color:var(--fm-text-muted);font-size:calc(var(--os-text-base) * 0.714)";
          sz.textContent = this.app?.browser?.formatBytes?.(f.size) ?? "";
          row.appendChild(sz);
        }
        listWrap.appendChild(row);
      }
    } catch (err) {
      listWrap.replaceChildren();
      const errEl = this.el("div", "ofm-fallback-preview");
      errEl.append(
        this.el("i", "bi bi-exclamation-triangle-fill ofm-fallback-icon"),
        this.el("span", "", this.t("Failed to read contents: ") + err.message)
      );
      listWrap.appendChild(errEl);
    }
  }

  // Parses Markdown using marked.js with fallback to basic renderer
  renderMarkdown(host, text) {
    host.replaceChildren();
    let mdBody = text;
    let frontmatter = null;

    // Extract YAML frontmatter
    if (text.startsWith("---")) {
      const closingIdx = text.indexOf("---", 3);
      if (closingIdx !== -1) {
        const yamlBlock = text.substring(3, closingIdx).trim();
        mdBody = text.substring(closingIdx + 3).trim();
        frontmatter = {};
        for (const line of yamlBlock.split("\n")) {
          const colon = line.indexOf(":");
          if (colon > 0) {
            frontmatter[line.substring(0, colon).trim()] = line.substring(colon + 1).trim();
          }
        }
      }
    }

    // Frontmatter table
    if (frontmatter && Object.keys(frontmatter).length > 0) {
      const table = this.el("table", "ofm-frontmatter-table");
      for (const [key, val] of Object.entries(frontmatter)) {
        const row = this.el("tr");
        row.append(this.el("td", "ofm-frontmatter-key", key), this.el("td", "ofm-frontmatter-val", val));
        table.appendChild(row);
      }
      host.appendChild(table);
    }

    // Use marked.js if available for rich rendering
    const rendered = this.el("div", "ofm-md-body");
    try {
      const markedLib = window.marked;
      if (markedLib) {
        rendered.innerHTML = this.safeMarkdownHtml(markedLib.parse(mdBody, { breaks: true, gfm: true }));
      } else {
        // Dynamically load marked.js
        const script = document.createElement("script");
        script.src = "/vendor/marked.js";
        script.onload = () => {
          if (window.marked && host.contains(rendered)) {
            rendered.innerHTML = this.safeMarkdownHtml(window.marked.parse(mdBody, { breaks: true, gfm: true }));
          }
        };
        document.head.appendChild(script);
        // Show basic version while loading
        rendered.textContent = mdBody;
      }
    } catch (e) {
      this.log.warn("marked parse error:", e);
      rendered.textContent = mdBody;
    }
    host.appendChild(rendered);
  }

  /**
   * Markdown output with scripts, event handlers and javascript: links removed (usage: S2). Without the shared
   * DOMPurify the markup is escaped and shown as text, never inserted raw.
   */
  safeMarkdownHtml(html) {
    const purify = globalThis.window?.DOMPurify;
    if (typeof purify?.sanitize !== "function") return this.escapeHtml(html);
    return String(purify.sanitize(String(html ?? ""), {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "frame", "object", "embed", "link", "meta", "base"],
      FORBID_ATTR: ["style", "srcset"]
    }));
  }

  /**
   * An HTML file's markup and styles in a sandbox with scripts off, an opaque origin and no network (usage: S2):
   * no `allow-scripts`, no `allow-same-origin`, and a CSP that only admits inline styles and data: images.
   */
  async renderSandboxedHtml(content, item) {
    content.replaceChildren();
    if (item.size > 1024 * 1024) { this.renderSizeGateWarning(content, item); return null; }
    let html;
    try { html = await this.readTextFileSecurely(item.path); }
    catch (err) {
      content.replaceChildren(this.el("span", "ofm-preview-text", this.t("Error: ") + err.message));
      return null;
    }
    const iframe = this.el("iframe", "ofm-preview-iframe");
    iframe.setAttribute("sandbox", "");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("title", item.name);
    iframe.srcdoc = `<meta http-equiv="Content-Security-Policy" content="${FilePreviewPanel.HTML_PREVIEW_CSP}">${html}`;
    content.replaceChildren(iframe);
    return iframe;
  }

  static HTML_PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

  renderUnsupported(host, item) {
    host.replaceChildren();
    const fallback = this.el("div", "ofm-fallback-preview");
    
    const icon = this.el("i", "bi bi-file-earmark-binary-fill ofm-fallback-icon");
    const msg = this.el("span", "", this.t("No preview available for this file type"));
    const size = this.el("span", "", this.t("Size: ") + this.app.browser.formatBytes(item.size));
    
    fallback.append(icon, msg, size);
    host.appendChild(fallback);
  }

  renderSizeGateWarning(host, item) {
    host.replaceChildren();
    const warning = this.el("div", "ofm-fallback-preview");
    const icon = this.el("i", "bi bi-exclamation-triangle-fill ofm-fallback-icon");
    icon.style.color = "var(--os-warning, #f59e0b)";
    
    const msg = this.el("span", "", this.t("File is too large for inline preview"));
    const details = this.el("span", "", `${this.t("Size")}: ${this.app.browser.formatBytes(item.size)}. ${this.t("Loading this file could impact performance.")}`);
    
    const btn = this.button("ofm-preview-action-btn", '<i class="bi bi-pencil"></i> ' + this.t("Open in Text Editor"), () => {
      this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.TextEditor", filePath: item.path }).catch(() => {});
    });
    btn.style.marginBlockStart = "12px";

    warning.append(icon, msg, details, btn);
    host.appendChild(warning);
  }

  render() {
    return this.container;
  }

  async renderElement() {
    return this.container;
  }

  destroy() {
    if (this._escapeListener) {
      window.removeEventListener("keydown", this._escapeListener);
    }
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
    }
    super.destroy();
  }
}
