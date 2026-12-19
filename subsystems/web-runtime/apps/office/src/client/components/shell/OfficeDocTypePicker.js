import { DesktopComponentBase } from "@appmage/app-sdk";

export class OfficeDocTypePicker extends DesktopComponentBase {
  static styles = `
    .odp-popover {
      position: fixed;
      z-index: 10000;
      background: var(--os-surface-2, #1c1d29);
      border: 1px solid var(--bs-border-color);
      border-radius: var(--os-radius-sm);
      padding: 6px;
      box-shadow: var(--os-shadow-lg, 0 12px 36px rgba(0, 0, 0, 0.6));
      min-width: 240px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      user-select: none;
      backdrop-filter: blur(16px);
      animation: odp-in var(--os-motion-duration-fast) cubic-bezier(0.16, 1, 0.3, 1);
    }
    @keyframes odp-in {
      from { opacity: 0; transform: translateY(-6px) scale(0.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .odp-title {
      font-size: var(--os-text-2xs);
      font-weight: 600;
      color: var(--bs-secondary-color);
      padding: 6px 10px 4px;
      text-transform: uppercase;
      letter-spacing: 0.6px;
    }
    .odp-item {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 8px 12px;
      border-radius: var(--os-radius-sm);
      border: none;
      background: transparent;
      color: var(--bs-body-color);
      font-size: var(--os-text-sm);
      font-weight: 500;
      cursor: pointer;
      text-align: start;
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
      width: 100%;
    }
    .odp-item:hover, .odp-item:focus-visible {
      background: var(--os-hover-bg, rgba(255, 255, 255, 0.08));
      outline: none;
    }
    .odp-icon {
      font-size: var(--os-text-lg);
      display: grid;
      place-items: center;
      width: 24px;
    }
    .odp-icon.word { color: #3b82f6; }
    .odp-icon.excel { color: #10b981; }
    .odp-icon.slides { color: #f97316; }
    .odp-icon.pdf { color: #ef4444; }
    .odp-icon.folder { color: #f59e0b; }
    .odp-details {
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      min-width: 0;
    }
    .odp-name {
      font-size: var(--os-text-sm);
      line-height: 1.2;
    }
    .odp-ext {
      font-size: var(--os-text-2xs);
      color: var(--bs-secondary-color);
      margin-top: 2px;
    }
    .odp-divider {
      height: 1px;
      background: var(--bs-border-color);
      margin: 4px 0;
    }
  `;

  constructor(app, onSelect) {
    super(app);
    this.app = app;
    this.onSelect = onSelect;
    this.element = null;
    this._onOutsideClick = this._handleOutsideClick.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);
  }

  show(anchorEl) {
    this.hide();
    this.applyStyles("OfficeDocTypePicker-style", this.constructor.styles);

    const pop = this.el("div", "odp-popover");
    pop.setAttribute("role", "menu");
    pop.setAttribute("aria-label", (globalThis.translationManager?.t("New document options") ?? "New document options"));

    const title = this.el("div", "odp-title", this.t("Create New Document"));
    pop.append(title);

    const options = [
      { type: "writer", name: this.t("Word Document"), ext: ".docx, .odt", icon: "bi-file-earmark-word-fill", color: "word" },
      { type: "sheets", name: this.t("Excel Spreadsheet"), ext: ".xlsx, .ods, .csv", icon: "bi-file-earmark-spreadsheet-fill", color: "excel" },
      { type: "slides", name: this.t("PowerPoint Presentation"), ext: ".pptx, .odp", icon: "bi-file-earmark-slides-fill", color: "slides" },
      { divider: true },
      { type: "open", name: this.t("Open File from Device…"), ext: this.t("DOCX, XLSX, PPTX, PDF"), icon: "bi-folder2-open", color: "folder" },
      { type: "pdf", name: this.t("Open PDF Document…"), ext: ".pdf", icon: "bi-file-earmark-pdf-fill", color: "pdf" }
    ];

    for (const opt of options) {
      if (opt.divider) {
        pop.append(this.el("div", "odp-divider"));
        continue;
      }
      const item = this.el("button", "odp-item");
      item.setAttribute("role", "menuitem");
      item.innerHTML = `
        <span class="odp-icon ${opt.color}"><i class="bi ${opt.icon}"></i></span>
        <div class="odp-details">
          <span class="odp-name">${opt.name}</span>
          <span class="odp-ext">${opt.ext}</span>
        </div>
      `;
      item.onclick = (e) => {
        e.stopPropagation();
        this.hide();
        this.onSelect?.(opt.type);
      };
      pop.append(item);
    }

    document.body.append(pop);
    this.element = pop;

    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - 260));
      const top = Math.min(rect.bottom + 4, window.innerHeight - 300);
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    } else {
      pop.style.left = `calc(50vw - 120px)`;
      pop.style.top = `80px`;
    }

    setTimeout(() => {
      window.addEventListener("pointerdown", this._onOutsideClick, { capture: true });
      window.addEventListener("keydown", this._onKeyDown);
      pop.querySelector("button")?.focus();
    }, 10);
  }

  hide() {
    if (this.element) {
      this.element.remove();
      this.element = null;
      window.removeEventListener("pointerdown", this._onOutsideClick, { capture: true });
      window.removeEventListener("keydown", this._onKeyDown);
    }
  }

  _handleOutsideClick(e) {
    if (this.element && !this.element.contains(e.target)) {
      this.hide();
    }
  }

  _handleKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      this.hide();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const buttons = [...(this.element?.querySelectorAll("button") || [])];
      const idx = buttons.indexOf(document.activeElement);
      const nextIdx = e.key === "ArrowDown" ? (idx + 1) % buttons.length : (idx - 1 + buttons.length) % buttons.length;
      buttons[nextIdx]?.focus();
    }
  }
}
