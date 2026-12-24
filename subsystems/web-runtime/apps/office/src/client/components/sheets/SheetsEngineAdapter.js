import { DesktopComponentBase, contractError } from "@appmage/app-sdk";
import { SheetsRibbonBar } from "./SheetsRibbonBar.js";
import { XlsxWorkbook } from "./XlsxWorkbook.js";
import { DelimitedText } from "./DelimitedText.js";
import { readForeignWorkbook } from "./ForeignWorkbook.js";
import { CellEditor } from "./CellEditor.js";
import { fromEditText, toEditText } from "./CellInput.js";
import { cellName, parseRange } from "./FormulaText.js";
import { decodeText, encodeText } from "../../core/OfficeFormats.js";

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const STRING = 1, NUMBER = 2, MUTATION = 2;
const TEXT_STYLE = "plain-text";   // csv cells: what is typed is what is stored

/** Changes of the grid that end up in the file. */
const SAVED = new Set(["set-range-values", "set-worksheet-row-height", "set-worksheet-col-width", "add-worksheet-merge", "remove-worksheet-merge", "insert-sheet", "remove-sheet",
  "set-worksheet-name", "set-worksheet-order", "insert-row", "insert-col", "remove-rows", "remove-col", "move-range", "move-rows", "move-columns", "reorder-range"].map(name => `sheet.mutation.${name}`));
/** Changes that move cells to another place, so a position no longer names the cell of the file it was. */
const MOVES = { "insert-row": 1, "insert-col": 1, "remove-rows": 1, "remove-col": 1, "move-range": 1, "move-rows": 1, "move-columns": 1, "reorder-range": 1 };
const SHEETS = { "insert-sheet": "add-sheet", "remove-sheet": "remove-sheet", "set-worksheet-name": "rename-sheet", "set-worksheet-order": "order-sheets" };
/** Changes the file would not keep: they are refused with a word why instead of being lost on save. */
const NOT_SAVED = new Set(["add-range-protection", "add-worksheet-protection", "set-worksheet-protection", "set-range-protection", "set-col-hidden", "set-row-hidden", "set-col-visible", "set-row-visible",
  "set-frozen", "set-tab-color", "set-worksheet-hidden", "set-worksheet-right-to-left", "toggle-gridlines", "set-gridlines-color", "register-worksheet-range-theme-style", "set-worksheet-range-theme-style", "set-worksheet-default-style", "set.numfmt"].map(name => `sheet.mutation.${name}`));

async function loadScript(src) {
  if (document.querySelector(`script[src="${src}"]`)) return;
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

export class SheetsEngineAdapter extends DesktopComponentBase {
  static styles = `
    .oof-sheets-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      overflow: hidden;
      position: relative;
      background: var(--os-surface-0, var(--bs-body-bg, #0f0f14));
    }
    .oof-sheets-canvas-wrap {
      flex: 1 1 auto;
      min-block-size: 0;
      position: relative;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    /* cells are drawn with their own colors, black when none is set: the sheet is paper, in dark themes too */
    .oof-sheets-canvas-wrap canvas { background: var(--os-on-color); }
    /* Hide default Univer header since custom Ribbon Bar is used */
    .oof-sheets-canvas-wrap .univer-header-layout,
    .oof-sheets-canvas-wrap .univer-workbench-header {
      display: none !important;
    }
    .oof-cell-editor {
      position: absolute;
      z-index: 20;
      margin: 0;
      padding: 1px 3px;
      box-sizing: border-box;
      border: 2px solid var(--os-accent);
      border-radius: 0;
      background: var(--os-on-color);
      color: #111827;
      font-family: var(--os-font-ui);
      line-height: 1.25;
      resize: none;
      overflow: hidden;
      outline: none;
      white-space: pre;
    }
    .oof-cell-editor[hidden] { display: none; }
    .oof-sheets-canvas-wrap .univer-workbench {
      flex: 1 1 auto;
      height: 100% !important;
      width: 100% !important;
    }
  `;

  constructor(session, shellApp) {
    super(shellApp);
    this.session = session;
    this._disposed = false;
    this.documentVersion = 0;
    this.saveAsOnly = null;
    this.shellApp = shellApp;
    this.container = null;
    this.univerInstance = null;
    this.univerAPI = null;
    this.currentWorkbook = null;
    this.vendor = null;
    this.ribbonBar = new SheetsRibbonBar(this);
  }

  loadVendor() { return import(new URL("../../vendor/entry-sheets.js", import.meta.url).href); }

  async mount(containerElement) {
    if (this._disposed) return;
    this.container = containerElement;
    this.applyStyles("SheetsEngineAdapter-style", this.constructor.styles);

    const root = this.el("div", "oof-sheets-root");

    // 1. Mount Excel Ribbon Bar + Formula Bar
    const ribbonEl = this.ribbonBar.render();
    root.append(ribbonEl);

    // 2. Mount Sheets Canvas Wrapper
    this.canvasWrapper = this.el("div", "oof-sheets-canvas-wrap");
    root.append(this.canvasWrapper);

    this.container.replaceChildren(root);

    // Dynamically load bundled Univer Sheets vendor module
    if (!this.vendor) {
      const vendor = await this.loadVendor();
      if (this._disposed) return;
      this.vendor = vendor;
      this.loadStylesheet(new URL("../../vendor/entry-sheets.css", import.meta.url).href);
    }
  }

  loadStylesheet(href) {
    if (!document.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = href;
      document.head.append(link);
    }
  }

  initUniver(workbookData) {
    const {
      Univer,
      UniverInstanceType,
      UniverRenderEnginePlugin,
      UniverUIPlugin,
      UniverDocsPlugin,
      UniverDocsUIPlugin,
      UniverSheetsPlugin,
      UniverSheetsUIPlugin,
      Tools,
      LocaleType,
      UniverDesignEnUS,
      UniverUIEnUS,
      UniverDocsUIEnUS,
      UniverSheetsEnUS,
      UniverSheetsUIEnUS
    } = this.vendor;

    this.destroyUniver();

    const locales = {
      [LocaleType.EN_US]: Tools.deepMerge({}, UniverDesignEnUS, UniverUIEnUS, UniverDocsUIEnUS, UniverSheetsEnUS, UniverSheetsUIEnUS)
    };

    this.univerInstance = new Univer({
      locale: LocaleType.EN_US,
      locales,
      theme: { colorScheme: "default" }
    });

    this.univerInstance.registerPlugin(UniverRenderEnginePlugin);
    this.univerInstance.registerPlugin(UniverUIPlugin, {
      container: this.canvasWrapper,
      header: false,
      footer: true
    });
    this.univerInstance.registerPlugin(UniverDocsPlugin, { hasScroll: false });
    this.univerInstance.registerPlugin(UniverDocsUIPlugin);
    this.univerInstance.registerPlugin(UniverSheetsPlugin);
    this.univerInstance.registerPlugin(UniverSheetsUIPlugin);

    const unitType = UniverInstanceType?.UNIVER_SHEET ?? 2;
    this.currentWorkbook = this.univerInstance.createUnit(unitType, workbookData);
    this._follow();
  }

  /** Watches the grid: which changes the file needs, which it cannot take, and what must be calculated again. */
  _follow() {
    const { ICommandService, SheetInterceptorService, INTERCEPTOR_POINT, InterceptorEffectEnum, CustomCommandExecutionError } = this.vendor;
    const injector = this.univerInstance.__getInjector();
    this.commands = injector.get(ICommandService);
    this.resized = new Set();
    this.cellEditor = new CellEditor({
      host: this.canvasWrapper, label: this.t("Cell content"),
      position: () => this._cellPosition(),
      read: target => this._editText(target),
      write: (target, text) => this._writeCell(target, text),
      move: direction => this._run("sheet.command.move-selection", { direction })
    });
    this.commands.beforeCommandExecuted((info, options) => {
      if (info.id === "sheet.operation.set-cell-edit-visible" && info.params?.visible) {   // double-click
        if (this.ready) this.cellEditor.open();
        throw new CustomCommandExecutionError("Office's own cell editor is used");
      }
      if (this.ready && !options?.fromFormula) {
        const reason = this._refusal(info);
        if (reason) { this.shellApp._alert?.(reason); throw new CustomCommandExecutionError(reason); }
      }
      if (this.table && info.id === "sheet.mutation.set-range-values") this._keepTyped(info.params?.cellValue);
    });
    this.commands.onCommandExecuted((info, options) => {
      if (info.id === "sheet.operation.set-selections") this._showSelection();
      if (!this.ready || info.type !== MUTATION || options?.fromFormula || !SAVED.has(info.id)) return;
      const name = info.id.slice("sheet.mutation.".length);
      if (MOVES[name]) for (const id of [info.params?.subUnitId, info.params?.from?.subUnitId, info.params?.to?.subUnitId]) if (id) this.resized.add(id);
      this.documentVersion += 1;
      this.markDirty(true);
      if (name === "set-range-values" || MOVES[name]) this._calculate(info.params);
      this._showSelection();
    });
    // numbers and dates as their format shows them; the value itself is untouched
    injector.get(SheetInterceptorService).intercept(INTERCEPTOR_POINT.CELL_CONTENT, {
      priority: 100, effect: InterceptorEffectEnum.Value,
      handler: (cell, location, next) => next(this._formatted(cell, location))
    });
  }

  _formatted(cell, location) {
    if (!cell || typeof cell.v !== "number" || !this.XLSX) return cell;
    const style = typeof cell.s === "string" ? location.workbook.getStyles().get(cell.s) : cell.s;
    const pattern = style?.n?.pattern;
    if (!pattern) return cell;
    try { return { ...cell, v: this.XLSX.SSF.format(pattern, cell.v, { date1904: Boolean(this.book?.date1904) }), t: NUMBER }; } catch { return cell; }
  }

  _keepTyped(rows) {
    for (const row of Object.values(rows || {})) for (const cell of Object.values(row || {})) {
      if (cell && !cell.f && cell.v !== undefined && cell.v !== null) { cell.v = String(cell.v); cell.t = STRING; }
    }
  }

  /** Why the file cannot take this change, or null. */
  _refusal(info) {
    if (NOT_SAVED.has(info.id)) return this.t("Office can't save this change in a spreadsheet yet, so it was not made.");
    if (!this.book || !info.id.startsWith("sheet.mutation.")) return null;
    const name = info.id.slice("sheet.mutation.".length);
    const change = SHEETS[name] || (MOVES[name] ? "move" : null);
    if (!change) return null;
    const formulas = this._hasFormulas();
    const sheets = [info.params?.subUnitId, info.params?.from?.subUnitId, info.params?.to?.subUnitId].filter(Boolean);
    if ((sheets.length ? sheets : [null]).every(sheet => this.book.allows(change, sheet, { formulas }))) return null;
    return change === "move"
      ? this.t("Rows, columns and cells can't be added, removed or moved in this spreadsheet yet: its formulas, charts or rules would point to the wrong cells. Changing cells works.")
      : this.t("The sheets of this workbook can't be changed yet: its formulas, charts or names would point to the wrong place. Changing cells works.");
  }

  _hasFormulas() {
    return Object.values(this.currentWorkbook.getSnapshot().sheets).some(sheet => Object.values(sheet.cellData || {}).some(row => Object.values(row || {}).some(cell => cell?.f)));
  }

  /** Formulas that depend on the changed cells get their new values. */
  _calculate({ unitId, subUnitId, cellValue } = {}) {
    if (this.table) return;
    const ranges = [];
    for (const [row, cells] of Object.entries(cellValue || {})) {
      const columns = Object.keys(cells || {}).map(Number);
      if (columns.length) ranges.push({ unitId, sheetId: subUnitId, range: { startRow: Number(row), endRow: Number(row), startColumn: Math.min(...columns), endColumn: Math.max(...columns) } });
    }
    (this._dirtyRanges ||= []).push(...ranges);
    clearTimeout(this._calculation);
    this._calculation = setTimeout(() => this._calculateNow(), 60);
  }

  _calculateNow() {
    clearTimeout(this._calculation);
    if (!this._dirtyRanges || this._disposed) return;
    const dirtyRanges = this._dirtyRanges;
    this._dirtyRanges = null;
    this.commands.syncExecuteCommand("formula.mutation.set-formula-calculation-start", { commands: [], dirtyRanges, forceCalculation: !dirtyRanges.length,
      dirtyNameMap: {}, dirtyDefinedNameMap: {}, dirtyUnitFeatureMap: {}, dirtyUnitOtherFormulaMap: {}, clearDependencyTreeCache: {} }, { onlyLocal: true });
  }

  /** Waits until started calculations have written their results. */
  async _calculated() {
    if (!this._dirtyRanges) return;
    const finished = new Promise(resolve => {
      const listener = this.commands.onCommandExecuted(info => {
        if (info.id === "formula.mutation.set-formula-calculation-result") { listener.dispose(); setTimeout(resolve, 0); }
      });
      setTimeout(() => { listener.dispose(); resolve(); }, 3000);   // a formula that never ends: the next program calculates it
    });
    this._calculateNow();
    await finished;
  }

  markDirty(value) { this.shellApp.markTabDirty(this.session, value); }

  /** The grid holds the file now: from here on a change is the person's. */
  _loaded() {
    this.book?.adopt(structuredClone(this.currentWorkbook.getSnapshot()));
    this.ready = true;
    this._showSelection();
  }

  async createNew() {
    if (!this.vendor || !this.canvasWrapper) return;
    await this._loadXlsx();
    if (this._disposed) return;
    this.book = null;
    this.table = null;
    this.initUniver({ id: `book-${crypto.randomUUID()}`, name: this.session.title || "", styles: {}, sheetOrder: ["sheet-1"],
      sheets: { "sheet-1": { id: "sheet-1", name: this.t("Sheet1"), rowCount: 200, columnCount: 30, cellData: {} } } });
    this._loaded();
  }

  async _loadXlsx() {
    await loadScript(new URL("../../vendor/xlsx.full.min.js", import.meta.url).href);
    this.XLSX = window.XLSX;
    // the reader keeps adding the formats of files it read to this table: only the built-in numbers are the same everywhere
    this.builtinFormats = Object.fromEntries(Object.entries(this.XLSX?.SSF.get_table() || {}).filter(([id]) => Number(id) < 50));
  }

  /** Opens a file's bytes in its format. Throws a coded error instead of showing anything that is not in the file. */
  async openFile({ bytes, format }) {
    if (bytes.length > MAX_FILE_BYTES) throw contractError("DOCUMENT_TOO_LARGE", "The spreadsheet is too large");
    await this._loadXlsx();
    if (this._disposed) return;
    const name = this.session.title || "";
    this.ready = false;
    this.book = null;
    this.table = null;
    this.extension = format.extension;
    let grid;
    if (format.text) grid = this._readTable(bytes, name);
    else if (format.writes) {
      if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw contractError("DOCUMENT_ENCRYPTED", "The workbook is protected with a password");
      this.book = await XlsxWorkbook.open(bytes, { builtinFormats: this.builtinFormats });
      this.saveAsOnly = this.book.lossReason ? "content" : null;
      grid = this.book.toGrid(name);
    } else grid = readForeignWorkbook(this.XLSX, bytes, name);
    if (this._disposed) return;
    this.initUniver(grid);
    this._loaded();
  }

  _readTable(bytes, name) {
    this.textFile = decodeText(bytes);
    this.saveAsOnly = this.textFile.exact ? null : "encoding";
    this.table = DelimitedText.parse(this.textFile.text, this.extension === ".tsv" ? { delimiter: "\t" } : {});
    const rows = this.table.values(), cellData = {};
    let columns = 0, cells = 0;
    rows.forEach((row, index) => {
      columns = Math.max(columns, row.length);
      cells += row.length;
      cellData[index] = Object.fromEntries(row.map((v, column) => [column, { v, t: STRING, s: TEXT_STYLE }]));
    });
    if (cells > 1_000_000 || columns > 16_384) throw contractError("DOCUMENT_TOO_LARGE", "The table has too many cells");
    return { id: `book-${crypto.randomUUID()}`, name, styles: { [TEXT_STYLE]: { n: { pattern: "@" } } }, sheetOrder: ["sheet-1"],
      sheets: { "sheet-1": { id: "sheet-1", name: this.t("Sheet1"), rowCount: Math.max(rows.length + 100, 200), columnCount: Math.max(columns + 10, 30), cellData } } };
  }

  canSave(extension) {
    if (!this.ready || !this.currentWorkbook) return false;
    return [".csv", ".tsv"].includes(extension) ? Boolean(this.table) : extension === ".xlsx" || (extension === ".xlsm" && this.extension === ".xlsm");
  }

  /** What is being typed into a cell becomes the cell's value. */
  commitPending() { this.cellEditor?.commit(); }

  /** Where the selected cell is on screen, and which cell it is. */
  _cellPosition() {
    const range = this._selectedRange();
    if (!range) return null;
    const bridge = this.univerInstance.__getInjector().get(this.vendor.IEditorBridgeService);
    bridge.refreshEditCellPosition();
    const state = bridge.getEditCellState(), canvas = this.canvasWrapper.querySelector("canvas");
    if (!state || !canvas) return null;
    const { startX, startY, endX, endY } = state.position;
    const outer = this.canvasWrapper.getBoundingClientRect(), inner = canvas.getBoundingClientRect();
    return { target: { row: state.row, column: state.column, subUnitId: state.sheetId }, left: inner.left - outer.left + startX, top: inner.top - outer.top + startY,
      width: endX - startX, height: endY - startY, fontSize: Math.round(((this._cellStyle(state.row, state.column)?.fs || 11) * 4 / 3) * (state.scaleY || 1)) };
  }

  _cellStyle(row, column) {
    const { s: style } = this.currentWorkbook.getActiveSheet().getCellRaw(row, column) || {};
    return typeof style === "string" ? this.currentWorkbook.getStyles().get(style) : style;
  }

  _editText({ row, column }) {
    const cell = this.currentWorkbook.getActiveSheet().getCellRaw(row, column);
    if (this.table) return String(cell?.v ?? "");
    return toEditText(cell, this._cellStyle(row, column)?.n?.pattern, { date1904: this.book?.date1904 });
  }

  _writeCell({ row, column, subUnitId }, text) {
    const pattern = this._cellStyle(row, column)?.n?.pattern;
    const { percent, ...value } = this.table ? { v: text === "" ? null : text, t: STRING } : fromEditText(text, pattern, { date1904: this.book?.date1904 });
    if (percent) value.s = { ...this._cellStyle(row, column), n: { pattern: "0.##%" } };
    return this._run("sheet.command.set-range-values", { unitId: this.currentWorkbook.getUnitId(), subUnitId, range: { startRow: row, endRow: row, startColumn: column, endColumn: column }, value });
  }

  /** The complete workbook in this format. */
  async exportBytes(extension) {
    await this._calculated();
    const snapshot = structuredClone(this.currentWorkbook.getSnapshot());
    if (extension === ".csv" || extension === ".tsv") {
      const id = snapshot.sheetOrder[0], sheet = snapshot.sheets[id], rows = [];
      const lines = Object.entries(sheet.cellData || {});
      for (let index = Math.max(-1, ...lines.map(([row]) => Number(row))); index >= 0; index -= 1) rows[index] = [];
      for (const [row, cells] of lines) for (const [column, cell] of Object.entries(cells || {})) rows[row][column] = cell?.v === undefined || cell.v === null ? cell?.p?.body?.dataStream?.replace(/\r\n$/u, "") ?? "" : String(cell.v);
      const text = this.table.serialize(rows, { resized: this.resized.has(id) });
      this.table = DelimitedText.parse(text, { delimiter: this.table.delimiter });
      this.resized.clear();
      return encodeText(text, this.textFile);
    }
    if (this.book && !this.book.lossReason) {
      const bytes = await this.book.save(snapshot, { resized: this.resized });
      this.resized.clear();
      return bytes;
    }
    const made = await XlsxWorkbook.fromGrid(snapshot, { builtinFormats: this.builtinFormats });
    if (!this.extension) { this.book = made.book; this.resized.clear(); }   // a new spreadsheet goes on in its file
    return made.bytes;
  }

  /** What saving in this format would lose, as a question for the person; null when nothing is. */
  lossesIn(extension) {
    if (extension !== ".csv" && extension !== ".tsv") return null;
    const { sheets, styles } = this.currentWorkbook.getSnapshot();
    const isPlain = (id) => { const style = typeof id === "string" ? styles[id] : id; return !style || Object.entries(style).every(([key, value]) => key === "n" || value === null || value === undefined); };
    const all = Object.values(sheets);
    const lost = all.length > 1 || all.some(sheet => sheet.mergeData?.length || Object.values(sheet.cellData || {}).some(row => Object.values(row || {}).some(cell => cell?.f || (cell?.s && !isPlain(cell.s)))));
    return lost ? { id: "formatting", message: this.t("A {extension} file holds only the values of one sheet. Formatting, formulas and other sheets will not be saved. Use Save As to keep them in an .xlsx file.", { extension }) } : null;
  }

  // ── The ribbon ──
  _run(id, params) { return this.ready ? this.commands.executeCommand(id, params) : Promise.resolve(false); }

  _showSelection() {
    clearTimeout(this._selectionTimer);
    this._selectionTimer = setTimeout(() => {
      if (this._disposed || !this.currentWorkbook) return;
      const range = this._selectedRange();
      if (!range) return;
      this.ribbonBar.updateSelection(cellName(range.startRow, range.startColumn), this._editText({ row: range.startRow, column: range.startColumn }));
    }, 30);
  }

  _selectedRange() {
    const { SheetsSelectionsService } = this.vendor;
    return this.univerInstance.__getInjector().get(SheetsSelectionsService).getCurrentLastSelection()?.range || null;
  }

  /** The formula bar: the text goes into the selected cell, as if typed there. */
  applyFormula(text) {
    const range = this._selectedRange();
    if (!range || !this.ready) return Promise.resolve(false);
    return this._writeCell({ row: range.startRow, column: range.startColumn, subUnitId: this.currentWorkbook.getActiveSheet().getSheetId() }, String(text ?? ""));
  }

  insertFormula(name) {
    const range = this._selectedRange();
    if (!range) return;
    // the numbers right above the cell, or left of it
    const sheet = this.currentWorkbook.getActiveSheet(), isNumber = (row, column) => row >= 0 && column >= 0 && typeof sheet.getCellRaw(row, column)?.v === "number";
    let row = range.startRow - 1, column = range.startColumn - 1;
    let found = null;
    if (isNumber(row, range.startColumn)) { while (isNumber(row - 1, range.startColumn)) row -= 1; found = `${cellName(row, range.startColumn)}:${cellName(range.startRow - 1, range.startColumn)}`; }
    else if (isNumber(range.startRow, column)) { while (isNumber(range.startRow, column - 1)) column -= 1; found = `${cellName(range.startRow, column)}:${cellName(range.startRow, range.startColumn - 1)}`; }
    if (found && parseRange(found)) this.applyFormula(`=${name}(${found})`);
    else { this.ribbonBar.formulaInput.value = `=${name}()`; this.ribbonBar.formulaInput.focus(); this.ribbonBar.formulaInput.setSelectionRange(name.length + 2, name.length + 2); }
  }

  undo() { return this._run("univer.command.undo"); }
  redo() { return this._run("univer.command.redo"); }
  copy() { return this._run("univer.command.copy"); }
  cut() { return this._run("univer.command.cut"); }
  paste() { return this._run("univer.command.paste"); }
  toggleBold() { return this._run("sheet.command.set-range-bold"); }
  toggleItalic() { return this._run("sheet.command.set-range-italic"); }
  toggleUnderline() { return this._run("sheet.command.set-range-underline"); }
  setFontFamily(value) { return this._run("sheet.command.set-range-font-family", { value }); }
  setFontSize(value) { return this._run("sheet.command.set-range-fontsize", { value: Number(value) }); }
  setFillColor(value) { return this._run("sheet.command.set-background-color", { value }); }
  setAlignment(align) { return this._run("sheet.command.set-horizontal-text-align", { value: { left: 1, center: 2, right: 3 }[align] }); }
  mergeCells() { return this._run("sheet.command.add-worksheet-merge-all"); }
  toggleBorders() { return this._run("sheet.command.set-border-basic", { value: { type: "all", color: "#000000", style: 1, activeBorderType: true } }); }
  formatNumber(kind) { return this._run("sheet.command.set-style", { style: { type: "n", value: { pattern: kind === "percent" ? "0.00%" : "\"$\"#,##0.00" } } }); }

  // Not part of the sheet engine Office ships: saying so is better than a button that does nothing.
  _unavailable() { return this.shellApp._alert(this.t("Office can't do this in a spreadsheet yet.")); }
  sort() { return this._unavailable(); }
  toggleFilter() { return this._unavailable(); }
  toggleGridlines() { return this._unavailable(); }
  adjustZoom(delta) {
    const ratio = Math.max(0.5, Math.min(2.5, (this.zoom || 1) + delta));
    this.zoom = ratio;
    return this._run("sheet.command.set-zoom-ratio", { zoomRatio: ratio, unitId: this.currentWorkbook.getUnitId(), subUnitId: this.currentWorkbook.getActiveSheet().getSheetId() });
  }

  destroyUniver() {
    this.ready = false;
    this.cellEditor?.destroy();
    this.cellEditor = null;
    clearTimeout(this._calculation);
    clearTimeout(this._selectionTimer);
    if (this.univerInstance) {
      try {
        this.univerInstance.dispose();
      } catch {}
      this.univerInstance = null;
      this.currentWorkbook = null;
    }
  }

  destroy() {
    this._disposed = true;
    this.destroyUniver();
  }
}
