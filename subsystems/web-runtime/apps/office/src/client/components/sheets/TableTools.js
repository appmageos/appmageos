import { contractError } from "@appmage/app-sdk";
import { cellTime } from "./CellInput.js";
import { columnName, parseCellName } from "./FormulaText.js";
import { MAX_CHOICES, passes } from "./SheetFilter.js";
import { SortRefusal, hasHeadings, sortRows, tableAround, withoutTotals } from "./SheetSort.js";

/** Sorting and filtering the table around the selected cell of an open spreadsheet. */
export class TableTools {
  constructor(adapter) {
    this.adapter = adapter;
    this.t = adapter.t.bind(adapter);
    this.filters = new Map();   // sheet id -> { range, columns: Map(offset -> { xml, criteria }), hidden: Set(row) }
    this.changed = new Set();
  }

  get workbook() { return this.adapter.currentWorkbook.getSnapshot(); }
  get sheetId() { return this.adapter.currentWorkbook.getActiveSheet().getSheetId(); }

  // ── The filters ──
  load() {
    this.filters.clear();
    this.changed.clear();
    for (const id of this.workbook.sheetOrder) { const filter = this.adapter.book?.filterOf(id); if (filter) this.filters.set(id, filter); }
    this.showState();
  }

  hides(sheetId, row) { return Boolean(this.filters.get(sheetId)?.hidden.has(row)); }
  isFiltered(params) { return [params?.subUnitId, params?.from?.subUnitId, params?.to?.subUnitId].some(id => this.filters.has(id)); }
  hidesRows(sheetId) { return Boolean(this.filters.get(sheetId)?.hidden.size); }
  changedFilters() { return new Map([...this.changed].map(id => [id, this.filters.get(id) || null])); }
  saved() { this.changed.clear(); }

  /** The sheet as it is on screen, without the rows a filter hides. */
  withoutHidden(sheet) {
    const hidden = this.filters.get(sheet.id)?.hidden;
    return hidden?.size ? { ...sheet, rowData: { ...sheet.rowData, ...Object.fromEntries([...hidden].map(row => [row, { ...sheet.rowData?.[row], hd: 1 }])) } } : sheet;
  }

  showState() {
    const filter = this.adapter.currentWorkbook && this.filters.get(this.sheetId);
    const total = filter ? filter.range.endRow - filter.range.startRow : 0;
    this.adapter.ribbonBar.showFilter(filter?.hidden.size ? this.t("{shown} of {total} rows shown", { shown: total - filter.hidden.size, total }) : "");
  }

  _setFilter(filter) {
    const { adapter, sheetId } = this, { range } = filter || this.filters.get(sheetId);
    if (filter) this.filters.set(sheetId, filter); else this.filters.delete(sheetId);
    this.showState();
    adapter.commands.syncExecuteCommand("sheet.operation.set-worksheet-active", { unitId: adapter.currentWorkbook.getUnitId(), subUnitId: sheetId });   // the engine lays the rows out again
    if (adapter.table) return;   // a text file has no filters: only the view changes, and saving writes every row
    this.changed.add(sheetId);
    if (Object.values(this.workbook.sheets).some(sheet => Object.values(sheet.cellData || {}).some(line => Object.values(line || {}).some(cell => /(?:SUBTOTAL|AGGREGATE)\s*\(/iu.test(cell?.f || ""))))) {
      const line = Object.fromEntries(Array.from({ length: range.endColumn - range.startColumn + 1 }, (_, index) => [range.startColumn + index, null]));
      adapter._calculate({ unitId: adapter.currentWorkbook.getUnitId(), subUnitId: sheetId, cellValue: Object.fromEntries(Array.from({ length: range.endRow - range.startRow }, (_, index) => [range.startRow + 1 + index, line])) });
    }
    adapter.documentVersion += 1;
    adapter.markDirty(true);
  }

  // ── The table around a cell ──
  _styleOf(cell) { return typeof cell?.s === "string" ? this.workbook.styles?.[cell.s] : cell?.s; }

  _shown(row, column) {
    const cell = this.workbook.sheets[this.sheetId].cellData?.[row]?.[column];
    if (cell?.t === 3) return Number(cell.v) ? "TRUE" : "FALSE";
    return String(this.adapter._formatted(cell, { workbook: this.adapter.currentWorkbook })?.v ?? cell?.p?.body?.dataStream?.replace(/\r\n$/u, "") ?? "").trim();
  }

  _time(row, column) {
    const cell = this.workbook.sheets[this.sheetId].cellData?.[row]?.[column];
    return cellTime(cell, this._styleOf(cell)?.n?.pattern, { date1904: this.adapter.book?.date1904 });
  }

  /** { area, headings }: the filtered range, a formatted table, or the filled cells around. Totals under it are left out. */
  async _tableAt({ row, column }) {
    const sheet = this.workbook.sheets[this.sheetId], within = range => row >= range.startRow && row <= range.endRow && column >= range.startColumn && column <= range.endColumn;
    const filter = this.filters.get(this.sheetId);
    if (filter && within(filter.range)) return { area: { ...filter.range }, headings: true };
    const formatted = (await this.adapter.book?.tablesOn(this.sheetId) || []).find(table => within(table.range));
    if (formatted) return { area: { ...formatted.range, endRow: formatted.range.endRow - formatted.totals }, headings: formatted.headings > 0, formatted };
    const area = tableAround(sheet, row, column);
    if (!area) throw contractError("NO_TABLE", "There is no table at this cell");
    const table = withoutTotals(sheet, area);
    return { area: table, headings: hasHeadings(sheet, table, cell => this._styleOf(cell)) };
  }

  /** Sorts the table around a cell by that cell's column. `selected`: only these rows of it. Answers what was sorted. */
  async sort({ cell, selected = null, descending = false, headings = null, askHeadings = null }) {
    this.adapter.commitPending();
    const { sheetId } = this;
    const table = await this._tableAt(cell);
    const { area } = table, part = selected && selected.endRow > selected.startRow && (selected.startRow > area.startRow || selected.endRow < area.endRow);
    let first = area.startRow, last = area.endRow, top = table.headings;
    if (part) { first = Math.max(first, selected.startRow); last = Math.min(last, selected.endRow); }
    if (first > area.startRow) top = false;
    else if (!table.formatted && !this.filters.has(sheetId) && headings !== null) top = headings;
    else if (top === null) {
      top = askHeadings ? await askHeadings() : null;
      if (top === null) { if (askHeadings) return null; throw contractError("HEADINGS_UNKNOWN", "Say whether the first row holds headings"); }
    }
    if (top) first += 1;
    const places = await this.adapter.book?.placesOn(sheetId) || [];
    if (this.adapter._disposed || this.sheetId !== sheetId) return null;
    const rows = [], { rowData } = this.workbook.sheets[sheetId];
    for (let row = first; row <= last; row += 1) if (!this.hides(sheetId, row) && !rowData?.[row]?.hd) rows.push(row);
    if (rows.length < 2) return { rows: rows.length, moved: false };
    const fixed = this.adapter.book?.fixedCell(sheetId, { ...area, startRow: rows[0], endRow: rows[rows.length - 1] });
    if (fixed) throw new SortRefusal("fixed", fixed);
    const cells = sortRows({ workbook: this.workbook, sheetId, area, rows, column: cell.column, descending, places, language: document.documentElement.lang || undefined });
    if (cells) {
      const range = { startRow: rows[0], endRow: rows[rows.length - 1], startColumn: area.startColumn, endColumn: area.endColumn };
      await this.adapter._run("sheet.command.set-range-values", { unitId: this.adapter.currentWorkbook.getUnitId(), subUnitId: sheetId, range, value: cells });
    }
    return { rows: rows.length, moved: Boolean(cells), headings: Boolean(top) };
  }

  /** The table of a cell for filtering, and the texts of the cell's column. */
  async _filterAt(cell) {
    const { area, headings, formatted } = await this._tableAt(cell);
    if (formatted) throw contractError("FILTER_TABLE", "Filters of formatted tables cannot be changed");
    if (headings === false || area.endRow === area.startRow) throw contractError("FILTER_HEADINGS", "Filtering needs a row of headings");
    const old = this.filters.get(this.sheetId), current = old && old.range.startRow === area.startRow && old.range.startColumn === area.startColumn ? old : null;
    const offset = cell.column - area.startColumn, choices = new Map();
    for (let row = area.startRow + 1; row <= area.endRow; row += 1) {
      const text = this._shown(row, cell.column);
      if (!choices.has(text.toLowerCase())) choices.set(text.toLowerCase(), text);
      if (choices.size > MAX_CHOICES) throw contractError("FILTER_CHOICES", "The column has too many different values");
    }
    const criteria = current?.columns.get(offset)?.criteria, shown = new Set(choices.keys());
    if (criteria) for (let row = area.startRow + 1; row <= area.endRow; row += 1) { const text = this._shown(row, cell.column); if (!passes(criteria, text, this._time(row, cell.column))) shown.delete(text.toLowerCase()); }
    return { area, offset, column: cell.column, choices, shown, columns: new Map(current?.columns || []) };
  }

  /** Shows only the rows whose cell in this column has one of these texts (as shown, "" for empty cells). */
  _filterBy({ area, offset, column, choices, columns }, texts) {
    if ([...columns].some(([other, { criteria }]) => other !== offset && !criteria)) throw contractError("FILTER_UNKNOWN", "Another column has a filter rule Office does not know");
    if (texts.size === choices.size) columns.delete(offset);
    else columns.set(offset, { xml: null, criteria: { texts, dates: [], choices: new Map([...choices].filter(([key]) => texts.has(key))), textOf: row => this._shown(row, column) } });
    const hidden = new Set();
    for (let row = area.startRow + 1; row <= area.endRow; row += 1) {
      if ([...columns].some(([other, { criteria }]) => !passes(criteria, this._shown(row, area.startColumn + other), this._time(row, area.startColumn + other)))) hidden.add(row);
    }
    if (!columns.size && !this.filters.has(this.sheetId)) return { shown: area.endRow - area.startRow, total: area.endRow - area.startRow };
    this._setFilter(columns.size ? { range: { ...area }, columns, hidden } : null);
    const total = area.endRow - area.startRow;
    return { shown: total - hidden.size, total };
  }

  // ── For the person ──
  _selected() {
    const range = this.adapter._selectedRange();
    if (!range) return null;
    const { SheetsSelectionsService } = this.adapter.vendor, primary = this.adapter.univerInstance.__getInjector().get(SheetsSelectionsService).getCurrentLastSelection()?.primary;
    const cell = { row: primary?.actualRow ?? range.startRow, column: primary?.actualColumn ?? range.startColumn };
    const { rowCount } = this.workbook.sheets[this.sheetId], isColumn = !(range.endRow < rowCount - 1);
    if (isColumn) {   // a whole column: the first filled cell in it
      const rows = Object.entries(this.workbook.sheets[this.sheetId].cellData || {}).filter(([, line]) => { const found = line?.[cell.column]; return found?.f || (found?.v ?? "") !== ""; }).map(([row]) => Number(row));
      if (rows.length) cell.row = rows.reduce((least, row) => Math.min(least, row));
    }
    return { cell, range: isColumn ? null : range };
  }

  async _do(run) {
    if (!this.adapter.ready || this.busy) return null;
    this.busy = true;
    try { return await run(); } catch (error) {
      const words = this.explain(error);
      if (!words) throw error;
      await this.adapter.shellApp._alert(words);
      return null;
    } finally { this.busy = false; }
  }

  sortSelected({ descending }) {
    return this._do(() => {
      const selected = this._selected();
      return selected && this.sort({ cell: selected.cell, selected: selected.range, descending, askHeadings: () => this._askHeadings() });
    });
  }

  async _askHeadings() {
    const answer = await this.adapter.shellApp.showDialog("choice", this.t("Does the first row hold headings? Then it stays on top."), { title: this.t("Sort"), actions: [
      { id: "cancel", value: "cancel", label: this.t("Cancel") },
      { id: "rows", value: "rows", label: this.t("Sort the first row too") },
      { id: "headings", value: "headings", label: this.t("Keep it on top"), primary: true }
    ] });
    return answer === "headings" ? true : answer === "rows" ? false : null;
  }

  chooseFilter() {
    return this._do(async () => {
      this.adapter.commitPending();
      const selected = this._selected();
      if (!selected) return null;
      const found = await this._filterAt(selected.cell), { shellApp } = this.adapter;
      const heading = this._shown(found.area.startRow, found.column) || this.t("Column {name}", { name: columnName(found.column) });
      // values carry a mark in front: an empty one would not come back
      const options = [...found.choices].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([key, text]) => ({ value: `=${key}`, label: text || this.t("(Empty)") }));
      const handle = await shellApp.transients.open({
        component: "resource_picker", lane: "modal",
        source: { appId: shellApp.config.appId, windowInstanceId: new URLSearchParams(location.search).get("windowInstanceId"), coordinateSpace: "window" },
        anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
        props: { kind: "multi", title: this.t("Filter: {column}", { column: heading }), description: this.t("Only rows with the chosen values stay visible. The others are hidden, not deleted."), options, selected: [...found.shown].map(key => `=${key}`), confirmLabel: this.t("Show these rows") }
      });
      const answer = await handle.closed;
      if (answer?.action !== "confirm" || this.adapter._disposed) return null;
      const texts = new Set((answer.payload?.selected || []).map(value => String(value).slice(1)).filter(key => found.choices.has(key)));
      if (!texts.size) { await shellApp._alert(this.t("Choose at least one value to show.")); return null; }
      return this._filterBy(found, texts);
    });
  }

  showAll() {
    if (!this.adapter.ready || !this.filters.has(this.sheetId)) return { shown: null };
    this._setFilter(null);
    return { shown: "all" };
  }

  // ── For the Assistant ──
  static cellOf(name) {
    const cell = parseCellName(String(name || "").trim());
    if (!cell) throw contractError("CELL_UNKNOWN", "The cell is a name such as B2");
    return cell;
  }

  async filterValues({ cell, values }) {
    this.adapter.commitPending();
    const found = await this._filterAt(TableTools.cellOf(cell));
    const texts = new Set(values.map(value => String(value).trim().toLowerCase())), unknown = [...texts].filter(key => !found.choices.has(key));
    if (unknown.length || !texts.size) throw contractError("FILTER_VALUES", `The column ${columnName(found.column)} holds: ${[...found.choices.values()].slice(0, 50).map(text => JSON.stringify(text)).join(", ")}`);
    return this._filterBy(found, texts);
  }

  /** The columns as they are, to check a sort afterwards. */
  texts(cell, count) { return Array.from({ length: count }, (_, index) => this._shown(cell.row + index, cell.column)); }

  /** Why something was not done, in words for the person; null for an unexpected error. */
  explain(error) {
    const { cell } = error;
    if (error.code === "SORT_REFUSED") return {
      merged: () => this.t("Office can't sort these rows because some of their cells are merged. Nothing was changed."),
      attached: () => this.t("Office can't sort these rows because a comment, link, rule, name or chart belongs to single cells in them and would stay behind. Nothing was changed."),
      fixed: () => this.t("Office can't sort these rows because {cell} holds something it can't move without damage, such as text with mixed formatting or an array formula. Nothing was changed.", { cell }),
      "own-formula": () => this.t("Office can't sort these rows because the formula in {cell} uses cells of other rows, so its result would change. Nothing was changed.", { cell }),
      "other-formula": () => this.t("Office can't sort these rows because the formula in {cell} uses single cells in them, so its result would change. Nothing was changed.", { cell })
    }[error.reason]?.() || null;
    return {
      NO_TABLE: () => this.t("Select a cell in the table first."),
      FILTER_TABLE: () => this.t("This is a formatted table with a filter of its own, which Office can't change yet."),
      FILTER_HEADINGS: () => this.t("To filter, the table needs headings in its first row."),
      FILTER_CHOICES: () => this.t("This column has too many different values to choose from."),
      FILTER_UNKNOWN: () => this.t("Another program filtered this table with a rule Office doesn't know. Choose Show all rows first.")
    }[error.code]?.() || null;
  }
}
