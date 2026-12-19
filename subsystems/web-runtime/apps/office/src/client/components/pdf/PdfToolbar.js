import { DesktopComponentBase } from "@appmage/app-sdk";

export class PdfToolbar extends DesktopComponentBase {
  static styles = `
    .pt-ribbon {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-2, #181824);
      user-select: none;
      border-bottom: 1px solid var(--bs-border-color);
    }
    .pt-tabs-row {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 0 12px;
      height: 28px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .pt-tab-btn {
      background: transparent;
      border: none;
      color: var(--bs-secondary-color);
      padding: 3px 10px;
      border-radius: 4px 4px 0 0;
      font-size: var(--os-text-xs);
      cursor: pointer;
      font-weight: var(--os-button-weight);
      transition: all var(--os-motion-duration-fast);
    }
    .pt-tab-btn:hover {
      color: var(--bs-body-color);
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .pt-tab-btn.active {
      color: var(--os-danger);
      background: var(--os-surface-2, #181824);
      font-weight: 600;
      border-bottom: 2px solid var(--os-danger);
    }
    .pt-content-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      min-height: 52px;
      overflow-x: auto;
    }
    .pt-group {
      display: flex;
      align-items: center;
      gap: 4px;
      padding-inline-end: 8px;
      border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .pt-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      min-width: 28px;
      height: var(--os-button-height);
      padding: 0 6px;
      border-radius: var(--os-button-radius);
      border: 1px solid transparent;
      background: transparent;
      color: var(--bs-body-color);
      font-size: var(--os-button-size);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast);
    }
    .pt-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      border-color: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.activeTab = "Home";
  }

  render() {
    this.applyStyles("PdfToolbar-style", this.constructor.styles);
    const ribbon = this.el("div", "pt-ribbon");

    const tabsRow = this.el("div", "pt-tabs-row");
    const tabs = ["Home", "Annotations", "Organize", "Sign & Fill", "View"];

    for (const tName of tabs) {
      const tBtn = this.el("button", `pt-tab-btn ${tName === this.activeTab ? "active" : ""}`, this.t(tName));
      tBtn.onclick = () => {
        this.activeTab = tName;
        this.renderRibbonContent(contentRow);
        tabsRow.querySelectorAll(".pt-tab-btn").forEach(b => b.classList.remove("active"));
        tBtn.classList.add("active");
      };
      tabsRow.append(tBtn);
    }

    const contentRow = this.el("div", "pt-content-row");
    this.renderRibbonContent(contentRow);

    ribbon.append(tabsRow, contentRow);
    this.element = ribbon;
    return this.element;
  }

  renderRibbonContent(container) {
    container.replaceChildren();

    const addBtn = (group, icon, label, title, onClick) => {
      const btn = this.el("button", "pt-btn");
      btn.innerHTML = `<i class="bi ${icon}"></i>${label ? `<span>${label}</span>` : ""}`;
      btn.title = title || label;
      btn.onclick = onClick;
      group.append(btn);
      return btn;
    };

    if (this.activeTab === "Home") {
      const grp = this.el("div", "pt-group");
      addBtn(grp, "bi-cursor", "Select", "Text Select Mode", () => {});
      addBtn(grp, "bi-search", "Find", "Search in Document (Ctrl+F)", () => this.controller.commands.execute("office.find"));
      addBtn(grp, "bi-printer", "Print", "Print PDF (Ctrl+P)", () => this.controller.commands.execute("office.print"));
      container.append(grp);

      const grpNav = this.el("div", "pt-group");
      addBtn(grpNav, "bi-chevron-up", "Prev", "Previous Page (PageUp)", () => {});
      addBtn(grpNav, "bi-chevron-down", "Next", "Next Page (PageDown)", () => {});
      container.append(grpNav);
    } else if (this.activeTab === "Annotations") {
      const grp = this.el("div", "pt-group");
      addBtn(grp, "bi-highlighter", "Highlight", "Highlight Text (Ctrl+Alt+H)", () => {});
      addBtn(grp, "bi-pen", "Draw Ink", "Freehand Drawing", () => {});
      addBtn(grp, "bi-fonts", "Add Text", "Add Free Text", () => {});
      addBtn(grp, "bi-chat-left-text", "Comment", "Add Sticky Note", () => {});
      container.append(grp);
    } else if (this.activeTab === "Organize") {
      const grp = this.el("div", "pt-group");
      addBtn(grp, "bi-arrow-clockwise", "Rotate Right", "Rotate Clockwise", () => {});
      addBtn(grp, "bi-trash", "Delete Page", "Delete Active Page", () => {});
      addBtn(grp, "bi-plus-circle", "Insert Page", "Insert Blank Page", () => {});
      addBtn(grp, "bi-files", "Merge PDF", "Merge Another PDF", () => {});
      container.append(grp);
    } else if (this.activeTab === "Sign & Fill") {
      const grp = this.el("div", "pt-group");
      addBtn(grp, "bi-pen-fill", "Add Signature", "Draw / Type Signature", () => {});
      addBtn(grp, "bi-check2-square", "Checkmark", "Add Checkmark", () => {});
      container.append(grp);
    } else if (this.activeTab === "View") {
      const grp = this.el("div", "pt-group");
      addBtn(grp, "bi-zoom-in", "Zoom In", "Zoom In (Ctrl++)", () => this.controller.adjustZoom(0.1));
      addBtn(grp, "bi-zoom-out", "Zoom Out", "Zoom Out (Ctrl+-)", () => this.controller.adjustZoom(-0.1));
      addBtn(grp, "bi-arrows-angle-expand", "Fit Width", "Fit to Page Width (Ctrl+0)", () => this.controller.setZoom(1.0));
      container.append(grp);
    }
  }

  updateState(session) {}
}
