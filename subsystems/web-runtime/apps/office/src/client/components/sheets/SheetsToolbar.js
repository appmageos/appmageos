import { DesktopComponentBase } from "@appmage/app-sdk";

export class SheetsToolbar extends DesktopComponentBase {
  static styles = `
    .st-ribbon {
      display: flex;
      flex-direction: column;
      background: var(--os-surface-2, #181824);
      user-select: none;
      border-bottom: 1px solid var(--bs-border-color);
    }
    .st-tabs-row {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 0 12px;
      height: 28px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .st-tab-btn {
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
    .st-tab-btn:hover {
      color: var(--bs-body-color);
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .st-tab-btn.active {
      color: var(--os-success);
      background: var(--os-surface-2, #181824);
      font-weight: 600;
      border-bottom: 2px solid var(--os-success);
    }
    .st-content-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      min-height: 52px;
      overflow-x: auto;
    }
    .st-group {
      display: flex;
      align-items: center;
      gap: 4px;
      padding-inline-end: 8px;
      border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .st-btn {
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
    .st-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      border-color: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }
    .st-select {
      height: 28px;
      padding: 0 8px;
      border-radius: var(--os-radius-xs);
      border: 1px solid var(--bs-border-color);
      background: var(--os-surface-1, #13131e);
      color: var(--bs-body-color);
      font-size: var(--os-text-xs);
      outline: none;
    }
  `;

  constructor(controller) {
    super(controller.shellApp);
    this.controller = controller;
    this.activeTab = "Home";
  }

  render() {
    this.applyStyles("SheetsToolbar-style", this.constructor.styles);
    const ribbon = this.el("div", "st-ribbon");

    const tabsRow = this.el("div", "st-tabs-row");
    const tabs = ["Home", "Insert", "Formulas", "Data", "Review", "View"];

    for (const tName of tabs) {
      const tBtn = this.el("button", `st-tab-btn ${tName === this.activeTab ? "active" : ""}`, this.t(tName));
      tBtn.onclick = () => {
        this.activeTab = tName;
        this.renderRibbonContent(contentRow);
        tabsRow.querySelectorAll(".st-tab-btn").forEach(b => b.classList.remove("active"));
        tBtn.classList.add("active");
      };
      tabsRow.append(tBtn);
    }

    const contentRow = this.el("div", "st-content-row");
    this.renderRibbonContent(contentRow);

    ribbon.append(tabsRow, contentRow);
    this.element = ribbon;
    return this.element;
  }

  renderRibbonContent(container) {
    container.replaceChildren();

    const addBtn = (group, icon, label, title, onClick) => {
      const btn = this.el("button", "st-btn");
      btn.innerHTML = `<i class="bi ${icon}"></i>${label ? `<span>${label}</span>` : ""}`;
      btn.title = title || label;
      btn.onclick = onClick;
      group.append(btn);
      return btn;
    };

    if (this.activeTab === "Home") {
      // Clipboard
      const grpClip = this.el("div", "st-group");
      addBtn(grpClip, "bi-clipboard-check", "Paste", "Paste (Ctrl+V)", () => this.controller.commands.execute("office.paste"));
      addBtn(grpClip, "bi-scissors", "", "Cut (Ctrl+X)", () => this.controller.commands.execute("office.cut"));
      addBtn(grpClip, "bi-clipboard", "", "Copy (Ctrl+C)", () => this.controller.commands.execute("office.copy"));
      container.append(grpClip);

      // Font & Borders
      const grpFont = this.el("div", "st-group");
      addBtn(grpFont, "bi-type-bold", "", "Bold (Ctrl+B)", () => {});
      addBtn(grpFont, "bi-type-italic", "", "Italic (Ctrl+I)", () => {});
      addBtn(grpFont, "bi-border-all", "", "Borders", () => {});
      addBtn(grpFont, "bi-paint-bucket", "", "Fill Color", () => {});
      container.append(grpFont);

      // Alignment & Merge
      const grpAlign = this.el("div", "st-group");
      addBtn(grpAlign, "bi-text-left", "", "Align Left", () => {});
      addBtn(grpAlign, "bi-text-center", "", "Center", () => {});
      addBtn(grpAlign, "bi-text-right", "", "Align Right", () => {});
      addBtn(grpAlign, "bi-card-heading", "Merge & Center", "Merge and Center", () => {});
      addBtn(grpAlign, "bi-arrow-return-left", "Wrap Text", "Wrap Text", () => {});
      container.append(grpAlign);

      // Number Formatting
      const grpNum = this.el("div", "st-group");
      const numFormat = this.el("select", "st-select");
      ["General", "Number", "Currency ($)", "Percentage (%)", "Short Date", "Time"].forEach(fmt => {
        const opt = this.el("option", "", fmt);
        opt.value = fmt;
        numFormat.append(opt);
      });
      grpNum.append(numFormat);
      addBtn(grpNum, "bi-currency-dollar", "", "Currency ($)", () => {});
      addBtn(grpNum, "bi-percent", "", "Percent (%)", () => {});
      addBtn(grpNum, "bi-hash", "", "Comma Separator", () => {});
      container.append(grpNum);

      // Calculations / AutoSum
      const grpCalc = this.el("div", "st-group");
      addBtn(grpCalc, "bi-calculator", "AutoSum", "AutoSum (Alt+=)", () => {});
      addBtn(grpCalc, "bi-sort-alpha-down", "Sort", "Sort & Filter", () => {});
      addBtn(grpCalc, "bi-search", "Find", "Find & Replace (Ctrl+F)", () => this.controller.commands.execute("office.find"));
      container.append(grpCalc);
    } else if (this.activeTab === "Insert") {
      const grp = this.el("div", "st-group");
      addBtn(grp, "bi-table", "Table", "Insert Table", () => {});
      addBtn(grp, "bi-bar-chart", "Chart", "Insert Chart", () => {});
      addBtn(grp, "bi-link-45deg", "Link", "Insert Link (Ctrl+K)", () => {});
      container.append(grp);
    } else if (this.activeTab === "Formulas") {
      const grp = this.el("div", "st-group");
      addBtn(grp, "bi-calculator", "Insert Function (fx)", "Function Wizard", () => {});
      addBtn(grp, "bi-plus-slash-minus", "AutoSum", "AutoSum", () => {});
      addBtn(grp, "bi-cash", "Financial", "Financial Functions", () => {});
      addBtn(grp, "bi-cpu", "Logical", "Logical Functions", () => {});
      container.append(grp);
    } else if (this.activeTab === "Data") {
      const grp = this.el("div", "st-group");
      addBtn(grp, "bi-sort-alpha-down", "Sort A to Z", "Sort Ascending", () => {});
      addBtn(grp, "bi-sort-alpha-up", "Sort Z to A", "Sort Descending", () => {});
      addBtn(grp, "bi-funnel", "Filter", "Toggle Filter", () => {});
      addBtn(grp, "bi-check-circle", "Data Validation", "Data Validation Rules", () => {});
      container.append(grp);
    } else if (this.activeTab === "View") {
      const grp = this.el("div", "st-group");
      addBtn(grp, "bi-grid-3x3", "Gridlines", "Toggle Gridlines", () => {});
      addBtn(grp, "bi-layout-sidebar-inset", "Freeze Panes", "Freeze Rows / Columns", () => {});
      addBtn(grp, "bi-zoom-in", "Zoom In", "Zoom In (Ctrl++)", () => this.controller.adjustZoom(0.1));
      addBtn(grp, "bi-zoom-out", "Zoom Out", "Zoom Out (Ctrl+-)", () => this.controller.adjustZoom(-0.1));
      container.append(grp);
    }
  }

  updateState(session) {}
}
