import { DesktopComponentBase } from "@appmage/app-sdk";

export class FileStatusBar extends DesktopComponentBase {
  static styles = `
    .ofm-statusbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 16px;
      background: var(--bs-secondary-bg);
      border-block-start: 1px solid var(--fm-border);
      font-size: var(--os-text-xs);
      color: var(--bs-secondary-color);
      min-block-size: 32px;
      user-select: none;
    }
    .ofm-status-left, .ofm-status-right {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .ofm-status-term-link {
      color: var(--fm-primary);
      text-decoration: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .ofm-status-term-link:hover {
      color: var(--fm-primary-hover);
    }
    .ofm-status-spinner {
      display: inline-block;
      inline-size: 12px;
      block-size: 12px;
      border: 2px solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      animation: spin 0.75s linear infinite;
    }
    @keyframes spin {
      to { transform: rotate(360deg); }
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.items = [];
    this.selected = [];
    this.searchLoading = false;
    
    this.applyStyles("FileStatusBar-style", this.constructor.styles);
  }

  async initialize() {
    this.container = this.el("footer", "ofm-statusbar");
    this.render();
    await super.initialize();
  }

  setStats(items, selected) {
    this.items = items;
    this.selected = selected;
    this.render();
  }

  setSearchLoading(loading) {
    this.searchLoading = loading;
    this.render();
  }

  setSearchError(code) {
    this.searchError = code || null;
    if (this.container) this.render();
  }

  render() {
    this.container.replaceChildren();

    const left = this.el("div", "ofm-status-left");
    if (this.searchError) {
      const error = this.el("span", "text-danger", `${this.t("Search files...")}: ${this.searchError}`);
      error.setAttribute("role", "alert");
      left.append(error);
    } else if (this.searchLoading) {
      const spinner = this.el("div", "ofm-status-spinner");
      const text = this.el("span", "", this.t("Searching directory..."));
      left.append(spinner, text);
    } else if (this.selected.length > 0) {
      const count = this.selected.length;
      const totalSize = this.selected.reduce((acc, curr) => acc + (curr.size || 0), 0);
      const sizeStr = this.app.browser.formatBytes(totalSize);
      left.appendChild(this.el("span", "", `${count} ` + this.t("items selected") + ` (${sizeStr})`));
    } else {
      const count = this.items.length;
      left.appendChild(this.el("span", "", `${count} ` + this.t("items in directory")));
    }
    this.container.appendChild(left);

    const right = this.el("div", "ofm-status-right");
    
    // Disk info
    const disk = this.el("span", "", this.t("Free space: 42 GB of 120 GB"));
    right.appendChild(disk);

    // Terminal Toggle Link
    const termLink = this.el("a", "ofm-status-term-link");
    const termKey = this.app.terminalExpanded ? "Close Terminal" : "Open Terminal";
    const termIcon = this.app.terminalExpanded ? "terminal-fill" : "terminal";
    termLink.innerHTML = `<i class="bi bi-${termIcon}"></i> <span data-i18n="${termKey}">${this.t(termKey)}</span>`;
    termLink.addEventListener("click", async () => {
      // the same verified executor path as the contract command; a failure is logged and recorded by run(), never thrown here
      await this.app.run("files.terminal.set-open", { open: !this.app.terminalExpanded });
      this.render();
    });
    right.appendChild(termLink);

    this.container.appendChild(right);
    return this.container;
  }

  async renderElement() {
    return this.container;
  }
}
