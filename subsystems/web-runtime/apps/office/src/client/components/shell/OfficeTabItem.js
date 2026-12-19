import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeTabItem extends DesktopComponentBase {
  static styles = `
    .oti-tab {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 6px 14px;
      height: 34px;
      border: 1px solid transparent;
      border-bottom: none;
      border-radius: 8px 8px 0 0;
      background: rgba(255, 255, 255, 0.03);
      color: var(--bs-secondary-color);
      font-size: var(--os-tab-size);
      cursor: pointer;
      user-select: none;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      position: relative;
      max-width: 220px;
      min-width: 120px;
    }
    .oti-tab:hover {
      background: rgba(255, 255, 255, 0.08);
      color: var(--bs-body-color);
    }
    .oti-tab.active {
      background: var(--bs-body-bg);
      color: var(--bs-body-color);
      border-color: var(--bs-border-color);
      font-weight: 600;
    }
    .oti-icon {
      font-size: var(--os-text-base);
      flex-shrink: 0;
    }
    .oti-icon.writer { color: #3b82f6; }
    .oti-icon.sheets { color: #10b981; }
    .oti-icon.slides { color: #f59e0b; }
    .oti-icon.pdf { color: #ef4444; }

    .oti-title {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .oti-dirty-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--os-accent);
      flex-shrink: 0;
      display: none;
    }
    .oti-tab.dirty .oti-dirty-dot {
      display: block;
    }
    .oti-close-btn {
      display: inline-grid;
      place-items: center;
      width: 18px;
      height: 18px;
      border-radius: var(--os-radius-xs);
      border: none;
      background: transparent;
      color: var(--bs-secondary-color);
      cursor: pointer;
      font-size: var(--os-text-xs);
      padding: 0;
      opacity: 0.7;
      transition: all var(--os-motion-duration-fast);
    }
    .oti-close-btn:hover {
      background: rgba(255, 255, 255, 0.15);
      color: var(--bs-body-color);
      opacity: 1;
    }
  `;

  constructor(session, controller, options = {}) {
    super(controller.shellApp);
    this.session = session;
    this.controller = controller;
    this.options = options;
  }

  render() {
    this.applyStyles("OfficeTabItem-style", this.constructor.styles);
    const tab = this.el("div", `oti-tab ${this.session.id === this.controller.state.activeSessionId ? "active" : ""} ${this.session.dirty ? "dirty" : ""}`);
    tab.dataset.sessionId = this.session.id;

    const iconMap = {
      writer: "bi-file-earmark-word oti-icon writer",
      sheets: "bi-file-earmark-excel oti-icon sheets",
      slides: "bi-file-earmark-slides oti-icon slides",
      pdf: "bi-file-earmark-pdf oti-icon pdf"
    };

    const icon = this.el("i", iconMap[this.session.type] || "bi-file-earmark oti-icon");
    const title = this.el("span", "oti-title", this.session.title);
    const dot = this.el("span", "oti-dirty-dot");
    const closeBtn = this.el("button", "oti-close-btn");
    closeBtn.innerHTML = '<i class="bi bi-x"></i>';
    closeBtn.title = (globalThis.translationManager?.t("Close tab (Ctrl+W)") ?? "Close tab (Ctrl+W)");

    tab.append(icon, title, dot, closeBtn);

    tab.onclick = (e) => {
      if (e.target.closest(".oti-close-btn")) {
        e.stopPropagation();
        void this.controller.closeTab(this.session.id);
        return;
      }
      this.controller.tabs.selectTab(this.session.id);
    };

    tab.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.options.onContextMenu?.(e, this.session);
    };

    this.element = tab;
    return this.element;
  }

  update() {
    if (!this.element) return;
    const isActive = this.session.id === this.controller.state.activeSessionId;
    this.element.classList.toggle("active", isActive);
    this.element.classList.toggle("dirty", Boolean(this.session.dirty));
    const titleEl = this.element.querySelector(".oti-title");
    if (titleEl) titleEl.textContent = this.session.title;
  }
}
