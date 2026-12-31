import { OfficeRibbonBarBase } from "../../core/OfficeRibbonBarBase.js";

export class SheetsRibbonBar extends OfficeRibbonBarBase {
  static styles = `${OfficeRibbonBarBase.styles}
    .srb-formula-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      background: var(--os-surface-1, var(--bs-tertiary-bg, #13131e));
      border-top: 1px solid var(--os-border-color, rgba(128, 128, 128, 0.15));
      border-bottom: 1px solid var(--os-border-color, var(--bs-border-color, rgba(128, 128, 128, 0.2)));
      font-size: var(--os-text-sm, 13px);
    }
    .srb-cell-coord {
      width: 68px;
      height: 28px;
      background: var(--os-surface-0, var(--bs-body-bg, #1c1d29));
      border: 1px solid var(--os-border-color, var(--bs-border-color, rgba(128, 128, 128, 0.25)));
      border-radius: var(--os-radius-sm, 6px);
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      text-align: center;
      font-weight: 600;
      font-size: var(--os-text-xs, 12px);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .srb-fx-icon {
      font-style: italic;
      font-weight: 700;
      color: var(--os-text-secondary, var(--bs-secondary-color, rgba(255, 255, 255, 0.6)));
      font-size: var(--os-text-base, 14px);
      padding: 0 4px;
      user-select: none;
    }
    .srb-formula-input {
      flex: 1 1 auto;
      height: 28px;
      background: var(--os-surface-0, var(--bs-body-bg, #1c1d29));
      border: 1px solid var(--os-border-color, var(--bs-border-color, rgba(128, 128, 128, 0.25)));
      border-radius: var(--os-field-radius);
      padding: 0 10px;
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-family: var(--os-font-ui);
      font-size: var(--os-field-size);
      outline: none;
    }
    .srb-filter-note { flex: 0 0 auto; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-xs, 12px); }
    .srb-filter-note:empty { display: none; }
    .srb-formula-note { flex: 0 1 auto; max-inline-size: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--os-text-secondary, var(--bs-secondary-color)); font-size: var(--os-text-xs, 12px); }
    .srb-formula-note:empty { display: none; }
    .srb-formula-input:focus {
      border-color: var(--os-accent-green, #10b981);
    }
  `;

  constructor(documentComponent) {
    super(documentComponent, "Home");
    this.setTabs(["Home", "Formulas", "Data", "View"]);
    this.cellCoord = "A1";
    this.formulaValue = "";
    this.applyStyles("SheetsRibbonBar-style", this.constructor.styles);
  }

  render() {
    const root = super.render();

    // Append Excel Formula Bar
    const formulaBar = this.el("div", "srb-formula-bar");
    this.coordEl = this.el("div", "srb-cell-coord", this.cellCoord);
    const fxIcon = this.el("span", "srb-fx-icon", "fx");
    this.formulaInput = this.el("input", "srb-formula-input");
    this.formulaInput.placeholder = this.t("Enter value or formula (=SUM, =AVERAGE, =IF)");

    this.formulaInput.onkeydown = (e) => {
      if (e.key === "Enter") {
        this.documentComponent.applyFormula(this.formulaInput.value);
      }
    };

    this.filterNote = this.el("span", "srb-filter-note");
    this.filterNote.setAttribute("role", "status");
    this.formulaNote = this.el("span", "srb-formula-note");
    this.formulaNote.setAttribute("role", "status");
    formulaBar.append(this.coordEl, fxIcon, this.formulaInput, this.formulaNote, this.filterNote);
    root.append(formulaBar);

    return root;
  }

  /** Rows are hidden by a filter: said all the time, so nobody takes them for lost. */
  showFilter(text) { if (this.filterNote) this.filterNote.textContent = text; }

  updateSelection(coord, val = "", note = "") {
    this.cellCoord = coord || "A1";
    this.formulaValue = val || "";
    if (this.coordEl) this.coordEl.textContent = this.cellCoord;
    if (this.formulaInput) this.formulaInput.value = this.formulaValue;
    if (this.formulaNote) this.formulaNote.textContent = this.formulaNote.title = note;
  }

  buildTabContent(tabName, container) {
    const doc = this.documentComponent;

    if (tabName === "Home") {
      const grpClip = this.createGroup(container);
      this.addButton(grpClip, "bi-arrow-counterclockwise", "", "Undo (Ctrl+Z)", () => doc.undo());
      this.addButton(grpClip, "bi-arrow-clockwise", "", "Redo (Ctrl+Y)", () => doc.redo());
      this.addSeparator(grpClip);
      this.addButton(grpClip, "bi-clipboard-check", "Paste", "Paste (Ctrl+V)", () => doc.paste());
      this.addButton(grpClip, "bi-scissors", "", "Cut (Ctrl+X)", () => doc.cut());
      this.addButton(grpClip, "bi-clipboard", "", "Copy (Ctrl+C)", () => doc.copy());

      const grpFont = this.createGroup(container);
      const fonts = ["Carlito", "Liberation Sans", "Arial", "Courier New"];
      this.addSelect(grpFont, fonts, "Carlito", (f) => doc.setFontFamily(f), "Font");
      const sizes = ["9", "10", "11", "12", "14", "16", "18", "20", "24"];
      this.addSelect(grpFont, sizes, "11", (s) => doc.setFontSize(s), "Font size");

      this.addButton(grpFont, "bi-type-bold", "", "Bold (Ctrl+B)", () => doc.toggleBold());
      this.addButton(grpFont, "bi-type-italic", "", "Italic (Ctrl+I)", () => doc.toggleItalic());
      this.addButton(grpFont, "bi-type-underline", "", "Underline (Ctrl+U)", () => doc.toggleUnderline());
      this.addButton(grpFont, "bi-paint-bucket", "", "Fill Color", () => doc.setFillColor("#fef08a"));

      const grpAlign = this.createGroup(container);
      this.addButton(grpAlign, "bi-text-left", "", "Align Left", () => doc.setAlignment("left"));
      this.addButton(grpAlign, "bi-text-center", "", "Center", () => doc.setAlignment("center"));
      this.addButton(grpAlign, "bi-text-right", "", "Align Right", () => doc.setAlignment("right"));
      this.addSeparator(grpAlign);
      this.addButton(grpAlign, "bi-grid-3x3", "Borders", "Cell Borders", () => doc.toggleBorders());
      this.addButton(grpAlign, "bi-distribute-horizontal", "Merge", "Merge Cells", () => doc.mergeCells());

      const grpNum = this.createGroup(container);
      this.addButton(grpNum, "bi-cash-coin", "", "Currency Format", () => doc.formatNumber("currency"));
      this.addButton(grpNum, "bi-percent", "%", "Percentage", () => doc.formatNumber("percent"));

      const grpLines = this.createGroup(container);
      this.addButton(grpLines, "bi-plus-square", "Insert row", "Insert rows above the selected ones", () => doc.insertLines("row"));
      this.addButton(grpLines, "bi-plus-square-dotted", "Insert column", "Insert columns before the selected ones", () => doc.insertLines("column"));
      this.addButton(grpLines, "bi-dash-square", "Delete rows", "Delete the selected rows", () => doc.removeLines("row"));
      this.addButton(grpLines, "bi-dash-square-dotted", "Delete columns", "Delete the selected columns", () => doc.removeLines("column"));

    } else if (tabName === "Formulas") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-plus-slash-minus", "AutoSum", "Insert SUM Formula", () => doc.insertFormula("SUM"));
      this.addButton(grp, "bi-calculator", "Average", "Insert AVERAGE Formula", () => doc.insertFormula("AVERAGE"));
      this.addButton(grp, "bi-sort-numeric-down", "Count", "Insert COUNT Formula", () => doc.insertFormula("COUNT"));
      this.addButton(grp, "bi-arrow-up-right", "Max", "Insert MAX Formula", () => doc.insertFormula("MAX"));
      this.addButton(grp, "bi-arrow-down-right", "Min", "Insert MIN Formula", () => doc.insertFormula("MIN"));

    } else if (tabName === "Data") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-sort-alpha-down", "Sort A-Z", "Sort Ascending", () => doc.sort(true));
      this.addButton(grp, "bi-sort-alpha-up-alt", "Sort Z-A", "Sort Descending", () => doc.sort(false));
      this.addButton(grp, "bi-funnel", "Filter", "Choose which rows to show by the selected column", () => doc.toggleFilter());
      this.addButton(grp, "bi-eye", "Show all rows", "Take the filter away", () => doc.showAllRows());

    } else if (tabName === "View") {
      const grp = this.createGroup(container);
      this.addButton(grp, "bi-zoom-in", "Zoom In", "Zoom In", () => doc.adjustZoom(0.1));
      this.addButton(grp, "bi-zoom-out", "Zoom Out", "Zoom Out", () => doc.adjustZoom(-0.1));
    }
  }
}
