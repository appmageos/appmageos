import { DesktopComponentBase } from "@appmage/app-sdk";

export class SlidesToolbar extends DesktopComponentBase {
  static styles = `
    .slt-ribbon {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-2, #181824);
      user-select: none;
      border-bottom: 1px solid var(--bs-border-color);
    }
    .slt-tabs-row {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 0 12px;
      height: 28px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .slt-tab-btn {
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
    .slt-tab-btn:hover {
      color: var(--bs-body-color);
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .slt-tab-btn.active {
      color: var(--os-warning);
      background: var(--os-surface-2, #181824);
      font-weight: 600;
      border-bottom: 2px solid var(--os-warning);
    }
    .slt-content-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      min-height: 52px;
      overflow-x: auto;
    }
    .slt-group {
      display: flex;
      align-items: center;
      gap: 4px;
      padding-inline-end: 8px;
      border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .slt-btn {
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
    .slt-btn:hover {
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
    this.applyStyles("SlidesToolbar-style", this.constructor.styles);
    const ribbon = this.el("div", "slt-ribbon");

    const tabsRow = this.el("div", "slt-tabs-row");
    const tabs = ["Home", "Insert", "Design", "Transitions", "Slide Show", "Review", "View"];

    for (const tName of tabs) {
      const tBtn = this.el("button", `slt-tab-btn ${tName === this.activeTab ? "active" : ""}`, this.t(tName));
      tBtn.onclick = () => {
        this.activeTab = tName;
        this.renderRibbonContent(contentRow);
        tabsRow.querySelectorAll(".slt-tab-btn").forEach(b => b.classList.remove("active"));
        tBtn.classList.add("active");
      };
      tabsRow.append(tBtn);
    }

    const contentRow = this.el("div", "slt-content-row");
    this.renderRibbonContent(contentRow);

    ribbon.append(tabsRow, contentRow);
    this.element = ribbon;
    return this.element;
  }

  renderRibbonContent(container) {
    container.replaceChildren();

    const addBtn = (group, icon, label, title, onClick) => {
      const btn = this.el("button", "slt-btn");
      btn.innerHTML = `<i class="bi ${icon}"></i>${label ? `<span>${label}</span>` : ""}`;
      btn.title = title || label;
      btn.onclick = onClick;
      group.append(btn);
      return btn;
    };

    if (this.activeTab === "Home") {
      const grpSlides = this.el("div", "slt-group");
      addBtn(grpSlides, "bi-file-earmark-plus", "New Slide", "New Slide (Ctrl+M)", () => {});
      addBtn(grpSlides, "bi-layout-sidebar", "Layout", "Slide Layout", () => {});
      container.append(grpSlides);

      const grpDraw = this.el("div", "slt-group");
      addBtn(grpDraw, "bi-fonts", "Text Box", "Add Text Box", () => {});
      addBtn(grpDraw, "bi-shapes", "Shapes", "Basic Shapes", () => {});
      addBtn(grpDraw, "bi-paint-bucket", "", "Fill Color", () => {});
      container.append(grpDraw);

      const grpArrange = this.el("div", "slt-group");
      addBtn(grpArrange, "bi-front", "Bring Front", "Bring to Front (Ctrl+Shift+])", () => {});
      addBtn(grpArrange, "bi-back", "Send Back", "Send to Back (Ctrl+Shift+[)", () => {});
      addBtn(grpArrange, "bi-grid", "Group", "Group (Ctrl+G)", () => {});
      container.append(grpArrange);
    } else if (this.activeTab === "Insert") {
      const grp = this.el("div", "slt-group");
      addBtn(grp, "bi-image", "Picture", "Insert Picture", () => {});
      addBtn(grp, "bi-table", "Table", "Insert Table", () => {});
      addBtn(grp, "bi-bar-chart", "Chart", "Insert Chart", () => {});
      container.append(grp);
    } else if (this.activeTab === "Design") {
      const grp = this.el("div", "slt-group");
      addBtn(grp, "bi-palette", "Themes", "Slide Themes", () => {});
      addBtn(grp, "bi-aspect-ratio", "Slide Size", "16:9 Widescreen / 4:3 Standard", () => {});
      container.append(grp);
    } else if (this.activeTab === "Slide Show") {
      const grp = this.el("div", "slt-group");
      addBtn(grp, "bi-play-fill", "From Beginning", "Start from Slide 1 (F5)", () => {});
      addBtn(grp, "bi-skip-forward-fill", "From Current", "Present from Current (Shift+F5)", () => {});
      container.append(grp);
    } else if (this.activeTab === "View") {
      const grp = this.el("div", "slt-group");
      addBtn(grp, "bi-card-text", "Notes Pane", "Toggle Speaker Notes", () => {});
      addBtn(grp, "bi-zoom-in", "Zoom In", "Zoom In (Ctrl++)", () => this.controller.adjustZoom(0.1));
      addBtn(grp, "bi-zoom-out", "Zoom Out", "Zoom Out (Ctrl+-)", () => this.controller.adjustZoom(-0.1));
      container.append(grp);
    }
  }

  updateState(session) {}
}
