import { attributeText, attributes, decodeXml, element, elements, encodeXml } from "./SpreadsheetXml.js";
import { cellName, parseRange, rangeName } from "./FormulaText.js";
import { storedFormula } from "./EngineFormula.js";
import { MoveRefusal, SIDES, movedFormula, movedIndex, movedPieces, movedRanges, movedRule, movedSpan } from "./SheetMoves.js";

/**
 * Rows or columns of an open .xlsx file added, removed or moved, in everything of the file that points at cells: the cells
 * themselves, formulas, names, rules, links, comments, filters, tables, charts and pictures. Nothing changes until all of it
 * is worked out: what cannot follow is refused as a whole (MoveRefusal).
 */

/** Elements of a sheet that hold no places, or whose places are moved below. With any other element the move is refused. */
const FOLLOWED = new Set(["sheetPr", "dimension", "sheetViews", "sheetFormatPr", "cols", "sheetData", "sheetCalcPr", "protectedRanges", "autoFilter", "sortState", "mergeCells", "phoneticPr", "dataConsolidate",
  "conditionalFormatting", "dataValidations", "hyperlinks", "printOptions", "pageMargins", "pageSetup", "headerFooter", "rowBreaks", "colBreaks", "customProperties", "ignoredErrors",
  "drawing", "legacyDrawing", "legacyDrawingHF", "drawingHF", "picture", "tableParts", "extLst"]);

const PART_KINDS = { "/comments": "comments", "/threadedComment": "threads", "/vmlDrawing": "notes", "/drawing": "drawing", "/table": "table", "/pivotTable": "pivot", "/tableSingleCells": "mapped", "/ctrlProp": "control" };

/** The parts of the file that point at cells, as [{ path, kind, sheet }], and their text in `book.texts`. */
export async function readPointingParts(book, { relsPath, resolveTarget }) {
  book.links = [];
  book.texts = new Map();
  const add = async (path, kind, sheet = null) => {
    const text = await book.zip.text(path);
    if (text === null) return;
    book.links.push({ path, kind, sheet });
    book.texts.set(path, text);
  };
  for (const sheet of book.sheets) for (const { attrs } of elements(await book.zip.text(relsPath(sheet.path)), "Relationship")) {
    const kind = PART_KINDS[Object.keys(PART_KINDS).find(end => attrs.Type?.endsWith(end))];
    if (kind && attrs.TargetMode !== "External") await add(resolveTarget(sheet.path, attrs.Target), kind, sheet.id);
  }
  for (const name of book.zip.names()) {
    if (/(?:^|\/)charts\/[^/]*\.xml$/u.test(name)) await add(name, "chart");
    else if (/pivotCacheDefinition[^/]*\.xml$/u.test(name)) await add(name, "cache");
    else if (/(?:^|\/)revisions\//u.test(name)) book.isShared = true;
  }
}

/** The text with each element of these names replaced by change(item, name): a string, or undefined to keep it. */
function rewrite(xml, names, change) {
  const pattern = new RegExp(`<((?:\\w+:)?(${names.join("|")}))(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</\\1>)`, "gu");
  return xml.replace(pattern, (whole, tag, name, attrs, inner) => change({ xml: whole, tag, attrs: attributes(attrs), inner: inner ?? "" }, name) ?? whole);
}
const tagText = ({ tag }, attrs, inner) => (inner ? `<${tag}${attributeText(attrs)}>${inner}</${tag}>` : `<${tag}${attributeText(attrs)}/>`);
/** The element with other attributes; what is inside stays as written. */
const withAttributes = (item, changes) => tagText(item, { ...item.attrs, ...changes }, item.inner);

class Move {
  constructor(book, move, idOf) {
    Object.assign(this, { book, move, idOf });
    [this.start, this.end, this.last] = SIDES[move.axis];
  }

  formula(text, context) { return movedFormula(text, this.move, { idOf: this.idOf, ...context }); }
  isMoved(sheet) { return sheet === this.move.sheet; }
  /** A range that must stay one, afterwards; null when nothing is left. */
  span(range) {
    const span = movedSpan(this.move, range[this.start], range[this.end], this.last);
    return span && { ...range, [this.start]: span[0], [this.end]: span[1] };
  }
  ranges(sqref) { return String(sqref || "").trim().split(/\s+/u).map(parseRange).filter(Boolean); }
  after(ranges) { return ranges.flatMap(range => movedRanges(this.move, range)); }
  /** New rows look like the row above them: its rules and checks go on in them. */
  grown(range) {
    const { kind, at, count } = this.move;
    return kind === "insert" && range[this.end] === at - 1 ? { ...range, [this.end]: Math.min(at - 1 + count, this.last) } : range;
  }
  inXml(xml, names, context) { return rewrite(xml, names, item => { const old = decodeXml(item.inner), next = this.formula(old, context); return next === old ? undefined : tagText(item, item.attrs, encodeXml(next)); }); }

  /** An element with places of its own (`sqref`, as attribute or inside) and formulas written for the first of them. */
  rule(item, sheet, formulas) {
    const own = element(item.inner, "sqref"), before = this.ranges(own ? decodeXml(own.inner) : item.attrs.sqref);
    const after = this.isMoved(sheet) ? this.after(before).map(range => this.grown(range)) : before;
    if (!before.length) return undefined;
    if (!after.length) return "";
    const follow = text => (this.isMoved(sheet) ? movedRule(text, this.move, before, after, { own: sheet, idOf: this.idOf }) : this.formula(text, { own: sheet }));
    let inner = rewrite(item.inner, formulas, part => { const old = decodeXml(part.inner), next = follow(old); return next === old ? undefined : tagText(part, part.attrs, encodeXml(next)); });
    inner = rewrite(inner, ["cfvo"], part => { const next = part.attrs.val && follow(part.attrs.val); return next && next !== part.attrs.val ? withAttributes(part, { val: next }) : undefined; });
    const sqref = after.map(rangeName).join(" ");
    if (own) return tagText(item, item.attrs, inner.replace(/(<(?:\w+:)?sqref[^>]*>)[^<]*/u, (_, open) => `${open}${sqref}`));
    return tagText(item, { ...item.attrs, sqref }, inner);
  }

  /** What stands around the cells in a sheet's part. */
  around(xml, sheet) {
    const isMoved = this.isMoved(sheet);
    let next = rewrite(xml, ["conditionalFormatting", "dataValidation", "sparkline", "ignoredError", "protectedRange", "hyperlink", "f"], (item, name) => {
      if (name === "conditionalFormatting") return this.rule(item, sheet, ["formula", "f"]);
      if (name === "dataValidation") return this.rule(item, sheet, ["formula1", "formula2"].some(part => element(item.inner, part)?.inner.includes("<")) ? ["f"] : ["formula1", "formula2"]);
      if (name === "hyperlink") return this.link(item, sheet);
      if (name === "f") { const old = decodeXml(item.inner), text = this.formula(old, { own: sheet }); return text === old ? undefined : tagText(item, item.attrs, encodeXml(text)); }
      if (name === "sparkline") {
        const inner = this.inXml(item.inner, ["f"], { own: sheet }), at = element(inner, "sqref"), places = isMoved ? this.after(this.ranges(at?.inner)) : null;
        return places && !places.length ? "" : tagText(item, item.attrs, places ? inner.replace(at.xml, () => at.xml.replace(at.inner, places.map(rangeName).join(" "))) : inner);
      }
      if (!isMoved) return undefined;
      const places = this.after(this.ranges(item.attrs.sqref));
      return places.length ? withAttributes(item, { sqref: places.map(rangeName).join(" ") }) : "";
    });
    if (!isMoved) return next;
    next = rewrite(next, ["sortState", "autoFilter"], item => this.filter(item));
    next = rewrite(next, [this.move.axis === "row" ? "rowBreaks" : "colBreaks"], item => {
      const breaks = elements(item.inner, "brk").flatMap(({ attrs }) => { const id = movedIndex(this.move, Number(attrs.id)); return id ? [{ ...attrs, id }] : []; });
      return breaks.length ? tagText(item, { ...item.attrs, count: breaks.length, manualBreakCount: breaks.filter(({ man }) => man === "1" || man === "true").length }, breaks.sort((a, b) => a.id - b.id).map(attrs => `<brk${attributeText(attrs)}/>`).join("")) : "";
    });
    // lists that lost their last item are not allowed to stay empty
    next = rewrite(next, ["dataValidations"], item => { const count = elements(item.inner, "dataValidation").length; return !count ? "" : item.attrs.count === undefined ? undefined : withAttributes(item, { count }); });
    for (const [list, entry] of [["sparklineGroup", "sparkline"], ["sparklineGroups", "sparklineGroup"], ["conditionalFormattings", "conditionalFormatting"], ["hyperlinks", "hyperlink"], ["ignoredErrors", "ignoredError"], ["protectedRanges", "protectedRange"]]) {
      next = rewrite(next, [list], item => (element(item.inner, entry) ? undefined : ""));
    }
    next = rewrite(next, ["ext"], item => (item.inner.trim() ? undefined : ""));
    next = rewrite(next, ["extLst"], item => (item.inner.trim() ? undefined : ""));
    return this.move.axis === "column" ? rewrite(next, ["cols"], () => this.columnsXml()) : next;
  }

  link(item, sheet) {
    const { location } = item.attrs, target = location && this.formula(location, { own: sheet });
    const attrs = target && target !== location && !target.includes("#REF!") ? { ...item.attrs, location: target } : item.attrs;
    if (!this.isMoved(sheet)) return attrs === item.attrs ? undefined : tagText(item, attrs, item.inner);
    return this.after(this.ranges(item.attrs.ref)).map(range => tagText(item, { ...attrs, ref: rangeName(range) }, item.inner)).join("");
  }

  /** A filter or the order it was sorted in: it needs its row of headings. */
  filter(item) {
    const range = parseRange(item.attrs.ref), next = range && this.span(range);
    if (!range) return undefined;
    if (!next || (this.move.axis === "row" && item.tag.endsWith("autoFilter") && movedIndex(this.move, range.startRow) !== next.startRow)) return "";
    if (this.move.axis === "column" && element(item.inner, "filterColumn") && next.endColumn - next.startColumn !== range.endColumn - range.startColumn) throw new MoveRefusal("filter");
    const inner = rewrite(item.inner, ["sortState", "sortCondition"], part => { const old = parseRange(part.attrs.ref), place = old && this.span(old); return !old ? undefined : place ? withAttributes({ ...part, inner: "" }, { ref: rangeName(place) }) : ""; });
    if (item.tag.endsWith("sortState") && !element(inner, "sortCondition")) return "";
    return tagText(item, { ...item.attrs, ref: rangeName(next) }, inner);
  }

  columns(sheet) {
    return sheet.columns.flatMap(item => movedPieces(this.move, item.min, item.max).map(([min, max]) => ({ ...item, min, max: Math.min(max, this.last) }))).filter(item => item.min <= item.max).sort((a, b) => a.min - b.min);
  }
  columnsXml() {
    const items = this.columns(this.book.sheets.find(sheet => this.isMoved(sheet.id)));
    return items.length ? `<cols>${items.map(item => `<col${attributeText({ ...item, min: item.min + 1, max: item.max + 1 })}/>`).join("")}</cols>` : "";
  }

  // ── Cells ──
  formulaXml(cell, formula) {
    const { t, ref, ...rest } = attributes(/^<[^>]*>/u.exec(cell.formulaXml)[0]), text = encodeXml(storedFormula(formula).slice(1));
    if (cell.formulaKind !== "array") return `<f${attributeText({ ca: rest.ca })}>${text}</f>`;
    return `<f${attributeText({ t, ref: cell.formulaRange, ...rest })}>${text}</f>`;
  }

  cells(sheet) {
    const isMoved = this.isMoved(sheet.id), { axis } = this.move, moved = new Map(), changes = [];
    for (const [row, { cells }] of sheet.rows) for (const [column, cell] of cells) {
      if (!cell.formulaXml) continue;
      if (cell.formulaKind === "dataTable") { if (isMoved) throw new MoveRefusal("other"); continue; }
      const next = { row, column };
      if (isMoved) { next[axis] = movedIndex(this.move, next[axis]); if (next[axis] === null) continue; }
      if (!cell.formula) continue;
      const formula = this.formula(cell.formula, { own: sheet.id, cell: { row, column } });
      let range = cell.formulaRange;
      if (isMoved && cell.formulaKind === "array") range = rangeName(this.span(parseRange(range)));
      if (formula !== cell.formula || range !== cell.formulaRange) changes.push([cell, { ...cell, formula, formulaRange: range }]);
    }
    // a shared formula is written once for many cells: when places move each cell gets its own text
    const done = new Set(changes.map(([cell]) => cell));
    if (changes.length || isMoved) for (const { cells } of sheet.rows.values()) for (const cell of cells.values()) if (cell.formulaKind === "shared" && !done.has(cell)) changes.push([cell, { ...cell }]);
    for (const [cell, next] of changes) {
      const xml = this.formulaXml(next, next.formula);
      moved.set(cell, { ...next, formulaXml: xml, xml: cell.xml.replace(cell.formulaXml, () => xml), formulaKind: next.formulaKind === "array" ? "array" : "normal", group: undefined });
    }
    return moved;
  }

  /** The rows of a sheet after the move, with the changed cells. */
  rows(sheet, changed) {
    const { move } = this, isMoved = this.isMoved(sheet.id), rows = new Map();
    for (const [index, row] of sheet.rows) {
      const at = isMoved && move.axis === "row" ? movedIndex(move, index) : index;
      if (at === null) continue;
      const cells = new Map();
      for (const [column, cell] of row.cells) {
        const place = isMoved && move.axis === "column" ? movedIndex(move, column) : column;
        if (place !== null) cells.set(place, changed.get(cell) || cell);
      }
      const { spans, ...attrs } = row.attrs;
      rows.set(at, { attrs: isMoved && move.axis === "column" ? attrs : row.attrs, cells });
    }
    return rows;
  }

  /** What Office remembers of the grid as it was saved, moved along: a moved cell is not an edited one. */
  known(sheet, changed) {
    const old = this.book.known?.get(sheet.id);
    if (!old) return null;
    const { move } = this, isMoved = this.isMoved(sheet.id), cells = new Map();
    const along = (sizes, axis) => (isMoved && move.axis === axis ? new Map([...sizes].map(([index, size]) => [movedIndex(move, index), size]).filter(([index]) => index !== null)) : sizes);
    for (const [row, line] of old.cells) {
      const at = isMoved && move.axis === "row" ? movedIndex(move, row) : row, next = new Map();
      if (at === null) continue;
      for (const [column, entry] of line) {
        const place = isMoved && move.axis === "column" ? movedIndex(move, column) : column, cell = sheet.rows.get(row)?.cells.get(column), after = changed.get(cell);
        if (place !== null) next.set(place, after?.formula ? { ...entry, signature: entry.signature.replace(`|f${cell.formula}`, () => `|f${after.formula}`) } : entry);
      }
      cells.set(at, next);
    }
    return { cells, rows: along(old.rows, "row"), columns: along(old.columns, "column"), merges: isMoved && sheet.merges.length ? null : old.merges };
  }

  sheet(sheet) {
    const isMoved = this.isMoved(sheet.id);
    if (isMoved) {
      if (sheet.protected) throw new MoveRefusal("protected");
      if (sheet.others.some(name => !FOLLOWED.has(name)) || /<(?:\w+:)?dataRef\b/u.test(sheet.xml)) throw new MoveRefusal("other");
      for (const range of sheet.arrays) {
        const pieces = range ? movedRanges(this.move, range) : [];
        const isSame = pieces.length === 1 && pieces[0][this.end] - pieces[0][this.start] === range[this.end] - range[this.start];
        if (pieces.length && !isSame) throw new MoveRefusal("array", cellName(range.startRow, range.startColumn));
      }
    }
    const changed = this.cells(sheet), { xml, data } = sheet;
    const head = this.around(xml.slice(0, data.index), sheet.id), tail = this.around(xml.slice(data.index + data.xml.length), sheet.id);
    if (!isMoved && !changed.size && head.length + data.xml.length + tail.length === xml.length && xml.startsWith(head) && xml.endsWith(tail)) return null;
    const filter = isMoved && sheet.filter ? this.span(sheet.filter.range) : sheet.filter?.range;
    return {
      ...sheet, xml: head + data.xml + tail, data: { ...data, index: head.length }, moved: true, rows: this.rows(sheet, changed),
      arrays: isMoved ? sheet.arrays.map(range => range && this.span(range)).filter(Boolean) : sheet.arrays,
      columns: isMoved && this.move.axis === "column" ? this.columns(sheet) : sheet.columns,
      filter: sheet.filter && filter && /<(?:\w+:)?autoFilter\b/u.test(head + tail) ? { ...sheet.filter, range: filter } : null,
      memory: this.known(sheet, changed)
    };
  }

  // ── Other parts ──
  names(xml) {
    return rewrite(xml, ["definedName"], item => {
      const old = decodeXml(item.inner), local = item.attrs.localSheetId === undefined ? null : this.book.sheets[Number(item.attrs.localSheetId)]?.id;
      const next = this.formula(old, { own: local, fixedOnly: true });
      if (next === old) return undefined;
      return item.attrs.name?.startsWith("_xlnm.") && next.includes("#REF!") ? "" : tagText(item, item.attrs, encodeXml(next));
    }).replace(/<definedNames>\s*<\/definedNames>/u, "");
  }

  part({ kind, sheet }, xml) {
    const isMoved = this.isMoved(sheet);
    if (kind === "chart") return this.chart(xml);
    if (kind === "cache") return rewrite(xml, ["worksheetSource", "rangeSet"], item => {
      const range = parseRange(item.attrs.ref);
      if (!range || item.attrs["r:id"] || !this.isMoved(this.idOf(item.attrs.sheet))) return undefined;
      const next = this.span(range);
      if (!next || (this.move.axis === "column" && next.endColumn - next.startColumn !== range.endColumn - range.startColumn) || (this.move.axis === "row" && movedIndex(this.move, range.startRow) !== next.startRow)) throw new MoveRefusal("pivot");
      return withAttributes(item, { ref: rangeName(next) });
    });
    if (kind === "control") {
      if (Object.entries(attributes(/<(?:\w+:)?formControlPr\b[^>]*/u.exec(xml)?.[0])).some(([name, value]) => name.startsWith("fmla") && this.formula(value, { own: sheet }) !== value)) throw new MoveRefusal("other");
      return xml;
    }
    if (kind === "drawing") {
      const linked = xml.replace(/(\s(?:textlink|cellRange)=")([^"]*)"/gu, (_, name, text) => `${name}${encodeXml(this.formula(decodeXml(text), { own: sheet }))}"`);
      return isMoved ? rewrite(linked, ["twoCellAnchor", "oneCellAnchor"], item => this.anchor(item)) : linked;
    }
    if (kind === "table") return this.table(xml, sheet);
    if (!isMoved) return xml;
    if (kind === "mapped") throw new MoveRefusal("other");
    if (kind === "comments" || kind === "threads") return rewrite(xml, [kind === "comments" ? "comment" : "threadedComment"], item => { const [place] = this.after(this.ranges(item.attrs.ref)); return place ? withAttributes(item, { ref: rangeName(place) }) : ""; });
    if (kind === "notes") return rewrite(xml, ["shape"], item => this.note(item));
    if (kind === "pivot") return rewrite(xml, ["location"], item => {
      const range = parseRange(item.attrs.ref), pieces = range ? movedRanges(this.move, range) : [];
      if (range && (pieces.length !== 1 || rangeName(this.sizeOf(pieces[0])) !== rangeName(this.sizeOf(range)))) throw new MoveRefusal("pivot");
      return range ? withAttributes(item, { ref: rangeName(pieces[0]) }) : undefined;
    });
    return xml;
  }

  /** A chart without the series whose numbers were deleted; deleted names and labels stay as the text they were. */
  chart(xml) {
    const isGone = text => /#REF!/u.test(text), numbers = ser => elements(ser, "(?:val|yVal)").flatMap(item => elements(item.inner, "f")).some(({ inner }) => isGone(inner));
    const follow = item => { const next = this.inXml(item.xml, ["f"], {}); return next === item.xml ? null : next; };
    const all = elements(xml, "ser").map(follow), isEmpty = all.length > 0 && all.every(ser => ser && numbers(ser));
    return rewrite(xml, ["ser", "f"], (item, kind) => {
      const ser = follow(item);
      if (kind === "f") return ser ?? undefined;
      if (!ser || (numbers(ser) && isEmpty)) return ser ?? undefined;
      if (numbers(ser)) return "";
      return rewrite(ser, ["tx", "cat", "xVal"], (part, name) => {
        const source = element(part.inner, "(?:strRef|numRef|multiLvlStrRef)"), [, prefix = ""] = /^<(\w+:)?/u.exec(part.xml), text = source && element(source.inner, "strCache"), values = source && element(source.inner, "numCache");
        if (!source || !isGone(element(source.inner, "f")?.inner)) return undefined;
        if (name === "tx") return text ? tagText(part, part.attrs, `<${prefix}v>${element(text.inner, "v")?.inner ?? ""}</${prefix}v>`) : "";
        return text || values ? tagText(part, part.attrs, `<${prefix}${text ? "strLit" : "numLit"}>${(text || values).inner}</${prefix}${text ? "strLit" : "numLit"}>`) : "";
      });
    });
  }

  sizeOf(range) { return { startRow: 0, endRow: range.endRow - range.startRow, startColumn: 0, endColumn: range.endColumn - range.startColumn }; }

  /** A formatted table grows and shrinks with its rows; its headings, totals and columns are listed in its part. */
  table(xml, sheet) {
    let next = this.inXml(xml, ["calculatedColumnFormula", "totalsRowFormula"], { own: sheet });
    if (!this.isMoved(sheet)) return next;
    const table = element(next, "table"), range = parseRange(table?.attrs.ref);
    if (!range) return next;
    const headings = Number(table.attrs.headerRowCount ?? 1), totals = Number(table.attrs.totalsRowCount ?? 0), pieces = movedRanges(this.move, range);
    const isWhole = pieces.length === 1 && rangeName(this.sizeOf(pieces[0])) === rangeName(this.sizeOf(range));
    const { kind, at, count, to } = this.move, first = range.startRow + headings, last = range.endRow - totals;
    if (this.move.axis === "column" ? !isWhole || (kind === "move" && this.touches(range)) : pieces.length !== 1) throw new MoveRefusal("table");
    if (this.move.axis === "row") {
      const removesHead = kind === "remove" && at < first && at + count > range.startRow, removesTotals = kind === "remove" && totals && at <= range.endRow && at + count > last + 1;
      const isEmptied = kind === "remove" && at <= first && at + count > last, addsToHead = kind === "insert" && at > range.startRow && at < first;
      const crosses = kind === "move" && this.touches(range) && !(at >= first && at + count - 1 <= last && to >= first && to <= last + 1);
      if (removesHead || removesTotals || isEmptied || addsToHead || crosses) throw new MoveRefusal("table");
    }
    const place = this.span(range);
    next = rewrite(next, ["sortState", "autoFilter"], item => { const old = parseRange(item.attrs.ref), ref = old && this.span(old); return ref ? tagText(item, { ...item.attrs, ref: rangeName(ref) }, rewrite(item.inner, ["sortState", "sortCondition"], part => { const was = parseRange(part.attrs.ref), is = was && this.span(was); return is ? withAttributes(part, { ref: rangeName(is) }) : undefined; })) : ""; });
    return next.replace(/(<(?:\w+:)?table\b[^>]*?\sref=")[^"]*/u, (_, open) => `${open}${rangeName(place)}`);
  }

  /** Whether moved rows or columns, or the place they go to, are inside the range. */
  touches(range) {
    const { at, count, to } = this.move, from = range[this.start], until = range[this.end];
    return (at <= until && at + count > from) || (to > from && to <= until);
  }

  /** A picture or chart: it goes with the cells under it, as its own setting says. */
  anchor(item) {
    if (item.attrs.editAs === "absolute") return undefined;
    const { axis, kind } = this.move, name = axis === "row" ? "row" : "col", from = element(item.inner, "from"), to = element(item.inner, "to");
    const read = part => Number(element(part.inner, name)?.inner);
    const place = (part, index, isEdge) => part.xml.replace(new RegExp(`(<(?:\\w+:)?${name}>)[^<]*`, "u"), (_, open) => `${open}${index}`).replace(new RegExp(`(<(?:\\w+:)?${name}Off>)[^<]*`, "u"), (whole, open) => (isEdge ? `${open}0` : whole));
    const top = read(from), start = movedIndex(this.move, top) ?? this.move.at;
    let inner = item.inner.replace(from.xml, () => place(from, start, movedIndex(this.move, top) === null));
    if (to) {
      const bottom = read(to), end = movedIndex(this.move, bottom), isGone = kind === "remove" && movedIndex(this.move, top) === null && end === null;
      // moved rows take it along in its size; removed ones make it smaller, but never so small that it is lost
      const next = kind === "move" || item.attrs.editAs === "oneCell" || isGone ? start + bottom - top : end ?? this.move.at;
      inner = inner.replace(to.xml, () => place(to, next, next === this.move.at && end === null && !isGone));
    }
    return tagText(item, item.attrs, inner);
  }

  /** The box of a comment, which says itself which cell it belongs to. */
  note(item) {
    const data = element(item.inner, "ClientData");
    if (data?.attrs.ObjectType !== "Note") { if (data) throw new MoveRefusal("other"); return undefined; }
    const isRow = this.move.axis === "row", name = isRow ? "Row" : "Column", old = Number(element(data.inner, name)?.inner), next = movedIndex(this.move, old);
    if (next === null) return "";
    if (next === old) return undefined;
    const inner = item.inner.replace(new RegExp(`(<x:${name}>)[^<]*`, "u"), (_, open) => `${open}${next}`).replace(/(<x:Anchor>)([^<]*)/u, (_, open, list) => {
      const numbers = list.split(",").map(Number), offset = isRow ? 2 : 0;
      for (const index of [offset, offset + 4]) numbers[index] = Math.max(0, numbers[index] + next - old);
      return `${open}${numbers.join(", ")}`;
    });
    return item.xml.replace(item.inner, () => inner);
  }
}

/**
 * Makes the move in the open workbook. `idOf` gives the sheet id of a name. Answers the workbook as it was, for
 * `restore`: undo brings back what a removed row held besides its cells (a comment, a rule, a link).
 */
export function moveInWorkbook(book, move, idOf) {
  if (book.isShared) throw new MoveRefusal("other");
  const work = new Move(book, move, idOf);
  const sheets = book.sheets.map(sheet => (sheet.isGrid ? work.sheet(sheet) : null)), workbookXml = work.names(book.workbookXml), texts = new Map();
  for (const link of book.links) {
    const old = book.texts.get(link.path);
    if (!book.zip.has(link.path)) continue;
    const next = work.part(link, texts.get(link.path) ?? old);
    if (next !== old) texts.set(link.path, next);
  }
  const before = book.state();
  // from here on nothing is refused
  sheets.forEach((sheet, index) => {
    if (!sheet) return;
    const { memory, ...next } = sheet;
    book.sheets[index] = next;
    if (memory) book.known.set(next.id, memory);
  });
  book.workbookXml = workbookXml;
  for (const [path, text] of texts) { book.texts.set(path, text); book.zip.set(path, text); }
  return before;
}
