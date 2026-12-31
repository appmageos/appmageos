import { contractError } from "@appmage/app-sdk";
import { ZipPackage } from "../../core/ZipPackage.js";
import { attributes, attributeText, decodeXml, element, elements, encodeXml, stringItemText } from "./SpreadsheetXml.js";
import { SpreadsheetStyles } from "./SpreadsheetStyles.js";
import { cellName, columnIndex, parseRange, placesIn, rangeName, shiftFormula } from "./FormulaText.js";
import { shownFormula, storedFormula } from "./EngineFormula.js";
import { readCriteria, writeCriteria } from "./SheetFilter.js";
import { readPointingParts } from "./WorkbookMoves.js";

/**
 * An .xlsx or .xlsm file for the grid. The file stays the source: saving changes only the cells, sizes and sheets the
 * person changed inside its own parts, so charts, pictures, comments, rules, print settings and macros are kept as they
 * were. A new spreadsheet is the same thing started from an empty file.
 */

const MAX_CELLS = 1_000_000;
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const TYPES = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const HEAD = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\n";
const STRING = 1, NUMBER = 2, BOOLEAN = 3, FORCE_STRING = 4;
const ERROR_VALUE = /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA|SPILL!|CALC!|ERROR!|CYCLE!)$/u;

/** Sheet elements that say nothing about cell positions: a sheet with only these can take new or removed rows. */
const POSITION_FREE = new Set(["sheetPr", "dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "mergeCells", "phoneticPr", "printOptions", "pageMargins", "pageSetup", "headerFooter", "ignoredErrors"]);
/** Sheet elements that must come before <mergeCells>. */
const BEFORE_MERGES = ["sheetPr", "dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "sheetCalcPr", "sheetProtection", "protectedRanges", "scenarios", "autoFilter", "sortState", "dataConsolidate", "customSheetViews"];
const BEFORE_FILTER = BEFORE_MERGES.slice(0, BEFORE_MERGES.indexOf("autoFilter"));
/** Elements whose cell addresses move with a sort, are read on their own, or are only a view. */
const NOT_ATTACHED = ["sheetData", "dimension", "sheetViews", "cols", "mergeCells", "autoFilter", "sortState", "ignoredErrors"];
const BLANK_SHEET = `${HEAD}<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetData/></worksheet>`;

const unsupported = (message) => contractError("DOCUMENT_UNSUPPORTED", message);
const pixelsOfWidth = (width) => Math.round(width * 7 + 5);
const widthOfPixels = (pixels) => Math.max(0, Math.round(((pixels - 5) / 7) * 100) / 100);
const isOn = (value) => value === "1" || value === "true";   // both are used
const styleKey = (index) => `format-${index}`;

function resolveTarget(from, target) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = from.split("/").slice(0, -1);
  for (const step of target.split("/")) { if (step === "..") parts.pop(); else if (step !== ".") parts.push(step); }
  return parts.join("/");
}

const relsPath = (part) => part.replace(/([^/]+)$/u, "_rels/$1.rels");

/** Names of the elements directly inside the root of a part. */
function topLevelNames(xml) {
  const names = [];
  let depth = 0;
  for (const [, close, name, rest] of xml.replace(/<sheetData\b[\s\S]*<\/sheetData>/u, "<sheetData/>").matchAll(/<(\/?)([A-Za-z][\w:.-]*)([^>]*)>/gu)) {
    if (close) { depth -= 1; continue; }
    if (depth === 1) names.push(name);
    if (!rest.endsWith("/")) depth += 1;
  }
  return names;
}

export class XlsxWorkbook {
  static async blank(options = {}) {
    const zip = new ZipPackage();
    zip.set("[Content_Types].xml", `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPES}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${TYPES}.styles+xml"/></Types>`);
    zip.set("_rels/.rels", `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    zip.set("xl/workbook.xml", `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews><sheets></sheets></workbook>`);
    zip.set("xl/_rels/workbook.xml.rels", `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/></Relationships>`);
    zip.set("xl/styles.xml", `${HEAD}<styleSheet xmlns="${MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
    const book = new XlsxWorkbook(zip, options);
    await book._read();
    return book;
  }

  static async open(bytes, options = {}) {
    const zip = ZipPackage.open(bytes);
    await zip.verify();
    const book = new XlsxWorkbook(zip, options);
    await book._read();
    return book;
  }

  constructor(zip, { builtinFormats = {} } = {}) {
    this.zip = zip;
    this.builtinFormats = builtinFormats;
    this.sheets = [];
    this.styleNumbers = new Map();   // style ids the grid made -> format number in the file
  }

  async _read() {
    const rootRels = await this.zip.text("_rels/.rels");
    const main = elements(rootRels, "Relationship").find(item => item.attrs.Type?.endsWith("/officeDocument"));
    this.workbookPath = main ? resolveTarget("", main.attrs.Target) : "xl/workbook.xml";
    this.workbookXml = await this.zip.text(this.workbookPath);
    if (!this.workbookXml || !/<(?:\w+:)?workbook[\s>]/u.test(this.workbookXml)) throw unsupported("The archive is not a spreadsheet");
    if (this.zip.names().some(name => name.startsWith("_xmlsignatures/"))) this.lossReason = "signed";
    this.relations = new Map(elements(await this.zip.text(relsPath(this.workbookPath)), "Relationship").map(item => [item.attrs.Id, item.attrs]));
    const partOf = (kind) => { const found = [...this.relations.values()].find(item => item.Type?.endsWith(kind)); return found ? resolveTarget(this.workbookPath, found.Target) : null; };
    this.stylesPath = partOf("/styles");
    const themePath = partOf("/theme"), stringsPath = partOf("/sharedStrings");
    const stylesXml = this.stylesPath && await this.zip.text(this.stylesPath);
    if (!stylesXml) throw unsupported("The spreadsheet has no formats part");
    this.styles = new SpreadsheetStyles(stylesXml, themePath ? await this.zip.text(themePath) : "");
    const items = stringsPath ? elements(await this.zip.text(stringsPath), "si") : [];
    this.strings = items.map(item => stringItemText(item.inner));
    this.mixedStrings = new Set(items.flatMap((item, number) => (/<(?:\w+:)?(?:r|rPh)[\s>]/u.test(item.inner) ? [number] : [])));
    this.date1904 = ["1", "true"].includes(element(this.workbookXml, "workbookPr")?.attrs.date1904);
    const names = elements(element(this.workbookXml, "definedNames")?.inner, "definedName");
    this.hasNames = names.length > 0;
    this.hasSheetNames = names.some(item => item.attrs.localSheetId !== undefined);
    let cells = 0, index = 0;
    for (const item of elements(element(this.workbookXml, "sheets")?.inner, "sheet")) {
      const relationId = item.attrs["r:id"] ?? Object.entries(item.attrs).find(([name]) => name.endsWith(":id"))?.[1];
      const relation = this.relations.get(relationId);
      if (!relation) throw contractError("DOCUMENT_DAMAGED", "A sheet of the workbook is missing");
      const sheet = { id: `sheet-${index += 1}`, name: item.attrs.name, state: item.attrs.state, relationId, sheetNumber: Number(item.attrs.sheetId) || index, path: resolveTarget(this.workbookPath, relation.Target) };
      sheet.isGrid = relation.Type.endsWith("/worksheet");
      if (sheet.isGrid) {
        sheet.xml = await this.zip.text(sheet.path);
        if (!sheet.xml) throw contractError("DOCUMENT_DAMAGED", "A sheet of the workbook is missing");
        this._readSheet(sheet);
        cells += sheet.count;
        if (cells > MAX_CELLS) throw contractError("DOCUMENT_TOO_LARGE", "The spreadsheet has too many cells");
      }
      this.sheets.push(sheet);
    }
    await readPointingParts(this, { relsPath, resolveTarget });
  }

  /** The workbook as it is, for `restore`. Styles only ever gain formats and are not part of it. */
  state() { return { parts: new Map(this.zip.parts), texts: new Map(this.texts), workbookXml: this.workbookXml, sheets: this.sheets.map(sheet => ({ ...sheet })), known: new Map(this.known) }; }

  restore({ parts, texts, workbookXml, sheets, known }) {
    const styles = this.zip.parts.get(this.stylesPath);
    this.zip.parts = new Map(parts).set(this.stylesPath, styles);
    Object.assign(this, { texts: new Map(texts), workbookXml, sheets: sheets.map(sheet => ({ ...sheet })), known: new Map(known) });
  }

  /** The names of the workbook as [{ name, formula, sheet }]; `sheet` is the id of the only sheet that knows it, or null. */
  get names() {
    return elements(element(this.workbookXml, "definedNames")?.inner, "definedName").filter(({ attrs }) => attrs.name && !attrs.name.startsWith("_xlnm."))
      .map(({ attrs, inner }) => ({ name: attrs.name, formula: decodeXml(inner), sheet: attrs.localSheetId === undefined ? null : this.sheets[Number(attrs.localSheetId)]?.id ?? null }));
  }

  /** The file asks to be calculated when it is opened. */
  get mustCalculate() { return /^(?:1|true)$/u.test(element(this.workbookXml, "calcPr")?.attrs.fullCalcOnLoad || ""); }

  /** The formatted tables of the workbook as [{ name, sheet, sheetName, range, headings, totals, columns }]. */
  get tables() {
    return this.links.filter(({ kind, path }) => kind === "table" && this.zip.has(path)).flatMap(({ path, sheet }) => {
      const table = element(this.texts.get(path), "table"), range = parseRange(table?.attrs.ref), name = table?.attrs.displayName || table?.attrs.name;
      if (!range || !name) return [];
      return [{ name, sheet, sheetName: this.sheets.find(({ id }) => id === sheet)?.name, range, headings: Number(table.attrs.headerRowCount ?? 1), totals: Number(table.attrs.totalsRowCount ?? 0),
        columns: elements(element(table.inner, "tableColumns")?.inner, "tableColumn").map(({ attrs }) => String(attrs.name ?? "").replace(/_x([0-9A-F]{4})_/giu, (_, code) => String.fromCharCode(parseInt(code, 16)))) }];
    });
  }

  _readSheet(sheet) {
    const { xml } = sheet;
    if (/<\w+:worksheet[\s>]/u.test(xml) || /<!--|<!\[CDATA\[/u.test(xml)) this.lossReason ||= "unusual";
    sheet.rows = new Map();
    sheet.moved = false;
    sheet.count = 0;
    sheet.arrays = [];
    sheet.data = element(xml, "sheetData") || { xml: "", inner: "", index: xml.search(/<\/worksheet>/u) };
    const shared = new Map();
    let rowIndex = -1;
    for (const item of elements(sheet.data.inner, "row")) {
      rowIndex = item.attrs.r ? Number(item.attrs.r) - 1 : rowIndex + 1;
      const row = { attrs: item.attrs, cells: new Map() };
      let column = -1;
      for (const found of elements(item.inner, "c")) {
        column = found.attrs.r ? columnIndex(found.attrs.r.replace(/\d+$/u, "")) : column + 1;
        row.cells.set(column, this._readCell(found, rowIndex, column, shared, sheet.arrays));
        sheet.count += 1;
      }
      sheet.rows.set(rowIndex, row);
    }
    sheet.columns = elements(element(xml, "cols")?.inner, "col").map(item => ({ ...item.attrs, min: Number(item.attrs.min) - 1, max: Number(item.attrs.max) - 1 }));
    sheet.merges = elements(element(xml, "mergeCells")?.inner, "mergeCell").map(item => parseRange(item.attrs.ref)).filter(Boolean);
    sheet.others = topLevelNames(xml).filter(name => !POSITION_FREE.has(name));
    sheet.protected = sheet.others.includes("sheetProtection");
    const filter = element(xml, "autoFilter"), range = parseRange(filter?.attrs.ref);
    sheet.filter = range ? { range, columns: elements(filter.inner, "filterColumn").map(item => ({ offset: Number(item.attrs.colId) || 0, xml: item.xml, criteria: readCriteria(item) })) } : null;
  }

  _readCell(found, row, column, shared, arrays) {
    const { t = "n", s } = found.attrs;
    const cell = { xml: found.xml, format: Number(s) || 0, kind: t };
    const formula = element(found.inner, "f"), value = decodeXml(element(found.inner, "v")?.inner ?? "");
    if (formula) {
      cell.formulaXml = formula.xml;
      cell.formulaKind = formula.attrs.t || "normal";
      cell.formulaRange = formula.attrs.ref;
      const text = decodeXml(formula.inner).trim();
      if (cell.formulaKind === "array" || cell.formulaKind === "dataTable") arrays.push(parseRange(cell.formulaRange));
      if (cell.formulaKind === "shared") {
        cell.group = formula.attrs.si;
        if (text) shared.set(formula.attrs.si, { text, row, column });
        const master = shared.get(formula.attrs.si);
        if (!master) throw contractError("DOCUMENT_DAMAGED", "A shared formula has no source");
        cell.formula = shownFormula(`=${shiftFormula(master.text, row - master.row, column - master.column)}`);
      } else if (text) cell.formula = shownFormula(`=${text}`);
    }
    if (t === "s") cell.value = this.strings[Number(value)] ?? "";
    else if (t === "inlineStr") cell.value = stringItemText(element(found.inner, "is")?.inner);
    else if (t === "str") cell.value = value;
    else if (t === "b") cell.value = value === "1" || value === "true" ? 1 : 0;
    else if (t === "e" || t === "d") cell.value = value;
    else if (value !== "") cell.value = Number(value);
    // written anew in another place it would lose something: mixed formatting, an error or date kept as such, spilled results
    cell.fixed = (t === "s" && this.mixedStrings.has(Number(value))) || (t === "inlineStr" && /<(?:\w+:)?(?:r|rPh)[\s>]/u.test(found.inner)) || (!formula && (t === "e" || t === "d")) || found.attrs.cm !== undefined || found.attrs.vm !== undefined;
    return cell;
  }

  get hasFormulas() { return this.sheets.some(sheet => sheet.isGrid && [...sheet.rows.values()].some(row => [...row.cells.values()].some(cell => cell.formulaXml))); }

  /** What the grid shows. Sheets that are not cells (chart sheets) stay in the file and are named in `hiddenParts`. */
  toGrid(name = "") {
    const styles = {}, sheets = {}, order = [];
    const styleOf = (index) => { const key = styleKey(index); styles[key] ||= this.styles.toGrid(index, this.builtinFormats); return key; };
    for (const sheet of this.sheets.filter(item => item.isGrid)) {
      const cellData = {}, rowData = {}, columnData = {};
      let lastRow = 0, lastColumn = 0;
      for (const [index, row] of sheet.rows) {
        const line = {};
        for (const [column, cell] of row.cells) {
          const item = {};
          if (cell.format) item.s = styleOf(cell.format);
          if (cell.formula) item.f = cell.formula;
          if (cell.value !== undefined) { item.v = cell.value; item.t = cell.kind === "b" ? BOOLEAN : typeof cell.value === "number" ? NUMBER : STRING; }
          if (Object.keys(item).length) { line[column] = item; lastColumn = Math.max(lastColumn, column); }
        }
        if (Object.keys(line).length) { cellData[index] = line; lastRow = Math.max(lastRow, index); }
        const isHidden = isOn(row.attrs.hidden) && !(sheet.filter && index > sheet.filter.range.startRow && index <= sheet.filter.range.endRow);   // rows a filter hides: filterOf
        if (row.attrs.ht || isHidden) rowData[index] = { ...(row.attrs.ht ? { h: Math.round(Number(row.attrs.ht) * 4 / 3), ia: 0 } : {}), ...(isHidden ? { hd: 1 } : {}) };
      }
      for (const item of sheet.columns) for (let column = item.min; column <= Math.min(item.max, lastColumn + 200); column += 1) {
        columnData[column] = { ...(item.width ? { w: pixelsOfWidth(Number(item.width)) } : {}), ...(isOn(item.hidden) ? { hd: 1 } : {}) };
      }
      for (const merge of sheet.merges) { lastRow = Math.max(lastRow, merge.endRow); lastColumn = Math.max(lastColumn, merge.endColumn); }
      sheets[sheet.id] = { id: sheet.id, name: sheet.name, hidden: sheet.state && sheet.state !== "visible" ? 1 : 0, rowCount: Math.max(lastRow + 101, 200), columnCount: Math.max(lastColumn + 11, 30), cellData, rowData, columnData, mergeData: sheet.merges.map(merge => ({ ...merge })) };
      order.push(sheet.id);
    }
    if (!order.length) throw unsupported("The workbook has no sheet with cells");
    return { id: `book-${crypto.randomUUID()}`, name, styles, sheets, sheetOrder: order };
  }

  /** The filter of a sheet and the rows it hides, as the file has them; null without one. */
  filterOf(sheetId) {
    const sheet = this.sheets.find(item => item.id === sheetId);
    if (!sheet?.filter) return null;
    const { range, columns } = sheet.filter, hidden = new Set();
    for (const [row, { attrs }] of sheet.rows) if (isOn(attrs.hidden) && row > range.startRow && row <= range.endRow) hidden.add(row);
    return { range: { ...range }, columns: new Map(columns.map(({ offset, xml, criteria }) => [offset, { xml, criteria }])), hidden };
  }

  /** The formatted tables of a sheet: their range with headings and totals, and whether they filter. */
  async tablesOn(sheetId) {
    const tables = [];
    for (const xml of await this._related(sheetId, "/table")) {
      const table = element(xml, "table"), range = parseRange(table?.attrs.ref);
      if (range) tables.push({ range, headings: Number(table.attrs.headerRowCount ?? 1), totals: Number(table.attrs.totalsRowCount ?? 0), filters: Boolean(element(table.inner, "autoFilter")) });
    }
    return tables;
  }

  async _related(sheetId, type) {
    const sheet = this.sheets.find(item => item.id === sheetId);
    if (!sheet) return [];
    const links = elements(await this.zip.text(relsPath(sheet.path)), "Relationship").filter(item => item.attrs.Type?.endsWith(type) && item.attrs.TargetMode !== "External");
    return Promise.all(links.map(async item => (await this.zip.text(resolveTarget(sheet.path, item.attrs.Target))) || ""));
  }

  /** The array formula of the file that has cells in this area, as the name of its first cell. */
  arrayIn(sheetId, { startRow, endRow, startColumn, endColumn }) {
    const array = this.sheets.find(item => item.id === sheetId)?.arrays.find(range => range && range.startRow <= endRow && range.endRow >= startRow && range.startColumn <= endColumn && range.endColumn >= startColumn);
    return array ? cellName(array.startRow, array.startColumn) : null;
  }

  /** A cell of the file in this area that cannot be written in another place without losing something, as its name. */
  fixedCell(sheetId, { startRow, endRow, startColumn, endColumn }) {
    const sheet = this.sheets.find(item => item.id === sheetId);
    if (!sheet) return null;
    const array = this.arrayIn(sheetId, { startRow, endRow, startColumn, endColumn });
    if (array) return array;
    for (const [row, { cells }] of sheet.rows) if (row >= startRow && row <= endRow) for (const [column, cell] of cells) if (cell.fixed && column >= startColumn && column <= endColumn) return cellName(row, column);
    return null;
  }

  /** What besides cells points at cells of this sheet (comments, links, rules, names, charts, pivots), as ranges. */
  async placesOn(sheetId) {
    const sheet = this.sheets.find(item => item.id === sheetId), found = [];
    if (!sheet) return found;
    const isThis = name => name !== null && name.toLowerCase() === String(sheet.name).toLowerCase();
    const add = (ref) => { for (const part of String(ref || "").trim().split(/\s+/u)) { const range = parseRange(part); if (range) found.push(range); } };
    const addFormula = (text, own = false) => { for (const place of placesIn(decodeXml(text))) if (place.sheet === null ? own : isThis(place.sheet) || place.sheet.includes(":")) found.push(place.range); };
    let xml = sheet.xml.slice(0, sheet.data.index) + sheet.xml.slice(sheet.data.index + sheet.data.xml.length);
    for (const name of NOT_ATTACHED) { const old = element(xml, name); if (old) xml = xml.replace(old.xml, () => ""); }
    for (const [, ref] of xml.matchAll(/\s(?:ref|sqref)="([^"]*)"/gu)) add(ref);
    for (const item of elements(xml, "sqref")) add(item.inner);
    for (const item of elements(xml, "f")) addFormula(item.inner, true);
    for (const text of await this._related(sheetId, "/comments")) for (const item of elements(text, "comment")) add(item.attrs.ref);
    for (const item of elements(element(this.workbookXml, "definedNames")?.inner, "definedName")) if (!item.attrs.name?.startsWith("_xlnm.")) addFormula(item.inner);
    for (const name of this.zip.names()) {
      if (/(?:^|\/)charts\/[^/]*\.xml$/u.test(name)) for (const item of elements(await this.zip.text(name), "f")) addFormula(item.inner);
      if (/pivotCacheDefinition[^/]*\.xml$/u.test(name)) for (const { attrs } of elements(await this.zip.text(name), "worksheetSource")) if (isThis(attrs.sheet ?? null)) add(attrs.ref);
    }
    return found;
  }

  /** The changes of rows, columns and sheets this file can take without breaking something that points at cells. */
  allows(change, sheetId, { formulas = this.hasFormulas } = {}) {
    if (change === "add-sheet" || change === "order-sheets") return !this.hasSheetNames;
    const pointed = formulas || this.hasNames;
    if (change === "rename-sheet" || change === "remove-sheet") return !pointed && this.sheets.every(sheet => sheet.isGrid && !this._relatedParts(sheet)) && !this.zip.names().some(name => /pivot|charts?\//iu.test(name));
    const sheet = this.sheets.find(item => item.id === sheetId);
    return !pointed && (!sheet || (sheet.isGrid && !sheet.others.length));
  }

  _relatedParts(sheet) { return this.zip.has(relsPath(sheet.path)); }

  /** What a grid cell holds, comparable before and after an edit. */
  static signature(cell) {
    if (!cell) return "";
    const style = cell.s === undefined || cell.s === null ? "" : typeof cell.s === "string" ? cell.s : JSON.stringify(cell.s);
    const content = cell.f ? `f${cell.f}` : cell.p?.body ? `p${JSON.stringify(cell.p.body)}` : cell.v === undefined || cell.v === null || cell.v === "" ? "" : `${cell.t === NUMBER || (cell.t === undefined && typeof cell.v === "number") ? "n" : cell.t === BOOLEAN ? "b" : "s"}${cell.v}`;
    return content || style ? `${style}|${content}` : "";
  }

  /** Remember the grid as it is now as "the same as the file". */
  adopt(snapshot) {
    this.known = new Map();
    for (const [id, sheet] of Object.entries(snapshot.sheets)) {
      const cells = new Map();
      for (const [row, line] of Object.entries(sheet.cellData || {})) for (const [column, cell] of Object.entries(line || {})) {
        const signature = XlsxWorkbook.signature(cell);
        if (!signature) continue;
        if (!cells.has(Number(row))) cells.set(Number(row), new Map());
        cells.get(Number(row)).set(Number(column), { signature, value: cell.f ? cell.v : undefined });
      }
      this.known.set(id, { cells, rows: sizes(sheet.rowData, "h"), columns: sizes(sheet.columnData, "w"), merges: mergeKey(sheet.mergeData) });
    }
  }

  /**
   * The file with the grid's changes. `resized` holds the ids of sheets where cells were moved without the workbook
   * (WorkbookMoves), so a position no longer says which cell of the file it was; `filters` the filter of each sheet where the person
   * changed it (null: taken away). The workbook afterwards stands for the new file.
   */
  async save(snapshot, { resized = new Set(), filters = new Map() } = {}) {
    if (this.lossReason) throw contractError("DOCUMENT_CANNOT_WRITE", "This workbook cannot be written back");
    let recalculate = false, formulasChanged = false;
    const next = [];
    const order = (snapshot.sheetOrder || Object.keys(snapshot.sheets)).filter(id => snapshot.sheets[id]);
    const texts = new Map();
    for (const id of order) {
      const grid = snapshot.sheets[id];
      const existing = this.sheets.find(sheet => sheet.id === id);
      const sheet = existing || this._newSheet(id);
      const known = existing && !resized.has(id) ? this.known.get(id) : null;
      const written = this._writeSheet(sheet, grid, known, snapshot.styles || {}, filters.get(id));
      recalculate ||= written.contentChanged || filters.has(id);   // totals of the shown rows
      formulasChanged ||= written.formulasChanged;
      if (written.xml !== sheet.xml || !existing || sheet.moved) texts.set(sheet, written.xml);
      next.push({ sheet, name: grid.name, isNew: !existing });
    }
    const kept = new Set(next.map(item => item.sheet));
    const removed = this.sheets.filter(sheet => sheet.isGrid && !kept.has(sheet));
    // everything above only reads and may refuse; from here on the package changes
    for (const [sheet, xml] of texts) { sheet.xml = xml; this.zip.set(sheet.path, xml); }
    if (this.styles.changed) this.zip.set(this.stylesPath, this.styles.toXml());
    await this._writeWorkbook(next, removed);
    for (const [id, filter] of filters) this._writeFilterName(this.sheets.findIndex(sheet => sheet.id === id), filter);
    if (formulasChanged) await this._dropCalculationChain();
    if (recalculate && this._formulasIn(snapshot)) this._calculateOnOpen();
    this.zip.set(this.workbookPath, this.workbookXml);
    const bytes = await this.zip.toBytes();
    for (const sheet of texts.keys()) this._readSheet(sheet);
    this.adopt(snapshot);
    return bytes;
  }

  /** A new file from a grid that did not come from an .xlsx file (or whose file cannot be written back). */
  static async fromGrid(grid, { filters, ...options } = {}) {
    const book = await XlsxWorkbook.blank(options);
    // format ids of the grid belong to another file: here they are only names of styles
    const rename = (id) => (typeof id === "string" ? `other-${id}` : id);
    const styles = Object.fromEntries(Object.entries(grid.styles || {}).map(([id, style]) => [rename(id), style]));
    const sheets = Object.fromEntries(Object.entries(grid.sheets).map(([id, sheet]) => [id, { ...sheet, cellData: Object.fromEntries(Object.entries(sheet.cellData || {}).map(([row, line]) => [row, Object.fromEntries(Object.entries(line || {}).map(([column, cell]) => [column, cell && { ...cell, ...(cell.s ? { s: rename(cell.s) } : {}) }]))])) }]));
    const bytes = await book.save({ ...grid, styles, sheets }, { filters });
    return { book, bytes };
  }

  _formulasIn(snapshot) { return Object.values(snapshot.sheets).some(sheet => Object.values(sheet.cellData || {}).some(line => Object.values(line || {}).some(cell => cell?.f))); }

  _newSheet(id) {
    const used = new Set([...this.zip.names(), ...this.sheets.map(sheet => sheet.path)]);
    const folder = this.workbookPath.split("/").slice(0, -1).join("/");
    let number = 1;
    while (used.has(`${folder}/worksheets/sheet${number}.xml`) || this._reserved?.has(number)) number += 1;
    (this._reserved ||= new Set()).add(number);
    const sheet = { id, path: `${folder}/worksheets/sheet${number}.xml`, target: `worksheets/sheet${number}.xml`, isGrid: true, xml: BLANK_SHEET };
    this._readSheet(sheet);
    return sheet;
  }

  _formatNumber(cell, original, styles) {
    if (cell.s === undefined || cell.s === null || cell.s === "") return null;
    if (typeof cell.s === "string") {
      if (/^format-\d+$/u.test(cell.s)) return Number(cell.s.slice(7));
      const key = `${cell.s}/${original}`;
      if (!this.styleNumbers.has(key)) this.styleNumbers.set(key, this.styles.fromGrid(styles[cell.s] || {}, original, this.builtinFormats));
      return this.styleNumbers.get(key);
    }
    return this.styles.fromGrid(cell.s, original, this.builtinFormats);
  }

  _writeSheet(sheet, grid, known, styles, filter) {
    const columnFormat = (column) => Number(sheet.columns.find(item => column >= item.min && column <= item.max)?.style) || 0;
    const lines = new Map(Object.entries(grid.cellData || {}).map(([row, line]) => [Number(row), line || {}]));
    const rowIndexes = new Set([...lines.keys(), ...(known ? sheet.rows.keys() : [])]);
    const heights = sizes(grid.rowData, "h");
    for (const row of heights.keys()) if (!known || known.rows.get(row) !== heights.get(row)) rowIndexes.add(row);
    const wasFiltered = filter === undefined ? new Set() : new Set(known && sheet.filter ? this.filterOf(sheet.id).hidden : []);
    for (const row of filter?.hidden || []) rowIndexes.add(row);
    let contentChanged = Boolean(sheet.moved), formulasChanged = Boolean(sheet.moved), changed = !known || filter !== undefined || Boolean(sheet.moved);
    const loose = new Set();   // shared formulas whose cells must each get their own text
    const edits = new Map();
    for (const row of rowIndexes) {
      const original = known && sheet.rows.get(row), line = lines.get(row) || {};
      const columns = new Set([...Object.keys(line).map(Number), ...(original ? original.cells.keys() : [])]);
      for (const column of columns) {
        const cell = line[column], before = original?.cells.get(column), was = known?.cells.get(row)?.get(column);
        const signature = XlsxWorkbook.signature(cell);
        const recalculated = Boolean(before?.formulaXml && cell?.f && signature === was?.signature && cell.v !== was?.value);
        if (known && signature === (was?.signature || "") && !recalculated) continue;
        const contentIsNew = recalculated || (signature.split("|").slice(1).join("|") !== (was?.signature || "").split("|").slice(1).join("|"));
        if (contentIsNew && !recalculated && before) this._refuseArrayParts(sheet, row, column);
        if (contentIsNew && !recalculated && before?.formulaKind === "shared") loose.add(before.group);
        if (contentIsNew && !recalculated && (before?.formulaXml || cell?.f)) formulasChanged = true;
        contentChanged ||= contentIsNew;
        edits.set(`${row}:${column}`, { cell, contentIsNew, recalculated });
        changed = true;
      }
    }
    const rows = [];
    let maxRow = 0, maxColumn = 0, minRow = Infinity, minColumn = Infinity;
    for (const row of [...rowIndexes].sort((a, b) => a - b)) {
      const original = known && sheet.rows.get(row), line = lines.get(row) || {};
      const attrs = { ...original?.attrs, r: row + 1 };
      if (wasFiltered.has(row)) delete attrs.hidden;
      if (filter?.hidden.has(row)) attrs.hidden = 1;
      const height = heights.get(row);
      if (known ? known.rows.get(row) !== height : height !== undefined) {
        changed = true;
        if (height === undefined) { delete attrs.ht; delete attrs.customHeight; }
        else Object.assign(attrs, { ht: Math.round(height * 75) / 100, customHeight: 1 });
      }
      const columns = [...new Set([...Object.keys(line).map(Number), ...(original ? original.cells.keys() : [])])].sort((a, b) => a - b);
      const cells = [];
      for (const column of columns) {
        const before = original?.cells.get(column), edit = edits.get(`${row}:${column}`);
        const name = cellName(row, column);
        let xml;
        if (edit) xml = this._cellXml(name, edit, before, Number(original?.attrs.s && original.attrs.customFormat ? original.attrs.s : columnFormat(column)), styles);
        else if (before && loose.has(before.group)) xml = placed(this._replaceFormula(before), name);
        else xml = before ? placed(before.xml, name) : "";
        if (!xml) continue;
        cells.push(xml);
        minRow = Math.min(minRow, row); maxRow = Math.max(maxRow, row); minColumn = Math.min(minColumn, column); maxColumn = Math.max(maxColumn, column);
      }
      if (attrs.spans && cells.length) { const [from, to] = attrs.spans.split(" ")[0].split(":").map(Number); if (minColumn + 1 < from || maxColumn + 1 > to) delete attrs.spans; }
      if (cells.length || original || attrs.ht || attrs.hidden) rows.push(cells.length ? `<row${attributeText(attrs)}>${cells.join("")}</row>` : `<row${attributeText(attrs)}/>`);
    }
    let { xml } = sheet;
    if (changed) {
      const data = rows.length ? `<sheetData>${rows.join("")}</sheetData>` : "<sheetData/>";
      xml = xml.slice(0, sheet.data.index) + data + xml.slice(sheet.data.index + sheet.data.xml.length);
      if (maxRow >= minRow) xml = xml.replace(/<dimension\b[^>]*\/>/u, `<dimension ref="${rangeName({ startRow: minRow, endRow: maxRow, startColumn: minColumn, endColumn: maxColumn })}"/>`);
    }
    xml = this._writeColumns(xml, sheet, sizes(grid.columnData, "w"), known);
    xml = this._writeMerges(xml, grid.mergeData || [], known);
    if (filter !== undefined) xml = this._writeFilter(xml, filter, grid, styles);
    return { xml, contentChanged, formulasChanged };
  }

  /** One cell of an array formula cannot change without the others. */
  _refuseArrayParts(sheet, row, column) {
    if (sheet.arrays.some(range => range && row >= range.startRow && row <= range.endRow && column >= range.startColumn && column <= range.endColumn)) {
      throw Object.assign(contractError("CELL_IN_ARRAY_FORMULA", "The cell belongs to an array formula"), { cell: `${sheet.name}!${cellName(row, column)}` });
    }
  }

  _replaceFormula(cell) {
    return cell.xml.replace(cell.formulaXml, () => `<f>${encodeXml(storedFormula(cell.formula).slice(1))}</f>`);
  }

  _cellXml(name, { cell, contentIsNew, recalculated }, before, inherited, styles) {
    const format = cell ? this._formatNumber(cell, before ? before.format : inherited, styles) ?? (before ? 0 : inherited) : 0;
    if (before && !contentIsNew) {
      // only the format changed: everything else inside the cell stays as written
      const open = before.xml.slice(0, before.xml.indexOf(">") + 1), selfClosed = open.endsWith("/>");
      const { s: _old, ...rest } = attributes(open);
      return `<c${attributeText({ ...rest, r: name, s: format || undefined })}${selfClosed ? "/>" : ">"}${selfClosed ? "" : before.xml.slice(open.length)}`;
    }
    const head = { r: name, s: format || undefined };
    if (!cell) return "";
    if (cell.f) {
      const formula = recalculated ? before.formulaXml : `<f>${encodeXml(storedFormula(cell.f).replace(/^=/u, ""))}</f>`;
      const { v } = cell;
      const usable = v !== undefined && v !== null && v !== "" && !(typeof v === "string" && ERROR_VALUE.test(v));
      if (!usable) return `<c${attributeText(head)}>${formula}</c>`;   // worked out again by the next program that opens it
      const kind = cell.t === BOOLEAN ? "b" : typeof v === "number" || cell.t === NUMBER ? undefined : "str";
      return `<c${attributeText({ ...head, t: kind })}>${formula}<v>${encodeXml(kind === "b" ? Number(v) : v)}</v></c>`;
    }
    const body = cell.p?.body;
    if (body) return `<c${attributeText({ ...head, t: "inlineStr" })}><is>${richText(body)}</is></c>`;
    const { v } = cell;
    if (v === undefined || v === null || v === "") return format ? `<c${attributeText(head)}/>` : "";
    if (cell.t === BOOLEAN) return `<c${attributeText({ ...head, t: "b" })}><v>${Number(v) ? 1 : 0}</v></c>`;
    if (cell.t === NUMBER || (cell.t === undefined && typeof v === "number")) return `<c${attributeText(head)}><v>${Number(v)}</v></c>`;
    if (ERROR_VALUE.test(v) && before?.kind === "e") return `<c${attributeText({ ...head, t: "e" })}><v>${encodeXml(v)}</v></c>`;
    return `<c${attributeText({ ...head, t: "inlineStr" })}><is><t xml:space="preserve">${encodeXml(v)}</t></is></c>`;
  }

  _writeColumns(xml, sheet, widths, known) {
    const touched = [...new Set([...widths.keys(), ...(known?.columns.keys() || [])])].filter(column => (known ? known.columns.get(column) !== widths.get(column) : widths.get(column) !== undefined));
    if (!touched.length) return xml;
    let ranges = known ? sheet.columns.map(item => ({ ...item })) : [];
    for (const column of touched) {
      const hit = ranges.find(item => column >= item.min && column <= item.max);
      ranges = ranges.filter(item => item !== hit);
      if (hit && hit.min < column) ranges.push({ ...hit, max: column - 1 });
      if (hit && hit.max > column) ranges.push({ ...hit, min: column + 1 });
      ranges.push({ ...hit, min: column, max: column, width: widthOfPixels(widths.get(column) ?? 64), customWidth: 1 });
    }
    const items = ranges.sort((a, b) => a.min - b.min).map(item => `<col${attributeText({ ...item, min: item.min + 1, max: item.max + 1 })}/>`).join("");
    const old = element(xml, "cols");
    if (old) return xml.slice(0, old.index) + `<cols>${items}</cols>` + xml.slice(old.index + old.xml.length);
    return xml.replace(/<sheetData\b/u, `<cols>${items}</cols><sheetData`);
  }

  _writeMerges(xml, merges, known) {
    if (known ? mergeKey(merges) === known.merges : !merges.length && !element(xml, "mergeCells")) return xml;
    const old = element(xml, "mergeCells");
    if (old) xml = xml.slice(0, old.index) + xml.slice(old.index + old.xml.length);
    if (!merges.length) return xml;
    const at = placeAfter(xml, BEFORE_MERGES);
    return `${xml.slice(0, at)}<mergeCells count="${merges.length}">${merges.map(merge => `<mergeCell ref="${rangeName(merge)}"/>`).join("")}</mergeCells>${xml.slice(at)}`;
  }

  _writeFilter(xml, filter, grid, styles) {
    for (const name of ["autoFilter", ...(filter ? [] : ["sortState"])]) { const old = element(xml, name); if (old) xml = xml.slice(0, old.index) + xml.slice(old.index + old.xml.length); }
    if (!filter) return xml.replace(/(<sheetPr\b[^>]*?)\sfilterMode="[^"]*"/u, "$1");
    const columns = [...filter.columns].sort(([a], [b]) => a - b).map(([offset, { xml: kept, criteria }]) => kept || writeCriteria({ offset, criteria, range: filter.range, grid, styles, date1904: this.date1904 }));
    const at = placeAfter(xml, BEFORE_FILTER);
    return `${xml.slice(0, at)}<autoFilter ref="${rangeName(filter.range)}">${columns.join("")}</autoFilter>${xml.slice(at)}`;
  }

  /** The hidden name other programs keep for the filtered range of a sheet. */
  _writeFilterName(index, filter) {
    const names = element(this.workbookXml, "definedNames");
    const old = elements(names?.inner, "definedName").find(item => item.attrs.name === "_xlnm._FilterDatabase" && Number(item.attrs.localSheetId) === index);
    if (!old) return;
    const { startRow, endRow, startColumn, endColumn } = filter?.range || {}, fixed = (row, column) => cellName(row, column).replace(/^([A-Z]+)/u, "$$$1$$");
    const next = filter ? old.xml.replace(old.inner, () => `${old.inner.slice(0, old.inner.lastIndexOf("!") + 1)}${fixed(startRow, startColumn)}:${fixed(endRow, endColumn)}`) : "";
    const list = names.inner.replace(old.xml, () => next);
    this.workbookXml = this.workbookXml.replace(names.xml, () => (list.trim() ? `<definedNames>${list}</definedNames>` : ""));
  }

  async _writeWorkbook(next, removed) {
    const relations = relsPath(this.workbookPath);
    let rels = await this.zip.text(relations), types = await this.zip.text("[Content_Types].xml");
    const block = element(this.workbookXml, "sheets");
    const tags = new Map(elements(block.inner, "sheet").map(item => [item.attrs["r:id"] ?? Object.entries(item.attrs).find(([name]) => name.endsWith(":id"))?.[1], item]));
    let number = Math.max(0, ...this.sheets.map(sheet => sheet.sheetNumber || 0));
    let relationNumber = Math.max(0, ...elements(rels, "Relationship").map(item => Number(/\d+$/u.exec(item.attrs.Id)?.[0]) || 0));
    for (const item of next.filter(entry => entry.isNew)) {
      const { sheet } = item;
      sheet.sheetNumber = number += 1;
      sheet.relationId = `rId${relationNumber += 1}`;
      rels = rels.replace(/<\/Relationships>|<Relationships([^>]*)\/>/u, (match, attrs) => `${attrs === undefined ? "" : `<Relationships${attrs}>`}<Relationship Id="${sheet.relationId}" Type="${REL}/worksheet" Target="${sheet.target}"/></Relationships>`);
      types = types.replace("</Types>", `<Override PartName="/${sheet.path}" ContentType="${TYPES}.worksheet+xml"/></Types>`);
    }
    for (const sheet of removed) {
      rels = rels.replace(elements(rels, "Relationship").find(item => item.attrs.Id === sheet.relationId)?.xml || "\0", "");
      types = types.replace(elements(types, "Override").find(item => item.attrs.PartName === `/${sheet.path}`)?.xml || "\0", "");
      this.zip.remove(sheet.path);
      this.zip.remove(relsPath(sheet.path));
    }
    const tagOf = ({ sheet, name }) => {
      const tag = tags.get(sheet.relationId);
      if (tag && tag.attrs.name === name) return tag.xml;
      if (tag) return `<sheet${attributeText({ ...tag.attrs, name })}/>`;
      return `<sheet name="${encodeXml(name)}" sheetId="${sheet.sheetNumber}" r:id="${sheet.relationId}"/>`;
    };
    // sheets the grid does not show (chart sheets) keep their place
    const queue = [...next], sheets = [];
    for (const sheet of this.sheets) {
      if (!sheet.isGrid) sheets.push({ sheet, name: sheet.name });
      else if (queue.length && !removed.includes(sheet)) sheets.push(queue.shift());
    }
    sheets.push(...queue);
    const list = sheets.map(tagOf).join("");
    if (list !== block.inner.trim()) {
      this.workbookXml = this.workbookXml.slice(0, block.index) + `<sheets>${list}</sheets>` + this.workbookXml.slice(block.index + block.xml.length);
      if (removed.length) this.workbookXml = this.workbookXml.replace(/\s(?:activeTab|firstSheet)="\d+"/gu, "");
    }
    if (next.some(entry => entry.isNew) || removed.length) { this.zip.set(relations, rels); this.zip.set("[Content_Types].xml", types); }
    for (const item of next) item.sheet.name = item.name;
    this.sheets = sheets.map(item => item.sheet);
  }

  /** The list of formulas another program kept; it writes a new one, and a wrong one makes it report a broken file. */
  async _dropCalculationChain() {
    const relations = relsPath(this.workbookPath);
    const rels = await this.zip.text(relations);
    const link = elements(rels, "Relationship").find(item => item.attrs.Type?.endsWith("/calcChain"));
    if (!link) return;
    const part = resolveTarget(this.workbookPath, link.attrs.Target);
    const types = await this.zip.text("[Content_Types].xml");
    this.zip.set(relations, rels.replace(link.xml, ""));
    this.zip.set("[Content_Types].xml", types.replace(elements(types, "Override").find(item => item.attrs.PartName === `/${part}`)?.xml || "\0", ""));
    this.zip.remove(part);
  }

  _calculateOnOpen() {
    const old = element(this.workbookXml, "calcPr");
    const next = `<calcPr${attributeText({ ...old?.attrs, fullCalcOnLoad: 1 })}/>`;
    if (old) this.workbookXml = this.workbookXml.replace(old.xml, next);
    else {
      const after = element(this.workbookXml, "definedNames") || element(this.workbookXml, "externalReferences") || element(this.workbookXml, "functionGroups") || element(this.workbookXml, "sheets");
      this.workbookXml = this.workbookXml.slice(0, after.index + after.xml.length) + next + this.workbookXml.slice(after.index + after.xml.length);
    }
  }
}

/** The cell as written, with the name of the place it has now. */
const placed = (xml, name) => xml.replace(/^<c\b([^>]*?)\sr="[^"]*"|^<c\b/u, (_, before = "") => `<c${before} r="${name}"`);

/** Where an element goes that comes after all of these. */
function placeAfter(xml, names) {
  let at = 0;
  for (const name of names) { const found = element(xml, name); if (found) at = Math.max(at, found.index + found.xml.length); }
  return at;
}

function sizes(data, key) {
  const found = new Map();
  for (const [index, item] of Object.entries(data || {})) if (item?.[key] !== undefined) found.set(Number(index), item[key]);
  return found;
}

const mergeKey = (merges) => JSON.stringify((merges || []).map(rangeName).sort());

function richText(body) {
  const text = body.dataStream.replace(/\r\n$/u, "");
  const clean = (part) => encodeXml(part.replace(/\r\n?/gu, "\n"));
  const runs = (body.textRuns || []).filter(run => run.st < text.length && run.ts && Object.keys(run.ts).length);
  if (!runs.length) return `<t xml:space="preserve">${clean(text)}</t>`;
  const parts = [];
  let at = 0;
  const add = (to, style) => { if (to > at) parts.push(`<r>${style ? `<rPr>${SpreadsheetStyles.fontXml(style, { run: true })}</rPr>` : ""}<t xml:space="preserve">${clean(text.slice(at, to))}</t></r>`); at = Math.max(at, to); };
  for (const run of runs) { add(run.st); add(Math.min(run.ed, text.length), run.ts); }
  add(text.length);
  return parts.join("");
}
